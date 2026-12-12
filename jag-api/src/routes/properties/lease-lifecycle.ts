// Lease lifecycle transitions — leasing audit §4.1, migration 067.
// The stages, and which ones count as occupied, are in lib/lease-stages.ts.
//
//   createLeaseTx       → DRAFT. Not occupied; editable (updateLeaseTx).
//   markLeaseSignedTx   DRAFT → SIGNED when Documenso completes or a wet-signed
//                       scan is uploaded (either counts, Robert 2026-11-25). A
//                       renewal's rent months are created here: the tenant is
//                       already in and the deposit is already held.
//   recordMoveInTx      on a SIGNED lease, the deposit (whatever is still owed)
//                       and the first month's rent are recorded together. That
//                       is when the rent months are created (Robert
//                       2026-11-25): calendar months from the lease's start
//                       month, the first prorated if the lease starts mid-month.
//                       ACTIVE at once if the start date has come.
//   advanceLeaseStages  daily, run by the 05:30 and 08:00 TT rent crons:
//                       SIGNED → ACTIVE on the start date; a lease superseded by
//                       a renewal or a later lease on the unit has its
//                       overlapping months waived and is EXPIRED once the new
//                       one starts; otherwise an ACTIVE lease past its end date
//                       becomes HOLDING_OVER (the lease's HOLDING OVER clause: a
//                       tenancy at will, still billed monthly); rolling months
//                       are topped up.
//   recordNoticeTx      ACTIVE | HOLDING_OVER → NOTICE: months after the vacate
//                       date waived, the EXIT checklist drafted.
//                       withdrawNoticeTx puts it back.
//   endLeaseTx          (lease-changes.ts) → EXPIRED | TERMINATED.
//
// Each unit's status (VACANT … NOTICE) follows from these stages: see
// lib/unit-status.ts. Signing, a withdrawn notice and the daily check switch the
// unit's listing off once it is let, so a let unit is never advertised.
//
// Everything runs inside the caller's withOwnerRLS transaction and throws the
// { status, code } errors that lease-changes.ts uses. Nothing here sends a
// message: the routes send receipts after COMMIT.

import type { PoolClient } from 'pg';
import { fail, ymd, refreshOccupancy, waiveUntouchedPeriodsAfter } from './lease-changes';
import {
  generateRentScheduleTx, recordRentPaymentTx, calculateFirstPeriodRent,
  type RecordPaymentInput, type RentRow,
} from './rent-schedule';
import { createDepositTx, type CreateDepositInput, type DepositRow } from './deposits';
import { TENANT_NAME_SQL } from '../../lib/tenant-lookup';
import { CURRENT_SQL, TT_TODAY_SQL } from '../../lib/lease-stages';
import { unlistTakenUnitsTx } from '../../lib/unit-status';
import { draftEntryChecklistTx, createRenewalNoticesTx, closeStaleEnquiriesTx } from '../../lib/leasing-handoffs';

type Row = Record<string, unknown>;
const num = (v: unknown): number => parseFloat(String(v ?? 0));

/** Lease, locked, with the tenant's display name. */
async function lockLease(c: PoolClient, propertyId: string, leaseId: string): Promise<Row> {
  const { rows: [lease] } = await c.query(
    `SELECT la.*, ${TENANT_NAME_SQL} AS tenant_name
       FROM prop_lease_agreements la
       JOIN prop_property_tenants pt ON pt.id = la.tenant_id
      WHERE la.id = $1 AND la.property_id = $2
        FOR UPDATE OF la`,
    [leaseId, propertyId],
  );
  if (!lease) throw fail(404, 'LEASE_NOT_FOUND', 'Lease not found.');
  return lease;
}

async function currentLease(c: PoolClient, leaseId: string): Promise<Row> {
  const { rows: [lease] } = await c.query(`SELECT * FROM prop_lease_agreements WHERE id = $1`, [leaseId]);
  return lease;
}

