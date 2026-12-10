import { useState, useCallback, useRef, useEffect } from 'react'
import { useSearchParams } from 'react-router-dom'
import { useTranslation } from 'react-i18next'
import { useQuery, useMutation, useQueryClient } from '@tanstack/react-query'
import { imsApi } from '../api/ims'
import { financeApi } from '../api/finance'
import { glApi } from '../api/gl'
import { tenantApi } from '../api/client'
import ConfirmDeleteModal from '../components/ui/ConfirmDeleteModal'
import AuthedImg from '../components/AuthedImg'
import PhotoLightbox from '../components/PhotoLightbox'
import { VehicleGpsTab, FleetMapModal, TrackersModal } from '../components/ims/VehicleGps'
import type {
  Item, ItemDetail,
  ItemCondition, MovementType,
  StockTakeSummary, StockTakeLine, StockTakeStatus,
  DepreciationSchedule, Vehicle, VehicleServiceLog,
  WorkOrder, WorkOrderStatus, WorkOrderType, WorkOrderItemType, PMSchedule, PMTriggerType, ComplianceDocType,
  FuelLog, OperatingCost, VehicleTCO,
  ComplianceDoc, VehicleDisposal,
} from '../types/ims'
import type { GlAccount } from '../types/gl'
import type { InsurancePolicy } from '../types/finance'
import { VEHICLE_OWNER_OPTIONS } from '../types/ims'
import { ENTITY_NAMES, ttToday } from '../lib/entities'

const ENTITY_OPTIONS = Object.entries(ENTITY_NAMES)
  .filter(([id]) => id !== '00000000-0000-0000-0000-000000000000')
  .map(([id, name]) => ({ id, name }))

// ── Helpers ───────────────────────────────────────────────────────────────────

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/
const fmt = new Intl.NumberFormat('en-TT', { minimumFractionDigits: 2, maximumFractionDigits: 2 })
const fmtMoney = (v: number | null, currency = 'TTD') =>
  v == null ? '—' : `${currency} ${fmt.format(v)}`
// For real timestamps (last_modified_at, created_at) -- local-time conversion of an instant is correct here.
const fmtDate = (d: string | null) =>
  d ? new Date(d).toLocaleDateString('en-TT', { day: '2-digit', month: 'short', year: 'numeric' }) : '—'
// For date-only fields (registration_expiry, next_service_date, disposal_date) -- new Date(iso)
// parses as UTC midnight, which shifts back a day when rendered in Trinidad's timezone (UTC-4).
// Parse Y/M/D components directly instead.
const fmtDateOnly = (d: string | null) => {
  if (!d) return '—'
  const [y, m, day] = d.slice(0, 10).split('-').map(Number)
  return new Date(y, m - 1, day).toLocaleDateString('en-TT', { day: '2-digit', month: 'short', year: 'numeric' })
}
// Same fix, month/year granularity only (depreciation period_start/period_end/last_posted_period
// -- a date like '2026-10-01' shifted back to Sept 30 local would show the wrong month, not just day).
const fmtMonthYear = (d: string) => {
  const [y, m] = d.slice(0, 10).split('-').map(Number)
  return new Date(y, m - 1, 1).toLocaleDateString('en-TT', { month: 'short', year: 'numeric' })
}
const fmtDateTime = (d: string) =>
  new Date(d).toLocaleString('en-TT', { day: '2-digit', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit' })

const CONDITION_STYLES: Record<ItemCondition, string> = {
  NEW:         'bg-green-900/50  text-green-300  border border-green-700',
  GOOD:        'bg-blue-900/50   text-blue-300   border border-blue-700',
  FAIR:        'bg-yellow-900/50 text-yellow-300 border border-yellow-700',
  POOR:        'bg-orange-900/50 text-orange-400 border border-orange-700',
  WRITTEN_OFF: 'bg-slate-700/60  text-slate-400  border border-slate-600',
}

const MOVEMENT_STYLES: Record<MovementType, string> = {
  RECEIVE:    'bg-green-900/50  text-green-300',
  RETURN:     'bg-teal-900/50   text-teal-300',
  TRANSFER:   'bg-blue-900/50   text-blue-300',
  ADJUSTMENT: 'bg-purple-900/50 text-purple-300',
  CONSUME:    'bg-yellow-900/50 text-yellow-300',
  DISPOSAL:   'bg-red-900/50    text-red-400',
  SALE:       'bg-orange-900/50 text-orange-300',
}

function uuidv4(): string {
  return 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, (c) => {
    const r = Math.random() * 16 | 0
    return (c === 'x' ? r : (r & 0x3 | 0x8)).toString(16)
  })
}

const cls = 'w-full bg-slate-700 border border-slate-600 rounded px-3 py-1.5 text-sm text-slate-100 focus:outline-none focus:ring-1 focus:ring-orange-500'

const VEHICLE_TYPES = ['CAR','SUV','TRUCK','VAN','EXCAVATOR','COMPACTOR','ROLLER','CRANE','GENERATOR','TRAILER','MOTORCYCLE','OTHER'] as const

// ── Add Item Modal ─────────────────────────────────────────────────────────────

function AddItemModal({
  locations,
  categories,
  onClose,
}: {
  locations: { id: string; name: string; code: string }[]
  categories: { id: string; name: string }[]
  onClose: () => void
}) {
  const qc = useQueryClient()
  const { t } = useTranslation()
  const [form, setForm] = useState({
    name: '', location_id: '', sku: '', category_id: '',
    unit_of_measure: 'each', description: '',
    quantity_on_hand: '0', reorder_point: '',
    unit_value: '', serial_number: '', manufacturer: '', model_number: '',
    condition: 'GOOD', is_asset: false, vat_code: 'STANDARD',
  })
  const set = (k: string) => (e: React.ChangeEvent<HTMLInputElement | HTMLSelectElement | HTMLTextAreaElement>) =>
    setForm(f => ({ ...f, [k]: e.target.value }))
  const setCheck = (k: string) => (e: React.ChangeEvent<HTMLInputElement>) =>
    setForm(f => ({ ...f, [k]: e.target.checked }))

  const { mutate, isPending, error } = useMutation({
    mutationFn: () => imsApi.createItem({
      name: form.name,
      location_id: form.location_id,
      sku: form.sku || undefined,
      category_id: form.category_id || undefined,
      unit_of_measure: form.unit_of_measure,
      description: form.description || undefined,
      quantity_on_hand: Number(form.quantity_on_hand),
      reorder_point: form.reorder_point ? Number(form.reorder_point) : undefined,
      unit_value: form.unit_value ? Number(form.unit_value) : undefined,
      serial_number: form.serial_number || undefined,
      manufacturer: form.manufacturer || undefined,
      model_number: form.model_number || undefined,
      condition: form.condition,
      is_asset: form.is_asset,
      vat_code: form.vat_code,
    }),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ['ims-items'] })
      onClose()
    },
  })

  return (
    <div className="fixed inset-0 bg-black/60 flex items-center justify-center z-50">
      <div className="bg-slate-800 border border-slate-700 rounded-xl w-full max-w-lg p-6 shadow-2xl max-h-[90vh] overflow-y-auto">
        <h2 className="text-lg font-semibold mb-4 text-white">{t('inv.addItemTitle')}</h2>
        <div className="space-y-3">
          <div className="flex gap-3">
            <div className="flex-1">
              <label className="block text-xs text-slate-400 mb-1">{t('inv.nameStar')}</label>
              <input value={form.name} onChange={set('name')} className={cls} placeholder="e.g. Cement 40kg bag" />
            </div>
            <div className="flex-1">
              <label className="block text-xs text-slate-400 mb-1">{t('inv.sku')}</label>
              <input value={form.sku} onChange={set('sku')} className={cls} placeholder="optional" />
            </div>
          </div>
          <div className="flex gap-3">
            <div className="flex-1">
              <label className="block text-xs text-slate-400 mb-1">{t('inv.locationStar')}</label>
              <select value={form.location_id} onChange={set('location_id')} className={cls}>
                <option value="">— select —</option>
                {locations.map(l => <option key={l.id} value={l.id}>[{l.code}] {l.name}</option>)}
              </select>
            </div>
            <div className="flex-1">
              <label className="block text-xs text-slate-400 mb-1">{t('inv.category')}</label>
              <select value={form.category_id} onChange={set('category_id')} className={cls}>
                <option value="">— none —</option>
                {categories.map(c => <option key={c.id} value={c.id}>{c.name}</option>)}
              </select>
            </div>
          </div>
          <div className="flex gap-3">
            <div className="w-28">
              <label className="block text-xs text-slate-400 mb-1">{t('inv.uom')}</label>
              <input value={form.unit_of_measure} onChange={set('unit_of_measure')} className={cls} placeholder="each" />
            </div>
            <div className="flex-1">
              <label className="block text-xs text-slate-400 mb-1">{t('inv.qtyOnHand')}</label>
              <input type="number" step="0.01" min="0" value={form.quantity_on_hand} onChange={set('quantity_on_hand')} className={cls} />
            </div>
            <div className="flex-1">
              <label className="block text-xs text-slate-400 mb-1">{t('inv.reorderPoint')}</label>
              <input type="number" step="0.01" min="0" value={form.reorder_point} onChange={set('reorder_point')} className={cls} />
            </div>
          </div>
          <div className="flex gap-3">
            <div className="flex-1">
              <label className="block text-xs text-slate-400 mb-1">{t('inv.unitValueTTD')}</label>
              <input type="number" step="0.01" min="0" value={form.unit_value} onChange={set('unit_value')} className={cls} />
            </div>
            <div className="flex-1">
              <label className="block text-xs text-slate-400 mb-1">{t('inv.serialNumber')}</label>
              <input value={form.serial_number} onChange={set('serial_number')} className={cls} />
            </div>
          </div>
          <div className="flex gap-3">
            <div className="flex-1">
              <label className="block text-xs text-slate-400 mb-1">{t('inv.manufacturerLbl')}</label>
              <input value={form.manufacturer} onChange={set('manufacturer')} className={cls} />
            </div>
            <div className="flex-1">
              <label className="block text-xs text-slate-400 mb-1">{t('inv.modelNumberLbl')}</label>
              <input value={form.model_number} onChange={set('model_number')} className={cls} />
            </div>
          </div>
          <div className="flex gap-3">
            <div className="flex-1">
              <label className="block text-xs text-slate-400 mb-1">{t('inv.condition')}</label>
              <select value={form.condition} onChange={set('condition')} className={cls}>
                {['NEW','GOOD','FAIR','POOR','WRITTEN_OFF'].map(c => <option key={c} value={c}>{c}</option>)}
              </select>
            </div>
            <div className="flex-1">
              <label className="block text-xs text-slate-400 mb-1">{t('inv.vatCode')}</label>
              <select value={form.vat_code} onChange={set('vat_code')} className={cls}>
                {['STANDARD','ZERO','EXEMPT'].map(v => <option key={v} value={v}>{v}</option>)}
              </select>
            </div>
          </div>
          <div className="flex items-center gap-2">
            <input type="checkbox" id="is_asset" checked={form.is_asset} onChange={setCheck('is_asset')} className="rounded" />
            <label htmlFor="is_asset" className="text-sm text-slate-300">{t('inv.capitalAsset')}</label>
          </div>
          <div>
            <label className="block text-xs text-slate-400 mb-1">{t('common.description')}</label>
            <textarea value={form.description} onChange={set('description')} rows={2} className={cls} />
          </div>
          {error && <p className="text-red-400 text-xs">{error instanceof Error ? error.message : 'Failed.'}</p>}
        </div>
        <div className="flex gap-3 mt-5">
          <button
            onClick={() => mutate()}
            disabled={isPending || !form.name || !form.location_id}
            className="flex-1 py-2 bg-orange-600 hover:bg-orange-500 disabled:opacity-50 text-white text-sm rounded-lg transition-colors"
          >
            {isPending ? t('inv.addingItem') : t('inv.addItemBtn')}
          </button>
          <button onClick={onClose} className="px-4 py-2 text-slate-400 hover:text-white text-sm transition-colors">{t('common.cancel')}</button>
        </div>
      </div>
    </div>
  )
}

// ── Create Location Modal ─────────────────────────────────────────────────────

function CreateLocationModal({ onClose, onCreated }: { onClose: () => void; onCreated: (loc: { id: string; name: string; code: string }) => void }) {
  const qc = useQueryClient()
  const { t } = useTranslation()
  const [name, setName] = useState('')
  const [code, setCode] = useState('')
  const [address, setAddress] = useState('')
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState('')

  const submit = async () => {
    if (!name.trim() || !code.trim()) { setError('Name and code are required.'); return }
    setSaving(true); setError('')
    try {
      const loc = await imsApi.createLocation({ name: name.trim(), code: code.trim().toUpperCase().replace(/\s+/g, '_'), address: address || undefined })
      qc.invalidateQueries({ queryKey: ['ims-locations'] })
      onCreated(loc)
    } catch (e) { setError((e as Error).message); setSaving(false) }
  }

  return (
    <div className="fixed inset-0 bg-black/80 flex items-center justify-center z-[60]">
      <div className="bg-slate-800 border border-slate-700 rounded-xl w-full max-w-sm p-5 shadow-2xl">
        <h3 className="text-base font-semibold mb-4 text-white">{t('inv.createLocationTitle')}</h3>
        <div className="space-y-3">
          <div>
            <label className="block text-xs text-slate-400 mb-1">{t('inv.nameStar')}</label>
            <input value={name} onChange={e => setName(e.target.value)} className={cls} placeholder="e.g. JABCO Yard" />
          </div>
          <div>
            <label className="block text-xs text-slate-400 mb-1">{t('inv.codeStar')}</label>
            <input value={code} onChange={e => setCode(e.target.value.toUpperCase().replace(/[^A-Z0-9_]/g,''))} className={cls} placeholder="e.g. JABCO_YARD" />
          </div>
          <div>
            <label className="block text-xs text-slate-400 mb-1">{t('inv.address')}</label>
            <input value={address} onChange={e => setAddress(e.target.value)} className={cls} />
          </div>
          {error && <p className="text-red-400 text-xs">{error}</p>}
        </div>
        <div className="flex gap-3 mt-4">
          <button onClick={submit} disabled={saving || !name || !code}
            className="flex-1 py-2 bg-orange-600 hover:bg-orange-500 disabled:opacity-50 text-white text-sm rounded-lg">
            {saving ? t('inv.creating') : t('common.create')}
          </button>
          <button onClick={onClose} className="px-4 py-2 text-slate-400 hover:text-white text-sm">{t('common.cancel')}</button>
        </div>
      </div>
    </div>
  )
}

const SERVICE_TYPE_OPTIONS = ['OIL_CHANGE','FULL_SERVICE','TYRES','BRAKES','INSPECTION','WASH','OTHER'] as const


// ── Add Vehicle Modal ─────────────────────────────────────────────────────────

function AddVehicleModal({
  locations: initLocations,
  onClose,
}: {
  locations: { id: string; name: string; code: string }[]
  onClose: () => void
}) {
  const qc = useQueryClient()
  const { t } = useTranslation()
  const [locations, setLocations] = useState(initLocations)
  const [showCreateLoc, setShowCreateLoc] = useState(false)

  const [form, setForm] = useState({
    name: '', owner_entity: 'JABCO', owner_entity_custom: '',
    location_id: '',
    registration_number: '', make: '', model: '', year: String(new Date().getFullYear()),
    colour: '', vehicle_type: 'CAR', fuel_type: 'PETROL',
    vin: '', engine_number: '',
    registration_expiry: '', purchase_date: '', purchase_price: '',
    current_mileage_km: '', unit_value: '', condition: 'GOOD',
    last_service_date: '', service_interval_days: '90',
  })
  const set = (k: string) => (e: React.ChangeEvent<HTMLInputElement | HTMLSelectElement>) =>
    setForm(f => ({ ...f, [k]: e.target.value }))

  const ownerEntityFinal = form.owner_entity === 'Other' ? form.owner_entity_custom : form.owner_entity

  const { mutate, isPending, error } = useMutation({
    mutationFn: () => imsApi.createVehicle({
      name: form.name,
      owner_entity: ownerEntityFinal,
      location_id: form.location_id || undefined,
      registration_number: form.registration_number,
      make: form.make,
      model: form.model,
      year: Number(form.year),
      colour: form.colour || undefined,
      vehicle_type: form.vehicle_type,
      fuel_type: form.fuel_type,
      vin: form.vin || undefined,
      engine_number: form.engine_number || undefined,
      registration_expiry: form.registration_expiry || undefined,
      purchase_date: form.purchase_date || undefined,
      purchase_price: form.purchase_price ? Number(form.purchase_price) : undefined,
      current_mileage_km: form.current_mileage_km ? Number(form.current_mileage_km) : undefined,
      unit_value: form.unit_value ? Number(form.unit_value) : undefined,
      condition: form.condition,
      last_service_date: form.last_service_date || undefined,
      service_interval_days: Number(form.service_interval_days),
    }),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ['ims-vehicles'] })
      onClose()
    },
  })

  return (
    <div className="fixed inset-0 bg-black/60 flex items-center justify-center z-50">
      <div className="bg-slate-800 border border-slate-700 rounded-xl w-full max-w-lg p-6 shadow-2xl max-h-[90vh] overflow-y-auto">
        <h2 className="text-lg font-semibold mb-4 text-white">{t('inv.addVehicleTitle')}</h2>
        <div className="space-y-3">
          <div className="flex gap-3">
            <div className="flex-1">
              <label className="block text-xs text-slate-400 mb-1">{t('inv.displayNameStar')}</label>
              <input value={form.name} onChange={set('name')} className={cls} placeholder="e.g. Toyota Hilux — White" />
            </div>
            <div className="flex-1">
              <label className="block text-xs text-slate-400 mb-1">{t('inv.ownerEntityStar')}</label>
              <select value={form.owner_entity} onChange={set('owner_entity')} className={cls}>
                {VEHICLE_OWNER_OPTIONS.map(o => <option key={o} value={o}>{o}</option>)}
              </select>
              {form.owner_entity === 'Other' && (
                <input value={form.owner_entity_custom} onChange={set('owner_entity_custom')}
                  className={`${cls} mt-1`} placeholder={t('inv.ownerEntityPlaceholder')} />
              )}
            </div>
          </div>

          {/* Location — optional, with inline create */}
          <div>
            <div className="flex items-center justify-between mb-1">
              <label className="text-xs text-slate-400">{t('inv.colLocation')}</label>
              <button type="button" onClick={() => setShowCreateLoc(true)}
                className="text-xs text-orange-400 hover:text-orange-300">{t('inv.createLocation')}</button>
            </div>
            <select value={form.location_id} onChange={set('location_id')} className={cls}>
              <option value="">{t('inv.noLocation')}</option>
              {locations.map(l => <option key={l.id} value={l.id}>[{l.code}] {l.name}</option>)}
            </select>
          </div>

          <div className="flex gap-3">
            <div className="flex-1">
              <label className="block text-xs text-slate-400 mb-1">{t('inv.registrationStar')}</label>
              <input value={form.registration_number} onChange={set('registration_number')} className={cls} placeholder="e.g. PAB 1234" />
            </div>
            <div className="flex-1">
              <label className="block text-xs text-slate-400 mb-1">{t('inv.vehicleType')}</label>
              <select value={form.vehicle_type} onChange={set('vehicle_type')} className={cls}>
                {VEHICLE_TYPES.map(vt => <option key={vt} value={vt}>{vt}</option>)}
              </select>
            </div>
          </div>
          <div className="flex gap-3">
            <div className="flex-1">
              <label className="block text-xs text-slate-400 mb-1">{t('inv.makeStar')}</label>
              <input value={form.make} onChange={set('make')} className={cls} placeholder="Toyota" />
            </div>
            <div className="flex-1">
              <label className="block text-xs text-slate-400 mb-1">{t('inv.modelStar')}</label>
              <input value={form.model} onChange={set('model')} className={cls} placeholder="Hilux" />
            </div>
            <div className="w-24">
              <label className="block text-xs text-slate-400 mb-1">{t('inv.yearStar')}</label>
              <input type="number" min="1900" max="2100" value={form.year} onChange={set('year')} className={cls} />
            </div>
          </div>
          <div className="flex gap-3">
            <div className="flex-1">
              <label className="block text-xs text-slate-400 mb-1">{t('inv.colour')}</label>
              <input value={form.colour} onChange={set('colour')} className={cls} />
            </div>
            <div className="flex-1">
              <label className="block text-xs text-slate-400 mb-1">{t('inv.fuelType')}</label>
              <select value={form.fuel_type} onChange={set('fuel_type')} className={cls}>
                {['PETROL','DIESEL','HYBRID','ELECTRIC','NONE'].map(f => <option key={f} value={f}>{f}</option>)}
              </select>
            </div>
          </div>
          <div className="flex gap-3">
            <div className="flex-1">
              <label className="block text-xs text-slate-400 mb-1">{t('inv.regExpiry')}</label>
              <input type="date" value={form.registration_expiry} onChange={set('registration_expiry')} className={cls} />
            </div>
          </div>
          <div className="flex gap-3">
            <div className="flex-1">
              <label className="block text-xs text-slate-400 mb-1">{t('inv.purchaseDate')}</label>
              <input type="date" value={form.purchase_date} onChange={set('purchase_date')} className={cls} />
            </div>
            <div className="flex-1">
              <label className="block text-xs text-slate-400 mb-1">{t('inv.purchasePriceTTD')}</label>
              <input type="number" step="0.01" value={form.purchase_price} onChange={set('purchase_price')} className={cls} />
            </div>
            <div className="flex-1">
              <label className="block text-xs text-slate-400 mb-1">{t('inv.currentValueTTD')}</label>
              <input type="number" step="0.01" value={form.unit_value} onChange={set('unit_value')} className={cls} />
            </div>
          </div>
          <div className="flex gap-3">
            <div className="flex-1">
              <label className="block text-xs text-slate-400 mb-1">{t('inv.vin')}</label>
              <input value={form.vin} onChange={set('vin')} className={cls} />
            </div>
            <div className="flex-1">
              <label className="block text-xs text-slate-400 mb-1">{t('inv.engineNumber')}</label>
              <input value={form.engine_number} onChange={set('engine_number')} className={cls} />
            </div>
          </div>
          <div className="flex gap-3">
            <div className="flex-1">
              <label className="block text-xs text-slate-400 mb-1">{t('inv.condition')}</label>
              <select value={form.condition} onChange={set('condition')} className={cls}>
                {['NEW','GOOD','FAIR','POOR'].map(c => <option key={c} value={c}>{c}</option>)}
              </select>
            </div>
            <div className="flex-1">
              <label className="block text-xs text-slate-400 mb-1">{t('inv.mileageKm')}</label>
              <input type="number" min="0" value={form.current_mileage_km} onChange={set('current_mileage_km')} className={cls} />
            </div>
          </div>

          {/* Service tracking */}
          <div className="border-t border-slate-700 pt-3">
            <p className="text-xs text-slate-400 mb-2 font-medium">{t('inv.serviceTracking')}</p>
            <div className="flex gap-3">
              <div className="flex-1">
                <label className="block text-xs text-slate-400 mb-1">{t('inv.serviceDate')}</label>
                <input type="date" value={form.last_service_date} onChange={set('last_service_date')} className={cls} />
              </div>
              <div className="flex-1">
                <label className="block text-xs text-slate-400 mb-1">{t('inv.serviceIntervalDays')}</label>
                <input type="number" min="1" max="3650" value={form.service_interval_days} onChange={set('service_interval_days')} className={cls} />
                <p className="text-xs text-slate-500 mt-0.5">{t('inv.defaultServiceInterval')}</p>
              </div>
            </div>
          </div>

          {error && <p className="text-red-400 text-xs">{error instanceof Error ? error.message : 'Failed.'}</p>}
        </div>
        <div className="flex gap-3 mt-5">
          <button
            onClick={() => mutate()}
            disabled={isPending || !form.name || !form.registration_number || !form.make || !form.model || !form.year || !ownerEntityFinal}
            className="flex-1 py-2 bg-orange-600 hover:bg-orange-500 disabled:opacity-50 text-white text-sm rounded-lg transition-colors"
          >
            {isPending ? t('common.saving') : t('inv.addVehicleBtn')}
          </button>
          <button onClick={onClose} className="px-4 py-2 text-slate-400 hover:text-white text-sm transition-colors">{t('common.cancel')}</button>
        </div>
      </div>

      {showCreateLoc && (
        <CreateLocationModal
          onClose={() => setShowCreateLoc(false)}
          onCreated={(loc) => {
            setLocations(prev => [...prev, loc])
            setForm(f => ({ ...f, location_id: loc.id }))
            setShowCreateLoc(false)
          }}
        />
      )}
    </div>
  )
}

// ── Edit Vehicle Modal ────────────────────────────────────────────────────────

