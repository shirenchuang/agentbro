/* ChatView — Conversation-style message list for active session */
import { useEffect, useLayoutEffect, useRef, useState, useCallback, useMemo } from 'react'
import { useIsPresent } from 'framer-motion'
import { useTranslation } from 'react-i18next'
import { answerDisplayedPermission, answerDisplayedPlan, answerDisplayedQuestion, dismissFollowUpError, getPermissionReply, planReplyError, questionReplyError, sendDisplayedFollowUp, useSessionStore, selectActiveSession } from '../../stores/sessionStore'
import { useConfigStore } from '../../stores/configStore'
import { getChatHistoryTail, getSubagentChatHistory, type ParsedMessage } from '../../services/tauriApi'
import { mapParsedMessages } from '../../hooks/useTauri'
import { ChatSearch } from './ChatSearch'
import { isComposingKey } from '../../utils/keyboardShortcuts'
import { ChatHeader } from './ChatHeader'
import { SubagentList } from './SubagentList'
import { MessageBubble } from './MessageBubble'
import { CollapsedGroup } from './CollapsedGroup'
import { ApprovalBar } from './ApprovalBar'
import { TokenBar } from './TokenBar'
import type { ChatMessage, SessionState, SubagentInfo, ToolStatus } from '../../types/agent'
import { jumpFromIsland, requestNotchFocus } from '../../services/islandCommands'
import { getAgentDisplayName } from '../../utils/sessionDisplay'
import './ChatView.css'

interface MessageGroup {
  type: 'collapsed' | 'single'
  messages: ChatMessage[]
}

function isCollapsible(msg: ChatMessage): boolean {
  return msg.role === 'thinking' || msg.role === 'tool_use'
}

function groupMessages(messages: ChatMessage[]): MessageGroup[] {
  const groups: MessageGroup[] = []
  let buffer: ChatMessage[] = []

  for (const msg of messages) {
    if (isCollapsible(msg)) {
      buffer.push(msg)
    } else {
      if (buffer.length >= 3) {
        groups.push({ type: 'collapsed', messages: buffer })
      } else {
        for (const b of buffer) groups.push({ type: 'single', messages: [b] })
      }
      buffer = []
      groups.push({ type: 'single', messages: [msg] })
    }
  }

  // Flush remaining buffer
  if (buffer.length >= 3) {
    groups.push({ type: 'collapsed', messages: buffer })
  } else {
    for (const b of buffer) groups.push({ type: 'single', messages: [b] })
  }

  return groups
}

function remoteDisplayMessages(session: SessionState): ChatMessage[] {
  const pendingToolId = session.pendingPermission?.toolUseId
  const isPendingTool = (tool: { status: ToolStatus; toolUseId?: string }) =>
    pendingToolId !== undefined && tool.status === 'running' && tool.toolUseId === pendingToolId
  const messages = session.chatHistory
    .filter((message) => message.role !== 'tool_use' || !isPendingTool(message))
    .map((message) => {
      if (message.role !== 'assistant' || !message.toolCalls?.some(isPendingTool)) return message
      return { ...message, toolCalls: message.toolCalls.filter((tool) => !isPendingTool(tool)) }
    })

  if (!messages.some((message) => message.role === 'user')) {
    const text = session.lastUserMessage?.trim()
    if (text) {
      messages.push({
        role: 'user',
        content: text,
        timestamp: session.lastUserMessageAt || session.lastActivityAt || Date.now(),
      })
    }
  }

  if (!messages.some((message) => message.role === 'assistant')) {
    const text = (session.responseText || session.description || '').trim()
    if (text) {
      messages.push({
        role: 'assistant',
        content: text,
        timestamp: session.taskCompletedAt || session.lastActivityAt || Date.now(),
      })
    }
  }

  for (const tool of (session.activeTools || [])) {
    if (isPendingTool(tool)) continue
    if (!messages.some((m) => m.role === 'tool_use' && m.toolName === tool.toolName && m.toolUseId === tool.toolUseId)) {
      messages.push({
        role: 'tool_use',
        toolName: tool.toolName,
        toolInput: tool.toolInput,
        status: tool.status as ToolStatus,
        timestamp: tool.startedAt || tool.completedAt || Date.now(),
        toolUseId: tool.toolUseId,
      })
    }
  }

  return messages
}

