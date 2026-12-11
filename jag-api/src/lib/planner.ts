// Planner v1 — pure helpers (no DB, no network). jag_family migration 042.
//
// All dates here are date-only strings 'YYYY-MM-DD'. They are handled with UTC
// arithmetic on purpose: a due date is a calendar day, not an instant, so no
// time zone may shift it (see docs/rules/frontend.md on date-only values).

export type Frequency = 'ONCE' | 'MONTHLY' | 'QUARTERLY' | 'YEARLY';

export interface ObligationRule {
  frequency: Frequency;
  anchor_date: string;        // first due date
  end_date: string | null;    // last day a due date may fall on (inclusive)
}

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

export function isISODate(s: string): boolean {
  if (!DATE_RE.test(s)) return false;
  const [y, m, d] = s.split('-').map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d));
  return dt.getUTCFullYear() === y && dt.getUTCMonth() === m - 1 && dt.getUTCDate() === d;
}

function parts(s: string): [number, number, number] {
  const [y, m, d] = s.slice(0, 10).split('-').map(Number);
  return [y, m, d];
}

function fmt(y: number, m: number, d: number): string {
  return `${y}-${String(m).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
}

export function addDays(s: string, n: number): string {
  const [y, m, d] = parts(s);
  const dt = new Date(Date.UTC(y, m - 1, d + n));
  return fmt(dt.getUTCFullYear(), dt.getUTCMonth() + 1, dt.getUTCDate());
}

/** Monday of the ISO week that contains `s`. */
export function mondayOf(s: string): string {
  const [y, m, d] = parts(s);
  const dow = new Date(Date.UTC(y, m - 1, d)).getUTCDay(); // 0 = Sunday
  return addDays(s, dow === 0 ? -6 : 1 - dow);
}

export function quarterOf(s: string): 1 | 2 | 3 | 4 {
  return (Math.floor((parts(s)[1] - 1) / 3) + 1) as 1 | 2 | 3 | 4;
}

const STEP_MONTHS: Record<Exclude<Frequency, 'ONCE'>, number> = { MONTHLY: 1, QUARTERLY: 3, YEARLY: 12 };

/** Repeating obligations must fall on day 1–28 so every month has that day (DB CHECK too). */
export function repeatDayOk(rule: Pick<ObligationRule, 'frequency' | 'anchor_date'>): boolean {
  return rule.frequency === 'ONCE' || parts(rule.anchor_date)[2] <= 28;
}

/** Every due date of `rule` in [from, to], oldest first. */
export function dueDatesBetween(rule: ObligationRule, from: string, to: string): string[] {
  const last = rule.end_date && rule.end_date < to ? rule.end_date : to;
  if (rule.frequency === 'ONCE') {
    return rule.anchor_date >= from && rule.anchor_date <= last ? [rule.anchor_date] : [];
  }
  const step = STEP_MONTHS[rule.frequency];
  const [ay, am, ad] = parts(rule.anchor_date);
  // Skip straight to the first period that can reach `from`, instead of walking from the anchor.
  const [fy, fm] = parts(from);
  const monthsToFrom = (fy - ay) * 12 + (fm - am);
  let k = monthsToFrom > 0 ? Math.floor(monthsToFrom / step) : 0;
  const out: string[] = [];
  for (;;) {
    const total = am - 1 + k * step;
    const date = fmt(ay + Math.floor(total / 12), (total % 12) + 1, ad);
    if (date > last) break;
    if (date >= from) out.push(date);
    k++;
  }
  return out;
}

/**
 * Google Calendar RRULE for a repeating obligation (all-day event starting on anchor_date),
 * or null for ONCE. UNTIL for an all-day event is a date (YYYYMMDD).
 */
export function rruleFor(rule: ObligationRule): string | null {
  if (rule.frequency === 'ONCE') return null;
  const day = parts(rule.anchor_date)[2];
  const until = rule.end_date ? `;UNTIL=${rule.end_date.replace(/-/g, '')}` : '';
  if (rule.frequency === 'YEARLY') return `RRULE:FREQ=YEARLY${until}`;
  const interval = rule.frequency === 'QUARTERLY' ? ';INTERVAL=3' : '';
  return `RRULE:FREQ=MONTHLY${interval};BYMONTHDAY=${day}${until}`;
}

export type DueState = 'DONE' | 'SKIPPED' | 'OVERDUE' | 'DUE_TODAY' | 'UPCOMING';

export function dueState(dueDate: string, today: string, check: 'DONE' | 'SKIPPED' | null): DueState {
  if (check) return check;
  if (dueDate < today) return 'OVERDUE';
  if (dueDate === today) return 'DUE_TODAY';
  return 'UPCOMING';
}

/** Statement checklist: which fin_accounts types get a monthly statement line. */
export const STATEMENT_ACCOUNT_TYPES = [
  'CHEQUING', 'SAVINGS', 'CURRENT', 'CALL_DEPOSIT',
  'CREDIT_CARD', 'LINE_OF_CREDIT',
  'BROKERAGE', 'RETIREMENT', 'MUTUAL_FUND',
  'MORTGAGE', 'TERM_LOAN', 'PERSONAL_LOAN',
] as const;

export function statementTitle(a: { institution_name: string; account_name: string; account_number_last4: string | null }): string {
  const last4 = a.account_number_last4 ? ` ••${a.account_number_last4}` : '';
  const name = a.account_name.toLowerCase().includes(a.institution_name.toLowerCase())
    ? a.account_name
    : `${a.institution_name} ${a.account_name}`;
  return `Statement: ${name}${last4}`.slice(0, 200);
}

/** First statement day on or after `today` for a monthly checklist on `day` (1–28). */
export function nextMonthlyDay(today: string, day: number): string {
  const [y, m, d] = parts(today);
  if (d <= day) return fmt(y, m, day);
  return m === 12 ? fmt(y + 1, 1, day) : fmt(y, m + 1, day);
}

/** Today's date in Trinidad (UTC-4, no DST) as YYYY-MM-DD. */
export function ttToday(now: Date = new Date()): string {
  const tt = new Date(now.getTime() - 4 * 3600 * 1000);
  return fmt(tt.getUTCFullYear(), tt.getUTCMonth() + 1, tt.getUTCDate());
}
