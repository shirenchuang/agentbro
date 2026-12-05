# AgentBro v{{VERSION}}

## English

AgentBro v{{VERSION}} is a prerelease of the 3.9 line. It carries the changes that landed after `v3.9.0-7`: Cursor's own hook events finally reach the island, Copilot's `errorOccurred` text is no longer replaced by a fixed sentence, and Skill source updates are no longer offered on runtimes that cannot perform them.

### Highlights

- **Cursor's own hook events now reach the island.** AgentBro implements Cursor's six hook events (`beforeShellExecution` / `afterShellExecution` / `beforeMCPExecution` / `afterMCPExecution` / `afterAgentResponse` / `afterAgentThought`) in the bridge and in the `claude_code` adapter, but the Cursor integration AgentBro installs routes through the `cursor` / `cursor-cli` adapters — neither of which could parse them, while `claude_code`'s implementation was blocked by its own `agent != "claude-code"` guard. Cursor sessions therefore degraded to placeholder descriptions such as `Event: beforeShellExecution`, so shell execution, MCP calls, assistant replies and thoughts never showed up. A shared `parse_cursor_execution_event` in `agents/mod.rs` now backs all three adapters, with the key precedence taken verbatim from `claude_code`'s original branches. The bridge, the hook server, the install templates and the registered events are unchanged. [#889](https://github.com/shirenchuang/agentbro/pull/889)
- **Copilot's `errorOccurred` text is no longer dropped.** AgentBro's own Copilot hook is normalised by the bridge and by the remote script into `PostToolUseFailure`, which forwards only `tool_error`, while the adapter looked at other keys and fell back to the fixed sentence `Copilot reported an error`. A new `error_text(raw, keys)` helper reads `error` → `message` → `tool_error` (accepting a plain string or an object carrying `message`, and skipping blank values), and both the no-tool-name `PostToolUseFailure` branch and the `errorOccurred` branch now use it. [#892](https://github.com/shirenchuang/agentbro/pull/892)
- **Skill source updates are no longer offered on SSH runtimes.** On a remote (SSH) runtime the Skill **Source** tab still rendered **Check for updates** / **Private repository**, but the remote Skill Manager script implements neither `check_skill_source_update` nor `apply_skill_source_update` — so the request always failed and the UI displayed the remote script's raw Python traceback. The API now rejects early for non-local runtimes with a clear message instead of forwarding the call, and the UI no longer renders the update controls for a remote environment. The source details themselves (type, installed commit, source URI, hash) stay visible. [#895](https://github.com/shirenchuang/agentbro/pull/895)

### Install and update

- This is an **unsigned prerelease**. On macOS, Gatekeeper will refuse the first launch: open **System Settings → Privacy & Security** and choose **Open Anyway**, or run `xattr -dr com.apple.quarantine /Applications/AgentBro.app` after copying the app to `/Applications`.
- Windows installers are unsigned too, so SmartScreen may warn before installing.
- In-app update, the Homebrew cask and the download mirror are **not** updated for prereleases. Install this build manually; the next stable release will pick these fixes up through the normal update path.
- This build does **not** change the embedded remote (SSH) hook script, so existing remote installations do **not** need to run **Install** again.

### Downloads

- macOS universal DMG `AgentBro_{{VERSION}}_universal.dmg`
- Windows x64 installers (`.exe` and `.msi`) plus `checksums-windows.txt`
- `checksums.txt` for the macOS artifacts

### Notes

- Not code-signed and not notarized; do not distribute this build as a stable release.
- [Changes since v3.9.0-7](https://github.com/shirenchuang/agentbro/compare/v3.9.0-7...v{{VERSION}})
- [Full changes since v3.8.0](https://github.com/shirenchuang/agentbro/compare/v3.8.0...v{{VERSION}})

## 中文

AgentBro v{{VERSION}} 是 3.9 线的一个预发布，包含 `v3.9.0-7` 之后合入的改动：Cursor 自己的 hook 事件终于能进岛内，Copilot 的 `errorOccurred` 错误文本不再被固定文案替换，Skill 来源更新不再出现在无法执行它的运行环境上。

### 重点更新

- **Cursor 自己的 hook 事件现在能进岛内。** AgentBro 在 bridge 与 `claude_code` 适配器里都实现了 Cursor 的 6 个 hook 事件（`beforeShellExecution` / `afterShellExecution` / `beforeMCPExecution` / `afterMCPExecution` / `afterAgentResponse` / `afterAgentThought`），但 AgentBro 自己安装的 Cursor 集成走的是 `cursor` / `cursor-cli` 适配器 —— 这两个适配器都无法解析它们，而 `claude_code` 的实现被它自己的 `agent != "claude-code"` 守卫挡住。于是 Cursor 会话全部退化成 `Event: beforeShellExecution` 之类的占位描述，shell 执行、MCP 调用、助手回复与思考都看不到。现在 `agents/mod.rs` 里的共享函数 `parse_cursor_execution_event` 同时支撑三个适配器，键优先级完全沿用 `claude_code` 原来的分支；bridge、hook server、安装模板与注册事件均未改动。[#889](https://github.com/shirenchuang/agentbro/pull/889)
- **Copilot 的 `errorOccurred` 错误文本不再被丢弃。** AgentBro 自己注册的 Copilot hook 会被 bridge 与远程脚本归一成 `PostToolUseFailure`，而该事件只转发 `tool_error`；适配器读的是另外几个键，于是回退成固定文案 `Copilot reported an error`。新增的 `error_text(raw, keys)` 按 `error` → `message` → `tool_error` 读取（接受纯字符串或带 `message` 的对象，并跳过空白值），`PostToolUseFailure` 的无工具名分支与 `errorOccurred` 分支现在都用它。[#892](https://github.com/shirenchuang/agentbro/pull/892)
- **远程（SSH）运行环境不再提供 Skill 来源更新。** 在远程 SSH 环境下，Skill「来源」页签仍会渲染「检查更新 / 私有仓库」，但远程 Skill Manager 脚本既没有实现 `check_skill_source_update` 也没有实现 `apply_skill_source_update` —— 请求必然失败，界面还会把远程脚本的原始 Python traceback 直接显示出来。现在 API 对非本地运行环境提前 reject 一条明确文案，不再把请求发往远程；UI 也不再为远程环境渲染更新控件。来源信息本身（类型、已安装 commit、来源 URI、Hash）保持可见。[#895](https://github.com/shirenchuang/agentbro/pull/895)

### 安装与更新

- 这是**未签名预发布**。macOS 首次启动会被 Gatekeeper 拦截：请打开 **系统设置 → 隐私与安全性**，选择 **仍要打开**；或把应用复制到 `/Applications` 后执行 `xattr -dr com.apple.quarantine /Applications/AgentBro.app`。
- Windows 安装包同样未签名，安装前可能出现 SmartScreen 提示。
- 预发布**不会**更新应用内更新、Homebrew cask 与下载镜像。请手动安装本版本；下一个稳定版会通过正常更新通道包含这些修复。
- 本版本**没有**改动内嵌的远程（SSH）hook 脚本，因此已有的远程安装**无需**重新执行一次安装。

### 下载

- macOS 通用安装包 `AgentBro_{{VERSION}}_universal.dmg`
- Windows x64 安装包（`.exe` 与 `.msi`）及 `checksums-windows.txt`
- macOS 产物的 `checksums.txt`

### 说明

- 未代码签名、未公证，请勿把此版本当作稳定版分发。
- [自 v3.9.0-7 以来的改动](https://github.com/shirenchuang/agentbro/compare/v3.9.0-7...v{{VERSION}})
- [自 v3.8.0 以来的完整改动](https://github.com/shirenchuang/agentbro/compare/v3.8.0...v{{VERSION}})
