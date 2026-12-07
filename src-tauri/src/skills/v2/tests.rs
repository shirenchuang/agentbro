//! Skill Manager v2 — unit + integration tests.

#![cfg(test)]

use crate::skills::v2::models::*;
use crate::skills::v2::service::{AdoptBatchItem, ClaimOrigin, Service, UpsertPackInput};
use crate::skills::v2::{agent_meta, db, fsutil};
use rusqlite::params;
use std::fs;
use std::io::{Read, Write};
use std::path::{Path, PathBuf};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

/// Reuse the shared HOME lock from `skills` so v2 tests serialize against the
/// legacy skill tests and `cargo test` is deterministic under parallelism.
fn lock_home() -> std::sync::MutexGuard<'static, ()> {
    crate::skills::lock_shared_test_home()
}

struct TempHome {
    path: PathBuf,
    prev: Option<String>,
}

impl TempHome {
    fn new(label: &str) -> Self {
        let suffix = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let path = std::env::temp_dir().join(format!("agentbro-v2-{label}-{suffix}"));
        fs::create_dir_all(&path).unwrap();
        let prev = std::env::var("HOME").ok();
        std::env::set_var("HOME", &path);
        Self { path, prev }
    }
}

impl Drop for TempHome {
    fn drop(&mut self) {
        // Do NOT restore HOME here. The destructured `(home, svc, lock)` tuple
        // drops the lock before TempHome, so restoring HOME now would race with
        // the next test's set_var (which holds the lock). Each test sets HOME at
        // TempHome::new under the shared lock; leaving it is harmless.
        let _ = &self.prev;
        let _ = fs::remove_dir_all(&self.path);
    }
}

/// Write a skill directory with frontmatter + an extra file (for hash testing).
fn write_skill(root: &Path, dir: &str, name: &str, extra: Option<&str>) -> PathBuf {
    let dir = root.join(dir);
    fs::create_dir_all(&dir).unwrap();
    fs::write(
        dir.join("SKILL.md"),
        format!("---\nname: {name}\ndescription: Test skill {name}\n---\n# {name}\n"),
    )
    .unwrap();
    if let Some(content) = extra {
        fs::write(dir.join("reference.md"), content).unwrap();
    }
    dir
}

fn fresh_service(label: &str) -> (TempHome, Service, std::sync::MutexGuard<'static, ()>) {
    let lock = lock_home();
    let home = TempHome::new(label);
    let sqlite = fsutil::default_sqlite_path();
    let svc = Service::new(&sqlite, fsutil::home()).unwrap();
    svc.init().unwrap();
    (home, svc, lock)
}

fn add_center_test_skill(svc: &Service, source_dir: &str, skill_id: &str) -> PathBuf {
    let source = write_skill(
        &svc.home.join("test-sources"),
        source_dir,
        skill_id,
        Some("center"),
    );
    svc.execute_add_center_skill(
        AddCenterSkillInput {
            source_path: source.display().to_string(),
            source_type: "local_folder".to_string(),
            source_uri: None,
            imported_from_agent: None,
            imported_from_path: None,
            multi: None,
            import_mode: None,
        },
        vec![],
    )
    .unwrap();
    PathBuf::from(svc.get_skill_detail(skill_id).unwrap().summary.center_path)
}

#[test]
fn offline_skill_pack_round_trips_custom_files_and_preserves_conflicting_skills() {
    let transfer =
        crate::skills::installer::TempInstallDir::create_in(&std::env::temp_dir()).unwrap();
    let path = transfer.path().join("技能包.agentbro-pack.zip");
    let swapped = transfer.path().join("other.zip");
    let source = SkillPackGitHubSource {
        repository: "example/workflows".into(),
        commit: "a".repeat(40),
        skill_path: "skills/审阅 模板/SKILL.md".into(),
    };
    let manifest = SkillPackManifest {
        format: "agentbro-skill-pack".into(),
        version: 4,
        name: "Portable local Skills".into(),
        description: "Includes the author’s files".into(),
        tags: vec!["migration".into()],
        skill_ids: vec!["portable-clash".into(), "portable-missing".into()],
        skill_fingerprints: Default::default(),
        skill_sources: Default::default(),
        suggested_agent_ids: vec!["claude-code".into(), "qoder-desktop".into()],
    };
    {
        let (_home, sender, _lock) = fresh_service("pack-zip-sender");
        let clash = add_center_test_skill(&sender, "bundle-clash", "portable-clash");
        fs::write(clash.join("reference.md"), b"sender content\r\n").unwrap();
        let missing = add_center_test_skill(&sender, "bundle-missing", "portable-missing");
        fs::create_dir(missing.join("resources")).unwrap();
        fs::write(missing.join("resources/示例.bin"), b"\0\r\n").unwrap();
        sender.db().with_conn(|connection| {
            let recorded_uri = source.source_uri()?;
            for (id, uri) in [
                ("portable-clash", recorded_uri.clone()),
                ("portable-missing", format!("{recorded_uri}?query=private-fixture")),
            ] {
                connection.execute(
                    "UPDATE skill_sources SET source_type = 'github', source_uri = ?1, source_ref = ?2 WHERE skill_id = ?3",
                    params![uri, source.commit, id],
                ).map_err(|error| error.to_string())?;
            }
            Ok(())
        }).unwrap();
        sender.write_pack_archive(&path, manifest.clone()).unwrap();
        let original = fs::read(&path).unwrap();
        let mut changed = manifest.clone();
        changed.description.push('!');
        sender.write_pack_archive(&swapped, changed).unwrap();
        let mut incomplete = manifest.clone();
        incomplete.skill_ids.push("no-longer-in-library".into());
        assert!(sender.write_pack_archive(&path, incomplete).is_err());
        assert_eq!(fs::read(&path).unwrap(), original);
    }

    let review = super::pack_archive::Archive::open(&path).unwrap().review;
    #[cfg(not(unix))]
    assert!(review.executable_fingerprints.is_empty());
    assert_eq!(review.manifest.skill_ids, manifest.skill_ids);
    assert_eq!(
        review.manifest.suggested_agent_ids,
        manifest.suggested_agent_ids
    );
    assert_eq!(review.manifest.skill_fingerprints.len(), 2);
    assert_eq!(review.manifest.skill_sources.len(), 1);
    assert_eq!(
        review.manifest.skill_sources.get("portable-clash"),
        Some(&source)
    );
    let (_home, target, _lock) = fresh_service("pack-zip-target");
    let local = add_center_test_skill(&target, "target-local", "portable-clash");
    let restore = |skill_id: &str, destination_id: &str| SkillPackArchiveRestoreMember {
        skill_id: skill_id.into(),
        destination_id: destination_id.into(),
    };
    let requested = [
        restore("portable-clash", "portable-clash"),
        restore("portable-missing", "portable-missing"),
    ];
    assert!(target
        .restore_archived_pack_skills(&swapped, &review.revision, &requested)
        .unwrap_err()
        .contains("changed after preview"));
    assert!(!target
        .center_path()
        .unwrap()
        .join("portable-missing")
        .exists());
    let errors = target
        .restore_archived_pack_skills(&path, &review.revision, &requested)
        .unwrap();
    assert_eq!(errors.keys().collect::<Vec<_>>(), vec!["portable-clash"]);
    assert_eq!(fs::read(local.join("reference.md")).unwrap(), b"center");
    let names = [restore("portable-clash", "portable-clash-restored")];
    assert!(target
        .restore_archived_pack_skills(&path, &review.revision, &names)
        .unwrap()
        .is_empty());
    target.scan_center_into_db().unwrap();
    let center = target.center_path().unwrap();
    assert_eq!(
        fs::read(center.join("portable-missing/resources/示例.bin")).unwrap(),
        b"\0\r\n"
    );
    assert_eq!(
        fs::read(center.join("portable-clash-restored/reference.md")).unwrap(),
        b"sender content\r\n"
    );
    assert_eq!(fs::read(local.join("reference.md")).unwrap(), b"center");
    let restored = target
        .get_skill_detail("portable-clash-restored")
        .unwrap()
        .source
        .unwrap();
    assert_eq!(restored.source_type, "archive");
    assert_eq!(restored.source_uri, Some(source.source_uri().unwrap()));
    assert_eq!(restored.source_ref.as_deref(), Some(source.commit.as_str()));
    assert!(target
        .check_skill_source_update("portable-clash-restored", None)
        .unwrap_err()
        .contains("does not have a supported Git source"));
    let missing_source = target
        .get_skill_detail("portable-missing")
        .unwrap()
        .source
        .unwrap();
    assert_eq!(missing_source.source_uri, None);
    assert_eq!(missing_source.source_ref, None);

    let mut reexport = manifest.clone();
    reexport.version = 2;
    reexport.suggested_agent_ids.clear();
    reexport.skill_ids = vec!["portable-clash-restored".into()];
    let reexport_path = transfer.path().join("restored.zip");
    target.write_pack_archive(&reexport_path, reexport).unwrap();
    let reexported = super::pack_archive::Archive::open(&reexport_path)
        .unwrap()
        .review
        .manifest;
    assert_eq!(reexported.version, 3);
    assert_eq!(
        reexported.skill_sources.get("portable-clash-restored"),
        Some(&source)
    );

    let mut imported = review.manifest;
    imported.skill_ids[0] = "portable-clash-restored".into();
    let hash = imported
        .skill_fingerprints
        .remove("portable-clash")
        .unwrap();
    imported
        .skill_fingerprints
        .insert(imported.skill_ids[0].clone(), hash);
    let recorded_source = imported.skill_sources.remove("portable-clash").unwrap();
    imported
        .skill_sources
        .insert(imported.skill_ids[0].clone(), recorded_source);
    let reviewed = target
        .archive_skill_pack_fingerprints(&imported.skill_ids)
        .unwrap();
    let detail = target
        .import_reviewed_skill_pack(imported.clone(), &reviewed, false, true, None)
        .unwrap();
    assert_eq!(
        detail
            .members
            .into_iter()
            .map(|member| member.skill_id)
            .collect::<Vec<_>>(),
        imported.skill_ids
    );
}

#[cfg(unix)]
#[test]
fn offline_skill_pack_reviews_executable_permissions_and_restores_a_runnable_copy() {
    use std::os::unix::fs::PermissionsExt;

    let transfer =
        crate::skills::installer::TempInstallDir::create_in(&std::env::temp_dir()).unwrap();
    let path = transfer.path().join("script-pack.zip");
    let skill_id = "review-script";
    let script_name = "审阅.sh";
    let script_content = b"#!/bin/sh\nprintf 'ready\\n'\n";
    let manifest = SkillPackManifest {
        format: "agentbro-skill-pack".into(),
        version: 2,
        name: "Executable review".into(),
        description: String::new(),
        tags: vec![],
        skill_ids: vec![skill_id.into()],
        skill_fingerprints: Default::default(),
        skill_sources: Default::default(),
        suggested_agent_ids: vec![],
    };
    {
        let (_home, sender, _lock) = fresh_service("pack-executable-sender");
        let script = add_center_test_skill(&sender, skill_id, skill_id).join(script_name);
        fs::write(&script, script_content).unwrap();
        fs::set_permissions(&script, fs::Permissions::from_mode(0o755)).unwrap();
        sender.write_pack_archive(&path, manifest).unwrap();
    }

    let review = super::pack_archive::Archive::open(&path).unwrap().review;
    let (_home, target, _lock) = fresh_service("pack-executable-target");
    let original = add_center_test_skill(&target, skill_id, skill_id).join(script_name);
    fs::write(&original, script_content).unwrap();
    fs::set_permissions(&original, fs::Permissions::from_mode(0o644)).unwrap();
    let fingerprint = target
        .archive_skill_pack_fingerprints(&review.manifest.skill_ids)
        .unwrap();
    assert_eq!(
        fingerprint[0].fingerprint.as_ref(),
        review.manifest.skill_fingerprints.get(skill_id)
    );
    assert_ne!(
        fingerprint[0].executable_fingerprint.as_ref(),
        review.executable_fingerprints.get(skill_id)
    );
    let create = |reviewed: &[SkillPackFingerprint], keep_local| {
        target.import_reviewed_skill_pack(
            review.manifest.clone(),
            reviewed,
            keep_local,
            true,
            Some(&review.executable_fingerprints),
        )
    };
    assert!(create(&fingerprint, false)
        .unwrap_err()
        .contains("executable permissions differ"));
    assert_eq!(
        create(&fingerprint, true).unwrap().members[0].skill_id,
        skill_id
    );

    fs::set_permissions(&original, fs::Permissions::from_mode(0o700)).unwrap();
    assert!(create(&fingerprint, true)
        .unwrap_err()
        .contains("changed since review"));

    let destination_id = "review-script-restored";
    let restore = SkillPackArchiveRestoreMember {
        skill_id: skill_id.into(),
        destination_id: destination_id.into(),
    };
    assert!(target
        .restore_archived_pack_skills(&path, &review.revision, &[restore])
        .unwrap()
        .is_empty());
    let restored = target
        .center_path()
        .unwrap()
        .join(destination_id)
        .join(script_name);
    assert_eq!(
        fs::metadata(&restored).unwrap().permissions().mode() & 0o111,
        0o111
    );
    assert_eq!(
        fs::metadata(&original).unwrap().permissions().mode() & 0o111,
        0o100
    );
    let result = std::process::Command::new(restored).output().unwrap();
    assert!(result.status.success());
    assert_eq!(result.stdout, b"ready\n");
}

#[test]
fn offline_skill_pack_protects_case_collisions_before_and_after_review() {
    let transfer =
        crate::skills::installer::TempInstallDir::create_in(&std::env::temp_dir()).unwrap();
    let path = transfer.path().join("case.agentbro-pack.zip");
    let archive_id = "Portable-Skill";
    let local_id = "portable-skill";
    let missing_id = "second-skill";
    let alias = "Portable-Skill-copy";
    let archive_ids = vec![archive_id.into(), missing_id.into()];
    {
        let (_home, sender, _lock) = fresh_service("portable-case-sender");
        let directory = add_center_test_skill(&sender, "portable-source", archive_id);
        fs::write(directory.join("reference.md"), b"archived bytes").unwrap();
        add_center_test_skill(&sender, "portable-second-source", missing_id);
        sender
            .write_pack_archive(
                &path,
                SkillPackManifest {
                    format: "agentbro-skill-pack".into(),
                    version: 2,
                    name: "Case conflict fixture".into(),
                    description: String::new(),
                    tags: vec![],
                    skill_ids: archive_ids.clone(),
                    skill_fingerprints: Default::default(),
                    skill_sources: Default::default(),
                    suggested_agent_ids: vec![],
                },
            )
            .unwrap();
    }
    let archive = super::pack_archive::Archive::open(&path).unwrap().review;
    let (_home, target, _lock) = fresh_service("portable-case-target");
    let local = add_center_test_skill(&target, "portable-local", local_id);
    let center = target.center_path().unwrap();
    let json_review = target.skill_pack_fingerprints(&archive_ids, false).unwrap();
    assert_eq!(json_review[0].occupied_by.as_deref(), Some(local_id));
    let preview = target
        .archive_skill_pack_fingerprints(&archive_ids)
        .unwrap();
    assert_eq!(preview[0].occupied_by.as_deref(), Some(local_id));
    assert!(!preview[0].missing && preview[0].fingerprint.is_none());
    assert!(preview[1].missing);

    let restore = |skill_id: &str, destination_id: &str| SkillPackArchiveRestoreMember {
        skill_id: skill_id.into(),
        destination_id: destination_id.into(),
    };
    let occupied = target
        .restore_archived_pack_skills(&path, &archive.revision, &[restore(archive_id, archive_id)])
        .unwrap();
    assert!(occupied[archive_id].contains(local_id));

    let late_name = "SECOND-SKILL";
    let late = write_skill(&center, late_name, late_name, Some("appeared after review"));
    let occupied = target
        .restore_archived_pack_skills(&path, &archive.revision, &[restore(missing_id, missing_id)])
        .unwrap();
    assert!(occupied[missing_id].contains(late_name));
    let comparison = target
        .archive_skill_pack_fingerprints(&archive_ids)
        .unwrap();
    assert_eq!(comparison[1].occupied_by.as_deref(), Some(late_name));
    assert_eq!(
        fs::read(late.join("reference.md")).unwrap(),
        b"appeared after review"
    );

    let second_alias = "second-skill-copy";
    assert!(target
        .restore_archived_pack_skills(
            &path,
            &archive.revision,
            &[
                restore(archive_id, alias),
                restore(missing_id, second_alias)
            ],
        )
        .unwrap()
        .is_empty());
    assert_eq!(fs::read(local.join("reference.md")).unwrap(), b"center");
    assert_eq!(
        fs::read(center.join(alias).join("reference.md")).unwrap(),
        b"archived bytes"
    );
    assert_eq!(
        target.get_skill_detail(local_id).unwrap().summary.id,
        local_id
    );
    let mut manifest = archive.manifest;
    for (id, destination) in [(archive_id, alias), (missing_id, second_alias)] {
        let hash = manifest.skill_fingerprints.remove(id).unwrap();
        manifest.skill_fingerprints.insert(destination.into(), hash);
    }
    manifest.skill_ids = vec![alias.into(), second_alias.into()];
    let reviewed = target
        .archive_skill_pack_fingerprints(&manifest.skill_ids)
        .unwrap();
    let pack = target
        .import_reviewed_skill_pack(manifest, &reviewed, false, true, None)
        .unwrap();
    assert_eq!(
        pack.members
            .into_iter()
            .map(|member| member.skill_id)
            .collect::<Vec<_>>(),
        vec![alias, second_alias]
    );
}

#[test]
fn pack_manifest_verifies_live_skill_files_before_import() {
    let (_home, svc, _lock) = fresh_service("pack-content-review");
    let directory = add_center_test_skill(&svc, "sender-folder", "review");
    fs::remove_file(directory.join("reference.md")).unwrap();
    let docs = directory.join("docs");
    fs::create_dir(&docs).unwrap();
    fs::write(
        directory.join("SKILL.md"),
        b"---\nname: review\n---\nReview\n",
    )
    .unwrap();
    fs::write(docs.join("data.bin"), b"\0\r\n").unwrap();
    fs::write(docs.join("metadata.json"), b"{\"task\":\"review\"}\n").unwrap();
    let mut text = vec![b'x'; 65_535];
    text.extend_from_slice(b"\nreference\r");
    fs::write(docs.join("notes.txt"), &text).unwrap();
    let mut manifest = SkillPackManifest {
        format: "agentbro-skill-pack".to_string(),
        version: 2,
        name: "Shared review".to_string(),
        description: String::new(),
        tags: vec![],
        skill_ids: vec!["review".to_string()],
        skill_fingerprints: Default::default(),
        skill_sources: Default::default(),
        suggested_agent_ids: Vec::new(),
    };
    let reviewed = svc
        .skill_pack_fingerprints(&manifest.skill_ids, false)
        .unwrap();
    let expected = "f01a46a872990d61dbb42eb09dcd3d38051e4fa727ddca5a2da56d81968be8ef";
    assert_eq!(reviewed[0].fingerprint.as_deref(), Some(expected));
    manifest
        .skill_fingerprints
        .insert("review".to_string(), expected.to_string());
    let initial_packs = svc.list_skill_packs().unwrap().len();

    text[0] = b'y';
    fs::write(docs.join("notes.txt"), &text).unwrap();
    let error = svc
        .import_reviewed_skill_pack(manifest.clone(), &reviewed, true, false, None)
        .unwrap_err();
    assert!(error.contains("changed since review"));
    let updated = svc
        .skill_pack_fingerprints(&manifest.skill_ids, false)
        .unwrap();
    assert_ne!(reviewed, updated);
    let error = svc
        .import_reviewed_skill_pack(manifest.clone(), &updated, false, false, None)
        .unwrap_err();
    assert!(error.contains("Confirm the local copy"));
    assert_eq!(svc.list_skill_packs().unwrap().len(), initial_packs);

    let pack = svc
        .import_reviewed_skill_pack(manifest, &updated, true, false, None)
        .unwrap();
    assert_eq!(pack.name, "Shared review");
    assert_eq!(pack.members[0].skill_id, "review");
    assert!(!pack.members[0].missing);
    assert!(pack.applied_agents.is_empty());
    assert_eq!(fs::read(docs.join("notes.txt")).unwrap(), text);

    fs::remove_file(directory.join("SKILL.md")).unwrap();
    let occupied = svc
        .skill_pack_fingerprints(&["review".to_string()], false)
        .unwrap();
    assert!(!occupied[0].missing);
    assert_eq!(occupied[0].occupied_by.as_deref(), Some("review"));
    assert_eq!(occupied[0].fingerprint, None);
}

#[test]
fn pack_recheck_discovers_a_manually_copied_skill_in_a_cold_library() {
    let (_home, svc, _lock) = fresh_service("pack-recheck-manual-copy");
    let center = svc.center_path().unwrap();
    let skill_ids = vec!["manual-review".to_string()];
    let initial_review = svc.skill_pack_fingerprints(&skill_ids, false).unwrap();
    assert!(initial_review[0].missing);

    let skill = write_skill(&center, "copied-folder", "manual-review", Some("copied"));
    let fingerprint = super::project_lock::fingerprint_canonical_skill_directory(
        &skill.canonicalize().unwrap(),
        false,
    )
    .unwrap();
    let manifest = SkillPackManifest {
        format: "agentbro-skill-pack".to_string(),
        version: 2,
        name: "Portable review".to_string(),
        description: String::new(),
        tags: Vec::new(),
        skill_ids,
        skill_fingerprints: [(String::from("manual-review"), fingerprint.clone())].into(),
        skill_sources: Default::default(),
        suggested_agent_ids: Vec::new(),
    };

    let reviewed = svc
        .skill_pack_fingerprints(&manifest.skill_ids, false)
        .unwrap();
    assert!(!reviewed[0].missing);
    assert_eq!(
        reviewed[0].fingerprint.as_deref(),
        Some(fingerprint.as_str())
    );
    let pack = svc
        .import_reviewed_skill_pack(manifest, &reviewed, false, false, None)
        .unwrap();
    assert_eq!(pack.members[0].skill_id, "manual-review");
    assert!(!pack.members[0].missing);
    assert!(skill.join("SKILL.md").is_file());
}

#[test]
fn pack_restore_checks_the_pinned_git_content_before_installing() {
    let (home, svc, _lock) = fresh_service("pinned-pack-restore");
    let upstream = home.path.join("upstream");
    let skill = write_skill(&upstream, "skills/审阅", "review", Some("recorded"));
    fs::create_dir(skill.join("output")).unwrap();
    fs::write(
        skill.join("output/generated.txt"),
        "included by SSH imports",
    )
    .unwrap();
    let git = |args: &[&str]| {
        let output = std::process::Command::new("git")
            .current_dir(&upstream)
            .args([
                "-c",
                "user.name=AgentBro Fixture",
                "-c",
                "user.email=fixture@example.invalid",
            ])
            .args(args)
            .output()
            .unwrap();
        assert!(
            output.status.success(),
            "{}",
            String::from_utf8_lossy(&output.stderr)
        );
        String::from_utf8(output.stdout).unwrap().trim().to_string()
    };
    git(&["init", "-b", "main"]);
    git(&["add", "--force", "."]);
    git(&["commit", "-m", "recorded"]);
    let commit = git(&["rev-parse", "HEAD"]);
    let expected = super::project_lock::fingerprint_canonical_skill_directory(
        &skill.canonicalize().unwrap(),
        false,
    )
    .unwrap();
    fs::write(skill.join("reference.md"), "later version").unwrap();
    git(&["add", "."]);
    git(&["commit", "-m", "later"]);
    let pin = SkillPackGitHubSource {
        repository: "example/workflows".to_string(),
        commit,
        skill_path: "skills/审阅/SKILL.md".to_string(),
    };
    let skill_id = "team-review".to_string();
    let mut manifest = SkillPackManifest {
        format: "agentbro-skill-pack".to_string(),
        version: 3,
        name: "Team workflows".to_string(),
        description: String::new(),
        tags: Vec::new(),
        skill_ids: vec![skill_id.clone()],
        skill_fingerprints: [(skill_id.clone(), "0".repeat(64))].into(),
        skill_sources: [(skill_id.clone(), pin.clone())].into(),
        suggested_agent_ids: Vec::new(),
    };
    let fetch = |url: &str, revision: &str| {
        assert_eq!(url, "https://github.com/example/workflows.git");
        assert_eq!(revision, pin.commit);
        crate::skills::installer::checkout_skill_lock_ref(upstream.to_str().unwrap(), revision)
    };
    let destination = svc.center_path().unwrap().join(&skill_id);
    let error = svc
        .restore_pack_skill_with(&manifest, &skill_id, fetch)
        .unwrap_err();
    assert!(error.contains("does not match the recorded fingerprint"));
    assert!(!destination.exists());

    manifest
        .skill_fingerprints
        .insert(skill_id.clone(), expected.clone());
    let pack_file = home.path.join("pack.json");
    super::pack_manifest::write(&pack_file, &manifest).unwrap();
    assert_eq!(super::pack_manifest::read(&pack_file).unwrap(), manifest);
    svc.restore_pack_skill_with(&manifest, &skill_id, fetch)
        .unwrap();
    assert_eq!(
        fs::read_to_string(destination.join("reference.md")).unwrap(),
        "recorded"
    );
    assert!(destination.join("output/generated.txt").is_file());
    let error = svc
        .restore_pack_skill_with(&manifest, &skill_id, |_, _| {
            panic!("would fetch an existing Skill")
        })
        .unwrap_err();
    assert!(error.contains("already exists"));
    assert_eq!(
        fs::read_to_string(destination.join("reference.md")).unwrap(),
        "recorded"
    );

    let exported = svc
        .skill_pack_fingerprints_with(&manifest.skill_ids, true, fetch)
        .unwrap();
    assert_eq!(exported[0].source.as_ref(), Some(&pin));
    let reviewed = svc
        .skill_pack_fingerprints(&manifest.skill_ids, false)
        .unwrap();
    assert_eq!(reviewed[0].source, None);
    assert_eq!(reviewed[0].fingerprint.as_deref(), Some(expected.as_str()));
    let unchanged = "unchanged-review".to_string();
    let mut pair = manifest.clone();
    pair.skill_ids.push(unchanged.clone());
    pair.skill_fingerprints
        .insert(unchanged.clone(), expected.clone());
    pair.skill_sources.insert(unchanged.clone(), pin.clone());
    svc.restore_pack_skill_with(&pair, &unchanged, fetch)
        .unwrap();
    let pack = svc
        .import_reviewed_skill_pack(manifest, &reviewed, false, false, None)
        .unwrap();
    assert_eq!(pack.members[0].skill_id, skill_id);

    fs::write(destination.join("reference.md"), "edited after restore").unwrap();
    let mut fetch_count = 0;
    let edited = svc
        .skill_pack_fingerprints_with(&pair.skill_ids, true, |url, revision| {
            fetch_count += 1;
            fetch(url, revision)
        })
        .unwrap();
    assert_ne!(edited[0].fingerprint.as_deref(), Some(expected.as_str()));
    assert!(edited[0].source.is_none());
    assert_eq!(edited[1].source.as_ref(), Some(&pin));
    assert_eq!(fetch_count, 1);

    let offline = svc
        .skill_pack_fingerprints_with(&pair.skill_ids, true, |_, _| {
            Err("Repository unavailable".to_string())
        })
        .unwrap();
    assert_eq!(offline[0], edited[0]);
    assert_eq!(offline[1].fingerprint, edited[1].fingerprint);
    assert!(offline[1].source.is_none());
    assert_eq!(
        fs::read_to_string(destination.join("reference.md")).unwrap(),
        "edited after restore"
    );

    let manifest_for = |id: &str| SkillPackManifest {
        skill_ids: vec![id.into()],
        skill_fingerprints: [(id.into(), expected.clone())].into(),
        skill_sources: [(id.into(), pin.clone())].into(),
        ..pair.clone()
    };
    let occupied_id = "TEAM-REVIEW";
    let conflict = svc
        .skill_pack_fingerprints(&[occupied_id.into()], false)
        .unwrap()
        .remove(0);
    assert_eq!(conflict.occupied_by.as_deref(), Some(skill_id.as_str()));
    assert!(!conflict.missing && conflict.fingerprint.is_none());
    let error = svc
        .restore_pack_skill_with(&manifest_for(occupied_id), occupied_id, |_, _| {
            panic!("would fetch a Skill whose destination is occupied")
        })
        .unwrap_err();
    assert!(error.contains("occupied by 'team-review'"), "{error}");

    let center = svc.center_path().unwrap();
    let late_id = "Fresh-Review";
    let error = svc
        .restore_pack_skill_with(&manifest_for(late_id), late_id, |url, revision| {
            let checkout = fetch(url, revision)?;
            write_skill(&center, "fresh-review", "fresh-review", Some("local"));
            Ok(checkout)
        })
        .unwrap_err();
    assert!(error.contains("occupied by 'fresh-review'"), "{error}");
    let renamed = "team-review-copy";
    svc.restore_pack_skill_with(&manifest_for(renamed), renamed, fetch)
        .unwrap();
    assert_eq!(
        fs::read_to_string(center.join(renamed).join("reference.md")).unwrap(),
        "recorded"
    );
    assert_eq!(
        fs::read_to_string(center.join("fresh-review/reference.md")).unwrap(),
        "local"
    );
}

fn insert_shared_managed_target(
    svc: &Service,
    target_id: &str,
    skill_id: &str,
    target_path: &Path,
    actual_mode: &str,
) {
    let source_hash = svc.get_skill_detail(skill_id).unwrap().summary.current_hash;
    let current_hash = (actual_mode == "copy").then(|| fsutil::hash_dir(target_path));
    svc.db()
        .with_conn(|connection| {
            connection
                .execute(
                    "INSERT INTO skill_targets(id, skill_id, agent_id, target_path, install_mode, actual_mode, source_hash, current_hash, status, created_at, updated_at)
                     VALUES (?1, ?2, 'agents', ?3, ?4, ?4, ?5, ?6, 'ok', '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z')",
                    params![
                        target_id,
                        skill_id,
                        target_path.display().to_string(),
                        actual_mode,
                        source_hash,
                        current_hash,
                    ],
                )
                .map(|_| ())
                .map_err(|error| error.to_string())
        })
        .unwrap();
}

// ── Hash stability ────────────────────────────────────────────────

#[test]
fn hash_is_stable_and_ignores_noise() {
    let _g = lock_home();
    let home = TempHome::new("hash");
    let a = write_skill(&home.path.join("src"), "alpha", "alpha", Some("body"));
    let h1 = fsutil::hash_dir(&a);
    // add a .DS_Store — must not change hash
    fs::write(a.join(".DS_Store"), "noise").unwrap();
    fs::create_dir_all(a.join(".venv/lib")).unwrap();
    fs::write(a.join(".venv/lib/runtime.py"), "generated").unwrap();
    fs::create_dir_all(a.join("output/renders")).unwrap();
    fs::write(a.join("output/renders/preview.mp4"), "generated").unwrap();
    let h2 = fsutil::hash_dir(&a);
    assert_eq!(h1, h2, "generated entries must be ignored");
    // change real content — hash must change
    fs::write(a.join("reference.md"), "changed").unwrap();
    let h3 = fsutil::hash_dir(&a);
    assert_ne!(h1, h3, "content change must change hash");
    // order independence: two skills swapped
    let dir1 = home.path.join("multi/x");
    let dir2 = home.path.join("multi/y");
    fs::create_dir_all(&dir1).unwrap();
    fs::write(dir1.join("SKILL.md"), "---\nname: x\n---\n").unwrap();
    fs::create_dir_all(&dir2).unwrap();
    fs::write(dir2.join("SKILL.md"), "---\nname: y\n---\n").unwrap();
    let multi = home.path.join("multi");
    let mh1 = fsutil::hash_dir(&multi);
    let mh2 = fsutil::hash_dir(&multi);
    assert_eq!(mh1, mh2);
}

#[test]
fn sanitize_id_normalizes_segments() {
    assert_eq!(fsutil::sanitize_id("My Cool Skill!"), "My-Cool-Skill");
    assert_eq!(
        fsutil::sanitize_id("github.code.review"),
        "github-code-review"
    );
    assert_eq!(fsutil::sanitize_id("  --weird--  "), "weird");
}

// ── Add to center + source conflict ──────────────────────────────

#[test]
fn add_center_skill_creates_and_updates() {
    let (_home, svc, _lock) = fresh_service("add");
    let src = write_skill(
        &svc.home.join("incoming"),
        "gh-review",
        "github-code-review",
        Some("v1"),
    );
    let preview = svc
        .preview_add_center_skill(AddCenterSkillInput {
            source_path: src.display().to_string(),
            source_type: "local_folder".to_string(),
            source_uri: Some("file://incoming".to_string()),
            imported_from_agent: None,
            imported_from_path: None,
            multi: None,
            import_mode: None,
        })
        .unwrap();
    assert_eq!(preview.candidates.len(), 1);
    assert_eq!(preview.candidates[0].action, "create");
    assert!(preview.blockers.is_empty());

    let result = svc
        .execute_add_center_skill(
            AddCenterSkillInput {
                source_path: src.display().to_string(),
                source_type: "local_folder".to_string(),
                source_uri: Some("file://incoming".to_string()),
                imported_from_agent: None,
                imported_from_path: None,
                multi: None,
                import_mode: None,
            },
            vec![],
        )
        .unwrap();
    assert_eq!(result.skill_ids, vec!["github-code-review".to_string()]);

    let skills = svc.list_center_skills().unwrap();
    assert_eq!(skills.len(), 1);
    assert_eq!(skills[0].id, "github-code-review");

    let unchanged_preview = svc
        .preview_add_center_skill(AddCenterSkillInput {
            source_path: src.display().to_string(),
            source_type: "local_folder".to_string(),
            source_uri: Some("file://incoming".to_string()),
            imported_from_agent: None,
            imported_from_path: None,
            multi: None,
            import_mode: None,
        })
        .unwrap();
    assert_eq!(unchanged_preview.unchanged_count, 1);
    assert!(unchanged_preview.candidates.is_empty());

    let result2 = svc
        .execute_add_center_skill(
            AddCenterSkillInput {
                source_path: src.display().to_string(),
                source_type: "local_folder".to_string(),
                source_uri: Some("file://incoming".to_string()),
                imported_from_agent: None,
                imported_from_path: None,
                multi: None,
                import_mode: None,
            },
            vec![],
        )
        .unwrap();
    assert!(result2.skill_ids.is_empty());
    assert!(result2.updated.is_empty());
    assert!(result2.skipped.is_empty());
    assert_eq!(svc.list_center_skills().unwrap().len(), 1);

    fs::write(src.join("reference.md"), "v2").unwrap();
    let changed_preview = svc
        .preview_add_center_skill(AddCenterSkillInput {
            source_path: src.display().to_string(),
            source_type: "local_folder".to_string(),
            source_uri: Some("file://incoming".to_string()),
            imported_from_agent: None,
            imported_from_path: None,
            multi: None,
            import_mode: None,
        })
        .unwrap();
    assert_eq!(changed_preview.unchanged_count, 0);
    assert_eq!(changed_preview.candidates.len(), 1);
    assert_eq!(changed_preview.candidates[0].action, "update");

    let changed_result = svc
        .execute_add_center_skill(
            AddCenterSkillInput {
                source_path: src.display().to_string(),
                source_type: "local_folder".to_string(),
                source_uri: Some("file://incoming".to_string()),
                imported_from_agent: None,
                imported_from_path: None,
                multi: None,
                import_mode: None,
            },
            vec![],
        )
        .unwrap();
    assert_eq!(
        changed_result.updated,
        vec!["github-code-review".to_string()]
    );
}

#[test]
fn add_center_skill_can_link_to_local_source() {
    let (_home, svc, _lock) = fresh_service("add-link");
    let src = write_skill(
        &svc.home.join("dev-skills"),
        "live-review",
        "live-review",
        Some("v1"),
    );

    let result = svc
        .execute_add_center_skill(
            AddCenterSkillInput {
                source_path: src.display().to_string(),
                source_type: "local_folder".to_string(),
                source_uri: Some(src.display().to_string()),
                imported_from_agent: None,
                imported_from_path: None,
                multi: None,
                import_mode: Some("link".to_string()),
            },
            vec![],
        )
        .unwrap();

    assert_eq!(result.skill_ids, vec!["live-review".to_string()]);
    let center_skill = fsutil::default_center_path().join("live-review");
    assert!(center_skill.is_symlink());
    assert_eq!(fs::read_link(&center_skill).unwrap(), src);

    fs::write(
        src.join("SKILL.md"),
        "---\nname: live-review\ndescription: linked source\n---\n# updated\n",
    )
    .unwrap();
    let center_doc = fs::read_to_string(center_skill.join("SKILL.md")).unwrap();
    assert!(center_doc.contains("# updated"));

    let linked_preview = svc
        .preview_add_center_skill(AddCenterSkillInput {
            source_path: src.display().to_string(),
            source_type: "local_folder".to_string(),
            source_uri: Some(src.display().to_string()),
            imported_from_agent: None,
            imported_from_path: None,
            multi: None,
            import_mode: Some("link".to_string()),
        })
        .unwrap();
    assert_eq!(linked_preview.unchanged_count, 1);
    assert!(linked_preview.candidates.is_empty());

    let copy_preview = svc
        .preview_add_center_skill(AddCenterSkillInput {
            source_path: src.display().to_string(),
            source_type: "local_folder".to_string(),
            source_uri: Some(src.display().to_string()),
            imported_from_agent: None,
            imported_from_path: None,
            multi: None,
            import_mode: Some("copy".to_string()),
        })
        .unwrap();
    assert_eq!(copy_preview.candidates.len(), 1);
    assert_eq!(copy_preview.candidates[0].action, "update");
}

#[test]
fn center_import_can_copy_a_nested_source_before_replacing_its_parent() {
    let (_home, svc, _lock) = fresh_service("overwrite-from-nested");
    let center = add_center_test_skill(&svc, "source", "review");
    let source = write_skill(&center, "incoming", "review", Some("replacement"));
    let result = overwrite_review_skill(&svc, &source, "copy").unwrap();

    assert_eq!(result.updated, ["review"]);
    assert_eq!(
        fs::read_to_string(center.join("reference.md")).unwrap(),
        "replacement"
    );
}

#[test]
fn center_import_rejects_a_link_to_a_source_inside_the_replaced_skill() {
    let (_home, svc, _lock) = fresh_service("overwrite-link-to-nested");
    let center = add_center_test_skill(&svc, "source", "review");
    let source = write_skill(&center, "incoming", "review", Some("replacement"));

    assert!(overwrite_review_skill(&svc, &source, "link").is_err());
    assert_eq!(
        fs::read_to_string(center.join("reference.md")).unwrap(),
        "center"
    );
    assert!(source.join("SKILL.md").is_file());
}

