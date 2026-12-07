//! Agent display metadata + skill-dir resolution for Skill Manager v2.
//!
//! Reuses the existing `agent_paths` resolver for on-disk locations and layers
//! a stable display-name + icon-key mapping on top.

use crate::agents::workbuddy::WorkBuddyEdition;
use crate::skills::{agent_paths, registry};
use serde::{Deserialize, Serialize};
use std::path::{Path, PathBuf};

pub(super) const SKILL_CLEANUP_DIRECTORY_CHANGED: &str = "SKILL_AGENT_CLEANUP_DIRECTORY_CHANGED";

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AgentSkillDirectory {
    pub path: String,
    pub resolved_path: Option<String>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AgentSkillCleanupReview {
    pub agent_id: String,
    pub directories: Vec<AgentSkillDirectory>,
}

impl AgentSkillDirectory {
    fn resolve(path: PathBuf) -> Self {
        let resolved_path = path
            .canonicalize()
            .ok()
            .filter(|path| path.is_dir())
            .map(|path| path.to_string_lossy().into_owned());
        Self {
            path: path.to_string_lossy().into_owned(),
            resolved_path,
        }
    }

    fn shares_directory(&self, other: &Self) -> bool {
        match (&self.resolved_path, &other.resolved_path) {
            (Some(left), Some(right)) => left == right,
            _ => self.path == other.path,
        }
    }

    pub(super) fn contains_entry(&self, path: &Path) -> bool {
        let Some(parent) = path.parent() else {
            return false;
        };
        match (&self.resolved_path, parent.canonicalize()) {
            (Some(root), Ok(parent)) => parent.starts_with(root),
            (None, Err(error)) if error.kind() == std::io::ErrorKind::NotFound => {
                parent == Path::new(&self.path)
            }
            _ => false,
        }
    }
}

pub fn owned_skill_directories(home: &Path, agent_id: &str) -> Vec<AgentSkillDirectory> {
    agent_owned_skill_dirs(home, agent_id)
        .into_iter()
        .map(AgentSkillDirectory::resolve)
        .collect()
}

pub(crate) fn verify_skill_cleanup_review(
    home: &Path,
    review: &AgentSkillCleanupReview,
) -> Result<(), String> {
    let current = owned_skill_directories(home, &review.agent_id);
    if current != review.directories {
        return Err(SKILL_CLEANUP_DIRECTORY_CHANGED.to_string());
    }
    let shared = managed_agent_ids()
        .into_iter()
        .chain(
            agent_paths::known_agent_ids()
                .iter()
                .map(|id| (*id).to_string()),
        )
        .filter(|id| id != &review.agent_id)
        .any(|id| {
            owned_skill_directories(home, &id).iter().any(|other| {
                current
                    .iter()
                    .any(|directory| directory.shares_directory(other))
            })
        });
    if shared {
        return Err(SKILL_CLEANUP_DIRECTORY_CHANGED.to_string());
    }
    Ok(())
}

pub struct AgentMeta {
    pub id: &'static str,
    pub display_name: &'static str,
    pub icon_key: &'static str,
}

pub fn display_name(id: &str) -> String {
    table()
        .iter()
        .find(|m| m.id == id)
        .map(|m| m.display_name.to_string())
        .or_else(|| {
            registry::list_custom_agents()
                .into_iter()
                .find(|agent| agent.id == id && agent.is_enabled)
                .map(|agent| agent.display_name)
        })
        .unwrap_or_else(|| humanize(id))
}

pub fn icon_key(id: &str) -> String {
    table()
        .iter()
        .find(|m| m.id == id)
        .map(|m| m.icon_key.to_string())
        .or_else(|| {
            registry::list_custom_agents()
                .into_iter()
                .find(|agent| agent.id == id && agent.is_enabled)
                .and_then(|agent| agent.icon_name)
        })
        .unwrap_or_else(|| id.to_string())
}

/// Agents that can be managed targets, in canonical display order.
pub fn managed_agent_ids() -> Vec<String> {
    let mut ids = vec![
        "agents",
        "claude-code",
        "codex",
        "gemini",
        "gemini-desktop",
        "antigravity",
        "cursor",
        "opencode",
        "openclaw",
        "qclaw",
        "easyclaw",
        "easyclaw-v2",
        "autoclaw",
        "copilot",
        "qwen",
        "qwenwork-cn",
        "qoder-desktop",
        "qoder",
        "qoder-cli",
        "kimi",
        "doubao",
        "deepseek",
        "deepseek-harness",
        "workbuddy",
        "workbuddy-ai",
        "zcode",
        "windsurf",
        "augment",
        "kilocode",
        "aider",
        "amp",
        "kiro",
        "hermes",
    ]
    .into_iter()
    .map(ToString::to_string)
    .collect::<Vec<_>>();

    for agent in registry::list_custom_agents() {
        if agent.is_enabled && !ids.iter().any(|id| id == &agent.id) {
            ids.push(agent.id);
        }
    }

    ids
}

/// Real coding agents shown in Agent management views. The shared `.agents`
/// skill directory is scanned as an import source, but is not an agent.
pub fn visible_agent_ids() -> Vec<String> {
    managed_agent_ids()
        .into_iter()
        .filter(|id| id != "agents")
        .collect()
}

fn table() -> &'static [AgentMeta] {
    &[
        AgentMeta {
            id: "agents",
            display_name: ".agents",
            icon_key: "agents",
        },
        AgentMeta {
            id: "claude-code",
            display_name: "Claude Code",
            icon_key: "claude-code",
        },
        AgentMeta {
            id: "codex",
            display_name: "Codex",
            icon_key: "codex",
        },
        AgentMeta {
            id: "gemini",
            display_name: "Gemini CLI",
            icon_key: "gemini",
        },
        AgentMeta {
            id: "gemini-desktop",
            display_name: "Gemini Desktop",
            icon_key: "gemini",
        },
        AgentMeta {
            id: "antigravity",
            display_name: "Antigravity",
            icon_key: "antigravity",
        },
        AgentMeta {
            id: "cursor",
            display_name: "Cursor",
            icon_key: "cursor",
        },
        AgentMeta {
            id: "opencode",
            display_name: "OpenCode",
            icon_key: "opencode",
        },
        AgentMeta {
            id: "openclaw",
            display_name: "OpenClaw",
            icon_key: "openclaw",
        },
        AgentMeta {
            id: "qclaw",
            display_name: "QClaw",
            icon_key: "qclaw",
        },
        AgentMeta {
            id: "easyclaw",
            display_name: "EasyClaw",
            icon_key: "easyclaw",
        },
        AgentMeta {
            id: "easyclaw-v2",
            display_name: "EasyClaw V2",
            icon_key: "easyclaw",
        },
        AgentMeta {
            id: "autoclaw",
            display_name: "AutoClaw",
            icon_key: "autoclaw",
        },
        AgentMeta {
            id: "copilot",
            display_name: "Copilot",
            icon_key: "copilot",
        },
        AgentMeta {
            id: "qwen",
            display_name: "Qwen",
            icon_key: "qwen",
        },
        AgentMeta {
            id: "qwenwork-cn",
            display_name: "千问办公 (QwenWork)",
            icon_key: "qwen",
        },
        AgentMeta {
            id: "qoder-desktop",
            display_name: "Qoder Desktop",
            icon_key: "qoder",
        },
        AgentMeta {
            id: "qoder",
            display_name: "Qoder IDE",
            icon_key: "qoder",
        },
        AgentMeta {
            id: "qoder-cli",
            display_name: "Qoder CLI",
            icon_key: "qoder",
        },
        AgentMeta {
            id: "kimi",
            display_name: "Kimi Code",
            icon_key: "kimi",
        },
        AgentMeta {
            id: "doubao",
            display_name: "Doubao",
            icon_key: "doubao",
        },
        AgentMeta {
            id: "deepseek",
            display_name: "DeepSeek",
            icon_key: "deepseek",
        },
        AgentMeta {
            id: "deepseek-harness",
            display_name: "DeepSeek Harness",
            icon_key: "deepseek",
        },
        AgentMeta {
            id: "workbuddy",
            display_name: "WorkBuddy",
            icon_key: "workbuddy",
        },
        AgentMeta {
            id: "workbuddy-ai",
            display_name: "WorkBuddy AI",
            icon_key: "workbuddy",
        },
        AgentMeta {
            id: "zcode",
            display_name: "ZCode",
            icon_key: "zcode",
        },
        AgentMeta {
            id: "windsurf",
            display_name: "Windsurf",
            icon_key: "windsurf",
        },
        AgentMeta {
            id: "augment",
            display_name: "Augment",
            icon_key: "augment",
        },
        AgentMeta {
            id: "kilocode",
            display_name: "Kilo Code",
            icon_key: "kilocode",
        },
        AgentMeta {
            id: "aider",
            display_name: "Aider",
            icon_key: "aider",
        },
        AgentMeta {
            id: "amp",
            display_name: "Amp",
            icon_key: "amp",
        },
        AgentMeta {
            id: "kiro",
            display_name: "Kiro",
            icon_key: "kiro",
        },
        AgentMeta {
            id: "hermes",
            display_name: "Hermes",
            icon_key: "hermes",
        },
    ]
}

