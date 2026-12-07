import { useCallback, useEffect, useRef, useState } from 'react'
import { listen } from '@tauri-apps/api/event'
import { useTranslation } from 'react-i18next'
import { PreviewDialog } from '../../../skills-v2/PreviewDialog'
import { switchApi } from '../../../../services/switchApi'
import type { ProviderLinkPreview, SwitchAppType } from '../../../../services/switchApi'
import { isTauri } from '../../../../services/tauriApi'

const AGENTS: Record<SwitchAppType, string> = {
  claude: 'Claude Code',
  codex: 'Codex',
  gemini: 'Gemini',
  opencode: 'OpenCode',
  hermes: 'Hermes',
}

export function ProviderLinkImportDialog({ onImported }: { onImported: (appType: SwitchAppType) => void }) {
  const { t } = useTranslation()
  const [preview, setPreview] = useState<ProviderLinkPreview | null>(null)
  const [busy, setBusy] = useState(false)
  const [failed, setFailed] = useState(false)
  const request = useRef(0)
  const resolving = useRef(false)

  const reload = useCallback(async () => {
    const revision = ++request.current
    try {
      const next = await switchApi.getPendingProviderLink()
      if (request.current === revision) setPreview(next)
    } catch {
      if (request.current === revision) setFailed(true)
    }
  }, [])

  useEffect(() => {
    if (!isTauri()) return
    let active = true
    const refresh = () => { if (active) void reload() }
    const subscription = listen('switch-provider-link-available', refresh)
    void subscription.then(refresh, refresh)
    return () => {
      active = false
      request.current += 1
      void subscription.then((unlisten) => unlisten(), () => {})
    }
  }, [reload])

  async function resolve(importProvider: boolean) {
    if (!preview || resolving.current) return
    resolving.current = true
    setBusy(true)
    setFailed(false)
    try {
      const appType = await switchApi.resolveProviderLink(preview.id, importProvider)
      setPreview((current) => current?.id === preview.id ? null : current)
      if (appType) onImported(appType)
      await reload()
    } catch {
      setFailed(true)
    } finally {
      resolving.current = false
      setBusy(false)
    }
  }

  if (!preview) return null

  const key = 'settings.providerLinkImport'
  const ready = preview.status === 'ready'
  return (
    <PreviewDialog
      title={t(`${key}.title`)}
      confirmLabel={t(`${key}.confirm`)}
      cancelLabel={t(`${key}.cancel`)}
      busyLabel={t(`${key}.saving`)}
      busy={busy}
      onConfirm={() => void resolve(true)}
      onCancel={() => void resolve(false)}
      actions={ready ? undefined : (
        <button type="button" className="sm2__btn" disabled={busy} onClick={() => void resolve(false)}>
          {t(`${key}.close`)}
        </button>
      )}
    >
      {ready ? (
        <>
          <dl className="switch-provider-link-preview">
            <dt>{t(`${key}.agent`)}</dt><dd>{AGENTS[preview.appType]}</dd>
            <dt>{t(`${key}.name`)}</dt><dd>{preview.name}</dd>
            <dt>{t(`${key}.endpoints`)}</dt>
            <dd>
              {preview.endpoints.length ? (
                <ul>{preview.endpoints.map((endpoint) => <li key={endpoint}>{endpoint}</li>)}</ul>
              ) : t(`${key}.unspecified`)}
            </dd>
            <dt>{t(`${key}.apiKey`)}</dt>
            <dd>{preview.hasApiKey ? t(`${key}.masked`) : t(`${key}.unspecified`)}</dd>
            {preview.model && <><dt>{t(`${key}.model`)}</dt><dd>{preview.model}</dd></>}
          </dl>
          <p>{t(`${key}.inactive`)}</p>
        </>
      ) : <p role="alert">{t(`${key}.${preview.error}`)}</p>}
      {failed && <p role="alert">{t(`${key}.saveFailed`)}</p>}
    </PreviewDialog>
  )
}
