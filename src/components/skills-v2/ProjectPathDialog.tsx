import { useId, useState } from 'react'
import { open } from '@tauri-apps/plugin-dialog'
import { useTranslation } from 'react-i18next'
import type { ProjectDetail } from '../../services/skillApiV2'
import { isTauri } from '../../services/tauriApi'
import { LOCAL_RUNTIME_ENVIRONMENT_ID, useRuntimeEnvironmentStore } from '../../stores/runtimeEnvironmentStore'
import { captureProjectView, useSkillStoreV2 } from '../../stores/skillStoreV2'
import { PreviewDialog } from './PreviewDialog'

export function ProjectPathDialog({ project, onClose }: { project: ProjectDetail; onClose: () => void }) {
  const { t } = useTranslation()
  const local = useRuntimeEnvironmentStore((state) => state.selectedEnvironmentId === LOCAL_RUNTIME_ENVIRONMENT_ID)
  const updateProjectPath = useSkillStoreV2((state) => state.updateProjectPath)
  const inputId = useId()
  const [path, setPath] = useState('')
  const [error, setError] = useState<string | null>(null)
  const [picking, setPicking] = useState(false)
  const [saving, setSaving] = useState(false)
  const target = path.trim()
  const canSave = !picking && !!target && target !== project.rootPath

  const chooseFolder = async () => {
    const view = captureProjectView(project.id)
    if (!view.isSelected()) return
    setError(null)
    setPicking(true)
    try {
      const chosen = await open({ directory: true, multiple: false })
      if (view.isSelected() && typeof chosen === 'string') setPath(chosen)
    } catch (cause) {
      if (view.isSelected()) setError(String(cause))
    } finally {
      if (view.isSelected()) setPicking(false)
    }
  }

  const savePath = async () => {
    const view = captureProjectView(project.id)
    if (!canSave || saving || !view.isSelected()) return
    setError(null)
    setSaving(true)
    try {
      if (await updateProjectPath(project.id, project.rootPath, target)) onClose()
    } catch (cause) {
      if (view.isSelected()) setError(String(cause))
    } finally {
      if (view.isSelected()) setSaving(false)
    }
  }

  return (
    <PreviewDialog
      title={t('skills.projectPath.change')}
      confirmLabel={t('skills.projectPath.save')}
      cancelLabel={t('skills.cancel')}
      busyLabel={t('skills.projectPath.saving')}
      busy={saving}
      disabled={!canSave}
      onConfirm={() => void savePath()}
      onCancel={onClose}
    >
      <p>{t('skills.projectPath.explanation')}</p>
      <dl className="sm2__project-directory">
        <dt>{t('skills.projectPath.current')}</dt>
        <dd><code>{project.rootPath}</code></dd>
      </dl>
      <form onSubmit={(event) => { event.preventDefault(); void savePath() }}>
        <label htmlFor={inputId}>{t('skills.projectPath.destination')}</label>
        <div className="sm2__project-import-row">
          <input
            id={inputId}
            className="sm2__search sm2__search--full"
            value={path}
            disabled={saving}
            onChange={(event) => { setPath(event.target.value); setError(null) }}
          />
          {local && isTauri() && <button className="sm2__btn" type="button" disabled={saving || picking} onClick={() => void chooseFolder()}>{t('skills.projectImport.chooseFolder')}</button>}
        </div>
      </form>
      {error && <p className="sm2__error" role="alert">{error}</p>}
    </PreviewDialog>
  )
}
