use std::path::Path;

use anyhow::{bail, Context};
use serde_json::{Map, Value};

use crate::agents::claude_code::default_config_root;
use crate::data_dir::replace_config_file;

use super::{providers, ConfigFileSnapshot, SwitchAppType, SwitchDatabase, SwitchProvider};

const CONNECTION_ENV: &[&str] = &[
    "ANTHROPIC_BASE_URL",
    "ANTHROPIC_API_KEY",
    "ANTHROPIC_AUTH_TOKEN",
    "ANTHROPIC_CUSTOM_HEADERS",
    "ANTHROPIC_MODEL",
    "ANTHROPIC_SMALL_FAST_MODEL",
    "ANTHROPIC_DEFAULT_OPUS_MODEL",
    "ANTHROPIC_DEFAULT_SONNET_MODEL",
    "ANTHROPIC_DEFAULT_HAIKU_MODEL",
    "ANTHROPIC_DEFAULT_OPUS_MODEL_NAME",
    "ANTHROPIC_DEFAULT_SONNET_MODEL_NAME",
    "ANTHROPIC_DEFAULT_HAIKU_MODEL_NAME",
    "CLAUDE_CODE_USE_BEDROCK",
    "CLAUDE_CODE_USE_FOUNDRY",
    "CLAUDE_CODE_USE_VERTEX",
    "CLAUDE_CODE_USE_MANTLE",
    "CLAUDE_CODE_USE_ANTHROPIC_AWS",
    "CLAUDE_CODE_USE_ANTHROPIC_GOOGLE_CLOUD",
];

pub(super) fn write_config(provider: &SwitchProvider) -> anyhow::Result<()> {
    prepare(provider, None, &default_config_root())?.publish()?;
    Ok(())
}

pub(crate) fn activate_claude(db: &SwitchDatabase, id: &str) -> anyhow::Result<()> {
    activate_at(db, id, &default_config_root())
}

fn activate_at(db: &SwitchDatabase, id: &str, directory: &Path) -> anyhow::Result<()> {
    db.with_conn(|conn| {
        let tx = conn.unchecked_transaction()?;
        let app = SwitchAppType::Claude;
        let selected = providers::get_provider_on(&tx, &app, id)?
            .with_context(|| format!("Provider not found: {id}"))?;
        let previous = providers::get_current_on(&tx, &app)?;
        let update = prepare(&selected, previous.as_ref(), directory)?;
        providers::select_current_on(&tx, &app, id)?;
        let changed = update.publish()?;
        if let Err(error) = tx.commit() {
            if changed {
                update.restore().with_context(|| {
                    format!("Could not commit Claude provider selection: {error}")
                })?;
            }
            return Err(error.into());
        }
        Ok(())
    })
}

struct ClaudeSettingsUpdate {
    original: ConfigFileSnapshot,
    updated: Option<String>,
}

impl ClaudeSettingsUpdate {
    fn publish(&self) -> anyhow::Result<bool> {
        self.original.ensure_unchanged()?;
        let Some(updated) = &self.updated else {
            return Ok(false);
        };
        replace_config_file(&self.original.path, updated.as_bytes())
            .with_context(|| format!("Cannot write {}", self.original.path.display()))?;
        Ok(true)
    }

    fn restore(&self) -> anyhow::Result<()> {
        let current = ConfigFileSnapshot::read(self.original.path.clone())?;
        if current.source != self.updated {
            bail!(
                "{} changed while rolling back Claude provider selection",
                self.original.path.display()
            );
        }
        match &self.original.source {
            Some(source) => replace_config_file(&self.original.path, source.as_bytes()),
            None => Ok(std::fs::remove_file(&self.original.path)?),
        }
    }
}