/** SIGNED → ACTIVE if the start date has come and the rent is set up (move-in paid, or a renewal). Returns the stage. */
async function activateIfDue(c: PoolClient, leaseId: string): Promise<string> {
  await c.query(
    `UPDATE prop_lease_agreements SET status = 'ACTIVE', last_modified_at = now(), updated_at = now()
      WHERE id = $1 AND status = 'SIGNED' AND start_date <= ${TT_TODAY_SQL}
        AND (move_in_paid_at IS NOT NULL OR renews_lease_id IS NOT NULL)`,
    [leaseId],
  );
  return String((await currentLease(c, leaseId)).status);
}

// ── Create ───────────────────────────────────────────────────────────────────

export interface NewLease {
  tenant_id: string;
  unit_id?: string | null;
  lease_type: string;
  start_date: string;
  end_date?: string | null;
  monthly_rent: number;
  security_deposit: number;
  payment_due_day: number;
  currency: string;
  late_fee_type: string;
  late_fee_value: number;
  late_fee_grace_days: number;
  notes?: string | null;
  /** The application this lease came from (migration 068), when set up from one. */
  application_id?: string | null;
}

/**
 * A new lease starts as a DRAFT. It used to be created ACTIVE and flip the
 * unit to rented, so an unsigned lease counted as occupied.
 */
export async function createLeaseTx(c: PoolClient, ownerId: string, propertyId: string, b: NewLease): Promise<Row> {
  const prop = await c.query(`SELECT id FROM prop_properties WHERE id = $1 AND is_active = true`, [propertyId]);
  if (prop.rows.length === 0) throw fail(404, 'PROPERTY_NOT_FOUND', 'Property not found.');

  const { rows: [lease] } = await c.query(
    `INSERT INTO prop_lease_agreements
       (owner_id, property_id, tenant_id, unit_id, lease_type, start_date, end_date,
        monthly_rent, security_deposit, payment_due_day, currency, status,
        late_fee_type, late_fee_value, late_fee_grace_days, notes, application_id)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,'DRAFT',$12,$13,$14,$15,$16)
     RETURNING *`,
    [
      ownerId, propertyId, b.tenant_id, b.unit_id ?? null, b.lease_type, b.start_date, b.end_date ?? null,
      b.monthly_rent, b.security_deposit, b.payment_due_day, b.currency,
      b.late_fee_type, b.late_fee_value, b.late_fee_grace_days, b.notes ?? null, b.application_id ?? null,
    ],
  );
  if (b.unit_id) {
    // Records made on this unit before the lease existed only reach the tenant
    // once linked (migrations 052, 054, 055): a deposit taken at approval, a
    // ticket raised during move-in, an ENTRY checklist drafted early.
    await c.query(
      `UPDATE prop_deposits SET lease_id = $1, tenant_id = $2
        WHERE unit_id = $3 AND owner_id = $4 AND lease_id IS NULL`,
      [lease.id, b.tenant_id, b.unit_id, ownerId],
    );
    await c.query(
      `UPDATE prop_maintenance_tickets SET tenant_id = $1
        WHERE unit_id = $2 AND owner_id = $3 AND tenant_id IS NULL`,
      [b.tenant_id, b.unit_id, ownerId],
    );
    await c.query(
      `UPDATE prop_handover_checklists SET tenant_id = $1
        WHERE unit_id = $2 AND owner_id = $3 AND tenant_id IS NULL`,
      [b.tenant_id, b.unit_id, ownerId],
    );
  }
  return lease;
}

// ── Signed ───────────────────────────────────────────────────────────────────

export interface SignedResult { stage: string; schedule_created: number; entry_checklist_id?: string | null }

/**
 * Call in the same transaction that records the signature (Documenso
 * completion, or the wet-signed upload). A lease already past DRAFT (a
 * re-uploaded scan, say) is left where it is.
 */
