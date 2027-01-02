import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { TaskBoardSection } from '../components/settings/sections/TaskBoardSection'
import { boardItem } from '../components/settings/sections/taskBoard'
import { useSessionStore } from '../stores/sessionStore'
import { useConfigStore } from '../stores/configStore'
import { writeClipboardText } from '../utils/clipboard'
import { getChatHistoryTail, getChatSearchHistory, jumpToTerminal, respondPermission, respondPlan, respondQuestion, setNotchFocusable, type ChatHistorySlice, type ParsedMessage } from '../services/tauriApi'
import type { SessionState } from '../types/agent'
import i18n from '../i18n'

vi.mock('../utils/clipboard', () => ({ writeClipboardText: vi.fn(async () => {}) }))

vi.mock('../services/tauriApi', async (original) => ({
  ...await original<typeof import('../services/tauriApi')>(),
  isTauri: () => false,
  getChatHistoryTail: vi.fn(),
  getChatSearchHistory: vi.fn(),
  setNotchFocusable: vi.fn(async () => {}),
  jumpToTerminal: vi.fn(async () => {}),
  respondPermission: vi.fn(async () => {}),
  respondPlan: vi.fn(async () => {}),
  respondQuestion: vi.fn(async () => {}),
}))

const sessionStart = Date.now() - 600_000

function session(id: string, props: Partial<SessionState> = {}): SessionState {
  return {
    id, agentType: 'codex', sessionTitle: id, phase: 'processing', project: 'store', cwd: '/apps/store',
    terminal: 'iTerm2', startedAt: sessionStart, duration: 600,
    tokens: { input: 800, output: 200, cacheRead: 0, cacheCreate: 0 },
    activeTools: [], chatHistory: [], subagents: [], ...props,
  }
}

