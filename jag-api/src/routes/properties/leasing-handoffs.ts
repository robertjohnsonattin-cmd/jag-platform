// Application → tenant → draft lease, in one step — docs/leasing-flow-audit-2026-12.md §4 Phase 1, items 1–2.
//
// Before this, an approved applicant needed four separate trips: Approve (Applications tab),
// "Create Tenant Record", then Portfolio → Properties → that property → Leases → Add Lease
// (which defaulted to the NEWEST tenant, not this applicant), retyping unit, rent and deposit.
// Nothing set the enquiry to CONVERTED, nothing told the other applicants for the unit, and
// pressing "Create Tenant Record" twice made two tenants.
//
// Everything here runs on a client already inside withOwnerRLS and is safe to repeat:
//   createTenantFromApplicationTx — returns the tenant already made from this application, or
//                                   reuses an existing tenant with the same phone AND first name
//                                   (or ID number), else creates one. Copies documents once.
//   setUpLeaseFromApplicationTx   — approves if still undecided, makes/reuses the tenant, marks
//                                   the enquiry CONVERTED, and returns the application's DRAFT
//                                   lease, creating it pre-filled from the unit if there isn't one.
//   declineOtherApplicantsTx      — other undecided applications for the same unit → REJECTED.

import type { PoolClient } from 'pg';
import { createLeaseTx } from './lease-lifecycle';
import { TT_TODAY_SQL } from '../../lib/lease-stages';

type Row = Record<string, unknown>;

export class HandoffError extends Error {
  constructor(public status: number, public code: string, message: string) { super(message); }
}

const UNDECIDED = ['PENDING', 'UNDER_REVIEW'];
/** Enquiry stages an application outcome may overwrite (never MERGED/WITHDRAWN/CONVERTED/REJECTED by hand). */
const OPEN_ENQUIRY_STAGES = ['NEW_LEAD', 'VIEWING_SCHEDULED', 'VIEWED', 'APPLICATION_SENT', 'APPLICATION_RECEIVED', 'SCREENING', 'APPROVED'];

const DOC_TYPE_MAP: Record<string, string> = { payslip_1: 'payslip', payslip_2: 'payslip', payslip_3: 'payslip' };

export interface TenantNames { first_name?: string; last_name?: string }
export interface TenantFromAppResult { tenant: Row; docs_copied: number; reused: 'APPLICATION' | 'MATCHED' | null }

async function lockApplication(c: PoolClient, appId: string): Promise<Row> {
  const { rows: [app] } = await c.query(`SELECT * FROM prop_applications WHERE id = $1 FOR UPDATE`, [appId]);
  if (!app) throw new HandoffError(404, 'NOT_FOUND', 'Application not found');
  return app;
}

function splitName(full: string, names: TenantNames): { first: string; last: string | null } {
  const i = full.indexOf(' ');
  const first = names.first_name ?? (i > 0 ? full.slice(0, i) : full);
  const last = names.last_name !== undefined ? (names.last_name || null) : (i > 0 ? full.slice(i + 1) : null);
  return { first, last };
}

/**
 * A 7-digit phone key alone could be a different person, so a match also needs
 * the same first name or the same ID number.
 */
async function findSamePerson(c: PoolClient, app: Row, first: string): Promise<Row | null> {
  const digits = String(app.phone ?? '').replace(/\D/g, '');
  if (digits.length < 7) return null;
  const { rows: [t] } = await c.query(
    `SELECT * FROM prop_property_tenants pt
      WHERE $1 IN (right(regexp_replace(COALESCE(pt.phone, ''),        '\\D', '', 'g'), 7),
                   right(regexp_replace(COALESCE(pt.phone2, ''),       '\\D', '', 'g'), 7),
                   right(regexp_replace(COALESCE(pt.whatsapp_alt, ''), '\\D', '', 'g'), 7))
        AND (lower(trim(pt.first_name)) = lower(trim($2))
             OR ($3::text IS NOT NULL AND pt.identification_number = $3))
      ORDER BY pt.created_at DESC LIMIT 1`,
    [digits.slice(-7), first, app.national_id ?? null],
  );
  return t ?? null;
}