function EditVehicleModal({
  vehicle,
  locations,
  onClose,
}: {
  vehicle: Vehicle
  locations: { id: string; name: string; code: string }[]
  onClose: () => void
}) {
  const qc = useQueryClient()
  const { t } = useTranslation()
  const [form, setForm] = useState({
    item_name: vehicle.item_name ?? '',
    owner_entity: vehicle.owner_entity ?? vehicle.fleet_type ?? '',
    owner_entity_custom: '',
    location_id: vehicle.location_id ?? '',
    colour: vehicle.colour ?? '',
    condition: vehicle.item_condition ?? 'GOOD',
    current_mileage_km: vehicle.current_mileage_km != null ? String(vehicle.current_mileage_km) : '',
    unit_value: vehicle.current_value != null ? String(vehicle.current_value) : '',
    registration_expiry: vehicle.registration_expiry ? vehicle.registration_expiry.slice(0, 10) : '',
    vin: vehicle.vin ?? '',
    engine_number: vehicle.engine_number ?? '',
    sim_number: vehicle.sim_number ?? '',
  })
  const set = (k: string) => (e: React.ChangeEvent<HTMLInputElement | HTMLSelectElement>) =>
    setForm(f => ({ ...f, [k]: e.target.value }))

  const ownerEntityFinal = form.owner_entity === 'Other' ? form.owner_entity_custom : form.owner_entity

  const { mutate, isPending, error } = useMutation({
    mutationFn: async () => {
      const vehicleP = imsApi.updateVehicle(vehicle.id, {
        owner_entity: ownerEntityFinal || undefined,
        colour: form.colour || undefined,
        condition: form.condition || undefined,
        current_mileage_km: form.current_mileage_km ? Number(form.current_mileage_km) : undefined,
        unit_value: form.unit_value ? Number(form.unit_value) : undefined,
        registration_expiry: (form.registration_expiry && DATE_RE.test(form.registration_expiry)) ? form.registration_expiry : undefined,
        location_id: form.location_id || undefined,
        vin: form.vin || undefined,
        engine_number: form.engine_number || undefined,
        sim_number: form.sim_number || undefined,
      })
      const itemPatch: Record<string, unknown> = {}
      if (form.item_name.trim() && form.item_name.trim() !== vehicle.item_name) itemPatch.name = form.item_name.trim()
      const itemP = Object.keys(itemPatch).length > 0
        ? imsApi.updateItem(vehicle.item_id, itemPatch as Parameters<typeof imsApi.updateItem>[1])
        : Promise.resolve()
      return Promise.all([vehicleP, itemP])
    },
    onSuccess: () => { qc.invalidateQueries({ queryKey: ['ims-vehicles'] }); onClose() },
  })

  return (
    <div className="fixed inset-0 bg-black/60 flex items-center justify-center z-[60]">
      <div className="bg-slate-800 border border-slate-700 rounded-xl w-full max-w-md p-5 shadow-2xl max-h-[90vh] overflow-y-auto">
        <h3 className="text-base font-semibold mb-1 text-white">{t('inv.editVehicleTitle')}</h3>
        <p className="text-xs text-slate-400 mb-4">{vehicle.registration_number} — {vehicle.make} {vehicle.model}</p>
        <div className="space-y-3">
          <div>
            <label className="block text-xs text-slate-400 mb-1">{t('inv.nameStar')}</label>
            <input value={form.item_name} onChange={set('item_name')} className={cls} placeholder={t('inv.vehicleNamePlaceholder')} />
          </div>
          <div>
            <label className="block text-xs text-slate-400 mb-1">{t('inv.ownerEntityStar')}</label>
            <select value={form.owner_entity} onChange={set('owner_entity')} className={cls}>
              {VEHICLE_OWNER_OPTIONS.map(o => <option key={o} value={o}>{o}</option>)}
              <option value="Other">Other</option>
            </select>
            {form.owner_entity === 'Other' && (
              <input value={form.owner_entity_custom} onChange={set('owner_entity_custom')}
                className={`${cls} mt-1`} placeholder={t('inv.ownerEntityPlaceholder')} />
            )}
          </div>
          <div>
            <label className="block text-xs text-slate-400 mb-1">{t('inv.colLocation')}</label>
            <select value={form.location_id} onChange={set('location_id')} className={cls}>
              <option value="">{t('inv.noLocation')}</option>
              {locations.map(l => <option key={l.id} value={l.id}>[{l.code}] {l.name}</option>)}
            </select>
          </div>
          <div className="flex gap-3">
            <div className="flex-1">
              <label className="block text-xs text-slate-400 mb-1">{t('inv.condition')}</label>
              <select value={form.condition} onChange={set('condition')} className={cls}>
                {['NEW','GOOD','FAIR','POOR'].map(c => <option key={c} value={c}>{c}</option>)}
              </select>
            </div>
            <div className="flex-1">
              <label className="block text-xs text-slate-400 mb-1">{t('inv.colour')}</label>
              <input value={form.colour} onChange={set('colour')} className={cls} />
            </div>
          </div>
          <div className="flex gap-3">
            <div className="flex-1">
              <label className="block text-xs text-slate-400 mb-1">{t('inv.currentValueTTD')}</label>
              <input type="number" step="0.01" min="0" value={form.unit_value} onChange={set('unit_value')} className={cls} />
            </div>
            <div className="flex-1">
              <label className="block text-xs text-slate-400 mb-1">{t('inv.mileageKm')}</label>
              <input type="number" min="0" value={form.current_mileage_km} onChange={set('current_mileage_km')} className={cls} />
            </div>
          </div>
          <div className="flex gap-3">
            <div className="flex-1">
              <label className="block text-xs text-slate-400 mb-1">{t('inv.regExpiry')}</label>
              <input type="date" value={form.registration_expiry} onChange={set('registration_expiry')} className={cls} />
            </div>
          </div>
          <div className="flex gap-3">
            <div className="flex-1">
              <label className="block text-xs text-slate-400 mb-1">{t('inv.vinChassis')}</label>
              <input value={form.vin} onChange={set('vin')} className={`${cls} font-mono`} placeholder="e.g. JTMBD33V806023456" />
            </div>
            <div className="flex-1">
              <label className="block text-xs text-slate-400 mb-1">{t('inv.engineNumber')}</label>
              <input value={form.engine_number} onChange={set('engine_number')} className={`${cls} font-mono`} placeholder="e.g. 2AZ1234567" />
            </div>
          </div>
          <div className="flex gap-3">
            <div className="flex-1">
              <label className="block text-xs text-slate-400 mb-1">{t('inv.simNumber')}</label>
              <input value={form.sim_number} onChange={set('sim_number')} className={cls} placeholder="e.g. 18681234567" />
            </div>
            <div className="flex-1" />
          </div>
          {error && <p className="text-red-400 text-xs">{error instanceof Error ? error.message : 'Failed.'}</p>}
        </div>
        <div className="flex gap-3 mt-4">
          <button onClick={() => mutate()} disabled={isPending}
            className="flex-1 py-2 bg-orange-600 hover:bg-orange-500 disabled:opacity-50 text-white text-sm rounded-lg transition-colors">
            {isPending ? t('common.saving') : t('inv.saveChanges')}
          </button>
          <button onClick={onClose} className="px-4 py-2 text-slate-400 hover:text-white text-sm transition-colors">{t('common.cancel')}</button>
        </div>
      </div>
    </div>
  )
}

// ── Movement Modal ─────────────────────────────────────────────────────────────

function RecordMovementModal({
  item,
  locations,
  onClose,
}: {
  item: Item
  locations: { id: string; name: string; code: string }[]
  onClose: () => void
}) {
  const qc = useQueryClient()
  const { t } = useTranslation()
  const [type, setType] = useState<MovementType>('RECEIVE')
  const [quantity, setQuantity] = useState('')
  const [toLoc, setToLoc] = useState('')
  const [notes, setNotes] = useState('')
  const [salePrice, setSalePrice] = useState('')
  const [customerName, setCustomerName] = useState('')
  const [error, setError] = useState<string | null>(null)

  const mutation = useMutation({
    mutationFn: () =>
      imsApi.recordMovement({
        item_id: item.id,
        movement_type: type,
        quantity: parseFloat(quantity),
        to_location_id: type === 'TRANSFER' ? toLoc : undefined,
        notes: notes || undefined,
        sale_price: type === 'SALE' ? parseFloat(salePrice) : undefined,
        customer_name: type === 'SALE' && customerName ? customerName : undefined,
        idempotency_key: uuidv4(),
      }),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ['ims-items'] })
      qc.invalidateQueries({ queryKey: ['ims-item', item.id] })
      qc.invalidateQueries({ queryKey: ['ims-movements'] })
      onClose()
    },
    onError: (e: Error) => setError(e.message),
  })

  return (
    <div className="fixed inset-0 bg-black/60 flex items-center justify-center z-50 p-4">
      <div className="bg-slate-800 border border-slate-700 rounded-lg w-full max-w-md shadow-xl">
        <div className="flex items-center justify-between px-5 py-4 border-b border-slate-700">
          <h2 className="text-white font-semibold">{t('inv.recordMovementTitle')}</h2>
          <button onClick={onClose} className="text-slate-400 hover:text-white text-xl leading-none">&times;</button>
        </div>
        <div className="px-5 py-4 space-y-4">
          <div className="text-slate-400 text-sm">{t('common.name')}: <span className="text-white font-medium">{item.name}</span>
            <span className="ml-2 text-slate-500">({t('inv.itemOnHand', { qty: item.quantity_on_hand, uom: item.unit_of_measure })})</span>
          </div>

          <div>
            <label className="block text-slate-400 text-xs mb-1">{t('inv.movementType')}</label>
            <select
              value={type}
              onChange={e => setType(e.target.value as MovementType)}
              className="w-full bg-slate-700 border border-slate-600 rounded px-3 py-2 text-white text-sm"
            >
              {(['RECEIVE','RETURN','CONSUME','ADJUSTMENT','TRANSFER','DISPOSAL','SALE'] as MovementType[]).map(mt => (
                <option key={mt} value={mt}>{mt}</option>
              ))}
            </select>
          </div>

          <div>
            <label className="block text-slate-400 text-xs mb-1">{t('inv.quantity')}</label>
            <input
              type="number"
              value={quantity}
              onChange={e => setQuantity(e.target.value)}
              placeholder="0"
              min="0.01"
              step="0.01"
              className="w-full bg-slate-700 border border-slate-600 rounded px-3 py-2 text-white text-sm"
            />
          </div>

          {type === 'TRANSFER' && (
            <div>
              <label className="block text-slate-400 text-xs mb-1">{t('inv.destLocation')}</label>
              <select
                value={toLoc}
                onChange={e => setToLoc(e.target.value)}
                className="w-full bg-slate-700 border border-slate-600 rounded px-3 py-2 text-white text-sm"
              >
                <option value="">{t('inv.selectLocation')}</option>
                {locations.map(l => (
                  <option key={l.id} value={l.id}>[{l.code}] {l.name}</option>
                ))}
              </select>
            </div>
          )}

          {type === 'SALE' && (
            <>
              <div>
                <label className="block text-slate-400 text-xs mb-1">{t('inv.salePriceTTD')}</label>
                <input
                  type="number"
                  value={salePrice}
                  onChange={e => setSalePrice(e.target.value)}
                  placeholder="0.00"
                  min="0.01"
                  step="0.01"
                  className="w-full bg-slate-700 border border-slate-600 rounded px-3 py-2 text-white text-sm"
                />
              </div>
              <div>
                <label className="block text-slate-400 text-xs mb-1">{t('inv.customerNameOpt')}</label>
                <input
                  type="text"
                  value={customerName}
                  onChange={e => setCustomerName(e.target.value)}
                  className="w-full bg-slate-700 border border-slate-600 rounded px-3 py-2 text-white text-sm"
                />
              </div>
            </>
          )}

          <div>
            <label className="block text-slate-400 text-xs mb-1">{t('inv.notesOpt')}</label>
            <textarea
              value={notes}
              onChange={e => setNotes(e.target.value)}
              rows={2}
              className="w-full bg-slate-700 border border-slate-600 rounded px-3 py-2 text-white text-sm resize-none"
            />
          </div>

          {error && <p className="text-red-400 text-sm">{error}</p>}
        </div>
        <div className="flex justify-end gap-3 px-5 py-4 border-t border-slate-700">
          <button
            onClick={onClose}
            className="px-4 py-2 rounded text-sm text-slate-300 hover:text-white transition-colors"
          >{t('common.cancel')}</button>
          <button
            onClick={() => mutation.mutate()}
            disabled={mutation.isPending || !quantity || (type === 'TRANSFER' && !toLoc) || (type === 'SALE' && !salePrice)}
            className="px-4 py-2 rounded text-sm bg-orange-600 hover:bg-orange-500 text-white disabled:opacity-50 disabled:cursor-not-allowed transition-colors"
          >
            {mutation.isPending ? t('common.saving') : t('inv.record')}
          </button>
        </div>
      </div>
    </div>
  )
}

// ── Add Barcode Modal ─────────────────────────────────────────────────────────

function AddBarcodeModal({ itemId, onClose }: { itemId: string; onClose: () => void }) {
  const qc = useQueryClient()
  const { t } = useTranslation()
  const [value, setValue] = useState('')
  const [type, setType] = useState('CODE128')
  const [isPrimary, setIsPrimary] = useState(false)

  const { mutate, isPending, error } = useMutation({
    mutationFn: () => imsApi.addBarcode(itemId, { barcode_value: value, barcode_type: type, is_primary: isPrimary }),
    onSuccess: () => { qc.invalidateQueries({ queryKey: ['ims-item', itemId] }); onClose() },
  })

  return (
    <div className="fixed inset-0 bg-black/60 flex items-center justify-center z-50">
      <div className="bg-slate-800 border border-slate-700 rounded-xl w-full max-w-sm p-6 shadow-2xl">
        <h2 className="text-base font-semibold mb-4 text-white">{t('inv.addBarcodeTitle')}</h2>
        <div className="space-y-3">
          <div>
            <label className="block text-xs text-slate-400 mb-1">{t('inv.barcodeValueStar')}</label>
            <input value={value} onChange={e => setValue(e.target.value)} className={cls} placeholder="e.g. 123456789012" autoFocus />
          </div>
          <div>
            <label className="block text-xs text-slate-400 mb-1">{t('common.type')}</label>
            <select value={type} onChange={e => setType(e.target.value)} className={cls}>
              {['EAN13','EAN8','UPC_A','CODE128','QR','CUSTOM'].map(bt => <option key={bt} value={bt}>{bt}</option>)}
            </select>
          </div>
          <div className="flex items-center gap-2">
            <input type="checkbox" id="bc_primary" checked={isPrimary} onChange={e => setIsPrimary(e.target.checked)} className="rounded" />
            <label htmlFor="bc_primary" className="text-sm text-slate-300">{t('inv.setPrimary')}</label>
          </div>
          {error && <p className="text-red-400 text-xs">{error instanceof Error ? error.message : 'Failed.'}</p>}
        </div>
        <div className="flex gap-3 mt-5">
          <button onClick={() => mutate()} disabled={isPending || !value} className="flex-1 py-2 bg-orange-600 hover:bg-orange-500 disabled:opacity-50 text-white text-sm rounded-lg transition-colors">
            {isPending ? t('common.saving') : t('common.add')}
          </button>
          <button onClick={onClose} className="px-4 py-2 text-slate-400 hover:text-white text-sm transition-colors">{t('common.cancel')}</button>
        </div>
      </div>
    </div>
  )
}

// ── Edit Item Modal ───────────────────────────────────────────────────────────

function EditItemModal({
  item,
  locations,
  onClose,
}: {
  item: Item
  locations: { id: string; name: string; code: string }[]
  onClose: () => void
}) {
  const qc = useQueryClient()
  const { t } = useTranslation()
  const [form, setForm] = useState({
    name: item.name,
    description: '',
    unit_value: item.unit_value != null ? String(item.unit_value) : '',
    manufacturer: item.manufacturer ?? '',
    model_number: item.model_number ?? '',
    condition: item.condition,
    location_id: '',
  })
  const set = (k: string) => (e: React.ChangeEvent<HTMLInputElement | HTMLSelectElement | HTMLTextAreaElement>) =>
    setForm(f => ({ ...f, [k]: e.target.value }))

  const { mutate, isPending, error } = useMutation({
    mutationFn: () => {
      const patch: Record<string, unknown> = {}
      if (form.name !== item.name) patch.name = form.name
      if (form.description) patch.description = form.description
      if (form.condition !== item.condition) patch.condition = form.condition
      if (form.unit_value !== String(item.unit_value ?? '')) patch.unit_value = form.unit_value ? Number(form.unit_value) : null
      if (form.manufacturer !== (item.manufacturer ?? '')) patch.manufacturer = form.manufacturer || null
      if (form.model_number !== (item.model_number ?? '')) patch.model_number = form.model_number || null
      return imsApi.updateItem(item.id, patch as Parameters<typeof imsApi.updateItem>[1])
    },
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ['ims-items'] })
      qc.invalidateQueries({ queryKey: ['ims-item', item.id] })
      onClose()
    },
  })

  return (
    <div className="fixed inset-0 bg-black/80 flex items-center justify-center z-[60]">
      <div className="bg-slate-800 border border-slate-700 rounded-xl w-full max-w-sm p-5 shadow-2xl">
        <h3 className="text-base font-semibold mb-1 text-white">{t('inv.editItemTitle')}</h3>
        <p className="text-xs text-slate-400 mb-4">{item.sku ? item.sku + ' · ' : ''}{item.location_name}</p>
        <div className="space-y-3">
          <div>
            <label className="block text-xs text-slate-400 mb-1">{t('inv.nameStar')}</label>
            <input value={form.name} onChange={set('name')} className={cls} />
          </div>
          <div className="flex gap-3">
            <div className="flex-1">
              <label className="block text-xs text-slate-400 mb-1">{t('inv.unitValueTTD')}</label>
              <input type="number" step="0.01" min="0" value={form.unit_value} onChange={set('unit_value')} className={cls} />
            </div>
            <div className="flex-1">
              <label className="block text-xs text-slate-400 mb-1">{t('inv.condition')}</label>
              <select value={form.condition} onChange={set('condition')} className={cls}>
                {['NEW','GOOD','FAIR','POOR','WRITTEN_OFF'].map(c => <option key={c} value={c}>{c}</option>)}
              </select>
            </div>
          </div>
          <div className="flex gap-3">
            <div className="flex-1">
              <label className="block text-xs text-slate-400 mb-1">{t('inv.manufacturerLbl')}</label>
              <input value={form.manufacturer} onChange={set('manufacturer')} className={cls} />
            </div>
            <div className="flex-1">
              <label className="block text-xs text-slate-400 mb-1">{t('inv.modelNumberLbl')}</label>
              <input value={form.model_number} onChange={set('model_number')} className={cls} />
            </div>
          </div>
          <div>
            <label className="block text-xs text-slate-400 mb-1">{t('inv.newLocation')}</label>
            <select value={form.location_id} onChange={set('location_id')} className={cls}>
              <option value="">{t('inv.keepCurrent')}</option>
              {locations.map(l => <option key={l.id} value={l.id}>[{l.code}] {l.name}</option>)}
            </select>
          </div>
          <div>
            <label className="block text-xs text-slate-400 mb-1">{t('inv.descriptionReplaces')}</label>
            <textarea value={form.description} onChange={set('description')} rows={2} className={cls} placeholder={t('inv.leaveBlankKeep')} />
          </div>
          {error && <p className="text-red-400 text-xs">{error instanceof Error ? error.message : 'Failed.'}</p>}
        </div>
        <div className="flex gap-3 mt-4">
          <button onClick={() => mutate()} disabled={isPending || !form.name}
            className="flex-1 py-2 bg-orange-600 hover:bg-orange-500 disabled:opacity-50 text-white text-sm rounded-lg transition-colors">
            {isPending ? t('common.saving') : t('inv.saveChanges')}
          </button>
          <button onClick={onClose} className="px-4 py-2 text-slate-400 hover:text-white text-sm transition-colors">{t('common.cancel')}</button>
        </div>
      </div>
    </div>
  )
}

// ── Dispose Asset Modal ───────────────────────────────────────────────────────

function DisposeAssetModal({ item, onClose }: { item: Item; onClose: () => void }) {
  const qc = useQueryClient()
  const [form, setForm] = useState({
    disposal_type:  'WRITE_OFF' as 'SALE' | 'WRITE_OFF' | 'TRANSFER',
    disposal_date:  new Date().toISOString().slice(0, 10),
    disposal_notes: '',
    sale_price_ttd: '',
    buyer_name:     '',
  })
  const [showGl, setShowGl] = useState(false)
  const [glForm, setGlForm] = useState({
    owner_entity_id:        '',
    asset_gl_account_id:    '',
    acc_dep_gl_account_id:  '',
    proceeds_gl_account_id: '',
    gain_gl_account_id:     '',
    loss_gl_account_id:     '',
  })
  const [submitErr, setSubmitErr] = useState('')

  const { data: glAccounts = [] } = useQuery<GlAccount[]>({
    queryKey: ['gl-accounts', glForm.owner_entity_id],
    queryFn: () => glApi.getAccounts({ owner_entity_id: glForm.owner_entity_id, is_active: 'true' }),
    enabled: !!glForm.owner_entity_id && showGl,
    staleTime: 60_000,
  })

  const set = (k: keyof typeof form) => (e: React.ChangeEvent<HTMLInputElement | HTMLSelectElement | HTMLTextAreaElement>) =>
    setForm(f => ({ ...f, [k]: e.target.value }))

  const setGl = (k: keyof typeof glForm) => (e: React.ChangeEvent<HTMLInputElement | HTMLSelectElement>) =>
    setGlForm(f => ({ ...f, [k]: e.target.value }))

  const { mutate, isPending } = useMutation({
    mutationFn: () => {
      const payload: Parameters<typeof imsApi.disposeItem>[1] = {
        disposal_type:  form.disposal_type,
        disposal_date:  form.disposal_date,
        disposal_notes: form.disposal_notes || undefined,
        sale_price_ttd: form.disposal_type === 'SALE' && form.sale_price_ttd ? parseFloat(form.sale_price_ttd) : undefined,
        buyer_name:     (form.disposal_type === 'SALE' || form.disposal_type === 'TRANSFER') && form.buyer_name ? form.buyer_name : undefined,
      }
      if (showGl && glForm.owner_entity_id && glForm.asset_gl_account_id) {
        payload.owner_entity_id       = glForm.owner_entity_id
        payload.asset_gl_account_id   = glForm.asset_gl_account_id
        payload.acc_dep_gl_account_id = glForm.acc_dep_gl_account_id || undefined
        payload.proceeds_gl_account_id = glForm.proceeds_gl_account_id || undefined
        payload.gain_gl_account_id     = glForm.gain_gl_account_id || undefined
        payload.loss_gl_account_id     = glForm.loss_gl_account_id || undefined
      }
      return imsApi.disposeItem(item.id, payload)
    },
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: ['ims-items'] })
      onClose()
    },
    onError: (e: unknown) => setSubmitErr((e as Error).message),
  })

  const cls = 'bg-slate-700 border border-slate-600 rounded px-2 py-1.5 text-white text-xs focus:outline-none focus:ring-1 focus:ring-orange-500 w-full'
  const assetAccounts  = glAccounts.filter(a => a.account_type === 'ASSET')
  const expenseAccounts = glAccounts.filter(a => a.account_type === 'EXPENSE')
  const incomeAccounts = glAccounts.filter(a => a.account_type === 'REVENUE' || a.account_type === 'OTHER_INCOME')

  return (
    <div className="fixed inset-0 bg-black/60 flex items-center justify-center z-50 p-4">
      <div className="bg-slate-800 border border-slate-700 rounded-xl w-full max-w-lg p-6 shadow-2xl max-h-[90vh] overflow-y-auto">
        <div className="flex items-center justify-between mb-4">
          <div>
            <h2 className="text-lg font-semibold text-white">Dispose Asset</h2>
            <p className="text-slate-400 text-xs mt-0.5">{item.name}</p>
          </div>
          <button onClick={onClose} className="text-slate-400 hover:text-white text-xl leading-none">&times;</button>
        </div>

        <div className="space-y-3 mb-4">
          <div className="grid grid-cols-2 gap-3">
            <div>
              <label className="block text-xs text-slate-400 mb-1">Disposal Type *</label>
              <select value={form.disposal_type} onChange={set('disposal_type')} className={cls}>
                <option value="SALE">Sale</option>
                <option value="WRITE_OFF">Write-Off</option>
                <option value="TRANSFER">Internal Transfer</option>
              </select>
            </div>
            <div>
              <label className="block text-xs text-slate-400 mb-1">Disposal Date *</label>
              <input type="date" value={form.disposal_date} onChange={set('disposal_date')} className={cls} />
            </div>
          </div>

          {form.disposal_type === 'SALE' && (
            <div className="grid grid-cols-2 gap-3">
              <div>
                <label className="block text-xs text-slate-400 mb-1">Sale Price (TTD)</label>
                <input type="number" min="0" step="0.01" value={form.sale_price_ttd} onChange={set('sale_price_ttd')} className={cls} placeholder="0.00" />
              </div>
              <div>
                <label className="block text-xs text-slate-400 mb-1">Buyer Name</label>
                <input value={form.buyer_name} onChange={set('buyer_name')} className={cls} />
              </div>
            </div>
          )}
          {form.disposal_type === 'TRANSFER' && (
            <div>
              <label className="block text-xs text-slate-400 mb-1">Transfer To</label>
              <input value={form.buyer_name} onChange={set('buyer_name')} className={cls} placeholder="Entity or department" />
            </div>
          )}

          <div>
            <label className="block text-xs text-slate-400 mb-1">Notes</label>
            <textarea value={form.disposal_notes} onChange={set('disposal_notes')} rows={2}
              className={cls + ' resize-none'} placeholder="Reason for disposal, condition at disposal, etc." />
          </div>
        </div>

        {/* Optional GL section */}
        {form.disposal_type !== 'TRANSFER' && (
          <div className="border border-slate-600 rounded-lg overflow-hidden mb-4">
            <button onClick={() => setShowGl(v => !v)}
              className="w-full px-3 py-2 text-left text-xs text-slate-300 bg-slate-700/50 hover:bg-slate-700 transition-colors flex items-center justify-between">
              <span>Post to Finance Ledger (optional)</span>
              <span className="text-slate-500">{showGl ? '▲' : '▼'}</span>
            </button>
            {showGl && (
              <div className="p-3 space-y-2">
                <div>
                  <label className="block text-xs text-slate-400 mb-1">Entity</label>
                  <select value={glForm.owner_entity_id} onChange={setGl('owner_entity_id')} className={cls}>
                    <option value="">— select entity —</option>
                    {ENTITY_OPTIONS.map(o => <option key={o.id} value={o.id}>{o.name}</option>)}
                  </select>
                </div>
                <div>
                  <label className="block text-xs text-slate-400 mb-1">Asset GL Account (Cr)</label>
                  <select value={glForm.asset_gl_account_id} onChange={setGl('asset_gl_account_id')} className={cls} disabled={!glForm.owner_entity_id}>
                    <option value="">{glForm.owner_entity_id ? '— pick account —' : '← select entity first'}</option>
                    {assetAccounts.map(a => <option key={a.id} value={a.id}>{a.account_code} — {a.account_name}</option>)}
                  </select>
                </div>
                <div>
                  <label className="block text-xs text-slate-400 mb-1">Accumulated Depreciation (Dr)</label>
                  <select value={glForm.acc_dep_gl_account_id} onChange={setGl('acc_dep_gl_account_id')} className={cls} disabled={!glForm.owner_entity_id}>
                    <option value="">— none / no dep schedule —</option>
                    {assetAccounts.map(a => <option key={a.id} value={a.id}>{a.account_code} — {a.account_name}</option>)}
                  </select>
                </div>
                {form.disposal_type === 'SALE' && (
                  <div>
                    <label className="block text-xs text-slate-400 mb-1">Proceeds / Bank Account (Dr)</label>
                    <select value={glForm.proceeds_gl_account_id} onChange={setGl('proceeds_gl_account_id')} className={cls} disabled={!glForm.owner_entity_id}>
                      <option value="">— none —</option>
                      {assetAccounts.map(a => <option key={a.id} value={a.id}>{a.account_code} — {a.account_name}</option>)}
                    </select>
                  </div>
                )}
                <div className="grid grid-cols-2 gap-2">
                  <div>
                    <label className="block text-xs text-slate-400 mb-1">Gain Account (Cr)</label>
                    <select value={glForm.gain_gl_account_id} onChange={setGl('gain_gl_account_id')} className={cls} disabled={!glForm.owner_entity_id}>
                      <option value="">— none —</option>
                      {incomeAccounts.map(a => <option key={a.id} value={a.id}>{a.account_code} — {a.account_name}</option>)}
                    </select>
                  </div>
                  <div>
                    <label className="block text-xs text-slate-400 mb-1">Loss Account (Dr)</label>
                    <select value={glForm.loss_gl_account_id} onChange={setGl('loss_gl_account_id')} className={cls} disabled={!glForm.owner_entity_id}>
                      <option value="">— none —</option>
                      {expenseAccounts.map(a => <option key={a.id} value={a.id}>{a.account_code} — {a.account_name}</option>)}
                    </select>
                  </div>
                </div>
              </div>
            )}
          </div>
        )}

        {submitErr && <p className="text-red-400 text-xs mb-3">{submitErr}</p>}

        <div className="flex gap-3">
          <button onClick={() => { setSubmitErr(''); mutate() }} disabled={isPending}
            className="flex-1 py-2 bg-red-700 hover:bg-red-600 disabled:opacity-50 text-white text-sm rounded-lg transition-colors">
            {isPending ? 'Processing…' : 'Confirm Disposal'}
          </button>
          <button onClick={onClose} className="px-4 py-2 text-slate-400 hover:text-white text-sm transition-colors">Cancel</button>
        </div>
      </div>
    </div>
  )
}

// ── Item Detail Panel ─────────────────────────────────────────────────────────

