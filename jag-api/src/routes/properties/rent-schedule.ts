// GET    /api/v1/properties/rent-schedule
// POST   /api/v1/properties/rent-schedule/generate
// GET    /api/v1/properties/rent-schedule/:id
// GET    /api/v1/properties/rent-schedule/:id/payment-slip
// POST   /api/v1/properties/rent-schedule/:id/record-payment
// GET    /api/v1/properties/rent-schedule/:id/receipt
// POST   /api/v1/properties/rent-schedule/:id/dismiss-ocr
// POST   /api/v1/properties/rent-schedule/:id/waive

import { Router, type Request, type Response, type NextFunction } from 'express';
import { z } from 'zod';
import { withOwnerRLS } from '../../middleware/rls';
import { propertiesPool } from '../../db/index';
import { logger } from '../../lib/logger';
import { ok, err } from '../../lib/response';
import { sendTemplate } from '../../lib/whatsapp';
import { getPaymentDetails } from '../../lib/payment-config';
import { BUCKET_DOCUMENTS, getObjectStream, getObjectStat } from '../../lib/minio';
import { nextDocNumber } from '../../lib/doc-numbers';
import { escapeHtml, isoDate } from '../../lib/html';
import type { PoolClient } from 'pg';

export const rentScheduleRouter = Router();

const IdParam = z.object({ id: z.string().uuid() });
const PayMethodEnum = z.enum(['BANK_TRANSFER','CHEQUE','CASH']);

const GenerateScheduleSchema = z.object({
  lease_id: z.string().uuid(),
}).strict();

const RecordPaymentSchema = z.object({
  paid_amount_ttd:   z.number().positive(),
  paid_date:         z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  payment_method:    PayMethodEnum,
  payment_reference: z.string().max(200).optional(),
  account_received:  z.string().max(200).optional(),
  idempotency_key:   z.string().min(1).max(100),
}).strict();

// Extra fields only ever set by the WhatsApp-OCR auto-record path (never by the
// manual form) — kept optional and separate from RecordPaymentSchema so the
// owner-facing API surface doesn't grow OCR-only fields.
export interface RecordPaymentInput {
  paid_amount_ttd: number;
  paid_date: string;
  payment_method: 'BANK_TRANSFER' | 'CHEQUE' | 'CASH';
  payment_reference?: string;
  account_received?: string;
  idempotency_key: string;
  payment_source?: 'MANUAL' | 'WHATSAPP_OCR';
  ocr_extracted_amount_ttd?: number;
  ocr_extracted_date?: string;
  ocr_confidence?: 'HIGH' | 'MEDIUM' | 'LOW';
  payment_slip_object_key?: string;
}

/** A rent period row as pg returns it (plus unit_number / property_name from the join). */
export type RentRow = Record<string, unknown> & {
  id: string; tenant_phone: string | null; tenant_name: string | null; unit_number: string | null;
  paid_amount_ttd: string; amount_due_ttd: string; paid_date: unknown; receipt_number: string | null;
  payment_method: string | null; period_year: number; period_month: number;
};

/** A payment refused because of the month's state. The route answers 409. */
export class RentPaymentRejected extends Error {
  readonly status = 409;
  constructor(readonly code: 'ALREADY_PAID' | 'PERIOD_WAIVED', message: string) { super(message); }
}

