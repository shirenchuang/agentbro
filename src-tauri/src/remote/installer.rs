// Remote hook installer — uploads and configures agent hooks on a remote host

use super::manager::RemoteHost;
use crate::agents::profiles::{self, HookEntryTemplate};
use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;

pub(super) const REMOTE_RUNNER_COMMAND: &str = "\"${SHELL:-/bin/bash}\" -lc 'python3 -'";
pub(super) const REMOTE_HOOK_SETTINGS: &str = include_str!("hook_settings.py");

pub struct InstallResult {
    pub ok: bool,
    pub message: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RemoteProbeReport {
    pub ok: bool,
    pub summary: String,
    pub checks: Vec<RemoteProbeCheck>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RemoteProbeCheck {
    pub id: String,
    pub label: String,
    pub status: String,
    pub detail: String,
}

#[derive(Debug, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub enum RemoteAgentHookStatus {
    Unsupported,
    NotInstalled,
    Installed,
    NeedsReinstall,
    SettingsCorrupted,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct RemoteCodexThreadSnapshot {
    pub id: String,
    pub cwd: String,
    pub title: Option<String>,
    pub preview: Option<String>,
    pub rollout_path: Option<String>,
    pub source: Option<String>,
    pub thread_source: Option<String>,
    pub updated_at_ms: i64,
}

pub struct RemoteInstaller;

/// IDs of agents that can be installed remotely via SSH
pub const REMOTE_INSTALLABLE_AGENTS: &[&str] = &[
    "claude-code",
    "codex",
    "gemini",
    "copilot",
    "cursor-cli",
    "kiro",
];

impl RemoteInstaller {
    /// Probe a remote host for platform, tool, and AgentBro hook readiness.
    pub async fn probe_host(host: &RemoteHost) -> RemoteProbeReport {
        let command = remote_probe_command(&host.remote_socket_path);
        let result = run_ssh(host, &command, 20).await;
        if result.exit_code != 0 {
            let detail = if result.stderr.trim().is_empty() {
                "SSH probe failed".to_string()
            } else {
                result.stderr.trim().chars().take(500).collect()
            };
            return RemoteProbeReport {
                ok: false,
                summary: detail.clone(),
                checks: vec![RemoteProbeCheck {
                    id: "ssh".to_string(),
                    label: "SSH".to_string(),
                    status: "error".to_string(),
                    detail,
                }],
            };
        }

        let values = parse_probe_key_values(&result.stdout);
        let can_check_installed_hooks = values
            .get("cmd_python3")
            .is_some_and(|value| !value.is_empty())
            && values
                .get("hook_script")
                .is_some_and(|value| value != "missing");
        let installed_agents = if can_check_installed_hooks {
            Self::check_installed_agents(host).await
        } else {
            Vec::new()
        };
        let checks = build_probe_checks(&values, &installed_agents);
        let errors = checks
            .iter()
            .filter(|check| check.status == "error")
            .count();
        let warnings = checks.iter().filter(|check| check.status == "warn").count();
        let summary = if errors > 0 {
            format!("{errors} blocking issue(s), {warnings} warning(s)")
        } else if warnings > 0 {
            format!("{warnings} warning(s)")
        } else {
            "Remote host is ready".to_string()
        };

        RemoteProbeReport {
            ok: errors == 0,
            summary,
            checks,
        }
    }

    /// Install hooks for a specific agent on the remote host via SSH
    pub async fn install_hooks_for_agent(host: &RemoteHost, agent_id: &str) -> InstallResult {
        let profile = match profiles::profile_for_agent(agent_id) {
            Some(p) if !profiles::uses_desktop_plugin(&p) => p,
            _ => {
                return InstallResult {
                    ok: false,
                    message: format!("Unknown agent: {}", agent_id),
                }
            }
        };

        let upload = Self::upload_hook_script(host).await;
        if !upload.ok {
            return upload;
        }

        let configure = Self::configure_hooks(host, &profile).await;
        if !configure.ok {
            return configure;
        }

        InstallResult {
            ok: true,
            message: format!("{} hooks installed", profile.source),
        }
    }

    /// Install agent hooks on the remote host via SSH (legacy, defaults to claude-code)
    pub async fn install_hooks(host: &RemoteHost) -> InstallResult {
        Self::install_hooks_for_agent(host, "claude-code").await
    }

    /// Remove hooks for a specific agent from the remote host via SSH
    pub async fn uninstall_hooks_for_agent(host: &RemoteHost, agent_id: &str) -> InstallResult {
        let profile = match profiles::profile_for_agent(agent_id) {
            Some(p) if !profiles::uses_desktop_plugin(&p) => p,
            _ => {
                return InstallResult {
                    ok: false,
                    message: format!("Unknown agent: {}", agent_id),
                }
            }
        };

        let remove = Self::remove_configured_hooks(host, &profile).await;
        if !remove.ok {
            return remove;
        }

        InstallResult {
            ok: true,
            message: format!("{} hooks removed", profile.source),
        }
    }

    /// Remove AgentBro-managed agent hooks from the remote host via SSH (legacy)
    pub async fn uninstall_hooks(host: &RemoteHost) -> InstallResult {
        Self::uninstall_hooks_for_agent(host, "claude-code").await
    }

    /// Check which agents have hooks installed on the remote host.
    /// Returns a list of agent source names that are detected.
    pub async fn check_installed_agents(host: &RemoteHost) -> Vec<String> {
        let mut installed = Vec::new();
        for agent_id in REMOTE_INSTALLABLE_AGENTS {
            let profile = match profiles::profile_for_agent(agent_id) {
                Some(p) => p,
                None => continue,
            };
            if matches!(
                Self::check_hooks_for_profile(host, &profile).await,
                Ok(RemoteAgentHookStatus::Installed)
            ) {
                installed.push(agent_id.to_string());
            }
        }
        installed
    }

    pub async fn check_agent_hook(
        host: &RemoteHost,
        agent_id: &str,
    ) -> Result<RemoteAgentHookStatus, String> {
        if !REMOTE_INSTALLABLE_AGENTS.contains(&agent_id) {
            return Ok(RemoteAgentHookStatus::Unsupported);
        }
        let profile = profiles::profile_for_agent(agent_id)
            .ok_or_else(|| format!("Missing remote Hook profile for {agent_id}"))?;
        Self::check_hooks_for_profile(host, &profile).await
    }

    /// Read recent Codex app-server thread activity from the remote
    /// `~/.codex/state_*.sqlite` database through the existing SSH management
    /// path.
    pub async fn read_recent_codex_threads(
        host: &RemoteHost,
        updated_since_ms: i64,
        limit: usize,
    ) -> Result<Vec<RemoteCodexThreadSnapshot>, String> {
        let script = remote_codex_state_script(updated_since_ms, limit.clamp(1, 50));
        let encoded = base64_encode(script.as_bytes());
        let cmd = format!(
            "\"${{SHELL:-/bin/bash}}\" -lc \"echo '{}' | base64 -d | python3\"",
            encoded
        );
        let result = run_ssh(host, &cmd, 25).await;
        if result.exit_code != 0 {
            let detail = if result.stderr.trim().is_empty() {
                result.stdout.trim()
            } else {
                result.stderr.trim()
            };
            return Err(detail.chars().take(500).collect());
        }
        parse_remote_codex_threads_stdout(&result.stdout)
    }

    /// Ensure the lightweight remote daemon is installed and listening without
    /// requiring a platform-specific remote sidecar binary.
    pub async fn ensure_remote_agent_running(host: &RemoteHost) -> Result<(), String> {
        let upload = Self::upload_remote_agent_script(host).await;
        if !upload.ok {
            return Err(upload.message);
        }

        let command = remote_agent_service_command(host);
        let result = run_ssh(host, &command, 20).await;
        if result.exit_code == 0 {
            Ok(())
        } else {
            let detail = if result.stderr.trim().is_empty() {
                result.stdout.trim()
            } else {
                result.stderr.trim()
            };
            Err(detail.chars().take(500).collect())
        }
    }

    /// Stop the remote daemon/attach processes and remove daemon sockets.
    pub async fn stop_remote_agent(host: &RemoteHost) {
        let command = remote_agent_stop_command(host);
        let _ = run_ssh(host, &command, 8).await;
    }

    pub fn remote_agent_attach_command(host: &RemoteHost) -> String {
        format!(
            "python3 \"$HOME/.agentbro/remote/agent.py\" --mode attach --control-socket {}",
            crate::agents::hook_manager::shell_quote(&remote_agent_control_socket_path(host))
        )
    }

    async fn check_hooks_for_profile(
        host: &RemoteHost,
        profile: &profiles::AgentIntegrationProfile,
    ) -> Result<RemoteAgentHookStatus, String> {
        let script = hook_status_script(profile);
        let result = run_ssh_with_input(host, REMOTE_RUNNER_COMMAND, script.into_bytes(), 15).await;
        parse_hook_status(result)
    }

    async fn upload_remote_agent_script(host: &RemoteHost) -> InstallResult {
        let script = remote_agent_script_content();
        let encoded = base64_encode(script.as_bytes());

        let python = format!(
            r#"import base64, os, pathlib
target = pathlib.Path.home() / ".agentbro" / "remote" / "agent.py"
target.parent.mkdir(parents=True, exist_ok=True)
target.write_bytes(base64.b64decode('{}'))
os.chmod(target, 0o755)
print(target)
"#,
            encoded
        );

        let cmd = format!("python3 - <<'PYEOF'\n{}\nPYEOF", python);
        let result = run_ssh(host, &cmd, 25).await;

        if result.exit_code == 0 {
            InstallResult {
                ok: true,
                message: result.stdout.trim().to_string(),
            }
        } else {
            InstallResult {
                ok: false,
                message: format!(
                    "Remote agent upload failed: {}",
                    result.stderr.chars().take(200).collect::<String>()
                ),
            }
        }
    }

    /// Remove the reverse-forwarded Unix socket on the remote side (cleanup before reconnect)
    pub async fn cleanup_remote_socket(host: &RemoteHost) {
        let cmd = format!("rm -f '{}'", host.remote_socket_path.replace('\'', "\\'"));
        let _ = run_ssh(host, &cmd, 8).await;
    }

    async fn upload_hook_script(host: &RemoteHost) -> InstallResult {
        // Inline a minimal Python hook that forwards events to the remote socket
        let hook_script = Self::hook_script_content(host);
        let encoded = base64_encode(hook_script.as_bytes());

        let python = format!(
            r#"import base64, os, pathlib
target = pathlib.Path.home() / ".agentbro" / "remote" / "hook.py"
target.parent.mkdir(parents=True, exist_ok=True)
target.write_bytes(base64.b64decode('{}'))
os.chmod(target, 0o755)
print(target)
"#,
            encoded
        );

        let cmd = format!("python3 - <<'PYEOF'\n{}\nPYEOF", python);
        let result = run_ssh(host, &cmd, 25).await;

        if result.exit_code == 0 {
            InstallResult {
                ok: true,
                message: result.stdout.trim().to_string(),
            }
        } else {
            InstallResult {
                ok: false,
                message: format!(
                    "Upload failed: {}",
                    result.stderr.chars().take(200).collect::<String>()
                ),
            }
        }
    }

    async fn configure_hooks(
        host: &RemoteHost,
        profile: &profiles::AgentIntegrationProfile,
    ) -> InstallResult {
        let script = hook_install_script(host, profile);
        let result = run_ssh_with_input(host, REMOTE_RUNNER_COMMAND, script.into_bytes(), 30).await;

        if result.exit_code == 0 {
            InstallResult {
                ok: true,
                message: result.stdout.trim().to_string(),
            }
        } else {
            InstallResult {
                ok: false,
                message: format!(
                    "Configure failed: {}",
                    result.stderr.chars().take(200).collect::<String>()
                ),
            }
        }
    }

    async fn remove_configured_hooks(
        host: &RemoteHost,
        profile: &profiles::AgentIntegrationProfile,
    ) -> InstallResult {
        let script = hook_remove_script(profile);
        let result = run_ssh_with_input(host, REMOTE_RUNNER_COMMAND, script.into_bytes(), 30).await;

        if result.exit_code == 0 {
            InstallResult {
                ok: true,
                message: result.stdout.trim().to_string(),
            }
        } else {
            InstallResult {
                ok: false,
                message: format!(
                    "Uninstall failed: {}",
                    result.stderr.chars().take(200).collect::<String>()
                ),
            }
        }
    }

    fn hook_script_content(host: &RemoteHost) -> String {
        let socket = &host.remote_socket_path;
        format!(
            r#"#!/usr/bin/env python3
import json, os, socket, sys, time

TIMEOUT_SECONDS = 300

def _first(data, *keys):
    for key in keys:
        if isinstance(data, dict) and key in data:
            return data[key]
    return None

def _stable_text(value):
    if value is None:
        return None
    if isinstance(value, str):
        value = value.strip()
        return value or None
    try:
        return json.dumps(value, ensure_ascii=False)
    except Exception:
        return None

def _tool_response_error(response):
    if not isinstance(response, dict):
        return None
    code = response["exit_code"] if "exit_code" in response else response.get("exitCode")
    failed = isinstance(code, int) and not isinstance(code, bool) and code != 0
    if response.get("isError") is True:
        failed = True
    status = response.get("status")
    if isinstance(status, str) and status in ("error", "failed", "failure"):
        failed = True
    if "error" in response:
        failed = True
    if not failed:
        return None
    for key in ("stderr", "error", "message", "stdout"):
        if key in response:
            value = response[key]
            if isinstance(value, str):
                text = value.strip()
                if text:
                    return text[:500]
            break
    if isinstance(code, int) and not isinstance(code, bool):
        return "Tool exited with status " + str(code)
    return "Tool result reported an error"

def _forced_event():
    argv = sys.argv[1:]
    for index, token in enumerate(argv):
        if token == "--event" and index + 1 < len(argv):
            return argv[index + 1]
        if token.startswith("--event="):
            return token.split("=", 1)[1]
    return None

def _normalize_hook_event(event):
    return {{
        "session_start": "SessionStart",
        "sessionStart": "SessionStart",
        "session_end": "SessionEnd",
        "sessionEnd": "SessionEnd",
        "user_prompt_submit": "UserPromptSubmit",
        "userPromptSubmit": "UserPromptSubmit",
        "userPromptSubmitted": "UserPromptSubmit",
        "pre_tool_use": "PreToolUse",
        "preToolUse": "PreToolUse",
        "BeforeTool": "PreToolUse",
        "post_tool_use": "PostToolUse",
        "postToolUse": "PostToolUse",
        "AfterTool": "PostToolUse",
        "post_tool_use_failure": "PostToolUseFailure",
        "postToolUseFailure": "PostToolUseFailure",
        "errorOccurred": "PostToolUseFailure",
        "ErrorOccurred": "PostToolUseFailure",
        "permission_request": "PermissionRequest",
        "permissionRequest": "PermissionRequest",
        "permission_result": "PermissionResult",
        "permissionResult": "PermissionResult",
        "permission_denied": "PermissionDenied",
        "permissionDenied": "PermissionDenied",
        "notification": "Notification",
        "stop": "Stop",
        "agentStop": "Stop",
        "stop_failure": "StopFailure",
        "pre_compact": "PreCompact",
        "preCompact": "PreCompact",
        "post_compact": "PostCompact",
        "postCompact": "PostCompact",
        "subagent_start": "SubagentStart",
        "subagentStart": "SubagentStart",
        "subagent_stop": "SubagentStop",
        "subagentStop": "SubagentStop",
        "agentSpawn": "SessionStart",
        "interrupt": "Interrupt",
    }}.get(event, event or "")

def _detect_tty():
    for fd in (0, 1, 2):
        try:
            value = os.ttyname(fd)
        except OSError:
            continue
        if value:
            return value
    return os.environ.get("TTY")

def _read_response(sock):
    chunks = []
    while True:
        chunk = sock.recv(4096)
        if not chunk:
            break
        chunks.append(chunk)
        if b"\n" in chunk:
            break
    text = b"".join(chunks).decode(errors="replace").strip()
    if not text:
        return None
    try:
        return json.loads(text)
    except Exception:
        return None

def _send_and_maybe_receive(state, wait_response=False):
    sock_path = os.environ.get("AGENTBRO_SOCKET", "{socket}")
    state["_remote_host_id"] = os.environ.get("AGENTBRO_HOST_ID", "")
    state["_remote_host_name"] = os.environ.get("AGENTBRO_HOST_NAME", "")
    try:
        with socket.socket(socket.AF_UNIX, socket.SOCK_STREAM) as s:
            s.settimeout(TIMEOUT_SECONDS + 5 if wait_response else 5)
            s.connect(sock_path)
            s.sendall(json.dumps(state, ensure_ascii=False).encode() + b"\n")
            if wait_response:
                return _read_response(s)
            time.sleep(0.1)
    except Exception as e:
        print(f"Remote hook error: {{e}}", file=sys.stderr)
        sys.exit(1)
    return None

def _text_from_transcript_value(value):
    if value is None:
        return None
    if isinstance(value, str):
        text = value.strip()
        return text or None
    if isinstance(value, list):
        parts = []
        for item in value:
            text = _text_from_transcript_value(item)
            if text:
                parts.append(text)
        return "\n".join(parts).strip() or None
    if isinstance(value, dict):
        if value.get("type") == "text":
            text = _stable_text(value.get("text"))
            if text:
                return text
        for key in ("text", "content", "message", "summary"):
            text = _text_from_transcript_value(value.get(key))
            if text:
                return text
    return None

def _safe_state_name(session_id):
    text = _stable_text(session_id) or "unknown"
    return "".join(ch if ch.isalnum() or ch in ("-", "_", ".") else "_" for ch in text)[:160]

def _session_state_path(session_id):
    root = os.path.expanduser("~/.agentbro/remote/state")
    try:
        os.makedirs(root, exist_ok=True)
    except Exception:
        return None
    return os.path.join(root, _safe_state_name(session_id) + ".json")

def _transcript_line_count(path):
    path = _stable_text(path)
    if not path:
        return 0
    try:
        with open(path, "r", encoding="utf-8") as handle:
            return sum(1 for _ in handle)
    except Exception:
        return 0

def _remember_prompt_boundary(session_id, transcript_path):
    state_path = _session_state_path(session_id)
    if not state_path:
        return
    try:
        with open(state_path, "w", encoding="utf-8") as handle:
            json.dump({{"line_count": _transcript_line_count(transcript_path)}}, handle)
    except Exception:
        pass

def _prompt_boundary_line(session_id):
    state_path = _session_state_path(session_id)
    if not state_path:
        return 0
    try:
        with open(state_path, "r", encoding="utf-8") as handle:
            data = json.load(handle)
        return int(data.get("line_count") or 0)
    except Exception:
        return 0

def _latest_assistant_from_transcript(path, after_line=0):
    path = _stable_text(path)
    if not path:
        return None
    try:
        with open(path, "r", encoding="utf-8") as handle:
            lines = list(enumerate(handle.readlines(), start=1))[-240:]
    except Exception:
        return None
    for line_no, line in reversed(lines):
        if line_no <= after_line:
            continue
        try:
            item = json.loads(line)
        except Exception:
            continue
        if not isinstance(item, dict):
            continue
        message = item.get("message") if isinstance(item.get("message"), dict) else item
        item_type = _stable_text(item.get("type"))
        role = _stable_text(message.get("role") if isinstance(message, dict) else None)
        if item_type != "assistant" and role != "assistant":
            continue
        text = _text_from_transcript_value(message.get("content") if isinstance(message, dict) else None)
        if text:
            return text
    return None

def _latest_assistant_after_prompt(session_id, transcript_path):
    after_line = _prompt_boundary_line(session_id)
    if not after_line:
        return None
    for _ in range(8):
        text = _latest_assistant_from_transcript(transcript_path, after_line)
        if text:
            return text
        time.sleep(0.25)
    return None

def _normalized_question_payload(tool_input):
    questions = tool_input.get("questions") if isinstance(tool_input, dict) else None
    if not isinstance(questions, list):
        questions = []
    first = questions[0] if questions and isinstance(questions[0], dict) else {{}}
    header = _stable_text(first.get("header"))
    text = _stable_text(first.get("question")) or ""
    question_text = f"[{{header}}] {{text}}" if header else text
    options = first.get("options") if isinstance(first.get("options"), list) else []
    def _question_multi_select(item):
        return bool(item.get("multiSelect") or item.get("multi_select") or item.get("multiple"))
    def _option_label(opt):
        if isinstance(opt, str):
            return opt
        if isinstance(opt, dict):
            return _stable_text(opt.get("label"))
        return None
    def _option_description(opt):
        if isinstance(opt, dict) and isinstance(opt.get("description"), str):
            return opt.get("description")
        return ""
    return {{
        "question": question_text,
        "options": [_option_label(opt) for opt in options if _option_label(opt)],
        "descriptions": [_option_description(opt) for opt in options],
        "header": header,
        "multi_select": _question_multi_select(first),
        "questions": [
            {{
                "question": _stable_text(item.get("question")) or "",
                "header": _stable_text(item.get("header")),
                "options": item.get("options") if isinstance(item.get("options"), list) else [],
                "multiSelect": _question_multi_select(item),
            }}
            for item in questions
            if isinstance(item, dict)
        ],
    }}

def _print_json(value):
    print(json.dumps(value, ensure_ascii=False))

def _permission_output_from_response(response, data, tool_input):
    if not response:
        return
    decision = response.get("decision", "ask")
    reason = response.get("reason") or ""
    always = bool(response.get("always"))
    if decision == "allow":
        permission_suggestions = data.get("permission_suggestions") or []
        body = {{"behavior": "allow"}}
        if always and permission_suggestions:
            body["updatedPermissions"] = permission_suggestions
        _print_json({{"hookSpecificOutput": {{"hookEventName": "PermissionRequest", "decision": body}}}})
    elif decision == "auto":
        _print_json({{"hookSpecificOutput": {{"hookEventName": "PermissionRequest", "decision": {{"behavior": "allow", "updatedPermissions": [{{"type": "setMode", "mode": "bypassPermissions", "destination": "session"}}]}}}}}})
    elif decision == "deny":
        _print_json({{"hookSpecificOutput": {{"hookEventName": "PermissionRequest", "decision": {{"behavior": "deny", "message": reason or "Denied by user via AgentBro"}}}}}})

def main():
    payload = sys.stdin.read()

    try:
        data = json.loads(payload)
    except Exception:
        data = {{"raw": payload}}

    if not isinstance(data, dict):
        return

    source = os.environ.get("AGENTBRO_AGENT", "claude-code")
    hook_event = _normalize_hook_event(_stable_text(_forced_event()) or _stable_text(_first(data, "hook_event_name", "event", "hookType")))
    session_id = _stable_text(_first(data, "session_id", "sessionId")) or "unknown"
    cwd = _stable_text(data.get("cwd")) or ""
    tool_input = _first(data, "tool_input", "toolInput")
    if not isinstance(tool_input, (dict, list)):
        tool_input = {{}}

    state = {{
        "agent": source,
        "session_id": session_id,
        "cwd": cwd,
        "event": hook_event,
        "pid": os.getppid(),
        "tty": _detect_tty(),
    }}

    transcript_path = _first(data, "transcript_path", "transcriptPath")
    if transcript_path is not None:
        state["transcript_path"] = transcript_path

    if data.get("rate_limits") is not None or data.get("context_window") is not None:
        state["event"] = "StatusLineUpdate"
        state["status"] = "processing"
        if data.get("rate_limits") is not None:
            state["rateLimits"] = data["rate_limits"]
        if data.get("context_window") is not None:
            state["contextWindow"] = data["context_window"]
        if _first(data, "status_line_text", "statusLineText") is not None:
            state["statusLineText"] = _first(data, "status_line_text", "statusLineText")
        _send_and_maybe_receive(state)
        return

    if hook_event == "UserPromptSubmit":
        state["status"] = "processing"
        prompt = _first(data, "user_prompt", "prompt")
        if prompt is not None:
            state["prompt"] = prompt
        _remember_prompt_boundary(session_id, transcript_path)
    elif hook_event == "PreToolUse":
        if source == "gemini":
            # Gemini's BeforeTool is the permission gate (it registers no PermissionRequest
            # event), so block until the island answers and print Gemini's decision shape.
            tool_name = _stable_text(_first(data, "tool_name", "tool")) or ""
            state["status"] = "waiting_for_approval"
            if tool_name:
                state["tool"] = tool_name
            elif _first(data, "tool_name", "tool") is not None:
                state["tool"] = _first(data, "tool_name", "tool")
            state["tool_input"] = tool_input
            if _first(data, "tool_use_id", "toolUseId", "tool_call_id") is not None:
                state["tool_use_id"] = _first(data, "tool_use_id", "toolUseId", "tool_call_id")
            response = _send_and_maybe_receive(state, True)
            if response:
                decision = response.get("decision")
                decision = decision if isinstance(decision, str) else "allow"
                reason = response.get("reason")
                reason = reason if isinstance(reason, str) else ""
                if decision == "deny":
                    _print_json({{"decision": {{"behavior": "deny", "message": reason or "Denied by user via AgentBro"}}}})
                else:
                    _print_json({{"decision": {{"behavior": "allow"}}}})
            return
        state["status"] = "running_tool"
        if _first(data, "tool_name", "tool") is not None:
            state["tool"] = _first(data, "tool_name", "tool")
        state["tool_input"] = tool_input
        if _first(data, "tool_use_id", "toolUseId") is not None:
            state["tool_use_id"] = _first(data, "tool_use_id", "toolUseId")
    elif hook_event in ("PostToolUse", "PostToolUseFailure", "PermissionDenied"):
        state["status"] = "processing"
        if _first(data, "tool_name", "tool") is not None:
            state["tool"] = _first(data, "tool_name", "tool")
        state["tool_input"] = tool_input
        if hook_event == "PostToolUse":
            response = _first(data, "tool_response", "toolResponse", "tool_result", "toolResult", "toolResultPreview", "result")
            if response is not None:
                state["tool_response"] = response
                tool_error = _tool_response_error(response)
                if tool_error is not None:
                    state["tool_error"] = tool_error
        if hook_event == "PostToolUseFailure" and _first(data, "error", "message") is not None:
            state["tool_error"] = _first(data, "error", "message")
        if hook_event == "PermissionDenied":
            denial_reason = _first(data, "reason", "message")
            if denial_reason is not None:
                state["denial_reason"] = denial_reason
        if _first(data, "tool_use_id", "toolUseId", "tool_call_id") is not None:
            state["tool_use_id"] = _first(data, "tool_use_id", "toolUseId", "tool_call_id")
    elif hook_event == "PermissionRequest":
        tool_name = _stable_text(_first(data, "tool_name", "tool")) or ""
        if tool_name == "AskUserQuestion":
            state["event"] = "AskQuestion"
            state["status"] = "waiting_for_input"
            state["tool_input"] = tool_input
            state.update(_normalized_question_payload(tool_input if isinstance(tool_input, dict) else {{}}))
            response = _send_and_maybe_receive(state, True)
            if response:
                updated_input = dict(tool_input) if isinstance(tool_input, dict) else {{}}
                answer = response.get("answer") or ""
                try:
                    answers = json.loads(answer)
                    if not isinstance(answers, dict):
                        raise ValueError()
                except Exception:
                    questions = updated_input.get("questions") if isinstance(updated_input.get("questions"), list) else []
                    first = questions[0] if questions and isinstance(questions[0], dict) else {{}}
                    answers = {{_stable_text(first.get("question")) or "": answer}}
                questions = updated_input.get("questions") if isinstance(updated_input.get("questions"), list) else []
                for question in questions:
                    if not isinstance(question, dict):
                        continue
                    header = _stable_text(question.get("header"))
                    text = _stable_text(question.get("question"))
                    if not header or not text:
                        continue
                    if text in answers and header not in answers:
                        answers[header] = answers[text]
                    elif header in answers and text not in answers:
                        answers[text] = answers[header]
                updated_input["answers"] = answers
                _print_json({{"hookSpecificOutput": {{"hookEventName": "PermissionRequest", "permissionDecision": "allow", "decision": {{"behavior": "allow", "updatedInput": updated_input}}, "updatedInput": updated_input}}}})
            return

        if tool_name == "ExitPlanMode":
            plan_content = _stable_text(tool_input.get("plan") if isinstance(tool_input, dict) else None) or _stable_text(tool_input.get("planContent") if isinstance(tool_input, dict) else None) or ""
            plan_title = _stable_text(tool_input.get("planTitle") if isinstance(tool_input, dict) else None) or next((line.strip().lstrip(chr(35)).strip() for line in plan_content.splitlines() if line.strip()), "Plan")
            state.update({{
                "event": "PlanApproval",
                "status": "waiting_for_approval",
                "tool": tool_name,
                "tool_input": tool_input,
                "plan_title": plan_title,
                "plan_content": plan_content,
                "requested_permissions": tool_input.get("allowedPrompts", []) if isinstance(tool_input, dict) else [],
            }})
            response = _send_and_maybe_receive(state, True)
            if response:
                mode = response.get("mode") or "manual"
                if mode == "feedback":
                    _print_json({{"hookSpecificOutput": {{"hookEventName": "PermissionRequest", "decision": {{"behavior": "deny", "message": response.get("message") or "User requested changes"}}}}}})
                else:
                    decision = {{"behavior": "allow", "updatedInput": tool_input}}
                    if mode in ("acceptEdits", "bypassPermissions"):
                        decision["updatedPermissions"] = [{{"type": "setMode", "mode": mode, "destination": "session"}}]
                    _print_json({{"hookSpecificOutput": {{"hookEventName": "PermissionRequest", "decision": decision}}}})
            return

        state["status"] = "waiting_for_approval"
        if tool_name:
            state["tool"] = tool_name
        state["tool_input"] = tool_input
        if _first(data, "tool_use_id", "toolUseId", "tool_call_id", "toolCallId") is not None:
            state["tool_use_id"] = _first(data, "tool_use_id", "toolUseId", "tool_call_id", "toolCallId")
        _permission_output_from_response(_send_and_maybe_receive(state, True), data, tool_input)
        return
    elif hook_event == "Notification":
        notification_type = _stable_text(_first(data, "notification_type", "notificationType")) or ""
        if notification_type == "permission_prompt":
            return
        state["status"] = "waiting_for_input" if notification_type == "idle_prompt" else "notification"
        state["notification_type"] = notification_type
        if data.get("message") is not None:
            state["message"] = data["message"]
    elif hook_event == "Stop":
        state["status"] = "waiting_for_input"
        summary = _stable_text(_first(data, "summary", "message")) or _latest_assistant_after_prompt(session_id, transcript_path)
        if summary:
            state["summary"] = summary
    elif hook_event == "SubagentStart":
        state["status"] = "processing"
        agent_id = _first(data, "agent_id", "agentId", "agent_name", "tool_use_id", "toolUseId")
        state["agent_id"] = agent_id if agent_id is not None else "unknown"
        state["agent_name"] = state["agent_id"]
        description = _first(data, "description", "prompt", "message")
        state["description"] = description if description is not None else ""
        if data.get("prompt") is not None:
            state["prompt"] = data["prompt"]
        agent_type = _first(data, "agent_type", "agentType", "type")
        if agent_type is not None:
            state["agent_type"] = agent_type
    elif hook_event == "SubagentStop":
        state["status"] = "processing"
        agent_id = _first(data, "agent_id", "agentId", "agent_name", "tool_use_id", "toolUseId")
        state["agent_id"] = agent_id if agent_id is not None else "unknown"
        state["agent_name"] = state["agent_id"]
        agent_status = _first(data, "agent_status", "agentStatus")
        state["agent_status"] = agent_status if agent_status is not None else "completed"
        agent_type = _first(data, "agent_type", "agentType", "type")
        if agent_type is not None:
            state["agent_type"] = agent_type
        agent_transcript = _first(data, "agent_transcript_path", "agentTranscriptPath")
        if agent_transcript is not None:
            state["agent_transcript_path"] = agent_transcript
        last_message = _first(data, "response", "last_assistant_message", "lastAssistantMessage", "message")
        if last_message is not None:
            state["last_assistant_message"] = last_message
    elif hook_event == "BeforeAgent":
        state["status"] = "processing"
        prompt = _first(data, "prompt", "message", "description")
        if prompt is not None:
            state["prompt"] = prompt
    elif hook_event == "AfterAgent":
        state["status"] = "response_received"
        response = _first(data, "prompt_response", "summary", "last_assistant_message", "message")
        if response is not None:
            state["prompt_response"] = response
    elif hook_event == "SessionStart":
        state["status"] = "waiting_for_input"
    elif hook_event == "StopFailure":
        state["status"] = "waiting_for_input"
        if _first(data, "error", "message") is not None:
            state["stop_error"] = _first(data, "error", "message")
    elif hook_event == "SessionEnd":
        state["status"] = "ended"
    elif hook_event == "PreCompact":
        state["status"] = "compacting"
    elif hook_event == "PostCompact":
        state["status"] = "processing"
    else:
        state["status"] = "unknown"

    _send_and_maybe_receive(state)

if __name__ == "__main__":
    main()
"#,
            socket = socket
        )
    }
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct RemoteHookEventSpec {
    name: &'static str,
    matcher: Option<&'static str>,
    timeout: Option<u64>,
}

fn remote_event_specs(profile: &profiles::AgentIntegrationProfile) -> Vec<RemoteHookEventSpec> {
    profiles::effective_event_descriptors(profile)
        .iter()
        .map(|event| RemoteHookEventSpec {
            name: event.name,
            matcher: match event.template {
                HookEntryTemplate::Plain => None,
                HookEntryTemplate::Matcher(matcher) => Some(matcher),
            },
            timeout: event.timeout,
        })
        .collect()
}

fn render_hook_settings(
    profile: &profiles::AgentIntegrationProfile,
    mut request: serde_json::Value,
) -> String {
    request["profileId"] = profile.id.into();
    request["source"] = profile.source.into();
    request["configPath"] = profile.configuration_path.into();
    let payload = base64_encode(request.to_string().as_bytes());
    format!("{REMOTE_HOOK_SETTINGS}\nrun_hook_settings(\"{payload}\")\n")
}

fn hook_status_script(profile: &profiles::AgentIntegrationProfile) -> String {
    render_hook_settings(profile, serde_json::json!({"operation": "status"}))
}

fn parse_hook_status(result: SshResult) -> Result<RemoteAgentHookStatus, String> {
    if result.exit_code != 0 {
        let detail = result.stderr.trim();
        return if detail.is_empty() {
            Err(format!(
                "SSH Hook status check exited with code {}",
                result.exit_code
            ))
        } else {
            Err(detail.chars().take(300).collect())
        };
    }
    let response = result
        .stdout
        .lines()
        .rev()
        .find_map(|line| line.trim().strip_prefix("agentbro_hook_status="))
        .ok_or_else(|| "SSH Hook status check returned no status".to_string())?;
    serde_json::from_str(response).map_err(|error| format!("Invalid SSH Hook status: {error}"))
}

fn hook_install_script(host: &RemoteHost, profile: &profiles::AgentIntegrationProfile) -> String {
    render_hook_settings(
        profile,
        serde_json::json!({
            "operation": "install",
            "socketPath": host.remote_socket_path,
            "hostId": host.id,
            "hostName": host.name,
            "events": remote_event_specs(profile),
        }),
    )
}

fn hook_remove_script(profile: &profiles::AgentIntegrationProfile) -> String {
    render_hook_settings(profile, serde_json::json!({"operation": "remove"}))
}

fn remote_agent_control_socket_path(host: &RemoteHost) -> String {
    format!("{}.control", host.remote_socket_path)
}

fn remote_agent_service_pattern(host: &RemoteHost) -> String {
    format!(
        ".agentbro/remote/agent.py --mode service --hook-socket {}",
        host.remote_socket_path
    )
}

fn remote_agent_attach_pattern(host: &RemoteHost) -> String {
    format!(
        ".agentbro/remote/agent.py --mode attach --control-socket {}",
        remote_agent_control_socket_path(host)
    )
}

fn remote_agent_service_command(host: &RemoteHost) -> String {
    let quote = crate::agents::hook_manager::shell_quote;
    let hook_socket = quote(&host.remote_socket_path);
    let control_socket_path = remote_agent_control_socket_path(host);
    let control_socket = quote(&control_socket_path);
    let service_pattern = quote(&remote_agent_service_pattern(host));
    let host_id = quote(&host.id);
    let host_name = quote(&host.name);

    format!(
        r#"
hook_socket={hook_socket}
control_socket={control_socket}
install_root="${{HOME:-.}}/.agentbro/remote"
agent_script="$install_root/agent.py"
mkdir -p "$install_root" "$install_root/run" "$install_root/logs" "$(dirname "$hook_socket")" "$(dirname "$control_socket")"
if [ -S "$hook_socket" ] && [ -S "$control_socket" ]; then
  exit 0
fi
pkill -f {service_pattern} >/dev/null 2>&1 || true
rm -f "$hook_socket" "$control_socket"
nohup python3 "$agent_script" --mode service --hook-socket "$hook_socket" --control-socket "$control_socket" --host-id {host_id} --host-name {host_name} > "$install_root/logs/remote-agent.log" 2>&1 &
sleep 1
if [ -S "$hook_socket" ] && [ -S "$control_socket" ]; then
  exit 0
fi
echo "AgentBro remote agent failed to start" >&2
tail -n 40 "$install_root/logs/remote-agent.log" >&2 2>/dev/null || true
exit 1
"#
    )
}

fn remote_agent_stop_command(host: &RemoteHost) -> String {
    let quote = crate::agents::hook_manager::shell_quote;
    let hook_socket = quote(&host.remote_socket_path);
    let control_socket_path = remote_agent_control_socket_path(host);
    let control_socket = quote(&control_socket_path);
    let service_pattern = quote(&remote_agent_service_pattern(host));
    let attach_pattern = quote(&remote_agent_attach_pattern(host));

    format!(
        r#"
pkill -f {attach_pattern} >/dev/null 2>&1 || true
pkill -f {service_pattern} >/dev/null 2>&1 || true
sleep 1
rm -f {hook_socket} {control_socket}
"#
    )
}

fn remote_agent_script_content() -> String {
    r#"#!/usr/bin/env python3
import argparse
import json
import os
import socket
import sys
import threading
import time
import uuid

TIMEOUT_SECONDS = 21600


def read_line(sock):
    chunks = []
    while True:
        chunk = sock.recv(4096)
        if not chunk:
            break
        chunks.append(chunk)
        if b"\n" in chunk:
            break
    if not chunks:
        return ""
    return b"".join(chunks).split(b"\n", 1)[0].decode("utf-8", errors="replace")


def write_json_line(sock, value):
    data = json.dumps(value, ensure_ascii=False, separators=(",", ":")).encode("utf-8") + b"\n"
    sock.sendall(data)


def expects_response(payload):
    event = str(payload.get("event") or "")
    status = str(payload.get("status") or "")
    return event in ("PermissionRequest", "AskQuestion", "PlanApproval") or status in (
        "waiting_for_approval",
        "waiting_for_input",
        "waiting_for_plan",
    )


def make_server(path):
    try:
        os.unlink(path)
    except FileNotFoundError:
        pass
    parent = os.path.dirname(path)
    if parent:
        os.makedirs(parent, exist_ok=True)
    server = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
    server.bind(path)
    try:
        os.chmod(path, 0o700)
    except OSError:
        pass
    server.listen(32)
    return server


class RemoteAgentService:
    def __init__(self, hook_socket, control_socket, host_id="", host_name=""):
        self.hook_socket = hook_socket
        self.control_socket = control_socket
        self.host_id = host_id
        self.host_name = host_name
        self.lock = threading.RLock()
        self.control = None
        self.pending = {}
        self.queue = []

    def run(self):
        hook_server = make_server(self.hook_socket)
        control_server = make_server(self.control_socket)
        threading.Thread(target=self.accept_loop, args=(hook_server, self.handle_hook), daemon=True).start()
        threading.Thread(target=self.accept_loop, args=(control_server, self.handle_control), daemon=True).start()
        while True:
            time.sleep(3600)

    def accept_loop(self, server, handler):
        while True:
            try:
                conn, _ = server.accept()
            except OSError:
                continue
            threading.Thread(target=handler, args=(conn,), daemon=True).start()

    def handle_hook(self, conn):
        try:
            conn.settimeout(TIMEOUT_SECONDS)
            line = read_line(conn)
            if not line:
                conn.close()
                return
            try:
                payload = json.loads(line)
            except Exception:
                conn.close()
                return
            if not isinstance(payload, dict):
                conn.close()
                return
            if self.host_id and not payload.get("_remote_host_id"):
                payload["_remote_host_id"] = self.host_id
            if self.host_name and not payload.get("_remote_host_name"):
                payload["_remote_host_name"] = self.host_name

            request_id = str(uuid.uuid4())
            wants_response = expects_response(payload)
            if wants_response:
                with self.lock:
                    if self.control is None:
                        conn.close()
                        return
                    self.pending[request_id] = conn

            self.enqueue(
                {
                    "type": "hook_event",
                    "requestId": request_id,
                    "expectsResponse": wants_response,
                    "payload": payload,
                }
            )

            if not wants_response:
                conn.close()
        except Exception as exc:
            print(f"remote hook handling failed: {exc}", file=sys.stderr)
            try:
                conn.close()
            except Exception:
                pass

    def handle_control(self, conn):
        with self.lock:
            if self.control is not None:
                try:
                    self.control.close()
                except Exception:
                    pass
            self.control = conn
            self.fail_open_pending_locked()
            self.send_locked(
                {
                    "type": "hello",
                    "version": "agentbro-python-remote-agent",
                    "hostname": socket.gethostname(),
                }
            )
            self.flush_locked()

        buffer = b""
        try:
            while True:
                chunk = conn.recv(4096)
                if not chunk:
                    break
                buffer += chunk
                while b"\n" in buffer:
                    line, buffer = buffer.split(b"\n", 1)
                    if line.strip():
                        self.handle_control_line(line)
        finally:
            with self.lock:
                if self.control is conn:
                    self.control = None
                    self.fail_open_pending_locked()
            try:
                conn.close()
            except Exception:
                pass

    def handle_control_line(self, line):
        try:
            message = json.loads(line.decode("utf-8", errors="replace"))
        except Exception:
            return
        if not isinstance(message, dict) or message.get("type") != "hook_response":
            return
        request_id = message.get("requestId") or message.get("requestID")
        if not request_id:
            return
        with self.lock:
            conn = self.pending.pop(str(request_id), None)
        if conn is None:
            return
        try:
            payload = message.get("payload")
            if payload is not None:
                write_json_line(conn, payload)
        finally:
            try:
                conn.close()
            except Exception:
                pass

    def enqueue(self, message):
        data = json.dumps(message, ensure_ascii=False, separators=(",", ":")).encode("utf-8") + b"\n"
        with self.lock:
            if self.control is None:
                self.queue.append(data)
                if len(self.queue) > 128:
                    self.queue = self.queue[-128:]
                return
            try:
                self.control.sendall(data)
            except Exception:
                self.queue.append(data)
                self.control = None

    def send_locked(self, message):
        if self.control is None:
            return
        data = json.dumps(message, ensure_ascii=False, separators=(",", ":")).encode("utf-8") + b"\n"
        self.control.sendall(data)

    def flush_locked(self):
        if self.control is None:
            return
        while self.queue:
            data = self.queue.pop(0)
            self.control.sendall(data)

    def fail_open_pending_locked(self):
        pending = list(self.pending.values())
        self.pending.clear()
        for conn in pending:
            try:
                conn.close()
            except Exception:
                pass


def relay(src, dst, close_write=False):
    try:
        while True:
            data = src.recv(4096) if hasattr(src, "recv") else src.read(4096)
            if not data:
                break
            if hasattr(dst, "sendall"):
                dst.sendall(data)
            else:
                dst.write(data)
                dst.flush()
    finally:
        if close_write and hasattr(dst, "shutdown"):
            try:
                dst.shutdown(socket.SHUT_WR)
            except Exception:
                pass


def run_attach(control_socket):
    conn = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
    conn.connect(control_socket)
    stdin = sys.stdin.buffer
    stdout = sys.stdout.buffer
    writer = threading.Thread(target=relay, args=(stdin, conn, True), daemon=True)
    writer.start()
    relay(conn, stdout)
    writer.join(timeout=1)


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--mode", required=True, choices=["service", "attach"])
    parser.add_argument("--hook-socket")
    parser.add_argument("--control-socket", required=True)
    parser.add_argument("--host-id", default="")
    parser.add_argument("--host-name", default="")
    args = parser.parse_args()

    if args.mode == "service":
        if not args.hook_socket:
            parser.error("--hook-socket is required for service mode")
        RemoteAgentService(args.hook_socket, args.control_socket, args.host_id, args.host_name).run()
    else:
        run_attach(args.control_socket)


if __name__ == "__main__":
    main()
"#
    .to_string()
}

fn remote_probe_command(remote_socket_path: &str) -> String {
    let socket_path = crate::agents::hook_manager::shell_quote(remote_socket_path);
    let script = format!(
        r#"
socket_path={socket_path}
control_path="${{socket_path}}.control"
printf 'os=%s\n' "$(uname -s 2>/dev/null || true)"
printf 'arch=%s\n' "$(uname -m 2>/dev/null || true)"
printf 'home=%s\n' "${{HOME:-}}"
printf 'shell=%s\n' "${{SHELL:-}}"
for item in \
  python3:python3 \
  tmux:tmux \
  claude_code:claude \
  codex:codex \
  gemini:gemini \
  qwen:qwen \
  kimi:kimi \
  opencode:opencode \
  cursor_cli:cursor-agent \
  copilot:gh \
  qoder:qoder \
  codebuddy:codebuddy
do
  key="${{item%%:*}}"
  cmd="${{item#*:}}"
  path="$(command -v "$cmd" 2>/dev/null || true)"
  printf 'cmd_%s=%s\n' "$key" "$path"
done
if [ -S "$socket_path" ]; then
  printf 'remote_socket=socket\n'
elif [ -e "$socket_path" ]; then
  printf 'remote_socket=present\n'
else
  printf 'remote_socket=missing\n'
fi
if [ -S "$control_path" ]; then
  printf 'remote_agent_control=socket\n'
elif [ -e "$control_path" ]; then
  printf 'remote_agent_control=present\n'
else
  printf 'remote_agent_control=missing\n'
fi
agent_script="${{HOME:-}}/.agentbro/remote/agent.py"
if [ -x "$agent_script" ]; then
  printf 'remote_agent_script=executable\n'
elif [ -f "$agent_script" ]; then
  printf 'remote_agent_script=present\n'
else
  printf 'remote_agent_script=missing\n'
fi
if command -v pgrep >/dev/null 2>&1 && pgrep -f ".agentbro/remote/agent.py --mode service --hook-socket $socket_path" >/dev/null 2>&1; then
  printf 'remote_agent_service=running\n'
else
  printf 'remote_agent_service=stopped\n'
fi
hook_script="${{HOME:-}}/.agentbro/remote/hook.py"
if [ -x "$hook_script" ]; then
  printf 'hook_script=executable\n'
elif [ -f "$hook_script" ]; then
  printf 'hook_script=present\n'
else
  printf 'hook_script=missing\n'
fi
if command -v python3 >/dev/null 2>&1; then
  python3 - <<'PY' 2>/dev/null || printf 'codex_state=unreadable\n'
import glob, os, pathlib, re, sqlite3
paths = []
for path in glob.glob(str(pathlib.Path.home() / ".codex" / "state_*.sqlite")):
    name = os.path.basename(path)
    match = re.match(r"^state_(\d+)\.sqlite$", name)
    if match:
        paths.append((int(match.group(1)), path))
if not paths:
    print("codex_state=missing")
else:
    path = max(paths, key=lambda item: item[0])[1]
    conn = sqlite3.connect("file:" + path + "?mode=ro", uri=True)
    try:
        columns = {{row[1] for row in conn.execute("PRAGMA table_info(threads)")}}
        print("codex_state=present" if {{"id", "cwd"}}.issubset(columns) else "codex_state=unreadable")
    finally:
        conn.close()
PY
else
  printf 'codex_state=python_missing\n'
fi
"#
    );
    format!(
        "sh -lc {}",
        crate::agents::hook_manager::shell_quote(&script)
    )
}

fn remote_codex_state_script(updated_since_ms: i64, limit: usize) -> String {
    format!(
        r#"
import glob
import json
import os
import pathlib
import re
import sqlite3
import sys

UPDATED_SINCE_MS = {updated_since_ms}
LIMIT = {limit}

def newest_state_database(codex_home):
    candidates = []
    for path in glob.glob(str(codex_home / "state_*.sqlite")):
        name = os.path.basename(path)
        match = re.match(r"^state_(\d+)\.sqlite$", name)
        if match:
            candidates.append((int(match.group(1)), path))
    if not candidates:
        return None
    return max(candidates, key=lambda item: item[0])[1]

def nullable_text(name, columns):
    return "NULLIF({{0}}, '')".format(name) if name in columns else "NULL"

def coalesce_text(names, columns):
    return "COALESCE({{0}})".format(", ".join(nullable_text(name, columns) for name in names))

def updated_expression(columns):
    candidates = []
    if "updated_at_ms" in columns:
        candidates.append("updated_at_ms")
    if "updated_at" in columns:
        candidates.append("updated_at * 1000")
    if "created_at_ms" in columns:
        candidates.append("created_at_ms")
    if "created_at" in columns:
        candidates.append("created_at * 1000")
    if not candidates:
        return None
    return "COALESCE({{0}})".format(", ".join(candidates))

def main():
    codex_home = pathlib.Path.home() / ".codex"
    database_path = newest_state_database(codex_home)
    if not database_path:
        print("[]")
        return

    uri = "file:" + database_path + "?mode=ro"
    conn = sqlite3.connect(uri, uri=True)
    try:
        columns = {{row[1] for row in conn.execute("PRAGMA table_info(threads)")}}
        updated = updated_expression(columns)
        if "id" not in columns or "cwd" not in columns or not updated:
            print("[]")
            return

        title = coalesce_text(["title", "first_user_message"], columns)
        preview = nullable_text("preview", columns)
        rollout_path = nullable_text("rollout_path", columns)
        source = nullable_text("source", columns)
        thread_source = nullable_text("thread_source", columns)
        archived_predicate = "AND COALESCE(archived, 0) = 0" if "archived" in columns else ""
        query = f"""
        SELECT
          id,
          cwd,
          {{title}} AS title,
          {{preview}} AS preview,
          {{rollout_path}} AS rolloutPath,
          {{source}} AS source,
          {{thread_source}} AS threadSource,
          {{updated}} AS updatedAtMs
        FROM threads
        WHERE cwd != ''
          {{archived_predicate}}
          AND COALESCE({{preview}}, {{title}}) IS NOT NULL
          AND {{updated}} >= ?
        ORDER BY updatedAtMs DESC
        LIMIT ?
        """
        rows = []
        for row in conn.execute(query, (UPDATED_SINCE_MS, LIMIT)):
            rows.append({{
                "id": row[0],
                "cwd": row[1],
                "title": row[2],
                "preview": row[3],
                "rolloutPath": row[4],
                "source": row[5],
                "threadSource": row[6],
                "updatedAtMs": int(row[7] or 0),
            }})
        print(json.dumps(rows, ensure_ascii=False))
    finally:
        conn.close()

try:
    main()
except Exception as exc:
    print(json.dumps({{"error": str(exc)}}), file=sys.stderr)
    sys.exit(1)
"#
    )
}

fn parse_remote_codex_threads_stdout(
    stdout: &str,
) -> Result<Vec<RemoteCodexThreadSnapshot>, String> {
    let payload = remote_codex_threads_json_payload(stdout)?;
    let value: serde_json::Value = serde_json::from_str(payload)
        .map_err(|err| format!("Invalid remote Codex state JSON: {err}"))?;
    let Some(items) = value.as_array() else {
        return Err("Remote Codex state probe returned a non-array payload".to_string());
    };
    let mut threads = Vec::new();
    for item in items {
        let Ok(thread) = serde_json::from_value::<RemoteCodexThreadSnapshot>(item.clone()) else {
            continue;
        };
        if thread.id.trim().is_empty() || thread.cwd.trim().is_empty() {
            continue;
        }
        threads.push(thread);
    }
    Ok(threads)
}

fn remote_codex_threads_json_payload(stdout: &str) -> Result<&str, String> {
    let trimmed = stdout.trim();
    if trimmed.is_empty() || trimmed == "[]" {
        return Ok("[]");
    }
    if trimmed.starts_with('[') {
        return Ok(trimmed);
    }
    if let Some(line) = trimmed
        .lines()
        .rev()
        .map(str::trim)
        .find(|line| line.starts_with('['))
    {
        return Ok(line);
    }
    if trimmed.starts_with('{') {
        return Ok(trimmed);
    }
    Err("Remote Codex state probe returned no JSON payload".to_string())
}

fn parse_probe_key_values(stdout: &str) -> BTreeMap<String, String> {
    stdout
        .lines()
        .filter_map(|line| {
            let (key, value) = line.split_once('=')?;
            Some((key.trim().to_string(), value.trim().to_string()))
        })
        .collect()
}

fn build_probe_checks(
    values: &BTreeMap<String, String>,
    installed_agents: &[String],
) -> Vec<RemoteProbeCheck> {
    let mut checks = vec![RemoteProbeCheck {
        id: "ssh".to_string(),
        label: "SSH".to_string(),
        status: "ok".to_string(),
        detail: "Connected".to_string(),
    }];
    checks.push(required_value_check(values, "os", "Operating system"));
    checks.push(required_value_check(values, "arch", "Architecture"));
    checks.push(required_value_check(values, "home", "Home directory"));
    checks.push(optional_value_check(values, "shell", "Login shell"));
    checks.push(command_check(values, "python3", "Python 3", true));
    checks.push(command_check(values, "tmux", "tmux", false));

    let agent_commands = [
        ("claude_code", "Claude Code"),
        ("codex", "Codex"),
        ("gemini", "Gemini CLI"),
        ("qwen", "Qwen"),
        ("kimi", "Kimi"),
        ("opencode", "OpenCode"),
        ("cursor_cli", "Cursor CLI"),
        ("copilot", "GitHub Copilot CLI"),
        ("qoder", "Qoder"),
        ("codebuddy", "CodeBuddy"),
    ];
    let available_agents = agent_commands
        .iter()
        .filter_map(|(id, label)| {
            let key = format!("cmd_{id}");
            values
                .get(&key)
                .filter(|value| !value.is_empty())
                .map(|_| *label)
        })
        .collect::<Vec<_>>();
    checks.push(RemoteProbeCheck {
        id: "agent_commands".to_string(),
        label: "Agent CLIs".to_string(),
        status: if available_agents.is_empty() {
            "warn".to_string()
        } else {
            "ok".to_string()
        },
        detail: if available_agents.is_empty() {
            "No supported agent CLI found on PATH".to_string()
        } else {
            available_agents.join(", ")
        },
    });

    let socket_state = values
        .get("remote_socket")
        .map(String::as_str)
        .unwrap_or("missing");
    checks.push(RemoteProbeCheck {
        id: "remote_socket".to_string(),
        label: "Remote socket".to_string(),
        status: if socket_state == "socket" {
            "ok"
        } else {
            "warn"
        }
        .to_string(),
        detail: match socket_state {
            "socket" => "Reverse tunnel socket is present".to_string(),
            "present" => "Path exists but is not a Unix socket".to_string(),
            _ => "Reverse tunnel socket is missing".to_string(),
        },
    });

    let agent_script = values
        .get("remote_agent_script")
        .map(String::as_str)
        .unwrap_or("missing");
    let agent_control = values
        .get("remote_agent_control")
        .map(String::as_str)
        .unwrap_or("missing");
    let agent_service = values
        .get("remote_agent_service")
        .map(String::as_str)
        .unwrap_or("stopped");
    let agent_ready =
        agent_script == "executable" && agent_control == "socket" && agent_service == "running";
    checks.push(RemoteProbeCheck {
        id: "remote_agent".to_string(),
        label: "Remote agent".to_string(),
        status: if agent_ready { "ok" } else { "warn" }.to_string(),
        detail: if agent_ready {
            "Attach daemon is running".to_string()
        } else {
            format!("script: {agent_script}, control: {agent_control}, service: {agent_service}")
        },
    });

    let hook_script = values
        .get("hook_script")
        .map(String::as_str)
        .unwrap_or("missing");
    checks.push(RemoteProbeCheck {
        id: "hook_script".to_string(),
        label: "Remote hook script".to_string(),
        status: match hook_script {
            "executable" => "ok",
            "present" => "warn",
            _ => "warn",
        }
        .to_string(),
        detail: match hook_script {
            "executable" => "~/.agentbro/remote/hook.py is executable".to_string(),
            "present" => "~/.agentbro/remote/hook.py exists but is not executable".to_string(),
            _ => "~/.agentbro/remote/hook.py is not installed".to_string(),
        },
    });

    let codex_state = values
        .get("codex_state")
        .map(String::as_str)
        .unwrap_or("missing");
    checks.push(RemoteProbeCheck {
        id: "codex_state".to_string(),
        label: "Codex state database".to_string(),
        status: if codex_state == "present" {
            "ok"
        } else {
            "warn"
        }
        .to_string(),
        detail: match codex_state {
            "present" => "~/.codex/state_*.sqlite is readable".to_string(),
            "python_missing" => "Python 3 is required to inspect remote Codex state".to_string(),
            "unreadable" => "~/.codex/state_*.sqlite exists but could not be read".to_string(),
            _ => "No remote Codex state database detected".to_string(),
        },
    });

    checks.push(RemoteProbeCheck {
        id: "installed_hooks".to_string(),
        label: "Installed hooks".to_string(),
        status: if installed_agents.is_empty() {
            "warn".to_string()
        } else {
            "ok".to_string()
        },
        detail: if installed_agents.is_empty() {
            "No AgentBro-managed hooks detected".to_string()
        } else {
            installed_agents.join(", ")
        },
    });

    checks
}

fn required_value_check(
    values: &BTreeMap<String, String>,
    key: &str,
    label: &str,
) -> RemoteProbeCheck {
    let value = values.get(key).cloned().unwrap_or_default();
    RemoteProbeCheck {
        id: key.to_string(),
        label: label.to_string(),
        status: if value.is_empty() { "error" } else { "ok" }.to_string(),
        detail: if value.is_empty() {
            "Not detected".to_string()
        } else {
            value
        },
    }
}

fn optional_value_check(
    values: &BTreeMap<String, String>,
    key: &str,
    label: &str,
) -> RemoteProbeCheck {
    let value = values.get(key).cloned().unwrap_or_default();
    RemoteProbeCheck {
        id: key.to_string(),
        label: label.to_string(),
        status: if value.is_empty() { "warn" } else { "ok" }.to_string(),
        detail: if value.is_empty() {
            "Not detected".to_string()
        } else {
            value
        },
    }
}

fn command_check(
    values: &BTreeMap<String, String>,
    id: &str,
    label: &str,
    required: bool,
) -> RemoteProbeCheck {
    let key = format!("cmd_{id}");
    let value = values.get(&key).cloned().unwrap_or_default();
    RemoteProbeCheck {
        id: key,
        label: label.to_string(),
        status: if value.is_empty() {
            if required {
                "error"
            } else {
                "warn"
            }
        } else {
            "ok"
        }
        .to_string(),
        detail: if value.is_empty() {
            "Not found on PATH".to_string()
        } else {
            value
        },
    }
}

pub(super) struct SshResult {
    pub(super) stdout: String,
    pub(super) stderr: String,
    pub(super) exit_code: i32,
}

pub(super) async fn run_ssh(host: &RemoteHost, command: &str, timeout_secs: u64) -> SshResult {
    use std::process::Stdio;
    use tokio::time::Duration;

    let args = ssh_command_args(host, command);

    let result = tokio::time::timeout(
        Duration::from_secs(timeout_secs),
        tokio::process::Command::new(crate::agents::executable::command_path("ssh"))
            .args(&args)
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .output(),
    )
    .await;

    match result {
        Ok(Ok(output)) => SshResult {
            stdout: String::from_utf8_lossy(&output.stdout).to_string(),
            stderr: String::from_utf8_lossy(&output.stderr).to_string(),
            exit_code: output.status.code().unwrap_or(-1),
        },
        Ok(Err(e)) => SshResult {
            stdout: String::new(),
            stderr: format!("SSH error: {}", e),
            exit_code: -1,
        },
        Err(_) => SshResult {
            stdout: String::new(),
            stderr: format!("SSH timed out after {}s", timeout_secs),
            exit_code: -1,
        },
    }
}

pub(super) async fn run_ssh_with_input(
    host: &RemoteHost,
    command: &str,
    input: Vec<u8>,
    timeout_secs: u64,
) -> SshResult {
    use std::process::Stdio;
    use tokio::io::AsyncWriteExt;
    use tokio::time::Duration;

    let args = ssh_command_args(host, command);
    let mut child =
        match tokio::process::Command::new(crate::agents::executable::command_path("ssh"))
            .args(&args)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .spawn()
        {
            Ok(child) => child,
            Err(error) => {
                return SshResult {
                    stdout: String::new(),
                    stderr: format!("SSH error: {error}"),
                    exit_code: -1,
                }
            }
        };

    if let Some(mut stdin) = child.stdin.take() {
        if let Err(error) = stdin.write_all(&input).await {
            let _ = child.kill().await;
            return SshResult {
                stdout: String::new(),
                stderr: format!("SSH upload error: {error}"),
                exit_code: -1,
            };
        }
    }

    match tokio::time::timeout(Duration::from_secs(timeout_secs), child.wait_with_output()).await {
        Ok(Ok(output)) => SshResult {
            stdout: String::from_utf8_lossy(&output.stdout).to_string(),
            stderr: String::from_utf8_lossy(&output.stderr).to_string(),
            exit_code: output.status.code().unwrap_or(-1),
        },
        Ok(Err(error)) => SshResult {
            stdout: String::new(),
            stderr: format!("SSH error: {error}"),
            exit_code: -1,
        },
        Err(_) => SshResult {
            stdout: String::new(),
            stderr: format!("SSH timed out after {timeout_secs}s"),
            exit_code: -1,
        },
    }
}

fn ssh_command_args(host: &RemoteHost, command: &str) -> Vec<String> {
    let mut args = vec![
        "-o".to_string(),
        "BatchMode=yes".to_string(),
        "-o".to_string(),
        "ConnectTimeout=10".to_string(),
        "-o".to_string(),
        "StrictHostKeyChecking=accept-new".to_string(),
    ];

    if let Some(port) = host.port {
        args.push("-p".to_string());
        args.push(port.to_string());
    }
    if let Some(ref identity) = host.identity_file {
        let t = identity.trim();
        if !t.is_empty() {
            args.push("-i".to_string());
            args.push(super::path::expand_tilde(t));
        }
    }
    args.push(host.ssh_target.clone());
    args.push(command.to_string());
    args
}

pub(super) fn base64_encode(data: &[u8]) -> String {
    // Standard base64 without padding newlines
    const CHARS: &[u8] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    let mut out = String::with_capacity(data.len().div_ceil(3) * 4);
    for chunk in data.chunks(3) {
        let b0 = chunk[0] as usize;
        let b1 = if chunk.len() > 1 {
            chunk[1] as usize
        } else {
            0
        };
        let b2 = if chunk.len() > 2 {
            chunk[2] as usize
        } else {
            0
        };
        let n = (b0 << 16) | (b1 << 8) | b2;
        out.push(CHARS[(n >> 18) & 63] as char);
        out.push(CHARS[(n >> 12) & 63] as char);
        out.push(if chunk.len() > 1 {
            CHARS[(n >> 6) & 63] as char
        } else {
            '='
        });
        out.push(if chunk.len() > 2 {
            CHARS[n & 63] as char
        } else {
            '='
        });
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[cfg(unix)]
    struct HookTestHome(std::path::PathBuf);

    #[cfg(unix)]
    impl HookTestHome {
        fn new() -> Self {
            let path = std::env::temp_dir()
                .join(format!("agentbro-remote-hooks-{}", uuid::Uuid::new_v4()));
            std::fs::create_dir(&path).unwrap();
            Self(path)
        }

        fn write(&self, path: &str, content: &str) {
            let target = self.0.join(path);
            std::fs::create_dir_all(target.parent().unwrap()).unwrap();
            std::fs::write(target, content).unwrap();
        }

        fn run(&self, script: &str) -> std::process::Output {
            self.run_with_claude_config(script, None)
        }

        fn run_with_claude_config(
            &self,
            script: &str,
            config: Option<&str>,
        ) -> std::process::Output {
            let mut command = std::process::Command::new("python3");
            command
                .args(["-c", "import pathlib, sys; pathlib.Path.home = lambda: pathlib.Path(sys.argv[1]); exec(sys.argv[2])"])
                .arg(&self.0)
                .arg(script)
                .env_remove("CLAUDE_CONFIG_DIR");
            if let Some(config) = config {
                command.env("CLAUDE_CONFIG_DIR", config);
            }
            command.output().unwrap()
        }
    }

    #[cfg(unix)]
    impl Drop for HookTestHome {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.0);
        }
    }

    #[cfg(unix)]
    #[test]
    fn removing_one_remote_agent_keeps_the_bridge_and_other_agents_hooks() {
        let fixture = HookTestHome::new();
        let claude = profiles::profile_for_agent("claude-code").unwrap();
        let codex = profiles::profile_for_agent("codex").unwrap();
        let bridge = ".agentbro/remote/hook.py";
        fixture.write(bridge, "# shared bridge");
        for profile in [&claude, &codex] {
            let installed = fixture.run(&hook_install_script(&host(), profile));
            assert!(
                installed.status.success(),
                "{}",
                String::from_utf8_lossy(&installed.stderr)
            );
        }

        let removed = fixture.run(&hook_remove_script(&claude));
        assert!(
            removed.status.success(),
            "{}",
            String::from_utf8_lossy(&removed.stderr)
        );
        assert!(
            fixture.0.join(bridge).is_file(),
            "Codex still uses the bridge"
        );
        let codex_config =
            std::fs::read_to_string(fixture.0.join(codex.configuration_path)).unwrap();
        assert!(codex_config.contains("remote/hook.py"));
    }

    #[cfg(unix)]
    #[test]
    fn ssh_claude_hooks_use_the_active_profile_and_preserve_user_commands() {
        use std::os::unix::fs::{symlink, PermissionsExt};

        let fixture = HookTestHome::new();
        let profile = profiles::claude_code_profile();
        let custom = "profiles/Claude integration/settings.json";
        let custom_path = fixture.0.join(custom);
        let default_path = fixture.0.join(profile.configuration_path);
        let run = |script: String| {
            let output =
                fixture.run_with_claude_config(&script, Some("~/profiles/Claude integration"));
            assert!(
                output.status.success(),
                "{}",
                String::from_utf8_lossy(&output.stderr)
            );
            String::from_utf8(output.stdout).unwrap()
        };
        let read = || {
            serde_json::from_slice::<serde_json::Value>(&std::fs::read(&custom_path).unwrap())
                .unwrap()
        };
        let bridge = ".agentbro/remote/hook.py";
        let old_command = "AGENT_ISLAND_HOST_ID=legacy python3 ~/.agent-island/remote-hook.py";
        let user_settings = serde_json::json!({
            "permissions": {"allow": ["Read"]},
            "hooks": {
                "PreToolUse": [{
                    "matcher": "Read",
                    "sequential": true,
                    "hooks": [
                        {"type": "command", "command": "echo ~/.agentbro/remote/hook.py", "timeout": 12},
                        {"type": "prompt", "prompt": "Review remote-hook.py changes"}
                    ]
                }]
            }
        });
        fixture.write(bridge, "# shared bridge");
        fixture.write(
            profile.configuration_path,
            &serde_json::json!({"hooks": {"Stop": [{"hooks": [{
                "type": "command", "command": old_command
            }]}]}})
            .to_string(),
        );
        let default_bytes = std::fs::read(&default_path).unwrap();
        let settings_file = "profiles/active-settings.json";
        let settings_path = fixture.0.join(settings_file);
        fixture.write(settings_file, &user_settings.to_string());
        std::fs::set_permissions(&settings_path, std::fs::Permissions::from_mode(0o640)).unwrap();
        std::fs::create_dir(custom_path.parent().unwrap()).unwrap();
        symlink(&settings_path, &custom_path).unwrap();
        let status = || run(hook_status_script(&profile));
        assert!(status().contains("\"notInstalled\""));
        assert!(
            String::from_utf8_lossy(&fixture.run(&hook_status_script(&profile)).stdout)
                .contains("\"installed\"")
        );

        let mut prior = user_settings.clone();
        prior["hooks"]["PreToolUse"][0]["hooks"]
            .as_array_mut()
            .unwrap()
            .insert(
                1,
                serde_json::json!({"type": "command", "command": old_command}),
            );
        fixture.write(custom, &prior.to_string());
        assert!(status().contains("\"installed\""));

        run(hook_install_script(&host(), &profile));
        let installed = read();
        assert_eq!(
            installed["hooks"]["PreToolUse"][0],
            user_settings["hooks"]["PreToolUse"][0]
        );
        assert_eq!(installed["permissions"], user_settings["permissions"]);
        assert!(!installed.to_string().contains("AGENT_ISLAND_HOST_ID"));
        assert!(status().contains("\"installed\""));
        run(hook_install_script(&host(), &profile));
        assert_eq!(read(), installed);
        assert_eq!(std::fs::read(&default_path).unwrap(), default_bytes);

        run(hook_remove_script(&profile));
        assert_eq!(read(), user_settings);
        assert!(status().contains("\"notInstalled\""));
        assert!(custom_path.symlink_metadata().unwrap().is_symlink());
        assert_eq!(
            settings_path.metadata().unwrap().permissions().mode() & 0o777,
            0o640
        );
        let before_noop = std::fs::read(&custom_path).unwrap();
        run(hook_remove_script(&profile));
        assert_eq!(std::fs::read(&custom_path).unwrap(), before_noop);
        assert_eq!(std::fs::read(&default_path).unwrap(), default_bytes);
    }

    #[cfg(unix)]
    #[test]
    fn remote_hook_install_reports_invalid_settings_as_a_failure() {
        let fixture = HookTestHome::new();
        let profile = profiles::profile_for_agent("claude-code").unwrap();
        fixture.write(profile.configuration_path, "not valid JSON");
        let installed = fixture.run(&hook_install_script(&host(), &profile));

        assert!(
            !installed.status.success(),
            "invalid settings must fail the SSH command"
        );
        assert_eq!(
            std::fs::read_to_string(fixture.0.join(profile.configuration_path)).unwrap(),
            "not valid JSON"
        );
    }

    #[cfg(unix)]
    #[test]
    fn remote_hook_status_distinguishes_missing_bridge_and_invalid_settings() {
        let fixture = HookTestHome::new();
        let profile = profiles::profile_for_agent("codex").unwrap();
        let check = || {
            let output = fixture.run(&hook_status_script(&profile));
            parse_hook_status(SshResult {
                exit_code: output.status.code().unwrap(),
                stdout: format!(
                    "SSH login banner\n{}",
                    String::from_utf8_lossy(&output.stdout)
                ),
                stderr: String::from_utf8_lossy(&output.stderr).into_owned(),
            })
            .unwrap()
        };
        assert_eq!(check(), RemoteAgentHookStatus::NotInstalled);
        assert!(fixture
            .run(&hook_install_script(&host(), &profile))
            .status
            .success());
        assert_eq!(check(), RemoteAgentHookStatus::NeedsReinstall);
        fixture.write(".agentbro/remote/hook.py", "# shared bridge");
        assert_eq!(check(), RemoteAgentHookStatus::Installed);
        fixture.write(profile.configuration_path, "not valid JSON");
        assert_eq!(check(), RemoteAgentHookStatus::SettingsCorrupted);
    }

    #[tokio::test]
    async fn remote_hook_status_for_an_unsupported_agent_skips_ssh() {
        let result = RemoteInstaller::check_agent_hook(&host(), "deepseek-harness")
            .await
            .unwrap();
        assert_eq!(result, RemoteAgentHookStatus::Unsupported);
    }

    fn host() -> RemoteHost {
        RemoteHost {
            id: "remote-1".to_string(),
            name: "GPU Box".to_string(),
            ssh_target: "alice@example.com".to_string(),
            port: Some(2222),
            identity_file: Some("~/.ssh/id_ed25519".to_string()),
            auth_socket: None,
            remote_socket_path: "/tmp/agentbro-remote.sock".to_string(),
            auto_connect: true,
        }
    }

    #[test]
    fn parse_probe_key_values_keeps_values_after_first_equals() {
        let values = parse_probe_key_values("os=Darwin\nhome=/Users/me\nshell=/bin/zsh\n");

        assert_eq!(values.get("os").map(String::as_str), Some("Darwin"));
        assert_eq!(values.get("home").map(String::as_str), Some("/Users/me"));
        assert_eq!(values.get("shell").map(String::as_str), Some("/bin/zsh"));
    }

    #[test]
    fn probe_checks_report_missing_required_python_as_error() {
        let values = parse_probe_key_values(
            "os=Linux\narch=arm64\nhome=/home/me\nshell=/bin/bash\ncmd_python3=\nremote_socket=missing\nhook_script=missing\n",
        );
        let checks = build_probe_checks(&values, &[]);

        let python = checks
            .iter()
            .find(|check| check.id == "cmd_python3")
            .expect("python check");
        let socket = checks
            .iter()
            .find(|check| check.id == "remote_socket")
            .expect("socket check");

        assert_eq!(python.status, "error");
        assert_eq!(socket.status, "warn");
    }

    #[test]
    fn probe_checks_report_installed_hooks() {
        let values = parse_probe_key_values(
            "os=Darwin\narch=arm64\nhome=/Users/me\nshell=/bin/zsh\ncmd_python3=/usr/bin/python3\ncmd_tmux=/opt/homebrew/bin/tmux\ncmd_codex=/opt/homebrew/bin/codex\nremote_socket=socket\nhook_script=executable\ncodex_state=present\n",
        );
        let checks = build_probe_checks(&values, &["codex".to_string()]);

        let hooks = checks
            .iter()
            .find(|check| check.id == "installed_hooks")
            .expect("installed hooks check");
        let agents = checks
            .iter()
            .find(|check| check.id == "agent_commands")
            .expect("agent commands check");

        assert_eq!(hooks.status, "ok");
        assert_eq!(hooks.detail, "codex");
        assert_eq!(agents.status, "ok");
        assert!(agents.detail.contains("Codex"));
        let codex_state = checks
            .iter()
            .find(|check| check.id == "codex_state")
            .expect("codex state check");
        assert_eq!(codex_state.status, "ok");
    }

    #[test]
    fn remote_agent_paths_and_commands_match_attach_topology() {
        let host = host();

        assert_eq!(
            remote_agent_control_socket_path(&host),
            "/tmp/agentbro-remote.sock.control"
        );

        let ensure = remote_agent_service_command(&host);
        assert!(ensure.contains("remote/agent.py"));
        assert!(ensure.contains("--mode service"));
        assert!(ensure.contains("--hook-socket \"$hook_socket\""));
        assert!(ensure.contains("--control-socket \"$control_socket\""));
        assert!(ensure.contains("nohup python3 \"$agent_script\""));
        assert!(ensure.contains("AgentBro remote agent failed to start"));

        let attach = RemoteInstaller::remote_agent_attach_command(&host);
        assert!(attach.contains("--mode attach"));
        assert!(attach.contains("--control-socket /tmp/agentbro-remote.sock.control"));

        let stop = remote_agent_stop_command(&host);
        assert!(stop.contains("--mode attach --control-socket /tmp/agentbro-remote.sock.control"));
        assert!(stop.contains("--mode service --hook-socket /tmp/agentbro-remote.sock"));
        assert!(stop.contains("rm -f /tmp/agentbro-remote.sock /tmp/agentbro-remote.sock.control"));
    }

    #[test]
    fn probe_checks_report_running_remote_agent() {
        let values = parse_probe_key_values(
            "os=Linux\narch=x86_64\nhome=/home/me\nshell=/bin/bash\ncmd_python3=/usr/bin/python3\nremote_socket=socket\nremote_agent_control=socket\nremote_agent_script=executable\nremote_agent_service=running\nhook_script=executable\ncodex_state=missing\n",
        );
        let checks = build_probe_checks(&values, &[]);

        let remote_agent = checks
            .iter()
            .find(|check| check.id == "remote_agent")
            .expect("remote agent check");

        assert_eq!(remote_agent.status, "ok");
        assert_eq!(remote_agent.detail, "Attach daemon is running");
    }

    #[test]
    fn parses_remote_codex_thread_snapshots() {
        let stdout = r#"
[
  {
    "id": "thread-1",
    "cwd": "/work/project",
    "title": "Build the island",
    "preview": "Implemented the island",
    "rolloutPath": "/home/me/.codex/sessions/rollout.jsonl",
    "source": "codex",
    "threadSource": "app-server",
    "updatedAtMs": 1780070000123
  },
  { "id": "", "cwd": "/ignored", "updatedAtMs": 1 }
]
"#;
        let threads = parse_remote_codex_threads_stdout(stdout).expect("parse threads");

        assert_eq!(threads.len(), 1);
        assert_eq!(threads[0].id, "thread-1");
        assert_eq!(threads[0].cwd, "/work/project");
        assert_eq!(
            threads[0].preview.as_deref(),
            Some("Implemented the island")
        );
        assert_eq!(threads[0].thread_source.as_deref(), Some("app-server"));
        assert_eq!(threads[0].updated_at_ms, 1780070000123);
    }

    #[test]
    fn remote_codex_thread_parser_skips_stdout_noise() {
        let stdout = "Last login: Sat May 30\nwarning: shell banner\n[{\"id\":\"t\",\"cwd\":\"/repo\",\"updatedAtMs\":2}]\n";
        let threads = parse_remote_codex_threads_stdout(stdout).expect("parse noisy stdout");

        assert_eq!(threads.len(), 1);
        assert_eq!(threads[0].id, "t");
    }

    #[test]
    fn remote_codex_thread_parser_rejects_non_array_payload() {
        let err = parse_remote_codex_threads_stdout(r#"{"error":"boom"}"#)
            .expect_err("non-array payload should fail");

        assert!(err.contains("non-array"));
    }

    #[cfg(unix)]
    fn run_remote_hook_script(payload: &serde_json::Value) -> serde_json::Value {
        run_remote_hook_script_with_event(payload, None)
    }

    #[cfg(unix)]
    fn run_remote_hook_script_with_event(
        payload: &serde_json::Value,
        event: Option<&str>,
    ) -> serde_json::Value {
        run_remote_hook_script_with_reply(payload, event, None)
    }

    /// Runs the real remote hook script and answers it when the event waits for a reply
    /// (`PermissionRequest`, `AskQuestion`, `PlanApproval`).
    #[cfg(unix)]
    fn run_remote_hook_script_with_reply(
        payload: &serde_json::Value,
        event: Option<&str>,
        reply: Option<&serde_json::Value>,
    ) -> serde_json::Value {
        run_remote_hook_script_capture(payload, event, reply, "claude-code").0
    }

    /// Runs the real remote hook script as `agent` and returns the state it sent plus whatever it
    /// printed for the agent (the hook output).
    #[cfg(unix)]
    fn run_remote_hook_script_capture(
        payload: &serde_json::Value,
        event: Option<&str>,
        reply: Option<&serde_json::Value>,
        agent: &str,
    ) -> (serde_json::Value, String) {
        use std::io::{BufRead, BufReader, Write};
        use std::os::unix::net::UnixListener;

        let id = uuid::Uuid::new_v4().simple().to_string();
        let dir = std::env::temp_dir().join(format!("abr-{}", &id[..8]));
        std::fs::create_dir_all(&dir).unwrap();
        let script_path = dir.join("hook.py");
        std::fs::write(&script_path, RemoteInstaller::hook_script_content(&host())).unwrap();
        let socket_path = dir.join("h.sock");
        let listener = UnixListener::bind(&socket_path).unwrap();
        listener.set_nonblocking(true).unwrap();

        let mut command = std::process::Command::new("python3");
        command.arg(&script_path);
        if let Some(event) = event {
            command.args(["--event", event]);
        }
        let mut child = command
            .env("AGENTBRO_SOCKET", &socket_path)
            .env("AGENTBRO_AGENT", agent)
            .env("HOME", &dir)
            .stdin(std::process::Stdio::piped())
            .stdout(std::process::Stdio::piped())
            .stderr(std::process::Stdio::piped())
            .spawn()
            .unwrap();
        child
            .stdin
            .take()
            .unwrap()
            .write_all(payload.to_string().as_bytes())
            .unwrap();

        let deadline = std::time::Instant::now() + std::time::Duration::from_secs(30);
        let stream = loop {
            match listener.accept() {
                Ok((stream, _)) => break stream,
                Err(error) if error.kind() == std::io::ErrorKind::WouldBlock => {
                    if std::time::Instant::now() >= deadline {
                        let _ = child.kill();
                        let output = child.wait_with_output().unwrap();
                        let _ = std::fs::remove_dir_all(&dir);
                        panic!(
                            "remote hook never connected: {}",
                            String::from_utf8_lossy(&output.stderr)
                        );
                    }
                    std::thread::sleep(std::time::Duration::from_millis(20));
                }
                Err(error) => panic!("accept failed: {error}"),
            }
        };
        stream.set_nonblocking(false).unwrap();
        let mut responder = stream.try_clone().unwrap();

        let mut line = String::new();
        BufReader::new(stream).read_line(&mut line).unwrap();
        if let Some(reply) = reply {
            let _ = responder.write_all(format!("{reply}\n").as_bytes());
            let _ = responder.flush();
        }
        drop(responder);
        let output = child.wait_with_output().unwrap();
        let _ = std::fs::remove_dir_all(&dir);

        assert!(
            output.status.success(),
            "{}",
            String::from_utf8_lossy(&output.stderr)
        );
        (
            serde_json::from_str(line.trim()).expect("remote hook state is JSON"),
            String::from_utf8_lossy(&output.stdout).trim().to_string(),
        )
    }

    /// Runs the real remote hook script and asserts it never connects to the socket, i.e. it
    /// suppressed the event entirely (`Notification` with `permission_prompt`).
    #[cfg(unix)]
    fn run_remote_hook_script_expecting_no_state(payload: &serde_json::Value) {
        use std::io::Write;
        use std::os::unix::net::UnixListener;

        let id = uuid::Uuid::new_v4().simple().to_string();
        let dir = std::env::temp_dir().join(format!("abr-{}", &id[..8]));
        std::fs::create_dir_all(&dir).unwrap();
        let script_path = dir.join("hook.py");
        std::fs::write(&script_path, RemoteInstaller::hook_script_content(&host())).unwrap();
        let socket_path = dir.join("h.sock");
        let listener = UnixListener::bind(&socket_path).unwrap();
        listener.set_nonblocking(true).unwrap();

        let mut child = std::process::Command::new("python3")
            .arg(&script_path)
            .env("AGENTBRO_SOCKET", &socket_path)
            .env("AGENTBRO_AGENT", "claude-code")
            .env("HOME", &dir)
            .stdin(std::process::Stdio::piped())
            .stdout(std::process::Stdio::piped())
            .stderr(std::process::Stdio::piped())
            .spawn()
            .unwrap();
        child
            .stdin
            .take()
            .unwrap()
            .write_all(payload.to_string().as_bytes())
            .unwrap();

        let output = child.wait_with_output().unwrap();
        // The script has exited, so any connection it made is already queued in the backlog.
        let connected = matches!(listener.accept(), Ok(_));
        let _ = std::fs::remove_dir_all(&dir);

        assert!(
            output.status.success(),
            "{}",
            String::from_utf8_lossy(&output.stderr)
        );
        assert!(
            !connected,
            "the hook must not send any state for this payload"
        );
    }

    #[cfg(unix)]
    #[test]
    fn remote_post_tool_use_forwards_the_tool_response_and_reports_failures() {
        let failed = run_remote_hook_script(&serde_json::json!({
            "hook_event_name": "PostToolUse",
            "session_id": "session-1",
            "cwd": "/srv/app",
            "tool_name": "Bash",
            "tool_input": {"command": "false"},
            "tool_use_id": "toolu_1",
            "tool_response": {"exit_code": 2, "stderr": "  boom  ", "stdout": "ignored"},
        }));

        assert_eq!(failed["event"], "PostToolUse");
        assert_eq!(failed["tool"], "Bash");
        assert_eq!(failed["tool_use_id"], "toolu_1");
        assert_eq!(failed["tool_response"]["exit_code"], 2);
        assert_eq!(failed["tool_error"], "boom");

        let succeeded = run_remote_hook_script(&serde_json::json!({
            "hook_event_name": "PostToolUse",
            "session_id": "session-1",
            "tool_name": "Read",
            "tool_use_id": "toolu_2",
            "tool_response": {"exit_code": 0, "stdout": "hello"},
        }));

        assert_eq!(succeeded["tool_response"]["stdout"], "hello");
        assert!(succeeded.get("tool_error").is_none());
    }

    #[cfg(unix)]
    #[test]
    fn remote_post_tool_use_derives_the_failure_message_like_the_bridge() {
        let exit_only = run_remote_hook_script(&serde_json::json!({
            "hook_event_name": "PostToolUse",
            "session_id": "session-1",
            "tool_name": "Bash",
            "tool_response": {"exit_code": 3},
        }));
        assert_eq!(exit_only["tool_error"], "Tool exited with status 3");

        let flagged = run_remote_hook_script(&serde_json::json!({
            "hook_event_name": "PostToolUse",
            "session_id": "session-1",
            "tool_name": "WebFetch",
            "tool_response": {"isError": true},
        }));
        assert_eq!(flagged["tool_error"], "Tool result reported an error");

        let status_failure = run_remote_hook_script(&serde_json::json!({
            "hook_event_name": "PostToolUse",
            "session_id": "session-1",
            "tool_name": "Bash",
            "tool_response": {"status": "failed", "message": "nope"},
        }));
        assert_eq!(status_failure["tool_error"], "nope");
    }

    #[cfg(unix)]
    #[test]
    fn remote_post_tool_use_failure_and_permission_denied_stay_unchanged() {
        let failure = run_remote_hook_script(&serde_json::json!({
            "hook_event_name": "PostToolUseFailure",
            "session_id": "session-1",
            "tool_name": "Bash",
            "error": "tool exploded",
        }));

        assert_eq!(failure["event"], "PostToolUseFailure");
        assert_eq!(failure["tool_error"], "tool exploded");
        assert!(failure.get("tool_response").is_none());

        let denied = run_remote_hook_script(&serde_json::json!({
            "hook_event_name": "PermissionDenied",
            "session_id": "session-1",
            "tool_name": "Bash",
            "tool_response": {"exit_code": 1, "stderr": "denied"},
        }));

        assert_eq!(denied["event"], "PermissionDenied");
        assert!(denied.get("tool_response").is_none());
        assert!(denied.get("tool_error").is_none());
    }

    #[cfg(unix)]
    #[test]
    fn remote_subagent_events_forward_the_agent_context() {
        let start = run_remote_hook_script(&serde_json::json!({
            "hook_event_name": "SubagentStart",
            "session_id": "session-1",
            "cwd": "/tmp/project",
            "agent_id": "agent-1",
            "description": "Research checkout flow",
            "prompt": "Audit the checkout flow",
            "agent_type": "research",
            "transcript_path": "/tmp/main.jsonl",
        }));

        assert_eq!(start["event"], "SubagentStart");
        assert_eq!(start["status"], "processing");
        assert_eq!(start["agent_id"], "agent-1");
        assert_eq!(start["agent_name"], "agent-1");
        assert_eq!(start["description"], "Research checkout flow");
        assert_eq!(start["prompt"], "Audit the checkout flow");
        assert_eq!(start["agent_type"], "research");
        assert_eq!(start["transcript_path"], "/tmp/main.jsonl");

        let stop = run_remote_hook_script(&serde_json::json!({
            "hook_event_name": "SubagentStop",
            "session_id": "session-1",
            "cwd": "/tmp/project",
            "agent_id": "agent-1",
            "agent_status": "completed",
            "agent_type": "research",
            "transcript_path": "/tmp/main.jsonl",
            "agent_transcript_path": "/tmp/agent.jsonl",
            "last_assistant_message": "Audit finished",
        }));

        assert_eq!(stop["event"], "SubagentStop");
        assert_eq!(stop["status"], "processing");
        assert_eq!(stop["agent_id"], "agent-1");
        assert_eq!(stop["agent_name"], "agent-1");
        assert_eq!(stop["agent_status"], "completed");
        assert_eq!(stop["agent_type"], "research");
        assert_eq!(stop["transcript_path"], "/tmp/main.jsonl");
        assert_eq!(stop["agent_transcript_path"], "/tmp/agent.jsonl");
        assert_eq!(stop["last_assistant_message"], "Audit finished");

        let bare = run_remote_hook_script(&serde_json::json!({
            "hook_event_name": "subagent_start",
            "session_id": "session-1",
        }));

        assert_eq!(bare["event"], "SubagentStart");
        assert_eq!(bare["agent_id"], "unknown");
        assert_eq!(bare["agent_name"], "unknown");
        assert_eq!(bare["description"], "");
    }

    #[cfg(unix)]
    #[test]
    fn remote_hook_script_uses_the_registered_event_name() {
        // Gemini registers `BeforeTool` and its payload carries no event name at all.
        let before_tool = run_remote_hook_script_with_event(
            &serde_json::json!({
                "session_id": "session-1",
                "cwd": "/srv/app",
                "tool_name": "Bash",
                "tool_input": {"command": "pnpm test"},
                "tool_use_id": "toolu_1",
            }),
            Some("BeforeTool"),
        );

        assert_eq!(before_tool["event"], "PreToolUse");
        assert_eq!(before_tool["status"], "running_tool");
        assert_eq!(before_tool["tool"], "Bash");
        assert_eq!(before_tool["tool_input"]["command"], "pnpm test");
        assert_eq!(before_tool["tool_use_id"], "toolu_1");

        // Copilot registers camelCase event names.
        let post_tool = run_remote_hook_script_with_event(
            &serde_json::json!({
                "session_id": "session-1",
                "tool_name": "Read",
                "tool_response": {"stdout": "ok"},
            }),
            Some("postToolUse"),
        );

        assert_eq!(post_tool["event"], "PostToolUse");
        assert_eq!(post_tool["tool"], "Read");
        assert_eq!(post_tool["tool_response"]["stdout"], "ok");

        // Kiro registers `agentSpawn`, which the bridge maps to SessionStart.
        let spawned = run_remote_hook_script_with_event(
            &serde_json::json!({"session_id": "session-1"}),
            Some("agentSpawn"),
        );

        assert_eq!(spawned["event"], "SessionStart");
        assert_eq!(spawned["status"], "waiting_for_input");

        // The registered event wins over a conflicting payload event name, like the bridge.
        let forced = run_remote_hook_script_with_event(
            &serde_json::json!({
                "hook_event_name": "Stop",
                "session_id": "session-1",
                "tool_name": "Bash",
                "tool_input": {"command": "ls"},
            }),
            Some("preToolUse"),
        );

        assert_eq!(forced["event"], "PreToolUse");
        assert_eq!(forced["status"], "running_tool");
        assert_eq!(forced["tool"], "Bash");
    }

    #[cfg(unix)]
    #[test]
    fn remote_hook_script_normalizes_payload_event_names_like_the_bridge() {
        for (payload_event, expected) in [
            ("preToolUse", "PreToolUse"),
            ("BeforeTool", "PreToolUse"),
            ("postToolUse", "PostToolUse"),
            ("AfterTool", "PostToolUse"),
            ("errorOccurred", "PostToolUseFailure"),
            ("agentStop", "Stop"),
            ("agentSpawn", "SessionStart"),
            ("sessionStart", "SessionStart"),
            ("sessionEnd", "SessionEnd"),
            ("userPromptSubmitted", "UserPromptSubmit"),
            ("notification", "Notification"),
            ("preCompact", "PreCompact"),
        ] {
            let state = run_remote_hook_script(&serde_json::json!({
                "hook_event_name": payload_event,
                "session_id": "session-1",
                "tool_name": "Bash",
            }));

            assert_eq!(state["event"], expected, "{payload_event}");
            assert_ne!(state["status"], "unknown", "{payload_event}");
        }
    }

    #[cfg(unix)]
    #[test]
    fn remote_hook_script_forwards_agent_lifecycle_events() {
        let before = run_remote_hook_script_with_event(
            &serde_json::json!({
                "session_id": "session-1",
                "prompt": "Refactor the parser",
            }),
            Some("BeforeAgent"),
        );

        assert_eq!(before["event"], "BeforeAgent");
        assert_eq!(before["status"], "processing");
        assert_eq!(before["prompt"], "Refactor the parser");

        let after = run_remote_hook_script_with_event(
            &serde_json::json!({
                "session_id": "session-1",
                "prompt_response": "Parser refactored",
            }),
            Some("AfterAgent"),
        );

        assert_eq!(after["event"], "AfterAgent");
        assert_eq!(after["status"], "response_received");
        assert_eq!(after["prompt_response"], "Parser refactored");
    }

    #[cfg(unix)]
    #[test]
    fn remote_hook_commands_carry_the_registered_event_name() {
        let fixture = HookTestHome::new();
        let profile = profiles::profile_for_agent("gemini").unwrap();
        fixture.write(".agentbro/remote/hook.py", "# shared bridge");

        let output = fixture.run(&hook_install_script(&host(), &profile));
        assert!(
            output.status.success(),
            "{}",
            String::from_utf8_lossy(&output.stderr)
        );

        let settings: serde_json::Value = serde_json::from_slice(
            &std::fs::read(fixture.0.join(profile.configuration_path)).unwrap(),
        )
        .unwrap();
        let hooks = settings["hooks"].as_object().expect("hooks object");
        let events = profiles::effective_event_descriptors(&profile);
        assert!(!events.is_empty(), "gemini must register events");

        for event in events {
            let command = hooks[event.name][0]["hooks"][0]["command"]
                .as_str()
                .unwrap_or_else(|| panic!("missing command for {}", event.name));
            assert!(
                command.contains(&format!("--event {}", event.name)),
                "{} command must carry its own event name: {command}",
                event.name
            );
            assert!(command.contains("remote/hook.py"), "{command}");
        }
    }

    #[cfg(unix)]
    #[test]
    fn remote_permission_denied_forwards_the_denial_reason() {
        let with_reason = run_remote_hook_script(&serde_json::json!({
            "hook_event_name": "PermissionDenied",
            "session_id": "session-1",
            "tool_name": "Bash",
            "tool_use_id": "toolu_1",
            "reason": "User declined the command",
        }));

        assert_eq!(with_reason["event"], "PermissionDenied");
        assert_eq!(with_reason["status"], "processing");
        assert_eq!(with_reason["denial_reason"], "User declined the command");
        assert!(with_reason.get("tool_error").is_none());
        assert!(with_reason.get("tool_response").is_none());

        let with_message = run_remote_hook_script(&serde_json::json!({
            "hook_event_name": "PermissionDenied",
            "session_id": "session-1",
            "tool_name": "Bash",
            "message": "Declined in the island",
        }));

        assert_eq!(with_message["denial_reason"], "Declined in the island");

        let without_reason = run_remote_hook_script(&serde_json::json!({
            "hook_event_name": "PermissionDenied",
            "session_id": "session-1",
            "tool_name": "Bash",
        }));

        assert!(without_reason.get("denial_reason").is_none());
        assert!(without_reason.get("tool_error").is_none());
    }

    #[cfg(unix)]
    #[test]
    fn remote_tool_events_accept_tool_call_id() {
        let post_tool = run_remote_hook_script(&serde_json::json!({
            "hook_event_name": "PostToolUse",
            "session_id": "session-1",
            "tool_name": "Bash",
            "tool_call_id": "call_1",
            "tool_response": {"stdout": "ok"},
        }));

        assert_eq!(post_tool["tool_use_id"], "call_1");

        let denied = run_remote_hook_script(&serde_json::json!({
            "hook_event_name": "PermissionDenied",
            "session_id": "session-1",
            "tool_name": "Bash",
            "tool_call_id": "call_2",
            "reason": "Declined",
        }));

        assert_eq!(denied["tool_use_id"], "call_2");

        // `tool_use_id` still wins over `tool_call_id`, like the bridge.
        let both = run_remote_hook_script(&serde_json::json!({
            "hook_event_name": "PostToolUse",
            "session_id": "session-1",
            "tool_name": "Bash",
            "tool_use_id": "toolu_9",
            "tool_call_id": "call_9",
        }));

        assert_eq!(both["tool_use_id"], "toolu_9");
    }

    #[cfg(unix)]
    #[test]
    fn remote_permission_request_forwards_the_tool_use_id() {
        let allow = serde_json::json!({"decision": "allow"});

        // Same key order as the bridge's `permission_request_tool_use_id`.
        for (key, expected) in [
            ("tool_use_id", "toolu_1"),
            ("toolUseId", "toolu_2"),
            ("tool_call_id", "call_3"),
            ("toolCallId", "call_4"),
        ] {
            let state = run_remote_hook_script_with_reply(
                &serde_json::json!({
                    "hook_event_name": "PermissionRequest",
                    "session_id": "session-1",
                    "cwd": "/srv/app",
                    "tool_name": "Bash",
                    key: expected,
                    "tool_input": {"command": "pnpm test"},
                }),
                None,
                Some(&allow),
            );

            assert_eq!(state["event"], "PermissionRequest");
            assert_eq!(state["status"], "waiting_for_approval");
            assert_eq!(state["tool"], "Bash");
            assert_eq!(state["tool_use_id"], expected, "{key}");
        }

        // `tool_use_id` wins over the other keys, like the bridge.
        let both = run_remote_hook_script_with_reply(
            &serde_json::json!({
                "hook_event_name": "PermissionRequest",
                "session_id": "session-1",
                "tool_name": "Bash",
                "tool_use_id": "toolu_9",
                "tool_call_id": "call_9",
                "tool_input": {"command": "pnpm test"},
            }),
            None,
            Some(&allow),
        );

        assert_eq!(both["tool_use_id"], "toolu_9");

        // No id in the payload -> no `tool_use_id` in the state.
        let without_id = run_remote_hook_script_with_reply(
            &serde_json::json!({
                "hook_event_name": "PermissionRequest",
                "session_id": "session-1",
                "tool_name": "Bash",
                "tool_input": {"command": "pnpm test"},
            }),
            None,
            Some(&allow),
        );

        assert!(without_id.get("tool_use_id").is_none());
    }

    #[cfg(unix)]
    #[test]
    fn remote_ask_question_and_plan_approval_stay_without_a_tool_use_id() {
        // The bridge does not forward an id on these two sub-branches either.
        let ask = run_remote_hook_script_with_reply(
            &serde_json::json!({
                "hook_event_name": "PermissionRequest",
                "session_id": "session-1",
                "tool_name": "AskUserQuestion",
                "tool_use_id": "toolu_1",
                "tool_input": {
                    "questions": [
                        {"header": "Pick", "question": "Which one?", "options": [{"label": "A"}]}
                    ]
                },
            }),
            None,
            Some(&serde_json::json!({"answer": "A"})),
        );

        assert_eq!(ask["event"], "AskQuestion");
        assert!(ask.get("tool_use_id").is_none());

        let plan = run_remote_hook_script_with_reply(
            &serde_json::json!({
                "hook_event_name": "PermissionRequest",
                "session_id": "session-1",
                "tool_name": "ExitPlanMode",
                "tool_use_id": "toolu_2",
                "tool_input": {"plan": "# Plan\n- step"},
            }),
            None,
            Some(&serde_json::json!({"mode": "manual"})),
        );

        assert_eq!(plan["event"], "PlanApproval");
        assert!(plan.get("tool_use_id").is_none());
    }

    #[cfg(unix)]
    #[test]
    fn remote_notification_accepts_the_camel_case_notification_type() {
        let idle = run_remote_hook_script(&serde_json::json!({
            "hook_event_name": "Notification",
            "session_id": "session-1",
            "cwd": "/srv/app",
            "notificationType": "idle_prompt",
            "message": "Waiting for you",
        }));

        assert_eq!(idle["event"], "Notification");
        assert_eq!(idle["status"], "waiting_for_input");
        assert_eq!(idle["notification_type"], "idle_prompt");
        assert_eq!(idle["message"], "Waiting for you");

        let assistant = run_remote_hook_script(&serde_json::json!({
            "hook_event_name": "Notification",
            "session_id": "session-1",
            "notificationType": "assistant_message",
            "message": "Done",
        }));

        assert_eq!(assistant["status"], "notification");
        assert_eq!(assistant["notification_type"], "assistant_message");

        // snake_case still wins over camelCase, like the bridge.
        let both = run_remote_hook_script(&serde_json::json!({
            "hook_event_name": "Notification",
            "session_id": "session-1",
            "notification_type": "idle_prompt",
            "notificationType": "assistant_message",
        }));

        assert_eq!(both["status"], "waiting_for_input");
        assert_eq!(both["notification_type"], "idle_prompt");

        // The snake_case spelling keeps working.
        let snake = run_remote_hook_script(&serde_json::json!({
            "hook_event_name": "Notification",
            "session_id": "session-1",
            "notification_type": "idle_prompt",
        }));

        assert_eq!(snake["status"], "waiting_for_input");
        assert_eq!(snake["notification_type"], "idle_prompt");
    }

    #[cfg(unix)]
    #[test]
    fn remote_notification_suppresses_the_camel_case_permission_prompt() {
        // The bridge returns early for `permission_prompt`: the approval already goes through
        // the `PermissionRequest` hook.
        run_remote_hook_script_expecting_no_state(&serde_json::json!({
            "hook_event_name": "Notification",
            "session_id": "session-1",
            "cwd": "/srv/app",
            "notificationType": "permission_prompt",
            "message": "Approve this",
        }));

        // ... and the snake_case spelling stays suppressed too.
        run_remote_hook_script_expecting_no_state(&serde_json::json!({
            "hook_event_name": "Notification",
            "session_id": "session-1",
            "notification_type": "permission_prompt",
            "message": "Approve this",
        }));
    }

    #[cfg(unix)]
    #[test]
    fn remote_gemini_before_tool_waits_for_the_permission_decision() {
        // Gemini registers `BeforeTool` as its permission gate (no `PermissionRequest` event),
        // so the bridge blocks and answers with Gemini's decision shape. The remote script has to
        // do the same, otherwise remote Gemini tools run without any approval.
        let (state, stdout) = run_remote_hook_script_capture(
            &serde_json::json!({
                "session_id": "session-1",
                "cwd": "/srv/app",
                "tool_name": "run_shell_command",
                "tool_input": {"command": "rm -rf build"},
                "tool_use_id": "toolu_1",
            }),
            Some("BeforeTool"),
            Some(&serde_json::json!({"decision": "allow"})),
            "gemini",
        );

        assert_eq!(state["event"], "PreToolUse");
        assert_eq!(state["status"], "waiting_for_approval");
        assert_eq!(state["tool"], "run_shell_command");
        assert_eq!(state["tool_input"]["command"], "rm -rf build");
        assert_eq!(state["tool_use_id"], "toolu_1");

        let output: serde_json::Value =
            serde_json::from_str(&stdout).expect("gemini hook output is JSON");
        assert_eq!(
            output,
            serde_json::json!({"decision": {"behavior": "allow"}})
        );
    }

    #[cfg(unix)]
    #[test]
    fn remote_gemini_before_tool_denies_with_the_reason() {
        let (state, stdout) = run_remote_hook_script_capture(
            &serde_json::json!({
                "session_id": "session-1",
                "tool_name": "run_shell_command",
                "tool_input": {"command": "rm -rf build"},
            }),
            Some("BeforeTool"),
            Some(&serde_json::json!({"decision": "deny", "reason": "Too dangerous"})),
            "gemini",
        );

        assert_eq!(state["status"], "waiting_for_approval");

        let output: serde_json::Value =
            serde_json::from_str(&stdout).expect("gemini hook output is JSON");
        assert_eq!(
            output,
            serde_json::json!({"decision": {"behavior": "deny", "message": "Too dangerous"}})
        );
    }

    #[cfg(unix)]
    #[test]
    fn remote_pre_tool_use_stays_non_blocking_for_other_agents() {
        // Only Gemini uses `PreToolUse` as a permission gate; every other agent keeps the plain
        // `running_tool` state without waiting and without printing a hook output.
        let (state, stdout) = run_remote_hook_script_capture(
            &serde_json::json!({
                "session_id": "session-1",
                "tool_name": "Bash",
                "tool_input": {"command": "ls"},
            }),
            Some("preToolUse"),
            Some(&serde_json::json!({"decision": "allow"})),
            "copilot",
        );

        assert_eq!(state["status"], "running_tool");
        assert_eq!(state["tool"], "Bash");
        assert!(stdout.is_empty(), "unexpected hook output: {stdout}");
    }
}
