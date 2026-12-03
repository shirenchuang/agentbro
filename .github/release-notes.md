# AgentBro v{{VERSION}}

## English

AgentBro v{{VERSION}} is a prerelease of the 3.9 line. It carries the changes that landed after `v3.9.0-3`: failed tools are now reported correctly for Cline and OpenCode, plus regression tests for the remote tool-failure chain.

### Highlights

- **Cline tool failures are reported as failures.** Cline hooks run through the AgentBro bridge, which flattens the event and never forwards Cline's nested `postToolUse` payload — but the adapter derived the tool status only from that payload, so every failed Cline tool was recorded as successful and the failure reason was dropped. The adapter now also honors the `tool_error` the bridge emits. [#867](https://github.com/shirenchuang/agentbro/pull/867)
- **OpenCode tool failures are reported as failures.** The OpenCode plugin sends `tool_state: "error"` for a failed tool, but the bridge dropped that field, so the adapter saw no failure signal and recorded "success" — and a `PostToolUse` from the part-update path could overwrite an already recorded failure. The bridge now forwards `tool_state` and derives a failure message for it. [#869](https://github.com/shirenchuang/agentbro/pull/869)
- **Regression tests for remote tool failures.** The remote (SSH) hook path is now covered end to end: a remote `PostToolUse` that carries `tool_error` must complete the tracked tool as failed, and the same event without it must stay successful. [#865](https://github.com/shirenchuang/agentbro/pull/865)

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
- [Changes since v3.9.0-3](https://github.com/shirenchuang/agentbro/compare/v3.9.0-3...v{{VERSION}})
- [Full changes since v3.8.0](https://github.com/shirenchuang/agentbro/compare/v3.8.0...v{{VERSION}})

## 中文

AgentBro v{{VERSION}} 是 3.9 线的一个预发布，包含 `v3.9.0-3` 之后合入的改动：Cline 与 OpenCode 的失败工具现在会正确上报为失败，并为远程工具失败链路补上回归测试。

### 重点更新

- **Cline 的失败工具现在会上报为失败。** Cline 的 hook 走 AgentBro bridge，bridge 会把事件拍平、从不转发 Cline 嵌套的 `postToolUse` payload；而适配器只从该 payload 取工具状态，于是 Cline 的失败工具一律被记成成功，失败原因也被丢弃。现在适配器同时识别 bridge 发出的 `tool_error`。[#867](https://github.com/shirenchuang/agentbro/pull/867)
- **OpenCode 的失败工具现在会上报为失败。** OpenCode 插件在工具失败时发送 `tool_state: "error"`，但 bridge 把这个字段丢掉了，适配器看不到失败信号、只能记成"成功"，part-update 路径发出的 `PostToolUse` 还可能把已记录的失败覆盖掉。现在 bridge 会转发 `tool_state` 并据此派生失败信息。[#869](https://github.com/shirenchuang/agentbro/pull/869)
- **远程工具失败链路的回归测试。** 远程（SSH）hook 路径现在有端到端覆盖：带 `tool_error` 的远程 `PostToolUse` 必须把工具记为失败，不带则保持成功。[#865](https://github.com/shirenchuang/agentbro/pull/865)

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
- [自 v3.9.0-3 以来的改动](https://github.com/shirenchuang/agentbro/compare/v3.9.0-3...v{{VERSION}})
- [自 v3.8.0 以来的完整改动](https://github.com/shirenchuang/agentbro/compare/v3.8.0...v{{VERSION}})
