// Correcting and ending a lease — the safe alternatives to deleting one.
//
// DELETE /:propertyId/leases/:leaseId used to have no guards. It removed the
// lease's prop_rent_payments explicitly and, through ON DELETE CASCADE, every
// prop_rent_schedule row (paid periods, receipt numbers, OCR'd payment slips),
// their prop_rent_bank_matches and the lease's renewal notices. There was no
// way to edit a lease, so delete-and-recreate was also the only way to fix a
// typo — and, because nothing else ever set is_rented back to false, the only
// way to mark a unit vacant after a tenant left.
//
//   deleteLeaseTx  refuses once the lease has money history or a signed agreement
//   updateLeaseTx  corrects an unsigned lease; rebuilds only the rent periods
//                  nothing has happened on yet
//   endLeaseTx     records a move-out: status, end date, waives the periods
//                  after it, recomputes occupancy — and keeps every record
//
// All three run inside the caller's withOwnerRLS transaction (owner-scoped RLS)
// and throw Error objects carrying { status, code, blocking? } for the route.
// The lease stages these respect (DRAFT … HOLDING_OVER) and the other
// transitions are in lib/lease-stages.ts and lease-lifecycle.ts.

import type { PoolClient } from 'pg';
import { generateRentScheduleTx } from './rent-schedule';
import { OCCUPYING_SQL, ENDED } from '../../lib/lease-stages';

export type LeaseError = Error & { status: number; code: string; blocking?: Record<string, number> };

export function fail(status: number, code: string, message: string, blocking?: Record<string, number>): LeaseError {
  return Object.assign(new Error(message), { status, code, ...(blocking ? { blocking } : {}) });
}

