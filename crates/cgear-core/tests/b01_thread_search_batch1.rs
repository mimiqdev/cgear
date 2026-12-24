use std::path::PathBuf;
use std::time::{SystemTime, UNIX_EPOCH};

use cgear_contracts::{
    Actor, CreationSource, InteractionMode, IsoDateTime, ModelSelection, ProjectId, ProjectShell,
    ProviderInstanceId, RuntimeMode, ThreadId, ThreadLineage, ThreadShell, ThreadStatus, TurnItem,
    TurnItemId,
};
use cgear_core::{Database, ProjectionStore};
use rusqlite::params;

struct TempDbDir {
    path: PathBuf,
}

impl TempDbDir {
    fn new(tag: &str) -> Self {
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .expect("clock")
            .as_nanos();
        let path = std::env::temp_dir().join(format!(
            "cgear-b01-{tag}-{}-{nanos}",
            std::process::id()
        ));
        std::fs::create_dir_all(&path).expect("create temp dir");
        Self { path }
    }

    fn db_path(&self) -> PathBuf {
        self.path.join("search.db")
    }
}

impl Drop for TempDbDir {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.path);
    }
}

fn make_project(id: &str, ts: &str, archived_at: Option<&str>) -> ProjectShell {
    ProjectShell {
        id: ProjectId::new(id),
        title: format!("Project {id}"),
        workspace_root: format!("/tmp/{id}"),
        default_model_selection: None,
        created_at: IsoDateTime::new(ts),
        updated_at: IsoDateTime::new(ts),
        archived_at: archived_at.map(IsoDateTime::new),
    }
}

fn make_thread(
    id: &str,
    project_id: &str,
    title: &str,
    updated_at: &str,
    archived_at: Option<&str>,
) -> ThreadShell {
    let tid = ThreadId::new(id);
    ThreadShell {
        id: tid.clone(),
        project_id: ProjectId::new(project_id),
        title: title.to_owned(),
        created_by: Actor::User,
        creation_source: CreationSource::Client,
        provider_instance_id: ProviderInstanceId::new("pi"),
        model_selection: ModelSelection {
            instance_id: ProviderInstanceId::new("pi"),
            model: "test-model".to_owned(),
            options: Vec::new(),
        },
        runtime_mode: RuntimeMode::ApprovalRequired,
        interaction_mode: InteractionMode::Default,
        lineage: ThreadLineage::root(tid),
        status: ThreadStatus::Idle,
        active_run_id: None,
        latest_run_id: None,
        active_provider_thread_id: None,
        pending_request_count: 0,
        item_count: 0,
        last_error: None,
        latest_message_preview: None,
        created_at: IsoDateTime::new(updated_at),
        updated_at: IsoDateTime::new(updated_at),
        archived_at: archived_at.map(IsoDateTime::new),
        pinned_at: None,
        settled_override: None,
        settled_at: None,
        unsettled_at: None,
        workspace: None,
        link_origin: None,
        handoff: None,
        goal: None,
        queue_held: false,
    }
}

fn user_msg(
    id: &str,
    thread_id: &str,
    text: &str,
    ts: &str,
    created_by: Actor,
    creation_source: CreationSource,
) -> TurnItem {
    TurnItem::UserMessage {
        id: TurnItemId::new(id),
        thread_id: ThreadId::new(thread_id),
        run_id: None,
        created_by,
        creation_source,
        notification: None,
        sender_thread_id: None,
        text: text.to_owned(),
        attachments: Vec::new(),
        created_at: IsoDateTime::new(ts),
    }
}

fn assistant_msg(id: &str, thread_id: &str, text: &str, ts: &str) -> TurnItem {
    TurnItem::AssistantMessage {
        id: TurnItemId::new(id),
        thread_id: ThreadId::new(thread_id),
        run_id: None,
        text: text.to_owned(),
        streaming: false,
        created_at: IsoDateTime::new(ts),
        updated_at: IsoDateTime::new(ts),
    }
}