async function convertEnquiryTx(c: PoolClient, app: Row, tenantId: string): Promise<void> {
  if (!app.enquiry_id) return;
  await c.query(
    `UPDATE prop_enquiries SET tenant_id = $2,
            stage = CASE WHEN stage = ANY($3::text[]) THEN 'CONVERTED' ELSE stage END
      WHERE id = $1`,
    [app.enquiry_id, tenantId, OPEN_ENQUIRY_STAGES],
  );
}

export async function createTenantFromApplicationTx(
  c: PoolClient, ownerId: string, appId: string, names: TenantNames = {},
): Promise<TenantFromAppResult> {
  const app = await lockApplication(c, appId);
  if (app.status !== 'APPROVED') throw new HandoffError(409, 'INVALID_STATUS', 'Application must be APPROVED before creating a tenant');

  let tenant: Row | null = null;
  let reused: TenantFromAppResult['reused'] = null;
  if (app.tenant_id) {
    const { rows: [t] } = await c.query(`SELECT * FROM prop_property_tenants WHERE id = $1`, [app.tenant_id]);
    if (t) { tenant = t; reused = 'APPLICATION'; }
  }
  const { first, last } = splitName(String(app.full_name ?? ''), names);
  if (!tenant) {
    const match = await findSamePerson(c, app, first);
    if (match) { tenant = match; reused = 'MATCHED'; }
  }
  if (!tenant) {
    const { rows: [t] } = await c.query(
      `INSERT INTO prop_property_tenants
         (owner_id, first_name, last_name, phone, email, identification_number,
          date_of_birth, employer_name, employment_type,
          nationality, permanent_address, occupation, work_address, work_telephone, whatsapp_alt,
          occupants_count, occupants_detail,
          emergency_contact_name, emergency_contact_phone, emergency_contact_relation,
          emergency_contact_2_name, emergency_contact_2_phone, emergency_contact_2_relation,
          last_modified_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21,$22,$23,NOW())
       RETURNING *`,
      [ownerId, first, last, app.phone ?? null, app.email ?? null, app.national_id ?? null,
       app.date_of_birth ?? null, app.employer_name ?? null, app.employment_type ?? null,
       app.nationality ?? null, app.permanent_address ?? null, app.occupation ?? null,
       app.work_address ?? null, app.work_telephone ?? null, app.whatsapp_alt ?? null,
       app.occupants_count ?? null, app.occupants_detail ?? null,
       app.emergency_contact_name ?? null, app.emergency_contact_phone ?? null, app.emergency_contact_relation ?? null,
       app.emergency_contact_2_name ?? null, app.emergency_contact_2_phone ?? null, app.emergency_contact_2_relation ?? null],
    );
    tenant = t;
  }
  const tenantId = String(tenant!.id);

  // Documents are copied once per application, whichever tenant they land on.
  const { rows: docs } = await c.query(
    `SELECT d.* FROM prop_application_documents d
      WHERE d.application_id = $1
        AND NOT EXISTS (SELECT 1 FROM prop_tenant_documents td
                         WHERE td.application_id = d.application_id AND td.minio_object_key = d.minio_object_key)`,
    [appId],
  );
  for (const doc of docs) {
    await c.query(
      `INSERT INTO prop_tenant_documents
         (owner_id, tenant_id, doc_type, label, minio_object_key, file_name, source, application_id)
       VALUES ($1,$2,$3,$4,$5,$6,'APPLICATION',$7)`,
      [ownerId, tenantId, DOC_TYPE_MAP[String(doc.doc_type)] ?? doc.doc_type, doc.label, doc.minio_object_key, doc.file_name, appId],
    );
  }

  // A deposit taken right after approval (migration 052) now has a tenant to point at.
  await c.query(`UPDATE prop_deposits SET tenant_id = $1 WHERE application_id = $2 AND tenant_id IS NULL`, [tenantId, appId]);
  await c.query(`UPDATE prop_applications SET tenant_id = $1 WHERE id = $2`, [tenantId, appId]);
  await convertEnquiryTx(c, app, tenantId);
  return { tenant: tenant!, docs_copied: docs.length, reused };
}