fn humanize(id: &str) -> String {
    id.split(['-', '_'])
        .map(|w| {
            let mut c = w.chars();
            match c.next() {
                Some(first) => first.to_uppercase().collect::<String>() + c.as_str(),
                None => String::new(),
            }
        })
        .collect::<Vec<_>>()
        .join(" ")
}

pub(super) fn skill_target_owner(agent: &str) -> &str {
    if cfg!(target_os = "macos") && agent == crate::agents::gemini_desktop::ID {
        "antigravity"
    } else {
        agent
    }
}

/// Resolve the primary skills directory for an agent under a given home.
pub fn agent_skills_dir(home: &std::path::Path, agent: &str) -> Option<PathBuf> {
    // Use the existing resolver by temporarily relying on its home() helper.
    // agent_paths uses dirs::home_dir(), so we pass-through; for tests we set
    // HOME env. To support a custom home we replicate the minimal mapping here.
    let rel = match skill_target_owner(agent) {
        "openclaw" => return Some(openclaw_workspace_dir(home).join("skills")),
        "agents" => ".agents/skills",
        "claude-code" => return Some(agent_paths::claude_code_home_for(home).join("skills")),
        "codex" => ".codex/skills",
        "gemini" => ".gemini/skills",
        "antigravity" => return Some(agent_paths::antigravity_skills_dir_for(home)),
        "cursor" => ".cursor/skills",
        "opencode" => ".opencode/skills",
        "qclaw" => ".qclaw/skills",
        "easyclaw" => ".easyclaw/skills",
        "easyclaw-v2" => ".easyclaw-20260322-01/skills",
        "autoclaw" => ".openclaw-autoclaw/skills",
        "copilot" => ".copilot/skills",
        "qwen" => ".qwen/skills",
        "qwenwork-cn" => ".qwenworkcn/skills",
        "qoder" | "qoder-desktop" => ".qoder/skills",
        "qoder-cli" => return Some(agent_paths::qoder_cli_home_for(home).join("skills")),
        "kimi" => return Some(agent_paths::kimi_code_home_for(home).join("skills")),
        "doubao" => return Some(agent_paths::doubao_user_skills_dir_for(home)),
        "deepseek" => ".deepseek/skills",
        "deepseek-harness" => {
            return Some(agent_paths::deepseek_harness_home_for(home).join("skills"))
        }
        "workbuddy" | "workbuddy-ai" => {
            return Some(
                home.join(WorkBuddyEdition::from_agent_id(agent)?.profile_dir())
                    .join("skills"),
            )
        }
        "zcode" => ".zcode/skills",
        "windsurf" => ".windsurf/skills",
        "augment" => ".augment/skills",
        "kilocode" => ".kilocode/skills",
        "aider" => ".aider/skills",
        "amp" => ".amp/skills",
        "kiro" => ".kiro/skills",
        "hermes" => ".hermes/skills",
        _ => {
            return agent_paths::paths_for_agent(agent)
                .skill_dirs
                .first()
                .cloned()
        }
    };
    Some(home.join(rel))
}