#[test]
fn ranking_orders_exact_title_phrase_near_whole_prefix_and_midword() {
    let mut db = Database::open_in_memory().expect("db");
    db.transaction(|tx| {
        ProjectionStore::upsert_project(
            tx,
            &make_project("p1", "2026-01-01T00:00:00Z", None),
        )?;

        // Single-word ranking: exact title (with message hit) > whole word > prefix > mid-word.
        ProjectionStore::upsert_thread(
            tx,
            &make_thread("exact_title", "p1", "Deploy", "2026-01-01T00:00:00Z", None),
        )?;
        ProjectionStore::upsert_turn_item(
            tx,
            &assistant_msg(
                "et_m1",
                "exact_title",
                "Please deploy the release artifact now",
                "2026-01-01T00:01:00Z",
            ),
        )?;

        ProjectionStore::upsert_thread(
            tx,
            &make_thread("whole", "p1", "Release notes", "2026-01-02T00:00:00Z", None),
        )?;
        ProjectionStore::upsert_turn_item(
            tx,
            &assistant_msg("w_m1", "whole", "Run deploy step", "2026-01-02T00:00:00Z"),
        )?;

        ProjectionStore::upsert_thread(
            tx,
            &make_thread("prefix", "p1", "Ops check", "2026-01-03T00:00:00Z", None),
        )?;
        ProjectionStore::upsert_turn_item(
            tx,
            &assistant_msg(
                "p_m1",
                "prefix",
                "Review deployment logs",
                "2026-01-03T00:00:00Z",
            ),
        )?;

        ProjectionStore::upsert_thread(
            tx,
            &make_thread("midword", "p1", "Cleanup", "2026-01-04T00:00:00Z", None),
        )?;
        ProjectionStore::upsert_turn_item(
            tx,
            &assistant_msg(
                "mw_m1",
                "midword",
                "We should redeploy later",
                "2026-01-04T00:00:00Z",
            ),
        )?;

        // Multi-word ranking: exact phrase > near tokens > far tokens.
        ProjectionStore::upsert_thread(
            tx,
            &make_thread("phrase", "p1", "Bug A", "2026-01-01T00:00:00Z", None),
        )?;
        ProjectionStore::upsert_turn_item(
            tx,
            &assistant_msg(
                "ph_m1",
                "phrase",
                "Fixed a subtle memory leak in the cache",
                "2026-01-01T00:00:00Z",
            ),
        )?;

        ProjectionStore::upsert_thread(
            tx,
            &make_thread("near", "p1", "Bug B", "2026-01-03T00:00:00Z", None),
        )?;
        ProjectionStore::upsert_turn_item(
            tx,
            &assistant_msg(
                "nr_m1",
                "near",
                "The memory buffer grew before the leak triggered",
                "2026-01-03T00:00:00Z",
            ),
        )?;

        ProjectionStore::upsert_thread(
            tx,
            &make_thread("far", "p1", "Bug C", "2026-01-05T00:00:00Z", None),
        )?;
        let spacer = " fillerword".repeat(25);
        ProjectionStore::upsert_turn_item(
            tx,
            &assistant_msg(
                "fr_m1",
                "far",
                &format!("memory usage spiked{spacer} then we spotted a leak"),
                "2026-01-05T00:00:00Z",
            ),
        )?;

        Ok::<_, anyhow::Error>(())
    })
    .expect("commit");

    let deploy = ProjectionStore::search_threads(db.connection(), "deploy", None, 20)
        .expect("deploy search");
    let deploy_ids: Vec<&str> = deploy.hits.iter().map(|h| h.thread_id.as_str()).collect();
    assert_eq!(deploy_ids, vec!["exact_title", "whole", "prefix", "midword"]);
    // Exact title rank boost still preserves item_id so the UI can jump to the matching message.
    assert_eq!(
        deploy.hits[0].item_id.as_ref().map(TurnItemId::as_str),
        Some("et_m1")
    );

    let mem = ProjectionStore::search_threads(db.connection(), "memory leak", None, 20)
        .expect("multi-word search");
    let mem_ids: Vec<&str> = mem.hits.iter().map(|h| h.thread_id.as_str()).collect();
    assert_eq!(mem_ids, vec!["phrase", "near", "far"]);
}

