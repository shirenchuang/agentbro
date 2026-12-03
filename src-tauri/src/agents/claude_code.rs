// ClaudeCodeAdapter — Agent adapter for Claude Code CLI
// Handles hook installation, event parsing, and communication via tmux

use super::{
    hook_manager, profiles, AdapterStatus, AgentAdapter, AgentEvent, QuestionItem, QuestionOption,
};
use std::path::{Path, PathBuf};

/// Settings file AgentBro writes hooks into when an instance does not select its own.
const DEFAULT_SETTINGS_FILE: &str = "settings.json";

/// Resolve Claude Code's config root, honoring the `CLAUDE_CONFIG_DIR` override
/// that Claude Code itself respects. Falls back to `~/.claude`.
///
/// GUI apps don't inherit the user's interactive shell env, so an absolute
/// `CLAUDE_CONFIG_DIR` set in `.zshrc` is also picked up via the login shell.
pub fn default_config_root() -> PathBuf {
    configured_config_root().unwrap_or_else(|| {
        dirs::home_dir()
            .unwrap_or_else(std::env::temp_dir)
            .join(".claude")
    })
}

pub(crate) fn configured_config_root() -> Option<PathBuf> {
    config_dir_from_env(|key| std::env::var(key).ok()).or_else(config_dir_from_login_shell)
}

/// Extract a usable config root from a `CLAUDE_CONFIG_DIR` value, if any.
/// Only a single absolute path is accepted; Claude Code also allows a
/// comma-separated list, but a multi-dir setting has no single root we can
/// install hooks into, so we leave those to the default.
fn config_dir_from_env(get: impl Fn(&str) -> Option<String>) -> Option<PathBuf> {
    let raw = get("CLAUDE_CONFIG_DIR")?;
    let trimmed = raw.trim();
    if trimmed.is_empty() || trimmed.contains(',') {
        return None;
    }
    let path = PathBuf::from(trimmed);
    if path.is_absolute() {
        Some(path)
    } else {
        None
    }
}

#[cfg(target_os = "windows")]
fn config_dir_from_login_shell() -> Option<PathBuf> {
    None
}

#[cfg(not(target_os = "windows"))]
fn config_dir_from_login_shell() -> Option<PathBuf> {
    static LOGIN_CONFIG_ROOT: std::sync::OnceLock<Option<PathBuf>> = std::sync::OnceLock::new();
    LOGIN_CONFIG_ROOT
        .get_or_init(|| config_dir_from_env(super::executable::login_shell_var))
        .clone()
}

/// Claude Code adapter implementation
pub struct ClaudeCodeAdapter {
    config_root: PathBuf,
    /// Settings JSON file this instance installs hooks into. `None` keeps the
    /// default `<config_root>/settings.json`; a custom Claude Code launcher can
    /// select a separate file through `--settings`.
    settings_file: Option<PathBuf>,
    label: String,
    status: AdapterStatus,
    /// True for the default `~/.claude` instance. The primary instance omits the
    /// `AGENTBRO_ENGINE_LABEL` / `AGENTBRO_CONFIG_ROOT` env assignments from its
    /// hook command so the command contains no whitespace — some Claude Code
    /// builds tokenize the hook command by naive whitespace split rather than
    /// full shell parsing, which breaks `LABEL='Claude Code'` and silently
    /// prevents the hook from running. The server derives the "Claude Code"
    /// display name from `--source claude-code` anyway.
    primary: bool,
}

impl ClaudeCodeAdapter {
    pub fn new() -> Self {
        let config_root = default_config_root();
        let status = if Self::is_claude_code_installed() {
            AdapterStatus::Available
        } else {
            AdapterStatus::Unavailable
        };

        Self {
            config_root,
            settings_file: None,
            label: "Claude Code".into(),
            status,
            primary: true,
        }
    }

    /// Create an adapter for a custom engine instance path
    pub fn with_config_root(config_root: PathBuf, label: String) -> Self {
        Self::with_config_root_and_settings_file(config_root, label, None)
    }

    /// Create an adapter for a custom engine instance with an explicit Settings file
    pub fn with_config_root_and_settings_file(
        config_root: PathBuf,
        label: String,
        settings_file: Option<PathBuf>,
    ) -> Self {
        let status = if Self::is_claude_code_installed() {
            AdapterStatus::Available
        } else {
            AdapterStatus::Unavailable
        };

        Self {
            config_root,
            settings_file,
            label,
            status,
            primary: false,
        }
    }

    /// Build an adapter for a stored engine instance, resolving its Settings file
    /// against the instance's configuration root.
    pub fn for_engine_instance(
        config_root: PathBuf,
        label: String,
        settings_file: Option<&str>,
    ) -> Result<Self, String> {
        let resolved = resolve_settings_file(&config_root, settings_file)?;
        Ok(Self::with_config_root_and_settings_file(
            config_root,
            label,
            Some(resolved),
        ))
    }

    /// Get the config root path for this instance
    pub fn config_root(&self) -> &PathBuf {
        &self.config_root
    }

    /// Get the projects directory for this instance (for conversation watching)
    pub fn projects_dir(&self) -> Option<PathBuf> {
        let dir = self.config_root.join("projects");
        if dir.is_dir() {
            Some(dir)
        } else {
            None
        }
    }

    /// Check if Claude Code CLI is installed
    fn is_claude_code_installed() -> bool {
        super::executable::command_exists("claude")
    }

    /// Get the Settings JSON path this instance installs hooks into
    pub fn settings_path(&self) -> PathBuf {
        self.settings_file
            .clone()
            .unwrap_or_else(|| self.config_root.join(DEFAULT_SETTINGS_FILE))
    }

    /// The default file an older build wrote into when this instance selects a
    /// separate Settings file. Hooks left there are migrated or removed so the
    /// instance never ends up running a duplicate hook.
    fn legacy_settings_path(&self) -> Option<PathBuf> {
        let default = self.config_root.join(DEFAULT_SETTINGS_FILE);
        (self.settings_path() != default).then_some(default)
    }

    /// Remove AgentBro hooks from every Settings file this instance owns.
    fn remove_hooks_from_managed_paths(&self) -> Result<(), Box<dyn std::error::Error>> {
        let profile = profiles::claude_code_profile();
        profiles::uninstall_at(&profile, &self.settings_path())?;
        if let Some(legacy) = self.legacy_settings_path() {
            if let Err(error) = profiles::uninstall_at(&profile, &legacy) {
                log::warn!(
                    "Failed to remove the legacy Claude Code hook from {}: {error}",
                    legacy.display()
                );
            }
        }
        Ok(())
    }

    /// Build the hook command string and stamp instance metadata into the bridge env.
    fn hook_command(&self, bridge: &std::path::Path) -> String {
        // The primary instance omits label/config_root to keep the command
        // whitespace-free (see `primary` field docs). Custom engine instances
        // need them to distinguish themselves and locate their config root.
        let (label, config_root) = if self.primary {
            (None, None)
        } else {
            (
                Some(self.label.as_str()),
                Some(self.config_root.to_string_lossy()),
            )
        };
        profiles::bridge_command_for(
            &profiles::claude_code_profile(),
            bridge,
            label,
            config_root.as_deref(),
        )
    }

    /// Remove old Python hook artifacts (migration from Python to Rust bridge)
    fn cleanup_old_python_hook() {
        let home = dirs::home_dir().unwrap_or_else(std::env::temp_dir);
        let old_script = home.join(".agentbro").join("agentbro-hook.py");
        if old_script.exists() {
            if let Err(e) = std::fs::remove_file(&old_script) {
                log::warn!("Failed to remove old Python hook script: {}", e);
            } else {
                log::info!("Removed old Python hook script: {}", old_script.display());
            }
        }
    }
}

impl AgentAdapter for ClaudeCodeAdapter {
    fn name(&self) -> &str {
        "claude-code"
    }

    fn display_name(&self) -> &str {
        &self.label
    }

    fn icon(&self) -> &str {
        "claude"
    }

