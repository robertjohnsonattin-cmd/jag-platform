import { useRef, useState, type ReactNode } from 'react'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import { useTranslation } from 'react-i18next'
import { Link } from 'react-router-dom'
import {
  Camera, FileText, FolderInput, Loader2, ScanLine, TriangleAlert, Archive, RotateCcw, Trash2,
  ExternalLink, CircleCheck, Upload, RefreshCw,
} from 'lucide-react'
import { paperInboxApi, paperFilePath, canThumb, openPaper, type PaperItem, type PaperStatus } from '../../api/paperInbox'
import { compressImage } from '../../lib/imageCompress'
import { entityName, fmtDate } from '../../lib/entities'
import AuthedImg from '../AuthedImg'
import QuickExpenseDialog from '../quick/QuickExpenseDialog'

// Paper Inbox — scan now, file later.
//
// The desk backlog problem: Quick Expense is one receipt per dialog and posts on the
// spot, so a pile of 300 papers never got entered. Here capture and filing are split.
// Scans arrive (this tab, or Quick Expense's "Scan receipt"), are read
// once on upload, and wait as "To file". Filing one opens Quick Expense already filled
// in; "Next paper" goes straight to the next. Papers that aren't expenses are archived
// (kept, never posted). Nothing on this tab posts to the books by itself.

const MAX_BYTES = 20 * 1024 * 1024
const SHRINKABLE = new Set(['image/jpeg', 'image/png', 'image/webp'])

interface UploadRow { name: string; state: 'waiting' | 'sending' | 'added' | 'duplicate' | 'failed'; detail?: string }

function money(p: PaperItem): string {
  if (p.total == null) return '—'
  const n = p.total.toLocaleString('en-TT', { minimumFractionDigits: 2, maximumFractionDigits: 2 })
  return p.currency && p.currency !== 'TTD' ? `${p.currency} ${n}` : `$${n}`
}

