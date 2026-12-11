import { useState } from 'react'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import { useTranslation } from 'react-i18next'
import { CalendarDays, Check, ChevronLeft, ChevronRight, RotateCcw, SkipForward } from 'lucide-react'
import { addDaysISO, plannerApi, shortDay, type DueItem, type Week } from '../../api/planner'
import { inputCls } from '../quick/Sheet'
import { categoryLabel, lifeAreaLabel, partyShort, stateLabel, stateStyle } from './labels'

// This Week — the weekly review: top three, what's due (overdue + next 14 days),
// this quarter's goal targets, the week's Google Calendar appointments, notes.

function Card({ title, children, right }: { title: string; children: React.ReactNode; right?: React.ReactNode }) {
  return (
    <section className="min-w-0 bg-slate-800/60 border border-slate-700 rounded-xl p-4">
      <div className="flex items-center justify-between mb-3 gap-2">
        <h2 className="text-sm font-semibold text-slate-200">{title}</h2>
        {right}
      </div>
      {children}
    </section>
  )
}

export function DueRow({ item, onChanged }: { item: DueItem; onChanged: () => void }) {
  const { t } = useTranslation()
  const [busy, setBusy] = useState(false)
  const act = async (fn: () => Promise<unknown>) => {
    setBusy(true)
    try { await fn(); onChanged() } catch (e) { alert((e as Error).message) } finally { setBusy(false) }
  }
  const ticked = item.state === 'DONE' || item.state === 'SKIPPED'
  const party = partyShort(item.party_id)
  return (
    <li className="flex items-center gap-3 py-2 border-b border-slate-700/60 last:border-0">
      <div className="w-14 shrink-0 text-xs text-slate-400 leading-tight">{shortDay(item.due_date)}</div>
      <div className="min-w-0 flex-1">
        <div className={`text-sm line-clamp-2 break-words ${ticked ? 'text-slate-500 line-through' : 'text-slate-100'}`}>{item.title}</div>
        <div className="flex flex-wrap gap-1.5 mt-0.5 text-[11px] text-slate-500">
          <span>{categoryLabel(t, item.category)}</span>
          {party && <span>· {party}</span>}
          <span className={`px-1.5 rounded border ${stateStyle[item.state]}`}>{stateLabel(t, item.state)}</span>
        </div>
      </div>
      {ticked ? (
        <button disabled={busy} onClick={() => act(() => plannerApi.uncheck(item.obligation_id, item.due_date))}
          className="p-2 rounded-lg text-slate-400 hover:text-white hover:bg-slate-700" title={t('planner.undo', 'Undo')}>
          <RotateCcw className="w-4 h-4" />
        </button>
      ) : (
        <div className="flex gap-1">
          <button disabled={busy} onClick={() => act(() => plannerApi.check(item.obligation_id, item.due_date, 'SKIPPED'))}
            className="p-2 rounded-lg text-slate-400 hover:text-white hover:bg-slate-700" title={t('planner.skip', 'Skip this one')}>
            <SkipForward className="w-4 h-4" />
          </button>
          <button disabled={busy} onClick={() => act(() => plannerApi.check(item.obligation_id, item.due_date, 'DONE'))}
            aria-label={t('planner.done', 'Done')}
            className="px-2.5 sm:px-3 py-1.5 rounded-lg bg-emerald-600/80 hover:bg-emerald-600 text-white text-xs font-medium flex items-center gap-1">
            <Check className="w-4 h-4 sm:w-3.5 sm:h-3.5" /> <span className="hidden sm:inline">{t('planner.done', 'Done')}</span>
          </button>
        </div>
      )}
    </li>
  )
}

