import { useLayoutEffect, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import type { ProjectSummary } from '../../services/skillApiV2'
import { captureProjectView } from '../../stores/skillStoreV2'
import { PreviewDialog } from './PreviewDialog'

export function ProjectRemoveDialog({ project, onRemove, onCancel }: {
  project: ProjectSummary
  onRemove: () => Promise<void>
  onCancel: () => void
}) {
  const { t } = useTranslation()
  const [removing, setRemoving] = useState(false)
  const [error, setError] = useState<{ message: string } | null>(null)
  const errorRef = useRef<HTMLParagraphElement>(null)

  useLayoutEffect(() => {
    if (error) errorRef.current?.focus({ preventScroll: true })
  }, [error])

  const remove = async () => {
    const view = captureProjectView(project.id)
    if (removing || !view.isSelected()) return
    setRemoving(true)
    setError(null)
    try {
      await onRemove()
    } catch (cause) {
      if (view.isSelected()) setError({ message: String(cause) })
    } finally {
      if (view.isSelected()) setRemoving(false)
    }
  }

  return (
    <PreviewDialog
      title={t('skills.projectLibrary.removeTitle', { name: project.name })}
      confirmLabel={t('skills.projectLibrary.remove')}
      cancelLabel={t('skills.cancel')}
      busyLabel={t('skills.projectLibrary.removing')}
      modalClassName="sm2__project-remove-dialog"
      busy={removing}
      destructive
      onConfirm={() => void remove()}
      onCancel={onCancel}
    >
      <p>{t('skills.projectLibrary.removeExplanation')}</p>
      <dl className="sm2__project-directory">
        <dt>{t('skills.projectPath.current')}</dt>
        <dd><code>{project.rootPath}</code></dd>
      </dl>
      {error && <p ref={errorRef} tabIndex={-1} className="sm2__error" role="alert">{error.message}</p>}
    </PreviewDialog>
  )
}
