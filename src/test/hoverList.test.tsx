import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { AnimatePresence, motion } from 'framer-motion'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { HoverList } from '../components/notch/HoverList'
import { useConfigStore } from '../stores/configStore'
import { useSessionStore } from '../stores/sessionStore'
import type { SessionState } from '../types/agent'

const tauriMocks = vi.hoisted(() => ({
  respondAutoApprove: vi.fn(() => Promise.resolve()),
  respondPermission: vi.fn(() => Promise.resolve()),
  respondPlan: vi.fn(() => Promise.resolve()),
  respondQuestion: vi.fn(() => Promise.resolve()),
}))

vi.mock('../services/tauriApi', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../services/tauriApi')>()
  return {
    ...actual,
    respondAutoApprove: tauriMocks.respondAutoApprove,
    respondPermission: tauriMocks.respondPermission,
    respondPlan: tauriMocks.respondPlan,
    respondQuestion: tauriMocks.respondQuestion,
  }
})

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, fallback?: string | { defaultValue?: string }) => {
      const translations: Record<string, string> = {
        'notch.tool.compactingContext': '压缩上下文',
      }
      if (translations[key]) return translations[key]
      if (typeof fallback === 'string') return fallback
      return fallback?.defaultValue ?? key
    },
  }),
}))

function session(overrides: Partial<SessionState> = {}): SessionState {
  return {
    id: 's1',
    agentType: 'codex',
    project: 'agentbro',
    terminal: 'Terminal',
    phase: 'processing',
    startedAt: Date.now() - 10_000,
    duration: 10_000,
    tokens: { input: 0, output: 0, cacheRead: 0, cacheCreate: 0 },
    chatHistory: [],
    subagents: [],
    activeTools: [],
    sessionTitle: 'Fix island interactions',
    lastUserMessage: 'Please fix the island',
    pid: 1234,
    ...overrides,
  }
}

function renderInlineQuestion(pendingQuestion: NonNullable<SessionState['pendingQuestion']>, onSessionClick = vi.fn()) {
  const pending = session({ phase: 'waiting_input', pendingQuestion })
  useSessionStore.setState({ sessions: { s1: pending }, sessionList: [pending], questionReplies: new Map() })
  return render(<HoverList sessions={[pending]} onSessionClick={onSessionClick} />)
}

