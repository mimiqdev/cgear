use super::*;
use crate::Database;

const SEED: &str = "
    INSERT INTO projects(id,title,workspace_root,created_at,updated_at)
    VALUES ('repo','repo','/repo','t','t'), ('other','other','/other','t','t');
    INSERT INTO threads(id,project_id,title,parent_thread_id,created_by,creation_source,
                        provider_instance_id,model_selection_json,runtime_mode,interaction_mode,
                        root_thread_id,status,created_at,updated_at)
    SELECT id, project, title, parent, 'user','client','pi','{}','auto','default',
           coalesce(parent,id),'idle','t',updated FROM (
        SELECT 'lead' id, NULL project, 'Topic' title, NULL parent, '2' updated
        UNION ALL SELECT 'a','repo','alpha alpha alpha','lead','1'
        UNION ALL SELECT 'b','repo','alpha with lots of irrelevant padding','lead','2'
        UNION ALL SELECT 'c','other','crossproject','lead','3'
        UNION ALL SELECT 'foreign',NULL,'different topic',NULL,'4'
        UNION ALL SELECT 'x','repo','unrelated','foreign','5'
    );
    INSERT INTO topics(id,slug,title,lead_thread_id,created_at,updated_at)
    VALUES ('one','one','one','lead','t','t'), ('two','two','two','foreign','t','t');
    INSERT INTO topic_projects(topic_id,project_id,added_at)
    VALUES ('one','repo','t'), ('one','other','t'), ('two','repo','t');
    INSERT INTO topic_memory_entries(id,topic_id,slug,kind,content,author,project_id,created_at,updated_at)
    VALUES ('1','one','sidebar-density','fact','alpha alpha alpha','lead',NULL,'t','1'),
           ('2','one','different','fact','alpha with irrelevant padding and even more padding','lead','repo','t','2'),
           ('3','one','shared','fact','crossproject','lead','other','t','3'),
           ('4','two','sidebar-density','fact','alpha unrelated','lead','repo','t','4');
    INSERT INTO turn_items(id,thread_id,ordinal,history_seq,item_type,payload_json,created_at,updated_at)
    VALUES ('m','a',1,1,'assistant_message',json_object('text','Resolved Sidebar.tsx #199','streaming',0),'t','t');
    INSERT INTO thread_issues(thread_id,forge,host,repository,number,url,display_key,title,state,source,linked_at)
    VALUES ('a','github','github.com','a/b',31,'url','#31','navigation','open','agent','t');
    INSERT INTO thread_pull_requests(thread_id,host,repository,number,url,source,linked_at,snapshot_json)
    VALUES ('a','github.com','a/b',41,'url','stack','t',json_object('title','density'));
";

fn threads(conn: &Connection, caller: &str, query: &str) -> Vec<String> {
    ProjectionStore::find_topic_threads(
        conn,
        &TopicId::new("one"),
        &ThreadId::new(caller),
        ThreadSearch {
            query: Some(query),
            file_path: None,
            issue_number: None,
            pr_number: None,
            include_archived: true,
            limit: 10,
        },
    )
    .unwrap()
    .into_iter()
    .map(|c| c.thread_id.to_string())
    .collect()
}

fn memory(conn: &Connection, caller: &str, query: &str) -> Vec<String> {
    ProjectionStore::search_topic_memory(
        conn,
        &TopicId::new("one"),
        &ThreadId::new(caller),
        MemorySearch {
            query: Some(query),
            ..Default::default()
        },
    )
    .unwrap()
    .into_iter()
    .map(|m| m.id.to_string())
    .collect()
}

#[test]
fn backfill_existing_projections_once_and_rank_on_read_only_connections() {
    let dir = std::env::temp_dir().join(format!("cgear-recall-{}", uuid::Uuid::new_v4()));
    std::fs::create_dir(&dir).unwrap();
    let path = dir.join("existing.db");
    {
        let conn = Connection::open(&path).unwrap();
        let (schema, _) = include_str!("../../persistence/schema.sql")
            .split_once("SAVEPOINT topic_recall;")
            .unwrap();
        conn.execute_batch(schema).unwrap();
        conn.execute_batch(SEED).unwrap();
    }
    for _ in 0..2 {
        let db = Database::open(&path).unwrap();
        db.with_read_connection(|conn| {
            assert_eq!(threads(conn, "lead", "alpha"), ["a", "b"]);
            assert_eq!(memory(conn, "lead", "alpha"), ["1", "2"]);
            assert_eq!(memory(conn, "lead", "sidebar-density"), ["1"]);
            for q in [
                "Sidebar.tsx #199",
                "issue #31",
                "navigation",
                "PR #41",
                "density",
            ] {
                assert_eq!(threads(conn, "lead", q), ["a"], "{q}");
            }
            assert_eq!(
                conn.query_row("SELECT count(*) FROM topic_thread_documents", [], |r| r
                    .get::<_, i64>(0))?,
                9
            );
            assert_eq!(
                conn.query_row("SELECT count(*) FROM topic_memory_fts", [], |r| r
                    .get::<_, i64>(0))?,
                4
            );
            Ok(())
        })
        .unwrap();
    }
    std::fs::remove_dir_all(dir).unwrap();
}