/// Resolve every skill root OpenClaw can load from local filesystem sources,
/// ordered from highest precedence to lowest.
pub fn agent_skill_dirs(home: &Path, agent: &str) -> Vec<PathBuf> {
    if agent == "doubao" {
        return agent_paths::doubao_skill_dirs_for(home);
    }
    if agent != "openclaw" {
        let mut dirs = if table().iter().all(|m| m.id != agent) {
            agent_paths::paths_for_agent(agent).skill_dirs
        } else {
            agent_skills_dir(home, agent).into_iter().collect()
        };
        if inherits_shared_agents_skills(agent) {
            dirs.push(home.join(".agents").join("skills"));
        }
        return dedupe_paths(dirs);
    }
    let workspace = openclaw_workspace_dir(home);
    let mut dirs = vec![
        workspace.join("skills"),
        workspace.join(".agents").join("skills"),
        home.join(".agents").join("skills"),
        home.join(".openclaw").join("skills"),
        home.join(".openclaw").join("plugin-skills"),
    ];
    dirs.extend(openclaw_bundled_skill_dirs());
    dedupe_paths(dirs)
}

pub fn inherits_shared_agents_skills(agent: &str) -> bool {
    matches!(
        agent,
        "codex" | "deepseek-harness" | "kimi" | "openclaw" | "zcode"
    )
}

