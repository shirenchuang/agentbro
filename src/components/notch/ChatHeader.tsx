/* ChatHeader — Back button + session info + badges */
import type { Ref } from 'react'
import { useTranslation } from 'react-i18next'
import type { SessionState } from '../../types/agent'
import { AgentIcon } from './AgentIcon'
import { StatusDot } from '../shared'
import { formatDurationShort } from '../../utils/time'
import { formatModelName, getAgentDisplayName, getSessionAppLabel, getSessionTerminalLabel, getSessionTitle, shouldShowAgentBadge } from '../../utils/sessionDisplay'
import './ChatHeader.css'

interface ChatHeaderProps {
  session: SessionState
  backRef?: Ref<HTMLButtonElement>
  onBack: (fromKeyboard: boolean) => void
  onJump?: () => void
  onSearch?: () => void
  searchOpen?: boolean
  searchButtonRef?: Ref<HTMLButtonElement>
}

export function ChatHeader({ session, backRef, onBack, onJump, onSearch, searchOpen, searchButtonRef }: ChatHeaderProps) {
  const { t } = useTranslation()
  const agentName = getAgentDisplayName(session)
  const appLabel = getSessionAppLabel(session)
  const terminalLabel = getSessionTerminalLabel(session)
  const showAgentBadge = shouldShowAgentBadge(session)
  const isAntCC = agentName.toLowerCase() === 'antcc'

  return (
    <div className="chat-header">
      <button
        ref={backRef}
        className="chat-header__back"
        onClick={(event) => onBack(event.detail === 0)}
        onKeyDown={(event) => {
          if (event.repeat && event.key === 'Enter') event.preventDefault()
        }}
        aria-label={t('notch.back')}
      >
        <svg width="12" height="12" viewBox="0 0 16 16" fill="none">
          <path d="M10 2L4 8l6 6" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"/>
        </svg>
      </button>

      <div className="chat-header__info">
        <StatusDot phase={session.phase} size={6} />
        <span className="chat-header__project">{getSessionTitle(session)}</span>
      </div>

      <div className="chat-header__badges">
        {appLabel && (
          <span className="chat-header__badge chat-header__badge--source">{appLabel}</span>
        )}
        {showAgentBadge && (
          <span className={`chat-header__badge chat-header__badge--agent${isAntCC ? ' chat-header__badge--antcc' : ''}`}>
            <AgentIcon agentType={session.agentType} size={12} />
            {agentName}
          </span>
        )}
        {terminalLabel && <span className="chat-header__badge">{terminalLabel}</span>}
        {session.model && (
          <span className="chat-header__badge chat-header__badge--model">{formatModelName(session.model)}</span>
        )}
        <span className="chat-header__badge chat-header__badge--time">{formatDurationShort(session.duration)}</span>
        {onSearch && (
          <button type="button" ref={searchButtonRef} className="chat-header__find" onClick={onSearch}
            aria-expanded={searchOpen} aria-keyshortcuts="Meta+f Control+f"
            aria-label={t('notch.chatSearch.label')} title={t('notch.chatSearch.label')}>
            <svg width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.7" aria-hidden>
              <circle cx="6.7" cy="6.7" r="4.8" />
              <path d="M10.3 10.3L14 14" strokeLinecap="round" />
            </svg>
          </button>
        )}
        {onJump && (
          <button className="chat-header__jump" onClick={onJump} aria-label={t('notch.jumpToTerminal')}>
            <svg width="10" height="10" viewBox="0 0 16 16" fill="none">
              <path d="M4 12L12 4M12 4H6M12 4v6" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"/>
            </svg>
          </button>
        )}
      </div>
    </div>
  )
}