function FocusRow({ week, pos, onChanged }: { week: Week; pos: number; onChanged: () => void }) {
  const { t } = useTranslation()
  const cur = week.focus.find(f => f.position === pos)
  const [text, setText] = useState(cur?.title ?? '')   // parent remounts this row when the saved title changes
  const save = async () => {
    const v = text.trim()
    if (v === (cur?.title ?? '')) return
    if (!v) await plannerApi.clearFocus(week.week_start, pos)
    else await plannerApi.setFocus(week.week_start, pos, { title: v })
    onChanged()
  }
  const toggle = async () => {
    if (!cur) return
    await plannerApi.setFocus(week.week_start, pos, { title: cur.title, is_done: !cur.is_done })
    onChanged()
  }
  return (
    <div className="flex items-center gap-2">
      <button onClick={toggle} disabled={!cur}
        className={`w-6 h-6 shrink-0 rounded-full border flex items-center justify-center ${
          cur?.is_done ? 'bg-emerald-600 border-emerald-500 text-white' : 'border-slate-600 text-transparent'} disabled:opacity-40`}
        aria-label={t('planner.markDone', 'Mark done')}>
        <Check className="w-3.5 h-3.5" />
      </button>
      <input value={text} onChange={e => setText(e.target.value)} onBlur={save}
        onKeyDown={e => { if (e.key === 'Enter') (e.target as HTMLInputElement).blur() }}
        placeholder={t('planner.focusPlaceholder', 'Priority {{n}}', { n: pos })}
        className={`${inputCls} ${cur?.is_done ? 'line-through text-slate-500' : ''}`} maxLength={200} />
    </div>
  )
}

function WeekNotes({ week, onChanged }: { week: Week; onChanged: () => void }) {
  const { t } = useTranslation()
  const [notes, setNotes] = useState(week.notes ?? '')   // parent remounts this when the saved notes change
  const save = async () => {
    if (notes === (week.notes ?? '')) return
    await plannerApi.saveWeek(week.week_start, { notes: notes || null })
    onChanged()
  }
  return (
    <Card title={t('planner.weekNotes', 'Notes for the week')}>
      <textarea value={notes} onChange={e => setNotes(e.target.value)} onBlur={save} rows={3} maxLength={4000}
        placeholder={t('planner.notesPlaceholder', 'What went well, what to change next week…')} className={inputCls} />
    </Card>
  )
}

