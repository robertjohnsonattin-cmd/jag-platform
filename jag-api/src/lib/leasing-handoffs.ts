// Leasing hand-offs that run inside other transactions — docs/leasing-flow-audit-2026-12.md, Phase 1.
//
//   draftEntryChecklistTx   — on signing, the move-in (ENTRY) checklist is drafted and linked,
//                             mirroring the move-out (EXIT) one drafted on notice.
//   createRenewalNoticesTx  — the daily lease check opens a renewal notice 90 days before a
//                             fixed-term lease ends, so the Renewals tab and its D-60/30/14
//                             reminders finally have input (nothing created them before).
//   closeStaleEnquiriesTx   — the daily lease check closes enquiries with no contact for 30 days.
//   upcomingHandoversTx     — move-ins and move-outs due in the next N days, for the Handover tab.
//
// Pure SQL on a client already inside withOwnerRLS; no imports from the lease
// routes, so lease-lifecycle.ts can call these without a circular import.
// "Handover" here is the tenancy move-in/move-out checklist (prop_handover_checklists),
// not anything in Inventory or JABCO.

import type { PoolClient } from 'pg';
import { TT_TODAY_SQL } from './lease-stages';

type Row = Record<string, unknown>;

export const RENEWAL_LEAD_DAYS = 90;
export const STALE_ENQUIRY_DAYS = 30;
export const STALE_REASON = 'NO_RESPONSE_30D';

/** Stages where the next move is the prospect's; a lead waiting on Robert (APPLICATION_RECEIVED, SCREENING) is never auto-closed. */
const WAITING_ON_PROSPECT = ['NEW_LEAD', 'VIEWING_SCHEDULED', 'VIEWED', 'APPLICATION_SENT', 'APPROVED'];

/**
 * Drafts the ENTRY checklist for a newly signed lease, or links one drafted
 * earlier for the same unit (before the lease existed, or for this tenant).
 * Renewals are skipped: the tenant is already in. Returns the checklist id, or
 * null when the lease has no unit or renews another.
 */
export async function draftEntryChecklistTx(c: PoolClient, lease: Row): Promise<string | null> {
  if (!lease.unit_id || lease.renews_lease_id) return null;
  const { rows: [open] } = await c.query<{ id: string }>(
    `SELECT id FROM prop_handover_checklists
      WHERE type = 'ENTRY' AND completed_at IS NULL AND unit_id = $2
        AND (lease_id = $1 OR (lease_id IS NULL AND (tenant_id = $3 OR tenant_id IS NULL)))
      ORDER BY (lease_id = $1) DESC NULLS LAST, created_at DESC
      LIMIT 1`,
    [lease.id, lease.unit_id, lease.tenant_id],
  );
  if (open) {
    await c.query(
      `UPDATE prop_handover_checklists SET lease_id = $1, tenant_id = $2 WHERE id = $3`,
      [lease.id, lease.tenant_id, open.id],
    );
    return open.id;
  }
  const { rows: [made] } = await c.query<{ id: string }>(
    `INSERT INTO prop_handover_checklists (owner_id, unit_id, lease_id, tenant_id, type)
     VALUES ($1, $2, $3, $4, 'ENTRY') RETURNING id`,
    [lease.owner_id, lease.unit_id, lease.id, lease.tenant_id],
  );
  return made.id;
}

/**
 * Opens a renewal notice for every fixed-term lease that is ACTIVE, ends within
 * RENEWAL_LEAD_DAYS, has no notice yet and hasn't been renewed. The lease asks
 * for 2 months' notice of a rent increase, so 90 days leaves a month to decide.
 * The notice is the to-do; the tenant WhatsApps go out at D-60/30/14 from
 * /renewals/send-notices. Safe to run repeatedly.
 */
export async function createRenewalNoticesTx(c: PoolClient, ownerId: string): Promise<number> {
  const { rowCount } = await c.query(
    `INSERT INTO prop_renewal_notices (owner_id, lease_id, unit_id, notes)
     SELECT la.owner_id, la.id, la.unit_id, 'Opened automatically ${RENEWAL_LEAD_DAYS} days before the lease ends'
       FROM prop_lease_agreements la
      WHERE la.owner_id = $1 AND la.status = 'ACTIVE' AND la.unit_id IS NOT NULL
        AND la.end_date IS NOT NULL
        AND la.end_date BETWEEN ${TT_TODAY_SQL} AND ${TT_TODAY_SQL} + ${RENEWAL_LEAD_DAYS}
        AND NOT EXISTS (SELECT 1 FROM prop_renewal_notices rn WHERE rn.lease_id = la.id)
        AND NOT EXISTS (SELECT 1 FROM prop_lease_agreements n WHERE n.renews_lease_id = la.id)`,
    [ownerId],
  );
  return rowCount ?? 0;
}