export interface LeaseTermsInput {
  start_date?: string;
  end_date?: string | null;
  monthly_rent?: number;
  security_deposit?: number;
  payment_due_day?: number;
}

export interface SetUpLeaseResult {
  application: Row;
  tenant: Row;
  tenant_reused: TenantFromAppResult['reused'];
  lease: Row;
  lease_created: boolean;
  /** True when this call approved the application (it was still undecided). */
  approved_now: boolean;
}

/**
 * The application's lease is the newest non-ended lease that names it. A
 * second call returns it rather than opening another draft.
 */
export async function setUpLeaseFromApplicationTx(
  c: PoolClient, ownerId: string, appId: string, terms: LeaseTermsInput = {}, names: TenantNames = {},
): Promise<SetUpLeaseResult> {
  let app = await lockApplication(c, appId);
  let approvedNow = false;
  if (UNDECIDED.includes(String(app.status))) {
    const { rows: [a] } = await c.query(
      `UPDATE prop_applications SET status = 'APPROVED', decision_at = NOW(), decided_by = $2, rejection_reason = NULL
        WHERE id = $1 RETURNING *`,
      [appId, ownerId],
    );
    app = a; approvedNow = true;
  } else if (app.status !== 'APPROVED') {
    throw new HandoffError(409, 'INVALID_STATUS', `This application is ${String(app.status).toLowerCase()}. Reopen it first.`);
  }

  const t = await createTenantFromApplicationTx(c, ownerId, appId, names);
  const tenantId = String(t.tenant.id);

  // A running lease for this tenant on this unit that predates migration 068
  // (no application_id) is this application's lease too: link it rather than
  // open a duplicate draft (found live 2026-12-12 on an already-let unit).
  const { rows: [found] } = await c.query(
    `SELECT * FROM prop_lease_agreements
      WHERE status NOT IN ('EXPIRED','TERMINATED')
        AND (application_id = $1 OR (application_id IS NULL AND tenant_id = $2 AND unit_id = $3))
      ORDER BY (application_id IS NOT NULL) DESC, created_at DESC LIMIT 1`,
    [appId, tenantId, app.unit_id],
  );
  let existing = found;
  if (found && !found.application_id) {
    const { rows: [linked] } = await c.query(
      `UPDATE prop_lease_agreements SET application_id = $2 WHERE id = $1 RETURNING *`, [found.id, appId]);
    existing = linked;
  }
  if (existing) {
    const { rows: [fresh] } = await c.query(`SELECT * FROM prop_applications WHERE id = $1`, [appId]);
    return { application: fresh, tenant: t.tenant, tenant_reused: t.reused, lease: existing, lease_created: false, approved_now: approvedNow };
  }

  const { rows: [unit] } = await c.query(
    `SELECT u.id, u.property_id, u.rent_amount,
            EXISTS (SELECT 1 FROM prop_lease_agreements la
                     WHERE la.unit_id = u.id AND la.status IN ('DRAFT','SIGNED','ACTIVE','HOLDING_OVER')
                       AND la.tenant_id <> $2) AS taken
       FROM prop_units u WHERE u.id = $1`,
    [app.unit_id, tenantId],
  );
  if (!unit) throw new HandoffError(404, 'UNIT_NOT_FOUND', 'The unit on this application no longer exists.');
  if (unit.taken) {
    throw new HandoffError(409, 'UNIT_TAKEN', 'This unit already has a draft, signed or running lease for someone else. End or delete that lease first.');
  }

  const rent = terms.monthly_rent ?? (unit.rent_amount != null ? parseFloat(String(unit.rent_amount)) : NaN);
  if (!(rent > 0)) {
    throw new HandoffError(422, 'RENT_REQUIRED', 'The unit has no asking rent. Enter the monthly rent for this lease.');
  }
  const { rows: [d] } = await c.query<{ start: string }>(
    `SELECT (date_trunc('month', ${TT_TODAY_SQL}) + interval '1 month')::date::text AS start`);

  const lease = await createLeaseTx(c, ownerId, String(unit.property_id), {
    tenant_id: tenantId,
    unit_id: String(unit.id),
    lease_type: 'RESIDENTIAL',
    start_date: terms.start_date ?? d.start,
    end_date: terms.end_date ?? null,
    monthly_rent: rent,
    security_deposit: terms.security_deposit ?? rent,     // one month, the house standard
    payment_due_day: terms.payment_due_day ?? 1,
    currency: 'TTD',
    // The standing house policy, as Add Lease defaults to: 5% after a 4-day grace period.
    late_fee_type: 'PERCENT', late_fee_value: 5, late_fee_grace_days: 4,
    notes: null,
    application_id: appId,
  });
  const { rows: [fresh] } = await c.query(`SELECT * FROM prop_applications WHERE id = $1`, [appId]);
  return { application: fresh, tenant: t.tenant, tenant_reused: t.reused, lease, lease_created: true, approved_now: approvedNow };
}

