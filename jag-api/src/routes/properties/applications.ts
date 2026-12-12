// GET    /api/v1/properties/applications
// POST   /api/v1/properties/applications
// GET    /api/v1/properties/applications/:id
// PATCH  /api/v1/properties/applications/:id
// POST   /api/v1/properties/applications/:id/decide
// POST   /api/v1/properties/applications/:id/upload-doc
// GET    /api/v1/properties/applications/:id/documents
// POST   /api/v1/properties/applications/:id/create-tenant
// GET    /api/v1/properties/applications/:id/other-applicants
// POST   /api/v1/properties/applications/:id/set-up-lease
// POST   /api/v1/properties/applications/:id/reopen
// GET    /api/v1/properties/applications/form.pdf
// DELETE /api/v1/properties/applications/:id

import { Router, type Request, type Response, type NextFunction } from 'express';
import { z } from 'zod';
import multer from 'multer';
import { withOwnerRLS } from '../../middleware/rls';
import { propertiesPool } from '../../db/index';
import { logger } from '../../lib/logger';
import { ok, err } from '../../lib/response';
import { minioClient, getObjectStream, getObjectStat, ensureBucket, mediaObjectKey, deleteObject, BUCKET_DOCUMENTS } from '../../lib/minio';
import { sendTemplate } from '../../lib/whatsapp';
import { generateApplicationFormPDF } from '../../lib/application-form-pdf';
import type { PoolClient } from 'pg';
import {
  createTenantFromApplicationTx, setUpLeaseFromApplicationTx, declineOtherApplicantsTx,
  otherApplicantsTx, reopenApplicationTx, HandoffError, type DeclinedApplicant,
} from './leasing-handoffs';

export const applicationsRouter = Router();

const IdParam = z.object({ id: z.string().uuid() });

const EmploymentTypeEnum = z.enum(['EMPLOYED','SELF_EMPLOYED','CONTRACT','RETIRED','UNEMPLOYED','OTHER']);
const AppStatusEnum      = z.enum(['PENDING','UNDER_REVIEW','APPROVED','REJECTED','WITHDRAWN']);
// bank_statement / other: self-employed applicants prove income with bank
// statements, not payslips or a job letter — there was nowhere to file them.
const DocTypeEnum        = z.enum(['national_id','drivers_permit','passport','payslip_1','payslip_2','payslip_3','employment_letter','bank_statement','other']);

const CreateApplicationSchema = z.object({
  unit_id:              z.string().uuid(),
  enquiry_id:           z.string().uuid().optional(),
  full_name:            z.string().min(1).max(200),
  date_of_birth:        z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
  national_id:          z.string().max(50).optional(),
  email:                z.string().email().max(200).optional(),
  phone:                z.string().max(30).optional(),
  employer_name:        z.string().max(200).optional(),
  employment_type:      EmploymentTypeEnum.optional(),
  monthly_income_ttd:   z.number().positive().optional(),
  reference_1_name:     z.string().max(200).optional(),
  reference_1_phone:    z.string().max(30).optional(),
  reference_1_relation: z.string().max(100).optional(),
  reference_2_name:     z.string().max(200).optional(),
  reference_2_phone:    z.string().max(30).optional(),
  reference_2_relation: z.string().max(100).optional(),
  prior_landlord_name:  z.string().max(200).optional(),
  prior_landlord_phone: z.string().max(30).optional(),
  // Migration 047 "Enter Once" fields. The public /apply form has always sent
  // these; the owner-entered path silently couldn't, so a hand-keyed applicant
  // reached create-tenant — and the lease PDF's Schedule B — with no address,
  // occupation or occupants on file.
  nationality:                  z.string().max(100).optional(),
  permanent_address:            z.string().max(500).optional(),
  occupation:                   z.string().max(200).optional(),
  work_address:                 z.string().max(500).optional(),
  work_telephone:               z.string().max(30).optional(),
  whatsapp_alt:                 z.string().max(30).optional(),
  occupants_count:              z.number().int().min(1).max(50).optional(),
  occupants_detail:             z.string().max(500).optional(),
  emergency_contact_name:       z.string().max(200).optional(),
  emergency_contact_phone:      z.string().max(30).optional(),
  emergency_contact_relation:   z.string().max(100).optional(),
  emergency_contact_2_name:     z.string().max(200).optional(),
  emergency_contact_2_phone:    z.string().max(30).optional(),
  emergency_contact_2_relation: z.string().max(100).optional(),
  notes:                z.string().optional(),
}).strict();
export type CreateApplicationInput = z.infer<typeof CreateApplicationSchema>;

