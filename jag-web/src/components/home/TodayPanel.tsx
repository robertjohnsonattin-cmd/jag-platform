import { useState } from 'react'
import { useQuery } from '@tanstack/react-query'
import { useNavigate } from 'react-router-dom'
import { useTranslation } from 'react-i18next'
import type { LucideIcon } from 'lucide-react'
import {
  Receipt, Building2, Search, ScanLine, Clock, MessageSquareText, FileClock, ShieldCheck,
  Wrench, CircleCheck, ChevronRight, Hourglass, FileStack,
} from 'lucide-react'
import keycloak from '../../keycloak'
import { tenancyApi } from '../../api/tenancy'
import { expensesApi } from '../../api/expenses'
import { paperInboxApi } from '../../api/paperInbox'
import { financeApi } from '../../api/finance'
import { propertiesApi } from '../../api/properties'
import { fmtTTD, fmtDate } from '../../lib/entities'
import { useQuickActions } from '../quick/context'

// "Today" — the top of Home. The old dashboard answered "how much am I
// worth?"; nothing on it asked anything of you, so there was no reason to
// open the app on an ordinary day. This panel answers "what needs me?", with
// each item one tap from done, and puts the two most common entries (expense,
// rent) as big buttons. Every source is optional — a failed query just
// contributes no rows.

type Row = Record<string, unknown>

interface Task {
  id: string
  icon: LucideIcon
  tone: 'urgent' | 'warn' | 'info'
  title: string
  detail: string
  actionLabel: string
  onAction: () => void
}

function greetingKey(): [string, string] {
  const h = new Date().getHours()
  if (h < 12) return ['today.morning', 'Good morning']
  if (h < 17) return ['today.afternoon', 'Good afternoon']
  return ['today.evening', 'Good evening']
}

function periodLabel(r: Row): string {
  return new Date(Number(r['period_year']), Number(r['period_month']) - 1, 1)
    .toLocaleDateString('en-TT', { month: 'short', year: 'numeric' })
}