// Shared by the owner-facing POST /:id/record-payment route below and the
// WhatsApp payment-slip OCR auto-record path (whatsapp-webhook.ts) — both need
// identical status/receipt-number logic and the identical receipt WhatsApp
// send, so there is exactly one place that can record a rent payment.
//
// Idempotency (STD-11). Both forms send one idempotency_key per opened form,
// but prop_rent_schedule has nowhere to keep it (its own idempotency_key is the
// schedule-generation key), so it was accepted and never checked: a double tap
// or a retry recorded the payment again, with a new receipt number and a
// second WhatsApp receipt. Now the month's row is locked, and a request that
// matches the payment already on it (amount, date, method, reference) is a
// replay. It returns that row with `replayed: true` and sends nothing.
// A different payment on a PAID month, or any payment on a WAIVED one, throws
// RentPaymentRejected. A PARTIAL month still takes a new amount, which
// replaces the old one: there is one payment slot per month until the tenant
// ledger (leasing audit §4.2), and a per-payment key belongs on that ledger.
/** The database part of recordRentPayment, inside the caller's transaction (the lease move-in step uses it). Sends nothing. */
export async function recordRentPaymentTx(
  client: PoolClient, ownerId: string, scheduleId: string, body: RecordPaymentInput,
): Promise<{ row: RentRow; replayed: boolean } | null> {
  // Lock first. A concurrent double tap waits here until this one commits,
  // then reads the payment it recorded below and is treated as a replay.
  const { rows: [locked] } = await client.query(
    `SELECT id FROM prop_rent_schedule WHERE id = $1 AND owner_id = $2 FOR UPDATE`, [scheduleId, ownerId],
  );
  if (!locked) return null;
  const { rows: [existing] } = await client.query(
    `SELECT rs.*, u.unit_number, p.name AS property_name,
            (rs.status IN ('PAID','PARTIAL')
             AND rs.paid_amount_ttd = $2::numeric
             AND rs.paid_date = $3::date
             AND rs.payment_method = $4
             AND COALESCE(rs.payment_reference, '') = $5) AS is_replay
     FROM prop_rent_schedule rs
     JOIN prop_units u ON u.id = rs.unit_id
     LEFT JOIN prop_properties p ON p.id = u.property_id
     WHERE rs.id = $1`,
    [scheduleId, body.paid_amount_ttd, body.paid_date, body.payment_method, body.payment_reference ?? ''],
  );
  if (existing.is_replay) {
    delete existing.is_replay;
    return { row: existing, replayed: true };
  }
  if (existing.status === 'WAIVED') {
    throw new RentPaymentRejected('PERIOD_WAIVED', 'This month was waived, so no payment can be recorded against it.');
  }
  if (existing.status === 'PAID') {
    throw new RentPaymentRejected('ALREADY_PAID',
      `This month is already recorded as paid (receipt ${existing.receipt_number ?? '—'}). Nothing was changed.`);
  }

  const isPartial = parseFloat(String(body.paid_amount_ttd)) < parseFloat(String(existing.amount_due_ttd));
  const newStatus = isPartial ? 'PARTIAL' : 'PAID';

  // Was `RNT-<year>-<COUNT(*) of every rent period>` — no +1 and not unique,
  // so every payment recorded between two schedule generations got the SAME
  // receipt number. Now sequential (MAX+1, advisory lock, this transaction).
  const receiptNumber = await nextDocNumber(client, 'RENT_RECEIPT');

  // Robert confirming a WhatsApp-OCR-flagged period through the plain manual
  // form (RecordPaymentSchema, no OCR fields) must not lose the OCR audit
  // trail — default payment_source from whether the row already carries a
  // slip, and COALESCE the extract fields rather than overwriting with null.
  const paymentSource = body.payment_source ?? (existing.payment_slip_object_key ? 'WHATSAPP_OCR' : 'MANUAL');

  const { rows } = await client.query(
    `WITH updated AS (
       UPDATE prop_rent_schedule
       SET status = $1, paid_amount_ttd = $2, paid_date = $3, payment_method = $4,
           payment_reference = $5, account_received = $6, receipt_number = $7,
           payment_source = $8,
           ocr_extracted_amount_ttd = COALESCE($9, ocr_extracted_amount_ttd),
           ocr_extracted_date       = COALESCE($10, ocr_extracted_date),
           ocr_confidence           = COALESCE($11, ocr_confidence),
           payment_slip_object_key  = COALESCE($12, payment_slip_object_key),
           ocr_review_needed = false
       WHERE id = $13 AND owner_id = $14 RETURNING *
     )
     SELECT updated.*, u.unit_number, p.name AS property_name
     FROM updated
     JOIN prop_units u ON u.id = updated.unit_id
     LEFT JOIN prop_properties p ON p.id = u.property_id`,
    [newStatus, body.paid_amount_ttd, body.paid_date, body.payment_method,
     body.payment_reference ?? null, body.account_received ?? null, receiptNumber,
     paymentSource, body.ocr_extracted_amount_ttd ?? null,
     body.ocr_extracted_date ?? null, body.ocr_confidence ?? null,
     body.payment_slip_object_key ?? null,
     scheduleId, ownerId],
  );
  return { row: rows[0], replayed: false };
}

export async function recordRentPayment(
  ownerId: string, scheduleId: string, body: RecordPaymentInput,
): Promise<Record<string, unknown> | null> {
  const result = await withOwnerRLS(propertiesPool, ownerId, client => recordRentPaymentTx(client, ownerId, scheduleId, body));
  if (!result) return null;
  if (result.replayed) return { ...result.row, replayed: true };
  sendRentReceipt(result.row);
  return { ...result.row, replayed: false };
}

/** The tenant's WhatsApp receipt for a recorded payment (full or partial). Call after COMMIT; never throws. */
export function sendRentReceipt(row: RentRow): void {
  const isPartial = parseFloat(String(row.paid_amount_ttd)) < parseFloat(String(row.amount_due_ttd));
  const balance   = parseFloat(String(row.amount_due_ttd)) - parseFloat(String(row.paid_amount_ttd));
  const penalty   = parseFloat(String(row.amount_due_ttd)) * 0.05;

  if (row.tenant_phone) {
    if (isPartial) {
      // JAG_RENT_004 — partial payment received
      sendTemplate({
        to: row.tenant_phone,
        templateName: 'jag_rent_partial_payment',
        components: [{ type: 'body', parameters: [
          { type: 'text', text: row.tenant_name ?? '' },
          { type: 'text', text: row.unit_number ?? '' },
          { type: 'text', text: `TTD $${parseFloat(String(row.paid_amount_ttd)).toFixed(2)}` },
          { type: 'text', text: `TTD $${balance.toFixed(2)}` },
          { type: 'text', text: isoDate(row.paid_date) },
          { type: 'text', text: `TTD $${penalty.toFixed(2)}` },
          { type: 'text', text: process.env.JAG_MANAGER_PHONE ?? '' },
        ]}],
      }).catch(e => logger.warn({ entity: 'PROPERTIES', action: 'WA_PARTIAL_FAILED', error_message: (e as Error).message }));
    } else {
      // JAG_RENT_003 — full receipt
      sendTemplate({
        to: row.tenant_phone,
        templateName: 'jag_rent_receipt_full_v2',
        components: [{ type: 'body', parameters: [
          { type: 'text', text: row.tenant_name ?? '' },
          { type: 'text', text: String(row.receipt_number ?? '') },
          { type: 'text', text: isoDate(row.paid_date) },
          { type: 'text', text: `TTD $${parseFloat(String(row.paid_amount_ttd)).toFixed(2)}` },
          { type: 'text', text: row.payment_method ?? '' },
          { type: 'text', text: row.unit_number ?? '' },
          { type: 'text', text: `${row.period_year}-${String(row.period_month).padStart(2, '0')}` },
        ]}],
      }).catch(e => logger.warn({ entity: 'PROPERTIES', action: 'WA_RECEIPT_FAILED', error_message: (e as Error).message }));
    }
  }
}

const WaiveSchema = z.object({
  reason: z.string().min(1),
}).strict();

export interface ProratedPeriod {
  periodStart: string;
  periodEnd: string;
  daysOccupied: number;
  daysInMonth: number;
  amountDue: number;
  isProrated: boolean;
}

