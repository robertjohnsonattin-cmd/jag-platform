// One status per unit (API: jag-api/src/lib/unit-status.ts, leasing audit §4.3).
//
//   VACANT ─list─▶ LISTED ─draft lease─▶ RESERVED ─signed─▶ LET ─moves in─▶ OCCUPIED ─notice─▶ NOTICE ─leaves─▶ VACANT
//
// The API works it out from the unit's leases and its listing switch. Read
// unit_status for what a unit is; listing_status is only the "advertise this
// unit" switch, and is_rented only occupancy. Labels and colours live here so
// every screen shows a unit the same way.

import { useTranslation } from 'react-i18next'
import { fmtDate } from './entities'

export const UNIT_STATUSES = ['VACANT', 'LISTED', 'RESERVED', 'LET', 'OCCUPIED', 'NOTICE'] as const
export type UnitStatus = (typeof UNIT_STATUSES)[number]

const LABELS: Record<string, string> = {
  VACANT: 'Vacant', LISTED: 'Listed', RESERVED: 'Reserved', LET: 'Let', OCCUPIED: 'Occupied', NOTICE: 'On notice',
}

const CLASSES: Record<string, string> = {
  VACANT: 'border-slate-600 text-slate-400',
  LISTED: 'border-emerald-700 text-emerald-400',
  RESERVED: 'border-violet-700 text-violet-300',
  LET: 'border-blue-700 text-blue-300',
  OCCUPIED: 'border-green-700 text-green-400',
  NOTICE: 'border-amber-700 text-amber-300',
}

/** The fields of a unit row these helpers read. */
export interface UnitStatusFields {
  unit_status?: string | null
  next_tenant?: string | null
  available_from?: string | null
  advertised?: boolean | null
  has_lease?: boolean | null
  lease_start_date?: string | null
}

/** Badge border/text classes for a status. */
export const unitStatusClass = (s?: string | null): string => CLASSES[String(s)] ?? CLASSES.VACANT

/** A tenant lives there (or is on notice). */
export const isOccupied = (s?: string | null): boolean => s === 'OCCUPIED' || s === 'NOTICE'

/** Returns a function that gives a status's translated label. */
export function useUnitStatusLabel(): (s?: string | null) => string {
  const { t } = useTranslation()
  return (s?: string | null) => {
    const key = String(s ?? 'VACANT')
    return t(`unitStatus.${key}`, LABELS[key] ?? key)
  }
}

/** Returns a function giving the short line under a unit's badge, or null when there's nothing to add. */
export function useUnitStatusDetail(): (u: UnitStatusFields) => string | null {
  const { t } = useTranslation()
  return (u: UnitStatusFields) => {
    switch (u.unit_status) {
      case 'NOTICE': {
        if (u.next_tenant === 'SIGNED') return t('unitStatus.detail.nextSigned', 'next tenant signed')
        if (u.next_tenant === 'DRAFT') return t('unitStatus.detail.nextDraft', 'next lease being drafted')
        const from = u.available_from
          ? t('unitStatus.detail.freeFrom', 'free from {{d}}', { d: fmtDate(u.available_from) })
          : t('unitStatus.detail.freeNow', 'tenant due out')
        return u.advertised ? `${from} · ${t('unitStatus.detail.advertised', 'advertised')}` : from
      }
      case 'LET':
        return u.lease_start_date
          ? t('unitStatus.detail.movesIn', 'lease starts {{d}}', { d: fmtDate(u.lease_start_date) })
          : null
      case 'RESERVED':
        return t('unitStatus.detail.draft', 'draft lease')
      case 'OCCUPIED':
        return u.has_lease === false ? t('unitStatus.detail.noLease', 'no lease on file') : null
      default:
        return null
    }
  }
}

/** Returns a function giving why a unit can't be listed (mirrors the API's 409), or null when it can. */
export function useNotListableReason(): (u: UnitStatusFields & { available?: boolean | null }) => string | null {
  const { t } = useTranslation()
  return (u) => {
    if (u.available !== false) return null
    switch (u.unit_status) {
      case 'RESERVED':
        return t('unitStatus.why.reserved', 'A draft lease is being prepared for this unit. Delete the draft to list it again.')
      case 'LET':
        return t('unitStatus.why.let', 'This unit is let: a signed lease is waiting to start. List it again once that tenant gives notice.')
      case 'NOTICE':
        return t('unitStatus.why.nextTenant', 'The next tenant is already lined up for this unit.')
      default:
        return u.has_lease === false
          ? t('unitStatus.why.markedOccupied', 'This unit is marked occupied, with no lease on file. Mark it vacant first.')
          : t('unitStatus.why.occupied', 'This unit is occupied. List it once the tenant gives notice, or after the lease ends.')
    }
  }
}
