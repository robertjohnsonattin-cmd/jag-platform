// Planner ↔ Google Calendar (jag_family 042).
//
// WRITE: every plan_obligations row is mirrored as ONE all-day event in the "JAG Planner"
//        calendar (GOOGLE_PLANNER_CALENDAR_ID), recurring via RRULE for repeats, so Robert's
//        phone reminds him. Ticking a due date off in JAG does not touch the event.
// READ:  Robert's main calendar (GOOGLE_MAIN_CALENDAR_ID), read-only, for the weekly review.
//
// Both calendars must be shared with the service account (GOOGLE_SERVICE_ACCOUNT_EMAIL):
// "Make changes to events" for the Planner calendar, "See all event details" for the main one.
// When a calendar id is not set, the calls report `configured: false` and do nothing —
// the Planner works without Google; the mirror catches up with POST /planner/obligations/sync-all.
//
// Not GOOGLE_CALENDAR_ID: that calendar holds viewings, CRM follow-ups, insurance, vehicle,
// maintenance, inspection and clinic events (lib/google-calendar.ts) and is left as it is.

import { getAccessToken } from './google-calendar';
import { addDays, rruleFor, type ObligationRule } from './planner';

const API = 'https://www.googleapis.com/calendar/v3/calendars';
const TIMEOUT_MS = 10_000;
const TZ = () => process.env.GOOGLE_CALENDAR_TIMEZONE ?? 'America/Port_of_Spain';

export const plannerCalendarId = (): string => process.env.GOOGLE_PLANNER_CALENDAR_ID ?? '';
export const mainCalendarId = (): string => process.env.GOOGLE_MAIN_CALENDAR_ID ?? '';

export interface ObligationForCalendar extends ObligationRule {
  title: string;
  category: string;
  notes: string | null;
  gcal_event_id: string | null;
}

async function call(url: string, init: RequestInit): Promise<Response> {
  const token = await getAccessToken();
  return fetch(url, {
    ...init,
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}`, ...(init.headers ?? {}) },
    signal: AbortSignal.timeout(TIMEOUT_MS),
  });
}

export function eventBody(ob: ObligationForCalendar): Record<string, unknown> {
  const rrule = rruleFor(ob);
  const desc = [`JAG Planner — ${ob.category.replace('_', ' ').toLowerCase()}`, ob.notes ?? '']
    .filter(Boolean).join('\n\n');
  return {
    summary: ob.title,
    description: desc,
    start: { date: ob.anchor_date },
    end:   { date: addDays(ob.anchor_date, 1) },
    ...(rrule ? { recurrence: [rrule] } : {}),
    transparency: 'transparent',
    // A reminder at 09:00 the day before (all-day events count minutes back from midnight).
    reminders: { useDefault: false, overrides: [{ method: 'popup', minutes: 15 * 60 }] },
  };
}

export type SyncResult =
  | { configured: false }
  | { configured: true; ok: true; eventId: string }
  | { configured: true; ok: false; error: string };

/** Create or replace the obligation's event. Never throws. */
export async function upsertObligationEvent(ob: ObligationForCalendar): Promise<SyncResult> {
  const cal = plannerCalendarId();
  if (!cal) return { configured: false };
  try {
    const base = `${API}/${encodeURIComponent(cal)}/events`;
    if (ob.gcal_event_id) {
      const r = await call(`${base}/${encodeURIComponent(ob.gcal_event_id)}`, { method: 'PUT', body: JSON.stringify(eventBody(ob)) });
      if (r.ok) return { configured: true, ok: true, eventId: ob.gcal_event_id };
      // Deleted in Google by hand → make a new one instead of failing forever.
      if (r.status !== 404 && r.status !== 410) return { configured: true, ok: false, error: `Google ${r.status}: ${(await r.text()).slice(0, 300)}` };
    }
    const r = await call(base, { method: 'POST', body: JSON.stringify(eventBody(ob)) });
    if (!r.ok) return { configured: true, ok: false, error: `Google ${r.status}: ${(await r.text()).slice(0, 300)}` };
    return { configured: true, ok: true, eventId: ((await r.json()) as { id: string }).id };
  } catch (e) {
    return { configured: true, ok: false, error: (e as Error).message.slice(0, 300) };
  }
}

/** Remove the obligation's event. Never throws; a missing event counts as removed. */
export async function deleteObligationEvent(eventId: string): Promise<SyncResult> {
  const cal = plannerCalendarId();
  if (!cal) return { configured: false };
  try {
    const r = await call(`${API}/${encodeURIComponent(cal)}/events/${encodeURIComponent(eventId)}`, { method: 'DELETE' });
    if (r.ok || r.status === 404 || r.status === 410) return { configured: true, ok: true, eventId };
    return { configured: true, ok: false, error: `Google ${r.status}: ${(await r.text()).slice(0, 300)}` };
  } catch (e) {
    return { configured: true, ok: false, error: (e as Error).message.slice(0, 300) };
  }
}

export interface MainCalendarEvent {
  id: string;
  title: string;
  all_day: boolean;
  start: string;   // YYYY-MM-DD for all-day, ISO timestamp otherwise
  end: string;
  location: string | null;
}

export type MainCalendarResult =
  | { configured: false; events: [] }
  | { configured: true; ok: true; events: MainCalendarEvent[] }
  | { configured: true; ok: false; error: string; events: [] };

/** Events on Robert's main calendar between two dates (inclusive), read-only. Never throws. */
export async function listMainCalendarEvents(from: string, to: string): Promise<MainCalendarResult> {
  const cal = mainCalendarId();
  if (!cal) return { configured: false, events: [] };
  try {
    const q = new URLSearchParams({
      timeMin: `${from}T00:00:00-04:00`,
      timeMax: `${addDays(to, 1)}T00:00:00-04:00`,
      singleEvents: 'true',
      orderBy: 'startTime',
      maxResults: '250',
      timeZone: TZ(),
    });
    const r = await call(`${API}/${encodeURIComponent(cal)}/events?${q.toString()}`, { method: 'GET' });
    if (!r.ok) return { configured: true, ok: false, error: `Google ${r.status}: ${(await r.text()).slice(0, 300)}`, events: [] };
    const data = (await r.json()) as {
      items?: Array<{ id: string; summary?: string; status?: string; location?: string;
        start?: { date?: string; dateTime?: string }; end?: { date?: string; dateTime?: string } }>;
    };
    const events = (data.items ?? [])
      .filter(i => i.status !== 'cancelled' && (i.start?.date || i.start?.dateTime))
      .map(i => ({
        id: i.id,
        title: i.summary ?? '(no title)',
        all_day: !!i.start?.date,
        start: (i.start?.date ?? i.start?.dateTime) as string,
        end: (i.end?.date ?? i.end?.dateTime ?? i.start?.date ?? i.start?.dateTime) as string,
        location: i.location ?? null,
      }));
    return { configured: true, ok: true, events };
  } catch (e) {
    return { configured: true, ok: false, error: (e as Error).message.slice(0, 300), events: [] };
  }
}
