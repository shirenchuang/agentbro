use std::collections::{HashMap, VecDeque};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Mutex;

use reqwest::Url;
use serde::Serialize;
use serde_json::{json, Map, Value};

use super::app_type::SwitchAppType;
use super::db::SwitchDatabase;
use super::providers::{self, SwitchProvider};

pub(crate) const MAX_LINK_BYTES: usize = 16 * 1024;

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) enum ProviderLinkError {
    InvalidLink,
    UnsupportedResource,
    UnsupportedAgent,
    UnsupportedOptions,
    MissingName,
    InvalidEndpoint,
}

#[derive(PartialEq, Eq)]
struct ProviderLink {
    app_type: SwitchAppType,
    name: String,
    endpoints: Vec<String>,
    api_key: Option<String>,
    homepage: Option<String>,
    model: Option<String>,
    notes: Option<String>,
    icon: Option<String>,
    claude_models: [Option<String>; 3],
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct ProviderLinkPreview {
    id: String,
    #[serde(flatten)]
    details: ProviderLinkDetails,
}

#[derive(Serialize)]
#[serde(
    tag = "status",
    rename_all = "camelCase",
    rename_all_fields = "camelCase"
)]
enum ProviderLinkDetails {
    Ready {
        app_type: String,
        name: String,
        endpoints: Vec<String>,
        has_api_key: bool,
        model: Option<String>,
    },
    Invalid {
        error: ProviderLinkError,
    },
}

struct PendingLink {
    id: String,
    parsed: Result<ProviderLink, ProviderLinkError>,
}

#[derive(Default)]
pub(crate) struct ProviderLinkImports {
    pending: Mutex<VecDeque<PendingLink>>,
    opening_settings: AtomicBool,
}

impl ProviderLinkImports {
    pub(crate) fn enqueue(&self, raw: &str) -> bool {
        if !is_import_scheme(raw) {
            return false;
        }
        let parsed = parse_provider_link(raw);
        let mut pending = self
            .pending
            .lock()
            .unwrap_or_else(|error| error.into_inner());
        if pending.len() < 16 && !pending.iter().any(|link| link.parsed == parsed) {
            pending.push_back(PendingLink {
                id: uuid::Uuid::new_v4().to_string(),
                parsed,
            });
        }
        true
    }

    pub(crate) fn request_settings(&self) -> bool {
        !self.opening_settings.swap(true, Ordering::AcqRel)
    }

    pub(crate) fn settings_opened(&self) {
        self.opening_settings.store(false, Ordering::Release);
    }

    pub(crate) fn preview(&self) -> Option<ProviderLinkPreview> {
        let pending = self
            .pending
            .lock()
            .unwrap_or_else(|error| error.into_inner());
        let link = pending.front()?;
        let details = match &link.parsed {
            Ok(provider) => ProviderLinkDetails::Ready {
                app_type: provider.app_type.as_str().into(),
                name: provider.name.clone(),
                endpoints: provider.endpoints.clone(),
                has_api_key: provider.api_key.is_some(),
                model: provider.model.clone(),
            },
            Err(error) => ProviderLinkDetails::Invalid { error: *error },
        };
        Some(ProviderLinkPreview {
            id: link.id.clone(),
            details,
        })
    }

    pub(crate) fn resolve(
        &self,
        db: &SwitchDatabase,
        id: &str,
        import: bool,
    ) -> Result<Option<&'static str>, String> {
        let mut pending = self
            .pending
            .lock()
            .unwrap_or_else(|error| error.into_inner());
        let link = pending
            .front()
            .filter(|link| link.id == id)
            .ok_or_else(|| "providerLinkExpired".to_string())?;
        let app_type = if import {
            let provider = link
                .parsed
                .as_ref()
                .map_err(|_| "invalidProviderLink".to_string())?;
            provider
                .save(db)
                .map_err(|_| "providerLinkSaveFailed".to_string())?;
            Some(provider.app_type.as_str())
        } else {
            None
        };
        pending.pop_front();
        Ok(app_type)
    }
}

