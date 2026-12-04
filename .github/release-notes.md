# AgentBro v{{VERSION}}

## English

AgentBro v{{VERSION}} is a prerelease of the 3.9 line. It carries the changes that landed after `v3.9.0-5`, all of them in the embedded remote (SSH) hook script: remote hooks now receive the registered event name, remote permission denials keep their reason, and remote permission prompts keep the tool call id so the island no longer leaves a stale permission card behind.

### Highlights

- **Remote (SSH) hooks now receive the registered event name.** Every remote event shared one command that carried no `--event`, while the local bridge always passes one; the embedded script also recognized 20 fewer event-name aliases than the bridge and had no `BeforeAgent` / `AfterAgent` branch. Gemini, Copilot and Kiro remote events therefore all fell through to `status: "unknown"` and forwarded no `tool`, `tool_input`, `tool_use_id`, `prompt` or `prompt_response`, so the island degraded the tool name to a generic `Tool` with an empty input. Each remote event now carries `--event <registered name>`, the normalization table matches the bridge, and the two agent-lifecycle branches were added. [#877](https://github.com/shirenchuang/agentbro/pull/877)
- **Remote (SSH) permission denials keep their reason.** The embedded remote hook script merged `PermissionDenied` into the `PostToolUse` / `PostToolUseFailure` branch and never forwarded `denial_reason`, and its `tool_use_id` fallback missed `tool_call_id`. The hook server resolves the error text as `tool_error ?? denial_reason ?? error`, so a remote denial was still marked as an error but with no message at all — locally you could see why a tool was declined, remotely you could not. The script now forwards `denial_reason` from `reason` / `message` and accepts `tool_call_id` as a fallback id. [#879](https://github.com/shirenchuang/agentbro/pull/879)
- **Remote (SSH) permission prompts keep the tool call id.** The generic `PermissionRequest` branch of the embedded remote hook script forwarded no id, while the local bridge forwards one from four keys. The hook server keys a pending permission on that id and clears it when the tool resolves; without it the server fell back to a heuristic match over recent `PreToolUse` entries — which fails as soon as several calls share a name and input — or to a synthetic `permission:<uuid>` id that never matches the real one, so the permission card could stay in the island after the tool had already resolved itself. The script now forwards the same four keys with the bridge's priority. [#881](https://github.com/shirenchuang/agentbro/pull/881)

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
- [Changes since v3.9.0-5](https://github.com/shirenchuang/agentbro/compare/v3.9.0-5...v{{VERSION}})
- [Full changes since v3.8.0](https://github.com/shirenchuang/agentbro/compare/v3.8.0...v{{VERSION}})

## 中文

AgentBro v{{VERSION}} 是 3.9 线的一个预发布，包含 `v3.9.0-5` 之后合入的改动，全部集中在内嵌的远程（SSH）hook 脚本：远程 hook 现在会拿到注册时的事件名，远程权限拒绝会保留拒绝原因，远程权限确认会保留 tool call id —— 岛内不会再残留过期的权限卡片。

### 重点更新

- **远程（SSH）hook 现在会拿到注册时的事件名。** 此前所有远程事件共用同一条命令且不带 `--event`，而本地 bridge 一定带；内嵌脚本的事件名归一化表还比 bridge 少 20 个别名，并且没有 `BeforeAgent` / `AfterAgent` 分支。于是 gemini、copilot、kiro 的远程事件全部落到 `status: "unknown"`，且不转发 `tool` / `tool_input` / `tool_use_id` / `prompt` / `prompt_response`，桌面端工具名退化成通用的 `Tool`、输入为空。现在每个远程事件都会带上 `--event <注册名>`，归一化表与 bridge 对齐，并补上两个 agent 生命周期分支。[#877](https://github.com/shirenchuang/agentbro/pull/877)
- **远程（SSH）权限拒绝保留拒绝原因。** 内嵌远程 hook 脚本把 `PermissionDenied` 与 `PostToolUse` / `PostToolUseFailure` 合并成一个分支，从不转发 `denial_reason`，`tool_use_id` 的兜底也漏了 `tool_call_id`。server 取错误文案的顺序是 `tool_error ?? denial_reason ?? error`，于是远程被拒的工具仍会被标成 `error`，但**没有任何文案** —— 本地能看到「为什么被拒」，远程看不到。现在脚本会从 `reason` / `message` 转发 `denial_reason`，并接受 `tool_call_id` 作为 id 兜底。[#879](https://github.com/shirenchuang/agentbro/pull/879)
- **远程（SSH）权限确认保留 tool call id。** 内嵌远程 hook 脚本的通用 `PermissionRequest` 分支不带任何 id，而本地 bridge 会从 4 个键里转发一个。server 用这个 id 给待处理权限定键，并在工具了结时按同一个 id 清理；拿不到 id 就只能回退到对近期 `PreToolUse` 的启发式匹配（一旦有多个同名同输入的调用就会失败），或退化成合成 id `permission:<uuid>` —— 它永远匹配不上真实 id，于是工具自行了结后岛内的权限卡片仍会残留。现在脚本转发与 bridge 相同的 4 个键，优先级也一致。[#881](https://github.com/shirenchuang/agentbro/pull/881)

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
- [自 v3.9.0-5 以来的改动](https://github.com/shirenchuang/agentbro/compare/v3.9.0-5...v{{VERSION}})
- [自 v3.8.0 以来的完整改动](https://github.com/shirenchuang/agentbro/compare/v3.8.0...v{{VERSION}})