#[test]
fn ranking_boosts_frequency_and_human_user_messages_and_upgrades_per_thread_quality() {
    let mut db = Database::open_in_memory().expect("db");
    db.transaction(|tx| {
        ProjectionStore::upsert_project(
            tx,
            &make_project("p1", "2026-01-01T00:00:00Z", None),
        )?;

        // Same timestamp & whole-word quality: human user > automated user / assistant.
        ProjectionStore::upsert_thread(
            tx,
            &make_thread("human_user", "p1", "Thread H", "2026-01-02T00:00:00Z", None),
        )?;
        ProjectionStore::upsert_turn_item(
            tx,
            &user_msg(
                "hu_1",
                "human_user",
                "Please audit tokenbucket limits",
                "2026-01-02T00:00:00Z",
                Actor::User,
                CreationSource::Client,
            ),
        )?;

        ProjectionStore::upsert_thread(
            tx,
            &make_thread("auto_notice", "p1", "Thread A", "2026-01-03T00:00:00Z", None),
        )?;
        ProjectionStore::upsert_turn_item(
            tx,
            &user_msg(
                "an_1",
                "auto_notice",
                "Automated notice about tokenbucket",
                "2026-01-03T00:00:00Z",
                Actor::Agent,
                CreationSource::Server,
            ),
        )?;

        ProjectionStore::upsert_thread(
            tx,
            &make_thread("freq_thread", "p1", "Thread F", "2026-01-01T00:00:00Z", None),
        )?;
        for idx in 1..=4 {
            ProjectionStore::upsert_turn_item(
                tx,
                &assistant_msg(
                    &format!("f_{idx}"),
                    "freq_thread",
                    &format!("tokenbucket check #{idx}"),
                    &format!("2026-01-01T00:0{idx}:00Z"),
                ),
            )?;
        }

        // Thread with newer weak mid-word hit AND older strong whole-word hit:
        // strong older hit must replace weak newer hit as the displayed item_id/snippet.
        ProjectionStore::upsert_thread(
            tx,
            &make_thread("quality_win", "p1", "Thread Q", "2026-01-05T00:00:00Z", None),
        )?;
        ProjectionStore::upsert_turn_item(
            tx,
            &assistant_msg(
                "q_old_whole",
                "quality_win",
                "Check the widget API carefully",
                "2026-01-01T00:00:00Z",
            ),
        )?;
        ProjectionStore::upsert_turn_item(
            tx,
            &assistant_msg(
                "q_new_mid",
                "quality_win",
                "Check the subwidgetbox wrapper",
                "2026-01-05T00:00:00Z",
            ),
        )?;
        ProjectionStore::upsert_thread(
            tx,
            &make_thread("weak_spam", "p1", "Thread W", "2026-01-04T00:00:00Z", None),
        )?;
        for idx in 1..=5 {
            ProjectionStore::upsert_turn_item(
                tx,
                &assistant_msg(
                    &format!("ws_{idx}"),
                    "weak_spam",
                    &format!("subwidgetbox #{idx}"),
                    &format!("2026-01-04T00:0{idx}:00Z"),
                ),
            )?;
        }

        // Equal-quality hits within a thread keep the latest message.
        ProjectionStore::upsert_turn_item(
            tx,
            &assistant_msg(
                "q_mid_whole",
                "quality_win",
                "Updated widget documentation",
                "2026-01-03T00:00:00Z",
            ),
        )?;

        Ok::<_, anyhow::Error>(())
    })
    .expect("commit");

    let tb = ProjectionStore::search_threads(db.connection(), "tokenbucket", None, 20)
        .expect("tokenbucket");
    let tb_ids: Vec<&str> = tb.hits.iter().map(|h| h.thread_id.as_str()).collect();
    // Human user (weight 2.0 * 1.35 = 2.70) beats freq_thread (weight 2.585 * 1.0 = 2.585)?
    // Wait: log2(1+4) = 2.322 -> weight 3.322 > 2.70! So freq_thread > human_user > auto_notice.
    assert_eq!(tb_ids, vec!["freq_thread", "human_user", "auto_notice"]);

    let widget = ProjectionStore::search_threads(db.connection(), "widget", None, 20)
        .expect("widget");
    assert_eq!(widget.hits.len(), 2);
    assert_eq!(widget.hits[0].thread_id.as_str(), "quality_win");
    assert_eq!(
        widget.hits[0].item_id.as_ref().map(TurnItemId::as_str),
        Some("q_mid_whole")
    );
    assert_eq!(widget.hits[1].thread_id.as_str(), "weak_spam");
}