// Shared by generateRentSchedule() below and the move-in payment-request
// WhatsApp message (properties.ts send-for-signing) — both need to quote the
// same prorated first-month amount, so the day-count math lives in one place.
export function calculateProratedPeriod(monthStart: Date, monthEnd: Date, leaseStart: Date, leaseEnd: Date, monthlyRent: number): ProratedPeriod {
  const periodStart = monthStart < leaseStart ? leaseStart : monthStart;
  const periodEnd   = monthEnd > leaseEnd ? leaseEnd : monthEnd;
  const daysInMonth  = monthEnd.getDate();
  const daysOccupied = Math.round((periodEnd.getTime() - periodStart.getTime()) / 86400000) + 1;
  const isProrated   = daysOccupied < daysInMonth;
  const amountDue    = isProrated
    ? Math.round((monthlyRent / daysInMonth) * daysOccupied * 100) / 100
    : monthlyRent;
  return {
    periodStart: periodStart.toISOString().slice(0, 10),
    periodEnd: periodEnd.toISOString().slice(0, 10),
    daysOccupied, daysInMonth, amountDue, isProrated,
  };
}

/**
 * A date as local midnight. A 'YYYY-MM-DD' string given to new Date() is UTC
 * midnight, which is the previous evening in Trinidad, so the day would be off
 * by one on any machine set to TT time. pg hands DATE columns back as a Date
 * at local midnight already; those pass through unchanged.
 */
function localDate(v: string | Date): Date {
  if (typeof v === 'string' && /^\d{4}-\d{2}-\d{2}/.test(v)) return new Date(+v.slice(0, 4), +v.slice(5, 7) - 1, +v.slice(8, 10));
  return new Date(v);
}

// Convenience wrapper for just the lease's first calendar-month period —
// what a move-in payment request needs to quote before a rent schedule exists.
export function calculateFirstPeriodRent(startDate: string, endDate: string | null | undefined, monthlyRent: number): ProratedPeriod {
  const start = localDate(startDate);
  const monthStart = new Date(start.getFullYear(), start.getMonth(), 1);
  const monthEnd   = new Date(start.getFullYear(), start.getMonth() + 1, 0);
  const end = endDate ? localDate(endDate) : monthEnd;
  return calculateProratedPeriod(monthStart, monthEnd, start, end, monthlyRent);
}

export async function generateRentSchedule(ownerId: string, leaseId: string): Promise<number> {
  return withOwnerRLS(propertiesPool, ownerId, client => generateRentScheduleTx(client, ownerId, leaseId));
}

/** Same as generateRentSchedule(), inside the caller's transaction (lease edit rebuilds the schedule atomically). */
export async function generateRentScheduleTx(client: PoolClient, ownerId: string, leaseId: string): Promise<number> {
  // NOTE: previously joined prop_applications and referenced l.tenant_name /
  // l.rent_amount_ttd / l.rent_due_day — none of those exist on
  // prop_lease_agreements (confirmed against the live schema), so this query
  // has always thrown "column does not exist" and generateRentSchedule has
  // never successfully run. Fixed to use the real columns (monthly_rent,
  // payment_due_day) and the real tenant linkage (prop_property_tenants via
  // tenant_id), matching the pattern already used in properties.ts.
  const { rows: [lease] } = await client.query(
    `SELECT l.*, u.id AS unit_id_val,
            CASE WHEN pt.is_company AND pt.company_name IS NOT NULL THEN pt.company_name
                 ELSE TRIM(CONCAT(pt.first_name, ' ', COALESCE(pt.last_name, ''))) END AS t_name,
            COALESCE(pt.phone, '') AS t_phone,
            COALESCE(pt.email, '') AS t_email
     FROM prop_lease_agreements l
     LEFT JOIN prop_units u ON u.id = l.unit_id
     JOIN prop_property_tenants pt ON pt.id = l.tenant_id
     WHERE l.id = $1 AND l.owner_id = $2`,
    [leaseId, ownerId],
  );
  if (!lease) throw new Error('Lease not found');

  const start = new Date(lease.start_date as string);
  // A month-to-month lease (no end date — the lease form and the agreement
  // template both allow it) used to get ZERO periods: new Date(null) is 1970,
  // so the loop below never ran and the UI said "already fully scheduled".
  // Schedule a rolling 12 months instead (from the later of its start and
  // this month); Generate again tops it up, and ending the lease waives the
  // periods after the move-out date. A lease HOLDING_OVER (past its end date
  // with no notice: a tenancy at will under the lease's HOLDING OVER clause,
  // every covenant still binding) rolls the same way; the daily lease check
  // (advanceLeaseStages) tops both up.
  let end: Date;
  if (lease.end_date && lease.status !== 'HOLDING_OVER') {
    end = new Date(lease.end_date as string);
  } else {
    const now  = new Date();
    const base = start > now ? start : now;
    end = new Date(base.getFullYear(), base.getMonth() + 12, 0);
  }
  const rent  = parseFloat(String(lease.monthly_rent ?? 0));
  const dueDay = (lease.payment_due_day as number | undefined) ?? 1;
  let inserted = 0;
  let current = new Date(start.getFullYear(), start.getMonth(), 1);

  while (current <= end) {
    const yr = current.getFullYear();
    const mo = current.getMonth() + 1;
    const monthStart = new Date(yr, current.getMonth(), 1);
    const monthEnd   = new Date(yr, current.getMonth() + 1, 0); // last calendar day of this month
    // Clip the billing period to the lease's actual start/end within this
    // calendar month — a lease starting the 20th only occupies 12 of July's
    // 31 days, so it's charged 12/31 of the monthly rent, not the full month.
    const period = calculateProratedPeriod(monthStart, monthEnd, start, end, rent);
    const periodStartDate = monthStart < start ? start : monthStart;

    // A prorated first period is due on move-in day itself, not the lease's
    // recurring due-day (which may fall before the tenant even moves in).
    const dueDate = periodStartDate > monthStart
      ? periodStartDate
      : new Date(yr, current.getMonth(), Math.min(dueDay, period.daysInMonth));

    const idem = `${leaseId}-${yr}-${mo}`;
    const { rowCount } = await client.query(
      `INSERT INTO prop_rent_schedule
         (owner_id, lease_id, unit_id, tenant_name, tenant_phone, tenant_email,
          period_year, period_month, due_date, amount_due_ttd,
          period_start_date, period_end_date, is_prorated, idempotency_key)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14)
       ON CONFLICT (lease_id, period_year, period_month) DO NOTHING`,
      [ownerId, leaseId, lease.unit_id_val ?? lease.unit_id,
       lease.t_name ?? '', lease.t_phone ?? '', lease.t_email ?? '',
       yr, mo, dueDate.toISOString().slice(0, 10), period.amountDue,
       period.periodStart, period.periodEnd, period.isProrated, idem],
    );
    inserted += rowCount ?? 0;
    current.setMonth(current.getMonth() + 1);
  }
  return inserted;
}

