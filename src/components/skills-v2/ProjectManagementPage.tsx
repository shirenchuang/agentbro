import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import type { KeyboardEvent } from 'react'
import { useTranslation } from 'react-i18next'
import { captureProjectView, useSkillStoreV2 } from '../../stores/skillStoreV2'
import { skillApiV2 } from '../../services/skillApiV2'
import type { ProjectAgentDetail, ProjectDetail, ProjectSkillItem } from '../../services/skillApiV2'
import { isTauri } from '../../services/tauriApi'
import { LOCAL_RUNTIME_ENVIRONMENT_ID, useRuntimeEnvironmentStore } from '../../stores/runtimeEnvironmentStore'
import { AgentIconBadge } from './AgentIconBadge'
import { ProjectConversationMigration } from './ProjectConversationMigration'
import { ProjectActivityPanel } from './ProjectActivityPanel'
import { ProjectImportPanel } from './ProjectImportPanel'
import { ProjectPathDialog } from './ProjectPathDialog'
import { ProjectRemoveDialog } from './ProjectRemoveDialog'
import { ProjectSkillLockPanel } from './ProjectSkillLockPanel'
import { writeClipboardText } from './clipboard'

type ProjectTab = 'overview' | 'skills' | 'mcp' | 'plugins' | 'instructions' | 'config' | 'conversations'

function runProjectPathAction(action: () => Promise<void>) {
  const view = captureProjectView(useSkillStoreV2.getState().selectedProjectId)
  if (!view.isSelected()) return
  void action().catch((error: unknown) => {
    if (view.isSelected()) useSkillStoreV2.getState().setError(String(error))
  })
}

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
  const [tab, setTab] = useState<ProjectTab>('overview')
  const [agentFilter, setAgentFilter] = useState('all')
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

  useEffect(() => {
    setTab('overview')
    setAgentFilter('all')
  }, [state.selectedProjectId])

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
          <h2 className="sm2__title">项目</h2>
          <p className="sm2__header-subtitle">按项目查看 Claude / Codex 的 Skills、技能包、MCP、插件与指令文件。</p>
        </div>
        <div className="sm2__tabs">
          <button className="sm2__btn" disabled={!sameHost || busy || state.projectDetailLoading} onClick={refreshProjects}>
            {busy ? '刷新中…' : '刷新项目'}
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
                    {project.detectedAgentCount} Agent · {project.skillCount} Skills · {project.mcpCount + project.pluginCount} MCP/插件
                  </span>
                </button>
              ))}
            </div>
          ))}
        </aside>

        <main className="sm2__project-canvas settings-scroll">
          {!detail ? (
            <div className="sm2__empty">
              {!sameHost || state.projectDetailLoading ? '加载项目详情…' : orderedProjects.length ? '选择或导入一个项目' : t('skills.projectImport.empty')}
            </div>
          ) : (
            <ProjectDetailView
              key={`${environmentId}:${environmentRevision}:${detail.id}:${detail.rootPath}`}
              detail={detail}
              tab={tab}
              onTab={setTab}
              agentFilter={agentFilter}
              onAgentFilter={setAgentFilter}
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
  tab,
  onTab,
  agentFilter,
  onAgentFilter,
  busy: projectDetailLoading,
  pinned,
  pinPending,
  onPin,
  onScan: scanProject,
  onRemove,
}: {
  detail: ProjectDetail
  tab: ProjectTab
  onTab: (tab: ProjectTab) => void
  agentFilter: string
  onAgentFilter: (agentId: string) => void
  busy: boolean
  pinned: boolean
  pinPending: boolean
  onPin: () => void
  onScan: () => Promise<void>
  onRemove: () => Promise<void>
}) {
  const { t } = useTranslation()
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
  const tabs: Array<{ id: ProjectTab; label: string }> = [
    { id: 'overview', label: '概览' },
    { id: 'skills', label: `Skills (${detail.skillCount})` },
    { id: 'mcp', label: `MCP (${detail.mcpCount})` },
    { id: 'plugins', label: `Plugins (${detail.pluginCount})` },
    { id: 'instructions', label: `指令 (${detail.instructionCount})` },
    { id: 'config', label: '路径' },
  ]
  if (conversationMigration) tabs.push({ id: 'conversations', label: t('skills.conversationMigration.tab') })
  const visibleAgents = agentFilter === 'all'
    ? detail.agents
    : detail.agents.filter((agent) => agent.agentId === agentFilter)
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
          <button className={agentFilter === 'all' ? 'active' : ''} onClick={() => onAgentFilter('all')}>
            全部
          </button>
          {detail.agents.map((agent) => (
            <button
              key={agent.agentId}
              className={agentFilter === agent.agentId ? 'active' : ''}
              onClick={() => onAgentFilter(agent.agentId)}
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
          <button className="sm2__btn" disabled={projectDetailLoading} onClick={() => runProjectPathAction(() => skillApiV2.openPath(detail.rootPath))}>打开</button>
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
          {health.map((issue) => issue.message).join('；')}
        </div>
      )}

      <div className="sm2__project-stat-grid">
        <ProjectStat value={detail.detectedAgentCount} label="Agent" />
        <ProjectStat value={detail.skillCount} label="Skills" />
        <ProjectStat value={detail.mcpCount} label="MCP" />
        <ProjectStat value={detail.pluginCount} label="Plugins" />
        <ProjectStat value={detail.instructionCount} label="指令文件" />
      </div>

      <ProjectInstallPanel detail={detail} />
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
            onClick={() => onTab(item.id)}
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
        {tab === 'instructions' && <ProjectInstructions detail={detail} agentFilter={agentFilter} />}
        {tab === 'config' && <ProjectConfig agents={visibleAgents} />}
        {tab === 'conversations' && conversationMigration && <ProjectConversationMigration projectId={detail.id} rootPath={detail.rootPath} />}
      </div>
    </div>
  )
}

