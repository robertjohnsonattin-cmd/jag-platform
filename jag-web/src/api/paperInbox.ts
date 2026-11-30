import { api } from './client'

// Paper Inbox — scan now, file later (jag-api routes/finance/paper-inbox.ts, jag_family 041).

export type PaperStatus = 'NEW' | 'FILED' | 'ARCHIVED'

export interface PaperItem {
  id: string
  status: PaperStatus
  source: 'WEB' | 'WATCHER'
  original_filename: string
  mime_type: string
  size_bytes: number
  read_status: 'READ' | 'UNCLEAR' | 'FAILED'
  vendor: string | null
  total: number | null
  currency: string | null
  doc_date: string | null
  summary: string | null
  category: string | null
  payment_hint: 'CASH' | 'CARD' | null
  fuel_litres: number | null
  confidence: 'HIGH' | 'MEDIUM' | 'LOW' | null
  suggested_entity_id: string | null
  note: string | null
  expense_id: string | null
  filed_at: string | null
  created_at: string
  suggested_filename: string
}

export interface PaperList {
  items: PaperItem[]
  counts: Record<PaperStatus, number>
}

export const paperFilePath = (id: string) => `/finance/paper-inbox/${id}/file`

/** Browsers can show these inline as a thumbnail; PDFs and HEIC get an icon + "View". */
export const canThumb = (mime: string) => /^image\/(jpeg|png|webp)$/.test(mime)

/**
 * Open the scan full-size in a new tab. The tab is opened synchronously on the click
 * (popup blockers allow that), then pointed at the authenticated blob once it arrives.
 */
export async function openPaper(id: string): Promise<void> {
  const tab = window.open('', '_blank')
  try {
    const url = await api.objectUrl(paperFilePath(id))
    if (tab) tab.location.href = url
    else window.location.href = url
    setTimeout(() => URL.revokeObjectURL(url), 120_000)
  } catch {
    tab?.close()
  }
}

export const paperInboxApi = {
  list: (status: PaperStatus = 'NEW', limit = 200) =>
    api.get<PaperList>(`/finance/paper-inbox?status=${status}&limit=${limit}`),

  /** One scan per call — the server reads it (a few seconds) before answering. */
  upload: (file: Blob, fileName: string) => {
    const fd = new FormData()
    fd.append('file', file, fileName)
    fd.append('source', 'WEB')
    return api.postForm<{ duplicate: boolean; item: PaperItem }>('/finance/paper-inbox', fd)
  },

  setStatus: (id: string, status: 'NEW' | 'ARCHIVED') =>
    api.patch<PaperItem>(`/finance/paper-inbox/${id}`, { status }),

  reread: (id: string) =>
    api.post<PaperItem>(`/finance/paper-inbox/${id}/reread`, {}),

  /** After Quick Expense saved the expense: the scan becomes its receipt, the paper is FILED. */
  linkExpense: (id: string, expenseId: string) =>
    api.post<PaperItem>(`/finance/paper-inbox/${id}/link-expense`, { expense_id: expenseId }),

  remove: (id: string) =>
    api.delete<{ deleted: boolean; id: string }>(`/finance/paper-inbox/${id}`),
}
