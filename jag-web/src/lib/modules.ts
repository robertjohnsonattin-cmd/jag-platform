import type { LucideIcon } from 'lucide-react'
import {
  LayoutDashboard, Landmark, Receipt, BookOpen, ChartColumn, FileDown, Building2, HardHat,
  Ship, Martini, Ticket, Package, ShoppingCart, Contact, IdCard, Users, HeartPulse, Dumbbell,
  FolderLock, ShieldCheck, Network, SquareUser, CalendarCheck,
} from 'lucide-react'

// Single registry of every top-level module — drives the sidebar, the mobile
// menu and the Ctrl+K command palette, so a new module only needs adding here
// (plus its <Route> in App.tsx).

export type NavGroupId = 'overview' | 'money' | 'business' | 'operations' | 'personal'

export interface ModuleDef {
  to: string
  key: string          // i18n label key (existing `nav.*` keys)
  icon: LucideIcon
  group: NavGroupId
  keywords?: string    // extra palette search terms, English only
}

export const NAV_GROUPS: { id: NavGroupId; key: string; fallback: string }[] = [
  { id: 'overview',   key: 'shell.groups.overview',   fallback: 'Overview' },
  { id: 'money',      key: 'shell.groups.money',      fallback: 'Money' },
  { id: 'business',   key: 'shell.groups.business',   fallback: 'Businesses' },
  { id: 'operations', key: 'shell.groups.operations', fallback: 'Operations' },
  { id: 'personal',   key: 'shell.groups.personal',   fallback: 'Personal & Family' },
]

export const MODULES: ModuleDef[] = [
  { to: '/dashboard',     key: 'nav.dashboard',     icon: LayoutDashboard, group: 'overview', keywords: 'home today' },
  { to: '/planner',       key: 'nav.planner',       icon: CalendarCheck, group: 'overview', keywords: 'goals weekly review obligations deadlines statements reminders calendar' },

  { to: '/finance',       key: 'nav.finance',       icon: Landmark,    group: 'money', keywords: 'bank accounts net worth investments loans insurance' },
  { to: '/expenses',      key: 'nav.expenses',      icon: Receipt,     group: 'money', keywords: 'spend bills receipts' },
  { to: '/ledger',        key: 'nav.ledger',        icon: BookOpen,    group: 'money', keywords: 'gl journal chart of accounts trial balance' },
  { to: '/reports',       key: 'nav.reports',       icon: ChartColumn, group: 'money', keywords: 'p&l profit loss balance sheet cash flow' },
  { to: '/export',        key: 'nav.export',        icon: FileDown,    group: 'money', keywords: 'accountant csv' },

  { to: '/properties',    key: 'nav.properties',    icon: Building2,   group: 'business', keywords: 'rent tenants leases units apartments' },
  { to: '/jabco',         key: 'nav.jabco',         icon: HardHat,     group: 'business', keywords: 'construction projects site diary bonds' },
  { to: '/dragonbridge',  key: 'nav.dragonbridge',  icon: Ship,        group: 'business', keywords: 'china sourcing quotes shipments' },
  { to: '/entertainment', key: 'nav.entertainment', icon: Martini,     group: 'business', keywords: 'bar club members' },
  { to: '/nlcb',          key: 'nav.nlcb',          icon: Ticket,      group: 'business', keywords: 'lottery booth scratch' },

  { to: '/inventory',     key: 'nav.inventory',     icon: Package,     group: 'operations', keywords: 'ims stock assets vehicles gps' },
  { to: '/purchasing',    key: 'nav.purchasing',    icon: ShoppingCart, group: 'operations', keywords: 'purchase orders suppliers' },
  { to: '/crm',           key: 'nav.crm',           icon: Contact,     group: 'operations', keywords: 'contacts companies follow up' },
  { to: '/hr',            key: 'nav.hr',            icon: IdCard,      group: 'operations', keywords: 'employees payroll leave' },

  { to: '/family',        key: 'nav.family',        icon: Users,       group: 'personal' },
  { to: '/lifestyle',     key: 'nav.lifestyle',     icon: HeartPulse,  group: 'personal', keywords: 'loyalty medical biometrics health' },
  { to: '/fitness',       key: 'nav.fitness',       icon: Dumbbell,    group: 'personal', keywords: 'workout coach gym' },
  { to: '/docvault',      key: 'nav.docvault',      icon: FolderLock,  group: 'personal', keywords: 'documents files signature' },
  { to: '/succession',    key: 'nav.succession',    icon: ShieldCheck, group: 'personal', keywords: 'estate will' },
  { to: '/ownership',     key: 'nav.ownership',     icon: Network,     group: 'personal', keywords: 'shareholding structure' },
  { to: '/brian-admin',   key: 'nav.brianPortal',   icon: SquareUser,  group: 'personal' },
]