// Enquiry stages that come before an application is on file. Creating one
// advances the linked enquiry to APPLICATION_RECEIVED — same as the public
// /apply submit does — but never drags a later stage backwards.
const PRE_APPLICATION_STAGES = ['NEW_LEAD', 'VIEWING_SCHEDULED', 'VIEWED', 'APPLICATION_SENT'];
// Decide sets the enquiry to the matching outcome from any of these.
const PRE_DECISION_STAGES = [...PRE_APPLICATION_STAGES, 'APPLICATION_RECEIVED', 'SCREENING'];

const APP_INSERT_COLS = [
  'unit_id', 'enquiry_id', 'full_name', 'date_of_birth', 'national_id', 'email', 'phone',
  'employer_name', 'employment_type', 'monthly_income_ttd',
  'reference_1_name', 'reference_1_phone', 'reference_1_relation',
  'reference_2_name', 'reference_2_phone', 'reference_2_relation',
  'prior_landlord_name', 'prior_landlord_phone',
  'nationality', 'permanent_address', 'occupation', 'work_address', 'work_telephone', 'whatsapp_alt',
  'occupants_count', 'occupants_detail',
  'emergency_contact_name', 'emergency_contact_phone', 'emergency_contact_relation',
  'emergency_contact_2_name', 'emergency_contact_2_phone', 'emergency_contact_2_relation',
  'notes',
] as const satisfies ReadonlyArray<keyof CreateApplicationInput>;

/** Owner-entered application (prospect applied by phone/personal WhatsApp/paper). */
export async function createApplicationTx(client: PoolClient, ownerId: string, body: CreateApplicationInput) {
  if (body.enquiry_id) {
    const { rows } = await client.query(`SELECT 1 FROM prop_enquiries WHERE id = $1 AND owner_id = $2`, [body.enquiry_id, ownerId]);
    if (!rows[0]) throw Object.assign(new Error('Enquiry not found'), { status: 404, code: 'NOT_FOUND' });
  }
  const vals: unknown[] = [ownerId, ...APP_INSERT_COLS.map(c => body[c] ?? null)];
  const placeholders = vals.map((_, i) => `$${i + 1}`).join(',');
  const { rows } = await client.query(
    `INSERT INTO prop_applications (owner_id, ${APP_INSERT_COLS.join(', ')}, submitted_at)
     VALUES (${placeholders}, NOW()) RETURNING *`,
    vals,
  );
  if (body.enquiry_id) {
    await client.query(
      `UPDATE prop_enquiries
          SET stage = CASE WHEN stage = ANY($3::text[]) THEN 'APPLICATION_RECEIVED' ELSE stage END,
              application_submitted_at = COALESCE(application_submitted_at, NOW()),
              unit_id = COALESCE(unit_id, $4),
              last_contact_at = NOW()
        WHERE id = $1 AND owner_id = $2`,
      [body.enquiry_id, ownerId, PRE_APPLICATION_STAGES, body.unit_id],
    );
  }
  return rows[0];
}

