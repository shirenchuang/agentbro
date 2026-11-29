use super::{
    in_project_scope, native_directory, project_path, ConversationAgent, HandoffBundle,
    MigratedConversation, PortableMessage, PortableSession, SessionSummary,
};
use crate::agents::executable;
use crate::hooks::conversation_parser::ChatRole;
use crate::platform::process::background_command;
use crate::skills::installer::{command_output_with_timeout_named, TempInstallDir};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::collections::HashSet;
use std::ffi::OsStr;
use std::fs::{File, OpenOptions};
use std::io::Read;
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::Mutex;
use std::time::Duration;

const TIMEOUT: Duration = Duration::from_secs(15);
const MAX_OUTPUT: u64 = 64 * 1024 * 1024;
static IMPORTS: Mutex<()> = Mutex::new(());

#[derive(Clone, Copy, PartialEq, Eq)]
enum Generation {
    V1,
    V2,
}

pub(super) struct Client {
    binary: PathBuf,
    generation: Generation,
}

#[derive(Deserialize)]
struct ListItem {
    id: String,
    title: Option<String>,
    directory: String,
    updated: Option<i64>,
}

struct Output {
    success: bool,
    stdout: String,
    stderr: String,
}

#[derive(Deserialize, Serialize, PartialEq, Eq)]
struct ImportMarker {
    key: String,
    messages: usize,
    digest: String,
}

impl Client {
    pub(super) fn discover() -> Result<Self, String> {
        let binary = executable::find_binary("opencode")
            .filter(|binary| binary.is_absolute())
            .ok_or("OpenCode CLI was not found. You can still save a handoff archive.")?;
        Self::connect(binary)
    }

    fn connect(binary: PathBuf) -> Result<Self, String> {
        let output = run(
            &binary,
            &std::env::temp_dir(),
            ["--version"],
            "read the OpenCode version",
        )?;
        let generation = match output.stdout.split_whitespace().last() {
            Some(version)
                if output.success && version.trim_start_matches('v').starts_with("1.") =>
            {
                Generation::V1
            }
            Some(version)
                if output.success && version.trim_start_matches('v').starts_with("2.") =>
            {
                Generation::V2
            }
            _ => {
                return Err(
                    "The installed OpenCode CLI did not report a supported 1.x or 2.x version."
                        .to_string(),
                )
            }
        };
        Ok(Self { binary, generation })
    }

    pub(super) fn catalog(&self, scope: &[PathBuf]) -> Result<Vec<SessionSummary>, String> {
        let mut visited = HashSet::new();
        let mut seen = HashSet::new();
        let mut result = Vec::new();
        for directory in scope
            .iter()
            .filter(|directory| directory.is_dir() && visited.insert(*directory))
        {
            let args = if self.generation == Generation::V1 {
                &["session", "list", "--format", "json"][..]
            } else {
                &["--standalone", "session", "list", "--format", "json"][..]
            };
            let output = run(&self.binary, directory, args, "list OpenCode sessions")?;
            if !output.success {
                return Err(
                    "OpenCode could not list sessions for the selected project.".to_string()
                );
            }
            if output.stdout.trim().is_empty() {
                continue;
            }
            let rows: Vec<ListItem> = serde_json::from_str(&output.stdout)
                .map_err(|_| "OpenCode returned an invalid session list.".to_string())?;
            for row in rows {
                let path = Path::new(&row.directory);
                if valid_id(&row.id) && in_project_scope(path, scope) && seen.insert(row.id.clone())
                {
                    result.push(SessionSummary {
                        id: row.id,
                        title: row.title.unwrap_or_default(),
                        directory_exists: path.is_dir(),
                        cwd: row.directory,
                        archived: false,
                        updated_at: timestamp(row.updated),
                    });
                }
            }
        }
        result.sort_by(|left, right| {
            right
                .updated_at
                .cmp(&left.updated_at)
                .then_with(|| left.id.cmp(&right.id))
        });
        Ok(result)
    }

    pub(super) fn read(
        &self,
        mut summary: SessionSummary,
        scope: &[PathBuf],
    ) -> (SessionSummary, Vec<PortableMessage>, Option<&'static str>) {
        let exported = self.export(&summary.id).ok().flatten();
        let Some(exported) = exported.filter(|exported| {
            exported_directory(&exported["info"])
                .is_some_and(|directory| in_project_scope(directory, scope))
        }) else {
            return (summary, Vec::new(), Some("unavailable"));
        };
        let info = &exported["info"];
        if let Some(directory) = exported_directory(info).and_then(Path::to_str) {
            summary.directory_exists = Path::new(directory).is_dir();
            summary.cwd = directory.to_owned();
        }
        summary.archived = info["time"]["archived"].as_i64().is_some();
        let messages = exported["messages"]
            .as_array()
            .map(|rows| parse_messages(self.generation, rows))
            .unwrap_or_default();
        (summary, messages, None)
    }

