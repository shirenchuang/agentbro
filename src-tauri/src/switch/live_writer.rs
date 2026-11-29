use anyhow::{bail, Context};
use serde_json::{Map, Value};
use std::io::ErrorKind;
use std::path::{Path, PathBuf};

use crate::agents::opencode_config;

use super::app_type::SwitchAppType;
use super::db::SwitchDatabase;
use super::providers::{self, SwitchProvider};

pub fn write_provider_to_agent_config(provider: &SwitchProvider) -> anyhow::Result<()> {
    let app_type: SwitchAppType = provider
        .app_type
        .parse()
        .map_err(|e: String| anyhow::anyhow!(e))?;
    match app_type {
        SwitchAppType::Claude => write_claude_config(provider),
        SwitchAppType::Codex => write_codex_config(provider),
        SwitchAppType::Gemini => write_gemini_config(provider),
        SwitchAppType::OpenCode => {
            write_opencode_config_at(provider, &crate::skills::agent_paths::opencode_config_dir())
        }
        SwitchAppType::Hermes => write_hermes_config(provider),
    }
}

fn home() -> anyhow::Result<std::path::PathBuf> {
    dirs::home_dir().ok_or_else(|| anyhow::anyhow!("home directory not found"))
}

fn read_json_file(path: &std::path::Path) -> Value {
    if path.exists() {
        std::fs::read_to_string(path)
            .ok()
            .and_then(|t| serde_json::from_str(&t).ok())
            .unwrap_or(Value::Object(Default::default()))
    } else {
        Value::Object(Default::default())
    }
}

fn write_json_file(path: &std::path::Path, value: &Value) -> anyhow::Result<()> {
    if let Some(parent) = path.parent() {
        std::fs::create_dir_all(parent)?;
    }
    std::fs::write(path, serde_json::to_string_pretty(value)?)?;
    Ok(())
}

fn write_claude_config(provider: &SwitchProvider) -> anyhow::Result<()> {
    let config_path = home()?.join(".claude").join("settings.json");
    let mut config = read_json_file(&config_path);

    if let Some(obj) = config.as_object_mut() {
        if let Some(sc) = provider.settings_config.as_object() {
            if let Some(env) = sc.get("env") {
                obj.insert("env".into(), env.clone());
            }
            if let Some(api_key) = sc.get("primaryApiKey") {
                obj.insert("primaryApiKey".into(), api_key.clone());
            }
            if let Some(base_url) = sc.get("baseUrl") {
                if let Some(env_obj) = obj
                    .entry("env")
                    .or_insert_with(|| Value::Object(Default::default()))
                    .as_object_mut()
                {
                    env_obj.insert("ANTHROPIC_BASE_URL".into(), base_url.clone());
                }
            }
        }
    }

    write_json_file(&config_path, &config)
}

fn write_codex_config(provider: &SwitchProvider) -> anyhow::Result<()> {
    let codex_dir = home()?.join(".codex");
    std::fs::create_dir_all(&codex_dir)?;

    if let Some(sc) = provider.settings_config.as_object() {
        // Write auth.json
        if sc.contains_key("primaryApiKey") || sc.contains_key("apiKey") {
            let auth_path = codex_dir.join("auth.json");
            let mut auth = read_json_file(&auth_path);
            if let Some(obj) = auth.as_object_mut() {
                if let Some(key) = sc.get("primaryApiKey").or(sc.get("apiKey")) {
                    obj.insert("api_key".into(), key.clone());
                }
            }
            write_json_file(&auth_path, &auth)?;
        }

        // Write env to config.toml-compatible env vars
        if let Some(base_url) = sc.get("baseUrl") {
            let config_path = codex_dir.join("config.toml");
            let mut content = if config_path.exists() {
                std::fs::read_to_string(&config_path)?
            } else {
                String::new()
            };
            let base_url_str = base_url.as_str().unwrap_or("");
            if !base_url_str.is_empty() {
                if content.contains("OPENAI_BASE_URL") {
                    let lines: Vec<String> = content
                        .lines()
                        .map(|l| {
                            if l.trim_start().starts_with("OPENAI_BASE_URL") {
                                format!("OPENAI_BASE_URL = \"{}\"", base_url_str)
                            } else {
                                l.to_string()
                            }
                        })
                        .collect();
                    content = lines.join("\n");
                } else {
                    if !content.is_empty() && !content.ends_with('\n') {
                        content.push('\n');
                    }
                    content.push_str(&format!("OPENAI_BASE_URL = \"{}\"\n", base_url_str));
                }
                std::fs::write(&config_path, content)?;
            }
        }
    }
    Ok(())
}