const PatchApplicationSchema = z.object({
  status:               AppStatusEnum.optional(),
  notes:                z.string().nullable().optional(),
  employer_name:        z.string().max(200).nullable().optional(),
  employment_type:      EmploymentTypeEnum.nullable().optional(),
  monthly_income_ttd:   z.number().positive().nullable().optional(),
  submitted_at:         z.string().optional(),
}).strict();

const DecideSchema = z.object({
  decision:         z.enum(['APPROVED','REJECTED']),
  rejection_reason: z.string().optional(),
  // Defaults to true (the original behaviour). false records the decision
  // without WhatsApping the applicant — for someone the owner has already told
  // in person or on his personal phone.
  notify_applicant: z.boolean().optional(),
}).strict();

const UploadDocSchema = z.object({
  doc_type: DocTypeEnum,
}).strict();

const docUpload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 10 * 1024 * 1024 } });

applicationsRouter.get('/', async (req: Request, res: Response, next: NextFunction) => {
  try {
    const ownerId = req.rlsCtx.userId;
    if (!ownerId) return void res.status(401).json(err('Unauthorised', 'UNAUTHORIZED'));

    const unitId = req.query['unit_id'] as string | undefined;
    const status = req.query['status'] as string | undefined;
    const tenantId = req.query['tenant_id'] as string | undefined;

    const rows = await withOwnerRLS(propertiesPool, ownerId, async client => {
      const conds: string[] = [];
      const vals: unknown[] = [ownerId];
      if (unitId) { vals.push(unitId); conds.push(`a.unit_id = $${vals.length}`); }
      if (status) { vals.push(status); conds.push(`a.status = $${vals.length}`); }
      if (tenantId) { vals.push(tenantId); conds.push(`a.tenant_id = $${vals.length}`); }
      const where = conds.length ? ' AND ' + conds.join(' AND ') : '';
      const { rows: r } = await client.query(
        `SELECT a.*, u.unit_number, u.property_id, p.name AS property_name,
                (SELECT la.status FROM prop_lease_agreements la
                  WHERE la.status NOT IN ('EXPIRED','TERMINATED')
                    AND (la.application_id = a.id
                         OR (la.application_id IS NULL AND la.tenant_id = a.tenant_id AND la.unit_id = a.unit_id))
                  ORDER BY (la.application_id IS NOT NULL) DESC, la.created_at DESC LIMIT 1) AS lease_status
         FROM prop_applications a
         JOIN prop_units u ON u.id = a.unit_id
         LEFT JOIN prop_properties p ON p.id = u.property_id
         WHERE a.owner_id = $1${where}
         ORDER BY a.created_at DESC LIMIT 200`,
        vals,
      );
      return r;
    });
    res.json(ok(rows));
  } catch (e) { next(e); }
});

applicationsRouter.post('/', async (req: Request, res: Response, next: NextFunction) => {
  try {
    const ownerId = req.rlsCtx.userId;
    if (!ownerId) return void res.status(401).json(err('Unauthorised', 'UNAUTHORIZED'));
    const body = CreateApplicationSchema.parse(req.body);

    const row = await withOwnerRLS(propertiesPool, ownerId, client => createApplicationTx(client, ownerId, body));
    logger.info({ entity: 'PROPERTIES', action: 'APPLICATION_CREATED', record_id: row.id, enquiry_id: body.enquiry_id ?? null, user_id: ownerId });
    res.status(201).json(ok(row));
  } catch (e: unknown) {
    const ex = e as { status?: number; code?: string; message: string };
    if (ex.status === 404) return void res.status(404).json(err(ex.message, 'NOT_FOUND'));
    next(e);
  }
});

