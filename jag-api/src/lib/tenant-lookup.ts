// Who is this tenant, and how do we reach them? — the lookups that kept going
// wrong because they assumed contact details live on the lease.
//
// prop_lease_agreements has NO tenant_phone / tenant_name / rent_amount_ttd
// columns. Phone and name live on prop_property_tenants (joined on tenant_id);
// rent is la.monthly_rent. PostgreSQL rejects an unknown column at parse time,
// so the old queries failed on every call — after the deposit / reconcile /
// handover write had already committed — and the screen showed an error for a
// save that had succeeded. Keeping the lookups here, with real columns, lets the
// integration tests run them against a schema built from every migration
// (__tests__/leasing-fixes.test.ts), which is what would have caught that.

import type { PoolClient } from 'pg';
import { OCCUPYING_SQL } from './lease-stages';

/** Tenant display name — company name for a company tenant, else "first last". */
export const TENANT_NAME_SQL =
  `CASE WHEN pt.is_company AND pt.company_name IS NOT NULL THEN pt.company_name
        ELSE TRIM(CONCAT(pt.first_name, ' ', COALESCE(pt.last_name, ''))) END`;

export interface Contact {
  tenant_phone: string | null;
  tenant_name: string | null;
}

/** Phone + name of one tenant record. */
export async function tenantContact(client: PoolClient, tenantId: string): Promise<Contact | null> {
  const { rows: [r] } = await client.query<Contact>(
    `SELECT pt.phone AS tenant_phone, ${TENANT_NAME_SQL} AS tenant_name
       FROM prop_property_tenants pt WHERE pt.id = $1`,
    [tenantId],
  );
  return r ?? null;
}

/**
 * Who a deposit receipt / deposit reconciliation goes to. Order: the tenant the
 * deposit is linked to, then the application it was taken against (name/phone
 * are on file the moment it's APPROVED — no tenant or lease needed yet), then
 * the tenant on the unit's lease (ACTIVE first, else the most recent one, so a
 * reconciliation after move-out still reaches the outgoing tenant).
 */
export async function depositRecipient(
  client: PoolClient,
  d: { tenant_id?: string | null; application_id?: string | null; unit_id: string },
): Promise<Contact | null> {
  if (d.tenant_id) {
    const c = await tenantContact(client, d.tenant_id);
    if (c?.tenant_phone) return c;
  }
  if (d.application_id) {
    const { rows: [app] } = await client.query<Contact>(
      `SELECT phone AS tenant_phone, full_name AS tenant_name FROM prop_applications WHERE id = $1`,
      [d.application_id],
    );
    if (app?.tenant_phone) return app;
  }
  const { rows: [la] } = await client.query<Contact>(
    `SELECT pt.phone AS tenant_phone, ${TENANT_NAME_SQL} AS tenant_name
       FROM prop_lease_agreements la
       JOIN prop_property_tenants pt ON pt.id = la.tenant_id
      WHERE la.unit_id = $1
      ORDER BY (la.status IN ${OCCUPYING_SQL}) DESC, (la.status = 'SIGNED') DESC, la.start_date DESC
      LIMIT 1`,
    [d.unit_id],
  );
  return la ?? null;
}

export interface ChecklistLease extends Contact {
  lease_id: string;
  monthly_rent: string;
  unit_number: string | null;
  property_name: string | null;
}

/**
 * The lease + tenant a handover checklist belongs to (for the ENTRY welcome
 * pack). The checklist's own lease_id wins. Without one — the ENTRY checklist
 * is normally drafted before the lease exists, and creating the lease only
 * backfills tenant_id onto it — use that tenant's lease on the unit, else any
 * lease on the unit; ACTIVE first, then the most recent.
 */
export async function checklistLease(
  client: PoolClient,
  h: { lease_id?: string | null; tenant_id?: string | null; unit_id: string },
): Promise<ChecklistLease | null> {
  const { rows: [r] } = await client.query<ChecklistLease>(
    `SELECT la.id AS lease_id, la.monthly_rent, pt.phone AS tenant_phone, ${TENANT_NAME_SQL} AS tenant_name,
            u.unit_number, p.name AS property_name
       FROM prop_lease_agreements la
       JOIN prop_property_tenants pt ON pt.id = la.tenant_id
       LEFT JOIN prop_units u ON u.id = la.unit_id
       LEFT JOIN prop_properties p ON p.id = la.property_id
      WHERE CASE WHEN $1::uuid IS NOT NULL THEN la.id = $1::uuid
                 ELSE la.unit_id = $3::uuid AND ($2::uuid IS NULL OR la.tenant_id = $2::uuid) END
      ORDER BY (la.status IN ${OCCUPYING_SQL}) DESC, (la.status = 'SIGNED') DESC, la.start_date DESC
      LIMIT 1`,
    [h.lease_id ?? null, h.tenant_id ?? null, h.unit_id],
  );
  return r ?? null;
}

export interface TenantMatch {
  tenant_id: string;
  tenant_name: string;
  first_name: string | null;
  lease_id: string;
  lease_status: string;
  unit_id: string | null;
  property_id: string;
  unit_number: string | null;
}

/**
 * The tenant an inbound WhatsApp number belongs to, if any — matched on the
 * last 7 digits (phoneKey) of phone, phone2 and whatsapp_alt, because tenants
 * are typed by hand ('+1-868-…', '868-…') while Meta sends bare E.164 digits
 * ('1868…'). An exact `pt.phone = $1` (the old query) missed most tenants, who
 * were then treated as prospects. Only tenants with a lease count; ACTIVE lease
 * first, then the most recent. Several tenant rows can share a number (test
 * records do), so an exact full-digit match on the main phone wins ties.
 */
export async function findTenantByPhone(client: PoolClient, from: string): Promise<TenantMatch | null> {
  const digits = from.replace(/\D/g, '');
  if (digits.length < 7) return null;
  const key = digits.slice(-7);
  const { rows: [r] } = await client.query<TenantMatch>(
    `SELECT pt.id AS tenant_id, ${TENANT_NAME_SQL} AS tenant_name, pt.first_name,
            la.id AS lease_id, la.status AS lease_status, la.unit_id, la.property_id, u.unit_number
       FROM prop_property_tenants pt
       JOIN prop_lease_agreements la ON la.tenant_id = pt.id
       LEFT JOIN prop_units u ON u.id = la.unit_id
      WHERE $1 IN (right(regexp_replace(COALESCE(pt.phone, ''),        '\\D', '', 'g'), 7),
                   right(regexp_replace(COALESCE(pt.phone2, ''),       '\\D', '', 'g'), 7),
                   right(regexp_replace(COALESCE(pt.whatsapp_alt, ''), '\\D', '', 'g'), 7))
      ORDER BY (la.status IN ${OCCUPYING_SQL}) DESC, (la.status = 'SIGNED') DESC,
               (regexp_replace(COALESCE(pt.phone, ''), '\\D', '', 'g') = $2) DESC,
               la.start_date DESC
      LIMIT 1`,
    [key, digits],
  );
  return r ?? null;
}
