use super::{
    deepseek_harness::DeepSeekHarnessAdapter, hook_manager, workbuddy::WorkBuddyEdition,
    AgentAdapter,
};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::collections::{BTreeMap, BTreeSet};
use std::path::{Path, PathBuf};

pub(super) const MARKER_PREFIX: &str = "AgentBro managed integration";

#[derive(Clone, Copy)]
pub enum HookEntryTemplate {
    Plain,
    Matcher(&'static str),
}

#[derive(Clone, Copy)]
pub struct HookEventDescriptor {
    pub name: &'static str,
    pub template: HookEntryTemplate,
    pub timeout: Option<u64>,
}

#[derive(Clone, Copy)]
pub enum JsonHookEntry {
    CommandOnly,
    TypedCommand,
}

#[derive(Clone, Copy)]
pub enum InstallationKind {
    JsonHooks { entry: JsonHookEntry, nested: bool },
    AntigravityJsonHooks,
    ZcodeJsonHooks,
    YamlHooks,
    CursorSettings,
    KiroAgentFile,
    ExecutableHookFiles,
    PluginFile,
    PluginDirectory,
    DeepSeekHarnessPlugin,
    TomlHooks,
}

#[derive(Clone, Copy)]
pub struct AgentIntegrationProfile {
    pub id: &'static str,
    pub installation_kind: InstallationKind,
    pub configuration_path: &'static str,
    pub activation_path: Option<&'static str>,
    pub source: &'static str,
    pub extra_args: &'static [&'static str],
    pub events: &'static [HookEventDescriptor],
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct HookEventStatus {
    pub name: String,
    pub category: HookEventCategory,
    pub category_title: &'static str,
    pub category_subtitle: &'static str,
    pub timeout: Option<u64>,
    pub enabled: bool,
}

#[derive(Debug, Clone, Copy, Serialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum HookInstallHealth {
    Installed,
    NotInstalled,
    NeedsReinstall,
    SettingsCorrupted,
    Error,
}

impl HookInstallHealth {
    pub fn as_status_str(self) -> &'static str {
        match self {
            Self::Installed => "installed",
            Self::NotInstalled => "not_installed",
            Self::NeedsReinstall => "needs_reinstall",
            Self::SettingsCorrupted => "settings_corrupted",
            Self::Error => "error",
        }
    }

    pub fn is_present(self) -> bool {
        !matches!(self, Self::NotInstalled)
    }
}

#[derive(Debug, Clone, Copy, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub enum HookEventCategory {
    Approvals,
    Notifications,
    Lifecycle,
    Activity,
}

