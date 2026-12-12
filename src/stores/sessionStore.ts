/* AgentBro — Session State Management (Zustand) */
import { create, type StoreApi, type UseBoundStore } from 'zustand'
import { useConfigStore } from './configStore'
import type { AgentEvent, AskQuestion, BaseLayer, ChatHistoryMeta, ChatMessage, OverlayItem, PanelState, PermissionRequest, RateLimitInfo, SessionState } from '../types/agent'
import { OVERLAY_PRIORITY } from '../types/agent'
import { isQuietHours } from '../utils/quietHours'
import { isSessionPastDisplayTimeout, timestampToMs } from '../utils/sessionDisplay'
import { sessionMatchesLegacyCwdExclusion, sessionMatchesSilenceRule } from '../utils/sessionSilence'
import { isCodexTitleMetadata } from '../utils/codexMetadata'
import { respondAutoApprove, respondPermission, respondPlan, respondQuestion, sendMessage, saveSessions as saveSessionsToBackend } from '../services/tauriApi'

// Debounce helper
function debounce<T extends (...args: Parameters<T>) => void>(fn: T, ms: number): T {
  let timeoutId: ReturnType<typeof setTimeout> | null = null
  return ((...args: Parameters<T>) => {
    if (timeoutId) clearTimeout(timeoutId)
    timeoutId = setTimeout(() => fn(...args), ms)
  }) as T
}

// Debounced save (1000ms to avoid excessive writes)
const saveSessionsDebounced = debounce(() => {
  const sessions = useSessionStore.getState().sessionList
  saveSessionsToBackend(sessions).catch((err) => console.warn('Failed to persist sessions:', err))
}, 1000)

const muteTimers = new Map<string, ReturnType<typeof setTimeout>>()

type PermissionIdentity = Pick<PermissionRequest, 'toolUseId' | 'toolName'> & { toolInput?: unknown }
type PermissionReply = { permission: PermissionIdentity | undefined; error?: string }
export type QuestionIdentity = Pick<AskQuestion, 'question' | 'toolUseId' | 'multiSelect' | 'questions'> & {
  options: Array<string | { label: string }>
}
export type QuestionAnswers = Record<number, { selected: number[]; text: string }>
type QuestionDraft = { key: string; answers: QuestionAnswers }
type QuestionReply = { question: QuestionIdentity; error?: string }
export type PlanIdentity = Pick<SessionState, 'planRequestId' | 'planTitle' | 'planContent'>
type PlanReply = { plan: PlanIdentity; error?: string }
type PlanDraft = { plan: PlanIdentity; feedback: string; comments: Record<number, string> }
type FollowUpDraft = { draft?: { text: string }; sending?: symbol; error?: string }
type InteractionKind = 'permission' | 'question' | 'plan'
type AcknowledgedIds = Partial<Record<InteractionKind, readonly string[]>>
const MAX_ACKNOWLEDGED_IDS_PER_KIND = 16

interface SessionStore {
  sessions: Record<string, SessionState>
  acknowledgedInteractionIds: ReadonlyMap<string, AcknowledgedIds>
  permissionReplies: ReadonlyMap<string, PermissionReply>
  questionReplies: ReadonlyMap<string, QuestionReply>
  planReplies: ReadonlyMap<string, PlanReply>
  questionDrafts: ReadonlyMap<string, QuestionDraft>
  planDrafts: ReadonlyMap<string, PlanDraft>
  followUpDrafts: ReadonlyMap<string, FollowUpDraft>
  sessionList: SessionState[]
  activeSessionId: string | null
  panelState: PanelState
  rateLimits?: RateLimitInfo
  usageSnapshots: Record<string, RateLimitInfo>
  islandActionError: 'notch.jumpFailed' | 'settings.soundSaveFailed' | null
  hookNotification: 'restored' | 'rate_limited' | null
  // Layered state machine
  baseLayer: BaseLayer
  overlayQueue: OverlayItem[]
  activeOverlay: OverlayItem | null
  // Session mute
  mutedSessions: Record<string, number>  // sessionId → mute expiry timestamp
  wakeSilencedUntil: number
  // App-level capability flags pulled from the Rust backend.
  codexAppServerLive: boolean
  // actions
  updateSession: (event: AgentEvent) => void
  setActiveSession: (id: string | null) => void
  setPanelState: (state: PanelState) => void
  setBaseLayer: (layer: BaseLayer) => void
  pushOverlay: (item: OverlayItem) => void
  dismissOverlay: (id: string) => void
  clearSessionOverlays: (sessionId: string) => void
  removeSession: (id: string) => void
  replaceAllSessions: (sessions: SessionState[], options?: { suppressed?: boolean }) => void
  setChatHistory: (sessionId: string, messages: ChatMessage[], meta?: ChatHistoryMeta) => void
  prependChatHistory: (sessionId: string, messages: ChatMessage[], meta?: ChatHistoryMeta) => void
  clearPermission: (sessionId: string, permission?: PermissionIdentity) => void
  clearQuestion: (sessionId: string, question: QuestionIdentity) => void
  clearPlan: (sessionId: string, plan: PlanIdentity) => void
  setRateLimits: (limits: RateLimitInfo) => void
  setUsageSnapshots: (limits: RateLimitInfo[]) => void
  setHookNotification: (notification: 'restored' | 'rate_limited' | null) => void
  applyIdleTimeout: (now?: number) => void
  muteSession: (id: string, durationMs?: number) => void
  unmuteSession: (id: string) => void
  isSessionMuted: (id: string) => boolean
  setWakeSilencedUntil: (timestamp: number) => void
  isWakeSilenced: () => boolean
  setCodexAppServerLive: (live: boolean) => void
  // Follow-focus
  focusedTerminal: string | null
  setFocusedTerminal: (name: string | null) => void
}

function toList(sessions: Record<string, SessionState>, now = Date.now()): SessionState[] {
  return Object.values(sessions).filter((session) => isDisplayableSession(session, now))
}

function rememberAcknowledgedId(
  history: SessionStore['acknowledgedInteractionIds'],
  sessionId: string,
  kind: InteractionKind,
  requestId: string | undefined,
) {
  if (!requestId) return history
  const acknowledged = history.get(sessionId)
  const ids = acknowledged?.[kind] ?? []
  if (ids.includes(requestId)) return history
  return new Map(history).set(sessionId, {
    ...acknowledged,
    [kind]: [...ids, requestId].slice(-MAX_ACKNOWLEDGED_IDS_PER_KIND),
  })
}

function isWaitingPhase(phase: SessionState['phase']) {
  return phase === 'waiting_approval' || phase === 'waiting_input'
}

function reconcileWaitingPhase(session: SessionState, fallback: SessionState['phase'] = 'processing'): SessionState {
  if (!isWaitingPhase(session.phase)) return session
  const hasApproval = Boolean(session.pendingPermission || session.planRequestId || session.planTitle || session.planContent)
  const hasQuestion = Boolean(session.pendingQuestion || session.permissionInHostApp)
  if (session.phase === 'waiting_approval' ? hasApproval : hasQuestion) return session
  const phase = hasApproval ? 'waiting_approval' : hasQuestion ? 'waiting_input' : fallback
  return { ...session, phase, unattendedSince: isWaitingPhase(phase) ? session.unattendedSince : undefined }
}

function reconcileAcknowledgedInteractions(
  incoming: SessionState,
  existing: SessionState | undefined,
  acknowledged: AcknowledgedIds | undefined,
): SessionState {
  if (!acknowledged) return incoming
  const permission = incoming.pendingPermission?.toolUseId
  const question = incoming.pendingQuestion?.toolUseId
  const plan = incoming.planRequestId
  const stalePermission = permission && acknowledged.permission?.includes(permission)
  const staleQuestion = question && acknowledged.question?.includes(question)
  const stalePlan = plan && acknowledged.plan?.includes(plan)
  if (!stalePermission && !staleQuestion && !stalePlan) return incoming

  const next = { ...incoming }
  if (stalePermission) next.pendingPermission = existing?.pendingPermission
  if (staleQuestion) next.pendingQuestion = existing?.pendingQuestion
  if (stalePlan) {
    next.planRequestId = existing?.planRequestId
    next.planTitle = existing?.planTitle
    next.planContent = existing?.planContent
    next.planPermissions = existing?.planPermissions
  }
  const fallback = existing && !isWaitingPhase(existing.phase) ? existing.phase : 'processing'
  return reconcileWaitingPhase(next, fallback)
}

