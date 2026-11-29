import { create } from 'zustand'
import type { SwitchAppType, SwitchProvider, SwitchPrompt, ProviderPreset, ImportPreview, ImportResult } from '../services/switchApi'
import { switchApi } from '../services/switchApi'

interface SwitchState {
  activeAppType: SwitchAppType
  providers: SwitchProvider[]
  prompts: SwitchPrompt[]
  presets: ProviderPreset[]
  loading: boolean
  promptsLoading: boolean
  error: string | null
  ccSwitchDetected: boolean | null
  importPreview: ImportPreview | null
  importResult: ImportResult | null
  importing: boolean
}

interface SwitchActions {
  setActiveAppType: (appType: SwitchAppType) => void
  loadProviders: (appType?: SwitchAppType) => Promise<void>
  createProvider: (provider: SwitchProvider) => Promise<boolean>
  updateProvider: (provider: SwitchProvider) => Promise<boolean>
  deleteProvider: (appType: SwitchAppType, id: string) => Promise<void>
  duplicateProvider: (appType: SwitchAppType, id: string) => Promise<void>
  setCurrent: (appType: SwitchAppType, id: string) => Promise<void>
  // Prompts
  loadPrompts: (appType?: SwitchAppType) => Promise<void>
  createPrompt: (prompt: SwitchPrompt) => Promise<boolean>
  updatePrompt: (prompt: SwitchPrompt) => Promise<boolean>
  deletePrompt: (appType: SwitchAppType, id: string) => Promise<void>
  togglePrompt: (appType: SwitchAppType, id: string) => Promise<void>
  applyPrompts: (appType: SwitchAppType) => Promise<void>
  // Presets
  loadPresets: () => Promise<void>
  // Import
  detectCcSwitch: () => Promise<void>
  previewImport: () => Promise<void>
  runImport: () => Promise<void>
  clearAllData: () => Promise<void>
  clearError: () => void
}

export const useSwitchStore = create<SwitchState & SwitchActions>((set, get) => {
  let tabRevision = 0
  let providerRequest = 0
  let promptRequest = 0

  const isCurrentTab = (appType: SwitchAppType, revision: number) =>
    appType === get().activeAppType && revision === tabRevision

  async function runTabAction(
    appType: SwitchAppType,
    action: () => Promise<unknown>,
    failure: string,
    refresh?: (appType: SwitchAppType) => Promise<void>,
  ): Promise<boolean> {
    const revision = tabRevision
    try {
      await action()
      // A successful write still affects this app if the user returned to its tab meanwhile.
      if (get().activeAppType === appType) void refresh?.(appType)
      return true
    } catch (e) {
      if (isCurrentTab(appType, revision)) set({ error: `${failure}: ${e}` })
      return false
    }
  }

  return {
    activeAppType: 'claude',
    providers: [],
    prompts: [],
    presets: [],
    loading: false,
    promptsLoading: false,
    error: null,
    ccSwitchDetected: null,
    importPreview: null,
    importResult: null,
    importing: false,

    async clearAllData() {
      try {
        await switchApi.clearAllData()
        set({ providers: [], prompts: [], error: null })
        get().loadProviders()
        get().loadPrompts()
      } catch (e) {
        set({ error: `清除失败: ${e}` })
      }
    },

    clearError() {
      set({ error: null })
    },

    setActiveAppType(appType) {
      if (appType === get().activeAppType) return
      tabRevision += 1
      set({ activeAppType: appType, providers: [], prompts: [], loading: false, promptsLoading: false, error: null })
    },

    // --- Providers ---

    async loadProviders(appType = get().activeAppType) {
      const revision = tabRevision
      if (!isCurrentTab(appType, revision)) return
      const request = ++providerRequest
      set({ loading: true, error: null })
      try {
        const providers = await switchApi.listProviders(appType)
        if (request === providerRequest && isCurrentTab(appType, revision)) set({ providers, loading: false })
      } catch (e) {
        if (request === providerRequest && isCurrentTab(appType, revision)) {
          set({ loading: false, error: `Failed to load providers: ${e}` })
        }
      }
    },

    createProvider(provider) {
      return runTabAction(provider.app_type, () => switchApi.createProvider(provider), 'Failed to create provider', get().loadProviders)
    },

    updateProvider(provider) {
      return runTabAction(provider.app_type, () => switchApi.updateProvider(provider), 'Failed to update provider', get().loadProviders)
    },

    async deleteProvider(appType, id) {
      await runTabAction(appType, () => switchApi.deleteProvider(appType, id), 'Failed to delete provider', get().loadProviders)
    },

    async duplicateProvider(appType, id) {
      await runTabAction(appType, () => switchApi.duplicateProvider(appType, id), 'Failed to duplicate provider', get().loadProviders)
    },

    async setCurrent(appType, id) {
      await runTabAction(appType, () => switchApi.setCurrent(appType, id), 'Failed to set current provider', get().loadProviders)
    },

    // --- Prompts ---

    async loadPrompts(appType = get().activeAppType) {
      const revision = tabRevision
      if (!isCurrentTab(appType, revision)) return
      const request = ++promptRequest
      set({ promptsLoading: true })
      try {
        const prompts = await switchApi.listPrompts(appType)
        if (request === promptRequest && isCurrentTab(appType, revision)) set({ prompts, promptsLoading: false })
      } catch (e) {
        if (request === promptRequest && isCurrentTab(appType, revision)) {
          set({ promptsLoading: false, error: `Failed to load prompts: ${e}` })
        }
      }
    },

    createPrompt(prompt) {
      return runTabAction(prompt.app_type, () => switchApi.createPrompt(prompt), 'Failed to create prompt', get().loadPrompts)
    },

    updatePrompt(prompt) {
      return runTabAction(prompt.app_type, () => switchApi.updatePrompt(prompt), 'Failed to update prompt', get().loadPrompts)
    },

    async deletePrompt(appType, id) {
      await runTabAction(appType, () => switchApi.deletePrompt(id, appType), 'Failed to delete prompt', get().loadPrompts)
    },

    async togglePrompt(appType, id) {
      await runTabAction(appType, () => switchApi.togglePrompt(id, appType), 'Failed to toggle prompt', get().loadPrompts)
    },

    async applyPrompts(appType) {
      await runTabAction(appType, () => switchApi.applyPrompts(appType), 'Failed to apply prompts')
    },

    // --- Presets ---

    async loadPresets() {
      const appType = get().activeAppType
      const revision = tabRevision
      try {
        const presets = await switchApi.listPresets()
        set({ presets })
      } catch (e) {
        if (isCurrentTab(appType, revision)) set({ error: `Failed to load presets: ${e}` })
      }
    },

    // --- Import ---

    async detectCcSwitch() {
      try {
        const detected = await switchApi.detectCcSwitch()
        set({ ccSwitchDetected: detected })
      } catch {
        set({ ccSwitchDetected: false })
      }
    },

    async previewImport() {
      try {
        const preview = await switchApi.importCcSwitchPreview()
        set({ importPreview: preview })
      } catch (e) {
        set({ error: `Failed to preview import: ${e}` })
      }
    },

    async runImport() {
      set({ importing: true, error: null })
      try {
        const result = await switchApi.importCcSwitch()
        set({ importResult: result, importing: false })
        get().loadProviders()
      } catch (e) {
        set({ importing: false, error: `Import failed: ${e}` })
      }
    },
  }
})