fn write_gemini_config(provider: &SwitchProvider) -> anyhow::Result<()> {
    if let Some(sc) = provider.settings_config.as_object() {
        if let Some(key) = sc.get("primaryApiKey").or(sc.get("apiKey")) {
            if let Some(key_str) = key.as_str() {
                let gemini_dir = home()?.join(".gemini");
                std::fs::create_dir_all(&gemini_dir)?;
                let settings_path = gemini_dir.join("settings.json");
                let mut config = read_json_file(&settings_path);
                if let Some(obj) = config.as_object_mut() {
                    obj.insert("apiKey".into(), Value::String(key_str.to_string()));
                }
                write_json_file(&settings_path, &config)?;
            }
        }
    }
    Ok(())
}

pub fn activate_opencode(db: &SwitchDatabase, id: &str) -> anyhow::Result<()> {
    activate_opencode_at(db, id, &crate::skills::agent_paths::opencode_config_dir())
}

fn activate_opencode_at(db: &SwitchDatabase, id: &str, directory: &Path) -> anyhow::Result<()> {
    let _guard = opencode_config::lock()?;
    db.with_conn(|conn| {
        let tx = conn.unchecked_transaction()?;
        let app = SwitchAppType::OpenCode;
        let provider = providers::get_provider_on(&tx, &app, id)?
            .with_context(|| format!("Provider not found: {id}"))?;
        providers::select_current_on(&tx, &app, id)?;
        let update = prepare_opencode_config(&provider, directory)?;
        let replaced = update.publish()?;
        if let Err(error) = tx.commit() {
            if replaced {
                update.restore().with_context(|| {
                    format!("Could not commit OpenCode provider selection: {error}")
                })?;
            }
            return Err(error.into());
        }
        Ok(())
    })
}

fn write_opencode_config_at(provider: &SwitchProvider, directory: &Path) -> anyhow::Result<()> {
    let _guard = opencode_config::lock()?;
    prepare_opencode_config(provider, directory)?.publish()?;
    Ok(())
}

struct OpenCodeConfigFile {
    path: PathBuf,
    source: Option<String>,
}

impl OpenCodeConfigFile {
    fn read(path: PathBuf) -> anyhow::Result<Self> {
        let source = match std::fs::read_to_string(&path) {
            Ok(source) => Some(source),
            Err(error) if error.kind() == ErrorKind::NotFound => match path.symlink_metadata() {
                Err(stat) if stat.kind() == ErrorKind::NotFound => None,
                _ => return Err(error).with_context(|| format!("Cannot read {}", path.display())),
            },
            Err(error) => {
                return Err(error).with_context(|| format!("Cannot read {}", path.display()))
            }
        };
        Ok(Self { path, source })
    }

    fn settings(&self) -> anyhow::Result<Value> {
        let settings = opencode_config::parse_jsonc(self.source.as_deref().unwrap_or_default())
            .with_context(|| format!("Cannot parse {}", self.path.display()))?;
        if !settings.is_object() {
            bail!(
                "OpenCode settings in {} must be an object",
                self.path.display()
            );
        }
        Ok(settings)
    }

    fn ensure_unchanged(&self) -> anyhow::Result<()> {
        if Self::read(self.path.clone())?.source != self.source {
            bail!(
                "{} changed while switching OpenCode providers. Retry the switch.",
                self.path.display()
            );
        }
        Ok(())
    }
}

struct OpenCodeConfigUpdate {
    target: OpenCodeConfigFile,
    companion: OpenCodeConfigFile,
    updated: String,
}