impl ProviderLink {
    fn save(&self, db: &SwitchDatabase) -> anyhow::Result<()> {
        let mut settings = Map::new();
        let mut env = Map::new();
        if let Some(base_url) = self.endpoints.first() {
            settings.insert("baseUrl".into(), json!(base_url));
            if self.app_type == SwitchAppType::Claude {
                env.insert("ANTHROPIC_BASE_URL".into(), json!(base_url));
            }
        }
        if let Some(api_key) = &self.api_key {
            settings.insert("primaryApiKey".into(), json!(api_key));
            if self.app_type == SwitchAppType::Claude {
                env.insert("ANTHROPIC_AUTH_TOKEN".into(), json!(api_key));
            }
        }
        if let Some(model) = &self.model {
            settings.insert("model".into(), json!(model));
            if self.app_type == SwitchAppType::Claude {
                env.insert("ANTHROPIC_MODEL".into(), json!(model));
            }
        }
        if self.app_type == SwitchAppType::Claude {
            for (key, value) in [
                "ANTHROPIC_DEFAULT_HAIKU_MODEL",
                "ANTHROPIC_DEFAULT_SONNET_MODEL",
                "ANTHROPIC_DEFAULT_OPUS_MODEL",
            ]
            .into_iter()
            .zip(&self.claude_models)
            {
                if let Some(value) = value {
                    env.insert(key.into(), json!(value));
                }
            }
        }
        if !env.is_empty() {
            settings.insert("env".into(), Value::Object(env));
        }
        let now = chrono::Utc::now().timestamp();
        let provider = SwitchProvider {
            id: uuid::Uuid::new_v4().to_string(),
            app_type: self.app_type.as_str().into(),
            name: self.name.clone(),
            settings_config: Value::Object(settings),
            website_url: self.homepage.clone(),
            category: None,
            icon: self.icon.clone(),
            icon_color: None,
            meta: json!({}),
            is_current: false,
            in_failover_queue: false,
            created_at: Some(now),
            sort_index: None,
            notes: self.notes.clone(),
        };
        db.with_conn(|conn| {
            let tx = conn.unchecked_transaction()?;
            providers::insert_provider(&tx, &provider)?;
            for endpoint in &self.endpoints {
                tx.execute(
                    "INSERT INTO provider_endpoints (provider_id, app_type, url, added_at) VALUES (?1, ?2, ?3, ?4)",
                    rusqlite::params![provider.id, provider.app_type, endpoint, now],
                )?;
            }
            tx.commit()?;
            Ok(())
        })
    }
}

pub(crate) fn is_import_scheme(raw: &str) -> bool {
    raw.trim().split_once(':').is_some_and(|(scheme, _)| {
        scheme.eq_ignore_ascii_case("agentbro") || scheme.eq_ignore_ascii_case("ccswitch")
    })
}

#[cfg(any(target_os = "windows", test))]
pub(crate) fn launch_link(mut args: impl Iterator<Item = std::ffi::OsString>) -> Option<String> {
    args.next();
    let raw = args.next()?.into_string().ok()?;
    (args.next().is_none() && is_import_scheme(&raw)).then_some(raw)
}

fn parse_provider_link(raw: &str) -> Result<ProviderLink, ProviderLinkError> {
    use ProviderLinkError::*;

    let raw = raw.trim();
    if raw.len() > MAX_LINK_BYTES || raw.contains('#') {
        return Err(InvalidLink);
    }
    let (_, rest) = raw.split_once("://").ok_or(InvalidLink)?;
    let (path, query) = rest.split_once('?').ok_or(InvalidLink)?;
    let (version, route) = path.split_once('/').ok_or(InvalidLink)?;
    if !is_import_scheme(raw) || !version.eq_ignore_ascii_case("v1") || route != "import" {
        return Err(InvalidLink);
    }
    let mut params = HashMap::new();
    for pair in query.split('&').filter(|part| !part.is_empty()) {
        let (key, value) = pair.split_once('=').ok_or(InvalidLink)?;
        if params
            .insert(decode_field(key)?, decode_field(value)?)
            .is_some()
        {
            return Err(InvalidLink);
        }
    }
    match params.get("resource").map(String::as_str) {
        Some("provider") => {}
        Some(_) => return Err(UnsupportedResource),
        None => return Err(InvalidLink),
    }
    let app_type = params
        .get("app")
        .and_then(|app| match app.as_str() {
            "claude-desktop" => Some(SwitchAppType::Claude),
            app => app.parse().ok(),
        })
        .ok_or(UnsupportedAgent)?;
    if ["config", "configUrl", "configFormat", "usageScript"]
        .iter()
        .any(|field| params.get(*field).is_some_and(|value| !value.is_empty()))
    {
        return Err(UnsupportedOptions);
    }
    let mut field = |key| {
        params
            .remove(key)
            .map(|value| value.trim().to_owned())
            .filter(|value| !value.is_empty())
    };
    let name = field("name").ok_or(MissingName)?;
    let endpoint = field("endpoint");
    let legacy_endpoint = field("baseUrl");
    if matches!((&endpoint, &legacy_endpoint), (Some(a), Some(b)) if a != b) {
        return Err(InvalidEndpoint);
    }
    let mut endpoints = Vec::new();
    if let Some(endpoint) = endpoint.or(legacy_endpoint) {
        for value in endpoint.split(',') {
            let value = valid_web_url(value.trim(), true).ok_or(InvalidEndpoint)?;
            if !endpoints.contains(&value) {
                endpoints.push(value);
            }
        }
    }
    let homepage = field("homepage")
        .map(|value| valid_web_url(&value, false).ok_or(InvalidEndpoint))
        .transpose()?;
    let api_key = field("apiKey");
    let icon = field("icon");
    let model = field("model");
    let notes = field("notes");
    let claude_models = [
        field("haikuModel"),
        field("sonnetModel"),
        field("opusModel"),
    ];
    if let Some(format) = field("apiFormat") {
        let native = match app_type {
            SwitchAppType::Claude => "anthropic",
            SwitchAppType::Codex => "openai_responses",
            SwitchAppType::Gemini => "gemini_native",
            SwitchAppType::OpenCode | SwitchAppType::Hermes => "openai_chat",
        };
        if format != native {
            return Err(UnsupportedOptions);
        }
    }
    if name.chars().any(char::is_control)
        || api_key
            .as_deref()
            .is_some_and(|key| key.chars().any(char::is_control))
    {
        return Err(InvalidLink);
    }
    Ok(ProviderLink {
        app_type,
        name,
        endpoints,
        api_key,
        homepage,
        model,
        notes,
        icon,
        claude_models,
    })
}