rentScheduleRouter.get('/', async (req: Request, res: Response, next: NextFunction) => {
  try {
    const ownerId = req.rlsCtx.userId;
    if (!ownerId) return void res.status(401).json(err('Unauthorised', 'UNAUTHORIZED'));

    const unitId    = req.query['unit_id'] as string | undefined;
    const leaseId   = req.query['lease_id'] as string | undefined;
    const status    = req.query['status'] as string | undefined;
    const year      = req.query['year'] as string | undefined;
    const tenantId  = req.query['tenant_id'] as string | undefined;
    const needsOcrReview = req.query['ocr_review_needed'] as string | undefined;

    const rows = await withOwnerRLS(propertiesPool, ownerId, async client => {
      const conds: string[] = [];
      const vals: unknown[] = [ownerId];
      if (unitId)   { vals.push(unitId);   conds.push(`rs.unit_id = $${vals.length}`); }
      if (leaseId)  { vals.push(leaseId);  conds.push(`rs.lease_id = $${vals.length}`); }
      if (status)   { vals.push(status);   conds.push(`rs.status = $${vals.length}`); }
      if (year)     { vals.push(parseInt(year, 10)); conds.push(`rs.period_year = $${vals.length}`); }
      // rent schedule has no tenant_id of its own -- lease_id is NOT NULL, so
      // tenant_id is always reachable via the lease (same as leases/renewals).
      if (tenantId) { vals.push(tenantId); conds.push(`l.tenant_id = $${vals.length}`); }
      if (needsOcrReview === 'true') { conds.push(`rs.ocr_review_needed = true`); }
      const where = conds.length ? ' AND ' + conds.join(' AND ') : '';
      const { rows: r } = await client.query(
        `SELECT rs.*, u.unit_number, p.name AS property_name
         FROM prop_rent_schedule rs
         JOIN prop_units u ON u.id = rs.unit_id
         JOIN prop_lease_agreements l ON l.id = rs.lease_id
         LEFT JOIN prop_properties p ON p.id = u.property_id
         WHERE rs.owner_id = $1${where}
         ORDER BY rs.due_date DESC LIMIT 500`,
        vals,
      );
      return r;
    });
    res.json(ok(rows));
  } catch (e) { next(e); }
});

rentScheduleRouter.post('/generate', async (req: Request, res: Response, next: NextFunction) => {
  try {
    const ownerId = req.rlsCtx.userId;
    if (!ownerId) return void res.status(401).json(err('Unauthorised', 'UNAUTHORIZED'));
    const { lease_id } = GenerateScheduleSchema.parse(req.body);
    const inserted = await generateRentSchedule(ownerId, lease_id);
    res.json(ok({ generated: inserted }));
  } catch (e) { next(e); }
});

/**
 * Rent periods that get the D-5 reminder today: due exactly 5 days from now,
 * not yet reminded, still UPCOMING / REMINDER_SENT.
 *
 * Once, exactly 5 days out. The approved copy is fixed text — "your rent for
 * {{2}} is due in 5 days" — so any other day makes it false. This used to be
 * "due_date <= today + 5, LATE included, re-sent every 23 h", which sent "due in
 * 5 days" every morning from D-5 until paid — to tenants already weeks late too.
 * A missed cron run skips D-5 for that period; D-1 (send-reminders-d1) and D+1
 * (send-missed-d1) still fire.
 *
 * Reads tenant_phone/tenant_name from rs itself (denormalized by
 * generateRentSchedule): an older version joined prop_lease_agreements for them,
 * and the lease table has no such columns.
 */
export async function d5ReminderCandidates(client: PoolClient, ownerId: string): Promise<Record<string, unknown>[]> {
  const { rows } = await client.query<Record<string, unknown>>(
    `SELECT rs.id, rs.period_year, rs.period_month, rs.amount_due_ttd, rs.due_date,
            rs.tenant_phone, rs.tenant_name
     FROM prop_rent_schedule rs
     WHERE rs.owner_id = $1
       AND rs.status IN ('UPCOMING','REMINDER_SENT')
       AND rs.reminder_d5_sent_at IS NULL
       AND rs.due_date = CURRENT_DATE + 5`,
    [ownerId],
  );
  return rows;
}

/**
 * The daily lease check (lease-lifecycle.ts → advanceLeaseStages) rides on the
 * rent crons, so it needs no cron of its own. A failure is logged and never
 * stops the rent run. Imported lazily because lease-lifecycle imports this
 * module, so a static import would be circular.
 */
async function runDailyLeaseCheck(ownerId: string): Promise<Record<string, unknown>> {
  try {
    const { advanceLeaseStages } = await import('./lease-lifecycle');
    const r = await withOwnerRLS(propertiesPool, ownerId, c => advanceLeaseStages(c, ownerId));
    logger.info({ entity: 'LEASES', action: 'DAILY_STAGE_CHECK', user_id: ownerId, ...r });
    return { ...r };
  } catch (e) {
    logger.warn({ entity: 'LEASES', action: 'DAILY_STAGE_CHECK_FAILED', user_id: ownerId, error_message: (e as Error).message });
    return { error: (e as Error).message };
  }
}

