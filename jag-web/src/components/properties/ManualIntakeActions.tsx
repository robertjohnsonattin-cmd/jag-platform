// Off-platform intake: the prospect dealt with Robert by phone, his personal
// WhatsApp, or in person — not through the public booking/apply links. Before
// this there was no UI path from an enquiry to a viewing or an application
// except those links, so such a prospect stalled at "enquiry" forever.
//
//   Log viewing      → POST /properties/viewings     (saved COMPLETED, sends nothing)
//   Enter application → POST /properties/applications (linked to this enquiry)
//
// Neither action messages the prospect. Approving afterwards is a separate,
// deliberate step in the Applications tab (with its own WhatsApp opt-out).

import { useState } from 'react'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import { useTranslation } from 'react-i18next'
import { useNavigate } from 'react-router-dom'
import { tenancyApi } from '../../api/tenancy'
import { propertiesApi } from '../../api/properties'
import type { Property, Unit } from '../../types/properties'

const cls = 'w-full bg-slate-700 border border-slate-600 rounded px-3 py-1.5 text-sm text-slate-100 focus:outline-none focus:ring-1 focus:ring-blue-500'
const EMPLOYMENT_TYPES = ['EMPLOYED', 'SELF_EMPLOYED', 'CONTRACT', 'RETIRED', 'UNEMPLOYED', 'OTHER'] as const

type Enquiry = Record<string, unknown>

/** Property → unit picker. Starts on the enquiry's unit when it has one. */
function UnitPicker({ unitId, onChange, enquiryUnitLabel }: {
  unitId: string; onChange: (id: string) => void; enquiryUnitLabel?: string
}) {
  const { t } = useTranslation()
  const [propertyId, setPropertyId] = useState('')
  const [changing, setChanging] = useState(!unitId)
  const { data: properties = [] } = useQuery({
    queryKey: ['properties', 'intake-picker'],
    queryFn: () => propertiesApi.getProperties({ limit: 500 }),
    enabled: changing, staleTime: 60_000,
  })
  const { data: units = [] } = useQuery({
    queryKey: ['properties', propertyId, 'units-picker'],
    queryFn: () => propertiesApi.getUnits(propertyId),
    enabled: changing && !!propertyId, staleTime: 60_000,
  })

  if (!changing) {
    return (
      <p className="text-sm text-slate-200">
        {enquiryUnitLabel ?? unitId}
        <button type="button" onClick={() => setChanging(true)} className="ml-2 text-xs text-blue-400 hover:text-blue-300">
          {t('common.change', 'Change')}
        </button>
      </p>
    )
  }
  return (
    <div className="grid grid-cols-2 gap-2">
      <select className={cls} value={propertyId} onChange={e => { setPropertyId(e.target.value); onChange('') }}>
        <option value="">{t('tenancy.selectProperty', '— Property —')}</option>
        {properties.map((p: Property) => <option key={p.id} value={p.id}>{p.name}</option>)}
      </select>
      <select className={cls} value={unitId} onChange={e => onChange(e.target.value)} disabled={!propertyId}>
        <option value="">{t('tenancy.unit', '— Unit —')}</option>
        {units.map((u: Unit) => <option key={u.id} value={u.id}>{u.unit_number}</option>)}
      </select>
    </div>
  )
}

function Modal({ title, children, onClose }: { title: string; children: React.ReactNode; onClose: () => void }) {
  return (
    <div className="fixed inset-0 bg-black/60 flex items-center justify-center z-50 p-4" onClick={onClose}>
      <div className="bg-slate-800 border border-slate-700 rounded-lg p-5 w-full max-w-xl max-h-[90vh] overflow-y-auto" onClick={e => e.stopPropagation()}>
        <h2 className="text-lg font-semibold text-slate-100 mb-3">{title}</h2>
        {children}
      </div>
    </div>
  )
}

function Field({ label, children, wide }: { label: string; children: React.ReactNode; wide?: boolean }) {
  return (
    <div className={wide ? 'col-span-2' : ''}>
      <label className="block text-xs text-slate-400 mb-1">{label}</label>
      {children}
    </div>
  )
}

// ── Log viewing ──────────────────────────────────────────────────────────────

