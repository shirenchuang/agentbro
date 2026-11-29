// FileWatcher — Watches Claude Code JSONL conversation files for changes
// Uses the `notify` crate to monitor the top-level projects directories.
// On file modification, triggers incremental re-parse and emits Tauri events.

use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use notify::event::{MetadataKind, ModifyKind};
use notify::{Config, Event, EventKind, PollWatcher, RecursiveMode, Watcher};
use tauri::{AppHandle, Emitter};

use super::conversation_parser::{
    claude_projects_dir, projects_dirs_from_roots, ChatHistorySlice, ConversationParser,
    IncrementalParseResult,
};

/// Tauri event name emitted when new conversation messages are parsed.
pub const CONVERSATION_UPDATE_EVENT: &str = "conversation-update";

fn is_transcript_write(kind: EventKind) -> bool {
    matches!(
        kind,
        EventKind::Modify(ModifyKind::Data(_) | ModifyKind::Any)
            | EventKind::Modify(ModifyKind::Metadata(MetadataKind::WriteTime))
            | EventKind::Create(_)
    )
}

/// Payload emitted to the frontend when conversation messages change.
#[derive(Debug, Clone, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ConversationUpdatePayload {
    /// The session ID extracted from the JSONL filename.
    pub session_id: String,
    pub history: ChatHistorySlice,
}

/// Manages file watching for JSONL conversation files.
///
/// Watches top-level projects directories and triggers incremental re-parsing
/// when `.jsonl` files are reported. We intentionally avoid recursive watching:
/// Claude/AntCC project stores can contain thousands of historical files, and
/// kqueue-backed recursive watches keep one descriptor per file on macOS.
pub struct ConversationWatcher {
    /// The underlying notify watcher (kept alive to maintain the watch).
    _watcher: PollWatcher,
    /// Shared parser state: session_id -> ConversationParser
    parsers: Arc<Mutex<HashMap<String, ConversationParser>>>,
}

impl ConversationWatcher {
    /// Create and start a new conversation watcher.
    ///
    /// Accepts optional extra config roots (custom engine instances) to watch
    /// in addition to the default `~/.claude/projects/`.
    /// Returns `None` if no projects directories exist or the watcher fails.
    pub fn start(app_handle: AppHandle) -> Option<Self> {
        Self::start_with_roots(app_handle, &[])
    }

    /// Start watching default + custom engine instance project directories.
    pub fn start_with_roots(app_handle: AppHandle, extra_roots: &[PathBuf]) -> Option<Self> {
        let mut projects_dirs = Vec::new();
        if let Some(d) = claude_projects_dir() {
            projects_dirs.push(d);
        }
        projects_dirs.extend(projects_dirs_from_roots(extra_roots));

        if projects_dirs.is_empty() {
            log::info!("No projects directories found — conversation watcher disabled");
            return None;
        }

        let parsers: Arc<Mutex<HashMap<String, ConversationParser>>> =
            Arc::new(Mutex::new(HashMap::new()));

        let parsers_clone = parsers.clone();
        let handle_clone = app_handle.clone();

        // Debounce state: path -> last event time
        let debounce_map: Arc<Mutex<HashMap<PathBuf, Instant>>> =
            Arc::new(Mutex::new(HashMap::new()));
        let debounce_duration = Duration::from_millis(100);

        let mut watcher = match PollWatcher::new(
            move |res: Result<Event, notify::Error>| {
                let event = match res {
                    Ok(e) => e,
                    Err(e) => {
                        log::debug!("File watcher error: {}", e);
                        return;
                    }
                };

                if !is_transcript_write(event.kind) {
                    return;
                }

                for path in &event.paths {
                    // Only process .jsonl files
                    let ext = path.extension().and_then(|e| e.to_str());
                    if ext != Some("jsonl") {
                        continue;
                    }

                    // Debounce: skip if we processed this file within debounce window
                    {
                        let mut dmap = match debounce_map.lock() {
                            Ok(m) => m,
                            Err(_) => continue,
                        };
                        let now = Instant::now();
                        if let Some(last) = dmap.get(path) {
                            if now.duration_since(*last) < debounce_duration {
                                continue;
                            }
                        }
                        dmap.insert(path.clone(), now);
                    }

                    // Extract session_id from filename (strip .jsonl extension)
                    let session_id = match path.file_stem().and_then(|s| s.to_str()) {
                        Some(id) => id.to_string(),
                        None => continue,
                    };

                    // Skip subagent files (agent-*.jsonl) — they're handled separately
                    if session_id.starts_with("agent-") {
                        continue;
                    }

                    // Get or create parser for this session
                    let result = {
                        let mut parsers_guard = match parsers_clone.lock() {
                            Ok(p) => p,
                            Err(_) => continue,
                        };

                        let parser = parsers_guard
                            .entry(session_id.clone())
                            .or_insert_with(|| ConversationParser::new(path.clone()));

                        match parser.parse_incremental() {
                            Ok(r) => r,
                            Err(e) => {
                                log::warn!("Failed to parse {}: {}", path.display(), e);
                                continue;
                            }
                        }
                    };

                    // Only emit if there are new messages or a clear was detected
                    if !result.new_messages.is_empty() || result.clear_detected {
                        let payload = ConversationUpdatePayload {
                            session_id: session_id.clone(),
                            history: result.into_island_history(path),
                        };

                        if let Err(e) = handle_clone.emit(CONVERSATION_UPDATE_EVENT, &payload) {
                            log::debug!(
                                "Failed to emit conversation update for {}: {}",
                                session_id,
                                e
                            );
                        }
                    }
                }
            },
            Config::default().with_poll_interval(Duration::from_secs(2)),
        ) {
            Ok(w) => w,
            Err(e) => {
                log::warn!("Failed to create file watcher: {}", e);
                return None;
            }
        };

        // Watch only the top-level project roots. Recursive kqueue watches keep
        // thousands of historical transcript descriptors open and can starve
        // the hook socket server with EMFILE ("Too many open files").
        let mut watching_any = false;
        for dir in &projects_dirs {
            if let Err(e) = watcher.watch(dir, RecursiveMode::NonRecursive) {
                log::warn!("Failed to watch {}: {}", dir.display(), e);
            } else {
                log::info!("Conversation watcher started on {}", dir.display());
                watching_any = true;
            }
        }
        if !watching_any {
            log::warn!("Conversation watcher: could not watch any projects directory");
            return None;
        }

        Some(Self {
            _watcher: watcher,
            parsers,
        })
    }

