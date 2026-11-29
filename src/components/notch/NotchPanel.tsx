import { listen as listenTauriEvent } from '@tauri-apps/api/event'
/* AgentBro — Notch Panel (Layered Dynamic Island) */
import { useCallback, useEffect, useLayoutEffect, useRef, useState, useMemo, type ComponentProps, type CSSProperties, type PointerEvent } from 'react'
import { AnimatePresence, motion, useIsPresent } from 'framer-motion'
import { answerDisplayedPermission, answerDisplayedPlan, answerDisplayedQuestion, useSessionStore, selectActiveSession, selectSessionList, selectPanelState, selectRateLimits, selectUsageSnapshots, selectActiveOverlay, type PlanIdentity, type QuestionIdentity } from '../../stores/sessionStore'
import { useConfigStore } from '../../stores/configStore'
import { useUpdateStore } from '../../stores/updateStore'
import { sendMessage, jumpToTerminal, resizeNotch, setNotchOpacity, getChatHistoryTail, performHaptic, setNotchFocusable, setNotchIgnoreCursorEvents, openSettingsWindow, startNotchDrag, endNotchDrag, isCursorOverNotch, isTerminalFocused, isTauri } from '../../services/tauriApi'
import { mapParsedMessages } from '../../hooks/useTauri'
import { computePriority } from '../../types/priority'
import type { OverlayItem, PanelState, PermissionRequest, SubagentInfo } from '../../types/agent'
import { deriveIslandInteraction, getFollowFocusVisibleSessions, isBlockingOverlay, isNonBlockingOverlay, sessionHasVisibleActivity, sessionNeedsAttention } from '../../utils/islandInteraction'
import { getCollapsedIslandHeight } from '../../utils/islandLayout'
import { getBlockingOverlayPanelHeight, getNotificationPanelHeight, getReadableNotificationHeight, isCompactPermissionPrompt, type NotificationContentMetrics } from '../../utils/notificationLayout'
import { getSessionListSubagents } from '../../utils/subagents'
import { isComposingKey, shortcutMatchesEvent } from '../../utils/keyboardShortcuts'
import { isWindowsPlatform, primaryModifierPressed } from '../../utils/platform'
import { energyIntervalMs, getAppEnergyMode, shouldSilenceAfterWake } from '../../utils/energyPolicy'
import { CollapsedBar } from './CollapsedBar'
import { UpdateBanner } from './UpdateBanner'
import { HoverList } from './HoverList'
import { ChatView } from './ChatView'
import { PermissionCard } from '../overlay/PermissionCard'
import { PlanApprovalCard } from '../overlay/PlanApprovalCard'
import { QuestionCard } from '../overlay/QuestionCard'
import { OverlayResponseCard } from '../overlay/OverlayResponseCard'
import { OverlayCompletionCard } from '../overlay/OverlayCompletionCard'
import { OverlayCompactingCard } from '../overlay/OverlayCompactingCard'
import { Confetti } from './Confetti'
import { PixelCursor } from './PixelCursor'
import './NotchPanel.css'

const openMorphTransition = {
  type: 'tween' as const,
  duration: 0.5,
  ease: [0.16, 1, 0.3, 1] as const,
}

const closeMorphTransition = {
  type: 'tween' as const,
  duration: 0.5,
  ease: [0.2, 0, 0, 1] as const,
}

const WAKE_GAP_THRESHOLD_MS = 45_000
const MIN_WAKE_SILENCE_MS = 8_000
const MAX_WAKE_SILENCE_MS = 60_000

const contentTransition = {
  duration: 0.2,
  ease: 'easeOut' as const,
}

const NOTCH_SHELL_SIDE_EXTENSION = 14
const NOTCH_HIT_SLOP_X_COLLAPSED = 48
const NOTCH_HIT_SLOP_Y_COLLAPSED = 24
const NOTCH_HIT_SLOP_X_EXPANDED = 14
const NOTCH_HIT_SLOP_Y_EXPANDED = 12
const DRAG_START_THRESHOLD_PX = 4
const OPEN_NATIVE_PREPARE_FALLBACK_MS = 120
const CLOSE_NATIVE_RESIZE_DELAY_MS = 520
const NATIVE_CURSOR_PASSTHROUGH_DELAY_MS = 120
const HOVER_PANEL_MIN_HEIGHT = 180
const EXPANDED_PREVIEW_SESSION_COUNT = 4
const EXPANDED_PREVIEW_ROW_HEIGHT = 58
const EXPANDED_PREVIEW_VERTICAL_PADDING = 48
const PET_SURFACE_WIDTH = 820
const PET_SURFACE_HEIGHT = 360

interface NotchDragGesture {
  pointerId: number
  captureTarget: HTMLDivElement
  started: Promise<number | null>
}

function nativeHostResizeKey(width: number, height: number, horizontalOffset: number, displayId: string | undefined, displayRevision: number): string {
  return `${width.toFixed(2)}:${height.toFixed(2)}:${horizontalOffset.toFixed(2)}:${displayId ?? ''}:${displayRevision}`
}

function scaleTransitionDuration<T extends { duration?: number }>(transition: T, scale: number): T {
  return typeof transition.duration === 'number'
    ? { ...transition, duration: transition.duration * scale }
    : transition
}

function isDragIgnoredTarget(target: EventTarget | null): boolean {
  return target instanceof Element && Boolean(
    target.closest('button, a, input, select, textarea, [role="button"], [data-no-drag]'),
  )
}

function getInputFocusTarget(target: EventTarget | null): HTMLElement | null {
  if (!(target instanceof Element)) return null
  const focusTarget = target.closest('input, textarea, select, [contenteditable="true"]')
  if (!(focusTarget instanceof HTMLElement)) return null
  if (
    (focusTarget instanceof HTMLInputElement
      || focusTarget instanceof HTMLTextAreaElement
      || focusTarget instanceof HTMLSelectElement)
    && focusTarget.disabled
  ) {
    return null
  }
  return focusTarget
}

function getOverlayNotificationContent(overlay: OverlayItem | null | undefined, session?: { lastUserMessage?: string }): NotificationContentMetrics | undefined {
  if (!overlay) return undefined
  if (overlay.type === 'response') {
    const data = overlay.data as { responseText?: string; userMessage?: string }
    return { text: data.responseText, userMessage: data.userMessage || session?.lastUserMessage }
  }
  if (overlay.type === 'completion') {
    const data = overlay.data as { summary?: string }
    return { text: data.summary, userMessage: session?.lastUserMessage }
  }
  return undefined
}

function buildNotchShellClipPath(width: number, height: number, state: string, sideExtension: number): string {
  const micro = state === 'micro'
  const compact = state === 'compact'
  const shoulderDepth = micro ? 5 : compact ? 6 : 14
  const baseRadius = micro ? 14 : compact ? 14 : 22
  const left = sideExtension
  const right = width - sideExtension
  const bottomRadius = Math.min(baseRadius, (right - left) / 4, height / 2)
  const k = 0.62
  const r = (n: number) => Math.round(n * 10) / 10

  return `path('M0,0 L${r(width)},0 C${r(width - sideExtension * 0.65)},0 ${r(right)},${r(shoulderDepth * 0.35)} ${r(right)},${shoulderDepth} L${r(right)},${r(height - bottomRadius)} C${r(right)},${r(height - bottomRadius * (1 - k))} ${r(right - bottomRadius * (1 - k))},${height} ${r(right - bottomRadius)},${height} L${r(left + bottomRadius)},${height} C${r(left + bottomRadius * (1 - k))},${height} ${left},${r(height - bottomRadius * (1 - k))} ${left},${r(height - bottomRadius)} L${left},${shoulderDepth} C${left},${r(shoulderDepth * 0.35)} ${r(sideExtension * 0.65)},0 0,0 Z')`
}

function OverlayRenderer({ overlay, onDismiss, onShowSessions, sessionCount, onDraftStateChange }: { overlay: OverlayItem; onDismiss: () => void; onShowSessions?: () => void; sessionCount?: number; onDraftStateChange?: (hasDraft: boolean) => void }) {
  const session = useSessionStore((s) => s.sessions[overlay.sessionId])
  if (!session) return null

  switch (overlay.type) {
    case 'permission': {
      const permission = overlay.data as PermissionRequest
      return (
        <PermissionCard
          overlay={overlay}
          session={session}
          onAllow={() => { void answerDisplayedPermission(session.id, permission, true) }}
          onAllowAlways={() => { void answerDisplayedPermission(session.id, permission, true, true) }}
          onAutoApprove={() => { void answerDisplayedPermission(session.id, permission, 'auto') }}
          onShowSessions={onShowSessions}
          onDeny={async (message?: string) => {
            if (await answerDisplayedPermission(session.id, permission, false) && message) {
              void sendMessage(session.id, message).catch((error) => console.warn('[notch] deny feedback:', error))
            }
          }}
          onDismiss={onDismiss}
          onDraftStateChange={onDraftStateChange}
          sessionCount={sessionCount}
        />
      )
    }
    case 'plan':
      return (
        <PlanApprovalCard
          overlay={overlay}
          session={session}
          onJumpToTerminal={() => jumpToTerminal(session.id).catch((error) => console.warn('[notch] jumpToTerminal:', error))}
          onShowSessions={onShowSessions}
          onDismiss={onDismiss}
          onDraftStateChange={onDraftStateChange}
          sessionCount={sessionCount}
        />
      )
    case 'question':
      return (
        <QuestionCard
          overlay={overlay}
          session={session}
          onShowSessions={onShowSessions}
          onDismiss={onDismiss}
          onDraftStateChange={onDraftStateChange}
          sessionCount={sessionCount}
        />
      )
    case 'response':
      return (
        <OverlayResponseCard
          overlay={overlay}
          session={session}
          onJumpToTerminal={() => jumpToTerminal(session.id)}
          onShowSessions={onShowSessions}
          onDismiss={onDismiss}
          onDraftStateChange={onDraftStateChange}
          sessionCount={sessionCount}
        />
      )
    case 'completion':
      return (
        <OverlayCompletionCard
          overlay={overlay}
          session={session}
          onJumpToTerminal={() => jumpToTerminal(session.id)}
          onShowSessions={onShowSessions}
          onDismiss={onDismiss}
          onDraftStateChange={onDraftStateChange}
          sessionCount={sessionCount}
        />
      )
    case 'compacting':
      return (
        <OverlayCompactingCard
          overlay={overlay}
          session={session}
          onJumpToTerminal={() => jumpToTerminal(session.id)}
          onShowSessions={onShowSessions}
          onDismiss={onDismiss}
          sessionCount={sessionCount}
        />
      )
    default:
      return null
  }
}

type IslandLayoutPreview = {
  mode: 'micro' | 'compact' | 'expanded' | 'completion'
  collapsedWidthScale?: number
  microPillWidth?: number
  compactPillWidth?: number
  panelMaxWidth?: number
  notchHeightMode?: 'matchNotch' | 'matchMenuBar' | 'custom'
  customNotchHeight?: number
  contentFontSize?: string
  completionCardHeight?: number
  maxPanelHeight?: number
  detailPanelMaxHeight?: number
}

function IslandLayer(props: ComponentProps<typeof motion.div>) {
  const isPresent = useIsPresent()
  return <motion.div {...props} inert={!isPresent} aria-hidden={!isPresent || undefined} />
}

function LayoutPreviewBody({ mode, contentFontSize }: Pick<IslandLayoutPreview, 'mode' | 'contentFontSize'>) {
  const fontSize = useConfigStore((s) => contentFontSize ?? s.contentFontSize)

  if (mode === 'completion') {
    return (
      <div className="layout-preview layout-preview--completion" style={{ '--preview-content-font-size': fontSize } as CSSProperties}>
        <div className="layout-preview__eyebrow">Task Complete</div>
        <div className="layout-preview__title">Codex finished running tests</div>
        <div className="layout-preview__meta">agentBro · npm run test:run · now</div>
      </div>
    )
  }

  if (mode === 'expanded') {
    return (
      <div className="layout-preview layout-preview--expanded" style={{ '--preview-content-font-size': fontSize } as CSSProperties}>
        {Array.from({ length: EXPANDED_PREVIEW_SESSION_COUNT }).map((_, index) => (
          <div className="layout-preview__row" key={index}>
            <span className="layout-preview__dot" />
            <div className="layout-preview__copy">
              <strong>Preview session {index + 1}</strong>
              <span>Adjusting island dimensions updates this panel.</span>
            </div>
            <code>{index + 2}m</code>
          </div>
        ))}
      </div>
    )
  }

  return null
}

