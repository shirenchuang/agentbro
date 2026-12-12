import { act, renderHook } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { selectReleaseDownloadAsset, useUpdater } from '../hooks/useUpdater'
import { useConfigStore } from '../stores/configStore'

const mocks = vi.hoisted(() => ({
  check: vi.fn(),
  isHomebrewInstall: vi.fn(),
  isWindowsPlatform: vi.fn(),
  open: vi.fn(),
  restartApp: vi.fn(),
}))

vi.mock('@tauri-apps/plugin-updater', () => ({ check: mocks.check }))
vi.mock('@tauri-apps/plugin-shell', () => ({ open: mocks.open }))
vi.mock('../utils/platform', async (importOriginal) => ({
  ...await importOriginal<typeof import('../utils/platform')>(),
  isWindowsPlatform: mocks.isWindowsPlatform,
}))
vi.mock('../services/tauriApi', async (importOriginal) => ({
  ...await importOriginal<typeof import('../services/tauriApi')>(),
  isTauri: () => true,
  isHomebrewInstall: mocks.isHomebrewInstall,
  restartApp: mocks.restartApp,
  getCurrentAppVersion: async () => '3.7.0',
}))

function uploaded(name: string) {
  return {
    name,
    state: 'uploaded',
    browser_download_url: `https://github.com/shirenchuang/agentbro/releases/download/v3.7.1/${name}`,
  }
}

const assets = [
  uploaded('AgentBro_latest_universal.dmg'),
  uploaded('AgentBro_latest_x64.msi'),
  uploaded('AgentBro_latest_x64-setup.exe'),
]

describe('selectReleaseDownloadAsset', () => {
  it('prefers the Windows setup executable on Windows', () => {
    expect(selectReleaseDownloadAsset(assets, 'windows')?.name).toBe('AgentBro_latest_x64-setup.exe')
  })

  it('falls back to the Windows MSI when the setup executable is absent', () => {
    expect(selectReleaseDownloadAsset(assets.slice(0, 2), 'windows')?.name).toBe('AgentBro_latest_x64.msi')
  })

  it('keeps the universal DMG for macOS', () => {
    expect(selectReleaseDownloadAsset(assets, 'macos')?.name).toBe('AgentBro_latest_universal.dmg')
  })

  it('uses the versioned MSI when the setup asset is still uploading', () => {
    const setup = { ...assets[2], state: 'starter' }
    const msi = uploaded('AgentBro_3.7.1_x64_en-US.msi')
    expect(selectReleaseDownloadAsset([setup, msi], 'windows')).toBe(msi)
  })
})

function releaseResponse(releaseAssets: typeof assets) {
  return new Response(JSON.stringify({
    tag_name: 'v3.7.1',
    body: 'Release notes',
    published_at: '2026-11-28T00:00:00Z',
    assets: releaseAssets,
  }))
}

