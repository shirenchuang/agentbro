import { create } from 'zustand'
import type {
  SkillManagerOverview,
  SkillManagerSettings,
  SkillSummary,
  SkillDetail,
  AgentSummary,
  AgentDetail,
  AgentSkillViewSnapshot,
  SkillPackSummary,
  SkillPackDetail,
  DiagnosisIssue,
  UnmanagedItemDto,
  DistributionPreview,
  ProjectSummary,
  ProjectDetail,
  MarketplaceBatchProgress,
} from '../services/skillApiV2'
import { skillApiV2 } from '../services/skillApiV2'
import type { AgentProgramInfo } from '../services/agentApi'
import { LOCAL_RUNTIME_ENVIRONMENT_ID, useRuntimeEnvironmentStore } from './runtimeEnvironmentStore'

export type SkillManagerTab = 'library' | 'install' | 'packs' | 'projects' | 'agents' | 'diagnostics' | 'settings'
export type SkillInstallTab = 'official' | 'agent' | 'local' | 'git'
export type SkillViewMode = 'cards' | 'list'

type ProjectAddResult = { path: string; error: string | null }
type ProjectScanRecord = {
  revision: number
  resultRevision: number
} & ({ status: 'running' | 'complete' } | { status: 'failed'; error: string })
export type MarketplaceInstallItemStatus = 'queued' | 'installing' | 'success' | 'failed' | 'cancelled'

export interface MarketplaceInstallItemState {
  id: string
  name: string
  status: MarketplaceInstallItemStatus
  message?: string
}

export interface MarketplaceInstallTaskResult {
  successCount: number
  failedCount: number
  cancelled: boolean
  packName?: string
  completionError?: string
  sourceError?: string
}

export interface MarketplaceInstallTask {
  jobId: string
  source: string
  startedAt: number
  phase: MarketplaceBatchProgress['phase']
  busy: boolean
  cancelRequested: boolean
  items: Record<string, MarketplaceInstallItemState>
  result: MarketplaceInstallTaskResult | null
  error: string | null
}

const OVERVIEW_CACHE_TTL_MS = 60_000

export interface SkillFilters {
  query: string
  source: string
  status: string
  type: string
}

interface AgentProgramOperation {
  agentId: string
  environmentId: string
  selectionRevision: number
  operation: 'install' | 'update' | 'uninstall' | 'hook'
}

interface ProjectPinUpdate {
  pending: boolean
  revision: number
  pinned: boolean
}

interface SkillV2State {
  runtimeEnvironmentId: string
  activeTab: SkillManagerTab
  activeInstallTab: SkillInstallTab
  viewMode: SkillViewMode
  overview: SkillManagerOverview | null
  settings: SkillManagerSettings | null
  skills: SkillSummary[]
  selectedSkillId: string | null
  selectedSkillDetail: SkillDetail | null
  selectedPackId: string | null
  selectedPackDetail: SkillPackDetail | null
  selectedAgentId: string | null
  agentSelectionRevision: number
  selectedAgentDetail: AgentDetail | null
  selectedProjectId: string | null
  selectedProjectDetail: ProjectDetail | null
  agents: AgentSummary[]
  agentProgramSnapshot: {
    environmentId: string
    selectionRevision: number
    programs: Record<string, AgentProgramInfo>
  } | null
  agentProgramOperation: AgentProgramOperation | null
  packs: SkillPackSummary[]
  projects: ProjectSummary[]
  projectPinUpdates: Record<string, ProjectPinUpdate>
  issues: DiagnosisIssue[]
  unmanaged: UnmanagedItemDto[]
  filters: SkillFilters
  loading: boolean
  error: string | null
  busyAction: string | null
  lastPreview: DistributionPreview | null
  initialized: boolean
  agentDetailLoading: boolean
  projectDetailLoading: boolean
  projectScans: Record<string, ProjectScanRecord>
  startupScanInFlight: boolean
  lastOverviewLoadedAt: number
  marketplaceInstallTask: MarketplaceInstallTask | null
  customAgentDialogRequest: number
}