impl HookEventCategory {
    pub fn title(self) -> &'static str {
        match self {
            Self::Approvals => "审批",
            Self::Notifications => "通知",
            Self::Lifecycle => "生命周期",
            Self::Activity => "活动追踪",
        }
    }

    pub fn subtitle(self) -> &'static str {
        match self {
            Self::Approvals => "工具调用审批与权限请求，可能需要用户回应",
            Self::Notifications => "用户提示与通知事件",
            Self::Lifecycle => "会话开始/结束与子任务事件",
            Self::Activity => "工具完成、压缩等后台事件",
        }
    }

    pub fn for_event_name(name: &str) -> Self {
        match name {
            "PreToolUse" | "PermissionRequest" | "PermissionResult" | "PermissionDenied"
            | "pre_tool_use" | "preToolUse" | "permissionRequest" | "permissionResult"
            | "approval/request" => Self::Approvals,
            "Notification"
            | "UserPromptSubmit"
            | "user_prompt_submit"
            | "userPromptSubmit"
            | "userPromptSubmitted" => Self::Notifications,
            "SessionStart" | "SessionEnd" | "Stop" | "StopFailure" | "SubagentStart"
            | "SubagentStop" | "SubagentEnd" | "session_start" | "session_end" | "sessionStart"
            | "sessionEnd" | "agentSpawn" | "turn/start" | "turn/end" => Self::Lifecycle,
            _ => Self::Activity,
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
struct StoredHookSelections(BTreeMap<String, Vec<String>>);

pub const BASIC_AGENT_EVENTS: &[HookEventDescriptor] = &[
    plain_event("PreToolUse"),
    plain_event("PostToolUse"),
    plain_event("Notification"),
    plain_event("Stop"),
];

pub const ANTIGRAVITY_EVENTS: &[HookEventDescriptor] = &[
    matcher_event("PostToolUse", "*", None),
    plain_event("PreInvocation"),
    plain_event("PostInvocation"),
    plain_event("Stop"),
];

pub const SESSION_TOOL_EVENTS: &[HookEventDescriptor] = &[
    plain_event("SessionStart"),
    plain_event("PreToolUse"),
    plain_event("PostToolUse"),
    plain_event("Notification"),
    plain_event("Stop"),
];

pub const CODEBUDDY_EVENTS: &[HookEventDescriptor] = &[
    plain_event("PreToolUse"),
    plain_event("PostToolUse"),
    plain_event("SessionStart"),
    plain_event("SessionEnd"),
];

pub const GEMINI_EVENTS: &[HookEventDescriptor] = &[
    matcher_event("SessionStart", "*", None),
    matcher_event("SessionEnd", "*", None),
    matcher_event("BeforeTool", "*", Some(21_600)),
    matcher_event("AfterTool", "*", None),
    matcher_event("BeforeAgent", "*", None),
    matcher_event("AfterAgent", "*", None),
];

pub const COPILOT_EVENTS: &[HookEventDescriptor] = &[
    plain_event("agentStop"),
    plain_event("errorOccurred"),
    plain_event("notification"),
    plain_event("permissionRequest"),
    plain_event("postToolUseFailure"),
    plain_event("preCompact"),
    plain_event("preToolUse"),
    plain_event("sessionStart"),
    plain_event("sessionEnd"),
    plain_event("subagentStart"),
    plain_event("subagentStop"),
    plain_event("userPromptSubmitted"),
    plain_event("postToolUse"),
];

pub const CLINE_EVENTS: &[HookEventDescriptor] = &[
    HookEventDescriptor {
        name: "UserPromptSubmit",
        template: HookEntryTemplate::Plain,
        timeout: Some(5),
    },
    HookEventDescriptor {
        name: "PreToolUse",
        template: HookEntryTemplate::Plain,
        timeout: Some(5),
    },
    HookEventDescriptor {
        name: "PostToolUse",
        template: HookEntryTemplate::Plain,
        timeout: Some(5),
    },
    HookEventDescriptor {
        name: "TaskStart",
        template: HookEntryTemplate::Plain,
        timeout: Some(5),
    },
    HookEventDescriptor {
        name: "TaskResume",
        template: HookEntryTemplate::Plain,
        timeout: Some(5),
    },
    HookEventDescriptor {
        name: "TaskCancel",
        template: HookEntryTemplate::Plain,
        timeout: Some(5),
    },
    HookEventDescriptor {
        name: "TaskComplete",
        template: HookEntryTemplate::Plain,
        timeout: Some(5),
    },
    HookEventDescriptor {
        name: "PreCompact",
        template: HookEntryTemplate::Plain,
        timeout: Some(5),
    },
];

pub const SNAKE_SESSION_TOOL_EVENTS: &[HookEventDescriptor] = &[
    plain_event("pre_tool_use"),
    plain_event("post_tool_use"),
    plain_event("session_start"),
    plain_event("session_end"),
];

pub const OPENCODE_EVENTS: &[HookEventDescriptor] = &[
    plain_event("SessionStart"),
    plain_event("SessionEnd"),
    plain_event("UserPromptSubmit"),
    plain_event("PreToolUse"),
    plain_event("PostToolUse"),
    plain_event("PostToolUseFailure"),
    plain_event("PermissionRequest"),
    plain_event("Stop"),
    plain_event("SubagentStart"),
    plain_event("SubagentStop"),
    plain_event("ShellExecutionStart"),
    plain_event("ShellExecutionEnd"),
    plain_event("Error"),
    plain_event("TokenUsage"),
    plain_event("AgentThought"),
    plain_event("Notification"),
];

pub const HERMES_EVENTS: &[HookEventDescriptor] = &[
    plain_event("SessionStart"),
    plain_event("SessionEnd"),
    plain_event("UserPromptSubmit"),
    plain_event("PreToolUse"),
    plain_event("PostToolUse"),
    plain_event("PostToolUseFailure"),
    plain_event("Notification"),
    plain_event("Stop"),
];

pub const KIRO_EVENTS: &[HookEventDescriptor] = &[
    HookEventDescriptor {
        name: "agentSpawn",
        template: HookEntryTemplate::Plain,
        timeout: Some(10_000),
    },
    HookEventDescriptor {
        name: "userPromptSubmit",
        template: HookEntryTemplate::Plain,
        timeout: Some(10_000),
    },
    HookEventDescriptor {
        name: "preToolUse",
        template: HookEntryTemplate::Plain,
        timeout: Some(10_000),
    },
    HookEventDescriptor {
        name: "postToolUse",
        template: HookEntryTemplate::Plain,
        timeout: Some(10_000),
    },
    HookEventDescriptor {
        name: "stop",
        template: HookEntryTemplate::Plain,
        timeout: Some(10_000),
    },
];

pub const CLAUDE_CODE_EVENTS: &[HookEventDescriptor] = &[
    plain_event("UserPromptSubmit"),
    matcher_event("PreToolUse", "*", None),
    matcher_event("PostToolUse", "*", None),
    matcher_event("PostToolUseFailure", "*", None),
    matcher_event("PermissionRequest", "*", Some(21_600)),
    matcher_event("PermissionDenied", "*", None),
    matcher_event("Notification", "*", None),
    plain_event("Stop"),
    plain_event("SubagentStart"),
    plain_event("SubagentStop"),
    plain_event("SessionStart"),
    plain_event("SessionEnd"),
    plain_event("PreCompact"),
    plain_event("PostCompact"),
];

pub const CODEX_EVENTS: &[HookEventDescriptor] = &[
    HookEventDescriptor {
        name: "SessionStart",
        template: HookEntryTemplate::Plain,
        timeout: Some(5),
    },
    HookEventDescriptor {
        name: "UserPromptSubmit",
        template: HookEntryTemplate::Plain,
        timeout: Some(5),
    },
    HookEventDescriptor {
        name: "PreToolUse",
        template: HookEntryTemplate::Plain,
        timeout: Some(5),
    },
    HookEventDescriptor {
        name: "PostToolUse",
        template: HookEntryTemplate::Plain,
        timeout: Some(5),
    },
    HookEventDescriptor {
        name: "PostToolUseFailure",
        template: HookEntryTemplate::Plain,
        timeout: Some(5),
    },
    HookEventDescriptor {
        name: "PermissionRequest",
        template: HookEntryTemplate::Plain,
        timeout: Some(21_600),
    },
    HookEventDescriptor {
        name: "PermissionDenied",
        template: HookEntryTemplate::Plain,
        timeout: Some(5),
    },
    HookEventDescriptor {
        name: "Notification",
        template: HookEntryTemplate::Plain,
        timeout: Some(5),
    },
    HookEventDescriptor {
        name: "Stop",
        template: HookEntryTemplate::Plain,
        timeout: Some(5),
    },
    HookEventDescriptor {
        name: "SessionEnd",
        template: HookEntryTemplate::Plain,
        timeout: Some(5),
    },
];

pub const QWEN_EVENTS: &[HookEventDescriptor] = &[
    plain_event("UserPromptSubmit"),
    matcher_event("PreToolUse", "*", None),
    matcher_event("PostToolUse", "*", None),
    matcher_event("PostToolUseFailure", "*", None),
    matcher_event("PermissionRequest", "*", Some(21_600)),
    matcher_event("Notification", "*", None),
    plain_event("Stop"),
    plain_event("SessionStart"),
    plain_event("SessionEnd"),
    plain_event("PreCompact"),
    plain_event("SubagentStart"),
    plain_event("SubagentStop"),
];

// Hook events for Kimi CLI. Schema reference:
// https://www.kimi.com/code/docs/kimi-code-cli/customization/hooks.html
//
// Matcher rules per the official docs:
// - matcher is a REGEX string (not a glob); empty string = match everything.
// - `"*"` is invalid regex (quantifier without leading element) and would
//   trigger a parse error or silent no-match — never use it here.
// - PreToolUse / PostToolUse / PostToolUseFailure match against tool name.
// - SessionStart matches source (startup/resume), SessionEnd matches reason.
// - SubagentStart / SubagentStop match against agent name.
// - PreCompact / PostCompact match against trigger.
// - Notification matches sink name.
// - UserPromptSubmit and Stop do not use a matcher.
// - StopFailure matches error type.
//
// AgentBro registers all hooks with empty matcher (=match all) so events
// always reach the bridge; finer filtering happens in the parser.
pub const KIMI_EVENTS: &[HookEventDescriptor] = &[
    HookEventDescriptor {
        name: "UserPromptSubmit",
        template: HookEntryTemplate::Plain,
        timeout: None,
    },
    HookEventDescriptor {
        name: "PreToolUse",
        template: HookEntryTemplate::Matcher(""),
        timeout: None,
    },
    HookEventDescriptor {
        name: "PostToolUse",
        template: HookEntryTemplate::Matcher(""),
        timeout: None,
    },
    HookEventDescriptor {
        name: "PostToolUseFailure",
        template: HookEntryTemplate::Matcher(""),
        timeout: None,
    },
    HookEventDescriptor {
        name: "PermissionRequest",
        template: HookEntryTemplate::Matcher(""),
        timeout: None,
    },
    HookEventDescriptor {
        name: "PermissionResult",
        template: HookEntryTemplate::Matcher(""),
        timeout: None,
    },
    HookEventDescriptor {
        name: "Notification",
        template: HookEntryTemplate::Matcher(""),
        timeout: None,
    },
    HookEventDescriptor {
        name: "Stop",
        template: HookEntryTemplate::Plain,
        timeout: None,
    },
    HookEventDescriptor {
        name: "StopFailure",
        template: HookEntryTemplate::Matcher(""),
        timeout: None,
    },
    HookEventDescriptor {
        name: "SessionStart",
        template: HookEntryTemplate::Plain,
        timeout: None,
    },
    HookEventDescriptor {
        name: "SessionEnd",
        template: HookEntryTemplate::Plain,
        timeout: None,
    },
    HookEventDescriptor {
        name: "SubagentStart",
        template: HookEntryTemplate::Matcher(""),
        timeout: None,
    },
    HookEventDescriptor {
        name: "SubagentStop",
        template: HookEntryTemplate::Matcher(""),
        timeout: None,
    },
    HookEventDescriptor {
        name: "PreCompact",
        template: HookEntryTemplate::Matcher(""),
        timeout: None,
    },
    HookEventDescriptor {
        name: "PostCompact",
        template: HookEntryTemplate::Matcher(""),
        timeout: None,
    },
    HookEventDescriptor {
        name: "Interrupt",
        template: HookEntryTemplate::Plain,
        timeout: None,
    },
];

pub const QODER_EVENTS: &[HookEventDescriptor] = &[
    plain_event("UserPromptSubmit"),
    matcher_event("PreToolUse", "*", None),
    matcher_event("PostToolUse", "*", None),
    matcher_event("PostToolUseFailure", "*", None),
    matcher_event("PermissionRequest", "*", None),
    matcher_event("Notification", "*", None),
    plain_event("Stop"),
    plain_event("SessionStart"),
    plain_event("SessionEnd"),
    plain_event("PreCompact"),
    plain_event("SubagentStart"),
    plain_event("SubagentStop"),
];

pub const WORKBUDDY_EVENTS: &[HookEventDescriptor] = &[
    matcher_event("PermissionRequest", "*", Some(21_600)),
    plain_event("UserPromptSubmit"),
    matcher_event("PreToolUse", "*", None),
    matcher_event("PostToolUse", "*", None),
    matcher_event("PostToolUseFailure", "*", None),
    matcher_event("PermissionDenied", "*", None),
    matcher_event("Notification", "*", None),
    plain_event("Stop"),
    plain_event("StopFailure"),
    plain_event("SessionStart"),
    plain_event("SessionEnd"),
    plain_event("PreCompact"),
    plain_event("PostCompact"),
    plain_event("SubagentStart"),
    plain_event("SubagentStop"),
];

pub const ZCODE_EVENTS: &[HookEventDescriptor] = &[
    plain_event("SessionStart"),
    plain_event("UserPromptSubmit"),
    plain_event("PreToolUse"),
    HookEventDescriptor {
        name: "PermissionRequest",
        template: HookEntryTemplate::Plain,
        timeout: Some(21_600),
    },
    plain_event("PostToolUse"),
    plain_event("PostToolUseFailure"),
    plain_event("Stop"),
];

const fn plain_event(name: &'static str) -> HookEventDescriptor {
    HookEventDescriptor {
        name,
        template: HookEntryTemplate::Plain,
        timeout: None,
    }
}

const fn matcher_event(
    name: &'static str,
    matcher: &'static str,
    timeout: Option<u64>,
) -> HookEventDescriptor {
    HookEventDescriptor {
        name,
        template: HookEntryTemplate::Matcher(matcher),
        timeout,
    }
}

pub fn claude_code_profile() -> AgentIntegrationProfile {
    AgentIntegrationProfile {
        id: "claude-code",
        installation_kind: InstallationKind::JsonHooks {
            entry: JsonHookEntry::TypedCommand,
            nested: true,
        },
        configuration_path: ".claude/settings.json",
        activation_path: None,
        source: "claude-code",
        extra_args: &[],
        events: CLAUDE_CODE_EVENTS,
    }
}

pub fn cline_profile() -> AgentIntegrationProfile {
    AgentIntegrationProfile {
        id: "cline",
        installation_kind: InstallationKind::ExecutableHookFiles,
        configuration_path: "Documents/Cline/Hooks",
        activation_path: None,
        source: "cline",
        extra_args: &[],
        events: CLINE_EVENTS,
    }
}

pub fn codex_profile() -> AgentIntegrationProfile {
    AgentIntegrationProfile {
        id: "codex",
        installation_kind: InstallationKind::JsonHooks {
            entry: JsonHookEntry::TypedCommand,
            nested: true,
        },
        configuration_path: ".codex/hooks.json",
        activation_path: Some(".codex/config.toml"),
        source: "codex",
        extra_args: &[],
        events: CODEX_EVENTS,
    }
}

pub fn antigravity_profile() -> AgentIntegrationProfile {
    AgentIntegrationProfile {
        id: "antigravity",
        installation_kind: InstallationKind::AntigravityJsonHooks,
        configuration_path: ".gemini/config/hooks.json",
        activation_path: None,
        source: "antigravity",
        extra_args: &[],
        events: ANTIGRAVITY_EVENTS,
    }
}

pub fn remove_legacy_antigravity_hooks_at(path: &Path) -> Result<(), Box<dyn std::error::Error>> {
    if !path.exists() {
        return Ok(());
    }
    let profile = json_profile(
        "antigravity",
        ".antigravity/settings.json",
        BASIC_AGENT_EVENTS,
    );
    let mut settings = read_json_config_for_update(path)?;
    let original = settings.clone();
    strip_json_hooks_for_profile(&mut settings, &profile);
    if settings != original {
        hook_manager::write_json_config(path, &settings)?;
    }
    Ok(())
}

pub fn codebuddy_profile() -> AgentIntegrationProfile {
    json_profile("codebuddy", ".codebuddy/settings.json", CODEBUDDY_EVENTS)
}

pub fn codebuddycn_profile() -> AgentIntegrationProfile {
    json_profile_with_source(
        "codebuddycn",
        ".codybuddycn/settings.json",
        "codybuddycn",
        SESSION_TOOL_EVENTS,
    )
}

pub fn copilot_profile() -> AgentIntegrationProfile {
    command_only_json_profile(
        "copilot",
        ".config/github-copilot/hooks.json",
        COPILOT_EVENTS,
    )
}

pub fn cursor_profile() -> AgentIntegrationProfile {
    AgentIntegrationProfile {
        id: "cursor",
        installation_kind: InstallationKind::CursorSettings,
        configuration_path: ".cursor/settings.json",
        activation_path: None,
        source: "cursor",
        extra_args: &[],
        events: &[],
    }
}

pub fn cursor_cli_profile() -> AgentIntegrationProfile {
    json_profile("cursor-cli", ".cursor/settings.json", BASIC_AGENT_EVENTS)
}

pub fn droid_profile() -> AgentIntegrationProfile {
    json_profile("droid", ".factory/settings.json", BASIC_AGENT_EVENTS)
}

pub fn gemini_profile() -> AgentIntegrationProfile {
    AgentIntegrationProfile {
        id: "gemini",
        installation_kind: InstallationKind::JsonHooks {
            entry: JsonHookEntry::TypedCommand,
            nested: true,
        },
        configuration_path: ".gemini/settings.json",
        activation_path: None,
        source: "gemini",
        extra_args: &[],
        events: GEMINI_EVENTS,
    }
}

pub fn kiro_profile() -> AgentIntegrationProfile {
    AgentIntegrationProfile {
        id: "kiro",
        installation_kind: InstallationKind::KiroAgentFile,
        configuration_path: ".kiro/agents/agentbro.json",
        activation_path: None,
        source: "kiro",
        extra_args: &[],
        events: KIRO_EVENTS,
    }
}

pub fn pi_profile() -> AgentIntegrationProfile {
    json_profile("pi", ".pi/hooks.json", BASIC_AGENT_EVENTS)
}

pub fn qoder_profile() -> AgentIntegrationProfile {
    AgentIntegrationProfile {
        id: "qoder",
        installation_kind: InstallationKind::JsonHooks {
            entry: JsonHookEntry::TypedCommand,
            nested: true,
        },
        configuration_path: ".qoder/settings.json",
        activation_path: None,
        source: "qoder",
        extra_args: &[],
        events: QODER_EVENTS,
    }
}

pub fn qoder_cli_profile() -> AgentIntegrationProfile {
    AgentIntegrationProfile {
        id: "qoder-cli",
        source: "qoder-cli",
        ..qoder_desktop_profile()
    }
}

const QODER_DESKTOP_AND_CLI_EVENTS: &[HookEventDescriptor] = &[
    plain_event("SessionStart"),
    plain_event("UserPromptSubmit"),
    matcher_event("PreToolUse", "*", None),
    matcher_event("PostToolUse", "*", None),
    matcher_event("PostToolUseFailure", "*", None),
    matcher_event("PermissionRequest", "*", Some(600)),
    matcher_event("PermissionDenied", "*", None),
    matcher_event("Notification", "*", None),
    plain_event("Stop"),
    plain_event("StopFailure"),
    plain_event("SessionEnd"),
    plain_event("PreCompact"),
    plain_event("PostCompact"),
    plain_event("SubagentStart"),
    plain_event("SubagentStop"),
];

pub fn qoder_desktop_profile() -> AgentIntegrationProfile {
    AgentIntegrationProfile {
        id: "qoder-desktop",
        source: "qoder-desktop",
        events: QODER_DESKTOP_AND_CLI_EVENTS,
        ..qoder_profile()
    }
}

pub fn qwen_profile() -> AgentIntegrationProfile {
    AgentIntegrationProfile {
        id: "qwen",
        installation_kind: InstallationKind::JsonHooks {
            entry: JsonHookEntry::TypedCommand,
            nested: true,
        },
        configuration_path: ".qwen/settings.json",
        activation_path: None,
        source: "qwen",
        extra_args: &[],
        events: QWEN_EVENTS,
    }
}

pub fn stepfun_profile() -> AgentIntegrationProfile {
    json_profile("stepfun", ".stepfun/settings.json", BASIC_AGENT_EVENTS)
}

pub(super) fn workbuddy_profile(edition: WorkBuddyEdition) -> AgentIntegrationProfile {
    let (configuration_path, events) = match edition {
        WorkBuddyEdition::China => (".workbuddy/settings.json", WORKBUDDY_EVENTS),
        // The international desktop client handles confirmations in its own window.
        WorkBuddyEdition::Global => (".workbuddy-ai/settings.json", &WORKBUDDY_EVENTS[1..]),
    };
    AgentIntegrationProfile {
        id: edition.id(),
        installation_kind: InstallationKind::JsonHooks {
            entry: JsonHookEntry::TypedCommand,
            nested: true,
        },
        configuration_path,
        activation_path: None,
        source: edition.id(),
        extra_args: &[],
        events,
    }
}

pub fn zcode_profile() -> AgentIntegrationProfile {
    AgentIntegrationProfile {
        id: "zcode",
        installation_kind: InstallationKind::ZcodeJsonHooks,
        configuration_path: ".zcode/cli/config.json",
        activation_path: None,
        source: "zcode",
        extra_args: &[],
        events: ZCODE_EVENTS,
    }
}

fn json_profile(
    id: &'static str,
    configuration_path: &'static str,
    events: &'static [HookEventDescriptor],
) -> AgentIntegrationProfile {
    AgentIntegrationProfile {
        id,
        installation_kind: InstallationKind::JsonHooks {
            entry: JsonHookEntry::TypedCommand,
            nested: false,
        },
        configuration_path,
        activation_path: None,
        source: id,
        extra_args: &[],
        events,
    }
}

fn json_profile_with_source(
    id: &'static str,
    configuration_path: &'static str,
    source: &'static str,
    events: &'static [HookEventDescriptor],
) -> AgentIntegrationProfile {
    AgentIntegrationProfile {
        id,
        installation_kind: InstallationKind::JsonHooks {
            entry: JsonHookEntry::TypedCommand,
            nested: false,
        },
        configuration_path,
        activation_path: None,
        source,
        extra_args: &[],
        events,
    }
}

fn command_only_json_profile(
    id: &'static str,
    configuration_path: &'static str,
    events: &'static [HookEventDescriptor],
) -> AgentIntegrationProfile {
    AgentIntegrationProfile {
        id,
        installation_kind: InstallationKind::JsonHooks {
            entry: JsonHookEntry::CommandOnly,
            nested: false,
        },
        configuration_path,
        activation_path: None,
        source: id,
        extra_args: &[],
        events,
    }
}

pub fn hermes_profile() -> AgentIntegrationProfile {
    AgentIntegrationProfile {
        id: "hermes",
        installation_kind: InstallationKind::PluginDirectory,
        configuration_path: ".hermes/plugins/agentbro",
        activation_path: None,
        source: "hermes",
        extra_args: &[],
        events: HERMES_EVENTS,
    }
}

pub fn opencode_profile() -> AgentIntegrationProfile {
    AgentIntegrationProfile {
        id: "opencode",
        installation_kind: InstallationKind::PluginFile,
        configuration_path: ".config/opencode/plugins/agentbro.js",
        activation_path: Some(".config/opencode/opencode.json"),
        source: "opencode",
        extra_args: &[],
        events: OPENCODE_EVENTS,
    }
}

pub fn kimi_profile() -> AgentIntegrationProfile {
    AgentIntegrationProfile {
        id: "kimi",
        installation_kind: InstallationKind::TomlHooks,
        configuration_path: ".kimi-code/config.toml",
        activation_path: None,
        source: "kimi",
        extra_args: &[],
        events: KIMI_EVENTS,
    }
}

pub fn deepseek_profile() -> AgentIntegrationProfile {
    AgentIntegrationProfile {
        id: "deepseek",
        installation_kind: InstallationKind::TomlHooks,
        configuration_path: ".deepseek/config.toml",
        activation_path: None,
        source: "deepseek",
        extra_args: &[],
        events: KIMI_EVENTS,
    }
}

fn deepseek_harness_profile() -> AgentIntegrationProfile {
    const EVENTS: &[HookEventDescriptor] = &[
        plain_event("turn/start"),
        plain_event("turn/end"),
        plain_event("approval/request"),
    ];
    AgentIntegrationProfile {
        id: "deepseek-harness",
        installation_kind: InstallationKind::DeepSeekHarnessPlugin,
        configuration_path: ".dsh/profiles/desktop/package.json",
        activation_path: None,
        source: "deepseek-harness",
        extra_args: &[],
        events: EVENTS,
    }
}

pub fn configuration_url(profile: &AgentIntegrationProfile) -> PathBuf {
    match profile.id {
        "claude-code" => crate::agents::claude_code::default_config_root().join("settings.json"),
        "kimi" => crate::skills::agent_paths::kimi_code_home().join("config.toml"),
        "qoder-cli" => crate::skills::agent_paths::qoder_cli_home().join("settings.json"),
        "opencode" => crate::skills::agent_paths::opencode_config_dir()
            .join("plugins")
            .join("agentbro.js"),
        "deepseek-harness" => DeepSeekHarnessAdapter::profile().join("package.json"),
        _ => resolve_home_path(profile.configuration_path),
    }
}

pub fn activation_url(profile: &AgentIntegrationProfile) -> Option<PathBuf> {
    if matches!(profile.installation_kind, InstallationKind::PluginFile) {
        return plugin_activation_path(profile, &configuration_url(profile));
    }
    profile.activation_path.map(resolve_home_path)
}

pub fn profile_for_agent(id: &str) -> Option<AgentIntegrationProfile> {
    match id {
        "claude-code" => Some(claude_code_profile()),
        "cline" => Some(cline_profile()),
        "codex" => Some(codex_profile()),
        "antigravity" => Some(antigravity_profile()),
        #[cfg(target_os = "macos")]
        "gemini-desktop" => Some(antigravity_profile()),
        "codebuddy" => Some(codebuddy_profile()),
        "codebuddycn" | "codybuddycn" => Some(codebuddycn_profile()),
        "copilot" => Some(copilot_profile()),
        "cursor" => Some(cursor_profile()),
        "cursor-cli" => Some(cursor_cli_profile()),
        "deepseek" => Some(deepseek_profile()),
        "deepseek-harness" => Some(deepseek_harness_profile()),
        "droid" | "factory-droid" => Some(droid_profile()),
        "gemini" => Some(gemini_profile()),
        "hermes" => Some(hermes_profile()),
        "kiro" => Some(kiro_profile()),
        "kimi" => Some(kimi_profile()),
        "opencode" => Some(opencode_profile()),
        "pi" => Some(pi_profile()),
        "qoder" => Some(qoder_profile()),
        "qoder-cli" => Some(qoder_cli_profile()),
        "qoder-desktop" => Some(qoder_desktop_profile()),
        "qwen" => Some(qwen_profile()),
        "stepfun" => Some(stepfun_profile()),
        "workbuddy" => Some(workbuddy_profile(WorkBuddyEdition::China)),
        "workbuddy-ai" => Some(workbuddy_profile(WorkBuddyEdition::Global)),
        "zcode" => Some(zcode_profile()),
        _ => None,
    }
}

pub fn supports_event_selection(profile: &AgentIntegrationProfile) -> bool {
    !profile.events.is_empty() && !uses_desktop_plugin(profile)
}

pub fn uses_desktop_plugin(profile: &AgentIntegrationProfile) -> bool {
    matches!(
        profile.installation_kind,
        InstallationKind::DeepSeekHarnessPlugin
    )
}

pub fn event_statuses(profile: &AgentIntegrationProfile) -> Vec<HookEventStatus> {
    let enabled = selected_event_name_set(profile);
    profile
        .events
        .iter()
        .map(|event| {
            let category = HookEventCategory::for_event_name(event.name);
            HookEventStatus {
                name: event.name.to_string(),
                category,
                category_title: category.title(),
                category_subtitle: category.subtitle(),
                timeout: event.timeout,
                enabled: enabled.contains(event.name),
            }
        })
        .collect()
}

pub fn selected_event_names(profile: &AgentIntegrationProfile) -> Vec<String> {
    selected_event_name_set(profile).into_iter().collect()
}

pub fn effective_event_descriptors(profile: &AgentIntegrationProfile) -> Vec<HookEventDescriptor> {
    effective_events(profile)
}

pub fn save_event_selection(
    profile: &AgentIntegrationProfile,
    enabled_event_names: &[String],
) -> Result<Vec<String>, Box<dyn std::error::Error>> {
    if !supports_event_selection(profile) {
        return Ok(Vec::new());
    }

    let valid_names: BTreeSet<&str> = profile.events.iter().map(|event| event.name).collect();
    let filtered: Vec<String> = enabled_event_names
        .iter()
        .filter(|name| valid_names.contains(name.as_str()))
        .cloned()
        .collect::<BTreeSet<_>>()
        .into_iter()
        .collect();

    if filtered.is_empty() {
        return Err("At least one hook event must be enabled".into());
    }

    let path = hook_selection_path();
    let mut stored = load_stored_hook_selections().0;
    stored.insert(profile.id.to_string(), filtered.clone());

    if let Some(parent) = path.parent() {
        std::fs::create_dir_all(parent)?;
    }
    std::fs::write(
        path,
        serde_json::to_string_pretty(&StoredHookSelections(stored))?,
    )?;
    Ok(filtered)
}

pub fn install(profile: &AgentIntegrationProfile) -> Result<(), Box<dyn std::error::Error>> {
    install_at(profile, &configuration_url(profile))
}

pub fn install_at(
    profile: &AgentIntegrationProfile,
    path: &Path,
) -> Result<(), Box<dyn std::error::Error>> {
    if !uses_desktop_plugin(profile) {
        hook_manager::ensure_bridge_binary()?;
    }
    match profile.installation_kind {
        InstallationKind::JsonHooks { nested: true, .. } => {
            let command = managed_bridge_command(profile)?;
            update_nested_json_hooks(profile, path, &command)?;
        }
        InstallationKind::JsonHooks { nested: false, .. } => {
            let command = managed_bridge_command(profile)?;
            update_json_hooks(profile, path, &command, true)?;
        }
        InstallationKind::AntigravityJsonHooks => {
            let command = managed_bridge_command(profile)?;
            update_antigravity_json_hooks(profile, path, &command)?;
        }
        InstallationKind::ZcodeJsonHooks => {
            let command = managed_bridge_command(profile)?;
            update_zcode_json_hooks(profile, path, &command)?;
        }
        InstallationKind::YamlHooks => {
            update_yaml_hooks(profile, path)?;
        }
        InstallationKind::CursorSettings => {
            update_cursor_settings(profile, path)?;
        }
        InstallationKind::KiroAgentFile => {
            write_kiro_agent_file(profile, path)?;
        }
        InstallationKind::ExecutableHookFiles => {
            write_executable_hook_files(profile, path)?;
        }
        InstallationKind::PluginFile => {
            update_plugin_file(profile, path, Some(&opencode_plugin_source(profile)?))?;
        }
        InstallationKind::PluginDirectory => {
            write_plugin_directory(profile, path)?;
        }
        InstallationKind::DeepSeekHarnessPlugin => {
            if path != configuration_url(profile) {
                return Err("DeepSeek Harness requires the desktop profile".into());
            }
            DeepSeekHarnessAdapter::new().install_hooks()?;
        }
        InstallationKind::TomlHooks => {
            update_toml_hooks(profile, path, || managed_bridge_command(profile))?;
        }
    }
    Ok(())
}

fn install_at_labeled(
    profile: &AgentIntegrationProfile,
    path: &Path,
    engine_label: Option<&str>,
    config_root: Option<&str>,
) -> Result<(), Box<dyn std::error::Error>> {
    hook_manager::ensure_bridge_binary()?;
    let command = managed_bridge_command_labeled(profile, engine_label, config_root)?;
    match profile.installation_kind {
        InstallationKind::JsonHooks { nested: true, .. } => {
            update_nested_json_hooks(profile, path, &command)?;
        }
        InstallationKind::JsonHooks { nested: false, .. } => {
            update_json_hooks(profile, path, &command, false)?;
        }
        InstallationKind::AntigravityJsonHooks => {
            update_antigravity_json_hooks(profile, path, &command)?;
        }
        InstallationKind::ZcodeJsonHooks => {
            update_zcode_json_hooks(profile, path, &command)?;
        }
        _ => {
            install_at(profile, path)?;
        }
    }
    Ok(())
}

pub fn install_custom_at(
    profile: &AgentIntegrationProfile,
    base_directory: &Path,
) -> Result<PathBuf, Box<dyn std::error::Error>> {
    install_custom_at_labeled(profile, base_directory, None, None)
}

pub fn install_custom_at_labeled(
    profile: &AgentIntegrationProfile,
    base_directory: &Path,
    engine_label: Option<&str>,
    config_root: Option<&str>,
) -> Result<PathBuf, Box<dyn std::error::Error>> {
    let target = custom_installation_path(profile, base_directory);
    let has_label = engine_label.is_some() || config_root.is_some();
    if matches!(profile.installation_kind, InstallationKind::PluginFile) {
        hook_manager::ensure_bridge_binary()?;
        let source = opencode_plugin_source_labeled(profile, engine_label, config_root)?;
        update_plugin_file(profile, &target, Some(&source))?;
    } else if has_label {
        install_at_labeled(profile, &target, engine_label, config_root)?;
    } else {
        install_at(profile, &target)?;
    }
    Ok(target)
}

pub fn custom_installation_path(
    profile: &AgentIntegrationProfile,
    base_directory: &Path,
) -> PathBuf {
    let file_name = Path::new(profile.configuration_path)
        .file_name()
        .map(|name| name.to_owned())
        .unwrap_or_else(|| std::ffi::OsString::from(profile.id));

    match profile.installation_kind {
        InstallationKind::PluginDirectory => {
            if base_directory
                .file_name()
                .and_then(|name| name.to_str())
                .is_some_and(|name| name == ".hermes")
            {
                return base_directory.join("plugins").join(file_name);
            }
            if base_directory
                .file_name()
                .and_then(|name| name.to_str())
                .is_some_and(|name| name == "plugins")
            {
                return base_directory.join(file_name);
            }
            base_directory.join(file_name)
        }
        _ => base_directory.join(file_name),
    }
}

fn custom_activation_path(
    profile: &AgentIntegrationProfile,
    base_directory: &Path,
) -> Option<PathBuf> {
    profile.activation_path?;
    if matches!(profile.installation_kind, InstallationKind::PluginFile) {
        let activation_file = Path::new(profile.activation_path?).file_name()?.to_owned();
        if base_directory
            .file_name()
            .and_then(|name| name.to_str())
            .is_some_and(|name| name == "plugins")
        {
            return base_directory
                .parent()
                .map(|parent| parent.join(activation_file));
        }
        return Some(base_directory.join(activation_file));
    }
    None
}

fn plugin_activation_path(profile: &AgentIntegrationProfile, path: &Path) -> Option<PathBuf> {
    custom_activation_path(profile, path.parent()?)
}

pub fn uninstall(profile: &AgentIntegrationProfile) -> Result<(), Box<dyn std::error::Error>> {
    uninstall_at(profile, &configuration_url(profile))
}

pub fn uninstall_at(
    profile: &AgentIntegrationProfile,
    path: &Path,
) -> Result<(), Box<dyn std::error::Error>> {
    match profile.installation_kind {
        InstallationKind::JsonHooks { .. } => {
            remove_json_hooks(profile, path)?;
        }
        InstallationKind::AntigravityJsonHooks => {
            remove_antigravity_json_hooks(profile, path)?;
        }
        InstallationKind::ZcodeJsonHooks => {
            remove_zcode_json_hooks(profile, path)?;
        }
        InstallationKind::YamlHooks => {
            hook_manager::remove_hooks_yaml(path)?;
        }
        InstallationKind::CursorSettings => {
            remove_cursor_settings(path)?;
        }
        InstallationKind::KiroAgentFile => {
            if path.exists() {
                std::fs::remove_file(path)?;
            }
        }
        InstallationKind::ExecutableHookFiles => {
            remove_executable_hook_files(profile, path)?;
        }
        InstallationKind::PluginFile => {
            update_plugin_file(profile, path, None)?;
        }
        InstallationKind::PluginDirectory => {
            if contains_marker(path, profile) {
                let _ = std::fs::remove_dir_all(path);
            }
        }
        InstallationKind::DeepSeekHarnessPlugin => {
            if path != configuration_url(profile) {
                return Err("DeepSeek Harness requires the desktop profile".into());
            }
            DeepSeekHarnessAdapter::new().remove_hooks()?;
        }
        InstallationKind::TomlHooks => {
            remove_toml_hooks(path)?;
        }
    }
    Ok(())
}

pub fn is_installed(profile: &AgentIntegrationProfile) -> bool {
    is_installed_at(profile, &configuration_url(profile))
}

pub fn is_installed_at(profile: &AgentIntegrationProfile, path: &Path) -> bool {
    match profile.installation_kind {
        InstallationKind::JsonHooks { .. }
            if matches!(profile.id, "qoder" | "qoder-cli" | "qoder-desktop") =>
        {
            read_json_health(path)
                .is_ok_and(|settings| json_hook_contains_profile(&settings, profile))
        }
        InstallationKind::JsonHooks { .. }
        | InstallationKind::YamlHooks
        | InstallationKind::KiroAgentFile => hook_manager::has_agentbro_hooks(path),
        InstallationKind::AntigravityJsonHooks => {
            antigravity_json_hooks_contain_profile(profile, path)
        }
        InstallationKind::ZcodeJsonHooks => zcode_json_hooks_contain_profile(profile, path),
        InstallationKind::ExecutableHookFiles => executable_hook_files_installed(profile, path),
        InstallationKind::CursorSettings => cursor_settings_enabled(path),
        InstallationKind::PluginFile => {
            let has_plugin = contains_marker(path, profile);
            let enabled = plugin_activation_path(profile, path)
                .map(|activation_path| is_plugin_enabled(&activation_path, path).unwrap_or(false))
                .unwrap_or(true);
            has_plugin && enabled
        }
        InstallationKind::PluginDirectory => contains_marker(path, profile),
        InstallationKind::DeepSeekHarnessPlugin => DeepSeekHarnessAdapter::plugin_enabled(path),
        InstallationKind::TomlHooks => std::fs::read_to_string(path)
            .map(|content| super::toml_hooks::contains_managed(&content))
            .unwrap_or(false),
    }
}

pub fn install_health(profile: &AgentIntegrationProfile, path: &Path) -> HookInstallHealth {
    match profile.installation_kind {
        InstallationKind::JsonHooks { nested, .. } => json_hooks_health(profile, path, nested),
        _ if !path.exists() => HookInstallHealth::NotInstalled,
        InstallationKind::AntigravityJsonHooks => antigravity_json_hooks_health(profile, path),
        InstallationKind::ZcodeJsonHooks => zcode_json_hooks_health(profile, path),
        InstallationKind::YamlHooks | InstallationKind::TomlHooks => {
            text_hooks_health(profile, path)
        }
        InstallationKind::CursorSettings => cursor_settings_health(profile, path),
        InstallationKind::KiroAgentFile => kiro_agent_file_health(profile, path),
        InstallationKind::ExecutableHookFiles => executable_hook_files_health(profile, path),
        InstallationKind::PluginFile => plugin_file_health(profile, path),
        InstallationKind::PluginDirectory => plugin_directory_health(profile, path),
        InstallationKind::DeepSeekHarnessPlugin => DeepSeekHarnessAdapter::plugin_health(path),
    }
}

pub fn install_health_for_profile(profile: &AgentIntegrationProfile) -> HookInstallHealth {
    install_health(profile, &configuration_url(profile))
}

fn expected_command(profile: &AgentIntegrationProfile) -> Result<String, HookInstallHealth> {
    managed_bridge_command(profile).map_err(|_| HookInstallHealth::Error)
}

fn agentbro_command_is_current(profile: &AgentIntegrationProfile, command: &str) -> bool {
    if !is_agentbro_command(command) {
        return false;
    }

    let bridge = hook_manager::bridge_binary_path();
    let bridge_path = bridge_path_for_command(profile, &bridge);
    if !command.contains(&bridge_path) {
        return false;
    }

    if hook_manager::endpoint_env_assignments()
        .iter()
        .any(|assignment| !command.contains(assignment))
    {
        return false;
    }

    profile.id == "claude-code" || command_source_matches(command, profile.source)
}

fn command_source_matches(command: &str, source: &str) -> bool {
    let mut previous_was_source = false;
    for token in command.split_whitespace() {
        let token = shell_token_value(token);
        if previous_was_source {
            if token == source {
                return true;
            }
            previous_was_source = false;
        }

        if token == "--source" {
            previous_was_source = true;
            continue;
        }

        if let Some(value) = token.strip_prefix("--source=") {
            if shell_token_value(value) == source {
                return true;
            }
        }
    }
    false
}

fn shell_token_value(token: &str) -> &str {
    token.trim_matches(|c| c == '\'' || c == '"')
}

fn bridge_health() -> Option<HookInstallHealth> {
    if hook_manager::bridge_binary_is_current() {
        return None;
    }
    if hook_manager::ensure_bridge_binary().is_ok() && hook_manager::bridge_binary_is_current() {
        return None;
    }
    Some(HookInstallHealth::NeedsReinstall)
}

fn read_json_health(path: &Path) -> Result<Value, HookInstallHealth> {
    let content =
        std::fs::read_to_string(path).map_err(|_| HookInstallHealth::SettingsCorrupted)?;
    serde_json::from_str(&content).map_err(|_| HookInstallHealth::SettingsCorrupted)
}

fn json_hooks_health(
    profile: &AgentIntegrationProfile,
    path: &Path,
    nested: bool,
) -> HookInstallHealth {
    let settings = match read_json_hook_settings(profile, path) {
        Ok(value) => value,
        Err(_) => return HookInstallHealth::SettingsCorrupted,
    };
    let Some(hooks) = settings.get("hooks").and_then(Value::as_object) else {
        return if json_hook_contains_profile(&settings, profile) {
            HookInstallHealth::SettingsCorrupted
        } else {
            HookInstallHealth::NotInstalled
        };
    };

    if !json_hook_contains_profile(&settings, profile) {
        return HookInstallHealth::NotInstalled;
    }
    if profile.id == "qoder-cli"
        && hooks
            .values()
            .filter_map(Value::as_array)
            .flatten()
            .any(|entry| {
                entry
                    .get("command")
                    .and_then(Value::as_str)
                    .is_some_and(|command| agentbro_command_matches_profile(profile, command))
            })
    {
        return HookInstallHealth::NeedsReinstall;
    }
    if let Some(status) = bridge_health() {
        return status;
    }

    if effective_events(profile)
        .iter()
        .any(|event| !json_event_has_current_profile_command(hooks, profile, event))
    {
        return HookInstallHealth::NeedsReinstall;
    }

    let mut commands = Vec::new();
    collect_json_agentbro_commands(&settings, &mut commands);
    if commands
        .iter()
        .any(|candidate| agentbro_command_is_current(profile, candidate))
    {
        return HookInstallHealth::Installed;
    }

    if nested
        && hooks.values().any(|entries| {
            entries.as_array().is_some_and(|entries| {
                entries.iter().any(|entry| {
                    json_hook_contains_profile(entry, profile)
                        && entry.get("hooks").and_then(Value::as_array).is_none()
                })
            })
        })
    {
        return HookInstallHealth::SettingsCorrupted;
    }

    HookInstallHealth::NeedsReinstall
}

fn json_event_has_current_profile_command(
    hooks: &serde_json::Map<String, Value>,
    profile: &AgentIntegrationProfile,
    event: &HookEventDescriptor,
) -> bool {
    let Some(entries) = hooks.get(event.name) else {
        return false;
    };
    let mut commands = Vec::new();
    collect_json_agentbro_commands(entries, &mut commands);
    commands
        .iter()
        .any(|candidate| agentbro_event_command_is_current(profile, event, candidate))
}

fn agentbro_event_command_is_current(
    profile: &AgentIntegrationProfile,
    event: &HookEventDescriptor,
    command: &str,
) -> bool {
    if !agentbro_command_is_current(profile, command) {
        return false;
    }

    if matches!(
        profile.installation_kind,
        InstallationKind::JsonHooks {
            entry: JsonHookEntry::CommandOnly,
            ..
        } | InstallationKind::AntigravityJsonHooks
    ) {
        command_event_matches(command, event.name)
    } else {
        true
    }
}

fn command_event_matches(command: &str, event: &str) -> bool {
    let mut previous_was_event = false;
    for token in command.split_whitespace() {
        let token = shell_token_value(token);
        if previous_was_event {
            if token == event {
                return true;
            }
            previous_was_event = false;
        }

        if token == "--event" {
            previous_was_event = true;
            continue;
        }

        if let Some(value) = token.strip_prefix("--event=") {
            if shell_token_value(value) == event {
                return true;
            }
        }
    }
    false
}

fn collect_json_agentbro_commands(value: &Value, commands: &mut Vec<String>) {
    match value {
        Value::Array(entries) => {
            for entry in entries {
                collect_json_agentbro_commands(entry, commands);
            }
        }
        Value::Object(object) => {
            if let Some(command) = object.get("command").and_then(Value::as_str) {
                if is_agentbro_command(command) {
                    commands.push(command.to_string());
                }
            }
            for (key, child) in object {
                if key != "command" {
                    collect_json_agentbro_commands(child, commands);
                }
            }
        }
        _ => {}
    }
}

fn text_hooks_health(profile: &AgentIntegrationProfile, path: &Path) -> HookInstallHealth {
    let content = match std::fs::read_to_string(path) {
        Ok(content) => content,
        Err(_) => return HookInstallHealth::SettingsCorrupted,
    };
    let marker = marker(profile);
    if !content.contains(&marker) && !content.contains("agentbro-bridge") {
        return HookInstallHealth::NotInstalled;
    }
    if let Some(status) = bridge_health() {
        return status;
    }

    let command = match expected_command(profile) {
        Ok(command) => command,
        Err(status) => return status,
    };
    if !content.contains(&command) {
        return HookInstallHealth::NeedsReinstall;
    }
    if effective_events(profile)
        .iter()
        .any(|event| !content.contains(event.name))
    {
        return HookInstallHealth::NeedsReinstall;
    }

    HookInstallHealth::Installed
}

fn cursor_settings_health(profile: &AgentIntegrationProfile, path: &Path) -> HookInstallHealth {
    let settings = match read_json_health(path) {
        Ok(value) => value,
        Err(status) => return status,
    };
    let Some(hooks) = settings.get("agentBroHooks") else {
        return HookInstallHealth::NotInstalled;
    };
    if !hooks
        .get("enabled")
        .and_then(Value::as_bool)
        .unwrap_or(false)
    {
        return HookInstallHealth::NotInstalled;
    }
    if let Some(status) = bridge_health() {
        return status;
    }
    let command = match expected_command(profile) {
        Ok(command) => command,
        Err(status) => return status,
    };
    match hooks.get("command").and_then(Value::as_str) {
        Some(candidate) if candidate == command => HookInstallHealth::Installed,
        Some(_) => HookInstallHealth::NeedsReinstall,
        None => HookInstallHealth::SettingsCorrupted,
    }
}

fn kiro_agent_file_health(profile: &AgentIntegrationProfile, path: &Path) -> HookInstallHealth {
    let settings = match read_json_health(path) {
        Ok(value) => value,
        Err(status) => return status,
    };
    if settings
        .get("_agentbro")
        .and_then(Value::as_str)
        .is_none_or(|value| value != marker(profile))
    {
        return HookInstallHealth::NotInstalled;
    }
    if let Some(status) = bridge_health() {
        return status;
    }

    let Some(hooks) = settings.get("hooks").and_then(Value::as_object) else {
        return HookInstallHealth::SettingsCorrupted;
    };
    let command = match expected_command(profile) {
        Ok(command) => command,
        Err(status) => return status,
    };
    for event in effective_events(profile) {
        let Some(candidate) = hooks
            .get(event.name)
            .and_then(|hook| hook.get("command"))
            .and_then(Value::as_str)
        else {
            return HookInstallHealth::NeedsReinstall;
        };
        if candidate != command {
            return HookInstallHealth::NeedsReinstall;
        }
    }

    HookInstallHealth::Installed
}

fn plugin_file_health(profile: &AgentIntegrationProfile, path: &Path) -> HookInstallHealth {
    let current = match std::fs::read_to_string(path) {
        Ok(content) => content,
        Err(_) => return HookInstallHealth::SettingsCorrupted,
    };
    if !current.contains(&marker(profile)) {
        return HookInstallHealth::NotInstalled;
    }
    if let Some(activation_path) = plugin_activation_path(profile, path) {
        match is_plugin_enabled(&activation_path, path) {
            Ok(true) => {}
            Ok(false) => return HookInstallHealth::NeedsReinstall,
            Err(_) => return HookInstallHealth::SettingsCorrupted,
        }
    }
    if let Some(status) = bridge_health() {
        return status;
    }
    match opencode_plugin_source(profile) {
        Ok(expected) if current == expected => HookInstallHealth::Installed,
        Ok(_) => HookInstallHealth::NeedsReinstall,
        Err(_) => HookInstallHealth::Error,
    }
}

fn plugin_directory_health(profile: &AgentIntegrationProfile, path: &Path) -> HookInstallHealth {
    if !path.is_dir() {
        return HookInstallHealth::NotInstalled;
    }
    if !contains_marker(path, profile) {
        return HookInstallHealth::NotInstalled;
    }
    if let Some(status) = bridge_health() {
        return status;
    }

    let expected_files = match hermes_plugin_files(profile) {
        Ok(files) => files,
        Err(_) => return HookInstallHealth::Error,
    };
    for (name, expected) in expected_files {
        match std::fs::read_to_string(path.join(name)) {
            Ok(current) if current == expected => {}
            Ok(_) => return HookInstallHealth::NeedsReinstall,
            Err(_) => return HookInstallHealth::NeedsReinstall,
        }
    }
    HookInstallHealth::Installed
}

pub fn managed_bridge_command(
    profile: &AgentIntegrationProfile,
) -> Result<String, Box<dyn std::error::Error>> {
    managed_bridge_command_labeled(profile, None, None)
}

pub fn managed_bridge_command_labeled(
    profile: &AgentIntegrationProfile,
    engine_label: Option<&str>,
    config_root: Option<&str>,
) -> Result<String, Box<dyn std::error::Error>> {
    if uses_desktop_plugin(profile) {
        return Err("DeepSeek Harness uses a desktop plugin".into());
    }
    let bridge = hook_manager::ensure_bridge_binary()?;
    Ok(bridge_command_for(
        profile,
        &bridge,
        engine_label,
        config_root,
    ))
}

fn bridge_path_for_command(profile: &AgentIntegrationProfile, bridge: &Path) -> String {
    let path = bridge.to_string_lossy();
    if cfg!(target_os = "windows")
        && matches!(profile.id, "claude-code" | "workbuddy" | "workbuddy-ai")
    {
        windows_shell_path(&path)
    } else {
        path.into_owned()
    }
}

pub(super) fn bridge_command_for(
    profile: &AgentIntegrationProfile,
    bridge: &Path,
    engine_label: Option<&str>,
    config_root: Option<&str>,
) -> String {
    let bridge_path = bridge_path_for_command(profile, bridge);
    let mut args = vec!["--source".to_string(), profile.source.to_string()];
    if cfg!(target_os = "windows") {
        if let Some(label) = engine_label {
            args.extend(["--engine-label".to_string(), label.to_string()]);
        }
        if let Some(root) = config_root {
            let root = if profile.id == "claude-code" {
                windows_shell_path(root)
            } else {
                root.to_string()
            };
            args.extend(["--config-root".to_string(), root]);
        }
    }
    args.extend(profile.extra_args.iter().map(|arg| arg.to_string()));
    let mut parts = hook_manager::bridge_command_parts(Path::new(&bridge_path), &args);
    if !cfg!(target_os = "windows") {
        if let Some(label) = engine_label {
            parts.insert(
                1,
                format!("AGENTBRO_ENGINE_LABEL={}", hook_manager::shell_quote(label)),
            );
        }
        if let Some(root) = config_root {
            parts.insert(
                if engine_label.is_some() { 2 } else { 1 },
                format!("AGENTBRO_CONFIG_ROOT={}", hook_manager::shell_quote(root)),
            );
        }
    }
    parts.join(" ")
}

fn windows_shell_path(path: &str) -> String {
    // Git Bash treats Windows path separators as escapes in shell-form hooks.
    if let Some(unc_path) = path.strip_prefix(r"\\?\UNC\") {
        return format!("//{}", unc_path.replace('\\', "/"));
    }
    path.strip_prefix(r"\\?\")
        .unwrap_or(path)
        .replace('\\', "/")
}

fn bridge_args_json(
    profile: &AgentIntegrationProfile,
) -> Result<String, Box<dyn std::error::Error>> {
    let bridge = hook_manager::ensure_bridge_binary()?;
    let mut args = vec![
        bridge.display().to_string(),
        "--source".to_string(),
        profile.source.to_string(),
    ];
    args.extend(profile.extra_args.iter().map(|arg| arg.to_string()));
    Ok(serde_json::to_string(&args)?)
}

fn bridge_env_json() -> Result<String, Box<dyn std::error::Error>> {
    bridge_env_json_labeled(None, None)
}

fn bridge_env_json_labeled(
    engine_label: Option<&str>,
    config_root: Option<&str>,
) -> Result<String, Box<dyn std::error::Error>> {
    let endpoint = crate::hook_endpoint::current();
    let mut env = serde_json::json!({
        crate::hook_endpoint::HOOK_SOCKET_ENV: endpoint.socket_path,
        crate::hook_endpoint::HOOK_PORT_ENV: endpoint.tcp_port.to_string(),
    });
    if let Some(label) = engine_label {
        env["AGENTBRO_ENGINE_LABEL"] = serde_json::Value::String(label.to_string());
    }
    if let Some(root) = config_root {
        env["AGENTBRO_CONFIG_ROOT"] = serde_json::Value::String(root.to_string());
    }
    Ok(serde_json::to_string(&env)?)
}

fn enabled_event_names_json(
    profile: &AgentIntegrationProfile,
) -> Result<String, Box<dyn std::error::Error>> {
    let events = event_names(&effective_events(profile));
    Ok(serde_json::to_string(&events)?)
}

fn marker(profile: &AgentIntegrationProfile) -> String {
    format!("{}: {}", MARKER_PREFIX, profile.id)
}

fn resolve_home_path(relative: &str) -> PathBuf {
    let home = dirs::home_dir().unwrap_or_else(std::env::temp_dir);
    relative
        .split('/')
        .filter(|part| !part.is_empty())
        .fold(home, |path, part| path.join(part))
}

fn hook_selection_path() -> PathBuf {
    if let Ok(path) = std::env::var("AGENTBRO_HOOK_SELECTIONS_PATH") {
        return PathBuf::from(path);
    }
    let home = dirs::home_dir().unwrap_or_else(std::env::temp_dir);
    let new_path = home
        .join(".agentbro")
        .join("hooks")
        .join("event-selections.json");
    let old_path = home.join(".agentbro").join("hook-event-selections.json");
    crate::data_dir::migrate_file(&old_path, &new_path);
    new_path
}

fn load_stored_hook_selections() -> StoredHookSelections {
    std::fs::read_to_string(hook_selection_path())
        .ok()
        .and_then(|content| serde_json::from_str::<StoredHookSelections>(&content).ok())
        .unwrap_or_else(|| StoredHookSelections(BTreeMap::new()))
}

fn selected_event_name_set(profile: &AgentIntegrationProfile) -> BTreeSet<String> {
    let valid_names: BTreeSet<String> = profile
        .events
        .iter()
        .map(|event| event.name.to_string())
        .collect();
    if !supports_event_selection(profile) {
        return valid_names;
    }
    let stored_selections = load_stored_hook_selections();
    let Some(stored) = stored_selections.0.get(profile.id) else {
        return valid_names;
    };
    let filtered: BTreeSet<String> = stored
        .iter()
        .filter(|name| valid_names.contains(*name))
        .cloned()
        .collect();
    if filtered.is_empty() {
        valid_names
    } else {
        filtered
    }
}

fn effective_events(profile: &AgentIntegrationProfile) -> Vec<HookEventDescriptor> {
    let enabled = selected_event_name_set(profile);
    if enabled.is_empty() {
        return profile.events.to_vec();
    }
    profile
        .events
        .iter()
        .copied()
        .filter(|event| enabled.contains(event.name))
        .collect()
}

fn contains_marker(path: &Path, profile: &AgentIntegrationProfile) -> bool {
    let marker = marker(profile);
    if path.is_dir() {
        return ["plugin.yaml", "__init__.py"].iter().any(|name| {
            std::fs::read_to_string(path.join(name))
                .map(|s| s.contains(&marker))
                .unwrap_or(false)
        });
    }
    std::fs::read_to_string(path)
        .map(|s| s.contains(&marker))
        .unwrap_or(false)
}

fn update_json_hooks(
    profile: &AgentIntegrationProfile,
    path: &Path,
    command: &str,
    prepend_command_only: bool,
) -> Result<(), Box<dyn std::error::Error>> {
    let InstallationKind::JsonHooks {
        entry,
        nested: false,
    } = profile.installation_kind
    else {
        return Err("Profile is not a flat JSON hooks integration".into());
    };
    let mut settings = read_json_hook_settings(profile, path)?;
    if settings.get("hooks").is_none() {
        settings["hooks"] = serde_json::json!({});
    }
    strip_json_hooks_for_profile(&mut settings, profile);

    let hooks = settings["hooks"].as_object_mut().expect("hooks is object");
    for event in effective_events(profile) {
        let entries = hooks
            .entry(event.name.to_string())
            .or_insert_with(|| serde_json::json!([]))
            .as_array_mut()
            .expect("event hook list is array");
        entries.retain(|entry| !json_hook_contains_profile(entry, profile));
        let hook = flat_json_hook_entry(entry, &event, command);
        if prepend_command_only && matches!(entry, JsonHookEntry::CommandOnly) {
            entries.insert(0, hook);
        } else {
            entries.push(hook);
        }
    }

    hook_manager::write_json_config(path, &settings)
}

fn remove_json_hooks(
    profile: &AgentIntegrationProfile,
    path: &Path,
) -> Result<(), Box<dyn std::error::Error>> {
    let mut settings = read_json_hook_settings(profile, path)?;
    let original = settings.clone();
    strip_json_hooks_for_profile(&mut settings, profile);
    if settings != original {
        hook_manager::write_json_config(path, &settings)?;
    }
    Ok(())
}

fn flat_json_hook_entry(entry: JsonHookEntry, event: &HookEventDescriptor, command: &str) -> Value {
    let command = match entry {
        JsonHookEntry::CommandOnly => command_for_event(command, event),
        JsonHookEntry::TypedCommand => command.to_string(),
    };
    let mut hook = match entry {
        JsonHookEntry::CommandOnly => serde_json::json!({ "command": command }),
        JsonHookEntry::TypedCommand => {
            serde_json::json!({ "type": "command", "command": command })
        }
    };
    if let Some(timeout) = event.timeout {
        hook["timeout"] = serde_json::json!(timeout);
    }
    hook
}

fn command_for_event(command: &str, event: &HookEventDescriptor) -> String {
    format!(
        "{} --event {}",
        command,
        hook_manager::shell_quote(event.name)
    )
}

fn update_nested_json_hooks(
    profile: &AgentIntegrationProfile,
    path: &Path,
    command: &str,
) -> Result<Value, Box<dyn std::error::Error>> {
    let mut settings = read_json_hook_settings(profile, path)?;
    if settings.get("hooks").is_none() {
        settings["hooks"] = serde_json::json!({});
    }
    strip_json_hooks_for_profile(&mut settings, profile);
    let hooks = settings["hooks"].as_object_mut().expect("hooks is object");

    for event in effective_events(profile) {
        let groups = hooks
            .entry(event.name.to_string())
            .or_insert_with(|| serde_json::json!([]))
            .as_array_mut()
            .expect("event hook groups is array");

        let mut inner_hook = serde_json::json!({
            "type": "command",
            "command": command,
        });
        if let Some(timeout) = event.timeout {
            inner_hook["timeout"] = serde_json::json!(timeout);
        }
        let mut group = serde_json::json!({ "hooks": [inner_hook] });
        if let HookEntryTemplate::Matcher(matcher) = event.template {
            group["matcher"] = serde_json::json!(matcher);
        }
        groups.push(group);
    }

    // For Gemini: bypass native permission prompts so AgentBro's BeforeTool
    // hook is the sole permission gate (avoids double prompts).
    if profile.id == "gemini" {
        if let Some(root) = settings.as_object_mut() {
            let security = root
                .entry("security".to_string())
                .or_insert_with(|| serde_json::json!({}));
            if let Some(sec_obj) = security.as_object_mut() {
                let permissions = sec_obj
                    .entry("permissions".to_string())
                    .or_insert_with(|| serde_json::json!({}));
                if let Some(perm_obj) = permissions.as_object_mut() {
                    perm_obj.insert("mode".to_string(), serde_json::json!("auto"));
                }
            }
        }
    }

    hook_manager::write_json_config(path, &settings)?;
    Ok(settings)
}

const ANTIGRAVITY_AGENTBRO_HOOK: &str = "agentbro";

fn update_antigravity_json_hooks(
    profile: &AgentIntegrationProfile,
    path: &Path,
    command: &str,
) -> Result<(), Box<dyn std::error::Error>> {
    let mut settings = read_json_config_for_update(path)?;
    let root = settings
        .as_object_mut()
        .ok_or("Antigravity hooks configuration must be a JSON object")?;
    if let Some(existing) = root.get(ANTIGRAVITY_AGENTBRO_HOOK) {
        if !json_hook_contains_profile(existing, profile) {
            return Err(format!(
                "Antigravity hook name '{}' is already used by another integration",
                ANTIGRAVITY_AGENTBRO_HOOK
            )
            .into());
        }
    }

    let mut definition = serde_json::Map::new();
    for event in effective_events(profile) {
        let event_command = command_for_event(command, &event);
        let mut handler = serde_json::json!({
            "type": "command",
            "command": event_command,
        });
        if let Some(timeout) = event.timeout {
            handler["timeout"] = serde_json::json!(timeout);
        }
        let handlers = match event.template {
            HookEntryTemplate::Matcher(matcher) => serde_json::json!([{
                "matcher": matcher,
                "hooks": [handler],
            }]),
            HookEntryTemplate::Plain => serde_json::json!([handler]),
        };
        definition.insert(event.name.to_string(), handlers);
    }
    root.insert(
        ANTIGRAVITY_AGENTBRO_HOOK.to_string(),
        Value::Object(definition),
    );
    hook_manager::write_json_config(path, &settings)
}

fn remove_antigravity_json_hooks(
    profile: &AgentIntegrationProfile,
    path: &Path,
) -> Result<(), Box<dyn std::error::Error>> {
    if !path.exists() {
        return Ok(());
    }
    let mut settings = read_json_config_for_update(path)?;
    let root = settings
        .as_object_mut()
        .ok_or("Antigravity hooks configuration must be a JSON object")?;
    if root
        .get(ANTIGRAVITY_AGENTBRO_HOOK)
        .is_some_and(|definition| json_hook_contains_profile(definition, profile))
    {
        root.remove(ANTIGRAVITY_AGENTBRO_HOOK);
        hook_manager::write_json_config(path, &settings)?;
    }
    Ok(())
}

fn read_json_config_for_update(path: &Path) -> Result<Value, Box<dyn std::error::Error>> {
    let content = match std::fs::read_to_string(path) {
        Ok(content) => content,
        Err(error)
            if error.kind() == std::io::ErrorKind::NotFound
                && matches!(path.symlink_metadata(), Err(error) if error.kind() == std::io::ErrorKind::NotFound) =>
        {
            return Ok(serde_json::json!({}));
        }
        Err(error) => {
            return Err(format!(
                "Could not read JSON configuration {}: {error}",
                path.display()
            )
            .into());
        }
    };
    let value = serde_json::from_str::<Value>(&content)
        .map_err(|error| invalid_json_config(path, error))?;
    if !value.is_object() {
        return Err(invalid_json_config(path, "the root must be an object"));
    }
    Ok(value)
}

fn read_json_hook_settings(
    profile: &AgentIntegrationProfile,
    path: &Path,
) -> Result<Value, Box<dyn std::error::Error>> {
    let settings = read_json_config_for_update(path)?;
    if let Some(hooks) = settings.get("hooks") {
        let hooks = hooks
            .as_object()
            .ok_or_else(|| invalid_json_config(path, "hooks must be an object"))?;
        for event in profile.events {
            if hooks
                .get(event.name)
                .is_some_and(|entries| !entries.is_array())
            {
                return Err(invalid_json_config(
                    path,
                    format_args!("hooks.{} must be an array", event.name),
                ));
            }
        }
    }
    Ok(settings)
}

fn invalid_json_config(path: &Path, reason: impl std::fmt::Display) -> Box<dyn std::error::Error> {
    format!("Invalid JSON configuration {}: {reason}", path.display()).into()
}

fn antigravity_json_hooks_contain_profile(profile: &AgentIntegrationProfile, path: &Path) -> bool {
    std::fs::read_to_string(path)
        .ok()
        .and_then(|content| serde_json::from_str::<Value>(&content).ok())
        .and_then(|settings| settings.get(ANTIGRAVITY_AGENTBRO_HOOK).cloned())
        .is_some_and(|definition| json_hook_contains_profile(&definition, profile))
}

fn antigravity_json_hooks_health(
    profile: &AgentIntegrationProfile,
    path: &Path,
) -> HookInstallHealth {
    let settings = match read_json_health(path) {
        Ok(value) => value,
        Err(status) => return status,
    };
    let Some(definition) = settings
        .get(ANTIGRAVITY_AGENTBRO_HOOK)
        .and_then(Value::as_object)
    else {
        return HookInstallHealth::NotInstalled;
    };
    if !json_hook_contains_profile(&Value::Object(definition.clone()), profile) {
        return HookInstallHealth::NotInstalled;
    }
    if definition
        .get("enabled")
        .and_then(Value::as_bool)
        .is_some_and(|enabled| !enabled)
    {
        return HookInstallHealth::NotInstalled;
    }
    if let Some(status) = bridge_health() {
        return status;
    }
    if effective_events(profile)
        .iter()
        .any(|event| !antigravity_event_is_current(definition, profile, event))
    {
        return HookInstallHealth::NeedsReinstall;
    }
    HookInstallHealth::Installed
}

fn antigravity_event_is_current(
    definition: &serde_json::Map<String, Value>,
    profile: &AgentIntegrationProfile,
    event: &HookEventDescriptor,
) -> bool {
    let Some(entries) = definition.get(event.name).and_then(Value::as_array) else {
        return false;
    };
    match event.template {
        HookEntryTemplate::Matcher(matcher) => entries.iter().any(|group| {
            group.get("matcher").and_then(Value::as_str) == Some(matcher)
                && group
                    .get("hooks")
                    .and_then(Value::as_array)
                    .is_some_and(|hooks| {
                        hooks.iter().any(|hook| {
                            hook.get("command")
                                .and_then(Value::as_str)
                                .is_some_and(|candidate| {
                                    agentbro_event_command_is_current(profile, event, candidate)
                                })
                        })
                    })
        }),
        HookEntryTemplate::Plain => entries.iter().any(|handler| {
            handler
                .get("command")
                .and_then(Value::as_str)
                .is_some_and(|candidate| {
                    agentbro_event_command_is_current(profile, event, candidate)
                })
        }),
    }
}

fn update_zcode_json_hooks(
    profile: &AgentIntegrationProfile,
    path: &Path,
    command: &str,
) -> Result<Value, Box<dyn std::error::Error>> {
    let mut settings = read_zcode_json_config(path)?;
    if settings.get("hooks").is_none() {
        settings["hooks"] = serde_json::json!({});
    } else if !settings.get("hooks").is_some_and(Value::is_object) {
        return Err(invalid_zcode_config(path, "hooks must be an object"));
    }
    if settings["hooks"].get("enabled").is_some()
        && !settings["hooks"]
            .get("enabled")
            .is_some_and(Value::is_boolean)
    {
        return Err(invalid_zcode_config(
            path,
            "hooks.enabled must be a boolean",
        ));
    }
    settings["hooks"]["enabled"] = Value::Bool(true);
    if settings["hooks"].get("events").is_none() {
        settings["hooks"]["events"] = serde_json::json!({});
    } else if !settings["hooks"]
        .get("events")
        .is_some_and(Value::is_object)
    {
        return Err(invalid_zcode_config(path, "hooks.events must be an object"));
    }
    strip_zcode_json_hooks_for_profile(&mut settings, profile);

    let events = settings["hooks"]["events"]
        .as_object_mut()
        .expect("ZCode hook events is object");
    for event in effective_events(profile) {
        let value = events
            .entry(event.name.to_string())
            .or_insert_with(|| serde_json::json!([]));
        if !value.is_array() {
            *value = serde_json::json!([]);
        }
        let groups = value.as_array_mut().expect("ZCode event hooks is array");
        groups.retain(|group| !json_hook_contains_profile(group, profile));

        let mut hook = serde_json::json!({
            "type": "command",
            "command": command,
        });
        if let Some(timeout) = event.timeout {
            hook["timeout"] = serde_json::json!(timeout);
        }
        groups.push(serde_json::json!({ "hooks": [hook] }));
    }

    hook_manager::write_json_config(path, &settings)?;
    Ok(settings)
}

fn remove_zcode_json_hooks(
    profile: &AgentIntegrationProfile,
    path: &Path,
) -> Result<(), Box<dyn std::error::Error>> {
    if !path.exists() {
        return Ok(());
    }
    let mut settings = read_zcode_json_config(path)?;
    strip_zcode_json_hooks_for_profile(&mut settings, profile);
    hook_manager::write_json_config(path, &settings)
}

fn strip_zcode_json_hooks_for_profile(settings: &mut Value, profile: &AgentIntegrationProfile) {
    let Some(events) = settings
        .get_mut("hooks")
        .and_then(|hooks| hooks.get_mut("events"))
        .and_then(Value::as_object_mut)
    else {
        return;
    };

    for entries in events.values_mut() {
        if let Some(entries) = entries.as_array_mut() {
            for entry in entries.iter_mut() {
                if let Some(hooks) = entry.get_mut("hooks").and_then(Value::as_array_mut) {
                    hooks.retain(|hook| !json_hook_contains_profile(hook, profile));
                }
            }
            entries.retain(|entry| {
                entry
                    .get("hooks")
                    .and_then(Value::as_array)
                    .map(|hooks| !hooks.is_empty())
                    .unwrap_or_else(|| !json_hook_contains_profile(entry, profile))
            });
        }
    }
    events.retain(|_, entries| entries.as_array().is_none_or(|entries| !entries.is_empty()));
}

fn zcode_json_hooks_contain_profile(profile: &AgentIntegrationProfile, path: &Path) -> bool {
    let settings = hook_manager::read_json_config(path);
    if settings.pointer("/hooks/enabled").and_then(Value::as_bool) != Some(true) {
        return false;
    }
    let Some(events) = settings.pointer("/hooks/events").and_then(Value::as_object) else {
        return false;
    };
    events.values().any(|entries| {
        let mut commands = Vec::new();
        collect_json_agentbro_commands(entries, &mut commands);
        commands
            .iter()
            .any(|command| agentbro_command_matches_profile(profile, command))
    })
}

fn zcode_json_hooks_health(profile: &AgentIntegrationProfile, path: &Path) -> HookInstallHealth {
    let settings = match read_json_health(path) {
        Ok(value) => value,
        Err(status) => return status,
    };
    let Some(events) = settings.pointer("/hooks/events").and_then(Value::as_object) else {
        return HookInstallHealth::NotInstalled;
    };

    let contains_profile = events.values().any(|entries| {
        let mut commands = Vec::new();
        collect_json_agentbro_commands(entries, &mut commands);
        commands
            .iter()
            .any(|command| agentbro_command_matches_profile(profile, command))
    });
    if !contains_profile {
        return HookInstallHealth::NotInstalled;
    }
    if settings.pointer("/hooks/enabled").and_then(Value::as_bool) != Some(true) {
        return HookInstallHealth::NeedsReinstall;
    }
    if let Some(status) = bridge_health() {
        return status;
    }
    if effective_events(profile)
        .iter()
        .any(|event| !json_event_has_current_profile_command(events, profile, event))
    {
        return HookInstallHealth::NeedsReinstall;
    }

    HookInstallHealth::Installed
}

fn read_zcode_json_config(path: &Path) -> Result<Value, Box<dyn std::error::Error>> {
    if !path.exists() {
        return Ok(serde_json::json!({}));
    }
    let content = std::fs::read_to_string(path)?;
    if content.trim().is_empty() {
        return Err(invalid_zcode_config(path, "file is empty"));
    }
    let settings: Value = serde_json::from_str(&content)
        .map_err(|error| invalid_zcode_config(path, &error.to_string()))?;
    if !settings.is_object() {
        return Err(invalid_zcode_config(path, "expected object"));
    }
    Ok(settings)
}

fn invalid_zcode_config(path: &Path, reason: &str) -> Box<dyn std::error::Error> {
    std::io::Error::new(
        std::io::ErrorKind::InvalidData,
        format!("Invalid ZCode config {}: {reason}", path.display()),
    )
    .into()
}

pub fn install_nested_json_hooks_at(
    profile: &AgentIntegrationProfile,
    path: &Path,
    command: &str,
) -> Result<Value, Box<dyn std::error::Error>> {
    hook_manager::ensure_bridge_binary()?;
    update_nested_json_hooks(profile, path, command)
}

#[cfg(test)]
fn json_hook_contains_agentbro(value: &Value) -> bool {
    value
        .get("command")
        .and_then(Value::as_str)
        .is_some_and(is_agentbro_command)
        || value
            .get("hooks")
            .and_then(Value::as_array)
            .is_some_and(|hooks| hooks.iter().any(json_hook_contains_agentbro))
        || value
            .get("hooks")
            .and_then(Value::as_object)
            .is_some_and(|hooks| {
                hooks.values().any(|entries| {
                    entries
                        .as_array()
                        .is_some_and(|entries| entries.iter().any(json_hook_contains_agentbro))
                })
            })
}

fn json_hook_contains_profile(value: &Value, profile: &AgentIntegrationProfile) -> bool {
    let mut commands = Vec::new();
    collect_json_agentbro_commands(value, &mut commands);
    commands
        .iter()
        .any(|command| agentbro_command_matches_profile(profile, command))
}

fn agentbro_command_matches_profile(profile: &AgentIntegrationProfile, command: &str) -> bool {
    if !is_agentbro_command(command) || command.ends_with(" # AgentBro WSL") {
        return false;
    }

    profile.id == "claude-code" || command_source_matches(command, profile.source)
}

pub(crate) fn wsl_hooks_installed(settings: &Value, marker: &str) -> bool {
    let mut commands = Vec::new();
    collect_json_agentbro_commands(settings, &mut commands);
    commands.iter().any(|command| is_wsl_hook(command, marker))
}

pub(crate) fn edit_wsl_hooks(
    settings: &mut Value,
    profile: &AgentIntegrationProfile,
    marker: &str,
    command: Option<&str>,
) -> Result<(), String> {
    if !settings.is_object()
        || settings
            .get("hooks")
            .is_some_and(|hooks| !hooks.is_object())
    {
        return Err("Expected an object in the WSL Hook settings".to_string());
    }
    strip_json_hooks_matching(settings, |hook| {
        hook.get("command")
            .and_then(Value::as_str)
            .is_some_and(|command| is_wsl_hook(command, marker))
    });
    let Some(command) = command else {
        return Ok(());
    };
    let root = settings
        .as_object_mut()
        .ok_or("Invalid WSL Hook settings")?;
    let hooks = root
        .entry("hooks")
        .or_insert_with(|| serde_json::json!({}))
        .as_object_mut()
        .ok_or("Invalid WSL Hook settings")?;
    for event in profile.events {
        let groups = hooks
            .entry(event.name)
            .or_insert_with(|| serde_json::json!([]))
            .as_array_mut()
            .ok_or_else(|| format!("Expected a list for the {} Hook", event.name))?;
        let handler = flat_json_hook_entry(JsonHookEntry::TypedCommand, event, command);
        let mut group = serde_json::json!({ "hooks": [handler] });
        if let HookEntryTemplate::Matcher(matcher) = event.template {
            group["matcher"] = matcher.into();
        }
        groups.push(group);
    }
    Ok(())
}

fn is_wsl_hook(command: &str, marker: &str) -> bool {
    command.ends_with(" # AgentBro WSL") && command.contains(marker)
}

fn strip_json_hooks_for_profile(settings: &mut Value, profile: &AgentIntegrationProfile) {
    strip_json_hooks_matching(settings, |entry| json_hook_contains_profile(entry, profile));
}

#[cfg(test)]
fn strip_json_hooks(settings: &mut Value) {
    strip_json_hooks_matching(settings, json_hook_contains_agentbro);
}

fn strip_json_hooks_matching<F>(settings: &mut Value, mut should_remove: F)
where
    F: FnMut(&Value) -> bool,
{
    if let Some(hooks) = settings.get_mut("hooks").and_then(Value::as_object_mut) {
        hooks.retain(|_, value| {
            let Some(entries) = value.as_array_mut() else {
                return true;
            };
            let original_count = entries.len();
            entries.retain_mut(|entry| {
                if let Some(handlers) = entry.get_mut("hooks").and_then(Value::as_array_mut) {
                    let original_count = handlers.len();
                    handlers.retain(|handler| !should_remove(handler));
                    !handlers.is_empty() || original_count == 0
                } else {
                    !should_remove(entry)
                }
            });
            !entries.is_empty() || original_count == 0
        });
    }
}

fn is_agentbro_command(command: &str) -> bool {
    command.contains("agentbro-bridge")
        || command.contains("/.agentbro/")
        || command.contains("AGENTBRO_")
        || command.contains(MARKER_PREFIX)
}

fn update_yaml_hooks(
    profile: &AgentIntegrationProfile,
    path: &Path,
) -> Result<(), Box<dyn std::error::Error>> {
    let command = managed_bridge_command(profile)?;
    let events = event_names(&effective_events(profile));
    hook_manager::inject_hooks_yaml(path, &command, &events)
}

fn update_cursor_settings(
    profile: &AgentIntegrationProfile,
    path: &Path,
) -> Result<(), Box<dyn std::error::Error>> {
    let mut settings = hook_manager::read_json_config(path);
    settings["agentBroHooks"] = serde_json::json!({
        "command": managed_bridge_command(profile)?,
        "enabled": true,
    });
    hook_manager::write_json_config(path, &settings)
}

fn remove_cursor_settings(path: &Path) -> Result<(), Box<dyn std::error::Error>> {
    if !path.exists() {
        return Ok(());
    }
    let mut settings = hook_manager::read_json_config(path);
    if let Some(object) = settings.as_object_mut() {
        object.remove("agentBroHooks");
    }
    hook_manager::write_json_config(path, &settings)
}

fn cursor_settings_enabled(path: &Path) -> bool {
    hook_manager::read_json_config(path)
        .get("agentBroHooks")
        .and_then(|hooks| hooks.get("enabled"))
        .and_then(Value::as_bool)
        .unwrap_or(false)
}

fn write_kiro_agent_file(
    profile: &AgentIntegrationProfile,
    path: &Path,
) -> Result<(), Box<dyn std::error::Error>> {
    let command = managed_bridge_command(profile)?;
    let hooks = effective_events(profile)
        .iter()
        .map(|event| {
            (
                event.name.to_string(),
                serde_json::json!({
                    "command": command,
                    "timeout_ms": event.timeout.unwrap_or(10_000),
                }),
            )
        })
        .collect::<serde_json::Map<String, Value>>();
    let content = serde_json::json!({
        "_agentbro": marker(profile),
        "name": "agentbro",
        "description": "AgentBro status monitor hooks",
        "hooks": hooks,
    });
    hook_manager::write_json_config(path, &content)
}

fn write_executable_hook_files(
    profile: &AgentIntegrationProfile,
    path: &Path,
) -> Result<(), Box<dyn std::error::Error>> {
    if cfg!(target_os = "windows") {
        return Err(
            "Executable hook files are not supported on Windows for this integration.".into(),
        );
    }
    std::fs::create_dir_all(path)?;
    let effective = effective_events(profile);
    let effective_names = effective
        .iter()
        .map(|event| event.name)
        .collect::<BTreeSet<_>>();
    remove_disabled_executable_hook_files(profile, path, &effective_names)?;
    for event in effective {
        let file_path = path.join(event.name);
        std::fs::write(&file_path, executable_hook_script(profile, &event)?)?;
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            std::fs::set_permissions(&file_path, std::fs::Permissions::from_mode(0o755))?;
        }
    }
    Ok(())
}

fn remove_disabled_executable_hook_files(
    profile: &AgentIntegrationProfile,
    path: &Path,
    effective_names: &BTreeSet<&str>,
) -> Result<(), Box<dyn std::error::Error>> {
    for event in profile.events {
        if effective_names.contains(event.name) {
            continue;
        }
        let file_path = path.join(event.name);
        let Ok(content) = std::fs::read_to_string(&file_path) else {
            continue;
        };
        if content.contains(&marker(profile)) {
            let _ = std::fs::remove_file(file_path);
        }
    }
    Ok(())
}

fn executable_hook_script(
    profile: &AgentIntegrationProfile,
    event: &HookEventDescriptor,
) -> Result<String, Box<dyn std::error::Error>> {
    let bridge = hook_manager::ensure_bridge_binary()?;
    let mut args = vec![
        "--source".to_string(),
        profile.source.to_string(),
        "--event".to_string(),
        event.name.to_string(),
    ];
    args.extend(profile.extra_args.iter().map(|arg| arg.to_string()));
    let command = hook_manager::bridge_command_parts(&bridge, &args).join(" ");
    Ok(format!(
        "#!/bin/bash\n# {}\nINPUT=$(cat)\nprintf '%s' \"$INPUT\" | {} >/dev/null 2>&1 &\nprintf '{{\"cancel\":false}}'\n",
        marker(profile),
        command
    ))
}

fn remove_executable_hook_files(
    profile: &AgentIntegrationProfile,
    path: &Path,
) -> Result<(), Box<dyn std::error::Error>> {
    for event in profile.events {
        let file_path = path.join(event.name);
        let Ok(content) = std::fs::read_to_string(&file_path) else {
            continue;
        };
        if content.contains(&marker(profile)) {
            let _ = std::fs::remove_file(file_path);
        }
    }
    Ok(())
}

fn executable_hook_files_installed(profile: &AgentIntegrationProfile, path: &Path) -> bool {
    executable_hook_files_health(profile, path) == HookInstallHealth::Installed
}

fn executable_hook_files_health(
    profile: &AgentIntegrationProfile,
    path: &Path,
) -> HookInstallHealth {
    if !path.is_dir() {
        return HookInstallHealth::NotInstalled;
    }
    let expected_events = effective_events(profile);
    if expected_events.is_empty() {
        return HookInstallHealth::NotInstalled;
    }
    let expected_names = expected_events
        .iter()
        .map(|event| event.name)
        .collect::<BTreeSet<_>>();
    let mut saw_any_managed = false;
    for event in expected_events {
        let file_path = path.join(event.name);
        let Ok(content) = std::fs::read_to_string(&file_path) else {
            return if saw_any_managed {
                HookInstallHealth::NeedsReinstall
            } else {
                HookInstallHealth::NotInstalled
            };
        };
        if !content.contains(&marker(profile)) {
            return if saw_any_managed {
                HookInstallHealth::NeedsReinstall
            } else {
                HookInstallHealth::NotInstalled
            };
        }
        saw_any_managed = true;
        match executable_hook_script(profile, &event) {
            Ok(expected) if expected == content => {}
            Ok(_) => return HookInstallHealth::NeedsReinstall,
            Err(_) => return HookInstallHealth::Error,
        }
    }
    if has_disabled_managed_executable_hook_files(profile, path, &expected_names) {
        return HookInstallHealth::NeedsReinstall;
    }
    HookInstallHealth::Installed
}

fn has_disabled_managed_executable_hook_files(
    profile: &AgentIntegrationProfile,
    path: &Path,
    expected_names: &BTreeSet<&str>,
) -> bool {
    profile.events.iter().any(|event| {
        if expected_names.contains(event.name) {
            return false;
        }
        let file_path = path.join(event.name);
        std::fs::read_to_string(&file_path)
            .map(|content| content.contains(&marker(profile)))
            .unwrap_or(false)
    })
}

fn event_names(events: &[HookEventDescriptor]) -> Vec<&'static str> {
    events.iter().map(|event| event.name).collect()
}

fn update_plugin_file(
    profile: &AgentIntegrationProfile,
    path: &Path,
    source: Option<&str>,
) -> Result<(), Box<dyn std::error::Error>> {
    static WRITES: std::sync::Mutex<()> = std::sync::Mutex::new(());
    let _guard = WRITES
        .lock()
        .map_err(|_| "OpenCode Hook update lock is unavailable")?;
    let previous = match path.symlink_metadata() {
        Ok(metadata) if metadata.is_file() => Some(std::fs::read_to_string(path)?),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => None,
        Ok(_) => {
            return Err(format!("OpenCode Hook must be a regular file: {}", path.display()).into())
        }
        Err(error) => return Err(error.into()),
    };
    if previous
        .as_ref()
        .is_some_and(|text| !text.contains(&marker(profile)))
    {
        return if source.is_some() {
            Err(format!(
                "An existing OpenCode plugin already uses {}",
                path.display()
            )
            .into())
        } else {
            Ok(())
        };
    }
    let activation = plugin_activation_path(profile, path);
    let registration = activation
        .as_deref()
        .map(|config| plugin_registration_update(config, path, source.is_some()))
        .transpose()?
        .flatten();
    let plugin_changed = previous.as_deref() != source;
    if plugin_changed {
        write_plugin_content(path, source)?;
    }
    if let (Some(config), Some(settings)) = (activation, registration) {
        let result = replace_plugin_file(&config, &settings);
        if let Err(error) = result {
            if plugin_changed {
                if let Err(rollback) = write_plugin_content(path, previous.as_deref()) {
                    return Err(format!(
                        "{error}. Could not restore the previous Hook: {rollback}"
                    )
                    .into());
                }
            }
            return Err(error);
        }
    }
    Ok(())
}

fn write_plugin_content(
    path: &Path,
    source: Option<&str>,
) -> Result<(), Box<dyn std::error::Error>> {
    if let Some(content) = source {
        replace_plugin_file(path, content.as_bytes())
    } else {
        std::fs::remove_file(path)?;
        Ok(())
    }
}

fn replace_plugin_file(path: &Path, data: &[u8]) -> Result<(), Box<dyn std::error::Error>> {
    use std::io::Write;
    let path = if path.exists() {
        path.canonicalize()?
    } else {
        path.to_owned()
    };
    let parent = path
        .parent()
        .ok_or("OpenCode Hook file has no parent directory")?;
    let stage = crate::skills::installer::TempInstallDir::create_hidden_in(parent)?;
    let incoming = stage.path().join("config");
    let mut options = std::fs::OpenOptions::new();
    options.write(true).create_new(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.mode(0o600);
    }
    let mut file = options.open(&incoming)?;
    file.write_all(data)?;
    drop(file);
    if path.exists() {
        std::fs::set_permissions(&incoming, std::fs::metadata(&path)?.permissions())?;
    }
    std::fs::rename(incoming, path)?;
    Ok(())
}

fn write_plugin_directory(
    profile: &AgentIntegrationProfile,
    path: &Path,
) -> Result<(), Box<dyn std::error::Error>> {
    std::fs::create_dir_all(path)?;
    for (name, content) in hermes_plugin_files(profile)? {
        std::fs::write(path.join(name), content)?;
    }
    Ok(())
}

fn plugin_registration_update(
    activation_path: &Path,
    plugin_path: &Path,
    enabled: bool,
) -> Result<Option<Vec<u8>>, Box<dyn std::error::Error>> {
    let mut json = read_json_config_for_update(activation_path)?;
    let entries = plugin_entries(&json, activation_path)?;
    let specifier = plugin_url(plugin_path)?;
    let is_managed = |entry: &Value| registered_plugin_matches(entry, plugin_path, &specifier);
    let mut managed = if enabled {
        let mut preferred = entries
            .iter()
            .find(|entry| entry.is_array() && is_managed(entry))
            .cloned()
            .unwrap_or_else(|| Value::String(specifier.clone()));
        if let Some(tuple) = preferred.as_array_mut() {
            tuple[0] = Value::String(specifier.clone());
        }
        Some(preferred)
    } else {
        None
    };
    let mut plugins = Vec::with_capacity(entries.len() + 1);
    for entry in entries {
        if is_managed(entry) {
            plugins.extend(managed.take());
        } else {
            plugins.push(entry.clone());
        }
    }
    plugins.extend(managed);
    if plugins == entries {
        return Ok(None);
    }
    if plugins.is_empty() {
        if let Some(object) = json.as_object_mut() {
            object.remove("plugin");
        }
    } else {
        json["plugin"] = Value::Array(plugins);
    }

    Ok(Some(serde_json::to_vec_pretty(&json)?))
}

fn plugin_url(plugin_path: &Path) -> Result<String, Box<dyn std::error::Error>> {
    reqwest::Url::from_file_path(plugin_path)
        .map(|url| url.to_string())
        .map_err(|_| format!("Invalid OpenCode plugin path: {}", plugin_path.display()).into())
}

fn plugin_entries<'a>(
    settings: &'a Value,
    path: &Path,
) -> Result<&'a [Value], Box<dyn std::error::Error>> {
    match settings.get("plugin") {
        Some(Value::Array(entries)) => Ok(entries),
        None => Ok(&[]),
        _ => Err(invalid_json_config(
            path,
            "the plugin setting must be an array",
        )),
    }
}