impl OpenCodeConfigUpdate {
    fn publish(&self) -> anyhow::Result<bool> {
        self.target.ensure_unchanged()?;
        self.companion.ensure_unchanged()?;
        if self.target.source.as_deref() == Some(self.updated.as_str()) {
            return Ok(false);
        }
        opencode_config::replace(&self.target.path, self.updated.as_bytes())
            .with_context(|| format!("Cannot write {}", self.target.path.display()))?;
        Ok(true)
    }

    fn restore(&self) -> anyhow::Result<()> {
        if OpenCodeConfigFile::read(self.target.path.clone())?
            .source
            .as_deref()
            != Some(self.updated.as_str())
        {
            bail!(
                "{} changed while rolling back OpenCode provider selection",
                self.target.path.display()
            );
        }
        match &self.target.source {
            Some(source) => opencode_config::replace(&self.target.path, source.as_bytes()),
            None => Ok(std::fs::remove_file(&self.target.path)?),
        }
    }
}

fn prepare_opencode_config(
    provider: &SwitchProvider,
    directory: &Path,
) -> anyhow::Result<OpenCodeConfigUpdate> {
    let json = OpenCodeConfigFile::read(directory.join("opencode.json"))?;
    let jsonc = OpenCodeConfigFile::read(directory.join("opencode.jsonc"))?;
    let (target, companion) = if jsonc.source.is_some() {
        (jsonc, json)
    } else {
        (json, jsonc)
    };
    let original = target.settings()?;
    let inherited = companion.settings()?;
    let mut updated = original.clone();
    update_opencode_settings(provider, &mut updated, &inherited)
        .with_context(|| format!("Invalid provider settings in {}", target.path.display()))?;
    let updated = opencode_config::update_jsonc(
        target.source.as_deref().unwrap_or_default(),
        &original,
        &updated,
    )
    .with_context(|| format!("Cannot update {}", target.path.display()))?;
    Ok(OpenCodeConfigUpdate {
        target,
        companion,
        updated,
    })
}

