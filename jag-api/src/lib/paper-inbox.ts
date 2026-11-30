import type { ReceiptExtract } from './receipt-ocr';

// Pure helpers for the Paper Inbox (jag_family 041, routes/finance/paper-inbox.ts).
// No I/O here so they can be unit-tested without a database.
//
// archiveFileName() is duplicated in scripts/paper-inbox/index.ts (separate package,
// no shared imports). Keep the two in step.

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

/**
 * The name a paper is filed under on disk: `2026-11-14_Massy-Stores_1250.00.jpg`.
 * Sorts by date in Explorer, says what it is without opening it, and is safe on Windows.
 * Currency is shown only when it is not TTD.
 */
export function archiveFileName(
  f: { date: string | null; vendor: string | null; total: number | null; currency: string | null },
  originalName: string,
): string {
  const dot = originalName.lastIndexOf('.');
  const ext = dot > 0 && dot < originalName.length - 1 ? originalName.slice(dot + 1).toLowerCase() : 'bin';
  const stem = dot > 0 ? originalName.slice(0, dot) : originalName;
  const clean = (s: string) => s.replace(/[^A-Za-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 40).replace(/-+$/, '');

  const date = f.date && /^\d{4}-\d{2}-\d{2}$/.test(f.date) ? f.date : 'undated';
  const vendor = (f.vendor && clean(f.vendor)) || 'unknown';
  if (f.total == null) return `${date}_${vendor}_${clean(stem) || 'scan'}.${ext}`;
  const cur = f.currency && f.currency !== 'TTD' ? f.currency : '';
  return `${date}_${vendor}_${cur}${f.total.toFixed(2)}.${ext}`;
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