function ProjectInstallPanel({ detail }: { detail: ProjectDetail }) {
  const state = useSkillStoreV2()
  const agentChoices = useMemo(() => {
    if (detail.agents.length > 0) {
      return detail.agents.map((agent) => ({ agentId: agent.agentId, displayName: agent.displayName }))
    }
    return [
      { agentId: 'codex', displayName: 'Codex' },
      { agentId: 'claude-code', displayName: 'Claude Code' },
    ]
  }, [detail.agents])
  const [selectedAgentId, setAgentId] = useState(agentChoices[0]?.agentId ?? 'codex')
  const [selectedSkillId, setSkillId] = useState('')
  const [selectedPackId, setPackId] = useState('')
  const [mode, setMode] = useState<'link' | 'copy'>(state.settings?.defaultDistributeMode || 'link')
  const [busy, setBusy] = useState(false)
  const agentId = agentChoices.find((agent) => agent.agentId === selectedAgentId)?.agentId ?? agentChoices[0]?.agentId ?? 'codex'
  const skillId = state.skills.find((skill) => skill.id === selectedSkillId)?.id ?? state.skills[0]?.id ?? ''
  const packId = state.packs.find((pack) => pack.id === selectedPackId)?.id ?? state.packs[0]?.id ?? ''

  const install = async (apply: () => Promise<ProjectDetail>) => {
    const view = captureProjectView(detail.id)
    if (!view.isSelected()) return
    setBusy(true)
    state.setError(null)
    try {
      await apply()
      if (view.isRuntimeCurrent()) await state.refreshProject(detail.id)
    } catch (e) {
      if (view.isSelected()) state.setError(String(e))
    } finally {
      setBusy(false)
    }
  }

  const installSkill = () => install(() => skillApiV2.installCenterSkillsToProject(detail.id, detail.rootPath, agentId, [skillId], mode))
  const applyPack = () => install(() => skillApiV2.installSkillPackToProject(detail.id, detail.rootPath, agentId, packId, mode))

  return (
    <section className="sm2__project-install-panel">
      <div className="sm2__project-install-controls">
        <label>
          <span>目标 Agent</span>
          <select className="sm2__select" value={agentId} onChange={(event) => setAgentId(event.target.value)}>
            {agentChoices.map((agent) => (
              <option key={agent.agentId} value={agent.agentId}>{agent.displayName}</option>
            ))}
          </select>
        </label>
        <label>
          <span>模式</span>
          <select className="sm2__select" value={mode} onChange={(event) => setMode(event.target.value as 'link' | 'copy')}>
            <option value="link">链接</option>
            <option value="copy">复制</option>
          </select>
        </label>
        <div className="sm2__project-install-choice">
          <label>
            <span>中心库 Skill</span>
            <select className="sm2__select" value={skillId} onChange={(event) => setSkillId(event.target.value)} disabled={state.skills.length === 0}>
              {state.skills.length === 0 ? (
                <option value="">中心库为空</option>
              ) : state.skills.map((skill) => (
                <option key={skill.id} value={skill.id}>{skill.name || skill.id}</option>
              ))}
            </select>
          </label>
          <button className="sm2__btn sm2__btn--primary" disabled={busy || !skillId} onClick={installSkill}>
            安装 Skill
          </button>
        </div>
        <div className="sm2__project-install-choice">
          <label>
            <span>技能包</span>
            <select className="sm2__select" value={packId} onChange={(event) => setPackId(event.target.value)} disabled={state.packs.length === 0}>
              {state.packs.length === 0 ? (
                <option value="">暂无技能包</option>
              ) : state.packs.map((pack) => (
                <option key={pack.id} value={pack.id}>{pack.name}</option>
              ))}
            </select>
          </label>
          <button className="sm2__btn" disabled={busy || !packId} onClick={applyPack}>
            应用技能包
          </button>
        </div>
      </div>
    </section>
  )
}

