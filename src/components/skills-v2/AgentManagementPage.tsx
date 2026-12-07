import { useCallback, useEffect, useId, useMemo, useRef, useState } from 'react'
import type { ButtonHTMLAttributes, CSSProperties, ReactNode } from 'react'
import { useTranslation } from 'react-i18next'
import { open } from '@tauri-apps/plugin-dialog'
import { homeDir } from '@tauri-apps/api/path'
import { useSkillStoreV2 } from '../../stores/skillStoreV2'
import { skillApiV2 } from '../../services/skillApiV2'
import { agentApi, isAgentPackageOperationBusy, usesSharedAntigravityHook, type AgentPackageOutput, type AgentProgramInfo, type CustomAgentConfig } from '../../services/agentApi'
import { configureAgentHookEvents, getAllHookStatus, installAgentHook, uninstallAgentHook, type HookEventStatus, type HookStatus } from '../../services/tauriApi'
import type { AgentConfigDocument, AgentDetail, AdoptPreview, ConflictBlocker, DistributionBlockerDecision, DistributionPreview, MoveDirectSkillToPackPreview, SkillPackSummary, SkillSummary, UnmanagedItemDto } from '../../services/skillApiV2'
import { useSessionStore } from '../../stores/sessionStore'
import { useCurrentAgentPrograms, useSelectedRuntimeEnvironment } from '../../hooks/useRuntimeEnvironment'
import {
  LOCAL_RUNTIME_ENVIRONMENT_ID,
  useRuntimeEnvironmentStore,
} from '../../stores/runtimeEnvironmentStore'
import { AgentIconBadge } from './AgentIconBadge'
import { AdoptDialog } from './AdoptDialog'
import { ModalDialog, PreviewDialog } from './PreviewDialog'
import { McpManagementTab } from './McpManagementTab'
import { PluginManagementTab } from './PluginManagementTab'
import { RemoteAgentHooksTab } from './RemoteAgentHooksTab'
import { RemoteSourcePicker } from './RemoteSourcePicker'
import { SkillDetailSlider, type SkillDetailFallback } from './SkillDetailSlider'
import { SkillPathButton, type SkillPathAction } from './SkillPathButton'
import { distributionBlockerReason, isAdoptOptionUnavailableError, skillErrorMessage, skillModeLabel, skillSourceTypeLabel, skillStatusLabel, targetClaimLabel, unmanagedReasonLabel } from './skillLabels'
import { buildAgentUsageScores, readStoredAgentOrder, sortAgentSummaries } from '../../utils/agentOrdering'
import { isAgentProgramInstalled } from '../../utils/agentPrograms'
import { isWindowsPlatform } from '../../utils/platform'

type DetailTab = 'overview' | 'skills' | 'mcp' | 'plugins' | 'hooks' | 'config'
type AgentSkillViewMode = 'cards' | 'list'
type AgentSkillSource = 'agent' | 'shared'
type AgentSkillStatus = 'managed' | 'unmanaged' | 'builtin'
type AgentSkillPackFilter = 'all' | 'pack' | 'standalone'
type AgentLibraryScope = 'uninstalled' | 'installed' | 'all'
type InstallBlockerDecision = 'overwrite' | 'skip'
type PackBlockerDecision = DistributionBlockerDecision['action']
type PackApplyProgress = {
  packName: string
  agentName: string
  state: 'running' | 'done'
  percent: number
  detail: string
}
type AgentRuntimeSelection = {
  environmentId: string
  selectionRevision: number
}
type AgentProgramRequests = {
  hooks?: number
  inventory?: number
}
type RunHookMutation = (agentId: string, mutate: () => Promise<void>) => Promise<void>
type AgentSkillDetailTarget = AgentRuntimeSelection & {
  skillId: string
  fallback: SkillDetailFallback | null
}
type PackApplyConflictDialogState = {
  packId: string
  packName: string
  agentId: string
  agentName: string
  mode: 'link' | 'copy'
  preview: DistributionPreview
  runtime: AgentRuntimeSelection
}
type BatchAdoptPackSelection =
  | { kind: 'none' }
  | { kind: 'existing'; packId: string }
  | { kind: 'new'; name: string }
type AgentSkillScope = {
  agentId: string
  environmentId: string
  runtimeSelectionRevision: number
  agentSelectionRevision: number
}
type AgentSkillReview<T> = AgentSkillScope & { items: T[] }
type BatchAdoptPackOption = {
  id: string
  name: string
  description: string
  memberCount: number
}
type MoveToPackOption = BatchAdoptPackOption & {
  applied: boolean
  isDefault: boolean
}
type AdoptDialogState = {
  preview: AdoptPreview
  scope: AgentSkillScope
}
type AgentActionTarget = AgentRuntimeSelection & {
  agent: AgentDetail
}
type AgentUninstallTarget = AgentActionTarget & {
  program: AgentProgramInfo
  preservesSharedSkills: boolean
  unmanagedItems: UnmanagedItemDto[]
}

const PAGE_SIZE = 28
const SHARED_SKILLS_AGENT_ID = 'agents'
const NOTICE_DISMISS_MS = 3200
const PACK_PROGRESS_DONE_DISMISS_MS = 2400
const SKILL_CLEANUP_DIRECTORY_CHANGED = 'SKILL_AGENT_CLEANUP_DIRECTORY_CHANGED'
let agentProgramRequestSequence = 0
let latestAgentHookRequest = 0
let latestAgentInventoryRequest = 0
let publishedAgentHookRequest = 0

function isRuntimeEnvironment(expectedId: string, expectedRevision?: number) {
  const current = useRuntimeEnvironmentStore.getState()
  return current.selectedEnvironmentId === expectedId
    && useSkillStoreV2.getState().runtimeEnvironmentId === expectedId
    && (expectedRevision === undefined || current.selectionRevision === expectedRevision)
}

function isAgentRuntimeSelection(runtime: AgentRuntimeSelection) {
  return isRuntimeEnvironment(runtime.environmentId, runtime.selectionRevision)
}

function isCurrentAgentSkillScope(scope: AgentSkillScope) {
  const { selectedAgentId, agentSelectionRevision } = useSkillStoreV2.getState()
  return isRuntimeEnvironment(scope.environmentId, scope.runtimeSelectionRevision)
    && selectedAgentId === scope.agentId
    && agentSelectionRevision === scope.agentSelectionRevision
}

function isUninstallProgramPresent(program: AgentProgramInfo, environmentId: string) {
  // SSH inventory can mark a CLI installed based on its remaining configuration or Skills.
  if (environmentId !== LOCAL_RUNTIME_ENVIRONMENT_ID && program.kind === 'cli') {
    return Boolean(program.binaryPath)
  }
  return isAgentProgramInstalled(program)
}

function isNpmProgram(program: AgentProgramInfo | undefined) {
  return program?.kind === 'cli' && program.packageManager === 'npm'
}

function canCheckForProgramUpdate(program: AgentProgramInfo | undefined, environmentId: string) {
  return Boolean(program?.updateCommand && (
    program.packageManager === 'native'
    || (environmentId !== LOCAL_RUNTIME_ENVIRONMENT_ID && isNpmProgram(program) && program.binaryPath && !program.latestVersion)
  ))
}

function matchesReviewedUninstallProgram(reviewed: AgentProgramInfo, current: AgentProgramInfo) {
  return isAgentProgramInstalled(reviewed) === isAgentProgramInstalled(current)
    && reviewed.kind === current.kind
    && reviewed.binaryPath === current.binaryPath
    && reviewed.appPath === current.appPath
    && reviewed.appUninstall?.identity === current.appUninstall?.identity
    && reviewed.aiderUninstall?.identity === current.aiderUninstall?.identity
    && reviewed.installedVersion === current.installedVersion
    && reviewed.packageManager === current.packageManager
    && reviewed.packageName === current.packageName
    && reviewed.uninstallCommand === current.uninstallCommand
    && reviewed.hooksInstalled === current.hooksInstalled
    && reviewed.configDir === current.configDir
    && reviewed.skillsDir === current.skillsDir
    && matchesReviewedSkillDirectories(reviewed, current)
}

function skillDirectories(program: AgentProgramInfo) {
  return program.skillDirectories ?? (program.skillsDir ? [{ path: program.skillsDir, resolvedPath: null }] : [])
}

function matchesReviewedSkillDirectories(reviewed: AgentProgramInfo, current: AgentProgramInfo) {
  const expected = skillDirectories(reviewed)
  const actual = skillDirectories(current)
  return expected.length === actual.length && expected.every(({ path, resolvedPath }, index) => (
    path === actual[index].path && resolvedPath === actual[index].resolvedPath
  ))
}

function hasSharedSkillsDirectory(program: AgentProgramInfo, programs: AgentProgramInfo[], environmentId: string) {
  const windows = environmentId === LOCAL_RUNTIME_ENVIRONMENT_ID && isWindowsPlatform()
  const normalize = (path: string) => {
    const normalized = windows ? path.replaceAll('\\', '/').toLowerCase() : path
    return normalized.replace(/\/+$/, '') || normalized
  }
  const directories = skillDirectories(program)
  return programs.some((other) => other.id !== program.id && skillDirectories(other).some((candidate) => (
    directories.some(({ path, resolvedPath }) => {
      if (resolvedPath && candidate.resolvedPath) return resolvedPath === candidate.resolvedPath
      return normalize(path) === normalize(candidate.path)
    })
  )))
}