function history(text: string): ChatHistorySlice {
  return {
    messages: [{ id: 'm', timestamp: null, role: 'assistant', blocks: [{ type: 'text', text }] }],
    hasMore: true, firstMessageId: 'm', totalCount: 200, transcriptPath: null,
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

  it('matches normalized words across task fields without searching transcripts, commands or plan bodies', () => {
    update(
      session('API update', { tasks: [{ id: 'task', name: 'Deploy', status: 'pending' }] }),
      session('API review', { remoteHostName: 'runner', pendingPermission: { toolName: 'Bash', toolInput: 'deploy secret' } }),
      session('API plan', { planTitle: 'Rollout', planContent: 'Deploy secret' }),
      session('API questions', { pendingQuestion: {
        question: 'Review', options: [], toolUseId: 'questions',
        questions: [{ header: '发布', question: 'Which region?', options: [] }],
      } }),
      session('API chat', { chatHistory: [{ role: 'user', content: 'Deploy secret', timestamp: 1 }] }),
      session('Deploy desktop'),
    )
    render(<TaskBoardSection />)
    const search = screen.getByRole('searchbox', { name: 'Search tasks' })
    fireEvent.change(search, { target: { value: '  Ｄｅｐｌｏｙ　API   codeX ' } })
    expect(screen.getAllByRole('article')).toHaveLength(1)
    expect(lane('Running').getByText('API update')).toBeVisible()
    expect(screen.getByText('Sessions 1 · Agent types 1 · Projects 1')).toBeVisible()
    fireEvent.change(search, { target: { value: 'runner /apps bash' } })
    expect(lane('Needs attention').getByText('API review')).toBeVisible()
    fireEvent.change(search, { target: { value: 'rollout' } })
    expect(lane('Needs attention').getByText('API plan')).toBeVisible()
    fireEvent.change(search, { target: { value: '发布 region' } })
    expect(lane('Needs attention').getByText('API questions')).toBeVisible()
    fireEvent.change(search, { target: { value: 'secret' } })
    expect(screen.getByText('No sessions match these filters.')).toBeVisible()
    expect(getChatHistoryTail).not.toHaveBeenCalled()
    expect(getChatSearchHistory).not.toHaveBeenCalled()
  })

  it('combines search with project, agent and attention filters and clears just the query or all filters', async () => {
    const user = userEvent.setup()
    const review = session('checkout', { pendingQuestion: { question: 'Ship today?', options: [], toolUseId: 'q' } })
    update(review, session('audit', { phase: 'error' }), session('ship build'),
      { ...review, id: 'docs', project: 'docs', cwd: '/docs' }, { ...review, id: 'other', agentType: 'claude-code' })
    render(<TaskBoardSection />)
    const project = screen.getByRole('combobox', { name: 'Project' })
    const agent = screen.getByRole('combobox', { name: 'Agent' })
    const focus = screen.getByRole('button', { name: 'Needs attention only' })
    const search = screen.getByRole('searchbox', { name: 'Search tasks' })
    await user.selectOptions(project, screen.getByRole('option', { name: 'store' }))
    await user.selectOptions(agent, 'Codex')
    await user.click(focus)
    fireEvent.keyDown(focus, { key: 'f', ctrlKey: true, isComposing: true })
    expect(focus).toHaveFocus()
    fireEvent.keyDown(focus, { key: 'f', ctrlKey: true })
    expect(search).toHaveFocus()
    await user.keyboard('ship')
    expect(screen.getAllByRole('article')).toHaveLength(1)
    expect(lane('Needs attention').getByText('checkout')).toBeVisible()
    fireEvent.keyDown(search, { key: 'Escape', keyCode: 229 })
    expect(search).toHaveValue('ship')
    await user.keyboard('{Escape}')
    expect(search).toHaveValue('')
    expect(screen.getAllByRole('article')).toHaveLength(2)
    focus.focus()
    fireEvent.keyDown(focus, { key: 'f', metaKey: true })
    expect(search).toHaveFocus()
    await user.keyboard('missing')
    expect(screen.queryByRole('article')).toBeNull()
    await user.click(screen.getByRole('button', { name: 'Clear search' }))
    expect(search).toHaveValue('')
    expect(screen.getAllByRole('article')).toHaveLength(2)
    await user.type(search, 'missing')
    await user.click(screen.getByRole('button', { name: 'Clear filters' }))
    expect(search).toHaveValue('')
    expect(project).toHaveValue('')
    expect(agent).toHaveValue('')
    expect(focus).toHaveAttribute('aria-pressed', 'false')
    expect(screen.getAllByRole('article')).toHaveLength(5)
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

  it('checks the selected conversation on demand and returns to the unsent answer', async () => {
    const user = userEvent.setup()
    const recent = history('Recent reply')
    recent.messages[0].blocks.push(
      { type: 'thinking', thinking: 'private' },
      { type: 'tool_result', tool_use_id: 'tool', is_error: false, content: 'Build passed' },
    )
    vi.mocked(getChatHistoryTail).mockResolvedValueOnce(recent)
    vi.mocked(getChatSearchHistory).mockResolvedValueOnce(history('Early requirement, early test').messages)
    update(session('other'), session('review', { phase: 'waiting_input', pendingQuestion: {
      toolUseId: 'q', question: 'Which version?', options: [],
    } }))
    useSessionStore.setState({ activeSessionId: 'other' })
    render(<TaskBoardSection />)
    const search = screen.getByRole('searchbox', { name: 'Search tasks' })
    await user.type(search, 'review')
    await user.click(screen.getByText('review'))
    const draft = screen.getByRole('textbox')
    await user.type(draft, 'Use v2')
    expect(getChatHistoryTail).not.toHaveBeenCalled()
    fireEvent.keyDown(draft, { key: 'f', ctrlKey: true, isComposing: true })
    expect(screen.queryByRole('searchbox', { name: 'Find in conversation' })).toBeNull()
    expect(draft).toHaveFocus()
    fireEvent.keyDown(draft, { key: 'f', metaKey: true })
    const input = screen.getByRole('searchbox', { name: 'Find in conversation' })
    expect(input).toHaveFocus()
    expect(await screen.findByText('Build passed')).toBeVisible()
    expect(screen.queryByText('private')).toBeNull()
    expect(getChatHistoryTail).toHaveBeenCalledExactlyOnceWith('review', { limit: 50, minConversationMessages: 10 })
    expect(getChatSearchHistory).not.toHaveBeenCalled()
    await user.click(screen.getByRole('button', { name: 'Copy reply as Markdown' }))
    expect(writeClipboardText).toHaveBeenCalledExactlyOnceWith('Recent reply')
    await user.type(input, 'early')
    await screen.findByText('1 / 2')
    expect(getChatSearchHistory).toHaveBeenCalledExactlyOnceWith('review')
    await user.keyboard('{Enter}')
    expect(screen.getByText('2 / 2')).toBeVisible()
    await user.click(screen.getByRole('button', { name: 'Copy matching passage' }))
    expect(writeClipboardText).toHaveBeenLastCalledWith('Early requirement, early test')
    fireEvent(screen.getByRole('dialog'), new Event('cancel', { cancelable: true }))
    expect(screen.queryByRole('searchbox', { name: 'Find in conversation' })).toBeNull()
    expect(search).toHaveValue('review')
    expect(draft).toHaveFocus()
    expect(draft).toHaveValue('Use v2')
    expect(respondQuestion).not.toHaveBeenCalled()
    expect(setNotchFocusable).not.toHaveBeenCalled()
    expect(jumpToTerminal).not.toHaveBeenCalled()
    expect(useSessionStore.getState().activeSessionId).toBe('other')
    expect(useSessionStore.getState().sessions.review.chatHistory).toHaveLength(0)
  })

  it('falls back to session messages and retries without interrupting an approval', async () => {
    const user = userEvent.setup()
    vi.mocked(getChatHistoryTail).mockRejectedValueOnce(new Error('read failed')).mockResolvedValueOnce(history('Recovered'))
    vi.mocked(getChatSearchHistory).mockRejectedValueOnce(new Error('read failed'))
    update(session('lint', { phase: 'waiting_approval', lastUserMessage: 'Check formatting',
      pendingPermission: { toolUseId: 'l1', toolName: 'Bash', toolInput: 'pnpm lint' } }))
    render(<TaskBoardSection />)
    await user.click(screen.getByText('lint'))
    await user.click(screen.getByText('View conversation'))
    expect(await screen.findByText('Check formatting')).toBeVisible()
    const input = screen.getByRole('searchbox', { name: 'Find in conversation' })
    await user.type(input, 'format')
    expect(await screen.findByText('1 / 1')).toBeVisible()
    expect(screen.getByText(/Full history unavailable/)).toBeVisible()
    await user.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'Clear search' }))
    expect(input).toHaveFocus()
    expect(input).toHaveValue('')
    await user.click(screen.getByText('Retry'))
    expect(await screen.findByText('Recovered')).toBeVisible()
    expect(screen.queryByText('Check formatting')).toBeNull()
    expect(respondPermission).not.toHaveBeenCalled()
    await user.click(screen.getByRole('button', { name: 'Allow Once' }))
    expect(respondPermission).toHaveBeenCalledExactlyOnceWith('lint', true, false, 'l1')
  })

  it('can refresh an empty transcript and copy an entire folded tool result', async () => {
    const user = userEvent.setup()
    const output = 'output '.repeat(160) + 'finished'
    const transcript = history('Build')
    transcript.messages[0].blocks.push({ type: 'tool_result', toolUseId: 'call', content: output, isError: false })
    vi.mocked(getChatHistoryTail).mockResolvedValueOnce({ ...history(''), messages: [] }).mockResolvedValueOnce(transcript)
    update(session('build'))
    render(<TaskBoardSection />)
    await user.click(screen.getByText('build'))
    await user.click(screen.getByText('View conversation'))
    expect(await screen.findByText('No conversation history available.')).toBeVisible()
    await user.click(screen.getByText('Retry'))
    const result = (await screen.findByText('Tool result')).closest('.task-conversation__message')!
    expect(result.querySelector('details')).not.toHaveAttribute('open')
    await user.click(within(screen.getByRole('complementary')).getByRole('button', { name: 'Copy message' }))
    expect(writeClipboardText).toHaveBeenCalledExactlyOnceWith(output)
    await user.click(screen.getByText('Hide conversation'))
    expect(screen.queryByRole('complementary')).toBeNull()
    expect(getChatSearchHistory).not.toHaveBeenCalled()
  })

  it('discards late recent and full history reads when the queue advances', async () => {
    const user = userEvent.setup()
    let finishTail!: (result: ChatHistorySlice) => void
    let finishSearch!: (result: ParsedMessage[]) => void
    vi.mocked(getChatHistoryTail).mockReturnValueOnce(new Promise(resolve => { finishTail = resolve }))
      .mockResolvedValueOnce(history('Second transcript'))
    vi.mocked(getChatSearchHistory).mockReturnValueOnce(new Promise(resolve => { finishSearch = resolve }))
    const pendingQuestion = { question: 'Pick one', toolUseId: 'same', options: ['A', 'B'] }
    update(session('alpha', { pendingQuestion }), session('beta', { pendingQuestion }))
    render(<TaskBoardSection />)
    await user.click(screen.getByText('Review queue (2)'))
    await user.click(screen.getByText('View conversation'))
    await user.type(screen.getByRole('searchbox', { name: 'Find in conversation' }), 'first')
    await waitFor(() => expect(getChatSearchHistory).toHaveBeenCalledWith('alpha'))
    await user.click(screen.getByText('Skip for now'))
    expect(screen.queryByRole('searchbox', { name: 'Find in conversation' })).toBeNull()
    expect(getChatHistoryTail).toHaveBeenCalledOnce()
    await user.click(screen.getByText('View conversation'))
    expect(await screen.findByText('Second transcript')).toBeVisible()
    expect(getChatHistoryTail).toHaveBeenLastCalledWith('beta', expect.anything())
    await act(async () => {
      finishTail(history('First transcript'))
      finishSearch(history('First result').messages)
    })
    expect(screen.getByRole('searchbox', { name: 'Find in conversation' })).toHaveValue('')
    expect(screen.getByText('Second transcript')).toBeVisible()
    expect(screen.queryByText(/First transcript|First result/)).toBeNull()
    expect(respondQuestion).not.toHaveBeenCalled()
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

  it('keeps multi-part drafts separate across sessions, restores after a skip and clears on submit', async () => {
    const user = userEvent.setup()
    const question = {
      toolUseId: 'shared', question: 'Targets?', options: [], questions: [
        { question: 'Targets?', options: [{ label: 'Win' }, { label: 'Mac' }], multiSelect: true },
        { question: 'Notes?', options: [] },
      ],
    }
    const a = session('alpha', { phase: 'waiting_input', pendingQuestion: question })
    const b = session('beta', { phase: 'waiting_input', pendingQuestion: question })
    update(a, b)
    const view = render(<TaskBoardSection />)
    const start = screen.getByRole('button', { name: 'Review queue (2)' })
    start.focus()
    await user.keyboard('{Enter}')
    expect(screen.getByRole('dialog', { name: 'alpha' })).toBeVisible()
    await user.click(screen.getByLabelText('Win'))
    await user.type(screen.getAllByRole('textbox')[1], 'Keep line breaks{Enter}OK')
    await user.click(screen.getByRole('button', { name: 'Skip for now' }))
    expect(screen.getByRole('dialog', { name: 'beta' })).toBeVisible()
    expect(screen.getByLabelText('Win')).not.toBeChecked()
    expect(screen.getAllByRole('textbox')[1]).toHaveValue('')
    await user.click(screen.getByLabelText('Mac'))
    await user.click(screen.getByRole('button', { name: 'Close' }))
    expect(start).toHaveFocus()
    expect(screen.getAllByText('Draft')).toHaveLength(2)
    expect(respondQuestion).not.toHaveBeenCalled()
    view.unmount()
    update({ ...a, pendingQuestion: structuredClone(question) }, b)
    render(<TaskBoardSection />)
    await user.click(screen.getByText('beta'))
    expect(screen.getByLabelText('Mac')).toBeChecked()
    await user.click(screen.getByRole('button', { name: 'Clear draft' }))
    expect(screen.getByLabelText('Mac')).not.toBeChecked()
    await user.click(screen.getByRole('button', { name: 'Close' }))
    expect(screen.getAllByText('Draft')).toHaveLength(1)
    await user.click(screen.getByText('alpha'))
    expect(screen.getByLabelText('Win')).toBeChecked()
    expect(screen.getAllByRole('textbox')[1]).toHaveValue('Keep line breaks\nOK')
    await user.click(screen.getByRole('button', { name: 'Submit All' }))
    expect(respondQuestion).toHaveBeenCalledExactlyOnceWith('alpha', JSON.stringify({
      'Targets?': 'Win', 'Notes?': 'Keep line breaks\nOK',
    }), 'shared')
    expect(useSessionStore.getState().questionDrafts.size).toBe(0)
    expect(screen.queryByRole('dialog')).toBeNull()
  })

  it('drops drafts when the choices change, the request is replaced, withdrawn or removed', async () => {
    const user = userEvent.setup()
    const question = { toolUseId: 'first', question: 'Pick', options: ['One', 'Two'] }
    const work = session('work', { phase: 'waiting_input', pendingQuestion: question })
    update(work)
    render(<TaskBoardSection />)
    await user.click(screen.getByText('work'))
    await user.click(screen.getByLabelText('Two'))
    update({ ...work, pendingQuestion: { ...question, options: ['Three'] } })
    expect(screen.getByLabelText('Three')).not.toBeChecked()
    expect(screen.queryByText('Draft')).toBeNull()
    await user.type(screen.getByRole('textbox'), 'draft')
    update({ ...work, pendingQuestion: { ...question, toolUseId: 'second' } })
    expect(screen.queryByText('Draft')).toBeNull()
    await user.click(screen.getByRole('button', { name: 'Close' }))
    await user.click(screen.getByText('work'))
    expect(screen.getByRole('textbox')).toHaveValue('')
    await user.click(screen.getByLabelText('One'))
    update(session('work'))
    expect(useSessionStore.getState().questionDrafts.size).toBe(0)
    await user.click(screen.getByRole('button', { name: 'Close' }))
    update(work)
    await user.click(screen.getByText('work'))
    await user.click(screen.getByLabelText('Two'))
    act(() => useSessionStore.getState().removeSession('work'))
    expect(useSessionStore.getState().questionDrafts.size).toBe(0)
    expect(respondQuestion).not.toHaveBeenCalled()
  })

  it('rechecks keywords after an async review, skips renamed requests and keeps drafts outside the queue', async () => {
    const user = userEvent.setup()
    const first = session('a', { sessionTitle: 'Ship API', pendingPermission: { toolName: 'Bash', toolInput: 'build', toolUseId: 'p' } })
    const second = session('b', { sessionTitle: 'Ship UI', pendingQuestion: { question: 'Where?', options: [], toolUseId: 'q' } })
    const third = session('c', { sessionTitle: 'Ship docs', planTitle: 'Release notes', planRequestId: 'r' })
    const other = session('d', { sessionTitle: 'Audit', planTitle: 'Logs', planRequestId: 's' })
    update(first, second, third, other)
    render(<TaskBoardSection />)
    const search = screen.getByRole('searchbox', { name: 'Search tasks' })
    await user.type(search, 'ship')
    await user.click(screen.getByText('Ship UI'))
    await user.type(screen.getByRole('textbox'), 'Staging')
    await user.click(screen.getByRole('button', { name: 'Close' }))
    fireEvent.change(search, { target: { value: 'Staging' } })
    expect(screen.queryByRole('article')).toBeNull()
    fireEvent.change(search, { target: { value: 'ship' } })
    await user.click(screen.getByRole('button', { name: 'Review queue (3)' }))
    let finish!: () => void
    vi.mocked(respondPermission).mockImplementationOnce(() => new Promise<void>(resolve => { finish = resolve }))
    await user.click(screen.getByRole('button', { name: 'Allow Once' }))
    update(first, { ...second, sessionTitle: 'Redesign' }, third, { ...other, sessionTitle: 'Ship logs' },
      session('e', { sessionTitle: 'Ship tests', planTitle: 'Tests', planRequestId: 't' }))
    await act(async () => finish())
    expect(screen.getByRole('dialog', { name: 'Ship docs' })).toBeVisible()
    await user.click(screen.getByRole('button', { name: 'Skip for now' }))
    expect(screen.queryByRole('dialog')).toBeNull()
    expect(search).toHaveValue('ship')
    await user.click(screen.getByRole('button', { name: 'Clear search' }))
    await user.click(screen.getByText('Redesign'))
    expect(screen.getByRole('textbox')).toHaveValue('Staging')
    expect(respondPermission).toHaveBeenCalledExactlyOnceWith('a', true, false, 'p')
    expect(respondQuestion).not.toHaveBeenCalled()
    expect(respondPlan).not.toHaveBeenCalled()
  })

  it('reviews only the initial filtered requests, skipping replacements and ignoring new arrivals', async () => {
    const user = userEvent.setup()
    const perm = (id: string, toolUseId = id) => session(id, {
      phase: 'waiting_approval', pendingPermission: { toolUseId, toolName: 'Read', toolInput: id },
    })
    const otherProject = { ...perm('other'), project: 'docs', cwd: '/docs' }
    const otherAgent = { ...perm('claude'), agentType: 'claude-code' as const }
    const ignored = [session('host', { permissionInHostApp: true }), session('failure', { phase: 'error' }), otherProject, otherAgent]
    update(perm('a'), perm('b'), perm('c'), perm('d'), ...ignored)
    render(<TaskBoardSection />)
    await user.selectOptions(screen.getByRole('combobox', { name: 'Agent' }), 'Codex')
    await user.selectOptions(screen.getByRole('combobox', { name: 'Project' }), screen.getByRole('option', { name: 'store' }))
    await user.click(screen.getByRole('button', { name: 'Review queue (4)' }))
    expect(screen.getByRole('dialog', { name: 'a' })).toBeVisible()
    let finish!: () => void
    vi.mocked(respondPermission).mockImplementationOnce(() => new Promise<void>(resolve => { finish = resolve }))
    await user.click(screen.getByRole('button', { name: 'Allow Once' }))
    expect(screen.getByRole('button', { name: 'Skip for now' })).toBeDisabled()
    update(perm('a'), perm('b', 'replaced'), { ...perm('d'), lastActivityAt: Date.now() }, perm('c'), perm('new'), ...ignored)
    await act(async () => finish())
    expect(screen.getByRole('dialog', { name: 'c' })).toBeVisible()
    expect(screen.getByText('Previous request submitted')).toBeVisible()
    const allow = screen.getByRole('button', { name: 'Allow Once' })
    expect(allow).toBeDisabled()
    await user.click(allow)
    expect(respondPermission).toHaveBeenCalledExactlyOnceWith('a', true, false, 'a')
    await user.click(screen.getByRole('button', { name: 'Skip for now' }))
    expect(screen.getByRole('dialog', { name: 'd' })).toBeVisible()
    await waitFor(() => expect(screen.getByRole('button', { name: 'Deny' })).toBeEnabled())
    await user.click(screen.getByRole('button', { name: 'Deny' }))
    expect(respondPermission).toHaveBeenCalledTimes(2)
    expect(respondPermission).toHaveBeenLastCalledWith('d', false, false, 'd')
    expect(screen.queryByRole('dialog')).toBeNull()
    expect(screen.getByRole('button', { name: 'Review queue (3)' })).toHaveFocus()
    expect(jumpToTerminal).not.toHaveBeenCalled()
  })

  it('stays on a failed reply, continues after retry and never submits a replacement or a skipped plan', async () => {
    const user = userEvent.setup()
    const question = session('ask', { phase: 'waiting_input', pendingQuestion: { toolUseId: 'q', question: 'Where?', options: [] } })
    const plan = session('plan', { phase: 'waiting_approval', planTitle: 'Deploy', planRequestId: 'p' })
    update(question, plan)
    render(<TaskBoardSection />)
    await user.click(screen.getByRole('button', { name: 'Review queue (2)' }))
    vi.mocked(respondQuestion).mockRejectedValueOnce(new Error('offline'))
    await user.type(screen.getByRole('textbox'), 'Staging')
    await user.click(screen.getByText('Send'))
    expect(await screen.findByRole('alert')).toHaveTextContent('offline')
    expect(screen.getByRole('textbox')).toHaveValue('Staging')
    await user.click(screen.getByText('Send'))
    expect(screen.getByRole('dialog', { name: 'plan' })).toBeVisible()
    await user.type(screen.getByRole('textbox'), 'Check migrations')
    await user.click(screen.getByRole('button', { name: 'Skip for now' }))
    expect(screen.queryByRole('dialog')).toBeNull()
    expect(screen.getByText('Draft')).toBeVisible()
    update({ ...question, pendingQuestion: { ...question.pendingQuestion!, toolUseId: 'q2' } }, plan)
    await user.click(screen.getByRole('button', { name: 'Review queue (2)' }))
    update(plan)
    expect(screen.getByRole('textbox')).toHaveValue('Check migrations')
    const clear = screen.getByRole('button', { name: 'Clear draft' })
    await waitFor(() => expect(clear).toBeEnabled())
    await user.click(clear)
    expect(screen.getByRole('textbox')).toHaveValue('')
    update({ ...plan, planRequestId: 'new-plan' })
    expect(screen.queryByRole('button', { name: 'Approve plan' })).toBeNull()
    await user.click(screen.getByRole('button', { name: 'Skip for now' }))
    expect(screen.queryByRole('dialog')).toBeNull()
    expect(respondPlan).not.toHaveBeenCalled()
  })
})
