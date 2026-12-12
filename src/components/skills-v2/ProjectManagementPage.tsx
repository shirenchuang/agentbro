import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import type { KeyboardEvent } from 'react'
import { useTranslation } from 'react-i18next'
import { captureProjectView, useSkillStoreV2 } from '../../stores/skillStoreV2'
import { skillApiV2 } from '../../services/skillApiV2'
import type { ProjectAgentDetail, ProjectDetail, ProjectInstructionFile, ProjectSkillItem } from '../../services/skillApiV2'
import { isTauri } from '../../services/tauriApi'
import { LOCAL_RUNTIME_ENVIRONMENT_ID, useRuntimeEnvironmentStore } from '../../stores/runtimeEnvironmentStore'
import { AgentIconBadge } from './AgentIconBadge'
import { ProjectConversationMigration } from './ProjectConversationMigration'
import { ProjectActivityPanel } from './ProjectActivityPanel'
import { ProjectImportPanel } from './ProjectImportPanel'
import { ProjectPathDialog } from './ProjectPathDialog'
import { ProjectRemoveDialog } from './ProjectRemoveDialog'
import { ProjectSkillLockPanel } from './ProjectSkillLockPanel'
import { SkillPathButton } from './SkillPathButton'
import { writeClipboardText } from '../../utils/clipboard'

type ProjectTab = 'overview' | 'skills' | 'mcp' | 'plugins' | 'instructions' | 'config' | 'conversations'

type ProjectTarget = Pick<ProjectAgentDetail, 'agentId' | 'displayName'>
const defaultTargets: ProjectTarget[] = [
  { agentId: 'codex', displayName: 'Codex' },
  { agentId: 'claude-code', displayName: 'Claude Code' },
]

function projectButtons(container: HTMLElement | null): HTMLButtonElement[] {
  return [...(container?.querySelectorAll<HTMLButtonElement>('button[data-project-id]') ?? [])]
}

function focusProjectList(sidebar: HTMLElement | null, index: number, projectId?: string) {
  if (!sidebar) return
  const rows = projectButtons(sidebar)
  const target = rows.find((row) => row.dataset.projectId === projectId)
    ?? rows[Math.min(Math.max(0, index), rows.length - 1)]
    ?? sidebar.querySelector<HTMLElement>('input[data-project-search]')
    ?? sidebar.querySelector<HTMLElement>('input:not(:disabled)')
    ?? sidebar.querySelector<HTMLElement>('button:not(:disabled)')
    ?? sidebar
  target.focus()
}

