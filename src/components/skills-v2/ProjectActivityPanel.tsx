import { useEffect, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { skillApiV2, type ProjectActivity, type ProjectConversationHistory, type ProjectDetail, type ProjectRecentConversation } from '../../services/skillApiV2'
import { captureProjectView } from '../../stores/skillStoreV2'
import { PreviewDialog } from './PreviewDialog'
import { projectSourceNames } from './projectSources'
import { writeClipboardText } from '../../utils/clipboard'

export function ProjectActivityPanel({ project }: { project: ProjectDetail }) {
  const { t } = useTranslation()
  const [activity, setActivity] = useState<ProjectActivity | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [history, setHistory] = useState<ProjectRecentConversation | null>(null)

  useEffect(() => {
    const view = captureProjectView(project.id)
    let disposed = false
    void skillApiV2.getProjectActivity(project.id).then((value) => {
      if (!disposed && view.isSelected()) {
        setActivity(value)
        setError(null)
      }
    }).catch((cause: unknown) => {
      if (!disposed && view.isSelected()) setError(String(cause))
    })
    return () => { disposed = true }
  }, [project])

  return (
    <section className="sm2__panel sm2__project-activity">
      {activity?.git && (
        <dl className="sm2__project-activity-git">
          <dt>{t('skills.projectImport.gitWorktree')}</dt>
          <dd><code>{activity.git.worktree}</code>{activity.git.branch && <span> · {activity.git.branch}</span>}</dd>
          <dt>{t('skills.projectImport.gitCommon')}</dt>
          <dd><code>{activity.git.commonDirectory}</code></dd>
        </dl>
      )}
      <h4>{t('skills.projectActivity.recent')}</h4>
      {!activity && !error && <p role="status">{t('skills.conversationMigration.loading')}</p>}
      {error && <p className="sm2__error" role="alert">{error}</p>}
      {!!activity?.unavailableSources.length && (
        <p className="sm2__notice sm2__notice--warn">
          {t('skills.projectImport.unavailableSources', { sources: activity.unavailableSources.map((source) => projectSourceNames[source]).join(', ') })}
        </p>
      )}
      {activity && !activity.conversations.length && <p>{t('skills.conversationMigration.empty')}</p>}
      <ul className="sm2__project-recent-conversations">
        {activity?.conversations.map((item) => (
          <li key={`${item.source}:${item.id}`}>
            <div>
              <strong>{item.title || projectSourceNames[item.source]}</strong>
              <code>{item.cwd}</code>
              <span>{projectSourceNames[item.source]}</span>
              {item.archived && <span> · {t('skills.conversationMigration.archived')}</span>}
              {item.updatedAt && <time dateTime={item.updatedAt}> · {new Date(item.updatedAt).toLocaleString()}</time>}
            </div>
            <button className="sm2__btn" onClick={() => setHistory(item)}>{t('skills.projectActivity.viewHistory')}</button>
          </li>
        ))}
      </ul>
      {history && <ProjectHistoryDialog projectId={project.id} session={history} onClose={() => setHistory(null)} />}
    </section>
  )
}

function ProjectHistoryDialog({ projectId, session, onClose }: { projectId: string; session: ProjectRecentConversation; onClose: () => void }) {
  const { t } = useTranslation()
  const [history, setHistory] = useState<ProjectConversationHistory | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [copied, setCopied] = useState(false)
  const [opening, setOpening] = useState(false)

  useEffect(() => {
    const view = captureProjectView(projectId)
    let disposed = false
    void skillApiV2.readProjectConversation(projectId, session.source, session.id).then((value) => {
      if (!disposed && view.isSelected()) setHistory(value)
    }).catch((cause: unknown) => {
      if (!disposed && view.isSelected()) setError(String(cause))
    })
    return () => { disposed = true }
  }, [projectId, session.id, session.source])

  const openSession = async () => {
    const view = captureProjectView(projectId)
    if (!view.isSelected()) return
    setOpening(true)
    setError(null)
    try {
      if (session.source === 'codex') await skillApiV2.openMigratedCodexThread(session.id)
      if (session.source === 'claude-code') {
        await writeClipboardText(`claude --resume ${session.id}`)
        if (view.isSelected()) setCopied(true)
      }
    } catch (cause) {
      if (view.isSelected()) setError(String(cause))
    } finally {
      if (view.isSelected()) setOpening(false)
    }
  }
  const canContinue = session.source === 'codex' || (session.source === 'claude-code' && session.directoryExists)

  return (
    <PreviewDialog
      title={session.title || projectSourceNames[session.source]}
      busy={opening}
      onCancel={onClose}
      onConfirm={openSession}
      actions={(
        <>
          <button className="sm2__btn" disabled={opening} onClick={onClose}>{t('skills.projectActivity.close')}</button>
          {canContinue && <button className="sm2__btn sm2__btn--primary" disabled={opening} onClick={() => void openSession()}>
            {t(session.source === 'codex' ? 'skills.conversationMigration.openCodex' : 'skills.conversationMigration.copyResume')}
          </button>}
        </>
      )}
    >
      <code>{session.cwd}</code>
      {!session.directoryExists && <p>{t('skills.conversationMigration.missingFolder')}</p>}
      {copied && <p role="status">{t('skills.conversationMigration.resumeCwd', { directory: session.cwd })}</p>}
      {!history && !error && <p role="status">{t('skills.conversationMigration.loading')}</p>}
      {error && <p className="sm2__error" role="alert">{error}</p>}
      {history?.readIssue && <p>{t(history.messages.length ? 'skills.conversationMigration.partiallyReadable' : 'skills.conversationMigration.unreadable')}</p>}
      {!!history?.earlierMessages && <p>{t('skills.projectActivity.earlierMessages', { count: history.earlierMessages })}</p>}
      <div className="sm2__project-conversation-history">
        {history?.messages.map((message) => (
          <article key={message.id}>
            <strong>{t(`skills.conversationMigration.${message.role}`)}</strong>
            {message.timestamp && <time dateTime={message.timestamp}>{new Date(message.timestamp).toLocaleString()}</time>}
            <p>{message.text}</p>
          </article>
        ))}
      </div>
    </PreviewDialog>
  )
}
