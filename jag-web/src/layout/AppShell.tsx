import { Suspense, useState } from 'react'
import { NavLink, Outlet } from 'react-router-dom'
import { useTranslation } from 'react-i18next'
import { Search, Plus, Star, Menu, X, LogOut, Languages, ChevronsLeft, ChevronsRight, LayoutDashboard, Building2, Landmark } from 'lucide-react'
import { useAuth } from '../auth/AuthProvider'
import i18n from '../i18n'
import NotificationBell from '../components/NotificationBell'
import { MODULES, NAV_GROUPS, type ModuleDef } from '../lib/modules'
import { getPref, setPref } from '../lib/prefs'
import { QuickActionsProvider } from '../components/quick/QuickActions'
import { useQuickActions } from '../components/quick/context'

// Layout (2026-10 UX pass):
//  • Desktop — grouped, icon-led sidebar (collapsible to an icon rail, with
//    user-pinned favourites on top) + a slim top bar holding search (Ctrl+K)
//    and the gold "+ New" button, so the two things you do most are never
//    more than one click away from any screen.
//  • Phone — top bar (logo, search, bell) + a bottom tab bar with a raised
//    centre "+" in thumb reach; the full module list lives in a drawer.

function usePins() {
  const [pins, setPins] = useState<string[]>(() => getPref<string[]>('nav.pins', []))
  const toggle = (to: string) => setPins(p => {
    const next = p.includes(to) ? p.filter(x => x !== to) : [...p, to]
    setPref('nav.pins', next)
    return next
  })
  return { pins, toggle }
}

function LangToggle({ compact = false }: { compact?: boolean }) {
  const { t } = useTranslation()
  const current = i18n.language
  const next = current === 'en' ? 'zh-CN' : 'en'
  const label = current === 'en' ? '中文' : 'EN'
  return (
    <button
      onClick={() => i18n.changeLanguage(next)}
      className="flex items-center gap-1.5 text-xs text-slate-400 hover:text-white transition-colors p-1.5 rounded-lg hover:bg-slate-700/60"
      title={t('common.language')}
    >
      <Languages className="w-4 h-4" />
      {!compact && label}
    </button>
  )
}

function NavItem({ m, collapsed, pinned, onTogglePin, onNavigate }: {
  m: ModuleDef; collapsed: boolean; pinned: boolean; onTogglePin: () => void; onNavigate?: () => void
}) {
  const { t } = useTranslation()
  const Icon = m.icon
  const label = t(m.key)
  return (
    <div className="group relative">
      <NavLink
        to={m.to}
        onClick={onNavigate}
        title={collapsed ? label : undefined}
        className={({ isActive }) =>
          `relative flex items-center gap-3 rounded-lg text-sm transition-colors ${collapsed ? 'justify-center h-10 w-10 mx-auto' : 'px-3 py-2 md:py-1.5 min-h-[40px] md:min-h-0'} ${
            isActive
              ? 'bg-slate-700/70 text-white font-medium'
              : 'text-slate-400 hover:bg-slate-700/40 hover:text-slate-100'
          }`
        }
      >
        {({ isActive }) => (
          <>
            {isActive && <span className="absolute left-0 top-1.5 bottom-1.5 w-0.5 rounded-full bg-gold-400" />}
            <Icon className={`w-[18px] h-[18px] shrink-0 ${isActive ? 'text-gold-300' : ''}`} />
            {!collapsed && <span className="truncate">{label}</span>}
          </>
        )}
      </NavLink>
      {!collapsed && (
        <button
          onClick={onTogglePin}
          className={`absolute right-1.5 top-1/2 -translate-y-1/2 p-1 rounded transition-opacity ${pinned ? 'opacity-100 text-gold-400' : 'opacity-0 group-hover:opacity-100 text-slate-500 hover:text-gold-300'} max-md:opacity-100`}
          aria-label={pinned ? t('shell.unpin', 'Unpin') : t('shell.pin', 'Pin to top')}
          title={pinned ? t('shell.unpin', 'Unpin') : t('shell.pin', 'Pin to top')}
        >
          <Star className="w-3.5 h-3.5" fill={pinned ? 'currentColor' : 'none'} />
        </button>
      )}
    </div>
  )
}