function ItemDetailPanel({
  item,
  onClose,
}: {
  item: Item
  onClose: () => void
}) {
  const [movementModal, setMovementModal] = useState(false)
  const [addBarcodeModal, setAddBarcodeModal] = useState(false)
  const [editModal, setEditModal] = useState(false)
  const [showDeleteItem, setShowDeleteItem] = useState(false)
  const [showDisposeModal, setShowDisposeModal] = useState(false)
  const [detailTab, setDetailTab] = useState<'info' | 'movements' | 'barcodes' | 'photos'>('info')
  const qc = useQueryClient()
  const { t } = useTranslation()

  const { data: detail } = useQuery({
    queryKey: ['ims-item', item.id],
    queryFn: () => imsApi.getItem(item.id),
  })

  const { data: movData } = useQuery({
    queryKey: ['ims-movements', item.id],
    queryFn: () => imsApi.getMovements({ item_id: item.id, limit: 50 }),
    enabled: detailTab === 'movements',
  })

  const { data: locData } = useQuery({
    queryKey: ['ims-locations'],
    queryFn: () => imsApi.getLocations(),
  })

  const d = detail ?? item as ItemDetail

  return (
    <>
      {showDisposeModal && <DisposeAssetModal item={item} onClose={() => setShowDisposeModal(false)} />}
      <div className="flex flex-col h-full">
        {/* Disposed banner */}
        {!item.is_active && item.disposal_type && (
          <div className="mx-4 mt-3 px-4 py-2.5 bg-slate-700/60 border border-slate-600 rounded-lg text-sm text-slate-300 flex items-center gap-2">
            <span className="text-slate-400 font-medium">DISPOSED</span>
            <span className="text-slate-500">·</span>
            <span>{item.disposal_type}</span>
            {item.disposed_at && <><span className="text-slate-500">·</span><span>{fmtDate(item.disposed_at)}</span></>}
            {item.sale_price_ttd && <><span className="text-slate-500">·</span><span className="text-green-400">{fmtMoney(parseFloat(item.sale_price_ttd))}</span></>}
            {item.buyer_name && <><span className="text-slate-500">·</span><span>{item.buyer_name}</span></>}
            {item.disposal_gl_entry_id && <span className="ml-auto text-xs text-green-400">GL posted</span>}
          </div>
        )}
        {/* Header */}
        <div className="px-5 py-4 border-b border-slate-700 flex items-start justify-between gap-3">
          <div className="min-w-0">
            <h2 className="text-white font-semibold truncate">{d.name}</h2>
            <p className="text-slate-400 text-sm mt-0.5">
              {d.sku ? `SKU: ${d.sku}` : t('inv.noSku')} · {d.location_code} {d.location_name}
            </p>
          </div>
          <div className="flex items-center gap-2 shrink-0">
            <button
              onClick={() => setEditModal(true)}
              className="px-3 py-1.5 rounded text-xs bg-slate-600 hover:bg-slate-500 text-white transition-colors"
            >
              {t('common.edit')}
            </button>
            {item.is_asset && !item.is_vehicle && item.is_active && (
              <button
                onClick={() => setShowDisposeModal(true)}
                className="px-3 py-1.5 rounded text-xs bg-slate-700 hover:bg-red-800 text-orange-400 hover:text-white transition-colors"
                title="Dispose this asset"
              >Dispose</button>
            )}
            <button
              onClick={() => setShowDeleteItem(true)}
              className="px-3 py-1.5 rounded text-xs bg-slate-700 hover:bg-red-700 text-slate-400 hover:text-white transition-colors"
              title="Delete item"
            >{t('common.delete')}</button>
            <button
              onClick={() => setMovementModal(true)}
              className="px-3 py-1.5 rounded text-xs bg-orange-600 hover:bg-orange-500 text-white transition-colors"
            >
              {t('inv.addMovement')}
            </button>
            <button onClick={onClose} className="text-slate-400 hover:text-white text-xl leading-none">&times;</button>
          </div>
        </div>

        {/* Tabs */}
        <div className="flex border-b border-slate-700 px-5 overflow-x-auto">
          {(['info', 'movements', 'barcodes', 'photos'] as const).map(dtab => {
            const tabLabels = {
              info:      t('inv.detailTabInfo'),
              movements: t('inv.detailTabMovements'),
              barcodes:  t('inv.detailTabBarcodes'),
              photos:    t('inv.detailTabPhotos'),
            }
            return (
              <button
                key={dtab}
                onClick={() => setDetailTab(dtab)}
                className={`py-2 px-3 text-sm capitalize font-medium border-b-2 -mb-px transition-colors whitespace-nowrap ${
                  detailTab === dtab
                    ? 'border-orange-500 text-orange-400'
                    : 'border-transparent text-slate-400 hover:text-white'
                }`}
              >{tabLabels[dtab]}</button>
            )
          })}
        </div>

        {/* Content */}
        <div className="flex-1 overflow-y-auto p-5">
          {detailTab === 'info' && (
            <div className="space-y-5">
              {/* Stock */}
              <div className="grid grid-cols-3 gap-3">
                <div className="bg-slate-700/50 rounded-lg p-3 text-center">
                  <p className="text-2xl font-bold text-white">{d.quantity_on_hand}</p>
                  <p className="text-xs text-slate-400 mt-1">{t('inv.onHand')}</p>
                </div>
                <div className="bg-slate-700/50 rounded-lg p-3 text-center">
                  <p className="text-2xl font-bold text-white">{d.quantity_reserved}</p>
                  <p className="text-xs text-slate-400 mt-1">{t('inv.reserved')}</p>
                </div>
                <div className="bg-slate-700/50 rounded-lg p-3 text-center">
                  <p className="text-2xl font-bold text-white">{d.reorder_point ?? '—'}</p>
                  <p className="text-xs text-slate-400 mt-1">{t('inv.reorderAt')}</p>
                </div>
              </div>

              {/* Fields */}
              <div className="space-y-2">
                {([
                  ['unitOfMeasure', t('inv.unitOfMeasure'), d.unit_of_measure],
                  ['unitValue',     t('inv.unitValue'),     fmtMoney(d.unit_value)],
                  ['totalValue',    t('inv.totalValue'),     fmtMoney(d.unit_value != null ? d.unit_value * d.quantity_on_hand : null)],
                  ['condition',     t('inv.conditionLbl'),   null],
                  ['category',      t('inv.categoryLbl'),    d.category_name ?? '—'],
                  ['manufacturer',  t('inv.manufacturerLbl'), d.manufacturer ?? '—'],
                  ['modelNumber',   t('inv.modelNumberLbl'), d.model_number ?? '—'],
                  ['serialNumber',  t('inv.serialNumberLbl'), d.serial_number ?? '—'],
                  ['asset',         t('inv.assetLbl'),       d.is_asset ? t('common.yes') : t('common.no')],
                  ['lastModified',  t('inv.lastModified'),   fmtDate(d.last_modified_at)],
                ] as [string, string, string | null][]).map(([key, label, value]) => (
                  <div key={key} className="flex justify-between text-sm">
                    <span className="text-slate-400">{label}</span>
                    {key === 'condition'
                      ? <span className={`px-2 py-0.5 rounded-full text-xs font-medium ${CONDITION_STYLES[d.condition]}`}>{d.condition}</span>
                      : <span className="text-white">{value as string}</span>
                    }
                  </div>
                ))}
              </div>

              {/* Description */}
              {d.description && (
                <div>
                  <p className="text-slate-400 text-xs mb-1">Description</p>
                  <p className="text-slate-300 text-sm">{d.description}</p>
                </div>
              )}

              {/* Tags */}
              {d.tags.length > 0 && (
                <div>
                  <p className="text-slate-400 text-xs mb-2">Tags</p>
                  <div className="flex flex-wrap gap-1.5">
                    {d.tags.map(tag => (
                      <span
                        key={tag.id}
                        className="px-2 py-0.5 rounded-full text-xs font-medium text-white"
                        style={{ backgroundColor: tag.color + '55', border: `1px solid ${tag.color}` }}
                      >{tag.name}</span>
                    ))}
                  </div>
                </div>
              )}

            </div>
          )}

          {detailTab === 'barcodes' && (
            <BarcodesTab item={d as ItemDetail} onAdd={() => setAddBarcodeModal(true)} />
          )}

          {detailTab === 'photos' && (
            <PhotosTab itemId={item.id} />
          )}

          {detailTab === 'movements' && (
            <div className="space-y-2">
              {!movData && <p className="text-slate-400 text-sm">{t('common.loading')}</p>}
              {movData?.movements.length === 0 && (
                <p className="text-slate-500 text-sm text-center py-8">{t('inv.noMovements')}</p>
              )}
              {movData?.movements.map(m => (
                <div key={m.id} className="bg-slate-700/50 rounded-lg p-3 space-y-1">
                  <div className="flex items-center justify-between">
                    <span className={`px-2 py-0.5 rounded text-xs font-medium ${MOVEMENT_STYLES[m.movement_type]}`}>
                      {m.movement_type}
                    </span>
                    <span className="text-slate-400 text-xs">{fmtDateTime(m.created_at)}</span>
                  </div>
                  <div className="flex items-center gap-2 text-sm">
                    <span className={m.movement_type === 'CONSUME' || m.movement_type === 'DISPOSAL' || m.movement_type === 'SALE' ? 'text-red-400' : 'text-green-400'}>
                      {['CONSUME','DISPOSAL','SALE'].includes(m.movement_type) ? '−' : '+'}{m.quantity}
                    </span>
                    <span className="text-slate-400">{item.unit_of_measure}</span>
                    {m.from_location_name && <span className="text-slate-500 text-xs">{t('inv.fromLbl')} {m.from_location_name}</span>}
                    {m.to_location_name && <span className="text-slate-500 text-xs">→ {m.to_location_name}</span>}
                  </div>
                  {m.sale_price && (
                    <p className="text-slate-400 text-xs">
                      {t('inv.saleLbl')} {fmtMoney(m.sale_price)}{t('inv.perUnitVat')} {fmtMoney(m.vat_amount)}
                      {m.customer_name ? ` · ${m.customer_name}` : ''}
                    </p>
                  )}
                  {m.notes && <p className="text-slate-400 text-xs">{m.notes}</p>}
                </div>
              ))}
            </div>
          )}
        </div>
      </div>

      {movementModal && (
        <RecordMovementModal
          item={item}
          locations={locData ?? []}
          onClose={() => setMovementModal(false)}
        />
      )}

      {addBarcodeModal && (
        <AddBarcodeModal itemId={item.id} onClose={() => setAddBarcodeModal(false)} />
      )}

      {editModal && (
        <EditItemModal
          item={item}
          locations={locData ?? []}
          onClose={() => setEditModal(false)}
        />
      )}
      {showDeleteItem && (
        <ConfirmDeleteModal
          label={item.name}
          onConfirm={() => imsApi.deleteItem(item.id).then(() => {
            void qc.invalidateQueries({ queryKey: ['ims-items'] })
            onClose()
          })}
          onClose={() => setShowDeleteItem(false)}
        />
      )}
    </>
  )
}

// ── Barcodes Tab ──────────────────────────────────────────────────────────────

function BarcodesTab({ item, onAdd }: { item: ItemDetail; onAdd: () => void }) {
  const qc = useQueryClient()
  const { t } = useTranslation()

  const { mutate: deleteBarcode } = useMutation({
    mutationFn: (barcodeId: string) => imsApi.deleteBarcode(item.id, barcodeId),
    onSuccess: () => qc.invalidateQueries({ queryKey: ['ims-item', item.id] }),
  })

  const barcodes = item.barcodes ?? []

  return (
    <div className="space-y-3">
      <div className="flex items-center justify-between">
        <p className="text-slate-400 text-xs">{t('inv.barcodeCount', { count: barcodes.length })}</p>
        <button
          onClick={onAdd}
          className="px-2.5 py-1 text-xs bg-orange-600 hover:bg-orange-500 text-white rounded transition-colors"
        >{t('inv.addBarcode')}</button>
      </div>

      {barcodes.length === 0 && (
        <p className="text-slate-500 text-sm text-center py-8">{t('inv.noBarcodes')}</p>
      )}

      {barcodes.map(b => (
        <div key={b.id} className="flex items-center justify-between bg-slate-700/50 rounded-lg px-3 py-2.5">
          <div>
            <p className="text-white font-mono text-sm">{b.barcode_value}</p>
            <p className="text-slate-400 text-xs mt-0.5">
              {b.barcode_type}{b.is_primary ? ` · ${t('inv.primary')}` : ''}
            </p>
          </div>
          <button
            onClick={() => deleteBarcode(b.id)}
            className="text-slate-500 hover:text-red-400 transition-colors text-lg leading-none px-1"
            title={t('inv.removeBarcode')}
          >&times;</button>
        </div>
      ))}
    </div>
  )
}

// ── Photos Tab ────────────────────────────────────────────────────────────────

function PhotosTab({ itemId }: { itemId: string }) {
  const qc = useQueryClient()
  const { t } = useTranslation()
  const fileRef = useCallback((node: HTMLInputElement | null) => { if (node) node.value = '' }, [])
  const [uploading, setUploading] = useState(false)
  const [uploadError, setUploadError] = useState<string | null>(null)
  const [lightboxIndex, setLightboxIndex] = useState<number | null>(null)

  const { data: photos = [], isLoading } = useQuery({
    queryKey: ['ims-photos', itemId],
    queryFn: () => imsApi.getPhotos(itemId),
  })

  const { mutate: deletePhoto } = useMutation({
    mutationFn: (photoId: string) => imsApi.deletePhoto(itemId, photoId),
    onSuccess: () => qc.invalidateQueries({ queryKey: ['ims-photos', itemId] }),
  })

  async function handleFileChange(e: React.ChangeEvent<HTMLInputElement>) {
    const files = Array.from(e.target.files ?? [])
    if (files.length === 0) return
    setUploading(true)
    setUploadError(null)
    let wasEmpty = photos.length === 0
    try {
      for (const file of files) {
        try {
          await imsApi.uploadPhoto(itemId, file, wasEmpty)
          wasEmpty = false
        } catch (err) {
          setUploadError(err instanceof Error ? err.message : 'Upload failed.')
          return
        }
      }
    } finally {
      qc.invalidateQueries({ queryKey: ['ims-photos', itemId] })
      setUploading(false)
      e.target.value = ''
    }
  }

  return (
    <div className="space-y-3">
      <div className="flex items-center justify-between">
        <p className="text-slate-400 text-xs">{t('inv.photoCount', { count: photos.length })}</p>
        <label className={`px-2.5 py-1 text-xs rounded transition-colors cursor-pointer ${uploading ? 'bg-slate-600 text-slate-400' : 'bg-orange-600 hover:bg-orange-500 text-white'}`}>
          {uploading ? t('inv.uploading') : t('inv.addPhoto')}
          <input ref={fileRef} type="file" accept="image/jpeg,image/png,image/webp" multiple className="hidden" onChange={handleFileChange} disabled={uploading} />
        </label>
      </div>

      {uploadError && <p className="text-red-400 text-xs">{uploadError}</p>}

      {isLoading && <p className="text-slate-400 text-sm text-center py-8">{t('common.loading')}</p>}
      {!isLoading && photos.length === 0 && (
        <p className="text-slate-500 text-sm text-center py-8">{t('inv.noPhotos')}</p>
      )}

      <div className="grid grid-cols-2 gap-2">
        {photos.map((p, i) => (
          <div
            key={p.id}
            className="relative group rounded-lg overflow-hidden bg-slate-700 aspect-square cursor-pointer"
            onClick={() => setLightboxIndex(i)}
          >
            <AuthedImg
              path={imsApi.photoDownloadUrl(itemId, p.id)}
              alt={t('inv.itemPhoto')}
              className="w-full h-full object-cover"
            />
            {p.is_primary && (
              <span className="absolute top-1 left-1 bg-orange-600 text-white text-xs px-1.5 py-0.5 rounded">{t('inv.primaryLabel')}</span>
            )}
            <button
              onClick={(e) => { e.stopPropagation(); deletePhoto(p.id) }}
              className="absolute top-1 right-1 bg-black/60 text-white rounded-full w-6 h-6 flex items-center justify-center opacity-0 group-hover:opacity-100 transition-opacity hover:bg-red-600"
              title={t('inv.deletePhoto')}
            >&times;</button>
          </div>
        ))}
      </div>

      {lightboxIndex !== null && (
        <PhotoLightbox
          paths={photos.map(p => imsApi.photoDownloadUrl(itemId, p.id))}
          index={lightboxIndex}
          onClose={() => setLightboxIndex(null)}
          onIndexChange={setLightboxIndex}
        />
      )}
    </div>
  )
}

// ── Items Tab ─────────────────────────────────────────────────────────────────

function ItemsTab() {
  const { t } = useTranslation()
  const [search, setSearch] = useState('')
  const [locationId, setLocationId] = useState('')
  const [categoryId, setCategoryId] = useState('')
  const [isAsset, setIsAsset] = useState<'all' | 'true' | 'false'>('all')
  const [showInactive, setShowInactive] = useState(false)
  const [page, setPage] = useState(1)
  const [selected, setSelected] = useState<Item | null>(null)
  const [showAdd, setShowAdd] = useState(false)

  const { data: locData } = useQuery({ queryKey: ['ims-locations'], queryFn: imsApi.getLocations })
  const { data: catData } = useQuery({ queryKey: ['ims-categories'], queryFn: imsApi.getCategories })

  const { data, isLoading } = useQuery({
    queryKey: ['ims-items', search, locationId, categoryId, isAsset, showInactive, page],
    queryFn: () => imsApi.getItems({
      search: search || undefined,
      location_id: locationId || undefined,
      category_id: categoryId || undefined,
      is_asset: isAsset === 'all' ? undefined : isAsset === 'true',
      is_active: showInactive ? 'all' : true,
      page,
      limit: 25,
    }),
  })

  const resetFilters = useCallback(() => {
    setSearch(''); setLocationId(''); setCategoryId(''); setIsAsset('all'); setShowInactive(false); setPage(1)
  }, [])

  const items = (data?.items ?? []).filter(item => !item.is_vehicle)
  const pagination = data?.pagination

  return (
    <div className="flex h-full gap-0">
      {/* List panel */}
      <div className={`flex flex-col min-w-0 ${selected ? 'hidden lg:flex lg:w-96 lg:shrink-0' : 'flex-1'}`}>
        {/* Filters */}
        <div className="px-4 py-3 border-b border-slate-700 space-y-2">
          <div className="flex gap-2">
            <input
              type="text"
              placeholder={t('inv.searchNameSku')}
              value={search}
              onChange={e => { setSearch(e.target.value); setPage(1) }}
              className="flex-1 bg-slate-700 border border-slate-600 rounded px-3 py-2 text-white text-sm placeholder:text-slate-500"
            />
            <button
              onClick={() => setShowAdd(true)}
              className="px-3 py-1.5 bg-orange-600 hover:bg-orange-500 text-white text-xs rounded-lg transition-colors whitespace-nowrap"
            >{t('inv.addItemBtn')}</button>
          </div>
          <div className="flex flex-wrap gap-2">
            <select
              value={locationId}
              onChange={e => { setLocationId(e.target.value); setPage(1) }}
              className="flex-1 min-w-[140px] bg-slate-700 border border-slate-600 rounded px-2 py-1.5 text-white text-xs"
            >
              <option value="">{t('inv.allLocations')}</option>
              {(locData ?? []).map(l => <option key={l.id} value={l.id}>[{l.code}] {l.name}</option>)}
            </select>
            <select
              value={categoryId}
              onChange={e => { setCategoryId(e.target.value); setPage(1) }}
              className="flex-1 min-w-[140px] bg-slate-700 border border-slate-600 rounded px-2 py-1.5 text-white text-xs"
            >
              <option value="">{t('inv.allCategories')}</option>
              {(catData ?? []).map(c => <option key={c.id} value={c.id}>{c.name}</option>)}
            </select>
            <select
              value={isAsset}
              onChange={e => { setIsAsset(e.target.value as 'all' | 'true' | 'false'); setPage(1) }}
              className="bg-slate-700 border border-slate-600 rounded px-2 py-1.5 text-white text-xs"
            >
              <option value="all">{t('common.all')}</option>
              <option value="true">{t('inv.assets')}</option>
              <option value="false">{t('inv.stock')}</option>
            </select>
            <label className="flex items-center gap-1.5 text-xs text-slate-400 cursor-pointer select-none whitespace-nowrap">
              <input type="checkbox" checked={showInactive} onChange={e => { setShowInactive(e.target.checked); setPage(1) }}
                className="accent-orange-500" />
              Show disposed
            </label>
          </div>
          {(search || locationId || categoryId || isAsset !== 'all') && (
            <button onClick={resetFilters} className="text-xs text-slate-400 hover:text-white transition-colors">
              {t('inv.clearFilters')}
            </button>
          )}
        </div>

        {/* List */}
        <div className="flex-1 overflow-y-auto">
          {isLoading && (
            <div className="flex items-center justify-center h-32 text-slate-400 text-sm">{t('common.loading')}</div>
          )}
          {!isLoading && items.length === 0 && (
            <div className="flex items-center justify-center h-32 text-slate-500 text-sm">{t('inv.noItemsFound')}</div>
          )}
          {items.map(item => {
            const lowStock = item.reorder_point != null && item.quantity_on_hand <= item.reorder_point
            return (
              <button
                key={item.id}
                onClick={() => setSelected(item)}
                className={`w-full text-left px-4 py-3 border-b border-slate-700/50 hover:bg-slate-700/40 transition-colors ${selected?.id === item.id ? 'bg-slate-700/60' : ''} ${!item.is_active ? 'opacity-60' : ''}`}
              >
                <div className="flex items-start justify-between gap-2">
                  <div className="min-w-0">
                    <div className="flex items-center gap-1.5">
                      <p className="text-white text-sm font-medium truncate">{item.name}</p>
                      {!item.is_active && <span className="px-1.5 py-0.5 text-[10px] bg-slate-600 text-slate-300 rounded shrink-0">DISPOSED</span>}
                    </div>
                    <p className="text-slate-400 text-xs mt-0.5 truncate">
                      {item.sku ? `${item.sku} · ` : ''}{item.location_code} · {item.category_name ?? t('inv.uncategorised')}
                    </p>
                  </div>
                  <div className="shrink-0 text-right">
                    <p className={`text-sm font-medium ${lowStock ? 'text-red-400' : 'text-white'}`}>
                      {item.quantity_on_hand}
                      <span className="text-slate-500 text-xs ml-1">{item.unit_of_measure}</span>
                    </p>
                    <span className={`text-xs px-1.5 py-0.5 rounded-full ${CONDITION_STYLES[item.condition]}`}>
                      {item.condition}
                    </span>
                  </div>
                </div>
                {item.tags.length > 0 && (
                  <div className="flex gap-1 mt-1.5 flex-wrap">
                    {item.tags.map(tag => (
                      <span
                        key={tag.id}
                        className="px-1.5 py-0.5 rounded text-xs text-white"
                        style={{ backgroundColor: tag.color + '55' }}
                      >{tag.name}</span>
                    ))}
                  </div>
                )}
              </button>
            )
          })}
        </div>

        {/* Pagination */}
        {pagination && pagination.pages > 1 && (
          <div className="flex items-center justify-between px-4 py-2 border-t border-slate-700 text-xs text-slate-400">
            <span>{t('inv.itemsPagination', { total: pagination.total, page: pagination.page, pages: pagination.pages })}</span>
            <div className="flex gap-1">
              <button
                onClick={() => setPage(p => Math.max(1, p - 1))}
                disabled={page === 1}
                className="px-2 py-1 rounded bg-slate-700 disabled:opacity-40"
              >‹</button>
              <button
                onClick={() => setPage(p => Math.min(pagination.pages, p + 1))}
                disabled={page === pagination.pages}
                className="px-2 py-1 rounded bg-slate-700 disabled:opacity-40"
              >›</button>
            </div>
          </div>
        )}
      </div>

      {/* Detail panel */}
      {selected && (
        <div className="flex-1 border-l border-slate-700 bg-slate-800/50 overflow-hidden flex flex-col">
          <ItemDetailPanel item={selected} onClose={() => setSelected(null)} />
        </div>
      )}

      {showAdd && (
        <AddItemModal
          locations={locData ?? []}
          categories={catData ?? []}
          onClose={() => setShowAdd(false)}
        />
      )}
    </div>
  )
}

// ── Vehicles Tab ──────────────────────────────────────────────────────────────

