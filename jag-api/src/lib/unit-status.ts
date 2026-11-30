// One status per unit (leasing audit §4.3). It is worked out whenever it is
// read, from the unit's leases and its listing switch, and never stored, so it
// cannot drift. Before this, two flags were set separately: is_rented
// (occupancy) and listing_status (advertising). Nothing ever un-advertised a let
// unit, so the booking page and the WhatsApp bot kept offering it.
//
//   VACANT    nothing on it and not advertised (not ready yet, or unlisted)
//   LISTED    nothing on it and advertised (listing_status = 'LISTED')
//   RESERVED  a DRAFT lease is being prepared. Temporary: if the draft is
//             deleted, a unit that is still switched on is advertised again.
//   LET       a SIGNED lease; the tenant hasn't moved in yet
//   OCCUPIED  an ACTIVE or HOLDING_OVER lease, or marked occupied by hand with
//             no lease on file (is_rented)
//   NOTICE    the tenant has given notice. It can be advertised early if it is
//             switched on and nobody else is lined up (next_tenant is null).
//
// listing_status is now only the owner's "advertise this unit" switch. The
// lifecycle switches it off once the unit is let (unlistTakenUnitsTx: at
// signing, when notice is withdrawn, and in the daily lease check). A lease
// ending never re-advertises a unit by itself.
//
// Lease stages are in lib/lease-stages.ts. Don't confuse this status with
// prop_lease_agreements.status (a lease's stage) or listing_status (the switch).

import type { PoolClient } from 'pg';
import { TT_TODAY_SQL } from './lease-stages';

export const UNIT_STATUSES = ['VACANT', 'LISTED', 'RESERVED', 'LET', 'OCCUPIED', 'NOTICE'] as const;
export type UnitStatus = (typeof UNIT_STATUSES)[number];

export interface UnitState {
  unit_status: UnitStatus;
  /** NOTICE only: 'SIGNED' or 'DRAFT' when the next tenant's lease exists, otherwise null. */
  next_tenant: 'SIGNED' | 'DRAFT' | null;
  /** NOTICE only: the day after the tenant leaves, as YYYY-MM-DD. Null once that day has come (free now). */
  available_from: string | null;
  /** Shown on the booking page and offered by the WhatsApp bot. */
  advertised: boolean;
  /** Free for a new tenant: VACANT, LISTED, or NOTICE with nobody lined up. */
  available: boolean;
  /** A lease from DRAFT to HOLDING_OVER is on the unit. OCCUPIED without one means marked by hand. */
  has_lease: boolean;
}

/**
 * A LEFT JOIN LATERAL adding the UnitState columns, as `<as>.unit_status` and
 * so on, for the prop_units row aliased `u`. Both aliases are fixed by the
 * caller, never by input.
 */
export function unitStateJoin(u = 'u', as = 'us'): string {
  return `LEFT JOIN LATERAL (
    SELECT s.unit_status,
           s.next_tenant,
           CASE WHEN s.unit_status = 'NOTICE' AND s.notice_end >= ${TT_TODAY_SQL}
                THEN (s.notice_end + 1)::text END AS available_from,
           (${u}.listing_status = 'LISTED' AND ${u}.booking_slug IS NOT NULL
             AND (s.unit_status = 'LISTED' OR (s.unit_status = 'NOTICE' AND s.next_tenant IS NULL))) AS advertised,
           (s.unit_status IN ('VACANT','LISTED') OR (s.unit_status = 'NOTICE' AND s.next_tenant IS NULL)) AS available,
           s.has_lease
      FROM (
        SELECT CASE
                 WHEN f.occupying THEN 'OCCUPIED'
                 WHEN f.on_notice THEN 'NOTICE'
                 WHEN f.signed    THEN 'LET'
                 WHEN f.drafted   THEN 'RESERVED'
                 WHEN ${u}.is_rented THEN 'OCCUPIED'
                 WHEN ${u}.listing_status = 'LISTED' THEN 'LISTED'
                 ELSE 'VACANT'
               END AS unit_status,
               CASE WHEN f.on_notice AND NOT f.occupying
                    THEN CASE WHEN f.signed THEN 'SIGNED' WHEN f.drafted THEN 'DRAFT' END END AS next_tenant,
               f.notice_end,
               (f.occupying OR f.on_notice OR f.signed OR f.drafted) AS has_lease
          FROM (
            SELECT COALESCE(bool_or(l.status IN ('ACTIVE','HOLDING_OVER')), false) AS occupying,
                   COALESCE(bool_or(l.status = 'NOTICE'), false)                  AS on_notice,
                   COALESCE(bool_or(l.status = 'SIGNED'), false)                  AS signed,
                   COALESCE(bool_or(l.status IN ('DRAFT','PENDING')), false)      AS drafted,
                   MAX(COALESCE(l.vacate_date, l.end_date)) FILTER (WHERE l.status = 'NOTICE') AS notice_end
              FROM prop_lease_agreements l
             WHERE l.unit_id = ${u}.id
               AND l.status IN ('DRAFT','PENDING','SIGNED','ACTIVE','NOTICE','HOLDING_OVER')
          ) f
      ) s
  ) ${as} ON true`;
}

