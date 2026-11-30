import { useEffect, useMemo, useRef, useState } from 'react'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import { useTranslation } from 'react-i18next'
import type { TFunction } from 'i18next'
import { Link } from 'react-router-dom'
import { CircleCheck, ChevronDown, TriangleAlert, Camera, ImageUp, Loader2, X, ScanLine, FileText, ExternalLink } from 'lucide-react'
import { expensesApi, type ReceiptScan } from '../../api/expenses'
import { paperInboxApi, paperFilePath, canThumb, openPaper, type PaperItem } from '../../api/paperInbox'
import AuthedImg from '../AuthedImg'
import { compressImage, fmtBytes } from '../../lib/imageCompress'
import { financeApi } from '../../api/finance'
import { glApi } from '../../api/gl'
import { imsApi } from '../../api/ims'
import { ENTITY_OPTIONS, entityName, fmtTTD } from '../../lib/entities'
import { getPref, setPref, bumpUsage, byUsage, localISODate } from '../../lib/prefs'
import type { GlAccount } from '../../types/gl'
import Sheet, { Chip, FieldLabel, inputCls } from './Sheet'

// Quick Expense — the 10-second path.
//
// The full Expenses form is still there for edge cases (linking an insurance
// policy, a property, a family member). This sheet covers the everyday case:
// amount, what it was, category, who paid — and, because Robert is both the
// submitter and the only approver, it can create → submit → approve-and-post
// in one press instead of the old Save → open → Submit → Approve → pick two GL
// accounts → Approve sequence. The GL pair is remembered per entity+category
// (debit) and entity+payment-method (credit), so after the first time it is
// zero extra clicks. A first-time *guessed* pair is shown expanded with a
// "check these" hint — it never posts silently on a guess the user hasn't seen.

const COMMON_CATEGORIES = [
  'GROCERIES', 'DINING', 'FUEL', 'UTILITIES', 'MAINTENANCE', 'PERSONAL_EXPENSE',
  'OPERATING_EXPENSE', 'MEDICAL', 'TRANSPORT', 'SUBSCRIPTIONS', 'EDUCATION', 'INSURANCE',
  'ENTERTAINMENT', 'TRAVEL', 'CLOTHING', 'CHARITY', 'PAYROLL', 'TAX_PAYMENT', 'UNCLASSIFIED',
] as const

const PAY_METHODS = ['CASH', 'CREDIT_CARD', 'DEBIT_CARD', 'BANK_TRANSFER'] as const
type PayMethod = (typeof PAY_METHODS)[number]

// Name fragments used only to *suggest* a GL account the first time a
// category/method is used for an entity. Lower-case, matched against account_name.
const DEBIT_HINTS: Record<string, string[]> = {
  FUEL: ['fuel', 'petrol', 'gas'], GROCERIES: ['grocer', 'food', 'household'],
  DINING: ['dining', 'meal', 'restaurant'], UTILITIES: ['utilit', 'electric', 'water'],
  MAINTENANCE: ['maint', 'repair'], TRANSPORT: ['transport', 'vehicle', 'travel'],
  MEDICAL: ['medical', 'health'], INSURANCE: ['insur'], SUBSCRIPTIONS: ['subscri', 'software'],
  EDUCATION: ['educat', 'school', 'tuition'], TRAVEL: ['travel'], CHARITY: ['charit', 'donat'],
  PERSONAL_EXPENSE: ['personal', 'drawing'], OPERATING_EXPENSE: ['operating', 'general', 'office'],
  CLOTHING: ['cloth'], ENTERTAINMENT: ['entertain'], PAYROLL: ['payroll', 'salar', 'wage'],
  TAX_PAYMENT: ['tax'],
}
const CREDIT_HINTS: Record<PayMethod, string[]> = {
  CASH: ['petty cash', 'cash'],
  CREDIT_CARD: ['credit card', 'visa', 'mastercard', 'card payable'],
  DEBIT_CARD: ['bank', 'chequing', 'checking', 'current'],
  BANK_TRANSFER: ['bank', 'chequing', 'checking', 'current'],
}

function guess(accounts: GlAccount[], hints: string[] | undefined): string {
  if (!hints) return ''
  for (const h of hints) {
    const hit = accounts.find(a => a.account_name.toLowerCase().includes(h))
    if (hit) return hit.id
  }
  return ''
}

function categoryLabel(tr: TFunction, c: string): string {
  const human = c.charAt(0) + c.slice(1).toLowerCase().replace(/_/g, ' ')
  return tr(`dashboard.categories.${c}`, human)
}

