import { useEffect, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { open, save } from '@tauri-apps/plugin-dialog'
import { join } from '@tauri-apps/api/path'
import { skillApiV2, type ConversationMigrationDirection, type ConversationMigrationPreview, type ConversationMigrationSelection, type MigratedConversation, type ProjectConversationSummary } from '../../services/skillApiV2'
import { agentApi } from '../../services/agentApi'
import { captureProjectView } from '../../stores/skillStoreV2'
import { PreviewDialog } from './PreviewDialog'
import { writeClipboardText } from '../../utils/clipboard'
import './ProjectConversationMigration.css'

const agents = { codex: 'Codex', zcode: 'ZCode', 'claude-code': 'Claude Code', antigravity: 'Antigravity', opencode: 'OpenCode' }

const directions = [
  { id: 'zcodeToCodex', source: 'zcode', target: 'codex' },
  { id: 'codexToZcode', source: 'codex', target: 'zcode' },
  { id: 'claudeCodeToCodex', source: 'claude-code', target: 'codex' },
  { id: 'codexToClaudeCode', source: 'codex', target: 'claude-code' },
  { id: 'claudeCodeToZcode', source: 'claude-code', target: 'zcode' },
  { id: 'zcodeToClaudeCode', source: 'zcode', target: 'claude-code' },
  { id: 'antigravityToCodex', source: 'antigravity', target: 'codex' },
  { id: 'codexToAntigravity', source: 'codex', target: 'antigravity' },
  { id: 'antigravityToClaudeCode', source: 'antigravity', target: 'claude-code' },
  { id: 'claudeCodeToAntigravity', source: 'claude-code', target: 'antigravity' },
  { id: 'antigravityToZcode', source: 'antigravity', target: 'zcode' },
  { id: 'zcodeToAntigravity', source: 'zcode', target: 'antigravity' },
  { id: 'opencodeToCodex', source: 'opencode', target: 'codex' },
  { id: 'codexToOpencode', source: 'codex', target: 'opencode' },
  { id: 'opencodeToClaudeCode', source: 'opencode', target: 'claude-code' },
  { id: 'claudeCodeToOpencode', source: 'claude-code', target: 'opencode' },
  { id: 'opencodeToZcode', source: 'opencode', target: 'zcode' },
  { id: 'zcodeToOpencode', source: 'zcode', target: 'opencode' },
  { id: 'opencodeToAntigravity', source: 'opencode', target: 'antigravity' },
  { id: 'antigravityToOpencode', source: 'antigravity', target: 'opencode' },
] as const

export function ProjectConversationMigration({ projectId, rootPath }: { projectId: string; rootPath: string }) {
  const { t } = useTranslation()
  const [direction, setDirection] = useState<ConversationMigrationDirection>('zcodeToCodex')
  return (
    <>
      <label className="sm2-conversation-migration__direction">
        <span>{t('skills.conversationMigration.directionLabel')}</span>
        <select className="sm2__search" value={direction} onChange={(event) => {
          const option = directions.find((item) => item.id === event.currentTarget.value)
          if (option) setDirection(option.id)
        }}>
          {directions.map(({ id, source, target }) => (
            <option key={id} value={id}>{agents[source]} → {agents[target]}</option>
          ))}
        </select>
      </label>
      <ConversationSelection key={direction} direction={direction} projectId={projectId} rootPath={rootPath} />
    </>
  )
}

function ConversationSelection({ direction, projectId, rootPath }: {
  direction: ConversationMigrationDirection
  projectId: string
  rootPath: string
}) {
  const { t } = useTranslation()
  const [sessions, setSessions] = useState<ProjectConversationSummary[] | null>(null)
  const [selected, setSelected] = useState<string[]>([])
  const [targetDirectory, setTargetDirectory] = useState(rootPath)
  const [preview, setPreview] = useState<{ selection: ConversationMigrationSelection; value: ConversationMigrationPreview } | null>(null)
  const [result, setResult] = useState<{ conversations: MigratedConversation[]; directory: string } | null>(null)
  const [copiedResume, setCopiedResume] = useState(false)
  const [targetError, setTargetError] = useState<string | null>(null)
  const targetActionPending = useRef(false)
  const [saved, setSaved] = useState(false)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const target = directions.find((item) => item.id === direction)?.target ?? 'codex'
  const handoffOnly = target === 'antigravity'

  useEffect(() => {
    let cancelled = false
    void skillApiV2.listProjectConversations(projectId, direction)
      .then((items) => { if (!cancelled) setSessions(items) })
      .catch((cause: unknown) => { if (!cancelled) setError(String(cause)) })
    return () => { cancelled = true }
  }, [direction, projectId])

  const chooseFolder = async () => {
    const view = captureProjectView(projectId)
    try {
      const path = await open({ directory: true, multiple: false, defaultPath: targetDirectory })
      if (typeof path === 'string' && view.isSelected()) setTargetDirectory(path)
    } catch (cause) {
      if (view.isSelected()) setError(String(cause))
    }
  }

  const review = async () => {
    const view = captureProjectView(projectId)
    const selection = { projectId, sessionIds: selected, targetDirectory, direction }
    setBusy(true)
    setError(null)
    setSaved(false)
    try {
      const value = await skillApiV2.previewProjectConversationMigration(selection)
      if (view.isSelected()) setPreview({ selection, value })
    } catch (cause) {
      if (view.isSelected()) setError(String(cause))
    } finally {
      if (view.isSelected()) setBusy(false)
    }
  }

  const apply = async (action: 'migrate' | 'export' | 'markdown') => {
    if (!preview) return
    const view = captureProjectView(projectId)
    setBusy(true)
    setError(null)
    try {
      const { selection, value } = preview
      if (action !== 'migrate') {
        const markdown = action === 'markdown'
        const path = await save({
          defaultPath: markdown
            ? await join(value.bundle.targetDirectory, 'conversation-handoff.md')
            : 'conversation-handoff.zip',
          filters: [{ name: markdown ? 'Markdown' : t('skills.conversationMigration.archive'), extensions: [markdown ? 'md' : 'zip'] }],
        })
        if (!path || !view.isSelected()) return
        await skillApiV2.exportProjectConversationHandoff(selection, value.revision, path)
        if (view.isSelected()) setSaved(true)
      } else {
        const migrated = await skillApiV2.migrateProjectConversations(selection, value.revision)
        if (view.isSelected()) {
          setResult({ conversations: migrated, directory: value.bundle.targetDirectory })
          setCopiedResume(false)
          setTargetError(null)
        }
      }
      if (view.isSelected()) setPreview(null)
    } catch (cause) {
      if (view.isSelected()) setError(String(cause))
    } finally {
      if (view.isSelected()) setBusy(false)
    }
  }

  const title = (row: ProjectConversationSummary) => row.title || row.id
  const text = (key: string) => t('skills.conversationMigration.' + key)
  const openTarget = async (id: string) => {
    const view = captureProjectView(projectId)
    if (busy || targetActionPending.current || !view.isSelected()) return
    targetActionPending.current = true
    setBusy(true)
    setTargetError(null)
    setCopiedResume(false)
    try {
      if (target === 'codex') await skillApiV2.openMigratedCodexThread(id)
      else if (target === 'zcode') await agentApi.openApp('zcode')
      else if (target === 'claude-code' || target === 'opencode') {
        await writeClipboardText(target === 'opencode' ? `opencode --session ${id}` : `claude --resume ${id}`)
        if (view.isSelected()) setCopiedResume(true)
      }
    } catch (cause) {
      if (view.isSelected()) setTargetError(String(cause))
    } finally {
      targetActionPending.current = false
      if (view.isSelected()) setBusy(false)
    }
  }
  const openLabel = target === 'antigravity' ? null : { codex: 'openCodex', zcode: 'openZcode', 'claude-code': 'copyResume', opencode: 'copyResume' }[target]
  const migrateLabel = { codex: 'migrate', zcode: 'migrateZcode', 'claude-code': 'migrateClaude', antigravity: 'saveMarkdown', opencode: 'migrateOpencode' }[target]
  const confirmAction = handoffOnly ? 'markdown' : 'migrate'

  return (
    <section className="sm2-conversation-migration">
      {error && !preview && <div className="sm2__error" role="alert">{error}</div>}
      {sessions === null && !error && <p role="status">{text('loading')}</p>}
      {sessions?.length === 0 && <p>{text('empty')}</p>}
      {sessions && sessions.length > 0 && (
        <>
          <div className="sm2__btn-row">
            <button className="sm2__btn" disabled={busy || selected.length === sessions.length} onClick={() => setSelected(sessions.map((row) => row.id))}>{text('selectAll')}</button>
            <button className="sm2__btn" disabled={busy || selected.length === 0} onClick={() => setSelected([])}>{text('clear')}</button>
          </div>
          <div className="sm2-conversation-migration__sessions">
            {sessions.map((row) => (
              <label className="sm2-conversation-migration__session" key={row.id}>
                <input type="checkbox" disabled={busy} checked={selected.includes(row.id)} onChange={(event) => {
                  const checked = event.currentTarget.checked
                  setSelected((current) => checked ? [...current, row.id] : current.filter((id) => id !== row.id))
                }} />
                <span>
                  <strong>{title(row)}</strong>
                  {row.archived && <span> · {text('archived')}</span>}
                  {!row.directoryExists && <span> · {text('missingFolder')}</span>}
                  <code>{row.cwd}</code>
                </span>
              </label>
            ))}
          </div>
          <div className="sm2__btn-row sm2-conversation-migration__target">
            <span>{text('targetFolder')}</span>
            <code>{targetDirectory}</code>
            <button className="sm2__btn" disabled={busy} onClick={chooseFolder}>{text('chooseFolder')}</button>
          </div>
          <button className="sm2__btn sm2__btn--primary" disabled={busy || selected.length === 0} onClick={review}>{text('preview')}</button>
        </>
      )}
      {saved && <p role="status">{text('saved')}</p>}
      {result && result.conversations.length > 0 && (
        <>
          {(target === 'claude-code' || target === 'opencode') && <p>{t('skills.conversationMigration.resumeCwd', { directory: result.directory })}</p>}
          {copiedResume && <p role="status">{text('resumeCopied')}</p>}
          {targetError && <p className="sm2__error" role="alert">{targetError}</p>}
          <ul className="sm2-conversation-migration__results" aria-label={text('results')}>
            {result.conversations.map((row) => (
              <li key={row.sourceId}>
                <span>{sessions?.find((session) => session.id === row.sourceId)?.title || row.sourceId}</span>
                <span>{row.reused ? text('alreadyImported') : text('imported')}</span>
                <code>{row.targetId}</code>
                {openLabel && <button type="button" className="sm2__btn" disabled={busy} onClick={() => void openTarget(row.targetId)}>{text(openLabel)}</button>}
              </li>
            ))}
          </ul>
        </>
      )}
      {preview && (
        <PreviewDialog
          title={text('preview')}
          busy={busy}
          onCancel={() => setPreview(null)}
          onConfirm={() => void apply(confirmAction)}
          actions={(
            <>
              <button className="sm2__btn" disabled={busy} onClick={() => setPreview(null)}>{t('skills.cancel')}</button>
              <button className="sm2__btn" disabled={busy} onClick={() => void apply('export')}>{text('export')}</button>
              <button className="sm2__btn sm2__btn--primary" disabled={busy || !preview.value.bundle.conversations.some((row) => row.messages.length > 0)} onClick={() => void apply(confirmAction)}>{busy && !handoffOnly ? text('working') : text(migrateLabel)}</button>
            </>
          )}
        >
          {error && <div className="sm2__error" role="alert">{error}</div>}
          <dl className="sm2-conversation-migration__mapping">
            <dt>{text('sourceProject')}</dt><dd><code>{preview.value.bundle.projectRoot}</code></dd>
            <dt>{text('targetFolder')}</dt><dd><code>{preview.value.bundle.targetDirectory}</code></dd>
          </dl>
          {handoffOnly && <p>{text('antigravityHandoff')}</p>}
          {preview.value.bundle.conversations.map((row) => (
            <details className="sm2-conversation-migration__preview" key={row.id}>
              <summary>{title(row)} · {t('skills.conversationMigration.messageCount', { count: row.messages.length })}</summary>
              <code>{row.cwd}</code>
              {(row.git?.branch || row.git?.commit) && (
                <p>
                  {row.git.branch}
                  {row.git.branch && row.git.commit && ' · '}
                  {row.git.commit && <code>{row.git.commit}</code>}
                </p>
              )}
              {row.readIssue && <p>{text(row.messages.length ? 'partiallyReadable' : 'unreadable')}</p>}
              {row.returnContext && <p>{t('skills.conversationMigration.returnedHistory', { agent: agents[row.returnContext.originalAgent], id: row.returnContext.originalSessionId, count: row.returnContext.matchingMessages })}</p>}
              {row.messages.map((message, index) => (
                <article key={message.id}>
                  {row.returnContext?.matchingMessages === index && <p><strong>{text('continuedMessages')}</strong></p>}
                  <strong>{text(message.role)}</strong>
                  {message.timestamp && <time dateTime={message.timestamp}>{new Date(message.timestamp).toLocaleString()}</time>}
                  <p>{message.text}</p>
                </article>
              ))}
            </details>
          ))}
        </PreviewDialog>
      )}
    </section>
  )
}