    fn install_hooks(&self) -> Result<(), Box<dyn std::error::Error>> {
        let bridge = hook_manager::ensure_bridge_binary()?;
        let hook_command = self.hook_command(&bridge);
        profiles::install_nested_json_hooks_at(
            &profiles::claude_code_profile(),
            &self.settings_path(),
            &hook_command,
        )?;
        Self::cleanup_old_python_hook();

        // A selected Settings file replaces the default one: drop any hook an
        // older build left in the default file so the instance never runs twice.
        // Installing first keeps the previous configuration usable when the
        // selected file cannot be written.
        if let Some(legacy) = self.legacy_settings_path() {
            if let Err(error) = profiles::uninstall_at(&profiles::claude_code_profile(), &legacy) {
                log::warn!(
                    "Failed to remove the legacy Claude Code hook from {}: {error}",
                    legacy.display()
                );
            }
        }

        log::info!("Claude Code hooks installed successfully");
        Ok(())
    }

    fn remove_hooks(&self) -> Result<(), Box<dyn std::error::Error>> {
        self.remove_hooks_from_managed_paths()?;

        // Also clean up old Python hook if present
        Self::cleanup_old_python_hook();

        log::info!("Claude Code hooks removed successfully");
        Ok(())
    }

    fn status(&self) -> AdapterStatus {
        self.status.clone()
    }

    fn detect_status_now(&self) -> AdapterStatus {
        if Self::is_claude_code_installed() {
            AdapterStatus::Available
        } else {
            AdapterStatus::Unavailable
        }
    }