// ── Batch: cron sends the D-5 reminder (once per period) ─────────────────────
rentScheduleRouter.post('/send-reminders', async (req: Request, res: Response, next: NextFunction) => {
  try {
    const ownerId = req.rlsCtx.userId;
    if (!ownerId) return void res.status(401).json(err('Unauthorised', 'UNAUTHORIZED'));
    const leaseStages = await runDailyLeaseCheck(ownerId);

    const sent: string[] = [];
    const rows = await withOwnerRLS(propertiesPool, ownerId, client => d5ReminderCandidates(client, ownerId));

    for (const row of rows) {
      if (!row['tenant_phone']) continue;
      try {
        // Approved template body (Meta, id 1241349158007686) is only 2 placeholders —
        // "Hi {{1}}, ... your rent for {{2}} is due in 5 days. We'll send full payment
        // details closer to the date." — it never mentions an amount. A 3rd `currency`
        // parameter was being sent here with no matching {{3}} in the template, which
        // Meta rejects outright (#132000 "number of params does not match"), so this
        // send has never once succeeded — every "d5_complete" cron log line reporting
        // sent:0 was this, not (only) the wrong-owner-context bug it was found next to.
        await sendTemplate({
          to: String(row['tenant_phone']),
          templateName: 'jag_rent_reminder_d5',
          languageCode: 'en_US',
          components: [{ type: 'body', parameters: [
            { type: 'text', text: String(row['tenant_name'] ?? '') },
            { type: 'text', text: `${row['period_year']}/${String(row['period_month']).padStart(2,'0')}` },
          ]}],
        });
        await withOwnerRLS(propertiesPool, ownerId, async client => {
          await client.query(
            `UPDATE prop_rent_schedule SET reminder_d5_sent_at = NOW(), status = CASE WHEN status = 'UPCOMING' THEN 'REMINDER_SENT' ELSE status END WHERE id = $1`,
            [row['id']],
          );
        });
        sent.push(String(row['id']));
      } catch { /* skip on WA error */ }
    }

    logger.info({ entity: 'RENT_REMINDERS', action: 'batch_complete', sent: sent.length, user_id: ownerId, severity: 'INFO' });
    res.json(ok({ sent: sent.length, lease_stages: leaseStages }));
  } catch (e) { next(e); }
});

// ── Batch: D-1 urgent reminder ────────────────────────────────────────────────
rentScheduleRouter.post('/send-reminders-d1', async (req: Request, res: Response, next: NextFunction) => {
  try {
    const ownerId = req.rlsCtx.userId;
    if (!ownerId) return void res.status(401).json(err('Unauthorised', 'UNAUTHORIZED'));

    const pay = getPaymentDetails();
    const sent: string[] = [];

    const rows = await withOwnerRLS(propertiesPool, ownerId, async client => {
      const { rows: r } = await client.query<Record<string, unknown>>(
        `SELECT rs.id, rs.amount_due_ttd, rs.due_date, rs.tenant_name, rs.tenant_phone,
                u.unit_number, p.name AS property_name
         FROM prop_rent_schedule rs
         JOIN prop_units u ON u.id = rs.unit_id
         LEFT JOIN prop_properties p ON p.id = u.property_id
         WHERE rs.owner_id = $1
           AND rs.status IN ('UPCOMING','REMINDER_SENT')
           AND rs.due_date = CURRENT_DATE + INTERVAL '1 day'
           AND (rs.d1_reminder_sent_at IS NULL)`,
        [ownerId],
      );
      return r;
    });

    for (const row of rows) {
      if (!row['tenant_phone']) continue;
      try {
        await sendTemplate({
          to: String(row['tenant_phone']),
          templateName: 'jag_rent_reminder_d1',
          components: [{ type: 'body', parameters: [
            { type: 'text', text: String(row['tenant_name'] ?? '') },
            { type: 'text', text: String(row['property_name'] ?? '') },
            { type: 'text', text: String(row['unit_number'] ?? '') },
            { type: 'text', text: `TTD $${parseFloat(String(row['amount_due_ttd'] ?? 0)).toFixed(2)}` },
            { type: 'text', text: isoDate(row['due_date']) },
            { type: 'text', text: pay.payee },
            { type: 'text', text: pay.bank },
            { type: 'text', text: pay.acctType },
            { type: 'text', text: pay.acctNo },
            { type: 'text', text: String(row['tenant_name'] ?? '') },
            { type: 'text', text: String(row['unit_number'] ?? '') },
          ]}],
        });
        await withOwnerRLS(propertiesPool, ownerId, async client => {
          await client.query(
            `UPDATE prop_rent_schedule SET d1_reminder_sent_at = NOW() WHERE id = $1`, [row['id']],
          );
        });
        sent.push(String(row['id']));
      } catch { /* skip */ }
    }
    res.json(ok({ sent: sent.length }));
  } catch (e) { next(e); }
});

/**
 * Marks every unpaid month past its due date LATE: UPCOMING / REMINDER_SENT
 * become LATE, and PARTIAL, PAID and WAIVED are left alone.
 *
 * LATE used to be set only inside a successful D+1 WhatsApp send. That needed a
 * phone on file, a send that worked, and the cron running on exactly D+1. One
 * failed send, and the month never showed as late, was missing from the
 * morning brief's late count, and was never escalated. LATE still means "past
 * the due date". The lease's grace days apply to the late fee, which isn't
 * charged yet (leasing audit §4.2). The D+1 and escalation crons run this
 * first.
 */