#[test]
#[cfg(unix)]
fn center_import_keeps_the_previous_skill_when_the_prepared_copy_is_incomplete() {
    let (_home, svc, _lock) = fresh_service("overwrite-incomplete-copy");
    let center = add_center_test_skill(&svc, "source", "review");
    let source = svc.home.join("incoming");
    fs::create_dir(&source).unwrap();
    std::os::unix::fs::symlink(center.join("SKILL.md"), source.join("SKILL.md")).unwrap();

    let error = overwrite_review_skill(&svc, &source, "copy").unwrap_err();
    assert!(error.contains("missing SKILL.md"));
    assert!(center.join("SKILL.md").is_file());
    assert_eq!(
        fs::read_to_string(center.join("reference.md")).unwrap(),
        "center"
    );
}

#[test]
fn center_import_restores_the_previous_skill_when_recording_the_source_fails() {
    let (_home, svc, _lock) = fresh_service("overwrite-source-write-failure");
    let center = add_center_test_skill(&svc, "source", "review");
    let source = write_skill(&svc.home, "incoming", "review", Some("replacement"));
    let original_source = svc
        .get_skill_detail("review")
        .unwrap()
        .source
        .unwrap()
        .source_uri;
    svc.db
        .with_conn(|connection| {
            connection
                .execute_batch(
                    "CREATE TRIGGER reject_skill_import BEFORE INSERT ON skill_sources
             BEGIN SELECT RAISE(ABORT, 'source write blocked'); END;",
                )
                .map_err(|error| error.to_string())
        })
        .unwrap();

    let error = overwrite_review_skill(&svc, &source, "copy").unwrap_err();
    assert!(error.contains("source write blocked"));
    assert_eq!(
        fs::read_to_string(center.join("reference.md")).unwrap(),
        "center"
    );
    assert_eq!(
        svc.get_skill_detail("review")
            .unwrap()
            .source
            .unwrap()
            .source_uri,
        original_source
    );
}

fn overwrite_review_skill(
    svc: &Service,
    source: &Path,
    mode: &str,
) -> Result<AddCenterSkillResult, String> {
    svc.execute_add_center_skill(
        AddCenterSkillInput {
            source_path: source.display().to_string(),
            source_type: "local_folder".to_string(),
            source_uri: None,
            imported_from_agent: None,
            imported_from_path: None,
            multi: None,
            import_mode: Some(mode.to_string()),
        },
        vec![AddCenterSkillDecision {
            skill_id: "review".to_string(),
            proposed_skill_id: None,
            resolution: "update".to_string(),
        }],
    )
}

#[test]
fn local_parent_import_matches_existing_child_source() {
    let (_home, svc, _lock) = fresh_service("parent-child-source");
    let root = svc.home.join("dev-skills");
    let alpha = write_skill(&root, "alpha-review", "alpha-review", Some("v1"));
    let beta = write_skill(&root, "beta-review", "beta-review", Some("v1"));

    svc.execute_add_center_skill(
        AddCenterSkillInput {
            source_path: alpha.display().to_string(),
            source_type: "local_folder".to_string(),
            source_uri: Some(alpha.display().to_string()),
            imported_from_agent: None,
            imported_from_path: None,
            multi: None,
            import_mode: Some("link".to_string()),
        },
        vec![],
    )
    .unwrap();

    let preview = svc
        .preview_add_center_skill(AddCenterSkillInput {
            source_path: root.display().to_string(),
            source_type: "local_folder".to_string(),
            source_uri: Some(root.display().to_string()),
            imported_from_agent: None,
            imported_from_path: None,
            multi: Some(true),
            import_mode: Some("link".to_string()),
        })
        .unwrap();

    assert!(
        preview.blockers.is_empty(),
        "parent folder import should not conflict with the same child source"
    );
    assert_eq!(preview.unchanged_count, 1);
    assert_eq!(preview.candidates.len(), 1);
    assert_eq!(preview.candidates[0].skill_id, "beta-review");
    assert_eq!(preview.candidates[0].action, "create");

    svc.execute_add_center_skill(
        AddCenterSkillInput {
            source_path: root.display().to_string(),
            source_type: "local_folder".to_string(),
            source_uri: Some(root.display().to_string()),
            imported_from_agent: None,
            imported_from_path: None,
            multi: Some(true),
            import_mode: Some("link".to_string()),
        },
        vec![],
    )
    .unwrap();

    let stored_beta_uri: String = svc
        .db
        .with_conn(|c| {
            c.query_row(
                "SELECT source_uri FROM skill_sources WHERE skill_id = 'beta-review'",
                [],
                |r| r.get(0),
            )
            .map_err(|e| e.to_string())
        })
        .unwrap();
    assert_eq!(stored_beta_uri, beta.display().to_string());
}

#[test]
#[cfg(target_os = "windows")]
fn windows_center_link_import_falls_back_to_copy() {
    let (_home, svc, _lock) = fresh_service("add-link-windows-copy");
    let src = write_skill(
        &svc.home.join("dev-skills"),
        "live-review",
        "live-review",
        Some("v1"),
    );

    let result = svc
        .execute_add_center_skill(
            AddCenterSkillInput {
                source_path: src.display().to_string(),
                source_type: "local_folder".to_string(),
                source_uri: Some(src.display().to_string()),
                imported_from_agent: None,
                imported_from_path: None,
                multi: None,
                import_mode: Some("link".to_string()),
            },
            vec![],
        )
        .unwrap();

    assert_eq!(result.skill_ids, vec!["live-review".to_string()]);
    let center_skill = fsutil::default_center_path().join("live-review");
    assert!(center_skill.join("SKILL.md").is_file());
    assert!(!center_skill.is_symlink());
}

#[test]
#[cfg(windows)]
fn windows_skill_paths_import_and_register_home_relative_paths() {
    let (_home, svc, _lock) = fresh_service("windows-home-relative");
    let project = svc.home.join("Local Project");
    write_skill(&project, "review", "review", Some("v1"));

    let result = svc
        .execute_add_center_skill(
            AddCenterSkillInput {
                source_path: r"~\Local Project\review".to_string(),
                source_type: "local_folder".to_string(),
                source_uri: None,
                imported_from_agent: None,
                imported_from_path: None,
                multi: None,
                import_mode: None,
            },
            vec![],
        )
        .unwrap();
    assert_eq!(result.skill_ids, ["review"]);

    let from_backslashes = svc.add_project(r"~\Local Project".to_string()).unwrap();
    let from_slashes = svc.add_project("~/Local Project".to_string()).unwrap();
    assert_eq!(from_backslashes.summary.id, from_slashes.summary.id);
    assert_eq!(
        Path::new(&from_backslashes.summary.root_path),
        project.canonicalize().unwrap()
    );
}

#[test]
fn linked_center_skill_file_tree_expands_source_directory() {
    let (_home, svc, _lock) = fresh_service("add-link-tree");
    let src = write_skill(
        &svc.home.join("dev-skills"),
        "live-tree",
        "live-tree",
        Some("reference"),
    );
    svc.execute_add_center_skill(
        AddCenterSkillInput {
            source_path: src.display().to_string(),
            source_type: "local_folder".to_string(),
            source_uri: Some(src.display().to_string()),
            imported_from_agent: None,
            imported_from_path: None,
            multi: None,
            import_mode: Some("link".to_string()),
        },
        vec![],
    )
    .unwrap();
    let center_skill = fsutil::default_center_path().join("live-tree");

    let tree = fsutil::build_file_tree(&center_skill, 4).unwrap();

    assert_eq!(tree.node_type, "dir");
    let children = tree.children.unwrap();
    assert!(children
        .iter()
        .any(|child| child.node_type == "file" && child.name == "SKILL.md"));
    assert!(children
        .iter()
        .any(|child| child.node_type == "file" && child.name == "reference.md"));
}

#[test]
fn same_name_different_source_is_blocked() {
    let (_home, svc, _lock) = fresh_service("conflict");
    let a = write_skill(&svc.home.join("a"), "sk", "shared", Some("from-a"));
    svc.execute_add_center_skill(
        AddCenterSkillInput {
            source_path: a.display().to_string(),
            source_type: "local_folder".to_string(),
            source_uri: Some("uri-a".to_string()),
            imported_from_agent: None,
            imported_from_path: None,
            multi: None,
            import_mode: None,
        },
        vec![],
    )
    .unwrap();

    // different source, same name → blocker
    let b = write_skill(&svc.home.join("b"), "sk2", "shared", Some("from-b"));
    let preview = svc
        .preview_add_center_skill(AddCenterSkillInput {
            source_path: b.display().to_string(),
            source_type: "github".to_string(),
            source_uri: Some("uri-b".to_string()),
            imported_from_agent: None,
            imported_from_path: None,
            multi: None,
            import_mode: None,
        })
        .unwrap();
    assert_eq!(preview.blockers.len(), 1);
    assert!(preview.candidates.is_empty());

    // executing without decision → error (no silent overwrite)
    let err = svc.execute_add_center_skill(
        AddCenterSkillInput {
            source_path: b.display().to_string(),
            source_type: "github".to_string(),
            source_uri: Some("uri-b".to_string()),
            imported_from_agent: None,
            imported_from_path: None,
            multi: None,
            import_mode: None,
        },
        vec![],
    );
    assert!(
        err.is_err(),
        "must refuse to auto-overwrite different source"
    );

    // rename decision → imports under new id
    let res = svc
        .execute_add_center_skill(
            AddCenterSkillInput {
                source_path: b.display().to_string(),
                source_type: "github".to_string(),
                source_uri: Some("uri-b".to_string()),
                imported_from_agent: None,
                imported_from_path: None,
                multi: None,
                import_mode: None,
            },
            vec![AddCenterSkillDecision {
                skill_id: "shared".to_string(),
                proposed_skill_id: Some("shared-github".to_string()),
                resolution: "create".to_string(),
            }],
        )
        .unwrap();
    assert_eq!(res.skill_ids, vec!["shared-github".to_string()]);
    let ids: Vec<_> = svc
        .list_center_skills()
        .unwrap()
        .into_iter()
        .map(|s| s.id)
        .collect();
    assert!(ids.contains(&"shared".to_string()));
    assert!(ids.contains(&"shared-github".to_string()));
}

#[test]
fn invalid_skill_dir_rejected() {
    let (_home, svc, _lock) = fresh_service("invalid");
    let bad = svc.home.join("no-skill-md");
    fs::create_dir_all(&bad).unwrap();
    fs::write(bad.join("readme.txt"), "not a skill").unwrap();
    let err = svc.preview_add_center_skill(AddCenterSkillInput {
        source_path: bad.display().to_string(),
        source_type: "local_folder".to_string(),
        source_uri: None,
        imported_from_agent: None,
        imported_from_path: None,
        multi: None,
        import_mode: None,
    });
    assert!(err.is_err());
}

// ── Distribution link/copy + actual_mode ─────────────────────────

#[test]
fn distribute_link_and_copy_record_actual_mode() {
    let (_home, svc, _lock) = fresh_service("distribute");
    let src = write_skill(&svc.home.join("s"), "rev", "release-checklist", Some("v1"));
    svc.execute_add_center_skill(
        AddCenterSkillInput {
            source_path: src.display().to_string(),
            source_type: "local_folder".to_string(),
            source_uri: None,
            imported_from_agent: None,
            imported_from_path: None,
            multi: None,
            import_mode: None,
        },
        vec![],
    )
    .unwrap();

    // link to claude-code
    let preview = svc
        .preview_distribute_skill(
            vec!["release-checklist".to_string()],
            vec!["claude-code".to_string()],
            "link".to_string(),
        )
        .unwrap();
    assert!(preview.blockers.is_empty());
    assert_eq!(preview.changes[0].action, "create");
    let preview = svc
        .execute_distribute_skill(preview, ClaimOrigin::Direct)
        .unwrap();
    let actual = &preview.changes[0].actual_mode;
    assert!(actual.as_deref() == Some("link") || actual.as_deref() == Some("copy"));

    let detail = svc.get_skill_detail("release-checklist").unwrap();
    assert_eq!(detail.targets.len(), 1);
    assert_eq!(detail.targets[0].claims.len(), 1);
    assert_eq!(detail.targets[0].claims[0].claim_type, "direct");

    // copy to codex
    let preview2 = svc
        .preview_distribute_skill(
            vec!["release-checklist".to_string()],
            vec!["codex".to_string()],
            "copy".to_string(),
        )
        .unwrap();
    let preview2 = svc
        .execute_distribute_skill(preview2, ClaimOrigin::Direct)
        .unwrap();
    assert_eq!(preview2.changes[0].actual_mode.as_deref(), Some("copy"));
    let detail = svc.get_skill_detail("release-checklist").unwrap();
    assert_eq!(detail.targets.len(), 2);
}

#[test]
fn windows_skill_paths_distribution_preserves_a_target_created_after_preview() {
    let (_home, svc, _lock) = fresh_service("late-distribution-target");
    let skill_id = "review";
    add_center_test_skill(&svc, "source", skill_id);
    let agent_id = "claude-code";
    let mode = if cfg!(windows) { "link" } else { "copy" };
    let preview = || {
        svc.preview_distribute_skill(
            vec![skill_id.to_string()],
            vec![agent_id.to_string()],
            mode.to_string(),
        )
        .unwrap()
    };
    let reviewed = preview();
    assert!(reviewed.blockers.is_empty());
    assert_eq!(reviewed.changes[0].action, "create");
    assert_eq!(reviewed.changes[0].actual_mode.as_deref(), Some("copy"));

    let target = Path::new(&reviewed.changes[0].target_path);
    let local = write_skill(target.parent().unwrap(), skill_id, skill_id, Some("local"));
    let error = svc
        .execute_distribute_skill(reviewed, ClaimOrigin::Direct)
        .unwrap_err();
    assert!(error.contains("already exists"), "{error}");
    assert_eq!(
        fs::read_to_string(local.join("reference.md")).unwrap(),
        "local"
    );
    assert!(svc.get_skill_detail(skill_id).unwrap().targets.is_empty());

    let mut refreshed = preview();
    assert!(refreshed.changes.is_empty());
    assert_eq!(refreshed.blockers.len(), 1);
    refreshed
        .blocker_decisions
        .push(DistributionBlockerDecision {
            skill_id: skill_id.to_string(),
            agent_id: agent_id.to_string(),
            action: "overwrite".to_string(),
        });
    svc.execute_distribute_skill(refreshed, ClaimOrigin::Direct)
        .unwrap();
    assert_eq!(
        fs::read_to_string(local.join("reference.md")).unwrap(),
        "center"
    );
    assert_eq!(svc.get_skill_detail(skill_id).unwrap().targets.len(), 1);
}

#[test]
fn windows_skill_paths_distribution_cleans_up_a_failed_new_copy() {
    let (_home, svc, _lock) = fresh_service("failed-distribution-copy");
    let center = add_center_test_skill(&svc, "source", "review");
    let preview = svc
        .preview_distribute_skill(
            vec!["review".to_string()],
            vec!["claude-code".to_string()],
            "copy".to_string(),
        )
        .unwrap();
    let target = PathBuf::from(&preview.changes[0].target_path);
    fs::remove_dir_all(center).unwrap();

    assert!(svc
        .execute_distribute_skill(preview, ClaimOrigin::Direct)
        .is_err());
    assert!(!target.exists());
    assert!(svc.get_skill_detail("review").unwrap().targets.is_empty());
}

#[test]
fn windows_skill_paths_distribution_rolls_back_a_new_copy_if_registration_fails() {
    let (_home, svc, _lock) = fresh_service("failed-distribution-registration");
    add_center_test_skill(&svc, "source", "review");
    let preview = svc
        .preview_distribute_skill(
            vec!["review".to_string()],
            vec!["claude-code".to_string()],
            "copy".to_string(),
        )
        .unwrap();
    let target = PathBuf::from(&preview.changes[0].target_path);
    svc.db()
        .with_conn(|connection| {
            connection
                .execute_batch(
                    "CREATE TRIGGER reject_new_target BEFORE INSERT ON skill_targets
                     BEGIN SELECT RAISE(ABORT, 'registration failed'); END;",
                )
                .map_err(|error| error.to_string())
        })
        .unwrap();

    let error = svc
        .execute_distribute_skill(preview, ClaimOrigin::Direct)
        .unwrap_err();
    assert!(error.contains("registration failed"), "{error}");
    assert!(!target.exists());
    assert!(svc.get_skill_detail("review").unwrap().targets.is_empty());
}

#[test]
fn windows_skill_paths_distribution_preserves_an_overwrite_when_the_source_is_missing() {
    for mode in ["copy", "link"] {
        let (_home, svc, _lock) = fresh_service("missing-overwrite-source");
        let center = add_center_test_skill(&svc, "source", "review");
        let local = write_skill(
            &svc.home.join(".claude/skills"),
            "review",
            "review",
            Some("local"),
        );
        let mut preview = svc
            .preview_distribute_skill(
                vec!["review".into()],
                vec!["claude-code".into()],
                mode.into(),
            )
            .unwrap();
        assert_eq!(preview.blockers.len(), 1);
        preview.blocker_decisions.push(DistributionBlockerDecision {
            skill_id: "review".into(),
            agent_id: "claude-code".into(),
            action: "overwrite".into(),
        });
        fs::rename(&center, center.with_file_name("moved-review")).unwrap();

        assert!(svc
            .execute_distribute_skill(preview, ClaimOrigin::Direct)
            .is_err());
        assert_eq!(
            fs::read_to_string(local.join("reference.md")).unwrap(),
            "local"
        );
        assert!(svc.get_skill_detail("review").unwrap().targets.is_empty());
    }
}

#[test]
fn windows_skill_paths_distribution_preserves_a_managed_copy_after_replacement_failure() {
    let (_home, svc, _lock) = fresh_service("failed-reinstall-registration");
    let center = add_center_test_skill(&svc, "source", "review");
    let preview = || {
        svc.preview_distribute_skill(
            vec!["review".into()],
            vec!["claude-code".into()],
            "copy".into(),
        )
        .unwrap()
    };
    svc.execute_distribute_skill(preview(), ClaimOrigin::Direct)
        .unwrap();
    let original = svc.get_skill_detail("review").unwrap().targets.remove(0);
    let destination = Path::new(&original.target_path);
    fs::write(center.join("reference.md"), "new center").unwrap();
    let review = preview();
    assert_eq!(review.changes[0].action, "reinstall");
    svc.db()
        .with_conn(|connection| {
            connection
                .execute_batch(
                    "CREATE TRIGGER reject_reinstall BEFORE INSERT ON skill_target_claims
                 BEGIN SELECT RAISE(ABORT, 'registration failed'); END;",
                )
                .map_err(|error| error.to_string())
        })
        .unwrap();

    let error = svc
        .execute_distribute_skill(review, ClaimOrigin::Pack("default".into()))
        .unwrap_err();
    assert!(error.contains("registration failed"), "{error}");
    assert_eq!(
        fs::read_to_string(destination.join("reference.md")).unwrap(),
        "center"
    );
    let restored = svc.get_skill_detail("review").unwrap().targets.remove(0);
    assert_eq!(restored.id, original.id);
    assert_eq!(restored.source_hash, original.source_hash);
    assert_eq!(restored.current_hash, original.current_hash);
    assert_eq!(restored.claims.len(), original.claims.len());
    assert_eq!(restored.claims[0].id, original.claims[0].id);
}

#[test]
fn windows_skill_paths_distribution_preserves_the_backup_if_publication_is_blocked() {
    let (_home, svc, _lock) = fresh_service("blocked-distribution-publication");
    let center = add_center_test_skill(&svc, "source", "review");
    let destination = write_skill(
        &svc.home.join(".claude/skills"),
        "review",
        "review",
        Some("local"),
    );
    let saved_previous = std::cell::RefCell::new(None);

    let error = fsutil::replace_skill_directory_checked(
        &destination,
        |pending| fsutil::copy_dir_recursive(&center, pending),
        |previous| {
            if previous != destination {
                saved_previous.replace(Some(previous.to_path_buf()));
                fs::create_dir(&destination).unwrap();
            }
            Ok(())
        },
        |()| Err::<(), _>("Unexpectedly replaced the new directory".into()),
    )
    .unwrap_err();

    let previous = saved_previous.into_inner().unwrap();
    assert!(error.contains("Skill recovery files are at"), "{error}");
    assert!(
        error.contains(&previous.parent().unwrap().display().to_string()),
        "{error}"
    );
    assert!(destination.read_dir().unwrap().next().is_none());
    assert_eq!(
        fs::read_to_string(previous.join("reference.md")).unwrap(),
        "local"
    );
}

#[test]
fn windows_skill_paths_distribution_requires_a_new_review_after_an_existing_copy_changes() {
    let (_home, svc, _lock) = fresh_service("edited-distribution-target");
    add_center_test_skill(&svc, "source", "review");
    let preview = || {
        svc.preview_distribute_skill(
            vec!["review".to_string()],
            vec!["claude-code".to_string()],
            "copy".to_string(),
        )
        .unwrap()
    };
    let install = preview();
    let copy_file = Path::new(&install.changes[0].target_path).join("reference.md");
    svc.execute_distribute_skill(install, ClaimOrigin::Direct)
        .unwrap();

    let reinstall = preview();
    assert_eq!(reinstall.changes[0].action, "reinstall");
    fs::write(&copy_file, "local edit").unwrap();
    let error = svc
        .execute_distribute_skill(reinstall, ClaimOrigin::Direct)
        .unwrap_err();
    assert!(error.contains("Preview distribution again"), "{error}");
    assert_eq!(fs::read_to_string(&copy_file).unwrap(), "local edit");

    let overwrite = || {
        let mut plan = preview();
        assert!(plan.changes.is_empty());
        assert_eq!(plan.blockers.len(), 1);
        plan.blocker_decisions.push(DistributionBlockerDecision {
            skill_id: "review".to_string(),
            agent_id: "claude-code".to_string(),
            action: "overwrite".to_string(),
        });
        plan
    };
    let reviewed = overwrite();
    fs::write(&copy_file, "second local edit").unwrap();
    let error = svc
        .execute_distribute_skill(reviewed, ClaimOrigin::Direct)
        .unwrap_err();
    assert!(error.contains("Preview distribution again"), "{error}");
    assert_eq!(fs::read_to_string(&copy_file).unwrap(), "second local edit");

    svc.execute_distribute_skill(overwrite(), ClaimOrigin::Direct)
        .unwrap();
    assert_eq!(fs::read_to_string(copy_file).unwrap(), "center");
}

#[test]
fn windows_skill_paths_distribution_preserves_reviewed_pack_members_and_target_content() {
    let (_home, svc, _lock) = fresh_service("reviewed-pack-distribution");
    add_center_test_skill(&svc, "source", "review");
    let preview = || {
        svc.preview_distribute_skill(
            vec!["review".to_string()],
            vec!["claude-code".to_string()],
            "copy".to_string(),
        )
        .unwrap()
    };
    let install = preview();
    let agent_target = PathBuf::from(&install.changes[0].target_path);
    svc.apply_reviewed_skill_pack("default", install, vec![])
        .unwrap();
    let refresh = preview();
    let copy_file = agent_target.join("reference.md");
    fs::write(&copy_file, "local edit").unwrap();
    let error = svc
        .apply_reviewed_skill_pack("default", refresh.clone(), vec![])
        .unwrap_err();
    assert!(error.contains("Preview distribution again"), "{error}");

    add_center_test_skill(&svc, "second-source", "another-skill");
    let error = svc
        .apply_reviewed_skill_pack("default", refresh, vec![])
        .unwrap_err();
    assert!(error.contains("membership changed"), "{error}");
    assert_eq!(fs::read_to_string(copy_file).unwrap(), "local edit");
    assert!(!agent_target.with_file_name("another-skill").exists());
}