applicationsRouter.get('/:id', async (req: Request, res: Response, next: NextFunction) => {
  try {
    const ownerId = req.rlsCtx.userId;
    if (!ownerId) return void res.status(401).json(err('Unauthorised', 'UNAUTHORIZED'));
    const { id } = IdParam.parse(req.params);

    const row = await withOwnerRLS(propertiesPool, ownerId, async client => {
      const { rows } = await client.query(
        `SELECT a.*, u.unit_number, u.property_id, p.name AS property_name,
                u.rent_amount AS unit_rent_amount,
                e.stage AS enquiry_stage, e.prospect_name AS enquiry_name,
                -- The lease set up from this application (migration 068), for the link to it.
                la.id AS lease_id, la.status AS lease_status
         FROM prop_applications a
         JOIN prop_units u ON u.id = a.unit_id
         LEFT JOIN prop_properties p ON p.id = u.property_id
         LEFT JOIN prop_enquiries e ON e.id = a.enquiry_id
         LEFT JOIN LATERAL (
           SELECT id, status FROM prop_lease_agreements
            WHERE application_id = a.id
               -- a running lease for this tenant and unit from before migration 068
               OR (application_id IS NULL AND tenant_id = a.tenant_id AND unit_id = a.unit_id
                   AND status NOT IN ('EXPIRED','TERMINATED'))
            ORDER BY (status NOT IN ('EXPIRED','TERMINATED')) DESC, (application_id IS NOT NULL) DESC, created_at DESC LIMIT 1
         ) la ON true
         WHERE a.id = $1 AND a.owner_id = $2`,
        [id, ownerId],
      );
      return rows[0] ?? null;
    });
    if (!row) return void res.status(404).json(err('Application not found', 'NOT_FOUND'));
    res.json(ok(row));
  } catch (e) { next(e); }
});

applicationsRouter.patch('/:id', async (req: Request, res: Response, next: NextFunction) => {
  try {
    const ownerId = req.rlsCtx.userId;
    if (!ownerId) return void res.status(401).json(err('Unauthorised', 'UNAUTHORIZED'));
    const { id } = IdParam.parse(req.params);
    const body = PatchApplicationSchema.parse(req.body);
    if (Object.keys(body).length === 0) return void res.status(400).json(err('No fields to update', 'VALIDATION_ERROR'));

    const sets: string[] = [];
    const vals: unknown[] = [];
    for (const [k, v] of Object.entries(body)) {
      vals.push(v); sets.push(`${k} = $${vals.length}`);
    }
    vals.push(id); vals.push(ownerId);

    const row = await withOwnerRLS(propertiesPool, ownerId, async client => {
      const { rows } = await client.query(
        `UPDATE prop_applications SET ${sets.join(', ')} WHERE id = $${vals.length - 1} AND owner_id = $${vals.length} RETURNING *`,
        vals,
      );
      return rows[0] ?? null;
    });
    if (!row) return void res.status(404).json(err('Application not found', 'NOT_FOUND'));
    res.json(ok(row));
  } catch (e) { next(e); }
});

