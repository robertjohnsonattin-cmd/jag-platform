// Lease lifecycle stages (migration 067, leasing audit §4.1). The one place
// that says which stages count as "occupied", "current" or "ended".
//
//   DRAFT ─sign─▶ SIGNED ─move-in paid + start date─▶ ACTIVE ─notice─▶ NOTICE ─end─▶ EXPIRED | TERMINATED
//                                                       └─ past expiry, no notice ─▶ HOLDING_OVER
//
// Transitions live in routes/properties/lease-lifecycle.ts. Never test
// `status = 'ACTIVE'` for "is the tenant living there": a tenant on NOTICE or
// HOLDING_OVER still is. Use OCCUPYING (or the *_SQL strings) instead.

export const LEASE_STAGES = ['DRAFT', 'SIGNED', 'ACTIVE', 'NOTICE', 'HOLDING_OVER', 'EXPIRED', 'TERMINATED'] as const;
export type LeaseStage = (typeof LEASE_STAGES)[number];

/** The tenant lives there and rent runs: the unit is occupied. */
export const OCCUPYING: readonly string[] = ['ACTIVE', 'NOTICE', 'HOLDING_OVER'] satisfies LeaseStage[];
/** Signed and not ended: OCCUPYING plus SIGNED (moving in). */
export const CURRENT: readonly string[] = ['SIGNED', 'ACTIVE', 'NOTICE', 'HOLDING_OVER'] satisfies LeaseStage[];
/** Over. Only the notes can change. */
export const ENDED: readonly string[] = ['EXPIRED', 'TERMINATED'] satisfies LeaseStage[];

// SQL list literals built from the constants above (never from input), for
// `status IN ${OCCUPYING_SQL}` and the like.
const sqlList = (xs: readonly string[]): string => `(${xs.map(x => `'${x}'`).join(',')})`;
export const OCCUPYING_SQL = sqlList(OCCUPYING);
export const CURRENT_SQL   = sqlList(CURRENT);
export const ENDED_SQL     = sqlList(ENDED);

/** Today in Trinidad as a SQL date expression (the DB clock is UTC). */
export const TT_TODAY_SQL = `(now() AT TIME ZONE 'America/Port_of_Spain')::date`;

export const isOccupying = (s: unknown): boolean => OCCUPYING.includes(String(s));
