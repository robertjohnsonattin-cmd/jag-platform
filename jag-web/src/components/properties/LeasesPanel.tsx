import { useState, Fragment } from 'react'
import { useQuery } from '@tanstack/react-query'
import { useTranslation } from 'react-i18next'
import { useSearchParams } from 'react-router-dom'
import { LeaseStageActions, LeaseNextStep } from './LeaseStageActions'
import { useRefreshLeaseViews } from '../../lib/leaseRefresh'
import { AddLeaseModal } from './PropertiesPanel'
import { propertiesApi } from '../../api/properties'
import type { Lease } from '../../types/properties'
import { isOccupying, leaseStageClass, useLeaseStageLabel } from '../../lib/leaseStages'

// Flat cross-property lease list. Consumes GET /properties/leases, which was
// dead until Phase 1a moved it out from behind `GET /:id` — every other lease
// route is nested under /:propertyId/leases, so there was no way to see the
// portfolio's leases in one place. Since the leasing hand-offs work (2026-12)
// it is also where leases are worked: click a row for its stage buttons
// (LeaseStageActions, shared with the property screen), "+ New lease", and
// ?tab=leases&focus=<lease id> opens one (from Set up lease, Renewals, Handover).

const SIGNATURE_STYLES: Record<string, string> = {
  SIGNED:            'bg-green-900/40 text-green-300 border-green-700',
  PARTIALLY_SIGNED:  'bg-amber-900/40 text-amber-300 border-amber-700',
  SENT:              'bg-blue-900/40 text-blue-300 border-blue-700',
  DECLINED:          'bg-red-900/40 text-red-300 border-red-700',
  EXPIRED:           'bg-red-900/40 text-red-300 border-red-700',
  UNSIGNED:          'bg-slate-700 text-slate-400 border-slate-600',
}

// PG DATE values arrive as 'YYYY-MM-DD' (or a full ISO timestamp). Parsing them
// through `new Date(iso)` renders a day early in Trinidad — build the local date
// explicitly. Do not reuse this for real timestamps.
const fmtDate = (s: string | null) =>
  s ? new Date(`${s.slice(0, 10)}T00:00:00`).toLocaleDateString('en-TT', { day: 'numeric', month: 'short', year: 'numeric' }) : '—'

const fmtTTD = (v: string | number | null | undefined, currency = 'TTD') =>
  v === null || v === undefined || v === ''
    ? '—'
    : `${currency === 'TTD' ? 'TT$' : `${currency} `}${parseFloat(String(v)).toLocaleString('en-TT', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`

const tenantName = (l: Lease) =>
  l.is_company
    ? (l.company_name ?? '—')
    : `${l.first_name ?? ''}${l.last_name ? ` ${l.last_name}` : ''}`.trim() || '—'

function daysUntil(dateStr: string): number {
  const today = new Date(); today.setHours(0, 0, 0, 0)
  return Math.ceil((new Date(`${dateStr.slice(0, 10)}T00:00:00`).getTime() - today.getTime()) / 86_400_000)
}