export interface DeclinedApplicant { id: string; full_name: string; phone: string | null }

/** Other undecided applications for the same unit → REJECTED; their enquiries follow. */
export async function declineOtherApplicantsTx(
  c: PoolClient, ownerId: string, appId: string, reason = 'The unit has been let to another applicant.',
): Promise<DeclinedApplicant[]> {
  const { rows } = await c.query<DeclinedApplicant & { enquiry_id: string | null }>(
    `UPDATE prop_applications o
        SET status = 'REJECTED', rejection_reason = $3, decision_at = NOW(), decided_by = $2
       FROM prop_applications me
      WHERE me.id = $1 AND o.unit_id = me.unit_id AND o.id <> me.id AND o.status = ANY($4::text[])
      RETURNING o.id, o.full_name, o.phone, o.enquiry_id`,
    [appId, ownerId, reason, UNDECIDED],
  );
  const enquiryIds = rows.map(r => r.enquiry_id).filter((x): x is string => Boolean(x));
  if (enquiryIds.length) {
    await c.query(
      `UPDATE prop_enquiries SET stage = 'REJECTED' WHERE id = ANY($1::uuid[]) AND stage = ANY($2::text[])`,
      [enquiryIds, OPEN_ENQUIRY_STAGES],
    );
  }
  return rows.map(({ id, full_name, phone }) => ({ id, full_name, phone }));
}

/** Other undecided applicants for the same unit, for the confirm dialog. */
export async function otherApplicantsTx(c: PoolClient, appId: string): Promise<DeclinedApplicant[]> {
  const { rows } = await c.query<DeclinedApplicant>(
    `SELECT o.id, o.full_name, o.phone FROM prop_applications o
       JOIN prop_applications me ON me.id = $1 AND o.unit_id = me.unit_id AND o.id <> me.id
      WHERE o.status = ANY($2::text[]) ORDER BY o.created_at`,
    [appId, UNDECIDED],
  );
  return rows;
}

/**
 * Reopens a decided application for review. Refused once a lease exists for it
 * (the decision has been acted on); end or delete that lease first.
 */
export async function reopenApplicationTx(c: PoolClient, appId: string): Promise<Row> {
  const app = await lockApplication(c, appId);
  if (UNDECIDED.includes(String(app.status))) return app;
  const { rows: [lease] } = await c.query(
    `SELECT id FROM prop_lease_agreements
      WHERE status NOT IN ('EXPIRED','TERMINATED')
        AND (application_id = $1 OR (application_id IS NULL AND tenant_id = $2 AND unit_id = $3))
      LIMIT 1`, [appId, app.tenant_id ?? null, app.unit_id]);
  if (lease) throw new HandoffError(409, 'HAS_LEASE', 'A lease has been set up from this application. Delete or end that lease first.');
  const { rows: [a] } = await c.query(
    `UPDATE prop_applications SET status = 'UNDER_REVIEW', decision_at = NULL, decided_by = NULL, rejection_reason = NULL
      WHERE id = $1 RETURNING *`,
    [appId],
  );
  if (app.enquiry_id) {
    await c.query(
      `UPDATE prop_enquiries SET stage = 'SCREENING', closed_reason = NULL, closed_at = NULL
        WHERE id = $1 AND stage IN ('APPROVED','REJECTED','CONVERTED')`,
      [app.enquiry_id],
    );
  }
  return a;
}

export type { Row as HandoffRow };