describe('HoverList interactions', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    useSessionStore.setState({ activeOverlay: null, permissionReplies: new Map() })
    useConfigStore.setState({ hoverSpeed: 'instant', maxVisibleSessions: 5, showCacheTTL: false })
  })

  it('opens session detail from the session row', () => {
    const onSessionClick = vi.fn()
    render(<HoverList sessions={[session()]} onSessionClick={onSessionClick} />)

    fireEvent.click(screen.getByText('agentbro · Fix island interactions'))

    expect(onSessionClick).toHaveBeenCalledWith('s1', { fromKeyboard: true })
  })

  it('searches across the visible limit by project, Agent, host, terminal, prompt and path', async () => {
    useConfigStore.setState({ maxVisibleSessions: 1 })
    const open = vi.fn()
    const local = session({ sessionTitle: 'Local order' })
    const remote = session({
      id: 'remote', project: 'Payments', sessionTitle: 'Refunds', terminal: 'WezTerm',
      remoteHostName: 'Shanghai', cwd: '/srv/checkout', lastUserMessage: '修复退款流程', phase: 'idle',
    })
    render(<HoverList sessions={[local, remote]} onSessionClick={open} />)
    expect(screen.queryByRole('button', { name: /Refunds/ })).toBeNull()
    fireEvent.keyDown(window, { key: '/' })
    const input = screen.getByRole('searchbox')
    expect(input).toHaveFocus()
    fireEvent.change(input, { target: { value: '  CODEX  退款 payments   SHANGHAI wezterm /srv/checkout refund ' } })
    expect(screen.getByRole('button', { name: /Refunds/ })).toBeVisible()
    expect(screen.queryByRole('button', { name: /Local order/ })).toBeNull()
    fireEvent.keyDown(input, { key: 'Enter' })
    expect(open).toHaveBeenCalledExactlyOnceWith('remote', { fromKeyboard: true })
    fireEvent.keyDown(input, { key: 'Escape' })
    expect(input).toHaveValue('')
    await waitFor(() => expect(screen.getByRole('button', { name: /Local order/ })).toBeVisible())
    expect(screen.queryByRole('button', { name: /Refunds/ })).toBeNull()
  })

  it('pins the first match across priority changes and drops the search once all sessions leave', () => {
    const open = vi.fn()
    const first = session({ sessionTitle: 'Earlier result' })
    const second = session({ id: 's2', sessionTitle: 'Later result', phase: 'idle' })
    const list = (rows: SessionState[]) => <HoverList sessions={rows} onSessionClick={open} />
    const { rerender } = render(list([first, second]))
    const input = screen.getByRole('searchbox')
    fireEvent.change(input, { target: { value: 'result' } })
    rerender(list([first, { ...second, phase: 'error' }]))
    fireEvent.keyDown(input, { key: 'Enter' })
    expect(open).toHaveBeenCalledExactlyOnceWith('s1', { fromKeyboard: true })
    rerender(list([]))
    rerender(list([first, second]))
    expect(screen.getByRole('searchbox')).toHaveValue('')
  })

  it('leaves slash in other inputs and finds full titles without searching hidden chat history', () => {
    const first = session({ sessionTitle: 'A'.repeat(100) + ' workflow' })
    const other = session({ id: 's2', sessionTitle: 'Other', responseText: 'workflow' })
    render(<><input aria-label="Message" /><HoverList sessions={[first, other]} onSessionClick={vi.fn()} /></>)
    const editor = screen.getByLabelText('Message')
    editor.focus()
    expect(fireEvent.keyDown(editor, { key: '/' })).toBe(true)
    expect(editor).toHaveFocus()
    fireEvent.change(screen.getByRole('searchbox'), { target: { value: 'ｗｏｒｋｆｌｏｗ' } })
    expect(screen.getByRole('button', { name: /AAAA/ })).toBeVisible()
    expect(screen.queryByRole('button', { name: /Other/ })).toBeNull()
  })

  it('keeps the chosen search result by ID on reorder and ignores IME confirmation and empty matches', () => {
    const open = vi.fn()
    const first = session({ sessionTitle: 'One' })
    const second = session({ id: 's2', sessionTitle: 'Two', phase: 'idle' })
    const list = (rows: SessionState[]) => <HoverList sessions={rows} onSessionClick={open} />
    const { rerender } = render(list([first, second]))
    const input = screen.getByRole('searchbox')
    input.focus()
    fireEvent.change(input, { target: { value: 'agentbro' } })
    fireEvent.keyDown(input, { key: 'ArrowDown' })
    rerender(list([{ ...second, phase: 'waiting_input' }, first]))
    fireEvent.keyDown(input, { key: 'Enter', isComposing: true })
    fireEvent.keyDown(input, { key: 'Enter', keyCode: 229 })
    fireEvent.keyDown(input, { key: 'Enter', repeat: true })
    expect(open).not.toHaveBeenCalled()
    fireEvent.keyDown(input, { key: 'Enter' })
    expect(open).toHaveBeenCalledExactlyOnceWith('s2', { fromKeyboard: true })
    fireEvent.keyDown(input, { key: 'ArrowDown' })
    fireEvent.keyDown(input, { key: 'Enter' })
    expect(open).toHaveBeenLastCalledWith('s1', { fromKeyboard: true })
    fireEvent.change(input, { target: { value: 'no such workspace' } })
    expect(screen.getByText('notch.sessionSearch.noMatches')).toBeInTheDocument()
    fireEvent.keyDown(input, { key: 'Enter' })
    expect(open).toHaveBeenCalledTimes(2)
    fireEvent.click(screen.getByRole('button', { name: 'notch.sessionSearch.clear' }))
    expect(input).toHaveValue('')
    expect(input).toHaveFocus()
  })

  it('retains a hidden inline draft and shows incoming attention requests beyond the cap', async () => {
    useConfigStore.setState({ maxVisibleSessions: 1 })
    const plan = session({ sessionTitle: 'Design review', phase: 'waiting_approval', planTitle: 'Check changes' })
    useSessionStore.setState({ sessions: { s1: plan }, planDrafts: new Map() })
    const busy = session({ id: 'busy', sessionTitle: 'Build server' })
    const problem = session({ id: 'broken', sessionTitle: 'Failed task', phase: 'error' })
    const list = (rows: SessionState[]) => <HoverList sessions={rows} onSessionClick={vi.fn()} />
    const { rerender } = render(list([plan, busy]))
    const draft = screen.getByPlaceholderText('Tell Claude what to change...')
    fireEvent.change(draft, { target: { value: 'Keep my draft' } })
    const input = screen.getByRole('searchbox')
    fireEvent.change(input, { target: { value: 'server' } })
    expect(draft).not.toBeVisible()
    expect(draft.closest('[inert]')).not.toBeNull()
    rerender(list([plan, busy, problem]))
    const attention = screen.getByRole('button', { name: 'notch.sessionSearch.attention' })
    expect(attention).toHaveTextContent('2')
    fireEvent.click(attention)
    expect(input).toHaveValue('')
    expect(attention).toHaveAttribute('aria-pressed', 'true')
    expect(screen.getByRole('button', { name: /Failed task/ })).toBeVisible()
    expect(screen.queryByRole('button', { name: /Build server/ })).toBeNull()
    expect(screen.getByDisplayValue('Keep my draft')).toBeVisible()
    rerender(list([busy]))
    expect(screen.getByText('notch.sessionSearch.caughtUp')).toBeInTheDocument()
    fireEvent.click(attention)
    await waitFor(() => expect(screen.getByRole('button', { name: /Build server/ })).toBeVisible())
    expect(screen.queryByRole('searchbox')).toBeNull()
  })

  it('opens Qoder Desktop for an approval that left the Island', () => {
    const onJumpToTerminal = vi.fn()
    const desktop = session({
      agentType: 'qoder-desktop',
      phase: 'waiting_input',
      permissionInHostApp: true,
      pid: undefined,
      terminal: '',
    })
    const { rerender } = render(
      <HoverList sessions={[desktop]} onSessionClick={vi.fn()} onJumpToTerminal={onJumpToTerminal} />,
    )

    expect(screen.getByText('Qoder Desktop')).toBeInTheDocument()
    expect(screen.getByText('Check the approval in Qoder')).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: '拒绝' })).not.toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'Open app' }))
    expect(onJumpToTerminal).toHaveBeenCalledExactlyOnceWith('s1')

    rerender(
      <HoverList
        sessions={[{ ...desktop, permissionInHostApp: false, termBundleId: 'com.qoder.app.helper.Renderer' }]}
        onSessionClick={vi.fn()}
        onJumpToTerminal={onJumpToTerminal}
      />,
    )
    expect(screen.getByText('Qoder Desktop')).toBeInTheDocument()
    expect(screen.queryByText('Check the approval in Qoder')).not.toBeInTheDocument()
    expect(screen.queryByText('Renderer')).not.toBeInTheDocument()
  })

  it('falls back to the real prompt when a Codex title is environment context', () => {
    render(
      <HoverList
        sessions={[session({
          sessionTitle: '<environment_context>\n  <cwd>/tmp/agentbro</cwd>\n</environment_context>',
          lastUserMessage: 'Build AgentBro landing page',
        })]}
        onSessionClick={vi.fn()}
      />,
    )

    expect(screen.getByText('agentbro · Build AgentBro landing page')).toBeInTheDocument()
    expect(screen.queryByText(/environment_context/)).not.toBeInTheDocument()
  })

  it('keeps Unknown project labels when the backend cannot infer a project', () => {
    render(
      <HoverList
        sessions={[session({
          project: 'Unknown',
          sessionTitle: '@skill:expert-manager 帮我创建一个内容创作专家',
          lastUserMessage: '@skill:expert-manager 帮我创建一个内容创作专家',
        })]}
        onSessionClick={vi.fn()}
      />,
    )

    expect(document.querySelector('.hover-list__session-title')).toHaveTextContent('Unknown · @skill:expert-manager 帮我创建一个内容创作专家')
  })

  it('opens session detail on mouse down so hover state cannot swallow the click', () => {
    const onSessionClick = vi.fn()
    render(<HoverList sessions={[session()]} onSessionClick={onSessionClick} />)

    fireEvent.mouseDown(screen.getByText('agentbro · Fix island interactions'), { button: 0 })

    expect(onSessionClick).toHaveBeenCalledWith('s1')
  })

  it('exposes the session opener and inline actions as independent controls', async () => {
    const onSessionClick = vi.fn()
    const user = userEvent.setup()
    render(
      <HoverList
        sessions={[session({ phase: 'waiting_approval', pendingPermission: { toolName: 'Bash', toolInput: 'pnpm test' } })]}
        onSessionClick={onSessionClick}
        onJumpToTerminal={vi.fn()}
      />,
    )

    const title = 'agentbro · Fix island interactions'
    const open = screen.getByRole('button', { name: title })
    const group = screen.getByRole('group', { name: title })
    expect(open.tagName).toBe('BUTTON')
    const mute = within(group).getByRole('button', { name: 'Mute notifications (30 min)' })
    const jump = within(group).getByRole('button', { name: 'notch.jumpToTerminal' })
    const deny = within(group).getByRole('button', { name: '拒绝' })
    for (const action of [mute, jump, deny]) expect(open).not.toContainElement(action)

    await user.tab()
    expect(open).toHaveFocus()
    await user.click(open)
    expect(onSessionClick).toHaveBeenCalledExactlyOnceWith('s1')
  })

  it('ignores right-click without opening the session', () => {
    const onSessionClick = vi.fn()
    render(<HoverList sessions={[session({ cwd: '/tmp/agentbro' })]} onSessionClick={onSessionClick} />)

    fireEvent.contextMenu(screen.getByText('agentbro · Fix island interactions'))

    expect(onSessionClick).not.toHaveBeenCalled()
    expect(screen.queryByRole('menu')).not.toBeInTheDocument()
  })

  it('shows named subagents and opens their history rows', () => {
    const onSubagentClick = vi.fn()
    const current = session({
      subagents: [{
        agentId: 'ae7a77784c43f40e1',
        name: 'calc-a',
        agentType: 'general-purpose',
        description: 'Calculate 1+1 (Agent A)',
        transcriptPath: '/tmp/main.jsonl',
        agentTranscriptPath: '/tmp/agent-ae7a77784c43f40e1.jsonl',
        lastAssistantMessage: '2',
        startedAt: Date.now() - 2_000,
        completedAt: Date.now() - 1_000,
        status: 'completed',
        tools: [],
      }],
    })

    render(
      <HoverList
        sessions={[current]}
        onSessionClick={vi.fn()}
        onSubagentClick={onSubagentClick}
      />,
    )

    expect(screen.getByText('Subagents (1)')).toBeInTheDocument()
    expect(screen.getByText('@calc-a')).toBeInTheDocument()
    expect(screen.getByText('Calculate 1+1 (Agent A)')).toBeInTheDocument()
    expect(screen.getByText('完成')).toHaveClass('hover-list__subagent-status--completed')

    fireEvent.click(screen.getByText('@calc-a'))

    expect(onSubagentClick).toHaveBeenCalledWith('s1', current.subagents[0])
  })

  it('hides completed subagents in the session list after a newer user message', () => {
    const now = Date.now()
    render(
      <HoverList
        sessions={[session({
          lastUserMessage: 'Next task please',
          lastUserMessageAt: now,
          subagents: [{
            agentId: 'old-agent',
            name: 'old-work',
            agentType: 'explorer',
            description: 'Explore old task',
            startedAt: now - 8_000,
            completedAt: now - 5_000,
            status: 'completed',
            tools: [],
            lastAssistantMessage: 'Old work complete.',
          }],
        })]}
        onSessionClick={vi.fn()}
      />,
    )

    expect(screen.queryByText('Subagents (1)')).not.toBeInTheDocument()
    expect(screen.queryByText('@old-work')).not.toBeInTheDocument()
  })

  it('keeps running subagents visible even after a newer user message', () => {
    const now = Date.now()
    render(
      <HoverList
        sessions={[session({
          lastUserMessage: 'Next task please',
          lastUserMessageAt: now,
          subagents: [{
            agentId: 'running-agent',
            name: 'active-work',
            agentType: 'explorer',
            description: 'Explore current task',
            startedAt: now - 8_000,
            status: 'running',
            tools: ['Read'],
          }],
        })]}
        onSessionClick={vi.fn()}
      />,
    )

    expect(screen.getByText('Subagents (1)')).toBeInTheDocument()
    expect(screen.getByText('@active-work')).toBeInTheDocument()
    expect(screen.getByText('运行中')).toHaveClass('hover-list__subagent-status--running')
  })

  it('drops completed subagents from an earlier wave once a new wave is running (codex)', () => {
    const now = Date.now()
    render(
      <HoverList
        sessions={[session({
          agentType: 'codex',
          subagents: [
            {
              agentId: 'old-done',
              name: 'wave-1',
              agentType: 'worker',
              description: 'Earlier turn work',
              startedAt: now - 60_000,
              completedAt: now - 50_000,
              status: 'completed',
              tools: [],
              lastAssistantMessage: 'Wave 1 done.',
            },
            {
              agentId: 'new-running',
              name: 'wave-2',
              agentType: 'worker',
              description: 'Current turn work',
              startedAt: now - 2_000,
              status: 'running',
              tools: ['Read'],
            },
          ],
        })]}
        onSessionClick={vi.fn()}
      />,
    )

    expect(screen.getByText('Subagents (1)')).toBeInTheDocument()
    expect(screen.getByText('@wave-2')).toBeInTheDocument()
    expect(screen.queryByText('@wave-1')).not.toBeInTheDocument()
  })

  it('summarizes running subagents like a child-agent team', () => {
    render(
      <HoverList
        sessions={[session({
          subagents: [
            {
              agentId: 'agent-a',
              name: 'ui-state',
              agentType: 'explorer',
              description: 'Map session states',
              startedAt: Date.now() - 2_000,
              status: 'running',
              tools: ['Read'],
            },
            {
              agentId: 'agent-b',
              name: 'parser',
              agentType: 'worker',
              description: 'Parse transcript sidechains',
              startedAt: Date.now() - 3_000,
              completedAt: Date.now() - 1_000,
              status: 'completed',
              tools: [],
              lastAssistantMessage: 'Sidechain transcript is ready.',
            },
          ],
        })]}
        onSessionClick={vi.fn()}
      />,
    )

    expect(screen.getByText('Subagents (2)')).toBeInTheDocument()
    expect(screen.getByText('@ui-state')).toBeInTheDocument()
    expect(screen.getByText('运行中')).toHaveClass('hover-list__subagent-status--running')
    expect(screen.getByText('@parser')).toBeInTheDocument()
    expect(screen.getByText('Parse transcript sidechains')).toBeInTheDocument()
    expect(screen.getByText('完成')).toHaveClass('hover-list__subagent-status--completed')
  })

  it('jumps from the arrow without opening detail', () => {
    const onSessionClick = vi.fn()
    const onJumpToTerminal = vi.fn()
    render(
      <HoverList
        sessions={[session()]}
        onSessionClick={onSessionClick}
        onJumpToTerminal={onJumpToTerminal}
      />,
    )

    fireEvent.click(screen.getByRole('button', { name: 'notch.jumpToTerminal' }))

    expect(onJumpToTerminal).toHaveBeenCalledWith('s1')
    expect(onSessionClick).not.toHaveBeenCalled()
  })

  it('still jumps from the arrow when terminal metadata is not ready', () => {
    const onSessionClick = vi.fn()
    const onJumpToTerminal = vi.fn()
    render(
      <HoverList
        sessions={[session({ agentType: 'claude-code', pid: undefined, tty: undefined })]}
        onSessionClick={onSessionClick}
        onJumpToTerminal={onJumpToTerminal}
      />,
    )

    fireEvent.click(screen.getByRole('button', { name: 'notch.jumpToTerminal' }))

    expect(onJumpToTerminal).toHaveBeenCalledWith('s1')
    expect(onSessionClick).not.toHaveBeenCalled()
  })

  it('allows Codex Desktop sessions without terminal metadata to jump', () => {
    const onSessionClick = vi.fn()
    const onJumpToTerminal = vi.fn()
    render(
      <HoverList
        sessions={[session({ pid: undefined, tty: undefined, terminal: 'Codex' })]}
        onSessionClick={onSessionClick}
        onJumpToTerminal={onJumpToTerminal}
      />,
    )

    fireEvent.click(screen.getByRole('button', { name: 'notch.jumpToTerminal' }))

    expect(onJumpToTerminal).toHaveBeenCalledWith('s1')
    expect(onSessionClick).not.toHaveBeenCalled()
  })

  it('hides jump for recovered sessions without terminal metadata', () => {
    render(
      <HoverList
        sessions={[session({ terminal: '', pid: undefined, tty: undefined, termBundleId: undefined })]}
        onSessionClick={vi.fn()}
        onJumpToTerminal={vi.fn()}
      />,
    )

    expect(screen.queryByRole('button', { name: 'notch.jumpToTerminal' })).not.toBeInTheDocument()
  })

  it('labels Codex App sessions by app instead of cwd-derived project names', () => {
    const { container } = render(
      <HoverList
        sessions={[session({
          project: 'free-chat',
          cwd: '/Users/me/Library/Application Support/Codex/free-chat',
          terminal: 'Codex',
          termProgram: 'iTerm.app',
          termBundleId: 'com.openai.codex',
        })]}
        onSessionClick={vi.fn()}
      />,
    )

    expect(screen.getByText('Codex App')).toBeInTheDocument()
    expect(screen.getByText('Codex')).toBeInTheDocument()
    expect(screen.queryByText('iTerm2')).not.toBeInTheDocument()
    expect(screen.queryByText('Free Chat')).not.toBeInTheDocument()
    expect(container.querySelector('.mascot-image')).toHaveAttribute('data-mascot-source', 'codex')
    expect(container.querySelector('.pixel-indicator')).not.toBeInTheDocument()
  })

  it('labels app-hosted sessions by app bundle and hides stale terminal metadata', () => {
    render(
      <HoverList
        sessions={[session({
          agentType: 'claude-code',
          terminal: '/dev/ttys001',
          termProgram: 'iTerm.app',
          termBundleId: 'com.example.AgentHost',
        })]}
        onSessionClick={vi.fn()}
      />,
    )

    expect(screen.getByText('Claude')).toBeInTheDocument()
    expect(screen.getByText('AgentHost')).toBeInTheDocument()
    expect(screen.queryByText('iTerm2')).not.toBeInTheDocument()
  })

  it('infers terminal source from bundle metadata when terminal is a tty', () => {
    render(
      <HoverList
        sessions={[session({
          agentType: 'claude-code',
          terminal: '/dev/ttys001',
          termBundleId: 'com.googlecode.iterm2',
        })]}
        onSessionClick={vi.fn()}
      />,
    )

    expect(screen.getByText('Claude')).toBeInTheDocument()
    expect(screen.getByText('iTerm2')).toBeInTheDocument()
  })

  it('uses a subdued dot for inactive sessions', () => {
    const { container } = render(
      <HoverList
        sessions={[session({
          phase: 'idle',
          idleSince: Date.now() - 60_000,
        })]}
        onSessionClick={vi.fn()}
      />,
    )

    expect(container.querySelector('.hover-list__expired-dot')).toBeInTheDocument()
    expect(container.querySelector('.mascot-image')).not.toBeInTheDocument()
  })

  it('shows terminal program badges even when the terminal is not in the color table', () => {
    render(
      <HoverList
        sessions={[session({ terminal: 'Ghostty' })]}
        onSessionClick={vi.fn()}
      />,
    )

    expect(screen.getByText('Ghostty')).toHaveClass('hover-list__terminal-badge')
  })

  it('shows iTerm terminal badges with the terminal style', () => {
    render(
      <HoverList
        sessions={[session({ terminal: 'iTerm' })]}
        onSessionClick={vi.fn()}
      />,
    )

    expect(screen.getByText('iTerm')).toHaveClass('hover-list__terminal-badge')
  })

  it('derives terminal badges from bundle ids when terminal is only a tty', () => {
    render(
      <HoverList
        sessions={[session({ terminal: '/dev/ttys001', termBundleId: 'com.googlecode.iterm2' })]}
        onSessionClick={vi.fn()}
      />,
    )

    expect(screen.getByText('iTerm2')).toHaveClass('hover-list__terminal-badge')
    expect(screen.queryByText('/dev/ttys001')).not.toBeInTheDocument()
  })

  it('labels Wave sessions from the bundle id', () => {
    render(
      <HoverList
        sessions={[session({ terminal: '/dev/ttys001', termBundleId: 'dev.commandline.waveterm' })]}
        onSessionClick={vi.fn()}
      />,
    )

    expect(screen.getByText('Wave')).toHaveClass('hover-list__terminal-badge')
    expect(screen.queryByText('/dev/ttys001')).not.toBeInTheDocument()
  })

  it('falls back to TERM_PROGRAM when bundle id is missing', () => {
    render(
      <HoverList
        sessions={[session({ terminal: '/dev/ttys001', termProgram: 'Ghostty' })]}
        onSessionClick={vi.fn()}
      />,
    )

    expect(screen.getByText('Ghostty')).toHaveClass('hover-list__terminal-badge')
    expect(screen.queryByText('/dev/ttys001')).not.toBeInTheDocument()
  })

  it('keeps bare tty values out of the session list badges', () => {
    render(
      <HoverList
        sessions={[session({ terminal: '/dev/ttys001', termBundleId: undefined })]}
        onSessionClick={vi.fn()}
      />,
    )

    expect(screen.queryByText('/dev/ttys001')).not.toBeInTheDocument()
    expect(document.querySelector('.hover-list__terminal-badge')).not.toBeInTheDocument()
  })

  it('renders Codex list items with title, latest user prompt, and response fallback rows', () => {
    render(
      <HoverList
        sessions={[session({
          phase: 'idle',
          sessionTitle: undefined,
          lastUserMessage: undefined,
          responseText: undefined,
          description: undefined,
          chatHistory: [
            { role: 'user', content: '第三个自定义高度怎么都不生效', timestamp: 1 },
            { role: 'assistant', content: '确实，第三个自定义高度之前没有正确同步。', timestamp: 2 },
          ],
        })]}
        onSessionClick={vi.fn()}
      />,
    )

    expect(screen.getByText('agentbro · 第三个自定义高度怎么都不生效')).toBeInTheDocument()
    expect(screen.getByText('第三个自定义高度怎么都不生效')).toBeInTheDocument()
    expect(screen.getByText('确实，第三个自定义高度之前没有正确同步。')).toBeInTheDocument()
  })

  it('unwraps Codex title metadata instead of rendering raw JSON', () => {
    render(
      <HoverList
        sessions={[session({
          phase: 'idle',
          sessionTitle: '{"title":"修复灵动岛乱码"}',
          lastUserMessage: undefined,
          responseText: '{"title":"修复灵动岛乱码"}',
          description: undefined,
        })]}
        onSessionClick={vi.fn()}
      />,
    )

    expect(screen.getAllByText('修复灵动岛乱码').length).toBeGreaterThan(0)
    expect(screen.queryByText('{"title":"修复灵动岛乱码"}')).not.toBeInTheDocument()
  })

  it('shows generic working text for processing sessions without a tool', () => {
    render(
      <HoverList
        sessions={[session({
          phase: 'processing',
          lastToolName: undefined,
          description: 'Processing user input: Please fix the island',
        })]}
        onSessionClick={vi.fn()}
      />,
    )

    expect(screen.getByText('notch.working')).toBeInTheDocument()
    expect(screen.queryByText('Processing user input: Please fix the island')).not.toBeInTheDocument()
  })

  it('shows done and needs-attention list ribbons', () => {
    render(
      <HoverList
        sessions={[
          session({ id: 'done', phase: 'done', sessionTitle: 'Completed task' }),
          session({ id: 'error', phase: 'error', sessionTitle: 'Failed task', description: 'Hook failed' }),
        ]}
        onSessionClick={vi.fn()}
      />,
    )

    expect(screen.getByText('Done')).toBeInTheDocument()
    expect(screen.getByText('Needs attention')).toBeInTheDocument()
  })

  it('localizes compacting context tool labels', () => {
    render(
      <HoverList
        sessions={[session({
          phase: 'compacting',
          lastToolName: 'Compacting context',
        })]}
        onSessionClick={vi.fn()}
      />,
    )

    expect(screen.getByText('压缩上下文')).toHaveClass('hover-list__tool-label--compact')
    expect(screen.queryByText('Compacting context')).not.toBeInTheDocument()
  })

  it('shows compacting context from a processing description without a tool label', () => {
    render(
      <HoverList
        sessions={[session({
          phase: 'processing',
          lastToolName: undefined,
          description: 'Compacting conversation...',
        })]}
        onSessionClick={vi.fn()}
      />,
    )

    expect(screen.getByText('压缩上下文')).toHaveClass('hover-list__tool-label--compact')
    expect(screen.queryByText('Compacting conversation...')).not.toBeInTheDocument()
  })

  it('renders Codex edit targets with change counts', () => {
    const { container } = render(
      <HoverList
        sessions={[session({
          lastToolName: 'Edit',
          lastToolTarget: 'OverlayFeedbackPanel.tsx +68 -41',
        })]}
        onSessionClick={vi.fn()}
      />,
    )

    expect(screen.getByText('notch.tool.editing')).toBeInTheDocument()
    expect(screen.getByText('OverlayFeedbackPanel.tsx')).toHaveClass('hover-list__tool-target-name')
    expect(screen.getByText('+68')).toHaveClass('hover-list__tool-count--add')
    expect(screen.getByText('-41')).toHaveClass('hover-list__tool-count--del')
    expect(container.querySelector('.hover-list__tool-target--changes')).toBeInTheDocument()
  })

  it('shows only file names for path-based tool targets in the session list', () => {
    render(
      <HoverList
        sessions={[session({
          lastToolName: 'Read',
          lastToolTarget: '/Users/demo/projects/agentbro/src-tauri/src/hooks/tool_processor.rs',
        })]}
        onSessionClick={vi.fn()}
      />,
    )

    expect(screen.getByText('tool_processor.rs')).toBeInTheDocument()
    expect(screen.queryByText(/\/Users\/demo\/projects/)).not.toBeInTheDocument()
  })

  it('supports keyboard navigation and Enter jump like the island panel', () => {
    const onSessionClick = vi.fn()
    const onJumpToTerminal = vi.fn()
    render(
      <HoverList
        sessions={[
          session({ id: 's1', phase: 'idle', sessionTitle: 'Idle session' }),
          session({ id: 's2', phase: 'waiting_approval', sessionTitle: 'Approval needed' }),
          session({ id: 's3', phase: 'processing', sessionTitle: 'Working session' }),
        ]}
        onSessionClick={onSessionClick}
        onJumpToTerminal={onJumpToTerminal}
      />,
    )

    fireEvent.keyDown(window, { key: 'ArrowDown' })
    fireEvent.keyDown(window, { key: 'Enter' })

    expect(onJumpToTerminal).toHaveBeenCalledWith('s2')
    expect(onSessionClick).not.toHaveBeenCalled()
  })

  it('leaves candidate navigation keys with the input method', () => {
    const onJumpToTerminal = vi.fn()
    render(<HoverList sessions={[session()]} onSessionClick={vi.fn()} onJumpToTerminal={onJumpToTerminal} />)

    expect(fireEvent.keyDown(window, { key: 'ArrowDown', isComposing: true })).toBe(true)
    expect(fireEvent.keyDown(window, { key: 'ArrowUp', keyCode: 229 })).toBe(true)
    fireEvent.keyDown(window, { key: 'Enter' })
    expect(onJumpToTerminal).not.toHaveBeenCalled()

    fireEvent.keyDown(window, { key: 'ArrowDown' })
    fireEvent.keyDown(window, { key: 'Enter' })
    expect(onJumpToTerminal).toHaveBeenCalledExactlyOnceWith('s1')
  })

  it('keeps the keyboard selection when a live update reorders the rows', () => {
    const onSessionClick = vi.fn()
    const onJumpToTerminal = vi.fn()
    const working = session({ id: 'working', sessionTitle: 'Working session' })
    const idle = session({ id: 'idle', phase: 'idle', sessionTitle: 'Other session' })
    const list = (sessions: SessionState[]) => (
      <HoverList sessions={sessions} onSessionClick={onSessionClick} onJumpToTerminal={onJumpToTerminal} />
    )
    const { rerender } = render(list([working, idle]))

    fireEvent.keyDown(window, { key: 'ArrowDown' })
    rerender(list([working, { ...idle, phase: 'waiting_approval' }]))
    fireEvent.keyDown(window, { key: 'Enter' })

    expect(onJumpToTerminal).toHaveBeenCalledExactlyOnceWith('working')
    expect(screen.getByRole('group', { name: /Working session/ })).toHaveClass('hover-list__card--selected')
    expect(screen.getByRole('group', { name: /Other session/ })).not.toHaveClass('hover-list__card--selected')

    fireEvent.keyDown(window, { key: 'ArrowUp' })
    fireEvent.keyDown(window, { key: 'Enter' })
    expect(onJumpToTerminal).toHaveBeenNthCalledWith(2, 'idle')
    expect(onSessionClick).not.toHaveBeenCalled()
  })

  it('leaves Enter unhandled when the selected session moves outside the visible limit', () => {
    useConfigStore.setState({ maxVisibleSessions: 1 })
    const onJumpToTerminal = vi.fn()
    const onSessionClick = vi.fn()
    const working = session({ id: 'working', sessionTitle: 'Working session' })
    const idle = session({ id: 'idle', phase: 'idle', sessionTitle: 'Other session' })
    const list = (sessions: SessionState[]) => (
      <HoverList sessions={sessions} onSessionClick={onSessionClick} onJumpToTerminal={onJumpToTerminal} />
    )
    const { rerender } = render(list([working, idle]))

    fireEvent.keyDown(window, { key: 'ArrowDown' })
    rerender(list([working, { ...idle, phase: 'waiting_approval' }]))
    expect(fireEvent.keyDown(window, { key: 'Enter' })).toBe(true)
    expect(onJumpToTerminal).not.toHaveBeenCalled()

    fireEvent.keyDown(window, { key: 'ArrowDown' })
    fireEvent.keyDown(window, { key: 'Enter' })
    expect(onJumpToTerminal).toHaveBeenCalledExactlyOnceWith('idle')
  })

  it('does not route the Enter key through the exiting session list', () => {
    const onSessionClick = vi.fn()
    const onJumpToTerminal = vi.fn()
    const list = (visible: boolean) => (
      <AnimatePresence>
        {visible && (
          <motion.div key="hover" exit={{ opacity: 0 }} transition={{ duration: 1 }}>
            <HoverList sessions={[session()]} onSessionClick={onSessionClick} onJumpToTerminal={onJumpToTerminal} />
          </motion.div>
        )}
      </AnimatePresence>
    )
    const { rerender } = render(list(true))

    fireEvent.keyDown(window, { key: 'ArrowDown' })
    rerender(list(false))
    expect(screen.getByText('agentbro · Fix island interactions')).toBeInTheDocument()
    expect(fireEvent.keyDown(window, { key: 'Enter' })).toBe(true)
    expect(onJumpToTerminal).not.toHaveBeenCalled()
    expect(onSessionClick).not.toHaveBeenCalled()
  })

  it('opens a focused row with Enter or Space without jumping to the terminal', async () => {
    const onSessionClick = vi.fn()
    const onJumpToTerminal = vi.fn()
    const user = userEvent.setup()
    render(<HoverList sessions={[session()]} onSessionClick={onSessionClick} onJumpToTerminal={onJumpToTerminal} />)
    fireEvent.keyDown(window, { key: 'ArrowDown' })

    screen.getByRole('button', { name: /Fix island interactions/ }).focus()
    await user.keyboard('{Enter}')
    expect(onSessionClick).toHaveBeenCalledExactlyOnceWith('s1', { fromKeyboard: true })
    await user.keyboard(' ')
    expect(onSessionClick).toHaveBeenCalledTimes(2)
    expect(onJumpToTerminal).not.toHaveBeenCalled()
  })

  it('moves title focus with the selection so Enter and Space open the displayed row', async () => {
    const onSessionClick = vi.fn()
    const onJumpToTerminal = vi.fn()
    const user = userEvent.setup()
    render(
      <HoverList
        sessions={[
          session({ id: 'working', phase: 'processing', sessionTitle: 'Working session' }),
          session({ id: 'idle', phase: 'idle', sessionTitle: 'Other session' }),
        ]}
        onSessionClick={onSessionClick}
        onJumpToTerminal={onJumpToTerminal}
      />,
    )
    const working = screen.getByRole('button', { name: /Working session/ })
    const idle = screen.getByRole('button', { name: /Other session/ })
    working.focus()

    await user.keyboard('{ArrowDown}')
    expect(idle).toHaveFocus()
    expect(screen.getByRole('group', { name: /Other session/ })).toHaveClass('hover-list__card--selected')
    await user.keyboard('{Enter}')
    expect(onSessionClick).toHaveBeenNthCalledWith(1, 'idle', { fromKeyboard: true })

    await user.keyboard('{ArrowUp}')
    expect(working).toHaveFocus()
    await user.keyboard(' ')
    expect(onSessionClick).toHaveBeenNthCalledWith(2, 'working', { fromKeyboard: true })
    expect(onJumpToTerminal).not.toHaveBeenCalled()
  })

  it('keeps Enter and Space on the focused inline permission control', async () => {
    const onSessionClick = vi.fn()
    const onJumpToTerminal = vi.fn()
    const user = userEvent.setup()
    const denied = session({ phase: 'waiting_approval', pendingPermission: { toolName: 'Bash', toolInput: 'pnpm test' } })
    const allowed = session({ phase: 'waiting_approval', pendingPermission: { toolName: 'Bash', toolInput: 'pnpm build' } })
    useSessionStore.setState({ sessions: { s1: denied } })
    const other = session({ id: 'other', phase: 'idle', sessionTitle: 'Unrelated session' })
    const { rerender } = render(
      <HoverList
        sessions={[denied, other]}
        onSessionClick={onSessionClick}
        onJumpToTerminal={onJumpToTerminal}
      />,
    )
    fireEvent.keyDown(window, { key: 'ArrowDown' })

    screen.getByRole('button', { name: '拒绝' }).focus()
    await user.keyboard('{ArrowDown}')
    expect(screen.getByRole('group', { name: /Unrelated session/ })).not.toHaveClass('hover-list__card--selected')
    await user.keyboard('{Enter}')
    act(() => useSessionStore.setState({ sessions: { s1: allowed } }))
    rerender(<HoverList sessions={[allowed]} onSessionClick={onSessionClick} onJumpToTerminal={onJumpToTerminal} />)
    screen.getByRole('button', { name: '允许一次' }).focus()
    await user.keyboard(' ')
    expect(tauriMocks.respondPermission).toHaveBeenNthCalledWith(1, 's1', false, undefined, undefined)
    expect(tauriMocks.respondPermission).toHaveBeenNthCalledWith(2, 's1', true, undefined, undefined)
    expect(tauriMocks.respondPermission).toHaveBeenCalledTimes(2)
    expect(onSessionClick).not.toHaveBeenCalled()
    expect(onJumpToTerminal).not.toHaveBeenCalled()
  })

  it.each([
    { button: '允许一次', allowed: true, always: undefined },
    { button: /始终允许/, allowed: true, always: true },
    { button: '自动批准', allowed: 'auto', always: undefined },
    { button: '拒绝', allowed: false, always: undefined },
  ])('routes inline permission action $button without opening the row', async ({ button, allowed, always }) => {
    const onSessionClick = vi.fn()
    const pending = session({
      agentType: 'claude-code',
      phase: 'waiting_approval',
      pendingPermission: { toolName: 'Bash', toolInput: 'pnpm test' },
    })
    useSessionStore.setState({ sessions: { s1: pending } })
    render(
      <HoverList sessions={[pending]} onSessionClick={onSessionClick} />,
    )

    const permissionCard = document.querySelector('.hover-list__inline-perm') as HTMLElement
    await act(async () => { fireEvent.click(within(permissionCard).getByRole('button', { name: button })) })

    if (allowed === 'auto') expect(tauriMocks.respondAutoApprove).toHaveBeenCalledExactlyOnceWith('s1', undefined)
    else expect(tauriMocks.respondPermission).toHaveBeenCalledExactlyOnceWith('s1', allowed, always, undefined)
    expect(onSessionClick).not.toHaveBeenCalled()
  })

  it('hides unsupported persistent permission actions for Codex hooks', () => {
    render(
      <HoverList
        sessions={[session({
          agentType: 'codex',
          phase: 'waiting_approval',
          pendingPermission: { toolName: 'Bash', toolInput: 'pnpm test' },
        })]}
        onSessionClick={vi.fn()}
      />,
    )

    const permissionCard = document.querySelector('.hover-list__inline-perm') as HTMLElement
    expect(within(permissionCard).getByRole('button', { name: '允许一次' })).toBeInTheDocument()
    expect(within(permissionCard).getByRole('button', { name: '拒绝' })).toBeInTheDocument()
    expect(within(permissionCard).queryByRole('button', { name: /始终允许/ })).not.toBeInTheDocument()
    expect(within(permissionCard).queryByRole('button', { name: '自动批准' })).not.toBeInTheDocument()
  })

  it('shows write permission content in the inline authorization card', () => {
    render(
      <HoverList
        sessions={[session({
          phase: 'waiting_approval',
          pendingPermission: {
            toolName: 'Write',
            toolInput: JSON.stringify({
              file_path: '/Users/demo/github/empty/package.json',
              content: '{\n  "name": "agentbro-auth",\n  "version": "1.0.0",\n  "private": true,\n  "type": "module"\n}',
            }),
          },
        })]}
        onSessionClick={vi.fn()}
      />,
    )

    expect(screen.getByText('.../github/empty/package.json')).toHaveClass('hover-list__inline-perm-path')
    expect(screen.getByText('new file')).toHaveClass('hover-list__inline-perm-new-badge')
    expect(screen.getByText(/"name": "agentbro-auth"/)).toHaveClass('hover-list__inline-perm-code')
    expect(screen.queryByText('/Users/demo/github/empty/package.json')).not.toBeInTheDocument()
  })

  it('shows permission overlay content inline when returning to the session list', () => {
    useSessionStore.setState({
      activeOverlay: {
        id: 'permission-s1-overlay',
        sessionId: 's1',
        type: 'permission',
        data: {
          toolName: 'Write',
          toolInput: JSON.stringify({
            file_path: '/Users/demo/github/empty/package.json',
            content: '{\n  "name": "overlay-auth",\n  "private": true\n}',
          }),
        },
        createdAt: Date.now(),
      },
    })

    render(
      <HoverList
        sessions={[session({ phase: 'processing', pendingPermission: undefined })]}
        onSessionClick={vi.fn()}
      />,
    )

    expect(screen.getByText('.../github/empty/package.json')).toHaveClass('hover-list__inline-perm-path')
    expect(screen.getByText(/"name": "overlay-auth"/)).toHaveClass('hover-list__inline-perm-code')
    expect(screen.getByRole('button', { name: '允许一次' })).toBeInTheDocument()
  })

  it('gives inline plan previews more readable content and subdued permission text', () => {
    const longPlan = `${'SwitchProviderEditor.tsx '.repeat(12)}final-visible-fragment`
    render(
      <HoverList
        sessions={[session({
          phase: 'waiting_approval',
          planTitle: 'Agent Switch UI 中文化 + 交互重设计',
          planContent: longPlan,
          planPermissions: ['Bash: run cargo check', 'Bash: run pnpm dev'],
        })]}
        onSessionClick={vi.fn()}
      />,
    )

    expect(document.querySelector('.hover-list__inline-plan-content')?.textContent).toContain('final-visible-fragment')
    expect(screen.getByText('请求的权限:')).toHaveClass('hover-list__inline-plan-perms-label')
    expect(screen.getAllByText('Bash')[0]).toHaveClass('hover-list__inline-plan-perm-tool')
    expect(screen.getByText(/run cargo check/)).toBeInTheDocument()
  })

  it('renders inline plan markdown and uses plan-specific action styles', () => {
    render(
      <HoverList
        sessions={[session({
          phase: 'waiting_approval',
          planTitle: 'Implementation plan',
          planContent: '### Steps\n1. **Render Markdown**\n\n```ts\nconst ok = true\n```',
        })]}
        onSessionClick={vi.fn()}
      />,
    )

    expect(screen.getByRole('heading', { level: 3, name: 'Steps' })).toBeInTheDocument()
    expect(screen.getByText('Render Markdown').tagName).toBe('STRONG')
    expect(screen.getByText('const ok = true')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Send Feedback' })).toBeDisabled()
    expect(screen.getByRole('button', { name: 'Manual Review' })).toHaveClass('hover-list__inline-plan-btn--feedback')
    expect(screen.getByRole('button', { name: 'Accept Edits' })).toHaveClass('hover-list__inline-plan-btn--accept')
    expect(screen.getByRole('button', { name: 'Auto' })).toHaveClass('hover-list__inline-plan-btn--auto')
  })

  it('keeps inline plan previews visible when the active plan overlay is folded into the list', () => {
    useSessionStore.setState({
      activeOverlay: {
        id: 'plan-s1-overlay',
        sessionId: 's1',
        type: 'plan',
        data: {
          planTitle: 'Implementation plan',
          planContent: '1. Keep the list visible',
          requestedPermissions: ['Bash: run tests'],
        },
        createdAt: Date.now(),
      },
    })

    render(
      <HoverList
        sessions={[session({
          phase: 'waiting_approval',
          planTitle: 'Implementation plan',
          planContent: '1. Keep the list visible',
          planPermissions: ['Bash: run tests'],
        })]}
        onSessionClick={vi.fn()}
      />,
    )

    expect(document.querySelector('.hover-list__inline-plan')?.textContent).toContain('Implementation plan')
    expect(document.querySelector('.hover-list__inline-plan')?.textContent).toContain('Keep the list visible')
    expect(screen.getByText('Bash')).toHaveClass('hover-list__inline-plan-perm-tool')
  })

  it('renders the generic authorization card from pendingPermission with a diff preview', () => {
    render(
      <HoverList
        sessions={[session({
          phase: 'waiting_approval',
          pendingPermission: {
            toolName: 'Edit',
            toolInput: JSON.stringify({ file_path: 'src/i18n/locales/zh.json' }),
            diff: {
              filePath: 'src/i18n/locales/zh.json',
              lines: [
                { type: 'remove', lineNumber: 7, content: '"noSessionsHint": "在终端中启动 Claude Code。"' },
                { type: 'add', lineNumber: 7, content: '"noSessionsHint": "在终端中启动 AI Agent。"' },
              ],
            },
          },
        })]}
        onSessionClick={vi.fn()}
      />,
    )

    expect(screen.getByText('Edit')).toBeInTheDocument()
    expect(screen.getByText('src/i18n/locales/zh.json')).toBeInTheDocument()
    expect(screen.getByText('+1')).toBeInTheDocument()
    expect(screen.getByText('-1')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: '允许一次' })).toBeInTheDocument()
  })

  it('renders terminal-routed approval notices with a jump action', () => {
    const onJumpToTerminal = vi.fn()
    const onSessionClick = vi.fn()
    render(
      <HoverList
        sessions={[session({
          phase: 'waiting_approval',
          description: 'Continue in Terminal to approve this command.',
          notice: {
            kind: 'terminal_approval',
            title: 'Continue in Terminal',
            detail: 'Approval is delegated to the active tab',
            actionLabel: 'Go to Terminal',
          },
        })]}
        onSessionClick={onSessionClick}
        onJumpToTerminal={onJumpToTerminal}
      />,
    )

    fireEvent.click(screen.getByRole('button', { name: 'Go to Terminal' }))

    expect(screen.getByText('Continue in Terminal')).toBeInTheDocument()
    expect(screen.getByText('Approval is delegated to the active tab')).toBeInTheDocument()
    expect(onJumpToTerminal).toHaveBeenCalledWith('s1')
    expect(onSessionClick).not.toHaveBeenCalled()
  })

  it('renders compact task rows with local expand interaction', () => {
    const onSessionClick = vi.fn()
    render(
      <HoverList
        sessions={[session({
          tasks: [
            { id: '1', name: 'Map SessionCardView', status: 'completed' },
            { id: '2', name: 'Check TerminalApprovalHintView', status: 'in_progress' },
            { id: '3', name: 'Preserve question overlay', status: 'pending' },
            { id: '4', name: 'Preserve plan overlay', status: 'pending' },
            { id: '5', name: 'Preserve subagent history', status: 'pending' },
            { id: '6', name: 'Ship QA checklist', status: 'pending' },
          ],
        })]}
        onSessionClick={onSessionClick}
      />,
    )

    expect(screen.getByText('(1 已完成, 1 进行中, 4 待处理)')).toBeInTheDocument()
    expect(screen.getByText('Map SessionCardView')).toHaveClass('hover-list__task-subject--done')
    expect(screen.queryByText('Ship QA checklist')).not.toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: '查看更多 (1 项)' }))

    expect(screen.getByText('Ship QA checklist')).toBeInTheDocument()
    expect(onSessionClick).not.toHaveBeenCalled()
  })

  it('renders setup and trust notices without replacing deep session rows', () => {
    render(
      <HoverList
        sessions={[
          session({
            id: 'restart',
            phase: 'idle',
            sessionTitle: 'Restart required',
            notice: {
              kind: 'restart',
              title: 'Restart your sessions',
              detail: 'Hooks just installed - restart running sessions to connect',
            },
          }),
          session({
            id: 'trust',
            phase: 'waiting_approval',
            sessionTitle: 'Codex trust',
            notice: {
              kind: 'trust',
              title: 'Codex updated - confirm authorization',
              detail: 'Confirm once to keep approvals working',
            },
          }),
        ]}
        onSessionClick={vi.fn()}
      />,
    )

    expect(screen.getByText('Restart your sessions')).toBeInTheDocument()
    expect(screen.getByText('Codex updated - confirm authorization')).toBeInTheDocument()
    expect(screen.getByText('Hooks just installed - restart running sessions to connect')).toBeInTheDocument()
  })

  it('does not render an authorization card for a normal edit tool row', () => {
    render(
      <HoverList
        sessions={[session({
          lastToolName: 'Edit',
          lastToolTarget: 'src/App.tsx +1 -1',
        })]}
        onSessionClick={vi.fn()}
      />,
    )

    expect(screen.getByText('notch.tool.editing')).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: '允许一次' })).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: '拒绝' })).not.toBeInTheDocument()
  })

  it('renders a compact diff preview for active edit tools without approval actions', () => {
    render(
      <HoverList
        sessions={[session({
          lastToolName: 'Edit',
          lastToolTarget: 'src/App.tsx +1 -1',
          activeTools: [{
            toolUseId: 'edit-1',
            toolName: 'Edit',
            status: 'running',
            startedAt: Date.now() - 1000,
            diff: {
              filePath: 'src/App.tsx',
              lines: [
                { type: 'remove', lineNumber: 10, content: 'const label = "old"' },
                { type: 'add', lineNumber: 10, content: 'const label = "new"' },
              ],
            },
          }],
        })]}
        onSessionClick={vi.fn()}
      />,
    )

    expect(screen.getByText('App.tsx')).toHaveClass('hover-list__tool-target-name')
    expect(screen.getByText('src/App.tsx')).toBeInTheDocument()
    expect(screen.getByText('const label = "old"')).toBeInTheDocument()
    expect(screen.getByText('const label = "new"')).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: '允许一次' })).not.toBeInTheDocument()
  })

  it('routes inline question options without opening the row', async () => {
    const onSessionClick = vi.fn()
    renderInlineQuestion({ question: 'Pick a target', options: ['Preview', 'Ship'] }, onSessionClick)

    fireEvent.mouseDown(screen.getByText('Ship').closest('button')!)

    expect(tauriMocks.respondQuestion).toHaveBeenCalledWith('s1', 'Ship')
    expect(onSessionClick).not.toHaveBeenCalled()
    await waitFor(() => expect(useSessionStore.getState().sessions.s1.pendingQuestion).toBeUndefined())
  })

  it('waits for an ordinary Enter before sending an inline custom answer', async () => {
    renderInlineQuestion({ toolUseId: 'inline-question-ime', question: 'Which target?', options: ['Preview'] })
    fireEvent.click(screen.getByRole('button', { name: /Other/ }))
    const field = screen.getByPlaceholderText('Type your response...')
    fireEvent.change(field, { target: { value: '使用测试环境' } })

    fireEvent.keyDown(field, { key: 'Escape', keyCode: 229 })
    fireEvent.keyDown(field, { key: 'Enter', isComposing: true })
    fireEvent.keyDown(field, { key: 'Enter', keyCode: 229 })
    expect(field).toBeInTheDocument()
    expect(field).toHaveValue('使用测试环境')
    expect(tauriMocks.respondQuestion).not.toHaveBeenCalled()

    fireEvent.keyDown(field, { key: 'Enter' })
    expect(tauriMocks.respondQuestion).toHaveBeenCalledExactlyOnceWith('s1', '使用测试环境', 'inline-question-ime')
    await waitFor(() => expect(useSessionStore.getState().sessions.s1.pendingQuestion).toBeUndefined())
  })

  it('renders inline question options as compact question cards with descriptions', () => {
    render(
      <HoverList
        sessions={[session({
          phase: 'waiting_input',
          pendingQuestion: {
            question: 'Pick a view',
            options: ['Overlay', 'Detail', 'Compact'],
            descriptions: ['Floating prompt', 'Expanded detail', 'Dense summary'],
          },
        })]}
        onSessionClick={vi.fn()}
      />,
    )

    const detailOption = screen.getByText('Detail').closest('button')
    expect(detailOption).toHaveClass('hover-list__inline-question-opt')
    expect(detailOption?.querySelector('.hover-list__inline-question-opt-index')?.textContent).toBe('2')
    expect(screen.getByText('Expanded detail')).toHaveClass('hover-list__inline-question-opt-desc')
  })

  it('routes inline multi-select question answers as joined text', async () => {
    renderInlineQuestion({
      question: 'Pick targets',
      options: ['Preview', 'Docs', 'Production'],
      multiSelect: true,
    })

    fireEvent.mouseDown(screen.getByText('Preview').closest('button')!)
    fireEvent.mouseDown(screen.getByText('Production').closest('button')!)
    fireEvent.mouseDown(screen.getByRole('button', { name: '确认 (2)' }))

    expect(tauriMocks.respondQuestion).toHaveBeenCalledWith('s1', 'Preview, Production')
    await waitFor(() => expect(useSessionStore.getState().sessions.s1.pendingQuestion).toBeUndefined())
  })

  it('routes inline multi-question answers as JSON', async () => {
    renderInlineQuestion({
      question: '[Deploy] Choose options',
      options: ['Preview', 'Ship'],
      questions: [
        {
          question: 'Which target?',
          options: [{ label: 'Preview' }, { label: 'Ship' }],
          multiSelect: true,
        },
        {
          question: 'Notify channel?',
          options: [{ label: 'Yes' }, { label: 'No' }],
        },
      ],
    })

    fireEvent.mouseDown(screen.getByText('Preview').closest('button')!)
    fireEvent.mouseDown(screen.getByText('Ship').closest('button')!)
    fireEvent.mouseDown(screen.getByText('No').closest('button')!)
    fireEvent.mouseDown(screen.getByRole('button', { name: '✓ 提交所有回答' }))

    expect(tauriMocks.respondQuestion).toHaveBeenCalledWith(
      's1',
      JSON.stringify({
        'Which target?': 'Preview, Ship',
        'Notify channel?': 'No',
      }),
    )
    await waitFor(() => expect(useSessionStore.getState().sessions.s1.pendingQuestion).toBeUndefined())
  })

  it('routes inline plan actions without opening the row', async () => {
    const onSessionClick = vi.fn()
    const pending = session({
      phase: 'waiting_approval',
      planRequestId: 'inline-plan',
      planTitle: 'Implementation plan',
      planContent: '1. Fix the island',
    })
    useSessionStore.setState({ sessions: { s1: pending }, sessionList: [pending], planReplies: new Map() })
    render(<HoverList sessions={[pending]} onSessionClick={onSessionClick} />)

    fireEvent.mouseDown(screen.getByRole('button', { name: 'Accept Edits' }))

    expect(tauriMocks.respondPlan).toHaveBeenCalledWith('s1', 'acceptEdits', undefined, 'inline-plan')
    expect(onSessionClick).not.toHaveBeenCalled()
    await waitFor(() => expect(useSessionStore.getState().sessions.s1.planRequestId).toBeUndefined())
  })

  it('accepts an inline plan by keyboard and ignores repeats after delivery', async () => {
    const onSessionClick = vi.fn()
    const user = userEvent.setup()
    const pending = session({ phase: 'waiting_approval', planRequestId: 'inline-keyboard', planTitle: 'Implementation plan' })
    useSessionStore.setState({ sessions: { s1: pending }, sessionList: [pending], planReplies: new Map() })
    render(<HoverList sessions={[pending]} onSessionClick={onSessionClick} />)

    const accept = screen.getByRole('button', { name: 'Accept Edits' })
    accept.focus()
    await user.keyboard('{Enter}')
    expect(tauriMocks.respondPlan).toHaveBeenCalledExactlyOnceWith('s1', 'acceptEdits', undefined, 'inline-keyboard')
    await waitFor(() => expect(useSessionStore.getState().sessions.s1.planRequestId).toBeUndefined())
    await user.click(accept)
    expect(tauriMocks.respondPlan).toHaveBeenCalledTimes(1)
    expect(onSessionClick).not.toHaveBeenCalled()
  })

  it('selects and submits an inline multi-select reply with the keyboard', async () => {
    const onSessionClick = vi.fn()
    const user = userEvent.setup()
    renderInlineQuestion({ question: 'Pick a target', options: ['Preview', 'Ship'], multiSelect: true }, onSessionClick)

    screen.getByRole('button', { name: /Preview$/ }).focus()
    await user.keyboard(' ')
    screen.getByRole('button', { name: '确认 (1)' }).focus()
    await user.keyboard('{Enter}')
    expect(tauriMocks.respondQuestion).toHaveBeenCalledExactlyOnceWith('s1', 'Preview')
    expect(onSessionClick).not.toHaveBeenCalled()
    await waitFor(() => expect(useSessionStore.getState().sessions.s1.pendingQuestion).toBeUndefined())
  })

  it('waits for an ordinary Enter before sending inline plan feedback', async () => {
    const pending = session({ phase: 'waiting_approval', planRequestId: 'inline-plan-ime', planTitle: 'Implementation plan' })
    useSessionStore.setState({ sessions: { s1: pending }, sessionList: [pending], planReplies: new Map() })
    render(<HoverList sessions={[pending]} onSessionClick={vi.fn()} />)

    const input = screen.getByPlaceholderText('Tell Claude what to change...')
    fireEvent.change(input, { target: { value: '请再检查一次' } })
    fireEvent.keyDown(input, { key: 'Enter', isComposing: true })
    fireEvent.keyDown(input, { key: 'Enter', keyCode: 229 })
    expect(tauriMocks.respondPlan).not.toHaveBeenCalled()

    fireEvent.keyDown(input, { key: 'Enter' })
    expect(tauriMocks.respondPlan).toHaveBeenCalledExactlyOnceWith('s1', 'feedback', '请再检查一次', 'inline-plan-ime')
    await waitFor(() => expect(useSessionStore.getState().sessions.s1.planRequestId).toBeUndefined())
  })

  it('sends inline plan feedback from the input row without opening the row', async () => {
    const onSessionClick = vi.fn()
    const pending = session({
      phase: 'waiting_approval',
      planRequestId: 'inline-feedback',
      planTitle: 'Implementation plan',
      planContent: '1. Fix the island',
    })
    useSessionStore.setState({ sessions: { s1: pending }, sessionList: [pending], planReplies: new Map() })
    render(<HoverList sessions={[pending]} onSessionClick={onSessionClick} />)

    const input = screen.getByPlaceholderText('Tell Claude what to change...')
    fireEvent.mouseDown(input)
    fireEvent.change(input, { target: { value: 'Please revise the scope' } })
    fireEvent.mouseDown(screen.getByRole('button', { name: 'Send Feedback' }))

    expect(tauriMocks.respondPlan).toHaveBeenCalledWith('s1', 'feedback', 'Please revise the scope', 'inline-feedback')
    expect(onSessionClick).not.toHaveBeenCalled()
    await waitFor(() => expect(useSessionStore.getState().sessions.s1.planRequestId).toBeUndefined())
  })

  it('only displays cache TTL when the setting is enabled', () => {
    const cacheSession = session({
      lastMainAgentAt: Date.now() - 60_000,
      cacheTtlMs: 300_000,
    })

    const { rerender } = render(<HoverList sessions={[cacheSession]} onSessionClick={vi.fn()} />)
    expect(screen.queryByText(/cache /)).not.toBeInTheDocument()

    useConfigStore.setState({ showCacheTTL: true })
    rerender(<HoverList sessions={[cacheSession]} onSessionClick={vi.fn()} />)
    expect(screen.getByText(/cache \d+m/)).toBeInTheDocument()
  })
})
