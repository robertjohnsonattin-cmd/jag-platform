// Lease lifecycle stages (API: jag-api/src/lib/lease-stages.ts, migration 067).
//
//   DRAFT ─sign─▶ SIGNED ─move-in paid + start date─▶ ACTIVE ─notice─▶ NOTICE ─end─▶ EXPIRED | TERMINATED
//                                                       └─ past expiry, no notice ─▶ HOLDING_OVER
//
// Labels and colours live here so every screen shows a stage the same way.
// Never test `status === 'ACTIVE'` for "the tenant lives there": a tenant on
// NOTICE or HOLDING_OVER still does. Use isOccupying().

import { useTranslation } from 'react-i18next'

export const OCCUPYING = ['ACTIVE', 'NOTICE', 'HOLDING_OVER']
export const isOccupying = (s?: string | null): boolean => OCCUPYING.includes(String(s))
export const isDraft = (s?: string | null): boolean => s === 'DRAFT' || s === 'PENDING'
export const isEnded = (s?: string | null): boolean => s === 'EXPIRED' || s === 'TERMINATED'

const LABELS: Record<string, string> = {
  DRAFT: 'Draft', PENDING: 'Draft', SIGNED: 'Signed', ACTIVE: 'Active', NOTICE: 'On notice',
  HOLDING_OVER: 'Holding over', EXPIRED: 'Expired', TERMINATED: 'Terminated',
}

const CLASSES: Record<string, string> = {
  DRAFT: 'border-slate-500 text-slate-300',
  PENDING: 'border-slate-500 text-slate-300',
  SIGNED: 'border-blue-700 text-blue-300',
  ACTIVE: 'border-green-700 text-green-400',
  NOTICE: 'border-amber-700 text-amber-300',
  HOLDING_OVER: 'border-orange-700 text-orange-300',
  EXPIRED: 'border-slate-600 text-slate-500',
  TERMINATED: 'border-slate-600 text-slate-500',
}

/** Badge border/text classes for a stage. */
export const leaseStageClass = (s: string): string => CLASSES[s] ?? 'border-slate-600 text-slate-500'

/** Returns a function that gives a stage's translated label. */
export function useLeaseStageLabel(): (s: string) => string {
  const { t } = useTranslation()
  return (s: string) => t(`leaseStage.${s}`, LABELS[s] ?? s)
}