    fn export(&self, id: &str) -> Result<Option<Value>, String> {
        if !valid_id(id) {
            return Err("Invalid OpenCode session ID.".to_string());
        }
        let args = if self.generation == Generation::V1 {
            &["export", id][..]
        } else {
            &["--standalone", "session", "export", id][..]
        };
        let output = run(
            &self.binary,
            &std::env::temp_dir(),
            args,
            "export an OpenCode session",
        )?;
        if !output.success {
            let missing = format!("Session not found: {id}");
            if output.stdout.trim().is_empty()
                && output
                    .stderr
                    .lines()
                    .any(|line| line.trim_end().ends_with(&missing))
            {
                return Ok(None);
            }
            return Err("OpenCode could not export the requested session.".to_string());
        }
        let value: Value = serde_json::from_str(&output.stdout)
            .map_err(|_| "OpenCode returned an invalid session export.".to_string())?;
        if value["info"]["id"].as_str() != Some(id) || !value["messages"].is_array() {
            return Err(
                "OpenCode returned an export for a different or unreadable session.".to_string(),
            );
        }
        Ok(Some(value))
    }

    fn import(&self, document: &Path, target: &Path) -> Result<(), String> {
        let output = if self.generation == Generation::V1 {
            run(
                &self.binary,
                target,
                [OsStr::new("import"), document.as_os_str()],
                "import into OpenCode",
            )?
        } else {
            let directory = native_directory(target)?;
            run(
                &self.binary,
                target,
                [
                    OsStr::new("--standalone"),
                    OsStr::new("session"),
                    OsStr::new("import"),
                    document.as_os_str(),
                    OsStr::new("--directory"),
                    OsStr::new(&directory),
                ],
                "import into OpenCode",
            )?
        };
        if output.success {
            Ok(())
        } else {
            Err(
                "OpenCode could not import the reviewed conversation into the target project."
                    .to_string(),
            )
        }
    }
}

fn run(
    binary: &Path,
    directory: &Path,
    args: impl IntoIterator<Item = impl AsRef<OsStr>>,
    operation: &str,
) -> Result<Output, String> {
    let scratch = TempInstallDir::create_hidden_in(&std::env::temp_dir())?;
    let stdout = scratch.path().join("stdout");
    let stderr = scratch.path().join("stderr");
    let mut command = background_command(binary);
    command
        .current_dir(directory)
        .args(args)
        .env("OPENCODE_DISABLE_AUTOUPDATE", "true")
        .env("OPENCODE_DISABLE_MODELS_FETCH", "true")
        .env("OPENCODE_DISABLE_DEFAULT_PLUGINS", "true")
        .env("OPENCODE_DISABLE_PROJECT_CONFIG", "true")
        .env("NO_COLOR", "1")
        .stdin(Stdio::null())
        .stdout(private_file(&stdout)?)
        .stderr(private_file(&stderr)?);
    #[cfg(unix)]
    {
        use std::os::unix::process::CommandExt;
        command.process_group(0);
    }
    let output = command_output_with_timeout_named(&mut command, TIMEOUT, None, operation)?;
    let read = |path: &Path| -> Result<String, String> {
        let mut data = Vec::new();
        File::open(path)
            .and_then(|file| file.take(MAX_OUTPUT + 1).read_to_end(&mut data))
            .map_err(|error| error.to_string())?;
        if data.len() as u64 > MAX_OUTPUT {
            return Err("The OpenCode response is larger than 64 MiB.".to_string());
        }
        String::from_utf8(data).map_err(|_| "OpenCode returned non-UTF-8 output.".to_string())
    };
    Ok(Output {
        success: output.status.success(),
        stdout: read(&stdout)?,
        stderr: read(&stderr)?,
    })
}

fn private_file(path: &Path) -> Result<File, String> {
    let mut options = OpenOptions::new();
    options.write(true).create_new(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.mode(0o600);
    }
    options.open(path).map_err(|error| error.to_string())
}

