import { useEffect, useLayoutEffect, useMemo, useRef, useState, type RefObject } from 'react'
import { useTranslation } from 'react-i18next'
import { getChatHistoryTail } from '../../../services/tauriApi'
import { ChatCopyButton } from '../../notch/ChatCopyButton'
import { ChatSearch } from '../../notch/ChatSearch'
import { displayedRows, transcriptRows, type SearchRow } from '../../notch/chatSearchRows'
import { remoteDisplayMessages } from '../../notch/remoteDisplayMessages'
import type { BoardItem } from './taskBoard'
import './TaskBoardConversation.css'

interface ConversationProps {
  item: BoardItem
  inputRef: RefObject<HTMLInputElement | null>
}

export function TaskBoardConversation({ item, inputRef }: ConversationProps) {
  const { t } = useTranslation()
  const { session, agent, label } = item
  const [tail, setTail] = useState<SearchRow[] | null>(null)
  const loading = tail === null
  const rows = useMemo(() => tail?.length ? tail : displayedRows(remoteDisplayMessages(session)), [session, tail])

  useEffect(() => {
    if (!loading) return
    let cancelled = false
    queueMicrotask(() => {
      if (cancelled) return
      void getChatHistoryTail(session.id, { limit: 50, minConversationMessages: 10 })
        .then(slice => {
          if (!cancelled) setTail(transcriptRows(slice.messages))
        })
        .catch(() => {
          if (!cancelled) setTail([])
        })
    })
    return () => { cancelled = true }
  }, [session.id, loading])

  const notice = tail?.length ? 'taskBoard.recent' : rows.length ? 'taskBoard.fallback' : 'taskBoard.noHistory'

  return (
    <aside className="task-conversation" aria-label={t('taskBoard.conversation')}>
      <div className="task-conversation__heading">
        <strong>{t('taskBoard.conversation')}</strong>
        <span title={label}>{label}</span>
      </div>
      <ChatSearch inputRef={inputRef} rows={rows} historySessionId={session.id} agentName={agent} fontSize="13px">
        <div className="task-conversation__status">
          <span role="status">{t(loading ? 'notch.chatSearch.loading' : notice)}</span>
          {!loading && (
            <button type="button" onClick={() => setTail(null)}>
              {t(tail.length ? 'taskBoard.refreshHistory' : 'notch.chatSearch.retry')}
            </button>
          )}
        </div>
        {!loading && rows.length > 0 && <RecentMessages agent={agent} rows={rows} />}
      </ChatSearch>
    </aside>
  )
}

function RecentMessages({ rows, agent }: { rows: SearchRow[]; agent: string }) {
  const { t } = useTranslation()
  const list = useRef<HTMLDivElement>(null)
  useLayoutEffect(() => {
    if (list.current) list.current.scrollTop = list.current.scrollHeight
  }, [])

  return (
    <div className="task-conversation__messages settings-scroll selectable" ref={list}>
      {rows.map(({ role, text, timestamp }, index) => {
        const longOutput = role !== 'assistant' && role !== 'user' && text.length > 220
        return (
          <div className="task-conversation__message" data-role={role} key={index}>
            <div className="task-conversation__source">
              <strong>{role === 'assistant' ? agent : t(`notch.chatSearch.${role}`)}</strong>
              {timestamp != null && Number.isFinite(timestamp) && (
                <time>{new Date(timestamp).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}</time>
              )}
              <ChatCopyButton text={text} kind={role === 'assistant' ? 'reply' : 'message'} />
            </div>
            {longOutput ? (
              <details>
                <summary>
                  <span>{text.slice(0, 160)}…</span>
                  <span>{t('notch.collapseCompleted')}</span>
                </summary>
                <div dir="auto">{text}</div>
              </details>
            ) : <div dir="auto">{text}</div>}
          </div>
        )
      })}
    </div>
  )
}