function LogViewingModal({ enquiry, onClose }: { enquiry: Enquiry; onClose: () => void }) {
  const { t } = useTranslation()
  const qc = useQueryClient()
  const [unitId, setUnitId] = useState(String(enquiry['unit_id'] ?? ''))
  const [when, setWhen] = useState('')
  const [notes, setNotes] = useState('')
  const [pending, setPending] = useState(false)
  const [error, setError] = useState('')

  const save = async () => {
    setPending(true); setError('')
    try {
      // datetime-local has no offset; the browser's clock is Trinidad time.
      await tenancyApi.logViewing({
        enquiry_id: String(enquiry['id']),
        unit_id: unitId || undefined,
        scheduled_at: new Date(when).toISOString(),
        notes: notes.trim() || undefined,
      })
      void qc.invalidateQueries({ queryKey: ['enquiries'] })
      void qc.invalidateQueries({ queryKey: ['enquiry'] })
      void qc.invalidateQueries({ queryKey: ['viewings'] })
      onClose()
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Failed to log viewing')
    } finally { setPending(false) }
  }

  return (
    <Modal title={t('tenancy.logViewingTitle', 'Log a viewing you did')} onClose={onClose}>
      <p className="text-xs text-slate-400 mb-3">
        {t('tenancy.logViewingHint', 'Saved as completed. Nothing is sent to the prospect — no reminders, no application link.')}
      </p>
      <div className="space-y-3">
        <Field label={t('tenancy.unitViewed', 'Unit viewed')}>
          <UnitPicker unitId={unitId} onChange={setUnitId}
            enquiryUnitLabel={enquiry['unit_number'] ? `${String(enquiry['property_name'] ?? '')} · Unit ${String(enquiry['unit_number'])}` : undefined} />
        </Field>
        <Field label={t('tenancy.viewedAt', 'Date & time of viewing')}>
          <input type="datetime-local" className={cls} value={when} onChange={e => setWhen(e.target.value)} />
        </Field>
        <Field label={t('tenancy.notes', 'Notes')}>
          <textarea className={cls} rows={2} value={notes} onChange={e => setNotes(e.target.value)} />
        </Field>
      </div>
      {error && <p className="text-xs text-red-400 mt-2">{error}</p>}
      <div className="flex gap-2 justify-end mt-4">
        <button onClick={onClose} className="px-4 py-2 text-sm text-slate-400 hover:text-slate-200">{t('common.cancel', 'Cancel')}</button>
        <button onClick={save} disabled={pending || !when || !unitId}
          className="px-4 py-2 text-sm bg-blue-600 hover:bg-blue-500 text-white rounded disabled:opacity-40">
          {pending ? t('common.saving', 'Saving...') : t('common.save', 'Save')}
        </button>
      </div>
    </Modal>
  )
}

// ── Enter application ────────────────────────────────────────────────────────

const EMPTY_APP = {
  full_name: '', phone: '', email: '', date_of_birth: '', national_id: '', nationality: 'Trinidad and Tobago',
  permanent_address: '', employment_type: '', employer_name: '', occupation: '', monthly_income_ttd: '',
  work_address: '', work_telephone: '', occupants_count: '1', occupants_detail: '',
  reference_1_name: '', reference_1_phone: '', reference_1_relation: '',
  reference_2_name: '', reference_2_phone: '', reference_2_relation: '',
  emergency_contact_name: '', emergency_contact_phone: '', emergency_contact_relation: '',
  prior_landlord_name: '', prior_landlord_phone: '', notes: '',
}
type AppForm = typeof EMPTY_APP

