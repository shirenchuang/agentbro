import { act, fireEvent, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { HoverList } from '../components/notch/HoverList'
import { ApprovalBar } from '../components/notch/ApprovalBar'
import { PlanApprovalCard } from '../components/overlay/PlanApprovalCard'
import i18n from '../i18n'
import { respondPlan } from '../services/tauriApi'
import { answerDisplayedPlan, getPlanDraft, setPlanDraft, useSessionStore } from '../stores/sessionStore'
import type { SessionState } from '../types/agent'

vi.mock('../services/tauriApi', async (importOriginal) => ({
  ...await importOriginal<typeof import('../services/tauriApi')>(),
  setNotchFocusable: vi.fn(async () => {}),
  respondPlan: vi.fn(async () => {}),
}))

function pending(id = 's1'): SessionState {
  return {
    id, project: 'Example', phase: 'waiting_approval', agentType: 'claude-code', terminal: 'Terminal',
    planTitle: 'Checkout', planContent: '1. Update API\r\n\r\n2. Test checkout', planRequestId: 'request',
    duration: 10, startedAt: Date.now(), chatHistory: [], subagents: [], activeTools: [],
    tokens: { input: 0, output: 0, cacheRead: 0, cacheCreate: 0 },
  }
}

function card(session: SessionState, onJumpToTerminal = vi.fn()) {
  return <PlanApprovalCard
    session={session}
    overlay={{ id: 'overlay', sessionId: session.id, type: 'plan', data: session, createdAt: Date.now() }}
    onDismiss={vi.fn()} onJumpToTerminal={onJumpToTerminal}
  />
}

describe('plan review comments', () => {
  beforeEach(async () => {
    vi.clearAllMocks()
    await i18n.changeLanguage('en')
    useSessionStore.setState({ ...useSessionStore.getInitialState(), sessions: { s1: pending() } })
  })

  it('combines only nonempty notes in source order and sends once from the list after folding the overlay', async () => {
    const user = userEvent.setup()
    const jump = vi.fn()
    const session = pending()
    const { rerender } = render(card(session, jump))
    await user.click(screen.getByRole('button', { name: 'Comment' }))
    await user.click(screen.getByText('2. Test checkout'))
    const test = screen.getByLabelText('Comment on line 3')
    expect(test).toHaveFocus()
    await user.type(test, 'Include guest mode{Enter}and refunds')
    await user.click(screen.getByText('1. Update API'))
    await user.type(screen.getByLabelText('Comment on line 1'), 'Keep v1')
    expect(jump).not.toHaveBeenCalled()
    expect(respondPlan).not.toHaveBeenCalled()
    await user.click(screen.getByRole('button', { name: /Hide comments/ }))
    expect(screen.getByRole('button', { name: /Comment 2/ })).toBeVisible()
    rerender(<HoverList sessions={[session]} onSessionClick={jump} />)
    await user.click(screen.getByRole('button', { name: /Comment 2/ }))
    expect(screen.getByLabelText('Comment on line 1')).toHaveValue('Keep v1')
    await user.type(screen.getByPlaceholderText('Tell Claude what to change...'), 'Revise plan')
    await user.click(screen.getByRole('button', { name: 'Send Feedback' }))
    expect(respondPlan).toHaveBeenCalledExactlyOnceWith('s1', 'feedback',
      'Revise plan\n\n> L1 · 1. Update API\nKeep v1\n\n> L3 · 2. Test checkout\nInclude guest mode\nand refunds', 'request')
    expect(jump).not.toHaveBeenCalled()
    expect(useSessionStore.getState().planDrafts.size).toBe(0)
  })

  it('ignores blank notes, supports removal, and retries comment-only feedback after a bridge error', async () => {
    vi.mocked(respondPlan).mockRejectedValueOnce(new Error('Try again'))
    const user = userEvent.setup()
    render(card(pending()))
    await user.click(screen.getByRole('button', { name: 'Comment' }))
    await user.click(screen.getByText('2. Test checkout'))
    await user.type(screen.getByLabelText('Comment on line 3'), 'Remove me')
    await user.click(screen.getByRole('button', { name: 'Remove comment on line 3' }))
    expect(screen.queryByLabelText('Comment on line 3')).not.toBeInTheDocument()
    await user.click(screen.getByText('1. Update API'))
    const input = screen.getByLabelText('Comment on line 1')
    await user.type(input, '  ')
    expect(screen.getByRole('button', { name: 'Manual Review' })).toBeVisible()
    await user.type(input, '保留兼容性')
    fireEvent.keyDown(input, { key: 'Enter', isComposing: true })
    expect(respondPlan).not.toHaveBeenCalled()
    await user.click(screen.getByRole('button', { name: 'Send Feedback' }))
    expect(await screen.findByRole('alert')).toHaveTextContent('Try again')
    expect(input).toHaveValue('  保留兼容性')
    await user.click(screen.getByRole('button', { name: 'Send Feedback' }))
    expect(respondPlan).toHaveBeenNthCalledWith(2, 's1', 'feedback', '> L1 · 1. Update API\n保留兼容性', 'request')
    await waitFor(() => expect(useSessionStore.getState().planDrafts.size).toBe(0))
  })

  it('shares the review with the detail composer without leaking it across sessions or revisions', async () => {
    const session = pending()
    const second = pending('s2')
    const send = vi.fn()
    const store = useSessionStore.getState()
    store.replaceAllSessions([session, second])
    setPlanDraft(session.id, session, { comments: { 1: 'Preserve clients' } })
    const bar = (s: SessionState) => <ApprovalBar session={s} onSendMessage={send}
      onAllow={vi.fn()} onAllowAlways={vi.fn()} onDeny={vi.fn()} />
    const { rerender } = render(bar(session))
    fireEvent.click(screen.getByRole('button', { name: 'Send Feedback' }))
    expect(send).toHaveBeenCalledExactlyOnceWith('> L1 · 1. Update API\nPreserve clients')
    rerender(bar(second))
    expect(screen.queryByRole('button', { name: 'Send Feedback' })).not.toBeInTheDocument()
    const next = { ...session, planRequestId: 'replacement' }
    act(() => store.replaceAllSessions([next, second]))
    rerender(bar(next))
    expect(screen.queryByRole('button', { name: 'Send Feedback' })).not.toBeInTheDocument()
    setPlanDraft(session.id, session, { feedback: 'Late edit' })
    expect(useSessionStore.getState().planDrafts.size).toBe(0)
  })

  it('drops drafts and rejects stale decisions when plan lines change or the session is removed', async () => {
    const store = useSessionStore.getState()
    const session = pending()
    setPlanDraft(session.id, session, { comments: { 1: 'Check it' } })
    store.replaceAllSessions([{ ...session, duration: 15 }])
    expect(getPlanDraft(useSessionStore.getState(), session.id, session)?.comments[1]).toBe('Check it')
    const changed = { ...session, planContent: 'Different line' }
    store.replaceAllSessions([changed])
    expect(useSessionStore.getState().planDrafts.size).toBe(0)
    expect(await answerDisplayedPlan(session.id, session, 'feedback', 'Old line')).toBe(false)
    expect(respondPlan).not.toHaveBeenCalled()
    setPlanDraft(changed.id, changed, { feedback: 'Retire' })
    store.removeSession(changed.id)
    expect(useSessionStore.getState().planDrafts.size).toBe(0)
  })
})
