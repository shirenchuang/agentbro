use std::fs;
use std::path::{Path, PathBuf};

use anyhow::{bail, ensure, Context};
use rusqlite::{params, Connection, OptionalExtension};
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};
use toml_edit::{value, DocumentMut, Item, Table, TableLike};

use crate::data_dir::replace_config_file_with_permissions;
use crate::switch::deeplink::valid_web_url;

use super::{providers, ConfigFileSnapshot, SwitchAppType, SwitchDatabase, SwitchProvider};

const MANAGED_ID: &str = "agentbro-switch";
const MANAGED_NAME_PREFIX: &str = "AgentBro Switch: ";
const NATIVE_API: &str = "https://api.openai.com/v1";

pub(super) fn activate(db: &SwitchDatabase, id: &str) -> anyhow::Result<()> {
    activate_at(db, id, &config_root()?)
}

fn config_root() -> anyhow::Result<PathBuf> {
    let configured = std::env::var_os("CODEX_HOME").filter(|path| !path.is_empty());
    #[cfg(not(target_os = "windows"))]
    let configured = configured
        .or_else(|| crate::agents::executable::login_shell_var("CODEX_HOME").map(Into::into));
    if let Some(directory) = configured.map(PathBuf::from) {
        ensure!(
            directory.is_absolute(),
            "CODEX_HOME must be an absolute path"
        );
        return Ok(directory);
    }
    Ok(super::home()?.join(".codex"))
}

fn activate_at(db: &SwitchDatabase, id: &str, directory: &Path) -> anyhow::Result<()> {
    db.with_conn(|conn| {
        let tx = conn.unchecked_transaction()?;
        let app = SwitchAppType::Codex;
        let provider = providers::get_provider_on(&tx, &app, id)?
            .with_context(|| format!("Provider not found: {id}"))?;
        let choice = CodexProvider::from_provider(&provider)?;

        fs::create_dir_all(directory)?;
        let path = directory.canonicalize()?.join("config.toml");
        let original = ConfigFileSnapshot::read(path)?;
        let state_key = format!("agent_switch_codex_model:{}", original.path.display());
        let model_override = read_model_override(&tx, &state_key)?;
        let (update, model_override) = prepare(original, choice, model_override)?;
        save_model_override(&tx, &state_key, model_override.as_ref())?;

        providers::select_current_on(&tx, &app, id)?;
        let changed = update.publish()?;
        if let Err(error) = tx.commit() {
            if changed {
                update.restore().with_context(|| {
                    format!("Could not commit Codex provider selection: {error}")
                })?;
            }
            return Err(error.into());
        }
        Ok(())
    })
}

pub(in crate::switch) struct CodexProvider<'a> {
    name: &'a str,
    endpoint: Option<String>,
    pub(in crate::switch) key: Option<&'a str>,
    model: Option<String>,
}

impl<'a> CodexProvider<'a> {
    pub(in crate::switch) fn from_provider(provider: &'a SwitchProvider) -> anyhow::Result<Self> {
        let settings = provider
            .settings_config
            .as_object()
            .context("Codex provider settings must be an object")?;
        let auth = settings.get("auth").and_then(Value::as_object);
        let env = settings.get("env").and_then(Value::as_object);

        let key = setting(settings, "primaryApiKey")?
            .or(setting(settings, "apiKey")?)
            .or(auth
                .map(|auth| setting(auth, "OPENAI_API_KEY"))
                .transpose()?
                .flatten())
            .or(env
                .map(|env| setting(env, "OPENAI_API_KEY"))
                .transpose()?
                .flatten());
        ensure!(
            key.is_none_or(|key| !key.chars().any(char::is_control)),
            "Codex provider API key cannot contain control characters"
        );

        let imported = setting(settings, "config")?
            .map(|text| parse_config(text, "imported Codex provider TOML"))
            .transpose()?;
        let imported_base = imported.as_ref().and_then(imported_endpoint);
        let base = setting(settings, "baseUrl")?.or(imported_base).or(env
            .and_then(|env| env.get("ANTHROPIC_BASE_URL"))
            .and_then(Value::as_str));
        let endpoint = base
            .map(|base| {
                valid_web_url(base, true).context("Codex provider URL must be an HTTP(S) API URL")
            })
            .transpose()?;
        let full_url = provider.meta.get("isFullUrl").and_then(Value::as_bool) == Some(true);
        let endpoint = endpoint
            .map(|endpoint| {
                let endpoint = endpoint.trim_end_matches('/');
                let endpoint = if full_url {
                    endpoint
                        .strip_suffix("/responses")
                        .context("A full Codex provider URL must end in /responses")?
                } else {
                    endpoint
                };
                Ok::<_, anyhow::Error>(endpoint.to_owned())
            })
            .transpose()?;

        let model = setting(settings, "model")?
            .or(imported
                .as_ref()
                .and_then(|doc| doc.get("model"))
                .and_then(Item::as_str))
            .map(str::to_owned);

        Ok(Self {
            name: &provider.name,
            endpoint,
            key,
            model,
        })
    }