/** YYYY-MM-DD for a PG DATE (node-pg hands DATE back as a Date at local midnight) or an ISO string. */
export function ymd(v: unknown): string | null {
  if (v == null) return null;
  if (typeof v === 'string') return v.slice(0, 10);
  const d = v as Date;
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

const SIGNED = ['SIGNED', 'PARTIALLY_SIGNED'];

/** Recompute is_rented on the unit and the property: occupied while a lease is ACTIVE, NOTICE or HOLDING_OVER. */
export async function refreshOccupancy(c: PoolClient, propertyId: string, unitId: string | null): Promise<void> {
  if (unitId) {
    await c.query(
      `UPDATE prop_units SET is_rented = EXISTS (
         SELECT 1 FROM prop_lease_agreements WHERE unit_id = $1 AND status IN ${OCCUPYING_SQL})
       WHERE id = $1`,
      [unitId],
    );
  }
  await c.query(
    `UPDATE prop_properties SET is_rented = EXISTS (
       SELECT 1 FROM prop_lease_agreements WHERE property_id = $1 AND status IN ${OCCUPYING_SQL})
     WHERE id = $1`,
    [propertyId],
  );
}

/**
 * Waives the lease's rent periods that start after `afterDate` and that nothing
 * has happened on (unpaid, no payment slip). Anything with money or a slip on
 * it is left for a person to look at. The reason goes into payment_reference
 * as "WAIVED: <reason>", which is how withdrawNoticeTx finds its own waivers.
 * ($2 text for the reference, $3 the date: one parameter used both ways makes
 * PostgreSQL deduce two different types for it.)
 */
export async function waiveUntouchedPeriodsAfter(
  c: PoolClient, leaseId: string, afterDate: string, reason: string,
): Promise<number> {
  const { rowCount } = await c.query(
    `UPDATE prop_rent_schedule
        SET status = 'WAIVED', payment_reference = 'WAIVED: ' || $2
      WHERE lease_id = $1
        AND status IN ('UPCOMING','REMINDER_SENT','LATE')
        AND paid_amount_ttd IS NULL
        AND payment_slip_object_key IS NULL
        AND COALESCE(period_start_date, make_date(period_year, period_month, 1)) > $3::date`,
    [leaseId, reason, afterDate],
  );
  return rowCount ?? 0;
}

// ── Delete ────────────────────────────────────────────────────────────────────

export async function deleteLeaseTx(c: PoolClient, propertyId: string, leaseId: string): Promise<void> {
  const { rows: [lease] } = await c.query(
    `SELECT id, unit_id, signature_status FROM prop_lease_agreements
      WHERE id = $1 AND property_id = $2 FOR UPDATE`,
    [leaseId, propertyId],
  );
  if (!lease) throw fail(404, 'LEASE_NOT_FOUND', 'Lease not found.');

  // Anything here is a record of something that happened — money received, a
  // slip a tenant sent, a bank line matched, a receipt issued, an agreement
  // signed. A lease carrying any of it is ended, never deleted.
  const { rows: [deps] } = await c.query<Record<string, string>>(
    `SELECT
       (SELECT count(*) FROM prop_rent_schedule WHERE lease_id = $1
          AND (status IN ('PAID','PARTIAL') OR paid_amount_ttd IS NOT NULL OR receipt_number IS NOT NULL)) AS paid_rent_periods,
       (SELECT count(*) FROM prop_rent_schedule WHERE lease_id = $1
          AND payment_slip_object_key IS NOT NULL)                                                       AS payment_slips,
       (SELECT count(*) FROM prop_rent_bank_matches m
          JOIN prop_rent_schedule rs ON rs.id = m.rent_schedule_id WHERE rs.lease_id = $1)               AS bank_matches,
       (SELECT count(*) FROM prop_rent_payments WHERE lease_id = $1 AND amount_paid > 0)                AS rent_payments`,
    [leaseId],
  );
  const blocking: Record<string, number> = {};
  for (const [k, v] of Object.entries(deps)) {
    const n = Number(v);
    if (n > 0) blocking[k] = n;
  }
  if (SIGNED.includes(String(lease.signature_status))) blocking['signed_agreement'] = 1;
  if (Object.keys(blocking).length > 0) {
    throw fail(409, 'LEASE_HAS_HISTORY',
      'This lease has payment history or a signed agreement — deleting it would destroy those records. Use End lease instead.',
      blocking);
  }

  // Nothing but unpaid, untouched rows left; these cascade away with the lease.
  await c.query(`DELETE FROM prop_rent_payments WHERE lease_id = $1`, [leaseId]);
  await c.query(`DELETE FROM prop_lease_agreements WHERE id = $1`, [leaseId]);
  await refreshOccupancy(c, propertyId, lease.unit_id as string | null);
}

// ── Edit ──────────────────────────────────────────────────────────────────────

export interface LeasePatch {
  lease_type?: 'RESIDENTIAL' | 'COMMERCIAL' | 'SHORT_TERM' | 'OTHER';
  start_date?: string;
  end_date?: string | null;
  monthly_rent?: number;
  security_deposit?: number;
  payment_due_day?: number;
  late_fee_type?: 'NONE' | 'FIXED' | 'PERCENT';
  late_fee_value?: number;
  late_fee_grace_days?: number;
  notes?: string | null;
}

// Column whitelist — keys are interpolated into the UPDATE, so only these.
const PATCHABLE: ReadonlyArray<keyof LeasePatch> = [
  'lease_type', 'start_date', 'end_date', 'monthly_rent', 'security_deposit', 'payment_due_day',
  'late_fee_type', 'late_fee_value', 'late_fee_grace_days', 'notes',
];
// Changing any of these changes what each month is billed.
const SCHEDULE_FIELDS: ReadonlyArray<keyof LeasePatch> = ['start_date', 'end_date', 'monthly_rent', 'payment_due_day'];

export interface LeaseUpdateResult {
  lease: Record<string, unknown>;
  /** null when no schedule-affecting field changed or the lease had no schedule yet. */
  schedule: { removed: number; created: number; kept: number } | null;
  /** The lease was out for e-signature — the tenant's link now shows the old terms. */
  needs_resend: boolean;
}

export async function updateLeaseTx(
  c: PoolClient, ownerId: string, propertyId: string, leaseId: string, patch: LeasePatch,
): Promise<LeaseUpdateResult> {
  const { rows: [lease] } = await c.query(
    `SELECT * FROM prop_lease_agreements WHERE id = $1 AND property_id = $2 FOR UPDATE`,
    [leaseId, propertyId],
  );
  if (!lease) throw fail(404, 'LEASE_NOT_FOUND', 'Lease not found.');

  const keys = PATCHABLE.filter(k => patch[k] !== undefined);
  if (keys.length === 0) throw fail(422, 'VALIDATION_ERROR', 'Nothing to update.');
  const termKeys = keys.filter(k => k !== 'notes');
  if (termKeys.length > 0 && SIGNED.includes(String(lease.signature_status))) {
    throw fail(409, 'LEASE_SIGNED',
      "This lease has been signed, so its terms can't be changed here — only its notes. To change the terms, end it and create a new lease.");
  }
  if (termKeys.length > 0 && ENDED.includes(String(lease.status))) {
    throw fail(409, 'LEASE_ENDED', "This lease has ended — only its notes can be changed.");
  }

  const start = patch.start_date ?? ymd(lease.start_date);
  const end   = patch.end_date !== undefined ? patch.end_date : ymd(lease.end_date);
  if (start && end && end < start) throw fail(422, 'VALIDATION_ERROR', 'The end date is before the start date.');

  const sets: string[] = [];
  const vals: unknown[] = [];
  for (const k of keys) { vals.push(patch[k]); sets.push(`${k} = $${vals.length}`); }
  vals.push(leaseId);
  const { rows: [updated] } = await c.query(
    `UPDATE prop_lease_agreements SET ${sets.join(', ')}, last_modified_at = now(), updated_at = now()
      WHERE id = $${vals.length} RETURNING *`,
    vals,
  );

  let schedule: LeaseUpdateResult['schedule'] = null;
  if (keys.some(k => SCHEDULE_FIELDS.includes(k))) {
    const { rows: [before] } = await c.query<{ n: string }>(
      `SELECT count(*) AS n FROM prop_rent_schedule WHERE lease_id = $1`, [leaseId]);
    // A lease with no schedule yet stays that way — generating one is a
    // deliberate step (it starts the tenant's rent reminders).
    if (Number(before.n) > 0) {
      // Only periods nothing has happened on: not paid, no receipt, no slip
      // waiting for review, not matched to a bank line, not LATE (a LATE period
      // is an arrears record). Those are rebuilt from the corrected terms; the
      // rest are history and stay exactly as they are.
      const { rowCount: removed } = await c.query(
        `DELETE FROM prop_rent_schedule rs
          WHERE rs.lease_id = $1
            AND rs.status IN ('UPCOMING','REMINDER_SENT')
            AND rs.paid_amount_ttd IS NULL
            AND rs.receipt_number IS NULL
            AND rs.payment_slip_object_key IS NULL
            AND rs.ocr_review_needed = false
            AND NOT EXISTS (SELECT 1 FROM prop_rent_bank_matches m WHERE m.rent_schedule_id = rs.id)`,
        [leaseId],
      );
      const created = await generateRentScheduleTx(c, ownerId, leaseId);
      const { rows: [after] } = await c.query<{ n: string }>(
        `SELECT count(*) AS n FROM prop_rent_schedule WHERE lease_id = $1`, [leaseId]);
      schedule = { removed: removed ?? 0, created, kept: Number(after.n) - created };
    }
  }

  return { lease: updated, schedule, needs_resend: lease.signature_status === 'SENT' };
}

// ── End ───────────────────────────────────────────────────────────────────────

export interface LeaseEndInput {
  /** The tenant's last day in the unit. Today or earlier. */
  end_date: string;
  /** Defaults to EXPIRED when the end date is on/after the agreement's own end date, else TERMINATED. */
  outcome?: 'EXPIRED' | 'TERMINATED';
  note?: string;
}

export interface LeaseEndResult {
  lease: Record<string, unknown>;
  waived_periods: number;
  open_periods: number;
  open_balance_ttd: number;
}

export async function endLeaseTx(
  c: PoolClient, propertyId: string, leaseId: string, input: LeaseEndInput,
): Promise<LeaseEndResult> {
  const { rows: [lease] } = await c.query(
    `SELECT * FROM prop_lease_agreements WHERE id = $1 AND property_id = $2 FOR UPDATE`,
    [leaseId, propertyId],
  );
  if (!lease) throw fail(404, 'LEASE_NOT_FOUND', 'Lease not found.');
  if (ENDED.includes(String(lease.status))) throw fail(409, 'LEASE_ALREADY_ENDED', 'This lease has already ended.');
  if (lease.status === 'DRAFT' || lease.status === 'PENDING') {
    throw fail(409, 'LEASE_NOT_SIGNED', 'This lease was never signed, so there is nothing to end. Delete the draft instead.');
  }

  const { rows: [{ today }] } = await c.query<{ today: string }>(
    `SELECT ((now() AT TIME ZONE 'America/Port_of_Spain')::date)::text AS today`);
  if (input.end_date > today) {
    throw fail(422, 'VALIDATION_ERROR',
      'That date is in the future. Record the move-out on or after the day the tenant actually leaves.');
  }
  const start = ymd(lease.start_date) ?? '';
  // A signed lease that falls through before move-in is cancelled: it ends on
  // its own start date and every untouched month is waived.
  const cancelledBeforeMoveIn = lease.status === 'SIGNED' && input.end_date < start;
  if (input.end_date < start && !cancelledBeforeMoveIn) {
    throw fail(422, 'VALIDATION_ERROR', 'The end date is before the lease started.');
  }
  const endDate = cancelledBeforeMoveIn ? start : input.end_date;

  const agreedEnd = ymd(lease.end_date);
  const outcome = cancelledBeforeMoveIn ? 'TERMINATED'
    : input.outcome ?? (agreedEnd && endDate >= agreedEnd ? 'EXPIRED' : 'TERMINATED');
  // end_date becomes the real last day; the agreement's own end date is kept in
  // the notes so it isn't lost (it is also in the signed PDF).
  const noteLine = (cancelledBeforeMoveIn
      ? `[Cancelled before move-in on ${input.end_date} — TERMINATED`
      : `[Ended ${endDate} — ${outcome}`)
    + (agreedEnd && agreedEnd !== endDate ? ` (agreement end date was ${agreedEnd})` : '')
    + (input.note ? `: ${input.note}` : '') + ']';

  const { rows: [updated] } = await c.query(
    `UPDATE prop_lease_agreements
        SET status = $2, end_date = $3::date,
            notes = CASE WHEN notes IS NULL OR notes = '' THEN $4 ELSE notes || E'\n' || $4 END,
            last_modified_at = now(), updated_at = now()
      WHERE id = $1 RETURNING *`,
    [leaseId, outcome, endDate, noteLine],
  );

  // Periods that start after the last day are no longer owed. A cancellation
  // waives from the start date itself, so its cut-off is the day before.
  const cutOff = cancelledBeforeMoveIn
    ? (await c.query<{ d: string }>(`SELECT ($1::date - 1)::text AS d`, [start])).rows[0].d
    : endDate;
  const waived = await waiveUntouchedPeriodsAfter(c, leaseId, cutOff, `lease ended ${endDate}`);

  const { rows: [open] } = await c.query<{ n: string; balance: string }>(
    `SELECT count(*) AS n, COALESCE(sum(amount_due_ttd - COALESCE(paid_amount_ttd, 0)), 0) AS balance
       FROM prop_rent_schedule
      WHERE lease_id = $1 AND status IN ('UPCOMING','REMINDER_SENT','LATE','PARTIAL')`,
    [leaseId],
  );

  await refreshOccupancy(c, propertyId, lease.unit_id as string | null);

  return {
    lease: updated,
    waived_periods: waived,
    open_periods: Number(open.n),
    open_balance_ttd: parseFloat(String(open.balance ?? 0)),
  };
}