type Stage = 'form' | 'saving' | 'done'

// Receipt photo, already shrunk on the phone (lib/imageCompress.ts).
interface Receipt {
  blob: Blob
  originalBytes: number
  previewUrl: string
  status: 'reading' | 'read' | 'unclear' | 'failed'
}

// Types the receipt-attach endpoint accepts (multer filter in expenses.ts).
const ATTACHABLE = new Set(['image/jpeg', 'image/png', 'image/webp'])

// Opened from Finance → Paper Inbox, `paper` is a scan that was already stored and
// read at upload time: the form starts filled in from that read, the scan itself is
// shown instead of the camera buttons, and on save the paper is linked to the new
// expense (its scan becomes the receipt — no second upload). `onNext` turns the
// "Add another" button into "Next paper" so a backlog can be worked through in a row.
export default function QuickExpenseDialog({ onClose, paper, onNext }: {
  onClose: () => void
  paper?: PaperItem
  onNext?: () => void
}) {
  const { t } = useTranslation()
  const qc = useQueryClient()
  const amountRef = useRef<HTMLInputElement>(null)

  const [{ today, yesterday }] = useState(() => {
    const now = new Date()
    const y = new Date(now); y.setDate(now.getDate() - 1)
    return { today: localISODate(now), yesterday: localISODate(y) }
  })

  const [amount, setAmount] = useState(() => (paper?.total != null ? String(paper.total) : ''))
  const [currency, setCurrency] = useState(() => paper?.currency ?? 'TTD')
  const [description, setDescription] = useState(() => (paper ? [paper.vendor, paper.summary].filter(Boolean).join(' — ') : ''))
  const [category, setCategory] = useState<string>(() =>
    paper?.category && paper.category !== 'UNCLASSIFIED' && (COMMON_CATEGORIES as readonly string[]).includes(paper.category)
      ? paper.category
      : getPref('quick.expense.category', 'GROCERIES'))
  const [entityId, setEntityId] = useState<string>(() => paper?.suggested_entity_id ?? getPref('quick.expense.entity', ENTITY_OPTIONS[0].id))
  const [method, setMethod] = useState<PayMethod>(() => {
    const last = getPref<PayMethod>('quick.expense.method', 'CASH')
    if (paper?.payment_hint === 'CASH') return 'CASH'
    if (paper?.payment_hint === 'CARD') return last === 'CREDIT_CARD' || last === 'DEBIT_CARD' ? last : 'CREDIT_CARD'
    return last
  })
  const [date, setDate] = useState(() => (paper?.doc_date && paper.doc_date <= today ? paper.doc_date : today))
  const [payee, setPayee] = useState(() => paper?.vendor ?? '')
  const [notes, setNotes] = useState(() => (paper?.fuel_litres ? `${paper.fuel_litres} L` : ''))
  const [vehicleId, setVehicleId] = useState('')
  const [showMore, setShowMore] = useState(false)
  const [showAllCats, setShowAllCats] = useState(false)
  const [postNow, setPostNow] = useState<boolean>(() => getPref('quick.expense.postNow', true))
  const [debitId, setDebitId] = useState('')
  const [creditId, setCreditId] = useState('')
  const [booksOpen, setBooksOpen] = useState(false)
  const [stage, setStage] = useState<Stage>('form')
  const [error, setError] = useState<string | null>(null)
  const [savedSummary, setSavedSummary] = useState<string>('')
  // Survives a partial failure (created but approve failed) so "try again"
  // resumes instead of creating a duplicate.
  const progress = useRef<{ key: string; expenseId?: string; submitted?: boolean; receiptDone?: boolean; paperLinked?: boolean }>({ key: crypto.randomUUID() })
  const [receipt, setReceipt] = useState<Receipt | null>(null)
  const [receiptNote, setReceiptNote] = useState<string | null>(null)
  const cameraRef = useRef<HTMLInputElement>(null)
  const galleryRef = useRef<HTMLInputElement>(null)

  useEffect(() => () => { if (receipt) URL.revokeObjectURL(receipt.previewUrl) }, [receipt])

  // Desktop: straight into the amount. Phone: don't pop the keyboard over the
  // "Scan receipt" button — tapping a field is one touch anyway.
  useEffect(() => {
    if (window.matchMedia('(pointer: fine)').matches) amountRef.current?.focus()
  }, [])

  const { data: fxRates = [] } = useQuery({ queryKey: ['finance', 'fx-rates'], queryFn: financeApi.getFxRates, staleTime: 300_000 })
  const { data: glAccounts = [] } = useQuery({ queryKey: ['gl', 'accounts'], queryFn: () => glApi.getAccounts(), staleTime: 300_000 })
  const { data: vehiclesData } = useQuery({
    queryKey: ['expense-picker-vehicles'],
    queryFn: () => imsApi.getVehicles({ limit: 100 }),
    enabled: category === 'FUEL',
  })
  const vehicles = vehiclesData?.vehicles ?? []

  const rate = currency === 'TTD' ? 1 : parseFloat(fxRates.find(f => f.currency === currency)?.rate_to_ttd ?? '')
  const amountNum = parseFloat(amount)
  const amountTtd = Number.isFinite(amountNum) && Number.isFinite(rate) ? Math.round(amountNum * rate * 100) / 100 : NaN
  const currencies = ['TTD', ...fxRates.map(f => f.currency).filter(c => c !== 'TTD')]

  // Photo → shrink on the phone → Gemini reads it → pre-fill. Nothing is stored
  // until Save; the shrunk image is then attached to the expense.
  const onPhoto = async (file: File | undefined) => {
    if (!file) return
    setReceiptNote(null)
    const shrunk = await compressImage(file)
    const previewUrl = URL.createObjectURL(shrunk.blob)
    setReceipt({ blob: shrunk.blob, originalBytes: shrunk.originalBytes, previewUrl, status: 'reading' })
    let scan: ReceiptScan
    try {
      scan = await expensesApi.scanReceipt(shrunk.blob, shrunk.compressed ? 'receipt.jpg' : file.name)
    } catch {
      setReceipt(r => r && { ...r, status: 'failed' })
      return
    }
    if (scan.total != null) setAmount(String(scan.total))
    if (scan.currency && currencies.includes(scan.currency)) setCurrency(scan.currency)
    if (scan.date && scan.date <= today) setDate(scan.date)
    const what = [scan.vendor, scan.summary].filter(Boolean).join(' — ')
    if (what) setDescription(what)
    if (scan.vendor) setPayee(scan.vendor)
    if (scan.category && scan.category !== 'UNCLASSIFIED' && (COMMON_CATEGORIES as readonly string[]).includes(scan.category)) setCategory(scan.category)
    if (scan.paymentHint === 'CASH') setMethod('CASH')
    else if (scan.paymentHint === 'CARD' && method !== 'CREDIT_CARD' && method !== 'DEBIT_CARD') setMethod('CREDIT_CARD')
    if (scan.fuelLitres) setNotes(n => n || `${scan.fuelLitres} L`)
    const unclear = !scan.looksLikeReceipt || scan.confidence === 'LOW' || scan.total == null
    setReceipt(r => r && { ...r, status: unclear ? 'unclear' : 'read' })
    if (scan.confidence === 'MEDIUM') setReceiptNote(t('quick.receipt.checkMedium', 'Part of it was hard to read — check the amount and date.'))
  }

  const removeReceipt = () => {
    if (receipt) URL.revokeObjectURL(receipt.previewUrl)
    setReceipt(null); setReceiptNote(null)
  }

  const entityAccounts = useMemo(() => glAccounts.filter(a => a.owner_entity_id === entityId && a.is_active !== false && a.allow_direct_posting), [glAccounts, entityId])
  const debitAccounts = entityAccounts.filter(a => a.account_type === 'EXPENSE' || a.account_type === 'OTHER_EXPENSE')
  const creditAccounts = entityAccounts.filter(a => a.account_type === 'ASSET' || a.account_type === 'LIABILITY')

  const debitKey = `quick.gl.debit.${entityId}.${category}`
  const creditKey = `quick.gl.credit.${entityId}.${method}`
  const rememberedDebit = getPref(debitKey, '')
  const rememberedCredit = getPref(creditKey, '')

  // Re-derive the GL pair whenever the inputs that key it change.
  useEffect(() => {
    if (glAccounts.length === 0) return
    const d = debitAccounts.some(a => a.id === rememberedDebit) ? rememberedDebit : guess(debitAccounts, DEBIT_HINTS[category])
    const c = creditAccounts.some(a => a.id === rememberedCredit) ? rememberedCredit : guess(creditAccounts, CREDIT_HINTS[method])
    // Defaults that the user can then override — hence state, not a derived value.
    // eslint-disable-next-line react-hooks/set-state-in-effect
    setDebitId(d)
    setCreditId(c)
  }, [entityId, category, method, glAccounts.length]) // eslint-disable-line react-hooks/exhaustive-deps

  const booksRemembered = !!debitId && !!creditId && debitId === rememberedDebit && creditId === rememberedCredit
  const booksReady = !!debitId && !!creditId
  const debitAcct = debitAccounts.find(a => a.id === debitId)
  const creditAcct = creditAccounts.find(a => a.id === creditId)

  // Current (last-used) entity first, then the most-used others.
  const topEntities = [entityId, ...byUsage('quick.expense.entityUsage', ENTITY_OPTIONS.map(e => e.id)).filter(id => id !== entityId)].slice(0, 3)
  const orderedCats = byUsage('quick.expense.categoryUsage', COMMON_CATEGORIES)
  const visibleCats = showAllCats ? orderedCats : orderedCats.slice(0, 8)
  if (!visibleCats.includes(category)) visibleCats.push(category)

  const canSave = Number.isFinite(amountNum) && amountNum > 0 && description.trim().length > 0 && Number.isFinite(amountTtd)
  const willPost = postNow && booksReady

  const resetForNext = () => {
    setAmount(''); setDescription(''); setPayee(''); setNotes(''); setVehicleId(''); setDate(today)
    setError(null); setStage('form'); removeReceipt()
    progress.current = { key: crypto.randomUUID() }
    setTimeout(() => amountRef.current?.focus(), 0)
  }

  const save = async () => {
    if (!canSave) return
    setStage('saving'); setError(null)
    const p = progress.current
    try {
      if (!p.expenseId) {
        const veh = vehicles.find(v => v.id === vehicleId)
        const created = await expensesApi.createExpense({
          owner_entity_id: entityId,
          expense_date: date,
          description: description.trim(),
          payee_name: payee.trim() || undefined,
          amount: amountNum,
          currency,
          amount_ttd: amountTtd,
          ...(currency !== 'TTD' ? { fx_rate_used: rate } : {}),
          payment_method: method,
          category,
          notes: notes.trim() || undefined,
          idempotency_key: p.key,
          ...(category === 'FUEL' && veh ? {
            linked_record_type: 'VEHICLE',
            linked_record_id: veh.id,
            linked_record_label: `${veh.registration_number ?? ''} ${veh.make ?? ''} ${veh.model ?? ''}`.trim(),
          } : {}),
        })
        p.expenseId = created.id
      }
      let receiptMsg = ''
      // From the Paper Inbox: link before posting, so even if posting fails below the
      // paper is already off the "to file" list and attached to its expense.
      if (paper && !p.paperLinked) {
        await paperInboxApi.linkExpense(paper.id, p.expenseId)
        p.paperLinked = true
        receiptMsg = t('paperInbox.attached', 'The scan is attached as the receipt.')
      }
      // Attach the shrunk receipt photo (MinIO). Non-fatal — the expense stands
      // without it; the summary says so.
      if (receipt && !p.receiptDone) {
        if (ATTACHABLE.has(receipt.blob.type)) {
          try {
            await expensesApi.uploadReceipt(p.expenseId, receipt.blob)
            p.receiptDone = true
            receiptMsg = t('quick.receipt.saved', 'Receipt saved ({{size}}, shrunk from {{orig}})', {
              size: fmtBytes(receipt.blob.size), orig: fmtBytes(receipt.originalBytes),
            })
          } catch {
            receiptMsg = t('quick.receipt.attachFailed', 'Receipt photo could not be attached — add it from Expenses.')
          }
        } else {
          receiptMsg = t('quick.receipt.notAttachable', 'This photo format can’t be stored — the expense is saved without it.')
        }
      }
      if (willPost) {
        if (!p.submitted) { await expensesApi.submit(p.expenseId); p.submitted = true }
        await expensesApi.approve(p.expenseId, {
          gl_debit_account_id: debitId,
          gl_credit_account_id: creditId,
          idempotency_key: `${p.key}-approve`,
        })
        setPref(debitKey, debitId)
        setPref(creditKey, creditId)
      }
      setPref('quick.expense.category', category)
      setPref('quick.expense.entity', entityId)
      setPref('quick.expense.method', method)
      setPref('quick.expense.postNow', postNow)
      bumpUsage('quick.expense.categoryUsage', category)
      bumpUsage('quick.expense.entityUsage', entityId)
      qc.invalidateQueries({ queryKey: ['expenses'] })
      qc.invalidateQueries({ queryKey: ['finance'] })
      qc.invalidateQueries({ queryKey: ['gl'] })
      if (paper) qc.invalidateQueries({ queryKey: ['paper-inbox'] })
      setSavedSummary(`${fmtTTD(amountTtd)} · ${description.trim()} · ${entityName(entityId)}${receiptMsg ? `
${receiptMsg}` : ''}`)
      setStage('done')
    } catch (e) {
      const msg = (e as Error).message
      setError(p.expenseId
        ? t('quick.expense.partialFail', 'Saved, but posting to the books failed: {{msg}}. It is waiting in Expenses — you can try again here.', { msg })
        : msg)
      setStage('form')
    }
  }

  if (stage === 'done') {
    return (
      <Sheet title={paper ? t('paperInbox.fileTitle', 'File this paper') : t('quick.expense.title', 'New expense')} onClose={onClose}>
        <div className="py-6 text-center">
          <CircleCheck className="w-12 h-12 text-emerald-400 mx-auto mb-3" />
          <p className="text-slate-100 font-medium">
            {willPost ? t('quick.expense.posted', 'Recorded and posted to the books') : t('quick.expense.savedDraft', 'Saved as a draft in Expenses')}
          </p>
          <p className="text-sm text-slate-400 mt-1 whitespace-pre-line">{savedSummary}</p>
          <div className="flex gap-3 justify-center mt-6">
            {onNext ? (
              <button onClick={onNext} autoFocus className="px-4 py-2.5 rounded-xl bg-gold-500 hover:bg-gold-400 text-slate-950 text-sm font-semibold">
                {t('paperInbox.nextPaper', 'Next paper')}
              </button>
            ) : !paper && (
              <button onClick={resetForNext} className="px-4 py-2.5 rounded-xl bg-gold-500 hover:bg-gold-400 text-slate-950 text-sm font-semibold">
                {t('quick.addAnother', 'Add another')}
              </button>
            )}
            <button onClick={onClose} className="px-4 py-2.5 rounded-xl bg-slate-700 hover:bg-slate-600 text-slate-100 text-sm">
              {t('quick.done', 'Done')}
            </button>
          </div>
        </div>
      </Sheet>
    )
  }

  return (
    <Sheet
      title={paper ? t('paperInbox.fileTitle', 'File this paper') : t('quick.expense.title', 'New expense')}
      subtitle={paper ? t('paperInbox.fileSubtitle', 'Filled in from the scan — check it and save.') : t('quick.expense.subtitle', 'Amount, what it was, done.')}
      onClose={onClose}
      footer={
        <div className="flex items-center gap-3">
          <Link to="/expenses?new=1" onClick={onClose} className="text-xs text-slate-400 hover:text-slate-200 mr-auto">
            {t('quick.expense.fullForm', 'Full form')}
          </Link>
          <button
            onClick={save}
            disabled={!canSave || stage === 'saving' || receipt?.status === 'reading'}
            className="px-5 py-2.5 rounded-xl bg-gold-500 hover:bg-gold-400 disabled:opacity-40 disabled:hover:bg-gold-500 text-slate-950 text-sm font-semibold min-w-[9rem]"
          >
            {stage === 'saving'
              ? t('quick.saving', 'Saving…')
              : willPost ? t('quick.expense.savePost', 'Save & post') : t('quick.expense.saveDraft', 'Save draft')}
          </button>
        </div>
      }
    >
      <div className="space-y-4">
        {/* Receipt photo — optional shortcut that fills the fields below */}
        <input ref={cameraRef} type="file" accept="image/*" capture="environment" className="hidden"
          onChange={e => { void onPhoto(e.target.files?.[0]); e.target.value = '' }} />
        <input ref={galleryRef} type="file" accept="image/*" className="hidden"
          onChange={e => { void onPhoto(e.target.files?.[0]); e.target.value = '' }} />
        {paper ? (
          <PaperPreview paper={paper} />
        ) : !receipt ? (
          <div className="grid grid-cols-2 gap-2">
            <button type="button" onClick={() => cameraRef.current?.click()}
              className="flex items-center justify-center gap-2 rounded-xl border border-gold-500/40 bg-gold-500/10 hover:bg-gold-500/20 text-gold-200 text-sm font-medium py-3 min-h-[48px]">
              <Camera className="w-5 h-5" />{t('quick.receipt.scan', 'Scan receipt')}
            </button>
            <button type="button" onClick={() => galleryRef.current?.click()}
              className="flex items-center justify-center gap-2 rounded-xl border border-slate-700 bg-slate-900/40 hover:bg-slate-700/50 text-slate-300 text-sm py-3 min-h-[48px]">
              <ImageUp className="w-5 h-5" />{t('quick.receipt.upload', 'Choose photo')}
            </button>
          </div>
        ) : (
          <div className="flex items-center gap-3 rounded-xl border border-slate-700 bg-slate-900/40 p-2.5">
            <img src={receipt.previewUrl} alt="" className="w-12 h-16 object-cover rounded-md bg-slate-700 shrink-0" />
            <div className="min-w-0 flex-1">
              {receipt.status === 'reading' && (
                <p className="flex items-center gap-1.5 text-sm text-slate-200"><Loader2 className="w-4 h-4 animate-spin text-gold-400" />{t('quick.receipt.reading', 'Reading receipt…')}</p>
              )}
              {receipt.status === 'read' && (
                <p className="flex items-center gap-1.5 text-sm text-emerald-300"><ScanLine className="w-4 h-4" />{t('quick.receipt.filled', 'Filled in from the receipt — check and save')}</p>
              )}
              {receipt.status === 'unclear' && (
                <p className="flex items-center gap-1.5 text-sm text-amber-300"><TriangleAlert className="w-4 h-4" />{t('quick.receipt.unclear', 'Couldn’t read it clearly — fill in what’s missing')}</p>
              )}
              {receipt.status === 'failed' && (
                <p className="flex items-center gap-1.5 text-sm text-amber-300"><TriangleAlert className="w-4 h-4" />{t('quick.receipt.failed', 'Reading failed — fill it in; the photo will still be saved')}</p>
              )}
              {receiptNote && <p className="text-xs text-amber-300/90 mt-0.5">{receiptNote}</p>}
              <p className="text-[11px] text-slate-500 mt-0.5">
                {receipt.blob.size < receipt.originalBytes
                  ? t('quick.receipt.size', '{{size}} to store (photo was {{orig}})', { size: fmtBytes(receipt.blob.size), orig: fmtBytes(receipt.originalBytes) })
                  : fmtBytes(receipt.blob.size)}
              </p>
            </div>
            <button type="button" onClick={removeReceipt} className="p-1.5 rounded-lg text-slate-400 hover:text-white hover:bg-slate-700" aria-label={t('quick.receipt.remove', 'Remove photo')}>
              <X className="w-4 h-4" />
            </button>
          </div>
        )}

        {/* Amount — the one thing you always have */}
        <div>
          <div className="flex items-stretch gap-2">
            <select
              value={currency}
              onChange={e => setCurrency(e.target.value)}
              className="bg-slate-900/60 border border-slate-700 rounded-xl px-2 text-sm text-slate-300 focus:outline-none focus:border-gold-500/70"
              aria-label={t('expenses.currencyField', 'Currency')}
            >
              {currencies.map(c => <option key={c}>{c}</option>)}
            </select>
            <input
              ref={amountRef}
              type="number"
              inputMode="decimal"
              min="0"
              step="0.01"
              value={amount}
              onChange={e => setAmount(e.target.value)}
              onKeyDown={e => { if (e.key === 'Enter') save() }}
              placeholder="0.00"
              className="flex-1 min-w-0 bg-slate-900/60 border border-slate-700 rounded-xl px-4 py-3 text-3xl font-semibold font-mono text-slate-50 placeholder:text-slate-600 focus:outline-none focus:border-gold-500/70"
              aria-label={t('expenses.amountField', 'Amount')}
            />
          </div>
          {currency !== 'TTD' && (
            <p className="text-xs text-slate-400 mt-1.5">
              {Number.isFinite(rate)
                ? <>≈ {Number.isFinite(amountTtd) ? fmtTTD(amountTtd) : '—'} <span className="text-slate-500">@ {rate}</span></>
                : <span className="text-amber-400">{t('quick.expense.noRate', 'No exchange rate for {{c}} — add one under Finance → FX Rates.', { c: currency })}</span>}
            </p>
          )}
        </div>

        <div>
          <FieldLabel>{t('quick.expense.whatFor', 'What was it for?')}</FieldLabel>
          <input
            value={description}
            onChange={e => setDescription(e.target.value)}
            onKeyDown={e => { if (e.key === 'Enter') save() }}
            placeholder={t('quick.expense.whatForPlaceholder', 'e.g. Massy groceries, Unipet fill-up')}
            className={inputCls}
          />
        </div>

        <div>
          <FieldLabel>{t('expenses.categoryField', 'Category')}</FieldLabel>
          <div className="flex flex-wrap gap-1.5">
            {visibleCats.map(c => (
              <Chip key={c} active={category === c} onClick={() => setCategory(c)}>{categoryLabel(t, c)}</Chip>
            ))}
            {!showAllCats && (
              <button type="button" onClick={() => setShowAllCats(true)} className="px-3 py-1.5 text-xs text-slate-400 hover:text-white">
                {t('quick.more', 'More…')}
              </button>
            )}
          </div>
        </div>

        {category === 'FUEL' && vehicles.length > 0 && (
          <div>
            <FieldLabel>{t('quick.expense.vehicle', 'Vehicle (keeps the fuel log in sync)')}</FieldLabel>
            <select value={vehicleId} onChange={e => setVehicleId(e.target.value)} className={inputCls}>
              <option value="">—</option>
              {vehicles.map(v => (
                <option key={v.id} value={v.id}>{v.registration_number ? `${v.registration_number} · ` : ''}{v.make} {v.model}</option>
              ))}
            </select>
          </div>
        )}

        <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
          <div>
            <FieldLabel>{t('quick.expense.paidWith', 'Paid with')}</FieldLabel>
            <div className="flex flex-wrap gap-1.5">
              {PAY_METHODS.map(m => (
                <Chip key={m} active={method === m} onClick={() => setMethod(m)}>{t(`quick.methods.${m}`, m.replace('_', ' ').toLowerCase())}</Chip>
              ))}
            </div>
          </div>
          <div>
            <FieldLabel>{t('quick.date', 'Date')}</FieldLabel>
            <div className="flex flex-wrap items-center gap-1.5">
              <Chip active={date === today} onClick={() => setDate(today)}>{t('quick.today', 'Today')}</Chip>
              <Chip active={date === yesterday} onClick={() => setDate(yesterday)}>{t('quick.yesterday', 'Yesterday')}</Chip>
              <input type="date" value={date} max={today} onChange={e => e.target.value && setDate(e.target.value)} className="bg-transparent text-xs text-slate-300 border border-slate-700 rounded-full px-2 py-1.5" aria-label={t('quick.date', 'Date')} />
            </div>
          </div>
        </div>

        <div>
          <FieldLabel>{t('quick.expense.entity', 'Whose expense')}</FieldLabel>
          <div className="flex flex-wrap items-center gap-1.5">
            {topEntities.map(id => (
              <Chip key={id} active={entityId === id} onClick={() => setEntityId(id)}>{entityName(id)}</Chip>
            ))}
            <select
              value={topEntities.includes(entityId) ? '' : entityId}
              onChange={e => e.target.value && setEntityId(e.target.value)}
              className="bg-transparent text-xs text-slate-300 border border-slate-700 rounded-full px-2 py-1.5 max-w-[11rem]"
              aria-label={t('quick.expense.entity', 'Whose expense')}
            >
              <option value="">{t('quick.other', 'Other…')}</option>
              {ENTITY_OPTIONS.filter(e => !topEntities.includes(e.id)).map(e => <option key={e.id} value={e.id}>{e.name}</option>)}
            </select>
          </div>
        </div>

        {/* Books — collapsed when the pair is one we've used before */}
        <div className="rounded-xl border border-slate-700 bg-slate-900/40 p-3">
          <label className="flex items-center gap-2 text-sm text-slate-200">
            <input type="checkbox" checked={postNow} onChange={e => setPostNow(e.target.checked)} className="accent-amber-500 w-4 h-4" />
            {t('quick.expense.postNow', 'Post to the books now')}
          </label>
          {postNow && (
            <div className="mt-2">
              {booksRemembered && !booksOpen ? (
                <button type="button" onClick={() => setBooksOpen(true)} className="text-xs text-slate-400 hover:text-slate-200 text-left">
                  Dr {debitAcct?.account_code} {debitAcct?.account_name} · Cr {creditAcct?.account_code} {creditAcct?.account_name}
                  <span className="text-gold-400 ml-1.5">{t('quick.change', 'change')}</span>
                </button>
              ) : (
                <div className="space-y-2">
                  {!booksRemembered && (
                    <p className="flex items-start gap-1.5 text-[11px] text-amber-300/90">
                      <TriangleAlert className="w-3.5 h-3.5 mt-px shrink-0" />
                      {booksReady
                        ? t('quick.expense.checkGuess', 'First time for this combination — check these two accounts. They will be remembered.')
                        : t('quick.expense.pickAccounts', 'Pick the two accounts once; they will be remembered for next time.')}
                    </p>
                  )}
                  <select value={debitId} onChange={e => setDebitId(e.target.value)} className={inputCls} aria-label={t('expenses.debitAccount', 'Debit account')}>
                    <option value="">{t('expenses.debitAccount', 'Debit (expense) account')}</option>
                    {debitAccounts.map(a => <option key={a.id} value={a.id}>{a.account_code} — {a.account_name}</option>)}
                  </select>
                  <select value={creditId} onChange={e => setCreditId(e.target.value)} className={inputCls} aria-label={t('expenses.creditAccount', 'Credit account')}>
                    <option value="">{t('expenses.creditAccount', 'Credit (paid from) account')}</option>
                    {creditAccounts.map(a => <option key={a.id} value={a.id}>{a.account_code} — {a.account_name}</option>)}
                  </select>
                  {entityAccounts.length === 0 && glAccounts.length > 0 && (
                    <p className="text-[11px] text-slate-500">{t('quick.expense.noGl', '{{entity}} has no GL accounts yet — this will be saved as a draft.', { entity: entityName(entityId) })}</p>
                  )}
                </div>
              )}
            </div>
          )}
        </div>

        <button type="button" onClick={() => setShowMore(v => !v)} className="flex items-center gap-1 text-xs text-slate-400 hover:text-slate-200">
          <ChevronDown className={`w-3.5 h-3.5 transition-transform ${showMore ? 'rotate-180' : ''}`} />
          {t('quick.expense.moreDetails', 'Payee & notes')}
        </button>
        {showMore && (
          <div className="space-y-3">
            <input value={payee} onChange={e => setPayee(e.target.value)} placeholder={t('expenses.payeeOptional', 'Payee (optional)')} className={inputCls} />
            <textarea value={notes} onChange={e => setNotes(e.target.value)} rows={2} placeholder={t('expenses.notesField', 'Notes')} className={`${inputCls} resize-none`} />
          </div>
        )}

        {error && <p className="text-sm text-red-400">{error}</p>}
      </div>
    </Sheet>
  )
}

