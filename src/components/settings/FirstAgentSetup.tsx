import { useCallback, useEffect, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { getAllHookStatus, installAgentHook, isTauri, runHookDoctor, type HookStatus } from '../../services/tauriApi'
import { useConfigStore } from '../../stores/configStore'
import { writeClipboardText } from '../../utils/clipboard'
import { PlatformIcon } from '../platform/PlatformIcon'
import { GlassButton } from '../shared'
import { SettingGroup } from './SettingGroup'
import { SettingSection } from './SettingSection'

export function FirstAgentSetup({ onExit }: { onExit: () => void }) {
  const { t } = useTranslation()
  const enabled = useConfigStore((state) => state.islandExternalEnabled)
  const updateConfig = useConfigStore((state) => state.updateConfig)

  return (
    <SettingSection title={t('settings.firstAgent.title')}>
      <SettingGroup
        label={t('settings.firstAgent.choose')}
        actions={<button className="settings-mini-button" type="button" onClick={onExit}>{t('settings.firstAgent.all')}</button>}
      >
        <div className="first-agent">
          {!isTauri() ? <p>{t('settings.desktopOnlyHooks')}</p> : !enabled ? (
            <>
              <p>{t('settings.firstAgent.disabled')}</p>
              <GlassButton onClick={() => updateConfig('islandExternalEnabled', true)}>
                {t('settings.firstAgent.enable')}
              </GlassButton>
            </>
          ) : <AgentPicker />}
        </div>
      </SettingGroup>
    </SettingSection>
  )
}

function installStatus(tool: HookStatus) {
  return tool.installStatus ?? (tool.installed ? 'installed' : 'not_installed')
}

function AgentPicker() {
  const { t } = useTranslation()
  const [tools, setTools] = useState<(HookStatus & { verifyAfter: number })[]>([])
  const [selection, setSelection] = useState('')
  const [busy, setBusy] = useState<'scan' | 'install' | null>('scan')
  const [error, setError] = useState('')
  const [scan, setScan] = useState(0)
  const [openedAt] = useState(() => Date.now())
  const verifyAfter = useRef(new Map<string, number>())

  const refresh = useCallback(async (install?: HookStatus) => {
    setBusy(install ? 'install' : 'scan')
    setError('')
    try {
      if (install) {
        await installAgentHook(install.toolId || install.name)
        verifyAfter.current.set(install.name, Date.now())
      }
      setTools([])
      const builtins = (await getAllHookStatus()).filter((item) => !item.isCustom)
      for (const item of builtins) {
        if (item.status === 'Unavailable' || installStatus(item) !== 'installed') {
          verifyAfter.current.set(item.name, Date.now())
        }
      }
      const available = builtins.filter((item) => item.status !== 'Unavailable')
      setTools(available.map((item) => ({ ...item, verifyAfter: verifyAfter.current.get(item.name) ?? openedAt })))
      setSelection((current) => available.some((item) => item.name === current) ? current : available[0]?.name ?? '')
      setScan((value) => value + 1)
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setBusy(null)
    }
  }, [openedAt])

  useEffect(() => {
    const timer = window.setTimeout(() => void refresh(), 0)
    return () => window.clearTimeout(timer)
  }, [refresh])

  const tool = tools.find((item) => item.name === selection)
  const status = tool && installStatus(tool)
  const reinstall = status === 'needs_reinstall'
  const canInstall = status === 'not_installed' || reinstall
  return (
    <>
      <div className="first-agent__row">
        {tool && (
          <>
            <PlatformIcon agentId={tool.name} displayName={tool.displayName} size={28} />
            <select
              className="glass-input"
              aria-label={t('settings.firstAgent.choose')}
              value={selection}
              onChange={(event) => {
                setSelection(event.target.value)
                setError('')
              }}
              disabled={!!busy}
            >
              {tools.map((item) => <option key={item.name} value={item.name}>{item.displayName}</option>)}
            </select>
          </>
        )}
        <GlassButton disabled={!!busy} onClick={() => refresh()}>
          {busy === 'scan' ? t('settings.detectingTools') : t('settings.firstAgent.rescan')}
        </GlassButton>
      </div>
      {error && <p className="first-agent__error" role="alert">{error}</p>}
      {!tool && !busy && !error && <p>{t('settings.firstAgent.empty')}</p>}
      {tool && status === 'installed' && !busy && !error && (
        <VerifyHook key={tool.name + ':' + scan} tool={tool} verifyAfter={tool.verifyAfter} />
      )}
      {tool && canInstall && (
        <>
          <p>{t(reinstall ? 'settings.firstAgent.repair' : 'settings.firstAgent.install', { agent: tool.displayName })}</p>
          <GlassButton variant="primary" disabled={!!busy} onClick={() => refresh(tool)}>
            {busy === 'install' ? t('settings.installing') : t(reinstall ? 'settings.reinstall' : 'settings.install')}
          </GlassButton>
        </>
      )}
      {tool && status !== 'installed' && !canInstall && (
        <p role="alert" className="first-agent__error">
          {t('settings.firstAgent.broken')} <code>{tool.configPath}</code>
        </p>
      )}
    </>
  )
}

function VerifyHook({ tool, verifyAfter }: { tool: HookStatus; verifyAfter: number }) {
  const { t, i18n } = useTranslation()
  const [checking, setChecking] = useState(false)
  const [receipt, setReceipt] = useState<number | 'pending' | 'unavailable' | null>(null)
  const [copy, setCopy] = useState<'copied' | 'failed' | null>(null)
  const prompt = t('settings.firstAgent.prompt')

  const verify = async () => {
    setChecking(true)
    setReceipt(null)
    try {
      const report = await runHookDoctor()
      const time = report.localHookReceipts?.['hook-profile-' + (tool.adapterId || tool.name)]
      if (time === undefined) setReceipt('unavailable')
      else setReceipt(time !== null && time > verifyAfter ? time : 'pending')
    } catch {
      setReceipt('unavailable')
    } finally {
      setChecking(false)
    }
  }

  const copyPrompt = async () => {
    try {
      await writeClipboardText(prompt)
      setCopy('copied')
    } catch {
      setCopy('failed')
    }
  }

  return (
    <>
      <p>{t('settings.firstAgent.try', { agent: tool.displayName })}</p>
      <div className="first-agent__row first-agent__prompt">
        <span>{prompt}</span>
        <GlassButton onClick={copyPrompt}>{copy ? t('notch.chatCopy.' + copy) : t('settings.firstAgent.copy')}</GlassButton>
      </div>
      <GlassButton variant="primary" disabled={checking} onClick={verify}>
        {checking ? t('settings.running') : t('settings.firstAgent.verify')}
      </GlassButton>
      <div role="status" aria-live="polite">
        {typeof receipt === 'number' && (
          <strong className="first-agent__success">
            {t('settings.firstAgent.success', { agent: tool.displayName, time: new Date(receipt).toLocaleString(i18n.language) })}
          </strong>
        )}
        {receipt === 'pending' && <p>{t('settings.firstAgent.pending')}</p>}
        {receipt === 'pending' && tool.name === 'cursor-cli' && (
          <p>{t('settings.firstAgent.diagnostics')} {t('settings.hookDoctorCursorCliSource')}</p>
        )}
        {receipt === 'unavailable' && <p>{t('settings.firstAgent.unavailable')}</p>}
      </div>
    </>
  )
}
