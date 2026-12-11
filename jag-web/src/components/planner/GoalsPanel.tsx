import { useState } from 'react'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import { useTranslation } from 'react-i18next'
import { Check, Plus, Trash2 } from 'lucide-react'
import { LIFE_AREAS, plannerApi, type Goal, type LifeArea, type Target } from '../../api/planner'
import { localISODate } from '../../lib/prefs'
import Sheet, { Chip, FieldLabel, inputCls } from '../quick/Sheet'
import { lifeAreaLabel, partyShort } from './labels'
import { PartySelect } from './PartySelect'

// Goals — yearly goals by life area, each broken into quarterly targets (tick, or a number to reach).

const btnPrimary = 'px-4 py-2 rounded-lg bg-gold-500 hover:bg-gold-400 text-slate-900 text-sm font-semibold disabled:opacity-50'

function GoalSheet({ year, onClose, onSaved }: { year: number; onClose: () => void; onSaved: () => void }) {
  const { t } = useTranslation()
  const [area, setArea] = useState<LifeArea>('BUSINESS')
  const [title, setTitle] = useState('')
  const [party, setParty] = useState<string | null>(null)
  const [why, setWhy] = useState('')
  const [busy, setBusy] = useState(false)
  const save = async () => {
    setBusy(true)
    try {
      await plannerApi.createGoal({ year, life_area: area, title: title.trim(), party_id: party, why: why.trim() || null })
      onSaved(); onClose()
    } catch (e) { alert((e as Error).message) } finally { setBusy(false) }
  }
  return (
    <Sheet title={t('planner.newGoal', 'New goal for {{year}}', { year })} onClose={onClose}
      footer={<div className="flex justify-end"><button className={btnPrimary} disabled={busy || !title.trim()} onClick={save}>{t('common.save', 'Save')}</button></div>}>
      <div className="space-y-4">
        <div>
          <FieldLabel>{t('planner.lifeArea', 'Life area')}</FieldLabel>
          <div className="flex flex-wrap gap-1.5">
            {LIFE_AREAS.map(a => <Chip key={a} active={area === a} onClick={() => setArea(a)}>{lifeAreaLabel(t, a)}</Chip>)}
          </div>
        </div>
        <div>
          <FieldLabel>{t('planner.goal', 'Goal')}</FieldLabel>
          <input autoFocus value={title} onChange={e => setTitle(e.target.value)} maxLength={200} className={inputCls}
            placeholder={t('planner.goalPlaceholder', 'e.g. Fill every vacant unit')} />
        </div>
        <div>
          <FieldLabel>{t('planner.whose', 'Whose')}</FieldLabel>
          <PartySelect value={party} onChange={setParty} noneLabel={t('planner.anyone', '— not tied to one —')} />
        </div>
        <div>
          <FieldLabel>{t('planner.why', 'Why it matters (optional)')}</FieldLabel>
          <textarea value={why} onChange={e => setWhy(e.target.value)} rows={2} maxLength={1000} className={inputCls} />
        </div>
      </div>
    </Sheet>
  )
}

function TargetSheet({ goal, defaultQuarter, onClose, onSaved }: { goal: Goal; defaultQuarter: number; onClose: () => void; onSaved: () => void }) {
  const { t } = useTranslation()
  const [quarter, setQuarter] = useState(defaultQuarter)
  const [title, setTitle] = useState('')
  const [target, setTarget] = useState('')
  const [current, setCurrent] = useState('')
  const [unit, setUnit] = useState('')
  const [busy, setBusy] = useState(false)
  const num = (s: string) => (s.trim() === '' ? null : Number(s))
  const bad = (target !== '' && !(Number(target) > 0)) || (current !== '' && !(Number(current) >= 0))
  const save = async () => {
    setBusy(true)
    try {
      await plannerApi.addTarget(goal.id, { quarter, title: title.trim(), target_value: num(target), current_value: num(current), unit: unit.trim() || null })
      onSaved(); onClose()
    } catch (e) { alert((e as Error).message) } finally { setBusy(false) }
  }
  return (
    <Sheet title={t('planner.newTarget', 'Quarterly target')} subtitle={goal.title} onClose={onClose}
      footer={<div className="flex justify-end"><button className={btnPrimary} disabled={busy || !title.trim() || bad} onClick={save}>{t('common.save', 'Save')}</button></div>}>
      <div className="space-y-4">
        <div>
          <FieldLabel>{t('planner.quarter', 'Quarter')}</FieldLabel>
          <div className="flex gap-1.5">{[1, 2, 3, 4].map(q => <Chip key={q} active={quarter === q} onClick={() => setQuarter(q)}>Q{q}</Chip>)}</div>
        </div>
        <div>
          <FieldLabel>{t('planner.target', 'Target')}</FieldLabel>
          <input autoFocus value={title} onChange={e => setTitle(e.target.value)} maxLength={300} className={inputCls}
            placeholder={t('planner.targetPlaceholder', 'e.g. Units 3 and 4 let')} />
        </div>
        <div>
          <FieldLabel>{t('planner.numberOptional', 'A number to reach (optional)')}</FieldLabel>
          <div className="grid grid-cols-3 gap-2">
            <input inputMode="decimal" value={current} onChange={e => setCurrent(e.target.value)} className={inputCls} placeholder={t('planner.now', 'Now')} />
            <input inputMode="decimal" value={target} onChange={e => setTarget(e.target.value)} className={inputCls} placeholder={t('planner.goalNumber', 'Goal')} />
            <input value={unit} onChange={e => setUnit(e.target.value)} maxLength={30} className={inputCls} placeholder={t('planner.unit', 'Unit (TTD, kg…)')} />
          </div>
          <p className="text-[11px] text-slate-500 mt-1">{t('planner.numberHint', 'Leave empty for a simple tick-off target.')}</p>
        </div>
      </div>
    </Sheet>
  )
}