pub fn agent_owned_skill_dirs(home: &Path, agent: &str) -> Vec<PathBuf> {
    if agent == "doubao" {
        return vec![agent_paths::doubao_user_skills_dir_for(home)];
    }
    if agent == "agents" {
        return vec![home.join(".agents").join("skills")];
    }
    if agent == "openclaw" {
        return vec![
            openclaw_workspace_dir(home).join("skills"),
            home.join(".openclaw").join("skills"),
            home.join(".openclaw").join("plugin-skills"),
        ];
    }
    let shared = home.join(".agents").join("skills");
    agent_skill_dirs(home, agent)
        .into_iter()
        .filter(|path| path != &shared)
        .collect()
}

pub fn agent_read_only_skill_dirs(home: &Path, agent: &str) -> Vec<PathBuf> {
    if agent == "doubao" {
        return agent_paths::doubao_builtin_skill_dirs_for(home);
    }
    Vec::new()
}

pub fn is_read_only_agent_skill_path(home: &Path, agent: &str, path: &Path) -> bool {
    agent_read_only_skill_dirs(home, agent)
        .into_iter()
        .any(|root| path.strip_prefix(root).is_ok())
}

/// Runtime status includes the program and Agent-owned residual capabilities;
/// fixture homes keep the broader path-based behavior used by service tests.
pub fn agent_installed(home: &std::path::Path, agent: &str) -> bool {
    // The three Qoder products share their skills and settings on disk.
    if matches!(agent, "qoder" | "qoder-desktop" | "qoder-cli") && is_runtime_home(home) {
        return if agent == "qoder-cli" {
            agent_program_installed(agent)
        } else {
            crate::agents::programs::installed_app_path_for_agent(agent).is_some()
        };
    }

    #[cfg(not(target_os = "windows"))]
    if is_runtime_home(home) && crate::agents::programs::has_program_metadata(agent) {
        if agent_program_installed(agent) {
            return true;
        }
        if agent_owned_skill_dirs(home, agent)
            .into_iter()
            .any(|path| directory_has_valid_skill(&path, agent == "openclaw"))
        {
            return true;
        }
        let paths = agent_paths::paths_for_agent(agent);
        return [paths.settings_file, paths.mcp_config]
            .into_iter()
            .flatten()
            .any(|path| crate::agents::hook_manager::has_agentbro_hooks(&path));
    }

    for dir in agent_skill_dirs(home, agent) {
        if dir.exists() {
            return true;
        }
    }
    let paths = agent_paths::paths_for_agent(agent);
    if paths
        .settings_file
        .as_ref()
        .is_some_and(|path| path.exists())
        || paths.mcp_config.as_ref().is_some_and(|path| path.exists())
        || paths.skill_dirs.first().is_some_and(|path| path.exists())
    {
        return true;
    }

    #[cfg(target_os = "windows")]
    {
        // Check the desktop launcher directly without scanning PATH.
        matches!(
            agent,
            "gemini-desktop" | "qwenwork-cn" | "workbuddy" | "workbuddy-ai"
        ) && is_runtime_home(home)
            && crate::agents::programs::installed_app_path_for_agent(agent).is_some()
    }

    #[cfg(not(target_os = "windows"))]
    false
}

fn directory_has_valid_skill(path: &Path, recursive: bool) -> bool {
    directory_has_valid_skill_inner(path, recursive, 0)
}

fn directory_has_valid_skill_inner(path: &Path, recursive: bool, depth: usize) -> bool {
    if depth > 8 {
        return false;
    }
    std::fs::read_dir(path).ok().is_some_and(|entries| {
        entries.filter_map(Result::ok).any(|entry| {
            let name = entry.file_name().to_string_lossy().to_string();
            if crate::skills::v2::fsutil::is_ignored_entry(&name) || name.starts_with('.') {
                return false;
            }
            let child = entry.path();
            child.is_dir()
                && (crate::skills::v2::fsutil::is_skill_dir(&child)
                    || recursive && directory_has_valid_skill_inner(&child, true, depth + 1))
        })
    })
}