export async function markLeaseSignedTx(c: PoolClient, ownerId: string, leaseId: string): Promise<SignedResult> {
  const { rows: [lease] } = await c.query(
    `UPDATE prop_lease_agreements SET status = 'SIGNED', last_modified_at = now(), updated_at = now()
      WHERE id = $1 AND status IN ('DRAFT','PENDING') RETURNING *`,
    [leaseId],
  );
  if (!lease) return { stage: String((await currentLease(c, leaseId))?.status ?? ''), schedule_created: 0 };

  let created = 0;
  if (lease.renews_lease_id && lease.unit_id) {
    created = await generateRentScheduleTx(c, ownerId, leaseId);
    await supersedeTx(c, ownerId, leaseId);
  }
  const stage = await activateIfDue(c, leaseId);
  await refreshOccupancy(c, String(lease.property_id), (lease.unit_id as string | null) ?? null);
  // Let: off the booking page and out of the bot's list from now on.
  if (lease.unit_id) await unlistTakenUnitsTx(c, String(lease.unit_id));
  // Move-in checklist drafted now, as the move-out one is on notice (leasing-flow audit §3.4).
  const entryId = await draftEntryChecklistTx(c, lease);
  return { stage, schedule_created: created, entry_checklist_id: entryId };
}

// ── Move-in payment ──────────────────────────────────────────────────────────

export interface MoveInState {
  stage: string;
  move_in_paid_at: unknown;
  is_renewal: boolean;
  has_unit: boolean;
  tenant_name: string;
  deposit_required: number;
  deposit_held: number;
  deposit_outstanding: number;
  first_period: {
    start: string; end: string; amount_due: number; is_prorated: boolean;
    days_occupied: number; days_in_month: number;
  };
}

async function depositHeld(c: PoolClient, lease: Row): Promise<number> {
  const { rows: [r] } = await c.query<{ held: string }>(
    `SELECT COALESCE(SUM(amount_ttd), 0) AS held FROM prop_deposits
      WHERE status = 'HELD'
        AND (lease_id = $1 OR (lease_id IS NULL AND tenant_id = $2 AND unit_id IS NOT DISTINCT FROM $3))`,
    [lease.id, lease.tenant_id, lease.unit_id ?? null],
  );
  return num(r.held);
}

/** What the Record move-in payment dialog shows: deposit owed and the first month's amount. */
export async function moveInStateTx(c: PoolClient, propertyId: string, leaseId: string): Promise<MoveInState> {
  const { rows: [lease] } = await c.query(
    `SELECT la.*, ${TENANT_NAME_SQL} AS tenant_name
       FROM prop_lease_agreements la JOIN prop_property_tenants pt ON pt.id = la.tenant_id
      WHERE la.id = $1 AND la.property_id = $2`,
    [leaseId, propertyId],
  );
  if (!lease) throw fail(404, 'LEASE_NOT_FOUND', 'Lease not found.');
  const required = num(lease.security_deposit);
  const held = await depositHeld(c, lease);
  const first = calculateFirstPeriodRent(ymd(lease.start_date) ?? '', ymd(lease.end_date), num(lease.monthly_rent));
  return {
    stage: String(lease.status),
    move_in_paid_at: lease.move_in_paid_at ?? null,
    is_renewal: !!lease.renews_lease_id,
    has_unit: !!lease.unit_id,
    tenant_name: String(lease.tenant_name ?? ''),
    deposit_required: required,
    deposit_held: held,
    deposit_outstanding: Math.max(0, Math.round((required - held) * 100) / 100),
    first_period: {
      start: first.periodStart, end: first.periodEnd, amount_due: first.amountDue, is_prorated: first.isProrated,
      days_occupied: first.daysOccupied, days_in_month: first.daysInMonth,
    },
  };
}

export type MoveInDeposit = Omit<CreateDepositInput, 'unit_id' | 'lease_id' | 'tenant_id' | 'application_id' | 'tenant_name'>;

export interface MoveInInput {
  first_rent: RecordPaymentInput;
  /** Only when some of the deposit is still owed. */
  deposit?: MoveInDeposit;
  /** Start the rent months although part of the deposit is still owed. */
  allow_deposit_shortfall?: boolean;
}

export interface MoveInResult {
  lease: Row;
  replayed: boolean;
  schedule_created: number;
  first_period: RentRow;
  deposit: DepositRow | null;
  deposit_replayed: boolean;
  deposit_unit_number: string | undefined;
  deposit_input: CreateDepositInput | null;
  deposit_required: number;
  deposit_held: number;
}

