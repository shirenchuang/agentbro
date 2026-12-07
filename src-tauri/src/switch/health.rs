use reqwest::header::{HeaderMap, HeaderName, HeaderValue, AUTHORIZATION};
use reqwest::{Client, Url};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::time::{Duration, Instant};

use super::app_type::SwitchAppType;
use super::db::SwitchDatabase;
use super::deeplink::valid_web_url;
use super::live_writer::{codex::CodexProvider, non_empty_string, opencode_connection};
use super::providers::{self, SwitchProvider};

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct SpeedTestResult {
    pub provider_id: String,
    pub latency_ms: u64,
    pub success: bool,
    pub reachable: Option<bool>,
    pub error: Option<String>,
    pub status_code: Option<u16>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum HealthCheckAvailability {
    Ready,
    NativeAccount,
    MissingEndpoint,
    InvalidConfiguration,
}

impl HealthCheckAvailability {
    fn explanation(self) -> &'static str {
        match self {
            Self::Ready => "",
            Self::NativeAccount => "This provider uses the client's own authentication",
            Self::MissingEndpoint => "No API endpoint configured",
            Self::InvalidConfiguration => "Invalid API endpoint or credential settings",
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ProviderHealth {
    pub provider_id: String,
    pub provider_name: String,
    pub is_current: bool,
    pub has_api_key: bool,
    pub base_url: String,
    pub check_availability: HealthCheckAvailability,
    pub last_test: Option<SpeedTestResult>,
}

#[derive(Clone, Copy)]
enum Api {
    OpenAi,
    Anthropic,
    Gemini,
}

impl Api {
    fn default_base(self) -> Option<&'static str> {
        match self {
            Self::Anthropic => Some("https://api.anthropic.com"),
            Self::Gemini => Some("https://generativelanguage.googleapis.com"),
            Self::OpenAi => None,
        }
    }

    fn models_url(self, mut url: Url, full: bool) -> Option<Url> {
        let path = url.path().trim_end_matches('/');
        let target = if path.ends_with("/models") {
            path.to_owned()
        } else {
            let base = if full {
                match self {
                    Self::OpenAi => path
                        .strip_suffix("/chat/completions")
                        .or_else(|| path.strip_suffix("/responses")),
                    Self::Anthropic => path.strip_suffix("/messages"),
                    Self::Gemini => path.rsplit_once("/models/").map(|(base, _)| base),
                }?
            } else {
                path
            };
            let already_versioned = base
                .rsplit('/')
                .next()
                .is_some_and(|last| matches!(last, "v1" | "v1beta" | "v1alpha"));
            let version = if already_versioned {
                ""
            } else {
                match self {
                    Self::Anthropic => "/v1",
                    Self::Gemini => "/v1beta",
                    Self::OpenAi => "",
                }
            };
            format!("{base}{version}/models")
        };
        url.set_path(&target);
        Some(url)
    }
}

#[derive(Clone, Copy)]
enum Credential<'a> {
    Bearer(&'a str),
    Anthropic(&'a str),
    Gemini(&'a str),
}

impl<'a> Credential<'a> {
    fn value(self) -> &'a str {
        match self {
            Self::Bearer(key) | Self::Anthropic(key) | Self::Gemini(key) => key,
        }
    }

    fn add_header(self, headers: &mut HeaderMap) -> Result<(), HealthCheckAvailability> {
        let (name, value) = match self {
            Self::Bearer(key) => (
                AUTHORIZATION,
                HeaderValue::from_str(&format!("Bearer {key}")),
            ),
            Self::Anthropic(key) => (
                HeaderName::from_static("x-api-key"),
                HeaderValue::from_str(key),
            ),
            Self::Gemini(key) => (
                HeaderName::from_static("x-goog-api-key"),
                HeaderValue::from_str(key),
            ),
        };
        let mut value = value.map_err(|_| HealthCheckAvailability::InvalidConfiguration)?;
        value.set_sensitive(true);
        headers.insert(name, value);
        Ok(())
    }
}

struct Probe {
    display_url: String,
    url: Url,
    headers: HeaderMap,
    has_api_key: bool,
}

impl Probe {
    fn for_provider(
        app: &SwitchAppType,
        provider: &SwitchProvider,
    ) -> Result<Self, HealthCheckAvailability> {
        use HealthCheckAvailability::{InvalidConfiguration, MissingEndpoint, NativeAccount};

        let settings = &provider.settings_config;
        if !settings.is_object() {
            return Err(InvalidConfiguration);
        }
        let top = |key| non_empty_string(settings.get(key));
        let env = |key| non_empty_string(settings.get("env").and_then(|env| env.get(key)));
        let base = top("baseUrl");
        let key = top("primaryApiKey").or_else(|| top("apiKey"));
        let (base, credential, api) = match app {
            SwitchAppType::Codex => {
                let connection =
                    CodexProvider::from_provider(provider).map_err(|_| InvalidConfiguration)?;
                return Self::new(
                    connection.endpoint().ok_or(NativeAccount)?,
                    connection.key.map(Credential::Bearer),
                    Api::OpenAi,
                    false,
                );
            }
            SwitchAppType::Claude => {
                let base = base.or_else(|| env("ANTHROPIC_BASE_URL"));
                let api = match provider.meta.get("apiFormat").and_then(Value::as_str) {
                    Some("openai_chat" | "openai_responses") => Api::OpenAi,
                    Some("gemini_native") => Api::Gemini,
                    _ => Api::Anthropic,
                };
                let credential =
                    env("ANTHROPIC_AUTH_TOKEN")
                        .map(Credential::Bearer)
                        .or_else(|| {
                            let key = env("ANTHROPIC_API_KEY").or(key)?;
                            Some(match api {
                                Api::Anthropic => Credential::Anthropic(key),
                                Api::Gemini => Credential::Gemini(key),
                                Api::OpenAi => Credential::Bearer(key),
                            })
                        });
                (base, credential, api)
            }
            SwitchAppType::Gemini => {
                let compatible = base.is_some_and(|base| {
                    let path = base.trim_end_matches('/');
                    path.ends_with("/openai") || path.ends_with("/chat/completions")
                });
                if compatible {
                    (base, key.map(Credential::Bearer), Api::OpenAi)
                } else {
                    (base, key.map(Credential::Gemini), Api::Gemini)
                }
            }
            SwitchAppType::OpenCode => {
                let (base, key) = opencode_connection(settings);
                (base, key.map(Credential::Bearer), Api::OpenAi)
            }
            SwitchAppType::Hermes => (base, key.map(Credential::Bearer), Api::OpenAi),
        };
        let base = match (base, credential) {
            (Some(base), _) => base,
            (None, None) if api.default_base().is_some() => {
                return Err(NativeAccount);
            }
            (None, _) => api.default_base().ok_or(MissingEndpoint)?,
        };
        let full = provider.meta.get("isFullUrl").and_then(Value::as_bool) == Some(true);
        Self::new(base, credential, api, full)
    }

    fn new(
        base: &str,
        credential: Option<Credential<'_>>,
        api: Api,
        full: bool,
    ) -> Result<Self, HealthCheckAvailability> {
        let validated = valid_web_url(base, true)
            .and_then(|base| Url::parse(&base).ok())
            .ok_or(HealthCheckAvailability::InvalidConfiguration)?;
        let url = api
            .models_url(validated, full)
            .ok_or(HealthCheckAvailability::InvalidConfiguration)?;
        let mut headers = HeaderMap::new();
        if matches!(api, Api::Anthropic) {
            headers.insert("anthropic-version", HeaderValue::from_static("2023-06-01"));
        }
        if let Some(credential) = credential {
            credential.add_header(&mut headers)?;
        }
        Ok(Self {
            display_url: match credential {
                Some(credential) => base.replace(credential.value(), "[redacted]"),
                None => base.into(),
            },
            url,
            headers,
            has_api_key: credential.is_some(),
        })
    }
}

pub fn get_provider_health(
    db: &SwitchDatabase,
    app_type: &SwitchAppType,
) -> anyhow::Result<Vec<ProviderHealth>> {
    Ok(providers::list_providers(db, app_type)?
        .into_iter()
        .map(|provider| {
            let (check_availability, has_api_key, base_url) =
                match Probe::for_provider(app_type, &provider) {
                    Ok(probe) => (
                        HealthCheckAvailability::Ready,
                        probe.has_api_key,
                        probe.display_url,
                    ),
                    Err(availability) => (availability, false, String::new()),
                };
            ProviderHealth {
                provider_id: provider.id,
                provider_name: provider.name,
                is_current: provider.is_current,
                has_api_key,
                base_url,
                check_availability,
                last_test: None,
            }
        })
        .collect())
}

pub async fn speed_test(
    db: &SwitchDatabase,
    app_type: &SwitchAppType,
    provider_id: &str,
) -> anyhow::Result<SpeedTestResult> {
    let provider = providers::get_provider(db, app_type, provider_id)?
        .ok_or_else(|| anyhow::anyhow!("Provider not found"))?;
    let mut result = SpeedTestResult {
        provider_id: provider.id.clone(),
        latency_ms: 0,
        success: false,
        reachable: None,
        error: None,
        status_code: None,
    };
    let probe = match Probe::for_provider(app_type, &provider) {
        Ok(probe) => probe,
        Err(availability) => {
            result.error = Some(availability.explanation().into());
            return Ok(result);
        }
    };

    let client = Client::builder()
        .redirect(reqwest::redirect::Policy::none())
        .timeout(Duration::from_secs(10))
        .build()?;
    let start = Instant::now();
    let response = client.get(probe.url).headers(probe.headers).send().await;
    result.latency_ms = start.elapsed().as_millis() as u64;
    match response {
        Ok(response) => {
            let status = response.status();
            result.reachable = Some(true);
            result.status_code = Some(status.as_u16());
            if !status.is_success() {
                result.error = Some(format!("HTTP {}", status.as_u16()));
            } else if is_model_catalog(response).await {
                result.success = true;
            } else {
                result.error = Some("Unexpected model catalog response".into());
            }
        }
        Err(error) => {
            result.reachable = Some(false);
            result.error = Some(
                if error.is_timeout() {
                    "Connection timed out"
                } else {
                    "Could not connect to the API endpoint"
                }
                .into(),
            );
        }
    }
    Ok(result)
}

async fn is_model_catalog(mut response: reqwest::Response) -> bool {
    const MAX_CATALOG_BYTES: usize = 2 * 1024 * 1024;
    let mut body = Vec::new();
    loop {
        match response.chunk().await {
            Ok(Some(chunk)) if body.len() + chunk.len() <= MAX_CATALOG_BYTES => {
                body.extend_from_slice(&chunk);
            }
            Ok(None) => break,
            _ => return false,
        }
    }
    serde_json::from_slice::<Value>(&body).is_ok_and(|doc| {
        ["data", "models"]
            .into_iter()
            .any(|key| doc.get(key).is_some_and(Value::is_array))
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    use axum::extract::State;
    use axum::http::{StatusCode, Uri};
    use axum::{routing::get, Router};
    use serde_json::json;

    fn provider(app: SwitchAppType, id: &str, settings_config: Value) -> SwitchProvider {
        SwitchProvider {
            id: id.into(),
            app_type: app.as_str().into(),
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

    #[tokio::test]
    async fn imported_codex_provider_reports_authentication_and_reachability_separately() {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let base = format!("http://{}", listener.local_addr().unwrap());
        type Capture = (String, Option<String>);
        let (sent, mut observed) = tokio::sync::mpsc::channel::<Capture>(8);
        let router = Router::new()
            .route(
                "/*path",
                get(
                    |State(sent): State<tokio::sync::mpsc::Sender<Capture>>,
                     uri: Uri,
                     headers: HeaderMap| async move {
                        let path = uri.path().to_owned();
                        let bearer = headers
                            .get(AUTHORIZATION)
                            .and_then(|value| value.to_str().ok())
                            .map(str::to_owned);
                        sent.send((path.clone(), bearer)).await.unwrap();
                        let mut response_headers = HeaderMap::new();
                        let (status, body) = match path.as_str() {
                            "/unauthorized/v1/models" => (StatusCode::UNAUTHORIZED, "Unauthorized"),
                            "/valid/v1/models" => {
                                (StatusCode::OK, r#"{"data":[{"id":"fixture-model"}]}"#)
                            }
                            "/landing/v1/models" => (StatusCode::OK, "<html>Proxy welcome</html>"),
                            "/redirect/v1/models" => {
                                response_headers
                                    .insert("location", HeaderValue::from_static("/redirected"));
                                (StatusCode::TEMPORARY_REDIRECT, "")
                            }
                            "/redirected" => panic!("The client must not follow the redirect"),
                            _ => (StatusCode::NOT_FOUND, ""),
                        };
                        (status, response_headers, body)
                    },
                ),
            )
            .with_state(sent);
        let task = tokio::spawn(async move {
            axum::serve(listener, router).await.unwrap();
        });

        let db = SwitchDatabase::open_in_memory().unwrap();
        let app = SwitchAppType::Codex;
        for route in ["unauthorized", "valid", "landing", "redirect"] {
            let entry = provider(
                app,
                route,
                json!({
                    "auth": { "OPENAI_API_KEY": "fixture-provider-credential" },
                    "config": format!(
                        "model_provider = \"fixture\"\n[model_providers.fixture]\nbase_url = \"{base}/{route}/v1\"\n"
                    ),
                }),
            );
            providers::create_provider(&db, &entry).unwrap();
        }
        let data = get_provider_health(&db, &app).unwrap();
        let imported = data
            .iter()
            .find(|row| row.provider_id == "unauthorized")
            .unwrap();
        assert!(imported.has_api_key);
        assert_eq!(imported.base_url, format!("{base}/unauthorized/v1"));
        assert_eq!(imported.check_availability, HealthCheckAvailability::Ready);
        assert!(!serde_json::to_string(&data)
            .unwrap()
            .contains("fixture-provider-credential"));

        for (route, status, accepted) in [
            ("unauthorized", 401, false),
            ("valid", 200, true),
            ("landing", 200, false),
            ("redirect", 307, false),
        ] {
            let result = speed_test(&db, &app, route).await.unwrap();
            assert_eq!(result.status_code, Some(status));
            assert_eq!(result.reachable, Some(true));
            assert_eq!(result.success, accepted);
            assert_eq!(result.error.is_none(), accepted);
            assert!(!serde_json::to_string(&result)
                .unwrap()
                .contains("fixture-provider-credential"));
            let (path, bearer) = observed.try_recv().unwrap();
            assert_eq!(path, format!("/{route}/v1/models"));
            assert_eq!(
                bearer.as_deref(),
                Some("Bearer fixture-provider-credential")
            );
        }
        assert!(observed.try_recv().is_err());
        assert!(providers::get_current(&db, &app).unwrap().is_none());
        task.abort();
    }

    #[tokio::test]
    async fn unavailable_profiles_report_why_they_cannot_be_tested() {
        let db = SwitchDatabase::open_in_memory().unwrap();
        for (entry, expected) in [
            (
                provider(SwitchAppType::Codex, "native", json!({})),
                HealthCheckAvailability::NativeAccount,
            ),
            (
                provider(
                    SwitchAppType::OpenCode,
                    "missing",
                    json!({ "apiKey": "fixture-key" }),
                ),
                HealthCheckAvailability::MissingEndpoint,
            ),
            (
                provider(
                    SwitchAppType::Codex,
                    "invalid",
                    json!({
                        "baseUrl": "https://user:fixture-key@example.invalid/v1",
                        "apiKey": "fixture-key",
                    }),
                ),
                HealthCheckAvailability::InvalidConfiguration,
            ),
        ] {
            let app = entry.app_type.parse().unwrap();
            providers::create_provider(&db, &entry).unwrap();
            let rows = get_provider_health(&db, &app).unwrap();
            let row = rows.iter().find(|row| row.provider_id == entry.id).unwrap();
            assert_eq!(row.check_availability, expected);
            assert!(row.base_url.is_empty());
            let result = speed_test(&db, &app, &entry.id).await.unwrap();
            assert!(!result.success);
            assert!(result.status_code.is_none());
            assert!(result.reachable.is_none());
            assert_eq!(result.error.as_deref(), Some(expected.explanation()));
        }
    }

    #[test]
    fn resolves_provider_paths_and_marks_credentials_sensitive() {
        for (app, settings, url, header_name, header_value) in [
            (
                SwitchAppType::Claude,
                json!({ "env": {
                    "ANTHROPIC_BASE_URL": "https://example.invalid/proxy",
                    "ANTHROPIC_AUTH_TOKEN": "claude-fixture",
                }}),
                "https://example.invalid/proxy/v1/models",
                "authorization",
                "Bearer claude-fixture",
            ),
            (
                SwitchAppType::Claude,
                json!({
                    "baseUrl": "https://example.invalid/proxy/v1/",
                    "env": { "ANTHROPIC_API_KEY": "claude-fixture" },
                }),
                "https://example.invalid/proxy/v1/models",
                "x-api-key",
                "claude-fixture",
            ),
            (
                SwitchAppType::Gemini,
                json!({ "baseUrl": "https://example.invalid/v1beta", "apiKey": "gemini-fixture" }),
                "https://example.invalid/v1beta/models",
                "x-goog-api-key",
                "gemini-fixture",
            ),
            (
                SwitchAppType::OpenCode,
                json!({ "env": {
                    "OPENAI_BASE_URL": "https://example.invalid/v1",
                    "OPENAI_API_KEY": "openai-fixture",
                }}),
                "https://example.invalid/v1/models",
                "authorization",
                "Bearer openai-fixture",
            ),
        ] {
            let entry = provider(app, "fixture", settings);
            let probe = Probe::for_provider(&app, &entry).unwrap();
            assert_eq!(probe.url.as_str(), url);
            let stored = &probe.headers[header_name];
            assert_eq!(stored, header_value);
            assert!(stored.is_sensitive());
        }
        let app = SwitchAppType::Claude;
        let mut entry = provider(
            app,
            "full-url",
            json!({
                "baseUrl": "https://example.invalid/fixture-path-key/v1/messages",
                "primaryApiKey": "fixture-path-key",
            }),
        );
        entry.meta = json!({"isFullUrl": true});
        let probe = Probe::for_provider(&app, &entry).unwrap();
        assert_eq!(
            probe.url.as_str(),
            "https://example.invalid/fixture-path-key/v1/models"
        );
        assert!(!probe.display_url.contains("fixture-path-key"));
        assert_eq!(probe.headers["anthropic-version"], "2023-06-01");
    }
}
