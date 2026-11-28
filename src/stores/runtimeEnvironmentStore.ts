import { create } from 'zustand'
import { persist } from 'zustand/middleware'
import { useRemoteServerStore } from './remoteServerStore'

export const LOCAL_RUNTIME_ENVIRONMENT_ID = 'local'

interface RuntimeEnvironmentState {
  selectedEnvironmentId: string
  selectionRevision: number
  recentProjects: Record<string, string[]>
}

interface RuntimeEnvironmentActions {
  selectEnvironment: (id: string) => void
  rememberProject: (environmentId: string, projectId: string) => void
  forgetProject: (environmentId: string, projectId: string) => void
  refreshEnvironments: () => Promise<void>
  connectEnvironment: (id: string) => Promise<void>
}

type RuntimeEnvironmentStore = RuntimeEnvironmentState & RuntimeEnvironmentActions

export const useRuntimeEnvironmentStore = create<RuntimeEnvironmentStore>()(
  persist(
    (set, get) => ({
      selectedEnvironmentId: LOCAL_RUNTIME_ENVIRONMENT_ID,
      selectionRevision: 0,
      recentProjects: {},

      selectEnvironment: (id) => {
        const nextId = id.trim() || LOCAL_RUNTIME_ENVIRONMENT_ID
        const { selectedEnvironmentId, selectionRevision } = get()
        if (nextId !== selectedEnvironmentId) {
          set({ selectedEnvironmentId: nextId, selectionRevision: selectionRevision + 1 })
        }
      },

      rememberProject: (environmentId, projectId) => {
        const { recentProjects } = get()
        const previous = recentProjects[environmentId] ?? []
        if (previous[0] === projectId) return
        set({ recentProjects: { ...recentProjects, [environmentId]: [projectId, ...previous.filter((id) => id !== projectId)] } })
      },

      forgetProject: (environmentId, projectId) => {
        const { recentProjects } = get()
        const previous = recentProjects[environmentId]
        if (!previous?.includes(projectId)) return
        set({ recentProjects: { ...recentProjects, [environmentId]: previous.filter((id) => id !== projectId) } })
      },

      refreshEnvironments: async () => {
        await useRemoteServerStore.getState().refreshServers()
        const { error, remoteHosts } = useRemoteServerStore.getState()
        if (error) return

        const selectedEnvironmentId = get().selectedEnvironmentId
        const selectedStillExists = selectedEnvironmentId === LOCAL_RUNTIME_ENVIRONMENT_ID
          || remoteHosts.some((host) => host.id === selectedEnvironmentId)
        if (!selectedStillExists) get().selectEnvironment(LOCAL_RUNTIME_ENVIRONMENT_ID)
      },

      connectEnvironment: async (id) => {
        if (!id || id === LOCAL_RUNTIME_ENVIRONMENT_ID) return
        await useRemoteServerStore.getState().connectServer(id)
      },
    }),
    {
      name: 'agentbro-runtime-environment',
      partialize: (state) => ({
        selectedEnvironmentId: state.selectedEnvironmentId,
        recentProjects: state.recentProjects,
      }),
    },
  ),
)
