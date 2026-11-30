// Edit lease / End lease — the safe alternatives to deleting a lease.
//
// Deleting a lease used to wipe its whole money history (paid rent periods,
// receipts, WhatsApp payment slips, bank matches) and was also the only way to
// fix a typo or to mark a unit vacant when a tenant left. The API now refuses to
// delete a lease with history (routes/properties/lease-changes.ts); these two
// dialogs cover what Delete was being used for.
//
//   EditLeaseModal → PATCH /properties/:propertyId/leases/:leaseId
//   EndLeaseModal  → POST  /properties/:propertyId/leases/:leaseId/end

import { useState } from 'react'
import { useMutation } from '@tanstack/react-query'
import { useTranslation } from 'react-i18next'
import { propertiesApi } from '../../api/properties'
import { localISODate } from '../../lib/prefs'
import { fmtTTD } from '../../lib/entities'
import type { Lease, LeasePatch } from '../../types/properties'

const cls = 'w-full bg-slate-700 border border-slate-600 rounded px-3 py-1.5 text-sm text-slate-100 focus:outline-none focus:ring-1 focus:ring-blue-500 disabled:opacity-50'

const tenantOf = (l: Lease) => (l.is_company ? (l.company_name ?? '—') : `${l.first_name} ${l.last_name ?? ''}`.trim())
const dateOnly = (v: string | null | undefined) => (v ? v.slice(0, 10) : '')

// ─── Edit lease ───────────────────────────────────────────────────────────────

