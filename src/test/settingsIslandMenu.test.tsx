import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { SettingsApp } from '../components/settings'
import { FirstAgentSetup } from '../components/settings/FirstAgentSetup'
import { PetVitalsLab } from '../components/dev/PetVitalsLab'
import { IslandSection } from '../components/settings/sections/IslandSection'
import { getAllHookStatus, installAgentHook, runHookDoctor, type BackendDisplayInfo, type HookDoctorReport, type HookStatus, type IslandPreferencesPatch } from '../services/tauriApi'
import { useConfigStore } from '../stores/configStore'
import { isApplePlatform } from '../utils/platform'
import { writeClipboardText } from '../utils/clipboard'

vi.mock('../utils/clipboard', () => ({ writeClipboardText: vi.fn(async () => {}) }))

const tauriMocks = vi.hoisted(() => ({
  isTauri: vi.fn(() => false),
  listen: vi.fn<(name: string, callback: (event: { payload: null }) => void) => Promise<() => void>>(),
  listDisplays: vi.fn(() => Promise.resolve([] as BackendDisplayInfo[])),
  repositionNotch: vi.fn(() => Promise.resolve()),
  setDisplayId: vi.fn(() => Promise.resolve()),
  setIslandFeatureFlags: vi.fn(() => Promise.resolve()),
  updateIslandPreferences: vi.fn<(patch: IslandPreferencesPatch) => Promise<void>>(),
  previewIslandLayout: vi.fn(() => Promise.resolve()),
  clearIslandLayoutPreview: vi.fn(() => Promise.resolve()),
  setSoundVolume: vi.fn<(volume: number) => Promise<void>>(() => Promise.resolve()),
  setSoundEnabled: vi.fn<(enabled: boolean) => Promise<void>>(() => Promise.resolve()),
  setProbeSessionFilter: vi.fn<(enabled: boolean) => Promise<void>>(() => Promise.resolve()),
  previewSound: vi.fn(() => Promise.resolve()),
  setSoundEventRule: vi.fn(() => Promise.resolve()),
  registerGlobalShortcut: vi.fn(() => Promise.resolve()),
  setGlobalActionShortcuts: vi.fn(() => Promise.resolve()),
  setIslandSurfaceOptions: vi.fn(() => Promise.resolve()),
  setAnalyticsEnabled: vi.fn(() => Promise.resolve()),
  completeFirstRunSetup: vi.fn((islandSurfaceMode: 'island' | 'pet') => Promise.resolve({
    islandSurfaceMode,
    islandPetScale: 72,
    islandPetWindowOrigin: null,
    islandPetWindowAnchor: null,
    analyticsEnabled: true,
    analyticsConsentPromptCompleted: true,
  })),
}))

vi.mock('../services/tauriApi', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../services/tauriApi')>()
  return {
    ...actual,
    runHookDoctor: vi.fn(actual.runHookDoctor),
    getAllHookStatus: vi.fn(),
    installAgentHook: vi.fn(),
    isTauri: tauriMocks.isTauri,
    listDisplays: tauriMocks.listDisplays,
    repositionNotch: tauriMocks.repositionNotch,
    setDisplayId: tauriMocks.setDisplayId,
    setIslandFeatureFlags: tauriMocks.setIslandFeatureFlags,
    updateIslandPreferences: tauriMocks.updateIslandPreferences,
    previewIslandLayout: tauriMocks.previewIslandLayout,
    clearIslandLayoutPreview: tauriMocks.clearIslandLayoutPreview,
    setSoundVolume: tauriMocks.setSoundVolume,
    setSoundEnabled: tauriMocks.setSoundEnabled,
    setProbeSessionFilter: tauriMocks.setProbeSessionFilter,
    previewSound: tauriMocks.previewSound,
    setSoundEventRule: tauriMocks.setSoundEventRule,
    registerGlobalShortcut: tauriMocks.registerGlobalShortcut,
    setGlobalActionShortcuts: tauriMocks.setGlobalActionShortcuts,
    setIslandSurfaceOptions: tauriMocks.setIslandSurfaceOptions,
    setAnalyticsEnabled: tauriMocks.setAnalyticsEnabled,
    completeFirstRunSetup: tauriMocks.completeFirstRunSetup,
  }
})

vi.mock('@tauri-apps/api/event', async (importOriginal) => ({
  ...await importOriginal<typeof import('@tauri-apps/api/event')>(),
  listen: tauriMocks.listen,
}))

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, options?: { defaultValue?: string; message?: string; time?: string; count?: number; minutes?: number }) => {
      const translations: Record<string, string> = {
        'settings.soundEvents.session-start': '会话开始',
        'settings.soundEvents.permission-request': '权限请求',
        'settings.soundEvents.context-compact': '上下文压缩',
        'settings.probeFilterDesc': '静音很快结束的后台探测会话，避免连接检查、模型探测等短任务播放提示音。',
        'settings.welcomeError': 'Could not save settings: {{message}}',
        'settings.idleTimeoutMinutes': '{{minutes}} min',
      }
      const value = translations[key] ?? options?.defaultValue ?? key
      return value
        .replace('{{time}}', options?.time ?? '')
        .replace('{{message}}', options?.message ?? '')
        .replace('{{count}}', String(options?.count ?? ''))
        .replace('{{minutes}}', String(options?.minutes ?? ''))
    },
    i18n: { language: 'en' },
  }),
}))