function SidebarNav({ collapsed, onNavigate }: { collapsed: boolean; onNavigate?: () => void }) {
  const { t } = useTranslation()
  const { pins, toggle } = usePins()
  const pinned = pins.map(to => MODULES.find(m => m.to === to)).filter((m): m is ModuleDef => !!m)

  return (
    <nav className={`flex-1 overflow-y-auto py-3 ${collapsed ? 'px-2' : 'px-3'} space-y-4`}>
      {pinned.length > 0 && (
        <div>
          {!collapsed && <p className="px-3 mb-1 text-[10px] font-semibold uppercase tracking-widest text-gold-500/80">{t('shell.pinned', 'Pinned')}</p>}
          <div className="space-y-0.5">
            {pinned.map(m => <NavItem key={`pin-${m.to}`} m={m} collapsed={collapsed} pinned onTogglePin={() => toggle(m.to)} onNavigate={onNavigate} />)}
          </div>
          {collapsed && <div className="mt-3 border-t border-slate-700/60" />}
        </div>
      )}
      {NAV_GROUPS.map(g => {
        const items = MODULES.filter(m => m.group === g.id)
        return (
          <div key={g.id}>
            {collapsed
              ? g.id !== 'overview' && <div className="mb-3 border-t border-slate-700/60" />
              : g.id !== 'overview' && <p className="px-3 mb-1 text-[10px] font-semibold uppercase tracking-widest text-slate-500">{t(g.key, g.fallback)}</p>}
            <div className="space-y-0.5">
              {items.map(m => <NavItem key={m.to} m={m} collapsed={collapsed} pinned={pins.includes(m.to)} onTogglePin={() => toggle(m.to)} onNavigate={onNavigate} />)}
            </div>
          </div>
        )
      })}
    </nav>
  )
}

function Brand({ collapsed = false }: { collapsed?: boolean }) {
  const { t } = useTranslation()
  return (
    <span className="flex items-center gap-2.5 min-w-0">
      <img src="/jag-logo.png" alt="JAG" className="w-7 h-7 rounded-md shrink-0 ring-1 ring-gold-500/40" />
      {!collapsed && (
        <span className="text-[13px] font-semibold tracking-[0.18em] uppercase truncate">
          <span className="text-gold-300">JAG</span> <span className="text-slate-300">{t('shell.holdings', 'Holdings')}</span>
        </span>
      )}
    </span>
  )
}