fn agent_program_installed(agent: &str) -> bool {
    use crate::agents::AdapterStatus;

    matches!(
        crate::agents::programs::detected_status_for_agent_program(agent),
        AdapterStatus::Active | AdapterStatus::Installed | AdapterStatus::Available
    )
}

fn is_runtime_home(home: &Path) -> bool {
    same_path(home, &crate::skills::v2::fsutil::home())
}

#[cfg(not(target_os = "windows"))]
fn same_path(a: &Path, b: &Path) -> bool {
    let a = a.canonicalize().unwrap_or_else(|_| a.to_path_buf());
    let b = b.canonicalize().unwrap_or_else(|_| b.to_path_buf());
    a == b
}

#[cfg(target_os = "windows")]
fn same_path(a: &Path, b: &Path) -> bool {
    let a = a.canonicalize().unwrap_or_else(|_| a.to_path_buf());
    let b = b.canonicalize().unwrap_or_else(|_| b.to_path_buf());
    a.to_string_lossy().to_ascii_lowercase() == b.to_string_lossy().to_ascii_lowercase()
}

fn openclaw_workspace_dir(home: &Path) -> PathBuf {
    let config_path = home.join(".openclaw").join("openclaw.json");
    let workspace = std::fs::read_to_string(config_path)
        .ok()
        .and_then(|content| serde_json::from_str::<serde_json::Value>(&content).ok())
        .and_then(|json| {
            json.pointer("/agents/defaults/workspace")
                .and_then(|value| value.as_str())
                .map(|value| expand_home(home, value))
        });
    workspace.unwrap_or_else(|| home.join(".openclaw").join("workspace"))
}

fn openclaw_bundled_skill_dirs() -> Vec<PathBuf> {
    let mut dirs = Vec::new();
    if let Some(exe) = find_in_path("openclaw") {
        if let Ok(real) = exe.canonicalize() {
            if let Some(parent) = real.parent() {
                dirs.push(parent.join("skills"));
            }
        }
    }
    dirs.push(PathBuf::from(
        "/opt/homebrew/lib/node_modules/openclaw/skills",
    ));
    dirs.push(PathBuf::from("/usr/local/lib/node_modules/openclaw/skills"));
    dirs
}

fn find_in_path(binary: &str) -> Option<PathBuf> {
    let path_var = std::env::var_os("PATH")?;
    std::env::split_paths(&path_var)
        .map(|dir| dir.join(binary))
        .find(|candidate| candidate.is_file())
}

fn expand_home(home: &Path, value: &str) -> PathBuf {
    if let Some(rest) = value.strip_prefix("~/") {
        home.join(rest)
    } else if cfg!(target_os = "windows") {
        value
            .strip_prefix("~\\")
            .map(|rest| home.join(rest))
            .unwrap_or_else(|| PathBuf::from(value))
    } else {
        PathBuf::from(value)
    }
}

