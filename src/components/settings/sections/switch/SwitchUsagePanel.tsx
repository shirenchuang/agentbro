import { useEffect, useState } from 'react'
import { useSwitchStore } from '../../../../stores/switchStore'
import type { SwitchAppType, UsageReport } from '../../../../services/switchApi'
import { switchApi } from '../../../../services/switchApi'

const PERIOD_OPTIONS = [
  { label: '7 天', days: 7 },
  { label: '30 天', days: 30 },
  { label: '90 天', days: 90 },
]

function formatCost(usd: number | null): string {
  if (usd === null) return '未提供'
  return usd < 0.01 && usd > 0 ? '<$0.01' : `$${usd.toFixed(2)}`
}

function formatTokens(n: number): string {
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1)}M`
  if (n >= 1_000) return `${(n / 1_000).toFixed(1)}K`
  return String(n)
}

export function SwitchUsagePanel() {
  const activeAppType = useSwitchStore((state) => state.activeAppType)
  const [days, setDays] = useState(30)
  const [revision, setRevision] = useState(0)

  return (
    <div>
      <div className="switch-usage-panel__header">
        <h3>用量统计</h3>
        <div className="switch-usage-period">
          {PERIOD_OPTIONS.map((opt) => (
            <button
              key={opt.days}
              type="button"
              className={`switch-app-tab${days === opt.days ? ' switch-app-tab--active' : ''}`}
              aria-pressed={days === opt.days}
              onClick={() => setDays(opt.days)}
            >
              {opt.label}
            </button>
          ))}
        </div>
        <button
          type="button"
          className="switch-btn"
          onClick={() => setRevision((previous) => previous + 1)}
        >
          刷新用量
        </button>
      </div>

      <UsageResults key={`${activeAppType}:${days}:${revision}`} appType={activeAppType} days={days} />
    </div>
  )
}

type UsageResult =
  | { status: 'loading' }
  | { status: 'error'; message: string }
  | { status: 'ready'; report: UsageReport }

function UsageResults({ appType, days }: { appType: SwitchAppType; days: number }) {
  const [result, setResult] = useState<UsageResult>({ status: 'loading' })
  const [attempt, setAttempt] = useState(0)

  useEffect(() => {
    let active = true

    async function load() {
      try {
        const report = await switchApi.getUsageReport(appType, days)
        if (active) setResult({ status: 'ready', report })
      } catch (error) {
        if (active) setResult({ status: 'error', message: String(error) })
      }
    }

    void load()
    return () => {
      active = false
    }
  }, [appType, days, attempt])

  if (result.status === 'loading') {
    return <div className="switch-loading" role="status">加载中...</div>
  }

  if (result.status === 'error') {
    return (
      <>
        <div className="switch-error" role="alert">{result.message}</div>
        <button
          className="switch-btn"
          type="button"
          onClick={() => {
            setResult({ status: 'loading' })
            setAttempt((previous) => previous + 1)
          }}
        >
          重试
        </button>
      </>
    )
  }

  const { summary, byProvider, byModel, daily } = result.report
  const showDailyCosts = daily.every((day) => day.cost_usd !== null)
  const dailyValues = daily.map((day) => ({
    day,
    value: showDailyCosts ? (day.cost_usd ?? 0) : day.request_count,
  }))
  const maxDailyValue = Math.max(...dailyValues.map(({ value }) => value), 0.01)

  return (
    <>
      <div className="switch-usage-summary">
        <div className="switch-usage-stat">
          <span className="switch-usage-stat__value">{formatCost(summary.total_cost_usd)}</span>
          <span className="switch-usage-stat__label">总费用</span>
        </div>
        <div className="switch-usage-stat">
          <span className="switch-usage-stat__value">{summary.total_requests.toLocaleString()}</span>
          <span className="switch-usage-stat__label">请求数</span>
        </div>
        <div className="switch-usage-stat">
          <span className="switch-usage-stat__value">{formatTokens(summary.total_input_tokens)}</span>
          <span className="switch-usage-stat__label">输入 Token（含缓存）</span>
        </div>
        <div className="switch-usage-stat">
          <span className="switch-usage-stat__value">{formatTokens(summary.total_output_tokens)}</span>
          <span className="switch-usage-stat__label">输出 Token</span>
        </div>
      </div>

      {daily.length > 0 && (
        <div className="switch-usage-chart">
          <h4>{showDailyCosts ? '每日费用' : '每日请求数'}</h4>
          <div className="switch-usage-bars">
            {dailyValues.map(({ day, value }) => (
              <div
                key={day.date}
                className="switch-usage-bar"
                title={showDailyCosts
                  ? `${day.date}: ${formatCost(day.cost_usd)} (${day.request_count} 次请求)`
                  : `${day.date}: ${day.request_count} 次请求`}
              >
                <div
                  className="switch-usage-bar__fill"
                  style={{ height: `${Math.max((value / maxDailyValue) * 100, 2)}%` }}
                />
                <span className="switch-usage-bar__label">{day.date.slice(5)}</span>
              </div>
            ))}
          </div>
        </div>
      )}

      {byModel.length > 0 && (
        <div className="switch-usage-table">
          <h4>按模型</h4>
          <table>
            <thead>
              <tr>
                <th>模型</th>
                <th>请求数</th>
                <th>输入</th>
                <th>输出</th>
                <th>费用</th>
              </tr>
            </thead>
            <tbody>
              {byModel.map((m) => (
                <tr key={m.model_id}>
                  <td>{m.model_id || '未提供模型'}</td>
                  <td>{m.request_count}</td>
                  <td>{formatTokens(m.input_tokens)}</td>
                  <td>{formatTokens(m.output_tokens)}</td>
                  <td>{formatCost(m.cost_usd)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}

      {byProvider.length > 0 && (
        <div className="switch-usage-table">
          <h4>按上游</h4>
          <table>
            <thead>
              <tr>
                <th>上游</th>
                <th>请求数</th>
                <th>输入</th>
                <th>输出</th>
                <th>费用</th>
              </tr>
            </thead>
            <tbody>
              {byProvider.map((p) => (
                <tr key={p.provider_id}>
                  <td>{p.provider_id}</td>
                  <td>{p.request_count}</td>
                  <td>{formatTokens(p.input_tokens)}</td>
                  <td>{formatTokens(p.output_tokens)}</td>
                  <td>{formatCost(p.cost_usd)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}

      {summary.total_requests === 0 && (
        <div className="switch-empty">
            {appType === 'claude'
              ? '当前时间范围暂无用量。开启「原生网络请求监控」后，会记录已完成的 Claude Code 生成请求返回的用量。'
              : '当前 Agent 暂无用量采集来源。'}
        </div>
      )}
    </>
  )
}
