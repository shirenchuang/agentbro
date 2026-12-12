import { useTranslation } from 'react-i18next'
import { usePlanReview } from '../../../hooks/usePlanReview'
import { answerDisplayedPermission, answerDisplayedPlan, answerDisplayedQuestion, setQuestionDraft, useSessionStore, type QuestionAnswers } from '../../../stores/sessionStore'
import type { AskQuestion, PermissionRequest } from '../../../types/agent'
import { parseToolInput } from '../../../utils/permissionPreview'
import type { BoardRequest } from './taskBoard'
import './TaskBoardReply.css'

interface ReplyProps {
  sessionId: string
  request: BoardRequest
  disabled: boolean
  lockDecision: boolean
  reply?: { error?: string }
  onSent: () => void
}

type Submit = (result: Promise<boolean>) => void

export function TaskBoardReply({ sessionId, request, disabled, lockDecision, reply, onSent }: ReplyProps) {
  const { t } = useTranslation()
  const sending = reply !== undefined && reply.error === undefined
  const submit: Submit = async result => {
    if (await result) onSent()
  }

  return (
    <fieldset className="task-reply" disabled={disabled || sending} aria-busy={sending} aria-label={t(`taskBoard.review.${request.kind}`)}>
      {request.kind === 'permission' && (
        <PermissionReview permission={request.permission} locked={lockDecision}
          decide={allowed => submit(answerDisplayedPermission(sessionId, request.permission, allowed, false))} />
      )}
      {request.kind === 'plan' && <PlanReview sessionId={sessionId} request={request} submit={submit} locked={lockDecision} />}
      {request.kind === 'question' && (
        <QuestionReview locked={lockDecision} sessionId={sessionId} question={request.question} keys={request.keys}
          send={answer => submit(answerDisplayedQuestion(sessionId, request.question, answer))} />
      )}
      {sending && <p role="status">{t('taskBoard.submitting')}</p>}
      {disabled && <p role="alert">{t('taskBoard.waitForSync')}</p>}
      {reply?.error !== undefined && <p role="alert">{t('notch.sendFailed')} · {reply.error || t('notch.unexpectedError')}</p>}
    </fieldset>
  )
}

function PermissionReview({ permission, decide, locked }: { permission: PermissionRequest; locked: boolean; decide: (allowed: boolean) => void }) {
  const { t } = useTranslation()
  const { toolName, toolInput, diff } = permission
  const input = parseToolInput(toolInput)
  const fields = Object.entries(input)
  return (
    <>
      <strong className="task-reply__title">{toolName}</strong>
      {fields.length > 0 ? fields.map(([key, value]) => (
        <div className="task-reply__field" key={key}>
          {key !== 'raw' && <code>{key}</code>}
          <pre dir="auto">{typeof value === 'string' ? value : JSON.stringify(value, null, 2)}</pre>
        </div>
      )) : <pre>{toolInput || t('taskBoard.noInput')}</pre>}
      {diff && (
        <details>
          <summary>{diff.filePath}</summary>
          <pre>{diff.lines.map(line => (line.type === 'add' ? '+ ' : line.type === 'remove' ? '- ' : '  ') + line.content).join('\n')}</pre>
        </details>
      )}
      <div className="task-reply__actions">
        <button type="button" className="task-reply__deny" disabled={locked} onClick={() => decide(false)}>{t('notch.deny')}</button>
        <button type="button" disabled={locked} onClick={() => decide(true)}>{t('notch.allowOnce')}</button>
      </div>
    </>
  )
}

function PlanReview({ sessionId, request, submit, locked }: {
  locked: boolean
  sessionId: string
  request: Extract<BoardRequest, { kind: 'plan' }>
  submit: Submit
}) {
  const { t } = useTranslation()
  const { plan, permissions } = request
  const review = usePlanReview(sessionId, plan)
  return (
    <>
      <strong className="task-reply__title">{plan.planTitle || t('notch.plan')}</strong>
      {plan.planContent && <pre>{plan.planContent}</pre>}
      {permissions && permissions.length > 0 && (
        <div className="task-reply__field">
          <strong>{t('notch.requestedPermissions')}</strong>
          <pre>{permissions.join('\n')}</pre>
        </div>
      )}
      <textarea rows={2} value={review.feedback} onChange={e => review.setFeedback(e.target.value)}
        aria-label={t('taskBoard.feedback')} placeholder={t('taskBoard.feedback')} />
      <div className="task-reply__actions">
        {review.feedback && <button type="button" className="task-reply__clear" disabled={locked} onClick={() => review.setFeedback('')}>{t('taskBoard.clearDraft')}</button>}
        <button type="button" onClick={() => submit(answerDisplayedPlan(sessionId, plan, 'feedback', review.message))}
          disabled={locked || !review.message}>{t('notch.sendFeedback')}</button>
        <button type="button" onClick={() => submit(answerDisplayedPlan(sessionId, plan, 'manual'))}
          disabled={locked || Boolean(review.message)}>{t('taskBoard.approvePlan')}</button>
      </div>
    </>
  )
}

