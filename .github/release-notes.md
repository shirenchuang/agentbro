# AgentBro v{{VERSION}}

## English

AgentBro v{{VERSION}} is a prerelease of the 3.9 line. It carries the changes that landed after `v3.9.0-4`: WorkBuddy permission prompts now show the real tool name and keep the command and the tool call id, and remote (SSH) sessions now report subagent context.

### Highlights

- **WorkBuddy permission prompts show the real tool name.** WorkBuddy sends a `category` with every confirmation request, but the bridge never forwarded it and forced the event name from `--event`, so the permission card always fell back to a generic `Tool`. The bridge now forwards `category` for `workbuddy` / `workbuddy-ai` sources, so the card names the actual tool. [#871](https://github.com/shirenchuang/agentbro/pull/871)
- **WorkBuddy permission prompts keep the command and the tool call id.** The bridge dropped `commandPreview`, `messageParams`, `messageKey` and `eventType`, ignored `toolCallId`, and always wrote an empty `tool_input` that shadowed the server-side synthesis — so the card showed no command or path, and a pending permission was keyed as `permission:<uuid>` instead of the real tool call id. The bridge now forwards those four fields, maps `toolCallId` to `tool_use_id`, and stops writing the empty `tool_input` for WorkBuddy permission requests. [#873](https://github.com/shirenchuang/agentbro/pull/873)
- **Remote (SSH) sessions report subagent context.** The embedded remote hook script had no `SubagentStart` / `SubagentStop` branch, so remote subagent events fell through to `status: "unknown"` and carried no context at all, while the local bridge forwards six to seven fields. The script now forwards the same fields as the local bridge and normalizes the four subagent event names. [#875](https://github.com/shirenchuang/agentbro/pull/875)

### Install and update

- This is an **unsigned prerelease**. On macOS, Gatekeeper will refuse the first launch: open **System Settings → Privacy & Security** and choose **Open Anyway**, or run `xattr -dr com.apple.quarantine /Applications/AgentBro.app` after copying the app to `/Applications`.
- Windows installers are unsigned too, so SmartScreen may warn before installing.
- In-app update, the Homebrew cask and the download mirror are **not** updated for prereleases. Install this build manually; the next stable release will pick these fixes up through the normal update path.

### Downloads

- macOS universal DMG `AgentBro_{{VERSION}}_universal.dmg`
- Windows x64 installers (`.exe` and `.msi`) plus `checksums-windows.txt`
- `checksums.txt` for the macOS artifacts

### Notes

- Not code-signed and not notarized; do not distribute this build as a stable release.
- [Changes since v3.9.0-4](https://github.com/shirenchuang/agentbro/compare/v3.9.0-4...v{{VERSION}})
- [Full changes since v3.8.0](https://github.com/shirenchuang/agentbro/compare/v3.8.0...v{{VERSION}})

## 中文

AgentBro v{{VERSION}} 是 3.9 线的一个预发布，包含 `v3.9.0-4` 之后合入的改动：WorkBuddy 权限确认卡片现在会显示真实的工具名，并保留命令与 tool call id；远程（SSH）会话现在会正确上报 subagent 上下文。

### 重点更新

- **WorkBuddy 权限确认卡片显示真实工具名。** WorkBuddy 每次确认请求都会带上 `category`，但 bridge 从不转发它，还用 `--event` 强制覆盖事件名，于是卡片只能退回通用的 `Tool`。现在 bridge 会为 `workbuddy` / `workbuddy-ai` 源转发 `category`，卡片会显示实际工具。[#871](https://github.com/shirenchuang/agentbro/pull/871)
- **WorkBuddy 权限确认卡片保留命令与 tool call id。** bridge 丢弃了 `commandPreview`、`messageParams`、`messageKey`、`eventType`，忽略 `toolCallId`，并且总是写入一个空的 `tool_input` 遮蔽 server 侧的合成逻辑 —— 于是卡片没有命令/路径，待处理权限也被键成 `permission:<uuid>` 而不是真实的 tool call id。现在 bridge 会转发这四个字段，把 `toolCallId` 映射为 `tool_use_id`，并且不再为 WorkBuddy 权限请求写空 `tool_input`。[#873](https://github.com/shirenchuang/agentbro/pull/873)
- **远程（SSH）会话上报 subagent 上下文。** 内嵌的远程 hook 脚本没有 `SubagentStart` / `SubagentStop` 分支，远程 subagent 事件只能落到 `status: "unknown"`、不带任何上下文字段，而本地 bridge 会转发 6–7 个字段。现在脚本转发与本地 bridge 相同的字段，并补齐 4 个 subagent 事件名的归一化。[#875](https://github.com/shirenchuang/agentbro/pull/875)

### 安装与更新

- 这是**未签名预发布**。macOS 首次启动会被 Gatekeeper 拦截：请打开 **系统设置 → 隐私与安全性**，选择 **仍要打开**；或把应用复制到 `/Applications` 后执行 `xattr -dr com.apple.quarantine /Applications/AgentBro.app`。
- Windows 安装包同样未签名，安装前可能出现 SmartScreen 提示。
- 预发布**不会**更新应用内更新、Homebrew cask 与下载镜像。请手动安装本版本；下一个稳定版会通过正常更新通道包含这些修复。

### 下载

- macOS 通用安装包 `AgentBro_{{VERSION}}_universal.dmg`
- Windows x64 安装包（`.exe` 与 `.msi`）及 `checksums-windows.txt`
- macOS 产物的 `checksums.txt`

### 说明

- 未代码签名、未公证，请勿把此版本当作稳定版分发。
- [自 v3.9.0-4 以来的改动](https://github.com/shirenchuang/agentbro/compare/v3.9.0-4...v{{VERSION}})
- [自 v3.8.0 以来的完整改动](https://github.com/shirenchuang/agentbro/compare/v3.8.0...v{{VERSION}})