function VehiclesTab({ focusVehicleId, focusTab }: { focusVehicleId?: string | null; focusTab?: VmsTab } = {}) {
  const { t } = useTranslation()
  const [ownerFilter, setOwnerFilter] = useState('ALL')
  const [showDisposed, setShowDisposed] = useState(false)
  const [page, setPage] = useState(1)
  const [showAdd, setShowAdd] = useState(false)
  const [editVehicle, setEditVehicle] = useState<Vehicle | null>(null)
  const [deletingVehicle, setDeletingVehicle] = useState<Vehicle | null>(null)
  const [manageVehicle, setManageVehicle] = useState<Vehicle | null>(null)
  const [manageVehicleTab, setManageVehicleTab] = useState<VmsTab | undefined>(undefined)
  const [showFleetMap, setShowFleetMap] = useState(false)
  const [showTrackers, setShowTrackers] = useState(false)
  const [syncing, setSyncing] = useState(false)
  const [syncResult, setSyncResult] = useState<{ total_events_created: number; failed: number } | null>(null)
  const qc = useQueryClient()

  const syncToCalendar = async () => {
    setSyncing(true); setSyncResult(null)
    try {
      const client = tenantApi('00000000-0000-0000-0001-000000000001')
      const result = await client.post<{ total_events_created: number; vehicle_events: number; inspection_events: number; insurance_events: number; failed: number }>(
        '/admin/calendar/backfill', {}
      )
      setSyncResult({ total_events_created: result.total_events_created, failed: result.failed })
      qc.invalidateQueries({ queryKey: ['ims-vehicles'] })
    } catch (e) {
      setSyncResult({ total_events_created: 0, failed: 1 })
    } finally {
      setSyncing(false)
    }
  }

  const { data: locData } = useQuery({ queryKey: ['ims-locations'], queryFn: imsApi.getLocations })

  const { data, isLoading } = useQuery({
    queryKey: ['ims-vehicles', ownerFilter, showDisposed, page],
    queryFn: () => imsApi.getVehicles({
      owner_entity: ownerFilter === 'ALL' ? undefined : ownerFilter,
      include_disposed: showDisposed ? 'true' : undefined,
      page,
      limit: 25,
    }),
  })

  const vehicles = data?.vehicles ?? []
  const pagination = data?.pagination

  // Deep-link from a notification (e.g. a GPS alert) straight to this vehicle's
  // manage modal, on the requested subtab. Fires once only — focusVehicleId
  // comes from the URL and never clears on its own, so without the
  // already-opened guard this re-fired every time manageVehicle went back to
  // null (i.e. right after the user closed the modal), reopening it instantly
  // and making the close (×) button appear broken.
  const autoOpenedRef = useRef(false)
  useEffect(() => {
    if (!focusVehicleId || autoOpenedRef.current) return
    const match = vehicles.find(v => v.id === focusVehicleId)
    if (match) {
      autoOpenedRef.current = true
      setManageVehicle(match)
      setManageVehicleTab(focusTab)
    }
  }, [focusVehicleId, focusTab, vehicles])

  const nowMs = Date.now()
  const SOON_MS  = 30 * 24 * 60 * 60 * 1000 // 30 days

  const isExpired      = (d: string | null) => !!d && new Date(d + 'T00:00:00').getTime() < nowMs
  const isExpiringSoon = (d: string | null) => !!d && !isExpired(d) && (new Date(d + 'T00:00:00').getTime() - nowMs) < SOON_MS
  const isServiceDue   = (v: Vehicle) => {
    if (!v.next_service_date) return false
    return new Date(v.next_service_date + 'T00:00:00').getTime() <= nowMs + SOON_MS
  }

  // Collect all unique owner_entity values for filter buttons
  const ownerOptions = Array.from(new Set(vehicles.map(v => v.owner_entity).filter(Boolean))) as string[]

  // Alerts across all vehicles (unfiltered) — check entire list
  const alertReg       = vehicles.filter(v => isExpired(v.registration_expiry) || isExpiringSoon(v.registration_expiry))
  const alertService   = vehicles.filter(v => isServiceDue(v))

  return (
    <div className="flex flex-col h-full">
      {/* Alert banners */}
      {alertReg.length > 0 && (
        <div className="mx-4 mt-2 px-4 py-2.5 bg-orange-900/40 border border-orange-700 rounded-lg text-sm text-orange-300 flex items-start gap-2">
          <span className="text-base">📋</span>
          <div>
            <span className="font-semibold">{t('inv.registrationAlert')} </span>
            {alertReg.map(v => `${v.registration_number} (${isExpired(v.registration_expiry) ? t('inv.expired') : fmtDateOnly(v.registration_expiry)})`).join(' · ')}
          </div>
        </div>
      )}
      {alertService.length > 0 && (
        <div className="mx-4 mt-2 px-4 py-2.5 bg-yellow-900/40 border border-yellow-700 rounded-lg text-sm text-yellow-300 flex items-start gap-2">
          <span className="text-base">🔧</span>
          <div>
            <span className="font-semibold">{t('inv.serviceDueAlert')} </span>
            {alertService.map(v => `${v.registration_number} (${t('inv.due')} ${v.next_service_date ? fmtDateOnly(v.next_service_date) : t('inv.overdue')})`).join(' · ')}
          </div>
        </div>
      )}

      {/* Filter bar */}
      <div className="px-4 py-3 border-b border-slate-700 flex gap-2 items-center flex-wrap mt-2">
        <button onClick={() => { setOwnerFilter('ALL'); setPage(1) }}
          className={`px-3 py-1.5 rounded text-xs font-medium transition-colors ${ownerFilter === 'ALL' ? 'bg-orange-700 text-white' : 'bg-slate-700 text-slate-300 hover:text-white'}`}>
          {t('inv.allVehicles')}
        </button>
        {ownerOptions.map(o => (
          <button key={o} onClick={() => { setOwnerFilter(o); setPage(1) }}
            className={`px-3 py-1.5 rounded text-xs font-medium transition-colors ${ownerFilter === o ? 'bg-orange-700 text-white' : 'bg-slate-700 text-slate-300 hover:text-white'}`}>
            {o}
          </button>
        ))}
        <div className="ml-auto flex items-center gap-2">
          <label className="flex items-center gap-1.5 text-xs text-slate-400 cursor-pointer select-none">
            <input type="checkbox" checked={showDisposed} onChange={e => { setShowDisposed(e.target.checked); setPage(1) }}
              className="accent-orange-500" />
            Show disposed
          </label>
          {syncResult && (
            <span className={`text-xs ${syncResult.failed > 0 ? 'text-red-400' : 'text-green-400'}`}>
              {syncResult.failed > 0
                ? `⚠ ${syncResult.failed} failed`
                : `✓ ${syncResult.total_events_created} event${syncResult.total_events_created !== 1 ? 's' : ''} synced`}
            </span>
          )}
          <button
            onClick={syncToCalendar}
            disabled={syncing}
            className="px-3 py-1.5 bg-slate-700 hover:bg-green-800 disabled:opacity-50 text-slate-300 hover:text-white text-xs rounded-lg transition-colors"
            title={t('inv.syncCalendarTooltip')}
          >{syncing ? '⏳' : '📅'} {t('inv.syncCalendarBtn')}</button>
          <button
            onClick={() => setShowFleetMap(true)}
            className="px-3 py-1.5 bg-slate-700 hover:bg-orange-800 text-slate-300 hover:text-white text-xs rounded-lg transition-colors"
          >🗺 Fleet Map</button>
          <button
            onClick={() => setShowTrackers(true)}
            className="px-3 py-1.5 bg-slate-700 hover:bg-orange-800 text-slate-300 hover:text-white text-xs rounded-lg transition-colors"
          >📡 GPS Trackers</button>
          <button
            onClick={() => setShowAdd(true)}
            className="px-3 py-1.5 bg-orange-600 hover:bg-orange-500 text-white text-xs rounded-lg transition-colors"
          >{t('inv.addVehicleFilterBtn')}</button>
        </div>
      </div>

      {/* Table */}
      <div className="flex-1 overflow-auto">
        {isLoading && (
          <div className="flex items-center justify-center h-32 text-slate-400 text-sm">{t('common.loading')}</div>
        )}
        {!isLoading && vehicles.length === 0 && (
          <div className="flex items-center justify-center h-32 text-slate-500 text-sm">{t('inv.noVehiclesFound')}</div>
        )}
        {vehicles.length > 0 && (
          <div className="overflow-x-auto">
          <table className="w-full text-sm">
            <thead className="text-slate-400 text-xs uppercase tracking-wide border-b border-slate-700 sticky top-0 bg-slate-800">
              <tr>
                {([
                  ['registration', t('inv.colRegistration')],
                  ['makeModel',    t('inv.colMakeModel')],
                  ['year',         t('inv.colYear')],
                  ['owner',        t('inv.colOwner')],
                  ['location',     t('inv.colLocation')],
                  ['value',        t('inv.colValue')],
                  ['condition',    t('inv.colCondition')],
                  ['regExpiry',    t('inv.colRegExpiry')],
                  ['nextService',  t('inv.colNextService')],
                  ['actions',      ''],
                ] as [string, string][]).map(([key, label]) => (
                  <th key={key} className="px-4 py-2.5 text-left font-medium">{label}</th>
                ))}
              </tr>
            </thead>
            <tbody>
              {vehicles.map(v => (
                <tr key={v.id} className={`border-b border-slate-700/50 hover:bg-slate-700/30 transition-colors ${v.status === 'DISPOSED' ? 'opacity-60' : ''}`}>
                  <td className="px-4 py-2.5 font-mono font-medium">
                    <span className={v.status === 'DISPOSED' ? 'text-slate-400' : 'text-white'}>{v.registration_number}</span>
                    {v.status === 'DISPOSED' && <span className="ml-1.5 px-1.5 py-0.5 text-[10px] bg-slate-600 text-slate-300 rounded">DISPOSED</span>}
                  </td>
                  <td className="px-4 py-2.5 text-white">{v.make} {v.model}</td>
                  <td className="px-4 py-2.5 text-slate-300">{v.year}</td>
                  <td className="px-4 py-2.5 text-slate-300 text-xs">{v.owner_entity ?? v.fleet_type}</td>
                  <td className="px-4 py-2.5 text-slate-400 text-xs">{v.location_name ?? '—'}</td>
                  <td className="px-4 py-2.5 text-slate-300">{fmtMoney(v.current_value)}</td>
                  <td className="px-4 py-2.5">
                    <span className={`px-2 py-0.5 rounded-full text-xs ${CONDITION_STYLES[v.item_condition]}`}>
                      {v.item_condition}
                    </span>
                  </td>
                  <td className={`px-4 py-2.5 text-xs ${isExpired(v.registration_expiry) ? 'text-red-400 font-bold' : isExpiringSoon(v.registration_expiry) ? 'text-orange-400 font-medium' : 'text-slate-300'}`}>
                    <div className="flex items-center gap-1">
                      {fmtDate(v.registration_expiry)}
                      {(isExpired(v.registration_expiry) || isExpiringSoon(v.registration_expiry)) && <span>⚠</span>}
                      {v.registration_expiry && (
                        <span title={v.cal_registration_event_id ? t('inv.calSynced') : t('inv.calNotSynced')}
                          className={v.cal_registration_event_id ? 'text-green-400' : 'text-slate-600'}>
                          {v.cal_registration_event_id ? '📅' : '○'}
                        </span>
                      )}
                    </div>
                  </td>
                  <td className={`px-4 py-2.5 text-xs ${isServiceDue(v) ? 'text-yellow-400 font-medium' : 'text-slate-300'}`}>
                    <div className="flex items-center gap-1">
                      {v.next_service_date ? fmtDateOnly(v.next_service_date) : v.last_service_date ? '—' : <span className="text-slate-500 italic">{t('inv.notSet')}</span>}
                      {isServiceDue(v) && <span>🔧</span>}
                      {v.next_service_date && (
                        <span title={v.cal_service_event_id ? t('inv.calSynced') : t('inv.calNotSynced')}
                          className={v.cal_service_event_id ? 'text-green-400' : 'text-slate-600'}>
                          {v.cal_service_event_id ? '📅' : '○'}
                        </span>
                      )}
                    </div>
                  </td>
                  <td className="px-4 py-2.5">
                    <div className="flex gap-1">
                      <button onClick={() => setManageVehicle(v)}
                        className="text-xs px-2 py-1 rounded bg-orange-700 hover:bg-orange-600 text-white transition-colors">
                        Manage ›
                      </button>
                      <button onClick={() => setEditVehicle(v)}
                        className="text-xs px-2 py-1 rounded bg-slate-700 hover:bg-slate-600 text-slate-300 hover:text-white transition-colors">
                        {t('common.edit')}
                      </button>
                      <button onClick={() => setDeletingVehicle(v)}
                        className="text-xs px-2 py-1 rounded bg-slate-700 hover:bg-red-700 text-slate-500 hover:text-white transition-colors"
                        title="Delete vehicle">
                        &#x1F5D1;
                      </button>
                    </div>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
          </div>
        )}
      </div>

      {pagination && pagination.pages > 1 && (
        <div className="flex items-center justify-between px-4 py-2 border-t border-slate-700 text-xs text-slate-400">
          <span>{t('inv.vehiclesPagination', { total: pagination.total, page: pagination.page, pages: pagination.pages })}</span>
          <div className="flex gap-1">
            <button onClick={() => setPage(p => Math.max(1, p - 1))} disabled={page === 1} className="px-2 py-1 rounded bg-slate-700 disabled:opacity-40">‹</button>
            <button onClick={() => setPage(p => Math.min(pagination.pages, p + 1))} disabled={page === pagination.pages} className="px-2 py-1 rounded bg-slate-700 disabled:opacity-40">›</button>
          </div>
        </div>
      )}

      {manageVehicle && (
        <VehicleManageModal
          vehicle={manageVehicle}
          initialTab={manageVehicleTab}
          onClose={() => { setManageVehicle(null); setManageVehicleTab(undefined) }}
        />
      )}
      {showFleetMap && <FleetMapModal onClose={() => setShowFleetMap(false)} />}
      {showTrackers && <TrackersModal onClose={() => setShowTrackers(false)} />}
      {showAdd && <AddVehicleModal locations={locData ?? []} onClose={() => { setShowAdd(false); qc.invalidateQueries({ queryKey: ['ims-vehicles'] }) }} />}
      {editVehicle && <EditVehicleModal vehicle={editVehicle} locations={locData ?? []} onClose={() => setEditVehicle(null)} />}
      {deletingVehicle && (
        <ConfirmDeleteModal
          label={`${deletingVehicle.make} ${deletingVehicle.model} (${deletingVehicle.registration_number})`}
          onConfirm={() => imsApi.deleteVehicle(deletingVehicle.id).then(() => {
            void qc.invalidateQueries({ queryKey: ['ims-vehicles'] })
          })}
          onClose={() => setDeletingVehicle(null)}
        />
      )}
    </div>
  )
}

// ── VMS: Service Log Tab ──────────────────────────────────────────────────────

function VehicleServiceLogTab({ vehicle }: { vehicle: Vehicle }) {
  const qc = useQueryClient()
  const { t } = useTranslation()
  const todayStr = new Date().toISOString().split('T')[0]
  const [showForm, setShowForm] = useState(false)
  const [serviceDate, setServiceDate] = useState(todayStr)
  const [mileage, setMileage] = useState(String(vehicle.current_mileage_km ?? ''))
  const [intervalDays, setIntervalDays] = useState(String(vehicle.service_interval_days ?? 90))
  const [serviceType, setServiceType] = useState('OTHER')
  const [description, setDescription] = useState('')
  const [costTtd, setCostTtd] = useState('')
  const [performedBy, setPerformedBy] = useState('')
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState('')

  const { data: logs, isLoading } = useQuery<VehicleServiceLog[]>({
    queryKey: ['ims-vehicle-service-log', vehicle.id],
    queryFn: () => imsApi.getVehicleServiceLog(vehicle.id),
  })

  const fmt2 = new Intl.NumberFormat('en-TT', { minimumFractionDigits: 2, maximumFractionDigits: 2 })

  const nextDate = (() => {
    const d = new Date(serviceDate + 'T00:00:00Z')
    d.setUTCDate(d.getUTCDate() + Number(intervalDays))
    return d.toISOString().split('T')[0]
  })()

  const resetForm = () => {
    setServiceDate(todayStr); setMileage(String(vehicle.current_mileage_km ?? ''))
    setIntervalDays(String(vehicle.service_interval_days ?? 90)); setServiceType('OTHER')
    setDescription(''); setCostTtd(''); setPerformedBy(''); setError('')
  }

  const submit = async () => {
    setSaving(true); setError('')
    try {
      await imsApi.logVehicleService(vehicle.id, {
        service_date: serviceDate,
        service_type: serviceType,
        service_interval_days: Number(intervalDays),
        mileage_km: mileage ? Number(mileage) : undefined,
        description: description || undefined,
        cost_ttd: costTtd ? Number(costTtd) : undefined,
        performed_by: performedBy || undefined,
      })
      qc.invalidateQueries({ queryKey: ['ims-vehicles'] })
      qc.invalidateQueries({ queryKey: ['ims-vehicle-service-log', vehicle.id] })
      setShowForm(false); resetForm()
    } catch (e) { setError((e as Error).message); setSaving(false) }
  }

  return (
    <div className="flex flex-col h-full overflow-y-auto p-4 space-y-4">
      {/* Log entry form */}
      <div>
        <div className="flex items-center justify-between mb-3">
          <h3 className="text-sm font-medium text-white">Service Log</h3>
          <button onClick={() => { setShowForm(v => !v); resetForm() }}
            className="px-3 py-1 text-xs bg-orange-600 hover:bg-orange-500 text-white rounded transition-colors">
            {showForm ? 'Cancel' : '+ Log Service'}
          </button>
        </div>

        {showForm && (
          <div className="bg-slate-700/40 border border-slate-700 rounded-lg p-4 space-y-3 mb-4">
            <div className="grid grid-cols-2 gap-3">
              <div>
                <label className="block text-xs text-slate-400 mb-1">{t('inv.serviceDate')} *</label>
                <input type="date" value={serviceDate} onChange={e => setServiceDate(e.target.value)} className={cls} />
              </div>
              <div>
                <label className="block text-xs text-slate-400 mb-1">{t('inv.serviceType')}</label>
                <select value={serviceType} onChange={e => setServiceType(e.target.value)} className={cls}>
                  {SERVICE_TYPE_OPTIONS.map(opt => <option key={opt} value={opt}>{opt.replace('_', ' ')}</option>)}
                </select>
              </div>
            </div>
            <div className="grid grid-cols-2 gap-3">
              <div>
                <label className="block text-xs text-slate-400 mb-1">{t('inv.serviceIntervalDays')}</label>
                <input type="number" min="1" max="3650" value={intervalDays} onChange={e => setIntervalDays(e.target.value)} className={cls} />
                <p className="text-xs text-slate-500 mt-1">{t('inv.nextServiceDue')} <span className="text-orange-400 font-medium">{fmtDate(nextDate)}</span></p>
              </div>
              <div>
                <label className="block text-xs text-slate-400 mb-1">{t('inv.currentMileageKm')}</label>
                <input type="number" min="0" value={mileage} onChange={e => setMileage(e.target.value)} className={cls} />
              </div>
            </div>
            <div className="grid grid-cols-2 gap-3">
              <div>
                <label className="block text-xs text-slate-400 mb-1">{t('inv.serviceCostTTD')}</label>
                <input type="number" min="0" step="0.01" value={costTtd} onChange={e => setCostTtd(e.target.value)} className={cls} placeholder="0.00" />
              </div>
              <div>
                <label className="block text-xs text-slate-400 mb-1">{t('inv.performedBy')}</label>
                <input value={performedBy} onChange={e => setPerformedBy(e.target.value)} className={cls} placeholder={t('inv.performedByPlaceholder')} />
              </div>
            </div>
            <div>
              <label className="block text-xs text-slate-400 mb-1">{t('inv.serviceDescription')}</label>
              <textarea value={description} onChange={e => setDescription(e.target.value)} rows={2}
                className="w-full bg-slate-700 border border-slate-600 rounded px-3 py-1.5 text-sm text-slate-100 focus:outline-none focus:ring-1 focus:ring-orange-500 resize-none" />
            </div>
            {error && <p className="text-red-400 text-xs">{error}</p>}
            <div className="flex gap-2">
              <button onClick={submit} disabled={saving}
                className="flex-1 py-2 bg-orange-600 hover:bg-orange-500 disabled:opacity-50 text-white text-sm rounded-lg">
                {saving ? t('common.saving') : t('inv.saveServiceLog')}
              </button>
            </div>
          </div>
        )}
      </div>

      {/* History table */}
      <div>
        {isLoading && <p className="text-slate-400 text-sm py-4">{t('common.loading')}</p>}
        {!isLoading && (!logs || logs.length === 0) && (
          <p className="text-slate-500 text-sm text-center py-8">{t('inv.noServiceHistory')}</p>
        )}
        {logs && logs.length > 0 && (
          <div className="overflow-x-auto rounded-lg border border-slate-700">
            <table className="w-full text-sm">
              <thead className="text-slate-400 text-xs uppercase tracking-wide border-b border-slate-700 bg-slate-900/50">
                <tr>
                  {(['date', 'type', 'mileage', 'cost', 'performedBy', 'description'] as const).map(key => (
                    <th key={key} className="px-4 py-2.5 text-left font-medium">{t(`inv.svcLog_${key}`)}</th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {logs.map(log => (
                  <tr key={log.id} className="border-b border-slate-700/50 hover:bg-slate-700/20">
                    <td className="px-4 py-2.5 text-white whitespace-nowrap">{fmtDate(log.service_date)}</td>
                    <td className="px-4 py-2.5">
                      <span className="px-2 py-0.5 rounded bg-slate-700 text-slate-300 text-xs">{log.service_type.replace('_', ' ')}</span>
                    </td>
                    <td className="px-4 py-2.5 text-slate-300 whitespace-nowrap">{log.mileage_km != null ? `${log.mileage_km.toLocaleString()} km` : '—'}</td>
                    <td className="px-4 py-2.5 text-slate-300 whitespace-nowrap">{log.cost_ttd ? `TTD ${fmt2.format(parseFloat(log.cost_ttd))}` : '—'}</td>
                    <td className="px-4 py-2.5 text-slate-300 text-xs">{log.performed_by ?? '—'}</td>
                    <td className="px-4 py-2.5 text-slate-400 text-xs max-w-xs truncate">{log.description ?? '—'}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
        {logs && logs.length > 0 && (
          <p className="text-xs text-slate-500 mt-2">{t('inv.serviceHistoryCount', { count: logs.length })}</p>
        )}
      </div>
    </div>
  )
}

// ── VMS: Manage Modal ─────────────────────────────────────────────────────────

const WO_STATUS_STYLES: Record<WorkOrderStatus, string> = {
  OPEN:           'bg-blue-900/50   text-blue-300   border border-blue-700',
  IN_PROGRESS:    'bg-yellow-900/50 text-yellow-300 border border-yellow-700',
  AWAITING_PARTS: 'bg-orange-900/50 text-orange-300 border border-orange-700',
  COMPLETE:       'bg-green-900/50  text-green-300  border border-green-700',
  CANCELLED:      'bg-slate-700     text-slate-400  border border-slate-600',
}

const fmtTTDv = (v: string | number | null | undefined) =>
  v == null ? '—' : `TTD ${new Intl.NumberFormat('en-TT', { minimumFractionDigits: 2 }).format(Number(v))}`

// ── VMS: TCO Card ─────────────────────────────────────────────────────────────

function TCOCard({ vehicleId }: { vehicleId: string }) {
  const { data: tco, isLoading } = useQuery<VehicleTCO>({
    queryKey: ['vms-tco', vehicleId],
    queryFn: () => imsApi.getVehicleTCO(vehicleId),
  })

  if (isLoading) return <div className="text-slate-400 text-xs py-2">Loading TCO…</div>
  if (!tco) return null

  return (
    <div className="grid grid-cols-2 sm:grid-cols-4 gap-2 mb-4">
      {([
        { key: 'maint',  label: 'Maintenance',     value: tco.total_maintenance_cost,  color: 'text-orange-400' },
        { key: 'fuel',   label: 'Fuel',             value: tco.total_fuel_cost,         color: 'text-blue-400' },
        { key: 'ops',    label: 'Operating',        value: tco.total_operating_cost,    color: 'text-purple-400' },
        { key: 'total',  label: 'Total Ownership',  value: tco.total_ownership_cost,    color: 'text-white' },
      ] as { key: string; label: string; value: string; color: string }[]).map(c => (
        <div key={c.key} className="bg-slate-700/50 rounded-lg p-3 text-center">
          <p className={`text-sm font-bold ${c.color}`}>{fmtTTDv(c.value)}</p>
          <p className="text-xs text-slate-400 mt-0.5">{c.label}</p>
        </div>
      ))}
    </div>
  )
}

// ── VMS: Maintenance Tab ──────────────────────────────────────────────────────

function VehicleMaintenanceTab({ vehicleId }: { vehicleId: string }) {
  const qc = useQueryClient()
  const [showNewWO, setShowNewWO] = useState(false)
  const [showNewPM, setShowNewPM] = useState(false)
  const [expandedWO, setExpandedWO] = useState<string | null>(null)
  const [actionErr, setActionErr] = useState('')

  const { data: woData, isLoading: woLoading } = useQuery<{ work_orders: WorkOrder[] }>({
    queryKey: ['vms-work-orders', vehicleId],
    queryFn: () => imsApi.getWorkOrders(vehicleId, { limit: 50 }),
  })

  const { data: pmData, isLoading: pmLoading } = useQuery<{ pm_schedules: PMSchedule[] }>({
    queryKey: ['vms-pm-schedules', vehicleId],
    queryFn: () => imsApi.getPMSchedules(vehicleId),
  })

  // Line items come with the single work order, fetched when a row is opened.
  const { data: openWO } = useQuery({
    queryKey: ['vms-work-order', vehicleId, expandedWO],
    queryFn: () => imsApi.getWorkOrder(vehicleId, expandedWO as string),
    enabled: !!expandedWO,
  })

  const refreshWOs = () => {
    void qc.invalidateQueries({ queryKey: ['vms-work-orders', vehicleId] })
    void qc.invalidateQueries({ queryKey: ['vms-work-order', vehicleId] })
    void qc.invalidateQueries({ queryKey: ['vms-tco', vehicleId] })
  }
  const refreshPMs = () => void qc.invalidateQueries({ queryKey: ['vms-pm-schedules', vehicleId] })
  const onFail = (e: Error) => setActionErr(e.message)

  const { mutate: updateStatus } = useMutation({
    mutationFn: ({ woId, status }: { woId: string; status: WorkOrderStatus }) =>
      imsApi.updateWorkOrderStatus(vehicleId, woId, status),
    onSuccess: () => { setActionErr(''); refreshWOs() },
    onError: onFail,
  })

  const { mutate: removeItem } = useMutation({
    mutationFn: ({ woId, itemId }: { woId: string; itemId: string }) =>
      imsApi.deleteWorkOrderItem(vehicleId, woId, itemId),
    onSuccess: () => { setActionErr(''); refreshWOs() },
    onError: onFail,
  })

  const { mutate: markDone } = useMutation({
    mutationFn: ({ pmId, km }: { pmId: string; km?: number }) =>
      imsApi.markPMDone(vehicleId, pmId, { last_done_date: ttToday(), last_done_km: km }),
    onSuccess: () => { setActionErr(''); refreshPMs() },
    onError: onFail,
  })

  const { mutate: deactivatePM } = useMutation({
    mutationFn: (pmId: string) => imsApi.deactivatePMSchedule(vehicleId, pmId),
    onSuccess: () => { setActionErr(''); refreshPMs() },
    onError: onFail,
  })

  const onMarkDone = (pm: PMSchedule) => {
    let km: number | undefined
    if (pm.trigger_type === 'MILEAGE') {
      const answer = window.prompt('Odometer reading now (km)?')
      if (answer === null) return
      km = Number(answer.replace(/,/g, ''))
      if (!Number.isInteger(km) || km < 0) { setActionErr('Enter the odometer as a whole number of km.'); return }
    }
    markDone({ pmId: pm.id, km })
  }

  const wos = woData?.work_orders ?? []
  const pms = (pmData?.pm_schedules ?? []).filter(pm => pm.is_active)

  const STATUS_FLOW: Record<WorkOrderStatus, WorkOrderStatus | null> = {
    OPEN: 'IN_PROGRESS', IN_PROGRESS: 'COMPLETE', AWAITING_PARTS: 'IN_PROGRESS', COMPLETE: null, CANCELLED: null,
  }

  const pmInterval = (pm: PMSchedule) =>
    pm.trigger_type === 'DATE'      ? `Every ${pm.interval_days} days`
    : pm.trigger_type === 'MILEAGE' ? `Every ${Number(pm.interval_km).toLocaleString()} km`
    : `Every ${pm.interval_hours} engine hours`

  return (
    <div className="flex flex-col h-full overflow-y-auto p-4 space-y-5">
      {actionErr && <p className="px-3 py-2 bg-red-900/40 border border-red-700 rounded text-xs text-red-300">{actionErr}</p>}

      {/* Work Orders */}
      <div>
        <div className="flex items-center justify-between mb-3">
          <h3 className="text-sm font-medium text-white">Work Orders</h3>
          <button onClick={() => setShowNewWO(v => !v)}
            className="px-3 py-1 text-xs bg-orange-600 hover:bg-orange-500 text-white rounded transition-colors">
            {showNewWO ? 'Cancel' : '+ New WO'}
          </button>
        </div>

        {showNewWO && (
          <NewWorkOrderForm vehicleId={vehicleId} onClose={() => { setShowNewWO(false); refreshWOs() }} />
        )}

        {woLoading && <p className="text-slate-400 text-sm">Loading…</p>}
        {!woLoading && wos.length === 0 && <p className="text-slate-500 text-sm text-center py-4">No work orders yet.</p>}

        <div className="space-y-2">
          {wos.map(wo => {
            const nextStatus = STATUS_FLOW[wo.status]
            const total = Number(wo.total_cost_ttd ?? 0)
            const open = expandedWO === wo.id
            const items = open && openWO?.id === wo.id ? openWO.items : []
            const editable = wo.status !== 'COMPLETE' && wo.status !== 'CANCELLED'
            return (
              <div key={wo.id} className="bg-slate-700/50 rounded-lg border border-slate-700 overflow-hidden">
                <div className="flex items-start gap-3 p-3 cursor-pointer" onClick={() => setExpandedWO(open ? null : wo.id)}>
                  <div className="flex-1 min-w-0">
                    <div className="flex items-center gap-2 flex-wrap">
                      <span className="text-white font-mono text-xs font-medium">{wo.wo_number}</span>
                      <span className="text-slate-400 text-xs">{wo.wo_type}</span>
                      <span className={`px-1.5 py-0.5 rounded text-xs ${WO_STATUS_STYLES[wo.status]}`}>{wo.status.replace('_', ' ')}</span>
                    </div>
                    <p className="text-slate-300 text-sm mt-1 truncate">{wo.description}</p>
                    <p className="text-slate-500 text-xs mt-0.5">
                      {(wo.scheduled_date ? fmtDateOnly(wo.scheduled_date) : fmtDate(wo.created_at))}{wo.vendor_name ? ` · ${wo.vendor_name}` : ''}
                      {total > 0 ? ` · ${fmtTTDv(total)}` : ''}
                    </p>
                  </div>
                  <div className="flex items-center gap-1 shrink-0">
                    {nextStatus && (
                      <button onClick={e => { e.stopPropagation(); updateStatus({ woId: wo.id, status: nextStatus }) }}
                        className="px-2 py-1 text-xs bg-slate-600 hover:bg-green-700 text-slate-300 hover:text-white rounded transition-colors whitespace-nowrap">
                        → {nextStatus.replace('_', ' ')}
                      </button>
                    )}
                    {wo.status === 'IN_PROGRESS' && (
                      <button onClick={e => { e.stopPropagation(); updateStatus({ woId: wo.id, status: 'AWAITING_PARTS' }) }}
                        className="px-2 py-1 text-xs bg-slate-600 hover:bg-orange-700 text-slate-300 hover:text-white rounded transition-colors whitespace-nowrap">
                        Awaiting parts
                      </button>
                    )}
                    {editable && (
                      <button onClick={e => { e.stopPropagation(); if (confirm('Cancel this work order?')) updateStatus({ woId: wo.id, status: 'CANCELLED' }) }}
                        className="px-2 py-1 text-xs text-slate-500 hover:text-red-400 transition-colors" title="Cancel work order">
                        ✕
                      </button>
                    )}
                    <span className="text-slate-500 text-lg">{open ? '▲' : '▼'}</span>
                  </div>
                </div>

                {open && (
                  <div className="border-t border-slate-700 p-3">
                    {editable && <AddLineItemForm vehicleId={vehicleId} woId={wo.id} onAdded={refreshWOs} />}
                    {items.length > 0 && (
                      <div className="overflow-x-auto">
                      <table className="w-full text-xs mt-3">
                        <thead>
                          <tr className="text-slate-400 border-b border-slate-700">
                            <th className="text-left py-1">Type</th>
                            <th className="text-left py-1">Description</th>
                            <th className="text-right py-1">Qty</th>
                            <th className="text-right py-1">Unit</th>
                            <th className="text-right py-1">Total</th>
                            {editable && <th />}
                          </tr>
                        </thead>
                        <tbody>
                          {items.map(item => (
                            <tr key={item.id} className="border-b border-slate-700/40">
                              <td className="py-1.5 text-slate-400">{item.item_type}</td>
                              <td className="py-1.5 text-slate-300">{item.description}</td>
                              <td className="py-1.5 text-right text-slate-300">{Number(item.qty)}</td>
                              <td className="py-1.5 text-right text-slate-300">{fmtTTDv(item.unit_cost_ttd)}</td>
                              <td className="py-1.5 text-right text-white font-medium">{fmtTTDv(item.total_ttd)}</td>
                              {editable && (
                                <td className="py-1.5 text-right">
                                  <button onClick={() => removeItem({ woId: wo.id, itemId: item.id })}
                                    className="text-slate-600 hover:text-red-400" title="Remove line">×</button>
                                </td>
                              )}
                            </tr>
                          ))}
                        </tbody>
                      </table>
                      </div>
                    )}
                    {wo.notes && <p className="text-slate-500 text-xs mt-2 italic">{wo.notes}</p>}
                  </div>
                )}
              </div>
            )
          })}
        </div>
      </div>

      {/* PM Schedules */}
      <div>
        <div className="flex items-center justify-between mb-3 border-t border-slate-700 pt-4">
          <h3 className="text-sm font-medium text-white">Preventive Maintenance</h3>
          <button onClick={() => setShowNewPM(v => !v)}
            className="px-3 py-1 text-xs bg-slate-600 hover:bg-slate-500 text-slate-300 hover:text-white rounded transition-colors">
            {showNewPM ? 'Cancel' : '+ Add Task'}
          </button>
        </div>

        {showNewPM && (
          <NewPMForm vehicleId={vehicleId} onClose={() => { setShowNewPM(false); refreshPMs() }} />
        )}

        {pmLoading && <p className="text-slate-400 text-sm">Loading…</p>}
        {!pmLoading && pms.length === 0 && <p className="text-slate-500 text-sm text-center py-4">No PM tasks configured.</p>}

        <div className="space-y-2">
          {pms.map(pm => {
            const isDue = pm.is_overdue || (pm.next_due_date != null && new Date(pm.next_due_date + 'T00:00:00').getTime() <= Date.now() + 7 * 86400000)
            return (
              <div key={pm.id} className={`flex items-center gap-3 p-3 rounded-lg border ${isDue ? 'bg-yellow-900/20 border-yellow-700' : 'bg-slate-700/40 border-slate-700'}`}>
                <div className="flex-1 min-w-0">
                  <p className="text-white text-sm font-medium">{pm.schedule_name}</p>
                  <p className="text-slate-400 text-xs">
                    {pmInterval(pm)}
                    {pm.last_done_date ? ` · Last: ${fmtDateOnly(pm.last_done_date)}` : ''}
                    {pm.next_due_date ? ` · Due: ${fmtDateOnly(pm.next_due_date)}` : ''}
                    {pm.next_due_km != null ? ` · At: ${pm.next_due_km.toLocaleString()} km` : ''}
                  </p>
                </div>
                <button onClick={() => onMarkDone(pm)}
                  className="px-2 py-1 text-xs bg-slate-600 hover:bg-green-700 text-slate-300 hover:text-white rounded transition-colors whitespace-nowrap">
                  ✓ Done today
                </button>
                <button onClick={() => { if (confirm(`Stop tracking "${pm.schedule_name}"?`)) deactivatePM(pm.id) }}
                  className="text-slate-600 hover:text-red-400 transition-colors text-lg leading-none"
                  title="Stop tracking">×</button>
              </div>
            )
          })}
        </div>
      </div>
    </div>
  )
}

function NewWorkOrderForm({ vehicleId, onClose }: { vehicleId: string; onClose: () => void }) {
  const [form, setForm] = useState({ wo_type: 'CORRECTIVE' as WorkOrderType, description: '', scheduled_date: ttToday(), vendor_name: '', odometer_at_service: '' })
  const [saving, setSaving] = useState(false)
  const [err, setErr] = useState('')
  const set = (k: string) => (e: React.ChangeEvent<HTMLInputElement | HTMLSelectElement>) => setForm(f => ({ ...f, [k]: e.target.value }))

  const submit = async () => {
    if (!form.description.trim()) { setErr('Description required.'); return }
    setSaving(true); setErr('')
    try {
      await imsApi.createWorkOrder(vehicleId, {
        wo_type: form.wo_type, description: form.description.trim(),
        scheduled_date: form.scheduled_date || undefined,
        vendor_name: form.vendor_name.trim() || undefined,
        odometer_at_service: form.odometer_at_service ? Math.round(Number(form.odometer_at_service)) : undefined,
      })
      onClose()
    } catch (e) { setErr((e as Error).message); setSaving(false) }
  }

  return (
    <div className="bg-slate-800 border border-slate-600 rounded-lg p-3 mb-3 space-y-2">
      <div className="flex gap-2">
        <select value={form.wo_type} onChange={set('wo_type')} className={cls}>
          {(['CORRECTIVE', 'PREVENTIVE', 'EMERGENCY'] as const).map(opt => (
            <option key={opt} value={opt}>{opt}</option>
          ))}
        </select>
        <input type="date" value={form.scheduled_date} onChange={set('scheduled_date')} className={cls} title="Date" />
      </div>
      <input value={form.description} onChange={set('description')} className={cls} placeholder="Work description *" />
      <div className="flex gap-2">
        <input value={form.vendor_name} onChange={set('vendor_name')} className={cls} placeholder="Workshop / mechanic (optional)" />
        <input type="number" min="0" value={form.odometer_at_service} onChange={set('odometer_at_service')} className={cls} placeholder="Odometer km (optional)" />
      </div>
      {err && <p className="text-red-400 text-xs">{err}</p>}
      <div className="flex gap-2">
        <button onClick={submit} disabled={saving} className="px-3 py-1.5 text-xs bg-orange-600 hover:bg-orange-500 disabled:opacity-50 text-white rounded">{saving ? 'Saving…' : 'Create WO'}</button>
        <button onClick={onClose} className="px-3 py-1.5 text-xs text-slate-400 hover:text-white">Cancel</button>
      </div>
    </div>
  )
}

function AddLineItemForm({ vehicleId, woId, onAdded }: { vehicleId: string; woId: string; onAdded: () => void }) {
  const blank = { item_type: 'PARTS' as WorkOrderItemType, description: '', qty: '1', unit_cost_ttd: '' }
  const [show, setShow] = useState(false)
  const [form, setForm] = useState(blank)
  const [saving, setSaving] = useState(false)
  const [err, setErr] = useState('')
  const set = (k: string) => (e: React.ChangeEvent<HTMLInputElement | HTMLSelectElement>) => setForm(f => ({ ...f, [k]: e.target.value }))

  const submit = async () => {
    if (!form.description.trim() || !form.unit_cost_ttd) return
    setSaving(true); setErr('')
    try {
      await imsApi.addWorkOrderItem(vehicleId, woId, {
        item_type: form.item_type, description: form.description.trim(),
        qty: Number(form.qty) || 1, unit_cost_ttd: Number(form.unit_cost_ttd),
      })
      onAdded(); setShow(false); setForm(blank)
    } catch (e) { setErr((e as Error).message) }
    finally { setSaving(false) }
  }

  if (!show) return <button onClick={() => setShow(true)} className="text-xs text-orange-400 hover:text-orange-300">+ Add line item</button>
  return (
    <div className="bg-slate-800 border border-slate-600 rounded p-2 space-y-2">
      <div className="flex gap-2">
        <select value={form.item_type} onChange={set('item_type')} className="bg-slate-700 border border-slate-600 rounded px-2 py-1 text-xs text-white">
          {(['PARTS', 'LABOUR', 'MISC'] as const).map(opt => <option key={opt} value={opt}>{opt}</option>)}
        </select>
        <input value={form.description} onChange={set('description')} className="flex-1 bg-slate-700 border border-slate-600 rounded px-2 py-1 text-xs text-white" placeholder="Description *" />
        <input type="number" min="0.001" step="0.001" value={form.qty} onChange={set('qty')} className="w-16 bg-slate-700 border border-slate-600 rounded px-2 py-1 text-xs text-white" placeholder="Qty" />
        <input type="number" min="0" step="0.01" value={form.unit_cost_ttd} onChange={set('unit_cost_ttd')} className="w-24 bg-slate-700 border border-slate-600 rounded px-2 py-1 text-xs text-white" placeholder="Unit cost TTD" />
        <button onClick={submit} disabled={saving || !form.description || !form.unit_cost_ttd}
          className="px-2 py-1 text-xs bg-orange-600 hover:bg-orange-500 disabled:opacity-50 text-white rounded">{saving ? '…' : 'Add'}</button>
        <button onClick={() => setShow(false)} className="text-slate-500 hover:text-white text-xs">×</button>
      </div>
      {err && <p className="text-red-400 text-xs">{err}</p>}
    </div>
  )
}

function NewPMForm({ vehicleId, onClose }: { vehicleId: string; onClose: () => void }) {
  const [form, setForm] = useState({ schedule_name: '', trigger_type: 'DATE' as PMTriggerType, interval: '90', last_done_date: '', notes: '' })
  const [saving, setSaving] = useState(false)
  const [err, setErr] = useState('')
  const set = (k: string) => (e: React.ChangeEvent<HTMLInputElement | HTMLSelectElement>) => setForm(f => ({ ...f, [k]: e.target.value }))
  const UNIT: Record<PMTriggerType, string> = { DATE: 'days', MILEAGE: 'km', ENGINE_HOURS: 'engine hours' }

  const submit = async () => {
    if (!form.schedule_name.trim()) { setErr('Task name required.'); return }
    const n = Number(form.interval)
    if (!(n > 0)) { setErr('Interval must be more than 0.'); return }
    setSaving(true); setErr('')
    try {
      await imsApi.createPMSchedule(vehicleId, {
        schedule_name: form.schedule_name.trim(),
        trigger_type: form.trigger_type,
        interval_days:  form.trigger_type === 'DATE'         ? Math.round(n) : undefined,
        interval_km:    form.trigger_type === 'MILEAGE'      ? Math.round(n) : undefined,
        interval_hours: form.trigger_type === 'ENGINE_HOURS' ? n : undefined,
        last_done_date: form.last_done_date || undefined,
        notes: form.notes.trim() || undefined,
      })
      onClose()
    } catch (e) { setErr((e as Error).message); setSaving(false) }
  }

  return (
    <div className="bg-slate-800 border border-slate-600 rounded-lg p-3 mb-3 space-y-2">
      <input value={form.schedule_name} onChange={set('schedule_name')} className={cls} placeholder="Task name e.g. Oil Change *" />
      <div className="flex gap-2 items-center">
        <span className="text-xs text-slate-400">Every</span>
        <input type="number" min="1" value={form.interval} onChange={set('interval')} className="w-24 bg-slate-700 border border-slate-600 rounded px-2 py-1.5 text-sm text-white" />
        <select value={form.trigger_type} onChange={set('trigger_type')} className={cls}>
          {(['DATE', 'MILEAGE', 'ENGINE_HOURS'] as const).map(opt => <option key={opt} value={opt}>{UNIT[opt]}</option>)}
        </select>
      </div>
      {form.trigger_type === 'DATE' && (
        <div>
          <label className="block text-xs text-slate-400 mb-1">Last done (optional; sets the first due date)</label>
          <input type="date" value={form.last_done_date} onChange={set('last_done_date')} className={cls} />
        </div>
      )}
      {err && <p className="text-red-400 text-xs">{err}</p>}
      <div className="flex gap-2">
        <button onClick={submit} disabled={saving} className="px-3 py-1.5 text-xs bg-slate-600 hover:bg-slate-500 disabled:opacity-50 text-white rounded">{saving ? 'Saving…' : 'Add Task'}</button>
        <button onClick={onClose} className="px-3 py-1.5 text-xs text-slate-400 hover:text-white">Cancel</button>
      </div>
    </div>
  )
}

// ── VMS: Fuel & Costs Tab ─────────────────────────────────────────────────────

function VehicleFuelCostsTab({ vehicle }: { vehicle: Vehicle }) {
  const vehicleId = vehicle.id
  const qc = useQueryClient()
  const [showFuelForm, setShowFuelForm] = useState(false)
  const [showCostForm, setShowCostForm] = useState(false)

  const { data: fuelData, isLoading: fuelLoading } = useQuery<{ fuel_logs: FuelLog[] }>({
    queryKey: ['vms-fuel-logs', vehicleId],
    queryFn: () => imsApi.getFuelLogs(vehicleId, { limit: 50 }),
  })

  const { data: costData, isLoading: costLoading } = useQuery<{ operating_costs: OperatingCost[] }>({
    queryKey: ['vms-op-costs', vehicleId],
    queryFn: () => imsApi.getOperatingCosts(vehicleId, { limit: 50 }),
  })

  const { mutate: delFuel }  = useMutation({ mutationFn: (id: string) => imsApi.deleteFuelLog(vehicleId, id),       onSuccess: () => qc.invalidateQueries({ queryKey: ['vms-fuel-logs', vehicleId] }) })
  const { mutate: delCost }  = useMutation({ mutationFn: (id: string) => imsApi.deleteOperatingCost(vehicleId, id), onSuccess: () => qc.invalidateQueries({ queryKey: ['vms-op-costs', vehicleId] }) })

  const logs  = fuelData?.fuel_logs      ?? []
  const costs = costData?.operating_costs ?? []

  return (
    <div className="flex flex-col h-full overflow-y-auto p-4 space-y-5">
      <TCOCard vehicleId={vehicleId} />

      {/* Fuel Logs */}
      <div>
        <div className="flex items-center justify-between mb-3">
          <h3 className="text-sm font-medium text-white">Fuel Log</h3>
          <button onClick={() => setShowFuelForm(v => !v)}
            className="px-3 py-1 text-xs bg-orange-600 hover:bg-orange-500 text-white rounded transition-colors">
            {showFuelForm ? 'Cancel' : '+ Log Fill-up'}
          </button>
        </div>

        {showFuelForm && (
          <NewFuelLogForm vehicle={vehicle} lastLog={logs[0]}
            onClose={() => { setShowFuelForm(false); qc.invalidateQueries({ queryKey: ['vms-fuel-logs', vehicleId] }); qc.invalidateQueries({ queryKey: ['vms-tco', vehicleId] }) }} />
        )}

        {fuelLoading && <p className="text-slate-400 text-sm">Loading…</p>}
        {!fuelLoading && logs.length === 0 && <p className="text-slate-500 text-sm text-center py-3">No fuel logs.</p>}

        {logs.length > 0 && (
          <div className="overflow-x-auto rounded-lg border border-slate-700">
            <table className="w-full text-xs">
              <thead className="bg-slate-700/50 text-slate-400">
                <tr>
                  {['Date','Litres','Price/L','Total','Odometer','km/L','Station','Full?',''].map(h => (
                    <th key={h} className="px-3 py-2 text-left font-medium">{h}</th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {logs.map(log => (
                  <tr key={log.id} className="border-t border-slate-700/50 hover:bg-slate-700/20">
                    <td className="px-3 py-2 text-white">{fmtDate(log.log_date)}</td>
                    <td className="px-3 py-2 text-slate-300">{parseFloat(log.litres).toFixed(2)} L</td>
                    <td className="px-3 py-2 text-slate-300">{parseFloat(log.cost_per_litre_ttd).toFixed(2)}</td>
                    <td className="px-3 py-2 text-orange-400 font-medium">{fmtTTDv(log.total_cost_ttd)}</td>
                    <td className="px-3 py-2 text-slate-400">{log.odometer_km != null ? `${log.odometer_km.toLocaleString()} km` : '—'}</td>
                    <td className="px-3 py-2 text-slate-400">{log.km_per_litre ? `${parseFloat(log.km_per_litre).toFixed(1)}` : '—'}</td>
                    <td className="px-3 py-2 text-slate-400">{log.station_name ?? '—'}</td>
                    <td className="px-3 py-2 text-center">{log.is_full_tank ? '✓' : '—'}</td>
                    <td className="px-3 py-2">
                      <button onClick={() => delFuel(log.id)} className="text-slate-600 hover:text-red-400 transition-colors">×</button>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </div>

      {/* Operating Costs */}
      <div>
        <div className="flex items-center justify-between mb-3 border-t border-slate-700 pt-4">
          <h3 className="text-sm font-medium text-white">Operating Costs</h3>
          <button onClick={() => setShowCostForm(v => !v)}
            className="px-3 py-1 text-xs bg-slate-600 hover:bg-slate-500 text-slate-300 hover:text-white rounded transition-colors">
            {showCostForm ? 'Cancel' : '+ Add Cost'}
          </button>
        </div>

        {showCostForm && (
          <NewOperatingCostForm vehicleId={vehicleId} onClose={() => { setShowCostForm(false); qc.invalidateQueries({ queryKey: ['vms-op-costs', vehicleId] }); qc.invalidateQueries({ queryKey: ['vms-tco', vehicleId] }) }} />
        )}

        {costLoading && <p className="text-slate-400 text-sm">Loading…</p>}
        {!costLoading && costs.length === 0 && <p className="text-slate-500 text-sm text-center py-3">No operating costs.</p>}

        {costs.length > 0 && (
          <div className="overflow-x-auto rounded-lg border border-slate-700">
            <table className="w-full text-xs">
              <thead className="bg-slate-700/50 text-slate-400">
                <tr>
                  {['Date','Type','Description','Amount','Vendor',''].map(h => (
                    <th key={h} className="px-3 py-2 text-left font-medium">{h}</th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {costs.map(c => (
                  <tr key={c.id} className="border-t border-slate-700/50 hover:bg-slate-700/20">
                    <td className="px-3 py-2 text-white">{fmtDate(c.cost_date)}</td>
                    <td className="px-3 py-2"><span className="px-1.5 py-0.5 rounded bg-slate-700 text-slate-300">{c.cost_type}</span></td>
                    <td className="px-3 py-2 text-slate-400 max-w-xs truncate">{c.description ?? '—'}</td>
                    <td className="px-3 py-2 text-purple-400 font-medium">{fmtTTDv(c.amount_ttd)}</td>
                    <td className="px-3 py-2 text-slate-400">{c.vendor_name ?? '—'}</td>
                    <td className="px-3 py-2">
                      <button onClick={() => delCost(c.id)} className="text-slate-600 hover:text-red-400 transition-colors">×</button>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </div>
    </div>
  )
}

const FUEL_TYPES = ['PETROL', 'DIESEL', 'CNG', 'ELECTRIC'] as const

// Quick entry: driver enters date, odometer, and amount paid at the pump.
// Price/litre defaults to the last fill-up (TT pump prices rarely change) but stays editable;
// litres is derived, never typed. Fuel type / station default from the last log too.
function NewFuelLogForm({ vehicle, lastLog, onClose }: { vehicle: Vehicle; lastLog?: FuelLog; onClose: () => void }) {
  const [logDate, setLogDate] = useState(new Date().toISOString().slice(0, 10))
  const [odometerKm, setOdometerKm] = useState(String(vehicle.current_mileage_km ?? ''))
  const [amountPaid, setAmountPaid] = useState('')
  const [pricePerLitre, setPricePerLitre] = useState(lastLog ? parseFloat(lastLog.cost_per_litre_ttd).toFixed(2) : '')
  const [isFullTank, setIsFullTank] = useState(true)
  const [showMore, setShowMore] = useState(false)
  const [fuelType, setFuelType] = useState(lastLog?.fuel_type ?? 'PETROL')
  const [stationName, setStationName] = useState(lastLog?.station_name ?? '')
  const [notes, setNotes] = useState('')
  const [saving, setSaving] = useState(false)
  const [err, setErr] = useState('')

  const litres = amountPaid && pricePerLitre && Number(pricePerLitre) > 0
    ? Number(amountPaid) / Number(pricePerLitre)
    : 0

  const submit = async () => {
    if (!amountPaid || Number(amountPaid) <= 0) { setErr('Enter the amount paid.'); return }
    if (!pricePerLitre || Number(pricePerLitre) <= 0) { setErr('Enter the price per litre.'); return }
    if (litres <= 0) { setErr('Could not calculate litres — check amount and price.'); return }
    setSaving(true); setErr('')
    try {
      await imsApi.addFuelLog(vehicle.id, {
        log_date: logDate,
        litres: Math.round(litres * 100) / 100,
        cost_per_litre_ttd: Number(pricePerLitre),
        odometer_km: odometerKm ? Number(odometerKm) : undefined,
        fuel_type: fuelType,
        station_name: stationName || undefined,
        is_full_tank: isFullTank,
        notes: notes || undefined,
      })
      onClose()
    } catch (e) { setErr((e as Error).message); setSaving(false) }
  }

  return (
    <div className="bg-slate-800 border border-slate-600 rounded-lg p-3 mb-3 space-y-2">
      <div className="grid grid-cols-2 gap-2">
        <div><label className="block text-xs text-slate-400 mb-1">Date *</label><input type="date" value={logDate} onChange={e => setLogDate(e.target.value)} className={cls} /></div>
        <div><label className="block text-xs text-slate-400 mb-1">Odometer (km)</label><input type="number" min="0" value={odometerKm} onChange={e => setOdometerKm(e.target.value)} className={cls} placeholder="Current mileage" /></div>
        <div><label className="block text-xs text-slate-400 mb-1">Amount Paid (TTD) *</label><input type="number" min="0.01" step="0.01" value={amountPaid} onChange={e => setAmountPaid(e.target.value)} className={cls} placeholder="0.00" autoFocus /></div>
        <div>
          <label className="block text-xs text-slate-400 mb-1">Price/Litre (TTD) *</label>
          <input type="number" min="0.01" step="0.01" value={pricePerLitre} onChange={e => setPricePerLitre(e.target.value)} className={cls} placeholder="0.00" />
        </div>
      </div>
      <div className="text-xs text-slate-400 bg-slate-900/50 rounded px-3 py-1.5">
        {litres > 0 ? <>≈ <span className="text-white font-medium">{litres.toFixed(2)} L</span></> : 'Enter amount and price to calculate litres'}
      </div>
      <div className="flex items-center gap-2">
        <input type="checkbox" id="ft" checked={isFullTank} onChange={e => setIsFullTank(e.target.checked)} className="rounded" />
        <label htmlFor="ft" className="text-sm text-slate-300">Full tank</label>
      </div>

      <button type="button" onClick={() => setShowMore(v => !v)} className="text-xs text-slate-400 hover:text-white">
        {showMore ? '▾ Hide details' : '▸ Fuel type / station / notes'}
      </button>
      {showMore && (
        <div className="grid grid-cols-2 gap-2">
          <div>
            <label className="block text-xs text-slate-400 mb-1">Fuel Type</label>
            <select value={fuelType} onChange={e => setFuelType(e.target.value)} className={cls}>
              {FUEL_TYPES.map(ft => <option key={ft} value={ft}>{ft}</option>)}
            </select>
          </div>
          <div><label className="block text-xs text-slate-400 mb-1">Station</label><input value={stationName} onChange={e => setStationName(e.target.value)} className={cls} /></div>
          <div className="col-span-2"><label className="block text-xs text-slate-400 mb-1">Notes</label><input value={notes} onChange={e => setNotes(e.target.value)} className={cls} /></div>
        </div>
      )}

      {err && <p className="text-red-400 text-xs">{err}</p>}
      <div className="flex gap-2">
        <button onClick={submit} disabled={saving} className="px-3 py-1.5 text-xs bg-orange-600 hover:bg-orange-500 disabled:opacity-50 text-white rounded">{saving ? 'Saving…' : 'Log Fill-up'}</button>
        <button onClick={onClose} className="px-3 py-1.5 text-xs text-slate-400 hover:text-white">Cancel</button>
      </div>
    </div>
  )
}

function NewOperatingCostForm({ vehicleId, onClose }: { vehicleId: string; onClose: () => void }) {
  const [form, setForm] = useState({ cost_date: new Date().toISOString().slice(0, 10), cost_type: 'TOLL', amount_ttd: '', description: '', vendor_name: '' })
  const [saving, setSaving] = useState(false)
  const [err, setErr] = useState('')
  const set = (k: string) => (e: React.ChangeEvent<HTMLInputElement | HTMLSelectElement>) => setForm(f => ({ ...f, [k]: e.target.value }))

  const submit = async () => {
    if (!form.amount_ttd) { setErr('Amount required.'); return }
    setSaving(true); setErr('')
    try {
      await imsApi.addOperatingCost(vehicleId, { cost_date: form.cost_date, cost_type: form.cost_type, amount_ttd: Number(form.amount_ttd), description: form.description || undefined, vendor_name: form.vendor_name || undefined })
      onClose()
    } catch (e) { setErr((e as Error).message); setSaving(false) }
  }

  return (
    <div className="bg-slate-800 border border-slate-600 rounded-lg p-3 mb-3 space-y-2">
      <div className="grid grid-cols-2 gap-2">
        <div><label className="block text-xs text-slate-400 mb-1">Date *</label><input type="date" value={form.cost_date} onChange={set('cost_date')} className={cls} /></div>
        <div>
          <label className="block text-xs text-slate-400 mb-1">Type *</label>
          <select value={form.cost_type} onChange={set('cost_type')} className={cls}>
            {(['TOLL','PARKING','WASH','TYRE','INSPECTION_FEE','REGISTRATION_FEE','INSURANCE_PREMIUM','MISC'] as const).map(opt => <option key={opt} value={opt}>{opt.replace(/_/g, ' ')}</option>)}
          </select>
        </div>
        <div><label className="block text-xs text-slate-400 mb-1">Amount (TTD) *</label><input type="number" min="0.01" step="0.01" value={form.amount_ttd} onChange={set('amount_ttd')} className={cls} /></div>
        <div><label className="block text-xs text-slate-400 mb-1">Vendor</label><input value={form.vendor_name} onChange={set('vendor_name')} className={cls} /></div>
        <div className="col-span-2"><label className="block text-xs text-slate-400 mb-1">Description</label><input value={form.description} onChange={set('description')} className={cls} /></div>
      </div>
      {err && <p className="text-red-400 text-xs">{err}</p>}
      <div className="flex gap-2">
        <button onClick={submit} disabled={saving} className="px-3 py-1.5 text-xs bg-slate-600 hover:bg-slate-500 disabled:opacity-50 text-white rounded">{saving ? 'Saving…' : 'Add Cost'}</button>
        <button onClick={onClose} className="px-3 py-1.5 text-xs text-slate-400 hover:text-white">Cancel</button>
      </div>
    </div>
  )
}

// ── VMS: Compliance Tab ───────────────────────────────────────────────────────

const COMPLIANCE_DOC_LABELS: Record<ComplianceDocType, string> = {
  CERTIFICATE_OF_FITNESS: 'Certificate of Fitness', INSURANCE_CERTIFICATE: 'Insurance Certificate',
  ROAD_TAX: 'Road Tax', CUSTOMS_RELEASE: 'Customs Release', IMPORT_PERMIT: 'Import Permit',
  TITLE: 'Title / Ownership', TYRE_CERT: 'Tyre Certificate', OTHER: 'Other',
}

function VehicleComplianceTab({ vehicleId }: { vehicleId: string }) {
  const qc = useQueryClient()
  const [showForm, setShowForm] = useState(false)

  const { data, isLoading } = useQuery<{ compliance_docs: ComplianceDoc[] }>({
    queryKey: ['vms-compliance', vehicleId],
    queryFn: () => imsApi.getComplianceDocs(vehicleId),
  })

  const { mutate: delDoc } = useMutation({
    mutationFn: (docId: string) => imsApi.deleteComplianceDoc(vehicleId, docId),
    onSuccess: () => qc.invalidateQueries({ queryKey: ['vms-compliance', vehicleId] }),
  })

  const docs = data?.compliance_docs ?? []
  const expiredDocs  = docs.filter(d => d.expiry_status === 'EXPIRED')
  const expiringSoon = docs.filter(d => d.expiry_status === 'EXPIRING_SOON')
  const label = (d: ComplianceDoc) => d.title || COMPLIANCE_DOC_LABELS[d.doc_type] || d.doc_type

  const [busyDoc, setBusyDoc] = useState<string | null>(null)
  async function viewFile(doc: ComplianceDoc) {
    // Open the tab on the click itself so the popup blocker allows it.
    const w = window.open('', '_blank')
    try {
      const { download_url } = await imsApi.getComplianceDownloadUrl(vehicleId, doc.id)
      if (w) w.location.replace(download_url)
      else window.location.assign(download_url)
    } catch (e) { w?.close(); alert((e as Error).message) }
  }
  async function attachFile(doc: ComplianceDoc, file: File) {
    if (file.size > COMPLIANCE_MAX_BYTES) { alert('That file is over 15 MB.'); return }
    setBusyDoc(doc.id)
    try {
      const key = await imsApi.uploadComplianceFile(vehicleId, file)
      await imsApi.attachComplianceFile(vehicleId, doc.id, key)
      qc.invalidateQueries({ queryKey: ['vms-compliance', vehicleId] })
    } catch (e) { alert((e as Error).message) } finally { setBusyDoc(null) }
  }

  return (
    <div className="flex flex-col h-full overflow-y-auto p-4 space-y-4">
      {expiredDocs.length > 0 && (
        <div className="px-3 py-2 bg-red-900/40 border border-red-700 rounded text-sm text-red-300">
          Expired: {expiredDocs.map(label).join(', ')}
        </div>
      )}
      {expiringSoon.length > 0 && (
        <div className="px-3 py-2 bg-orange-900/40 border border-orange-700 rounded text-sm text-orange-300">
          Expiring soon: {expiringSoon.map(label).join(', ')}
        </div>
      )}

      <div className="flex items-center justify-between">
        <h3 className="text-sm font-medium text-white">Compliance Documents</h3>
        <button onClick={() => setShowForm(v => !v)}
          className="px-3 py-1 text-xs bg-orange-600 hover:bg-orange-500 text-white rounded transition-colors">
          {showForm ? 'Cancel' : '+ Add Document'}
        </button>
      </div>

      {showForm && (
        <NewComplianceDocForm vehicleId={vehicleId} onClose={() => { setShowForm(false); qc.invalidateQueries({ queryKey: ['vms-compliance', vehicleId] }) }} />
      )}

      {isLoading && <p className="text-slate-400 text-sm">Loading…</p>}
      {!isLoading && docs.length === 0 && <p className="text-slate-500 text-sm text-center py-4">No compliance documents.</p>}

      <div className="space-y-2">
        {docs.map(doc => (
          <div key={doc.id} className={`flex items-center gap-3 p-3 rounded-lg border ${doc.expiry_status === 'EXPIRED' ? 'bg-red-900/20 border-red-700' : doc.expiry_status === 'EXPIRING_SOON' ? 'bg-orange-900/20 border-orange-700' : 'bg-slate-700/40 border-slate-700'}`}>
            <div className="flex-1 min-w-0">
              <div className="flex items-center gap-2">
                <span className="text-white text-sm font-medium">{label(doc)}</span>
                {doc.title && doc.title !== COMPLIANCE_DOC_LABELS[doc.doc_type] && <span className="text-slate-500 text-xs">{COMPLIANCE_DOC_LABELS[doc.doc_type] ?? doc.doc_type}</span>}
                {doc.expiry_status === 'EXPIRED'       && <span className="px-1.5 py-0.5 rounded bg-red-800 text-red-300 text-xs">EXPIRED</span>}
                {doc.expiry_status === 'EXPIRING_SOON' && <span className="px-1.5 py-0.5 rounded bg-orange-800 text-orange-300 text-xs">SOON</span>}
              </div>
              <p className="text-slate-400 text-xs mt-0.5">
                {doc.doc_number ? `#${doc.doc_number}` : ''}
                {doc.issuing_authority ? ` · ${doc.issuing_authority}` : ''}
                {doc.expiry_date ? ` · Exp: ${fmtDateOnly(doc.expiry_date)}` : ''}
              </p>
            </div>
            {doc.has_file && (
              <button onClick={() => viewFile(doc)} className="text-xs text-orange-300 hover:text-orange-200">View file</button>
            )}
            <label className={`text-xs cursor-pointer ${busyDoc === doc.id ? 'text-slate-500' : 'text-slate-400 hover:text-white'}`}
              title={doc.has_file ? 'Upload a newer scan (the old one is kept in storage)' : 'Attach the scanned document'}>
              {busyDoc === doc.id ? 'Uploading…' : doc.has_file ? 'Replace' : 'Attach file'}
              <input type="file" accept={COMPLIANCE_ACCEPT} className="hidden" disabled={busyDoc === doc.id}
                onChange={e => { const f = e.target.files?.[0]; e.target.value = ''; if (f) void attachFile(doc, f) }} />
            </label>
            <button onClick={() => { if (confirm(`Delete "${label(doc)}"?${doc.has_file ? ' Its attached file is deleted too.' : ''}`)) delDoc(doc.id) }} className="text-slate-600 hover:text-red-400 transition-colors text-lg leading-none">×</button>
          </div>
        ))}
      </div>
    </div>
  )
}

const COMPLIANCE_ACCEPT = 'application/pdf,image/jpeg,image/png,image/webp,image/heic'
const COMPLIANCE_MAX_BYTES = 15 * 1024 * 1024

function NewComplianceDocForm({ vehicleId, onClose }: { vehicleId: string; onClose: () => void }) {
  const [form, setForm] = useState({ doc_type: 'CERTIFICATE_OF_FITNESS' as ComplianceDocType, title: '', doc_number: '', issuing_authority: '', issue_date: '', expiry_date: '', notes: '' })
  const [file, setFile] = useState<File | null>(null)
  const [saving, setSaving] = useState(false)
  const [err, setErr] = useState('')
  const set = (k: string) => (e: React.ChangeEvent<HTMLInputElement | HTMLSelectElement>) => setForm(f => ({ ...f, [k]: e.target.value }))

  const submit = async () => {
    if (file && file.size > COMPLIANCE_MAX_BYTES) { setErr('That file is over 15 MB.'); return }
    setSaving(true); setErr('')
    try {
      // Upload first: if it fails, no record is created without its file.
      const object_key = file ? await imsApi.uploadComplianceFile(vehicleId, file) : undefined
      await imsApi.createComplianceDoc(vehicleId, {
        object_key,
        doc_type: form.doc_type,
        title: form.title.trim() || COMPLIANCE_DOC_LABELS[form.doc_type],
        doc_number: form.doc_number || undefined,
        issuing_authority: form.issuing_authority || undefined,
        issue_date: form.issue_date || undefined,
        expiry_date: form.expiry_date || undefined,
        notes: form.notes || undefined,
      })
      onClose()
    } catch (e) { setErr((e as Error).message); setSaving(false) }
  }

  return (
    <div className="bg-slate-800 border border-slate-600 rounded-lg p-3 space-y-2">
      <div className="grid grid-cols-2 gap-2">
        <div>
          <label className="block text-xs text-slate-400 mb-1">Document Type *</label>
          <select value={form.doc_type} onChange={set('doc_type')} className={cls}>
            {(Object.entries(COMPLIANCE_DOC_LABELS) as [ComplianceDocType, string][]).map(([val, l]) => <option key={val} value={val}>{l}</option>)}
          </select>
        </div>
        <div><label className="block text-xs text-slate-400 mb-1">Title</label><input value={form.title} onChange={set('title')} className={cls} placeholder={COMPLIANCE_DOC_LABELS[form.doc_type]} /></div>
        <div><label className="block text-xs text-slate-400 mb-1">Doc Number</label><input value={form.doc_number} onChange={set('doc_number')} className={cls} /></div>
        <div><label className="block text-xs text-slate-400 mb-1">Issued By</label><input value={form.issuing_authority} onChange={set('issuing_authority')} className={cls} /></div>
        <div><label className="block text-xs text-slate-400 mb-1">Issue Date</label><input type="date" value={form.issue_date} onChange={set('issue_date')} className={cls} /></div>
        <div><label className="block text-xs text-slate-400 mb-1">Expiry Date</label><input type="date" value={form.expiry_date} onChange={set('expiry_date')} className={cls} /></div>
        <div className="col-span-2">
          <label className="block text-xs text-slate-400 mb-1">Scanned document (PDF or photo, optional)</label>
          <input type="file" accept={COMPLIANCE_ACCEPT} onChange={e => setFile(e.target.files?.[0] ?? null)}
            className="block w-full text-xs text-slate-300 file:mr-3 file:px-3 file:py-1 file:rounded file:border-0 file:bg-slate-600 file:text-slate-100" />
        </div>
      </div>
      {err && <p className="text-red-400 text-xs">{err}</p>}
      <div className="flex gap-2">
        <button onClick={submit} disabled={saving} className="px-3 py-1.5 text-xs bg-orange-600 hover:bg-orange-500 disabled:opacity-50 text-white rounded">{saving ? 'Saving…' : 'Save'}</button>
        <button onClick={onClose} className="px-3 py-1.5 text-xs text-slate-400 hover:text-white">Cancel</button>
      </div>
    </div>
  )
}

// ── VMS: Disposal Tab ─────────────────────────────────────────────────────────

const VEH_OWNER_ENTITY_MAP: Record<string, string> = {
  'JAG Holdings':       '00000000-0000-0000-0001-000000000001',
  'JABCO':              '00000000-0000-0000-0001-000000000002',
  'JAG Properties':     '00000000-0000-0000-0001-000000000003',
  'JAG Entertainment':  '00000000-0000-0000-0001-000000000004',
  'JAG Finance':        '00000000-0000-0000-0001-000000000005',
  'Personal — Robert':  '00000000-0000-0000-0001-000000000008',
  'Personal — Phillip': '00000000-0000-0000-0001-000000000010',
  'Personal — Brian':   '00000000-0000-0000-0001-000000000011',
}

function VehicleDisposalTab({ vehicle }: { vehicle: Vehicle }) {
  const qc = useQueryClient()
  const [form, setForm] = useState({ disposal_type: 'SALE', disposal_date: new Date().toISOString().slice(0, 10), sale_price_ttd: '', buyer_name: '', final_mileage_km: String(vehicle.current_mileage_km ?? ''), notes: '' })
  const [glForm, setGlForm] = useState({ vehicle_asset_gl_account_id: '', proceeds_gl_account_id: '', gain_loss_gl_account_id: '' })
  const [showGl, setShowGl] = useState(false)
  const [saving, setSaving] = useState(false)
  const [err, setErr] = useState('')
  const set = (k: string) => (e: React.ChangeEvent<HTMLInputElement | HTMLSelectElement | HTMLTextAreaElement>) => setForm(f => ({ ...f, [k]: e.target.value }))
  const setGl = (k: string) => (e: React.ChangeEvent<HTMLSelectElement>) => setGlForm(f => ({ ...f, [k]: e.target.value }))

  const ownerEntityId = vehicle.owner_entity ? VEH_OWNER_ENTITY_MAP[vehicle.owner_entity] : undefined

  const { data: disposal, isLoading } = useQuery<VehicleDisposal>({
    queryKey: ['vms-disposal', vehicle.id],
    queryFn: () => imsApi.getDisposal(vehicle.id),
    retry: false,
  })

  const { data: glAccounts = [] } = useQuery<GlAccount[]>({
    queryKey: ['gl-accounts-disposal', ownerEntityId],
    queryFn: () => glApi.getAccounts({ owner_entity_id: ownerEntityId, is_active: 'true' }),
    enabled: !!ownerEntityId && showGl,
    staleTime: 60_000,
  })

  const submit = async () => {
    if (form.disposal_type === 'SALE' && !form.sale_price_ttd) { setErr('Sale price required for SALE disposal.'); return }
    if (showGl && !glForm.vehicle_asset_gl_account_id) { setErr('Select a Vehicle Asset account to post to GL, or disable GL posting.'); return }
    if (showGl && form.disposal_type === 'SALE' && !glForm.proceeds_gl_account_id) { setErr('Select a Proceeds account for SALE disposal GL entry.'); return }
    setSaving(true); setErr('')
    try {
      await imsApi.disposeVehicle(vehicle.id, {
        disposal_type: form.disposal_type, disposal_date: form.disposal_date,
        sale_price_ttd: form.sale_price_ttd ? Number(form.sale_price_ttd) : undefined,
        buyer_name: form.buyer_name || undefined,
        final_mileage_km: form.final_mileage_km ? Number(form.final_mileage_km) : undefined,
        notes: form.notes || undefined,
        ...(showGl && glForm.vehicle_asset_gl_account_id ? {
          vehicle_asset_gl_account_id: glForm.vehicle_asset_gl_account_id,
          proceeds_gl_account_id: glForm.proceeds_gl_account_id || undefined,
          gain_gl_account_id: glForm.gain_loss_gl_account_id || undefined,
          loss_gl_account_id: glForm.gain_loss_gl_account_id || undefined,
        } : {}),
      })
      qc.invalidateQueries({ queryKey: ['vms-disposal', vehicle.id] })
      qc.invalidateQueries({ queryKey: ['ims-vehicles'] })
    } catch (e) { setErr((e as Error).message); setSaving(false) }
  }

  if (isLoading) return <div className="flex items-center justify-center h-32 text-slate-400 text-sm">Loading…</div>

  if (disposal) {
    const gl = disposal.gain_loss_ttd ? Number(disposal.gain_loss_ttd) : null
    return (
      <div className="p-4 space-y-4">
        <div className="px-3 py-2 bg-slate-700/50 border border-slate-600 rounded text-sm text-slate-300">
          Vehicle marked as <strong className="text-red-400">DISPOSED</strong>
        </div>
        <div className="grid grid-cols-2 gap-3">
          {([
            { key: 'type',   label: 'Disposal Type',    value: disposal.disposal_type },
            { key: 'date',   label: 'Disposal Date',    value: fmtDateOnly(disposal.disposal_date) },
            { key: 'cost',   label: 'Cost at Disposal', value: fmtTTDv(disposal.cost_at_disposal) },
            { key: 'dep',    label: 'Accumulated Dep',  value: fmtTTDv(disposal.accumulated_dep) },
            { key: 'nbv',    label: 'Net Book Value',   value: fmtTTDv(disposal.nbv_at_disposal) },
            { key: 'sale',   label: 'Sale Price',       value: disposal.sale_price_ttd ? fmtTTDv(disposal.sale_price_ttd) : '—' },
          ] as { key: string; label: string; value: string }[]).map(r => (
            <div key={r.key}>
              <p className="text-xs text-slate-400">{r.label}</p>
              <p className="text-sm text-white font-medium">{r.value}</p>
            </div>
          ))}
        </div>
        {gl !== null && (
          <div className={`px-3 py-2 rounded border text-sm font-medium ${gl >= 0 ? 'bg-green-900/30 border-green-700 text-green-300' : 'bg-red-900/30 border-red-700 text-red-300'}`}>
            {gl >= 0 ? `Gain on disposal: ${fmtTTDv(String(gl))}` : `Loss on disposal: ${fmtTTDv(String(Math.abs(gl)))}`}
          </div>
        )}
        {disposal.buyer_name && <p className="text-xs text-slate-400">Buyer: <span className="text-slate-300">{disposal.buyer_name}</span></p>}
        {disposal.notes && <p className="text-xs text-slate-500 italic">{disposal.notes}</p>}
        {disposal.journal_entry_id
          ? <p className="text-xs text-green-400">GL journal entry posted ✓</p>
          : <p className="text-xs text-slate-500">No GL entry posted — accounts were not provided at disposal time.</p>
        }
      </div>
    )
  }

  if (vehicle.status === 'DISPOSED') {
    return <div className="flex items-center justify-center h-32 text-slate-500 text-sm">Vehicle is disposed — no record found.</div>
  }

  return (
    <div className="p-4 space-y-4">
      <div className="px-3 py-2 bg-orange-900/30 border border-orange-700 rounded text-sm text-orange-300">
        Disposing a vehicle is irreversible. The vehicle will be marked DISPOSED, a stock movement written, and it will be removed from the active fleet.
      </div>

      <div className="space-y-3">
        <div className="grid grid-cols-2 gap-3">
          <div>
            <label className="block text-xs text-slate-400 mb-1">Disposal Type *</label>
            <select value={form.disposal_type} onChange={set('disposal_type')} className={cls}>
              <option value="SALE">Sale</option>
              <option value="WRITE_OFF">Write-Off</option>
              <option value="TRANSFER">Transfer</option>
            </select>
          </div>
          <div>
            <label className="block text-xs text-slate-400 mb-1">Disposal Date *</label>
            <input type="date" value={form.disposal_date} onChange={set('disposal_date')} className={cls} />
          </div>
        </div>

        {form.disposal_type === 'SALE' && (
          <div className="grid grid-cols-2 gap-3">
            <div>
              <label className="block text-xs text-slate-400 mb-1">Sale Price (TTD) *</label>
              <input type="number" min="0" step="0.01" value={form.sale_price_ttd} onChange={set('sale_price_ttd')} className={cls} placeholder="0.00" />
            </div>
            <div>
              <label className="block text-xs text-slate-400 mb-1">Buyer Name</label>
              <input value={form.buyer_name} onChange={set('buyer_name')} className={cls} />
            </div>
          </div>
        )}

        <div>
          <label className="block text-xs text-slate-400 mb-1">Final Mileage (km)</label>
          <input type="number" min="0" value={form.final_mileage_km} onChange={set('final_mileage_km')} className={cls} />
        </div>

        <div>
          <label className="block text-xs text-slate-400 mb-1">Notes</label>
          <textarea value={form.notes} onChange={set('notes')} rows={2} className={`${cls} resize-none`} />
        </div>

        {/* Optional GL posting section */}
        {form.disposal_type !== 'TRANSFER' && ownerEntityId && (
          <div className="border border-slate-700 rounded-lg overflow-hidden">
            <button type="button" onClick={() => setShowGl(v => !v)}
              className="w-full px-3 py-2 flex items-center justify-between bg-slate-800 hover:bg-slate-700/60 text-sm text-slate-300 transition-colors">
              <span>Post to Finance Ledger (optional)</span>
              <span className="text-slate-500 text-xs">{showGl ? '▲ hide' : '▼ expand'}</span>
            </button>
            {showGl && (
              <div className="p-3 space-y-3 bg-slate-800/40">
                <p className="text-xs text-slate-400">Providing GL accounts will post a balanced journal entry to Finance. Accumulated depreciation is pulled from the depreciation schedule automatically.</p>
                <div>
                  <label className="block text-xs text-slate-400 mb-1">Vehicle Asset Account *</label>
                  <select value={glForm.vehicle_asset_gl_account_id} onChange={setGl('vehicle_asset_gl_account_id')} className={cls}>
                    <option value="">— select account —</option>
                    {glAccounts.filter(a => a.account_type === 'ASSET').map(a => (
                      <option key={a.id} value={a.id}>{a.account_code} — {a.account_name}</option>
                    ))}
                  </select>
                </div>
                {form.disposal_type === 'SALE' && (
                  <div>
                    <label className="block text-xs text-slate-400 mb-1">Proceeds / Cash Account *</label>
                    <select value={glForm.proceeds_gl_account_id} onChange={setGl('proceeds_gl_account_id')} className={cls}>
                      <option value="">— select account —</option>
                      {glAccounts.filter(a => a.account_type === 'ASSET').map(a => (
                        <option key={a.id} value={a.id}>{a.account_code} — {a.account_name}</option>
                      ))}
                    </select>
                  </div>
                )}
                <div>
                  <label className="block text-xs text-slate-400 mb-1">Gain / Loss Account (optional)</label>
                  <select value={glForm.gain_loss_gl_account_id} onChange={setGl('gain_loss_gl_account_id')} className={cls}>
                    <option value="">— none (omit gain/loss line) —</option>
                    {glAccounts.filter(a => a.account_type === 'OTHER_INCOME' || a.account_type === 'OTHER_EXPENSE' || a.account_type === 'REVENUE' || a.account_type === 'EXPENSE').map(a => (
                      <option key={a.id} value={a.id}>{a.account_code} — {a.account_name}</option>
                    ))}
                  </select>
                </div>
              </div>
            )}
          </div>
        )}

        {err && <p className="text-red-400 text-xs">{err}</p>}

        <button onClick={submit} disabled={saving}
          className="w-full py-2 bg-red-700 hover:bg-red-600 disabled:opacity-50 text-white text-sm rounded-lg transition-colors">
          {saving ? 'Processing…' : `Dispose Vehicle — ${form.disposal_type}`}
        </button>
      </div>
    </div>
  )
}

// ── VMS: Vehicle Insurance Tab ────────────────────────────────────────────────


const ENTITY_MAP: Record<string, string> = {
  'JAG Holdings':      '00000000-0000-0000-0001-000000000001',
  'JABCO':             '00000000-0000-0000-0001-000000000002',
  'JAG Properties':    '00000000-0000-0000-0001-000000000003',
  'JAG Entertainment': '00000000-0000-0000-0001-000000000004',
  'JAG Finance':       '00000000-0000-0000-0001-000000000005',
  'DragonBridge':      '00000000-0000-0000-0001-000000000006',
  'Personal — Robert': '00000000-0000-0000-0001-000000000008',
  'Personal — Brian':  '00000000-0000-0000-0001-000000000011',
  'Personal — Phillip':'00000000-0000-0000-0001-000000000010',
}

function VehicleInsuranceTab({ vehicleId, ownerEntity }: { vehicleId: string; ownerEntity: string }) {
  const qc = useQueryClient()
  const [showAdd, setShowAdd] = useState(false)
  const [form, setForm] = useState({
    policy_type: 'VEHICLE' as string, sub_type: '',
    policy_number: '', insurer_name: '', broker_name: '',
    coverage_amount: '', premium_amount: '', premium_frequency: 'ANNUAL',
    start_date: '', expiry_date: '', notes: '',
  })
  const set = (k: string) => (e: React.ChangeEvent<HTMLInputElement | HTMLSelectElement | HTMLTextAreaElement>) =>
    setForm(f => ({ ...f, [k]: e.target.value }))
  const qk = ['finance', 'insurance', 'policies', 'vehicle', vehicleId]

  const { data: policies = [], isLoading } = useQuery({
    queryKey: qk,
    queryFn: () => financeApi.getPolicies({ insured_asset_ref: vehicleId }),
  })

  const [saveError, setSaveError] = useState<string | null>(null)
  const [isSaving, setIsSaving] = useState(false)

  const handleSave = async () => {
    setSaveError(null)
    setIsSaving(true)
    try {
      await financeApi.createPolicy({
        owner_entity_id: ENTITY_MAP[ownerEntity] ?? '00000000-0000-0000-0001-000000000001',
        policy_type: form.policy_type as Parameters<typeof financeApi.createPolicy>[0]['policy_type'],
        sub_type: form.sub_type || undefined,
        insured_asset_type: 'VEHICLE' as const,
        insured_asset_ref: vehicleId,
        policy_number: form.policy_number || `VEH-${Date.now()}`,
        insurer_name: form.insurer_name,
        broker_name: form.broker_name || undefined,
        coverage_amount: parseFloat(form.coverage_amount) || 1,
        coverage_amount_ttd: parseFloat(form.coverage_amount) || 1,
        currency: 'TTD',
        premium_amount: parseFloat(form.premium_amount) || 1,
        premium_amount_ttd: parseFloat(form.premium_amount) || 1,
        premium_frequency: form.premium_frequency as Parameters<typeof financeApi.createPolicy>[0]['premium_frequency'],
        start_date: form.start_date || new Date().toISOString().slice(0,10),
        expiry_date: form.expiry_date || new Date(Date.now() + 365*24*60*60*1000).toISOString().slice(0,10),
        renewal_alert_days: 30,
        notes: form.notes || undefined,
      })
      void qc.invalidateQueries({ queryKey: qk })
      setShowAdd(false)
      setForm(f => ({ ...f, policy_number:'', insurer_name:'', broker_name:'', coverage_amount:'', premium_amount:'', start_date:'', expiry_date:'', notes:'' }))
    } catch (e: unknown) {
      setSaveError(e instanceof Error ? e.message : 'Save failed — check all required fields.')
    } finally {
      setIsSaving(false)
    }
  }

  const fmtDate = (d: string | null) => {
    if (!d) return '—'
    const [y, m, day] = d.slice(0, 10).split('-').map(Number)
    return new Date(y, m - 1, day).toLocaleDateString('en-TT')
  }
  const fmtMoney = (v: string) => `$${parseFloat(v).toLocaleString('en-TT', { minimumFractionDigits: 2 })}`

  return (
    <div className="h-full overflow-y-auto p-5 space-y-4">
      <div className="flex justify-end">
        <button onClick={() => setShowAdd(s => !s)}
          className="text-xs px-3 py-1.5 bg-orange-700 hover:bg-orange-600 text-white rounded-lg transition-colors">
          {showAdd ? 'Cancel' : '+ Add Policy'}
        </button>
      </div>

      {showAdd && (
        <div className="bg-slate-700/50 rounded-lg p-4 border border-slate-600 space-y-3">
          <div className="grid grid-cols-2 gap-3">
            <div>
              <label className="block text-xs text-slate-400 mb-1">Type *</label>
              <select value={form.policy_type} onChange={set('policy_type')} className="w-full bg-slate-700 border border-slate-600 rounded px-3 py-1.5 text-sm text-slate-100 focus:outline-none">
                {['VEHICLE','COMPREHENSIVE','LIABILITY','THIRD_PARTY','OTHER'].map(tp => <option key={tp} value={tp}>{tp.replace('_',' ')}</option>)}
              </select>
            </div>
            <div>
              <label className="block text-xs text-slate-400 mb-1">Sub-type</label>
              <input value={form.sub_type} onChange={set('sub_type')} className="w-full bg-slate-700 border border-slate-600 rounded px-3 py-1.5 text-sm text-slate-100 focus:outline-none" placeholder="e.g. Comprehensive, TWOC" />
            </div>
          </div>
          <div className="grid grid-cols-2 gap-3">
            <div>
              <label className="block text-xs text-slate-400 mb-1">Insurer *</label>
              <input value={form.insurer_name} onChange={set('insurer_name')} className="w-full bg-slate-700 border border-slate-600 rounded px-3 py-1.5 text-sm text-slate-100 focus:outline-none" />
            </div>
            <div>
              <label className="block text-xs text-slate-400 mb-1">Policy Number</label>
              <input value={form.policy_number} onChange={set('policy_number')} className="w-full bg-slate-700 border border-slate-600 rounded px-3 py-1.5 text-sm text-slate-100 focus:outline-none" />
            </div>
          </div>
          <div className="grid grid-cols-3 gap-3">
            <div>
              <label className="block text-xs text-slate-400 mb-1">Coverage (TTD)</label>
              <input type="number" min="0" step="0.01" value={form.coverage_amount} onChange={set('coverage_amount')} className="w-full bg-slate-700 border border-slate-600 rounded px-3 py-1.5 text-sm text-slate-100 focus:outline-none" />
            </div>
            <div>
              <label className="block text-xs text-slate-400 mb-1">Premium (TTD)</label>
              <input type="number" min="0" step="0.01" value={form.premium_amount} onChange={set('premium_amount')} className="w-full bg-slate-700 border border-slate-600 rounded px-3 py-1.5 text-sm text-slate-100 focus:outline-none" />
            </div>
            <div>
              <label className="block text-xs text-slate-400 mb-1">Frequency</label>
              <select value={form.premium_frequency} onChange={set('premium_frequency')} className="w-full bg-slate-700 border border-slate-600 rounded px-3 py-1.5 text-sm text-slate-100 focus:outline-none">
                {['MONTHLY','QUARTERLY','SEMI_ANNUAL','ANNUAL','ONE_OFF'].map(f => <option key={f} value={f}>{f}</option>)}
              </select>
            </div>
          </div>
          <div className="grid grid-cols-2 gap-3">
            <div>
              <label className="block text-xs text-slate-400 mb-1">Start Date</label>
              <input type="date" value={form.start_date} onChange={set('start_date')} className="w-full bg-slate-700 border border-slate-600 rounded px-3 py-1.5 text-sm text-slate-100 focus:outline-none" />
            </div>
            <div>
              <label className="block text-xs text-slate-400 mb-1">Expiry Date</label>
              <input type="date" value={form.expiry_date} onChange={set('expiry_date')} className="w-full bg-slate-700 border border-slate-600 rounded px-3 py-1.5 text-sm text-slate-100 focus:outline-none" />
            </div>
          </div>
          {saveError && <p className="text-red-400 text-xs rounded bg-red-900/30 border border-red-700 px-3 py-2">{saveError}</p>}
          <div className="flex justify-end">
            <button onClick={() => void handleSave()} disabled={!form.insurer_name || isSaving}
              className="px-4 py-2 bg-orange-700 hover:bg-orange-600 disabled:opacity-50 text-white text-sm rounded-lg transition-colors">
              {isSaving ? 'Saving…' : 'Save Policy'}
            </button>
          </div>
        </div>
      )}

      {isLoading && <p className="text-slate-500 text-sm">Loading…</p>}
      {!isLoading && policies.length === 0 && !showAdd && (
        <p className="text-slate-500 text-sm text-center py-8">No insurance policies linked to this vehicle.</p>
      )}
      {(policies as InsurancePolicy[]).map(p => {
        const days = Math.ceil((new Date(p.expiry_date).getTime() - Date.now()) / 86_400_000)
        const expiring = days < 30
        const expired = days < 0
        return (
          <div key={p.id} className="bg-slate-700/40 rounded-lg p-4 border border-slate-600">
            <div className="flex items-start justify-between gap-3">
              <div>
                <div className="flex items-center gap-2 flex-wrap">
                  <span className="font-medium text-slate-100 text-sm">{p.insurer_name}</span>
                  <span className="text-xs px-1.5 py-0.5 rounded bg-slate-600 text-slate-300">
                    {p.policy_type.replace('_', ' ')}{p.sub_type ? ` — ${p.sub_type}` : ''}
                  </span>
                  {!p.is_active && <span className="text-xs text-slate-500">Inactive</span>}
                  {p.is_active && expired && <span className="text-xs px-1.5 py-0.5 rounded bg-red-900 text-red-300">EXPIRED</span>}
                  {p.is_active && !expired && expiring && <span className="text-xs px-1.5 py-0.5 rounded bg-orange-900 text-orange-300">Expiring soon</span>}
                </div>
                {p.policy_number && <p className="text-xs text-slate-400 font-mono mt-0.5">{p.policy_number}</p>}
                <div className="grid grid-cols-2 gap-x-6 mt-2 text-xs text-slate-400">
                  <span>Coverage: <span className="text-slate-200">{fmtMoney(p.coverage_amount_ttd)}</span></span>
                  <span>Premium: <span className="text-slate-200">{fmtMoney(p.premium_amount_ttd)}/{p.premium_frequency.toLowerCase()}</span></span>
                  <span>From: <span className="text-slate-200">{fmtDate(p.start_date)}</span></span>
                  <span className={expired ? 'text-red-400' : expiring ? 'text-orange-400' : ''}>
                    Expires: <span className="text-slate-200">{fmtDate(p.expiry_date)}</span>
                    {p.is_active && ` (${expired ? 'EXPIRED' : `${days}d`})`}
                  </span>
                </div>
                {p.notes && <p className="text-xs text-slate-500 mt-1">{p.notes}</p>}
              </div>
            </div>
          </div>
        )
      })}
    </div>
  )
}

// ── VMS: Manage Modal (container) ─────────────────────────────────────────────

type VmsTab = 'photos' | 'maintenance' | 'service-log' | 'fuel-costs' | 'compliance' | 'insurance' | 'disposal' | 'gps'

function VehiclePhotosTab({ itemId }: { itemId: string }) {
  const { t } = useTranslation()
  const qc = useQueryClient()
  const inputRef = useRef<HTMLInputElement>(null)
  const [uploading, setUploading] = useState(false)
  const [lightboxIndex, setLightboxIndex] = useState<number | null>(null)

  const { data: photos = [], isLoading } = useQuery({
    queryKey: ['item-photos', itemId],
    queryFn: () => imsApi.getPhotos(itemId),
  })

  const handleUpload = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const files = Array.from(e.target.files ?? [])
    if (files.length === 0) return
    setUploading(true)
    let wasEmpty = photos.length === 0
    try {
      for (const file of files) {
        await imsApi.uploadPhoto(itemId, file, wasEmpty)
        wasEmpty = false
      }
    } finally {
      qc.invalidateQueries({ queryKey: ['item-photos', itemId] })
      setUploading(false)
      if (inputRef.current) inputRef.current.value = ''
    }
  }

  const handleDelete = async (photoId: string) => {
    await imsApi.deletePhoto(itemId, photoId)
    qc.invalidateQueries({ queryKey: ['item-photos', itemId] })
  }

  if (isLoading) return <div className="flex items-center justify-center h-32 text-slate-400 text-sm">{t('common.loading')}</div>

  return (
    <div className="p-4 overflow-auto h-full">
      <div className="flex items-center justify-between mb-4">
        <p className="text-slate-400 text-sm">{photos.length} {photos.length === 1 ? t('inv.photo') : t('inv.photoCount_other', { count: photos.length })}</p>
        <label className={`cursor-pointer px-3 py-1.5 bg-orange-600 hover:bg-orange-500 text-white text-xs rounded-lg transition-colors ${uploading ? 'opacity-50 pointer-events-none' : ''}`}>
          {uploading ? t('inv.uploading') : `+ ${t('inv.addPhoto')}`}
          <input ref={inputRef} type="file" accept="image/*" multiple className="hidden" onChange={handleUpload} />
        </label>
      </div>
      {photos.length === 0 ? (
        <div className="flex items-center justify-center h-40 border-2 border-dashed border-slate-600 rounded-lg text-slate-500 text-sm">
          {t('inv.noPhotos', 'No photos yet')}
        </div>
      ) : (
        <div className="grid grid-cols-2 sm:grid-cols-3 gap-3">
          {photos.map((photo, i) => (
            <div
              key={photo.id}
              className="relative group rounded-lg overflow-hidden border border-slate-700 bg-slate-900 aspect-video cursor-pointer"
              onClick={() => setLightboxIndex(i)}
            >
              <AuthedImg
                path={imsApi.photoDownloadUrl(itemId, photo.id)}
                alt=""
                className="w-full h-full object-cover"
              />
              {photo.is_primary && (
                <span className="absolute top-1 left-1 px-1.5 py-0.5 bg-orange-600 text-white text-xs rounded">Primary</span>
              )}
              <button
                onClick={(e) => { e.stopPropagation(); handleDelete(photo.id) }}
                className="absolute top-1 right-1 w-6 h-6 bg-red-700 hover:bg-red-600 text-white text-xs rounded opacity-0 group-hover:opacity-100 transition-opacity flex items-center justify-center"
              >×</button>
            </div>
          ))}
        </div>
      )}

      {lightboxIndex !== null && (
        <PhotoLightbox
          paths={photos.map(p => imsApi.photoDownloadUrl(itemId, p.id))}
          index={lightboxIndex}
          onClose={() => setLightboxIndex(null)}
          onIndexChange={setLightboxIndex}
        />
      )}
    </div>
  )
}

function VehicleManageModal({ vehicle, onClose, initialTab }: { vehicle: Vehicle; onClose: () => void; initialTab?: VmsTab }) {
  const [tab, setTab] = useState<VmsTab>(initialTab ?? 'photos')
  const isDisposed = vehicle.status === 'DISPOSED'

  const tabs: { key: VmsTab; label: string }[] = [
    { key: 'photos',      label: '📷 Photos' },
    { key: 'maintenance', label: 'Maintenance' },
    { key: 'service-log', label: 'Service Log' },
    { key: 'fuel-costs',  label: 'Fuel & Costs' },
    { key: 'compliance',  label: 'Compliance' },
    { key: 'insurance',   label: '🛡 Insurance' },
    { key: 'gps',         label: '📍 GPS' },
    { key: 'disposal',    label: isDisposed ? 'Disposal Record' : 'Dispose' },
  ]

  return (
    <div className="fixed inset-0 bg-black/70 flex items-center justify-center z-[60] p-2 sm:p-4">
      <div className="bg-slate-800 border border-slate-700 rounded-xl w-full max-w-4xl shadow-2xl flex flex-col" style={{ height: '90vh' }}>
        {/* Header */}
        <div className="flex items-center justify-between px-5 py-4 border-b border-slate-700 flex-shrink-0">
          <div>
            <h2 className="text-white font-semibold">{vehicle.registration_number} — {vehicle.make} {vehicle.model}</h2>
            <p className="text-slate-400 text-xs mt-0.5">{vehicle.owner_entity ?? vehicle.fleet_type} · {vehicle.year} · {vehicle.item_condition}{isDisposed ? ' · DISPOSED' : ''}</p>
          </div>
          <button onClick={onClose} className="text-slate-400 hover:text-white text-xl leading-none">&times;</button>
        </div>

        {/* Tabs */}
        <div className="flex border-b border-slate-700 px-5 flex-shrink-0 overflow-x-auto">
          {tabs.map(({ key, label }) => (
            <button key={key} onClick={() => setTab(key)}
              className={`py-2.5 px-4 text-sm font-medium border-b-2 -mb-px transition-colors whitespace-nowrap ${
                tab === key ? 'border-orange-500 text-orange-400' : 'border-transparent text-slate-400 hover:text-white'
              }`}>
              {label}
            </button>
          ))}
        </div>

        {/* Content */}
        <div className="flex-1 overflow-hidden">
          {tab === 'photos'      && <VehiclePhotosTab      itemId={vehicle.item_id} />}
          {tab === 'maintenance' && <VehicleMaintenanceTab vehicleId={vehicle.id} />}
          {tab === 'service-log' && <VehicleServiceLogTab  vehicle={vehicle} />}
          {tab === 'fuel-costs'  && <VehicleFuelCostsTab   vehicle={vehicle} />}
          {tab === 'compliance'  && <VehicleComplianceTab  vehicleId={vehicle.id} />}
          {tab === 'insurance'   && <VehicleInsuranceTab   vehicleId={vehicle.id} ownerEntity={vehicle.owner_entity ?? vehicle.fleet_type ?? ''} />}
          {tab === 'gps'         && <VehicleGpsTab         vehicleId={vehicle.id} registration={vehicle.registration_number} />}
          {tab === 'disposal'    && <VehicleDisposalTab    vehicle={vehicle} />}
        </div>
      </div>
    </div>
  )
}

// ── Movements Tab ─────────────────────────────────────────────────────────────

function MovementsTab() {
  const { t } = useTranslation()
  const [movType, setMovType] = useState('')
  const [page, setPage] = useState(1)

  const { data, isLoading } = useQuery({
    queryKey: ['ims-movements', movType, page],
    queryFn: () => imsApi.getMovements({
      movement_type: movType || undefined,
      page,
      limit: 30,
    }),
  })

  const movements = data?.movements ?? []
  const pagination = data?.pagination

  return (
    <div className="flex flex-col h-full">
      {/* Filter */}
      <div className="px-4 py-3 border-b border-slate-700 flex items-center gap-2">
        <label className="text-slate-400 text-xs">{t('inv.typeLbl')}</label>
        <select
          value={movType}
          onChange={e => { setMovType(e.target.value); setPage(1) }}
          className="bg-slate-700 border border-slate-600 rounded px-2 py-1.5 text-white text-xs"
        >
          <option value="">{t('common.all')}</option>
          {(['RECEIVE','RETURN','TRANSFER','ADJUSTMENT','CONSUME','DISPOSAL','SALE'] as const).map(mt => (
            <option key={mt} value={mt}>{mt}</option>
          ))}
        </select>
      </div>

      {/* List */}
      <div className="flex-1 overflow-y-auto divide-y divide-slate-700/50">
        {isLoading && (
          <div className="flex items-center justify-center h-32 text-slate-400 text-sm">{t('common.loading')}</div>
        )}
        {!isLoading && movements.length === 0 && (
          <div className="flex items-center justify-center h-32 text-slate-500 text-sm">{t('inv.noMovements')}</div>
        )}
        {movements.map(m => (
          <div key={m.id} className="px-4 py-3 hover:bg-slate-700/20 transition-colors">
            <div className="flex items-start justify-between gap-4">
              <div className="flex items-center gap-2 min-w-0">
                <span className={`px-2 py-0.5 rounded text-xs font-medium shrink-0 ${MOVEMENT_STYLES[m.movement_type]}`}>
                  {m.movement_type}
                </span>
                <p className="text-white text-sm truncate">{m.item_name}</p>
                {m.sku && <span className="text-slate-500 text-xs shrink-0">{m.sku}</span>}
              </div>
              <div className="text-right shrink-0">
                <p className={`text-sm font-medium ${['CONSUME','DISPOSAL','SALE'].includes(m.movement_type) ? 'text-red-400' : 'text-green-400'}`}>
                  {['CONSUME','DISPOSAL','SALE'].includes(m.movement_type) ? '−' : '+'}{m.quantity}
                </p>
                <p className="text-slate-400 text-xs">{fmtDateTime(m.created_at)}</p>
              </div>
            </div>
            <div className="flex items-center gap-3 mt-1 text-xs text-slate-500">
              {m.from_location_name && <span>{t('inv.fromLbl')} {m.from_location_name}</span>}
              {m.to_location_name && <span>{t('inv.toLbl')} {m.to_location_name}</span>}
              {m.sale_price && <span>{t('inv.saleLbl')} {fmtMoney(m.sale_price)}/unit{m.customer_name ? ` · ${m.customer_name}` : ''}</span>}
              {m.notes && <span className="truncate">{m.notes}</span>}
            </div>
          </div>
        ))}
      </div>

      {pagination && pagination.pages > 1 && (
        <div className="flex items-center justify-between px-4 py-2 border-t border-slate-700 text-xs text-slate-400">
          <span>{t('inv.movementsPagination', { total: pagination.total, page: pagination.page, pages: pagination.pages })}</span>
          <div className="flex gap-1">
            <button onClick={() => setPage(p => Math.max(1, p - 1))} disabled={page === 1} className="px-2 py-1 rounded bg-slate-700 disabled:opacity-40">‹</button>
            <button onClick={() => setPage(p => Math.min(pagination.pages, p + 1))} disabled={page === pagination.pages} className="px-2 py-1 rounded bg-slate-700 disabled:opacity-40">›</button>
          </div>
        </div>
      )}
    </div>
  )
}

// ── Valuation Tab ─────────────────────────────────────────────────────────────

const fmtTTD = (v: number) =>
  `TTD ${new Intl.NumberFormat('en-TT', { minimumFractionDigits: 2, maximumFractionDigits: 2 }).format(v)}`

function ValuationTab() {
  const { t } = useTranslation()
  const { data, isLoading } = useQuery({
    queryKey: ['ims-valuation'],
    queryFn: imsApi.getValuation,
  })

  if (isLoading) return <div className="flex items-center justify-center h-32 text-slate-400 text-sm">{t('common.loading')}</div>
  if (!data) return null

  const { summary, by_location, by_category } = data

  return (
    <div className="flex flex-col h-full overflow-y-auto p-4 space-y-6">
      {/* Summary cards */}
      <div className="grid grid-cols-2 lg:grid-cols-5 gap-3">
        {([
          { key: 'totalItems',  label: t('inv.totalItems'),  value: summary.total_items.toLocaleString() },
          { key: 'lowStock',    label: t('inv.lowStock'),    value: summary.low_stock_count.toLocaleString(),    red: summary.low_stock_count > 0 },
          { key: 'outOfStock',  label: t('inv.outOfStock'),  value: summary.out_of_stock_count.toLocaleString(), red: summary.out_of_stock_count > 0 },
          { key: 'stockValue',  label: t('inv.stockValue'),  value: fmtTTD(summary.total_stock_value) },
          { key: 'assetValue',  label: t('inv.assetValue'),  value: fmtTTD(summary.total_asset_value) },
        ] as { key: string; label: string; value: string; red?: boolean }[]).map(({ key, label, value, red }) => (
          <div key={key} className="bg-slate-700/50 rounded-lg p-3 text-center">
            <p className={`text-xl font-bold ${red ? 'text-orange-400' : 'text-white'}`}>{value}</p>
            <p className="text-xs text-slate-400 mt-1">{label}</p>
          </div>
        ))}
      </div>

      <div className="grid grid-cols-1 lg:grid-cols-2 gap-6">
        {/* By location */}
        <div>
          <h3 className="text-sm font-medium text-slate-300 mb-3">{t('inv.valueByLocation')}</h3>
          <div className="overflow-x-auto">
          <table className="w-full text-sm">
            <thead>
              <tr className="text-slate-400 text-xs border-b border-slate-700">
                <th className="text-left py-1.5">{t('inv.colLocation')}</th>
                <th className="text-right py-1.5">{t('inv.colItems')}</th>
                <th className="text-right py-1.5">{t('inv.colValueHeader')}</th>
              </tr>
            </thead>
            <tbody>
              {by_location.map(r => (
                <tr key={r.location_code} className="border-b border-slate-700/40">
                  <td className="py-2 text-white">{r.location_code} · {r.location_name}</td>
                  <td className="py-2 text-right text-slate-400">{r.item_count}</td>
                  <td className="py-2 text-right text-slate-300">{fmtTTD(Number(r.total_value))}</td>
                </tr>
              ))}
            </tbody>
          </table>
          </div>
        </div>

        {/* By category */}
        <div>
          <h3 className="text-sm font-medium text-slate-300 mb-3">{t('inv.valueByCategory')}</h3>
          <div className="overflow-x-auto">
          <table className="w-full text-sm">
            <thead>
              <tr className="text-slate-400 text-xs border-b border-slate-700">
                <th className="text-left py-1.5">{t('inv.colCategory')}</th>
                <th className="text-right py-1.5">{t('inv.colItems')}</th>
                <th className="text-right py-1.5">{t('inv.colValueHeader')}</th>
              </tr>
            </thead>
            <tbody>
              {by_category.map(r => (
                <tr key={r.category_name} className="border-b border-slate-700/40">
                  <td className="py-2 text-white">{r.category_name}</td>
                  <td className="py-2 text-right text-slate-400">{r.item_count}</td>
                  <td className="py-2 text-right text-slate-300">{fmtTTD(Number(r.total_value))}</td>
                </tr>
              ))}
            </tbody>
          </table>
          </div>
        </div>
      </div>
    </div>
  )
}

// ── Low Stock Tab ─────────────────────────────────────────────────────────────

function LowStockTab() {
  const { t } = useTranslation()
  const { data: items = [], isLoading } = useQuery({
    queryKey: ['ims-low-stock'],
    queryFn: imsApi.getLowStock,
  })

  return (
    <div className="flex flex-col h-full">
      <div className="px-4 py-3 border-b border-slate-700 flex items-center gap-3">
        <span className="text-orange-400 font-medium text-sm">{t('inv.lowStockCount', { count: items.length })}</span>
      </div>
      <div className="flex-1 overflow-auto">
        {isLoading && (
          <div className="flex items-center justify-center h-32 text-slate-400 text-sm">{t('common.loading')}</div>
        )}
        {!isLoading && items.length === 0 && (
          <div className="flex items-center justify-center h-32 text-slate-500 text-sm">{t('inv.allSufficient')}</div>
        )}
        {items.length > 0 && (
          <div className="overflow-x-auto">
          <table className="w-full text-sm">
            <thead className="text-slate-400 text-xs uppercase tracking-wide border-b border-slate-700 sticky top-0 bg-slate-800">
              <tr>
                {([
                  ['item',        t('inv.colItem')],
                  ['sku',         t('inv.sku')],
                  ['location',    t('inv.colLocation')],
                  ['category',    t('inv.colCategory')],
                  ['onHand',      t('inv.colOnHand')],
                  ['reorderAt',   t('inv.colReorderAt')],
                  ['deficit',     t('inv.colDeficit')],
                  ['valuePerUnit', t('inv.colValuePerUnit')],
                ] as [string, string][]).map(([key, label]) => (
                  <th key={key} className="px-4 py-2.5 text-left font-medium">{label}</th>
                ))}
              </tr>
            </thead>
            <tbody>
              {items.map(item => {
                const deficit = (item.reorder_point ?? 0) - item.quantity_on_hand
                return (
                  <tr key={item.id} className="border-b border-slate-700/50 hover:bg-slate-700/30 transition-colors">
                    <td className="px-4 py-2.5 text-white font-medium">{item.name}</td>
                    <td className="px-4 py-2.5 text-slate-400 font-mono text-xs">{item.sku ?? '—'}</td>
                    <td className="px-4 py-2.5 text-slate-300 text-xs">{item.location_code} · {item.location_name}</td>
                    <td className="px-4 py-2.5 text-slate-400 text-xs">{item.category_name ?? '—'}</td>
                    <td className={`px-4 py-2.5 font-medium ${item.quantity_on_hand === 0 ? 'text-red-400' : 'text-orange-400'}`}>
                      {item.quantity_on_hand} <span className="text-xs font-normal text-slate-500">{item.unit_of_measure}</span>
                    </td>
                    <td className="px-4 py-2.5 text-slate-300">{item.reorder_point}</td>
                    <td className="px-4 py-2.5 text-red-400 font-medium">{deficit}</td>
                    <td className="px-4 py-2.5 text-slate-300 text-xs">{item.unit_value != null ? `TTD ${item.unit_value.toFixed(2)}` : '—'}</td>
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

// ── Stock Takes Tab ───────────────────────────────────────────────────────────

const ST_STATUS_STYLES: Record<StockTakeStatus, string> = {
  OPEN:       'bg-slate-700   text-slate-300  border border-slate-600',
  COUNTING:   'bg-blue-900/50 text-blue-300   border border-blue-700',
  FINALISED:  'bg-green-900/50 text-green-300  border border-green-700',
  CANCELLED:  'bg-red-900/50  text-red-400    border border-red-800',
}

function StockTakeDetail({ st, onClose }: { st: StockTakeSummary; onClose: () => void }) {
  const qc = useQueryClient()
  const { t } = useTranslation()
  const [edits, setEdits] = useState<Record<string, string>>({})

  const { data: detail, isLoading } = useQuery({
    queryKey: ['ims-st', st.id],
    queryFn: () => imsApi.getStockTake(st.id),
  })

  const { mutate: saveCount, isPending: saving } = useMutation({
    mutationFn: () => {
      const lines = Object.entries(edits)
        .filter(([, v]) => v !== '')
        .map(([line_id, v]) => ({ line_id, counted_qty: Number(v) }))
      return imsApi.countStockTakeLines(st.id, lines)
    },
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ['ims-st', st.id] })
      qc.invalidateQueries({ queryKey: ['ims-stock-takes'] })
      setEdits({})
    },
  })

  const { mutate: finalise, isPending: finalising } = useMutation({
    mutationFn: () => imsApi.finaliseStockTake(st.id, uuidv4()),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ['ims-st', st.id] })
      qc.invalidateQueries({ queryKey: ['ims-stock-takes'] })
      qc.invalidateQueries({ queryKey: ['ims-items'] })
    },
  })

  const lines: StockTakeLine[] = detail?.lines ?? []
  const canEdit     = st.status === 'OPEN' || st.status === 'COUNTING'
  const canFinalise = st.status === 'COUNTING' && lines.some(l => l.counted_qty !== null)
  const hasEdits    = Object.values(edits).some(v => v !== '')

  const variantLines  = lines.filter(l => l.variance !== null && l.variance !== 0)
  const pendingLines  = lines.filter(l => l.counted_qty === null)

  return (
    <div className="flex flex-col h-full">
      <div className="px-5 py-4 border-b border-slate-700 flex items-start justify-between gap-3">
        <div>
          <h2 className="text-white font-semibold">{st.reference}</h2>
          <p className="text-slate-400 text-sm mt-0.5">{st.location_name ?? 'All Locations'}</p>
        </div>
        <div className="flex items-center gap-2 shrink-0">
          {canFinalise && (
            <button onClick={() => finalise()} disabled={finalising}
              className="px-3 py-1.5 text-xs bg-green-700 hover:bg-green-600 disabled:opacity-50 text-white rounded transition-colors">
              {finalising ? t('inv.finalising') : t('inv.finalise')}
            </button>
          )}
          {hasEdits && canEdit && (
            <button onClick={() => saveCount()} disabled={saving}
              className="px-3 py-1.5 text-xs bg-orange-600 hover:bg-orange-500 disabled:opacity-50 text-white rounded transition-colors">
              {saving ? t('common.saving') : t('inv.saveCounts')}
            </button>
          )}
          <button onClick={onClose} className="text-slate-400 hover:text-white text-xl leading-none">&times;</button>
        </div>
      </div>

      <div className="px-5 py-2 border-b border-slate-700 flex gap-4 text-xs text-slate-400">
        <span><span className={`px-2 py-0.5 rounded-full ${ST_STATUS_STYLES[st.status]}`}>{st.status}</span></span>
        <span>{st.counted_count} / {st.line_count} {t('inv.counted')}</span>
        {st.variance_count > 0 && <span className="text-orange-400">{st.variance_count} {t('inv.variances')}</span>}
        {pendingLines.length > 0 && <span className="text-yellow-500">{pendingLines.length} {t('inv.uncounted')}</span>}
      </div>

      <div className="flex-1 overflow-y-auto">
        {isLoading && <div className="flex items-center justify-center h-32 text-slate-400 text-sm">{t('common.loading')}</div>}

        {variantLines.length > 0 && (
          <div className="px-5 pt-3 pb-1">
            <p className="text-xs text-orange-400 font-medium mb-1">{t('inv.variancesTitle')}</p>
          </div>
        )}

        <div className="overflow-x-auto">
        <table className="w-full text-sm">
          <thead className="text-slate-400 text-xs border-b border-slate-700 sticky top-0 bg-slate-800">
            <tr>
              <th className="px-5 py-2 text-left">{t('inv.colItem')}</th>
              <th className="px-3 py-2 text-right">{t('inv.colExpected')}</th>
              <th className="px-3 py-2 text-right">{t('inv.colCounted')}</th>
              <th className="px-3 py-2 text-right">{t('inv.colVariance')}</th>
            </tr>
          </thead>
          <tbody>
            {lines.map(line => {
              const editVal = edits[line.id]
              const counted = editVal !== undefined ? editVal : (line.counted_qty !== null ? String(line.counted_qty) : '')
              const variance = editVal !== undefined
                ? Number(editVal) - line.expected_qty
                : line.variance

              return (
                <tr key={line.id} className={`border-b border-slate-700/40 ${variance !== null && variance !== 0 ? 'bg-orange-950/20' : ''}`}>
                  <td className="px-5 py-2.5">
                    <p className="text-white">{line.item_name}</p>
                    <p className="text-slate-500 text-xs">{line.sku ?? ''} · {line.location_code} · {line.unit_of_measure}</p>
                  </td>
                  <td className="px-3 py-2.5 text-right text-slate-300">{line.expected_qty}</td>
                  <td className="px-3 py-2.5 text-right">
                    {canEdit ? (
                      <input
                        type="number"
                        min="0"
                        step="0.01"
                        value={counted}
                        onChange={e => setEdits(ed => ({ ...ed, [line.id]: e.target.value }))}
                        className="w-20 bg-slate-700 border border-slate-600 rounded px-2 py-1 text-sm text-white text-right"
                        placeholder="—"
                      />
                    ) : (
                      <span className="text-slate-300">{line.counted_qty ?? '—'}</span>
                    )}
                  </td>
                  <td className={`px-3 py-2.5 text-right font-medium ${
                    variance === null ? 'text-slate-500'
                    : variance > 0  ? 'text-green-400'
                    : variance < 0  ? 'text-red-400'
                    : 'text-slate-400'
                  }`}>
                    {variance !== null ? (variance > 0 ? `+${variance}` : variance) : '—'}
                  </td>
                </tr>
              )
            })}
          </tbody>
        </table>
        </div>
      </div>
    </div>
  )
}

function StockTakesTab() {
  const qc = useQueryClient()
  const { t } = useTranslation()
  const [selected, setSelected] = useState<StockTakeSummary | null>(null)
  const { data: takes = [], isLoading } = useQuery({ queryKey: ['ims-stock-takes'], queryFn: imsApi.getStockTakes })

  const { mutate: createTake, isPending: creating } = useMutation({
    mutationFn: () => imsApi.createStockTake({}),
    onSuccess: (data) => {
      qc.invalidateQueries({ queryKey: ['ims-stock-takes'] })
      // Auto-open the new take
      setSelected({ id: data.id, reference: data.reference, status: 'OPEN',
        location_id: null, location_name: null, notes: null,
        line_count: data.line_count, counted_count: 0, variance_count: 0,
        finalised_at: null, last_modified_at: new Date().toISOString(), created_at: new Date().toISOString() })
    },
  })

  return (
    <div className="flex h-full gap-0">
      <div className={`flex flex-col min-w-0 ${selected ? 'hidden lg:flex lg:w-80 lg:shrink-0' : 'flex-1'}`}>
        <div className="px-4 py-3 border-b border-slate-700 flex items-center justify-between">
          <span className="text-slate-400 text-sm">{t('inv.stockTakeCount', { count: takes.length })}</span>
          <button onClick={() => createTake()} disabled={creating}
            className="px-3 py-1.5 bg-orange-600 hover:bg-orange-500 disabled:opacity-50 text-white text-xs rounded-lg transition-colors">
            {creating ? t('inv.creating') : t('inv.newStockTake')}
          </button>
        </div>
        <div className="flex-1 overflow-y-auto divide-y divide-slate-700/50">
          {isLoading && <div className="flex items-center justify-center h-32 text-slate-400 text-sm">{t('common.loading')}</div>}
          {!isLoading && takes.length === 0 && <div className="flex items-center justify-center h-32 text-slate-500 text-sm">{t('inv.noStockTakes')}</div>}
          {takes.map(st => (
            <button key={st.id} onClick={() => setSelected(st)}
              className={`w-full text-left px-4 py-3 hover:bg-slate-700/40 transition-colors ${selected?.id === st.id ? 'bg-slate-700/60' : ''}`}>
              <div className="flex items-center justify-between gap-2">
                <p className="text-white text-sm font-mono font-medium">{st.reference}</p>
                <span className={`px-2 py-0.5 rounded-full text-xs ${ST_STATUS_STYLES[st.status]}`}>{st.status}</span>
              </div>
              <p className="text-slate-400 text-xs mt-0.5">{st.location_name ?? 'All Locations'}</p>
              <div className="flex items-center gap-3 mt-1 text-xs text-slate-500">
                <span>{st.counted_count}/{st.line_count} {t('inv.counted')}</span>
                {st.variance_count > 0 && <span className="text-orange-400">{st.variance_count} {t('inv.variances')}</span>}
                <span className="ml-auto">{new Date(st.created_at).toLocaleDateString('en-TT')}</span>
              </div>
            </button>
          ))}
        </div>
      </div>
      {selected && (
        <div className="flex-1 border-l border-slate-700 bg-slate-800/50 overflow-hidden flex flex-col">
          <StockTakeDetail st={selected} onClose={() => setSelected(null)} />
        </div>
      )}
    </div>
  )
}

// ── Depreciation Tab ──────────────────────────────────────────────────────────

function AddScheduleModal({ onClose }: { onClose: () => void }) {
  const qc = useQueryClient()
  const { t } = useTranslation()
  const { data: assetsData } = useQuery({
    queryKey: ['ims-items-assets'],
    queryFn: () => imsApi.getItems({ is_asset: true, limit: 100 }),
  })
  const { data: glAccounts = [] } = useQuery<GlAccount[]>({
    queryKey: ['gl-accounts-dep'],
    queryFn: () => glApi.getAccounts({ is_active: 'true' }),
    staleTime: 60_000,
  })
  const [form, setForm] = useState({
    item_id: '', method: 'STRAIGHT_LINE', useful_life_years: '5',
    residual_value: '0', depreciation_start: new Date().toISOString().slice(0, 10),
    cost_at_start: '', notes: '',
    dep_expense_gl_account_id: '', acc_dep_gl_account_id: '',
  })
  const set = (k: string) => (e: React.ChangeEvent<HTMLInputElement | HTMLSelectElement | HTMLTextAreaElement>) =>
    setForm(f => ({ ...f, [k]: e.target.value }))

  const { mutate, isPending, error } = useMutation({
    mutationFn: () => imsApi.createDepreciationSchedule({
      item_id: form.item_id,
      method: form.method,
      useful_life_years: Number(form.useful_life_years),
      residual_value: Number(form.residual_value),
      depreciation_start: form.depreciation_start,
      cost_at_start: Number(form.cost_at_start),
      notes: form.notes || undefined,
      dep_expense_gl_account_id: form.dep_expense_gl_account_id || undefined,
      acc_dep_gl_account_id: form.acc_dep_gl_account_id || undefined,
    }),
    onSuccess: () => { qc.invalidateQueries({ queryKey: ['ims-dep-schedules'] }); onClose() },
  })

  const assets = assetsData?.items ?? []
  const expenseAccounts = glAccounts.filter(a => a.account_type === 'EXPENSE')
  const assetAccounts   = glAccounts.filter(a => a.account_type === 'ASSET')

  return (
    <div className="fixed inset-0 bg-black/60 flex items-center justify-center z-50 p-4">
      <div className="bg-slate-800 border border-slate-700 rounded-xl w-full max-w-md p-6 shadow-2xl">
        <h2 className="text-lg font-semibold mb-4 text-white">{t('inv.addDepScheduleTitle')}</h2>
        <div className="space-y-3">
          <div>
            <label className="block text-xs text-slate-400 mb-1">{t('inv.assetStar')}</label>
            <select value={form.item_id} onChange={set('item_id')} className={cls}>
              <option value="">{t('inv.selectAsset')}</option>
              {assets.map(a => <option key={a.id} value={a.id}>{a.name}{a.sku ? ` (${a.sku})` : ''}</option>)}
            </select>
          </div>
          <div className="flex gap-3">
            <div className="flex-1">
              <label className="block text-xs text-slate-400 mb-1">{t('inv.method')}</label>
              <select value={form.method} onChange={set('method')} className={cls}>
                <option value="STRAIGHT_LINE">{t('inv.straightLine')}</option>
                <option value="DECLINING_BALANCE">{t('inv.decliningBalance')}</option>
              </select>
            </div>
            <div className="flex-1">
              <label className="block text-xs text-slate-400 mb-1">{t('inv.usefulLifeStar')}</label>
              <input type="number" min="0.5" step="0.5" value={form.useful_life_years} onChange={set('useful_life_years')} className={cls} />
            </div>
          </div>
          <div className="flex gap-3">
            <div className="flex-1">
              <label className="block text-xs text-slate-400 mb-1">{t('inv.costAtStartStar')}</label>
              <input type="number" min="0.01" step="0.01" value={form.cost_at_start} onChange={set('cost_at_start')} className={cls} />
            </div>
            <div className="flex-1">
              <label className="block text-xs text-slate-400 mb-1">{t('inv.residualValueTTD')}</label>
              <input type="number" min="0" step="0.01" value={form.residual_value} onChange={set('residual_value')} className={cls} />
            </div>
          </div>
          <div>
            <label className="block text-xs text-slate-400 mb-1">{t('inv.depStartDateStar')}</label>
            <input type="date" value={form.depreciation_start} onChange={set('depreciation_start')} className={cls} />
          </div>
          <div>
            <label className="block text-xs text-slate-400 mb-1">{t('common.notes')}</label>
            <textarea value={form.notes} onChange={set('notes')} rows={2} className={cls} />
          </div>

          <div className="border-t border-slate-700 pt-3">
            <p className="text-xs text-slate-400 mb-2">GL Accounts — set now to enable automatic journal entries on each depreciation post</p>
            <div className="space-y-2">
              <div>
                <label className="block text-xs text-slate-400 mb-1">Depreciation Expense Account</label>
                <select value={form.dep_expense_gl_account_id} onChange={set('dep_expense_gl_account_id')} className={cls}>
                  <option value="">— none (skip GL posting) —</option>
                  {expenseAccounts.map(a => (
                    <option key={a.id} value={a.id}>{a.account_code} — {a.account_name}</option>
                  ))}
                </select>
              </div>
              <div>
                <label className="block text-xs text-slate-400 mb-1">Accumulated Depreciation Account</label>
                <select value={form.acc_dep_gl_account_id} onChange={set('acc_dep_gl_account_id')} className={cls}>
                  <option value="">— none (skip GL posting) —</option>
                  {assetAccounts.map(a => (
                    <option key={a.id} value={a.id}>{a.account_code} — {a.account_name}</option>
                  ))}
                </select>
              </div>
            </div>
          </div>

          {error && <p className="text-red-400 text-xs">{error instanceof Error ? error.message : 'Failed.'}</p>}
        </div>
        <div className="flex gap-3 mt-5">
          <button onClick={() => mutate()} disabled={isPending || !form.item_id || !form.cost_at_start}
            className="flex-1 py-2 bg-orange-600 hover:bg-orange-500 disabled:opacity-50 text-white text-sm rounded-lg transition-colors">
            {isPending ? t('common.saving') : t('inv.createSchedule')}
          </button>
          <button onClick={onClose} className="px-4 py-2 text-slate-400 hover:text-white text-sm transition-colors">{t('common.cancel')}</button>
        </div>
      </div>
    </div>
  )
}

function ScheduleDetail({ sched, onClose }: { sched: DepreciationSchedule; onClose: () => void }) {
  const qc = useQueryClient()
  const { t } = useTranslation()
  const today = new Date().toISOString().slice(0, 10)
  const [periodStart, setPeriodStart] = useState(() => {
    if (!sched.last_posted_period) return sched.depreciation_start
    // Default to month after last posted period
    const d = new Date(sched.last_posted_period)
    d.setDate(d.getDate() + 1)
    return d.toISOString().slice(0, 10)
  })
  const [periodEnd, setPeriodEnd] = useState(today)
  const [glExpense, setGlExpense] = useState(sched.dep_expense_gl_account_id ?? '')
  const [glAccDep, setGlAccDep]   = useState(sched.acc_dep_gl_account_id ?? '')
  const [showGlEdit, setShowGlEdit] = useState(!sched.dep_expense_gl_account_id)

  const { data: entries = [], isLoading } = useQuery({
    queryKey: ['ims-dep-entries', sched.id],
    queryFn: () => imsApi.getDepreciationEntries(sched.id),
  })

  const { data: glAccounts = [] } = useQuery<GlAccount[]>({
    queryKey: ['gl-accounts-dep'],
    queryFn: () => glApi.getAccounts({ is_active: 'true' }),
    staleTime: 60_000,
  })

  const { mutate: postEntry, isPending: posting, error } = useMutation({
    mutationFn: () => imsApi.postDepreciationEntry(sched.id, { period_start: periodStart, period_end: periodEnd }),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ['ims-dep-entries', sched.id] })
      qc.invalidateQueries({ queryKey: ['ims-dep-schedules'] })
    },
  })

  const { mutate: saveGl, isPending: savingGl } = useMutation({
    mutationFn: () => imsApi.updateDepreciationGlAccounts(sched.id, {
      dep_expense_gl_account_id: glExpense || null,
      acc_dep_gl_account_id: glAccDep || null,
    }),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ['ims-dep-schedules'] })
      setShowGlEdit(false)
    },
  })

  const fmtMon = (v: number | string) =>
    `TTD ${new Intl.NumberFormat('en-TT', { minimumFractionDigits: 2 }).format(Number(v))}`

  const pctDepreciated = sched.cost_at_start > 0
    ? (Number(sched.accumulated_depreciation) / sched.cost_at_start) * 100
    : 0

  return (
    <div className="flex flex-col h-full">
      <div className="px-5 py-4 border-b border-slate-700 flex items-start justify-between">
        <div>
          <h2 className="text-white font-semibold">{sched.item_name}</h2>
          <p className="text-slate-400 text-sm mt-0.5">{sched.method.replace('_', ' ')} · {sched.useful_life_years}{t('inv.yr')} {t('inv.usefulLife')}</p>
        </div>
        <button onClick={onClose} className="text-slate-400 hover:text-white text-xl leading-none">&times;</button>
      </div>

      {/* Summary */}
      <div className="px-5 py-3 border-b border-slate-700 grid grid-cols-2 sm:grid-cols-4 gap-3">
        {([
          { key: 'cost',       label: t('inv.cost'),        value: fmtMon(sched.cost_at_start) },
          { key: 'accumulated', label: t('inv.accumulated'), value: fmtMon(sched.accumulated_depreciation) },
          { key: 'netBookVal',  label: t('inv.netBookVal'),  value: fmtMon(sched.net_book_value) },
          { key: 'residual',    label: t('inv.residual'),    value: fmtMon(sched.residual_value) },
        ] as { key: string; label: string; value: string }[]).map(({ key, label, value }) => (
          <div key={key} className="text-center">
            <p className="text-white text-sm font-medium">{value}</p>
            <p className="text-slate-500 text-xs">{label}</p>
          </div>
        ))}
      </div>
      <div className="px-5 py-2 border-b border-slate-700">
        <div className="flex items-center justify-between text-xs text-slate-400 mb-1">
          <span>{t('inv.depreciated')}</span><span>{pctDepreciated.toFixed(1)}%</span>
        </div>
        <div className="h-2 bg-slate-700 rounded-full overflow-hidden">
          <div className="h-full bg-orange-500 rounded-full transition-all" style={{ width: `${Math.min(100, pctDepreciated)}%` }} />
        </div>
      </div>

      {/* Post entry form */}
      {sched.is_active && (
        <div className="px-5 py-3 border-b border-slate-700 flex items-end gap-3">
          <div>
            <label className="block text-xs text-slate-400 mb-1">{t('inv.periodStart')}</label>
            <input type="date" value={periodStart} onChange={e => setPeriodStart(e.target.value)}
              className="bg-slate-700 border border-slate-600 rounded px-2 py-1.5 text-white text-xs" />
          </div>
          <div>
            <label className="block text-xs text-slate-400 mb-1">{t('inv.periodEnd')}</label>
            <input type="date" value={periodEnd} onChange={e => setPeriodEnd(e.target.value)}
              className="bg-slate-700 border border-slate-600 rounded px-2 py-1.5 text-white text-xs" />
          </div>
          <button onClick={() => postEntry()} disabled={posting || !periodStart || !periodEnd}
            className="px-3 py-1.5 text-xs bg-orange-600 hover:bg-orange-500 disabled:opacity-50 text-white rounded transition-colors whitespace-nowrap">
            {posting ? t('inv.posting') : t('inv.postEntry')}
          </button>
          {error && <p className="text-red-400 text-xs">{error instanceof Error ? error.message : 'Failed.'}</p>}
        </div>
      )}

      {/* GL Accounts */}
      <div className="px-5 py-3 border-b border-slate-700">
        <div className="flex items-center justify-between mb-2">
          <span className="text-xs text-slate-400 font-medium">GL Accounts</span>
          {!showGlEdit && (
            <button onClick={() => setShowGlEdit(true)} className="text-xs text-orange-400 hover:text-orange-300 transition-colors">Edit</button>
          )}
        </div>
        {showGlEdit ? (
          <div className="space-y-2">
            <div>
              <label className="block text-xs text-slate-400 mb-1">Depreciation Expense</label>
              <select value={glExpense} onChange={e => setGlExpense(e.target.value)}
                className="w-full bg-slate-700 border border-slate-600 rounded px-2 py-1.5 text-white text-xs">
                <option value="">— none (skip GL posting) —</option>
                {glAccounts.filter(a => a.account_type === 'EXPENSE').map(a => (
                  <option key={a.id} value={a.id}>{a.account_code} — {a.account_name}</option>
                ))}
              </select>
            </div>
            <div>
              <label className="block text-xs text-slate-400 mb-1">Accumulated Depreciation</label>
              <select value={glAccDep} onChange={e => setGlAccDep(e.target.value)}
                className="w-full bg-slate-700 border border-slate-600 rounded px-2 py-1.5 text-white text-xs">
                <option value="">— none (skip GL posting) —</option>
                {glAccounts.filter(a => a.account_type === 'ASSET').map(a => (
                  <option key={a.id} value={a.id}>{a.account_code} — {a.account_name}</option>
                ))}
              </select>
            </div>
            <div className="flex gap-2 pt-1">
              <button onClick={() => saveGl()} disabled={savingGl}
                className="px-3 py-1 text-xs bg-orange-600 hover:bg-orange-500 disabled:opacity-50 text-white rounded transition-colors">
                {savingGl ? 'Saving…' : 'Save GL Accounts'}
              </button>
              <button onClick={() => { setGlExpense(sched.dep_expense_gl_account_id ?? ''); setGlAccDep(sched.acc_dep_gl_account_id ?? ''); setShowGlEdit(false) }}
                className="px-3 py-1 text-xs text-slate-400 hover:text-white transition-colors">
                Cancel
              </button>
            </div>
          </div>
        ) : (
          <div className="grid grid-cols-2 gap-2 text-xs">
            <div>
              <p className="text-slate-500">Dep Expense</p>
              <p className={sched.dep_expense_gl_account_id ? 'text-green-400' : 'text-slate-500 italic'}>
                {glAccounts.find(a => a.id === sched.dep_expense_gl_account_id)?.account_name ?? 'Not set — GL posting disabled'}
              </p>
            </div>
            <div>
              <p className="text-slate-500">Acc Depreciation</p>
              <p className={sched.acc_dep_gl_account_id ? 'text-green-400' : 'text-slate-500 italic'}>
                {glAccounts.find(a => a.id === sched.acc_dep_gl_account_id)?.account_name ?? 'Not set'}
              </p>
            </div>
          </div>
        )}
      </div>

      {/* Entries */}
      <div className="flex-1 overflow-y-auto">
        {isLoading && <div className="flex items-center justify-center h-32 text-slate-400 text-sm">{t('common.loading')}</div>}
        {!isLoading && entries.length === 0 && <div className="flex items-center justify-center h-32 text-slate-500 text-sm">{t('inv.noEntries')}</div>}
        {entries.length > 0 && (
          <div className="overflow-x-auto">
          <table className="w-full text-sm">
            <thead className="text-slate-400 text-xs border-b border-slate-700 sticky top-0 bg-slate-800">
              <tr>
                {([
                  ['period',      t('inv.colPeriod')],
                  ['depreciation', t('inv.colDepreciation')],
                  ['accumulated', t('inv.colAccumulated')],
                  ['nbv',         t('inv.colNBV')],
                ] as [string, string][]).map(([key, label]) => (
                  <th key={key} className="px-5 py-2 text-left font-medium">{label}</th>
                ))}
              </tr>
            </thead>
            <tbody>
              {[...entries].reverse().map(e => (
                <tr key={e.id} className="border-b border-slate-700/40">
                  <td className="px-5 py-2.5 text-slate-300 text-xs">
                    {fmtMonthYear(e.period_start)}
                    {' → '}
                    {fmtMonthYear(e.period_end)}
                  </td>
                  <td className="px-5 py-2.5 text-orange-400 font-medium">{fmtMon(e.depreciation_amount)}</td>
                  <td className="px-5 py-2.5 text-slate-300">{fmtMon(e.accumulated_depreciation)}</td>
                  <td className="px-5 py-2.5 text-white font-medium">{fmtMon(e.net_book_value)}</td>
                </tr>
              ))}
            </tbody>
          </table>
          </div>
        )}
      </div>
    </div>
  )
}

function DepreciationTab() {
  const { t } = useTranslation()
  const [selected, setSelected] = useState<DepreciationSchedule | null>(null)
  const [showAdd, setShowAdd] = useState(false)

  const { data: schedules = [], isLoading } = useQuery({
    queryKey: ['ims-dep-schedules'],
    queryFn: imsApi.getDepreciationSchedules,
  })

  const fmtMon = (v: number | string) =>
    `TTD ${new Intl.NumberFormat('en-TT', { minimumFractionDigits: 2 }).format(Number(v))}`

  return (
    <div className="flex h-full gap-0">
      <div className={`flex flex-col min-w-0 ${selected ? 'hidden lg:flex lg:w-96 lg:shrink-0' : 'flex-1'}`}>
        <div className="px-4 py-3 border-b border-slate-700 flex items-center justify-between">
          <span className="text-slate-400 text-sm">{t('inv.assetCount', { count: schedules.length })}</span>
          <button onClick={() => setShowAdd(true)} className="px-3 py-1.5 bg-orange-600 hover:bg-orange-500 text-white text-xs rounded-lg transition-colors">{t('inv.addScheduleBtn')}</button>
        </div>
        <div className="flex-1 overflow-y-auto">
          {isLoading && <div className="flex items-center justify-center h-32 text-slate-400 text-sm">{t('common.loading')}</div>}
          {!isLoading && schedules.length === 0 && <div className="flex items-center justify-center h-32 text-slate-500 text-sm">{t('inv.noSchedules')}</div>}
          {schedules.length > 0 && (
            <div className="overflow-x-auto">
            <table className="w-full text-sm">
              <thead className="text-slate-400 text-xs uppercase tracking-wide border-b border-slate-700 sticky top-0 bg-slate-800">
                <tr>
                  {([
                    ['asset',      t('inv.colAsset')],
                    ['method',     t('inv.colMethod')],
                    ['cost',       t('inv.colCost')],
                    ['nbv',        t('inv.colNBV')],
                    ['lastPeriod', t('inv.colLastPeriod')],
                  ] as [string, string][]).map(([key, label]) => (
                    <th key={key} className="px-4 py-2.5 text-left font-medium">{label}</th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {schedules.map(s => (
                  <tr key={s.id} onClick={() => setSelected(s)}
                    className={`border-b border-slate-700/50 hover:bg-slate-700/30 transition-colors cursor-pointer ${selected?.id === s.id ? 'bg-slate-700/50' : ''}`}>
                    <td className="px-4 py-2.5">
                      <p className="text-white font-medium">{s.item_name}</p>
                      {s.sku && <p className="text-slate-500 text-xs">{s.sku}</p>}
                    </td>
                    <td className="px-4 py-2.5 text-slate-400 text-xs">{s.method === 'STRAIGHT_LINE' ? 'SL' : 'DB'} · {s.useful_life_years}yr</td>
                    <td className="px-4 py-2.5 text-slate-300 text-xs">{fmtMon(s.cost_at_start)}</td>
                    <td className="px-4 py-2.5 text-white text-xs font-medium">{fmtMon(s.net_book_value)}</td>
                    <td className="px-4 py-2.5 text-slate-400 text-xs">
                      {s.last_posted_period
                        ? fmtMonthYear(s.last_posted_period)
                        : '—'}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
            </div>
          )}
        </div>
      </div>
      {selected && (
        <div className="flex-1 border-l border-slate-700 bg-slate-800/50 overflow-hidden flex flex-col">
          <ScheduleDetail sched={selected} onClose={() => setSelected(null)} />
        </div>
      )}
      {showAdd && <AddScheduleModal onClose={() => setShowAdd(false)} />}
    </div>
  )
}

// ── Page ──────────────────────────────────────────────────────────────────────

type Tab = 'items' | 'vehicles' | 'movements' | 'low-stock' | 'valuation' | 'stock-takes' | 'depreciation'

export default function Inventory() {
  const { t } = useTranslation()
  const [searchParams] = useSearchParams()
  const initialTab = (searchParams.get('tab') as Tab | null) ?? 'items'
  const focusVehicleId = searchParams.get('focus')
  const focusTab = searchParams.get('subtab') as VmsTab | null
  const [tab, setTab] = useState<Tab>(initialTab)

  return (
    <div className="flex flex-col h-full bg-slate-900">
      {/* Page header */}
      <div className="px-6 py-4 border-b border-slate-700">
        <h1 className="text-xl font-semibold text-white">{t('inv.pageTitle')}</h1>
        <p className="text-slate-400 text-sm mt-0.5">{t('inv.pageSubtitle')}</p>
      </div>

      {/* Tab bar */}
      <div className="flex border-b border-slate-700 px-6 overflow-x-auto">
        {([
          { key: 'items',        label: t('inv.tabItemsAssets') },
          { key: 'vehicles',     label: t('inv.tabVehicles') },
          { key: 'movements',    label: t('inv.tabMovements') },
          { key: 'low-stock',    label: t('inv.tabLowStock') },
          { key: 'valuation',    label: t('inv.tabValuation') },
          { key: 'stock-takes',  label: t('inv.tabStockTakes') },
          { key: 'depreciation', label: t('inv.tabDepreciation') },
        ] as { key: Tab; label: string }[]).map(({ key, label }) => (
          <button
            key={key}
            onClick={() => setTab(key)}
            className={`py-3 px-4 text-sm font-medium border-b-2 -mb-px transition-colors whitespace-nowrap ${
              tab === key
                ? 'border-orange-500 text-orange-400'
                : 'border-transparent text-slate-400 hover:text-white'
            }`}
          >{label}</button>
        ))}
      </div>

      {/* Content */}
      <div className="flex-1 overflow-hidden">
        {tab === 'items'      && <ItemsTab />}
        {tab === 'vehicles'   && <VehiclesTab focusVehicleId={focusVehicleId} focusTab={focusTab ?? undefined} />}
        {tab === 'movements'  && <MovementsTab />}
        {tab === 'low-stock'  && <LowStockTab />}
        {tab === 'valuation'    && <ValuationTab />}
        {tab === 'stock-takes'  && <StockTakesTab />}
        {tab === 'depreciation' && <DepreciationTab />}
      </div>
    </div>
  )
}
