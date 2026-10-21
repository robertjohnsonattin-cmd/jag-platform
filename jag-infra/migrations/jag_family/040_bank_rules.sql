-- jag_family — Migration 040: bank rules (auto-categorise imported transactions)
-- Run against jag_family as jag_app. Additive only (STD-13 step 1 — no renames/drops).
--
-- "Always file MASSY as Groceries." Every imported bank transaction used to arrive as
-- UNCLASSIFIED and sit in the pending-review queue until categorised by hand, every
-- statement, forever. A rule is a case-insensitive "contains" match on the transaction's
-- merchant name + description (optionally limited to one account and to money in / out);
-- the first matching rule (lowest priority number, then longest pattern) sets the category
-- (and optionally a clean merchant name) and resolves the review-queue row. Rules only ever
-- touch UNCLASSIFIED transactions — a category set by hand is never overwritten.
--
-- fin_transactions.bank_rule_id records which rule categorised a row, so a bad rule can
-- be traced and its rows found again. Soft link (ON DELETE SET NULL) — deleting a rule
-- leaves the categories it set in place.

CREATE TABLE fin_bank_rules (
  id                 UUID          PRIMARY KEY DEFAULT gen_random_uuid(),
  owner_id           UUID          NOT NULL,
  pattern            VARCHAR(100)  NOT NULL CHECK (length(trim(pattern)) >= 2),
  direction          VARCHAR(6)    NOT NULL DEFAULT 'ANY' CHECK (direction IN ('ANY','DEBIT','CREDIT')),
  account_id         UUID          REFERENCES fin_accounts(id) ON DELETE CASCADE,
  category           TEXT          NOT NULL CHECK (category IN (
      'SALARY','DIVIDEND','RENTAL_INCOME','INTEREST_INCOME','TRANSFER_IN',
      'OPERATING_EXPENSE','PAYROLL','TAX_PAYMENT','LOAN_REPAYMENT',
      'INVESTMENT_PURCHASE','INVESTMENT_SALE','TRANSFER_OUT',
      'PERSONAL_EXPENSE','UTILITIES','INSURANCE','ENTERTAINMENT',
      'TRAVEL','MEDICAL','EDUCATION','CHARITY',
      'GROCERIES','FUEL','DINING','HARDWARE','LOAN_PAYMENT'   -- added to fin_transactions by 014
    )),
  set_merchant_name  VARCHAR(200),
  priority           INT           NOT NULL DEFAULT 100,
  is_active          BOOLEAN       NOT NULL DEFAULT true,
  times_applied      INT           NOT NULL DEFAULT 0,
  last_applied_at    TIMESTAMPTZ,
  created_at         TIMESTAMPTZ   NOT NULL DEFAULT now(),
  last_modified_at   TIMESTAMPTZ   NOT NULL DEFAULT now(),
  last_modified_by   UUID
);

CREATE INDEX idx_fin_bank_rules_owner_active ON fin_bank_rules (owner_id, is_active);

ALTER TABLE fin_bank_rules ENABLE ROW LEVEL SECURITY;

CREATE POLICY fin_bank_rules_owner ON fin_bank_rules
  USING      (owner_id = NULLIF(current_setting('app.current_owner_id', true), '')::uuid)
  WITH CHECK (owner_id = NULLIF(current_setting('app.current_owner_id', true), '')::uuid);

GRANT SELECT, INSERT, UPDATE, DELETE ON fin_bank_rules TO jag_app;

ALTER TABLE fin_transactions
  ADD COLUMN IF NOT EXISTS bank_rule_id UUID REFERENCES fin_bank_rules(id) ON DELETE SET NULL;

CREATE INDEX IF NOT EXISTS idx_fin_transactions_bank_rule ON fin_transactions (bank_rule_id) WHERE bank_rule_id IS NOT NULL;
