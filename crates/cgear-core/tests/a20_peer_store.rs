use cgear_contracts::{EnvironmentId, IsoDateTime, PeerLinkId, PeerLinkRecord, RuntimeMode};
use cgear_core::{Database, PeerStore};

fn sample_link(id: &str, env_id: &str, url: &str) -> PeerLinkRecord {
    PeerLinkRecord {
        id: PeerLinkId::new(id),
        peer_environment_id: EnvironmentId::new(env_id),
        peer_name: format!("Peer {env_id}"),
        peer_base_url: url.to_owned(),
        max_runtime_mode: RuntimeMode::AutoAcceptEdits,
        access_token_hint: "...1234".to_owned(),
        created_at: IsoDateTime::now(),
        revoked_at: None,
    }
}

#[test]
fn peer_link_remote_session_lifecycle_and_isolation() {
    let mut db = Database::open_in_memory().expect("open db");
    let link_a = sample_link("peer_a", "env_b", "http://127.0.0.1:7101");
    let link_c = sample_link("peer_c", "env_c", "http://127.0.0.1:7102");

    // Empty remote session ID is rejected before inserting the link row.
    let err = PeerStore::insert_peer_link_with_remote_session(
        db.connection(),
        &link_a,
        "tok_a",
        "   ",
    )
    .expect_err("empty remote session id should fail");
    assert!(err.to_string().contains("empty"));
    assert!(PeerStore::list_peer_links(db.connection(), true)
        .unwrap()
        .is_empty());

    db.transaction(|tx| -> anyhow::Result<()> {
        PeerStore::insert_peer_link_with_remote_session(tx, &link_a, "tok_a", "sess_remote_a")?;
        PeerStore::insert_peer_link_with_remote_session(tx, &link_c, "tok_c", "sess_remote_c")?;
        Ok(())
    })
    .expect("insert links");

    assert_eq!(
        PeerStore::get_active_peer_link_by_environment(db.connection(), &link_a.peer_environment_id)
            .unwrap()
            .map(|r| r.id),
        Some(link_a.id.clone())
    );
    assert_eq!(
        PeerStore::get_peer_link_remote_session(db.connection(), &link_a.id).unwrap(),
        Some("sess_remote_a".to_owned())
    );
    assert_eq!(
        PeerStore::get_peer_link_remote_session(db.connection(), &link_c.id).unwrap(),
        Some("sess_remote_c".to_owned())
    );

    // Duplicate active environment fails without overwriting existing session binding.
    let dup = sample_link("peer_a_dup", "env_b", "http://127.0.0.1:7199");
    let dup_err = PeerStore::insert_peer_link_with_remote_session(
        db.connection(),
        &dup,
        "tok_dup",
        "sess_remote_dup",
    );
    assert!(dup_err.is_err());
    assert_eq!(
        PeerStore::get_peer_link_remote_session(db.connection(), &dup.id).unwrap(),
        None
    );
    assert_eq!(
        PeerStore::get_peer_link_remote_session(db.connection(), &link_a.id).unwrap(),
        Some("sess_remote_a".to_owned())
    );

    // Revoking link_a wipes its token and remote session binding, leaving link_c intact.
    let revoked_at = IsoDateTime::now();
    assert!(PeerStore::revoke_peer_link(db.connection(), &link_a.id, &revoked_at).unwrap());
    assert!(!PeerStore::revoke_peer_link(db.connection(), &link_a.id, &revoked_at).unwrap());

    assert_eq!(
        PeerStore::get_active_peer_link_by_environment(db.connection(), &link_a.peer_environment_id)
            .unwrap(),
        None
    );
    let (revoked_a, wiped_tok_a) = PeerStore::get_peer_link_with_token(db.connection(), &link_a.id)
        .unwrap()
        .unwrap();
    assert!(revoked_a.revoked_at.is_some());
    assert_eq!(wiped_tok_a, "");
    assert_eq!(
        PeerStore::get_peer_link_remote_session(db.connection(), &link_a.id).unwrap(),
        None
    );

    // Other link remains active with its token and remote session ID preserved.
    let (active_c, tok_c) = PeerStore::get_peer_link_with_token(db.connection(), &link_c.id)
        .unwrap()
        .unwrap();
    assert!(active_c.revoked_at.is_none());
    assert_eq!(tok_c, "tok_c");
    assert_eq!(
        PeerStore::get_peer_link_remote_session(db.connection(), &link_c.id).unwrap(),
        Some("sess_remote_c".to_owned())
    );

    // Re-pairing the same environment after local revocation succeeds cleanly.
    let link_a_repaired = sample_link("peer_a_2", "env_b", "http://127.0.0.1:7101");
    PeerStore::insert_peer_link_with_remote_session(
        db.connection(),
        &link_a_repaired,
        "tok_a_2",
        "sess_remote_a_2",
    )
    .expect("re-pair after revoke");
    assert_eq!(
        PeerStore::get_active_peer_link_by_environment(db.connection(), &link_a.peer_environment_id)
            .unwrap()
            .map(|r| r.id),
        Some(link_a_repaired.id.clone())
    );
    assert_eq!(
        PeerStore::get_peer_link_remote_session(db.connection(), &link_a_repaired.id).unwrap(),
        Some("sess_remote_a_2".to_owned())
    );
}

#[test]
fn clear_peer_link_remote_session_is_scoped_and_idempotent() {
    let db = Database::open_in_memory().expect("open db");
    let link_a = sample_link("peer_1", "env_1", "http://127.0.0.1:7201");
    let link_b = sample_link("peer_2", "env_2", "http://127.0.0.1:7202");

    PeerStore::insert_peer_link_with_remote_session(db.connection(), &link_a, "t1", "s1").unwrap();
    PeerStore::insert_peer_link_with_remote_session(db.connection(), &link_b, "t2", "s2").unwrap();

    assert!(PeerStore::clear_peer_link_remote_session(db.connection(), &link_a.id).unwrap());
    assert!(!PeerStore::clear_peer_link_remote_session(db.connection(), &link_a.id).unwrap());
    assert_eq!(
        PeerStore::get_peer_link_remote_session(db.connection(), &link_a.id).unwrap(),
        None
    );
    assert_eq!(
        PeerStore::get_peer_link_remote_session(db.connection(), &link_b.id).unwrap(),
        Some("s2".to_owned())
    );
}