applicationsRouter.post('/:id/decide', async (req: Request, res: Response, next: NextFunction) => {
  try {
    const ownerId = req.rlsCtx.userId;
    if (!ownerId) return void res.status(401).json(err('Unauthorised', 'UNAUTHORIZED'));
    const { id } = IdParam.parse(req.params);
    const { decision, rejection_reason, notify_applicant } = DecideSchema.parse(req.body);

    const row = await withOwnerRLS(propertiesPool, ownerId, async client => {
      const { rows } = await client.query(
        `UPDATE prop_applications
         SET status = $1, rejection_reason = $2, decision_at = NOW(), decided_by = $3
         WHERE id = $4 AND owner_id = $5 AND status IN ('PENDING','UNDER_REVIEW') RETURNING *`,
        [decision, rejection_reason ?? null, ownerId, id, ownerId],
      );
      const app = rows[0] ?? null;
      // A decision is made once (leasing-flow audit §3.3): a second click, or a
      // stale screen, used to flip an approved applicant to rejected silently.
      // Changing it now needs POST /:id/reopen.
      if (!app) {
        const { rows: [cur] } = await client.query(`SELECT status FROM prop_applications WHERE id = $1`, [id]);
        if (cur) throw new HandoffError(409, 'ALREADY_DECIDED', `This application is already ${String(cur.status).toLowerCase()}. Reopen it to change the decision.`);
      }
      // Keep the enquiry's stage in step with the decision — before this the
      // enquiry sat at APPLICATION_RECEIVED forever after an approval.
      if (app?.enquiry_id) {
        await client.query(
          `UPDATE prop_enquiries SET stage = $3
            WHERE id = $1 AND owner_id = $2 AND stage = ANY($4::text[])`,
          [app.enquiry_id, ownerId, decision, PRE_DECISION_STAGES],
        );
      }
      return app;
    });
    if (!row) return void res.status(404).json(err('Application not found', 'NOT_FOUND'));

    if (row.phone && notify_applicant !== false) {
      const tpl = decision === 'APPROVED' ? 'jag_enq_approved' : 'jag_enq_declined';
      try {
        await sendTemplate({ to: row.phone, templateName: tpl,
          components: [{ type: 'body', parameters: [{ type: 'text', text: row.full_name }] }] });
      } catch (e) {
        logger.warn({ entity: 'PROPERTIES', action: 'WA_DECIDE_FAILED', error_message: (e as Error).message });
      }
    }
    res.json(ok(row));
  } catch (e) { handoffError(res, next, e); }
});

// POST /:id/upload-doc — multipart/form-data (file + doc_type)
applicationsRouter.post('/:id/upload-doc', docUpload.single('file'), async (req: Request, res: Response, next: NextFunction) => {
  try {
    const ownerId = req.rlsCtx.userId;
    if (!ownerId) return void res.status(401).json(err('Unauthorised', 'UNAUTHORIZED'));
    const { id } = IdParam.parse(req.params);
    const file = req.file;
    if (!file) return void res.status(422).json(err('No file provided', 'VALIDATION_ERROR'));

    const docTypeResult = UploadDocSchema.safeParse({ doc_type: req.body['doc_type'] });
    if (!docTypeResult.success) return void res.status(422).json(err('Invalid doc_type', 'VALIDATION_ERROR'));
    const { doc_type } = docTypeResult.data;

    const key = mediaObjectKey(ownerId, 'app-docs', id, `${doc_type}_${file.originalname}`);
    await ensureBucket(BUCKET_DOCUMENTS);
    await minioClient.putObject(BUCKET_DOCUMENTS, key, file.buffer, file.size, { 'Content-Type': file.mimetype });

    const doc = await withOwnerRLS(propertiesPool, ownerId, async client => {
      const { rows } = await client.query(
        `INSERT INTO prop_application_documents (owner_id, application_id, doc_type, label, minio_object_key, file_name)
         VALUES ($1, $2, $3, $4, $5, $6) RETURNING *`,
        [ownerId, id, doc_type, doc_type.replace(/_/g, ' '), key, file.originalname],
      );
      return rows[0];
    });

    logger.info({ entity: 'PROPERTIES', action: 'APP_DOC_UPLOADED', application_id: id, doc_type, user_id: ownerId });
    res.status(201).json(ok(doc));
  } catch (e) { next(e); }
});

// GET /:id/documents — list application docs
applicationsRouter.get('/:id/documents', async (req: Request, res: Response, next: NextFunction) => {
  try {
    const ownerId = req.rlsCtx.userId;
    if (!ownerId) return void res.status(401).json(err('Unauthorised', 'UNAUTHORIZED'));
    const { id } = IdParam.parse(req.params);

    const rows = await withOwnerRLS(propertiesPool, ownerId, async client => {
      const { rows: r } = await client.query(
        `SELECT id, doc_type, label, file_name, created_at
         FROM prop_application_documents WHERE application_id = $1 ORDER BY created_at ASC`,
        [id],
      );
      return r;
    });

    res.json(ok(rows));
  } catch (e) { next(e); }
});

