import { useEffect, type ReactNode } from 'react'
import { X } from 'lucide-react'

// Modal shell for the quick-entry flows: a bottom sheet on phones (thumb
// reach, like a native app), a centred card on desktop. Esc and backdrop
// click close it.
export default function Sheet({ title, subtitle, onClose, children, footer, wide = false }: {
  title: string
  subtitle?: string
  onClose: () => void
  children: ReactNode
  footer?: ReactNode
  wide?: boolean
}) {
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') onClose() }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [onClose])

  return (
    <div className="fixed inset-0 z-[60] flex items-end sm:items-center justify-center">
      <div className="absolute inset-0 bg-slate-950/70 backdrop-blur-sm" onClick={onClose} />
      <div
        role="dialog"
        aria-modal="true"
        aria-label={title}
        className={`jag-sheet-up relative w-full ${wide ? 'sm:max-w-2xl' : 'sm:max-w-lg'} max-h-[92vh] flex flex-col bg-slate-800 border border-slate-700 rounded-t-2xl sm:rounded-2xl shadow-2xl shadow-black/40`}
      >
        <div className="sm:hidden mx-auto mt-2 h-1 w-10 rounded-full bg-slate-600" />
        <div className="flex items-start justify-between gap-3 px-5 pt-4 pb-3">
          <div className="min-w-0">
            <h2 className="text-base font-semibold text-slate-50">{title}</h2>
            {subtitle && <p className="text-xs text-slate-400 mt-0.5">{subtitle}</p>}
          </div>
          <button onClick={onClose} className="p-1.5 -m-1 rounded-lg text-slate-400 hover:text-white hover:bg-slate-700" aria-label="Close">
            <X className="w-4 h-4" />
          </button>
        </div>
        <div className="px-5 pb-4 overflow-y-auto flex-1">{children}</div>
        {footer && <div className="px-5 py-3 border-t border-slate-700 bg-slate-800/80 rounded-b-2xl">{footer}</div>}
      </div>
    </div>
  )
}

/** Pill toggle used for small fixed choice sets (date, payment method, category). */
export function Chip({ active, onClick, children }: { active: boolean; onClick: () => void; children: ReactNode }) {
  return (
    <button
      type="button"
      onClick={onClick}
      className={`px-3 py-1.5 rounded-full text-xs font-medium border transition-colors whitespace-nowrap ${
        active
          ? 'bg-gold-500/15 border-gold-500/60 text-gold-200'
          : 'bg-slate-900/40 border-slate-700 text-slate-300 hover:border-slate-500 hover:text-white'
      }`}
    >
      {children}
    </button>
  )
}

export const inputCls = 'w-full bg-slate-900/60 border border-slate-700 rounded-lg px-3 py-2 text-sm text-slate-100 placeholder:text-slate-500 focus:outline-none focus:border-gold-500/70 focus:ring-1 focus:ring-gold-500/40'

export function FieldLabel({ children }: { children: ReactNode }) {
  return <label className="block text-[11px] font-medium uppercase tracking-wider text-slate-400 mb-1.5">{children}</label>
}
