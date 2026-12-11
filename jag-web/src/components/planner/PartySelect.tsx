import { PARTY_OPTIONS } from './labels'

export function PartySelect({ value, onChange, noneLabel }: { value: string | null; onChange: (v: string | null) => void; noneLabel: string }) {
  return (
    <select
      value={value ?? ''}
      onChange={e => onChange(e.target.value || null)}
      className="w-full bg-slate-900/60 border border-slate-700 rounded-lg px-3 py-2 text-sm text-slate-100 focus:outline-none focus:border-gold-500/70"
    >
      <option value="">{noneLabel}</option>
      {PARTY_OPTIONS.map(p => <option key={p.id} value={p.id}>{p.name}</option>)}
    </select>
  )
}
