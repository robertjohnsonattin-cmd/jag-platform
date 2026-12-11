import { api } from './client'

// Planner — goals, recurring obligations, weekly review (jag-api routes/planner, jag_family 042).
// All dates are YYYY-MM-DD calendar days; never pass them through `new Date()`.

export const LIFE_AREAS = ['BUSINESS', 'FINANCE', 'HEALTH', 'FAMILY', 'GROWTH', 'HOBBIES', 'HOME_ADMIN'] as const
export type LifeArea = (typeof LIFE_AREAS)[number]

export const CATEGORIES = ['STATEMENT', 'TAX_FILING', 'BILL', 'RENEWAL', 'OTHER'] as const
export type Category = (typeof CATEGORIES)[number]

export const FREQUENCIES = ['ONCE', 'MONTHLY', 'QUARTERLY', 'YEARLY'] as const
export type Frequency = (typeof FREQUENCIES)[number]

export type DueStateName = 'DONE' | 'SKIPPED' | 'OVERDUE' | 'DUE_TODAY' | 'UPCOMING'

export interface Target {
  id: string
  goal_id: string
  quarter: number
  title: string
  target_value: string | null   // PG numeric → string
  current_value: string | null
  unit: string | null
  is_done: boolean
}

export interface Goal {
  id: string
  year: number
  life_area: LifeArea
  party_id: string | null
  title: string
  why: string | null
  status: 'ACTIVE' | 'DONE' | 'DROPPED'
  sort_order: number
  targets: Target[]
}

export interface Obligation {
  id: string
  title: string
  category: Category
  party_id: string | null
  frequency: Frequency
  anchor_date: string
  end_date: string | null
  notes: string | null
  source_type: 'FIN_ACCOUNT' | null
  is_active: boolean
  gcal_event_id: string | null
  gcal_synced_at: string | null
  gcal_error: string | null
  next_due: string | null
}

export interface DueItem {
  obligation_id: string
  title: string
  category: Category
  party_id: string | null
  frequency: Frequency
  due_date: string
  state: DueStateName
  note: string | null
}

export interface Focus { position: number; title: string; is_done: boolean }

export interface WeekTarget {
  id: string; goal_id: string; goal_title: string; life_area: LifeArea; party_id: string | null
  title: string; target_value: string | null; current_value: string | null; unit: string | null; is_done: boolean
}

export interface CalEvent { id: string; title: string; all_day: boolean; start: string; end: string; location: string | null }

export interface Week {
  week_start: string
  week_end: string
  today: string
  year: number
  quarter: number
  notes: string | null
  reviewed_at: string | null
  focus: Focus[]
  due: DueItem[]
  targets: WeekTarget[]
  calendar: { configured: boolean; ok?: boolean; error?: string; events: CalEvent[] }
}

export type GoalInput = { year: number; life_area: LifeArea; title: string; party_id?: string | null; why?: string | null }
export type TargetInput = { quarter: number; title: string; target_value?: number | null; current_value?: number | null; unit?: string | null }
export type ObligationInput = {
  title: string; category: Category; frequency: Frequency; anchor_date: string
  end_date?: string | null; party_id?: string | null; notes?: string | null
}

const P = '/planner'
export const plannerApi = {
  goals: (year: number) => api.get<{ year: number; goals: Goal[] }>(`${P}/goals?year=${year}`),
  createGoal: (b: GoalInput) => api.post<Goal>(`${P}/goals`, b),
  updateGoal: (id: string, b: Partial<GoalInput> & { status?: Goal['status'] }) => api.patch<Goal>(`${P}/goals/${id}`, b),
  deleteGoal: (id: string) => api.delete<{ deleted: true }>(`${P}/goals/${id}`),
  addTarget: (goalId: string, b: TargetInput) => api.post<Target>(`${P}/goals/${goalId}/targets`, b),
  updateTarget: (id: string, b: Partial<TargetInput> & { is_done?: boolean }) => api.patch<Target>(`${P}/targets/${id}`, b),
  deleteTarget: (id: string) => api.delete<{ deleted: true }>(`${P}/targets/${id}`),

  obligations: () => api.get<{ obligations: Obligation[]; calendar_configured: boolean }>(`${P}/obligations`),
  createObligation: (b: ObligationInput) => api.post<Obligation>(`${P}/obligations`, b),
  updateObligation: (id: string, b: Partial<ObligationInput> & { is_active?: boolean }) => api.patch<Obligation>(`${P}/obligations/${id}`, b),
  deleteObligation: (id: string) => api.delete<{ deleted: true }>(`${P}/obligations/${id}`),
  statementChecklist: (day = 5) => api.post<{ created: number; first_due: string }>(`${P}/obligations/statement-checklist`, { day }),
  syncAll: () => api.post<{ synced: number; failed: number }>(`${P}/obligations/sync-all`, {}),
  check: (id: string, date: string, status: 'DONE' | 'SKIPPED') => api.put(`${P}/obligations/${id}/checks/${date}`, { status }),
  uncheck: (id: string, date: string) => api.delete(`${P}/obligations/${id}/checks/${date}`),

  week: (weekStart?: string) => api.get<Week>(`${P}/week${weekStart ? `?week_start=${weekStart}` : ''}`),
  saveWeek: (weekStart: string, b: { notes?: string | null; reviewed?: boolean }) => api.put(`${P}/week/${weekStart}`, b),
  setFocus: (weekStart: string, pos: number, b: { title: string; is_done?: boolean }) => api.put(`${P}/week/${weekStart}/focus/${pos}`, b),
  clearFocus: (weekStart: string, pos: number) => api.delete(`${P}/week/${weekStart}/focus/${pos}`),
}

/** Plain date maths on YYYY-MM-DD strings (UTC, so no time-zone drift). */
export function addDaysISO(iso: string, n: number): string {
  const [y, m, d] = iso.split('-').map(Number)
  const dt = new Date(Date.UTC(y, m - 1, d + n))
  return dt.toISOString().slice(0, 10)
}

/** "Mon 5 Jan" from YYYY-MM-DD without a time-zone shift. */
export function shortDay(iso: string): string {
  const [y, m, d] = iso.split('-').map(Number)
  const dt = new Date(Date.UTC(y, m - 1, d))
  return dt.toLocaleDateString('en-GB', { weekday: 'short', day: 'numeric', month: 'short', timeZone: 'UTC' })
}