#[test]
fn archived_projects_and_threads_are_excluded_for_both_messages_and_titles() {
    let mut db = Database::open_in_memory().expect("db");
    db.transaction(|tx| {
        ProjectionStore::upsert_project(
            tx,
            &make_project("active_p", "2026-01-01T00:00:00Z", None),
        )?;
        ProjectionStore::upsert_project(
            tx,
            &make_project("archived_p", "2026-01-01T00:00:00Z", Some("2026-01-02T00:00:00Z")),
        )?;

        ProjectionStore::upsert_thread(
            tx,
            &make_thread("visible_msg", "active_p", "Chat", "2026-01-02T00:00:00Z", None),
        )?;
        ProjectionStore::upsert_turn_item(
            tx,
            &assistant_msg("vm_1", "visible_msg", "obsidian token", "2026-01-02T00:00:00Z"),
        )?;

        ProjectionStore::upsert_thread(
            tx,
            &make_thread(
                "visible_title",
                "active_p",
                "Obsidian roadmap",
                "2026-01-01T00:00:00Z",
                None,
            ),
        )?;

        ProjectionStore::upsert_thread(
            tx,
            &make_thread(
                "archived_thread",
                "active_p",
                "Obsidian archived thread",
                "2026-01-05T00:00:00Z",
                Some("2026-01-05T00:00:00Z"),
            ),
        )?;
        ProjectionStore::upsert_turn_item(
            tx,
            &assistant_msg(
                "at_1",
                "archived_thread",
                "obsidian secret in archived thread",
                "2026-01-05T00:00:00Z",
            ),
        )?;

        // Unarchived thread inside an archived project must still be excluded.
        ProjectionStore::upsert_thread(
            tx,
            &make_thread(
                "in_archived_project",
                "archived_p",
                "Obsidian in archived project",
                "2026-01-06T00:00:00Z",
                None,
            ),
        )?;
        ProjectionStore::upsert_turn_item(
            tx,
            &assistant_msg(
                "iap_1",
                "in_archived_project",
                "obsidian inside archived project",
                "2026-01-06T00:00:00Z",
            ),
        )?;

        Ok::<_, anyhow::Error>(())
    })
    .expect("commit");

    let all = ProjectionStore::search_threads(db.connection(), "obsidian", None, 20)
        .expect("obsidian");
    let ids: Vec<&str> = all.hits.iter().map(|h| h.thread_id.as_str()).collect();
    assert_eq!(ids, vec!["visible_msg", "visible_title"]);

    let in_archived =
        ProjectionStore::search_threads(db.connection(), "obsidian", Some("archived_p"), 20)
            .expect("archived project scope");
    assert!(in_archived.hits.is_empty());

    let blank_filter =
        ProjectionStore::search_threads(db.connection(), "obsidian", Some("   "), 20)
            .expect("blank filter");
    assert_eq!(blank_filter.hits.len(), 2);
}

