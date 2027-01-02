<div align="center">
  <h1><img src="public/agentbro-logo.png" alt="" width="48" align="absmiddle" /> AgentBro</h1>

  <p><strong>Claude Code 在等你审批，Codex 还在跑。在灵动岛里查看命令、批准或拒绝，不用切回终端。</strong></p>

  <p>
    A desktop Dynamic Island for AI coding agents on macOS and Windows.
    <a href="README.en.md"><strong>Read in English →</strong></a>
  </p>

  <p>
    <a href="https://github.com/shirenchuang/agentbro/releases/latest/download/AgentBro_latest_universal.dmg"><strong>macOS (DMG)</strong></a>
    ·
    <a href="https://github.com/shirenchuang/agentbro/releases/latest/download/AgentBro_latest_x64-setup.exe"><strong>Windows x64 (EXE)</strong></a>
    ·
    <a href="https://github.com/shirenchuang/agentbro/releases">所有版本</a>
    ·
    <a href="https://www.agentbro.net">官网</a>
    ·
    <a href="docs/privacy-policy.md">隐私</a>
  </p>

  <picture>
    <source media="(prefers-reduced-motion: reduce)" srcset="docs/assets/agentbro-approval-zh.png" />
    <img src="docs/assets/agentbro-approval-zh.gif" alt="示例会话中，Claude Code 等待运行 pnpm test checkout，Codex 正在编辑文档。点击「允许一次」后，两项任务同时运行。" width="100%" />
  </picture>
  <br />
  <sub>8 秒演示 · 使用示例会话，未执行真实命令 · <a href="docs/assets/agentbro-approval-zh.png">查看静态图</a></sub>

  <p>
    <img alt="License" src="https://img.shields.io/badge/license-Apache--2.0-111820" />
    <img alt="Platform" src="https://img.shields.io/badge/platform-macOS%20%7C%20Windows-f5b84b" />
    <img alt="Release" src="https://img.shields.io/github/v/release/shirenchuang/agentbro?color=0c6b63" />
    <img alt="Built with Tauri" src="https://img.shields.io/badge/Tauri-React%20%2B%20Rust-0c6b63" />
  </p>
</div>

## 下载与开始使用

