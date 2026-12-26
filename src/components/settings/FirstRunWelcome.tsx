import { useRef, useState } from 'react'
import type { KeyboardEvent } from 'react'
import { useTranslation } from 'react-i18next'
import { useConfigStore } from '../../stores/configStore'
import { completeFirstRunSetup } from '../../services/tauriApi'
import { ModalDialog } from '../skills-v2/PreviewDialog'

type SurfaceMode = 'island' | 'pet'

const surfaceOptions: Array<{ value: SurfaceMode; labelKey: string; mark: string }> = [
  { value: 'island', labelKey: 'settings.surfaceIsland', mark: 'I' },
  { value: 'pet', labelKey: 'settings.surfacePet', mark: 'P' },
]

export function FirstRunWelcome({ onConnect }: { onConnect: () => void }) {
  const { t } = useTranslation()
  const initialSurfaceMode = useConfigStore((s) => s.islandSurfaceMode)
  const [surfaceMode, setSurfaceMode] = useState<SurfaceMode>(initialSurfaceMode)
  const initialSurfaceRef = useRef<HTMLButtonElement>(null)
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState<string | null>(null)

  const complete = async (connect: boolean) => {
    if (saving) return
    setSaving(true)
    setError(null)

    try {
      const config = await completeFirstRunSetup(surfaceMode)
      useConfigStore.setState({
        islandSurfaceMode: config.islandSurfaceMode,
        islandPetScale: config.islandPetScale,
        islandPetWindowOrigin: config.islandPetWindowOrigin ?? null,
        islandPetWindowAnchor: config.islandPetWindowAnchor ?? null,
        analyticsEnabled: config.analyticsEnabled,
        analyticsConsentPromptCompleted: config.analyticsConsentPromptCompleted,
      })
      if (connect && config.analyticsConsentPromptCompleted) onConnect()
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setSaving(false)
    }
  }

  const wrapTab = (event: KeyboardEvent<HTMLElement>) => {
    if (event.key !== 'Tab') return
    const buttons = event.currentTarget.querySelectorAll<HTMLButtonElement>('button:enabled')
    const first = buttons[0]
    const last = buttons[buttons.length - 1]
    if (!first || document.activeElement !== (event.shiftKey ? first : last)) return
    event.preventDefault()
    const next = event.shiftKey ? last : first
    next.focus()
  }

  return (
    <ModalDialog titleId="first-run-title" overlayClassName="first-run-overlay" busy={saving} initialFocusRef={initialSurfaceRef}>
      <section className="first-run-dialog" onKeyDown={wrapTab}>
        <div className="first-run-dialog__brand">
          <img src="/agentbro-app-icon.png" alt="" />
          <span>AgentBro</span>
        </div>
        <div className="first-run-dialog__header">
          <div className="first-run-dialog__eyebrow">{t('settings.welcomeEyebrow')}</div>
          <h1 id="first-run-title">{t('settings.welcomeTitle')}</h1>
          <p>{t('settings.welcomeSubtitle')}</p>
        </div>

        <div className="first-run-dialog__section">
          <div>
            <h2>{t('settings.welcomeSurface')}</h2>
            <p>{t('settings.welcomeSurfaceDesc')}</p>
          </div>
          <div className="first-run-surface" role="radiogroup" aria-label={t('settings.welcomeSurface')}>
            {surfaceOptions.map((option) => (
              <button
                key={option.value}
                ref={option.value === initialSurfaceMode ? initialSurfaceRef : undefined}
                className={`first-run-surface__option${surfaceMode === option.value ? ' first-run-surface__option--active' : ''}`}
                type="button"
                role="radio"
                aria-checked={surfaceMode === option.value}
                disabled={saving}
                onClick={() => setSurfaceMode(option.value)}
              >
                <span className="first-run-surface__mark" aria-hidden="true">{option.mark}</span>
                <span>{t(option.labelKey)}</span>
              </button>
            ))}
          </div>
        </div>

        {error && (
          <div className="first-run-dialog__error" role="alert">
            {t('settings.welcomeError', { message: error })}
          </div>
        )}

        <div className="first-run-dialog__footer">
          <button
            className="first-run-dialog__button first-run-dialog__button--later"
            type="button"
            disabled={saving}
            onClick={() => complete(false)}
          >
            {t('settings.welcomeLater')}
          </button>
          <button
            className="first-run-dialog__button"
            type="button"
            disabled={saving}
            onClick={() => complete(true)}
          >
            {saving ? t('settings.welcomeSaving') : t('settings.welcomeContinue')}
          </button>
        </div>
      </section>
    </ModalDialog>
  )
}
