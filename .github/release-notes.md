# AgentBro v{{VERSION}}

## English

AgentBro v{{VERSION}} walks you through connecting your first agent and shows you when its events reach the island.

### Highlights

- **Verify your first connection.** Choose **Connect an agent** on the welcome screen, install or repair the hooks for your tool, then send the sample prompt in a new session. Select **Check for an event** to confirm receipt. You can reopen the guide from **Island → Integration → Setup guide** at any time. [#938](https://github.com/shirenchuang/agentbro/pull/938)
- **See which agents have sent events.** Under **Island → Integration → Hook Doctor**, run diagnostics to see when each configured agent last sent a local event since AgentBro started. If no event has arrived, follow the suggested checks. [#934](https://github.com/shirenchuang/agentbro/pull/934)

### Fixes

- **Keep your Codex remote connection available.** On supported Codex CLI versions, background processes launched by AgentBro no longer compete with the desktop app for remote control. Your Codex preferences and pairings stay intact. Restart AgentBro after updating. The fallback for checking usage limits also works with newer CLI approval options. [#937](https://github.com/shirenchuang/agentbro/pull/937)

### Install and update

- The universal macOS app is signed and notarized. Existing installations can use the in-app updater. The macOS download is also available through the AgentBro Homebrew cask.
- The Windows x64 installers are unsigned. Windows SmartScreen may display a prompt during installation.

### Downloads

- macOS universal DMG `AgentBro_{{VERSION}}_universal.dmg` and its `AgentBro_latest_universal.dmg` alias
- Windows x64 `AgentBro_{{VERSION}}_x64-setup.exe` and `AgentBro_{{VERSION}}_x64_en-US.msi`, with latest aliases
- macOS updater archive `AgentBro.app.tar.gz`, its signature, and `latest.json`
- `checksums.txt` and `checksums-windows.txt`

### Notes

- [Full changes since v3.10.0](https://github.com/shirenchuang/agentbro/compare/v3.10.0...v{{VERSION}})

## 中文

AgentBro v{{VERSION}} 会一步步引导你接入第一个 Agent，并显示灵动岛何时收到了它发来的事件。

### 亮点

- **接入后就能验证。** 在欢迎页点 **接入 Agent**，按提示为所选工具安装或修复 Hook，再把示例消息发到新会话里。点 **验证接收** 即可确认事件是否到达。以后也可以随时从 **灵动岛 → 集成 → 接入向导** 重新打开。 [#938](https://github.com/shirenchuang/agentbro/pull/938)
- **按 Agent 查看事件接收时间。** 在 **灵动岛 → 集成 → Hook 诊断** 中运行诊断，就能看到自 AgentBro 启动以来，各个已配置的 Agent 最近一次发来本地事件的时间。如果还没收到事件，可以按提示排查。 [#934](https://github.com/shirenchuang/agentbro/pull/934)

### 修复

- **减少 Codex 远程连接冲突。** 在支持的 Codex CLI 版本上，AgentBro 启动的后台进程不再与桌面端争用远程控制连接，原有的 Codex 偏好设置和设备配对都会保留。更新后请重启 AgentBro。查询用量限额的备用方式也已适配新版 CLI 的审批选项。 [#937](https://github.com/shirenchuang/agentbro/pull/937)

### 安装与更新

- macOS 通用版已签名并公证。已有安装可以通过应用内更新升级，也可以用 AgentBro 的 Homebrew cask 获取 macOS 版本。
- Windows x64 安装包未签名，安装时 Windows SmartScreen 可能会提示。

### 下载

- macOS 通用安装包 `AgentBro_{{VERSION}}_universal.dmg`，以及 `AgentBro_latest_universal.dmg` 别名
- Windows x64 安装包 `AgentBro_{{VERSION}}_x64-setup.exe` 和 `AgentBro_{{VERSION}}_x64_en-US.msi`，以及对应的最新版别名
- macOS 更新归档 `AgentBro.app.tar.gz`、签名文件和 `latest.json`
- `checksums.txt` 和 `checksums-windows.txt`

### 说明

- [自 v3.10.0 以来的完整改动](https://github.com/shirenchuang/agentbro/compare/v3.10.0...v{{VERSION}})
