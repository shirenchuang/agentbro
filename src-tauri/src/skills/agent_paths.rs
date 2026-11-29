use crate::agents::workbuddy::WorkBuddyEdition;
use std::path::{Path, PathBuf};

pub struct SkillPaths {
    pub skill_dirs: Vec<PathBuf>,
    pub mcp_config: Option<PathBuf>,
    pub settings_file: Option<PathBuf>,
}

fn home() -> PathBuf {
    dirs::home_dir().unwrap_or_else(std::env::temp_dir)
}

pub fn opencode_config_dir() -> PathBuf {
    opencode_config_dir_for(&home())
}

pub fn opencode_config_dir_for(home: &Path) -> PathBuf {
    std::env::var_os("XDG_CONFIG_HOME")
        .map(PathBuf::from)
        .filter(|path| path.is_absolute())
        .unwrap_or_else(|| home.join(".config"))
        .join("opencode")
}

pub fn claude_code_home_for(home: &Path) -> PathBuf {
    if home == crate::skills::v2::fsutil::home() {
        if let Some(configured) = crate::agents::claude_code::configured_config_root() {
            return configured;
        }
    }
    home.join(".claude")
}

const QODER_CONFIG_DIR: &str = "QODER_CONFIG_DIR";

pub fn qoder_cli_home() -> PathBuf {
    qoder_cli_home_for(&home())
}

pub fn qoder_cli_home_for(home: &Path) -> PathBuf {
    if dirs::home_dir().as_deref() == Some(home) {
        let configured = std::env::var_os(QODER_CONFIG_DIR)
            .filter(|value| !value.is_empty())
            .map(PathBuf::from)
            .or_else(qoder_cli_home_from_shell);
        if let Some(path) = configured.filter(|path| path.is_absolute()) {
            return path;
        }
    }
    home.join(".qoder")
}

#[cfg(target_os = "macos")]
fn qoder_cli_home_from_shell() -> Option<PathBuf> {
    static SHELL_ROOT: std::sync::OnceLock<Option<PathBuf>> = std::sync::OnceLock::new();
    SHELL_ROOT
        .get_or_init(|| {
            crate::agents::executable::interactive_login_shell_vars(&[QODER_CONFIG_DIR])
                .into_iter()
                .next()
                .map(|(_, value)| PathBuf::from(value))
        })
        .clone()
}

#[cfg(not(target_os = "macos"))]
fn qoder_cli_home_from_shell() -> Option<PathBuf> {
    None
}

pub fn kimi_code_home() -> PathBuf {
    let h = home();
    kimi_code_home_for(&h)
}

pub fn kimi_code_home_for(home: &Path) -> PathBuf {
    if dirs::home_dir().as_deref() == Some(home) {
        if let Some(value) = std::env::var_os("KIMI_CODE_HOME").filter(|value| !value.is_empty()) {
            return expand_home_with_base(home, &value.to_string_lossy());
        }
    }
    home.join(".kimi-code")
}

pub fn deepseek_harness_home_for(home: &Path) -> PathBuf {
    if dirs::home_dir().as_deref() == Some(home) {
        if let Some(path) = std::env::var("DSH_HOME")
            .ok()
            .map(|value| expand_home_with_base(home, &value))
            .filter(|path| path.is_absolute())
        {
            return path;
        }
    }
    home.join(".dsh")
}

pub fn doubao_user_skills_dir_for(home: &Path) -> PathBuf {
    home.join("Doubao").join("skills")
}

pub fn doubao_builtin_skill_dirs_for(home: &Path) -> Vec<PathBuf> {
    let profiles_root = home
        .join("Library")
        .join("Application Support")
        .join("Doubao");
    let suffix = Path::new(".doubao")
        .join("agent_mode")
        .join("workspace")
        .join(".skills");
    let default_dir = profiles_root.join("Default").join(&suffix);
    let mut dirs = vec![default_dir.clone()];
    let mut discovered = std::fs::read_dir(&profiles_root)
        .ok()
        .into_iter()
        .flatten()
        .filter_map(Result::ok)
        .map(|entry| entry.path().join(&suffix))
        .filter(|path| path != &default_dir && path.is_dir())
        .collect::<Vec<_>>();
    discovered.sort();
    dirs.extend(discovered);
    dedupe_paths(dirs)
}

pub fn doubao_skill_dirs_for(home: &Path) -> Vec<PathBuf> {
    let mut dirs = vec![doubao_user_skills_dir_for(home)];
    dirs.extend(doubao_builtin_skill_dirs_for(home));
    dedupe_paths(dirs)
}

