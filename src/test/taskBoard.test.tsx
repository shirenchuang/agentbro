import { act, fireEvent, render, screen, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { TaskBoardSection } from '../components/settings/sections/TaskBoardSection'
import { boardItem } from '../components/settings/sections/taskBoard'
import { useSessionStore } from '../stores/sessionStore'
import { useConfigStore } from '../stores/configStore'
import { jumpToTerminal, respondPermission, respondPlan, respondQuestion } from '../services/tauriApi'
import type { SessionState } from '../types/agent'
import i18n from '../i18n'

vi.mock('../services/tauriApi', async (original) => ({
  ...await original<typeof import('../services/tauriApi')>(),
  isTauri: () => false,
  jumpToTerminal: vi.fn(async () => {}),
  respondPermission: vi.fn(async () => {}),
  respondPlan: vi.fn(async () => {}),
  respondQuestion: vi.fn(async () => {}),
}))

function session(id: string, props: Partial<SessionState> = {}): SessionState {
  return {
    id, agentType: 'codex', sessionTitle: id, phase: 'processing', project: 'store', cwd: '/apps/store',
    terminal: 'iTerm2', startedAt: Date.now() - 600_000, duration: 600,
    tokens: { input: 800, output: 200, cacheRead: 0, cacheCreate: 0 },
    activeTools: [], chatHistory: [], subagents: [], ...props,
  }
}

function update(...sessions: SessionState[]) {
  act(() => useSessionStore.getState().replaceAllSessions(sessions))
}

function lane(label: string) {
  return within(screen.getByRole('region', { name: label }))
}

describe('parallel task board', () => {
  beforeEach(async () => {
    vi.clearAllMocks()
    await i18n.changeLanguage('en')
    useConfigStore.setState({ sessionTimeoutMinutes: 30, idleTimeoutMinutes: 0 })
    useSessionStore.setState(useSessionStore.getInitialState(), true)
  })

  it('puts actionable states first and keeps running children on one parent card', () => {
    const child = { agentId: 'c', description: 'type check', status: 'running' as const, startedAt: 1, tools: [] }
    update(
      session('review', { pendingPermission: { toolName: 'Write', toolInput: '{}' } }),
      session('plan', { planTitle: 'Roll out' }),
      session('choice', { phase: 'waiting_input' }),
      session('test failure', { phase: 'error' }),
      session('paused', { phase: 'interrupted' }),
      session('summarize', { phase: 'compacting' }),
      session('parallel', { phase: 'ready', subagents: [child] }),
      session('shipped', { phase: 'done' }),
      session('rest', { phase: 'idle' }),
    )
    render(<TaskBoardSection />)
    expect(screen.getAllByRole('article')).toHaveLength(9)
    expect(lane('Needs attention').getAllByRole('article')).toHaveLength(5)
    expect(lane('Running').getByText('parallel')).toBeVisible()
    expect(lane('Running').getByTitle('Running subagents')).toHaveTextContent('1')
    expect(lane('Completed').getByText('shipped')).toBeVisible()
    expect(lane('Idle').getByText('rest')).toBeVisible()
    expect(screen.queryByRole('progressbar')).toBeNull()
    expect(boardItem(session('host', { permissionInHostApp: true })).lane).toBe('attention')
  })

  it('filters same-name projects by directory and host and resets a filter when its scope disappears', async () => {
    const user = userEvent.setup()
    const remote = session('remote build', { agentType: 'claude-code', remoteHostId: 'h', remoteHostName: 'buildbox' })
    const other = session('deploy', { cwd: '/tmp/store', phase: 'error' })
    update(session('local build'), remote, other)
    render(<TaskBoardSection />)
    const project = screen.getByRole('combobox', { name: 'Project' })
    expect(within(project).getAllByRole('option')).toHaveLength(4)
    await user.selectOptions(project, screen.getByRole('option', { name: /buildbox/ }))
    expect(screen.getAllByRole('article')).toHaveLength(1)
    expect(screen.getByText('remote build')).toBeVisible()
    await user.selectOptions(screen.getByRole('combobox', { name: 'Agent' }), 'Codex')
    expect(screen.getByText('No sessions match these filters.')).toBeInTheDocument()
    await user.click(screen.getByText('Clear filters'))
    await user.click(screen.getByText('Needs attention only'))
    expect(screen.getAllByRole('article')).toHaveLength(1)
    await user.selectOptions(project, screen.getByRole('option', { name: /tmp/ }))
    update(remote)
    expect(project).toHaveValue('')
    expect(screen.getByText('Nothing needs attention in this view.')).toBeVisible()
    await user.click(screen.getByText('Clear filters'))
    expect(screen.getByText('remote build')).toBeVisible()
  })

  it('updates progress in the open detail, moves completed cards and closes when the session disappears', async () => {
    const user = userEvent.setup()
    const work = session('checkout', {
      tasks: [{ id: 'a', name: 'Audit', status: 'completed' }, { id: 'b', name: 'Test', status: 'in_progress' }],
      subagents: [{ agentId: 'c', name: 'QA', description: 'Browser checks', status: 'running', startedAt: 1, tools: [] }],
      activeTools: [{ toolUseId: 'run', toolName: 'Bash', status: 'running', startedAt: 1 }],
    })
    update(work)
    render(<TaskBoardSection />)
    expect(screen.getByRole('progressbar')).toHaveAttribute('value', '1')
    const open = lane('Running').getByRole('button', { name: /View Codex details/ })
    open.focus()
    await user.keyboard('{Enter}')
    const dialog = screen.getByRole('dialog')
    expect(within(dialog).getByText('QA · Browser checks')).toBeVisible()
    expect(within(dialog).getByText('Bash')).toBeVisible()
    expect(jumpToTerminal).not.toHaveBeenCalled()
    update(session('checkout', { phase: 'done', responseText: 'All passed', tasks: work.tasks?.map(task => ({ ...task, status: 'completed' })) }))
    expect(within(dialog).getByText('All passed')).toBeVisible()
    expect(lane('Completed').getByRole('progressbar')).toHaveAttribute('value', '2')
    await user.click(within(dialog).getByText('Switch to window'))
    expect(jumpToTerminal).toHaveBeenCalledExactlyOnceWith('checkout')
    await user.click(within(dialog).getByRole('button', { name: 'Close' }))
    const moved = lane('Completed').getByRole('button', { name: /View Codex details/ })
    expect(moved).toHaveFocus()
    await user.click(moved)
    update()
    expect(screen.queryByRole('dialog')).toBeNull()
    expect(screen.getByText(/No visible sessions/)).toBeVisible()
  })

  it('expires inactive sessions without waiting for another event and keeps pending work visible', () => {
    vi.useFakeTimers()
    try {
      const lastActivityAt = Date.now() - 29 * 60_000
      update(
        session('old work', { phase: 'done', lastActivityAt }),
        session('review', { phase: 'waiting_approval', lastActivityAt, agentType: 'opencode' }),
      )
      render(<TaskBoardSection />)
      expect(screen.getAllByRole('article')).toHaveLength(2)
      act(() => vi.advanceTimersByTime(90_000))
      expect(screen.getAllByRole('article')).toHaveLength(1)
      expect(lane('Needs attention').getByText('OpenCode')).toBeVisible()
    } finally {
      vi.useRealTimers()
    }
  })

  it('keeps a jump failure on the correct session and supports retry', async () => {
    vi.mocked(jumpToTerminal).mockRejectedValueOnce(new Error('not found'))
    update(session('host'), session('another'))
    render(<TaskBoardSection />)
    const button = screen.getByRole('button', { name: 'Switch to host' })
    fireEvent.click(button)
    expect(await screen.findByRole('alert')).toHaveTextContent('Could not switch')
    fireEvent.click(button)
    expect(screen.queryByRole('alert')).toBeNull()
    expect(jumpToTerminal).toHaveBeenLastCalledWith('host')
  })

  it('reviews the exact tool input, allows once or denies, and keeps other sessions pending', async () => {
    const user = userEvent.setup()
    const permission = { toolUseId: 'p1', toolName: 'Bash', toolInput: JSON.stringify({ command: 'pnpm test', cwd: '/apps/store' }) }
    update(
      session('lint', { phase: 'waiting_approval', pendingPermission: { ...permission, toolUseId: 'p2', toolInput: 'pnpm lint' } }),
      session('test', { phase: 'waiting_approval', pendingPermission: permission }),
    )
    render(<TaskBoardSection />)
    await user.click(screen.getByText('test'))
    expect(screen.getByText('pnpm test')).toBeVisible()
    expect(respondPermission).not.toHaveBeenCalled()
    expect(screen.queryByText('Allow Always')).toBeNull()
    await user.click(screen.getByRole('button', { name: 'Allow Once' }))
    expect(respondPermission).toHaveBeenCalledExactlyOnceWith('test', true, false, 'p1')
    expect(screen.queryByRole('dialog')).toBeNull()
    expect(screen.getByText('Submitted · test')).toBeVisible()
    expect(lane('Running').getByText('test')).toBeVisible()
    await user.click(lane('Needs attention').getByText('lint'))
    await user.click(screen.getByRole('button', { name: 'Deny' }))
    expect(respondPermission).toHaveBeenLastCalledWith('lint', false, false, 'p2')
    expect(jumpToTerminal).not.toHaveBeenCalled()
  })

  it('keeps an answer on failure and retries without switching windows or submitting on Enter', async () => {
    const user = userEvent.setup()
    vi.mocked(respondQuestion).mockRejectedValueOnce(new Error('not delivered'))
    update(session('survey', { phase: 'waiting_input', pendingQuestion: {
      question: 'Where?', options: ['Main', 'Next'], descriptions: ['Production', 'Preview'], toolUseId: 'q1',
    } }))
    render(<TaskBoardSection />)
    await user.click(screen.getByText('Answer question'))
    const send = screen.getByRole('button', { name: 'Send' })
    expect(send).toBeDisabled()
    await user.click(screen.getByText('Production'))
    expect(send).toBeEnabled()
    const input = screen.getByRole('textbox')
    await user.type(input, 'My{Enter}branch')
    expect(screen.getByRole('radio', { name: /Main/ })).not.toBeChecked()
    expect(respondQuestion).not.toHaveBeenCalled()
    await user.click(send)
    expect(await screen.findByRole('alert')).toHaveTextContent('not delivered')
    expect(input).toHaveValue('My\nbranch')
    await user.click(send)
    expect(respondQuestion).toHaveBeenLastCalledWith('survey', 'My\nbranch', 'q1')
    expect(lane('Running').getByText('survey')).toBeVisible()
    expect(jumpToTerminal).not.toHaveBeenCalled()
  })

  it('requires a complete set of answers and submits checked options and custom text together', async () => {
    const user = userEvent.setup()
    update(session('choices', { phase: 'waiting_input', pendingQuestion: {
      question: 'Platforms?', options: [], toolUseId: 'q2', questions: [
        { question: 'Platforms?', multiSelect: true, options: [{ label: 'Mac' }, { label: 'Win' }] },
        { question: 'Build?', options: [{ label: 'Debug' }, { label: 'Release' }] },
      ],
    } }))
    render(<TaskBoardSection />)
    await user.click(screen.getByText('choices'))
    const send = screen.getByRole('button', { name: 'Submit All' })
    await user.click(screen.getByLabelText('Mac'))
    await user.click(screen.getByLabelText('Win'))
    await user.type(screen.getAllByRole('textbox')[0], ' Linux ')
    expect(send).toBeDisabled()
    await user.click(screen.getByLabelText('Release'))
    expect(respondQuestion).not.toHaveBeenCalled()
    await user.click(send)
    expect(respondQuestion).toHaveBeenCalledExactlyOnceWith('choices',
      JSON.stringify({ 'Platforms?': 'Mac, Win, Linux', 'Build?': 'Release' }), 'q2')
  })

  it('keeps repeated Codex prompts separate and preserves commas inside selected labels', async () => {
    const user = userEvent.setup()
    update(session('targets', { phase: 'waiting_input', pendingQuestion: {
      question: 'Deploy?', options: [], toolUseId: 'call1', source: 'codex_app_server_request_user_input',
      questions: [
        { id: 'web', header: 'Web', question: 'Deploy?', multiSelect: true, options: [{ label: 'Preview, US' }] },
        { id: 'api', header: 'API', question: 'Deploy?', options: [{ label: 'Wait' }] },
      ],
    } }))
    render(<TaskBoardSection />)
    await user.click(screen.getByText('targets'))
    await user.click(screen.getByLabelText('Preview, US'))
    await user.click(screen.getByLabelText('Wait'))
    await user.click(screen.getByRole('button', { name: 'Submit All' }))
    expect(respondQuestion).toHaveBeenCalledExactlyOnceWith('targets',
      JSON.stringify({ web: ['Preview, US'], api: 'Wait' }), 'call1')
  })

  it('checks the plan before approving and sends changes without changing the permission mode', async () => {
    const user = userEvent.setup()
    const plan = session('plan', {
      phase: 'waiting_approval', planTitle: 'Upgrade', planContent: 'Check clients', planRequestId: 'r1', planPermissions: ['Read docs'],
    })
    update(plan)
    render(<TaskBoardSection />)
    await user.click(screen.getByText('plan'))
    expect(screen.getByText('Check clients')).toBeVisible()
    expect(screen.getByText('Read docs')).toBeVisible()
    await user.type(screen.getByRole('textbox'), 'Add tests')
    expect(screen.getByRole('button', { name: 'Approve plan' })).toBeDisabled()
    await user.click(screen.getByRole('button', { name: 'Send Feedback' }))
    expect(respondPlan).toHaveBeenCalledExactlyOnceWith('plan', 'feedback', 'Add tests', 'r1')
    update({ ...plan, planRequestId: 'r2' })
    await user.click(screen.getByText('plan'))
    expect(screen.getByRole('textbox')).toHaveValue('')
    await user.click(screen.getByRole('button', { name: 'Approve plan' }))
    expect(respondPlan).toHaveBeenLastCalledWith('plan', 'manual', undefined, 'r2')
  })

  it('blocks double clicks and never dismisses a newer request when a slow answer finishes', async () => {
    const user = userEvent.setup()
    let finish!: () => void
    vi.mocked(respondQuestion).mockImplementationOnce(() => new Promise<void>(resolve => { finish = resolve }))
    const first = { question: 'Where?', options: ['Main'], toolUseId: 'first' }
    update(session('task', { phase: 'waiting_input', pendingQuestion: first }))
    render(<TaskBoardSection />)
    await user.click(screen.getByText('task'))
    await user.click(screen.getByLabelText('Main'))
    const send = screen.getByRole('button', { name: 'Send' })
    await user.dblClick(send)
    expect(send).toBeDisabled()
    expect(respondQuestion).toHaveBeenCalledExactlyOnceWith('task', 'Main', 'first')
    update(session('task', { phase: 'waiting_input', pendingQuestion: { ...first, toolUseId: 'next' } }))
    expect(screen.queryByRole('textbox')).toBeNull()
    await user.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'Answer question' }))
    expect(screen.getByRole('button', { name: 'Send' })).toBeDisabled()
    await user.type(screen.getByRole('textbox'), 'new draft')
    await act(async () => finish())
    expect(screen.getByRole('textbox')).toHaveValue('new draft')
    update(session('task'))
    expect(screen.queryByRole('textbox')).toBeNull()
    expect(screen.getByText('This request is no longer pending.')).toBeVisible()
  })

  it('keeps host-only approvals and unaddressable requests read-only', async () => {
    const user = userEvent.setup()
    const permission = { toolName: 'Write', toolInput: '{}' }
    update(session('host', { permissionInHostApp: true, pendingPermission: { ...permission, toolUseId: 'host-only' } }),
      session('legacy', { pendingPermission: permission }))
    render(<TaskBoardSection />)
    expect(screen.queryByText('Review request')).toBeNull()
    await user.click(screen.getByText('host'))
    expect(screen.getByText('Handle this request in the original window.')).toBeVisible()
    expect(screen.queryByText('Allow Once')).toBeNull()
    await user.click(screen.getByText('Switch to window'))
    expect(jumpToTerminal).toHaveBeenCalledExactlyOnceWith('host')
    expect(respondPermission).not.toHaveBeenCalled()
  })
})
