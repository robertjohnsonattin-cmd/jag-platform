-- jag_family — Migration 041: Paper Inbox (scan now, file later)
-- Run against jag_family as jag_app. Additive only (STD-13 step 1 — no renames/drops).
--
-- Robert's desk holds hundreds of paper bills and receipts. The only way into JAG was
-- Quick Expense, one receipt per dialog, posting to the books on the spot — so a backlog
-- never got entered. The Paper Inbox splits CAPTURE from FILING:
--
--   1. Capture — a scan (phone photo, scanner PDF) is uploaded from the web tab or by the
--      local folder watcher (scripts/paper-inbox). The file goes to MinIO (jag-receipts),
--      Gemini reads vendor/total/date/category once, and one row lands here as NEW.
--   2. File    — later, in Finance → Paper Inbox, each NEW row opens Quick Expense already
--      filled in; saving creates the expense and links this row (status FILED, expense_id).
--      Papers that are not expenses are ARCHIVED (kept, searchable, never posted).
--
-- Nothing here posts to the GL. The expense flow (fin_expenses → approve) still does that.
--
-- file_sha256 is unique per owner so the same scan dropped twice is recognised, not
-- queued twice. The extract columns are a copy of what Gemini read at upload time; the
-- expense the human saves is the source of truth, not these columns.
--
-- Not to be confused with: fin_document_jobs (loan/investment/insurance statements, 02:00
-- Ollama batch), fin_bank_statement_jobs, DocVault (identity/legal documents), or the
-- WhatsApp rent-slip OCR on prop_rent_schedule.

CREATE TABLE fin_paper_inbox (
  id                  UUID          PRIMARY KEY DEFAULT gen_random_uuid(),
  owner_id            UUID          NOT NULL,
  status              VARCHAR(10)   NOT NULL DEFAULT 'NEW' CHECK (status IN ('NEW','FILED','ARCHIVED')),
  source              VARCHAR(10)   NOT NULL DEFAULT 'WEB' CHECK (source IN ('WEB','WATCHER')),
  original_filename   VARCHAR(255)  NOT NULL,
  storage_bucket      VARCHAR(63)   NOT NULL,
  storage_path        TEXT          NOT NULL,
  mime_type           VARCHAR(100)  NOT NULL,
  size_bytes          INT           NOT NULL CHECK (size_bytes > 0),
  file_sha256         CHAR(64)      NOT NULL,

  -- What the reader saw at upload time (lib/receipt-ocr.ts). READ = total + date legible;
  -- UNCLEAR = read but low confidence / not obviously a receipt; FAILED = reader unavailable.
  read_status         VARCHAR(10)   NOT NULL CHECK (read_status IN ('READ','UNCLEAR','FAILED')),
  vendor              VARCHAR(200),
  total               NUMERIC(14,2),
  currency            CHAR(3),
  doc_date            DATE,
  summary             VARCHAR(200),
  category            VARCHAR(40),
  payment_hint        VARCHAR(4)    CHECK (payment_hint IS NULL OR payment_hint IN ('CASH','CARD')),
  fuel_litres         NUMERIC(10,2),
  confidence          VARCHAR(6)    CHECK (confidence IS NULL OR confidence IN ('HIGH','MEDIUM','LOW')),

  -- Optional hint from the watcher folder ("this folder is JABCO") — pre-selects the entity.
  suggested_entity_id UUID,
  note                VARCHAR(500),

  expense_id          UUID          REFERENCES fin_expenses(id) ON DELETE SET NULL,
  filed_at            TIMESTAMPTZ,

  created_at          TIMESTAMPTZ   NOT NULL DEFAULT now(),
  last_modified_at    TIMESTAMPTZ   NOT NULL DEFAULT now(),
  last_modified_by    UUID,

  CONSTRAINT fin_paper_inbox_owner_sha_uniq UNIQUE (owner_id, file_sha256)
);

CREATE INDEX idx_fin_paper_inbox_owner_status ON fin_paper_inbox (owner_id, status, created_at DESC);
CREATE INDEX idx_fin_paper_inbox_expense ON fin_paper_inbox (expense_id) WHERE expense_id IS NOT NULL;

ALTER TABLE fin_paper_inbox ENABLE ROW LEVEL SECURITY;

CREATE POLICY fin_paper_inbox_owner ON fin_paper_inbox
  USING      (owner_id = NULLIF(current_setting('app.current_owner_id', true), '')::uuid)
  WITH CHECK (owner_id = NULLIF(current_setting('app.current_owner_id', true), '')::uuid);

GRANT SELECT, INSERT, UPDATE, DELETE ON fin_paper_inbox TO jag_app;