// Deep-linkable sections inside modules, for the command palette. Only pages
// that actually honour `?tab=` belong here (Properties since session 52,
// Finance since the 2026-10 UX pass). Labels reuse the pages' own tab keys.
export interface SectionDef {
  to: string
  key: string
  module: string       // parent module's i18n key, shown as context
  keywords?: string
}

const P = 'nav.properties'
const F = 'nav.finance'
const PL = 'nav.planner'

export const SECTIONS: SectionDef[] = [
  { to: '/properties?tab=properties',        key: 'properties.tabs.properties',   module: P },
  { to: '/properties?tab=units',             key: 'properties.tabs.units',        module: P, keywords: 'listing vacant' },
  { to: '/properties?tab=enquiries',         key: 'tenancy.tabs.enquiries',       module: P, keywords: 'prospects leads' },
  { to: '/properties?tab=viewings',          key: 'tenancy.tabs.viewings',        module: P },
  { to: '/properties?tab=applications',      key: 'tenancy.tabs.applications',    module: P },
  { to: '/properties?tab=leases',            key: 'tenancy.tabs.leases',          module: P },
  { to: '/properties?tab=renewals',          key: 'tenancy.tabs.renewals',        module: P },
  { to: '/properties?tab=tenants',           key: 'properties.tabs.tenant360',    module: P, keywords: 'tenant 360' },
  { to: '/properties?tab=rent',              key: 'tenancy.tabs.rent',            module: P, keywords: 'rent schedule arrears payment' },
  { to: '/properties?tab=deposits',          key: 'tenancy.tabs.deposits',        module: P },
  { to: '/properties?tab=reconciliation',    key: 'tenancy.tabs.reconciliation',  module: P },
  { to: '/properties?tab=maintenance',       key: 'tenancy.tabs.maintenance',     module: P, keywords: 'tickets repairs' },
  { to: '/properties?tab=sched_maintenance', key: 'tenancy.tabs.schedMaintenance', module: P, keywords: 'preventive' },
  { to: '/properties?tab=whatsapp',          key: 'tenancy.tabs.whatsapp',        module: P, keywords: 'inbox messages chat' },
  { to: '/properties?tab=approvals',         key: 'tenancy.tabs.approvals',       module: P, keywords: 'whatsapp approvals' },

  { to: '/planner?tab=week',        key: 'planner.tabs.week',        module: PL, keywords: 'weekly review top three' },
  { to: '/planner?tab=goals',       key: 'planner.tabs.goals',       module: PL, keywords: '2027 goals targets quarterly' },
  { to: '/planner?tab=obligations', key: 'planner.tabs.obligations', module: PL, keywords: 'deadlines statements tax filing bills renewals' },
  { to: '/finance?tab=accounts',        key: 'finance.tabs.accounts',       module: F, keywords: 'bank balances' },
  { to: '/finance?tab=transactions',    key: 'finance.tabs.transactions',   module: F },
  { to: '/finance?tab=bank-statements', key: 'finance.tabs.bankStatements', module: F, keywords: 'upload import pdf' },
  { to: '/finance?tab=cards',           key: 'finance.tabs.cards',          module: F, keywords: 'credit debit visa' },
  { to: '/finance?tab=bank-rules',      key: 'finance.tabs.bankRules',      module: F, keywords: 'bank rules auto categorise categorize' },
  { to: '/finance?tab=paper-inbox',     key: 'finance.tabs.paperInbox',     module: F, keywords: 'scan receipts bills paper backlog file invoices' },
  { to: '/finance?tab=investments',     key: 'finance.tabs.investments',    module: F },
  { to: '/finance?tab=loans',           key: 'finance.tabs.loans',          module: F, keywords: 'mortgage' },
  { to: '/finance?tab=insurance',       key: 'finance.tabs.insurance',      module: F, keywords: 'policies premiums claims' },
  { to: '/finance?tab=net-worth',       key: 'finance.tabs.netWorth',       module: F },
  { to: '/finance?tab=documents',       key: 'finance.tabs.documents',      module: F, keywords: 'extraction statements' },
  { to: '/finance?tab=intercompany',    key: 'finance.tabs.intercompany',   module: F },
  { to: '/finance?tab=fx-rates',        key: 'finance.tabs.fxRates',        module: F, keywords: 'usd exchange currency' },
]