pub fn antigravity_skills_dir_for(home: &Path) -> PathBuf {
    home.join(".gemini/config/skills")
}

pub fn paths_for_agent(agent: &str) -> SkillPaths {
    let h = home();
    if let Some(edition) = WorkBuddyEdition::from_agent_id(agent) {
        let root = h.join(edition.profile_dir());
        return SkillPaths {
            skill_dirs: vec![root.join("skills")],
            mcp_config: None,
            settings_file: Some(root.join("settings.json")),
        };
    }
    match agent {
        "central" | "agentbro" => SkillPaths {
            skill_dirs: central_skill_dirs(),
            mcp_config: None,
            settings_file: None,
        },
        "claude-code" => {
            let root = crate::agents::claude_code::default_config_root();
            let settings = root.join("settings.json");
            SkillPaths {
                skill_dirs: vec![root.join("skills")],
                mcp_config: Some(settings.clone()),
                settings_file: Some(settings),
            }
        }
        "codex" => SkillPaths {
            skill_dirs: vec![
                h.join(".codex").join("skills"),
                h.join(".agents").join("skills"),
            ],
            mcp_config: Some(h.join(".codex").join("config.toml")),
            settings_file: Some(h.join(".codex").join("config.toml")),
        },
        "gemini" | "gemini-cli" => SkillPaths {
            skill_dirs: vec![h.join(".gemini").join("skills")],
            mcp_config: Some(h.join(".gemini").join("settings.json")),
            settings_file: Some(h.join(".gemini").join("settings.json")),
        },
        "cursor" | "cursor-cli" => SkillPaths {
            skill_dirs: vec![
                h.join(".cursor").join("skills"),
                h.join(".cursor").join("rules"),
            ],
            mcp_config: Some(h.join(".cursor").join("mcp.json")),
            settings_file: Some(h.join(".cursor").join("mcp.json")),
        },
        #[cfg(target_os = "macos")]
        crate::agents::gemini_desktop::ID => SkillPaths {
            skill_dirs: vec![antigravity_skills_dir_for(&h)],
            mcp_config: None,
            settings_file: None,
        },
        "antigravity" => SkillPaths {
            skill_dirs: vec![antigravity_skills_dir_for(&h)],
            mcp_config: Some(h.join(".gemini").join("config").join("mcp_config.json")),
            settings_file: Some(h.join(".gemini").join("config").join("hooks.json")),
        },
        "agents" | "cline" | "deep-agents" | "dexto" | "firebender" | "warp" => SkillPaths {
            skill_dirs: vec![h.join(".agents").join("skills")],
            mcp_config: None,
            settings_file: None,
        },
        "opencode" => basic_skill_paths(&h, ".opencode/skills"),
        "qoder" | "qoder-desktop" => basic_skill_paths(&h, ".qoder/skills"),
        "qoder-cli" => {
            let root = qoder_cli_home_for(&h);
            SkillPaths {
                skill_dirs: vec![root.join("skills")],
                mcp_config: None,
                settings_file: Some(root.join("settings.json")),
            }
        }
        "qwen" => basic_skill_paths(&h, ".qwen/skills"),
        "qwenwork-cn" => basic_skill_paths(&h, ".qwenworkcn/skills"),
        "kimi" | "kimi-code-cli" => {
            let kimi_home = kimi_code_home_for(&h);
            SkillPaths {
                skill_dirs: vec![kimi_home.join("skills"), h.join(".agents").join("skills")],
                mcp_config: Some(kimi_home.join("mcp.json")),
                settings_file: None,
            }
        }
        "doubao" => SkillPaths {
            skill_dirs: doubao_skill_dirs_for(&h),
            mcp_config: None,
            settings_file: None,
        },
        "deepseek" => basic_skill_paths(&h, ".deepseek/skills"),
        "deepseek-harness" => basic_skill_paths(&deepseek_harness_home_for(&h), "skills"),
        "droid" | "factory-droid" => basic_skill_paths(&h, ".factory/skills"),
        "stepfun" => basic_skill_paths(&h, ".stepfun/skills"),
        "codebuddy" => basic_skill_paths(&h, ".codebuddy/skills"),
        "codebuddycn" | "codybuddycn" => SkillPaths {
            skill_dirs: vec![
                h.join(".codybuddycn").join("skills"),
                h.join(".codebuddycn").join("skills"),
                h.join(".codebuddy").join("skills"),
            ],
            mcp_config: None,
            settings_file: None,
        },
        "zcode" => SkillPaths {
            skill_dirs: vec![h.join(".zcode").join("skills")],
            mcp_config: Some(h.join(".zcode").join("cli").join("config.json")),
            settings_file: Some(h.join(".zcode").join("cli").join("config.json")),
        },
        "copilot" => basic_skill_paths(&h, ".copilot/skills"),
        "kiro" => basic_skill_paths(&h, ".kiro/skills"),
        "pi" => basic_skill_paths(&h, ".pi/agent/skills"),
        "junie" => basic_skill_paths(&h, ".junie/skills"),
        "windsurf" => SkillPaths {
            skill_dirs: vec![
                h.join(".windsurf").join("skills"),
                h.join(".codeium").join("windsurf").join("skills"),
            ],
            mcp_config: None,
            settings_file: None,
        },
        "augment" => basic_skill_paths(&h, ".augment/skills"),
        "kilocode" => basic_skill_paths(&h, ".kilocode/skills"),
        "ob1" => basic_skill_paths(&h, ".ob1/skills"),
        "amp" => basic_skill_paths(&h, ".amp/skills"),
        "aider" => basic_skill_paths(&h, ".aider/skills"),
        "openclaw" => SkillPaths {
            skill_dirs: openclaw_skill_dirs(&h),
            mcp_config: None,
            settings_file: Some(h.join(".openclaw").join("openclaw.json")),
        },
        "qclaw" => basic_skill_paths(&h, ".qclaw/skills"),
        "easyclaw" => basic_skill_paths(&h, ".easyclaw/skills"),
        "easyclaw-v2" => basic_skill_paths(&h, ".easyclaw-20260322-01/skills"),
        "autoclaw" => basic_skill_paths(&h, ".openclaw-autoclaw/skills"),
        "hermes" => SkillPaths {
            skill_dirs: vec![h.join(".hermes").join("skills")],
            mcp_config: None,
            settings_file: None,
        },
        _ => custom_agent_paths(agent).unwrap_or_else(|| SkillPaths {
            skill_dirs: Vec::new(),
            mcp_config: None,
            settings_file: None,
        }),
    }
}