    fn parse_event(
        &self,
        raw: &serde_json::Value,
    ) -> Result<AgentEvent, Box<dyn std::error::Error>> {
        // Check if this is a claude-code event
        let agent = raw
            .get("agent")
            .and_then(|v| v.as_str())
            .unwrap_or("claude-code");
        if agent != "claude-code" {
            return Err("Not a Claude Code event".into());
        }

        let session_id = raw
            .get("session_id")
            .and_then(|v| v.as_str())
            .ok_or("Missing session_id")?
            .to_string();

        let event = raw.get("event").and_then(|v| v.as_str()).unwrap_or("");

        let status = raw.get("status").and_then(|v| v.as_str()).unwrap_or("");

        let cwd = raw
            .get("cwd")
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .to_string();

        let tool_name = raw
            .get("tool")
            .and_then(|v| v.as_str())
            .or_else(|| raw.get("tool_name").and_then(|v| v.as_str()))
            .unwrap_or("")
            .to_string();

        let tool_input = raw
            .get("tool_input")
            .map(|v| v.to_string())
            .unwrap_or_default();

        // Parse tool_input as JSON for extracting tool target
        let tool_input_json: serde_json::Value =
            tool_input.parse().unwrap_or(serde_json::Value::Null);

        let tool_target = extract_tool_target(&tool_name, &tool_input_json);

        let tty = raw
            .get("tty")
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .to_string();

        // Extract project name from cwd
        let project = super::project_name_from_path(&cwd);

        match event {
            "SessionStart" => Ok(AgentEvent::SessionStart {
                session_id,
                project,
                cwd,
                terminal: tty,
                agent_type: "claude-code".to_string(),
            }),
            "SessionEnd" => Ok(AgentEvent::SessionEnd { session_id }),
            "UserPromptSubmit" => {
                let description = raw
                    .get("description")
                    .and_then(|v| v.as_str())
                    .filter(|v| !v.trim().is_empty())
                    .map(|v| v.to_string())
                    .or_else(|| {
                        raw.get("prompt")
                            .or_else(|| raw.get("user_prompt"))
                            .and_then(|v| v.as_str())
                            .filter(|v| !v.trim().is_empty())
                            .map(|prompt| {
                                let first_line = prompt.lines().next().unwrap_or(prompt).trim();
                                let preview: String = first_line.chars().take(80).collect();
                                let suffix = if first_line.chars().count() > 80 {
                                    "..."
                                } else {
                                    ""
                                };
                                format!("Processing user input: {preview}{suffix}")
                            })
                    })
                    .unwrap_or_else(|| "Processing user input".to_string());
                Ok(AgentEvent::Processing {
                    session_id,
                    description,
                })
            }
            "PreToolUse" => Ok(AgentEvent::ToolUse {
                session_id,
                tool_name,
                tool_input,
                tool_target: tool_target.clone(),
                status: "running".to_string(),
            }),
            "PostToolUse" => Ok(AgentEvent::ToolUse {
                session_id,
                tool_name,
                tool_input,
                tool_target: tool_target.clone(),
                status: super::post_tool_status(raw),
            }),
            "PostToolUseFailure" => Ok(AgentEvent::ToolUse {
                session_id,
                tool_name,
                tool_input,
                tool_target: tool_target.clone(),
                status: "error".to_string(),
            }),
            "PermissionDenied" => Ok(AgentEvent::ToolUse {
                session_id,
                tool_name,
                tool_input,
                tool_target: tool_target.clone(),
                status: "error".to_string(),
            }),
            "PermissionRequest" => Ok(AgentEvent::PermissionRequest {
                session_id,
                tool_name,
                diff: None,
                options: None,
            }),
            "AskQuestion" => {
                let question = raw
                    .get("question")
                    .and_then(|v| v.as_str())
                    .unwrap_or("")
                    .to_string();
                let options = raw
                    .get("options")
                    .and_then(|v| v.as_array())
                    .map(|arr| {
                        arr.iter()
                            .filter_map(|v| v.as_str().map(|s| s.to_string()))
                            .collect()
                    })
                    .unwrap_or_default();
                let descriptions = raw
                    .get("descriptions")
                    .and_then(|v| v.as_array())
                    .map(|arr| {
                        arr.iter()
                            .filter_map(|v| v.as_str().map(|s| s.to_string()))
                            .collect()
                    })
                    .unwrap_or_default();
                let header = raw
                    .get("header")
                    .and_then(|v| v.as_str())
                    .map(|s| s.to_string());
                let multi_select = raw
                    .get("multi_select")
                    .or_else(|| raw.get("multiSelect"))
                    .and_then(|v| v.as_bool())
                    .unwrap_or(false);
                let questions = raw
                    .get("questions")
                    .and_then(|v| v.as_array())
                    .map(|arr| {
                        arr.iter()
                            .filter_map(|question| {
                                let text = question.get("question")?.as_str()?.to_string();
                                let options = question
                                    .get("options")
                                    .and_then(|v| v.as_array())
                                    .map(|opts| {
                                        opts.iter()
                                            .filter_map(|opt| {
                                                Some(QuestionOption {
                                                    label: opt
                                                        .get("label")
                                                        .and_then(|v| v.as_str())?
                                                        .to_string(),
                                                    description: opt
                                                        .get("description")
                                                        .and_then(|v| v.as_str())
                                                        .map(|s| s.to_string()),
                                                })
                                            })
                                            .collect()
                                    })
                                    .unwrap_or_default();
                                Some(QuestionItem {
                                    question: text,
                                    header: question
                                        .get("header")
                                        .and_then(|v| v.as_str())
                                        .map(|s| s.to_string()),
                                    options,
                                    multi_select: question
                                        .get("multiSelect")
                                        .and_then(|v| v.as_bool())
                                        .unwrap_or(false),
                                })
                            })
                            .collect()
                    })
                    .unwrap_or_default();
                Ok(AgentEvent::AskQuestion {
                    session_id,
                    question,
                    options,
                    descriptions,
                    header,
                    multi_select,
                    questions,
                })
            }
            "PlanApproval" => {
                let title = raw
                    .get("plan_title")
                    .or_else(|| raw.get("planTitle"))
                    .and_then(|v| v.as_str())
                    .unwrap_or("Plan")
                    .to_string();
                let content = raw
                    .get("plan_content")
                    .or_else(|| raw.get("planContent"))
                    .or_else(|| raw.get("plan"))
                    .and_then(|v| v.as_str())
                    .unwrap_or("")
                    .to_string();
                let permissions = raw
                    .get("requested_permissions")
                    .or_else(|| raw.get("allowedPrompts"))
                    .and_then(|v| v.as_array())
                    .map(|arr| {
                        arr.iter()
                            .map(|item| {
                                if let Some(s) = item.as_str() {
                                    s.to_string()
                                } else if let (Some(tool), Some(prompt)) = (
                                    item.get("tool").and_then(|v| v.as_str()),
                                    item.get("prompt").and_then(|v| v.as_str()),
                                ) {
                                    format!("{tool}: {prompt}")
                                } else {
                                    item.to_string()
                                }
                            })
                            .collect()
                    })
                    .unwrap_or_default();
                Ok(AgentEvent::PlanApproval {
                    session_id,
                    title,
                    content,
                    permissions,
                })
            }
            "RateLimitsUpdate" | "StatusLineUpdate" => {
                let rate_limits = raw.get("rateLimits").or_else(|| raw.get("rate_limits"));
                let five_hour = rate_limits
                    .and_then(|limits| limits.get("fiveHour").or_else(|| limits.get("five_hour")));
                let seven_day = rate_limits
                    .and_then(|limits| limits.get("sevenDay").or_else(|| limits.get("seven_day")));
                let five_hour_usage = five_hour.map(percentage_value);
                let five_hour_remaining = five_hour.map(remaining_label);
                let seven_day_usage = seven_day.map(percentage_value);
                let seven_day_remaining = seven_day.map(remaining_label);
                let status_line_text = raw
                    .get("statusLineText")
                    .or_else(|| raw.get("status_line_text"))
                    .and_then(|v| v.as_str())
                    .map(|s| s.to_string());
                let context_window = raw
                    .get("contextWindow")
                    .or_else(|| raw.get("context_window"));
                let total_input_tokens = context_window.and_then(|v| {
                    v.get("totalInputTokens")
                        .or_else(|| v.get("total_input_tokens"))
                        .and_then(|n| n.as_u64())
                });
                let total_output_tokens = context_window.and_then(|v| {
                    v.get("totalOutputTokens")
                        .or_else(|| v.get("total_output_tokens"))
                        .and_then(|n| n.as_u64())
                });
                let context_window_size = context_window.and_then(|v| {
                    v.get("contextWindowSize")
                        .or_else(|| v.get("context_window_size"))
                        .and_then(|n| n.as_u64())
                });
                let context_used_percentage = context_window.and_then(|v| {
                    v.get("usedPercentage")
                        .or_else(|| v.get("used_percentage"))
                        .and_then(|n| n.as_f64())
                });
                let last_main_agent_at = raw
                    .get("lastMainAgentAt")
                    .or_else(|| raw.get("last_main_agent_at"))
                    .and_then(|v| v.as_i64());
                let cache_ttl_ms = raw
                    .get("cacheTTLMs")
                    .or_else(|| raw.get("cache_ttl_ms"))
                    .and_then(|v| v.as_i64());
                Ok(AgentEvent::RateLimitUpdate {
                    session_id,
                    five_hour_usage,
                    five_hour_remaining,
                    seven_day_usage,
                    seven_day_remaining,
                    status_line_text,
                    total_input_tokens,
                    total_output_tokens,
                    context_window_size,
                    context_used_percentage,
                    last_main_agent_at,
                    cache_ttl_ms,
                })
            }
            "SubagentStart" => {
                let agent_id = raw
                    .get("agent_id")
                    .and_then(|v| v.as_str())
                    .or_else(|| raw.get("agentId").and_then(|v| v.as_str()))
                    .or_else(|| raw.get("tool_use_id").and_then(|v| v.as_str()))
                    .or_else(|| raw.get("toolUseId").and_then(|v| v.as_str()))
                    .unwrap_or("unknown")
                    .to_string();
                let description = raw
                    .get("description")
                    .and_then(|v| v.as_str())
                    .or_else(|| raw.get("message").and_then(|v| v.as_str()))
                    .unwrap_or("")
                    .to_string();
                Ok(AgentEvent::SubagentStart {
                    session_id,
                    agent_id,
                    name: optional_string(raw, &["name", "agent_name", "agentName"]),
                    description,
                    agent_type: optional_string(raw, &["agent_type", "agentType", "type"]),
                    transcript_path: optional_string(raw, &["transcript_path", "transcriptPath"]),
                })
            }
            "SubagentStop" => {
                let agent_id = raw
                    .get("agent_id")
                    .and_then(|v| v.as_str())
                    .or_else(|| raw.get("agentId").and_then(|v| v.as_str()))
                    .or_else(|| raw.get("tool_use_id").and_then(|v| v.as_str()))
                    .or_else(|| raw.get("toolUseId").and_then(|v| v.as_str()))
                    .unwrap_or("unknown")
                    .to_string();
                let stop_status = raw
                    .get("agent_status")
                    .or_else(|| raw.get("agentStatus"))
                    .and_then(|v| v.as_str())
                    .unwrap_or("completed")
                    .to_string();
                Ok(AgentEvent::SubagentStop {
                    session_id,
                    agent_id,
                    status: stop_status,
                    name: optional_string(raw, &["name", "agent_name", "agentName"]),
                    agent_type: optional_string(raw, &["agent_type", "agentType", "type"]),
                    transcript_path: optional_string(raw, &["transcript_path", "transcriptPath"]),
                    agent_transcript_path: optional_string(
                        raw,
                        &["agent_transcript_path", "agentTranscriptPath"],
                    ),
                    last_assistant_message: optional_string(
                        raw,
                        &["last_assistant_message", "lastAssistantMessage", "message"],
                    ),
                })
            }
            "Stop" => {
                let summary = raw
                    .get("summary")
                    .or_else(|| raw.get("message"))
                    .and_then(|v| v.as_str())
                    .filter(|v| !v.trim().is_empty())
                    .unwrap_or("Task completed")
                    .to_string();
                Ok(AgentEvent::AssistantResponseComplete {
                    session_id,
                    text: summary,
                })
            }
            "StopFailure" => {
                let message = raw
                    .get("error")
                    .or_else(|| raw.get("message"))
                    .and_then(|v| v.as_str())
                    .filter(|v| !v.trim().is_empty())
                    .unwrap_or("Task failed")
                    .to_string();
                Ok(AgentEvent::Error {
                    session_id,
                    message,
                })
            }
            "Notification" => Ok(AgentEvent::Notification {
                session_id,
                message: raw
                    .get("message")
                    .and_then(|v| v.as_str())
                    .unwrap_or("")
                    .to_string(),
                status: if status.is_empty() {
                    None
                } else {
                    Some(status.to_string())
                },
            }),
            "PreCompact" | "PostCompact" => Ok(AgentEvent::Processing {
                session_id,
                description: raw
                    .get("message")
                    .or_else(|| raw.get("description"))
                    .and_then(|v| v.as_str())
                    .filter(|v| !v.trim().is_empty())
                    .unwrap_or("Compacting context")
                    .to_string(),
            }),
            "beforeShellExecution" => {
                let command = raw
                    .get("command")
                    .and_then(|v| v.as_str())
                    .or_else(|| {
                        raw.get("tool_input")
                            .and_then(|v| v.get("command"))
                            .and_then(|v| v.as_str())
                    })
                    .unwrap_or("")
                    .to_string();
                Ok(AgentEvent::ShellExecutionStart {
                    session_id,
                    command,
                    cwd: cwd.clone(),
                })
            }
            "afterShellExecution" => {
                let command = raw
                    .get("command")
                    .and_then(|v| v.as_str())
                    .or_else(|| {
                        raw.get("tool_input")
                            .and_then(|v| v.get("command"))
                            .and_then(|v| v.as_str())
                    })
                    .unwrap_or("")
                    .to_string();
                let exit_code = raw
                    .get("exit_code")
                    .and_then(|v| v.as_i64())
                    .or_else(|| {
                        raw.get("tool_result")
                            .and_then(|r| r.get("exit_code"))
                            .and_then(|v| v.as_i64())
                    })
                    .map(|v| v as i32);
                let stdout = raw
                    .get("stdout")
                    .and_then(|v| v.as_str())
                    .or_else(|| {
                        raw.get("tool_result")
                            .and_then(|r| r.get("stdout"))
                            .and_then(|v| v.as_str())
                    })
                    .map(|s| s.to_string());
                let stderr = raw
                    .get("stderr")
                    .and_then(|v| v.as_str())
                    .or_else(|| {
                        raw.get("tool_result")
                            .and_then(|r| r.get("stderr"))
                            .and_then(|v| v.as_str())
                    })
                    .map(|s| s.to_string());
                let duration_ms = raw.get("duration_ms").and_then(|v| v.as_u64()).unwrap_or(0);
                Ok(AgentEvent::ShellExecutionEnd {
                    session_id,
                    command,
                    exit_code,
                    stdout,
                    stderr,
                    duration_ms,
                })
            }
            "beforeMCPExecution" => {
                let server_name = raw
                    .get("mcp_server")
                    .or_else(|| raw.get("server_name"))
                    .and_then(|v| v.as_str())
                    .unwrap_or("")
                    .to_string();
                let mcp_tool_name = raw
                    .get("mcp_tool")
                    .or_else(|| raw.get("tool_name"))
                    .and_then(|v| v.as_str())
                    .unwrap_or("")
                    .to_string();
                let arguments = raw
                    .get("mcp_arguments")
                    .map(|v| v.to_string())
                    .unwrap_or_default();
                Ok(AgentEvent::MCPExecutionStart {
                    session_id,
                    server_name,
                    tool_name: mcp_tool_name,
                    arguments,
                })
            }
            "afterMCPExecution" => {
                let server_name = raw
                    .get("mcp_server")
                    .or_else(|| raw.get("server_name"))
                    .and_then(|v| v.as_str())
                    .unwrap_or("")
                    .to_string();
                let mcp_tool_name = raw
                    .get("mcp_tool")
                    .or_else(|| raw.get("tool_name"))
                    .and_then(|v| v.as_str())
                    .unwrap_or("")
                    .to_string();
                let result = raw.get("mcp_result").map(|v| v.to_string());
                let error = raw
                    .get("mcp_error")
                    .or_else(|| raw.get("error"))
                    .and_then(|v| v.as_str())
                    .map(|s| s.to_string());
                let duration_ms = raw.get("duration_ms").and_then(|v| v.as_u64()).unwrap_or(0);
                Ok(AgentEvent::MCPExecutionEnd {
                    session_id,
                    server_name,
                    tool_name: mcp_tool_name,
                    result,
                    error,
                    duration_ms,
                })
            }
            "afterAgentResponse" => {
                let content = raw
                    .get("response_content")
                    .or_else(|| raw.get("text"))
                    .or_else(|| raw.get("content"))
                    .and_then(|v| v.as_str())
                    .unwrap_or("")
                    .to_string();
                let ct = raw
                    .get("content_type")
                    .and_then(|v| v.as_str())
                    .unwrap_or("text")
                    .to_string();
                Ok(AgentEvent::AgentResponse {
                    session_id,
                    content,
                    content_type: ct,
                })
            }
            "afterAgentThought" => {
                let thought = raw
                    .get("thought_content")
                    .or_else(|| raw.get("thought"))
                    .or_else(|| raw.get("reasoning"))
                    .and_then(|v| v.as_str())
                    .unwrap_or("")
                    .to_string();
                Ok(AgentEvent::AgentThought {
                    session_id,
                    thought,
                })
            }
            _ => Ok(AgentEvent::Processing {
                session_id,
                description: format!("Event: {}", event),
            }),
        }
    }

