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
          onClick={() => setSending(true)}
          className={`${btn} bg-blue-700 hover:bg-blue-600 text-white border-blue-600`}
          title="Send for e-signature">
          ✍ {t('leaseSign.button', 'Send for Signature')}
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

      {sending && <SendForSigningModal propertyId={propertyId} lease={l} onClose={() => setSending(false)} onSent={refresh} />}
      {editing && <EditLeaseModal propertyId={propertyId} lease={l} onClose={() => setEditing(false)} onSaved={refresh} />}
      {movingIn && <MoveInModal propertyId={propertyId} lease={l} onClose={() => setMovingIn(false)} onDone={refresh} />}
      {notice && <NoticeModal propertyId={propertyId} lease={l} onClose={() => setNotice(false)} onDone={refresh} />}
      {ending && <EndLeaseModal propertyId={propertyId} lease={l} onClose={() => setEnding(false)} onEnded={refresh} />}
    </>
  )
}

/**
 * Confirms sending a draft lease for e-signature. The tenant gets the signing
 * link by WhatsApp and, unless "already paid" is ticked, the move-in payment
 * request (deposit + first month) straight after. Tick it when the tenant paid
 * before signing (found 2026-12-12: a tenant who had paid got the request).
 */
function SendForSigningModal({ propertyId, lease: l, onClose, onSent }: {
  propertyId: string; lease: Lease; onClose: () => void; onSent: () => void
}) {
  const { t } = useTranslation()
  const [alreadyPaid, setAlreadyPaid] = useState(false)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const name = l.is_company ? (l.company_name ?? '') : `${l.first_name ?? ''} ${l.last_name ?? ''}`.trim()

  const send = async () => {
    setBusy(true); setError(null)
    try {
      const result = await propertiesApi.sendLeaseForSigning(propertyId, l.id, { skip_payment_request: alreadyPaid })
      onSent()
      onClose()
      if (result.landlordSigningUrl) window.open(result.landlordSigningUrl, '_blank')
    } catch (e) {
      setError((e as Error).message || t('leaseSign.failed', 'Could not send the lease for signature.'))
      setBusy(false)
    }
  }

  return (
    <div className="fixed inset-0 bg-black/60 flex items-center justify-center z-50">
      <div className="bg-slate-800 border border-slate-700 rounded-xl w-full max-w-md p-6 shadow-2xl">
        <h2 className="text-lg font-semibold mb-1 text-white">{t('leaseSign.title', 'Send for e-signature')}</h2>
        <p className="text-sm text-slate-300 mb-4">
          {t('leaseSign.explain', '{{name}} gets the signing link by WhatsApp. You sign as landlord.', { name: name || t('leaseSign.theTenant', 'The tenant') })}
        </p>
        <label className="flex items-start gap-2 text-sm text-slate-200 cursor-pointer">
          <input type="checkbox" className="mt-1" checked={alreadyPaid} onChange={e => setAlreadyPaid(e.target.checked)} />
          <span>
            {t('leaseSign.alreadyPaid', 'Deposit and first month already paid')}
            <span className="block text-xs text-slate-400">
              {alreadyPaid
                ? t('leaseSign.alreadyPaidOn', "No payment request is sent. Record the payment with Record move-in payment once it's signed.")
                : t('leaseSign.alreadyPaidOff', 'A WhatsApp asking for the deposit and first month is sent with the signing link.')}
            </span>
          </span>
        </label>
        {error && <p className="text-sm text-red-400 mt-3">{error}</p>}
        <div className="flex justify-end gap-2 mt-5">
          <button onClick={onClose} disabled={busy} className="px-4 py-2 text-slate-400 hover:text-white text-sm transition-colors">{t('common.cancel', 'Cancel')}</button>
          <button onClick={() => void send()} disabled={busy}
            className="px-4 py-2 bg-blue-700 hover:bg-blue-600 disabled:opacity-50 text-white text-sm rounded-lg">
            {busy ? t('leaseSign.sending', 'Sending…') : t('leaseSign.send', 'Send')}
          </button>
        </div>
      </div>
    </div>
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