#[test]
fn unicode_folding_exact_quotes_hex_filter_and_grapheme_safe_snippets() {
    let mut db = Database::open_in_memory().expect("db");
    db.transaction(|tx| {
        ProjectionStore::upsert_project(
            tx,
            &make_project("p1", "2026-01-01T00:00:00Z", None),
        )?;

        // Precomposed, decomposed, and ASCII accent folding.
        ProjectionStore::upsert_thread(
            tx,
            &make_thread("accent_pre", "p1", "Notes", "2026-01-01T00:00:00Z", None),
        )?;
        ProjectionStore::upsert_turn_item(
            tx,
            &assistant_msg("ap_1", "accent_pre", "Meet at the Café today", "2026-01-01T00:00:00Z"),
        )?;
        ProjectionStore::upsert_thread(
            tx,
            &make_thread("accent_dec", "p1", "Notes", "2026-01-02T00:00:00Z", None),
        )?;
        ProjectionStore::upsert_turn_item(
            tx,
            &assistant_msg(
                "ad_1",
                "accent_dec",
                "Meet at the cafe\u{0301} tomorrow",
                "2026-01-02T00:00:00Z",
            ),
        )?;
        ProjectionStore::upsert_thread(
            tx,
            &make_thread("accent_ascii", "p1", "Notes", "2026-01-03T00:00:00Z", None),
        )?;
        ProjectionStore::upsert_turn_item(
            tx,
            &assistant_msg("aa_1", "accent_ascii", "Meet at the cafe later", "2026-01-03T00:00:00Z"),
        )?;

        // Turkish dotted capital I (1 -> 2 scalar lowercase) must not drift snippet offsets.
        ProjectionStore::upsert_thread(
            tx,
            &make_thread("turkish", "p1", "Turkish", "2026-01-04T00:00:00Z", None),
        )?;
        let turkish_text = format!(
            "{} turkishanchor found right here {}",
            "İ ".repeat(80),
            "tail ".repeat(40)
        );
        ProjectionStore::upsert_turn_item(
            tx,
            &assistant_msg("tr_1", "turkish", &turkish_text, "2026-01-04T00:00:00Z"),
        )?;

        // Greek final sigma and Cyrillic case folding.
        ProjectionStore::upsert_thread(
            tx,
            &make_thread("greek", "p1", "Greek", "2026-01-04T00:00:00Z", None),
        )?;
        ProjectionStore::upsert_turn_item(
            tx,
            &assistant_msg("gr_1", "greek", "Τελικός έλεγχος", "2026-01-04T00:00:00Z"),
        )?;
        ProjectionStore::upsert_thread(
            tx,
            &make_thread("cyrillic", "p1", "Cyrillic", "2026-01-04T00:00:00Z", None),
        )?;
        ProjectionStore::upsert_turn_item(
            tx,
            &assistant_msg("cy_1", "cyrillic", "Критическая ошибка сети", "2026-01-04T00:00:00Z"),
        )?;

        // Emoji ZWJ, skin-tone, variation selector, and flag pairs around match.
        ProjectionStore::upsert_thread(
            tx,
            &make_thread("emoji", "p1", "Emoji", "2026-01-05T00:00:00Z", None),
        )?;
        let emoji_text = format!(
            "{}👩🏽\u{200d}💻 ⚠️ emojianchor 🇺🇸🇯🇵 {}",
            "🇺🇸 ".repeat(25),
            "👩🏽\u{200d}💻 ".repeat(40)
        );
        ProjectionStore::upsert_turn_item(
            tx,
            &assistant_msg("em_1", "emoji", &emoji_text, "2026-01-05T00:00:00Z"),
        )?;

        // CJK + mixed ASCII/CJK.
        ProjectionStore::upsert_thread(
            tx,
            &make_thread("cjk", "p1", "中文文档", "2026-01-05T00:00:00Z", None),
        )?;
        ProjectionStore::upsert_turn_item(
            tx,
            &assistant_msg(
                "cjk_1",
                "cjk",
                "我们用 Rust 实现了中文全文搜索并保持游标稳定。",
                "2026-01-05T00:00:00Z",
            ),
        )?;

        // Exact quote & paragraph boundary + hex SHA interior skip.
        ProjectionStore::upsert_thread(
            tx,
            &make_thread("para_same", "p1", "Para 1", "2026-01-05T00:00:00Z", None),
        )?;
        ProjectionStore::upsert_turn_item(
            tx,
            &assistant_msg("ps_1", "para_same", "check alpha\n  beta now", "2026-01-05T00:00:00Z"),
        )?;
        ProjectionStore::upsert_thread(
            tx,
            &make_thread("para_split", "p1", "Para 2", "2026-01-05T00:00:00Z", None),
        )?;
        ProjectionStore::upsert_turn_item(
            tx,
            &assistant_msg("px_1", "para_split", "check alpha\n\nbeta now", "2026-01-05T00:00:00Z"),
        )?;
        ProjectionStore::upsert_thread(
            tx,
            &make_thread("hex_sha", "p1", "Commit", "2026-01-05T00:00:00Z", None),
        )?;
        ProjectionStore::upsert_turn_item(
            tx,
            &assistant_msg("hx_1", "hex_sha", "reverted 7cafe52bb8 on main", "2026-01-05T00:00:00Z"),
        )?;

        // Short whitespace-padded message should not emit ellipses.
        ProjectionStore::upsert_thread(
            tx,
            &make_thread("padded", "p1", "Pad", "2026-01-05T00:00:00Z", None),
        )?;
        ProjectionStore::upsert_turn_item(
            tx,
            &assistant_msg("pd_1", "padded", "   trimtarget   only   ", "2026-01-05T00:00:00Z"),
        )?;

        Ok::<_, anyhow::Error>(())
    })
    .expect("commit");

    // Accent folding works in both directions; interior hex SHA "cafe" is skipped.
    let cafe = ProjectionStore::search_threads(db.connection(), "CAFÉ", None, 20).expect("cafe");
    let cafe_ids: Vec<&str> = cafe.hits.iter().map(|h| h.thread_id.as_str()).collect();
    assert_eq!(cafe_ids, vec!["accent_ascii", "accent_dec", "accent_pre"]);

    // SHA prefix still matches.
    let sha_prefix =
        ProjectionStore::search_threads(db.connection(), "7cafe", None, 20).expect("sha prefix");
    assert_eq!(sha_prefix.hits.len(), 1);
    assert_eq!(sha_prefix.hits[0].thread_id.as_str(), "hex_sha");

    // Turkish dotted I keeps snippet centered on match.
    let tr = ProjectionStore::search_threads(db.connection(), "turkishanchor", None, 20)
        .expect("turkish");
    assert_eq!(tr.hits.len(), 1);
    assert!(tr.hits[0].snippet.contains("turkishanchor found right here"));
    assert!(tr.hits[0].snippet.chars().count() <= 142);

    // Greek final sigma and Cyrillic case folding.
    let gr =
        ProjectionStore::search_threads(db.connection(), "τελικοσ", None, 20).expect("greek");
    assert_eq!(gr.hits.len(), 1);
    assert_eq!(gr.hits[0].thread_id.as_str(), "greek");
    let cy =
        ProjectionStore::search_threads(db.connection(), "ОШИБКА", None, 20).expect("cyrillic");
    assert_eq!(cy.hits.len(), 1);
    assert_eq!(cy.hits[0].thread_id.as_str(), "cyrillic");

    // Emoji snippet stays intact and bounded without orphaned ZWJ or half-flags.
    let em =
        ProjectionStore::search_threads(db.connection(), "emojianchor", None, 20).expect("emoji");
    assert_eq!(em.hits.len(), 1);
    let em_snip = &em.hits[0].snippet;
    assert!(em_snip.contains("emojianchor"));
    assert!(em_snip.chars().count() <= 142);
    assert!(!em_snip.starts_with("…\u{200d}"));
    assert!(!em_snip.ends_with("\u{200d}…"));
    // Count regional indicator scalars in snippet: must always be even (no half-flag!).
    let ri_count = em_snip
        .chars()
        .filter(|c| matches!(*c, '\u{1F1E6}'..='\u{1F1FF}'))
        .count();
    assert_eq!(ri_count % 2, 0, "half regional indicator flag in snippet: {em_snip:?}");

    // Mixed ASCII + CJK query.
    let mixed =
        ProjectionStore::search_threads(db.connection(), "rust 搜索", None, 20).expect("mixed");
    assert_eq!(mixed.hits.len(), 1);
    assert_eq!(mixed.hits[0].thread_id.as_str(), "cjk");

    // Exact quoted phrase allows single newline+indent but rejects blank-line paragraph break.
    let exact = ProjectionStore::search_threads(db.connection(), "\"alpha beta\"", None, 20)
        .expect("exact phrase");
    assert_eq!(exact.hits.len(), 1);
    assert_eq!(exact.hits[0].thread_id.as_str(), "para_same");

    // Unquoted whitespace-padded short message gets clean snippet without ellipses.
    let pad =
        ProjectionStore::search_threads(db.connection(), "trimtarget", None, 20).expect("pad");
    assert_eq!(pad.hits[0].snippet, "trimtarget only");
}

