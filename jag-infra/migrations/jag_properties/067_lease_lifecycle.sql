-- Migration 067 (jag_properties): lease lifecycle stages — leasing audit §4.1.
--
-- A lease used to be created ACTIVE, so it counted as occupied before anyone
-- signed. Nothing ever set TERMINATED, and only a renewal set EXPIRED. The stages
-- are now:
--
--   DRAFT ─sign─▶ SIGNED ─move-in paid + start date─▶ ACTIVE ─notice─▶ NOTICE ─end─▶ EXPIRED | TERMINATED
--                                                       └─ past the expiry date, no notice ─▶ HOLDING_OVER
--
-- Signed = a completed Documenso e-signature OR an uploaded wet-signed scan
-- (Robert, 2026-11-25). The rent months are created when the move-in payment
-- (deposit + first month's rent) is recorded on a signed lease, as calendar
-- months from the lease's start month (Robert, 2026-11-25). HOLDING_OVER is the
-- lease's own HOLDING OVER clause: a tenant at will, all covenants still binding,
-- billed month to month until the tenancy is ended.
--
-- STD-13, expand only: the status CHECK is widened (PENDING stays allowed but is
-- no longer written) and columns are added. Nothing is renamed or dropped.
-- The CHECK name is PostgreSQL's auto-generated column CHECK name.

ALTER TABLE prop_lease_agreements DROP CONSTRAINT IF EXISTS prop_lease_agreements_status_check;
ALTER TABLE prop_lease_agreements ADD CONSTRAINT prop_lease_agreements_status_check
  CHECK (status IN ('DRAFT','SIGNED','ACTIVE','NOTICE','HOLDING_OVER','EXPIRED','TERMINATED','PENDING'));

-- New leases start as drafts. Both INSERTs in the code name the status; this is the safety net.
ALTER TABLE prop_lease_agreements ALTER COLUMN status SET DEFAULT 'DRAFT';

ALTER TABLE prop_lease_agreements
  ADD COLUMN IF NOT EXISTS move_in_paid_at    TIMESTAMPTZ,   -- deposit + first month recorded; rent months created
  ADD COLUMN IF NOT EXISTS notice_received_on DATE,          -- the day the tenant gave notice
  ADD COLUMN IF NOT EXISTS vacate_date        DATE,          -- the tenant's last day, per that notice
  ADD COLUMN IF NOT EXISTS renews_lease_id    UUID REFERENCES prop_lease_agreements(id) ON DELETE SET NULL;

-- ── Backfill ────────────────────────────────────────────────────────────────
-- On 2026-11-25 production had a single lease: ACTIVE, e-signed, started,
-- billing, deposit on file. It stays ACTIVE. The rules below are written for any
-- database, conservatively: a lease that is already billing is a real tenancy
-- whatever its signature record says (a paper lease that was never uploaded).

-- 1. A lease that is already billing has had its move-in payment.
UPDATE prop_lease_agreements la
   SET move_in_paid_at = COALESCE(
         (SELECT MIN(rs.paid_date) FROM prop_rent_schedule rs WHERE rs.lease_id = la.id AND rs.paid_date IS NOT NULL),
         la.start_date)::timestamptz
 WHERE la.move_in_paid_at IS NULL
   AND EXISTS (SELECT 1 FROM prop_rent_schedule rs WHERE rs.lease_id = la.id);

-- 2. Never-used legacy PENDING, and ACTIVE leases that are unsigned and not billing, are drafts.
UPDATE prop_lease_agreements SET status = 'DRAFT' WHERE status = 'PENDING';
UPDATE prop_lease_agreements la SET status = 'DRAFT'
 WHERE la.status = 'ACTIVE' AND la.signature_status <> 'SIGNED' AND la.move_in_paid_at IS NULL;

-- 3. ACTIVE but not started yet: signed and waiting for the start date.
UPDATE prop_lease_agreements SET status = 'SIGNED'
 WHERE status = 'ACTIVE' AND start_date > CURRENT_DATE;

-- 4. ACTIVE past its expiry date with nothing ending it: holding over.
UPDATE prop_lease_agreements SET status = 'HOLDING_OVER'
 WHERE status = 'ACTIVE' AND end_date IS NOT NULL AND end_date < CURRENT_DATE;

-- 5. Occupancy follows the stages (ACTIVE, NOTICE, HOLDING_OVER occupy). Only
--    units/properties that have a lease are recomputed, so a flag set by hand on
--    a unit with no lease record is left alone.
UPDATE prop_units u
   SET is_rented = EXISTS (SELECT 1 FROM prop_lease_agreements la
                            WHERE la.unit_id = u.id AND la.status IN ('ACTIVE','NOTICE','HOLDING_OVER'))
 WHERE EXISTS (SELECT 1 FROM prop_lease_agreements la WHERE la.unit_id = u.id);
UPDATE prop_properties p
   SET is_rented = EXISTS (SELECT 1 FROM prop_lease_agreements la
                            WHERE la.property_id = p.id AND la.status IN ('ACTIVE','NOTICE','HOLDING_OVER'))
 WHERE EXISTS (SELECT 1 FROM prop_lease_agreements la WHERE la.property_id = p.id);