/**
 * Records the move-in payment on a signed lease and creates its rent months.
 * The same request sent again (a double tap or a retry) is a replay: nothing
 * changes and nothing is re-sent. Throws 409 if the lease isn't signed, is a
 * renewal, or already has a different move-in payment; 422 if part of the
 * deposit is still owed (unless allow_deposit_shortfall) or the lease has no
 * unit (prop_rent_schedule.unit_id is NOT NULL; audit §3.9).
 */
export async function recordMoveInTx(
  c: PoolClient, ownerId: string, propertyId: string, leaseId: string, input: MoveInInput,
): Promise<MoveInResult> {
  const lease = await lockLease(c, propertyId, leaseId);
  const required = num(lease.security_deposit);

  if (lease.renews_lease_id) {
    throw fail(409, 'RENEWAL_NO_MOVE_IN',
      'This lease renews an earlier one, so its rent months started when it was signed. Record rent in Money → Rent.');
  }
  if (lease.move_in_paid_at) {
    // Replay check: the first month already carries exactly this payment.
    const r = input.first_rent;
    const { rows: [first] } = await c.query(
      `SELECT rs.*, u.unit_number, p.name AS property_name,
              (rs.status IN ('PAID','PARTIAL') AND rs.paid_amount_ttd = $2::numeric AND rs.paid_date = $3::date
               AND rs.payment_method = $4 AND COALESCE(rs.payment_reference, '') = $5) AS same
         FROM prop_rent_schedule rs
         JOIN prop_units u ON u.id = rs.unit_id
         LEFT JOIN prop_properties p ON p.id = u.property_id
        WHERE rs.lease_id = $1 ORDER BY rs.period_year, rs.period_month LIMIT 1`,
      [leaseId, r.paid_amount_ttd, r.paid_date, r.payment_method, r.payment_reference ?? ''],
    );
    if (first?.same) {
      delete first.same;
      return {
        lease: await currentLease(c, leaseId), replayed: true, schedule_created: 0, first_period: first,
        deposit: null, deposit_replayed: false, deposit_unit_number: undefined, deposit_input: null,
        deposit_required: required, deposit_held: await depositHeld(c, lease),
      };
    }
    throw fail(409, 'MOVE_IN_ALREADY_RECORDED', 'The move-in payment for this lease is already recorded.');
  }
  if (lease.status === 'DRAFT' || lease.status === 'PENDING') {
    throw fail(409, 'LEASE_NOT_SIGNED',
      'Sign the lease first: send it for e-signature, or upload the wet-signed scan.');
  }
  if (!['SIGNED', 'ACTIVE', 'HOLDING_OVER'].includes(String(lease.status))) {
    throw fail(409, 'LEASE_NOT_OPEN', 'This lease is on notice or has ended, so it takes no move-in payment.');
  }
  if (!lease.unit_id) {
    throw fail(422, 'NO_UNIT',
      'This lease covers a whole property, and rent months need a unit (leasing audit §3.9). Record its rent outside the schedule for now.');
  }

  // The deposit first: the shortfall check below counts it.
  let deposit: DepositRow | null = null;
  let depositReplayed = false;
  let depositUnitNumber: string | undefined;
  let depositInput: CreateDepositInput | null = null;
  if (input.deposit) {
    depositInput = {
      ...input.deposit,
      unit_id: String(lease.unit_id), lease_id: leaseId, tenant_id: String(lease.tenant_id),
      tenant_name: String(lease.tenant_name || 'Tenant'),
    };
    const d = await createDepositTx(c, ownerId, depositInput);
    deposit = d.row; depositReplayed = d.replay; depositUnitNumber = d.unitNumber;
  }
  const held = await depositHeld(c, lease);
  if (held + 0.005 < required && !input.allow_deposit_shortfall) {
    throw fail(422, 'DEPOSIT_OUTSTANDING',
      `TT$${(required - held).toFixed(2)} of the TT$${required.toFixed(2)} deposit is still owed. `
      + 'Record it with this payment, or choose to start anyway.');
  }

  const created = await generateRentScheduleTx(c, ownerId, leaseId);
  const { rows: [first] } = await c.query<{ id: string }>(
    `SELECT id FROM prop_rent_schedule WHERE lease_id = $1 ORDER BY period_year, period_month LIMIT 1`, [leaseId]);
  if (!first) throw fail(422, 'NO_RENT_MONTHS', 'No rent months could be created: check the lease dates.');
  const paid = await recordRentPaymentTx(c, ownerId, first.id, input.first_rent);
  if (!paid) throw fail(404, 'NOT_FOUND', 'The first rent month could not be found.');

  await c.query(
    `UPDATE prop_lease_agreements SET move_in_paid_at = now(), last_modified_at = now(), updated_at = now() WHERE id = $1`,
    [leaseId],
  );
  await activateIfDue(c, leaseId);
  await refreshOccupancy(c, propertyId, String(lease.unit_id));

  return {
    lease: await currentLease(c, leaseId), replayed: false, schedule_created: created, first_period: paid.row,
    deposit, deposit_replayed: depositReplayed, deposit_unit_number: depositUnitNumber, deposit_input: depositInput,
    deposit_required: required, deposit_held: held,
  };
}

