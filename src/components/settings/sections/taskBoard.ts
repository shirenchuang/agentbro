import type { AskQuestion, SessionState } from '../../../types/agent'
import { getAgentDisplayName, getSessionExpiryAnchor, getSessionTitle } from '../../../utils/sessionDisplay'

export const lanes = ['attention', 'running', 'done', 'idle'] as const
type Lane = typeof lanes[number]

function statusOf(session: SessionState) {
  const { phase } = session
  if (session.planTitle || session.planContent || session.planRequestId) return 'plan'
  if (session.pendingQuestion) return 'question'
  if (session.pendingPermission || session.permissionInHostApp) return 'permission'
  if (phase === 'waiting_approval') return 'permission'
  if (phase === 'waiting_input') return 'question'
  if (phase === 'idle' || phase === 'ready') {
    if (session.subagents.some(agent => agent.status === 'running')
      || session.activeTools.some(tool => tool.status === 'running')) return 'processing'
  }
  return phase
}

const laneForStatus: Record<ReturnType<typeof statusOf>, Lane> = {
  plan: 'attention', question: 'attention', permission: 'attention', error: 'attention', interrupted: 'attention',
  processing: 'running', compacting: 'running', done: 'done', idle: 'idle', ready: 'idle',
}

function questionKeys(question: AskQuestion) {
  const prompts = question.questions
  if (!prompts?.length) return [question.question]
  const texts = prompts.map(prompt => prompt.question)
  const keys = prompts.map(prompt => {
    if (texts.indexOf(prompt.question) === texts.lastIndexOf(prompt.question)) return prompt.question
    return prompt.id && !texts.includes(prompt.id) ? prompt.id : ''
  })
  if (keys.every(key => key.trim()) && new Set(keys).size === prompts.length) return keys
}

function boardRequest(session: SessionState, status: ReturnType<typeof statusOf>) {
  const { pendingPermission, pendingQuestion, planRequestId, planTitle, planContent } = session
  if (status === 'permission' && !session.permissionInHostApp && pendingPermission?.toolUseId?.trim()) {
    return { kind: status, key: `permission:${pendingPermission.toolUseId}`, permission: pendingPermission } as const
  }
  if (status === 'question' && pendingQuestion?.toolUseId?.trim()) {
    const keys = questionKeys(pendingQuestion)
    if (keys) return { kind: status, key: `question:${pendingQuestion.toolUseId}`, question: pendingQuestion, keys } as const
  }
  if (status === 'plan' && planRequestId?.trim() && (planTitle || planContent)) {
    return { kind: status, key: `plan:${planRequestId}`, plan: { planRequestId, planTitle, planContent }, permissions: session.planPermissions } as const
  }
}

export type BoardRequest = NonNullable<ReturnType<typeof boardRequest>>

export function boardItem(session: SessionState) {
  const status = statusOf(session)
  const lane = laneForStatus[status]
  const agent = getAgentDisplayName(session)
  const project = session.project.trim() || session.cwd?.split(/[\\/]/).filter(Boolean).at(-1) || session.id.slice(0, 8)
  const source = session.remoteHostName || session.remoteHostId || (session.wslDistribution && `WSL · ${session.wslDistribution}`)
  const projectId = JSON.stringify([session.remoteHostId || source, session.cwd || project])
  const tasks = session.tasks ?? []
  const currentTask = tasks.find(task => task.status === 'in_progress')
  const fullTitle = getSessionTitle(session)
  const prefix = `${project} · `
  const title = fullTitle.startsWith(prefix) ? fullTitle.slice(prefix.length) : fullTitle
  const label = title === project || title === 'Session'
    ? currentTask?.name || session.planTitle || tasks[0]?.name || `${project} · ${session.id.slice(0, 8)}`
    : title
  const activeTools = session.activeTools.filter(tool => tool.status === 'running')
  const tool = activeTools[0]?.toolName || session.lastToolName
  let note: string | undefined = tool
  if (status === 'plan') note = session.planTitle
  else if (status === 'permission') note = session.pendingPermission?.toolName
  else if (status === 'question') note = session.pendingQuestion?.question
  else if (status === 'processing' && currentTask && currentTask.name !== label) note = currentTask.name

  return {
    session, lane, status, label, project, projectId, source, agent, note,
    request: boardRequest(session, status),
    activity: getSessionExpiryAnchor(session),
    tasks, completed: tasks.filter(task => task.status === 'completed').length,
    runningChildren: session.subagents.filter(child => child.status === 'running').length,
    activeTools,
  }
}

export type BoardItem = ReturnType<typeof boardItem>

export function matchesBoardSearch(item: BoardItem, terms: string[]) {
  if (!terms.length) return true
  const { session, label, project, agent, source, tasks, activeTools } = item
  const question = session.pendingQuestion
  const fields = [
    label, project, session.cwd, agent, session.agentType, source, session.planTitle,
    session.pendingPermission?.toolName, session.lastToolName, question?.header, question?.question,
    ...tasks.map(task => task.name),
    ...activeTools.map(tool => tool.toolName),
    ...(question?.questions ?? []).flatMap(prompt => [prompt.header, prompt.question]),
  ].join(' ').normalize('NFKC').toLowerCase()
  return terms.every(term => fields.includes(term))
}

type ReviewTarget = { id: string; requestKey: string; projectId: string; agent: string }

export interface ReviewQueue {
  targets: ReviewTarget[]
  index: number
  submitted: boolean
}

export interface BoardSelection {
  id: string
  requestKey?: string
  queue?: ReviewQueue
}

export function reviewTargets(items: BoardItem[]): ReviewTarget[] {
  return items.flatMap(({ session, request, projectId, agent }) =>
    request ? [{ id: session.id, requestKey: request.key, projectId, agent }] : [])
}

export function nextReview(queue: ReviewQueue, items: BoardItem[], submitted: boolean): BoardSelection | null {
  const live = new Map(items.map(item => [item.session.id, item]))
  for (let index = queue.index + 1; index < queue.targets.length; index++) {
    const { id, requestKey, projectId, agent } = queue.targets[index]
    const item = live.get(id)
    if (item?.request?.key === requestKey && item.projectId === projectId && item.agent === agent) {
      return { id, requestKey, queue: { targets: queue.targets, index, submitted } }
    }
  }
  return null
}
