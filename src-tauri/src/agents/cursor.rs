// CursorAdapter — Agent adapter for Cursor IDE

use super::{profiles, AdapterStatus, AgentAdapter, AgentEvent};
use std::path::PathBuf;

pub struct CursorAdapter {
    config_root: PathBuf,
    status: AdapterStatus,
}

impl CursorAdapter {
    pub fn new() -> Self {
        let home = dirs::home_dir().unwrap_or_else(std::env::temp_dir);
        let config_root = home.join(".cursor");
        let status = Self::detect_status();
        Self {
            config_root,
            status,
        }
    }

    fn detect_status() -> AdapterStatus {
        super::programs::detected_status_for_agent_program("cursor")
    }

    fn hooks_path(&self) -> PathBuf {
        self.config_root.join("hooks.json")
    }
}

impl AgentAdapter for CursorAdapter {
    fn name(&self) -> &str {
        "cursor"
    }
    fn display_name(&self) -> &str {
        "Cursor"
    }
    fn icon(&self) -> &str {
        "cursor"
    }

    fn install_hooks(&self) -> Result<(), Box<dyn std::error::Error>> {
        profiles::install_at(&profiles::cursor_profile(), &self.hooks_path())?;
        log::info!("Cursor hooks installed");
        Ok(())
    }

    fn remove_hooks(&self) -> Result<(), Box<dyn std::error::Error>> {
        profiles::uninstall_at(&profiles::cursor_profile(), &self.hooks_path())?;
        log::info!("Cursor hooks removed");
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
                terminal: raw
                    .get("tty")
                    .and_then(|v| v.as_str())
                    .unwrap_or("")
                    .to_string(),
                agent_type: "cursor".to_string(),
            }),
            "session_end" | "SessionEnd" => Ok(AgentEvent::SessionEnd { session_id }),
            "Stop" if raw["outcome"] == "aborted" => Ok(AgentEvent::Interrupt { session_id }),
            "Stop" if raw["outcome"] == "error" => Ok(AgentEvent::Error {
                session_id,
                message: "Cursor reported an error".to_string(),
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
            // Cursor's own hook events, forwarded by the bridge with its key
            // names (`command`, `tool_result`, `mcp_*`, `response_content`,
            // `thought_content`).
            "beforeShellExecution"
            | "afterShellExecution"
            | "beforeMCPExecution"
            | "afterMCPExecution"
            | "afterAgentResponse"
            | "afterAgentThought" => {
                let cwd = raw.get("cwd").and_then(|v| v.as_str()).unwrap_or("");
                match super::parse_cursor_execution_event(raw, event, &session_id, cwd) {
                    Some(parsed) => Ok(parsed),
                    None => Ok(AgentEvent::Processing {
                        session_id,
                        description: format!("Event: {}", event),
                    }),
                }
            }
            _ => Ok(AgentEvent::Processing {
                session_id,
                description: format!("Event: {}", event),
            }),
        }
    }

    fn hooks_installed(&self) -> bool {
        self.has_agentbro_hooks()
    }

    fn hook_config_paths(&self) -> Vec<PathBuf> {
        vec![self.hooks_path()]
    }
}

impl CursorAdapter {
    pub fn is_cursor_installed() -> bool {
        !matches!(Self::detect_status(), AdapterStatus::Unavailable)
    }