// ── Daily check ──────────────────────────────────────────────────────────────

export interface StageSweepResult {
  activated: number; expired: number; holding_over: number; months_added: number;
  /** Units whose listing was switched off because they are let (lib/unit-status.ts). */
  unlisted: number;
  /** Renewal notices opened 90 days before a lease ends (lib/leasing-handoffs.ts). */
  renewal_notices: number;
  /** Enquiries closed after 30 days with no contact (lib/leasing-handoffs.ts). */
  stale_enquiries_closed: number;
}

/**
 * A lease is superseded by a renewal of it (renews_lease_id), or, once it is
 * past its own end date, by any later lease on the same unit that has been
 * signed. Its untouched months from the new lease's start are waived (two
 * leases must never bill the same month), and once the new lease has started
 * and the old one's end date has passed, the old one is EXPIRED. Scoped to one
 * new lease when `onlySuccessorId` is given (at signing).
 */
async function supersedeTx(c: PoolClient, ownerId: string, onlySuccessorId?: string): Promise<{ expired: Row[] }> {
  const { rows: pairs } = await c.query(
    `SELECT la.id, la.property_id, la.unit_id,
            (MIN(n.start_date) - 1)::text AS cut_off,
            (la.end_date IS NOT NULL AND la.end_date < ${TT_TODAY_SQL} AND MIN(n.start_date) <= ${TT_TODAY_SQL}) AS ends_now
       FROM prop_lease_agreements la
       JOIN prop_lease_agreements n
         ON n.id <> la.id AND n.status IN ${CURRENT_SQL}
        AND (n.renews_lease_id = la.id
             OR (la.end_date IS NOT NULL AND la.end_date < ${TT_TODAY_SQL}
                 AND n.unit_id IS NOT NULL AND n.unit_id = la.unit_id AND n.start_date > la.start_date))
      WHERE la.owner_id = $1 AND la.status IN ('ACTIVE','HOLDING_OVER')
        AND ($2::uuid IS NULL OR n.id = $2::uuid)
      GROUP BY la.id, la.property_id, la.unit_id, la.end_date`,
    [ownerId, onlySuccessorId ?? null],
  );
  const expired: Row[] = [];
  for (const p of pairs) {
    await waiveUntouchedPeriodsAfter(c, String(p.id), String(p.cut_off), 'superseded by a later lease');
    if (p.ends_now) {
      const { rows: [e] } = await c.query(
        `UPDATE prop_lease_agreements SET status = 'EXPIRED', last_modified_at = now(), updated_at = now()
          WHERE id = $1 RETURNING id, property_id, unit_id`,
        [p.id],
      );
      if (e) expired.push(e);
    }
  }
  return { expired };
}

/**
 * The daily lease check. Run by the rent crons (/queue-arrears-escalation at
 * 05:30 TT and /send-reminders at 08:00 TT), so it needs no cron of its own.
 * Safe to run any number of times.
 */
