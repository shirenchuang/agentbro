// HermesAdapter — Agent adapter for Hermes AI agent

use super::profiles;
use super::{AdapterStatus, AgentAdapter, AgentEvent};
use std::path::PathBuf;

pub struct HermesAdapter {
    status: AdapterStatus,
}

impl HermesAdapter {
    pub fn new() -> Self {
        let status = Self::detect_status();
        Self { status }
    }

    fn detect_status() -> AdapterStatus {
        super::programs::detected_status_for_agent_program("hermes")
    }

    fn plugin_path(&self) -> PathBuf {
        profiles::configuration_url(&profiles::hermes_profile())
    }
}

impl AgentAdapter for HermesAdapter {
    fn name(&self) -> &str {
        "hermes"
    }
    fn display_name(&self) -> &str {
        "Hermes"
    }
    fn icon(&self) -> &str {
        "hermes"
    }

    fn install_hooks(&self) -> Result<(), Box<dyn std::error::Error>> {
        profiles::install(&profiles::hermes_profile())?;
        log::info!("Hermes plugin hooks installed");
        Ok(())
    }

    fn remove_hooks(&self) -> Result<(), Box<dyn std::error::Error>> {
        profiles::uninstall(&profiles::hermes_profile())?;
        log::info!("Hermes plugin hooks removed");
        Ok(())
    }

    fn status(&self) -> AdapterStatus {
        self.status.clone()
    }

    fn detect_status_now(&self) -> AdapterStatus {
        Self::detect_status()
    }

    fn parse_event(
        &self,
        raw: &serde_json::Value,
    ) -> Result<AgentEvent, Box<dyn std::error::Error>> {
        let session_id = raw
            .get("session_id")
            .and_then(|v| v.as_str())
            .unwrap_or("unknown")
            .to_string();
        let event = raw.get("event").and_then(|v| v.as_str()).unwrap_or("");
        let tool_name = string_field(raw, &["tool", "tool_name", "toolName"])
            .unwrap_or("Tool")
            .to_string();
        let tool_input = raw
            .get("tool_input")
            .or_else(|| raw.get("toolInput"))
            .map(|v| v.to_string())
            .unwrap_or_default();
        match event {
            "session_start" | "SessionStart" => Ok(AgentEvent::SessionStart {
                session_id,
                project: super::project_name_from_path(
                    raw.get("cwd").and_then(|v| v.as_str()).unwrap_or(""),
                ),
                cwd: raw
                    .get("cwd")
                    .and_then(|v| v.as_str())
                    .unwrap_or("")
                    .to_string(),
                terminal: "".to_string(),
                agent_type: "hermes".to_string(),
            }),
            "session_end" | "SessionEnd" => Ok(AgentEvent::SessionEnd { session_id }),
            // The generated plugin emits every event below (`profiles.rs`
            // `hermes_plugin_files`); without these arms they all degraded to
            // `Event: <name>` and Hermes sessions never showed tool activity.
            "user_prompt_submit" | "UserPromptSubmit" => Ok(AgentEvent::Processing {
                session_id,
                description: user_prompt_description(raw),
            }),
            "pre_tool_use" | "PreToolUse" => Ok(AgentEvent::ToolUse {
                session_id,
                tool_name,
                tool_input,
                tool_target: None,
                status: "running".to_string(),
            }),
            "post_tool_use" | "PostToolUse" => Ok(AgentEvent::ToolUse {
                session_id,
                tool_name,
                tool_input,
                tool_target: None,
                status: super::post_tool_status(raw),
            }),
            "post_tool_use_failure" | "PostToolUseFailure" => Ok(AgentEvent::ToolUse {
                session_id,
                tool_name,
                tool_input,
                tool_target: None,
                status: "error".to_string(),
            }),
            "notification" | "Notification" => Ok(AgentEvent::Notification {
                session_id,
                message: string_field(raw, &["message", "notification"])
                    .unwrap_or("")
                    .to_string(),
                status: string_field(raw, &["status"]).map(ToString::to_string),
            }),
            "Stop" => Ok(AgentEvent::AssistantResponseComplete {
                session_id,
                text: raw
                    .get("summary")
                    .or_else(|| raw.get("last_assistant_message"))
                    .or_else(|| raw.get("message"))
                    .and_then(|v| v.as_str())
                    .filter(|v| !v.trim().is_empty())
                    .unwrap_or("Task completed")
                    .to_string(),
            }),
            _ => Ok(AgentEvent::Processing {
                session_id,
                description: format!("Event: {}", event),
            }),
        }
    }

