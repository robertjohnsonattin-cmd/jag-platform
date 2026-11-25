// Helpers for the rent and deposit receipts, which build HTML by hand.

/**
 * Escape a value for HTML text or a quoted attribute. null/undefined become ''.
 *
 * Receipts open as a blob in a tab the app itself opened (api/client.ts
 * openHtml), so markup inside a stored value would run with the app's origin.
 * Tenant names come from the public application form, and payment references
 * can come from OCR of a slip photo a tenant sent.
 */
export function escapeHtml(v: unknown): string {
  if (v === null || v === undefined) return '';
  return String(v)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

/**
 * A PG DATE as YYYY-MM-DD. node-pg has no DATE type parser configured here, so
 * a DATE column arrives as a JS Date at local midnight. Interpolated as is, it
 * reads "Wed Nov 25 2026 00:00:00 GMT+0000 (Coordinated Universal Time)".
 * Uses local getters because that is how pg built the Date.
 */
export function isoDate(v: unknown): string {
  if (v instanceof Date) {
    if (Number.isNaN(v.getTime())) return '';
    const p = (n: number) => String(n).padStart(2, '0');
    return `${v.getFullYear()}-${p(v.getMonth() + 1)}-${p(v.getDate())}`;
  }
  return v === null || v === undefined ? '' : String(v).slice(0, 10);
}
