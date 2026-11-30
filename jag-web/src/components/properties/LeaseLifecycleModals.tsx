// Lease lifecycle dialogs (lease-lifecycle.ts, migration 067):
//
//   MoveInModal  → GET/POST /properties/:propertyId/leases/:leaseId/move-in
//                  On a SIGNED lease: the deposit still owed and the first
//                  month's rent, recorded together. This is what creates the
//                  rent months (Robert, 2026-11-25); the lease turns Active on
//                  its start date.
//   NoticeModal  → POST …/notice. The tenant has given notice: rent after the
//                  vacate date is cancelled and the EXIT checklist is drafted.
//                  The move-out itself is recorded with End lease on the day.

import { useState } from 'react'
import { useMutation, useQuery } from '@tanstack/react-query'
import { useTranslation } from 'react-i18next'
import { propertiesApi } from '../../api/properties'
import { localISODate } from '../../lib/prefs'
import { fmtTTD, fmtDate } from '../../lib/entities'
import type { Lease, MoveInInput, MoveInState } from '../../types/properties'

const cls = 'w-full bg-slate-700 border border-slate-600 rounded px-3 py-1.5 text-sm text-slate-100 focus:outline-none focus:ring-1 focus:ring-blue-500 disabled:opacity-50'
const METHODS = ['BANK_TRANSFER', 'CASH', 'CHEQUE'] as const
type Method = (typeof METHODS)[number]

const tenantOf = (l: Lease) => (l.is_company ? (l.company_name ?? '—') : `${l.first_name} ${l.last_name ?? ''}`.trim())
const monthLabel = (iso: string) => new Date(`${iso.slice(0, 10)}T12:00`).toLocaleDateString('en-TT', { month: 'long', year: 'numeric' })

/** fetch's "Failed to fetch" means no answer came back; the request may or may not have been saved. */
function errorText(e: unknown, networkMsg: string, fallback: string): string {
  if (e instanceof TypeError) return networkMsg
  return e instanceof Error ? e.message : fallback
}

// ─── Record move-in payment ───────────────────────────────────────────────────

export function MoveInModal({ propertyId, lease, onClose, onDone }: {
  propertyId: string
  lease: Lease
  onClose: () => void
  onDone: () => void
}) {
  const { t } = useTranslation()
  const { data: st, isLoading, error } = useQuery({
    queryKey: ['lease-move-in', lease.id],
    queryFn: () => propertiesApi.getMoveIn(propertyId, lease.id),
  })

  return (
    <div className="fixed inset-0 bg-black/60 flex items-center justify-center z-50">
      <div className="bg-slate-800 border border-slate-700 rounded-xl w-full max-w-md p-6 shadow-2xl max-h-[90vh] overflow-y-auto">
        <h2 className="text-lg font-semibold mb-1 text-white">{t('leaseMoveIn.title', 'Record move-in payment')}</h2>
        <p className="text-xs text-slate-400 mb-4">{tenantOf(lease)}</p>
        {isLoading && <p className="text-sm text-slate-400">{t('common.loading', 'Loading…')}</p>}
        {error && <p className="text-sm text-red-400">{(error as Error).message}</p>}
        {st && st.is_renewal && (
          <p className="text-sm text-slate-300">{t('leaseMoveIn.renewal', 'This lease renews an earlier one, so its rent months started when it was signed. Record rent in Money → Rent.')}</p>
        )}
        {st && !st.is_renewal && !st.has_unit && (
          <p className="text-sm text-slate-300">{t('leaseMoveIn.noUnit', 'This lease covers a whole property, and rent months need a unit. Record its rent outside the schedule for now.')}</p>
        )}
        {st && !st.is_renewal && st.has_unit && (
          <MoveInForm propertyId={propertyId} lease={lease} st={st} onClose={onClose} onDone={onDone} />
        )}
        {(!st || st.is_renewal || !st.has_unit) && (
          <div className="flex justify-end mt-5">
            <button onClick={onClose} className="px-4 py-2 text-slate-400 hover:text-white text-sm transition-colors">{t('common.close', 'Close')}</button>
          </div>
        )}
      </div>
    </div>
  )
}

