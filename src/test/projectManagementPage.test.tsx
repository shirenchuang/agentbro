import { beforeEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import '@testing-library/jest-dom/vitest'
import { ProjectManagementPage } from '../components/skills-v2/ProjectManagementPage'
import * as clipboard from '../components/skills-v2/clipboard'
import { SkillManagerShell } from '../components/skills-v2/SkillManagerShell'
import { SettingsSidebar } from '../components/settings/SettingsSidebar'
import { skillApiV2 } from '../services/skillApiV2'
import * as tauriApi from '../services/tauriApi'
import { open as openDialog, save as saveDialog } from '@tauri-apps/plugin-dialog'
import * as tauriPath from '@tauri-apps/api/path'
import { PhysicalPosition } from '@tauri-apps/api/dpi'
import { getCurrentWebview, type Webview } from '@tauri-apps/api/webview'
import { LOCAL_RUNTIME_ENVIRONMENT_ID, useRuntimeEnvironmentStore } from '../stores/runtimeEnvironmentStore'
import { useRemoteServerStore } from '../stores/remoteServerStore'
import { useSkillStoreV2 } from '../stores/skillStoreV2'
import i18n from '../i18n'
import type { AddCenterSkillPreview, ProjectActivity, ProjectCandidate, ProjectDetail, ProjectDiscovery, SkillManagerOverview, SkillSummary } from '../services/skillApiV2'

vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn().mockResolvedValue(undefined) }))
vi.mock('@tauri-apps/plugin-shell', () => ({ open: vi.fn().mockResolvedValue(undefined) }))
vi.mock('@tauri-apps/plugin-dialog', () => ({ open: vi.fn(), save: vi.fn() }))
vi.mock('@tauri-apps/api/path', { spy: true })
vi.mock('@tauri-apps/api/webview', { spy: true })

function makeSkill(): SkillSummary {
  return {
    id: 'release-checklist',
    name: 'Release Checklist',
    description: 'Release workflow',
    skillType: 'skill',
    sourceType: 'local_folder',
    sourceUri: null,
    centerPath: '/center/release-checklist',
    currentHash: 'hash-center',
    status: 'ok',
    installedAgents: [],
  }
}

function makeOverview(skill: SkillSummary): SkillManagerOverview {
  return {
    metrics: { centerSkillCount: 1, targetCount: 0, unmanagedCount: 0, issueCount: 0 },
    skills: [skill],
    agents: [],
    packs: [
      { id: 'default', name: '全量技能包', description: '', tags: [], memberCount: 1, appliedAgentCount: 0, healthy: true },
    ],
    issues: [],
    settings: {
      centerPath: '~/.agentbro/skills',
      sqlitePath: '~/.agentbro/skill-manager.db',
      defaultDistributeMode: 'link',
      linkFailPolicy: 'ask',
      startupScan: true,
      showUnmanaged: true,
    },
  }
}

function makeProject(): ProjectDetail {
  return {
    id: 'project-1',
    name: 'agentbro',
    rootPath: '/Users/me/agentbro',
    createdAt: '2026-06-19T00:00:00Z',
    updatedAt: '2026-06-19T00:00:00Z',
    lastScannedAt: '2026-06-19T00:00:00Z',
    pinned: false,
    detectedAgents: { codex: 'Codex' },
    detectedAgentCount: 1,
    skillCount: 1,
    mcpCount: 1,
    pluginCount: 1,
    instructionCount: 1,
    issueCount: 0,
    agents: [
      {
        agentId: 'codex',
        displayName: 'Codex',
        iconKey: 'codex',
        skillsDirs: ['/Users/me/agentbro/.agents/skills'],
        configPaths: ['/Users/me/agentbro/.codex/config.toml'],
        mcpConfigPaths: ['/Users/me/agentbro/.codex/config.toml'],
        pluginConfigPaths: ['/Users/me/agentbro/.codex/config.toml'],
        skills: [
          {
            id: 'project-review',
            name: 'project-review',
            description: 'Project workflow',
            agentId: 'codex',
            path: '/Users/me/agentbro/.agents/skills/project-review',
            hash: 'hash-project',
            status: 'projectOnly',
            importable: true,
          },
        ],
        mcpServers: [
          { name: 'context7', command: 'npx', args: ['-y', '@upstash/context7-mcp'], valid: true, message: 'configured' },
        ],
        plugins: [
          { id: 'documents@openai-primary-runtime', name: 'documents@openai-primary-runtime', version: null, enabled: true, source: 'project-config' },
        ],
        health: [],
      },
    ],
    instructions: [
      { agentId: 'codex', path: '/Users/me/agentbro/AGENTS.md', exists: true, bytes: 2048 },
    ],
    health: [],
  }
}

function deferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (error: Error) => void
  const promise = new Promise<T>((resolvePromise, rejectPromise) => {
    resolve = resolvePromise
    reject = rejectPromise
  })
  return { promise, resolve, reject }
}

function alternateProject(): ProjectDetail {
  return { ...makeProject(), id: 'project-2', name: 'Second project', rootPath: '/Users/me/second' }
}

function multiAgentProject(): ProjectDetail {
  const project = makeProject()
  project.detectedAgents['claude-code'] = 'Claude Code'
  project.detectedAgentCount = 2
  project.agents.push({
    agentId: 'claude-code', displayName: 'Claude Code', iconKey: 'claude-code',
    skillsDirs: ['.claude/skills'], configPaths: [], mcpConfigPaths: [], pluginConfigPaths: [],
    skills: [], mcpServers: [], plugins: [], health: [],
  })
  return project
}

function candidate(path: string, overrides: Partial<ProjectCandidate> = {}): ProjectCandidate {
  return { path, name: 'Example repo', sources: ['codex', 'claude-code'], lastUsedAt: null, directoryAvailable: true, registeredProjectId: null, git: null, ...overrides }
}