    fn hook_config_paths(&self) -> Vec<PathBuf> {
        vec![self.settings_path()]
    }
}

fn percentage_value(value: &serde_json::Value) -> f64 {
    value
        .get("usedPercentage")
        .or_else(|| value.get("used_percentage"))
        .or_else(|| value.get("usage"))
        .and_then(|v| v.as_f64())
        .unwrap_or(0.0)
}

fn remaining_label(value: &serde_json::Value) -> String {
    if let Some(label) = value
        .get("remaining")
        .or_else(|| value.get("remainingLabel"))
        .or_else(|| value.get("remaining_label"))
        .and_then(|v| v.as_str())
    {
        return label.to_string();
    }

    let Some(resets_at) = value
        .get("resetsAt")
        .or_else(|| value.get("resets_at"))
        .and_then(|v| v.as_f64())
    else {
        return "--".to_string();
    };

    let now_ms = chrono::Utc::now().timestamp_millis() as f64;
    let reset_ms = if resets_at < 10_000_000_000.0 {
        resets_at * 1000.0
    } else {
        resets_at
    };
    let remaining_secs = ((reset_ms - now_ms) / 1000.0).max(0.0) as i64;
    let hours = remaining_secs / 3600;
    let minutes = (remaining_secs % 3600) / 60;
    if hours >= 24 {
        let days = hours / 24;
        let rem_hours = hours % 24;
        format!("{}d{}h", days, rem_hours)
    } else if hours > 0 {
        format!("{}h{}m", hours, minutes)
    } else {
        format!("{}m", minutes)
    }
}

/// Result of verifying hook installation integrity
#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum HookVerificationResult {
    /// Everything is correctly installed
    Ok,
    /// Bridge binary is missing or outdated and needs reinstall
    NeedsReinstall,
    /// settings.json is missing or corrupted / missing our hook entries
    SettingsCorrupted,
}

/// Read the first non-empty string value from a list of possible hook payload keys.
fn optional_string(raw: &serde_json::Value, keys: &[&str]) -> Option<String> {
    keys.iter().find_map(|key| {
        raw.get(key)
            .and_then(|v| v.as_str())
            .map(str::trim)
            .filter(|value| !value.is_empty())
            .map(|value| value.to_string())
    })
}

/// Extract the target (file path or command) from tool input for display purposes.
fn extract_tool_target(tool_name: &str, tool_input: &serde_json::Value) -> Option<String> {
    match tool_name {
        "Read" | "Edit" | "Write" | "Glob" | "Grep" | "GlobSearch" => tool_input
            .get("file_path")
            .or_else(|| tool_input.get("path"))
            .and_then(|v| v.as_str())
            .map(|s| s.to_string()),
        "Bash" | "shell" => tool_input.get("command").and_then(|v| v.as_str()).map(|s| {
            let cmd = s.trim();
            truncate_display_text(cmd, 50)
        }),
        "TaskCreate" | "TaskUpdate" | "TaskList" => tool_input
            .get("subject")
            .or_else(|| tool_input.get("name"))
            .and_then(|v| v.as_str())
            .map(|s| s.to_string()),
        "WebSearch" | "mcp__web_browser__browse" => {
            tool_input.get("query").and_then(|v| v.as_str()).map(|s| {
                let q = s.trim();
                truncate_display_text(q, 50)
            })
        }
        _ => None,
    }
}

fn truncate_display_text(text: &str, max_chars: usize) -> String {
    if text.chars().count() <= max_chars {
        return text.to_string();
    }

    let take_chars = max_chars.saturating_sub(3);
    format!("{}...", text.chars().take(take_chars).collect::<String>())
}

impl ClaudeCodeAdapter {
    /// Verify that hooks are correctly installed and up to date.
    /// Checks:
    ///  1. The bridge binary exists on disk
    ///  2. settings.json contains our hook entries pointing to the bridge binary
    pub fn verify_hooks(&self) -> HookVerificationResult {
        // 1. Check bridge binary exists
        if hook_manager::ensure_bridge_binary().is_err() {
            return HookVerificationResult::NeedsReinstall;
        }

        // 2. Check settings.json has our hook entries
        let settings_path = self.settings_path();
        let settings_content = match std::fs::read_to_string(&settings_path) {
            Ok(c) => c,
            Err(_) => return HookVerificationResult::SettingsCorrupted,
        };
        let settings: serde_json::Value = match serde_json::from_str(&settings_content) {
            Ok(v) => v,
            Err(_) => return HookVerificationResult::SettingsCorrupted,
        };

        let hooks = match settings.get("hooks").and_then(|h| h.as_object()) {
            Some(h) => h,
            None => return HookVerificationResult::SettingsCorrupted,
        };

        // Spot-check a few critical events
        for event in &["PermissionRequest", "PreToolUse", "SessionStart"] {
            let has_our_hook = hooks
                .get(*event)
                .and_then(|v| v.as_array())
                .map(|arr| {
                    arr.iter().any(|group| {
                        group
                            .get("hooks")
                            .and_then(|h| h.as_array())
                            .map(|hooks_arr| {
                                hooks_arr.iter().any(|h| {
                                    h.get("command")
                                        .and_then(|c| c.as_str())
                                        .map(|c| c.contains("agentbro-bridge"))
                                        .unwrap_or(false)
                                })
                            })
                            .unwrap_or(false)
                    })
                })
                .unwrap_or(false);

            if !has_our_hook {
                return HookVerificationResult::SettingsCorrupted;
            }
        }

        HookVerificationResult::Ok
    }
}

