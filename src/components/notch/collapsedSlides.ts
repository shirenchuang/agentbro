import type { SessionPhase, SessionState } from '../../types/agent'
import { getToolActivityLabel } from '../../utils/toolLabels'

const PHASE_LABELS: Record<SessionPhase, string> = {
  ready: 'notch.ready',
  idle: 'notch.idle',
  processing: 'notch.working',
  waiting_approval: 'notch.needsApproval',
  waiting_input: 'notch.waitingInput',
  compacting: 'notch.compactingShort',
  done: 'notch.taskComplete',
  error: 'notch.error',
  interrupted: 'notch.interrupted',
}

function isGenericProcessingDescription(text: string | undefined): boolean {
  const normalized = (text || '').trim().replace(/\s+/g, ' ').toLowerCase()
  return normalized === 'processing user input' || normalized.startsWith('processing user input:')
}

export function getCarouselSlides(session: SessionState, t: (key: string) => string, showToolStatus: boolean): string[] {
  const slides: string[] = [session.project]

  if (showToolStatus && session.lastToolName) {
    const target = session.lastToolTarget ? `: ${session.lastToolTarget}` : ''
    slides.push(`${getToolActivityLabel(t, session.lastToolName)}${target}`)
  } else if (session.description && !isGenericProcessingDescription(session.description)) {
    slides.push(session.description.split('\n')[0])
  }

  const statusKey = PHASE_LABELS[session.phase]
  const status = statusKey ? t(statusKey) : session.phase
  if (status && status !== slides[0]) slides.push(status)

  return slides.filter(Boolean)
}