export default function TodayPanel() {
  const { t } = useTranslation()
  const navigate = useNavigate()
  const { openExpense, openRent, openPalette } = useQuickActions()
  const [showAll, setShowAll] = useState(false)

  const firstName = String((keycloak.tokenParsed as Record<string, unknown> | undefined)?.['given_name'] ?? '')
  const [gk, gd] = greetingKey()
  const todayLabel = new Date().toLocaleDateString('en-TT', { weekday: 'long', day: 'numeric', month: 'long' })

  const { data: rent = [] } = useQuery({
    queryKey: ['rent-schedule', 'today'],
    queryFn: () => tenancyApi.getRentSchedule(),
    staleTime: 60_000,
  })
  const { data: waApprovals = [] } = useQuery({
    queryKey: ['wa-approvals', 'PENDING'],
    queryFn: () => tenancyApi.getWaApprovals('PENDING'),
    staleTime: 60_000,
  })
  const { data: submitted = [] } = useQuery({
    queryKey: ['expenses', 'pending'],
    queryFn: () => expensesApi.getExpenses({ status: 'SUBMITTED', limit: 10 }),
  })
  const { data: drafts = [] } = useQuery({
    queryKey: ['expenses', 'drafts'],
    queryFn: () => expensesApi.getExpenses({ status: 'DRAFT', limit: 50 }),
  })
  const { data: leaseExpiry = [] } = useQuery({
    queryKey: ['properties', 'lease-expiry'],
    queryFn: propertiesApi.getLeaseExpiry,
  })
  const { data: policies = [] } = useQuery({
    queryKey: ['finance', 'insurance', 'expiring'],
    queryFn: financeApi.getExpiringPolicies,
    staleTime: 300_000,
  })
  const { data: tickets = [] } = useQuery({
    queryKey: ['maintenance-tickets', 'urgent'],
    queryFn: () => tenancyApi.getMaintenanceTickets({ status: 'OPEN' }),
    staleTime: 60_000,
  })
  const { data: paperInbox } = useQuery({
    queryKey: ['paper-inbox', 'NEW', 'count'],
    queryFn: () => paperInboxApi.list('NEW', 1),
    staleTime: 60_000,
  })

  const tasks: Task[] = []

  for (const r of rent.filter(r => r['ocr_review_needed'])) {
    tasks.push({
      id: `ocr-${r['id']}`, icon: ScanLine, tone: 'urgent',
      title: t('today.slipTitle', 'Confirm payment slip — {{name}}', { name: String(r['tenant_name'] ?? '') }),
      detail: `${periodLabel(r)} · ${r['ocr_extracted_amount_ttd'] != null ? fmtTTD(String(r['ocr_extracted_amount_ttd'])) : t('today.amountUnread', 'amount not read')}`,
      actionLabel: t('today.review', 'Review'),
      onAction: () => navigate(`/properties?tab=rent&focus=${String(r['id'])}`),
    })
  }
  const late = rent
    .filter(r => r['status'] === 'LATE' && !r['ocr_review_needed'])
    .sort((a, b) => String(a['due_date']).localeCompare(String(b['due_date'])))
  for (const r of late) {
    tasks.push({
      id: `late-${r['id']}`, icon: Clock, tone: 'urgent',
      title: t('today.lateTitle', 'Rent late — {{name}}', { name: String(r['tenant_name'] ?? '') }),
      detail: `${String(r['unit_number'] ?? '')} · ${periodLabel(r)} · ${fmtTTD(String(r['amount_due_ttd'] ?? 0))}`,
      actionLabel: t('today.recordPaid', 'Mark paid'),
      onAction: () => openRent(String(r['id'])),
    })
  }
  if (waApprovals.length > 0) {
    tasks.push({
      id: 'wa', icon: MessageSquareText, tone: 'warn',
      title: t('today.waTitle', '{{count}} WhatsApp message(s) waiting for your OK', { count: waApprovals.length }),
      detail: t('today.waDetail', 'Rent demands and deposit notices are held until you approve'),
      actionLabel: t('today.open', 'Open'),
      onAction: () => navigate('/properties?tab=approvals'),
    })
  }
  for (const tk of tickets.filter(x => x['priority'] === 'P1' || x['priority'] === 'P2')) {
    tasks.push({
      id: `tk-${tk['id']}`, icon: Wrench, tone: tk['priority'] === 'P1' ? 'urgent' : 'warn',
      title: `${String(tk['priority'])} · ${String(tk['description'] ?? tk['ticket_ref'] ?? '').slice(0, 70)}`,
      detail: [tk['unit_number'], tk['property_name']].filter(Boolean).join(' · '),
      actionLabel: t('today.open', 'Open'),
      onAction: () => navigate(`/properties?tab=maintenance&focus=${String(tk['id'])}`),
    })
  }
  if (submitted.length > 0) {
    tasks.push({
      id: 'exp-sub', icon: Receipt, tone: 'warn',
      title: t('today.expSubmitted', '{{count}} expense(s) waiting for approval', { count: submitted.length }),
      detail: fmtTTD(submitted.reduce((s, e) => s + parseFloat(String(e.amount_ttd ?? 0)), 0)),
      actionLabel: t('today.open', 'Open'),
      onAction: () => navigate('/expenses'),
    })
  }
  const papersToFile = paperInbox?.counts.NEW ?? 0
  if (papersToFile > 0) {
    tasks.push({
      id: 'paper-inbox', icon: FileStack, tone: 'info',
      title: t('today.papersTitle', '{{count}} scanned paper(s) waiting to be filed', { count: papersToFile }),
      detail: t('today.papersDetail', 'Already read — each one opens filled in'),
      actionLabel: t('today.open', 'Open'),
      onAction: () => navigate('/finance?tab=paper-inbox'),
    })
  }
  if (drafts.length > 0) {
    tasks.push({
      id: 'exp-draft', icon: Hourglass, tone: 'info',
      title: t('today.expDrafts', '{{count}} draft expense(s) never submitted', { count: drafts.length }),
      detail: t('today.expDraftsDetail', 'Drafts are not in the books until submitted and approved'),
      actionLabel: t('today.open', 'Open'),
      onAction: () => navigate('/expenses'),
    })
  }
  for (const l of leaseExpiry.filter(l => l.days_remaining <= 60).sort((a, b) => a.days_remaining - b.days_remaining)) {
    tasks.push({
      id: `lease-${l.id}`, icon: FileClock, tone: l.days_remaining <= 14 ? 'urgent' : 'warn',
      title: l.days_remaining < 0
        ? t('today.leaseEnded', 'Lease ended — {{name}}', { name: l.tenant_name })
        : t('today.leaseEnds', 'Lease ends in {{days}} days — {{name}}', { days: l.days_remaining, name: l.tenant_name }),
      detail: `${l.property_name} · ${fmtDate(l.end_date)}`,
      actionLabel: t('today.open', 'Open'),
      onAction: () => navigate('/properties?tab=renewals'),
    })
  }
  for (const p of policies) {
    tasks.push({
      id: `pol-${p.id}`, icon: ShieldCheck, tone: 'info',
      title: t('today.policyTitle', 'Insurance renewal — {{insurer}}', { insurer: p.insurer_name }),
      detail: `${p.policy_number} · ${t('today.expires', 'expires')} ${fmtDate(p.expiry_date)}`,
      actionLabel: t('today.open', 'Open'),
      onAction: () => navigate('/finance?tab=insurance'),
    })
  }

  const visible = showAll ? tasks : tasks.slice(0, 6)
  const toneCls: Record<Task['tone'], string> = {
    urgent: 'bg-red-500/10 text-red-300',
    warn: 'bg-amber-500/10 text-amber-300',
    info: 'bg-sky-500/10 text-sky-300',
  }

  return (
    <section className="mb-8">
      <div className="mb-5">
        <p className="text-xs uppercase tracking-widest text-slate-500">{todayLabel}</p>
        <h1 className="text-2xl md:text-3xl font-semibold text-slate-50 mt-1">
          {t(gk, gd)}{firstName ? `, ${firstName}` : ''}
        </h1>
      </div>

      {/* Big, thumb-friendly entry points */}
      <div className="grid grid-cols-3 gap-2 md:gap-3 mb-5 md:max-w-2xl">
        <QuickTile icon={Receipt} label={t('today.newExpense', 'Expense')} hint={t('today.newExpenseHint', 'Log a purchase')} onClick={openExpense} primary />
        <QuickTile icon={Building2} label={t('today.recordRent', 'Rent')} hint={t('today.recordRentHint', 'A tenant paid')} onClick={() => openRent()} primary />
        <QuickTile icon={Search} label={t('today.find', 'Find')} hint={t('today.findHint', 'Jump anywhere')} onClick={openPalette} />
      </div>

      <div className="rounded-2xl border border-slate-700/70 bg-slate-800/60 overflow-hidden">
        <div className="flex items-center justify-between px-4 md:px-5 py-3 border-b border-slate-700/70">
          <h2 className="text-sm font-semibold text-slate-100">{t('today.needsYou', 'Needs you')}</h2>
          {tasks.length > 0 && <span className="text-xs text-slate-400">{tasks.length}</span>}
        </div>
        {tasks.length === 0 ? (
          <div className="flex items-center gap-3 px-5 py-6 text-slate-300">
            <CircleCheck className="w-6 h-6 text-emerald-400 shrink-0" />
            <div>
              <p className="text-sm font-medium">{t('today.allClear', 'All clear')}</p>
              <p className="text-xs text-slate-400">{t('today.allClearDetail', 'No late rent, slips, approvals or renewals waiting.')}</p>
            </div>
          </div>
        ) : (
          <ul className="divide-y divide-slate-700/60">
            {visible.map(task => {
              const Icon = task.icon
              return (
                <li key={task.id}>
                  <button onClick={task.onAction} className="w-full flex items-center gap-3 px-4 md:px-5 py-3 text-left hover:bg-slate-700/30 min-h-[60px]">
                    <span className={`w-9 h-9 rounded-xl flex items-center justify-center shrink-0 ${toneCls[task.tone]}`}>
                      <Icon className="w-[18px] h-[18px]" />
                    </span>
                    <span className="min-w-0 flex-1">
                      <span className="block text-sm text-slate-100 line-clamp-2 sm:truncate">{task.title}</span>
                      <span className="block text-xs text-slate-400 truncate">{task.detail}</span>
                    </span>
                    <span className="hidden sm:inline text-xs font-medium text-gold-300 shrink-0">{task.actionLabel}</span>
                    <ChevronRight className="w-4 h-4 text-slate-500 shrink-0" />
                  </button>
                </li>
              )
            })}
          </ul>
        )}
        {tasks.length > 6 && (
          <button onClick={() => setShowAll(v => !v)} className="w-full py-2.5 text-xs text-slate-400 hover:text-white border-t border-slate-700/60">
            {showAll ? t('today.showLess', 'Show less') : t('today.showAll', 'Show all {{count}}', { count: tasks.length })}
          </button>
        )}
      </div>
    </section>
  )
}

function QuickTile({ icon: Icon, label, hint, onClick, primary = false }: {
  icon: LucideIcon; label: string; hint: string; onClick: () => void; primary?: boolean
}) {
  return (
    <button
      onClick={onClick}
      className={`flex flex-col md:flex-row items-center md:items-center gap-2 md:gap-3 rounded-2xl p-3 md:p-4 text-center md:text-left border transition-colors min-h-[88px] md:min-h-0 ${
        primary
          ? 'bg-gradient-to-br from-gold-500/20 to-gold-500/5 border-gold-500/30 hover:border-gold-400/60'
          : 'bg-slate-800/70 border-slate-700/70 hover:border-slate-500'
      }`}
    >
      <span className={`w-10 h-10 rounded-xl flex items-center justify-center shrink-0 ${primary ? 'bg-gold-500 text-slate-950' : 'bg-slate-700 text-slate-200'}`}>
        <Icon className="w-5 h-5" />
      </span>
      <span className="min-w-0">
        <span className="block text-sm font-semibold text-slate-50">{label}</span>
        <span className="hidden md:block text-xs text-slate-400 truncate">{hint}</span>
      </span>
    </button>
  )
}