export async function advanceLeaseStages(c: PoolClient, ownerId: string): Promise<StageSweepResult> {
  // "property|unit" pairs whose occupancy needs recomputing at the end.
  const touched = new Set<string>();
  const note = (rows: Row[]) => rows.forEach(r => touched.add(`${r.property_id}|${r.unit_id ?? ''}`));

  // 1. Signed, rent set up, start date reached → ACTIVE.
  const { rows: activated } = await c.query(
    `UPDATE prop_lease_agreements SET status = 'ACTIVE', last_modified_at = now(), updated_at = now()
      WHERE owner_id = $1 AND status = 'SIGNED' AND start_date <= ${TT_TODAY_SQL}
        AND (move_in_paid_at IS NOT NULL OR renews_lease_id IS NOT NULL)
      RETURNING property_id, unit_id`,
    [ownerId],
  );
  note(activated);

  // 2. Superseded → overlapping months waived, EXPIRED once the new lease has started.
  const { expired } = await supersedeTx(c, ownerId);
  note(expired);

  // 3. Past its end date with nothing ending it → HOLDING_OVER (still billed monthly).
  const { rows: holding } = await c.query(
    `UPDATE prop_lease_agreements SET status = 'HOLDING_OVER', last_modified_at = now(), updated_at = now()
      WHERE owner_id = $1 AND status = 'ACTIVE' AND end_date IS NOT NULL AND end_date < ${TT_TODAY_SQL}
      RETURNING property_id, unit_id`,
    [ownerId],
  );
  note(holding);

  // 4. Keep rolling leases (month-to-month, or holding over) billed 12 months ahead.
  const { rows: rolling } = await c.query<{ id: string }>(
    `SELECT la.id FROM prop_lease_agreements la
      WHERE la.owner_id = $1 AND la.unit_id IS NOT NULL
        AND ((la.status = 'ACTIVE' AND la.end_date IS NULL) OR la.status = 'HOLDING_OVER')
        AND EXISTS (SELECT 1 FROM prop_rent_schedule rs WHERE rs.lease_id = la.id)`,
    [ownerId],
  );
  let monthsAdded = 0;
  for (const r of rolling) monthsAdded += await generateRentScheduleTx(c, ownerId, r.id);

  for (const key of touched) {
    const [propertyId, unitId] = key.split('|');
    await refreshOccupancy(c, propertyId, unitId || null);
  }

  // 5. A let or occupied unit still switched on for advertising (from before
  // the unit status existed, or occupied by hand) is switched off.
  const unlisted = await unlistTakenUnitsTx(c);

  // 6. Renewals start themselves 90 days out; 7. dead leads close after 30 days.
  const renewalNotices = await createRenewalNoticesTx(c, ownerId);
  const staleClosed = await closeStaleEnquiriesTx(c, ownerId);

  return {
    activated: activated.length, expired: expired.length, holding_over: holding.length,
    months_added: monthsAdded, unlisted: unlisted.length,
    renewal_notices: renewalNotices, stale_enquiries_closed: staleClosed,
  };
}

// ── Notice ───────────────────────────────────────────────────────────────────

export interface NoticeInput {
  /** The tenant's last day. */
  vacate_date: string;
  /** The day the notice arrived. Defaults to today (TT). */
  received_on?: string;
  note?: string;
}

export interface NoticeResult { lease: Row; waived_periods: number; exit_checklist_id: string | null }

const NOTICE_REASON = 'notice to vacate';

