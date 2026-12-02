# AgentBro v{{VERSION}}

## English

AgentBro v{{VERSION}} is the first beta of the 3.9 line: six bug fixes that all came out of reviewing how agent events reach the Island. Nothing in the feature set changes; this build exists to validate the fixes on real sessions.

### Highlights

- **No more Chinese text in non-Chinese UIs.** Locale keys that the app references but that were missing from `en`, `ja`, `ko` or `tr` now exist in all five locales, and a new test fails the build if a key used in the source is missing from any locale. [#840](https://github.com/shirenchuang/agentbro/pull/840) · [#845](https://github.com/shirenchuang/agentbro/pull/845)
- **Custom Claude Code instances get their hooks in the right Settings file.** A custom instance that points at its own Settings file had its hooks installed into the default `settings.json`, so the instance never reported events. Hooks are now installed into (and removed from) the selected file, and a conflicting file is reported instead of being overwritten. [#841](https://github.com/shirenchuang/agentbro/pull/841)
- **Hermes sessions actually end.** The adapter only matched `session_end`, while the plugin and the bridge report `SessionEnd`, so a finished session stayed open in the Island. [#844](https://github.com/shirenchuang/agentbro/pull/844)
- **Failed tools no longer look successful or stuck.** Kimi and Antigravity reported failures with a status outside the tool-lifecycle contract, so a failed tool kept spinning forever and its error text was dropped; both now complete as errors with the reason preserved. [#850](https://github.com/shirenchuang/agentbro/pull/850)
- **The collapsed Island respects "show tool status".** With the setting off, the collapsed bar still rotated through tool names and paths; it now stays on the project slide. [#851](https://github.com/shirenchuang/agentbro/pull/851)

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
- [Full changes since v3.8.0](https://github.com/shirenchuang/agentbro/compare/v3.8.0...v{{VERSION}})

## 中文

AgentBro v{{VERSION}} 是 3.9 线的第一个 beta，包含 6 个 bug 修复，全部来自对"agent 事件如何进入灵动岛"这条链路的复查。功能集没有变化，这个版本用于在真实会话里验证这些修复。

### 重点更新

- **非中文界面不再出现中文文案。** 代码引用了但 `en` / `ja` / `ko` / `tr` 缺失的语言键已补齐到五份语言文件，并新增回归测试：源码里引用到的键只要在任一语言文件缺失，构建就会失败。[#840](https://github.com/shirenchuang/agentbro/pull/840) · [#845](https://github.com/shirenchuang/agentbro/pull/845)
- **自定义 Claude Code 实例的 Hook 装到正确的 Settings 文件。** 指向自定义 Settings 文件的实例，Hook 之前被装进默认的 `settings.json`，导致该实例完全不上报事件。现在会安装到（并从）所选文件移除，遇到冲突文件会提示而不是覆盖。[#841](https://github.com/shirenchuang/agentbro/pull/841)
- **Hermes 会话能正常结束。** 适配器只匹配 `session_end`，而插件与 bridge 上报的是 `SessionEnd`，于是已结束的会话在灵动岛里一直挂着。[#844](https://github.com/shirenchuang/agentbro/pull/844)
- **失败的工具不再显示成成功或卡住。** Kimi 与 Antigravity 之前用契约外的状态值上报失败，失败工具会一直转圈、失败原因被丢弃；现在两者都以 error 完成并保留原因。[#850](https://github.com/shirenchuang/agentbro/pull/850)
- **折叠态灵动岛遵守"显示工具状态"设置。** 关闭该设置后，折叠态仍会轮播工具名与路径；现在会停在项目页。[#851](https://github.com/shirenchuang/agentbro/pull/851)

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
- [自 v3.8.0 以来的完整改动](https://github.com/shirenchuang/agentbro/compare/v3.8.0...v{{VERSION}})
