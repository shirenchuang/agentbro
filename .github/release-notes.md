# AgentBro v{{VERSION}}

## English

AgentBro v{{VERSION}} is the first stable release of the 3.9 line. It carries the 91 pull requests merged after `v3.8.0`: project and session migration across Claude Code, Codex, ZCode, OpenCode and Antigravity; a large round of Skill and skill-pack resilience fixes; island transcript, focus and status fixes; Agent Switch and provider activation fixes; remote (SSH) hook forwarding corrections; per-agent adapter fixes; Windows fixes; and complete five-locale coverage.

### Highlights

- **Project and session migration across harnesses.** Conversations can now be migrated between Claude Code, Codex, ZCode and OpenCode in both directions, and Antigravity sessions and native OpenCode 2.x sessions are brought into the same flow. Recent projects are discovered and folders can be chosen natively, frequent projects are easier to reopen, moved project directories are recovered, and project conversation activity, scan feedback, effective local configuration, resources on SSH hosts and the selected worktree's Git context are all reported. (16 PRs)
- **Skills and skill packs no longer lose data when something fails.** Every failure path now preserves what was already installed: existing skills survive a failed replacement, installed skills survive a failed pack update or revocation, original skills survive a failed adoption, shared skills survive directory aliases, and skills are restored when pack membership cleanup fails. The skill library list stays in place while pack memberships reload, stale file reads no longer overwrite the local Skill detail, completed installs close before refreshing, skipped installs are reported, occupied pack IDs are shown before a pinned restore, and source updates are no longer offered on SSH runtimes that cannot perform them. (16 PRs)
- **Island transcripts, focus and status are more reliable.** Live transcripts survive history reads and bounded transcripts keep their replies, incomplete transcript records are retried, independent Island requests stay current after a reply, follow-up drafts survive send failures, and keyboard focus moves between session titles and is restored across session views. Pending approval status and saved ZCode conversation history are shown in the Island, the Island stays current with QwenWork activity, a re-applied session mute lasts until its own expiry, statusline updates without rate limits are kept, and tool status is no longer shown in the collapsed island when that setting is off. (13 PRs)
- **Agent Switch and provider activation behave predictably.** Agent Switch data and actions stay scoped to their own agent, Agent Monitor usage is scoped to the selected agent and period, provider links can be previewed and imported, Claude settings are preserved during provider activation, Codex providers activate through native configuration, OpenCode provider switches apply to the active settings, provider health and reachability are reported accurately, Gemini prompts no longer carry client metadata, the Agent inventory is preserved during Hook updates, and only the reviewed Aider installation is uninstalled. (10 PRs)
- **Remote (SSH) hook events carry the data the island needs.** Failed remote tools now report their errors instead of being recorded as successes, bridge-reported `PostToolUse` failures are recorded as errors across ten adapters, Cline tool failures that the bridge flattens into `tool_error` are still reported, WorkBuddy's category and confirmation fields reach permission prompts with the real tool name, command and tool call id, subagent context is forwarded from the remote hook script, the registered event name is passed to remote hooks, the denial reason and `tool_call_id` are forwarded from remote hook events, camelCase `notificationType` is accepted in the remote Notification hook, and the remote Gemini `BeforeTool` hook is gated on the island permission decision. (12 PRs)
- **Per-agent adapter fixes.** Hermes sessions end when the bridge reports `SessionEnd` and Hermes' own plugin events are parsed, failed Kimi and Antigravity tools complete instead of being left running, OpenCode `tool_state` is forwarded so failed tools are not recorded as successes, Cursor's own hook events are parsed by the cursor adapters, Copilot's `errorOccurred` text is kept instead of a fixed fallback sentence, custom Claude Code hooks install into the selected Settings file, OpenCode hooks use the active config root, and the DeepSeek Harness is detected at its registered Windows location with stale hook endpoints repaired and stale approvals withdrawn. (11 PRs)
- **Windows fixes.** POSIX-only Agent shims are ignored on Windows, newly saved Windows paths are included when opening desktop Agents, the active first-run Settings window stays above the Island, window order is respected during Island hover, and the native Windows permission socket closure and the installed QwenWork idle card state are covered by tests. (6 PRs)
- **Localization is complete across all five locales.** Missing locale keys that previously fell back to Chinese text were added, every translation key the app uses is now defined in all five locales, and a native settings close is confirmed in the current language. (3 PRs)
- **Stability and internal consistency.** Monitored requests finish when the client disconnects, observed Claude Code usage history is persisted, and the `DiagnosticEvent` and `DisplayLevel` serde representations now match the casing the frontend declares. (4 PRs)