/// Expand `~` prefix to the user's home directory
pub fn expand_tilde(path: &str) -> PathBuf {
    if let Some(rest) = path.strip_prefix("~/") {
        let home = dirs::home_dir().unwrap_or_else(std::env::temp_dir);
        home.join(rest)
    } else if path == "~" {
        dirs::home_dir().unwrap_or_else(std::env::temp_dir)
    } else if cfg!(target_os = "windows") {
        path.strip_prefix("~\\")
            .map(|rest| {
                dirs::home_dir()
                    .unwrap_or_else(std::env::temp_dir)
                    .join(rest)
            })
            .unwrap_or_else(|| PathBuf::from(path))
    } else {
        PathBuf::from(path)
    }
}

/// Resolve the Settings JSON file for a Claude Code instance.
///
/// A missing or blank override falls back to `<config_root>/settings.json`.
/// `~` expands, absolute overrides are used as-is, and relative overrides
/// resolve under `config_root` so the configured root keeps locating projects
/// and sessions. Drive-relative overrides such as `C:settings.json` depend on
/// the process working directory, so they are rejected instead of silently
/// resolving to an unexpected file.
pub fn resolve_settings_file(
    config_root: &Path,
    settings_file: Option<&str>,
) -> Result<PathBuf, String> {
    let Some(raw) = settings_file
        .map(str::trim)
        .filter(|value| !value.is_empty())
    else {
        return Ok(config_root.join(DEFAULT_SETTINGS_FILE));
    };
    if is_drive_relative(raw) {
        return Err(format!(
            "Ambiguous drive-relative Settings path \"{raw}\": use an absolute path or a path relative to the configuration root"
        ));
    }
    let expanded = expand_tilde(raw);
    if expanded.is_absolute() {
        Ok(expanded)
    } else {
        Ok(config_root.join(expanded))
    }
}

/// `C:settings.json` and `C:` are drive-relative: they resolve against the
/// process working directory rather than the configuration root.
fn is_drive_relative(value: &str) -> bool {
    let bytes = value.as_bytes();
    if bytes.len() < 2 || bytes[1] != b':' || !bytes[0].is_ascii_alphabetic() {
        return false;
    }
    !matches!(bytes.get(2), Some(b'/') | Some(b'\\'))
}

/// Send a message to a Claude Code session via tmux or direct TTY write
pub fn send_message_to_terminal(
    tty: &str,
    message: &str,
    terminal: &str,
    pid: Option<u32>,
    term_bundle_id: Option<&str>,
) -> Result<(), Box<dyn std::error::Error>> {
    // Try tmux first
    if let Ok(output) = std::process::Command::new("tmux")
        .args(["list-panes", "-a", "-F", "#{pane_tty} #{pane_id}"])
        .output()
    {
        let output_str = String::from_utf8_lossy(&output.stdout);
        if let Some(pane_id) = output_str
            .lines()
            .find(|line| line.starts_with(tty))
            .and_then(|line| line.split_whitespace().nth(1))
        {
            send_tmux_text_with_enter(pane_id, message)?;
            return Ok(());
        }
    }

    let terminal_app = resolve_terminal_app_label(terminal, term_bundle_id, pid);
    if terminal_app.eq_ignore_ascii_case("iterm2") || terminal_app.eq_ignore_ascii_case("iterm") {
        run_osascript(&build_iterm_write_script(tty, message))?;
        return Ok(());
    }

    if terminal_app.eq_ignore_ascii_case("terminal") {
        run_osascript(&build_terminal_write_script(tty, message))?;
        return Ok(());
    }

    let terminal_env = if let Some(pid) = pid {
        let tree = crate::terminal::process_tree::build_tree();
        crate::terminal::process_tree::read_terminal_env(pid, &tree)
    } else {
        Default::default()
    };

    if let Some(pid) = pid {
        let jump_context = crate::terminal::jump::JumpContext {
            pid,
            iterm_session_id: terminal_env.iterm_session_id.clone(),
            kitty_window_id: terminal_env.kitty_window_id.clone(),
            wezterm_pane: terminal_env.wezterm_pane.clone(),
            waveterm_block_id: terminal_env.waveterm_block_id.clone(),
            waveterm_tab_id: terminal_env.waveterm_tab_id.clone(),
            waveterm_jwt: terminal_env.waveterm_jwt.clone(),
            zellij_pane_id: terminal_env.zellij_pane_id.clone(),
            zellij_session_name: terminal_env.zellij_session_name.clone(),
            cmux_surface_id: terminal_env.cmux_surface_id.clone(),
            cmux_workspace_id: terminal_env.cmux_workspace_id.clone(),
            tmux_pane: None,
            tmux_env: terminal_env.tmux.clone(),
            cwd: None,
            tty_path: Some(tty.to_string()),
            terminal_app: Some(terminal_app.clone()),
            term_program: terminal_env.term_program.clone(),
            term_bundle_id: term_bundle_id
                .map(ToString::to_string)
                .or(terminal_env.cf_bundle_identifier.clone()),
            agent_type: Some("claude-code".to_string()),
        };
        let _ = crate::terminal::jump::jump_to_terminal_with_context(&jump_context);
        std::thread::sleep(std::time::Duration::from_millis(200));
    }

    if terminal_app.eq_ignore_ascii_case("wave")
        && send_message_via_wave_rpc(&terminal_env, message).is_ok()
    {
        return Ok(());
    }

    run_osascript(&build_system_events_paste_script(message))
}

fn send_tmux_text_with_enter(
    pane_id: &str,
    message: &str,
) -> Result<(), Box<dyn std::error::Error>> {
    let text_status = std::process::Command::new("tmux")
        .args(["send-keys", "-l", "-t", pane_id, message])
        .status()?;
    if !text_status.success() {
        return Err(format!("Failed to send message to tmux pane {}", pane_id).into());
    }

    let enter_status = std::process::Command::new("tmux")
        .args(["send-keys", "-t", pane_id, "Enter"])
        .status()?;
    if !enter_status.success() {
        return Err(format!("Failed to send Enter to tmux pane {}", pane_id).into());
    }

    Ok(())
}

fn resolve_terminal_app_label(
    terminal: &str,
    term_bundle_id: Option<&str>,
    pid: Option<u32>,
) -> String {
    let bundle = term_bundle_id.unwrap_or("").to_ascii_lowercase();
    if bundle.contains("iterm") {
        return "iTerm2".to_string();
    }
    if bundle.contains("terminal") {
        return "Terminal".to_string();
    }
    if bundle.contains("ghostty") {
        return "Ghostty".to_string();
    }
    if bundle.contains("kitty") {
        return "kitty".to_string();
    }
    if bundle.contains("waveterm") || bundle.contains("commandline.wave") {
        return "Wave".to_string();
    }

    let lower = terminal.to_ascii_lowercase();
    if lower.contains("iterm") {
        return "iTerm2".to_string();
    }
    if lower.contains("terminal") && !lower.contains("/dev/") {
        return "Terminal".to_string();
    }
    if lower.contains("ghostty") {
        return "Ghostty".to_string();
    }
    if lower.contains("kitty") {
        return "kitty".to_string();
    }
    if lower.contains("wave") {
        return "Wave".to_string();
    }

    if let Some(pid) = pid {
        let tree = crate::terminal::process_tree::build_tree();
        if let Some(app) = crate::terminal::process_tree::find_terminal_app_name(pid, &tree) {
            return app;
        }
    }

    "Terminal".to_string()
}

fn send_message_via_wave_rpc(
    terminal_env: &crate::terminal::process_tree::TerminalEnv,
    message: &str,
) -> Result<(), Box<dyn std::error::Error>> {
    let block_id = terminal_env
        .waveterm_block_id
        .as_deref()
        .filter(|value| !value.is_empty())
        .ok_or("Wave block id missing")?;
    let jwt = terminal_env
        .waveterm_jwt
        .as_deref()
        .filter(|value| !value.is_empty())
        .ok_or("Wave JWT missing")?;
    crate::terminal::wave::send_input(block_id, jwt, &format!("{message}\r")).map_err(Into::into)
}

