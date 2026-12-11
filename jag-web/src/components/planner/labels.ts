import type { TFunction } from 'i18next'
import type { Category, DueStateName, Frequency, LifeArea } from '../../api/planner'
import { ENTITY_NAMES } from '../../lib/entities'

// Labels for the Planner's fixed choice sets. Stable enum keys, translated labels (docs/i18n.md).

export const lifeAreaLabel = (tr: TFunction, a: LifeArea): string => ({
  BUSINESS:   tr('planner.area.BUSINESS', 'Business'),
  FINANCE:    tr('planner.area.FINANCE', 'Finance'),
  HEALTH:     tr('planner.area.HEALTH', 'Health'),
  FAMILY:     tr('planner.area.FAMILY', 'Family'),
  GROWTH:     tr('planner.area.GROWTH', 'Personal growth'),
  HOBBIES:    tr('planner.area.HOBBIES', 'Hobbies'),
  HOME_ADMIN: tr('planner.area.HOME_ADMIN', 'Home & admin'),
}[a])

export const categoryLabel = (tr: TFunction, c: Category): string => ({
  STATEMENT:  tr('planner.cat.STATEMENT', 'Statement'),
  TAX_FILING: tr('planner.cat.TAX_FILING', 'Tax filing'),
  BILL:       tr('planner.cat.BILL', 'Bill'),
  RENEWAL:    tr('planner.cat.RENEWAL', 'Renewal'),
  OTHER:      tr('planner.cat.OTHER', 'Other'),
}[c])

export const frequencyLabel = (tr: TFunction, f: Frequency): string => ({
  ONCE:      tr('planner.freq.ONCE', 'Once'),
  MONTHLY:   tr('planner.freq.MONTHLY', 'Monthly'),
  QUARTERLY: tr('planner.freq.QUARTERLY', 'Every 3 months'),
  YEARLY:    tr('planner.freq.YEARLY', 'Yearly'),
}[f])

export const stateStyle: Record<DueStateName, string> = {
  OVERDUE:   'bg-red-500/15 text-red-300 border-red-500/40',
  DUE_TODAY: 'bg-amber-500/15 text-amber-200 border-amber-500/40',
  UPCOMING:  'bg-slate-700/40 text-slate-300 border-slate-600',
  DONE:      'bg-emerald-500/15 text-emerald-300 border-emerald-500/40',
  SKIPPED:   'bg-slate-800 text-slate-500 border-slate-700',
}

export const stateLabel = (tr: TFunction, s: DueStateName): string => ({
  OVERDUE:   tr('planner.state.OVERDUE', 'Overdue'),
  DUE_TODAY: tr('planner.state.DUE_TODAY', 'Due today'),
  UPCOMING:  tr('planner.state.UPCOMING', 'Upcoming'),
  DONE:      tr('planner.state.DONE', 'Done'),
  SKIPPED:   tr('planner.state.SKIPPED', 'Skipped'),
}[s])

/** Short party name for a chip ("Robert", "Isabella", "JAG Properties"). */
export function partyShort(id: string | null): string | null {
  if (!id) return null
  const n = ENTITY_NAMES[id]
  if (!n) return null
  return n.replace('Personal — ', '').replace(/ Johnson-Attin$/, '')
}

/** Parties offered in the pickers: people first, then businesses. */
export const PARTY_OPTIONS: { id: string; name: string }[] = Object.entries(ENTITY_NAMES)
  .filter(([id]) => id !== '00000000-0000-0000-0000-000000000000')
  .map(([id]) => ({ id, name: partyShort(id) ?? id }))
  .sort((a, b) => Number(b.id >= '00000000-0000-0000-0001-000000000008') - Number(a.id >= '00000000-0000-0000-0001-000000000008'))