function ShellInner() {
  const { logout } = useAuth()
  const { t } = useTranslation()
  const { openPalette, openNewMenu } = useQuickActions()
  const [drawerOpen, setDrawerOpen] = useState(false)
  const [collapsed, setCollapsed] = useState<boolean>(() => getPref('nav.collapsed', false))
  const toggleCollapsed = () => setCollapsed(c => { setPref('nav.collapsed', !c); return !c })
  const isMac = typeof navigator !== 'undefined' && /Mac/i.test(navigator.platform)

  return (
    <div className="flex h-[100dvh] bg-slate-900 text-slate-100 overflow-hidden">
      {/* ── Desktop sidebar ─────────────────────────────────────────────── */}
      <aside className={`hidden md:flex flex-col shrink-0 bg-slate-950/60 border-r border-slate-800 transition-[width] duration-200 ${collapsed ? 'w-[68px]' : 'w-60'}`}>
        <div className={`h-14 flex items-center ${collapsed ? 'justify-center' : 'px-5'} border-b border-slate-800`}>
          <Brand collapsed={collapsed} />
        </div>
        <SidebarNav collapsed={collapsed} />
        <div className={`border-t border-slate-800 p-2 flex ${collapsed ? 'flex-col items-center gap-1' : 'items-center justify-between'}`}>
          <button onClick={logout} className="flex items-center gap-2 text-xs text-slate-400 hover:text-white p-1.5 rounded-lg hover:bg-slate-700/60" title={t('common.signOut')}>
            <LogOut className="w-4 h-4" />{!collapsed && t('common.signOut')}
          </button>
          <div className={`flex items-center ${collapsed ? 'flex-col gap-1' : 'gap-1'}`}>
            <LangToggle compact={collapsed} />
            <button onClick={toggleCollapsed} className="p-1.5 rounded-lg text-slate-400 hover:text-white hover:bg-slate-700/60" title={collapsed ? t('shell.expand', 'Expand sidebar') : t('shell.collapse', 'Collapse sidebar')}>
              {collapsed ? <ChevronsRight className="w-4 h-4" /> : <ChevronsLeft className="w-4 h-4" />}
            </button>
          </div>
        </div>
      </aside>

      {/* ── Mobile drawer ───────────────────────────────────────────────── */}
      {drawerOpen && (
        <div className="md:hidden fixed inset-0 z-40" role="dialog" aria-modal="true">
          <div className="absolute inset-0 bg-slate-950/70 backdrop-blur-sm" onClick={() => setDrawerOpen(false)} />
          <aside className="absolute inset-y-0 left-0 w-[82%] max-w-xs bg-slate-900 border-r border-slate-800 flex flex-col pt-[env(safe-area-inset-top)] pb-[env(safe-area-inset-bottom)] jag-pop-in">
            <div className="h-14 px-4 flex items-center justify-between border-b border-slate-800">
              <Brand />
              <button onClick={() => setDrawerOpen(false)} className="p-2 -mr-2 text-slate-400 hover:text-white" aria-label={t('nav.closeNav')}>
                <X className="w-5 h-5" />
              </button>
            </div>
            <SidebarNav collapsed={false} onNavigate={() => setDrawerOpen(false)} />
            <div className="border-t border-slate-800 p-3 flex items-center justify-between">
              <button onClick={logout} className="flex items-center gap-2 text-sm text-slate-400 hover:text-white p-2">
                <LogOut className="w-4 h-4" />{t('common.signOut')}
              </button>
              <LangToggle />
            </div>
          </aside>
        </div>
      )}

      {/* ── Main column ─────────────────────────────────────────────────── */}
      <div className="flex-1 flex flex-col min-w-0 overflow-hidden">
        {/* Desktop top bar */}
        <header className="hidden md:flex h-14 shrink-0 items-center gap-3 px-6 border-b border-slate-800 bg-slate-900/80 backdrop-blur">
          <button
            onClick={openPalette}
            className="flex items-center gap-2.5 w-full max-w-md h-9 px-3 rounded-lg bg-slate-800/80 border border-slate-700/80 text-sm text-slate-400 hover:border-slate-600 hover:text-slate-300 transition-colors"
          >
            <Search className="w-4 h-4" />
            <span className="flex-1 text-left">{t('shell.searchPlaceholder', 'Search or jump to…')}</span>
            <kbd className="text-[10px] border border-slate-600 rounded px-1.5 py-0.5">{isMac ? '⌘' : 'Ctrl'} K</kbd>
          </button>
          <div className="ml-auto flex items-center gap-2">
            <button
              onClick={openNewMenu}
              className="flex items-center gap-1.5 h-9 px-3.5 rounded-lg bg-gold-500 hover:bg-gold-400 text-slate-950 text-sm font-semibold shadow-sm shadow-gold-700/30 transition-colors"
            >
              <Plus className="w-4 h-4" strokeWidth={2.5} />
              {t('shell.new', 'New')}
            </button>
            <NotificationBell />
          </div>
        </header>

        {/* Phone top bar */}
        <header className="md:hidden flex items-center gap-2 px-4 min-h-14 shrink-0 pt-[env(safe-area-inset-top)] bg-slate-900/90 backdrop-blur border-b border-slate-800">
          <Brand />
          <div className="ml-auto flex items-center gap-1">
            <button onClick={openPalette} className="p-2 text-slate-300 hover:text-white" aria-label={t('shell.search', 'Search')}>
              <Search className="w-5 h-5" />
            </button>
            <NotificationBell />
          </div>
        </header>

        <main className="flex-1 overflow-y-auto px-4 pt-4 pb-28 md:p-8">
          <div className="max-w-[1400px] mx-auto">
            {/* Pages are lazy chunks (App.tsx) — keep the shell up while one loads. */}
            <Suspense fallback={<div className="flex justify-center py-24"><div className="w-6 h-6 rounded-full border-2 border-slate-600 border-t-gold-400 animate-spin" /></div>}>
              <Outlet />
            </Suspense>
          </div>
        </main>

        {/* Phone bottom tab bar */}
        <nav className="md:hidden fixed bottom-0 inset-x-0 z-30 bg-slate-900/95 backdrop-blur border-t border-slate-800 pb-[env(safe-area-inset-bottom)]">
          <div className="grid grid-cols-5 h-16 items-center">
            <BottomTab to="/dashboard" icon={LayoutDashboard} label={t('shell.home', 'Home')} />
            <BottomTab to="/properties" icon={Building2} label={t('nav.properties')} />
            <div className="flex justify-center">
              <button
                onClick={openNewMenu}
                className="-mt-6 w-14 h-14 rounded-full bg-gold-500 active:bg-gold-400 text-slate-950 flex items-center justify-center shadow-lg shadow-black/40 ring-4 ring-slate-900"
                aria-label={t('shell.new', 'New')}
              >
                <Plus className="w-7 h-7" strokeWidth={2.5} />
              </button>
            </div>
            <BottomTab to="/finance" icon={Landmark} label={t('nav.finance')} />
            <button onClick={() => setDrawerOpen(true)} className="flex flex-col items-center justify-center gap-1 h-full text-slate-400" aria-label={t('nav.openNav')}>
              <Menu className="w-5 h-5" />
              <span className="text-[10px]">{t('shell.menu', 'Menu')}</span>
            </button>
          </div>
        </nav>
      </div>
    </div>
  )
}

function BottomTab({ to, icon: Icon, label }: { to: string; icon: typeof Menu; label: string }) {
  return (
    <NavLink to={to} className={({ isActive }) => `flex flex-col items-center justify-center gap-1 h-full ${isActive ? 'text-gold-300' : 'text-slate-400'}`}>
      <Icon className="w-5 h-5" />
      <span className="text-[10px] truncate max-w-full px-1">{label}</span>
    </NavLink>
  )
}

export default function AppShell() {
  return (
    <QuickActionsProvider>
      <ShellInner />
    </QuickActionsProvider>
  )
}