fn valid_id(id: &str) -> bool {
    id.strip_prefix("ses_").is_some_and(|tail| {
        !tail.is_empty()
            && tail.len() <= 128
            && tail
                .bytes()
                .all(|byte| byte.is_ascii_alphanumeric() || byte == b'_' || byte == b'-')
    })
}

fn timestamp(value: Option<i64>) -> Option<String> {
    value
        .and_then(chrono::DateTime::from_timestamp_millis)
        .map(|value| value.to_rfc3339())
}

fn exported_directory(info: &Value) -> Option<&Path> {
    info["location"]["directory"]
        .as_str()
        .or_else(|| info["directory"].as_str())
        .map(Path::new)
        .filter(|directory| directory.is_absolute())
}

fn text_parts(value: &Value) -> String {
    value
        .as_array()
        .into_iter()
        .flatten()
        .filter(|part| {
            part["type"] == "text" && part["ignored"] != true && part["synthetic"] != true
        })
        .filter_map(|part| part["text"].as_str())
        .collect::<Vec<_>>()
        .join("\n\n")
}

fn parse_messages(generation: Generation, rows: &[Value]) -> Vec<PortableMessage> {
    rows.iter()
        .filter_map(|row| {
            let (info, role, text) = match generation {
                Generation::V1 => {
                    let info = &row["info"];
                    (info, info["role"].as_str()?, text_parts(&row["parts"]))
                }
                Generation::V2 => {
                    let role = row["type"].as_str()?;
                    let text = match role {
                        "user" => row["text"].as_str().unwrap_or_default().to_owned(),
                        "assistant" => text_parts(&row["content"]),
                        _ => return None,
                    };
                    (row, role, text)
                }
            };
            let role = match role {
                "user" => ChatRole::User,
                "assistant" => ChatRole::Assistant,
                _ => return None,
            };
            (!text.trim().is_empty()).then(|| PortableMessage {
                id: info["id"].as_str().unwrap_or_default().to_owned(),
                role,
                timestamp: timestamp(info["time"]["created"].as_i64()),
                text,
            })
        })
        .collect()
}

pub(super) fn import(bundle: &HandoffBundle) -> Result<Vec<MigratedConversation>, String> {
    let _guard = IMPORTS
        .lock()
        .map_err(|_| "OpenCode migration is unavailable.")?;
    import_with(&Client::discover()?, bundle)
}

fn migration_key(source: ConversationAgent, id: &str, target: &str) -> String {
    let payload = format!(
        "AgentBro portability v1\0{}\0opencode\0{id}\0{target}",
        source.id()
    );
    format!("{:x}", Sha256::digest(payload))
}

fn message_digest(messages: &[PortableMessage]) -> String {
    let mut hasher = Sha256::new();
    for message in messages {
        hasher.update([u8::from(message.role == ChatRole::Assistant)]);
        hasher.update((message.text.len() as u64).to_le_bytes());
        hasher.update(message.text.as_bytes());
    }
    format!("{:x}", hasher.finalize())
}

fn check_import(
    generation: Generation,
    export: &Value,
    marker: &ImportMarker,
    source: &[PortableMessage],
    target: &Path,
) -> Result<bool, String> {
    let info = &export["info"];
    let recorded: ImportMarker =
        serde_json::from_value(info["metadata"]["agentbroMigration"].clone())
            .map_err(|_| "The OpenCode migration ID belongs to an existing session.".to_string())?;
    if recorded.key != marker.key
        || exported_directory(info).and_then(project_path).as_deref() != Some(target)
        || recorded.messages == 0
    {
        return Err(
            "The existing OpenCode session does not match this project migration.".to_string(),
        );
    }
    let rows = export["messages"]
        .as_array()
        .ok_or("OpenCode did not export the session messages.")?;
    let actual = parse_messages(generation, rows);
    if let Some(prefix) = actual.get(..recorded.messages) {
        if message_digest(prefix) == recorded.digest {
            return Ok(true);
        }
    } else if generation == Generation::V1
        && recorded == *marker
        && rows.len() == actual.len()
        && actual.iter().enumerate().all(|(index, msg)| {
            msg.id == format!("msg_{}_{index:016x}", marker.key)
                && msg.role == source[index].role
                && msg.text == source[index].text
        })
    {
        // V1 writes the session before its messages. Retry only an unchanged partial import.
        return Ok(false);
    }
    Err("OpenCode returned an incomplete or changed migration. Save a handoff to preserve the reviewed history.".to_string())
}