### Install and update

- The macOS build is **code-signed and notarized**, so Gatekeeper will not block the first launch.
- The Windows installers are **not code-signed**, so SmartScreen may warn before installing.
- Because this is a stable release, the **in-app updater, the Homebrew cask and the download mirror are all updated**. Existing installations will pick this version up through the normal update path.
- This build **changes the embedded remote (SSH) hook script**. Existing remote installations must run **Install** again to pick up the new script.

### Downloads

- macOS universal DMG `AgentBro_{{VERSION}}_universal.dmg`, plus `AgentBro_latest_universal.dmg`
- macOS updater archive `AgentBro.app.tar.gz` and `AgentBro.app.tar.gz.sig`
- Windows x64 installers `AgentBro_{{VERSION}}_x64-setup.exe` and `AgentBro_{{VERSION}}_x64_en-US.msi`, plus `AgentBro_latest_x64-setup.exe` and `AgentBro_latest_x64.msi`
- `checksums.txt`, `checksums-windows.txt` and `latest.json`

### Notes

- macOS artifacts are code-signed and notarized; Windows installers are unsigned.
- [Full changes since v3.8.0](https://github.com/shirenchuang/agentbro/compare/v3.8.0...v{{VERSION}})

### Full changelog

**Projects and session migration** (16)

- [#727](https://github.com/shirenchuang/agentbro/pull/727) feat: bring Antigravity sessions into project migration
- [#729](https://github.com/shirenchuang/agentbro/pull/729) feat: discover recent projects and choose folders natively
- [#735](https://github.com/shirenchuang/agentbro/pull/735) feat: make frequent projects easier to reopen
- [#725](https://github.com/shirenchuang/agentbro/pull/725) feat: migrate Claude Code conversations with Codex and ZCode
- [#723](https://github.com/shirenchuang/agentbro/pull/723) feat: migrate Codex project conversations back to ZCode
- [#721](https://github.com/shirenchuang/agentbro/pull/721) feat: migrate ZCode project conversations to Codex
- [#733](https://github.com/shirenchuang/agentbro/pull/733) feat: recover moved project directories
- [#731](https://github.com/shirenchuang/agentbro/pull/731) feat: show project conversation activity and scan feedback
- [#737](https://github.com/shirenchuang/agentbro/pull/737) fix: improve project path and removal controls
- [#747](https://github.com/shirenchuang/agentbro/pull/747) fix: preserve completed project scans across refreshes
- [#745](https://github.com/shirenchuang/agentbro/pull/745) fix: report effective local project configurations
- [#741](https://github.com/shirenchuang/agentbro/pull/741) fix: report project resources on SSH hosts
- [#771](https://github.com/shirenchuang/agentbro/pull/771) fix: show Git context for the selected project worktree
- [#809](https://github.com/shirenchuang/agentbro/pull/809) fix: keep completed project migration results available
- [#811](https://github.com/shirenchuang/agentbro/pull/811) feat: migrate project conversations to and from OpenCode
- [#815](https://github.com/shirenchuang/agentbro/pull/815) feat: bring native OpenCode 2.x sessions into the Island

**Skills and skill packs** (16)

- [#739](https://github.com/shirenchuang/agentbro/pull/739) fix: report actual Skill Manager path actions
- [#781](https://github.com/shirenchuang/agentbro/pull/781) fix: keep SSH skill pack updates visible and retryable
- [#783](https://github.com/shirenchuang/agentbro/pull/783) fix: preserve SSH skills when installation fails
- [#759](https://github.com/shirenchuang/agentbro/pull/759) fix: preserve existing Skills when replacement fails
- [#779](https://github.com/shirenchuang/agentbro/pull/779) fix: preserve installed skills when pack updates fail
- [#751](https://github.com/shirenchuang/agentbro/pull/751) fix: preserve shared Skills across directory aliases
- [#789](https://github.com/shirenchuang/agentbro/pull/789) fix: preserve original skills when adoption fails
- [#791](https://github.com/shirenchuang/agentbro/pull/791) fix: preserve skills when pack revocation fails
- [#793](https://github.com/shirenchuang/agentbro/pull/793) fix: restore skills when pack membership cleanup fails
- [#757](https://github.com/shirenchuang/agentbro/pull/757) fix: report skipped Skill installs in Agent Management
- [#763](https://github.com/shirenchuang/agentbro/pull/763) fix: show occupied Skill Pack IDs before pinned restore
- [#807](https://github.com/shirenchuang/agentbro/pull/807) fix: keep project Skill installs inside the registered directory
- [#761](https://github.com/shirenchuang/agentbro/pull/761) fix: close completed Skill installs before refreshing
- [#856](https://github.com/shirenchuang/agentbro/pull/856) fix: keep the skill library list while pack memberships reload
- [#858](https://github.com/shirenchuang/agentbro/pull/858) fix: ignore stale file reads in the local Agent Skill detail
- [#895](https://github.com/shirenchuang/agentbro/pull/895) fix: stop offering Skill source updates on SSH runtimes (#894)

**Island transcripts, focus and status** (13)

- [#744](https://github.com/shirenchuang/agentbro/pull/744) fix: show pending approval status in the Island
- [#718](https://github.com/shirenchuang/agentbro/pull/718) fix: show saved ZCode conversation history in the Island
- [#805](https://github.com/shirenchuang/agentbro/pull/805) fix: keep Island follow-up drafts through send failures
- [#787](https://github.com/shirenchuang/agentbro/pull/787) fix: keep independent Island requests current after a reply
- [#795](https://github.com/shirenchuang/agentbro/pull/795) fix: keep the Island current with QwenWork activity
- [#785](https://github.com/shirenchuang/agentbro/pull/785) fix: move Island keyboard focus between session titles
- [#755](https://github.com/shirenchuang/agentbro/pull/755) fix: preserve live Island transcripts during history reads
- [#767](https://github.com/shirenchuang/agentbro/pull/767) fix: preserve replies in bounded live Island transcripts
- [#753](https://github.com/shirenchuang/agentbro/pull/753) fix: restore keyboard focus across Island session views
- [#769](https://github.com/shirenchuang/agentbro/pull/769) fix: retry incomplete Island transcript records
- [#851](https://github.com/shirenchuang/agentbro/pull/851) fix: stop showing tool status in the collapsed island when the setting is off
- [#847](https://github.com/shirenchuang/agentbro/pull/847) fix: keep a re-applied session mute until its own expiry
- [#859](https://github.com/shirenchuang/agentbro/pull/859) fix: keep statusline updates that carry no rate limits

**Agent Switch and provider activation** (10)

- [#822](https://github.com/shirenchuang/agentbro/pull/822) fix: keep Agent Switch data and actions scoped to their agent
- [#823](https://github.com/shirenchuang/agentbro/pull/823) fix: scope Agent Monitor usage to the selected agent and period
- [#829](https://github.com/shirenchuang/agentbro/pull/829) fix: preview and import Agent Switch provider links
- [#831](https://github.com/shirenchuang/agentbro/pull/831) fix: preserve Claude settings during provider activation
- [#835](https://github.com/shirenchuang/agentbro/pull/835) fix: activate Codex providers through native configuration
- [#837](https://github.com/shirenchuang/agentbro/pull/837) fix: report provider health and reachability accurately
- [#819](https://github.com/shirenchuang/agentbro/pull/819) fix: apply OpenCode provider switches to the active settings
- [#833](https://github.com/shirenchuang/agentbro/pull/833) fix: show Gemini prompts without client metadata
- [#749](https://github.com/shirenchuang/agentbro/pull/749) fix: preserve Agent inventory during Hook updates
- [#715](https://github.com/shirenchuang/agentbro/pull/715) fix: uninstall only the reviewed Aider installation

**Remote (SSH) hook forwarding** (12)

- [#861](https://github.com/shirenchuang/agentbro/pull/861) fix: forward remote tool responses so failed remote tools report errors
- [#854](https://github.com/shirenchuang/agentbro/pull/854) fix: record bridge-reported PostToolUse failures as errors in ten adapters
- [#867](https://github.com/shirenchuang/agentbro/pull/867) fix: report Cline tool failures that the bridge flattens into tool_error
- [#865](https://github.com/shirenchuang/agentbro/pull/865) test: cover remote hook tool failures end to end in the hook server
- [#871](https://github.com/shirenchuang/agentbro/pull/871) fix: forward WorkBuddy category so permission prompts show the real tool name
- [#873](https://github.com/shirenchuang/agentbro/pull/873) fix: forward WorkBuddy confirmation fields so permission prompts keep the command and tool call id
- [#875](https://github.com/shirenchuang/agentbro/pull/875) fix: forward subagent context from the remote hook script
- [#877](https://github.com/shirenchuang/agentbro/pull/877) fix: pass the registered event name to remote hooks and align event normalization
- [#879](https://github.com/shirenchuang/agentbro/pull/879) fix: forward the denial reason and tool_call_id from remote hook events
- [#881](https://github.com/shirenchuang/agentbro/pull/881) fix: forward the tool call id from remote permission requests
- [#883](https://github.com/shirenchuang/agentbro/pull/883) fix: accept camelCase notificationType in the remote Notification hook
- [#885](https://github.com/shirenchuang/agentbro/pull/885) fix: gate remote gemini BeforeTool on the island permission decision

**Per-agent adapter fixes** (11)

- [#844](https://github.com/shirenchuang/agentbro/pull/844) fix: end Hermes sessions when the bridge reports SessionEnd
- [#850](https://github.com/shirenchuang/agentbro/pull/850) fix: complete failed Kimi and Antigravity tools instead of leaving them running
- [#869](https://github.com/shirenchuang/agentbro/pull/869) fix: forward OpenCode tool_state so failed tools are not recorded as successes
- [#887](https://github.com/shirenchuang/agentbro/pull/887) fix: parse the Hermes hook events its own plugin emits
- [#889](https://github.com/shirenchuang/agentbro/pull/889) fix: parse Cursor's own hook events in the cursor adapters
- [#892](https://github.com/shirenchuang/agentbro/pull/892) fix: keep Copilot's errorOccurred text instead of the generic fallback
- [#841](https://github.com/shirenchuang/agentbro/pull/841) fix: install custom Claude Code hooks into the selected Settings file
- [#803](https://github.com/shirenchuang/agentbro/pull/803) fix: detect DeepSeek Harness at its registered Windows location
- [#801](https://github.com/shirenchuang/agentbro/pull/801) fix: repair stale DeepSeek Harness Hook endpoints
- [#799](https://github.com/shirenchuang/agentbro/pull/799) fix: withdraw stale DeepSeek Harness approvals
- [#813](https://github.com/shirenchuang/agentbro/pull/813) fix: use the active OpenCode config root for Hooks

**Windows** (6)

- [#773](https://github.com/shirenchuang/agentbro/pull/773) fix: ignore POSIX-only Agent shims on Windows
- [#765](https://github.com/shirenchuang/agentbro/pull/765) fix: include newly saved Windows paths when opening desktop Agents
- [#775](https://github.com/shirenchuang/agentbro/pull/775) fix: keep active Windows first-run Settings above the Island
- [#777](https://github.com/shirenchuang/agentbro/pull/777) fix: respect Windows window order during Island hover
- [#818](https://github.com/shirenchuang/agentbro/pull/818) test: handle native Windows permission socket closure
- [#797](https://github.com/shirenchuang/agentbro/pull/797) test: require the installed QwenWork idle card state

**Localization** (3)

- [#840](https://github.com/shirenchuang/agentbro/pull/840) fix: add missing locale keys that fell back to Chinese text
- [#845](https://github.com/shirenchuang/agentbro/pull/845) fix: define every translation key the app uses in all five locales
- [#863](https://github.com/shirenchuang/agentbro/pull/863) fix: confirm a native settings close in the current language

**Stability and internal consistency** (4)

- [#827](https://github.com/shirenchuang/agentbro/pull/827) fix: finish monitored requests when the client disconnects
- [#825](https://github.com/shirenchuang/agentbro/pull/825) fix: persist observed Claude Code usage history
- [#716](https://github.com/shirenchuang/agentbro/pull/716) chore: sync v3.8.0 back to dev
- [#897](https://github.com/shirenchuang/agentbro/pull/897) fix: align DiagnosticEvent and DisplayLevel serde casing with frontend types

## 中文

AgentBro v{{VERSION}} 是 3.9 线的首个稳定版，包含 `v3.8.0` 之后合入的 91 个 PR：跨 Claude Code、Codex、ZCode、OpenCode 与 Antigravity 的项目与会话迁移；一大批 Skill 与技能包的失败兜底修复；岛内转录、焦点与状态修复；Agent 切换与供应商激活修复；远程（SSH）hook 转发修正；各 Agent 适配器修正；Windows 修正；以及五语言完整覆盖。

### 重点更新

- **跨 Harness 的项目与会话迁移。** 现在可以在 Claude Code、Codex、ZCode 与 OpenCode 之间双向迁移会话，Antigravity 会话与原生 OpenCode 2.x 会话也接入了同一套流程。近期项目可被发现、文件夹可原生选择，常用项目更易重新打开，被移动的项目目录可恢复，项目会话活动、扫描反馈、实际生效的本地配置、SSH 主机上的资源以及所选 worktree 的 Git 上下文都会上报。（16 个 PR）
- **Skill 与技能包在失败时不再丢数据。** 所有失败路径现在都会保留已安装的内容：替换失败时保留已有 Skill，技能包更新或吊销失败时保留已安装 Skill，adoption 失败时保留原 Skill，目录别名下的共享 Skill 得以保留，技能包成员清理失败时恢复 Skill。技能库列表在成员关系重载期间保持不变，过期的文件读取不再覆盖本地 Skill 详情，已完成的安装会在刷新前关闭，被跳过的安装会明确上报，钉住恢复前会显示已被占用的技能包 ID，来源更新也不再出现在无法执行它的 SSH 运行环境上。（16 个 PR）
- **岛内转录、焦点与状态更可靠。** 实时转录在读取历史时得以保留，有界转录保留回复，不完整的转录记录会重试，独立请求在回复后保持最新，跟进草稿在发送失败后保留，键盘焦点可在会话标题间移动并在切换视图后恢复。待审批状态与已保存的 ZCode 会话历史会显示在岛内，岛内与 QwenWork 活动保持同步，重新应用的会话静音持续到自身到期，不含速率限制的 statusline 更新会被保留，折叠态岛内在该设置关闭时不再显示工具状态。（13 个 PR）
- **Agent 切换与供应商激活行为可预期。** Agent Switch 的数据与操作保持在各自 Agent 范围内，Agent Monitor 用量限定在所选 Agent 与时间段，供应商链接可预览与导入，供应商激活时保留 Claude 设置，Codex 供应商通过原生配置激活，OpenCode 供应商切换应用到当前设置，供应商健康与可达性上报准确，Gemini 提示不再携带客户端元数据，Hook 更新期间保留 Agent 清单，且只卸载经过审阅的 Aider 安装。（10 个 PR）
- **远程（SSH）hook 事件携带岛内所需的数据。** 失败的远程工具现在会如实上报错误而不再被记为成功，bridge 上报的 `PostToolUse` 失败在十个适配器中记为错误，bridge 压平成 `tool_error` 的 Cline 工具失败仍会上报，WorkBuddy 的 category 与确认字段会带着真实工具名、命令与 tool call id 进入权限提示，子 Agent 上下文会从远程 hook 脚本转发，注册的事件名会传给远程 hook，拒绝原因与 `tool_call_id` 会从远程 hook 事件转发，远程 Notification hook 接受 camelCase 的 `notificationType`，远程 Gemini `BeforeTool` hook 会受岛内权限决定门控。（12 个 PR）
- **各 Agent 适配器修正。** bridge 上报 `SessionEnd` 时结束 Hermes 会话并解析 Hermes 自己插件发出的事件，失败的 Kimi 与 Antigravity 工具会完成而不再悬挂，OpenCode 的 `tool_state` 被转发从而不再把失败工具记为成功，cursor 适配器可解析 Cursor 自己的 hook 事件，Copilot 的 `errorOccurred` 文本被保留而不再回退成固定文案，自定义 Claude Code hook 会装进所选 Settings 文件，OpenCode hook 使用当前生效的配置根目录，DeepSeek Harness 在其注册的 Windows 位置被检测到，陈旧的 hook 端点被修复、陈旧的审批被撤回。（11 个 PR）
- **Windows 修正。** Windows 上忽略仅 POSIX 的 Agent shim，打开桌面 Agent 时包含新保存的 Windows 路径，活动的首次运行 Settings 窗口保持在岛内之上，岛内悬停时遵循窗口顺序，原生 Windows 权限 socket 关闭与已安装的 QwenWork 空闲卡片状态均有测试覆盖。（6 个 PR）
- **五语言本地化已完整。** 补齐了此前回退成中文的缺失语言键，应用使用的每个翻译键现在在五份语言文件中都有定义，原生设置关闭确认使用当前语言。（3 个 PR）
- **稳定性与内部一致性。** 客户端断开时结束被监视的请求，观测到的 Claude Code 用量历史得以持久化，`DiagnosticEvent` 与 `DisplayLevel` 的 serde 表示现在与前端声明的大小写一致。（4 个 PR）

### 安装与更新

- macOS 版本**已代码签名并公证**，首次启动不会被 Gatekeeper 拦截。
- Windows 安装包**未代码签名**，安装前可能出现 SmartScreen 提示。
- 因为这是稳定版，**应用内更新、Homebrew cask 与下载镜像都会同步更新**，已有安装会通过正常更新通道升级到本版本。
- 本版本**改动了内嵌的远程（SSH）hook 脚本**，已有的远程安装必须重新执行一次**安装**才能用上新脚本。

### 下载

- macOS 通用安装包 `AgentBro_{{VERSION}}_universal.dmg`，以及 `AgentBro_latest_universal.dmg`
- macOS 更新归档 `AgentBro.app.tar.gz` 与 `AgentBro.app.tar.gz.sig`
- Windows x64 安装包 `AgentBro_{{VERSION}}_x64-setup.exe` 与 `AgentBro_{{VERSION}}_x64_en-US.msi`，以及 `AgentBro_latest_x64-setup.exe` 与 `AgentBro_latest_x64.msi`
- `checksums.txt`、`checksums-windows.txt` 与 `latest.json`

### 说明

- macOS 产物已代码签名并公证；Windows 安装包未签名。
- [自 v3.8.0 以来的完整改动](https://github.com/shirenchuang/agentbro/compare/v3.8.0...v{{VERSION}})

### 完整改动清单

**项目与会话迁移** (16)

- [#727](https://github.com/shirenchuang/agentbro/pull/727) feat: bring Antigravity sessions into project migration
- [#729](https://github.com/shirenchuang/agentbro/pull/729) feat: discover recent projects and choose folders natively
- [#735](https://github.com/shirenchuang/agentbro/pull/735) feat: make frequent projects easier to reopen
- [#725](https://github.com/shirenchuang/agentbro/pull/725) feat: migrate Claude Code conversations with Codex and ZCode
- [#723](https://github.com/shirenchuang/agentbro/pull/723) feat: migrate Codex project conversations back to ZCode
- [#721](https://github.com/shirenchuang/agentbro/pull/721) feat: migrate ZCode project conversations to Codex
- [#733](https://github.com/shirenchuang/agentbro/pull/733) feat: recover moved project directories
- [#731](https://github.com/shirenchuang/agentbro/pull/731) feat: show project conversation activity and scan feedback
- [#737](https://github.com/shirenchuang/agentbro/pull/737) fix: improve project path and removal controls
- [#747](https://github.com/shirenchuang/agentbro/pull/747) fix: preserve completed project scans across refreshes
- [#745](https://github.com/shirenchuang/agentbro/pull/745) fix: report effective local project configurations
- [#741](https://github.com/shirenchuang/agentbro/pull/741) fix: report project resources on SSH hosts
- [#771](https://github.com/shirenchuang/agentbro/pull/771) fix: show Git context for the selected project worktree
- [#809](https://github.com/shirenchuang/agentbro/pull/809) fix: keep completed project migration results available
- [#811](https://github.com/shirenchuang/agentbro/pull/811) feat: migrate project conversations to and from OpenCode
- [#815](https://github.com/shirenchuang/agentbro/pull/815) feat: bring native OpenCode 2.x sessions into the Island

**Skill 与技能包** (16)

- [#739](https://github.com/shirenchuang/agentbro/pull/739) fix: report actual Skill Manager path actions
- [#781](https://github.com/shirenchuang/agentbro/pull/781) fix: keep SSH skill pack updates visible and retryable
- [#783](https://github.com/shirenchuang/agentbro/pull/783) fix: preserve SSH skills when installation fails
- [#759](https://github.com/shirenchuang/agentbro/pull/759) fix: preserve existing Skills when replacement fails
- [#779](https://github.com/shirenchuang/agentbro/pull/779) fix: preserve installed skills when pack updates fail
- [#751](https://github.com/shirenchuang/agentbro/pull/751) fix: preserve shared Skills across directory aliases
- [#789](https://github.com/shirenchuang/agentbro/pull/789) fix: preserve original skills when adoption fails
- [#791](https://github.com/shirenchuang/agentbro/pull/791) fix: preserve skills when pack revocation fails
- [#793](https://github.com/shirenchuang/agentbro/pull/793) fix: restore skills when pack membership cleanup fails
- [#757](https://github.com/shirenchuang/agentbro/pull/757) fix: report skipped Skill installs in Agent Management
- [#763](https://github.com/shirenchuang/agentbro/pull/763) fix: show occupied Skill Pack IDs before pinned restore
- [#807](https://github.com/shirenchuang/agentbro/pull/807) fix: keep project Skill installs inside the registered directory
- [#761](https://github.com/shirenchuang/agentbro/pull/761) fix: close completed Skill installs before refreshing
- [#856](https://github.com/shirenchuang/agentbro/pull/856) fix: keep the skill library list while pack memberships reload
- [#858](https://github.com/shirenchuang/agentbro/pull/858) fix: ignore stale file reads in the local Agent Skill detail
- [#895](https://github.com/shirenchuang/agentbro/pull/895) fix: stop offering Skill source updates on SSH runtimes (#894)

**岛内转录、焦点与状态** (13)

- [#744](https://github.com/shirenchuang/agentbro/pull/744) fix: show pending approval status in the Island
- [#718](https://github.com/shirenchuang/agentbro/pull/718) fix: show saved ZCode conversation history in the Island
- [#805](https://github.com/shirenchuang/agentbro/pull/805) fix: keep Island follow-up drafts through send failures
- [#787](https://github.com/shirenchuang/agentbro/pull/787) fix: keep independent Island requests current after a reply
- [#795](https://github.com/shirenchuang/agentbro/pull/795) fix: keep the Island current with QwenWork activity
- [#785](https://github.com/shirenchuang/agentbro/pull/785) fix: move Island keyboard focus between session titles
- [#755](https://github.com/shirenchuang/agentbro/pull/755) fix: preserve live Island transcripts during history reads
- [#767](https://github.com/shirenchuang/agentbro/pull/767) fix: preserve replies in bounded live Island transcripts
- [#753](https://github.com/shirenchuang/agentbro/pull/753) fix: restore keyboard focus across Island session views
- [#769](https://github.com/shirenchuang/agentbro/pull/769) fix: retry incomplete Island transcript records
- [#851](https://github.com/shirenchuang/agentbro/pull/851) fix: stop showing tool status in the collapsed island when the setting is off
- [#847](https://github.com/shirenchuang/agentbro/pull/847) fix: keep a re-applied session mute until its own expiry
- [#859](https://github.com/shirenchuang/agentbro/pull/859) fix: keep statusline updates that carry no rate limits

**Agent 切换与供应商激活** (10)

- [#822](https://github.com/shirenchuang/agentbro/pull/822) fix: keep Agent Switch data and actions scoped to their agent
- [#823](https://github.com/shirenchuang/agentbro/pull/823) fix: scope Agent Monitor usage to the selected agent and period
- [#829](https://github.com/shirenchuang/agentbro/pull/829) fix: preview and import Agent Switch provider links
- [#831](https://github.com/shirenchuang/agentbro/pull/831) fix: preserve Claude settings during provider activation
- [#835](https://github.com/shirenchuang/agentbro/pull/835) fix: activate Codex providers through native configuration
- [#837](https://github.com/shirenchuang/agentbro/pull/837) fix: report provider health and reachability accurately
- [#819](https://github.com/shirenchuang/agentbro/pull/819) fix: apply OpenCode provider switches to the active settings
- [#833](https://github.com/shirenchuang/agentbro/pull/833) fix: show Gemini prompts without client metadata
- [#749](https://github.com/shirenchuang/agentbro/pull/749) fix: preserve Agent inventory during Hook updates
- [#715](https://github.com/shirenchuang/agentbro/pull/715) fix: uninstall only the reviewed Aider installation

**远程（SSH）hook 事件转发** (12)

- [#861](https://github.com/shirenchuang/agentbro/pull/861) fix: forward remote tool responses so failed remote tools report errors
- [#854](https://github.com/shirenchuang/agentbro/pull/854) fix: record bridge-reported PostToolUse failures as errors in ten adapters
- [#867](https://github.com/shirenchuang/agentbro/pull/867) fix: report Cline tool failures that the bridge flattens into tool_error
- [#865](https://github.com/shirenchuang/agentbro/pull/865) test: cover remote hook tool failures end to end in the hook server
- [#871](https://github.com/shirenchuang/agentbro/pull/871) fix: forward WorkBuddy category so permission prompts show the real tool name
- [#873](https://github.com/shirenchuang/agentbro/pull/873) fix: forward WorkBuddy confirmation fields so permission prompts keep the command and tool call id
- [#875](https://github.com/shirenchuang/agentbro/pull/875) fix: forward subagent context from the remote hook script
- [#877](https://github.com/shirenchuang/agentbro/pull/877) fix: pass the registered event name to remote hooks and align event normalization
- [#879](https://github.com/shirenchuang/agentbro/pull/879) fix: forward the denial reason and tool_call_id from remote hook events
- [#881](https://github.com/shirenchuang/agentbro/pull/881) fix: forward the tool call id from remote permission requests
- [#883](https://github.com/shirenchuang/agentbro/pull/883) fix: accept camelCase notificationType in the remote Notification hook
- [#885](https://github.com/shirenchuang/agentbro/pull/885) fix: gate remote gemini BeforeTool on the island permission decision

**各 Agent 适配器修正** (11)

- [#844](https://github.com/shirenchuang/agentbro/pull/844) fix: end Hermes sessions when the bridge reports SessionEnd
- [#850](https://github.com/shirenchuang/agentbro/pull/850) fix: complete failed Kimi and Antigravity tools instead of leaving them running
- [#869](https://github.com/shirenchuang/agentbro/pull/869) fix: forward OpenCode tool_state so failed tools are not recorded as successes
- [#887](https://github.com/shirenchuang/agentbro/pull/887) fix: parse the Hermes hook events its own plugin emits
- [#889](https://github.com/shirenchuang/agentbro/pull/889) fix: parse Cursor's own hook events in the cursor adapters
- [#892](https://github.com/shirenchuang/agentbro/pull/892) fix: keep Copilot's errorOccurred text instead of the generic fallback
- [#841](https://github.com/shirenchuang/agentbro/pull/841) fix: install custom Claude Code hooks into the selected Settings file
- [#803](https://github.com/shirenchuang/agentbro/pull/803) fix: detect DeepSeek Harness at its registered Windows location
- [#801](https://github.com/shirenchuang/agentbro/pull/801) fix: repair stale DeepSeek Harness Hook endpoints
- [#799](https://github.com/shirenchuang/agentbro/pull/799) fix: withdraw stale DeepSeek Harness approvals
- [#813](https://github.com/shirenchuang/agentbro/pull/813) fix: use the active OpenCode config root for Hooks

**Windows** (6)

- [#773](https://github.com/shirenchuang/agentbro/pull/773) fix: ignore POSIX-only Agent shims on Windows
- [#765](https://github.com/shirenchuang/agentbro/pull/765) fix: include newly saved Windows paths when opening desktop Agents
- [#775](https://github.com/shirenchuang/agentbro/pull/775) fix: keep active Windows first-run Settings above the Island
- [#777](https://github.com/shirenchuang/agentbro/pull/777) fix: respect Windows window order during Island hover
- [#818](https://github.com/shirenchuang/agentbro/pull/818) test: handle native Windows permission socket closure
- [#797](https://github.com/shirenchuang/agentbro/pull/797) test: require the installed QwenWork idle card state

**国际化** (3)

- [#840](https://github.com/shirenchuang/agentbro/pull/840) fix: add missing locale keys that fell back to Chinese text
- [#845](https://github.com/shirenchuang/agentbro/pull/845) fix: define every translation key the app uses in all five locales
- [#863](https://github.com/shirenchuang/agentbro/pull/863) fix: confirm a native settings close in the current language

**稳定性与内部一致性** (4)

- [#827](https://github.com/shirenchuang/agentbro/pull/827) fix: finish monitored requests when the client disconnects
- [#825](https://github.com/shirenchuang/agentbro/pull/825) fix: persist observed Claude Code usage history
- [#716](https://github.com/shirenchuang/agentbro/pull/716) chore: sync v3.8.0 back to dev
- [#897](https://github.com/shirenchuang/agentbro/pull/897) fix: align DiagnosticEvent and DisplayLevel serde casing with frontend types