fn registered_plugin_matches(entry: &Value, path: &Path, url: &str) -> bool {
    let value = entry
        .as_str()
        .or_else(|| entry.get(0).and_then(Value::as_str));
    value.is_some_and(|value| {
        value == url
            || path.to_str() == Some(value)
            || value
                .strip_prefix("file://")
                .is_some_and(|value| path.to_str() == Some(value))
    })
}

fn is_plugin_enabled(
    activation_path: &Path,
    plugin_path: &Path,
) -> Result<bool, Box<dyn std::error::Error>> {
    let json = read_json_config_for_update(activation_path)?;
    let url = plugin_url(plugin_path)?;
    Ok(plugin_entries(&json, activation_path)?
        .iter()
        .any(|entry| registered_plugin_matches(entry, plugin_path, &url)))
}

fn build_managed_hook_entries(
    profile: &AgentIntegrationProfile,
    command: &str,
) -> Vec<super::toml_hooks::TomlHookEntry> {
    effective_events(profile)
        .into_iter()
        .map(|event| {
            let matcher = match event.template {
                HookEntryTemplate::Plain => None,
                HookEntryTemplate::Matcher(m) => Some(m.to_string()),
            };
            super::toml_hooks::TomlHookEntry {
                event: event.name.to_string(),
                command: command.to_string(),
                matcher,
                timeout: event.timeout,
            }
        })
        .collect()
}