function samePermission(first: PermissionIdentity | undefined, second: PermissionIdentity | undefined): boolean {
  if (!first || !second) return first === second
  if (first.toolUseId || second.toolUseId) return first.toolUseId === second.toolUseId
  return first.toolName === second.toolName && first.toolInput === second.toolInput
}

function isCurrentPermission(session: SessionState | undefined, permission: PermissionIdentity | undefined): boolean {
  return Boolean(session && samePermission(session.pendingPermission, permission)
    && (permission || (session.phase === 'waiting_approval' && !session.planRequestId && !session.planTitle && !session.planContent)))
}

function retainPermissionReplies(replies: SessionStore['permissionReplies'], sessions: SessionStore['sessions']) {
  if (!replies.size) return replies
  const remaining = [...replies].filter(([id, reply]) => isCurrentPermission(sessions[id], reply.permission))
  return remaining.length === replies.size ? replies : new Map(remaining)
}

export function getPermissionReply(state: SessionStore, sessionId: string, permission: PermissionIdentity | undefined) {
  const reply = state.permissionReplies.get(sessionId)
  return reply && samePermission(reply.permission, permission) && isCurrentPermission(state.sessions[sessionId], permission)
    ? reply
    : undefined
}

export async function answerDisplayedPermission(
  sessionId: string,
  permission: PermissionIdentity | undefined,
  allowed: boolean | 'auto',
  always?: boolean,
): Promise<boolean> {
  const state = useSessionStore.getState()
  if (!isCurrentPermission(state.sessions[sessionId], permission)) return false
  const previous = getPermissionReply(state, sessionId, permission)
  if (previous && previous.error === undefined) return false
  const reply: PermissionReply = { permission }
  useSessionStore.setState({ permissionReplies: new Map(state.permissionReplies).set(sessionId, reply) })
  try {
    if (allowed === 'auto') await respondAutoApprove(sessionId, permission?.toolUseId)
    else await respondPermission(sessionId, allowed, always, permission?.toolUseId)
    useSessionStore.getState().clearPermission(sessionId, permission)
    return true
  } catch (error) {
    useSessionStore.setState((current) => {
      if (current.permissionReplies.get(sessionId) !== reply || !isCurrentPermission(current.sessions[sessionId], permission)) return current
      return { permissionReplies: new Map(current.permissionReplies).set(sessionId, {
        permission,
        error: error instanceof Error ? error.message : String(error),
      }) }
    })
    return false
  } finally {
    useSessionStore.setState((current) => {
      if (current.permissionReplies.get(sessionId) !== reply) return current
      const permissionReplies = new Map(current.permissionReplies)
      permissionReplies.delete(sessionId)
      return { permissionReplies }
    })
  }
}

export function questionKey(question: QuestionIdentity): string {
  return question.toolUseId || JSON.stringify([
    question.question,
    (question.options ?? []).map((option) => typeof option === 'string' ? option : option.label),
    Boolean(question.multiSelect),
    (question.questions ?? []).map((item) => [
      item.id ?? null, item.question, item.options.map((option) => option.label), Boolean(item.multiSelect),
    ]),
  ])
}

function sameQuestion(first: QuestionIdentity | undefined, second: QuestionIdentity | undefined): boolean {
  if (!first || !second) return first === second
  if (first.toolUseId || second.toolUseId) return first.toolUseId === second.toolUseId
  return questionKey(first) === questionKey(second)
}

function questionDraftKey(question: AskQuestion) {
  return JSON.stringify([
    question.toolUseId, question.question, question.header, question.options, question.descriptions,
    question.multiSelect, question.questions, question.source, question.responseMode,
  ])
}

function retainQuestionDrafts(drafts: SessionStore['questionDrafts'], sessions: SessionStore['sessions']) {
  if (!drafts.size) return drafts
  const remaining = [...drafts].filter(([id, draft]) => {
    const question = sessions[id]?.pendingQuestion
    return question && draft.key === questionDraftKey(question)
  })
  return remaining.length === drafts.size ? drafts : new Map(remaining)
}

export function setQuestionDraft(sessionId: string, question: AskQuestion, answers: QuestionAnswers) {
  useSessionStore.setState(state => {
    const current = state.sessions[sessionId]?.pendingQuestion
    const key = questionDraftKey(question)
    if (!current || (question !== current && key !== questionDraftKey(current))) return state
    const questionDrafts = new Map(state.questionDrafts)
    if (Object.values(answers).some(answer => answer.text || answer.selected.length)) {
      questionDrafts.set(sessionId, { key, answers })
    } else {
      questionDrafts.delete(sessionId)
    }
    return { questionDrafts }
  })
}

export function questionReplyError(state: SessionStore, sessionId: string, question: QuestionIdentity | undefined) {
  const reply = state.questionReplies.get(sessionId)
  return reply && sameQuestion(reply.question, question) ? reply.error : undefined
}

export async function answerDisplayedQuestion(sessionId: string, question: QuestionIdentity | undefined, answer: string): Promise<boolean> {
  const state = useSessionStore.getState()
  if (!question || !sameQuestion(question, state.sessions[sessionId]?.pendingQuestion)) return false
  const previous = state.questionReplies.get(sessionId)
  if (previous && !previous.error && sameQuestion(previous.question, question)) return false
  const reply: QuestionReply = { question }
  useSessionStore.setState({ questionReplies: new Map(state.questionReplies).set(sessionId, reply) })
  try {
    if (question.toolUseId) await respondQuestion(sessionId, answer, question.toolUseId)
    else await respondQuestion(sessionId, answer)
    useSessionStore.getState().clearQuestion(sessionId, question)
    return true
  } catch (error) {
    useSessionStore.setState((current) => {
      if (current.questionReplies.get(sessionId) !== reply
        || !sameQuestion(question, current.sessions[sessionId]?.pendingQuestion)) return current
      return { questionReplies: new Map(current.questionReplies).set(sessionId, {
        question,
        error: (error instanceof Error ? error.message : String(error)) || 'The answer could not be sent.',
      }) }
    })
    return false
  } finally {
    useSessionStore.setState((current) => {
      if (current.questionReplies.get(sessionId) !== reply) return current
      const questionReplies = new Map(current.questionReplies)
      questionReplies.delete(sessionId)
      return { questionReplies }
    })
  }
}

export function planKey(plan: PlanIdentity): string {
  return plan.planRequestId || JSON.stringify([plan.planTitle ?? '', plan.planContent ?? ''])
}

function samePlan(first: PlanIdentity | undefined, second: PlanIdentity | undefined): boolean {
  if (!first || !second || (!second.planTitle && !second.planContent && !second.planRequestId)) return false
  if (first.planRequestId || second.planRequestId) {
    return first.planRequestId === second.planRequestId && (first.planContent ?? '') === (second.planContent ?? '')
  }
  return planKey(first) === planKey(second)
}

function retainPlanDrafts(drafts: SessionStore['planDrafts'], sessions: SessionStore['sessions']) {
  if (!drafts.size) return drafts
  const remaining = [...drafts].filter(([id, draft]) => samePlan(draft.plan, sessions[id]))
  return remaining.length === drafts.size ? drafts : new Map(remaining)
}

export function getPlanDraft(state: SessionStore, sessionId: string, plan: PlanIdentity) {
  const draft = state.planDrafts.get(sessionId)
  return draft && samePlan(draft.plan, plan) ? draft : undefined
}

export function setPlanDraft(sessionId: string, plan: PlanIdentity, update: Partial<Pick<PlanDraft, 'feedback' | 'comments'>>) {
  useSessionStore.setState((state) => {
    if (!samePlan(plan, state.sessions[sessionId])) return state
    const { planTitle, planContent, planRequestId } = plan
    const draft = getPlanDraft(state, sessionId, plan) ?? {
      plan: { planTitle, planContent, planRequestId }, feedback: '', comments: {},
    }
    const next = { ...draft, ...update }
    const planDrafts = new Map(state.planDrafts)
    if (next.feedback || Object.keys(next.comments).length) planDrafts.set(sessionId, next)
    else planDrafts.delete(sessionId)
    return { planDrafts }
  })
}

export function planReplyError(state: SessionStore, sessionId: string, plan: PlanIdentity) {
  const reply = state.planReplies.get(sessionId)
  return reply && samePlan(reply.plan, plan) ? reply.error : undefined
}