interface SkillV2Actions {
  switchRuntimeEnvironment: (id: string) => Promise<void>
  init: () => Promise<void>
  refresh: () => Promise<void>
  loadOverview: (force?: boolean) => Promise<void>
  applyInventoryOverview: (overview: SkillManagerOverview, unmanaged: UnmanagedItemDto[]) => void
  setTab: (tab: SkillManagerTab) => void
  setInstallTab: (tab: SkillInstallTab) => void
  setViewMode: (mode: SkillViewMode) => void
  setFilter: <K extends keyof SkillFilters>(key: K, value: SkillFilters[K]) => void
  selectSkill: (id: string | null) => Promise<void>
  selectPack: (id: string | null) => Promise<void>
  selectAgent: (id: string | null) => Promise<void>
  loadAgentDetail: (agentId: string, force?: boolean) => Promise<void>
  beginAgentProgramOperation: (operation: AgentProgramOperation) => boolean
  finishAgentProgramOperation: (operation: AgentProgramOperation) => void
  applyAgentSkillViewSnapshot: (expectedRuntimeEnvironmentId: string, agentId: string, snapshot: AgentSkillViewSnapshot) => boolean
  removeAgentSkillItems: (expectedRuntimeEnvironmentId: string, agentId: string, managedTargetIds: string[], unmanagedIds: string[]) => boolean
  loadProjects: (force?: boolean) => Promise<void>
  refreshProject: (projectId: string | null) => Promise<void>
  addProjects: (rootPaths: string[]) => Promise<ProjectAddResult[]>
  updateProjectPath: (projectId: string, expectedRootPath: string, rootPath: string) => Promise<boolean>
  removeProject: (projectId: string, expectedRootPath: string) => Promise<boolean>
  setProjectPinned: (projectId: string, pinned: boolean) => Promise<void>
  selectProject: (id: string | null, force?: boolean) => Promise<void>
  scanProject: (projectId: string) => Promise<void>
  loadDiagnosisIssues: () => Promise<void>
  runDiagnosis: () => Promise<void>
  updateSettings: (patch: Partial<SkillManagerSettings>) => Promise<void>
  setBusy: (action: string | null) => void
  setError: (err: string | null) => void
  setLastPreview: (p: DistributionPreview | null) => void
  beginMarketplaceInstallTask: (jobId: string, source: string, items: Array<{ id: string; name: string }>) => void
  updateMarketplaceInstallProgress: (progress: MarketplaceBatchProgress) => void
  updateMarketplaceInstallItem: (itemId: string, patch: Partial<MarketplaceInstallItemState>) => void
  setMarketplaceInstallPhase: (phase: MarketplaceBatchProgress['phase']) => void
  finishMarketplaceInstallTask: (result: MarketplaceInstallTaskResult) => void
  cancelMarketplaceInstallTask: () => Promise<boolean>
  dismissMarketplaceInstallTask: () => void
  requestCustomAgentDialog: () => void
}

let marketplaceProgressListenerStarted = false
let latestRefreshRequest = 0
let inventoryRevision = 0
let publishedInventoryRevision = 0
let latestAgentDetailRequest = 0
let latestPackDetailRequest = 0
let latestProjectListRequest = 0
let latestProjectDetailRequest = 0
let projectSelectionRevision = 0
let projectPinRevision = 0
let projectScanResultRevision = 0
let skillRuntimeGeneration = 0
let pendingInitialization: { generation: number; task: Promise<void> } | null = null

function inventoryFields(overview: SkillManagerOverview, unmanaged: UnmanagedItemDto[]) {
  return {
    overview,
    skills: overview.skills,
    agents: overview.agents,
    packs: overview.packs,
    issues: overview.issues,
    unmanaged,
    settings: overview.settings,
    lastOverviewLoadedAt: Date.now(),
  }
}

function isProjectRuntime(id: string) {
  return useSkillStoreV2.getState().runtimeEnvironmentId === id
    && useRuntimeEnvironmentStore.getState().selectedEnvironmentId === id
}

function applyNewerProjectPin<T extends ProjectSummary>(project: T, since: number): T {
  const update = useSkillStoreV2.getState().projectPinUpdates[project.id]
  return update && update.revision > since ? { ...project, pinned: update.pinned } : project
}

export function captureProjectView(projectId: string | null) {
  const { runtimeEnvironmentId } = useSkillStoreV2.getState()
  const { selectionRevision } = useRuntimeEnvironmentStore.getState()
  const projectRevision = projectSelectionRevision
  const isRuntimeCurrent = () => isProjectRuntime(runtimeEnvironmentId)
    && useRuntimeEnvironmentStore.getState().selectionRevision === selectionRevision
  return {
    isRuntimeCurrent,
    isSelected: () => isRuntimeCurrent()
      && projectSelectionRevision === projectRevision
      && useSkillStoreV2.getState().selectedProjectId === projectId,
  }
}

function ensureMarketplaceProgressListener() {
  if (marketplaceProgressListenerStarted) return
  marketplaceProgressListenerStarted = true
  void skillApiV2.onMarketplaceBatchProgress((progress) => {
    useSkillStoreV2.getState().updateMarketplaceInstallProgress(progress)
  }).catch(() => {
    marketplaceProgressListenerStarted = false
  })
}