    fn hook_config_paths(&self) -> Vec<PathBuf> {
        vec![self.plugin_path()]
    }

    fn hooks_installed(&self) -> bool {
        profiles::is_installed(&profiles::hermes_profile())
    }
}

fn string_field<'a>(raw: &'a serde_json::Value, keys: &[&str]) -> Option<&'a str> {
    keys.iter()
        .find_map(|key| raw.get(key).and_then(|value| value.as_str()))
}

fn user_prompt_description(raw: &serde_json::Value) -> String {
    string_field(raw, &["description"])
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .map(ToString::to_string)
        .or_else(|| {
            string_field(raw, &["prompt", "user_prompt", "userPrompt", "message"])
                .map(str::trim)
                .filter(|value| !value.is_empty())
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
        .unwrap_or_else(|| "Processing user input".to_string())
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn adapter() -> HermesAdapter {
        HermesAdapter {
            status: AdapterStatus::Unavailable,
        }
    }

    /// The bridge normalizes every session-end spelling to `SessionEnd`, so a
    /// snake_case-only arm left Hermes sessions stuck in Processing forever.
    #[test]
    fn parse_event_maps_normalized_session_end() {
        let raw = json!({
            "agent": "hermes",
            "event": "SessionEnd",
            "session_id": "hermes-1",
        });
        let evt = adapter().parse_event(&raw).expect("parse");
        assert!(matches!(evt, AgentEvent::SessionEnd { session_id } if session_id == "hermes-1"));
    }

    #[test]
    fn parse_event_maps_snake_case_session_end() {
        let raw = json!({
            "agent": "hermes",
            "event": "session_end",
            "session_id": "hermes-2",
        });
        let evt = adapter().parse_event(&raw).expect("parse");
        assert!(matches!(evt, AgentEvent::SessionEnd { session_id } if session_id == "hermes-2"));
    }

    /// The generated Hermes plugin emits `UserPromptSubmit` from `pre_llm_call`
    /// (`profiles.rs` `hermes_plugin_files`) and the bridge forwards the prompt,
    /// so the adapter must not degrade it to `Event: UserPromptSubmit`.
    #[test]
    fn parse_event_maps_user_prompt_submit_to_the_prompt_preview() {
        let raw = json!({
            "agent": "hermes",
            "event": "UserPromptSubmit",
            "session_id": "hermes-3",
            "status": "processing",
            "prompt": "Refactor the parser",
        });
        let evt = adapter().parse_event(&raw).expect("parse");
        match evt {
            AgentEvent::Processing {
                session_id,
                description,
            } => {
                assert_eq!(session_id, "hermes-3");
                assert!(
                    description.contains("Refactor the parser"),
                    "description was {description:?}"
                );
                assert!(
                    !description.starts_with("Event:"),
                    "description fell back to {description:?}"
                );
            }
            other => panic!("expected Processing, got {other:?}"),
        }
    }

    /// `pre_tool_call` emits `PreToolUse`; the bridge forwards `tool` /
    /// `tool_input` and `status: "running_tool"`, so the island must see a
    /// running tool instead of `Event: PreToolUse`.
    #[test]
    fn parse_event_maps_pre_tool_use_to_a_running_tool() {
        let raw = json!({
            "agent": "hermes",
            "event": "PreToolUse",
            "session_id": "hermes-4",
            "status": "running_tool",
            "tool": "Bash",
            "tool_input": {"command": "ls -la"},
        });
        let evt = adapter().parse_event(&raw).expect("parse");
        match evt {
            AgentEvent::ToolUse {
                session_id,
                tool_name,
                tool_input,
                status,
                ..
            } => {
                assert_eq!(session_id, "hermes-4");
                assert_eq!(tool_name, "Bash");
                assert_eq!(status, "running");
                assert!(
                    tool_input.contains("ls -la"),
                    "tool_input was {tool_input:?}"
                );
            }
            other => panic!("expected ToolUse, got {other:?}"),
        }
    }

    /// `post_tool_call` emits `PostToolUse`; the bridge derives `tool_error`
    /// from the payload, so the shared `post_tool_status` must decide the
    /// outcome instead of the event being dropped.
    #[test]
    fn parse_event_maps_post_tool_use_status_from_tool_error() {
        let success = json!({
            "agent": "hermes",
            "event": "PostToolUse",
            "session_id": "hermes-5",
            "status": "processing",
            "tool": "Bash",
            "tool_input": {"command": "ls"},
            "tool_response": {"stdout": "ok"},
        });
        match adapter().parse_event(&success).expect("parse") {
            AgentEvent::ToolUse {
                tool_name, status, ..
            } => {
                assert_eq!(tool_name, "Bash");
                assert_eq!(status, "success");
            }
            other => panic!("expected ToolUse, got {other:?}"),
        }

        let failure = json!({
            "agent": "hermes",
            "event": "PostToolUse",
            "session_id": "hermes-5",
            "status": "processing",
            "tool": "Bash",
            "tool_input": {"command": "ls"},
            "tool_error": "exit status 1",
        });
        match adapter().parse_event(&failure).expect("parse") {
            AgentEvent::ToolUse { status, .. } => assert_eq!(status, "error"),
            other => panic!("expected ToolUse, got {other:?}"),
        }
    }

    /// `post_tool_call` switches to `PostToolUseFailure` when the Hermes result
    /// carries an error, so a failed tool must land as `error`.
    #[test]
    fn parse_event_maps_post_tool_use_failure_to_an_errored_tool() {
        let raw = json!({
            "agent": "hermes",
            "event": "PostToolUseFailure",
            "session_id": "hermes-6",
            "status": "processing",
            "tool": "Bash",
            "tool_input": {"command": "false"},
            "tool_error": "exit status 1",
        });
        let evt = adapter().parse_event(&raw).expect("parse");
        match evt {
            AgentEvent::ToolUse {
                session_id,
                tool_name,
                status,
                ..
            } => {
                assert_eq!(session_id, "hermes-6");
                assert_eq!(tool_name, "Bash");
                assert_eq!(status, "error");
            }
            other => panic!("expected ToolUse, got {other:?}"),
        }
    }

    /// `post_llm_call` emits `Notification` with
    /// `notification_type: "assistant_message"`; the server has a dedicated
    /// branch for that type (`hooks/server.rs` `process_notification`), which
    /// only runs when the adapter returns `AgentEvent::Notification`.
    #[test]
    fn parse_event_maps_notification_to_a_notification_event() {
        let raw = json!({
            "agent": "hermes",
            "event": "Notification",
            "session_id": "hermes-7",
            "status": "notification",
            "notification_type": "assistant_message",
            "message": "Done refactoring",
        });
        let evt = adapter().parse_event(&raw).expect("parse");
        match evt {
            AgentEvent::Notification {
                session_id,
                message,
                status,
            } => {
                assert_eq!(session_id, "hermes-7");
                assert_eq!(message, "Done refactoring");
                assert_eq!(status.as_deref(), Some("notification"));
            }
            other => panic!("expected Notification, got {other:?}"),
        }
    }

    /// The adapter historically accepted both spellings, so the new branches
    /// keep snake_case working too.
    #[test]
    fn parse_event_accepts_snake_case_spellings_for_the_new_events() {
        let cases = [
            ("user_prompt_submit", "prompt", "Ship it"),
            ("pre_tool_use", "tool", "Bash"),
            ("post_tool_use", "tool", "Bash"),
            ("post_tool_use_failure", "tool", "Bash"),
            ("notification", "message", "Done"),
        ];
        for (event, key, value) in cases {
            let raw = json!({
                "agent": "hermes",
                "event": event,
                "session_id": "hermes-8",
                key: value,
            });
            let evt = adapter().parse_event(&raw).expect("parse");
            let description = match &evt {
                AgentEvent::Processing { description, .. } => description.clone(),
                _ => String::new(),
            };
            assert!(
                !description.starts_with("Event:"),
                "{event} fell back to {description:?}"
            );
            assert!(
                !matches!(evt, AgentEvent::Processing { .. } if event != "user_prompt_submit"),
                "{event} must not degrade to Processing"
            );
        }
    }
}
