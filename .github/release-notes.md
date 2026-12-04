# AgentBro v{{VERSION}}

## English

AgentBro v{{VERSION}} is a prerelease of the 3.9 line. It carries the changes that landed after `v3.9.0-6`: remote (SSH) notifications now accept the camelCase payload spelling, remote Gemini tool calls now stop at the island's permission gate, and Hermes sessions finally show tool activity, user prompts and assistant replies.

### Highlights

- **Remote (SSH) notifications accept `notificationType`.** The embedded remote hook script only read the snake_case `notification_type`, while the local bridge, the Copilot adapter and the hook server all accept both spellings. A camelCase payload was therefore dropped entirely: `permission_prompt` was no longer suppressed, `idle_prompt` degraded from `waiting_for_input` to a plain notification, and the empty type string masked the adapter's real value. The script now reads `notification_type` first and falls back to `notificationType`, with the suppression and status rules unchanged. [#883](https://github.com/shirenchuang/agentbro/pull/883)
- **Remote (SSH) Gemini sessions now stop at the permission gate.** Gemini's `BeforeTool` *is* the permission gate — it registers no separate `PermissionRequest` event and is installed with a six-hour timeout because it blocks — but the embedded remote script's `PreToolUse` branch only set `running_tool`, never waited and never printed a decision. Remote Gemini tool calls therefore bypassed island approval entirely. The script now takes a Gemini-specific early path that reports `waiting_for_approval`, forwards the tool, input and call id, blocks until the island answers and prints Gemini's decision shape (`allow`, or `deny` with the reason). Every other agent's `PreToolUse` behaviour is unchanged. [#885](https://github.com/shirenchuang/agentbro/pull/885)
- **Hermes sessions show tool activity, prompts and replies.** The Hermes plugin AgentBro generates emits eight hook events, but the adapter only implemented three, so `UserPromptSubmit`, `PreToolUse`, `PostToolUse`, `PostToolUseFailure` and `Notification` all fell through to a placeholder `Event: <name>` description. Hermes sessions showed no tool name or input, never completed a tool, never marked a failure as an error, and the assistant reply never reached the hook server's `assistant_message` branch that fills the last response. All five events are now parsed; the existing branches are unchanged. [#887](https://github.com/shirenchuang/agentbro/pull/887)

### Install and update

- This is an **unsigned prerelease**. On macOS, Gatekeeper will refuse the first launch: open **System Settings → Privacy & Security** and choose **Open Anyway**, or run `xattr -dr com.apple.quarantine /Applications/AgentBro.app` after copying the app to `/Applications`.
- Windows installers are unsigned too, so SmartScreen may warn before installing.
- In-app update, the Homebrew cask and the download mirror are **not** updated for prereleases. Install this build manually; the next stable release will pick these fixes up through the normal update path.
- Existing remote (SSH) installations must run **Install** once more to pick up the updated hook script.

### Downloads

- macOS universal DMG `AgentBro_{{VERSION}}_universal.dmg`
- Windows x64 installers (`.exe` and `.msi`) plus `checksums-windows.txt`
- `checksums.txt` for the macOS artifacts

### Notes

- Not code-signed and not notarized; do not distribute this build as a stable release.
- [Changes since v3.9.0-6](https://github.com/shirenchuang/agentbro/compare/v3.9.0-6...v{{VERSION}})
- [Full changes since v3.8.0](https://github.com/shirenchuang/agentbro/compare/v3.8.0...v{{VERSION}})

## 中文

AgentBro v{{VERSION}} 是 3.9 线的一个预发布，包含 `v3.9.0-6` 之后合入的改动：远程（SSH）通知现在接受 camelCase 载荷写法，远程 Gemini 的工具调用会在岛内权限闸门停下，Hermes 会话终于能看到工具活动、用户输入与助手回复。

### 重点更新

- **远程（SSH）通知接受 `notificationType`。** 内嵌远程 hook 脚本此前只读 snake_case 的 `notification_type`，而本地 bridge、Copilot 适配器与 server 都同时接受两种写法。于是 camelCase 载荷被整个丢掉：`permission_prompt` 不再被抑制、`idle_prompt` 从 `waiting_for_input` 退化成普通通知，空类型字符串还会遮蔽适配器里的真实值。现在脚本优先读 `notification_type`、回退到 `notificationType`，抑制与状态规则不变。[#883](https://github.com/shirenchuang/agentbro/pull/883)
- **远程（SSH）Gemini 会话现在会停在权限闸门。** Gemini 的 `BeforeTool` **就是**权限闸门 —— 它不注册独立的 `PermissionRequest` 事件，并且以 6 小时超时安装（因为它要阻塞等待）—— 但内嵌远程脚本的 `PreToolUse` 分支只置 `running_tool`，既不等待也不输出任何决策，于是远程 Gemini 的工具调用完全绕过岛内审批。现在脚本为 Gemini 走独立早退路径：上报 `waiting_for_approval`、转发工具名/入参/调用 id、阻塞等待岛内响应，并按 Gemini 的格式输出决策（`allow`，或带原因的 `deny`）。其他 agent 的 `PreToolUse` 行为完全不变。[#885](https://github.com/shirenchuang/agentbro/pull/885)
- **Hermes 会话能看到工具活动、输入与回复。** AgentBro 生成的 Hermes 插件会发出 8 个 hook 事件，但适配器只实现了 3 个，于是 `UserPromptSubmit`、`PreToolUse`、`PostToolUse`、`PostToolUseFailure`、`Notification` 全部退化成 `Event: <名字>` 占位描述 —— Hermes 会话看不到工具名与入参、工具永远不会结束、失败不会标成 error，助手回复也进不了 server 填写「最近回复」的 `assistant_message` 分支。现在这 5 个事件都会被正确解析，既有分支保持不变。[#887](https://github.com/shirenchuang/agentbro/pull/887)

### 安装与更新

- 这是**未签名预发布**。macOS 首次启动会被 Gatekeeper 拦截：请打开 **系统设置 → 隐私与安全性**，选择 **仍要打开**；或把应用复制到 `/Applications` 后执行 `xattr -dr com.apple.quarantine /Applications/AgentBro.app`。
- Windows 安装包同样未签名，安装前可能出现 SmartScreen 提示。
- 预发布**不会**更新应用内更新、Homebrew cask 与下载镜像。请手动安装本版本；下一个稳定版会通过正常更新通道包含这些修复。
- 已有的远程（SSH）安装需要**重新执行一次安装**才会用上更新后的 hook 脚本。

### 下载

- macOS 通用安装包 `AgentBro_{{VERSION}}_universal.dmg`
- Windows x64 安装包（`.exe` 与 `.msi`）及 `checksums-windows.txt`
- macOS 产物的 `checksums.txt`

### 说明

- 未代码签名、未公证，请勿把此版本当作稳定版分发。
- [自 v3.9.0-6 以来的改动](https://github.com/shirenchuang/agentbro/compare/v3.9.0-6...v{{VERSION}})
- [自 v3.8.0 以来的完整改动](https://github.com/shirenchuang/agentbro/compare/v3.8.0...v{{VERSION}})