fn update_opencode_settings(
    provider: &SwitchProvider,
    config: &mut Value,
    inherited: &Value,
) -> anyhow::Result<()> {
    let sc = provider.settings_config.as_object();
    let env = sc
        .and_then(|settings| settings.get("env"))
        .and_then(Value::as_object);
    let meta = provider.meta.as_object();
    let provider_id = opencode_provider_id(provider, sc, meta);
    let provider_name = non_empty_string(
        sc.and_then(|settings| settings.get("displayName"))
            .or_else(|| meta.and_then(|settings| settings.get("displayName"))),
    )
    .map(str::to_string)
    .unwrap_or_else(|| provider.name.clone());

    let api_key = first_string_value(&[
        sc.and_then(|settings| settings.get("primaryApiKey")),
        sc.and_then(|settings| settings.get("apiKey")),
        env.and_then(|settings| settings.get("ANTHROPIC_AUTH_TOKEN")),
        env.and_then(|settings| settings.get("ANTHROPIC_API_KEY")),
        env.and_then(|settings| settings.get("OPENAI_API_KEY")),
    ]);
    let base_url = first_string_value(&[
        sc.and_then(|settings| settings.get("baseUrl")),
        sc.and_then(|settings| settings.get("baseURL")),
        env.and_then(|settings| settings.get("ANTHROPIC_BASE_URL")),
        env.and_then(|settings| settings.get("OPENAI_BASE_URL")),
        env.and_then(|settings| settings.get("OPENAI_API_BASE")),
    ]);
    let default_model = first_string_value(&[
        sc.and_then(|settings| settings.get("model")),
        sc.and_then(|settings| settings.get("defaultModel")),
        env.and_then(|settings| settings.get("ANTHROPIC_MODEL")),
        env.and_then(|settings| settings.get("ANTHROPIC_DEFAULT_SONNET_MODEL")),
        env.and_then(|settings| settings.get("ANTHROPIC_DEFAULT_OPUS_MODEL")),
    ]);
    let small_model = first_string_value(&[
        sc.and_then(|settings| settings.get("smallModel")),
        sc.and_then(|settings| settings.get("small_model")),
        env.and_then(|settings| settings.get("ANTHROPIC_DEFAULT_HAIKU_MODEL")),
    ]);

    for settings in [&*config, inherited] {
        optional_object(settings.get("provider"), "provider")?;
        optional_object(settings.get("providers"), "providers")?;
    }
    let modern = config.get("providers").is_some() || inherited.get("providers").is_some();
    let (providers_key, package_key, default_package, settings_key) = if modern {
        (
            "providers",
            "package",
            "@opencode/ai/providers/openai-compatible",
            "settings",
        )
    } else {
        ("provider", "npm", "@ai-sdk/openai-compatible", "options")
    };

    let inherited_provider = optional_object(inherited.get(providers_key), providers_key)?
        .and_then(|providers| providers.get(&provider_id));
    let inherited_entry = optional_object(inherited_provider, "inherited provider")?;
    let root = config
        .as_object_mut()
        .context("OpenCode config must be an object")?;
    let providers = open_code_object(root, providers_key)?;
    let entry = open_code_object(providers, &provider_id)?;
    if inherited_entry.is_none_or(|entry| !entry.contains_key(package_key)) {
        entry
            .entry(package_key)
            .or_insert_with(|| Value::String(default_package.to_owned()));
    }
    entry.insert("name".into(), Value::String(provider_name));
    optional_object(
        inherited_entry.and_then(|entry| entry.get(settings_key)),
        settings_key,
    )?;
    let local_settings = optional_object(entry.get(settings_key), settings_key)?;
    if api_key.is_some() || base_url.is_some() || local_settings.is_some() {
        let settings = open_code_object(entry, settings_key)?;
        if let Some(value) = api_key {
            settings.insert("apiKey".into(), Value::String(value));
        }
        if let Some(value) = base_url {
            settings.insert("baseURL".into(), Value::String(value));
        }
    }
    let inherited_models = optional_object(
        inherited_entry.and_then(|entry| entry.get("models")),
        "models",
    )?;
    optional_object(entry.get("models"), "models")?;
    for model in [default_model.as_deref(), small_model.as_deref()]
        .into_iter()
        .flatten()
        .filter_map(|value| opencode_model_key(value, &provider_id))
    {
        if inherited_models.is_some_and(|models| models.contains_key(&model)) {
            continue;
        }
        open_code_object(entry, "models")?
            .entry(model.clone())
            .or_insert_with(|| serde_json::json!({"name": model}));
    }

    if let Some(value) = default_model.and_then(|value| opencode_model_ref(&value, &provider_id)) {
        root.insert("model".into(), Value::String(value));
    }
    if let Some(value) = small_model.and_then(|value| opencode_model_ref(&value, &provider_id)) {
        root.insert("small_model".into(), Value::String(value));
    }

    Ok(())
}

fn open_code_object<'a>(
    object: &'a mut Map<String, Value>,
    key: &str,
) -> anyhow::Result<&'a mut Map<String, Value>> {
    object
        .entry(key)
        .or_insert_with(|| Value::Object(Map::new()))
        .as_object_mut()
        .with_context(|| format!("OpenCode {key} must be an object"))
}

fn optional_object<'a>(
    value: Option<&'a Value>,
    key: &str,
) -> anyhow::Result<Option<&'a Map<String, Value>>> {
    value
        .map(|value| {
            value
                .as_object()
                .with_context(|| format!("OpenCode {key} must be an object"))
        })
        .transpose()
}

fn write_hermes_config(_provider: &SwitchProvider) -> anyhow::Result<()> {
    // Hermes config varies by version; stub for now
    Ok(())
}

fn opencode_provider_id(
    provider: &SwitchProvider,
    sc: Option<&Map<String, Value>>,
    meta: Option<&Map<String, Value>>,
) -> String {
    let raw = first_string_value(&[
        sc.and_then(|settings| settings.get("opencodeProviderId")),
        sc.and_then(|settings| settings.get("providerId")),
        sc.and_then(|settings| settings.get("provider")),
        meta.and_then(|settings| settings.get("opencodeProviderId")),
        meta.and_then(|settings| settings.get("providerId")),
    ])
    .unwrap_or_else(|| provider.id.clone());
    sanitize_opencode_id(&raw)
}

