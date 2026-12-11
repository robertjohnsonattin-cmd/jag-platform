import { withOwnerRLS } from '../middleware/rls';
import { propertiesPool, familyPool } from '../db/index';
import { logger } from './logger';

// The morning brief — the same "Needs you" items the web Home screen shows
// (jag-web components/home/TodayPanel.tsx), counted server-side so a cron job
// can email them to Robert before he thinks to open the app.
//
// Sent by EMAIL since 2026-12-10 (free; was WhatsApp template
// `jag_owner_daily_brief`, which Meta charges per message — retired).
// Counts only, never names or amounts per tenant. Each source is independent —
// one failing query just reports as "?" rather than killing the whole brief.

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
 * The brief's 8 values as short single-line strings, in display order
 * (date, rent late, slips, approvals, repairs, expenses, leases, insurance).
 * Originally the WhatsApp template's variables; now feeds the email.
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

/** The brief as plain text (the email's text part). */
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

const LINES: [label: string, idx: number, href: string][] = [
  ['Rent late', 1, '/properties?tab=rent'],
  ['Payment slips to confirm', 2, '/properties?tab=rent'],
  ['WhatsApp messages awaiting your OK', 3, '/properties?tab=approvals'],
  ['Urgent repairs (P1/P2)', 4, '/properties?tab=maintenance'],
  ['Expenses', 5, '/expenses'],
  ['Leases ending within 60 days', 6, '/properties?tab=renewals'],
  ['Insurance renewals due', 7, '/finance?tab=insurance'],
];

const esc = (s: string) => s.replace(/[&<>"]/g, ch => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[ch] as string));

/** How many of the brief's lines need action (for the subject line). */
export function briefItemCount(b: OwnerBrief): number {
  return [
    b.rentLate?.count, b.slipsToConfirm, b.waApprovals, b.urgentRepairs,
    (b.expensesToApprove ?? 0) + (b.expenseDrafts ?? 0), b.leasesEnding60d, b.insuranceRenewals,
  ].filter(v => (v ?? 0) > 0).length;
}

/** The morning brief as an email: subject, plain text and a simple HTML version. */
export function briefEmail(b: OwnerBrief, appUrl = 'https://jagcorporate.com'): { subject: string; text: string; html: string } {
  const p = briefTemplateParams(b);
  const n = briefItemCount(b);
  const subject = n === 0
    ? `JAG brief, ${p[0]}: nothing needs you`
    : `JAG brief, ${p[0]}: ${n} thing${n === 1 ? '' : 's'} need${n === 1 ? 's' : ''} you`;
  const rows = LINES.map(([label, idx, href]) => {
    const v = p[idx];
    const hot = !/^0( to approve, 0 drafts)?$/.test(v);
    return `<tr><td style="padding:6px 12px 6px 0;color:#334155">${esc(label)}</td>`
      + `<td style="padding:6px 0;font-weight:${hot ? 700 : 400};color:${hot ? '#b45309' : '#64748b'}">`
      + `<a href="${appUrl}${href}" style="color:inherit;text-decoration:none">${esc(v)}</a></td></tr>`;
  }).join('');
  const html = `<div style="font-family:Arial,Helvetica,sans-serif;font-size:15px;max-width:520px">`
    + `<p style="margin:0 0 12px">Good morning. Your JAG brief for <b>${esc(p[0])}</b>:</p>`
    + `<table style="border-collapse:collapse">${rows}</table>`
    + `<p style="margin:16px 0 0"><a href="${appUrl}/dashboard" style="background:#d4a017;color:#0f172a;padding:8px 14px;border-radius:6px;text-decoration:none;font-weight:700">Open JAG</a></p>`
    + `<p style="margin:16px 0 0;font-size:12px;color:#94a3b8">Sent by JAG at 7:00 each morning when something needs you.</p></div>`;
  return { subject, text: briefAsText(b), html };
}