interface ChatViewProps {
  onBack: (fromKeyboard?: boolean) => void
  focusBack?: boolean
  onFocusRestored?: () => void
  initialSubagentId?: string
  onInitialSubagentHandled?: () => void
  onInputDraftStateChange?: (hasDraft: boolean) => void
}

export function ChatView({ onBack, focusBack, onFocusRestored, initialSubagentId, onInitialSubagentHandled, onInputDraftStateChange }: ChatViewProps) {
  const isPresent = useIsPresent()
  const activeSession = useSessionStore(selectActiveSession)
  const contentFontSize = useConfigStore((s) => s.contentFontSize)
  const showAgentActivityDetails = useConfigStore((s) => s.showAgentActivityDetails)
  const islandMonitorSubagents = useConfigStore((s) => s.islandMonitorSubagents)
  const contentRef = useRef<HTMLDivElement>(null)
  const backRef = useRef<HTMLButtonElement>(null)
  const restorePermissionFocus = useCallback(() => {
    backRef.current?.focus({ preventScroll: true })
  }, [])
  useLayoutEffect(() => {
    if (focusBack && backRef.current) {
      restorePermissionFocus()
      onFocusRestored?.()
    }
  }, [focusBack, onFocusRestored, restorePermissionFocus])
  const [userScrolled, setUserScrolled] = useState(false)
  const [loadingHistory, setLoadingHistory] = useState(false)
  const hasPlan = Boolean(activeSession?.planTitle || activeSession?.planContent)
  const sendError = useSessionStore((state) => {
    if (!activeSession || hasPlan || activeSession.pendingQuestion || activeSession.pendingPermission) return undefined
    return state.followUpDrafts.get(activeSession.id)?.error
  })
  const replyError = useSessionStore((state) => {
    if (!activeSession) return undefined
    if (hasPlan) return planReplyError(state, activeSession.id, activeSession)
    if (activeSession.pendingQuestion) return questionReplyError(state, activeSession.id, activeSession.pendingQuestion)
    return getPermissionReply(state, activeSession.id, activeSession.pendingPermission)?.error
  })
  const [subagentHistory, setSubagentHistory] = useState<{
    sessionId: string
    agentId: string
    title: string
    subtitle?: string
    messages: ParsedMessage[]
    loading: boolean
    error?: string
  } | null>(null)
  const activeSessionId = activeSession?.id
  const activeSessionChatLength = activeSession?.chatHistory.length ?? 0
  const subagentHistoryLength = subagentHistory?.sessionId === activeSessionId ? subagentHistory?.messages.length : undefined

  const currentSubagentHistory = subagentHistory?.sessionId === activeSessionId ? subagentHistory : null
  const subagentMessages = currentSubagentHistory?.messages
  const displayedMessages = useMemo(() => subagentMessages
    ? mapParsedMessages(subagentMessages)
    : activeSession ? remoteDisplayMessages(activeSession) : [], [activeSession, subagentMessages])
  const searchInputRef = useRef<HTMLInputElement>(null)
  const searchButtonRef = useRef<HTMLButtonElement>(null)
  const [searchScope, setSearchScope] = useState<string | null>(null)
  const scope = JSON.stringify([activeSessionId, currentSubagentHistory?.agentId])
  if (searchScope && searchScope !== scope) setSearchScope(null)
  const searchOpen = searchScope === scope
  const closeSearch = useCallback(() => {
    setSearchScope(null)
    searchButtonRef.current?.focus({ preventScroll: true })
  }, [])

  useEffect(() => {
    if (!activeSessionId || !isPresent) return
    const handleFind = (event: KeyboardEvent) => {
      if (event.defaultPrevented || isComposingKey(event)) return
      if ((event.metaKey || event.ctrlKey) && !event.altKey && !event.shiftKey && event.key.toLowerCase() === 'f') {
        event.preventDefault()
        event.stopPropagation()
        setSearchScope(scope)
        searchInputRef.current?.select()
      } else if (searchOpen && event.key === 'Escape') {
        event.preventDefault()
        event.stopPropagation()
        closeSearch()
      }
    }
    window.addEventListener('keydown', handleFind, true)
    return () => window.removeEventListener('keydown', handleFind, true)
  }, [activeSessionId, closeSearch, isPresent, scope, searchOpen])

  useLayoutEffect(() => {
    if (!isPresent || !activeSessionId) return

    let cancelled = false
    queueMicrotask(() => {
      if (cancelled) return
      const historyAtRequest = useSessionStore.getState().sessions[activeSessionId]?.chatHistory
      if (!historyAtRequest) return
      setLoadingHistory(historyAtRequest.length === 0)
      getChatHistoryTail(activeSessionId, { limit: 50, minConversationMessages: 10 })
        .then((slice) => {
          if (cancelled || slice.messages.length === 0) return
          const store = useSessionStore.getState()
          if (store.activeSessionId !== activeSessionId) return
          // A transcript update can arrive from the file watcher during this read.
          if (store.sessions[activeSessionId]?.chatHistory !== historyAtRequest) return
          store.setChatHistory(activeSessionId, mapParsedMessages(slice.messages), {
            hasMore: slice.hasMore,
            firstMessageId: slice.firstMessageId ?? undefined,
            totalCount: slice.totalCount,
            transcriptPath: slice.transcriptPath ?? undefined,
          })
        })
        .catch((e) => console.warn('[ChatView] getChatHistoryTail:', e))
        .finally(() => {
          if (!cancelled) setLoadingHistory(false)
        })
    })
    return () => {
      cancelled = true
    }
  }, [
    isPresent,
    activeSessionId,
    activeSession?.lastUserMessage,
    activeSession?.responseText,
    activeSession?.description,
    activeSession?.lastToolName,
    activeSession?.phase,
    activeSession?.lastActivityAt,
  ])

  // Auto-scroll to bottom
  useEffect(() => {
    if (!searchOpen && !userScrolled && contentRef.current) {
      contentRef.current.scrollTop = contentRef.current.scrollHeight
    }
  }, [activeSessionChatLength, subagentHistoryLength, userScrolled, searchOpen])

  const handleScroll = useCallback(() => {
    if (!contentRef.current) return
    const { scrollTop, scrollHeight, clientHeight } = contentRef.current
    setUserScrolled(scrollHeight - scrollTop - clientHeight > 30)
  }, [])

  // Navigate back if session disappears (e.g. session ended)
  useEffect(() => {
    if (!activeSession) {
      onBack()
    }
  }, [activeSession, onBack])

  const { t } = useTranslation()

  const handleAllow = () => {
    if (!activeSession) return
    if (hasPlan) {
      void answerDisplayedPlan(activeSession.id, activeSession, 'acceptEdits')
      return
    }
    void answerDisplayedPermission(activeSession.id, activeSession.pendingPermission, true, false)
  }

  const handleAllowAlways = () => {
    if (!activeSession) return
    if (hasPlan) {
      void answerDisplayedPlan(activeSession.id, activeSession, 'bypassPermissions')
      return
    }
    void answerDisplayedPermission(activeSession.id, activeSession.pendingPermission, true, true)
  }

  const handleDeny = () => {
    if (!activeSession) return
    if (hasPlan) {
      void answerDisplayedPlan(activeSession.id, activeSession, 'manual')
      return
    }
    void answerDisplayedPermission(activeSession.id, activeSession.pendingPermission, false)
  }

  const handleAutoApprove = () => {
    if (!activeSession) return
    if (hasPlan) {
      void answerDisplayedPlan(activeSession.id, activeSession, 'bypassPermissions')
      return
    }
    void answerDisplayedPermission(activeSession.id, activeSession.pendingPermission, 'auto')
  }

  const handleSend = async (msg: string) => {
    if (!activeSession || !msg.trim()) return
    const { id, pendingQuestion } = activeSession
    if (!hasPlan && !pendingQuestion) {
      await sendDisplayedFollowUp(id, msg)
      return
    }

    const delivered = hasPlan
      ? await answerDisplayedPlan(id, activeSession, 'feedback', msg)
      : await answerDisplayedQuestion(id, pendingQuestion, msg)
    if (!delivered) return
    const store = useSessionStore.getState()
    const current = store.sessions[id]
    if (current?.phase !== 'processing' || current.pendingQuestion || current.pendingPermission || current.planTitle || current.planContent) return
    store.updateSession({ type: 'user_message', sessionId: id, content: msg })
  }

  const handleJump = () => {
    if (!activeSession) return
    requestNotchFocus(false)
    jumpFromIsland(activeSession.id)
  }

  const handleOpenSubagentHistory = useCallback((subagent: SubagentInfo) => {
    const historyPath = subagent.agentTranscriptPath
      || (subagent.transcriptPath ? `${subagent.transcriptPath}#agentbro-subagent=${encodeURIComponent(subagent.agentId)}` : undefined)
    if (!activeSessionId || !historyPath) return
    const title = subagent.name
      ? `@${subagent.name}`
      : (subagent.description || subagent.agentType || 'Subagent')
    const subtitle = subagent.name
      ? (subagent.description || subagent.agentType)
      : (subagent.description ? subagent.agentType : undefined)
    setSubagentHistory({
      sessionId: activeSessionId,
      agentId: subagent.agentId,
      title,
      subtitle,
      messages: [],
      loading: true,
    })
    getSubagentChatHistory(activeSessionId, historyPath)
      .then((parsed) => {
        setSubagentHistory((current) => {
          if (!current || current.sessionId !== activeSessionId || current.agentId !== subagent.agentId) return current
          return {
            ...current,
            messages: parsed,
            loading: false,
          }
        })
      })
      .catch((e) => {
        setSubagentHistory((current) => {
          if (!current || current.sessionId !== activeSessionId || current.agentId !== subagent.agentId) return current
          return {
            ...current,
            loading: false,
            error: e instanceof Error ? e.message : String(e),
          }
        })
      })
  }, [activeSessionId])

  useEffect(() => {
    if (!initialSubagentId || !activeSession) return
    const subagent = activeSession.subagents.find((item) => item.agentId === initialSubagentId)
    if (!subagent || !(subagent.agentTranscriptPath || subagent.transcriptPath)) return
    const id = window.setTimeout(() => {
      handleOpenSubagentHistory(subagent)
      onInitialSubagentHandled?.()
    }, 0)
    return () => window.clearTimeout(id)
  }, [activeSession, handleOpenSubagentHistory, initialSubagentId, onInitialSubagentHandled])

  if (!activeSession) {
    return null
  }

  const agentName = getAgentDisplayName(activeSession)
  const showHistoryLimitNotice = !currentSubagentHistory && activeSession.chatHistoryMeta?.hasMore

  return (
    <div className="chat-view" data-inline-reply-session-id={currentSubagentHistory ? undefined : activeSession.id}>
      <ChatHeader
        session={activeSession} backRef={backRef} onBack={onBack} onJump={handleJump}
        searchButtonRef={searchButtonRef} searchOpen={searchOpen}
        onSearch={() => searchOpen ? closeSearch() : setSearchScope(scope)}
      />

      {islandMonitorSubagents && showAgentActivityDetails && activeSession.subagents && activeSession.subagents.length > 0 && (
        <SubagentList subagents={activeSession.subagents} onOpenHistory={handleOpenSubagentHistory} />
      )}

      {searchOpen && (
        <ChatSearch
          inputRef={searchInputRef}
          messages={displayedMessages}
          subagentMessages={subagentMessages}
          fontSize={contentFontSize}
          historyCount={activeSession.chatHistoryMeta?.totalCount}
          historySessionId={!currentSubagentHistory && (showHistoryLimitNotice || activeSession.chatHistoryMeta?.transcriptPath)
            ? activeSession.id : undefined}
          agentName={currentSubagentHistory?.title ?? agentName}
          onClose={closeSearch}
        />
      )}

      <div className="chat-view__messages glass-scroll" ref={contentRef} onScroll={handleScroll} style={{ fontSize: contentFontSize }}>
        {showHistoryLimitNotice && (
          <div className="chat-view__history-limit">
            <span>{t('notch.historyLimitNotice', '性能优化，只加载最近几条消息。')}</span>
          </div>
        )}
        {currentSubagentHistory && (
          <div className="chat-view__subagent-history">
            <button className="chat-view__subagent-back" onClick={() => setSubagentHistory(null)}>
              ←
            </button>
            <div className="chat-view__subagent-copy">
              <span className="chat-view__subagent-title">{currentSubagentHistory.title}</span>
              {currentSubagentHistory.subtitle && (
                <span className="chat-view__subagent-subtitle">{currentSubagentHistory.subtitle}</span>
              )}
            </div>
            <span className="chat-view__subagent-badge">readonly</span>
          </div>
        )}

        {/* Error state banner */}
        {activeSession.phase === 'error' && (
          <div className="chat-view__error-banner">
            <svg width="16" height="16" viewBox="0 0 24 24" fill="none" aria-hidden>
              <circle cx="12" cy="12" r="10" stroke="var(--red, #ff453a)" strokeWidth="2" />
              <path d="M12 8v5M12 16h.01" stroke="var(--red, #ff453a)" strokeWidth="2" strokeLinecap="round" />
            </svg>
            <div className="chat-view__error-body">
              <span className="chat-view__error-title">{t('notch.sessionError')}</span>
              <span className="chat-view__error-message">
                {activeSession.description || t('notch.unexpectedError')}
              </span>
              <span className="chat-view__error-hint">
                {t('notch.checkTerminal')}
              </span>
            </div>
            <button className="chat-view__error-jump" onClick={handleJump}>
              {t('notch.openTerminal')}
            </button>
          </div>
        )}

        {currentSubagentHistory?.loading ? (
          <div className="chat-view__empty">
            <span>{t('notch.loadingHistory', 'Loading history...')}</span>
          </div>
        ) : currentSubagentHistory?.error ? (
          <div className="chat-view__empty">
            <span>{currentSubagentHistory.error}</span>
          </div>
        ) : displayedMessages.length === 0 ? (
          <div className="chat-view__empty">
            <span className="chat-view__empty-icon">💬</span>
            <span>{loadingHistory ? t('notch.loadingHistory', 'Loading history...') : t('notch.waitingMessages')}</span>
          </div>
        ) : (
          groupMessages(displayedMessages).map((group, i) =>
            group.type === 'collapsed' ? (
              <CollapsedGroup key={`g-${i}`} messages={group.messages} />
            ) : (
              <MessageBubble
                key={`m-${i}`}
                message={group.messages[0]}
                agentType={activeSession.agentType}
                agentName={agentName}
              />
            )
          )
        )}
      </div>

      {/* Scroll-to-bottom button when user has scrolled up */}
      {userScrolled && (
        <button
          className="chat-view__scroll-btn"
          onClick={() => {
            setUserScrolled(false)
            contentRef.current?.scrollTo({ top: contentRef.current.scrollHeight, behavior: 'smooth' })
          }}
        >
          ↓
        </button>
      )}

      {!currentSubagentHistory && (sendError !== undefined || replyError !== undefined) && (
        <div role="alert" className="chat-view__send-error">
          <span>{replyError ?? (sendError || t('notch.sendFailed', '发送失败'))}</span>
          {replyError === undefined && sendError !== undefined && (
            <button type="button" onClick={() => dismissFollowUpError(activeSession.id)}>
              {t('notch.dismiss', '关闭')}
            </button>
          )}
        </div>
      )}

      {!currentSubagentHistory && (
        <ApprovalBar
          session={activeSession}
          onAllow={handleAllow}
          onAllowAlways={handleAllowAlways}
          onDeny={handleDeny}
          restorePermissionFocus={restorePermissionFocus}
          onAutoApprove={handleAutoApprove}
          onSendMessage={handleSend}
          onDraftStateChange={onInputDraftStateChange}
          onJumpToHostApp={() => jumpFromIsland(activeSession.id)}
        />
      )}

      <TokenBar tokens={activeSession.tokens} />
    </div>
  )
}
