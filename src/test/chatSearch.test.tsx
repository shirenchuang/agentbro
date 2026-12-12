import { act, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { ChatView } from '../components/notch/ChatView'
import { displayedRows, findMatches, transcriptRows } from '../components/notch/chatSearchRows'
import { useSessionStore } from '../stores/sessionStore'
import type { SessionState } from '../types/agent'
import { getChatSearchHistory, getSubagentChatHistory, type ParsedMessage } from '../services/tauriApi'
import { writeClipboardText } from '../utils/clipboard'
import i18n from '../i18n'

vi.mock('../utils/clipboard', () => ({ writeClipboardText: vi.fn(async () => {}) }))

vi.mock('../services/tauriApi', async (importOriginal) => ({
  ...await importOriginal<typeof import('../services/tauriApi')>(),
  setNotchFocusable: vi.fn(async () => {}),
  getChatHistoryTail: vi.fn(async () => ({ messages: [] })),
  getChatSearchHistory: vi.fn(),
  getSubagentChatHistory: vi.fn(),
}))

function message(text: string, id = text): ParsedMessage {
  return { id, timestamp: null, role: 'assistant', blocks: [{ type: 'text', text }] }
}

function activate(overrides: Partial<SessionState> = {}) {
  const current: SessionState = {
    id: 'checkout', project: 'store', agentType: 'codex', phase: 'idle', terminal: 'Terminal',
    startedAt: 1000, duration: 1000, subagents: [], activeTools: [],
    tokens: { input: 0, output: 0, cacheRead: 0, cacheCreate: 0 },
    chatHistory: [{ role: 'user', content: '本轮 Timeout', timestamp: 1100 }],
    chatHistoryMeta: { hasMore: true, totalCount: 615 },
    ...overrides,
  }
  useSessionStore.setState({
    activeSessionId: current.id, sessions: { [current.id]: current },
    sessionList: [current], panelState: 'expanded', activeOverlay: null,
  })
}

function openSearch() {
  fireEvent.click(screen.getByRole('button', { name: 'Find in conversation' }))
  return screen.getByRole('searchbox')
}

describe('find in conversation', () => {
  beforeEach(async () => {
    await i18n.changeLanguage('en')
    vi.clearAllMocks()
    activate()
  })

  it('finds literal code and non-Latin text, including folded tools and errors, without exposing hidden blocks', () => {
    const rows = displayedRows([
      { role: 'user', content: '🛒 [a.b]+? 🛒 [A.B]+?', timestamp: 1 },
      { role: 'assistant', content: '重试', trailingContent: '成功', thinking: 'private', timestamp: 2,
        toolCalls: [{ toolName: 'Read', toolInput: 'src/支付.ts', status: 'error', result: 'ENOENT' }] },
      { role: 'error', message: '重试失败', timestamp: 3 },
    ])
    expect(findMatches(rows, '[a.b]+?')).toHaveLength(2)
    expect(findMatches(rows, '🛒').at(1)).toEqual({ row: 0, start: 11, end: 13 })
    expect(findMatches(rows, '重试')).toHaveLength(2)
    for (const term of ['成功', 'read', '支付.ts', 'ENOENT']) expect(findMatches(rows, term)).toHaveLength(1)
    expect(findMatches(rows, 'private')).toHaveLength(0)
    expect(findMatches(rows, '')).toHaveLength(0)
    const transcript = transcriptRows([{ ...message(''), blocks: [
      { type: 'image', source: 'private' }, { type: 'thinking', thinking: 'private' },
      { type: 'tool_use', id: 'call', name: 'Bash', input: { command: 'pnpm build' } },
      { type: 'tool_result', toolUseId: 'call', content: 'x'.repeat(1600) + 'TS2339', isError: true },
    ] }])
    expect(findMatches(transcript, 'private')).toHaveLength(0)
    expect(findMatches(transcript, 'pnpm build')).toHaveLength(1)
    expect(findMatches(transcript, 'TS2339').at(0)).toEqual({ row: 1, start: 1600, end: 1606 })
  })

  it('reads once on demand beyond the retained tail and cycles through occurrences in context', async () => {
    const transcript = Array.from({ length: 615 }, (_, i) => message('text ' + i))
    transcript[2] = message('Timeout and TIMEOUT')
    transcript[610] = message('timeout')
    vi.mocked(getChatSearchHistory).mockResolvedValueOnce(transcript)
    const { container } = render(<ChatView onBack={vi.fn()} />)
    fireEvent.keyDown(window, { key: 'f', metaKey: true })
    const input = screen.getByRole('searchbox')
    expect(input).toHaveFocus()
    expect(getChatSearchHistory).not.toHaveBeenCalled()
    fireEvent.change(input, { target: { value: 'time' } })
    await screen.findByText('1 / 3')
    fireEvent.change(input, { target: { value: 'timeout' } })
    expect(getChatSearchHistory).toHaveBeenCalledExactlyOnceWith('checkout')
    expect(container.querySelector('mark')).toHaveTextContent('Timeout')
    expect(screen.getByText('text 1')).toBeVisible()
    expect(screen.getByText('text 3')).toBeVisible()
    expect(container.querySelectorAll('.chat-search__row')).toHaveLength(5)
    fireEvent.keyDown(input, { key: 'Enter', isComposing: true })
    fireEvent.keyDown(input, { key: 'Enter', keyCode: 229 })
    expect(screen.getByText('1 / 3')).toBeVisible()
    fireEvent.keyDown(input, { key: 'Enter' })
    expect(container.querySelector('mark')).toHaveTextContent('TIMEOUT')
    fireEvent.click(screen.getByRole('button', { name: 'Next match' }))
    expect(screen.getByText('text 609')).toBeVisible()
    fireEvent.click(screen.getByRole('button', { name: 'Show earlier messages' }))
    expect(screen.getByText('text 604')).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'Show later messages' }))
    expect(screen.getByText('text 614')).toBeInTheDocument()
    fireEvent.keyDown(input, { key: 'Enter' })
    expect(screen.getByText('1 / 3')).toBeVisible()
    fireEvent.keyDown(input, { key: 'Enter', shiftKey: true })
    expect(screen.getByText('3 / 3')).toBeVisible()
    fireEvent.click(screen.getByRole('button', { name: 'Previous match' }))
    expect(screen.getByText('2 / 3')).toBeVisible()
    fireEvent.change(input, { target: { value: 'missing' } })
    expect(screen.getByText('No matches. Try another term.')).toBeVisible()
    expect(screen.getByRole('button', { name: 'Previous match' })).toBeDisabled()
    fireEvent.keyDown(input, { key: 'Escape' })
    expect(screen.queryByRole('searchbox')).toBeNull()
    expect(screen.getByRole('button', { name: 'Find in conversation' })).toHaveFocus()
    expect(useSessionStore.getState().sessions.checkout.chatHistory).toHaveLength(1)
  })

  it('copies the complete matching passage without markup or neighboring rows and keeps keyboard navigation', async () => {
    const output = 'x'.repeat(1700) + '\nETIMEDOUT'
    vi.mocked(getChatSearchHistory).mockResolvedValueOnce([
      message('before'),
      { ...message(''), role: 'user', blocks: [{ type: 'tool_result', tool_use_id: 'test', is_error: true, content: output }] },
      message('fix ETIMEDOUT'), message('after'),
    ])
    render(<ChatView onBack={vi.fn()} />)
    const input = openSearch()
    fireEvent.change(input, { target: { value: 'etimedout' } })
    const copy = await screen.findByRole('button', { name: 'Copy matching passage' })
    expect(screen.getByText('Error')).toBeVisible()
    expect(writeClipboardText).not.toHaveBeenCalled()
    copy.focus()
    fireEvent.click(copy)
    expect(input).toHaveFocus()
    expect(writeClipboardText).toHaveBeenCalledExactlyOnceWith(output)
    expect(await screen.findByTitle('Copied')).toBe(copy)
    fireEvent.keyDown(input, { key: 'Enter' })
    expect(screen.queryByTitle('Copied')).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: 'Copy matching passage' }))
    await waitFor(() => expect(writeClipboardText).toHaveBeenLastCalledWith('fix ETIMEDOUT'))
    fireEvent.change(input, { target: { value: 'missing' } })
    expect(screen.queryByRole('button', { name: 'Copy matching passage' })).toBeNull()
  })

  it('shows loaded results and retries when history is unavailable', async () => {
    vi.mocked(getChatSearchHistory).mockRejectedValueOnce(new Error('read failed')).mockResolvedValueOnce([message('Timeout'), message('Timeout')])
    render(<ChatView onBack={vi.fn()} />)
    fireEvent.change(openSearch(), { target: { value: 'timeout' } })
    expect(await screen.findByText('1 / 1')).toBeVisible()
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }))
    expect(await screen.findByText('1 / 2')).toBeVisible()
    expect(screen.queryByRole('button', { name: 'Retry' })).toBeNull()
  })

  it('ignores late results when switching conversations', async () => {
    let finish!: (value: ParsedMessage[]) => void
    vi.mocked(getChatSearchHistory).mockReturnValueOnce(new Promise(resolve => { finish = resolve }))
    render(<ChatView onBack={vi.fn()} />)
    fireEvent.change(openSearch(), { target: { value: 'timeout' } })
    expect(screen.getByText('Reading conversation…')).toBeInTheDocument()
    await waitFor(() => expect(getChatSearchHistory).toHaveBeenCalledOnce())
    act(() => activate({ id: 'other', chatHistoryMeta: undefined }))
    expect(screen.queryByRole('searchbox')).toBeNull()
    fireEvent.change(openSearch(), { target: { value: 'timeout' } })
    await act(async () => finish([message('private timeout')]))
    expect(document.querySelector('.chat-search')).not.toHaveTextContent('private')
    expect(screen.getByText('1 / 1')).toBeVisible()
  })

  it('isolates a subagent search from the main conversation', async () => {
    activate({ subagents: [{ agentId: 'sub', agentType: 'task', description: 'Tests', startedAt: 1, status: 'completed', tools: [], agentTranscriptPath: '/mock/sub.jsonl' }] })
    vi.mocked(getSubagentChatHistory).mockResolvedValueOnce([message('subagent only')])
    render(<ChatView onBack={vi.fn()} initialSubagentId="sub" />)
    await waitFor(() => expect(screen.getByText('subagent only')).toBeVisible())
    const input = openSearch()
    fireEvent.change(input, { target: { value: 'timeout' } })
    expect(screen.getByText('0 / 0')).toBeVisible()
    fireEvent.change(input, { target: { value: 'subagent' } })
    expect(screen.getByText('1 / 1')).toBeVisible()
    expect(getChatSearchHistory).not.toHaveBeenCalled()
  })
})
