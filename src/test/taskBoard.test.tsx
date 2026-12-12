import { act, fireEvent, render, screen, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { TaskBoardSection } from '../components/settings/sections/TaskBoardSection'
import { boardItem } from '../components/settings/sections/taskBoard'
import { useSessionStore } from '../stores/sessionStore'
import { useConfigStore } from '../stores/configStore'
import { jumpToTerminal } from '../services/tauriApi'
import type { SessionState } from '../types/agent'
import i18n from '../i18n'

vi.mock('../services/tauriApi', async (original) => ({
  ...await original<typeof import('../services/tauriApi')>(),
  isTauri: () => false,
  jumpToTerminal: vi.fn(async () => {}),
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
})
