# AgentBro v{{VERSION}}

## English

AgentBro v{{VERSION}} brings parallel Agent work into one task board. Check which sessions need you, read the conversation, and handle requests without leaving the board.

### Highlights

- **Multi-Agent task board.** In **Settings → Task board**, track running, completed, idle, and waiting sessions. Filter by project or Agent and inspect tasks, subagents, and tools. [#920](https://github.com/shirenchuang/agentbro/pull/920)
- **Review requests and keep your place.** Approve a tool once or deny it, review a plan, or answer one or more questions directly from a card. Use **Review queue** to handle the filtered requests one at a time. Unsent answers and plan feedback stay available while the settings window is open. [#922](https://github.com/shirenchuang/agentbro/pull/922) · [#924](https://github.com/shirenchuang/agentbro/pull/924)
- **Find and copy from the full conversation.** In the Island or a task's conversation panel, use `⌘F` or `Ctrl+F` to find messages, code, and tool output beyond the recent history. Copy matching passages, replies, and code. The Island also restores native tool results that were previously missing. [#916](https://github.com/shirenchuang/agentbro/pull/916) · [#918](https://github.com/shirenchuang/agentbro/pull/918) · [#926](https://github.com/shirenchuang/agentbro/pull/926)
- **Find the right Island session.** Search by project, Agent, or session name and use the pending filter to see where a decision is needed. [#908](https://github.com/shirenchuang/agentbro/pull/908)
- **Comment on plan lines.** Attach feedback to specific lines and send the review in one message. The draft is shared across the Island's review views. [#912](https://github.com/shirenchuang/agentbro/pull/912)

### Fixes and onboarding

- Cursor IDE installs its native observation hooks and reports conversation and tool activity. If you see **Reinstall** under **Island → Integrations**, reinstall the hooks and start a new Cursor conversation. [#914](https://github.com/shirenchuang/agentbro/pull/914)
- Project Skill installs stay scoped to the selected Agent, and local imports from GitHub install the exact commit shown during review. [#906](https://github.com/shirenchuang/agentbro/pull/906) · [#904](https://github.com/shirenchuang/agentbro/pull/904)
- The Island reports failed window switches and other failed actions. Settings show sound preview failures, and app updates recover from failed install or restart actions. [#903](https://github.com/shirenchuang/agentbro/pull/903)
- The README adds a two-Agent approval demo and directions for connecting your first session. [#910](https://github.com/shirenchuang/agentbro/pull/910)

### Install and update

- The universal macOS app is signed and notarized. Existing installations can use the in-app updater. The macOS download is also available through the AgentBro Homebrew cask.
- The Windows x64 installers are unsigned. Windows SmartScreen may display a prompt during installation.

### Downloads

- macOS universal DMG `AgentBro_{{VERSION}}_universal.dmg` and its `AgentBro_latest_universal.dmg` alias
- Windows x64 `AgentBro_{{VERSION}}_x64-setup.exe` and `AgentBro_{{VERSION}}_x64_en-US.msi`, with latest aliases
- macOS updater archive `AgentBro.app.tar.gz`, its signature, and `latest.json`
- `checksums.txt` and `checksums-windows.txt`

### Notes

- [Full changes since v3.9.0](https://github.com/shirenchuang/agentbro/compare/v3.9.0...v{{VERSION}})

## 中文

AgentBro v{{VERSION}} 把并行运行的 Agent 放进同一个任务看板。你可以一眼看出哪些会话在等你，查阅对话，再直接处理请求。

### 亮点

- **多 Agent 任务看板**。打开「设置 → 任务看板」，查看正在运行、已完成、空闲和待处理的会话。可以按项目或 Agent 筛选，并查看任务、子代理和工具。 [#920](https://github.com/shirenchuang/agentbro/pull/920)
- **在看板里处理请求，保留草稿**。在卡片里允许一次或拒绝工具请求，审阅计划，或回答一道或多道问题。点「逐项处理」可以按筛选结果依次处理，未发送的回答和计划反馈在设置窗口保持打开时可继续编辑。 [#922](https://github.com/shirenchuang/agentbro/pull/922) · [#924](https://github.com/shirenchuang/agentbro/pull/924)
- **全文查找和复制**。在灵动岛或任务的对话面板里按 `⌘F` 或 `Ctrl+F`，查找最近记录以外的消息、代码和工具输出。可以复制命中段落、回复和代码。灵动岛也恢复了此前缺失的原生工具结果。 [#916](https://github.com/shirenchuang/agentbro/pull/916) · [#918](https://github.com/shirenchuang/agentbro/pull/918) · [#926](https://github.com/shirenchuang/agentbro/pull/926)
- **快速定位灵动岛会话**。按项目、Agent 或会话名称搜索，也可以只看需要处理的会话。 [#908](https://github.com/shirenchuang/agentbro/pull/908)
- **给计划逐行批注**。可以在具体行上写反馈，再合并为一条消息发送。草稿在灵动岛的计划审阅界面之间共享。 [#912](https://github.com/shirenchuang/agentbro/pull/912)

### 修复与上手

- Cursor IDE 可以注册原生观察 Hook，并上报对话和工具活动。如果「灵动岛 → 集成」显示「重新安装」，点选后在 Cursor 新开一次对话。 [#914](https://github.com/shirenchuang/agentbro/pull/914)
- 项目 Skill 安装会保留你选定的 Agent。从 GitHub 导入本地 Skill 时，会安装预览时核对过的提交。 [#906](https://github.com/shirenchuang/agentbro/pull/906) · [#904](https://github.com/shirenchuang/agentbro/pull/904)
- 灵动岛会显示切换窗口等操作的失败提示。设置会报告声音预览失败，应用更新遇到安装或重启失败时可以恢复。 [#903](https://github.com/shirenchuang/agentbro/pull/903)
- README 新增双 Agent 审批演示和连接第一个会话的步骤。 [#910](https://github.com/shirenchuang/agentbro/pull/910)

### 安装与更新

- macOS 通用版已签名并公证。已有安装可以通过应用内更新升级，也可以用 AgentBro 的 Homebrew cask 获取 macOS 版本。
- Windows x64 安装包未签名，安装时 Windows SmartScreen 可能会提示。

### 下载

- macOS 通用安装包 `AgentBro_{{VERSION}}_universal.dmg`，以及 `AgentBro_latest_universal.dmg` 别名
- Windows x64 安装包 `AgentBro_{{VERSION}}_x64-setup.exe` 和 `AgentBro_{{VERSION}}_x64_en-US.msi`，以及对应的最新版别名
- macOS 更新归档 `AgentBro.app.tar.gz`、签名文件和 `latest.json`
- `checksums.txt` 和 `checksums-windows.txt`

### 说明

- [自 v3.9.0 以来的完整改动](https://github.com/shirenchuang/agentbro/compare/v3.9.0...v{{VERSION}})