fn prepare(
    provider: &SwitchProvider,
    previous: Option<&SwitchProvider>,
    directory: &Path,
) -> anyhow::Result<ClaudeSettingsUpdate> {
    let original = ConfigFileSnapshot::read(directory.join("settings.json"))?;
    let before: Value = match original.source.as_deref() {
        Some(source) => serde_json::from_str(source.trim_start_matches('\u{feff}'))
            .with_context(|| format!("Cannot parse {}", original.path.display()))?,
        None => Value::Object(Map::new()),
    };
    let mut after = before.clone();
    update_settings(provider, previous, &mut after)
        .with_context(|| format!("Cannot update {}", original.path.display()))?;
    let updated = if after == before {
        None
    } else {
        Some(serde_json::to_string_pretty(&after)?)
    };
    Ok(ClaudeSettingsUpdate { original, updated })
}

fn update_settings(
    provider: &SwitchProvider,
    previous: Option<&SwitchProvider>,
    config: &mut Value,
) -> anyhow::Result<()> {
    let config = config
        .as_object_mut()
        .context("Claude settings must be an object")?;
    let selected = provider
        .settings_config
        .as_object()
        .context("Claude provider settings must be an object")?;
    let previous_environment = previous
        .and_then(|provider| provider.settings_config.get("env"))
        .and_then(Value::as_object);

    let existing = config.remove("env");
    let had_environment = existing.is_some();
    let mut environment = match existing {
        Some(Value::Object(environment)) => environment,
        Some(_) => bail!("Claude settings env must be an object"),
        None => Map::new(),
    };
    for key in CONNECTION_ENV {
        environment.remove(*key);
    }
    if let Some(previous_environment) = previous_environment {
        for (key, value) in previous_environment {
            if environment.get(key) == Some(value) {
                environment.remove(key);
            }
        }
    }
    if let Some(env) = selected.get("env") {
        environment.extend(
            env.as_object()
                .context("Claude provider env must be an object")?
                .clone(),
        );
    }
    if let Some(base_url) = provider_setting(selected, "baseUrl")? {
        environment.insert("ANTHROPIC_BASE_URL".into(), base_url.into());
    }
    if had_environment || !environment.is_empty() {
        config.insert("env".into(), Value::Object(environment));
    }
    config.remove("primaryApiKey");
    if let Some(key) = provider_setting(selected, "primaryApiKey")? {
        config.insert("primaryApiKey".into(), key.into());
    }
    Ok(())
}