function EnterApplicationModal({ enquiry, onClose }: { enquiry: Enquiry; onClose: () => void }) {
  const { t } = useTranslation()
  const qc = useQueryClient()
  const navigate = useNavigate()
  const [unitId, setUnitId] = useState(String(enquiry['unit_id'] ?? ''))
  const [f, setF] = useState<AppForm>({
    ...EMPTY_APP,
    full_name: String(enquiry['prospect_name'] ?? ''),
    phone: String(enquiry['prospect_phone'] ?? ''),
    email: String(enquiry['prospect_email'] ?? ''),
  })
  const [pending, setPending] = useState(false)
  const [error, setError] = useState('')
  const set = (k: keyof AppForm) => (e: React.ChangeEvent<HTMLInputElement | HTMLSelectElement | HTMLTextAreaElement>) =>
    setF(prev => ({ ...prev, [k]: e.target.value }))

  const save = async () => {
    setPending(true); setError('')
    try {
      // Send only filled-in fields — the API's optional strings reject "".
      const body: Record<string, unknown> = { unit_id: unitId, enquiry_id: String(enquiry['id']) }
      for (const [k, v] of Object.entries(f)) {
        const s = v.trim()
        if (!s) continue
        if (k === 'monthly_income_ttd') body[k] = parseFloat(s.replace(/,/g, ''))
        else if (k === 'occupants_count') body[k] = parseInt(s, 10)
        else body[k] = s
      }
      const row = await tenancyApi.createApplication(body)
      void qc.invalidateQueries({ queryKey: ['enquiries'] })
      void qc.invalidateQueries({ queryKey: ['enquiry'] })
      void qc.invalidateQueries({ queryKey: ['applications'] })
      onClose()
      navigate(`/properties?tab=applications&focus=${String(row['id'])}`)
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Failed to save application')
    } finally { setPending(false) }
  }

  return (
    <Modal title={t('tenancy.enterApplicationTitle', 'Enter application')} onClose={onClose}>
      <p className="text-xs text-slate-400 mb-3">
        {t('tenancy.enterApplicationHint', 'For a prospect who applied by phone, personal WhatsApp or paper. Saved as Pending — approve it in Applications. Upload their ID and income documents there.')}
      </p>
      <div className="grid grid-cols-2 gap-3">
        <Field label={t('tenancy.unit', 'Unit')} wide>
          <UnitPicker unitId={unitId} onChange={setUnitId}
            enquiryUnitLabel={enquiry['unit_number'] ? `${String(enquiry['property_name'] ?? '')} · Unit ${String(enquiry['unit_number'])}` : undefined} />
        </Field>
        <Field label={t('tenancy.fullNameAsOnId', 'Full name (as on ID)')} wide><input className={cls} value={f.full_name} onChange={set('full_name')} /></Field>
        <Field label={t('tenancy.phone', 'Phone')}><input className={cls} value={f.phone} onChange={set('phone')} /></Field>
        <Field label={t('tenancy.email', 'Email')}><input className={cls} type="email" value={f.email} onChange={set('email')} /></Field>
        <Field label={t('tenancy.dob', 'Date of birth')}><input className={cls} type="date" value={f.date_of_birth} onChange={set('date_of_birth')} /></Field>
        <Field label={t('tenancy.idNumber', 'ID number (ID card / permit / passport)')}><input className={cls} value={f.national_id} onChange={set('national_id')} /></Field>
        <Field label={t('tenancy.nationality', 'Nationality')}><input className={cls} value={f.nationality} onChange={set('nationality')} /></Field>
        <Field label={t('tenancy.occupantsCount', 'Number of occupants')}><input className={cls} type="number" min={1} value={f.occupants_count} onChange={set('occupants_count')} /></Field>
        <Field label={t('tenancy.permanentAddress', 'Current address')} wide><input className={cls} value={f.permanent_address} onChange={set('permanent_address')} /></Field>
        <Field label={t('tenancy.occupantsDetail', 'Who will live there')} wide><input className={cls} value={f.occupants_detail} onChange={set('occupants_detail')} placeholder="e.g. Applicant only" /></Field>

        <Field label={t('tenancy.employmentType', 'Employment')}>
          <select className={cls} value={f.employment_type} onChange={set('employment_type')}>
            <option value="">—</option>
            {EMPLOYMENT_TYPES.map(x => <option key={x} value={x}>{x.replace(/_/g, ' ')}</option>)}
          </select>
        </Field>
        <Field label={t('tenancy.monthlyIncome', 'Monthly income (TTD)')}><input className={cls} inputMode="decimal" value={f.monthly_income_ttd} onChange={set('monthly_income_ttd')} /></Field>
        <Field label={t('tenancy.employerOrBusiness', 'Employer / business')}><input className={cls} value={f.employer_name} onChange={set('employer_name')} /></Field>
        <Field label={t('tenancy.occupation', 'Occupation')}><input className={cls} value={f.occupation} onChange={set('occupation')} /></Field>
        <Field label={t('tenancy.workAddress', 'Work address')}><input className={cls} value={f.work_address} onChange={set('work_address')} /></Field>
        <Field label={t('tenancy.workPhone', 'Work phone')}><input className={cls} value={f.work_telephone} onChange={set('work_telephone')} /></Field>

        {([1, 2] as const).map(n => (
          <div key={n} className="col-span-2 grid grid-cols-3 gap-2">
            <Field label={`${t('tenancy.reference', 'Reference')} ${n}`}><input className={cls} value={f[`reference_${n}_name`]} onChange={set(`reference_${n}_name`)} /></Field>
            <Field label={t('tenancy.phone', 'Phone')}><input className={cls} value={f[`reference_${n}_phone`]} onChange={set(`reference_${n}_phone`)} /></Field>
            <Field label={t('tenancy.relation', 'Relation')}><input className={cls} value={f[`reference_${n}_relation`]} onChange={set(`reference_${n}_relation`)} /></Field>
          </div>
        ))}
        <div className="col-span-2 grid grid-cols-3 gap-2">
          <Field label={t('tenancy.emergencyContact', 'Emergency contact')}><input className={cls} value={f.emergency_contact_name} onChange={set('emergency_contact_name')} /></Field>
          <Field label={t('tenancy.phone', 'Phone')}><input className={cls} value={f.emergency_contact_phone} onChange={set('emergency_contact_phone')} /></Field>
          <Field label={t('tenancy.relation', 'Relation')}><input className={cls} value={f.emergency_contact_relation} onChange={set('emergency_contact_relation')} /></Field>
        </div>
        <Field label={t('tenancy.priorLandlord', 'Prior landlord')}><input className={cls} value={f.prior_landlord_name} onChange={set('prior_landlord_name')} /></Field>
        <Field label={t('tenancy.phone', 'Phone')}><input className={cls} value={f.prior_landlord_phone} onChange={set('prior_landlord_phone')} /></Field>
        <Field label={t('tenancy.notes', 'Notes (background check, how they applied…)')} wide>
          <textarea className={cls} rows={3} value={f.notes} onChange={set('notes')} />
        </Field>
      </div>
      {error && <p className="text-xs text-red-400 mt-2">{error}</p>}
      <div className="flex gap-2 justify-end mt-4">
        <button onClick={onClose} className="px-4 py-2 text-sm text-slate-400 hover:text-slate-200">{t('common.cancel', 'Cancel')}</button>
        <button onClick={save} disabled={pending || !unitId || !f.full_name.trim()}
          className="px-4 py-2 text-sm bg-blue-600 hover:bg-blue-500 text-white rounded disabled:opacity-40">
          {pending ? t('common.saving', 'Saving...') : t('tenancy.saveApplication', 'Save application')}
        </button>
      </div>
    </Modal>
  )
}