#[test]
fn older_records_survive_large_noise_history_and_malformed_json_on_disk_sqlite() {
    let dir = TempDbDir::new("budget");
    let mut db = Database::open(&dir.db_path()).expect("open on-disk sqlite");
    db.transaction(|tx| {
        ProjectionStore::upsert_project(
            tx,
            &make_project("p1", "2025-01-01T00:00:00Z", None),
        )?;

        // Older records that must remain reachable past 22,000 newer non-matching rows.
        ProjectionStore::upsert_thread(
            tx,
            &make_thread("old_ascii", "p1", "Old ASCII", "2025-01-01T00:00:00Z", None),
        )?;
        ProjectionStore::upsert_turn_item(
            tx,
            &assistant_msg(
                "old_a1",
                "old_ascii",
                "Historical needleword discovery in 2025",
                "2025-01-01T00:00:00Z",
            ),
        )?;

        ProjectionStore::upsert_thread(
            tx,
            &make_thread("old_cjk", "p1", "历史记录", "2025-01-01T00:00:00Z", None),
        )?;
        ProjectionStore::upsert_turn_item(
            tx,
            &assistant_msg(
                "old_c1",
                "old_cjk",
                "早期关于量化指标的完整复盘。",
                "2025-01-01T00:00:00Z",
            ),
        )?;

        // Older exact-title thread that must still appear even when many messages match.
        ProjectionStore::upsert_thread(
            tx,
            &make_thread("old_title", "p1", "commonword", "2025-01-02T00:00:00Z", None),
        )?;

        // Busy newest thread with 22,000 non-matching ASCII rows and 500 non-matching CJK rows.
        ProjectionStore::upsert_thread(
            tx,
            &make_thread("busy", "p1", "Busy stream", "2026-12-01T00:00:00Z", None),
        )?;
        let mut insert = tx.prepare(
            "INSERT INTO turn_items (id, thread_id, run_id, ordinal, item_type, payload_json, created_at, updated_at)
             VALUES (?1, 'busy', NULL, ?2, 'assistant_message', ?3, ?4, ?4)",
        )?;
        for i in 1..=22_000i64 {
            let payload = if i % 40 == 0 {
                r#"{"text":"无关的日常中文状态同步记录。"}"#
            } else {
                r#"{"text":"routine background telemetry heartbeat ok"}"#
            };
            let ts = format!("2026-06-{:02}T{:02}:{:02}:{:02}Z", (i % 28) + 1, (i / 3600) % 24, (i / 60) % 60, i % 60);
            insert.execute(params![format!("noise_{i}"), i, payload, ts])?;
        }
        // Malformed JSON and non-string text field must be skipped gracefully.
        insert.execute(params![
            "malformed_json",
            22_001i64,
            "{not valid json",
            "2026-12-01T00:00:01Z"
        ])?;
        insert.execute(params![
            "non_string_text",
            22_002i64,
            r#"{"text":12345}"#,
            "2026-12-01T00:00:02Z"
        ])?;
        drop(insert);

        // 150 matching threads for limit cap checks (0 -> 30, 500 -> 100).
        let mut t_stmt = tx.prepare(
            "INSERT INTO threads (
                id, project_id, title, created_by, creation_source, provider_instance_id,
                model_selection_json, runtime_mode, interaction_mode,
                parent_thread_id, relationship_to_parent, root_thread_id,
                status, created_at, updated_at
             ) VALUES (
                ?1, 'p1', ?2, 'user', 'client', 'pi',
                '{\"instanceId\":\"pi\",\"model\":\"test-model\",\"options\":[]}',
                'approval-required', 'default', NULL, NULL, ?1, 'idle', ?3, ?3
             )",
        )?;
        let mut m_stmt = tx.prepare(
            "INSERT INTO turn_items (id, thread_id, run_id, ordinal, item_type, payload_json, created_at, updated_at)
             VALUES (?1, ?2, NULL, 1, 'assistant_message', ?3, ?4, ?4)",
        )?;
        for i in 1..=120usize {
            let tid = format!("cw_{i:03}");
            let ts = format!("2026-07-{:02}T12:{:02}:00Z", (i % 28) + 1, i % 60);
            t_stmt.execute(params![tid, format!("Thread {i}"), ts])?;
            m_stmt.execute(params![
                format!("cwm_{i:03}"),
                tid,
                r#"{"text":"mention of commonword here"}"#,
                ts
            ])?;
        }
        Ok::<_, anyhow::Error>(())
    })
    .expect("commit noise");

    // Reopen fresh connection to confirm persistence on disk.
    drop(db);
    let reopened = Database::open(&dir.db_path()).expect("reopen sqlite");

    let old_ascii = ProjectionStore::search_threads(reopened.connection(), "needleword", None, 20)
        .expect("old ascii");
    assert_eq!(old_ascii.hits.len(), 1);
    assert_eq!(old_ascii.hits[0].thread_id.as_str(), "old_ascii");

    let old_cjk = ProjectionStore::search_threads(reopened.connection(), "量化指标", None, 20)
        .expect("old cjk");
    assert_eq!(old_cjk.hits.len(), 1);
    assert_eq!(old_cjk.hits[0].thread_id.as_str(), "old_cjk");

    // Limit 0 defaults to 30; exact title ranks first.
    let default_lim =
        ProjectionStore::search_threads(reopened.connection(), "  commonword  ", None, 0)
            .expect("default limit");
    assert_eq!(default_lim.query, "  commonword  ");
    assert_eq!(default_lim.hits.len(), 30);
    assert_eq!(default_lim.hits[0].thread_id.as_str(), "old_title");

    // Limit 500 caps at 100.
    let max_lim =
        ProjectionStore::search_threads(reopened.connection(), "commonword", None, 500)
            .expect("max limit");
    assert_eq!(max_lim.hits.len(), 100);

    // Special SQL/GLOB characters stay literal and never error.
    let special =
        ProjectionStore::search_threads(reopened.connection(), "%_'*?[\\]", None, 10)
            .expect("special chars");
    assert!(special.hits.is_empty());

    // Empty / quote-only queries return empty hits with preserved query string.
    for q in ["", "   ", "\"\"", "\"   \""] {
        let res = ProjectionStore::search_threads(reopened.connection(), q, None, 10)
            .expect("empty query");
        assert_eq!(res.query, q);
        assert!(res.hits.is_empty());
    }
}