function MoveInForm({ propertyId, lease, st, onClose, onDone }: {
  propertyId: string
  lease: Lease
  st: MoveInState
  onClose: () => void
  onDone: () => void
}) {
  const { t } = useTranslation()
  const today = localISODate()
  // One key per opened dialog: a retry after a dropped connection is the same
  // request, so the server records it once.
  const [keys] = useState(() => ({ rent: crypto.randomUUID(), deposit: crypto.randomUUID() }))
  const fp = st.first_period
  const owing = st.deposit_outstanding > 0

  const [rentAmount, setRentAmount] = useState(String(fp.amount_due))
  const [rentDate, setRentDate] = useState(today)
  const [rentMethod, setRentMethod] = useState<Method>('BANK_TRANSFER')
  const [rentRef, setRentRef] = useState('')
  const [depAmount, setDepAmount] = useState(String(st.deposit_outstanding))
  const [depDate, setDepDate] = useState(today)
  const [depMethod, setDepMethod] = useState<Method>('BANK_TRANSFER')
  const [depRef, setDepRef] = useState('')
  const [shortfall, setShortfall] = useState(false)

  const depositNum = Number(depAmount)
  const coversDeposit = !owing || depositNum + 0.005 >= st.deposit_outstanding
  const valid = Number(rentAmount) > 0 && !!rentDate && (coversDeposit || shortfall)
    && (!owing || depositNum > 0 || shortfall)

  const { mutate, isPending, error } = useMutation({
    mutationFn: () => {
      const body: MoveInInput = {
        first_rent: {
          paid_amount_ttd: Number(rentAmount), paid_date: rentDate, payment_method: rentMethod,
          ...(rentRef.trim() ? { payment_reference: rentRef.trim() } : {}), idempotency_key: keys.rent,
        },
        ...(owing && depositNum > 0 ? { deposit: {
          amount_ttd: depositNum, received_date: depDate, payment_method: depMethod,
          ...(depRef.trim() ? { reference_number: depRef.trim() } : {}), idempotency_key: keys.deposit,
        } } : {}),
        ...(shortfall ? { allow_deposit_shortfall: true } : {}),
      }
      return propertiesApi.recordMoveIn(propertyId, lease.id, body)
    },
    onSuccess: (r) => {
      if (r.replayed) {
        alert(t('leaseMoveIn.replayed', 'This move-in payment was already recorded. Nothing was changed.'))
      } else {
        const lines = [t('leaseMoveIn.done', 'Move-in recorded. {{n}} rent month(s) created from {{month}}; the first is paid (receipt {{receipt}}).',
          { n: r.schedule_created, month: monthLabel(fp.start), receipt: String(r.first_period['receipt_number'] ?? '—') })]
        if (r.deposit) {
          lines.push(t('leaseMoveIn.depositDone', 'Deposit of {{amount}} recorded (receipt {{receipt}}).',
            { amount: fmtTTD(String(r.deposit['amount_ttd'])), receipt: String(r.deposit['receipt_number'] ?? '—') }))
        }
        lines.push(r.lease.status === 'ACTIVE'
          ? t('leaseMoveIn.active', 'The lease is now Active.')
          : t('leaseMoveIn.activeOn', 'The lease becomes Active on {{date}}.', { date: fmtDate(lease.start_date) }))
        lines.push(t('leaseMoveIn.receipts', 'Receipts go to the tenant on WhatsApp if a number is on file.'))
        alert(lines.join('\n\n'))
      }
      onDone()
      onClose()
    },
  })

  const methodSelect = (value: Method, set: (m: Method) => void) => (
    <select value={value} onChange={e => set(e.target.value as Method)} className={cls}>
      {METHODS.map(m => <option key={m} value={m}>{m.replace('_', ' ')}</option>)}
    </select>
  )

  return (
    <>
      <p className="text-xs text-slate-300 mb-4">
        {t('leaseMoveIn.explain', 'The deposit still owed and the first month\'s rent, recorded together. This creates the monthly rent periods from {{month}} on; the lease becomes Active on its start date.',
          { month: monthLabel(fp.start) })}
      </p>

      <div className="space-y-3">
        <div className="border border-slate-700 rounded-lg p-3">
          <p className="text-xs font-medium text-slate-300 mb-2">
            {t('leaseMoveIn.deposit', 'Deposit')}: {fmtTTD(String(st.deposit_required))}
            <span className="text-slate-500"> · {t('leaseMoveIn.held', 'held')} {fmtTTD(String(st.deposit_held))}</span>
            {owing && <span className="text-amber-300"> · {t('leaseMoveIn.owed', 'still owed')} {fmtTTD(String(st.deposit_outstanding))}</span>}
          </p>
          {owing ? (
            <div className="space-y-2">
              <div className="flex gap-2">
                <div className="flex-1">
                  <label className="block text-xs text-slate-400 mb-1">{t('leaseMoveIn.amount', 'Amount')}</label>
                  <input type="number" step="0.01" min="0" value={depAmount} onChange={e => setDepAmount(e.target.value)} className={cls} />
                </div>
                <div className="flex-1">
                  <label className="block text-xs text-slate-400 mb-1">{t('leaseMoveIn.received', 'Received')}</label>
                  <input type="date" value={depDate} max={today} onChange={e => setDepDate(e.target.value)} className={cls} />
                </div>
              </div>
              <div className="flex gap-2">
                <div className="flex-1">{methodSelect(depMethod, setDepMethod)}</div>
                <div className="flex-1">
                  <input value={depRef} onChange={e => setDepRef(e.target.value)} maxLength={100} className={cls}
                    placeholder={t('leaseMoveIn.reference', 'Reference (optional)')} />
                </div>
              </div>
              <label className="flex items-start gap-2 text-xs text-slate-400">
                <input type="checkbox" checked={shortfall} onChange={e => setShortfall(e.target.checked)} className="mt-0.5" />
                {t('leaseMoveIn.shortfall', 'Start the rent months even though part of the deposit is still owed')}
              </label>
            </div>
          ) : (
            <p className="text-xs text-green-400">{t('leaseMoveIn.depositPaid', 'Deposit fully held.')}</p>
          )}
        </div>

        <div className="border border-slate-700 rounded-lg p-3">
          <p className="text-xs font-medium text-slate-300 mb-2">
            {t('leaseMoveIn.firstMonth', 'First month')}: {fmtDate(fp.start)} – {fmtDate(fp.end)}
            {fp.is_prorated && (
              <span className="text-slate-500"> · {t('leaseMoveIn.prorated', '{{n}} of {{d}} days', { n: fp.days_occupied, d: fp.days_in_month })}</span>
            )}
            <span className="text-slate-400"> · {t('leaseMoveIn.due', 'due')} {fmtTTD(String(fp.amount_due))}</span>
          </p>
          <div className="space-y-2">
            <div className="flex gap-2">
              <div className="flex-1">
                <label className="block text-xs text-slate-400 mb-1">{t('leaseMoveIn.amountPaid', 'Amount paid')}</label>
                <input type="number" step="0.01" min="0" value={rentAmount} onChange={e => setRentAmount(e.target.value)} className={cls} />
              </div>
              <div className="flex-1">
                <label className="block text-xs text-slate-400 mb-1">{t('leaseMoveIn.paidOn', 'Paid on')}</label>
                <input type="date" value={rentDate} max={today} onChange={e => setRentDate(e.target.value)} className={cls} />
              </div>
            </div>
            <div className="flex gap-2">
              <div className="flex-1">{methodSelect(rentMethod, setRentMethod)}</div>
              <div className="flex-1">
                <input value={rentRef} onChange={e => setRentRef(e.target.value)} maxLength={200} className={cls}
                  placeholder={t('leaseMoveIn.reference', 'Reference (optional)')} />
              </div>
            </div>
          </div>
        </div>

        {error && (
          <p className="text-red-400 text-xs">
            {errorText(error,
              t('leaseMoveIn.networkError', "Couldn't reach the server. Try again: a payment that already went through won't be recorded twice."),
              t('leaseMoveIn.failed', 'Could not record the move-in payment.'))}
          </p>
        )}
      </div>

      <div className="flex gap-3 mt-5">
        <button onClick={() => mutate()} disabled={isPending || !valid}
          className="flex-1 py-2 bg-blue-600 hover:bg-blue-500 disabled:opacity-50 text-white text-sm rounded-lg transition-colors">
          {isPending ? t('common.saving', 'Saving…') : t('leaseMoveIn.save', 'Record move-in payment')}
        </button>
        <button onClick={onClose} className="px-4 py-2 text-slate-400 hover:text-white text-sm transition-colors">{t('common.cancel', 'Cancel')}</button>
      </div>
    </>
  )
}