export default function LeasesPanel({ focusId }: { focusId?: string | null } = {}) {
  const { t } = useTranslation()
  const stageLabel = useLeaseStageLabel()
  const refresh = useRefreshLeaseViews()
  const [, setSearchParams] = useSearchParams()
  const [propertyId, setPropertyId] = useState('')
  const [status, setStatus] = useState('')
  const [open, setOpen] = useState<string | null>(focusId ?? null)
  const [newLease, setNewLease] = useState(false)
  const [newLeaseProperty, setNewLeaseProperty] = useState('')
  // A new ?focus= (Set up lease, Renewals, Handover) opens that lease. Adjusted
  // during render, React's pattern for state that follows a prop.
  const [seenFocus, setSeenFocus] = useState(focusId)
  if (focusId !== seenFocus) {
    setSeenFocus(focusId)
    if (focusId) setOpen(focusId)
  }

  const { data: properties = [] } = useQuery({
    queryKey: ['properties', 'list'],
    queryFn: () => propertiesApi.getProperties({ limit: 200 }),
  })

  const { data: leases = [], isLoading, isError, error } = useQuery({
    queryKey: ['properties', 'leases-flat', propertyId, status],
    queryFn: () => propertiesApi.listLeases({
      ...(propertyId ? { property_id: propertyId } : {}),
      ...(status ? { status } : {}),
    }),
  })

  // Living there now: ACTIVE, NOTICE or HOLDING_OVER (lib/leaseStages.ts).
  const active = leases.filter(l => isOccupying(l.status)).length
  const expiringSoon = leases.filter(
    l => l.status === 'ACTIVE' && l.end_date && daysUntil(l.end_date) >= 0 && daysUntil(l.end_date) <= 60,
  ).length

  return (
    <div className="space-y-4">
      <div className="flex items-center gap-3 flex-wrap">
        <select
          className="bg-slate-700 border border-slate-600 rounded px-2 py-1.5 text-sm text-slate-100"
          value={propertyId}
          onChange={e => setPropertyId(e.target.value)}
        >
          <option value="">{t('tenancy.leases.allProperties', 'All properties')}</option>
          {properties.map(p => <option key={p.id} value={p.id}>{p.name}</option>)}
        </select>

        <select
          className="bg-slate-700 border border-slate-600 rounded px-2 py-1.5 text-sm text-slate-100"
          value={status}
          onChange={e => setStatus(e.target.value)}
        >
          <option value="">{t('tenancy.leases.allStatuses', 'All statuses')}</option>
          {['DRAFT', 'SIGNED', 'ACTIVE', 'NOTICE', 'HOLDING_OVER', 'EXPIRED', 'TERMINATED'].map(s => (
            <option key={s} value={s}>{stageLabel(s)}</option>
          ))}
        </select>

        <button onClick={() => { setNewLeaseProperty(propertyId); setNewLease(true) }}
          className="px-3 py-1.5 text-sm bg-blue-700 hover:bg-blue-600 text-white rounded">
          {t('tenancy.leases.newLease', '+ New lease')}
        </button>

        <div className="ml-auto flex items-center gap-2 text-xs">
          <span className="px-2 py-1 rounded border bg-slate-700 text-slate-300 border-slate-600">
            {t('tenancy.leases.countTotal', { count: leases.length, defaultValue: '{{count}} leases' })}
          </span>
          <span className="px-2 py-1 rounded border bg-green-900/40 text-green-300 border-green-700">
            {t('tenancy.leases.countActive', '{{n}} active', { n: active })}
          </span>
          {expiringSoon > 0 && (
            <span className="px-2 py-1 rounded border bg-amber-900/40 text-amber-300 border-amber-700">
              {t('tenancy.leases.countExpiring', '{{n}} expiring within 60 days', { n: expiringSoon })}
            </span>
          )}
        </div>
      </div>

      <p className="text-xs text-slate-500">
        {t('tenancy.leases.actionHint', 'Click a lease for its next step: send for signature, record the move-in payment, notice or end. For an applicant, use Applications → Set up lease instead of + New lease.')}
      </p>

      {/* Loading, error and empty are three different things — never one message. */}
      {isLoading && <p className="text-sm text-slate-500">{t('common.loading', 'Loading…')}</p>}
      {isError && (
        <p className="text-sm text-red-400">
          {t('tenancy.leases.loadFailed', 'Could not load leases:')} {(error as Error).message}
        </p>
      )}
      {!isLoading && !isError && leases.length === 0 && (
        <p className="text-sm text-slate-500 py-8 text-center">
          {t('tenancy.leases.none', 'No leases match these filters.')}
        </p>
      )}

      {leases.length > 0 && (
        <div className="overflow-x-auto rounded-lg border border-slate-700">
          <table className="w-full text-sm">
            <thead>
              <tr className="bg-slate-700/50 text-slate-400 text-xs uppercase tracking-wide">
                <th className="text-left px-3 py-2">{t('tenancy.leases.tenant', 'Tenant')}</th>
                <th className="text-left px-3 py-2">{t('tenancy.leases.location', 'Unit / Property')}</th>
                <th className="text-left px-3 py-2">{t('tenancy.leases.term', 'Term')}</th>
                <th className="text-left px-3 py-2">{t('tenancy.leases.rent', 'Monthly rent')}</th>
                <th className="text-left px-3 py-2">{t('tenancy.leases.leaseStatus', 'Status')}</th>
                <th className="text-right px-3 py-2">{t('tenancy.leases.signature', 'Signature')}</th>
                <th className="px-2 py-2" />
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-700">
              {leases.map(l => {
                const sig = l.signature_status ?? 'UNSIGNED'
                const days = l.end_date ? daysUntil(l.end_date) : null
                const isOpen = open === l.id
                return (
                  <Fragment key={l.id}>
                  <tr onClick={() => setOpen(isOpen ? null : l.id)}
                    className={`cursor-pointer hover:bg-slate-700/20 ${isOpen ? 'bg-slate-700/30' : ''}`}>
                    <td className="px-3 py-2 text-slate-100">{tenantName(l)}</td>
                    <td className="px-3 py-2 text-xs text-slate-400">
                      {l.unit_number ? `Unit ${l.unit_number}` : '—'}{l.property_name ? ` · ${l.property_name}` : ''}
                    </td>
                    <td className="px-3 py-2 text-xs text-slate-400 whitespace-nowrap">
                      {fmtDate(l.start_date)} → {fmtDate(l.end_date)}
                      {l.status === 'ACTIVE' && days !== null && days >= 0 && days <= 60 && (
                        <span className="ml-1 text-amber-400">
                          {t('tenancy.leases.inDays', '(in {{n}}d)', { n: days })}
                        </span>
                      )}
                    </td>
                    <td className="px-3 py-2 text-xs text-slate-300 whitespace-nowrap">
                      {fmtTTD(l.monthly_rent, l.currency)}
                    </td>
                    <td className="px-3 py-2">
                      <span className={`text-xs px-1.5 py-0.5 rounded border ${leaseStageClass(l.status)}`}>
                        {stageLabel(l.status)}
                      </span>
                    </td>
                    <td className="px-3 py-2 text-right">
                      <span className={`text-xs px-1.5 py-0.5 rounded border ${SIGNATURE_STYLES[sig] ?? SIGNATURE_STYLES['UNSIGNED']}`}>
                        {t(`tenancy.leases.sig.${sig}`, sig)}
                      </span>
                    </td>
                    <td className="px-2 py-2 text-slate-500 text-xs">{isOpen ? '▾' : '▸'}</td>
                  </tr>
                  {isOpen && l.property_id && (
                    <tr className="bg-slate-800/60">
                      <td colSpan={7} className="px-3 py-3">
                        <div className="flex flex-wrap items-center gap-2">
                          <LeaseStageActions lease={l} propertyId={l.property_id} />
                        </div>
                        <p className="text-xs text-slate-500 mt-2"><LeaseNextStep lease={l} /></p>
                        <div className="flex flex-wrap gap-3 mt-2 text-xs">
                          {l.application_id && (
                            <button onClick={() => setSearchParams({ tab: 'applications', focus: String(l.application_id) }, { replace: true })}
                              className="text-blue-400 hover:text-blue-300">{t('tenancy.leases.openApplication', 'Open application')}</button>
                          )}
                          {(l.status === 'SIGNED' || l.status === 'NOTICE') && (
                            <button onClick={() => setSearchParams({ tab: 'handover' }, { replace: true })}
                              className="text-blue-400 hover:text-blue-300">
                              {l.status === 'SIGNED' ? t('tenancy.leases.openMoveIn', 'Move-in checklist') : t('tenancy.leases.openMoveOut', 'Move-out checklist')}
                            </button>
                          )}
                          {l.phone && <span className="text-slate-500">{l.phone}</span>}
                        </div>
                      </td>
                    </tr>
                  )}
                  </Fragment>
                )
              })}
            </tbody>
          </table>
        </div>
      )}

      {/* + New lease: pick the property first when the filter doesn't say which. */}
      {newLease && !newLeaseProperty && (
        <div className="fixed inset-0 bg-black/60 flex items-center justify-center z-50 p-4">
          <div className="bg-slate-800 border border-slate-700 rounded-xl w-full max-w-sm p-6 shadow-2xl">
            <h3 className="text-base font-semibold text-white mb-3">{t('tenancy.leases.pickProperty', 'Which property?')}</h3>
            <select className="w-full bg-slate-700 border border-slate-600 rounded px-3 py-1.5 text-sm text-slate-100"
              value="" onChange={e => setNewLeaseProperty(e.target.value)}>
              <option value="">{t('common.select', 'Select…')}</option>
              {properties.map(p => <option key={p.id} value={p.id}>{p.name}</option>)}
            </select>
            <div className="flex justify-end mt-4">
              <button onClick={() => setNewLease(false)} className="px-4 py-2 text-sm text-slate-400 hover:text-white">{t('common.cancel')}</button>
            </div>
          </div>
        </div>
      )}
      {newLease && newLeaseProperty && (
        <AddLeaseModal propertyId={newLeaseProperty}
          onClose={() => { setNewLease(false); setNewLeaseProperty('') }}
          onCreated={refresh} />
      )}
    </div>
  )
}