// ── Entry point (rendered in the enquiry detail pane) ────────────────────────

export default function ManualIntakeActions({ enquiry }: { enquiry: Enquiry }) {
  const { t } = useTranslation()
  const [open, setOpen] = useState<'viewing' | 'application' | null>(null)
  const stage = String(enquiry['stage'] ?? '')
  if (['REJECTED', 'WITHDRAWN', 'CONVERTED', 'MERGED'].includes(stage)) return null
  const hasCompletedViewing = enquiry['completed_viewing_at'] != null

  return (
    <div className="bg-slate-900/60 rounded p-3 border border-slate-700">
      <p className="text-xs font-semibold text-slate-400 mb-1">{t('tenancy.offPlatformTitle', 'Dealt with them directly?')}</p>
      <p className="text-[11px] text-slate-500 mb-2">
        {t('tenancy.offPlatformHint', 'Record steps done by phone, personal WhatsApp or in person. Nothing is sent to the prospect.')}
      </p>
      <div className="flex gap-2">
        <button onClick={() => setOpen('viewing')}
          className="flex-1 px-3 py-1.5 text-sm border border-indigo-700 text-indigo-300 hover:bg-indigo-900/40 rounded">
          {hasCompletedViewing ? t('tenancy.logAnotherViewing', '✓ Viewed · log another') : t('tenancy.logViewing', 'Log viewing')}
        </button>
        <button onClick={() => setOpen('application')}
          className="flex-1 px-3 py-1.5 text-sm bg-blue-700 hover:bg-blue-600 text-white rounded">
          {t('tenancy.enterApplication', 'Enter application')}
        </button>
      </div>
      {open === 'viewing' && <LogViewingModal enquiry={enquiry} onClose={() => setOpen(null)} />}
      {open === 'application' && <EnterApplicationModal enquiry={enquiry} onClose={() => setOpen(null)} />}
    </div>
  )
}