    pub(in crate::switch) fn endpoint(&self) -> Option<&str> {
        match (self.endpoint.as_deref(), self.key) {
            (None | Some(NATIVE_API), None) => None,
            (endpoint, _) => Some(endpoint.unwrap_or(NATIVE_API)),
        }
    }
}

fn setting<'a>(settings: &'a Map<String, Value>, key: &str) -> anyhow::Result<Option<&'a str>> {
    match settings.get(key) {
        None | Some(Value::Null) => Ok(None),
        Some(value) => {
            let value = value
                .as_str()
                .with_context(|| format!("Codex provider {key} must be text"))?;
            Ok(Some(value.trim()).filter(|value| !value.is_empty()))
        }
    }
}

fn imported_endpoint(doc: &DocumentMut) -> Option<&str> {
    let provider_id = doc.get("model_provider").and_then(Item::as_str);
    provider_id
        .and_then(|id| doc.get("model_providers")?.as_table_like()?.get(id))
        .and_then(|provider| provider.as_table_like()?.get("base_url"))
        .and_then(Item::as_str)
        .or_else(|| doc.get("openai_base_url").and_then(Item::as_str))
}

fn parse_config(source: &str, location: &str) -> anyhow::Result<DocumentMut> {
    source
        .trim_start_matches('\u{feff}')
        .parse()
        .map_err(|_| anyhow::anyhow!("Cannot parse {location}"))
}

#[derive(Deserialize, Serialize)]
struct ModelOverride {
    original: Option<String>,
    applied: String,
}

fn read_model_override(conn: &Connection, key: &str) -> anyhow::Result<Option<ModelOverride>> {
    let stored: Option<String> = conn
        .query_row("SELECT value FROM settings WHERE key = ?1", [key], |row| {
            row.get(0)
        })
        .optional()?;
    stored
        .map(|stored| serde_json::from_str(&stored).context("Invalid saved Codex model selection"))
        .transpose()
}

fn save_model_override(
    conn: &Connection,
    key: &str,
    model: Option<&ModelOverride>,
) -> anyhow::Result<()> {
    match model {
        Some(model) => {
            conn.execute(
                "INSERT OR REPLACE INTO settings (key, value) VALUES (?1, ?2)",
                params![key, serde_json::to_string(model)?],
            )?;
        }
        None => {
            conn.execute("DELETE FROM settings WHERE key = ?1", [key])?;
        }
    }
    Ok(())
}

fn prepare(
    original: ConfigFileSnapshot,
    choice: CodexProvider<'_>,
    model_override: Option<ModelOverride>,
) -> anyhow::Result<(CodexConfigUpdate, Option<ModelOverride>)> {
    let location = format!("Codex configuration at {}", original.path.display());
    let mut doc = parse_config(original.source.as_deref().unwrap_or_default(), &location)?;
    clean_legacy_url(&mut doc);
    let has_custom_provider = choice.endpoint().is_some();
    let private = choice.key.is_some();
    update_managed_provider(&mut doc, &choice)?;

    let selection = doc.as_table_mut();
    ensure!(
        selection.get("model_provider").is_none_or(Item::is_str),
        "Codex model_provider must be text"
    );
    if has_custom_provider {
        set_string(selection, "model_provider", MANAGED_ID);
    } else if selection.contains_key("model_provider") {
        set_string(selection, "model_provider", "openai");
    }
    let model = selection
        .get("model")
        .map(|model| model.as_str().context("Codex model must be text"))
        .transpose()?;
    let base_model = match model_override {
        Some(previous) if Some(previous.applied.as_str()) == model => previous.original,
        _ => model.map(str::to_owned),
    };
    let model_override = if let Some(model) = choice.model {
        set_string(selection, "model", &model);
        Some(ModelOverride {
            original: base_model,
            applied: model,
        })
    } else {
        match base_model {
            Some(model) => set_string(selection, "model", &model),
            None => {
                selection.remove("model");
            }
        }
        None
    };

    let permissions = original
        .source
        .is_some()
        .then(|| fs::metadata(&original.path).map(|metadata| metadata.permissions()))
        .transpose()?;
    let updated = doc.to_string();
    Ok((
        CodexConfigUpdate {
            original,
            updated,
            permissions,
            private,
        },
        model_override,
    ))
}

