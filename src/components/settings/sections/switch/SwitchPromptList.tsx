import { useEffect, useState } from 'react'
import { useSwitchStore } from '../../../../stores/switchStore'
import { SwitchPromptEditor } from './SwitchPromptEditor'
import type { SwitchAppType, SwitchPrompt } from '../../../../services/switchApi'

export function SwitchPromptList() {
  const appType = useSwitchStore((state) => state.activeAppType)
  return <PromptListForApp key={appType} appType={appType} />
}

function PromptListForApp({ appType }: { appType: SwitchAppType }) {
  const { prompts, promptsLoading, error, loadPrompts, deletePrompt, togglePrompt, applyPrompts, clearError } = useSwitchStore()
  const [editingPrompt, setEditingPrompt] = useState<SwitchPrompt | null>(null)
  const [showEditor, setShowEditor] = useState(false)
  const [pendingDelete, setPendingDelete] = useState<SwitchPrompt | null>(null)
  const [applying, setApplying] = useState(false)

  useEffect(() => {
    void loadPrompts(appType)
  }, [appType, loadPrompts])

  useEffect(() => {
    if (error) {
      const t = setTimeout(clearError, 5000)
      return () => clearTimeout(t)
    }
  }, [error, clearError])

  const handleNew = () => {
    setEditingPrompt(null)
    setShowEditor(true)
  }

  const handleEdit = (prompt: SwitchPrompt) => {
    setEditingPrompt(prompt)
    setShowEditor(true)
  }

  const handleEditorClose = () => {
    setShowEditor(false)
    setEditingPrompt(null)
  }

  const confirmDelete = () => {
    if (pendingDelete) {
      void deletePrompt(pendingDelete.app_type, pendingDelete.id)
      setPendingDelete(null)
    }
  }

  const handleApply = async () => {
    setApplying(true)
    await applyPrompts(appType)
    setApplying(false)
  }

  if (showEditor) {
    return (
      <>
        {error && <div className="switch-error">{error}</div>}
        <SwitchPromptEditor prompt={editingPrompt} onClose={handleEditorClose} />
      </>
    )
  }

  return (
    <div>
      {error && <div className="switch-error">{error}</div>}

      <div className="switch-provider-list__header">
        <h3>Prompt 列表</h3>
        <div style={{ display: 'flex', gap: 6 }}>
          <button
            type="button"
            className="switch-btn switch-btn--small"
            disabled={applying}
            onClick={handleApply}
          >
            {applying ? '写入中...' : '写入配置'}
          </button>
          <button type="button" className="switch-btn switch-btn--primary" onClick={handleNew}>
            + 添加 Prompt
          </button>
        </div>
      </div>

      {promptsLoading && <div className="switch-loading">加载中...</div>}

      {!promptsLoading && prompts.length === 0 && (
        <div className="switch-empty">
          <span>当前未配置任何 Prompt</span>
          <button type="button" className="switch-btn switch-btn--primary" onClick={handleNew}>
            + 添加 Prompt
          </button>
        </div>
      )}

      <div className="switch-provider-cards">
        {prompts.map((p) => (
          <div key={p.id} className="switch-prompt-card">
            <div className="switch-prompt-card__header">
              <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
                <label className="switch-prompt-toggle">
                  <input
                    type="checkbox"
                    checked={p.enabled}
                    onChange={() => togglePrompt(p.app_type, p.id)}
                  />
                </label>
                <div>
                  <strong style={{ fontSize: 14, color: 'var(--settings-text-primary)' }}>{p.name}</strong>
                  {p.description && <div style={{ fontSize: 12, color: 'var(--settings-text-secondary)', marginTop: 1 }}>{p.description}</div>}
                </div>
              </div>
              <div className="switch-provider-card__actions" style={{ opacity: 1 }}>
                <button type="button" className="switch-btn switch-btn--small" onClick={() => handleEdit(p)}>
                  编辑
                </button>
                <button type="button" className="switch-btn switch-btn--small switch-btn--danger" onClick={() => setPendingDelete(p)}>
                  删除
                </button>
              </div>
            </div>
            <div className="switch-prompt-card__preview">
              {p.content.slice(0, 200)}{p.content.length > 200 ? '...' : ''}
            </div>
          </div>
        ))}
      </div>

      {pendingDelete && (
        <div className="switch-confirm-overlay">
          <div className="switch-confirm-dialog">
            <p>确定删除该 Prompt？此操作不可撤销。</p>
            <div className="switch-confirm-dialog__actions">
              <button type="button" className="switch-btn" onClick={() => setPendingDelete(null)}>取消</button>
              <button type="button" className="switch-btn switch-btn--danger" onClick={confirmDelete}>删除</button>
            </div>
          </div>
        </div>
      )}
    </div>
  )
}