#[test]
fn windows_skill_paths_use_the_configured_claude_profile() {
    struct RestoreConfigDir(Option<std::ffi::OsString>);

    impl Drop for RestoreConfigDir {
        fn drop(&mut self) {
            match self.0.as_ref() {
                Some(value) => std::env::set_var("CLAUDE_CONFIG_DIR", value),
                None => std::env::remove_var("CLAUDE_CONFIG_DIR"),
            }
        }
    }

    let _lock = lock_home();
    let home = TempHome::new("claude-profile");
    let _restore_config = RestoreConfigDir(std::env::var_os("CLAUDE_CONFIG_DIR"));
    let default_root = home.path.join(".claude");
    std::env::set_var("CLAUDE_CONFIG_DIR", &default_root);
    let svc = Service::new(&fsutil::default_sqlite_path(), fsutil::home()).unwrap();
    svc.init().unwrap();
    let source = add_center_test_skill(&svc, "source", "review");
    let preview = || {
        svc.preview_distribute_skill(
            vec!["review".into()],
            vec!["claude-code".into()],
            "copy".into(),
        )
        .unwrap()
    };
    svc.apply_reviewed_skill_pack("default", preview(), vec![])
        .unwrap();

    let configured_root = home.path.join("Claude profile with spaces");
    std::env::set_var("CLAUDE_CONFIG_DIR", &configured_root);
    let skills_dir = configured_root.join("skills");
    let target = skills_dir.join("review");
    let settings = configured_root.join("settings.json");
    let cache = configured_root.join("plugins/cache");
    let agent = svc.get_agent_detail("claude-code").unwrap();
    assert_eq!(
        agent.skills_dir.map(PathBuf::from),
        Some(skills_dir.clone())
    );
    assert_eq!(agent.config_path.map(PathBuf::from), Some(settings.clone()));
    assert_eq!(agent.plugin_dir.map(PathBuf::from), Some(cache.clone()));
    assert_eq!(
        crate::skills::agent_paths::paths_for_agent("claude-code").skill_dirs,
        vec![skills_dir.clone()]
    );

    let imported = write_skill(&skills_dir, "profile-local", "Profile local", None);
    svc.scan_one_agent_into_db("claude-code").unwrap();
    assert!(svc
        .list_unmanaged()
        .unwrap()
        .iter()
        .any(|item| item.agent_id.as_deref() == Some("claude-code")
            && Path::new(&item.path) == imported));
    let plan = preview();
    assert_eq!(plan.changes[0].action, "create");
    assert_eq!(Path::new(&plan.changes[0].target_path), target);
    assert!(!target.exists());
    svc.apply_reviewed_skill_pack("default", plan, vec![])
        .unwrap();
    let content = fs::read(source.join("SKILL.md")).unwrap();
    assert_eq!(fs::read(target.join("SKILL.md")).unwrap(), content);
    assert_eq!(
        fs::read(default_root.join("skills/review/SKILL.md")).unwrap(),
        content
    );
    let installed = svc.get_agent_detail("claude-code").unwrap();
    for expected in [default_root.join("skills/review"), target] {
        assert!(installed
            .skills
            .iter()
            .any(|skill| Path::new(&skill.target_path) == expected));
    }

    let manifest = cache.join("fixture/profile-tool/1.0/.claude-plugin/plugin.json");
    fs::create_dir_all(manifest.parent().unwrap()).unwrap();
    fs::write(&manifest, r#"{"name":"profile-tool","version":"1.0"}"#).unwrap();
    fs::write(&settings, r#"{"enabledPlugins":{"profile-tool":true}}"#).unwrap();
    let inventory = crate::skills::plugin_management::list_plugins(&svc, "claude-code").unwrap();
    assert_eq!(
        inventory.config_path.map(PathBuf::from),
        Some(settings.clone())
    );
    let plugin =
        crate::skills::plugin_management::get_plugin_detail(&svc, "claude-code", "profile-tool")
            .unwrap();
    assert_eq!(plugin.manifest_path.map(PathBuf::from), Some(manifest));
    let updated = crate::skills::plugin_management::set_plugin_enabled(
        &svc,
        "claude-code",
        "profile-tool",
        &inventory.revision,
        false,
    )
    .unwrap();
    assert!(!updated.plugins[0].enabled);
    assert!(!default_root.join("settings.json").exists());
}

#[test]
#[cfg(target_os = "windows")]
fn windows_link_distribution_falls_back_to_copy_even_with_ask_policy() {
    let (_home, svc, _lock) = fresh_service("windows-link-fallback");
    svc.update_settings(SettingsUpdate {
        center_path: None,
        sqlite_path: None,
        default_distribute_mode: Some("link".to_string()),
        link_fail_policy: Some("ask".to_string()),
        startup_scan: None,
        show_unmanaged: None,
        auto_sync_skill_packs: None,
    })
    .unwrap();
    let src = write_skill(
        &svc.home.join("s"),
        "windows-copy",
        "windows-copy",
        Some("v1"),
    );
    svc.execute_add_center_skill(
        AddCenterSkillInput {
            source_path: src.display().to_string(),
            source_type: "local_folder".to_string(),
            source_uri: None,
            imported_from_agent: None,
            imported_from_path: None,
            multi: None,
            import_mode: None,
        },
        vec![],
    )
    .unwrap();

    let preview = svc
        .preview_distribute_skill(
            vec!["windows-copy".to_string()],
            vec!["claude-code".to_string()],
            "link".to_string(),
        )
        .unwrap();
    assert!(preview.blockers.is_empty());
    assert_eq!(preview.changes[0].actual_mode.as_deref(), Some("copy"));

    svc.execute_distribute_skill(preview, ClaimOrigin::Direct)
        .unwrap();
    let detail = svc.get_skill_detail("windows-copy").unwrap();
    assert_eq!(detail.targets.len(), 1);
    assert_eq!(detail.targets[0].install_mode, "link");
    assert_eq!(detail.targets[0].actual_mode, "copy");
    assert!(Path::new(&detail.targets[0].target_path)
        .join("SKILL.md")
        .is_file());
}

#[test]
fn distribute_rejects_shared_agents_directory_as_target() {
    let (_home, svc, _lock) = fresh_service("distribute-reject-agents-target");
    let src = write_skill(&svc.home.join("s"), "rev", "release-checklist", Some("v1"));
    svc.execute_add_center_skill(
        AddCenterSkillInput {
            source_path: src.display().to_string(),
            source_type: "local_folder".to_string(),
            source_uri: None,
            imported_from_agent: None,
            imported_from_path: None,
            multi: None,
            import_mode: None,
        },
        vec![],
    )
    .unwrap();

    let err = svc
        .preview_distribute_skill(
            vec!["release-checklist".to_string()],
            vec!["agents".to_string()],
            "link".to_string(),
        )
        .unwrap_err();
    assert!(err.contains("shared .agents skills directory"));
}

#[test]
fn reuse_target_appends_claim_without_dup_files() {
    let (_home, svc, _lock) = fresh_service("reuse");
    let src = write_skill(
        &svc.home.join("s"),
        "tdd",
        "test-driven-development",
        Some("v1"),
    );
    svc.execute_add_center_skill(
        AddCenterSkillInput {
            source_path: src.display().to_string(),
            source_type: "local_folder".to_string(),
            source_uri: None,
            imported_from_agent: None,
            imported_from_path: None,
            multi: None,
            import_mode: None,
        },
        vec![],
    )
    .unwrap();
    for _ in 0..2 {
        let p = svc
            .preview_distribute_skill(
                vec!["test-driven-development".to_string()],
                vec!["claude-code".to_string()],
                "copy".to_string(),
            )
            .unwrap();
        svc.execute_distribute_skill(p, ClaimOrigin::Direct)
            .unwrap();
    }
    let detail = svc.get_skill_detail("test-driven-development").unwrap();
    assert_eq!(detail.targets.len(), 1, "no duplicate target row");
    let claims = &detail.targets[0].claims;
    // direct claims are unique by (target, claim_type, pack_id) — one direct claim
    assert_eq!(claims.len(), 1);
}

#[test]
fn redistributing_modified_copy_requires_source_decision() {
    let (_home, svc, _lock) = fresh_service("redistribute-copy-decision");
    let src = write_skill(
        &svc.home.join("s"),
        "release-checklist",
        "release-checklist",
        Some("center-version"),
    );
    svc.execute_add_center_skill(
        AddCenterSkillInput {
            source_path: src.display().to_string(),
            source_type: "local_folder".to_string(),
            source_uri: None,
            imported_from_agent: None,
            imported_from_path: None,
            multi: None,
            import_mode: None,
        },
        vec![],
    )
    .unwrap();

    let copy_preview = svc
        .preview_distribute_skill(
            vec!["release-checklist".to_string()],
            vec!["claude-code".to_string()],
            "copy".to_string(),
        )
        .unwrap();
    svc.execute_distribute_skill(copy_preview, ClaimOrigin::Direct)
        .unwrap();
    let target_path = svc.get_skill_detail("release-checklist").unwrap().targets[0]
        .target_path
        .clone();
    fs::write(
        Path::new(&target_path).join("reference.md"),
        "agent-version",
    )
    .unwrap();

    let copy_preview = svc
        .preview_distribute_skill(
            vec!["release-checklist".to_string()],
            vec!["claude-code".to_string()],
            "copy".to_string(),
        )
        .unwrap();
    assert!(copy_preview.changes.is_empty());
    assert_eq!(copy_preview.blockers.len(), 1);
    assert!(copy_preview.blockers[0].reason.contains("Managed copy"));
}

#[test]
#[cfg(unix)]
fn distributing_existing_managed_target_with_different_mode_converts_it() {
    let (_home, svc, _lock) = fresh_service("distribute-convert-mode");
    let src = write_skill(
        &svc.home.join("s"),
        "release-checklist",
        "release-checklist",
        Some("center-version"),
    );
    svc.execute_add_center_skill(
        AddCenterSkillInput {
            source_path: src.display().to_string(),
            source_type: "local_folder".to_string(),
            source_uri: None,
            imported_from_agent: None,
            imported_from_path: None,
            multi: None,
            import_mode: None,
        },
        vec![],
    )
    .unwrap();

    let copy_preview = svc
        .preview_distribute_skill(
            vec!["release-checklist".to_string()],
            vec!["claude-code".to_string()],
            "copy".to_string(),
        )
        .unwrap();
    svc.execute_distribute_skill(copy_preview, ClaimOrigin::Direct)
        .unwrap();

    let link_preview = svc
        .preview_distribute_skill(
            vec!["release-checklist".to_string()],
            vec!["claude-code".to_string()],
            "link".to_string(),
        )
        .unwrap();
    assert!(link_preview.blockers.is_empty());
    assert_eq!(link_preview.changes.len(), 1);
    assert_eq!(link_preview.changes[0].action, "convert");
    assert_eq!(link_preview.changes[0].actual_mode.as_deref(), Some("link"));

    svc.execute_distribute_skill(link_preview, ClaimOrigin::Direct)
        .unwrap();
    let detail = svc.get_skill_detail("release-checklist").unwrap();
    assert_eq!(detail.targets.len(), 1);
    assert_eq!(detail.targets[0].actual_mode, "link");
    assert!(Path::new(&detail.targets[0].target_path).is_symlink());
}

#[test]
#[cfg(unix)]
fn converting_modified_copy_to_link_requires_source_decision() {
    let (_home, svc, _lock) = fresh_service("distribute-convert-copy-decision");
    let src = write_skill(
        &svc.home.join("s"),
        "release-checklist",
        "release-checklist",
        Some("center-version"),
    );
    svc.execute_add_center_skill(
        AddCenterSkillInput {
            source_path: src.display().to_string(),
            source_type: "local_folder".to_string(),
            source_uri: None,
            imported_from_agent: None,
            imported_from_path: None,
            multi: None,
            import_mode: None,
        },
        vec![],
    )
    .unwrap();

    let copy_preview = svc
        .preview_distribute_skill(
            vec!["release-checklist".to_string()],
            vec!["claude-code".to_string()],
            "copy".to_string(),
        )
        .unwrap();
    svc.execute_distribute_skill(copy_preview, ClaimOrigin::Direct)
        .unwrap();
    let target_path = svc.get_skill_detail("release-checklist").unwrap().targets[0]
        .target_path
        .clone();
    fs::write(
        Path::new(&target_path).join("reference.md"),
        "agent-version",
    )
    .unwrap();

    let mut link_preview = svc
        .preview_distribute_skill(
            vec!["release-checklist".to_string()],
            vec!["claude-code".to_string()],
            "link".to_string(),
        )
        .unwrap();
    assert!(link_preview.changes.is_empty());
    assert_eq!(link_preview.blockers.len(), 1);
    assert!(link_preview.blockers[0].reason.contains("Managed copy"));
    assert!(svc
        .execute_distribute_skill(link_preview.clone(), ClaimOrigin::Direct)
        .is_err());

    link_preview.blocker_decisions = vec![DistributionBlockerDecision {
        skill_id: "release-checklist".to_string(),
        agent_id: "claude-code".to_string(),
        action: "agent_over_center".to_string(),
    }];
    svc.execute_distribute_skill(link_preview, ClaimOrigin::Direct)
        .unwrap();

    let detail = svc.get_skill_detail("release-checklist").unwrap();
    assert_eq!(detail.targets.len(), 1);
    assert_eq!(detail.targets[0].actual_mode, "link");
    assert!(Path::new(&detail.targets[0].target_path).is_symlink());
    let center = svc.center_path().unwrap().join("release-checklist");
    assert_eq!(
        fs::read_to_string(center.join("reference.md")).unwrap(),
        "agent-version"
    );
}

#[test]
fn distribute_blocker_can_be_skipped_or_overwritten() {
    let (_home, svc, _lock) = fresh_service("distribute-blocker-decision");
    let src = write_skill(
        &svc.home.join("s"),
        "release-checklist",
        "release-checklist",
        Some("center-version"),
    );
    svc.execute_add_center_skill(
        AddCenterSkillInput {
            source_path: src.display().to_string(),
            source_type: "local_folder".to_string(),
            source_uri: None,
            imported_from_agent: None,
            imported_from_path: None,
            multi: None,
            import_mode: None,
        },
        vec![],
    )
    .unwrap();

    let unmanaged = write_skill(
        &svc.home.join(".claude/skills"),
        "release-checklist",
        "release-checklist",
        Some("agent-version"),
    );
    let preview = svc
        .preview_distribute_skill(
            vec!["release-checklist".to_string()],
            vec!["claude-code".to_string()],
            "copy".to_string(),
        )
        .unwrap();
    assert_eq!(preview.blockers.len(), 1);
    assert!(svc
        .execute_distribute_skill(preview.clone(), ClaimOrigin::Direct)
        .is_err());

    let mut skip_preview = preview.clone();
    skip_preview.blocker_decisions = vec![DistributionBlockerDecision {
        skill_id: "release-checklist".to_string(),
        agent_id: "claude-code".to_string(),
        action: "skip".to_string(),
    }];
    let skipped = svc
        .execute_distribute_skill(skip_preview, ClaimOrigin::Direct)
        .unwrap();
    assert_eq!(skipped.blockers.len(), 0);
    assert_eq!(skipped.changes[0].action, "skip");
    assert_eq!(
        svc.get_skill_detail("release-checklist")
            .unwrap()
            .targets
            .len(),
        0
    );
    assert_eq!(
        fs::read_to_string(unmanaged.join("reference.md")).unwrap(),
        "agent-version"
    );

    let mut overwrite_preview = preview;
    overwrite_preview.blocker_decisions = vec![DistributionBlockerDecision {
        skill_id: "release-checklist".to_string(),
        agent_id: "claude-code".to_string(),
        action: "overwrite".to_string(),
    }];
    let overwritten = svc
        .execute_distribute_skill(overwrite_preview, ClaimOrigin::Direct)
        .unwrap();
    assert!(overwritten
        .changes
        .iter()
        .any(|change| change.action == "overwrite"));
    assert_eq!(
        svc.get_skill_detail("release-checklist")
            .unwrap()
            .targets
            .len(),
        1
    );
    assert_eq!(
        fs::read_to_string(unmanaged.join("reference.md")).unwrap(),
        "center-version"
    );
}

#[test]
#[cfg(unix)]
fn distribute_overwrite_can_replace_unmanaged_symlink_target() {
    let (_home, svc, _lock) = fresh_service("distribute-overwrite-symlink");
    let src = write_skill(
        &svc.home.join("s"),
        "find-skills",
        "find-skills",
        Some("center-version"),
    );
    svc.execute_add_center_skill(
        AddCenterSkillInput {
            source_path: src.display().to_string(),
            source_type: "local_folder".to_string(),
            source_uri: None,
            imported_from_agent: None,
            imported_from_path: None,
            multi: None,
            import_mode: None,
        },
        vec![],
    )
    .unwrap();

    let old_source = write_skill(
        &svc.home.join(".skills-manager/skills"),
        "find-skills",
        "find-skills",
        Some("old-version"),
    );
    let codex_dir = svc.home.join(".codex/skills");
    fs::create_dir_all(&codex_dir).unwrap();
    let old_link = codex_dir.join("find-skills");
    std::os::unix::fs::symlink(&old_source, &old_link).unwrap();

    let preview = svc
        .preview_distribute_skill(
            vec!["find-skills".to_string()],
            vec!["codex".to_string()],
            "link".to_string(),
        )
        .unwrap();
    assert_eq!(preview.blockers.len(), 1);
    assert_eq!(
        preview.blockers[0].existing_path_kind.as_deref(),
        Some("symlink")
    );
    assert_eq!(
        preview.blockers[0].resolved_existing_path.as_deref(),
        Some(old_source.display().to_string().as_str())
    );

    let mut overwrite_preview = preview;
    overwrite_preview.blocker_decisions = vec![DistributionBlockerDecision {
        skill_id: "find-skills".to_string(),
        agent_id: "codex".to_string(),
        action: "overwrite".to_string(),
    }];
    svc.execute_distribute_skill(overwrite_preview, ClaimOrigin::Direct)
        .unwrap();

    let detail = svc.get_skill_detail("find-skills").unwrap();
    assert_eq!(detail.targets.len(), 1);
    assert_eq!(detail.targets[0].agent_id, "codex");
    assert_eq!(detail.targets[0].actual_mode, "link");
    assert_eq!(
        detail.targets[0].resolved_target_path.as_deref(),
        Some(
            svc.center_path()
                .unwrap()
                .join("find-skills")
                .display()
                .to_string()
                .as_str()
        )
    );
    assert!(
        old_source.exists(),
        "overwrite must not delete symlink target"
    );
    assert_ne!(std::fs::read_link(&old_link).unwrap(), old_source);
}

#[test]
fn distribute_multiple_skills_to_multiple_agents_is_isolated_and_idempotent() {
    let (_home, svc, _lock) = fresh_service("multi-agent-distribution");
    let review = write_skill(
        &svc.home.join("s"),
        "review",
        "github-code-review",
        Some("review-v1"),
    );
    let debug = write_skill(
        &svc.home.join("s"),
        "debug",
        "database-debugging",
        Some("debug-v1"),
    );

    for src in [&review, &debug] {
        svc.execute_add_center_skill(
            AddCenterSkillInput {
                source_path: src.display().to_string(),
                source_type: "local_folder".to_string(),
                source_uri: None,
                imported_from_agent: None,
                imported_from_path: None,
                multi: None,
                import_mode: None,
            },
            vec![],
        )
        .unwrap();
    }

    let skill_ids = vec![
        "github-code-review".to_string(),
        "database-debugging".to_string(),
    ];
    let target_agents = vec!["claude-code".to_string(), "codex".to_string()];
    let preview = svc
        .preview_distribute_skill(skill_ids.clone(), target_agents.clone(), "copy".to_string())
        .unwrap();

    assert!(preview.blockers.is_empty());
    assert_eq!(preview.changes.len(), 4);
    for skill_id in &skill_ids {
        for agent_id in &target_agents {
            assert!(preview.changes.iter().any(|change| {
                change.skill_id == *skill_id
                    && change.agent_id == *agent_id
                    && change.action == "create"
                    && change.actual_mode.as_deref() == Some("copy")
            }));
        }
    }

    svc.execute_distribute_skill(preview, ClaimOrigin::Direct)
        .unwrap();

    for skill_id in &skill_ids {
        let detail = svc.get_skill_detail(skill_id).unwrap();
        assert_eq!(
            detail.targets.len(),
            2,
            "{skill_id} is installed on both agents"
        );
        for agent_id in &target_agents {
            let target = detail
                .targets
                .iter()
                .find(|target| target.agent_id == *agent_id)
                .expect("target for agent");
            assert_eq!(target.actual_mode, "copy");
            assert_eq!(target.claims.len(), 1);
            assert_eq!(target.claims[0].claim_type, "direct");
            assert!(Path::new(&target.target_path).exists());
        }
    }

    for agent_id in &target_agents {
        let detail = svc.get_agent_detail(agent_id).unwrap();
        let mut installed: Vec<_> = detail
            .skills
            .iter()
            .map(|target| target.skill_id.as_str())
            .collect();
        installed.sort_unstable();
        assert_eq!(installed, vec!["database-debugging", "github-code-review"]);
    }

    let reuse = svc
        .preview_distribute_skill(skill_ids.clone(), target_agents, "copy".to_string())
        .unwrap();
    assert!(reuse.blockers.is_empty());
    assert_eq!(reuse.changes.len(), 4);
    assert!(reuse
        .changes
        .iter()
        .all(|change| change.action == "reinstall"));
    svc.execute_distribute_skill(reuse, ClaimOrigin::Direct)
        .unwrap();

    for skill_id in skill_ids {
        let detail = svc.get_skill_detail(&skill_id).unwrap();
        assert_eq!(detail.targets.len(), 2);
        assert!(detail
            .targets
            .iter()
            .all(|target| target.claims.len() == 1 && target.claims[0].claim_type == "direct"));
    }
}

#[test]
fn distribution_execution_rejects_preview_paths_outside_agent_skill_dir() {
    let (_home, svc, _lock) = fresh_service("distribution-path-guard");
    let src = write_skill(
        &svc.home.join("s"),
        "review",
        "github-code-review",
        Some("review-v1"),
    );
    svc.execute_add_center_skill(
        AddCenterSkillInput {
            source_path: src.display().to_string(),
            source_type: "local_folder".to_string(),
            source_uri: None,
            imported_from_agent: None,
            imported_from_path: None,
            multi: None,
            import_mode: None,
        },
        vec![],
    )
    .unwrap();

    let outside_target = svc.home.join("outside").join("github-code-review");
    let mut create_preview = svc
        .preview_distribute_skill(
            vec!["github-code-review".to_string()],
            vec!["claude-code".to_string()],
            "copy".to_string(),
        )
        .unwrap();
    create_preview.changes[0].target_path = outside_target.display().to_string();
    let err = svc.execute_distribute_skill(create_preview, ClaimOrigin::Direct);
    assert!(err.is_err());
    assert!(!outside_target.exists());
    assert_eq!(
        svc.get_skill_detail("github-code-review")
            .unwrap()
            .targets
            .len(),
        0
    );

    fs::create_dir_all(&outside_target).unwrap();
    fs::write(outside_target.join("SKILL.md"), "# user-owned").unwrap();
    let overwrite_preview = DistributionPreview {
        skill_ids: vec!["github-code-review".to_string()],
        target_agents: vec!["claude-code".to_string()],
        requested_mode: "copy".to_string(),
        changes: vec![],
        blockers: vec![ConflictBlocker {
            skill_id: "github-code-review".to_string(),
            agent_id: "claude-code".to_string(),
            reason: "injected blocker".to_string(),
            existing_path: Some(outside_target.display().to_string()),
            existing_path_kind: Some("directory".to_string()),
            resolved_existing_path: None,
            target_fingerprint: None,
        }],
        blocker_decisions: vec![DistributionBlockerDecision {
            skill_id: "github-code-review".to_string(),
            agent_id: "claude-code".to_string(),
            action: "overwrite".to_string(),
        }],
    };

    let err = svc.execute_distribute_skill(overwrite_preview, ClaimOrigin::Direct);
    assert!(err.is_err());
    assert!(
        outside_target.exists(),
        "guard must run before overwrite deletion"
    );
    assert_eq!(
        fs::read_to_string(outside_target.join("SKILL.md")).unwrap(),
        "# user-owned"
    );
}

// ── Target / claim deletion rules ────────────────────────────────

#[test]
fn revoke_pack_keeps_file_when_other_claim_remains() {
    let (_home, svc, _lock) = fresh_service("revoke-multi");
    let src = write_skill(&svc.home.join("s"), "dbg", "database-debugging", Some("v1"));
    svc.execute_add_center_skill(
        AddCenterSkillInput {
            source_path: src.display().to_string(),
            source_type: "local_folder".to_string(),
            source_uri: None,
            imported_from_agent: None,
            imported_from_path: None,
            multi: None,
            import_mode: None,
        },
        vec![],
    )
    .unwrap();

    // pack A
    let _pack_a = svc
        .upsert_skill_pack(UpsertPackInput {
            id: "pack-a".to_string(),
            name: "A".to_string(),
            description: "".to_string(),
            tags: vec![],
            skill_ids: vec!["database-debugging".to_string()],
        })
        .unwrap();
    // pack B (different id, same skill)
    let _pack_b = svc
        .upsert_skill_pack(UpsertPackInput {
            id: "pack-b".to_string(),
            name: "B".to_string(),
            description: "".to_string(),
            tags: vec![],
            skill_ids: vec!["database-debugging".to_string()],
        })
        .unwrap();

    svc.apply_skill_pack(
        "pack-a",
        vec!["claude-code".to_string()],
        "copy".to_string(),
    )
    .unwrap();
    svc.apply_skill_pack(
        "pack-b",
        vec!["claude-code".to_string()],
        "copy".to_string(),
    )
    .unwrap();

    let detail = svc.get_skill_detail("database-debugging").unwrap();
    assert_eq!(detail.targets.len(), 1);
    let claims = &detail.targets[0].claims;
    assert_eq!(claims.len(), 2, "two pack claims coexist");
    let target_path = detail.targets[0].target_path.clone();
    assert!(Path::new(&target_path).exists());

    // revoke pack A only → file must remain (pack B claim still active)
    let res = svc
        .remove_skill_pack_from_agent("pack-a", "claude-code")
        .unwrap();
    assert_eq!(res.removed_claims, 1);
    assert_eq!(res.preserved_targets, 1);
    assert!(
        Path::new(&target_path).exists(),
        "file preserved while pack B active"
    );

    // revoke pack B → last claim → file removed
    let res = svc
        .remove_skill_pack_from_agent("pack-b", "claude-code")
        .unwrap();
    assert_eq!(res.removed_targets, 1);
    assert!(
        !Path::new(&target_path).exists(),
        "file removed when no claim left"
    );
}

#[test]
fn windows_skill_paths_pack_revocation_restores_files_and_claims_on_commit_failure() {
    let (_home, svc, _lock) = fresh_service("pack-revoke-rollback");
    let skills = ["first", "second"];
    for skill in skills {
        add_center_test_skill(&svc, skill, skill);
    }
    svc.upsert_skill_pack(UpsertPackInput {
        id: "team".into(),
        name: "Team".into(),
        description: String::new(),
        tags: Vec::new(),
        skill_ids: skills.map(String::from).into(),
    })
    .unwrap();
    svc.apply_skill_pack("team", vec!["codex".into()], "copy".into())
        .unwrap();
    let agent = agent_meta::agent_skills_dir(&svc.home, "codex").unwrap();
    svc.db
        .with_conn(|connection| {
            connection
                .execute_batch(
                    "CREATE TABLE reject_revocation (
                       target_id TEXT REFERENCES skill_targets(id) DEFERRABLE INITIALLY DEFERRED
                     );
                     CREATE TRIGGER reject_last_target AFTER DELETE ON skill_targets
                       WHEN OLD.skill_id = 'second'
                       BEGIN INSERT INTO reject_revocation VALUES (OLD.id); END;",
                )
                .map_err(|error| error.to_string())
        })
        .unwrap();

    let error = svc
        .remove_skill_pack_from_agent("team", "codex")
        .unwrap_err();
    assert!(error.contains("FOREIGN KEY"), "{error}");
    let preview = svc.preview_remove_pack_from_agent("team", "codex").unwrap();
    assert_eq!(
        preview.will_remove_targets, 2,
        "both Pack claims must survive"
    );
    for skill in skills {
        assert_eq!(
            fs::read_to_string(agent.join(skill).join("reference.md")).unwrap(),
            "center"
        );
    }

    svc.db
        .with_conn(|connection| {
            connection
                .execute_batch("DROP TRIGGER reject_last_target; DROP TABLE reject_revocation;")
                .map_err(|error| error.to_string())
        })
        .unwrap();
    let retry = svc.remove_skill_pack_from_agent("team", "codex").unwrap();
    assert_eq!(retry.removed_claims, 2);
    assert_eq!(retry.removed_targets, 2);
    assert!(svc
        .get_skill_pack_detail("team")
        .unwrap()
        .applied_agents
        .is_empty());
    for skill in skills {
        assert!(!agent.join(skill).exists());
        assert!(svc
            .center_path()
            .unwrap()
            .join(skill)
            .join("SKILL.md")
            .is_file());
    }
}

#[test]
fn windows_skill_paths_pack_cleanup_restores_old_members_when_sync_finalization_fails() {
    let (_home, svc, _lock) = fresh_service("pack-sync-cleanup-rollback");
    let old_members = ["old-first", "old-second"];
    for skill in old_members.into_iter().chain(["replacement"]) {
        add_center_test_skill(&svc, skill, skill);
    }
    let mut pack = UpsertPackInput {
        id: "team".into(),
        name: "Team".into(),
        description: String::new(),
        tags: Vec::new(),
        skill_ids: old_members.map(String::from).into(),
    };
    svc.upsert_skill_pack_deferred(pack.clone()).unwrap();
    svc.apply_skill_pack(&pack.id, vec!["codex".into()], "copy".into())
        .unwrap();
    pack.skill_ids = vec!["replacement".into()];
    svc.upsert_skill_pack_deferred(pack.clone()).unwrap();
    let agent = agent_meta::agent_skills_dir(&svc.home, "codex").unwrap();
    svc.db
        .with_conn(|connection| {
            connection
                .execute_batch(
                    "CREATE TABLE reject_sync_commit (
                   pack_id TEXT REFERENCES skill_packs(id) DEFERRABLE INITIALLY DEFERRED
                 );
                 CREATE TRIGGER reject_pack_sync AFTER UPDATE ON skill_pack_agent_syncs
                   WHEN NEW.status = 'synced'
                   BEGIN INSERT INTO reject_sync_commit VALUES ('missing-pack'); END;",
                )
                .map_err(|error| error.to_string())
        })
        .unwrap();

    let failed = svc.sync_skill_pack_to_agents(&pack.id, vec![]).unwrap();
    assert_eq!(failed.status, "failed");
    assert!(failed.agents[0]
        .error
        .as_deref()
        .unwrap()
        .contains("FOREIGN KEY"));
    let detail = svc.get_skill_pack_detail(&pack.id).unwrap();
    assert_eq!(detail.applied_agents[0].synced_revision, 1);
    for skill in old_members {
        let target = &svc.get_skill_detail(skill).unwrap().targets[0];
        assert_eq!(target.claims[0].pack_id.as_deref(), Some(pack.id.as_str()));
        assert_eq!(
            fs::read_to_string(agent.join(skill).join("reference.md")).unwrap(),
            "center"
        );
    }
    let replacement = svc.get_skill_detail("replacement").unwrap().targets[0]
        .id
        .clone();
    assert!(agent.join("replacement/SKILL.md").is_file());

    svc.db
        .with_conn(|connection| {
            connection
                .execute_batch("DROP TRIGGER reject_pack_sync; DROP TABLE reject_sync_commit;")
                .map_err(|error| error.to_string())
        })
        .unwrap();
    let synced = svc.sync_skill_pack_to_agents(&pack.id, vec![]).unwrap();
    assert_eq!(synced.status, "synced");
    assert_eq!(
        svc.get_skill_detail("replacement").unwrap().targets[0].id,
        replacement
    );
    for skill in old_members {
        let detail = svc.get_skill_detail(skill).unwrap();
        assert!(detail.targets.is_empty());
        assert!(Path::new(&detail.summary.center_path)
            .join("SKILL.md")
            .is_file());
        assert!(!agent.join(skill).exists());
    }
}

#[test]
fn windows_skill_paths_pack_cleanup_rolls_back_explicit_member_removal() {
    let (_home, svc, _lock) = fresh_service("pack-member-cleanup-rollback");
    let center = add_center_test_skill(&svc, "demo", "demo");
    let agents = ["codex", "claude-code"];
    svc.upsert_skill_pack(UpsertPackInput {
        id: "team".into(),
        name: "Team".into(),
        description: String::new(),
        tags: Vec::new(),
        skill_ids: vec!["demo".into()],
    })
    .unwrap();
    svc.apply_skill_pack("team", agents.map(String::from).into(), "copy".into())
        .unwrap();
    let direct = svc
        .preview_distribute_skill(
            vec!["demo".into()],
            vec!["claude-code".into()],
            "copy".into(),
        )
        .unwrap();
    svc.execute_distribute_skill(direct, ClaimOrigin::Direct)
        .unwrap();
    let before = svc.get_skill_detail("demo").unwrap().targets;
    svc.db
        .with_conn(|connection| {
            connection
                .execute_batch(
                    "CREATE TRIGGER reject_pack_member_removal BEFORE DELETE ON skill_pack_members
             BEGIN SELECT RAISE(ABORT, 'test Pack member failure'); END;",
                )
                .map_err(|error| error.to_string())
        })
        .unwrap();

    for remove_files in [false, true] {
        let error = svc
            .remove_skill_from_pack("team", "demo", remove_files)
            .unwrap_err();
        assert!(error.contains("test Pack member failure"), "{error}");
        assert_eq!(
            svc.get_skill_pack_detail("team").unwrap().members[0].skill_id,
            "demo"
        );
        let targets = svc.get_skill_detail("demo").unwrap().targets;
        assert_eq!(targets.len(), before.len());
        for target in targets {
            let previous = before.iter().find(|old| old.id == target.id).unwrap();
            assert_eq!(
                target
                    .claims
                    .iter()
                    .map(|claim| &claim.id)
                    .collect::<Vec<_>>(),
                previous
                    .claims
                    .iter()
                    .map(|claim| &claim.id)
                    .collect::<Vec<_>>()
            );
            assert!(Path::new(&target.target_path).join("SKILL.md").is_file());
        }
    }

    svc.db
        .with_conn(|connection| {
            connection
                .execute_batch("DROP TRIGGER reject_pack_member_removal")
                .map_err(|error| error.to_string())
        })
        .unwrap();
    svc.remove_skill_from_pack("team", "demo", true).unwrap();
    assert!(svc
        .get_skill_pack_detail("team")
        .unwrap()
        .members
        .is_empty());
    let targets = svc.get_skill_detail("demo").unwrap().targets;
    assert_eq!(targets.len(), 1);
    assert_eq!(targets[0].agent_id, "claude-code");
    assert_eq!(targets[0].claims.len(), 1);
    assert_eq!(targets[0].claims[0].claim_type, "direct");
    assert!(Path::new(&targets[0].target_path)
        .join("SKILL.md")
        .is_file());
    assert!(center.join("SKILL.md").is_file());
    let codex = before
        .iter()
        .find(|target| target.agent_id == "codex")
        .unwrap();
    assert!(!Path::new(&codex.target_path).exists());
}

#[test]
fn apply_pack_is_idempotent() {
    let (_home, svc, _lock) = fresh_service("idempotent");
    let src = write_skill(&svc.home.join("s"), "auth", "skill-authoring", Some("v1"));
    svc.execute_add_center_skill(
        AddCenterSkillInput {
            source_path: src.display().to_string(),
            source_type: "local_folder".to_string(),
            source_uri: None,
            imported_from_agent: None,
            imported_from_path: None,
            multi: None,
            import_mode: None,
        },
        vec![],
    )
    .unwrap();
    svc.upsert_skill_pack(UpsertPackInput {
        id: "p1".to_string(),
        name: "P1".to_string(),
        description: "".to_string(),
        tags: vec![],
        skill_ids: vec!["skill-authoring".to_string()],
    })
    .unwrap();
    for _ in 0..3 {
        svc.apply_skill_pack("p1", vec!["claude-code".to_string()], "copy".to_string())
            .unwrap();
    }
    let detail = svc.get_skill_detail("skill-authoring").unwrap();
    assert_eq!(detail.targets.len(), 1);
    assert_eq!(detail.targets[0].claims.len(), 1, "no duplicate pack claim");
}

#[cfg(target_os = "macos")]
#[test]
fn gemini_desktop_applies_a_pack_to_the_shared_antigravity_skills_directory() {
    let (_home, svc, _lock) = fresh_service("gemini-desktop-skill-pack");
    let skill_id = "skill-authoring";
    let source = write_skill(&svc.home.join("sources"), "auth", skill_id, Some("v1"));
    svc.execute_add_center_skill(
        AddCenterSkillInput {
            source_path: source.display().to_string(),
            source_type: "local_folder".to_string(),
            source_uri: None,
            imported_from_agent: None,
            imported_from_path: None,
            multi: None,
            import_mode: None,
        },
        vec![],
    )
    .unwrap();
    let pack_id = "writing";
    svc.upsert_skill_pack(UpsertPackInput {
        id: pack_id.to_string(),
        name: "Writing".to_string(),
        description: String::new(),
        tags: vec![],
        skill_ids: vec![skill_id.to_string()],
    })
    .unwrap();

    let skills_dir = svc.home.join(".gemini/config/skills");
    let target = skills_dir.join(skill_id);
    assert!(!skills_dir.exists());
    let preview = svc
        .preview_distribute_skill(
            vec![skill_id.to_string()],
            vec!["gemini-desktop".to_string(), "antigravity".to_string()],
            "link".to_string(),
        )
        .unwrap();
    assert!(preview.blockers.is_empty());
    assert_eq!(preview.target_agents, ["gemini-desktop"]);
    assert_eq!(preview.changes.len(), 1);
    assert_eq!(preview.changes[0].target_path, target.display().to_string());
    svc.apply_reviewed_skill_pack(pack_id, preview, vec![])
        .unwrap();
    assert!(target.is_symlink());
    assert!(target.join("SKILL.md").is_file());
    assert!(!svc.home.join(".gemini/skills").exists());

    let antigravity = svc.get_agent_detail("antigravity").unwrap();
    let gemini_desktop = svc.get_agent_detail("gemini-desktop").unwrap();
    assert_eq!(gemini_desktop.skills_dir, antigravity.skills_dir);
    assert_eq!(gemini_desktop.skills[0].id, antigravity.skills[0].id);
    assert_eq!(gemini_desktop.applied_packs[0].pack_id, pack_id);
    assert_eq!(gemini_desktop.applied_packs[0].sync_status, "synced");

    let reapplied = svc
        .apply_skill_pack(pack_id, vec!["antigravity".to_string()], "link".to_string())
        .unwrap();
    assert!(reapplied.blockers.is_empty());
    let detail = svc.get_skill_detail(skill_id).unwrap();
    assert_eq!(detail.targets.len(), 1);
    assert_eq!(detail.targets[0].claims.len(), 1);
    let removal = svc
        .preview_remove_pack_from_agent(pack_id, "gemini-desktop")
        .unwrap();
    assert_eq!(removal.will_remove_targets, 1);
    svc.remove_skill_pack_from_agent(pack_id, "gemini-desktop")
        .unwrap();
    assert!(!target.exists());
}

#[test]
fn moving_direct_skill_to_pack_only_replaces_the_current_skill_claim() {
    let (_home, svc, _lock) = fresh_service("move-direct-to-pack");
    let direct = write_skill(&svc.home.join("s"), "direct", "direct-skill", Some("v1"));
    let companion = write_skill(
        &svc.home.join("s"),
        "companion",
        "companion-skill",
        Some("v1"),
    );
    for src in [direct, companion] {
        svc.execute_add_center_skill(
            AddCenterSkillInput {
                source_path: src.display().to_string(),
                source_type: "local_folder".to_string(),
                source_uri: None,
                imported_from_agent: None,
                imported_from_path: None,
                multi: None,
                import_mode: None,
            },
            vec![],
        )
        .unwrap();
    }
    svc.upsert_skill_pack(UpsertPackInput {
        id: "daily-pack".to_string(),
        name: "Daily Pack".to_string(),
        description: "".to_string(),
        tags: vec![],
        skill_ids: vec!["companion-skill".to_string()],
    })
    .unwrap();

    let direct_preview = svc
        .preview_distribute_skill(
            vec!["direct-skill".to_string()],
            vec!["codex".to_string()],
            "copy".to_string(),
        )
        .unwrap();
    svc.execute_distribute_skill(direct_preview, ClaimOrigin::Direct)
        .unwrap();
    let direct_detail = svc.get_skill_detail("direct-skill").unwrap();
    let target = &direct_detail.targets[0];
    let target_id = target.id.clone();
    let target_path = Path::new(&target.target_path);
    fs::write(target_path.join("reference.md"), "agent-local-change").unwrap();
    let unmanaged_companion = write_skill(
        &svc.home.join(".codex/skills"),
        "companion-skill",
        "companion-skill",
        Some("unmanaged-agent-version"),
    );

    let preview = svc
        .preview_move_direct_skill_to_pack(&target_id, "daily-pack")
        .unwrap();
    assert!(preview.will_add_to_pack);
    assert!(!preview.already_applied);
    assert_eq!(preview.other_member_count, 1);
    assert!(preview.distribution.blockers.is_empty());
    assert!(preview.distribution.skill_ids.is_empty());
    svc.db
        .with_conn(|connection| {
            connection
                .execute(
                    "UPDATE agents SET last_scanned_at = 'before-pack-move' WHERE id = 'codex'",
                    [],
                )
                .map(|_| ())
                .map_err(|error| error.to_string())
        })
        .unwrap();

    svc.move_direct_skill_to_pack(&target_id, "daily-pack", vec![])
        .unwrap();

    let last_scanned_at = svc
        .db
        .with_conn(|connection| {
            connection
                .query_row(
                    "SELECT last_scanned_at FROM agents WHERE id = 'codex'",
                    [],
                    |row| row.get::<_, Option<String>>(0),
                )
                .map_err(|error| error.to_string())
        })
        .unwrap();
    assert_eq!(last_scanned_at.as_deref(), Some("before-pack-move"));

    let pack = svc.get_skill_pack_detail("daily-pack").unwrap();
    assert!(pack
        .members
        .iter()
        .any(|member| member.skill_id == "direct-skill"));
    let moved = svc.get_skill_detail("direct-skill").unwrap();
    assert_eq!(moved.targets.len(), 1);
    assert_eq!(
        fs::read_to_string(Path::new(&moved.targets[0].target_path).join("reference.md")).unwrap(),
        "agent-local-change"
    );
    assert_eq!(moved.targets[0].claims.len(), 1);
    assert_eq!(moved.targets[0].claims[0].claim_type, "pack");
    assert_eq!(
        moved.targets[0].claims[0].pack_id.as_deref(),
        Some("daily-pack")
    );
    assert!(svc
        .get_skill_detail("companion-skill")
        .unwrap()
        .targets
        .is_empty());
    assert_eq!(
        fs::read_to_string(unmanaged_companion.join("reference.md")).unwrap(),
        "unmanaged-agent-version"
    );

    let revoked = svc
        .remove_skill_pack_from_agent("daily-pack", "codex")
        .unwrap();
    assert_eq!(revoked.removed_targets, 1);
    assert!(svc
        .get_skill_detail("direct-skill")
        .unwrap()
        .targets
        .is_empty());
    assert!(svc
        .get_skill_detail("companion-skill")
        .unwrap()
        .targets
        .is_empty());
    assert!(unmanaged_companion.exists());
}

#[test]
fn moving_to_pack_requires_a_direct_claim() {
    let (_home, svc, _lock) = fresh_service("move-pack-only-target");
    let src = write_skill(&svc.home.join("s"), "only", "pack-only", Some("v1"));
    svc.execute_add_center_skill(
        AddCenterSkillInput {
            source_path: src.display().to_string(),
            source_type: "local_folder".to_string(),
            source_uri: None,
            imported_from_agent: None,
            imported_from_path: None,
            multi: None,
            import_mode: None,
        },
        vec![],
    )
    .unwrap();
    for id in ["source-pack", "target-pack"] {
        svc.upsert_skill_pack(UpsertPackInput {
            id: id.to_string(),
            name: id.to_string(),
            description: "".to_string(),
            tags: vec![],
            skill_ids: if id == "source-pack" {
                vec!["pack-only".to_string()]
            } else {
                vec![]
            },
        })
        .unwrap();
    }
    svc.apply_skill_pack("source-pack", vec!["codex".to_string()], "copy".to_string())
        .unwrap();
    let target_id = svc.get_skill_detail("pack-only").unwrap().targets[0]
        .id
        .clone();

    let error = svc
        .preview_move_direct_skill_to_pack(&target_id, "target-pack")
        .unwrap_err();
    assert!(error.contains("directly distributed"));
}

#[test]
fn moving_into_an_applied_pack_does_not_refresh_other_members() {
    let (_home, svc, _lock) = fresh_service("move-to-applied-pack");
    let direct = write_skill(&svc.home.join("s"), "direct", "direct-skill", Some("v1"));
    let companion = write_skill(
        &svc.home.join("s"),
        "companion",
        "companion-skill",
        Some("v1"),
    );
    for src in [direct, companion] {
        svc.execute_add_center_skill(
            AddCenterSkillInput {
                source_path: src.display().to_string(),
                source_type: "local_folder".to_string(),
                source_uri: None,
                imported_from_agent: None,
                imported_from_path: None,
                multi: None,
                import_mode: None,
            },
            vec![],
        )
        .unwrap();
    }
    svc.upsert_skill_pack(UpsertPackInput {
        id: "applied-pack".to_string(),
        name: "Applied Pack".to_string(),
        description: "".to_string(),
        tags: vec![],
        skill_ids: vec!["companion-skill".to_string()],
    })
    .unwrap();
    svc.apply_skill_pack(
        "applied-pack",
        vec!["codex".to_string()],
        "copy".to_string(),
    )
    .unwrap();
    let companion_target = svc.get_skill_detail("companion-skill").unwrap().targets[0]
        .target_path
        .clone();
    fs::write(
        Path::new(&companion_target).join("reference.md"),
        "keep-companion-local-change",
    )
    .unwrap();

    let direct_preview = svc
        .preview_distribute_skill(
            vec!["direct-skill".to_string()],
            vec!["codex".to_string()],
            "copy".to_string(),
        )
        .unwrap();
    svc.execute_distribute_skill(direct_preview, ClaimOrigin::Direct)
        .unwrap();
    let direct_target_id = svc.get_skill_detail("direct-skill").unwrap().targets[0]
        .id
        .clone();

    let preview = svc
        .preview_move_direct_skill_to_pack(&direct_target_id, "applied-pack")
        .unwrap();
    assert!(preview.already_applied);
    assert_eq!(preview.other_member_count, 1);
    assert!(preview.distribution.skill_ids.is_empty());
    assert!(preview.distribution.blockers.is_empty());

    svc.move_direct_skill_to_pack(&direct_target_id, "applied-pack", vec![])
        .unwrap();
    assert_eq!(
        fs::read_to_string(Path::new(&companion_target).join("reference.md")).unwrap(),
        "keep-companion-local-change"
    );
}

#[test]
fn updating_applied_pack_auto_syncs_new_members_by_default() {
    let (_home, svc, _lock) = fresh_service("pack-auto-sync");
    let first = write_skill(&svc.home.join("s"), "one", "skill-one", Some("v1"));
    let second = write_skill(&svc.home.join("s"), "two", "skill-two", Some("v1"));
    for src in [first, second] {
        svc.execute_add_center_skill(
            AddCenterSkillInput {
                source_path: src.display().to_string(),
                source_type: "local_folder".to_string(),
                source_uri: None,
                imported_from_agent: None,
                imported_from_path: None,
                multi: None,
                import_mode: None,
            },
            vec![],
        )
        .unwrap();
    }
    svc.upsert_skill_pack(UpsertPackInput {
        id: "p-sync".to_string(),
        name: "Sync".to_string(),
        description: "".to_string(),
        tags: vec![],
        skill_ids: vec!["skill-one".to_string()],
    })
    .unwrap();
    svc.apply_skill_pack("p-sync", vec!["codex".to_string()], "copy".to_string())
        .unwrap();

    let updated = svc
        .upsert_skill_pack(UpsertPackInput {
            id: "p-sync".to_string(),
            name: "Sync".to_string(),
            description: "".to_string(),
            tags: vec![],
            skill_ids: vec!["skill-one".to_string(), "skill-two".to_string()],
        })
        .unwrap();

    assert_eq!(updated.sync_status, "synced");
    assert_eq!(updated.pending_sync_count, 0);
    let second_detail = svc.get_skill_detail("skill-two").unwrap();
    assert!(second_detail.targets.iter().any(|target| {
        target.agent_id == "codex"
            && target
                .claims
                .iter()
                .any(|claim| claim.pack_id.as_deref() == Some("p-sync"))
    }));
}

#[test]
fn updating_applied_pack_can_defer_automatic_sync() {
    let (_home, svc, _lock) = fresh_service("pack-deferred-auto-sync");
    let first = write_skill(&svc.home.join("s"), "one", "skill-one", Some("v1"));
    let second = write_skill(&svc.home.join("s"), "two", "skill-two", Some("v1"));
    for src in [first, second] {
        svc.execute_add_center_skill(
            AddCenterSkillInput {
                source_path: src.display().to_string(),
                source_type: "local_folder".to_string(),
                source_uri: None,
                imported_from_agent: None,
                imported_from_path: None,
                multi: None,
                import_mode: None,
            },
            vec![],
        )
        .unwrap();
    }
    svc.upsert_skill_pack(UpsertPackInput {
        id: "p-deferred".to_string(),
        name: "Deferred".to_string(),
        description: "".to_string(),
        tags: vec![],
        skill_ids: vec!["skill-one".to_string()],
    })
    .unwrap();
    svc.apply_skill_pack("p-deferred", vec!["codex".to_string()], "copy".to_string())
        .unwrap();

    let pending = svc
        .upsert_skill_pack_deferred(UpsertPackInput {
            id: "p-deferred".to_string(),
            name: "Deferred".to_string(),
            description: "".to_string(),
            tags: vec![],
            skill_ids: vec!["skill-one".to_string(), "skill-two".to_string()],
        })
        .unwrap();

    assert_eq!(pending.sync_status, "pending");
    assert_eq!(pending.pending_sync_count, 1);
    assert!(svc
        .get_skill_detail("skill-two")
        .unwrap()
        .targets
        .is_empty());
}

#[test]
fn updating_applied_pack_can_defer_and_manually_sync() {
    let (_home, svc, _lock) = fresh_service("pack-manual-sync");
    svc.update_settings(SettingsUpdate {
        center_path: None,
        sqlite_path: None,
        default_distribute_mode: None,
        link_fail_policy: None,
        startup_scan: None,
        show_unmanaged: None,
        auto_sync_skill_packs: Some(false),
    })
    .unwrap();
    let first = write_skill(&svc.home.join("s"), "one", "skill-one", Some("v1"));
    let second = write_skill(&svc.home.join("s"), "two", "skill-two", Some("v1"));
    for src in [first, second] {
        svc.execute_add_center_skill(
            AddCenterSkillInput {
                source_path: src.display().to_string(),
                source_type: "local_folder".to_string(),
                source_uri: None,
                imported_from_agent: None,
                imported_from_path: None,
                multi: None,
                import_mode: None,
            },
            vec![],
        )
        .unwrap();
    }
    svc.upsert_skill_pack(UpsertPackInput {
        id: "p-manual".to_string(),
        name: "Manual".to_string(),
        description: "".to_string(),
        tags: vec![],
        skill_ids: vec!["skill-one".to_string()],
    })
    .unwrap();
    svc.apply_skill_pack("p-manual", vec!["codex".to_string()], "copy".to_string())
        .unwrap();

    let pending = svc
        .upsert_skill_pack(UpsertPackInput {
            id: "p-manual".to_string(),
            name: "Manual".to_string(),
            description: "".to_string(),
            tags: vec![],
            skill_ids: vec!["skill-one".to_string(), "skill-two".to_string()],
        })
        .unwrap();

    assert_eq!(pending.sync_status, "pending");
    assert_eq!(pending.pending_sync_count, 1);
    assert!(svc
        .get_skill_detail("skill-two")
        .unwrap()
        .targets
        .is_empty());

    let result = svc
        .sync_skill_pack_to_agents("p-manual", vec!["codex".to_string()])
        .unwrap();
    assert_eq!(result.status, "synced");
    let synced = svc.get_skill_pack_detail("p-manual").unwrap();
    assert_eq!(synced.sync_status, "synced");
    assert_eq!(synced.pending_sync_count, 0);
    assert_eq!(svc.get_skill_detail("skill-two").unwrap().targets.len(), 1);
}

