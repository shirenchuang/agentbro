import { useEffect, useLayoutEffect, useMemo, useRef, useState, type RefObject } from 'react'
import { useTranslation } from 'react-i18next'
import { getChatSearchHistory, type ParsedMessage } from '../../services/tauriApi'
import { requestNotchFocus } from '../../services/islandCommands'
import { isComposingKey } from '../../utils/keyboardShortcuts'
import type { ChatMessage } from '../../types/agent'
import { displayedRows, findMatches, transcriptRows, type SearchRow } from './chatSearchRows'
import { ChatCopyButton } from './ChatCopyButton'
import './ChatSearch.css'

interface ChatSearchProps {
  inputRef: RefObject<HTMLInputElement | null>
  messages: ChatMessage[]
  subagentMessages?: ParsedMessage[]
  fontSize: string
  historyCount?: number
  historySessionId?: string
  agentName: string
  onClose: () => void
}

export function ChatSearch({
  inputRef, messages, subagentMessages, fontSize, historyCount, historySessionId, agentName, onClose,
}: ChatSearchProps) {
  const { t } = useTranslation()
  const [value, setValue] = useState('')
  const [index, setIndex] = useState(0)
  const [history, setHistory] = useState<SearchRow[] | null>(null)
  const [retry, setRetry] = useState(0)
  const query = value.trim()
  const readHistory = Boolean(query && historySessionId)
  const loading = readHistory && !history
  const partial = readHistory && history?.length === 0

  useLayoutEffect(() => {
    void requestNotchFocus(true)
    inputRef.current?.focus({ preventScroll: true })
  }, [inputRef])

  useEffect(() => {
    if (!readHistory || !historySessionId) return
    let cancelled = false
    const timer = window.setTimeout(() => {
      void getChatSearchHistory(historySessionId)
        .then(parsed => {
          if (!cancelled) setHistory(transcriptRows(parsed))
        })
        .catch(() => {
          if (!cancelled) setHistory([])
        })
    }, 120)
    return () => {
      cancelled = true
      window.clearTimeout(timer)
    }
  }, [historySessionId, historyCount, readHistory, retry])

  const rows = useMemo(() => {
    if (subagentMessages) return transcriptRows(subagentMessages)
    if (readHistory && history?.length) return history
    return displayedRows(messages)
  }, [history, messages, readHistory, subagentMessages])
  const matches = useMemo(() => findMatches(rows, loading ? '' : query), [rows, query, loading])
  const position = Math.min(index, matches.length - 1)
  const current = matches.at(position)
  const navigate = (delta: number) => {
    if (matches.length) setIndex((position + delta + matches.length) % matches.length)
    inputRef.current?.focus({ preventScroll: true })
  }

  return (
    <div className={`chat-search${query ? ' chat-search--active' : ''}`} data-no-drag>
      <div role="search" className="chat-search__bar" onKeyDown={event => {
        event.stopPropagation()
        if (isComposingKey(event.nativeEvent)) return
        if (event.key === 'Enter' && event.target === inputRef.current) {
          event.preventDefault()
          navigate(event.shiftKey ? -1 : 1)
        }
      }}>
        <div className="chat-search__field">
          <input
            ref={inputRef}
            type="text"
            role="searchbox"
            autoComplete="off"
            spellCheck={false}
            aria-label={t('notch.chatSearch.label')}
            placeholder={t('notch.chatSearch.placeholder')}
            value={value}
            onChange={event => {
              setValue(event.target.value)
              setIndex(0)
              if (!event.target.value.trim()) setHistory(null)
            }}
          />
          <span className="chat-search__count" role="status">
            {loading ? '…' : query && `${position + 1} / ${matches.length}`}
          </span>
        </div>
        {current && (
          <ChatCopyButton
            key={current.row}
            kind="match"
            text={rows[current.row].text}
            onActivate={() => inputRef.current?.focus({ preventScroll: true })}
          />
        )}
        {([-1, 1] as const).map(direction => {
          const label = t(direction < 0 ? 'notch.chatSearch.previous' : 'notch.chatSearch.next')
          return (
            <button type="button" key={direction} disabled={matches.length < 2}
              aria-label={label} title={`${label} (${direction < 0 ? 'Shift + ' : ''}Enter)`}
              onClick={() => navigate(direction)}>
              <svg width="14" height="14" viewBox="0 0 16 16" fill="none" aria-hidden>
                <path d={direction < 0 ? 'M3 10L8 5L13 10' : 'M3 6L8 11L13 6'} />
              </svg>
            </button>
          )
        })}
        <button type="button" onClick={onClose} title={`${t('notch.chatSearch.close')} (Esc)`} aria-label={t('notch.chatSearch.close')}>
          <svg width="14" height="14" viewBox="0 0 16 16" fill="none" aria-hidden>
            <path d="M4 4L12 12M4 12L12 4" />
          </svg>
        </button>
      </div>
      {partial && (
        <div className="chat-search__notice" role="status">
          {t('notch.chatSearch.partial')}
          <button type="button" onClick={() => {
            setHistory(null)
            setRetry(retry + 1)
            inputRef.current?.focus()
          }}>{t('notch.chatSearch.retry')}</button>
        </div>
      )}
      {query && (current ? (
        <SearchContext key={current.row} rows={rows} current={current} agentName={agentName} fontSize={fontSize} />
      ) : (
        <div className="chat-search__empty" role="status">
          {t(loading ? 'notch.chatSearch.loading' : 'notch.chatSearch.noMatches')}
        </div>
      ))}
    </div>
  )
}

function SearchContext({ rows, current, agentName, fontSize }: {
  rows: SearchRow[]
  current: { row: number; start: number; end: number }
  agentName: string
  fontSize: string
}) {
  const { t } = useTranslation()
  const currentRef = useRef<HTMLElement>(null)
  const contextRef = useRef<HTMLDivElement>(null)
  const [before, setBefore] = useState(2)
  const [after, setAfter] = useState(2)
  const first = Math.max(0, current.row - before)
  const last = Math.min(rows.length, current.row + after + 1)

  useLayoutEffect(() => {
    currentRef.current?.scrollIntoView?.({ block: 'center', inline: 'nearest' })
  }, [current.start, current.end])

  const prepend = () => {
    const context = contextRef.current
    if (!context) return
    const { scrollHeight, scrollTop } = context
    setBefore(before + 5)
    requestAnimationFrame(() => {
      context.scrollTop = scrollTop + context.scrollHeight - scrollHeight
    })
  }

  return (
    <div className="chat-search__context glass-scroll selectable" style={{ fontSize }} ref={contextRef}>
      {first > 0 && <button type="button" onClick={prepend}>{t('notch.chatSearch.earlier')}</button>}
      {rows.slice(first, last).map(({ role, text, timestamp }, offset) => {
        const selected = first + offset === current.row
        return (
          <div key={first + offset} className={`chat-search__row chat-search__row--${role}`} aria-current={selected || undefined}>
            <div className="chat-search__source">
              {role === 'assistant' ? agentName : t(`notch.chatSearch.${role}`)}
              {timestamp != null && Number.isFinite(timestamp) && (
                <time>{new Date(timestamp).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}</time>
              )}
            </div>
            <div className="chat-search__text">{selected ? (
              <>{text.slice(0, current.start)}<mark ref={currentRef}>{text.slice(current.start, current.end)}</mark>{text.slice(current.end)}</>
            ) : text}</div>
          </div>
        )
      })}
      {last < rows.length && <button type="button" onClick={() => setAfter(after + 5)}>{t('notch.chatSearch.later')}</button>}
    </div>
  )
}
