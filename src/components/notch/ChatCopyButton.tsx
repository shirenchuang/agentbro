import { useEffect, useState, type MouseEvent } from 'react'
import { useTranslation } from 'react-i18next'
import { writeClipboardText } from '../../utils/clipboard'
import './ChatCopyButton.css'

interface ChatCopyButtonProps {
  text: string
  kind: 'message' | 'reply' | 'code' | 'match'
  onActivate?: () => void
}

export function ChatCopyButton({ text, kind, onActivate }: ChatCopyButtonProps) {
  const { t } = useTranslation()
  const [action, setAction] = useState<{ text: string; state: 'pending' | 'copied' | 'failed' } | null>(null)
  if (action && action.text !== text) setAction(null)
  const pending = action?.state === 'pending'
  const feedback = action && !pending ? t(`notch.chatCopy.${action.state}`) : ''
  const label = t(`notch.chatCopy.${kind}`)

  useEffect(() => {
    if (!action || pending) return
    const timer = window.setTimeout(() => setAction(null), 1800)
    return () => window.clearTimeout(timer)
  }, [action, pending])

  const copy = async (event: MouseEvent<HTMLButtonElement>) => {
    event.stopPropagation()
    if (pending) return
    const request = { text, state: 'pending' as const }
    setAction(request)
    onActivate?.()
    try {
      await writeClipboardText(text)
      setAction(current => current === request ? { text, state: 'copied' } : current)
    } catch {
      setAction(current => current === request ? { text, state: 'failed' } : current)
    }
  }

  return (
    <button
      type="button"
      className="chat-copy"
      data-no-drag
      data-state={action?.state}
      title={feedback || label}
      aria-label={label}
      aria-disabled={pending || undefined}
      onMouseDown={event => event.preventDefault()}
      onClick={copy}
      onKeyDown={event => {
        if (event.key === 'Enter' || event.key === ' ') event.stopPropagation()
      }}
    >
      <svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
        {action?.state === 'copied' ? (
          <path d="m2.5 8 3.5 3.5 7.5-8" />
        ) : action?.state === 'failed' ? (
          <><circle cx="8" cy="8" r="6" /><path d="M8 4.5v4m0 2.5h.01" /></>
        ) : (
          <><rect x="5.75" y="5.75" width="8" height="8" rx="1.5" /><path d="M3 10H2.5A1.25 1.25 0 0 1 1.25 8.75V2.5A1.25 1.25 0 0 1 2.5 1.25h6.25A1.25 1.25 0 0 1 10 2.5V3" /></>
        )}
      </svg>
      <span className={kind === 'code' ? undefined : 'chat-copy__status'} aria-live="polite">
        {feedback || (kind === 'code' ? label : '')}
      </span>
    </button>
  )
}