#[test]
fn syncing_removed_pack_member_preserves_unchanged_targets() {
    let (_home, svc, _lock) = fresh_service("pack-incremental-removal");
    let first = write_skill(&svc.home.join("s"), "one", "skill-one", Some("v1"));
    let second = write_skill(&svc.home.join("s"), "two", "skill-two", Some("v1"));
    for src in [first, second] {
        svc.execute_add_center_skill(
            AddCenterSkillInput {
                source_path: src.display().to_string(),
                source_type: "local_folder".to_string(),
                source_uri: None,
                imported_from_agent: None,
                imported_from_path: None,
                multi: None,
                import_mode: None,
            },
            vec![],
        )
        .unwrap();
    }
    svc.upsert_skill_pack(UpsertPackInput {
        id: "p-incremental".to_string(),
        name: "Incremental".to_string(),
        description: "".to_string(),
        tags: vec![],
        skill_ids: vec!["skill-one".to_string(), "skill-two".to_string()],
    })
    .unwrap();
    svc.apply_skill_pack(
        "p-incremental",
        vec!["codex".to_string()],
        "copy".to_string(),
    )
    .unwrap();

    let first_target = svc.get_skill_detail("skill-one").unwrap().targets[0]
        .target_path
        .clone();
    let second_target = svc.get_skill_detail("skill-two").unwrap().targets[0]
        .target_path
        .clone();
    fs::write(
        Path::new(&first_target).join("reference.md"),
        "agent-local-change",
    )
    .unwrap();

    svc.upsert_skill_pack_deferred(UpsertPackInput {
        id: "p-incremental".to_string(),
        name: "Incremental".to_string(),
        description: "".to_string(),
        tags: vec![],
        skill_ids: vec!["skill-one".to_string()],
    })
    .unwrap();
    let result = svc
        .sync_skill_pack_to_agents("p-incremental", vec!["codex".to_string()])
        .unwrap();

    assert_eq!(result.status, "synced");
    assert_eq!(
        fs::read_to_string(Path::new(&first_target).join("reference.md")).unwrap(),
        "agent-local-change"
    );
    assert!(!Path::new(&second_target).exists());
}

#[test]
fn windows_skill_paths_pack_sync_keeps_old_skills_until_replacements_install() {
    let (_home, svc, _lock) = fresh_service("pack-sync-replacement");
    for skill in ["old", "shared", "replacement", "second"] {
        add_center_test_skill(&svc, skill, skill);
    }
    let agents = vec!["codex".to_string()];
    let mut pack = UpsertPackInput {
        id: "p-replacement".into(),
        name: "Replacement".into(),
        description: String::new(),
        tags: vec![],
        skill_ids: vec!["old".into(), "shared".into()],
    };
    svc.upsert_skill_pack_deferred(pack.clone()).unwrap();
    svc.apply_skill_pack(&pack.id, agents.clone(), "copy".into())
        .unwrap();
    let shared = svc
        .preview_distribute_skill(vec!["shared".into()], agents.clone(), "copy".into())
        .unwrap();
    svc.execute_distribute_skill(shared, ClaimOrigin::Direct)
        .unwrap();
    let agent_dir = agent_meta::agent_skills_dir(&svc.home, "codex").unwrap();
    let old_dir = agent_dir.join("old");
    let replacement = write_skill(&agent_dir, "replacement", "replacement", Some("local"));

    pack.skill_ids = vec!["replacement".into()];
    svc.upsert_skill_pack_deferred(pack.clone()).unwrap();
    pack.skill_ids.push("second".into());
    svc.upsert_skill_pack_deferred(pack.clone()).unwrap();

    let failed = svc.sync_skill_pack_to_agents(&pack.id, vec![]).unwrap();
    assert!(old_dir.join("SKILL.md").is_file());
    assert_eq!(failed.status, "failed");
    let detail = svc.get_skill_pack_detail(&pack.id).unwrap();
    assert_eq!(detail.revision, 3);
    assert_eq!(detail.applied_agents[0].synced_revision, 1);

    let review = |action: &str| {
        let preview = svc
            .preview_distribute_skill(pack.skill_ids.clone(), agents.clone(), "copy".into())
            .unwrap();
        assert_eq!(preview.blockers.len(), 1);
        svc.apply_reviewed_skill_pack(
            &pack.id,
            preview,
            vec![DistributionBlockerDecision {
                skill_id: "replacement".into(),
                agent_id: "codex".into(),
                action: action.into(),
            }],
        )
    };
    assert!(review("skip").unwrap().blockers.is_empty());
    assert!(old_dir.join("SKILL.md").is_file());
    assert_eq!(
        fs::read_to_string(replacement.join("reference.md")).unwrap(),
        "local"
    );
    let pending = svc.get_skill_pack_detail(&pack.id).unwrap();
    assert_eq!(pending.sync_status, "pending");
    assert_eq!(pending.applied_agents[0].synced_revision, 1);

    svc.db
        .with_conn(|conn| {
            conn.execute_batch(
                "CREATE TRIGGER reject_replacement BEFORE INSERT ON skill_targets
                 WHEN NEW.skill_id = 'replacement' BEGIN SELECT RAISE(ABORT, 'test install failure'); END;",
            )
            .map_err(|error| error.to_string())
        })
        .unwrap();
    assert!(review("overwrite")
        .unwrap_err()
        .contains("test install failure"));
    assert!(old_dir.join("SKILL.md").is_file());
    assert_eq!(
        fs::read_to_string(replacement.join("reference.md")).unwrap(),
        "local"
    );
    svc.db
        .with_conn(|conn| {
            conn.execute_batch("DROP TRIGGER reject_replacement")
                .map_err(|error| error.to_string())
        })
        .unwrap();

    assert!(review("overwrite").unwrap().blockers.is_empty());
    assert!(!old_dir.exists());
    assert!(agent_dir.join("shared/SKILL.md").is_file());
    let shared = svc.get_skill_detail("shared").unwrap();
    assert_eq!(shared.targets[0].claims.len(), 1);
    assert_eq!(shared.targets[0].claims[0].claim_type, "direct");
    assert_eq!(
        fs::read_to_string(replacement.join("reference.md")).unwrap(),
        "center"
    );
    assert!(agent_dir.join("second/SKILL.md").is_file());
    let synced = svc.get_skill_pack_detail(&pack.id).unwrap();
    assert_eq!(synced.sync_status, "synced");
    assert_eq!(synced.applied_agents[0].synced_revision, 3);
}

#[test]
fn reopening_service_recovers_interrupted_pack_syncs() {
    let (_home, svc, _lock) = fresh_service("pack-sync-recovery");
    let src = write_skill(&svc.home.join("s"), "one", "skill-one", Some("v1"));
    svc.execute_add_center_skill(
        AddCenterSkillInput {
            source_path: src.display().to_string(),
            source_type: "local_folder".to_string(),
            source_uri: None,
            imported_from_agent: None,
            imported_from_path: None,
            multi: None,
            import_mode: None,
        },
        vec![],
    )
    .unwrap();
    svc.upsert_skill_pack(UpsertPackInput {
        id: "p-recovery".to_string(),
        name: "Recovery".to_string(),
        description: "".to_string(),
        tags: vec![],
        skill_ids: vec!["skill-one".to_string()],
    })
    .unwrap();
    svc.apply_skill_pack("p-recovery", vec!["codex".to_string()], "link".to_string())
        .unwrap();
    svc.db
        .with_conn(|connection| {
            connection
                .execute(
                    "UPDATE skill_pack_agent_syncs SET status = 'syncing' WHERE pack_id = 'p-recovery'",
                    [],
                )
                .map(|_| ())
                .map_err(|error| error.to_string())
        })
        .unwrap();

    drop(svc);
    let reopened = Service::new(&fsutil::default_sqlite_path(), fsutil::home()).unwrap();
    let status = reopened
        .db
        .with_conn(|connection| {
            connection
                .query_row(
                    "SELECT status FROM skill_pack_agent_syncs WHERE pack_id = 'p-recovery' AND agent_id = 'codex'",
                    [],
                    |row| row.get::<_, String>(0),
                )
                .map_err(|error| error.to_string())
        })
        .unwrap();

    assert_eq!(status, "pending");
}

#[test]
fn apply_pack_accepts_blocker_decisions_for_unmanaged_targets() {
    let (_home, svc, _lock) = fresh_service("pack-blocker-decisions");
    let src = write_skill(
        &svc.home.join("s"),
        "find-skills",
        "find-skills",
        Some("center-version"),
    );
    svc.execute_add_center_skill(
        AddCenterSkillInput {
            source_path: src.display().to_string(),
            source_type: "local_folder".to_string(),
            source_uri: None,
            imported_from_agent: None,
            imported_from_path: None,
            multi: None,
            import_mode: None,
        },
        vec![],
    )
    .unwrap();
    let unmanaged = write_skill(
        &svc.home.join(".codex/skills"),
        "find-skills",
        "find-skills",
        Some("agent-version"),
    );

    let preview = svc
        .apply_skill_pack("default", vec!["codex".to_string()], "copy".to_string())
        .unwrap();
    assert_eq!(preview.blockers.len(), 1);
    assert_eq!(
        fs::read_to_string(unmanaged.join("reference.md")).unwrap(),
        "agent-version"
    );

    let applied = svc
        .apply_skill_pack_with_decisions(
            "default",
            vec!["codex".to_string()],
            "copy".to_string(),
            vec![DistributionBlockerDecision {
                skill_id: "find-skills".to_string(),
                agent_id: "codex".to_string(),
                action: "overwrite".to_string(),
            }],
        )
        .unwrap();
    assert!(applied.blockers.is_empty());
    assert!(applied
        .changes
        .iter()
        .any(|change| change.action == "overwrite"));
    assert_eq!(
        fs::read_to_string(unmanaged.join("reference.md")).unwrap(),
        "center-version"
    );

    let detail = svc.get_skill_detail("find-skills").unwrap();
    assert_eq!(detail.targets.len(), 1);
    assert!(detail.targets[0]
        .claims
        .iter()
        .any(|claim| claim.claim_type == "pack" && claim.pack_id.as_deref() == Some("default")));
}

#[test]
fn default_pack_is_virtual_and_always_contains_all_center_skills() {
    let (_home, svc, _lock) = fresh_service("default-pack-virtual");
    let first = write_skill(&svc.home.join("s"), "one", "skill-one", Some("v1"));
    let second = write_skill(&svc.home.join("s"), "two", "skill-two", Some("v1"));
    for src in [first, second] {
        svc.execute_add_center_skill(
            AddCenterSkillInput {
                source_path: src.display().to_string(),
                source_type: "local_folder".to_string(),
                source_uri: None,
                imported_from_agent: None,
                imported_from_path: None,
                multi: None,
                import_mode: None,
            },
            vec![],
        )
        .unwrap();
    }

    let packs = svc.list_skill_packs().unwrap();
    let default = packs.iter().find(|pack| pack.id == "default").unwrap();
    assert_eq!(default.name, "全量技能包");
    assert_eq!(default.member_count, 2);
    assert!(default.healthy);

    let detail = svc.get_skill_pack_detail("default").unwrap();
    assert_eq!(detail.members.len(), 2);
    assert!(detail
        .members
        .iter()
        .any(|member| member.skill_id == "skill-one"));
    assert!(detail
        .members
        .iter()
        .any(|member| member.skill_id == "skill-two"));

    let err = svc
        .upsert_skill_pack(UpsertPackInput {
            id: "default".to_string(),
            name: "Changed".to_string(),
            description: "".to_string(),
            tags: vec![],
            skill_ids: vec!["skill-one".to_string()],
        })
        .unwrap_err();
    assert!(err.contains("cannot be edited"));
}

#[test]
fn revoking_default_pack_preserves_direct_claims() {
    let (_home, svc, _lock) = fresh_service("default-pack-revoke-direct");
    let first = write_skill(&svc.home.join("s"), "one", "skill-one", Some("v1"));
    let second = write_skill(&svc.home.join("s"), "two", "skill-two", Some("v1"));
    for src in [first, second] {
        svc.execute_add_center_skill(
            AddCenterSkillInput {
                source_path: src.display().to_string(),
                source_type: "local_folder".to_string(),
                source_uri: None,
                imported_from_agent: None,
                imported_from_path: None,
                multi: None,
                import_mode: None,
            },
            vec![],
        )
        .unwrap();
    }

    let direct_preview = svc
        .preview_distribute_skill(
            vec!["skill-one".to_string()],
            vec!["codex".to_string()],
            "copy".to_string(),
        )
        .unwrap();
    svc.execute_distribute_skill(direct_preview, ClaimOrigin::Direct)
        .unwrap();
    svc.apply_skill_pack("default", vec!["codex".to_string()], "copy".to_string())
        .unwrap();

    let one = svc.get_skill_detail("skill-one").unwrap();
    assert_eq!(one.targets[0].claims.len(), 2);
    let two = svc.get_skill_detail("skill-two").unwrap();
    assert_eq!(two.targets[0].claims.len(), 1);

    let res = svc
        .remove_skill_pack_from_agent("default", "codex")
        .unwrap();
    assert_eq!(res.removed_claims, 2);
    assert_eq!(res.preserved_targets, 1);
    assert_eq!(res.removed_targets, 1);

    let one = svc.get_skill_detail("skill-one").unwrap();
    assert_eq!(one.targets.len(), 1);
    assert_eq!(one.targets[0].claims.len(), 1);
    assert_eq!(one.targets[0].claims[0].claim_type, "direct");
    assert!(svc
        .get_skill_detail("skill-two")
        .unwrap()
        .targets
        .is_empty());
}

#[test]
fn revoking_default_pack_keeps_agent_detail_and_overview_readable() {
    let (_home, svc, _lock) = fresh_service("default-pack-revoke-refresh");
    let first = write_skill(&svc.home.join("s"), "one", "skill-one", Some("v1"));
    let second = write_skill(&svc.home.join("s"), "two", "skill-two", Some("v1"));
    for src in [first, second] {
        svc.execute_add_center_skill(
            AddCenterSkillInput {
                source_path: src.display().to_string(),
                source_type: "local_folder".to_string(),
                source_uri: None,
                imported_from_agent: None,
                imported_from_path: None,
                multi: None,
                import_mode: None,
            },
            vec![],
        )
        .unwrap();
    }

    svc.apply_skill_pack("default", vec!["hermes".to_string()], "link".to_string())
        .unwrap();
    let detail = svc.get_agent_detail("hermes").unwrap();
    assert_eq!(detail.applied_packs.len(), 1);
    assert_eq!(detail.applied_packs[0].pack_name, "全量技能包");

    svc.remove_skill_pack_from_agent("default", "hermes")
        .unwrap();

    let detail = svc.get_agent_detail("hermes").unwrap();
    assert!(detail.applied_packs.is_empty());
    let overview = svc.overview().unwrap();
    let default_pack = overview
        .packs
        .iter()
        .find(|pack| pack.id == "default")
        .unwrap();
    assert_eq!(default_pack.applied_agent_count, 0);
}

#[test]
fn remove_skill_from_applied_pack_can_keep_standalone() {
    let (_home, svc, _lock) = fresh_service("pack-keep-standalone");
    let src = write_skill(&svc.home.join("s"), "lint", "lint-helper", Some("v1"));
    svc.execute_add_center_skill(
        AddCenterSkillInput {
            source_path: src.display().to_string(),
            source_type: "local_folder".to_string(),
            source_uri: None,
            imported_from_agent: None,
            imported_from_path: None,
            multi: None,
            import_mode: None,
        },
        vec![],
    )
    .unwrap();
    svc.upsert_skill_pack(UpsertPackInput {
        id: "p-keep".to_string(),
        name: "Keep".to_string(),
        description: "".to_string(),
        tags: vec![],
        skill_ids: vec!["lint-helper".to_string()],
    })
    .unwrap();
    svc.apply_skill_pack(
        "p-keep",
        vec!["claude-code".to_string()],
        "copy".to_string(),
    )
    .unwrap();

    let before = svc
        .preview_remove_skill_from_pack("p-keep", "lint-helper")
        .unwrap();
    assert_eq!(before.applied_agent_count, 1);
    assert_eq!(before.affected_targets.len(), 1);

    svc.remove_skill_from_pack("p-keep", "lint-helper", false)
        .unwrap();
    let pack = svc.get_skill_pack_detail("p-keep").unwrap();
    assert!(pack.members.is_empty());
    let detail = svc.get_skill_detail("lint-helper").unwrap();
    assert_eq!(detail.targets.len(), 1, "target kept as standalone install");
    assert!(Path::new(&detail.targets[0].target_path).exists());
    assert!(detail.targets[0]
        .claims
        .iter()
        .any(|c| c.claim_type == "direct"));
    assert!(!detail.targets[0]
        .claims
        .iter()
        .any(|c| c.pack_id.as_deref() == Some("p-keep")));
}

// ── Copy sync: outdated / modified / diverged ───────────────────

fn copy_sync_fixture(svc: &Service) -> (PathBuf, SkillTargetDetail) {
    let center = add_center_test_skill(svc, "source", "review");
    let preview = svc
        .preview_distribute_skill(vec!["review".into()], vec!["codex".into()], "copy".into())
        .unwrap();
    svc.execute_distribute_skill(preview, ClaimOrigin::Direct)
        .unwrap();
    let target = svc.get_skill_detail("review").unwrap().targets.remove(0);
    fs::write(
        Path::new(&target.target_path).join("reference.md"),
        "agent edit",
    )
    .unwrap();
    (center, target)
}

#[test]
fn windows_skill_paths_copy_sync_preserves_the_destination_when_the_source_is_missing() {
    for action in ["center_over_agent", "agent_over_center"] {
        let (_home, svc, _lock) = fresh_service("copy-sync-missing-source");
        let (center, target) = copy_sync_fixture(&svc);
        let agent = Path::new(&target.target_path);
        let (source, destination, expected) = if action == "center_over_agent" {
            (center.as_path(), agent, "agent edit")
        } else {
            (agent, center.as_path(), "center")
        };
        fs::remove_dir_all(source).unwrap();

        assert!(svc.execute_sync_copy_target(&target.id, action).is_err());
        assert_eq!(
            fs::read_to_string(destination.join("reference.md")).unwrap(),
            expected
        );
        assert!(destination.join("SKILL.md").is_file());
    }
}

#[test]
fn windows_skill_paths_copy_sync_restores_both_versions_after_a_database_failure() {
    for action in ["center_over_agent", "agent_over_center"] {
        let (_home, svc, _lock) = fresh_service("copy-sync-database-failure");
        let (center, target) = copy_sync_fixture(&svc);
        let agent = Path::new(&target.target_path);
        svc.db()
            .with_conn(|connection| {
                connection
                    .execute_batch(
                        "CREATE TRIGGER reject_copy_reconciliation BEFORE UPDATE ON skill_targets
                     BEGIN SELECT RAISE(ABORT, 'synchronization failed'); END;",
                    )
                    .map_err(|error| error.to_string())
            })
            .unwrap();

        let error = svc
            .execute_sync_copy_target(&target.id, action)
            .unwrap_err();
        assert!(error.contains("synchronization failed"), "{error}");
        assert_eq!(
            fs::read_to_string(center.join("reference.md")).unwrap(),
            "center"
        );
        assert_eq!(
            fs::read_to_string(agent.join("reference.md")).unwrap(),
            "agent edit"
        );
    }
}

#[test]
fn windows_skill_paths_copy_sync_reports_the_backup_if_rollback_is_blocked() {
    let (_home, svc, _lock) = fresh_service("copy-sync-recovery");
    let destination = add_center_test_skill(&svc, "source", "review");
    let pending_path = std::cell::RefCell::new(PathBuf::new());

    let error = fsutil::replace_skill_directory(
        &destination,
        |pending| {
            write_skill(
                pending.parent().unwrap(),
                "incoming",
                "review",
                Some("replacement"),
            );
            pending_path.replace(pending.to_path_buf());
            Ok(())
        },
        || {
            let pending = pending_path.borrow();
            fs::create_dir(&*pending).unwrap();
            fs::write(pending.join("collision"), "existing").unwrap();
            Err::<(), _>("synchronization failed".into())
        },
    )
    .unwrap_err();
    let pending = pending_path.into_inner();
    let recovery = pending.parent().unwrap();
    assert!(error.contains("Skill recovery files are at"), "{error}");
    assert!(error.contains(&recovery.display().to_string()), "{error}");
    assert_eq!(
        fs::read_to_string(recovery.join("previous/reference.md")).unwrap(),
        "center"
    );
    assert_eq!(
        fs::read_to_string(pending.join("collision")).unwrap(),
        "existing"
    );
}

#[test]
fn copy_sync_detects_outdated_modified_diverged() {
    let (_home, svc, _lock) = fresh_service("sync");
    let src = write_skill(
        &svc.home.join("s"),
        "rev",
        "release-checklist",
        Some("original"),
    );
    svc.execute_add_center_skill(
        AddCenterSkillInput {
            source_path: src.display().to_string(),
            source_type: "local_folder".to_string(),
            source_uri: None,
            imported_from_agent: None,
            imported_from_path: None,
            multi: None,
            import_mode: None,
        },
        vec![],
    )
    .unwrap();
    let p = svc
        .preview_distribute_skill(
            vec!["release-checklist".to_string()],
            vec!["codex".to_string()],
            "copy".to_string(),
        )
        .unwrap();
    svc.execute_distribute_skill(p, ClaimOrigin::Direct)
        .unwrap();
    let target_id = svc.get_skill_detail("release-checklist").unwrap().targets[0]
        .id
        .clone();

    // center-only change → outdated
    let center = svc.center_path().unwrap().join("release-checklist");
    fs::write(center.join("reference.md"), "center-updated").unwrap();
    let prev = svc.preview_sync_copy_target(&target_id).unwrap();
    assert_eq!(prev.state, "copy_outdated");
    assert_eq!(prev.suggested, "center_over_agent");

    // execute center_over_agent → resolves
    svc.execute_sync_copy_target(&target_id, "center_over_agent")
        .unwrap();
    let prev = svc.preview_sync_copy_target(&target_id).unwrap();
    assert_eq!(prev.state, "ok");

    // agent-only change → modified
    let target_path = svc.get_skill_detail("release-checklist").unwrap().targets[0]
        .target_path
        .clone();
    fs::write(Path::new(&target_path).join("reference.md"), "agent-edited").unwrap();
    let prev = svc.preview_sync_copy_target(&target_id).unwrap();
    assert_eq!(prev.state, "copy_modified");

    // both change → diverged
    fs::write(center.join("reference.md"), "center-again").unwrap();
    let prev = svc.preview_sync_copy_target(&target_id).unwrap();
    assert_eq!(prev.state, "copy_diverged");
    assert_eq!(prev.suggested, "manual");
}

#[test]
fn copy_target_diff_lists_changed_files_against_center() {
    let (_home, svc, _lock) = fresh_service("copy-diff");
    let src = write_skill(
        &svc.home.join("s"),
        "rev",
        "release-checklist",
        Some("original"),
    );
    svc.execute_add_center_skill(
        AddCenterSkillInput {
            source_path: src.display().to_string(),
            source_type: "local_folder".to_string(),
            source_uri: None,
            imported_from_agent: None,
            imported_from_path: None,
            multi: None,
            import_mode: None,
        },
        vec![],
    )
    .unwrap();
    let preview = svc
        .preview_distribute_skill(
            vec!["release-checklist".to_string()],
            vec!["codex".to_string()],
            "copy".to_string(),
        )
        .unwrap();
    svc.execute_distribute_skill(preview, ClaimOrigin::Direct)
        .unwrap();
    let detail = svc.get_skill_detail("release-checklist").unwrap();
    let target = detail.targets[0].clone();
    let center = svc.center_path().unwrap().join("release-checklist");
    let copy = Path::new(&target.target_path);

    fs::write(center.join("center-only.md"), "only in center").unwrap();
    fs::write(copy.join("reference.md"), "edited in agent").unwrap();
    fs::write(copy.join("copy-only.md"), "only in copy").unwrap();

    let diff = svc.preview_copy_target_diff(&target.id).unwrap();
    let files: Vec<_> = diff
        .files
        .iter()
        .map(|file| (file.path.as_str(), file.change_type.as_str()))
        .collect();

    assert_eq!(diff.state, "copy_diverged");
    assert!(files.contains(&("center-only.md", "copy_removed")));
    assert!(files.contains(&("reference.md", "modified")));
    assert!(files.contains(&("copy-only.md", "copy_added")));
    let modified = diff
        .files
        .iter()
        .find(|file| file.path == "reference.md")
        .unwrap();
    assert_eq!(modified.center_content.as_deref(), Some("original"));
    assert_eq!(modified.copy_content.as_deref(), Some("edited in agent"));
}

#[test]
fn list_center_skills_refreshes_live_copy_status() {
    let (_home, svc, _lock) = fresh_service("list-refresh-copy-status");
    let src = write_skill(
        &svc.home.join("s"),
        "rev",
        "release-checklist",
        Some("original"),
    );
    svc.execute_add_center_skill(
        AddCenterSkillInput {
            source_path: src.display().to_string(),
            source_type: "local_folder".to_string(),
            source_uri: None,
            imported_from_agent: None,
            imported_from_path: None,
            multi: None,
            import_mode: None,
        },
        vec![],
    )
    .unwrap();
    let preview = svc
        .preview_distribute_skill(
            vec!["release-checklist".to_string()],
            vec!["hermes".to_string()],
            "copy".to_string(),
        )
        .unwrap();
    svc.execute_distribute_skill(preview, ClaimOrigin::Direct)
        .unwrap();
    let detail = svc.get_skill_detail("release-checklist").unwrap();
    let target_path = Path::new(&detail.targets[0].target_path);
    fs::write(target_path.join("reference.md"), "edited in agent").unwrap();

    let summary = svc
        .list_center_skills()
        .unwrap()
        .into_iter()
        .find(|skill| skill.id == "release-checklist")
        .unwrap();

    assert_eq!(summary.status, "copyDiverged");
    assert_eq!(summary.installed_agents[0].status, "copy_modified");
}

#[test]
fn refresh_overview_returns_fresh_copy_status_without_second_live_list_refresh() {
    let (_home, svc, _lock) = fresh_service("refresh-overview-copy-status");
    let src = write_skill(
        &svc.home.join("s"),
        "rev",
        "release-checklist",
        Some("original"),
    );
    svc.execute_add_center_skill(
        AddCenterSkillInput {
            source_path: src.display().to_string(),
            source_type: "local_folder".to_string(),
            source_uri: None,
            imported_from_agent: None,
            imported_from_path: None,
            multi: None,
            import_mode: None,
        },
        vec![],
    )
    .unwrap();
    let preview = svc
        .preview_distribute_skill(
            vec!["release-checklist".to_string()],
            vec!["codex".to_string()],
            "copy".to_string(),
        )
        .unwrap();
    svc.execute_distribute_skill(preview, ClaimOrigin::Direct)
        .unwrap();
    let detail = svc.get_skill_detail("release-checklist").unwrap();
    fs::write(
        Path::new(&detail.targets[0].target_path).join("reference.md"),
        "edited in agent",
    )
    .unwrap();

    let overview = svc.refresh_overview().unwrap();
    let summary = overview
        .skills
        .into_iter()
        .find(|skill| skill.id == "release-checklist")
        .unwrap();

    assert_eq!(summary.status, "copyDiverged");
    assert_eq!(summary.installed_agents[0].status, "copy_modified");
}

#[test]
fn overview_uses_cached_target_status_without_live_filesystem_refresh() {
    let (_home, svc, _lock) = fresh_service("overview-cached-copy-status");
    let src = write_skill(
        &svc.home.join("s"),
        "rev",
        "release-checklist",
        Some("original"),
    );
    svc.execute_add_center_skill(
        AddCenterSkillInput {
            source_path: src.display().to_string(),
            source_type: "local_folder".to_string(),
            source_uri: None,
            imported_from_agent: None,
            imported_from_path: None,
            multi: None,
            import_mode: None,
        },
        vec![],
    )
    .unwrap();
    let preview = svc
        .preview_distribute_skill(
            vec!["release-checklist".to_string()],
            vec!["codex".to_string()],
            "copy".to_string(),
        )
        .unwrap();
    svc.execute_distribute_skill(preview, ClaimOrigin::Direct)
        .unwrap();
    let detail = svc.get_skill_detail("release-checklist").unwrap();
    fs::write(
        Path::new(&detail.targets[0].target_path).join("reference.md"),
        "edited in agent",
    )
    .unwrap();

    let overview = svc.overview().unwrap();
    let summary = overview
        .skills
        .into_iter()
        .find(|skill| skill.id == "release-checklist")
        .unwrap();

    assert_eq!(summary.status, "ok");
    assert_eq!(summary.installed_agents[0].status, "ok");
}

#[test]
fn delete_skill_target_distribution_removes_copy_and_db_target() {
    let (_home, svc, _lock) = fresh_service("delete-target-distribution");
    let src = write_skill(
        &svc.home.join("s"),
        "rev",
        "release-checklist",
        Some("original"),
    );
    svc.execute_add_center_skill(
        AddCenterSkillInput {
            source_path: src.display().to_string(),
            source_type: "local_folder".to_string(),
            source_uri: None,
            imported_from_agent: None,
            imported_from_path: None,
            multi: None,
            import_mode: None,
        },
        vec![],
    )
    .unwrap();
    let preview = svc
        .preview_distribute_skill(
            vec!["release-checklist".to_string()],
            vec!["codex".to_string()],
            "copy".to_string(),
        )
        .unwrap();
    svc.execute_distribute_skill(preview, ClaimOrigin::Direct)
        .unwrap();
    let target = svc.get_skill_detail("release-checklist").unwrap().targets[0].clone();
    let target_path = Path::new(&target.target_path);
    assert!(target_path.exists());

    svc.delete_skill_target_distribution(&target.id).unwrap();

    assert!(!target_path.exists());
    let detail = svc.get_skill_detail("release-checklist").unwrap();
    assert!(detail.targets.is_empty());
    assert!(detail.summary.installed_agents.is_empty());
}

#[test]
fn delete_skill_target_distribution_cleans_only_matching_stale_inventory() {
    let (_home, svc, _lock) = fresh_service("delete-target-incremental-inventory");
    let src = write_skill(&svc.home.join("s"), "rev", "incremental-delete", Some("v1"));
    svc.execute_add_center_skill(
        AddCenterSkillInput {
            source_path: src.display().to_string(),
            source_type: "local_folder".to_string(),
            source_uri: None,
            imported_from_agent: None,
            imported_from_path: None,
            multi: None,
            import_mode: None,
        },
        vec![],
    )
    .unwrap();
    let preview = svc
        .preview_distribute_skill(
            vec!["incremental-delete".to_string()],
            vec!["codex".to_string()],
            "copy".to_string(),
        )
        .unwrap();
    svc.execute_distribute_skill(preview, ClaimOrigin::Direct)
        .unwrap();
    let target = svc.get_skill_detail("incremental-delete").unwrap().targets[0].clone();
    let unrelated_path = svc.home.join(".codex/skills/unrelated-stale");
    svc.db()
        .with_conn(|connection| {
            for (id, path) in [
                ("unm-matching-stale", target.target_path.clone()),
                ("unm-unrelated-stale", unrelated_path.display().to_string()),
            ] {
                connection
                    .execute(
                        "INSERT INTO unmanaged_items(id, item_type, agent_id, path, inferred_skill_id, hash, reason, first_seen_at, last_seen_at)
                         VALUES (?1, 'skill', 'codex', ?2, 'stale', NULL, 'not_in_center_library', '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z')",
                        params![id, path],
                    )
                    .map_err(|error| error.to_string())?;
            }
            Ok(())
        })
        .unwrap();

    svc.delete_skill_target_distribution(&target.id).unwrap();

    let remaining = svc.list_unmanaged().unwrap();
    assert!(remaining.iter().all(|item| item.id != "unm-matching-stale"));
    assert!(remaining
        .iter()
        .any(|item| item.id == "unm-unrelated-stale"));
}

#[test]
fn refresh_agent_skill_view_reads_consistent_db_snapshot() {
    let (_home, svc, _lock) = fresh_service("agent-skill-view-snapshot");
    let unmanaged_path = write_skill(
        &svc.home.join(".codex/skills"),
        "view-unmanaged",
        "view-unmanaged",
        Some("v1"),
    );
    svc.refresh().unwrap();

    let snapshot = svc.refresh_agent_skill_view("codex").unwrap();

    assert_eq!(snapshot.agent_detail.id, "codex");
    assert_eq!(
        snapshot.overview.metrics.unmanaged_count,
        snapshot.unmanaged.len()
    );
    assert!(snapshot
        .unmanaged
        .iter()
        .any(|item| item.path == unmanaged_path.display().to_string()));
}

#[test]
fn delete_skill_target_distributions_removes_multiple_targets() {
    let (_home, svc, _lock) = fresh_service("delete-target-distributions");
    let src_one = write_skill(
        &svc.home.join("s1"),
        "rev",
        "release-checklist",
        Some("one"),
    );
    let src_two = write_skill(&svc.home.join("s2"), "rev", "deploy-guide", Some("two"));
    for source_path in [src_one, src_two] {
        svc.execute_add_center_skill(
            AddCenterSkillInput {
                source_path: source_path.display().to_string(),
                source_type: "local_folder".to_string(),
                source_uri: None,
                imported_from_agent: None,
                imported_from_path: None,
                multi: None,
                import_mode: None,
            },
            vec![],
        )
        .unwrap();
    }
    let preview = svc
        .preview_distribute_skill(
            vec!["release-checklist".to_string(), "deploy-guide".to_string()],
            vec!["codex".to_string()],
            "copy".to_string(),
        )
        .unwrap();
    svc.execute_distribute_skill(preview, ClaimOrigin::Direct)
        .unwrap();
    let first = svc.get_skill_detail("release-checklist").unwrap().targets[0].clone();
    let second = svc.get_skill_detail("deploy-guide").unwrap().targets[0].clone();
    let first_path = Path::new(&first.target_path);
    let second_path = Path::new(&second.target_path);
    assert!(first_path.exists());
    assert!(second_path.exists());

    let targets = [first.id.clone(), second.id.clone()];
    let reviewed = |agent_id: &str| agent_meta::AgentSkillCleanupReview {
        agent_id: agent_id.to_string(),
        directories: agent_meta::owned_skill_directories(&svc.home, agent_id),
    };
    svc.verify_managed_skill_cleanup(&reviewed("codex"), &targets)
        .unwrap();
    assert!(svc
        .verify_managed_skill_cleanup(&reviewed("claude-code"), &targets)
        .is_err());

    let result = svc
        .delete_skill_target_distributions(vec![first.id.clone(), second.id.clone()])
        .unwrap();

    assert_eq!(result.deleted, 2);
    assert!(result.failures.is_empty());
    assert!(!first_path.exists());
    assert!(!second_path.exists());
    assert!(svc
        .get_skill_detail("release-checklist")
        .unwrap()
        .targets
        .is_empty());
    assert!(svc
        .get_skill_detail("deploy-guide")
        .unwrap()
        .targets
        .is_empty());
}

#[test]
#[cfg(unix)]
fn delete_shared_managed_leaf_unlinks_only_target_and_preserves_center_skill() {
    let (_home, svc, _lock) = fresh_service("delete-shared-managed-leaf");
    let center = add_center_test_skill(&svc, "shared-managed-source", "shared-managed");
    let shared_root = svc.home.join(".agents/skills");
    fs::create_dir_all(&shared_root).unwrap();
    let target_path = shared_root.join("shared-managed");
    std::os::unix::fs::symlink(&center, &target_path).unwrap();
    insert_shared_managed_target(
        &svc,
        "tgt-shared-managed-delete",
        "shared-managed",
        &target_path,
        "link",
    );
    svc.db()
        .with_conn(|connection| {
            connection
                .execute(
                    "INSERT INTO skill_target_claims(id, target_id, claim_type, pack_id, created_at)
                     VALUES ('clm-shared-managed-delete', 'tgt-shared-managed-delete', 'direct', NULL, '2026-01-01T00:00:00Z')",
                    [],
                )
                .map(|_| ())
                .map_err(|error| error.to_string())
        })
        .unwrap();

    let result = svc
        .delete_skill_target_distributions(vec!["tgt-shared-managed-delete".to_string()])
        .unwrap();

    assert_eq!(result.deleted, 1);
    assert!(result.failures.is_empty());
    assert!(!target_path.exists());
    assert!(!target_path.is_symlink());
    assert!(fsutil::is_skill_dir(&center));
    let detail = svc.get_skill_detail("shared-managed").unwrap();
    assert!(detail.targets.is_empty());
    assert_eq!(detail.summary.center_path, center.display().to_string());
    let claim_count = svc
        .db()
        .with_conn(|connection| {
            connection
                .query_row(
                    "SELECT COUNT(*) FROM skill_target_claims WHERE id = 'clm-shared-managed-delete'",
                    [],
                    |row| row.get::<_, i64>(0),
                )
                .map_err(|error| error.to_string())
        })
        .unwrap();
    assert_eq!(claim_count, 0);
}

#[test]
fn delete_shared_managed_skill_rejects_root_outside_and_traversal_paths() {
    let (_home, svc, _lock) = fresh_service("delete-shared-managed-boundary");
    add_center_test_skill(&svc, "shared-boundary-source", "shared-boundary");
    let shared_root = svc.home.join(".agents/skills");
    fs::create_dir_all(shared_root.join("nested")).unwrap();
    let outside = write_skill(
        &svc.home.join("Documents"),
        "outside",
        "outside-skill",
        Some("outside"),
    );
    let traversal = shared_root
        .join("nested")
        .join("..")
        .join("..")
        .join("..")
        .join("Documents")
        .join("outside");
    insert_shared_managed_target(
        &svc,
        "tgt-shared-managed-boundary",
        "shared-boundary",
        &shared_root.join("initial"),
        "copy",
    );

    for unsafe_path in [&shared_root, &outside, &traversal] {
        svc.db()
            .with_conn(|connection| {
                connection
                    .execute(
                        "UPDATE skill_targets SET target_path = ?1 WHERE id = 'tgt-shared-managed-boundary'",
                        [unsafe_path.display().to_string()],
                    )
                    .map(|_| ())
                    .map_err(|error| error.to_string())
            })
            .unwrap();

        let result = svc
            .delete_skill_target_distributions(vec!["tgt-shared-managed-boundary".to_string()])
            .unwrap();

        assert_eq!(result.deleted, 0);
        assert_eq!(result.failures.len(), 1);
        assert!(result.failures[0]
            .error
            .contains("trusted .agents skill root"));
        let target_count = svc
            .db()
            .with_conn(|connection| {
                connection
                    .query_row(
                        "SELECT COUNT(*) FROM skill_targets WHERE id = 'tgt-shared-managed-boundary'",
                        [],
                        |row| row.get::<_, i64>(0),
                    )
                    .map_err(|error| error.to_string())
            })
            .unwrap();
        assert_eq!(target_count, 1);
        assert!(unsafe_path.exists());
    }
}