fn first_string_value(values: &[Option<&Value>]) -> Option<String> {
    values
        .iter()
        .find_map(|value| non_empty_string(*value).map(str::to_string))
}

fn non_empty_string(value: Option<&Value>) -> Option<&str> {
    value
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|value| !value.is_empty())
}

fn sanitize_opencode_id(value: &str) -> String {
    let sanitized = value
        .trim()
        .chars()
        .map(|ch| {
            if ch.is_ascii_alphanumeric() || ch == '-' || ch == '_' {
                ch.to_ascii_lowercase()
            } else {
                '-'
            }
        })
        .collect::<String>()
        .trim_matches('-')
        .to_string();
    if sanitized.is_empty() {
        "agentbro-provider".to_string()
    } else {
        sanitized
    }
}

fn opencode_model_key(model: &str, provider_id: &str) -> Option<String> {
    let trimmed = model.trim();
    if trimmed.is_empty() {
        return None;
    }
    let prefix = format!("{}/", provider_id);
    let key = if let Some(rest) = trimmed.strip_prefix(&prefix) {
        rest
    } else {
        trimmed
            .rsplit_once('/')
            .map(|(_, model)| model)
            .unwrap_or(trimmed)
    };
    let key = key.trim();
    if key.is_empty() {
        None
    } else {
        Some(key.to_string())
    }
}

