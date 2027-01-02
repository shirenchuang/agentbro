import { useEffect, useLayoutEffect, useRef, useState, type Ref } from 'react'
import { createPortal } from 'react-dom'
import { useTranslation } from 'react-i18next'
import { useSessionEvents, type SessionSyncStatus } from '../../../hooks/useTauri'
import { isTauri, jumpToTerminal } from '../../../services/tauriApi'
import { useConfigStore } from '../../../stores/configStore'
import { selectSessionList, useSessionStore } from '../../../stores/sessionStore'
import { getSessionAppLabel, getSessionTerminalLabel, isSessionPastDisplayTimeout, timestampToMs } from '../../../utils/sessionDisplay'
import { isComposingKey } from '../../../utils/keyboardShortcuts'
import { primaryModifierName } from '../../../utils/platform'
import { formatDurationShort } from '../../../utils/time'
import { formatTokens } from '../../../utils/tokens'
import { PlatformIcon } from '../../platform/PlatformIcon'
import { boardItem, lanes, matchesBoardSearch, nextReview, reviewTargets, type BoardItem, type BoardSelection, type ReviewQueue } from './taskBoard'
import { TaskBoardConversation } from './TaskBoardConversation'
import { TaskBoardReply } from './TaskBoardReply'
import './TaskBoardSection.css'

const paths = {
  attention: 'M10 6v5m0 3h.01M18 10a8 8 0 1 1-16 0 8 8 0 0 1 16 0',
  running: 'M10 2a8 8 0 1 0 8 8M14 3l3 3m-7 4 5-5',
  done: 'm6 10 3 3 5-6M18 10a8 8 0 1 1-16 0 8 8 0 0 1 16 0',
  idle: 'M8 7v6m4-6v6m6-3a8 8 0 1 1-16 0 8 8 0 0 1 16 0',
  jump: 'M5 15 15 5M6 5h9v9',
  refresh: 'M17 4v5h-5M16.7 9a7 7 0 1 0-.7 4',
  folder: 'M2 6V4h6l2 2h8v10H2V6Z',
  branch: 'M4 3v10q0 3 3 3h5M4 6h8m4 0a2 2 0 1 1-4 0 2 2 0 0 1 4 0m0 10a2 2 0 1 1-4 0 2 2 0 0 1 4 0',
  conversation: 'M4 3h12a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H8l-5 3v-3a2 2 0 0 1-1-2V5a2 2 0 0 1 2-2Zm2 4h8m-8 4h5',
  close: 'm5 5 10 10M5 15 15 5',
  search: 'M14 8.5a5.5 5.5 0 1 1-11 0 5.5 5.5 0 0 1 11 0ZM12.5 12.5 17 17',
}

function Icon({ name }: { name: keyof typeof paths }) {
  return (
    <svg width="16" height="16" viewBox="0 0 20 20" aria-hidden="true" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round">
      <path d={paths[name]} />
    </svg>
  )
}

function projectOptions(items: BoardItem[]) {
  const projects = new Map(items.map(item => [item.projectId, item]))
  const names = new Set<string>()
  const repeated = new Set<string>()
  for (const { project } of projects.values()) {
    if (names.has(project)) repeated.add(project)
    names.add(project)
  }
  return new Map(Array.from(projects, ([id, item]) => {
    const path = repeated.has(item.project) ? item.session.cwd : null
    return [id, [item.project, item.source, path].filter(Boolean).join(' · ')] as const
  }).sort((a, b) => a[1].localeCompare(b[1])))
}

function isFindShortcut(event: KeyboardEvent) {
  return !event.defaultPrevented && !isComposingKey(event) && (event.metaKey || event.ctrlKey)
    && !event.altKey && !event.shiftKey && event.key.toLowerCase() === 'f'
}

