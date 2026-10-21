import { createContext, useContext } from 'react'
import type { QuickActionsApiLike } from './types'

export const QuickActionsContext = createContext<QuickActionsApiLike | null>(null)

/** Open the quick-entry sheets / palette from anywhere inside AppShell. */
export function useQuickActions(): QuickActionsApiLike {
  const v = useContext(QuickActionsContext)
  if (!v) throw new Error('useQuickActions must be used inside <QuickActionsProvider>')
  return v
}