export async function answerDisplayedPlan(
  sessionId: string,
  plan: PlanIdentity,
  mode: Parameters<typeof respondPlan>[1],
  message?: string,
): Promise<boolean> {
  const state = useSessionStore.getState()
  if (!samePlan(plan, state.sessions[sessionId])) return false
  const previous = state.planReplies.get(sessionId)
  if (previous && !previous.error && samePlan(previous.plan, plan)) return false
  const reply: PlanReply = { plan }
  useSessionStore.setState({ planReplies: new Map(state.planReplies).set(sessionId, reply) })
  try {
    await respondPlan(sessionId, mode, message, plan.planRequestId)
    useSessionStore.getState().clearPlan(sessionId, plan)
    return true
  } catch (error) {
    useSessionStore.setState((current) => {
      if (current.planReplies.get(sessionId) !== reply || !samePlan(plan, current.sessions[sessionId])) return current
      return { planReplies: new Map(current.planReplies).set(sessionId, {
        plan,
        error: (error instanceof Error ? error.message : String(error)) || 'The plan decision could not be sent.',
      }) }
    })
    return false
  } finally {
    useSessionStore.setState((current) => {
      if (current.planReplies.get(sessionId) !== reply) return current
      const planReplies = new Map(current.planReplies)
      planReplies.delete(sessionId)
      return { planReplies }
    })
  }
}

function updateFollowUpDraft(sessionId: string, update: (current: FollowUpDraft) => FollowUpDraft) {
  useSessionStore.setState((state) => {
    const current = state.followUpDrafts.get(sessionId) ?? {}
    const next = update(current)
    if (next === current) return state
    const followUpDrafts = new Map(state.followUpDrafts)
    if (next.draft || next.sending || next.error !== undefined) followUpDrafts.set(sessionId, next)
    else followUpDrafts.delete(sessionId)
    return { followUpDrafts }
  })
}

export function setFollowUpDraft(sessionId: string, text: string) {
  updateFollowUpDraft(sessionId, (current) => ({ ...current, draft: text ? { text } : undefined }))
}

export function dismissFollowUpError(sessionId: string) {
  updateFollowUpDraft(sessionId, (current) => ({ ...current, error: undefined }))
}

export async function sendDisplayedFollowUp(sessionId: string, text: string) {
  const state = useSessionStore.getState()
  const session = state.sessions[sessionId]
  const { draft, sending } = state.followUpDrafts.get(sessionId) ?? {}
  if (state.activeSessionId !== sessionId || !session || hasPendingInteraction(session)
    || sending || !text.trim() || draft?.text !== text) return

  const request = Symbol()
  updateFollowUpDraft(sessionId, (current) => ({ ...current, sending: request, error: undefined }))
  try {
    await sendMessage(sessionId, text)
    const current = useSessionStore.getState()
    if (current.followUpDrafts.get(sessionId)?.sending !== request) return
    updateFollowUpDraft(sessionId, (entry) => ({ draft: entry.draft === draft ? undefined : entry.draft }))
    const latest = current.sessions[sessionId]
    if (latest && !hasPendingInteraction(latest)) {
      current.updateSession({ type: 'user_message', sessionId, content: text })
    }
  } catch (error) {
    updateFollowUpDraft(sessionId, (current) => current.sending === request
      ? { ...current, sending: undefined, error: (error instanceof Error ? error.message : String(error)) }
      : current)
  }
}

function retainFollowUpDrafts(drafts: SessionStore['followUpDrafts'], sessions: SessionStore['sessions']) {
  if (!drafts.size) return drafts
  const remaining = [...drafts].filter(([id]) => Object.hasOwn(sessions, id))
  return remaining.length === drafts.size ? drafts : new Map(remaining)
}

function hasPendingInteraction(session: SessionState): boolean {
  return Boolean(session.pendingPermission || session.pendingQuestion || session.planTitle || session.planContent)
}

function clearPendingInteraction(session: SessionState): SessionState {
  return {
    ...session,
    pendingPermission: undefined,
    pendingQuestion: undefined,
    planRequestId: undefined,
    planTitle: undefined,
    planContent: undefined,
    planPermissions: undefined,
    unattendedSince: undefined,
  }
}

function clearBlockingOverlaysForSession(queue: OverlayItem[], sessionId: string): OverlayItem[] {
  return queue.filter((overlay) => !(
    overlay.sessionId === sessionId
    && (overlay.type === 'permission' || overlay.type === 'question' || overlay.type === 'plan')
  ))
}

function isRemoteSession(session: SessionState | undefined | null): boolean {
  return Boolean(session?.remoteHostId || session?.remoteHostName)
}

function isNonBlockingOverlayType(type: OverlayItem['type']): boolean {
  return type === 'response' || type === 'completion' || type === 'compacting'
}

function mergeLocalUserMessages(remoteMessages: ChatMessage[], localMessages: ChatMessage[]): ChatMessage[] {
  const merged = [...remoteMessages]
  const remoteUserKeys = new Set(
    remoteMessages
      .filter((message): message is Extract<ChatMessage, { role: 'user' }> => message.role === 'user')
      .map((message) => normalizedPromptText(message.content)),
  )
  const latestRemoteTimestamp = remoteMessages.reduce((latest, message) => Math.max(latest, message.timestamp || 0), 0)

  for (const message of localMessages) {
    if (message.role !== 'user' || !message.optimistic) continue
    const key = normalizedPromptText(message.content)
    if (!key || remoteUserKeys.has(key)) continue
    if (latestRemoteTimestamp > 0 && message.timestamp < latestRemoteTimestamp) continue
    merged.push(message)
    remoteUserKeys.add(key)
  }

  return merged
}

function hasSessionContent(session: SessionState): boolean {
  const meaningfulText = (text: string | undefined | null) => Boolean((text || '').trim() && !isCodexTitleMetadata(text))

  return Boolean(
    meaningfulText(session.lastUserMessage)
    || meaningfulText(session.sessionTitle)
    || session.pendingPermission
    || session.pendingQuestion
    || session.planTitle
    || session.planContent
    || meaningfulText(session.responseText)
    || meaningfulText(session.description)
    || session.lastToolName
    || session.statusLineText
    || session.contextWindow
    || session.rateLimits
    || session.subagents.length > 0
    || session.activeTools.length > 0
    || (session.tasks && session.tasks.length > 0)
    || session.tokens.input > 0
    || session.tokens.output > 0
    || session.tokens.cacheRead > 0
    || session.tokens.cacheCreate > 0
  )
}

function isCodexAppPlaceholder(session: SessionState): boolean {
  const terminal = session.terminal || ''
  const bundle = session.termBundleId || ''
  return session.agentType === 'codex' && (
    terminal.toLowerCase().includes('codex')
    || bundle.toLowerCase().includes('codex')
    || session.project === 'free-chat'
  )
}

function isProbeSession(session: SessionState): boolean {
  const fields = [
    session.project,
    session.sessionTitle,
    session.lastUserMessage,
    session.cwd,
    session.description,
  ]
  const normalized = fields
    .filter(Boolean)
    .join(' ')
    .trim()
    .replace(/[\s_-]+/g, '')
    .toLowerCase()

  if (!normalized) return false
  return normalized.includes('claudeprobe')
    || normalized.includes('healthcheck')
    || /\bprobe\b/i.test(fields.filter(Boolean).join(' '))
}

function isDisplayableSession(session: SessionState, now = Date.now()): boolean {
  if (isProbeSession(session)) {
    return false
  }
  if (session.phase === 'waiting_approval' || session.phase === 'waiting_input' || session.phase === 'error' || hasPendingInteraction(session)) {
    return true
  }
  if (session.phase === 'done' && (sessionEndedText(session.responseText) || sessionEndedText(session.description))) {
    return false
  }
  if (isInternalCodexPromptSession(session)) {
    return false
  }
  if (isCodexTitleMetadataOnlySession(session)) {
    return false
  }
  const config = useConfigStore.getState()
  if (
    config.sessionSilenceRules.some((rule) => sessionMatchesSilenceRule(session, rule))
    || sessionMatchesLegacyCwdExclusion(session, config.excludedHookCwdSubstrings)
  ) {
    return false
  }
  if (isCodexAppPlaceholder(session) && !hasSessionContent(session)) {
    return false
  }
  if (isSessionPastDisplayTimeout(session, config.sessionTimeoutMinutes, now)) {
    return false
  }
  return true
}

const INTERNAL_CODEX_PROMPT_PREFIXES = [
  '<environment_context>',
  'you are a helpful assistant. you will be presented with a user prompt',
  'you are codex, a coding agent',
  'you are an ai assistant accessed via an api',
]

