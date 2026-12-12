import { act, fireEvent, render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { MessageBubble } from '../components/notch/MessageBubble'
import { writeClipboardText } from '../utils/clipboard'
import i18n from '../i18n'

vi.mock('../utils/clipboard', () => ({ writeClipboardText: vi.fn(async () => {}) }))

describe('conversation copy actions', () => {
  beforeEach(async () => {
    await i18n.changeLanguage('en')
    vi.clearAllMocks()
  })

  it('copies one fenced block without surrounding Markdown and the final reply with its source intact', async () => {
    const user = userEvent.setup()
    const code = 'function check() {\n  return x < 3 && y > 0\n}\n'
    const answer = '**Fix** the `retry` call\n\n```ts\n' + code + '\n```\n\n~~~sh\npnpm test\n~~~'
    render(<MessageBubble message={{
      role: 'assistant', timestamp: 42, content: 'Earlier context', trailingContent: answer,
      thinking: 'Private\n```ts\nsecret\n```', toolCalls: [{ toolName: 'Read', status: 'error', result: 'unrelated' }],
    }} />)
    await user.click(document.querySelector('.msg__process-summary')!)
    const blocks = screen.getAllByRole('button', { name: 'Copy code' })
    expect(blocks).toHaveLength(2)
    expect(screen.getByText('ts')).toBeVisible()
    expect(writeClipboardText).not.toHaveBeenCalled()
    await user.click(blocks[0])
    expect(writeClipboardText).toHaveBeenCalledExactlyOnceWith(code)
    expect(blocks[0]).toHaveTextContent('Copied')
    await user.click(blocks[1])
    expect(writeClipboardText).toHaveBeenLastCalledWith('pnpm test')
    await user.click(screen.getByRole('button', { name: 'Copy reply as Markdown' }))
    expect(writeClipboardText).toHaveBeenLastCalledWith(answer)
  })

  it('keeps user text separate from attached images and supports keyboard activation', async () => {
    const user = userEvent.setup()
    const text = '  修复支付失败\n保留订单号  '
    const { rerender } = render(<MessageBubble message={{ role: 'user', timestamp: 1, content: text, images: ['data:image/png;base64,x'] }} />)
    const copy = screen.getByRole('button', { name: 'Copy message' })
    copy.focus()
    await user.keyboard('{Enter}')
    expect(writeClipboardText).toHaveBeenCalledExactlyOnceWith(text)
    rerender(<MessageBubble message={{ role: 'user', timestamp: 2, content: '', images: ['data:image/png;base64,x'] }} />)
    expect(screen.queryByRole('button')).toBeNull()
  })

  it('rejects duplicate clicks, ignores a late result after the reply changes, and lets the user retry', async () => {
    let finish!: () => void
    vi.mocked(writeClipboardText).mockReturnValueOnce(new Promise(resolve => { finish = resolve }))
      .mockRejectedValueOnce(new Error('unavailable'))
    const message = (content: string) => <MessageBubble message={{ role: 'assistant', content, timestamp: 1 }} />
    const { rerender } = render(message('first'))
    const copy = screen.getByRole('button', { name: 'Copy reply as Markdown' })
    fireEvent.click(copy)
    fireEvent.click(copy)
    expect(writeClipboardText).toHaveBeenCalledOnce()
    rerender(message('second'))
    fireEvent.click(copy)
    expect(await screen.findByTitle('Copy failed')).toBe(copy)
    await act(async () => finish())
    expect(copy).toHaveAttribute('title', 'Copy failed')
    fireEvent.click(copy)
    expect(await screen.findByTitle('Copied')).toBe(copy)
    expect(writeClipboardText).toHaveBeenLastCalledWith('second')
  })
})