export function EditLeaseModal({ propertyId, lease, onClose, onSaved }: {
  propertyId: string
  lease: Lease
  onClose: () => void
  onSaved: () => void
}) {
  const { t } = useTranslation()
  // A signed agreement's terms are fixed — the API accepts notes only.
  const signed = lease.signature_status === 'SIGNED' || lease.signature_status === 'PARTIALLY_SIGNED'
  const ended  = lease.status === 'EXPIRED' || lease.status === 'TERMINATED'
  const termsLocked = signed || ended

  const initial = {
    lease_type: lease.lease_type,
    start_date: dateOnly(lease.start_date),
    end_date: dateOnly(lease.end_date),
    monthly_rent: String(Number(lease.monthly_rent)),
    security_deposit: String(Number(lease.security_deposit ?? 0)),
    payment_due_day: String(lease.payment_due_day),
    late_fee_type: lease.late_fee_type ?? 'NONE',
    late_fee_value: String(Number(lease.late_fee_value ?? 0)),
    late_fee_grace_days: String(lease.late_fee_grace_days ?? 0),
    notes: lease.notes ?? '',
  }
  const [form, setForm] = useState(initial)
  const set = (k: keyof typeof initial) => (e: React.ChangeEvent<HTMLInputElement | HTMLSelectElement | HTMLTextAreaElement>) =>
    setForm(f => ({ ...f, [k]: e.target.value }))

  // Send only what changed — an untouched rent/date field must not trigger a
  // rent-schedule rebuild on the server.
  const buildPatch = (): LeasePatch => {
    const p: LeasePatch = {}
    if (form.notes !== initial.notes) p.notes = form.notes || null
    if (termsLocked) return p
    if (form.lease_type !== initial.lease_type) p.lease_type = form.lease_type as LeasePatch['lease_type']
    if (form.start_date !== initial.start_date) p.start_date = form.start_date
    if (form.end_date !== initial.end_date) p.end_date = form.end_date || null
    if (form.monthly_rent !== initial.monthly_rent) p.monthly_rent = Number(form.monthly_rent)
    if (form.security_deposit !== initial.security_deposit) p.security_deposit = Number(form.security_deposit)
    if (form.payment_due_day !== initial.payment_due_day) p.payment_due_day = Number(form.payment_due_day)
    if (form.late_fee_type !== initial.late_fee_type) p.late_fee_type = form.late_fee_type as LeasePatch['late_fee_type']
    if (form.late_fee_value !== initial.late_fee_value) p.late_fee_value = Number(form.late_fee_value)
    if (form.late_fee_grace_days !== initial.late_fee_grace_days) p.late_fee_grace_days = Number(form.late_fee_grace_days)
    return p
  }
  const patch = buildPatch()
  const nothingChanged = Object.keys(patch).length === 0

  const { mutate, isPending, error } = useMutation({
    mutationFn: () => propertiesApi.updateLease(propertyId, lease.id, patch),
    onSuccess: (result) => {
      const lines: string[] = []
      if (result.schedule) {
        lines.push(t('leaseEdit.scheduleRebuilt',
          'Rent schedule updated: {{created}} period(s) rebuilt from the new terms; {{kept}} kept as they were (paid, late or carrying a payment slip).',
          { created: result.schedule.created, kept: result.schedule.kept }))
      }
      if (result.needs_resend) {
        lines.push(t('leaseEdit.needsResend',
          'This lease had been sent for e-signature — send it again so the tenant signs the corrected version.'))
      }
      if (lines.length) alert(lines.join('\n\n'))
      onSaved()
      onClose()
    },
  })

  return (
    <div className="fixed inset-0 bg-black/60 flex items-center justify-center z-50">
      <div className="bg-slate-800 border border-slate-700 rounded-xl w-full max-w-md p-6 shadow-2xl max-h-[90vh] overflow-y-auto">
        <h2 className="text-lg font-semibold mb-1 text-white">{t('leaseEdit.title', 'Edit lease')}</h2>
        <p className="text-xs text-slate-400 mb-4">{tenantOf(lease)}</p>

        {termsLocked && (
          <div className="bg-amber-900/30 border border-amber-700 rounded-lg p-3 mb-4 text-xs text-amber-200">
            {signed
              ? t('leaseEdit.signedLocked', "This lease has been signed, so its terms can't be changed — only the notes. To change the terms, end it and create a new lease.")
              : t('leaseEdit.endedLocked', 'This lease has ended — only the notes can be changed.')}
          </div>
        )}

        <div className="space-y-3">
          <div>
            <label className="block text-xs text-slate-400 mb-1">{t('propertiesPanel.leaseType')}</label>
            <select value={form.lease_type} onChange={set('lease_type')} disabled={termsLocked} className={cls}>
              {['RESIDENTIAL', 'COMMERCIAL', 'SHORT_TERM', 'OTHER'].map(lt => <option key={lt} value={lt}>{lt}</option>)}
            </select>
          </div>
          <div className="flex gap-3">
            <div className="flex-1">
              <label className="block text-xs text-slate-400 mb-1">{t('propertiesPanel.leaseStart')}</label>
              <input type="date" value={form.start_date} onChange={set('start_date')} disabled={termsLocked} className={cls} />
            </div>
            <div className="flex-1">
              <label className="block text-xs text-slate-400 mb-1">{t('propertiesPanel.leaseEnd')}</label>
              <input type="date" value={form.end_date} onChange={set('end_date')} disabled={termsLocked} className={cls} />
            </div>
          </div>
          <div className="flex gap-3">
            <div className="flex-1">
              <label className="block text-xs text-slate-400 mb-1">{t('propertiesPanel.monthlyRent')}</label>
              <input type="number" step="0.01" min="0" value={form.monthly_rent} onChange={set('monthly_rent')} disabled={termsLocked} className={cls} />
            </div>
            <div className="flex-1">
              <label className="block text-xs text-slate-400 mb-1">{t('propertiesPanel.securityDeposit')}</label>
              <input type="number" step="0.01" min="0" value={form.security_deposit} onChange={set('security_deposit')} disabled={termsLocked} className={cls} />
            </div>
            <div className="w-24">
              <label className="block text-xs text-slate-400 mb-1">{t('propertiesPanel.dueDay')}</label>
              <input type="number" min="1" max="28" value={form.payment_due_day} onChange={set('payment_due_day')} disabled={termsLocked} className={cls} />
            </div>
          </div>
          <div className="border-t border-slate-700 pt-3">
            <p className="text-xs text-slate-400 mb-2 font-medium">{t('propertiesPanel.lateFeePolicy')}</p>
            <div className="flex gap-3">
              <div className="flex-1">
                <select value={form.late_fee_type} onChange={set('late_fee_type')} disabled={termsLocked} className={cls}>
                  <option value="NONE">{t('propertiesPanel.lateFeeNone')}</option>
                  <option value="FIXED">{t('propertiesPanel.lateFeeFixed')}</option>
                  <option value="PERCENT">{t('propertiesPanel.lateFeePct')}</option>
                </select>
              </div>
              {form.late_fee_type !== 'NONE' && (
                <div className="flex-1">
                  <input type="number" step="0.01" min="0" value={form.late_fee_value} onChange={set('late_fee_value')} disabled={termsLocked} className={cls}
                    aria-label={form.late_fee_type === 'PERCENT' ? t('propertiesPanel.lateFeePctField') : t('propertiesPanel.lateFeePctAmountField')} />
                </div>
              )}
              {form.late_fee_type !== 'NONE' && (
                <div className="w-24">
                  <input type="number" min="0" value={form.late_fee_grace_days} onChange={set('late_fee_grace_days')} disabled={termsLocked} className={cls}
                    aria-label={t('propertiesPanel.lateGraceDays')} />
                </div>
              )}
            </div>
          </div>
          <div>
            <label className="block text-xs text-slate-400 mb-1">{t('common.notes')}</label>
            <textarea value={form.notes} onChange={set('notes')} rows={3} className={cls} />
          </div>
          {!termsLocked && (
            <p className="text-xs text-slate-500">
              {t('leaseEdit.scheduleHint', 'Changing the rent, dates or due day rebuilds the rent periods nothing has happened on yet. Paid, late and slip-carrying periods are never touched.')}
            </p>
          )}
          {error && <p className="text-red-400 text-xs">{error instanceof Error ? error.message : t('leaseEdit.failed', 'Could not save the lease.')}</p>}
        </div>
        <div className="flex gap-3 mt-5">
          <button onClick={() => mutate()} disabled={isPending || nothingChanged || (!termsLocked && (!form.start_date || !(Number(form.monthly_rent) > 0)))}
            className="flex-1 py-2 bg-blue-600 hover:bg-blue-500 disabled:opacity-50 text-white text-sm rounded-lg transition-colors">
            {isPending ? t('common.saving') : t('leaseEdit.save', 'Save changes')}
          </button>
          <button onClick={onClose} className="px-4 py-2 text-slate-400 hover:text-white text-sm transition-colors">{t('common.cancel')}</button>
        </div>
      </div>
    </div>
  )
}

