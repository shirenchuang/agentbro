// Agent Adapter Trait & Registry
pub mod antigravity;
pub mod claude_code;
pub mod cline;
pub mod codebuddy;
pub mod codebuddycn;
pub mod codex;
pub mod codex_app_server;
pub mod copilot;
pub mod cursor;
pub mod cursor_cli;
pub mod deepseek;
pub mod deepseek_harness;
pub mod detection;
pub mod droid;
pub mod executable;
pub mod gemini;
pub mod gemini_desktop;
pub mod hermes;
pub mod hook_manager;
pub mod kimi;
pub mod kiro;
pub mod opencode;
pub(crate) mod opencode_config;
pub mod pi;
pub mod profiles;
pub mod programs;
pub mod qoder;
pub mod qoder_cli;
pub mod qwen;
pub mod stepfun;
pub mod toml_hooks;
pub mod traits;
pub mod workbuddy;
pub mod zcode;

pub use traits::AgentAdapter;

use serde::{Deserialize, Serialize};

pub fn project_name_from_path(path: &str) -> String {
    path.trim()
        .trim_end_matches(['/', '\\'])
        .rsplit(['/', '\\'])
        .find(|part| !part.is_empty())
        .unwrap_or(path)
        .to_string()
}

pub fn post_tool_status(raw: &serde_json::Value) -> String {
    let failed = match raw.get("tool_error") {
        None | Some(serde_json::Value::Null) => false,
        Some(serde_json::Value::String(text)) => !text.trim().is_empty(),
        Some(_) => true,
    };
    if failed {
        "error".to_string()
    } else {
        "success".to_string()
    }
}

