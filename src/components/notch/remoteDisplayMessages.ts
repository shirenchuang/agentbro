import type { ChatMessage, SessionState, ToolStatus } from '../../types/agent'

export function remoteDisplayMessages(session: SessionState): ChatMessage[] {
  const pendingToolId = session.pendingPermission?.toolUseId
  const isPendingTool = (tool: { status: ToolStatus; toolUseId?: string }) =>
    pendingToolId !== undefined && tool.status === 'running' && tool.toolUseId === pendingToolId
  const messages = session.chatHistory
    .filter((message) => message.role !== 'tool_use' || !isPendingTool(message))
    .map((message) => {
      if (message.role !== 'assistant' || !message.toolCalls?.some(isPendingTool)) return message
      return { ...message, toolCalls: message.toolCalls.filter((tool) => !isPendingTool(tool)) }
    })

  if (!messages.some((message) => message.role === 'user')) {
    const text = session.lastUserMessage?.trim()
    if (text) {
      messages.push({
        role: 'user',
        content: text,
        timestamp: session.lastUserMessageAt || session.lastActivityAt || Date.now(),
      })
    }
  }

  if (!messages.some((message) => message.role === 'assistant')) {
    const text = (session.responseText || session.description || '').trim()
    if (text) {
      messages.push({
        role: 'assistant',
        content: text,
        timestamp: session.taskCompletedAt || session.lastActivityAt || Date.now(),
      })
    }
  }

  for (const tool of (session.activeTools || [])) {
    if (isPendingTool(tool)) continue
    if (!messages.some((m) => m.role === 'tool_use' && m.toolName === tool.toolName && m.toolUseId === tool.toolUseId)) {
      messages.push({
        role: 'tool_use',
        toolName: tool.toolName,
        toolInput: tool.toolInput,
        status: tool.status as ToolStatus,
        timestamp: tool.startedAt || tool.completedAt || Date.now(),
        toolUseId: tool.toolUseId,
      })
    }
  }

  return messages
}
