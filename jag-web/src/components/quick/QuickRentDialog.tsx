import { useEffect, useMemo, useState } from 'react'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import { useTranslation } from 'react-i18next'
import { Link } from 'react-router-dom'
import { CircleCheck, Search, ScanLine, ArrowRight, MessageSquareText } from 'lucide-react'
import { tenancyApi } from '../../api/tenancy'
import { fmtTTD, fmtDate } from '../../lib/entities'
import { getPref, setPref, localISODate } from '../../lib/prefs'
import Sheet, { Chip, FieldLabel, inputCls } from './Sheet'

// Quick Rent Payment — "Mrs X paid" in three taps from anywhere, instead of
// Properties → Money → Rent → find the row → Record Payment.
//
// Deliberately narrower than the Rent tab:
//  • Only UPCOMING / REMINDER_SENT / LATE periods are recordable here.
//    record-payment *overwrites* paid_amount_ttd, so topping up a PARTIAL
//    period must happen in the Rent tab where the earlier amount is visible.
//  • WhatsApp-OCR-flagged periods are never confirmed here — Robert must look
//    at the slip photo first (auto-send is intentionally OFF, see CLAUDE.md
//    OPEN ITEMS). Both kinds are listed with a link into the Rent tab instead.

type Row = Record<string, unknown>
const METHODS = ['BANK_TRANSFER', 'CASH', 'CHEQUE'] as const
type Method = (typeof METHODS)[number]
const OPEN = new Set(['UPCOMING', 'REMINDER_SENT', 'LATE'])

function periodLabel(r: Row): string {
  const y = Number(r['period_year']), m = Number(r['period_month'])
  return new Date(y, m - 1, 1).toLocaleDateString('en-TT', { month: 'short', year: 'numeric' })
}

