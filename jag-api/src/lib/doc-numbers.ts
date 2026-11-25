// Sequential, never-repeating document numbers: PREFIX-YYYY-NNNN…
//   RNT-2026-000025  rent receipt       (prop_rent_schedule.receipt_number)
//   DEP-2026-000003  deposit receipt    (prop_deposits.receipt_number)
//   MNT-2026-0012    maintenance ticket (prop_maintenance_tickets.ticket_ref)
//
// Replaces COUNT(*)-based numbering. For rent receipts that scheme repeated
// numbers outright: it used the count of ALL rent periods (paid or not, every
// year) with no +1, so every payment recorded between two schedule
// generations got the same receipt number. Deposits and tickets used
// COUNT(*)+1, which races (two writers read the same count) and goes
// backwards if a row is ever deleted.
//
// The next number is MAX(existing numbers for this prefix + year) + 1, taken
// under a transaction-scoped advisory lock so concurrent writers queue instead
// of colliding. Continuing from MAX means a number already issued — including
// any duplicate the old scheme produced and a tenant may be holding — is never
// handed out again. Old numbers share the same PREFIX-YYYY-digits shape, so
// they are included in the MAX; anything else (MNT-LEGACY-0001) is ignored.
//
// MUST be called with the same client/transaction as the write that stores the
// number — the advisory lock is released at COMMIT, so calling it in its own
// transaction would let a second writer read the same MAX before the first
// insert lands. Reads go through RLS like everything else (jag_properties is
// single-owner, so the sequence is effectively global).

import type { PoolClient } from 'pg';

const DOC_TYPES = {
  RENT_RECEIPT:    { prefix: 'RNT', width: 6, sql: `SELECT receipt_number AS n FROM prop_rent_schedule WHERE receipt_number LIKE $1` },
  DEPOSIT_RECEIPT: { prefix: 'DEP', width: 6, sql: `SELECT receipt_number AS n FROM prop_deposits WHERE receipt_number LIKE $1` },
  TICKET_REF:      { prefix: 'MNT', width: 4, sql: `SELECT ticket_ref AS n FROM prop_maintenance_tickets WHERE ticket_ref LIKE $1` },
} as const;

export type DocNumberType = keyof typeof DOC_TYPES;

/** Calendar year in Trinidad (UTC-4) — the VM clock is UTC, so on 31 Dec after 20:00 TT the UTC year is already the next one. */
export function ttYear(now: Date = new Date()): number {
  return Number(new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Port_of_Spain', year: 'numeric' }).format(now));
}

export async function nextDocNumber(client: PoolClient, type: DocNumberType, now: Date = new Date()): Promise<string> {
  const { prefix, width, sql } = DOC_TYPES[type];
  const stem = `${prefix}-${ttYear(now)}-`;
  await client.query('SELECT pg_advisory_xact_lock(hashtext($1))', [`jag-doc-number:${stem}`]);
  // substring(... FROM pattern) returns the first capture group, or NULL when
  // the value doesn't have the PREFIX-YYYY-digits shape.
  const { rows: [r] } = await client.query<{ max: string | null }>(
    `SELECT MAX(substring(x.n FROM $2)::bigint) AS max FROM (${sql}) x`,
    [`${stem}%`, `^${stem}([0-9]+)$`],
  );
  const next = Number(r?.max ?? 0) + 1;
  return `${stem}${String(next).padStart(width, '0')}`;
}
