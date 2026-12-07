import { afterEach, describe, expect, it, vi } from 'vitest'
import { invoke } from '@tauri-apps/api/core'
import type { SkillSourceUpdateCheck } from '../services/skillApiV2'

vi.mock('@tauri-apps/api/core', () => ({
  invoke: vi.fn(() => Promise.resolve(undefined)),
}))

const checked: SkillSourceUpdateCheck = {
  sourceUri: 'https://github.com/example/skills/tree/main/release-checklist',
  installedRef: 'a'.repeat(40),
  latestRef: 'b'.repeat(40),
  currentHash: 'check-hash',
  updateAvailable: true,
  fileChanges: [],
}

describe('skill source update routing', () => {
  afterEach(() => {
    vi.resetModules()
    vi.mocked(invoke).mockClear()
    delete (window as Window & { __TAURI_INTERNALS__?: unknown }).__TAURI_INTERNALS__
  })

  it('refuses source updates on an SSH runtime instead of forwarding them to the remote script', async () => {
    const { skillApiV2 } = await import('../services/skillApiV2')
    const { LOCAL_RUNTIME_ENVIRONMENT_ID, useRuntimeEnvironmentStore } = await import('../stores/runtimeEnvironmentStore')
    Object.defineProperty(window, '__TAURI_INTERNALS__', { configurable: true, value: {} })
    const selectEnvironment = useRuntimeEnvironmentStore.getState().selectEnvironment

    try {
      selectEnvironment('remote-host')

      await expect(skillApiV2.checkSkillSourceUpdate('release-checklist')).rejects.toThrow(/SSH host/i)
      await expect(skillApiV2.applySkillSourceUpdate('release-checklist', checked)).rejects.toThrow(/SSH host/i)
      expect(invoke).not.toHaveBeenCalled()
    } finally {
      selectEnvironment(LOCAL_RUNTIME_ENVIRONMENT_ID)
    }
  })

  it('keeps source updates on the local runtime', async () => {
    const { skillApiV2 } = await import('../services/skillApiV2')
    const { LOCAL_RUNTIME_ENVIRONMENT_ID, useRuntimeEnvironmentStore } = await import('../stores/runtimeEnvironmentStore')
    Object.defineProperty(window, '__TAURI_INTERNALS__', { configurable: true, value: {} })
    const selectEnvironment = useRuntimeEnvironmentStore.getState().selectEnvironment

    try {
      selectEnvironment('remote-host')
      await skillApiV2.checkSkillSourceUpdate('release-checklist', 'fixture-token', LOCAL_RUNTIME_ENVIRONMENT_ID)
      await skillApiV2.applySkillSourceUpdate('release-checklist', checked, 'fixture-token', LOCAL_RUNTIME_ENVIRONMENT_ID)

      expect(vi.mocked(invoke).mock.calls).toEqual([
        ['check_skill_source_update', { skillId: 'release-checklist', githubToken: 'fixture-token' }],
        ['apply_skill_source_update', { skillId: 'release-checklist', expected: checked, githubToken: 'fixture-token' }],
      ])
    } finally {
      selectEnvironment(LOCAL_RUNTIME_ENVIRONMENT_ID)
    }
  })
})