#[test]
fn very_long_message_and_end_anchor_and_shortest_span_snippets() {
    let mut db = Database::open_in_memory().expect("db");
    db.transaction(|tx| {
        ProjectionStore::upsert_project(
            tx,
            &make_project("p1", "2026-01-01T00:00:00Z", None),
        )?;

        // Match near the end of a ~100 KB message.
        ProjectionStore::upsert_thread(
            tx,
            &make_thread("huge", "p1", "Huge", "2026-01-01T00:00:00Z", None),
        )?;
        let huge = format!(
            "{} hugeanchortoken near the very tail",
            "abcdefghij ".repeat(9_000)
        );
        ProjectionStore::upsert_turn_item(
            tx,
            &assistant_msg("hg_1", "huge", &huge, "2026-01-01T00:00:00Z"),
        )?;

        // Shortest span selects the tight cluster rather than an isolated earlier token.
        ProjectionStore::upsert_thread(
            tx,
            &make_thread("span", "p1", "Span", "2026-01-02T00:00:00Z", None),
        )?;
        let span = format!(
            "cobalt introduced early {} then cobalt meets zircon together here {}",
            "padding ".repeat(40),
            "trailing ".repeat(20)
        );
        ProjectionStore::upsert_turn_item(
            tx,
            &assistant_msg("sp_1", "span", &span, "2026-01-02T00:00:00Z"),
        )?;

        Ok::<_, anyhow::Error>(())
    })
    .expect("commit");

    let huge = ProjectionStore::search_threads(db.connection(), "hugeanchortoken", None, 10)
        .expect("huge");
    assert_eq!(huge.hits.len(), 1);
    assert!(huge.hits[0].snippet.contains("hugeanchortoken near the very tail"));
    assert!(huge.hits[0].snippet.starts_with('…'));
    assert!(!huge.hits[0].snippet.ends_with('…'));
    assert!(huge.hits[0].snippet.chars().count() <= 142);

    let span = ProjectionStore::search_threads(db.connection(), "cobalt zircon", None, 10)
        .expect("span");
    assert_eq!(span.hits.len(), 1);
    assert!(span.hits[0].snippet.contains("cobalt meets zircon"));
    assert!(span.hits[0].snippet.chars().count() <= 142);
}
