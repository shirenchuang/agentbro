<div align="center">
  <h1><img src="public/agentbro-logo.png" alt="" width="48" align="absmiddle" /> AgentBro</h1>

  <p><strong>Claude Code needs approval while Codex keeps working. Review the command and allow or deny it without switching terminals.</strong></p>

  <p>
    A desktop Dynamic Island for AI coding agents on macOS and Windows.
    <a href="README.md"><strong>中文说明 →</strong></a>
  </p>

  <p>
    <a href="https://github.com/shirenchuang/agentbro/releases/latest/download/AgentBro_latest_universal.dmg"><strong>macOS (DMG)</strong></a>
    ·
    <a href="https://github.com/shirenchuang/agentbro/releases/latest/download/AgentBro_latest_x64-setup.exe"><strong>Windows x64 (EXE)</strong></a>
    ·
    <a href="https://github.com/shirenchuang/agentbro/releases">All releases</a>
    ·
    <a href="https://www.agentbro.net">Website</a>
    ·
    <a href="docs/privacy-policy.md">Privacy</a>
  </p>

  <picture>
    <source media="(prefers-reduced-motion: reduce)" srcset="docs/assets/agentbro-approval-en.png" />
    <img src="docs/assets/agentbro-approval-en.gif" alt="In two sample sessions, Claude Code requests permission to run pnpm test checkout while Codex edits docs. After Allow Once, both tasks run." width="100%" />
  </picture>
  <br />
  <sub>8-second demo · Sample sessions, no commands executed · <a href="docs/assets/agentbro-approval-en.png">View still</a></sub>

  <p>
    <img alt="License" src="https://img.shields.io/badge/license-Apache--2.0-111820" />
    <img alt="Platform" src="https://img.shields.io/badge/platform-macOS%20%7C%20Windows-f5b84b" />
    <img alt="Release" src="https://img.shields.io/github/v/release/shirenchuang/agentbro?color=0c6b63" />
    <img alt="Built with Tauri" src="https://img.shields.io/badge/Tauri-React%20%2B%20Rust-0c6b63" />
  </p>
</div>

## Download and get started