fn build_iterm_write_script(tty: &str, message: &str) -> String {
    let tty_literal = apple_script_string_literal(tty);
    let message_literal = apple_script_string_literal(message);
    format!(
        r#"tell application "iTerm2"
  repeat with w in windows
    repeat with t in tabs of w
      repeat with s in sessions of t
        if tty of s contains {tty_literal} then
          tell s to write text {message_literal} newline no
          delay 0.08
          tell s to write text (ASCII character 13) newline no
          return
        end if
      end repeat
    end repeat
  end repeat
  tell current session of current tab of current window to write text {message_literal} newline no
  delay 0.08
  tell current session of current tab of current window to write text (ASCII character 13) newline no
end tell"#
    )
}

fn build_terminal_write_script(tty: &str, message: &str) -> String {
    let tty_literal = apple_script_string_literal(tty);
    let message_literal = apple_script_string_literal(message);
    format!(
        r#"tell application "Terminal"
  repeat with w in windows
    repeat with t in tabs of w
      if tty of t is {tty_literal} then
        do script {message_literal} in t
        return
      end if
    end repeat
  end repeat
  do script {message_literal}
end tell"#
    )
}

fn build_system_events_paste_script(message: &str) -> String {
    let message_literal = apple_script_string_literal(message);
    format!(
        r#"set previousClipboard to missing value
try
  set previousClipboard to the clipboard
end try
set the clipboard to {message_literal}
delay 0.05
tell application "System Events"
  keystroke "v" using command down
  delay 0.05
  key code 36
end tell
if previousClipboard is not missing value then
  delay 0.1
  set the clipboard to previousClipboard
end if"#
    )
}

fn run_osascript(script: &str) -> Result<(), Box<dyn std::error::Error>> {
    let output = std::process::Command::new("/usr/bin/osascript")
        .arg("-e")
        .arg(script)
        .output()?;
    if output.status.success() {
        Ok(())
    } else {
        Err(String::from_utf8_lossy(&output.stderr)
            .trim()
            .to_string()
            .into())
    }
}