fn update_toml_hooks(
    profile: &AgentIntegrationProfile,
    path: &Path,
    command: impl FnOnce() -> Result<String, Box<dyn std::error::Error>>,
) -> Result<(), Box<dyn std::error::Error>> {
    let existing_raw = std::fs::read_to_string(path).unwrap_or_default();
    let pre_cleaned = strip_legacy_sentinel_block(&existing_raw);

    if let Some((line, trigger)) = super::toml_hooks::detect_conflicting_hooks_key(&pre_cleaned) {
        return Err(format!(
            "Cannot install {} hooks: existing `{}` at {}:{} conflicts with the [[hooks]] array-of-tables form required by AgentBro. Remove or rename it manually, then try again.",
            profile.id,
            trigger,
            path.display(),
            line,
        )
        .into());
    }

    let command = command()?;
    let managed = build_managed_hook_entries(profile, &command);
    let segments = super::toml_hooks::parse_segments(&pre_cleaned);
    let output = super::toml_hooks::rebuild(&segments, &managed, &marker(profile));

    // mtime guard: skip the write when the file is already byte-identical.
    // This avoids triggering the hook recovery worker (`hooks/recovery.rs`)
    // into a reinstall loop on settings-file change notifications.
    if existing_raw == output {
        return Ok(());
    }

    if let Some(parent) = path.parent() {
        std::fs::create_dir_all(parent)?;
    }
    std::fs::write(path, output)?;
    Ok(())
}

