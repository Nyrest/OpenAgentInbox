import { useRouterState } from '@tanstack/react-router'
import { useEffect, useState } from 'react'
import { useTranslation } from 'react-i18next'

export function delayLoadingBar(show: () => void) {
  const timer = setTimeout(show, 120)
  return () => clearTimeout(timer)
}

export function isPathPending(state: {
  status: 'pending' | 'idle'
  isLoading: boolean
  location: { pathname: string }
  resolvedLocation?: { pathname: string }
}) {
  return (state.status === 'pending' || state.isLoading) && Boolean(state.resolvedLocation) &&
    state.location.pathname !== state.resolvedLocation?.pathname
}

export function TopLoadingBar() {
  const { t } = useTranslation()
  const pending = useRouterState({ select: isPathPending })
  const [visible, setVisible] = useState(false)

  useEffect(() => {
    if (pending) return delayLoadingBar(() => setVisible(true))
    const timer = setTimeout(() => setVisible(false), 200)
    return () => clearTimeout(timer)
  }, [pending])

  if (!visible) return null
  return (
    <div
      role="progressbar"
      aria-label={t('common.loadingPage')}
      aria-busy={pending}
      className="page-progress pointer-events-none fixed inset-x-0 top-0 z-[100] h-[2px] origin-left bg-primary"
    />
  )
}