fn apple_script_string_literal(value: &str) -> String {
    let parts: Vec<String> = value
        .split('\n')
        .map(|part| format!("\"{}\"", part.replace('\\', "\\\\").replace('"', "\\\"")))
        .collect();
    parts.join(" & linefeed & ")
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn config_dir_env_accepts_absolute_path() {
        let dir = config_dir_from_env(|key| {
            if key == "CLAUDE_CONFIG_DIR" {
                Some("/custom/claude".to_string())
            } else {
                None
            }
        });
        assert_eq!(dir, Some(PathBuf::from("/custom/claude")));
    }

    #[test]
    fn config_dir_env_rejects_empty_relative_and_multi() {
        // Unset / empty falls through to the default resolver.
        assert_eq!(config_dir_from_env(|_| None), None);
        assert_eq!(config_dir_from_env(|_| Some("  ".to_string())), None);
        // Relative paths are ambiguous from a GUI cwd — ignore them.
        assert_eq!(config_dir_from_env(|_| Some(".claude".to_string())), None);
        // Comma-separated multi-dir has no single root to install into.
        assert_eq!(
            config_dir_from_env(|_| Some("/a/.claude,/b/.claude".to_string())),
            None
        );
    }

    #[test]
    fn primary_hook_command_has_no_whitespace_tokens() {
        // The default instance's hook command must not contain a quoted token
        // with a space (e.g. AGENTBRO_ENGINE_LABEL='Claude Code'). Some Claude
        // Code builds tokenize the command by naive whitespace split, which
        // breaks such a token and silently prevents the hook from firing.
        let adapter = ClaudeCodeAdapter::new();
        let command = adapter.hook_command(std::path::Path::new("/tmp/agentbro-bridge"));
        assert!(
            !command.contains("AGENTBRO_ENGINE_LABEL"),
            "primary command should omit the engine label: {command}"
        );
        assert!(
            !command.contains('\''),
            "primary command should contain no quoted (space-bearing) token: {command}"
        );
    }

    #[test]
    fn custom_instance_hook_command_keeps_label() {
        let adapter = ClaudeCodeAdapter::with_config_root(
            PathBuf::from("/tmp/custom-claude"),
            "My Engine".into(),
        );
        let command = adapter.hook_command(std::path::Path::new("/tmp/agentbro-bridge"));
        #[cfg(target_os = "windows")]
        {
            assert!(command.contains("--engine-label"));
            assert!(command.contains("--config-root"));
        }
        #[cfg(not(target_os = "windows"))]
        {
            assert!(command.contains("AGENTBRO_ENGINE_LABEL"));
            assert!(command.contains("AGENTBRO_CONFIG_ROOT"));
        }
    }

    #[test]
    fn resolve_settings_file_defaults_to_the_root_settings_file() {
        let root = PathBuf::from("/tmp/agentbro-root");
        assert_eq!(
            resolve_settings_file(&root, None).expect("default"),
            root.join("settings.json")
        );
        assert_eq!(
            resolve_settings_file(&root, Some("   ")).expect("blank override"),
            root.join("settings.json")
        );
    }

    #[test]
    fn resolve_settings_file_keeps_absolute_and_roots_relative_overrides() {
        let root = PathBuf::from("/tmp/agentbro-root");
        #[cfg(target_os = "windows")]
        let absolute = "C:\\configs\\my settings.json";
        #[cfg(not(target_os = "windows"))]
        let absolute = "/etc/claude/my settings.json";
        assert_eq!(
            resolve_settings_file(&root, Some(absolute)).expect("absolute"),
            PathBuf::from(absolute)
        );
        assert_eq!(
            resolve_settings_file(&root, Some("profiles/自定义 settings.json")).expect("relative"),
            root.join("profiles/自定义 settings.json")
        );
    }

    #[test]
    fn resolve_settings_file_expands_home() {
        let root = PathBuf::from("/tmp/agentbro-root");
        let home = dirs::home_dir().unwrap_or_else(std::env::temp_dir);
        assert_eq!(
            resolve_settings_file(&root, Some("~/自定义 settings.json")).expect("home"),
            home.join("自定义 settings.json")
        );
    }

    #[test]
    fn resolve_settings_file_rejects_drive_relative_paths() {
        let root = PathBuf::from("/tmp/agentbro-root");
        for raw in ["C:settings.json", "c:profiles\\settings.json", "C:"] {
            let error = resolve_settings_file(&root, Some(raw)).expect_err("drive-relative");
            assert!(error.contains("drive-relative"), "{error}");
        }
        assert!(resolve_settings_file(&root, Some("C:\\configs\\settings.json")).is_ok());
    }

    #[test]
    fn custom_instance_installs_into_the_selected_settings_file() {
        let root = PathBuf::from("/tmp/agentbro-root");
        let selected = PathBuf::from("/tmp/agentbro-selected/自定义 settings.json");
        let adapter = ClaudeCodeAdapter::with_config_root_and_settings_file(
            root.clone(),
            "My Engine".into(),
            Some(selected.clone()),
        );
        assert_eq!(adapter.settings_path(), selected);
        assert_eq!(adapter.hook_config_paths(), vec![selected]);
        assert_eq!(
            adapter.legacy_settings_path(),
            Some(root.join("settings.json"))
        );
    }

    #[test]
    fn default_instance_owns_no_legacy_settings_file() {
        let root = PathBuf::from("/tmp/agentbro-root");
        let adapter = ClaudeCodeAdapter::with_config_root(root.clone(), "My Engine".into());
        assert_eq!(adapter.settings_path(), root.join("settings.json"));
        assert_eq!(adapter.legacy_settings_path(), None);
    }

    #[test]
    fn engine_instance_resolves_a_relative_settings_override() {
        let root = PathBuf::from("/tmp/agentbro-root");
        let adapter = ClaudeCodeAdapter::for_engine_instance(
            root.clone(),
            "My Engine".into(),
            Some("launcher settings.json"),
        )
        .expect("relative override resolves");
        assert_eq!(adapter.settings_path(), root.join("launcher settings.json"));
    }

    #[test]
    fn removing_hooks_clears_the_selected_and_legacy_settings_files() {
        let fixture =
            crate::skills::installer::TempInstallDir::create_in(&std::env::temp_dir()).unwrap();
        let root = fixture.path().join("root");
        std::fs::create_dir_all(&root).unwrap();
        let legacy = root.join("settings.json");
        let selected = fixture.path().join("自定义 settings.json");

        for path in [&legacy, &selected] {
            hook_manager::write_json_config(
                path,
                &json!({
                    "model": "opus",
                    "hooks": {
                        "Stop": [
                            { "hooks": [{ "type": "command", "command": "/usr/bin/env agentbro-bridge --source claude-code --event Stop" }] },
                            { "hooks": [{ "type": "command", "command": "echo unrelated" }] }
                        ]
                    }
                }),
            )
            .unwrap();
        }

        let adapter = ClaudeCodeAdapter::with_config_root_and_settings_file(
            root.clone(),
            "My Engine".into(),
            Some(selected.clone()),
        );
        adapter
            .remove_hooks_from_managed_paths()
            .expect("remove hooks");

        for path in [&legacy, &selected] {
            let content = std::fs::read_to_string(path).unwrap();
            assert!(
                !content.contains("agentbro-bridge"),
                "{path:?} still carries our hook"
            );
            assert!(
                content.contains("echo unrelated"),
                "{path:?} lost an unrelated hook"
            );
            assert!(content.contains("opus"), "{path:?} lost user settings");
        }
    }

    #[test]
    fn removing_hooks_tolerates_missing_settings_files() {
        let fixture =
            crate::skills::installer::TempInstallDir::create_in(&std::env::temp_dir()).unwrap();
        let root = fixture.path().join("root");
        std::fs::create_dir_all(&root).unwrap();
        let adapter = ClaudeCodeAdapter::with_config_root_and_settings_file(
            root,
            "My Engine".into(),
            Some(fixture.path().join("missing settings.json")),
        );
        adapter
            .remove_hooks_from_managed_paths()
            .expect("missing files are fine");
    }

    #[test]
    fn parses_stop_as_assistant_response_complete() {
        let adapter = ClaudeCodeAdapter::new();
        let event = adapter
            .parse_event(&json!({
                "event": "Stop",
                "session_id": "session-1",
                "cwd": "/tmp/project",
                "summary": "All checks passed"
            }))
            .expect("Stop event should parse");

        match event {
            AgentEvent::AssistantResponseComplete { session_id, text } => {
                assert_eq!(session_id, "session-1");
                assert_eq!(text, "All checks passed");
            }
            other => panic!("expected AssistantResponseComplete, got {other:?}"),
        }
    }

    #[test]
    fn parses_notification_with_message_and_status() {
        let adapter = ClaudeCodeAdapter::new();
        let event = adapter
            .parse_event(&json!({
                "event": "Notification",
                "session_id": "session-1",
                "cwd": "/tmp/project",
                "message": "Task done",
                "status": "waiting_for_input"
            }))
            .expect("Notification event should parse");

        match event {
            AgentEvent::Notification {
                session_id,
                message,
                status,
            } => {
                assert_eq!(session_id, "session-1");
                assert_eq!(message, "Task done");
                assert_eq!(status.as_deref(), Some("waiting_for_input"));
            }
            other => panic!("expected Notification, got {other:?}"),
        }
    }

    #[test]
    fn terminal_message_scripts_target_tty_and_submit() {
        let iterm_script = build_iterm_write_script("/dev/ttys001", "ok");
        assert!(iterm_script.contains("tty of s contains \"/dev/ttys001\""));
        assert!(iterm_script.contains("write text \"ok\" newline no"));
        assert!(iterm_script.contains("write text (ASCII character 13) newline no"));
        assert!(!iterm_script.contains("activate"));
        assert!(!iterm_script.contains("select s"));
        assert!(!iterm_script.contains("select w"));
        assert!(!iterm_script.contains("System Events"));

        let terminal_script = build_terminal_write_script("/dev/ttys001", "ok");
        assert!(terminal_script.contains("tty of t is \"/dev/ttys001\""));
        assert!(terminal_script.contains("do script \"ok\" in t"));

        let fallback_script = build_system_events_paste_script("默认 LOGO");
        assert!(fallback_script.contains("set the clipboard to \"默认 LOGO\""));
        assert!(fallback_script.contains("keystroke \"v\" using command down"));
        assert!(fallback_script.contains("delay 0.05"));
        assert!(fallback_script.contains("key code 36"));
    }

    #[test]
    fn apple_script_string_literal_escapes_quotes_and_newlines() {
        assert_eq!(
            apple_script_string_literal("say \"hi\"\nnext"),
            "\"say \\\"hi\\\"\" & linefeed & \"next\""
        );
    }

    #[test]
    fn parses_subagent_start_with_rich_metadata() {
        let adapter = ClaudeCodeAdapter::new();
        let event = adapter
            .parse_event(&json!({
                "event": "SubagentStart",
                "session_id": "session-1",
                "cwd": "/tmp/project",
                "agentId": "agent-1",
                "name": "checkout-audit",
                "description": "Research checkout flow",
                "agentType": "research",
                "transcriptPath": "/tmp/main.jsonl"
            }))
            .expect("SubagentStart event should parse");

        match event {
            AgentEvent::SubagentStart {
                session_id,
                agent_id,
                name,
                description,
                agent_type,
                transcript_path,
            } => {
                assert_eq!(session_id, "session-1");
                assert_eq!(agent_id, "agent-1");
                assert_eq!(name.as_deref(), Some("checkout-audit"));
                assert_eq!(description, "Research checkout flow");
                assert_eq!(agent_type.as_deref(), Some("research"));
                assert_eq!(transcript_path.as_deref(), Some("/tmp/main.jsonl"));
            }
            other => panic!("expected SubagentStart, got {other:?}"),
        }
    }

    #[test]
    fn parses_subagent_stop_with_rich_metadata() {
        let adapter = ClaudeCodeAdapter::new();
        let event = adapter
            .parse_event(&json!({
                "event": "SubagentStop",
                "session_id": "session-1",
                "cwd": "/tmp/project",
                "agent_id": "agent-1",
                "agent_status": "completed",
                "name": "checkout-audit",
                "agent_type": "research",
                "transcript_path": "/tmp/main.jsonl",
                "agent_transcript_path": "/tmp/agent.jsonl",
                "last_assistant_message": "Finished checkout flow audit"
            }))
            .expect("SubagentStop event should parse");

        match event {
            AgentEvent::SubagentStop {
                session_id,
                agent_id,
                status,
                name,
                agent_type,
                transcript_path,
                agent_transcript_path,
                last_assistant_message,
            } => {
                assert_eq!(session_id, "session-1");
                assert_eq!(agent_id, "agent-1");
                assert_eq!(status, "completed");
                assert_eq!(name.as_deref(), Some("checkout-audit"));
                assert_eq!(agent_type.as_deref(), Some("research"));
                assert_eq!(transcript_path.as_deref(), Some("/tmp/main.jsonl"));
                assert_eq!(agent_transcript_path.as_deref(), Some("/tmp/agent.jsonl"));
                assert_eq!(
                    last_assistant_message.as_deref(),
                    Some("Finished checkout flow audit")
                );
            }
            other => panic!("expected SubagentStop, got {other:?}"),
        }
    }

    #[test]
    fn parses_stop_failure_as_error() {
        let adapter = ClaudeCodeAdapter::new();
        let event = adapter
            .parse_event(&json!({
                "event": "StopFailure",
                "session_id": "session-1",
                "cwd": "/tmp/project",
                "error": "API request failed"
            }))
            .expect("StopFailure event should parse");

        match event {
            AgentEvent::Error {
                session_id,
                message,
            } => {
                assert_eq!(session_id, "session-1");
                assert_eq!(message, "API request failed");
            }
            other => panic!("expected Error, got {other:?}"),
        }
    }

    #[test]
    fn parses_status_line_rate_limits() {
        let adapter = ClaudeCodeAdapter::new();
        let event = adapter
            .parse_event(&json!({
                "event": "StatusLineUpdate",
                "session_id": "session-1",
                "cwd": "/tmp/project",
                "statusLineText": "5h 42%",
                "rateLimits": {
                    "fiveHour": { "usedPercentage": 42, "remaining": "1h20m" },
                    "sevenDay": { "usedPercentage": 7, "remaining": "6d3h" }
                },
                "contextWindow": {
                    "totalInputTokens": 12000,
                    "totalOutputTokens": 3000,
                    "contextWindowSize": 200000,
                    "usedPercentage": 7.5
                },
                "lastMainAgentAt": 1778640000000_i64,
                "cacheTTLMs": 300000_i64
            }))
            .expect("StatusLineUpdate event should parse");

        match event {
            AgentEvent::RateLimitUpdate {
                session_id,
                five_hour_usage,
                five_hour_remaining,
                seven_day_usage,
                seven_day_remaining,
                status_line_text,
                total_input_tokens,
                total_output_tokens,
                context_window_size,
                context_used_percentage,
                last_main_agent_at,
                cache_ttl_ms,
            } => {
                assert_eq!(session_id, "session-1");
                assert_eq!(five_hour_usage, Some(42.0));
                assert_eq!(five_hour_remaining.as_deref(), Some("1h20m"));
                assert_eq!(seven_day_usage, Some(7.0));
                assert_eq!(seven_day_remaining.as_deref(), Some("6d3h"));
                assert_eq!(status_line_text.as_deref(), Some("5h 42%"));
                assert_eq!(total_input_tokens, Some(12000));
                assert_eq!(total_output_tokens, Some(3000));
                assert_eq!(context_window_size, Some(200000));
                assert_eq!(context_used_percentage, Some(7.5));
                assert_eq!(last_main_agent_at, Some(1778640000000));
                assert_eq!(cache_ttl_ms, Some(300000));
            }
            other => panic!("expected RateLimitUpdate, got {other:?}"),
        }
    }

    #[test]
    fn parses_status_line_without_rate_limits() {
        let adapter = ClaudeCodeAdapter::new();
        let event = adapter
            .parse_event(&json!({
                "event": "StatusLineUpdate",
                "session_id": "session-1",
                "cwd": "/tmp/project",
                "statusLineText": "ctx 7%",
                "contextWindow": {
                    "totalInputTokens": 12000,
                    "totalOutputTokens": 3000,
                    "contextWindowSize": 200000,
                    "usedPercentage": 7.5
                },
                "lastMainAgentAt": 1778640000000_i64,
                "cacheTTLMs": 300000_i64
            }))
            .expect("StatusLineUpdate without rate limits should parse");

        match event {
            AgentEvent::RateLimitUpdate {
                five_hour_usage,
                five_hour_remaining,
                seven_day_usage,
                seven_day_remaining,
                status_line_text,
                total_input_tokens,
                total_output_tokens,
                context_window_size,
                context_used_percentage,
                last_main_agent_at,
                cache_ttl_ms,
                ..
            } => {
                assert_eq!(five_hour_usage, None);
                assert_eq!(five_hour_remaining, None);
                assert_eq!(seven_day_usage, None);
                assert_eq!(seven_day_remaining, None);
                assert_eq!(status_line_text.as_deref(), Some("ctx 7%"));
                assert_eq!(total_input_tokens, Some(12000));
                assert_eq!(total_output_tokens, Some(3000));
                assert_eq!(context_window_size, Some(200000));
                assert_eq!(context_used_percentage, Some(7.5));
                assert_eq!(last_main_agent_at, Some(1778640000000));
                assert_eq!(cache_ttl_ms, Some(300000));
            }
            other => panic!("expected RateLimitUpdate, got {other:?}"),
        }
    }

    #[test]
    fn parses_plan_approval() {
        let adapter = ClaudeCodeAdapter::new();
        let event = adapter
            .parse_event(&json!({
                "event": "PlanApproval",
                "session_id": "session-1",
                "cwd": "/tmp/project",
                "plan_title": "Implement checkout",
                "plan_content": "1. Edit API\n2. Run tests",
                "requested_permissions": [
                    { "tool": "Edit", "prompt": "Update checkout.ts" },
                    "Bash: npm test"
                ]
            }))
            .expect("PlanApproval event should parse");

        match event {
            AgentEvent::PlanApproval {
                session_id,
                title,
                content,
                permissions,
            } => {
                assert_eq!(session_id, "session-1");
                assert_eq!(title, "Implement checkout");
                assert_eq!(content, "1. Edit API\n2. Run tests");
                assert_eq!(
                    permissions,
                    vec![
                        "Edit: Update checkout.ts".to_string(),
                        "Bash: npm test".to_string()
                    ]
                );
            }
            other => panic!("expected PlanApproval, got {other:?}"),
        }
    }

    #[test]
    fn parses_ask_question_with_questions() {
        let adapter = ClaudeCodeAdapter::new();
        let event = adapter
            .parse_event(&json!({
                "event": "AskQuestion",
                "session_id": "session-1",
                "cwd": "/tmp/project",
                "question": "[Deploy] Choose options",
                "options": ["Preview", "Ship"],
                "descriptions": ["Open staging", "Release now"],
                "header": "Deploy",
                "multi_select": true,
                "questions": [
                    {
                        "header": "Deploy",
                        "question": "Which target?",
                        "options": [
                            { "label": "Preview", "description": "Open staging" },
                            { "label": "Ship", "description": "Release now" }
                        ],
                        "multiSelect": true
                    },
                    {
                        "question": "Notify channel?",
                        "options": [
                            { "label": "Yes" },
                            { "label": "No" }
                        ]
                    }
                ]
            }))
            .expect("AskQuestion event should parse");

        match event {
            AgentEvent::AskQuestion {
                session_id,
                question,
                options,
                descriptions,
                header,
                multi_select,
                questions,
            } => {
                assert_eq!(session_id, "session-1");
                assert_eq!(question, "[Deploy] Choose options");
                assert_eq!(options, vec!["Preview".to_string(), "Ship".to_string()]);
                assert_eq!(
                    descriptions,
                    vec!["Open staging".to_string(), "Release now".to_string()]
                );
                assert_eq!(header.as_deref(), Some("Deploy"));
                assert!(multi_select);
                assert_eq!(questions.len(), 2);
                assert_eq!(questions[0].header.as_deref(), Some("Deploy"));
                assert_eq!(questions[0].question, "Which target?");
                assert!(questions[0].multi_select);
                assert_eq!(questions[0].options[0].label, "Preview");
                assert_eq!(
                    questions[0].options[0].description.as_deref(),
                    Some("Open staging")
                );
                assert_eq!(questions[1].question, "Notify channel?");
                assert!(!questions[1].multi_select);
            }
            other => panic!("expected AskQuestion, got {other:?}"),
        }
    }

    #[test]
    fn post_tool_use_reports_error_when_the_bridge_marks_a_failure() {
        let adapter = ClaudeCodeAdapter::new();
        let event = adapter
            .parse_event(&json!({
                "agent": "claude-code",
                "event": "PostToolUse",
                "session_id": "session-1",
                "cwd": "/tmp/project",
                "tool": "Bash",
                "tool_input": {"command": "false"},
                "tool_error": "exit status 1"
            }))
            .expect("parse");
        match event {
            AgentEvent::ToolUse { status, .. } => assert_eq!(status, "error"),
            other => panic!("expected ToolUse, got {other:?}"),
        }
    }

    #[test]
    fn post_tool_use_reports_success_without_a_tool_error() {
        let adapter = ClaudeCodeAdapter::new();
        let event = adapter
            .parse_event(&json!({
                "agent": "claude-code",
                "event": "PostToolUse",
                "session_id": "session-1",
                "cwd": "/tmp/project",
                "tool": "Read",
                "tool_input": {"file_path": "src/main.rs"},
                "tool_response": {"exit_code": 0}
            }))
            .expect("parse");
        match event {
            AgentEvent::ToolUse { status, .. } => assert_eq!(status, "success"),
            other => panic!("expected ToolUse, got {other:?}"),
        }
    }
}
