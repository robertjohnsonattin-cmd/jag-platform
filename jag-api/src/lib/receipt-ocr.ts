import { logger } from './logger';

// Reads a photo of a till receipt / bill / invoice and returns the fields the
// Quick Expense sheet needs. Same Gemini call shape as rent-payment-ocr.ts.
//
// Stateless by design: nothing is stored here. The phone shrinks the photo
// before upload (~150–300 KB instead of 3–12 MB), this reads it, and the image
// is only kept if Robert actually saves the expense (then attached through the
// existing POST /finance/expenses/:id/receipt → MinIO). A scan he abandons
// leaves nothing behind.
//
// Never auto-saves: the extract only pre-fills the form; a human presses Save.

export const RECEIPT_CATEGORIES = [
  'GROCERIES', 'DINING', 'FUEL', 'UTILITIES', 'MAINTENANCE', 'PERSONAL_EXPENSE',
  'OPERATING_EXPENSE', 'MEDICAL', 'TRANSPORT', 'SUBSCRIPTIONS', 'EDUCATION', 'INSURANCE',
  'ENTERTAINMENT', 'TRAVEL', 'CLOTHING', 'CHARITY', 'TAX_PAYMENT', 'UNCLASSIFIED',
] as const;

export interface ReceiptExtract {
  looksLikeReceipt: boolean;
  vendor: string | null;
  total: number | null;
  currency: string | null;       // ISO 4217, e.g. TTD / USD
  date: string | null;           // YYYY-MM-DD
  summary: string | null;        // short "what was bought", e.g. "Groceries", "Diesel 40L"
  category: (typeof RECEIPT_CATEGORIES)[number] | null;
  paymentHint: 'CASH' | 'CARD' | null;
  fuelLitres: number | null;
  confidence: 'HIGH' | 'MEDIUM' | 'LOW';
}

// application/pdf: Gemini reads PDFs inline (scanner output, phone "scan document" apps).
// Used by the Paper Inbox; Quick Expense's /scan-receipt still only accepts images (its
// own multer filter), so adding PDF here changes nothing for that caller.
const SUPPORTED_MIME = new Set(['image/jpeg', 'image/png', 'image/webp', 'image/heic', 'image/heif', 'application/pdf']);

const PROMPT = `This is a photo or scan of a purchase receipt, till slip, bill or invoice, most likely from Trinidad & Tobago. If it has several pages, read the first bill on it. Read it and extract:
- vendor: the business name as printed (short, e.g. "Massy Stores", "Unipet", "T&TEC"). null if unreadable.
- total: the final amount actually paid (the grand total including VAT/tax and after discounts — NOT a subtotal, NOT the cash tendered, NOT the change). Plain number, no symbols or commas. null if unreadable.
- currency: ISO code. Assume "TTD" when the receipt shows "$" or "TT$" and nothing indicates another currency.
- date: the purchase date as YYYY-MM-DD. Trinidad receipts usually print DD/MM/YYYY — read accordingly. null if absent.
- summary: 2–6 words describing what was bought (e.g. "Weekly groceries", "Diesel fill-up", "Electricity bill"). null if unclear.
- category: the single best fit from exactly this list: ${RECEIPT_CATEGORIES.join(', ')}.
- payment_hint: "CASH" if the receipt shows cash tendered/change, "CARD" if it shows a card (VISA, Mastercard, Linx, last-4 digits), otherwise null.
- fuel_litres: litres/volume dispensed if this is a fuel receipt, else null.
- is_receipt: true only if this genuinely is a receipt, bill or invoice.
- confidence: "HIGH" if total and date are both clearly legible, "MEDIUM" if one is uncertain, "LOW" if blurry, cropped or ambiguous.`;