fn opencode_model_ref(model: &str, provider_id: &str) -> Option<String> {
    let trimmed = model.trim();
    if trimmed.is_empty() {
        return None;
    }
    if trimmed.contains('/') {
        Some(trimmed.to_string())
    } else {
        Some(format!("{}/{}", provider_id, trimmed))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn opencode_provider(settings_config: Value, meta: Value) -> SwitchProvider {
        SwitchProvider {
            id: "VolcEngine AgentPlan".to_string(),
            app_type: "opencode".to_string(),
            name: "VolcEngine AgentPlan".to_string(),
            settings_config,
            website_url: None,
            category: None,
            icon: None,
            icon_color: None,
            meta,
            is_current: false,
            in_failover_queue: false,
            created_at: None,
            sort_index: None,
            notes: None,
        }
    }

    #[test]
    fn opencode_writer_preserves_plugin_and_writes_provider() {
        let dir = std::env::temp_dir().join(format!("agentbro-opencode-{}", uuid::Uuid::new_v4()));
        let config_path = dir.join("opencode.json");
        std::fs::create_dir_all(&dir).unwrap();
        std::fs::write(
            &config_path,
            serde_json::json!({
                "plugin": ["file://C:\\Users\\me\\.config\\opencode\\plugins\\agentbro.js"]
            })
            .to_string(),
        )
        .unwrap();

        let provider = opencode_provider(
            serde_json::json!({
                "env": {
                    "ANTHROPIC_BASE_URL": "https://ark.cn-beijing.volces.com/api/coding",
                    "ANTHROPIC_AUTH_TOKEN": "sk-test",
                    "ANTHROPIC_MODEL": "ark-code-latest",
                    "ANTHROPIC_DEFAULT_HAIKU_MODEL": "ark-code-lite"
                }
            }),
            Value::Object(Map::new()),
        );

        write_opencode_config_at(&provider, &dir).unwrap();

        let config: Value =
            serde_json::from_str(&std::fs::read_to_string(&config_path).unwrap()).unwrap();
        assert_eq!(
            config["plugin"][0],
            "file://C:\\Users\\me\\.config\\opencode\\plugins\\agentbro.js"
        );
        assert_eq!(config["model"], "volcengine-agentplan/ark-code-latest");
        assert_eq!(config["small_model"], "volcengine-agentplan/ark-code-lite");
        assert_eq!(
            config["provider"]["volcengine-agentplan"]["npm"],
            "@ai-sdk/openai-compatible"
        );
        assert_eq!(
            config["provider"]["volcengine-agentplan"]["options"]["baseURL"],
            "https://ark.cn-beijing.volces.com/api/coding"
        );
        assert_eq!(
            config["provider"]["volcengine-agentplan"]["options"]["apiKey"],
            "sk-test"
        );
        assert!(
            config["provider"]["volcengine-agentplan"]["models"]["ark-code-latest"].is_object()
        );
        assert!(config["provider"]["volcengine-agentplan"]["models"]["ark-code-lite"].is_object());

        let _ = std::fs::remove_dir_all(dir);
    }

    #[test]
    fn opencode_writer_updates_the_native_provider_without_losing_options() {
        let fixture =
            crate::skills::installer::TempInstallDir::create_in(&std::env::temp_dir()).unwrap();
        let path = fixture.path().join("opencode.json");
        let before = serde_json::json!({
            "provider": {"fixture":{"options":{"baseURL":"http://127.0.0.1:1"}}},
            "providers": {
                "fixture": {
                    "package": "@opencode/ai/providers/openai-compatible",
                    "settings": {"baseURL":"http://127.0.0.1:2","timeout":1200},
                    "models":{"echo":{"name":"Original","limit":{"context":1024}}}
                },
                "other":{"env":["OTHER_API_KEY"]}
            },
            "plugins":["other-plugin"],
            "mcp":{"servers":{}}
        });
        std::fs::write(&path, before.to_string()).unwrap();
        let provider = opencode_provider(
            serde_json::json!({
                "providerId":"fixture","baseUrl":"http://127.0.0.1:3","model":"echo"
            }),
            Value::Null,
        );
        write_opencode_config_at(&provider, fixture.path()).unwrap();
        let after = read_json_file(&path);
        assert_eq!(
            after["providers"]["fixture"]["settings"]["baseURL"],
            "http://127.0.0.1:3"
        );
        assert_eq!(after["providers"]["fixture"]["settings"]["timeout"], 1200);
        assert_eq!(
            after["providers"]["fixture"]["models"],
            before["providers"]["fixture"]["models"]
        );
        assert_eq!(after["providers"]["other"], before["providers"]["other"]);
        assert_eq!(after["plugins"], before["plugins"]);
        assert_eq!(after["mcp"], before["mcp"]);
    }

    #[test]
    fn opencode_writer_preserves_malformed_settings() {
        let fixture =
            crate::skills::installer::TempInstallDir::create_in(&std::env::temp_dir()).unwrap();
        let path = fixture.path().join("opencode.json");
        let provider = opencode_provider(serde_json::json!({"model":"echo"}), Value::Null);
        for original in [
            r#"{"mcp": {"servers": {} }, "provider":"broken" }"#,
            r#"{"provider": {"unfinished": "#,
        ] {
            std::fs::write(&path, original).unwrap();
            assert!(write_opencode_config_at(&provider, fixture.path()).is_err());
            assert_eq!(std::fs::read_to_string(&path).unwrap(), original);
        }
    }

    #[test]
    fn opencode_writer_preserves_jsonc_comments_and_lower_priority_settings() {
        let fixture =
            crate::skills::installer::TempInstallDir::create_in(&std::env::temp_dir()).unwrap();
        let lower = fixture.path().join("opencode.json");
        let higher = fixture.path().join("opencode.jsonc");
        let lower_source = r#"{"providers":{"fixture":{"package":"custom","settings":{"apiKey":"keep"},"models":{"echo":{"name":"保留"}}}}}"#;
        let higher_source = "\u{feff}{\r\n  // 项目设置\r\n  \"model\": \"old/model\",\r\n  \"mcp\": {\"servers\": {}}, /* 未修改 */\r\n}";
        std::fs::write(&lower, lower_source).unwrap();
        std::fs::write(&higher, higher_source).unwrap();
        let provider = opencode_provider(
            serde_json::json!({"providerId":"fixture","baseUrl":"http://127.0.0.1:3","model":"echo"}),
            Value::Null,
        );
        write_opencode_config_at(&provider, fixture.path()).unwrap();
        let saved = std::fs::read_to_string(&higher).unwrap();
        let parsed = opencode_config::parse_jsonc(&saved).unwrap();
        assert!(saved.contains("// 项目设置") && saved.contains("/* 未修改 */"));
        assert!(saved.starts_with('\u{feff}'));
        assert_eq!(parsed["model"], "fixture/echo");
        assert_eq!(
            parsed["providers"]["fixture"]["settings"]["baseURL"],
            "http://127.0.0.1:3"
        );
        assert!(parsed["providers"]["fixture"].get("package").is_none());
        assert!(parsed["providers"]["fixture"].get("models").is_none());
        assert_eq!(std::fs::read_to_string(&lower).unwrap(), lower_source);
    }

    #[test]
    fn opencode_activation_keeps_selection_on_config_error_and_restores_on_commit_error() {
        let fixture =
            crate::skills::installer::TempInstallDir::create_in(&std::env::temp_dir()).unwrap();
        let path = fixture.path().join("opencode.json");
        let db = SwitchDatabase::open_in_memory().unwrap();
        let app = SwitchAppType::OpenCode;
        let mut original = opencode_provider(serde_json::json!({}), Value::Null);
        original.id = "original".into();
        original.is_current = true;
        providers::create_provider(&db, &original).unwrap();
        let mut next = opencode_provider(serde_json::json!({"model":"echo"}), Value::Null);
        next.id = "next".into();
        providers::create_provider(&db, &next).unwrap();

        std::fs::write(&path, "{ invalid").unwrap();
        assert!(activate_opencode_at(&db, &next.id, fixture.path()).is_err());
        assert_eq!(
            providers::get_current(&db, &app).unwrap().unwrap().id,
            original.id
        );
        assert_eq!(std::fs::read_to_string(&path).unwrap(), "{ invalid");

        let valid = "{ \"model\": \"original/echo\" }";
        std::fs::write(&path, valid).unwrap();
        db.with_conn(|conn| {
            conn.execute_batch(
                "CREATE TABLE allowed_selection (id TEXT PRIMARY KEY);
                 CREATE TABLE activation (id TEXT REFERENCES allowed_selection(id) DEFERRABLE INITIALLY DEFERRED);
                 CREATE TRIGGER activation_test AFTER UPDATE OF is_current ON providers
                 WHEN NEW.is_current = 1 BEGIN INSERT INTO activation VALUES (NEW.id); END;",
            )?;
            Ok(())
        }).unwrap();
        assert!(activate_opencode_at(&db, &next.id, fixture.path()).is_err());
        assert_eq!(std::fs::read_to_string(&path).unwrap(), valid);
        assert_eq!(
            providers::get_current(&db, &app).unwrap().unwrap().id,
            original.id
        );
    }

    #[test]
    #[ignore = "invoked by the native OpenCode fixture runner"]
    fn switch_opencode_provider_for_native_fixture() {
        let endpoint = std::env::var("AGENTBRO_OPENCODE_SWITCH_ENDPOINT").unwrap();
        let db = SwitchDatabase::open_in_memory().unwrap();
        let mut provider = opencode_provider(
            serde_json::json!({"providerId":"fixture","baseUrl":endpoint,"model":"echo"}),
            Value::Null,
        );
        provider.id = "native-fixture".into();
        providers::create_provider(&db, &provider).unwrap();
        activate_opencode(&db, &provider.id).unwrap();
        assert_eq!(
            providers::get_current(&db, &SwitchAppType::OpenCode)
                .unwrap()
                .unwrap()
                .id,
            provider.id
        );
    }

    #[test]
    fn opencode_model_refs_keep_already_qualified_models() {
        assert_eq!(
            opencode_model_ref("openai/gpt-4.1", "agentbro-openai"),
            Some("openai/gpt-4.1".to_string())
        );
        assert_eq!(
            opencode_model_key("openai/gpt-4.1", "agentbro-openai"),
            Some("gpt-4.1".to_string())
        );
    }
}