#[test]
#[cfg(unix)]
fn shared_managed_and_unmanaged_deletes_reject_symlinked_owner_boundaries() {
    let (_home, svc, _lock) = fresh_service("delete-shared-symlinked-boundaries");
    add_center_test_skill(&svc, "shared-symlink-source", "shared-symlink-managed");
    let agents_root = svc.home.join(".agents");
    let shared_root = agents_root.join("skills");
    let managed_path = write_skill(
        &shared_root,
        "shared-managed",
        "shared-symlink-managed",
        Some("managed"),
    );
    let unmanaged_path = write_skill(
        &shared_root,
        "shared-unmanaged",
        "shared-symlink-unmanaged",
        Some("unmanaged"),
    );
    svc.scan_one_agent_into_db("agents").unwrap();
    let unmanaged_id = svc
        .list_unmanaged()
        .unwrap()
        .into_iter()
        .find(|item| item.path == unmanaged_path.display().to_string())
        .map(|item| item.id)
        .expect("shared unmanaged skill found");
    insert_shared_managed_target(
        &svc,
        "tgt-shared-symlink-boundary",
        "shared-symlink-managed",
        &managed_path,
        "copy",
    );

    let real_shared_root = svc.home.join("shared-skills-real");
    fs::rename(&shared_root, &real_shared_root).unwrap();
    std::os::unix::fs::symlink(&real_shared_root, &shared_root).unwrap();

    let managed_root_error = svc
        .delete_skill_target_distribution("tgt-shared-symlink-boundary")
        .unwrap_err();
    let unmanaged_root_error = svc
        .delete_unmanaged_agent_skill("agents", &unmanaged_id)
        .unwrap_err();
    assert!(managed_root_error.contains("trusted .agents skill root"));
    assert!(unmanaged_root_error.contains("outside 'agents' skill roots"));
    assert!(managed_path.exists());
    assert!(unmanaged_path.exists());

    fs::remove_file(&shared_root).unwrap();
    fs::rename(&real_shared_root, &shared_root).unwrap();
    let real_agents_root = svc.home.join("agents-root-real");
    fs::rename(&agents_root, &real_agents_root).unwrap();
    std::os::unix::fs::symlink(&real_agents_root, &agents_root).unwrap();

    let managed_parent_error = svc
        .delete_skill_target_distribution("tgt-shared-symlink-boundary")
        .unwrap_err();
    let unmanaged_parent_error = svc
        .delete_unmanaged_agent_skill("agents", &unmanaged_id)
        .unwrap_err();
    assert!(managed_parent_error.contains("trusted .agents skill root"));
    assert!(unmanaged_parent_error.contains("outside 'agents' skill roots"));
    assert!(managed_path.exists());
    assert!(unmanaged_path.exists());
    let target_count = svc
        .db()
        .with_conn(|connection| {
            connection
                .query_row(
                    "SELECT COUNT(*) FROM skill_targets WHERE id = 'tgt-shared-symlink-boundary'",
                    [],
                    |row| row.get::<_, i64>(0),
                )
                .map_err(|error| error.to_string())
        })
        .unwrap();
    assert_eq!(target_count, 1);
    assert!(svc
        .list_unmanaged()
        .unwrap()
        .iter()
        .any(|item| item.id == unmanaged_id));
}

// ── Delete center skill preview ──────────────────────────────────

#[test]
fn delete_center_skill_preview_lists_targets() {
    let (_home, svc, _lock) = fresh_service("delete");
    let src = write_skill(&svc.home.join("s"), "rev", "release-checklist", Some("v1"));
    svc.execute_add_center_skill(
        AddCenterSkillInput {
            source_path: src.display().to_string(),
            source_type: "local_folder".to_string(),
            source_uri: None,
            imported_from_agent: None,
            imported_from_path: None,
            multi: None,
            import_mode: None,
        },
        vec![],
    )
    .unwrap();
    let p = svc
        .preview_distribute_skill(
            vec!["release-checklist".to_string()],
            vec!["claude-code".to_string()],
            "link".to_string(),
        )
        .unwrap();
    svc.execute_distribute_skill(p, ClaimOrigin::Direct)
        .unwrap();

    let preview = svc
        .preview_delete_center_skill("release-checklist")
        .unwrap();
    assert!(!preview.removable, "linked targets block removal");
    assert_eq!(preview.affected_targets.len(), 1);

    let target_path = PathBuf::from(&preview.affected_targets[0].target_path);
    assert!(target_path.is_symlink());

    // default action keeps Agent installs by turning links into standalone copies.
    svc.execute_delete_center_skill("release-checklist", false)
        .unwrap();
    assert!(svc.get_skill_detail("release-checklist").is_err());
    assert!(target_path.is_dir());
    assert!(!target_path.is_symlink());
    assert!(target_path.join("SKILL.md").exists());
    assert_eq!(
        svc.list_unmanaged()
            .unwrap()
            .iter()
            .filter(|item| item.path == target_path.display().to_string())
            .count(),
        1
    );
}

#[test]
fn delete_center_skill_can_remove_agent_installs() {
    let (_home, svc, _lock) = fresh_service("delete-remove-targets");
    let src = write_skill(&svc.home.join("s"), "rev", "release-checklist", Some("v1"));
    svc.execute_add_center_skill(
        AddCenterSkillInput {
            source_path: src.display().to_string(),
            source_type: "local_folder".to_string(),
            source_uri: None,
            imported_from_agent: None,
            imported_from_path: None,
            multi: None,
            import_mode: None,
        },
        vec![],
    )
    .unwrap();
    let p = svc
        .preview_distribute_skill(
            vec!["release-checklist".to_string()],
            vec!["claude-code".to_string()],
            "link".to_string(),
        )
        .unwrap();
    svc.execute_distribute_skill(p, ClaimOrigin::Direct)
        .unwrap();

    let preview = svc
        .preview_delete_center_skill("release-checklist")
        .unwrap();
    let target_path = PathBuf::from(&preview.affected_targets[0].target_path);
    assert!(target_path.is_symlink());

    svc.execute_delete_center_skill("release-checklist", true)
        .unwrap();
    assert!(svc.get_skill_detail("release-checklist").is_err());
    assert!(!target_path.exists());
}

#[test]
fn delete_center_skills_batch_preserves_agent_installs_once() {
    let (_home, svc, _lock) = fresh_service("delete-batch");
    for skill_id in ["release-checklist", "deploy-guide"] {
        let src = write_skill(
            &svc.home.join("s").join(skill_id),
            "rev",
            skill_id,
            Some("v1"),
        );
        svc.execute_add_center_skill(
            AddCenterSkillInput {
                source_path: src.display().to_string(),
                source_type: "local_folder".to_string(),
                source_uri: None,
                imported_from_agent: None,
                imported_from_path: None,
                multi: None,
                import_mode: None,
            },
            vec![],
        )
        .unwrap();
    }
    let p = svc
        .preview_distribute_skill(
            vec!["release-checklist".to_string(), "deploy-guide".to_string()],
            vec!["claude-code".to_string()],
            "link".to_string(),
        )
        .unwrap();
    svc.execute_distribute_skill(p, ClaimOrigin::Direct)
        .unwrap();

    let preview = svc
        .preview_delete_center_skills(vec![
            "release-checklist".to_string(),
            "deploy-guide".to_string(),
        ])
        .unwrap();
    assert_eq!(preview.skill_ids.len(), 2);
    assert_eq!(preview.affected_targets.len(), 2);
    let target_paths = preview
        .affected_targets
        .iter()
        .map(|target| PathBuf::from(&target.target_path))
        .collect::<Vec<_>>();

    svc.execute_delete_center_skills(
        vec!["release-checklist".to_string(), "deploy-guide".to_string()],
        false,
    )
    .unwrap();

    assert!(svc.get_skill_detail("release-checklist").is_err());
    assert!(svc.get_skill_detail("deploy-guide").is_err());
    for target_path in target_paths {
        assert!(target_path.is_dir());
        assert!(!target_path.is_symlink());
        assert!(target_path.join("SKILL.md").exists());
    }
}

// ── Adopt unmanaged agent skill ─────────────────────────────────

#[test]
fn missing_unmanaged_adopt_record_returns_stable_error_code() {
    let (_home, svc, _lock) = fresh_service("adopt-missing-unmanaged");

    let err = svc
        .preview_adopt_agent_skill("claude-code", "unm-stale-record")
        .unwrap_err();

    assert!(
        err.starts_with("SKILL_UNMANAGED_STALE:"),
        "expected stable stale unmanaged error, got {err}"
    );
    assert!(
        !err.contains("Query returned no rows"),
        "database no-row error should not leak to callers"
    );
}

#[test]
fn adopt_import_keep_tracks_agent_skill_and_validates_option() {
    let (_home, svc, _lock) = fresh_service("adopt-keep");
    let rogue = write_skill(
        &svc.home.join(".claude/skills"),
        "rogue",
        "rogue-skill",
        Some("v1"),
    );
    svc.refresh().unwrap();
    let unmanaged = svc
        .list_unmanaged()
        .unwrap()
        .into_iter()
        .find(|u| u.path == rogue.display().to_string())
        .expect("unmanaged skill found");

    let preview = svc
        .preview_adopt_agent_skill("claude-code", &unmanaged.id)
        .unwrap();
    assert!(preview.options.iter().any(|o| o.value == "import_keep"));
    assert!(svc
        .execute_adopt_agent_skill("claude-code", &unmanaged.id, "overwrite_center", None)
        .is_err());

    let adopted = svc
        .execute_adopt_agent_skill("claude-code", &unmanaged.id, "import_keep", None)
        .unwrap();
    assert_eq!(adopted, "rogue-skill");
    let detail = svc.get_skill_detail("rogue-skill").unwrap();
    assert_eq!(detail.targets.len(), 1);
    assert_eq!(detail.targets[0].agent_id, "claude-code");
    assert_eq!(detail.targets[0].actual_mode, "copy");
    assert!(svc
        .list_unmanaged()
        .unwrap()
        .iter()
        .all(|u| u.id != unmanaged.id));
}

#[test]
fn windows_skill_paths_adoption_restores_existing_skills_after_registration_fails() {
    let (_home, svc, _lock) = fresh_service("adoption-rollback");
    let center = svc.center_path().unwrap();
    let existing = add_center_test_skill(&svc, "existing", "existing");
    let agent = agent_meta::agent_skills_dir(&svc.home, "codex").unwrap();
    let new_skill = write_skill(&agent, "new-skill", "new-skill", Some("agent version"));
    let conflict = write_skill(&agent, "existing", "existing", Some("conflicting version"));
    svc.refresh().unwrap();
    svc.db
        .with_conn(|connection| {
            connection
                .execute_batch(
                    "CREATE TRIGGER reject_adoption BEFORE INSERT ON skill_targets
             BEGIN SELECT RAISE(ABORT, 'adoption registration failed'); END;",
                )
                .map_err(|error| error.to_string())
        })
        .unwrap();

    let unmanaged_id = |path: &Path| {
        svc.list_unmanaged()
            .unwrap()
            .into_iter()
            .find(|item| Path::new(&item.path) == path)
            .unwrap()
            .id
    };
    let new_id = unmanaged_id(&new_skill);
    let conflict_id = unmanaged_id(&conflict);
    for option in ["import_copy", "import_link"] {
        let error = svc
            .execute_adopt_agent_skill("codex", &new_id, option, None)
            .unwrap_err();
        assert!(error.contains("adoption registration failed"));
        assert_eq!(
            fs::read_to_string(new_skill.join("reference.md")).unwrap(),
            "agent version"
        );
        assert!(!new_skill.is_symlink());
        assert!(!center.join("new-skill").exists());
        assert_eq!(unmanaged_id(&new_skill), new_id);
    }

    let error = svc
        .execute_adopt_agent_skill("codex", &conflict_id, "overwrite_center", None)
        .unwrap_err();
    assert!(error.contains("adoption registration failed"));
    assert_eq!(
        fs::read_to_string(existing.join("reference.md")).unwrap(),
        "center"
    );
    assert_eq!(
        fs::read_to_string(conflict.join("reference.md")).unwrap(),
        "conflicting version"
    );
    assert_eq!(unmanaged_id(&conflict), conflict_id);

    svc.db
        .with_conn(|connection| {
            connection
                .execute_batch("DROP TRIGGER reject_adoption")
                .map_err(|error| error.to_string())
        })
        .unwrap();
    assert_eq!(
        svc.execute_adopt_agent_skill("codex", &new_id, "import_link", None)
            .unwrap(),
        "new-skill"
    );
    let detail = svc.get_skill_detail("new-skill").unwrap();
    assert_eq!(detail.targets[0].install_mode, "link");
    assert_eq!(
        detail.targets[0].actual_mode,
        if cfg!(windows) { "copy" } else { "link" }
    );
    assert_eq!(
        svc.execute_adopt_agent_skill("codex", &conflict_id, "overwrite_center", None)
            .unwrap(),
        "existing"
    );
    assert_eq!(
        fs::read_to_string(existing.join("reference.md")).unwrap(),
        "conflicting version"
    );
    assert!(svc
        .list_unmanaged()
        .unwrap()
        .iter()
        .all(|item| item.id != new_id && item.id != conflict_id));
}

#[test]
fn delete_unmanaged_agent_skill_removes_local_copy_without_importing_center() {
    let (_home, svc, _lock) = fresh_service("delete-unmanaged-agent");
    let rogue = write_skill(
        &svc.home.join(".workbuddy/skills"),
        "rogue",
        "rogue-skill",
        Some("v1"),
    );
    svc.refresh().unwrap();
    let unmanaged = svc
        .list_unmanaged()
        .unwrap()
        .into_iter()
        .find(|u| {
            u.agent_id.as_deref() == Some("workbuddy") && u.path == rogue.display().to_string()
        })
        .expect("workbuddy unmanaged skill found");

    svc.delete_unmanaged_agent_skill("workbuddy", &unmanaged.id)
        .unwrap();

    assert!(!rogue.exists());
    assert!(svc.get_skill_detail("rogue-skill").is_err());
    assert!(svc
        .list_unmanaged()
        .unwrap()
        .iter()
        .all(|u| u.id != unmanaged.id));
}

#[test]
#[cfg(windows)]
fn windows_skill_paths_remove_agent_directory_link_and_preserve_source() {
    let (_home, svc, _lock) = fresh_service("windows-remove-skill-link");
    let source = write_skill(&svc.home.join("shared"), "review", "review", Some("keep"));
    let agent_root = svc.home.join(".claude").join("skills");
    fs::create_dir_all(&agent_root).unwrap();
    let link = agent_root.join("review");
    std::os::windows::fs::symlink_dir(&source, &link).unwrap();
    svc.refresh().unwrap();
    let unmanaged = svc
        .list_unmanaged()
        .unwrap()
        .into_iter()
        .find(|item| {
            item.agent_id.as_deref() == Some("claude-code") && Path::new(&item.path) == link
        })
        .expect("Claude Code directory link in the skill list");

    svc.delete_unmanaged_agent_skill("claude-code", &unmanaged.id)
        .unwrap();

    assert_eq!(
        fs::symlink_metadata(&link).unwrap_err().kind(),
        std::io::ErrorKind::NotFound
    );
    assert_eq!(
        fs::read_to_string(source.join("reference.md")).unwrap(),
        "keep"
    );
    assert!(svc
        .list_unmanaged()
        .unwrap()
        .iter()
        .all(|item| item.id != unmanaged.id));
}

#[test]
fn delete_unmanaged_agent_skill_does_not_rewrite_recovery_snapshot() {
    let (_home, svc, _lock) = fresh_service("delete-unmanaged-keeps-snapshot");
    let rogue = write_skill(
        &svc.home.join(".workbuddy/skills"),
        "rogue",
        "rogue-skill",
        Some("v1"),
    );
    svc.refresh().unwrap();
    let unmanaged = svc
        .list_unmanaged()
        .unwrap()
        .into_iter()
        .find(|item| item.path == rogue.display().to_string())
        .unwrap();
    let snapshot_path = PathBuf::from(crate::skills::v2::snapshot::export_to_file(&svc).unwrap());
    let before = fs::metadata(&snapshot_path).unwrap().modified().unwrap();
    std::thread::sleep(Duration::from_millis(20));

    svc.delete_unmanaged_agent_skill("workbuddy", &unmanaged.id)
        .unwrap();

    let after = fs::metadata(&snapshot_path).unwrap().modified().unwrap();
    assert_eq!(after, before);
}

#[test]
fn delete_skill_target_distributions_with_no_success_does_not_rewrite_snapshot() {
    let (_home, svc, _lock) = fresh_service("delete-target-zero-keeps-snapshot");
    let snapshot_path = PathBuf::from(crate::skills::v2::snapshot::export_to_file(&svc).unwrap());
    let before = fs::metadata(&snapshot_path).unwrap().modified().unwrap();
    std::thread::sleep(Duration::from_millis(20));

    let result = svc
        .delete_skill_target_distributions(vec!["missing-target".to_string()])
        .unwrap();

    assert_eq!(result.deleted, 0);
    assert_eq!(result.failures.len(), 1);
    let after = fs::metadata(&snapshot_path).unwrap().modified().unwrap();
    assert_eq!(after, before);
}

#[test]
fn delete_unmanaged_agents_skill_removes_shared_copy() {
    let (_home, svc, _lock) = fresh_service("delete-unmanaged-shared-agent");
    let shared = write_skill(
        &svc.home.join(".agents/skills"),
        "shared",
        "shared-skill",
        Some("v1"),
    );
    svc.refresh().unwrap();
    let unmanaged = svc
        .list_unmanaged()
        .unwrap()
        .into_iter()
        .find(|u| u.agent_id.as_deref() == Some("agents") && u.path == shared.display().to_string())
        .expect("shared unmanaged skill found");

    svc.delete_unmanaged_agent_skill("agents", &unmanaged.id)
        .unwrap();

    assert!(!shared.exists());
    assert!(svc
        .list_unmanaged()
        .unwrap()
        .iter()
        .all(|u| u.id != unmanaged.id));
}

#[test]
#[cfg(unix)]
fn delete_unmanaged_agents_skill_unlinks_leaf_without_deleting_resolved_target() {
    let (_home, svc, _lock) = fresh_service("delete-unmanaged-shared-link");
    let external = write_skill(
        &svc.home.join("external-skills"),
        "shared-link-target",
        "shared-link-target",
        Some("external"),
    );
    let shared_root = svc.home.join(".agents/skills");
    fs::create_dir_all(&shared_root).unwrap();
    let shared_link = shared_root.join("shared-link");
    std::os::unix::fs::symlink(&external, &shared_link).unwrap();
    svc.refresh().unwrap();
    let unmanaged = svc
        .list_unmanaged()
        .unwrap()
        .into_iter()
        .find(|item| {
            item.agent_id.as_deref() == Some("agents")
                && item.path == shared_link.display().to_string()
        })
        .expect("shared unmanaged link found");

    svc.delete_unmanaged_agent_skill("agents", &unmanaged.id)
        .unwrap();

    assert!(!shared_link.exists());
    assert!(!shared_link.is_symlink());
    assert!(fsutil::is_skill_dir(&external));
    assert!(svc
        .list_unmanaged()
        .unwrap()
        .iter()
        .all(|item| item.id != unmanaged.id));
}

#[test]
fn delete_unmanaged_agents_skill_rejects_shared_root_and_outside_paths() {
    let (_home, svc, _lock) = fresh_service("delete-unmanaged-shared-boundary");
    let shared_root = svc.home.join(".agents/skills");
    let shared = write_skill(&shared_root, "shared", "shared-skill", Some("v1"));
    let outside = write_skill(
        &svc.home.join("Documents"),
        "outside",
        "outside-skill",
        Some("v1"),
    );
    fs::create_dir_all(shared_root.join("nested")).unwrap();
    let traversal = shared_root
        .join("nested")
        .join("..")
        .join("..")
        .join("..")
        .join("Documents")
        .join("outside");
    svc.refresh().unwrap();
    let unmanaged = svc
        .list_unmanaged()
        .unwrap()
        .into_iter()
        .find(|u| u.agent_id.as_deref() == Some("agents") && u.path == shared.display().to_string())
        .expect("shared unmanaged skill found");

    for unsafe_path in [&shared_root, &outside, &traversal] {
        svc.db()
            .with_conn(|connection| {
                connection
                    .execute(
                        "UPDATE unmanaged_items SET path = ?1 WHERE id = ?2",
                        params![unsafe_path.display().to_string(), unmanaged.id],
                    )
                    .map_err(|error| error.to_string())
            })
            .unwrap();

        let error = svc
            .delete_unmanaged_agent_skill("agents", &unmanaged.id)
            .unwrap_err();

        assert!(error.contains("outside 'agents' skill roots"));
        assert!(unsafe_path.exists());
    }
}

#[test]
fn delete_unmanaged_agent_skill_rejects_wrong_agent() {
    let (_home, svc, _lock) = fresh_service("delete-unmanaged-wrong-agent");
    let rogue = write_skill(
        &svc.home.join(".claude/skills"),
        "rogue",
        "rogue-skill",
        Some("v1"),
    );
    svc.refresh().unwrap();
    let unmanaged = svc
        .list_unmanaged()
        .unwrap()
        .into_iter()
        .find(|u| {
            u.agent_id.as_deref() == Some("claude-code") && u.path == rogue.display().to_string()
        })
        .expect("claude unmanaged skill found");

    let err = svc
        .delete_unmanaged_agent_skill("workbuddy", &unmanaged.id)
        .unwrap_err();

    assert!(err.contains("does not belong to agent"));
    assert!(rogue.exists());
}

#[test]
fn delete_unmanaged_agent_skills_removes_multiple_local_copies() {
    let (_home, svc, _lock) = fresh_service("delete-unmanaged-agent-batch");
    let first = write_skill(
        &svc.home.join(".workbuddy/skills"),
        "rogue-first",
        "rogue-first",
        Some("v1"),
    );
    let second = write_skill(
        &svc.home.join(".workbuddy/skills"),
        "rogue-second",
        "rogue-second",
        Some("v1"),
    );
    svc.refresh().unwrap();
    let unmanaged_ids = svc
        .list_unmanaged()
        .unwrap()
        .into_iter()
        .filter(|item| {
            item.agent_id.as_deref() == Some("workbuddy")
                && (item.path == first.display().to_string()
                    || item.path == second.display().to_string())
        })
        .map(|item| item.id)
        .collect::<Vec<_>>();

    let result = svc
        .delete_unmanaged_agent_skills("workbuddy", unmanaged_ids)
        .unwrap();

    assert_eq!(result.deleted, 2);
    assert!(result.failures.is_empty());
    assert!(!first.exists());
    assert!(!second.exists());
}

#[test]
fn delete_unmanaged_agents_skills_partial_failure_preserves_failed_inventory() {
    let (_home, svc, _lock) = fresh_service("delete-unmanaged-shared-partial");
    let shared_root = svc.home.join(".agents/skills");
    let removable = write_skill(
        &shared_root,
        "shared-removable",
        "shared-removable",
        Some("v1"),
    );
    let rejected = write_skill(
        &shared_root,
        "shared-rejected",
        "shared-rejected",
        Some("v1"),
    );
    let outside = write_skill(
        &svc.home.join("Documents"),
        "outside-preserved",
        "outside-preserved",
        Some("v1"),
    );
    svc.refresh().unwrap();
    let inventory = svc.list_unmanaged().unwrap();
    let removable_id = inventory
        .iter()
        .find(|item| item.path == removable.display().to_string())
        .map(|item| item.id.clone())
        .expect("removable shared skill found");
    let rejected_id = inventory
        .iter()
        .find(|item| item.path == rejected.display().to_string())
        .map(|item| item.id.clone())
        .expect("rejected shared skill found");
    svc.db()
        .with_conn(|connection| {
            connection
                .execute(
                    "UPDATE unmanaged_items SET path = ?1 WHERE id = ?2",
                    params![outside.display().to_string(), rejected_id],
                )
                .map_err(|error| error.to_string())
        })
        .unwrap();

    let result = svc
        .delete_unmanaged_agent_skills("agents", vec![removable_id.clone(), rejected_id.clone()])
        .unwrap();

    assert_eq!(result.deleted, 1);
    assert_eq!(result.failures.len(), 1);
    assert_eq!(result.failures[0].unmanaged_id, rejected_id);
    assert!(!removable.exists());
    assert!(outside.exists());
    let remaining = svc.list_unmanaged().unwrap();
    assert!(remaining.iter().all(|item| item.id != removable_id));
    assert!(remaining.iter().any(|item| {
        item.id == result.failures[0].unmanaged_id && item.path == outside.display().to_string()
    }));
}

#[test]
fn adopt_shared_agents_skill_copies_to_center_and_removes_source() {
    let (_home, svc, _lock) = fresh_service("adopt-shared-cleanup");
    let shared = write_skill(
        &svc.home.join(".agents/skills"),
        "shared-alpha",
        "shared-alpha",
        Some("v1"),
    );
    svc.refresh().unwrap();
    let unmanaged = svc
        .list_unmanaged()
        .unwrap()
        .into_iter()
        .find(|u| u.path == shared.display().to_string())
        .expect("shared unmanaged skill found");

    let preview = svc
        .preview_adopt_agent_skill("agents", &unmanaged.id)
        .unwrap();
    assert!(preview.options.iter().any(|o| o.value == "import_cleanup"));

    let adopted = svc
        .execute_adopt_agent_skill("agents", &unmanaged.id, "import_cleanup", None)
        .unwrap();

    assert_eq!(adopted, "shared-alpha");
    assert!(!shared.exists());
    let center_skill = fsutil::default_center_path().join("shared-alpha");
    assert!(center_skill.is_dir());
    assert!(fs::read_to_string(center_skill.join("SKILL.md"))
        .unwrap()
        .contains("# shared-alpha"));
    let detail = svc.get_skill_detail("shared-alpha").unwrap();
    assert!(detail.targets.is_empty());
    assert!(svc
        .list_unmanaged()
        .unwrap()
        .iter()
        .all(|u| u.id != unmanaged.id));
}

#[test]
fn adopt_shared_agents_rejects_stale_quick_cleanup_after_source_changes() {
    let (_home, svc, _lock) = fresh_service("adopt-shared-stale-quick-cleanup");
    let shared = write_skill(
        &svc.home.join(".agents/skills"),
        "shared-stale",
        "shared-stale",
        Some("original"),
    );
    svc.execute_add_center_skill(
        AddCenterSkillInput {
            source_path: shared.display().to_string(),
            source_type: "local_folder".to_string(),
            source_uri: None,
            imported_from_agent: None,
            imported_from_path: None,
            multi: None,
            import_mode: None,
        },
        vec![],
    )
    .unwrap();
    svc.scan_one_agent_into_db("agents").unwrap();
    let unmanaged = svc
        .list_unmanaged()
        .unwrap()
        .into_iter()
        .find(|item| item.path == shared.display().to_string())
        .expect("shared unmanaged skill found");
    let old_preview = svc
        .preview_adopt_agent_skill("agents", &unmanaged.id)
        .unwrap();
    assert!(old_preview.can_quick_adopt);
    assert!(old_preview
        .options
        .iter()
        .any(|option| option.value == "import_cleanup"));

    let center_reference = svc.center_path().unwrap().join("shared-stale/reference.md");
    fs::write(&center_reference, "center changed without rescan").unwrap();
    let center_changed_preview = svc
        .preview_adopt_agent_skill("agents", &unmanaged.id)
        .unwrap();
    assert!(!center_changed_preview.can_quick_adopt);
    assert!(!center_changed_preview
        .options
        .iter()
        .any(|option| option.value == "import_cleanup"));
    let center_changed_error = svc
        .execute_adopt_agent_skill("agents", &unmanaged.id, "import_cleanup", None)
        .unwrap_err();
    assert!(center_changed_error.contains("not allowed"));
    assert!(shared.is_dir(), "a concurrent center edit preserves source");
    fs::write(&center_reference, "original").unwrap();
    assert!(
        svc.preview_adopt_agent_skill("agents", &unmanaged.id)
            .unwrap()
            .can_quick_adopt
    );

    fs::write(shared.join("reference.md"), "changed after preview").unwrap();
    let error = svc
        .execute_adopt_agent_skill("agents", &unmanaged.id, "import_cleanup", None)
        .unwrap_err();

    assert!(error.contains("not allowed"));
    assert_eq!(
        fs::read_to_string(shared.join("reference.md")).unwrap(),
        "changed after preview"
    );
    assert_eq!(
        fs::read_to_string(svc.center_path().unwrap().join("shared-stale/reference.md")).unwrap(),
        "original"
    );
    assert_ne!(fsutil::hash_dir(&shared), old_preview.hash);
}

#[test]
#[cfg(unix)]
fn adopt_shared_agents_rejects_symlinked_shared_root_that_aliases_center() {
    let (_home, svc, _lock) = fresh_service("adopt-shared-root-alias");
    let source = write_skill(
        &svc.home.join("sources"),
        "root-alias",
        "root-alias",
        Some("center"),
    );
    svc.execute_add_center_skill(
        AddCenterSkillInput {
            source_path: source.display().to_string(),
            source_type: "local_folder".to_string(),
            source_uri: None,
            imported_from_agent: None,
            imported_from_path: None,
            multi: None,
            import_mode: None,
        },
        vec![],
    )
    .unwrap();
    let center = svc.center_path().unwrap();
    let center_skill = center.join("root-alias");
    let shared_parent = svc.home.join(".agents");
    fs::create_dir_all(&shared_parent).unwrap();
    let shared_root = shared_parent.join("skills");
    std::os::unix::fs::symlink(&center, &shared_root).unwrap();
    svc.scan_one_agent_into_db("agents").unwrap();
    let shared_path = shared_root.join("root-alias");
    let unmanaged = svc
        .list_unmanaged()
        .unwrap()
        .into_iter()
        .find(|item| item.path == shared_path.display().to_string())
        .expect("center alias is detected as unmanaged shared inventory");

    let preview_error = svc
        .preview_adopt_agent_skill("agents", &unmanaged.id)
        .unwrap_err();
    assert!(preview_error.contains("outside 'agents' owned skill roots"));
    let execute_error = svc
        .execute_adopt_agent_skill("agents", &unmanaged.id, "import_cleanup", None)
        .unwrap_err();
    assert!(execute_error.contains("outside 'agents' owned skill roots"));
    assert!(shared_root.is_symlink());
    assert!(center_skill.is_dir());
    assert_eq!(
        fs::read_to_string(center_skill.join("reference.md")).unwrap(),
        "center"
    );
}

#[test]
#[cfg(unix)]
fn adopt_shared_agents_rejects_symlinked_agents_parent() {
    let (_home, svc, _lock) = fresh_service("adopt-shared-parent-link");
    let external_agents = svc.home.join("external-agents");
    let shared = write_skill(
        &external_agents.join("skills"),
        "parent-link",
        "parent-link",
        Some("external"),
    );
    std::os::unix::fs::symlink(&external_agents, svc.home.join(".agents")).unwrap();
    svc.scan_one_agent_into_db("agents").unwrap();
    let unmanaged = svc
        .list_unmanaged()
        .unwrap()
        .into_iter()
        .find(|item| {
            item.path
                == svc
                    .home
                    .join(".agents/skills/parent-link")
                    .display()
                    .to_string()
        })
        .expect("shared inventory through parent link is detected");

    let preview_error = svc
        .preview_adopt_agent_skill("agents", &unmanaged.id)
        .unwrap_err();
    assert!(preview_error.contains("outside 'agents' owned skill roots"));
    let execute_error = svc
        .execute_adopt_agent_skill("agents", &unmanaged.id, "import_cleanup", None)
        .unwrap_err();
    assert!(execute_error.contains("outside 'agents' owned skill roots"));
    assert!(shared.is_dir());
    assert!(!svc.center_path().unwrap().join("parent-link").exists());
}

#[test]
#[cfg(unix)]
fn adopt_shared_agents_unlinks_leaf_alias_to_existing_center_directory() {
    let (_home, svc, _lock) = fresh_service("adopt-shared-leaf-center-alias");
    let source = write_skill(
        &svc.home.join("sources"),
        "leaf-center-alias",
        "leaf-center-alias",
        Some("center"),
    );
    svc.execute_add_center_skill(
        AddCenterSkillInput {
            source_path: source.display().to_string(),
            source_type: "local_folder".to_string(),
            source_uri: None,
            imported_from_agent: None,
            imported_from_path: None,
            multi: None,
            import_mode: None,
        },
        vec![],
    )
    .unwrap();
    let center_skill = svc.center_path().unwrap().join("leaf-center-alias");
    assert!(center_skill.is_dir());
    assert!(!center_skill.is_symlink());
    let shared_root = svc.home.join(".agents/skills");
    fs::create_dir_all(&shared_root).unwrap();
    let shared_link = shared_root.join("leaf-center-alias");
    std::os::unix::fs::symlink(&center_skill, &shared_link).unwrap();
    svc.scan_one_agent_into_db("agents").unwrap();
    let unmanaged = svc
        .list_unmanaged()
        .unwrap()
        .into_iter()
        .find(|item| item.path == shared_link.display().to_string())
        .expect("leaf alias is detected as shared unmanaged inventory");

    svc.execute_adopt_agent_skill("agents", &unmanaged.id, "import_cleanup", None)
        .unwrap();

    assert!(!shared_link.exists());
    assert!(!shared_link.is_symlink());
    assert!(center_skill.is_dir());
    assert!(!center_skill.is_symlink());
    assert_eq!(
        fs::read_to_string(center_skill.join("reference.md")).unwrap(),
        "center"
    );
}

#[test]
#[cfg(unix)]
fn adopt_shared_agents_detaches_center_link_before_removing_source() {
    let (_home, svc, _lock) = fresh_service("adopt-shared-center-link");
    let shared = write_skill(
        &svc.home.join(".agents/skills"),
        "linked-center-source-folder",
        "linked-center",
        Some("shared"),
    );
    svc.execute_add_center_skill(
        AddCenterSkillInput {
            source_path: shared.display().to_string(),
            source_type: "local_folder".to_string(),
            source_uri: None,
            imported_from_agent: None,
            imported_from_path: None,
            multi: None,
            import_mode: Some("link".to_string()),
        },
        vec![],
    )
    .unwrap();
    let center_skill = svc.center_path().unwrap().join("linked-center");
    assert!(center_skill.is_symlink());
    svc.scan_one_agent_into_db("agents").unwrap();
    let unmanaged = svc
        .list_unmanaged()
        .unwrap()
        .into_iter()
        .find(|item| item.path == shared.display().to_string())
        .expect("linked center source is projected as shared unmanaged");
    let preview = svc
        .preview_adopt_agent_skill("agents", &unmanaged.id)
        .unwrap();
    assert!(preview.can_quick_adopt);
    assert!(preview
        .options
        .iter()
        .any(|option| option.value == "import_cleanup"));
    let rename_error = svc
        .execute_adopt_agent_skill(
            "agents",
            &unmanaged.id,
            "rename",
            Some("renamed-linked-center".to_string()),
        )
        .unwrap_err();
    assert!(rename_error.contains("not allowed"));
    assert!(shared.is_dir());
    assert!(center_skill.is_symlink());

    svc.execute_adopt_agent_skill("agents", &unmanaged.id, "import_cleanup", None)
        .unwrap();

    assert!(!shared.exists());
    assert!(!center_skill.is_symlink());
    assert!(center_skill.is_dir());
    assert_eq!(
        fs::read_to_string(center_skill.join("reference.md")).unwrap(),
        "shared"
    );
    let detail = svc.get_skill_detail("linked-center").unwrap();
    assert!(detail.targets.is_empty());
    let source = svc
        .db()
        .with_conn(|connection| {
            connection
                .query_row(
                    "SELECT source_type, imported_from_agent
                     FROM skill_sources WHERE skill_id = 'linked-center'",
                    [],
                    |row| Ok((row.get::<_, String>(0)?, row.get::<_, Option<String>>(1)?)),
                )
                .map_err(|error| error.to_string())
        })
        .unwrap();
    assert_eq!(source.0, "agent_import");
    assert_eq!(source.1.as_deref(), Some("agents"));
}

#[test]
#[cfg(unix)]
fn adopt_shared_agents_refuses_to_detach_a_skill_with_symlinked_skill_md() {
    let (_home, svc, _lock) = fresh_service("adopt-shared-symlinked-skill-md");
    let shared = svc.home.join(".agents/skills/symlinked-skill-md");
    fs::create_dir_all(&shared).unwrap();
    let external_skill_md = svc.home.join("external-skill.md");
    fs::write(
        &external_skill_md,
        "---\nname: symlinked-skill-md\ndescription: linked manifest\n---\n# linked\n",
    )
    .unwrap();
    std::os::unix::fs::symlink(&external_skill_md, shared.join("SKILL.md")).unwrap();
    fs::write(shared.join("reference.md"), "shared").unwrap();
    svc.execute_add_center_skill(
        AddCenterSkillInput {
            source_path: shared.display().to_string(),
            source_type: "local_folder".to_string(),
            source_uri: None,
            imported_from_agent: None,
            imported_from_path: None,
            multi: None,
            import_mode: Some("link".to_string()),
        },
        vec![],
    )
    .unwrap();
    let center_skill = svc.center_path().unwrap().join("symlinked-skill-md");
    assert!(center_skill.is_symlink());
    svc.scan_one_agent_into_db("agents").unwrap();
    let unmanaged = svc
        .list_unmanaged()
        .unwrap()
        .into_iter()
        .find(|item| item.path == shared.display().to_string())
        .expect("shared skill with linked manifest is detected");

    let error = svc
        .execute_adopt_agent_skill("agents", &unmanaged.id, "import_cleanup", None)
        .unwrap_err();

    assert!(error.contains("symbolic link"));
    assert!(shared.is_dir());
    assert!(shared.join("SKILL.md").is_symlink());
    assert!(center_skill.is_symlink());
    assert!(fsutil::is_skill_dir(&center_skill));
    assert_eq!(
        fs::read_to_string(center_skill.join("reference.md")).unwrap(),
        "shared"
    );
}

