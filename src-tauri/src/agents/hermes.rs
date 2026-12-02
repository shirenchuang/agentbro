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
}