fn import_with(cli: &Client, bundle: &HandoffBundle) -> Result<Vec<MigratedConversation>, String> {
    let target = super::existing_directory(Path::new(&bundle.target_directory))?;
    if target != Path::new(&bundle.target_directory) {
        return Err("The target directory changed. Preview the migration again.".to_string());
    }
    let directory = native_directory(&target)?;
    let scratch = TempInstallDir::create_hidden_in(&std::env::temp_dir())?;
    let mut migrated = Vec::new();
    for session in bundle
        .conversations
        .iter()
        .filter(|session| !session.messages.is_empty())
    {
        let marker = ImportMarker {
            key: migration_key(bundle.source, &session.summary.id, &bundle.target_directory),
            messages: session.messages.len(),
            digest: message_digest(&session.messages),
        };
        let target_id = format!("ses_agentbro_{}", marker.key);
        let inspect = |export: &Value| {
            check_import(cli.generation, export, &marker, &session.messages, &target)
        };
        let reused = cli
            .export(&target_id)?
            .as_ref()
            .map(inspect)
            .transpose()?
            .unwrap_or(false);
        if !reused {
            let document = scratch.path().join(format!("{target_id}.json"));
            serde_json::to_writer(
                private_file(&document)?,
                &document_for(cli.generation, session, &directory, &target_id, &marker),
            )
            .map_err(|error| error.to_string())?;
            if super::existing_directory(&target)? != target {
                return Err(
                    "The target directory changed. Preview the migration again.".to_string()
                );
            }
            cli.import(&document, &target)?;
            let export = cli
                .export(&target_id)?
                .ok_or("OpenCode did not confirm the imported session.")?;
            if !inspect(&export)? {
                return Err("OpenCode did not confirm the imported messages.".to_string());
            }
        }
        migrated.push(MigratedConversation {
            source_id: session.summary.id.clone(),
            target_id,
            reused,
        });
    }
    if migrated.is_empty() {
        return Err("There are no readable conversations to migrate.".to_string());
    }
    Ok(migrated)
}

