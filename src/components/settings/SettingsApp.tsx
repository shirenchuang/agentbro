import { useEffect, useRef, useState } from 'react'
import type { ReactNode } from 'react'
import { useTranslation } from 'react-i18next'
import { ask } from '@tauri-apps/plugin-dialog'
import { motion, AnimatePresence } from 'framer-motion'
import { SettingsSidebar } from './SettingsSidebar'
import { UpdateDialog } from './UpdateDialog'
import { FirstRunWelcome } from './FirstRunWelcome'
import { FirstAgentSetup } from './FirstAgentSetup'
import { GeneralSection } from './sections/GeneralSection'
import { IslandSection } from './sections/IslandSection'
import { TaskBoardSection } from './sections/TaskBoardSection'
import { AgentMonitorSection } from './sections/AgentMonitorSection'
import { AboutSection } from './sections/AboutSection'
import { SwitchSection } from './sections/SwitchSection'
import { ProviderLinkImportDialog } from './sections/switch/ProviderLinkImportDialog'
import { useSwitchStore } from '../../stores/switchStore'
import { RemoteServersSection } from './sections/RemoteServersSection'
import { SkillManagerSection } from '../skills-v2/SkillManagerSection'
import { MarketplaceInstallTaskDock } from '../skills-v2/MarketplaceInstallTaskDock'
import { useUpdater } from '../../hooks/useUpdater'
import { useConfigStore } from '../../stores/configStore'
import { isTauri } from '../../services/tauriApi'
import type { IslandSettingsView, MonitorSettingsView } from '../../types/capability'
import { useSkillStoreV2 } from '../../stores/skillStoreV2'
import '../../styles/settings.css'

const sections: Record<string, () => ReactNode> = {
  'general': GeneralSection,
  'task-board': TaskBoardSection,
  'remote-servers': RemoteServersSection,
  'skill-manager-v2': SkillManagerSection,
}

interface SettingsAppProps {
  onClose: () => void
}