export async function markLatePeriods(client: PoolClient, ownerId: string): Promise<number> {
  const { rowCount } = await client.query(
    `UPDATE prop_rent_schedule SET status = 'LATE'
     WHERE owner_id = $1 AND status IN ('UPCOMING','REMINDER_SENT') AND due_date < CURRENT_DATE`,
    [ownerId],
  );
  return rowCount ?? 0;
}

// ── Batch: D+1 missed payment notice ─────────────────────────────────────────
rentScheduleRouter.post('/send-missed-d1', async (req: Request, res: Response, next: NextFunction) => {
  try {
    const ownerId = req.rlsCtx.userId;
    if (!ownerId) return void res.status(401).json(err('Unauthorised', 'UNAUTHORIZED'));

    const sent: string[] = [];
    // Skips a month whose payment slip is waiting for Robert's review: the
    // tenant says they've paid, so "you missed your payment" would be wrong.
    const { rows, markedLate } = await withOwnerRLS(propertiesPool, ownerId, async client => {
      const markedLate = await markLatePeriods(client, ownerId);
      const { rows: r } = await client.query<Record<string, unknown>>(
        `SELECT rs.id, rs.amount_due_ttd, rs.due_date, rs.tenant_name, rs.tenant_phone,
                u.unit_number
         FROM prop_rent_schedule rs
         JOIN prop_units u ON u.id = rs.unit_id
         WHERE rs.owner_id = $1
           AND rs.status IN ('UPCOMING','REMINDER_SENT','LATE')
           AND rs.due_date = CURRENT_DATE - INTERVAL '1 day'
           AND rs.missed_d1_sent_at IS NULL
           AND NOT COALESCE(rs.ocr_review_needed, false)`,
        [ownerId],
      );
      return { rows: r, markedLate };
    });

    const pay = getPaymentDetails();
    for (const row of rows) {
      if (!row['tenant_phone']) continue;
      const penalty = parseFloat(String(row['amount_due_ttd'] ?? 0)) * 0.05;
      try {
        await sendTemplate({
          to: String(row['tenant_phone']),
          templateName: 'jag_rent_missed_d1',
          components: [{ type: 'body', parameters: [
            { type: 'text', text: String(row['tenant_name'] ?? '') },
            { type: 'text', text: String(row['unit_number'] ?? '') },
            { type: 'text', text: `TTD $${parseFloat(String(row['amount_due_ttd'] ?? 0)).toFixed(2)}` },
            { type: 'text', text: isoDate(row['due_date']) },
            { type: 'text', text: `TTD $${penalty.toFixed(2)}` },
            { type: 'text', text: pay.payee },
            { type: 'text', text: pay.bank },
            { type: 'text', text: pay.acctType },
            { type: 'text', text: pay.acctNo },
            { type: 'text', text: process.env.JAG_MANAGER_PHONE ?? '' },
          ]}],
        });
        // Status is not touched here: markLatePeriods already set LATE, and
        // setting it again would undo a payment recorded during this run.
        await withOwnerRLS(propertiesPool, ownerId, async client => {
          await client.query(
            `UPDATE prop_rent_schedule SET missed_d1_sent_at = NOW() WHERE id = $1`, [row['id']],
          );
        });
        sent.push(String(row['id']));
      } catch { /* skip */ }
    }
    res.json(ok({ sent: sent.length, marked_late: markedLate }));
  } catch (e) { next(e); }
});

/** How many days a missed D+7 / D+14 run can still catch up. Older months are left to Robert. */
const ESCALATION_CATCH_UP_DAYS = 7;

/**
 * Months due for the D+7 formal demand (days = 7) or the D+14 legal notice
 * (days = 14). A month qualifies if it is LATE, at least `days` but fewer than
 * days + 7 overdue, has no approval of this type raised before (PENDING, SENT
 * or DISMISSED), and has no tenant payment slip waiting for review.
 *
 * The old rule was "exactly `days` overdue", so one missed cron run skipped the
 * escalation for good. With a window, a dismissed approval has to count as
 * raised too, or it would come back every day. The catch-up is capped at 7
 * days so the first run after this change doesn't queue demands for old months.
 * Both go to WA Approvals, never straight to the tenant.
 */
export async function arrearsEscalationCandidates(
  client: PoolClient, ownerId: string, days: number, approvalType: string,
): Promise<Record<string, unknown>[]> {
  const { rows } = await client.query<Record<string, unknown>>(
    `SELECT rs.id, rs.period_year, rs.period_month, rs.amount_due_ttd, rs.due_date,
            rs.tenant_name, rs.tenant_phone, u.unit_number, p.name AS property_name,
            (CURRENT_DATE - rs.due_date)::int AS days_overdue
     FROM prop_rent_schedule rs
     JOIN prop_units u ON u.id = rs.unit_id
     LEFT JOIN prop_properties p ON p.id = u.property_id
     WHERE rs.owner_id = $1
       AND rs.status = 'LATE'
       AND NOT COALESCE(rs.ocr_review_needed, false)
       AND rs.due_date <= CURRENT_DATE - $3::int
       AND rs.due_date >  CURRENT_DATE - $4::int
       AND NOT EXISTS (
         SELECT 1 FROM prop_wa_pending_approvals pa
         WHERE pa.related_id = rs.id AND pa.approval_type = $2
       )
     ORDER BY rs.due_date, rs.id`,
    [ownerId, approvalType, days, days + ESCALATION_CATCH_UP_DAYS],
  );
  return rows;
}