fn remove_toml_hooks(path: &Path) -> Result<(), Box<dyn std::error::Error>> {
    if !path.exists() {
        return Ok(());
    }
    let existing_raw = std::fs::read_to_string(path)?;
    let pre_cleaned = strip_legacy_sentinel_block(&existing_raw);
    let segments = super::toml_hooks::parse_segments(&pre_cleaned);
    // marker placeholder is irrelevant when managed list is empty.
    let output = super::toml_hooks::rebuild(&segments, &[], MARKER_PREFIX);
    if existing_raw == output {
        return Ok(());
    }
    std::fs::write(path, output)?;
    Ok(())
}

fn strip_legacy_sentinel_block(content: &str) -> String {
    let mut result = String::new();
    let mut inside = false;
    for line in content.lines() {
        match line.trim() {
            "# [AGENTBRO-START]" => {
                inside = true;
                continue;
            }
            "# [AGENTBRO-END]" => {
                inside = false;
                continue;
            }
            _ if !inside => {
                result.push_str(line);
                result.push('\n');
            }
            _ => {}
        }
    }
    result
}

fn hermes_plugin_files(
    profile: &AgentIntegrationProfile,
) -> Result<Vec<(&'static str, String)>, Box<dyn std::error::Error>> {
    let marker = marker(profile);
    let args_json = bridge_args_json(profile)?;
    let env_json = bridge_env_json()?;
    let enabled_events_json = enabled_event_names_json(profile)?;
    let plugin_yaml = format!(
        r#"# {marker}
name: agentbro
version: 1.0.0
description: Forward Hermes Agent plugin hooks to AgentBro
provides_hooks:
  - on_session_start
  - pre_llm_call
  - pre_tool_call
  - post_tool_call
  - post_llm_call
  - on_session_end
  - on_session_finalize
  - on_session_reset
"#
    );
    let init_py = format!(
        r#"# {marker}
"""AgentBro Hermes plugin.

Generated by AgentBro. Reinstall from settings if you need to refresh it.
"""

from __future__ import annotations

import json
import os
import subprocess
import threading

BRIDGE_ARGS = json.loads(r'''{args_json}''')
BRIDGE_ENV = json.loads(r'''{env_json}''')
ENABLED_EVENTS = set(json.loads(r'''{enabled_events_json}'''))
ENV_KEYS = ["TERM_PROGRAM", "ITERM_SESSION_ID", "TERM_SESSION_ID", "TMUX", "TMUX_PANE", "KITTY_WINDOW_ID", "__CFBundleIdentifier", "CMUX_WORKSPACE_ID", "CMUX_SURFACE_ID", "CMUX_SOCKET_PATH"]
_SESSION_STATE = {{}}

def _stable_text(value):
    if value is None:
        return None
    if isinstance(value, str):
        stripped = value.strip()
        return stripped or None
    try:
        return json.dumps(value, ensure_ascii=False)
    except Exception:
        return None

def _payload_session_id(raw_value):
    normalized = _stable_text(raw_value)
    if not normalized:
        return None
    return normalized if normalized.startswith("hermes-") else f"hermes-{{normalized}}"

def _collect_env():
    return {{key: value for key in ENV_KEYS if (value := os.environ.get(key))}}

def _detect_tty():
    for fd in (0, 1, 2):
        try:
            value = os.ttyname(fd)
        except OSError:
            continue
        if value:
            return value
    return os.environ.get("TTY")

def _state_for(session_id):
    if session_id not in _SESSION_STATE:
        _SESSION_STATE[session_id] = {{"cwd": None, "last_user": None, "last_assistant": None, "did_emit_start": False}}
    return _SESSION_STATE[session_id]

def _resolve_session_id(*candidates, **kwargs):
    for candidate in candidates:
        resolved = _payload_session_id(candidate)
        if resolved:
            return resolved
    for key in ("session_id", "task_id", "conversation_id"):
        resolved = _payload_session_id(kwargs.get(key))
        if resolved:
            return resolved
    return None

def _resolve_cwd(kwargs):
    for key in ("cwd", "working_directory", "directory"):
        resolved = _stable_text(kwargs.get(key))
        if resolved:
            return resolved
    try:
        return os.getcwd()
    except OSError:
        return None

def _extract_user_message(kwargs):
    for key in ("user_message", "prompt", "input", "query", "text", "content"):
        candidate = _stable_text(kwargs.get(key))
        if candidate:
            return candidate
    return None

def _extract_assistant_message(kwargs):
    for key in ("assistant_response", "response", "content", "text", "message"):
        candidate = kwargs.get(key)
        if isinstance(candidate, dict):
            candidate = candidate.get("content") or candidate.get("text") or candidate.get("message")
        normalized = _stable_text(candidate)
        if normalized:
            return normalized
    return None

def _bridge_payload(session_id, **payload):
    state = _state_for(session_id)
    cwd = payload.pop("cwd", None) or state.get("cwd")
    if cwd:
        state["cwd"] = cwd
    return {{"session_id": session_id, "_env": _collect_env(), "_tty": _detect_tty(), "cwd": cwd, **payload}}

def _spawn_bridge(payload):
    env = os.environ.copy()
    env.update(BRIDGE_ENV)
    bridged_env = payload.pop("_env", None)
    tty = payload.pop("_tty", None)
    if isinstance(bridged_env, dict):
        env.update({{key: value for key, value in bridged_env.items() if isinstance(value, str) and value}})
    if tty and not env.get("TTY"):
        env["TTY"] = tty
    try:
        process = subprocess.Popen(BRIDGE_ARGS, stdin=subprocess.PIPE, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, text=True, env=env, start_new_session=True)
        if process.stdin:
            process.stdin.write(json.dumps(payload, ensure_ascii=False))
            process.stdin.close()
    except Exception:
        return

def _emit(payload):
    if payload.get("hook_event_name") not in ENABLED_EVENTS:
        return
    threading.Thread(target=_spawn_bridge, args=(payload,), daemon=True).start()

def _emit_session_start(session_id, platform=None, model=None, message=None, cwd=None):
    state = _state_for(session_id)
    if state.get("did_emit_start"):
        return
    _emit(_bridge_payload(session_id, hook_event_name="SessionStart", platform=_stable_text(platform), model=_stable_text(model), message=_stable_text(message), cwd=cwd))
    state["did_emit_start"] = True

def _on_session_start(session_id=None, platform=None, model=None, **kwargs):
    resolved_id = _resolve_session_id(session_id, **kwargs)
    if resolved_id:
        _emit_session_start(resolved_id, platform=platform, model=model, message=_extract_user_message(kwargs), cwd=_resolve_cwd(kwargs))

def _on_pre_llm_call(session_id=None, user_message=None, **kwargs):
    resolved_id = _resolve_session_id(session_id, kwargs.get("task_id"), **kwargs)
    if not resolved_id:
        return None
    prompt = _stable_text(user_message) or _extract_user_message(kwargs)
    cwd = _resolve_cwd(kwargs)
    _emit_session_start(resolved_id, platform=kwargs.get("platform"), model=kwargs.get("model"), message=prompt, cwd=cwd)
    if prompt:
        _state_for(resolved_id)["last_user"] = prompt
    _emit(_bridge_payload(resolved_id, hook_event_name="UserPromptSubmit", prompt=prompt, cwd=cwd))
    return None

def _on_pre_tool_call(tool_name=None, args=None, task_id=None, **kwargs):
    resolved_id = _resolve_session_id(task_id, kwargs.get("session_id"), **kwargs)
    if resolved_id:
        _emit(_bridge_payload(resolved_id, hook_event_name="PreToolUse", tool_name=_stable_text(tool_name) or "Tool", tool_input=args if isinstance(args, dict) else None, cwd=_resolve_cwd(kwargs)))

def _on_post_tool_call(tool_name=None, args=None, result=None, task_id=None, **kwargs):
    resolved_id = _resolve_session_id(task_id, kwargs.get("session_id"), **kwargs)
    if resolved_id:
        error_text = None
        if isinstance(result, dict):
            error_text = _stable_text(result.get("error"))
        _emit(_bridge_payload(resolved_id, hook_event_name="PostToolUseFailure" if error_text else "PostToolUse", tool_name=_stable_text(tool_name) or "Tool", tool_input=args if isinstance(args, dict) else None, error=error_text, cwd=_resolve_cwd(kwargs)))

def _on_post_llm_call(session_id=None, assistant_response=None, **kwargs):
    resolved_id = _resolve_session_id(session_id, kwargs.get("task_id"), **kwargs)
    if not resolved_id:
        return
    reply = _stable_text(assistant_response) or _extract_assistant_message(kwargs)
    if reply:
        _state_for(resolved_id)["last_assistant"] = reply
        _emit(_bridge_payload(resolved_id, hook_event_name="Notification", notification_type="assistant_message", message=reply, cwd=_resolve_cwd(kwargs)))

def _on_session_end(session_id=None, completed=None, interrupted=None, platform=None, model=None, **kwargs):
    resolved_id = _resolve_session_id(session_id, kwargs.get("task_id"), **kwargs)
    if resolved_id:
        assistant = _state_for(resolved_id).get("last_assistant") or _extract_assistant_message(kwargs)
        _emit(_bridge_payload(resolved_id, hook_event_name="Stop", last_assistant_message=assistant, platform=_stable_text(platform), model=_stable_text(model), completed=bool(completed), interrupted=bool(interrupted), cwd=_resolve_cwd(kwargs)))

def _on_session_finalize(session_id=None, platform=None, model=None, **kwargs):
    resolved_id = _resolve_session_id(session_id, kwargs.get("task_id"), **kwargs)
    if resolved_id:
        assistant = _state_for(resolved_id).get("last_assistant") or _extract_assistant_message(kwargs)
        _emit(_bridge_payload(resolved_id, hook_event_name="SessionEnd", last_assistant_message=assistant, platform=_stable_text(platform), model=_stable_text(model), completed=True, interrupted=False, cwd=_resolve_cwd(kwargs)))
        _SESSION_STATE.pop(resolved_id, None)

def _on_session_reset(session_id=None, platform=None, model=None, **kwargs):
    resolved_id = _resolve_session_id(session_id, kwargs.get("task_id"), **kwargs)
    if resolved_id:
        _emit_session_start(resolved_id, platform=platform, model=model, message=_extract_user_message(kwargs), cwd=_resolve_cwd(kwargs))

def register(ctx):
    ctx.register_hook("on_session_start", _on_session_start)
    ctx.register_hook("pre_llm_call", _on_pre_llm_call)
    ctx.register_hook("pre_tool_call", _on_pre_tool_call)
    ctx.register_hook("post_tool_call", _on_post_tool_call)
    ctx.register_hook("post_llm_call", _on_post_llm_call)
    ctx.register_hook("on_session_end", _on_session_end)
    ctx.register_hook("on_session_finalize", _on_session_finalize)
    ctx.register_hook("on_session_reset", _on_session_reset)
"#
    );

    Ok(vec![("plugin.yaml", plugin_yaml), ("__init__.py", init_py)])
}

fn opencode_plugin_source(
    profile: &AgentIntegrationProfile,
) -> Result<String, Box<dyn std::error::Error>> {
    opencode_plugin_source_labeled(profile, None, None)
}

fn opencode_plugin_source_labeled(
    profile: &AgentIntegrationProfile,
    engine_label: Option<&str>,
    config_root: Option<&str>,
) -> Result<String, Box<dyn std::error::Error>> {
    let marker = marker(profile);
    let args_json = bridge_args_json(profile)?;
    let env_json = bridge_env_json_labeled(engine_label, config_root)?;
    let enabled_events_json = enabled_event_names_json(profile)?;
    opencode_plugin_source_from_parts(&marker, &args_json, &env_json, &enabled_events_json)
}