| Platform | Recommended install | Other package |
| --- | --- | --- |
| macOS | `brew tap shirenchuang/tap && brew install --cask agentbro` | [Universal DMG](https://github.com/shirenchuang/agentbro/releases/latest/download/AgentBro_latest_universal.dmg) · [China mirror](https://agentbro.oss-cn-hangzhou.aliyuncs.com/AgentBro_latest_universal.dmg) |
| Windows x64 | [Download the EXE installer](https://github.com/shirenchuang/agentbro/releases/latest/download/AgentBro_latest_x64-setup.exe) | [MSI](https://github.com/shirenchuang/agentbro/releases/latest/download/AgentBro_latest_x64.msi) |

### Try your first session

1. Make sure Claude Code or Codex CLI works in your terminal. Select **Connect an agent** on the welcome screen or open **Island → Integration → Setup guide**. Choose your tool and follow the prompts to install its hooks. In earlier versions, install hooks directly under **Integration**.
2. Leave AgentBro running and **start a new CLI session**. Ask the agent to “Say hello without reading files, running commands or making changes.”
3. In the setup guide, select **Check for an event** to see when AgentBro last heard from that tool. Hover over the island to see the project and task status. Approval buttons appear when the agent requests permission.

No session? Open **Island → Integration → Hook Doctor**, select **Run diagnostics**, and check the hook and local service results.

Windows x64 is an early preview. Unsigned installers may trigger a SmartScreen warning.

## What does AgentBro solve?

AI coding agents can work for long stretches, but people still end up watching the terminal: waiting for permissions, answering questions, checking whether a task is stuck, and maintaining separate hooks, skills, MCP servers, and plugins for every tool. AgentBro puts those jobs behind one desktop entry point.

| When you are... | AgentBro can... |
| --- | --- |
| Running several agent sessions | Show status, tool calls, subagents, token usage, and completion notices in the [expanded island](docs/assets/screenshots/island-expanded.png). |
| Waiting on an approval or question | Approve a permission, answer a question, confirm a plan, or send a quick reply without finding the original terminal. |
| Maintaining several agent environments | Scan versions, paths, and hooks, then manage skills, MCP servers, plugins, and config files together. |
| Switching models or API providers | Manage, test, and switch provider configs for Claude, Codex, Gemini, OpenCode, and Hermes. |
| Running agents on a server | Bring remote sessions and hook events back over SSH and diagnose the connection in the same app. |

AgentBro processes hook events locally over a per-user Unix socket on macOS or a local TCP endpoint on Windows. Anonymous usage stats are on by default for new configurations. You can turn them off in Settings. They exclude prompts, code and terminal output. [See what is collected](docs/privacy-policy.md).

## Demo videos

### Interaction demo

https://github.com/user-attachments/assets/df857822-ea0a-4745-a0b9-80f265f30dc6

### Theme demo

https://github.com/user-attachments/assets/374d6e53-c126-41be-a593-4e5f63485602

## Core capabilities

### The island brings attention requests to your desktop

- Sessions have compact, hover, expanded, and detail views. Quiet Assistant mode keeps the island hidden until something needs you.
- Handle permission requests, questions, plan approvals, completions, and errors in the floating window. Supported agents also accept quick replies.
- Open a conversation and click the magnifying glass or press `⌘F` / `Ctrl+F` to search its available history, including code and tool output. Press `Enter` or `Shift+Enter` to move between matches, expand the surrounding messages for context, and press `Esc` to return. [See an example of finding an error](docs/assets/screenshots/island-search.png)
- Copy a message or the original Markdown of a reply with the icon beside it. Choose **Copy code** to keep the indentation and line breaks without the surrounding text. In the search bar, the copy icon copies the full matching passage. [See an example](docs/assets/screenshots/island-copy.png)
- To review a plan, select **Comment** and choose the lines you want changed. Use **Send Feedback** to send all comments with line numbers and excerpts. Drafts stay in memory for the current plan and are included even when comments are hidden.
- Tool calls, file diffs, subagents, task summaries, context pressure, tokens, and rate limits update with the session.
- With multiple sessions in the island or pet list, press `/` to search by project, Agent, title, latest user message, directory, terminal or remote host. Combine terms like `codex payments`, move with ↑ and ↓, press Enter to open a result, or Esc to clear. Choose **Needs you** to see sessions that need attention.
- Global shortcuts, sounds, quiet hours, multi-display placement, and terminal-focus suppression keep the window useful without making it noisy.
- Important events can also be forwarded to DingTalk or Feishu webhooks.

<table>
  <tr>
    <td width="50%">
      <img src="docs/assets/screenshots/island-permission.png" alt="Handle a permission request in the AgentBro island" width="100%" />
      <sub>Handle approvals, questions, and plan confirmations without returning to the terminal.</sub>
    </td>
    <td width="50%">
      <img src="docs/assets/screenshots/island-detail.png" alt="AgentBro island session details" width="100%" />
      <sub>Inspect tasks, tool calls, tokens, and session details.</sub>
    </td>
  </tr>
</table>

### Multi-agent task board

Open **Settings → Task board** to see which sessions need attention, are running, have finished or are idle. Filter by project and agent, or select **Needs attention only** to find pending approvals, plans, questions, errors and interruptions.

Press `⌘F` or `Ctrl+F` to search the board. Type `checkout Bash` to find cards matching both words, such as a checkout task requesting permission to use Bash. Search covers titles, projects, paths, remote hosts, agents, task and tool names, pending questions and plan titles. Press `Esc` in the search box to clear the words and keep your other filters. Inside a card, the same find shortcut searches that conversation.

Each visible session has one card that moves as its status changes. Open a card to inspect the tasks, subagents and tools reported by the agent. Use the arrow in the upper right to return to the original window. The board follows the island’s session visibility rules and works with network monitoring off.

<img src="docs/assets/screenshots/task-board.png" alt="Example task board showing nine sessions across five agents grouped by status" width="100%" />

**Handle requests on the board.** Select **Review request** to inspect the tool and its arguments before choosing **Allow Once** or **Deny**. Select **Answer question** to choose options, type a reply or submit a set of answers together. You can also approve a plan under the existing permission settings or send feedback to request changes.

**Review a queue.** When at least two requests in the current view can be handled on the board, select **Review queue** to work through them in order. Each submission applies to one request and opens the next. Choose **Skip for now** to leave a request pending or press `Esc` to exit. New and replacement requests stay on the board for later. The queue skips upcoming requests that have ended or no longer match your filters.

Cards marked **Draft** keep your choices, text and plan feedback while you switch tasks. Use **Clear draft** to start over. Drafts stay in memory until the request ends or you close the settings window.

<img src="docs/assets/screenshots/task-board-queue.png" alt="Filtered task board showing the review queue and a card with an unsent draft" width="100%" />

**Check the conversation before deciding.** In task details, select **View conversation** or press `⌘ F` / `Ctrl F` to read recent messages and tool output alongside the request. Type to search the full session, use `Enter` / `Shift + Enter` to move between matches, and copy any matching passage. Press `Esc` to return to your draft without losing your place in the queue.

Opening a single card still returns you to the board after submission. If sending fails, edit your answer and retry in the same dialog. Use the arrow to return to the original window for host-only requests or requests without an ID.

<p>
  <img src="docs/assets/screenshots/task-board-permission.png" alt="Inspect a tool request and decide whether to allow it once" width="47%" />
  <img src="docs/assets/screenshots/task-board-question.png" alt="Choose a response or enter a custom answer in the task board" width="47%" />
</p>

### Agent Monitor shows what an agent is doing

Agent Monitor collects active and historical sessions. Inspect phases, tool timelines, approvals, questions, conversations, and raw hook events by project. If you manually enable Claude Code network monitoring, the local inspector can also show system prompts, messages, tools, responses, token usage, and KV cache statistics grouped by model and project. Network monitoring is off by default.

## Pet market

Beyond the island, AgentBro can switch the floating window into a **pet status panel**: a desktop pet follows your active agent, and its vitals react in real time to context pressure and token usage — so you can tell at a glance whether a session is relaxed or under strain.

The **Pet Market** lets you browse community-contributed pets and install them with one click, all driven by the [`abpets`](https://www.npmjs.com/package/abpets) CLI (Node.js v18+). Open it from **Island -> Pet Market** in settings, or preview every pet on the web:

👉 **[www.agentbro.net/pets](https://www.agentbro.net/pets)**

Want to author your own pet? Use the [`shirenchuang/agentbro-pet`](https://github.com/shirenchuang/agentbro-pet) skill to turn a character concept, brand cue, or reference image into an AgentBro-ready `pet.json` + `spritesheet.webp` package with pluggable image-generation backends. Install it with `npx skills add https://github.com/shirenchuang/agentbro-pet.git` or clone it directly; Codex, Claude Code, Cursor, Gemini CLI, and any other agent that can run scripts and generate images can use the workflow.

<img src="https://github.com/user-attachments/assets/53a17db6-54c4-40f1-95b6-89a7f1977f00" alt="AgentBro pet mode" width="100%" />

<img src="https://github.com/user-attachments/assets/efd1acc8-67bb-460f-b7c9-3faa490611f5" alt="AgentBro Pet Market" width="100%" />

The island includes Midnight, AgentBro Classic, Frosted Glass, Apple, Smoke, Ocean Mist, Warm Paper, and Soft Lavender themes. It can also follow the system light or dark appearance.

## Agent Management puts every agent capability in one place

If you use Claude Code, Codex, Gemini CLI, Cursor, Kimi, Doubao, Qoder, OpenCode, and other tools side by side, **Agent Management** brings their installs, integrations, and local configuration into one workspace.

- Discover CLIs and desktop apps, with installed and available versions, executables, config directories, and official download pages. Supported CLIs can be installed, updated, or removed in place.
- Install and repair hooks per agent, inspect bridge commands and config paths, and control approval, notification, lifecycle, and activity events separately.
- Scan skills scattered across agent folders, adopt them into a center library, and distribute them to agents or projects by symlink or copy. Batch jobs, conflict decisions, and diagnostics stay visible.
- Group common skills into reusable packs, apply them to several agents, and safely revoke them later.
- [Import and export Skill Pack manifests](docs/skill-pack-manifest.md) to share and maintain pack definitions in your own Git repository.
- Manage stdio, HTTP, and SSE MCP servers. Inspect tools, resources, prompts, and connection logs, with arguments and a risk confirmation before tool calls. Cancelling closes AgentBro's connection. Actions the server has already performed can still take effect.
- Over SSH, list and inspect stdio and HTTP MCP servers from the remote Codex TOML configuration. Reading the file requires Python 3.11 or later, or an existing `tomli` installation on older Python. Credentials are read and used on the SSH host.
- Browse plugins for Codex, Claude Code, WorkBuddy, ZCode, Kimi, and other supported agents. Search, enable or disable supported plugins, inspect manifests and packaged capabilities, and preview files.
- Edit supported JSON or text config files with validation. The Projects view imports repositories and checks project-level instructions, skills, MCP servers, and plugins.
- Preview skills.sh project lock files and restore missing Skills from GitHub, HTTPS Git repositories such as GitLab, installed npm dependencies, or public HTTPS downloads of `SKILL.md`, ZIP, TAR, and TAR.GZ. AgentBro verifies the v2 content hash and preserves existing entries in `.agents/skills`. [skills.sh lock format](https://github.com/vercel-labs/skills/blob/main/src/local-lock.ts)

<table>
  <tr>
    <td width="50%">
      <img src="docs/assets/screenshots/agent-management-skill-library.png" alt="AgentBro Skill Library" width="100%" />
      <sub>Skill Library: review center-library skills, distribution state, and diagnostics.</sub>
    </td>
    <td width="50%">
      <img src="docs/assets/screenshots/agent-management-install-skills.png" alt="AgentBro Install Skills" width="100%" />
      <sub>Install Skills: import from the market, another agent, a local folder, or Git.</sub>
    </td>
  </tr>
  <tr>
    <td width="50%">
      <img src="docs/assets/screenshots/agent-management-skill-packs.png" alt="AgentBro Skill Packs" width="100%" />
      <sub>Skill Packs: apply grouped skills to agents while keeping revocable claims.</sub>
    </td>
    <td width="50%">
      <img src="docs/assets/screenshots/agent-management-agent-detail.png" alt="AgentBro Agent Management Detail" width="100%" />
      <sub>Agent Management: inspect skills, MCP servers, plugins, hooks, and paths per agent.</sub>
    </td>
  </tr>
</table>

## Agent Switch

Agent Switch manages API provider configuration for Claude, Codex, Gemini, OpenCode, and Hermes. Add or duplicate providers, switch the active config, test connectivity and latency, or preview and import existing providers, MCP servers, prompts, and skills from CC Switch.

## SSH Remote

Remote development does not need a separate monitoring setup. AgentBro can import hosts from `~/.ssh/config`, receive remote hook events through an SSH tunnel, show remote sessions locally, install or repair hooks, and run connection diagnostics. Sessions keep their host identity, so local work and tasks from several servers remain easy to distinguish.

## Supported agents

AgentBro supports agents at two levels. Runtime hook adapters send session events into the island, while Agent Management scans a wider set of CLIs, desktop apps, skills, MCP servers, plugins, and paths. Event coverage and interaction depth vary because each agent exposes different hooks.

| Scope | Agents |
| --- | --- |
| Island / hook integration | Claude Code, Codex, Gemini CLI, Gemini Desktop's Antigravity coding mode (macOS), Cursor / Cursor CLI, GitHub Copilot, Cline, Qoder Desktop / Qoder IDE / Qoder CLI, CodeBuddy / CodeBuddy CN, Qwen, Kimi, DeepSeek, OpenCode, Factory Droid, StepFun, Antigravity, WorkBuddy / WorkBuddy AI, Hermes, Pi, Kiro, ZCode |
| Agent Management scan | Everything above, plus Doubao, the `.agents` shared folder, Junie, Windsurf, Augment, KiloCode, OB1, Amp, Aider, OpenClaw / QClaw / EasyClaw / AutoClaw, and custom agents |
| Project-level scan | Currently focused on common Claude Code and Codex project config: project-level skills, MCP servers, plugins, and instruction files |

On macOS and Windows, Agent Management recognizes DeepSeek Harness and QwenWork CN as separate desktop apps and manages skill folders under `~/.dsh/skills` and `~/.qwenworkcn/skills`. DeepSeek Harness also shows inherited skills from the default `~/.agents/skills` directory.

- **Cursor IDE**. Install the hook under Island → Integrations. If an older installation needs repair, select Reinstall and open a new conversation in Cursor. AgentBro registers session, stop, shell and MCP results, and response hooks in the user's [`~/.cursor/hooks.json`](https://cursor.com/docs/agent/hooks), preserving existing hooks. Approvals stay in Cursor. These steps apply to the IDE only.
- **DeepSeek Harness**. Open the desktop app once to initialize its profile, then quit it completely. Install the DeepSeek Harness Hook in AgentBro's Island integration settings and reopen the desktop app. The Island displays turn activity and eligible approvals. Choose Allow once or Deny in the Island. If AgentBro is unavailable, handle the prompt in the desktop app.
- **QwenWork CN**. The Island observes the desktop app's recorded task phases through read-only access, including queued, running, finished, and waiting for interaction. Open QwenWork from the session to handle prompts and approvals in the desktop app.
- **WorkBuddy / WorkBuddy AI**. Agent Management installs hooks in each edition’s profile, `~/.workbuddy` or `~/.workbuddy-ai`. The Island shows WorkBuddy AI activity and prompts that need attention. Open the desktop app to handle those confirmations.

Doubao support on macOS detects `/Applications/Doubao.app`, manages `~/Doubao/skills`, and continues to cover Doubao's compatible `~/.agents/skills` through the central library. Doubao does not currently expose a public hook, so island activity is a best-effort inference from local processes and read-only metadata for two task-state directories; conversation contents are never read, and page synchronization can cause a brief false positive.

On Windows, open Island → Integration → WSL Hooks and select a distribution to connect Claude Code or Codex CLI. Hooks use the distribution’s default user configuration and call the Windows bridge through WSL interop. The Island labels each distribution and can open a terminal in the session’s Linux working directory.

## Roadmap

AgentBro will remain local-first. The next priorities include:

- Remote sync: sync settings, hooks, themes, prompts, skills, and remote host configuration across devices.
- Skills community: discover, install, share, and update Skill Packs for different agents.
- Windows: add code signing, automatic updates, and deeper interaction with more agents.
- Pet ecosystem: ship more community pets, grow the Pet Market, and open up authoring and sharing of custom pets.
- Team collaboration: shared configuration, team Skill Packs, access control, and clearer collaboration views.

## Join the community

If you use AgentBro or want to discuss the Windows experience, deeper agent integrations, Agent Monitor, Agent Switch, or the skills community, scan the QR code to add the maintainer on WeChat (mention **AgentBro community**), or join the **AgentBro Open Source Community** group chat directly.

<div align="center">
  <table>
    <tr>
      <td align="center">
        <img src="public/agentbro-wechat-qr.jpg" alt="AgentBro WeChat community QR code" width="260" /><br />
        <sub>Add on WeChat — mention <b>AgentBro community</b></sub>
      </td>
      <td align="center">
        <img src="public/agentbro-group-qr.png" alt="AgentBro Open Source Community group QR code" width="260" /><br />
        <sub>Group chat: <b>AgentBro Open Source Community</b> (QR refreshed every 7 days)</sub>
      </td>
    </tr>
  </table>
</div>

## Platform support

Official releases now include downloadable artifacts for both macOS and Windows:

| Platform | Current status | Distribution |
| --- | --- | --- |
| macOS | Primary development and signed release platform, with the broadest feature coverage | Universal Apple Silicon / Intel DMG, Homebrew Cask, in-app updates |
| Windows x64 | Early MVP with the floating window, TCP hooks, Windows path detection, Agent Management, skills, and installers working | NSIS `.exe`, MSI |
| Linux | No official build | Not in the current release plan |

Windows still needs code signing, a smoother SmartScreen experience, automatic updates, and deeper interaction with some agents. A small number of features, including free-text replies to Codex Desktop, are unavailable because of Windows client API limitations. Session monitoring and basic hook interactions still work.

## Local development

### Prerequisites

- macOS or Windows
- Node.js 20+ and pnpm
- Rust toolchain + Cargo
- Tauri CLI: `cargo tauri --version`
- Xcode Command Line Tools on macOS; Microsoft C++ Build Tools and WebView2 on Windows

### Start the project

```bash
git clone https://github.com/shirenchuang/agentbro.git
cd agentbro
pnpm install
pnpm tauri:dev
```

`pnpm tauri:dev` starts the Vite dev server on `http://localhost:1423` and opens the native AgentBro windows.

### Browser-only UI development

```bash
pnpm dev
```

Open:

- Island UI: `http://localhost:1423`
- Settings UI: `http://localhost:1423/#settings`

The browser development view includes the Claude Hook UI Lab for testing static island states such as permission requests, plan approval, questions, completion, compact mode, list mode, and detail mode.

### Common commands

```bash
pnpm test:run                                      # Run tests once
pnpm test                                          # Run tests in watch mode
pnpm lint                                          # ESLint
pnpm build                                         # Type-check and build frontend
cargo check --manifest-path src-tauri/Cargo.toml   # Check the Rust backend
pnpm tauri:build                                   # Build the macOS app / DMG
pnpm tauri:build:windows                           # Build Windows NSIS / MSI installers
./build.sh                                         # Build the universal macOS DMG
```

## Use with an agent

To see sessions in the island, follow [Try your first session](#try-your-first-session). To connect several CLIs at once, choose **Install All** under **Island → Integration**.

To manage several agents, open **Agent Management**, select an agent to install or update, then configure **Hooks**, **Skills**, **MCP**, or **Plugins** as needed. Start a new CLI session after changing hooks.

## Contributing

Issues and pull requests are welcome!

- Contributing guide: [CONTRIBUTING.en.md](CONTRIBUTING.en.md)
- Code of conduct: [CODE_OF_CONDUCT.md](CODE_OF_CONDUCT.md)
- AI agent collaboration guide: [AGENTS.md](AGENTS.md)
- Claude Code project config: [.claude/CLAUDE.md](.claude/CLAUDE.md)
- Community discussions: [GitHub Discussions](https://github.com/shirenchuang/agentbro/discussions)
- Starter tasks: [`good first issue`](https://github.com/shirenchuang/agentbro/issues?q=is%3Aissue%20is%3Aopen%20label%3A%22good%20first%20issue%22) / [`help wanted`](https://github.com/shirenchuang/agentbro/issues?q=is%3Aissue%20is%3Aopen%20label%3A%22help%20wanted%22)

Please target the `dev` branch. Run `pnpm lint && pnpm test:run && pnpm build && cargo check --manifest-path src-tauri/Cargo.toml` before submitting.

## Release

Release notes and signing requirements live in [`docs/release.md`](docs/release.md).

- Website: [www.agentbro.net](https://www.agentbro.net)
- China mirror: `https://agentbro.oss-cn-hangzhou.aliyuncs.com/AgentBro_latest_universal.dmg`
- GitHub releases: `https://github.com/shirenchuang/agentbro/releases`

## License

AgentBro source code is licensed under the [Apache License 2.0](LICENSE).

The AgentBro name, logo, app icon, website design, and other brand assets are not licensed with the source code. Modified builds and redistributions should use a different name to avoid confusion with the official project and follow [NOTICE](NOTICE) and [TRADEMARKS.md](TRADEMARKS.md).
