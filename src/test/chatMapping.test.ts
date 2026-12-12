import { describe, expect, it } from 'vitest'
import { mapParsedBlocksFlat, mapParsedMessages } from '../hooks/useTauri'
import type { ParsedMessage } from '../services/tauriApi'

describe('mapParsedMessages', () => {
  it('attaches image blocks to the user message text', () => {
    const parsed: ParsedMessage[] = [{
      id: 'm1',
      role: 'user',
      timestamp: '2026-05-13T07:00:00Z',
      blocks: [
        { type: 'text', text: 'What is in this image?' },
        { type: 'image', source: 'data:image/png;base64,abc123' },
      ],
    }]

    expect(mapParsedMessages(parsed)).toMatchObject([
      {
        role: 'user',
        content: 'What is in this image?',
        images: ['data:image/png;base64,abc123'],
      },
    ])
  })

  it('creates an image-only message when no text block is present', () => {
    const parsed: ParsedMessage[] = [{
      id: 'm2',
      role: 'user',
      timestamp: null,
      blocks: [
        { type: 'image', source: 'https://example.com/image.png' },
      ],
    }]

    expect(mapParsedMessages(parsed)).toMatchObject([
      {
        role: 'user',
        content: '',
        images: ['https://example.com/image.png'],
      },
    ])
  })

  it('groups consecutive assistant process blocks like the island chat history', () => {
    const parsed: ParsedMessage[] = [
      {
        id: 'a1',
        role: 'assistant',
        timestamp: '2026-05-13T07:00:00Z',
        blocks: [
          { type: 'thinking', thinking: 'Need to inspect files.' },
          { type: 'tool_use', id: 'tool-1', name: 'Read', input: { file_path: 'src/App.tsx' } },
        ],
      },
      {
        id: 'u-tool',
        role: 'user',
        timestamp: '2026-05-13T07:00:01Z',
        blocks: [
          { type: 'tool_result', toolUseId: 'tool-1', content: 'file contents', isError: false },
        ],
      },
      {
        id: 'a2',
        role: 'assistant',
        timestamp: '2026-05-13T07:00:02Z',
        blocks: [
          { type: 'text', text: 'Done.' },
        ],
      },
    ]

    expect(mapParsedMessages(parsed)).toMatchObject([
      {
        role: 'assistant',
        content: '',
        thinking: 'Need to inspect files.',
        thinkingCount: 1,
        trailingContent: 'Done.',
        toolCalls: [{
          toolUseId: 'tool-1',
          toolName: 'Read',
          result: 'file contents',
          status: 'success',
        }],
      },
    ])
  })

  it('associates native tool results by ID and keeps the existing preview limit', () => {
    const result: ParsedMessage = {
      id: 'output', role: 'user', timestamp: null,
      blocks: [
        { type: 'tool_result', tool_use_id: 'second', is_error: true, content: 'missing file' },
        { type: 'tool_result', tool_use_id: 'first', is_error: false, content: 'x'.repeat(1501) },
      ],
    }
    expect(mapParsedMessages([{
      id: 'tools', role: 'assistant', timestamp: null, blocks: [
        { type: 'tool_use', id: 'first', name: 'Read', input: {} },
        { type: 'tool_use', id: 'second', name: 'Read', input: {} },
      ],
    }, result])).toMatchObject([{ toolCalls: [
      { toolUseId: 'first', status: 'success', result: 'x'.repeat(1200) + '...' },
      { toolUseId: 'second', status: 'error', result: 'missing file' },
    ] }])
    expect(mapParsedBlocksFlat(result)).toMatchObject([{ role: 'error', message: 'missing file' }])
  })

  it('adds inline diffs for edit and write tool history', () => {
    const parsed: ParsedMessage[] = [{
      id: 'a-edit',
      role: 'assistant',
      timestamp: '2026-05-13T07:00:00Z',
      blocks: [
        {
          type: 'tool_use',
          id: 'tool-edit',
          name: 'Edit',
          input: {
            file_path: 'src/App.tsx',
            old_string: 'old line',
            new_string: 'new line',
          },
        },
      ],
    }]

    expect(mapParsedMessages(parsed)).toMatchObject([
      {
        role: 'assistant',
        toolCalls: [{
          toolName: 'Edit',
          diff: {
            filePath: 'src/App.tsx',
            lines: [
              { type: 'remove', content: 'old line' },
              { type: 'add', content: 'new line' },
            ],
          },
        }],
      },
    ])
  })
})