function promptsFor(question: AskQuestion) {
  if (question.questions?.length) return question.questions
  return [{
    question: question.question,
    header: question.header,
    multiSelect: question.multiSelect,
    options: question.options.map((label, index) => ({ label, description: question.descriptions?.[index] })),
  }]
}

function QuestionReview({ sessionId, question, keys, send, locked }: {
  locked: boolean
  sessionId: string
  question: AskQuestion
  keys: string[]
  send: (answer: string) => void
}) {
  const { t } = useTranslation()
  const prompts = promptsFor(question)
  const drafts = useSessionStore(state => state.questionDrafts.get(sessionId)?.answers)
  const codex = question.source === 'codex_app_server_request_user_input' || question.source === 'codex_rollout_request_user_input'
  const answers = prompts.map((prompt, index) => {
    const draft = drafts?.[index]
    if (!draft) return ''
    const selected = draft.selected.map(i => prompt.options[i].label)
    const parts = [...selected, draft.text.trim()].filter(value => value.trim())
    if (codex && question.questions?.length && prompt.multiSelect) return parts
    return parts.join(', ')
  })
  const complete = answers.every(answer => answer.length > 0)
  const submit = () => {
    if (!complete) return
    // The native bridge interprets JSON objects as a map of answers, even for a single prompt.
    if (answers.length === 1 && typeof answers[0] === 'string' && !answers[0].trimStart().startsWith('{')) {
      send(answers[0])
      return
    }
    send(JSON.stringify(Object.fromEntries(keys.map((key, index) => [key, answers[index]]))))
  }

  return (
    <>
      {prompts.map((prompt, index) => {
        const draft = drafts?.[index] ?? { selected: [], text: '' }
        const update = (next: QuestionAnswers[number]) => setQuestionDraft(sessionId, question, { ...drafts, [index]: next })
        const choose = (i: number, checked: boolean) => {
          if (!prompt.multiSelect) return update({ selected: [i], text: '' })
          update({ ...draft, selected: checked ? [...draft.selected, i] : draft.selected.filter(n => n !== i) })
        }
        return (
          <fieldset className="task-reply__question" key={index}>
            <legend>
              {prompts.length > 1 && <span>{index + 1}/{prompts.length} · </span>}
              {prompt.header && <span>{prompt.header} · </span>}
              {prompt.question}
              {prompt.multiSelect && <small>{t('notch.multiSelect')}</small>}
            </legend>
            {prompt.options.map((option, i) => (
              <label key={i}>
                <input type={prompt.multiSelect ? 'checkbox' : 'radio'} name={`board-question-${index}`}
                  checked={draft.selected.includes(i)} onChange={e => choose(i, e.target.checked)} />
                <span>{option.label}{option.description && <small>{option.description}</small>}</span>
              </label>
            ))}
            <textarea rows={2} value={draft.text} aria-label={`${t('notch.typePlaceholder')} ${prompt.question}`}
              placeholder={prompt.options.length ? t('notch.customAnswer') : t('notch.typePlaceholder')}
              onChange={e => update({ text: e.target.value, selected: prompt.multiSelect ? draft.selected : [] })} />
          </fieldset>
        )
      })}
      <div className="task-reply__actions">
        {drafts && <button type="button" className="task-reply__clear" disabled={locked} onClick={() => setQuestionDraft(sessionId, question, {})}>{t('taskBoard.clearDraft')}</button>}
        <button type="button" onClick={submit} disabled={locked || !complete}>{t(prompts.length > 1 ? 'notch.submitAll' : 'notch.send')}</button>
      </div>
    </>
  )
}