// GET /:id/documents/:docId/download — stream application doc from MinIO
applicationsRouter.get('/:id/documents/:docId/download', async (req: Request, res: Response, next: NextFunction) => {
  try {
    const ownerId = req.rlsCtx.userId;
    if (!ownerId) return void res.status(401).json(err('Unauthorised', 'UNAUTHORIZED'));
    const { id } = IdParam.parse(req.params);
    const { docId } = z.object({ docId: z.string().uuid() }).parse(req.params);

    const docRows = await withOwnerRLS(propertiesPool, ownerId, async client => {
      const { rows } = await client.query(
        `SELECT minio_object_key, file_name FROM prop_application_documents WHERE id = $1 AND application_id = $2`,
        [docId, id],
      );
      return rows;
    });
    const doc = docRows[0];
    if (!doc) return void res.status(404).json(err('Document not found', 'NOT_FOUND'));

    const [stream, stat] = await Promise.all([
      getObjectStream(BUCKET_DOCUMENTS, doc.minio_object_key as string),
      getObjectStat(BUCKET_DOCUMENTS, doc.minio_object_key as string),
    ]);

    res.set({
      'Content-Type': stat.contentType ?? 'application/octet-stream',
      'Content-Disposition': `attachment; filename="${encodeURIComponent(doc.file_name as string)}"`,
      'Content-Length': String(stat.size),
      'Cache-Control': 'private, no-cache',
    });
    stream.pipe(res);
  } catch (e) { next(e); }
});

const CreateTenantFromAppSchema = z.object({
  first_name: z.string().min(1).max(100).optional(),
  last_name:  z.string().max(100).optional(),
}).strict();

function handoffError(res: Response, next: NextFunction, e: unknown): void {
  if (e instanceof HandoffError) return void res.status(e.status).json(err(e.message, e.code));
  next(e);
}

// POST /api/v1/properties/applications/:id/create-tenant
// Creates (or, safely, reuses) the tenant record for an APPROVED application and
// copies its documents into the tenant vault. Repeating it returns the same
// tenant — it used to make a second one (leasing-handoffs.ts).
applicationsRouter.post('/:id/create-tenant', async (req: Request, res: Response, next: NextFunction) => {
  try {
    const ownerId = req.rlsCtx.userId;
    if (!ownerId) return void res.status(401).json(err('Unauthorised', 'UNAUTHORIZED'));
    const { id } = IdParam.parse(req.params);
    const body = CreateTenantFromAppSchema.parse(req.body);

    const result = await withOwnerRLS(propertiesPool, ownerId, client => createTenantFromApplicationTx(client, ownerId, id, body));
    logger.info({ entity: 'PROPERTIES', action: 'TENANT_FROM_APPLICATION', application_id: id, tenant_id: String(result.tenant.id), docs_copied: result.docs_copied, reused: result.reused, user_id: ownerId });
    res.status(result.reused ? 200 : 201).json(ok(result));
  } catch (e) { handoffError(res, next, e); }
});

// GET /api/v1/properties/applications/:id/other-applicants
// Undecided applications for the same unit, so the set-up dialog can offer to decline them.
applicationsRouter.get('/:id/other-applicants', async (req: Request, res: Response, next: NextFunction) => {
  try {
    const ownerId = req.rlsCtx.userId;
    if (!ownerId) return void res.status(401).json(err('Unauthorised', 'UNAUTHORIZED'));
    const { id } = IdParam.parse(req.params);
    const rows = await withOwnerRLS(propertiesPool, ownerId, client => otherApplicantsTx(client, id));
    res.json(ok(rows.map(r => ({ id: r.id, full_name: r.full_name, has_phone: Boolean(r.phone) }))));
  } catch (e) { next(e); }
});

