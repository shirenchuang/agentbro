export async function writeClipboardText(text: string): Promise<void> {
  try {
    if (navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(text)
      return
    }
  } catch {
    // Older WebViews can require the legacy copy command.
  }
  const previousFocus = document.activeElement
  const textarea = document.createElement('textarea')
  textarea.value = text
  textarea.style.position = 'fixed'
  textarea.style.opacity = '0'
  // Outside a modal dialog the temporary selection would be inert.
  const container = previousFocus?.closest('dialog[open]') ?? document.body
  container.appendChild(textarea)
  textarea.select()
  try {
    if (!document.execCommand('copy')) throw new Error('剪贴板不可用')
  } finally {
    textarea.remove()
    if (previousFocus instanceof HTMLElement && previousFocus.isConnected && document.activeElement === document.body) {
      previousFocus.focus({ preventScroll: true })
    }
  }
}