/// Parse the Cursor-shaped execution hooks the bridge forwards with its own key
/// names (`command`, `tool_result`, `mcp_*`, `response_content`,
/// `thought_content`). Shared by every adapter that can receive Cursor hooks so
/// the key priorities stay identical; returns `None` for any other event.
pub fn parse_cursor_execution_event(
    raw: &serde_json::Value,
    event: &str,
    session_id: &str,
    cwd: &str,
) -> Option<AgentEvent> {
    match event {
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
            Some(AgentEvent::ShellExecutionStart {
                session_id: session_id.to_string(),
                command,
                cwd: cwd.to_string(),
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
            Some(AgentEvent::ShellExecutionEnd {
                session_id: session_id.to_string(),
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
            Some(AgentEvent::MCPExecutionStart {
                session_id: session_id.to_string(),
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
            let result = raw.get("mcp_result").map(|value| match value {
                serde_json::Value::String(text) => text.clone(),
                value => value.to_string(),
            });
            let error = raw
                .get("mcp_error")
                .or_else(|| raw.get("error"))
                .and_then(|v| v.as_str())
                .map(|s| s.to_string());
            let duration_ms = raw.get("duration_ms").and_then(|v| v.as_u64()).unwrap_or(0);
            Some(AgentEvent::MCPExecutionEnd {
                session_id: session_id.to_string(),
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
            Some(AgentEvent::AgentResponse {
                session_id: session_id.to_string(),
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
            Some(AgentEvent::AgentThought {
                session_id: session_id.to_string(),
                thought,
            })
        }
        _ => None,
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub enum AdapterStatus {
    Active,
    Installed,
    Available,
    Unavailable,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub enum AgentEvent {
    SessionStart {
        session_id: String,
        project: String,
        cwd: String,
        terminal: String,
        agent_type: String,
    },
    SessionEnd {
        session_id: String,
    },
    Processing {
        session_id: String,
        description: String,
    },
    ToolUse {
        session_id: String,
        tool_name: String,
        tool_input: String,
        tool_target: Option<String>,
        status: String,
    },
    PermissionRequest {
        session_id: String,
        tool_name: String,
        diff: Option<String>,
        options: Option<Vec<String>>,
    },
    AskQuestion {
        session_id: String,
        question: String,
        options: Vec<String>,
        descriptions: Vec<String>,
        header: Option<String>,
        multi_select: bool,
        questions: Vec<QuestionItem>,
    },
    PlanApproval {
        session_id: String,
        title: String,
        content: String,
        permissions: Vec<String>,
    },
    TaskComplete {
        session_id: String,
        summary: String,
    },
    AssistantResponseComplete {
        session_id: String,
        text: String,
    },
    Error {
        session_id: String,
        message: String,
    },
    Interrupt {
        session_id: String,
    },
    TokenUsage {
        session_id: String,
        input: u64,
        output: u64,
        cache_read: u64,
        cache_create: u64,
    },
    RateLimitUpdate {
        session_id: String,
        five_hour_usage: Option<f64>,
        five_hour_remaining: Option<String>,
        seven_day_usage: Option<f64>,
        seven_day_remaining: Option<String>,
        status_line_text: Option<String>,
        total_input_tokens: Option<u64>,
        total_output_tokens: Option<u64>,
        context_window_size: Option<u64>,
        context_used_percentage: Option<f64>,
        last_main_agent_at: Option<i64>,
        cache_ttl_ms: Option<i64>,
    },
    Notification {
        session_id: String,
        message: String,
        status: Option<String>,
    },
    SubagentStart {
        session_id: String,
        agent_id: String,
        name: Option<String>,
        description: String,
        agent_type: Option<String>,
        transcript_path: Option<String>,
    },
    SubagentStop {
        session_id: String,
        agent_id: String,
        status: String,
        name: Option<String>,
        agent_type: Option<String>,
        transcript_path: Option<String>,
        agent_transcript_path: Option<String>,
        last_assistant_message: Option<String>,
    },
    // Shell execution hooks
    ShellExecutionStart {
        session_id: String,
        command: String,
        cwd: String,
    },
    ShellExecutionEnd {
        session_id: String,
        command: String,
        exit_code: Option<i32>,
        stdout: Option<String>,
        stderr: Option<String>,
        duration_ms: u64,
    },
    // MCP execution hooks
    MCPExecutionStart {
        session_id: String,
        server_name: String,
        tool_name: String,
        arguments: String,
    },
    MCPExecutionEnd {
        session_id: String,
        server_name: String,
        tool_name: String,
        result: Option<String>,
        error: Option<String>,
        duration_ms: u64,
    },
    // Agent response hooks
    AgentResponse {
        session_id: String,
        content: String,
        content_type: String,
    },
    AgentThought {
        session_id: String,
        thought: String,
    },
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct QuestionItem {
    pub question: String,
    pub header: Option<String>,
    pub options: Vec<QuestionOption>,
    pub multi_select: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct QuestionOption {
    pub label: String,
    pub description: Option<String>,
}

/// Adapter info returned to the frontend
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AdapterInfo {
    pub name: String,
    pub display_name: String,
    pub icon: String,
    pub status: AdapterStatus,
}

/// Build the default list of all supported adapters
pub fn all_adapters() -> Vec<Box<dyn AgentAdapter>> {
    vec![
        Box::new(claude_code::ClaudeCodeAdapter::new()),
        Box::new(cline::ClineAdapter::new()),
        Box::new(codex::CodexAdapter::new()),
        Box::new(gemini::GeminiAdapter::new()),
        Box::new(cursor::CursorAdapter::new()),
        Box::new(cursor_cli::CursorCliAdapter::new()),
        Box::new(copilot::CopilotAdapter::new()),
        Box::new(qoder::QoderAdapter::new()),
        Box::new(qoder::QoderAdapter::desktop()),
        Box::new(qoder_cli::QoderCliAdapter::new()),
        Box::new(codebuddy::CodeBuddyAdapter::new()),
        Box::new(codebuddycn::CodeBuddyCNAdapter::new()),
        Box::new(qwen::QwenAdapter::new()),
        Box::new(kimi::KimiAdapter::new()),
        Box::new(deepseek::DeepSeekAdapter::new()),
        Box::new(deepseek_harness::DeepSeekHarnessAdapter::new()),
        Box::new(opencode::OpenCodeAdapter::new()),
        Box::new(droid::DroidAdapter::new()),
        Box::new(stepfun::StepFunAdapter::new()),
        Box::new(antigravity::AntiGravityAdapter::new()),
        #[cfg(target_os = "macos")]
        Box::new(antigravity::AntiGravityAdapter::gemini_desktop()),
        Box::new(workbuddy::WorkBuddyAdapter::new()),
        Box::new(workbuddy::WorkBuddyAdapter::for_edition(
            workbuddy::WorkBuddyEdition::Global,
        )),
        Box::new(hermes::HermesAdapter::new()),
        Box::new(pi::PiAdapter::new()),
        Box::new(kiro::KiroAdapter::new()),
        Box::new(zcode::ZcodeAdapter::new()),
    ]
}

macro_rules! impl_default_adapter {
    ($($adapter:path),+ $(,)?) => {
        $(
            impl Default for $adapter {
                fn default() -> Self {
                    Self::new()
                }
            }
        )+
    };
}

impl_default_adapter!(
    antigravity::AntiGravityAdapter,
    claude_code::ClaudeCodeAdapter,
    cline::ClineAdapter,
    codebuddy::CodeBuddyAdapter,
    codebuddycn::CodeBuddyCNAdapter,
    codex::CodexAdapter,
    copilot::CopilotAdapter,
    cursor::CursorAdapter,
    cursor_cli::CursorCliAdapter,
    deepseek::DeepSeekAdapter,
    deepseek_harness::DeepSeekHarnessAdapter,
    droid::DroidAdapter,
    gemini::GeminiAdapter,
    hermes::HermesAdapter,
    kimi::KimiAdapter,
    kiro::KiroAdapter,
    opencode::OpenCodeAdapter,
    pi::PiAdapter,
    qoder::QoderAdapter,
    qoder_cli::QoderCliAdapter,
    qwen::QwenAdapter,
    stepfun::StepFunAdapter,
    workbuddy::WorkBuddyAdapter,
    zcode::ZcodeAdapter,
);

#[cfg(test)]
mod tests {
    use super::post_tool_status;
    use super::project_name_from_path;

    #[test]
    fn project_name_from_path_handles_unix_and_windows_separators() {
        assert_eq!(
            project_name_from_path("/Users/me/code/agentbro"),
            "agentbro"
        );
        assert_eq!(
            project_name_from_path(r"C:\Users\me\code\agentbro"),
            "agentbro"
        );
        assert_eq!(
            project_name_from_path("/Users/me/code/agentbro/"),
            "agentbro"
        );
        assert_eq!(
            project_name_from_path(r"C:\Users\me\code\agentbro\"),
            "agentbro"
        );
        assert_eq!(project_name_from_path("agentbro"), "agentbro");
        assert_eq!(project_name_from_path(""), "");
    }

    #[test]
    fn post_tool_status_reports_error_when_tool_error_is_present() {
        assert_eq!(
            post_tool_status(&serde_json::json!({ "tool_error": "exit status 1" })),
            "error"
        );
        assert_eq!(
            post_tool_status(&serde_json::json!({ "tool_error": { "message": "boom" } })),
            "error"
        );
        assert_eq!(
            post_tool_status(&serde_json::json!({ "tool_error": true })),
            "error"
        );
    }

    #[test]
    fn post_tool_status_reports_success_without_a_usable_tool_error() {
        assert_eq!(post_tool_status(&serde_json::json!({})), "success");
        assert_eq!(
            post_tool_status(&serde_json::json!({ "tool_error": null })),
            "success"
        );
        assert_eq!(
            post_tool_status(&serde_json::json!({ "tool_error": "" })),
            "success"
        );
        assert_eq!(
            post_tool_status(&serde_json::json!({ "tool_error": "   " })),
            "success"
        );
        assert_eq!(
            post_tool_status(&serde_json::json!({ "tool_response": { "exit_code": 0 } })),
            "success"
        );
    }
}