pub(super) fn valid_web_url(raw: &str, endpoint: bool) -> Option<String> {
    if raw.chars().any(|c| c.is_whitespace() || c.is_control()) || raw.contains(['"', '\\']) {
        return None;
    }
    let url = Url::parse(raw).ok()?;
    (matches!(url.scheme(), "http" | "https")
        && url.host_str().is_some()
        && url.username().is_empty()
        && url.password().is_none()
        && (!endpoint || url.query().is_none() && url.fragment().is_none()))
    .then(|| raw.to_owned())
}

fn decode_field(input: &str) -> Result<String, ProviderLinkError> {
    let mut output = Vec::with_capacity(input.len());
    let mut bytes = input.bytes();
    while let Some(byte) = bytes.next() {
        let decoded = match byte {
            b'+' => b' ',
            b'%' => {
                let mut hex = || {
                    bytes
                        .next()
                        .and_then(|value| char::from(value).to_digit(16))
                };
                let high = hex().ok_or(ProviderLinkError::InvalidLink)?;
                let low = hex().ok_or(ProviderLinkError::InvalidLink)?;
                (high * 16 + low) as u8
            }
            byte => byte,
        };
        output.push(decoded);
    }
    String::from_utf8(output).map_err(|_| ProviderLinkError::InvalidLink)
}

#[cfg(test)]
mod tests {
    use super::*;

    const CLAUDE: &str = "ccswitch://v1/import?resource=provider&app=claude&name=%E5%9B%A2%E9%98%9F+%2B&endpoint=https%3A%2F%2Fexample.com%2Fv1%2Chttp%3A%2F%2F127.0.0.1%3A1234&apiKey=fixture-key&model=fixture-model&sonnetModel=fixture-sonnet&enabled=true";
    const CODEX: &str = "agentbro://v1/import?resource=provider&app=codex&name=Existing&baseUrl=https%3A%2F%2Fexample.com";

    #[test]
    fn recognizes_a_single_launch_argument_and_preserves_other_launches() {
        let parse = |args: &[&str]| launch_link(args.iter().map(std::ffi::OsString::from));
        assert_eq!(parse(&["AgentBro", CLAUDE]).as_deref(), Some(CLAUDE));
        assert_eq!(parse(&["AgentBro"]), None);
        assert_eq!(parse(&["AgentBro", "--updater"]), None);
        assert_eq!(parse(&["AgentBro", CLAUDE, "--updater"]), None);
    }