export function TaskBoardSection() {
  const { t } = useTranslation()
  const [sync, setSync] = useState<SessionSyncStatus>(() => isTauri() ? 'loading' : 'manual')
  const refresh = useSessionEvents('events', setSync)
  const sessions = useSessionStore(selectSessionList)
  const timeout = useConfigStore(s => s.sessionTimeoutMinutes)
  const [project, setProject] = useState('')
  const [agent, setAgent] = useState('')
  const [focus, setFocus] = useState(false)
  const [query, setQuery] = useState('')
  const search = useRef<HTMLInputElement>(null)
  const [selected, setSelected] = useState<BoardSelection | null>(null)
  useEffect(() => {
    if (selected) return
    const find = (event: KeyboardEvent) => {
      if (!isFindShortcut(event) || !search.current || document.querySelector('dialog[open]')) return
      event.preventDefault()
      search.current.focus()
      search.current.select()
    }
    window.addEventListener('keydown', find)
    return () => window.removeEventListener('keydown', find)
  }, [selected])
  const [receipt, setReceipt] = useState<{ label: string } | null>(null)
  useEffect(() => {
    if (!receipt) return
    const timer = window.setTimeout(() => setReceipt(null), 3000)
    return () => window.clearTimeout(timer)
  }, [receipt])
  const startButton = useRef<HTMLButtonElement>(null)
  const selectedCard = useRef<HTMLButtonElement>(null)
  const focusFilter = useRef<HTMLButtonElement>(null)
  const [jumping, setJumping] = useState<string | null>(null)
  const [jumpError, setJumpError] = useState<string | null>(null)
  const [now, setNow] = useState(Date.now)
  useEffect(() => {
    if (!sessions.length) return
    const timer = window.setInterval(() => setNow(Date.now()), 30_000)
    return () => window.clearInterval(timer)
  }, [sessions.length])

  const items = sessions.filter(session => !isSessionPastDisplayTimeout(session, timeout, now)).map(boardItem)
    .sort((a, b) => b.activity - a.activity || a.session.id.localeCompare(b.session.id))
  const projects = projectOptions(items)
  const agents = [...new Set(items.map(item => item.agent))].sort()
  if (project && !projects.has(project)) setProject('')
  if (agent && !agents.includes(agent)) setAgent('')
  const terms = query.normalize('NFKC').toLowerCase().split(/\s+/).filter(Boolean)
  const matches = (item: BoardItem) => (!project || item.projectId === project)
    && (!agent || item.agent === agent) && (!focus || item.lane === 'attention')
    && matchesBoardSearch(item, terms)
  const visible = items.filter(matches)
  const targets = reviewTargets(visible)
  const startReview = () => {
    if (!targets.length) return
    const { id, requestKey } = targets[0]
    setSelected({ id, requestKey, queue: { targets, index: 0, submitted: false } })
  }
  const detail = items.find(item => item.session.id === selected?.id)
  const openDetails = (item: BoardItem) => setSelected({ id: item.session.id, requestKey: item.request?.key })
  if (selected && !detail) setSelected(selected.queue ? nextReview(selected.queue, visible, false) : null)
  const filtered = Boolean(project || agent || focus || terms.length)

  const jump = async (id: string) => {
    if (jumping) return
    setJumpError(null)
    setJumping(id)
    try {
      await jumpToTerminal(id)
    } catch {
      setJumpError(id)
    } finally {
      setJumping(null)
    }
  }

  const closeDetails = () => {
    const target = (selected?.queue && startButton.current) || selectedCard.current || focusFilter.current
    target?.focus()
    setSelected(null)
  }

  const finishReview = (submitted: boolean) => {
    if (selected?.queue) {
      const live = useSessionStore.getState().sessionList.map(boardItem).filter(matches)
      const next = nextReview(selected.queue, live, submitted)
      if (next) {
        setSelected(next)
        return
      }
    }
    if (submitted && detail) setReceipt({ label: detail.label })
    closeDetails()
  }

  const reset = () => {
    setQuery('')
    setProject('')
    setAgent('')
    setFocus(false)
  }

  return (
    <section className="task-board" aria-labelledby="task-board-title">
      <header className="task-board__heading">
        <div>
          <h2 id="task-board-title">{t('taskBoard.title')}</h2>
          <p aria-live="polite">{t('taskBoard.summary', { total: visible.length, agents: new Set(visible.map(item => item.agent)).size, projects: new Set(visible.map(item => item.projectId)).size })}</p>
        </div>
        <div className="task-board__sync">
          <span role="status" data-sync={sync}>{t(`taskBoard.sync.${sync}`)}</span>
          {isTauri() && (
            <button type="button" onClick={refresh} disabled={sync === 'loading'} title={t('taskBoard.refresh')} aria-label={t('taskBoard.refresh')}>
              <Icon name="refresh" />
            </button>
          )}
        </div>
      </header>

      {sync === 'error' && <p role="alert" className="task-board__error">{t('taskBoard.readError')}</p>}
      {items.length > 0 ? (
        <>
          <div className="task-board__filters">
            <div className="task-board__search">
              <Icon name="search" />
              <input ref={search} type="search" autoComplete="off" autoCorrect="off" spellCheck={false}
                aria-label={t('taskBoard.search')} aria-keyshortcuts="Meta+f Control+f"
                placeholder={t('taskBoard.searchPlaceholder')} value={query}
                onChange={event => setQuery(event.target.value)}
                onKeyDown={event => {
                  if (event.key !== 'Escape' || !query || isComposingKey(event.nativeEvent)) return
                  event.preventDefault()
                  event.stopPropagation()
                  setQuery('')
                }} />
              {query ? (
                <button type="button" aria-label={t('notch.sessionSearch.clear')}
                  onClick={() => {
                    setQuery('')
                    search.current?.focus()
                  }}>
                  <Icon name="close" />
                </button>
              ) : <kbd aria-hidden="true">{primaryModifierName()}+F</kbd>}
            </div>
            <select value={project} aria-label={t('taskBoard.project')} onChange={e => setProject(e.target.value)}>
              <option value="">{t('taskBoard.allProjects')}</option>
              {[...projects].map(([id, name]) => <option key={id} value={id}>{name}</option>)}
            </select>
            <select value={agent} aria-label="Agent" onChange={e => setAgent(e.target.value)}>
              <option value="">{t('taskBoard.allAgents')}</option>
              {agents.map(name => <option key={name}>{name}</option>)}
            </select>
            <button type="button" className="task-board__focus" ref={focusFilter} aria-pressed={focus} onClick={() => setFocus(!focus)}>
              <Icon name="attention" />{t('taskBoard.focus')}
            </button>
            {filtered && <button type="button" className="task-board__reset" onClick={reset}>{t('taskBoard.reset')}</button>}
            {targets.length > 1 && (
              <button type="button" className="task-board__start" ref={startButton} onClick={startReview}
                disabled={sync === 'error' || sync === 'loading'}>
                {t('taskBoard.startReview', { total: targets.length })}<span aria-hidden="true">→</span>
              </button>
            )}
          </div>
          {visible.length > 0 ? (
            <div className={focus ? 'task-board__lanes task-board__lanes--focus' : 'task-board__lanes'}>
              {lanes.map(lane => {
                if (focus && lane !== 'attention') return null
                const group = visible.filter(item => item.lane === lane)
                const heading = t(`taskBoard.lanes.${lane}`)
                return (
                  <section key={lane} data-lane={lane} className="task-board__lane" aria-label={heading}>
                    <h3><Icon name={lane} />{heading}<span>{group.length}</span></h3>
                    <div className="task-board__stack">
                      {group.length === 0 && <p className="task-board__vacant">{t(`taskBoard.vacant.${lane}`)}</p>}
                      {group.map(item => (
                        <TaskCard key={item.session.id} item={item} now={now} onOpen={() => openDetails(item)}
                          openRef={selected?.id === item.session.id ? selectedCard : undefined}
                          onJump={() => jump(item.session.id)} busy={Boolean(jumping)} failed={jumpError === item.session.id} />
                      ))}
                    </div>
                  </section>
                )
              })}
            </div>
          ) : <p className="task-board__empty">{t(focus && !terms.length ? 'taskBoard.clear' : 'taskBoard.noMatches')}</p>}
        </>
      ) : sync !== 'error' && sync !== 'loading' && <p className="task-board__empty">{t('taskBoard.empty')}</p>}
      {detail && selected && (
        <TaskDetails key={JSON.stringify([selected.id, selected.requestKey])} item={detail} onClose={closeDetails} onJump={() => jump(detail.session.id)}
          requestKey={selected.requestKey} queue={selected.queue} onReview={() => openDetails(detail)} onFinish={finishReview}
          canReply={sync === 'live' || sync === 'manual'} busy={Boolean(jumping)} failed={jumpError === detail.session.id} />
      )}
      {receipt && createPortal(
        <div className="task-receipt" role="status">{t('taskBoard.submitted', { name: receipt.label })}</div>,
        document.body,
      )}
    </section>
  )
}