// ─── End lease ────────────────────────────────────────────────────────────────

export function EndLeaseModal({ propertyId, lease, onClose, onEnded }: {
  propertyId: string
  lease: Lease
  onClose: () => void
  onEnded: () => void
}) {
  const { t } = useTranslation()
  const today = localISODate()
  const agreedEnd = dateOnly(lease.end_date)
  // On notice: the vacate date, once it has come. Signed but not moved in:
  // ending it cancels it (the API waives every unpaid month).
  const vacate = dateOnly(lease.vacate_date)
  const notMovedIn = lease.status === 'SIGNED'
  const [endDate, setEndDate] = useState(lease.status === 'NOTICE' && vacate && vacate <= today ? vacate : today)
  // Reaching the agreed end date is an expiry; leaving before it is a termination.
  const suggested: 'EXPIRED' | 'TERMINATED' = agreedEnd && endDate >= agreedEnd ? 'EXPIRED' : 'TERMINATED'
  const [outcome, setOutcome] = useState<'AUTO' | 'EXPIRED' | 'TERMINATED'>('AUTO')
  const [note, setNote] = useState('')

  const { mutate, isPending, error } = useMutation({
    mutationFn: () => propertiesApi.endLease(propertyId, lease.id, {
      end_date: endDate,
      outcome: outcome === 'AUTO' ? suggested : outcome,
      note: note.trim() || undefined,
    }),
    onSuccess: (r) => {
      const lines = [t('leaseEnd.done', 'Lease ended. The unit is marked vacant.')]
      if (r.waived_periods > 0) {
        lines.push(t('leaseEnd.waived', '{{n}} rent period(s) after {{date}} were cancelled (marked waived).', { n: r.waived_periods, date: endDate }))
      }
      if (r.open_periods > 0) {
        lines.push(t('leaseEnd.stillOwed', '{{n}} period(s) up to the move-out are still unpaid ({{amount}}) — they stay in Money → Rent.',
          { n: r.open_periods, amount: fmtTTD(String(r.open_balance_ttd)) }))
      }
      lines.push(t('leaseEnd.nextSteps', 'Next: complete the EXIT handover checklist and the deposit return (Money → Deposits).'))
      alert(lines.join('\n\n'))
      onEnded()
      onClose()
    },
  })

  return (
    <div className="fixed inset-0 bg-black/60 flex items-center justify-center z-50">
      <div className="bg-slate-800 border border-slate-700 rounded-xl w-full max-w-md p-6 shadow-2xl">
        <h2 className="text-lg font-semibold mb-1 text-white">{t('leaseEnd.title', 'End lease')}</h2>
        <p className="text-xs text-slate-400 mb-4">{tenantOf(lease)}</p>
        <p className="text-xs text-slate-300 mb-4">
          {notMovedIn
            ? t('leaseEnd.cancelExplain', "The tenant hasn't moved in. Ending this lease cancels it: every unpaid rent month is waived; anything paid is kept for you to refund or keep.")
            : t('leaseEnd.explain', "Use this once the tenant has moved out. Rent periods after the last day are cancelled; paid periods, receipts and payment slips are all kept. Nothing is deleted.")}
        </p>
        <div className="space-y-3">
          <div>
            <label className="block text-xs text-slate-400 mb-1">
              {notMovedIn ? t('leaseEnd.cancelledOn', 'Cancelled on') : t('leaseEnd.lastDay', "Tenant's last day")}
            </label>
            <input type="date" value={endDate} max={today} onChange={e => setEndDate(e.target.value)} className={cls} />
            {agreedEnd && <p className="text-xs text-slate-500 mt-1">{t('leaseEnd.agreedEnd', 'Agreement end date: {{date}}', { date: agreedEnd })}</p>}
          </div>
          {/* A cancellation before move-in is always TERMINATED (the API sets it). */}
          {!notMovedIn && <div>
            <label className="block text-xs text-slate-400 mb-1">{t('leaseEnd.outcome', 'How it ended')}</label>
            <select value={outcome} onChange={e => setOutcome(e.target.value as typeof outcome)} className={cls}>
              <option value="AUTO">
                {suggested === 'EXPIRED'
                  ? t('leaseEnd.autoExpired', 'Reached the end of the term (expired)')
                  : t('leaseEnd.autoTerminated', 'Ended before the end of the term (terminated)')}
              </option>
              <option value="EXPIRED">{t('leaseEnd.expired', 'Expired')}</option>
              <option value="TERMINATED">{t('leaseEnd.terminated', 'Terminated')}</option>
            </select>
          </div>}
          <div>
            <label className="block text-xs text-slate-400 mb-1">{t('common.notes')}</label>
            <input value={note} onChange={e => setNote(e.target.value)} maxLength={500} className={cls}
              placeholder={t('leaseEnd.notePlaceholder', 'e.g. gave notice by WhatsApp on 2 Nov')} />
          </div>
          {error && <p className="text-red-400 text-xs">{error instanceof Error ? error.message : t('leaseEnd.failed', 'Could not end the lease.')}</p>}
        </div>
        <div className="flex gap-3 mt-5">
          <button onClick={() => mutate()} disabled={isPending || !endDate || endDate > today}
            className="flex-1 py-2 bg-orange-700 hover:bg-orange-600 disabled:opacity-50 text-white text-sm rounded-lg transition-colors">
            {isPending ? t('common.saving') : t('leaseEnd.confirm', 'End lease')}
          </button>
          <button onClick={onClose} className="px-4 py-2 text-slate-400 hover:text-white text-sm transition-colors">{t('common.cancel')}</button>
        </div>
      </div>
    </div>
  )
}