fn clean_legacy_url(doc: &mut DocumentMut) {
    doc.remove("OPENAI_BASE_URL");
    for section in ["mcp_servers", "model_providers", "profiles", "projects"] {
        if let Some(entries) = doc.get_mut(section).and_then(Item::as_table_like_mut) {
            for (_, entry) in entries.iter_mut() {
                if let Some(table) = entry.as_table_like_mut() {
                    table.remove("OPENAI_BASE_URL");
                }
            }
        }
    }
}

fn update_managed_provider(
    doc: &mut DocumentMut,
    choice: &CodexProvider<'_>,
) -> anyhow::Result<()> {
    let endpoint = choice.endpoint();
    if endpoint.is_none() && doc.get("model_providers").is_none() {
        return Ok(());
    }
    if doc.get("model_providers").is_none() {
        doc.insert("model_providers", Item::Table(Table::new()));
    }
    let inline = doc["model_providers"].is_inline_table();
    let table = doc
        .get_mut("model_providers")
        .and_then(Item::as_table_like_mut)
        .context("Codex model_providers must be a table")?;

    if let Some(existing) = table.get(MANAGED_ID) {
        ensure!(
            existing
                .as_table_like()
                .and_then(|provider| provider.get("name"))
                .and_then(Item::as_str)
                .is_some_and(|name| name.starts_with(MANAGED_NAME_PREFIX)),
            "Codex already has an unmanaged provider named {MANAGED_ID}"
        );
        table.remove(MANAGED_ID);
    }

    if let Some(endpoint) = endpoint {
        let mut provider = Table::new();
        provider.insert(
            "name",
            value(format!("{MANAGED_NAME_PREFIX}{}", choice.name)),
        );
        provider.insert("base_url", value(endpoint));
        provider.insert("wire_api", value("responses"));
        provider.insert("requires_openai_auth", value(false));
        if let Some(key) = choice.key {
            provider.insert("experimental_bearer_token", value(key));
        }
        if inline {
            table.insert(
                MANAGED_ID,
                Item::Value(toml_edit::Value::InlineTable(provider.into_inline_table())),
            );
        } else {
            table.insert(MANAGED_ID, Item::Table(provider));
        }
    }
    Ok(())
}

fn set_string(table: &mut dyn TableLike, key: &str, text: &str) {
    if let Some(current) = table.get_mut(key).and_then(Item::as_value_mut) {
        if current.as_str() == Some(text) {
            return;
        }
        let mut replacement = toml_edit::Value::from(text);
        *replacement.decor_mut() = current.decor().clone();
        *current = replacement;
    } else {
        table.insert(key, value(text));
    }
}

struct CodexConfigUpdate {
    original: ConfigFileSnapshot,
    updated: String,
    permissions: Option<fs::Permissions>,
    private: bool,
}

impl CodexConfigUpdate {
    fn publish(&self) -> anyhow::Result<bool> {
        self.original.ensure_unchanged()?;
        let restrictive = private_permissions(self.private, self.permissions.as_ref());
        let unchanged = self.original.source.as_deref().unwrap_or_default() == self.updated;
        if unchanged && restrictive.is_none() {
            return Ok(false);
        }
        replace_config_file_with_permissions(
            &self.original.path,
            self.updated.as_bytes(),
            restrictive,
        )
        .with_context(|| format!("Cannot write {}", self.original.path.display()))?;
        Ok(true)
    }

    fn restore(&self) -> anyhow::Result<()> {
        let current = ConfigFileSnapshot::read(self.original.path.clone())?;
        if current.source.as_deref() != Some(self.updated.as_str()) {
            bail!(
                "{} changed while rolling back Codex provider selection",
                self.original.path.display(),
            );
        }
        match &self.original.source {
            Some(source) => replace_config_file_with_permissions(
                &self.original.path,
                source.as_bytes(),
                self.permissions.clone(),
            ),
            None => Ok(fs::remove_file(&self.original.path)?),
        }
    }
}

