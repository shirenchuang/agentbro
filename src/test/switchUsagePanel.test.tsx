import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { SwitchAppTabs } from '../components/settings/sections/switch/SwitchAppTabs'
import { SwitchUsagePanel } from '../components/settings/sections/switch/SwitchUsagePanel'
import { switchApi } from '../services/switchApi'
import type { UsageReport } from '../services/switchApi'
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
  const request = deferred<UsageReport>()
  vi.mocked(switchApi.getUsageReport).mockReturnValueOnce(request.promise)

  return {
    ...request,
    complete(label: string, day: string, count: number, cost: number | null = 0.15) {
      request.resolve({
        summary: { total_requests: count, total_cost_usd: cost, total_input_tokens: 100, total_output_tokens: 200 },
        byProvider: [{ provider_id: label + '-provider', request_count: count, input_tokens: 100, output_tokens: 200, cost_usd: cost }],
        byModel: [{ model_id: label + '-model', request_count: count, input_tokens: 100, output_tokens: 200, cost_usd: cost }],
        daily: [{ date: day, request_count: count, cost_usd: cost }],
      })
    },
  }
}

beforeEach(() => {
  useSwitchStore.setState(useSwitchStore.getInitialState(), true)
  vi.spyOn(switchApi, 'getUsageReport')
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
    await waitFor(() => expect(switchApi.getUsageReport).toHaveBeenCalledWith('claude', 30))

    fireEvent.click(screen.getByRole('button', { name: '7 天' }))
    await waitFor(() => expect(switchApi.getUsageReport).toHaveBeenLastCalledWith('claude', 7))
    await act(async () => recent.complete('current', '2026-11-26', 77))
    await act(async () => original.complete('obsolete', '2026-11-02', 303))

    expect(screen.getByText('请求数', { selector: 'span' }).previousElementSibling).toHaveTextContent('77')
    expect(screen.getByText('current-provider')).toBeInTheDocument()
    expect(screen.getByText('current-model')).toBeInTheDocument()
    expect(screen.getByTitle('2026-11-26: $0.15 (77 次请求)')).toBeInTheDocument()
    expect(screen.queryByText('obsolete-provider')).not.toBeInTheDocument()
    expect(screen.queryByText('obsolete-model')).not.toBeInTheDocument()
    expect(screen.queryByTitle('2026-11-02: $0.15 (303 次请求)')).not.toBeInTheDocument()
  })

  it('clears data immediately and ignores results from the old Agent', async () => {
    const initial = usageRequest()
    const previousAgent = usageRequest()
    const currentAgent = usageRequest()
    render(<><SwitchAppTabs /><SwitchUsagePanel /></>)
    await waitFor(() => expect(switchApi.getUsageReport).toHaveBeenCalledWith('claude', 30))
    await act(async () => initial.complete('claude-old', '2026-11-15', 30))
    expect(screen.getByText('claude-old-provider')).toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: '7 天' }))
    expect(screen.queryByText('claude-old-provider')).not.toBeInTheDocument()
    await waitFor(() => expect(switchApi.getUsageReport).toHaveBeenLastCalledWith('claude', 7))
    fireEvent.click(screen.getByRole('button', { name: 'OpenCode' }))
    await waitFor(() => expect(switchApi.getUsageReport).toHaveBeenLastCalledWith('opencode', 7))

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
    await waitFor(() => expect(switchApi.getUsageReport).toHaveBeenCalledTimes(1))
    fireEvent.click(screen.getByRole('button', { name: '90 天' }))
    await waitFor(() => expect(switchApi.getUsageReport).toHaveBeenCalledTimes(2))
    fireEvent.click(screen.getByRole('button', { name: '30 天' }))
    await waitFor(() => expect(switchApi.getUsageReport).toHaveBeenCalledTimes(3))

    await act(async () => {
      first.complete('first-visit', '2026-11-01', 19)
      other.reject(new Error('obsolete error'))
    })
    expect(screen.getByRole('status')).toHaveTextContent('加载中...')
    expect(screen.queryByText('first-visit-provider')).not.toBeInTheDocument()
    expect(screen.queryByRole('alert')).not.toBeInTheDocument()

    await act(async () => returned.complete('returned', '2026-11-27', 28))
    expect(screen.getByText('returned-provider')).toBeInTheDocument()
  })

  it('shows the current error and retries the same scope', async () => {
    const failed = usageRequest()
    const retry = usageRequest()
    render(<SwitchUsagePanel />)
    await waitFor(() => expect(switchApi.getUsageReport).toHaveBeenCalledTimes(1))
    await act(async () => failed.reject(new Error('network failure')))
    expect(screen.getByRole('alert')).toHaveTextContent('network failure')
    expect(screen.queryByText('加载中...')).not.toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: '重试' }))
    await waitFor(() => expect(switchApi.getUsageReport).toHaveBeenCalledTimes(2))
    expect(switchApi.getUsageReport).toHaveBeenLastCalledWith('claude', 30)
    expect(screen.getByRole('status')).toHaveTextContent('加载中...')
    expect(screen.queryByRole('alert')).not.toBeInTheDocument()

    await act(async () => retry.complete('restored', '2026-11-27', 50))
    expect(screen.getByText('restored-model')).toBeInTheDocument()
  })

  it('shows recorded request counts when the upstream has not provided prices', async () => {
    const initial = usageRequest()
    const refresh = usageRequest()
    render(<SwitchUsagePanel />)

    await act(async () => initial.complete('original', '2026-11-29', 5, null))
    expect(screen.getByRole('heading', { name: '每日请求数' })).toBeInTheDocument()
    expect(screen.getAllByText('未提供')).toHaveLength(3)
    expect(screen.getByTitle('2026-11-29: 5 次请求')).toBeInTheDocument()
    expect(screen.queryByText('$0.00')).not.toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: '刷新用量' }))
    expect(switchApi.getUsageReport).toHaveBeenLastCalledWith('claude', 30)
    expect(screen.getByRole('status')).toBeInTheDocument()
    await act(async () => refresh.complete('updated', '2026-11-29', 6, null))
    expect(screen.getByTitle('2026-11-29: 6 次请求')).toBeInTheDocument()
    expect(screen.queryByText('original-model')).not.toBeInTheDocument()
  })

  it('explains which agents can populate an empty usage report', async () => {
    const claude = usageRequest()
    const openCode = usageRequest()
    const empty: UsageReport = {
      summary: { total_requests: 0, total_cost_usd: null, total_input_tokens: 0, total_output_tokens: 0 },
      byProvider: [],
      byModel: [],
      daily: [],
    }
    render(<><SwitchAppTabs /><SwitchUsagePanel /></>)
    await act(async () => claude.resolve(empty))
    expect(screen.getByText(/开启「原生网络请求监控」/)).toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: 'OpenCode' }))
    await act(async () => openCode.resolve(empty))
    expect(screen.getByText('当前 Agent 暂无用量采集来源。')).toBeInTheDocument()
  })

})
