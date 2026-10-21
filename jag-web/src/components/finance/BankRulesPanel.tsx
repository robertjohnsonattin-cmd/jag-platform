import { useEffect, useState } from 'react'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import { useTranslation } from 'react-i18next'
import { Plus, Play, Pencil, Trash2, Wand2, ArrowRight } from 'lucide-react'
import { financeApi } from '../../api/finance'
import { fmtTTD, fmtDate } from '../../lib/entities'
import { RULE_CATEGORIES, txnCategoryLabel } from '../../lib/bankRules'
import type { BankRule, BankRuleDirection } from '../../types/finance'
import ConfirmDeleteModal from '../ui/ConfirmDeleteModal'
import { Chip, FieldLabel, inputCls } from '../quick/Sheet'

// Finance → Banking → Rules. "Always file MASSY as Groceries" — imported bank
// lines that match are categorised on import, so the review queue only holds
// the genuinely new ones. Rules never overwrite a category set by hand.

interface Draft {
  id?: string
  pattern: string
  direction: BankRuleDirection
  account_id: string
  category: string
  set_merchant_name: string
}

const EMPTY: Draft = { pattern: '', direction: 'DEBIT', account_id: '', category: 'GROCERIES', set_merchant_name: '' }

export default function BankRulesPanel() {
  const { t } = useTranslation()
  const qc = useQueryClient()
  const [draft, setDraft] = useState<Draft | null>(null)
  const [deleting, setDeleting] = useState<BankRule | null>(null)
  const [message, setMessage] = useState<string | null>(null)
  const [running, setRunning] = useState(false)

  const { data: rules = [], isLoading } = useQuery({ queryKey: ['finance', 'bank-rules'], queryFn: financeApi.getBankRules })

  const refresh = () => {
    qc.invalidateQueries({ queryKey: ['finance', 'bank-rules'] })
    qc.invalidateQueries({ queryKey: ['finance', 'transactions'] })
  }

  const runAll = async () => {
    setRunning(true); setMessage(null)
    try {
      const { applied } = await financeApi.applyBankRules()
      setMessage(t('bankRules.ranAll', 'Rules filed {{count}} uncategorised transaction(s).', { count: applied }))
      refresh()
    } catch (e) {
      setMessage((e as Error).message)
    } finally { setRunning(false) }
  }

  const toggleActive = async (r: BankRule) => {
    try { await financeApi.updateBankRule(r.id, { is_active: !r.is_active }); refresh() }
    catch (e) { setMessage((e as Error).message) }
  }

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-start gap-3">
        <div className="flex-1 min-w-[16rem]">
          <h2 className="text-lg font-semibold text-slate-50">{t('bankRules.title', 'Bank rules')}</h2>
          <p className="text-sm text-slate-400 mt-0.5">
            {t('bankRules.intro', 'Imported bank lines that match a rule are filed automatically. Rules never change a category you set yourself.')}
          </p>
        </div>
        <button onClick={runAll} disabled={running || rules.length === 0} className="flex items-center gap-1.5 h-9 px-3 rounded-lg bg-slate-700 hover:bg-slate-600 disabled:opacity-40 text-sm text-slate-100">
          <Play className="w-4 h-4" />{running ? t('bankRules.running', 'Running…') : t('bankRules.runAll', 'Run rules now')}
        </button>
        <button onClick={() => { setDraft({ ...EMPTY }); setMessage(null) }} className="flex items-center gap-1.5 h-9 px-3 rounded-lg bg-gold-500 hover:bg-gold-400 text-slate-950 text-sm font-semibold">
          <Plus className="w-4 h-4" strokeWidth={2.5} />{t('bankRules.new', 'New rule')}
        </button>
      </div>

      {message && <p className="text-sm text-emerald-300">{message}</p>}

      {draft && (
        <RuleEditor
          draft={draft}
          onCancel={() => setDraft(null)}
          onSaved={(msg) => { setDraft(null); setMessage(msg); refresh() }}
        />
      )}

      {isLoading ? (
        <div className="space-y-2">{[0, 1, 2].map(i => <div key={i} className="h-16 rounded-xl bg-slate-800 animate-pulse" />)}</div>
      ) : rules.length === 0 && !draft ? (
        <div className="rounded-2xl border border-dashed border-slate-700 p-8 text-center">
          <Wand2 className="w-8 h-8 text-gold-400 mx-auto mb-3" />
          <p className="text-slate-200 font-medium">{t('bankRules.emptyTitle', 'No rules yet')}</p>
          <p className="text-sm text-slate-400 mt-1 max-w-md mx-auto">
            {t('bankRules.emptyBody', 'Tip: when you categorise a transaction under Transactions, tick “Always file these” to create a rule in one step.')}
          </p>
        </div>
      ) : (
        <ul className="space-y-2">
          {rules.map(r => (
            <li key={r.id} className={`rounded-xl border border-slate-700/70 bg-slate-800/60 px-4 py-3 flex flex-wrap items-center gap-x-4 gap-y-2 ${r.is_active ? '' : 'opacity-50'}`}>
              <div className="min-w-0 flex-1 flex flex-wrap items-center gap-2">
                <span className="font-mono text-sm text-slate-50 bg-slate-900/60 rounded px-2 py-0.5">“{r.pattern}”</span>
                <ArrowRight className="w-4 h-4 text-slate-500" />
                <span className="text-sm font-medium text-gold-300">{txnCategoryLabel(t, r.category)}</span>
                {r.set_merchant_name && <span className="text-xs text-slate-400">· {t('bankRules.renamesTo', 'shown as')} {r.set_merchant_name}</span>}
                {r.direction !== 'ANY' && (
                  <span className="text-[11px] rounded-full border border-slate-600 px-2 py-0.5 text-slate-300">
                    {r.direction === 'DEBIT' ? t('bankRules.moneyOut', 'Money out') : t('bankRules.moneyIn', 'Money in')}
                  </span>
                )}
                {r.account_name && <span className="text-[11px] rounded-full border border-slate-600 px-2 py-0.5 text-slate-300">{r.account_name}</span>}
              </div>
              <span className="text-xs text-slate-500">{t('bankRules.used', 'used {{count}}×', { count: r.times_applied })}</span>
              <div className="flex items-center gap-1">
                <label className="flex items-center gap-1.5 text-xs text-slate-400 mr-2 cursor-pointer">
                  <input type="checkbox" checked={r.is_active} onChange={() => toggleActive(r)} className="accent-amber-500" />
                  {t('bankRules.active', 'On')}
                </label>
                <button onClick={() => setDraft({ id: r.id, pattern: r.pattern, direction: r.direction, account_id: r.account_id ?? '', category: r.category, set_merchant_name: r.set_merchant_name ?? '' })}
                  className="p-2 rounded-lg text-slate-400 hover:text-white hover:bg-slate-700" aria-label={t('common.edit', 'Edit')}>
                  <Pencil className="w-4 h-4" />
                </button>
                <button onClick={() => setDeleting(r)} className="p-2 rounded-lg text-slate-400 hover:text-red-300 hover:bg-slate-700" aria-label={t('common.delete', 'Delete')}>
                  <Trash2 className="w-4 h-4" />
                </button>
              </div>
            </li>
          ))}
        </ul>
      )}

      {deleting && (
        <ConfirmDeleteModal
          label={`“${deleting.pattern}” → ${txnCategoryLabel(t, deleting.category)}`}
          onConfirm={async () => { await financeApi.deleteBankRule(deleting.id); refresh() }}
          onClose={() => setDeleting(null)}
        />
      )}
    </div>
  )
}