#[test]
#[cfg(unix)]
fn adopt_shared_agents_retry_repairs_metadata_after_detach_transaction_failure() {
    let (_home, svc, _lock) = fresh_service("adopt-shared-detach-retry");
    let shared = write_skill(
        &svc.home.join(".agents/skills"),
        "metadata-source-folder",
        "metadata-retry",
        Some("shared"),
    );
    svc.execute_add_center_skill(
        AddCenterSkillInput {
            source_path: shared.display().to_string(),
            source_type: "local_folder".to_string(),
            source_uri: None,
            imported_from_agent: None,
            imported_from_path: None,
            multi: None,
            import_mode: Some("link".to_string()),
        },
        vec![],
    )
    .unwrap();
    let center_skill = svc.center_path().unwrap().join("metadata-retry");
    svc.scan_one_agent_into_db("agents").unwrap();
    let unmanaged = svc
        .list_unmanaged()
        .unwrap()
        .into_iter()
        .find(|item| item.path == shared.display().to_string())
        .expect("linked shared source found");
    svc.db()
        .with_conn(|connection| {
            connection
                .execute_batch(
                    "CREATE TRIGGER fail_shared_metadata
                     BEFORE UPDATE ON skills
                     WHEN OLD.id = 'metadata-retry'
                     BEGIN
                       SELECT RAISE(FAIL, 'injected metadata failure');
                     END;",
                )
                .map_err(|error| error.to_string())
        })
        .unwrap();

    let first_error = svc
        .execute_adopt_agent_skill("agents", &unmanaged.id, "import_cleanup", None)
        .unwrap_err();
    assert!(first_error.contains("injected metadata failure"));
    assert!(shared.is_dir());
    assert!(center_skill.is_dir());
    assert!(!center_skill.is_symlink());
    let source_type = svc
        .db()
        .with_conn(|connection| {
            connection
                .query_row(
                    "SELECT source_type FROM skill_sources WHERE skill_id = 'metadata-retry'",
                    [],
                    |row| row.get::<_, String>(0),
                )
                .map_err(|error| error.to_string())
        })
        .unwrap();
    assert_eq!(source_type, "local_folder");
    svc.db()
        .with_conn(|connection| {
            connection
                .execute_batch("DROP TRIGGER fail_shared_metadata;")
                .map_err(|error| error.to_string())
        })
        .unwrap();

    svc.execute_adopt_agent_skill("agents", &unmanaged.id, "import_cleanup", None)
        .unwrap();

    assert!(!shared.exists());
    assert!(center_skill.is_dir());
    assert!(!center_skill.is_symlink());
    let detail = svc.get_skill_detail("metadata-retry").unwrap();
    assert!(detail.targets.is_empty());
    let source = svc
        .db()
        .with_conn(|connection| {
            connection
                .query_row(
                    "SELECT source_type, imported_from_agent
                     FROM skill_sources WHERE skill_id = 'metadata-retry'",
                    [],
                    |row| Ok((row.get::<_, String>(0)?, row.get::<_, Option<String>>(1)?)),
                )
                .map_err(|error| error.to_string())
        })
        .unwrap();
    assert_eq!(source.0, "agent_import");
    assert_eq!(source.1.as_deref(), Some("agents"));
}

#[test]
#[cfg(unix)]
fn adopt_shared_agents_rename_collision_does_not_detach_existing_center_link() {
    let (_home, svc, _lock) = fresh_service("adopt-shared-rename-alias");
    let original = write_skill(
        &svc.home.join("sources"),
        "rename-alias",
        "rename-alias",
        Some("center"),
    );
    svc.execute_add_center_skill(
        AddCenterSkillInput {
            source_path: original.display().to_string(),
            source_type: "local_folder".to_string(),
            source_uri: None,
            imported_from_agent: None,
            imported_from_path: None,
            multi: None,
            import_mode: None,
        },
        vec![],
    )
    .unwrap();
    let shared = write_skill(
        &svc.home.join(".agents/skills"),
        "rename-alias",
        "rename-alias",
        Some("shared"),
    );
    svc.execute_add_center_skill(
        AddCenterSkillInput {
            source_path: shared.display().to_string(),
            source_type: "local_folder".to_string(),
            source_uri: None,
            imported_from_agent: None,
            imported_from_path: None,
            multi: None,
            import_mode: Some("link".to_string()),
        },
        vec![AddCenterSkillDecision {
            skill_id: "rename-alias".to_string(),
            proposed_skill_id: Some("rename-alias-destination".to_string()),
            resolution: "create".to_string(),
        }],
    )
    .unwrap();
    let destination = svc.center_path().unwrap().join("rename-alias-destination");
    assert!(destination.is_symlink());
    svc.scan_one_agent_into_db("agents").unwrap();
    let unmanaged = svc
        .list_unmanaged()
        .unwrap()
        .into_iter()
        .find(|item| item.path == shared.display().to_string())
        .expect("shared conflict found");
    assert!(
        !svc.preview_adopt_agent_skill("agents", &unmanaged.id)
            .unwrap()
            .can_quick_adopt
    );

    let error = svc
        .execute_adopt_agent_skill(
            "agents",
            &unmanaged.id,
            "rename",
            Some("rename-alias-destination".to_string()),
        )
        .unwrap_err();

    assert!(error.contains("cannot safely reuse center link"));
    assert!(shared.is_dir());
    assert!(destination.is_symlink());
    assert_eq!(
        fs::read_to_string(destination.join("reference.md")).unwrap(),
        "shared"
    );
}

#[test]
fn adopt_shared_agents_conflicts_always_remove_the_shared_source() {
    let (_home, svc, _lock) = fresh_service("adopt-shared-conflicts");
    let source_root = svc.home.join("sources");
    for skill_id in ["shared-center-wins", "shared-overwrite", "shared-rename"] {
        let source = write_skill(&source_root, skill_id, skill_id, Some("center"));
        svc.execute_add_center_skill(
            AddCenterSkillInput {
                source_path: source.display().to_string(),
                source_type: "local_folder".to_string(),
                source_uri: None,
                imported_from_agent: None,
                imported_from_path: None,
                multi: None,
                import_mode: None,
            },
            vec![],
        )
        .unwrap();
    }

    let shared_root = svc.home.join(".agents/skills");
    let center_wins = write_skill(
        &shared_root,
        "shared-center-wins",
        "shared-center-wins",
        Some("shared"),
    );
    let overwrite = write_skill(
        &shared_root,
        "shared-overwrite",
        "shared-overwrite",
        Some("shared"),
    );
    let rename = write_skill(
        &shared_root,
        "shared-rename",
        "shared-rename",
        Some("shared"),
    );
    svc.scan_one_agent_into_db("agents").unwrap();

    for (path, option, renamed_id) in [
        (&center_wins, "center_over_agent", None),
        (&overwrite, "overwrite_center", None),
        (&rename, "rename", Some("shared-renamed")),
    ] {
        let unmanaged = svc
            .list_unmanaged()
            .unwrap()
            .into_iter()
            .find(|item| item.path == path.display().to_string())
            .expect("shared conflict remains available until adopted");
        let preview = svc
            .preview_adopt_agent_skill("agents", &unmanaged.id)
            .unwrap();
        assert!(!preview.can_quick_adopt);
        let selected = preview
            .options
            .iter()
            .find(|candidate| candidate.value == option)
            .expect("shared conflict option");
        assert!(selected.label.contains("remove the shared .agents copy"));

        svc.execute_adopt_agent_skill(
            "agents",
            &unmanaged.id,
            option,
            renamed_id.map(str::to_string),
        )
        .unwrap();

        assert!(
            !path.exists() && !path.is_symlink(),
            "{option} must remove the shared source"
        );
    }

    let center = svc.center_path().unwrap();
    assert_eq!(
        fs::read_to_string(center.join("shared-center-wins/reference.md")).unwrap(),
        "center"
    );
    assert_eq!(
        fs::read_to_string(center.join("shared-overwrite/reference.md")).unwrap(),
        "shared"
    );
    assert_eq!(
        fs::read_to_string(center.join("shared-rename/reference.md")).unwrap(),
        "center"
    );
    assert_eq!(
        fs::read_to_string(center.join("shared-renamed/reference.md")).unwrap(),
        "shared"
    );
    for skill_id in ["shared-center-wins", "shared-overwrite", "shared-renamed"] {
        assert!(
            svc.get_skill_detail(skill_id).unwrap().targets.is_empty(),
            "{skill_id} must not create a managed shared target"
        );
    }
    let detail = svc.get_agent_detail("codex").unwrap();
    assert!(detail.inherited_managed_skills.is_empty());
    assert!(detail.inherited_unmanaged_skills.is_empty());
}

#[test]
fn adopt_shared_agents_skill_rejects_wrong_owner_and_item_type() {
    let (_home, svc, _lock) = fresh_service("adopt-shared-validation");
    let shared = write_skill(
        &svc.home.join(".agents/skills"),
        "shared-validation",
        "shared-validation",
        Some("v1"),
    );
    svc.scan_one_agent_into_db("agents").unwrap();
    let unmanaged = svc
        .list_unmanaged()
        .unwrap()
        .into_iter()
        .find(|item| item.path == shared.display().to_string())
        .expect("shared unmanaged skill found");

    let preview_error = svc
        .preview_adopt_agent_skill("codex", &unmanaged.id)
        .unwrap_err();
    assert!(preview_error.contains("does not belong to agent"));
    let execute_error = svc
        .execute_adopt_agent_skill("codex", &unmanaged.id, "import_cleanup", None)
        .unwrap_err();
    assert!(execute_error.contains("does not belong to agent"));
    assert!(shared.is_dir());
    assert!(!svc
        .center_path()
        .unwrap()
        .join("shared-validation")
        .exists());

    svc.db()
        .with_conn(|connection| {
            connection
                .execute(
                    "UPDATE unmanaged_items SET item_type = 'plugin' WHERE id = ?1",
                    params![unmanaged.id],
                )
                .map_err(|error| error.to_string())
        })
        .unwrap();

    let preview_error = svc
        .preview_adopt_agent_skill("agents", &unmanaged.id)
        .unwrap_err();
    assert!(preview_error.contains("Only unmanaged skills"));
    let execute_error = svc
        .execute_adopt_agent_skill("agents", &unmanaged.id, "import_cleanup", None)
        .unwrap_err();
    assert!(execute_error.contains("Only unmanaged skills"));
    assert!(shared.is_dir());
    assert!(!svc
        .center_path()
        .unwrap()
        .join("shared-validation")
        .exists());
}

#[test]
fn adopt_shared_agents_skill_rejects_root_and_traversal_paths_without_copying_or_deleting() {
    let (_home, svc, _lock) = fresh_service("adopt-shared-path-validation");
    let shared_root = svc.home.join(".agents/skills");
    let shared = write_skill(
        &shared_root,
        "shared-path-validation",
        "shared-path-validation",
        Some("v1"),
    );
    let traversal_parent = shared_root.join("wrapper");
    fs::create_dir_all(&traversal_parent).unwrap();
    let outside = write_skill(
        &svc.home.join("Documents"),
        "outside-shared",
        "outside-shared",
        Some("outside"),
    );
    svc.scan_one_agent_into_db("agents").unwrap();
    let unmanaged = svc
        .list_unmanaged()
        .unwrap()
        .into_iter()
        .find(|item| item.path == shared.display().to_string())
        .expect("shared unmanaged skill found");
    let traversal = traversal_parent.join("../../../Documents/outside-shared");

    for unsafe_path in [&shared_root, &traversal] {
        svc.db()
            .with_conn(|connection| {
                connection
                    .execute(
                        "UPDATE unmanaged_items SET path = ?1 WHERE id = ?2",
                        params![unsafe_path.display().to_string(), unmanaged.id],
                    )
                    .map_err(|error| error.to_string())
            })
            .unwrap();

        let preview_error = svc
            .preview_adopt_agent_skill("agents", &unmanaged.id)
            .unwrap_err();
        assert!(preview_error.contains("outside 'agents' owned skill roots"));
        let execute_error = svc
            .execute_adopt_agent_skill("agents", &unmanaged.id, "import_cleanup", None)
            .unwrap_err();
        assert!(execute_error.contains("outside 'agents' owned skill roots"));
        assert!(shared_root.is_dir());
        assert!(outside.is_dir());
        assert!(!svc
            .center_path()
            .unwrap()
            .join("shared-path-validation")
            .exists());
    }
}

#[test]
#[cfg(unix)]
fn adopt_shared_agents_symlink_removes_only_the_link() {
    let (_home, svc, _lock) = fresh_service("adopt-shared-symlink");
    let source = write_skill(
        &svc.home.join("external"),
        "shared-symlink",
        "shared-symlink",
        Some("v1"),
    );
    let shared_root = svc.home.join(".agents/skills");
    fs::create_dir_all(&shared_root).unwrap();
    let shared_link = shared_root.join("shared-symlink");
    std::os::unix::fs::symlink(&source, &shared_link).unwrap();
    svc.scan_one_agent_into_db("agents").unwrap();
    let unmanaged = svc
        .list_unmanaged()
        .unwrap()
        .into_iter()
        .find(|item| item.path == shared_link.display().to_string())
        .expect("shared symlink unmanaged skill found");

    let adopted = svc
        .execute_adopt_agent_skill("agents", &unmanaged.id, "import_cleanup", None)
        .unwrap();

    assert_eq!(adopted, "shared-symlink");
    assert!(!shared_link.exists());
    assert!(!shared_link.is_symlink());
    assert!(source.is_dir(), "the symlink target must be preserved");
    assert!(svc
        .center_path()
        .unwrap()
        .join("shared-symlink/SKILL.md")
        .is_file());
}

#[test]
fn batch_adopt_shared_agents_skills_preserves_per_item_results() {
    let (_home, svc, _lock) = fresh_service("adopt-shared-batch");
    let shared_root = svc.home.join(".agents/skills");
    let alpha = write_skill(&shared_root, "alpha", "alpha", Some("v1"));
    let beta = write_skill(&shared_root, "beta", "beta", Some("v1"));
    let gamma = write_skill(&shared_root, "gamma", "gamma", Some("v1"));
    svc.refresh().unwrap();
    let unmanaged = svc.list_unmanaged().unwrap();
    let unmanaged_id = |path: &Path| {
        unmanaged
            .iter()
            .find(|item| item.path == path.display().to_string())
            .map(|item| item.id.clone())
            .unwrap()
    };
    let alpha_id = unmanaged_id(&alpha);
    let beta_id = unmanaged_id(&beta);
    let gamma_id = unmanaged_id(&gamma);

    let result = svc
        .execute_adopt_agent_skills(vec![
            AdoptBatchItem {
                agent_id: "agents".to_string(),
                unmanaged_id: alpha_id.clone(),
                option: "import_cleanup".to_string(),
                renamed_id: None,
            },
            AdoptBatchItem {
                agent_id: "agents".to_string(),
                unmanaged_id: beta_id.clone(),
                option: "import_keep".to_string(),
                renamed_id: None,
            },
            AdoptBatchItem {
                agent_id: "agents".to_string(),
                unmanaged_id: gamma_id.clone(),
                option: "import_cleanup".to_string(),
                renamed_id: None,
            },
        ])
        .unwrap();

    assert_eq!(result.items.len(), 3);
    assert_eq!(result.finalization_error, None);
    assert_eq!(result.items[0].skill_id.as_deref(), Some("alpha"));
    assert!(result.items[0].error.is_none());
    assert!(result.items[1].skill_id.is_none());
    assert!(result.items[1]
        .error
        .as_deref()
        .is_some_and(|error| error.contains("not allowed")));
    assert_eq!(result.items[2].skill_id.as_deref(), Some("gamma"));
    assert!(!alpha.exists());
    assert!(beta.exists());
    assert!(!gamma.exists());
    assert!(svc.center_path().unwrap().join("alpha").is_dir());
    assert!(svc.center_path().unwrap().join("gamma").is_dir());

    let remaining = svc.list_unmanaged().unwrap();
    assert!(remaining.iter().any(|item| item.id == beta_id));
    assert!(remaining.iter().all(|item| item.id != alpha_id));
    assert!(remaining.iter().all(|item| item.id != gamma_id));
}

#[test]
fn diagnosis_recommends_cleaning_managed_shared_agents_skill() {
    let (_home, svc, _lock) = fresh_service("diag-managed-shared");
    let src = write_skill(&svc.home.join("s"), "shared", "shared-skill", Some("v1"));
    svc.execute_add_center_skill(
        AddCenterSkillInput {
            source_path: src.display().to_string(),
            source_type: "local_folder".to_string(),
            source_uri: None,
            imported_from_agent: None,
            imported_from_path: None,
            multi: None,
            import_mode: None,
        },
        vec![],
    )
    .unwrap();

    let shared = svc.home.join(".agents/skills/shared-skill");
    let center = svc.center_path().unwrap().join("shared-skill");
    fsutil::copy_dir_recursive(&center, &shared).unwrap();
    let source_hash = fsutil::hash_dir(&center);
    svc.db()
        .with_conn(|c| {
            c.execute(
                "INSERT INTO skill_targets(id, skill_id, agent_id, target_path, install_mode, actual_mode, source_hash, current_hash, status, created_at, updated_at)
                 VALUES (?1, ?2, 'agents', ?3, 'copy', 'copy', ?4, ?5, 'ok', ?6, ?6)",
                params![
                    "tgt-shared-dup",
                    "shared-skill",
                    shared.display().to_string(),
                    source_hash,
                    fsutil::hash_dir(&shared),
                    "2026-01-01T00:00:00Z",
                ],
            )
            .map_err(|e| e.to_string())
        })
        .unwrap();

    let issues = crate::skills::v2::diagnosis::run(&svc).unwrap();
    let issue = issues
        .iter()
        .find(|issue| issue.issue_type == "agents_managed_duplicate")
        .expect("managed .agents duplicate should be diagnosed");
    assert_eq!(issue.fix_kind, "auto");
    assert_eq!(issue.entity_id.as_deref(), Some("tgt-shared-dup"));

    let edited = shared.join("local-notes.tmp");
    fs::write(&edited, "local notes").unwrap();
    assert!(
        !crate::skills::v2::diagnosis::execute_fix(&svc, &issue.issue_type, "tgt-shared-dup")
            .unwrap()
    );
    assert!(!crate::skills::v2::diagnosis::run(&svc)
        .unwrap()
        .iter()
        .any(|issue| issue.issue_type == "agents_managed_duplicate"));
    assert_eq!(fs::read_to_string(&edited).unwrap(), "local notes");
    assert_eq!(
        svc.get_skill_detail("shared-skill").unwrap().targets.len(),
        1
    );
    fs::remove_file(edited).unwrap();

    let fixed = crate::skills::v2::diagnosis::execute_safe_fixes(&svc).unwrap();
    assert!(fixed >= 1);
    assert!(
        !shared.exists(),
        "safe fix removes the managed shared .agents copy"
    );
    let detail = svc.get_skill_detail("shared-skill").unwrap();
    assert!(detail.targets.is_empty());
    assert!(center.is_dir(), "center library skill is preserved");
}

#[test]
#[cfg(unix)]
fn adopt_conflict_can_use_center_as_source_of_truth() {
    let (_home, svc, _lock) = fresh_service("adopt-center-over-agent");
    let center_src = write_skill(
        &svc.home.join("incoming"),
        "agentbro-pet",
        "AgentBroPet",
        Some("center-version"),
    );
    svc.execute_add_center_skill(
        AddCenterSkillInput {
            source_path: center_src.display().to_string(),
            source_type: "local_folder".to_string(),
            source_uri: Some("file://incoming/agentbro-pet".to_string()),
            imported_from_agent: None,
            imported_from_path: None,
            multi: None,
            import_mode: None,
        },
        vec![],
    )
    .unwrap();

    let agent_skill = write_skill(
        &svc.home.join(".codex/skills"),
        "agentbro-pet",
        "AgentBroPet",
        Some("agent-version"),
    );
    svc.refresh().unwrap();
    let unmanaged = svc
        .list_unmanaged()
        .unwrap()
        .into_iter()
        .find(|u| u.path == agent_skill.display().to_string())
        .expect("conflicting unmanaged skill found");

    let preview = svc
        .preview_adopt_agent_skill("codex", &unmanaged.id)
        .unwrap();
    assert!(preview.center_has_same_id);
    assert!(!preview.can_quick_adopt);
    assert_eq!(preview.options[0].value, "center_over_agent");

    let adopted = svc
        .execute_adopt_agent_skill("codex", &unmanaged.id, "center_over_agent", None)
        .unwrap();
    assert_eq!(adopted, "AgentBroPet");

    let center = svc.center_path().unwrap().join("AgentBroPet");
    assert_eq!(
        fs::read_to_string(center.join("reference.md")).unwrap(),
        "center-version"
    );
    assert!(agent_skill.is_symlink());
    assert_eq!(fs::read_link(&agent_skill).unwrap(), center);

    let detail = svc.get_skill_detail("AgentBroPet").unwrap();
    assert_eq!(detail.targets.len(), 1);
    assert_eq!(detail.targets[0].agent_id, "codex");
    assert_eq!(detail.targets[0].actual_mode, "link");
    assert!(svc
        .list_unmanaged()
        .unwrap()
        .iter()
        .all(|u| u.id != unmanaged.id));
}

#[test]
#[cfg(unix)]
fn one_click_takeover_links_center_skills_and_preserves_other_unmanaged_skills() {
    let (_home, svc, _lock) = fresh_service("one-click-center-takeover");
    for (skill_id, content) in [("same-skill", "shared"), ("conflict-skill", "center")] {
        let source = write_skill(
            &svc.home.join("incoming"),
            skill_id,
            skill_id,
            Some(content),
        );
        svc.execute_add_center_skill(
            AddCenterSkillInput {
                source_path: source.display().to_string(),
                source_type: "local_folder".to_string(),
                source_uri: None,
                imported_from_agent: None,
                imported_from_path: None,
                multi: None,
                import_mode: None,
            },
            vec![],
        )
        .unwrap();
    }

    let agent_root = svc.home.join(".zcode/skills");
    let same = write_skill(&agent_root, "same-skill", "same-skill", Some("shared"));
    let conflict = write_skill(
        &agent_root,
        "conflict-skill",
        "conflict-skill",
        Some("agent"),
    );
    let local_only = write_skill(&agent_root, "local-only", "local-only", Some("agent-only"));
    svc.refresh().unwrap();

    let unmanaged = svc.list_unmanaged().unwrap();
    let id_for = |skill_id: &str| {
        unmanaged
            .iter()
            .find(|item| item.inferred_skill_id.as_deref() == Some(skill_id))
            .map(|item| item.id.clone())
            .unwrap()
    };
    let same_id = id_for("same-skill");
    let conflict_id = id_for("conflict-skill");
    let local_only_id = id_for("local-only");

    let wrong_agent = svc
        .takeover_center_agent_skills("codex", vec![same_id.clone()])
        .unwrap();
    assert!(wrong_agent.items[0].skill_id.is_none());
    assert!(wrong_agent.items[0]
        .error
        .as_deref()
        .is_some_and(|error| error.contains("does not belong to agent")));
    assert!(same.is_dir());
    assert!(!same.is_symlink());

    let result = svc
        .takeover_center_agent_skills(
            "zcode",
            vec![same_id.clone(), conflict_id.clone(), local_only_id.clone()],
        )
        .unwrap();

    assert_eq!(result.items.len(), 3);
    assert_eq!(result.items[0].skill_id.as_deref(), Some("same-skill"));
    assert_eq!(result.items[1].skill_id.as_deref(), Some("conflict-skill"));
    assert!(result.items[2].skill_id.is_none());
    assert!(result.items[2]
        .error
        .as_deref()
        .is_some_and(|error| error.contains("not present in the center library")));
    assert!(same.is_symlink());
    assert!(conflict.is_symlink());
    assert!(!local_only.is_symlink());
    assert_eq!(
        fs::read_to_string(conflict.join("reference.md")).unwrap(),
        "center"
    );
    assert_eq!(
        fs::read_to_string(local_only.join("reference.md")).unwrap(),
        "agent-only"
    );
    assert!(!svc.center_path().unwrap().join("local-only").exists());
    assert_eq!(
        svc.get_skill_detail("same-skill").unwrap().targets[0].actual_mode,
        "link"
    );
    assert_eq!(
        svc.get_skill_detail("conflict-skill").unwrap().targets[0].actual_mode,
        "link"
    );
    let remaining = svc.list_unmanaged().unwrap();
    assert!(remaining.iter().any(|item| item.id == local_only_id));
    assert!(remaining.iter().all(|item| item.id != same_id));
    assert!(remaining.iter().all(|item| item.id != conflict_id));
}

#[test]
#[cfg(unix)]
fn one_click_takeover_never_recreates_a_missing_center_skill_from_the_agent_copy() {
    let (_home, svc, _lock) = fresh_service("one-click-missing-center");
    let source = write_skill(
        &svc.home.join("incoming"),
        "center-missing",
        "center-missing",
        Some("center"),
    );
    svc.execute_add_center_skill(
        AddCenterSkillInput {
            source_path: source.display().to_string(),
            source_type: "local_folder".to_string(),
            source_uri: None,
            imported_from_agent: None,
            imported_from_path: None,
            multi: None,
            import_mode: None,
        },
        vec![],
    )
    .unwrap();
    let center = svc.center_path().unwrap().join("center-missing");
    fs::remove_dir_all(&center).unwrap();
    let agent = write_skill(
        &svc.home.join(".zcode/skills"),
        "center-missing",
        "center-missing",
        Some("agent"),
    );
    svc.refresh().unwrap();
    let unmanaged = svc
        .list_unmanaged()
        .unwrap()
        .into_iter()
        .find(|item| item.path == agent.display().to_string())
        .unwrap();

    let result = svc
        .takeover_center_agent_skills("zcode", vec![unmanaged.id])
        .unwrap();

    assert!(result.items[0].skill_id.is_none());
    assert!(result.items[0]
        .error
        .as_deref()
        .is_some_and(|error| error.contains("unavailable on disk")));
    assert!(agent.is_dir());
    assert!(!agent.is_symlink());
    assert_eq!(
        fs::read_to_string(agent.join("reference.md")).unwrap(),
        "agent"
    );
    assert!(!center.exists());
}

#[test]
#[cfg(unix)]
fn adopt_import_keep_preserves_symlink_mode_and_reports_resolved_path() {
    let (_home, svc, _lock) = fresh_service("adopt-keep-symlink");
    let source = write_skill(
        &svc.home.join(".skills-manager/skills"),
        "kuaifa",
        "kuaifa",
        Some("v1"),
    );
    let agent_dir = svc.home.join(".claude/skills");
    fs::create_dir_all(&agent_dir).unwrap();
    let link = agent_dir.join("kuaifa");
    std::os::unix::fs::symlink(&source, &link).unwrap();

    svc.refresh().unwrap();
    let unmanaged = svc
        .list_unmanaged()
        .unwrap()
        .into_iter()
        .find(|u| u.path == link.display().to_string())
        .expect("unmanaged symlink skill found");

    let adopted = svc
        .execute_adopt_agent_skill("claude-code", &unmanaged.id, "import_keep", None)
        .unwrap();
    assert_eq!(adopted, "kuaifa");

    let detail = svc.get_skill_detail("kuaifa").unwrap();
    assert_eq!(detail.targets.len(), 1);
    assert_eq!(detail.targets[0].actual_mode, "link");
    assert_eq!(
        detail.targets[0].resolved_target_path.as_deref(),
        Some(source.display().to_string().as_str())
    );

    svc.db
        .with_conn(|c| {
            c.execute(
                "UPDATE skill_targets SET actual_mode = 'copy' WHERE skill_id = 'kuaifa'",
                [],
            )
            .map_err(|e| e.to_string())
        })
        .unwrap();
    let refreshed = svc.get_skill_detail("kuaifa").unwrap();
    assert_eq!(refreshed.targets[0].actual_mode, "link");
}

// ── Migration from legacy metadata ───────────────────────────────

#[test]
fn migrates_legacy_packs_and_sources() {
    let _g = lock_home();
    let home = TempHome::new("migrate");
    // write legacy metadata.json before any v2 init
    let meta = home.path.join(".agentbro/metadata.json");
    fs::create_dir_all(meta.parent().unwrap()).unwrap();
    fs::write(
        &meta,
        serde_json::json!({
            "sources": { "legacy-skill": { "origin": "/some/path" } },
            "packs": [{ "id": "legacy-pack", "name": "Legacy", "description": "x", "skills": ["legacy-skill"] }]
        })
        .to_string(),
    )
    .unwrap();
    // also drop a matching center dir so the skill row gets a hash
    write_skill(
        &home.path.join(".agentbro/skills"),
        "legacy-skill",
        "legacy-skill",
        Some("v1"),
    );

    let sqlite = fsutil::default_sqlite_path();
    let svc = Service::new(&sqlite, fsutil::home()).unwrap();
    svc.init().unwrap();

    let packs = svc.list_skill_packs().unwrap();
    assert!(packs.iter().any(|p| p.id == "legacy-pack"));
    let detail = svc.get_skill_pack_detail("legacy-pack").unwrap();
    assert!(detail
        .members
        .iter()
        .any(|m| m.skill_id == "legacy-skill" && !m.missing));
    // legacy file preserved
    assert!(meta.exists(), "legacy metadata.json must not be deleted");
}

// ── Diagnosis ────────────────────────────────────────────────────

#[test]
fn diagnosis_keeps_a_target_reinstalled_after_the_missing_target_report() {
    use crate::skills::v2::diagnosis;

    let (_home, svc, _lock) = fresh_service("diag-reinstalled-copy");
    let skill_id = "repair-skill";
    add_center_test_skill(&svc, skill_id, skill_id);
    let preview = svc
        .preview_distribute_skill(
            vec![skill_id.to_string()],
            vec!["claude-code".to_string()],
            "copy".to_string(),
        )
        .unwrap();
    svc.execute_distribute_skill(preview, ClaimOrigin::Direct)
        .unwrap();
    let detail = svc.get_skill_detail(skill_id).unwrap();
    let target = &detail.targets[0];
    assert_eq!(target.claims.len(), 1);
    let path = Path::new(&target.target_path);
    let file = path.join("SKILL.md");
    fs::remove_dir_all(path).unwrap();
    assert!(diagnosis::run(&svc)
        .unwrap()
        .iter()
        .any(|issue| issue.issue_type == "target_missing"
            && issue.entity_id.as_deref() == Some(&target.id)));

    fs::create_dir(path).unwrap();
    fs::write(&file, "---\nname: repair-skill\n---\nRestored locally").unwrap();
    assert!(!diagnosis::execute_fix(&svc, "target_missing", &target.id).unwrap());
    assert!(fs::read_to_string(&file)
        .unwrap()
        .contains("Restored locally"));
    let retained = svc.get_skill_detail(skill_id).unwrap();
    assert_eq!(retained.targets[0].claims[0].id, target.claims[0].id);

    fs::remove_dir_all(path).unwrap();
    assert!(diagnosis::execute_fix(&svc, "target_missing", &target.id).unwrap());
    assert!(svc.get_skill_detail(skill_id).unwrap().targets.is_empty());
    let snapshot_path = crate::skills::v2::snapshot::snapshot_path(&svc).unwrap();
    let snapshot: Snapshot = serde_json::from_slice(&fs::read(snapshot_path).unwrap()).unwrap();
    assert!(snapshot.targets.is_empty());
    assert!(snapshot.claims.is_empty());
    assert!(!diagnosis::execute_fix(&svc, "target_missing", &target.id).unwrap());
}

#[test]
#[cfg(unix)]
fn diagnosis_flags_broken_link_and_unmanaged() {
    let (_home, svc, _lock) = fresh_service("diag");
    let src = write_skill(&svc.home.join("s"), "rev", "release-checklist", Some("v1"));
    svc.execute_add_center_skill(
        AddCenterSkillInput {
            source_path: src.display().to_string(),
            source_type: "local_folder".to_string(),
            source_uri: None,
            imported_from_agent: None,
            imported_from_path: None,
            multi: None,
            import_mode: None,
        },
        vec![],
    )
    .unwrap();
    // distribute link, then delete center dir → broken link
    let p = svc
        .preview_distribute_skill(
            vec!["release-checklist".to_string()],
            vec!["claude-code".to_string()],
            "link".to_string(),
        )
        .unwrap();
    svc.execute_distribute_skill(p, ClaimOrigin::Direct)
        .unwrap();
    let target_path = svc.get_skill_detail("release-checklist").unwrap().targets[0]
        .target_path
        .clone();
    let center = svc.center_path().unwrap().join("release-checklist");
    fs::remove_dir_all(&center).unwrap();

    // add an unmanaged skill to codex
    write_skill(
        &svc.home.join(".codex/skills"),
        "rogue",
        "rogue-skill",
        Some("v1"),
    );

    svc.refresh().unwrap();
    let issues = crate::skills::v2::diagnosis::run(&svc).unwrap();
    let types: Vec<_> = issues.iter().map(|i| i.issue_type.clone()).collect();
    assert!(
        types
            .iter()
            .any(|t| t == "broken_link" || t == "target_missing"),
        "found: {:?}",
        types
    );
    assert!(
        types.iter().any(|t| t == "agent_unmanaged"),
        "found: {:?}",
        types
    );

    let target = &svc.get_skill_detail("release-checklist").unwrap().targets[0];
    fsutil::copy_dir_recursive(&src, &center).unwrap();
    assert!(!crate::skills::v2::diagnosis::execute_fix(&svc, "broken_link", &target.id).unwrap());
    let restored_link = Path::new(&target_path);
    assert!(restored_link.is_symlink());
    assert!(restored_link.join("SKILL.md").is_file());
    let retained = svc.get_skill_detail("release-checklist").unwrap();
    assert_eq!(retained.targets[0].claims[0].id, target.claims[0].id);
    fs::remove_dir_all(&center).unwrap();

    // safe fixes clear broken link / orphan records
    let _fixed = crate::skills::v2::diagnosis::execute_safe_fixes(&svc).unwrap();
    assert!(
        !Path::new(&target_path).is_symlink(),
        "broken link file is removed during safe fix"
    );
    let issues2 = crate::skills::v2::diagnosis::run(&svc).unwrap();
    let types2: Vec<_> = issues2.iter().map(|i| i.issue_type.clone()).collect();
    assert!(
        !types2.iter().any(|t| t == "broken_link"),
        "broken link auto-cleared"
    );
}

#[test]
fn agent_inventory_includes_unmanaged_agent_skill_items() {
    let (_home, svc, _lock) = fresh_service("inventory-unmanaged");
    let rogue = write_skill(
        &svc.home.join(".codex/skills"),
        "rogue",
        "rogue-skill",
        Some("v1"),
    );
    svc.refresh().unwrap();

    let inventory = svc.list_agent_skill_inventory().unwrap();
    let codex = inventory
        .into_iter()
        .find(|agent| agent.agent_id == "codex")
        .expect("codex inventory");

    assert_eq!(codex.unmanaged_count, 1);
    assert!(codex.items.iter().any(|item| {
        !item.managed && item.path == rogue.display().to_string() && item.status == "unmanaged"
    }));
}

#[test]
fn doubao_scans_builtin_skills_as_read_only_and_keeps_user_skills_manageable() {
    let (_home, svc, _lock) = fresh_service("doubao-builtin-skills");
    let user_skill = write_skill(
        &svc.home.join("Doubao/skills"),
        "my-doubao-skill",
        "my-doubao-skill",
        Some("user"),
    );
    let builtin_skill = write_skill(
        &svc.home.join(
            "Library/Application Support/Doubao/Default/.doubao/agent_mode/workspace/.skills",
        ),
        "browser-task",
        "browser-task",
        Some("builtin"),
    );

    let scan = svc.scan_one_agent_into_db("doubao").unwrap();
    assert_eq!(scan.managed, 0);
    assert_eq!(scan.unmanaged, 1);
    assert_eq!(scan.read_only, 1);

    let items = svc
        .list_unmanaged()
        .unwrap()
        .into_iter()
        .filter(|item| item.agent_id.as_deref() == Some("doubao"))
        .collect::<Vec<_>>();
    let user_item = items
        .iter()
        .find(|item| item.path == user_skill.display().to_string())
        .expect("user skill");
    assert!(!user_item.read_only);
    let builtin_item = items
        .iter()
        .find(|item| item.path == builtin_skill.display().to_string())
        .expect("builtin skill");
    assert!(builtin_item.read_only);
    assert_eq!(builtin_item.reason, "agent_builtin_read_only");

    let summary = svc
        .list_managed_agents()
        .unwrap()
        .into_iter()
        .find(|agent| agent.id == "doubao")
        .expect("doubao summary");
    assert_eq!(
        summary.skills_dir,
        Some(svc.home.join("Doubao/skills").display().to_string())
    );
    assert_eq!(summary.unmanaged_skill_count, 1);
    assert_eq!(summary.read_only_skill_count, 1);

    let inventory = svc
        .list_agent_skill_inventory()
        .unwrap()
        .into_iter()
        .find(|agent| agent.agent_id == "doubao")
        .expect("doubao inventory");
    assert_eq!(inventory.unmanaged_count, 1);
    assert_eq!(inventory.read_only_count, 1);
    assert!(inventory.items.iter().any(|item| {
        item.path == builtin_skill.display().to_string()
            && item.read_only
            && !item.can_import
            && item.status == "builtin_read_only"
    }));

    let adopt_error = svc
        .preview_adopt_agent_skill("doubao", &builtin_item.id)
        .expect_err("built-in skills cannot be adopted");
    assert!(adopt_error.contains("read-only"));
    let delete_error = svc
        .delete_unmanaged_agent_skill("doubao", &builtin_item.id)
        .expect_err("built-in skills cannot be deleted");
    assert!(delete_error.contains("read-only"));
    assert!(builtin_skill.exists());
}

#[test]
fn agent_detail_reports_mcp_plugins_and_path_health() {
    let (_home, svc, _lock) = fresh_service("agent-detail-health");
    let claude_dir = svc.home.join(".claude");
    fs::create_dir_all(&claude_dir).unwrap();
    fs::write(
        claude_dir.join("settings.json"),
        serde_json::json!({
            "mcpServers": {
                "filesystem": { "command": "npx", "args": ["-y", "@modelcontextprotocol/server-filesystem"] },
                "broken": { "args": ["missing-command"] }
            }
        })
        .to_string(),
    )
    .unwrap();

    let plugin_manifest =
        claude_dir.join("plugins/cache/agentbro/reviewer/.claude-plugin/plugin.json");
    fs::create_dir_all(plugin_manifest.parent().unwrap()).unwrap();
    fs::write(
        &plugin_manifest,
        serde_json::json!({
            "name": "reviewer",
            "displayName": "Reviewer Tools",
            "version": "1.2.3"
        })
        .to_string(),
    )
    .unwrap();

    let detail = svc.get_agent_detail("claude-code").unwrap();
    assert_eq!(
        detail.config_path,
        Some(claude_dir.join("settings.json").display().to_string())
    );
    assert_eq!(
        detail.plugin_dir,
        Some(claude_dir.join("plugins/cache").display().to_string())
    );
    let filesystem = detail
        .mcp_servers
        .iter()
        .find(|server| server.name == "filesystem")
        .expect("filesystem mcp server");
    assert!(filesystem.valid);
    assert_eq!(filesystem.command, "npx");
    assert!(detail
        .mcp_servers
        .iter()
        .any(|server| server.name == "broken" && !server.valid));
    assert!(detail.plugins.iter().any(|plugin| {
        plugin.id == "reviewer"
            && plugin.name == "Reviewer Tools"
            && plugin.version.as_deref() == Some("1.2.3")
    }));
    assert!(detail
        .health
        .iter()
        .any(|issue| issue.kind == "skills_dir_missing"));
}