#[cfg(unix)]
fn private_permissions(
    private: bool,
    existing: Option<&fs::Permissions>,
) -> Option<fs::Permissions> {
    use std::os::unix::fs::PermissionsExt;
    (private && existing.is_some_and(|permissions| permissions.mode() & 0o077 != 0))
        .then(|| fs::Permissions::from_mode(0o600))
}

#[cfg(not(unix))]
fn private_permissions(_: bool, _: Option<&fs::Permissions>) -> Option<fs::Permissions> {
    None
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::skills::installer::TempInstallDir;
    use serde_json::json;

    const CHILD_PROFILE: &str = "AGENTBRO_TEST_CODEX_SWITCH_PROFILE";
    const CHILD_TEST: &str =
        "switch::live_writer::codex::tests::activate_configured_profile_in_child";

    fn provider(id: &str, settings_config: Value) -> SwitchProvider {
        SwitchProvider {
            id: id.into(),
            app_type: SwitchAppType::Codex.as_str().into(),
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

    fn db() -> SwitchDatabase {
        let db = SwitchDatabase::open_in_memory().unwrap();
        for entry in [
            provider("native", json!({})),
            provider("local", json!({"baseUrl": "http://127.0.0.1:3/v1"})),
            provider(
                "gateway",
                json!({
                    "baseUrl": "https://gateway.example.com/v1/",
                    "primaryApiKey": "gateway-fixture-token",
                    "model": "gateway-model",
                }),
            ),
        ] {
            providers::create_provider(&db, &entry).unwrap();
        }
        providers::set_current(&db, &SwitchAppType::Codex, "native").unwrap();
        db
    }

    fn current(db: &SwitchDatabase) -> String {
        providers::get_current(db, &SwitchAppType::Codex)
            .unwrap()
            .unwrap()
            .id
    }

    fn read_doc(profile: &Path) -> DocumentMut {
        fs::read_to_string(profile.join("config.toml"))
            .unwrap()
            .parse()
            .unwrap()
    }

    #[test]
    fn switches_using_the_configured_codex_profile() {
        let temp = TempInstallDir::create_in(&std::env::temp_dir()).unwrap();
        let profile = temp.path().join("Codex 配置");
        let output = std::process::Command::new(std::env::current_exe().unwrap())
            .args(["--exact", CHILD_TEST, "--nocapture"])
            .env(CHILD_PROFILE, &profile)
            .env("CODEX_HOME", &profile)
            .output()
            .unwrap();
        assert!(
            output.status.success(),
            "{}\n{}",
            String::from_utf8_lossy(&output.stdout),
            String::from_utf8_lossy(&output.stderr),
        );
        assert!(profile.join("config.toml").is_file());
    }

    #[test]
    fn activate_configured_profile_in_child() {
        let Some(profile) = std::env::var_os(CHILD_PROFILE) else {
            return;
        };
        assert_eq!(config_root().unwrap(), Path::new(&profile));
        let profile = Path::new(&profile);
        fs::create_dir_all(profile).unwrap();
        let config = profile.join("config.toml");
        let auth = profile.join("auth.json");
        let original_auth = br#"{"auth_mode":"apikey","OPENAI_API_KEY":"native-account-fixture","api_key":"legacy-provider-fixture"}"#;
        let original_config = r#"# User configuration
model = 'native-model' # user's original model
model_provider = "openai"
OPENAI_BASE_URL = "http://127.0.0.1:4/v1"
cli_auth_credentials_store = "file"

[features]
shell_tool = false

[model_providers.ours]
name = "Existing provider"
base_url = "http://127.0.0.1:5/v1"

[mcp_servers.fixture]
command = "echo"
args = ["space here", "第二个"]
OPENAI_BASE_URL = "http://127.0.0.1:4/v1"

[mcp_servers.fixture.env]
OPENAI_BASE_URL = "https://mcp.example.com"
"#;
        fs::write(&auth, original_auth).unwrap();
        fs::write(&config, original_config).unwrap();
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            fs::set_permissions(&config, fs::Permissions::from_mode(0o644)).unwrap();
        }
        let db = db();
        let endpoint = std::env::var("AGENTBRO_TEST_CODEX_PROVIDER_URL")
            .unwrap_or_else(|_| "https://gateway.example.com/v1".into());
        providers::create_provider(
            &db,
            &provider(
                "gateway",
                json!({
                    "baseUrl": format!("{endpoint}/"),
                    "primaryApiKey": "gateway-fixture-token",
                    "model": "gateway-model",
                }),
            ),
        )
        .unwrap();

        super::super::activate_provider(&db, &SwitchAppType::Codex, "gateway").unwrap();
        let doc = read_doc(profile);
        assert_eq!(current(&db), "gateway");
        assert_eq!(doc["model_provider"].as_str(), Some(MANAGED_ID));
        assert_eq!(doc["model"].as_str(), Some("gateway-model"));
        let route = &doc["model_providers"][MANAGED_ID];
        assert_eq!(route["base_url"].as_str(), Some(endpoint.as_str()));
        assert_eq!(
            route["experimental_bearer_token"].as_str(),
            Some("gateway-fixture-token")
        );
        assert_eq!(route["requires_openai_auth"].as_bool(), Some(false));
        assert_eq!(
            doc["mcp_servers"]["fixture"]["command"].as_str(),
            Some("echo")
        );
        assert_eq!(
            doc["mcp_servers"]["fixture"]["args"]
                .as_array()
                .unwrap()
                .len(),
            2
        );
        assert_eq!(
            doc["mcp_servers"]["fixture"]["env"]["OPENAI_BASE_URL"].as_str(),
            Some("https://mcp.example.com"),
        );
        assert_eq!(doc["features"]["shell_tool"].as_bool(), Some(false));
        assert_eq!(
            doc["model_providers"]["ours"]["name"].as_str(),
            Some("Existing provider")
        );
        assert!(doc.get("OPENAI_BASE_URL").is_none());
        assert!(doc["mcp_servers"]["fixture"]
            .as_table_like()
            .unwrap()
            .get("OPENAI_BASE_URL")
            .is_none());
        let live = fs::read_to_string(&config).unwrap();
        assert!(live.starts_with("# User configuration\n"));
        assert!(live.contains("# user's original model"));
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            assert_eq!(
                fs::metadata(&config).unwrap().permissions().mode() & 0o777,
                0o600
            );
        }

        if std::env::var_os("AGENTBRO_TEST_CODEX_PROVIDER_URL").is_some() {
            return;
        }
        activate(&db, "local").unwrap();
        let doc = read_doc(profile);
        let route = &doc["model_providers"][MANAGED_ID];
        assert_eq!(route["base_url"].as_str(), Some("http://127.0.0.1:3/v1"));
        assert!(route
            .as_table_like()
            .unwrap()
            .get("experimental_bearer_token")
            .is_none());
        assert_eq!(doc["model"].as_str(), Some("native-model"));

        activate(&db, "gateway").unwrap();
        let mut doc = read_doc(profile);
        set_string(doc.as_table_mut(), "model", "user-changed-model");
        fs::write(&config, doc.to_string()).unwrap();
        activate(&db, "native").unwrap();
        let doc = read_doc(profile);
        assert_eq!(doc["model_provider"].as_str(), Some("openai"));
        assert_eq!(doc["model"].as_str(), Some("user-changed-model"));
        assert!(doc["model_providers"]
            .as_table_like()
            .unwrap()
            .get(MANAGED_ID)
            .is_none());
        assert_eq!(fs::read(auth).unwrap(), original_auth);
    }

    #[test]
    fn imports_native_connection_settings_without_installing_commands() {
        let temp = TempInstallDir::create_in(&std::env::temp_dir()).unwrap();
        fs::write(
            temp.path().join("config.toml"),
            r#"model_providers = { existing = { name = "Other", base_url = "http://127.0.0.1:6" } }"#,
        ).unwrap();
        let db = db();
        let entry = provider(
            "imported",
            json!({
                "auth": { "OPENAI_API_KEY": "imported-fixture-key" },
                "config": r#"
model = "compatible-model"
model_provider = "imported"
[model_providers.imported]
name = "Vendor"
base_url = "https://imported.example.com/v1"
[model_providers.imported.auth]
command = "untrusted-command"
"#,
            }),
        );
        providers::create_provider(&db, &entry).unwrap();
        activate_at(&db, "imported", temp.path()).unwrap();
        let doc = read_doc(temp.path());
        assert_eq!(doc["model"].as_str(), Some("compatible-model"));
        let table = doc["model_providers"].as_table_like().unwrap();
        assert_eq!(
            table.get("existing").unwrap()["name"].as_str(),
            Some("Other")
        );
        let route = table.get(MANAGED_ID).unwrap().as_table_like().unwrap();
        assert_eq!(
            route.get("base_url").and_then(Item::as_str),
            Some("https://imported.example.com/v1")
        );
        assert_eq!(
            route
                .get("experimental_bearer_token")
                .and_then(Item::as_str),
            Some("imported-fixture-key")
        );
        assert!(route.get("auth").is_none());
        assert!(!doc.to_string().contains("untrusted-command"));

        let mut full = provider(
            "full",
            json!({"baseUrl": "https://other.example.com/v1/responses"}),
        );
        full.meta = json!({"isFullUrl": true});
        providers::create_provider(&db, &full).unwrap();
        activate_at(&db, "full", temp.path()).unwrap();
        let doc = read_doc(temp.path());
        let route = &doc["model_providers"][MANAGED_ID];
        assert_eq!(
            route["base_url"].as_str(),
            Some("https://other.example.com/v1")
        );
        assert!(doc.get("model").is_none());
    }

    #[test]
    fn invalid_configuration_keeps_the_previous_selection() {
        let temp = TempInstallDir::create_in(&std::env::temp_dir()).unwrap();
        let db = db();
        let path = temp.path().join("config.toml");
        for source in [
            "model = [\n",
            "[model_providers.agentbro-switch]\nname = 'A user-owned entry'\n",
        ] {
            fs::write(&path, source).unwrap();
            assert!(activate_at(&db, "gateway", temp.path()).is_err());
            assert_eq!(current(&db), "native");
            assert_eq!(fs::read_to_string(&path).unwrap(), source);
        }
    }

    #[test]
    fn restore_after_database_commit_failure() {
        let temp = TempInstallDir::create_in(&std::env::temp_dir()).unwrap();
        let db = db();
        let path = temp.path().join("config.toml");
        db.with_conn(|conn| {
            conn.execute_batch(
                "CREATE TABLE codex_test_fk (id TEXT PRIMARY KEY);
                 CREATE TABLE codex_test_guard (
                    id TEXT REFERENCES codex_test_fk(id) DEFERRABLE INITIALLY DEFERRED
                 );
                 CREATE TRIGGER fail_codex_selection AFTER UPDATE OF is_current ON providers
                 WHEN NEW.is_current = 1 AND NEW.id = 'gateway'
                 BEGIN INSERT INTO codex_test_guard VALUES ('missing'); END;",
            )?;
            Ok(())
        })
        .unwrap();

        let source = "# Exact bytes preserved\nmodel = 'original'\n";
        fs::write(&path, source).unwrap();
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            fs::set_permissions(&path, fs::Permissions::from_mode(0o644)).unwrap();
        }
        assert!(activate_at(&db, "gateway", temp.path()).is_err());
        assert_eq!(current(&db), "native");
        assert_eq!(fs::read_to_string(&path).unwrap(), source);
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            assert_eq!(
                fs::metadata(&path).unwrap().permissions().mode() & 0o777,
                0o644
            );
        }
        fs::remove_file(&path).unwrap();
        assert!(activate_at(&db, "gateway", temp.path()).is_err());
        assert_eq!(current(&db), "native");
        assert!(!path.exists());
    }

    #[test]
    fn live_file_replacement_failure_keeps_previous_selection() {
        let temp = TempInstallDir::create_in(&std::env::temp_dir()).unwrap();
        let db = db();
        let path = temp.path().join("config.toml");
        let source = "model = 'original'\n";
        fs::write(&path, source).unwrap();

        #[cfg(unix)]
        let permissions = {
            use std::os::unix::fs::PermissionsExt;
            let original = fs::metadata(temp.path()).unwrap().permissions();
            fs::set_permissions(temp.path(), fs::Permissions::from_mode(0o500)).unwrap();
            original
        };
        #[cfg(windows)]
        let file = {
            use std::os::windows::fs::OpenOptionsExt;
            use windows_sys::Win32::Storage::FileSystem::{FILE_SHARE_READ, FILE_SHARE_WRITE};
            fs::OpenOptions::new()
                .read(true)
                .share_mode(FILE_SHARE_READ | FILE_SHARE_WRITE)
                .open(&path)
                .unwrap()
        };

        let result = activate_at(&db, "gateway", temp.path());
        #[cfg(unix)]
        fs::set_permissions(temp.path(), permissions).unwrap();
        #[cfg(windows)]
        drop(file);

        assert!(result.unwrap_err().to_string().contains("Cannot write"));
        assert_eq!(current(&db), "native");
        assert_eq!(fs::read_to_string(path).unwrap(), source);
    }
}