    /// Register a session for watching by pre-creating a parser.
    ///
    /// Called when a new session is detected via hooks, so we're ready
    /// to parse its JSONL file as soon as it's created/modified.
    pub fn register_session(&self, session_id: &str, file_path: PathBuf) {
        if let Ok(mut parsers) = self.parsers.lock() {
            parsers
                .entry(session_id.to_string())
                .or_insert_with(|| ConversationParser::new(file_path));
        }
    }

    /// Remove a session's parser (on session end).
    pub fn unregister_session(&self, session_id: &str) {
        if let Ok(mut parsers) = self.parsers.lock() {
            parsers.remove(session_id);
        }
    }

    /// Manually trigger a full parse for a session.
    /// Returns the full message list or None if the session is unknown.
    pub fn parse_session_full(
        &self,
        session_id: &str,
        file_path: PathBuf,
    ) -> Option<IncrementalParseResult> {
        let mut parsers = self.parsers.lock().ok()?;
        let parser = parsers
            .entry(session_id.to_string())
            .or_insert_with(|| ConversationParser::new(file_path.clone()));
        if parser.file_path() != &file_path {
            *parser = ConversationParser::new(file_path);
        }

        parser.reset();
        parser.parse_incremental().ok()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn live_transcripts_accept_poll_watcher_write_time_events() {
        use std::io::Write;

        let fixture =
            crate::skills::installer::TempInstallDir::create_in(&std::env::temp_dir()).unwrap();
        let path = fixture.path().join("transcript.jsonl");
        std::fs::write(&path, "initial\n").unwrap();
        let modified = std::fs::metadata(&path).unwrap().modified().unwrap();
        let (sender, receiver) = std::sync::mpsc::channel();
        let mut watcher =
            PollWatcher::new(sender, Config::default().with_manual_polling()).unwrap();
        watcher.watch(&path, RecursiveMode::NonRecursive).unwrap();

        let mut file = std::fs::OpenOptions::new()
            .append(true)
            .open(&path)
            .unwrap();
        writeln!(file, "appended").unwrap();
        file.set_modified(modified + Duration::from_secs(2))
            .unwrap();
        drop(file);
        watcher.poll().unwrap();

        let event = receiver
            .recv_timeout(Duration::from_secs(3))
            .unwrap()
            .unwrap();
        assert_eq!(event.paths, [path]);
        assert_eq!(
            event.kind,
            EventKind::Modify(ModifyKind::Metadata(MetadataKind::WriteTime))
        );
        assert!(is_transcript_write(event.kind));
    }

    #[test]
    fn opening_a_session_follows_its_current_transcript_path() {
        let home = std::env::temp_dir().join(format!(
            "agentbro-moved-transcript-{}",
            uuid::Uuid::new_v4()
        ));
        std::fs::create_dir_all(&home).unwrap();
        let current = home.join("active.jsonl");
        let archived = home.join("archived.jsonl");
        std::fs::write(
            &current,
            r#"{"uuid":"message-1","type":"user","message":{"content":"History"}}"#,
        )
        .unwrap();
        let watcher = ConversationWatcher {
            _watcher: PollWatcher::new(|_: Result<Event, notify::Error>| {}, Config::default())
                .unwrap(),
            parsers: Arc::new(Mutex::new(HashMap::new())),
        };
        assert_eq!(
            watcher
                .parse_session_full("session", current.clone())
                .unwrap()
                .new_messages
                .len(),
            1
        );
        std::fs::rename(current, &archived).unwrap();
        assert_eq!(
            watcher
                .parse_session_full("session", archived)
                .unwrap()
                .new_messages[0]
                .id,
            "message-1"
        );
        std::fs::remove_dir_all(home).unwrap();
    }
}