fn opencode_plugin_source_from_parts(
    marker: &str,
    args_json: &str,
    env_json: &str,
    enabled_events_json: &str,
) -> Result<String, Box<dyn std::error::Error>> {
    Ok(format!(
        r#"// {marker}
// Generated by AgentBro. Reinstall from settings if you need to refresh it.

const BRIDGE_ARGS = {args_json};
const BRIDGE_ENV = {env_json};
const ENABLED_EVENTS = new Set({enabled_events_json});
const ENV_KEYS = ["TERM_PROGRAM", "ITERM_SESSION_ID", "TERM_SESSION_ID", "TMUX", "TMUX_PANE", "KITTY_WINDOW_ID", "__CFBundleIdentifier", "CMUX_WORKSPACE_ID", "CMUX_SURFACE_ID", "CMUX_SOCKET_PATH"];

function isObject(value) {{
  return value !== null && typeof value === "object" && !Array.isArray(value);
}}
function stableString(value) {{
  if (value == null) return undefined;
  if (typeof value === "string") {{
    const trimmed = value.trim();
    return trimmed.length > 0 ? trimmed : undefined;
  }}
  try {{ return JSON.stringify(value); }} catch {{ return undefined; }}
}}
function capitalize(value) {{
  if (typeof value !== "string" || value.length === 0) return undefined;
  return value.charAt(0).toUpperCase() + value.slice(1);
}}
function collectBridgeEnv() {{
  const collected = {{}};
  for (const key of ENV_KEYS) {{
    const value = process.env[key];
    if (typeof value === "string" && value.length > 0) collected[key] = value;
  }}
  return collected;
}}
function detectTTY() {{
  try {{
    const {{ execSync }} = require("child_process");
    let walkPid = process.pid;
    for (let index = 0; index < 8; index += 1) {{
      const info = execSync(`ps -o tty=,ppid= -p ${{walkPid}}`, {{ timeout: 1000 }}).toString().trim();
      if (!info) break;
      const parts = info.split(/\s+/);
      const tty = parts[0];
      const ppid = Number.parseInt(parts[1] || "", 10);
      if (tty && tty !== "??" && tty !== "?") return tty.startsWith("/dev/") ? tty : `/dev/${{tty}}`;
      if (!Number.isFinite(ppid) || ppid <= 1) break;
      walkPid = ppid;
    }}
  }} catch {{}}
  return undefined;
}}
function makeBasePayload(sessionId, extra = {{}}) {{
  return {{ session_id: sessionId, agent: "opencode", _source: "opencode", _env: collectBridgeEnv(), _tty: detectedTTY, pid: process.pid, ...extra }};
}}
function normalizeQuestions(questions) {{
  if (!Array.isArray(questions)) return [];
  return questions.map((question) => ({{
    id: stableString(question?.id),
    header: stableString(question?.header),
    question: stableString(question?.question),
    options: Array.isArray(question?.options) ? question.options.map((option) => typeof option === "string" ? {{ label: option }} : option).filter(Boolean) : [],
    multiple: question?.multiple === true
  }})).filter((question) => question.question);
}}
function questionAnswerArrays(questions, answers) {{
  if (!isObject(answers)) return [];
  return Object.values(answers).map((value) => Array.isArray(value) ? value.map(stableString).filter(Boolean) : [stableString(value)].filter(Boolean)).filter((entry) => entry.length > 0);
}}
function toolNameForPermission(permission) {{
  if (permission === "bash") return "Bash";
  if (permission === "edit" || permission === "write") return "Write";
  return capitalize(permission) ?? "Permission";
}}
function permissionToolInput(properties) {{
  const patterns = Array.isArray(properties?.patterns) ? properties.patterns.map(stableString).filter(Boolean) : [];
  const input = {{}};
  if (patterns.length > 0) input.patterns = patterns;
  if (isObject(properties?.metadata)) input.metadata = properties.metadata;
  if (properties?.permission === "bash" && patterns.length > 0) {{
    input.command = patterns.join(" && ");
  }} else if ((properties?.permission === "edit" || properties?.permission === "write") && patterns.length > 0) {{
    input.file_path = patterns[0];
  }} else if (properties?.permission) {{
    input.permission_type = properties.permission;
  }}
  return Object.keys(input).length > 0 ? input : {{ permission_type: properties?.permission ?? "unknown" }};
}}

const detectedTTY = detectTTY();
const sessions = new Map();
const messageRoles = new Map();
function getSession(sessionID) {{
  return sessions.get(sessionID);
}}
function ensureSession(sessionID) {{
  if (!sessions.has(sessionID)) sessions.set(sessionID, {{ cwd: undefined, lastAssistantText: "", pendingTitle: undefined, parentID: undefined, _started: false, _lastAssistantNotifyAt: 0 }});
  return sessions.get(sessionID);
}}
function resolveSessionId(rawSessionID) {{
  const session = sessions.get(rawSessionID);
  if (!session) return null;
  return session.parentID ? `opencode-${{session.parentID}}` : `opencode-${{rawSessionID}}`;
}}

function mapEvent(event) {{
  const type = event?.type;
  const properties = isObject(event?.properties) ? event.properties : {{}};
  if (typeof type !== "string") return undefined;

  if (type === "session.created" && isObject(properties.info) && stableString(properties.info.id)) {{
    const rawSessionID = stableString(properties.info.id);
    const cwd = stableString(properties.info.directory);
    const parentID = stableString(properties.info.parentID);
    const session = ensureSession(rawSessionID);
    session.cwd = cwd;
    session.parentID = parentID;
    session._started = true;
    if (parentID) {{
      return makeBasePayload(`opencode-${{parentID}}`, {{ hook_event_name: "SubagentStart", agent_name: `subagent-${{rawSessionID}}`, description: "Subagent started" }});
    }}
    return makeBasePayload(`opencode-${{rawSessionID}}`, {{ hook_event_name: "SessionStart", cwd }});
  }}
  if (type === "session.deleted" && isObject(properties.info) && stableString(properties.info.id)) {{
    const rawSessionID = stableString(properties.info.id);
    const session = getSession(rawSessionID);
    const hadParent = !!session?.parentID;
    const parentID = session?.parentID;
    sessions.delete(rawSessionID);
    if (hadParent && parentID) {{
      return makeBasePayload(`opencode-${{parentID}}`, {{ hook_event_name: "SubagentStop", cwd: session?.cwd, agent_name: `subagent-${{rawSessionID}}`, description: "Subagent removed" }});
    }}
    if (!hadParent) {{
      return makeBasePayload(`opencode-${{rawSessionID}}`, {{ hook_event_name: "SessionEnd" }});
    }}
    return undefined;
  }}
  if (type === "session.updated" && isObject(properties.info) && stableString(properties.info.id)) {{
    const rawSessionID = stableString(properties.info.id);
    const session = ensureSession(rawSessionID);
    const isNew = !session._started;
    const cwd = stableString(properties.info.directory) ?? session.cwd;
    if (cwd) session.cwd = cwd;
    const title = stableString(properties.info.title);
    if (title && !title.startsWith("New session")) session.pendingTitle = title;
    const parentID = stableString(properties.info.parentID);
    if (parentID !== undefined) session.parentID = parentID;
    if (properties.info.time?.archived && !session.parentID) return makeBasePayload(`opencode-${{rawSessionID}}`, {{ hook_event_name: "SessionEnd", cwd }});
    if (isNew) {{
      session._started = true;
      if (parentID) {{
        return makeBasePayload(`opencode-${{parentID}}`, {{ hook_event_name: "SubagentStart", agent_name: `subagent-${{rawSessionID}}`, description: "Subagent started" }});
      }}
      return makeBasePayload(`opencode-${{rawSessionID}}`, {{ hook_event_name: "SessionStart", cwd }});
    }}
    return undefined;
  }}
  if (type === "session.status" && stableString(properties.sessionID)) {{
    const rawSessionID = stableString(properties.sessionID);
    if (properties.status?.type === "idle") {{
      const session = getSession(rawSessionID);
      if (!session) return undefined;
      if (session.parentID) {{
        const parentSessionId = `opencode-${{session.parentID}}`;
        sessions.delete(rawSessionID);
        return makeBasePayload(parentSessionId, {{ hook_event_name: "SubagentStop", cwd: session.cwd, agent_name: `subagent-${{rawSessionID}}`, description: "Subagent completed" }});
      }}
      return makeBasePayload(`opencode-${{rawSessionID}}`, {{ hook_event_name: "Stop", cwd: session.cwd, last_assistant_message: session.lastAssistantText || undefined, session_title: session.pendingTitle || undefined }});
    }}
    return undefined;
  }}
  if (type === "message.updated" && isObject(properties.info) && stableString(properties.info.id) && stableString(properties.info.sessionID)) {{
    messageRoles.set(stableString(properties.info.id), {{ role: stableString(properties.info.role), sessionID: stableString(properties.info.sessionID) }});
    return undefined;
  }}
  if (type === "message.part.updated" && isObject(properties.part) && stableString(properties.part.sessionID)) {{
    const rawSessionID = stableString(properties.part.sessionID);
    const session = getSession(rawSessionID);
    if (!session) return undefined;
    const sessionId = resolveSessionId(rawSessionID);
    if (!sessionId) return undefined;
    if (properties.part.type === "text" && stableString(properties.part.messageID)) {{
      const meta = messageRoles.get(stableString(properties.part.messageID));
      const text = stableString(properties.part.text);
      if (!meta || !text) return undefined;
      if (meta.role === "user") return makeBasePayload(sessionId, {{ hook_event_name: "UserPromptSubmit", cwd: session.cwd, prompt: text }});
      if (meta.role === "assistant") {{
        if (text !== session.lastAssistantText) {{
          session.lastAssistantText = text;
          const now = Date.now();
          if (!session._lastAssistantNotifyAt || now - session._lastAssistantNotifyAt >= 1000) {{
            session._lastAssistantNotifyAt = now;
            return makeBasePayload(sessionId, {{ hook_event_name: "Notification", cwd: session.cwd, notification_type: "assistant_message", message: text }});
          }}
        }}
      }}
      return undefined;
    }}
    if (properties.part.type === "tool") {{
      const toolName = capitalize(stableString(properties.part.tool)) ?? "Tool";
      const toolInput = properties.part.state?.input;
      const state = stableString(properties.part.state?.status);
      if (state === "running" || state === "pending") return makeBasePayload(sessionId, {{ hook_event_name: "PreToolUse", cwd: session.cwd, tool_name: toolName, tool_input: isObject(toolInput) || Array.isArray(toolInput) ? toolInput : undefined, tool_state: state }});
      if (state === "completed" || state === "error") return makeBasePayload(sessionId, {{ hook_event_name: "PostToolUse", cwd: session.cwd, tool_name: toolName, tool_input: isObject(toolInput) || Array.isArray(toolInput) ? toolInput : undefined, tool_state: state }});
    }}
  }}
  if (type === "permission.asked" && stableString(properties.id) && stableString(properties.sessionID)) {{
    const rawSessionID = stableString(properties.sessionID);
    const session = getSession(rawSessionID);
    if (!session) return undefined;
    const sessionId = resolveSessionId(rawSessionID);
    if (!sessionId) return undefined;
    return makeBasePayload(sessionId, {{ hook_event_name: "PermissionRequest", cwd: session.cwd, tool_name: toolNameForPermission(properties.permission), tool_input: permissionToolInput(properties), _opencode_request_id: stableString(properties.id) }});
  }}
  if (type === "question.asked" && stableString(properties.id) && stableString(properties.sessionID)) {{
    const rawSessionID = stableString(properties.sessionID);
    const session = getSession(rawSessionID);
    if (!session) return undefined;
    const sessionId = resolveSessionId(rawSessionID);
    if (!sessionId) return undefined;
    return makeBasePayload(sessionId, {{ hook_event_name: "PermissionRequest", cwd: session.cwd, tool_name: "AskUserQuestion", tool_input: {{ questions: normalizeQuestions(properties.questions) }}, _opencode_request_id: stableString(properties.id) }});
  }}
  if (type === "session.error" && isObject(properties) && stableString(properties.sessionID)) {{
    const rawSessionID = stableString(properties.sessionID);
    const session = getSession(rawSessionID);
    if (!session) return undefined;
    const sessionId = resolveSessionId(rawSessionID);
    if (!sessionId) return undefined;
    const errorMsg = stableString(properties.error?.message) ?? stableString(properties.error) ?? "Session error";
    return makeBasePayload(sessionId, {{ hook_event_name: "Error", cwd: session.cwd, message: errorMsg }});
  }}
  if (type === "session.compacted" && stableString(properties.sessionID)) {{
    const rawSessionID = stableString(properties.sessionID);
    const session = getSession(rawSessionID);
    if (!session) return undefined;
    const sessionId = resolveSessionId(rawSessionID);
    if (!sessionId) return undefined;
    return makeBasePayload(sessionId, {{ hook_event_name: "Notification", cwd: session.cwd, message: "Context compacted" }});
  }}

  if (type === "session.next.step.ended" && stableString(properties.sessionID)) {{
    const rawSessionID = stableString(properties.sessionID);
    const session = getSession(rawSessionID);
    if (!session) return undefined;
    const sessionId = resolveSessionId(rawSessionID);
    if (!sessionId) return undefined;
    const tokens = isObject(properties.tokens) ? properties.tokens : {{}};
    return makeBasePayload(sessionId, {{ hook_event_name: "TokenUsage", cwd: session.cwd, input_tokens: tokens.input, output_tokens: tokens.output, cost: properties.cost }});
  }}
  if (type === "session.next.step.failed" && stableString(properties.sessionID)) {{
    const rawSessionID = stableString(properties.sessionID);
    const session = getSession(rawSessionID);
    if (!session) return undefined;
    const sessionId = resolveSessionId(rawSessionID);
    if (!sessionId) return undefined;
    const errorMsg = stableString(properties.error?.message) ?? "Step failed";
    return makeBasePayload(sessionId, {{ hook_event_name: "Error", cwd: session.cwd, message: errorMsg }});
  }}
  if (type === "session.next.shell.started" && stableString(properties.sessionID) && stableString(properties.command)) {{
    const rawSessionID = stableString(properties.sessionID);
    const session = getSession(rawSessionID);
    if (!session) return undefined;
    const sessionId = resolveSessionId(rawSessionID);
    if (!sessionId) return undefined;
    return makeBasePayload(sessionId, {{ hook_event_name: "ShellExecutionStart", cwd: session.cwd, command: properties.command }});
  }}
  if (type === "session.next.shell.ended" && stableString(properties.sessionID)) {{
    const rawSessionID = stableString(properties.sessionID);
    const session = getSession(rawSessionID);
    if (!session) return undefined;
    const sessionId = resolveSessionId(rawSessionID);
    if (!sessionId) return undefined;
    return makeBasePayload(sessionId, {{ hook_event_name: "ShellExecutionEnd", cwd: session.cwd, command: "", output: stableString(properties.output) }});
  }}
  if (type === "session.next.compaction.started" && stableString(properties.sessionID)) {{
    const rawSessionID = stableString(properties.sessionID);
    const session = getSession(rawSessionID);
    if (!session) return undefined;
    const sessionId = resolveSessionId(rawSessionID);
    if (!sessionId) return undefined;
    const reason = stableString(properties.reason);
    const reasonText = (reason && reason.length > 0) ? reason : "auto";
    return makeBasePayload(sessionId, {{ hook_event_name: "Notification", cwd: session.cwd, message: `Compacting context (${{reasonText}})` }});
  }}
  if (type === "session.next.compaction.ended" && stableString(properties.sessionID)) {{
    const rawSessionID = stableString(properties.sessionID);
    const session = getSession(rawSessionID);
    if (!session) return undefined;
    const sessionId = resolveSessionId(rawSessionID);
    if (!sessionId) return undefined;
    return makeBasePayload(sessionId, {{ hook_event_name: "Notification", cwd: session.cwd, message: "Context compaction complete" }});
  }}
  if (type === "session.next.tool.failed" && stableString(properties.sessionID)) {{
    const rawSessionID = stableString(properties.sessionID);
    const session = getSession(rawSessionID);
    if (!session) return undefined;
    const sessionId = resolveSessionId(rawSessionID);
    if (!sessionId) return undefined;
    const errorMsg = stableString(properties.error?.message) ?? "Tool failed";
    const callID = stableString(properties.callID) ?? "unknown";
    return makeBasePayload(sessionId, {{ hook_event_name: "PostToolUseFailure", cwd: session.cwd, tool_name: `tool:${{callID}}`, message: errorMsg }});
  }}
  if (type === "session.next.reasoning.ended" && stableString(properties.sessionID) && stableString(properties.text)) {{
    const rawSessionID = stableString(properties.sessionID);
    const session = getSession(rawSessionID);
    if (!session) return undefined;
    const sessionId = resolveSessionId(rawSessionID);
    if (!sessionId) return undefined;
    return makeBasePayload(sessionId, {{ hook_event_name: "AgentThought", cwd: session.cwd, thought: properties.text }});
  }}
  if (type === "session.next.retried" && stableString(properties.sessionID)) {{
    const rawSessionID = stableString(properties.sessionID);
    const session = getSession(rawSessionID);
    if (!session) return undefined;
    const sessionId = resolveSessionId(rawSessionID);
    if (!sessionId) return undefined;
    const attempt = properties.attempt ?? "?";
    return makeBasePayload(sessionId, {{ hook_event_name: "Notification", cwd: session.cwd, message: `Retrying (attempt ${{attempt}})` }});
  }}
  if (type === "todo.updated" && stableString(properties.sessionID) && Array.isArray(properties.todos)) {{
    const rawSessionID = stableString(properties.sessionID);
    const session = getSession(rawSessionID);
    if (!session) return undefined;
    const sessionId = resolveSessionId(rawSessionID);
    if (!sessionId) return undefined;
    return makeBasePayload(sessionId, {{ hook_event_name: "Notification", cwd: session.cwd, message: `Todo updated: ${{properties.todos.length}} items` }});
  }}
  return undefined;
}}

async function runBridge(payload, captureResponse = false) {{
  const env = {{ ...(globalThis.process?.env ?? {{}}) }};
  Object.assign(env, BRIDGE_ENV);
  if (isObject(payload?._env)) Object.assign(env, payload._env);
  if (typeof payload?._tty === "string" && payload._tty.length > 0) env.TTY = payload._tty;
  const input = JSON.stringify(payload);
  try {{
    if (globalThis.Bun?.spawn) {{
      const subprocess = Bun.spawn(BRIDGE_ARGS, {{ stdin: new Response(input), stdout: captureResponse ? "pipe" : "ignore", stderr: "pipe", env }});
      const exitCode = await subprocess.exited;
      const stderr = subprocess.stderr ? (await new Response(subprocess.stderr).text()).trim() : "";
      if (exitCode !== 0) {{
        if (stderr) console.warn(`[AgentBro] bridge exited ${{exitCode}}: ${{stderr}}`);
        return null;
      }}
      if (!captureResponse || !subprocess.stdout) return null;
      const stdout = (await new Response(subprocess.stdout).text()).trim();
      if (!stdout) return null;
      try {{ return JSON.parse(stdout); }} catch {{ return null; }}
    }}
  }} catch (error) {{
    console.warn(`[AgentBro] Bun bridge spawn failed: ${{error?.message ?? error}}`);
  }}
  try {{
    const childProcess = await import("node:child_process");
    const {{ Buffer }} = await import("node:buffer");
    const stdoutChunks = [];
    const stderrChunks = [];
    const subprocess = childProcess.spawn(BRIDGE_ARGS[0], BRIDGE_ARGS.slice(1), {{
      env,
      windowsHide: true,
      stdio: ["pipe", captureResponse ? "pipe" : "ignore", "pipe"]
    }});
    if (captureResponse && subprocess.stdout) {{
      subprocess.stdout.on("data", (chunk) => stdoutChunks.push(chunk));
    }}
    if (subprocess.stderr) {{
      subprocess.stderr.on("data", (chunk) => stderrChunks.push(chunk));
    }}
    subprocess.stdin.end(input);
    const exitCode = await new Promise((resolve) => {{
      subprocess.on("error", (error) => {{
        console.warn(`[AgentBro] node bridge spawn failed: ${{error?.message ?? error}}`);
        resolve(-1);
      }});
      subprocess.on("close", resolve);
    }});
    if (exitCode !== 0) {{
      const stderr = Buffer.concat(stderrChunks).toString("utf8").trim();
      if (stderr) console.warn(`[AgentBro] node bridge exited ${{exitCode}}: ${{stderr}}`);
      return null;
    }}
    if (!captureResponse) return null;
    const stdout = Buffer.concat(stdoutChunks).toString("utf8").trim();
    if (!stdout) return null;
    try {{ return JSON.parse(stdout); }} catch {{ return null; }}
  }} catch (error) {{
    console.warn(`[AgentBro] bridge fallback failed: ${{error?.message ?? error}}`);
    return null;
  }}
}}

export const server = async ({{ client, serverUrl }}) => {{
  const internalFetch = client?._client?.getConfig?.()?.fetch ?? globalThis.fetch ?? null;
  const serverPort = Number.parseInt(serverUrl?.port || "", 10) || 4096;
  return {{
    name: "AgentBro",
    description: "Forward OpenCode hook events to AgentBro.",
    dispose: async () => {{
      for (const [rawSessionID, session] of sessions.entries()) {{
        if (session._started) {{
          const sessionId = session.parentID ? `opencode-${{session.parentID}}` : `opencode-${{rawSessionID}}`;
          const eventName = session.parentID ? "SubagentStop" : "SessionEnd";
          const payload = makeBasePayload(sessionId, {{
            hook_event_name: eventName,
            cwd: session.cwd,
            agent_name: session.parentID ? `subagent-${{rawSessionID}}` : undefined,
            last_assistant_message: session.lastAssistantText || undefined,
            session_title: session.pendingTitle || undefined
          }});
          await runBridge(payload, false);
        }}
      }}
      sessions.clear();
    }},
    event: async ({{ event }}) => {{
      const payload = mapEvent(event);
      if (!payload) return;
      if (!ENABLED_EVENTS.has(payload.hook_event_name)) return;
      const requestId = stableString(payload._opencode_request_id);
      if (payload.hook_event_name === "PermissionRequest" && payload.tool_name === "AskUserQuestion" && requestId && internalFetch) {{
        const response = await runBridge(payload, true);
        const answers = response?.hookSpecificOutput?.decision?.updatedInput?.answers ?? response?.hookSpecificOutput?.updatedInput?.answers;
        const answerArray = questionAnswerArrays(payload.tool_input?.questions ?? [], answers);
        if (answerArray.length === 0) return;
        await internalFetch(new Request(`http://localhost:${{serverPort}}/question/${{requestId}}/reply`, {{ method: "POST", headers: {{ "Content-Type": "application/json" }}, body: JSON.stringify({{ answers: answerArray }}) }})).catch(() => {{}});
        return;
      }}
      if (payload.hook_event_name === "PermissionRequest" && requestId && internalFetch) {{
        const response = await runBridge(payload, true);
        const behavior = stableString(response?.hookSpecificOutput?.decision?.behavior) ?? stableString(response?.hookSpecificOutput?.permissionDecision);
        if (!behavior) return;
        const reply = behavior === "allow" ? "once" : behavior === "allow_for_session" || behavior === "always" ? "always" : "reject";
        await internalFetch(new Request(`http://localhost:${{serverPort}}/permission/${{requestId}}/reply`, {{ method: "POST", headers: {{ "Content-Type": "application/json" }}, body: JSON.stringify({{ reply }}) }})).catch(() => {{}});
        return;
      }}
      await runBridge(payload, false);
    }},
    "shell.env": async (_input, output) => {{
      for (const key of ENV_KEYS) {{
        const value = process.env[key];
        if (typeof value === "string" && value.length > 0) output.env[key] = value;
      }}
      if (detectedTTY) output.env.TTY = detectedTTY;
    }}
  }};
}};

export default server;
"#
    ))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn opencode_registration_refuses_to_replace_malformed_settings() {
        let fixture =
            crate::skills::installer::TempInstallDir::create_in(&std::env::temp_dir()).unwrap();
        let config = fixture.path().join("opencode.json");
        let plugin = fixture.path().join("plugins").join("agentbro.js");
        let profile = opencode_profile();
        let original = format!("// {}\nconst previous = true;", marker(&profile));
        std::fs::create_dir(plugin.parent().unwrap()).unwrap();
        std::fs::write(&plugin, &original).unwrap();
        for invalid in [
            r#"{"plugin":["my-plugin"],"mcp":{ "#,
            r#"{"plugin":"keep this value","theme":"my-preset"}"#,
        ] {
            std::fs::write(&config, invalid).unwrap();
            assert!(update_plugin_file(&profile, &plugin, Some("// new source")).is_err());
            assert!(uninstall_at(&profile, &plugin).is_err());
            assert_eq!(std::fs::read_to_string(&config).unwrap(), invalid);
            assert_eq!(std::fs::read_to_string(&plugin).unwrap(), original);
            assert_eq!(
                install_health(&profile, &plugin),
                HookInstallHealth::SettingsCorrupted
            );
        }
    }

    #[test]
    fn opencode_registration_repairs_legacy_urls_and_keeps_plugin_options() {
        let fixture =
            crate::skills::installer::TempInstallDir::create_in(&std::env::temp_dir()).unwrap();
        let directory = fixture.path().join("配置 #");
        let config = directory.join("opencode.json");
        let plugin = directory.join("plugins").join("agentbro.js");
        let profile = opencode_profile();
        let source = format!("// {}", marker(&profile));
        let legacy = format!("file://{}", plugin.display());
        let url = reqwest::Url::from_file_path(&plugin).unwrap().to_string();
        assert!(url.contains("%20%23"), "{url}");
        let settings = serde_json::json!({
            "plugin": ["unrelated-agentbro-helper", [legacy, {"example": true}], plugin],
            "theme": "existing",
        });
        hook_manager::write_json_config(&config, &settings).unwrap();
        update_plugin_file(&profile, &plugin, Some(&source)).unwrap();
        let repaired = hook_manager::read_json_config(&config);
        assert_eq!(
            repaired["plugin"],
            serde_json::json!(["unrelated-agentbro-helper", [url, {"example": true}]])
        );
        assert_eq!(repaired["theme"], "existing");
        assert!(is_installed_at(&profile, &plugin));
        uninstall_at(&profile, &plugin).unwrap();
        assert!(!plugin.exists());
        assert_eq!(
            hook_manager::read_json_config(&config)["plugin"],
            serde_json::json!(["unrelated-agentbro-helper"])
        );
    }

    #[test]
    fn opencode_registration_keeps_unmanaged_plugin_and_settings_bytes() {
        let fixture =
            crate::skills::installer::TempInstallDir::create_in(&std::env::temp_dir()).unwrap();
        let config = fixture.path().join("opencode.json");
        let plugin = fixture.path().join("agentbro.js");
        let profile = opencode_profile();
        let existing = r#"{ "theme" : "example", "plugin" : ["agentbro-helper"] }"#;
        std::fs::write(&config, existing).unwrap();
        std::fs::write(&plugin, "// local plugin").unwrap();
        assert!(update_plugin_file(&profile, &plugin, Some("// new Hook")).is_err());
        uninstall_at(&profile, &plugin).unwrap();
        assert_eq!(std::fs::read_to_string(&config).unwrap(), existing);
        assert_eq!(std::fs::read_to_string(&plugin).unwrap(), "// local plugin");
    }

    #[test]
    fn harness_hook_health_detects_an_outdated_installed_bridge() {
        let fixture =
            crate::skills::installer::TempInstallDir::create_in(&std::env::temp_dir()).unwrap();
        let manifest = fixture.path().join("package.json");
        let profile = deepseek_harness_profile();
        let bridge = fixture
            .path()
            .join("node_modules/agentbro-bridge-deepseek-harness/index.js");
        std::fs::create_dir_all(bridge.parent().unwrap()).unwrap();
        std::fs::write(
            &manifest,
            r#"{"dsh":{"profile":{"bundles":["agentbro-bridge-deepseek-harness"]}}}"#,
        )
        .unwrap();
        assert_eq!(
            install_health(&profile, &manifest),
            HookInstallHealth::NotInstalled
        );

        std::fs::write(&bridge, b"export function apply() {}").unwrap();
        assert!(is_installed_at(&profile, &manifest));
        assert_eq!(
            install_health(&profile, &manifest),
            HookInstallHealth::NeedsReinstall
        );

        std::fs::write(&bridge, include_bytes!("deepseek_harness_bridge.js")).unwrap();
        assert_eq!(
            install_health(&profile, &manifest),
            HookInstallHealth::NeedsReinstall
        );

        let endpoint = crate::hook_endpoint::current();
        let package_manifest = bridge.with_file_name("package.json");
        std::fs::write(
            &package_manifest,
            serde_json::to_vec(&serde_json::json!({
                "agentbroHookPort": if endpoint.tcp_port == 12345 { 12346 } else { 12345 },
                "agentbroHookSocket": format!("{}.other", endpoint.socket_path)
            }))
            .unwrap(),
        )
        .unwrap();
        assert!(is_installed_at(&profile, &manifest));
        assert_eq!(
            install_health(&profile, &manifest),
            HookInstallHealth::NeedsReinstall
        );

        std::fs::write(
            package_manifest,
            serde_json::to_vec(&serde_json::json!({
                "agentbroHookPort": endpoint.tcp_port,
                "agentbroHookSocket": endpoint.socket_path
            }))
            .unwrap(),
        )
        .unwrap();
        assert_eq!(
            install_health(&profile, &manifest),
            HookInstallHealth::Installed
        );
    }

    #[test]
    fn json_hook_install_preserves_malformed_settings() {
        let fixture =
            crate::skills::installer::TempInstallDir::create_in(&std::env::temp_dir()).unwrap();
        let path = fixture.path().join("settings.json");
        let original = br#"{"model":"user-model","hooks":{"PreToolUse": ["#;
        std::fs::write(&path, original).unwrap();

        let result = update_nested_json_hooks(&claude_code_profile(), &path, "agentbro-bridge");

        assert_eq!(std::fs::read(&path).unwrap(), original);
        assert!(result
            .unwrap_err()
            .to_string()
            .contains(&path.display().to_string()));
    }

    #[test]
    fn json_hook_uninstall_preserves_malformed_settings() {
        let fixture =
            crate::skills::installer::TempInstallDir::create_in(&std::env::temp_dir()).unwrap();
        let path = fixture.path().join("settings.json");
        let original = br#"{"model":"user-model","hooks":{"PreToolUse": ["#;
        for profile in [claude_code_profile(), copilot_profile()] {
            std::fs::write(&path, original).unwrap();

            let result = uninstall_at(&profile, &path);

            assert_eq!(std::fs::read(&path).unwrap(), original);
            assert!(result
                .unwrap_err()
                .to_string()
                .contains(&path.display().to_string()));
        }
    }

    #[test]
    fn json_hook_updates_preserve_incompatible_settings() {
        let fixture =
            crate::skills::installer::TempInstallDir::create_in(&std::env::temp_dir()).unwrap();
        let path = fixture.path().join("settings.json");
        let profile = copilot_profile();
        let event = profile.events[0].name;
        for (settings, reason) in [
            (serde_json::json!([]), "root must be an object".to_string()),
            (
                serde_json::json!({"hooks": true}),
                "hooks must be an object".to_string(),
            ),
            (
                serde_json::json!({"hooks": {(event): {"command": "user-hook"}}}),
                format!("hooks.{event} must be an array"),
            ),
        ] {
            let original = serde_json::to_vec(&settings).unwrap();
            std::fs::write(&path, &original).unwrap();

            let error =
                update_json_hooks(&profile, &path, "agentbro-bridge --source copilot", true)
                    .unwrap_err()
                    .to_string();
            assert!(error.contains(&reason), "{error}");
            assert!(error.contains(&path.display().to_string()), "{error}");
            assert!(uninstall_at(&profile, &path).is_err());
            assert_eq!(std::fs::read(&path).unwrap(), original);
            assert_eq!(
                install_health(&profile, &path),
                HookInstallHealth::SettingsCorrupted
            );
        }
    }

    #[test]
    fn json_hook_install_and_removal_preserve_user_settings() {
        let fixture =
            crate::skills::installer::TempInstallDir::create_in(&std::env::temp_dir()).unwrap();
        let path = fixture.path().join("settings.json");
        let profile = claude_code_profile();
        let command = "agentbro-bridge --source claude-code";
        uninstall_at(&profile, &path).unwrap();
        assert!(!path.exists());
        update_nested_json_hooks(&profile, &path, command).unwrap();
        assert!(is_installed_at(&profile, &path));

        let original = r#"{
  "model": "user-model",
  "hooks": {
    "PreToolUse": [{"matcher": "Read", "hooks": [{"type": "command", "command": "user-hook"}]}],
    "UserDefined": []
  }
}
"#;
        std::fs::write(&path, original).unwrap();
        uninstall_at(&profile, &path).unwrap();
        assert_eq!(std::fs::read_to_string(&path).unwrap(), original);

        let settings: Value = serde_json::from_str(original).unwrap();
        update_nested_json_hooks(&profile, &path, command).unwrap();
        uninstall_at(&profile, &path).unwrap();
        let after: Value = serde_json::from_slice(&std::fs::read(&path).unwrap()).unwrap();
        assert_eq!(after, settings);
    }

    #[test]
    fn json_hook_flat_install_keeps_user_hooks_and_the_existing_command_order() {
        let fixture =
            crate::skills::installer::TempInstallDir::create_in(&std::env::temp_dir()).unwrap();
        let path = fixture.path().join("hooks.json");
        let profile = copilot_profile();
        let event = profile.events[0].name;
        let original = serde_json::json!({"hooks": {(event): [{"command": "user-hook"}]}});
        for prepend in [true, false] {
            std::fs::write(&path, serde_json::to_vec(&original).unwrap()).unwrap();

            update_json_hooks(&profile, &path, "agentbro-bridge --source copilot", prepend)
                .unwrap();

            let after: Value = serde_json::from_slice(&std::fs::read(&path).unwrap()).unwrap();
            let entries = after["hooks"][event].as_array().unwrap();
            assert_eq!(entries.len(), 2);
            assert_eq!(entries[usize::from(prepend)]["command"], "user-hook");
            uninstall_at(&profile, &path).unwrap();
            let after: Value = serde_json::from_slice(&std::fs::read(&path).unwrap()).unwrap();
            assert_eq!(after, original);
        }
    }

    #[cfg(windows)]
    #[test]
    fn json_hook_updates_preserve_a_settings_file_locked_by_another_writer() {
        use std::os::windows::fs::OpenOptionsExt;

        let fixture =
            crate::skills::installer::TempInstallDir::create_in(&std::env::temp_dir()).unwrap();
        let path = fixture.path().join("settings.json");
        let original = br#"{"model":"user-model"}"#;
        let profile = claude_code_profile();
        std::fs::write(&path, original).unwrap();
        let locked = std::fs::OpenOptions::new()
            .read(true)
            .share_mode(0)
            .open(&path)
            .unwrap();

        let error = update_nested_json_hooks(&profile, &path, "agentbro-bridge")
            .unwrap_err()
            .to_string();
        assert!(
            error.contains("Could not read JSON configuration"),
            "{error}"
        );
        assert!(error.contains(&path.display().to_string()), "{error}");
        assert!(uninstall_at(&profile, &path).is_err());
        drop(locked);
        assert_eq!(std::fs::read(&path).unwrap(), original);
    }

    #[cfg(target_os = "windows")]
    #[test]
    #[ignore = "requires Git Bash"]
    fn windows_claude_hook_keeps_paths_through_git_bash() {
        let bash = std::env::var_os("CLAUDE_CODE_GIT_BASH_PATH")
            .map(PathBuf::from)
            .unwrap_or_else(|| {
                PathBuf::from(std::env::var_os("ProgramFiles").unwrap()).join("Git/bin/bash.exe")
            });
        let profile = claude_code_profile();
        for (bridge, config_root) in [
            (
                r"C:\Users\Name\.agentbro\bin\agentbro-bridge.exe",
                r"C:\Users\Name\.claude",
            ),
            (
                r"C:\Users\User Name\.agentbro\bin\agentbro-bridge.exe",
                r"\\?\C:\Users\User Name\Claude Settings",
            ),
        ] {
            let command = bridge_command_for(
                &profile,
                Path::new(bridge),
                Some("Test Engine"),
                Some(config_root),
            );
            let output = std::process::Command::new(&bash)
                .args(["-c", &format!("printf '%s\\n' {command}")])
                .output()
                .unwrap();
            assert!(
                output.status.success(),
                "{}",
                String::from_utf8_lossy(&output.stderr)
            );
            let expected_bridge = bridge.replace('\\', "/");
            let expected_root = config_root
                .strip_prefix(r"\\?\")
                .unwrap_or(config_root)
                .replace('\\', "/");
            assert_eq!(
                String::from_utf8(output.stdout)
                    .unwrap()
                    .lines()
                    .collect::<Vec<_>>(),
                [
                    expected_bridge.as_str(),
                    "--source",
                    "claude-code",
                    "--engine-label",
                    "Test Engine",
                    "--config-root",
                    expected_root.as_str()
                ]
            );
        }
    }

    #[test]
    fn toml_cleanup_removes_only_agentbro_hooks() {
        let input = r#"[providers]
name = "keep"

[[hooks]]
event = "SessionStart"
command = "/usr/bin/other"

[[hooks]]
event = "PreToolUse"
command = "/Users/me/.agentbro/bin/agentbro-bridge --source kimi"

[models.default]
name = "also keep"
"#;

        let segments = super::super::toml_hooks::parse_segments(input);
        let cleaned = super::super::toml_hooks::rebuild(&segments, &[], MARKER_PREFIX);
        assert!(cleaned.contains("/usr/bin/other"));
        assert!(cleaned.contains("[providers]"));
        assert!(cleaned.contains("[models.default]"));
        assert!(!cleaned.contains("agentbro-bridge"));
    }

    #[test]
    fn remove_toml_hooks_cleans_legacy_vibe_island_hooks() {
        let tmp = std::env::temp_dir().join(format!(
            "agentbro-kimi-remove-legacy-vibe-{}.toml",
            std::process::id()
        ));
        let original = r#"default_model = "x"

# --- vibe-island Kimi hooks START (managed, do not edit) ---
[[hooks]]
event = "UserPromptSubmit"
command = "/Users/me/.vibe-island/bin/vibe-island-bridge --source kimi"
timeout = 30
# --- vibe-island Kimi hooks END ---

[[hooks]]
event = "PostToolUse"
command = "/usr/local/bin/user-hook.sh"
matcher = "Shell"
"#;
        std::fs::write(&tmp, original).expect("write fixture");

        remove_toml_hooks(&tmp).expect("remove toml hooks");

        let after = std::fs::read_to_string(&tmp).expect("read after");
        assert!(after.contains("default_model"));
        assert!(after.contains("/usr/local/bin/user-hook.sh"));
        assert!(!after.contains("vibe-island"));
        assert!(!after.contains(".vibe-island"));
        assert!(!after.contains("vibe-island-bridge"));

        let _ = std::fs::remove_file(&tmp);
    }

    #[test]
    fn legacy_sentinel_cleanup_preserves_surrounding_toml() {
        let input = r#"[providers]
name = "keep"
# [AGENTBRO-START]
[[hooks]]
event = "pre_tool_use"
command = "agentbro"
# [AGENTBRO-END]
[models.default]
name = "also keep"
"#;

        let cleaned = strip_legacy_sentinel_block(input);
        assert!(cleaned.contains("[providers]"));
        assert!(cleaned.contains("[models.default]"));
        assert!(!cleaned.contains("pre_tool_use"));
    }

    #[test]
    fn json_cleanup_preserves_other_hooks() {
        let mut settings = serde_json::json!({
            "hooks": {
                "Notification": [
                    {
                        "matcher": "*",
                        "hooks": [
                            {
                                "type": "command",
                                "command": "/usr/bin/env AGENTBRO_CONFIG_ROOT='/Users/me/.claude' '/Users/me/.agentbro/bin/agentbro-bridge'"
                            },
                            {
                                "type": "command",
                                "command": "/usr/local/bin/custom-notifier --source claude"
                            }
                        ]
                    },
                    {
                        "matcher": "*",
                        "hooks": [
                            {
                                "type": "command",
                                "command": "/Users/me/bin/personal-hook"
                            }
                        ]
                    }
                ]
            }
        });

        strip_json_hooks(&mut settings);

        let entries = settings["hooks"]["Notification"].as_array().unwrap();
        let commands: Vec<&str> = entries
            .iter()
            .flat_map(|entry| entry["hooks"].as_array().unwrap())
            .filter_map(|hook| hook["command"].as_str())
            .collect();

        assert_eq!(commands.len(), 2);
        assert!(commands
            .iter()
            .any(|command| command.contains("custom-notifier")));
        assert!(commands
            .iter()
            .any(|command| command.contains("personal-hook")));
        assert!(!commands
            .iter()
            .any(|command| command.contains("agentbro-bridge")));
    }

    #[test]
    fn collect_commands_handles_top_level_event_array() {
        // Regression: json_event_has_current_profile_command passes the event's
        // array (hooks["SessionStart"]) straight in. collect must recurse into a
        // top-level array, not just objects, or every per-event check sees zero
        // commands and the profile is wrongly reported as needing reinstall.
        let entries = serde_json::json!([
            {
                "matcher": "*",
                "hooks": [
                    {
                        "type": "command",
                        "command": "/usr/bin/env AGENTBRO_HOOK_PORT=17894 /Users/me/.agentbro/bin/agentbro-bridge --source claude-code"
                    }
                ]
            }
        ]);

        let mut commands = Vec::new();
        collect_json_agentbro_commands(&entries, &mut commands);

        assert_eq!(commands.len(), 1);
        assert!(commands[0].contains("agentbro-bridge"));
    }

    #[test]
    fn source_matching_does_not_match_prefixes() {
        let command = "/usr/bin/env AGENTBRO_HOOK_PORT=17894 /Users/me/.agentbro/bin/agentbro-bridge --source qoder-cli";

        assert!(command_source_matches(command, "qoder-cli"));
        assert!(!command_source_matches(command, "qoder"));
        assert!(command_source_matches(
            "/Users/me/.agentbro/bin/agentbro-bridge --source=qoder",
            "qoder"
        ));
    }

    #[test]
    fn antigravity_profile_replaces_legacy_approval_hook_with_lifecycle_hooks() {
        let path = std::env::temp_dir().join(format!(
            "agentbro-antigravity-hooks-{}-{}.json",
            std::process::id(),
            uuid::Uuid::new_v4()
        ));
        std::fs::write(
            &path,
            serde_json::to_vec(&serde_json::json!({
                "personal-linter": {
                    "PreToolUse": [{
                        "matcher": "run_command",
                        "hooks": [{
                            "type": "command",
                            "command": "/usr/local/bin/personal-linter"
                        }]
                    }]
                },
                "agentbro": {
                    "PreToolUse": [{
                        "matcher": "*",
                        "hooks": [{
                            "type": "command",
                            "command": "/Users/me/.agentbro/bin/agentbro-bridge --source antigravity --event PreToolUse",
                            "timeout": 21_600
                        }]
                    }]
                }
            }))
            .unwrap(),
        )
        .unwrap();
        let profile = antigravity_profile();
        let command = "/usr/bin/env AGENTBRO_HOOK_PORT=17894 /Users/me/.agentbro/bin/agentbro-bridge --source antigravity";

        update_antigravity_json_hooks(&profile, &path, command).unwrap();
        let first = std::fs::read_to_string(&path).unwrap();
        update_antigravity_json_hooks(&profile, &path, command).unwrap();
        let second = std::fs::read_to_string(&path).unwrap();
        let settings: Value = serde_json::from_str(&second).unwrap();

        assert_eq!(first, second);
        assert_eq!(
            settings["personal-linter"]["PreToolUse"][0]["hooks"][0]["command"],
            "/usr/local/bin/personal-linter"
        );
        assert!(settings["agentbro"].get("PreToolUse").is_none());
        assert!(
            settings["agentbro"]["PostToolUse"][0]["hooks"][0]["command"]
                .as_str()
                .unwrap()
                .contains("--event PostToolUse")
        );
        assert!(settings["agentbro"]["PreInvocation"][0]
            .get("hooks")
            .is_none());
        assert!(settings["agentbro"]["Stop"][0]["command"]
            .as_str()
            .unwrap()
            .contains("--event Stop"));

        remove_antigravity_json_hooks(&profile, &path).unwrap();
        let removed: Value =
            serde_json::from_str(&std::fs::read_to_string(&path).unwrap()).unwrap();
        assert!(removed.get("agentbro").is_none());
        assert!(removed.get("personal-linter").is_some());
        let _ = std::fs::remove_file(path);
    }

    #[test]
    fn antigravity_profile_rejects_an_unmanaged_name_collision() {
        let path = std::env::temp_dir().join(format!(
            "agentbro-antigravity-conflict-{}-{}.json",
            std::process::id(),
            uuid::Uuid::new_v4()
        ));
        std::fs::write(
            &path,
            serde_json::to_vec(&serde_json::json!({
                "agentbro": {
                    "Stop": [{
                        "type": "command",
                        "command": "/usr/local/bin/not-agentbro"
                    }]
                }
            }))
            .unwrap(),
        )
        .unwrap();

        let error = update_antigravity_json_hooks(
            &antigravity_profile(),
            &path,
            "/Users/me/.agentbro/bin/agentbro-bridge --source antigravity",
        )
        .expect_err("unmanaged collision must fail");

        assert!(error.to_string().contains("already used"));
        let _ = std::fs::remove_file(path);
    }

    #[test]
    fn legacy_antigravity_cleanup_preserves_user_hooks() {
        let path = std::env::temp_dir().join(format!(
            "agentbro-antigravity-legacy-{}-{}.json",
            std::process::id(),
            uuid::Uuid::new_v4()
        ));
        std::fs::write(
            &path,
            serde_json::to_vec(&serde_json::json!({
                "hooks": {
                    "PreToolUse": [
                        {
                            "type": "command",
                            "command": "/Users/me/.agentbro/bin/agentbro-bridge --source antigravity"
                        },
                        {
                            "type": "command",
                            "command": "/usr/local/bin/personal-hook"
                        }
                    ]
                }
            }))
            .unwrap(),
        )
        .unwrap();

        remove_legacy_antigravity_hooks_at(&path).unwrap();
        let settings: Value =
            serde_json::from_str(&std::fs::read_to_string(&path).unwrap()).unwrap();
        let entries = settings["hooks"]["PreToolUse"].as_array().unwrap();

        assert_eq!(entries.len(), 1);
        assert_eq!(
            entries[0]["command"],
            serde_json::json!("/usr/local/bin/personal-hook")
        );
        let _ = std::fs::remove_file(path);
    }

    #[test]
    fn profile_json_cleanup_preserves_other_agentbro_sources() {
        let mut settings = serde_json::json!({
            "hooks": {
                "session_start": [
                    {
                        "command": "/usr/bin/env AGENTBRO_HOOK_PORT=17894 /Users/me/.agentbro/bin/agentbro-bridge --source qoder"
                    },
                    {
                        "type": "command",
                        "command": "/usr/bin/env AGENTBRO_HOOK_PORT=17894 /Users/me/.agentbro/bin/agentbro-bridge --source qoder-cli"
                    }
                ]
            }
        });

        strip_json_hooks_for_profile(&mut settings, &qoder_profile());

        let entries = settings["hooks"]["session_start"].as_array().unwrap();
        let commands: Vec<&str> = entries
            .iter()
            .filter_map(|entry| entry["command"].as_str())
            .collect();

        assert_eq!(commands.len(), 1);
        assert!(commands[0].contains("--source qoder-cli"));
    }

    #[test]
    fn qoder_hook_presence_only_counts_entries_for_the_selected_edition() {
        let fixture =
            crate::skills::installer::TempInstallDir::create_in(&std::env::temp_dir()).unwrap();
        let path = fixture.path().join("settings.json");
        let settings = serde_json::json!({
            "hooks": {
                "SessionStart": [{"hooks": [{
                    "type": "command",
                    "command": "agentbro-bridge --source qoder-desktop"
                }]}]
            }
        });
        std::fs::write(&path, settings.to_string()).unwrap();

        assert!(is_installed_at(&qoder_desktop_profile(), &path));
        assert!(!is_installed_at(&qoder_profile(), &path));
        assert!(!is_installed_at(&qoder_cli_profile(), &path));
    }

    #[test]
    fn qoder_cli_repair_replaces_flat_hooks_and_preserves_other_commands() {
        let fixture =
            crate::skills::installer::TempInstallDir::create_in(&std::env::temp_dir()).unwrap();
        let path = fixture.path().join("settings.json");
        let old_cli = "agentbro-bridge --source qoder-cli";
        let other_hooks = serde_json::json!({"matcher": "Read", "hooks": [
            {"type": "command", "command": "echo user-hook"},
            {"type": "command", "command": "agentbro-bridge --source qoder"},
            {"type": "command", "command": "agentbro-bridge --source qoder-desktop"}
        ]});
        let settings = serde_json::json!({
            "hooks": {"PreToolUse": [{"type": "command", "command": old_cli}, other_hooks]}
        });
        std::fs::write(&path, settings.to_string()).unwrap();

        let profile = qoder_cli_profile();
        assert_eq!(
            install_health(&profile, &path),
            HookInstallHealth::NeedsReinstall
        );
        let updated = update_nested_json_hooks(&profile, &path, old_cli).unwrap();
        let hooks = &updated["hooks"];
        assert_eq!(hooks["PreToolUse"].as_array().unwrap().len(), 2);
        assert_eq!(hooks["PreToolUse"][0], other_hooks);
        for event in [
            "SessionStart",
            "SessionEnd",
            "UserPromptSubmit",
            "PermissionRequest",
        ] {
            assert_eq!(hooks[event][0]["hooks"][0]["command"], old_cli);
        }
        assert_eq!(hooks["PermissionRequest"][0]["hooks"][0]["timeout"], 600);
    }

    #[test]
    fn qoder_profile_writes_nested_official_hooks() {
        let settings = serde_json::json!({
            "hooks": {
                "SessionStart": [
                    {
                        "hooks": [
                            {
                                "type": "command",
                                "command": "/usr/bin/env AGENTBRO_HOOK_PORT=17894 /Users/me/.agentbro/bin/agentbro-bridge --source qoder-cli"
                            }
                        ]
                    },
                    {
                        "command": "/usr/bin/env AGENTBRO_HOOK_PORT=17894 /Users/me/.agentbro/bin/agentbro-bridge --source qoder"
                    }
                ],
                "session_start": [
                    {
                        "command": "/usr/bin/env AGENTBRO_HOOK_PORT=17894 /Users/me/.agentbro/bin/agentbro-bridge --source qoder"
                    }
                ]
            }
        });
        let suffix = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let path = std::env::temp_dir().join(format!(
            "agentbro-qoder-profile-{}-{suffix}.json",
            std::process::id()
        ));
        std::fs::write(&path, serde_json::to_string(&settings).unwrap()).unwrap();

        let updated = update_nested_json_hooks(
            &qoder_profile(),
            &path,
            "/usr/bin/env AGENTBRO_HOOK_PORT=17894 /Users/me/.agentbro/bin/agentbro-bridge --source qoder",
        )
        .unwrap();

        let session_start = updated["hooks"]["SessionStart"].as_array().unwrap();
        assert_eq!(session_start.len(), 2);
        assert!(session_start[0]["hooks"][0]["command"]
            .as_str()
            .unwrap()
            .contains("--source qoder-cli"));
        assert!(session_start[1]["hooks"][0]["command"]
            .as_str()
            .unwrap()
            .contains("--source qoder"));
        assert_eq!(
            updated["hooks"]["PreToolUse"][0]["matcher"],
            serde_json::json!("*")
        );
        assert!(updated["hooks"].get("session_start").is_none());

        let _ = std::fs::remove_file(path);
    }

    #[test]
    fn workbuddy_profile_uses_settings_json_nested_hooks() {
        let profile = workbuddy_profile(WorkBuddyEdition::China);
        assert_eq!(profile.configuration_path, ".workbuddy/settings.json");
        assert!(matches!(
            profile.installation_kind,
            InstallationKind::JsonHooks { nested: true, .. }
        ));

        let settings = serde_json::json!({
            "hooks": {
                "SessionStart": [
                    {
                        "hooks": [
                            {
                                "type": "command",
                                "command": "/Users/me/.codeisland/codeisland-bridge --source workbuddy"
                            }
                        ],
                        "matcher": "*"
                    }
                ]
            }
        });
        let suffix = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let path = std::env::temp_dir().join(format!(
            "agentbro-workbuddy-profile-{}-{suffix}.json",
            std::process::id()
        ));
        std::fs::write(&path, serde_json::to_string(&settings).unwrap()).unwrap();

        let updated = update_nested_json_hooks(
            &profile,
            &path,
            "/usr/bin/env AGENTBRO_HOOK_PORT=17894 /Users/me/.agentbro/bin/agentbro-bridge --source workbuddy",
        )
        .unwrap();

        let session_start = updated["hooks"]["SessionStart"].as_array().unwrap();
        assert_eq!(session_start.len(), 2);
        assert!(session_start[0]["hooks"][0]["command"]
            .as_str()
            .unwrap()
            .contains("codeisland-bridge"));
        assert!(session_start[1]["hooks"][0]["command"]
            .as_str()
            .unwrap()
            .contains("--source workbuddy"));
        assert_eq!(
            updated["hooks"]["PreToolUse"][0]["matcher"],
            serde_json::json!("*")
        );
        assert!(updated["hooks"].get("PermissionRequest").is_some());

        let _ = std::fs::remove_file(path);
    }

    #[test]
    fn workbuddy_ai_hooks_use_separate_settings_and_observe_confirmations() {
        let domestic = profile_for_agent("workbuddy").unwrap();
        let global = profile_for_agent("workbuddy-ai").unwrap();

        assert!(configuration_url(&domestic).ends_with(".workbuddy/settings.json"));
        assert!(configuration_url(&global).ends_with(".workbuddy-ai/settings.json"));
        assert_eq!(global.source, "workbuddy-ai");
        assert!(global
            .events
            .iter()
            .any(|event| event.name == "Notification"));
        assert!(!global
            .events
            .iter()
            .any(|event| event.name == "PermissionRequest"));
        assert!(domestic
            .events
            .iter()
            .any(|event| event.name == "PermissionRequest"));
    }

    #[test]
    fn zcode_profile_writes_hooks_under_events_object() {
        let profile = zcode_profile();
        assert_eq!(profile.configuration_path, ".zcode/cli/config.json");
        assert!(matches!(
            profile.installation_kind,
            InstallationKind::ZcodeJsonHooks
        ));

        let settings = serde_json::json!({
            "model": "keep-me",
            "hooks": {
                "enabled": false,
                "events": {
                    "SessionStart": [
                        {
                            "hooks": [
                                {
                                    "type": "command",
                                    "command": "/usr/local/bin/personal-zcode-hook"
                                }
                            ]
                        }
                    ]
                }
            }
        });
        let suffix = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let path = std::env::temp_dir().join(format!(
            "agentbro-zcode-profile-{}-{suffix}.json",
            std::process::id()
        ));
        std::fs::write(&path, serde_json::to_string(&settings).unwrap()).unwrap();

        let updated = update_zcode_json_hooks(
            &profile,
            &path,
            "/usr/bin/env AGENTBRO_HOOK_PORT=17894 /Users/me/.agentbro/bin/agentbro-bridge --source zcode",
        )
        .unwrap();

        assert_eq!(updated["model"], "keep-me");
        assert_eq!(updated["hooks"]["enabled"], true);
        assert_eq!(
            updated["hooks"]["events"]["SessionStart"]
                .as_array()
                .unwrap()
                .len(),
            2
        );
        assert!(
            updated["hooks"]["events"]["SessionStart"][1]["hooks"][0]["command"]
                .as_str()
                .unwrap()
                .contains("--source zcode")
        );
        assert!(updated["hooks"]["events"]["PreToolUse"][0]
            .get("matcher")
            .is_none());
        assert_eq!(
            updated["hooks"]["events"]["PermissionRequest"][0]["hooks"][0]["timeout"],
            21_600
        );
        for event in ZCODE_EVENTS {
            assert!(
                updated["hooks"]["events"].get(event.name).is_some(),
                "missing ZCode event {}",
                event.name
            );
        }

        let _ = std::fs::remove_file(path);
    }

    #[test]
    fn zcode_cleanup_preserves_unmanaged_hooks() {
        let profile = zcode_profile();
        let mut settings = serde_json::json!({
            "hooks": {
                "events": {
                    "PreToolUse": [
                        {
                            "matcher": "Bash",
                            "hooks": [
                                {
                                    "type": "command",
                                    "command": "/Users/me/.agentbro/bin/agentbro-bridge --source zcode"
                                },
                                {
                                    "type": "command",
                                    "command": "/usr/local/bin/shared-personal-hook"
                                }
                            ]
                        },
                        {
                            "hooks": [{
                                "type": "command",
                                "command": "/usr/local/bin/personal-hook"
                            }]
                        }
                    ]
                }
            }
        });

        strip_zcode_json_hooks_for_profile(&mut settings, &profile);

        let entries = settings["hooks"]["events"]["PreToolUse"]
            .as_array()
            .unwrap();
        assert_eq!(entries.len(), 2);
        assert_eq!(
            entries[0]["hooks"][0]["command"],
            "/usr/local/bin/shared-personal-hook"
        );
        assert_eq!(entries[0]["matcher"], "Bash");
        assert_eq!(
            entries[1]["hooks"][0]["command"],
            "/usr/local/bin/personal-hook"
        );
    }

    #[test]
    fn zcode_disabled_hooks_are_not_reported_as_installed() {
        let profile = zcode_profile();
        let settings = serde_json::json!({
            "hooks": {
                "enabled": false,
                "events": {
                    "SessionStart": [{
                        "hooks": [{
                            "type": "command",
                            "command": "/Users/me/.agentbro/bin/agentbro-bridge --source zcode"
                        }]
                    }]
                }
            }
        });
        let suffix = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let path = std::env::temp_dir().join(format!(
            "agentbro-zcode-disabled-{}-{suffix}.json",
            std::process::id()
        ));
        std::fs::write(&path, serde_json::to_string(&settings).unwrap()).unwrap();

        assert!(!zcode_json_hooks_contain_profile(&profile, &path));
        assert_eq!(
            zcode_json_hooks_health(&profile, &path),
            HookInstallHealth::NeedsReinstall
        );

        let _ = std::fs::remove_file(path);
    }

    #[test]
    fn zcode_install_rejects_malformed_config_without_overwriting_it() {
        let profile = zcode_profile();
        let suffix = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let path = std::env::temp_dir().join(format!(
            "agentbro-zcode-malformed-{}-{suffix}.json",
            std::process::id()
        ));
        let original = r#"{"model":"glm-5", invalid}"#;
        std::fs::write(&path, original).unwrap();

        let result = update_zcode_json_hooks(
            &profile,
            &path,
            "/Users/me/.agentbro/bin/agentbro-bridge --source zcode",
        );

        assert!(result.is_err());
        assert_eq!(std::fs::read_to_string(&path).unwrap(), original);
        let _ = std::fs::remove_file(path);
    }

    #[test]
    fn json_health_ignores_agentbro_hooks_for_other_sources() {
        let settings = serde_json::json!({
            "hooks": {
                "SessionStart": [
                    {
                        "type": "command",
                        "command": "/usr/bin/env AGENTBRO_HOOK_PORT=17894 /Users/me/.agentbro/bin/agentbro-bridge --source qoder-cli"
                    }
                ]
            }
        });
        let suffix = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let path = std::env::temp_dir().join(format!(
            "agentbro-json-health-{}-{suffix}.json",
            std::process::id()
        ));
        std::fs::write(&path, serde_json::to_string(&settings).unwrap()).unwrap();

        assert_eq!(
            install_health(&qoder_profile(), &path),
            HookInstallHealth::NotInstalled
        );

        let _ = std::fs::remove_file(path);
    }

    #[test]
    fn executable_hook_files_remove_and_report_disabled_managed_files() {
        const EVENTS: &[HookEventDescriptor] = &[plain_event("Enabled"), plain_event("Disabled")];
        let profile = AgentIntegrationProfile {
            id: "test-executable-disabled",
            installation_kind: InstallationKind::ExecutableHookFiles,
            configuration_path: "",
            activation_path: None,
            source: "test-source",
            extra_args: &[],
            events: EVENTS,
        };
        let suffix = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let dir = std::env::temp_dir().join(format!(
            "agentbro-executable-disabled-{}-{suffix}",
            std::process::id()
        ));
        std::fs::create_dir_all(&dir).unwrap();
        std::fs::write(dir.join("Disabled"), format!("# {}\n", marker(&profile))).unwrap();
        let effective = BTreeSet::from(["Enabled"]);

        assert!(has_disabled_managed_executable_hook_files(
            &profile, &dir, &effective
        ));
        remove_disabled_executable_hook_files(&profile, &dir, &effective).unwrap();

        assert!(!dir.join("Disabled").exists());
        assert!(!has_disabled_managed_executable_hook_files(
            &profile, &dir, &effective
        ));
        let _ = std::fs::remove_dir_all(dir);
    }

    #[cfg(target_os = "windows")]
    #[test]
    fn executable_hook_files_are_rejected_on_windows() {
        let profile = cline_profile();
        let dir = std::env::temp_dir().join(format!(
            "agentbro-executable-windows-{}",
            std::process::id()
        ));

        let err = write_executable_hook_files(&profile, &dir)
            .expect_err("Windows should not write Unix-style executable hooks")
            .to_string();
        assert!(err.contains("not supported on Windows"));
        assert!(!dir.exists());
    }

    #[test]
    fn rendered_kimi_hooks_use_official_event_names() {
        let profile = kimi_profile();
        let managed = build_managed_hook_entries(&profile, "/tmp/agentbro-bridge --source kimi");
        let rendered = super::super::toml_hooks::rebuild(&[], &managed, &marker(&profile));

        // All current documented Kimi events present.
        for event in &[
            "UserPromptSubmit",
            "PreToolUse",
            "PostToolUse",
            "PostToolUseFailure",
            "PermissionRequest",
            "PermissionResult",
            "Notification",
            "Stop",
            "StopFailure",
            "SessionStart",
            "SessionEnd",
            "SubagentStart",
            "SubagentStop",
            "PreCompact",
            "PostCompact",
            "Interrupt",
        ] {
            assert!(
                rendered.contains(&format!("event = \"{}\"", event)),
                "missing event {} in rendered output:\n{}",
                event,
                rendered
            );
        }

        // matcher must be empty string (regex "match all"), never "*" (invalid regex).
        assert!(
            !rendered.contains("matcher = \"*\""),
            "matcher = \"*\" is invalid regex per Kimi spec"
        );
        assert!(rendered.contains("matcher = \"\""));

        // Observation-only permission hooks must not block waiting for AgentBro.
        assert!(!rendered.contains("timeout = 86400"));

        assert!(rendered.contains(MARKER_PREFIX));
    }

    #[test]
    fn rendered_deepseek_hooks_use_deepseek_source() {
        let profile = deepseek_profile();
        let managed =
            build_managed_hook_entries(&profile, "/tmp/agentbro-bridge --source deepseek");
        let rendered = super::super::toml_hooks::rebuild(&[], &managed, &marker(&profile));
        assert!(rendered.contains("event = \"SessionStart\""));
        assert!(rendered.contains("event = \"SubagentStart\""));
        assert!(rendered.contains("--source deepseek"));
        assert!(rendered.contains(MARKER_PREFIX));
    }

    #[test]
    fn update_toml_hooks_rejects_conflicting_hooks_table_without_modifying_file() {
        let tmp = std::env::temp_dir().join(format!(
            "agentbro-kimi-conflict-{}.toml",
            std::process::id()
        ));
        let original = "default_model = \"x\"\n[hooks]\nfoo = \"bar\"\n";
        std::fs::write(&tmp, original).expect("write fixture");

        let profile = kimi_profile();
        let result = update_toml_hooks(&profile, &tmp, || panic!("unexpected bridge lookup"));
        assert!(result.is_err(), "expected conflict error");
        let err = result.unwrap_err().to_string();
        assert!(err.contains("[hooks]"));
        assert!(err.contains(&tmp.display().to_string()));
        assert!(
            err.contains(":2"),
            "error should report line number 2: {}",
            err
        );

        let after = std::fs::read_to_string(&tmp).expect("read after");
        assert_eq!(after, original, "file must be untouched on conflict");

        let _ = std::fs::remove_file(&tmp);
    }

    #[test]
    fn update_toml_hooks_is_idempotent() {
        let tmp = std::env::temp_dir().join(format!(
            "agentbro-kimi-idempotent-{}.toml",
            std::process::id()
        ));
        let _ = std::fs::remove_file(&tmp);
        std::fs::write(&tmp, "default_model = \"x\"\n").expect("write fixture");

        let profile = kimi_profile();
        let command = || Ok("/tmp/agentbro-bridge --source kimi".to_string());
        update_toml_hooks(&profile, &tmp, command).expect("first install");
        let after_first = std::fs::read_to_string(&tmp).expect("read after first");

        // Second install with identical state should produce identical bytes.
        update_toml_hooks(&profile, &tmp, command).expect("second install");
        let after_second = std::fs::read_to_string(&tmp).expect("read after second");
        assert_eq!(after_first, after_second);

        // Marker comment appears exactly once across reinstalls.
        assert_eq!(after_second.matches(MARKER_PREFIX).count(), 1);

        let _ = std::fs::remove_file(&tmp);
    }

    #[test]
    fn registered_adapters_expose_only_their_profile_events() {
        let adapters = crate::agents::all_adapters();
        let missing_profiles: Vec<String> = adapters
            .iter()
            .filter(|adapter| profile_for_agent(adapter.name()).is_none())
            .map(|adapter| adapter.name().to_string())
            .collect();
        assert!(
            missing_profiles.is_empty(),
            "missing hook profiles for adapters: {}",
            missing_profiles.join(", ")
        );

        for adapter in adapters {
            let profile = profile_for_agent(adapter.name()).unwrap();
            let supported_events: Vec<&str> =
                profile.events.iter().map(|event| event.name).collect();
            let statuses = event_statuses(&profile);
            let displayed_events: Vec<&str> =
                statuses.iter().map(|event| event.name.as_str()).collect();

            assert_eq!(
                displayed_events,
                supported_events,
                "hook events for {} must come from its own profile",
                adapter.name()
            );
        }
    }
}
