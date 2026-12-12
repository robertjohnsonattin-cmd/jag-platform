import { api } from './client'

type Row = Record<string, unknown>

function qs(params?: Record<string, string | number | undefined>): string {
  if (!params) return ''
  const filtered = Object.fromEntries(
    Object.entries(params).filter(([, v]) => v !== undefined).map(([k, v]) => [k, String(v)])
  )
  const s = new URLSearchParams(filtered).toString()
  return s ? `?${s}` : ''
}

export interface UpcomingHandover {
  kind: 'MOVE_IN' | 'MOVE_OUT'
  date: string
  lease_id: string; lease_status: string
  property_id: string; property_name: string
  unit_id: string; unit_number: string | null
  tenant_id: string; tenant_name: string
  checklist_id: string | null; checklist_completed: boolean
}

export const tenancyApi = {
  // ── Enquiries ────────────────────────────────────────────
  /**
   * `phone` matches on the last 7 digits of `prospect_phone`, since numbers are
   * stored in whatever format they arrived in. An enquiry has no tenant_id --
   * it predates the tenant record -- so phone is the only way to reach a
   * tenant's enquiries and viewings. Rows carry `latest_viewing_at`.
   */
  getEnquiries: (params?: { unit_id?: string; stage?: string; phone?: string }) =>
    api.get<Row[]>(`/properties/enquiries${qs(params)}`),

  getEnquiry: (id: string) =>
    api.get<Row>(`/properties/enquiries/${id}`),

  createEnquiry: (body: Row) =>
    api.post<Row>('/properties/enquiries', body),

  patchEnquiry: (id: string, body: Row) =>
    api.patch<Row>(`/properties/enquiries/${id}`, body),

  deleteEnquiry: (id: string) =>
    api.delete<void>(`/properties/enquiries/${id}`),

  /** Send a freeform WhatsApp reply on an enquiry thread */
  sendEnquiryReply: (id: string, body: string) =>
    api.post<void>(`/properties/enquiries/${id}/send-reply`, { body }),

  sendWaReply: (id: string, body: string) =>
    api.post<void>(`/properties/enquiries/${id}/send-reply`, { body }),

  sendAppLink: (id: string, application_link: string) =>
    api.post<void>(`/properties/enquiries/${id}/send-app-link`, { application_link }),

  /** Approve or reject a viewing request after reviewing its screening answers */
  screeningDecision: (id: string, decision: 'APPROVE' | 'REJECT') =>
    api.post<Row>(`/properties/enquiries/${id}/screening-decision`, { decision }),

  /** Merge duplicate enquiries for one person into a single keeper enquiry.
   *  `keeperId` keeps the conversation; the rest are repointed to it and marked
   *  MERGED with `merged_into_id = keeperId` (never deleted). */
  mergeEnquiries: (keeperId: string, mergeIds: string[]) =>
    api.post<{
      keeper_id: string; messages_moved: number; logs_moved: number;
      viewings_moved: number; applications_moved: number; merged_rows: number;
    }>('/properties/enquiries/merge', { keeper_id: keeperId, merge_ids: mergeIds }),

  // ── Viewings ─────────────────────────────────────────────
  getViewings: (params?: { status?: string }) =>
    api.get<Row[]>(`/properties/viewings${qs(params)}`),

  patchViewing: (id: string, body: Row) =>
    api.patch<Row>(`/properties/viewings/${id}`, body),

  /** Record a viewing the owner did off-platform. Saved as COMPLETED; sends nothing. */
  logViewing: (body: { enquiry_id: string; unit_id?: string; scheduled_at: string; notes?: string }) =>
    api.post<Row>('/properties/viewings', body),

  // ── Applications ──────────────────────────────────────────
  getApplications: (params?: { status?: string; unit_id?: string; tenant_id?: string }) =>
    api.get<Row[]>(`/properties/applications${qs(params)}`),

  getApplication: (id: string) =>
    api.get<Row>(`/properties/applications/${id}`),

  createApplication: (body: Row) =>
    api.post<Row>('/properties/applications', body),

  /** Approve or reject an application. `reason` is only used for REJECTED.
   *  `notify` false records the decision without WhatsApping the applicant. */
  decideApplication: (id: string, decision: string, reason?: string, notify = true) =>
    api.post<Row>(`/properties/applications/${id}/decide`, { decision, rejection_reason: reason, notify_applicant: notify }),

  uploadApplicationDoc: (id: string, docType: string, file: File) => {
    const form = new FormData()
    form.append('file', file)
    form.append('doc_type', docType)
    return api.postForm<Row>(`/properties/applications/${id}/upload-doc`, form)
  },

  getApplicationDocuments: (id: string) =>
    api.get<{ id: string; doc_type: string; label: string; file_name: string; created_at: string }[]>(`/properties/applications/${id}/documents`),

  downloadApplicationDoc: (id: string, docId: string, fileName: string) =>
    api.download(`/properties/applications/${id}/documents/${docId}/download`, fileName),

  createTenantFromApplication: (id: string, body: { first_name?: string; last_name?: string }) =>
    api.post<{ tenant: Record<string, unknown>; docs_copied: number }>(`/properties/applications/${id}/create-tenant`, body),

  /** Undecided applications for the same unit (for the set-up dialog's "decline the others"). */
  getOtherApplicants: (id: string) =>
    api.get<{ id: string; full_name: string; has_phone: boolean }[]>(`/properties/applications/${id}/other-applicants`),

  /**
   * One step from an applicant to a DRAFT lease: approves if undecided, makes or
   * reuses the tenant, marks the enquiry CONVERTED, and opens the draft (rent =
   * unit's asking rent, deposit = one month, 1st of next month unless given).
   * Safe to repeat — returns the same tenant and draft.
   */
  setUpLeaseFromApplication: (id: string, body: {
    start_date?: string; end_date?: string | null; monthly_rent?: number; security_deposit?: number;
    payment_due_day?: number; first_name?: string; last_name?: string;
    notify_applicant?: boolean; decline_others?: boolean; notify_declined?: boolean;
  }) =>
    api.post<{
      application: Row; tenant: Row; tenant_reused: 'APPLICATION' | 'MATCHED' | null;
      lease: Row; lease_created: boolean; approved_now: boolean;
      declined: { id: string; full_name: string }[]; declined_notified: number;
    }>(`/properties/applications/${id}/set-up-lease`, body),

  /** Back to UNDER_REVIEW. Refused (409 HAS_LEASE) once a lease exists for it. */
  reopenApplication: (id: string) =>
    api.post<Row>(`/properties/applications/${id}/reopen`, {}),

  /** Owner only. Blocked (409) if a tenant or deposit already links to this application. */
  deleteApplication: (id: string) =>
    api.delete<{ deleted: boolean }>(`/properties/applications/${id}`),

  // ── Rent Schedule ─────────────────────────────────────────
  getRentSchedule: (params?: { lease_id?: string; status?: string; unit_id?: string; year?: string; tenant_id?: string; ocr_review_needed?: string }) =>
    api.get<Row[]>(`/properties/rent-schedule${qs(params)}`),

  getRentPeriod: (id: string) =>
    api.get<Row>(`/properties/rent-schedule/${id}`),

  /**
   * Creates one `prop_rent_schedule` row per calendar month the lease covers,
   * prorating the first/last partial months. Idempotent -- the insert is
   * `ON CONFLICT (lease_id, period_year, period_month) DO NOTHING` -- so calling
   * it again on a lease that already has a schedule fills gaps and returns
   * `{ generated: 0 }` when there are none. Returns the envelope's `data`, i.e.
   * the count inserted, NOT the rows.
   */
  generateRentSchedule: (leaseId: string) =>
    api.post<{ generated: number }>('/properties/rent-schedule/generate', { lease_id: leaseId }),

  recordRentPayment: (id: string, body: Row) =>
    api.post<Row>(`/properties/rent-schedule/${id}/record-payment`, body),

  /** Alias used by PropertiesRentSchedulePanel */
  recordPayment: (id: string, body: Row) =>
    api.post<Row>(`/properties/rent-schedule/${id}/record-payment`, body),

  waiveRentPeriod: (id: string, body: { reason: string }) =>
    api.post<void>(`/properties/rent-schedule/${id}/waive`, body),

  /** Clears ocr_review_needed without recording a payment (false-positive OCR read). */
  dismissRentOcrReview: (id: string) =>
    api.post<Row>(`/properties/rent-schedule/${id}/dismiss-ocr`, {}),

  // ── Deposits ──────────────────────────────────────────────
  getDeposits: (params?: { lease_id?: string; status?: string; unit_id?: string; tenant_id?: string }) =>
    api.get<Row[]>(`/properties/deposits${qs(params)}`),

  createDeposit: (body: Row) =>
    api.post<Row>('/properties/deposits', body),

  reconcileDeposit: (id: string, body: Row) =>
    api.patch<Row>(`/properties/deposits/${id}/reconcile`, body),

  // ── Maintenance Tickets ───────────────────────────────────
  getMaintenanceTickets: (params?: { status?: string; priority?: string; unit_id?: string; tenant_id?: string }) =>
    api.get<Row[]>(`/properties/maintenance${qs(params)}`),

  getMaintenanceTicket: (id: string) =>
    api.get<Row>(`/properties/maintenance/${id}`),

  createMaintenanceTicket: (body: Row) =>
    api.post<Row>('/properties/maintenance', body),

  patchMaintenanceTicket: (id: string, body: Row) =>
    api.patch<Row>(`/properties/maintenance/${id}`, body),

  resolveTicket: (id: string, body: { resolution_notes: string; cost_ttd?: number }) =>
    api.post<Row>(`/properties/maintenance/${id}/resolve`, body),

  recordSatisfaction: (id: string, body: { tenant_satisfied: boolean; tenant_feedback?: string }) =>
    api.post<void>(`/properties/maintenance/${id}/satisfaction`, body),

  // ── Contractors ───────────────────────────────────────────
  getContractors: () =>
    api.get<Row[]>('/properties/contractors'),

  createContractor: (body: Row) =>
    api.post<Row>('/properties/contractors', body),

  patchContractor: (id: string, body: Row) =>
    api.patch<Row>(`/properties/contractors/${id}`, body),

  // ── Scheduled (Preventive) Maintenance ────────────────────
  getScheduledMaintenance: (params?: { property_id?: string; unit_id?: string; status?: string }) =>
    api.get<Row[]>(`/properties/scheduled-maintenance${qs(params)}`),

  getScheduledMaintenanceTask: (id: string) =>
    api.get<Row>(`/properties/scheduled-maintenance/${id}`),

  createScheduledMaintenance: (body: Row) =>
    api.post<Row>('/properties/scheduled-maintenance', body),

  patchScheduledMaintenance: (id: string, body: Row) =>
    api.patch<Row>(`/properties/scheduled-maintenance/${id}`, body),

  deleteScheduledMaintenance: (id: string) =>
    api.delete<{ id: string }>(`/properties/scheduled-maintenance/${id}`),

  completeScheduledMaintenance: (id: string, body: { completed_date: string; actual_cost_ttd?: number; completed_by?: string; notes?: string }) =>
    api.post<Row>(`/properties/scheduled-maintenance/${id}/complete`, body),

  getScheduledMaintenanceOccurrences: (params: { from: string; to: string; property_id?: string }) =>
    api.get<Row[]>(`/properties/scheduled-maintenance/occurrences${qs(params)}`),

  // ── Rent ↔ Bank Reconciliation (Phase 1, link-only) ──────
  getReconciliationCandidates: () =>
    api.get<{
      bank_credits: Row[]
      rent_periods: Row[]
      suggestions: { bank_txn_id: string; rent_schedule_id: string; unambiguous: boolean }[]
    }>('/properties/rent-reconciliation/candidates'),

  getReconciliationMatches: () =>
    api.get<Row[]>('/properties/rent-reconciliation/matches'),

  matchRentBank: (rentScheduleId: string, bankTxnId: string) =>
    api.post<Row>('/properties/rent-reconciliation/match', { rent_schedule_id: rentScheduleId, bank_txn_id: bankTxnId }),

  autoMatchRentBank: () =>
    api.post<{ matched: number; ambiguous: number; failed: number }>('/properties/rent-reconciliation/auto-match', {}),

  unmatchRentBank: (id: string) =>
    api.delete<{ id: string }>(`/properties/rent-reconciliation/matches/${id}`),

  // ── Handover Checklists ───────────────────────────────────
  getHandoverByUnit: (unitId: string) =>
    api.get<Row[]>(`/properties/handover/unit/${unitId}`),

  getHandoverForTenant: (tenantId: string) =>
    api.get<Row[]>(`/properties/handover${qs({ tenant_id: tenantId })}`),

  /** Move-ins (signed, not yet moved in) and move-outs (on notice) due within `days`, soonest first. */
  getUpcomingHandovers: (days = 30) =>
    api.get<UpcomingHandover[]>(`/properties/handover/upcoming${qs({ days })}`),

  createHandover: (body: Row) =>
    api.post<Row>('/properties/handover', body),

  patchHandover: (id: string, body: Row) =>
    api.patch<Row>(`/properties/handover/${id}`, body),

  compareHandover: (exitId: string) =>
    api.get<Row>(`/properties/handover/${exitId}/compare`),

  sendHandoverForSigning: (id: string) =>
    api.post<{ submissionId: string; landlordSigningUrl?: string; tenantSigningUrl?: string }>(
      `/properties/handover/${id}/send-for-signing`, {}
    ),

  downloadHandoverSignedPdf: (id: string) =>
    api.download(`/properties/handover/${id}/signed-pdf`, `handover-signed-${id}.pdf`),

  // ── Renewal Notices ───────────────────────────────────────
  getRenewals: (params?: { status?: string; tenant_id?: string }) =>
    api.get<Row[]>(`/properties/renewals${qs(params)}`),

  patchRenewal: (id: string, body: Row) =>
    api.patch<Row>(`/properties/renewals/${id}`, body),

  processRenewal: (id: string, body: { new_rent_ttd: number; new_start_date: string; new_end_date?: string }) =>
    api.post<Row>(`/properties/renewals/${id}/renew`, body),

  processVacate: (id: string, body: { vacating_date: string; exit_inspection_scheduled_at?: string }) =>
    api.post<void>(`/properties/renewals/${id}/vacate`, body),

  // ── WhatsApp (legacy send route) ─────────────────────────
  getConversations: () =>
    api.get<Row[]>('/properties/whatsapp/conversations'),

  getThread: (phone: string) =>
    api.get<Row[]>(`/properties/whatsapp/conversations/${encodeURIComponent(phone)}`),

  sendWaText: (body: { to: string; body: string; enquiry_id?: string; ticket_id?: string }) =>
    api.post<void>('/properties/whatsapp/send-text', body),

  sendWaTemplate: (body: { to: string; template_name: string; language_code?: string; components?: unknown[] }) =>
    api.post<void>('/properties/whatsapp/send-template', body),

  // ── WA Inbox (unified view) ───────────────────────────────
  getWaInbox: () =>
    api.get<Row[]>('/properties/wa-inbox'),

  getWaThread: (phone: string) =>
    api.get<{ phone: string; messages: Row[]; log: Row[]; enquiries: Row[] }>(`/properties/wa-inbox/${encodeURIComponent(phone)}`),

  sendWaInboxReply: (phone: string, body: string) =>
    api.post<void>(`/properties/wa-inbox/${encodeURIComponent(phone)}/reply`, { body }),

  sendWaInboxMedia: (phone: string, file: File, caption?: string) => {
    const form = new FormData()
    form.append('file', file)
    if (caption) form.append('caption', caption)
    return api.postForm<{ sent: boolean }>(`/properties/wa-inbox/${encodeURIComponent(phone)}/send-media`, form)
  },

  logContact: (phone: string, body: { log_type: string; body: string; duration_mins?: number; enquiry_id?: string | null; ticket_id?: string | null }) =>
    api.post<Row>(`/properties/wa-inbox/${encodeURIComponent(phone)}/log`, body),

  // ── WA Pending Approvals ──────────────────────────────────
  getWaApprovals: (status?: string) =>
    api.get<Row[]>(`/properties/wa-approvals${qs({ status })}`),

  sendWaApproval: (id: string) =>
    api.post<Row>(`/properties/wa-approvals/${id}/send`, {}),

  dismissWaApproval: (id: string) =>
    api.post<void>(`/properties/wa-approvals/${id}/dismiss`, {}),
}