function RuleEditor({ draft, onCancel, onSaved }: { draft: Draft; onCancel: () => void; onSaved: (msg: string) => void }) {
  const { t } = useTranslation()
  const [d, setD] = useState<Draft>(draft)
  const [applyExisting, setApplyExisting] = useState(true)
  const [preview, setPreview] = useState<{ count: number; samples: { id: string; transaction_date: string; description: string; merchant_name: string | null; amount: string }[] } | null>(null)
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState<string | null>(null)

  const { data: accounts = [] } = useQuery({
    queryKey: ['finance', 'accounts'],
    queryFn: () => financeApi.getAccounts({ is_active: 'true' }),
  })

  // Debounced live preview of what the pattern would catch.
  useEffect(() => {
    if (d.pattern.trim().length < 2) return
    const timer = setTimeout(() => {
      financeApi.previewBankRule({ pattern: d.pattern.trim(), direction: d.direction, account_id: d.account_id || null })
        .then(setPreview).catch(() => setPreview(null))
    }, 400)
    return () => clearTimeout(timer)
  }, [d.pattern, d.direction, d.account_id])

  const save = async () => {
    setSaving(true); setError(null)
    const body = {
      pattern: d.pattern.trim(), direction: d.direction, account_id: d.account_id || null,
      category: d.category, set_merchant_name: d.set_merchant_name.trim() || null,
    }
    try {
      if (d.id) {
        await financeApi.updateBankRule(d.id, body)
        onSaved(t('bankRules.updated', 'Rule updated. Use “Run rules now” to file any existing matches.'))
      } else {
        const { applied } = await financeApi.createBankRule({ ...body, apply_existing: applyExisting })
        onSaved(t('bankRules.created', 'Rule saved — filed {{count}} existing transaction(s).', { count: applied }))
      }
    } catch (e) {
      setError((e as Error).message)
    } finally { setSaving(false) }
  }

  const showPreview = d.pattern.trim().length >= 2 && preview

  return (
    <div className="rounded-2xl border border-gold-500/30 bg-slate-800/80 p-4 md:p-5 space-y-4">
      <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
        <div>
          <FieldLabel>{t('bankRules.whenContains', 'When the bank line contains')}</FieldLabel>
          <input autoFocus value={d.pattern} onChange={e => setD({ ...d, pattern: e.target.value })} placeholder="MASSY" className={`${inputCls} font-mono uppercase`} />
        </div>
        <div>
          <FieldLabel>{t('bankRules.fileAs', 'File it as')}</FieldLabel>
          <select value={d.category} onChange={e => setD({ ...d, category: e.target.value })} className={inputCls}>
            {RULE_CATEGORIES.map(c => <option key={c} value={c}>{txnCategoryLabel(t, c)}</option>)}
          </select>
        </div>
        <div>
          <FieldLabel>{t('bankRules.money', 'Money')}</FieldLabel>
          <div className="flex gap-1.5">
            <Chip active={d.direction === 'DEBIT'} onClick={() => setD({ ...d, direction: 'DEBIT' })}>{t('bankRules.moneyOut', 'Money out')}</Chip>
            <Chip active={d.direction === 'CREDIT'} onClick={() => setD({ ...d, direction: 'CREDIT' })}>{t('bankRules.moneyIn', 'Money in')}</Chip>
            <Chip active={d.direction === 'ANY'} onClick={() => setD({ ...d, direction: 'ANY' })}>{t('bankRules.either', 'Either')}</Chip>
          </div>
        </div>
        <div>
          <FieldLabel>{t('bankRules.account', 'Account')}</FieldLabel>
          <select value={d.account_id} onChange={e => setD({ ...d, account_id: e.target.value })} className={inputCls}>
            <option value="">{t('bankRules.anyAccount', 'Any account')}</option>
            {accounts.map(a => <option key={a.id} value={a.id}>{a.account_name}</option>)}
          </select>
        </div>
        <div className="md:col-span-2">
          <FieldLabel>{t('bankRules.renameOptional', 'Show merchant as (optional)')}</FieldLabel>
          <input value={d.set_merchant_name} onChange={e => setD({ ...d, set_merchant_name: e.target.value })} placeholder="Massy Stores" className={inputCls} />
        </div>
      </div>

      {showPreview && (
        <div className="rounded-xl bg-slate-900/50 border border-slate-700 p-3">
          <p className="text-sm text-slate-200">
            {t('bankRules.previewCount', 'Matches {{count}} uncategorised transaction(s) already imported', { count: preview.count })}
          </p>
          {preview.samples.length > 0 && (
            <ul className="mt-2 space-y-1">
              {preview.samples.map(s => (
                <li key={s.id} className="flex justify-between gap-3 text-xs text-slate-400">
                  <span className="truncate">{fmtDate(s.transaction_date)} · {s.merchant_name ?? s.description}</span>
                  <span className="font-mono shrink-0">{fmtTTD(s.amount)}</span>
                </li>
              ))}
            </ul>
          )}
          {!d.id && preview.count > 0 && (
            <label className="flex items-center gap-2 mt-3 text-sm text-slate-200">
              <input type="checkbox" checked={applyExisting} onChange={e => setApplyExisting(e.target.checked)} className="accent-amber-500 w-4 h-4" />
              {t('bankRules.applyExisting', 'Also file these {{count}} now', { count: preview.count })}
            </label>
          )}
        </div>
      )}

      {error && <p className="text-sm text-red-400">{error}</p>}

      <div className="flex justify-end gap-2">
        <button onClick={onCancel} className="px-4 py-2 text-sm text-slate-400 hover:text-white">{t('common.cancel', 'Cancel')}</button>
        <button onClick={save} disabled={saving || d.pattern.trim().length < 2} className="px-4 py-2 rounded-lg bg-gold-500 hover:bg-gold-400 disabled:opacity-40 text-slate-950 text-sm font-semibold">
          {saving ? t('quick.saving', 'Saving…') : t('bankRules.save', 'Save rule')}
        </button>
      </div>
    </div>
  )
}
