import { useState } from 'react'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import { useTranslation } from 'react-i18next'
import { CalendarCheck, CalendarX, ListChecks, Pause, Pencil, Play, Plus, RefreshCw, Trash2 } from 'lucide-react'
import { CATEGORIES, FREQUENCIES, plannerApi, shortDay, type Category, type Frequency, type Obligation } from '../../api/planner'
import { localISODate } from '../../lib/prefs'
import Sheet, { Chip, FieldLabel, inputCls } from '../quick/Sheet'
import { categoryLabel, frequencyLabel, partyShort } from './labels'
import { PartySelect } from './PartySelect'

// Obligations — recurring deadlines no other module holds (statements, tax filings, bills,
// renewals). Each is mirrored to the "JAG Planner" Google calendar once that is linked.

const btnPrimary = 'px-4 py-2 rounded-lg bg-gold-500 hover:bg-gold-400 text-slate-900 text-sm font-semibold disabled:opacity-50'
const btnGhost = 'px-3 py-2 rounded-lg border border-slate-600 text-slate-200 hover:bg-slate-700 text-sm flex items-center gap-1.5 disabled:opacity-50'

function ObligationSheet({ existing, onClose, onSaved }: { existing: Obligation | null; onClose: () => void; onSaved: () => void }) {
  const { t } = useTranslation()
  const [title, setTitle] = useState(existing?.title ?? '')
  const [category, setCategory] = useState<Category>(existing?.category ?? 'BILL')
  const [frequency, setFrequency] = useState<Frequency>(existing?.frequency ?? 'MONTHLY')
  const [anchor, setAnchor] = useState(existing?.anchor_date ?? localISODate())
  const [end, setEnd] = useState(existing?.end_date ?? '')
  const [party, setParty] = useState<string | null>(existing?.party_id ?? null)
  const [notes, setNotes] = useState(existing?.notes ?? '')
  const [busy, setBusy] = useState(false)
  const day = Number(anchor.slice(8, 10))
  const dayProblem = frequency !== 'ONCE' && day > 28
  const endProblem = !!end && end < anchor
  const save = async () => {
    setBusy(true)
    const body = { title: title.trim(), category, frequency, anchor_date: anchor, end_date: end || null, party_id: party, notes: notes.trim() || null }
    try {
      if (existing) await plannerApi.updateObligation(existing.id, body)
      else await plannerApi.createObligation(body)
      onSaved(); onClose()
    } catch (e) { alert((e as Error).message) } finally { setBusy(false) }
  }
  return (
    <Sheet title={existing ? t('planner.editObligation', 'Edit obligation') : t('planner.newObligation', 'New obligation')} onClose={onClose}
      footer={<div className="flex justify-end"><button className={btnPrimary} disabled={busy || !title.trim() || !anchor || dayProblem || endProblem} onClick={save}>{t('common.save', 'Save')}</button></div>}>
      <div className="space-y-4">
        <div>
          <FieldLabel>{t('planner.what', 'What')}</FieldLabel>
          <input autoFocus value={title} onChange={e => setTitle(e.target.value)} maxLength={200} className={inputCls}
            placeholder={t('planner.obligationPlaceholder', 'e.g. Landlord Business Surcharge')} />
        </div>
        <div>
          <FieldLabel>{t('planner.kind', 'Kind')}</FieldLabel>
          <div className="flex flex-wrap gap-1.5">{CATEGORIES.map(c => <Chip key={c} active={category === c} onClick={() => setCategory(c)}>{categoryLabel(t, c)}</Chip>)}</div>
        </div>
        <div>
          <FieldLabel>{t('planner.repeats', 'Repeats')}</FieldLabel>
          <div className="flex flex-wrap gap-1.5">{FREQUENCIES.map(f => <Chip key={f} active={frequency === f} onClick={() => setFrequency(f)}>{frequencyLabel(t, f)}</Chip>)}</div>
        </div>
        <div className="grid grid-cols-2 gap-3">
          <div>
            <FieldLabel>{frequency === 'ONCE' ? t('planner.dueOn', 'Due on') : t('planner.firstDue', 'First due')}</FieldLabel>
            <input type="date" value={anchor} onChange={e => setAnchor(e.target.value)} className={inputCls} />
          </div>
          {frequency !== 'ONCE' && (
            <div>
              <FieldLabel>{t('planner.until', 'Until (optional)')}</FieldLabel>
              <input type="date" value={end} onChange={e => setEnd(e.target.value)} className={inputCls} />
            </div>
          )}
        </div>
        {dayProblem && <p className="text-xs text-amber-300">{t('planner.dayRule', 'Pick a day from 1 to 28 for something that repeats — every month has those days.')}</p>}
        {endProblem && <p className="text-xs text-amber-300">{t('planner.endRule', 'The end date must be after the first due date.')}</p>}
        <div>
          <FieldLabel>{t('planner.whose', 'Whose')}</FieldLabel>
          <PartySelect value={party} onChange={setParty} noneLabel={t('planner.anyone', '— not tied to one —')} />
        </div>
        <div>
          <FieldLabel>{t('planner.notes', 'Notes (optional)')}</FieldLabel>
          <textarea value={notes} onChange={e => setNotes(e.target.value)} rows={2} maxLength={1000} className={inputCls}
            placeholder={t('planner.notesHint', 'Where to file it, account number, who to call…')} />
        </div>
      </div>
    </Sheet>
  )
}

