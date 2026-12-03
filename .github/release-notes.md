# AgentBro v{{VERSION}}

## English

AgentBro v{{VERSION}} is the second beta of the 3.9 line. It carries the seven fixes that landed after `v3.9.0-beta.1`: session mute timing, tool-failure reporting for local and remote sessions, statusline updates without rate-limit data, two Skill library bugs, and a Settings close dialog that ignored a language switch.

### Highlights

- **A re-applied session mute now lasts its own 30 minutes.** Muting, unmuting and muting again let the first timer clear the new mute — in the worst case the session was muted for a single minute. The timer handle is now tracked and the callback verifies the expiry it was created for. [#847](https://github.com/shirenchuang/agentbro/pull/847)
- **Failed tools are reported as failures for every agent that goes through the bridge.** Ten adapters mapped `PostToolUse` to "success" even when the bridge marked the tool result as failed, so a failed tool looked identical to a successful one and the failure text was dropped. [#854](https://github.com/shirenchuang/agentbro/pull/854)
- **Remote (SSH) sessions report failed tools too.** The hook script installed on a remote host never forwarded `tool_response`, so every remote tool ended as "success" and the failure reason was lost. The remote hook now forwards the tool response and derives the same failure message the local bridge does. [#861](https://github.com/shirenchuang/agentbro/pull/861)
- **Statusline updates without rate-limit data are no longer discarded.** A Claude Code statusline that only carries context-window data made the adapter reject the whole event, so context usage, status line text and cache metadata never reached the Island. Known rate limits are never overwritten with zeros. [#859](https://github.com/shirenchuang/agentbro/pull/859)
- **Refreshing the Skill library no longer blanks the list.** With a skill pack filter active, a refresh wiped the membership map and showed "中心库为空"; a single failing pack detail blanked every pack. Memberships now stay on screen while they reload, and a failing pack keeps its previous members. [#856](https://github.com/shirenchuang/agentbro/pull/856)
- **Switching files in a local Agent Skill detail shows the right file.** Two quick clicks raced: the slower read won, so the viewer showed the previous file's content under the newly selected file name. Stale reads are now ignored, including across a skill switch. [#858](https://github.com/shirenchuang/agentbro/pull/858)
- **The Settings close confirmation follows a language switch.** Closing the Settings window with the macOS traffic-light button while an update was downloading showed the confirmation in the language the window was opened with. The close listener now reads the current translations. [#863](https://github.com/shirenchuang/agentbro/pull/863)

### Install and update

- This is an **unsigned prerelease**. On macOS, Gatekeeper will refuse the first launch: open **System Settings → Privacy & Security** and choose **Open Anyway**, or run `xattr -dr com.apple.quarantine /Applications/AgentBro.app` after copying the app to `/Applications`.
- **This prerelease ships macOS artifacts only — there are no Windows installers.** The Windows build fails while bundling the MSI installer: Tauri's MSI target rejects a non-numeric prerelease identifier, and this release line uses `3.9.0-beta.N`. The NSIS `.exe` step itself succeeds, but the job fails before anything is uploaded.
- In-app update, the Homebrew cask and the download mirror are **not** updated for prereleases. Install this build manually; the next stable release will pick these fixes up through the normal update path.

### Downloads

- macOS universal DMG `AgentBro_{{VERSION}}_universal.dmg`
- `checksums.txt` for the macOS artifacts

### Notes

- Not code-signed and not notarized; do not distribute this build as a stable release.
- [Full changes since v3.8.0](https://github.com/shirenchuang/agentbro/compare/v3.8.0...v{{VERSION}})

## 中文

AgentBro v{{VERSION}} 是 3.9 线的第二个 beta，包含 `v3.9.0-beta.1` 之后合入的七项修复：会话静音计时、本地与远程会话的工具失败上报、没有 rate-limit 数据的 statusline 更新、两个技能库列表问题，以及切换语言后仍显示旧语言的设置关闭确认框。

### 重点更新

- **重新静音的会话能撑满自己的 30 分钟。** 静音→取消→再静音时，第一个定时器会清掉新的静音，最坏只静音 1 分钟。现在会保存定时器句柄，回调也会校验它创建时的到期时间。[#847](https://github.com/shirenchuang/agentbro/pull/847)
- **所有走 bridge 的 agent 都会把失败工具上报为失败。** 十个适配器在 bridge 已标记工具结果失败时仍把 `PostToolUse` 映射成"成功"，失败工具与成功工具看起来完全一样，失败原因也被丢弃。[#854](https://github.com/shirenchuang/agentbro/pull/854)
- **远程（SSH）会话同样会上报失败工具。** 装在远程主机上的 hook 脚本从不转发 `tool_response`，于是远程工具一律落成"成功"、失败原因丢失。现在远程 hook 会转发工具响应，并按本地 bridge 的同一套规则派生失败信息。[#861](https://github.com/shirenchuang/agentbro/pull/861)
- **没有 rate-limit 数据的 statusline 更新不再被丢弃。** 只带 context window 数据的 Claude Code statusline 会让适配器整条拒绝事件，于是上下文用量、状态栏文本与缓存元数据都进不了灵动岛；已知的限额也不会被 0 覆盖。[#859](https://github.com/shirenchuang/agentbro/pull/859)
- **刷新技能库不再清空列表。** 选中技能包过滤后刷新会清空成员映射并显示"中心库为空"；单个技能包详情失败还会连累所有技能包。现在成员数据在重新加载期间保持显示，失败的包沿用旧成员。[#856](https://github.com/shirenchuang/agentbro/pull/856)
- **本地 Agent Skill 详情切换文件时显示正确内容。** 连续点击两个文件会竞态：慢的那个读取获胜，于是标题是后点的文件、正文却是先前文件的内容。现在过期读取会被忽略，切换技能时同样作废在途请求。[#858](https://github.com/shirenchuang/agentbro/pull/858)
- **设置窗口的关闭确认框会跟随语言切换。** 更新下载中用 macOS 红绿灯关闭设置窗口时，确认框仍是窗口打开时的语言。现在关闭监听器读取的是当前翻译。[#863](https://github.com/shirenchuang/agentbro/pull/863)

### 安装与更新

- 这是**未签名预发布**。macOS 首次启动会被 Gatekeeper 拦截：请打开 **系统设置 → 隐私与安全性**，选择 **仍要打开**；或把应用复制到 `/Applications` 后执行 `xattr -dr com.apple.quarantine /Applications/AgentBro.app`。
- **本预发布只包含 macOS 产物，没有 Windows 安装包。** Windows 构建在打包 MSI 时失败：Tauri 的 MSI target 不接受非数字的预发布标识，而本发布线使用 `3.9.0-beta.N`。NSIS `.exe` 步骤本身是成功的，但 job 在上传任何产物前就失败了。
- 预发布**不会**更新应用内更新、Homebrew cask 与下载镜像。请手动安装本版本；下一个稳定版会通过正常更新通道包含这些修复。

### 下载

- macOS 通用安装包 `AgentBro_{{VERSION}}_universal.dmg`
- macOS 产物的 `checksums.txt`

### 说明

- 未代码签名、未公证，请勿把此版本当作稳定版分发。
- [自 v3.8.0 以来的完整改动](https://github.com/shirenchuang/agentbro/compare/v3.8.0...v{{VERSION}})
