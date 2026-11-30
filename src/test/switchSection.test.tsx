import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { SwitchSection } from '../components/settings/sections/SwitchSection'
import { SwitchAppTabs } from '../components/settings/sections/switch/SwitchAppTabs'
import { SwitchProviderEditor } from '../components/settings/sections/switch/SwitchProviderEditor'
import { SwitchPromptEditor } from '../components/settings/sections/switch/SwitchPromptEditor'
import { SwitchPromptList } from '../components/settings/sections/switch/SwitchPromptList'
import { switchApi } from '../services/switchApi'
import type { ProviderHealthInfo, SpeedTestResult, SwitchAppType, SwitchPrompt, SwitchProvider } from '../services/switchApi'
import { useSwitchStore } from '../stores/switchStore'

function deferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (error: Error) => void
  const promise = new Promise<T>((done, fail) => { resolve = done; reject = fail })
  return { promise, resolve, reject }
}

function provider(appType: SwitchAppType, name: string): SwitchProvider {
  return {
    id: 'shared-id',
    app_type: appType,
    name,
    settings_config: {},
    meta: {},
    is_current: false,
    in_failover_queue: false,
  }
}

function prompt(appType: SwitchAppType, name: string): SwitchPrompt {
  return { id: 'shared-id', app_type: appType, name, content: 'Sample prompt', enabled: true }
}

const state = useSwitchStore.getState

beforeEach(() => {
  useSwitchStore.setState(useSwitchStore.getInitialState(), true)
  vi.spyOn(switchApi, 'listProviders').mockResolvedValue([])
  vi.spyOn(switchApi, 'listPrompts').mockResolvedValue([])
  vi.spyOn(switchApi, 'listPresets').mockResolvedValue([])
})

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
})