export const useSkillStoreV2 = create<SkillV2State & SkillV2Actions>((set, get) => ({
  runtimeEnvironmentId: LOCAL_RUNTIME_ENVIRONMENT_ID,
  activeTab: 'library',
  activeInstallTab: 'official',
  viewMode: 'cards',
  overview: null,
  settings: null,
  skills: [],
  selectedSkillId: null,
  selectedSkillDetail: null,
  selectedPackId: null,
  selectedPackDetail: null,
  selectedAgentId: null,
  agentSelectionRevision: 0,
  selectedAgentDetail: null,
  selectedProjectId: null,
  selectedProjectDetail: null,
  agents: [],
  agentProgramSnapshot: null,
  agentProgramOperation: null,
  packs: [],
  projects: [],
  projectPinUpdates: {},
  issues: [],
  unmanaged: [],
  filters: { query: '', source: '', status: '', type: '' },
  loading: false,
  error: null,
  busyAction: null,
  lastPreview: null,
  initialized: false,
  agentDetailLoading: false,
  projectDetailLoading: false,
  projectScans: {},
  startupScanInFlight: false,
  lastOverviewLoadedAt: 0,
  marketplaceInstallTask: null,
  customAgentDialogRequest: 0,

  switchRuntimeEnvironment: async (id) => {
    if (get().runtimeEnvironmentId === id) {
      await get().init()
      return
    }
    skillRuntimeGeneration += 1
    latestAgentDetailRequest += 1
    latestProjectListRequest += 1
    latestProjectDetailRequest += 1
    projectSelectionRevision += 1
    set({
      runtimeEnvironmentId: id,
      overview: null,
      settings: null,
      skills: [],
      selectedSkillId: null,
      selectedSkillDetail: null,
      selectedPackId: null,
      selectedPackDetail: null,
      selectedAgentId: null,
      selectedAgentDetail: null,
      selectedProjectId: null,
      selectedProjectDetail: null,
      agents: [],
      agentProgramSnapshot: null,
      packs: [],
      projects: [],
      projectPinUpdates: {},
      issues: [],
      unmanaged: [],
      error: null,
      busyAction: null,
      lastPreview: null,
      initialized: false,
      agentDetailLoading: false,
      projectDetailLoading: false,
      projectScans: {},
      startupScanInFlight: false,
      lastOverviewLoadedAt: 0,
    })
    await get().init()
  },

  init: async () => {
    const runtimeEnvironmentId = get().runtimeEnvironmentId
    const generation = skillRuntimeGeneration
    const isCurrent = () => generation === skillRuntimeGeneration
      && get().runtimeEnvironmentId === runtimeEnvironmentId
      && useRuntimeEnvironmentStore.getState().selectedEnvironmentId === runtimeEnvironmentId
    if (!isCurrent()) return
    // Page entry should be cheap: bootstrap only ensures DB/dirs are usable,
    // then reads cached SQLite state. Startup scanning runs in the background
    // so opening the library is not blocked by walking every Agent skill dir.
    if (get().initialized) {
      if (!get().overview) await get().loadOverview(true)
      return
    }
    if (pendingInitialization?.generation === generation) return pendingInitialization.task
    const task = Promise.resolve().then(async () => {
      if (!isCurrent()) return
      set({ loading: true, error: null })
      try {
        await skillApiV2.bootstrap()
        if (!isCurrent()) return
        await get().loadOverview(true)
        if (!isCurrent()) return
        await get().loadProjects(true)
        const settings = get().settings
        if (!isCurrent() || !settings) return
        set({ initialized: true })

        if (settings.startupScan && !get().startupScanInFlight) {
          set({ startupScanInFlight: true, busyAction: get().busyAction ?? 'startupScan' })
          void (async () => {
            try {
              await skillApiV2.init()
              if (isCurrent()) await get().loadOverview(true)
            } catch (e) {
              if (isCurrent()) set({ error: String(e) })
            } finally {
              if (isCurrent()) {
                set((s) => ({
                  startupScanInFlight: false,
                  busyAction: s.busyAction === 'startupScan' ? null : s.busyAction,
                }))
              }
            }
          })()
        }
      } catch (e) {
        if (isCurrent()) set({ error: String(e) })
      } finally {
        if (isCurrent()) set({ loading: false })
      }
    })
    const initialization = { generation, task }
    pendingInitialization = initialization
    try {
      await task
    } finally {
      if (pendingInitialization === initialization) pendingInitialization = null
    }
  },
  refresh: async () => {
    const runtimeEnvironmentId = get().runtimeEnvironmentId
    const selection = useRuntimeEnvironmentStore.getState()
    if (runtimeEnvironmentId !== selection.selectedEnvironmentId) return

    const request = ++latestRefreshRequest
    const isCurrent = () => {
      const current = useRuntimeEnvironmentStore.getState()
      return request === latestRefreshRequest
        && get().runtimeEnvironmentId === runtimeEnvironmentId
        && current.selectedEnvironmentId === runtimeEnvironmentId
        && current.selectionRevision === selection.selectionRevision
    }

    set({ loading: true, error: null })
    try {
      const overview = await skillApiV2.refreshOverview(runtimeEnvironmentId)
      if (!isCurrent()) return
      const unmanaged = await skillApiV2.listUnmanaged(runtimeEnvironmentId)
      if (!isCurrent()) return
      get().applyInventoryOverview(overview, unmanaged)
      await get().loadProjects(true)
      if (isCurrent()) set({ initialized: true })
    } catch (e) {
      if (isCurrent()) set({ error: String(e) })
    } finally {
      if (isCurrent()) set({ loading: false })
    }
  },
  loadOverview: async (force = false) => {
    const runtimeEnvironmentId = get().runtimeEnvironmentId
    const selection = useRuntimeEnvironmentStore.getState()
    if (runtimeEnvironmentId !== selection.selectedEnvironmentId) return
    if (!force && get().overview && Date.now() - get().lastOverviewLoadedAt < OVERVIEW_CACHE_TTL_MS) return

    const revision = ++inventoryRevision
    const isCurrent = () => {
      const current = useRuntimeEnvironmentStore.getState()
      return revision > publishedInventoryRevision
        && get().runtimeEnvironmentId === runtimeEnvironmentId
        && current.selectedEnvironmentId === runtimeEnvironmentId
        && current.selectionRevision === selection.selectionRevision
    }

    try {
      const overview = await skillApiV2.overview(runtimeEnvironmentId)
      if (!isCurrent()) return
      const unmanaged = await skillApiV2.listUnmanaged(runtimeEnvironmentId)
      if (!isCurrent()) return
      publishedInventoryRevision = revision
      set(inventoryFields(overview, unmanaged))
      void get().loadProjects()
    } catch (e) {
      if (isCurrent()) {
        publishedInventoryRevision = revision
        set({ error: String(e) })
      }
    }
  },
  applyInventoryOverview: (overview, unmanaged) => {
    publishedInventoryRevision = ++inventoryRevision
    set(inventoryFields(overview, unmanaged))
  },
  setTab: (tab) => set({ activeTab: tab }),
  requestCustomAgentDialog: () => set((state) => ({
    customAgentDialogRequest: state.customAgentDialogRequest + 1,
  })),
  setInstallTab: (tab) => set({ activeInstallTab: tab }),
  setViewMode: (mode) => set({ viewMode: mode }),
  setFilter: (key, value) =>
    set((s) => ({ filters: { ...s.filters, [key]: value } })),
  selectSkill: async (id) => {
    const runtimeEnvironmentId = get().runtimeEnvironmentId
    set({ selectedSkillId: id, selectedSkillDetail: null })
    if (!id) return
    try {
      const detail = await skillApiV2.getSkillDetail(id)
      if (get().runtimeEnvironmentId !== runtimeEnvironmentId) return
      set({ selectedSkillDetail: detail })
    } catch (e) {
      set({ error: String(e) })
    }
  },
  selectPack: async (id) => {
    const runtimeEnvironmentId = get().runtimeEnvironmentId
    const selection = useRuntimeEnvironmentStore.getState()
    if (runtimeEnvironmentId !== selection.selectedEnvironmentId) return

    const request = ++latestPackDetailRequest
    set({ selectedPackId: id, selectedPackDetail: null })
    if (!id) return

    const isCurrent = () => {
      const state = get()
      const current = useRuntimeEnvironmentStore.getState()
      return request === latestPackDetailRequest
        && state.selectedPackId === id
        && state.selectedPackDetail === null
        && state.runtimeEnvironmentId === runtimeEnvironmentId
        && current.selectedEnvironmentId === runtimeEnvironmentId
        && current.selectionRevision === selection.selectionRevision
    }

    try {
      const detail = await skillApiV2.getPackDetail(id, runtimeEnvironmentId)
      if (isCurrent()) set({ selectedPackDetail: detail })
    } catch (e) {
      if (isCurrent()) set({ error: String(e) })
    }
  },
  selectAgent: async (id) => {
    const { selectedAgentId, selectedAgentDetail, agentDetailLoading, agentSelectionRevision } = get()
    if (id && selectedAgentId === id && selectedAgentDetail && !agentDetailLoading) {
      return
    }
    latestAgentDetailRequest += 1
    set({
      selectedAgentId: id,
      agentSelectionRevision: selectedAgentId !== id ? agentSelectionRevision + 1 : agentSelectionRevision,
      selectedAgentDetail: null,
      agentDetailLoading: !!id,
    })
    if (id) await get().loadAgentDetail(id)
    else set({ selectedAgentDetail: null })
  },
  loadAgentDetail: async (agentId, force = false) => {
    const { runtimeEnvironmentId, selectedAgentId, selectedAgentDetail, agentDetailLoading } = get()
    if (selectedAgentId !== agentId || (!force && selectedAgentDetail?.id === agentId && !agentDetailLoading)) return

    const requestId = ++latestAgentDetailRequest
    const isCurrentRequest = () => {
      const current = get()
      return requestId === latestAgentDetailRequest
        && current.runtimeEnvironmentId === runtimeEnvironmentId
        && current.selectedAgentId === agentId
    }

    set({ agentDetailLoading: true })
    try {
      const detail = await skillApiV2.getAgentDetail(agentId)
      if (isCurrentRequest()) {
        set({ selectedAgentDetail: detail, agentDetailLoading: false })
      }
    } catch (e) {
      if (isCurrentRequest()) {
        set({ error: String(e), agentDetailLoading: false })
      }
    }
  },
  beginAgentProgramOperation: (operation) => {
    if (get().agentProgramOperation) return false
    set({ agentProgramOperation: operation })
    return true
  },
  finishAgentProgramOperation: (operation) => {
    if (get().agentProgramOperation === operation) set({ agentProgramOperation: null })
  },
  applyAgentSkillViewSnapshot: (expectedRuntimeEnvironmentId, agentId, snapshot) => {
    if (
      get().runtimeEnvironmentId !== expectedRuntimeEnvironmentId
      || get().selectedAgentId !== agentId
      || snapshot.agentDetail.id !== agentId
    ) {
      return false
    }
    latestAgentDetailRequest += 1
    publishedInventoryRevision = ++inventoryRevision
    set({
      ...inventoryFields(snapshot.overview, snapshot.unmanaged),
      selectedAgentDetail: snapshot.agentDetail,
      agentDetailLoading: false,
    })
    return true
  },
  removeAgentSkillItems: (expectedRuntimeEnvironmentId, agentId, managedTargetIds, unmanagedIds) => {
    const current = get()
    const detail = current.selectedAgentDetail
    if (
      current.runtimeEnvironmentId !== expectedRuntimeEnvironmentId
      || current.selectedAgentId !== agentId
      || detail?.id !== agentId
    ) {
      return false
    }

    const managedIds = new Set(managedTargetIds)
    const unmanagedIdSet = new Set(unmanagedIds)
    const managedTargets = [...detail.skills, ...detail.inheritedManagedSkills]
      .filter((target) => managedIds.has(target.id))
    const unmanagedItems = [...current.unmanaged, ...detail.inheritedUnmanagedSkills]
      .filter((item, index, items) => unmanagedIdSet.has(item.id) && items.findIndex((candidate) => candidate.id === item.id) === index)
    const removedTargetKeys = new Set(managedTargets.map((target) => `${target.skillId}\0${target.agentId}`))
    const managedCounts = new Map<string, number>()
    const unmanagedCounts = new Map<string, number>()
    managedTargets.forEach((target) => managedCounts.set(target.agentId, (managedCounts.get(target.agentId) || 0) + 1))
    unmanagedItems.forEach((item) => {
      if (item.agentId) unmanagedCounts.set(item.agentId, (unmanagedCounts.get(item.agentId) || 0) + 1)
    })

    const overview = current.overview
      ? {
          ...current.overview,
          metrics: {
            ...current.overview.metrics,
            targetCount: Math.max(0, current.overview.metrics.targetCount - managedTargets.length),
            unmanagedCount: Math.max(0, current.overview.metrics.unmanagedCount - unmanagedItems.length),
          },
          skills: current.overview.skills.map((skill) => ({
            ...skill,
            installedAgents: skill.installedAgents.filter((installed) => !removedTargetKeys.has(`${skill.id}\0${installed.agentId}`)),
          })),
          agents: current.overview.agents.map((agent) => ({
            ...agent,
            managedSkillCount: Math.max(0, agent.managedSkillCount - (managedCounts.get(agent.id) || 0)),
            unmanagedSkillCount: Math.max(0, agent.unmanagedSkillCount - (unmanagedCounts.get(agent.id) || 0)),
          })),
        }
      : null
    const skills = overview?.skills ?? current.skills.map((skill) => ({
      ...skill,
      installedAgents: skill.installedAgents.filter((installed) => !removedTargetKeys.has(`${skill.id}\0${installed.agentId}`)),
    }))
    const agents = overview?.agents ?? current.agents.map((agent) => ({
      ...agent,
      managedSkillCount: Math.max(0, agent.managedSkillCount - (managedCounts.get(agent.id) || 0)),
      unmanagedSkillCount: Math.max(0, agent.unmanagedSkillCount - (unmanagedCounts.get(agent.id) || 0)),
    }))

    latestAgentDetailRequest += 1
    publishedInventoryRevision = ++inventoryRevision
    set({
      agentDetailLoading: false,
      selectedAgentDetail: {
        ...detail,
        skills: detail.skills.filter((target) => !managedIds.has(target.id)),
        inheritedManagedSkills: detail.inheritedManagedSkills.filter((target) => !managedIds.has(target.id)),
        inheritedUnmanagedSkills: detail.inheritedUnmanagedSkills.filter((item) => !unmanagedIdSet.has(item.id)),
      },
      overview,
      skills,
      agents,
      unmanaged: current.unmanaged.filter((item) => !unmanagedIdSet.has(item.id)),
    })
    return true
  },
  loadProjects: async () => {
    const runtimeEnvironmentId = get().runtimeEnvironmentId
    if (!isProjectRuntime(runtimeEnvironmentId)) return
    const view = captureProjectView(null)
    const pathsAtRequest = new Map(get().projects.map(({ id, rootPath }) => [id, rootPath]))
    const pinRevision = projectPinRevision
    const scanRevision = projectScanResultRevision
    const requestId = ++latestProjectListRequest
    const isCurrent = () => requestId === latestProjectListRequest && view.isRuntimeCurrent()
    try {
      const loaded = await skillApiV2.listProjects()
      if (!isCurrent()) return
      const current = get()
      const currentProjects = new Map(current.projects.map((project) => [project.id, project]))
      const projects = loaded.map((project) => {
        const latest = currentProjects.get(project.id)
        const previousPath = pathsAtRequest.get(project.id)
        if (latest && previousPath !== undefined && previousPath !== latest.rootPath) return latest
        if (latest?.rootPath === project.rootPath && (current.projectScans[project.id]?.resultRevision ?? 0) > scanRevision) {
          return latest
        }
        return applyNewerProjectPin(project, pinRevision)
      })
      const { selectedProjectId } = current
      if (selectedProjectId && !projects.some((project) => project.id === selectedProjectId)) {
        latestProjectDetailRequest += 1
        projectSelectionRevision += 1
        set({ projects, selectedProjectId: null, selectedProjectDetail: null, projectDetailLoading: false })
      } else {
        set({ projects })
      }
    } catch (e) {
      if (isCurrent()) set({ error: String(e) })
    }
  },
  refreshProject: async (projectId) => {
    const view = captureProjectView(projectId)
    await get().loadProjects()
    if (projectId && view.isSelected()) {
      await get().selectProject(projectId, true)
    }
  },
  addProjects: async (rootPaths): Promise<ProjectAddResult[]> => {
    const view = captureProjectView(get().selectedProjectId)
    if (!view.isRuntimeCurrent()) return []
    const results: ProjectAddResult[] = []
    let firstAdded: string | null = null
    set({ error: null })
    for (const path of new Set(rootPaths)) {
      if (!view.isRuntimeCurrent()) return []
      try {
        const detail = await skillApiV2.addProject(path)
        firstAdded ??= detail.id
        results.push({ path, error: null })
      } catch (error) {
        results.push({ path, error: String(error) })
      }
    }
    if (view.isRuntimeCurrent() && firstAdded) {
      await get().loadProjects()
      if (view.isSelected() && get().projects.some((project) => project.id === firstAdded)) {
        await get().selectProject(firstAdded, true)
      }
    }
    return view.isRuntimeCurrent() ? results : []
  },
  updateProjectPath: async (projectId, expectedRootPath, rootPath): Promise<boolean> => {
    const view = captureProjectView(projectId)
    if (!view.isSelected()) return false
    const pinRevision = projectPinRevision
    const updated = await skillApiV2.updateProjectPath(projectId, expectedRootPath, rootPath)
    if (!view.isRuntimeCurrent()) return false
    const detail = applyNewerProjectPin(updated, pinRevision)
    const current = get()
    const matchesPath = (project: ProjectSummary) => project.id === projectId
      && (project.rootPath === expectedRootPath || project.rootPath === detail.rootPath)
    if (!current.projects.some(matchesPath)) return true
    const selected = current.selectedProjectId === projectId
      && (!current.selectedProjectDetail || matchesPath(current.selectedProjectDetail))
    if (selected) {
      latestProjectDetailRequest += 1
      projectSelectionRevision += 1
    }
    const projectScans = { ...current.projectScans }
    delete projectScans[projectId]
    set({
      projects: current.projects.map((project) => matchesPath(project) ? detail : project),
      projectScans,
      ...(selected ? { selectedProjectDetail: detail, projectDetailLoading: false, error: null } : {}),
    })
    return true
  },
  removeProject: async (projectId, expectedRootPath): Promise<boolean> => {
    const { runtimeEnvironmentId } = get()
    const view = captureProjectView(projectId)
    if (!view.isSelected()) return false
    await skillApiV2.removeProject(projectId, expectedRootPath, runtimeEnvironmentId)
    useRuntimeEnvironmentStore.getState().forgetProject(runtimeEnvironmentId, projectId)
    if (!view.isRuntimeCurrent()) return false

    const current = get()
    const selected = current.selectedProjectId === projectId
    const projectScans = { ...current.projectScans }
    const projectPinUpdates = { ...current.projectPinUpdates }
    delete projectScans[projectId]
    delete projectPinUpdates[projectId]
    if (selected) {
      latestProjectDetailRequest += 1
      projectSelectionRevision += 1
    }
    set({
      projects: current.projects.filter((project) => project.id !== projectId),
      projectScans,
      projectPinUpdates,
      ...(selected ? { selectedProjectId: null, selectedProjectDetail: null, projectDetailLoading: false, error: null } : {}),
    })
    void get().loadProjects()
    return selected
  },
  setProjectPinned: async (projectId, pinned) => {
    const view = captureProjectView(projectId)
    const current = get().projects.find((project) => project.id === projectId)
    const previous = get().projectPinUpdates[projectId]
    if (!view.isSelected() || !current || current.pinned === pinned || previous?.pending) return

    const pending = { revision: previous?.revision ?? 0, pinned: current.pinned, pending: true }
    set((state) => ({ projectPinUpdates: { ...state.projectPinUpdates, [projectId]: pending }, error: null }))
    const isCurrent = () => view.isRuntimeCurrent() && get().projectPinUpdates[projectId] === pending
    try {
      await skillApiV2.setProjectPinned(projectId, pinned)
      if (!isCurrent()) return
      const applyPin = <T extends ProjectSummary,>(project: T) => project.id === projectId ? { ...project, pinned } : project
      set((state) => ({
        projectPinUpdates: { ...state.projectPinUpdates, [projectId]: { revision: ++projectPinRevision, pinned, pending: false } },
        projects: state.projects.map(applyPin),
        selectedProjectDetail: state.selectedProjectDetail ? applyPin(state.selectedProjectDetail) : null,
      }))
    } catch (error) {
      if (isCurrent()) set((state) => ({
        projectPinUpdates: { ...state.projectPinUpdates, [projectId]: { ...pending, pending: false } },
        ...(view.isSelected() ? { error: String(error) } : {}),
      }))
    }
  },
  selectProject: async (id, force = false) => {
    const runtimeEnvironmentId = get().runtimeEnvironmentId
    if (!isProjectRuntime(runtimeEnvironmentId)) return
    const current = get()
    const sameProject = current.selectedProjectId === id
    if (!force && sameProject && (current.selectedProjectDetail || current.projectDetailLoading)) return
    if (!sameProject) projectSelectionRevision += 1
    const requestId = ++latestProjectDetailRequest
    const view = captureProjectView(id)
    const pinRevision = projectPinRevision
    const isCurrent = () => requestId === latestProjectDetailRequest
      && view.isSelected()
    set({
      selectedProjectId: id,
      selectedProjectDetail: sameProject ? current.selectedProjectDetail : null,
      projectDetailLoading: id !== null,
      error: sameProject ? current.error : null,
    })
    if (!id) return
    try {
      const detail = await skillApiV2.getProjectDetail(id)
      if (isCurrent()) {
        set({ selectedProjectDetail: applyNewerProjectPin(detail, pinRevision) })
        if (!sameProject || !current.selectedProjectDetail) {
          useRuntimeEnvironmentStore.getState().rememberProject(runtimeEnvironmentId, id)
        }
      }
    } catch (e) {
      if (isCurrent()) set({ error: String(e) })
    } finally {
      if (isCurrent()) set({ projectDetailLoading: false })
    }
  },
  scanProject: async (projectId) => {
    const view = captureProjectView(projectId)
    if (!view.isRuntimeCurrent()) return
    const { selectionRevision: revision } = useRuntimeEnvironmentStore.getState()
    const active = get().projectScans[projectId]
    if (active?.revision === revision && active.status === 'running') return
    const pinRevision = projectPinRevision
    const record = (scan: ProjectScanRecord) => set((state) => ({ projectScans: { ...state.projectScans, [projectId]: scan } }))
    const running: ProjectScanRecord = { status: 'running', revision, resultRevision: active?.resultRevision ?? 0 }
    record(running)
    const isCurrent = () => view.isRuntimeCurrent() && get().projectScans[projectId] === running
    try {
      const result = await skillApiV2.scanProject(projectId)
      if (!isCurrent()) return
      const current = get()
      const projectScans = { ...current.projectScans }
      if (!current.projects.some(({ id, rootPath }) => id === projectId && rootPath === result.rootPath)) {
        delete projectScans[projectId]
        set({ projectScans })
        return
      }
      const detail = applyNewerProjectPin(result, pinRevision)
      const failed = detail.health.find((issue) => issue.kind === 'project_missing')
      const resultRevision = ++projectScanResultRevision
      projectScans[projectId] = failed
        ? { status: 'failed', revision, resultRevision, error: failed.message }
        : { status: 'complete', revision, resultRevision }
      const selected = current.selectedProjectId === projectId
      if (selected) latestProjectDetailRequest += 1
      set({
        projectScans,
        projects: current.projects.map((project) => project.id === projectId ? detail : project),
        ...(selected ? { selectedProjectDetail: detail, projectDetailLoading: false } : {}),
      })
      if (selected && !current.selectedProjectDetail) {
        useRuntimeEnvironmentStore.getState().rememberProject(current.runtimeEnvironmentId, projectId)
      }
    } catch (e) {
      if (isCurrent()) record({ ...running, status: 'failed', error: String(e) })
    }
  },
  loadDiagnosisIssues: async () => {
    const runtimeEnvironmentId = get().runtimeEnvironmentId
    try {
      const issues = await skillApiV2.listDiagnosisIssues()
      if (get().runtimeEnvironmentId !== runtimeEnvironmentId) return
      set({ issues })
    } catch (e) {
      set({ error: String(e) })
    }
  },
  runDiagnosis: async () => {
    const runtimeEnvironmentId = get().runtimeEnvironmentId
    set({ busyAction: 'diagnosis' })
    try {
      const issues = await skillApiV2.runDiagnosis()
      const unmanaged = await skillApiV2.listUnmanaged()
      if (get().runtimeEnvironmentId !== runtimeEnvironmentId) return
      set({ issues, unmanaged, lastOverviewLoadedAt: 0 })
    } catch (e) {
      set({ error: String(e) })
    } finally {
      if (get().runtimeEnvironmentId === runtimeEnvironmentId) {
        set({ busyAction: null })
      }
    }
  },
  updateSettings: async (patch) => {
    const runtimeEnvironmentId = get().runtimeEnvironmentId
    try {
      const next = await skillApiV2.updateSettings(patch)
      if (get().runtimeEnvironmentId !== runtimeEnvironmentId) return
      set({ settings: next })
    } catch (e) {
      set({ error: String(e) })
    }
  },
  setBusy: (action) => set({ busyAction: action }),
  setError: (err) => set({ error: err }),
  setLastPreview: (p) => set({ lastPreview: p }),
  beginMarketplaceInstallTask: (jobId, source, items) => {
    ensureMarketplaceProgressListener()
    set({
      marketplaceInstallTask: {
        jobId,
        source,
        startedAt: Date.now(),
        phase: 'preparing',
        busy: true,
        cancelRequested: false,
        items: Object.fromEntries(items.map((item) => [item.id, {
          ...item,
          status: 'queued' as const,
        }])),
        result: null,
        error: null,
      },
    })
  },
  updateMarketplaceInstallProgress: (progress) => set((state) => {
    const task = state.marketplaceInstallTask
    if (!task || task.jobId !== progress.jobId) return state
    let items = task.items
    if (progress.itemId && ['installing', 'success', 'failed'].includes(progress.phase)) {
      const current = items[progress.itemId]
      if (current) {
        items = {
          ...items,
          [progress.itemId]: {
            ...current,
            status: progress.phase === 'installing'
              ? 'installing'
              : progress.phase === 'success'
                ? 'success'
                : 'failed',
            message: progress.message || current.message,
          },
        }
      }
    }
    return {
      marketplaceInstallTask: {
        ...task,
        phase: progress.phase,
        items,
        error: (progress.phase === 'failed' || progress.phase === 'source_failed') && !progress.itemId
          ? progress.message || task.error
          : task.error,
      },
    }
  }),
  updateMarketplaceInstallItem: (itemId, patch) => set((state) => {
    const task = state.marketplaceInstallTask
    const current = task?.items[itemId]
    if (!task || !current) return state
    return {
      marketplaceInstallTask: {
        ...task,
        items: {
          ...task.items,
          [itemId]: { ...current, ...patch, id: current.id, name: current.name },
        },
      },
    }
  }),
  setMarketplaceInstallPhase: (phase) => set((state) => state.marketplaceInstallTask ? {
    marketplaceInstallTask: { ...state.marketplaceInstallTask, phase },
  } : state),
  finishMarketplaceInstallTask: (result) => set((state) => state.marketplaceInstallTask ? {
    marketplaceInstallTask: {
      ...state.marketplaceInstallTask,
      phase: result.cancelled ? 'cancelled' : result.sourceError ? 'source_failed' : result.failedCount > 0 || result.completionError ? 'failed' : 'completed',
      busy: false,
      cancelRequested: false,
      result,
      error: result.sourceError || result.completionError || state.marketplaceInstallTask.error,
    },
  } : state),
  cancelMarketplaceInstallTask: async () => {
    const task = get().marketplaceInstallTask
    if (!task?.busy || task.phase === 'organizing') return false
    const previousPhase = task.phase
    set({ marketplaceInstallTask: { ...task, phase: 'cancelling', cancelRequested: true, error: null } })
    try {
      for (let attempt = 0; attempt < 5; attempt += 1) {
        if (await skillApiV2.cancelMarketplaceSkillBatch(task.jobId)) return true
        await new Promise((resolve) => setTimeout(resolve, 80))
      }
      set((state) => state.marketplaceInstallTask?.jobId === task.jobId ? {
        marketplaceInstallTask: {
          ...state.marketplaceInstallTask,
          phase: previousPhase,
          cancelRequested: false,
          error: 'cancel-not-accepted',
        },
      } : state)
      return false
    } catch (error) {
      set((state) => state.marketplaceInstallTask?.jobId === task.jobId ? {
        marketplaceInstallTask: {
          ...state.marketplaceInstallTask,
          phase: previousPhase,
          cancelRequested: false,
          error: String(error),
        },
      } : state)
      return false
    }
  },
  dismissMarketplaceInstallTask: () => set((state) => (
    state.marketplaceInstallTask?.busy ? state : { marketplaceInstallTask: null }
  )),
}))

