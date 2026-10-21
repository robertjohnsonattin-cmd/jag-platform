import { withOwnerRLS } from '../middleware/rls';
import { propertiesPool, familyPool } from '../db/index';
import { logger } from './logger';

// The morning WhatsApp brief — the same "Needs you" items the web Home screen
// shows (jag-web components/home/TodayPanel.tsx), counted server-side so a
// cron job can send them to Robert's phone before he thinks to open the app.
//
// Counts only, never names or amounts per tenant: this text goes through
// Meta's servers. Each source is independent — one failing query just reports
// as "?" rather than killing the whole brief.

export interface OwnerBrief {
  dateLabel: string;
  rentLate: { count: number; totalTtd: number } | null;
  slipsToConfirm: number | null;
  waApprovals: number | null;
  urgentRepairs: number | null;
  expensesToApprove: number | null;
  expenseDrafts: number | null;
  leasesEnding60d: number | null;
  insuranceRenewals: number | null;
}

async function safe<T>(label: string, fn: () => Promise<T>): Promise<T | null> {
  try { return await fn(); } catch (e) {
    logger.warn({ entity: 'OWNER_BRIEF', action: 'SOURCE_FAILED', source: label, error_message: (e as Error).message });
    return null;
  }
}

const n = (v: unknown) => parseInt(String(v ?? 0), 10) || 0;

export async function buildOwnerBrief(ownerId: string): Promise<OwnerBrief> {
  const dateLabel = new Date().toLocaleDateString('en-TT', {
    weekday: 'short', day: 'numeric', month: 'short', timeZone: 'America/Port_of_Spain',
  });

  const [props, fam] = await Promise.all([
    safe('properties', () => withOwnerRLS(propertiesPool, ownerId, async c => {
      const { rows: [r] } = await c.query(
        `SELECT
           (SELECT COUNT(*) FROM prop_rent_schedule WHERE status = 'LATE' AND COALESCE(ocr_review_needed, false) = false) AS late_count,
           (SELECT COALESCE(SUM(amount_due_ttd), 0) FROM prop_rent_schedule WHERE status = 'LATE' AND COALESCE(ocr_review_needed, false) = false) AS late_total,
           (SELECT COUNT(*) FROM prop_rent_schedule WHERE ocr_review_needed = true) AS slips,
           (SELECT COUNT(*) FROM prop_wa_pending_approvals WHERE status = 'PENDING') AS wa,
           (SELECT COUNT(*) FROM prop_maintenance_tickets
             WHERE status IN ('OPEN','ASSIGNED','IN_PROGRESS','PENDING_PARTS') AND priority IN ('P1','P2')) AS urgent,
           (SELECT COUNT(*) FROM prop_lease_agreements
             WHERE status = 'ACTIVE' AND end_date IS NOT NULL AND end_date <= CURRENT_DATE + INTERVAL '60 days') AS leases`,
      );
      return r;
    })),
    safe('finance', () => withOwnerRLS(familyPool, ownerId, async c => {
      const { rows: [r] } = await c.query(
        `SELECT
           (SELECT COUNT(*) FROM fin_expenses WHERE status = 'SUBMITTED') AS submitted,
           (SELECT COUNT(*) FROM fin_expenses WHERE status = 'DRAFT') AS drafts,
           (SELECT COUNT(*) FROM fin_insurance_policies
             WHERE is_active = true AND expiry_date <= CURRENT_DATE + (renewal_alert_days * INTERVAL '1 day')) AS policies`,
      );
      return r;
    })),
  ]);

  return {
    dateLabel,
    rentLate: props ? { count: n(props.late_count), totalTtd: parseFloat(String(props.late_total ?? 0)) } : null,
    slipsToConfirm: props ? n(props.slips) : null,
    waApprovals: props ? n(props.wa) : null,
    urgentRepairs: props ? n(props.urgent) : null,
    expensesToApprove: fam ? n(fam.submitted) : null,
    expenseDrafts: fam ? n(fam.drafts) : null,
    leasesEnding60d: props ? n(props.leases) : null,
    insuranceRenewals: fam ? n(fam.policies) : null,
  };
}

/** True when there is at least one thing to act on (quiet days send nothing). */
export function briefHasItems(b: OwnerBrief): boolean {
  return [
    b.rentLate?.count, b.slipsToConfirm, b.waApprovals, b.urgentRepairs,
    b.expensesToApprove, b.expenseDrafts, b.leasesEnding60d, b.insuranceRenewals,
  ].some(v => (v ?? 0) > 0);
}

const ttd = (v: number) =>
  `TT$${v.toLocaleString('en-TT', { minimumFractionDigits: 0, maximumFractionDigits: 0 })}`;
const c = (v: number | null) => (v == null ? '?' : String(v));

/**
 * The 8 body variables of WhatsApp template `jag_owner_daily_brief` — order
 * matters and must match the approved template text (see
 * jag-infra/scripts/create-daily-brief-template.sh). Meta forbids newlines in
 * variables, so each is a short single-line value.
 */
export function briefTemplateParams(b: OwnerBrief): string[] {
  return [
    b.dateLabel,
    b.rentLate == null ? '?' : b.rentLate.count === 0 ? '0' : `${b.rentLate.count} (${ttd(b.rentLate.totalTtd)})`,
    c(b.slipsToConfirm),
    c(b.waApprovals),
    c(b.urgentRepairs),
    `${c(b.expensesToApprove)} to approve, ${c(b.expenseDrafts)} drafts`,
    c(b.leasesEnding60d),
    c(b.insuranceRenewals),
  ];
}

/** Same content as plain text — fallback while the template awaits Meta approval. */
export function briefAsText(b: OwnerBrief): string {
  const p = briefTemplateParams(b);
  return [
    `Good morning. Your JAG brief for ${p[0]}:`,
    '',
    `Rent late: ${p[1]}`,
    `Payment slips to confirm: ${p[2]}`,
    `WhatsApp messages awaiting your OK: ${p[3]}`,
    `Urgent repairs (P1/P2): ${p[4]}`,
    `Expenses: ${p[5]}`,
    `Leases ending within 60 days: ${p[6]}`,
    `Insurance renewals due: ${p[7]}`,
    '',
    'Open JAG to deal with these: https://jagcorporate.com',
  ].join('\n');
}