describe('Agent Switch tab ownership', () => {
  it('keeps newer lists when the original tab responds after a rapid switch and return', async () => {
    const oldProviders = deferred<SwitchProvider[]>()
    const oldPrompts = deferred<SwitchPrompt[]>()
    vi.mocked(switchApi.listProviders).mockReturnValueOnce(oldProviders.promise)
    vi.mocked(switchApi.listPrompts).mockReturnValueOnce(oldPrompts.promise)
    const pendingProviders = state().loadProviders()
    const pendingPrompts = state().loadPrompts()
    state().setActiveAppType('opencode')
    state().setActiveAppType('claude')
    vi.mocked(switchApi.listProviders).mockResolvedValue([provider('claude', 'Current provider')])
    vi.mocked(switchApi.listPrompts).mockResolvedValue([prompt('claude', 'Current prompt')])
    await Promise.all([state().loadProviders(), state().loadPrompts()])

    oldProviders.resolve([provider('claude', 'Old provider')])
    oldPrompts.resolve([prompt('claude', 'Old prompt')])
    await Promise.all([pendingProviders, pendingPrompts])
    expect(state().providers.map((item) => item.name)).toEqual(['Current provider'])
    expect(state().prompts.map((item) => item.name)).toEqual(['Current prompt'])
  })

  it('keeps loading and error state tied to the latest refresh of each list', async () => {
    const oldProviders = deferred<SwitchProvider[]>()
    const newProviders = deferred<SwitchProvider[]>()
    const oldPrompts = deferred<SwitchPrompt[]>()
    const newPrompts = deferred<SwitchPrompt[]>()
    vi.mocked(switchApi.listProviders).mockReturnValueOnce(oldProviders.promise).mockReturnValueOnce(newProviders.promise)
    vi.mocked(switchApi.listPrompts).mockReturnValueOnce(oldPrompts.promise).mockReturnValueOnce(newPrompts.promise)
    const pending = [state().loadProviders(), state().loadPrompts()]
    const recent = [state().loadProviders(), state().loadPrompts()]

    oldProviders.reject(new Error('obsolete provider error'))
    oldPrompts.resolve([prompt('claude', 'Obsolete prompt')])
    await Promise.all(pending)
    expect(state()).toMatchObject({ error: null, loading: true, promptsLoading: true, providers: [], prompts: [] })

    newProviders.resolve([provider('claude', 'Latest provider')])
    newPrompts.reject(new Error('current prompt error'))
    await Promise.all(recent)
    expect(state()).toMatchObject({ loading: false, promptsLoading: false, prompts: [] })
    expect(state().providers[0]?.name).toBe('Latest provider')
    expect(state().error).toContain('current prompt error')
  })

  it('removes the old confirmation and sends the visible provider to the correct agent even with the same ID', async () => {
    vi.mocked(switchApi.listProviders).mockImplementation(async (appType) => [provider(appType, appType + ' provider')])
    const select = vi.spyOn(switchApi, 'setCurrent').mockResolvedValue(undefined)
    const remove = vi.spyOn(switchApi, 'deleteProvider').mockResolvedValue(undefined)
    render(<SwitchSection />)
    const oldCard = (await screen.findByText('claude provider')).closest('.switch-provider-card') as HTMLElement
    fireEvent.click(within(oldCard).getByTitle('删除'))
    expect(screen.getByText(/确定删除该供应商/)).toBeInTheDocument()

    await act(async () => fireEvent.click(screen.getByRole('button', { name: 'OpenCode' })))
    expect(screen.queryByText(/确定删除该供应商/)).not.toBeInTheDocument()
    const currentCard = (await screen.findByText('opencode provider')).closest('.switch-provider-card') as HTMLElement
    await act(async () => fireEvent.click(within(currentCard).getByTitle('启用')))
    await waitFor(() => expect(select).toHaveBeenCalledWith('opencode', 'shared-id'))
    expect(remove).not.toHaveBeenCalled()
  })

  it('does not reload a different app or surface a write error from an earlier visit', async () => {
    const update = deferred<void>()
    const remove = deferred<void>()
    const select = vi.spyOn(switchApi, 'setCurrent').mockReturnValue(update.promise)
    const deletePrompt = vi.spyOn(switchApi, 'deletePrompt').mockReturnValue(remove.promise)
    const pending = [state().setCurrent('claude', 'shared-id'), state().deletePrompt('claude', 'shared-id')]

    state().setActiveAppType('opencode')
    update.resolve(undefined)
    await pending[0]
    expect(switchApi.listProviders).not.toHaveBeenCalled()
    expect(select).toHaveBeenCalledWith('claude', 'shared-id')
    expect(deletePrompt).toHaveBeenCalledWith('shared-id', 'claude')

    state().setActiveAppType('claude')
    remove.reject(new Error('failed during earlier visit'))
    await pending[1]
    expect(state().error).toBeNull()
  })

  it('keeps provider and Prompt save requests tied to the edited records', async () => {
    useSwitchStore.setState({ activeAppType: 'opencode' })
    const saveProvider = vi.spyOn(switchApi, 'updateProvider').mockResolvedValue(undefined)
    const savePrompt = vi.spyOn(switchApi, 'updatePrompt').mockResolvedValue(undefined)
    const changeProvider = render(<SwitchProviderEditor provider={provider('claude', 'Existing provider')} onClose={() => {}} />)
    await act(async () => fireEvent.click(screen.getByRole('button', { name: '保存' })))
    expect(saveProvider).toHaveBeenCalledWith(expect.objectContaining({ id: 'shared-id', app_type: 'claude' }))
    changeProvider.unmount()

    render(<SwitchPromptEditor prompt={prompt('claude', 'Existing prompt')} onClose={() => {}} />)
    await act(async () => fireEvent.click(screen.getByRole('button', { name: '保存' })))
    expect(savePrompt).toHaveBeenCalledWith(expect.objectContaining({ id: 'shared-id', app_type: 'claude' }))
  })

  it('saves the OpenAI Direct preset endpoint for Codex as a native base URL', async () => {
    const endpoint = 'https://api.openai.com/v1'
    useSwitchStore.setState({
      activeAppType: 'codex',
      presets: [{
        id: 'openai-direct', name: 'OpenAI Direct', category: 'official',
        icon: 'openai', icon_color: '', website_url: '', description: '',
        supported_apps: ['codex'], settings_template: { baseUrl: endpoint },
      }],
    })
    const saveProvider = vi.spyOn(switchApi, 'createProvider').mockResolvedValue(undefined)
    render(<SwitchProviderEditor provider={null} onClose={() => {}} />)
    fireEvent.click(screen.getByRole('button', { name: /OpenAI Direct/ }))
    expect(screen.getByDisplayValue(endpoint)).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: '保存' }))
    await waitFor(() => expect(saveProvider).toHaveBeenCalledWith(expect.objectContaining({
      app_type: 'codex', settings_config: { baseUrl: endpoint },
    })))
  })

  it('scopes Prompt confirmations and toggles to their agent', async () => {
    vi.mocked(switchApi.listPrompts).mockImplementation(async (appType) => [prompt(appType, appType + ' prompt')])
    const toggle = vi.spyOn(switchApi, 'togglePrompt').mockResolvedValue(undefined)
    const remove = vi.spyOn(switchApi, 'deletePrompt').mockResolvedValue(undefined)
    render(<><SwitchAppTabs /><SwitchPromptList /></>)
    await screen.findByText('claude prompt')
    fireEvent.click(screen.getByRole('button', { name: '删除' }))
    expect(screen.getByText(/确定删除该 Prompt/)).toBeInTheDocument()

    await act(async () => fireEvent.click(screen.getByRole('button', { name: 'OpenCode' })))
    expect(screen.queryByText(/确定删除该 Prompt/)).not.toBeInTheDocument()
    await screen.findByText('opencode prompt')
    await act(async () => fireEvent.click(screen.getByRole('checkbox')))
    expect(toggle).toHaveBeenCalledWith('shared-id', 'opencode')
    expect(remove).not.toHaveBeenCalled()
  })

  it('clears health results and stops an earlier tab’s remaining batch tests', async () => {
    const slowTest = deferred<SpeedTestResult>()
    const test = vi.spyOn(switchApi, 'speedTest').mockReturnValueOnce(slowTest.promise).mockResolvedValue({
      provider_id: 'shared-id', success: true, reachable: true, latency_ms: 20, status_code: 200,
    })
    const row = (provider_name: string, provider_id = 'shared-id'): ProviderHealthInfo => ({
      provider_name, provider_id, is_current: false, has_api_key: true, base_url: '', check_availability: 'ready',
    })
    vi.spyOn(switchApi, 'getProviderHealth').mockImplementation(async (appType) =>
      appType === 'claude' ? [row('Claude health'), row('Other Claude health', 'other-id')] : [row('OpenCode health')])
    render(<SwitchSection />)
    await act(async () => fireEvent.click(screen.getByRole('button', { name: '健康检测' })))
    await screen.findByText('Claude health', { exact: true })
    fireEvent.click(screen.getByRole('button', { name: '全部测试' }))
    expect(test).toHaveBeenLastCalledWith('claude', 'shared-id')

    await act(async () => fireEvent.click(screen.getByRole('button', { name: 'OpenCode' })))
    await screen.findByText('OpenCode health')
    expect(screen.queryByText('Claude health', { exact: true })).not.toBeInTheDocument()

    await act(async () => slowTest.resolve({ provider_id: 'shared-id', success: true, reachable: true, latency_ms: 123, status_code: 200 }))
    expect(test).toHaveBeenCalledTimes(1)
    expect(screen.queryByText('123ms')).not.toBeInTheDocument()
    await act(async () => fireEvent.click(screen.getByRole('button', { name: '测试' })))
    expect(test).toHaveBeenLastCalledWith('opencode', 'shared-id')
    expect(await screen.findByText('20ms')).toBeInTheDocument()
  })

  it('shows that a reachable gateway rejected authentication and skips client-managed checks', async () => {
    useSwitchStore.setState({ activeAppType: 'codex' })
    vi.spyOn(switchApi, 'getProviderHealth').mockResolvedValue([
      { provider_id: 'native', provider_name: 'Built-in Codex', is_current: true, has_api_key: false, base_url: '', check_availability: 'native_account' },
      { provider_id: 'gateway', provider_name: 'Imported gateway', is_current: false, has_api_key: true, base_url: 'https://gateway.example.invalid/v1', check_availability: 'ready' },
    ])
    const test = vi.spyOn(switchApi, 'speedTest').mockResolvedValue({
      provider_id: 'gateway', success: false, reachable: true, latency_ms: 31, status_code: 401, error: 'HTTP 401',
    })
    render(<SwitchSection />)
    await act(async () => fireEvent.click(screen.getByRole('button', { name: '健康检测' })))
    expect(await screen.findByText('由客户端鉴权')).toBeInTheDocument()
    const nativeCard = screen.getByText('Built-in Codex').closest('.switch-health-card') as HTMLElement
    expect(within(nativeCard).getByRole('button', { name: '测试' })).toBeDisabled()
    fireEvent.click(screen.getByRole('button', { name: '全部测试' }))
    expect(await screen.findByText('鉴权失败（HTTP 401）')).toBeInTheDocument()
    expect(screen.getByText('服务可达')).toBeInTheDocument()
    expect(screen.getByText('31ms')).toBeInTheDocument()
    expect(test).toHaveBeenCalledExactlyOnceWith('codex', 'gateway')
  })
})
