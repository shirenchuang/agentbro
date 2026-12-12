import { useEffect } from 'react'
import { useTranslation } from 'react-i18next'
import { useSessionStore } from '../../stores/sessionStore'
import './IslandActionError.css'

export function IslandActionError() {
  const { t } = useTranslation()
  const error = useSessionStore(s => s.islandActionError)

  useEffect(() => {
    if (!error) return
    const timer = window.setTimeout(() => useSessionStore.setState({ islandActionError: null }), 4000)
    return () => window.clearTimeout(timer)
  }, [error])

  return error ? <div role="alert" className="island-action-error">{t(error)}</div> : null
}