fn provider_setting<'a>(
    settings: &'a Map<String, Value>,
    name: &str,
) -> anyhow::Result<Option<&'a str>> {
    match settings.get(name) {
        None | Some(Value::Null) => Ok(None),
        Some(value) => {
            let value = value
                .as_str()
                .with_context(|| format!("Claude provider {name} must be text"))?;
            Ok((!value.trim().is_empty()).then_some(value))
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::skills::installer::TempInstallDir;
    use serde_json::json;

    const CHILD_PROFILE: &str = "AGENTBRO_TEST_CLAUDE_SWITCH_PROFILE";
    const CHILD_TEST: &str =
        "switch::live_writer::claude::tests::activate_configured_profile_in_child";

    fn provider(id: &str, settings_config: Value) -> SwitchProvider {
        SwitchProvider {
            id: id.into(),
            app_type: SwitchAppType::Claude.as_str().into(),
            name: id.into(),
            settings_config,
            website_url: None,
            category: None,
            icon: None,
            icon_color: None,
            meta: json!({}),
            is_current: false,
            in_failover_queue: false,
            created_at: None,
            sort_index: None,
            notes: None,
        }
    }

    fn providers_to_switch() -> SwitchDatabase {
        let db = SwitchDatabase::open_in_memory().unwrap();
        providers::create_provider(&db, &provider("previous", json!({}))).unwrap();
        providers::create_provider(
            &db,
            &provider("next", json!({ "baseUrl": "https://new.example.com" })),
        )
        .unwrap();
        providers::set_current(&db, &SwitchAppType::Claude, "previous").unwrap();
        db
    }

    fn current(db: &SwitchDatabase) -> String {
        providers::get_current(db, &SwitchAppType::Claude)
            .unwrap()
            .unwrap()
            .id
    }

    #[test]
    fn switches_using_the_configured_claude_profile() {
        let temp = TempInstallDir::create_in(&std::env::temp_dir()).unwrap();
        let profile = temp.path().join("Claude 配置");
        let home = temp.path().join("home");
        let default_path = home.join(".claude/settings.json");
        std::fs::create_dir_all(default_path.parent().unwrap()).unwrap();
        std::fs::create_dir(&profile).unwrap();
        let untouched = b"{\"env\":{\"USER_SETTING\":\"default-profile\"}}";
        std::fs::write(&default_path, untouched).unwrap();

        let output = std::process::Command::new(std::env::current_exe().unwrap())
            .args(["--exact", CHILD_TEST, "--nocapture"])
            .env(CHILD_PROFILE, &profile)
            .env("CLAUDE_CONFIG_DIR", &profile)
            .env("HOME", &home)
            .env("USERPROFILE", &home)
            .output()
            .unwrap();
        assert!(
            output.status.success(),
            "{}\n{}",
            String::from_utf8_lossy(&output.stdout),
            String::from_utf8_lossy(&output.stderr),
        );
        assert_eq!(std::fs::read(default_path).unwrap(), untouched);
    }

    #[test]
    fn activate_configured_profile_in_child() {
        let Some(profile) = std::env::var_os(CHILD_PROFILE) else {
            return;
        };
        assert_eq!(default_config_root(), Path::new(&profile));
        let path = Path::new(&profile).join("settings.json");
        let original = json!({
            "env": {
                "HTTPS_PROXY": "http://127.0.0.1:8080",
                "USER_SETTING": "keep",
                "CLAUDE_CODE_USE_POWERSHELL_TOOL": "1",
                "ANTHROPIC_AUTH_TOKEN": "old-local-token",
                "ANTHROPIC_CUSTOM_HEADERS": "Authorization: old-local-header"
            },
            "hooks": { "PostToolUse": [] },
            "permissions": { "deny": ["Read(.env)"] },
            "model": "user-model",
            "primaryApiKey": "old-local-key"
        });
        std::fs::write(&path, format!("\u{feff}{}", original)).unwrap();
        let db = SwitchDatabase::open_in_memory().unwrap();
        for entry in [
            provider(
                "bedrock",
                json!({
                    "env": {
                        "CLAUDE_CODE_USE_BEDROCK": "1",
                        "AWS_ACCESS_KEY_ID": "fixture-access-id",
                        "AWS_SECRET_ACCESS_KEY": "fixture-secret",
                        "AWS_REGION": "us-west-2",
                        "ANTHROPIC_BASE_URL": "https://bedrock.example.com",
                        "ANTHROPIC_DEFAULT_SONNET_MODEL": "first-model"
                    },
                    "primaryApiKey": "fixture-first-key"
                }),
            ),
            provider(
                "gateway",
                json!({
                    "baseUrl": "https://gateway.example.com",
                    "env": { "ANTHROPIC_API_KEY": "fixture-second-key" }
                }),
            ),
        ] {
            providers::create_provider(&db, &entry).unwrap();
        }

        activate_claude(&db, "bedrock").unwrap();
        assert_eq!(current(&db), "bedrock");
        let mut live: Value = serde_json::from_slice(&std::fs::read(&path).unwrap()).unwrap();
        assert_eq!(live["env"]["CLAUDE_CODE_USE_BEDROCK"], "1");
        assert_eq!(live["env"]["AWS_REGION"], "us-west-2");
        assert_eq!(live["primaryApiKey"], "fixture-first-key");
        assert!(live["env"].get("ANTHROPIC_CUSTOM_HEADERS").is_none());
        assert!(live["env"].get("ANTHROPIC_AUTH_TOKEN").is_none());
        live["env"]["AWS_REGION"] = json!("manually-selected-region");
        std::fs::write(&path, live.to_string()).unwrap();

        activate_claude(&db, "gateway").unwrap();
        assert_eq!(current(&db), "gateway");
        let live: Value = serde_json::from_slice(&std::fs::read(path).unwrap()).unwrap();
        assert_eq!(
            live["env"],
            json!({
                "HTTPS_PROXY": "http://127.0.0.1:8080",
                "USER_SETTING": "keep",
                "CLAUDE_CODE_USE_POWERSHELL_TOOL": "1",
                "AWS_REGION": "manually-selected-region",
                "ANTHROPIC_BASE_URL": "https://gateway.example.com",
                "ANTHROPIC_API_KEY": "fixture-second-key"
            })
        );
        assert_eq!(live["hooks"], original["hooks"]);
        assert_eq!(live["permissions"], original["permissions"]);
        assert_eq!(live["model"], original["model"]);
        assert!(live.get("primaryApiKey").is_none());
    }

    #[test]
    fn rejects_existing_malformed_settings_in_place() {
        let temp = TempInstallDir::create_in(&std::env::temp_dir()).unwrap();
        let path = temp.path().join("settings.json");
        let db = providers_to_switch();

        for invalid in ["", r#"{"env": "#, "[]", r#"{"env":[]}"#] {
            std::fs::write(&path, invalid).unwrap();
            assert!(activate_at(&db, "next", temp.path()).is_err());
            assert_eq!(std::fs::read_to_string(&path).unwrap(), invalid);
            assert_eq!(current(&db), "previous");
        }
    }

    #[test]
    fn keeps_the_previous_selection_when_live_replacement_fails() {
        let temp = TempInstallDir::create_in(&std::env::temp_dir()).unwrap();
        let path = temp.path().join("settings.json");
        let settings = b"{\"env\":{\"ANTHROPIC_BASE_URL\":\"https://old.example.com\"}}";
        std::fs::write(&path, settings).unwrap();
        let db = providers_to_switch();

        #[cfg(unix)]
        let permissions = {
            use std::os::unix::fs::PermissionsExt;
            let original = std::fs::metadata(temp.path()).unwrap().permissions();
            std::fs::set_permissions(temp.path(), std::fs::Permissions::from_mode(0o500)).unwrap();
            original
        };
        #[cfg(windows)]
        let file = {
            use std::os::windows::fs::OpenOptionsExt;
            use windows_sys::Win32::Storage::FileSystem::{FILE_SHARE_READ, FILE_SHARE_WRITE};
            std::fs::OpenOptions::new()
                .read(true)
                .share_mode(FILE_SHARE_READ | FILE_SHARE_WRITE)
                .open(&path)
                .unwrap()
        };

        let result = activate_at(&db, "next", temp.path());
        #[cfg(unix)]
        std::fs::set_permissions(temp.path(), permissions).unwrap();
        #[cfg(windows)]
        drop(file);

        assert!(result.unwrap_err().to_string().contains("Cannot write"));
        assert_eq!(current(&db), "previous");
        assert_eq!(std::fs::read(path).unwrap(), settings);
    }

    #[test]
    fn restores_the_live_file_if_the_selection_cannot_commit() {
        for original in [Some(" \n{ \"env\": {\"USER_SETTING\":\"keep\"} }\n"), None] {
            let temp = TempInstallDir::create_in(&std::env::temp_dir()).unwrap();
            let path = temp.path().join("settings.json");
            if let Some(source) = original {
                std::fs::write(&path, source).unwrap();
            }
            let db = providers_to_switch();
            db.with_conn(|conn| {
                conn.execute_batch(
                    "CREATE TABLE fixture_parent (id INTEGER PRIMARY KEY);
                     CREATE TABLE fixture_child (id INTEGER REFERENCES fixture_parent(id) DEFERRABLE INITIALLY DEFERRED);
                     CREATE TRIGGER reject_test_selection AFTER UPDATE OF is_current ON providers
                     WHEN NEW.id = 'next' AND NEW.is_current = 1
                     BEGIN INSERT INTO fixture_child (id) VALUES (1); END;",
                )?;
                Ok(())
            }).unwrap();
            let error = activate_at(&db, "next", temp.path()).unwrap_err();
            assert!(error.to_string().contains("FOREIGN KEY"));
            assert_eq!(current(&db), "previous");
            match original {
                Some(source) => assert_eq!(std::fs::read_to_string(&path).unwrap(), source),
                None => assert!(!path.exists()),
            }
        }
    }
}
