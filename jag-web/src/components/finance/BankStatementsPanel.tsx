import { useQuery, useQueryClient } from '@tanstack/react-query'
import { useTranslation } from 'react-i18next'
import { financeApi } from '../../api/finance'
import type { BankStatementJob, BankStatementJobStatus } from '../../types/finance'

const STATUS_STYLES: Record<BankStatementJobStatus, string> = {
  PENDING:    'bg-yellow-500/20 text-yellow-300',
  PROCESSING: 'bg-blue-500/20 text-blue-300',
  COMPLETE:   'bg-green-500/20 text-green-300',
  PARTIAL:    'bg-orange-500/20 text-orange-300',
  FAILED:     'bg-red-500/20 text-red-300',
}

function fmt(dt: string | null) {
  if (!dt) return '—'
  return new Date(dt).toLocaleString('en-TT', { dateStyle: 'short', timeStyle: 'short' })
}

export default function BankStatementsPanel() {
  const { t } = useTranslation()
  const qc = useQueryClient()
  const { data: accounts = [] } = useQuery({
    queryKey: ['finance-accounts'],
    queryFn: () => financeApi.getAccounts({ is_active: 'true' }),
  })

  const { data: jobs = [], isLoading: jobsLoading } = useQuery({
    queryKey: ['bank-statement-jobs'],
    queryFn: () => financeApi.getBankStatementJobs({ limit: 100 }),
    refetchInterval: (query) => {
      const data = query.state.data as BankStatementJob[] | undefined
      return data?.some(j => j.status === 'PENDING' || j.status === 'PROCESSING') ? 10_000 : false
    },
  })

  return (
    <div className="space-y-6">

      {/* Where statements come from now */}
      <div className="bg-slate-800/50 border border-slate-700 rounded-lg p-4 text-xs text-slate-400 space-y-1">
        <p><span className="text-slate-200 font-medium">{t('bankStatements.howItWorks')}</span> {t('bankStatements.howItWorksDetail')}</p>
        <p>{t('bankStatements.howItWorksDetail2')}</p>
      </div>

      {/* Jobs history */}
      <div className="bg-slate-800 border border-slate-700 rounded-lg overflow-hidden">
        <div className="px-5 py-3 border-b border-slate-700 flex items-center justify-between">
          <h2 className="text-sm font-semibold text-slate-200">{t('bankStatements.processingHistory')}</h2>
          <button
            className="text-xs text-slate-400 hover:text-slate-200 transition-colors"
            onClick={() => qc.invalidateQueries({ queryKey: ['bank-statement-jobs'] })}
          >
            {t('common.refresh')}
          </button>
        </div>

        {jobsLoading && (
          <p className="text-sm text-slate-400 px-5 py-6">{t('common.loading')}</p>
        )}

        {!jobsLoading && jobs.length === 0 && (
          <p className="text-sm text-slate-400 px-5 py-6">{t('bankStatements.noJobs')}</p>
        )}

        {!jobsLoading && jobs.length > 0 && (
          <div className="overflow-x-auto">
            <table className="w-full text-sm">
              <thead>
                <tr className="text-xs text-slate-400 border-b border-slate-700">
                  <th className="px-4 py-2 text-left font-medium">{t('bankStatements.colFile')}</th>
                  <th className="px-4 py-2 text-left font-medium">{t('bankStatements.colAccount')}</th>
                  <th className="px-4 py-2 text-left font-medium">{t('bankStatements.colStatus')}</th>
                  <th className="px-4 py-2 text-right font-medium">{t('bankStatements.colParsed')}</th>
                  <th className="px-4 py-2 text-right font-medium">{t('bankStatements.colImported')}</th>
                  <th className="px-4 py-2 text-right font-medium">{t('bankStatements.colSkipped')}</th>
                  <th className="px-4 py-2 text-left font-medium">{t('bankStatements.colUploaded')}</th>
                  <th className="px-4 py-2 text-left font-medium">{t('bankStatements.colCompleted')}</th>
                  <th className="px-4 py-2" />
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-700/50">
                {jobs.map(job => {
                  const acct = accounts.find(a => a.id === job.account_id)
                  return (
                    <tr key={job.id} className="hover:bg-slate-700/30 transition-colors">
                      <td className="px-4 py-2 text-slate-200 max-w-[180px] truncate" title={job.file_name}>
                        {job.file_name}
                      </td>
                      <td className="px-4 py-2 text-slate-300 text-xs">
                        {acct ? acct.account_name : job.account_id.slice(0, 8)}
                      </td>
                      <td className="px-4 py-2">
                        <span className={`inline-block px-2 py-0.5 rounded text-xs font-medium ${STATUS_STYLES[job.status]}`}>
                          {t(`bankStatements.statuses.${job.status}`, job.status)}
                        </span>
                        {job.error_detail && (
                          <span className="block text-xs text-red-400 mt-0.5 max-w-[200px] truncate" title={job.error_detail}>
                            {job.error_detail}
                          </span>
                        )}
                      </td>
                      <td className="px-4 py-2 text-right text-slate-300">{job.rows_parsed ?? '—'}</td>
                      <td className="px-4 py-2 text-right text-green-400">{job.rows_imported ?? '—'}</td>
                      <td className="px-4 py-2 text-right text-slate-400">{job.rows_skipped ?? '—'}</td>
                      <td className="px-4 py-2 text-slate-400 text-xs whitespace-nowrap">{fmt(job.created_at)}</td>
                      <td className="px-4 py-2 text-slate-400 text-xs whitespace-nowrap">{fmt(job.completed_at)}</td>
                      <td className="px-4 py-2 text-right">
                        {['COMPLETE', 'PARTIAL', 'FAILED'].includes(job.status) && (
                          <button
                            className="text-xs text-red-400 hover:text-red-300 transition-colors"
                            onClick={() =>
                              financeApi.deleteBankStatementJob(job.id).then(() =>
                                qc.invalidateQueries({ queryKey: ['bank-statement-jobs'] })
                              )
                            }
                          >
                            {t('common.delete')}
                          </button>
                        )}
                      </td>
                    </tr>
                  )
                })}
              </tbody>
            </table>
          </div>
        )}
      </div>

    </div>
  )
}
