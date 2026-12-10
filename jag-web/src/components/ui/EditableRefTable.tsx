import { useState, type ReactNode } from 'react'
import { useTranslation } from 'react-i18next'

// A small reference-data table (games, billers, pricing tiers…) where each row
// can be edited in place and switched off / on. Switching off keeps the row
// (and everything that refers to it); it only stops it being offered for new work.

export interface RefColumn<T> {
  key: keyof T & string
  label: string
  type: 'text' | 'number'
  render: (row: T) => ReactNode
  step?: string
  min?: string
  max?: string
}

const inputCls = 'w-full bg-slate-700 border border-slate-600 rounded px-2 py-1 text-white text-sm focus:outline-none focus:border-orange-500'

export default function EditableRefTable<T extends { id: string; is_active: boolean }>({
  rows, columns, onSave, saving,
}: {
  rows: T[]
  columns: RefColumn<T>[]
  /** Called with only the fields that changed (numbers already converted). */
  onSave: (id: string, patch: Record<string, string | number | boolean>) => void
  saving: boolean
}) {
  const { t } = useTranslation()
  const [editing, setEditing] = useState<string | null>(null)
  const [draft, setDraft] = useState<Record<string, string>>({})

  function startEdit(row: T) {
    setEditing(row.id)
    setDraft(Object.fromEntries(columns.map(c => [c.key, row[c.key] == null ? '' : String(row[c.key])])))
  }

  function save(row: T) {
    const patch: Record<string, string | number> = {}
    for (const c of columns) {
      const raw = (draft[c.key] ?? '').trim()
      const before = row[c.key] == null ? '' : String(row[c.key])
      if (raw === before) continue
      if (c.type === 'number') {
        if (raw === '' || Number.isNaN(Number(raw))) continue   // never send an empty number
        if (Number(raw) === Number(before)) continue
        patch[c.key] = Number(raw)
      } else {
        if (raw === '' && c.key === 'name') continue             // a name can't be blanked
        patch[c.key] = raw
      }
    }
    if (Object.keys(patch).length) onSave(row.id, patch)
    setEditing(null)
  }

  return (
    <table className="w-full text-sm">
      <thead className="text-slate-400 text-xs uppercase tracking-wide border-b border-slate-700 sticky top-0 bg-slate-800">
        <tr>
          {columns.map(c => <th key={c.key} className="px-4 py-2.5 text-left font-medium">{c.label}</th>)}
          <th className="px-4 py-2.5 text-left font-medium">{t('common.status')}</th>
          <th className="px-4 py-2.5" />
        </tr>
      </thead>
      <tbody>
        {rows.map(row => {
          const isEditing = editing === row.id
          return (
            <tr key={row.id} className={`border-b border-slate-700/50 ${row.is_active ? '' : 'opacity-60'}`}>
              {columns.map(c => (
                <td key={c.key} className="px-4 py-2">
                  {isEditing ? (
                    <input type={c.type} step={c.step} min={c.min} max={c.max} value={draft[c.key] ?? ''} aria-label={c.label}
                      onChange={e => setDraft(d => ({ ...d, [c.key]: e.target.value }))}
                      onKeyDown={e => { if (e.key === 'Enter') save(row); if (e.key === 'Escape') setEditing(null) }}
                      className={inputCls} />
                  ) : c.render(row)}
                </td>
              ))}
              <td className="px-4 py-2">
                <span className={`px-2 py-0.5 rounded-full text-xs ${row.is_active ? 'bg-green-900/40 text-green-300' : 'bg-slate-700 text-slate-400'}`}>
                  {row.is_active ? t('common.active') : t('common.inactive')}
                </span>
              </td>
              <td className="px-4 py-2 whitespace-nowrap text-right">
                {isEditing ? (
                  <>
                    <button disabled={saving} onClick={() => save(row)} className="text-xs text-green-400 hover:text-green-300 mr-3 disabled:opacity-50">{t('common.save')}</button>
                    <button onClick={() => setEditing(null)} className="text-xs text-slate-400 hover:text-white">{t('common.cancel')}</button>
                  </>
                ) : (
                  <>
                    <button onClick={() => startEdit(row)} className="text-xs text-slate-300 hover:text-white mr-3">{t('common.edit')}</button>
                    <button disabled={saving} onClick={() => onSave(row.id, { is_active: !row.is_active })}
                      className={`text-xs disabled:opacity-50 ${row.is_active ? 'text-slate-400 hover:text-red-300' : 'text-green-400 hover:text-green-300'}`}>
                      {row.is_active ? t('refTable.switchOff') : t('refTable.switchOn')}
                    </button>
                  </>
                )}
              </td>
            </tr>
          )
        })}
      </tbody>
    </table>
  )
}
