import { act, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { CollapsedBar } from '../components/notch/CollapsedBar'
import { useConfigStore } from '../stores/configStore'
import type { SessionState } from '../types/agent'

const tauriMocks = vi.hoisted(() => ({
  openSettingsWindow: vi.fn(() => Promise.resolve()),
  setSoundEnabled: vi.fn(() => Promise.resolve()),
}))

vi.mock('../services/tauriApi', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../services/tauriApi')>()
  return {
    ...actual,
    openSettingsWindow: tauriMocks.openSettingsWindow,
    setSoundEnabled: tauriMocks.setSoundEnabled,
  }
})

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, options?: { defaultValue?: string; tool?: string }) => {
      if (key === 'notch.needsApprovalTool') return `Needs approval: ${options?.tool}`
      const translations: Record<string, string> = {
        'notch.needsApproval': 'Needs approval',
        'notch.waitingInput': 'Waiting for input',
        'notch.tool.writing': 'Writing',
      }
      return translations[key] ?? options?.defaultValue ?? key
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
    ...overrides,
  }
}

describe('collapsed bar settings button', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    tauriMocks.openSettingsWindow.mockResolvedValue(undefined)
  })

  it('collapses the island before opening native settings from the expanded header gear', async () => {
    const onCollapse = vi.fn()
    const { container } = render(
      <CollapsedBar sessions={[]} panelState="expanded" onCollapse={onCollapse} />,
    )

    const settingsButton = container.querySelector<HTMLButtonElement>(
      '.collapsed-bar__status-row button[title="notch.settings"]',
    )
    expect(settingsButton).toBeInTheDocument()

    fireEvent.click(settingsButton!)

    expect(onCollapse).toHaveBeenCalledOnce()
    await waitFor(() => expect(tauriMocks.openSettingsWindow).toHaveBeenCalledTimes(1))
  })

  it('reflects mute state and restores it if the native sound toggle fails', async () => {
    useConfigStore.setState({ soundEnabled: false })
    tauriMocks.setSoundEnabled.mockRejectedValueOnce('Read-only configuration')
    render(<CollapsedBar sessions={[]} panelState="expanded" onCollapse={vi.fn()} />)
    const toggle = screen.getByRole('button', { name: 'settings.enableSounds' })
    expect(toggle).toHaveAttribute('aria-pressed', 'false')

    fireEvent.click(toggle)
    await waitFor(() => expect(toggle).toHaveAttribute('aria-pressed', 'false'))
    expect(tauriMocks.setSoundEnabled).toHaveBeenCalledWith(true)
    fireEvent.click(toggle)
    await waitFor(() => expect(toggle).toHaveAttribute('aria-pressed', 'true'))
  })

  it('keeps the last tool briefly and cancels the linger timer on unmount', () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    try {
      const onCollapse = vi.fn()
      const current = session()
      const { rerender, unmount } = render(
        <CollapsedBar
          sessions={[{ ...current, lastToolName: 'Write', lastToolTarget: 'notes.md' }]}
          panelState="collapsed"
          onCollapse={onCollapse}
        />,
      )
      act(() => { vi.advanceTimersByTime(0) })
      rerender(<CollapsedBar sessions={[current]} panelState="collapsed" onCollapse={onCollapse} />)
      act(() => { vi.advanceTimersByTime(1_999) })
      expect(screen.getByText('notes.md')).toBeInTheDocument()

      unmount()
      expect(vi.getTimerCount()).toBe(0)
    } finally {
      vi.useRealTimers()
    }
  })

  it('shows which session is waiting for approval in the collapsed island', () => {
    render(
      <CollapsedBar
        sessions={[session({
          phase: 'waiting_approval',
          pendingPermission: {
            toolName: 'Write',
            toolInput: JSON.stringify({ file_path: '/Users/demo/project/src/auth.ts' }),
          },
        })]}
        panelState="collapsed"
        onCollapse={vi.fn()}
      />,
    )

    expect(screen.getByText('agentbro')).toHaveClass('collapsed-bar__waiting-project')
    expect(screen.getByText('Needs approval: Write')).toHaveClass('collapsed-bar__waiting-label')
    expect(screen.getByText('auth.ts')).toHaveClass('collapsed-bar__waiting-target')
  })

  it('shows which session is waiting for input in the collapsed island', () => {
    render(
      <CollapsedBar
        sessions={[session({
          phase: 'waiting_input',
          pendingQuestion: {
            question: 'Which implementation should I use?',
            options: ['A', 'B'],
          },
        })]}
        panelState="collapsed"
        onCollapse={vi.fn()}
      />,
    )

    expect(screen.getByText('agentbro')).toHaveClass('collapsed-bar__waiting-project')
    expect(screen.getByText('Waiting for input')).toHaveClass('collapsed-bar__waiting-label')
    expect(screen.getByText('Which implementation should I use?')).toHaveClass('collapsed-bar__waiting-target')
  })
})