describe('useUpdater checks for a published installer', () => {
  const fetchRelease = vi.fn()
  const preferences = {
    autoCheckUpdate: useConfigStore.getState().autoCheckUpdate,
    autoInstallUpdate: useConfigStore.getState().autoInstallUpdate,
  }

  beforeEach(() => {
    vi.resetAllMocks()
    vi.stubGlobal('fetch', fetchRelease)
    useConfigStore.setState({ autoCheckUpdate: false, autoInstallUpdate: false })
    mocks.isHomebrewInstall.mockResolvedValue(false)
    mocks.isWindowsPlatform.mockReturnValue(true)
    mocks.check.mockResolvedValue(null)
  })

  afterEach(() => {
    vi.unstubAllGlobals()
    act(() => useConfigStore.setState(preferences))
  })

  it('waits for the Windows installer and opens the uploaded asset on a subsequent check', async () => {
    mocks.check.mockRejectedValue(new Error('Windows target missing from the signed manifest'))
    fetchRelease
      .mockResolvedValueOnce(releaseResponse([assets[0], { ...assets[2], state: 'starter' }]))
      .mockResolvedValueOnce(releaseResponse(assets))
    const { result } = renderHook(() => useUpdater())

    await act(() => result.current.checkForUpdate())
    expect(result.current).toMatchObject({ status: 'installer-pending', version: '3.7.1', manualDownloadUrl: null })
    await act(() => result.current.installUpdate())
    expect(mocks.open).not.toHaveBeenCalled()

    await act(() => result.current.checkForUpdate())
    expect(result.current.status).toBe('available')
    await act(() => result.current.installUpdate())
    expect(mocks.open).toHaveBeenCalledExactlyOnceWith(assets[2].browser_download_url)
  })

  it('keeps the installer available for retry when opening the download fails', async () => {
    fetchRelease.mockResolvedValueOnce(releaseResponse(assets))
    mocks.open.mockRejectedValueOnce('Browser unavailable')
    const { result } = renderHook(() => useUpdater())
    await act(() => result.current.checkForUpdate())

    await act(() => result.current.installUpdate())
    expect(result.current).toMatchObject({ status: 'available', error: 'Browser unavailable' })
    await act(() => result.current.installUpdate())
    expect(mocks.open).toHaveBeenCalledTimes(2)
    expect(result.current.error).toBeNull()
  })

  it('returns to the available update after a download error and lets the user retry', async () => {
    const downloadAndInstall = vi.fn().mockRejectedValueOnce(new Error('Connection interrupted')).mockResolvedValueOnce(undefined)
    mocks.check.mockResolvedValue({ version: '3.7.1', downloadAndInstall })
    const { result } = renderHook(() => useUpdater())
    await act(() => result.current.checkForUpdate())

    await act(() => result.current.installUpdate())
    expect(result.current).toMatchObject({ status: 'available', error: 'Connection interrupted', downloadProgress: null })
    await act(() => result.current.installUpdate())
    expect(result.current).toMatchObject({ status: 'ready', error: null })
    expect(downloadAndInstall).toHaveBeenCalledTimes(2)
  })

  it('preserves an installed update after a failed restart and retries without downloading again', async () => {
    const downloadAndInstall = vi.fn().mockResolvedValue(undefined)
    mocks.check.mockResolvedValue({ version: '3.7.1', downloadAndInstall })
    mocks.restartApp.mockRejectedValueOnce(new Error('Restart denied'))
    const { result } = renderHook(() => useUpdater())
    await act(() => result.current.checkForUpdate())
    await act(() => result.current.installUpdate({ automatic: true }))

    await act(() => result.current.installUpdate())
    expect(result.current).toMatchObject({ status: 'ready', error: 'Restart denied', restartPending: false })
    await act(() => result.current.installUpdate())
    expect(mocks.restartApp).toHaveBeenCalledTimes(2)
    expect(downloadAndInstall).toHaveBeenCalledOnce()
    expect(result.current.error).toBeNull()
  })

  it('reports unsuccessful fallback copies and removes the temporary input', async () => {
    mocks.isHomebrewInstall.mockResolvedValue(true)
    fetchRelease.mockResolvedValueOnce(releaseResponse([]))
    const { result } = renderHook(() => useUpdater())
    await act(() => result.current.checkForUpdate())
    const copy = vi.fn().mockReturnValueOnce(false).mockReturnValueOnce(true)
    Object.defineProperty(document, 'execCommand', { configurable: true, value: copy })
    try {
      await act(() => result.current.installUpdate())
      expect(result.current.error).toBeTruthy()
      expect(document.querySelector('textarea')).toBeNull()
      await act(() => result.current.installUpdate())
      expect(result.current.error).toBeNull()
      expect(copy).toHaveBeenCalledTimes(2)
    } finally {
      Reflect.deleteProperty(document, 'execCommand')
    }
  })

  it('checks the Windows release even when the signed feed returns no update', async () => {
    fetchRelease.mockResolvedValueOnce(releaseResponse(assets))
    const { result } = renderHook(() => useUpdater())

    await act(() => result.current.checkForUpdate())

    expect(result.current).toMatchObject({
      status: 'available',
      manualDownloadUrl: assets[2].browser_download_url,
    })
  })

  it('keeps a signed update available without checking the manual release', async () => {
    mocks.check.mockResolvedValue({ version: '3.7.1', body: 'Signed update' })
    const { result } = renderHook(() => useUpdater())

    await act(() => result.current.checkForUpdate())

    expect(result.current).toMatchObject({ status: 'available', version: '3.7.1', manualDownloadUrl: null })
    expect(fetchRelease).not.toHaveBeenCalled()
  })

  it('accepts a successful no-update result on macOS and keeps the DMG fallback for errors', async () => {
    mocks.isWindowsPlatform.mockReturnValue(false)
    const { result } = renderHook(() => useUpdater())

    await act(() => result.current.checkForUpdate())
    expect(result.current.status).toBe('up-to-date')
    expect(fetchRelease).not.toHaveBeenCalled()

    mocks.check.mockRejectedValue(new Error('Signed feed unavailable'))
    fetchRelease.mockResolvedValueOnce(releaseResponse(assets))
    await act(() => result.current.checkForUpdate())
    expect(result.current).toMatchObject({ status: 'available', manualDownloadUrl: assets[0].browser_download_url })
  })

  it('shows Homebrew updates even when the release lacks a manual installer', async () => {
    mocks.isWindowsPlatform.mockReturnValue(false)
    mocks.isHomebrewInstall.mockResolvedValue(true)
    fetchRelease.mockResolvedValueOnce(releaseResponse([]))
    const { result } = renderHook(() => useUpdater())

    await act(() => result.current.checkForUpdate())

    expect(result.current).toMatchObject({ status: 'available', installChannel: 'homebrew', version: '3.7.1' })
    expect(mocks.check).not.toHaveBeenCalled()
  })
})