// ── Batch: queue D+7 and D+14 arrears escalations for owner approval ──────────
rentScheduleRouter.post('/queue-arrears-escalation', async (req: Request, res: Response, next: NextFunction) => {
  try {
    const ownerId = req.rlsCtx.userId;
    if (!ownerId) return void res.status(401).json(err('Unauthorised', 'UNAUTHORIZED'));

    const queued: string[] = [];
    const pay = getPaymentDetails();
    const leaseStages = await runDailyLeaseCheck(ownerId);
    await withOwnerRLS(propertiesPool, ownerId, client => markLatePeriods(client, ownerId));

    for (const [days, approvalType, templateName] of [
      [7,  'RENT_FORMAL_DEMAND', 'jag_rent_formal_demand'],
      [14, 'RENT_LEGAL_NOTICE',  'jag_rent_legal_notice'],
    ] as [number, string, string][]) {
      const rows = await withOwnerRLS(propertiesPool, ownerId,
        client => arrearsEscalationCandidates(client, ownerId, days, approvalType));

      for (const row of rows) {
        if (!row['tenant_phone']) continue;
        const balance = parseFloat(String(row['amount_due_ttd'] ?? 0));
        const penalty = balance * 0.05;
        const total   = balance + penalty;
        const label   = `${row['unit_number']} — ${row['tenant_name']} — ${row['days_overdue']} days overdue`;

        await withOwnerRLS(propertiesPool, ownerId, async client => {
          await client.query(
            `INSERT INTO prop_wa_pending_approvals
               (owner_id, approval_type, template_name, to_phone, components, context_label, related_id)
             VALUES ($1,$2,$3,$4,$5,$6,$7)`,
            [ownerId, approvalType, templateName, row['tenant_phone'],
             JSON.stringify([{ type: 'body', parameters: [
               { type: 'text', text: String(row['tenant_name'] ?? '') },
               { type: 'text', text: String(row['unit_number'] ?? '') },
               { type: 'text', text: String(row['property_name'] ?? '') },
               { type: 'text', text: String(row['days_overdue'] ?? days) },
               { type: 'text', text: `TTD $${balance.toFixed(2)}` },
               { type: 'text', text: `TTD $${penalty.toFixed(2)}` },
               { type: 'text', text: `TTD $${total.toFixed(2)}` },
               { type: 'text', text: pay.payee },
               { type: 'text', text: pay.bank },
               { type: 'text', text: pay.acctType },
               { type: 'text', text: pay.acctNo },
               { type: 'text', text: process.env.JAG_MANAGER_PHONE ?? '' },
             ]}]),
             label, row['id']],
          );
        });
        queued.push(String(row['id']));
      }
    }

    res.json(ok({ queued: queued.length, lease_stages: leaseStages }));
  } catch (e) { next(e); }
});

rentScheduleRouter.get('/:id', async (req: Request, res: Response, next: NextFunction) => {
  try {
    const ownerId = req.rlsCtx.userId;
    if (!ownerId) return void res.status(401).json(err('Unauthorised', 'UNAUTHORIZED'));
    const { id } = IdParam.parse(req.params);

    const row = await withOwnerRLS(propertiesPool, ownerId, async client => {
      const { rows } = await client.query(
        `SELECT rs.*, u.unit_number, p.name AS property_name
         FROM prop_rent_schedule rs
         JOIN prop_units u ON u.id = rs.unit_id
         LEFT JOIN prop_properties p ON p.id = u.property_id
         WHERE rs.id = $1 AND rs.owner_id = $2`,
        [id, ownerId],
      );
      return rows[0] ?? null;
    });
    if (!row) return void res.status(404).json(err('Rent period not found', 'NOT_FOUND'));
    res.json(ok(row));
  } catch (e) { next(e); }
});

// Streams the tenant's WhatsApp payment-slip photo for a period flagged
// ocr_review_needed — same auth-gated streaming pattern as GET
// /wa-inbox/media/:id, keyed here by rent_schedule.id instead of the WhatsApp
// message id since that's what the Record Payment review UI has on hand.
rentScheduleRouter.get('/:id/payment-slip', async (req: Request, res: Response, next: NextFunction) => {
  try {
    const ownerId = req.rlsCtx.userId;
    if (!ownerId) return void res.status(401).json(err('Unauthorised', 'UNAUTHORIZED'));
    const { id } = IdParam.parse(req.params);

    const key = await withOwnerRLS(propertiesPool, ownerId, async client => {
      const { rows } = await client.query<{ payment_slip_object_key: string | null }>(
        `SELECT payment_slip_object_key FROM prop_rent_schedule WHERE id = $1 AND owner_id = $2`,
        [id, ownerId],
      );
      return rows[0]?.payment_slip_object_key ?? null;
    });
    if (!key) return void res.status(404).json(err('No payment slip on this period', 'NOT_FOUND'));

    const [stream, stat] = await Promise.all([
      getObjectStream(BUCKET_DOCUMENTS, key),
      getObjectStat(BUCKET_DOCUMENTS, key),
    ]);
    res.set({ 'Content-Type': stat.contentType, 'Cache-Control': 'private, no-cache' });
    stream.pipe(res);
  } catch (e) { next(e); }
});

rentScheduleRouter.post('/:id/record-payment', async (req: Request, res: Response, next: NextFunction) => {
  try {
    const ownerId = req.rlsCtx.userId;
    if (!ownerId) return void res.status(401).json(err('Unauthorised', 'UNAUTHORIZED'));
    const { id } = IdParam.parse(req.params);
    const body = RecordPaymentSchema.parse(req.body);

    // No payment_source here — recordRentPayment infers WHATSAPP_OCR vs MANUAL
    // from whether this period already carries a slip (see its own comment).
    // A replay (double tap, retry) answers 200 with the payment already
    // recorded and `replayed: true`, and sends no second receipt.
    const row = await recordRentPayment(ownerId, id, body);
    if (!row) return void res.status(404).json(err('Rent period not found', 'NOT_FOUND'));
    res.json(ok(row));
  } catch (e) {
    if (e instanceof RentPaymentRejected) return void res.status(e.status).json(err(e.message, e.code));
    next(e);
  }
});

