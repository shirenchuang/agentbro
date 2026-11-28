use super::{
    git_context, project_directories, read_conversations, source_summaries, ConversationAgent,
    GitContext, PortableSession, Service, SessionSummary,
};
use serde::Serialize;
use std::path::Path;

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ProjectActivity {
    pub git: Option<GitContext>,
    pub conversations: Vec<RecentConversation>,
    pub unavailable_sources: Vec<ConversationAgent>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RecentConversation {
    pub source: ConversationAgent,
    #[serde(flatten)]
    pub summary: SessionSummary,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ProjectConversationHistory {
    #[serde(flatten)]
    pub conversation: PortableSession,
    pub earlier_messages: usize,
}

pub(in crate::skills::v2) fn recent(
    service: &Service,
    project_id: &str,
) -> Result<ProjectActivity, String> {
    let root = service.project_root(project_id)?;
    let root = Path::new(&root);
    let scope = project_directories(root);
    let mut conversations = Vec::new();
    let mut unavailable_sources = Vec::new();
    for source in ConversationAgent::SOURCES {
        match source_summaries(service.home(), source, Some(&scope)) {
            Ok(rows) => conversations.extend(
                rows.into_iter()
                    .map(|summary| RecentConversation { source, summary }),
            ),
            Err(error) => {
                log::debug!("Could not read a project conversation source: {error}");
                unavailable_sources.push(source);
            }
        }
    }
    conversations.sort_by(|left, right| {
        right
            .summary
            .updated_at
            .cmp(&left.summary.updated_at)
            .then_with(|| left.source.id().cmp(right.source.id()))
            .then_with(|| left.summary.id.cmp(&right.summary.id))
    });
    conversations.truncate(12);
    Ok(ProjectActivity {
        git: git_context(root),
        conversations,
        unavailable_sources,
    })
}

pub(in crate::skills::v2) fn history(
    service: &Service,
    project_id: &str,
    source: ConversationAgent,
    session_id: String,
) -> Result<ProjectConversationHistory, String> {
    let root = service.project_root(project_id)?;
    let scope = project_directories(Path::new(&root));
    let mut conversation = read_conversations(service, source, &scope, vec![session_id])?
        .pop()
        .ok_or("This conversation is no longer available in the project.")?;
    let earlier_messages = conversation.messages.len().saturating_sub(60);
    conversation.messages.drain(..earlier_messages);
    Ok(ProjectConversationHistory {
        conversation,
        earlier_messages,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::skills::installer::TempInstallDir;

    #[cfg(any(target_os = "macos", target_os = "windows"))]
    #[test]
    fn project_path_actions_report_missing_unicode_path() {
        use crate::skills::v2::fsutil::{open_path, reveal_path};

        let fixture = TempInstallDir::create_in(&std::env::temp_dir()).unwrap();
        let missing = fixture.path().join("Missing 项目");
        let path = missing.to_str().unwrap();
        for action in [open_path, reveal_path] {
            let error = action(path).unwrap_err();
            assert!(error.contains("Missing 项目"), "{error}");
        }
    }

    #[test]
    fn project_favorites_preserve_scan_metadata_and_list_detected_agents() {
        let fixture = TempInstallDir::create_in(&std::env::temp_dir()).unwrap();
        let root = fixture.path().join("project");
        let other = fixture.path().join("other");
        std::fs::create_dir_all(root.join(".codex")).unwrap();
        std::fs::write(root.join(".codex/config.toml"), "").unwrap();
        std::fs::create_dir(&other).unwrap();
        let db = fixture.path().join("projects.sqlite");
        let service = Service::new(&db, fixture.path().to_owned()).unwrap();
        let before = service
            .add_project(root.display().to_string())
            .unwrap()
            .summary;
        service.add_project(other.display().to_string()).unwrap();
        assert!(!before.pinned);
        assert_eq!(
            before.detected_agents.get("codex").map(String::as_str),
            Some("Codex")
        );

        service.set_project_pinned(&before.id, true).unwrap();
        drop(service);
        let service = Service::new(&db, fixture.path().to_owned()).unwrap();
        let rows = service.list_projects().unwrap();
        let pinned = &rows[0];
        assert!(pinned.pinned);
        assert_eq!(pinned.id, before.id);
        assert_eq!(pinned.last_scanned_at, before.last_scanned_at);
        assert_eq!(pinned.updated_at, before.updated_at);
        assert_eq!(pinned.detected_agents, before.detected_agents);

        service.set_project_pinned(&before.id, false).unwrap();
        assert!(
            !service
                .get_project_detail(&before.id)
                .unwrap()
                .summary
                .pinned
        );
        service.remove_project(&before.id, None).unwrap();
        assert!(service.set_project_pinned(&before.id, true).is_err());
    }

    #[test]
    fn relocating_a_project_preserves_legacy_registration_and_reuses_the_new_path() {
        const LEGACY_ID: &str = "project-0123456789abcdef";
        const CREATED: &str = "2000-01-01T00:00:00Z";
        const SKILL_LOCK: &str = r#"{"version":2,"skills":{}}"#;
        let scratch = TempInstallDir::create_in(&std::env::temp_dir()).unwrap();
        let old = scratch.path().join("Old project");
        let new = scratch.path().join("新项目 dir");
        let booked = scratch.path().join("Other project");
        std::fs::create_dir(&old).unwrap();
        std::fs::create_dir(&booked).unwrap();
        std::fs::write(old.join("AGENTS.md"), "# Project fixture").unwrap();
        std::fs::write(old.join("skills-lock.json"), SKILL_LOCK).unwrap();
        let service = Service::new(
            &scratch.path().join("projects.sqlite"),
            scratch.path().to_owned(),
        )
        .unwrap();
        let old_root = old.canonicalize().unwrap().display().to_string();
        service.db.with_conn(|conn| {
            conn.execute("INSERT INTO projects (id, name, root_path, created_at, updated_at, pinned) VALUES (?1, 'Old project', ?2, ?3, ?3, 1)",
                rusqlite::params![LEGACY_ID, old_root, CREATED]).map_err(|error| error.to_string())?;
            Ok(())
        }).unwrap();
        let revision = service
            .get_project_detail(LEGACY_ID)
            .unwrap()
            .skill_lock
            .unwrap()
            .revision;
        service.add_project(booked.display().to_string()).unwrap();
        std::fs::rename(&old, &new).unwrap();

        assert!(service
            .update_project_path(LEGACY_ID, &old_root, &booked.display().to_string())
            .unwrap_err()
            .contains("already registered"));
        assert!(service
            .update_project_path(LEGACY_ID, &old_root, &old.display().to_string())
            .is_err());
        assert_eq!(
            service
                .get_project_detail(LEGACY_ID)
                .unwrap()
                .summary
                .root_path,
            old_root
        );

        let updated = service
            .update_project_path(LEGACY_ID, &old_root, &new.display().to_string())
            .unwrap();
        assert_eq!(updated.summary.id, LEGACY_ID);
        assert_eq!(updated.summary.created_at, CREATED);
        assert_eq!(updated.summary.instruction_count, 1);
        assert!(updated
            .instructions
            .iter()
            .all(|instruction| instruction.path.starts_with(&updated.summary.root_path)));
        assert!(service
            .restore_project_skill_lock(LEGACY_ID, &revision, Vec::new())
            .unwrap_err()
            .contains("directory or lock file changed"));
        let updated_lock = updated.skill_lock.unwrap();
        assert_eq!(updated_lock.version, Some(2));
        assert!(service
            .verify_project_skill_lock(LEGACY_ID, &updated_lock.revision)
            .unwrap()
            .is_empty());
        assert!(service
            .install_center_skills_to_project(
                LEGACY_ID,
                &old_root,
                "codex",
                vec!["unavailable".to_string()],
                "copy".to_string()
            )
            .unwrap_err()
            .contains("The project path changed"));
        assert!(!new.join(".agents").exists());
        let pinned = service
            .db
            .with_conn(|conn| {
                conn.query_row(
                    "SELECT pinned FROM projects WHERE id = ?1",
                    [LEGACY_ID],
                    |row| row.get::<_, i64>(0),
                )
                .map_err(|error| error.to_string())
            })
            .unwrap();
        assert_eq!(pinned, 1);
        assert!(service
            .update_project_path(LEGACY_ID, &old_root, &booked.display().to_string())
            .unwrap_err()
            .contains("path changed"));
        assert_eq!(
            service
                .add_project(new.display().to_string())
                .unwrap()
                .summary
                .id,
            LEGACY_ID
        );
        std::fs::create_dir(&old).unwrap();
        assert_ne!(
            service
                .add_project(old.display().to_string())
                .unwrap()
                .summary
                .id,
            LEGACY_ID
        );
        assert_eq!(service.list_projects().unwrap().len(), 3);
        assert!(service
            .remove_project(LEGACY_ID, Some(&old_root))
            .unwrap_err()
            .contains("The project path changed"));
        assert!(service.get_project_detail(LEGACY_ID).is_ok());
        for _ in 0..2 {
            service
                .remove_project(LEGACY_ID, Some(&updated.summary.root_path))
                .unwrap();
        }
        assert_eq!(service.list_projects().unwrap().len(), 2);
        assert_eq!(
            std::fs::read_to_string(new.join("AGENTS.md")).unwrap(),
            "# Project fixture"
        );
        assert_eq!(
            std::fs::read_to_string(new.join("skills-lock.json")).unwrap(),
            SKILL_LOCK
        );
    }

    #[test]
    fn missing_project_scan_keeps_the_last_completed_timestamp() {
        let tmp = TempInstallDir::create_in(&std::env::temp_dir()).unwrap();
        let root = tmp.path().join("Workspace 项目");
        std::fs::create_dir(&root).unwrap();
        let service =
            Service::new(&tmp.path().join("projects.sqlite"), tmp.path().to_owned()).unwrap();
        let project = service.add_project(root.display().to_string()).unwrap();
        let id = project.summary.id;
        const PREVIOUS: &str = "2000-01-01T00:00:00Z";
        service
            .db
            .with_conn(|conn| {
                conn.execute(
                    "UPDATE projects SET last_scanned_at = ?2 WHERE id = ?1",
                    rusqlite::params![id, PREVIOUS],
                )
                .map_err(|error| error.to_string())?;
                Ok(())
            })
            .unwrap();

        std::fs::remove_dir(&root).unwrap();
        let failed = service.scan_project(&id).unwrap();
        assert_eq!(failed.health[0].kind, "project_missing");
        assert_eq!(failed.summary.last_scanned_at.as_deref(), Some(PREVIOUS));
        assert_eq!(
            service.list_projects().unwrap()[0]
                .last_scanned_at
                .as_deref(),
            Some(PREVIOUS)
        );

        std::fs::create_dir(&root).unwrap();
        let recovered = service.scan_project(&id).unwrap();
        assert!(recovered
            .summary
            .last_scanned_at
            .as_deref()
            .is_some_and(|date| date != PREVIOUS));
        assert_eq!(
            service.list_projects().unwrap()[0].last_scanned_at,
            recovered.summary.last_scanned_at
        );
    }
}
