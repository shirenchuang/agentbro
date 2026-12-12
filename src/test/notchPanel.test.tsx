import { act, cleanup, fireEvent, render, renderHook, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { Profiler } from 'react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { NotchPanel } from '../components/notch/NotchPanel'
import { OverlayCard } from '../components/overlay/OverlayCard'
import { useConfigStore } from '../stores/configStore'
import { answerDisplayedPermission, useSessionStore } from '../stores/sessionStore'
import { useThemeStore } from '../stores/themeStore'
import { mapParsedMessages, useConversationUpdates } from '../hooks/useTauri'
import type { ChatHistorySlice, ParsedMessage } from '../services/tauriApi'
import type { EventCallback } from '@tauri-apps/api/event'
import type { OverlayItem, SessionState } from '../types/agent'
import { MATCH_NOTCH_HEIGHT } from '../utils/islandLayout'
import { isApplePlatform } from '../utils/platform'

const tauriMocks = vi.hoisted(() => ({
  listen: vi.fn<typeof import('@tauri-apps/api/event').listen>(() => Promise.resolve(() => {})),
  getChatHistory: vi.fn(() => Promise.resolve([])),
  getChatHistoryTail: vi.fn<typeof import('../services/tauriApi').getChatHistoryTail>(),
  isTerminalFocused: vi.fn((sessionId?: string) => Promise.resolve(Boolean(sessionId && false))),
  jumpToTerminal: vi.fn(() => Promise.resolve()),
  respondPermission: vi.fn(() => Promise.resolve()),
  respondPlan: vi.fn(() => Promise.resolve()),
  respondQuestion: vi.fn(() => Promise.resolve()),
  sendMessage: vi.fn(() => Promise.resolve()),
  setNotchFocusable: vi.fn(() => Promise.resolve()),
  setNotchIgnoreCursorEvents: vi.fn((ignore: boolean) => {
    void ignore
    return Promise.resolve()
  }),
  isCursorOverNotch: vi.fn<typeof import('../services/tauriApi').isCursorOverNotch>(() => Promise.resolve(false)),
  isTauri: vi.fn(() => false),
  resizeNotch: vi.fn<typeof import('../services/tauriApi').resizeNotch>(() => Promise.resolve({ anchorOffsetX: 0 })),
  startNotchDrag: vi.fn<typeof import('../services/tauriApi').startNotchDrag>(() => Promise.resolve(0)),
  endNotchDrag: vi.fn<typeof import('../services/tauriApi').endNotchDrag>(() => Promise.resolve(null)),
}))

function primaryModifierKeyEvent() {
  return isApplePlatform() ? { metaKey: true } : { ctrlKey: true }
}

function mockIslandTimeouts() {
  // Restoring faked intervals can strand jsdom's pending animation frames.
  vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] })
}

vi.mock('@tauri-apps/api/event', () => ({
  listen: tauriMocks.listen,
}))

vi.mock('../services/tauriApi', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../services/tauriApi')>()
  return {
    ...actual,
    getChatHistory: tauriMocks.getChatHistory,
    getChatHistoryTail: tauriMocks.getChatHistoryTail,
    isTerminalFocused: tauriMocks.isTerminalFocused,
    jumpToTerminal: tauriMocks.jumpToTerminal,
    respondPermission: tauriMocks.respondPermission,
    respondPlan: tauriMocks.respondPlan,
    respondQuestion: tauriMocks.respondQuestion,
    sendMessage: tauriMocks.sendMessage,
    setNotchFocusable: tauriMocks.setNotchFocusable,
    setNotchIgnoreCursorEvents: tauriMocks.setNotchIgnoreCursorEvents,
    isCursorOverNotch: tauriMocks.isCursorOverNotch,
    isTauri: tauriMocks.isTauri,
    resizeNotch: tauriMocks.resizeNotch,
    startNotchDrag: tauriMocks.startNotchDrag,
    endNotchDrag: tauriMocks.endNotchDrag,
  }
})

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, fallback?: string | { defaultValue?: string; tool?: string }) => {
      if (typeof fallback === 'string') return fallback
      if (key === 'notch.needsApprovalTool') return `Needs approval: ${fallback?.tool}`
      return fallback?.defaultValue ?? key
    },
  }),
}))

function session(overrides: Partial<SessionState> = {}): SessionState {
  return {
    id: 's1',
    agentType: 'claude-code',
    project: 'agentbro',
    terminal: 'iTerm',
    phase: 'processing',
    startedAt: Date.now() - 10_000,
    duration: 10_000,
    tokens: { input: 0, output: 0, cacheRead: 0, cacheCreate: 0 },
    chatHistory: [],
    subagents: [],
    activeTools: [],
    sessionTitle: 'Port dynamic island',
    description: 'Running parity checks',
    pid: 1234,
    ...overrides,
  }
}

function mountIsland(activeOverlay: OverlayItem | null = null, sessionOverrides: Partial<SessionState> = {}) {
  const currentSession = session(sessionOverrides)
  useSessionStore.setState({
    sessions: { [currentSession.id]: currentSession },
    sessionList: [currentSession],
    activeSessionId: currentSession.id,
    panelState: 'hover',
    activeOverlay,
    overlayQueue: activeOverlay ? [activeOverlay] : [],
    permissionReplies: new Map(),
    questionReplies: new Map(),
    planReplies: new Map(),
    followUpDrafts: new Map(),
    rateLimits: undefined,
    hookNotification: null,
    wakeSilencedUntil: 0,
    focusedTerminal: null,
  })

  render(<NotchPanel />)
}

function hostWidthVar(): string {
  return (document.querySelector('.notch-container') as HTMLElement).style.getPropertyValue('--notch-host-width')
}

function hitboxWidthVar(): string {
  return (document.querySelector('.notch-container') as HTMLElement).style.getPropertyValue('--notch-hitbox-width')
}