rentScheduleRouter.get('/:id/receipt', async (req: Request, res: Response, next: NextFunction) => {
  try {
    const ownerId = req.rlsCtx.userId;
    if (!ownerId) return void res.status(401).json(err('Unauthorised', 'UNAUTHORIZED'));
    const { id } = IdParam.parse(req.params);

    const row = await withOwnerRLS(propertiesPool, ownerId, async client => {
      const { rows } = await client.query(
        `SELECT rs.*, u.unit_number, p.name AS property_name, p.address_line1
         FROM prop_rent_schedule rs
         JOIN prop_units u ON u.id = rs.unit_id
         LEFT JOIN prop_properties p ON p.id = u.property_id
         WHERE rs.id = $1 AND rs.owner_id = $2 AND rs.status IN ('PAID','PARTIAL')`,
        [id, ownerId],
      );
      return rows[0] ?? null;
    });
    if (!row) return void res.status(404).json(err('Rent payment record not found or not yet paid', 'NOT_FOUND'));

    const html = generateRentReceiptHtml(row);
    res.setHeader('Content-Type', 'text/html');
    res.send(html);
  } catch (e) { next(e); }
});

// Clears an ocr_review_needed flag without recording a payment — for a false
// positive (Gemini misread an unrelated photo as a payment slip) or a slip
// that turned out not to belong to this period. Leaves the extracted values
// on the row for reference; only the review flag is cleared.
rentScheduleRouter.post('/:id/dismiss-ocr', async (req: Request, res: Response, next: NextFunction) => {
  try {
    const ownerId = req.rlsCtx.userId;
    if (!ownerId) return void res.status(401).json(err('Unauthorised', 'UNAUTHORIZED'));
    const { id } = IdParam.parse(req.params);

    const row = await withOwnerRLS(propertiesPool, ownerId, async client => {
      const { rows } = await client.query(
        `UPDATE prop_rent_schedule SET ocr_review_needed = false
         WHERE id = $1 AND owner_id = $2 AND ocr_review_needed = true RETURNING *`,
        [id, ownerId],
      );
      return rows[0] ?? null;
    });
    if (!row) return void res.status(404).json(err('No pending OCR review on this period', 'NOT_FOUND'));
    res.json(ok(row));
  } catch (e) { next(e); }
});

rentScheduleRouter.post('/:id/waive', async (req: Request, res: Response, next: NextFunction) => {
  try {
    const ownerId = req.rlsCtx.userId;
    if (!ownerId) return void res.status(401).json(err('Unauthorised', 'UNAUTHORIZED'));
    const { id } = IdParam.parse(req.params);
    const { reason } = WaiveSchema.parse(req.body);

    const row = await withOwnerRLS(propertiesPool, ownerId, async client => {
      const { rows } = await client.query(
        `UPDATE prop_rent_schedule SET status = 'WAIVED', payment_reference = $1
         WHERE id = $2 AND owner_id = $3 AND status IN ('UPCOMING','REMINDER_SENT','LATE') RETURNING *`,
        [`WAIVED: ${reason}`, id, ownerId],
      );
      return rows[0] ?? null;
    });
    if (!row) return void res.status(404).json(err('Rent period not found or not waivable', 'NOT_FOUND'));
    res.json(ok(row));
  } catch (e) { next(e); }
});

// Every stored value is escaped: the receipt opens in a tab the app opened,
// and a tenant name comes from the public application form (lib/html.ts).
export function generateRentReceiptHtml(r: Record<string, unknown>): string {
  const paid = parseFloat(String(r['paid_amount_ttd'] ?? 0));
  const due  = parseFloat(String(r['amount_due_ttd'] ?? 0));
  const e = escapeHtml;
  return `<!DOCTYPE html><html><head><meta charset="utf-8">
<title>Rent Receipt ${e(r['receipt_number'])}</title>
<style>body{font-family:Arial,sans-serif;max-width:700px;margin:40px auto;color:#222}
.brand{display:flex;align-items:center;gap:12px;margin-bottom:16px}
.brand img{width:48px;height:48px;border-radius:6px}
h1{font-size:20px}table{width:100%;border-collapse:collapse}
td{padding:8px 12px;border-bottom:1px solid #eee}td:first-child{font-weight:bold;width:40%}</style></head>
<body>
<div class="brand"><img src="https://jagcorporate.com/jag-logo.png" alt="JAG Properties"><strong>JAG Properties Management Ltd</strong></div>
<h1>Rent Receipt</h1>
<p style="color:#555;margin-top:-6px">Managed on behalf of the Landlord, <strong>Robert Johnson-Attin</strong> · Trinidad &amp; Tobago</p>
<table>
<tr><td>Landlord</td><td>Robert Johnson-Attin</td></tr>
<tr><td>Receipt No.</td><td>${e(r['receipt_number'])}</td></tr>
<tr><td>Date</td><td>${e(isoDate(r['paid_date']))}</td></tr>
<tr><td>Tenant</td><td>${e(r['tenant_name'])}</td></tr>
<tr><td>Property / Unit</td><td>${e(r['property_name'] ?? '—')} — Unit ${e(r['unit_number'] ?? '—')}</td></tr>
<tr><td>Period</td><td>${e(r['period_year'])}-${e(String(r['period_month']).padStart(2,'0'))}</td></tr>
<tr><td>Amount Due</td><td>TTD $${due.toLocaleString('en-TT', { minimumFractionDigits: 2 })}</td></tr>
<tr><td>Amount Paid</td><td>TTD $${paid.toLocaleString('en-TT', { minimumFractionDigits: 2 })}</td></tr>
<tr><td>Balance</td><td>TTD $${(due - paid).toLocaleString('en-TT', { minimumFractionDigits: 2 })}</td></tr>
<tr><td>Payment Method</td><td>${e(r['payment_method'])}</td></tr>
<tr><td>Reference</td><td>${e(r['payment_reference'] || '—')}</td></tr>
</table>
<p style="margin-top:18px;font-size:13px;color:#555">Received with thanks by <strong>Robert Johnson-Attin</strong>, Landlord. Rent is payable to Robert Johnson-Attin.</p>
</body></html>`;
}