| 平台 | 推荐安装方式 | 其他安装包 |
| --- | --- | --- |
| macOS | `brew tap shirenchuang/tap && brew install --cask agentbro` | [通用 DMG](https://github.com/shirenchuang/agentbro/releases/latest/download/AgentBro_latest_universal.dmg) · [国内镜像](https://agentbro.oss-cn-hangzhou.aliyuncs.com/AgentBro_latest_universal.dmg) |
| Windows x64 | [下载安装程序（EXE）](https://github.com/shirenchuang/agentbro/releases/latest/download/AgentBro_latest_x64-setup.exe) | [MSI](https://github.com/shirenchuang/agentbro/releases/latest/download/AgentBro_latest_x64.msi) |

### 试试第一个会话

1. 确认终端能运行 Claude Code 或 Codex CLI。从欢迎页点 **接入 Agent**，或打开 **灵动岛 → 集成 → 接入向导**，选中你的工具并按提示安装 Hook。旧版可在 **集成** 里直接安装。
2. 保持 AgentBro 运行，**新开一个 CLI 会话**，发一句「请只回复你好，不要读取文件、执行命令或修改任何内容」。
3. 回到接入向导，点 **验证接收**，查看 AgentBro 收到该工具新事件的时间。把鼠标移到灵动岛上可以查看项目和任务状态。Agent 请求权限时才会出现审批按钮。

没看到会话？回到 **灵动岛 → 集成 → Hook 诊断**，点 **运行诊断**，按提示检查 Hook 和本地服务。

Windows x64 仍在早期测试，未签名的安装包可能触发 SmartScreen 提示。

## AgentBro 解决什么问题？

AI 编程 Agent 已经能连续工作很久，但人仍要守着终端：等权限、回答问题、看任务有没有卡住，还要分别维护每个工具的 Hooks、Skills、MCP 和插件。AgentBro 把这些分散的操作放到一个桌面入口里。

| 你正在做的事 | AgentBro 提供的能力 |
| --- | --- |
| 同时跑多个 Agent 会话 | [展开灵动岛](docs/assets/screenshots/island-expanded.png)查看状态、工具调用、Subagent、Token 和完成提醒。 |
| Agent 等待审批或输入 | 直接批准权限、回答问题、确认计划或快速回复，不必找回原终端。 |
| 维护多套 Agent 环境 | 扫描安装状态、版本、路径和 Hook，并集中管理 Skills、MCP、插件与配置文件。 |
| 切换模型或 API 供应商 | Agent Switch 管理 Claude、Codex、Gemini、OpenCode 和 Hermes 的供应商配置、测速与切换。 |
| 在服务器上跑 Agent | 通过 SSH 把远程会话和 Hook 事件带回本机，并在同一处诊断连接。 |

Hook 事件在本机处理。macOS 使用当前用户的 Unix Socket，Windows 使用本机 TCP 端点。新配置默认开启匿名使用统计，可在设置中关闭。统计不含提示词、代码或终端输出。[了解具体收集哪些数据](docs/privacy-policy.md)

## 演示视频

### 交互演示

https://github.com/user-attachments/assets/df857822-ea0a-4745-a0b9-80f265f30dc6

### 多主题演示

https://github.com/user-attachments/assets/374d6e53-c126-41be-a593-4e5f63485602

## 核心能力

### 灵动岛：把等待你的事情浮到桌面上

- 会话有紧凑、悬停、展开和详情视图；只想在关键时刻出现，也可以使用“安静助手”模式。
- 权限请求、问题、计划审批、完成结果和错误都能在浮窗里处理；支持的 Agent 还可以直接快速回复。
- 在对话详情点击放大镜或按 `⌘F` / `Ctrl+F`，可查找当前对话中可读取的历史消息、代码和工具输出。按 `Enter` 或 `Shift+Enter` 前后跳转，展开上下文查看原文，按 `Esc` 返回对话。[查找报错示例](docs/assets/screenshots/island-search.png)
- 点消息旁的复制图标可获取原文。只想复用一段代码时，点代码块上的「复制代码」，保留缩进和换行。查找报错时，点查找栏的复制图标可带走当前命中的完整段落。[复制示例](docs/assets/screenshots/island-copy.png)
- 审阅多步计划时，点「批注」并选择要改的行。可以在多行分别写意见，再点「发送反馈」一次发回行号、原文摘录和修改建议。批注只保留在当前计划的内存草稿中，收起批注后仍会一并发送。
- 工具调用、文件 Diff、Subagent、任务摘要、上下文压力、Token 和 Rate Limit 会跟随会话更新。
- 同时打开多个会话时，在灵动岛或宠物的会话列表里按 `/` 搜索。试试 `codex 支付` 这样的组合词，也可以搜目录、终端、远程主机或最近一条用户消息。用 ↑ ↓ 选中结果，按 Enter 打开，按 Esc 清空搜索。点「待处理」可集中查看需要关注的会话。
- 支持全局快捷键、通知音、勿扰时段、多显示器位置和终端聚焦降噪。
- 除了系统通知，关键事件也可以转发到钉钉或飞书 Webhook。

<table>
  <tr>
    <td width="50%">
      <img src="docs/assets/screenshots/island-permission.png" alt="在 AgentBro 灵动岛中处理权限请求" width="100%" />
      <sub>审批、提问和计划确认不必切回终端。</sub>
    </td>
    <td width="50%">
      <img src="docs/assets/screenshots/island-detail.png" alt="AgentBro 灵动岛会话详情" width="100%" />
      <sub>查看任务、工具调用、Token 和会话详情。</sub>
    </td>
  </tr>
</table>

### 多 Agent 任务看板

打开 **设置 → 任务看板**，就能看到哪些会话正在等你、哪些还在运行、哪些已经完成或空闲。按项目和 Agent 筛选，或点「只看待处理」集中查看审批、计划确认、提问、错误和中断。

按 `⌘F` 或 `Ctrl+F` 搜索看板。输入 `checkout Bash` 可以找到同时匹配这两个词的卡片，例如任务名中有 checkout、正在申请使用 Bash 的会话。搜索范围包括标题、项目、路径、远程来源、Agent、任务名、工具名、待答问题和计划标题。搜索框内按 `Esc` 只清除关键词，保留其他筛选。在卡片详情中，同一快捷键搜索当前对话。

每张卡片对应一个当前可见的会话，状态变化时自动换列。点开卡片可查看 Agent 上报的任务清单、子代理和工具，点右上角的箭头可跳回原窗口。看板沿用灵动岛的会话可见规则，无需开启网络监控。

<img src="docs/assets/screenshots/task-board.png" alt="任务看板示例，五种 Agent 的九个会话按状态分列" width="100%" />

**在看板里处理请求**。点「查看审批」核对工具和参数，选择「允许一次」或「拒绝」。点「回复问题」可选择选项、填写自己的回答，或答完多道题一起提交。审阅计划时可以通过计划，也可以写下修改意见并发送反馈。通过计划后仍需按原有权限设置审批后续操作。

**逐项处理**。筛选后有两条及以上可操作的请求时，点「逐项处理」按当前顺序查看。每次只提交当前一条，成功后打开下一项。点「跳过此项」保留待办，按 `Esc` 退出。处理中新增或替换的请求留在看板上，已结束或不再匹配筛选条件的后续请求会跳过。

回答写到一半，可以先去看别的任务。带「草稿」标记的卡片会保留选项、文字和计划反馈，可随时清空。草稿仅保留在当前设置窗口的内存中，请求结束或关闭窗口后清除。

<img src="docs/assets/screenshots/task-board-queue.png" alt="筛选待处理任务后，右上角可逐项处理，带草稿的卡片可继续编辑" width="100%" />

**对照对话再决定**。在任务详情点「查看对话」，或按 `⌘ F` / `Ctrl F`，可以边看最近消息和工具结果边回复。输入关键词查找当前会话的完整记录，按 `Enter` / `Shift + Enter` 切换匹配，点复制按钮取走原文。按 `Esc` 收起对话，回到原来的草稿和处理进度。

单独打开卡片时，提交成功后会返回看板。提交失败时可在详情中修改并重试。仅限宿主应用处理或缺少请求编号的会话，请用箭头跳回原窗口。

<p>
  <img src="docs/assets/screenshots/task-board-permission.png" alt="查看工具参数并决定是否允许一次" width="47%" />
  <img src="docs/assets/screenshots/task-board-question.png" alt="在看板详情中选择选项或填写回答" width="47%" />
</p>

### Agent Monitor：看清 Agent 到底在做什么

Agent Monitor 汇总当前和历史会话，可以按项目查看运行阶段、工具时间线、审批、问题、对话与原始 Hook 事件。手动开启 Claude Code 网络监控后，还能在本地 Inspector 中检查 system prompt、messages、tools、response、Token 用量和 KV cache，并按模型与项目汇总统计。网络监控默认关闭。

## 宠物市场

除了灵动岛，AgentBro 还可以把浮窗切换成宠物状态面板。一只桌面宠物会跟随当前活跃的 Agent，它的活力会随上下文压力和 Token 用量实时变化，让你一眼看出会话是轻松还是吃紧。

宠物市场支持浏览和一键安装社区宠物，整个流程由 [`abpets`](https://www.npmjs.com/package/abpets) CLI 驱动（Node.js v18+）。在设置面板的 **Island -> 宠物市场** 即可打开，也可以在网页上预览：

👉 **[www.agentbro.net/pets](https://www.agentbro.net/pets)**

想自己创作宠物，可以使用 [`shirenchuang/agentbro-pet`](https://github.com/shirenchuang/agentbro-pet) Skill：它会把角色概念、品牌线索或参考图生成 AgentBro 可用的 `pet.json` + `spritesheet.webp` 宠物包，并支持接入不同的生图后端。可通过 `npx skills add https://github.com/shirenchuang/agentbro-pet.git` 安装，也可以直接克隆；Codex、Claude Code、Cursor、Gemini CLI 等任意能运行脚本和生成图片的 Agent 都可以使用。

<img src="https://github.com/user-attachments/assets/53a17db6-54c4-40f1-95b6-89a7f1977f00" alt="AgentBro 宠物模式" width="100%" />

<img src="https://github.com/user-attachments/assets/efd1acc8-67bb-460f-b7c9-3faa490611f5" alt="AgentBro 宠物市场" width="100%" />

灵动岛目前内置午夜、AgentBro 经典、磨砂玻璃、苹果、烟灰、海雾、暖纸和柔薰衣草等主题，也可以跟随系统自动切换浅色与深色外观。

## Agent 管理：一处管理所有 Agent 能力

如果你同时在用 Claude Code、Codex、Gemini CLI、Cursor、Kimi、豆包、Qoder、OpenCode 等工具，**Agent管理** 可以把它们的安装、接入和本地配置收进同一个工作台。

- 自动发现 CLI 与桌面 App，显示当前版本、可用更新、可执行文件、配置目录和官方安装页；支持的 CLI 可以直接安装、更新或卸载。
- 按 Agent 安装和修复 Hook，查看 Bridge 命令与配置路径，并分别控制审批、通知、生命周期和活动事件。
- 扫描散落在不同目录中的 Skills，接管到中心库后，用软链接或副本分发给 Agent 与项目；批量操作、冲突处理和诊断状态都有记录。
- 把常用 Skills 组合成技能包，一键应用到多个 Agent，也能安全撤销。
- [导入和导出技能包清单](docs/skill-pack-manifest.md)，方便在自己的 Git 仓库中分享和维护组合。
- 管理 stdio、HTTP 和 SSE MCP 服务，检查 tools、resources、prompts 与连接日志；调用工具前会显示参数和风险确认。取消会关闭 AgentBro 发起的连接，服务已经执行的操作仍可能生效。
- 通过 SSH 可从远端 Codex 的 TOML 配置查看并检查 stdio 和 HTTP MCP 服务。读取配置需要远端装有 Python 3.11 或更新版本，旧版 Python 可使用已安装的 `tomli`。凭据在 SSH 主机上读取和使用。
- 查看 Codex、Claude Code、WorkBuddy、ZCode、Kimi 等 Agent 的插件，搜索、启停、检查清单和内置能力，并预览插件文件。
- 在校验后编辑支持的 JSON 或文本配置文件；项目页可以导入仓库，检查项目级指令、Skills、MCP 和插件。
- 在项目页预览 skills.sh 锁文件，从 GitHub、GitLab 等 HTTPS Git 仓库、已安装的 npm 依赖或公开 HTTPS 直链恢复缺失的 Skill。直链支持 `SKILL.md`、ZIP、TAR 和 TAR.GZ。恢复时校验 v2 内容哈希，保留 `.agents/skills` 中已有的条目。 [skills.sh 锁文件格式](https://github.com/vercel-labs/skills/blob/main/src/local-lock.ts)

<table>
  <tr>
    <td width="50%">
      <img src="docs/assets/screenshots/agent-management-skill-library.png" alt="AgentBro Skill 库" width="100%" />
      <sub>Skill 库：集中查看中心库 Skills、分发状态和诊断问题。</sub>
    </td>
    <td width="50%">
      <img src="docs/assets/screenshots/agent-management-install-skills.png" alt="AgentBro 安装 Skills" width="100%" />
      <sub>安装 Skill：从市场、Agent、本地目录或 Git 仓库导入。</sub>
    </td>
  </tr>
  <tr>
    <td width="50%">
      <img src="docs/assets/screenshots/agent-management-skill-packs.png" alt="AgentBro 技能包" width="100%" />
      <sub>技能包：把一组 Skills 应用到多个 Agent，并保留可撤销记录。</sub>
    </td>
    <td width="50%">
      <img src="docs/assets/screenshots/agent-management-agent-detail.png" alt="AgentBro Agent 管理详情" width="100%" />
      <sub>Agent 管理：按 Agent 查看 Skills、MCP、插件、Hooks 和路径。</sub>
    </td>
  </tr>
</table>

## Agent Switch

Agent Switch 用来管理 Claude、Codex、Gemini、OpenCode 和 Hermes 的 API 供应商配置。你可以添加或复制供应商、切换当前配置、检测连通性与延迟，也可以从 CC Switch 预览并导入已有的供应商、MCP、Prompt 和 Skill 数据。

## SSH 远程

远程开发不需要再开一套监控界面。AgentBro 可以从 `~/.ssh/config` 导入主机，通过 SSH 隧道接收远端 Hook 事件，并在本机查看远程会话、安装或修复 Hooks、运行诊断。连接信息和会话来源会保留主机标识，便于同时区分本地与多台服务器上的任务。

## 支持的 Agent

AgentBro 的支持分为两层。运行时 Hook 适配器负责把会话事件送进灵动岛；Agent 管理还会扫描更大范围的 CLI、桌面 App、Skills、MCP、插件和路径。各 Agent 公开的 Hook 能力不同，因此事件和交互深度会有差异。

| 范围 | Agent |
| --- | --- |
| 灵动岛 / Hook 接入 | Claude Code、Codex、Gemini CLI、Gemini Desktop 内置 Antigravity 编码模式（macOS）、Cursor / Cursor CLI、GitHub Copilot、Cline、Qoder Desktop / Qoder IDE / Qoder CLI、CodeBuddy / CodeBuddy CN、Qwen、Kimi、DeepSeek、OpenCode、Factory Droid、StepFun、Antigravity、WorkBuddy / WorkBuddy AI、Hermes、Pi、Kiro、ZCode |
| Agent 管理扫描 | 上面所有 Agent，另支持豆包、`.agents` 共享目录、Junie、Windsurf、Augment、KiloCode、OB1、Amp、Aider、OpenClaw / QClaw / EasyClaw / AutoClaw，以及自定义 Agent |
| 项目级扫描 | 目前聚焦 Claude Code 与 Codex 常见项目配置：项目级 Skills、MCP、插件和指令文件 |

macOS 和 Windows 的 Agent 管理可以单独识别 DeepSeek Harness 和千问办公（QwenWork CN），并管理 `~/.dsh/skills` 和 `~/.qwenworkcn/skills` 下的目录式 Skills。DeepSeek Harness 也能显示默认 `~/.agents/skills` 中的继承项。

- **Cursor IDE** 可在「灵动岛 → 集成」中安装 Hook。旧版用户若看到「重新安装」，点击后在 Cursor 新开一次对话。AgentBro 在用户级 [`~/.cursor/hooks.json`](https://cursor.com/docs/agent/hooks) 中注册会话开始与结束、任务停止、Shell 和 MCP 执行结果及回复通知，保留已有 Hook。审批仍在 Cursor 中处理。此说明仅适用于 IDE。
- **DeepSeek Harness**。先打开客户端一次生成桌面配置，再完全退出。在 AgentBro 的灵动岛集成页给 DeepSeek Harness 安装 Hook，然后重新打开客户端。灵动岛会显示任务开始、结束和可转发的审批。审批可允许一次或拒绝，AgentBro 不可用时回到客户端处理。
- **千问办公**。灵动岛只读观察桌面客户端记录的任务状态，包括排队、运行、结束和等待交互。可以从会话打开千问办公，在客户端处理确认或回答问题。
- **WorkBuddy / WorkBuddy AI**。在 Agent 管理中按版本安装 Hook，各自使用 `~/.workbuddy` 和 `~/.workbuddy-ai`。灵动岛显示 WorkBuddy AI 的活动和待确认状态，可打开桌面客户端处理确认。

豆包 macOS 支持会检测 `/Applications/Doubao.app`、管理 `~/Doubao/skills`，并继续通过中心库覆盖豆包兼容的 `~/.agents/skills`。由于豆包目前没有公开 Hook，灵动岛中的任务状态来自本机进程与两个任务存储目录的只读元数据关联，不读取聊天内容；该状态属于尽力推断，页面同步可能造成短暂误报。

Windows 用户可在「灵动岛 → 集成 → WSL Hook」选择已安装的发行版，为 Claude Code 或 Codex CLI 接入灵动岛。Hook 使用发行版默认用户的配置目录，通过 WSL 互操作调用 Windows 版 Bridge。灵动岛会标明发行版，点击箭头可以在该发行版的工作目录打开终端。

## 路线图

AgentBro 会继续坚持本地优先。接下来的重点包括：

- 远程同步：跨设备同步设置、Hook、主题、Prompt、Skills 和远程主机配置。
- 技能社区：发现、安装、分享和更新面向不同 Agent 的 Skill Pack。
- Windows：完善代码签名、自动更新和更多 Agent 的深度交互。
- 宠物生态：上架更多社区宠物，完善自定义宠物的创作与分享流程。
- 团队协作：共享配置、团队 Skill 包、权限控制和更清晰的协作视图。

## 加入交流群

如果你正在使用 AgentBro，或者想讨论 Windows 体验、更多 Agent 适配、Agent Monitor、Agent Switch 和 Skills 社区，可以扫码添加微信，备注 **AgentBro 交流群**，或直接扫码加入 **AgentBro 开源社区** 群聊。

<div align="center">
  <table>
    <tr>
      <td align="center">
        <img src="public/agentbro-wechat-qr.jpg" alt="AgentBro 交流群微信二维码" width="260" /><br />
        <sub>添加微信备注 <b>AgentBro 交流群</b></sub>
      </td>
      <td align="center">
        <img src="public/agentbro-group-qr.png" alt="AgentBro 开源社区微信群二维码" width="260" /><br />
        <sub>群聊：<b>AgentBro 开源社区</b>（二维码 7 天有效，过期后请联系微信邀请）</sub>
      </td>
    </tr>
  </table>
</div>

## 平台支持

macOS 与 Windows 都会随正式版本发布可下载产物：

| 平台 | 当前状态 | 发布形式 |
| --- | --- | --- |
| macOS | 主要开发与签名发布平台，功能覆盖最完整 | Apple Silicon / Intel 通用 DMG、Homebrew Cask、应用内更新 |
| Windows x64 | 早期 MVP，悬浮窗、TCP Hook、Windows 路径探测、Agent 管理、Skills 和安装包已可用 | NSIS `.exe`、MSI |
| Linux | 暂无正式版本 | 尚未进入当前发布计划 |

Windows 仍在完善代码签名、SmartScreen 体验、自动更新和部分 Agent 的深度交互。Codex Desktop 的自由文本回复等少数能力会因 Windows 客户端接口限制而不可用，但不会影响会话观察和基础 Hook 交互。

## 本地开发

### 环境要求

- macOS 或 Windows
- Node.js 20+ 与 pnpm
- Rust toolchain + Cargo
- Tauri CLI：`cargo tauri --version`
- macOS 需要 Xcode Command Line Tools；Windows 需要 Microsoft C++ Build Tools 与 WebView2

### 启动项目

```bash
git clone https://github.com/shirenchuang/agentbro.git
cd agentbro
pnpm install
pnpm tauri:dev
```

`pnpm tauri:dev` 会启动 `http://localhost:1423` 上的 Vite 开发服务，并打开 AgentBro 原生窗口。

### 只调试浏览器 UI

```bash
pnpm dev
```

打开：

- 灵动岛 UI：`http://localhost:1423`
- 设置面板：`http://localhost:1423/#settings`

浏览器开发模式内置了 Claude Hook UI Lab，可以切换权限请求、计划审批、问题、完成提醒、紧凑模式、列表模式和详情模式等静态场景。

### 常用命令

```bash
pnpm test:run                                      # 运行测试
pnpm test                                          # 监听模式运行测试
pnpm lint                                          # ESLint
pnpm build                                         # 类型检查并构建前端
cargo check --manifest-path src-tauri/Cargo.toml   # 检查 Rust 后端
pnpm tauri:build                                   # 构建 macOS app / DMG
pnpm tauri:build:windows                           # 构建 Windows NSIS / MSI
./build.sh                                         # 构建通用 macOS DMG
```

## 接入 Agent

如果只想在灵动岛里看会话，按[第一个会话的步骤](#试试第一个会话)接入即可。要同时接入多个 CLI，可以在 **灵动岛 → 集成** 里选择 **一键全部安装**。

需要管理多个 Agent 时，打开 **Agent 管理**，选择要安装或更新的 Agent，再按需配置 **Hooks**、**Skills**、**MCP** 或 **插件**。修改 Hook 后，新开 CLI 会话让配置生效。

## 参与贡献

欢迎提交 Issue 和 Pull Request！

- 贡献指南：[CONTRIBUTING.md](CONTRIBUTING.md)
- 行为准则：[CODE_OF_CONDUCT.md](CODE_OF_CONDUCT.md)
- AI Agent 协作指南：[AGENTS.md](AGENTS.md)
- Claude Code 项目配置：[.claude/CLAUDE.md](.claude/CLAUDE.md)
- 社区讨论：[GitHub Discussions](https://github.com/shirenchuang/agentbro/discussions)
- 新手任务：[`good first issue`](https://github.com/shirenchuang/agentbro/issues?q=is%3Aissue%20is%3Aopen%20label%3A%22good%20first%20issue%22) / [`help wanted`](https://github.com/shirenchuang/agentbro/issues?q=is%3Aissue%20is%3Aopen%20label%3A%22help%20wanted%22)

PR 请提到 `dev` 分支，提交前跑一遍 `pnpm lint && pnpm test:run && pnpm build && cargo check --manifest-path src-tauri/Cargo.toml`。

## 发布

发布说明和签名要求见 [`docs/release.md`](docs/release.md)。

- 官网：[www.agentbro.net](https://www.agentbro.net)
- 国内直链：`https://agentbro.oss-cn-hangzhou.aliyuncs.com/AgentBro_latest_universal.dmg`
- GitHub Releases：`https://github.com/shirenchuang/agentbro/releases`

## 开源协议

AgentBro 代码基于 [Apache License 2.0](LICENSE) 开源。

AgentBro 名称、Logo、应用图标、官网视觉和其他品牌资产不随代码授权开放。修改版或分发版请使用不同名称，避免和官方项目产生混淆，并遵守 [NOTICE](NOTICE) 和 [TRADEMARKS.md](TRADEMARKS.md)。
