import type { TFunction } from 'i18next'

// Categories a bank rule can assign — fin_transactions' CHECK list (jag_family
// 002 + 014) minus UNCLASSIFIED. Must match TXN_RULE_CATEGORIES in
// jag-api/src/lib/bank-rules.ts and the CHECK in jag_family 040.
export const RULE_CATEGORIES = [
  'GROCERIES', 'DINING', 'FUEL', 'UTILITIES', 'HARDWARE', 'PERSONAL_EXPENSE', 'OPERATING_EXPENSE',
  'MEDICAL', 'EDUCATION', 'INSURANCE', 'ENTERTAINMENT', 'TRAVEL', 'CHARITY',
  'PAYROLL', 'TAX_PAYMENT', 'LOAN_REPAYMENT', 'LOAN_PAYMENT', 'INVESTMENT_PURCHASE', 'TRANSFER_OUT',
  'SALARY', 'DIVIDEND', 'RENTAL_INCOME', 'INTEREST_INCOME', 'INVESTMENT_SALE', 'TRANSFER_IN',
] as const

export function txnCategoryLabel(tr: TFunction, c: string): string {
  const human = c.charAt(0) + c.slice(1).toLowerCase().replace(/_/g, ' ')
  return tr(`dashboard.categories.${c}`, human)
}

/**
 * A sensible starting pattern from a bank line: the merchant name if there is
 * one, otherwise the description minus the generic prefixes banks put in front
 * ("POS PURCHASE", "DEBIT CARD", dates/ref numbers), first three words.
 */
export function suggestPattern(merchant: string | null, description: string): string {
  if (merchant && merchant.trim().length >= 2) return merchant.trim().toUpperCase()
  const cleaned = description.toUpperCase()
    .replace(/\b(POS|PURCHASE|DEBIT|CREDIT|CARD|VISA|MASTERCARD|ACH|EFT|TFR|TRANSFER|PAYMENT|PMT|ONLINE|WWW)\b/g, ' ')
    .replace(/[0-9/#*:.-]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
  return cleaned.split(' ').filter(w => w.length > 1).slice(0, 3).join(' ')
}