function navigateProjectButtons(event: KeyboardEvent<HTMLButtonElement>) {
  if (event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return
  const rows = projectButtons(event.currentTarget.parentElement)
  const index = rows.indexOf(event.currentTarget)
  let next: number
  switch (event.key) {
    case 'ArrowUp':
      next = Math.max(index - 1, 0)
      break
    case 'ArrowDown':
      next = Math.min(index + 1, rows.length - 1)
      break
    case 'Home':
      next = 0
      break
    case 'End':
      next = rows.length - 1
      break
    default:
      return
  }
  event.preventDefault()
  rows[next]?.focus()
}

export function ProjectManagementPage() {
  const { t } = useTranslation()
  const state = useSkillStoreV2()
  const { selectedProjectId, selectProject } = state
  const environmentId = useRuntimeEnvironmentStore((value) => value.selectedEnvironmentId)
  const environmentRevision = useRuntimeEnvironmentStore((value) => value.selectionRevision)
  const recent = useRuntimeEnvironmentStore((value) => value.recentProjects[environmentId])
  const sameHost = environmentId === state.runtimeEnvironmentId
  const [query, setQuery] = useState('')
  const [listAgent, setListAgent] = useState('')
  const [refreshingRevision, setRefreshingRevision] = useState<number | null>(null)
  const [removalFocus, setRemovalFocus] = useState<{ index: number; revision: number } | null>(null)
  const sidebarRef = useRef<HTMLElement>(null)
  const focusedProject = useRef<{ id: string; revision: number } | null>(null)
  const previousVisibleIds = useRef<string[]>([])
  const busy = refreshingRevision === environmentRevision

  const orderedProjects = useMemo(() => {
    if (!sameHost) return []
    const order = new Map(recent?.map((id, index) => [id, index]))
    const rank = (id: string) => order.get(id) ?? order.size
    return [...state.projects].sort((a, b) => Number(b.pinned) - Number(a.pinned) || rank(a.id) - rank(b.id))
  }, [state.projects, sameHost, recent])

  useEffect(() => {
    const current = useSkillStoreV2.getState()
    if (current.initialized && !current.startupScanInFlight) void current.loadOverview()
    void current.loadProjects(true)
  }, [])

  useEffect(() => {
    if (selectedProjectId || orderedProjects.length === 0) return
    const registered = new Set(orderedProjects.map((project) => project.id))
    const previous = recent?.find((id) => registered.has(id))
    void selectProject(previous ?? orderedProjects[0].id)
  }, [orderedProjects, recent, selectedProjectId, selectProject])

  useEffect(() => {
    setQuery('')
    setListAgent('')
  }, [environmentId])

  const detectedAgents = useMemo(() => new Map(orderedProjects.flatMap((project) =>
    Object.entries(project.detectedAgents),
  )), [orderedProjects])
  const activeListAgent = detectedAgents.has(listAgent) ? listAgent : ''
  const search = query.trim().toLowerCase()
  const filteredProjects = useMemo(() => orderedProjects.filter((project) =>
    (!activeListAgent || Object.hasOwn(project.detectedAgents, activeListAgent))
    && (!search || project.name.toLowerCase().includes(search) || project.rootPath.toLowerCase().includes(search)),
  ), [orderedProjects, activeListAgent, search])

  useLayoutEffect(() => {
    const previous = previousVisibleIds.current
    const visible = filteredProjects.map((project) => project.id)
    previousVisibleIds.current = visible
    if (removalFocus) {
      setRemovalFocus(null)
      if (removalFocus.revision === environmentRevision) focusProjectList(sidebarRef.current, removalFocus.index)
      return
    }
    const remembered = focusedProject.current
    if (remembered?.revision !== environmentRevision || document.activeElement !== document.body) return
    const index = previous.indexOf(remembered.id)
    if (index >= 0 && (previous.length !== visible.length || previous.some((id, offset) => id !== visible[offset]))) {
      focusProjectList(sidebarRef.current, index, remembered.id)
    }
  }, [environmentRevision, filteredProjects, removalFocus])

  const detail = sameHost && state.selectedProjectDetail?.id === state.selectedProjectId ? state.selectedProjectDetail : null
  const pinned = detail ? state.projects.find((project) => project.id === detail.id)?.pinned ?? detail.pinned : false

  const refreshProjects = async () => {
    setRefreshingRevision(environmentRevision)
    state.setError(null)
    try {
      await state.refreshProject(state.selectedProjectId)
    } finally {
      setRefreshingRevision((current) => current === environmentRevision ? null : current)
    }
  }

  const removeSelectedProject = async () => {
    if (!detail) return
    const view = captureProjectView(detail.id)
    const index = filteredProjects.findIndex((project) => project.id === detail.id)
    const removedSelection = await state.removeProject(detail.id, detail.rootPath)
    if (removedSelection && view.isRuntimeCurrent()) setRemovalFocus({ index, revision: environmentRevision })
  }

  return (
    <div className="sm2 sm2--projects">
      <div className="sm2__header sm2__header--stacked">
        <div>
          <h2 className="sm2__title">{t('skills.projectsTab')}</h2>
          <p className="sm2__header-subtitle">{t('skills.projectResources.subtitle')}</p>
        </div>
        <div className="sm2__tabs">
          <button className="sm2__btn" disabled={!sameHost || busy || state.projectDetailLoading} onClick={refreshProjects}>
            {t(busy ? 'skills.projectResources.refreshing' : 'skills.projectResources.refresh')}
          </button>
        </div>
      </div>

      {sameHost && state.error && <div className="sm2__error" role="alert">{state.error}</div>}

      <div className="sm2__project-layout">
        <aside className="sm2__project-sidebar settings-scroll" ref={sidebarRef} tabIndex={-1} aria-label={t('skills.projectsTab')}>
          {sameHost && <ProjectImportPanel key={`${environmentId}:${environmentRevision}`} environmentId={environmentId} />}

          {orderedProjects.length > 0 && <input
            className="sm2__search sm2__search--full"
            data-project-search
            value={query}
            onChange={(event) => setQuery(event.target.value)}
            aria-label={t('skills.projectLibrary.search')}
            placeholder={t('skills.projectLibrary.search')}
          />}

          {detectedAgents.size > 0 && (
            <select
              className="sm2__select sm2__project-agent-filter"
              aria-label={t('skills.projectLibrary.filterAgent')}
              value={activeListAgent}
              onChange={(event) => setListAgent(event.target.value)}
            >
              <option value="">{t('skills.projectLibrary.allAgents')}</option>
              {[...detectedAgents].sort((a, b) => a[1].localeCompare(b[1])).map(([id, name]) => <option key={id} value={id}>{name}</option>)}
            </select>
          )}

          {orderedProjects.length > 0 && (filteredProjects.length === 0 ? (
            <div className="sm2__empty sm2__empty--compact">{t('skills.projectLibrary.noResults')}</div>
          ) : (
            <div className="sm2__project-list">
              {filteredProjects.map((project) => (
                <button
                  key={project.id}
                  type="button"
                  data-project-id={project.id}
                  className={`sm2__project-item${state.selectedProjectId === project.id ? ' sm2__project-item--active' : ''}`}
                  aria-current={state.selectedProjectId === project.id ? 'true' : undefined}
                  onFocus={() => { focusedProject.current = { id: project.id, revision: environmentRevision } }}
                  onBlur={(event) => { if (event.relatedTarget) focusedProject.current = null }}
                  onKeyDown={navigateProjectButtons}
                  onClick={() => state.selectProject(project.id)}
                >
                  <strong>{project.pinned && <i className="sm2__project-star" aria-hidden="true">★ </i>}{project.name}</strong>
                  <code title={project.rootPath}>{project.rootPath}</code>
                  <span>
                    {t('skills.projectResources.summary', { agents: project.detectedAgentCount, skills: project.skillCount, tools: project.mcpCount + project.pluginCount })}
                  </span>
                </button>
              ))}
            </div>
          ))}
        </aside>

        <main className="sm2__project-canvas settings-scroll">
          {!detail ? (
            <div className="sm2__empty">
              {!sameHost || state.projectDetailLoading ? t('skills.projectResources.loading') : orderedProjects.length ? t('skills.projectResources.select') : t('skills.projectImport.empty')}
            </div>
          ) : (
            <ProjectDetailView
              key={`${environmentId}:${environmentRevision}:${detail.id}:${detail.rootPath}`}
              detail={detail}
              busy={state.projectDetailLoading}
              pinned={pinned}
              pinPending={state.projectPinUpdates[detail.id]?.pending ?? false}
              onPin={() => void state.setProjectPinned(detail.id, !pinned)}
              onScan={() => state.scanProject(detail.id)}
              onRemove={removeSelectedProject}
            />
          )}
        </main>
      </div>
    </div>
  )
}

function ProjectDetailView({
  detail,
  busy: projectDetailLoading,
  pinned,
  pinPending,
  onPin,
  onScan: scanProject,
  onRemove,
}: {
  detail: ProjectDetail
  busy: boolean
  pinned: boolean
  pinPending: boolean
  onPin: () => void
  onScan: () => Promise<void>
  onRemove: () => Promise<void>
}) {
  const { t } = useTranslation()
  const [tab, setTab] = useState<ProjectTab>('overview')
  const targets = detail.agents.length ? detail.agents : defaultTargets
  const [selection, setSelection] = useState({ id: targets[0].agentId, filtered: false })
  const target = targets.find((agent) => agent.agentId === selection.id)
  const activeAgent = selection.filtered ? detail.agents.find((agent) => agent.agentId === selection.id) : undefined
  if (selection.id && (!target || (selection.filtered && !activeAgent))) {
    setSelection({ id: '', filtered: false })
  }
  const [editingPath, setEditingPath] = useState(false)
  const [confirmRemoval, setConfirmRemoval] = useState(false)
  const [copying, setCopying] = useState(false)
  const [copyFeedback, setCopyFeedback] = useState<{ copied: true } | { error: string } | null>(null)
  const removeTriggerRef = useRef<HTMLButtonElement>(null)
  const restoreRemoveFocus = useRef(false)
  const local = useRuntimeEnvironmentStore((state) => state.selectedEnvironmentId === LOCAL_RUNTIME_ENVIRONMENT_ID)
  const environmentRevision = useRuntimeEnvironmentStore((state) => state.selectionRevision)
  const scanRecord = useSkillStoreV2((state) => state.projectScans[detail.id])
  const conversationMigration = local && isTauri()
  const scan = scanRecord?.revision === environmentRevision ? scanRecord : null
  const scanning = scan?.status === 'running'
  const scanError = scan?.status === 'failed' ? scan.error : null
  const visibleAgents = activeAgent ? [activeAgent] : detail.agents
  const instructions = activeAgent
    ? detail.instructions.filter((file) => file.agentId === activeAgent.agentId)
    : detail.instructions
  const skillCount = activeAgent?.skills.length ?? detail.skillCount
  const mcpCount = activeAgent?.mcpServers.length ?? detail.mcpCount
  const pluginCount = activeAgent?.plugins.length ?? detail.pluginCount
  const tabs: Array<{ id: ProjectTab; label: string }> = [
    { id: 'overview', label: t('skills.projectResources.overview') },
    { id: 'skills', label: `Skills (${skillCount})` },
    { id: 'mcp', label: `MCP (${mcpCount})` },
    { id: 'plugins', label: `Plugins (${pluginCount})` },
    { id: 'instructions', label: `${t('skills.projectResources.instructions')} (${instructions.length})` },
    { id: 'config', label: t('skills.projectResources.paths') },
  ]
  if (conversationMigration) tabs.push({ id: 'conversations', label: t('skills.conversationMigration.tab') })
  const health = [...detail.health, ...visibleAgents.flatMap((agent) => agent.health)].filter((issue) => issue.message !== scanError)

  useLayoutEffect(() => {
    if (confirmRemoval || !restoreRemoveFocus.current) return
    restoreRemoveFocus.current = false
    removeTriggerRef.current?.focus({ preventScroll: true })
  }, [confirmRemoval])

  const copyDirectory = async () => {
    const view = captureProjectView(detail.id)
    if (copying || !view.isSelected()) return
    setCopying(true)
    setCopyFeedback(null)
    try {
      await writeClipboardText(detail.rootPath)
      if (view.isSelected()) setCopyFeedback({ copied: true })
    } catch (error) {
      if (view.isSelected()) setCopyFeedback({ error: String(error) })
    } finally {
      if (view.isSelected()) setCopying(false)
    }
  }

  return (
    <div className="sm2__project-workspace">
      <div className="sm2__project-hero">
        <div className="sm2__project-hero-main">
          <h3>{detail.name}</h3>
          <code>{detail.rootPath}</code>
          <span>{detail.lastScannedAt ? t('skills.projectActivity.lastScan', { date: formatDate(detail.lastScannedAt) }) : t('skills.projectActivity.notScanned')}</span>
          {copyFeedback && ('copied' in copyFeedback
            ? <span role="status">{t('skills.projectPath.copied')}</span>
            : <span className="sm2__project-copy-error" role="alert">{t('skills.projectPath.copyFailed', { error: copyFeedback.error })}</span>)}
        </div>
        <div className="sm2__project-agent-chips">
          <button
            className={!activeAgent ? 'active' : ''}
            aria-pressed={!activeAgent}
            onClick={() => setSelection({ ...selection, filtered: false })}
          >
            {t('skills.projectLibrary.allAgents')}
          </button>
          {detail.agents.map((agent) => (
            <button
              key={agent.agentId}
              className={activeAgent === agent ? 'active' : ''}
              aria-pressed={activeAgent === agent}
              onClick={() => setSelection({ id: agent.agentId, filtered: true })}
            >
              <AgentIconBadge iconKey={agent.iconKey} title={agent.displayName} size={18} />
              {agent.displayName}
            </button>
          ))}
        </div>
        <div className="sm2__btn-row sm2__project-actions">
          <button
            type="button"
            className="sm2__btn"
            aria-label={t('skills.projectLibrary.favorite')}
            aria-pressed={pinned}
            aria-disabled={pinPending || undefined}
            onClick={onPin}
          >
            <span aria-hidden="true">{pinned ? '★ ' : '☆ '}</span>{t(pinned ? 'skills.projectLibrary.favorited' : 'skills.projectLibrary.favorite')}
          </button>
          {local && <SkillPathButton path={detail.rootPath} disabled={projectDetailLoading}>{t('skills.projectResources.open')}</SkillPathButton>}
          <button type="button" className="sm2__btn" aria-disabled={copying || undefined} onClick={() => void copyDirectory()}>{t('skills.projectPath.copy')}</button>
          <button className="sm2__btn" disabled={projectDetailLoading || scanning} onClick={() => void scanProject()}>{scanning ? t('skills.projectActivity.scanning') : t('skills.projectActivity.scan')}</button>
          <button className="sm2__btn" disabled={projectDetailLoading} onClick={() => setEditingPath(true)}>{t('skills.projectPath.change')}</button>
          <button
            type="button"
            ref={removeTriggerRef}
            className="sm2__btn sm2__btn--danger-ghost"
            disabled={projectDetailLoading}
            onClick={() => setConfirmRemoval(true)}
          >
            {t('skills.projectLibrary.remove')}
          </button>
        </div>
      </div>

      {editingPath && <ProjectPathDialog project={detail} onClose={() => setEditingPath(false)} />}
      {confirmRemoval && (
        <ProjectRemoveDialog
          project={detail}
          onRemove={onRemove}
          onCancel={() => {
            restoreRemoveFocus.current = true
            setConfirmRemoval(false)
          }}
        />
      )}

      {scanError && <div className="sm2__error" role="alert">{t('skills.projectActivity.scanFailed', { error: scanError })}</div>}
      {health.length > 0 && (
        <div className="sm2__notice sm2__notice--warn">
          {health.map((issue) => issue.message).join(' · ')}
        </div>
      )}

      <div className="sm2__project-stat-grid">
        <ProjectStat value={visibleAgents.length} label="Agent" />
        <ProjectStat value={skillCount} label="Skills" />
        <ProjectStat value={mcpCount} label="MCP" />
        <ProjectStat value={pluginCount} label="Plugins" />
        <ProjectStat value={instructions.length} label={t('skills.projectResources.instructions')} />
      </div>

      <ProjectInstallPanel
        detail={detail}
        targets={targets}
        target={target}
        onTargetChange={(id) => setSelection({ ...selection, id })}
      />
      {detail.skillLock && (
        <ProjectSkillLockPanel
          key={detail.id + ':' + detail.skillLock.revision}
          projectId={detail.id}
          lock={detail.skillLock}
        />
      )}

      <div className="sm2__subtabs">
        {tabs.map((item) => (
          <button
            key={item.id}
            className={`sm2__subtab${tab === item.id ? ' sm2__subtab--active' : ''}`}
            onClick={() => setTab(item.id)}
          >
            {item.label}
          </button>
        ))}
      </div>

      <div className="sm2__subtab-body">
        {tab === 'overview' && <>
          {conversationMigration && <ProjectActivityPanel project={detail} />}
          {!local && <p className="sm2__notice">{t('skills.projectActivity.localHistory')}</p>}
          <ProjectOverview agents={visibleAgents} />
        </>}
        {tab === 'skills' && <ProjectSkills projectId={detail.id} agents={visibleAgents} />}
        {tab === 'mcp' && <ProjectMcp agents={visibleAgents} />}
        {tab === 'plugins' && <ProjectPlugins agents={visibleAgents} />}
        {tab === 'instructions' && <ProjectInstructions files={instructions} agents={visibleAgents} />}
        {tab === 'config' && <ProjectConfig agents={visibleAgents} />}
        {tab === 'conversations' && conversationMigration && <ProjectConversationMigration projectId={detail.id} rootPath={detail.rootPath} />}
      </div>
    </div>
  )
}

function ProjectInstallPanel({ detail, targets, target, onTargetChange }: {
  detail: ProjectDetail
  targets: ProjectTarget[]
  target: ProjectTarget | undefined
  onTargetChange: (id: string) => void
}) {
  const { t } = useTranslation()
  const state = useSkillStoreV2()
  const [selectedSkillId, setSkillId] = useState('')
  const [selectedPackId, setPackId] = useState('')
  const [mode, setMode] = useState<'link' | 'copy'>(state.settings?.defaultDistributeMode || 'link')
  const [feedback, setFeedback] = useState<{
    status: 'applying' | 'applied' | 'failed'
    name: string
    agent: string
    error?: string
  } | null>(null)
  const busy = feedback?.status === 'applying'
  const skill = state.skills.find((item) => item.id === selectedSkillId) ?? state.skills[0]
  const pack = state.packs.find((item) => item.id === selectedPackId) ?? state.packs[0]

  const install = async (kind: 'skill' | 'pack') => {
    const item = kind === 'skill' ? skill : pack
    if (!target || !item || busy) return
    const view = captureProjectView(detail.id)
    if (!view.isSelected()) return
    const operation = { name: item.name || item.id, agent: target.displayName }
    setFeedback({ ...operation, status: 'applying' })
    state.setError(null)
    try {
      if (kind === 'skill') {
        await skillApiV2.installCenterSkillsToProject(detail.id, detail.rootPath, target.agentId, [item.id], mode)
      } else {
        await skillApiV2.installSkillPackToProject(detail.id, detail.rootPath, target.agentId, item.id, mode)
      }
      if (view.isSelected()) setFeedback({ ...operation, status: 'applied' })
      if (view.isRuntimeCurrent()) await state.refreshProject(detail.id)
    } catch (e) {
      if (view.isSelected()) setFeedback({ ...operation, status: 'failed', error: String(e) })
    }
  }

  return (
    <section className="sm2__project-install-panel">
      <div className="sm2__project-install-controls">
        <label>
          <span>{t('skills.projectResources.target')}</span>
          <select className="sm2__select" value={target?.agentId ?? ''} title={target?.displayName} onChange={(event) => onTargetChange(event.target.value)}>
            {!target && <option value="" disabled>{t('skills.projectResources.chooseTarget')}</option>}
            {targets.map((agent) => (
              <option key={agent.agentId} value={agent.agentId}>{agent.displayName}</option>
            ))}
          </select>
        </label>
        <label>
          <span>{t('skills.projectResources.mode')}</span>
          <select className="sm2__select" value={mode} disabled={busy} onChange={(event) => setMode(event.target.value as 'link' | 'copy')}>
            <option value="link">{t('skills.mode.link')}</option>
            <option value="copy">{t('skills.mode.copy')}</option>
          </select>
        </label>
        <div className="sm2__project-install-choice">
          <label>
            <span>{t('skills.projectResources.skill')}</span>
            <select className="sm2__select" value={skill?.id ?? ''} title={skill?.name || skill?.id} onChange={(event) => setSkillId(event.target.value)} disabled={busy || !skill}>
              {!skill ? (
                <option value="">{t('skills.projectResources.noSkills')}</option>
              ) : state.skills.map((skill) => (
                <option key={skill.id} value={skill.id}>{skill.name || skill.id}</option>
              ))}
            </select>
          </label>
          <button className="sm2__btn sm2__btn--primary" disabled={busy || !target || !skill} onClick={() => void install('skill')}>
            {t('skills.projectResources.install')}
          </button>
        </div>
        <div className="sm2__project-install-choice">
          <label>
            <span>{t('skills.projectResources.pack')}</span>
            <select className="sm2__select" value={pack?.id ?? ''} title={pack?.name} onChange={(event) => setPackId(event.target.value)} disabled={busy || !pack}>
              {!pack ? (
                <option value="">{t('skills.projectResources.noPacks')}</option>
              ) : state.packs.map((pack) => (
                <option key={pack.id} value={pack.id}>{pack.name}</option>
              ))}
            </select>
          </label>
          <button className="sm2__btn" disabled={busy || !target || !pack} onClick={() => void install('pack')}>
            {t('skills.projectResources.applyPack')}
          </button>
        </div>
      </div>
      {!target && <p role="status" className="sm2__notice sm2__notice--warn">{t('skills.projectResources.targetUnavailable')}</p>}
      {feedback && (
        <p
          role={feedback.status === 'failed' ? 'alert' : 'status'}
          className={feedback.status === 'failed' ? 'sm2__error' : `sm2__notice sm2__notice--${busy ? 'info' : 'ok'}`}
        >
          {t(`skills.projectResources.${feedback.status}`, feedback)}
        </p>
      )}
    </section>
  )
}

function ProjectOverview({ agents }: { agents: ProjectAgentDetail[] }) {
  const { t } = useTranslation()
  if (agents.length === 0) return <div className="sm2__empty sm2__empty--compact">{t('skills.projectResources.noAgents')}</div>
  return (
    <section className="sm2__panel sm2__project-matrix">
      <div className="sm2__project-matrix-head">
        <span>Agent</span>
        <span>Skills</span>
        <span>MCP</span>
        <span>Plugins</span>
        <span>{t('skills.projectResources.configuration')}</span>
      </div>
      {agents.map((agent) => (
        <div key={agent.agentId} className="sm2__project-matrix-row">
          <strong><AgentIconBadge iconKey={agent.iconKey} title={agent.displayName} size={22} />{agent.displayName}</strong>
          <span>{agent.skills.length}</span>
          <span>{agent.mcpServers.length}</span>
          <span>{agent.plugins.length}</span>
          <code>{agent.configPaths[0] || agent.skillsDirs[0] || t('skills.projectResources.notDetected')}</code>
        </div>
      ))}
    </section>
  )
}

function ProjectSkills({ projectId, agents }: { projectId: string; agents: ProjectAgentDetail[] }) {
  const { t } = useTranslation()
  const state = useSkillStoreV2()
  const [importing, setImporting] = useState<string | null>(null)
  const skills = agents.flatMap((agent) => agent.skills.map((skill) => ({ agent, skill })))

  const importSkill = async (agent: ProjectAgentDetail, skill: ProjectSkillItem) => {
    const view = captureProjectView(projectId)
    if (!view.isSelected()) return
    setImporting(`${agent.agentId}:${skill.path}`)
    state.setError(null)
    try {
      const input = {
        sourcePath: skill.path,
        sourceType: 'project_import',
        importedFromAgent: agent.agentId,
        importedFromPath: skill.path,
        importMode: 'copy' as const,
      }
      const preview = await skillApiV2.previewAddCenterSkill(input)
      if (!view.isRuntimeCurrent()) return
      if (preview.blockers.length > 0) {
        if (view.isSelected()) {
          state.setError(preview.blockers.map((blocker) => blocker.reason || t('skills.projectResources.importFailed', { name: blocker.proposedSkillId })).join(' · '))
        }
        return
      }
      await skillApiV2.executeAddCenterSkill(input, preview.candidates.map((candidate) => ({
        skillId: candidate.skillId,
        proposedSkillId: candidate.proposedSkillId,
        resolution: candidate.action === 'update' ? 'update' : 'create',
      })))
      if (!view.isRuntimeCurrent()) return
      await state.loadOverview(true)
      if (view.isRuntimeCurrent()) await state.scanProject(projectId)
    } catch (e) {
      if (view.isSelected()) state.setError(String(e))
    } finally {
      setImporting(null)
    }
  }

  if (skills.length === 0) return <div className="sm2__empty sm2__empty--compact">{t('skills.projectResources.emptySkills')}</div>
  return (
    <div className="sm2__project-skill-grid">
      {skills.map(({ agent, skill }) => {
        const importKey = `${agent.agentId}:${skill.path}`
        return (
          <article key={importKey} className="sm2__project-skill-card">
            <div className="sm2__project-skill-head">
              <AgentIconBadge iconKey={agent.iconKey} title={agent.displayName} size={24} />
              <div>
                <strong>{skill.name || skill.id}</strong>
                <span>{t(`skills.projectResources.status.${skill.status}`, { defaultValue: skill.status })}</span>
              </div>
            </div>
            {skill.description && <p>{skill.description}</p>}
            <code>{skill.path}</code>
            <div className="sm2__btn-row">
              <SkillPathButton path={skill.path} action="reveal">{t('skills.projectResources.reveal')}</SkillPathButton>
              <button className="sm2__btn sm2__btn--primary" disabled={importing === importKey} onClick={() => importSkill(agent, skill)}>
                {t(importing === importKey ? 'skills.projectResources.importing' : skill.status === 'centerDiff' ? 'skills.projectResources.update' : 'skills.projectResources.import')}
              </button>
            </div>
          </article>
        )
      })}
    </div>
  )
}

function ProjectMcp({ agents }: { agents: ProjectAgentDetail[] }) {
  const { t } = useTranslation()
  const servers = agents.flatMap((agent) => agent.mcpServers.map((server) => ({ agent, server })))
  if (servers.length === 0) return <div className="sm2__empty sm2__empty--compact">{t('skills.projectResources.emptyMcp')}</div>
  return (
    <div className="sm2__project-object-list">
      {servers.map(({ agent, server }) => (
        <div key={`${agent.agentId}:${server.name}`} className="sm2__project-object-row">
          <AgentIconBadge iconKey={agent.iconKey} title={agent.displayName} size={22} />
          <div>
            <strong>{server.name}</strong>
            <span>{server.valid ? t('skills.projectResources.configured') : server.message}</span>
            <code>{[server.command, ...server.args].filter(Boolean).join(' ')}</code>
          </div>
        </div>
      ))}
    </div>
  )
}

function ProjectPlugins({ agents }: { agents: ProjectAgentDetail[] }) {
  const { t } = useTranslation()
  const plugins = agents.flatMap((agent) => agent.plugins.map((plugin) => ({ agent, plugin })))
  if (plugins.length === 0) return <div className="sm2__empty sm2__empty--compact">{t('skills.projectResources.emptyPlugins')}</div>
  return (
    <div className="sm2__project-object-list">
      {plugins.map(({ agent, plugin }) => (
        <div key={`${agent.agentId}:${plugin.id}`} className="sm2__project-object-row">
          <AgentIconBadge iconKey={agent.iconKey} title={agent.displayName} size={22} />
          <div>
            <strong>{plugin.name || plugin.id}</strong>
            <span>{plugin.enabled === null ? t('skills.pluginManagement.unknownTag') : t(plugin.enabled ? 'skills.projectResources.enabled' : 'skills.projectResources.disabled')}{plugin.source ? ` · ${plugin.source}` : ''}</span>
            <code>{plugin.id}</code>
          </div>
        </div>
      ))}
    </div>
  )
}

function ProjectInstructions({ files, agents }: { files: ProjectInstructionFile[]; agents: ProjectAgentDetail[] }) {
  const { t } = useTranslation()
  if (files.length === 0) return <div className="sm2__empty sm2__empty--compact">{t('skills.projectResources.emptyInstructions')}</div>
  return (
    <div className="sm2__project-object-list">
      {files.map((file) => (
        <div key={`${file.agentId}:${file.path}`} className="sm2__project-object-row">
          <AgentIconBadge iconKey={file.agentId} title={file.agentId} size={22} />
          <div>
            <strong>{t('skills.projectResources.agentInstructions', {
              agent: agents.find((agent) => agent.agentId === file.agentId)?.displayName ?? file.agentId,
            })}</strong>
            <span>{file.bytes ? `${Math.round(file.bytes / 1024)} KB` : t('skills.projectResources.detected')}</span>
            <code>{file.path}</code>
          </div>
          <SkillPathButton path={file.path}>{t('skills.projectResources.open')}</SkillPathButton>
        </div>
      ))}
    </div>
  )
}

function ProjectConfig({ agents }: { agents: ProjectAgentDetail[] }) {
  const { t } = useTranslation()
  const paths = agents.flatMap((agent) => [
    ...agent.skillsDirs.map((path) => ({ agent, label: t('skills.projectResources.skillsDir'), path })),
    ...agent.configPaths.map((path) => ({ agent, label: t('skills.projectResources.configuration'), path })),
    ...agent.mcpConfigPaths.map((path) => ({ agent, label: t('skills.projectResources.mcpConfig'), path })),
    ...agent.pluginConfigPaths.map((path) => ({ agent, label: t('skills.projectResources.pluginConfig'), path })),
  ])
  if (paths.length === 0) return <div className="sm2__empty sm2__empty--compact">{t('skills.projectResources.emptyPaths')}</div>
  return (
    <div className="sm2__project-object-list">
      {paths.map(({ agent, label, path }) => (
        <div key={`${agent.agentId}:${label}:${path}`} className="sm2__project-object-row">
          <AgentIconBadge iconKey={agent.iconKey} title={agent.displayName} size={22} />
          <div>
            <strong>{label}</strong>
            <span>{agent.displayName}</span>
            <code>{path}</code>
          </div>
          <SkillPathButton path={path} action="reveal">{t('skills.projectResources.reveal')}</SkillPathButton>
        </div>
      ))}
    </div>
  )
}

function ProjectStat({ value, label }: { value: number; label: string }) {
  return (
    <div className="sm2__project-stat">
      <strong>{value}</strong>
      <span>{label}</span>
    </div>
  )
}

function formatDate(value: string) {
  try {
    return new Date(value).toLocaleString()
  } catch {
    return value
  }
}
