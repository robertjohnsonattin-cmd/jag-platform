import { useCallback, useEffect, useState, type ReactNode } from 'react'
import { useLocation, useNavigate } from 'react-router-dom'
import { useTranslation } from 'react-i18next'
import QuickExpenseDialog from './QuickExpenseDialog'
import QuickRentDialog from './QuickRentDialog'
import CommandPalette from './CommandPalette'
import Sheet from './Sheet'
import { NEW_ITEMS, type QuickActionsApiLike } from './types'
import { QuickActionsContext as Ctx } from './context'

// App-wide entry points: "+ New" menu, Ctrl+K palette, and the two quick-entry
// sheets. Mounted once in AppShell; any component can open them via
// useQuickActions() (the Today panel does, for "record this rent").

type QuickActionsApi = QuickActionsApiLike

type Open =
  | { kind: 'none' }
  | { kind: 'expense' }
  | { kind: 'rent'; id?: string }
  | { kind: 'palette' }
  | { kind: 'new' }

function isTyping(el: EventTarget | null): boolean {
  if (!(el instanceof HTMLElement)) return false
  const tag = el.tagName
  return tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || el.isContentEditable
}

export function QuickActionsProvider({ children }: { children: ReactNode }) {
  const [open, setOpen] = useState<Open>({ kind: 'none' })
  const navigate = useNavigate()
  const close = useCallback(() => setOpen({ kind: 'none' }), [])

  const api: QuickActionsApi = {
    openExpense: () => setOpen({ kind: 'expense' }),
    openRent: (id?: string) => setOpen({ kind: 'rent', id }),
    openPalette: () => setOpen({ kind: 'palette' }),
    openNewMenu: () => setOpen({ kind: 'new' }),
  }

  // Home-screen app shortcuts (manifest.webmanifest) land on
  // /dashboard?quick=expense|rent|search — open the sheet, then drop the param
  // so a refresh doesn't reopen it.
  const location = useLocation()
  useEffect(() => {
    const params = new URLSearchParams(location.search)
    const q = params.get('quick')
    if (!q) return
    // Syncing from the URL (an external input), not deriving state.
    // eslint-disable-next-line react-hooks/set-state-in-effect
    if (q === 'expense') setOpen({ kind: 'expense' })
    else if (q === 'rent') setOpen({ kind: 'rent' })
    else if (q === 'search') setOpen({ kind: 'palette' })
    params.delete('quick')
    const rest = params.toString()
    navigate(`${location.pathname}${rest ? `?${rest}` : ''}`, { replace: true })
  }, [location.search]) // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'k') {
        e.preventDefault()
        setOpen(o => (o.kind === 'palette' ? { kind: 'none' } : { kind: 'palette' }))
        return
      }
      // Single-key shortcuts only when nothing else has focus or is open.
      if (e.ctrlKey || e.metaKey || e.altKey || isTyping(e.target)) return
      if (document.querySelector('[role="dialog"], .fixed.inset-0')) return
      const k = e.key.toLowerCase()
      if (k === '/') { e.preventDefault(); setOpen({ kind: 'palette' }) }
      else if (k === 'e') { e.preventDefault(); setOpen({ kind: 'expense' }) }
      else if (k === 'r') { e.preventDefault(); setOpen({ kind: 'rent' }) }
      else if (k === 'n') { e.preventDefault(); setOpen({ kind: 'new' }) }
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [])

  return (
    <Ctx.Provider value={api}>
      {children}
      {open.kind === 'expense' && <QuickExpenseDialog onClose={close} />}
      {open.kind === 'rent' && <QuickRentDialog initialId={open.id} onClose={close} />}
      {open.kind === 'palette' && <CommandPalette onClose={close} actions={api} />}
      {open.kind === 'new' && <NewMenu onClose={close} actions={api} navigate={navigate} />}
    </Ctx.Provider>
  )
}

function NewMenu({ onClose, actions, navigate }: { onClose: () => void; actions: QuickActionsApi; navigate: (to: string) => void }) {
  const { t } = useTranslation()
  return (
    <Sheet title={t('quick.new.title', 'Add something')} onClose={onClose}>
      <div className="grid grid-cols-1 sm:grid-cols-2 gap-2 pb-1">
        {NEW_ITEMS.map(item => {
          const Icon = item.icon
          const primary = item.id === 'expense' || item.id === 'rent'
          return (
            <button
              key={item.id}
              onClick={() => { onClose(); item.run(actions, navigate) }}
              className={`flex items-center gap-3 rounded-xl px-3 py-3 text-left border transition-colors min-h-[60px] ${
                primary
                  ? 'bg-gold-500/10 border-gold-500/30 hover:bg-gold-500/20'
                  : 'bg-slate-900/40 border-slate-700/60 hover:bg-slate-700/50'
              }`}
            >
              <span className={`w-9 h-9 rounded-lg flex items-center justify-center shrink-0 ${primary ? 'bg-gold-500/20 text-gold-300' : 'bg-slate-700/60 text-slate-300'}`}>
                <Icon className="w-[18px] h-[18px]" />
              </span>
              <span className="min-w-0 flex-1">
                <span className="block text-sm font-medium text-slate-100">{t(item.labelKey, item.label)}</span>
                <span className="block text-xs text-slate-400 truncate">{t(item.hintKey, item.hint)}</span>
              </span>
              {item.shortcut && <kbd className="hidden sm:inline text-[10px] text-slate-500 border border-slate-600 rounded px-1.5 py-0.5">{item.shortcut}</kbd>}
            </button>
          )
        })}
      </div>
    </Sheet>
  )
}