#[test]
fn antigravity_agent_detail_uses_official_customization_paths() {
    let (_home, svc, _lock) = fresh_service("antigravity-official-paths");
    let config_dir = svc.home.join(".gemini/config");
    let skills_dir = config_dir.join("skills");
    fs::create_dir_all(&skills_dir).unwrap();
    fs::write(config_dir.join("hooks.json"), "{}").unwrap();
    fs::write(
        config_dir.join("mcp_config.json"),
        serde_json::json!({
            "mcpServers": {
                "filesystem": {
                    "command": "npx",
                    "args": ["-y", "@modelcontextprotocol/server-filesystem"]
                }
            }
        })
        .to_string(),
    )
    .unwrap();
    let plugin_root = config_dir.join("plugins/reviewer");
    fs::create_dir_all(&plugin_root).unwrap();
    fs::write(
        plugin_root.join("plugin.json"),
        serde_json::json!({
            "name": "reviewer",
            "displayName": "Reviewer Tools",
            "version": "1.0.0"
        })
        .to_string(),
    )
    .unwrap();

    let detail = svc.get_agent_detail("antigravity").unwrap();
    let inventory = crate::skills::plugin_management::list_plugins(&svc, "antigravity").unwrap();

    assert_eq!(detail.skills_dir, Some(skills_dir.display().to_string()));
    assert_eq!(
        detail.config_path,
        Some(config_dir.join("hooks.json").display().to_string())
    );
    assert_eq!(
        detail.mcp_config_path,
        Some(config_dir.join("mcp_config.json").display().to_string())
    );
    assert_eq!(
        detail.plugin_dir,
        Some(config_dir.join("plugins").display().to_string())
    );
    assert!(detail
        .mcp_servers
        .iter()
        .any(|server| server.name == "filesystem" && server.valid));
    assert!(detail.plugins.iter().any(|plugin| {
        plugin.id == "reviewer"
            && plugin.name == "Reviewer Tools"
            && plugin.enabled
            && plugin.version.as_deref() == Some("1.0.0")
    }));
    assert!(!inventory.capabilities.editable);
    assert_eq!(
        inventory.config_path, None,
        "Antigravity plugins are auto-discovered and have no documented enable config"
    );
}

#[test]
fn agent_detail_does_not_refresh_unrelated_agents() {
    let (_home, svc, _lock) = fresh_service("agent-detail-isolated");
    let metadata_dir = svc.home.join(".agentbro");
    fs::create_dir_all(&metadata_dir).unwrap();
    fs::write(
        metadata_dir.join("metadata.json"),
        serde_json::json!({
            "customAgents": [{
                "id": "unrelated-agent",
                "displayName": "Unrelated Agent",
                "category": "custom",
                "globalSkillsDir": svc.home.join(".unrelated/skills").display().to_string(),
                "isEnabled": true
            }]
        })
        .to_string(),
    )
    .unwrap();

    let count_unrelated_rows = || {
        svc.db
            .with_conn(|connection| {
                connection
                    .query_row(
                        "SELECT COUNT(*) FROM agents WHERE id = 'unrelated-agent'",
                        [],
                        |row| row.get::<_, i64>(0),
                    )
                    .map_err(|error| error.to_string())
            })
            .unwrap()
    };

    assert_eq!(count_unrelated_rows(), 0);
    svc.get_agent_detail("claude-code").unwrap();
    assert_eq!(count_unrelated_rows(), 0);
}

#[test]
fn agent_detail_reads_zcode_nested_mcp_and_plugins() {
    let (_home, svc, _lock) = fresh_service("zcode-agent-detail");
    let zcode_dir = svc.home.join(".zcode/cli");
    fs::create_dir_all(&zcode_dir).unwrap();
    fs::write(
        zcode_dir.join("config.json"),
        serde_json::json!({
            "mcp": {
                "servers": {
                    "filesystem": {
                        "type": "stdio",
                        "command": "npx",
                        "args": ["-y", "@modelcontextprotocol/server-filesystem"],
                        "enabled": true
                    }
                }
            },
            "plugins": {
                "enabledPlugins": {
                    "reviewer@official": false
                }
            }
        })
        .to_string(),
    )
    .unwrap();
    let plugin_manifest =
        zcode_dir.join("plugins/cache/official/reviewer/1.2.3/.zcode-plugin/plugin.json");
    fs::create_dir_all(plugin_manifest.parent().unwrap()).unwrap();
    fs::write(
        &plugin_manifest,
        serde_json::json!({
            "name": "reviewer",
            "displayName": "Reviewer Tools",
            "version": "1.2.3"
        })
        .to_string(),
    )
    .unwrap();

    let detail = svc.get_agent_detail("zcode").unwrap();
    assert!(detail
        .mcp_servers
        .iter()
        .any(|server| server.name == "filesystem" && server.command == "npx"));
    assert!(detail.plugins.iter().any(|plugin| {
        plugin.id == "reviewer@official"
            && plugin.name == "Reviewer Tools"
            && plugin.version.as_deref() == Some("1.2.3")
            && !plugin.enabled
            && plugin.source.as_deref() == Some("zcode-plugin:official")
    }));
}

#[test]
fn shared_skill_projection_reports_state_ids_and_prefers_managed_same_path() {
    let (_home, svc, _lock) = fresh_service("shared-skill-projection-state");
    let shared_root = svc.home.join(".agents/skills");
    let managed_path = write_skill(
        &shared_root,
        "shared-managed",
        "shared-managed",
        Some("managed"),
    );
    let unmanaged_path = write_skill(
        &shared_root,
        "shared-unmanaged",
        "shared-unmanaged",
        Some("unmanaged"),
    );
    svc.scan_one_agent_into_db("agents").unwrap();
    let inventory = svc.list_unmanaged().unwrap();
    let stale_managed_id = inventory
        .iter()
        .find(|item| item.path == managed_path.display().to_string())
        .map(|item| item.id.clone())
        .expect("managed path starts with a stale unmanaged projection");
    let unmanaged_item = inventory
        .iter()
        .find(|item| item.path == unmanaged_path.display().to_string())
        .cloned()
        .expect("unmanaged shared skill found");
    let unmanaged_id = unmanaged_item.id.clone();

    let source = write_skill(
        &svc.home.join("sources"),
        "shared-managed",
        "shared-managed",
        Some("managed"),
    );
    svc.execute_add_center_skill(
        AddCenterSkillInput {
            source_path: source.display().to_string(),
            source_type: "local_folder".to_string(),
            source_uri: None,
            imported_from_agent: None,
            imported_from_path: None,
            multi: None,
            import_mode: None,
        },
        vec![],
    )
    .unwrap();
    let source_hash = fsutil::hash_dir(&source);
    let managed_hash = fsutil::hash_dir(&managed_path);
    svc.db()
        .with_conn(|connection| {
            let normalized_duplicate = shared_root
                .join("missing-segment")
                .join("..")
                .join("shared-managed");
            connection
                .execute(
                    "UPDATE unmanaged_items SET path = ?1 WHERE id = ?2",
                    params![normalized_duplicate.display().to_string(), stale_managed_id],
                )
                .map_err(|error| error.to_string())?;
            connection
                .execute(
                    "INSERT INTO skill_targets(id, skill_id, agent_id, target_path, install_mode, actual_mode, source_hash, current_hash, status, created_at, updated_at)
                     VALUES ('tgt-shared-managed', 'shared-managed', 'agents', ?1, 'copy', 'copy', ?2, ?3, 'ok', ?4, ?4)",
                    params![
                        managed_path.display().to_string(),
                        source_hash,
                        managed_hash,
                        "2026-01-01T00:00:00Z",
                    ],
                )
                .map_err(|error| error.to_string())?;
            connection
                .execute(
                    "INSERT INTO skill_target_claims(id, target_id, claim_type, pack_id, created_at)
                     VALUES ('clm-shared-managed', 'tgt-shared-managed', 'direct', NULL, '2026-01-01T00:00:00Z')",
                    [],
                )
                .map(|_| ())
                .map_err(|error| error.to_string())
        })
        .unwrap();

    for agent_id in ["codex", "kimi", "openclaw", "zcode"] {
        let detail = svc.get_agent_detail(agent_id).unwrap();
        assert_eq!(detail.inherited_managed_skills.len(), 1, "{agent_id}");
        assert_eq!(detail.inherited_unmanaged_skills.len(), 1, "{agent_id}");

        let managed = detail
            .inherited_managed_skills
            .iter()
            .find(|skill| skill.target_path == managed_path.display().to_string())
            .expect("managed shared projection");
        assert_eq!(managed.id, "tgt-shared-managed", "{agent_id}");
        assert_eq!(managed.skill_id, "shared-managed", "{agent_id}");
        assert_eq!(managed.agent_id, "agents", "{agent_id}");
        assert_eq!(managed.install_mode, "copy", "{agent_id}");
        assert_eq!(managed.actual_mode, "copy", "{agent_id}");
        assert_eq!(managed.source_hash, source_hash, "{agent_id}");
        assert_eq!(
            managed.current_hash.as_deref(),
            Some(managed_hash.as_str()),
            "{agent_id}"
        );
        assert_eq!(managed.status, "ok", "{agent_id}");
        assert_eq!(managed.created_at, "2026-01-01T00:00:00Z", "{agent_id}");
        assert_eq!(managed.updated_at, "2026-01-01T00:00:00Z", "{agent_id}");
        assert_eq!(managed.claims.len(), 1, "{agent_id}");
        assert_eq!(managed.claims[0].id, "clm-shared-managed", "{agent_id}");
        assert_eq!(managed.claims[0].claim_type, "direct", "{agent_id}");
        assert_eq!(managed.claims[0].pack_id, None, "{agent_id}");

        let unmanaged = detail
            .inherited_unmanaged_skills
            .iter()
            .find(|skill| skill.path == unmanaged_path.display().to_string())
            .expect("unmanaged shared projection");
        assert_eq!(unmanaged.id, unmanaged_id, "{agent_id}");
        assert_eq!(unmanaged.item_type, unmanaged_item.item_type, "{agent_id}");
        assert_eq!(unmanaged.agent_id.as_deref(), Some("agents"), "{agent_id}");
        assert_eq!(
            unmanaged.inferred_skill_id, unmanaged_item.inferred_skill_id,
            "{agent_id}"
        );
        assert_eq!(unmanaged.hash, unmanaged_item.hash, "{agent_id}");
        assert_eq!(unmanaged.reason, unmanaged_item.reason, "{agent_id}");
        assert_eq!(unmanaged.read_only, unmanaged_item.read_only, "{agent_id}");
        assert!(
            detail
                .inherited_unmanaged_skills
                .iter()
                .all(|item| { item.id != stale_managed_id }),
            "managed projection must win normalized-path deduplication for {agent_id}"
        );
    }
}

#[test]
#[cfg(unix)]
fn shared_skill_consumers_project_shared_skills_as_inherited() {
    let (_home, svc, _lock) = fresh_service("shared-skill-consumers");
    let codex_private = write_skill(
        &svc.home.join(".codex/skills"),
        "codex-private",
        "codex-private",
        Some("private"),
    );
    let shared_root = svc.home.join(".agents/skills");
    let local = write_skill(&shared_root, "shared-local", "shared-local", Some("shared"));
    let source = write_skill(
        &svc.home.join("skill-sources"),
        "linked-source",
        "shared-linked",
        Some("linked"),
    );
    let linked = shared_root.join("shared-linked");
    std::os::unix::fs::symlink(&source, &linked).unwrap();
    let nested = write_skill(
        &shared_root.join("package-wrapper/node_modules/_package@1.0.0"),
        "nested-shared",
        "nested-shared",
        Some("nested"),
    );

    for agent_id in ["codex", "kimi", "openclaw", "zcode"] {
        let agent_only = svc.scan_one_agent_into_db(agent_id).unwrap();
        let scan = svc.scan_agent_inventory_into_db(agent_id).unwrap();
        assert!(scan.included_shared, "{agent_id}");
        assert_eq!(scan.managed, agent_only.managed, "{agent_id}");
        assert_eq!(scan.unmanaged, agent_only.unmanaged, "{agent_id}");
        assert_eq!(scan.read_only, agent_only.read_only, "{agent_id}");
        assert_eq!(scan.shared_managed, 0, "{agent_id}");
        assert_eq!(scan.shared_unmanaged, 3, "{agent_id}");
        assert_eq!(scan.shared_read_only, 0, "{agent_id}");

        let detail = svc.get_agent_detail(agent_id).unwrap();
        assert!(detail.inherits_shared_skills, "{agent_id}");
        assert!(detail.skills.is_empty(), "{agent_id}");
        assert!(detail.inherited_managed_skills.is_empty(), "{agent_id}");
        assert_eq!(detail.inherited_unmanaged_skills.len(), 3, "{agent_id}");
        assert!(detail.inherited_unmanaged_skills.iter().any(|skill| {
            skill.inferred_skill_id.as_deref() == Some("shared-local")
                && skill.agent_id.as_deref() == Some("agents")
                && skill.path == local.display().to_string()
                && !skill.read_only
        }));
        assert!(detail.inherited_unmanaged_skills.iter().any(|skill| {
            skill.inferred_skill_id.as_deref() == Some("shared-linked")
                && skill.agent_id.as_deref() == Some("agents")
                && skill.path == linked.display().to_string()
                && !skill.read_only
        }));
        assert!(detail.inherited_unmanaged_skills.iter().any(|skill| {
            skill.inferred_skill_id.as_deref() == Some("nested-shared")
                && skill.agent_id.as_deref() == Some("agents")
                && skill.path == nested.display().to_string()
                && !skill.read_only
        }));
    }

    let unmanaged = svc.list_unmanaged().unwrap();
    assert!(unmanaged.iter().any(|item| {
        item.agent_id.as_deref() == Some("codex")
            && item.path == codex_private.display().to_string()
    }));
    assert_eq!(
        unmanaged
            .iter()
            .filter(|item| item.agent_id.as_deref() == Some("agents"))
            .count(),
        3
    );
    for agent_id in ["codex", "kimi", "openclaw", "zcode"] {
        assert!(!unmanaged
            .iter()
            .any(|item| item.agent_id.as_deref() == Some(agent_id)
                && item.path.starts_with(&shared_root.display().to_string())));
    }

    let non_consumer = svc.get_agent_detail("claude-code").unwrap();
    assert!(!non_consumer.inherits_shared_skills);
    assert!(non_consumer.inherited_managed_skills.is_empty());
    assert!(non_consumer.inherited_unmanaged_skills.is_empty());
}

#[test]
fn agent_detail_reports_codex_toml_config_paths() {
    let (_home, svc, _lock) = fresh_service("codex-config-paths");
    let codex_dir = svc.home.join(".codex");
    fs::create_dir_all(&codex_dir).unwrap();
    fs::write(
        codex_dir.join("config.toml"),
        r#"[mcp_servers.filesystem]
command = "npx"
args = ["-y", "@modelcontextprotocol/server-filesystem"]

[plugins."documents@openai-primary-runtime"]
enabled = true

[plugins."archived@openai-curated"]
enabled = false
"#,
    )
    .unwrap();
    let plugin_manifest = codex_dir.join(
        "plugins/cache/openai-primary-runtime/documents/26.614.11602/.codex-plugin/plugin.json",
    );
    fs::create_dir_all(plugin_manifest.parent().unwrap()).unwrap();
    fs::write(
        &plugin_manifest,
        serde_json::json!({
            "name": "documents",
            "version": "26.614.11602",
            "interface": { "displayName": "Documents" }
        })
        .to_string(),
    )
    .unwrap();
    let disabled_plugin_manifest =
        codex_dir.join("plugins/cache/openai-curated/archived/0.1.0/.codex-plugin/plugin.json");
    fs::create_dir_all(disabled_plugin_manifest.parent().unwrap()).unwrap();
    fs::write(
        &disabled_plugin_manifest,
        serde_json::json!({
            "name": "archived",
            "version": "0.1.0",
            "interface": { "displayName": "Archived Plugin" }
        })
        .to_string(),
    )
    .unwrap();

    let detail = svc.get_agent_detail("codex").unwrap();
    assert_eq!(
        detail.config_path,
        Some(codex_dir.join("config.toml").display().to_string())
    );
    assert_eq!(
        detail.mcp_config_path,
        Some(codex_dir.join("config.toml").display().to_string())
    );
    assert_eq!(
        detail.plugin_dir,
        Some(codex_dir.join("plugins/cache").display().to_string())
    );
    assert!(detail
        .mcp_servers
        .iter()
        .any(|server| server.name == "filesystem" && server.command == "npx"));
    assert!(detail.plugins.iter().any(|plugin| {
        plugin.id == "documents@openai-primary-runtime"
            && plugin.name == "Documents"
            && plugin.version.as_deref() == Some("26.614.11602")
            && plugin.enabled
            && plugin.source.as_deref() == Some("codex-plugin:openai-primary-runtime")
    }));
    assert!(detail
        .plugins
        .iter()
        .any(|plugin| plugin.id == "archived@openai-curated" && !plugin.enabled));
}

#[test]
fn codex_plugin_inventory_ignores_cache_only_plugins_and_toggles_safely() {
    let (_home, svc, _lock) = fresh_service("codex-plugin-management");
    let codex_dir = svc.home.join(".codex");
    fs::create_dir_all(&codex_dir).unwrap();
    fs::write(
        codex_dir.join("config.toml"),
        r#"[plugins."documents@openai-primary-runtime"]
enabled = true

[plugins."archived@openai-curated"]
enabled = false
"#,
    )
    .unwrap();

    for (source, id, version) in [
        ("openai-primary-runtime", "documents", "26.723.12215"),
        ("openai-curated", "archived", "0.1.0"),
        ("openai-curated", "cached-only", "0.2.0"),
    ] {
        let manifest = codex_dir.join(format!(
            "plugins/cache/{source}/{id}/{version}/.codex-plugin/plugin.json"
        ));
        fs::create_dir_all(manifest.parent().unwrap()).unwrap();
        fs::write(
            &manifest,
            serde_json::json!({
                "name": id,
                "version": version,
                "description": format!("{id} plugin description"),
                "author": { "name": "AgentBro Test" },
                "interface": { "displayName": id }
            })
            .to_string(),
        )
        .unwrap();
        if id == "documents" {
            let root = manifest.parent().unwrap().parent().unwrap();
            fs::create_dir_all(root.join("skills/documents")).unwrap();
            fs::write(root.join("skills/documents/SKILL.md"), "test").unwrap();
        }
    }

    let inventory = crate::skills::plugin_management::list_plugins(&svc, "codex").unwrap();
    assert_eq!(inventory.plugins.len(), 2);
    assert!(inventory
        .plugins
        .iter()
        .any(|plugin| plugin.id == "documents@openai-primary-runtime" && plugin.enabled));
    assert!(!inventory
        .plugins
        .iter()
        .any(|plugin| plugin.id == "cached-only@openai-curated"));

    let detail = crate::skills::plugin_management::get_plugin_detail(
        &svc,
        "codex",
        "documents@openai-primary-runtime",
    )
    .unwrap();
    assert_eq!(
        detail.description.as_deref(),
        Some("documents plugin description")
    );
    assert_eq!(detail.author.as_deref(), Some("AgentBro Test"));
    assert!(detail
        .install_path
        .as_deref()
        .is_some_and(|path| path.ends_with("documents/26.723.12215")));
    assert!(detail.file_count >= 4);
    assert!(detail.files.is_some());

    let updated = crate::skills::plugin_management::set_plugin_enabled(
        &svc,
        "codex",
        "documents@openai-primary-runtime",
        &inventory.revision,
        false,
    )
    .unwrap();
    assert!(updated
        .plugins
        .iter()
        .any(|plugin| plugin.id == "documents@openai-primary-runtime" && !plugin.enabled));
    let config = fs::read_to_string(codex_dir.join("config.toml")).unwrap();
    assert_eq!(
        crate::skills::codex_config::parse_plugin_enabled_config(&config)
            .get("documents@openai-primary-runtime"),
        Some(&false)
    );
}

#[test]
fn claude_plugin_inventory_toggles_the_source_qualified_config_key() {
    let (_home, svc, _lock) = fresh_service("claude-plugin-management");
    let claude_dir = svc.home.join(".claude");
    fs::create_dir_all(&claude_dir).unwrap();
    fs::write(
        claude_dir.join("settings.json"),
        serde_json::json!({
            "enabledPlugins": {
                "reviewer@agentbro": true
            }
        })
        .to_string(),
    )
    .unwrap();
    let manifest =
        claude_dir.join("plugins/cache/agentbro/reviewer/1.2.3/.claude-plugin/plugin.json");
    fs::create_dir_all(manifest.parent().unwrap()).unwrap();
    fs::write(
        manifest,
        serde_json::json!({
            "name": "reviewer",
            "displayName": "Reviewer Tools",
            "version": "1.2.3"
        })
        .to_string(),
    )
    .unwrap();

    let inventory = crate::skills::plugin_management::list_plugins(&svc, "claude-code").unwrap();
    assert!(inventory
        .plugins
        .iter()
        .any(|plugin| plugin.id == "reviewer@agentbro" && plugin.enabled));
    crate::skills::plugin_management::set_plugin_enabled(
        &svc,
        "claude-code",
        "reviewer@agentbro",
        &inventory.revision,
        false,
    )
    .unwrap();

    let settings: serde_json::Value =
        serde_json::from_str(&fs::read_to_string(claude_dir.join("settings.json")).unwrap())
            .unwrap();
    assert_eq!(settings["enabledPlugins"]["reviewer@agentbro"], false);
}

#[test]
fn agent_detail_reports_workbuddy_plugins_without_marketplace_noise() {
    let (_home, svc, _lock) = fresh_service("workbuddy-plugins");
    let workbuddy_dir = svc.home.join(".workbuddy");
    fs::create_dir_all(&workbuddy_dir).unwrap();
    fs::write(
        workbuddy_dir.join("settings.json"),
        serde_json::json!({
            "enabledPlugins": {
                "weixinpay@workbuddy-builtin": true,
                "playwright-cli@codebuddy-plugins-official": true,
                "disabled-one@codebuddy-plugins-official": false
            }
        })
        .to_string(),
    )
    .unwrap();

    let plugin_manifest = workbuddy_dir.join(
        "plugins/marketplaces/codebuddy-plugins-official/plugins/playwright-cli/.codebuddy-plugin/plugin.json",
    );
    fs::create_dir_all(plugin_manifest.parent().unwrap()).unwrap();
    fs::write(
        &plugin_manifest,
        serde_json::json!({
            "name": "playwright-cli",
            "displayName": "Playwright CLI",
            "version": "0.1.0"
        })
        .to_string(),
    )
    .unwrap();

    let disabled_manifest = workbuddy_dir.join(
        "plugins/marketplaces/codebuddy-plugins-official/plugins/disabled-one/.codebuddy-plugin/plugin.json",
    );
    fs::create_dir_all(disabled_manifest.parent().unwrap()).unwrap();
    fs::write(
        &disabled_manifest,
        serde_json::json!({
            "name": "disabled-one",
            "displayName": "Disabled One",
            "version": "0.0.1"
        })
        .to_string(),
    )
    .unwrap();

    let unused_manifest = workbuddy_dir.join(
        "plugins/marketplaces/codebuddy-plugins-official/plugins/market-only/.codebuddy-plugin/plugin.json",
    );
    fs::create_dir_all(unused_manifest.parent().unwrap()).unwrap();
    fs::write(
        &unused_manifest,
        serde_json::json!({
            "name": "market-only",
            "displayName": "Market Only",
            "version": "9.9.9"
        })
        .to_string(),
    )
    .unwrap();

    let detail = svc.get_agent_detail("workbuddy").unwrap();
    assert_eq!(
        detail.plugin_dir,
        Some(workbuddy_dir.join("plugins").display().to_string())
    );
    assert_eq!(detail.plugins.len(), 3);
    assert!(detail.plugins.iter().any(|plugin| {
        plugin.id == "weixinpay@workbuddy-builtin"
            && plugin.name == "weixinpay"
            && plugin.enabled
            && plugin.source.as_deref() == Some("workbuddy-plugin:workbuddy-builtin")
    }));
    assert!(detail.plugins.iter().any(|plugin| {
        plugin.id == "playwright-cli@codebuddy-plugins-official"
            && plugin.name == "Playwright CLI"
            && plugin.version.as_deref() == Some("0.1.0")
            && plugin.enabled
            && plugin.source.as_deref() == Some("workbuddy-plugin:codebuddy-plugins-official")
    }));
    assert!(detail.plugins.iter().any(|plugin| {
        plugin.id == "disabled-one@codebuddy-plugins-official" && !plugin.enabled
    }));
    assert!(!detail
        .plugins
        .iter()
        .any(|plugin| plugin.id == "market-only"));
}

#[test]
fn kimi_does_not_claim_agentbro_center_skills() {
    let (_home, svc, _lock) = fresh_service("kimi-center-is-not-kimi");
    write_skill(
        &svc.home.join(".agents/skills"),
        "shared",
        "shared-skill",
        Some("v1"),
    );
    svc.refresh().unwrap();

    let inventory = svc.list_agent_skill_inventory().unwrap();
    let kimi = inventory
        .into_iter()
        .find(|agent| agent.agent_id == "kimi")
        .expect("kimi inventory");

    assert!(!kimi.installed);
    assert_eq!(
        kimi.skills_dir,
        Some(svc.home.join(".kimi-code/skills").display().to_string())
    );
    assert_eq!(kimi.unmanaged_count, 0);
    assert!(kimi.items.is_empty());
}

#[test]
fn kimi_code_agent_detail_discovers_managed_resources() {
    let (_home, svc, _lock) = fresh_service("kimi-code-resources");
    let kimi_home = svc.home.join(".kimi-code");
    write_skill(
        &kimi_home.join("skills"),
        "reviewer",
        "kimi-reviewer",
        Some("v1"),
    );
    fs::create_dir_all(kimi_home.join("agents")).unwrap();
    fs::write(kimi_home.join("agents/reviewer.md"), "# Reviewer").unwrap();
    fs::write(
        kimi_home.join("mcp.json"),
        serde_json::json!({
            "mcpServers": {
                "stdio": { "command": "npx", "args": ["-y", "server"] },
                "remote": { "type": "http", "url": "https://example.com/mcp" }
            }
        })
        .to_string(),
    )
    .unwrap();

    let plugin_root = kimi_home.join("plugins/managed/review-plugin");
    fs::create_dir_all(&plugin_root).unwrap();
    fs::write(
        plugin_root.join("kimi.plugin.json"),
        serde_json::json!({
            "name": "review-plugin",
            "version": "1.2.3",
            "interface": { "displayName": "Review Plugin" }
        })
        .to_string(),
    )
    .unwrap();
    fs::write(
        kimi_home.join("plugins/installed.json"),
        serde_json::json!({
            "version": 1,
            "plugins": [{
                "id": "review-plugin",
                "root": plugin_root,
                "source": "github",
                "enabled": true,
                "originalSource": "moonshot/review-plugin",
                "installedAt": "2026-01-01T00:00:00Z"
            }]
        })
        .to_string(),
    )
    .unwrap();

    svc.refresh().unwrap();
    let detail = svc.get_agent_detail("kimi").unwrap();
    assert_eq!(
        detail.skills_dir,
        Some(kimi_home.join("skills").display().to_string())
    );
    assert_eq!(
        detail.config_path,
        Some(kimi_home.join("config.toml").display().to_string())
    );
    assert_eq!(
        detail.mcp_config_path,
        Some(kimi_home.join("mcp.json").display().to_string())
    );
    assert_eq!(
        detail.plugin_dir,
        Some(kimi_home.join("plugins/managed").display().to_string())
    );
    assert_eq!(
        detail.agent_dir,
        Some(kimi_home.join("agents").display().to_string())
    );
    assert!(detail
        .mcp_servers
        .iter()
        .any(|server| server.name == "stdio" && server.command == "npx" && server.valid));
    assert!(detail.mcp_servers.iter().any(|server| {
        server.name == "remote" && server.command == "https://example.com/mcp" && server.valid
    }));
    assert!(detail.plugins.iter().any(|plugin| {
        plugin.id == "review-plugin"
            && plugin.name == "Review Plugin"
            && plugin.version.as_deref() == Some("1.2.3")
            && plugin.enabled
            && plugin.source.as_deref() == Some("kimi-plugin:moonshot/review-plugin")
    }));
}

#[test]
fn shared_agents_skills_dir_is_scanned_as_own_target() {
    let (_home, svc, _lock) = fresh_service("shared-agents-skills");
    write_skill(
        &svc.home.join(".agents/skills"),
        "shared",
        "shared-skill",
        Some("v1"),
    );
    svc.refresh().unwrap();

    let inventory = svc.list_agent_skill_inventory().unwrap();
    let shared = inventory
        .into_iter()
        .find(|agent| agent.agent_id == "agents")
        .expect(".agents inventory");

    assert!(shared.installed);
    assert_eq!(
        shared.skills_dir,
        Some(svc.home.join(".agents/skills").display().to_string())
    );
    assert_eq!(shared.unmanaged_count, 1);
    assert_eq!(shared.importable_count, 1);
    assert_eq!(
        shared.items[0].path,
        svc.home.join(".agents/skills/shared").display().to_string()
    );
    assert_eq!(
        shared.items[0].reason.as_deref(),
        Some("shared_agents_directory")
    );
}

#[test]
fn shared_agents_skills_dir_is_not_listed_as_a_managed_agent() {
    let (_home, svc, _lock) = fresh_service("shared-agents-not-agent");
    write_skill(
        &svc.home.join(".agents/skills"),
        "shared",
        "shared-skill",
        Some("v1"),
    );
    svc.refresh().unwrap();

    let agents = svc.list_managed_agents().unwrap();

    assert!(!agents.iter().any(|agent| agent.id == "agents"));
    assert!(agents.iter().any(|agent| agent.id == "claude-code"));
}

#[test]
fn qoder_products_are_listed_with_a_shared_skills_directory() {
    let (_home, svc, _lock) = fresh_service("qoder-agents");
    let skills_dir = svc.home.join(".qoder/skills").display().to_string();
    let agents = svc.list_managed_agents().unwrap();

    for (id, name) in [
        ("qoder-desktop", "Qoder Desktop"),
        ("qoder", "Qoder IDE"),
        ("qoder-cli", "Qoder CLI"),
    ] {
        let agent = agents.iter().find(|agent| agent.id == id).unwrap();
        assert_eq!(agent.display_name, name);
        assert_eq!(agent.icon_key, "qoder");
        assert_eq!(agent.skills_dir.as_deref(), Some(skills_dir.as_str()));
    }
}

#[test]
fn custom_agent_metadata_is_listed_and_uses_declared_paths() {
    let (_home, svc, _lock) = fresh_service("custom-agent-metadata");
    let root = svc.home.join(".codefuse/engine/cc");
    let skills_dir = root.join("skills");
    let settings_file = root.join("settings.json");
    let plugin_dir = root.join("plugins/cache");
    write_skill(
        &skills_dir,
        "internal-review",
        "internal-review",
        Some("v1"),
    );
    fs::create_dir_all(&plugin_dir).unwrap();
    fs::write(&settings_file, r#"{"mcpServers":{}}"#).unwrap();
    fs::create_dir_all(svc.home.join(".agentbro")).unwrap();
    fs::write(
        svc.home.join(".agentbro/metadata.json"),
        serde_json::json!({
            "customAgents": [{
                "id": "antcc",
                "displayName": "AntCC",
                "category": "claude-compatible",
                "globalSkillsDir": skills_dir.display().to_string(),
                "iconName": "claude-code",
                "isEnabled": true,
                "configDir": root.display().to_string(),
                "settingsFile": settings_file.display().to_string(),
                "mcpConfig": settings_file.display().to_string(),
                "pluginDir": plugin_dir.display().to_string()
            }]
        })
        .to_string(),
    )
    .unwrap();

    svc.refresh().unwrap();
    let agents = svc.list_managed_agents().unwrap();
    let custom = agents
        .iter()
        .find(|agent| agent.id == "antcc")
        .expect("custom agent is listed");

    assert_eq!(custom.display_name, "AntCC");
    assert_eq!(custom.icon_key, "claude-code");
    assert!(custom.installed);
    assert_eq!(custom.skills_dir, Some(skills_dir.display().to_string()));
    assert_eq!(custom.unmanaged_skill_count, 1);

    let detail = svc.get_agent_detail("antcc").unwrap();
    assert_eq!(
        detail.config_path,
        Some(settings_file.display().to_string())
    );
    assert_eq!(
        detail.mcp_config_path,
        Some(settings_file.display().to_string())
    );
    assert_eq!(detail.plugin_dir, Some(plugin_dir.display().to_string()));
}

#[test]
fn openclaw_scans_configured_workspace_skills() {
    let (_home, svc, _lock) = fresh_service("openclaw-workspace-skills");
    let openclaw_config_dir = svc.home.join(".openclaw");
    fs::create_dir_all(&openclaw_config_dir).unwrap();
    fs::write(
        openclaw_config_dir.join("openclaw.json"),
        r#"{"agents":{"defaults":{"workspace":"~/custom-openclaw-workspace"}}}"#,
    )
    .unwrap();
    let workspace_skills = svc.home.join("custom-openclaw-workspace/skills");
    write_skill(
        &workspace_skills,
        "workspace-one",
        "workspace-one",
        Some("v1"),
    );
    write_skill(
        &workspace_skills.join("content"),
        "nested-one",
        "nested-one",
        Some("v1"),
    );
    write_skill(
        &svc.home.join(".openclaw/skills"),
        "managed-one",
        "managed-one",
        Some("v1"),
    );

    svc.refresh().unwrap();

    let inventory = svc.list_agent_skill_inventory().unwrap();
    let openclaw = inventory
        .into_iter()
        .find(|agent| agent.agent_id == "openclaw")
        .expect("OpenClaw inventory");
    let paths = openclaw
        .items
        .iter()
        .map(|item| item.path.clone())
        .collect::<Vec<_>>();
    let workspace_skill_path = svc
        .home
        .join("custom-openclaw-workspace/skills/workspace-one")
        .display()
        .to_string();
    let managed_skill_path = svc
        .home
        .join(".openclaw/skills/managed-one")
        .display()
        .to_string();
    let nested_skill_path = svc
        .home
        .join("custom-openclaw-workspace/skills/content/nested-one")
        .display()
        .to_string();

    assert!(openclaw.installed);
    assert_eq!(
        openclaw.skills_dir,
        Some(workspace_skills.display().to_string())
    );
    assert!(openclaw.unmanaged_count >= 3);
    assert!(paths.contains(&workspace_skill_path));
    assert!(paths.contains(&managed_skill_path));
    assert!(paths.contains(&nested_skill_path));
}

// ── Snapshot ─────────────────────────────────────────────────────

#[test]
fn snapshot_written_and_read() {
    let (_home, svc, _lock) = fresh_service("snapshot");
    let src = write_skill(&svc.home.join("s"), "rev", "release-checklist", Some("v1"));
    svc.execute_add_center_skill(
        AddCenterSkillInput {
            source_path: src.display().to_string(),
            source_type: "local_folder".to_string(),
            source_uri: None,
            imported_from_agent: None,
            imported_from_path: None,
            multi: None,
            import_mode: None,
        },
        vec![],
    )
    .unwrap();
    let project_root = svc.home.join("workspace/snapshot-project");
    fs::create_dir_all(&project_root).unwrap();
    svc.add_project(project_root.display().to_string()).unwrap();
    let path = crate::skills::v2::snapshot::export_to_file(&svc).unwrap();
    assert!(Path::new(&path).exists());
    let snap = crate::skills::v2::snapshot::export(&svc).unwrap();
    assert_eq!(snap.schema_version, SCHEMA_VERSION);
    assert_eq!(snap.skills.len(), 1);
    assert_eq!(snap.projects.len(), 1);

    let mut previous = serde_json::to_value(snap).unwrap();
    for key in ["packMembers", "packAgentSyncs", "settings"] {
        previous.as_object_mut().unwrap().remove(key);
    }
    let previous: Snapshot = serde_json::from_value(previous).unwrap();
    assert_eq!(previous.skills.len(), 1);
    assert!(previous.pack_members.is_empty());
    assert!(previous.pack_agent_syncs.is_empty());
    assert!(previous.settings.is_none());
}

#[test]
fn snapshot_records_ordered_pack_members_and_committed_agent_syncs() {
    use crate::skills::v2::snapshot;
    use serde_json::{json, Value};

    let (_home, svc, _lock) = fresh_service("snapshot-pack-state");
    add_center_test_skill(&svc, "one", "first");
    add_center_test_skill(&svc, "two", "second");
    svc.update_settings(
        serde_json::from_value(json!({ "autoSyncSkillPacks": false, "startupScan": false }))
            .unwrap(),
    )
    .unwrap();
    let mut pack = UpsertPackInput {
        id: "review-pack".into(),
        name: "Review Pack".into(),
        description: String::new(),
        tags: vec!["review".into()],
        skill_ids: vec!["second".into(), "first".into()],
    };
    svc.upsert_skill_pack(pack.clone()).unwrap();
    let path = snapshot::snapshot_path(&svc).unwrap();
    let read_file = || -> Value { serde_json::from_slice(&fs::read(&path).unwrap()).unwrap() };
    let before_apply = read_file();
    assert_eq!(
        before_apply["packMembers"],
        json!([
            { "pack_id": "review-pack", "skill_id": "second", "sort_order": 0, "required": 1 },
            { "pack_id": "review-pack", "skill_id": "first", "sort_order": 1, "required": 1 }
        ])
    );
    assert_eq!(before_apply["settings"]["autoSyncSkillPacks"], false);
    assert_eq!(before_apply["settings"]["startupScan"], false);

    let application = svc
        .apply_skill_pack("review-pack", vec!["claude-code".into()], "copy".into())
        .unwrap();
    assert!(application.blockers.is_empty());
    let after_apply = read_file();
    let applied = &after_apply["packAgentSyncs"][0];
    assert_eq!(applied["agent_id"], "claude-code");
    assert_eq!(applied["pack_id"], "review-pack");
    assert_eq!(applied["synced_revision"], 1);
    assert_eq!(applied["status"], "synced");
    let claims = after_apply["claims"].as_array().unwrap();
    assert_eq!(claims.len(), 2);
    assert!(claims.iter().all(|claim| claim["pack_id"] == "review-pack"));

    pack.skill_ids.reverse();
    svc.upsert_skill_pack(pack).unwrap();
    let after_edit = read_file();
    assert_eq!(after_edit["packMembers"][0]["skill_id"], "first");
    assert_eq!(after_edit["packs"][0]["revision"], 2);
    assert_eq!(after_edit["packAgentSyncs"][0]["status"], "pending");
    assert_eq!(after_edit["packAgentSyncs"][0]["synced_revision"], 1);

    let live = serde_json::to_value(snapshot::export(&svc).unwrap()).unwrap();
    for key in ["packMembers", "packAgentSyncs", "settings", "claims"] {
        assert_eq!(live[key], after_edit[key]);
    }
}

#[test]
fn snapshot_serializes_publication_while_database_updates_can_continue() {
    use crate::skills::v2::snapshot;
    use std::sync::{mpsc, TryLockError};

    let (_home, svc, _lock) = fresh_service("snapshot-publication-order");
    let project = svc.home.join("workspace/after-older-capture");
    fs::create_dir_all(&project).unwrap();
    let svc = &svc;
    std::thread::scope(|scope| {
        let (captured, on_capture) = mpsc::channel();
        let (publish, on_publish) = mpsc::channel();
        let older = scope.spawn(move || {
            snapshot::export_to_file_with(svc, |path, bytes| {
                let captured_snapshot: Snapshot = serde_json::from_slice(bytes).unwrap();
                assert!(captured_snapshot.projects.is_empty());
                captured.send(()).unwrap();
                on_publish.recv_timeout(Duration::from_secs(5)).unwrap();
                fs::write(path, bytes)
            })
            .unwrap()
        });
        on_capture.recv_timeout(Duration::from_secs(5)).unwrap();
        assert!(matches!(
            svc.snapshot_write_lock.try_lock(),
            Err(TryLockError::WouldBlock)
        ));
        svc.add_project(project.display().to_string()).unwrap();
        let newer = scope.spawn(|| snapshot::export_to_file(svc).unwrap());
        publish.send(()).unwrap();
        assert_eq!(older.join().unwrap(), newer.join().unwrap());
    });

    let file = snapshot::snapshot_path(svc).unwrap();
    let saved: Snapshot = serde_json::from_slice(&fs::read(file).unwrap()).unwrap();
    assert_eq!(saved.projects.len(), 1);
    assert_eq!(saved.projects[0]["name"], "after-older-capture");
}

#[test]
fn snapshot_refresh_preserves_a_readers_open_file() {
    let (_home, svc, _lock) = fresh_service("snapshot-open-reader");
    let path = crate::skills::v2::snapshot::export_to_file(&svc).unwrap();
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        fs::set_permissions(&path, fs::Permissions::from_mode(0o600)).unwrap();
    }
    let original = fs::read(&path).unwrap();
    let mut reader = fs::File::open(&path).unwrap();
    let project = svc.home.join("工作区/snapshot-project");
    fs::create_dir_all(&project).unwrap();
    svc.add_project(project.display().to_string()).unwrap();

    crate::skills::v2::snapshot::export_to_file(&svc).unwrap();

    let mut observed = Vec::new();
    reader.read_to_end(&mut observed).unwrap();
    assert_eq!(observed, original);
    let published: Snapshot = serde_json::from_slice(&fs::read(&path).unwrap()).unwrap();
    assert_eq!(published.projects.len(), 1);
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        assert_eq!(
            fs::metadata(&path).unwrap().permissions().mode() & 0o777,
            0o600
        );
    }
}