export async function extractReceipt(buffer: Buffer, mimeType: string): Promise<ReceiptExtract | null> {
  const geminiKey = process.env.GEMINI_API_KEY;
  if (!geminiKey) {
    logger.warn({ entity: 'RECEIPT_OCR', action: 'SKIP', reason: 'GEMINI_API_KEY not configured' });
    return null;
  }
  const base = (mimeType.split(';')[0] ?? mimeType).toLowerCase();
  if (!SUPPORTED_MIME.has(base)) {
    logger.info({ entity: 'RECEIPT_OCR', action: 'SKIP', reason: 'unsupported mime', mime: base });
    return null;
  }

  const geminiModel = process.env.GEMINI_MODEL ?? 'gemini-2.0-flash';
  let geminiRes: Response;
  try {
    geminiRes = await fetch(
      `https://generativelanguage.googleapis.com/v1beta/models/${geminiModel}:generateContent?key=${geminiKey}`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          contents: [{ parts: [
            { text: PROMPT },
            { inlineData: { mimeType: base, data: buffer.toString('base64') } },
          ] }],
          generationConfig: {
            responseMimeType: 'application/json',
            responseSchema: {
              type: 'OBJECT',
              properties: {
                vendor:       { type: 'STRING', nullable: true },
                total:        { type: 'NUMBER', nullable: true },
                currency:     { type: 'STRING', nullable: true },
                date:         { type: 'STRING', nullable: true },
                summary:      { type: 'STRING', nullable: true },
                category:     { type: 'STRING', enum: [...RECEIPT_CATEGORIES] },
                payment_hint: { type: 'STRING', nullable: true, enum: ['CASH', 'CARD'] },
                fuel_litres:  { type: 'NUMBER', nullable: true },
                is_receipt:   { type: 'BOOLEAN' },
                confidence:   { type: 'STRING', enum: ['HIGH', 'MEDIUM', 'LOW'] },
              },
              required: ['is_receipt', 'confidence', 'category'],
            },
          },
        }),
      },
    );
  } catch (e) {
    logger.error({ entity: 'RECEIPT_OCR', action: 'GEMINI_FETCH_FAILED', error_message: (e as Error).message });
    return null;
  }

  if (!geminiRes.ok) {
    logger.error({ entity: 'RECEIPT_OCR', action: 'GEMINI_ERROR', status: geminiRes.status, body: (await geminiRes.text()).slice(0, 500) });
    return null;
  }

  type GeminiResp = { candidates?: Array<{ content: { parts: Array<{ text: string }> } }> };
  const data = (await geminiRes.json()) as GeminiResp;
  const raw = data.candidates?.[0]?.content?.parts?.[0]?.text ?? '';

  try {
    const p = JSON.parse(raw) as {
      vendor?: string | null; total?: number | null; currency?: string | null; date?: string | null;
      summary?: string | null; category?: string; payment_hint?: 'CASH' | 'CARD' | null;
      fuel_litres?: number | null; is_receipt?: boolean; confidence?: 'HIGH' | 'MEDIUM' | 'LOW';
    };
    // Validate everything before it can reach a form or a DB column (STD-10).
    const date = p.date && /^\d{4}-\d{2}-\d{2}$/.test(p.date) ? p.date : null;
    const currency = p.currency && /^[A-Z]{3}$/.test(p.currency.toUpperCase()) ? p.currency.toUpperCase() : null;
    const num = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) && v > 0 ? Math.round(v * 100) / 100 : null);
    const category = (RECEIPT_CATEGORIES as readonly string[]).includes(p.category ?? '')
      ? (p.category as ReceiptExtract['category']) : null;
    return {
      looksLikeReceipt: p.is_receipt ?? false,
      vendor: p.vendor?.trim().slice(0, 200) || null,
      total: num(p.total),
      currency,
      date,
      summary: p.summary?.trim().slice(0, 200) || null,
      category,
      paymentHint: p.payment_hint === 'CASH' || p.payment_hint === 'CARD' ? p.payment_hint : null,
      fuelLitres: num(p.fuel_litres),
      confidence: p.confidence ?? 'LOW',
    };
  } catch {
    logger.warn({ entity: 'RECEIPT_OCR', action: 'PARSE_FAILED', raw: raw.slice(0, 300) });
    return null;
  }
}
