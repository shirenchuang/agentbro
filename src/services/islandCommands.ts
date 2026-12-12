import { useSessionStore } from '../stores/sessionStore'
import { jumpToTerminal, setNotchFocusable } from './tauriApi'

export function requestNotchFocus(focusable: boolean): Promise<void> {
  return setNotchFocusable(focusable).catch(error => {
    console.warn('[notch] setNotchFocusable failed', error)
  })
}

export function jumpFromIsland(sessionId: string) {
  useSessionStore.setState({ islandActionError: null })
  void jumpToTerminal(sessionId).catch(error => {
    console.warn('[notch] jumpToTerminal failed', error)
    useSessionStore.setState({ islandActionError: 'notch.jumpFailed' })
  })
}
