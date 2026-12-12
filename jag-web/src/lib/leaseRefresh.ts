import { useQueryClient } from '@tanstack/react-query'

/**
 * Everything a lease change can move: leases and units (all under 'properties'),
 * rent months, deposits, the Handover "Coming up" list and renewals. Used by the
 * shared lease stage buttons (components/properties/LeaseStageActions.tsx).
 */
export function useRefreshLeaseViews(): () => void {
  const qc = useQueryClient()
  return () => {
    void qc.invalidateQueries({ queryKey: ['properties'] })
    void qc.invalidateQueries({ queryKey: ['rent-schedule'] })
    void qc.invalidateQueries({ queryKey: ['tenant-rent-schedule'] })
    void qc.invalidateQueries({ queryKey: ['deposits'] })
    void qc.invalidateQueries({ queryKey: ['handover-upcoming'] })
    void qc.invalidateQueries({ queryKey: ['renewals'] })
  }
}
