import { useEffect, useMemo, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { filteredSkills, useSkillStoreV2 } from '../../stores/skillStoreV2'
import { useRuntimeEnvironmentStore } from '../../stores/runtimeEnvironmentStore'
import { skillApiV2 } from '../../services/skillApiV2'
import type { SkillSummary, SkillPackSummary, DeleteCenterSkillPreview } from '../../services/skillApiV2'
import { AgentIconBadge } from './AgentIconBadge'
import { DistributeDialog } from './DistributeDialog'
import { SkillDetailSlider } from './SkillDetailSlider'
import { PreviewDialog } from './PreviewDialog'
import { skillSourceTypeLabel } from './skillLabels'

const STATUS_LABEL: Record<string, string> = {
  ok: '正常',
  conflict: '冲突',
  copyDiverged: '副本分叉',
  unmanaged: '未管理',
  updateAvailable: '可更新',
}

const DEFAULT_SKILL_PACK_ID = 'default'

type FilterSelectOption = {
  value: string
  label: string
}
type DeleteRuntime = Pick<ReturnType<typeof useRuntimeEnvironmentStore.getState>, 'selectedEnvironmentId' | 'selectionRevision'>

function isDeleteRuntimeCurrent(runtime: DeleteRuntime) {
  const current = useRuntimeEnvironmentStore.getState()
  return current.selectedEnvironmentId === runtime.selectedEnvironmentId && current.selectionRevision === runtime.selectionRevision
}

export function SkillLibraryPage() {
  const { t } = useTranslation()
  const state = useSkillStoreV2()
  const setStoreError = state.setError
  const baseSkills = filteredSkills(state)
  const overview = state.overview
  const startupScanInFlight = state.startupScanInFlight
  const [distributeFor, setDistributeFor] = useState<SkillSummary[] | null>(null)
  const [batchMode, setBatchMode] = useState(false)
  const [selectedSkillIds, setSelectedSkillIds] = useState<Set<string>>(new Set())
  const [sliderSkillId, setSliderSkillId] = useState<string | null>(null)
  const runtimeId = useRuntimeEnvironmentStore((current) => current.selectedEnvironmentId)
  const selectionRevision = useRuntimeEnvironmentStore((current) => current.selectionRevision)
  const [deleteReview, setDeleteReview] = useState<{ preview: DeleteCenterSkillPreview; runtime: DeleteRuntime } | null>(null)
  const deletePreview = deleteReview?.runtime.selectedEnvironmentId === runtimeId
    && deleteReview.runtime.selectionRevision === selectionRevision ? deleteReview.preview : null
  const [packFilter, setPackFilter] = useState('')
  const [packMembersById, setPackMembersById] = useState<Record<string, string[]>>({})
  const [packMembershipsLoading, setPackMembershipsLoading] = useState(false)
  const [busy, setBusy] = useState(false)
  const sources = useMemo(
    () => Array.from(new Set(state.skills.map((s) => s.sourceType).filter(Boolean))).sort(),
    [state.skills],
  )
  const filterablePacks = useMemo(
    () => state.packs.filter((pack) => pack.id !== DEFAULT_SKILL_PACK_ID),
    [state.packs],
  )
  const skills = useMemo(() => {
    if (!packFilter) return baseSkills
    const memberIds = packMembersById[packFilter]
    if (!memberIds) return []
    const memberSet = new Set(memberIds)
    return baseSkills.filter((skill) => memberSet.has(skill.id))
  }, [baseSkills, packFilter, packMembersById])
  const skillPacksById = useMemo(() => {
    const next: Record<string, SkillPackSummary[]> = {}
    for (const pack of filterablePacks) {
      for (const skillId of packMembersById[pack.id] ?? []) {
        if (!next[skillId]) next[skillId] = []
        next[skillId].push(pack)
      }
    }
    return next
  }, [filterablePacks, packMembersById])
  const selectedSkills = useMemo(
    () => state.skills.filter((skill) => selectedSkillIds.has(skill.id)),
    [selectedSkillIds, state.skills],
  )
  const deleteLinkTargets = useMemo(
    () => deletePreview?.affectedTargets.filter((target) => target.mode === 'link') ?? [],
    [deletePreview],
  )
  const deleteSkillIds = useMemo(() => deletePreviewSkillIds(deletePreview), [deletePreview])
  const deleteSkillCount = deleteSkillIds.length
  const isBatchDelete = deleteSkillCount > 1
  const statusOptions = useMemo<FilterSelectOption[]>(() => [
    { value: '', label: '全部状态' },
    { value: 'ok', label: '正常' },
    { value: 'conflict', label: '冲突' },
    { value: 'copyDiverged', label: '副本分叉' },
  ], [])
  const sourceOptions = useMemo<FilterSelectOption[]>(() => [
    { value: '', label: '全部来源' },
    ...sources.map((source) => ({ value: source, label: skillSourceTypeLabel(t, source) })),
  ], [sources, t])
  const packOptions = useMemo<FilterSelectOption[]>(() => [
    { value: '', label: '全部技能包' },
    ...filterablePacks.map((pack) => ({ value: pack.id, label: pack.name })),
  ], [filterablePacks])

  useEffect(() => {
    let cancelled = false
    if (filterablePacks.length === 0) {
      setPackMembersById({})
      setPackMembershipsLoading(false)
      return
    }

    setPackMembershipsLoading(true)
    void (async () => {
      try {
        const results = await Promise.allSettled(
          filterablePacks.map((pack) => skillApiV2.getPackDetail(pack.id)),
        )
        if (cancelled) return
        setPackMembersById((previous) => {
          const next: Record<string, string[]> = {}
          results.forEach((result, index) => {
            const packId = filterablePacks[index].id
            if (result.status === 'fulfilled') {
              next[packId] = result.value.members
                .filter((member) => !member.missing)
                .map((member) => member.skillId)
              return
            }
            const stale = previous[packId]
            if (stale) next[packId] = stale
          })
          return next
        })
        const failure = results.find(
          (result): result is PromiseRejectedResult => result.status === 'rejected',
        )
        if (failure) setStoreError(String(failure.reason))
      } catch (e) {
        if (!cancelled) setStoreError(String(e))
      } finally {
        if (!cancelled) setPackMembershipsLoading(false)
      }
    })()

    return () => {
      cancelled = true
    }
  }, [filterablePacks, setStoreError])

  useEffect(() => {
    if (packFilter && !filterablePacks.some((pack) => pack.id === packFilter)) {
      setPackFilter('')
    }
  }, [filterablePacks, packFilter])

  useEffect(() => {
    setSelectedSkillIds((prev) => {
      const knownIds = new Set(state.skills.map((skill) => skill.id))
      const next = new Set(Array.from(prev).filter((id) => knownIds.has(id)))
      return next.size === prev.size ? prev : next
    })
  }, [state.skills])

  const refresh = () => state.refresh()
  const reload = async () => {
    await state.loadOverview(true)
  }

  const openAgentSync = () => {
    state.setInstallTab('agent')
    state.setTab('install')
  }

  const openDiagnostics = () => {
    state.setTab('diagnostics')
  }

  const toggleBatchMode = () => {
    setBatchMode((prev) => {
      if (prev) setSelectedSkillIds(new Set())
      return !prev
    })
  }

  const toggleSkillSelection = (skillId: string) => {
    setSelectedSkillIds((prev) => {
      const next = new Set(prev)
      if (next.has(skillId)) next.delete(skillId)
      else next.add(skillId)
      return next
    })
  }

  const selectVisibleSkills = () => {
    setSelectedSkillIds((prev) => {
      const next = new Set(prev)
      for (const skill of skills) next.add(skill.id)
      return next
    })
  }

  const openBatchDistribute = () => {
    if (selectedSkills.length === 0) return
    setDistributeFor(selectedSkills)
  }

  const openDelete = async (skillIds: string[]) => {
    if (skillIds.length === 0 || busy) return
    const runtime = { selectedEnvironmentId: runtimeId, selectionRevision }
    setBusy(true)
    try {
      const preview = skillIds.length > 1
        ? await skillApiV2.previewDeleteCenterSkills(skillIds, runtimeId)
        : await skillApiV2.previewDeleteCenterSkill(skillIds[0], runtimeId)
      if (isDeleteRuntimeCurrent(runtime)) setDeleteReview({ preview, runtime })
    } catch (e) {
      if (isDeleteRuntimeCurrent(runtime)) state.setError(String(e))
    } finally {
      setBusy(false)
    }
  }

  const confirmDelete = async (removeLinked: boolean) => {
    if (!deletePreview || !deleteReview || busy || !isDeleteRuntimeCurrent(deleteReview.runtime)) return
    const { runtime } = deleteReview
    const environmentId = runtime.selectedEnvironmentId
    const skillIds = deletePreviewSkillIds(deletePreview)
    setBusy(true)
    try {
      if (skillIds.length > 1) {
        await skillApiV2.executeDeleteCenterSkills(skillIds, removeLinked, environmentId, deletePreview)
      } else {
        await skillApiV2.executeDeleteCenterSkill(skillIds[0] ?? deletePreview.skillId, removeLinked, environmentId, deletePreview)
      }
      if (!isDeleteRuntimeCurrent(runtime)) return
      setDeleteReview(null)
      setSliderSkillId(null)
      setSelectedSkillIds(new Set())
      await state.loadOverview(true)
    } catch (e) {
      if (isDeleteRuntimeCurrent(runtime)) state.setError(String(e))
    } finally {
      setBusy(false)
    }
  }

  return (
    <div className="sm2 sm2--library">
      <div className="sm2__header sm2__header--stacked">
        <div>
          <h2 className="sm2__title">Skill 库</h2>
          <p className="sm2__header-subtitle">统一管理中心库 Skills，查看安装到哪些 Agent，并处理分发、更新和删除。</p>
        </div>
        <div className="sm2__tabs">
          <button className="sm2__btn sm2__btn--primary" onClick={() => state.setTab('install')}>安装 Skill</button>
          <button className={`sm2__btn${batchMode ? ' sm2__btn--active' : ''}`} onClick={toggleBatchMode}>
            {batchMode ? '完成选择' : '批量管理'}
          </button>
          <button className="sm2__btn" onClick={refresh} disabled={state.loading || startupScanInFlight}>
            {state.loading ? '刷新中…' : startupScanInFlight ? '后台同步中…' : '刷新'}
          </button>
        </div>
      </div>

      {overview && (
        <div className="sm2__metrics sm2__library-metrics">
          <Metric value={overview.metrics.centerSkillCount} label="中心库 Skill" />
          <Metric value={overview.metrics.targetCount} label="Agent 安装" />
          <Metric value={overview.metrics.unmanagedCount} label="未管理" onClick={openAgentSync} />
          <Metric value={overview.metrics.issueCount} label="诊断问题" onClick={openDiagnostics} />
        </div>
      )}

      <div className="sm2__library-filterbar">
        <div className="sm2__filter-search">
          <span className="sm2__filter-icon">⌕</span>
          <input
            className="sm2__search sm2__search--quiet"
            placeholder="搜索名称、描述、来源或 Agent"
            value={state.filters.query}
            onChange={(e) => state.setFilter('query', e.target.value)}
          />
        </div>
        <div className="sm2__filter-controls">
          <FilterSelect
            label="技能包"
            value={packFilter}
            options={packOptions}
            onChange={setPackFilter}
            disabled={filterablePacks.length === 0}
            wide
          />
          <FilterSelect
            label="状态"
            value={state.filters.status}
            options={statusOptions}
            onChange={(value) => state.setFilter('status', value)}
          />
          <FilterSelect
            label="来源"
            value={state.filters.source}
            options={sourceOptions}
            onChange={(value) => state.setFilter('source', value)}
            wide
          />
          <div className="sm2__view-toggle sm2__view-toggle--soft">
            <button className={state.viewMode === 'cards' ? 'active' : ''} onClick={() => state.setViewMode('cards')}>卡片</button>
            <button className={state.viewMode === 'list' ? 'active' : ''} onClick={() => state.setViewMode('list')}>列表</button>
          </div>
        </div>
      </div>

      {batchMode && (
        <div className="sm2__batch-distribute-bar">
          <div className="sm2__batch-distribute-copy">
            <strong>已选择 {selectedSkillIds.size} 个 Skill</strong>
            <span>批量分发到同一组 Agent，或从中心库删除多个 Skill</span>
          </div>
          <div className="sm2__batch-distribute-actions">
            <button className="sm2__btn sm2__btn--ghost" onClick={selectVisibleSkills} disabled={skills.length === 0}>
              选择当前 {skills.length} 个
            </button>
            <button className="sm2__btn sm2__btn--ghost" onClick={() => setSelectedSkillIds(new Set())} disabled={selectedSkillIds.size === 0}>
              清空
            </button>
            <button className="sm2__btn sm2__btn--primary" onClick={openBatchDistribute} disabled={selectedSkillIds.size === 0}>
              分发 {selectedSkillIds.size} 个 Skill
            </button>
            <button className="sm2__btn sm2__btn--danger" onClick={() => void openDelete(selectedSkills.map((skill) => skill.id))} disabled={selectedSkillIds.size === 0 || busy}>
              删除 {selectedSkillIds.size} 个 Skill
            </button>
          </div>
        </div>
      )}

      {state.error && <div className="sm2__error">{state.error}</div>}

      <div className="sm2__main sm2__main--full">
        {state.loading && !overview ? (
          <div className="sm2__empty">加载 Skill 库…</div>
        ) : startupScanInFlight && skills.length === 0 ? (
          <div className="sm2__empty">正在后台同步 Skill 数据…</div>
        ) : skills.length === 0 ? (
          <div className="sm2__empty">
            中心库为空。点击「添加到中心库」导入第一个 Skill，或把 Skill 文件夹放入
            <code style={{ margin: '0 4px' }}>{state.settings?.centerPath}</code> 后刷新。
          </div>
        ) : state.viewMode === 'cards' ? (
          <div className="sm2__grid">
            {skills.map((s) => (
              <SkillCard
                key={s.id}
                skill={s}
                packs={skillPacksById[s.id] ?? []}
                packMembershipsLoading={packMembershipsLoading}
                batchMode={batchMode}
                selected={selectedSkillIds.has(s.id)}
                onToggleSelection={() => toggleSkillSelection(s.id)}
                onClick={() => {
                  if (batchMode) toggleSkillSelection(s.id)
                  else setSliderSkillId(s.id)
                }}
              />
            ))}
          </div>
        ) : (
          <div className="sm2__list">
            {skills.map((s) => (
              <div
                key={s.id}
                className={`sm2__row${batchMode ? ' sm2__row--selectable' : ''}${selectedSkillIds.has(s.id) ? ' sm2__row--batch-selected' : ''}${copyDiffCount(s) > 0 ? ' sm2__row--copy-diff' : ''}`}
                onClick={() => {
                  if (batchMode) toggleSkillSelection(s.id)
                  else setSliderSkillId(s.id)
                }}
              >
                {batchMode && (
                  <button
                    type="button"
                    className={`sm2__select-check${selectedSkillIds.has(s.id) ? ' sm2__select-check--active' : ''}`}
                    aria-label={`选择 ${s.name}`}
                    onClick={(event) => {
                      event.stopPropagation()
                      toggleSkillSelection(s.id)
                    }}
                  >
                    {selectedSkillIds.has(s.id) ? '✓' : ''}
                  </button>
                )}
                <div className="sm2__row-main">
                  <div className="sm2__row-title">{s.name}</div>
                  <div className="sm2__row-sub">{skillSourceTypeLabel(t, s.sourceType)} · {STATUS_LABEL[s.status] || s.status}</div>
                  <SkillPackMembership
                    packs={skillPacksById[s.id] ?? []}
                    loading={packMembershipsLoading}
                    compact
                  />
                </div>
                <CopyDiffMarker count={copyDiffCount(s)} />
                <AgentBadges skill={s} />
              </div>
            ))}
          </div>
        )}
      </div>

      <SkillDetailSlider
        skillId={sliderSkillId}
        open={!!sliderSkillId}
        onClose={() => setSliderSkillId(null)}
        onDistribute={(s) => setDistributeFor([s])}
        onDelete={(skillId) => void openDelete([skillId])}
      />

      {distributeFor && state.settings && (
        <DistributeDialog
          skills={distributeFor}
          agents={state.agents}
          defaultMode={state.settings.defaultDistributeMode}
          onClose={() => setDistributeFor(null)}
          onDone={reload}
        />
      )}
      {deletePreview && (
        <PreviewDialog
          title={
            isBatchDelete
              ? `批量删除 ${deleteSkillCount} 个 Skill`
              : t('skills.deleteCenterSkill.title', { skillId: deletePreview.skillId })
          }
          confirmLabel={
            deletePreview.affectedTargets.length > 0
              ? t('skills.deleteCenterSkill.preserveCopies')
              : t('skills.deleteCenterSkill.deleteCenterOnly')
          }
          cancelLabel={t('skills.cancel')}
          busyLabel={t('skills.deleteCenterSkill.processing')}
          modalClassName="sm2__modal--delete-skill"
          destructive
          busy={busy}
          onCancel={() => setDeleteReview(null)}
          onConfirm={() => confirmDelete(false)}
          actions={(
            <>
              <button className="sm2__btn" onClick={() => setDeleteReview(null)} disabled={busy}>
                {t('skills.cancel')}
              </button>
              <button
                className="sm2__btn sm2-delete-skill__choice"
                onClick={() => confirmDelete(false)}
                disabled={busy}
              >
                {busy
                  ? t('skills.deleteCenterSkill.processing')
                  : deletePreview.affectedTargets.length > 0
                    ? t('skills.deleteCenterSkill.preserveCopies')
                    : t('skills.deleteCenterSkill.deleteCenterOnly')}
              </button>
              {deletePreview.affectedTargets.length > 0 && (
                <button
                  className="sm2__btn sm2-delete-skill__choice"
                  disabled={busy}
                  onClick={() => confirmDelete(true)}
                >
                  {busy ? t('skills.deleteCenterSkill.processing') : t('skills.deleteCenterSkill.removeAgentInstalls')}
                </button>
              )}
            </>
          )}
        >
          <div className="sm2-delete-skill">
            <div className="sm2-delete-skill__hero">
              <div className="sm2-delete-skill__mark" aria-hidden="true">!</div>
              <div className="sm2-delete-skill__hero-copy">
                <strong>{isBatchDelete ? '确认批量删除中心库 Skill' : t('skills.deleteCenterSkill.confirmTitle')}</strong>
                <span>
                  {deletePreview.affectedTargets.length > 0
                    ? t('skills.deleteCenterSkill.impactWithTargets')
                    : t('skills.deleteCenterSkill.impactNoTargets')}
                </span>
              </div>
              {isBatchDelete && (
                <div className="sm2-delete-skill__impact">
                  <strong>{deleteSkillCount}</strong>
                  <span>中心库 Skill</span>
                </div>
              )}
              <div className="sm2-delete-skill__impact">
                <strong>{deletePreview.affectedTargets.length}</strong>
                <span>{t('skills.deleteCenterSkill.agentInstalls')}</span>
              </div>
            </div>

            {deletePreview.affectedTargets.length > 0 ? (
              <div className="sm2-delete-skill__targets">
                {deletePreview.affectedTargets.map((target) => (
                  <div key={target.targetId} className="sm2-delete-skill__target">
                    <div>
                      <strong>{target.displayName || target.agentId}</strong>
                      <span>{t(`skills.mode.${target.mode}`, { defaultValue: target.mode })} · {t('skills.deleteCenterSkill.referenceCount', { count: target.claimCount })}</span>
                    </div>
                    <code>{target.targetPath}</code>
                  </div>
                ))}
              </div>
            ) : (
              <div className="sm2-delete-skill__zero">
                {t('skills.deleteCenterSkill.noTargets')}
              </div>
            )}

            {deleteLinkTargets.length > 0 && (
              <div className="sm2-delete-skill__note">
                {deleteLinkTargets.map((target) => (
                  <span key={target.targetId}>
                    {t('skills.deleteCenterSkill.linkWarning', { agent: target.displayName || target.agentId })}
                  </span>
                ))}
              </div>
            )}

          </div>
        </PreviewDialog>
      )}
    </div>
  )
}

function FilterSelect({
  label,
  value,
  options,
  onChange,
  disabled = false,
  wide = false,
}: {
  label: string
  value: string
  options: FilterSelectOption[]
  onChange: (value: string) => void
  disabled?: boolean
  wide?: boolean
}) {
  const [open, setOpen] = useState(false)
  const rootRef = useRef<HTMLDivElement>(null)
  const selected = options.find((option) => option.value === value) ?? options[0]

  useEffect(() => {
    if (!open) return
    const closeOnOutside = (event: PointerEvent) => {
      if (!rootRef.current?.contains(event.target as Node)) setOpen(false)
    }
    const closeOnEscape = (event: KeyboardEvent) => {
      if (event.key === 'Escape') setOpen(false)
    }
    window.addEventListener('pointerdown', closeOnOutside)
    window.addEventListener('keydown', closeOnEscape)
    return () => {
      window.removeEventListener('pointerdown', closeOnOutside)
      window.removeEventListener('keydown', closeOnEscape)
    }
  }, [open])

  return (
    <div ref={rootRef} className={`sm2__filter-select${wide ? ' sm2__filter-select--wide' : ''}${open ? ' sm2__filter-select--open' : ''}${disabled ? ' sm2__filter-select--disabled' : ''}`}>
      <button
        type="button"
        className="sm2__filter-select-button"
        aria-haspopup="listbox"
        aria-expanded={open}
        disabled={disabled}
        onClick={() => setOpen((current) => !current)}
      >
        <span className="sm2__filter-select-label">{label}</span>
        <span className="sm2__filter-select-value">{selected.label}</span>
        <span className="sm2__filter-select-caret" aria-hidden="true">⌄</span>
      </button>
      {open && (
        <div className="sm2__filter-select-menu" role="listbox" aria-label={label}>
          {options.map((option) => (
            <button
              key={option.value || '__all'}
              type="button"
              className={`sm2__filter-select-option${option.value === value ? ' sm2__filter-select-option--active' : ''}`}
              role="option"
              aria-selected={option.value === value}
              onClick={() => {
                onChange(option.value)
                setOpen(false)
              }}
            >
              <span>{option.label}</span>
              {option.value === value && <b aria-hidden="true">✓</b>}
            </button>
          ))}
        </div>
      )}
    </div>
  )
}

function deletePreviewSkillIds(preview: DeleteCenterSkillPreview | null): string[] {
  if (!preview) return []
  if (preview.skillIds && preview.skillIds.length > 0) return preview.skillIds
  return preview.skillId ? [preview.skillId] : []
}

function Metric({ value, label, onClick }: { value: number; label: string; onClick?: () => void }) {
  const content = (
    <>
      <div className="sm2__metric-value">{value}</div>
      <div className="sm2__metric-label">{label}</div>
    </>
  )
  if (onClick) {
    return (
      <button type="button" className="sm2__metric sm2__metric--button" aria-label={`${label} ${value}`} onClick={onClick}>
        {content}
      </button>
    )
  }
  return <div className="sm2__metric">{content}</div>
}

function AgentBadges({ skill }: { skill: SkillSummary }) {
  return (
    <div className="sm2__agents">
      {skill.installedAgents.map((a) => (
        <AgentIconBadge key={a.agentId} iconKey={a.iconKey} mode={a.mode} title={`${a.displayName} · ${a.mode} · ${a.status}`} />
      ))}
    </div>
  )
}

function copyDiffCount(skill: SkillSummary): number {
  const changedAgents = skill.installedAgents.filter((agent) => agent.mode === 'copy' && isCopyDiffStatus(agent.status)).length
  return changedAgents > 0 || !isCopyDiffStatus(skill.status) ? changedAgents : 1
}

function isCopyDiffStatus(status: string): boolean {
  return status === 'copy_modified' || status === 'copy_diverged' || status === 'copy_outdated' || status === 'copyDiverged'
}

function CopyDiffMarker({ count }: { count: number }) {
  if (count === 0) return null
  return (
    <span className="sm2__copy-diff-marker" title={`${count} 个复制安装与中心库不同`}>
      <b>Diff</b>
      <span>{count} 个副本有变更</span>
    </span>
  )
}

function SkillPackMembership({
  packs,
  loading,
  compact = false,
}: {
  packs: SkillPackSummary[]
  loading: boolean
  compact?: boolean
}) {
  const label = packs.length > 0
    ? `所属技能包：${packs.map((pack) => pack.name).join('、')}`
    : loading ? '正在载入技能包归属' : '未加入技能包'

  return (
    <div
      className={`sm2__skill-packs${compact ? ' sm2__skill-packs--compact' : ''}${packs.length === 0 ? ' sm2__skill-packs--empty' : ''}`}
      aria-label={label}
    >
      <span className="sm2__skill-packs-label">技能包</span>
      {packs.length > 0 ? packs.map((pack) => (
        <span key={pack.id} className="sm2__skill-pack-chip" title={pack.name}>{pack.name}</span>
      )) : (
        <span className="sm2__skill-pack-empty">{loading ? '载入中…' : '未加入'}</span>
      )}
    </div>
  )
}

function SkillCard({
  skill,
  packs,
  packMembershipsLoading,
  batchMode,
  selected,
  onToggleSelection,
  onClick,
}: {
  skill: SkillSummary
  packs: SkillPackSummary[]
  packMembershipsLoading: boolean
  batchMode: boolean
  selected: boolean
  onToggleSelection: () => void
  onClick: () => void
}) {
  const { t } = useTranslation()
  const diffCount = copyDiffCount(skill)
  return (
    <div className={`sm2__card${batchMode ? ' sm2__card--selectable' : ''}${selected ? ' sm2__card--batch-selected' : ''}${diffCount > 0 ? ' sm2__card--copy-diff' : ''}`} onClick={onClick}>
      <div className="sm2__card-head">
        <div className="sm2__skill-avatar">{(skill.name || 'SK').slice(0, 2).toUpperCase()}</div>
        <div className="sm2__card-titleblock">
          <h3 className="sm2__card-title">{skill.name}</h3>
          <span>{skillSourceTypeLabel(t, skill.sourceType)}</span>
        </div>
        {batchMode ? (
          <button
            type="button"
            className={`sm2__select-check${selected ? ' sm2__select-check--active' : ''}`}
            aria-label={`选择 ${skill.name}`}
            onClick={(event) => {
              event.stopPropagation()
              onToggleSelection()
            }}
          >
            {selected ? '✓' : ''}
          </button>
        ) : (
          <div className="sm2__card-signals">
            <CopyDiffMarker count={diffCount} />
            <span className={`sm2__status-dot sm2__status-dot--${skill.status}`} />
          </div>
        )}
      </div>
      <p className="sm2__card-desc">{skill.description || '（无描述）'}</p>
      <div className="sm2__card-tags">
        <span className={`sm2__tag sm2__tag--${skill.status}`}>{STATUS_LABEL[skill.status] || skill.status}</span>
        <span className="sm2__tag">{skill.skillType}</span>
      </div>
      <SkillPackMembership packs={packs} loading={packMembershipsLoading} />
      <div className="sm2__card-foot">
        {skill.installedAgents.length > 0 && (
          <div className="sm2__agents">
            {skill.installedAgents.map((a) => (
              <AgentIconBadge key={a.agentId} iconKey={a.iconKey} mode={a.mode} title={`${a.displayName} · ${a.mode}`} />
            ))}
          </div>
        )}
        {skill.installedAgents.length === 0 && <span className="sm2__row-sub">尚未分发到 Agent</span>}
      </div>
    </div>
  )
}