interface CardActions {
  item: BoardItem
  onJump: () => void
  busy: boolean
  failed: boolean
}

interface TaskCardProps extends CardActions {
  now: number
  openRef?: Ref<HTMLButtonElement>
  onOpen: () => void
}

function TaskCard({ item, now, openRef, onOpen, onJump, busy, failed }: TaskCardProps) {
  const { t } = useTranslation()
  const { session, agent, label, project, source, status, note, runningChildren, tasks, completed } = item
  const elapsed = Math.floor((now - (timestampToMs(session.startedAt) || now)) / 1000)
  const hasDraft = useSessionStore(state =>
    (item.request?.kind === 'question' && state.questionDrafts.has(session.id)) ||
    (item.request?.kind === 'plan' && state.planDrafts.has(session.id)))
  const action = item.request && t(`taskBoard.review.${item.request.kind}`)
  const jumpLabel = t('taskBoard.jumpTo', { name: label })
  return (
    <article className="task-card" data-state={status}>
      <button type="button" className="task-card__open" ref={openRef} onClick={onOpen}
        aria-label={[t('taskBoard.details', { name: label, agent }), project, t(`taskBoard.status.${status}`), hasDraft && t('taskBoard.draft'), action].filter(Boolean).join(' · ')}>
        <span className="task-card__agent">
          <PlatformIcon agentId={session.agentType} displayName={agent} size={22} />
          <strong>{agent}</strong>
          <span title={t('taskBoard.duration')}>{formatDurationShort(Math.max(elapsed, session.duration))}</span>
        </span>
        <strong className="task-card__title" title={label}>{label}</strong>
        <span className="task-card__project" title={session.cwd}>
          <Icon name="folder" /><span>{[project, source].filter(Boolean).join(' · ')}</span>
        </span>
        {tasks.length > 0 && (
          <span className="task-card__progress">
            <progress value={completed} max={tasks.length} aria-label={t('taskBoard.tasks')} />
            <span>{completed}/{tasks.length}</span>
          </span>
        )}
        <span className="task-card__state">
          <strong>{t(`taskBoard.status.${status}`)}</strong>
          {note && note !== label && <span title={note}>{note}</span>}
          {runningChildren > 0 && <span className="task-card__children" title={t('taskBoard.activeChildren')}><Icon name="branch" />{runningChildren}</span>}
        </span>
        {action && (
          <span className="task-card__action">
            {action}
            {hasDraft && <span className="task-card__draft">{t('taskBoard.draft')}</span>}
            <span aria-hidden="true">→</span>
          </span>
        )}
      </button>
      <button type="button" className="task-card__jump" title={jumpLabel} aria-label={jumpLabel} disabled={busy} onClick={onJump}>
        <Icon name="jump" />
      </button>
      {failed && <p className="task-board__error" role="alert">{t('notch.jumpFailed')}</p>}
    </article>
  )
}