fn dedupe_paths(paths: Vec<PathBuf>) -> Vec<PathBuf> {
    let mut seen = std::collections::BTreeSet::new();
    paths
        .into_iter()
        .filter(|path| {
            let key = path.display().to_string();
            seen.insert(key)
        })
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn workbuddy_is_visible_and_uses_installed_skills_dir() {
        assert!(visible_agent_ids().iter().any(|id| id == "workbuddy"));
        assert_eq!(display_name("workbuddy"), "WorkBuddy");
        assert_eq!(icon_key("workbuddy"), "workbuddy");

        let home = Path::new("/Users/tester");
        assert_eq!(
            agent_skills_dir(home, "workbuddy"),
            Some(home.join(".workbuddy/skills"))
        );
        assert!(visible_agent_ids().iter().any(|id| id == "workbuddy-ai"));
        assert_eq!(display_name("workbuddy-ai"), "WorkBuddy AI");
        assert_eq!(
            agent_skills_dir(home, "workbuddy-ai"),
            Some(home.join(".workbuddy-ai/skills"))
        );
    }

    #[test]
    fn desktop_agents_use_their_own_skill_roots() {
        let home = Path::new("/Users/tester");
        for (id, path) in [
            ("qwenwork-cn", ".qwenworkcn/skills"),
            ("deepseek-harness", ".dsh/skills"),
        ] {
            assert!(visible_agent_ids().iter().any(|agent| agent == id));
            assert_eq!(agent_owned_skill_dirs(home, id), vec![home.join(path)]);
        }
        assert_eq!(
            agent_skill_dirs(home, "deepseek-harness"),
            vec![home.join(".dsh/skills"), home.join(".agents/skills")]
        );
        assert_eq!(
            agent_skill_dirs(home, "qwen"),
            vec![home.join(".qwen/skills")]
        );
        assert_eq!(
            agent_skill_dirs(home, "deepseek"),
            vec![home.join(".deepseek/skills")]
        );
    }

    #[test]
    fn owned_skill_dirs_include_shared_inventory_root() {
        let home = Path::new("/Users/tester");
        assert_eq!(
            agent_owned_skill_dirs(home, "agents"),
            vec![home.join(".agents/skills")]
        );
        assert_eq!(
            agent_owned_skill_dirs(home, "codex"),
            vec![home.join(".codex/skills")]
        );
        assert!(agent_skill_dirs(home, "codex")
            .iter()
            .any(|path| path == &home.join(".agents/skills")));
        assert!(!agent_owned_skill_dirs(home, "openclaw")
            .iter()
            .any(|path| path == &home.join(".agents/skills")));
    }

    #[test]
    fn shared_agents_skill_consumers_are_explicit() {
        for agent in ["codex", "deepseek-harness", "kimi", "openclaw", "zcode"] {
            assert!(inherits_shared_agents_skills(agent), "{agent}");
        }
        for agent in ["claude-code", "cursor", "gemini", "qwenwork-cn", "agents"] {
            assert!(!inherits_shared_agents_skills(agent), "{agent}");
        }
    }

    #[test]
    fn skill_manifest_alone_is_not_an_installed_capability() {
        let root = std::env::temp_dir().join(format!(
            "agentbro-agent-meta-skills-{}",
            uuid::Uuid::new_v4()
        ));
        std::fs::create_dir_all(&root).unwrap();
        std::fs::write(root.join(".skills-manifest.json"), "{}").unwrap();

        assert!(!directory_has_valid_skill(&root, false));

        let skill = root.join("release-checklist");
        std::fs::create_dir_all(&skill).unwrap();
        std::fs::write(skill.join("SKILL.md"), "# Release checklist").unwrap();
        assert!(directory_has_valid_skill(&root, false));

        std::fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn zcode_is_visible_and_uses_official_skills_dir() {
        assert!(visible_agent_ids().iter().any(|id| id == "zcode"));
        assert_eq!(display_name("zcode"), "ZCode");
        assert_eq!(icon_key("zcode"), "zcode");

        let home = Path::new("/Users/tester");
        assert_eq!(
            agent_skills_dir(home, "zcode"),
            Some(home.join(".zcode/skills"))
        );
    }

    #[test]
    fn antigravity_is_visible_and_uses_official_skills_dir() {
        assert!(visible_agent_ids().iter().any(|id| id == "antigravity"));
        assert_eq!(display_name("antigravity"), "Antigravity");
        assert_eq!(icon_key("antigravity"), "antigravity");

        let home = Path::new("/Users/tester");
        assert_eq!(
            agent_skills_dir(home, "antigravity"),
            Some(home.join(".gemini/config/skills"))
        );
    }

    #[test]
    fn doubao_is_visible_and_separates_user_and_builtin_skills() {
        assert!(visible_agent_ids().iter().any(|id| id == "doubao"));
        assert_eq!(display_name("doubao"), "Doubao");
        assert_eq!(icon_key("doubao"), "doubao");

        let home = Path::new("/Users/tester");
        assert_eq!(
            agent_skills_dir(home, "doubao"),
            Some(home.join("Doubao/skills"))
        );
        assert_eq!(
            agent_owned_skill_dirs(home, "doubao"),
            vec![home.join("Doubao/skills")]
        );
        let builtin = home.join(
            "Library/Application Support/Doubao/Default/.doubao/agent_mode/workspace/.skills",
        );
        assert_eq!(
            agent_skill_dirs(home, "doubao"),
            vec![home.join("Doubao/skills"), builtin.clone()]
        );
        assert!(is_read_only_agent_skill_path(
            home,
            "doubao",
            &builtin.join("browser-task")
        ));
        assert!(!is_read_only_agent_skill_path(
            home,
            "doubao",
            &home.join("Doubao/skills/custom")
        ));
    }

    #[cfg(target_os = "windows")]
    #[test]
    fn windows_same_path_is_case_insensitive() {
        assert!(same_path(
            Path::new(r"C:\Users\AgentBro"),
            Path::new(r"c:\users\agentbro")
        ));
    }
}