const DateStr = z.string().regex(/^\d{4}-\d{2}-\d{2}$/);
const SetUpLeaseSchema = z.object({
  start_date:       DateStr.optional(),
  end_date:         DateStr.nullable().optional(),
  monthly_rent:     z.number().positive().optional(),
  security_deposit: z.number().min(0).optional(),
  payment_due_day:  z.number().int().min(1).max(28).optional(),
  first_name:       z.string().min(1).max(100).optional(),
  last_name:        z.string().max(100).optional(),
  /** WhatsApp the approval to this applicant when this call approves (default true, as /decide). */
  notify_applicant: z.boolean().optional(),
  /** Decline the other undecided applicants for this unit (default false). */
  decline_others:   z.boolean().optional(),
  /** WhatsApp the declined applicants (default true when declining). */
  notify_declined:  z.boolean().optional(),
}).strict();

// POST /api/v1/properties/applications/:id/set-up-lease
// One step from an applicant to a draft lease (leasing-flow audit §4 item 1):
// approves if undecided, makes or reuses the tenant, marks the enquiry CONVERTED,
// opens a DRAFT lease pre-filled from the unit (rent = asking rent, deposit = one
// month, starts the 1st of next month unless given) and optionally declines the
// other applicants. Safe to repeat: returns the same tenant and draft.
applicationsRouter.post('/:id/set-up-lease', async (req: Request, res: Response, next: NextFunction) => {
  try {
    const ownerId = req.rlsCtx.userId;
    if (!ownerId) return void res.status(401).json(err('Unauthorised', 'UNAUTHORIZED'));
    const { id } = IdParam.parse(req.params);
    const parsed = SetUpLeaseSchema.safeParse(req.body ?? {});
    if (!parsed.success) return void res.status(422).json(err('Request body validation failed.', 'VALIDATION_ERROR'));
    const b = parsed.data;

    const { result, declined } = await withOwnerRLS(propertiesPool, ownerId, async client => {
      const r = await setUpLeaseFromApplicationTx(client, ownerId, id,
        { start_date: b.start_date, end_date: b.end_date, monthly_rent: b.monthly_rent,
          security_deposit: b.security_deposit, payment_due_day: b.payment_due_day },
        { first_name: b.first_name, last_name: b.last_name });
      const d: DeclinedApplicant[] = b.decline_others ? await declineOtherApplicantsTx(client, ownerId, id) : [];
      return { result: r, declined: d };
    });

    // WhatsApps go after the commit, so a send failure never undoes the set-up.
    const app = result.application;
    if (result.approved_now && b.notify_applicant !== false && app.phone) {
      try {
        await sendTemplate({ to: String(app.phone), templateName: 'jag_enq_approved',
          components: [{ type: 'body', parameters: [{ type: 'text', text: String(app.full_name ?? '') }] }] });
      } catch (e) { logger.warn({ entity: 'PROPERTIES', action: 'WA_DECIDE_FAILED', error_message: (e as Error).message }); }
    }
    let declinedNotified = 0;
    if (declined.length && b.notify_declined !== false) {
      for (const d of declined) {
        if (!d.phone) continue;
        try {
          await sendTemplate({ to: d.phone, templateName: 'jag_enq_declined',
            components: [{ type: 'body', parameters: [{ type: 'text', text: d.full_name }] }] });
          declinedNotified++;
        } catch (e) { logger.warn({ entity: 'PROPERTIES', action: 'WA_DECLINE_OTHERS_FAILED', error_message: (e as Error).message }); }
      }
    }

    logger.info({ entity: 'PROPERTIES', action: 'APPLICATION_SET_UP_LEASE', application_id: id, lease_id: result.lease.id,
      tenant_id: String(result.tenant.id), lease_created: result.lease_created, tenant_reused: result.tenant_reused,
      declined: declined.length, user_id: ownerId });
    res.status(result.lease_created ? 201 : 200).json(ok({
      application: app, tenant: result.tenant, tenant_reused: result.tenant_reused,
      lease: result.lease, lease_created: result.lease_created, approved_now: result.approved_now,
      declined: declined.map(d => ({ id: d.id, full_name: d.full_name })), declined_notified: declinedNotified,
    }));
  } catch (e) { handoffError(res, next, e); }
});

