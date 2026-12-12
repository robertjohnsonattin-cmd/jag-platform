-- Migration 068 (jag_properties): leasing hand-offs — docs/leasing-flow-audit-2026-12.md, Phase 1.
--
-- The trail from a prospect to a lease broke at two points:
--   * a lease didn't record the application it came from, and
--   * an enquiry never recorded the tenant it became (and never reached CONVERTED).
-- Enquiries also never closed, so 25 of 33 open leads were weeks or months stale.
--
-- STD-13, expand only: nullable columns on three tables, two indexes, one backfill.
-- Nothing is renamed or dropped; old code ignores the new columns.

ALTER TABLE prop_lease_agreements
  ADD COLUMN IF NOT EXISTS application_id UUID REFERENCES prop_applications(id) ON DELETE SET NULL;
CREATE INDEX IF NOT EXISTS idx_prop_lease_agreements_application ON prop_lease_agreements(application_id);

ALTER TABLE prop_enquiries
  ADD COLUMN IF NOT EXISTS tenant_id     UUID REFERENCES prop_property_tenants(id) ON DELETE SET NULL,
  ADD COLUMN IF NOT EXISTS closed_reason VARCHAR(40),   -- e.g. NO_RESPONSE_30D; NULL while open
  ADD COLUMN IF NOT EXISTS closed_at     TIMESTAMPTZ;
CREATE INDEX IF NOT EXISTS idx_prop_enquiries_tenant ON prop_enquiries(tenant_id);

-- Schema drift found 2026-12-11: production has prop_property_tenants.last_modified_at
-- (timestamptz, default now()) and the tenant-from-application code writes it, but no
-- migration ever created it, so a database built from these files couldn't create a
-- tenant from an application. IF NOT EXISTS: a no-op on production.
ALTER TABLE prop_property_tenants
  ADD COLUMN IF NOT EXISTS last_modified_at TIMESTAMPTZ DEFAULT now();

-- Backfill: an enquiry whose application already produced a tenant is CONVERTED and points at it.
UPDATE prop_enquiries e
   SET tenant_id = a.tenant_id,
       stage     = CASE WHEN e.stage IN ('MERGED','CONVERTED') THEN e.stage ELSE 'CONVERTED' END
  FROM prop_applications a
 WHERE a.enquiry_id = e.id AND a.tenant_id IS NOT NULL AND e.tenant_id IS NULL;