export default function QuickRentDialog({ initialId, onClose }: { initialId?: string; onClose: () => void }) {
  const { t } = useTranslation()
  const qc = useQueryClient()
  const [{ today, yesterday, horizon }] = useState(() => {
    const now = new Date()
    const y = new Date(now); y.setDate(now.getDate() - 1)
    const h = new Date(now); h.setDate(now.getDate() + 31)
    return { today: localISODate(now), yesterday: localISODate(y), horizon: localISODate(h) }
  })

  const [search, setSearch] = useState('')
  const [selectedId, setSelectedId] = useState<string | null>(initialId ?? null)
  const [amount, setAmount] = useState('')
  const [date, setDate] = useState(today)
  const [method, setMethod] = useState<Method>(() => getPref<Method>('quick.rent.method', 'BANK_TRANSFER'))
  const [reference, setReference] = useState('')
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [done, setDone] = useState<string | null>(null)
  const [idemKey, setIdemKey] = useState(() => crypto.randomUUID())

  const { data: schedule = [], isLoading } = useQuery({
    queryKey: ['rent-schedule', 'quick'],
    queryFn: () => tenancyApi.getRentSchedule(),
  })

  const { open, review } = useMemo(() => {
    const q = search.trim().toLowerCase()
    const match = (r: Row) => !q || [r['tenant_name'], r['unit_number'], r['property_name']]
      .some(v => String(v ?? '').toLowerCase().includes(q))
    const due = (r: Row) => String(r['due_date'] ?? '').slice(0, 10)
    const open = schedule
      .filter(r => OPEN.has(String(r['status'])) && !r['ocr_review_needed'] && due(r) <= horizon && match(r))
      .sort((a, b) => (a['status'] === 'LATE' ? 0 : 1) - (b['status'] === 'LATE' ? 0 : 1) || due(a).localeCompare(due(b)))
    const review = schedule.filter(r => (r['ocr_review_needed'] || r['status'] === 'PARTIAL') && match(r))
    return { open, review }
  }, [schedule, search, horizon])

  const selected = selectedId ? schedule.find(r => String(r['id']) === selectedId) ?? null : null
  const selectedRecordable = selected && OPEN.has(String(selected['status'])) && !selected['ocr_review_needed']
  const due = selected ? parseFloat(String(selected['amount_due_ttd'] ?? 0)) : 0

  const pick = (r: Row) => {
    setSelectedId(String(r['id']))
    setAmount(String(parseFloat(String(r['amount_due_ttd'] ?? 0))))
    setDate(today); setReference(''); setError(null)
  }

  // initialId arrives from the Today panel; seed the amount once the list loads.
  useEffect(() => {
    // eslint-disable-next-line react-hooks/set-state-in-effect
    if (selected && selectedRecordable && amount === '') setAmount(String(due))
  }, [selectedId, schedule.length]) // eslint-disable-line react-hooks/exhaustive-deps

  const record = async () => {
    if (!selected) return
    const amt = parseFloat(amount)
    if (!Number.isFinite(amt) || amt <= 0) return
    setSaving(true); setError(null)
    try {
      await tenancyApi.recordRentPayment(String(selected['id']), {
        paid_amount_ttd: amt,
        paid_date: date,
        payment_method: method,
        ...(reference.trim() ? { payment_reference: reference.trim() } : {}),
        idempotency_key: idemKey,
      })
      setPref('quick.rent.method', method)
      qc.invalidateQueries({ queryKey: ['rent-schedule'] })
      qc.invalidateQueries({ queryKey: ['rent-schedule-ocr-count'] })
      qc.invalidateQueries({ queryKey: ['properties'] })
      setDone(`${fmtTTD(amt)} · ${String(selected['tenant_name'])} · ${periodLabel(selected)}`)
    } catch (e) {
      setError((e as Error).message)
    } finally {
      setSaving(false)
    }
  }

  const another = () => {
    setDone(null); setSelectedId(null); setAmount(''); setReference(''); setIdemKey(crypto.randomUUID())
  }

  if (done) {
    return (
      <Sheet title={t('quick.rent.title', 'Record rent payment')} onClose={onClose}>
        <div className="py-6 text-center">
          <CircleCheck className="w-12 h-12 text-emerald-400 mx-auto mb-3" />
          <p className="text-slate-100 font-medium">{t('quick.rent.recorded', 'Payment recorded — receipt sent')}</p>
          <p className="text-sm text-slate-400 mt-1">{done}</p>
          <div className="flex gap-3 justify-center mt-6">
            <button onClick={another} className="px-4 py-2.5 rounded-xl bg-gold-500 hover:bg-gold-400 text-slate-950 text-sm font-semibold">{t('quick.addAnother', 'Add another')}</button>
            <button onClick={onClose} className="px-4 py-2.5 rounded-xl bg-slate-700 hover:bg-slate-600 text-slate-100 text-sm">{t('quick.done', 'Done')}</button>
          </div>
        </div>
      </Sheet>
    )
  }

  // ── Step 2: confirm the payment for one period ────────────────────────────
  if (selected && selectedRecordable) {
    const amt = parseFloat(amount)
    const partial = Number.isFinite(amt) && amt > 0 && amt < due
    return (
      <Sheet
        title={String(selected['tenant_name'] ?? '')}
        subtitle={`${selected['unit_number'] ?? ''} · ${selected['property_name'] ?? ''} · ${periodLabel(selected)}`}
        onClose={onClose}
        footer={
          <div className="flex items-center gap-3">
            {!initialId && (
              <button onClick={() => setSelectedId(null)} className="text-xs text-slate-400 hover:text-slate-200 mr-auto">← {t('quick.back', 'Back')}</button>
            )}
            <button
              onClick={record}
              disabled={saving || !Number.isFinite(amt) || amt <= 0}
              className="ml-auto px-5 py-2.5 rounded-xl bg-gold-500 hover:bg-gold-400 disabled:opacity-40 text-slate-950 text-sm font-semibold min-w-[9rem]"
            >
              {saving ? t('quick.saving', 'Saving…') : t('quick.rent.record', 'Record payment')}
            </button>
          </div>
        }
      >
        <div className="space-y-4">
          <div>
            <FieldLabel>{t('quick.rent.amountReceived', 'Amount received (TTD)')}</FieldLabel>
            <input
              type="number" inputMode="decimal" min="0" step="0.01" autoFocus
              value={amount} onChange={e => setAmount(e.target.value)}
              className="w-full bg-slate-900/60 border border-slate-700 rounded-xl px-4 py-3 text-3xl font-semibold font-mono text-slate-50 focus:outline-none focus:border-gold-500/70"
            />
            <p className={`text-xs mt-1.5 ${partial ? 'text-amber-300' : 'text-slate-500'}`}>
              {partial
                ? t('quick.rent.partial', 'Less than the {{due}} due — this will be recorded as a part payment.', { due: fmtTTD(due) })
                : t('quick.rent.due', '{{due}} due on {{date}}', { due: fmtTTD(due), date: fmtDate(String(selected['due_date'])) })}
            </p>
          </div>
          <div>
            <FieldLabel>{t('quick.expense.paidWith', 'Paid with')}</FieldLabel>
            <div className="flex flex-wrap gap-1.5">
              {METHODS.map(m => <Chip key={m} active={method === m} onClick={() => setMethod(m)}>{t(`quick.methods.${m}`, m)}</Chip>)}
            </div>
          </div>
          <div>
            <FieldLabel>{t('quick.date', 'Date')}</FieldLabel>
            <div className="flex flex-wrap items-center gap-1.5">
              <Chip active={date === today} onClick={() => setDate(today)}>{t('quick.today', 'Today')}</Chip>
              <Chip active={date === yesterday} onClick={() => setDate(yesterday)}>{t('quick.yesterday', 'Yesterday')}</Chip>
              <input type="date" value={date} max={today} onChange={e => e.target.value && setDate(e.target.value)} className="bg-transparent text-xs text-slate-300 border border-slate-700 rounded-full px-2 py-1.5" />
            </div>
          </div>
          <div>
            <FieldLabel>{t('quick.rent.reference', 'Reference (optional)')}</FieldLabel>
            <input value={reference} onChange={e => setReference(e.target.value)} placeholder={t('quick.rent.referencePlaceholder', 'Bank ref / cheque no.')} className={inputCls} />
          </div>
          {!!selected['tenant_phone'] && (
            <p className="flex items-start gap-1.5 text-[11px] text-slate-400">
              <MessageSquareText className="w-3.5 h-3.5 mt-px shrink-0 text-emerald-400" />
              {t('quick.rent.waNote', 'Saving sends the tenant a WhatsApp receipt.')}
            </p>
          )}
          {error && <p className="text-sm text-red-400">{error}</p>}
        </div>
      </Sheet>
    )
  }

  // ── Step 1: who paid? ──────────────────────────────────────────────────────
  return (
    <Sheet title={t('quick.rent.title', 'Record rent payment')} subtitle={t('quick.rent.subtitle', 'Who paid?')} onClose={onClose}>
      <div className="relative mb-3">
        <Search className="w-4 h-4 text-slate-500 absolute left-3 top-1/2 -translate-y-1/2" />
        <input value={search} onChange={e => setSearch(e.target.value)} placeholder={t('quick.rent.search', 'Tenant, unit or property')} className={`${inputCls} pl-9`} />
      </div>

      {selected && !selectedRecordable && (
        <p className="mb-3 text-xs text-amber-300">{t('quick.rent.notHere', 'That period needs reviewing in the Rent tab.')}</p>
      )}

      {isLoading ? (
        <div className="space-y-2">{[0, 1, 2].map(i => <div key={i} className="h-14 rounded-xl bg-slate-700/40 animate-pulse" />)}</div>
      ) : open.length === 0 && review.length === 0 ? (
        <p className="text-sm text-slate-400 py-6 text-center">{t('quick.rent.nothingDue', 'Nothing due in the next month.')}</p>
      ) : (
        <ul className="space-y-1.5">
          {open.map(r => {
            const late = r['status'] === 'LATE'
            return (
              <li key={String(r['id'])}>
                <button onClick={() => pick(r)} className="w-full flex items-center gap-3 rounded-xl px-3 py-2.5 bg-slate-900/40 hover:bg-slate-700/60 border border-slate-700/60 text-left min-h-[52px]">
                  <div className="min-w-0 flex-1">
                    <p className="text-sm text-slate-100 truncate">{String(r['tenant_name'] ?? '')}</p>
                    <p className="text-xs text-slate-500 truncate">{String(r['unit_number'] ?? '')} · {String(r['property_name'] ?? '')} · {periodLabel(r)}</p>
                  </div>
                  <div className="text-right shrink-0">
                    <p className="text-sm font-mono text-slate-100">{fmtTTD(String(r['amount_due_ttd'] ?? 0))}</p>
                    <p className={`text-[11px] ${late ? 'text-red-400 font-medium' : 'text-slate-500'}`}>
                      {late ? t('quick.rent.late', 'Late') : fmtDate(String(r['due_date']))}
                    </p>
                  </div>
                </button>
              </li>
            )
          })}
        </ul>
      )}

      {review.length > 0 && (
        <div className="mt-5">
          <p className="text-[11px] font-medium uppercase tracking-wider text-slate-500 mb-1.5">{t('quick.rent.reviewHeading', 'Check in the Rent tab')}</p>
          <ul className="space-y-1.5">
            {review.slice(0, 6).map(r => (
              <li key={String(r['id'])}>
                <Link
                  to={`/properties?tab=rent&focus=${String(r['id'])}`}
                  onClick={onClose}
                  className="flex items-center gap-3 rounded-xl px-3 py-2 hover:bg-slate-700/50 text-left"
                >
                  {r['ocr_review_needed'] ? <ScanLine className="w-4 h-4 text-gold-400 shrink-0" /> : <ArrowRight className="w-4 h-4 text-slate-500 shrink-0" />}
                  <span className="text-sm text-slate-200 truncate flex-1">{String(r['tenant_name'] ?? '')} · {periodLabel(r)}</span>
                  <span className="text-[11px] text-slate-400 shrink-0">
                    {r['ocr_review_needed'] ? t('quick.rent.slipToCheck', 'Slip to confirm') : t('quick.rent.partialLabel', 'Part-paid')}
                  </span>
                </Link>
              </li>
            ))}
          </ul>
        </div>
      )}
    </Sheet>
  )
}