// POST /api/v1/properties/applications/:id/reopen
// Puts a decided application back to UNDER_REVIEW. Refused once a lease exists for it.
applicationsRouter.post('/:id/reopen', async (req: Request, res: Response, next: NextFunction) => {
  try {
    const ownerId = req.rlsCtx.userId;
    if (!ownerId) return void res.status(401).json(err('Unauthorised', 'UNAUTHORIZED'));
    const { id } = IdParam.parse(req.params);
    const row = await withOwnerRLS(propertiesPool, ownerId, client => reopenApplicationTx(client, id));
    logger.info({ entity: 'PROPERTIES', action: 'APPLICATION_REOPENED', application_id: id, user_id: ownerId });
    res.json(ok(row));
  } catch (e) { handoffError(res, next, e); }
});

// DELETE /api/v1/properties/applications/:id — Owner only, hard delete.
// There was previously no way to remove an application at all — Approve/Reject
// only ever set status and only show while PENDING/UNDER_REVIEW, so a bad or
// test application that reached APPROVED had no path out of the system.
// Blocked if a tenant or deposit has already been created from it — those are
// real downstream records; deleting the application out from under them would
// leave prop_property_tenants/prop_deposits rows with a dangling reference and
// no way to see where they came from. prop_application_documents cascades via
// FK (ON DELETE CASCADE, migration 033); the MinIO objects it pointed at do not
// auto-delete with the DB row, so those are cleaned up explicitly, best-effort.
applicationsRouter.delete('/:id', async (req: Request, res: Response, next: NextFunction) => {
  try {
    const ownerId = req.rlsCtx.userId;
    if (!ownerId) return void res.status(401).json(err('Unauthorised', 'UNAUTHORIZED'));
    if (!req.rlsCtx.isOwner) return void res.status(403).json(err('Owner only', 'FORBIDDEN'));
    const { id } = IdParam.parse(req.params);

    const result = await withOwnerRLS(propertiesPool, ownerId, async client => {
      const { rows: [app] } = await client.query(
        `SELECT id, tenant_id FROM prop_applications WHERE id = $1 AND owner_id = $2`,
        [id, ownerId],
      );
      if (!app) throw Object.assign(new Error('Application not found'), { status: 404, code: 'NOT_FOUND' });
      if (app.tenant_id) throw Object.assign(new Error('This application already produced a tenant record — cannot delete.'), { status: 409, code: 'HAS_TENANT' });

      const { rows: deposits } = await client.query(
        `SELECT id FROM prop_deposits WHERE application_id = $1 LIMIT 1`, [id],
      );
      if (deposits.length > 0) throw Object.assign(new Error('A deposit is linked to this application — cannot delete.'), { status: 409, code: 'HAS_DEPOSIT' });

      const { rows: docs } = await client.query(
        `SELECT minio_object_key FROM prop_application_documents WHERE application_id = $1`, [id],
      );
      await client.query(`DELETE FROM prop_applications WHERE id = $1 AND owner_id = $2`, [id, ownerId]);
      return { docs };
    });

    for (const doc of result.docs) {
      try { await deleteObject(BUCKET_DOCUMENTS, doc.minio_object_key); } catch { /* best effort */ }
    }

    logger.info({ entity: 'PROPERTIES', action: 'APPLICATION_DELETED', record_id: id, user_id: ownerId });
    res.json(ok({ deleted: true }));
  } catch (e: unknown) {
    const ex = e as { status?: number; code?: string; message: string };
    if (ex.status === 404) return void res.status(404).json(err(ex.message, 'NOT_FOUND'));
    if (ex.status === 409) return void res.status(409).json(err(ex.message, ex.code ?? 'CONFLICT'));
    next(e);
  }
});