    pub fn has_agentbro_hooks(&self) -> bool {
        profiles::is_installed_at(&profiles::cursor_profile(), &self.hooks_path())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn adapter() -> CursorAdapter {
        CursorAdapter {
            config_root: PathBuf::from("/tmp"),
            status: AdapterStatus::Unavailable,
        }
    }

    /// The bridge forwards Cursor's shell hooks with its own key names
    /// (`bridge/main.rs` `beforeShellExecution` / `afterShellExecution`), so the
    /// adapter must produce the execution events instead of `Event: <name>`.
    #[test]
    fn parse_event_maps_cursor_shell_execution_hooks() {
        let start = json!({
            "agent": "cursor",
            "event": "beforeShellExecution",
            "session_id": "cursor-1",
            "cwd": "/work",
            "status": "shell_starting",
            "command": "ls -la",
            "shell_cwd": "/work",
        });
        match adapter().parse_event(&start).expect("parse") {
            AgentEvent::ShellExecutionStart {
                session_id,
                command,
                cwd,
            } => {
                assert_eq!(session_id, "cursor-1");
                assert_eq!(command, "ls -la");
                assert_eq!(cwd, "/work");
            }
            other => panic!("expected ShellExecutionStart, got {other:?}"),
        }

        let end = json!({
            "agent": "cursor",
            "event": "afterShellExecution",
            "session_id": "cursor-1",
            "cwd": "/work",
            "status": "shell_completed",
            "command": "ls -la",
            "stdout": "a\nb",
            "stderr": "",
            "exit_code": 0,
            "duration_ms": 42,
        });
        match adapter().parse_event(&end).expect("parse") {
            AgentEvent::ShellExecutionEnd {
                command,
                exit_code,
                stdout,
                stderr,
                duration_ms,
                ..
            } => {
                assert_eq!(command, "ls -la");
                assert_eq!(exit_code, Some(0));
                assert_eq!(stdout.as_deref(), Some("a\nb"));
                assert_eq!(stderr.as_deref(), Some(""));
                assert_eq!(duration_ms, 42);
            }
            other => panic!("expected ShellExecutionEnd, got {other:?}"),
        }
    }

    #[test]
    fn parse_event_maps_cursor_mcp_execution_hooks() {
        let start = json!({
            "agent": "cursor",
            "event": "beforeMCPExecution",
            "session_id": "cursor-2",
            "status": "mcp_starting",
            "mcp_tool": "search",
            "mcp_server": "docs",
            "mcp_arguments": {"query": "rust"},
        });
        match adapter().parse_event(&start).expect("parse") {
            AgentEvent::MCPExecutionStart {
                session_id,
                server_name,
                tool_name,
                arguments,
            } => {
                assert_eq!(session_id, "cursor-2");
                assert_eq!(server_name, "docs");
                assert_eq!(tool_name, "search");
                assert_eq!(arguments, r#"{"query":"rust"}"#);
            }
            other => panic!("expected MCPExecutionStart, got {other:?}"),
        }

        let end = json!({
            "agent": "cursor",
            "event": "afterMCPExecution",
            "session_id": "cursor-2",
            "status": "mcp_completed",
            "mcp_tool": "search",
            "mcp_server": "docs",
            "mcp_result": {"hits": 2},
            "mcp_error": "boom",
            "duration_ms": 7,
        });
        match adapter().parse_event(&end).expect("parse") {
            AgentEvent::MCPExecutionEnd {
                server_name,
                tool_name,
                result,
                error,
                duration_ms,
                ..
            } => {
                assert_eq!(server_name, "docs");
                assert_eq!(tool_name, "search");
                assert_eq!(result.as_deref(), Some(r#"{"hits":2}"#));
                assert_eq!(error.as_deref(), Some("boom"));
                assert_eq!(duration_ms, 7);
            }
            other => panic!("expected MCPExecutionEnd, got {other:?}"),
        }
    }

    #[test]
    fn parse_event_maps_cursor_agent_response_and_thought() {
        let response = json!({
            "agent": "cursor",
            "event": "afterAgentResponse",
            "session_id": "cursor-3",
            "status": "response_received",
            "response_content": "done",
            "content_type": "markdown",
        });
        match adapter().parse_event(&response).expect("parse") {
            AgentEvent::AgentResponse {
                session_id,
                content,
                content_type,
            } => {
                assert_eq!(session_id, "cursor-3");
                assert_eq!(content, "done");
                assert_eq!(content_type, "markdown");
            }
            other => panic!("expected AgentResponse, got {other:?}"),
        }

        let thought = json!({
            "agent": "cursor",
            "event": "afterAgentThought",
            "session_id": "cursor-3",
            "status": "thought_processed",
            "thought_content": "thinking",
        });
        match adapter().parse_event(&thought).expect("parse") {
            AgentEvent::AgentThought {
                session_id,
                thought,
            } => {
                assert_eq!(session_id, "cursor-3");
                assert_eq!(thought, "thinking");
            }
            other => panic!("expected AgentThought, got {other:?}"),
        }
    }

    #[test]
    fn cursor_observes_the_native_hooks_file_and_normalized_event_names() {
        let adapter = adapter();
        assert_eq!(
            adapter.hook_config_paths(),
            vec![adapter.config_root.join("hooks.json")]
        );
        let parse = |event, outcome| {
            adapter
                .parse_event(&json!({
                    "event": event, "session_id": "cursor-5", "outcome": outcome,
                }))
                .unwrap()
        };
        assert!(matches!(
            parse("SessionEnd", ""),
            AgentEvent::SessionEnd { .. }
        ));
        assert!(matches!(
            parse("Stop", "aborted"),
            AgentEvent::Interrupt { .. }
        ));
        assert!(matches!(parse("Stop", "error"), AgentEvent::Error { .. }));
    }

    /// The existing session / stop branches must keep working.
    #[test]
    fn parse_event_keeps_session_and_stop_branches() {
        let start = json!({
            "agent": "cursor",
            "event": "SessionStart",
            "session_id": "cursor-4",
            "cwd": "/work/project",
        });
        assert!(matches!(
            adapter().parse_event(&start).expect("parse"),
            AgentEvent::SessionStart { session_id, agent_type, .. }
                if session_id == "cursor-4" && agent_type == "cursor"
        ));

        let end = json!({
            "agent": "cursor",
            "event": "session_end",
            "session_id": "cursor-4",
        });
        assert!(matches!(
            adapter().parse_event(&end).expect("parse"),
            AgentEvent::SessionEnd { session_id } if session_id == "cursor-4"
        ));

        let stop = json!({
            "agent": "cursor",
            "event": "Stop",
            "session_id": "cursor-4",
            "summary": "all done",
        });
        assert!(matches!(
            adapter().parse_event(&stop).expect("parse"),
            AgentEvent::AssistantResponseComplete { text, .. } if text == "all done"
        ));
    }
}