function TargetRow({ tg, onChanged }: { tg: Target; onChanged: () => void }) {
  const { t } = useTranslation()
  const goal = parseFloat(tg.target_value ?? '')
  const cur = parseFloat(tg.current_value ?? '0') || 0
  const run = async (fn: () => Promise<unknown>) => { try { await fn(); onChanged() } catch (e) { alert((e as Error).message) } }
  const update = () => {
    const v = prompt(t('planner.updateProgress', 'Where are you now?'), String(cur))
    if (v === null || v.trim() === '' || !(Number(v) >= 0)) return
    const n = Number(v)
    run(() => plannerApi.updateTarget(tg.id, { current_value: n, ...(goal > 0 && n >= goal ? { is_done: true } : {}) }))
  }
  return (
    <li className="flex items-center gap-2 py-1.5">
      <button onClick={() => run(() => plannerApi.updateTarget(tg.id, { is_done: !tg.is_done }))}
        className={`w-5 h-5 shrink-0 rounded border flex items-center justify-center ${tg.is_done ? 'bg-emerald-600 border-emerald-500 text-white' : 'border-slate-600 text-transparent'}`}
        aria-label={t('planner.markDone', 'Mark done')}>
        <Check className="w-3 h-3" />
      </button>
      <span className={`flex-1 text-sm min-w-0 truncate ${tg.is_done ? 'text-slate-500 line-through' : 'text-slate-200'}`}>{tg.title}</span>
      {goal > 0 && (
        <button onClick={update} className="text-xs text-gold-300 hover:underline shrink-0">
          {cur.toLocaleString()} / {goal.toLocaleString()} {tg.unit ?? ''}
        </button>
      )}
      <button onClick={() => confirm(t('planner.deleteTargetQ', 'Delete this target?')) && run(() => plannerApi.deleteTarget(tg.id))}
        className="p-1 text-slate-600 hover:text-red-300" aria-label={t('common.delete', 'Delete')}>
        <Trash2 className="w-3.5 h-3.5" />
      </button>
    </li>
  )
}

