import { useConfigStore } from '../stores/configStore'
import { setProbeSessionFilter, setSoundEnabled, setSoundPack, setSoundQuietHours, setSoundVolume } from './tauriApi'

type Config = ReturnType<typeof useConfigStore.getState>
export type SoundPreferenceKey = 'soundEnabled' | 'volume' | 'soundPack' | 'probeSessionFilter' | 'quietHours'

const writers: { [K in SoundPreferenceKey]: (value: Config[K]) => Promise<void> } = {
  soundEnabled: setSoundEnabled,
  // The native command accepts both fractions and percentages. Sending 1 would mean full volume.
  volume: percent => setSoundVolume(percent / 100),
  soundPack: setSoundPack,
  probeSessionFilter: setProbeSessionFilter,
  quietHours: ({ enabled, start, end }) => setSoundQuietHours(enabled, start, end),
}

export async function saveSoundPreference<K extends SoundPreferenceKey>(
  key: K,
  value: Config[K],
  previous: Config[K] = useConfigStore.getState()[key],
): Promise<boolean> {
  useConfigStore.getState().updateConfig(key, value)
  try {
    await writers[key](value)
    return true
  } catch (error) {
    console.error('[sound] save failed', key, error)
    const current = useConfigStore.getState()
    if (Object.is(current[key], value)) current.updateConfig(key, previous)
    return false
  }
}
