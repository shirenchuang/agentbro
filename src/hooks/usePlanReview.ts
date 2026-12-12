import { useMemo, useState } from 'react'
import { getPlanDraft, planKey, setPlanDraft, useSessionStore, type PlanIdentity } from '../stores/sessionStore'

const noComments: Record<number, string> = {}

export function usePlanReview(sessionId: string, plan: PlanIdentity) {
  const draft = useSessionStore((state) => getPlanDraft(state, sessionId, plan))
  const [editing, setEditing] = useState<string | null>(null)
  const scope = JSON.stringify([sessionId, planKey(plan)])
  const open = editing === scope
  const feedback = draft?.feedback ?? ''
  const comments = draft?.comments ?? noComments
  const content = plan.planContent ?? ''
  const lines = useMemo(() => content.split(/\r?\n/), [content])
  const notes = useMemo(() => Object.entries(comments).flatMap(([key, value]) => {
    const line = lines[Number(key) - 1]?.trim()
    const comment = value.trim()
    if (!line || !comment) return []
    const quote = line.replace(/^(.{240}).+$/u, '$1…')
    return [`> L${key} · ${quote}\n${comment}`]
  }), [comments, lines])

  function setComment(line: number, value: string | undefined) {
    const next = { ...comments }
    if (value === undefined) delete next[line]
    else next[line] = value
    setPlanDraft(sessionId, plan, { comments: next })
  }

  return {
    lines, comments, open, feedback, setComment,
    count: notes.length,
    canAnnotate: Boolean(content.trim()),
    message: [feedback.trim(), ...notes].filter(Boolean).join('\n\n'),
    toggle: () => setEditing(open ? null : scope),
    setFeedback: (value: string) => setPlanDraft(sessionId, plan, { feedback: value }),
  }
}

export type PlanReview = ReturnType<typeof usePlanReview>