/** The unit is let, or lived in, or the next tenant has signed: it must not stay switched on. */
const OFF_MARKET_SQL = (as: string) =>
  `(${as}.unit_status IN ('LET','OCCUPIED') OR (${as}.unit_status = 'NOTICE' AND ${as}.next_tenant = 'SIGNED'))`;

/**
 * Switch the listing off on units that have been let: one unit, or every unit
 * of the owner in the transaction when unitId is omitted (the daily check).
 * Returns the ids switched off. A RESERVED unit keeps its switch, so it is
 * back on the market if the draft lease is deleted.
 */
export async function unlistTakenUnitsTx(c: PoolClient, unitId?: string | null): Promise<string[]> {
  const { rows } = await c.query<{ id: string }>(
    `UPDATE prop_units SET listing_status = 'VACANT', last_modified_at = now()
      WHERE listing_status = 'LISTED'
        AND id IN (SELECT u.id FROM prop_units u ${unitStateJoin('u', 'us')}
                    WHERE ${OFF_MARKET_SQL('us')} AND ($1::uuid IS NULL OR u.id = $1::uuid))
      RETURNING id`,
    [unitId ?? null],
  );
  return rows.map(r => r.id);
}

/** The status of one unit, or null when it doesn't exist (or isn't the owner's). */
export async function unitStateTx(c: PoolClient, unitId: string): Promise<UnitState | null> {
  const { rows: [r] } = await c.query<UnitState>(
    `SELECT us.unit_status, us.next_tenant, us.available_from, us.advertised, us.available, us.has_lease
       FROM prop_units u ${unitStateJoin('u', 'us')}
      WHERE u.id = $1`,
    [unitId],
  );
  return r ?? null;
}

/** Why a unit can't be listed, for the 409 the listing routes send. Null when it can. */
export function notListableReason(s: UnitState): string | null {
  if (s.available) return null;
  switch (s.unit_status) {
    case 'RESERVED': return 'A draft lease is being prepared for this unit. Delete the draft to put it back on the market.';
    case 'LET':      return 'This unit is let: a signed lease is waiting to start. It can be listed again once that tenant gives notice.';
    case 'NOTICE':   return 'The next tenant is already lined up for this unit.';
    default:
      if (!s.has_lease) return 'This unit is marked occupied, with no lease on file. Mark it vacant first.';
      return 'This unit is occupied. It can be listed once the tenant gives notice, or after the lease ends.';
  }
}

/** "1 January 2027" for a YYYY-MM-DD date, as Trinidad reads it; today when null. */
export function ttDateLabel(ymd: string | null): string {
  const opts = { day: 'numeric', month: 'long', year: 'numeric', timeZone: 'America/Port_of_Spain' } as const;
  if (!ymd) return new Date().toLocaleDateString('en-TT', opts);
  const [y, m, d] = ymd.split('-').map(Number);
  // Noon UTC is 08:00 in Trinidad, so the calendar day can't shift.
  return new Date(Date.UTC(y, m - 1, d, 12)).toLocaleDateString('en-TT', opts);
}
