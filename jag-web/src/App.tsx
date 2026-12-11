import { Suspense } from 'react'
import { BrowserRouter, Routes, Route, Navigate } from 'react-router-dom'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { AuthProvider, useAuth } from './auth/AuthProvider'
import AppShell from './layout/AppShell'
import Dashboard from './pages/Dashboard'
import { lazyPage } from './lib/lazyPage'

// Every page except Home is its own chunk (was one 2.7 MB bundle, painful on a
// phone's first open). Dashboard stays eager since it is the landing page.
const Finance = lazyPage(() => import('./pages/Finance'))
const Ledger = lazyPage(() => import('./pages/Ledger'))
const Properties = lazyPage(() => import('./pages/Properties'))
const Expenses = lazyPage(() => import('./pages/Expenses'))
const Jabco = lazyPage(() => import('./pages/JABCO'))
const Inventory = lazyPage(() => import('./pages/Inventory'))
const Purchasing = lazyPage(() => import('./pages/Purchasing'))
const CRM = lazyPage(() => import('./pages/CRM'))
const Entertainment = lazyPage(() => import('./pages/Entertainment'))
const DragonBridge = lazyPage(() => import('./pages/DragonBridge'))
const NLCB = lazyPage(() => import('./pages/NLCB'))
const DocVault = lazyPage(() => import('./pages/DocVault'))
const Succession = lazyPage(() => import('./pages/Succession'))
const Family = lazyPage(() => import('./pages/Family'))
const Ownership = lazyPage(() => import('./pages/Ownership'))
const BrianAdmin = lazyPage(() => import('./pages/BrianAdmin'))
const BrianPortal = lazyPage(() => import('./pages/BrianPortal'))
const Lifestyle = lazyPage(() => import('./pages/Lifestyle'))
const Planner = lazyPage(() => import('./pages/Planner'))
const Fitness = lazyPage(() => import('./pages/Fitness'))
const Reports = lazyPage(() => import('./pages/Reports'))
const Export = lazyPage(() => import('./pages/Export'))
const HR = lazyPage(() => import('./pages/HR'))
const PublicBooking = lazyPage(() => import('./pages/PublicBooking'))
const PublicSchedule = lazyPage(() => import('./pages/PublicSchedule'))
const PublicApply = lazyPage(() => import('./pages/PublicApply'))
const PublicLeaseCopy = lazyPage(() => import('./pages/PublicLeaseCopy'))

const queryClient = new QueryClient({
  defaultOptions: {
    queries: { staleTime: 30_000, retry: 1 },
  },
})

function AppRoutes() {
  const { roles } = useAuth()
  const isBrian = roles.includes('brian_portal')

  if (isBrian) {
    return (
      <BrowserRouter>
        <Suspense fallback={null}>
          <BrianPortal />
        </Suspense>
      </BrowserRouter>
    )
  }

  return (
    <BrowserRouter>
      <Routes>
        <Route path="/" element={<AppShell />}>
          <Route index element={<Navigate to="/dashboard" replace />} />
          <Route path="dashboard" element={<Dashboard />} />
          <Route path="planner" element={<Planner />} />
          <Route path="finance" element={<Finance />} />
          <Route path="ledger" element={<Ledger />} />
          <Route path="reports" element={<Reports />} />
          <Route path="export" element={<Export />} />
          <Route path="expenses" element={<Expenses />} />
          <Route path="properties" element={<Properties />} />
          <Route path="jabco" element={<Jabco />} />
          <Route path="inventory" element={<Inventory />} />
          <Route path="purchasing" element={<Purchasing />} />
          <Route path="crm" element={<CRM />} />
          <Route path="entertainment" element={<Entertainment />} />
          <Route path="dragonbridge" element={<DragonBridge />} />
          <Route path="nlcb" element={<NLCB />} />
          <Route path="docvault" element={<DocVault />} />
          <Route path="succession" element={<Succession />} />
          <Route path="family" element={<Family />} />
          <Route path="ownership" element={<Ownership />} />
          <Route path="lifestyle" element={<Lifestyle />} />
          <Route path="fitness" element={<Fitness />} />
          <Route path="hr" element={<HR />} />
          <Route path="brian-admin" element={<BrianAdmin />} />
        </Route>
      </Routes>
    </BrowserRouter>
  )
}

export default function App() {
  // Public booking pages must never touch Keycloak (AuthProvider forces
  // onLoad: 'login-required', which redirects anonymous prospects to login
  // before anything can render). Checked before AuthProvider ever mounts.
  const isPublicBooking = window.location.pathname.startsWith('/book/') || window.location.pathname.startsWith('/schedule/') || window.location.pathname.startsWith('/apply/') || window.location.pathname.startsWith('/lease-copy/')

  return (
    <QueryClientProvider client={queryClient}>
      {isPublicBooking ? (
        <BrowserRouter>
          <Suspense fallback={null}>
          <Routes>
            <Route path="/book/:slug" element={<PublicBooking />} />
            <Route path="/schedule/:token" element={<PublicSchedule />} />
            <Route path="/apply/:token" element={<PublicApply />} />
            <Route path="/lease-copy/:token" element={<PublicLeaseCopy />} />
          </Routes>
          </Suspense>
        </BrowserRouter>
      ) : (
        <AuthProvider>
          <AppRoutes />
        </AuthProvider>
      )}
    </QueryClientProvider>
  )
}
