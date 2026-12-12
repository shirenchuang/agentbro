import { useState } from 'react'
import type { ReactNode } from 'react'
import { useTranslation } from 'react-i18next'
import { LOCAL_RUNTIME_ENVIRONMENT_ID, useRuntimeEnvironmentStore } from '../../stores/runtimeEnvironmentStore'
import { useSkillStoreV2 } from '../../stores/skillStoreV2'
import { skillApiV2 } from '../../services/skillApiV2'
import { writeClipboardText } from '../../utils/clipboard'

export type SkillPathAction = 'open' | 'reveal' | 'link'

type Feedback = { key: string } & (
  { status: 'pending' }
  | { status: 'success' | 'error'; message: string }
)

export function SkillPathButton({ path, action = 'open', className = 'sm2__btn', disabled, successMessage, children }: {
  path: string
  action?: SkillPathAction
  className?: string
  disabled?: boolean
  successMessage?: string
  children: ReactNode
}) {
  const { t } = useTranslation()
  const environmentId = useRuntimeEnvironmentStore((state) => state.selectedEnvironmentId)
  const revision = useRuntimeEnvironmentStore((state) => state.selectionRevision)
  const displayedEnvironmentId = useSkillStoreV2((state) => state.runtimeEnvironmentId)
  const [feedback, setFeedback] = useState<Feedback | null>(null)
  const key = JSON.stringify([revision, action, path])
  const visible = feedback?.key === key ? feedback : null
  const copying = action !== 'link' && environmentId !== LOCAL_RUNTIME_ENVIRONMENT_ID
  const busy = visible?.status === 'pending'

  const run = async () => {
    const isCurrent = () => {
      const runtime = useRuntimeEnvironmentStore.getState()
      return runtime.selectedEnvironmentId === environmentId && runtime.selectionRevision === revision
        && useSkillStoreV2.getState().runtimeEnvironmentId === environmentId
    }
    if (disabled || busy || !isCurrent()) return
    const pending: Feedback = { key, status: 'pending' }
    setFeedback(pending)
    try {
      if (copying) await writeClipboardText(path)
      else if (action === 'reveal') await skillApiV2.revealPath(path)
      else if (action === 'link') await skillApiV2.openPath(path, LOCAL_RUNTIME_ENVIRONMENT_ID)
      else await skillApiV2.openPath(path)
      if (isCurrent()) {
        const message = copying ? t('skills.pathCopied') : successMessage
        const result: Feedback | null = message ? { key, status: 'success', message } : null
        setFeedback((current) => current === pending ? result : current)
      }
    } catch (error) {
      if (isCurrent()) {
        const message = t(copying ? 'skills.pathCopyFailed' : 'skills.pathActionFailed', { error: String(error) })
        setFeedback((current) => current === pending ? { key, status: 'error', message } : current)
      }
    }
  }

  return (
    <span className="sm2__path-action">
      <button
        type="button"
        className={className}
        disabled={disabled || displayedEnvironmentId !== environmentId}
        aria-disabled={busy || undefined}
        aria-busy={busy || undefined}
        onClick={() => void run()}
      >
        {copying ? t('skills.projectPath.copy') : children}
      </button>
      {visible?.status === 'success' && <span className="sm2__path-action-feedback" role="status">{visible.message}</span>}
      {visible?.status === 'error' && <span className="sm2__path-action-feedback sm2__path-action-feedback--error" role="alert">{visible.message}</span>}
    </span>
  )
}