function deferred<T = void>() {
  let resolve!: (value: T | PromiseLike<T>) => void
  let reject!: (reason?: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

function assistantHistory(text: string): ChatHistorySlice {
  return {
    messages: [{ id: 'reply', role: 'assistant', timestamp: '2026-11-01T00:00:00Z', blocks: [{ type: 'text', text }] }],
    hasMore: false, firstMessageId: 'reply', totalCount: 1, transcriptPath: null,
  }
}

it('opens the notification session list once per keyboard or pointer activation', async () => {
  const onShowSessions = vi.fn()
  render(
    <OverlayCard session={session()} onShowSessions={onShowSessions} sessionCount={1}>
      <span>Approval details</span>
    </OverlayCard>,
  )
  const sessions = screen.getByRole('button', { name: 'notch.showAllSessions' })
  sessions.focus()
  await userEvent.keyboard('{Enter}')
  expect(onShowSessions).toHaveBeenCalledTimes(1)

  fireEvent.mouseDown(sessions)
  fireEvent.click(sessions, { detail: 1 })
  expect(onShowSessions).toHaveBeenCalledTimes(2)
})

describe('NotchPanel island shell', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    useSessionStore.setState({ acknowledgedInteractionIds: new Map() })
    tauriMocks.getChatHistory.mockResolvedValue([])
    tauriMocks.getChatHistoryTail.mockReset().mockResolvedValue({
      messages: [], hasMore: false, firstMessageId: null, totalCount: 0, transcriptPath: null,
    })
    tauriMocks.isTerminalFocused.mockResolvedValue(false)
    tauriMocks.jumpToTerminal.mockResolvedValue(undefined)
    tauriMocks.respondPermission.mockResolvedValue(undefined)
    tauriMocks.respondPlan.mockResolvedValue(undefined)
    tauriMocks.respondQuestion.mockResolvedValue(undefined)
    tauriMocks.sendMessage.mockResolvedValue(undefined)
    tauriMocks.setNotchFocusable.mockResolvedValue(undefined)
    tauriMocks.setNotchIgnoreCursorEvents.mockResolvedValue(undefined)
    tauriMocks.isCursorOverNotch.mockResolvedValue(false)
    tauriMocks.isTauri.mockReturnValue(false)
    tauriMocks.resizeNotch.mockResolvedValue({ anchorOffsetX: 0 })
    tauriMocks.startNotchDrag.mockResolvedValue(0)
    tauriMocks.endNotchDrag.mockResolvedValue(null)
    useThemeStore.getState().loadThemes([])
    useThemeStore.getState().setActiveTheme('default')
    useConfigStore.setState({
      allowHorizontalDrag: false,
      autoCollapse: false,
      autoHideNoSessions: false,
      clickToDetail: true,
      completionCardHeight: 120,
      detailPanelMaxHeight: 500,
      confettiEnabled: false,
      followFocus: false,
      hoverExpandDelay: 0,
      microHoverExpandDelay: 0,
      interactionMode: 'persistent',
      islandAnimationScale: 1,
      islandSurfaceMode: 'island',
      maxPanelHeight: 600,
      maxVisibleSessions: useConfigStore.getInitialState().maxVisibleSessions,
      collapsedWidthScale: 100,
      compactPillWidth: useConfigStore.getInitialState().compactPillWidth,
      customNotchHeight: useConfigStore.getInitialState().customNotchHeight,
      displayMonitor: 'auto',
      microPillWidth: 112,
      notchHeightMode: 'matchNotch',
      notchStyle: 'compact',
      panelMaxWidth: 630,
      panelHorizontalOffset: 0,
      pixelCursorEnabled: false,
      showCacheTTL: false,
      taskCompleteDwellSeconds: 3,
      tipsEnabled: false,
    })
    delete (window as typeof window & { __TAURI_INTERNALS__?: unknown }).__TAURI_INTERNALS__
  })

  it('renders the expanded island shell with the active session', () => {
    mountIsland()

    expect(screen.getByRole('region', { name: 'AgentBro' })).toHaveAttribute('data-island-state', 'hover')
    expect(screen.getByText('agentbro · Port dynamic island')).toBeInTheDocument()
    expect(screen.getByText('Claude')).toBeInTheDocument()
  })

  it('previews island dimensions without persisting uncommitted settings', async () => {
    tauriMocks.isTauri.mockReturnValue(true)
    const configuredDimensions = {
      notchHeightMode: 'custom' as const,
      customNotchHeight: 37,
      compactPillWidth: 360,
      collapsedWidthScale: 100,
    }
    useConfigStore.setState(configuredDimensions)
    mountIsland()
    const originalWidth = hitboxWidthVar()

    await waitFor(() => {
      expect(tauriMocks.listen).toHaveBeenCalledWith('island-layout-preview', expect.any(Function))
      expect(tauriMocks.listen).toHaveBeenCalledWith('island-layout-preview-clear', expect.any(Function))
    })
    const listeners = tauriMocks.listen.mock.calls
    const preview = listeners.find(([event]) => event === 'island-layout-preview')![1]
    const clear = listeners.find(([event]) => event === 'island-layout-preview-clear')![1]
    act(() => preview({
      event: 'island-layout-preview',
      id: 1,
      payload: { mode: 'compact', notchHeightMode: 'custom', customNotchHeight: 55, compactPillWidth: 500 },
    }))

    expect(hitboxWidthVar()).not.toBe(originalWidth)
    expect(useConfigStore.getState()).toMatchObject(configuredDimensions)

    act(() => clear({ event: 'island-layout-preview-clear', id: 2, payload: null }))

    expect(hitboxWidthVar()).toBe(originalWidth)
    expect(useConfigStore.getState()).toMatchObject(configuredDimensions)
  })

  it('collapses the island before opening settings so the transparent host cannot block it', () => {
    mountIsland()

    fireEvent.click(screen.getByTitle('notch.settings'))

    expect(useSessionStore.getState().panelState).toBe('collapsed')
    expect(tauriMocks.setNotchFocusable).toHaveBeenCalledWith(false)
  })

  it('does not render the pet companion inside the notch window in pet mode', () => {
    useConfigStore.setState({ islandSurfaceMode: 'pet' })
    mountIsland()

    expect(document.querySelector('.pet-surface')).not.toBeInTheDocument()
    expect(document.querySelector('.notch-hitbox')).toHaveAttribute('data-island-hidden', 'true')
    expect(document.querySelector('.notch-panel')).toHaveStyle({ display: 'none' })
  })

  it('focuses the notch window when hover opens the session list', async () => {
    const currentSession = session()
    useSessionStore.setState({
      sessions: { [currentSession.id]: currentSession },
      sessionList: [currentSession],
      activeSessionId: currentSession.id,
      panelState: 'collapsed',
      activeOverlay: null,
      overlayQueue: [],
      rateLimits: undefined,
      hookNotification: null,
      wakeSilencedUntil: 0,
      focusedTerminal: null,
    })

    render(<NotchPanel />)
    fireEvent.pointerEnter(screen.getByRole('region', { name: 'AgentBro' }).parentElement!)

    expect(tauriMocks.setNotchFocusable).toHaveBeenCalledWith(true)
    await waitFor(() => expect(useSessionStore.getState().panelState).toBe('hover'))
  })

  it('opens the collapsed island immediately on pointer down even when hover is delayed', async () => {
    mockIslandTimeouts()
    try {
      useConfigStore.setState({ hoverExpandDelay: 1000 })
      const currentSession = session({ phase: 'idle' })
      useSessionStore.setState({
        sessions: { [currentSession.id]: currentSession },
        sessionList: [currentSession],
        activeSessionId: currentSession.id,
        panelState: 'collapsed',
        activeOverlay: null,
        overlayQueue: [],
        rateLimits: undefined,
        hookNotification: null,
        wakeSilencedUntil: 0,
        focusedTerminal: null,
      })

      render(<NotchPanel />)

      fireEvent.pointerDown(screen.getByRole('region', { name: 'AgentBro' }).parentElement!, { button: 0 })

      expect(tauriMocks.setNotchFocusable).toHaveBeenCalledWith(true)
      act(() => {
        vi.advanceTimersByTime(120)
      })

      expect(useSessionStore.getState().panelState).toBe('hover')
    } finally {
      vi.useRealTimers()
    }
  })

  it.each(['auto', 'fixed'])('handles queued cursor display changes after a pending resize in %s mode', async (mode) => {
    const firstResize = deferred<{ anchorOffsetX: number }>()
    tauriMocks.isTauri.mockReturnValue(true)
    let cursorMonitor = 'monitor-a'
    const positionedMonitors: string[] = []
    tauriMocks.resizeNotch.mockImplementation((_width, _height, _offset, displayId) => {
      if (displayId !== 'auto') return Promise.resolve({ anchorOffsetX: 0 })
      positionedMonitors.push(cursorMonitor)
      return positionedMonitors.length === 1 ? firstResize.promise : Promise.resolve({ anchorOffsetX: 0 })
    })
    mountIsland()
    await waitFor(() => expect(tauriMocks.listen).toHaveBeenCalledWith('cursor-monitor-changed', expect.any(Function)))
    const onMonitorChange = tauriMocks.listen.mock.calls.find(([event]) => event === 'cursor-monitor-changed')![1]

    act(() => {
      for (const monitorId of ['monitor-b', 'monitor-c']) {
        cursorMonitor = monitorId
        onMonitorChange({ event: 'cursor-monitor-changed', id: 1, payload: { monitorId } })
      }
    })
    expect(positionedMonitors).toEqual(['monitor-a'])

    if (mode === 'fixed') {
      act(() => useConfigStore.setState({ displayMonitor: 'monitor-fixed' }))
    }
    await act(async () => { firstResize.resolve({ anchorOffsetX: 0 }) })
    expect(positionedMonitors).toEqual(mode === 'auto' ? ['monitor-a', 'monitor-c'] : ['monitor-a'])
    if (mode === 'fixed') {
      expect(tauriMocks.resizeNotch).toHaveBeenLastCalledWith(
        expect.any(Number), expect.any(Number), 0, 'monitor-fixed',
      )
    }
  })

  it.each(['Win32', 'MacIntel'])('reapplies the fixed Island frame on %s when the display changes during a resize', async (nativePlatform) => {
    const platform = vi.spyOn(window.navigator, 'platform', 'get').mockReturnValue(nativePlatform)
    try {
      const originalResize = deferred<{ anchorOffsetX: number }>()
      tauriMocks.isTauri.mockReturnValue(true)
      tauriMocks.resizeNotch.mockImplementationOnce(() => originalResize.promise)
      useConfigStore.setState({ displayMonitor: 'primary', allowHorizontalDrag: true, panelHorizontalOffset: 36 })
      mountIsland()
      await waitFor(() => expect(tauriMocks.listen).toHaveBeenCalledWith('display-changed', expect.any(Function)))
      const onDisplayChange = tauriMocks.listen.mock.calls.find(([event]) => event === 'display-changed')![1]
      const frame = tauriMocks.resizeNotch.mock.calls[0]
      expect(frame?.slice(2)).toEqual([36, 'primary'])

      await act(async () => {
        onDisplayChange({ event: 'display-changed', id: 1, payload: null })
      })
      expect(tauriMocks.resizeNotch.mock.calls).toEqual([frame, frame])

      await act(async () => { originalResize.resolve({ anchorOffsetX: 0 }) })
      expect(tauriMocks.resizeNotch.mock.calls).toEqual([frame, frame, frame])
    } finally {
      platform.mockRestore()
    }
  })

  it('keeps a stable native host canvas while collapsed, then sizes to hitbox on hover', () => {
    mockIslandTimeouts()
    try {
      tauriMocks.resizeNotch.mockImplementation(() => new Promise(() => {}))
      const currentSession = session({ phase: 'idle' })
      useSessionStore.setState({
        sessions: { [currentSession.id]: currentSession },
        sessionList: [currentSession],
        activeSessionId: currentSession.id,
        panelState: 'collapsed',
        activeOverlay: null,
        overlayQueue: [],
        rateLimits: undefined,
        hookNotification: null,
        wakeSilencedUntil: 0,
        focusedTerminal: null,
      })

      render(<NotchPanel />)

      expect(hostWidthVar()).toBe('754px')
      expect(hitboxWidthVar()).toBe('140px')
      expect(tauriMocks.resizeNotch).toHaveBeenCalledTimes(1)

      fireEvent.pointerEnter(screen.getByRole('region', { name: 'AgentBro' }).parentElement!)

      expect(hostWidthVar()).toBe('754px')
      expect(tauriMocks.resizeNotch).toHaveBeenCalledTimes(1)

      act(() => {
        vi.advanceTimersByTime(120)
      })

      expect(useSessionStore.getState().panelState).toBe('hover')
      expect(hostWidthVar()).toBe('686px')
      expect(tauriMocks.resizeNotch).toHaveBeenCalledTimes(2)
    } finally {
      vi.useRealTimers()
    }
  })

  it('keeps a stable native host canvas while returning to micro', () => {
    mockIslandTimeouts()
    try {
      tauriMocks.resizeNotch.mockImplementation(() => new Promise(() => {}))
      useConfigStore.setState({ autoCollapse: true, collapseDelay: 1 })
      const currentSession = session({ phase: 'idle' })
      useSessionStore.setState({
        sessions: { [currentSession.id]: currentSession },
        sessionList: [currentSession],
        activeSessionId: currentSession.id,
        panelState: 'hover',
        activeOverlay: null,
        overlayQueue: [],
        rateLimits: undefined,
        hookNotification: null,
        wakeSilencedUntil: 0,
        focusedTerminal: null,
      })

      render(<NotchPanel />)

      expect(hostWidthVar()).toBe('686px')
      expect(tauriMocks.resizeNotch).toHaveBeenCalledTimes(1)

      fireEvent.pointerLeave(screen.getByRole('region', { name: 'AgentBro' }).parentElement!)
      act(() => {
        vi.advanceTimersByTime(1)
      })

      expect(useSessionStore.getState().panelState).toBe('collapsed')
      expect(hostWidthVar()).toBe('754px')

      act(() => {
        vi.advanceTimersByTime(520)
      })

      expect(hostWidthVar()).toBe('754px')
      expect(hitboxWidthVar()).toBe('140px')
      expect(tauriMocks.resizeNotch).toHaveBeenCalledTimes(2)
    } finally {
      vi.useRealTimers()
    }
  })

  it('restores the detail height when the earlier native list resize completes last', async () => {
    const pending: Array<{ height: number; apply: () => void }> = []
    let nativeHeight = 0
    let immediate = false
    tauriMocks.resizeNotch.mockImplementation((_width, height) => new Promise((resolve) => {
      const apply = () => {
        nativeHeight = height
        resolve({ anchorOffsetX: 0 })
      }
      if (immediate) apply()
      else pending.push({ height, apply })
    }))
    const waiting = session({
      phase: 'waiting_approval',
      pendingPermission: { toolName: 'Bash', toolInput: 'echo fixture' },
    })
    useSessionStore.setState({
      sessions: { [waiting.id]: waiting },
      sessionList: [waiting],
      activeSessionId: waiting.id,
      panelState: 'hover',
      activeOverlay: null,
      overlayQueue: [],
    })

    render(<NotchPanel />)
    act(() => { useSessionStore.getState().setPanelState('expanded') })

    const [listResize, detailResize] = pending
    expect(detailResize.height).toBeGreaterThan(listResize.height)
    await act(async () => { detailResize.apply() })
    expect(nativeHeight).toBe(detailResize.height)
    immediate = true
    await act(async () => { listResize.apply() })
    expect(nativeHeight).toBe(detailResize.height)
  })

  it('removes a closing session list from the accessibility tree during its exit animation', () => {
    mountIsland()
    const list = screen.getByTestId('notch-hover-content')
    expect(list).not.toHaveAttribute('inert')
    expect(list).not.toHaveAttribute('aria-hidden')

    act(() => { useSessionStore.getState().setPanelState('expanded') })

    expect(list).toBeInTheDocument()
    expect(list).toHaveAttribute('inert')
    expect(list).toHaveAttribute('aria-hidden', 'true')
  })

  it.each(['into the list', 'away from both'])('keeps the Windows question list available until the pointer moves %s', async (movement) => {
    const platform = vi.spyOn(window.navigator, 'platform', 'get').mockReturnValue('Win32')
    const now = Date.now()
    const clock = vi.spyOn(Date, 'now').mockReturnValue(now)
    try {
      tauriMocks.isTauri.mockReturnValue(true)
      let cursorY = 0
      tauriMocks.isCursorOverNotch.mockImplementation((_width, height) => Promise.resolve(cursorY <= (height ?? 0)))
      useConfigStore.setState({ autoCollapse: true, collapseDelay: 50, islandAnimationScale: 0.1 })
      const question = { toolUseId: 'question-footer', question: 'Can the Island return this answer?', options: ['Return answer'] }
      mountIsland({
        id: 'question-footer', sessionId: 's1', type: 'question', data: question, createdAt: now,
      }, { phase: 'waiting_input', pendingQuestion: question })

      const panel = screen.getByRole('region', { name: 'AgentBro' })
      const container = panel.closest<HTMLElement>('.notch-container')!
      const hitboxHeight = () => parseFloat(container.style.getPropertyValue('--notch-hitbox-height'))
      const footerY = hitboxHeight() - 24
      cursorY = footerY
      await waitFor(() => expect(tauriMocks.isCursorOverNotch).toHaveBeenCalledWith(expect.any(Number), hitboxHeight(), 0))
      clock.mockReturnValue(now + 1201)
      fireEvent.mouseDown(screen.getByRole('button', { name: 'notch.showAllSessions' }))

      await waitFor(() => expect(tauriMocks.setNotchIgnoreCursorEvents).toHaveBeenLastCalledWith(true))
      expect(hitboxHeight()).toBeLessThan(footerY)
      await act(async () => { await new Promise((resolve) => setTimeout(resolve, 150)) })
      expect(useSessionStore.getState().panelState).toBe('hover')
      await waitFor(() => expect(screen.getByRole('button', { name: /Return answer/ })).toBeVisible())

      if (movement === 'into the list') {
        cursorY = 10
        await waitFor(() => expect(tauriMocks.setNotchIgnoreCursorEvents).toHaveBeenLastCalledWith(false))
        cursorY = footerY
      } else {
        cursorY = Number.POSITIVE_INFINITY
      }
      await waitFor(() => expect(useSessionStore.getState().panelState).toBe('collapsed'))
      expect(useSessionStore.getState().sessions.s1.pendingQuestion).toEqual(question)
    } finally {
      platform.mockRestore()
      clock.mockRestore()
    }
  })

  it('keeps the Windows viewport steady when opening and resolving a permission', async () => {
    const platform = vi.spyOn(window.navigator, 'platform', 'get').mockReturnValue('Win32')
    try {
      tauriMocks.isTauri.mockReturnValue(true)
      tauriMocks.isCursorOverNotch.mockResolvedValue(false)
      useConfigStore.setState({ islandAnimationScale: 0.1 })
      mountIsland()
      const container = document.querySelector<HTMLElement>('.notch-container')!
      const panel = screen.getByRole('region', { name: 'AgentBro' })
      const hostHeight = () => parseFloat(container.style.getPropertyValue('--notch-host-height'))
      const hitboxHeight = () => parseFloat(container.style.getPropertyValue('--notch-hitbox-height'))
      const viewportHeight = hostHeight()
      const viewportWidth = hostWidthVar()
      const waiting = session({
        phase: 'waiting_approval',
        pendingPermission: { toolName: 'Bash', toolInput: 'echo fixture' },
      })
      const overlay: OverlayItem = {
        id: 'permission-s1',
        sessionId: waiting.id,
        type: 'permission',
        data: { toolName: 'Bash', toolInput: 'echo fixture' },
        createdAt: Date.now(),
      }
      act(() => useSessionStore.setState({
        sessions: { [waiting.id]: waiting },
        sessionList: [waiting],
        activeOverlay: overlay,
        overlayQueue: [overlay],
      }))
      expect(hitboxWidthVar()).toBe('656px')
      expect(hostWidthVar()).toBe(viewportWidth)
      expect(hostHeight()).toBe(viewportHeight)
      await waitFor(() => expect(tauriMocks.setNotchIgnoreCursorEvents).toHaveBeenCalledWith(true))

      tauriMocks.isCursorOverNotch.mockResolvedValue(true)
      await waitFor(() => expect(tauriMocks.setNotchIgnoreCursorEvents).toHaveBeenLastCalledWith(false))
      fireEvent.mouseDown(await screen.findByRole('button', { name: 'notch.showAllSessions' }))
      const waitingSession = await screen.findByText('agentbro · Port dynamic island')
      const listHeight = hitboxHeight()
      expect(hitboxWidthVar()).toBe('686px')
      const listPanelHeight = parseFloat(panel.style.height)
      fireEvent.mouseDown(waitingSession, { button: 0 })
      await waitFor(() => expect(useSessionStore.getState().panelState).toBe('expanded'))

      expect(hitboxHeight()).toBeGreaterThan(listHeight)
      expect(parseFloat(panel.style.height)).toBeGreaterThan(listPanelHeight)
      expect(panel).toHaveStyle({ width: '658px', height: '500px' })
      expect(hostHeight()).toBe(viewportHeight)
      expect(viewportHeight).toBeGreaterThanOrEqual(hitboxHeight())
      const deny = await screen.findByRole('button', { name: 'notch.deny' })
      deny.focus()
      await userEvent.keyboard(' ')
      await waitFor(() => expect(screen.queryByRole('button', { name: 'notch.deny' })).toBeNull())
      await act(async () => { await new Promise((resolve) => setTimeout(resolve, 100)) })
      expect(useSessionStore.getState().panelState).toBe('expanded')
      expect(hostHeight()).toBe(viewportHeight)
      expect(tauriMocks.resizeNotch.mock.calls.every(([width, height]) =>
        `${width}px` === viewportWidth && height === viewportHeight
      )).toBe(true)
    } finally {
      platform.mockRestore()
    }
  })

  it('keeps the visible collapsed pill inside a passthrough stable native host', async () => {
    tauriMocks.isTauri.mockReturnValue(true)
    const currentSession = session({ phase: 'idle' })
    useSessionStore.setState({
      sessions: { [currentSession.id]: currentSession },
      sessionList: [currentSession],
      activeSessionId: currentSession.id,
      panelState: 'collapsed',
      activeOverlay: null,
      overlayQueue: [],
      rateLimits: undefined,
      hookNotification: null,
      wakeSilencedUntil: 0,
      focusedTerminal: null,
    })

    render(<NotchPanel />)

    expect(hitboxWidthVar()).toBe('140px')
    expect(hostWidthVar()).toBe('754px')
    await waitFor(() => {
      expect(tauriMocks.isCursorOverNotch).toHaveBeenCalledWith(140, MATCH_NOTCH_HEIGHT, 0)
    })
    await waitFor(() => {
      expect(tauriMocks.setNotchIgnoreCursorEvents).toHaveBeenCalledWith(true)
    })
    expect(useSessionStore.getState().panelState).toBe('collapsed')
  })

  it('aligns native hover probing with the collapsed shell anchor offset', async () => {
    tauriMocks.isTauri.mockReturnValue(true)
    tauriMocks.resizeNotch.mockResolvedValue({ anchorOffsetX: 36 })
    useConfigStore.setState({ allowHorizontalDrag: true, panelHorizontalOffset: 480 })
    const currentSession = session({ phase: 'idle' })
    useSessionStore.setState({
      sessions: { [currentSession.id]: currentSession },
      sessionList: [currentSession],
      activeSessionId: currentSession.id,
      panelState: 'collapsed',
      activeOverlay: null,
      overlayQueue: [],
      rateLimits: undefined,
      hookNotification: null,
      wakeSilencedUntil: 0,
      focusedTerminal: null,
    })

    render(<NotchPanel />)

    await waitFor(() => {
      expect(tauriMocks.resizeNotch).toHaveBeenCalled()
    })
    await waitFor(() => {
      expect(tauriMocks.isCursorOverNotch).toHaveBeenCalledWith(140, MATCH_NOTCH_HEIGHT, 36)
    })
  })

  it('forces native cursor events back on while the hover list is interactive', async () => {
    tauriMocks.isTauri.mockReturnValue(true)
    mountIsland(null, { phase: 'idle' })

    await waitFor(() => {
      expect(tauriMocks.setNotchIgnoreCursorEvents).toHaveBeenCalledWith(false)
    })
    expect(screen.getByText('agentbro · Port dynamic island')).toBeInTheDocument()
  })

  it('keeps the hidden minimal island hotspot available for native hover', async () => {
    tauriMocks.isTauri.mockReturnValue(true)
    tauriMocks.isCursorOverNotch.mockResolvedValue(true)
    useConfigStore.setState({ interactionMode: 'minimal' })
    const currentSession = session({ phase: 'processing' })
    useSessionStore.setState({
      sessions: { [currentSession.id]: currentSession },
      sessionList: [currentSession],
      activeSessionId: currentSession.id,
      panelState: 'collapsed',
      activeOverlay: null,
      overlayQueue: [],
      rateLimits: undefined,
      hookNotification: null,
      wakeSilencedUntil: 0,
      focusedTerminal: null,
    })

    render(<NotchPanel />)

    await waitFor(() => {
      expect(tauriMocks.setNotchIgnoreCursorEvents).toHaveBeenCalledWith(false)
    })
    await waitFor(() => {
      expect(useSessionStore.getState().panelState).toBe('hover')
    })
  })

  it('does not immediately resubmit a failed native passthrough change', async () => {
    tauriMocks.isTauri.mockReturnValue(true)
    const firstRequest = deferred()
    const nextHoverProbe = deferred<boolean>()
    const error = new Error('native passthrough unavailable')
    tauriMocks.isCursorOverNotch
      .mockResolvedValueOnce(false)
      .mockImplementation(() => nextHoverProbe.promise)
    tauriMocks.setNotchIgnoreCursorEvents
      .mockImplementationOnce(() => firstRequest.promise)
      .mockRejectedValueOnce(error)

    try {
      await act(async () => {
        mountIsland()
        useSessionStore.getState().setPanelState('collapsed')
      })
      await waitFor(() => expect(tauriMocks.setNotchIgnoreCursorEvents).toHaveBeenCalledWith(true))
      await act(async () => {
        firstRequest.reject(error)
        await firstRequest.promise.catch(() => {})
      })

      expect(tauriMocks.setNotchIgnoreCursorEvents.mock.calls).toEqual([[true]])
    } finally {
      tauriMocks.setNotchIgnoreCursorEvents.mockReset().mockResolvedValue(undefined)
    }
  })

  it('waits until the next hover poll to retry failed native cursor passthrough', async () => {
    tauriMocks.isTauri.mockReturnValue(true)
    const nextHoverProbe = deferred<boolean>()
    tauriMocks.isCursorOverNotch
      .mockResolvedValueOnce(false)
      .mockImplementation(() => nextHoverProbe.promise)
    tauriMocks.setNotchIgnoreCursorEvents.mockRejectedValueOnce(new Error('native passthrough unavailable'))

    await act(async () => { mountIsland() })
    await waitFor(() => expect(tauriMocks.isCursorOverNotch).toHaveBeenCalledTimes(2))

    expect(tauriMocks.setNotchIgnoreCursorEvents.mock.calls).toEqual([[false]])

    await act(async () => { nextHoverProbe.resolve(false) })

    expect(tauriMocks.setNotchIgnoreCursorEvents.mock.calls).toEqual([[false], [false]])
  })

  it.each(['succeeds', 'fails'])('serializes native cursor passthrough when the stale hidden request %s', async (result) => {
    tauriMocks.isTauri.mockReturnValue(true)
    const pendingCollapsedPassthrough = deferred()
    tauriMocks.setNotchIgnoreCursorEvents
      .mockImplementationOnce(() => pendingCollapsedPassthrough.promise)
      .mockResolvedValue(undefined)

    useConfigStore.setState({ interactionMode: 'minimal' })
    const currentSession = session({ phase: 'processing' })
    useSessionStore.setState({
      sessions: { [currentSession.id]: currentSession },
      sessionList: [currentSession],
      activeSessionId: currentSession.id,
      panelState: 'collapsed',
      activeOverlay: null,
      overlayQueue: [],
      rateLimits: undefined,
      hookNotification: null,
      wakeSilencedUntil: 0,
      focusedTerminal: null,
    })

    render(<NotchPanel />)

    await waitFor(() => {
      expect(tauriMocks.setNotchIgnoreCursorEvents).toHaveBeenCalledWith(true)
    })

    act(() => {
      useSessionStore.getState().setPanelState('hover')
    })

    expect(tauriMocks.setNotchIgnoreCursorEvents).toHaveBeenCalledTimes(1)

    await act(async () => {
      if (result === 'succeeds') pendingCollapsedPassthrough.resolve()
      else pendingCollapsedPassthrough.reject(new Error('native passthrough unavailable'))
      await pendingCollapsedPassthrough.promise.catch(() => {})
    })

    await waitFor(() => {
      expect(tauriMocks.setNotchIgnoreCursorEvents).toHaveBeenCalledWith(false)
    })
    expect(tauriMocks.setNotchIgnoreCursorEvents.mock.calls.map(([ignore]) => ignore)).toEqual([true, false])
  })

  it('cancels delayed collapsed cursor passthrough when the hover list opens first', async () => {
    tauriMocks.isTauri.mockReturnValue(true)
    const currentSession = session({ phase: 'idle' })
    useSessionStore.setState({
      sessions: { [currentSession.id]: currentSession },
      sessionList: [currentSession],
      activeSessionId: currentSession.id,
      panelState: 'collapsed',
      activeOverlay: null,
      overlayQueue: [],
      rateLimits: undefined,
      hookNotification: null,
      wakeSilencedUntil: 0,
      focusedTerminal: null,
    })

    render(<NotchPanel />)

    await waitFor(() => {
      expect(tauriMocks.isCursorOverNotch).toHaveBeenCalled()
    })
    expect(tauriMocks.setNotchIgnoreCursorEvents).not.toHaveBeenCalledWith(true)

    act(() => {
      useSessionStore.getState().setPanelState('hover')
    })

    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 150))
    })

    expect(tauriMocks.setNotchIgnoreCursorEvents).not.toHaveBeenCalledWith(true)
    expect(tauriMocks.setNotchIgnoreCursorEvents).toHaveBeenCalledWith(false)
  })

  it('starts native repositioning from the expanded top drag handle', async () => {
    useConfigStore.setState({ allowHorizontalDrag: true })
    mountIsland(null, { phase: 'idle' })

    const dragHandle = screen.getByTestId('notch-drag-handle')
    fireEvent.pointerDown(dragHandle, { button: 0, pointerId: 7, clientX: 100, clientY: 2 })
    fireEvent.pointerMove(dragHandle, { pointerId: 7, pointerType: 'mouse', clientX: 118, clientY: 2 })

    await waitFor(() => {
      expect(tauriMocks.startNotchDrag).toHaveBeenCalledWith(0, 686, 192, 'auto', true)
    })
    expect(screen.getByRole('region', { name: 'AgentBro' })).toHaveAttribute('data-dragging', 'true')
    expect(screen.getByText('agentbro · Port dynamic island')).toBeInTheDocument()

    fireEvent.pointerUp(dragHandle, { pointerId: 7 })

    await waitFor(() => {
      expect(tauriMocks.endNotchDrag).toHaveBeenCalledWith(0)
    })
  })

  it('waits for native drag startup before ending a released gesture', async () => {
    const start = deferred<number | null>()
    tauriMocks.startNotchDrag.mockReturnValueOnce(start.promise)
    useConfigStore.setState({ allowHorizontalDrag: true })
    mountIsland(null, { phase: 'idle' })

    const handle = screen.getByTestId('notch-drag-handle')
    fireEvent.pointerDown(handle, { button: 0, pointerId: 7, clientX: 100, clientY: 2 })
    fireEvent.pointerMove(handle, { pointerId: 7, clientX: 118, clientY: 2 })
    await waitFor(() => expect(tauriMocks.startNotchDrag).toHaveBeenCalledTimes(1))
    fireEvent.pointerUp(handle, { pointerId: 7 })
    fireEvent.mouseUp(window)
    expect(tauriMocks.endNotchDrag).not.toHaveBeenCalled()
    const panel = screen.getByRole('region', { name: 'AgentBro' })
    expect(panel).toHaveAttribute('data-dragging', 'true')

    await act(async () => { start.resolve(4) })
    expect(tauriMocks.endNotchDrag).toHaveBeenCalledExactlyOnceWith(4)
    expect(panel).toHaveAttribute('data-dragging', 'false')
  })

  it('lets pending Windows frame writes finish before native dragging without replaying the old position', async () => {
    const platform = vi.spyOn(window.navigator, 'platform', 'get').mockReturnValue('Win32')
    try {
      const earlierResize = deferred<{ anchorOffsetX: number }>()
      tauriMocks.isTauri.mockReturnValue(true)
      tauriMocks.resizeNotch.mockReturnValueOnce(earlierResize.promise)
      useConfigStore.setState({ allowHorizontalDrag: true, displayMonitor: 'primary', panelHorizontalOffset: 0 })
      mountIsland(null, { phase: 'idle' })
      await waitFor(() => expect(tauriMocks.resizeNotch).toHaveBeenCalledTimes(1))

      await act(async () => { useConfigStore.getState().updateConfig('panelHorizontalOffset', 24) })
      expect(tauriMocks.resizeNotch).toHaveBeenCalledTimes(2)

      const handle = screen.getByTestId('notch-drag-handle')
      fireEvent.pointerDown(handle, { button: 0, pointerId: 7, clientX: 100, clientY: 2 })
      await act(async () => {
        fireEvent.pointerMove(handle, { pointerId: 7, pointerType: 'mouse', clientX: 118, clientY: 2 })
      })
      expect(tauriMocks.startNotchDrag).not.toHaveBeenCalled()

      await act(async () => { earlierResize.resolve({ anchorOffsetX: 0 }) })
      expect(tauriMocks.startNotchDrag).toHaveBeenCalledTimes(1)
      expect(tauriMocks.resizeNotch).toHaveBeenCalledTimes(2)

      fireEvent.pointerUp(handle, { pointerId: 7 })
      await waitFor(() => expect(tauriMocks.endNotchDrag).toHaveBeenCalledTimes(1))
    } finally {
      platform.mockRestore()
    }
  })

  it('cancels a Windows drag released before the pending frame write finishes', async () => {
    const platform = vi.spyOn(window.navigator, 'platform', 'get').mockReturnValue('Win32')
    try {
      const resize = deferred<{ anchorOffsetX: number }>()
      tauriMocks.isTauri.mockReturnValue(true)
      tauriMocks.resizeNotch.mockReturnValueOnce(resize.promise)
      useConfigStore.setState({ allowHorizontalDrag: true, displayMonitor: 'primary' })
      mountIsland(null, { phase: 'idle' })
      await waitFor(() => expect(tauriMocks.resizeNotch).toHaveBeenCalledTimes(1))

      const handle = screen.getByTestId('notch-drag-handle')
      const panel = screen.getByRole('region', { name: 'AgentBro' })
      const beginDrag = () => {
        fireEvent.pointerDown(handle, { button: 0, pointerId: 7, clientX: 100, clientY: 2 })
        fireEvent.pointerMove(handle, { pointerId: 7, pointerType: 'mouse', clientX: 118, clientY: 2 })
      }
      beginDrag()
      fireEvent.pointerUp(handle, { pointerId: 7 })
      await act(async () => { resize.resolve({ anchorOffsetX: 0 }) })

      expect(tauriMocks.startNotchDrag).not.toHaveBeenCalled()
      expect(tauriMocks.endNotchDrag).not.toHaveBeenCalled()
      expect(panel).toHaveAttribute('data-dragging', 'false')

      beginDrag()
      await waitFor(() => expect(tauriMocks.startNotchDrag).toHaveBeenCalledTimes(1))
      fireEvent.pointerUp(handle, { pointerId: 7 })
      await waitFor(() => expect(tauriMocks.endNotchDrag).toHaveBeenCalledTimes(1))
    } finally {
      platform.mockRestore()
    }
  })

  it('waits for the final drag offset before resizing the Island after release', async () => {
    const finish = deferred<number | null>()
    tauriMocks.isTauri.mockReturnValue(true)
    tauriMocks.endNotchDrag.mockReturnValueOnce(finish.promise)
    useConfigStore.setState({ allowHorizontalDrag: true })
    mountIsland(null, { phase: 'idle' })
    await waitFor(() => expect(tauriMocks.resizeNotch).toHaveBeenCalled())

    const handle = screen.getByTestId('notch-drag-handle')
    fireEvent.pointerDown(handle, { button: 0, pointerId: 7, clientX: 100, clientY: 2 })
    fireEvent.pointerMove(handle, { pointerId: 7, clientX: 118, clientY: 2 })
    await waitFor(() => expect(tauriMocks.startNotchDrag).toHaveBeenCalledTimes(1))

    tauriMocks.resizeNotch.mockClear()
    act(() => { useSessionStore.getState().setPanelState('expanded') })
    fireEvent.pointerUp(handle, { pointerId: 7 })
    await waitFor(() => expect(tauriMocks.endNotchDrag).toHaveBeenCalledTimes(1))
    expect(tauriMocks.resizeNotch).not.toHaveBeenCalled()

    await act(async () => { finish.resolve(36) })
    expect(tauriMocks.resizeNotch).toHaveBeenCalled()
    expect(tauriMocks.resizeNotch.mock.calls.every(([, , offset]) => offset === 36)).toBe(true)
  })

  it('finishes the previous drag before starting another with the same pointer', async () => {
    const finish = deferred<number | null>()
    tauriMocks.endNotchDrag.mockReturnValueOnce(finish.promise)
    useConfigStore.setState({ allowHorizontalDrag: true })
    mountIsland(null, { phase: 'idle' })
    const handle = screen.getByTestId('notch-drag-handle')

    const beginDrag = () => {
      fireEvent.pointerDown(handle, { button: 0, pointerId: 7, clientX: 100, clientY: 2 })
      fireEvent.pointerMove(handle, { pointerId: 7, clientX: 118, clientY: 2 })
    }
    beginDrag()
    await waitFor(() => expect(tauriMocks.startNotchDrag).toHaveBeenCalledTimes(1))
    fireEvent.pointerUp(handle, { pointerId: 7 })
    await waitFor(() => expect(tauriMocks.endNotchDrag).toHaveBeenCalledTimes(1))
    beginDrag()
    expect(tauriMocks.startNotchDrag).toHaveBeenCalledTimes(1)

    await act(async () => { finish.resolve(25) })
    expect(tauriMocks.startNotchDrag).toHaveBeenCalledTimes(2)
    expect(tauriMocks.startNotchDrag).toHaveBeenLastCalledWith(25, 686, 192, 'auto', false)
    fireEvent.pointerUp(handle, { pointerId: 7 })
    await waitFor(() => expect(tauriMocks.endNotchDrag).toHaveBeenCalledTimes(2))
  })

  it('releases pointer capture when native drag startup rejects', async () => {
    const start = deferred<number | null>()
    tauriMocks.startNotchDrag.mockReturnValueOnce(start.promise)
    useConfigStore.setState({ allowHorizontalDrag: true })
    mountIsland(null, { phase: 'idle' })

    const island = screen.getByRole('region', { name: 'AgentBro' })
    const capture = vi.fn()
    const release = vi.fn()
    Object.assign(island, {
      setPointerCapture: capture,
      hasPointerCapture: () => true,
      releasePointerCapture: release,
    })
    const handle = screen.getByTestId('notch-drag-handle')
    fireEvent.pointerDown(handle, { button: 0, pointerId: 7, clientX: 100, clientY: 2 })
    fireEvent.pointerMove(handle, { pointerId: 7, clientX: 118, clientY: 2 })
    expect(capture).toHaveBeenCalledWith(7)
    await waitFor(() => expect(tauriMocks.startNotchDrag).toHaveBeenCalledTimes(1))

    await act(async () => { start.reject(new Error('native drag failed')) })
    expect(release).toHaveBeenCalledWith(7)
    expect(island).toHaveAttribute('data-dragging', 'false')
    expect(tauriMocks.endNotchDrag).not.toHaveBeenCalled()
  })

  it('finishes a matching native release without a DOM event and ignores an older release', async () => {
    const start = deferred<number | null>()
    tauriMocks.isTauri.mockReturnValue(true)
    tauriMocks.startNotchDrag.mockReturnValueOnce(start.promise).mockResolvedValueOnce(11)
    tauriMocks.endNotchDrag.mockResolvedValueOnce(36)
    useConfigStore.setState({ allowHorizontalDrag: true })
    mountIsland(null, { phase: 'idle' })

    const panel = screen.getByRole('region', { name: 'AgentBro' })
    const handle = screen.getByTestId('notch-drag-handle')
    const beginDrag = () => {
      fireEvent.pointerDown(handle, { button: 0, pointerId: 7, clientX: 100, clientY: 2 })
      fireEvent.pointerMove(handle, { pointerId: 7, pointerType: 'mouse', clientX: 118, clientY: 2 })
    }
    const notifyStopped = tauriMocks.listen.mock.calls.find(([event]) => event === 'notch-drag-stopped')![1]
    const stop = (payload: number) => act(async () => {
      notifyStopped({ event: 'notch-drag-stopped', id: 1, payload })
    })

    beginDrag()
    await waitFor(() => expect(tauriMocks.startNotchDrag).toHaveBeenCalledTimes(1))
    await stop(10)
    expect(tauriMocks.endNotchDrag).not.toHaveBeenCalled()
    await act(async () => { start.resolve(10) })
    expect(panel).toHaveAttribute('data-dragging', 'false')
    expect(tauriMocks.endNotchDrag).toHaveBeenCalledExactlyOnceWith(10)
    expect(useConfigStore.getState().panelHorizontalOffset).toBe(36)

    beginDrag()
    await waitFor(() => expect(tauriMocks.startNotchDrag).toHaveBeenCalledTimes(2))
    await stop(10)
    expect(panel).toHaveAttribute('data-dragging', 'true')
    expect(tauriMocks.endNotchDrag).toHaveBeenCalledExactlyOnceWith(10)
    await stop(11)
    expect(panel).toHaveAttribute('data-dragging', 'false')
    expect(tauriMocks.endNotchDrag).toHaveBeenLastCalledWith(11)
  })

  it('keeps native interaction enabled when opening session detail', async () => {
    tauriMocks.isTauri.mockReturnValue(true)
    mountIsland()

    fireEvent.click(screen.getByText('agentbro · Port dynamic island'))

    await waitFor(() => expect(useSessionStore.getState().panelState).toBe('expanded'))
    expect(tauriMocks.setNotchIgnoreCursorEvents).toHaveBeenCalledWith(false)
    expect(tauriMocks.setNotchFocusable).toHaveBeenCalledWith(true)
  })

  it('does not auto-collapse while the detail input has draft text', async () => {
    useConfigStore.setState({ autoCollapse: true, collapseDelay: 1 })
    mountIsland(null, { phase: 'idle' })

    fireEvent.click(screen.getByText('agentbro · Port dynamic island'))
    await waitFor(() => expect(useSessionStore.getState().panelState).toBe('expanded'))

    const input = await screen.findByRole('textbox') as HTMLInputElement
    fireEvent.change(input, { target: { value: 'keep this draft' } })
    expect(input).toHaveAttribute('data-has-draft', 'true')

    fireEvent.pointerLeave(screen.getByRole('region', { name: 'AgentBro' }).parentElement!)
    await new Promise((resolve) => setTimeout(resolve, 20))
    expect(useSessionStore.getState().panelState).toBe('expanded')
    await new Promise((resolve) => setTimeout(resolve, 1200))

    fireEvent.change(input, { target: { value: '' } })
    expect(input).toHaveAttribute('data-has-draft', 'false')
    fireEvent.pointerLeave(screen.getByRole('region', { name: 'AgentBro' }).parentElement!)

    await waitFor(() => expect(useSessionStore.getState().panelState).toBe('collapsed'))
  })

  it('uses AgentBro-style progressive Escape: collapse first, then hide from compact', async () => {
    mountIsland()

    fireEvent.keyDown(document.body, { key: 'Escape' })

    expect(useSessionStore.getState().panelState).toBe('collapsed')
    expect(useSessionStore.getState().wakeSilencedUntil).toBe(0)
    expect(tauriMocks.setNotchFocusable).toHaveBeenCalledWith(false)

    fireEvent.keyDown(document.body, { key: 'Escape' })

    expect(useSessionStore.getState().wakeSilencedUntil).toBeGreaterThan(Date.now())
    await waitFor(() => {
      expect(screen.getByRole('region', { name: 'AgentBro' }).parentElement).toHaveAttribute(
        'data-island-hidden',
        'true',
      )
    })
  })

  it('steps Escape from detail back to the hover list without silencing wakeups', async () => {
    mountIsland()

    fireEvent.click(screen.getByText('agentbro · Port dynamic island'))
    await screen.findByRole('button', { name: 'notch.back' })

    fireEvent.keyDown(document.body, { key: 'Escape' })

    expect(useSessionStore.getState().panelState).toBe('hover')
    expect(useSessionStore.getState().wakeSilencedUntil).toBe(0)
    expect(await screen.findByRole('button', { name: 'agentbro · Port dynamic island' })).toHaveFocus()
  })

  it('reads the detail once on open and keeps a newer transcript when the first read finishes late', async () => {
    const firstRead = deferred<ChatHistorySlice>()
    tauriMocks.getChatHistoryTail
      .mockReturnValueOnce(firstRead.promise)
      .mockResolvedValueOnce(assistantHistory('Current reply from the transcript'))
    mountIsland()

    fireEvent.click(screen.getByRole('button', { name: 'agentbro · Port dynamic island' }))
    await screen.findByRole('button', { name: 'notch.back' })
    expect(tauriMocks.getChatHistoryTail).toHaveBeenCalledExactlyOnceWith('s1', { limit: 50, minConversationMessages: 10 })

    act(() => {
      const current = { ...useSessionStore.getState().sessions.s1, lastActivityAt: Date.now() }
      useSessionStore.setState({ sessions: { s1: current }, sessionList: [current] })
    })
    expect(await screen.findByText('Current reply from the transcript')).toBeInTheDocument()

    await act(async () => { firstRead.resolve(assistantHistory('Earlier transcript reply')) })
    expect(screen.queryByText('Earlier transcript reply')).not.toBeInTheDocument()
    expect(screen.getByText('Current reply from the transcript')).toBeInTheDocument()
    expect(tauriMocks.getChatHistoryTail).toHaveBeenCalledTimes(2)
  })

  it('keeps a transcript pushed by the file watcher while a detail read is pending', async () => {
    const firstRead = deferred<ChatHistorySlice>()
    tauriMocks.getChatHistoryTail.mockReturnValueOnce(firstRead.promise)
    mountIsland()

    fireEvent.click(screen.getByRole('button', { name: 'agentbro · Port dynamic island' }))
    await screen.findByRole('button', { name: 'notch.back' })
    act(() => useSessionStore.getState().setChatHistory('s1', [
      { role: 'assistant', content: 'Reply from the live watcher', timestamp: Date.now() },
    ]))

    await act(async () => { firstRead.resolve(assistantHistory('Older disk snapshot')) })
    expect(screen.getByText('Reply from the live watcher')).toBeInTheDocument()
    expect(screen.queryByText('Older disk snapshot')).not.toBeInTheDocument()
    expect(tauriMocks.getChatHistoryTail).toHaveBeenCalledTimes(1)
  })

  it('keeps same-time replies and updates existing tools in a bounded live transcript', async () => {
    const timestamp = '2026-11-01T00:00:00Z'
    const prompt: ParsedMessage = { id: 'prompt', role: 'user', timestamp, blocks: [{ type: 'text', text: 'Check the file' }] }
    const tool: ParsedMessage = {
      id: 'tool', role: 'assistant', timestamp, blocks: [{ type: 'tool_use', id: 'read', name: 'Read', input: {} }],
    }
    const result: ParsedMessage = {
      id: 'result', role: 'user', timestamp,
      blocks: [{ type: 'tool_result', toolUseId: 'read', content: 'Missing file', isError: true }],
    }
    const reply: ParsedMessage = {
      id: 'reply', role: 'assistant', timestamp, blocks: [{ type: 'text', text: 'The file is missing' }],
    }
    const allMessages = [prompt, tool, result, reply]
    const update = {
      sessionId: 's1',
      history: { messages: allMessages, hasMore: true, totalCount: 612, firstMessageId: 'prompt', transcriptPath: null },
    }
    const pendingRead = deferred<ChatHistorySlice>()
    tauriMocks.getChatHistoryTail.mockReturnValueOnce(pendingRead.promise)
    tauriMocks.isTauri.mockReturnValue(true)
    renderHook(() => useConversationUpdates())
    await waitFor(() => expect(tauriMocks.listen).toHaveBeenCalledWith('conversation-update', expect.any(Function)))
    const emit = tauriMocks.listen.mock.calls.find(([name]) => name === 'conversation-update')?.[1] as EventCallback<typeof update>
    tauriMocks.isTauri.mockReturnValue(false)
    mountIsland(null, {
      chatHistory: [
        { role: 'user', content: 'An old parsed prompt', timestamp: Date.parse(timestamp) },
        ...mapParsedMessages([prompt, tool]),
        { role: 'user', content: 'An unsynced follow-up', timestamp: Date.parse(timestamp) + 1, optimistic: true },
      ],
    })
    fireEvent.click(screen.getByRole('button', { name: 'agentbro · Port dynamic island' }))
    await screen.findByRole('button', { name: 'notch.back' })
    act(() => emit({ event: 'conversation-update', id: 1, payload: update }))

    expect(await screen.findByText('The file is missing')).toBeInTheDocument()
    expect(screen.getByText('An unsynced follow-up')).toBeInTheDocument()
    expect(screen.queryByText('An old parsed prompt')).not.toBeInTheDocument()
    const readTool = useSessionStore.getState().sessions.s1.chatHistory.find((message) => message.role === 'assistant')
    expect(readTool?.toolCalls).toMatchObject([{ toolUseId: 'read', status: 'error', result: 'Missing file' }])
    act(() => emit({ event: 'conversation-update', id: 2, payload: update }))
    await act(async () => { pendingRead.resolve(assistantHistory('Earlier disk snapshot')) })
    expect(screen.getAllByText('The file is missing')).toHaveLength(1)
    expect(screen.queryByText('Earlier disk snapshot')).not.toBeInTheDocument()
  })

  it('discards a late detail read after Escape or a keyboard session switch', async () => {
    const firstRead = deferred<ChatHistorySlice>()
    const nextRead = deferred<ChatHistorySlice>()
    tauriMocks.getChatHistoryTail.mockReturnValueOnce(firstRead.promise).mockReturnValueOnce(nextRead.promise)
    useConfigStore.setState({
      shortcuts: [{ action: 'next-session', label: 'Next Session', keys: 'CommandOrControl+]' }],
    })
    mountIsland()
    const second = session({ id: 's2', sessionTitle: 'Second workspace' })
    act(() => {
      const first = useSessionStore.getState().sessions.s1
      useSessionStore.setState({ sessions: { s1: first, s2: second }, sessionList: [first, second] })
    })

    fireEvent.click(screen.getByRole('button', { name: 'agentbro · Port dynamic island' }))
    const back = await screen.findByRole('button', { name: 'notch.back' })
    fireEvent.keyDown(back, { key: ']', ...primaryModifierKeyEvent() })
    await waitFor(() => expect(tauriMocks.getChatHistoryTail).toHaveBeenLastCalledWith(
      's2', { limit: 50, minConversationMessages: 10 },
    ))
    await act(async () => { firstRead.resolve(assistantHistory('Late first session reply')) })
    expect(useSessionStore.getState().sessions.s1.chatHistory).toEqual([])

    fireEvent.keyDown(back, { key: 'Escape' })
    expect(useSessionStore.getState().panelState).toBe('hover')
    expect(useSessionStore.getState().activeSessionId).toBe('s2')
    await act(async () => { nextRead.resolve(assistantHistory('Late closed session reply')) })
    expect(useSessionStore.getState().sessions.s2.chatHistory).toEqual([])
  })

  it('keeps the unsent reply separate from conversation search', async () => {
    mountIsland()
    fireEvent.click(screen.getByText('agentbro · Port dynamic island'))
    const reply = await screen.findByPlaceholderText('notch.typeMessage')
    fireEvent.change(reply, { target: { value: 'keep my draft' } })
    fireEvent.keyDown(reply, { key: 'f', metaKey: true })
    const input = screen.getByRole('searchbox')
    fireEvent.change(input, { target: { value: 'keep my draft' } })
    expect(screen.getByText('0 / 0')).toBeInTheDocument()
    fireEvent.keyDown(input, { key: 'Enter' })
    fireEvent.keyDown(input, { key: 'Escape' })
    expect(reply).toHaveValue('keep my draft')
    expect(tauriMocks.sendMessage).not.toHaveBeenCalled()
  })

  it('uses Ctrl+F and Escape inside conversation search without acting on the pending approval', async () => {
    mountIsland(null, { phase: 'waiting_approval', pendingPermission: { toolName: 'Read', toolInput: '{}' },
      chatHistory: [{ role: 'user', content: 'retry payment', timestamp: 1234 }] })
    fireEvent.click(screen.getByRole('button', { name: 'agentbro · Port dynamic island' }))
    const back = await screen.findByRole('button', { name: 'notch.back' })
    fireEvent.keyDown(back, { key: 'f', ctrlKey: true })
    const input = screen.getByRole('searchbox', { name: 'notch.chatSearch.label' })
    expect(input).toHaveFocus()
    fireEvent.change(input, { target: { value: 'retry' } })
    fireEvent.keyDown(input, { key: 'Enter' })
    fireEvent.keyDown(input, { key: 'Escape', isComposing: true })
    expect(input).toHaveFocus()
    fireEvent.keyDown(input, { key: 'Escape' })
    expect(screen.queryByRole('searchbox')).toBeNull()
    expect(useSessionStore.getState().panelState).toBe('expanded')
    expect(tauriMocks.respondPermission).not.toHaveBeenCalled()
    expect(tauriMocks.sendMessage).not.toHaveBeenCalled()
    fireEvent.keyDown(back, { key: 'Escape' })
    expect(useSessionStore.getState().panelState).toBe('hover')
  })

  it('keeps search keys inside the list and opens the matching session without answering the pending request', async () => {
    mountIsland(null, { sessionTitle: 'Waiting task', phase: 'waiting_approval', pendingPermission: { toolName: 'Read', toolInput: '{}' } })
    const current = useSessionStore.getState().sessions.s1
    const other = session({ id: 's2', sessionTitle: 'Second task' })
    act(() => useSessionStore.setState({ sessions: { s1: current, s2: other }, sessionList: [current, other] }))
    const input = screen.getByRole('searchbox')
    input.focus()
    fireEvent.change(input, { target: { value: 'second' } })
    fireEvent.keyDown(input, { key: 'Escape' })
    expect(useSessionStore.getState().panelState).toBe('hover')
    expect(input).toHaveValue('')
    fireEvent.change(input, { target: { value: 'second' } })
    fireEvent.keyDown(input, { key: 'Enter', isComposing: true })
    expect(useSessionStore.getState().panelState).toBe('hover')
    fireEvent.keyDown(input, { key: 'Enter' })
    expect(tauriMocks.respondPermission).not.toHaveBeenCalled()
    expect(await screen.findByRole('button', { name: 'notch.back' })).toHaveFocus()
    expect(useSessionStore.getState().activeSessionId).toBe('s2')
  })

  it.each(['Escape', 'Back'])('restores the original session title after a keyboard %s and list reordering', async (exit) => {
    const keyboard = userEvent.setup()
    useConfigStore.setState({ maxVisibleSessions: 1 })
    mountIsland(null, { sessionTitle: 'Keyboard workspace' })
    const title = 'agentbro · Keyboard workspace'
    screen.getByRole('button', { name: title }).focus()
    await keyboard.keyboard('{Enter}')
    const back = await screen.findByRole('button', { name: 'notch.back' })
    expect(back).toHaveFocus()
    expect(fireEvent.keyDown(back, { key: 'Enter', repeat: true })).toBe(false)

    const current = useSessionStore.getState().sessions.s1
    const next = session({
      id: 's2', sessionTitle: 'New approval', phase: 'waiting_approval',
      pendingPermission: { toolName: 'Read', toolUseId: 'reorder-test', toolInput: '{}' },
    })
    act(() => useSessionStore.setState({ sessions: { s1: current, s2: next }, sessionList: [next, current] }))
    expect(back).toHaveFocus()
    tauriMocks.setNotchFocusable.mockClear()
    await keyboard.keyboard(exit === 'Escape' ? '{Escape}' : '[Space]')

    expect(await screen.findByRole('button', { name: title })).toHaveFocus()
    expect(screen.getByRole('button', { name: 'agentbro · New approval' })).toBeInTheDocument()
    expect(useSessionStore.getState().panelState).toBe('hover')
    expect(tauriMocks.setNotchFocusable).not.toHaveBeenCalledWith(false)
    expect(tauriMocks.respondPermission).not.toHaveBeenCalled()
  })

  it('moves focus to a remaining session when the open detail disappears', async () => {
    mountIsland(null, { sessionTitle: 'Closing session' })
    const keyboard = userEvent.setup()
    screen.getByRole('button', { name: 'agentbro · Closing session' }).focus()
    await keyboard.keyboard('{Enter}')
    expect(await screen.findByRole('button', { name: 'notch.back' })).toHaveFocus()

    const remaining = session({ id: 's2', sessionTitle: 'Remaining session' })
    act(() => useSessionStore.setState({
      sessions: { s2: remaining }, sessionList: [remaining], activeSessionId: null,
    }))
    expect(await screen.findByRole('button', { name: 'agentbro · Remaining session' })).toHaveFocus()
  })

  it('renders task-completion feedback as an AgentBro-style panel', () => {
    mountIsland({
      id: 'completion-s1',
      sessionId: 's1',
      type: 'completion',
      data: { summary: 'All island parity checks passed' },
      createdAt: Date.now(),
    })

    expect(screen.getByRole('region', { name: 'AgentBro' })).toHaveAttribute('data-island-state', 'feedback')
    expect(screen.getAllByText('All island parity checks passed').length).toBeGreaterThan(0)
    expect(screen.getByText('完成')).toBeInTheDocument()
    expect(screen.getByPlaceholderText('Send a message...')).toBeInTheDocument()
  })

  it('renders assistant-response feedback as an AgentBro-style panel', () => {
    mountIsland({
      id: 'response-s1',
      sessionId: 's1',
      type: 'response',
      data: {
        responseText: 'Ready for the next integration step',
        userMessage: 'Can you continue the migration?',
      },
      createdAt: Date.now(),
    })

    expect(screen.getByRole('region', { name: 'AgentBro' })).toHaveAttribute('data-island-state', 'feedback')
    expect(screen.getAllByText('Can you continue the migration?').length).toBeGreaterThan(0)
    expect(screen.getAllByText('Ready for the next integration step').length).toBeGreaterThan(0)
    expect(screen.getByText('New reply')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'notch.jumpToTerminal' })).toBeInTheDocument()
    expect(screen.getByPlaceholderText('Send a message...')).toBeInTheDocument()
  })

  it('dismisses feedback from the close button without jumping to terminal', () => {
    mountIsland({
      id: 'response-s1-close',
      sessionId: 's1',
      type: 'response',
      data: {
        responseText: 'Close this feedback panel',
        userMessage: 'Did it finish?',
      },
      createdAt: Date.now(),
    })

    fireEvent.mouseDown(screen.getByRole('button', { name: 'Dismiss' }))

    expect(tauriMocks.jumpToTerminal).not.toHaveBeenCalled()
    expect(useSessionStore.getState().activeOverlay).toBeNull()
    expect(useSessionStore.getState().panelState).toBe('collapsed')
  })

  it('renders assistant-response feedback as a popup while collapsed', () => {
    const activeOverlay: OverlayItem = {
      id: 'response-s1-collapsed',
      sessionId: 's1',
      type: 'response',
      data: {
        responseText: 'Collapsed response should still pop up',
        userMessage: 'Did it finish?',
      },
      createdAt: Date.now(),
    }
    const currentSession = session()
    useSessionStore.setState({
      sessions: { [currentSession.id]: currentSession },
      sessionList: [currentSession],
      activeSessionId: currentSession.id,
      panelState: 'collapsed',
      activeOverlay,
      overlayQueue: [activeOverlay],
      rateLimits: undefined,
      hookNotification: null,
      wakeSilencedUntil: 0,
      focusedTerminal: null,
    })

    render(<NotchPanel />)

    expect(screen.getByRole('region', { name: 'AgentBro' })).toHaveAttribute('data-island-state', 'feedback')
    expect(screen.getByRole('region', { name: 'AgentBro' })).toHaveAttribute('aria-expanded', 'true')
    expect(screen.getAllByText('Collapsed response should still pop up').length).toBeGreaterThan(0)
  })

  it('focuses a collapsed feedback popup when native hover enters it', async () => {
    tauriMocks.isTauri.mockReturnValue(true)
    tauriMocks.isCursorOverNotch.mockResolvedValue(true)
    const activeOverlay: OverlayItem = {
      id: 'response-s1-native-hover',
      sessionId: 's1',
      type: 'response',
      data: {
        responseText: 'Native hover should make this reply box interactive',
        userMessage: 'Can I reply here?',
      },
      createdAt: Date.now(),
    }
    const currentSession = session()
    useSessionStore.setState({
      sessions: { [currentSession.id]: currentSession },
      sessionList: [currentSession],
      activeSessionId: currentSession.id,
      panelState: 'collapsed',
      activeOverlay,
      overlayQueue: [activeOverlay],
      rateLimits: undefined,
      hookNotification: null,
      wakeSilencedUntil: 0,
      focusedTerminal: null,
    })

    render(<NotchPanel />)

    await waitFor(() => {
      expect(tauriMocks.setNotchIgnoreCursorEvents).toHaveBeenCalledWith(false)
      expect(tauriMocks.setNotchFocusable).toHaveBeenCalledWith(true)
    })
    expect(useSessionStore.getState().panelState).toBe('collapsed')
    expect(screen.getByPlaceholderText('Send a message...')).toBeInTheDocument()
  })

  it('keeps collapsed feedback popups interactive without delayed cursor passthrough', async () => {
    tauriMocks.isTauri.mockReturnValue(true)
    tauriMocks.isCursorOverNotch.mockResolvedValue(false)
    const activeOverlay: OverlayItem = {
      id: 'response-s1-no-passthrough',
      sessionId: 's1',
      type: 'response',
      data: {
        responseText: 'Visible feedback should stay clickable',
        userMessage: 'Can I click it?',
      },
      createdAt: Date.now(),
    }
    const currentSession = session()
    useSessionStore.setState({
      sessions: { [currentSession.id]: currentSession },
      sessionList: [currentSession],
      activeSessionId: currentSession.id,
      panelState: 'collapsed',
      activeOverlay,
      overlayQueue: [activeOverlay],
      rateLimits: undefined,
      hookNotification: null,
      wakeSilencedUntil: 0,
      focusedTerminal: null,
    })

    render(<NotchPanel />)

    await waitFor(() => {
      expect(tauriMocks.isCursorOverNotch).toHaveBeenCalled()
    })
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 260))
    })

    expect(tauriMocks.setNotchIgnoreCursorEvents).toHaveBeenCalledWith(false)
    expect(tauriMocks.setNotchIgnoreCursorEvents).not.toHaveBeenCalledWith(true)
    expect(screen.getByPlaceholderText('Send a message...')).toBeInTheDocument()
  })

  it('keeps the feedback countdown running while hovered and collapses as soon as hover leaves after expiry', () => {
    mockIslandTimeouts()
    try {
      useConfigStore.setState({ autoCollapse: true, taskCompleteDwellSeconds: 3 })
      const activeOverlay: OverlayItem = {
        id: 'response-s1-countdown',
        sessionId: 's1',
        type: 'response',
        data: {
          responseText: 'Countdown should not restart on hover',
          userMessage: 'Did it finish?',
        },
        createdAt: Date.now(),
      }
      const currentSession = session()
      useSessionStore.setState({
        sessions: { [currentSession.id]: currentSession },
        sessionList: [currentSession],
        activeSessionId: currentSession.id,
        panelState: 'collapsed',
        activeOverlay,
        overlayQueue: [activeOverlay],
        rateLimits: undefined,
        hookNotification: null,
        wakeSilencedUntil: 0,
        focusedTerminal: null,
      })

      render(<NotchPanel />)
      const hitbox = screen.getByRole('region', { name: 'AgentBro' }).parentElement!

      act(() => {
        vi.advanceTimersByTime(2_000)
      })
      fireEvent.pointerEnter(hitbox)
      act(() => {
        vi.advanceTimersByTime(1_100)
      })

      expect(useSessionStore.getState().activeOverlay?.id).toBe(activeOverlay.id)

      fireEvent.pointerLeave(hitbox)

      expect(useSessionStore.getState().activeOverlay).toBeNull()
      expect(useSessionStore.getState().panelState).toBe('collapsed')
    } finally {
      vi.useRealTimers()
    }
  })

  it('can open detail again after returning to the hover list without leaving the island', async () => {
    mountIsland()

    fireEvent.click(screen.getByText('agentbro · Port dynamic island'))

    await waitFor(() => expect(useSessionStore.getState().panelState).toBe('expanded'))
    await new Promise((resolve) => setTimeout(resolve, 600))
    tauriMocks.setNotchFocusable.mockClear()

    fireEvent.click(screen.getByRole('button', { name: 'notch.back' }))

    await waitFor(() => expect(useSessionStore.getState().panelState).toBe('hover'))

    fireEvent.click(await screen.findByText('agentbro · Port dynamic island'))

    await waitFor(() => expect(useSessionStore.getState().panelState).toBe('expanded'))
  })

  it('shows a failed jump without losing the session and clears the alert on retry', async () => {
    mountIsland()
    tauriMocks.setNotchFocusable.mockRejectedValueOnce('Window unavailable')
    tauriMocks.jumpToTerminal.mockRejectedValueOnce('Terminal unavailable')
    const jump = screen.getByRole('button', { name: 'notch.jumpToTerminal' })

    fireEvent.click(jump)
    expect(await screen.findByRole('alert')).toHaveTextContent('notch.jumpFailed')
    expect(useSessionStore.getState().panelState).toBe('hover')
    fireEvent.click(jump)
    await waitFor(() => expect(screen.queryByRole('alert')).not.toBeInTheDocument())
    expect(tauriMocks.jumpToTerminal).toHaveBeenCalledTimes(2)
  })

  it('routes the hover-list jump arrow to the terminal command without opening detail', async () => {
    mountIsland()

    fireEvent.click(screen.getByRole('button', { name: 'notch.jumpToTerminal' }))

    expect(tauriMocks.jumpToTerminal).toHaveBeenCalledWith('s1')
    expect(tauriMocks.setNotchFocusable).toHaveBeenCalledWith(false)
    expect(useSessionStore.getState().panelState).toBe('hover')
  })

  it('routes the detail jump button and message input to terminal APIs', async () => {
    mountIsland()

    fireEvent.click(screen.getByText('agentbro · Port dynamic island'))
    await waitFor(() => expect(useSessionStore.getState().panelState).toBe('expanded'))

    await screen.findByRole('button', { name: 'notch.back' })
    fireEvent.click(document.querySelector('.chat-header__jump')!)
    expect(tauriMocks.jumpToTerminal).toHaveBeenCalledWith('s1')
    expect(tauriMocks.setNotchFocusable).toHaveBeenCalledWith(false)

    const input = await screen.findByPlaceholderText('notch.typeMessage')
    fireEvent.change(input, { target: { value: 'continue please' } })
    fireEvent.mouseDown(screen.getByRole('button', { name: 'notch.send' }))

    await waitFor(() => expect(tauriMocks.sendMessage).toHaveBeenCalledWith('s1', 'continue please'))
  })

  it('keeps a failed follow-up draft and blocks duplicate sends while waiting', async () => {
    const firstSend = deferred()
    tauriMocks.sendMessage.mockReturnValueOnce(firstSend.promise)
    mountIsland()

    const title = 'agentbro · Port dynamic island'
    fireEvent.click(screen.getByRole('button', { name: title }))
    const input = await screen.findByPlaceholderText('notch.typeMessage')
    const send = screen.getByRole('button', { name: 'notch.send' })
    fireEvent.change(input, { target: { value: 'Check the test output' } })
    fireEvent.mouseDown(send)
    fireEvent.keyDown(input, { key: 'Enter' })

    expect(tauriMocks.sendMessage).toHaveBeenCalledExactlyOnceWith('s1', 'Check the test output')
    expect(input).toHaveValue('Check the test output')
    expect(send).toBeDisabled()

    fireEvent.keyDown(input, { key: 'Escape' })
    await waitFor(() => expect(input).not.toBeInTheDocument())
    fireEvent.click(screen.getByRole('button', { name: title }))
    const reopened = await screen.findByPlaceholderText('notch.typeMessage')
    expect(reopened).toHaveValue('Check the test output')
    expect(screen.getByRole('button', { name: 'notch.send' })).toBeDisabled()

    await act(async () => { firstSend.reject(new Error('Terminal disconnected')) })
    expect(screen.getByRole('alert')).toHaveTextContent('Terminal disconnected')
    expect(reopened).toHaveValue('Check the test output')
    expect(screen.getByRole('button', { name: 'notch.send' })).not.toBeDisabled()

    fireEvent.keyDown(reopened, { key: 'Enter' })
    await waitFor(() => expect(reopened).toHaveValue(''))
    expect(tauriMocks.sendMessage).toHaveBeenNthCalledWith(2, 's1', 'Check the test output')
    expect(screen.queryByRole('alert')).not.toBeInTheDocument()
    expect(screen.getByText('Check the test output')).toBeInTheDocument()
  })

  it('keeps follow-up errors and newer edits with the session that owns them', async () => {
    const firstSend = deferred()
    const secondSend = deferred()
    tauriMocks.sendMessage.mockReturnValueOnce(firstSend.promise).mockReturnValueOnce(secondSend.promise)
    useConfigStore.setState({
      shortcuts: [{ action: 'next-session', label: 'Next Session', keys: 'CommandOrControl+]' }],
    })
    mountIsland()
    const second = session({ id: 's2', sessionTitle: 'Second workspace' })
    act(() => {
      const first = useSessionStore.getState().sessions.s1
      useSessionStore.setState({ sessions: { s1: first, s2: second }, sessionList: [first, second] })
    })
    fireEvent.click(screen.getByRole('button', { name: 'agentbro · Port dynamic island' }))
    const input = await screen.findByPlaceholderText('notch.typeMessage')
    const nextSession = () => fireEvent.keyDown(input, { key: ']', ...primaryModifierKeyEvent() })

    fireEvent.change(input, { target: { value: 'First follow-up' } })
    fireEvent.keyDown(input, { key: 'Enter' })
    nextSession()
    expect(useSessionStore.getState().activeSessionId).toBe('s2')
    expect(input).toHaveValue('')

    fireEvent.change(input, { target: { value: 'Second follow-up' } })
    fireEvent.keyDown(input, { key: 'Enter' })
    fireEvent.change(input, { target: { value: 'Newer draft in the second session' } })
    await act(async () => { firstSend.reject(new Error('First session disconnected')) })
    expect(screen.queryByRole('alert')).not.toBeInTheDocument()
    await act(async () => { secondSend.resolve() })
    expect(input).toHaveValue('Newer draft in the second session')
    expect(tauriMocks.sendMessage).toHaveBeenNthCalledWith(2, 's2', 'Second follow-up')

    nextSession()
    expect(input).toHaveValue('First follow-up')
    expect(screen.getByRole('alert')).toHaveTextContent('First session disconnected')
  })

  it('keeps a permission that arrives while the follow-up command is pending', async () => {
    const sending = deferred()
    tauriMocks.sendMessage.mockReturnValueOnce(sending.promise)
    mountIsland()

    fireEvent.click(screen.getByRole('button', { name: 'agentbro · Port dynamic island' }))
    const input = await screen.findByPlaceholderText('notch.typeMessage')
    fireEvent.change(input, { target: { value: 'Read the project status' } })
    fireEvent.keyDown(input, { key: 'Enter' })
    act(() => useSessionStore.getState().replaceAllSessions([{
      ...useSessionStore.getState().sessions.s1,
      phase: 'waiting_approval',
      pendingPermission: { toolUseId: 'new-approval', toolName: 'Read', toolInput: '{}' },
    }]))

    await act(async () => { sending.resolve() })
    const current = useSessionStore.getState().sessions.s1
    expect(current.phase).toBe('waiting_approval')
    expect(current.pendingPermission?.toolUseId).toBe('new-approval')
  })

  it('keeps a failed detail reply and its draft available for retry', async () => {
    tauriMocks.respondQuestion.mockRejectedValueOnce(new Error('Hook disconnected'))
    mountIsland(null, {
      phase: 'waiting_input',
      pendingQuestion: { toolUseId: 'detail-question', question: 'Need confirmation', options: [] },
    })

    fireEvent.click(screen.getByText('agentbro · Port dynamic island'))
    await waitFor(() => expect(useSessionStore.getState().panelState).toBe('expanded'))

    const input = await screen.findByPlaceholderText('notch.typeReply')
    fireEvent.change(input, { target: { value: 'ok' } })
    fireEvent.keyDown(input, { key: 'Enter' })

    expect(await screen.findByRole('alert')).toHaveTextContent('Hook disconnected')
    expect(input).toHaveValue('ok')
    expect(useSessionStore.getState().sessions.s1.pendingQuestion?.toolUseId).toBe('detail-question')

    fireEvent.keyDown(input, { key: 'Enter' })
    expect(tauriMocks.respondQuestion).toHaveBeenNthCalledWith(2, 's1', 'ok', 'detail-question')
    expect(tauriMocks.sendMessage).not.toHaveBeenCalledWith('s1', 'ok')
    await waitFor(() => expect(useSessionStore.getState().sessions.s1.pendingQuestion).toBeUndefined())
  })

  it('shows the pending tool and routes detail approval actions on mouse down', async () => {
    const toolInput = '{"command":"pnpm test"}'
    mountIsland(null, {
      phase: 'waiting_approval',
      pendingPermission: { toolUseId: 'pending-bash', toolName: 'Bash', toolInput },
      chatHistory: [
        { role: 'permission', toolName: 'Bash', toolInput, timestamp: 1 },
        { role: 'tool_use', toolUseId: 'pending-bash', toolName: 'Bash', toolInput, status: 'running', timestamp: 2 },
        {
          role: 'assistant', content: '', trailingContent: 'Waiting for confirmation', timestamp: 3,
          toolCalls: [{ toolUseId: 'pending-bash', toolName: 'Bash', toolInput, status: 'running' }],
        },
      ],
      activeTools: [
        { toolUseId: 'pending-bash', toolName: 'Bash', toolInput, status: 'running', startedAt: 2 },
        { toolUseId: 'other-bash', toolName: 'Bash', toolInput: 'echo background', status: 'running', startedAt: 3 },
      ],
    })

    act(() => {
      useSessionStore.getState().setPanelState('expanded')
    })
    await waitFor(() => expect(document.querySelector('.chat-view')).toBeInTheDocument())

    expect(document.querySelector('.approval-bar__warning-text')).toHaveTextContent('notch.needsApproval')
    expect(document.querySelector('.approval-bar__tool-name')).toHaveTextContent('Bash')
    expect(document.querySelector('.approval-bar__tool-input')).toHaveTextContent('pnpm test')
    expect(document.querySelector('.msg__perm-header')).toHaveTextContent('notch.permissionRequest')
    expect(screen.getByText('Waiting for confirmation')).toBeInTheDocument()
    expect(document.querySelector('.msg__process')).not.toBeInTheDocument()
    const runningTools = document.querySelectorAll('.msg--tool')
    expect(runningTools).toHaveLength(1)
    fireEvent.click(runningTools[0])
    expect(runningTools[0]).toHaveTextContent('echo background')
    const allowButton = document.querySelector('.approval-bar__btn--allow') as HTMLElement
    expect(allowButton).toBeInTheDocument()
    fireEvent.mouseDown(allowButton)

    expect(tauriMocks.respondPermission).toHaveBeenCalledWith('s1', true, false, 'pending-bash')
    await waitFor(() => {
      expect(useSessionStore.getState().sessions.s1.pendingPermission).toBeUndefined()
    })
  })

  it('routes permission overlay actions to permission responses and clears the pending request', async () => {
    mountIsland({
      id: 'permission-s1',
      sessionId: 's1',
      type: 'permission',
      data: { toolName: 'Bash', toolInput: 'pnpm test' },
      createdAt: Date.now(),
    }, {
      phase: 'waiting_approval',
      pendingPermission: { toolName: 'Bash', toolInput: 'pnpm test' },
    })

    const allowButton = document.querySelector('.perm-card__btn--allow') as HTMLElement
    expect(allowButton).toBeInTheDocument()
    fireEvent.click(allowButton)

    expect(tauriMocks.respondPermission).toHaveBeenCalledWith('s1', true, undefined, undefined)
    await waitFor(() => {
      expect(useSessionStore.getState().sessions.s1.pendingPermission).toBeUndefined()
    })
  })

  it.each(['Enter', 'Escape'])('leaves composing %s with the input method while writing denial feedback', async (key) => {
    const permission = { toolUseId: 'permission-ime', toolName: 'Bash', toolInput: 'pnpm test' }
    mountIsland({
      id: 'permission-s1-ime',
      sessionId: 's1',
      type: 'permission',
      data: permission,
      createdAt: Date.now(),
    }, { phase: 'waiting_approval', pendingPermission: permission })

    fireEvent.click(screen.getByRole('button', { name: 'notch.deny' }))
    const input = screen.getByPlaceholderText('Tell Claude why (optional)...')
    fireEvent.change(input, { target: { value: '先确认改动' } })
    const panelState = useSessionStore.getState().panelState

    expect(fireEvent.keyDown(input, { key, isComposing: true })).toBe(true)
    expect(fireEvent.keyDown(input, { key, keyCode: 229 })).toBe(true)
    expect(screen.getByPlaceholderText('Tell Claude why (optional)...')).toHaveValue('先确认改动')
    expect(useSessionStore.getState().activeOverlay?.id).toBe('permission-s1-ime')
    expect(useSessionStore.getState().panelState).toBe(panelState)
    expect(useSessionStore.getState().sessions.s1.pendingPermission).toEqual(permission)
    expect(tauriMocks.respondPermission).not.toHaveBeenCalled()

    fireEvent.keyDown(input, { key: 'Enter' })
    expect(tauriMocks.respondPermission).toHaveBeenCalledExactlyOnceWith('s1', false, undefined, 'permission-ime')
    await waitFor(() => expect(tauriMocks.sendMessage).toHaveBeenCalledExactlyOnceWith('s1', '先确认改动'))
  })

  it('retains denial feedback on delivery failure and sends it after the retry is confirmed', async () => {
    const failure = deferred()
    const retry = deferred()
    tauriMocks.respondPermission.mockReturnValueOnce(failure.promise).mockReturnValueOnce(retry.promise)
    const permission = { toolUseId: 'hook-permission', toolName: 'Bash', toolInput: 'pnpm test' }
    mountIsland({
      id: 'permission-s1-retry',
      sessionId: 's1',
      type: 'permission',
      data: permission,
      createdAt: Date.now(),
    }, { phase: 'waiting_approval', pendingPermission: permission })

    fireEvent.click(screen.getByRole('button', { name: 'notch.deny' }))
    const feedback = screen.getByPlaceholderText('Tell Claude why (optional)...')
    fireEvent.change(feedback, { target: { value: 'Use the targeted test instead' } })
    fireEvent.keyDown(feedback, { key: 'Enter' })
    fireEvent.keyDown(feedback, { key: 'Enter' })
    expect(tauriMocks.respondPermission).toHaveBeenCalledExactlyOnceWith('s1', false, undefined, 'hook-permission')
    expect(tauriMocks.sendMessage).not.toHaveBeenCalled()

    await act(async () => failure.reject(new Error('Hook disconnected')))
    expect(await screen.findByRole('alert')).toHaveTextContent('Hook disconnected')
    expect(feedback).toHaveValue('Use the targeted test instead')
    expect(useSessionStore.getState().sessions.s1.pendingPermission).toEqual(permission)
    expect(tauriMocks.sendMessage).not.toHaveBeenCalled()

    fireEvent.keyDown(feedback, { key: 'Enter' })
    expect(tauriMocks.respondPermission).toHaveBeenCalledTimes(2)
    expect(tauriMocks.sendMessage).not.toHaveBeenCalled()
    await act(async () => retry.resolve())
    expect(tauriMocks.sendMessage).toHaveBeenCalledExactlyOnceWith('s1', 'Use the targeted test instead')
    expect(useSessionStore.getState().sessions.s1.pendingPermission).toBeUndefined()
  })

  it('retries the same Qoder Desktop denial if the Hook reply fails', async () => {
    tauriMocks.respondPermission.mockRejectedValueOnce(new Error('Hook disconnected'))
    const permission = { toolUseId: 'qoder-permission', toolName: 'Bash', toolInput: '{"command":"pwd"}' }
    mountIsland({
      id: 'qoder-permission-overlay',
      sessionId: 's1',
      type: 'permission',
      data: permission,
      createdAt: Date.now(),
    }, { agentType: 'qoder-desktop', phase: 'waiting_approval', pendingPermission: permission })

    fireEvent.click(screen.getByRole('button', { name: 'notch.deny' }))
    expect(tauriMocks.respondPermission).toHaveBeenCalledExactlyOnceWith('s1', false, undefined, 'qoder-permission')
    expect(await screen.findByRole('alert')).toHaveTextContent('Hook disconnected')
    expect(useSessionStore.getState().sessions.s1.pendingPermission).toEqual(permission)

    fireEvent.click(screen.getByRole('button', { name: 'notch.deny' }))
    expect(tauriMocks.respondPermission).toHaveBeenCalledTimes(2)
    expect(tauriMocks.respondPermission).toHaveBeenLastCalledWith('s1', false, undefined, 'qoder-permission')
    await waitFor(() => expect(useSessionStore.getState().sessions.s1.pendingPermission).toBeUndefined())
    expect(tauriMocks.sendMessage).not.toHaveBeenCalled()
  })

  it.each([
    ['hover', '.hover-list__inline-btn--deny'],
    ['expanded', '.approval-bar__btn--deny'],
  ] as const)('shows a failed permission decision in the %s view and permits a retry', async (panel, selector) => {
    tauriMocks.respondPermission.mockRejectedValueOnce('Hook disconnected')
    const permission = { toolUseId: 'hook-permission', toolName: 'Bash', toolInput: 'pnpm test' }
    mountIsland(null, { phase: 'waiting_approval', pendingPermission: permission })
    act(() => useSessionStore.getState().setPanelState(panel))

    const deny = await waitFor(() => {
      const button = document.querySelector(selector)
      expect(button).toBeInTheDocument()
      return button!
    })
    fireEvent.click(deny)
    expect(await screen.findByRole('alert')).toHaveTextContent('Hook disconnected')
    expect(useSessionStore.getState().sessions.s1.pendingPermission).toEqual(permission)

    fireEvent.click(deny)
    expect(tauriMocks.respondPermission).toHaveBeenCalledTimes(2)
    await waitFor(() => expect(useSessionStore.getState().sessions.s1.pendingPermission).toBeUndefined())
  })

  it('ignores a stale approval action for a different request without a tool-use ID', async () => {
    const first = { toolName: 'Bash', toolInput: 'pnpm test' }
    const next = { ...first, toolInput: 'pnpm build' }
    mountIsland(null, { phase: 'waiting_approval', pendingPermission: next })

    expect(await answerDisplayedPermission('s1', first, true)).toBe(false)
    expect(tauriMocks.respondPermission).not.toHaveBeenCalled()
    expect(useSessionStore.getState().sessions.s1.pendingPermission).toEqual(next)
  })

  it('keeps a second permission open when the first response arrives late', async () => {
    const firstReply = deferred()
    tauriMocks.respondPermission.mockReturnValueOnce(firstReply.promise)
    const first = { toolUseId: 'first', toolName: 'Bash', toolInput: '{"command":"pnpm test"}' }
    const second = { ...first, toolUseId: 'second', toolInput: '{"command":"pnpm build"}' }
    mountIsland({
      id: 'permission-s1-first',
      sessionId: 's1',
      type: 'permission',
      data: first,
      createdAt: Date.now(),
    }, { agentType: 'deepseek-harness', phase: 'waiting_approval', pendingPermission: first })

    fireEvent.click(document.querySelector('.perm-card__btn--allow') as HTMLElement)
    expect(tauriMocks.respondPermission).toHaveBeenCalledWith('s1', true, undefined, 'first')

    await act(async () => {
      const store = useSessionStore.getState()
      store.replaceAllSessions([{ ...store.sessions.s1, pendingPermission: second }])
      firstReply.resolve()
      await firstReply.promise
    })
    const store = useSessionStore.getState()
    expect(store.sessions.s1.pendingPermission).toEqual(second)
    expect(store.sessions.s1.phase).toBe('waiting_approval')
    expect(store.activeOverlay?.data).toEqual(second)

    const previousCard = screen.queryByText('pnpm test')?.closest('.overlay-card')
    const previousDeny = previousCard?.querySelector('.perm-card__btn--deny')
    if (previousDeny) fireEvent.click(previousDeny)
    expect(tauriMocks.respondPermission).toHaveBeenCalledTimes(1)

    const currentCard = (await screen.findByText('pnpm build')).closest('.overlay-card')
    const deny = currentCard?.querySelector('.perm-card__btn--deny')
    expect(deny).toBeInTheDocument()
    fireEvent.click(deny as HTMLElement)
    expect(tauriMocks.respondPermission).toHaveBeenLastCalledWith('s1', false, undefined, 'second')
    await waitFor(() => expect(useSessionStore.getState().sessions.s1.pendingPermission).toBeUndefined())
  })

  it('opens the island when backend snapshots introduce a permission request', async () => {
    tauriMocks.isTauri.mockReturnValue(true)
    useSessionStore.setState({
      sessions: {},
      sessionList: [],
      activeSessionId: null,
      panelState: 'collapsed',
      activeOverlay: null,
      overlayQueue: [],
      rateLimits: undefined,
      hookNotification: null,
      wakeSilencedUntil: 0,
      focusedTerminal: null,
    })

    render(<NotchPanel />)

    act(() => {
      useSessionStore.getState().replaceAllSessions([
        session({
          id: 'backend-permission',
          phase: 'waiting_approval',
          pendingPermission: {
            toolName: 'Bash',
            toolInput: '{"command":"echo smoke"}',
          },
        }),
      ])
    })

    await waitFor(() => {
      expect(useSessionStore.getState().activeOverlay?.type).toBe('permission')
    })
    await waitFor(() => {
      expect(useSessionStore.getState().panelState).toBe('hover')
    })
    await waitFor(() => {
      expect(tauriMocks.resizeNotch).toHaveBeenCalledWith(
        expect.any(Number),
        expect.any(Number),
        expect.any(Number),
        expect.anything(),
      )
    })
  })

  it('ignores legacy single-letter permission shortcuts', () => {
    mountIsland({
      id: 'permission-s1',
      sessionId: 's1',
      type: 'permission',
      data: { toolName: 'Bash', toolInput: 'pnpm test' },
      createdAt: Date.now(),
    }, {
      phase: 'waiting_approval',
      pendingPermission: { toolName: 'Bash', toolInput: 'pnpm test' },
    })

    fireEvent.keyDown(document.body, { key: 'y' })
    fireEvent.keyDown(document.body, { key: 'A' })
    fireEvent.keyDown(document.body, { key: 'n' })

    expect(tauriMocks.respondPermission).not.toHaveBeenCalled()
    expect(useSessionStore.getState().sessions.s1.pendingPermission).toBeDefined()
  })

  it('does not approve permission requests with the old default window shortcut', () => {
    mountIsland({
      id: 'permission-s1',
      sessionId: 's1',
      type: 'permission',
      data: { toolName: 'Bash', toolInput: 'pnpm test' },
      createdAt: Date.now(),
    }, {
      phase: 'waiting_approval',
      pendingPermission: { toolName: 'Bash', toolInput: 'pnpm test' },
    })

    fireEvent.keyDown(window, { key: 'Enter', metaKey: true })

    expect(tauriMocks.respondPermission).not.toHaveBeenCalled()
    expect(useSessionStore.getState().sessions.s1.pendingPermission).toBeDefined()
  })

  it('routes numbered question shortcuts through respondQuestion', async () => {
    mountIsland(null, {
      phase: 'waiting_input',
      pendingQuestion: { question: 'Pick one', options: ['Overlay', 'Detail', 'Compact'] },
    })

    fireEvent.keyDown(window, { key: '2', ...primaryModifierKeyEvent() })

    expect(tauriMocks.respondQuestion).toHaveBeenCalledWith('s1', 'Detail')
    expect(tauriMocks.sendMessage).not.toHaveBeenCalledWith('s1', 'Detail')
    await waitFor(() => expect(useSessionStore.getState().sessions.s1.pendingQuestion).toBeUndefined())
  })

  it('does not collapse multi-select questions through numbered shortcuts', () => {
    mountIsland(null, {
      phase: 'waiting_input',
      pendingQuestion: { question: 'Pick targets', options: ['Preview', 'Docs', 'Production'], multiSelect: true },
    })

    fireEvent.keyDown(window, { key: '2', ...primaryModifierKeyEvent() })

    expect(tauriMocks.respondQuestion).not.toHaveBeenCalled()
    expect(useSessionStore.getState().sessions.s1.pendingQuestion).toBeDefined()
  })

  it('uses the visible question card for numbered shortcuts when another session is selected', async () => {
    const visibleQuestion = { toolUseId: 'visible', question: 'Pick a view', options: ['Overlay', 'Detail'] }
    const otherQuestion = { toolUseId: 'other', question: 'Pick a target', options: ['Local', 'Remote'] }
    mountIsland({
      id: 'visible-question',
      sessionId: 's1',
      type: 'question',
      data: visibleQuestion,
      createdAt: Date.now(),
    }, { phase: 'waiting_input', pendingQuestion: visibleQuestion })
    act(() => {
      const s1 = useSessionStore.getState().sessions.s1
      const s2 = session({ id: 's2', phase: 'waiting_input', pendingQuestion: otherQuestion })
      useSessionStore.setState({ sessions: { s1, s2 }, sessionList: [s1, s2], activeSessionId: 's2' })
    })

    fireEvent.keyDown(window, { key: '2', ...primaryModifierKeyEvent() })

    expect(tauriMocks.respondQuestion).toHaveBeenCalledExactlyOnceWith('s1', 'Detail', 'visible')
    await waitFor(() => expect(useSessionStore.getState().sessions.s1.pendingQuestion).toBeUndefined())
    expect(useSessionStore.getState().sessions.s2.pendingQuestion).toEqual(otherQuestion)
  })

  it('routes configured approval shortcuts to plan modes when a plan is pending', async () => {
    useConfigStore.setState({
      shortcuts: [
        { action: 'approve-action', label: 'Approve Action', keys: '⌘+a' },
        { action: 'reject-action', label: 'Reject Action', keys: '⌘+d' },
      ],
    })
    mountIsland(null, {
      phase: 'waiting_approval',
      planTitle: 'Implementation plan',
      planContent: '1. Fix shortcut routing',
    })

    fireEvent.keyDown(window, { key: 'a', metaKey: true })

    expect(tauriMocks.respondPlan).toHaveBeenCalledWith('s1', 'acceptEdits', undefined, undefined)
    expect(tauriMocks.respondPermission).not.toHaveBeenCalled()
    await waitFor(() => expect(useSessionStore.getState().sessions.s1.planTitle).toBeUndefined())

    cleanup()
    tauriMocks.respondPlan.mockClear()
    mountIsland(null, {
      phase: 'waiting_approval',
      planTitle: 'Implementation plan',
      planContent: '1. Fix shortcut routing',
    })

    fireEvent.keyDown(window, { key: 'd', metaKey: true })

    expect(tauriMocks.respondPlan).toHaveBeenCalledWith('s1', 'manual', undefined, undefined)
    expect(tauriMocks.respondPermission).not.toHaveBeenCalled()
    await waitFor(() => expect(useSessionStore.getState().sessions.s1.planTitle).toBeUndefined())
  })

  it('routes recorded symbol shortcuts to permission actions', () => {
    useConfigStore.setState({
      shortcuts: [
        { action: 'approve-action', label: 'Approve Action', keys: '⌘+⇧+A' },
        { action: 'reject-action', label: 'Reject Action', keys: '' },
      ],
    })
    mountIsland({
      id: 'permission-s1',
      sessionId: 's1',
      type: 'permission',
      data: { toolName: 'Bash', toolInput: 'pnpm test' },
      createdAt: Date.now(),
    }, {
      phase: 'waiting_approval',
      pendingPermission: { toolName: 'Bash', toolInput: 'pnpm test' },
    })

    fireEvent.keyDown(window, { key: 'a', metaKey: true, shiftKey: true })

    expect(tauriMocks.respondPermission).toHaveBeenCalledWith('s1', true, undefined, undefined)
  })

  it.each([['a', true], ['d', false]] as const)('uses the displayed request for the %s shortcut with two pending permissions', async (key, allowed) => {
    useConfigStore.setState({ shortcuts: [
      { action: 'approve-action', label: 'Approve Action', keys: 'CommandOrControl+Shift+A' },
      { action: 'reject-action', label: 'Reject Action', keys: 'CommandOrControl+Shift+D' },
    ] })
    const displayed = { toolUseId: 'visible', toolName: 'Bash', toolInput: 'echo visible' }
    const other = { toolUseId: 'other', toolName: 'Bash', toolInput: 'echo other' }
    const displayedOverlay: OverlayItem = {
      id: 'visible-permission',
      sessionId: 's1',
      type: 'permission',
      data: displayed,
      createdAt: Date.now(),
    }
    mountIsland(displayedOverlay, { phase: 'waiting_approval', pendingPermission: displayed })
    act(() => {
      const s1 = useSessionStore.getState().sessions.s1
      const s2 = session({ id: 's2', phase: 'waiting_approval', pendingPermission: other })
      useSessionStore.setState({
        sessions: { s1, s2 },
        sessionList: [s1, s2],
        activeSessionId: 's2',
        overlayQueue: [displayedOverlay, { ...displayedOverlay, id: 'next-permission', sessionId: 's2', data: other }],
      })
    })

    const stroke = { key, shiftKey: true, ...primaryModifierKeyEvent() }
    fireEvent.keyDown(window, stroke)

    expect(tauriMocks.respondPermission).toHaveBeenCalledExactlyOnceWith('s1', allowed, undefined, 'visible')
    await waitFor(() => expect(document.querySelector('[data-blocking-overlay-id="next-permission"]:not([inert])')).toBeInTheDocument())
    fireEvent.keyDown(window, { ...stroke, repeat: true })

    expect(tauriMocks.respondPermission).toHaveBeenCalledTimes(1)
    expect(useSessionStore.getState().sessions.s1.pendingPermission).toBeUndefined()
    expect(useSessionStore.getState().sessions.s2.pendingPermission).toEqual(other)
  })

  it('does not answer another request behind a visible blocking card', () => {
    const permission = { toolUseId: 'permission-id', toolName: 'Bash', toolInput: 'echo visible' }
    const question = { toolUseId: 'question-id', question: 'Which output?', options: ['Summary', 'Full'] }
    mountIsland({
      id: 'visible-permission',
      sessionId: 's1',
      type: 'permission',
      data: permission,
      createdAt: Date.now(),
    }, { phase: 'waiting_approval', pendingPermission: permission })
    act(() => {
      const s1 = useSessionStore.getState().sessions.s1
      const s2 = session({ id: 's2', phase: 'waiting_input', pendingQuestion: question })
      useSessionStore.setState({ sessions: { s1, s2 }, sessionList: [s1, s2], activeSessionId: 's2' })
    })

    fireEvent.keyDown(window, { key: '1', ...primaryModifierKeyEvent() })

    expect(tauriMocks.respondQuestion).not.toHaveBeenCalled()
  })

  it('does not approve a hidden permission while a question card is visible', () => {
    useConfigStore.setState({ shortcuts: [{ action: 'approve-action', label: 'Approve Action', keys: 'CommandOrControl+Shift+A' }] })
    const question = { toolUseId: 'question-id', question: 'Which output?', options: ['Summary', 'Full'] }
    mountIsland({
      id: 'visible-question',
      sessionId: 's1',
      type: 'question',
      data: question,
      createdAt: Date.now(),
    }, { phase: 'waiting_input', pendingQuestion: question })
    act(() => {
      const s1 = useSessionStore.getState().sessions.s1
      const permission = { toolUseId: 'other', toolName: 'Bash', toolInput: 'echo other' }
      const s2 = session({ id: 's2', phase: 'waiting_approval', pendingPermission: permission })
      useSessionStore.setState({ sessions: { s1, s2 }, sessionList: [s1, s2], activeSessionId: 's2' })
    })

    fireEvent.keyDown(window, { key: 'a', shiftKey: true, ...primaryModifierKeyEvent() })

    expect(tauriMocks.respondPermission).not.toHaveBeenCalled()
    expect(tauriMocks.respondQuestion).not.toHaveBeenCalled()
  })

  it('keeps permission shortcuts inactive in the read-only subagent transcript', async () => {
    useConfigStore.setState({
      islandMonitorSubagents: true,
      showAgentActivityDetails: true,
      shortcuts: [{ action: 'reject-action', label: 'Reject Action', keys: 'CommandOrControl+Shift+D' }],
    })
    const permission = { toolUseId: 'parent-request', toolName: 'Bash', toolInput: 'echo parent' }
    mountIsland(null, {
      phase: 'waiting_approval',
      pendingPermission: permission,
      subagents: [{
        agentId: 'child',
        agentType: 'Explore',
        description: 'Inspect workspace',
        agentTranscriptPath: 'demo://subagent/child',
        startedAt: Date.now() - 1000,
        status: 'completed',
        tools: [],
      }],
    })
    act(() => useSessionStore.getState().setPanelState('expanded'))
    fireEvent.click(await screen.findByRole('button', { name: 'Expand subagents' }))
    fireEvent.click(screen.getByRole('button', { name: /Inspect workspace/ }))
    expect(await screen.findByText('readonly')).toBeInTheDocument()

    const stroke = { key: 'd', shiftKey: true, ...primaryModifierKeyEvent() }
    fireEvent.keyDown(window, stroke)
    expect(tauriMocks.respondPermission).not.toHaveBeenCalled()

    fireEvent.click(document.querySelector('.chat-view__subagent-back')!)
    fireEvent.keyDown(window, stroke)
    expect(tauriMocks.respondPermission).toHaveBeenCalledExactlyOnceWith('s1', false, undefined, 'parent-request')
    await waitFor(() => expect(useSessionStore.getState().sessions.s1.pendingPermission).toBeUndefined())
  })

  it('routes configured panel and session navigation shortcuts', () => {
    useConfigStore.setState({
      shortcuts: [
        { action: 'toggle-panel', label: 'Toggle Panel', keys: '⌘+⇧+I' },
        { action: 'expand-panel', label: 'Expand Panel', keys: '⌘+⇧+E' },
        { action: 'next-session', label: 'Next Session', keys: '⌘+]' },
        { action: 'prev-session', label: 'Previous Session', keys: '⌘+[' },
      ],
    })
    const first = session({ id: 's1', sessionTitle: 'First session' })
    const second = session({ id: 's2', sessionTitle: 'Second session', startedAt: first.startedAt + 1 })
    useSessionStore.setState({
      sessions: { s1: first, s2: second },
      sessionList: [first, second],
      activeSessionId: 's1',
      panelState: 'collapsed',
      activeOverlay: null,
      overlayQueue: [],
      rateLimits: undefined,
      hookNotification: null,
      wakeSilencedUntil: 0,
      focusedTerminal: null,
    })

    render(<NotchPanel />)

    fireEvent.keyDown(window, { key: 'e', metaKey: true, shiftKey: true })
    expect(useSessionStore.getState().panelState).toBe('hover')

    fireEvent.keyDown(window, { key: ']', metaKey: true })
    expect(useSessionStore.getState().activeSessionId).toBe('s2')

    fireEvent.keyDown(window, { key: '[', metaKey: true })
    expect(useSessionStore.getState().activeSessionId).toBe('s1')

    fireEvent.keyDown(window, { key: 'i', metaKey: true, shiftKey: true })
    expect(useSessionStore.getState().panelState).toBe('collapsed')
  })

  it('renders fresh blocking permission as the primary island content', () => {
    mountIsland({
      id: 'permission-s1',
      sessionId: 's1',
      type: 'permission',
      data: { toolName: 'Bash', toolInput: '{"command":"pnpm test"}' },
      createdAt: Date.now(),
    }, {
      phase: 'waiting_approval',
      pendingPermission: { toolName: 'Bash', toolInput: '{"command":"pnpm test"}' },
    })

    expect(screen.getByRole('region', { name: 'AgentBro' })).toHaveAttribute('data-island-state', 'alert_permission')
    expect(hostWidthVar()).toBe('656px')
    expect(hitboxWidthVar()).toBe('656px')
    expect(document.querySelector('.notch-panel__alert-content')).toBeInTheDocument()
    expect(document.querySelector('.notch-panel__overlay')).not.toBeInTheDocument()
    expect(document.querySelector('.hover-list')).not.toBeInTheDocument()
    expect(screen.queryByText('agentbro · Port dynamic island')).not.toBeInTheDocument()

    const scrollRegion = document.querySelector('.perm-card__scroll')
    const actions = document.querySelector('.perm-card__actions')
    expect(scrollRegion).toBeInTheDocument()
    expect(scrollRegion).toHaveTextContent('Needs approval: Bash')
    expect(actions).toBeInTheDocument()
    expect(scrollRegion).not.toContainElement(actions as HTMLElement)
  })

  it('renders collapsed permission inline in the hover session list', async () => {
    mountIsland({
      id: 'permission-s1',
      sessionId: 's1',
      type: 'permission',
      data: { toolName: 'Bash', toolInput: '{"command":"pnpm test"}' },
      createdAt: Date.now(),
    }, {
      phase: 'waiting_approval',
      pendingPermission: { toolName: 'Bash', toolInput: '{"command":"pnpm test"}' },
      lastToolName: 'Bash',
      lastToolTarget: 'pnpm test',
    })

    fireEvent.keyDown(document.body, { key: 'Escape' })
    expect(useSessionStore.getState().panelState).toBe('collapsed')
    expect(document.querySelector('.collapsed-bar__waiting-label')).toHaveTextContent('Needs approval: Bash')

    fireEvent.pointerEnter(screen.getByRole('region', { name: 'AgentBro' }).parentElement!)
    await waitFor(() => expect(useSessionStore.getState().panelState).toBe('hover'))

    expect(screen.getByRole('region', { name: 'AgentBro' })).toHaveAttribute('data-island-state', 'hover')
    await waitFor(() => {
      expect(document.querySelector('.notch-panel__alert-content')).not.toBeInTheDocument()
      expect(document.querySelector('.hover-list')).toBeInTheDocument()
      expect(screen.getByText('agentbro · Port dynamic island')).toBeInTheDocument()
      const permission = document.querySelector('.hover-list__inline-perm')
      expect(permission).toHaveTextContent('notch.needsApproval')
      expect(permission).toHaveTextContent('Bash')
      expect(permission).toHaveTextContent('pnpm test')
      expect(screen.queryByText('notch.tool.running')).not.toBeInTheDocument()
    })
  })

  it('keeps the next question visible when the previous collapse timer expires during its render', async () => {
    try {
      const first = session({
        phase: 'waiting_input',
        pendingQuestion: { toolUseId: 'first-question', question: 'Use the current workspace?', options: ['Yes'] },
      })
      const second = {
        ...first,
        pendingQuestion: { toolUseId: 'second-question', question: 'Continue with the review?', options: ['Continue'] },
      }
      const store = useSessionStore.getState()
      useSessionStore.setState({ panelState: 'hover', sessions: {}, sessionList: [], activeOverlay: null, overlayQueue: [] })
      store.replaceAllSessions([first])

      let expireOnCommit = false
      let panelAfterExpiry: typeof store.panelState | undefined
      render(
        <Profiler id="question" onRender={() => {
          if (!expireOnCommit) return
          expireOnCommit = false
          vi.advanceTimersByTime(800)
          panelAfterExpiry = useSessionStore.getState().panelState
        }}>
          <NotchPanel />
        </Profiler>,
      )
      await waitFor(() => expect(screen.getByText('Use the current workspace?')).toBeVisible())

      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
      await act(async () => { store.replaceAllSessions([session()]) })
      // Poll the real animation frames without advancing the pending collapse.
      await vi.waitFor(async () => {
        await act(() => new Promise<void>((resolve) => window.requestAnimationFrame(() => resolve())))
        expect(screen.getByTestId('notch-hover-content')).toBeVisible()
      }, { interval: 0 })
      expect(vi.getTimerCount()).toBeGreaterThan(0)

      expireOnCommit = true
      await act(async () => { store.replaceAllSessions([second]) })
      expect(panelAfterExpiry).toBe('hover')
      expect(useSessionStore.getState().panelState).toBe('hover')

      vi.useRealTimers()
      await waitFor(() => expect(screen.getByText('Continue with the review?')).toBeVisible())
    } finally {
      cleanup()
      vi.useRealTimers()
    }
  })

  it('cancels pointer-leave collapse when a new question arrives after duplicate leave events', async () => {
    mockIslandTimeouts()
    try {
      useConfigStore.setState({ autoCollapse: true, collapseDelay: 600 })
      const firstQuestion = { toolUseId: 'first', question: 'First question?', options: ['Yes'] }
      mountIsland({
        id: 'question-first', sessionId: 's1', type: 'question', data: firstQuestion, createdAt: Date.now(),
      }, { phase: 'waiting_input', pendingQuestion: firstQuestion })
      const hitbox = screen.getByRole('region', { name: 'AgentBro' }).parentElement!

      await act(async () => { vi.advanceTimersByTime(1201) })
      fireEvent.pointerLeave(hitbox)
      await act(async () => { vi.advanceTimersByTime(100) })
      fireEvent.pointerLeave(hitbox)
      await act(async () => {
        useSessionStore.getState().replaceAllSessions([session({
          phase: 'waiting_input',
          pendingQuestion: { ...firstQuestion, toolUseId: 'second', question: 'Second question?' },
        })])
      })

      await act(async () => { vi.advanceTimersByTime(600) })
      expect(useSessionStore.getState().panelState).toBe('hover')
    } finally {
      cleanup()
      vi.useRealTimers()
    }
  })

  it('keeps suppressed blocking overlays queued without auto-expanding the island', async () => {
    const activeOverlay: OverlayItem = {
      id: 'permission-s1-suppressed',
      sessionId: 's1',
      type: 'permission',
      data: { toolName: 'Bash', toolInput: '{"command":"pnpm test"}' },
      createdAt: Date.now(),
      suppressed: true,
    }
    const currentSession = session({
      phase: 'waiting_approval',
      pendingPermission: { toolName: 'Bash', toolInput: '{"command":"pnpm test"}' },
    })
    useSessionStore.setState({
      sessions: { [currentSession.id]: currentSession },
      sessionList: [currentSession],
      activeSessionId: currentSession.id,
      panelState: 'collapsed',
      activeOverlay,
      overlayQueue: [activeOverlay],
      rateLimits: undefined,
      hookNotification: null,
      wakeSilencedUntil: 0,
      focusedTerminal: null,
    })

    render(<NotchPanel />)

    await waitFor(() => expect(useSessionStore.getState().panelState).toBe('collapsed'))
    expect(screen.getByRole('region', { name: 'AgentBro' })).toHaveAttribute('data-island-state', 'compact')
    expect(document.querySelector('.notch-panel__alert-content')).not.toBeInTheDocument()
  })

  it('collapses a permission alert on Escape without denying the request', () => {
    mountIsland({
      id: 'permission-s1',
      sessionId: 's1',
      type: 'permission',
      data: { toolName: 'Bash', toolInput: '{"command":"pnpm test"}' },
      createdAt: Date.now(),
    }, {
      phase: 'waiting_approval',
      pendingPermission: { toolName: 'Bash', toolInput: '{"command":"pnpm test"}' },
    })

    fireEvent.keyDown(document.body, { key: 'Escape' })

    expect(tauriMocks.respondPermission).not.toHaveBeenCalled()
    expect(useSessionStore.getState().sessions.s1.pendingPermission).toBeDefined()
    expect(useSessionStore.getState().panelState).toBe('collapsed')
    expect(screen.getByRole('region', { name: 'AgentBro' })).toHaveAttribute('data-island-state', 'compact')
  })

  it('shows the same permission request inline in the session list after the alert is collapsed', async () => {
    mountIsland({
      id: 'permission-s1',
      sessionId: 's1',
      type: 'permission',
      data: {
        toolName: 'Edit',
        toolInput: JSON.stringify({ file_path: 'src/i18n/locales/zh.json' }),
        diff: {
          filePath: 'src/i18n/locales/zh.json',
          lines: [
            { type: 'remove', lineNumber: 7, content: '"noSessionsHint": "在终端中启动 Claude Code。"' },
            { type: 'add', lineNumber: 7, content: '"noSessionsHint": "在终端中启动 AI Agent。"' },
          ],
        },
      },
      createdAt: Date.now(),
    }, {
      phase: 'waiting_approval',
      pendingPermission: {
        toolName: 'Edit',
        toolInput: JSON.stringify({ file_path: 'src/i18n/locales/zh.json' }),
        diff: {
          filePath: 'src/i18n/locales/zh.json',
          lines: [
            { type: 'remove', lineNumber: 7, content: '"noSessionsHint": "在终端中启动 Claude Code。"' },
            { type: 'add', lineNumber: 7, content: '"noSessionsHint": "在终端中启动 AI Agent。"' },
          ],
        },
      },
    })

    fireEvent.keyDown(document.body, { key: 'Escape' })
    fireEvent.pointerEnter(screen.getByRole('region', { name: 'AgentBro' }).parentElement!)

    await waitFor(() => expect(document.querySelector('.hover-list')).toBeInTheDocument())
    expect(document.querySelector('.notch-panel__alert-content')).not.toBeInTheDocument()
    expect(screen.getByText('agentbro · Port dynamic island')).toBeInTheDocument()
    expect(screen.getByText('Edit')).toBeInTheDocument()
    expect(screen.getByText('src/i18n/locales/zh.json')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: '允许一次' })).toBeInTheDocument()
  })

  it('shows the same plan request inline in the session list after the alert is collapsed', async () => {
    mountIsland({
      id: 'plan-s1',
      sessionId: 's1',
      type: 'plan',
      data: {
        planTitle: 'Implementation plan',
        planContent: '1. Preserve session list hover',
        requestedPermissions: ['Bash: run tests'],
      },
      createdAt: Date.now(),
    }, {
      phase: 'waiting_approval',
      planTitle: 'Implementation plan',
      planContent: '1. Preserve session list hover',
      planPermissions: ['Bash: run tests'],
    })

    fireEvent.keyDown(document.body, { key: 'Escape' })
    fireEvent.pointerEnter(screen.getByRole('region', { name: 'AgentBro' }).parentElement!)

    await waitFor(() => expect(document.querySelector('.hover-list')).toBeInTheDocument())
    expect(document.querySelector('.notch-panel__alert-content')).not.toBeInTheDocument()
    expect(document.querySelector('.plan-approval__content')).not.toBeInTheDocument()
    expect(document.querySelector('.hover-list__inline-plan')?.textContent).toContain('Implementation plan')
    expect(document.querySelector('.hover-list__inline-plan')?.textContent).toContain('Preserve session list hover')
    expect(screen.getByText('Bash')).toHaveClass('hover-list__inline-plan-perm-tool')
    expect(screen.getByRole('button', { name: 'Accept Edits' })).toBeInTheDocument()
  })

  it('routes question overlay answers to respondQuestion and clears the pending question', async () => {
    mountIsland({
      id: 'question-s1',
      sessionId: 's1',
      type: 'question',
      data: { question: 'Pick one', options: ['Ship it', 'Revise'] },
      createdAt: Date.now(),
    }, {
      phase: 'waiting_input',
      pendingQuestion: { question: 'Pick one', options: ['Ship it', 'Revise'] },
    })

    expect(screen.getByRole('button', { name: 'notch.showAllSessions' })).toBeInTheDocument()
    fireEvent.mouseDown(screen.getByText('Ship it').closest('.question-card__option-row')!)

    expect(tauriMocks.respondQuestion).toHaveBeenCalledWith('s1', 'Ship it')
    await waitFor(() => expect(useSessionStore.getState().sessions.s1.pendingQuestion).toBeUndefined())
  })

  it('reaches an ordinary question choice by Tab and replies with Enter', async () => {
    const prompt = { toolUseId: 'keyboard-choice', question: 'Pick one', options: ['Ship it', 'Revise'] }
    mountIsland({
      id: 'question-keyboard', sessionId: 's1', type: 'question', data: prompt, createdAt: Date.now(),
    }, { phase: 'waiting_input', pendingQuestion: prompt })

    const keyboard = userEvent.setup()
    const choice = screen.getByRole('button', { name: 'Ship it' })
    for (let tabs = 0; tabs < 8 && document.activeElement !== choice; tabs++) await keyboard.tab()
    expect(choice).toHaveFocus()
    await keyboard.keyboard('{Enter}')

    expect(tauriMocks.respondQuestion).toHaveBeenCalledExactlyOnceWith('s1', 'Ship it', 'keyboard-choice')
    await waitFor(() => expect(useSessionStore.getState().sessions.s1.pendingQuestion).toBeUndefined())
  })

  it('keeps the custom question response open until an ordinary Enter submits it', async () => {
    const prompt = { toolUseId: 'keyboard-custom', question: 'What is your plan?', options: [] }
    mountIsland({
      id: 'question-keyboard-custom', sessionId: 's1', type: 'question', data: prompt, createdAt: Date.now(),
    }, { phase: 'waiting_input', pendingQuestion: prompt })

    const keyboard = userEvent.setup()
    const other = screen.getByRole('button', { name: 'Other' })
    other.focus()
    await keyboard.keyboard('[Space]')
    const field = await screen.findByPlaceholderText('Type your response...')
    expect(field).toHaveFocus()
    fireEvent.compositionStart(field)
    fireEvent.compositionEnd(field, { data: '先在测试环境运行' })
    fireEvent.change(field, { target: { value: '先在测试环境运行' } })
    fireEvent.keyDown(field, { key: 'Escape', keyCode: 229 })
    fireEvent.keyDown(field, { key: 'Enter', keyCode: 229 })
    expect(field).toHaveValue('先在测试环境运行')
    expect(field).toHaveFocus()
    expect(tauriMocks.respondQuestion).not.toHaveBeenCalled()

    await keyboard.keyboard('{Enter}')
    expect(tauriMocks.respondQuestion).toHaveBeenCalledExactlyOnceWith('s1', '先在测试环境运行', 'keyboard-custom')
    await waitFor(() => expect(useSessionStore.getState().sessions.s1.pendingQuestion).toBeUndefined())
  })

  it('keeps a replacement question visible after the earlier reply finishes', async () => {
    const sent = deferred()
    tauriMocks.respondQuestion.mockReturnValueOnce(sent.promise)
    const first = { toolUseId: 'first', question: 'Pick one', options: ['Ship it', 'Revise'] }
    mountIsland({
      id: 'question-first',
      sessionId: 's1',
      type: 'question',
      data: first,
      createdAt: Date.now(),
    }, { phase: 'waiting_input', pendingQuestion: first })

    const option = screen.getByText('Ship it').closest('.question-card__option-row')!
    fireEvent.mouseDown(option)
    fireEvent.mouseDown(option)
    expect(tauriMocks.respondQuestion).toHaveBeenCalledExactlyOnceWith('s1', 'Ship it', 'first')
    expect(useSessionStore.getState().sessions.s1.pendingQuestion).toEqual(first)

    const second = { ...first, toolUseId: 'second', options: ['Ship it', 'Pause here'] }
    const stale = useSessionStore.getState().sessions.s1
    act(() => {
      const state = useSessionStore.getState()
      state.replaceAllSessions([{ ...state.sessions.s1, pendingQuestion: second }])
    })
    await act(async () => sent.resolve())
    act(() => useSessionStore.getState().replaceAllSessions([stale]))
    expect(useSessionStore.getState().sessions.s1.pendingQuestion).toEqual(second)
    expect(useSessionStore.getState().activeOverlay?.data).toEqual(second)

    const replaceOption = await screen.findByText('Pause here')
    fireEvent.mouseDown(replaceOption.closest('.question-card__option-row')!)
    expect(tauriMocks.respondQuestion).toHaveBeenNthCalledWith(2, 's1', 'Pause here', 'second')
    await waitFor(() => expect(useSessionStore.getState().sessions.s1.pendingQuestion).toBeUndefined())
  })

  it('opens custom input from the question chat action', () => {
    mountIsland({
      id: 'question-chat-s1',
      sessionId: 's1',
      type: 'question',
      data: { question: 'Pick one', options: ['Ship it', 'Revise'] },
      createdAt: Date.now(),
    }, {
      phase: 'waiting_input',
      pendingQuestion: { question: 'Pick one', options: ['Ship it', 'Revise'] },
    })

    fireEvent.mouseDown(screen.getByRole('button', { name: 'Chat about this' }))

    expect(screen.getByPlaceholderText('Type your response...')).toBeInTheDocument()
    expect(tauriMocks.setNotchFocusable).toHaveBeenCalledWith(true)
    expect(tauriMocks.respondQuestion).not.toHaveBeenCalled()
  })

  it('routes skip interview as a free-form question answer', async () => {
    mountIsland({
      id: 'question-skip-s1',
      sessionId: 's1',
      type: 'question',
      data: { question: 'Pick one', options: ['Ship it', 'Revise'] },
      createdAt: Date.now(),
    }, {
      phase: 'waiting_input',
      pendingQuestion: { question: 'Pick one', options: ['Ship it', 'Revise'] },
    })

    fireEvent.mouseDown(screen.getByRole('button', { name: 'Skip interview' }))

    expect(tauriMocks.respondQuestion).toHaveBeenCalledWith('s1', 'Skip interview and plan immediately')
    await waitFor(() => expect(useSessionStore.getState().sessions.s1.pendingQuestion).toBeUndefined())
  })

  it('routes multi-select question answers as a joined answer string', async () => {
    mountIsland({
      id: 'question-multi-s1',
      sessionId: 's1',
      type: 'question',
      data: { question: 'Pick targets', options: ['Preview', 'Production', 'Docs'], multiSelect: true },
      createdAt: Date.now(),
    }, {
      phase: 'waiting_input',
      pendingQuestion: { question: 'Pick targets', options: ['Preview', 'Production', 'Docs'], multiSelect: true },
    })

    const keyboard = userEvent.setup()
    const preview = screen.getByRole('button', { name: 'Preview' })
    fireEvent.mouseDown(preview)
    fireEvent.click(preview, { detail: 1 })
    expect(preview).toHaveAttribute('aria-pressed', 'true')
    const docs = screen.getByRole('button', { name: 'Docs' })
    docs.focus()
    await keyboard.keyboard('[Space]')
    const confirm = screen.getByRole('button', { name: 'Confirm (2)' })
    confirm.focus()
    await keyboard.keyboard('{Enter}')

    expect(tauriMocks.respondQuestion).toHaveBeenCalledExactlyOnceWith('s1', 'Preview, Docs')
    await waitFor(() => expect(useSessionStore.getState().sessions.s1.pendingQuestion).toBeUndefined())
  })

  it('submits multipart answers from the keyboard as JSON for the AskUserQuestion Hook', async () => {
    mountIsland({
      id: 'question-batch-s1',
      sessionId: 's1',
      type: 'question',
      data: {
        question: '[Deploy] Choose options',
        options: ['Preview', 'Ship'],
        questions: [
          {
            header: 'Deploy',
            question: 'Which target?',
            options: [
              { label: 'Preview', description: 'Open staging' },
              { label: 'Ship', description: 'Release now' },
            ],
            multiSelect: true,
          },
          {
            question: 'Notify channel?',
            options: [{ label: 'Yes' }, { label: 'No' }],
          },
        ],
      },
      createdAt: Date.now(),
    }, {
      phase: 'waiting_input',
      pendingQuestion: {
        question: '[Deploy] Choose options',
        options: ['Preview', 'Ship'],
        questions: [
          {
            header: 'Deploy',
            question: 'Which target?',
            options: [
              { label: 'Preview', description: 'Open staging' },
              { label: 'Ship', description: 'Release now' },
            ],
            multiSelect: true,
          },
          {
            question: 'Notify channel?',
            options: [{ label: 'Yes' }, { label: 'No' }],
          },
        ],
      },
    })

    const keyboard = userEvent.setup()
    const preview = screen.getByRole('button', { name: 'Preview' })
    preview.focus()
    await keyboard.keyboard('[Space]')
    expect(preview).toHaveAttribute('aria-pressed', 'true')
    const ship = screen.getByRole('button', { name: 'Ship' })
    ship.focus()
    await keyboard.keyboard('{Enter}')
    const no = screen.getByRole('button', { name: 'No' })
    no.focus()
    await keyboard.keyboard('[Space]')
    const submit = screen.getByRole('button', { name: /Submit All/ })
    submit.focus()
    await keyboard.keyboard('{Enter}')

    expect(tauriMocks.respondQuestion).toHaveBeenCalledWith(
      's1',
      JSON.stringify({
        'Which target?': 'Preview, Ship',
        'Notify channel?': 'No',
      }),
    )
    await waitFor(() => expect(useSessionStore.getState().sessions.s1.pendingQuestion).toBeUndefined())
  })

  it('routes plan overlay decisions to respondPlan and dismisses the overlay', async () => {
    mountIsland({
      id: 'plan-s1',
      sessionId: 's1',
      type: 'plan',
      data: {
        planTitle: 'Implementation plan',
        planContent: '# Fix jump\n\nContext\n\n1. Fix jump',
        requestedPermissions: [{ tool: 'Bash', prompt: 'run tests' }, 'Edit: src/App.tsx'],
      },
      createdAt: Date.now(),
    }, {
      planTitle: 'Implementation plan',
      planContent: '# Fix jump\n\nContext\n\n1. Fix jump',
      sessionTitle: 'Fix jump flow',
      subagents: [{
        agentId: 'agent-1',
        agentType: 'Explore',
        description: 'inspect jump flow',
        startedAt: Date.now() - 2_000,
        completedAt: Date.now() - 1_000,
        status: 'completed',
        tools: ['Read'],
        lastAssistantMessage: 'jump path is wired',
      }],
    })

    expect(document.querySelector('.overlay-ctx__row1')?.textContent).toContain('agentbro·Fix jump flow·Claude')
    expect(screen.getByText('Subagents (1)')).toBeInTheDocument()
    expect(screen.getByText('Explore')).toBeInTheDocument()
    expect(screen.getByText('完成')).toBeInTheDocument()
    expect(document.querySelector('.plan-approval__content')?.textContent).toContain('Fix jump')
    expect(document.querySelector('.plan-approval__perms')?.textContent).toContain('Bash')
    expect(screen.getByText('请求的权限:')).toHaveClass('plan-approval__perms-label')
    expect(screen.getByText('Bash')).toHaveClass('plan-approval__perm-tool')
    expect(screen.getByText('Edit')).toHaveClass('plan-approval__perm-tool')
    expect(screen.getByRole('button', { name: 'notch.showAllSessions' })).toBeInTheDocument()

    fireEvent.click(document.querySelector('.plan-approval__content')!)
    expect(tauriMocks.jumpToTerminal).toHaveBeenCalledWith('s1')

    const accept = screen.getByRole('button', { name: 'Accept Edits' })
    expect(accept.closest('.overlay-card__body')).toBeNull()
    fireEvent.mouseDown(accept)
    fireEvent.click(accept, { detail: 1 })

    expect(tauriMocks.respondPlan).toHaveBeenCalledExactlyOnceWith('s1', 'acceptEdits', undefined, undefined)
    expect(tauriMocks.jumpToTerminal).toHaveBeenCalledTimes(1)
    await waitFor(() => expect(useSessionStore.getState().activeOverlay).toBeNull())
    expect(useSessionStore.getState().sessions.s1.planContent).toBeUndefined()
    expect(useSessionStore.getState().sessions.s1.phase).toBe('processing')
  })

  it('routes plan overlay manual review and auto approval actions', async () => {
    mountIsland({
      id: 'plan-s1-manual',
      sessionId: 's1',
      type: 'plan',
      data: { planTitle: 'Implementation plan', planContent: '1. Fix jump' },
      createdAt: Date.now(),
    }, {
      planTitle: 'Implementation plan',
      planContent: '1. Fix jump',
    })

    fireEvent.click(screen.getByText('Manual Review'))
    expect(tauriMocks.respondPlan).toHaveBeenCalledWith('s1', 'manual', undefined, undefined)
    await waitFor(() => expect(useSessionStore.getState().activeOverlay).toBeNull())

    cleanup()
    mountIsland({
      id: 'plan-s1-auto',
      sessionId: 's1',
      type: 'plan',
      data: { planTitle: 'Implementation plan', planContent: '1. Fix jump' },
      createdAt: Date.now(),
    }, {
      planTitle: 'Implementation plan',
      planContent: '1. Fix jump',
    })

    fireEvent.click(screen.getByText('Auto'))
    expect(tauriMocks.respondPlan).toHaveBeenCalledWith('s1', 'bypassPermissions', undefined, undefined)
    await waitFor(() => expect(useSessionStore.getState().activeOverlay).toBeNull())
  })

  it('keeps composing Enter from sending plan feedback in the alert', async () => {
    const plan = { planRequestId: 'plan-ime', planTitle: 'Implementation plan', planContent: '1. Fix jump' }
    mountIsland({
      id: 'plan-s1-ime',
      sessionId: 's1',
      type: 'plan',
      data: plan,
      createdAt: Date.now(),
    }, { ...plan, phase: 'waiting_approval' })

    const input = screen.getByPlaceholderText('Tell Claude what to change...')
    fireEvent.change(input, { target: { value: '调整顺序' } })
    fireEvent.keyDown(input, { key: 'Enter', isComposing: true })
    fireEvent.keyDown(input, { key: 'Enter', keyCode: 229 })
    expect(tauriMocks.respondPlan).not.toHaveBeenCalled()
    expect(input).toHaveValue('调整顺序')

    fireEvent.keyDown(input, { key: 'Enter' })
    expect(tauriMocks.respondPlan).toHaveBeenCalledExactlyOnceWith('s1', 'feedback', '调整顺序', 'plan-ime')
    await waitFor(() => expect(useSessionStore.getState().activeOverlay).toBeNull())
  })

  it('keeps failed plan feedback visible and retries it for the displayed plan', async () => {
    tauriMocks.respondPlan.mockRejectedValueOnce(new Error('Plan Hook disconnected'))
    const plan = { planRequestId: 'plan-feedback', planTitle: 'Implementation plan', planContent: '1. Fix jump' }
    mountIsland({
      id: 'plan-s1-feedback',
      sessionId: 's1',
      type: 'plan',
      data: plan,
      createdAt: Date.now(),
    }, { ...plan, phase: 'waiting_approval' })

    const input = screen.getByPlaceholderText('Tell Claude what to change...')
    fireEvent.change(input, {
      target: { value: 'Revise the migration order' },
    })
    fireEvent.click(screen.getByText('Send Feedback'))

    expect(await screen.findByRole('alert')).toHaveTextContent('Plan Hook disconnected')
    expect(input).toHaveValue('Revise the migration order')
    fireEvent.click(screen.getByText('Send Feedback'))
    expect(tauriMocks.respondPlan).toHaveBeenNthCalledWith(
      2,
      's1',
      'feedback',
      'Revise the migration order',
      'plan-feedback',
    )
    await waitFor(() => expect(useSessionStore.getState().activeOverlay).toBeNull())
  })

  it('keeps a replacement plan with identical text awaiting a decision', async () => {
    const sending = deferred()
    tauriMocks.respondPlan.mockReturnValueOnce(sending.promise)
    const first = { planRequestId: 'first-plan', planTitle: 'Implementation plan', planContent: 'Review changes' }
    mountIsland({
      id: 'plan-first',
      sessionId: 's1',
      type: 'plan',
      data: first,
      createdAt: Date.now(),
    }, { ...first, phase: 'waiting_approval' })

    const option = screen.getByRole('button', { name: 'Accept Edits' })
    fireEvent.click(option)
    fireEvent.click(option)
    expect(tauriMocks.respondPlan).toHaveBeenCalledExactlyOnceWith('s1', 'acceptEdits', undefined, 'first-plan')

    const replacement = { ...first, planRequestId: 'replacement-plan' }
    const stale = useSessionStore.getState().sessions.s1
    act(() => {
      const state = useSessionStore.getState()
      state.replaceAllSessions([{ ...state.sessions.s1, ...replacement }])
    })
    await act(async () => sending.resolve())
    act(() => useSessionStore.getState().replaceAllSessions([stale]))

    expect(useSessionStore.getState().sessions.s1.planRequestId).toBe('replacement-plan')
    expect(useSessionStore.getState().activeOverlay?.data).toMatchObject(replacement)
    await waitFor(() => expect(option).not.toBeInTheDocument())
    fireEvent.click(await screen.findByRole('button', { name: 'Manual Review' }))
    expect(tauriMocks.respondPlan).toHaveBeenNthCalledWith(2, 's1', 'manual', undefined, 'replacement-plan')
    await waitFor(() => expect(useSessionStore.getState().activeOverlay).toBeNull())
  })

  it('focuses plan feedback inputs through the island hitbox capture path', () => {
    mountIsland({
      id: 'plan-s1-input-focus',
      sessionId: 's1',
      type: 'plan',
      data: { planTitle: 'Implementation plan', planContent: '1. Fix input focus' },
      createdAt: Date.now(),
    }, {
      planTitle: 'Implementation plan',
      planContent: '1. Fix input focus',
    })

    const input = screen.getByPlaceholderText('Tell Claude what to change...')
    tauriMocks.setNotchFocusable.mockClear()

    fireEvent.pointerDown(input, { button: 0 })

    expect(tauriMocks.setNotchFocusable).toHaveBeenCalledWith(true)
    expect(tauriMocks.jumpToTerminal).not.toHaveBeenCalled()
  })

  it('routes response overlay jump and reply actions to terminal APIs', async () => {
    mountIsland({
      id: 'response-s1',
      sessionId: 's1',
      type: 'response',
      data: {
        responseText: [
          'Ready for the next step',
          '',
          '| 级别 | 问题 | 修复 |',
          '| --- | --- | --- |',
          '| Critical | `set_current` 非原子 | 事务 + 行数校验 |',
          '| Medium | `count_table` 格式化 SQL | 白名单校验 |',
        ].join('\n'),
        userMessage: 'Continue?',
      },
      createdAt: Date.now(),
    })

    expect(document.querySelector('.overlay-feedback__message--user')?.textContent).toContain('Continue?')
    expect(document.querySelector('.overlay-feedback__message--assistant')?.textContent).toContain('Ready for the next step')
    expect(document.querySelector('.overlay-feedback__markdown table')).toBeInTheDocument()
    expect(screen.getByText('级别')).toBeInTheDocument()
    expect(screen.getByText('让 Agent 更好用')).toBeInTheDocument()

    tauriMocks.jumpToTerminal.mockClear()
    fireEvent.mouseDown(document.querySelector('.overlay-feedback__session')!)

    expect(tauriMocks.jumpToTerminal).toHaveBeenCalledWith('s1')
    expect(useSessionStore.getState().activeOverlay).toBeNull()

    cleanup()
    mountIsland({
      id: 'response-s1-reply',
      sessionId: 's1',
      type: 'response',
      data: {
        responseText: 'Another answer',
        userMessage: 'Continue again?',
      },
      createdAt: Date.now(),
    })

    const replyInput = screen.getByPlaceholderText('Send a message...')
    tauriMocks.setNotchFocusable.mockClear()
    tauriMocks.jumpToTerminal.mockClear()
    expect(fireEvent.mouseDown(replyInput)).toBe(true)
    expect(tauriMocks.setNotchFocusable).toHaveBeenCalledWith(true)
    expect(tauriMocks.jumpToTerminal).not.toHaveBeenCalled()

    fireEvent.change(replyInput, {
      target: { value: 'thanks, keep going' },
    })
    fireEvent.mouseDown(screen.getByRole('button', { name: 'Send' }))

    await waitFor(() => expect(tauriMocks.sendMessage).toHaveBeenCalledWith('s1', 'thanks, keep going'))
  })

  it('does not send response replies while an IME composition is active', async () => {
    mountIsland({
      id: 'response-s1-ime',
      sessionId: 's1',
      type: 'response',
      data: {
        responseText: 'Another answer',
        userMessage: 'Continue again?',
      },
      createdAt: Date.now(),
    })

    const replyInput = screen.getByPlaceholderText('Send a message...')
    fireEvent.change(replyInput, { target: { value: 'ni' } })
    fireEvent.compositionStart(replyInput)
    fireEvent.keyDown(replyInput, { key: 'Enter' })

    expect(tauriMocks.sendMessage).not.toHaveBeenCalled()

    fireEvent.compositionEnd(replyInput, { data: '你' })
    fireEvent.change(replyInput, { target: { value: '你' } })
    fireEvent.keyDown(replyInput, { key: 'Enter', keyCode: 229 })
    expect(tauriMocks.sendMessage).not.toHaveBeenCalled()

    fireEvent.keyDown(replyInput, { key: 'Enter' })

    await waitFor(() => expect(tauriMocks.sendMessage).toHaveBeenCalledWith('s1', '你'))
  })

  it('keeps response feedback open after sending a reply until hover leaves', async () => {
    mockIslandTimeouts()
    try {
      mountIsland({
        id: 'response-s1-reply-stays-open',
        sessionId: 's1',
        type: 'response',
        data: {
          responseText: 'Still working on it',
          userMessage: 'Confirm?',
        },
        createdAt: Date.now(),
      })

      const hitbox = screen.getByRole('region', { name: 'AgentBro' }).parentElement!
      const overlay = document.querySelector('.overlay-feedback')!
      fireEvent.pointerEnter(hitbox)
      fireEvent.mouseEnter(overlay)

      const replyInput = screen.getByPlaceholderText('Send a message...')
      fireEvent.change(replyInput, { target: { value: 'confirmed, continue' } })

      await act(async () => {
        fireEvent.mouseDown(screen.getByRole('button', { name: 'Send' }))
        await Promise.resolve()
      })

      expect(tauriMocks.sendMessage).toHaveBeenCalledWith('s1', 'confirmed, continue')

      act(() => {
        vi.advanceTimersByTime(500)
      })

      expect(useSessionStore.getState().activeOverlay?.id).toBe('response-s1-reply-stays-open')
      expect(screen.getByRole('region', { name: 'AgentBro' })).toHaveAttribute('data-island-state', 'feedback')

      act(() => {
        vi.advanceTimersByTime(2_500)
      })

      expect(useSessionStore.getState().activeOverlay?.id).toBe('response-s1-reply-stays-open')

      fireEvent.mouseLeave(overlay)

      expect(useSessionStore.getState().activeOverlay).toBeNull()
      expect(useSessionStore.getState().panelState).toBe('collapsed')
    } finally {
      vi.useRealTimers()
    }
  })

  it('does not dismiss feedback overlays on mouse leave while the reply input has draft text', () => {
    mockIslandTimeouts()
    try {
      mountIsland({
        id: 'response-s1-draft',
        sessionId: 's1',
        type: 'response',
        data: {
          responseText: 'Draft should hold this open',
          userMessage: 'Continue?',
        },
        createdAt: Date.now(),
      })

      const hitbox = screen.getByRole('region', { name: 'AgentBro' }).parentElement!
      const overlay = document.querySelector('.overlay-feedback')!
      const replyInput = screen.getByPlaceholderText('Send a message...')

      fireEvent.pointerEnter(hitbox)
      fireEvent.mouseEnter(overlay)
      fireEvent.change(replyInput, { target: { value: 'not ready yet' } })
      expect(replyInput).toHaveAttribute('data-has-draft', 'true')

      act(() => {
        vi.advanceTimersByTime(3_000)
      })
      fireEvent.mouseLeave(overlay)
      fireEvent.pointerLeave(hitbox)

      expect(useSessionStore.getState().activeOverlay?.id).toBe('response-s1-draft')
      expect(useSessionStore.getState().panelState).toBe('hover')

      fireEvent.change(replyInput, { target: { value: '' } })
      expect(replyInput).toHaveAttribute('data-has-draft', 'false')
      fireEvent.mouseLeave(overlay)

      expect(useSessionStore.getState().activeOverlay).toBeNull()
      expect(useSessionStore.getState().panelState).toBe('collapsed')
    } finally {
      vi.useRealTimers()
    }
  })

  it('renders a dedicated compacting overlay while context compaction is running', () => {
    mountIsland({
      id: 'compacting-s1',
      sessionId: 's1',
      type: 'compacting',
      data: {},
      createdAt: Date.now(),
    }, {
      phase: 'compacting',
      lastUserMessage: 'Please compact the context',
    })

    expect(screen.getByText('Compacting context...')).toBeInTheDocument()
    expect(screen.getByText('Please compact the context')).toBeInTheDocument()
    expect(document.querySelector('.overlay-compacting')).toBeInTheDocument()

    fireEvent.mouseDown(document.querySelector('.overlay-compacting__body')!)

    expect(tauriMocks.jumpToTerminal).toHaveBeenCalledWith('s1')
    expect(useSessionStore.getState().activeOverlay).toBeNull()
  })

  it('keeps the panel open while typing a session search and allows it to collapse after leaving search', async () => {
    mockIslandTimeouts()
    try {
      useConfigStore.setState({ autoCollapse: true, collapseDelay: 300 })
      mountIsland()
      const other = session({ id: 's2', project: 'Other project' })
      act(() => useSessionStore.getState().replaceAllSessions([session(), other]))
      const hitbox = screen.getByRole('region', { name: 'AgentBro' }).parentElement!
      const input = screen.getByRole('searchbox')
      await act(async () => { vi.advanceTimersByTime(1500) })
      fireEvent.pointerLeave(hitbox)
      input.focus()
      fireEvent.change(input, { target: { value: 'other' } })
      await act(async () => { vi.advanceTimersByTime(500) })
      expect(useSessionStore.getState().panelState).toBe('hover')
      fireEvent.keyDown(input, { key: 'Escape' })
      fireEvent.keyDown(input, { key: 'Escape' })
      expect(input).not.toHaveFocus()
      fireEvent.pointerLeave(hitbox)
      await act(async () => { vi.advanceTimersByTime(500) })
      expect(useSessionStore.getState().panelState).toBe('collapsed')
    } finally {
      cleanup()
      vi.useRealTimers()
    }
  })

  it('auto-collapses after the cursor leaves the detail view', async () => {
    useConfigStore.setState({ autoCollapse: true, collapseDelay: 1 })
    mountIsland()

    fireEvent.click(screen.getByText('agentbro · Port dynamic island'))
    await waitFor(() => expect(useSessionStore.getState().panelState).toBe('expanded'))

    const now = Date.now()
    const nowSpy = vi.spyOn(Date, 'now').mockReturnValue(now + 2_000)
    try {
      fireEvent.pointerLeave(screen.getByRole('region', { name: 'AgentBro' }).parentElement!)

      await waitFor(() => expect(useSessionStore.getState().panelState).toBe('collapsed'))
      expect(tauriMocks.setNotchFocusable).toHaveBeenCalledWith(false)
    } finally {
      nowSpy.mockRestore()
    }
  })

  it('keeps a question opened by the global shortcut visible until keyboard focus leaves', async () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    const hasFocus = vi.spyOn(document, 'hasFocus').mockReturnValue(true)
    try {
      tauriMocks.isTauri.mockReturnValue(true)
      useConfigStore.setState({ autoCollapse: true, collapseDelay: 1 })
      const question = { question: 'Choose a target', options: ['Production'] }
      mountIsland({
        id: 'keyboard-reveal', sessionId: 's1', type: 'question', data: question, createdAt: Date.now(),
      }, { phase: 'waiting_input', pendingQuestion: question })

      await waitFor(() => expect(tauriMocks.listen).toHaveBeenCalledWith('tray-open-agentbro', expect.any(Function)))
      const onOpen = tauriMocks.listen.mock.calls.find(([event]) => event === 'tray-open-agentbro')![1]
      act(() => onOpen({ event: 'tray-open-agentbro', id: 1, payload: 'question-shortcut' }))
      vi.setSystemTime(Date.now() + 1500)

      await waitFor(() => {
        expect(hasFocus).toHaveBeenCalled()
        expect(useSessionStore.getState().panelState).toBe('hover')
        expect(screen.getByRole('button', { name: 'Production' })).toBeVisible()
      })

      hasFocus.mockReturnValue(false)
      await waitFor(() => expect(useSessionStore.getState().panelState).toBe('collapsed'))
    } finally {
      hasFocus.mockRestore()
      vi.useRealTimers()
    }
  })

  it('dismisses feedback overlays when the feedback body jumps to the terminal', () => {
    mountIsland({
      id: 'completion-s1',
      sessionId: 's1',
      type: 'completion',
      data: { summary: 'Dismiss me from outside' },
      createdAt: Date.now(),
    })

    fireEvent.mouseDown(document.querySelector('.overlay-feedback__detail')!)

    expect(tauriMocks.jumpToTerminal).toHaveBeenCalledWith('s1')
    expect(useSessionStore.getState().activeOverlay).toBeNull()
    expect(useSessionStore.getState().overlayQueue.map((overlay) => overlay.id)).not.toContain('completion-s1')
  })

  it('keeps the feedback countdown running while hovered', () => {
    mockIslandTimeouts()
    try {
      mountIsland({
        id: 'completion-s1',
        sessionId: 's1',
        type: 'completion',
        data: { summary: 'Auto dismiss me' },
        createdAt: Date.now(),
      })

      const hitbox = screen.getByRole('region', { name: 'AgentBro' }).parentElement!
      fireEvent.pointerEnter(hitbox)
      act(() => {
        vi.advanceTimersByTime(2_000)
      })

      expect(useSessionStore.getState().activeOverlay?.id).toBe('completion-s1')

      fireEvent.mouseLeave(document.querySelector('.overlay-feedback')!)
      act(() => {
        vi.advanceTimersByTime(999)
      })

      expect(useSessionStore.getState().activeOverlay?.id).toBe('completion-s1')

      act(() => {
        vi.advanceTimersByTime(1)
      })

      expect(useSessionStore.getState().activeOverlay).toBeNull()
      expect(useSessionStore.getState().panelState).toBe('collapsed')
    } finally {
      vi.useRealTimers()
    }
  })

  it('defers collapsed feedback presentation dismissal until the cursor leaves', () => {
    mockIslandTimeouts()
    try {
      const activeOverlay: OverlayItem = {
        id: 'completion-s1-collapsed',
        sessionId: 's1',
        type: 'completion',
        data: { summary: 'Stay open while hovered' },
        createdAt: Date.now(),
      }
      const currentSession = session()
      useSessionStore.setState({
        sessions: { [currentSession.id]: currentSession },
        sessionList: [currentSession],
        activeSessionId: currentSession.id,
        panelState: 'collapsed',
        activeOverlay,
        overlayQueue: [activeOverlay],
        rateLimits: undefined,
        hookNotification: null,
        wakeSilencedUntil: 0,
        focusedTerminal: null,
      })

      render(<NotchPanel />)

      fireEvent.mouseEnter(document.querySelector('.overlay-feedback')!)
      act(() => {
        vi.advanceTimersByTime(3_000)
      })

      expect(useSessionStore.getState().activeOverlay?.id).toBe('completion-s1-collapsed')

      fireEvent.mouseLeave(document.querySelector('.overlay-feedback')!)

      expect(useSessionStore.getState().activeOverlay).toBeNull()
    } finally {
      vi.useRealTimers()
    }
  })

  it('focuses the notch when the cursor enters an already visible notification', async () => {
    const activeOverlay: OverlayItem = {
      id: 'completion-s1-collapsed',
      sessionId: 's1',
      type: 'completion',
      data: { summary: 'Do not steal focus' },
      createdAt: Date.now(),
    }
    const currentSession = session()
    useSessionStore.setState({
      sessions: { [currentSession.id]: currentSession },
      sessionList: [currentSession],
      activeSessionId: currentSession.id,
      panelState: 'collapsed',
      activeOverlay,
      overlayQueue: [activeOverlay],
      rateLimits: undefined,
      hookNotification: null,
      wakeSilencedUntil: 0,
      focusedTerminal: null,
    })

    render(<NotchPanel />)
    tauriMocks.setNotchFocusable.mockClear()

    fireEvent.pointerEnter(screen.getByRole('region', { name: 'AgentBro' }).parentElement!)

    expect(tauriMocks.setNotchFocusable).toHaveBeenCalledWith(true)
    await waitFor(() => expect(useSessionStore.getState().panelState).toBe('hover'))
  })

  it('lets native notification hover probing focus visible feedback controls', async () => {
    tauriMocks.isTauri.mockReturnValue(true)
    tauriMocks.isCursorOverNotch.mockResolvedValue(true)
    const activeOverlay: OverlayItem = {
      id: 'completion-s1-native',
      sessionId: 's1',
      type: 'completion',
      data: { summary: 'Native probe should focus feedback controls' },
      createdAt: Date.now(),
    }
    const currentSession = session()
    useSessionStore.setState({
      sessions: { [currentSession.id]: currentSession },
      sessionList: [currentSession],
      activeSessionId: currentSession.id,
      panelState: 'collapsed',
      activeOverlay,
      overlayQueue: [activeOverlay],
      rateLimits: undefined,
      hookNotification: null,
      wakeSilencedUntil: 0,
      focusedTerminal: null,
    })

    render(<NotchPanel />)
    tauriMocks.setNotchFocusable.mockClear()

    await waitFor(() => {
      expect(tauriMocks.isCursorOverNotch).toHaveBeenCalled()
    })

    expect(tauriMocks.setNotchFocusable).toHaveBeenCalledWith(true)
    expect(useSessionStore.getState().panelState).toBe('collapsed')
  })

  it('filters the session list to focused terminal sessions when follow focus is enabled', async () => {
    useConfigStore.setState({ followFocus: true, islandAnimationScale: 0.1 })
    const focusedResult = deferred<boolean>()
    tauriMocks.isTerminalFocused.mockImplementation((sessionId?: string) =>
      sessionId === 's2' ? focusedResult.promise : Promise.resolve(false),
    )
    const focused = session({ id: 's2', sessionTitle: 'Focused terminal', project: 'focused', pid: 2222, terminal: 'iTerm' })
    const background = session({ id: 's1', sessionTitle: 'Background terminal', project: 'background', pid: 1111, terminal: 'Terminal' })
    useSessionStore.setState({
      sessions: { s1: background, s2: focused },
      sessionList: [background, focused],
      activeSessionId: 's2',
      panelState: 'hover',
      activeOverlay: null,
      overlayQueue: [],
      rateLimits: undefined,
      hookNotification: null,
      wakeSilencedUntil: 0,
      focusedTerminal: null,
    })

    render(<NotchPanel />)

    expect(await screen.findByRole('button', { name: /background · Background terminal/ })).toBeInTheDocument()
    await act(async () => { focusedResult.resolve(true) })
    await waitFor(() => expect(screen.queryByRole('button', { name: /background · Background terminal/ })).not.toBeInTheDocument())
    const departingTitle = screen.queryByText('background · Background terminal')
    if (departingTitle) {
      expect(departingTitle.closest('[inert]')).toBeInTheDocument()
    }
    expect(screen.getByRole('button', { name: /focused · Focused terminal/ })).toBeInTheDocument()
  })
})