describe('ProjectManagementPage', () => {
  beforeEach(async () => {
    cleanup()
    await i18n.changeLanguage('zh')
    vi.restoreAllMocks()
    useRuntimeEnvironmentStore.getState().selectEnvironment(LOCAL_RUNTIME_ENVIRONMENT_ID)
    useRuntimeEnvironmentStore.setState({ recentProjects: {} })
    useRemoteServerStore.setState({ remoteHosts: [] })
    const skill = makeSkill()
    const project = makeProject()
    useSkillStoreV2.setState({
      runtimeEnvironmentId: LOCAL_RUNTIME_ENVIRONMENT_ID,
      activeTab: 'projects',
      skills: [skill],
      packs: makeOverview(skill).packs,
      projects: [project],
      projectPinUpdates: {},
      selectedProjectId: null,
      selectedProjectDetail: null,
      projectDetailLoading: false,
      projectScans: {},
      loading: false,
      error: null,
      settings: makeOverview(skill).settings,
      overview: makeOverview(skill),
      initialized: true,
    })
    vi.spyOn(skillApiV2, 'overview').mockResolvedValue(makeOverview(skill))
    vi.spyOn(skillApiV2, 'listProjects').mockResolvedValue([project])
    vi.spyOn(skillApiV2, 'getProjectDetail').mockResolvedValue(project)
    vi.spyOn(skillApiV2, 'getProjectActivity').mockResolvedValue({ git: null, conversations: [], unavailableSources: [] })
  })

  it('imports a folder chosen from the native picker and opens its overview', async () => {
    await i18n.changeLanguage('en')
    vi.spyOn(tauriApi, 'isTauri').mockReturnValue(true)
    const project = { ...alternateProject(), rootPath: 'C:\\Users\\me\\Second project' }
    useSkillStoreV2.setState({ projects: [] })
    vi.mocked(skillApiV2.listProjects).mockResolvedValueOnce([]).mockResolvedValue([project])
    vi.mocked(skillApiV2.getProjectDetail).mockResolvedValue(project)
    vi.mocked(openDialog).mockResolvedValue(project.rootPath)
    const add = vi.spyOn(skillApiV2, 'addProject').mockResolvedValue(project)
    render(<ProjectManagementPage />)

    fireEvent.click(await screen.findByRole('button', { name: 'Choose project folder' }))
    expect(await screen.findByRole('heading', { name: project.name })).toBeInTheDocument()
    expect(openDialog).toHaveBeenCalledWith({ directory: true, multiple: false })
    expect(add).toHaveBeenCalledExactlyOnceWith(project.rootPath)
  })

  it('keeps a manually supplied path when adding that directory fails', async () => {
    await i18n.changeLanguage('en')
    vi.spyOn(skillApiV2, 'addProject').mockRejectedValue(new Error('Project directory was moved'))
    render(<ProjectManagementPage />)
    const path = screen.getByRole('textbox', { name: 'Project folder path' })
    fireEvent.change(path, { target: { value: '/moved/project' } })
    fireEvent.click(screen.getByRole('button', { name: 'Add' }))
    expect(await screen.findByRole('alert')).toHaveTextContent('Project directory was moved')
    expect(path).toHaveValue('/moved/project')
  })

  it('keeps a favorite ahead of more recent projects and ignores stale scan and list data', async () => {
    await i18n.changeLanguage('en')
    const first = makeProject()
    const second = alternateProject()
    const oldRows = deferred<ProjectDetail[]>()
    const oldScan = deferred<ProjectDetail>()
    vi.mocked(skillApiV2.listProjects).mockResolvedValueOnce([first, second]).mockReturnValueOnce(oldRows.promise)
    vi.mocked(skillApiV2.getProjectDetail).mockImplementation(async (id) => id === first.id ? first : second)
    vi.spyOn(skillApiV2, 'scanProject').mockReturnValueOnce(oldScan.promise)
    const setPinned = vi.spyOn(skillApiV2, 'setProjectPinned').mockResolvedValue()
    render(<ProjectManagementPage />)

    await screen.findByRole('heading', { name: first.name })
    fireEvent.click(screen.getByRole('button', { name: 'Rescan' }))
    fireEvent.click(screen.getByRole('button', { name: 'Refresh projects' }))
    const favorite = screen.getByRole('button', { name: 'Favorite' })
    fireEvent.click(favorite)
    await waitFor(() => expect(favorite).toHaveAttribute('aria-pressed', 'true'))
    expect(setPinned).toHaveBeenCalledExactlyOnceWith(first.id, true)
    await act(async () => {
      oldRows.resolve([first, second])
      oldScan.resolve(first)
    })
    expect(favorite).toHaveAttribute('aria-pressed', 'true')
    fireEvent.click(screen.getByRole('button', { name: new RegExp(second.name) }))
    await screen.findByRole('heading', { name: second.name })
    const sidebar = screen.getByRole('complementary')
    const projectButtons = within(sidebar).getAllByRole('button').filter((button) => button.classList.contains('sm2__project-item'))
    expect(projectButtons[0]).toHaveTextContent(first.rootPath)
    expect(useRuntimeEnvironmentStore.getState().recentProjects.local).toEqual([second.id, first.id])
  })

  it('filters registered projects by Agent and path while keeping the current selection', async () => {
    await i18n.changeLanguage('en')
    const first = makeProject()
    const second = { ...alternateProject(), name: first.name, detectedAgents: { 'claude-code': 'Claude Code' } }
    vi.mocked(skillApiV2.listProjects).mockResolvedValue([first, second])
    vi.mocked(skillApiV2.getProjectDetail).mockImplementation(async (id) => id === first.id ? first : second)
    render(<ProjectManagementPage />)

    await screen.findByRole('heading', { name: first.name })
    const sidebar = screen.getByRole('complementary')
    const filter = within(sidebar).getByRole('combobox', { name: 'Filter projects by Agent' })
    fireEvent.change(filter, { target: { value: 'claude-code' } })
    expect(within(sidebar).queryByText(first.rootPath)).not.toBeInTheDocument()
    expect(within(sidebar).getByText(second.rootPath)).toBeInTheDocument()
    const search = within(sidebar).getByRole('textbox', { name: 'Search by project name or path' })
    fireEvent.change(search, { target: { value: first.rootPath } })
    expect(within(sidebar).getByText('No matching projects')).toBeInTheDocument()
    expect(useSkillStoreV2.getState().selectedProjectDetail?.id).toBe(first.id)
    fireEvent.change(search, { target: { value: second.rootPath } })
    fireEvent.click(within(sidebar).getByRole('button', { name: new RegExp(second.rootPath) }))
    await waitFor(() => expect(useSkillStoreV2.getState().selectedProjectDetail?.id).toBe(second.id))
  })

  it('restores the last project for each host and discards a favorite reply from another host', async () => {
    await i18n.changeLanguage('en')
    vi.spyOn(tauriApi, 'isTauri').mockReturnValue(true)
    const local = makeProject()
    const favorite = { ...alternateProject(), pinned: true }
    const remote = { ...local, name: 'Remote agentbro', rootPath: '/srv/agentbro' }
    useRemoteServerStore.setState({ remoteHosts: [{
      id: 'studio', name: 'Studio server', sshTarget: 'studio', port: null,
      identityFile: null, authSocket: null, remoteSocketPath: '/tmp/agentbro.sock', autoConnect: false,
    }] })
    useRuntimeEnvironmentStore.getState().rememberProject('local', local.id)
    vi.mocked(skillApiV2.listProjects).mockImplementation(async () => useRuntimeEnvironmentStore.getState().selectedEnvironmentId === 'studio' ? [remote] : [favorite, local])
    vi.mocked(skillApiV2.getProjectDetail).mockImplementation(async () => useRuntimeEnvironmentStore.getState().selectedEnvironmentId === 'studio' ? remote : local)
    useSkillStoreV2.setState({ projects: [favorite, local] })
    const pending = deferred<void>()
    const setPinned = vi.spyOn(skillApiV2, 'setProjectPinned').mockReturnValueOnce(pending.promise)
    render(<SkillManagerShell />)

    await screen.findByRole('heading', { name: local.name })
    fireEvent.click(screen.getByRole('button', { name: 'Favorite' }))
    expect(setPinned).toHaveBeenCalledExactlyOnceWith(local.id, true)
    await act(async () => useRuntimeEnvironmentStore.getState().selectEnvironment('studio'))
    await screen.findByRole('heading', { name: remote.name })
    expect(screen.getByRole('status', { name: /Studio server/ })).toBeInTheDocument()
    await act(async () => pending.resolve())
    expect(screen.getByRole('button', { name: 'Favorite' })).toHaveAttribute('aria-pressed', 'false')
    expect(useSkillStoreV2.getState().selectedProjectDetail?.rootPath).toBe(remote.rootPath)
    await act(async () => useRuntimeEnvironmentStore.getState().selectEnvironment('local'))
    await screen.findByRole('heading', { name: local.name })
    const { state } = JSON.parse(window.localStorage.getItem('agentbro-runtime-environment') ?? '{}')
    expect(state.recentProjects).toEqual({ local: [local.id], studio: [remote.id] })
  })

  it('reopens the next registered project when saved history starts with a removed project', async () => {
    const first = { ...makeProject(), pinned: true }
    const second = alternateProject()
    window.localStorage.setItem('agentbro-runtime-environment', JSON.stringify({
      state: { selectedEnvironmentId: 'local', recentProjects: { local: ['removed', second.id] } },
      version: 0,
    }))
    await useRuntimeEnvironmentStore.persist.rehydrate()
    useSkillStoreV2.setState({ projects: [first, second] })
    vi.mocked(skillApiV2.listProjects).mockResolvedValue([first, second])
    vi.mocked(skillApiV2.getProjectDetail).mockResolvedValue(second)
    render(<ProjectManagementPage />)

    expect(await screen.findByRole('heading', { name: second.name })).toBeInTheDocument()
    expect(skillApiV2.getProjectDetail).toHaveBeenCalledExactlyOnceWith(second.id)
  })

  it.each([
    ['local', 'C:\\Users\\me\\已登记项目\\A long path\\Workspace'],
    ['other-machine', '/srv/Team workspaces/已登记项目/Workspace'],
  ])('copies the complete registered directory for %s', async (environmentId, rootPath) => {
    await i18n.changeLanguage('en')
    const project = { ...makeProject(), rootPath }
    useRuntimeEnvironmentStore.getState().selectEnvironment(environmentId)
    useSkillStoreV2.setState({ runtimeEnvironmentId: environmentId, projects: [project] })
    vi.mocked(skillApiV2.listProjects).mockResolvedValue([project])
    vi.mocked(skillApiV2.getProjectDetail).mockResolvedValue(project)
    const copy = vi.spyOn(clipboard, 'writeClipboardText').mockResolvedValue()
    render(<ProjectManagementPage />)

    const button = await screen.findByRole('button', { name: 'Copy path' })
    button.focus()
    fireEvent.click(button)
    expect(await screen.findByText('Directory path copied.')).toHaveAttribute('role', 'status')
    expect(copy).toHaveBeenCalledExactlyOnceWith(rootPath)
    expect(button).toHaveFocus()
  })

  it('uses keyboard navigation through project rows and keeps focus when the order changes', async () => {
    await i18n.changeLanguage('en')
    const first = makeProject()
    const second = { ...alternateProject(), detectedAgents: { 'claude-code': 'Claude Code' } }
    vi.mocked(skillApiV2.listProjects).mockResolvedValue([first, second])
    render(<ProjectManagementPage />)

    await screen.findByRole('heading', { name: first.name })
    const sidebar = screen.getByRole('complementary', { name: 'Projects' })
    const rowOne = within(sidebar).getByRole('button', { name: /agentbro/ })
    const rowTwo = within(sidebar).getByRole('button', { name: /Second project/ })
    rowOne.focus()
    fireEvent.keyDown(rowOne, { key: 'ArrowDown' })
    expect(rowTwo).toHaveFocus()
    fireEvent.keyDown(rowTwo, { key: 'Home' })
    expect(rowOne).toHaveFocus()
    fireEvent.keyDown(rowOne, { key: 'End' })
    expect(rowTwo).toHaveFocus()
    expect(rowOne).toHaveAttribute('aria-current', 'true')

    act(() => useSkillStoreV2.setState({ projects: [first, { ...second, pinned: true }] }))
    expect(rowTwo).toHaveFocus()
    const query = within(sidebar).getByRole('textbox', { name: 'Search by project name or path' })
    query.focus()
    fireEvent.change(query, { target: { value: first.rootPath } })
    expect(query).toHaveFocus()
    expect(within(sidebar).queryByRole('button', { name: /Second project/ })).not.toBeInTheDocument()
    expect(rowOne).toHaveAttribute('aria-current', 'true')
  })

  it('confirms only the shown directory and returns focus appropriately on cancel, failure, and success', async () => {
    await i18n.changeLanguage('en')
    const first = makeProject()
    const second = alternateProject()
    const staleList = deferred<ProjectDetail[]>()
    vi.mocked(skillApiV2.listProjects).mockResolvedValueOnce([first, second])
      .mockReturnValueOnce(staleList.promise).mockResolvedValue([second])
    vi.mocked(skillApiV2.getProjectDetail).mockImplementation(async (id) => id === first.id ? first : second)
    const remove = vi.spyOn(skillApiV2, 'removeProject')
      .mockRejectedValueOnce(new Error('Directory changed')).mockResolvedValueOnce(undefined)
    render(<ProjectManagementPage />)

    const trigger = await screen.findByRole('button', { name: 'Remove project' })
    trigger.focus()
    fireEvent.click(trigger)
    const dialog = screen.getByRole('dialog', { name: 'Remove agentbro?' })
    expect(within(dialog).getByText(first.rootPath)).toBeInTheDocument()
    expect(within(dialog).getByText(/project files stay in this directory/)).toBeInTheDocument()
    expect(within(dialog).getByRole('button', { name: 'Cancel' })).toHaveFocus()
    fireEvent(dialog, new Event('cancel', { cancelable: true }))
    expect(trigger).toHaveFocus()
    expect(remove).not.toHaveBeenCalled()

    fireEvent.click(screen.getByRole('button', { name: 'Refresh projects' }))
    fireEvent.click(trigger)
    const reopened = screen.getByRole('dialog', { name: 'Remove agentbro?' })
    const confirm = within(reopened).getByRole('button', { name: 'Remove project' })
    fireEvent.click(confirm)
    const error = await within(reopened).findByRole('alert')
    expect(error).toHaveTextContent('Directory changed')
    expect(error).toHaveFocus()
    expect(useSkillStoreV2.getState().selectedProjectId).toBe(first.id)
    fireEvent.click(confirm)
    await screen.findByRole('heading', { name: second.name })
    await act(async () => staleList.resolve([first, second]))
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
    expect(screen.getByRole('button', { name: /Second project/ })).toHaveFocus()
    expect(useSkillStoreV2.getState().projects.map((project) => project.id)).toEqual([second.id])
    expect(remove.mock.calls).toEqual([[first.id, first.rootPath, 'local'], [first.id, first.rootPath, 'local']])
  })

  it('does not show previous-runtime clipboard failures or remove a same-ID project on another host', async () => {
    await i18n.changeLanguage('en')
    const local = makeProject()
    const remote = { ...local, name: 'Remote project', rootPath: '/srv/remote' }
    const copyReply = deferred<void>()
    const removeReply = deferred<void>()
    const copy = vi.spyOn(clipboard, 'writeClipboardText').mockReturnValueOnce(copyReply.promise)
    const remove = vi.spyOn(skillApiV2, 'removeProject').mockReturnValueOnce(removeReply.promise)
    const current = () => useRuntimeEnvironmentStore.getState().selectedEnvironmentId === 'local' ? local : remote
    vi.mocked(skillApiV2.listProjects).mockImplementation(async () => [current()])
    vi.mocked(skillApiV2.getProjectDetail).mockImplementation(async () => current())
    render(<SkillManagerShell />)

    fireEvent.click(await screen.findByRole('button', { name: 'Copy path' }))
    fireEvent.click(screen.getByRole('button', { name: 'Remove project' }))
    fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'Remove project' }))
    expect(remove).toHaveBeenCalledExactlyOnceWith(local.id, local.rootPath, 'local')
    expect(copy).toHaveBeenCalledExactlyOnceWith(local.rootPath)
    await act(async () => useRuntimeEnvironmentStore.getState().selectEnvironment('other-machine'))
    await screen.findByRole('heading', { name: remote.name })
    await act(async () => {
      copyReply.reject(new Error('Clipboard request expired'))
      removeReply.resolve()
    })
    expect(screen.queryByText(/Clipboard request expired/)).not.toBeInTheDocument()
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
    expect(useSkillStoreV2.getState().projects[0].rootPath).toBe(remote.rootPath)
    expect(useSkillStoreV2.getState().selectedProjectDetail?.rootPath).toBe(remote.rootPath)
  })

  it('keeps the registered directory on a failed edit and saves a folder picked on retry', async () => {
    await i18n.changeLanguage('en')
    vi.spyOn(tauriApi, 'isTauri').mockReturnValue(true)
    const project = makeProject()
    const relocated = { ...project, name: 'Renamed project', rootPath: 'C:\\Users\\me\\Renamed 项目' }
    const update = vi.spyOn(skillApiV2, 'updateProjectPath')
      .mockRejectedValueOnce(new Error('Directory already registered'))
      .mockResolvedValueOnce(relocated)
    vi.mocked(openDialog).mockClear().mockResolvedValue(relocated.rootPath)
    render(<ProjectManagementPage />)

    fireEvent.click(await screen.findByRole('button', { name: 'Change directory' }))
    const dialog = screen.getByRole('dialog', { name: 'Change directory' })
    const field = within(dialog).getByRole('textbox', { name: 'New project directory' })
    const save = within(dialog).getByRole('button', { name: 'Save directory' })
    expect(within(dialog).getByText(project.rootPath)).toBeInTheDocument()
    expect(save).toBeDisabled()
    fireEvent.change(field, { target: { value: '/elsewhere/registered' } })
    fireEvent.click(save)
    expect(await within(dialog).findByRole('alert')).toHaveTextContent('Directory already registered')
    expect(field).toHaveValue('/elsewhere/registered')
    expect(useSkillStoreV2.getState().selectedProjectDetail?.rootPath).toBe(project.rootPath)

    fireEvent.click(within(dialog).getByRole('button', { name: 'Choose project folder' }))
    await waitFor(() => expect(field).toHaveValue(relocated.rootPath))
    expect(openDialog).toHaveBeenCalledExactlyOnceWith({ directory: true, multiple: false })
    expect(update).toHaveBeenCalledExactlyOnceWith(project.id, project.rootPath, '/elsewhere/registered')
    fireEvent.click(save)
    expect(await screen.findByRole('heading', { name: relocated.name })).toBeInTheDocument()
    expect(update).toHaveBeenLastCalledWith(project.id, project.rootPath, relocated.rootPath)
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
    expect(useSkillStoreV2.getState().selectedProjectId).toBe(project.id)
  })

  it('ignores the former directory from a pending scan and project list after relocation', async () => {
    await i18n.changeLanguage('en')
    const project = makeProject()
    const relocated = { ...project, name: 'New workspace', rootPath: '/relocated/workspace' }
    const pendingList = deferred<ProjectDetail[]>()
    const pendingScan = deferred<ProjectDetail>()
    vi.mocked(skillApiV2.listProjects).mockResolvedValueOnce([project]).mockReturnValueOnce(pendingList.promise)
    const scan = vi.spyOn(skillApiV2, 'scanProject').mockReturnValue(pendingScan.promise)
    vi.spyOn(skillApiV2, 'updateProjectPath').mockResolvedValue(relocated)
    render(<ProjectManagementPage />)

    await screen.findByRole('heading', { name: project.name })
    fireEvent.click(screen.getByRole('button', { name: 'Rescan' }))
    expect(scan).toHaveBeenCalledExactlyOnceWith(project.id)
    fireEvent.click(screen.getByRole('button', { name: 'Refresh projects' }))
    expect(skillApiV2.listProjects).toHaveBeenCalledTimes(2)
    fireEvent.click(screen.getByRole('button', { name: 'Change directory' }))
    const dialog = screen.getByRole('dialog', { name: 'Change directory' })
    fireEvent.change(within(dialog).getByRole('textbox', { name: 'New project directory' }), { target: { value: relocated.rootPath } })
    fireEvent.click(within(dialog).getByRole('button', { name: 'Save directory' }))
    await screen.findByRole('heading', { name: relocated.name })

    await act(async () => {
      pendingList.resolve([project])
      pendingScan.resolve({
        ...project,
        health: [{ agentId: null, kind: 'project_missing', severity: 'error', message: 'Old folder is missing' }],
      })
    })
    expect(screen.queryByText(project.rootPath)).not.toBeInTheDocument()
    expect(screen.getByRole('heading', { name: relocated.name })).toBeInTheDocument()
    expect(screen.queryByText(/Old folder is missing/)).not.toBeInTheDocument()
    expect(skillApiV2.getProjectDetail).toHaveBeenCalledOnce()
    expect(useSkillStoreV2.getState().projects[0].rootPath).toBe(relocated.rootPath)
  })

  it('closes a pending path edit and discards its result after switching hosts', async () => {
    await i18n.changeLanguage('en')
    const project = makeProject()
    const pending = deferred<ProjectDetail>()
    const update = vi.spyOn(skillApiV2, 'updateProjectPath').mockReturnValue(pending.promise)
    render(<ProjectManagementPage />)
    fireEvent.click(await screen.findByRole('button', { name: 'Change directory' }))
    const dialog = screen.getByRole('dialog', { name: 'Change directory' })
    fireEvent.change(within(dialog).getByRole('textbox', { name: 'New project directory' }), { target: { value: '/moved/workspace' } })
    fireEvent.click(within(dialog).getByRole('button', { name: 'Save directory' }))
    expect(update).toHaveBeenCalledExactlyOnceWith(project.id, project.rootPath, '/moved/workspace')

    await act(async () => {
      const runtime = useRuntimeEnvironmentStore.getState()
      runtime.selectEnvironment('other-machine')
      runtime.selectEnvironment(LOCAL_RUNTIME_ENVIRONMENT_ID)
      pending.resolve({ ...project, rootPath: '/moved/workspace' })
    })
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
    expect(useSkillStoreV2.getState().projects[0].rootPath).toBe(project.rootPath)
  })

  it('accepts a native drop within the project import controls only', async () => {
    await i18n.changeLanguage('en')
    vi.spyOn(tauriApi, 'isTauri').mockReturnValue(true)
    const unlisten = vi.fn()
    const onDragDropEvent = vi.fn<Webview['onDragDropEvent']>().mockResolvedValue(unlisten)
    vi.mocked(getCurrentWebview, { partial: true }).mockReturnValueOnce({ onDragDropEvent })
    const view = render(<ProjectManagementPage />)
    const input = screen.getByRole('textbox', { name: 'Drop a folder here or paste its path' })
    const zone = input.closest('.sm2__project-import')!
    vi.spyOn(zone, 'getBoundingClientRect').mockReturnValue(new DOMRect(20, 30, 200, 100))
    await waitFor(() => expect(onDragDropEvent).toHaveBeenCalledOnce())
    const [drop] = onDragDropEvent.mock.calls[0]
    const scale = window.devicePixelRatio
    act(() => drop({ event: 'tauri://drag-drop', id: 1, payload: { type: 'drop', paths: ['/outside'], position: new PhysicalPosition(10 * scale, 10 * scale) } }))
    expect(input).toHaveValue('')
    act(() => drop({ event: 'tauri://drag-drop', id: 1, payload: { type: 'drop', paths: ['/path/linked worktree'], position: new PhysicalPosition(30 * scale, 40 * scale) } }))
    expect(input).toHaveValue('/path/linked worktree')
    view.unmount()
    expect(unlisten).toHaveBeenCalledOnce()
  })

  it('adds only checked recent projects and keeps per-folder batch failures available for retry', async () => {
    await i18n.changeLanguage('en')
    vi.spyOn(tauriApi, 'isTauri').mockReturnValue(true)
    const current = makeProject()
    const added = alternateProject()
    const failed = '/Users/me/moved'
    vi.spyOn(skillApiV2, 'discoverProjects').mockResolvedValue({
      candidates: [
        candidate(current.rootPath, { name: current.name, registeredProjectId: current.id }),
        candidate(added.rootPath, { name: added.name, git: { worktree: added.rootPath, commonDirectory: '/repo/.git', branch: 'topic', commit: 'abc' } }),
        candidate(failed, { name: 'Moved later' }),
        candidate('/not-found', { name: 'Missing now', directoryAvailable: false }),
      ],
      unavailableSources: ['antigravity'],
    })
    vi.mocked(skillApiV2.listProjects).mockResolvedValueOnce([current]).mockResolvedValue([added, current])
    vi.mocked(skillApiV2.getProjectDetail).mockImplementation(async (id) => id === added.id ? added : current)
    const add = vi.spyOn(skillApiV2, 'addProject').mockResolvedValueOnce(added).mockRejectedValueOnce(new Error('Folder moved'))
    render(<ProjectManagementPage />)
    fireEvent.click(await screen.findByRole('button', { name: 'Recent projects' }))
    const dialog = await screen.findByRole('dialog', { name: 'Recent projects' })
    expect(await within(dialog).findByText(/History could not be read from Antigravity/)).toBeInTheDocument()
    expect(within(dialog).getByRole('checkbox', { name: /agentbro/ })).toBeDisabled()
    expect(within(dialog).getByRole('checkbox', { name: /Missing now/ })).toBeDisabled()
    expect(within(dialog).getByText('/repo/.git')).toBeInTheDocument()
    fireEvent.click(within(dialog).getByRole('checkbox', { name: /Second project/ }))
    fireEvent.click(within(dialog).getByRole('checkbox', { name: /Moved later/ }))
    fireEvent.click(within(dialog).getByRole('button', { name: 'Add selected (2)' }))
    expect(await within(dialog).findByRole('alert')).toHaveTextContent('Folder moved')
    expect(add.mock.calls).toEqual([[added.rootPath], [failed]])
    expect(within(dialog).getByRole('checkbox', { name: /Second project/ })).toBeDisabled()
    expect(within(dialog).getByRole('checkbox', { name: /Moved later/ })).toBeChecked()
  })

  it.each([false, true])('drops a discovery result after switching runtimes with return to local %s', async (returnToLocal) => {
    await i18n.changeLanguage('en')
    vi.spyOn(tauriApi, 'isTauri').mockReturnValue(true)
    const pending = deferred<ProjectDiscovery>()
    vi.spyOn(skillApiV2, 'discoverProjects').mockReturnValue(pending.promise)
    render(<ProjectManagementPage />)
    fireEvent.click(await screen.findByRole('button', { name: 'Recent projects' }))
    expect(await screen.findByRole('dialog')).toBeInTheDocument()
    await act(async () => {
      const runtime = useRuntimeEnvironmentStore.getState()
      runtime.selectEnvironment('other-machine')
      if (returnToLocal) runtime.selectEnvironment(LOCAL_RUNTIME_ENVIRONMENT_ID)
      pending.resolve({ candidates: [candidate('/local/private-repo')], unavailableSources: [] })
    })
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
    expect(screen.queryByText('/local/private-repo')).not.toBeInTheDocument()
  })

  it('shows the error when the project directory cannot be opened', async () => {
    const openPath = vi.spyOn(skillApiV2, 'openPath').mockRejectedValue(new Error('Project path no longer exists'))
    render(<ProjectManagementPage />)

    fireEvent.click(await screen.findByRole('button', { name: '打开' }))
    expect(openPath).toHaveBeenCalledWith('/Users/me/agentbro')
    expect(await screen.findByText(/Project path no longer exists/)).toBeInTheDocument()
  })

  it('copies a remote instruction path and exposes one root path action', async () => {
    await i18n.changeLanguage('en')
    const rootPath = '/srv/workspaces/Team project'
    const path = rootPath + '/AGENTS.md'
    const project = { ...makeProject(), rootPath, instructions: [{ ...makeProject().instructions[0], path }] }
    useRuntimeEnvironmentStore.getState().selectEnvironment('other-machine')
    useSkillStoreV2.setState({ runtimeEnvironmentId: 'other-machine', projects: [project] })
    vi.mocked(skillApiV2.listProjects).mockResolvedValue([project])
    vi.mocked(skillApiV2.getProjectDetail).mockResolvedValue(project)
    const launch = vi.spyOn(skillApiV2, 'openPath')
    const copy = vi.spyOn(clipboard, 'writeClipboardText').mockResolvedValue()
    render(<ProjectManagementPage />)

    expect(await screen.findByRole('button', { name: 'Copy path' })).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Open' })).not.toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'Instructions (1)' }))
    const row = screen.getByText(path).closest('.sm2__project-object-row')
    expect(row).not.toBeNull()
    fireEvent.click(within(row as HTMLElement).getByRole('button', { name: 'Copy path' }))

    expect(await within(row as HTMLElement).findByRole('status')).toHaveTextContent('Path copied.')
    expect(copy).toHaveBeenCalledExactlyOnceWith(path)
    expect(launch).not.toHaveBeenCalled()
  })

  it('refuses desktop path commands for an SSH runtime', async () => {
    vi.spyOn(tauriApi, 'isTauri').mockReturnValue(true)
    useRuntimeEnvironmentStore.getState().selectEnvironment('other-machine')
    const path = '/srv/project/AGENTS.md'
    await expect(skillApiV2.openPath(path)).rejects.toThrow('This path belongs to an SSH host.')
    await expect(skillApiV2.revealPath(path)).rejects.toThrow('This path belongs to an SSH host.')
  })

  it('shows recent scoped conversations and opens the selected original Codex thread', async () => {
    await i18n.changeLanguage('en')
    vi.spyOn(tauriApi, 'isTauri').mockReturnValue(true)
    const id = 'e96e61cb-62b3-46e3-adc5-4a30b120be75'
    const row = { id, title: 'Investigate the build', cwd: '/Users/me/agentbro', source: 'codex' as const, updatedAt: null, archived: true, directoryExists: true }
    vi.mocked(skillApiV2.getProjectActivity).mockResolvedValue({
      git: { worktree: row.cwd, commonDirectory: '/repo/.git', commit: 'abc', branch: 'topic' },
      conversations: [row], unavailableSources: ['antigravity'],
    })
    const read = vi.spyOn(skillApiV2, 'readProjectConversation').mockResolvedValue({
      ...row, earlierMessages: 2, readIssue: null, git: null,
      messages: [{ id: 'answer', role: 'assistant', timestamp: null, text: 'Build passed after the change.' }],
    })
    const open = vi.spyOn(skillApiV2, 'openMigratedCodexThread').mockResolvedValue()
    render(<ProjectManagementPage />)
    expect(await screen.findByText('/repo/.git')).toBeInTheDocument()
    expect(await screen.findByText(/History could not be read from Antigravity/)).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'View history' }))
    const dialog = await screen.findByRole('dialog', { name: row.title })
    expect(await within(dialog).findByText('Build passed after the change.')).toBeInTheDocument()
    expect(within(dialog).getByText(/2 earlier messages/)).toBeInTheDocument()
    expect(read).toHaveBeenCalledExactlyOnceWith('project-1', 'codex', id)
    fireEvent.click(within(dialog).getByRole('button', { name: 'Open in Codex' }))
    expect(open).toHaveBeenCalledExactlyOnceWith(id)
  })

  it('retains the completed scan and applies the returned inventory directly after retry', async () => {
    await i18n.changeLanguage('en')
    const initial = makeProject()
    const newScan = { ...initial, skillCount: 2, lastScannedAt: '2026-11-26T12:00:00Z' }
    const scan = vi.spyOn(skillApiV2, 'scanProject').mockRejectedValueOnce(new Error('Permission denied')).mockResolvedValueOnce(newScan)
    render(<ProjectManagementPage />)
    const before = await screen.findByText(/Last completed scan/)
    const lastCompleted = before.textContent
    fireEvent.click(screen.getByRole('button', { name: 'Rescan' }))
    expect(await screen.findByRole('alert')).toHaveTextContent('Permission denied')
    expect(before).toHaveTextContent(lastCompleted || '')
    expect(screen.getByRole('button', { name: 'Skills (1)' })).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'Rescan' }))
    expect(await screen.findByRole('button', { name: 'Skills (2)' })).toBeInTheDocument()
    expect(screen.queryByRole('alert')).not.toBeInTheDocument()
    expect(scan).toHaveBeenCalledTimes(2)
    expect(skillApiV2.listProjects).toHaveBeenCalledTimes(1)
    expect(skillApiV2.getProjectDetail).toHaveBeenCalledTimes(1)
  })

  it.each(['before', 'after'] as const)('shows a completed scan after switching back when older detail arrives %s the scan', async (order) => {
    await i18n.changeLanguage('en')
    const first = makeProject()
    const second = alternateProject()
    const newScan = { ...first, skillCount: 3, lastScannedAt: '2026-11-26T12:00:00Z' }
    const pendingScan = deferred<ProjectDetail>()
    const pendingDetail = deferred<ProjectDetail>()
    vi.mocked(skillApiV2.listProjects).mockResolvedValue([first, second])
    vi.mocked(skillApiV2.getProjectDetail)
      .mockResolvedValueOnce(first)
      .mockResolvedValueOnce(second)
      .mockReturnValueOnce(pendingDetail.promise)
    vi.spyOn(skillApiV2, 'scanProject').mockReturnValue(pendingScan.promise)
    render(<ProjectManagementPage />)

    await screen.findByRole('heading', { name: first.name })
    const lastCompleted = screen.getByText(/Last completed scan/).textContent
    fireEvent.click(screen.getByRole('button', { name: 'Rescan' }))
    fireEvent.click(screen.getByRole('button', { name: /Second project/ }))
    await screen.findByRole('heading', { name: second.name })
    fireEvent.click(screen.getByRole('button', { name: /agentbro.*Skills 1/ }))
    expect(skillApiV2.getProjectDetail).toHaveBeenLastCalledWith(first.id)

    if (order === 'before') await act(async () => { pendingDetail.resolve(first) })
    await act(async () => { pendingScan.resolve(newScan) })
    expect(await screen.findByRole('button', { name: 'Skills (3)' })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Rescan' })).toBeEnabled()
    if (order === 'after') await act(async () => { pendingDetail.resolve(first) })
    expect(screen.getByRole('button', { name: 'Skills (3)' })).toBeInTheDocument()
    expect(screen.getByText(/Last completed scan/).textContent).not.toBe(lastCompleted)
    expect(useRuntimeEnvironmentStore.getState().recentProjects.local?.[0]).toBe(first.id)
  })

  it('keeps the new scan and favorite while a delayed refresh adds other projects', async () => {
    await i18n.changeLanguage('en')
    const first = makeProject()
    const second = alternateProject()
    const newScan = { ...first, skillCount: 3, lastScannedAt: '2026-11-26T12:00:00Z' }
    const pendingList = deferred<ProjectDetail[]>()
    const pendingScan = deferred<ProjectDetail>()
    vi.mocked(skillApiV2.listProjects).mockResolvedValueOnce([first]).mockReturnValueOnce(pendingList.promise)
    vi.spyOn(skillApiV2, 'scanProject').mockReturnValue(pendingScan.promise)
    vi.spyOn(skillApiV2, 'setProjectPinned').mockResolvedValue()
    render(<ProjectManagementPage />)

    await screen.findByRole('heading', { name: first.name })
    fireEvent.click(screen.getByRole('button', { name: 'Refresh projects' }))
    fireEvent.click(screen.getByRole('button', { name: 'Rescan' }))
    fireEvent.click(screen.getByRole('button', { name: 'Favorite' }))
    await waitFor(() => expect(screen.getByRole('button', { name: 'Favorite' })).toHaveAttribute('aria-pressed', 'true'))
    await act(async () => { pendingScan.resolve(newScan) })
    expect(screen.getByRole('button', { name: /agentbro.*Skills 3/ })).toBeInTheDocument()

    vi.mocked(skillApiV2.getProjectDetail).mockResolvedValue({ ...newScan, pinned: true })
    await act(async () => { pendingList.resolve([first, second]) })
    expect(await screen.findByRole('button', { name: /Second project/ })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: /agentbro.*Skills 3/ })).toHaveAttribute('aria-current', 'true')
    expect(screen.getByRole('button', { name: 'Skills (3)' })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Favorite' })).toHaveAttribute('aria-pressed', 'true')
  })

  it('keeps the current project activity when the preceding project returns late', async () => {
    await i18n.changeLanguage('en')
    vi.spyOn(tauriApi, 'isTauri').mockReturnValue(true)
    const first = makeProject()
    const second = alternateProject()
    vi.mocked(skillApiV2.listProjects).mockResolvedValue([first, second])
    vi.mocked(skillApiV2.getProjectDetail).mockImplementation(async (id) => id === first.id ? first : second)
    const pending = deferred<ProjectActivity>()
    const row = { id: 'kept', source: 'zcode' as const, title: 'Current project session', cwd: second.rootPath, archived: false, directoryExists: true, updatedAt: null }
    vi.mocked(skillApiV2.getProjectActivity).mockImplementation((id) => id === first.id
      ? pending.promise
      : Promise.resolve({ git: null, conversations: [row], unavailableSources: [] }))
    render(<ProjectManagementPage />)
    await waitFor(() => expect(skillApiV2.getProjectActivity).toHaveBeenCalledWith(first.id))
    fireEvent.click(screen.getByRole('button', { name: /Second project/ }))
    expect(await screen.findByText(row.title)).toBeInTheDocument()
    await act(async () => { pending.resolve({ git: null, conversations: [{ ...row, title: 'Late previous project' }], unavailableSources: [] }) })
    expect(screen.queryByText('Late previous project')).not.toBeInTheDocument()
    expect(screen.getByText(row.title)).toBeInTheDocument()
  })

  it('keeps counts, resources and the target together when switching Agents in either control', async () => {
    await i18n.changeLanguage('en')
    vi.mocked(skillApiV2.getProjectDetail).mockResolvedValue(multiAgentProject())
    render(<ProjectManagementPage />)
    fireEvent.click(await screen.findByRole('button', { name: 'Skills (1)' }))
    const target = screen.getByLabelText('Target Agent')
    const claude = screen.getByRole('button', { name: 'Claude Code' })
    fireEvent.click(claude)
    expect(target).toHaveValue('claude-code')
    expect(claude).toHaveAttribute('aria-pressed', 'true')
    expect(screen.queryByText('project-review')).not.toBeInTheDocument()
    expect(screen.getByText('No project Skills found.')).toBeInTheDocument()
    for (const tab of ['Skills', 'MCP', 'Plugins', 'Instructions']) {
      expect(screen.getByRole('button', { name: tab + ' (0)' })).toBeInTheDocument()
    }
    const stats = () => [...document.querySelectorAll('.sm2__project-stat strong')].map((item) => item.textContent)
    expect(stats()).toEqual(['1', '0', '0', '0', '0'])
    fireEvent.change(target, { target: { value: 'codex' } })
    expect(screen.getByRole('button', { name: 'Codex', pressed: true })).toBeInTheDocument()
    expect(screen.getByText('project-review')).toBeInTheDocument()
    fireEvent.click(claude)
    const all = screen.getByRole('button', { name: 'All Agents' })
    fireEvent.click(all)
    expect(target).toHaveValue('claude-code')
    expect(stats()).toEqual(['2', '1', '1', '1', '1'])
    fireEvent.change(target, { target: { value: 'codex' } })
    expect(all).toHaveAttribute('aria-pressed', 'true')
  })

  it.each([
    ['安装 Skill', 'installCenterSkillsToProject', 'Release Checklist', ['release-checklist']],
    ['应用技能包', 'installSkillPackToProject', '全量技能包', 'default'],
  ] as const)('routes %s to the filtered Agent, blocks repeat writes and reports the original destination', async (action, method, name, item) => {
    const project = multiAgentProject()
    vi.mocked(skillApiV2.getProjectDetail).mockResolvedValue(project)
    const pending = deferred<ProjectDetail>()
    const install = vi.spyOn(skillApiV2, method).mockReturnValue(pending.promise)
    render(<ProjectManagementPage />)
    fireEvent.click(await screen.findByRole('button', { name: 'Claude Code' }))
    const button = screen.getByRole('button', { name: action })
    fireEvent.click(button)
    expect(button).toBeDisabled()
    fireEvent.click(button)
    expect(install).toHaveBeenCalledExactlyOnceWith(project.id, project.rootPath, 'claude-code', item, 'link')
    expect(screen.getByRole('status')).toHaveTextContent('正在将「' + name + '」应用到 Claude Code…')
    fireEvent.click(screen.getByRole('button', { name: 'Codex' }))
    await act(async () => { pending.resolve(project) })
    expect(screen.getByRole('status')).toHaveTextContent('已将「' + name + '」应用到 Claude Code。')
    expect(screen.getByLabelText('目标 Agent')).toHaveValue('codex')
    expect(button).toBeEnabled()
  })

  it('requires an explicit destination when a rescan removes the filtered Agent', async () => {
    await i18n.changeLanguage('en')
    vi.mocked(skillApiV2.getProjectDetail).mockResolvedValue(multiAgentProject())
    vi.spyOn(skillApiV2, 'scanProject').mockResolvedValue(makeProject())
    render(<ProjectManagementPage />)
    fireEvent.click(await screen.findByRole('button', { name: 'Claude Code' }))
    fireEvent.click(screen.getByRole('button', { name: 'Rescan' }))
    await screen.findByRole('button', { name: 'All Agents', pressed: true })
    expect(screen.getByRole('button', { name: 'Skills (1)' })).toBeInTheDocument()
    expect(screen.getByLabelText('Target Agent')).toHaveValue('')
    expect(screen.getByRole('status')).toHaveTextContent('The selected Agent is no longer available')
    expect(screen.getByRole('button', { name: 'Install Skill' })).toBeDisabled()
    expect(screen.getByRole('button', { name: 'Apply pack' })).toBeDisabled()
    fireEvent.click(screen.getByRole('button', { name: 'Codex' }))
    expect(screen.getByRole('button', { name: 'Install Skill' })).toBeEnabled()
    expect(screen.queryByText(/The selected Agent is no longer available/)).not.toBeInTheDocument()
  })

  it('retains both setup targets for a new project without any detected Agents', async () => {
    const project = {
      ...makeProject(), agents: [], detectedAgents: {}, detectedAgentCount: 0,
      skillCount: 0, mcpCount: 0, pluginCount: 0, instructionCount: 0, instructions: [],
    }
    vi.mocked(skillApiV2.getProjectDetail).mockResolvedValue(project)
    const install = vi.spyOn(skillApiV2, 'installCenterSkillsToProject').mockResolvedValue(project)
    render(<ProjectManagementPage />)
    const target = await screen.findByLabelText('目标 Agent')
    expect(target).toHaveValue('codex')
    fireEvent.change(target, { target: { value: 'claude-code' } })
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: '安装 Skill' })) })
    expect(install).toHaveBeenCalledExactlyOnceWith(project.id, project.rootPath, 'claude-code', ['release-checklist'], 'link')
  })

  it('identifies the failed install and clears the error on retry', async () => {
    await i18n.changeLanguage('en')
    const project = makeProject()
    const install = vi.spyOn(skillApiV2, 'installCenterSkillsToProject')
      .mockRejectedValueOnce(new Error('Read-only directory')).mockResolvedValue(project)
    render(<ProjectManagementPage />)
    const button = await screen.findByRole('button', { name: 'Install Skill' })
    fireEvent.click(button)
    const alert = await screen.findByRole('alert')
    expect(alert).toHaveTextContent('Read-only directory')
    expect(alert).toHaveTextContent('Codex')
    expect(alert).toHaveTextContent('Release Checklist')
    await act(async () => { fireEvent.click(button) })
    expect(install).toHaveBeenCalledTimes(2)
    expect(screen.queryByRole('alert')).not.toBeInTheDocument()
    expect(screen.getByRole('status')).toHaveTextContent('Release Checklist')
  })

  it('renders project resources and installs a center skill into the project', async () => {
    const install = vi.spyOn(skillApiV2, 'installCenterSkillsToProject').mockResolvedValue(makeProject())
    render(<ProjectManagementPage />)

    await waitFor(() => expect(screen.getByText('agentbro')).toBeInTheDocument())

    fireEvent.click(screen.getByText('Skills (1)'))
    expect(screen.getByText('project-review')).toBeInTheDocument()

    fireEvent.click(screen.getByText('MCP (1)'))
    expect(screen.getByText('context7')).toBeInTheDocument()

    fireEvent.click(screen.getByText('Plugins (1)'))
    expect(screen.getAllByText('documents@openai-primary-runtime').length).toBeGreaterThan(0)

    fireEvent.click(screen.getByRole('button', { name: '安装 Skill' }))

    await waitFor(() => {
      expect(install).toHaveBeenCalledWith('project-1', '/Users/me/agentbro', 'codex', ['release-checklist'], 'link')
    })
  })

  it('keeps completed Codex migration shortcuts through another review, cancellation, and export', async () => {
    await i18n.changeLanguage('en')
    vi.spyOn(tauriApi, 'isTauri').mockReturnValue(true)
    vi.mocked(openDialog).mockResolvedValue('/projects/target')
    vi.mocked(saveDialog).mockResolvedValue('/exports/handoff.zip')
    const sessions = [
      { id: 'saved', title: 'Finish the fix', cwd: '/Users/me/agentbro', archived: false, updatedAt: null, directoryExists: true },
      { id: 'older', title: 'Prior approach', cwd: '/Users/me/agentbro', archived: true, updatedAt: null, directoryExists: true },
    ]
    const selection = { projectId: 'project-1', sessionIds: ['saved', 'older'], targetDirectory: '/projects/target', direction: 'zcodeToCodex' }
    vi.spyOn(skillApiV2, 'listProjectConversations').mockResolvedValue(sessions)
    const review = vi.spyOn(skillApiV2, 'previewProjectConversationMigration').mockResolvedValue({
      revision: 'verified-content',
      bundle: {
        projectRoot: '/Users/me/agentbro',
        targetDirectory: '/projects/target',
        conversations: [
          { ...sessions[0], readIssue: null, git: { worktree: sessions[0].cwd, commonDirectory: '/repo/.git', branch: 'main', commit: null }, messages: [
            { id: 'q', role: 'user', timestamp: null, text: 'Apply the confirmed fix.' },
            { id: 'a', role: 'assistant', timestamp: null, text: 'The change is ready to test.' },
          ] },
          { ...sessions[1], readIssue: 'empty', git: { worktree: sessions[1].cwd, commonDirectory: '/repo/.git', branch: null, commit: 'a'.repeat(40) }, messages: [] },
        ],
      },
    })
    const save = vi.spyOn(skillApiV2, 'exportProjectConversationHandoff').mockResolvedValue()
    const migrate = vi.spyOn(skillApiV2, 'migrateProjectConversations').mockResolvedValue([{ sourceId: 'saved', targetId: 'codex-fork', reused: true }])
    const open = vi.spyOn(skillApiV2, 'openMigratedCodexThread').mockResolvedValue()
    render(<ProjectManagementPage />)

    fireEvent.click(await screen.findByRole('button', { name: 'Conversations' }))
    expect(await screen.findByRole('checkbox', { name: /Prior approach.*Archived/ })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Preview migration' })).toBeDisabled()
    fireEvent.click(screen.getByRole('button', { name: 'Select all' }))
    fireEvent.click(screen.getByRole('button', { name: 'Choose folder' }))
    await screen.findByText('/projects/target')
    fireEvent.click(screen.getByRole('button', { name: 'Preview migration' }))
    const dialog = await screen.findByRole('dialog', { name: 'Preview migration' })
    expect(review).toHaveBeenCalledWith(selection)
    expect(within(dialog).getByText('Apply the confirmed fix.')).toBeInTheDocument()
    expect(within(dialog).getByText('The change is ready to test.')).toBeInTheDocument()
    expect(within(dialog).getByText('No readable messages for this conversation.')).toBeInTheDocument()
    expect(within(dialog).getByText('main')).toHaveTextContent(/^main$/)
    expect(within(dialog).getByText('a'.repeat(40))).toBeInTheDocument()
    expect(migrate).not.toHaveBeenCalled()
    fireEvent.click(within(dialog).getByRole('button', { name: 'Migrate to Codex' }))
    expect(await screen.findByText('Already migrated')).toBeInTheDocument()
    expect(migrate).toHaveBeenCalledExactlyOnceWith(selection, 'verified-content')

    review.mockRejectedValueOnce(new Error('Could not read the new selection'))
    const previewButton = screen.getByRole('button', { name: 'Preview migration' })
    fireEvent.click(previewButton)
    expect(await screen.findByRole('alert')).toHaveTextContent('Could not read the new selection')
    const openButton = screen.getByRole('button', { name: 'Open in Codex' })

    fireEvent.click(previewButton)
    const nextDialog = await screen.findByRole('dialog', { name: 'Preview migration' })
    fireEvent.click(within(nextDialog).getByRole('button', { name: 'Cancel' }))
    expect(openButton).toBeInTheDocument()

    fireEvent.click(previewButton)
    const exportDialog = await screen.findByRole('dialog', { name: 'Preview migration' })
    fireEvent.click(within(exportDialog).getByRole('button', { name: 'Save handoff' }))
    await screen.findByText('Handoff saved.')
    expect(save).toHaveBeenCalledExactlyOnceWith(selection, 'verified-content', '/exports/handoff.zip')
    fireEvent.click(openButton)
    expect(open).toHaveBeenCalledExactlyOnceWith('codex-fork')
    await waitFor(() => expect(openButton).toBeEnabled())

    migrate.mockResolvedValueOnce([{ sourceId: 'saved', targetId: 'codex-next', reused: false }])
    fireEvent.click(previewButton)
    const replacement = await screen.findByRole('dialog', { name: 'Preview migration' })
    fireEvent.click(within(replacement).getByRole('button', { name: 'Migrate to Codex' }))
    expect(await screen.findByText('codex-next')).toBeInTheDocument()
    expect(screen.queryByText('codex-fork')).not.toBeInTheDocument()
  })

  it('switches to Codex source and distinguishes continued messages in the ZCode review', async () => {
    await i18n.changeLanguage('en')
    vi.spyOn(tauriApi, 'isTauri').mockReturnValue(true)
    const archived = { id: 'codex-fork', title: 'Imported conversation', cwd: '/Users/me/agentbro', archived: true, updatedAt: null, directoryExists: true }
    const list = vi.spyOn(skillApiV2, 'listProjectConversations')
      .mockImplementation(async (_id, direction) => direction === 'codexToZcode' ? [archived] : [])
    const preview = vi.spyOn(skillApiV2, 'previewProjectConversationMigration').mockResolvedValue({
      revision: 'reverse-preview',
      bundle: {
        projectRoot: '/Users/me/agentbro',
        targetDirectory: '/Users/me/agentbro',
        conversations: [{
          ...archived, readIssue: 'partial', git: null,
          returnContext: { originalAgent: 'zcode', originalSessionId: 'sess-source', matchingMessages: 1 },
          messages: [
            { id: 'original', role: 'user', timestamp: null, text: 'Original message' },
            { id: 'continued', role: 'assistant', timestamp: null, text: 'Work continued in Codex' },
          ],
        }],
      },
    })
    const migrate = vi.spyOn(skillApiV2, 'migrateProjectConversations').mockResolvedValue([{ sourceId: 'codex-fork', targetId: 'sess-restored', reused: false }])
    render(<ProjectManagementPage />)
    fireEvent.click(await screen.findByRole('button', { name: 'Conversations' }))
    fireEvent.change(screen.getByRole('combobox', { name: 'Migration direction' }), { target: { value: 'codexToZcode' } })
    fireEvent.click(await screen.findByRole('checkbox', { name: /Imported conversation/ }))
    expect(list).toHaveBeenCalledWith('project-1', 'codexToZcode')
    fireEvent.click(screen.getByRole('button', { name: 'Preview migration' }))
    const dialog = await screen.findByRole('dialog', { name: 'Preview migration' })
    expect(within(dialog).getByText(/sess-source/)).toBeInTheDocument()
    expect(within(dialog).getByText('Work continued in Codex')).toBeInTheDocument()
    expect(within(dialog).getByText('Messages after the original history')).toBeInTheDocument()
    expect(within(dialog).getByText(/Some content was unavailable/)).toBeInTheDocument()
    fireEvent.click(within(dialog).getByRole('button', { name: 'Migrate to ZCode' }))
    await screen.findByText('sess-restored')
    const selection = { projectId: 'project-1', direction: 'codexToZcode', sessionIds: ['codex-fork'], targetDirectory: '/Users/me/agentbro' }
    expect(preview).toHaveBeenCalledExactlyOnceWith(selection)
    expect(migrate).toHaveBeenCalledExactlyOnceWith(selection, 'reverse-preview')
  })

  it.each([
    { target: 'Claude Code', direction: 'codexToClaudeCode', resume: 'claude --resume', id: '1dee7df9-9ae0-408c-a410-c1a5e1e0b754' },
    { target: 'OpenCode', direction: 'codexToOpencode', resume: 'opencode --session', id: 'ses_agentbro_migration_fixture' },
  ])('copies the native $target resume command for the mapped project', async ({ target, direction, resume, id }) => {
    await i18n.changeLanguage('en')
    vi.spyOn(tauriApi, 'isTauri').mockReturnValue(true)
    const directory = '/projects/迁移 Workspace'
    vi.mocked(openDialog).mockResolvedValue(directory)
    const session = { id: 'codex-source', title: 'Review the build', cwd: '/Users/me/agentbro', archived: false, updatedAt: null, directoryExists: true }
    vi.spyOn(skillApiV2, 'listProjectConversations').mockResolvedValue([session])
    vi.spyOn(skillApiV2, 'previewProjectConversationMigration').mockResolvedValue({
      revision: 'claude-preview',
      bundle: {
        projectRoot: session.cwd, targetDirectory: directory,
        conversations: [{ ...session, readIssue: null, git: null, messages: [
          { id: 'q', role: 'user', timestamp: null, text: 'Review the build.' },
        ] }],
      },
    })
    const migrate = vi.spyOn(skillApiV2, 'migrateProjectConversations').mockResolvedValue([{ sourceId: session.id, targetId: id, reused: false }])
    const writeText = vi.fn().mockResolvedValue(undefined)
    const originalClipboard = Object.getOwnPropertyDescriptor(navigator, 'clipboard')
    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText } })
    try {
      render(<ProjectManagementPage />)
      fireEvent.click(await screen.findByRole('button', { name: 'Conversations' }))
      fireEvent.change(screen.getByRole('combobox', { name: 'Migration direction' }), { target: { value: direction } })
      fireEvent.click(await screen.findByRole('checkbox', { name: /Review the build/ }))
      fireEvent.click(screen.getByRole('button', { name: 'Choose folder' }))
      await screen.findByText(directory)
      fireEvent.click(screen.getByRole('button', { name: 'Preview migration' }))
      const dialog = await screen.findByRole('dialog', { name: 'Preview migration' })
      fireEvent.click(within(dialog).getByRole('button', { name: 'Migrate to ' + target }))
      fireEvent.click(await screen.findByRole('button', { name: 'Copy resume command' }))
      expect(migrate).toHaveBeenCalledExactlyOnceWith({ projectId: 'project-1', direction, sessionIds: [session.id], targetDirectory: directory }, 'claude-preview')
      expect(writeText).toHaveBeenCalledExactlyOnceWith(`${resume} ${id}`)
      expect(await screen.findByText('Resume command copied.')).toBeInTheDocument()

      const pending = deferred<void>()
      const copy = vi.spyOn(clipboard, 'writeClipboardText').mockReturnValueOnce(pending.promise)
      const button = screen.getByRole('button', { name: 'Copy resume command' })
      fireEvent.click(button)
      expect(button).toBeDisabled()
      expect(screen.queryByText('Resume command copied.')).not.toBeInTheDocument()
      fireEvent.click(button)
      expect(copy).toHaveBeenCalledExactlyOnceWith(`${resume} ${id}`)

      await act(async () => { pending.reject(new Error('Clipboard unavailable')) })
      expect(screen.getByRole('alert')).toHaveTextContent('Clipboard unavailable')
      expect(button).toBeEnabled()
      fireEvent.click(button)
      expect(await screen.findByText('Resume command copied.')).toBeInTheDocument()
      expect(screen.queryByRole('alert')).not.toBeInTheDocument()
      expect(writeText).toHaveBeenCalledTimes(2)

      const previousDirection = deferred<void>()
      copy.mockReturnValueOnce(previousDirection.promise)
      fireEvent.click(button)
      fireEvent.change(screen.getByRole('combobox', { name: 'Migration direction' }), { target: { value: 'codexToZcode' } })
      await screen.findByRole('checkbox', { name: /Review the build/ })
      await act(async () => { previousDirection.reject(new Error('Delayed previous-direction failure')) })
      expect(screen.queryByRole('alert')).not.toBeInTheDocument()
    } finally {
      if (originalClipboard) Object.defineProperty(navigator, 'clipboard', originalClipboard)
      else Reflect.deleteProperty(navigator, 'clipboard')
    }
  })

  it('saves the reviewed Antigravity handoff Markdown in the mapped workspace', async () => {
    await i18n.changeLanguage('en')
    vi.spyOn(tauriApi, 'isTauri').mockReturnValue(true)
    const directory = '/projects/Antigravity workspace'
    const destination = `${directory}/conversation-handoff.md`
    vi.mocked(openDialog).mockResolvedValue(directory)
    vi.mocked(saveDialog).mockResolvedValue(destination)
    vi.mocked(tauriPath.join).mockResolvedValueOnce(destination)
    const session = { id: 'codex-source', title: 'Review the build', cwd: '/Users/me/agentbro', archived: false, updatedAt: null, directoryExists: true }
    vi.spyOn(skillApiV2, 'listProjectConversations').mockResolvedValue([session])
    vi.spyOn(skillApiV2, 'previewProjectConversationMigration').mockResolvedValue({
      revision: 'handoff-review',
      bundle: {
        projectRoot: session.cwd, targetDirectory: directory,
        conversations: [{ ...session, readIssue: null, git: null, messages: [
          { id: 'q', role: 'user', timestamp: null, text: 'Review the build.' },
        ] }],
      },
    })
    const exportHandoff = vi.spyOn(skillApiV2, 'exportProjectConversationHandoff').mockResolvedValue()
    const migrate = vi.spyOn(skillApiV2, 'migrateProjectConversations')
    render(<ProjectManagementPage />)
    fireEvent.click(await screen.findByRole('button', { name: 'Conversations' }))
    fireEvent.change(screen.getByRole('combobox', { name: 'Migration direction' }), { target: { value: 'codexToAntigravity' } })
    fireEvent.click(await screen.findByRole('checkbox', { name: /Review the build/ }))
    fireEvent.click(screen.getByRole('button', { name: 'Choose folder' }))
    await screen.findByText(directory)
    fireEvent.click(screen.getByRole('button', { name: 'Preview migration' }))
    const dialog = await screen.findByRole('dialog', { name: 'Preview migration' })
    expect(within(dialog).getByText(/attach the handoff Markdown/)).toBeInTheDocument()
    expect(within(dialog).getByRole('button', { name: 'Save handoff' })).toBeEnabled()
    fireEvent.click(within(dialog).getByRole('button', { name: 'Save Markdown for Antigravity' }))
    await screen.findByText('Handoff saved.')
    expect(saveDialog).toHaveBeenCalledWith({ defaultPath: destination, filters: [{ name: 'Markdown', extensions: ['md'] }] })
    expect(exportHandoff).toHaveBeenCalledExactlyOnceWith({ projectId: 'project-1', direction: 'codexToAntigravity', sessionIds: [session.id], targetDirectory: directory }, 'handoff-review', destination)
    expect(migrate).not.toHaveBeenCalled()
  })

  it('previews a project lock and restores only checked Skills with per-Skill feedback', async () => {
    await i18n.changeLanguage('en')
    useSkillStoreV2.setState({ activeTab: 'library' })
    const project = makeProject()
    const skillLock = {
      version: 2,
      revision: 'preview-digest',
      error: null,
      skills: [
        { name: 'missing-skill', source: 'example/skills', reference: 'locked-commit', status: 'ready' },
        { name: 'mismatch', source: 'example/skills', reference: 'main', status: 'ready' },
        { name: 'other-source', source: 'package', reference: null, status: 'unsupported' },
        { name: 'present', source: 'example/skills', reference: 'main', status: 'existing' },
        { name: 'unselected', source: 'example/skills', reference: null, status: 'ready' },
      ],
    } satisfies NonNullable<ProjectDetail['skillLock']>
    vi.mocked(skillApiV2.getProjectDetail)
      .mockResolvedValueOnce({ ...project, skillLock })
      .mockResolvedValue({
        ...project,
        skillLock: {
          ...skillLock,
          skills: skillLock.skills.map((skill) => skill.name === 'missing-skill'
            ? { ...skill, status: 'existing' }
            : skill),
        },
      })
    const restore = vi.spyOn(skillApiV2, 'restoreProjectSkillLock').mockResolvedValue([
      { name: 'missing-skill', error: null },
      { name: 'mismatch', error: 'Downloaded Skill content does not match the lock file' },
    ])
    render(
      <>
        <SettingsSidebar
          activeSection="skill-manager-v2"
          activeIslandView="overview"
          activeMonitorView="overview"
          collapsed={false}
          onCollapsedChange={() => {}}
          onSelect={() => {}}
          onIslandViewChange={() => {}}
          onMonitorViewChange={() => {}}
        />
        <SkillManagerShell />
      </>,
    )
    fireEvent.click(screen.getByRole('button', { name: 'Projects' }))

    expect(await screen.findByText('example/skills · locked-commit')).toBeInTheDocument()
    expect(screen.getByText('Unsupported source or version')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Restore selected (0)' })).toBeDisabled()
    expect(restore).not.toHaveBeenCalled()
    fireEvent.click(screen.getByRole('checkbox', { name: 'missing-skill' }))
    fireEvent.click(screen.getByRole('checkbox', { name: 'mismatch' }))
    fireEvent.click(screen.getByRole('button', { name: 'Restore selected (2)' }))

    await waitFor(() => expect(restore).toHaveBeenCalledWith('project-1', 'preview-digest', ['missing-skill', 'mismatch']))
    expect(await screen.findByText('Restored')).toBeInTheDocument()
    expect(screen.getByText('Downloaded Skill content does not match the lock file')).toBeInTheDocument()
    expect(screen.queryByRole('checkbox', { name: 'missing-skill' })).not.toBeInTheDocument()
  })

  it('checks installed Skills against the current lock without making them restorable', async () => {
    await i18n.changeLanguage('en')
    const project = makeProject()
    vi.mocked(skillApiV2.getProjectDetail).mockResolvedValue({
      ...project,
      skillLock: {
        version: 2,
        revision: 'verify-digest',
        error: null,
        skills: ['matching', 'edited', 'incomplete'].map((name) => ({
          name, source: 'example/skills', reference: 'locked-commit', status: 'existing',
        })),
      },
    })
    const pending = deferred<Record<string, 'verified' | 'modified' | 'unverified'>>()
    const verify = vi.spyOn(skillApiV2, 'verifyProjectSkillLock').mockReturnValue(pending.promise)
    const restore = vi.spyOn(skillApiV2, 'restoreProjectSkillLock')
    render(<ProjectManagementPage />)

    fireEvent.click(await screen.findByRole('button', { name: 'Verify installed Skills' }))
    expect(verify).toHaveBeenCalledWith(project.id, 'verify-digest')
    expect(screen.getByRole('button', { name: 'Verifying…' })).toBeDisabled()
    await act(async () => {
      pending.resolve({ matching: 'verified', edited: 'modified', incomplete: 'unverified' })
    })

    expect(screen.getByText('Matches lock file')).toBeInTheDocument()
    expect(screen.getByText('Differs from lock file')).toBeInTheDocument()
    expect(screen.getByText('Unable to verify')).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: /Restore selected/ })).not.toBeInTheDocument()
    expect(restore).not.toHaveBeenCalled()
  })

  it('keeps the selected project detail when an earlier selection finishes late', async () => {
    const first = makeProject()
    const second = alternateProject()
    const pendingFirst = deferred<ProjectDetail>()
    vi.mocked(skillApiV2.listProjects).mockResolvedValue([first, second])
    vi.mocked(skillApiV2.getProjectDetail)
      .mockReturnValueOnce(pendingFirst.promise)
      .mockResolvedValue(second)
    render(<ProjectManagementPage />)

    fireEvent.click(await screen.findByRole('button', { name: /Second project/ }))
    expect(await screen.findByRole('heading', { name: second.name })).toBeInTheDocument()

    await act(async () => { pendingFirst.resolve(first) })

    expect(screen.getByRole('heading', { name: second.name })).toBeInTheDocument()
    expect(screen.queryByRole('heading', { name: first.name })).not.toBeInTheDocument()
  })

  it('keeps the new project loading when the previous project request fails', async () => {
    const first = makeProject()
    const second = alternateProject()
    const pendingFirst = deferred<ProjectDetail>()
    const pendingSecond = deferred<ProjectDetail>()
    vi.mocked(skillApiV2.listProjects).mockResolvedValue([first, second])
    vi.mocked(skillApiV2.getProjectDetail).mockImplementation((id) =>
      id === first.id ? pendingFirst.promise : pendingSecond.promise,
    )
    render(<ProjectManagementPage />)
    fireEvent.click(await screen.findByRole('button', { name: /Second project/ }))

    await act(async () => { pendingFirst.reject(new Error('Previous project disappeared')) })

    expect(screen.getByText('加载项目详情…')).toBeInTheDocument()
    expect(screen.queryByText(/Previous project disappeared/)).not.toBeInTheDocument()
    await act(async () => { pendingSecond.resolve(second) })
    expect(screen.getByRole('heading', { name: second.name })).toBeInTheDocument()
  })

  it.each([
    ['重新扫描', 'scanProject'],
    ['安装 Skill', 'installCenterSkillsToProject'],
    ['应用技能包', 'installSkillPackToProject'],
  ] as const)('keeps the selected project when %s finishes in another project', async (button, method) => {
    const first = makeProject()
    const second = alternateProject()
    const pending = deferred<ProjectDetail>()
    const operation = vi.spyOn(skillApiV2, method).mockReturnValue(pending.promise)
    vi.mocked(skillApiV2.listProjects).mockResolvedValue([first, second])
    vi.mocked(skillApiV2.getProjectDetail).mockImplementation(async (id) => id === first.id ? first : second)
    render(<ProjectManagementPage />)
    await screen.findByRole('heading', { name: first.name })

    fireEvent.click(screen.getByRole('button', { name: button }))
    expect(operation.mock.calls[0]?.[0]).toBe(first.id)
    fireEvent.click(screen.getByRole('button', { name: /Second project/ }))
    await screen.findByRole('heading', { name: second.name })
    await act(async () => { pending.resolve(first) })

    expect(screen.queryByText(/已将「.*」应用到/)).not.toBeInTheDocument()
    expect(screen.getByRole('heading', { name: second.name })).toBeInTheDocument()
    expect(screen.queryByRole('heading', { name: first.name })).not.toBeInTheDocument()
  })

  it.each([
    ['Skill', '中心库 Skill', '安装 Skill', 'installCenterSkillsToProject'],
    ['Pack', '技能包', '应用技能包', 'installSkillPackToProject'],
  ] as const)('uses the visible replacement after the selected %s disappears', async (kind, label, button, method) => {
    const overview = makeOverview(makeSkill())
    const removedId = 'removed-choice'
    const isSkill = kind === 'Skill'
    const initialSkill = overview.skills[0]
    const initialPack = overview.packs[0]
    const replacementId = isSkill ? initialSkill.id : initialPack.id
    const project = makeProject()
    const operation = vi.spyOn(skillApiV2, method).mockResolvedValue(project)
    render(<ProjectManagementPage />)
    await screen.findByRole('heading', { name: project.name })
    act(() => useSkillStoreV2.setState({
      skills: [initialSkill, { ...initialSkill, id: removedId, name: 'Removed Skill' }],
      packs: [initialPack, { ...initialPack, id: removedId, name: 'Removed Pack' }],
    }))
    const select = screen.getByLabelText(label)
    fireEvent.change(select, { target: { value: removedId } })
    expect(select).toHaveValue(removedId)

    act(() => useSkillStoreV2.setState(isSkill ? { skills: [initialSkill] } : { packs: [initialPack] }))
    expect(select).toHaveValue(replacementId)
    const install = screen.getByRole('button', { name: button })
    await act(async () => { fireEvent.click(install) })

    expect(operation).toHaveBeenCalledExactlyOnceWith(project.id, project.rootPath, 'codex', isSkill ? [replacementId] : replacementId, 'link')
    act(() => useSkillStoreV2.setState(isSkill ? { skills: [] } : { packs: [] }))
    expect(install).toBeDisabled()
  })

  it('reloads the selected project detail when refreshing projects', async () => {
    const project = makeProject()
    vi.mocked(skillApiV2.getProjectDetail)
      .mockResolvedValueOnce(project)
      .mockResolvedValue({ ...project, name: 'Updated project' })
    render(<ProjectManagementPage />)
    await screen.findByRole('heading', { name: project.name })

    fireEvent.click(screen.getByRole('button', { name: '刷新项目' }))

    expect(await screen.findByRole('heading', { name: 'Updated project' })).toBeInTheDocument()
    expect(skillApiV2.getProjectDetail).toHaveBeenCalledTimes(2)
    expect(skillApiV2.getProjectDetail).toHaveBeenLastCalledWith(project.id)
  })

  it('keeps a project discovered by refresh when an earlier project list arrives late', async () => {
    const first = makeProject()
    const second = alternateProject()
    const pending = deferred<ProjectDetail[]>()
    vi.mocked(skillApiV2.listProjects).mockReturnValueOnce(pending.promise).mockResolvedValue([first, second])
    vi.mocked(skillApiV2.getProjectDetail).mockImplementation(async (id) => id === first.id ? first : second)
    render(<ProjectManagementPage />)
    await screen.findByRole('heading', { name: first.name })
    fireEvent.click(screen.getByRole('button', { name: '刷新项目' }))
    fireEvent.click(await screen.findByRole('button', { name: /Second project/ }))
    await screen.findByRole('heading', { name: second.name })

    await act(async () => { pending.resolve([first]) })

    expect(screen.getByRole('button', { name: /Second project/ })).toBeInTheDocument()
    expect(screen.getByRole('heading', { name: second.name })).toBeInTheDocument()
  })

  it.each(['switch', 'switch back'] as const)('discards an import preview after a runtime %s', async (transition) => {
    const pending = deferred<AddCenterSkillPreview>()
    const preview = vi.spyOn(skillApiV2, 'previewAddCenterSkill').mockReturnValue(pending.promise)
    const execute = vi.spyOn(skillApiV2, 'executeAddCenterSkill').mockResolvedValue({
      skillIds: [], updated: [], skipped: [],
    })
    render(<ProjectManagementPage />)
    fireEvent.click(await screen.findByRole('button', { name: 'Skills (1)' }))
    fireEvent.click(screen.getByRole('button', { name: '导入中心库' }))
    expect(preview).toHaveBeenCalledTimes(1)
    try {
      await act(async () => {
        const runtime = useRuntimeEnvironmentStore.getState()
        runtime.selectEnvironment('other-machine')
        if (transition === 'switch back') runtime.selectEnvironment(LOCAL_RUNTIME_ENVIRONMENT_ID)
        pending.resolve({ candidates: [], blockers: [], centerPath: '/center' })
      })

      expect(execute).not.toHaveBeenCalled()
    } finally {
      useRuntimeEnvironmentStore.getState().selectEnvironment(LOCAL_RUNTIME_ENVIRONMENT_ID)
    }
  })

  it('imports from the original project when only the project selection changes', async () => {
    const first = makeProject()
    const second = alternateProject()
    const pending = deferred<AddCenterSkillPreview>()
    const sourceDir = first.agents[0].skills[0].path
    vi.mocked(skillApiV2.listProjects).mockResolvedValue([first, second])
    vi.mocked(skillApiV2.getProjectDetail).mockImplementation(async (id) => id === first.id ? first : second)
    vi.spyOn(skillApiV2, 'previewAddCenterSkill').mockReturnValue(pending.promise)
    const execute = vi.spyOn(skillApiV2, 'executeAddCenterSkill').mockResolvedValue({
      skillIds: ['project-review'], updated: [], skipped: [],
    })
    const scan = vi.spyOn(skillApiV2, 'scanProject').mockResolvedValue(first)
    render(<ProjectManagementPage />)
    fireEvent.click(await screen.findByRole('button', { name: 'Skills (1)' }))
    fireEvent.click(screen.getByRole('button', { name: '导入中心库' }))
    fireEvent.click(screen.getByRole('button', { name: /Second project/ }))
    await screen.findByRole('heading', { name: second.name })

    await act(async () => {
      pending.resolve({
        blockers: [],
        centerPath: '/center',
        candidates: [{
          skillId: 'project-review',
          proposedSkillId: 'project-review',
          name: 'Project Review',
          description: '',
          sourceDir,
          hash: 'hash-project',
          action: 'create',
          existingSourceType: null,
          reason: null,
        }],
      })
    })

    expect(execute).toHaveBeenCalledWith(expect.objectContaining({ sourcePath: sourceDir }), [
      { skillId: 'project-review', proposedSkillId: 'project-review', resolution: 'create' },
    ])
    expect(scan).toHaveBeenCalledWith(first.id)
    expect(screen.getByRole('heading', { name: second.name })).toBeInTheDocument()
  })
})