#[test]
fn writes_refresh_snapshot_best_effort() {
    let (_home, svc, _lock) = fresh_service("snapshot-auto");
    let src = write_skill(&svc.home.join("s"), "auto", "auto-snapshot", Some("v1"));
    svc.execute_add_center_skill(
        AddCenterSkillInput {
            source_path: src.display().to_string(),
            source_type: "local_folder".to_string(),
            source_uri: None,
            imported_from_agent: None,
            imported_from_path: None,
            multi: None,
            import_mode: None,
        },
        vec![],
    )
    .unwrap();
    let path = crate::skills::v2::snapshot::snapshot_path(&svc).unwrap();
    assert!(path.exists(), "mutating writes refresh the JSON snapshot");
}

// ── Project inventory ────────────────────────────────────────────

#[test]
fn windows_skill_paths_use_the_selected_git_worktree() {
    use super::session_migration::project_activity;
    use crate::platform::process::background_command;
    use crate::skills::installer::TempInstallDir;

    const TEST: &str = "skills::v2::tests::windows_skill_paths_use_the_selected_git_worktree";
    const LINKED_FIXTURE: &str = "AGENTBRO_TEST_PROJECT_LINKED_WORKTREE";

    fn inspect(service: &Service, root: &Path) -> serde_json::Value {
        let project = service
            .add_project(root.to_str().unwrap().to_owned())
            .unwrap();
        serde_json::to_value(
            project_activity::recent(service, &project.summary.id)
                .unwrap()
                .git,
        )
        .unwrap()
    }

    if let Some(linked) = std::env::var_os(LINKED_FIXTURE).map(PathBuf::from) {
        let scratch = linked.parent().unwrap();
        let service =
            Service::new(&scratch.join("child.sqlite"), scratch.join("child-home")).unwrap();
        let context = inspect(&service, &linked.join("subfolder"));
        assert_eq!(context["branch"], "topic");
        assert_eq!(
            Path::new(context["worktree"].as_str().unwrap())
                .canonicalize()
                .unwrap(),
            linked.canonicalize().unwrap()
        );
        return;
    }

    let scratch = TempInstallDir::create_in(&std::env::temp_dir()).unwrap();
    let main = scratch.path().join("Main 项目");
    #[cfg(unix)]
    let linked = scratch.path().join("Linked\n工作区");
    #[cfg(not(unix))]
    let linked = scratch.path().join("Linked 工作区");
    fs::create_dir(&main).unwrap();
    let git = crate::agents::executable::command_path("git");
    let run = |directory: &Path, args: &[&str]| {
        let output = background_command(&git)
            .current_dir(directory)
            .env_remove("GIT_DIR")
            .env_remove("GIT_WORK_TREE")
            .env_remove("GIT_COMMON_DIR")
            .args(["-c", "core.hooksPath=.git/agentbro-test-hooks"])
            .args(args)
            .output()
            .unwrap();
        assert!(
            output.status.success(),
            "git {args:?}: {}",
            String::from_utf8_lossy(&output.stderr)
        );
    };
    run(&main, &["init", "--quiet", "--initial-branch=main"]);
    let service = Service::new(
        &scratch.path().join("project.sqlite"),
        scratch.path().join("home"),
    )
    .unwrap();
    let initial = inspect(&service, &main);
    assert_eq!(initial["branch"], "main");
    assert!(initial["commit"].is_null());
    assert_eq!(
        Path::new(initial["commonDirectory"].as_str().unwrap())
            .canonicalize()
            .unwrap(),
        main.join(".git").canonicalize().unwrap()
    );

    run(
        &main,
        &[
            "-c",
            "user.name=AgentBro Fixture",
            "-c",
            "user.email=fixture@example.invalid",
            "-c",
            "commit.gpgSign=false",
            "commit",
            "--quiet",
            "--allow-empty",
            "-m",
            "Project context fixture",
        ],
    );
    run(
        &main,
        &[
            "worktree",
            "add",
            "--quiet",
            "-b",
            "topic",
            linked.to_str().unwrap(),
        ],
    );
    let child = linked.join("subfolder");
    fs::create_dir(&child).unwrap();
    let primary = inspect(&service, &main);
    let secondary = inspect(&service, &child);
    assert_eq!(secondary["branch"], "topic");
    assert_eq!(secondary["commit"], primary["commit"]);
    assert_eq!(secondary["commonDirectory"], primary["commonDirectory"]);
    assert_eq!(
        Path::new(secondary["worktree"].as_str().unwrap())
            .canonicalize()
            .unwrap(),
        linked.canonicalize().unwrap()
    );

    let output = background_command(std::env::current_exe().unwrap())
        .args(["--exact", TEST])
        .env(LINKED_FIXTURE, &linked)
        .env("GIT_DIR", main.join(".git"))
        .env("GIT_WORK_TREE", &main)
        .env("GIT_COMMON_DIR", main.join(".git"))
        .output()
        .unwrap();
    assert!(
        output.status.success(),
        "{}",
        String::from_utf8_lossy(&output.stdout)
    );

    run(&linked, &["checkout", "--quiet", "--detach"]);
    let detached = inspect(&service, &child);
    assert!(detached["branch"].is_null());
    assert!(detached["commit"]
        .as_str()
        .is_some_and(|value| value.len() >= 40));
    assert_eq!(detached["commit"], primary["commit"]);
}

#[test]
fn project_inventory_scans_codex_and_claude_resources() {
    let (_home, svc, _lock) = fresh_service("project-inventory");
    let root = svc.home.join("workspace/repo");
    write_skill(
        &root.join(".agents/skills"),
        "codex-review",
        "codex-review",
        Some("codex"),
    );
    write_skill(
        &root.join(".claude/skills"),
        "claude-docs",
        "claude-docs",
        Some("claude"),
    );
    fs::create_dir_all(root.join(".codex")).unwrap();
    fs::write(
        root.join(".codex/config.toml"),
        r#"[mcp_servers.context7]
command = "npx"
args = ["-y", "@upstash/context7-mcp"]

[plugins."documents@openai-primary-runtime"]
enabled = true
"#,
    )
    .unwrap();
    fs::write(
        root.join(".mcp.json"),
        serde_json::json!({
            "mcpServers": {
                "filesystem": { "command": "npx", "args": ["-y", "@modelcontextprotocol/server-filesystem"] }
            }
        })
        .to_string(),
    )
    .unwrap();
    fs::write(root.join("AGENTS.md"), "# Repo instructions").unwrap();
    fs::write(root.join(".claude/CLAUDE.md"), "# Claude instructions").unwrap();

    let detail = svc.add_project(root.display().to_string()).unwrap();
    assert_eq!(detail.summary.detected_agent_count, 2);
    assert_eq!(detail.summary.skill_count, 2);
    assert_eq!(detail.summary.mcp_count, 2);
    assert_eq!(detail.summary.plugin_count, 1);
    assert_eq!(detail.summary.instruction_count, 2);

    let codex = detail
        .agents
        .iter()
        .find(|agent| agent.agent_id == "codex")
        .expect("codex project agent");
    assert!(codex.skills.iter().any(|skill| skill.id == "codex-review"));
    assert!(codex
        .mcp_servers
        .iter()
        .any(|server| server.name == "context7" && server.command == "npx"));
    assert!(codex
        .plugins
        .iter()
        .any(|plugin| plugin.id == "documents@openai-primary-runtime" && plugin.enabled));

    let claude = detail
        .agents
        .iter()
        .find(|agent| agent.agent_id == "claude-code")
        .expect("claude project agent");
    assert!(claude.skills.iter().any(|skill| skill.id == "claude-docs"));
    assert!(claude
        .mcp_servers
        .iter()
        .any(|server| server.name == "filesystem"));
}

#[test]
fn diagnosis_local_projects_report_configuration_errors_and_recover_resources() {
    let (_home, svc, _lock) = fresh_service("partial-project-inventory");
    let broken = svc.home.join("workspace/项目 with spaces");
    fs::create_dir_all(broken.join(".codex")).unwrap();
    fs::write(broken.join(".mcp.json"), r#"{"mcpServers":"#).unwrap();
    fs::write(
        broken.join(".codex/config.toml"),
        "[mcp_servers.stdio]\ncommand = \"fixture-command\"\n",
    )
    .unwrap();
    let incomplete = svc.add_project(broken.display().to_string()).unwrap();
    assert_eq!(incomplete.summary.detected_agent_count, 2);
    assert_eq!(incomplete.summary.mcp_count, 1);
    assert_eq!(incomplete.summary.issue_count, 1);
    let claude = incomplete
        .agents
        .iter()
        .find(|agent| agent.agent_id == "claude-code")
        .unwrap();
    assert_eq!(claude.health[0].agent_id.as_deref(), Some("claude-code"));
    assert!(claude.health[0].message.contains(".mcp.json"));

    let complete = svc.home.join("workspace/complete");
    fs::create_dir_all(complete.join(".codex")).unwrap();
    fs::create_dir_all(complete.join(".claude")).unwrap();
    fs::write(
        complete.join(".codex/config.toml"),
        r#"[mcp_servers.http]
url = "https://example.invalid/mcp?token=local-fixture-secret"
http_headers = { Authorization = "Bearer local-fixture-header" }
"#,
    )
    .unwrap();
    fs::write(
        complete.join(".claude/settings.json"),
        r#"{"enabledPlugins":{"review@fixture":true}}"#,
    )
    .unwrap();
    fs::write(
        complete.join(".claude/settings.local.json"),
        r#"{"enabledPlugins":{"review@fixture":false}}"#,
    )
    .unwrap();
    let detail = svc.add_project(complete.display().to_string()).unwrap();
    assert_eq!(detail.summary.issue_count, 0);
    assert_eq!(detail.summary.mcp_count, 1);
    assert_eq!(detail.summary.plugin_count, 1);
    let server = detail
        .agents
        .iter()
        .flat_map(|agent| &agent.mcp_servers)
        .next()
        .unwrap();
    assert_eq!(server.name, "http");
    assert!(server.valid);
    assert_eq!(server.command, "https://example.invalid/mcp");
    let plugin = detail
        .agents
        .iter()
        .flat_map(|agent| &agent.plugins)
        .next()
        .unwrap();
    assert_eq!(plugin.id, "review@fixture");
    assert!(!plugin.enabled);
    let response = serde_json::to_string(&detail).unwrap();
    assert!(!response.contains("local-fixture-secret"));
    assert!(!response.contains("local-fixture-header"));

    fs::write(complete.join(".codex/config.toml"), "[broken").unwrap();
    let partial = svc.scan_project(&detail.summary.id).unwrap();
    assert_eq!(partial.summary.issue_count, 1);
    assert_eq!(partial.summary.mcp_count, 0);
    assert_eq!(partial.summary.plugin_count, 1);
    let codex = partial
        .agents
        .iter()
        .find(|agent| agent.agent_id == "codex")
        .unwrap();
    assert!(codex.health[0]
        .message
        .contains("Invalid project TOML configuration"));

    fs::write(
        broken.join(".mcp.json"),
        "\u{feff}{\"mcpServers\":{\"recovered\":{\"command\":\"fixture-command\",\"args\":[\"--stdio\"]}}}",
    )
    .unwrap();
    let recovered = svc.scan_project(&incomplete.summary.id).unwrap();
    assert_eq!(recovered.summary.id, incomplete.summary.id);
    assert_eq!(recovered.summary.issue_count, 0);
    assert_eq!(recovered.summary.mcp_count, 2);
    assert_eq!(recovered.summary.plugin_count, 0);
    let listing = svc.list_projects().unwrap();
    assert_eq!(listing.len(), 2);
    assert_eq!(
        listing
            .iter()
            .find(|item| item.id == recovered.summary.id)
            .unwrap()
            .mcp_count,
        2
    );
}

#[test]
fn project_inventory_keeps_missing_project_diagnostics() {
    let (_home, svc, _lock) = fresh_service("missing-project-inventory");
    let root = svc.home.join("workspace/repo");
    fs::create_dir_all(&root).unwrap();
    fs::write(root.join("AGENTS.md"), "# Repo instructions").unwrap();
    let added = svc.add_project(root.display().to_string()).unwrap();
    assert_eq!(added.summary.instruction_count, 1);

    fs::rename(&root, root.with_file_name("moved")).unwrap();
    let detail = svc.get_project_detail(&added.summary.id).unwrap();
    assert!(detail.agents.is_empty());
    assert!(detail.instructions.is_empty());
    assert_eq!(detail.summary.instruction_count, 0);
    assert_eq!(detail.summary.issue_count, 1);
    assert_eq!(detail.health.len(), 1);
    assert_eq!(detail.health[0].kind, "project_missing");

    let projects = svc.list_projects().unwrap();
    assert_eq!(projects.len(), 1);
    assert_eq!(projects[0].id, detail.summary.id);
    assert_eq!(projects[0].issue_count, detail.summary.issue_count);
    assert_eq!(
        projects[0].instruction_count,
        detail.summary.instruction_count
    );
}

#[test]
fn project_inventory_scans_kimi_code_resources() {
    let (_home, svc, _lock) = fresh_service("project-kimi-code");
    let root = svc.home.join("workspace/kimi-repo");
    write_skill(
        &root.join(".kimi-code/skills"),
        "review",
        "kimi-project-review",
        Some("v1"),
    );
    fs::create_dir_all(root.join(".kimi-code/agents")).unwrap();
    fs::write(
        root.join(".kimi-code/agents/reviewer.md"),
        "# Project reviewer",
    )
    .unwrap();
    fs::write(
        root.join(".kimi-code/mcp.json"),
        serde_json::json!({
            "mcpServers": {
                "remote": { "type": "sse", "url": "https://example.com/sse" }
            }
        })
        .to_string(),
    )
    .unwrap();

    let detail = svc.add_project(root.display().to_string()).unwrap();
    assert_eq!(detail.summary.detected_agent_count, 1);
    assert_eq!(detail.summary.skill_count, 1);
    assert_eq!(detail.summary.mcp_count, 1);
    let kimi = detail
        .agents
        .iter()
        .find(|agent| agent.agent_id == "kimi")
        .expect("Kimi Code project agent");
    assert!(kimi
        .skills
        .iter()
        .any(|skill| skill.id == "kimi-project-review"));
    assert!(kimi
        .mcp_servers
        .iter()
        .any(|server| server.name == "remote" && server.command == "https://example.com/sse"));
    assert!(kimi
        .config_paths
        .iter()
        .any(|path| path.ends_with(".kimi-code/agents")));
}

#[test]
fn installs_center_skill_to_project_and_rescans() {
    let (_home, svc, _lock) = fresh_service("project-install");
    let source = write_skill(
        &svc.home.join("incoming"),
        "center-alpha",
        "center-alpha",
        Some("center"),
    );
    svc.execute_add_center_skill(
        AddCenterSkillInput {
            source_path: source.display().to_string(),
            source_type: "local_folder".to_string(),
            source_uri: None,
            imported_from_agent: None,
            imported_from_path: None,
            multi: None,
            import_mode: None,
        },
        vec![],
    )
    .unwrap();
    let root = svc.home.join("workspace/install-target");
    fs::create_dir_all(&root).unwrap();
    let project = svc.add_project(root.display().to_string()).unwrap();
    let detail = svc
        .install_center_skills_to_project(
            &project.summary.id,
            &project.summary.root_path,
            "codex",
            vec!["center-alpha".to_string()],
            "copy".to_string(),
        )
        .unwrap();

    let target = root.join(".agents/skills/center-alpha");
    assert!(target.join("SKILL.md").is_file());
    let codex = detail
        .agents
        .iter()
        .find(|agent| agent.agent_id == "codex")
        .expect("codex project agent");
    let skill = codex
        .skills
        .iter()
        .find(|skill| skill.id == "center-alpha")
        .expect("installed skill");
    assert_eq!(skill.status, "centerSynced");

    let kimi_detail = svc
        .install_center_skills_to_project(
            &project.summary.id,
            &project.summary.root_path,
            "kimi",
            vec!["center-alpha".to_string()],
            "copy".to_string(),
        )
        .unwrap();
    let kimi_target = root.join(".kimi-code/skills/center-alpha");
    assert!(kimi_target.join("SKILL.md").is_file());
    assert!(kimi_detail
        .agents
        .iter()
        .find(|agent| agent.agent_id == "kimi")
        .is_some_and(|agent| agent
            .skills
            .iter()
            .any(|skill| skill.id == "center-alpha" && skill.status == "centerSynced")));
}

#[cfg(any(unix, windows))]
fn link_project_skill_directory(target: &Path, link: &Path) {
    #[cfg(unix)]
    std::os::unix::fs::symlink(target, link).unwrap();
    #[cfg(windows)]
    {
        let result = std::process::Command::new("powershell.exe")
            .args([
                "-NoProfile",
                "-NonInteractive",
                "-Command",
                "New-Item -ItemType Junction -Path $env:AGENTBRO_TEST_PROJECT_LINK -Target $env:AGENTBRO_TEST_PROJECT_TARGET -ErrorAction Stop | Out-Null",
            ])
            .env("AGENTBRO_TEST_PROJECT_LINK", link)
            .env("AGENTBRO_TEST_PROJECT_TARGET", target)
            .output()
            .unwrap();
        assert!(
            result.status.success(),
            "{}",
            String::from_utf8_lossy(&result.stderr)
        );
    }
    assert_eq!(link.canonicalize().unwrap(), target.canonicalize().unwrap());
}

#[test]
#[cfg(any(unix, windows))]
fn project_skill_install_rejects_directory_links_outside_the_project() {
    let (_home, svc, _lock) = fresh_service("project-install-outside");
    add_center_test_skill(&svc, "source", "review");
    let workspace = svc.home.join("workspace");
    for (name, link, misplaced_dir) in [
        ("config-link", ".agents", "skills"),
        ("skills-link", ".agents/skills", "review"),
    ] {
        let root = workspace.join(name);
        let outside = workspace.join(format!("{name} 项目"));
        let link = root.join(link);
        fs::create_dir_all(link.parent().unwrap()).unwrap();
        fs::create_dir_all(&outside).unwrap();
        fs::write(outside.join("keep.txt"), "existing project data").unwrap();
        let project = svc.add_project(root.display().to_string()).unwrap();
        link_project_skill_directory(&outside, &link);

        let result = svc.install_center_skills_to_project(
            &project.summary.id,
            &project.summary.root_path,
            "codex",
            vec!["review".to_string()],
            "copy".to_string(),
        );

        assert!(!outside.join(misplaced_dir).exists());
        assert_eq!(fs::read_dir(&outside).unwrap().count(), 1);
        assert_eq!(
            fs::read_to_string(outside.join("keep.txt")).unwrap(),
            "existing project data"
        );
        assert!(result.unwrap_err().contains("outside the project"));
    }
}

#[test]
#[cfg(any(unix, windows))]
fn project_skill_install_keeps_internal_directory_links_and_existing_contents() {
    let (_home, svc, _lock) = fresh_service("project-install-inside");
    add_center_test_skill(&svc, "source", "review");
    let root = svc.home.join("workspace/repo");
    let config = root.join("shared config");
    let skills = root.join("shared skills");
    fs::create_dir_all(&config).unwrap();
    fs::create_dir_all(&skills).unwrap();
    link_project_skill_directory(&config, &root.join(".agents"));
    link_project_skill_directory(&skills, &config.join("skills"));
    let project = svc.add_project(root.display().to_string()).unwrap();
    let install = |mode: &str| {
        svc.install_center_skills_to_project(
            &project.summary.id,
            &project.summary.root_path,
            "codex",
            vec!["review".to_string()],
            mode.to_string(),
        )
    };

    install("link").unwrap();
    let target = skills.join("review");
    assert!(target.join("SKILL.md").is_file());
    #[cfg(unix)]
    assert!(target.is_symlink());
    #[cfg(windows)]
    assert!(!target.is_symlink());
    install("copy").unwrap();
    fsutil::remove_path(&target).unwrap();
    install("copy").unwrap();
    fs::write(target.join("reference.md"), "local edits").unwrap();

    assert!(install("copy")
        .unwrap_err()
        .contains("already exists and differs"));
    assert_eq!(
        fs::read_to_string(target.join("reference.md")).unwrap(),
        "local edits"
    );
    assert_eq!(fs::read_dir(&skills).unwrap().count(), 1);
}

#[test]
#[cfg(any(unix, windows))]
fn project_skill_install_cleans_up_after_copy_failure() {
    let (_home, svc, _lock) = fresh_service("project-install-copy-failure");
    let center = add_center_test_skill(&svc, "source", "review");
    let reference = center.join("reference.md");
    let root = svc.home.join("workspace/repo");
    fs::create_dir_all(&root).unwrap();
    let project = svc.add_project(root.display().to_string()).unwrap();
    let install = || {
        svc.install_center_skills_to_project(
            &project.summary.id,
            &project.summary.root_path,
            "codex",
            vec!["review".to_string()],
            "copy".to_string(),
        )
    };
    #[cfg(unix)]
    let result = {
        use std::os::unix::fs::PermissionsExt;
        let permissions = fs::metadata(&reference).unwrap().permissions();
        fs::set_permissions(&reference, fs::Permissions::from_mode(0)).unwrap();
        let result = install();
        fs::set_permissions(&reference, permissions).unwrap();
        result
    };
    #[cfg(windows)]
    let result = {
        use std::os::windows::fs::OpenOptionsExt;
        let _exclusive = fs::OpenOptions::new()
            .read(true)
            .share_mode(0)
            .open(&reference)
            .unwrap();
        install()
    };

    assert!(result.is_err());
    let skills = root.join(".agents/skills");
    assert_eq!(fs::read_dir(&skills).unwrap().count(), 0);
    install().unwrap();
    assert!(skills.join("review/SKILL.md").is_file());
}

// ── Settings ─────────────────────────────────────────────────────

#[test]
fn settings_round_trip() {
    let (_home, svc, _lock) = fresh_service("settings");
    assert!(svc
        .settings()
        .unwrap()
        .center_path
        .ends_with(".agentbro/skills"));
    let updated = svc
        .update_settings(SettingsUpdate {
            center_path: None,
            sqlite_path: None,
            default_distribute_mode: Some("copy".to_string()),
            link_fail_policy: Some("copy".to_string()),
            startup_scan: Some(false),
            show_unmanaged: None,
            auto_sync_skill_packs: None,
        })
        .unwrap();
    assert_eq!(updated.default_distribute_mode, "copy");
    assert_eq!(updated.link_fail_policy, "copy");
    assert!(!updated.startup_scan);

    let requested_center = svc.home.join("custom-center");
    let unchanged = svc
        .update_settings(SettingsUpdate {
            center_path: Some(requested_center.display().to_string()),
            sqlite_path: None,
            default_distribute_mode: None,
            link_fail_policy: None,
            startup_scan: None,
            show_unmanaged: None,
            auto_sync_skill_packs: None,
        })
        .unwrap();
    assert_eq!(
        unchanged.center_path,
        svc.home.join(".agentbro/skills").display().to_string()
    );
}

#[test]
fn settings_migrate_existing_custom_center_into_fixed_agentbro_center() {
    let (_home, svc, _lock) = fresh_service("settings-center-migration");
    let custom_center = svc.home.join("custom-center");
    let source = write_skill(
        &custom_center,
        "legacy-skill",
        "legacy-skill",
        Some("legacy"),
    );
    let mut stored = serde_json::to_value(svc.settings().unwrap()).unwrap();
    stored["centerPath"] = serde_json::Value::String(custom_center.display().to_string());
    svc.db
        .with_conn(|connection| db::save_settings_json(connection, &stored))
        .unwrap();

    let migrated = svc.settings().unwrap();

    assert_eq!(
        migrated.center_path,
        svc.home.join(".agentbro/skills").display().to_string()
    );
    assert!(svc
        .home
        .join(".agentbro/skills/legacy-skill/SKILL.md")
        .is_file());
    assert!(source.join("SKILL.md").is_file());
}

#[test]
#[ignore]
fn real_smoke_against_actual_home() {
    // Uses the REAL home (no TempHome) — mirrors exactly what the app does.
    let home = fsutil::home();
    let sqlite = fsutil::default_sqlite_path();
    eprintln!("HOME={:?} sqlite={:?}", home, sqlite);
    let svc = Service::new(&sqlite, home.clone());
    let svc = match svc {
        Ok(s) => s,
        Err(e) => {
            eprintln!("Service::new FAILED: {e}");
            panic!("{e}")
        }
    };
    if let Err(e) = svc.init() {
        eprintln!("init FAILED: {e}");
        panic!("{e}")
    }
    match svc.overview() {
        Ok(o) => eprintln!(
            "overview OK: {} skills, {} agents, {} packs",
            o.skills.len(),
            o.agents.len(),
            o.packs.len()
        ),
        Err(e) => {
            eprintln!("overview FAILED: {e}");
            panic!("{e}")
        }
    }
    // also try get_agent_detail for the first agent
    if let Ok(o) = svc.overview() {
        if let Some(a) = o.agents.first() {
            match svc.get_agent_detail(&a.id) {
                Ok(d) => eprintln!("agent detail {} OK: {} skills", a.id, d.skills.len()),
                Err(e) => eprintln!("agent detail {} FAILED: {e}", a.id),
            }
        }
    }
}

#[test]
fn skill_source_update_lists_the_regular_files_it_will_change() {
    use super::service::SkillSourceFiles;
    use SkillSourceFileChangeKind::{Added, Modified, Removed};

    let temporary =
        crate::skills::installer::TempInstallDir::create_in(&std::env::temp_dir()).unwrap();
    let installed = temporary.path().join("installed");
    let latest = temporary.path().join("latest");
    for root in [&installed, &latest] {
        fs::create_dir_all(root.join("nested")).unwrap();
        fs::create_dir_all(root.join(".git")).unwrap();
        fs::write(root.join("same.bin"), [0_u8, 255]).unwrap();
    }
    fs::write(installed.join("SKILL.md"), "customized").unwrap();
    fs::write(latest.join("SKILL.md"), "upstream").unwrap();
    fs::write(installed.join("old.md"), "gone").unwrap();
    fs::write(latest.join("nested/例.md"), "new").unwrap();
    fs::write(latest.join(".git/config"), "Git metadata").unwrap();
    fs::write(installed.join("cache.tmp"), "ignored by the copy").unwrap();
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;

        fs::write(installed.join("tool.sh"), "same script").unwrap();
        fs::write(latest.join("tool.sh"), "same script").unwrap();
        fs::set_permissions(installed.join("tool.sh"), fs::Permissions::from_mode(0o644)).unwrap();
        fs::set_permissions(latest.join("tool.sh"), fs::Permissions::from_mode(0o755)).unwrap();
        std::os::unix::fs::symlink(installed.join("old.md"), latest.join("ignored-link")).unwrap();
    }
    let installed = SkillSourceFiles::read(&installed).unwrap();
    let latest = SkillSourceFiles::read(&latest).unwrap();
    let changes = installed.changes(&latest);
    let expected = [
        ("SKILL.md", Modified),
        ("nested/例.md", Added),
        ("old.md", Removed),
        #[cfg(unix)]
        ("tool.sh", Modified),
    ];
    assert_eq!(
        changes
            .iter()
            .map(|file| (file.path.as_str(), file.kind))
            .collect::<Vec<_>>(),
        expected
    );
    assert_ne!(installed.hash(), latest.hash());
}

#[test]
fn checked_skill_source_update_preserves_the_installed_id_and_guards_local_edits() {
    let (_home, svc, _lock) = fresh_service("checked-source-update");
    let source = write_skill(&svc.home, "first", "toolkit", Some("original"));
    let installed_ref = "1".repeat(40);
    let latest_ref = "2".repeat(40);
    let source_uri = "github:example/skills/toolkit".to_string();
    svc.execute_add_center_skill_with_commit(
        AddCenterSkillInput {
            source_path: source.display().to_string(),
            source_type: "github".to_string(),
            source_uri: Some(source_uri.clone()),
            imported_from_agent: None,
            imported_from_path: None,
            multi: None,
            import_mode: Some("copy".to_string()),
        },
        vec![AddCenterSkillDecision {
            skill_id: "toolkit".to_string(),
            resolution: "create".to_string(),
            proposed_skill_id: Some("my-toolkit".to_string()),
        }],
        Some(&installed_ref),
    )
    .unwrap();

    let dir = svc.center_path().unwrap().join("my-toolkit");
    let notes = dir.join("reference.md");
    let mut check = SkillSourceUpdateCheck {
        source_uri,
        installed_ref: Some(installed_ref),
        latest_ref: latest_ref.clone(),
        current_hash: super::service::SkillSourceFiles::read(&dir).unwrap().hash(),
        update_available: true,
        file_changes: Vec::new(),
    };
    let upstream = write_skill(&svc.home, "next", "new-toolkit-name", Some("updated"));
    assert!(svc
        .install_checked_git_skill("my-toolkit", &check, &upstream, &"3".repeat(40))
        .is_err());
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;

        let permissions = notes.metadata().unwrap().permissions();
        fs::set_permissions(
            &notes,
            fs::Permissions::from_mode(permissions.mode() ^ 0o100),
        )
        .unwrap();
        assert!(svc
            .install_checked_git_skill("my-toolkit", &check, &upstream, &latest_ref)
            .is_err());
        fs::set_permissions(&notes, permissions).unwrap();
    }
    fs::write(&notes, "local edits").unwrap();
    assert!(svc
        .install_checked_git_skill("my-toolkit", &check, &upstream, &latest_ref)
        .is_err());
    assert_eq!(fs::read_to_string(&notes).unwrap(), "local edits");
    check.current_hash = super::service::SkillSourceFiles::read(&dir).unwrap().hash();
    let detail = svc
        .install_checked_git_skill("my-toolkit", &check, &upstream, &latest_ref)
        .unwrap();
    assert_eq!(detail.summary.id, "my-toolkit");
    assert_eq!(detail.summary.name, "new-toolkit-name");
    assert_eq!(
        detail.source.unwrap().source_ref.as_deref(),
        Some(latest_ref.as_str())
    );
    assert_eq!(fs::read_to_string(notes).unwrap(), "updated");
    assert_eq!(svc.list_center_skills().unwrap().len(), 1);
}

#[test]
fn add_center_skill_from_zip() {
    let (_home, svc, _lock) = fresh_service("zip");
    let other_import =
        crate::skills::installer::TempInstallDir::create_in(&std::env::temp_dir()).unwrap();
    let other_skill = other_import.path().join("SKILL.md");
    std::fs::write(&other_skill, "other import").unwrap();
    let zip_path = svc.home.join("zip-skill.zip");
    let file = std::fs::File::create(&zip_path).unwrap();
    let mut zip = zip::ZipWriter::new(file);
    let opts = zip::write::SimpleFileOptions::default();
    zip.start_file("zip-skill/SKILL.md", opts).unwrap();
    zip.write_all(b"---\nname: zip-skill\ndescription: zipped\n---\n# zip")
        .unwrap();
    zip.start_file("zip-skill/reference.md", opts).unwrap();
    zip.write_all(b"payload").unwrap();
    zip.finish().unwrap();

    let preview = svc
        .preview_add_center_skill(AddCenterSkillInput {
            source_path: zip_path.display().to_string(),
            source_type: "archive".to_string(),
            source_uri: None,
            imported_from_agent: None,
            imported_from_path: None,
            multi: None,
            import_mode: None,
        })
        .unwrap();
    assert_eq!(preview.candidates.len(), 1);
    assert_eq!(preview.candidates[0].skill_id, "zip-skill");
    assert!(!Path::new(&preview.candidates[0].source_dir).exists());
    assert!(other_skill.is_file());
    let r = svc
        .execute_add_center_skill(
            AddCenterSkillInput {
                source_path: zip_path.display().to_string(),
                source_type: "archive".to_string(),
                source_uri: None,
                imported_from_agent: None,
                imported_from_path: None,
                multi: None,
                import_mode: None,
            },
            vec![],
        )
        .unwrap();
    assert_eq!(r.skill_ids, vec!["zip-skill".to_string()]);
    assert_eq!(
        std::fs::read_to_string(svc.center_path().unwrap().join("zip-skill/reference.md")).unwrap(),
        "payload"
    );
    assert!(zip_path.is_file());
    assert!(other_skill.is_file());
}

#[test]
fn add_center_skill_from_public_download_links() {
    use std::io::{BufRead, BufReader, Cursor};
    use std::net::TcpListener;

    let (_home, svc, _lock) = fresh_service("public-download");
    let markdown = b"---\nname: remote-markdown\ndescription: Markdown fixture\n---\n# Markdown\n";
    let mut zip = zip::ZipWriter::new(Cursor::new(Vec::new()));
    zip.start_file("archive/SKILL.md", zip::write::SimpleFileOptions::default())
        .unwrap();
    zip.write_all(b"---\nname: remote-zip\ndescription: ZIP fixture\n---\n# Zip\n")
        .unwrap();
    let archive = zip.finish().unwrap().into_inner();
    let mut linked_zip = zip::ZipWriter::new(Cursor::new(Vec::new()));
    let options = zip::write::SimpleFileOptions::default();
    linked_zip.start_file("archive/SKILL.md", options).unwrap();
    linked_zip.write_all(markdown).unwrap();
    linked_zip
        .add_symlink("archive/guide.md", "SKILL.md", options)
        .unwrap();
    let linked_archive = linked_zip.finish().unwrap().into_inner();

    for (target, payload, expected_id) in [
        (
            "/skill.MD?download=1",
            markdown.to_vec(),
            Some("remote-markdown"),
        ),
        ("/skill.ZIP?download=1", archive, Some("remote-zip")),
        ("/linked.zip", linked_archive, None),
    ] {
        let listener = TcpListener::bind(("127.0.0.1", 0)).unwrap();
        let url = format!("http://{}{target}", listener.local_addr().unwrap());
        listener.set_nonblocking(true).unwrap();
        let server = std::thread::spawn(move || {
            let deadline = std::time::Instant::now() + Duration::from_secs(5);
            let mut stream = loop {
                match listener.accept() {
                    Ok((stream, _)) => break stream,
                    Err(error)
                        if error.kind() == std::io::ErrorKind::WouldBlock
                            && std::time::Instant::now() < deadline =>
                    {
                        std::thread::sleep(Duration::from_millis(10));
                    }
                    Err(error) => panic!("The Skill download did not reach the fixture: {error}"),
                }
            };
            stream.set_nonblocking(false).unwrap();
            stream
                .set_read_timeout(Some(Duration::from_secs(5)))
                .unwrap();
            let mut headers = BufReader::new(&stream).lines();
            let request = headers.next().unwrap().unwrap();
            assert!(request.starts_with(&format!("GET {target} ")));
            for header in headers
                .map(Result::unwrap)
                .take_while(|line| !line.is_empty())
            {
                assert!(!header.to_ascii_lowercase().starts_with("authorization:"));
            }
            write!(
                stream,
                "HTTP/1.1 200 OK\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
                payload.len()
            )
            .unwrap();
            stream.write_all(&payload).unwrap();
        });

        let installed = svc.execute_add_center_skill(
            AddCenterSkillInput {
                source_uri: Some(url.clone()),
                source_path: url.clone(),
                source_type: "url".to_string(),
                imported_from_agent: None,
                imported_from_path: None,
                multi: None,
                import_mode: Some("copy".to_string()),
            },
            vec![],
        );
        server.join().unwrap();

        let Some(expected_id) = expected_id else {
            assert!(installed
                .unwrap_err()
                .contains("regular files and directories"));
            continue;
        };
        assert_eq!(installed.unwrap().skill_ids, [expected_id]);
        let detail = svc.get_skill_detail(expected_id).unwrap();
        assert_eq!(
            detail.source.unwrap().source_uri.as_deref(),
            Some(url.as_str())
        );
        assert!(Path::new(&detail.summary.center_path)
            .join("SKILL.md")
            .is_file());
    }
}