    #[test]
    fn reviews_pending_urls_and_saves_only_the_confirmed_provider_as_inactive() {
        let db = SwitchDatabase::open_in_memory().unwrap();
        let prior =
            parse_provider_link("agentbro://v1/import?resource=provider&app=claude&name=Prior")
                .unwrap();
        prior.save(&db).unwrap();
        let current = providers::list_providers(&db, &SwitchAppType::Claude).unwrap();
        providers::set_current(&db, &SwitchAppType::Claude, &current[0].id).unwrap();

        let queue = ProviderLinkImports::default();
        assert!(queue.enqueue(CODEX));
        assert!(queue.enqueue(CODEX));
        assert!(queue.enqueue(CLAUDE));
        let first = queue.preview().unwrap();
        let original = serde_json::to_value(&first).unwrap();
        assert_eq!(original["name"], "Existing");
        assert_eq!(original["endpoints"], json!(["https://example.com"]));
        assert_eq!(queue.resolve(&db, &first.id, false).unwrap(), None);
        assert!(providers::list_providers(&db, &SwitchAppType::Codex)
            .unwrap()
            .is_empty());

        let second = queue.preview().unwrap();
        let preview = serde_json::to_value(&second).unwrap();
        assert_eq!(preview["name"], "团队 +");
        assert_eq!(preview["appType"], "claude");
        assert_eq!(preview["hasApiKey"], true);
        assert_eq!(
            preview["endpoints"],
            json!(["https://example.com/v1", "http://127.0.0.1:1234"])
        );
        assert!(!preview.to_string().contains("fixture-key"));
        assert!(queue.resolve(&db, &first.id, true).is_err());
        assert_eq!(
            providers::list_providers(&db, &SwitchAppType::Claude)
                .unwrap()
                .len(),
            1
        );

        assert_eq!(
            queue.resolve(&db, &second.id, true).unwrap(),
            Some("claude")
        );
        assert!(queue.resolve(&db, &second.id, true).is_err());
        assert!(queue.preview().is_none());
        let rows = providers::list_providers(&db, &SwitchAppType::Claude).unwrap();
        assert_eq!(rows.len(), 2);
        assert!(rows
            .iter()
            .any(|provider| provider.name == "Prior" && provider.is_current));
        let imported = rows
            .iter()
            .find(|provider| provider.name == "团队 +")
            .unwrap();
        assert!(!imported.is_current);
        assert_eq!(imported.settings_config["primaryApiKey"], "fixture-key");
        assert_eq!(
            imported.settings_config["baseUrl"],
            "https://example.com/v1"
        );
        assert_eq!(
            imported.settings_config["env"]["ANTHROPIC_DEFAULT_SONNET_MODEL"],
            "fixture-sonnet"
        );
        let endpoints = db
            .with_conn(|conn| {
                Ok(conn.query_row(
                    "SELECT COUNT(*) FROM provider_endpoints WHERE provider_id = ?1",
                    [&imported.id],
                    |row| row.get::<_, u32>(0),
                )?)
            })
            .unwrap();
        assert_eq!(endpoints, 2);
    }

    #[test]
    fn rejects_invalid_inputs_without_returning_raw_fields() {
        use ProviderLinkError::*;
        for (raw, expected) in [
            ("agentbro://v1/IMPORT?resource=provider&app=claude&name=Vendor", InvalidLink),
            ("agentbro://v1/import-extra?resource=provider&app=claude&name=Vendor", InvalidLink),
            ("agentbro://v1/path/../import?resource=provider&app=claude&name=Vendor", InvalidLink),
            ("agentbro://v1/import?resource=provider&app=claude&name=%FF", InvalidLink),
            ("agentbro://v1/import?resource=provider&app=claude&name=%XX", InvalidLink),
            ("agentbro://v1/import?resource=provider&app=claude&name=A&%6Eame=B", InvalidLink),
            ("agentbro://v1/import?resource=mcp", UnsupportedResource),
            ("agentbro://v1/import?resource=provider&app=openclaw&name=Vendor", UnsupportedAgent),
            ("agentbro://v1/import?resource=provider&app=codex&name=Vendor&configUrl=https://example.com", UnsupportedOptions),
            ("agentbro://v1/import?resource=provider&app=claude", MissingName),
            ("agentbro://v1/import?resource=provider&app=claude&name=Vendor&endpoint=ftp://example.com", InvalidEndpoint),
            ("agentbro://v1/import?resource=provider&app=claude&name=Vendor&endpoint=https://name:password@example.com", InvalidEndpoint),
        ] {
            assert_eq!(parse_provider_link(raw).err(), Some(expected));
        }
        let imports = ProviderLinkImports::default();
        assert!(!imports.enqueue("https://example.com"));
        assert!(imports.enqueue(
            "agentbro://v1/import?resource=provider&app=gemini&name=%FF&apiKey=fixture-invalid-key"
        ));
        let invalid = imports.preview().unwrap();
        let data = serde_json::to_value(&invalid).unwrap();
        assert_eq!(data["status"], "invalid");
        assert_eq!(data["error"], "invalidLink");
        assert!(!data.to_string().contains("fixture-invalid-key"));
        let db = SwitchDatabase::open_in_memory().unwrap();
        assert!(imports.resolve(&db, &invalid.id, true).is_err());
        assert!(imports.resolve(&db, &invalid.id, false).is_ok());
        assert!(imports.preview().is_none());
    }
}