fn document_for(
    generation: Generation,
    session: &PortableSession,
    target: &str,
    id: &str,
    marker: &ImportMarker,
) -> Value {
    let key = &marker.key;
    let epoch = |value: Option<&str>| {
        value
            .and_then(|value| chrono::DateTime::parse_from_rfc3339(value).ok())
            .map(|value| value.timestamp_millis())
            .filter(|value| *value >= 0)
    };
    let initial = session
        .messages
        .iter()
        .find_map(|message| epoch(message.timestamp.as_deref()))
        .or_else(|| epoch(session.summary.updated_at.as_deref()))
        .unwrap_or(0);
    let mut updated = initial;
    let mut last_user = None;
    let tokens =
        json!({ "input": 0, "output": 0, "reasoning": 0, "cache": { "read": 0, "write": 0 } });
    let title = if session.summary.title.trim().is_empty() {
        "Imported conversation"
    } else {
        &session.summary.title
    };
    let messages = session.messages.iter().enumerate().map(|(index, message)| {
        let created = epoch(message.timestamp.as_deref()).unwrap_or(updated);
        updated = updated.max(created);
        let id_tail = format!("{key}_{index:016x}");
        let message_id = format!("msg_{id_tail}");
        let user = message.role == ChatRole::User;
        match generation {
            Generation::V2 if user => json!({
                "id": message_id, "type": "user", "time": { "created": created }, "text": message.text,
            }),
            Generation::V2 => json!({
                "id": message_id, "type": "assistant", "agent": "build",
                "model": { "providerID": "agentbro", "id": "migration" },
                "content": [{ "type": "text", "text": message.text }],
                "time": { "created": created, "completed": created }, "finish": "stop",
            }),
            Generation::V1 => {
                let info = if user {
                    last_user = Some(message_id.clone());
                    json!({
                        "id": message_id, "sessionID": id, "role": "user", "agent": "build",
                        "time": { "created": created },
                        "model": { "providerID": "agentbro", "modelID": "migration" },
                    })
                } else {
                    json!({
                        "id": message_id, "sessionID": id, "role": "assistant", "agent": "build",
                        "time": { "created": created, "completed": created }, "mode": "build",
                        "parentID": last_user.as_deref().unwrap_or(&message_id),
                        "modelID": "migration", "providerID": "agentbro", "cost": 0, "tokens": tokens,
                        "path": { "cwd": target, "root": target }, "finish": "stop",
                    })
                };
                json!({ "info": info, "parts": [{
                    "id": format!("prt_{id_tail}"), "sessionID": id, "messageID": message_id,
                    "type": "text", "text": message.text,
                }]})
            }
        }
    }).collect::<Vec<_>>();
    let mut info = json!({
        "id": id, "projectID": "global", "title": title, "time": { "created": initial, "updated": updated },
        "cost": 0, "tokens": tokens, "metadata": { "agentbroMigration": marker },
    });
    match generation {
        Generation::V1 => {
            info["slug"] = json!(format!("agentbro-{}", &key[..12]));
            info["version"] = json!("1.0.0");
            info["directory"] = json!(target);
        }
        Generation::V2 => info["location"] = json!({ "directory": target }),
    }
    json!({ "info": info, "messages": messages })
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;

    #[test]
    fn open_code_text_exports_keep_roles_and_skip_tools() {
        let v1 = json!([
            { "info": {"role":"user", "id":"msg_first", "time":{"created":1000}}, "parts":[
                {"type":"text", "text":"original"},
                {"type":"text", "text":"synthetic", "synthetic":true},
                {"type":"tool", "text":"tool"},
            ]},
            { "info": {"role":"assistant", "id":"msg_last", "time":{"created":2000}}, "parts":[
                {"type":"text", "text":"answer"}, {"type":"reasoning", "text":"private"},
            ]},
        ]);
        let v2 = json!([
            {"id":"msg_first","type":"user","text":"original","time":{"created":1000}},
            {"id":"msg_resolved","type":"idle"},
            {"id":"msg_last","type":"assistant","time":{"created":2000},"content":[
                {"type":"reasoning","text":"private"}, {"type":"text","text":"answer"},
            ]},
        ]);
        let old = parse_messages(Generation::V1, v1.as_array().unwrap());
        let new = parse_messages(Generation::V2, v2.as_array().unwrap());
        assert_eq!(
            serde_json::to_value(&old).unwrap(),
            serde_json::to_value(&new).unwrap()
        );
        assert_eq!(old.len(), 2);
        assert_eq!(old[0].text, "original");
        assert_eq!(old[1].text, "answer");
        assert_eq!(old[1].role, ChatRole::Assistant);
    }

    #[test]
    #[ignore = "Requires the verified native CLI and an isolated OpenCode environment"]
    fn native_open_code_migration_round_trip() {
        let binary = PathBuf::from(std::env::var_os("AGENTBRO_OPENCODE_TEST_BINARY").unwrap());
        let profile = PathBuf::from(std::env::var_os("AGENTBRO_OPENCODE_TEST_PROFILE").unwrap());
        assert!(binary.is_absolute() && profile.is_dir());
        for variable in [
            "OPENCODE_DB",
            "XDG_DATA_HOME",
            "XDG_CONFIG_HOME",
            "XDG_STATE_HOME",
            "XDG_CACHE_HOME",
        ] {
            let path = PathBuf::from(std::env::var_os(variable).unwrap());
            assert!(
                path.starts_with(&profile) && path != profile,
                "{variable} must be isolated"
            );
        }
        let dir = TempInstallDir::create_in(&profile).unwrap();
        let target = dir.path().join("Target 项目");
        let other = dir.path().join("Other 项目");
        for folder in [&target, &other] {
            fs::create_dir(folder).unwrap();
            let git = executable::command_path("git");
            assert!(background_command(&git)
                .current_dir(folder)
                .args(["init", "-q"])
                .status()
                .unwrap()
                .success());
            assert!(background_command(&git)
                .current_dir(folder)
                .args([
                    "-c",
                    "user.name=Fixture",
                    "-c",
                    "user.email=fixture@invalid.test",
                    "-c",
                    "commit.gpgsign=false",
                    "commit",
                    "--allow-empty",
                    "-qm"
                ])
                .arg(folder.file_name().unwrap())
                .status()
                .unwrap()
                .success());
        }
        let target = target.canonicalize().unwrap();
        let other = other.canonicalize().unwrap();
        let manifest = |id: &str| PortableSession {
            summary: SessionSummary {
                id: id.to_owned(),
                title: "Portable conversation".to_owned(),
                cwd: native_directory(&other).unwrap(),
                archived: false,
                updated_at: None,
                directory_exists: true,
            },
            messages: [
                ("Question", ChatRole::User),
                ("Answer", ChatRole::Assistant),
            ]
            .into_iter()
            .enumerate()
            .map(|(index, (text, role))| PortableMessage {
                id: format!("message-{index}"),
                role,
                text: text.to_owned(),
                timestamp: timestamp(Some(1500)),
            })
            .collect(),
            read_issue: None,
            git: None,
            return_context: None,
        };
        let mut bundle = HandoffBundle {
            version: 1,
            source: ConversationAgent::Codex,
            target: ConversationAgent::Opencode,
            project_root: other.to_str().unwrap().to_owned(),
            target_directory: target.to_str().unwrap().to_owned(),
            conversations: vec![manifest("native-fixture")],
        };
        let cli = Client::connect(binary).unwrap();
        let config_dir = crate::skills::agent_paths::opencode_config_dir();
        let config_args = if cli.generation == Generation::V1 {
            &["debug", "paths"][..]
        } else {
            &["debug", "paths", "config"][..]
        };
        let reported = run(
            &cli.binary,
            &target,
            config_args,
            "read the OpenCode config directory",
        )
        .unwrap();
        assert!(reported.success);
        let config = if cli.generation == Generation::V1 {
            reported
                .stdout
                .lines()
                .find_map(|line| line.strip_prefix("config "))
                .unwrap()
                .trim()
        } else {
            reported.stdout.trim()
        };
        let normalized = crate::skills::v2::fsutil::normalized_path;
        assert_eq!(normalized(Path::new(config)), normalized(&config_dir));
        let profile = crate::agents::profiles::opencode_profile();
        assert_eq!(
            crate::agents::profiles::configuration_url(&profile),
            config_dir.join("plugins/agentbro.js")
        );
        assert_eq!(
            crate::agents::profiles::activation_url(&profile),
            Some(config_dir.join("opencode.json"))
        );
        let first = import_with(&cli, &bundle).unwrap().remove(0);
        let second = import_with(&cli, &bundle).unwrap().remove(0);
        assert!(!first.reused && second.reused);
        assert_eq!(first.target_id, second.target_id);
        let scope = [target.clone()];
        let rows = cli.catalog(&scope).unwrap();
        assert_eq!(rows.len(), 1);
        assert_eq!(rows[0].id, first.target_id);
        let (_, messages, issue) = cli.read(rows[0].clone(), &scope);
        assert!(issue.is_none());
        assert_eq!(
            message_digest(&messages),
            message_digest(&bundle.conversations[0].messages)
        );
        assert!(messages
            .iter()
            .all(|message| message.timestamp == timestamp(Some(1500))));
        assert!(cli
            .catalog(std::slice::from_ref(&other))
            .unwrap()
            .is_empty());
        assert_eq!(
            cli.read(rows[0].clone(), std::slice::from_ref(&other)).2,
            Some("unavailable")
        );

        bundle.conversations[0] = manifest("foreign-id");
        let key = migration_key(bundle.source, "foreign-id", &bundle.target_directory);
        let id = format!("ses_agentbro_{key}");
        let marker = ImportMarker {
            key,
            messages: 2,
            digest: message_digest(&bundle.conversations[0].messages),
        };
        let fixture = dir.path().join("foreign.json");
        let mut document = document_for(
            cli.generation,
            &bundle.conversations[0],
            &native_directory(&other).unwrap(),
            &id,
            &marker,
        );
        document["info"].as_object_mut().unwrap().remove("metadata");
        serde_json::to_writer(private_file(&fixture).unwrap(), &document).unwrap();
        cli.import(&fixture, &other).unwrap();
        assert!(import_with(&cli, &bundle)
            .err()
            .unwrap()
            .contains("existing session"));
        let export = cli.export(&id).unwrap().unwrap();
        assert_eq!(
            exported_directory(&export["info"]).and_then(project_path),
            Some(other.clone())
        );

        if cli.generation == Generation::V1 {
            bundle.conversations[0] = manifest("partial");
            let key = migration_key(bundle.source, "partial", &bundle.target_directory);
            let id = format!("ses_agentbro_{key}");
            let marker = ImportMarker {
                key,
                messages: 2,
                digest: message_digest(&bundle.conversations[0].messages),
            };
            let fixture = dir.path().join("partial.json");
            let mut document = document_for(
                cli.generation,
                &bundle.conversations[0],
                &native_directory(&target).unwrap(),
                &id,
                &marker,
            );
            document["messages"].as_array_mut().unwrap().truncate(1);
            serde_json::to_writer(private_file(&fixture).unwrap(), &document).unwrap();
            cli.import(&fixture, &target).unwrap();
            assert!(!import_with(&cli, &bundle).unwrap()[0].reused);
            assert!(import_with(&cli, &bundle).unwrap()[0].reused);
        }
    }
}