export default function WeekPanel() {
  const { t } = useTranslation()
  const qc = useQueryClient()
  const [weekStart, setWeekStart] = useState<string | undefined>(undefined)
  const { data: week, isLoading, error } = useQuery({
    queryKey: ['planner', 'week', weekStart ?? 'current'],
    queryFn: () => plannerApi.week(weekStart),
  })
  const refresh = () => qc.invalidateQueries({ queryKey: ['planner'] })

  if (isLoading) return <p className="text-slate-400 text-sm">{t('common.loading', 'Loading…')}</p>
  if (error || !week) return <p className="text-red-300 text-sm">{(error as Error)?.message ?? 'Error'}</p>

  const overdue = week.due.filter(d => d.state === 'OVERDUE')
  const coming = week.due.filter(d => d.state !== 'OVERDUE')
  const isThisWeek = week.today >= week.week_start && week.today <= week.week_end
  const toggleReviewed = async () => {
    await plannerApi.saveWeek(week.week_start, { reviewed: !week.reviewed_at })
    refresh()
  }

  return (
    <div className="space-y-4">
      <div className="flex items-center justify-between gap-2">
        <div className="flex items-center gap-1">
          <button onClick={() => setWeekStart(addDaysISO(week.week_start, -7))} className="p-2 rounded-lg text-slate-400 hover:text-white hover:bg-slate-800" aria-label={t('planner.prevWeek', 'Previous week')}>
            <ChevronLeft className="w-4 h-4" />
          </button>
          <div className="text-sm text-slate-200 font-medium">{shortDay(week.week_start)} – {shortDay(week.week_end)}</div>
          <button onClick={() => setWeekStart(addDaysISO(week.week_start, 7))} className="p-2 rounded-lg text-slate-400 hover:text-white hover:bg-slate-800" aria-label={t('planner.nextWeek', 'Next week')}>
            <ChevronRight className="w-4 h-4" />
          </button>
          {!isThisWeek && (
            <button onClick={() => setWeekStart(undefined)} className="text-xs text-gold-300 hover:underline ml-1">{t('planner.thisWeek', 'This week')}</button>
          )}
        </div>
        <button onClick={toggleReviewed}
          className={`px-3 py-1.5 rounded-full text-xs font-medium border ${week.reviewed_at
            ? 'bg-emerald-500/15 border-emerald-500/50 text-emerald-300' : 'border-slate-600 text-slate-300 hover:text-white'}`}>
          {week.reviewed_at ? `✓ ${t('planner.reviewed', 'Reviewed')}` : t('planner.markReviewed', 'Mark week reviewed')}
        </button>
      </div>

      <div className="grid grid-cols-1 gap-4 lg:grid-cols-2">
        <Card title={t('planner.topThree', 'Top three this week')}>
          <div className="space-y-2">
            {[1, 2, 3].map(pos => (
              <FocusRow key={`${week.week_start}|${pos}|${week.focus.find(f => f.position === pos)?.title ?? ''}`} week={week} pos={pos} onChanged={refresh} />
            ))}
          </div>
        </Card>

        <Card title={t('planner.due', 'Due')} right={<span className="text-[11px] text-slate-500">{t('planner.dueHint', 'overdue + next 14 days')}</span>}>
          {week.due.length === 0 ? (
            <p className="text-sm text-slate-500">{t('planner.nothingDue', 'Nothing due. Add recurring items under Obligations.')}</p>
          ) : (
            <ul>
              {overdue.map(d => <DueRow key={`${d.obligation_id}|${d.due_date}`} item={d} onChanged={refresh} />)}
              {coming.map(d => <DueRow key={`${d.obligation_id}|${d.due_date}`} item={d} onChanged={refresh} />)}
            </ul>
          )}
        </Card>

        <Card title={t('planner.quarterTargets', 'Q{{q}} {{year}} targets', { q: week.quarter, year: week.year })}>
          {week.targets.length === 0 ? (
            <p className="text-sm text-slate-500">{t('planner.noTargets', 'No targets for this quarter yet. Add them under Goals.')}</p>
          ) : (
            <ul className="space-y-2.5">
              {week.targets.map(tg => {
                const goal = parseFloat(tg.target_value ?? '')
                const cur = parseFloat(tg.current_value ?? '0') || 0
                const pct = tg.is_done ? 100 : goal > 0 ? Math.min(100, Math.round((cur / goal) * 100)) : null
                return (
                  <li key={tg.id}>
                    <div className="flex justify-between gap-2 text-sm">
                      <span className={tg.is_done ? 'text-slate-500 line-through' : 'text-slate-100'}>{tg.title}</span>
                      <span className="text-xs text-slate-400 shrink-0">
                        {goal > 0 ? `${cur.toLocaleString()} / ${goal.toLocaleString()} ${tg.unit ?? ''}` : tg.is_done ? '✓' : ''}
                      </span>
                    </div>
                    <div className="text-[11px] text-slate-500">{lifeAreaLabel(t, tg.life_area)} · {tg.goal_title}</div>
                    {pct !== null && (
                      <div className="h-1.5 bg-slate-700 rounded-full mt-1 overflow-hidden">
                        <div className={`h-full ${tg.is_done ? 'bg-emerald-500' : 'bg-gold-500'}`} style={{ width: `${pct}%` }} />
                      </div>
                    )}
                  </li>
                )
              })}
            </ul>
          )}
        </Card>

        <Card title={t('planner.appointments', 'Appointments')} right={<CalendarDays className="w-4 h-4 text-slate-500" />}>
          {!week.calendar.configured ? (
            <p className="text-sm text-slate-500">{t('planner.calNotLinked', 'Google Calendar is not linked yet.')}</p>
          ) : week.calendar.ok === false ? (
            <p className="text-sm text-red-300">{t('planner.calError', 'Could not read Google Calendar')}: {week.calendar.error}</p>
          ) : week.calendar.events.length === 0 ? (
            <p className="text-sm text-slate-500">{t('planner.noAppointments', 'No appointments this week.')}</p>
          ) : (
            <ul className="space-y-1.5">
              {week.calendar.events.map(ev => (
                <li key={ev.id} className="flex gap-3 text-sm">
                  <span className="w-28 shrink-0 text-xs text-slate-400 pt-0.5">
                    {shortDay(ev.start.slice(0, 10))}{!ev.all_day && ` ${ev.start.slice(11, 16)}`}
                  </span>
                  <span className="text-slate-100">{ev.title}{ev.location && <span className="text-slate-500"> · {ev.location}</span>}</span>
                </li>
              ))}
            </ul>
          )}
        </Card>
      </div>

      <WeekNotes key={`${week.week_start}|${week.notes ?? ''}`} week={week} onChanged={refresh} />
    </div>
  )
}
