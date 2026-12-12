import { useState } from 'react'
import { useTranslation } from 'react-i18next'
import { propertiesApi } from '../../api/properties'
import type { Lease } from '../../types/properties'
import { isDraft, isEnded } from '../../lib/leaseStages'
import { EditLeaseModal, EndLeaseModal } from './LeaseEditModals'
import { MoveInModal, NoticeModal } from './LeaseLifecycleModals'
import { useRefreshLeaseViews } from '../../lib/leaseRefresh'

// The stage buttons for one lease — send for signature, upload the signed scan,
// record the move-in payment, record or withdraw notice, end the lease — and the
// "Next:" line. Shared by the property's own lease list (PropertiesPanel) and
// Leasing → Leases, which used to be read-only and sent Robert to the property
// to do anything (docs/leasing-flow-audit-2026-12.md §4 item 3). Each action
// refreshes every view that shows leases, rent months, deposits or handovers.

const btn = 'text-xs px-2 py-0.5 rounded border transition-colors'
const plain = `${btn} bg-slate-700 hover:bg-slate-600 text-slate-300 border-slate-600`

const fmtDate = (s: string | null | undefined) =>
  s ? new Date(`${s.slice(0, 10)}T00:00:00`).toLocaleDateString('en-TT', { day: 'numeric', month: 'short', year: 'numeric' }) : '—'

export function LeaseStageActions({ lease: l, propertyId }: { lease: Lease; propertyId: string }) {
  const { t } = useTranslation()
  const refresh = useRefreshLeaseViews()
  const [sending, setSending] = useState(false)
  const [editing, setEditing] = useState(false)
  const [movingIn, setMovingIn] = useState(false)
  const [notice, setNotice] = useState(false)
  const [ending, setEnding] = useState(false)

  return (
    <>
      {isDraft(l.status) && (
        <button
          onClick={async () => {
            setSending(true)
            try {
              const result = await propertiesApi.sendLeaseForSigning(propertyId, l.id)
              refresh()
              if (result.landlordSigningUrl) window.open(result.landlordSigningUrl, '_blank')
            } catch {
              alert('Could not send the lease for signature.')
            } finally {
              setSending(false)
            }
          }}
          disabled={sending}
          className={`${btn} bg-blue-700 hover:bg-blue-600 disabled:opacity-50 text-white border-blue-600`}
          title="Send for e-signature">
          {sending ? '…' : '✍ Send for Signature'}
        </button>
      )}
      <button onClick={() => void propertiesApi.downloadLeaseAgreement(propertyId, l.id).catch(() => alert('Could not download the lease agreement.'))}
        className={plain} title="Download lease agreement">📄 {t('propertiesPanel.downloadAgreement')}</button>
      <label className={`${plain} cursor-pointer`} title="Upload a wet-signed scan of the agreement">
        ⬆ {t('propertiesPanel.uploadSigned', 'Upload signed')}
        <input type="file" accept="application/pdf,image/*" className="hidden"
          onChange={e => {
            const f = e.target.files?.[0]
            if (f) void propertiesApi.uploadSignedLease(propertyId, l.id, f)
              .then(() => { alert('Signed lease uploaded.'); refresh() })
              .catch(() => alert('Upload failed.'))
          }} />
      </label>
      {l.signature_status === 'SIGNED' && (
        <button onClick={() => void propertiesApi.downloadSignedLease(propertyId, l.id).catch(() => alert('No signed copy on file.'))}
          className={`${btn} bg-green-800 hover:bg-green-700 text-green-200 border-green-700`}
          title="Download the signed copy on file">✅ {t('propertiesPanel.signedCopy', 'Signed copy')}</button>
      )}
      <button onClick={() => setEditing(true)} className={plain}
        title={t('leaseEdit.hint', 'Correct this lease (an unsigned lease: any term; a signed one: notes)')}>
        ✏️ {t('leaseEdit.button', 'Edit')}
      </button>
      {l.status === 'SIGNED' && !l.move_in_paid_at && !l.renews_lease_id && (
        <button onClick={() => setMovingIn(true)}
          className={`${btn} bg-blue-700 hover:bg-blue-600 text-white border-blue-600`}
          title={t('leaseMoveIn.hint', 'Deposit still owed + first month: creates the rent months')}>
          💵 {t('leaseMoveIn.button', 'Record move-in payment')}
        </button>
      )}
      {(l.status === 'ACTIVE' || l.status === 'HOLDING_OVER') && (
        <button onClick={() => setNotice(true)}
          className={`${btn} bg-slate-700 hover:bg-amber-800 text-amber-300 border-amber-800`}
          title={t('leaseNotice.hint', 'The tenant has given notice to leave')}>
          📨 {t('leaseNotice.button', 'Record notice')}
        </button>
      )}
      {l.status === 'NOTICE' && (
        <button
          onClick={async () => {
            if (!confirm(t('leaseNotice.withdrawConfirm', 'Withdraw the notice? The tenant stays, and the cancelled rent months come back.'))) return
            try {
              const r = await propertiesApi.withdrawNotice(propertyId, l.id)
              alert(t('leaseNotice.withdrawn', 'Notice withdrawn. {{n}} rent month(s) restored.', { n: r.restored_periods }))
              refresh()
            } catch (e) {
              alert((e as Error).message)
            }
          }}
          className={plain} title={t('leaseNotice.withdrawHint', 'The tenant is staying after all')}>
          ↩ {t('leaseNotice.withdraw', 'Withdraw notice')}
        </button>
      )}
      {!isDraft(l.status) && !isEnded(l.status) && (
        <button onClick={() => setEnding(true)}
          className={`${btn} bg-slate-700 hover:bg-orange-800 text-orange-300 border-orange-800`}
          title={t('leaseEnd.hint', 'The tenant has moved out — end the lease and keep its history')}>
          🚪 {t('leaseEnd.button', 'End lease')}
        </button>
      )}

      {editing && <EditLeaseModal propertyId={propertyId} lease={l} onClose={() => setEditing(false)} onSaved={refresh} />}
      {movingIn && <MoveInModal propertyId={propertyId} lease={l} onClose={() => setMovingIn(false)} onDone={refresh} />}
      {notice && <NoticeModal propertyId={propertyId} lease={l} onClose={() => setNotice(false)} onDone={refresh} />}
      {ending && <EndLeaseModal propertyId={propertyId} lease={l} onClose={() => setEnding(false)} onEnded={refresh} />}
    </>
  )
}

/** One line saying what happens next for this lease. */
export function LeaseNextStep({ lease: l }: { lease: Lease }) {
  const { t } = useTranslation()
  return (
    <>
      {isDraft(l.status) && t('leaseStage.nextDraft', 'Next: send it for signature, or upload the wet-signed scan.')}
      {l.status === 'SIGNED' && (l.move_in_paid_at || l.renews_lease_id
        ? t('leaseStage.nextSignedPaid', 'Rent set up. Becomes Active on {{date}}.', { date: fmtDate(l.start_date) })
        : t('leaseStage.nextSigned', 'Next: record the move-in payment (deposit + first month). That creates the rent months.'))}
      {l.status === 'NOTICE' && t('leaseStage.notice', 'Leaving {{date}} (notice received {{received}}). Record the move-out with End lease on the day.',
        { date: l.vacate_date ? fmtDate(l.vacate_date) : '—', received: l.notice_received_on ? fmtDate(l.notice_received_on) : '—' })}
      {l.status === 'HOLDING_OVER' && t('leaseStage.holdingOver', 'Past its end date: holding over month to month until notice, a renewal or End lease.')}
    </>
  )
}
