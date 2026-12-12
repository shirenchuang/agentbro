import type { ParsedMessage } from '../../services/tauriApi'
import type { ChatMessage, ChatToolCall } from '../../types/agent'

export interface SearchRow {
  role: 'user' | 'assistant' | 'tool' | 'result' | 'error'
  text: string
  timestamp?: number
}

export function transcriptRows(messages: ParsedMessage[]): SearchRow[] {
  const rows: SearchRow[] = []
  for (const message of messages) {
    const timestamp = message.timestamp ? Date.parse(message.timestamp) : undefined
    for (const block of message.blocks) {
      if (block.type === 'text' && block.text) {
        rows.push({ role: message.role, text: block.text, timestamp })
      } else if (block.type === 'tool_use') {
        const args = Object.entries(block.input).map(([key, value]) => `${key}: ${value}`)
        rows.push({ role: 'tool', text: [block.name, ...args].join('\n'), timestamp })
      } else if (block.type === 'tool_result' && block.content) {
        const failed = block.isError || ('is_error' in block && block.is_error === true)
        rows.push({ role: failed ? 'error' : 'result', text: block.content, timestamp })
      }
    }
  }
  return rows
}

export function displayedRows(messages: ChatMessage[]): SearchRow[] {
  const rows: SearchRow[] = []
  function toolRows(tool: Partial<ChatToolCall>, timestamp: number) {
    rows.push({ role: 'tool', text: [tool.toolName, tool.toolInput].filter(Boolean).join('\n'), timestamp })
    if (tool.result) rows.push({ role: tool.status === 'error' ? 'error' : 'result', text: tool.result, timestamp })
  }
  for (const message of messages) {
    const { role, timestamp } = message
    if (role === 'user' || role === 'assistant') {
      if (message.content) rows.push({ role, text: message.content, timestamp })
      if (role === 'assistant') {
        message.toolCalls?.forEach(tool => toolRows(tool, timestamp))
        if (message.trailingContent) rows.push({ role, text: message.trailingContent, timestamp })
      }
    } else if (role === 'tool_use' || role === 'permission') {
      toolRows(message, timestamp)
    } else if (role === 'error') {
      rows.push({ role, text: message.message, timestamp })
    }
  }
  return rows
}

export function findMatches(rows: SearchRow[], query: string) {
  const starts: number[] = []
  const groups: { row: number; limit: number }[] = []
  if (query) {
    const literal = new RegExp(query.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'giu')
    rows.forEach(({ text }, row) => {
      const offset = starts.length
      while (literal.test(text)) starts.push(literal.lastIndex - query.length)
      if (starts.length > offset) groups.push({ row, limit: starts.length })
    })
  }

  return {
    length: starts.length,
    at(index: number) {
      if (index < 0 || index >= starts.length) return
      const group = groups.find(({ limit }) => index < limit)
      if (!group) return
      const start = starts[index]
      return { row: group.row, start, end: start + query.length }
    },
  }
}
