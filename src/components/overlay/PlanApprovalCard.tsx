import { useEffect } from 'react'
import { useTranslation } from 'react-i18next'
import ReactMarkdown from 'react-markdown'
import remarkGfm from 'remark-gfm'
import type { OverlayItem, SessionState, SubagentInfo } from '../../types/agent'
import { answerDisplayedPlan, planReplyError, useSessionStore, type PlanIdentity } from '../../stores/sessionStore'
import { formatPlanMarkdown, parsePlanPermission } from '../../utils/plan'
import { islandActionProps } from '../../utils/islandActions'
import { isComposingKey } from '../../utils/keyboardShortcuts'
import { OverlayCard } from './OverlayCard'
import { usePlanReview } from '../../hooks/usePlanReview'
import { PlanComments, PlanCommentToggle } from '../notch/PlanComments'
import './PlanApprovalCard.css'

interface PlanApprovalCardProps {
  overlay: OverlayItem
  session: SessionState
  onJumpToTerminal?: () => void
  onShowSessions?: () => void
  onDismiss: () => void
  onDraftStateChange?: (hasDraft: boolean) => void
  sessionCount?: number
}

function subagentStatusLabel(status: SubagentInfo['status']) {
  if (status === 'running') return '运行中'
  if (status === 'completed') return '完成'
  return '失败'
}

function CompactSubagentSummary({ subagents }: { subagents: SubagentInfo[] }) {
  if (subagents.length === 0) return null

  return (
    <div className="plan-approval__subagents">
      <div className="plan-approval__subagents-header">
        <span className="plan-approval__subagents-icon">⑂</span>
        <span>Subagents ({subagents.length})</span>
      </div>
      <div className="plan-approval__subagents-list">
        {subagents.map((subagent) => {
          const title = subagent.name ? `@${subagent.name}` : (subagent.agentType || `@${subagent.agentId.slice(0, 8)}`)
          const detail = subagent.description || subagent.lastAssistantMessage

          return (
            <div key={subagent.agentId} className="plan-approval__subagent">
              <span className={`plan-approval__subagent-dot plan-approval__subagent-dot--${subagent.status}`} />
              <span className="plan-approval__subagent-title">{title}</span>
              {detail && <span className="plan-approval__subagent-detail">({detail})</span>}
              <span className={`plan-approval__subagent-status plan-approval__subagent-status--${subagent.status}`}>
                {subagentStatusLabel(subagent.status)}
              </span>
            </div>
          )
        })}
      </div>
    </div>
  )
}

export function PlanApprovalCard({ overlay, session, onJumpToTerminal, onShowSessions, onDismiss, onDraftStateChange, sessionCount }: PlanApprovalCardProps) {
  const { t } = useTranslation()
  const data = overlay.data as PlanIdentity & { planContent: string; requestedPermissions?: Array<string | { tool: string; prompt: string }> }
  const error = useSessionStore((state) => planReplyError(state, session.id, data))
  const review = usePlanReview(session.id, data)
  const hasDraft = Boolean(review.message)

  useEffect(() => {
    onDraftStateChange?.(hasDraft)
  }, [hasDraft, onDraftStateChange])

  useEffect(() => () => onDraftStateChange?.(false), [onDraftStateChange])

  const submitPlan = (mode: string, message?: string) => {
    void answerDisplayedPlan(session.id, data, mode, message)
  }

  const handleSendFeedback = () => {
    if (review.message) submitPlan('feedback', review.message)
  }

  return (
    <OverlayCard
      session={session}
      onDismiss={onDismiss}
      onShowSessions={onShowSessions}
      sessionCount={sessionCount}
      onCardClick={onJumpToTerminal}
      className="overlay-card--plan-approval"
      bodyClassName="plan-approval"
      controls={
        <div className="plan-approval__controls">
          <div className="plan-approval__input-row">
            <input
              className="plan-approval__input"
              data-has-draft={hasDraft ? 'true' : 'false'}
              placeholder={t('notch.planFeedback', { defaultValue: 'Tell Claude what to change...' })}
              value={review.feedback}
              onChange={(e) => review.setFeedback(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter' && !isComposingKey(e.nativeEvent)) handleSendFeedback()
              }}
            />
          </div>
          <div className="plan-approval__actions">
            <button
              type="button"
              className="plan-approval__btn plan-approval__btn--feedback"
              {...islandActionProps(hasDraft ? handleSendFeedback : () => submitPlan('manual'))}
            >
              {hasDraft ? t('notch.sendFeedback', { defaultValue: 'Send Feedback' }) : t('notch.manualReview', { defaultValue: 'Manual Review' })}
            </button>
            <button
              type="button"
              className="plan-approval__btn plan-approval__btn--accept"
              {...islandActionProps(() => submitPlan('acceptEdits'))}
            >
              {t('notch.acceptEdits', { defaultValue: 'Accept Edits' })}
            </button>
            <button
              type="button"
              className="plan-approval__btn plan-approval__btn--auto"
              {...islandActionProps(() => submitPlan('bypassPermissions'))}
            >
              {t('notch.autoApprovePerms', { defaultValue: 'Auto' })}
            </button>
          </div>
          {error && <div className="plan-approval__error" role="alert">{error}</div>}
        </div>
      }
    >
      <CompactSubagentSummary subagents={session.subagents || []} />

      {/* Plan header */}
      <div className="plan-approval__header">
        {data.planTitle && <span className="plan-approval__title">{data.planTitle}</span>}
        <PlanCommentToggle review={review} />
        <span className="plan-approval__tag">{t('notch.plan', { defaultValue: '\u8BA1\u5212' })}</span>
      </div>

      {/* Markdown content */}
      <div className="plan-approval__content" data-no-jump={review.open ? '' : undefined}>
        {review.open ? <PlanComments review={review} /> : (
          <ReactMarkdown remarkPlugins={[remarkGfm]}>
            {formatPlanMarkdown(data.planContent)}
          </ReactMarkdown>
        )}
      </div>

      {/* Requested permissions */}
      {data.requestedPermissions && data.requestedPermissions.length > 0 && (
        <div className="plan-approval__perms">
          <span className="plan-approval__perms-label">{t('notch.requestedPermissions', { defaultValue: '请求的权限:' })}</span>
          <ul className="plan-approval__perms-list">
            {data.requestedPermissions.map((p, i) => {
              const permission = typeof p === 'string' ? parsePlanPermission(p) : p
              return (
                <li key={i} className="plan-approval__perm-item">
                  <span className="plan-approval__perm-copy">
                    <span className="plan-approval__perm-tool">{permission.tool}</span>
                    {permission.prompt && <span className="plan-approval__perm-prompt">: {permission.prompt}</span>}
                  </span>
                </li>
              )
            })}
          </ul>
        </div>
      )}

    </OverlayCard>
  )
}