export function AgentManagementPage() {
  const { t } = useTranslation()
  const state = useSkillStoreV2()
  const { setError, loadOverview, loadAgentDetail, beginAgentProgramOperation, finishAgentProgramOperation } = state
  const allSessions = useSessionStore((s) => s.sessionList)
  const activeSessionId = useSessionStore((s) => s.activeSessionId)
  const { selectedEnvironmentId: runtimeEnvironmentId, isLocal, remoteHost } = useSelectedRuntimeEnvironment()
  const runtimeSelectionRevision = useRuntimeEnvironmentStore((runtime) => runtime.selectionRevision)
  const runtimeSelection = { environmentId: runtimeEnvironmentId, selectionRevision: runtimeSelectionRevision }
  const sessionList = useMemo(() => (
    runtimeEnvironmentId === LOCAL_RUNTIME_ENVIRONMENT_ID
      ? allSessions.filter((session) => !session.remoteHostId)
      : allSessions.filter((session) => session.remoteHostId === runtimeEnvironmentId)
  ), [allSessions, runtimeEnvironmentId])
  const agentUsageScores = useMemo(() => buildAgentUsageScores(sessionList, activeSessionId), [sessionList, activeSessionId])
  const agents = useMemo(() => sortAgentSummaries(
    state.agents.filter((agent) => agent.id !== SHARED_SKILLS_AGENT_ID),
    { manualOrder: readStoredAgentOrder(), usageScores: agentUsageScores },
  ), [agentUsageScores, state.agents])
  const detail = state.selectedAgentDetail?.id === SHARED_SKILLS_AGENT_ID ? null : state.selectedAgentDetail
  const [tab, setTab] = useState<DetailTab>('overview')
  const [hookCleanupRevision, setHookCleanupRevision] = useState(0)
  const [adopt, setAdopt] = useState<AdoptDialogState | null>(null)
  const [skillDetailTarget, setSkillDetailTarget] = useState<AgentSkillDetailTarget | null>(null)
  const currentSkillDetail = skillDetailTarget && isAgentRuntimeSelection(skillDetailTarget) ? skillDetailTarget : null
  const [busy, setBusy] = useState(false)
  const [refreshingOverview, setRefreshingOverview] = useState(false)
  const [refreshingAll, setRefreshingAll] = useState(false)
  const [scanningAgentId, setScanningAgentId] = useState<string | null>(null)
  const [openingAgentId, setOpeningAgentId] = useState<string | null>(null)
  const [pendingAdoption, setPendingAdoption] = useState<(AgentSkillScope & { unmanagedId: string }) | null>(null)
  const programs = useCurrentAgentPrograms()
  const [settledProgramRuntime, setSettledProgramRuntime] = useState<AgentRuntimeSelection | null>(null)
  const programLoading = settledProgramRuntime?.environmentId !== runtimeEnvironmentId
    || settledProgramRuntime.selectionRevision !== runtimeSelectionRevision
  const [packageOutput, setPackageOutput] = useState<{ scope: AgentSkillScope; lines: string[] } | null>(null)
  const agentOutput = packageOutput && isCurrentAgentSkillScope(packageOutput.scope) ? packageOutput.lines : []
  const [notice, setNotice] = useState<string | null>(null)
  const [packApplyConflict, setPackApplyConflict] = useState<PackApplyConflictDialogState | null>(null)
  const [packApplyBusy, setPackApplyBusy] = useState(false)
  const [customDialogRuntime, setCustomDialogRuntime] = useState<AgentRuntimeSelection | null>(null)
  const [uninstallTarget, setUninstallTarget] = useState<AgentUninstallTarget | null>(null)
  const [deleteAgentTarget, setDeleteAgentTarget] = useState<AgentActionTarget | null>(null)
  const [deletingAgentId, setDeletingAgentId] = useState<string | null>(null)
  const programRequestRef = useRef<AgentProgramRequests | null>(null)
  const packApplyResolverRef = useRef<((applied: boolean) => void) | null>(null)
  const currentPackApplyConflict = packApplyConflict && isAgentRuntimeSelection(packApplyConflict.runtime)
    ? packApplyConflict
    : null
  const currentAdopt = adopt && isCurrentAgentSkillScope(adopt.scope) ? adopt : null
  const adoptingUnmanagedId = pendingAdoption && isCurrentAgentSkillScope(pendingAdoption) ? pendingAdoption.unmanagedId : null
  const operation = state.agentProgramOperation
  const visibleOperation = operation?.environmentId === runtimeEnvironmentId ? operation : null
  const actionBusy = busy || refreshingOverview || refreshingAll || scanningAgentId !== null || operation !== null || openingAgentId !== null || deletingAgentId !== null || adoptingUnmanagedId !== null
  const isCurrentRuntime = () => isAgentRuntimeSelection(runtimeSelection)

  const loadPrograms = useCallback(async (runtime: AgentRuntimeSelection, hooksOnly = false) => {
    if (!isAgentRuntimeSelection(runtime)) return
    const request = ++agentProgramRequestSequence
    const kind = hooksOnly ? 'hooks' : 'inventory'
    const requests = programRequestRef.current ??= {}
    requests[kind] = request
    if (hooksOnly) latestAgentHookRequest = request
    else latestAgentInventoryRequest = request
    const isActive = () => programRequestRef.current === requests && isAgentRuntimeSelection(runtime)
    const canPublish = () => isActive()
      && (hooksOnly
        ? request === latestAgentHookRequest && request > publishedAgentHookRequest
        : request === latestAgentInventoryRequest)
    setSettledProgramRuntime(null)
    try {
      const next = await (hooksOnly ? agentApi.list(runtime.environmentId) : agentApi.refresh(runtime.environmentId))
      if (!isAgentRuntimeSelection(runtime)) return
      const snapshot = useSkillStoreV2.getState().agentProgramSnapshot
      const previous = snapshot?.environmentId === runtime.environmentId
        && snapshot.selectionRevision === runtime.selectionRevision ? snapshot.programs : undefined
      const keepHooks = !hooksOnly && previous !== undefined && publishedAgentHookRequest > request
      const programs: Record<string, AgentProgramInfo> = hooksOnly ? { ...previous } : {}
      for (const agent of next) {
        const existing = previous?.[agent.id]
        if (hooksOnly && existing) {
          programs[agent.id] = { ...existing, hooksInstalled: agent.hooksInstalled }
        } else {
          programs[agent.id] = keepHooks && existing ? { ...agent, hooksInstalled: existing.hooksInstalled } : agent
        }
      }
      if (canPublish()) {
        if (!keepHooks) publishedAgentHookRequest = request
        useSkillStoreV2.setState({ agentProgramSnapshot: { ...runtime, programs } })
      }
      return programs
    } catch (e) {
      if (canPublish()) setError(skillErrorMessage(t, e))
    } finally {
      if (requests[kind] === request) {
        delete requests[kind]
        if (!requests.hooks && !requests.inventory && isActive()) setSettledProgramRuntime(runtime)
      }
    }
  }, [setError, t])

  const runHookMutation = useCallback<RunHookMutation>(async (agentId, mutate) => {
    const active = { agentId, environmentId: runtimeEnvironmentId, selectionRevision: runtimeSelectionRevision, operation: 'hook' } as const
    if (!isAgentRuntimeSelection(active) || useSkillStoreV2.getState().selectedAgentId !== agentId) return
    if (!beginAgentProgramOperation(active)) return
    try {
      await mutate()
      await loadPrograms(active, true)
    } finally {
      finishAgentProgramOperation(active)
    }
  }, [beginAgentProgramOperation, finishAgentProgramOperation, loadPrograms, runtimeEnvironmentId, runtimeSelectionRevision])

  useEffect(() => {
    if (state.initialized && !state.startupScanInFlight) void state.loadOverview()
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  useEffect(() => {
    const runtime = { environmentId: runtimeEnvironmentId, selectionRevision: runtimeSelectionRevision }
    if (!isLocal) {
      void loadPrograms(runtime)
      return () => { programRequestRef.current = null }
    }

    let closed = false
    let listening = false
    let unlisten: (() => void) | null = null
    const refreshCompletedPackage = async (agentId: string) => {
      await Promise.all([loadPrograms(runtime), loadOverview(true)])
      if (!closed && isAgentRuntimeSelection(runtime)) await loadAgentDetail(agentId, true)
    }
    void agentApi.onOutput((event) => {
      if (closed || !listening || !event.done || !isAgentRuntimeSelection(runtime)) return
      const { agentProgramOperation, error } = useSkillStoreV2.getState()
      if (
        agentProgramOperation?.environmentId === runtime.environmentId
        && agentProgramOperation.agentId === event.agentId
        && agentProgramOperation.operation === event.operation
      ) return
      if (error === t('skills.agentManagement.programOperationInProgress')) setError(null)
      void refreshCompletedPackage(event.agentId)
    }).catch(() => null).then((stop) => {
      if (closed) {
        stop?.()
        return
      }
      unlisten = stop
      listening = true
      void loadPrograms(runtime)
    })
    return () => {
      closed = true
      unlisten?.()
      programRequestRef.current = null
    }
  }, [isLocal, loadAgentDetail, loadOverview, loadPrograms, runtimeEnvironmentId, runtimeSelectionRevision, setError, t])

  useEffect(() => {
    if (state.customAgentDialogRequest <= 0) return
    setCustomDialogRuntime({ environmentId: runtimeEnvironmentId, selectionRevision: runtimeSelectionRevision })
    useSkillStoreV2.setState({ customAgentDialogRequest: 0 })
  }, [state.customAgentDialogRequest, runtimeEnvironmentId, runtimeSelectionRevision])

  useEffect(() => {
    const agentId = state.selectedAgentId
    if (!isLocal || !agentId) return
    const scope = { agentId, environmentId: runtimeEnvironmentId, runtimeSelectionRevision, agentSelectionRevision: state.agentSelectionRevision }
    let unlisten: (() => void) | null = null
    let closed = false
    let revision = 0
    const applyOutput = (output: AgentPackageOutput) => {
      if (closed || output.agentId !== agentId || output.revision <= revision || !isCurrentAgentSkillScope(scope)) return
      revision = output.revision
      setPackageOutput({ scope, lines: output.lines.map(formatAgentOutput) })
    }
    const subscribe = async () => {
      // Subscribe before reading so output emitted during window creation is recovered.
      const stop = await agentApi.onPackageOutput(applyOutput).catch(() => null)
      if (closed) {
        stop?.()
        return
      }
      unlisten = stop
      const output = await agentApi.packageOutput(agentId).catch(() => null)
      if (output) applyOutput(output)
    }
    void subscribe()
    return () => {
      closed = true
      unlisten?.()
    }
  }, [isLocal, runtimeEnvironmentId, runtimeSelectionRevision, state.agentSelectionRevision, state.selectedAgentId])

  useEffect(() => {
    if (agents.length === 0) {
      if (state.selectedAgentId === SHARED_SKILLS_AGENT_ID) state.selectAgent(null)
      return
    }
    if (state.selectedAgentId && agents.some((agent) => agent.id === state.selectedAgentId)) return
    if (programLoading) return
    const first = agents.find((agent) => {
      const program = programs[agent.id]
      return program ? isAgentProgramInstalled(program) : agent.installed
    }) || agents[0]
    if (first) state.selectAgent(first.id)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [agents, programLoading, programs, state.selectedAgentId])

  useEffect(() => {
    setTab('overview')
  }, [state.selectedAgentId])

  useEffect(() => {
    setNotice(null)
  }, [state.selectedAgentId, runtimeSelectionRevision])

  useEffect(() => () => {
    packApplyResolverRef.current?.(false)
    packApplyResolverRef.current = null
  }, [runtimeEnvironmentId, runtimeSelectionRevision])

  useEffect(() => {
    if (!notice) return
    const timer = window.setTimeout(() => setNotice(null), NOTICE_DISMISS_MS)
    return () => window.clearTimeout(timer)
  }, [notice])

  const openAdopt = async (ownerAgentId: string, unmanagedId: string) => {
    if (!detail) return
    const scope = {
      agentId: detail.id,
      environmentId: runtimeEnvironmentId,
      runtimeSelectionRevision,
      agentSelectionRevision: state.agentSelectionRevision,
      unmanagedId,
    }
    if (!isCurrentAgentSkillScope(scope)) return

    setPendingAdoption(scope)
    try {
      const preview = await skillApiV2.previewAdopt(ownerAgentId, unmanagedId)
      if (isCurrentAgentSkillScope(scope)) setAdopt({ preview, scope })
    } catch (error) {
      if (isCurrentAgentSkillScope(scope)) setError(String(error))
    } finally {
      setPendingAdoption((pending) => pending === scope ? null : pending)
    }
  }

  const finishPackAction = async (runtime: AgentRuntimeSelection, agentId: string, message: string) => {
    if (!isAgentRuntimeSelection(runtime)) return false
    await state.loadAgentDetail(agentId, true)
    if (!isAgentRuntimeSelection(runtime)) return false
    void state.loadOverview(true)
    state.setError(null)
    setNotice(message)
    return true
  }

  const revoke = async (packId: string, agentId: string) => {
    if (!isAgentRuntimeSelection(runtimeSelection)) return
    setBusy(true)
    setNotice(null)
    state.setError(null)
    try {
      const targetScope = detail?.id === agentId ? detail.targetScope : undefined
      await skillApiV2.removePackFromAgent(packId, agentId, runtimeSelection.environmentId, targetScope ? { targetScope } : undefined)
      await finishPackAction(runtimeSelection, agentId, '技能包已取消应用')
    } catch (e) {
      if (isAgentRuntimeSelection(runtimeSelection)) state.setError(String(e))
    } finally {
      setBusy(false)
    }
  }

  const resolvePackApplyConflict = (applied: boolean) => {
    packApplyResolverRef.current?.(applied)
    packApplyResolverRef.current = null
    setPackApplyConflict(null)
  }

  const openPackApplyConflict = (dialog: PackApplyConflictDialogState) =>
    new Promise<boolean>((resolve) => {
      packApplyResolverRef.current = resolve
      setPackApplyConflict(dialog)
    })

  const packApplyDialogInfo = (packId: string, agentId: string, preview: DistributionPreview, mode: 'link' | 'copy'): PackApplyConflictDialogState => {
    const detail = useSkillStoreV2.getState().selectedAgentDetail
    const pack = detail?.availablePacks.find((item) => item.id === packId) ?? detail?.appliedPacks.find((item) => item.packId === packId)
    return {
      packId,
      packName: pack && 'name' in pack ? pack.name : pack?.packName ?? packId,
      agentId,
      agentName: detail?.id === agentId ? detail.displayName : agentId,
      mode,
      preview,
      runtime: runtimeSelection,
    }
  }

  const applyPack = async (packId: string, agentId: string): Promise<boolean> => {
    if (!isAgentRuntimeSelection(runtimeSelection)) return false
    setBusy(true)
    setNotice(null)
    state.setError(null)
    try {
      const mode = state.settings?.defaultDistributeMode || 'link'
      const preview = await skillApiV2.executeApplyPack(packId, [agentId], mode, [], undefined, runtimeSelection.environmentId)
      if (!isAgentRuntimeSelection(runtimeSelection)) return false
      if (preview.blockers.length > 0) {
        return openPackApplyConflict(packApplyDialogInfo(packId, agentId, preview, mode))
      }
      return await finishPackAction(runtimeSelection, agentId, '技能包已应用')
    } catch (e) {
      if (isAgentRuntimeSelection(runtimeSelection)) state.setError(String(e))
      return false
    } finally {
      setBusy(false)
    }
  }

  const executePackApplyConflict = async (decisions: DistributionBlockerDecision[]) => {
    const conflict = currentPackApplyConflict
    if (!conflict || !isAgentRuntimeSelection(conflict.runtime)) return
    setPackApplyBusy(true)
    try {
      const result = await skillApiV2.executeApplyPack(
        conflict.packId,
        [conflict.agentId],
        conflict.mode,
        decisions,
        conflict.preview,
        conflict.runtime.environmentId,
      )
      if (!isAgentRuntimeSelection(conflict.runtime)) return
      if (result.blockers.length > 0) {
        setPackApplyConflict({ ...conflict, preview: result })
        return
      }
      if (await finishPackAction(conflict.runtime, conflict.agentId, '技能包已应用')) {
        resolvePackApplyConflict(true)
      }
    } catch (e) {
      if (isAgentRuntimeSelection(conflict.runtime)) throw e
    } finally {
      setPackApplyBusy(false)
    }
  }

  const scanAgent = async (agentId: string) => {
    const { selectedEnvironmentId: environmentId, selectionRevision: runtimeSelectionRevision } =
      useRuntimeEnvironmentStore.getState()
    const { agentSelectionRevision } = useSkillStoreV2.getState()
    const scope = { agentId, environmentId, runtimeSelectionRevision, agentSelectionRevision }
    const isCurrent = () => isCurrentAgentSkillScope(scope)
    if (!isCurrent()) return

    setScanningAgentId(agentId)
    setNotice(null)
    state.setError(null)
    try {
      const result = await skillApiV2.scanAgentInventory(agentId, environmentId)
      if (!isCurrent()) return
      const snapshot = await skillApiV2.refreshAgentSkillView(agentId, environmentId)
      if (!isCurrent()) return
      const applied = useSkillStoreV2.getState().applyAgentSkillViewSnapshot(environmentId, agentId, snapshot)
      if (!applied) return

      const readOnlyCount = result.readOnly ?? 0
      const sharedReadOnlyCount = result.sharedReadOnly ?? 0
      setNotice(t(
        result.includedShared
          ? readOnlyCount > 0 || sharedReadOnlyCount > 0
            ? 'skills.agentManagement.scanCompleteSharedReadOnly'
            : 'skills.agentManagement.scanCompleteShared'
          : readOnlyCount > 0
          ? 'skills.agentManagement.scanCompleteReadOnly'
          : 'skills.agentManagement.scanComplete',
        {
          managed: result.managed,
          unmanaged: result.unmanaged,
          readOnly: readOnlyCount,
          sharedManaged: result.sharedManaged ?? 0,
          sharedUnmanaged: result.sharedUnmanaged ?? 0,
          sharedReadOnly: sharedReadOnlyCount,
        },
      ))
    } catch (e) {
      if (isCurrent()) state.setError(skillErrorMessage(t, e))
    } finally {
      setScanningAgentId(null)
    }
  }

  const changeAgentProgram = async (agentId: string, operation: 'install' | 'update') => {
    if (!isCurrentRuntime()) return
    const previous = programs[agentId]
    const previousVersion = previous?.packageManager === 'native'
      ? previous.installedVersion
      : previous?.installedVersion ?? (detail?.id === agentId ? detail.version : null)
    const expectedBinaryPath = operation === 'update' && isNpmProgram(previous)
      ? previous?.binaryPath
      : null
    const active = { ...runtimeSelection, agentId, operation }
    if (!state.beginAgentProgramOperation(active)) return
    setNotice(null)
    state.setError(null)
    try {
      let commandError: string | null = null
      let noNewerVersion = false
      try {
        if (operation === 'update') {
          const outcome = expectedBinaryPath
            ? await agentApi.update(agentId, runtimeEnvironmentId, expectedBinaryPath)
            : await agentApi.update(agentId, runtimeEnvironmentId)
          noNewerVersion = outcome === 'noNewerVersion'
        } else {
          await agentApi.install(agentId, runtimeEnvironmentId)
        }
      } catch (error) {
        if (isAgentPackageOperationBusy(error)) {
          if (isCurrentRuntime()) state.setError(t('skills.agentManagement.programOperationInProgress'))
          return
        }
        commandError = String(error)
      }
      if (!isCurrentRuntime()) return
      const refreshed = await loadPrograms(runtimeSelection)
      if (!isCurrentRuntime()) return
      await state.loadOverview(true)
      if (!isCurrentRuntime()) return
      await state.loadAgentDetail(agentId, true)
      if (!isCurrentRuntime()) return

      if (commandError !== null) {
        state.setError(commandError)
        return
      }
      const detected = refreshed?.[agentId]
      const agent = detected?.displayName ?? previous?.displayName ?? agentId
      if (!detected) {
        state.setError(t('skills.agentManagement.programResultUnverified', { agent }))
        return
      }
      if (detected.status !== 'installed' && detected.status !== 'updateAvailable') {
        state.setError(t('skills.agentManagement.programStillUndetected', { agent }))
        return
      }
      if (operation === 'update') {
        const { installedVersion, latestVersion } = detected
        const checkedForUpdate = canCheckForProgramUpdate(detected, runtimeEnvironmentId)
        if (!installedVersion
          || (expectedBinaryPath && (detected.binaryPath !== expectedBinaryPath || !detected.updateCommand))
          || (!noNewerVersion && !checkedForUpdate && !previousVersion && installedVersion !== latestVersion)) {
          state.setError(t('skills.agentManagement.programResultUnverified', { agent }))
          return
        }
        if (noNewerVersion || (checkedForUpdate && (!previousVersion || installedVersion === previousVersion))) {
          setNotice(t('skills.agentManagement.nativeUpdateChecked', { agent, version: installedVersion }))
          return
        }
        if (installedVersion === previousVersion && installedVersion !== latestVersion) {
          state.setError(t('skills.agentManagement.programVersionUnchanged', { agent, version: installedVersion }))
          return
        }
      }
      setNotice(operation === 'install' ? 'Agent 安装完成' : 'Agent 更新完成')
    } catch (e) {
      if (isCurrentRuntime()) state.setError(String(e))
    } finally {
      state.finishAgentProgramOperation(active)
    }
  }

  const requestUninstall = (agent: AgentDetail) => {
    const { selectedEnvironmentId, selectionRevision } = useRuntimeEnvironmentStore.getState()
    const program = programs[agent.id]
    if (!program || !isRuntimeEnvironment(selectedEnvironmentId, selectionRevision)) return
    const preservesSharedSkills = hasSharedSkillsDirectory(program, Object.values(programs), selectedEnvironmentId)
    const unmanagedItems = preservesSharedSkills ? [] : removableUnmanagedSkills(useSkillStoreV2.getState().unmanaged, agent.id)
    setUninstallTarget({ agent, program, preservesSharedSkills, unmanagedItems, environmentId: selectedEnvironmentId, selectionRevision })
  }

  const uninstallAgent = async (target: AgentUninstallTarget) => {
    const { agent, program, preservesSharedSkills, unmanagedItems, environmentId, selectionRevision } = target
    const isCurrent = () => isAgentRuntimeSelection(target)
    if (!isCurrent()) {
      setUninstallTarget(null)
      return
    }

    const snapshot = useSkillStoreV2.getState().agentProgramSnapshot
    const currentPrograms = snapshot?.environmentId === environmentId && snapshot.selectionRevision === selectionRevision
      ? snapshot.programs
      : undefined
    const currentProgram = currentPrograms?.[agent.id]
    if (!currentPrograms || !currentProgram || !matchesReviewedUninstallProgram(program, currentProgram)
      || hasSharedSkillsDirectory(currentProgram, Object.values(currentPrograms), environmentId) !== preservesSharedSkills) {
      setUninstallTarget(null)
      state.setError(t('skills.agentManagement.uninstallReviewChanged', { agent: agent.displayName }))
      return
    }

    const active = { environmentId, selectionRevision, agentId: agent.id, operation: 'uninstall' } as const
    if (!state.beginAgentProgramOperation(active)) return
    setNotice(null)
    state.setError(null)
    const failures: string[] = []
    let removedSkills = 0
    try {
      const uninstallProgram = Boolean(program.uninstallCommand && isUninstallProgramPresent(program, environmentId))
      let cleanupBlocked: string | null = null
      let preserveSkills = preservesSharedSkills
      if (uninstallProgram) {
        const target = program.appUninstall ?? program.aiderUninstall
        try {
          if (isNpmProgram(program) && program.binaryPath) {
            await agentApi.uninstall(agent.id, environmentId, program.binaryPath)
          } else if (target) {
            await agentApi.uninstall(agent.id, environmentId, undefined, target)
          } else {
            await agentApi.uninstall(agent.id, environmentId)
          }
        } catch (error) {
          if (isAgentPackageOperationBusy(error)) {
            if (isCurrent()) {
              setUninstallTarget(null)
              state.setError(t('skills.agentManagement.programOperationInProgress'))
            }
            return
          }
          cleanupBlocked = t('skills.agentManagement.uninstallCommandFailed', { error: skillErrorMessage(t, error) })
        }
        if (cleanupBlocked === null) {
          const detectedPrograms = await agentApi.list(environmentId).catch(() => [])
          const detected = detectedPrograms.find((item) => item.id === agent.id)
          if (!detected) {
            cleanupBlocked = t('skills.agentManagement.uninstallUnverified', { agent: agent.displayName })
          } else if (isUninstallProgramPresent(detected, environmentId)) {
            cleanupBlocked = t('skills.agentManagement.programStillInstalled', { agent: agent.displayName })
          } else if (detected.configDir !== program.configDir || detected.skillsDir !== program.skillsDir
            || !matchesReviewedSkillDirectories(program, detected)) {
            cleanupBlocked = t('skills.agentManagement.uninstallProfileChanged', { agent: agent.displayName })
          } else {
            preserveSkills ||= hasSharedSkillsDirectory(detected, detectedPrograms, environmentId)
          }
        }
      }

      if (cleanupBlocked === null && !preserveSkills) {
        const cleanupReview = { agentId: agent.id, directories: skillDirectories(program) }
        const targetIds = agent.skills.map((skill) => skill.id)
        if (targetIds.length > 0) {
          try {
            const result = await skillApiV2.deleteSkillTargetDistributions(targetIds, environmentId, cleanupReview)
            removedSkills += result.deleted
            failures.push(...result.failures.map((failure) => `Skill：${failure.error}`))
          } catch (error) {
            if (String(error).includes(SKILL_CLEANUP_DIRECTORY_CHANGED)) {
              cleanupBlocked = t('skills.agentManagement.uninstallProfileChanged', { agent: agent.displayName })
            } else {
              failures.push(`已管理 Skills：${skillErrorMessage(t, error)}`)
            }
          }
        }

        for (const item of unmanagedItems) {
          if (cleanupBlocked !== null) break
          try {
            await skillApiV2.deleteUnmanagedAgentSkill(agent.id, item.id, environmentId, cleanupReview)
            removedSkills += 1
          } catch (error) {
            if (String(error).includes(SKILL_CLEANUP_DIRECTORY_CHANGED)) {
              cleanupBlocked = t('skills.agentManagement.uninstallProfileChanged', { agent: agent.displayName })
            } else {
              failures.push(`${item.inferredSkillId || item.path}：${skillErrorMessage(t, error)}`)
            }
          }
        }
      }

      if (cleanupBlocked === null) {
        if (program.hooksInstalled) {
          try {
            await agentApi.uninstallHook(agent.id, environmentId)
            if (isCurrent() && useSkillStoreV2.getState().selectedAgentId === agent.id) {
              setHookCleanupRevision((revision) => revision + 1)
            }
          } catch (error) {
            failures.push(`Hook：${skillErrorMessage(t, error)}`)
          }
        }

        try {
          const remainingUnmanaged = await skillApiV2.listUnmanaged(environmentId)
          if (isCurrent()) useSkillStoreV2.setState({ unmanaged: remainingUnmanaged })
        } catch (error) {
          failures.push(skillErrorMessage(t, error))
        }
      }
      if (!isCurrent()) return
      setUninstallTarget(null)
      const [refreshed] = await Promise.all([loadPrograms(target), state.loadOverview(true)])
      if (!isCurrent()) return
      if ((!uninstallProgram || cleanupBlocked !== null || failures.length > 0) && useSkillStoreV2.getState().selectedAgentId === agent.id) {
        await state.loadAgentDetail(agent.id, true)
      }
      if (!isCurrent()) return
      if (cleanupBlocked !== null && removedSkills === 0) {
        state.setError(t('skills.agentManagement.uninstallCleanupPreserved', { reason: cleanupBlocked }))
      } else if (failures.length > 0 || cleanupBlocked !== null) {
        const errors = [cleanupBlocked, ...failures].filter(Boolean).slice(0, 3).join(' ')
        state.setError(uninstallProgram
          ? `部分卸载失败，${errors}`
          : t('skills.agentManagement.cleanupPartial', { errors }))
      } else if (!uninstallProgram) {
        const cleanup = t('skills.agentManagement.cleanupComplete', { agent: agent.displayName })
        setNotice(removedSkills > 0 ? `${cleanup} ${t('skills.agentManagement.cleanupSkillCount', { count: removedSkills })}` : cleanup)
      } else {
        const current = useSkillStoreV2.getState()
        const nextAgents = current.agents.map((item) => item.id === agent.id
          ? {
              ...item,
              enabled: false,
              installed: false,
              version: null,
            }
          : item)
        useSkillStoreV2.setState({ agents: nextAgents })
        if (current.selectedAgentId === agent.id) {
          const nextAgent = nextAgents.find((item) => {
            if (item.id === SHARED_SKILLS_AGENT_ID) return false
            const detected = refreshed?.[item.id]
            return detected ? isUninstallProgramPresent(detected, environmentId) : item.installed
          })
          await state.selectAgent(nextAgent?.id ?? null)
        }
        const cleanup = removedSkills > 0 ? `，已清理 ${removedSkills} 个 Skills` : ''
        if (isCurrent()) setNotice(`Agent「${agent.displayName}」已卸载${cleanup}`)
      }
    } catch (e) {
      if (isCurrent()) state.setError(skillErrorMessage(t, e))
    } finally {
      state.finishAgentProgramOperation(active)
    }
  }

  const openAgentDownload = async (agentId: string) => {
    if (!isCurrentRuntime()) return
    setOpeningAgentId(agentId)
    try {
      await agentApi.openDownload(agentId)
    } catch (e) {
      if (isCurrentRuntime()) state.setError(String(e))
    } finally {
      setOpeningAgentId(null)
    }
  }

  const refreshAll = async () => {
    if (!isCurrentRuntime()) return
    setRefreshingAll(true)
    setNotice(null)
    state.setError(null)
    try {
      await Promise.all([state.loadOverview(true), loadPrograms(runtimeSelection)])
      if (!isCurrentRuntime()) return
      const { selectedAgentId } = useSkillStoreV2.getState()
      if (selectedAgentId && selectedAgentId !== SHARED_SKILLS_AGENT_ID) {
        await state.loadAgentDetail(selectedAgentId, true)
      }
    } finally {
      setRefreshingAll(false)
    }
  }

  const refreshOverview = async () => {
    if (!isCurrentRuntime()) return
    setRefreshingOverview(true)
    setNotice(null)
    state.setError(null)
    try {
      await Promise.all([state.refresh(), loadPrograms(runtimeSelection)])
    } finally {
      setRefreshingOverview(false)
    }
  }

  const openSkillDetail = (skillId: string, fallback?: SkillDetailFallback | null) => {
    if (isCurrentRuntime()) setSkillDetailTarget({ ...runtimeSelection, skillId, fallback: fallback ?? null })
  }

  const addCustomAgent = async (config: CustomAgentConfig, runtime: AgentRuntimeSelection) => {
    const isCurrent = () => isAgentRuntimeSelection(runtime)
    if (!isCurrent()) return
    setBusy(true)
    setNotice(null)
    state.setError(null)
    try {
      const added = await agentApi.addCustom(config, runtime.environmentId)
      if (!isCurrent()) return
      await Promise.all([state.loadOverview(true), loadPrograms(runtime)])
      if (!isCurrent()) return
      if (useSkillStoreV2.getState().agents.some((agent) => agent.id === added.id)) {
        await state.selectAgent(added.id)
      }
      if (!isCurrent()) return
      setCustomDialogRuntime(null)
      setNotice(added.hooksInstalled
        ? 'Claude Code 实例已添加，Hook 已安装'
        : '自定义 Agent 已添加')
    } finally {
      setBusy(false)
    }
  }

  const deleteCustomAgent = async (target: AgentActionTarget) => {
    const { agent, environmentId } = target
    const isCurrent = () => isAgentRuntimeSelection(target)
    if (!isCurrent()) return
    setDeletingAgentId(agent.id)
    setNotice(null)
    state.setError(null)
    try {
      await agentApi.removeCustom(agent.id, environmentId)
      if (!isCurrent()) return
      useSkillStoreV2.setState((current) => ({
        agents: current.agents.filter((item) => item.id !== agent.id),
      }))
      setDeleteAgentTarget(null)
      if (useSkillStoreV2.getState().selectedAgentId === agent.id) await state.selectAgent(null)
      if (!isCurrent()) return
      await Promise.all([state.loadOverview(true), loadPrograms(target)])
      if (isCurrent()) setNotice(`已删除自定义 Agent「${agent.displayName}」`)
    } catch (e) {
      if (isCurrent()) state.setError(String(e))
    } finally {
      setDeletingAgentId(null)
    }
  }

  const selectedProgram = detail ? programs[detail.id] ?? null : null
  const selectedProgramInstalled = selectedProgram ? isUninstallProgramPresent(selectedProgram, runtimeEnvironmentId) : false
  const canUninstallProgram = Boolean(selectedProgramInstalled && selectedProgram?.uninstallCommand)
  const selectedHasPrivateSkills = Boolean(detail && selectedProgram
    && !hasSharedSkillsDirectory(selectedProgram, Object.values(programs), runtimeEnvironmentId) && (
      detail.skills.length > 0
      || removableUnmanagedSkills(state.unmanaged, detail.id).length > 0
      || detail.appliedPacks.length > 0
    ))
  const canUninstallSelectedAgent = Boolean(
    selectedProgram
    && !selectedProgram.isCustom
    && (canUninstallProgram || selectedProgram.hooksInstalled || selectedHasPrivateSkills),
  )
  const uninstallAgentTarget = uninstallTarget && isRuntimeEnvironment(uninstallTarget.environmentId, uninstallTarget.selectionRevision)
    ? uninstallTarget.agent
    : null
  const uninstallProgram = uninstallTarget?.program
  const uninstallProgramInstalled = uninstallTarget ? isUninstallProgramPresent(uninstallTarget.program, uninstallTarget.environmentId) : false
  const cleanupOnly = !uninstallProgramInstalled || !uninstallProgram?.uninstallCommand
  const uninstallUnmanagedItems = uninstallTarget?.unmanagedItems ?? []

  return (
    <div className="sm2 sm2--agents">
      <div className="sm2__header sm2__header--stacked">
        <div>
          <h2 className="sm2__title">Agent 管理</h2>
          <p className="sm2__header-subtitle">查看每个 Agent 的 Skills、技能包、MCP、插件与 Hook 状态。</p>
        </div>
        <div className="sm2__tabs">
          {detail && canUninstallSelectedAgent && (
            <ActionButton
              className="sm2__btn sm2__btn--danger"
              disabled={state.loading || actionBusy}
              busy={visibleOperation?.operation === 'uninstall' && visibleOperation.agentId === detail.id}
              busyLabel={canUninstallProgram ? '卸载中' : t('skills.agentManagement.cleanupBusy')}
              onClick={() => requestUninstall(detail)}
            >
              {canUninstallProgram ? '卸载 Agent' : t('skills.agentManagement.cleanupAction')}
            </ActionButton>
          )}
          <ActionButton className="sm2__btn" onClick={refreshOverview} disabled={state.loading || actionBusy} busy={refreshingOverview} busyLabel="刷新中">
            刷新总览
          </ActionButton>
          <ActionButton className="sm2__btn" onClick={refreshAll} disabled={state.loading || actionBusy || programLoading} busy={refreshingAll || programLoading} busyLabel="获取中">
            获取版本
          </ActionButton>
        </div>
      </div>

      <AgentToastStack
        error={state.error}
        notice={notice}
        onDismissError={() => state.setError(null)}
        onDismissNotice={() => setNotice(null)}
      />

      <div className="sm2__main sm2__main--full settings-scroll">
        {!detail ? (
          <div className="sm2__empty">
            {state.agentDetailLoading || programLoading ? '加载 Agent 详情…' : '选择一个已安装 Agent 查看详情'}
          </div>
        ) : (
          <AgentDetailView
            detail={detail}
            tab={tab}
            onTab={setTab}
            busy={actionBusy}
            scanning={scanningAgentId === detail.id}
            updating={visibleOperation?.operation === 'update' && visibleOperation.agentId === detail.id}
            installing={visibleOperation?.operation === 'install' && visibleOperation.agentId === detail.id}
            opening={openingAgentId === detail.id}
            adoptingUnmanagedId={adoptingUnmanagedId}
            program={programs[detail.id] || null}
            canCheckForUpdate={canCheckForProgramUpdate(programs[detail.id], runtimeEnvironmentId)}
            hookCleanupRevision={hookCleanupRevision}
            runHookMutation={runHookMutation}
            agentInstalled={agents.find((agent) => agent.id === detail.id)?.installed ?? Boolean(detail.version || detail.skillsDir)}
            programLoading={programLoading}
            agentOutput={agentOutput}
            onAdopt={openAdopt}
            onRevoke={revoke}
            onApplyPack={applyPack}
            onScan={scanAgent}
            onUpdate={(id) => changeAgentProgram(id, 'update')}
            onInstall={(id) => changeAgentProgram(id, 'install')}
            onOpenDownload={openAgentDownload}
            onOpenSkillDetail={openSkillDetail}
            deleting={deletingAgentId === detail.id}
            onRequestDelete={(agent) => setDeleteAgentTarget({ agent, ...runtimeSelection })}
          />
        )}
      </div>

      <SkillDetailSlider
        skillId={currentSkillDetail?.skillId ?? null}
        open={currentSkillDetail !== null}
        fallbackSkill={currentSkillDetail?.fallback}
        onClose={() => setSkillDetailTarget(null)}
      />

      {currentAdopt && (
        <AdoptDialog
          preview={currentAdopt.preview}
          packs={state.packs}
          onClose={() => setAdopt(null)}
          validateContext={() => {
            if (!isCurrentAgentSkillScope(currentAdopt.scope)) {
              throw new Error('Agent 或运行环境已切换，请重新打开接管预览。')
            }
          }}
          onDone={async () => {
            const { scope } = currentAdopt
            if (!isCurrentAgentSkillScope(scope)) return
            const { agentId, environmentId } = scope
            const snapshot = await skillApiV2.refreshAgentSkillView(agentId, environmentId)
            if (!isCurrentAgentSkillScope(scope)) return
            const applied = useSkillStoreV2.getState().applyAgentSkillViewSnapshot(environmentId, agentId, snapshot)
            if (!applied) return

            setError(null)
            setAdopt((active) => active === currentAdopt ? null : active)
          }}
        />
      )}
      {currentPackApplyConflict && (
        <PackApplyConflictDialog
          dialog={currentPackApplyConflict}
          busy={packApplyBusy}
          onCancel={() => resolvePackApplyConflict(false)}
          onExecute={executePackApplyConflict}
        />
      )}
      {customDialogRuntime && isAgentRuntimeSelection(customDialogRuntime) && (
        <CustomAgentDialog
          busy={busy}
          environmentId={customDialogRuntime.environmentId}
          environmentName={remoteHost?.name ?? customDialogRuntime.environmentId}
          onClose={() => setCustomDialogRuntime(null)}
          onSubmit={(config) => addCustomAgent(config, customDialogRuntime)}
        />
      )}
      {uninstallTarget && uninstallAgentTarget && (
        <PreviewDialog
          title={cleanupOnly
            ? t('skills.agentManagement.cleanupTitle', { agent: uninstallAgentTarget.displayName })
            : `卸载 Agent「${uninstallAgentTarget.displayName}」`}
          confirmLabel={cleanupOnly ? t('skills.agentManagement.cleanupConfirm') : '确认卸载'}
          busyLabel={cleanupOnly ? t('skills.agentManagement.cleanupBusy') : '卸载中'}
          modalClassName="sm2__modal--agent-uninstall"
          destructive
          busy={visibleOperation?.operation === 'uninstall' && visibleOperation.agentId === uninstallAgentTarget.id}
          onCancel={() => setUninstallTarget(null)}
          onConfirm={() => uninstallAgent(uninstallTarget)}
        >
          <p className="sm2-agent-uninstall__intro">
            {t('skills.runtimeEnvironment.currentLabel', {
              name: isLocal
                ? t(isWindowsPlatform() ? 'skills.runtimeEnvironment.localWindowsName' : 'skills.runtimeEnvironment.localName')
                : remoteHost?.name || uninstallTarget.environmentId,
            })}
          </p>
          <p className="sm2-agent-uninstall__intro">
            {cleanupOnly
              ? t(uninstallTarget.preservesSharedSkills ? 'skills.agentManagement.cleanupHookDescription' : 'skills.agentManagement.cleanupDescription')
              : '卸载会移除支持自动卸载的程序，并清理该运行环境中 AgentBro 检测到的残留。'}
          </p>
          <div className="sm2-agent-uninstall__summary" aria-label="卸载清理范围">
            {uninstallProgramInstalled && uninstallProgram?.uninstallCommand && (
              <div><strong>程序</strong><span>{uninstallProgram.kind === 'app' ? '移到废纸篓' : '执行卸载命令'}</span></div>
            )}
            {uninstallProgramInstalled && !uninstallProgram?.uninstallCommand && (
              <div><strong>程序</strong><span>不支持自动卸载，将保留</span></div>
            )}
            {!uninstallTarget.preservesSharedSkills && uninstallAgentTarget.skills.length > 0 && (
              <div><strong>{uninstallAgentTarget.skills.length}</strong><span>已管理 Skills</span></div>
            )}
            {uninstallUnmanagedItems.length > 0 && (
              <div className="sm2-agent-uninstall__danger-count"><strong>{uninstallUnmanagedItems.length}</strong><span>未管理 Skills</span></div>
            )}
            {!uninstallTarget.preservesSharedSkills && uninstallAgentTarget.appliedPacks.length > 0 && (
              <div><strong>{uninstallAgentTarget.appliedPacks.length}</strong><span>技能包关联</span></div>
            )}
            {uninstallProgram?.hooksInstalled && (
              <div>
                <strong>Hook</strong><span>移除 AgentBro Hook</span>
                {isLocal && usesSharedAntigravityHook(uninstallAgentTarget.id) && (
                  <span>{t('skills.agentManagement.geminiSharedHook')}</span>
                )}
              </div>
            )}
            {!uninstallProgramInstalled && (
              <div><strong>程序</strong><span>未安装，仅清理残留</span></div>
            )}
          </div>
          {uninstallUnmanagedItems.length > 0 && (
            <div className="sm2-agent-uninstall__warning">未管理 Skills 会直接删除；若中心库没有副本，删除后无法从 AgentBro 恢复。</div>
          )}
          <div className="sm2-agent-uninstall__preserved">保留：中心技能库、Agent 配置、会话记录、MCP 与插件配置。</div>
          {uninstallTarget.preservesSharedSkills && (
            <div className="sm2-agent-uninstall__preserved">{t('skills.agentManagement.cleanupSharedSkills')}</div>
          )}
          {uninstallProgramInstalled && uninstallProgram?.uninstallCommand && (
            <code className="sm2__command-preview">
              {uninstallProgram.kind === 'app'
                ? `移到废纸篓：${uninstallProgram.appPath}`
                : uninstallProgram.uninstallCommand}
              {isNpmProgram(uninstallProgram) && uninstallProgram.binaryPath && <><br /><span>{uninstallProgram.binaryPath}</span></>}
              {uninstallProgram.aiderUninstall && <><br /><span>{uninstallProgram.aiderUninstall.path}</span></>}
            </code>
          )}
        </PreviewDialog>
      )}
      {deleteAgentTarget && isAgentRuntimeSelection(deleteAgentTarget) && (
        <PreviewDialog
          title={`删除 Agent「${deleteAgentTarget.agent.displayName}」`}
          confirmLabel="确认删除"
          busyLabel="删除中"
          destructive
          busy={deletingAgentId === deleteAgentTarget.agent.id}
          onCancel={() => setDeleteAgentTarget(null)}
          onConfirm={() => deleteCustomAgent(deleteAgentTarget)}
        >
          <p>会移除 AgentBro 注册并清理该实例的 AgentBro Hook，不会删除配置目录、会话记录或 Skills 文件。</p>
        </PreviewDialog>
      )}
    </div>
  )
}

function CustomAgentDialog({
  busy,
  environmentId,
  environmentName,
  onClose,
  onSubmit,
}: {
  busy: boolean
  environmentId: string
  environmentName: string
  onClose: () => void
  onSubmit: (config: CustomAgentConfig) => Promise<void>
}) {
  const { t } = useTranslation()
  const titleId = useId()
  const isLocal = environmentId === LOCAL_RUNTIME_ENVIRONMENT_ID
  const [displayName, setDisplayName] = useState('')
  const [configRoot, setConfigRoot] = useState('')
  const [skillsDir, setSkillsDir] = useState('')
  const [settingsFile, setSettingsFile] = useState('')
  const [mcpConfig, setMcpConfig] = useState('')
  const [pluginDir, setPluginDir] = useState('')
  const [remotePickerOpen, setRemotePickerOpen] = useState(false)
  const [error, setError] = useState<string | null>(null)

  const applyRoot = (root: string) => {
    setConfigRoot(root)
    const paths = deriveCustomAgentPaths(root)
    setSkillsDir(paths.skillsDir)
    setSettingsFile(paths.settingsFile)
    setMcpConfig(paths.mcpConfig)
    setPluginDir(paths.pluginDir)
  }

  const chooseRoot = async () => {
    if (!isLocal) {
      setRemotePickerOpen(true)
      return
    }
    try {
      const selected = await open({ directory: true, multiple: false })
      if (typeof selected === 'string') applyRoot(selected)
    } catch (nextError) {
      setError(String(nextError))
    }
  }

  const submit = async () => {
    if (busy) return
    const name = displayName.trim()
    const root = configRoot.trim()
    const skillPath = skillsDir.trim()
    if (!name) {
      setError('请填写显示名称')
      return
    }
    if (!root) {
      setError('请填写配置根目录')
      return
    }
    if (!skillPath) {
      setError('请填写 Skills 目录')
      return
    }
    setError(null)
    try {
      await onSubmit({
        id: null,
        displayName: name,
        category: 'claude-compatible',
        globalSkillsDir: skillPath,
        iconName: 'claude-code',
        configDir: root,
        settingsFile: settingsFile.trim() || null,
        mcpConfig: mcpConfig.trim() || null,
        pluginDir: pluginDir.trim() || null,
      })
    } catch (nextError) {
      setError(skillErrorMessage(t, nextError))
    }
  }

  return (
    <ModalDialog titleId={titleId} overlayClassName="skills-dialog-overlay sm2-custom-agent-overlay" busy={busy} onCancel={onClose}>
      <div className="skills-dialog custom-agent-dialog">
        <div className="skills-dialog__header">
          <div>
            <div className="skills-dialog__title" id={titleId}>{t('settings.addEngineBranch')}</div>
            <p className="custom-agent-dialog__subtitle">{isLocal
              ? '让企业封装版 Claude Code 使用自己的配置目录，同时复用 AgentBro 的 Hook、会话和 Skills 管理。'
              : `在 ${environmentName} 上添加 Claude Code 实例，管理它的配置与 Skills。`}</p>
          </div>
        </div>
        <div className="skills-dialog__body">
          {isLocal && (
            <div className="custom-agent-compatibility" role="note">
              <AgentIconBadge iconKey="claude-code" size={28} />
              <div>
                <strong>沿用 Claude Code 能力</strong>
                <span>保存后自动写入该目录的 settings.json，并监听独立的 projects 与 Skills 目录。</span>
              </div>
              <em>自动安装 Hook</em>
            </div>
          )}
          <div className="install-form-row">
            <label className="install-form-label" htmlFor="custom-agent-name">显示名称</label>
            <input
              className="install-form-input"
              id="custom-agent-name"
              placeholder="例如研发团队 Claude Code"
              value={displayName}
              readOnly={busy}
              onChange={(e) => setDisplayName(e.target.value)}
            />
          </div>
          <div className="install-form-row">
            <label className="install-form-label" htmlFor="custom-agent-root">配置根目录</label>
            <div className="custom-agent-path-input">
              <input
                className="install-form-input"
                id="custom-agent-root"
                placeholder="例如 ~/.codefuse/engine/cc/"
                value={configRoot}
                readOnly={busy}
                onChange={(e) => applyRoot(e.target.value)}
              />
              <button className="skills-btn custom-agent-path-input__browse" type="button" disabled={busy} onClick={chooseRoot}>
                选择目录
              </button>
            </div>
            <div className="custom-agent-hint">请选择实际存在的 Claude 配置根目录；其下通常包含 settings.json、projects 和 skills。</div>
          </div>
          <details className="custom-agent-advanced">
            <summary>高级路径设置</summary>
            <div className="custom-agent-advanced__fields">
              <div className="install-form-row">
                <label className="install-form-label" htmlFor="custom-agent-skills">Skills 目录</label>
                <input
                  className="install-form-input"
                  id="custom-agent-skills"
                  value={skillsDir}
                  readOnly={busy}
                  onChange={(e) => setSkillsDir(e.target.value)}
                />
              </div>
              <div className="install-form-row">
                <label className="install-form-label" htmlFor="custom-agent-settings">Settings 文件</label>
                <input
                  className="install-form-input"
                  id="custom-agent-settings"
                  value={settingsFile}
                  readOnly={busy}
                  onChange={(e) => setSettingsFile(e.target.value)}
                />
              </div>
              <div className="install-form-row">
                <label className="install-form-label" htmlFor="custom-agent-mcp">MCP 配置</label>
                <input
                  className="install-form-input"
                  id="custom-agent-mcp"
                  value={mcpConfig}
                  readOnly={busy}
                  onChange={(e) => setMcpConfig(e.target.value)}
                />
              </div>
              <div className="install-form-row">
                <label className="install-form-label" htmlFor="custom-agent-plugin">Plugin 目录</label>
                <input
                  className="install-form-input"
                  id="custom-agent-plugin"
                  value={pluginDir}
                  readOnly={busy}
                  onChange={(e) => setPluginDir(e.target.value)}
                />
              </div>
            </div>
          </details>
          {error && <div className="custom-agent-error" role="alert">{error}</div>}
        </div>
        <div className="skills-dialog__footer">
          <button className="skills-btn" disabled={busy} onClick={onClose} type="button">取消</button>
          <ActionButton className="skills-btn skills-btn--primary" busy={busy} busyLabel="保存中" onClick={submit}>
            保存 Agent
          </ActionButton>
        </div>
      </div>
      {remotePickerOpen && (
        <RemoteSourcePicker
          kind="directory"
          environmentId={environmentId}
          environmentName={environmentName}
          onCancel={() => setRemotePickerOpen(false)}
          onSelect={(path) => {
            applyRoot(path)
            setRemotePickerOpen(false)
          }}
        />
      )}
    </ModalDialog>
  )
}

function deriveCustomAgentPaths(root: string) {
  const normalized = root.trim().replace(/\/+$/, '')
  if (!normalized) {
    return { skillsDir: '', settingsFile: '', mcpConfig: '', pluginDir: '' }
  }
  const settingsFile = `${normalized}/settings.json`
  return {
    skillsDir: `${normalized}/skills`,
    settingsFile,
    mcpConfig: settingsFile,
    pluginDir: `${normalized}/plugins/cache`,
  }
}

function formatAgentOutput(line: AgentPackageOutput['lines'][number]) {
  const prefix = line.stream === 'stderr' ? '!' : line.stream === 'stdout' ? '>' : '*'
  return `${prefix} ${line.line}`
}

interface ActionButtonProps extends ButtonHTMLAttributes<HTMLButtonElement> {
  busy?: boolean
  busyLabel?: ReactNode
}

function ActionButton({
  busy = false,
  busyLabel,
  className = 'sm2__btn',
  children,
  disabled,
  type = 'button',
  ...props
}: ActionButtonProps) {
  return (
    <button
      {...props}
      type={type}
      className={className}
      disabled={disabled || busy}
      aria-busy={busy || undefined}
      data-busy={busy ? 'true' : undefined}
    >
      {busy && <span className="sm2__spinner" aria-hidden="true" />}
      <span className="sm2__btn-label">{busy ? busyLabel ?? children : children}</span>
    </button>
  )
}

function AgentToastStack({
  error,
  notice,
  onDismissError,
  onDismissNotice,
  local = false,
}: {
  error?: string | null
  notice?: string | null
  onDismissError?: () => void
  onDismissNotice?: () => void
  local?: boolean
}) {
  if (!error && !notice) return null
  return (
    <div className={`sm2__agent-toast-stack${local ? ' sm2__agent-toast-stack--local' : ''}`} aria-live="polite">
      {error && (
        <div className="sm2__agent-toast sm2__agent-toast--error" role="alert">
          <span>{error}</span>
          {onDismissError && (
            <button type="button" className="sm2__agent-toast-close" onClick={onDismissError} aria-label="关闭错误提示">
              ×
            </button>
          )}
        </div>
      )}
      {notice && (
        <div className="sm2__agent-toast sm2__agent-toast--ok" role="status">
          <span>{notice}</span>
          {onDismissNotice && (
            <button type="button" className="sm2__agent-toast-close" onClick={onDismissNotice} aria-label="关闭提示">
              ×
            </button>
          )}
        </div>
      )}
    </div>
  )
}

function AgentDetailView({
  detail,
  tab,
  onTab,
  busy,
  scanning,
  updating,
  installing,
  opening,
  adoptingUnmanagedId,
  program,
  canCheckForUpdate,
  hookCleanupRevision,
  runHookMutation,
  agentInstalled,
  programLoading,
  agentOutput,
  onAdopt,
  onRevoke,
  onApplyPack,
  onScan,
  onUpdate,
  onInstall,
  onOpenDownload,
  onOpenSkillDetail,
  deleting,
  onRequestDelete,
}: {
  detail: AgentDetail
  tab: DetailTab
  onTab: (t: DetailTab) => void
  busy: boolean
  scanning: boolean
  updating: boolean
  installing: boolean
  opening: boolean
  adoptingUnmanagedId: string | null
  program: AgentProgramInfo | null
  canCheckForUpdate: boolean
  hookCleanupRevision: number
  runHookMutation: RunHookMutation
  agentInstalled: boolean
  programLoading: boolean
  agentOutput: string[]
  onAdopt: (agentId: string, unmanagedId: string) => void
  onRevoke: (packId: string, agentId: string) => void
  onApplyPack: (packId: string, agentId: string) => boolean | Promise<boolean>
  onScan: (agentId: string) => void
  onUpdate: (agentId: string) => void
  onInstall: (agentId: string) => void
  onOpenDownload: (agentId: string) => void
  onOpenSkillDetail: (skillId: string, fallback?: SkillDetailFallback | null) => void
  deleting: boolean
  onRequestDelete: (agent: AgentDetail) => void
}) {
  const { t } = useTranslation()
  const showUnmanaged = useSkillStoreV2((s) => s.settings?.showUnmanaged ?? true)
  const observedSkills = useSkillStoreV2((s) => s.unmanaged).filter((u) => u.agentId === detail.id)
  const unmanaged = observedSkills.filter((item) => showUnmanaged && !isReadOnlyUnmanaged(item))
  const readOnlySkills = observedSkills.filter(isReadOnlyUnmanaged)
  const inheritedManagedSkills = detail.inheritedManagedSkills ?? []
  const inheritedUnmanagedSkills = detail.inheritedUnmanagedSkills ?? []
  const inheritedSkillCount = inheritedManagedSkills.length + inheritedUnmanagedSkills.length
  const inheritsSharedSkills = detail.inheritsSharedSkills ?? inheritedSkillCount > 0
  const installed = program ? isAgentProgramInstalled(program) : agentInstalled
  const desktopManaged = installed && program?.kind === 'cli' && program.packageManager === 'app'
  const canInstall = Boolean(program?.installCommand)
  const canOpenDownload = Boolean(program?.downloadUrl)
  const canDeleteCustom = program?.isCustom === true
  const nativeProgram = program?.packageManager === 'native'
  const installedVersion = desktopManaged || nativeProgram
    ? program.installedVersion
    : program?.installedVersion ?? detail.version
  const logicalSkillCount = countLogicalAgentSkills(
    detail.skills,
    unmanaged,
    inheritedManagedSkills,
    inheritedUnmanagedSkills,
    readOnlySkills,
  )
  const updateAvailable = program?.status === 'updateAvailable' && Boolean(program.latestVersion && program.updateCommand)
  const checkForUpdateAvailable = installed && canCheckForUpdate
  const versionLabel = installed ? installedVersion || '未知' : '未安装'
  const updateLabel = desktopManaged ? t('skills.agentManagement.desktopManagedUpdate') : !installed
    ? canInstall ? '可一键安装' : canOpenDownload ? '可打开安装页' : '未提供安装方式'
    : checkForUpdateAvailable ? null : updateAvailable
      ? `可更新到 ${program.latestVersion}`
      : program?.latestVersion
        ? program.latestVersion === installedVersion ? '已是最新版本' : null
        : programLoading ? '正在获取最新版本' : '未检测到最新版本'
  const updateButtonLabel = checkForUpdateAvailable
    ? t('skills.agentManagement.nativeCheckAndUpdate')
    : updateAvailable ? '更新此 Agent' : '无需更新'
  const primaryAction = !installed
    ? canInstall
      ? { label: installing ? '正在安装' : '安装此 Agent', disabled: busy || installing, onClick: () => onInstall(detail.id), busy: installing }
      : { label: opening ? '正在打开' : '打开安装页', disabled: busy || !canOpenDownload, onClick: () => onOpenDownload(detail.id), busy: opening }
    : { label: updating ? '正在更新' : updateButtonLabel, disabled: busy || scanning || updating || (!updateAvailable && !checkForUpdateAvailable), onClick: () => onUpdate(detail.id), busy: updating }
  const tabs: Array<{ id: DetailTab; label: string }> = [
    { id: 'overview', label: '概览' },
    { id: 'skills', label: `Skills (${logicalSkillCount})` },
    { id: 'mcp', label: `MCP (${detail.mcpServers.length})` },
    { id: 'plugins', label: `Plugins (${detail.plugins.length})` },
    { id: 'hooks', label: 'Hooks' },
    { id: 'config', label: t('skills.agentManagement.pathSettings.tab') },
  ]

  return (
    <div className="sm2__agent-workspace">
      <div className="sm2__agent-hero">
        <AgentIconBadge iconKey={detail.iconKey} size={38} />
        <div className="sm2__agent-hero-main">
          <div className="sm2__agent-hero-title">{detail.displayName}</div>
          <div className="sm2__agent-version-row">
            <span className="sm2__agent-version-pill">当前版本 {versionLabel}</span>
            {updateLabel && (
              <span className={`sm2__agent-update-state${updateAvailable ? ' sm2__agent-update-state--available' : ''}`}>
                {updateLabel}
              </span>
            )}
          </div>
        </div>
        <div className="sm2__agent-summary-strip" aria-label="Agent 摘要">
          <Stat value={detail.skills.length} label="已管理" />
          {showUnmanaged && <Stat value={unmanaged.length} label="未管理" tone={unmanaged.length > 0 ? 'warn' : 'ok'} />}
          {inheritsSharedSkills && <Stat value={inheritedSkillCount} label={t('skills.agentManagement.inheritedSkills')} />}
          {readOnlySkills.length > 0 && <Stat value={readOnlySkills.length} label={t('skills.agentManagement.builtinSkills')} />}
          <Stat value={detail.appliedPacks.length} label="技能包" />
          <Stat value={detail.mcpServers.length + detail.plugins.length} label="MCP/插件" />
        </div>
        <div className="sm2__btn-row" style={{ margin: 0 }}>
          {!desktopManaged && (
            <ActionButton className="sm2__btn sm2__btn--primary" disabled={primaryAction.disabled} onClick={primaryAction.onClick} busy={primaryAction.busy} busyLabel={primaryAction.label}>
              {primaryAction.label}
            </ActionButton>
          )}
          <ActionButton className="sm2__btn" disabled={busy || scanning || updating || installing || !installed} onClick={() => onScan(detail.id)} busy={scanning} busyLabel="正在扫描">
            {scanning ? '正在扫描' : '重新扫描此 Agent'}
          </ActionButton>
          {canDeleteCustom && (
            <ActionButton className="sm2__btn sm2__btn--danger" disabled={busy && !deleting} onClick={() => onRequestDelete(detail)} busy={deleting} busyLabel="删除中">
              删除此 Agent
            </ActionButton>
          )}
        </div>
      </div>

      {agentOutput.length > 0 && (
        <div className="sm2__agent-output" aria-label="安装更新输出">
          {agentOutput.map((line, index) => <code key={`${index}-${line}`}>{line}</code>)}
        </div>
      )}

      {detail.health.length > 0 && (
        <div className="sm2__notice sm2__notice--warn">
          {detail.health.map((h) => h.message).join('；')}
        </div>
      )}

      <div className="sm2__subtabs">
        {tabs.map((t) => (
          <button
            key={t.id}
            className={`sm2__subtab${tab === t.id ? ' sm2__subtab--active' : ''}`}
            onClick={() => onTab(t.id)}
          >
            {t.label}
          </button>
        ))}
      </div>

      <div className="sm2__subtab-body">
        {tab === 'overview' && (
          <OverviewTab
            detail={detail}
            busy={busy}
            onOpenSection={onTab}
            onRevoke={onRevoke}
            onApplyPack={onApplyPack}
          />
        )}
        {tab === 'skills' && (
          <SkillsTab
            key={detail.id}
            detail={detail}
            unmanaged={unmanaged}
            inheritedManagedSkills={inheritedManagedSkills}
            inheritedUnmanagedSkills={inheritedUnmanagedSkills}
            readOnlySkills={readOnlySkills}
            showUnmanaged={showUnmanaged}
            busy={busy}
            scanning={scanning}
            adoptingUnmanagedId={adoptingUnmanagedId}
            onAdopt={onAdopt}
            onRevoke={onRevoke}
            onApplyPack={onApplyPack}
            onScan={onScan}
            onOpenSkillDetail={onOpenSkillDetail}
          />
        )}
        {tab === 'mcp' && <McpTab detail={detail} />}
        {tab === 'plugins' && <PluginManagementTab detail={detail} />}
        {tab === 'hooks' && (
          <HooksTab key={hookCleanupRevision} detail={detail} disabled={busy || programLoading} runHookMutation={runHookMutation} />
        )}
        {tab === 'config' && <ConfigTab detail={detail} program={program} />}
      </div>
    </div>
  )
}

function Stat({ value, label, tone }: { value: number; label: string; tone?: 'ok' | 'warn' }) {
  return (
    <div className={`sm2__stat${tone ? ` sm2__stat--${tone}` : ''}`}>
      <strong>{value}</strong>
      <span>{label}</span>
    </div>
  )
}

function OverviewTab({
  detail,
  busy,
  onOpenSection,
  onRevoke,
  onApplyPack,
}: {
  detail: AgentDetail
  busy: boolean
  onOpenSection: (tab: DetailTab) => void
  onRevoke: (packId: string, agentId: string) => void
  onApplyPack: (packId: string, agentId: string) => boolean | Promise<boolean>
}) {
  const showUnmanaged = useSkillStoreV2((s) => s.settings?.showUnmanaged ?? true)
  const observedSkills = useSkillStoreV2((s) => s.unmanaged)
    .filter((item) => item.agentId === detail.id)
  const unmanagedCount = observedSkills
    .filter((item) => showUnmanaged && !isReadOnlyUnmanaged(item)).length
  const readOnlyCount = observedSkills.filter(isReadOnlyUnmanaged).length
  const inheritedCount = (detail.inheritedManagedSkills?.length ?? 0) + (detail.inheritedUnmanagedSkills?.length ?? 0)
  const appliedIds = new Set(detail.appliedPacks.map((p) => p.packId))
  const available = detail.availablePacks.filter((p) => !appliedIds.has(p.id))
  const validMcpCount = detail.mcpServers.filter((server) => server.valid).length
  const enabledPluginCount = detail.plugins.filter((plugin) => plugin.enabled).length
  const invalidMcpCount = detail.mcpServers.length - validMcpCount
  const configuredPaths = [detail.skillsDir, detail.configPath, detail.mcpConfigPath, detail.pluginDir]
    .filter(Boolean).length
  const healthErrors = detail.health.filter((issue) => ['error', 'critical'].includes(issue.severity.toLowerCase())).length
  const attentionCount = detail.health.length + unmanagedCount + invalidMcpCount
  const statusTone = healthErrors > 0 ? 'danger' : attentionCount > 0 ? 'attention' : 'ready'
  const statusTitle = healthErrors > 0
    ? `${healthErrors} 项配置异常`
    : attentionCount > 0
      ? `${attentionCount} 项需要关注`
      : '运行状态良好'
  const statusDescription = healthErrors > 0
    ? '关键配置存在异常，建议先修复后再同步能力。'
    : attentionCount > 0
      ? 'Agent 可以继续使用，完成下方事项后会更稳定。'
      : 'Skills、扩展与配置均未发现待处理问题。'
  const nextActions: Array<{ label: string; meta: string; tab: DetailTab; tone?: 'warn' }> = []

  if (unmanagedCount > 0) {
    nextActions.push({ label: `接管 ${unmanagedCount} 个未管理 Skill`, meta: '统一纳入中心库管理', tab: 'skills', tone: 'warn' })
  }
  if (invalidMcpCount > 0) {
    nextActions.push({ label: `修复 ${invalidMcpCount} 个 MCP 配置`, meta: '存在缺失或无效命令', tab: 'mcp', tone: 'warn' })
  }
  if (detail.health.length > 0) {
    nextActions.push({ label: `查看 ${detail.health.length} 项健康提示`, meta: '检查路径与配置详情', tab: 'config', tone: 'warn' })
  }
  if (available.length > 0) {
    nextActions.push({ label: `${available.length} 个技能包可应用`, meta: '按场景继续扩展能力', tab: 'skills' })
  }

  const capabilities: Array<{
    id: string
    label: string
    value: number
    unit: string
    detail: string
    tab: DetailTab
    tone: 'blue' | 'green' | 'amber' | 'violet'
    progress: number
  }> = [
    {
      id: 'skills',
      label: 'Skills',
      value: detail.skills.length + inheritedCount + readOnlyCount,
      unit: '可用',
      detail: unmanagedCount > 0
        ? `${unmanagedCount} 个待接管`
        : inheritedCount > 0
          ? `${inheritedCount} 个来自 .agents 共享继承`
          : readOnlyCount > 0 ? `${readOnlyCount} 个 Agent 内置只读` : '全部已纳入管理',
      tab: 'skills',
      tone: unmanagedCount > 0 ? 'amber' : 'blue',
      progress: detail.skills.length + unmanagedCount === 0 ? 100 : detail.skills.length / (detail.skills.length + unmanagedCount) * 100,
    },
    {
      id: 'packs',
      label: '技能包',
      value: detail.appliedPacks.length,
      unit: '已应用',
      detail: available.length > 0
        ? `${available.length} 个可继续应用`
        : detail.appliedPacks.length > 0 ? '当前技能包已全部应用' : '尚未应用技能包',
      tab: 'skills',
      tone: 'violet',
      progress: detail.appliedPacks.length + available.length === 0 ? 0 : detail.appliedPacks.length / (detail.appliedPacks.length + available.length) * 100,
    },
    {
      id: 'mcp',
      label: 'MCP 服务',
      value: validMcpCount,
      unit: detail.mcpServers.length > 0 ? `/ ${detail.mcpServers.length} 可用` : '未配置',
      detail: detail.mcpServers.length === 0 ? '尚未连接服务' : invalidMcpCount > 0 ? `${invalidMcpCount} 个配置异常` : '服务连接正常',
      tab: 'mcp',
      tone: invalidMcpCount > 0 ? 'amber' : detail.mcpServers.length > 0 ? 'green' : 'blue',
      progress: detail.mcpServers.length === 0 ? 0 : validMcpCount / detail.mcpServers.length * 100,
    },
    {
      id: 'plugins',
      label: 'Plugins',
      value: enabledPluginCount,
      unit: detail.plugins.length > 0 ? `/ ${detail.plugins.length} 启用` : '未安装',
      detail: detail.plugins.length === 0 ? '暂无插件扩展' : enabledPluginCount === detail.plugins.length ? '插件均已启用' : `${detail.plugins.length - enabledPluginCount} 个未启用`,
      tab: 'plugins',
      tone: 'green',
      progress: detail.plugins.length === 0 ? 0 : enabledPluginCount / detail.plugins.length * 100,
    },
  ]

  return (
    <div className="sm2__agent-overview">
      <section className={`sm2__agent-overview-status sm2__agent-overview-status--${statusTone}`}>
        <div className="sm2__agent-overview-status-copy">
          <div className="sm2__agent-overview-kicker">
            <span className="sm2__agent-overview-pulse" />
            Agent 状态
          </div>
          <h3>{statusTitle}</h3>
          <p>{statusDescription}</p>
        </div>
        <div className="sm2__agent-overview-readiness" aria-label={`配置完整度 ${configuredPaths} / 4`}>
          <div>
            <span>配置完整度</span>
            <strong>{configuredPaths}<small>/4</small></strong>
          </div>
          <div className="sm2__agent-overview-readiness-track" aria-hidden="true">
            <span style={{ width: `${configuredPaths / 4 * 100}%` }} />
          </div>
          <button type="button" onClick={() => onOpenSection('config')}>查看配置 <span aria-hidden="true">→</span></button>
        </div>
      </section>

      <section className="sm2__agent-overview-section" aria-labelledby="agent-capability-title">
        <div className="sm2__agent-overview-section-head">
          <div>
            <h3 id="agent-capability-title">能力快照</h3>
            <p>点击卡片查看和管理对应能力</p>
          </div>
          <span>{detail.skills.length + readOnlyCount + detail.mcpServers.length + detail.plugins.length} 项能力已连接</span>
        </div>
        <div className="sm2__agent-capability-grid">
          {capabilities.map((capability) => (
            <button
              key={capability.id}
              type="button"
              className={`sm2__agent-capability-card sm2__agent-capability-card--${capability.tone}`}
              onClick={() => onOpenSection(capability.tab)}
            >
              <span className="sm2__agent-capability-label">
                <i aria-hidden="true">{capability.label.slice(0, 1)}</i>
                {capability.label}
                <b aria-hidden="true">↗</b>
              </span>
              <span className="sm2__agent-capability-value">
                <strong>{capability.value}</strong>
                <small>{capability.unit}</small>
              </span>
              <span className="sm2__agent-capability-detail">{capability.detail}</span>
              <span className="sm2__agent-capability-track" aria-hidden="true">
                <span style={{ width: `${Math.max(0, Math.min(100, capability.progress))}%` }} />
              </span>
            </button>
          ))}
        </div>
      </section>

      <div className="sm2__agent-overview-lower">
        <section className="sm2__agent-overview-panel">
          <div className="sm2__agent-overview-panel-head">
            <div>
              <h3>技能包</h3>
              <p>快速调整当前 Agent 生效的技能组合</p>
            </div>
            <button type="button" onClick={() => onOpenSection('skills')}>管理全部</button>
          </div>
          <div className="sm2__agent-overview-pack-groups">
            <div className="sm2__agent-overview-pack-group">
              <div className="sm2__agent-overview-pack-group-head">
                <span>已生效</span>
                <b>{detail.appliedPacks.length}</b>
              </div>
              {detail.appliedPacks.length > 0 ? (
                <div className="sm2__agent-overview-pack-list">
                  {detail.appliedPacks.map((pack) => (
                    <div key={pack.packId} className="sm2__agent-overview-pack-row sm2__agent-overview-pack-row--active">
                      <span aria-hidden="true">✓</span>
                      <div>
                        <strong>{pack.packName}</strong>
                        <small>{pack.memberCount} 个 Skill</small>
                      </div>
                      <button
                        type="button"
                        aria-label={`取消应用 ${pack.packName}`}
                        disabled={busy}
                        onClick={() => onRevoke(pack.packId, detail.id)}
                      >
                        取消
                      </button>
                    </div>
                  ))}
                </div>
              ) : (
                <div className="sm2__agent-overview-pack-empty">暂未应用技能包</div>
              )}
            </div>

            <div className="sm2__agent-overview-pack-group">
              <div className="sm2__agent-overview-pack-group-head">
                <span>可应用</span>
                <b>{available.length}</b>
              </div>
              {available.length > 0 ? (
                <div className="sm2__agent-overview-pack-list">
                  {available.map((pack) => (
                    <div key={pack.id} className="sm2__agent-overview-pack-row">
                      <span aria-hidden="true">＋</span>
                      <div>
                        <strong>{pack.name}</strong>
                        <small>{pack.memberCount} 个 Skill · {pack.appliedAgentCount} 个 Agent 已用</small>
                      </div>
                      <button
                        type="button"
                        aria-label={`应用 ${pack.name}`}
                        disabled={busy || pack.memberCount === 0}
                        onClick={() => onApplyPack(pack.id, detail.id)}
                      >
                        应用
                      </button>
                    </div>
                  ))}
                </div>
              ) : (
                <div className="sm2__agent-overview-pack-empty">没有更多可应用技能包</div>
              )}
            </div>
          </div>
        </section>

        <section className="sm2__agent-overview-panel sm2__agent-overview-panel--next">
          <div className="sm2__agent-overview-panel-head">
            <div>
              <h3>下一步</h3>
              <p>{nextActions.length > 0 ? '根据当前状态整理的建议' : '当前没有必须处理的事项'}</p>
            </div>
            {nextActions.length > 0 && <span>{nextActions.length}</span>}
          </div>
          {nextActions.length > 0 ? (
            <div className="sm2__agent-overview-actions">
              {nextActions.slice(0, 4).map((action) => (
                <button key={`${action.tab}-${action.label}`} type="button" onClick={() => onOpenSection(action.tab)}>
                  <i className={action.tone === 'warn' ? 'is-warn' : ''} aria-hidden="true" />
                  <div>
                    <strong>{action.label}</strong>
                    <small>{action.meta}</small>
                  </div>
                  <b aria-hidden="true">→</b>
                </button>
              ))}
            </div>
          ) : (
            <div className="sm2__agent-overview-all-clear">
              <span aria-hidden="true">✓</span>
              <div>
                <strong>已准备就绪</strong>
                <small>可以开始在任务中使用这个 Agent。</small>
              </div>
            </div>
          )}
        </section>
      </div>
    </div>
  )
}

function SkillsTab({
  detail,
  unmanaged,
  inheritedManagedSkills,
  inheritedUnmanagedSkills,
  readOnlySkills,
  showUnmanaged,
  busy,
  scanning,
  adoptingUnmanagedId,
  onAdopt,
  onRevoke,
  onApplyPack,
  onScan,
  onOpenSkillDetail,
}: {
  detail: AgentDetail
  unmanaged: UnmanagedItemDto[]
  inheritedManagedSkills: AgentDetail['skills']
  inheritedUnmanagedSkills: UnmanagedItemDto[]
  readOnlySkills: UnmanagedItemDto[]
  showUnmanaged: boolean
  busy: boolean
  scanning: boolean
  adoptingUnmanagedId: string | null
  onAdopt: (agentId: string, unmanagedId: string) => void
  onRevoke: (packId: string, agentId: string) => void
  onApplyPack: (packId: string, agentId: string) => boolean | Promise<boolean>
  onScan: (agentId: string) => void
  onOpenSkillDetail: (skillId: string, fallback?: SkillDetailFallback | null) => void
}) {
  const { t } = useTranslation()
  const state = useSkillStoreV2()
  const [query, setQuery] = useState('')
  const [page, setPage] = useState(1)
  const [viewMode, setViewMode] = useState<AgentSkillViewMode>('cards')
  const [source, setSource] = useState<AgentSkillSource>('agent')
  const [status, setStatus] = useState<AgentSkillStatus>('managed')
  const [packFilter, setPackFilter] = useState<AgentSkillPackFilter>('all')
  const [selectedManagedIds, setSelectedManagedIds] = useState<Set<string>>(() => new Set())
  const [selectedUnmanagedIds, setSelectedUnmanagedIds] = useState<Set<string>>(() => new Set())
  const [managedSelectionMode, setManagedSelectionMode] = useState(false)
  const [unmanagedSelectionMode, setUnmanagedSelectionMode] = useState(false)
  const [installDialogOpen, setInstallDialogOpen] = useState(false)
  const [deletingIds, setDeletingIds] = useState<Set<string>>(() => new Set())
  const [deletingUnmanagedIds, setDeletingUnmanagedIds] = useState<Set<string>>(() => new Set())
  const [adoptingIds, setAdoptingIds] = useState<Set<string>>(() => new Set())
  const runtimeSelectionRevision = useRuntimeEnvironmentStore((runtime) => runtime.selectionRevision)
  const [managedDeleteReview, setManagedDeleteReview] = useState<AgentSkillReview<AgentDetail['skills'][number]> | null>(null)
  const [unmanagedBatchDeleteReview, setUnmanagedBatchDeleteReview] = useState<AgentSkillReview<UnmanagedItemDto> | null>(null)
  const [batchAdoptReview, setBatchAdoptReview] = useState<AgentSkillReview<UnmanagedItemDto> | null>(null)
  const [quickTakeoverReview, setQuickTakeoverReview] = useState<AgentSkillReview<UnmanagedItemDto> | null>(null)
  const [moveToPackReview, setMoveToPackReview] = useState<AgentSkillReview<AgentDetail['skills'][number]> | null>(null)
  const [unmanagedSingleDeleteReview, setUnmanagedSingleDeleteReview] = useState<AgentSkillReview<UnmanagedItemDto> | null>(null)
  const [deleteUnmanagedError, setDeleteUnmanagedError] = useState<string | null>(null)
  const reconciliationGenerationRef = useRef(0)
  const [confirmingPackApply, setConfirmingPackApply] = useState(false)
  const [packApplyProgress, setPackApplyProgress] = useState<PackApplyProgress | null>(null)
  const [localNotice, setLocalNotice] = useState<string | null>(null)
  const inheritedSkillCount = inheritedManagedSkills.length + inheritedUnmanagedSkills.length
  const inheritsSharedSkills = detail.inheritsSharedSkills ?? inheritedSkillCount > 0
  const activeManagedSkills = source === 'agent' ? detail.skills : inheritedManagedSkills
  const activeUnmanagedSkills = source === 'agent' ? unmanaged : inheritedUnmanagedSkills
  const capabilities = {
    addSkill: source === 'agent',
    managePackRail: source === 'agent',
    moveToPack: source === 'agent',
    quickTakeover: source === 'agent',
  }
  const q = query.trim().toLowerCase()
  const searchedManaged = useMemo(() => {
    if (!q) return activeManagedSkills
    return activeManagedSkills.filter((s) =>
      [
        s.skillId,
        s.targetPath,
        s.status,
        s.actualMode,
        ...s.claims.map((claim) => claim.packName || claim.claimType),
      ].filter(Boolean).join(' ').toLowerCase().includes(q),
    )
  }, [activeManagedSkills, q])
  const packFilterCounts = useMemo(() => {
    const pack = searchedManaged.filter(hasSkillPackClaim).length
    return { all: searchedManaged.length, pack, standalone: searchedManaged.length - pack }
  }, [searchedManaged])
  const filteredManaged = useMemo(() => {
    if (packFilter === 'all') return searchedManaged
    return searchedManaged.filter((skill) => packFilter === 'pack' ? hasSkillPackClaim(skill) : !hasSkillPackClaim(skill))
  }, [packFilter, searchedManaged])
  const filteredUnmanaged = useMemo(() => {
    if (!q) return activeUnmanagedSkills
    return activeUnmanagedSkills.filter((u) =>
      [u.inferredSkillId, u.path, u.reason, unmanagedReasonLabel(t, u.reason), unmanagedSourceLabel(t, u)]
        .filter(Boolean)
        .join(' ')
        .toLowerCase()
        .includes(q),
    )
  }, [activeUnmanagedSkills, q, t])
  const filteredReadOnly = useMemo(() => {
    if (!q) return readOnlySkills
    return readOnlySkills.filter((item) =>
      [item.inferredSkillId, item.path, item.reason, unmanagedReasonLabel(t, item.reason)]
        .filter(Boolean)
        .join(' ')
        .toLowerCase()
        .includes(q),
    )
  }, [q, readOnlySkills, t])
  const [pageResetKey, setPageResetKey] = useState(`${q}|${detail.id}|${source}|${status}|${packFilter}`)
  const currentResetKey = `${q}|${detail.id}|${source}|${status}|${packFilter}`
  if (pageResetKey !== currentResetKey) {
    setPageResetKey(currentResetKey)
    if (page !== 1) setPage(1)
  }
  const shownManaged = filteredManaged.slice(0, page * PAGE_SIZE)
  const shownUnmanaged = filteredUnmanaged.slice(0, page * PAGE_SIZE)
  const shownReadOnly = filteredReadOnly.slice(0, page * PAGE_SIZE)
  const canManageUnmanaged = filteredUnmanaged
  const quickTakeoverCandidates = useMemo(
    () => unmanaged.filter((item) => item.reason === 'same_name_as_center_skill'),
    [unmanaged],
  )
  const managedDeleting = deletingIds.size > 0
  const unmanagedDeleting = deletingUnmanagedIds.size > 0
  const unmanagedAdopting = adoptingIds.size > 0
  const actionBusy = busy || managedDeleting || unmanagedDeleting || unmanagedAdopting
  const collectionBusy = busy || unmanagedAdopting
  const moveToPackOptions = useMemo(
    () => packOptionsForMove(detail, state.packs),
    [detail, state.packs],
  )

  useEffect(() => {
    reconciliationGenerationRef.current += 1
    setManagedSelectionMode(false)
    setUnmanagedSelectionMode(false)
    setSelectedManagedIds(new Set())
    setSelectedUnmanagedIds(new Set())
    setManagedDeleteReview(null)
    setUnmanagedBatchDeleteReview(null)
    setBatchAdoptReview(null)
    setQuickTakeoverReview(null)
    setMoveToPackReview(null)
    setUnmanagedSingleDeleteReview(null)
    setDeleteUnmanagedError(null)
  }, [detail.id, packFilter, runtimeSelectionRevision, source, state.agentSelectionRevision, state.runtimeEnvironmentId, status])

  useEffect(() => {
    setLocalNotice(null)
  }, [detail.id, runtimeSelectionRevision, state.agentSelectionRevision])

  useEffect(() => {
    if (!inheritsSharedSkills && source === 'shared') {
      setSource('agent')
      setStatus('managed')
    }
  }, [inheritsSharedSkills, source])

  useEffect(() => {
    if (status === 'builtin' && (source === 'shared' || readOnlySkills.length === 0)) {
      setStatus('managed')
    }
    if (status === 'unmanaged' && source === 'agent' && !showUnmanaged) {
      setStatus('managed')
    }
  }, [readOnlySkills.length, showUnmanaged, source, status])

  useEffect(() => {
    if (!localNotice) return
    const timer = window.setTimeout(() => setLocalNotice(null), NOTICE_DISMISS_MS)
    return () => window.clearTimeout(timer)
  }, [localNotice])

  useEffect(() => {
    if (packApplyProgress?.state !== 'done') return
    const timer = window.setTimeout(() => setPackApplyProgress(null), PACK_PROGRESS_DONE_DISMISS_MS)
    return () => window.clearTimeout(timer)
  }, [packApplyProgress])

  const refreshAgentSkills = async () => {
    const { selectedEnvironmentId, selectionRevision } = useRuntimeEnvironmentStore.getState()
    const isCurrent = () => isRuntimeEnvironment(selectedEnvironmentId, selectionRevision)
    if (!isCurrent()) return false
    const nextUnmanaged = await skillApiV2.listUnmanaged()
    if (!isCurrent()) return false
    useSkillStoreV2.setState({ unmanaged: nextUnmanaged })
    await state.loadAgentDetail(detail.id, true)
    if (!isCurrent()) return false
    await state.loadOverview(true)
    return isCurrent()
  }

  const reconcileAgentSkills = (
    scope: AgentSkillScope,
    refreshError: 'deleteRefreshFailed' | 'installRefreshFailed',
  ) => {
    const { agentId, environmentId } = scope
    const generation = reconciliationGenerationRef.current + 1
    reconciliationGenerationRef.current = generation
    const isCurrent = () => reconciliationGenerationRef.current === generation && isCurrentAgentSkillScope(scope)
    void (async () => {
      let lastError: unknown = null
      for (let attempt = 0; attempt < 2; attempt += 1) {
        if (!isCurrent()) return
        try {
          const snapshot = await skillApiV2.refreshAgentSkillView(agentId)
          if (!isCurrent()) return
          useSkillStoreV2.getState().applyAgentSkillViewSnapshot(environmentId, agentId, snapshot)
          return
        } catch (error) {
          lastError = error
        }
      }
      if (isCurrent()) {
        state.setError(t(`skills.agentManagement.${refreshError}`, {
          error: skillErrorMessage(t, lastError),
        }))
      }
    })()
  }

  const syncAdoptedSkillsToPack = async (selection: BatchAdoptPackSelection, skillIds: string[], environmentId: string) => {
    const uniqueSkillIds = uniqueValues(skillIds)
    if (selection.kind === 'none' || uniqueSkillIds.length === 0) return null
    if (selection.kind === 'new') {
      const saved = await skillApiV2.upsertPack({
        id: '',
        name: selection.name.trim(),
        description: '',
        tags: [],
        skillIds: uniqueSkillIds,
      }, { environmentId })
      return { packName: saved.name, added: saved.members.length }
    }

    const existing = await skillApiV2.getPackDetail(selection.packId, environmentId)
    const existingIds = existing.members.map((member) => member.skillId)
    const merged = uniqueValues([...existingIds, ...uniqueSkillIds])
    if (merged.length === existingIds.length) {
      return { packName: existing.name, added: 0 }
    }
    const saved = await skillApiV2.upsertPack({
      id: existing.id,
      name: existing.name,
      description: existing.description,
      tags: existing.tags,
      skillIds: merged,
    }, { environmentId })
    return { packName: saved.name, added: merged.length - existingIds.length }
  }

  const createSkillReview = <T,>(items: T[]): AgentSkillReview<T> | null => {
    const scope = {
      agentId: detail.id,
      environmentId: state.runtimeEnvironmentId,
      runtimeSelectionRevision,
      agentSelectionRevision: state.agentSelectionRevision,
    }
    return isCurrentAgentSkillScope(scope) ? { ...scope, items } : null
  }

  const deleteManaged = async (review: AgentSkillReview<AgentDetail['skills'][number]>) => {
    const { items: targets, agentId, environmentId } = review
    if (targets.length === 0 || !isCurrentAgentSkillScope(review)) return
    const ids = targets.map((target) => target.id)
    setDeletingIds((current) => new Set([...current, ...ids]))
    setLocalNotice(`正在删除 ${targets.length} 个 Skill 分发...`)
    state.setError(null)
    try {
      const targetNames = new Map(targets.map((target) => [target.id, pathBasename(target.targetPath) || target.skillId]))
      const result = await skillApiV2.deleteSkillTargetDistributions(ids, environmentId)
      if (!isCurrentAgentSkillScope(review)) return
      const failed = result.failures.map((failure) => `${targetNames.get(failure.targetId) || failure.targetId}: ${failure.error}`)
      const failedIds = new Set(result.failures.map((failure) => failure.targetId))
      const deletedIds = ids.filter((id) => !failedIds.has(id))
      useSkillStoreV2.getState().removeAgentSkillItems(environmentId, agentId, deletedIds, [])
      setSelectedManagedIds(failedIds)
      setManagedSelectionMode(failedIds.size > 0)
      setLocalNotice(`已删除 ${result.deleted} 个 Skill 分发${failed.length ? `，${failed.length} 个失败` : ''}`)
      if (failed.length === 0) state.setError(null)
      if (failed.length > 0) state.setError(failed.slice(0, 3).join('\n'))
      if (deletedIds.length > 0) reconcileAgentSkills(review, 'deleteRefreshFailed')
    } catch (e) {
      if (isCurrentAgentSkillScope(review)) {
        state.setError(String(e))
      }
    } finally {
      setDeletingIds((current) => {
        const next = new Set(current)
        ids.forEach((id) => next.delete(id))
        return next
      })
    }
  }

  const adoptUnmanaged = async (review: AgentSkillReview<UnmanagedItemDto>, packSelection: BatchAdoptPackSelection) => {
    const { items, agentId, environmentId } = review
    const isCurrent = () => isCurrentAgentSkillScope(review)
    if (items.length === 0 || !isCurrent()) return
    const ids = items.map((item) => item.id)
    setAdoptingIds(new Set(ids))
    setLocalNotice(null)
    state.setError(null)
    try {
      let ok = 0
      let packResult: { packName: string; added: number } | null = null
      const adoptedSkillIds: string[] = []
      const requiresIndividualReview: string[] = []
      const failed: string[] = []
      const itemsById = new Map(items.map((item) => [item.id, item]))
      const result = await skillApiV2.executeAdoptBatch(items.map((item) => ({
        agentId: adoptOwnerAgentId(agentId, item),
        unmanagedId: item.id,
        option: defaultAgentDetailAdoptMode(item),
        renamedId: null,
      })), environmentId)
      for (const itemResult of result.items) {
        const item = itemsById.get(itemResult.unmanagedId)
        const name = item?.inferredSkillId || (item ? pathBasename(item.path) : '') || itemResult.unmanagedId
        if (itemResult.skillId !== null) {
          adoptedSkillIds.push(itemResult.skillId)
          ok += 1
        } else if (isAdoptOptionUnavailableError(itemResult.error)) {
          requiresIndividualReview.push(name)
        } else {
          failed.push(`${name}: ${skillErrorMessage(t, itemResult.error)}`)
        }
      }
      if (result.finalizationError) {
        failed.push(`批量刷新失败: ${skillErrorMessage(t, result.finalizationError)}`)
      }
      try {
        packResult = await syncAdoptedSkillsToPack(packSelection, adoptedSkillIds, environmentId)
      } catch (e) {
        failed.push(`技能包同步失败: ${skillErrorMessage(t, e)}`)
      }
      if (!isCurrent() || !(await refreshAgentSkills()) || !isCurrent()) return
      setSelectedUnmanagedIds(new Set())
      setUnmanagedSelectionMode(false)
      const packNotice = packResult
        ? t('skills.batchAdoptPack.packSynced', { count: packResult.added, pack: packResult.packName })
        : ''
      setLocalNotice(t('skills.batchAdoptPack.complete', {
        adopted: ok,
        review: requiresIndividualReview.length,
        failed: failed.length,
        packNotice,
      }))
      const messages: string[] = []
      if (requiresIndividualReview.length > 0) {
        messages.push(t('skills.batchAdoptPack.individualReviewRequired', {
          count: requiresIndividualReview.length,
          names: requiresIndividualReview.join(t('skills.batchAdoptPack.nameSeparator')),
        }))
      }
      if (failed.length > 0) messages.push(failed.slice(0, 3).join('\n'))
      state.setError(messages.length > 0 ? messages.join('\n') : null)
    } catch (e) {
      if (isCurrent()) state.setError(skillErrorMessage(t, e))
    } finally {
      setAdoptingIds(new Set())
    }
  }

  const takeoverExistingCenterSkills = async (review: AgentSkillReview<UnmanagedItemDto>) => {
    const { items, agentId, environmentId } = review
    const isCurrent = () => isCurrentAgentSkillScope(review)
    if (items.length === 0 || !isCurrent()) return
    const ids = items.map((item) => item.id)
    const names = new Map(items.map((item) => [
      item.id,
      item.inferredSkillId || pathBasename(item.path) || item.id,
    ]))
    setAdoptingIds(new Set(ids))
    setLocalNotice(t('skills.agentManagement.quickTakeover.running', { count: items.length }))
    state.setError(null)
    try {
      const result = await skillApiV2.takeoverCenterSkills(agentId, ids, environmentId)
      if (!isCurrent()) return
      const adopted = result.items.filter((item) => item.skillId !== null).length
      const failures = result.items
        .filter((item) => item.skillId === null)
        .map((item) => `${names.get(item.unmanagedId) || item.unmanagedId}: ${skillErrorMessage(t, item.error)}`)
      if (result.finalizationError) {
        failures.push(t('skills.agentManagement.quickTakeover.refreshFailed', {
          error: skillErrorMessage(t, result.finalizationError),
        }))
      }
      try {
        const snapshot = await skillApiV2.refreshAgentSkillView(agentId, environmentId)
        if (!isCurrent()) return
        useSkillStoreV2.getState().applyAgentSkillViewSnapshot(environmentId, agentId, snapshot)
      } catch (error) {
        if (!isCurrent()) return
        failures.push(t('skills.agentManagement.quickTakeover.refreshFailed', {
          error: skillErrorMessage(t, error),
        }))
      }
      setSelectedUnmanagedIds(new Set())
      setLocalNotice(t('skills.agentManagement.quickTakeover.complete', {
        adopted,
        failed: failures.length,
      }))
      state.setError(failures.length > 0 ? failures.slice(0, 3).join('\n') : null)
    } catch (error) {
      if (isCurrent()) {
        state.setError(skillErrorMessage(t, error))
        setLocalNotice(null)
      }
    } finally {
      setAdoptingIds(new Set())
    }
  }

  const deleteUnmanaged = async (review: AgentSkillReview<UnmanagedItemDto>) => {
    const { items, agentId, environmentId } = review
    if (items.length === 0 || !isCurrentAgentSkillScope(review)) return
    const itemNames = new Map(items.map((item) => [item.id, item.inferredSkillId || pathBasename(item.path) || item.id]))
    const itemIds = new Set(items.map((item) => item.id))
    setDeletingUnmanagedIds((current) => new Set([...current, ...itemIds]))
    setDeleteUnmanagedError(null)
    setLocalNotice(items.length === 1
      ? t('skills.agentManagement.unmanagedDelete.deleting', { name: itemNames.get(items[0].id) })
      : `正在删除 ${items.length} 个未管理 Skill...`)
    state.setError(null)

    const deletedIds = new Set<string>()
    const failed: string[] = []
    const failedIds = new Set<string>()
    const itemsByOwner = new Map<string, UnmanagedItemDto[]>()
    items.forEach((item) => {
      const owner = adoptOwnerAgentId(agentId, item)
      itemsByOwner.set(owner, [...(itemsByOwner.get(owner) || []), item])
    })
    try {
      for (const [owner, ownerItems] of itemsByOwner) {
        try {
          const result = await skillApiV2.deleteUnmanagedAgentSkills(owner, ownerItems.map((item) => item.id), environmentId)
          const ownerFailedIds = new Set(result.failures.map((failure) => failure.unmanagedId))
          ownerItems.forEach((item) => {
            if (ownerFailedIds.has(item.id)) failedIds.add(item.id)
            else deletedIds.add(item.id)
          })
          failed.push(...result.failures.map((failure) => `${itemNames.get(failure.unmanagedId) || failure.unmanagedId}: ${skillErrorMessage(t, failure.error)}`))
        } catch (e) {
          failed.push(`${owner}: ${skillErrorMessage(t, e)}`)
          ownerItems.forEach((item) => failedIds.add(item.id))
        }
      }
      if (!isCurrentAgentSkillScope(review)) return
      useSkillStoreV2.getState().removeAgentSkillItems(environmentId, agentId, [], [...deletedIds])
      setSelectedUnmanagedIds(failedIds)
      setUnmanagedSelectionMode(failedIds.size > 0)
      setLocalNotice(items.length === 1 && deletedIds.size === 1
        ? t('skills.agentManagement.unmanagedDelete.deleted', { name: itemNames.get(items[0].id) })
        : `已删除 ${deletedIds.size} 个未管理 Skill${failed.length ? `，${failed.length} 个失败` : ''}`)
      state.setError(failed.length > 0 ? failed.slice(0, 3).join('\n') : null)
      if (deletedIds.size > 0) reconcileAgentSkills(review, 'deleteRefreshFailed')
    } finally {
      setDeletingUnmanagedIds((current) => {
        const next = new Set(current)
        itemIds.forEach((id) => next.delete(id))
        return next
      })
    }
  }

  const toggleManaged = (targetId: string) => {
    setSelectedManagedIds((current) => toggleSetValue(current, targetId))
  }

  const toggleUnmanaged = (unmanagedId: string) => {
    setSelectedUnmanagedIds((current) => toggleSetValue(current, unmanagedId))
  }

  const selectedManaged = filteredManaged.filter((item) => selectedManagedIds.has(item.id))
  const selectedUnmanaged = filteredUnmanaged.filter((item) => selectedUnmanagedIds.has(item.id))
  const batchDeleteTargets = managedDeleteReview?.items
  const batchDeleteUnmanagedTargets = unmanagedBatchDeleteReview?.items
  const deleteUnmanagedTarget = unmanagedSingleDeleteReview?.items[0]
  const moveToPackTarget = moveToPackReview?.items[0]
  const deletingSharedManaged = batchDeleteTargets?.some(isSharedManagedSkill) ?? false
  const deletingSharedUnmanaged = batchDeleteUnmanagedTargets?.some(isSharedAgentsUnmanaged) ?? false
  const deletingSingleSharedUnmanaged = deleteUnmanagedTarget ? isSharedAgentsUnmanaged(deleteUnmanagedTarget) : false
  const applyPackFromRail = async (packId: string, agentId: string) => {
    const pack = detail.availablePacks.find((item) => item.id === packId)
    if (!pack) return false
    setConfirmingPackApply(true)
    setPackApplyProgress({
      packName: pack.name,
      agentName: detail.displayName,
      state: 'running',
      percent: 18,
      detail: pack.id === 'default' ? '准备应用中心库全部 Skills' : `准备应用 ${pack.memberCount} 个 Skill`,
    })
    state.setError(null)
    try {
      const applied = await Promise.resolve(onApplyPack(pack.id, agentId))
      if (!applied) {
        setPackApplyProgress(null)
        return false
      }
      setPackApplyProgress({
        packName: pack.name,
        agentName: detail.displayName,
        state: 'done',
        percent: 100,
        detail: '已完成',
      })
      return true
    } finally {
      setConfirmingPackApply(false)
    }
  }
  const finishInstallFromLibrary = (result: DistributionPreview) => {
    const scope = {
      agentId: detail.id,
      environmentId: state.runtimeEnvironmentId,
      runtimeSelectionRevision,
      agentSelectionRevision: state.agentSelectionRevision,
    }
    if (!isCurrentAgentSkillScope(scope)) return
    setInstallDialogOpen(false)
    setSource('agent')
    setStatus('managed')
    reconcileAgentSkills(scope, 'installRefreshFailed')
    const skipped = result.changes.filter((change) => change.action === 'skip').length
    if (skipped === 0) {
      setLocalNotice('Skill 已安装到当前 Agent')
      return
    }
    const applied = result.changes.length - skipped
    setLocalNotice(applied > 0
      ? t('skills.agentManagement.installWithSkipped', { applied, skipped })
      : t('skills.agentManagement.installAllSkipped'))
  }

  return (
    <div className="sm2__skills-tab">
      {inheritsSharedSkills && (
        <div
          className="sm2__view-toggle sm2__agent-skill-scope-tabs sm2__agent-skill-source-tabs"
          aria-label={t('skills.agentManagement.skillSource')}
        >
          <button
            className={source === 'agent' ? 'active' : ''}
            aria-pressed={source === 'agent'}
            onClick={() => setSource('agent')}
          >
            {t('skills.agentManagement.agentSkills')} {detail.skills.length + unmanaged.length + readOnlySkills.length}
          </button>
          <button
            className={source === 'shared' ? 'active' : ''}
            aria-pressed={source === 'shared'}
            onClick={() => {
              setSource('shared')
              if (status === 'builtin') setStatus('managed')
            }}
          >
            {t('skills.agentManagement.inheritedSkills')} {inheritedSkillCount}
          </button>
        </div>
      )}
      <div className="sm2__view-toggle sm2__agent-skill-scope-tabs" aria-label={t('skills.agentManagement.skillStatus')}>
        <button
          className={status === 'managed' ? 'active' : ''}
          aria-pressed={status === 'managed'}
          onClick={() => setStatus('managed')}
        >
          {t('skills.agentManagement.managedSkills')} {activeManagedSkills.length}
        </button>
        {(source === 'shared' || showUnmanaged) && (
          <button
            className={status === 'unmanaged' ? 'active' : ''}
            aria-pressed={status === 'unmanaged'}
            onClick={() => setStatus('unmanaged')}
          >
            {t('skills.agentManagement.unmanagedSkills')} {activeUnmanagedSkills.length}
          </button>
        )}
        {source === 'agent' && readOnlySkills.length > 0 && (
          <button
            className={status === 'builtin' ? 'active' : ''}
            aria-pressed={status === 'builtin'}
            onClick={() => setStatus('builtin')}
          >
            {t('skills.agentManagement.builtinSkills')} {readOnlySkills.length}
          </button>
        )}
      </div>
      {capabilities.managePackRail && status === 'managed' && (
        <AgentPackToggleRail
          detail={detail}
          busy={actionBusy || confirmingPackApply}
          onApplyPack={applyPackFromRail}
          onRevoke={onRevoke}
        />
      )}
      <div className="sm2__toolbar sm2__toolbar--inset sm2__toolbar--split">
        <input className="sm2__search" value={query} onChange={(e) => setQuery(e.target.value)} placeholder="搜索 Skill 名称 / 路径 / 来源 / 原因" />
        <div className="sm2__agent-skill-actions">
          {status === 'managed' && (
            <label className="sm2__agent-skill-pack-filter">
              <span>{t('skills.agentManagement.packFilter.label')}</span>
              <select
                className="sm2__select"
                value={packFilter}
                onChange={(event) => setPackFilter(event.target.value as AgentSkillPackFilter)}
              >
                <option value="all">{t('skills.agentManagement.packFilter.all')} ({packFilterCounts.all})</option>
                <option value="pack">{t('skills.agentManagement.packFilter.inPack')} ({packFilterCounts.pack})</option>
                <option value="standalone">{t('skills.agentManagement.packFilter.standalone')} ({packFilterCounts.standalone})</option>
              </select>
            </label>
          )}
          {status === 'managed' ? (
            <>
              {capabilities.addSkill && (
                <button className="sm2__btn sm2__btn--primary" disabled={actionBusy || state.skills.length === 0} onClick={() => setInstallDialogOpen(true)}>
                  新增SKILL
                </button>
              )}
              {managedSelectionMode ? (
              <>
                <span>{t('skills.agentManagement.actions.selected', { count: selectedManagedIds.size })}</span>
                <button className="sm2__btn" disabled={filteredManaged.length === 0 || actionBusy} onClick={() => setSelectedManagedIds(new Set(filteredManaged.map((item) => item.id)))}>
                  {t('skills.agentManagement.actions.selectCurrent')}
                </button>
                <button className="sm2__btn" disabled={selectedManagedIds.size === 0 || actionBusy} onClick={() => setSelectedManagedIds(new Set())}>
                  {t('skills.agentManagement.actions.clear')}
                </button>
                <ActionButton className="sm2__btn sm2__btn--danger" disabled={selectedManaged.length === 0 || actionBusy} busy={managedDeleting} busyLabel={t('skills.agentManagement.actions.deleting')} onClick={() => setManagedDeleteReview(createSkillReview(selectedManaged))}>
                  {t('skills.agentManagement.actions.batchDelete', { count: selectedManaged.length })}
                </ActionButton>
                <button className="sm2__btn sm2__btn--ghost" disabled={actionBusy} onClick={() => {
                  setSelectedManagedIds(new Set())
                  setManagedSelectionMode(false)
                }}>
                  {t('skills.agentManagement.actions.cancelSelection')}
                </button>
              </>
              ) : (
                <button className="sm2__btn" disabled={filteredManaged.length === 0 || actionBusy} onClick={() => setManagedSelectionMode(true)}>
                  {t('skills.agentManagement.actions.batchSelect')}
                </button>
              )}
            </>
          ) : status === 'unmanaged' ? (
            unmanagedSelectionMode ? (
              <>
                <span>{t('skills.agentManagement.actions.selected', { count: selectedUnmanagedIds.size })}</span>
                <button className="sm2__btn" disabled={canManageUnmanaged.length === 0 || actionBusy} onClick={() => setSelectedUnmanagedIds(new Set(canManageUnmanaged.map((item) => item.id)))}>
                  {t('skills.agentManagement.actions.selectCurrentAdoptable')}
                </button>
                <button className="sm2__btn" disabled={selectedUnmanagedIds.size === 0 || actionBusy} onClick={() => setSelectedUnmanagedIds(new Set())}>
                  {t('skills.agentManagement.actions.clear')}
                </button>
                <ActionButton className="sm2__btn sm2__btn--primary" disabled={selectedUnmanaged.length === 0 || actionBusy} busy={unmanagedAdopting} busyLabel={t('skills.agentManagement.actions.adopting')} onClick={() => setBatchAdoptReview(createSkillReview(selectedUnmanaged))}>
                  {t('skills.agentManagement.actions.adoptToCenter')}
                </ActionButton>
                <ActionButton className="sm2__btn sm2__btn--danger" disabled={selectedUnmanaged.length === 0 || actionBusy} busy={unmanagedDeleting} busyLabel={t('skills.agentManagement.actions.deleting')} onClick={() => setUnmanagedBatchDeleteReview(createSkillReview(selectedUnmanaged))}>
                  {t('skills.agentManagement.actions.batchDelete', { count: selectedUnmanaged.length })}
                </ActionButton>
                <button className="sm2__btn sm2__btn--ghost" disabled={actionBusy} onClick={() => {
                  setSelectedUnmanagedIds(new Set())
                  setUnmanagedSelectionMode(false)
                }}>
                  {t('skills.agentManagement.actions.cancelSelection')}
                </button>
              </>
            ) : (
              <>
                {capabilities.quickTakeover && (
                  <ActionButton
                    className="sm2__btn sm2__btn--primary"
                    disabled={quickTakeoverCandidates.length === 0 || actionBusy}
                    busy={unmanagedAdopting}
                    busyLabel={t('skills.agentManagement.quickTakeover.busy')}
                    onClick={() => setQuickTakeoverReview(createSkillReview(quickTakeoverCandidates))}
                  >
                    {t('skills.agentManagement.quickTakeover.action', { count: quickTakeoverCandidates.length })}
                  </ActionButton>
                )}
                <button className="sm2__btn" disabled={canManageUnmanaged.length === 0 || actionBusy} onClick={() => setUnmanagedSelectionMode(true)}>
                  {t('skills.agentManagement.actions.batchManage')}
                </button>
              </>
            )
          ) : null}
          <div className="sm2__view-toggle sm2__view-toggle--soft">
            <button className={viewMode === 'cards' ? 'active' : ''} onClick={() => setViewMode('cards')}>卡片</button>
            <button className={viewMode === 'list' ? 'active' : ''} onClick={() => setViewMode('list')}>列表</button>
          </div>
        </div>
      </div>
      <AgentToastStack
        notice={localNotice}
        onDismissNotice={() => setLocalNotice(null)}
        local
      />

      {source === 'shared' && inheritsSharedSkills && status !== 'builtin' && (
        <div className="sm2__notice sm2__notice--info">
          {t('skills.agentManagement.inheritedSkillsNotice', { agent: detail.displayName })}
        </div>
      )}

      {status === 'managed' && (
        <>
          <ManagedSkillCollection
            skills={shownManaged}
            mode={viewMode}
            selectable={managedSelectionMode}
            selectedIds={selectedManagedIds}
            deletingIds={deletingIds}
            busy={collectionBusy}
            emptyMessage={source === 'shared'
              ? t('skills.agentManagement.inheritedManagedNoResults')
              : q || packFilter !== 'all'
                ? t('skills.agentManagement.packFilter.noResults')
                : undefined}
            onToggle={toggleManaged}
            onDelete={(skill) => {
              const review = createSkillReview([skill])
              if (!review) return
              if (source === 'shared') setManagedDeleteReview(review)
              else void deleteManaged(review)
            }}
            onMoveToPack={capabilities.moveToPack && moveToPackOptions.length > 0
              ? (target) => setMoveToPackReview(createSkillReview([target]))
              : undefined}
            onOpenSkillDetail={onOpenSkillDetail}
          />
          {shownManaged.length < filteredManaged.length && (
            <button className="sm2__btn sm2__btn--ghost sm2__load-more" onClick={() => setPage((p) => p + 1)}>
              继续显示 {Math.min(PAGE_SIZE, filteredManaged.length - shownManaged.length)} 个
            </button>
          )}
        </>
      )}

      {status === 'unmanaged' && (source === 'shared' || showUnmanaged) && (
        <>
          {filteredUnmanaged.length === 0 ? (
            <div className="sm2__empty sm2__empty--compact sm2__unmanaged-empty">
              <span>
                {source === 'shared'
                  ? t('skills.agentManagement.inheritedUnmanagedNoResults')
                  : unmanaged.length === 0
                    ? '没有未管理 Skill。若刚手动安装过，可以重新扫描。'
                    : '没有匹配的未管理 Skill'}
              </span>
              {source === 'agent' && unmanaged.length === 0 && (
                <ActionButton className="sm2__btn" disabled={busy} onClick={() => onScan(detail.id)} busy={scanning} busyLabel="正在扫描">
                  {scanning ? '正在扫描' : '重新扫描此 Agent'}
                </ActionButton>
              )}
            </div>
          ) : (
            <>
              <UnmanagedSkillCollection
                skills={shownUnmanaged}
                mode={viewMode}
                agentId={source === 'shared' ? SHARED_SKILLS_AGENT_ID : detail.id}
                busy={collectionBusy}
                selectable={unmanagedSelectionMode}
                selectedIds={selectedUnmanagedIds}
                adoptingIds={adoptingIds}
                adoptingUnmanagedId={adoptingUnmanagedId}
                deletingIds={deletingUnmanagedIds}
                onToggle={toggleUnmanaged}
                onAdopt={onAdopt}
                onDelete={(item) => {
                  setDeleteUnmanagedError(null)
                  setUnmanagedSingleDeleteReview(createSkillReview([item]))
                }}
                onOpenSkillDetail={onOpenSkillDetail}
              />
              {shownUnmanaged.length < filteredUnmanaged.length && (
                <button className="sm2__btn sm2__btn--ghost sm2__load-more" onClick={() => setPage((p) => p + 1)}>
                  继续显示 {Math.min(PAGE_SIZE, filteredUnmanaged.length - shownUnmanaged.length)} 个
                </button>
              )}
            </>
          )}
        </>
      )}

      {source === 'agent' && status === 'builtin' && (
        <>
          <div className="sm2__notice sm2__notice--info">
            {t('skills.agentManagement.builtinSkillsNotice', {
              count: readOnlySkills.length,
              agent: detail.displayName,
            })}
          </div>
          {filteredReadOnly.length === 0 ? (
            <div className="sm2__empty sm2__empty--compact">
              {t('skills.agentManagement.builtinSkillsNoResults')}
            </div>
          ) : (
            <>
              <UnmanagedSkillCollection
                skills={shownReadOnly}
                mode={viewMode}
                agentId={detail.id}
                busy={collectionBusy}
                selectable={false}
                selectedIds={new Set<string>()}
                adoptingIds={adoptingIds}
                adoptingUnmanagedId={adoptingUnmanagedId}
                deletingIds={deletingUnmanagedIds}
                onToggle={toggleUnmanaged}
                onAdopt={onAdopt}
                onDelete={() => undefined}
                onOpenSkillDetail={onOpenSkillDetail}
              />
              {shownReadOnly.length < filteredReadOnly.length && (
                <button className="sm2__btn sm2__btn--ghost sm2__load-more" onClick={() => setPage((p) => p + 1)}>
                  继续显示 {Math.min(PAGE_SIZE, filteredReadOnly.length - shownReadOnly.length)} 个
                </button>
              )}
            </>
          )}
        </>
      )}

      {managedDeleteReview && batchDeleteTargets && isCurrentAgentSkillScope(managedDeleteReview) && (
        <PreviewDialog
          title={deletingSharedManaged
            ? t('skills.agentManagement.sharedDelete.managedTitle')
            : '确认批量删除 Skill？'}
          confirmLabel={deletingSharedManaged
            ? t('skills.agentManagement.sharedDelete.confirm')
            : '确认删除'}
          busyLabel={deletingSharedManaged
            ? t('skills.agentManagement.sharedDelete.busy')
            : '删除中'}
          destructive
          busy={managedDeleting}
          disabled={batchDeleteTargets.length === 0}
          onCancel={() => setManagedDeleteReview(null)}
          onConfirm={async () => {
            setManagedDeleteReview(null)
            await deleteManaged(managedDeleteReview)
          }}
        >
          {deletingSharedManaged ? (
            <>
              <p>{t('skills.agentManagement.sharedDelete.managedDescription', { count: batchDeleteTargets.length })}</p>
              <p>{t('skills.agentManagement.sharedDelete.managedPreserved')}</p>
            </>
          ) : (
            <p>{batchDeleteTargets.length}个SKILL 将从当前Agent直接删除，您后续仍旧可以从中心库安装</p>
          )}
        </PreviewDialog>
      )}
      {batchAdoptReview && isCurrentAgentSkillScope(batchAdoptReview) && (
        <BatchAdoptPackDialog
          items={batchAdoptReview.items}
          agentName={detail.displayName}
          packOptions={packOptionsForBatchAdopt(detail, state.packs)}
          busy={unmanagedAdopting}
          onCancel={() => setBatchAdoptReview(null)}
          onConfirm={async (selection) => {
            setBatchAdoptReview(null)
            await adoptUnmanaged(batchAdoptReview, selection)
          }}
        />
      )}
      {quickTakeoverReview && isCurrentAgentSkillScope(quickTakeoverReview) && (
        <PreviewDialog
          title={t('skills.agentManagement.quickTakeover.title', { count: quickTakeoverReview.items.length })}
          confirmLabel={t('skills.agentManagement.quickTakeover.confirm')}
          busyLabel={t('skills.agentManagement.quickTakeover.busy')}
          busy={unmanagedAdopting}
          disabled={quickTakeoverReview.items.length === 0}
          modalClassName="sm2__modal--adopt"
          onCancel={() => setQuickTakeoverReview(null)}
          onConfirm={async () => {
            await takeoverExistingCenterSkills(quickTakeoverReview)
            setQuickTakeoverReview((current) => current === quickTakeoverReview ? null : current)
          }}
        >
          <p>{t('skills.agentManagement.quickTakeover.description', {
            count: quickTakeoverReview.items.length,
            agent: detail.displayName,
          })}</p>
          <p>{t('skills.agentManagement.quickTakeover.preserved', {
            count: Math.max(0, unmanaged.length - quickTakeoverReview.items.length),
          })}</p>
        </PreviewDialog>
      )}
      {unmanagedBatchDeleteReview && batchDeleteUnmanagedTargets && isCurrentAgentSkillScope(unmanagedBatchDeleteReview) && (
        <PreviewDialog
          title={deletingSharedUnmanaged
            ? t('skills.agentManagement.sharedDelete.unmanagedTitle')
            : '确认批量删除未管理 Skill？'}
          confirmLabel={deletingSharedUnmanaged
            ? t('skills.agentManagement.sharedDelete.confirm')
            : '确认删除'}
          busyLabel={deletingSharedUnmanaged
            ? t('skills.agentManagement.sharedDelete.busy')
            : '删除中'}
          destructive
          busy={unmanagedDeleting}
          disabled={batchDeleteUnmanagedTargets.length === 0}
          onCancel={() => setUnmanagedBatchDeleteReview(null)}
          onConfirm={async () => {
            setUnmanagedBatchDeleteReview(null)
            await deleteUnmanaged(unmanagedBatchDeleteReview)
          }}
        >
          {deletingSharedUnmanaged ? (
            <>
              <p>{t('skills.agentManagement.sharedDelete.unmanagedDescription', { count: batchDeleteUnmanagedTargets.length })}</p>
              <p>{t('skills.agentManagement.sharedDelete.unmanagedPermanent')}</p>
            </>
          ) : (
            <>
              <p><strong>{batchDeleteUnmanagedTargets.length}</strong> 个未管理 Skill 将从当前 Agent 直接删除。</p>
              <p>这些 Skill 不会写入中心库，删除后无法从 AgentBro 恢复。</p>
            </>
          )}
        </PreviewDialog>
      )}
      {moveToPackReview && moveToPackTarget && isCurrentAgentSkillScope(moveToPackReview) && (
        <MoveDirectSkillToPackDialog
          target={moveToPackTarget}
          packs={moveToPackOptions}
          scope={moveToPackReview}
          onCancel={() => setMoveToPackReview(null)}
          onDone={async (result) => {
            if (!isCurrentAgentSkillScope(moveToPackReview)) return
            const { agentId, environmentId } = moveToPackReview
            const snapshot = await skillApiV2.refreshAgentSkillView(agentId, environmentId)
            if (!isCurrentAgentSkillScope(moveToPackReview)) return
            useSkillStoreV2.getState().applyAgentSkillViewSnapshot(environmentId, agentId, snapshot)
            setMoveToPackReview((current) => current === moveToPackReview ? null : current)
            setLocalNotice(t('skills.moveToPack.success', {
              skill: result.skillName,
              pack: result.packName,
            }))
          }}
        />
      )}
      {unmanagedSingleDeleteReview && deleteUnmanagedTarget && isCurrentAgentSkillScope(unmanagedSingleDeleteReview) && (
        <PreviewDialog
          title={deletingSingleSharedUnmanaged
            ? t('skills.agentManagement.sharedDelete.unmanagedTitle')
            : t('skills.agentManagement.unmanagedDelete.title', {
              name: deleteUnmanagedTarget.inferredSkillId || pathBasename(deleteUnmanagedTarget.path) || deleteUnmanagedTarget.id,
            })}
          confirmLabel={deletingSingleSharedUnmanaged
            ? t('skills.agentManagement.sharedDelete.confirm')
            : t('skills.agentManagement.unmanagedDelete.confirm')}
          busyLabel={deletingSingleSharedUnmanaged
            ? t('skills.agentManagement.sharedDelete.busy')
            : t('skills.agentManagement.unmanagedDelete.busy')}
          modalClassName="sm2__modal--unmanaged-delete"
          destructive
          busy={deletingUnmanagedIds.has(deleteUnmanagedTarget.id)}
          onCancel={() => {
            setDeleteUnmanagedError(null)
            setUnmanagedSingleDeleteReview(null)
          }}
          onConfirm={async () => {
            setDeleteUnmanagedError(null)
            setUnmanagedSingleDeleteReview(null)
            await deleteUnmanaged(unmanagedSingleDeleteReview)
          }}
        >
          <p>{deletingSingleSharedUnmanaged
            ? t('skills.agentManagement.sharedDelete.unmanagedDescription', { count: 1 })
            : t('skills.agentManagement.unmanagedDelete.description')}</p>
          {deletingSingleSharedUnmanaged && <p>{t('skills.agentManagement.sharedDelete.unmanagedPermanent')}</p>}
          <code>{deleteUnmanagedTarget.path}</code>
          {deleteUnmanagedError && <div className="sm2__error sm2__modal-inline-error">{deleteUnmanagedError}</div>}
        </PreviewDialog>
      )}
      {installDialogOpen && (
        <AgentSkillInstallDialog
          key={detail.id}
          agent={detail}
          skills={state.skills}
          defaultMode={state.settings?.defaultDistributeMode || 'link'}
          onClose={() => setInstallDialogOpen(false)}
          onDone={finishInstallFromLibrary}
        />
      )}
      {packApplyProgress && <PackApplyProgressToast progress={packApplyProgress} />}
    </div>
  )
}

function BatchAdoptPackDialog({
  items,
  agentName,
  packOptions,
  busy,
  onCancel,
  onConfirm,
}: {
  items: UnmanagedItemDto[]
  agentName: string
  packOptions: BatchAdoptPackOption[]
  busy: boolean
  onCancel: () => void
  onConfirm: (selection: BatchAdoptPackSelection) => Promise<void> | void
}) {
  const { t } = useTranslation()
  const { selectedEnvironmentId, isLocal, remoteHost } = useSelectedRuntimeEnvironment()
  const [mode, setMode] = useState<BatchAdoptPackSelection['kind']>('none')
  const [packId, setPackId] = useState(packOptions[0]?.id ?? '')
  const [newPackName, setNewPackName] = useState('')
  const [error, setError] = useState<string | null>(null)
  const visibleItems = items.slice(0, 6)
  const remaining = Math.max(0, items.length - visibleItems.length)
  const syncEnabled = mode !== 'none'
  const disabled = mode === 'existing'
    ? !packId
    : mode === 'new'
      ? !newPackName.trim()
      : false

  const setSyncEnabled = (enabled: boolean) => {
    if (!enabled) {
      setMode('none')
      return
    }
    if (packOptions.length > 0) {
      setMode('existing')
      if (!packId) setPackId(packOptions[0]?.id ?? '')
      return
    }
    setMode('new')
  }

  const execute = async () => {
    const selection: BatchAdoptPackSelection = mode === 'existing'
      ? { kind: 'existing', packId }
      : mode === 'new'
        ? { kind: 'new', name: newPackName.trim() }
        : { kind: 'none' }
    setError(null)
    try {
      await Promise.resolve(onConfirm(selection))
    } catch (e) {
      setError(String(e))
    }
  }

  return (
    <PreviewDialog
      title={t('skills.batchAdoptPack.title', { count: items.length })}
      confirmLabel={t('skills.batchAdoptPack.confirm')}
      cancelLabel={t('skills.cancel')}
      busy={busy}
      disabled={disabled}
      modalClassName="sm2__modal--adopt sm2__modal--batch-adopt-pack"
      onCancel={onCancel}
      onConfirm={execute}
    >
      <div className="sm2-adopt sm2-batch-adopt-pack">
        <p>{t('skills.runtimeEnvironment.currentLabel', {
          name: isLocal
            ? t(isWindowsPlatform() ? 'skills.runtimeEnvironment.localWindowsName' : 'skills.runtimeEnvironment.localName')
            : remoteHost?.name || selectedEnvironmentId,
        })}</p>
        <div className="sm2-adopt__summary">
          <div>
            <span>{t('skills.batchAdoptPack.agent')}</span>
            <strong>{agentName}</strong>
          </div>
          <div>
            <span>{t('skills.batchAdoptPack.skillCount')}</span>
            <strong>{items.length}</strong>
          </div>
          <div className="sm2-adopt__summary-path">
            <span>{t('skills.batchAdoptPack.summary')}</span>
            <code>{visibleItems.map((item) => item.inferredSkillId || pathBasename(item.path) || item.id).join(', ')}{remaining > 0 ? ` +${remaining}` : ''}</code>
          </div>
        </div>

        <div className="sm2-adopt__impact sm2-adopt__impact--warn">
          <strong>{t('skills.batchAdoptPack.strategyTitle')}</strong>
          <span>{t('skills.batchAdoptPack.strategyHint')}</span>
        </div>

        <section className="sm2-adopt__section">
          <div className="sm2-adopt__section-head">
            <h4>{t('skills.batchAdoptPack.syncQuestion')}</h4>
            <span>{t('skills.batchAdoptPack.syncHint')}</span>
          </div>
          <label className="sm2-batch-adopt-pack__toggle">
            <input
              type="checkbox"
              checked={syncEnabled}
              onChange={(event) => setSyncEnabled(event.currentTarget.checked)}
            />
            <span aria-hidden="true" />
            <div>
              <strong>{t('skills.batchAdoptPack.syncToggle')}</strong>
              <small>{syncEnabled ? t('skills.batchAdoptPack.syncEnabledHelp') : t('skills.batchAdoptPack.syncDisabledHelp')}</small>
            </div>
          </label>
        </section>

        {syncEnabled && (
          <div className="sm2-adopt__rename sm2-batch-adopt-pack__target">
            <div className="sm2__view-toggle sm2__view-toggle--soft" aria-label={t('skills.batchAdoptPack.targetMode')}>
              <button
                type="button"
                className={mode === 'existing' ? 'active' : ''}
                disabled={packOptions.length === 0}
                onClick={() => {
                  setMode('existing')
                  if (!packId) setPackId(packOptions[0]?.id ?? '')
                }}
              >
                {t('skills.batchAdoptPack.existingTitle')}
              </button>
              <button
                type="button"
                className={mode === 'new' ? 'active' : ''}
                onClick={() => setMode('new')}
              >
                {t('skills.batchAdoptPack.newTitle')}
              </button>
            </div>
            {mode === 'existing' && (
              <>
                <label htmlFor="sm2-batch-adopt-pack-existing">{t('skills.batchAdoptPack.targetPack')}</label>
                <select
                  id="sm2-batch-adopt-pack-existing"
                  value={packId}
                  onChange={(event) => setPackId(event.target.value)}
                >
                  {packOptions.map((pack) => (
                    <option key={pack.id} value={pack.id}>
                      {pack.name} ({pack.memberCount})
                    </option>
                  ))}
                </select>
                <span>{packOptions.length > 0 ? t('skills.batchAdoptPack.existingImpact') : t('skills.batchAdoptPack.noExistingPacks')}</span>
              </>
            )}
            {mode === 'new' && (
              <>
                <label htmlFor="sm2-batch-adopt-pack-new">{t('skills.batchAdoptPack.newPackName')}</label>
                <input
                  id="sm2-batch-adopt-pack-new"
                  value={newPackName}
                  onChange={(event) => setNewPackName(event.target.value)}
                  placeholder={t('skills.batchAdoptPack.newPackPlaceholder')}
                />
                <span>{t('skills.batchAdoptPack.newImpact')}</span>
              </>
            )}
          </div>
        )}

        {error && <div className="sm2__error" style={{ margin: 0 }}>{error}</div>}
      </div>
    </PreviewDialog>
  )
}

function MoveDirectSkillToPackDialog({
  target,
  packs,
  scope,
  onCancel,
  onDone,
}: {
  target: AgentDetail['skills'][number]
  packs: MoveToPackOption[]
  scope: AgentSkillScope
  onCancel: () => void
  onDone: (result: MoveDirectSkillToPackPreview) => Promise<void> | void
}) {
  const { t } = useTranslation()
  const [packId, setPackId] = useState(() => {
    const existingPackClaim = target.claims.find((claim) => (
      claim.claimType === 'pack'
      && claim.packId !== null
      && packs.some((pack) => pack.id === claim.packId)
    ))
    return existingPackClaim?.packId ?? packs[0]?.id ?? ''
  })
  const [loadedPreview, setPreview] = useState<MoveDirectSkillToPackPreview | null>(null)
  const [loading, setLoading] = useState(false)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const name = pathBasename(target.targetPath) || target.skillId
  const preview = loadedPreview?.targetId === target.id && loadedPreview.packId === packId ? loadedPreview : null

  useEffect(() => {
    if (!packId || !isCurrentAgentSkillScope(scope)) return
    let active = true
    const isCurrent = () => active && isCurrentAgentSkillScope(scope)
    setLoading(true)
    setPreview(null)
    setError(null)
    skillApiV2.previewMoveDirectSkillToPack(target.id, packId, scope.environmentId)
      .then((next) => {
        if (isCurrent()) setPreview(next)
      })
      .catch((nextError) => {
        if (isCurrent()) setError(skillErrorMessage(t, nextError))
      })
      .finally(() => {
        if (isCurrent()) setLoading(false)
      })
    return () => {
      active = false
    }
  }, [packId, scope, t, target.id])

  const selectedPack = packs.find((pack) => pack.id === packId)

  const execute = async () => {
    if (!preview || loading || !isCurrentAgentSkillScope(scope)) return
    setBusy(true)
    setError(null)
    try {
      const result = await skillApiV2.moveDirectSkillToPack(preview.targetId, preview.packId, [], scope.environmentId)
      await onDone(result)
    } catch (nextError) {
      if (isCurrentAgentSkillScope(scope)) setError(skillErrorMessage(t, nextError))
    } finally {
      setBusy(false)
    }
  }

  return (
    <PreviewDialog
      title={t('skills.moveToPack.title')}
      confirmLabel={t('skills.moveToPack.confirm')}
      busyLabel={t('skills.moveToPack.moving')}
      cancelLabel={t('skills.cancel')}
      busy={busy}
      disabled={loading || !preview}
      modalClassName="sm2__modal--move-to-pack sm2__modal--light-surface"
      onCancel={onCancel}
      onConfirm={execute}
    >
      <div className="sm2-move-to-pack">
        <div className="sm2-move-to-pack__subject">
          <div className="sm2__agent-skill-icon">{initials(name)}</div>
          <div>
            <span>{t('skills.moveToPack.skill')}</span>
            <strong>{name}</strong>
            <code>{target.targetPath}</code>
          </div>
          <span className="sm2__tag sm2__tag--ready">{t('skills.claim.direct')}</span>
        </div>

        <label className="sm2-move-to-pack__select" htmlFor="sm2-move-to-pack-select">
          <span>{t('skills.moveToPack.targetPack')}</span>
          <select
            id="sm2-move-to-pack-select"
            value={packId}
            disabled={busy}
            onChange={(event) => setPackId(event.target.value)}
          >
            {packs.map((pack) => (
              <option key={pack.id} value={pack.id}>
                {pack.name} · {t('skills.moveToPack.memberCount', { count: pack.memberCount })} · {pack.applied ? t('skills.moveToPack.applied') : t('skills.moveToPack.notApplied')}
              </option>
            ))}
          </select>
          {selectedPack?.description && <small>{selectedPack.description}</small>}
          {selectedPack?.isDefault && <small>{t('skills.moveToPack.defaultPackHint')}</small>}
        </label>

        {loading && <div className="sm2-move-to-pack__loading">{t('skills.moveToPack.previewing')}</div>}

        {preview && (
          <section className="sm2-move-to-pack__impact" aria-label={t('skills.moveToPack.impact')}>
            <h4>{t('skills.moveToPack.impact')}</h4>
            <div className="sm2-move-to-pack__impact-row">
              <span>1</span>
              <div>
                <strong>{preview.willAddToPack ? t('skills.moveToPack.addMembershipTitle') : t('skills.moveToPack.keepMembershipTitle')}</strong>
                <small>{preview.willAddToPack
                  ? t('skills.moveToPack.addMembership', { skill: preview.skillName, pack: preview.packName })
                  : t('skills.moveToPack.keepMembership', { skill: preview.skillName, pack: preview.packName })}</small>
              </div>
            </div>
            <div className="sm2-move-to-pack__impact-row">
              <span>2</span>
              <div>
                <strong>{t('skills.moveToPack.keepOtherMembersTitle')}</strong>
                <small>{t('skills.moveToPack.keepOtherMembers', {
                  pack: preview.packName,
                  count: preview.otherMemberCount,
                })}</small>
              </div>
            </div>
            <div className="sm2-move-to-pack__impact-row sm2-move-to-pack__impact-row--final">
              <span>3</span>
              <div>
                <strong>{t('skills.moveToPack.removeDirectTitle')}</strong>
                <small>{t('skills.moveToPack.removeDirect', { skill: preview.skillName, agent: preview.displayName })}</small>
              </div>
            </div>
          </section>
        )}

        {error && <div className="sm2__error" style={{ margin: 0 }}>{error}</div>}
      </div>
    </PreviewDialog>
  )
}

function PackApplyProgressToast({ progress }: { progress: PackApplyProgress }) {
  return (
    <div
      className={`sm2__pack-apply-progress sm2__pack-apply-progress--floating${progress.state === 'done' ? ' sm2__pack-apply-progress--done' : ''}`}
      role="status"
      aria-label="技能包应用进度"
      aria-live="polite"
    >
      <div className="sm2__pack-apply-progress-main">
        <span>{progress.state === 'done' ? '已应用' : '正在应用'}</span>
        <strong>{progress.packName}</strong>
      </div>
      <div className="sm2__pack-apply-progress-sub">
        <span>{progress.agentName}</span>
        <span>{progress.detail}</span>
      </div>
      <div
        className="sm2__pack-apply-progress-bar"
        role="progressbar"
        aria-label="技能包应用进度条"
        aria-valuemin={0}
        aria-valuemax={100}
        aria-valuenow={progress.percent}
        style={{ '--sm2-pack-apply-progress': `${progress.percent}%` } as CSSProperties}
      >
        <span />
      </div>
    </div>
  )
}

function PackApplyConflictDialog({
  dialog,
  busy,
  onCancel,
  onExecute,
}: {
  dialog: PackApplyConflictDialogState
  busy: boolean
  onCancel: () => void
  onExecute: (decisions: DistributionBlockerDecision[]) => Promise<void>
}) {
  const { t } = useTranslation()
  const [blockerDecisions, setBlockerDecisions] = useState<Record<string, PackBlockerDecision>>({})
  const [error, setError] = useState<string | null>(null)
  const unresolvedBlockers = dialog.preview.blockers.filter((blocker) => !blockerDecisions[installBlockerKey(blocker)]).length

  const execute = async () => {
    const payload = dialog.preview.blockers
      .map((blocker) => {
        const action = blockerDecisions[installBlockerKey(blocker)]
        return action ? { skillId: blocker.skillId, agentId: blocker.agentId, action } : null
      })
      .filter((item): item is DistributionBlockerDecision => Boolean(item))
    try {
      await onExecute(payload)
    } catch (e) {
      setError(String(e))
    }
  }

  return (
    <PreviewDialog
      title={`应用「${dialog.packName}」`}
      confirmLabel={dialog.preview.blockers.length > 0 ? '按选择执行' : '执行应用'}
      cancelLabel="取消"
      busy={busy}
      disabled={unresolvedBlockers > 0}
      modalClassName="sm2__modal--agent-install sm2__modal--light-surface"
      onCancel={onCancel}
      onConfirm={execute}
    >
      <div className="sm2-agent-install">
        <div className="sm2-agent-install__target">
          <span>目标：</span>
          <strong>{dialog.agentName}</strong>
          <em>{dialog.preview.skillIds.length} 个 Skill · {skillModeLabel(t, dialog.mode)}</em>
        </div>
        <div className="sm2-agent-install__preview-list">
          {dialog.preview.changes.map((change) => (
            <div key={`${change.skillId}-${change.agentId}`} className="sm2-agent-install__preview-row">
              <span className="sm2__tag sm2__tag--ok">
                {change.action === 'create' ? '新增' : change.action === 'reinstall' ? '重装' : change.action === 'convert' ? '转换' : change.action}
              </span>
              <div>
                <strong>{change.skillId}</strong>
                <code>{change.targetPath}</code>
              </div>
            </div>
          ))}
          {dialog.preview.blockers.map((blocker) => {
            const key = installBlockerKey(blocker)
            const decision = blockerDecisions[key]
            const managedCopyBlocker = isManagedCopyBlocker(blocker)
            return (
              <div key={key} className="sm2-agent-install__preview-row sm2-agent-install__preview-row--blocked">
                <span className="sm2__tag sm2__tag--conflict">阻止</span>
                <div>
                  <strong>{blocker.skillId}</strong>
                  <span>{distributionBlockerReason(t, blocker)}</span>
                  {blocker.existingPath && (
                    <div className="sm2-distribute__path-row" style={{ marginTop: 8 }}>
                      <code>{blocker.existingPath}</code>
                      <SkillPathButton path={blocker.existingPath} className="sm2__btn sm2__btn--ghost">
                        打开
                      </SkillPathButton>
                    </div>
                  )}
                  <div className="sm2-agent-install__decision-row">
                    {blocker.existingPath && (
                      <button
                        type="button"
                        className={`sm2__btn${decision === 'overwrite' ? ' sm2__btn--active' : ''}`}
                        onClick={() => setBlockerDecisions((current) => ({ ...current, [key]: 'overwrite' }))}
                      >
                        {managedCopyBlocker ? '以中心库为准' : '覆盖安装'}
                      </button>
                    )}
                    {managedCopyBlocker && (
                      <button
                        type="button"
                        className={`sm2__btn${decision === 'agent_over_center' ? ' sm2__btn--active' : ''}`}
                        onClick={() => setBlockerDecisions((current) => ({ ...current, [key]: 'agent_over_center' }))}
                      >
                        以 Agent 为准
                      </button>
                    )}
                    <button
                      type="button"
                      className={`sm2__btn${decision === 'skip' ? ' sm2__btn--active' : ''}`}
                      onClick={() => setBlockerDecisions((current) => ({ ...current, [key]: 'skip' }))}
                    >
                      忽略此目标
                    </button>
                  </div>
                </div>
              </div>
            )
          })}
        </div>
        {dialog.preview.blockers.length > 0 && (
          <p className="sm2-distribute__blocked-note">
            请选择每个阻止项的处理方式。覆盖安装会用中心库版本替换当前 Agent 中同名未管理 Skill。
          </p>
        )}
        {error && <div className="sm2__error" style={{ margin: 0 }}>{error}</div>}
      </div>
    </PreviewDialog>
  )
}

function AgentPackToggleRail({
  detail,
  busy,
  onApplyPack,
  onRevoke,
}: {
  detail: AgentDetail
  busy: boolean
  onApplyPack: (packId: string, agentId: string) => boolean | Promise<boolean>
  onRevoke: (packId: string, agentId: string) => void
}) {
  const appliedById = new Map(detail.appliedPacks.map((pack) => [pack.packId, pack]))
  const availableRows = detail.availablePacks.map((pack) => ({
    id: pack.id,
    name: pack.name,
    memberCount: pack.memberCount,
    applied: appliedById.has(pack.id),
    isDefault: pack.id === 'default',
  }))
  const appliedOnlyRows = detail.appliedPacks
    .filter((pack) => !availableRows.some((item) => item.id === pack.packId))
    .map((pack) => ({
      id: pack.packId,
      name: pack.packName,
      memberCount: pack.memberCount,
      applied: true,
      isDefault: pack.packId === 'default',
    }))
  const rows = [...availableRows, ...appliedOnlyRows].sort((left, right) => {
    if (left.isDefault !== right.isDefault) return left.isDefault ? -1 : 1
    if (left.applied !== right.applied) return left.applied ? -1 : 1
    return 0
  })
  const appliedCount = rows.filter((pack) => pack.applied).length

  if (rows.length === 0) return null

  return (
    <section className="sm2__agent-pack-rail" aria-label="技能包应用">
      <div className="sm2__agent-pack-rail-head">
        <div className="sm2__agent-pack-rail-title">
          <span className="sm2__agent-pack-rail-mark" aria-hidden="true">
            <i />
            <i />
            <i />
            <i />
          </span>
          <div>
            <strong>技能包</strong>
            <span>选择一组能力快速应用，再次点击即可取消</span>
          </div>
        </div>
        <div className="sm2__agent-pack-rail-summary" aria-label={`已应用 ${appliedCount} 个，共 ${rows.length} 个技能包`}>
          <strong>{appliedCount}</strong>
          <span>/ {rows.length} 已应用</span>
        </div>
      </div>
      <div className="sm2__agent-pack-toggles">
        {rows.map((pack) => (
          <button
            key={pack.id}
            type="button"
            className={`sm2__agent-pack-toggle${pack.applied ? ' sm2__agent-pack-toggle--applied' : ''}${pack.isDefault ? ' sm2__agent-pack-toggle--default' : ''}`}
            disabled={busy || (!pack.applied && pack.memberCount === 0)}
            aria-pressed={pack.applied}
            aria-label={`${pack.applied ? '取消应用' : '应用'} ${pack.name}`}
            title={pack.name}
            onClick={() => pack.applied ? onRevoke(pack.id, detail.id) : onApplyPack(pack.id, detail.id)}
          >
            <span className="sm2__agent-pack-toggle-mark" aria-hidden="true">{pack.applied ? '✓' : '+'}</span>
            <span className="sm2__agent-pack-toggle-main">
              <strong>{pack.name}</strong>
              <span>{pack.isDefault ? `中心库全量 · ${pack.memberCount} 个 Skill` : `${pack.memberCount} 个 Skill`}</span>
            </span>
            <span className="sm2__agent-pack-toggle-state" aria-hidden="true">
              {pack.applied ? '已应用' : '应用'}
              <i>{pack.applied ? '×' : '→'}</i>
            </span>
          </button>
        ))}
      </div>
    </section>
  )
}

type AgentSkillInstallReview = {
  preview: DistributionPreview
  runtimeId: string
  runtimeRevision: number
}

function AgentSkillInstallDialog({
  agent,
  skills,
  defaultMode,
  onClose,
  onDone,
}: {
  agent: AgentDetail
  skills: SkillSummary[]
  defaultMode: 'link' | 'copy'
  onClose: () => void
  onDone: (result: DistributionPreview) => void
}) {
  const { t } = useTranslation()
  const [scope, setScope] = useState<AgentLibraryScope>('uninstalled')
  const [query, setQuery] = useState('')
  const [source, setSource] = useState('')
  const [mode, setMode] = useState<'link' | 'copy'>(defaultMode)
  const [selectedIds, setSelectedIds] = useState<Set<string>>(() => new Set())
  const [review, setReview] = useState<AgentSkillInstallReview | null>(null)
  const [blockerDecisions, setBlockerDecisions] = useState<Record<string, InstallBlockerDecision>>({})
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const previewRequest = useRef(0)
  const preview = review?.preview
  const sources = useMemo(
    () => Array.from(new Set(skills.map((skill) => skill.sourceType).filter(Boolean))).sort(),
    [skills],
  )
  const counts = useMemo(() => {
    let installed = 0
    for (const skill of skills) {
      if (skillInstalledOnAgent(skill, agent.id)) installed += 1
    }
    return { installed, uninstalled: skills.length - installed, all: skills.length }
  }, [agent.id, skills])
  const filteredSkills = useMemo(() => {
    const q = query.trim().toLowerCase()
    return skills.filter((skill) => {
      const installed = skillInstalledOnAgent(skill, agent.id)
      if (scope === 'installed' && !installed) return false
      if (scope === 'uninstalled' && installed) return false
      if (source && skill.sourceType !== source) return false
      if (!q) return true
      const haystack = [
        skill.id,
        skill.name,
        skill.description,
        skill.sourceType,
        skillSourceTypeLabel(t, skill.sourceType),
        skill.sourceUri,
        skill.skillType,
      ].filter(Boolean).join(' ').toLowerCase()
      return haystack.includes(q)
    })
  }, [agent.id, query, scope, skills, source, t])
  const selectedSkills = useMemo(
    () => skills.filter((skill) => selectedIds.has(skill.id)),
    [selectedIds, skills],
  )
  const unresolvedBlockers = preview?.blockers.filter((blocker) => !blockerDecisions[installBlockerKey(blocker)]).length ?? 0

  useEffect(() => {
    setSelectedIds((current) => {
      const known = new Set(skills.map((skill) => skill.id))
      const next = new Set(Array.from(current).filter((id) => known.has(id)))
      return next.size === current.size ? current : next
    })
  }, [skills])

  const resetPreview = () => {
    previewRequest.current += 1
    setReview(null)
    setBlockerDecisions({})
    setBusy(false)
    setError(null)
  }

  const toggleSkill = (skillId: string) => {
    resetPreview()
    setSelectedIds((current) => toggleSetValue(current, skillId))
  }

  const selectVisible = () => {
    resetPreview()
    setSelectedIds((current) => {
      const next = new Set(current)
      for (const skill of filteredSkills) next.add(skill.id)
      return next
    })
  }

  const changeMode = (nextMode: 'link' | 'copy') => {
    if (nextMode === mode) return
    resetPreview()
    setMode(nextMode)
  }

  const runPreview = async () => {
    if (busy || selectedSkills.length === 0) return
    const { selectedEnvironmentId, selectionRevision } = useRuntimeEnvironmentStore.getState()
    if (!isRuntimeEnvironment(selectedEnvironmentId, selectionRevision)) return
    const requestId = ++previewRequest.current
    const isCurrent = () => requestId === previewRequest.current && isRuntimeEnvironment(selectedEnvironmentId, selectionRevision)
    setBusy(true)
    setError(null)
    try {
      const nextPreview = await skillApiV2.previewDistribute(selectedSkills.map((skill) => skill.id), [agent.id], mode)
      if (isCurrent()) {
        setReview({ preview: nextPreview, runtimeId: selectedEnvironmentId, runtimeRevision: selectionRevision })
      }
    } catch (e) {
      if (isCurrent()) setError(String(e))
    } finally {
      if (requestId === previewRequest.current) setBusy(false)
    }
  }

  const execute = async () => {
    if (!review || busy) return
    const { preview, runtimeId, runtimeRevision } = review
    if (!isRuntimeEnvironment(runtimeId, runtimeRevision)) {
      resetPreview()
      return
    }
    setBusy(true)
    setError(null)
    try {
      const blockerDecisionsPayload = preview.blockers
        .map((blocker) => {
          const action = blockerDecisions[installBlockerKey(blocker)]
          return action ? { skillId: blocker.skillId, agentId: blocker.agentId, action } : null
        })
        .filter((item): item is { skillId: string; agentId: string; action: InstallBlockerDecision } => Boolean(item))
      const result = await skillApiV2.executeDistribute({ ...preview, blockerDecisions: blockerDecisionsPayload })
      if (isRuntimeEnvironment(runtimeId, runtimeRevision)) onDone(result)
    } catch (e) {
      if (isRuntimeEnvironment(runtimeId, runtimeRevision)) setError(String(e))
    } finally {
      setBusy(false)
    }
  }

  if (preview) {
    return (
      <PreviewDialog
        title="确认安装 Skill"
        confirmLabel={preview.blockers.length > 0 ? '按选择执行' : '执行分发'}
        cancelLabel="返回选择"
        busy={busy}
        disabled={unresolvedBlockers > 0}
        modalClassName="sm2__modal--agent-install sm2__modal--light-surface"
        onCancel={() => { if (!busy) resetPreview() }}
        onConfirm={execute}
      >
        <div className="sm2-agent-install">
          <div className="sm2-agent-install__target">
            <span>目标：</span>
            <strong>{agent.displayName}</strong>
            <em>{preview.skillIds.length} 个 Skill · {skillModeLabel(t, preview.requestedMode)}</em>
          </div>
          <div className="sm2-agent-install__preview-list">
            {preview.changes.map((change) => (
              <div key={`${change.skillId}-${change.agentId}`} className="sm2-agent-install__preview-row">
                <span className="sm2__tag sm2__tag--ok">
                  {change.action === 'create' ? '新增' : change.action === 'reinstall' ? '重装' : change.action === 'convert' ? '转换' : change.action}
                </span>
                <div>
                  <strong>{skills.find((skill) => skill.id === change.skillId)?.name ?? change.skillId}</strong>
                  <code>{change.targetPath}</code>
                </div>
              </div>
            ))}
            {preview.blockers.map((blocker) => {
              const key = installBlockerKey(blocker)
              const decision = blockerDecisions[key]
              return (
                <div key={key} className="sm2-agent-install__preview-row sm2-agent-install__preview-row--blocked">
                  <span className="sm2__tag sm2__tag--conflict">阻止</span>
                  <div>
                    <strong>{skills.find((skill) => skill.id === blocker.skillId)?.name ?? blocker.skillId}</strong>
                    <span>{distributionBlockerReason(t, blocker)}</span>
                    {blocker.existingPath && <code>{blocker.existingPath}</code>}
                    <div className="sm2-agent-install__decision-row">
                      {blocker.existingPath && (
                        <button
                          type="button"
                          className={`sm2__btn${decision === 'overwrite' ? ' sm2__btn--active' : ''}`}
                          onClick={() => setBlockerDecisions((current) => ({ ...current, [key]: 'overwrite' }))}
                        >
                          覆盖安装
                        </button>
                      )}
                      <button
                        type="button"
                        className={`sm2__btn${decision === 'skip' ? ' sm2__btn--active' : ''}`}
                        onClick={() => setBlockerDecisions((current) => ({ ...current, [key]: 'skip' }))}
                      >
                        忽略此目标
                      </button>
                    </div>
                  </div>
                </div>
              )
            })}
          </div>
          {error && <div className="sm2__error" style={{ margin: 0 }}>{error}</div>}
        </div>
      </PreviewDialog>
    )
  }

  return (
    <PreviewDialog
      title="从技能库添加"
      confirmLabel={`添加 ${selectedIds.size} 个 Skill`}
      busy={busy}
      disabled={selectedIds.size === 0}
      modalClassName="sm2__modal--agent-install sm2__modal--light-surface"
      onCancel={onClose}
      onConfirm={runPreview}
    >
      <div className="sm2-agent-install">
        <div className="sm2-agent-install__target">
          <span>目标：</span>
          <AgentIconBadge iconKey={agent.iconKey} title={agent.displayName} size={24} />
          <strong>{agent.displayName}</strong>
          <em>{skillModeLabel(t, mode)}</em>
        </div>
        <div className="sm2-agent-install__search">
          <span className="sm2__filter-icon">⌕</span>
          <input
            className="sm2__search sm2__search--quiet"
            value={query}
            onChange={(event) => setQuery(event.target.value)}
            placeholder="搜索技能库..."
          />
        </div>
        <div className="sm2-agent-install__filters">
          <span>状态</span>
          <div className="sm2__view-toggle sm2__view-toggle--soft">
            <button className={scope === 'uninstalled' ? 'active' : ''} onClick={() => setScope('uninstalled')}>未安装 {counts.uninstalled}</button>
            <button className={scope === 'installed' ? 'active' : ''} onClick={() => setScope('installed')}>已安装 {counts.installed}</button>
            <button className={scope === 'all' ? 'active' : ''} onClick={() => setScope('all')}>全部 {counts.all}</button>
          </div>
        </div>
        <div className="sm2-agent-install__filters">
          <span>标签</span>
          <div className="sm2-agent-install__chips">
            <button className={`sm2__source-chip${source === '' ? ' sm2__source-chip--active' : ''}`} onClick={() => setSource('')}>
              全部标签
            </button>
            {sources.map((item) => (
              <button
                key={item}
                className={`sm2__source-chip${source === item ? ' sm2__source-chip--active' : ''}`}
                onClick={() => setSource(item)}
              >
                {skillSourceTypeLabel(t, item)}
              </button>
            ))}
          </div>
        </div>
        <div className="sm2-agent-install__filters">
          <span>安装方式</span>
          <div className="sm2__view-toggle sm2__view-toggle--soft">
            <button className={mode === 'link' ? 'active' : ''} onClick={() => changeMode('link')}>{skillModeLabel(t, 'link')}</button>
            <button className={mode === 'copy' ? 'active' : ''} onClick={() => changeMode('copy')}>{skillModeLabel(t, 'copy')}</button>
          </div>
        </div>
        <div className="sm2-agent-install__bulk">
          <span>已选择 {selectedIds.size} 个</span>
          <button className="sm2__btn sm2__btn--ghost" disabled={filteredSkills.length === 0} onClick={selectVisible}>
            选择当前
          </button>
          <button className="sm2__btn sm2__btn--ghost" disabled={selectedIds.size === 0} onClick={() => {
            resetPreview()
            setSelectedIds(new Set())
          }}>
            清空
          </button>
        </div>
        <div className="sm2-agent-install__list">
          {filteredSkills.length === 0 ? (
            <div className="sm2__empty sm2__empty--compact">没有匹配的 Skill</div>
          ) : (
            filteredSkills.map((skill) => {
              const installedRef = skill.installedAgents.find((ref) => ref.agentId === agent.id)
              const checked = selectedIds.has(skill.id)
              return (
                <label key={skill.id} className={`sm2-agent-install__row${checked ? ' sm2-agent-install__row--selected' : ''}${installedRef ? ' sm2-agent-install__row--installed' : ''}`}>
                  <input
                    type="checkbox"
                    aria-label={`选择 ${skill.name}`}
                    checked={checked}
                    onChange={() => toggleSkill(skill.id)}
                  />
                  <span className="sm2-agent-install__check" aria-hidden="true">{checked ? '✓' : ''}</span>
                  <div className="sm2-agent-install__row-main">
                    <strong>{skill.name}</strong>
                    <span>{skill.description || skill.id}</span>
                  </div>
                  <span className="sm2-agent-install__source">{skillSourceTypeLabel(t, skill.sourceType)}</span>
                  <span className={`sm2__tag sm2__tag--${installedRef ? 'ok' : 'unmanaged'}`}>
                    {installedRef ? '已添加' : '未安装'}
                  </span>
                </label>
              )
            })
          )}
        </div>
        {error && <div className="sm2__error" style={{ margin: 0 }}>{error}</div>}
      </div>
    </PreviewDialog>
  )
}

type AgentSkillItemProps = {
  name: string
  description: string
  path: string
  pathTitle?: string
  status?: ReactNode
  metadata?: ReactNode
  actions?: ReactNode
  selectable?: boolean
  selected?: boolean
  selectionLabel?: string
  selectionDisabled?: boolean
  deleting?: boolean
  adopting?: boolean
  unmanaged?: boolean
  onToggle?: () => void
  onOpen: () => void
}

function AgentSkillCard({
  name,
  description,
  path,
  pathTitle,
  status,
  metadata,
  actions,
  selectable = false,
  selected = false,
  selectionLabel,
  selectionDisabled = false,
  deleting = false,
  adopting = false,
  unmanaged = false,
  onToggle,
  onOpen,
}: AgentSkillItemProps) {
  const className = [
    'sm2__agent-skill-card',
    'sm2__agent-skill-card--clickable',
    selected && 'sm2__agent-skill-card--selected',
    deleting && 'sm2__agent-skill-card--deleting',
    adopting && 'sm2__agent-skill-card--adopting',
    unmanaged && 'sm2__agent-skill-card--unmanaged',
  ].filter(Boolean).join(' ')
  return (
    <article
      className={className}
      role="button"
      tabIndex={0}
      aria-busy={deleting || adopting || undefined}
      onClick={onOpen}
      onKeyDown={(event) => {
        if (event.target === event.currentTarget && (event.key === 'Enter' || event.key === ' ')) {
          event.preventDefault()
          onOpen()
        }
      }}
    >
      <div className={`sm2__agent-skill-card-head${selectable ? ' sm2__agent-skill-card-head--selectable' : ''}`}>
        {selectable && onToggle && selectionLabel && (
          <input
            type="checkbox"
            className="sm2__agent-skill-select"
            aria-label={selectionLabel}
            checked={selected}
            disabled={selectionDisabled}
            onClick={(event) => event.stopPropagation()}
            onChange={onToggle}
          />
        )}
        <div className="sm2__agent-skill-icon">{initials(name || 'SK')}</div>
        <div className="sm2__agent-skill-card-titleline">
          <strong>{name}</strong>
          <span>{description}</span>
        </div>
        {status && <div className="sm2__tag-row">{status}</div>}
      </div>
      {metadata && <div className="sm2__agent-skill-meta">{metadata}</div>}
      <code title={pathTitle}>{path}</code>
      {actions && (
        <div
          className="sm2__agent-skill-card-actions"
          onClick={(event) => event.stopPropagation()}
          onKeyDown={(event) => event.stopPropagation()}
        >
          {actions}
        </div>
      )}
    </article>
  )
}

function AgentSkillListRow({
  name,
  description,
  path,
  pathTitle,
  status,
  actions,
  selectable = false,
  selected = false,
  selectionLabel,
  selectionDisabled = false,
  deleting = false,
  adopting = false,
  onToggle,
  onOpen,
}: AgentSkillItemProps) {
  const className = [
    'sm2__object-row',
    'sm2__object-row--path',
    'sm2__object-row--clickable',
    selected && 'sm2__object-row--selected',
    deleting && 'sm2__object-row--deleting',
    adopting && 'sm2__object-row--adopting',
  ].filter(Boolean).join(' ')
  return (
    <div
      className={className}
      role="button"
      tabIndex={0}
      aria-busy={deleting || adopting || undefined}
      onClick={onOpen}
      onKeyDown={(event) => {
        if (event.target === event.currentTarget && (event.key === 'Enter' || event.key === ' ')) {
          event.preventDefault()
          onOpen()
        }
      }}
    >
      {selectable && onToggle && selectionLabel && (
        <input
          type="checkbox"
          className="sm2__agent-skill-select"
          aria-label={selectionLabel}
          checked={selected}
          disabled={selectionDisabled}
          onClick={(event) => event.stopPropagation()}
          onChange={onToggle}
        />
      )}
      <div>
        <strong>{name}</strong>
        <span>{description}</span>
        <code title={pathTitle}>{path}</code>
      </div>
      {(status || actions) && (
        <div
          className="sm2__object-row-actions"
          onClick={(event) => event.stopPropagation()}
          onKeyDown={(event) => event.stopPropagation()}
        >
          {status}
          {actions}
        </div>
      )}
    </div>
  )
}

function ManagedSkillCollection({
  skills,
  mode,
  selectable,
  selectedIds,
  deletingIds,
  busy,
  emptyMessage,
  onToggle,
  onDelete,
  onMoveToPack,
  onOpenSkillDetail,
}: {
  skills: AgentDetail['skills']
  mode: AgentSkillViewMode
  selectable: boolean
  selectedIds: Set<string>
  deletingIds: Set<string>
  busy: boolean
  emptyMessage?: string
  onToggle: (targetId: string) => void
  onDelete: (skill: AgentDetail['skills'][number]) => void
  onMoveToPack?: (skill: AgentDetail['skills'][number]) => void
  onOpenSkillDetail: (skillId: string) => void
}) {
  if (skills.length === 0) {
    return <div className="sm2__empty sm2__empty--compact">{emptyMessage || '暂无已管理 Skill'}</div>
  }

  if (mode === 'list') {
    return (
      <div className="sm2__agent-skill-list">
        {skills.map((s) => (
          <ManagedSkillListRow
            key={s.id}
            skill={s}
            selectable={selectable}
            selected={selectable && selectedIds.has(s.id)}
            deleting={deletingIds.has(s.id)}
            busy={busy}
            onToggle={onToggle}
            onDelete={onDelete}
            onMoveToPack={onMoveToPack}
            onOpenSkillDetail={onOpenSkillDetail}
          />
        ))}
      </div>
    )
  }

  return (
    <div className="sm2__agent-skill-grid">
      {skills.map((s) => (
        <ManagedSkillCard
          key={s.id}
          skill={s}
          selectable={selectable}
          selected={selectable && selectedIds.has(s.id)}
          deleting={deletingIds.has(s.id)}
          busy={busy}
          onToggle={onToggle}
          onDelete={onDelete}
          onMoveToPack={onMoveToPack}
          onOpenSkillDetail={onOpenSkillDetail}
        />
      ))}
    </div>
  )
}

function ManagedSkillCard({
  skill,
  selectable,
  selected,
  deleting,
  busy,
  onToggle,
  onDelete,
  onMoveToPack,
  onOpenSkillDetail,
}: {
  skill: AgentDetail['skills'][number]
  selectable: boolean
  selected: boolean
  deleting: boolean
  busy: boolean
  onToggle: (targetId: string) => void
  onDelete: (skill: AgentDetail['skills'][number]) => void
  onMoveToPack?: (skill: AgentDetail['skills'][number]) => void
  onOpenSkillDetail: (skillId: string) => void
}) {
  const { t } = useTranslation()
  const name = pathBasename(skill.targetPath) || skill.id
  const claims = skill.claims.map((c) => targetClaimLabel(t, c)).filter(Boolean)
  const directlyDistributed = skill.claims.some((claim) => claim.claimType === 'direct')
  const deleteLabel = t('skills.agentManagement.actions.delete')
  const deletingLabel = t('skills.agentManagement.actions.deleting')
  return (
    <AgentSkillCard
      name={name}
      description={claims.length > 0 ? claims.join(' / ') : targetClaimLabel(t, null)}
      path={skill.targetPath}
      status={<span className={`sm2__tag sm2__tag--${skill.status}`}>{skillStatusLabel(t, skill.status)}</span>}
      metadata={<>
        <span className="sm2__source-pill">{skillModeLabel(t, skill.actualMode)}</span>
        {skill.claims.length > 0
          ? skill.claims.map((claim) => (
            <span key={claim.id} className={`sm2__source-pill sm2__source-pill--claim-${claim.claimType}`}>
              {targetClaimLabel(t, claim)}
            </span>
          ))
          : <span className="sm2__source-pill sm2__source-pill--claim-direct">{targetClaimLabel(t, null)}</span>}
      </>}
      actions={<>
        {directlyDistributed && onMoveToPack && (
          <button className="sm2__btn sm2__btn--pack" aria-label={`${t('skills.moveToPack.action')} ${name}`} disabled={busy} onClick={(event) => {
            event.stopPropagation()
            onMoveToPack(skill)
          }}>
            {t('skills.moveToPack.action')}
          </button>
        )}
        <ActionButton className="sm2__btn sm2__btn--danger" disabled={busy && !deleting} busy={deleting} busyLabel={deletingLabel} aria-label={t(deleting
          ? 'skills.agentManagement.actions.deletingNamed'
          : 'skills.agentManagement.actions.deleteNamed', { name })} onClick={(e) => {
          e.stopPropagation()
          onDelete(skill)
        }}>
          {deleteLabel}
        </ActionButton>
      </>}
      selectable={selectable}
      selected={selected}
      selectionLabel={t('skills.agentManagement.actions.selectNamed', { name })}
      selectionDisabled={busy}
      deleting={deleting}
      onToggle={() => onToggle(skill.id)}
      onOpen={() => onOpenSkillDetail(skill.skillId)}
    />
  )
}

function ManagedSkillListRow({
  skill,
  selectable,
  selected,
  deleting,
  busy,
  onToggle,
  onDelete,
  onMoveToPack,
  onOpenSkillDetail,
}: {
  skill: AgentDetail['skills'][number]
  selectable: boolean
  selected: boolean
  deleting: boolean
  busy: boolean
  onToggle: (targetId: string) => void
  onDelete: (skill: AgentDetail['skills'][number]) => void
  onMoveToPack?: (skill: AgentDetail['skills'][number]) => void
  onOpenSkillDetail: (skillId: string) => void
}) {
  const { t } = useTranslation()
  const claims = skill.claims.map((c) => targetClaimLabel(t, c)).filter(Boolean)
  const name = pathBasename(skill.targetPath) || skill.id
  const directlyDistributed = skill.claims.some((claim) => claim.claimType === 'direct')
  const deleteLabel = t('skills.agentManagement.actions.delete')
  const deletingLabel = t('skills.agentManagement.actions.deleting')
  return (
    <AgentSkillListRow
      name={name}
      description={`${skillModeLabel(t, skill.actualMode)} · ${skillStatusLabel(t, skill.status)} · ${claims.join(' / ')}`}
      path={skill.targetPath}
      actions={<>
        {directlyDistributed && onMoveToPack && (
          <button className="sm2__btn sm2__btn--pack" aria-label={`${t('skills.moveToPack.action')} ${name}`} disabled={busy} onClick={(event) => {
            event.stopPropagation()
            onMoveToPack(skill)
          }}>
            {t('skills.moveToPack.action')}
          </button>
        )}
        <ActionButton className="sm2__btn sm2__btn--danger" disabled={busy && !deleting} busy={deleting} busyLabel={deletingLabel} aria-label={t(deleting
          ? 'skills.agentManagement.actions.deletingNamed'
          : 'skills.agentManagement.actions.deleteNamed', { name })} onClick={(e) => {
          e.stopPropagation()
          onDelete(skill)
        }}>
          {deleteLabel}
        </ActionButton>
      </>}
      selectable={selectable}
      selected={selected}
      selectionLabel={t('skills.agentManagement.actions.selectNamed', { name })}
      selectionDisabled={busy}
      deleting={deleting}
      onToggle={() => onToggle(skill.id)}
      onOpen={() => onOpenSkillDetail(skill.skillId)}
    />
  )
}

function UnmanagedSkillCollection({
  skills,
  mode,
  agentId,
  busy,
  selectable,
  selectedIds,
  adoptingIds,
  adoptingUnmanagedId,
  deletingIds,
  onToggle,
  onAdopt,
  onDelete,
  onOpenSkillDetail,
}: {
  skills: UnmanagedItemDto[]
  mode: AgentSkillViewMode
  agentId: string
  busy: boolean
  selectable: boolean
  selectedIds: Set<string>
  adoptingIds: Set<string>
  adoptingUnmanagedId: string | null
  deletingIds: Set<string>
  onToggle: (unmanagedId: string) => void
  onAdopt: (agentId: string, unmanagedId: string) => void
  onDelete: (item: UnmanagedItemDto) => void
  onOpenSkillDetail: (skillId: string, fallback?: SkillDetailFallback | null) => void
}) {
  const { t } = useTranslation()
  return (
    <div className={mode === 'list' ? 'sm2__agent-skill-list' : 'sm2__agent-skill-grid'}>
      {skills.map((u) => {
        const name = u.inferredSkillId || pathBasename(u.path) || u.id
        const readOnly = isReadOnlyUnmanaged(u)
        const adopting = adoptingUnmanagedId === u.id || adoptingIds.has(u.id)
        const deleting = deletingIds.has(u.id)
        const sourceLabel = unmanagedSourceLabel(t, u)
        const actions = readOnly ? undefined : (
          <>
            <ActionButton className="sm2__btn sm2__btn--primary" disabled={busy && !adopting} busy={adopting} busyLabel={t('skills.agentManagement.actions.preparingAdopt')} onClick={(event) => {
              event.stopPropagation()
              onAdopt(adoptOwnerAgentId(agentId, u), u.id)
            }}>
              {t('skills.agentManagement.actions.adopt')}
            </ActionButton>
            <ActionButton className="sm2__btn sm2__btn--danger" disabled={busy && !deleting} busy={deleting} busyLabel={t('skills.agentManagement.actions.deleting')} aria-label={t(deleting
              ? 'skills.agentManagement.actions.deletingNamed'
              : 'skills.agentManagement.actions.deleteNamed', { name })} onClick={(event) => {
              event.stopPropagation()
              onDelete(u)
            }}>
              {t('skills.agentManagement.actions.delete')}
            </ActionButton>
          </>
        )
        if (mode === 'list') {
          return (
            <AgentSkillListRow
              key={u.id}
              name={name}
              description={`${unmanagedReasonLabel(t, u.reason)}${sourceLabel ? ` · ${sourceLabel}` : ''}`}
              path={u.path}
              status={readOnly ? <span className="sm2__tag sm2__tag--shared">{unmanagedReasonLabel(t, u.reason)}</span> : undefined}
              actions={actions}
              selectable={selectable && !readOnly}
              selected={selectable && selectedIds.has(u.id)}
              selectionLabel={t('skills.agentManagement.actions.selectNamed', { name })}
              selectionDisabled={busy}
              deleting={deleting}
              adopting={adopting}
              onToggle={() => onToggle(u.id)}
              onOpen={() => openUnmanagedSkill(u, onOpenSkillDetail)}
            />
          )
        }
        return (
          <AgentSkillCard
            key={u.id}
            name={name}
            description={unmanagedReasonLabel(t, u.reason)}
            path={u.path}
            status={(
              <span className={`sm2__tag sm2__tag--${readOnly ? 'shared' : 'unmanaged'}`}>
                {readOnly ? unmanagedReasonLabel(t, u.reason) : '未管理'}
              </span>
            )}
            metadata={sourceLabel ? <span className="sm2__source-pill">{sourceLabel}</span> : undefined}
            actions={actions}
            selectable={selectable && !readOnly}
            selected={selectable && selectedIds.has(u.id)}
            selectionLabel={t('skills.agentManagement.actions.selectNamed', { name })}
            selectionDisabled={busy}
            deleting={deleting}
            adopting={adopting}
            unmanaged
            onToggle={() => onToggle(u.id)}
            onOpen={() => openUnmanagedSkill(u, onOpenSkillDetail)}
          />
        )
      })}
    </div>
  )
}

function toggleSetValue(current: Set<string>, value: string) {
  const next = new Set(current)
  if (next.has(value)) next.delete(value)
  else next.add(value)
  return next
}

function hasSkillPackClaim(skill: AgentDetail['skills'][number]) {
  return skill.claims.some((claim) => claim.claimType === 'pack')
}

function uniqueValues(values: string[]) {
  return Array.from(new Set(values.filter(Boolean)))
}

function countLogicalAgentSkills(
  managed: AgentDetail['skills'],
  unmanaged: UnmanagedItemDto[],
  inheritedManaged: AgentDetail['skills'],
  inheritedUnmanaged: UnmanagedItemDto[],
  readOnly: UnmanagedItemDto[],
) {
  return new Set([
    ...managed.map((item) => item.skillId || item.id),
    ...unmanaged.map((item) => item.inferredSkillId || item.id),
    ...inheritedManaged.map((item) => item.skillId || item.id),
    ...inheritedUnmanaged.map((item) => item.inferredSkillId || item.id),
    ...readOnly.map((item) => item.inferredSkillId || item.id),
  ].filter(Boolean)).size
}

function packOptionsForBatchAdopt(detail: AgentDetail, packs: BatchAdoptPackOption[]) {
  const byId = new Map<string, BatchAdoptPackOption>()
  const add = (pack: BatchAdoptPackOption) => {
    if (!pack.id || pack.id === 'default' || byId.has(pack.id)) return
    byId.set(pack.id, pack)
  }
  for (const pack of packs) add(pack)
  for (const pack of detail.availablePacks) add(pack)
  for (const pack of detail.appliedPacks) {
    add({
      id: pack.packId,
      name: pack.packName,
      description: '',
      memberCount: pack.memberCount,
    })
  }
  return Array.from(byId.values()).sort((a, b) => a.name.localeCompare(b.name))
}

function packOptionsForMove(detail: AgentDetail, packs: SkillPackSummary[]) {
  const appliedIds = new Set(detail.appliedPacks.map((pack) => pack.packId))
  const byId = new Map<string, MoveToPackOption>()
  const add = (pack: BatchAdoptPackOption) => {
    if (!pack.id || byId.has(pack.id)) return
    byId.set(pack.id, {
      ...pack,
      applied: appliedIds.has(pack.id),
      isDefault: pack.id === 'default',
    })
  }
  for (const pack of packs) add(pack)
  for (const pack of detail.availablePacks) add(pack)
  for (const pack of detail.appliedPacks) {
    add({
      id: pack.packId,
      name: pack.packName,
      description: '',
      memberCount: pack.memberCount,
    })
  }
  return Array.from(byId.values()).sort((left, right) => {
    if (left.isDefault !== right.isDefault) return left.isDefault ? 1 : -1
    if (left.applied !== right.applied) return left.applied ? -1 : 1
    return left.name.localeCompare(right.name)
  })
}

function skillInstalledOnAgent(skill: SkillSummary, agentId: string) {
  return skill.installedAgents.some((agent) => agent.agentId === agentId)
}

function installBlockerKey(blocker: ConflictBlocker) {
  return `${blocker.skillId}\u0000${blocker.agentId}`
}

function isManagedCopyBlocker(blocker: ConflictBlocker) {
  return blocker.reason.startsWith('Managed copy ')
}

function defaultAgentDetailAdoptMode(item: UnmanagedItemDto) {
  if (item.agentId === SHARED_SKILLS_AGENT_ID) return 'import_cleanup'
  return isSharedAgentsSkillsPath(item.path) ? 'import_link' : 'import_keep'
}

function adoptOwnerAgentId(detailAgentId: string, item: UnmanagedItemDto) {
  return item.agentId || detailAgentId
}

function isSharedAgentsUnmanaged(item: UnmanagedItemDto) {
  return item.agentId === SHARED_SKILLS_AGENT_ID || isSharedAgentsSkillsPath(item.path)
}

function isSharedManagedSkill(item: AgentDetail['skills'][number]) {
  return item.agentId === SHARED_SKILLS_AGENT_ID || isSharedAgentsSkillsPath(item.targetPath)
}

function isReadOnlyUnmanaged(item: UnmanagedItemDto) {
  return item.readOnly === true || item.reason === 'agent_builtin_read_only'
}

function removableUnmanagedSkills(items: UnmanagedItemDto[], agentId: string) {
  return items.filter((item) => item.agentId === agentId
    && (item.itemType === 'agent_skill' || item.itemType === 'skill') && !isReadOnlyUnmanaged(item))
}

function unmanagedSourceLabel(t: Parameters<typeof unmanagedReasonLabel>[0], item: UnmanagedItemDto) {
  return isSharedAgentsUnmanaged(item) ? unmanagedReasonLabel(t, 'shared_agents_directory') : ''
}

function isSharedAgentsSkillsPath(path: string) {
  const parts = path.split(/[\\/]+/)
  return parts.some((part, index) => part === '.agents' && parts[index + 1] === 'skills')
}

function openUnmanagedSkill(
  item: UnmanagedItemDto,
  onOpenSkillDetail: (skillId: string, fallback?: SkillDetailFallback | null) => void,
) {
  const name = item.inferredSkillId || pathBasename(item.path) || item.id
  onOpenSkillDetail(name, {
    id: name,
    name,
    centerPath: item.path,
    currentHash: item.hash,
    sourceType: 'unmanaged_agent',
    sourceUri: item.path,
  })
}

function pathBasename(path: string) {
  return path.split(/[\\/]+/).filter(Boolean).pop() || ''
}

function initials(value: string) {
  return value
    .split(/[-_\s]+/)
    .filter(Boolean)
    .slice(0, 2)
    .map((part) => part[0])
    .join('')
    .toUpperCase()
    .slice(0, 2) || 'SK'
}

function McpTab({ detail }: { detail: AgentDetail }) {
  return <McpManagementTab detail={detail} />
}

function HooksTab({ detail, disabled, runHookMutation }: {
  detail: AgentDetail
  disabled: boolean
  runHookMutation: RunHookMutation
}) {
  const { selectedEnvironmentId, isLocal, remoteHost } = useSelectedRuntimeEnvironment()
  const runtimeRevision = useRuntimeEnvironmentStore((state) => state.selectionRevision)
  const agentRevision = useSkillStoreV2((state) => state.agentSelectionRevision)
  const key = `${selectedEnvironmentId}:${runtimeRevision}:${agentRevision}:${detail.id}`
  if (isLocal) {
    return (
      <LocalHooksTab
        key={key}
        detail={detail}
        scope={{ agentId: detail.id, environmentId: selectedEnvironmentId, runtimeSelectionRevision: runtimeRevision, agentSelectionRevision: agentRevision }}
        disabled={disabled}
        runHookMutation={runHookMutation}
      />
    )
  }
  return (
    <RemoteAgentHooksTab
      key={key}
      agentId={detail.id}
      agentName={detail.displayName}
      agentRevision={agentRevision}
      environmentId={selectedEnvironmentId}
      runtimeRevision={runtimeRevision}
      hostName={remoteHost?.name || selectedEnvironmentId}
      disabled={disabled}
      runHookMutation={runHookMutation}
    />
  )
}

function LocalHooksTab({ detail, scope, disabled, runHookMutation }: {
  detail: AgentDetail
  scope: AgentSkillScope
  disabled: boolean
  runHookMutation: RunHookMutation
}) {
  const { t } = useTranslation()
  const agentId = detail.id
  const sharedHook = usesSharedAntigravityHook(agentId)
  const [hook, setHook] = useState<HookStatus | null>(null)
  const [loading, setLoading] = useState(true)
  const [busy, setBusy] = useState<'install' | 'uninstall' | 'configure' | null>(null)
  const [error, setError] = useState<string | null>(null)
  const actionsDisabled = disabled || busy !== null

  const load = async () => {
    if (!isCurrentAgentSkillScope(scope)) return
    setLoading(true)
    try {
      const all = await getAllHookStatus()
      const found = await findAgentHookStatus(all, detail)
      if (isCurrentAgentSkillScope(scope)) setHook(found || null)
    } catch (e) {
      if (isCurrentAgentSkillScope(scope)) setError(String(e))
    } finally {
      if (isCurrentAgentSkillScope(scope)) setLoading(false)
    }
  }

  useEffect(() => {
    load()
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [agentId])

  const install = async () => {
    setBusy('install')
    setError(null)
    try {
      await runHookMutation(agentId, () => installAgentHook(hook?.toolId || agentId))
      await load()
    } catch (e) {
      setError(String(e))
    } finally {
      setBusy(null)
    }
  }

  const toggleEvent = async (eventName: string, enabled: boolean) => {
    if (!hook?.events) return
    setBusy('configure')
    setError(null)
    try {
      const next = hook.events
        .filter((event) => (event.name === eventName ? enabled : event.enabled))
        .map((event) => event.name)
      await runHookMutation(agentId, () => configureAgentHookEvents(hook.toolId || agentId, next))
      await load()
    } catch (e) {
      setError(String(e))
    } finally {
      setBusy(null)
    }
  }

  const uninstall = async () => {
    const prompt = `移除 ${detail.displayName} 的 Hook？`
    if (!confirm(sharedHook ? `${prompt}\n\n${t('skills.agentManagement.geminiSharedHook')}` : prompt)) return
    setBusy('uninstall')
    setError(null)
    try {
      await runHookMutation(agentId, () => uninstallAgentHook(hook?.toolId || agentId))
      await load()
    } catch (e) {
      setError(String(e))
    } finally {
      setBusy(null)
    }
  }

  if (loading) return <div className="sm2__empty sm2__empty--compact">加载 Hook 状态…</div>
  if (!hook) return <div className="sm2__empty sm2__empty--compact">该 Agent 暂不支持 Hook 接入</div>

  const statusLabel = hook.installStatus === 'installed'
    ? '已安装'
    : hook.installStatus === 'needs_reinstall'
      ? '需重新安装'
      : hook.installStatus === 'settings_corrupted'
        ? '配置异常'
        : '未安装'

  const grouped = groupHookEvents(hook.events || [])

  return (
    <div className="sm2__hooks-workspace">
      <section className="sm2__panel sm2__hook-summary">
        <div className="sm2__hook-summary-main">
          <strong>Hook 接入</strong>
          <span>{statusLabel}</span>
          {hook.configPath && <code>{hook.configPath}</code>}
          {sharedHook && <span>{t('skills.agentManagement.geminiSharedHook')}</span>}
        </div>
        <div className="sm2__btn-row sm2__hook-actions">
          {hook.configPath && (
            <SkillPathButton path={hook.configPath} className="sm2__btn sm2__btn--ghost" disabled={actionsDisabled}>
              打开配置
            </SkillPathButton>
          )}
          {hook.configDir && (
            <SkillPathButton path={hook.configDir} className="sm2__btn sm2__btn--ghost" disabled={actionsDisabled}>
              打开目录
            </SkillPathButton>
          )}
          {hook.installed && (
            <ActionButton className="sm2__btn sm2__btn--danger" disabled={actionsDisabled} busy={busy === 'uninstall'} busyLabel="正在卸载" onClick={uninstall}>卸载 Hook</ActionButton>
          )}
          {(!hook.installed || hook.installStatus === 'needs_reinstall') && (
            <ActionButton className="sm2__btn sm2__btn--primary" disabled={actionsDisabled} busy={busy === 'install'} busyLabel="正在安装" onClick={install}>
              {hook.installStatus === 'needs_reinstall' ? t('settings.reinstall') : '安装 Hook'}
            </ActionButton>
          )}
        </div>
      </section>
      {(hook.bridgeCommand || hook.bridgePath) && (
        <section className="sm2__panel sm2__hook-bridge">
          <div className="sm2__panel-head">
            <h3>桥接命令</h3>
            {hook.bridgePath && (
              <SkillPathButton path={hook.bridgePath} className="sm2__btn sm2__btn--ghost" disabled={actionsDisabled}>
                打开脚本
              </SkillPathButton>
            )}
          </div>
          {hook.bridgeCommand && <code>{hook.bridgeCommand}</code>}
          {hook.bridgePath && <span>脚本路径：{hook.bridgePath}</span>}
        </section>
      )}
      {hook.supportsEventSelection && grouped.length > 0 ? (
        grouped.map((group) => (
          <section key={group.category} className="sm2__panel sm2__hook-group">
            <div className="sm2__panel-head sm2__hook-group-head">
              <div>
                <h3>{group.title}</h3>
                <p>{group.subtitle}</p>
              </div>
              <span>{group.events.filter((event) => event.enabled).length}/{group.events.length} 已启用</span>
            </div>
            <div className="sm2__hook-event-list">
              {group.events.map((event) => (
                <HookEventRow
                  key={event.name}
                  event={event}
                  installed={hook.installed}
                  configPath={hook.configPath}
                  busy={actionsDisabled}
                  onToggle={toggleEvent}
                />
              ))}
            </div>
          </section>
        ))
      ) : (
        <section className="sm2__panel">
          <div className="sm2__empty sm2__empty--compact">该 Agent 没有暴露可查看的 Hook 事件配置</div>
        </section>
      )}
      {error && <div className="sm2__error" style={{ margin: 0 }}>{error}</div>}
    </div>
  )
}

async function findAgentHookStatus(hooks: HookStatus[], detail: AgentDetail) {
  const agentId = detail.id
  const exact = hooks.find((hook) => hook.toolId === agentId)
    ?? hooks.find((hook) => hook.customId === agentId
      || hook.toolId === `engine:${agentId}` || hook.toolId === `custom:${agentId}`)
    ?? hooks.find((hook) => !hook.toolId && !hook.isCustom && !hook.customId
      && (hook.adapterId === agentId || hook.name === agentId))
  if (exact || !detail.configPath) return exact

  const windows = isWindowsPlatform()
  const normalize = (path: string) => windows ? path.replace(/\\/g, '/').toLowerCase() : path
  const customHooks = hooks.flatMap((hook) => hook.isCustom && hook.toolId && hook.configPath
    ? [{ hook, path: normalize(hook.configPath) }]
    : [])
  if (customHooks.length === 0) return undefined

  const path = normalize(detail.configPath)
  const home = path.startsWith('~/') || customHooks.some((entry) => entry.path.startsWith('~/'))
    ? normalize(await homeDir().catch(() => '')).replace(/\/+$/, '')
    : ''
  const expandHome = (value: string) => home && value.startsWith('~/') ? `${home}/${value.slice(2)}` : value
  const target = expandHome(path)
  const matches = customHooks.filter((entry) => expandHome(entry.path) === target)
  return matches.length === 1 ? matches[0].hook : undefined
}

function groupHookEvents(events: HookEventStatus[]) {
  const order = ['approvals', 'notifications', 'lifecycle', 'activity']
  return order
    .map((category) => {
      const groupEvents = events.filter((event) => event.category === category)
      return {
        category,
        title: groupEvents[0]?.categoryTitle || category,
        subtitle: groupEvents[0]?.categorySubtitle || '',
        events: groupEvents,
      }
    })
    .filter((group) => group.events.length > 0)
}

function HookEventRow({
  event,
  installed,
  configPath,
  busy,
  onToggle,
}: {
  event: HookEventStatus
  installed: boolean
  configPath?: string
  busy: boolean
  onToggle: (eventName: string, enabled: boolean) => void
}) {
  return (
    <div className="sm2__hook-event-row">
      <label className="sm2__hook-event-toggle">
        <input
          type="checkbox"
          checked={event.enabled}
          disabled={busy}
          onChange={(e) => onToggle(event.name, e.target.checked)}
        />
        <span />
      </label>
      <div className="sm2__hook-event-main">
        <div className="sm2__hook-event-title">
          <strong>{event.name}</strong>
          <span className={`sm2__tag sm2__tag--${event.enabled ? 'ok' : 'unmanaged'}`}>
            {event.enabled ? '启用' : '停用'}
          </span>
        </div>
        <div className="sm2__hook-event-hooks">
          <span>{installed && event.enabled ? 'AgentBro Bridge' : '未生效'}</span>
          {typeof event.timeout === 'number' && <span>timeout {event.timeout}s</span>}
        </div>
        {configPath && <code>{configPath}</code>}
      </div>
    </div>
  )
}

type ConfigResourceKind = 'application' | 'directory' | 'executable' | 'file' | 'link'
type ConfigResource = {
  id: string
  label: string
  value: string
  kind: ConfigResourceKind
  editable: boolean
}

function ConfigTab({ detail, program }: { detail: AgentDetail; program: AgentProgramInfo | null }) {
  const { t } = useTranslation()
  const runtimeSelectionRevision = useRuntimeEnvironmentStore((state) => state.selectionRevision)
  const environmentId = useSkillStoreV2((state) => state.runtimeEnvironmentId)
  const agentSelectionRevision = useSkillStoreV2((state) => state.agentSelectionRevision)
  const scope = { agentId: detail.id, environmentId, runtimeSelectionRevision, agentSelectionRevision }
  const desktopManaged = program?.kind === 'cli' && program.packageManager === 'app'
  const resolvedVersions = desktopManaged || program?.packageManager === 'native'
  const currentVersion = resolvedVersions ? program.installedVersion : program?.installedVersion ?? detail.version
  const latestVersion = resolvedVersions ? program.latestVersion : program?.latestVersion ?? detail.latestVersion
  const executablePath = program?.appPath ?? program?.binaryPath ?? null
  const executableIsApp = Boolean(program?.appPath)
  const skillsDir = detail.skillsDir ?? program?.skillsDir ?? null
  const [editorTarget, setEditorTarget] = useState<{ resource: ConfigResource; scope: AgentSkillScope } | null>(null)
  const activeEditor = editorTarget && isCurrentAgentSkillScope(editorTarget.scope) ? editorTarget : null
  const [actionNotice, setActionNotice] = useState<string | null>(null)
  const resources = useMemo(() => {
    const candidates: Array<Omit<ConfigResource, 'value' | 'editable'> & { value: string | null; editable?: boolean }> = [
      {
        id: 'executable',
        label: executableIsApp
          ? t('skills.agentManagement.pathSettings.resources.application')
          : t('skills.agentManagement.pathSettings.resources.executable'),
        value: executablePath,
        kind: executableIsApp ? 'application' : 'executable',
      },
      {
        id: 'config-directory',
        label: t('skills.agentManagement.pathSettings.resources.configDirectory'),
        value: program?.configDir ?? null,
        kind: 'directory',
      },
      {
        id: 'config-file',
        label: t('skills.agentManagement.pathSettings.resources.configFile'),
        value: detail.configPath,
        kind: looksLikeWebUrl(detail.configPath) ? 'link' : 'file',
        editable: isEditableConfigFile(detail.configPath),
      },
      {
        id: 'skills-directory',
        label: t('skills.agentManagement.pathSettings.resources.skillsDirectory'),
        value: skillsDir,
        kind: 'directory',
      },
      {
        id: 'mcp-config',
        label: t('skills.agentManagement.pathSettings.resources.mcpConfig'),
        value: detail.mcpConfigPath,
        kind: looksLikeWebUrl(detail.mcpConfigPath) ? 'link' : 'file',
        editable: isEditableConfigFile(detail.mcpConfigPath),
      },
      {
        id: 'plugin-directory',
        label: t('skills.agentManagement.pathSettings.resources.pluginDirectory'),
        value: detail.pluginDir,
        kind: 'directory',
      },
      {
        id: 'agent-directory',
        label: t('skills.agentManagement.pathSettings.resources.agentDirectory'),
        value: detail.agentDir ?? null,
        kind: 'directory',
      },
    ]
    return candidates
      .filter((resource): resource is Omit<ConfigResource, 'editable'> & { editable?: boolean } => Boolean(resource.value))
      .map((resource) => ({ ...resource, editable: resource.editable ?? false }))
  }, [
    detail.agentDir,
    detail.configPath,
    detail.mcpConfigPath,
    detail.pluginDir,
    executableIsApp,
    executablePath,
    program?.configDir,
    skillsDir,
    t,
  ])

  return (
    <>
      <section className="sm2__panel sm2__config-panel">
        <div className="sm2__config-panel-head">
          <div>
            <h3>{t('skills.agentManagement.pathSettings.title')}</h3>
            <p>{t('skills.agentManagement.pathSettings.description')}</p>
          </div>
        </div>
        <div className="sm2__config-facts">
          <div>
            <span>{t('skills.agentManagement.pathSettings.agentId')}</span>
            <strong>{detail.id}</strong>
          </div>
          <div>
            <span>{t('skills.agentManagement.pathSettings.currentVersion')}</span>
            <strong>{currentVersion || t('skills.agentManagement.pathSettings.notDetected')}</strong>
          </div>
          <div>
            <span>{t('skills.agentManagement.pathSettings.latestVersion')}</span>
            <strong>{latestVersion || t('skills.agentManagement.pathSettings.notDetected')}</strong>
          </div>
        </div>
        <div className="sm2__config-resource-heading">
          <strong>{t(environmentId === LOCAL_RUNTIME_ENVIRONMENT_ID ? 'skills.agentManagement.pathSettings.localResources' : 'skills.agentManagement.pathSettings.remoteResources')}</strong>
          <span>{t('skills.agentManagement.pathSettings.resourceCount', { count: resources.length })}</span>
        </div>
        <div className="sm2__config-resource-list">
          {resources.length === 0 && (
            <div className="sm2__config-empty">
              <strong>{t('skills.agentManagement.pathSettings.emptyTitle')}</strong>
              <span>{t('skills.agentManagement.pathSettings.emptyDescription')}</span>
            </div>
          )}
          {resources.map((resource) => {
            const action: SkillPathAction = resource.kind === 'link' ? 'link' : resource.kind === 'directory' ? 'open' : 'reveal'
            const actionLabel = action === 'open'
              ? 'skills.agentManagement.pathSettings.actions.openDirectory'
              : action === 'link'
                ? 'skills.agentManagement.pathSettings.actions.openLink'
                : 'skills.agentManagement.pathSettings.actions.reveal'
            const successMessage = t(action === 'reveal'
              ? 'skills.agentManagement.pathSettings.notices.resourceLocated'
              : 'skills.agentManagement.pathSettings.notices.directoryOpened', { name: resource.label })
            return (
              <div key={resource.id} className="sm2__config-resource">
                <span className="sm2__config-resource-type">{configResourceBadge(resource)}</span>
                <div className="sm2__config-resource-main">
                  <strong>{resource.label}</strong>
                  <code title={resource.value}>{resource.value}</code>
                </div>
                <div className="sm2__config-resource-actions">
                  {resource.editable && (
                    <button
                      type="button"
                      className="sm2__btn sm2__btn--primary sm2__config-resource-primary"
                      onClick={() => {
                        if (!isCurrentAgentSkillScope(scope)) return
                        setActionNotice(null)
                        setEditorTarget({ resource, scope })
                      }}
                    >
                      {t('skills.agentManagement.pathSettings.actions.edit')}
                    </button>
                  )}
                  <SkillPathButton
                    key={`${detail.id}:${agentSelectionRevision}:${resource.id}`}
                    path={resource.value}
                    action={action}
                    className="sm2__btn sm2__btn--ghost"
                    disabled={!isCurrentAgentSkillScope(scope)}
                    successMessage={successMessage}
                  >
                    {t(actionLabel)}
                  </SkillPathButton>
                </div>
              </div>
            )
          })}
        </div>
        {actionNotice && <div className="sm2__config-action-status" role="status">{actionNotice}</div>}
      </section>
      {activeEditor && (
        <ConfigFileEditorDialog
          scope={activeEditor.scope}
          resource={activeEditor.resource}
          onClose={() => setEditorTarget(null)}
          onSaved={() => setActionNotice(t('skills.agentManagement.pathSettings.editor.saved'))}
        />
      )}
    </>
  )
}

function ConfigFileEditorDialog({
  scope,
  resource,
  onClose,
  onSaved,
}: {
  scope: AgentSkillScope
  resource: ConfigResource
  onClose: () => void
  onSaved: () => void
}) {
  const { t } = useTranslation()
  const [configDocument, setConfigDocument] = useState<AgentConfigDocument | null>(null)
  const [draft, setDraft] = useState('')
  const [baseline, setBaseline] = useState('')
  const [loading, setLoading] = useState(true)
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [saved, setSaved] = useState(false)
  const textareaRef = useRef<HTMLTextAreaElement>(null)
  const lineNumbersRef = useRef<HTMLDivElement>(null)
  const isJson = /\.json$/i.test(resource.value)
  const dirty = configDocument !== null && draft !== baseline
  const jsonValid = useMemo(() => {
    if (!isJson) return true
    try {
      JSON.parse(draft)
      return true
    } catch {
      return false
    }
  }, [draft, isJson])

  const loadDocument = useCallback(async () => {
    if (!isCurrentAgentSkillScope(scope)) return
    setLoading(true)
    setError(null)
    setSaved(false)
    try {
      const next = await skillApiV2.readAgentConfigFile(scope.agentId, resource.value, scope.environmentId)
      if (!isCurrentAgentSkillScope(scope)) return
      const prepared = prepareConfigEditorContent(next.content, resource.value)
      setConfigDocument(next)
      setDraft(prepared)
      setBaseline(prepared)
    } catch (nextError) {
      if (!isCurrentAgentSkillScope(scope)) return
      setConfigDocument(null)
      setError(skillErrorMessage(t, nextError))
    } finally {
      if (isCurrentAgentSkillScope(scope)) setLoading(false)
    }
  }, [scope, resource.value, t])

  useEffect(() => {
    void loadDocument()
  }, [loadDocument])

  const requestClose = () => {
    if (saving) return
    if (dirty && !window.confirm(t('skills.agentManagement.pathSettings.editor.discardConfirm'))) return
    onClose()
  }

  const save = async () => {
    if (!configDocument || !dirty || saving || !jsonValid || !isCurrentAgentSkillScope(scope)) return
    const submitted = draft
    setSaving(true)
    setError(null)
    setSaved(false)
    try {
      const next = await skillApiV2.writeAgentConfigFile(
        scope.agentId,
        configDocument.path,
        submitted,
        configDocument.revision,
        scope.environmentId,
      )
      if (!isCurrentAgentSkillScope(scope)) return
      const prepared = prepareConfigEditorContent(next.content, resource.value)
      setConfigDocument(next)
      setDraft((current) => current === submitted ? prepared : current)
      setBaseline(prepared)
      setSaved(true)
      onSaved()
    } catch (nextError) {
      if (isCurrentAgentSkillScope(scope)) setError(skillErrorMessage(t, nextError))
    } finally {
      if (isCurrentAgentSkillScope(scope)) setSaving(false)
    }
  }

  const format = resource.value.split('.').pop()?.toUpperCase() || 'TEXT'
  const lineCount = Math.max(1, draft.split(/\r?\n/).length)

  const formatJson = () => {
    if (!isJson || !jsonValid) return
    setDraft(formatJsonContent(draft))
    setSaved(false)
    textareaRef.current?.focus()
  }

  return (
    <PreviewDialog
      title={t('skills.agentManagement.pathSettings.editor.title', { name: resource.label })}
      modalClassName="sm2__modal--config-editor"
      busy={saving}
      onCancel={requestClose}
      onConfirm={() => void save()}
      actions={(
        <>
          <div className="sm2__config-editor-action-status" aria-live="polite">
            {saved && !dirty && t('skills.agentManagement.pathSettings.editor.saved')}
          </div>
          <button type="button" className="sm2__btn" disabled={saving} onClick={requestClose}>
            {t('skills.agentManagement.pathSettings.editor.close')}
          </button>
          <button
            type="button"
            className="sm2__btn sm2__btn--primary"
            disabled={!dirty || saving || loading || !configDocument || !jsonValid}
            aria-busy={saving || undefined}
            onClick={() => void save()}
          >
            {saving && <span className="sm2__spinner" aria-hidden="true" />}
            <span>{saving
              ? t('skills.agentManagement.pathSettings.editor.saving')
              : t('skills.agentManagement.pathSettings.editor.save')}</span>
          </button>
        </>
      )}
    >
      <div className="sm2__config-editor-toolbar">
        <div className="sm2__config-editor-path">
          <span>{format}</span>
          <code title={resource.value}>{resource.value}</code>
        </div>
        {isJson && (
          <button
            type="button"
            className="sm2__btn sm2__btn--ghost sm2__config-editor-format"
            disabled={!jsonValid || loading}
            onClick={formatJson}
          >
            <span aria-hidden="true">{'{ }'}</span>
            {t('skills.agentManagement.pathSettings.editor.formatJson')}
          </button>
        )}
      </div>
      {loading && (
        <div className="sm2__config-editor-state">
          <span className="sm2__spinner" aria-hidden="true" />
          {t('skills.agentManagement.pathSettings.editor.loading')}
        </div>
      )}
      {!loading && error && !configDocument && (
        <div className="sm2__config-editor-state sm2__config-editor-state--error">
          <span>{error}</span>
          <button type="button" className="sm2__btn" onClick={() => void loadDocument()}>
            {t('skills.agentManagement.pathSettings.editor.retry')}
          </button>
        </div>
      )}
      {!loading && configDocument && (
        <>
          <div className="sm2__config-editor-surface">
            <div ref={lineNumbersRef} className="sm2__config-editor-line-numbers" aria-hidden="true">
              {Array.from({ length: lineCount }, (_, index) => (
                <span key={index}>{index + 1}</span>
              ))}
            </div>
            <textarea
              ref={textareaRef}
              className="sm2__config-editor-textarea"
              value={draft}
              spellCheck={false}
              autoCapitalize="off"
              autoCorrect="off"
              autoFocus
              aria-invalid={isJson && !jsonValid}
              aria-label={t('skills.agentManagement.pathSettings.editor.textareaLabel', { name: resource.label })}
              onChange={(event) => {
                setDraft(event.target.value)
                setSaved(false)
              }}
              onScroll={(event) => {
                if (lineNumbersRef.current) {
                  lineNumbersRef.current.scrollTop = event.currentTarget.scrollTop
                }
              }}
              onKeyDown={(event) => {
                if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === 's') {
                  event.preventDefault()
                  void save()
                  return
                }
                if (event.key === 'Tab' && !event.shiftKey) {
                  event.preventDefault()
                  const target = event.currentTarget
                  const next = `${draft.slice(0, target.selectionStart)}  ${draft.slice(target.selectionEnd)}`
                  const cursor = target.selectionStart + 2
                  setDraft(next)
                  setSaved(false)
                  requestAnimationFrame(() => {
                    textareaRef.current?.setSelectionRange(cursor, cursor)
                  })
                }
              }}
            />
          </div>
          <div className="sm2__config-editor-statusbar">
            <span
              className={`sm2__config-editor-syntax${isJson && !jsonValid ? ' sm2__config-editor-syntax--invalid' : ''}`}
              role="status"
            >
              <i aria-hidden="true" />
              {isJson
                ? t(`skills.agentManagement.pathSettings.editor.${jsonValid ? 'validJson' : 'invalidJson'}`)
                : t('skills.agentManagement.pathSettings.editor.tomlValidation')}
            </span>
            <span>{t('skills.agentManagement.pathSettings.editor.lines', { count: lineCount })}</span>
            <span>{dirty
              ? t('skills.agentManagement.pathSettings.editor.unsaved')
              : t('skills.agentManagement.pathSettings.editor.savedState')}</span>
            <span className="sm2__config-editor-shortcuts">
              <kbd>Tab</kbd>
              <kbd>⌘S</kbd>
            </span>
          </div>
        </>
      )}
      {error && configDocument && (
        <div className="sm2__config-editor-inline-error" role="alert">{error}</div>
      )}
      <p className="sm2__config-editor-backup-note">
        {t('skills.agentManagement.pathSettings.editor.backupNote')}
      </p>
    </PreviewDialog>
  )
}

function looksLikeWebUrl(value: string | null | undefined) {
  return Boolean(value && /^https?:\/\//i.test(value))
}

function isEditableConfigFile(value: string | null | undefined) {
  return Boolean(value && !looksLikeWebUrl(value) && /\.(json|toml)$/i.test(value))
}

function configResourceBadge(resource: ConfigResource) {
  if (resource.kind === 'directory') return 'DIR'
  if (resource.kind === 'application') return 'APP'
  if (resource.kind === 'executable') return 'BIN'
  if (resource.kind === 'link') return 'URL'
  return resource.value.split('.').pop()?.toUpperCase() || 'FILE'
}

function prepareConfigEditorContent(content: string, path: string) {
  if (!/\.json$/i.test(path)) return content
  try {
    return formatJsonContent(content)
  } catch {
    return content
  }
}

function formatJsonContent(content: string) {
  JSON.parse(content)
  const source = content.trim()
  let formatted = ''
  let depth = 0
  let inString = false
  let escaped = false

  for (let index = 0; index < source.length; index += 1) {
    const character = source[index]

    if (inString) {
      formatted += character
      if (escaped) {
        escaped = false
      } else if (character === '\\') {
        escaped = true
      } else if (character === '"') {
        inString = false
      }
      continue
    }

    if (character === '"') {
      inString = true
      formatted += character
      continue
    }
    if (/\s/.test(character)) continue

    if (character === '{' || character === '[') {
      formatted += character
      let nextIndex = index + 1
      while (nextIndex < source.length && /\s/.test(source[nextIndex])) nextIndex += 1
      const closesImmediately = (character === '{' && source[nextIndex] === '}')
        || (character === '[' && source[nextIndex] === ']')
      if (!closesImmediately) {
        depth += 1
        formatted += `\n${'  '.repeat(depth)}`
      }
      continue
    }

    if (character === '}' || character === ']') {
      let previousIndex = index - 1
      while (previousIndex >= 0 && /\s/.test(source[previousIndex])) previousIndex -= 1
      const closesEmptyValue = (character === '}' && source[previousIndex] === '{')
        || (character === ']' && source[previousIndex] === '[')
      if (!closesEmptyValue) {
        depth = Math.max(0, depth - 1)
        formatted += `\n${'  '.repeat(depth)}`
      }
      formatted += character
      continue
    }

    if (character === ',') {
      formatted += `,\n${'  '.repeat(depth)}`
      continue
    }

    formatted += character === ':' ? ': ' : character
  }

  return `${formatted}\n`
}
