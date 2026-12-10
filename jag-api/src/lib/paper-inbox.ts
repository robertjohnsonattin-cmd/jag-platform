import type { ReceiptExtract } from './receipt-ocr';

// Pure helpers for the Paper Inbox (jag_family 041, routes/finance/paper-inbox.ts).
// No I/O here so they can be unit-tested without a database.

export type ReadStatus = 'READ' | 'UNCLEAR' | 'FAILED';
export type InboxStatus = 'NEW' | 'FILED' | 'ARCHIVED';

/** READ = usable as-is; UNCLEAR = check it; FAILED = the reader was unavailable. */
export function readStatusOf(x: ReceiptExtract | null): ReadStatus {
  if (!x) return 'FAILED';
  if (!x.looksLikeReceipt || x.confidence === 'LOW' || x.total == null || x.date == null) return 'UNCLEAR';
  return 'READ';
}

export interface InboxColumns {
  read_status: ReadStatus;
  vendor: string | null;
  total: number | null;
  currency: string | null;
  doc_date: string | null;
  summary: string | null;
  category: string | null;
  payment_hint: 'CASH' | 'CARD' | null;
  fuel_litres: number | null;
  confidence: 'HIGH' | 'MEDIUM' | 'LOW' | null;
}

/** Maps a reader result onto fin_paper_inbox columns. receipt-ocr.ts already validated every value. */
export function inboxColumns(x: ReceiptExtract | null): InboxColumns {
  return {
    read_status: readStatusOf(x),
    vendor: x?.vendor ?? null,
    total: x?.total ?? null,
    currency: x?.currency ?? null,
    doc_date: x?.date ?? null,
    summary: x?.summary ?? null,
    category: x?.category ?? null,
    payment_hint: x?.paymentHint ?? null,
    fuel_litres: x?.fuelLitres ?? null,
    confidence: x?.confidence ?? null,
  };
}

type StateRow = { status: InboxStatus; expense_id: string | null };

/** A filed paper is the expense's receipt — keep it while that expense exists. */
export function canDelete(r: StateRow): boolean {
  return !(r.status === 'FILED' && r.expense_id);
}

/** Back to NEW: archived papers, or filed ones whose expense was deleted. */
export function canReopen(r: StateRow): boolean {
  return r.status === 'ARCHIVED' || (r.status === 'FILED' && !r.expense_id);
}
