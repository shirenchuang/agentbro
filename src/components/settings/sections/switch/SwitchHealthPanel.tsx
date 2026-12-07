import { useEffect, useRef, useState } from 'react'
import { useSwitchStore } from '../../../../stores/switchStore'
import type { ProviderHealthInfo, SpeedTestResult, SwitchAppType } from '../../../../services/switchApi'
import { switchApi } from '../../../../services/switchApi'

const CHECK_LABELS = {
  native_account: '由客户端鉴权',
  missing_endpoint: '未配置接口地址',
  invalid_configuration: '接口地址或凭据配置无效',
}

function failureLabel(result: SpeedTestResult) {
  const status = result.status_code
  if (!status) {
    if (result.reachable === false) {
      return result.error === 'Connection timed out' ? '连接超时' : '连接未建立'
    }
    return '检测未完成'
  }
  let label = '目录请求失败'
  if (status === 401) label = '鉴权失败'
  else if (status === 403) label = '访问被拒绝'
  else if (status === 404 || status === 405) label = '目录接口不可用'
  else if (status === 429) label = '请求受限'
  else if (status >= 500) label = '服务错误'
  else if (status >= 300 && status < 400) label = '接口返回重定向'
  else if (status >= 200 && status < 300) label = '返回内容不是模型目录'
  return `${label}（HTTP ${status}）`
}

export function SwitchHealthPanel({ appType }: { appType: SwitchAppType }) {
  const [providers, setProviders] = useState<ProviderHealthInfo[]>([])
  const [results, setResults] = useState<Record<string, SpeedTestResult>>({})
  const [testing, setTesting] = useState<string | null>(null)
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<string | null>(null)
  const [tested, setTested] = useState(0)
  const [total, setTotal] = useState(0)

  const lifetime = useRef<AbortController | null>(null)
  useEffect(() => {
    const controller = new AbortController()
    lifetime.current = controller
    void switchApi.getProviderHealth(appType)
      .then((nextProviders) => {
        if (!controller.signal.aborted) setProviders(nextProviders)
      })
      .catch((e) => {
        if (!controller.signal.aborted) setError(`加载健康检测失败: ${e}`)
      })
      .finally(() => {
        if (!controller.signal.aborted) setLoading(false)
      })
    return () => controller.abort()
  }, [appType])

  const stillVisible = (signal: AbortSignal) =>
    !signal.aborted && useSwitchStore.getState().activeAppType === appType

  const runTest = async (providerId: string) => {
    const signal = lifetime.current?.signal
    if (!signal || !stillVisible(signal)) return
    setTesting(providerId)
    try {
      const result = await switchApi.speedTest(appType, providerId)
      if (stillVisible(signal)) setResults((prev) => ({ ...prev, [providerId]: result }))
    } catch {
      if (stillVisible(signal)) {
        setResults((prev) => ({
          ...prev,
          [providerId]: { provider_id: providerId, success: false, reachable: null, latency_ms: 0 },
        }))
      }
    } finally {
      if (stillVisible(signal)) setTesting(null)
    }
  }

  const checkable = providers.filter((provider) => provider.check_availability === 'ready')

  const runAll = async () => {
    const signal = lifetime.current?.signal
    if (!signal) return
    setTested(0)
    setTotal(checkable.length)
    for (const p of checkable) {
      if (!stillVisible(signal)) return
      await runTest(p.provider_id)
      if (!stillVisible(signal)) return
      setTested((prev) => prev + 1)
    }
    setTotal(0)
  }

  return (
    <div>
      <div className="switch-provider-list__header">
        <h3>供应商健康检测</h3>
        <button
          type="button"
          className="switch-btn switch-btn--primary"
          disabled={loading || testing !== null || total > 0 || checkable.length === 0}
          onClick={runAll}
        >
          {total > 0 ? `测试中 (${tested}/${total})` : '全部测试'}
        </button>
      </div>

      {error && <div className="switch-error">{error}</div>}
      {loading && <div className="switch-loading">加载中...</div>}

      {!loading && !error && providers.length === 0 && (
        <div className="switch-empty">当前未配置任何供应商。</div>
      )}

      <div className="switch-health-cards">
        {providers.map((p) => {
          const result = results[p.provider_id]
          const unavailable = p.check_availability === 'ready' ? undefined : CHECK_LABELS[p.check_availability]
          return (
            <div key={p.provider_id} className="switch-health-card">
              <div className="switch-health-card__info">
                <div className="switch-health-card__name">
                  <strong>{p.provider_name}</strong>
                  {p.is_current && <span className="switch-provider-card__badge">当前</span>}
                  {!unavailable && !p.has_api_key && <span className="switch-health-badge">无 API 密钥</span>}
                </div>
                <span className="switch-health-card__url" title={p.base_url || undefined}>{unavailable || p.base_url}</span>
              </div>

              <div className="switch-health-card__result">
                {result && (
                  <div className="switch-health-card__details" role="status">
                    {result.reachable && <span>服务可达</span>}
                    {result.reachable !== null && <span>{result.latency_ms}ms</span>}
                    <span className={`switch-health-badge switch-health-badge--${result.success ? 'pass' : 'fail'}`}>
                      {result.success ? `目录请求通过（HTTP ${result.status_code}）` : failureLabel(result)}
                    </span>
                  </div>
                )}
                <button
                  type="button"
                  className="switch-btn switch-btn--small"
                  disabled={Boolean(unavailable) || testing !== null || total > 0}
                  onClick={() => runTest(p.provider_id)}
                >
                  {testing === p.provider_id ? '测试中...' : '测试'}
                </button>
              </div>
            </div>
          )
        })}
      </div>
    </div>
  )
}