function ProjectOverview({ agents }: { agents: ProjectAgentDetail[] }) {
  if (agents.length === 0) return <div className="sm2__empty sm2__empty--compact">没有检测到项目级 Agent 配置</div>
  return (
    <section className="sm2__panel sm2__project-matrix">
      <div className="sm2__project-matrix-head">
        <span>Agent</span>
        <span>Skills</span>
        <span>MCP</span>
        <span>Plugins</span>
        <span>配置</span>
      </div>
      {agents.map((agent) => (
        <div key={agent.agentId} className="sm2__project-matrix-row">
          <strong><AgentIconBadge iconKey={agent.iconKey} title={agent.displayName} size={22} />{agent.displayName}</strong>
          <span>{agent.skills.length}</span>
          <span>{agent.mcpServers.length}</span>
          <span>{agent.plugins.length}</span>
          <code>{agent.configPaths[0] || agent.skillsDirs[0] || '未检测'}</code>
        </div>
      ))}
    </section>
  )
}

function ProjectSkills({ projectId, agents }: { projectId: string; agents: ProjectAgentDetail[] }) {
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
          state.setError(preview.blockers.map((blocker) => blocker.reason || `${blocker.proposedSkillId} 无法导入`).join('；'))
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

  if (skills.length === 0) return <div className="sm2__empty sm2__empty--compact">没有项目级 Skills</div>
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
                <span>{projectSkillStatusLabel(skill.status)}</span>
              </div>
            </div>
            {skill.description && <p>{skill.description}</p>}
            <code>{skill.path}</code>
            <div className="sm2__btn-row">
              <button className="sm2__btn" onClick={() => runProjectPathAction(() => skillApiV2.revealPath(skill.path))}>定位</button>
              <button className="sm2__btn sm2__btn--primary" disabled={importing === importKey} onClick={() => importSkill(agent, skill)}>
                {importing === importKey ? '导入中…' : skill.status === 'centerDiff' ? '更新中心库' : '导入中心库'}
              </button>
            </div>
          </article>
        )
      })}
    </div>
  )
}