function GoalCard({ goal, quarterNow, onChanged }: { goal: Goal; quarterNow: number; onChanged: () => void }) {
  const { t } = useTranslation()
  const [adding, setAdding] = useState(false)
  const party = partyShort(goal.party_id)
  const run = async (fn: () => Promise<unknown>) => { try { await fn(); onChanged() } catch (e) { alert((e as Error).message) } }
  const done = goal.targets.filter(x => x.is_done).length
  return (
    <div className={`min-w-0 bg-slate-800/60 border border-slate-700 rounded-xl p-4 ${goal.status !== 'ACTIVE' ? 'opacity-60' : ''}`}>
      <div className="flex items-start justify-between gap-2">
        <div className="min-w-0">
          <div className="text-sm font-semibold text-slate-100">{goal.title}</div>
          <div className="text-[11px] text-slate-500 mt-0.5">
            {party && <>{party} · </>}
            {goal.targets.length > 0 && t('planner.targetsDone', '{{done}} of {{n}} targets done', { done, n: goal.targets.length })}
            {goal.status !== 'ACTIVE' && <> · {goal.status === 'DONE' ? t('planner.goalDone', 'Achieved') : t('planner.goalDropped', 'Dropped')}</>}
          </div>
          {goal.why && <p className="text-xs text-slate-400 mt-1">{goal.why}</p>}
        </div>
        <select value={goal.status} onChange={e => {
            const v = e.target.value
            if (v === 'DELETE') { if (confirm(t('planner.deleteGoalQ', 'Delete this goal and its targets?'))) run(() => plannerApi.deleteGoal(goal.id)) }
            else run(() => plannerApi.updateGoal(goal.id, { status: v as Goal['status'] }))
          }}
          className="bg-slate-900/60 border border-slate-700 rounded-lg px-2 py-1 text-xs text-slate-300">
          <option value="ACTIVE">{t('planner.goalActive', 'Active')}</option>
          <option value="DONE">{t('planner.goalDone', 'Achieved')}</option>
          <option value="DROPPED">{t('planner.goalDropped', 'Dropped')}</option>
          <option value="DELETE">{t('common.delete', 'Delete')}…</option>
        </select>
      </div>
      {[1, 2, 3, 4].map(q => {
        const list = goal.targets.filter(x => x.quarter === q)
        if (list.length === 0) return null
        return (
          <div key={q} className="mt-2">
            <div className={`text-[11px] font-semibold uppercase tracking-wide ${q === quarterNow ? 'text-gold-300' : 'text-slate-500'}`}>Q{q}</div>
            <ul>{list.map(tg => <TargetRow key={tg.id} tg={tg} onChanged={onChanged} />)}</ul>
          </div>
        )
      })}
      <button onClick={() => setAdding(true)} className="mt-2 text-xs text-gold-300 hover:underline flex items-center gap-1">
        <Plus className="w-3.5 h-3.5" /> {t('planner.addTarget', 'Add quarterly target')}
      </button>
      {adding && <TargetSheet goal={goal} defaultQuarter={quarterNow} onClose={() => setAdding(false)} onSaved={onChanged} />}
    </div>
  )
}

export default function GoalsPanel() {
  const { t } = useTranslation()
  const qc = useQueryClient()
  const today = localISODate()
  const thisYear = Number(today.slice(0, 4))
  // In December, default to planning next year.
  const [year, setYear] = useState(Number(today.slice(5, 7)) === 12 ? thisYear + 1 : thisYear)
  const [adding, setAdding] = useState(false)
  const { data, isLoading, error } = useQuery({ queryKey: ['planner', 'goals', year], queryFn: () => plannerApi.goals(year) })
  const refresh = () => qc.invalidateQueries({ queryKey: ['planner'] })
  const quarterNow = year === thisYear ? Math.floor((Number(today.slice(5, 7)) - 1) / 3) + 1 : 1

  return (
    <div className="space-y-4">
      <div className="flex items-center justify-between gap-2">
        <div className="flex gap-1.5">
          {[thisYear, thisYear + 1].map(y => <Chip key={y} active={year === y} onClick={() => setYear(y)}>{y}</Chip>)}
        </div>
        <button onClick={() => setAdding(true)} className={`${btnPrimary} flex items-center gap-1`}>
          <Plus className="w-4 h-4" /> {t('planner.addGoal', 'Goal')}
        </button>
      </div>
      {isLoading && <p className="text-slate-400 text-sm">{t('common.loading', 'Loading…')}</p>}
      {error && <p className="text-red-300 text-sm">{(error as Error).message}</p>}
      {data && data.goals.length === 0 && (
        <div className="text-center py-10 text-slate-400 text-sm">
          <p>{t('planner.noGoals', 'No goals for {{year}} yet.', { year })}</p>
          <p className="text-xs text-slate-500 mt-1">{t('planner.noGoalsHint', 'Start with one goal per life area that matters this year, then break each into quarterly targets.')}</p>
        </div>
      )}
      {data && LIFE_AREAS.map(area => {
        const list = data.goals.filter(g => g.life_area === area)
        if (list.length === 0) return null
        return (
          <div key={area}>
            <h2 className="text-xs font-semibold uppercase tracking-wider text-slate-400 mb-2">{lifeAreaLabel(t, area)}</h2>
            <div className="grid grid-cols-1 gap-3 md:grid-cols-2">
              {list.map(g => <GoalCard key={g.id} goal={g} quarterNow={quarterNow} onChanged={refresh} />)}
            </div>
          </div>
        )
      })}
      {adding && <GoalSheet year={year} onClose={() => setAdding(false)} onSaved={refresh} />}
    </div>
  )
}