export function NotchPanel() {
  const panelState = useSessionStore(selectPanelState)
  const setPanelState = useSessionStore((s) => s.setPanelState)
  const sessions = useSessionStore(selectSessionList)
  const rateLimits = useSessionStore(selectRateLimits)
  const usageSnapshots = useSessionStore(selectUsageSnapshots)
  const activeOverlay = useSessionStore(selectActiveOverlay)
  const activeSession = useSessionStore(selectActiveSession)
  const dismissOverlay = useSessionStore((s) => s.dismissOverlay)
  const updateAvailableVersion = useUpdateStore((s) => s.availableVersion)
  const updateDismissedVersion = useUpdateStore((s) => s.dismissedVersion)
  const showUpdateBanner = Boolean(updateAvailableVersion) && updateAvailableVersion !== updateDismissedVersion
  const dwellDuration = useConfigStore((s) => s.dwellDuration)
  const notchStyle = useConfigStore((s) => s.notchStyle)
  const autoCollapse = useConfigStore((s) => s.autoCollapse)
  const shortcuts = useConfigStore((s) => s.shortcuts)
  const hoverExpandDelay = useConfigStore((s) => s.hoverExpandDelay)
  const microHoverExpandDelay = useConfigStore((s) => s.microHoverExpandDelay)
  const collapseDelay = useConfigStore((s) => s.collapseDelay)
  const clickToDetail = useConfigStore((s) => s.clickToDetail)
  const islandEnabled = useConfigStore((s) => s.islandEnabled)
  const islandMonitorSubagents = useConfigStore((s) => s.islandMonitorSubagents)
  const autoHideNoSessions = useConfigStore((s) => s.autoHideNoSessions)
  const idleCompactDwellSeconds = useConfigStore((s) => s.idleCompactDwellSeconds)
  const noSessionsHideDelay = useConfigStore((s) => s.noSessionsHideDelay)
  const idleTimeoutMinutes = useConfigStore((s) => s.idleTimeoutMinutes)
  const sessionTimeoutMinutes = useConfigStore((s) => s.sessionTimeoutMinutes)
  const escSilenceDuration = useConfigStore((s) => s.escSilenceDuration)
  const interactionMode = useConfigStore((s) => s.interactionMode)
  const taskCompleteDwellSeconds = useConfigStore((s) => s.taskCompleteDwellSeconds)
  const confettiEnabled = useConfigStore((s) => s.confettiEnabled)
  const pixelCursorEnabled = useConfigStore((s) => s.pixelCursorEnabled)
  const islandSurfaceMode = useConfigStore((s) => s.islandSurfaceMode)
  const islandAnimationScaleValue = useConfigStore((s) => s.islandAnimationScale)
  const islandAnimationScale = Math.max(0.1, islandAnimationScaleValue || 1)
  const followFocus = useConfigStore((s) => s.followFocus)
  const wakeSilencedUntil = useSessionStore((s) => s.wakeSilencedUntil)
  const setWakeSilencedUntil = useSessionStore((s) => s.setWakeSilencedUntil)
  const applyIdleTimeout = useSessionStore((s) => s.applyIdleTimeout)
  const leaveTimerRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined)
  const idleHideTimerRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined)
  const overlayDismissTimerRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined)
  const overlayDismissPendingRef = useRef<string | null>(null)
  const inlineBlockingOverlayIdsRef = useRef(new Set<string>())
  const nativeHoverInsideRef = useRef(false)
  const openedQuestionFromKeyboardRef = useRef(false)
  const hitboxRef = useRef<HTMLDivElement>(null)
  const hoverContentRef = useRef<HTMLDivElement | null>(null)
  const [persistentIdleHidden, setPersistentIdleHidden] = useState(false)
  const displayRevisionRef = useRef(0)
  const [displayRevision, setDisplayRevision] = useState(0)
  const [isDragging, setIsDragging] = useState(false)
  const [layoutPreview, setLayoutPreview] = useState<IslandLayoutPreview | null>(null)
  const [measuredHoverContentHeight, setMeasuredHoverContentHeight] = useState(0)
  const [focusedSessionIds, setFocusedSessionIds] = useState<Set<string> | null>(null)
  const [pendingSubagentOpen, setPendingSubagentOpen] = useState<{ sessionId: string; agentId: string } | null>(null)
  const [navigationFocus, setNavigationFocus] = useState<{ view: 'detail' | 'list'; sessionId: string | null } | null>(null)
  const clearNavigationFocus = useCallback(() => setNavigationFocus(null), [])
  const [preparingOpen, setPreparingOpen] = useState(false)
  const [keepCompactAfterActive, setKeepCompactAfterActive] = useState(false)
  const [inlineBlockingOverlayIds, setInlineBlockingOverlayIds] = useState<Set<string>>(() => new Set())
  const [hasInputDraft, setHasInputDraft] = useState(false)
  const activeDragRef = useRef<NotchDragGesture | null>(null)
  const pendingDragEndRef = useRef<Promise<void> | null>(null)
  const dragStopListenerReadyRef = useRef<Promise<void> | null>(null)
  const dragCandidateRef = useRef<{ pointerId: number; startX: number; startY: number } | null>(null)
  const nativeHoverProbeRef = useRef({ width: 420, height: 52, anchorOffsetX: 0, passesOutside: false })
  const previousBlockingHitboxRef = useRef<typeof nativeHoverProbeRef.current | null>(null)
  const hasInputDraftRef = useRef(false)

  useEffect(() => {
    hasInputDraftRef.current = hasInputDraft
    if (!hasInputDraft || !leaveTimerRef.current) return
    clearTimeout(leaveTimerRef.current)
    leaveTimerRef.current = undefined
  }, [hasInputDraft])

  useEffect(() => {
    if (idleTimeoutMinutes <= 0 && sessionTimeoutMinutes <= 0) return
    applyIdleTimeout()
    const timer = window.setInterval(() => applyIdleTimeout(), 2000)
    return () => window.clearInterval(timer)
  }, [applyIdleTimeout, idleTimeoutMinutes, sessionTimeoutMinutes])

  useEffect(() => {
    let lastSeenAt = Date.now()
    const silenceMs = Math.min(
      MAX_WAKE_SILENCE_MS,
      Math.max(MIN_WAKE_SILENCE_MS, escSilenceDuration * 1000),
    )

    const checkForWake = () => {
      const now = Date.now()
      if (shouldSilenceAfterWake(lastSeenAt, now, WAKE_GAP_THRESHOLD_MS)) {
        setWakeSilencedUntil(now + silenceMs)
      }
      lastSeenAt = now
    }

    const onVisibleOrFocus = () => checkForWake()
    const interval = window.setInterval(checkForWake, 10_000)
    document.addEventListener('visibilitychange', onVisibleOrFocus)
    window.addEventListener('focus', onVisibleOrFocus)

    return () => {
      window.clearInterval(interval)
      document.removeEventListener('visibilitychange', onVisibleOrFocus)
      window.removeEventListener('focus', onVisibleOrFocus)
    }
  }, [escSilenceDuration, setWakeSilencedUntil])

  useEffect(() => {
    if (!followFocus) {
      setFocusedSessionIds(null)
      return
    }
    let cancelled = false
    let inFlight = false
    const refreshFocusedSessions = async () => {
      if (cancelled || inFlight) return
      inFlight = true
      try {
        const entries = await Promise.all(
          sessions.map(async (session) => {
            if (!session.pid || !session.terminal) return [session.id, true] as const
            try {
              return [session.id, await isTerminalFocused(session.id)] as const
            } catch {
              return [session.id, false] as const
            }
          }),
        )
        if (!cancelled) {
          const nextFocused = new Set(entries.filter(([, focused]) => focused).map(([id]) => id))
          setFocusedSessionIds(!isTauri() && nextFocused.size === 0 ? null : nextFocused)
        }
      } finally {
        inFlight = false
      }
    }

    const refreshInterval = energyIntervalMs(getAppEnergyMode(sessions), {
      activeMs: 1000,
      idleVisibleMs: 3000,
      quietMs: 8000,
    })

    refreshFocusedSessions()
    const interval = window.setInterval(refreshFocusedSessions, refreshInterval)
    return () => {
      cancelled = true
      window.clearInterval(interval)
    }
  }, [followFocus, sessions])

  const visibleSessions = useMemo(
    () => getFollowFocusVisibleSessions(sessions, followFocus, focusedSessionIds),
    [focusedSessionIds, followFocus, sessions],
  )
  const displayedSessions = useMemo(() => (
    islandMonitorSubagents
      ? visibleSessions
      : visibleSessions.map((session) => ({ ...session, subagents: [] }))
  ), [islandMonitorSubagents, visibleSessions])
  const focusFilteredEmpty = followFocus && focusedSessionIds !== null && sessions.length > 0 && visibleSessions.length === 0

  const markActiveBlockingOverlayInline = useCallback(() => {
    const overlay = useSessionStore.getState().activeOverlay
    if (!overlay || !isBlockingOverlay(overlay)) return
    inlineBlockingOverlayIdsRef.current.add(overlay.id)
    setInlineBlockingOverlayIds((current) => {
      if (current.has(overlay.id)) return current
      const next = new Set(current)
      next.add(overlay.id)
      return next
    })
  }, [])

  const hasActiveSession = useMemo(
    () => sessions.some((session) => sessionHasVisibleActivity(session) || sessionNeedsAttention(session)),
    [sessions],
  )

  useEffect(() => {
    if (hasActiveSession) {
      setPersistentIdleHidden(false)
      setKeepCompactAfterActive(true)
      return
    }

    if (idleCompactDwellSeconds <= 0) {
      setKeepCompactAfterActive(false)
      return
    }

    const timer = window.setTimeout(() => {
      setKeepCompactAfterActive(false)
    }, idleCompactDwellSeconds * 1000)

    return () => window.clearTimeout(timer)
  }, [hasActiveSession, idleCompactDwellSeconds])

  useEffect(() => {
    if (!isTauri()) return
    let cancelled = false
    let unlisten: (() => void) | undefined

    listenTauriEvent('display-changed', () => {
      if (cancelled) return
      displayRevisionRef.current += 1
      setDisplayRevision(displayRevisionRef.current)
    }).then((fn) => {
      if (cancelled) fn()
      else unlisten = fn
    }).catch(() => {})

    return () => {
      cancelled = true
      unlisten?.()
    }
  }, [])

  // Settings-window layout preview parity with AgentBro controls: temporarily morph the
  // island while size and mode controls are adjusted.
  useEffect(() => {
    if (!isTauri()) return
    let unlistenPreview: (() => void) | undefined
    let unlistenClear: (() => void) | undefined

    listenTauriEvent<IslandLayoutPreview>('island-layout-preview', (event) => {
      setLayoutPreview(event.payload)
      setNotchOpacity(1).catch(() => {})
    }).then((fn) => { unlistenPreview = fn }).catch(() => {})
    listenTauriEvent('island-layout-preview-clear', () => {
      setLayoutPreview(null)
    }).then((fn) => { unlistenClear = fn }).catch(() => {})

    return () => {
      unlistenPreview?.()
      unlistenClear?.()
    }
  }, [])

  useEffect(() => {
    if (!isTauri()) return
    let cancelled = false
    let unlisten: (() => void) | undefined

    listenTauriEvent<'tray' | 'question-shortcut'>('tray-open-agentbro', ({ payload }) => {
      if (cancelled) return
      detailModeRef.current = false
      detailBackGuardUntilRef.current = 0
      openedQuestionFromKeyboardRef.current = payload === 'question-shortcut'
      nativeHoverInsideRef.current = true
      interactionLockUntilRef.current = Date.now() + 700
      if (leaveTimerRef.current) {
        clearTimeout(leaveTimerRef.current)
        leaveTimerRef.current = undefined
      }
      if (expandTimerRef.current) {
        clearTimeout(expandTimerRef.current)
        expandTimerRef.current = undefined
      }
      if (pendingDetailOpenTimerRef.current) {
        clearTimeout(pendingDetailOpenTimerRef.current)
        pendingDetailOpenTimerRef.current = undefined
      }
      setPersistentIdleHidden(false)
      setWakeSilencedUntil(0)
      setNotchOpacity(1).catch(() => {})
      useSessionStore.getState().setActiveSession(null)
      setPanelState('hover')
    }).then((fn) => {
      if (cancelled) fn()
      else unlisten = fn
    }).catch(() => {})

    return () => {
      cancelled = true
      unlisten?.()
    }
  }, [setPanelState, setWakeSilencedUntil])

  useEffect(() => {
    if (panelState === 'collapsed') openedQuestionFromKeyboardRef.current = false
  }, [panelState])

  // Track sessions needing blocking attention.
  const blockingAttentionCount = useMemo(
    () => sessions.filter(sessionNeedsAttention).length,
    [sessions],
  )

  const activePriority = useMemo(
    () => visibleSessions.reduce((max, s) => Math.max(max, computePriority(s)), 0),
    [visibleSessions],
  )

  const interaction = useMemo(() => deriveIslandInteraction({
    sessions,
    panelState,
    activeOverlay,
    interactionMode,
    persistentIdleHidden,
    keepCompactAfterActive,
    wakeSilenced: Date.now() < wakeSilencedUntil,
  }), [sessions, panelState, activeOverlay, interactionMode, persistentIdleHidden, keepCompactAfterActive, wakeSilencedUntil])

  // Auto-expand on new blocking attention, and collapse shortly after it resolves.
  const prevAttentionRef = useRef(0)
  const prevBlockingOverlayIdRef = useRef<string | null>(null)
  const collapseTimerRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined)
  useEffect(() => {
    if (collapseTimerRef.current) {
      clearTimeout(collapseTimerRef.current)
      collapseTimerRef.current = undefined
    }

    const blockingOverlayId = activeOverlay && isBlockingOverlay(activeOverlay) ? activeOverlay.id : null
    const previousAttentionCount = prevAttentionRef.current
    const hasNewAttention = blockingAttentionCount > prevAttentionRef.current
    const hasNewBlockingOverlay = Boolean(blockingOverlayId && blockingOverlayId !== prevBlockingOverlayIdRef.current)
    const suppressedBlockingOverlay = Boolean(activeOverlay?.suppressed && activeOverlay && isBlockingOverlay(activeOverlay))
    if ((hasNewAttention || hasNewBlockingOverlay) && !suppressedBlockingOverlay) {
      if (leaveTimerRef.current) {
        clearTimeout(leaveTimerRef.current)
        leaveTimerRef.current = undefined
      }
      interactionLockUntilRef.current = Math.max(interactionLockUntilRef.current, Date.now() + 1200)
      if (panelState === 'collapsed') {
        setNotchOpacity(1).catch(() => {})
        setPanelState('hover')
      }
    }

    if (blockingAttentionCount === 0 && previousAttentionCount > 0 && panelState === 'hover') {
      collapseTimerRef.current = setTimeout(() => {
        const current = useSessionStore.getState()
        if (current.panelState === 'hover'
          && !hasInputDraftRef.current
          && !current.sessionList.some(sessionNeedsAttention)
          && !isBlockingOverlay(current.activeOverlay)) {
          setPanelState('collapsed')
        }
      }, 800)
    }

    prevAttentionRef.current = blockingAttentionCount
    prevBlockingOverlayIdRef.current = blockingOverlayId

    return () => {
      if (collapseTimerRef.current) clearTimeout(collapseTimerRef.current)
    }
  }, [activeOverlay, blockingAttentionCount, panelState, setPanelState])

  // Auto-expand the notch once per version when a new update is detected, so the
  // banner is seen without the user opening anything. Yields to blocking
  // overlays (approvals/questions) and never re-pops the same version this run.
  const autoExpandedUpdateVersionRef = useRef<string | null>(null)
  useEffect(() => {
    if (!showUpdateBanner || !updateAvailableVersion) return
    if (autoExpandedUpdateVersionRef.current === updateAvailableVersion) return
    const blockingActive = Boolean(activeOverlay && isBlockingOverlay(activeOverlay))
    if (blockingActive) return
    autoExpandedUpdateVersionRef.current = updateAvailableVersion
    if (panelState === 'collapsed') {
      interactionLockUntilRef.current = Math.max(interactionLockUntilRef.current, Date.now() + 1200)
      setNotchOpacity(1).catch(() => {})
      setPanelState('hover')
    }
  }, [showUpdateBanner, updateAvailableVersion, activeOverlay, panelState, setPanelState])

  // Persistent mode hides only after the configured no-active-session delay.
  useEffect(() => {
    if (idleHideTimerRef.current) {
      clearTimeout(idleHideTimerRef.current)
      idleHideTimerRef.current = undefined
    }

    if (
      !autoHideNoSessions
      || interactionMode !== 'persistent'
      || interaction.hasActiveSession
      || keepCompactAfterActive
      || activeOverlay
      || panelState !== 'collapsed'
      || hasInputDraft
    ) {
      setPersistentIdleHidden(false)
      return
    }

    idleHideTimerRef.current = setTimeout(() => {
      setPersistentIdleHidden(true)
    }, noSessionsHideDelay * 60 * 1000)

    return () => {
      if (idleHideTimerRef.current) clearTimeout(idleHideTimerRef.current)
    }
  }, [activeOverlay, autoHideNoSessions, hasInputDraft, interaction.hasActiveSession, interactionMode, keepCompactAfterActive, noSessionsHideDelay, panelState])

  useEffect(() => {
    // Keep the native transparent window alive for hover hit-testing. Minimal
    // mode hides the visual shell with CSS opacity; setting the whole NSWindow
    // to alpha 0 makes later pointer entry unreliable on macOS.
    setNotchOpacity(islandEnabled ? 1 : 0).catch(() => {})
  }, [islandEnabled])

  const hapticOnHover = useConfigStore((s) => s.hapticOnHover)
  const hapticIntensity = useConfigStore((s) => s.hapticIntensity)

  const expandTimerRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined)
  const openPrepareTimerRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined)
  const openPrepareFrameRef = useRef<number | undefined>(undefined)
  const desiredIgnoreCursorEventsRef = useRef(false)
  const appliedIgnoreCursorEventsRef = useRef<boolean | null>(false)
  const forceIgnoreCursorEventsRef = useRef(false)
  const ignoreCursorEventsInFlightRef = useRef(false)
  const ignoreCursorEventsDelayTimerRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined)
  const lastNativeHostResizeKeyRef = useRef<string | null>(null)
  const nativeHostResizeTargetRef = useRef<{
    key: string
    width: number
    height: number
    horizontalOffset: number
    displayId: string | undefined
  } | null>(null)
  const inFlightNativeHostResizesRef = useRef(new Map<string, Promise<void>>())
  const nativeHostResizeWaitersRef = useRef(new Map<string, Array<(anchorOffsetX: number) => void>>())
  const interactionLockUntilRef = useRef(0)
  const detailModeRef = useRef(false)
  const detailBackGuardUntilRef = useRef(0)
  const pendingDetailOpenTimerRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined)

  const dismissNonBlockingOverlay = useCallback((overlayId: string, options?: { collapse?: boolean }) => {
    overlayDismissPendingRef.current = null
    useSessionStore.getState().dismissOverlay(overlayId)
    if (!options?.collapse) return

    detailModeRef.current = false
    detailBackGuardUntilRef.current = 0
    setNotchFocusable(false).catch(() => {})
    if (useSessionStore.getState().panelState !== 'collapsed') {
      setPanelState('collapsed')
    }
  }, [setPanelState])

  // Non-blocking overlays expire from their creation time. Hover only defers
  // the final dismiss/collapse action once that deadline has already passed.
  useEffect(() => {
    if (overlayDismissTimerRef.current) {
      clearTimeout(overlayDismissTimerRef.current)
      overlayDismissTimerRef.current = undefined
    }
    overlayDismissPendingRef.current = null

    if (!activeOverlay || !isNonBlockingOverlay(activeOverlay)) return

    const overlayId = activeOverlay.id
    const deadline = activeOverlay.createdAt + Math.max(1, taskCompleteDwellSeconds) * 1000
    const delay = Math.max(0, deadline - Date.now())

    overlayDismissTimerRef.current = setTimeout(() => {
      overlayDismissTimerRef.current = undefined
      const currentOverlay = useSessionStore.getState().activeOverlay
      if (currentOverlay?.id !== overlayId) return

      if (nativeHoverInsideRef.current) {
        overlayDismissPendingRef.current = overlayId
        return
      }

      dismissNonBlockingOverlay(overlayId, { collapse: true })
    }, delay)

    return () => {
      if (overlayDismissTimerRef.current) {
        clearTimeout(overlayDismissTimerRef.current)
        overlayDismissTimerRef.current = undefined
      }
    }
  }, [activeOverlay, dismissNonBlockingOverlay, taskCompleteDwellSeconds])

  const flushNativeIgnoreCursorEvents = useCallback(function flushNativeIgnoreCursorEvents() {
    if (!isTauri() || ignoreCursorEventsInFlightRef.current) return

    const desiredIgnore = desiredIgnoreCursorEventsRef.current
    const force = forceIgnoreCursorEventsRef.current
    if (!force && appliedIgnoreCursorEventsRef.current === desiredIgnore) return

    forceIgnoreCursorEventsRef.current = false
    ignoreCursorEventsInFlightRef.current = true
    setNotchIgnoreCursorEvents(desiredIgnore)
      .then(() => {
        appliedIgnoreCursorEventsRef.current = desiredIgnore
      })
      .catch(() => {
        appliedIgnoreCursorEventsRef.current = null
      })
      .finally(() => {
        ignoreCursorEventsInFlightRef.current = false
        if (
          forceIgnoreCursorEventsRef.current
          || desiredIgnore !== desiredIgnoreCursorEventsRef.current
        ) {
          flushNativeIgnoreCursorEvents()
        }
      })
  }, [])

  const requestNativeIgnoreCursorEvents = useCallback((ignore: boolean, options?: { force?: boolean }) => {
    if (!isTauri()) return
    desiredIgnoreCursorEventsRef.current = ignore

    if (ignoreCursorEventsDelayTimerRef.current && (!ignore || options?.force)) {
      clearTimeout(ignoreCursorEventsDelayTimerRef.current)
      ignoreCursorEventsDelayTimerRef.current = undefined
    }

    if (ignore && !options?.force) {
      if (appliedIgnoreCursorEventsRef.current || ignoreCursorEventsDelayTimerRef.current) return
      ignoreCursorEventsDelayTimerRef.current = setTimeout(() => {
        ignoreCursorEventsDelayTimerRef.current = undefined
        if (desiredIgnoreCursorEventsRef.current) flushNativeIgnoreCursorEvents()
      }, NATIVE_CURSOR_PASSTHROUGH_DELAY_MS)
      return
    }

    if (options?.force) {
      forceIgnoreCursorEventsRef.current = true
    }
    flushNativeIgnoreCursorEvents()
  }, [flushNativeIgnoreCursorEvents])

  const focusNotchForHover = useCallback((options?: { allowNonBlockingOverlay?: boolean; focusTarget?: HTMLElement | null }) => {
    const overlay = useSessionStore.getState().activeOverlay
    const focusTarget = options?.focusTarget ?? null
    if (overlay && isNonBlockingOverlay(overlay) && !options?.allowNonBlockingOverlay && !focusTarget) return
    setNotchFocusable(true)
      .then(() => {
        if (!focusTarget) return
        window.requestAnimationFrame(() => {
          if (document.contains(focusTarget)) focusTarget.focus({ preventScroll: true })
        })
      })
      .catch(() => {
        if (focusTarget && document.contains(focusTarget)) focusTarget.focus({ preventScroll: true })
      })
  }, [])

  const setHoverContentNode = useCallback((node: HTMLDivElement | null) => {
    hoverContentRef.current = node
    if (!node) return
    window.requestAnimationFrame(() => {
      const rectHeight = node.getBoundingClientRect().height
      const nextHeight = Math.ceil(Math.max(rectHeight, node.scrollHeight))
      if (nextHeight > 0) setMeasuredHoverContentHeight(nextHeight)
    })
  }, [])

  const finishPreparedOpen = useCallback(() => {
    if (openPrepareTimerRef.current) {
      clearTimeout(openPrepareTimerRef.current)
      openPrepareTimerRef.current = undefined
    }
    if (openPrepareFrameRef.current != null) {
      window.cancelAnimationFrame(openPrepareFrameRef.current)
      openPrepareFrameRef.current = undefined
    }
    const current = useSessionStore.getState().panelState
    const silenced = useSessionStore.getState().isWakeSilenced()
    if (current === 'collapsed' && !silenced && nativeHoverInsideRef.current) {
      setPanelState('hover')
    }
    setPreparingOpen(false)
  }, [setPanelState])

  const showHoverPanel = useCallback((options?: { allowNonBlockingOverlay?: boolean }) => {
    focusNotchForHover(options)
    if (openPrepareTimerRef.current) {
      clearTimeout(openPrepareTimerRef.current)
      openPrepareTimerRef.current = undefined
    }
    if (openPrepareFrameRef.current != null) {
      window.cancelAnimationFrame(openPrepareFrameRef.current)
      openPrepareFrameRef.current = undefined
    }

    if (useSessionStore.getState().panelState !== 'collapsed') {
      setPreparingOpen(false)
      setPanelState('hover')
      return
    }

    setPreparingOpen(true)
    openPrepareTimerRef.current = setTimeout(finishPreparedOpen, OPEN_NATIVE_PREPARE_FALLBACK_MS * islandAnimationScale)
  }, [finishPreparedOpen, focusNotchForHover, islandAnimationScale, setPanelState])

  // Mouse enter
  const handleMouseEnter = useCallback((source: 'dom' | 'native' = 'dom') => {
    if (!islandEnabled) return
    if (source === 'dom') {
      requestNativeIgnoreCursorEvents(false, { force: true })
    }
    const wakeSilenced = useSessionStore.getState().isWakeSilenced()
    if (leaveTimerRef.current) {
      clearTimeout(leaveTimerRef.current)
      leaveTimerRef.current = undefined
    }
    if (wakeSilenced) return
    nativeHoverInsideRef.current = true
    const notificationIsAlreadyVisible = Boolean(
      activeOverlay
      && isNonBlockingOverlay(activeOverlay)
      && panelState === 'collapsed'
      && !interaction.isHidden,
    )
    if (notificationIsAlreadyVisible && source === 'native') {
      focusNotchForHover({ allowNonBlockingOverlay: true })
      return
    }
    if (panelState !== 'collapsed') {
      focusNotchForHover()
      return
    }
    if (panelState === 'collapsed') {
      const delay = interaction.isMicro ? microHoverExpandDelay : hoverExpandDelay
      if (delay > 0) {
        expandTimerRef.current = setTimeout(() => {
          const current = useSessionStore.getState().panelState
          const silenced = useSessionStore.getState().isWakeSilenced()
          if (current === 'collapsed' && !silenced) {
            showHoverPanel({ allowNonBlockingOverlay: source === 'dom' })
            if (hapticOnHover) performHaptic(hapticIntensity).catch(() => {})
          }
        }, delay)
      } else {
        showHoverPanel({ allowNonBlockingOverlay: source === 'dom' })
        if (hapticOnHover) performHaptic(hapticIntensity).catch(() => {})
      }
    }
  }, [activeOverlay, focusNotchForHover, hapticIntensity, hapticOnHover, hoverExpandDelay, interaction.isHidden, interaction.isMicro, islandEnabled, microHoverExpandDelay, panelState, requestNativeIgnoreCursorEvents, showHoverPanel])

  // Mouse leave
  const handleMouseLeave = useCallback(() => {
    if (previousBlockingHitboxRef.current) return
    if (Date.now() < interactionLockUntilRef.current) return
    if (openedQuestionFromKeyboardRef.current && document.hasFocus()) return
    openedQuestionFromKeyboardRef.current = false
    nativeHoverInsideRef.current = false
    if (isDragging) return
    if (expandTimerRef.current) {
      clearTimeout(expandTimerRef.current)
      expandTimerRef.current = undefined
    }
    if (openPrepareTimerRef.current) {
      clearTimeout(openPrepareTimerRef.current)
      openPrepareTimerRef.current = undefined
    }
    if (openPrepareFrameRef.current != null) {
      window.cancelAnimationFrame(openPrepareFrameRef.current)
      openPrepareFrameRef.current = undefined
    }
    setPreparingOpen(false)
    const pendingOverlayId = overlayDismissPendingRef.current
    if (hasInputDraftRef.current) return
    if (pendingOverlayId) {
      const currentOverlay = useSessionStore.getState().activeOverlay
      if (currentOverlay?.id === pendingOverlayId && isNonBlockingOverlay(currentOverlay)) {
        dismissNonBlockingOverlay(pendingOverlayId, { collapse: true })
        return
      }
      overlayDismissPendingRef.current = null
    }
    if (!autoCollapse || leaveTimerRef.current) return
    const currentPanelState = useSessionStore.getState().panelState
    if (currentPanelState === 'hover' || currentPanelState === 'expanded') {
      const delay = collapseDelay > 0 ? collapseDelay : dwellDuration
      leaveTimerRef.current = setTimeout(() => {
        leaveTimerRef.current = undefined
        if (Date.now() < interactionLockUntilRef.current || hasInputDraftRef.current) return
        const current = useSessionStore.getState().panelState
        if (current === 'hover' || current === 'expanded') {
          detailModeRef.current = false
          detailBackGuardUntilRef.current = 0
          markActiveBlockingOverlayInline()
          setNotchFocusable(false).catch(() => {})
          setPanelState('collapsed')
        }
      }, delay)
    }
  }, [autoCollapse, collapseDelay, dismissNonBlockingOverlay, dwellDuration, isDragging, markActiveBlockingOverlayInline, setPanelState])

  const handleHitboxPointerDown = useCallback((event: PointerEvent<HTMLDivElement>) => {
    if (!islandEnabled || event.button !== 0) return

    requestNativeIgnoreCursorEvents(false, { force: true })
    focusNotchForHover({
      allowNonBlockingOverlay: true,
      focusTarget: getInputFocusTarget(event.target),
    })

    if (isDragIgnoredTarget(event.target)) return

    const current = useSessionStore.getState().panelState
    if (current !== 'collapsed') return
    if (useSessionStore.getState().isWakeSilenced()) return

    nativeHoverInsideRef.current = true
    if (leaveTimerRef.current) {
      clearTimeout(leaveTimerRef.current)
      leaveTimerRef.current = undefined
    }
    if (expandTimerRef.current) {
      clearTimeout(expandTimerRef.current)
      expandTimerRef.current = undefined
    }
    showHoverPanel({ allowNonBlockingOverlay: true })
  }, [focusNotchForHover, islandEnabled, requestNativeIgnoreCursorEvents, showHoverPanel])

  useEffect(() => {
    return () => {
      if (leaveTimerRef.current) clearTimeout(leaveTimerRef.current)
      if (expandTimerRef.current) clearTimeout(expandTimerRef.current)
      if (openPrepareTimerRef.current) clearTimeout(openPrepareTimerRef.current)
      if (ignoreCursorEventsDelayTimerRef.current) clearTimeout(ignoreCursorEventsDelayTimerRef.current)
      if (openPrepareFrameRef.current != null) window.cancelAnimationFrame(openPrepareFrameRef.current)
      if (pendingDetailOpenTimerRef.current) clearTimeout(pendingDetailOpenTimerRef.current)
      requestNativeIgnoreCursorEvents(true, { force: true })
    }
  }, [requestNativeIgnoreCursorEvents])

  useEffect(() => {
    if (panelState !== 'hover' || activeOverlay || !islandEnabled || layoutPreview || islandSurfaceMode === 'pet') {
      previousBlockingHitboxRef.current = null
    }
  }, [activeOverlay, islandEnabled, islandSurfaceMode, layoutPreview, panelState])

  useEffect(() => {
    if (!isTauri()) return
    if (islandSurfaceMode === 'pet') {
      requestNativeIgnoreCursorEvents(true, { force: true })
      return
    }

    let cancelled = false
    let inFlight = false
    let pollTimer: number | undefined

    const tick = async () => {
      if (cancelled || inFlight || isDragging) return
      inFlight = true
      try {
        const { width, height, anchorOffsetX } = nativeHoverProbeRef.current
        const previousHitbox = previousBlockingHitboxRef.current
        const isOver = await isCursorOverNotch(width, height, anchorOffsetX)
        if (cancelled || previousBlockingHitboxRef.current !== previousHitbox) return
        const isOverPrevious = previousHitbox && !isOver
          && await isCursorOverNotch(previousHitbox.width, previousHitbox.height, previousHitbox.anchorOffsetX)
        if (cancelled || previousBlockingHitboxRef.current !== previousHitbox) return
        const currentProbe = nativeHoverProbeRef.current
        if (width !== currentProbe.width || height !== currentProbe.height || anchorOffsetX !== currentProbe.anchorOffsetX) return
        const currentPanelState = useSessionStore.getState().panelState
        const visibleFeedbackOverlay = Boolean(
          activeOverlay
          && isNonBlockingOverlay(activeOverlay)
          && !interaction.isHidden,
        )
        const ignoreTransparentHost = !islandEnabled
          || (
            !isDragging
            && !isOver
            && !preparingOpen
            && (currentProbe.passesOutside || (currentPanelState === 'collapsed' && !visibleFeedbackOverlay))
          )
        requestNativeIgnoreCursorEvents(ignoreTransparentHost)
        if (isOverPrevious) return
        if (previousHitbox && (!isOver || hoverContentRef.current)) {
          previousBlockingHitboxRef.current = null
        }
        const wasOver = nativeHoverInsideRef.current
        if (isOver && !wasOver) {
          requestNativeIgnoreCursorEvents(false, { force: true })
          handleMouseEnter('native')
        } else if (!isOver && wasOver) {
          handleMouseLeave()
        }
      } catch {
        // Pointer events remain the primary path if the native probe is not
        // available during startup or on non-macOS platforms.
      } finally {
        inFlight = false
      }
    }

    const poll = async () => {
      await tick()
      if (cancelled) return
      const panelState = useSessionStore.getState().panelState
      const delay = nativeHoverInsideRef.current || panelState !== 'collapsed' || preparingOpen
        ? 50
        : document.visibilityState === 'hidden'
          ? 1000
          : 100
      pollTimer = window.setTimeout(poll, delay)
    }
    void poll()

    return () => {
      cancelled = true
      if (pollTimer !== undefined) window.clearTimeout(pollTimer)
    }
  }, [activeOverlay, handleMouseEnter, handleMouseLeave, interaction.isHidden, islandEnabled, islandSurfaceMode, isDragging, preparingOpen, requestNativeIgnoreCursorEvents])

  useEffect(() => {
    if (!isTauri() || islandSurfaceMode === 'pet') return
    const overlayNeedsInteraction = Boolean(activeOverlay && !interaction.isHidden)
    const shouldForceInteractive = islandEnabled
      && (isDragging || preparingOpen || panelState !== 'collapsed' || overlayNeedsInteraction)
    if (!shouldForceInteractive) return
    requestNativeIgnoreCursorEvents(false, { force: true })
  }, [activeOverlay, interaction.isHidden, islandEnabled, islandSurfaceMode, isDragging, panelState, preparingOpen, requestNativeIgnoreCursorEvents])

  const returnToSessionList = useCallback((fromKeyboard?: boolean, options?: { keepActiveSession?: boolean }) => {
    if (fromKeyboard === false && Date.now() < detailBackGuardUntilRef.current) return
    const latest = useSessionStore.getState()
    if (latest.panelState !== 'expanded') return
    detailModeRef.current = false
    detailBackGuardUntilRef.current = 0
    setPendingSubagentOpen(null)
    setNavigationFocus(fromKeyboard === false ? null : { view: 'list', sessionId: latest.activeSessionId })
    if (!options?.keepActiveSession) latest.setActiveSession(null)
    setPanelState('hover')
  }, [setPanelState])

  // Keyboard shortcuts
  useEffect(() => {
    function findShortcut(action: string) {
      return shortcuts.find(s => s.action === action)
    }

    function moveActiveSession(direction: 1 | -1) {
      const latest = useSessionStore.getState()
      const sessions = latest.sessionList
      if (sessions.length === 0) return
      const currentIndex = Math.max(0, sessions.findIndex((session) => session.id === latest.activeSessionId))
      const nextIndex = (currentIndex + direction + sessions.length) % sessions.length
      latest.setActiveSession(sessions[nextIndex].id)
      if (latest.panelState === 'collapsed') {
        setNotchFocusable(true).catch(() => {})
        setPanelState('hover')
      }
    }

    function replyTarget(e: KeyboardEvent) {
      const store = useSessionStore.getState()
      const hitbox = hitboxRef.current
      if (!hitbox || hitbox.dataset.islandHidden === 'true' || store.panelState === 'collapsed'
        || e.defaultPrevented || e.repeat || getInputFocusTarget(e.target)) return

      // The queue advances before AnimatePresence mounts the next interactive layer.
      const card = hitbox.querySelector<HTMLElement>('[data-blocking-overlay-id]:not([inert])')
      if (card) {
        if (activeOverlay && card.dataset.blockingOverlayId === activeOverlay.id && store.activeOverlay?.id === activeOverlay.id) {
          return { overlay: activeOverlay }
        }
        return
      }

      if (!activeSession || store.activeSessionId !== activeSession.id) return
      const rows = hitbox.querySelectorAll<HTMLElement>('[data-inline-reply-session-id]')
      if (Array.from(rows).some((row) => row.dataset.inlineReplySessionId === activeSession.id && !row.closest('[inert]'))) {
        return { session: activeSession }
      }
    }

    const handler = (e: KeyboardEvent) => {
      if (isComposingKey(e)) return
      const store = useSessionStore.getState()

      // Progressive ESC
      if (e.key === 'Escape') {
        const overlay = store.activeOverlay
        if (overlay) {
          if (overlay.type === 'completion' || overlay.type === 'response') {
            store.dismissOverlay(overlay.id)
          } else {
            detailModeRef.current = false
            markActiveBlockingOverlayInline()
            setNotchFocusable(false).catch(() => {})
            setPanelState('collapsed')
          }
        } else if (store.panelState === 'expanded') {
          returnToSessionList(true, { keepActiveSession: true })
        } else if (store.panelState === 'hover') {
          detailModeRef.current = false
          setNotchFocusable(false).catch(() => {})
          setPanelState('collapsed')
        } else if (store.panelState === 'collapsed') {
          const escDuration = useConfigStore.getState().escSilenceDuration
          useSessionStore.getState().setWakeSilencedUntil(Date.now() + escDuration * 1000)
        }
        return
      }

      const toggleBinding = findShortcut('toggle-panel')
      if (toggleBinding && shortcutMatchesEvent(toggleBinding.keys, e)) {
        e.preventDefault()
        if (store.panelState === 'collapsed') {
          setNotchFocusable(true).catch(() => {})
          setPanelState('hover')
        } else {
          detailModeRef.current = false
          markActiveBlockingOverlayInline()
          setNotchFocusable(false).catch(() => {})
          setPanelState('collapsed')
        }
        return
      }

      const expandBinding = findShortcut('expand-panel')
      if (expandBinding && shortcutMatchesEvent(expandBinding.keys, e)) {
        e.preventDefault()
        setNotchFocusable(true).catch(() => {})
        setPanelState('hover')
        return
      }

      // Collapse panel shortcut
      const collapseBinding = findShortcut('collapse-panel')
      if (collapseBinding && shortcutMatchesEvent(collapseBinding.keys, e)) {
        setWakeSilencedUntil(Date.now() + escSilenceDuration * 1000)
        detailModeRef.current = false
        markActiveBlockingOverlayInline()
        setNotchFocusable(false).catch(() => {})
        setPanelState('collapsed')
        return
      }

      const approveBinding = findShortcut('approve-action')
      const rejectBinding = findShortcut('reject-action')
      const approve = approveBinding && shortcutMatchesEvent(approveBinding.keys, e)
      const reject = rejectBinding && shortcutMatchesEvent(rejectBinding.keys, e)
      if (approve || reject) {
        const target = replyTarget(e)
        const overlay = target?.overlay
        const active = target?.session
        if (overlay?.type === 'permission') {
          e.preventDefault()
          void answerDisplayedPermission(overlay.sessionId, overlay.data as PermissionRequest, Boolean(approve))
        } else if (overlay?.type === 'plan') {
          e.preventDefault()
          void answerDisplayedPlan(overlay.sessionId, overlay.data as PlanIdentity, approve ? 'acceptEdits' : 'manual')
        } else if (active?.phase === 'waiting_approval') {
          e.preventDefault()
          if (active.planContent || active.planTitle) {
            void answerDisplayedPlan(active.id, active, approve ? 'acceptEdits' : 'manual')
          } else {
            void answerDisplayedPermission(active.id, active.pendingPermission, Boolean(approve))
          }
        }
        if (target) {
          return
        }
      }

      const nextBinding = findShortcut('next-session')
      if (nextBinding && shortcutMatchesEvent(nextBinding.keys, e)) {
        e.preventDefault()
        moveActiveSession(1)
        return
      }

      const prevBinding = findShortcut('prev-session')
      if (prevBinding && shortcutMatchesEvent(prevBinding.keys, e)) {
        e.preventDefault()
        moveActiveSession(-1)
        return
      }

      // Open settings
      const settingsBinding = findShortcut('open-settings')
      if (settingsBinding && shortcutMatchesEvent(settingsBinding.keys, e)) {
        e.preventDefault()
        openSettingsWindow().catch((error) => console.warn('[notch] openSettingsWindow:', error))
        return
      }

      // Jump to terminal
      if (primaryModifierPressed(e) && e.key.toLowerCase() === 'j') {
        e.preventDefault()
        const sid = store.activeSessionId
        if (sid) jumpToTerminal(sid)
        return
      }

      // Primary modifier + 1/2/3 selects an option.
      const num = parseInt(e.key, 10)
      if (primaryModifierPressed(e) && num >= 1 && num <= 3) {
        const target = replyTarget(e)
        const overlay = target?.overlay
        const question = overlay?.type === 'question' ? overlay.data as QuestionIdentity : target?.session?.pendingQuestion
        const sessionId = overlay?.sessionId ?? target?.session?.id
        if (!question || question.multiSelect || (question.questions?.length ?? 0) > 1) return
        const option = question.options?.[num - 1]
        if (sessionId && option) {
          e.preventDefault()
          void answerDisplayedQuestion(sessionId, question, typeof option === 'string' ? option : option.label)
        }
      }
    }

    window.addEventListener('keydown', handler)
    return () => window.removeEventListener('keydown', handler)
  }, [activeOverlay, activeSession, escSilenceDuration, markActiveBlockingOverlayInline, returnToSessionList, setPanelState, setWakeSilencedUntil, shortcuts])

  const handleSessionClick = (sessionId: string, options?: { forceDetail?: boolean; fromKeyboard?: boolean }) => {
    if (!clickToDetail && !options?.forceDetail) {
      setNotchFocusable(false).catch(() => {})
      jumpToTerminal(sessionId).catch((error) => console.warn('[notch] jumpToTerminal:', error))
      return
    }
    if (pendingDetailOpenTimerRef.current) {
      clearTimeout(pendingDetailOpenTimerRef.current)
      pendingDetailOpenTimerRef.current = undefined
    }
    requestNativeIgnoreCursorEvents(false, { force: true })
    if (!options?.fromKeyboard || !document.hasFocus()) setNotchFocusable(true).catch(() => {})
    detailModeRef.current = true
    const now = Date.now()
    interactionLockUntilRef.current = now + 1200
    detailBackGuardUntilRef.current = now + 550
    nativeHoverInsideRef.current = true
    if (leaveTimerRef.current) {
      clearTimeout(leaveTimerRef.current)
      leaveTimerRef.current = undefined
    }
    if (expandTimerRef.current) {
      clearTimeout(expandTimerRef.current)
      expandTimerRef.current = undefined
    }

    pendingDetailOpenTimerRef.current = setTimeout(() => {
      pendingDetailOpenTimerRef.current = undefined
      detailModeRef.current = true
      nativeHoverInsideRef.current = true
      setNavigationFocus(options?.fromKeyboard ? { view: 'detail', sessionId } : null)
      useSessionStore.getState().setActiveSession(sessionId)
      setPanelState('expanded')
    }, 0)

    getChatHistoryTail(sessionId, { limit: 50, minConversationMessages: 10 })
      .then((slice) => {
        if (slice.messages.length > 0) {
          const messages = mapParsedMessages(slice.messages)
          useSessionStore.getState().setChatHistory(sessionId, messages, {
            hasMore: slice.hasMore,
            firstMessageId: slice.firstMessageId ?? undefined,
            totalCount: slice.totalCount,
            transcriptPath: slice.transcriptPath ?? undefined,
          })
        }
      })
      .catch((e) => console.warn('[notch] getChatHistoryTail:', e))
  }

  const handleSubagentClick = (sessionId: string, subagent: SubagentInfo) => {
    setPendingSubagentOpen({ sessionId, agentId: subagent.agentId })
    handleSessionClick(sessionId, { forceDetail: true })
  }

  const handleCollapse = useCallback(() => {
    detailModeRef.current = false
    detailBackGuardUntilRef.current = 0
    setNavigationFocus(null)
    if (pendingDetailOpenTimerRef.current) {
      clearTimeout(pendingDetailOpenTimerRef.current)
      pendingDetailOpenTimerRef.current = undefined
    }
    markActiveBlockingOverlayInline()
    setNotchFocusable(false).catch(() => {})
    setPanelState('collapsed')
  }, [markActiveBlockingOverlayInline, setPanelState])

  useEffect(() => {
    if (!isTauri()) return
    let cancelled = false
    let unlisten: (() => void) | undefined

    import('@tauri-apps/api/event').then(({ listen }) => {
      if (cancelled) return
      listen('settings-window-opened', () => {
        nativeHoverInsideRef.current = false
        const overlay = useSessionStore.getState().activeOverlay
        if (overlay && isNonBlockingOverlay(overlay)) {
          dismissNonBlockingOverlay(overlay.id, { collapse: true })
        } else {
          handleCollapse()
        }
        requestNativeIgnoreCursorEvents(true, { force: true })
      }).then((fn) => {
        if (cancelled) fn()
        else unlisten = fn
      }).catch(() => {})
    }).catch(() => {})

    return () => {
      cancelled = true
      unlisten?.()
    }
  }, [dismissNonBlockingOverlay, handleCollapse, requestNativeIgnoreCursorEvents])

  const showBlockingOverlayAsSessionList = useCallback(() => {
    detailModeRef.current = false
    detailBackGuardUntilRef.current = 0
    overlayDismissPendingRef.current = null
    if (pendingDetailOpenTimerRef.current) {
      clearTimeout(pendingDetailOpenTimerRef.current)
      pendingDetailOpenTimerRef.current = undefined
    }
    if (leaveTimerRef.current) {
      clearTimeout(leaveTimerRef.current)
      leaveTimerRef.current = undefined
    }
    if (expandTimerRef.current) {
      clearTimeout(expandTimerRef.current)
      expandTimerRef.current = undefined
    }
    if (openPrepareTimerRef.current) {
      clearTimeout(openPrepareTimerRef.current)
      openPrepareTimerRef.current = undefined
    }
    if (openPrepareFrameRef.current != null) {
      window.cancelAnimationFrame(openPrepareFrameRef.current)
      openPrepareFrameRef.current = undefined
    }
    if (overlayDismissTimerRef.current) {
      clearTimeout(overlayDismissTimerRef.current)
      overlayDismissTimerRef.current = undefined
    }
    const overlay = useSessionStore.getState().activeOverlay
    if (overlay) {
      if (isTauri() && isWindowsPlatform() && isBlockingOverlay(overlay)) {
        // The old footer can sit below the new list in the same Windows viewport.
        previousBlockingHitboxRef.current = nativeHoverProbeRef.current
      }
      useSessionStore.getState().dismissOverlay(overlay.id)
    }
    nativeHoverInsideRef.current = true
    setPreparingOpen(false)
    setNotchFocusable(true).catch(() => {})
    setPanelState('hover')
  }, [setPanelState])

  const collapsedWidthScale = useConfigStore((s) => layoutPreview?.collapsedWidthScale ?? s.collapsedWidthScale)
  const notchHeightMode = useConfigStore((s) => layoutPreview?.notchHeightMode ?? s.notchHeightMode)
  const customNotchHeight = useConfigStore((s) => layoutPreview?.customNotchHeight ?? s.customNotchHeight)
  const microPillWidth = useConfigStore((s) => layoutPreview?.microPillWidth ?? s.microPillWidth)
  const compactPillWidth = useConfigStore((s) => layoutPreview?.compactPillWidth ?? s.compactPillWidth)
  const panelMaxWidth = useConfigStore((s) => layoutPreview?.panelMaxWidth ?? s.panelMaxWidth)
  const completionCardHeight = useConfigStore((s) => layoutPreview?.completionCardHeight ?? s.completionCardHeight)
  const detailPanelMaxHeight = useConfigStore((s) => layoutPreview?.detailPanelMaxHeight ?? s.detailPanelMaxHeight)
  const maxPanelHeight = useConfigStore((s) => layoutPreview?.maxPanelHeight ?? s.maxPanelHeight)
  const maxVisibleSessions = useConfigStore((s) => s.maxVisibleSessions)
  const allowHorizontalDrag = useConfigStore((s) => s.allowHorizontalDrag)
  const panelHorizontalOffset = useConfigStore((s) => s.panelHorizontalOffset)
  const displayMonitor = useConfigStore((s) => s.displayMonitor)
  const updateConfig = useConfigStore((s) => s.updateConfig)
  const effectiveHorizontalOffset = allowHorizontalDrag ? panelHorizontalOffset : 0
  const isPetMode = islandSurfaceMode === 'pet'
  const overlayPresentationOpen = Boolean(
    !layoutPreview
    && panelState === 'collapsed'
    && activeOverlay
    && isNonBlockingOverlay(activeOverlay)
    && !interaction.isHidden,
  )

  // Sizing
  const isCompact = notchStyle === 'compact'
  const previewMode = layoutPreview?.mode
  const isMicro = previewMode === 'micro' || (!previewMode && panelState === 'collapsed' && interaction.isMicro)
  const effectivePanelState: PanelState = previewMode === 'expanded'
    ? 'expanded'
    : previewMode === 'completion'
      ? 'hover'
      : overlayPresentationOpen
        ? 'hover'
        : panelState
  const showBlockingOverlayInline = Boolean(
    activeOverlay
    && panelState === 'hover'
    && (
      inlineBlockingOverlayIdsRef.current.has(activeOverlay.id)
      || inlineBlockingOverlayIds.has(activeOverlay.id)
    )
  )
  const hasBlockingOverlayContent = Boolean(
    !layoutPreview
    && activeOverlay
    && isBlockingOverlay(activeOverlay)
    && effectivePanelState !== 'collapsed'
    && !showBlockingOverlayInline
  )
  const usesWideApprovalOverlay = hasBlockingOverlayContent
    && (activeOverlay?.type === 'permission' || activeOverlay?.type === 'plan' || activeOverlay?.type === 'question')
  const usesCompactPermissionOverlay = hasBlockingOverlayContent
    && activeOverlay?.type === 'permission'
    && isCompactPermissionPrompt(activeOverlay.data)
  const expandedPanelContentWidth = isCompact ? panelMaxWidth : Math.min(760, panelMaxWidth + 50)
  const compactPermissionPanelWidth = Math.min(600, expandedPanelContentWidth)
  const approvalPanelWidth = typeof window === 'undefined'
    ? (usesCompactPermissionOverlay ? compactPermissionPanelWidth : expandedPanelContentWidth)
    : Math.min(
        usesCompactPermissionOverlay ? compactPermissionPanelWidth : expandedPanelContentWidth,
        Math.max(360, window.innerWidth - 24),
      )
  const feedbackPresentationOpen = Boolean(
    !layoutPreview
    && activeOverlay
    && isNonBlockingOverlay(activeOverlay)
    && effectivePanelState !== 'collapsed',
  )
  const collapsedHeight = getCollapsedIslandHeight(notchHeightMode, customNotchHeight)
  const contentWidth = isPetMode
    ? PET_SURFACE_WIDTH
    : previewMode === 'micro'
      ? microPillWidth
      : previewMode === 'compact'
        ? Math.round(compactPillWidth * (collapsedWidthScale / 100))
        : previewMode === 'expanded' || previewMode === 'completion'
          ? expandedPanelContentWidth
          : effectivePanelState === 'collapsed'
            ? isMicro
              ? microPillWidth
              : Math.round(compactPillWidth * (collapsedWidthScale / 100))
            : usesWideApprovalOverlay
              ? approvalPanelWidth
              : expandedPanelContentWidth

  const statusBarHeight = effectivePanelState !== 'collapsed' ? 32 : 0
  const readableCompletionCardHeight = getReadableNotificationHeight(completionCardHeight, maxPanelHeight || 600)
  const activeOverlaySession = activeOverlay
    ? sessions.find((session) => session.id === activeOverlay.sessionId)
    : undefined
  const notificationContent = getOverlayNotificationContent(activeOverlay, activeOverlaySession)
  const notificationPanelHeight = getNotificationPanelHeight(
    completionCardHeight,
    maxPanelHeight || 600,
    activeOverlay?.type,
    notificationContent,
  )
  const visibleHoverSessions = useMemo(() => {
    const sorted = [...displayedSessions].sort((a, b) => computePriority(b) - computePriority(a))
    return maxVisibleSessions > 0 ? sorted.slice(0, maxVisibleSessions) : sorted
  }, [displayedSessions, maxVisibleSessions])
  const hoverListHeight = 22 + Math.max(visibleHoverSessions.length, 1) * 74 + visibleHoverSessions.reduce((extra, session) => {
    if (session.pendingPermission || (activeOverlay?.type === 'permission' && activeOverlay.sessionId === session.id)) return extra + 260
    if (session.pendingQuestion) return extra + 120
    if (session.planTitle || session.planContent) return extra + 260
    return extra
      + (getSessionListSubagents(session).length > 0 ? 34 + getSessionListSubagents(session).length * 22 : 0)
      + (session.tasks && session.tasks.length > 0 ? 92 : 0)
  }, 0)
  const blockingOverlayMaxHeight = activeOverlay?.type === 'plan'
    ? Math.max(maxPanelHeight || 600, 600)
    : maxPanelHeight || 600
  const blockingOverlayPanelHeight = getBlockingOverlayPanelHeight(
    activeOverlay?.type,
    activeOverlay?.data,
    blockingOverlayMaxHeight,
  )
  const hoverPanelContentHeight = measuredHoverContentHeight || hoverListHeight
  const expandedPreviewHeight = typeof layoutPreview?.detailPanelMaxHeight === 'number'
    ? layoutPreview.detailPanelMaxHeight
    : Math.min(
        Math.max(
          statusBarHeight + EXPANDED_PREVIEW_SESSION_COUNT * EXPANDED_PREVIEW_ROW_HEIGHT + EXPANDED_PREVIEW_VERTICAL_PADDING,
          HOVER_PANEL_MIN_HEIGHT,
        ),
        detailPanelMaxHeight || 500,
      )
  const panelHeight =
    isPetMode
      ? PET_SURFACE_HEIGHT
      : previewMode === 'micro' || previewMode === 'compact'
        ? collapsedHeight
        : previewMode === 'completion'
          ? Math.min(Math.max(statusBarHeight + readableCompletionCardHeight + 72, 220), maxPanelHeight || 600)
          : previewMode === 'expanded'
            ? expandedPreviewHeight
            : hasBlockingOverlayContent
              ? blockingOverlayPanelHeight
              : feedbackPresentationOpen
                ? notificationPanelHeight
                : overlayPresentationOpen
                  ? notificationPanelHeight
                  : effectivePanelState === 'collapsed'
                    ? collapsedHeight
                    : effectivePanelState === 'hover'
                      ? Math.min(Math.max(statusBarHeight + hoverPanelContentHeight, HOVER_PANEL_MIN_HEIGHT), maxPanelHeight || 600)
                      : (detailPanelMaxHeight || 500)

  const visualState = isPetMode
    ? 'pet'
    : previewMode === 'micro'
      ? 'micro'
      : previewMode === 'compact'
        ? 'compact'
        : previewMode === 'completion'
          ? 'feedback'
          : previewMode === 'expanded'
            ? 'expanded'
            : hasBlockingOverlayContent && activeOverlay?.type === 'permission'
              ? 'alert_permission'
              : hasBlockingOverlayContent && activeOverlay?.type === 'question'
                ? 'alert_question'
                : hasBlockingOverlayContent && activeOverlay?.type === 'plan'
                  ? 'alert_plan'
                    : activeOverlay?.type === 'completion' || activeOverlay?.type === 'response' || activeOverlay?.type === 'compacting'
                      ? 'feedback'
                    : effectivePanelState === 'collapsed'
                      ? (isMicro ? 'micro' : 'compact')
                      : effectivePanelState === 'expanded'
                        ? 'expanded'
                        : 'hover'
  const usesNotchShell = !isPetMode
  const shellSideExtension = usesNotchShell ? NOTCH_SHELL_SIDE_EXTENSION : 0
  const shellWidth = contentWidth + shellSideExtension * 2
  const notchShellClipPath = buildNotchShellClipPath(
    shellWidth,
    panelHeight,
    visualState,
    shellSideExtension,
  )
  const hitSlopX = effectivePanelState === 'collapsed'
    ? NOTCH_HIT_SLOP_X_COLLAPSED
    : NOTCH_HIT_SLOP_X_EXPANDED
  const hitSlopY = effectivePanelState === 'collapsed'
    ? NOTCH_HIT_SLOP_Y_COLLAPSED
    : NOTCH_HIT_SLOP_Y_EXPANDED
  const sloppedHitboxWidth = shellWidth + hitSlopX * 2
  const sloppedHitboxHeight = panelHeight + hitSlopY
  const usesVisibleCollapsedHitbox = effectivePanelState === 'collapsed'
  const hitboxWidth = usesVisibleCollapsedHitbox ? shellWidth : sloppedHitboxWidth
  const hitboxHeight = usesVisibleCollapsedHitbox ? panelHeight : sloppedHitboxHeight
  const hitboxPadX = usesVisibleCollapsedHitbox ? 0 : hitSlopX
  const maxHostSlopX = Math.max(NOTCH_HIT_SLOP_X_COLLAPSED, NOTCH_HIT_SLOP_X_EXPANDED)
  const maxHostSlopY = Math.max(NOTCH_HIT_SLOP_Y_COLLAPSED, NOTCH_HIT_SLOP_Y_EXPANDED)
  const expandedHostContentWidth = isPetMode
    ? PET_SURFACE_WIDTH
    : usesWideApprovalOverlay
      ? approvalPanelWidth
      : expandedPanelContentWidth
  const expandedHostPanelHeight = isPetMode ? PET_SURFACE_HEIGHT : Math.max(maxPanelHeight || 600, detailPanelMaxHeight || 500)
  const stableHostHitboxWidth = expandedHostContentWidth + shellSideExtension * 2 + maxHostSlopX * 2
  const stableHostHitboxHeight = expandedHostPanelHeight + maxHostSlopY
  const islandHidden = !islandEnabled || isPetMode || (!layoutPreview && interaction.isHidden)
  const hostUsesStableCanvas = !isPetMode && islandEnabled && effectivePanelState === 'collapsed'
  const windowsIsland = !isPetMode && isTauri() && isWindowsPlatform()
  // Keep WebView2's accessibility viewport steady as permission controls appear or disappear.
  const holdWindowsViewport = windowsIsland && islandEnabled && !layoutPreview
  const expandedHitboxWidth = expandedPanelContentWidth + shellSideExtension * 2 + NOTCH_HIT_SLOP_X_EXPANDED * 2
  const hostTargetHitboxWidth = holdWindowsViewport
    ? Math.max(expandedHitboxWidth, hitboxWidth)
    : hostUsesStableCanvas ? stableHostHitboxWidth : hitboxWidth
  const hostTargetHitboxHeight = holdWindowsViewport
    ? Math.max(stableHostHitboxHeight, hitboxHeight)
    : hostUsesStableCanvas ? stableHostHitboxHeight : hitboxHeight
  const [hostHitboxSize, setHostHitboxSize] = useState(() => ({
    width: hostTargetHitboxWidth,
    height: hostTargetHitboxHeight,
  }))
  const hostHitboxSizeRef = useRef(hostHitboxSize)
  const hostAnchorOffsetXRef = useRef(0)
  const [shellAnchorOffsetX, setShellAnchorOffsetX] = useState(0)
  const lastCollapsedVisualRef = useRef({
    shellWidth,
    panelHeight,
    clipPath: notchShellClipPath,
  })

  useEffect(() => {
    const shouldMeasureHoverContent =
      !layoutPreview
      && !hasBlockingOverlayContent
      && !feedbackPresentationOpen
      && effectivePanelState === 'hover'

    if (!shouldMeasureHoverContent) {
      setMeasuredHoverContentHeight(0)
      return
    }

    const element = hoverContentRef.current
    if (!element) return

    const measure = () => {
      const visibleHeight = element.getBoundingClientRect().height
      const nextHeight = Math.ceil(Math.max(visibleHeight, element.scrollHeight))
      if (nextHeight > 0) setMeasuredHoverContentHeight(nextHeight)
    }

    measure()
    const frame = window.requestAnimationFrame(measure)
    if (typeof ResizeObserver === 'undefined') {
      return () => window.cancelAnimationFrame(frame)
    }

    const observer = new ResizeObserver(measure)
    observer.observe(element)
    return () => {
      window.cancelAnimationFrame(frame)
      observer.disconnect()
    }
  }, [
    displayedSessions,
    effectivePanelState,
    feedbackPresentationOpen,
    hasBlockingOverlayContent,
    layoutPreview,
    maxVisibleSessions,
  ])

  const morphTransition = effectivePanelState === 'collapsed'
    ? scaleTransitionDuration(closeMorphTransition, islandAnimationScale)
    : scaleTransitionDuration(openMorphTransition, islandAnimationScale)
  const scaledContentTransition = scaleTransitionDuration(contentTransition, islandAnimationScale)
  const hostIsLargerThanTarget = hostHitboxSize.width > hitboxWidth || hostHitboxSize.height > hitboxHeight
  const effectiveShellAnchorOffsetX = usesNotchShell && (effectivePanelState !== 'collapsed' || hostIsLargerThanTarget)
    ? shellAnchorOffsetX
    : 0
  const nativeHoverAnchorOffsetX = effectivePanelState === 'collapsed' ? effectiveShellAnchorOffsetX : 0
  nativeHoverProbeRef.current = {
    width: hitboxWidth,
    height: hitboxHeight,
    anchorOffsetX: nativeHoverAnchorOffsetX,
    passesOutside: windowsIsland && effectivePanelState !== 'collapsed' && hostIsLargerThanTarget,
  }
  const shellX = effectivePanelState === 'collapsed' || isDragging
    ? effectiveShellAnchorOffsetX
    : effectiveShellAnchorOffsetX === 0
      ? 0
      : [effectiveShellAnchorOffsetX, 0]
  const panelTransition = effectivePanelState === 'collapsed' && !hostIsLargerThanTarget
    ? { ...morphTransition, x: { duration: 0 } }
    : morphTransition
  const renderedShellWidth = preparingOpen ? lastCollapsedVisualRef.current.shellWidth : shellWidth
  const renderedPanelHeight = preparingOpen ? lastCollapsedVisualRef.current.panelHeight : panelHeight
  const renderedClipPath = preparingOpen ? lastCollapsedVisualRef.current.clipPath : notchShellClipPath
  const renderedGeometry = {
    width: renderedShellWidth,
    height: renderedPanelHeight,
    clipPath: renderedClipPath,
    WebkitClipPath: renderedClipPath,
  }
  const renderedVisualState = preparingOpen
    ? (isMicro ? 'micro' : 'compact')
    : visualState

  useLayoutEffect(() => {
    if (effectivePanelState !== 'collapsed' || isDragging) return
    lastCollapsedVisualRef.current = {
      shellWidth,
      panelHeight,
      clipPath: notchShellClipPath,
    }
  }, [effectivePanelState, isDragging, notchShellClipPath, panelHeight, shellWidth])

  useEffect(() => {
    if (isDragging) return
    setShellAnchorOffsetX(effectivePanelState === 'collapsed' ? hostAnchorOffsetXRef.current : hostAnchorOffsetXRef.current)
  }, [effectivePanelState, isDragging])

  const updateHostAnchorOffset = useCallback((anchorOffsetX: number) => {
    hostAnchorOffsetXRef.current = anchorOffsetX
    if (useSessionStore.getState().panelState === 'collapsed') {
      setShellAnchorOffsetX(anchorOffsetX)
    }
  }, [])

  const requestNativeHostResize = useCallback(function requestResize(
    width: number,
    height: number,
    horizontalOffset: number,
    displayId: string | undefined,
    onComplete: (anchorOffsetX: number) => void,
    options?: { force?: boolean },
  ) {
    if (isWindowsPlatform() && (activeDragRef.current || pendingDragEndRef.current)) return
    const key = nativeHostResizeKey(width, height, horizontalOffset, displayId, displayRevisionRef.current)
    nativeHostResizeTargetRef.current = { key, width, height, horizontalOffset, displayId }
    if (!options?.force && lastNativeHostResizeKeyRef.current === key) {
      onComplete(hostAnchorOffsetXRef.current)
      return
    }

    const waiters = nativeHostResizeWaitersRef.current
    const existingWaiters = waiters.get(key)
    if (existingWaiters) {
      existingWaiters.push(onComplete)
    } else {
      waiters.set(key, [onComplete])
    }

    const inFlight = inFlightNativeHostResizesRef.current
    if (inFlight.has(key)) return

    const resize = resizeNotch(width, height, horizontalOffset, displayId)
      .then((result) => {
        inFlight.delete(key)
        lastNativeHostResizeKeyRef.current = key
        const callbacks = waiters.get(key) ?? []
        waiters.delete(key)
        const target = nativeHostResizeTargetRef.current
        if (target?.key === key) {
          callbacks.forEach((callback) => callback(result.anchorOffsetX))
          return
        }
        callbacks.forEach((callback) => callback(hostAnchorOffsetXRef.current))
        // An older request can finish after the current frame was applied.
        if (target && !inFlight.has(target.key)) {
          requestResize(target.width, target.height, target.horizontalOffset, target.displayId, updateHostAnchorOffset)
        }
      })
      .catch(() => {
        inFlight.delete(key)
        const callbacks = waiters.get(key) ?? []
        waiters.delete(key)
        callbacks.forEach((callback) => callback(hostAnchorOffsetXRef.current))
      })
    inFlight.set(key, resize)
  }, [updateHostAnchorOffset])

  // Keep the native transparent host at a stable max canvas. macOS can briefly
  // flash the old WebView backing store when a transparent NSWindow is resized
  // during hover/collapse; fixed host geometry avoids that repaint path.
  useLayoutEffect(() => {
    if (isDragging) return
    const current = hostHitboxSizeRef.current
    const next = { width: hostTargetHitboxWidth, height: hostTargetHitboxHeight }
    const sameSize = current.width === next.width && current.height === next.height
    let cancelled = false
    const commitHostSize = () => {
      if (cancelled) return false
      hostHitboxSizeRef.current = next
      setHostHitboxSize(next)
      return true
    }
    const completeResize = (anchorOffsetX = 0) => {
      if (cancelled) return
      updateHostAnchorOffset(anchorOffsetX)
      if (preparingOpen && openPrepareFrameRef.current == null) {
        openPrepareFrameRef.current = window.requestAnimationFrame(() => {
          openPrepareFrameRef.current = undefined
          finishPreparedOpen()
        })
      }
    }

    const resizeNativeHost = () => {
      requestNativeHostResize(next.width, next.height, effectiveHorizontalOffset, displayMonitor, completeResize)
    }

    if (sameSize) {
      resizeNativeHost()
      return () => { cancelled = true }
    }

    if (next.width > current.width || next.height > current.height) {
      if (commitHostSize()) resizeNativeHost()
      return () => { cancelled = true }
    }

    const shrinkingFromStableCanvas = !hostUsesStableCanvas && current.width > next.width
    if (shrinkingFromStableCanvas) {
      if (commitHostSize()) resizeNativeHost()
      return () => { cancelled = true }
    }

    const timer = window.setTimeout(() => {
      if (commitHostSize()) resizeNativeHost()
    }, CLOSE_NATIVE_RESIZE_DELAY_MS * islandAnimationScale)

    return () => {
      cancelled = true
      window.clearTimeout(timer)
    }
  }, [hostTargetHitboxWidth, hostTargetHitboxHeight, hostUsesStableCanvas, effectiveHorizontalOffset, displayMonitor, displayRevision, finishPreparedOpen, islandAnimationScale, isDragging, preparingOpen, requestNativeHostResize, updateHostAnchorOffset])

  useEffect(() => {
    if (!isTauri() || displayMonitor !== 'auto' || isDragging) return
    let inFlight = false
    let repositionPending = false
    let unlisten: (() => void) | undefined
    let cancelled = false

    const repositionToCursorDisplay = () => {
      if (cancelled) return
      if (inFlight) {
        repositionPending = true
        return
      }
      inFlight = true
      repositionPending = false
      const { width, height } = hostHitboxSizeRef.current
      requestNativeHostResize(
        width,
        height,
        effectiveHorizontalOffset,
        'auto',
        (anchorOffsetX) => {
          inFlight = false
          if (cancelled) return
          if (repositionPending) {
            repositionToCursorDisplay()
          } else {
            updateHostAnchorOffset(anchorOffsetX)
          }
        },
        { force: true },
      )
    }

    // One-shot reposition on mount: covers the case where the cursor was
    // already on a different monitor than the saved one.
    repositionToCursorDisplay()

    // Then react to monitor transitions broadcast by the backend tracker.
    // No more polling from this window.
    listenTauriEvent('cursor-monitor-changed', repositionToCursorDisplay).then((fn) => {
      if (cancelled) { fn(); return }
      unlisten = fn
    }).catch(() => {})

    return () => {
      cancelled = true
      if (unlisten) unlisten()
    }
  }, [displayMonitor, effectiveHorizontalOffset, isDragging, requestNativeHostResize, updateHostAnchorOffset])

  const finishActiveDrag = useCallback((pointerId?: number) => {
    const drag = activeDragRef.current
    if (!drag || (pointerId != null && drag.pointerId !== pointerId)) return

    activeDragRef.current = null
    dragCandidateRef.current = null

    const finished = drag.started
      .then((gestureId) => gestureId == null ? null : endNotchDrag(gestureId))
      .then((finalOffset) => {
        if (typeof finalOffset === 'number') updateConfig('panelHorizontalOffset', finalOffset)
      })
      .catch(() => {})
    pendingDragEndRef.current = finished
    void finished.then(() => {
      if (pendingDragEndRef.current !== finished) return
      pendingDragEndRef.current = null
      // Resuming normal positioning before the final offset is stored can snap the Island back.
      if (!activeDragRef.current) setIsDragging(false)
    })

    if (drag.captureTarget.hasPointerCapture?.(drag.pointerId)) {
      drag.captureTarget.releasePointerCapture(drag.pointerId)
    }
  }, [updateConfig])

  useEffect(() => {
    if (!isTauri()) return
    let cancelled = false
    let unlisten: (() => void) | undefined
    const ready = listenTauriEvent<number>('notch-drag-stopped', ({ payload }) => {
      const drag = activeDragRef.current
      if (!drag) return
      void drag.started.then((gestureId) => {
        if (!cancelled && activeDragRef.current === drag && gestureId === payload) {
          finishActiveDrag(drag.pointerId)
        }
      })
    }).then((dispose) => {
      if (cancelled) dispose()
      else unlisten = dispose
    }).catch(() => {})
    dragStopListenerReadyRef.current = ready
    return () => {
      cancelled = true
      unlisten?.()
      dragStopListenerReadyRef.current = null
    }
  }, [finishActiveDrag])

  useEffect(() => {
    if (!isDragging) return

    const finishFromWindow = () => finishActiveDrag()
    const finishFromPointer = (event: globalThis.PointerEvent) => finishActiveDrag(event.pointerId)

    window.addEventListener('pointerup', finishFromPointer, true)
    window.addEventListener('pointercancel', finishFromPointer, true)
    window.addEventListener('mouseup', finishFromWindow, true)
    window.addEventListener('blur', finishFromWindow)

    return () => {
      window.removeEventListener('pointerup', finishFromPointer, true)
      window.removeEventListener('pointercancel', finishFromPointer, true)
      window.removeEventListener('mouseup', finishFromWindow, true)
      window.removeEventListener('blur', finishFromWindow)
    }
  }, [finishActiveDrag, isDragging])

  const handlePointerDown = (event: PointerEvent<HTMLDivElement>) => {
    if (!allowHorizontalDrag || activeDragRef.current || event.button !== 0 || isDragIgnoredTarget(event.target)) return
    dragCandidateRef.current = {
      pointerId: event.pointerId,
      startX: event.clientX,
      startY: event.clientY,
    }
  }

  const handlePointerMove = (event: PointerEvent<HTMLDivElement>) => {
    if (activeDragRef.current?.pointerId === event.pointerId) {
      event.preventDefault()
      event.stopPropagation()
      return
    }

    const candidate = dragCandidateRef.current
    if (!candidate || candidate.pointerId !== event.pointerId) return
    const movedX = event.clientX - candidate.startX
    const movedY = event.clientY - candidate.startY
    if (Math.hypot(movedX, movedY) < DRAG_START_THRESHOLD_PX) return

    event.preventDefault()
    event.stopPropagation()
    if (expandTimerRef.current) {
      clearTimeout(expandTimerRef.current)
      expandTimerRef.current = undefined
    }
    dragCandidateRef.current = null
    const { pointerId, pointerType, currentTarget: captureTarget } = event
    const pendingEnd = pendingDragEndRef.current
    const start = async () => {
      const pendingResizes = isWindowsPlatform() ? inFlightNativeHostResizesRef.current.values() : []
      // An already-dispatched frame write can overwrite the position even after dragging starts.
      await Promise.allSettled([pendingEnd, dragStopListenerReadyRef.current, ...pendingResizes])
      if (activeDragRef.current !== gesture) return null
      const { width, height } = hostHitboxSizeRef.current
      const { panelHorizontalOffset, displayMonitor } = useConfigStore.getState()
      return startNotchDrag(panelHorizontalOffset, width, height, displayMonitor, pointerType === 'mouse')
    }
    const gesture: NotchDragGesture = {
      pointerId,
      captureTarget,
      started: start().catch(() => null),
    }
    activeDragRef.current = gesture
    captureTarget.setPointerCapture?.(pointerId)
    setIsDragging(true)
    void gesture.started.then((gestureId) => {
      if (gestureId == null && activeDragRef.current === gesture) {
        finishActiveDrag(pointerId)
      }
    })
  }

  const finishPointerDrag = (event: PointerEvent<HTMLDivElement>) => {
    if (dragCandidateRef.current?.pointerId === event.pointerId) {
      dragCandidateRef.current = null
      if (event.currentTarget.hasPointerCapture?.(event.pointerId)) {
        event.currentTarget.releasePointerCapture(event.pointerId)
      }
    }
    if (activeDragRef.current?.pointerId !== event.pointerId) return
    event.preventDefault()
    finishActiveDrag(event.pointerId)
  }

  return (
    <div
      className="notch-container"
      style={{
        '--notch-host-width': `${hostHitboxSize.width}px`,
        '--notch-host-height': `${hostHitboxSize.height}px`,
        '--notch-hitbox-width': `${hitboxWidth}px`,
        '--notch-hitbox-height': `${hitboxHeight}px`,
        '--notch-hitbox-pad-x': `${hitboxPadX}px`,
        pointerEvents: !islandEnabled ? 'none' : undefined,
      } as CSSProperties}
    >
      <div
        ref={hitboxRef}
        className="notch-hitbox"
        data-island-hidden={islandHidden ? 'true' : 'false'}
        onPointerEnter={() => handleMouseEnter('dom')}
        onPointerDownCapture={handleHitboxPointerDown}
        onPointerLeave={handleMouseLeave}
      >
        <motion.div
          className="notch-panel"
          data-island-state={renderedVisualState}
          data-dragging={isDragging ? 'true' : 'false'}
          role="region"
          aria-label="AgentBro"
          aria-expanded={effectivePanelState !== 'collapsed'}
          initial={false}
          animate={{
            ...(!windowsIsland && renderedGeometry),
            x: shellX,
            opacity: layoutPreview || !islandHidden ? 1 : 0,
          }}
          transition={panelTransition}
          onPointerDown={handlePointerDown}
          onPointerMove={handlePointerMove}
          onPointerUp={finishPointerDrag}
          onPointerCancel={finishPointerDrag}
          onContextMenu={(event) => {
            if (allowHorizontalDrag) event.preventDefault()
          }}
          style={{
            // Set the clipping bounds before WebView2 exposes the newly mounted controls.
            ...(windowsIsland && renderedGeometry),
            display: isPetMode ? 'none' : undefined,
            overflow: 'hidden',
            cursor: allowHorizontalDrag ? (isDragging ? 'grabbing' : 'grab') : 'default',
            paddingInline: shellSideExtension,
          } as CSSProperties}
        >
          {allowHorizontalDrag && (
            <div
              aria-hidden="true"
              className="notch-panel__drag-handle"
              data-testid="notch-drag-handle"
            />
          )}
          {isPetMode ? (
            null
          ) : (
            <>
              <Confetti trigger={confettiEnabled && activeOverlay?.type === 'completion'} />
              <PixelCursor priority={activePriority} visible={pixelCursorEnabled && panelState !== 'collapsed'} />

              {!hasBlockingOverlayContent && !feedbackPresentationOpen && (
                <CollapsedBar
                  sessions={displayedSessions}
                  panelState={preparingOpen ? 'collapsed' : effectivePanelState}
                  rateLimits={rateLimits}
                  usageSnapshots={usageSnapshots}
                  onCollapse={handleCollapse}
                  isMicro={isMicro}
                  focusFilteredEmpty={focusFilteredEmpty}
                />
              )}

              {showUpdateBanner && updateAvailableVersion && !preparingOpen && !hasBlockingOverlayContent && !feedbackPresentationOpen && effectivePanelState !== 'collapsed' && (
                <UpdateBanner version={updateAvailableVersion} />
              )}

              <AnimatePresence mode="wait">
                {!preparingOpen && hasBlockingOverlayContent && activeOverlay && (
                  <IslandLayer
                    key={`alert-${activeOverlay.id}`}
                    className="notch-panel__alert-content"
                    data-blocking-overlay-id={activeOverlay.id}
                    data-overlay-type={activeOverlay.type}
                    initial={{ opacity: 0 }}
                    animate={{ opacity: 1 }}
                    exit={{ opacity: 0 }}
                    transition={scaledContentTransition}
                  >
                    <OverlayRenderer
                      overlay={activeOverlay}
                      onDismiss={() => dismissOverlay(activeOverlay.id)}
                      onShowSessions={showBlockingOverlayAsSessionList}
                      onDraftStateChange={setHasInputDraft}
                      sessionCount={displayedSessions.length}
                    />
                  </IslandLayer>
                )}

                {!preparingOpen && layoutPreview && (previewMode === 'expanded' || previewMode === 'completion') && (
                  <motion.div
                    key={`layout-preview-${previewMode}`}
                    initial={{ opacity: 0 }}
                    animate={{ opacity: 1 }}
                    exit={{ opacity: 0 }}
                    transition={scaledContentTransition}
                  >
                    <LayoutPreviewBody mode={previewMode} contentFontSize={layoutPreview.contentFontSize} />
                  </motion.div>
                )}

                {!preparingOpen && feedbackPresentationOpen && activeOverlay && (
                  <IslandLayer
                    key={`feedback-${activeOverlay.id}`}
                    className="notch-panel__feedback-content"
                    initial={{ opacity: 0 }}
                    animate={{ opacity: 1 }}
                    exit={{ opacity: 0 }}
                    transition={scaledContentTransition}
                    onMouseEnter={() => { nativeHoverInsideRef.current = true }}
                    onMouseLeave={handleMouseLeave}
                  >
                    <OverlayRenderer
                      overlay={activeOverlay}
                      onDismiss={() => dismissNonBlockingOverlay(activeOverlay.id, { collapse: true })}
                      onShowSessions={showBlockingOverlayAsSessionList}
                      onDraftStateChange={setHasInputDraft}
                      sessionCount={displayedSessions.length}
                    />
                  </IslandLayer>
                )}

                {/* Base layer: session list */}
                {!preparingOpen && !layoutPreview && !hasBlockingOverlayContent && !feedbackPresentationOpen && panelState === 'hover' && (
                  <IslandLayer
                    ref={setHoverContentNode}
                    key="hover"
                    className="notch-panel__hover-content"
                    data-testid="notch-hover-content"
                    initial={{ opacity: 0 }}
                    animate={{ opacity: 1 }}
                    exit={{ opacity: 0 }}
                    transition={scaledContentTransition}
                  >
                    <HoverList
                      sessions={displayedSessions}
                      onSessionClick={handleSessionClick}
                      onSubagentClick={handleSubagentClick}
                      onInputDraftStateChange={setHasInputDraft}
                      onJumpToTerminal={(id) => {
                        setNotchFocusable(false).catch(() => {})
                        jumpToTerminal(id).catch((error) => console.warn('[notch] jumpToTerminal:', error))
                      }}
                      focusFilteredEmpty={focusFilteredEmpty}
                      restoreFocusTo={navigationFocus?.view === 'list' ? navigationFocus.sessionId : undefined}
                      onFocusRestored={clearNavigationFocus}
                    />
                  </IslandLayer>
                )}

                {/* Base layer: detail view */}
                {!preparingOpen && !layoutPreview && !hasBlockingOverlayContent && !feedbackPresentationOpen && panelState === 'expanded' && (
                  <IslandLayer
                    key="expanded"
                    className="notch-panel__detail-content"
                    initial={{ opacity: 0 }}
                    animate={{ opacity: 1 }}
                    exit={{ opacity: 0 }}
                    transition={scaledContentTransition}
                  >
                    <ChatView
                      focusBack={navigationFocus?.view === 'detail' && navigationFocus.sessionId === activeSession?.id}
                      onFocusRestored={clearNavigationFocus}
                      initialSubagentId={pendingSubagentOpen?.sessionId === useSessionStore.getState().activeSessionId ? pendingSubagentOpen.agentId : undefined}
                      onInitialSubagentHandled={() => setPendingSubagentOpen(null)}
                      onInputDraftStateChange={setHasInputDraft}
                      onBack={returnToSessionList}
                    />
                  </IslandLayer>
                )}
              </AnimatePresence>

              {!preparingOpen && !layoutPreview && activeOverlay && isNonBlockingOverlay(activeOverlay) && effectivePanelState !== 'collapsed' && !feedbackPresentationOpen && (
                <button
                  type="button"
                  className="notch-panel__outside-dismiss"
                  data-testid="notch-outside-dismiss"
                  aria-label="Dismiss feedback"
                  onMouseDown={(event) => {
                    event.preventDefault()
                    dismissOverlay(activeOverlay.id)
                  }}
                />
              )}

              {/* Overlay layer — renders on top of base layer */}
              <AnimatePresence>
                {!preparingOpen && !layoutPreview && activeOverlay && isNonBlockingOverlay(activeOverlay) && effectivePanelState !== 'collapsed' && !feedbackPresentationOpen && (
                  <IslandLayer
                    key={`overlay-${activeOverlay.id}`}
                    className="notch-panel__overlay"
                    initial={{ opacity: 0 }}
                    animate={{ opacity: 1 }}
                    exit={{ opacity: 0 }}
                    transition={scaledContentTransition}
                  >
                    <OverlayRenderer
                      overlay={activeOverlay}
                      onDismiss={() => dismissOverlay(activeOverlay.id)}
                      onShowSessions={showBlockingOverlayAsSessionList}
                      onDraftStateChange={setHasInputDraft}
                      sessionCount={displayedSessions.length}
                    />
                  </IslandLayer>
                )}
              </AnimatePresence>
            </>
          )}
        </motion.div>
      </div>
    </div>
  )
}
