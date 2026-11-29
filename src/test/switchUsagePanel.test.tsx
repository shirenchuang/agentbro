import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { SwitchAppTabs } from '../components/settings/sections/switch/SwitchAppTabs'
import { SwitchUsagePanel } from '../components/settings/sections/switch/SwitchUsagePanel'
import { switchApi } from '../services/switchApi'
import type { DailyCost, ModelUsage, ProviderUsage, UsageSummary } from '../services/switchApi'
import { useSwitchStore } from '../stores/switchStore'

function deferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (reason: Error) => void
  const promise = new Promise<T>((done, fail) => {
    resolve = done
    reject = fail
  })
  return { promise, resolve, reject }
}

function usageRequest() {
  const summary = deferred<UsageSummary>()
  const byProvider = deferred<ProviderUsage[]>()
  const byModel = deferred<ModelUsage[]>()
  const daily = deferred<DailyCost[]>()
  vi.mocked(switchApi.getUsageSummary).mockReturnValueOnce(summary.promise)
  vi.mocked(switchApi.getUsageByProvider).mockReturnValueOnce(byProvider.promise)
  vi.mocked(switchApi.getUsageByModel).mockReturnValueOnce(byModel.promise)
  vi.mocked(switchApi.getDailyCost).mockReturnValueOnce(daily.promise)

  return {
    summary,
    byProvider,
    byModel,
    daily,
    complete(label: string, day: string, count: number) {
      summary.resolve({ total_requests: count, total_cost_usd: 0.15, total_input_tokens: 100, total_output_tokens: 200 })
      byProvider.resolve([{ provider_id: label + '-provider', request_count: 1, input_tokens: 1, output_tokens: 1, cost_usd: 0.15 }])
      byModel.resolve([{ model_id: label + '-model', request_count: 1, input_tokens: 1, output_tokens: 1, cost_usd: 0.15 }])
      daily.resolve([{ date: day, request_count: 1, cost_usd: 0.15 }])
    },
  }
}

beforeEach(() => {
  useSwitchStore.setState(useSwitchStore.getInitialState(), true)
  vi.spyOn(switchApi, 'getUsageSummary')
  vi.spyOn(switchApi, 'getUsageByProvider')
  vi.spyOn(switchApi, 'getUsageByModel')
  vi.spyOn(switchApi, 'getDailyCost')
})

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
})

describe('Agent Monitor usage scope', () => {
  it('keeps all four results from the selected period when an older range arrives last', async () => {
    const original = usageRequest()
    const recent = usageRequest()
    render(<SwitchUsagePanel />)
    await waitFor(() => expect(switchApi.getUsageSummary).toHaveBeenCalledWith('claude', 30))

    fireEvent.click(screen.getByRole('button', { name: '7 天' }))
    await waitFor(() => expect(switchApi.getUsageSummary).toHaveBeenLastCalledWith('claude', 7))
    await act(async () => recent.complete('current', '2026-11-26', 77))
    await act(async () => original.complete('obsolete', '2026-11-02', 303))

    expect(screen.getByText('77')).toBeInTheDocument()
    expect(screen.getByText('current-provider')).toBeInTheDocument()
    expect(screen.getByText('current-model')).toBeInTheDocument()
    expect(screen.getByTitle('2026-11-26: $0.15 (1 次请求)')).toBeInTheDocument()
    expect(screen.queryByText('obsolete-provider')).not.toBeInTheDocument()
    expect(screen.queryByText('obsolete-model')).not.toBeInTheDocument()
    expect(screen.queryByTitle('2026-11-02: $0.15 (1 次请求)')).not.toBeInTheDocument()

    for (const query of [switchApi.getUsageByProvider, switchApi.getUsageByModel, switchApi.getDailyCost]) {
      expect(query).toHaveBeenLastCalledWith('claude', 7)
    }
  })

  it('clears data immediately and ignores results from the old Agent', async () => {
    const initial = usageRequest()
    const previousAgent = usageRequest()
    const currentAgent = usageRequest()
    render(<><SwitchAppTabs /><SwitchUsagePanel /></>)
    await waitFor(() => expect(switchApi.getUsageSummary).toHaveBeenCalledWith('claude', 30))
    await act(async () => initial.complete('claude-old', '2026-11-15', 30))
    expect(screen.getByText('claude-old-provider')).toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: '7 天' }))
    expect(screen.queryByText('claude-old-provider')).not.toBeInTheDocument()
    await waitFor(() => expect(switchApi.getUsageSummary).toHaveBeenLastCalledWith('claude', 7))
    fireEvent.click(screen.getByRole('button', { name: 'OpenCode' }))
    await waitFor(() => expect(switchApi.getUsageSummary).toHaveBeenLastCalledWith('opencode', 7))

    await act(async () => previousAgent.complete('claude-late', '2026-11-25', 41))
    expect(screen.getByRole('status')).toHaveTextContent('加载中...')
    expect(screen.queryByText('claude-late-provider')).not.toBeInTheDocument()
    await act(async () => currentAgent.complete('opencode', '2026-11-26', 42))
    expect(screen.getByText('opencode-provider')).toBeInTheDocument()
  })

  it('ignores requests from the first visit to a period and its neighboring period', async () => {
    const first = usageRequest()
    const other = usageRequest()
    const returned = usageRequest()
    render(<SwitchUsagePanel />)
    await waitFor(() => expect(switchApi.getUsageSummary).toHaveBeenCalledTimes(1))
    fireEvent.click(screen.getByRole('button', { name: '90 天' }))
    await waitFor(() => expect(switchApi.getUsageSummary).toHaveBeenCalledTimes(2))
    fireEvent.click(screen.getByRole('button', { name: '30 天' }))
    await waitFor(() => expect(switchApi.getUsageSummary).toHaveBeenCalledTimes(3))

    await act(async () => {
      first.complete('first-visit', '2026-11-01', 19)
      other.summary.reject(new Error('obsolete error'))
    })
    expect(screen.getByRole('status')).toHaveTextContent('加载中...')
    expect(screen.queryByText('first-visit-provider')).not.toBeInTheDocument()
    expect(screen.queryByRole('alert')).not.toBeInTheDocument()

    await act(async () => returned.complete('returned', '2026-11-27', 28))
    expect(screen.getByText('returned-provider')).toBeInTheDocument()
  })

  it('shows the current error and retries the same scope before publishing a complete snapshot', async () => {
    const failed = usageRequest()
    const retry = usageRequest()
    render(<SwitchUsagePanel />)
    await waitFor(() => expect(switchApi.getUsageSummary).toHaveBeenCalledTimes(1))
    await act(async () => failed.byModel.reject(new Error('network failure')))
    expect(screen.getByRole('alert')).toHaveTextContent('network failure')
    expect(screen.queryByText('加载中...')).not.toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: '重试' }))
    await waitFor(() => expect(switchApi.getUsageSummary).toHaveBeenCalledTimes(2))
    expect(switchApi.getUsageSummary).toHaveBeenLastCalledWith('claude', 30)
    await act(async () => retry.byProvider.resolve([]))
    expect(screen.getByRole('status')).toHaveTextContent('加载中...')
    expect(screen.queryByRole('alert')).not.toBeInTheDocument()

    await act(async () => retry.complete('restored', '2026-11-27', 50))
    expect(screen.getByText('restored-model')).toBeInTheDocument()
  })
})