function normalizedPromptText(text: string | undefined | null): string {
  return (text || '').trim().replace(/\s+/g, ' ').toLowerCase()
}

function isInternalCodexPromptText(text: string | undefined | null): boolean {
  const normalized = normalizedPromptText(text)
  if (!normalized) return false
  return INTERNAL_CODEX_PROMPT_PREFIXES.some((prefix) => normalized.startsWith(prefix))
}

function isInternalCodexPromptSession(session: SessionState): boolean {
  if (session.agentType !== 'codex') return false
  if (session.pendingPermission || session.pendingQuestion || session.planTitle || session.planContent) return false
  if (!isInternalCodexPromptText(session.sessionTitle) && !isInternalCodexPromptText(session.lastUserMessage)) return false
  if (usefulCompletionText(session.responseText) || usefulCompletionText(session.description)) return false
  return true
}

function isCodexTitleMetadataOnlySession(session: SessionState): boolean {
  if (session.agentType !== 'codex') return false
  if (session.pendingPermission || session.pendingQuestion || session.planTitle || session.planContent) return false
  if (session.subagents.length > 0 || session.activeTools.length > 0 || (session.tasks && session.tasks.length > 0)) return false

  const texts = [
    session.sessionTitle,
    session.lastUserMessage,
    session.responseText,
    session.description,
  ].map((text) => (text || '').trim()).filter(Boolean)

  if (!texts.some(isCodexTitleMetadata)) return false
  return texts.every((text) => (
    isCodexTitleMetadata(text)
    || isInternalCodexPromptText(text)
    || isGenericCompletionText(text)
  ))
}

function isGenericCompletionText(text: string | undefined | null): boolean {
  const normalized = (text || '')
    .trim()
    .replace(/[.!。！]+$/g, '')
    .toLowerCase()
  return normalized === ''
    || normalized === 'done'
    || normalized === 'task complete'
    || normalized === 'task completed'
    || normalized === 'session ended'
    || normalized === 'processing user input'
    || normalized.startsWith('processing user input:')
    || normalized === 'compacting context'
    || normalized.startsWith('compacting context')
    || normalized === 'compacting conversation'
    || normalized.startsWith('compacting conversation')
    || normalized === 'waiting for input'
}

function isCompactingContextText(text: string | undefined | null): boolean {
  const normalized = (text || '')
    .trim()
    .replace(/[.!。！]+$/g, '')
    .replace(/\s+/g, ' ')
    .toLowerCase()
  return normalized === 'compacting'
    || normalized === 'compacting context'
    || normalized.startsWith('compacting context')
    || normalized === 'compacting conversation'
    || normalized.startsWith('compacting conversation')
}

function usefulCompletionText(text: string | undefined | null): string | null {
  const trimmed = (text || '').trim()
  return trimmed && !isGenericCompletionText(trimmed) && !isCodexTitleMetadata(trimmed) ? trimmed : null
}

function sessionEndedText(text: string | undefined | null): string | null {
  const normalized = (text || '')
    .trim()
    .replace(/[.!。！]+$/g, '')
    .toLowerCase()
  return normalized === 'session ended' ? 'Session ended' : null
}

function getLastAssistantText(session: SessionState): string | null {
  for (let index = session.chatHistory.length - 1; index >= 0; index -= 1) {
    const message = session.chatHistory[index]
    if (message.role !== 'assistant') continue
    const text = usefulCompletionText(message.trailingContent) || usefulCompletionText(message.content)
    if (text) return text
  }
  return null
}

function deriveCompletionSummary(session: SessionState, incoming?: string): string {
  return sessionEndedText(incoming)
    || (session.phase === 'done' && (sessionEndedText(session.responseText) || sessionEndedText(session.description)))
    || usefulCompletionText(incoming)
    || usefulCompletionText(session.responseText)
    || getLastAssistantText(session)
    || usefulCompletionText(session.description)
    || 'Task completed'
}

function shouldSuppressCompletionOverlay(session: SessionState, incoming?: string): boolean {
  return Boolean(
    sessionEndedText(incoming)
    || sessionEndedText(session.responseText)
    || sessionEndedText(session.description)
    || isCodexTitleMetadata(incoming)
    || isCodexTitleMetadata(session.responseText)
    || isCodexTitleMetadata(session.description)
  )
}

function isActivityPhase(phase: SessionState['phase']): boolean {
  return phase === 'processing'
    || phase === 'compacting'
    || phase === 'waiting_input'
    || phase === 'waiting_approval'
}

function sessionActivityAnchor(session: SessionState, now: number): number {
  return timestampToMs(session.lastActivityAt)
    ?? timestampToMs(session.lastMainAgentAt)
    ?? timestampToMs(session.startedAt)
    ?? now
}

function isPastIdleTimeout(session: SessionState, timeoutMs: number, now: number): boolean {
  if (timeoutMs <= 0) return false
  if (session.phase !== 'ready' && session.phase !== 'processing' && session.phase !== 'compacting') return false
  if (session.activeTools.some((tool) => tool.status === 'running')) return false
  const lastActivityAt = timestampToMs(session.lastActivityAt ?? session.startedAt) ?? now
  return now - lastActivityAt > timeoutMs
}

function didBackendActivityChange(incoming: SessionState, existing?: SessionState): boolean {
  if (!existing) return true
  const passivePhaseRefresh = (incoming.phase === 'ready' && existing.phase === 'idle')
    || (incoming.phase === 'idle' && existing.phase === 'ready')
  return incoming.phase !== existing.phase
    && !passivePhaseRefresh
    || incoming.description !== existing.description
    || incoming.responseText !== existing.responseText
    || incoming.lastUserMessage !== existing.lastUserMessage
    || incoming.lastToolName !== existing.lastToolName
    || incoming.lastToolTarget !== existing.lastToolTarget
    || incoming.lastToolStatus !== existing.lastToolStatus
    || incoming.activeTools?.length !== existing.activeTools?.length
}

export const selectSessionList = (s: SessionStore) => s.sessionList
export const selectActiveSession = (s: SessionStore): SessionState | undefined =>
  s.activeSessionId ? s.sessions[s.activeSessionId] : undefined
export const selectPanelState = (s: SessionStore) => s.panelState
export const selectActiveSessionId = (s: SessionStore) => s.activeSessionId
export const selectRateLimits = (s: SessionStore) => s.rateLimits
export const selectUsageSnapshots = (s: SessionStore) => s.usageSnapshots
export const selectBaseLayer = (s: SessionStore) => s.baseLayer
export const selectActiveOverlay = (s: SessionStore) => s.activeOverlay
export const selectOverlayQueue = (s: SessionStore) => s.overlayQueue