// The stored scan, in place of the camera buttons when filing from the Paper Inbox.
function PaperPreview({ paper }: { paper: PaperItem }) {
  const { t } = useTranslation()
  const status = paper.read_status === 'READ'
    ? <p className="flex items-center gap-1.5 text-sm text-emerald-300"><ScanLine className="w-4 h-4" />{t('quick.receipt.filled', 'Filled in from the receipt — check and save')}</p>
    : paper.read_status === 'UNCLEAR'
      ? <p className="flex items-center gap-1.5 text-sm text-amber-300"><TriangleAlert className="w-4 h-4" />{t('quick.receipt.unclear', 'Couldn’t read it clearly — fill in what’s missing')}</p>
      : <p className="flex items-center gap-1.5 text-sm text-amber-300"><TriangleAlert className="w-4 h-4" />{t('paperInbox.notRead', 'Not read yet — fill it in from the scan')}</p>
  return (
    <div className="flex items-center gap-3 rounded-xl border border-slate-700 bg-slate-900/40 p-2.5">
      <button type="button" onClick={() => void openPaper(paper.id)} className="shrink-0" aria-label={t('paperInbox.view', 'View scan')}>
        {canThumb(paper.mime_type)
          ? <AuthedImg path={paperFilePath(paper.id)} className="w-12 h-16 object-cover rounded-md bg-slate-700" />
          : <span className="w-12 h-16 rounded-md bg-slate-700 flex items-center justify-center"><FileText className="w-6 h-6 text-slate-300" /></span>}
      </button>
      <div className="min-w-0 flex-1">
        {status}
        {paper.confidence === 'MEDIUM' && (
          <p className="text-xs text-amber-300/90 mt-0.5">{t('quick.receipt.checkMedium', 'Part of it was hard to read — check the amount and date.')}</p>
        )}
        <p className="text-[11px] text-slate-500 mt-0.5 truncate">{paper.original_filename}</p>
      </div>
      <button type="button" onClick={() => void openPaper(paper.id)}
        className="p-1.5 rounded-lg text-slate-400 hover:text-white hover:bg-slate-700" aria-label={t('paperInbox.view', 'View scan')}>
        <ExternalLink className="w-4 h-4" />
      </button>
    </div>
  )
}
