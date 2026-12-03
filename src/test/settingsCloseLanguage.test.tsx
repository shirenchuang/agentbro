import { act, render, waitFor } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { SettingsApp } from '../components/settings/SettingsApp'
import { useConfigStore } from '../stores/configStore'

const mocks = vi.hoisted(() => ({
  language: 'en',
  isTauri: vi.fn(() => true),
  ask: vi.fn<(message: string, options?: Record<string, unknown>) => Promise<boolean>>(),
  onCloseRequested: vi.fn<(handler: (event: { preventDefault: () => void }) => unknown) => void>(),
}))

vi.mock('../services/tauriApi', async (importOriginal) => ({
  ...await importOriginal<typeof import('../services/tauriApi')>(),
  isTauri: mocks.isTauri,
}))

vi.mock('@tauri-apps/api/window', () => ({
  getCurrentWindow: () => ({
    onCloseRequested: (handler: (event: { preventDefault: () => void }) => unknown) => {
      mocks.onCloseRequested(handler)
      return Promise.resolve(() => {})
    },
  }),
}))

vi.mock('@tauri-apps/plugin-dialog', () => ({ ask: mocks.ask }))

vi.mock('../hooks/useUpdater', () => ({
  useUpdater: () => ({
    status: 'downloading',
    installChannel: 'direct',
    version: '3.9.0',
    notes: null,
    date: null,
    error: null,
    manualDownloadUrl: null,
    downloadProgress: { downloaded: 1, total: 2, percent: 50 },
    restartPending: false,
    restartBlockedByActivity: false,
    blockingSessionCount: 0,
    checkForUpdate: vi.fn(),
    installUpdate: vi.fn(),
    dismissUpdate: vi.fn(),
  }),
}))

// `t` is rebuilt on every render and resolves the language captured at that
// render, which is how react-i18next behaves: a `t` captured by a long-lived
// listener keeps returning the previous language.
vi.mock('react-i18next', () => ({
  useTranslation: () => {
    const language = mocks.language
    const table: Record<string, Record<string, string>> = {
      en: {
        'update.closeWhileDownloading': 'An update is downloading.',
        'update.availableTitle': 'Update available',
        'update.closeAnyway': 'Close Anyway',
        'update.keepDownloading': 'Keep Downloading',
      },
      zh: {
        'update.closeWhileDownloading': '正在下载更新。',
        'update.availableTitle': '有可用更新',
        'update.closeAnyway': '仍要关闭',
        'update.keepDownloading': '继续下载',
      },
    }
    const t = (key: string, options?: { defaultValue?: string }) =>
      table[language]?.[key] ?? options?.defaultValue ?? key
    return { t, i18n: { language } }
  },
}))

vi.mock('../components/settings/SettingsSidebar', () => ({ SettingsSidebar: () => null }))
vi.mock('../components/settings/UpdateDialog', () => ({ UpdateDialog: () => null }))
vi.mock('../components/settings/FirstRunWelcome', () => ({ FirstRunWelcome: () => null }))
vi.mock('../components/settings/sections/GeneralSection', () => ({ GeneralSection: () => null }))
vi.mock('../components/settings/sections/IslandSection', () => ({ IslandSection: () => null }))
vi.mock('../components/settings/sections/AgentMonitorSection', () => ({ AgentMonitorSection: () => null }))
vi.mock('../components/settings/sections/AboutSection', () => ({ AboutSection: () => null }))
vi.mock('../components/settings/sections/SwitchSection', () => ({ SwitchSection: () => null }))
vi.mock('../components/settings/sections/RemoteServersSection', () => ({ RemoteServersSection: () => null }))
vi.mock('../components/settings/sections/switch/ProviderLinkImportDialog', () => ({
  ProviderLinkImportDialog: () => null,
}))
vi.mock('../components/skills-v2/SkillManagerSection', () => ({ SkillManagerSection: () => null }))
vi.mock('../components/skills-v2/MarketplaceInstallTaskDock', () => ({
  MarketplaceInstallTaskDock: () => null,
}))

describe('settings close confirmation language', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mocks.language = 'en'
    mocks.isTauri.mockReturnValue(true)
    mocks.ask.mockResolvedValue(true)
    useConfigStore.setState({ autoInstallUpdate: false, analyticsConsentPromptCompleted: true })
  })

  it('confirms a native close in the language selected after the window opened', async () => {
    const onClose = vi.fn()
    render(<SettingsApp onClose={onClose} />)

    await waitFor(() => expect(mocks.onCloseRequested).toHaveBeenCalledTimes(1))
    const handler = mocks.onCloseRequested.mock.calls[0][0]

    // The user switches the UI language while the update is still downloading.
    mocks.language = 'zh'
    act(() => {
      useConfigStore.setState({ autoInstallUpdate: true })
    })

    const event = { preventDefault: vi.fn() }
    await act(async () => {
      await handler(event)
    })

    expect(event.preventDefault).toHaveBeenCalledTimes(1)
    expect(mocks.ask).toHaveBeenCalledTimes(1)
    const [message, options] = mocks.ask.mock.calls[0]
    expect(message).toBe('正在下载更新。')
    expect(options).toMatchObject({
      title: '有可用更新',
      okLabel: '仍要关闭',
      cancelLabel: '继续下载',
    })
    expect(onClose).toHaveBeenCalledTimes(1)
  })
})