export default function PaperInboxPanel() {
  const { t } = useTranslation()
  const qc = useQueryClient()
  const [status, setStatus] = useState<PaperStatus>('NEW')
  // The paper object itself, not its id: saving refetches the list and the filed paper
  // drops out of it — the dialog must stay open on its "done" screen regardless.
  const [filing, setFiling] = useState<PaperItem | null>(null)
  const [uploads, setUploads] = useState<UploadRow[]>([])
  const [busyId, setBusyId] = useState<string | null>(null)
  const [confirmDelete, setConfirmDelete] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [dragging, setDragging] = useState(false)
  const filesRef = useRef<HTMLInputElement>(null)
  const cameraRef = useRef<HTMLInputElement>(null)

  const { data, isLoading } = useQuery({
    queryKey: ['paper-inbox', status],
    queryFn: () => paperInboxApi.list(status),
  })
  const items = data?.items ?? []
  const counts = data?.counts ?? { NEW: 0, FILED: 0, ARCHIVED: 0 }
  const uploading = uploads.some(u => u.state === 'waiting' || u.state === 'sending')

  const refresh = () => qc.invalidateQueries({ queryKey: ['paper-inbox'] })

  // One file per request, two at a time: each is read on arrival (a few seconds).
  const addFiles = async (list: FileList | File[] | null) => {
    const files = Array.from(list ?? [])
    if (files.length === 0) return
    setError(null)
    const start = uploads.length
    setUploads(u => [...u, ...files.map(f => ({ name: f.name, state: 'waiting' as const }))])
    const set = (i: number, row: Partial<UploadRow>) =>
      setUploads(u => u.map((x, j) => (j === start + i ? { ...x, ...row } : x)))

    let next = 0
    const worker = async () => {
      while (next < files.length) {
        const i = next++
        const f = files[i]
        set(i, { state: 'sending' })
        try {
          let blob: Blob = f
          let name = f.name
          if (SHRINKABLE.has(f.type)) {
            const shrunk = await compressImage(f).catch(() => null)
            if (shrunk?.compressed) { blob = shrunk.blob; name = f.name.replace(/\.[^.]+$/, '') + '.jpg' }
          }
          if (blob.size > MAX_BYTES) { set(i, { state: 'failed', detail: t('paperInbox.tooBig', 'over 20 MB') }); continue }
          const res = await paperInboxApi.upload(blob, name)
          set(i, res.duplicate
            ? { state: 'duplicate', detail: t('paperInbox.already', 'already in the inbox') }
            : { state: 'added', detail: [res.item.vendor, res.item.total != null ? money(res.item) : null].filter(Boolean).join(' · ') })
          refresh()
        } catch (e) {
          set(i, { state: 'failed', detail: (e as Error).message })
        }
      }
    }
    await Promise.all([worker(), worker()])
  }

  const act = async (id: string, fn: () => Promise<unknown>) => {
    setBusyId(id); setError(null)
    try { await fn(); refresh() } catch (e) { setError((e as Error).message) } finally { setBusyId(null) }
  }

  // Papers opened in this run of "Next paper" are never offered again, even if the list
  // hasn't refetched yet — otherwise a just-filed paper could come round a second time.
  const [opened, setOpened] = useState<ReadonlySet<string>>(() => new Set())
  const openFiling = (p: PaperItem, fresh = false) => {
    setOpened(s => new Set(fresh ? [p.id] : [...s, p.id]))
    setFiling(p)
  }
  const nextAfter = filing && status === 'NEW'
    ? items.find(i => i.id !== filing.id && !opened.has(i.id))
    : undefined

  const done = uploads.filter(u => u.state === 'added').length
  const dupes = uploads.filter(u => u.state === 'duplicate').length
  const failed = uploads.filter(u => u.state === 'failed')

  return (
    <div
      onDragOver={e => { e.preventDefault(); setDragging(true) }}
      onDragLeave={e => { if (e.currentTarget === e.target) setDragging(false) }}
      onDrop={e => { e.preventDefault(); setDragging(false); void addFiles(e.dataTransfer.files) }}
      className={`space-y-5 rounded-xl ${dragging ? 'ring-2 ring-gold-500/60 ring-offset-4 ring-offset-slate-950' : ''}`}
    >
      {/* Capture */}
      <div className="rounded-xl border border-slate-700 bg-slate-800/40 p-4">
        <div className="flex flex-col sm:flex-row sm:items-start gap-3">
          <div className="min-w-0 flex-1">
            <h2 className="text-base font-semibold text-slate-100">{t('paperInbox.title', 'Scan now, file later')}</h2>
            <p className="text-sm text-slate-400 mt-0.5">
              {t('paperInbox.intro', 'Add photos or PDFs of bills and receipts — as many as you like. Each one is read and waits below until you file it.')}
            </p>
          </div>
          <div className="flex gap-2">
            <input ref={filesRef} type="file" multiple accept="image/*,application/pdf" className="hidden"
              onChange={e => { void addFiles(e.target.files); e.target.value = '' }} />
            <input ref={cameraRef} type="file" accept="image/*" capture="environment" className="hidden"
              onChange={e => { void addFiles(e.target.files); e.target.value = '' }} />
            <button onClick={() => cameraRef.current?.click()}
              className="flex items-center gap-2 px-3 py-2 rounded-lg border border-slate-600 text-slate-200 hover:bg-slate-700 text-sm md:hidden">
              <Camera className="w-4 h-4" />{t('paperInbox.photo', 'Photo')}
            </button>
            <button onClick={() => filesRef.current?.click()}
              className="flex items-center gap-2 px-3 py-2 rounded-lg bg-gold-500 hover:bg-gold-400 text-slate-950 text-sm font-semibold">
              <Upload className="w-4 h-4" />{t('paperInbox.add', 'Add scans')}
            </button>
          </div>
        </div>
        <p className="hidden md:flex items-center gap-1.5 text-xs text-slate-500 mt-3">
          <FolderInput className="w-3.5 h-3.5" />
          {t('paperInbox.dropHint', 'Or drag files onto this page. Working at the PC? Put papers in C:\\JAG\\_INTAKE instead: they are read and filed there, and personal ones never leave the PC.')}
        </p>

        {uploads.length > 0 && (
          <div className="mt-3 rounded-lg bg-slate-900/50 p-3 text-sm">
            <div className="flex items-center gap-2 text-slate-300">
              {uploading ? <Loader2 className="w-4 h-4 animate-spin text-gold-400" /> : <CircleCheck className="w-4 h-4 text-emerald-400" />}
              {t('paperInbox.progress', '{{done}} added · {{dupes}} already here · {{failed}} failed · {{total}} total', {
                done, dupes, failed: failed.length, total: uploads.length,
              })}
              {!uploading && (
                <button onClick={() => setUploads([])} className="ml-auto text-xs text-slate-500 hover:text-slate-300">{t('paperInbox.clear', 'Clear')}</button>
              )}
            </div>
            {failed.length > 0 && (
              <ul className="mt-2 space-y-0.5 text-xs text-red-300">
                {failed.map((f, i) => <li key={`${f.name}-${i}`} className="truncate">{f.name}: {f.detail}</li>)}
              </ul>
            )}
          </div>
        )}
      </div>

      {/* Lists */}
      <div className="flex flex-wrap items-center gap-2">
        {(['NEW', 'FILED', 'ARCHIVED'] as const).map(s => (
          <button key={s} onClick={() => setStatus(s)}
            className={`px-3 py-1.5 rounded-full text-sm ${status === s ? 'bg-slate-100 text-slate-900 font-medium' : 'bg-slate-800 text-slate-400 hover:text-slate-200'}`}>
            {s === 'NEW' ? t('paperInbox.toFile', 'To file') : s === 'FILED' ? t('paperInbox.filed', 'Filed') : t('paperInbox.archived', 'Not expenses')}
            <span className="ml-1.5 opacity-70">{counts[s]}</span>
          </button>
        ))}
        {status === 'NEW' && items.length > 0 && (
          <button onClick={() => openFiling(items[0], true)}
            className="ml-auto flex items-center gap-2 px-4 py-2 rounded-lg bg-gold-500 hover:bg-gold-400 text-slate-950 text-sm font-semibold">
            <ScanLine className="w-4 h-4" />{t('paperInbox.startFiling', 'File them one by one')}
          </button>
        )}
      </div>

      {error && <p className="text-sm text-red-400">{error}</p>}

      {isLoading ? (
        <div className="flex items-center gap-2 text-slate-400 text-sm"><Loader2 className="w-4 h-4 animate-spin" />{t('common.loading', 'Loading…')}</div>
      ) : items.length === 0 ? (
        <p className="text-sm text-slate-500 py-8 text-center">
          {status === 'NEW'
            ? t('paperInbox.emptyNew', 'Nothing waiting to be filed.')
            : status === 'FILED' ? t('paperInbox.emptyFiled', 'Nothing filed from the inbox yet.') : t('paperInbox.emptyArchived', 'No papers set aside.')}
        </p>
      ) : (
        <ul className="divide-y divide-slate-800 rounded-xl border border-slate-700 bg-slate-800/30">
          {items.map(p => (
            <li key={p.id} className="flex items-center gap-3 p-3">
              <button onClick={() => void openPaper(p.id)} className="shrink-0" aria-label={t('paperInbox.view', 'View scan')}>
                {canThumb(p.mime_type)
                  ? <AuthedImg path={paperFilePath(p.id)} className="w-11 h-14 object-cover rounded-md bg-slate-700" />
                  : <span className="w-11 h-14 rounded-md bg-slate-700 flex items-center justify-center"><FileText className="w-5 h-5 text-slate-300" /></span>}
              </button>

              <div className="min-w-0 flex-1">
                <p className="text-sm text-slate-100 truncate">
                  {p.vendor ?? <span className="text-slate-400">{p.original_filename}</span>}
                  {p.summary && <span className="text-slate-400"> · {p.summary}</span>}
                </p>
                <p className="text-xs text-slate-400 mt-0.5 flex flex-wrap items-center gap-x-2">
                  <span className="font-mono text-slate-200">{money(p)}</span>
                  <span>{p.doc_date ? fmtDate(p.doc_date) : t('paperInbox.noDate', 'no date')}</span>
                  {p.suggested_entity_id && <span>{entityName(p.suggested_entity_id)}</span>}
                  {status === 'NEW' && p.read_status !== 'READ' && (
                    <span className="flex items-center gap-1 text-amber-300">
                      <TriangleAlert className="w-3 h-3" />
                      {p.read_status === 'FAILED' ? t('paperInbox.notReadShort', 'not read') : t('paperInbox.check', 'check it')}
                    </span>
                  )}
                  {status === 'FILED' && !p.expense_id && (
                    <span className="text-amber-300">{t('paperInbox.expenseGone', 'its expense was deleted')}</span>
                  )}
                </p>
              </div>

              <div className="flex items-center gap-1 shrink-0">
                {busyId === p.id && <Loader2 className="w-4 h-4 animate-spin text-slate-400" />}
                {status === 'NEW' && (
                  <>
                    {p.read_status !== 'READ' && (
                      <IconBtn label={t('paperInbox.reread', 'Read again')} onClick={() => act(p.id, () => paperInboxApi.reread(p.id))}>
                        <RefreshCw className="w-4 h-4" />
                      </IconBtn>
                    )}
                    <IconBtn label={t('paperInbox.archive', 'Not an expense — keep it aside')} onClick={() => act(p.id, () => paperInboxApi.setStatus(p.id, 'ARCHIVED'))}>
                      <Archive className="w-4 h-4" />
                    </IconBtn>
                    <button onClick={() => openFiling(p)}
                      className="ml-1 px-3 py-1.5 rounded-lg bg-slate-100 hover:bg-white text-slate-900 text-sm font-medium">
                      {t('paperInbox.file', 'File')}
                    </button>
                  </>
                )}
                {status === 'FILED' && p.expense_id && (
                  <Link to="/expenses" className="flex items-center gap-1 text-xs text-slate-400 hover:text-slate-200 px-2">
                    {t('paperInbox.inExpenses', 'In Expenses')}<ExternalLink className="w-3 h-3" />
                  </Link>
                )}
                {(status === 'ARCHIVED' || (status === 'FILED' && !p.expense_id)) && (
                  <IconBtn label={t('paperInbox.reopen', 'Back to “To file”')} onClick={() => act(p.id, () => paperInboxApi.setStatus(p.id, 'NEW'))}>
                    <RotateCcw className="w-4 h-4" />
                  </IconBtn>
                )}
                {!(status === 'FILED' && p.expense_id) && (
                  confirmDelete === p.id ? (
                    <span className="flex items-center gap-1 text-xs">
                      <button onClick={() => { setConfirmDelete(null); void act(p.id, () => paperInboxApi.remove(p.id)) }}
                        className="px-2 py-1 rounded bg-red-600 hover:bg-red-500 text-white">{t('paperInbox.confirmDelete', 'Delete scan')}</button>
                      <button onClick={() => setConfirmDelete(null)} className="px-2 py-1 text-slate-400 hover:text-slate-200">{t('common.cancel', 'Cancel')}</button>
                    </span>
                  ) : (
                    <IconBtn label={t('paperInbox.delete', 'Delete')} onClick={() => setConfirmDelete(p.id)}>
                      <Trash2 className="w-4 h-4" />
                    </IconBtn>
                  )
                )}
              </div>
            </li>
          ))}
        </ul>
      )}

      {filing && (
        <QuickExpenseDialog
          key={filing.id}
          paper={filing}
          onClose={() => setFiling(null)}
          onNext={nextAfter ? () => openFiling(nextAfter) : undefined}
        />
      )}
    </div>
  )
}

function IconBtn({ label, onClick, children }: { label: string; onClick: () => void; children: ReactNode }) {
  return (
    <button onClick={onClick} title={label} aria-label={label}
      className="p-2 rounded-lg text-slate-400 hover:text-white hover:bg-slate-700">
      {children}
    </button>
  )
}