describe('settings island menu', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    tauriMocks.isTauri.mockReturnValue(false)
    tauriMocks.listDisplays.mockResolvedValue([])
    tauriMocks.registerGlobalShortcut.mockResolvedValue(undefined)
    tauriMocks.setGlobalActionShortcuts.mockResolvedValue(undefined)
    tauriMocks.setIslandSurfaceOptions.mockResolvedValue(undefined)
    tauriMocks.updateIslandPreferences.mockResolvedValue(undefined)
    tauriMocks.setAnalyticsEnabled.mockResolvedValue(undefined)
    useConfigStore.setState({
      displayMonitor: 'auto',
      followFocus: false,
      tipsEnabled: true,
      islandEnabled: true,
      islandExternalEnabled: true,
      sshHosts: [],
      analyticsEnabled: false,
      analyticsConsentPromptCompleted: true,
      islandSurfaceMode: 'island',
      islandPetScale: 72,
      islandPetWindowOrigin: null,
    })
  })

  it('uses the left settings menu for island pages instead of top tabs', async () => {
    const { container } = render(<SettingsApp onClose={vi.fn()} />)

    fireEvent.click(screen.getByText('settings.island.title'))

    await waitFor(() => expect(screen.getByRole('button', { name: /Overview/ })).toHaveClass('active'))
    expect(screen.getByRole('button', { name: /Display/ })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: /Behavior/ })).toBeInTheDocument()
    expect(container.querySelector('.island-tabs')).not.toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: /Display/ }))

    await waitFor(() => expect(screen.getByRole('button', { name: /Display/ })).toHaveClass('active'))
    await waitFor(() => expect(screen.getByText('settings.colorTheme')).toBeInTheDocument())
    expect(screen.getByRole('radiogroup', { name: '展示模式' })).toBeInTheDocument()
    expect(screen.getByRole('radio', { name: '灵动岛' })).toHaveAttribute('aria-checked', 'true')
    expect(container.querySelector('.island-tabs')).not.toBeInTheDocument()
  })

  it('completes first-run setup with surface mode and default analytics enabled', async () => {
    useConfigStore.setState({
      analyticsEnabled: false,
      analyticsConsentPromptCompleted: false,
      islandSurfaceMode: 'island',
      islandPetWindowOrigin: { x: 12, y: 18 },
    })
    render(<SettingsApp onClose={vi.fn()} />)

    expect(screen.getByRole('dialog', { name: 'settings.welcomeTitle' })).toHaveAttribute('open')
    const island = screen.getByRole('radio', { name: /settings.surfaceIsland/ })
    const start = screen.getByRole('button', { name: 'settings.welcomeContinue' })
    expect(island).toHaveFocus()
    fireEvent.keyDown(island, { key: 'Tab', shiftKey: true })
    expect(start).toHaveFocus()
    fireEvent.keyDown(start, { key: 'Tab' })
    expect(island).toHaveFocus()
    fireEvent.click(screen.getByRole('radio', { name: /settings.surfacePet/ }))
    fireEvent.click(start)

    await waitFor(() => expect(useConfigStore.getState().analyticsConsentPromptCompleted).toBe(true))
    expect(useConfigStore.getState().analyticsEnabled).toBe(true)
    expect(useConfigStore.getState().islandSurfaceMode).toBe('pet')
    expect(useConfigStore.getState().islandPetWindowOrigin).toBe(null)
    expect(tauriMocks.completeFirstRunSetup).toHaveBeenCalledWith('pet')
    expect(tauriMocks.setIslandSurfaceOptions).not.toHaveBeenCalled()
    expect(tauriMocks.setAnalyticsEnabled).not.toHaveBeenCalled()
    expect(await screen.findByText('settings.firstAgent.title')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: /Integration/ })).toHaveClass('active')
    fireEvent.click(screen.getByText('settings.firstAgent.all'))
    expect(await screen.findByText('Hook Doctor')).toBeInTheDocument()
  })

  it('lets the user save the display choice and connect later', async () => {
    useConfigStore.setState({ analyticsConsentPromptCompleted: false })
    render(<SettingsApp onClose={vi.fn()} />)
    fireEvent.click(screen.getByText('settings.welcomeLater'))
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument())
    expect(tauriMocks.completeFirstRunSetup).toHaveBeenCalledOnce()
    expect(screen.getByText('settings.language')).toBeInTheDocument()
    expect(screen.queryByText('settings.firstAgent.title')).not.toBeInTheDocument()
    fireEvent.click(screen.getByText('settings.island.title'))
    fireEvent.click(screen.getByRole('button', { name: /Integration/ }))
    fireEvent.click(await screen.findByText('settings.firstAgent.guide'))
    expect(await screen.findByText('settings.firstAgent.title')).toBeInTheDocument()
    expect(tauriMocks.completeFirstRunSetup).toHaveBeenCalledOnce()
  })

  it('keeps first-run setup open until the native save finishes', async () => {
    useConfigStore.setState({ analyticsConsentPromptCompleted: false })
    let finish!: () => void
    tauriMocks.completeFirstRunSetup.mockImplementationOnce(
      (islandSurfaceMode) => new Promise((resolve) => {
        finish = () => resolve({
          islandSurfaceMode,
          islandPetScale: 72,
          islandPetWindowOrigin: null,
          islandPetWindowAnchor: null,
          analyticsEnabled: true,
          analyticsConsentPromptCompleted: true,
        })
      }),
    )
    render(<SettingsApp onClose={vi.fn()} />)

    fireEvent.click(screen.getByRole('button', { name: 'settings.welcomeContinue' }))
    try {
      expect(screen.getByRole('dialog', { name: 'settings.welcomeTitle' })).toHaveAttribute('aria-busy', 'true')
      expect(screen.getByRole('button', { name: 'settings.welcomeSaving' })).toBeDisabled()
      expect(screen.getByRole('radio', { name: /settings.surfacePet/ })).toBeDisabled()
      expect(useConfigStore.getState().analyticsConsentPromptCompleted).toBe(false)
    } finally {
      finish()
    }
    await waitFor(() => expect(screen.queryByRole('dialog', { name: 'settings.welcomeTitle' })).not.toBeInTheDocument())
  })

  it('preserves the selected surface on a first-run save error and retries', async () => {
    useConfigStore.setState({ analyticsConsentPromptCompleted: false })
    tauriMocks.completeFirstRunSetup.mockRejectedValueOnce('Read-only configuration file')
    render(<SettingsApp onClose={vi.fn()} />)

    fireEvent.click(screen.getByRole('radio', { name: /settings.surfacePet/ }))
    fireEvent.click(screen.getByRole('button', { name: 'settings.welcomeContinue' }))

    expect(await screen.findByRole('alert')).toHaveTextContent('Read-only configuration file')
    expect(screen.getByRole('dialog', { name: 'settings.welcomeTitle' })).toHaveAttribute('aria-busy', 'false')
    expect(screen.getByRole('radio', { name: /settings.surfacePet/ })).toHaveAttribute('aria-checked', 'true')
    expect(useConfigStore.getState().analyticsConsentPromptCompleted).toBe(false)
    expect(useConfigStore.getState().islandSurfaceMode).toBe('island')

    fireEvent.click(screen.getByRole('button', { name: 'settings.welcomeContinue' }))
    await waitFor(() => expect(screen.queryByRole('dialog', { name: 'settings.welcomeTitle' })).not.toBeInTheDocument())
    expect(tauriMocks.completeFirstRunSetup.mock.calls).toEqual([['pet'], ['pet']])
    expect(useConfigStore.getState().islandSurfaceMode).toBe('pet')
  })

  describe('connecting the first agent', () => {
    const codex: HookStatus = { name: 'codex', displayName: 'Codex', installed: true, status: 'Available' }
    const cursor: HookStatus = { name: 'cursor', displayName: 'Cursor', installed: true, status: 'Available' }
    const report = (receipts: Record<string, number | null>): HookDoctorReport => ({
      checks: [], generatedAt: Date.now() / 1000, localHookReceipts: receipts,
    })

    beforeEach(() => {
      tauriMocks.isTauri.mockReturnValue(true)
      vi.mocked(getAllHookStatus).mockResolvedValue([codex, cursor])
    })

    it('only installs the selected tool and requires a fresh matching local event', async () => {
      vi.mocked(getAllHookStatus).mockResolvedValueOnce([
        { ...cursor, status: 'Unavailable' }, { ...codex, name: 'custom', isCustom: true }, { ...codex, installed: false },
      ])
      const old = Date.now() - 1000
      render(<FirstAgentSetup onExit={vi.fn()} />)
      await screen.findByText('settings.firstAgent.install')
      expect(screen.getAllByRole('option')).toHaveLength(1)
      expect(installAgentHook).not.toHaveBeenCalled()
      fireEvent.click(screen.getByText('settings.install'))
      const verify = await screen.findByText('settings.firstAgent.verify')
      expect(installAgentHook).toHaveBeenCalledExactlyOnceWith('codex')
      expect(writeClipboardText).not.toHaveBeenCalled()
      fireEvent.click(screen.getByText('settings.firstAgent.copy'))
      await screen.findByText('notch.chatCopy.copied')
      expect(writeClipboardText).toHaveBeenCalledExactlyOnceWith('settings.firstAgent.prompt')
      expect(runHookDoctor).not.toHaveBeenCalled()

      vi.mocked(runHookDoctor)
        .mockResolvedValueOnce(report({ 'hook-profile-codex': old, 'hook-profile-cursor': Date.now() }))
        .mockResolvedValueOnce(report({ 'hook-profile-codex': Date.now() + 1000 }))
      fireEvent.click(verify)
      await screen.findByText('settings.firstAgent.pending')
      fireEvent.click(verify)
      await screen.findByText('settings.firstAgent.success')
      vi.mocked(getAllHookStatus).mockResolvedValueOnce([{ ...codex, installStatus: 'needs_reinstall' }])
      fireEvent.click(screen.getByText('settings.firstAgent.rescan'))
      await screen.findByText('settings.firstAgent.repair')
      expect(screen.queryByText('settings.firstAgent.success')).not.toBeInTheDocument()
      const beforeReinstall = Date.now()
      fireEvent.click(screen.getByText('settings.reinstall'))
      vi.mocked(runHookDoctor).mockResolvedValueOnce(report({ 'hook-profile-codex': beforeReinstall }))
      fireEvent.click(await screen.findByText('settings.firstAgent.verify'))
      await screen.findByText('settings.firstAgent.pending')
      expect(installAgentHook).toHaveBeenCalledTimes(2)
    })

    it('discards a delayed check after switching agents and distinguishes missing evidence from a failed check', async () => {
      let resolve!: (value: HookDoctorReport) => void
      vi.mocked(runHookDoctor)
        .mockReturnValueOnce(new Promise((done) => { resolve = done }))
        .mockResolvedValueOnce(report({ 'hook-profile-codex': Date.now(), 'hook-profile-cursor': null }))
        .mockResolvedValueOnce(report({}))
      render(<FirstAgentSetup onExit={vi.fn()} />)
      fireEvent.click(await screen.findByText('settings.firstAgent.verify'))
      fireEvent.change(screen.getByRole('combobox'), { target: { value: 'cursor' } })
      await act(async () => resolve(report({ 'hook-profile-codex': Date.now() })))
      expect(screen.queryByText('settings.firstAgent.success')).not.toBeInTheDocument()
      fireEvent.click(screen.getByText('settings.firstAgent.verify'))
      await screen.findByText('settings.firstAgent.pending')
      fireEvent.click(screen.getByText('settings.firstAgent.verify'))
      await screen.findByText('settings.firstAgent.unavailable')
    })

    it('ignores receipts from before this visit and explains shared Cursor configuration', async () => {
      vi.mocked(getAllHookStatus).mockResolvedValueOnce([{ ...cursor, name: 'cursor-cli', displayName: 'Cursor CLI' }])
      vi.mocked(runHookDoctor).mockResolvedValueOnce(report({
        'hook-profile-cursor': Date.now(), 'hook-profile-cursor-cli': Date.now() - 1000,
      }))
      render(<FirstAgentSetup onExit={vi.fn()} />)
      fireEvent.click(await screen.findByText('settings.firstAgent.verify'))
      await screen.findByText('settings.firstAgent.pending')
      expect(screen.getByRole('status')).toHaveTextContent('settings.hookDoctorCursorCliSource')
      expect(screen.queryByText('settings.firstAgent.success')).not.toBeInTheDocument()
    })

    it('requires a fresh scan if a successful installation cannot be confirmed', async () => {
      vi.mocked(getAllHookStatus)
        .mockResolvedValueOnce([{ ...codex, installed: false }])
        .mockRejectedValueOnce('Scan failed')
      render(<FirstAgentSetup onExit={vi.fn()} />)
      fireEvent.click(await screen.findByText('settings.install'))
      expect(await screen.findByRole('alert')).toHaveTextContent('Scan failed')
      expect(screen.queryByText('settings.install')).not.toBeInTheDocument()
      fireEvent.click(screen.getByText('settings.firstAgent.rescan'))
      await screen.findByText('settings.firstAgent.verify')
      expect(installAgentHook).toHaveBeenCalledOnce()
    })

    it('keeps the current agent when installation fails and supports a retry', async () => {
      vi.mocked(getAllHookStatus).mockResolvedValueOnce([{ ...codex, installed: false }])
      vi.mocked(installAgentHook).mockRejectedValueOnce('No write access')
      render(<FirstAgentSetup onExit={vi.fn()} />)
      fireEvent.click(await screen.findByText('settings.install'))
      expect(await screen.findByRole('alert')).toHaveTextContent('No write access')
      expect(runHookDoctor).not.toHaveBeenCalled()
      fireEvent.click(screen.getByText('settings.install'))
      await screen.findByText('settings.firstAgent.verify')
      expect(screen.queryByRole('alert')).not.toBeInTheDocument()
    })

    it('handles disabled tracking, an empty scan and broken settings without installing anything', async () => {
      useConfigStore.setState({ islandExternalEnabled: false })
      vi.mocked(getAllHookStatus)
        .mockResolvedValueOnce([])
        .mockResolvedValueOnce([{ ...codex, installStatus: 'settings_corrupted', configPath: '~/.codex/config.toml' }])
      render(<FirstAgentSetup onExit={vi.fn()} />)
      expect(getAllHookStatus).not.toHaveBeenCalled()
      fireEvent.click(screen.getByText('settings.firstAgent.enable'))
      await screen.findByText('settings.firstAgent.empty')
      fireEvent.click(screen.getByText('settings.firstAgent.rescan'))
      expect(await screen.findByRole('alert')).toHaveTextContent('~/.codex/config.toml')
      expect(installAgentHook).not.toHaveBeenCalled()
    })
  })

  it('keeps SSH server management out of the Dynamic Island menu', async () => {
    const { container } = render(<SettingsApp onClose={vi.fn()} />)

    fireEvent.click(screen.getByText('settings.island.title'))

    await waitFor(() => expect(screen.getByRole('button', { name: /Overview/ })).toHaveClass('active'))
    const islandMenuLabels = Array.from(container.querySelectorAll('.settings-capability-nav button'))
      .map((button) => button.getAttribute('aria-label'))
    expect(islandMenuLabels).toContain('Integration')
    expect(islandMenuLabels).not.toContain('SSH Remote')
    expect(screen.queryByText('settings.sshDescription')).not.toBeInTheDocument()
  })

  it('opens Remote Servers as an independent settings section', async () => {
    render(<SettingsApp onClose={vi.fn()} />)

    fireEvent.click(screen.getByText('settings.remoteServers.title'))

    await waitFor(() => expect(screen.getByText('settings.listeningPortDesc')).toBeInTheDocument())
    expect(screen.getByText('One server directory for AgentBro')).toBeInTheDocument()
  })

  it('places Remote Servers immediately after Agent management', () => {
    const { container } = render(<SettingsApp onClose={vi.fn()} />)
    const labels = Array.from(container.querySelectorAll('.settings-sidebar__item .settings-sidebar__label-text'))
      .map((item) => item.textContent?.trim())

    expect(labels.indexOf('settings.skillManager')).toBeLessThan(labels.indexOf('settings.remoteServers.title'))
    expect(labels.indexOf('settings.remoteServers.title')).toBe(labels.indexOf('settings.skillManager') + 1)
  })

  it('keeps the independent Remote Servers host fallback working outside Tauri', async () => {
    render(<SettingsApp onClose={vi.fn()} />)

    fireEvent.click(screen.getByText('settings.remoteServers.title'))

    fireEvent.change(await screen.findByPlaceholderText('settings.name'), { target: { value: 'Dev Box' } })
    fireEvent.change(screen.getByPlaceholderText('user@host'), { target: { value: 'dev.example.com:2222' } })
    fireEvent.click(screen.getByRole('button', { name: 'settings.add' }))

    await waitFor(() => expect(screen.getByText('Dev Box')).toBeInTheDocument())
    expect(useConfigStore.getState().sshHosts).toEqual([
      expect.objectContaining({ name: 'Dev Box', host: 'dev.example.com:2222', enabled: true }),
    ])
  })

  it('places Hook diagnostics under Integration instead of Advanced', async () => {
    render(<SettingsApp onClose={vi.fn()} />)

    fireEvent.click(screen.getByText('settings.island.title'))
    fireEvent.click(screen.getByRole('button', { name: /Integration/ }))

    await waitFor(() => expect(screen.getByText('Hook Doctor')).toBeInTheDocument())
    fireEvent.click(screen.getByRole('button', { name: 'Run diagnostics' }))
    await waitFor(() => expect(screen.getByText('Browser mode')).toBeInTheDocument())

    fireEvent.click(screen.getByRole('button', { name: /Advanced/ }))

    await waitFor(() => expect(screen.getByText('Visual Signals')).toBeInTheDocument())
    expect(screen.queryByText('Hook Doctor')).not.toBeInTheDocument()
    expect(screen.queryByText('Session Launcher')).not.toBeInTheDocument()
    expect(screen.queryByText('Custom CLI Hook Templates')).not.toBeInTheDocument()
  })

  it('keeps local receipts separate from configuration and refreshes them on demand', async () => {
    const ide = 'hook-profile-cursor'
    const cli = 'hook-profile-cursor-cli'
    const receivedAt = Date.UTC(2026, 11, 25, 8, 30, 12)
    const report: HookDoctorReport = {
      generatedAt: receivedAt / 1000,
      checks: [
        { id: ide, label: 'Cursor', status: 'ok', detail: 'installed' },
        { id: cli, label: 'Cursor CLI', status: 'ok', detail: 'installed' },
        { id: 'hook-profile-codex', label: 'Codex', status: 'warn', detail: 'needs_reinstall' },
      ],
    }
    vi.mocked(runHookDoctor)
      .mockResolvedValueOnce({ ...report, localHookReceipts: { [ide]: receivedAt, [cli]: null } })
      .mockResolvedValueOnce({ ...report, localHookReceipts: { [ide]: receivedAt, [cli]: receivedAt + 1000 } })
    render(<IslandSection activeView="integration" />)
    const run = screen.getByRole('button', { name: 'Run diagnostics' })
    fireEvent.click(run)
    const cliRow = within((await screen.findByText('Cursor CLI')).closest('.hook-doctor-check')!)
    const ideRow = within(screen.getByText('Cursor').closest('.hook-doctor-check')!)
    expect(ideRow.getByText('Last local Hook since launch: ' + new Date(receivedAt).toLocaleString('en'))).toBeInTheDocument()
    expect(cliRow.getByText('INFO')).toBeInTheDocument()
    expect(cliRow.getByText(/trigger an enabled event/)).toBeInTheDocument()
    expect(cliRow.getByText(/hooks.json/)).toBeInTheDocument()
    expect(screen.getByText('needs_reinstall')).toBeInTheDocument()
    expect(screen.getAllByText(/Last local Hook/)).toHaveLength(1)

    fireEvent.click(run)
    expect(await cliRow.findByText('Last local Hook since launch: ' + new Date(receivedAt + 1000).toLocaleString('en'))).toBeInTheDocument()
    expect(cliRow.queryByText(/hooks.json/)).not.toBeInTheDocument()
    expect(cliRow.getByText('OK')).toBeInTheDocument()
  })

  it('renders Advanced without removed debug and launcher controls', async () => {
    render(<SettingsApp onClose={vi.fn()} />)

    fireEvent.click(screen.getByText('settings.island.title'))
    fireEvent.click(screen.getByRole('button', { name: /Advanced/ }))

    await waitFor(() => expect(screen.getByText('Visual Signals')).toBeInTheDocument())
    expect(screen.getByText('settings.agentActivity')).toBeInTheDocument()
    expect(screen.getByText('settings.pixelCursor')).toBeInTheDocument()
    expect(screen.queryByText('settings.showCacheTTL')).not.toBeInTheDocument()
    expect(screen.queryByText('settings.aiMessageLines')).not.toBeInTheDocument()
    expect(screen.queryByText('settings.confettiOnComplete')).not.toBeInTheDocument()
    expect(screen.queryByText('Debug and Paths')).not.toBeInTheDocument()
    expect(screen.queryByText('settings.remoteHosts')).not.toBeInTheDocument()
  })

  it('keeps the island page active when collapsing the capability sidebar', async () => {
    render(<SettingsApp onClose={vi.fn()} />)

    fireEvent.click(screen.getByText('settings.island.title'))

    await waitFor(() => expect(screen.getByText('settings.tipsEnabled')).toBeInTheDocument())
    fireEvent.click(screen.getByRole('button', { name: 'Collapse sidebar' }))

    expect(screen.getByRole('button', { name: 'Expand sidebar' })).toBeInTheDocument()
    expect(screen.getByText('settings.tipsEnabled')).toBeInTheDocument()
  })

  it('uses the capability brand area to return to general settings', async () => {
    render(<SettingsApp onClose={vi.fn()} />)

    fireEvent.click(screen.getByText('settings.island.title'))

    await waitFor(() => expect(screen.getByText('settings.tipsEnabled')).toBeInTheDocument())
    fireEvent.click(screen.getByRole('button', { name: 'Back to Settings' }))

    await waitFor(() => expect(screen.getByText('settings.language')).toBeInTheDocument())
    expect(screen.queryByText('settings.tipsEnabled')).not.toBeInTheDocument()
  })

  it('shows tips toggle in island overview and preserves follow focus when persisting it', async () => {
    useConfigStore.setState({ followFocus: true, tipsEnabled: true })

    render(<SettingsApp onClose={vi.fn()} />)

    fireEvent.click(screen.getByText('settings.island.title'))

    const tipsToggle = await screen.findByRole('switch', { name: 'settings.tipsEnabled', checked: true })
    expect(tipsToggle).toHaveAccessibleDescription('settings.tipsEnabledDesc')
    fireEvent.click(tipsToggle)
    const disabledTipsToggle = await screen.findByRole('switch', { name: 'settings.tipsEnabled', checked: false })
    expect(disabledTipsToggle).toHaveAccessibleDescription('settings.tipsEnabledDesc')

    expect(tauriMocks.setIslandFeatureFlags).toHaveBeenCalledWith(expect.objectContaining({
      tipsEnabled: false,
      followFocus: true,
    }))
  })

  it('saves only the Island preference fields changed by each control', () => {
    useConfigStore.setState({
      idleInteractionRoutingEnabled: false,
      idleInteractionRoutingMinutes: 5,
      usageQueryEnabled: true,
      showUsageQuota: true,
      islandSurfaceMode: 'pet',
      petVitalsDebugOpen: false,
    })
    const { rerender } = render(<IslandSection activeView="behavior" />)
    fireEvent.click(screen.getByRole('switch', { name: 'settings.idleInteractionRouting' }))
    const minutesRow = screen.getByText('settings.idleInteractionRoutingMinutes').closest<HTMLElement>('.setting-row')!
    fireEvent.click(within(minutesRow).getByRole('button', { name: /^5 min/ }))
    fireEvent.click(within(minutesRow).getByRole('option', { name: '15 min' }))
    fireEvent.click(screen.getByRole('switch', { name: 'settings.idleInteractionRouting' }))

    rerender(<IslandSection activeView="integration" />)
    fireEvent.click(screen.getByRole('switch', { name: '启用用量查询' }))

    rerender(<IslandSection activeView="display" />)
    fireEvent.click(screen.getByRole('switch', { name: '宠物活力调试' }))
    rerender(<PetVitalsLab />)
    fireEvent.click(screen.getByRole('button', { name: 'x' }))

    expect(tauriMocks.updateIslandPreferences.mock.calls).toEqual([
      [{ idleInteractionRoutingEnabled: true }],
      [{ idleInteractionRoutingMinutes: 15 }],
      [{ idleInteractionRoutingEnabled: false }],
      [{ usageQueryEnabled: false, showTokenUsage: false }],
      [{ petVitalsDebugOpen: true }],
      [{ petVitalsDebugOpen: false }],
    ])
  })

  it('uses interaction mode cards as presets and marks manual changes as custom', async () => {
    useConfigStore.setState({
      interactionMode: 'persistent',
      smartSuppression: true,
      autoHideNoSessions: false,
      idleCompactDwellSeconds: 8,
      noSessionsHideDelay: 10,
    })

    render(<SettingsApp onClose={vi.fn()} />)

    fireEvent.click(screen.getByText('settings.island.title'))
    const quietPreset = await screen.findByRole('button', { name: /Quiet Assistant/ })
    fireEvent.click(quietPreset)
    await waitFor(() => expect(quietPreset).toHaveAttribute('aria-pressed', 'true'))

    expect(useConfigStore.getState()).toEqual(expect.objectContaining({
      interactionMode: 'minimal',
      smartSuppression: true,
      autoHideNoSessions: true,
      idleCompactDwellSeconds: 8,
      noSessionsHideDelay: 10,
    }))
    expect(screen.queryByText('Custom visibility')).not.toBeInTheDocument()

    const autoHide = screen.getByRole('switch', { name: 'settings.autoHideNoSessions' })
    expect(autoHide).toHaveAttribute('aria-checked', 'true')
    fireEvent.click(autoHide)
    expect(await screen.findByText('Custom visibility')).toBeInTheDocument()
    expect(autoHide).toHaveAttribute('aria-checked', 'false')
  })

  it('preserves user visibility settings when turning the island off and on', async () => {
    const visibility = {
      interactionMode: 'minimal' as const,
      smartSuppression: false,
      autoHideNoSessions: true,
      idleCompactDwellSeconds: 17,
      noSessionsHideDelay: 19,
    }
    useConfigStore.setState(visibility)

    render(<SettingsApp onClose={vi.fn()} />)
    fireEvent.click(screen.getByText('settings.island.title'))
    const enabled = await screen.findByRole('switch', { name: 'Enable Island', checked: true })
    fireEvent.click(enabled)
    const disabled = await screen.findByRole('switch', { name: 'Enable Island', checked: false })
    fireEvent.click(disabled)
    expect(await screen.findByRole('switch', { name: 'Enable Island', checked: true })).toBeInTheDocument()
    expect(useConfigStore.getState()).toMatchObject(visibility)
  })

  it('shows the primary display label instead of a stale raw display id', async () => {
    useConfigStore.setState({ displayMonitor: '14035' })
    tauriMocks.listDisplays.mockResolvedValue([
      {
        id: 'Color LCD',
        name: 'Color LCD',
        label: 'Color LCD (1728x1117)',
        width: 3456,
        height: 2234,
        scaleFactor: 2,
        isPrimary: true,
      },
    ])

    render(<SettingsApp onClose={vi.fn()} />)

    fireEvent.click(screen.getByText('settings.island.title'))
    fireEvent.click(screen.getByRole('button', { name: /Display/ }))

    await waitFor(() => {
      expect(screen.getByText('settings.mainDisplay · Color LCD (1728x1117)')).toBeInTheDocument()
    })
    expect(screen.queryByText('14035')).not.toBeInTheDocument()
  })

  it('refreshes the open display settings without restoring a stale query after a display change', async () => {
    const original: BackendDisplayInfo = {
      id: 'Color LCD', name: 'Color LCD', label: 'Color LCD (1728x1117)',
      width: 3456, height: 2234, scaleFactor: 2, isPrimary: true,
    }
    let finishOriginal!: (displays: BackendDisplayInfo[]) => void
    const initial = new Promise<BackendDisplayInfo[]>((resolve) => { finishOriginal = resolve })
    const unlisten = vi.fn()
    tauriMocks.isTauri.mockReturnValue(true)
    tauriMocks.listen.mockResolvedValue(unlisten)
    tauriMocks.listDisplays.mockReturnValueOnce(initial).mockResolvedValueOnce([
      { ...original, label: 'Color LCD (1440x900)', width: 2880, height: 1800 },
    ])
    useConfigStore.setState({ displayMonitor: 'primary' })

    const { unmount } = render(<IslandSection activeView="display" />)
    await waitFor(() => expect(tauriMocks.listDisplays).toHaveBeenCalledOnce())
    const onDisplayChange = tauriMocks.listen.mock.calls.find(([name]) => name === 'display-changed')?.[1]
    expect(onDisplayChange).toBeDefined()
    await act(async () => { onDisplayChange!({ payload: null }) })
    expect(await screen.findByText('settings.mainDisplay · Color LCD (1440x900)')).toBeInTheDocument()

    await act(async () => { finishOriginal([original]) })
    expect(screen.queryByText('settings.mainDisplay · Color LCD (1728x1117)')).not.toBeInTheDocument()
    unmount()
    expect(unlisten).toHaveBeenCalledOnce()
  })

  it('passes custom notch height through the layout preview event', async () => {
    useConfigStore.setState({ notchHeightMode: 'custom', customNotchHeight: 40 })
    const { container } = render(<SettingsApp onClose={vi.fn()} />)

    fireEvent.click(screen.getByText('settings.island.title'))
    fireEvent.click(screen.getByRole('button', { name: /Display/ }))

    await waitFor(() => expect(screen.getByText('settings.customNotchHeight')).toBeInTheDocument())
    const customRow = screen.getByText('settings.customNotchHeight').closest('.setting-row')
    const slider = customRow!.querySelector<HTMLInputElement>('input[type="range"]')!
    fireEvent.change(slider, { target: { value: '55' } })

    expect(tauriMocks.previewIslandLayout).toHaveBeenCalledWith('compact', expect.objectContaining({
      notchHeightMode: 'custom',
      customNotchHeight: 55,
    }))
    expect(container.querySelector('.island-tabs')).not.toBeInTheDocument()
  })

  it('previews the notification card max height from display settings', async () => {
    useConfigStore.setState({ completionCardHeight: 200 })
    render(<SettingsApp onClose={vi.fn()} />)

    fireEvent.click(screen.getByText('settings.island.title'))
    fireEvent.click(screen.getByRole('button', { name: /Display/ }))

    await waitFor(() => expect(screen.getByText('settings.completionCardHeight')).toBeInTheDocument())
    const row = screen.getByText('settings.completionCardHeight').closest('.setting-row')
    const slider = row!.querySelector<HTMLInputElement>('input[type="range"]')!
    expect(slider).toHaveAttribute('max', '420')

    fireEvent.change(slider, { target: { value: '360' } })

    expect(tauriMocks.previewIslandLayout).toHaveBeenCalledWith('completion', expect.objectContaining({
      completionCardHeight: 360,
    }))
  })

  it('previews the detail view height from display settings', async () => {
    useConfigStore.setState({ detailPanelMaxHeight: 500 })
    render(<SettingsApp onClose={vi.fn()} />)

    fireEvent.click(screen.getByText('settings.island.title'))
    fireEvent.click(screen.getByRole('button', { name: /Display/ }))

    await waitFor(() => expect(screen.getByText('settings.detailPanelMaxHeight')).toBeInTheDocument())
    const row = screen.getByText('settings.detailPanelMaxHeight').closest('.setting-row')
    const slider = row!.querySelector<HTMLInputElement>('input[type="range"]')!
    expect(slider).toHaveAttribute('max', '1200')

    fireEvent.change(slider, { target: { value: '420' } })

    expect(tauriMocks.previewIslandLayout).toHaveBeenCalledWith('expanded', expect.objectContaining({
      detailPanelMaxHeight: 420,
    }))
  })

  it('sends an unambiguous normalized volume even at one percent', () => {
    useConfigStore.setState({ volume: 70 })
    render(<IslandSection activeView="notify" />)
    const slider = screen.getByRole('slider')
    for (const volume of [1, 0, 70, 100]) {
      fireEvent.change(slider, { target: { value: String(volume) } })
      fireEvent.pointerUp(slider)
      expect(tauriMocks.setSoundVolume).toHaveBeenLastCalledWith(volume / 100)
      expect(useConfigStore.getState().volume).toBe(volume)
    }
  })

  it('restores the sound switch on failure and clears the warning on retry', async () => {
    useConfigStore.setState({ soundEnabled: true })
    tauriMocks.setSoundEnabled.mockRejectedValueOnce('Read-only configuration')
    render(<IslandSection activeView="notify" />)
    const toggle = screen.getByRole('switch', { name: 'settings.enableSounds' })

    fireEvent.click(toggle)
    expect(await screen.findByRole('alert')).toHaveTextContent('settings.soundSaveFailed')
    expect(toggle).toHaveAttribute('aria-checked', 'true')
    fireEvent.click(toggle)
    await waitFor(() => expect(screen.queryByRole('alert')).not.toBeInTheDocument())
    expect(toggle).toHaveAttribute('aria-checked', 'false')
    act(() => useConfigStore.setState({ soundEnabled: true }))
  })

  it('uses the configured default volume and reports a partial reset without skipping later settings', async () => {
    useConfigStore.setState({ volume: 35, soundEnabled: false })
    tauriMocks.setSoundEnabled.mockRejectedValueOnce('Read-only configuration')
    render(<IslandSection activeView="overview" />)

    fireEvent.click(screen.getByRole('button', { name: 'settings.reset' }))
    expect(await screen.findByRole('alert')).toHaveTextContent('settings.islandResetFailed')
    expect(tauriMocks.setSoundVolume).toHaveBeenCalledWith(0.7)
    expect(tauriMocks.setProbeSessionFilter).toHaveBeenCalledWith(false)
    expect(tauriMocks.setDisplayId).toHaveBeenCalledWith('auto')
    expect(useConfigStore.getState().soundEnabled).toBe(false)
    act(() => useConfigStore.setState({ soundEnabled: true }))
  })

  it('localizes sound event labels and explains probe session filtering', async () => {
    render(<SettingsApp onClose={vi.fn()} />)

    fireEvent.click(screen.getByText('settings.island.title'))
    fireEvent.click(screen.getByRole('button', { name: /Notifications/ }))

    await waitFor(() => expect(screen.getByText('会话开始')).toBeInTheDocument())
    expect(screen.getByText('权限请求')).toBeInTheDocument()
    expect(screen.getByText('上下文压缩')).toBeInTheDocument()
    expect(screen.queryByText('Session Started')).not.toBeInTheDocument()
    expect(screen.getByText('静音很快结束的后台探测会话，避免连接检查、模型探测等短任务播放提示音。')).toBeInTheDocument()
  })

  it('previews notification sounds without rewriting the saved event rule', async () => {
    useConfigStore.setState({
      soundRules: {
        ...useConfigStore.getState().soundRules,
        'session-start': { enabled: false, sound: 'builtin:hero' },
      },
    })
    render(<SettingsApp onClose={vi.fn()} />)

    fireEvent.click(screen.getByText('settings.island.title'))
    fireEvent.click(screen.getByRole('button', { name: /Notifications/ }))

    const row = (await screen.findByText('会话开始')).closest('.sound-event-row')!
    expect(screen.getByRole('switch', { name: '会话开始' })).toHaveAttribute('aria-checked', 'false')
    fireEvent.click(row.querySelector('.sound-event-row__play')!)

    await waitFor(() => expect(tauriMocks.previewSound).toHaveBeenCalledWith('session-start', 'builtin:hero'))
    expect(tauriMocks.setSoundEventRule).not.toHaveBeenCalled()
  })

  it('records and clears in-window shortcuts from the shortcuts page', async () => {
    render(<SettingsApp onClose={vi.fn()} />)

    fireEvent.click(screen.getByText('settings.island.title'))
    fireEvent.click(screen.getByRole('button', { name: /Shortcuts/ }))

    await waitFor(() => expect(screen.getByText('Toggle Panel')).toBeInTheDocument())
    expect(screen.getByText('Collapse Panel')).toBeInTheDocument()
    expect(screen.getByText('Open Settings')).toBeInTheDocument()
    expect(screen.queryByText('Expand Panel')).not.toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: /Show advanced shortcuts/ }))
    await waitFor(() => expect(screen.getByText('Expand Panel')).toBeInTheDocument())
    const row = screen.getByText('Expand Panel').closest('.shortcuts-row')!
    const editButtons = row.querySelectorAll('.shortcuts-row__edit')
    fireEvent.click(editButtons[editButtons.length - 1]!)
    fireEvent.keyDown(window, { key: 'k', metaKey: isApplePlatform(), ctrlKey: !isApplePlatform(), shiftKey: true })

    const expectedShortcut = isApplePlatform() ? '⌘+⇧+K' : 'Ctrl+Shift+K'
    const expectedParts = isApplePlatform() ? ['⌘', '⇧', 'K'] : ['Ctrl', 'Shift', 'K']
    expect(useConfigStore.getState().shortcuts.find((shortcut) => shortcut.action === 'expand-panel')?.keys).toBe(expectedShortcut)
    for (const part of expectedParts) expect(row).toHaveTextContent(part)

    fireEvent.click(row.querySelector('.shortcuts-row__clear')!)

    expect(useConfigStore.getState().shortcuts.find((shortcut) => shortcut.action === 'expand-panel')?.keys).toBe('')
    expect(row).toHaveTextContent('Off')
  })

  it('syncs global shortcut controls and rolls back failed native registration', async () => {
    tauriMocks.setGlobalActionShortcuts.mockRejectedValueOnce(new Error('already registered'))
    render(<SettingsApp onClose={vi.fn()} />)

    fireEvent.click(screen.getByText('settings.island.title'))
    fireEvent.click(screen.getByRole('button', { name: /Shortcuts/ }))

    await waitFor(() => expect(screen.getByText('Approve current permission')).toBeInTheDocument())
    const row = screen.getByText('Approve current permission').closest('.setting-row')!
    fireEvent.click(row.querySelector('[role="switch"]')!)

    expect(tauriMocks.setGlobalActionShortcuts).toHaveBeenCalledWith(expect.objectContaining({
      approve: 'CommandOrControl+Shift+A',
      approveEnabled: true,
    }))
    await waitFor(() => expect(useConfigStore.getState().shortcutApproveEnabled).toBe(false))
    expect(screen.getByRole('alert')).toHaveTextContent('already registered')
  })
})