export const useSessionStore: UseBoundStore<StoreApi<SessionStore>> = create<SessionStore>((set) => ({
  sessions: {},
  acknowledgedInteractionIds: new Map(),
  permissionReplies: new Map(),
  questionReplies: new Map(),
  planReplies: new Map(),
  questionDrafts: new Map(),
  planDrafts: new Map(),
  followUpDrafts: new Map(),
  sessionList: [],
  activeSessionId: null,
  panelState: 'collapsed',
  rateLimits: undefined,
  usageSnapshots: {},
  islandActionError: null,
  hookNotification: null,
  baseLayer: 'compact',
  overlayQueue: [],
  activeOverlay: null,
  mutedSessions: {},
  wakeSilencedUntil: 0,
  codexAppServerLive: false,
  focusedTerminal: null,

  updateSession: (event: AgentEvent) => {
    set((state) => {
      const sessions = { ...state.sessions }
      const panelState = state.panelState
      let overlayQueue = state.overlayQueue
      let activeSessionId = state.activeSessionId
      const clearBlockingState = (session: SessionState): SessionState => {
        if (!hasPendingInteraction(session)) return session
        overlayQueue = clearBlockingOverlaysForSession(overlayQueue, session.id)
        return clearPendingInteraction(session)
      }

      switch (event.type) {
        case 'session_start': {
          sessions[event.sessionId] = {
            id: event.sessionId,
            agentType: event.agentType,
            project: event.project,
            cwd: 'cwd' in event ? (event as { cwd?: string }).cwd : undefined,
            terminal: event.terminal,
            phase: 'ready',
            startedAt: Date.now(),
            duration: 0,
            tokens: { input: 0, output: 0, cacheRead: 0, cacheCreate: 0 },
            chatHistory: [],
            subagents: [],
            activeTools: [],
          }
          activeSessionId = activeSessionId ?? event.sessionId
          break
        }

        case 'session_end': {
          delete sessions[event.sessionId]
          if (activeSessionId === event.sessionId) {
            const ids = Object.keys(sessions)
            activeSessionId = ids[0] ?? null
          }
          setTimeout(() => useSessionStore.getState().clearSessionOverlays(event.sessionId), 0)
          break
        }

        case 'processing': {
          const session = sessions[event.sessionId]
          if (session) {
            sessions[event.sessionId] = {
              ...clearBlockingState(session),
              phase: 'processing',
              description: event.description,
              idleSince: undefined,
              lastActivityAt: Date.now(),
            }
          }
          break
        }

        case 'user_message': {
          const session = sessions[event.sessionId]
          if (session) {
            const msg: ChatMessage = { role: 'user', content: event.content, timestamp: Date.now(), optimistic: true }
            sessions[event.sessionId] = {
              ...clearBlockingState(session),
              phase: 'processing',
              lastUserMessage: event.content,
              lastUserMessageAt: Date.now(),
              chatHistory: [...session.chatHistory, msg],
              idleSince: undefined,
              lastActivityAt: Date.now(),
            }
          }
          break
        }

        case 'tool_use': {
          const session = sessions[event.sessionId]
          if (session) {
            const msg: ChatMessage = { role: 'tool_use', toolName: event.toolName, toolInput: event.toolInput, status: event.status, timestamp: Date.now() }
            const baseSession = clearBlockingState(session)
            const updatedSession = {
              ...baseSession,
              phase: 'processing' as const,
              lastToolName: event.toolName,
              lastToolTarget: event.toolTarget,
              lastToolStatus: event.status,
              chatHistory: [...session.chatHistory, msg],
              idleSince: undefined,
              lastActivityAt: Date.now(),
            }

            // Task tracking: detect TaskCreate/TaskUpdate tool calls
            if (event.toolName === 'TaskCreate' && event.toolInput && event.status === 'success') {
              try {
                const parsed = JSON.parse(event.toolInput)
                if (parsed.subject) {
                  const newTask = { id: `task-${Date.now()}`, name: parsed.subject, status: 'pending' as const }
                  updatedSession.tasks = [...(session.tasks || []), newTask]
                }
              } catch (error) {
                console.warn('[session] ignore invalid TaskCreate payload:', error)
              }
            } else if (event.toolName === 'TaskUpdate' && event.toolInput && event.status === 'success') {
              try {
                const parsed = JSON.parse(event.toolInput)
                if (parsed.taskId && parsed.status && session.tasks) {
                  updatedSession.tasks = session.tasks.map((t) =>
                    t.id === parsed.taskId ? { ...t, status: parsed.status } : t
                  )
                }
              } catch (error) {
                console.warn('[session] ignore invalid TaskUpdate payload:', error)
              }
            }

            // Subagent tracking: detect Agent tool calls
            if (event.toolName === 'Agent' && event.toolInput && event.status === 'running') {
              try {
                const parsed = JSON.parse(event.toolInput)
                const subagent = {
                  agentId: `sub-${Date.now()}`,
                  description: parsed.description || parsed.prompt?.slice(0, 80) || 'Subagent',
                  startedAt: Date.now(),
                  status: 'running' as const,
                  tools: [],
                }
                updatedSession.subagents = [...session.subagents, subagent]
              } catch (error) {
                console.warn('[session] ignore invalid Agent payload:', error)
              }
            }

            sessions[event.sessionId] = updatedSession
          }
          break
        }

        case 'permission_request': {
          // Auto-approve if tool is in the auto-approve list
          const autoApproveTools = useConfigStore.getState().autoApproveTools
          if (autoApproveTools.includes(event.toolName)) {
            const session = sessions[event.sessionId]
            if (session) {
              sessions[event.sessionId] = { ...session, phase: 'processing', lastActivityAt: Date.now() }
            }
            // Fire auto-approve response asynchronously
            respondPermission(event.sessionId, true, undefined, event.toolUseId).catch(() => {})
            break
          }

          const permission: PermissionRequest = {
            toolUseId: event.toolUseId,
            toolName: event.toolName,
            toolInput: event.toolInput || '',
            diff: event.diff,
            options: event.options,
          }
          const session = sessions[event.sessionId]
          if (session) {
            const msg: ChatMessage = { role: 'permission', toolName: event.toolName, toolInput: event.toolInput, diff: event.diff, options: event.options, timestamp: Date.now() }
            sessions[event.sessionId] = {
              ...session,
              phase: 'waiting_approval',
              pendingPermission: permission,
              chatHistory: [...session.chatHistory, msg],
              unattendedSince: session.unattendedSince ?? Date.now(),
            }
          }
          // Push overlay instead of forcing panel state
          const permOverlayId = `perm-${event.sessionId}-${permission.toolUseId ?? Date.now()}`
          const permOverlay: OverlayItem = {
            id: permOverlayId,
            sessionId: event.sessionId,
            type: 'permission',
            data: permission,
            createdAt: Date.now(),
          }
          // Queue overlay after set() — use setTimeout(0) to run after state update
          setTimeout(() => useSessionStore.getState().pushOverlay(permOverlay), 0)
          activeSessionId = event.sessionId
          break
        }

        case 'ask_question': {
          const session = sessions[event.sessionId]
          const question = {
            question: event.question,
            options: event.options,
            descriptions: event.descriptions,
            header: event.header,
            multiSelect: event.multiSelect,
            questions: event.questions,
          }
          if (session) {
            sessions[event.sessionId] = {
              ...session,
              phase: 'waiting_input',
              pendingQuestion: question,
              unattendedSince: session.unattendedSince ?? Date.now(),
            }
          }
          const qOverlay: OverlayItem = {
            id: `question-${event.sessionId}-${Date.now()}`,
            sessionId: event.sessionId,
            type: 'question',
            data: question,
            createdAt: Date.now(),
          }
          setTimeout(() => useSessionStore.getState().pushOverlay(qOverlay), 0)
          activeSessionId = event.sessionId
          break
        }

        case 'task_complete': {
          const session = sessions[event.sessionId]
          const summary = session ? deriveCompletionSummary(session, event.summary) : event.summary
          if (session) {
            const msg: ChatMessage = { role: 'assistant', content: summary, timestamp: Date.now() }
            sessions[event.sessionId] = {
              ...session,
              phase: 'done',
              description: summary,
              responseText: summary,
              pendingPermission: undefined,
              pendingQuestion: undefined,
              planRequestId: undefined,
              planTitle: undefined,
              planContent: undefined,
              planPermissions: undefined,
              chatHistory: [...session.chatHistory, msg],
              taskCompletedAt: Date.now(),
              idleSince: Date.now(),
              unattendedSince: undefined,
              subagents: session.subagents.map((s) => s.status === 'running' ? { ...s, status: 'completed' as const } : s),
            }
          }
          if (session && !shouldSuppressCompletionOverlay(session, event.summary)) {
            // Push completion overlay with auto-dismiss
            const completionId = `completion-${event.sessionId}-${Date.now()}`
            const completionOverlay: OverlayItem = {
              id: completionId,
              sessionId: event.sessionId,
              type: 'completion',
              data: { summary },
              createdAt: Date.now(),
            }
            setTimeout(() => useSessionStore.getState().pushOverlay(completionOverlay), 0)
          }
          break
        }

        case 'plan_request': {
          const session = sessions[event.sessionId]
          if (session) {
            sessions[event.sessionId] = {
              ...session,
              phase: 'waiting_approval',
              planRequestId: undefined,
              planTitle: event.planTitle,
              planContent: event.planContent,
              planPermissions: event.requestedPermissions,
              unattendedSince: session.unattendedSince ?? Date.now(),
            }
          }
          const planOverlay: OverlayItem = {
            id: `plan-${event.sessionId}-${Date.now()}`,
            sessionId: event.sessionId,
            type: 'plan',
            data: { planTitle: event.planTitle, planContent: event.planContent, requestedPermissions: event.requestedPermissions },
            createdAt: Date.now(),
          }
          setTimeout(() => useSessionStore.getState().pushOverlay(planOverlay), 0)
          activeSessionId = event.sessionId
          break
        }

        case 'task_update': {
          const session = sessions[event.sessionId]
          if (session) {
            const tasks = [...(session.tasks || [])]
            const idx = tasks.findIndex((t) => t.id === event.taskId)
            if (idx >= 0) {
              tasks[idx] = { ...tasks[idx], name: event.subject, status: event.status }
            } else {
              tasks.push({ id: event.taskId, name: event.subject, status: event.status })
            }
            sessions[event.sessionId] = { ...session, tasks }
          }
          break
        }

        case 'error': {
          const session = sessions[event.sessionId]
          if (session) {
            sessions[event.sessionId] = { ...session, phase: 'error', description: event.message }
          }
          break
        }

        case 'interrupt': {
          const session = sessions[event.sessionId]
          if (session) {
            sessions[event.sessionId] = { ...session, phase: 'interrupted' }
          }
          break
        }

        case 'context_compact': {
          const session = sessions[event.sessionId]
          if (session) {
            sessions[event.sessionId] = {
              ...session,
              phase: event.phase === 'pre' ? 'compacting' : 'processing',
              description: event.phase === 'pre'
                ? 'Compacting context'
                : isCompactingContextText(session.description)
                  ? undefined
                  : session.description,
              lastToolName: event.phase === 'pre' ? 'Compacting' : undefined,
              lastToolTarget: event.phase === 'pre' ? 'context' : undefined,
              lastToolStatus: event.phase === 'pre' ? 'running' : undefined,
              lastActivityAt: Date.now(),
            }
            if (event.phase === 'pre') {
              const compactingOverlay: OverlayItem = {
                id: `compacting-${event.sessionId}-${Date.now()}`,
                sessionId: event.sessionId,
                type: 'compacting',
                data: {},
                createdAt: Date.now(),
              }
              setTimeout(() => useSessionStore.getState().pushOverlay(compactingOverlay), 0)
            } else {
              overlayQueue = overlayQueue.filter((overlay) => !(overlay.sessionId === event.sessionId && overlay.type === 'compacting'))
            }
          }
          break
        }

        case 'token_usage': {
          const session = sessions[event.sessionId]
          if (session) {
            sessions[event.sessionId] = {
              ...session,
              tokens: {
                input: session.tokens.input + event.input,
                output: session.tokens.output + event.output,
                cacheRead: session.tokens.cacheRead + event.cacheRead,
                cacheCreate: session.tokens.cacheCreate + event.cacheCreate,
              },
            }
          }
          break
        }
      }

      const permissionReplies = retainPermissionReplies(state.permissionReplies, sessions)
      const followUpDrafts = event.type === 'session_end' ? retainFollowUpDrafts(state.followUpDrafts, sessions) : state.followUpDrafts
      const questionDrafts = retainQuestionDrafts(state.questionDrafts, sessions)
      const planDrafts = retainPlanDrafts(state.planDrafts, sessions)
      return { sessions, sessionList: toList(sessions), panelState, activeSessionId, overlayQueue, activeOverlay: overlayQueue[0] ?? null, permissionReplies, followUpDrafts, questionDrafts, planDrafts }
    })
    // Trigger debounced save after update
    saveSessionsDebounced()
  },

  setActiveSession: (id) => {
    set((state) => {
      if (state.activeSessionId === id) return state
      const prevId = state.activeSessionId
      // Release the previous session's chat history to keep store memory bounded
      // when switching between long Codex transcripts. The next open re-fetches
      // the tail via get_chat_history_tail (cheap), and the live session-update
      // stream keeps activeTools/subagents/tasks fresh in the meantime.
      if (prevId && prevId !== id && state.sessions[prevId]?.chatHistory.length) {
        const prev = state.sessions[prevId]
        const sessions = {
          ...state.sessions,
          [prevId]: { ...prev, chatHistory: [], chatHistoryMeta: undefined },
        }
        return { sessions, activeSessionId: id }
      }
      return { activeSessionId: id }
    })
  },
  setPanelState: (panelState) => {
    const layerMap: Record<PanelState, BaseLayer> = { collapsed: 'compact', hover: 'expanded', expanded: 'detail' }
    set({ panelState, baseLayer: layerMap[panelState] })
  },
  removeSession: (id) => {
    set((state) => {
      const sessions = { ...state.sessions }
      delete sessions[id]
      const acknowledgedInteractionIds = new Map(state.acknowledgedInteractionIds)
      acknowledgedInteractionIds.delete(id)
      const permissionReplies = retainPermissionReplies(state.permissionReplies, sessions)
      const questionReplies = new Map(state.questionReplies)
      questionReplies.delete(id)
      const planReplies = new Map(state.planReplies)
      planReplies.delete(id)
      let activeSessionId = state.activeSessionId
      if (activeSessionId === id) {
        const ids = Object.keys(sessions)
        activeSessionId = ids[0] ?? null
      }
      const followUpDrafts = retainFollowUpDrafts(state.followUpDrafts, sessions)
      const questionDrafts = retainQuestionDrafts(state.questionDrafts, sessions)
      const planDrafts = retainPlanDrafts(state.planDrafts, sessions)
      return { sessions, sessionList: toList(sessions), activeSessionId, acknowledgedInteractionIds, permissionReplies, questionReplies, planReplies, followUpDrafts, questionDrafts, planDrafts }
    })
    saveSessionsDebounced()
  },

  replaceAllSessions: (newSessions, options) => {
    const prevState = useSessionStore.getState()
    const newOverlays: OverlayItem[] = []
    const remoteNewPromptSessionIds = new Set<string>()
    const suppressed = options?.suppressed === true
    const now = Date.now()
    const idleTimeoutMs = useConfigStore.getState().idleTimeoutMinutes * 60_000

    set((state) => {
      const sessions: Record<string, SessionState> = {}
      for (const snapshot of newSessions) {
        const prev = prevState.sessions[snapshot.id]
        const existing = state.sessions[snapshot.id]
        const incoming = reconcileAcknowledgedInteractions(snapshot, existing, state.acknowledgedInteractionIds.get(snapshot.id))
        const enteredIdle = incoming.phase === 'idle' && existing?.phase !== 'idle'
        const enteredDone = incoming.phase === 'done' && existing?.phase !== 'done'
        const lastUserMessageChanged = Boolean(incoming.lastUserMessage)
          && incoming.lastUserMessage !== existing?.lastUserMessage
        const activityChanged = isActivityPhase(incoming.phase) || (incoming.phase === 'ready' && Boolean(existing))
          ? didBackendActivityChange(incoming, existing)
          : false
        const shouldShowIdle = incoming.lastActivityAt !== undefined
          ? isPastIdleTimeout(incoming, idleTimeoutMs, now)
          : incoming.phase === 'ready' && existing?.phase === 'idle' && !activityChanged
        const basePhase = shouldShowIdle ? 'idle' : incoming.phase
        const hasCompactingHint = isCompactingContextText(incoming.description) || isCompactingContextText(incoming.lastToolName)
        const phase = basePhase === 'processing' && hasCompactingHint && existing?.phase !== 'compacting'
          ? 'compacting'
          : basePhase
        const enteredEffectiveIdle = phase === 'idle' && existing?.phase !== 'idle'
        const s: SessionState = {
          ...incoming,
          phase,
          description: phase === 'compacting'
            ? incoming.description ?? 'Compacting context'
            : isCompactingContextText(incoming.description)
              ? undefined
              : incoming.description,
          lastToolName: phase === 'compacting'
            ? incoming.lastToolName
            : isCompactingContextText(incoming.lastToolName)
              ? undefined
              : incoming.lastToolName,
          lastToolTarget: phase === 'compacting'
            ? incoming.lastToolTarget
            : isCompactingContextText(incoming.lastToolName)
              ? undefined
              : incoming.lastToolTarget,
          lastToolStatus: phase === 'compacting'
            ? incoming.lastToolStatus
            : isCompactingContextText(incoming.lastToolName)
              ? undefined
              : incoming.lastToolStatus,
          chatHistory: incoming.chatHistory?.length ? incoming.chatHistory : existing?.chatHistory ?? [],
          subagents: incoming.subagents ?? [],
          activeTools: incoming.activeTools ?? [],
          lastUserMessageAt: incoming.lastUserMessageAt
            ?? (lastUserMessageChanged ? now : existing?.lastUserMessageAt),
          idleSince: phase === 'idle'
            ? incoming.idleSince
              ?? existing?.idleSince
              ?? (enteredIdle || enteredEffectiveIdle
                ? (existing ? now : sessionActivityAnchor(incoming, now))
                : undefined)
            : incoming.idleSince,
          taskCompletedAt: incoming.phase === 'done'
            ? incoming.taskCompletedAt
              ?? existing?.taskCompletedAt
              ?? (enteredDone ? (existing ? now : sessionActivityAnchor(incoming, now)) : undefined)
            : incoming.taskCompletedAt,
          lastActivityAt: incoming.lastActivityAt ?? (activityChanged ? now : existing?.lastActivityAt),
        }
        sessions[s.id] = s
        if (isRemoteSession(s) && s.phase === 'processing' && lastUserMessageChanged) {
          remoteNewPromptSessionIds.add(s.id)
        }

        // Detect new pendingQuestion — create question overlay
        if (s.pendingQuestion && !sameQuestion(s.pendingQuestion, prev?.pendingQuestion)) {
          newOverlays.push({
            id: `question-${s.id}-${s.pendingQuestion.toolUseId ?? Date.now()}`,
            sessionId: s.id,
            type: 'question',
            data: s.pendingQuestion,
            createdAt: Date.now(),
            suppressed,
          })
        }

        // Detect new pendingPermission — create permission overlay and chat message
        if (s.pendingPermission && !samePermission(s.pendingPermission, prev?.pendingPermission)) {
          // Add permission message to chat history so ChatView shows tool details
          const permMsg: ChatMessage = {
            role: 'permission',
            toolName: s.pendingPermission.toolName,
            toolInput: s.pendingPermission.toolInput,
            diff: s.pendingPermission.diff,
            options: s.pendingPermission.options,
            timestamp: Date.now(),
          }
          s.chatHistory = [...(s.chatHistory ?? []), permMsg]

          newOverlays.push({
            id: `permission-${s.id}-${s.pendingPermission.toolUseId ?? Date.now()}`,
            sessionId: s.id,
            type: 'permission',
            data: s.pendingPermission,
            createdAt: Date.now(),
            suppressed,
          })
        }

        // Detect new pending plan approval from backend hook flow.
        if ((s.planTitle || s.planContent) && !samePlan(s, prev)) {
          newOverlays.push({
            id: `plan-${s.id}-${s.planRequestId ?? Date.now()}`,
            sessionId: s.id,
            type: 'plan',
            data: {
              planRequestId: s.planRequestId,
              planTitle: s.planTitle,
              planContent: s.planContent || '',
              requestedPermissions: s.planPermissions || [],
            },
            createdAt: Date.now(),
            suppressed,
          })
        }

        const hideNonBlockingOverlays = !isDisplayableSession(s, now)
          || isInternalCodexPromptSession(s)
          || isCodexTitleMetadataOnlySession(s)
          || isProbeSession(s)

        // Detect context compaction starting from backend session snapshots.
        if (!hideNonBlockingOverlays && s.phase === 'compacting' && prev?.phase !== 'compacting') {
          const existingOverlay = state.overlayQueue.find((o) => o.sessionId === s.id && o.type === 'compacting')
          if (!existingOverlay) {
            newOverlays.push({
              id: `compacting-${s.id}-${Date.now()}`,
              sessionId: s.id,
              type: 'compacting',
              data: {},
              createdAt: Date.now(),
              suppressed,
            })
          }
        }

        // Detect a newly available assistant response and show the response overlay.
        const responseText = usefulCompletionText(s.responseText)
        const previousResponseText = usefulCompletionText(prev?.responseText)
        const remoteResponseReady = !isRemoteSession(s) || s.phase === 'ready' || s.phase === 'idle' || s.phase === 'done'
        const remoteGenericCompletion = isRemoteSession(s)
          && remoteResponseReady
          && !responseText
          && isGenericCompletionText(s.responseText)
          && s.responseText !== prev?.responseText
          && Boolean(s.lastUserMessage || s.sessionTitle || s.responseText)
        if (!hideNonBlockingOverlays && remoteResponseReady && s.phase !== 'done' && responseText && responseText !== previousResponseText && !sessionEndedText(s.responseText)) {
          newOverlays.push({
            id: `response-${s.id}-${Date.now()}`,
            sessionId: s.id,
            type: 'response',
            data: {
              responseText,
              userMessage: s.lastUserMessage,
            },
            createdAt: Date.now(),
          })
        }
        if (!hideNonBlockingOverlays && s.phase !== 'done' && remoteGenericCompletion) {
          newOverlays.push({
            id: `completion-${s.id}-${Date.now()}`,
            sessionId: s.id,
            type: 'completion',
            data: { summary: s.sessionTitle || s.lastUserMessage || s.responseText || 'Task completed' },
            createdAt: Date.now(),
          })
        }

        // Backend session updates are the source of truth in Tauri mode, so
        // synthesize completion overlays when a session transitions to done.
        if (!hideNonBlockingOverlays && s.phase === 'done' && prev?.phase !== 'done' && !shouldSuppressCompletionOverlay(s)) {
          const summary = deriveCompletionSummary(s)
          newOverlays.push({
            id: `completion-${s.id}-${Date.now()}`,
            sessionId: s.id,
            type: 'completion',
            data: { summary },
            createdAt: Date.now(),
          })
        }
      }
      let activeSessionId = state.activeSessionId
      const sessionList = toList(sessions, now)
      if (activeSessionId && !sessions[activeSessionId]) {
        activeSessionId = sessionList[0]?.id ?? null
      }
      const overlayQueue = state.overlayQueue.filter((overlay) => {
        if (remoteNewPromptSessionIds.has(overlay.sessionId) && isNonBlockingOverlayType(overlay.type)) return false
        const session = sessions[overlay.sessionId]
        if (!session) return false
        if (overlay.type === 'permission') {
          return Boolean(session.pendingPermission)
            && samePermission(overlay.data as PermissionRequest | undefined, session.pendingPermission)
        }
        if (overlay.type === 'question') return Boolean(session.pendingQuestion)
          && sameQuestion(overlay.data as QuestionIdentity, session.pendingQuestion)
        if (overlay.type === 'plan') return samePlan(overlay.data as PlanIdentity, session)
        if (overlay.type === 'compacting') return session.phase === 'compacting'
        return true
      })
      const acknowledgedInteractionIds = state.acknowledgedInteractionIds.size
        ? new Map([...state.acknowledgedInteractionIds].filter(([sessionId]) => Object.hasOwn(sessions, sessionId)))
        : state.acknowledgedInteractionIds
      const permissionReplies = retainPermissionReplies(state.permissionReplies, sessions)
      const questionReplies = state.questionReplies.size
        ? new Map([...state.questionReplies].filter(([id, reply]) => sameQuestion(reply.question, sessions[id]?.pendingQuestion)))
        : state.questionReplies
      const planReplies = state.planReplies.size
        ? new Map([...state.planReplies].filter(([id, reply]) => samePlan(reply.plan, sessions[id])))
        : state.planReplies
      const followUpDrafts = retainFollowUpDrafts(state.followUpDrafts, sessions)
      const questionDrafts = retainQuestionDrafts(state.questionDrafts, sessions)
      const planDrafts = retainPlanDrafts(state.planDrafts, sessions)
      return { sessions, sessionList, activeSessionId, overlayQueue, activeOverlay: overlayQueue[0] ?? null, acknowledgedInteractionIds, permissionReplies, questionReplies, planReplies, followUpDrafts, questionDrafts, planDrafts }
    })
    // Push new overlays after state update
    if (newOverlays.length > 0) {
      for (const overlay of newOverlays) {
        useSessionStore.getState().pushOverlay(overlay)
      }
    }
  },

  setChatHistory: (sessionId, messages, meta) => {
    set((state) => {
      const session = state.sessions[sessionId]
      if (!session) return state
      const chatHistory = mergeLocalUserMessages(messages, session.chatHistory)
      const sessions = {
        ...state.sessions,
        [sessionId]: { ...session, chatHistory, chatHistoryMeta: meta ?? session.chatHistoryMeta },
      }
      return { sessions, sessionList: toList(sessions) }
    })
  },

  prependChatHistory: (sessionId, messages, meta) => {
    set((state) => {
      const session = state.sessions[sessionId]
      if (!session || messages.length === 0) return state
      const existing = session.chatHistory
      const existingKeys = new Set(
        existing
          .map((message) => (typeof (message as { id?: string }).id === 'string'
            ? (message as { id?: string }).id
            : null))
          .filter((id): id is string => Boolean(id)),
      )
      const filtered = messages.filter((message) => {
        const id = (message as { id?: string }).id
        return !id || !existingKeys.has(id)
      })
      const chatHistory = [...filtered, ...existing]
      const sessions = {
        ...state.sessions,
        [sessionId]: { ...session, chatHistory, chatHistoryMeta: meta ?? session.chatHistoryMeta },
      }
      return { sessions, sessionList: toList(sessions) }
    })
  },

  clearPermission: (sessionId, permission) => {
    set((state) => {
      const session = state.sessions[sessionId]
      if (!session) return state
      const acknowledgedInteractionIds = rememberAcknowledgedId(state.acknowledgedInteractionIds, sessionId, 'permission', permission?.toolUseId)
      if (!session.pendingPermission || !samePermission(session.pendingPermission, permission)) {
        return acknowledgedInteractionIds === state.acknowledgedInteractionIds ? state : { acknowledgedInteractionIds }
      }
      const sessions = {
        ...state.sessions,
        [sessionId]: reconcileWaitingPhase({ ...session, pendingPermission: undefined }),
      }
      const overlayQueue = state.overlayQueue.filter((o) => !(o.sessionId === sessionId && o.type === 'permission'))
      return { sessions, sessionList: toList(sessions), overlayQueue, activeOverlay: overlayQueue[0] ?? null, acknowledgedInteractionIds }
    })
  },

  clearQuestion: (sessionId, question) => {
    set((state) => {
      const session = state.sessions[sessionId]
      if (!session) return state
      const acknowledgedInteractionIds = rememberAcknowledgedId(state.acknowledgedInteractionIds, sessionId, 'question', question.toolUseId)
      if (!sameQuestion(session.pendingQuestion, question)) {
        return acknowledgedInteractionIds === state.acknowledgedInteractionIds ? state : { acknowledgedInteractionIds }
      }
      const sessions = {
        ...state.sessions,
        [sessionId]: reconcileWaitingPhase({ ...session, pendingQuestion: undefined }),
      }
      const overlayQueue = state.overlayQueue.filter((o) => !(o.sessionId === sessionId && o.type === 'question'))
      const questionDrafts = retainQuestionDrafts(state.questionDrafts, sessions)
      return { sessions, sessionList: toList(sessions), overlayQueue, activeOverlay: overlayQueue[0] ?? null, acknowledgedInteractionIds, questionDrafts }
    })
  },

  clearPlan: (sessionId, plan) => {
    set((state) => {
      const session = state.sessions[sessionId]
      if (!session) return state
      const acknowledgedInteractionIds = rememberAcknowledgedId(state.acknowledgedInteractionIds, sessionId, 'plan', plan.planRequestId)
      if (!samePlan(plan, session)) {
        return acknowledgedInteractionIds === state.acknowledgedInteractionIds ? state : { acknowledgedInteractionIds }
      }
      const sessions = {
        ...state.sessions,
        [sessionId]: reconcileWaitingPhase({
          ...session,
          planRequestId: undefined,
          planTitle: undefined,
          planContent: undefined,
          planPermissions: undefined,
        }),
      }
      const overlayQueue = state.overlayQueue.filter((o) => !(o.sessionId === sessionId && o.type === 'plan'))
      const planDrafts = retainPlanDrafts(state.planDrafts, sessions)
      return { sessions, sessionList: toList(sessions), overlayQueue, activeOverlay: overlayQueue[0] ?? null, acknowledgedInteractionIds, planDrafts }
    })
  },

  setRateLimits: (limits) => {
    set({ rateLimits: limits })
  },

  setUsageSnapshots: (limits) => {
    set((state) => {
      const usageSnapshots = { ...state.usageSnapshots }
      for (const limit of limits) {
        if (!limit.provider) continue
        usageSnapshots[limit.provider] = limit
      }
      return {
        usageSnapshots,
        rateLimits: limits[0] ?? state.rateLimits,
      }
    })
  },

  setHookNotification: (notification) => {
    set({ hookNotification: notification })
  },

  applyIdleTimeout: (now = Date.now()) => {
    const idleTimeoutMinutes = useConfigStore.getState().idleTimeoutMinutes
    const timeoutMs = idleTimeoutMinutes * 60_000
    let changed = false
    let shouldSave = false

    set((state) => {
      const sessions = { ...state.sessions }
      if (idleTimeoutMinutes > 0) {
        for (const session of Object.values(state.sessions)) {
          if (!isPastIdleTimeout(session, timeoutMs, now)) continue
          sessions[session.id] = {
            ...session,
            phase: 'idle',
            idleSince: session.idleSince ?? now,
            description: session.description,
          }
          changed = true
        }
      }

      const sessionList = toList(changed ? sessions : state.sessions, now)
      const listChanged = sessionList.length !== state.sessionList.length
        || sessionList.some((session, index) => session.id !== state.sessionList[index]?.id)

      if (!changed && !listChanged) return state
      shouldSave = changed
      return { sessions: changed ? sessions : state.sessions, sessionList }
    })

    if (shouldSave) saveSessionsDebounced()
  },

  setBaseLayer: (baseLayer) => {
    const panelMap: Record<BaseLayer, PanelState> = { compact: 'collapsed', expanded: 'hover', detail: 'expanded' }
    set({ baseLayer, panelState: panelMap[baseLayer] })
  },

  pushOverlay: (item) => {
    // Skip overlays for muted sessions
    const muted = useSessionStore.getState().mutedSessions[item.sessionId]
    if (muted && Date.now() < muted) return

    // During quiet hours, suppress non-blocking overlays.
    const isNonBlocking = item.type === 'response' || item.type === 'completion' || item.type === 'compacting'
    if (isNonBlocking && isQuietHours()) return
    if (isNonBlocking && useSessionStore.getState().isWakeSilenced()) return

    set((state) => {
      if (item.type === 'permission') {
        const permission = item.data as PermissionRequest | undefined
        const pending = state.sessions[item.sessionId]?.pendingPermission
        if ((pending || permission?.toolUseId) && !samePermission(permission, pending)) return state
      }
      if (item.type === 'question' && !sameQuestion(item.data as QuestionIdentity, state.sessions[item.sessionId]?.pendingQuestion)) {
        return state
      }
      if (item.type === 'plan' && !samePlan(item.data as PlanIdentity, state.sessions[item.sessionId])) return state
      const previous = item.type === 'permission' || item.type === 'question' || item.type === 'plan'
        ? state.overlayQueue.filter((overlay) => overlay.sessionId !== item.sessionId || overlay.type !== item.type)
        : state.overlayQueue
      const queue = [...previous, item].sort(
        (a, b) => (OVERLAY_PRIORITY[b.type] ?? 0) - (OVERLAY_PRIORITY[a.type] ?? 0)
      )
      return { overlayQueue: queue, activeOverlay: queue[0] ?? null }
    })
  },

  dismissOverlay: (id) => {
    set((state) => {
      const queue = state.overlayQueue.filter((o) => o.id !== id)
      return { overlayQueue: queue, activeOverlay: queue[0] ?? null }
    })
  },

  clearSessionOverlays: (sessionId) => {
    set((state) => {
      const queue = state.overlayQueue.filter((o) => o.sessionId !== sessionId)
      return { overlayQueue: queue, activeOverlay: queue[0] ?? null }
    })
  },

  muteSession: (id, durationMs = 30 * 60 * 1000) => {
    const expiry = Date.now() + durationMs
    set((state) => ({
      mutedSessions: { ...state.mutedSessions, [id]: expiry },
    }))
    const pending = muteTimers.get(id)
    if (pending) clearTimeout(pending)
    muteTimers.set(
      id,
      setTimeout(() => {
        muteTimers.delete(id)
        if (useSessionStore.getState().mutedSessions[id] === expiry) {
          useSessionStore.getState().unmuteSession(id)
        }
      }, durationMs),
    )
  },

  unmuteSession: (id) => {
    const pending = muteTimers.get(id)
    if (pending) {
      clearTimeout(pending)
      muteTimers.delete(id)
    }
    set((state) => {
      const mutedSessions = { ...state.mutedSessions }
      delete mutedSessions[id]
      return { mutedSessions }
    })
  },

  isSessionMuted: (id) => {
    const expiry = useSessionStore.getState().mutedSessions[id]
    if (!expiry) return false
    if (Date.now() > expiry) {
      useSessionStore.getState().unmuteSession(id)
      return false
    }
    return true
  },

  setWakeSilencedUntil: (timestamp) => {
    set({ wakeSilencedUntil: timestamp })
  },

  isWakeSilenced: (): boolean => {
    return Date.now() < useSessionStore.getState().wakeSilencedUntil
  },

  setCodexAppServerLive: (live) => {
    set({ codexAppServerLive: live })
  },

  setFocusedTerminal: (name) => {
    useSessionStore.setState({ focusedTerminal: name })
  },
}))