interface TaskDetailsProps extends CardActions {
  requestKey?: string
  canReply: boolean
  onClose: () => void
  onReview: () => void
  queue?: ReviewQueue
  onFinish: (submitted: boolean) => void
}

function TaskDetails({ item, requestKey, canReply, onClose, onReview, queue, onFinish, onJump, busy, failed }: TaskDetailsProps) {
  const { t } = useTranslation()
  const dialog = useRef<HTMLDialogElement>(null)
  const [conversation, setConversation] = useState(false)
  const searchInput = useRef<HTMLInputElement>(null)
  const toggle = useRef<HTMLButtonElement>(null)
  const previousFocus = useRef<HTMLElement | null>(null)
  const openConversation = () => {
    if (conversation) {
      searchInput.current?.select()
      return
    }
    previousFocus.current = document.activeElement instanceof HTMLElement ? document.activeElement : toggle.current
    setConversation(true)
  }
  useLayoutEffect(() => {
    if (conversation || !previousFocus.current) return
    const target = previousFocus.current
    previousFocus.current = null
    if (target.isConnected) target.focus({ preventScroll: true })
    if (!dialog.current?.contains(document.activeElement)) toggle.current?.focus()
  }, [conversation])

  const [lockDecision, setLockDecision] = useState(Boolean(queue?.index))
  useEffect(() => {
    if (!lockDecision) return
    // A double click on the previous action must not decide the next request.
    const timer = window.setTimeout(() => setLockDecision(false), 500)
    return () => window.clearTimeout(timer)
  }, [lockDecision])
  const { session, label, agent, status, tasks, source, activeTools, project } = item
  const host = getSessionAppLabel(session) || getSessionTerminalLabel(session)
  const tokens = session.tokens.input + session.tokens.output + session.tokens.cacheRead + session.tokens.cacheCreate

  useEffect(() => {
    const element = dialog.current
    element?.showModal()
    return () => { if (element?.open) element.close() }
  }, [])

  const close = () => {
    dialog.current?.close()
    onClose()
  }

  const finish = (submitted: boolean) => {
    if (!dialog.current?.open) return
    dialog.current.close()
    onFinish(submitted)
  }

  const { request } = item
  const reply = useSessionStore(state =>
    request && request.key === requestKey ? state[`${request.kind}Replies`].get(session.id) : undefined)
  const sending = reply !== undefined && reply.error === undefined
  const needsResponse = status === 'permission' || status === 'question' || status === 'plan'
  return (
    <dialog className="task-details" data-review={Boolean(request)} ref={dialog} aria-labelledby="task-details-title"
      data-conversation={conversation}
      onKeyDownCapture={event => {
        if (isFindShortcut(event.nativeEvent)) {
          event.preventDefault()
          openConversation()
        }
      }}
      onCancel={event => {
        event.preventDefault()
        if (conversation) setConversation(false)
        else close()
      }}>
      <header>
        <PlatformIcon agentId={session.agentType} displayName={agent} size={26} />
        <strong>{agent}</strong>
        <span>{t(`taskBoard.status.${status}`)}</span>
        <button type="button" onClick={close} aria-label={t('settings.close')}><Icon name="close" /></button>
      </header>
      {queue && (
        <div className="task-details__queue">
          <span role="status">
            {queue.submitted && <strong>{t('taskBoard.previousSent')}</strong>}
            {t('taskBoard.reviewStep', { current: queue.index + 1, total: queue.targets.length })}
          </span>
          <button type="button" disabled={sending} onClick={() => finish(false)}>{t('taskBoard.skip')}</button>
        </div>
      )}
      <div className="task-details__body settings-scroll selectable">
        <h3 id="task-details-title">{label}</h3>
        <p>{[project, source, host, session.model, tokens > 0 && `${formatTokens(tokens)} tok`].filter(Boolean).join(' · ')}</p>
        {session.cwd && <code>{session.cwd}</code>}
        <code>{session.id}</code>
        {request && request.key === requestKey && (
          <TaskBoardReply sessionId={session.id} request={request} reply={reply} disabled={!canReply}
            lockDecision={lockDecision} onSent={() => finish(true)} />
        )}
        {request && request.key !== requestKey && (
          <div className="task-details__changed" role="status">
            {t(queue ? 'taskBoard.queueReplaced' : 'taskBoard.replaced')}
            {!queue && <button type="button" onClick={onReview}>{t(`taskBoard.review.${request.kind}`)}</button>}
          </div>
        )}
        {!request && needsResponse && <p className="task-details__prompt">{t('taskBoard.hostOnly')}</p>}
        {!request && !needsResponse && requestKey && <p role="status" className="task-details__prompt">{t('taskBoard.resolved')}</p>}
        {!request && item.note && item.note !== label && item.lane === 'attention' && <p className="task-details__prompt">{item.note}</p>}
        {session.phase === 'done' && session.responseText && <p className="task-details__summary">{session.responseText}</p>}
        {tasks.length > 0 && (
          <section>
            <h4>{t('taskBoard.tasks')} · {item.completed}/{tasks.length}</h4>
            {tasks.map(task => (
              <div key={task.id}><span>{task.name}</span><em>{t(`taskBoard.steps.${task.status}`)}</em></div>
            ))}
          </section>
        )}
        {session.subagents.length > 0 && (
          <section>
            <h4>{t('taskBoard.children')} · {session.subagents.length}</h4>
            {session.subagents.map(child => (
              <div key={child.agentId}>
                <span>{[child.name || child.agentType, child.description].filter(Boolean).join(' · ') || child.agentId}</span>
                <em>{t(`taskBoard.steps.${child.status}`)}</em>
              </div>
            ))}
          </section>
        )}
        {(activeTools.length > 0 || session.lastToolName) && (
          <section>
            <h4>{t(activeTools.length ? 'taskBoard.tools' : 'taskBoard.lastTool')}</h4>
            <p>{activeTools.length ? activeTools.map(tool => tool.toolName).join(' · ') : session.lastToolName}</p>
          </section>
        )}
      </div>
      {conversation && <TaskBoardConversation item={item} inputRef={searchInput} />}
      <footer>
        <button type="button" className="task-details__conversation" ref={toggle} aria-expanded={conversation}
          aria-keyshortcuts="Meta+f Control+f" onClick={() => conversation ? setConversation(false) : openConversation()}>
          <Icon name="conversation" />
          {t(conversation ? 'taskBoard.hideConversation' : 'taskBoard.showConversation')}
        </button>
        {failed && <p role="alert" className="task-board__error">{t('notch.jumpFailed')}</p>}
        <button type="button" onClick={onJump} disabled={busy}>{t('taskBoard.jump')}<Icon name="jump" /></button>
      </footer>
    </dialog>
  )
}