export async function recordNoticeTx(
  c: PoolClient, propertyId: string, leaseId: string, input: NoticeInput,
): Promise<NoticeResult> {
  const lease = await lockLease(c, propertyId, leaseId);
  const stage = String(lease.status);
  if (stage === 'NOTICE') throw fail(409, 'ALREADY_ON_NOTICE', 'This lease is already on notice. Withdraw it first to change the date.');
  if (stage === 'SIGNED') {
    throw fail(409, 'NOT_MOVED_IN', 'The tenant hasn\'t moved in yet. To cancel, use End lease instead.');
  }
  if (stage !== 'ACTIVE' && stage !== 'HOLDING_OVER') {
    throw fail(409, 'LEASE_NOT_OPEN', 'Only a lease that is running can be put on notice.');
  }
  const start = ymd(lease.start_date) ?? '';
  if (input.vacate_date < start) throw fail(422, 'VALIDATION_ERROR', 'The vacate date is before the lease started.');

  const { rows: [{ today }] } = await c.query<{ today: string }>(`SELECT ${TT_TODAY_SQL}::text AS today`);
  const receivedOn = input.received_on ?? today;
  const noteLine = `[Notice received ${receivedOn}: leaving ${input.vacate_date}${input.note ? ` — ${input.note}` : ''}]`;
  const { rows: [updated] } = await c.query(
    `UPDATE prop_lease_agreements
        SET status = 'NOTICE', notice_received_on = $2::date, vacate_date = $3::date,
            notes = CASE WHEN notes IS NULL OR notes = '' THEN $4 ELSE notes || E'\\n' || $4 END,
            last_modified_at = now(), updated_at = now()
      WHERE id = $1 RETURNING *`,
    [leaseId, receivedOn, input.vacate_date, noteLine],
  );

  const waived = await waiveUntouchedPeriodsAfter(c, leaseId, input.vacate_date, `${NOTICE_REASON} (leaving ${input.vacate_date})`);

  // Draft the EXIT checklist unless one is already open for this lease or tenant + unit.
  let exitId: string | null = null;
  if (lease.unit_id) {
    const { rows: [open] } = await c.query<{ id: string }>(
      `SELECT id FROM prop_handover_checklists
        WHERE type = 'EXIT' AND completed_at IS NULL
          AND (lease_id = $1 OR (tenant_id = $2 AND unit_id = $3))
        LIMIT 1`,
      [leaseId, lease.tenant_id, lease.unit_id],
    );
    if (open) {
      exitId = open.id;
    } else {
      const { rows: [made] } = await c.query<{ id: string }>(
        `INSERT INTO prop_handover_checklists (owner_id, unit_id, lease_id, tenant_id, type)
         VALUES ($1, $2, $3, $4, 'EXIT') RETURNING id`,
        [lease.owner_id, lease.unit_id, leaseId, lease.tenant_id],
      );
      exitId = made.id;
    }
  }
  return { lease: updated, waived_periods: waived, exit_checklist_id: exitId };
}

export interface WithdrawNoticeResult { lease: Row; restored_periods: number }

/** The tenant is staying after all: back to ACTIVE (or HOLDING_OVER past the end date), and the waived months return. */
export async function withdrawNoticeTx(c: PoolClient, propertyId: string, leaseId: string): Promise<WithdrawNoticeResult> {
  const lease = await lockLease(c, propertyId, leaseId);
  if (lease.status !== 'NOTICE') throw fail(409, 'NOT_ON_NOTICE', 'This lease is not on notice.');
  const { rows: [{ today }] } = await c.query<{ today: string }>(`SELECT ${TT_TODAY_SQL}::text AS today`);

  const { rows: [updated] } = await c.query(
    `UPDATE prop_lease_agreements
        SET status = CASE WHEN end_date IS NOT NULL AND end_date < ${TT_TODAY_SQL} THEN 'HOLDING_OVER' ELSE 'ACTIVE' END,
            notes = CASE WHEN notes IS NULL OR notes = '' THEN $2 ELSE notes || E'\\n' || $2 END,
            notice_received_on = NULL, vacate_date = NULL,
            last_modified_at = now(), updated_at = now()
      WHERE id = $1 RETURNING *`,
    [leaseId, `[Notice withdrawn ${today}]`],
  );
  // Only the months this notice waived, and only while still untouched.
  const { rowCount: restored } = await c.query(
    `UPDATE prop_rent_schedule SET status = 'UPCOMING', payment_reference = NULL
      WHERE lease_id = $1 AND status = 'WAIVED' AND paid_amount_ttd IS NULL
        AND payment_reference LIKE 'WAIVED: ${NOTICE_REASON}%'`,
    [leaseId],
  );
  // The EXIT checklist this notice drafted goes too, if nobody has started it.
  await c.query(
    `DELETE FROM prop_handover_checklists
      WHERE lease_id = $1 AND type = 'EXIT' AND completed_at IS NULL
        AND condition_items = '[]'::jsonb AND inventory_items = '[]'::jsonb AND photo_urls = '[]'::jsonb`,
    [leaseId],
  );
  // Staying after all: stop any early advertising of the unit.
  if (lease.unit_id) await unlistTakenUnitsTx(c, String(lease.unit_id));
  return { lease: updated, restored_periods: restored ?? 0 };
}