/**
 * Closes enquiries waiting on the prospect with no contact for STALE_ENQUIRY_DAYS
 * and no viewing still to come. Nothing is deleted: they become WITHDRAWN with
 * closed_reason NO_RESPONSE_30D, and a new WhatsApp from the same number opens
 * a fresh enquiry (the webhook only reuses open ones). Returns how many closed.
 */
export async function closeStaleEnquiriesTx(c: PoolClient, ownerId: string): Promise<number> {
  const { rowCount } = await c.query(
    `UPDATE prop_enquiries e
        SET stage = 'WITHDRAWN', closed_reason = $2, closed_at = now(),
            schedule_token = NULL, schedule_token_expires_at = NULL
      WHERE e.owner_id = $1
        AND e.stage = ANY($3::text[])
        AND COALESCE(e.last_contact_at, e.created_at) < now() - make_interval(days => $4)
        AND NOT EXISTS (
          SELECT 1 FROM prop_viewings v
           WHERE v.enquiry_id = e.id AND v.scheduled_at >= now()
             AND v.status NOT IN ('CANCELLED','NO_SHOW','COMPLETED'))
        AND NOT EXISTS (
          SELECT 1 FROM prop_applications a
           WHERE a.enquiry_id = e.id AND a.status IN ('PENDING','UNDER_REVIEW','APPROVED'))`,
    [ownerId, STALE_REASON, WAITING_ON_PROSPECT, STALE_ENQUIRY_DAYS],
  );
  return rowCount ?? 0;
}

export interface UpcomingHandover {
  kind: 'MOVE_IN' | 'MOVE_OUT';
  date: string;
  lease_id: string; lease_status: string;
  property_id: string; property_name: string;
  unit_id: string; unit_number: string | null;
  tenant_id: string; tenant_name: string;
  checklist_id: string | null; checklist_completed: boolean;
}

/**
 * Move-ins (SIGNED leases not yet moved in, start date within `days` or already
 * passed) and move-outs (NOTICE leases leaving within `days`, or already past
 * the vacate date), soonest first, each with its checklist if one exists.
 */
export async function upcomingHandoversTx(c: PoolClient, days = 30): Promise<UpcomingHandover[]> {
  const { rows } = await c.query<UpcomingHandover>(
    `WITH due AS (
       SELECT 'MOVE_IN'::text AS kind, la.start_date AS d, la.*, 'ENTRY'::text AS ctype
         FROM prop_lease_agreements la
        WHERE la.status = 'SIGNED' AND la.unit_id IS NOT NULL AND la.renews_lease_id IS NULL
          AND la.start_date <= ${TT_TODAY_SQL} + $1::int
       UNION ALL
       SELECT 'MOVE_OUT', COALESCE(la.vacate_date, la.end_date), la.*, 'EXIT'
         FROM prop_lease_agreements la
        WHERE la.status = 'NOTICE' AND la.unit_id IS NOT NULL
          AND COALESCE(la.vacate_date, la.end_date) <= ${TT_TODAY_SQL} + $1::int
     )
     SELECT d.kind, d.d::text AS date, d.id AS lease_id, d.status AS lease_status,
            p.id AS property_id, p.name AS property_name,
            u.id AS unit_id, u.unit_number,
            pt.id AS tenant_id,
            COALESCE(pt.company_name, TRIM(CONCAT(pt.first_name, ' ', COALESCE(pt.last_name, '')))) AS tenant_name,
            hc.id AS checklist_id, (hc.completed_at IS NOT NULL) AS checklist_completed
       FROM due d
       JOIN prop_properties p ON p.id = d.property_id
       JOIN prop_units u ON u.id = d.unit_id
       JOIN prop_property_tenants pt ON pt.id = d.tenant_id
       LEFT JOIN LATERAL (
         SELECT h.id, h.completed_at FROM prop_handover_checklists h
          WHERE h.type = d.ctype AND (h.lease_id = d.id OR (h.lease_id IS NULL AND h.unit_id = d.unit_id AND h.tenant_id = d.tenant_id))
          ORDER BY (h.lease_id = d.id) DESC NULLS LAST, h.created_at DESC LIMIT 1
       ) hc ON true
      ORDER BY d.d ASC`,
    [days],
  );
  return rows.map(r => ({ ...r, checklist_completed: Boolean(r.checklist_completed) }));
}
