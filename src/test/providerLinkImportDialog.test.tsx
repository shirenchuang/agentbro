import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { ProviderLinkImportDialog } from '../components/settings/sections/switch/ProviderLinkImportDialog'
import { switchApi } from '../services/switchApi'
import type { ProviderLinkPreview } from '../services/switchApi'
import en from '../i18n/locales/en.json'

const target = 'switch-provider-link-available'
const events = vi.hoisted(() => ({
  listen: vi.fn<(name: string, callback: () => void) => Promise<() => void>>(),
}))

vi.mock('@tauri-apps/api/event', () => events)
vi.mock('../services/tauriApi', () => ({ isTauri: () => true }))
vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string) => en.settings.providerLinkImport[
      key.split('.').at(-1) as keyof typeof en.settings.providerLinkImport
    ],
  }),
}))

const fixture: ProviderLinkPreview = {
  id: 'first',
  status: 'ready',
  appType: 'claude',
  name: '团队供应商',
  endpoints: ['https://example.com/v1'],
  hasApiKey: true,
  model: null,
}

let notify: () => void
let pending: ProviderLinkPreview | null

beforeEach(() => {
  pending = null
  events.listen.mockImplementation(async (_name, callback) => {
    notify = callback
    return vi.fn<() => void>()
  })
  vi.spyOn(switchApi, 'getPendingProviderLink').mockImplementation(async () => pending)
  vi.spyOn(switchApi, 'resolveProviderLink').mockImplementation(async (_id, save) => {
    pending = null
    return save ? 'claude' : null
  })
})

afterEach(() => {
  cleanup()
  vi.clearAllMocks()
  vi.restoreAllMocks()
})

describe('provider link import', () => {
  it('loads an import queued before Settings mounts and saves after confirmation', async () => {
    pending = fixture
    const onImported = vi.fn()
    render(<ProviderLinkImportDialog onImported={onImported} />)

    const dialog = await screen.findByRole('dialog', { name: 'Import provider' })
    expect(within(dialog).getByText('团队供应商')).toBeInTheDocument()
    expect(within(dialog).getByText('Claude Code')).toBeInTheDocument()
    expect(within(dialog).getByText('https://example.com/v1')).toBeInTheDocument()
    expect(within(dialog).getByText('Provided · hidden')).toBeInTheDocument()
    expect(switchApi.resolveProviderLink).not.toHaveBeenCalled()
    fireEvent.click(within(dialog).getByRole('button', { name: 'Import provider' }))
    await waitFor(() => expect(onImported).toHaveBeenCalledExactlyOnceWith('claude'))
    expect(switchApi.resolveProviderLink).toHaveBeenCalledExactlyOnceWith('first', true)
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
  })

  it('opens in running Settings and cancellation dismisses the pending link', async () => {
    const onImported = vi.fn()
    render(<ProviderLinkImportDialog onImported={onImported} />)
    await waitFor(() => expect(switchApi.getPendingProviderLink).toHaveBeenCalledOnce())
    expect(events.listen).toHaveBeenCalledWith(target, expect.any(Function))

    pending = fixture
    await act(async () => notify())
    const dialog = screen.getByRole('dialog')
    fireEvent.click(within(dialog).getByRole('button', { name: 'Cancel' }))
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument())
    expect(switchApi.resolveProviderLink).toHaveBeenCalledExactlyOnceWith('first', false)
    expect(onImported).not.toHaveBeenCalled()
  })

  it('explains an unsupported resource and only offers to close the preview', async () => {
    pending = { id: 'invalid', status: 'invalid', error: 'unsupportedResource' }
    render(<ProviderLinkImportDialog onImported={vi.fn()} />)
    const dialog = await screen.findByRole('dialog')
    expect(within(dialog).getByRole('alert')).toHaveTextContent('unsupported import type')
    expect(within(dialog).queryByRole('button', { name: 'Import provider' })).not.toBeInTheDocument()
    fireEvent.click(within(dialog).getByRole('button', { name: 'Close' }))
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument())
    expect(switchApi.resolveProviderLink).toHaveBeenCalledExactlyOnceWith('invalid', false)
  })
})