function ProjectMcp({ agents }: { agents: ProjectAgentDetail[] }) {
  const servers = agents.flatMap((agent) => agent.mcpServers.map((server) => ({ agent, server })))
  if (servers.length === 0) return <div className="sm2__empty sm2__empty--compact">没有项目级 MCP 配置</div>
  return (
    <div className="sm2__project-object-list">
      {servers.map(({ agent, server }) => (
        <div key={`${agent.agentId}:${server.name}`} className="sm2__project-object-row">
          <AgentIconBadge iconKey={agent.iconKey} title={agent.displayName} size={22} />
          <div>
            <strong>{server.name}</strong>
            <span>{server.valid ? 'configured' : server.message}</span>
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
  if (plugins.length === 0) return <div className="sm2__empty sm2__empty--compact">没有项目级 Plugin 配置</div>
  return (
    <div className="sm2__project-object-list">
      {plugins.map(({ agent, plugin }) => (
        <div key={`${agent.agentId}:${plugin.id}`} className="sm2__project-object-row">
          <AgentIconBadge iconKey={agent.iconKey} title={agent.displayName} size={22} />
          <div>
            <strong>{plugin.name || plugin.id}</strong>
            <span>{plugin.enabled === null ? t('skills.pluginManagement.unknownTag') : plugin.enabled ? '已启用' : '已禁用'}{plugin.source ? ` · ${plugin.source}` : ''}</span>
            <code>{plugin.id}</code>
          </div>
        </div>
      ))}
    </div>
  )
}

function ProjectInstructions({ detail, agentFilter }: { detail: ProjectDetail; agentFilter: string }) {
  const files = agentFilter === 'all'
    ? detail.instructions
    : detail.instructions.filter((file) => file.agentId === agentFilter)
  if (files.length === 0) return <div className="sm2__empty sm2__empty--compact">没有检测到指令文件</div>
  return (
    <div className="sm2__project-object-list">
      {files.map((file) => (
        <div key={`${file.agentId}:${file.path}`} className="sm2__project-object-row">
          <AgentIconBadge iconKey={file.agentId} title={file.agentId} size={22} />
          <div>
            <strong>{instructionLabel(file.agentId)}</strong>
            <span>{file.bytes ? `${Math.round(file.bytes / 1024)} KB` : '已检测'}</span>
            <code>{file.path}</code>
          </div>
          <button className="sm2__btn" onClick={() => runProjectPathAction(() => skillApiV2.openPath(file.path))}>打开</button>
        </div>
      ))}
    </div>
  )
}

function ProjectConfig({ agents }: { agents: ProjectAgentDetail[] }) {
  const paths = agents.flatMap((agent) => [
    ...agent.skillsDirs.map((path) => ({ agent, label: 'Skills 目录', path })),
    ...agent.configPaths.map((path) => ({ agent, label: '配置', path })),
    ...agent.mcpConfigPaths.map((path) => ({ agent, label: 'MCP 配置', path })),
    ...agent.pluginConfigPaths.map((path) => ({ agent, label: 'Plugin 配置', path })),
  ])
  if (paths.length === 0) return <div className="sm2__empty sm2__empty--compact">没有检测到项目级路径</div>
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
            <button className="sm2__btn" onClick={() => runProjectPathAction(() => skillApiV2.revealPath(path))}>定位</button>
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

function projectSkillStatusLabel(status: string) {
  const labels: Record<string, string> = {
    projectOnly: '仅项目内',
    centerSynced: '已同步中心库',
    centerDiff: '与中心库不同',
  }
  return labels[status] || status
}

function instructionLabel(agentId: string) {
  if (agentId === 'codex') return 'Codex 指令'
  if (agentId === 'claude-code') return 'Claude 指令'
  return '项目指令'
}

function formatDate(value: string) {
  try {
    return new Date(value).toLocaleString()
  } catch {
    return value
  }
}