export default function ObligationsPanel() {
  const { t } = useTranslation()
  const qc = useQueryClient()
  const { data, isLoading, error } = useQuery({ queryKey: ['planner', 'obligations'], queryFn: plannerApi.obligations })
  const refresh = () => qc.invalidateQueries({ queryKey: ['planner'] })
  const [editing, setEditing] = useState<Obligation | null | 'new'>(null)
  const [busy, setBusy] = useState(false)
  const run = async (fn: () => Promise<unknown>, done?: (r: unknown) => void) => {
    setBusy(true)
    try { const r = await fn(); done?.(r); refresh() } catch (e) { alert((e as Error).message) } finally { setBusy(false) }
  }

  const checklist = () => run(() => plannerApi.statementChecklist(5), r => {
    const res = r as { created: number; first_due: string }
    alert(res.created === 0
      ? t('planner.checklistNone', 'Every active Finance account already has a statement line.')
      : t('planner.checklistMade', 'Added {{n}} monthly statement lines, first due {{date}}.', { n: res.created, date: shortDay(res.first_due) }))
  })
  const syncAll = () => run(() => plannerApi.syncAll(), r => {
    const res = r as { synced: number; failed: number }
    alert(t('planner.synced', 'Sent {{n}} to Google Calendar. Failed: {{f}}.', { n: res.synced, f: res.failed }))
  })

  const list = data?.obligations ?? []
  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center gap-2">
        <button onClick={() => setEditing('new')} className={`${btnPrimary} flex items-center gap-1`}><Plus className="w-4 h-4" /> {t('planner.addObligation', 'Obligation')}</button>
        <button onClick={checklist} disabled={busy} className={btnGhost} title={t('planner.checklistHint', 'One monthly statement reminder (on the 5th) for each active bank, investment and loan account in Finance')}>
          <ListChecks className="w-4 h-4" /> {t('planner.statementChecklist', 'Statement checklist')}
        </button>
        {data?.calendar_configured && (
          <button onClick={syncAll} disabled={busy} className={btnGhost}><RefreshCw className="w-4 h-4" /> {t('planner.syncGoogle', 'Send all to Google')}</button>
        )}
      </div>
      {data && !data.calendar_configured && (
        <p className="text-xs text-slate-500">{t('planner.calNotLinkedObl', 'Google Calendar is not linked yet — these stay in JAG only until it is.')}</p>
      )}
      {isLoading && <p className="text-slate-400 text-sm">{t('common.loading', 'Loading…')}</p>}
      {error && <p className="text-red-300 text-sm">{(error as Error).message}</p>}
      {data && list.length === 0 && (
        <div className="text-center py-10 text-slate-400 text-sm">
          <p>{t('planner.noObligations', 'Nothing here yet.')}</p>
          <p className="text-xs text-slate-500 mt-1">{t('planner.noObligationsHint', 'Start with the statement checklist, then add tax filings, bills and renewals.')}</p>
        </div>
      )}
      {CATEGORIES.map(cat => {
        const rows = list.filter(o => o.category === cat)
        if (rows.length === 0) return null
        return (
          <div key={cat}>
            <h2 className="text-xs font-semibold uppercase tracking-wider text-slate-400 mb-2">{categoryLabel(t, cat)} · {rows.length}</h2>
            <ul className="bg-slate-800/60 border border-slate-700 rounded-xl divide-y divide-slate-700/60">
              {rows.map(o => {
                const party = partyShort(o.party_id)
                return (
                  <li key={o.id} className={`flex items-center gap-3 px-4 py-2.5 ${o.is_active ? '' : 'opacity-50'}`}>
                    <div className="min-w-0 flex-1">
                      <div className="text-sm text-slate-100 truncate">{o.title}</div>
                      <div className="text-[11px] text-slate-500 flex flex-wrap gap-x-1.5">
                        <span>{frequencyLabel(t, o.frequency)}</span>
                        {o.is_active && o.next_due && <span>· {t('planner.next', 'next')} {shortDay(o.next_due)}</span>}
                        {!o.is_active && <span>· {t('planner.paused', 'paused')}</span>}
                        {party && <span>· {party}</span>}
                      </div>
                    </div>
                    {data?.calendar_configured && (o.gcal_error
                      ? <span title={o.gcal_error}><CalendarX className="w-4 h-4 text-red-400" /></span>
                      : o.gcal_event_id ? <span title={t('planner.inGoogle', 'In Google Calendar')}><CalendarCheck className="w-4 h-4 text-emerald-400" /></span> : null)}
                    <button onClick={() => setEditing(o)} className="p-1.5 text-slate-400 hover:text-white" aria-label={t('common.edit', 'Edit')}><Pencil className="w-4 h-4" /></button>
                    <button onClick={() => run(() => plannerApi.updateObligation(o.id, { is_active: !o.is_active }))} disabled={busy}
                      className="p-1.5 text-slate-400 hover:text-white" aria-label={o.is_active ? t('planner.pause', 'Pause') : t('planner.resume', 'Resume')}>
                      {o.is_active ? <Pause className="w-4 h-4" /> : <Play className="w-4 h-4" />}
                    </button>
                    <button onClick={() => confirm(t('planner.deleteObligationQ', 'Delete "{{title}}" and its ticks?', { title: o.title })) && run(() => plannerApi.deleteObligation(o.id))}
                      disabled={busy} className="p-1.5 text-slate-500 hover:text-red-300" aria-label={t('common.delete', 'Delete')}><Trash2 className="w-4 h-4" /></button>
                  </li>
                )
              })}
            </ul>
          </div>
        )
      })}
      {editing && <ObligationSheet existing={editing === 'new' ? null : editing} onClose={() => setEditing(null)} onSaved={refresh} />}
    </div>
  )
}
