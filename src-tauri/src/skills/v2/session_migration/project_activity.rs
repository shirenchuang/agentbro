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