export function filteredSkills(state: SkillV2State): SkillSummary[] {
  const { skills, filters } = state
  const q = filters.query.trim().toLowerCase()
  return skills.filter((s) => {
    if (q) {
      const haystack = [
        s.name,
        s.description,
        s.sourceType,
        s.status,
        skillStatusSearchLabel(s.status),
        s.installedAgents.map((a) => a.displayName).join(' '),
        s.installedAgents.map((a) => a.status).join(' '),
        s.installedAgents.map((a) => targetStatusSearchLabel(a.status)).join(' '),
        hasChangedCopyInstall(s) ? 'diff 副本分叉 副本变更 副本已修改 已修改' : '',
      ]
        .join(' ')
        .toLowerCase()
      if (!haystack.includes(q)) return false
    }
    if (filters.status && s.status !== filters.status) return false
    if (filters.source && s.sourceType !== filters.source) return false
    if (filters.type && s.skillType !== filters.type) return false
    return true
  })
}

function hasChangedCopyInstall(skill: SkillSummary): boolean {
  return skill.installedAgents.some((agent) => (
    agent.mode === 'copy'
    && ['copy_modified', 'copy_diverged', 'copy_outdated', 'copyDiverged'].includes(agent.status)
  ))
}

function skillStatusSearchLabel(status: string): string {
  const labels: Record<string, string> = {
    ok: '正常',
    conflict: '冲突',
    copyDiverged: '副本分叉',
    updateAvailable: '可更新',
    unmanaged: '未管理',
  }
  return labels[status] || status
}

function targetStatusSearchLabel(status: string): string {
  const labels: Record<string, string> = {
    ok: '正常',
    conflict: '冲突',
    copy_outdated: '可更新 副本可更新',
    copy_modified: '已修改 副本已修改 副本分叉',
    copy_diverged: '已分叉 副本分叉',
    copyDiverged: '副本分叉',
    broken_link: '坏链接',
    missing: '失效',
  }
  return labels[status] || status
}
