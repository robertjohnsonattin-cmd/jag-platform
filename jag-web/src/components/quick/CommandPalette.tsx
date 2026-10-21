import { useEffect, useMemo, useRef, useState } from 'react'
import { useNavigate } from 'react-router-dom'
import { useTranslation } from 'react-i18next'
import type { LucideIcon } from 'lucide-react'
import { Search, CornerDownLeft, Clock, ArrowRight } from 'lucide-react'
import { MODULES, SECTIONS } from '../../lib/modules'
import { getPref, setPref } from '../../lib/prefs'
import { NEW_ITEMS, type QuickActionsApiLike } from './types'

// Ctrl+K / "/" — jump anywhere or start any entry by typing a few letters,
// Linear/Notion style. With 22 modules and ~40 sub-tabs, the sidebar alone
// meant 2–4 clicks plus remembering where something lives.

interface Item {
  id: string
  group: 'recent' | 'actions' | 'pages' | 'sections'
  icon: LucideIcon
  label: string
  context?: string
  haystack: string
  shortcut?: string
  run: () => void
}

const RECENT_KEY = 'palette.recent'

export default function CommandPalette({ onClose, actions }: { onClose: () => void; actions: QuickActionsApiLike }) {
  const { t } = useTranslation()
  const navigate = useNavigate()
  const [query, setQuery] = useState('')
  const [cursor, setCursor] = useState(0)
  const inputRef = useRef<HTMLInputElement>(null)
  const listRef = useRef<HTMLDivElement>(null)

  useEffect(() => { inputRef.current?.focus() }, [])

  const go = (to: string) => {
    const recent = getPref<string[]>(RECENT_KEY, []).filter(r => r !== to)
    setPref(RECENT_KEY, [to, ...recent].slice(0, 5))
    onClose()
    navigate(to)
  }

  const all: Item[] = useMemo(() => {
    const items: Item[] = []
    for (const a of NEW_ITEMS) {
      const label = t(a.labelKey, a.label)
      items.push({
        id: `action:${a.id}`, group: 'actions', icon: a.icon,
        label: `${t('palette.new', 'New')}: ${label}`,
        context: t(a.hintKey, a.hint),
        haystack: `new add record ${label} ${a.label} ${a.hint}`.toLowerCase(),
        shortcut: a.shortcut,
        run: () => { onClose(); a.run(actions, navigate) },
      })
    }
    for (const m of MODULES) {
      const label = t(m.key)
      items.push({
        id: `page:${m.to}`, group: 'pages', icon: m.icon, label,
        haystack: `${label} ${m.to.slice(1)} ${m.keywords ?? ''}`.toLowerCase(),
        run: () => go(m.to),
      })
    }
    for (const s of SECTIONS) {
      const label = t(s.key)
      const mod = MODULES.find(m => m.key === s.module)
      items.push({
        id: `section:${s.to}`, group: 'sections', icon: mod?.icon ?? ArrowRight, label,
        context: t(s.module),
        haystack: `${label} ${t(s.module)} ${s.keywords ?? ''}`.toLowerCase(),
        run: () => go(s.to),
      })
    }
    return items
  }, [t]) // eslint-disable-line react-hooks/exhaustive-deps

  const results: Item[] = useMemo(() => {
    const q = query.trim().toLowerCase()
    if (!q) {
      const recent = getPref<string[]>(RECENT_KEY, [])
        .map(to => all.find(i => i.id === `page:${to}` || i.id === `section:${to}`))
        .filter((i): i is Item => !!i)
        .map(i => ({ ...i, id: `recent:${i.id}`, group: 'recent' as const, icon: Clock }))
      return [...recent, ...all.filter(i => i.group === 'actions'), ...all.filter(i => i.group === 'pages')]
    }
    const tokens = q.split(/\s+/)
    const scored = all
      .filter(i => tokens.every(tok => i.haystack.includes(tok)))
      .map(i => {
        const l = i.label.toLowerCase()
        const score = (l.startsWith(q) ? 0 : l.includes(q) ? 1 : 2) + (i.group === 'actions' ? 0 : i.group === 'pages' ? 0.1 : 0.2)
        return { i, score }
      })
      .sort((a, b) => a.score - b.score)
    return scored.map(s => s.i).slice(0, 30)
  }, [query, all])

  useEffect(() => {
    listRef.current?.querySelector(`[data-idx="${cursor}"]`)?.scrollIntoView({ block: 'nearest' })
  }, [cursor])

  const onKey = (e: React.KeyboardEvent) => {
    if (e.key === 'ArrowDown') { e.preventDefault(); setCursor(c => Math.min(c + 1, results.length - 1)) }
    else if (e.key === 'ArrowUp') { e.preventDefault(); setCursor(c => Math.max(c - 1, 0)) }
    else if (e.key === 'Enter') { e.preventDefault(); results[cursor]?.run() }
    else if (e.key === 'Escape') { e.preventDefault(); onClose() }
  }

  const groupLabel: Record<Item['group'], string> = {
    recent: t('palette.recent', 'Recent'),
    actions: t('palette.actions', 'Add'),
    pages: t('palette.pages', 'Go to'),
    sections: t('palette.sections', 'Sections'),
  }

  return (
    <div className="fixed inset-0 z-[70] flex items-start justify-center sm:pt-[12vh]">
      <div className="absolute inset-0 bg-slate-950/70 backdrop-blur-sm" onClick={onClose} />
      <div role="dialog" aria-modal="true" aria-label={t('palette.title', 'Search')} className="jag-pop-in relative w-full sm:max-w-xl h-full sm:h-auto sm:max-h-[70vh] flex flex-col bg-slate-800 sm:border border-slate-700 sm:rounded-2xl shadow-2xl shadow-black/50 overflow-hidden">
        <div className="flex items-center gap-3 px-4 border-b border-slate-700">
          <Search className="w-5 h-5 text-slate-400 shrink-0" />
          <input
            ref={inputRef}
            value={query}
            onChange={e => { setQuery(e.target.value); setCursor(0) }}
            onKeyDown={onKey}
            placeholder={t('palette.placeholder', 'Search pages, or type "expense", "rent"…')}
            className="flex-1 bg-transparent py-4 text-base text-slate-50 placeholder:text-slate-500 focus:outline-none"
            enterKeyHint="go"
          />
          <button onClick={onClose} className="text-xs text-slate-400 border border-slate-600 rounded px-1.5 py-0.5 hover:text-white">Esc</button>
        </div>
        <div ref={listRef} className="overflow-y-auto flex-1 py-2">
          {results.length === 0 && (
            <p className="px-4 py-8 text-center text-sm text-slate-400">{t('palette.noResults', 'Nothing matches “{{q}}”', { q: query })}</p>
          )}
          {results.map((item, idx) => {
            const Icon = item.icon
            const header = idx === 0 || results[idx - 1].group !== item.group ? groupLabel[item.group] : null
            return (
              <div key={item.id}>
                {header && <p className="px-4 pt-3 pb-1 text-[10px] font-semibold uppercase tracking-widest text-slate-500">{header}</p>}
                <button
                  data-idx={idx}
                  onMouseMove={() => setCursor(idx)}
                  onClick={() => item.run()}
                  className={`w-full flex items-center gap-3 px-4 py-2.5 text-left min-h-[44px] ${idx === cursor ? 'bg-slate-700/70' : ''}`}
                >
                  <Icon className={`w-4 h-4 shrink-0 ${item.group === 'actions' ? 'text-gold-400' : 'text-slate-400'}`} />
                  <span className="flex-1 min-w-0 truncate text-sm text-slate-100">
                    {item.label}
                    {item.context && <span className="text-slate-500"> · {item.context}</span>}
                  </span>
                  {item.shortcut && <kbd className="hidden sm:inline text-[10px] text-slate-500 border border-slate-600 rounded px-1.5 py-0.5">{item.shortcut}</kbd>}
                  {idx === cursor && <CornerDownLeft className="hidden sm:block w-3.5 h-3.5 text-slate-500" />}
                </button>
              </div>
            )
          })}
        </div>
        <div className="hidden sm:flex items-center gap-4 px-4 py-2 border-t border-slate-700 text-[11px] text-slate-500">
          <span>↑↓ {t('palette.navigate', 'move')}</span>
          <span>↵ {t('palette.open', 'open')}</span>
          <span className="ml-auto">{t('palette.shortcuts', 'Shortcuts: E expense · R rent · N new · / search')}</span>
        </div>
      </div>
    </div>
  )
}
