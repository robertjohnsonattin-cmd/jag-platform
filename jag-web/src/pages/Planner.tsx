import { useSearchParams } from 'react-router-dom'
import { useTranslation } from 'react-i18next'
import WeekPanel from '../components/planner/WeekPanel'
import GoalsPanel from '../components/planner/GoalsPanel'
import ObligationsPanel from '../components/planner/ObligationsPanel'

// Planner (jag_family 042) — This Week / Goals / Obligations. `?tab=` deep links like Finance.
// Not HR → Performance goals and not the Lifestyle coach.

const TABS = [
  { id: 'week',        key: 'planner.tabs.week',        fallback: 'This week' },
  { id: 'goals',       key: 'planner.tabs.goals',       fallback: 'Goals' },
  { id: 'obligations', key: 'planner.tabs.obligations', fallback: 'Obligations' },
] as const
type TabId = (typeof TABS)[number]['id']
const resolveTab = (raw: string | null): TabId | null => (TABS.some(tb => tb.id === raw) ? (raw as TabId) : null)

export default function Planner() {
  const { t } = useTranslation()
  const [searchParams, setSearchParams] = useSearchParams()
  const urlTab = searchParams.get('tab')
  const tab: TabId = resolveTab(urlTab) ?? 'week'
  const goTab = (id: TabId) => setSearchParams({ tab: id }, { replace: true })

  return (
    <div>
      <h1 className="text-2xl font-semibold mb-4">{t('planner.title', 'Planner')}</h1>
      <div className="flex gap-1 mb-5 border-b border-slate-700 overflow-x-auto">
        {TABS.map(tb => (
          <button key={tb.id} onClick={() => goTab(tb.id)}
            className={`px-4 py-2 text-sm font-medium border-b-2 -mb-px whitespace-nowrap transition-colors ${
              tab === tb.id ? 'border-blue-500 text-white' : 'border-transparent text-slate-400 hover:text-slate-200'}`}>
            {t(tb.key, tb.fallback)}
          </button>
        ))}
      </div>
      {tab === 'week'        && <WeekPanel />}
      {tab === 'goals'       && <GoalsPanel />}
      {tab === 'obligations' && <ObligationsPanel />}
    </div>
  )
}