// ─── Record notice to vacate ──────────────────────────────────────────────────

export function NoticeModal({ propertyId, lease, onClose, onDone }: {
  propertyId: string
  lease: Lease
  onClose: () => void
  onDone: () => void
}) {
  const { t } = useTranslation()
  const today = localISODate()
  const [vacate, setVacate] = useState('')
  const [received, setReceived] = useState(today)
  const [note, setNote] = useState('')

  const { mutate, isPending, error } = useMutation({
    mutationFn: () => propertiesApi.recordNotice(propertyId, lease.id, {
      vacate_date: vacate, received_on: received, ...(note.trim() ? { note: note.trim() } : {}),
    }),
    onSuccess: (r) => {
      const lines = [t('leaseNotice.done', 'On notice: leaving {{date}}.', { date: fmtDate(vacate) })]
      if (r.waived_periods > 0) {
        lines.push(t('leaseNotice.waived', '{{n}} rent month(s) after that date were cancelled.', { n: r.waived_periods }))
      }
      if (r.exit_checklist_id) lines.push(t('leaseNotice.exit', 'A move-out (EXIT) checklist was drafted under Handover.'))
      lines.push(t('leaseNotice.next', 'On the day, record the move-out with End lease.'))
      alert(lines.join('\n\n'))
      onDone()
      onClose()
    },
  })

  return (
    <div className="fixed inset-0 bg-black/60 flex items-center justify-center z-50">
      <div className="bg-slate-800 border border-slate-700 rounded-xl w-full max-w-md p-6 shadow-2xl">
        <h2 className="text-lg font-semibold mb-1 text-white">{t('leaseNotice.title', 'Record notice to vacate')}</h2>
        <p className="text-xs text-slate-400 mb-4">{tenantOf(lease)}</p>
        <p className="text-xs text-slate-300 mb-4">
          {t('leaseNotice.explain', 'The tenant has given notice. Rent months after their last day are cancelled now, and the move-out (EXIT) checklist is drafted. The unit stays occupied until you record the move-out with End lease.')}
        </p>
        <div className="space-y-3">
          <div className="flex gap-3">
            <div className="flex-1">
              <label className="block text-xs text-slate-400 mb-1">{t('leaseNotice.lastDay', "Tenant's last day")}</label>
              <input type="date" value={vacate} min={lease.start_date.slice(0, 10)} onChange={e => setVacate(e.target.value)} className={cls} />
            </div>
            <div className="flex-1">
              <label className="block text-xs text-slate-400 mb-1">{t('leaseNotice.received', 'Notice received')}</label>
              <input type="date" value={received} max={today} onChange={e => setReceived(e.target.value)} className={cls} />
            </div>
          </div>
          {lease.end_date && (
            <p className="text-xs text-slate-500">{t('leaseEnd.agreedEnd', 'Agreement end date: {{date}}', { date: lease.end_date.slice(0, 10) })}</p>
          )}
          <div>
            <label className="block text-xs text-slate-400 mb-1">{t('common.notes', 'Notes')}</label>
            <input value={note} onChange={e => setNote(e.target.value)} maxLength={500} className={cls}
              placeholder={t('leaseNotice.notePlaceholder', 'e.g. by WhatsApp; wants the deposit to the same account')} />
          </div>
          {error && (
            <p className="text-red-400 text-xs">
              {errorText(error, t('leaseNotice.networkError', "Couldn't reach the server. Check the lease before trying again."),
                t('leaseNotice.failed', 'Could not record the notice.'))}
            </p>
          )}
        </div>
        <div className="flex gap-3 mt-5">
          <button onClick={() => mutate()} disabled={isPending || !vacate}
            className="flex-1 py-2 bg-amber-700 hover:bg-amber-600 disabled:opacity-50 text-white text-sm rounded-lg transition-colors">
            {isPending ? t('common.saving', 'Saving…') : t('leaseNotice.save', 'Record notice')}
          </button>
          <button onClick={onClose} className="px-4 py-2 text-slate-400 hover:text-white text-sm transition-colors">{t('common.cancel', 'Cancel')}</button>
        </div>
      </div>
    </div>
  )
}
