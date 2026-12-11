/**
 * lib/planner-calendar.ts — the Planner's Google Calendar link, with Google faked.
 * No network, no database: getAccessToken and fetch are mocked. Checks the event we send
 * (all-day, RRULE matching lib/planner.ts), create vs replace, recreating an event deleted
 * in Google by hand, "not set up" when the calendar id is empty, and reading the main calendar.
 */

jest.mock('../lib/google-calendar', () => ({ getAccessToken: jest.fn().mockResolvedValue('tok') }));

import {
  eventBody, upsertObligationEvent, deleteObligationEvent, listMainCalendarEvents,
} from '../lib/planner-calendar';

const ob = {
  title: 'Statement: RBC eSavings ••3841', category: 'STATEMENT', notes: 'download from online banking',
  frequency: 'MONTHLY' as const, anchor_date: '2027-01-05', end_date: null, gcal_event_id: null as string | null,
};

const fetchMock = jest.fn();
const reply = (status: number, body: unknown = {}) =>
  Promise.resolve({ ok: status >= 200 && status < 300, status, json: () => Promise.resolve(body), text: () => Promise.resolve(JSON.stringify(body)) });

beforeAll(() => { (global as unknown as { fetch: unknown }).fetch = fetchMock; });
beforeEach(() => {
  fetchMock.mockReset();
  process.env.GOOGLE_PLANNER_CALENDAR_ID = 'planner@group.calendar.google.com';
  process.env.GOOGLE_MAIN_CALENDAR_ID = 'robert@example.com';
});

describe('planner calendar — event body', () => {
  it('all-day on the anchor, ends the next day, repeats with the same rule as the due dates', () => {
    const b = eventBody(ob);
    expect(b.start).toEqual({ date: '2027-01-05' });
    expect(b.end).toEqual({ date: '2027-01-06' });
    expect(b.recurrence).toEqual(['RRULE:FREQ=MONTHLY;BYMONTHDAY=5']);
    expect(b.summary).toBe(ob.title);
    expect(String(b.description)).toContain('download from online banking');
  });
  it('a one-off has no recurrence', () => {
    expect(eventBody({ ...ob, frequency: 'ONCE' }).recurrence).toBeUndefined();
  });
});

describe('planner calendar — write', () => {
  it('not set up → does nothing', async () => {
    process.env.GOOGLE_PLANNER_CALENDAR_ID = '';
    expect(await upsertObligationEvent(ob)).toEqual({ configured: false });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('new obligation → POST, returns the event id', async () => {
    fetchMock.mockReturnValueOnce(reply(200, { id: 'evt1' }));
    expect(await upsertObligationEvent(ob)).toEqual({ configured: true, ok: true, eventId: 'evt1' });
    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe('https://www.googleapis.com/calendar/v3/calendars/planner%40group.calendar.google.com/events');
    expect(init.method).toBe('POST');
    expect(init.headers.Authorization).toBe('Bearer tok');
  });

  it('existing event → PUT in place', async () => {
    fetchMock.mockReturnValueOnce(reply(200, { id: 'evt1' }));
    expect(await upsertObligationEvent({ ...ob, gcal_event_id: 'evt1' })).toEqual({ configured: true, ok: true, eventId: 'evt1' });
    expect(fetchMock.mock.calls[0][1].method).toBe('PUT');
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('event deleted in Google by hand (404) → a new one is created', async () => {
    fetchMock.mockReturnValueOnce(reply(404)).mockReturnValueOnce(reply(200, { id: 'evt2' }));
    expect(await upsertObligationEvent({ ...ob, gcal_event_id: 'gone' })).toEqual({ configured: true, ok: true, eventId: 'evt2' });
    expect(fetchMock.mock.calls.map(c => c[1].method)).toEqual(['PUT', 'POST']);
  });

  it('calendar not shared with JAG (403) → error reported, never thrown', async () => {
    fetchMock.mockReturnValueOnce(reply(403, { error: { message: 'Forbidden' } }));
    const r = await upsertObligationEvent(ob);
    expect(r).toMatchObject({ configured: true, ok: false });
    expect((r as { error: string }).error).toContain('Google 403');
  });

  it('network failure → error reported, never thrown', async () => {
    fetchMock.mockRejectedValueOnce(new Error('timeout'));
    expect(await upsertObligationEvent(ob)).toEqual({ configured: true, ok: false, error: 'timeout' });
  });

  it('delete: an event that is already gone counts as deleted', async () => {
    fetchMock.mockReturnValueOnce(reply(410));
    expect(await deleteObligationEvent('evt1')).toEqual({ configured: true, ok: true, eventId: 'evt1' });
  });
});

describe('planner calendar — read the main calendar', () => {
  it('not set up → empty, configured false', async () => {
    process.env.GOOGLE_MAIN_CALENDAR_ID = '';
    expect(await listMainCalendarEvents('2027-01-04', '2027-01-10')).toEqual({ configured: false, events: [] });
  });

  it('maps timed and all-day events, drops cancelled ones, asks for the whole week', async () => {
    fetchMock.mockReturnValueOnce(reply(200, { items: [
      { id: 'a', summary: 'Dentist', start: { dateTime: '2027-01-05T09:00:00-04:00' }, end: { dateTime: '2027-01-05T10:00:00-04:00' }, location: 'Port of Spain' },
      { id: 'b', summary: 'Public holiday', start: { date: '2027-01-06' }, end: { date: '2027-01-07' } },
      { id: 'c', summary: 'Cancelled', status: 'cancelled', start: { date: '2027-01-07' } },
    ] }));
    const r = await listMainCalendarEvents('2027-01-04', '2027-01-10');
    expect(r).toMatchObject({ configured: true, ok: true });
    expect(r.events.map(e => [e.title, e.all_day])).toEqual([['Dentist', false], ['Public holiday', true]]);
    const url = new URL(fetchMock.mock.calls[0][0]);
    expect(url.searchParams.get('timeMin')).toBe('2027-01-04T00:00:00-04:00');
    expect(url.searchParams.get('timeMax')).toBe('2027-01-11T00:00:00-04:00');
    expect(url.searchParams.get('singleEvents')).toBe('true');
  });
});