#[test]
fn keyword_syntax_is_literal_and_scope_follows_live_bindings() {
    let db = Database::open_in_memory().unwrap();
    let conn = db.connection();
    conn.execute_batch(SEED).unwrap();
    for query in [
        "OR",
        "alpha OR unrelated",
        "NEAR(",
        "\"* :[]{} + -",
        "x' OR 1=1 --",
        "body:alpha",
        "",
    ] {
        assert!(threads(conn, "lead", query).is_empty(), "{query}");
        assert!(memory(conn, "lead", query).is_empty(), "{query}");
    }
    assert_eq!(threads(conn, "a", "\"Sidebar.tsx*"), ["a"]);
    assert_eq!(threads(conn, "a", "alpha"), ["a", "b"]);
    assert_eq!(memory(conn, "a", "alpha"), ["1", "2"]);
    assert_eq!(threads(conn, "lead", "crossproject"), ["c"]);
    assert_eq!(memory(conn, "lead", "crossproject"), ["3"]);
    for caller in ["a", "x", "foreign"] {
        assert!(threads(conn, caller, "crossproject").is_empty());
        assert!(memory(conn, caller, "crossproject").is_empty());
    }
    assert!(threads(conn, "lead", "unrelated").is_empty());
    assert!(memory(conn, "lead", "unrelated").is_empty());
    conn.execute(
        "DELETE FROM topic_projects WHERE project_id='repo' AND topic_id='one'",
        [],
    )
    .unwrap();
    assert!(threads(conn, "lead", "alpha").is_empty());
    assert_eq!(memory(conn, "lead", "alpha"), ["1"]);
    assert!(memory(conn, "a", "alpha").is_empty());
}

#[test]
fn projection_edits_dismissals_and_deletes_remove_old_terms() {
    let db = Database::open_in_memory().unwrap();
    let conn = db.connection();
    conn.execute_batch(SEED).unwrap();
    conn.execute_batch(
        "
        UPDATE threads SET title='renamed' WHERE id='a';
        UPDATE topic_memory_entries SET content='revised', slug='newslug' WHERE id='1';
        UPDATE thread_pull_requests SET snapshot_json=json_object('title','spacing');
        UPDATE thread_issues SET title='replacement';
        UPDATE turn_items SET payload_json=json_object('text','edited','streaming',0);
    ",
    )
    .unwrap();
    assert_eq!(memory(conn, "lead", "alpha"), ["2"]);
    assert!(memory(conn, "lead", "sidebar-density").is_empty());
    assert_eq!(memory(conn, "lead", "revised newslug"), ["1"]);
    assert_eq!(threads(conn, "lead", "alpha"), ["b"]);
    for query in ["density", "navigation", "Resolved"] {
        assert!(threads(conn, "lead", query).is_empty());
    }
    for query in ["renamed", "spacing", "replacement", "edited"] {
        assert_eq!(threads(conn, "lead", query), ["a"]);
    }
    conn.execute_batch(
        "
        UPDATE thread_pull_requests SET source='stack-dismissed';
        DELETE FROM thread_issues;
        DELETE FROM turn_items;
        DELETE FROM topic_memory_entries;
    ",
    )
    .unwrap();
    assert!(memory(conn, "lead", "revised").is_empty());
    for q in ["spacing", "#41", "replacement", "edited"] {
        assert!(threads(conn, "lead", q).is_empty(), "{q}");
    }
    conn.execute("UPDATE thread_pull_requests SET source='manual'", [])
        .unwrap();
    assert_eq!(threads(conn, "lead", "spacing"), ["a"]);
    conn.execute("DELETE FROM threads WHERE id='a'", [])
        .unwrap();
    assert!(threads(conn, "lead", "spacing").is_empty());
    conn.execute(
        "INSERT INTO topic_thread_fts(topic_thread_fts,rank) VALUES('integrity-check',1)",
        [],
    )
    .unwrap();
}

#[test]
fn summary_only_edits_reindex_and_lead_only_rows_never_reach_worker_search() {
    let db = Database::open_in_memory().unwrap();
    let conn = db.connection();
    conn.execute_batch(SEED).unwrap();
    conn.execute("UPDATE topic_memory_entries SET summary='compact' WHERE id='1'", []).unwrap();
    assert_eq!(memory(conn, "a", "compact"), ["1"]);
    conn.execute("UPDATE topic_memory_entries SET summary='densityguide' WHERE id='1'", []).unwrap();
    assert!(memory(conn, "lead", "compact").is_empty());
    assert_eq!(memory(conn, "a", "densityguide"), ["1"]);
    conn.execute("UPDATE topic_memory_entries SET injection_scope='lead_only' WHERE id='1'", []).unwrap();
    assert_eq!(memory(conn, "lead", "densityguide"), ["1"]);
    assert!(memory(conn, "a", "densityguide").is_empty());
}