fn basic_skill_paths(home: &Path, relative: &str) -> SkillPaths {
    SkillPaths {
        skill_dirs: vec![home.join(relative)],
        mcp_config: None,
        settings_file: None,
    }
}

fn openclaw_skill_dirs(home: &Path) -> Vec<PathBuf> {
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

fn openclaw_workspace_dir(home: &Path) -> PathBuf {
    let config_path = home.join(".openclaw").join("openclaw.json");
    let workspace = std::fs::read_to_string(config_path)
        .ok()
        .and_then(|content| serde_json::from_str::<serde_json::Value>(&content).ok())
        .and_then(|json| {
            json.pointer("/agents/defaults/workspace")
                .and_then(|value| value.as_str())
                .map(|value| expand_home_with_base(home, value))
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

fn expand_home_with_base(home: &Path, value: &str) -> PathBuf {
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

pub fn known_agent_ids() -> &'static [&'static str] {
    &[
        "central",
        "claude-code",
        "codex",
        "gemini",
        "gemini-cli",
        "gemini-desktop",
        "cursor",
        "cursor-cli",
        "hermes",
        "opencode",
        "qoder",
        "qoder-cli",
        "qoder-desktop",
        "copilot",
        "agents",
        "antigravity",
        "qwen",
        "qwenwork-cn",
        "kimi",
        "doubao",
        "deepseek",
        "deepseek-harness",
        "droid",
        "stepfun",
        "codebuddy",
        "codebuddycn",
        "codybuddycn",
        "workbuddy",
        "workbuddy-ai",
        "zcode",
        "kiro",
        "pi",
        "factory-droid",
        "junie",
        "windsurf",
        "augment",
        "kilocode",
        "ob1",
        "amp",
        "aider",
        "openclaw",
        "qclaw",
        "easyclaw",
        "easyclaw-v2",
        "autoclaw",
    ]
}

pub fn agentbro_skills_dir() -> PathBuf {
    central_skills_dir()
}

pub fn central_skills_dir() -> PathBuf {
    home().join(".agents").join("skills")
}

pub fn legacy_agentbro_skills_dir() -> PathBuf {
    home().join(".agentbro").join("skills")
}

pub fn plugin_cache_dir(agent: &str) -> Option<PathBuf> {
    let h = home();
    match agent {
        "claude-code" => {
            Some(crate::agents::claude_code::default_config_root().join("plugins/cache"))
        }
        "codex" => Some(h.join(".codex").join("plugins").join("cache")),
        "kimi" | "kimi-code-cli" => Some(kimi_code_home_for(&h).join("plugins").join("managed")),
        "workbuddy" | "workbuddy-ai" => WorkBuddyEdition::from_agent_id(agent)
            .map(|edition| h.join(edition.profile_dir()).join("plugins")),
        "zcode" => Some(h.join(".zcode").join("cli").join("plugins").join("cache")),
        "antigravity" => Some(h.join(".gemini").join("config").join("plugins")),
        _ => custom_agent_plugin_dir(agent),
    }
}

pub fn central_skill_dirs() -> Vec<PathBuf> {
    vec![central_skills_dir(), legacy_agentbro_skills_dir()]
}

pub fn agentbro_metadata_path() -> PathBuf {
    home().join(".agentbro").join("metadata.json")
}

fn custom_agent_paths(agent: &str) -> Option<SkillPaths> {
    let entry = custom_agent_entry(agent)?;
    let skill_dir = custom_agent_path(&entry, &["globalSkillsDir", "global_skills_dir"])?;
    let config_dir = custom_agent_path(&entry, &["configDir", "config_dir"]);
    let settings_file = custom_agent_path(&entry, &["settingsFile", "settings_file"])
        .or_else(|| config_dir.as_ref().map(|dir| dir.join("settings.json")));
    let mcp_config =
        custom_agent_path(&entry, &["mcpConfig", "mcp_config"]).or_else(|| settings_file.clone());

    Some(SkillPaths {
        skill_dirs: vec![skill_dir],
        mcp_config,
        settings_file,
    })
}

fn custom_agent_plugin_dir(agent: &str) -> Option<PathBuf> {
    let entry = custom_agent_entry(agent)?;
    custom_agent_path(&entry, &["pluginDir", "plugin_dir"]).or_else(|| {
        custom_agent_path(&entry, &["configDir", "config_dir"])
            .map(|dir| dir.join("plugins").join("cache"))
    })
}

fn custom_agent_entry(agent: &str) -> Option<serde_json::Value> {
    let content = std::fs::read_to_string(agentbro_metadata_path()).ok()?;
    let json: serde_json::Value = serde_json::from_str(&content).ok()?;
    let custom_agents = json
        .get("customAgents")
        .or_else(|| json.get("custom_agents"))?
        .as_array()?;

    custom_agents.iter().find_map(|entry| {
        let id = entry.get("id")?.as_str()?;
        if id != agent {
            return None;
        }
        Some(entry.clone())
    })
}

fn custom_agent_path(entry: &serde_json::Value, keys: &[&str]) -> Option<PathBuf> {
    keys.iter()
        .find_map(|key| entry.get(*key)?.as_str())
        .filter(|value| !value.trim().is_empty())
        .map(expand_home)
}

fn expand_home(path: &str) -> PathBuf {
    if let Some(rest) = path.strip_prefix("~/") {
        if let Some(home) = dirs::home_dir() {
            return home.join(rest);
        }
    }
    #[cfg(target_os = "windows")]
    if let Some(rest) = path.strip_prefix("~\\") {
        if let Some(home) = dirs::home_dir() {
            return home.join(rest);
        }
    }
    PathBuf::from(path)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn doubao_skill_dirs_keep_the_user_root_first_and_discover_profiles() {
        let home =
            std::env::temp_dir().join(format!("agentbro-doubao-paths-{}", uuid::Uuid::new_v4()));
        let profile_skill_dir = home
            .join("Library/Application Support/Doubao/Profile 1")
            .join(".doubao/agent_mode/workspace/.skills");
        std::fs::create_dir_all(&profile_skill_dir).unwrap();

        assert_eq!(
            doubao_skill_dirs_for(&home),
            vec![
                home.join("Doubao/skills"),
                home.join(
                    "Library/Application Support/Doubao/Default/.doubao/agent_mode/workspace/.skills"
                ),
                profile_skill_dir,
            ]
        );

        std::fs::remove_dir_all(home).unwrap();
    }

    #[cfg(target_os = "windows")]
    #[test]
    fn expands_windows_home_paths_with_base() {
        let home = PathBuf::from(r"C:\Users\agentbro");
        assert_eq!(
            expand_home_with_base(&home, r"~\.openclaw\workspace"),
            home.join(r".openclaw\workspace")
        );
    }

    #[cfg(target_os = "windows")]
    #[test]
    fn expands_custom_agent_windows_home_paths() {
        let expanded = expand_home(r"~\.agentbro\custom-skills");
        assert!(expanded.ends_with(r".agentbro\custom-skills"));
        assert!(!expanded.display().to_string().starts_with('~'));
    }
}
