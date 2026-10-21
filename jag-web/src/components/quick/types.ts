import type { LucideIcon } from 'lucide-react'
import { Receipt, Building2, Wrench, UserPlus, FileUp, ScanLine, BookOpen, Contact } from 'lucide-react'

// Shared between QuickActions (the provider + "+ New" menu) and CommandPalette;
// lives here so neither imports the other.

export interface QuickActionsApiLike {
  openExpense: () => void
  openRent: (rentScheduleId?: string) => void
  openPalette: () => void
  openNewMenu: () => void
}

export interface NewItem {
  id: string
  icon: LucideIcon
  labelKey: string
  label: string
  hintKey: string
  hint: string
  shortcut?: string
  run: (api: QuickActionsApiLike, navigate: (to: string) => void) => void
}

// Shared by the "+ New" menu and the palette's Actions section.
export const NEW_ITEMS: NewItem[] = [
  { id: 'expense', icon: Receipt, labelKey: 'quick.new.expense', label: 'Expense', hintKey: 'quick.new.expenseHint', hint: 'Record a purchase or bill', shortcut: 'E', run: a => a.openExpense() },
  { id: 'rent', icon: Building2, labelKey: 'quick.new.rent', label: 'Rent payment', hintKey: 'quick.new.rentHint', hint: 'A tenant paid', shortcut: 'R', run: a => a.openRent() },
  { id: 'ticket', icon: Wrench, labelKey: 'quick.new.ticket', label: 'Maintenance ticket', hintKey: 'quick.new.ticketHint', hint: 'Something needs fixing', run: (_, nav) => nav('/properties?tab=maintenance') },
  { id: 'enquiry', icon: UserPlus, labelKey: 'quick.new.enquiry', label: 'Rental enquiry', hintKey: 'quick.new.enquiryHint', hint: 'Someone asked about a unit', run: (_, nav) => nav('/properties?tab=enquiries') },
  { id: 'statement', icon: FileUp, labelKey: 'quick.new.statement', label: 'Bank statement', hintKey: 'quick.new.statementHint', hint: 'Upload a PDF to import transactions', run: (_, nav) => nav('/finance?tab=bank-statements') },
  { id: 'document', icon: ScanLine, labelKey: 'quick.new.document', label: 'Finance document', hintKey: 'quick.new.documentHint', hint: 'Policy, loan or investment statement', run: (_, nav) => nav('/finance?tab=documents') },
  { id: 'journal', icon: BookOpen, labelKey: 'quick.new.journal', label: 'Journal entry', hintKey: 'quick.new.journalHint', hint: 'Manual GL posting', run: (_, nav) => nav('/ledger') },
  { id: 'contact', icon: Contact, labelKey: 'quick.new.contact', label: 'CRM contact or note', hintKey: 'quick.new.contactHint', hint: 'Log a call or meeting', run: (_, nav) => nav('/crm') },
]