export function SettingsApp({ onClose }: SettingsAppProps) {
  const { t } = useTranslation()
  const updater = useUpdater()
  const autoInstallUpdate = useConfigStore((s) => s.autoInstallUpdate)
  const analyticsConsentPromptCompleted = useConfigStore((s) => s.analyticsConsentPromptCompleted)
  const [activeSection, setActiveSection] = useState('general')
  const [providerImportRevision, setProviderImportRevision] = useState(0)
  const [activeIslandView, setActiveIslandView] = useState<IslandSettingsView>('overview')
  const [activeMonitorView, setActiveMonitorView] = useState<MonitorSettingsView>('overview')
  const [sidebarCollapsed, setSidebarCollapsed] = useState(false)
  const [updateMinimized, setUpdateMinimized] = useState(false)
  const skillActiveTab = useSkillStoreV2((state) => state.activeTab)
  const skillInstallTab = useSkillStoreV2((state) => state.activeInstallTab)
  const SectionComponent = sections[activeSection] ?? GeneralSection
  const isMarketSection = activeSection === 'island' && activeIslandView === 'market'
  const isSkillManager = activeSection === 'skill-manager-v2'
  const contentClassName = `settings-content settings-scroll${isMarketSection ? ' settings-content--market' : ''}${isSkillManager ? ' settings-content--skill-manager' : ''}`
  // Closing the settings window destroys it, which kills an in-flight update
  // download. Guard both the in-app close button and the macOS traffic-light.
  const downloadingRef = useRef(false)
  useEffect(() => {
    downloadingRef.current = updater.status === 'downloading'
  }, [updater.status])

  const confirmCloseWhileDownloading = async (): Promise<boolean> => {
    if (!downloadingRef.current) return true
    return ask(t('update.closeWhileDownloading'), {
      title: t('update.availableTitle'),
      kind: 'warning',
      okLabel: t('update.closeAnyway'),
      cancelLabel: t('update.keepDownloading'),
    })
  }

  const handleCloseRequest = async () => {
    if (await confirmCloseWhileDownloading()) onClose()
  }

  // The close listener below is registered once for the window's lifetime, so it
  // must read the latest handlers instead of the ones captured on first render:
  // `t` is rebuilt on every language change and a captured `t` keeps rendering
  // the previous language.
  const latestCloseRef = useRef({ confirmCloseWhileDownloading, onClose })
  useEffect(() => {
    latestCloseRef.current = { confirmCloseWhileDownloading, onClose }
  })

  const openFirstAgentSetup = () => {
    setActiveIslandView('integration')
    setActiveSection('first-agent')
  }

  const openMarketplaceInstallTask = () => {
    const skillStore = useSkillStoreV2.getState()
    skillStore.setTab('install')
    skillStore.setInstallTab('official')
    setActiveSection('skill-manager-v2')
  }

  useEffect(() => {
    if (!isTauri()) return
    const unlistenPromise = (async () => {
      const { getCurrentWindow } = await import('@tauri-apps/api/window')
      return getCurrentWindow().onCloseRequested(async (event) => {
        if (!downloadingRef.current) return
        event.preventDefault()
        const { confirmCloseWhileDownloading: confirm, onClose: close } = latestCloseRef.current
        if (await confirm()) close()
      })
    })()
    return () => {
      unlistenPromise.then((unlisten) => unlisten())
    }
    // Registered once for the window's lifetime; the handler reads the current
    // confirm/onClose through latestCloseRef so a language change is picked up.
  }, [])

  return (
    <div className="settings-app">
      <SettingsSidebar
        activeSection={activeSection === 'first-agent' ? 'island' : activeSection}
        activeIslandView={activeIslandView}
        activeMonitorView={activeMonitorView}
        collapsed={sidebarCollapsed}
        onCollapsedChange={setSidebarCollapsed}
        onSelect={setActiveSection}
        onIslandViewChange={(view) => {
          setActiveIslandView(view)
          setActiveSection('island')
        }}
        onMonitorViewChange={setActiveMonitorView}
      />
      <div className={contentClassName}>
        {activeSection !== 'skill-manager-v2' && (
          <div className="settings-window-brand" aria-hidden="true">
            <span className="settings-window-brand__mark">
              <img src="/agentbro-app-icon.png" alt="" />
            </span>
            <span className="settings-window-brand__copy">
              <span className="settings-window-brand__name">AgentBro</span>
              <span className="settings-window-brand__slogan">{t('notch.slogan')}</span>
            </span>
          </div>
        )}
        <button
          className="settings-close-btn"
          onClick={handleCloseRequest}
        >
          {t('settings.close')}
        </button>
        {!autoInstallUpdate && (updater.status === 'available' || updater.status === 'ready') && updater.version && (
          <button
            className="settings-update-pill"
            type="button"
            title={t('settings.installNow', { defaultValue: 'Install Now' }) + ` v${updater.version}`}
            onClick={() => updater.installUpdate()}
          >
            <span aria-hidden="true">↑</span>
            <span>{t('settings.installNow', { defaultValue: 'Install' })}</span>
            <em>v{updater.version}</em>
          </button>
        )}
        <AnimatePresence mode="wait">
          <motion.div
            key={activeSection}
            initial={{ opacity: 0, y: 8 }}
            animate={{ opacity: 1, y: 0 }}
            exit={{ opacity: 0, y: -8 }}
            transition={{ duration: 0.15 }}
          >
            {activeSection === 'first-agent' ? (
              <FirstAgentSetup onExit={() => setActiveSection('island')} />
            ) : activeSection === 'island' ? (
              <IslandSection activeView={activeIslandView} onConnectAgent={openFirstAgentSetup} />
            ) : activeSection === 'monitor' ? (
              <AgentMonitorSection activeView={activeMonitorView} />
            ) : activeSection === 'switch' ? (
              <SwitchSection key={providerImportRevision} />
            ) : activeSection === 'about' ? (
              <AboutSection
                updateStatus={updater.status}
                updateInstallChannel={updater.installChannel}
                updateVersion={updater.version}
                updateError={updater.error}
                updateRestartPending={updater.restartPending}
                updateRestartBlockedByActivity={updater.restartBlockedByActivity}
                updateBlockingSessionCount={updater.blockingSessionCount}
                onCheckForUpdate={updater.checkForUpdate}
              />
            ) : (
              <SectionComponent />
            )}
          </motion.div>
        </AnimatePresence>
      </div>

      {(updater.status === 'available' || updater.status === 'downloading' || updater.status === 'ready') && updater.version && (
        <UpdateDialog
          version={updater.version}
          notes={updater.notes}
          date={updater.date}
          status={updater.status}
          error={updater.error}
          installChannel={updater.installChannel}
          manualDownloadUrl={updater.manualDownloadUrl}
          downloadProgress={updater.downloadProgress}
          restartPending={updater.restartPending}
          restartBlockedByActivity={updater.restartBlockedByActivity}
          blockingSessionCount={updater.blockingSessionCount}
          minimized={updateMinimized}
          onMinimize={() => setUpdateMinimized(true)}
          onExpand={() => setUpdateMinimized(false)}
          onInstall={updater.installUpdate}
          onDismiss={() => {
            setUpdateMinimized(false)
            updater.dismissUpdate()
          }}
        />
      )}
      <ProviderLinkImportDialog onImported={(appType) => {
        useSwitchStore.getState().setActiveAppType(appType)
        setProviderImportRevision((revision) => revision + 1)
        setActiveSection('switch')
      }} />
      {!analyticsConsentPromptCompleted && <FirstRunWelcome onConnect={openFirstAgentSetup} />}
      <MarketplaceInstallTaskDock
        hidden={activeSection === 'skill-manager-v2' && skillActiveTab === 'install' && skillInstallTab === 'official'}
        onOpen={openMarketplaceInstallTask}
      />
    </div>
  )
}
