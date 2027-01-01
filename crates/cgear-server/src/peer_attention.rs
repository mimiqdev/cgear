//! One shell subscription per peer. The shell carries complete attention snapshots
//! including removals, so a slow consumer only needs the most recent one.
use std::collections::HashMap;
use std::sync::{Arc, Mutex, Weak};
use std::time::Duration;

use anyhow::Result;
use cgear_contracts::{
    PeerLinkId, PeerLinkRecord, PendingAttentionItem, RemoteDelegationRecord, ShellStreamMessage,
    WsClientFrame, WsServerFrame,
};
use cgear_core::{Orchestrator, PeerStore};
use futures_util::{SinkExt, StreamExt};
use tokio::sync::watch;
use tokio::time::{sleep, timeout};
use tokio_tungstenite::{
    connect_async,
    tungstenite::{Message, client::IntoClientRequest},
};

use crate::peer::{peer_get_thread_detail, peer_ws_url, record_peer_health};
use crate::peer_http::PeerHttpClient;

type Attention = Option<Vec<PendingAttentionItem>>;
struct Feed {
    updates: watch::Receiver<Attention>,
    cancelled: watch::Sender<bool>,
}

#[derive(Clone, Default)]
pub(crate) struct Relays(Arc<Mutex<HashMap<PeerLinkId, Weak<Feed>>>>);

impl Relays {
    pub(crate) fn cancel(&self, id: &PeerLinkId) {
        if let Some(feed) = self.0.lock().unwrap().remove(id).and_then(|f| f.upgrade()) {
            feed.cancelled.send_replace(true);
        }
    }

    fn feed(&self, orch: &Orchestrator, id: &PeerLinkId) -> Arc<Feed> {
        let mut feeds = self.0.lock().unwrap();
        if let Some(feed) = feeds.get(id).and_then(Weak::upgrade) {
            return feed;
        }
        feeds.retain(|_, feed| feed.strong_count() > 0);
        let (tx, updates) = watch::channel(None);
        let (cancelled, mut stop) = watch::channel(false);
        let feed = Arc::new(Feed {
            updates,
            cancelled: cancelled.clone(),
        });
        feeds.insert(id.clone(), Arc::downgrade(&feed));
        let orch = orch.clone();
        let id = id.clone();
        tokio::spawn(async move {
            let connect = async {
                loop {
                    // Re-read the local grant even on the first connection. An
                    // in-flight delegation can finish after the user unlinks.
                    match orch
                        .with_read_connection(|conn| PeerStore::get_peer_link_with_token(conn, &id))
                    {
                        Ok(Some((link, token))) if link.revoked_at.is_none() => {
                            let _ = relay(&link.peer_base_url, &token, &tx).await;
                            tx.send_replace(None);
                        }
                        Ok(_) => {
                            cancelled.send_replace(true);
                            break;
                        }
                        Err(err) => tracing::warn!(%id, %err, "reading peer link failed"),
                    }
                    sleep(Duration::from_secs(5)).await;
                }
            };
            tokio::select! {
                biased;
                _ = stop.changed() => {}
                _ = tx.closed() => {}
                _ = connect => {}
            }
        });
        feed
    }

    pub(crate) fn track(
        &self,
        orch: Orchestrator,
        client: PeerHttpClient,
        link: PeerLinkRecord,
        token: String,
        task: RemoteDelegationRecord,
    ) {
        let feed = self.feed(&orch, &link.id);
        let mut stop = feed.cancelled.subscribe();
        let track = async move {
            let Some(tid) = task.remote_thread_id else {
                return;
            };
            let mut rx = feed.updates.clone();
            // Allow the initial WS snapshot to arrive before using HTTP alone.
            if rx.borrow_and_update().is_none() {
                let _ = timeout(Duration::from_millis(500), rx.changed()).await;
            }
            let mut last = None;
            let active = || {
                orch.with_read_connection(|conn| {
                    if !PeerStore::get_peer_link(conn, &link.id)?
                        .is_some_and(|link| link.revoked_at.is_none())
                    {
                        return Ok(None);
                    }
                    PeerStore::get_remote_delegation(conn, &task.task_id)
                })
                .is_ok_and(|row| row.is_some_and(|record| !record.status.is_terminal()))
            };
            let until = tokio::time::Instant::now() + Duration::from_secs(3600);
            let mut cleanup = tokio::time::interval_at(
                tokio::time::Instant::now() + Duration::from_secs(30),
                Duration::from_secs(30),
            );
            loop {
                let relevant = rx.borrow_and_update().as_ref().map(|items| {
                    items
                        .iter()
                        .filter(|item| {
                            item.thread_id == tid && item.target_environment_id.is_none()
                        })
                        .cloned()
                        .collect::<Vec<_>>()
                });
                // Keep detail authoritative for the local labels, approvals and
                // secret items. A disconnected peer retries on a slower cadence.
                if last.is_none() || relevant != last {
                    if !active() {
                        break;
                    }
                    if let Ok(detail) =
                        peer_get_thread_detail(&client, &link.peer_base_url, &token, &tid).await
                    {
                        let local = orch.clone();
                        let id = link.id.clone();
                        let task_id = task.task_id.clone();
                        let parent = task.parent_thread_id.clone();
                        let env = link.peer_environment_id.clone();
                        let cancelled = feed.cancelled.clone();
                        let _ = tokio::task::spawn_blocking(move || {
                            let _ = record_peer_health(local.db(), &id, true, None);
                            if *cancelled.borrow() {
                                return;
                            }
                            crate::mcp::sync_remote_attention_to_local(
                                &local, &task_id, &parent, &env, &detail,
                            );
                        })
                        .await;
                        last = relevant;
                    } else {
                        last = None;
                    }
                }
                tokio::select! {
                    changed = rx.changed() => if changed.is_err() { break; },
                    _ = sleep(Duration::from_secs(5)), if last.is_none() => {}
                    _ = cleanup.tick() => if !active() { break; },
                    _ = tokio::time::sleep_until(until) => break,
                }
            }
            drop(feed);
        };
        // Cancellation also interrupts a pending HTTP detail request.
        tokio::spawn(async move {
            tokio::select! {
                biased;
                _ = stop.wait_for(|cancelled| *cancelled) => {}
                _ = track => {}
            }
        });
    }
}

async fn relay(base: &str, token: &str, tx: &watch::Sender<Attention>) -> Result<()> {
    let mut request = peer_ws_url(base)?.into_client_request()?;
    request
        .headers_mut()
        .insert("Authorization", format!("Bearer {token}").parse()?);
    let (mut socket, _) = timeout(Duration::from_secs(10), connect_async(request)).await??;
    let subscribe = WsClientFrame::SubscribeShell { after_seq: None };
    socket
        .send(Message::Text(serde_json::to_string(&subscribe)?.into()))
        .await?;
    let mut heartbeat = tokio::time::interval(Duration::from_secs(20));
    heartbeat.tick().await;
    let mut awaiting_pong = false;
    loop {
        tokio::select! {
            _ = heartbeat.tick() => {
                if awaiting_pong { break; }
                socket.send(Message::Ping(Default::default())).await?;
                awaiting_pong = true;
            }
            frame = socket.next() => match frame.transpose()? {
                Some(Message::Text(text)) => match serde_json::from_str::<WsServerFrame>(&text)? {
                    WsServerFrame::ShellEvent { message:
                        ShellStreamMessage::Snapshot { pending_attention: items, .. } |
                        ShellStreamMessage::AttentionUpdated { items, .. }
                    } => {
                        tx.send_if_modified(|current| {
                            if current.as_ref() == Some(&items) { return false; }
                            *current = Some(items);
                            true
                        });
                    }
                    WsServerFrame::Error { .. } => break,
                    _ => {}
                },
                Some(Message::Pong(_)) => awaiting_pong = false,
                Some(Message::Close(_)) | None => break,
                _ => {}
            }
        }
    }
    Ok(())
}

#[cfg(test)]
async fn test_peer() -> (Orchestrator, tokio::net::TcpListener, PeerLinkRecord) {
    use cgear_contracts::{EnvironmentId, IsoDateTime, RuntimeMode};
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let link = PeerLinkRecord {
        id: PeerLinkId::new("link"),
        peer_environment_id: EnvironmentId::new("remote"),
        peer_name: "remote".into(),
        peer_base_url: format!("http://{}", listener.local_addr().unwrap()),
        max_runtime_mode: RuntimeMode::Auto,
        access_token_hint: String::new(),
        created_at: IsoDateTime::now(),
        revoked_at: None,
        last_checked_at: None,
        last_reachable_at: None,
        last_error: None,
    };
    let db = cgear_core::Database::open_in_memory().unwrap();
    PeerStore::insert_peer_link(db.connection(), &link, "test").unwrap();
    (Orchestrator::new(db, Default::default()), listener, link)
}

#[tokio::test]
async fn delegations_on_one_link_share_the_subscription_until_last_drop() {
    let (orch, listener, link) = test_peer().await;
    let relays = Relays::default();
    let first = relays.feed(&orch, &link.id);
    let second = relays.feed(&orch, &link.id);
    assert!(Arc::ptr_eq(&first, &second));
    drop(first);
    timeout(Duration::from_secs(3), async {
        let (socket, _) = listener.accept().await.unwrap();
        let mut ws = tokio_tungstenite::accept_async(socket).await.unwrap();
        let frame = ws.next().await.unwrap().unwrap().into_text().unwrap();
        assert!(matches!(
            serde_json::from_str::<WsClientFrame>(&frame).unwrap(),
            WsClientFrame::SubscribeShell { after_seq: None }
        ));
        let attention = WsServerFrame::ShellEvent {
            message: ShellStreamMessage::AttentionUpdated {
                seq: 3,
                items: vec![],
            },
        };
        ws.send(Message::Text(
            serde_json::to_string(&attention).unwrap().into(),
        ))
        .await
        .unwrap();
        let mut rx = second.updates.clone();
        rx.wait_for(Option::is_some).await.unwrap();
        drop(rx);
        drop(second);
        assert!(!matches!(ws.next().await, Some(Ok(Message::Text(_)))));
    })
    .await
    .unwrap();
}

#[tokio::test]
async fn local_unlink_stops_the_shared_socket_and_rejects_late_subscribers() {
    use crate::auth::{create_invite, default_scopes};
    use cgear_contracts::RuntimeMode;
    use serde_json::{Value, json};

    let (orch, peer, link) = test_peer().await;
    let local = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = local.local_addr().unwrap();
    let state = crate::AppState::new(orch.clone(), cgear_core::ProviderRegistry::new(), addr);
    let relays = state.peer_attention.clone();
    let server = tokio::spawn(crate::start_server(local, state));
    let invite = create_invite(
        &mut orch.db().lock().unwrap(),
        None,
        default_scopes(),
        RuntimeMode::FullAccess,
        600,
    )
    .unwrap();
    let client = PeerHttpClient::default();
    let session: Value = client
        .post(&format!("http://{addr}/api/pairing/exchange"))
        .json(&json!({"code": invite.code, "deviceLabel": "local"}))
        .send()
        .await
        .unwrap()
        .json()
        .unwrap();

    let first = relays.feed(&orch, &link.id);
    let second = relays.feed(&orch, &link.id);
    let (socket, _) = timeout(Duration::from_secs(2), peer.accept())
        .await
        .unwrap()
        .unwrap();
    let mut ws = tokio_tungstenite::accept_async(socket).await.unwrap();
    assert!(matches!(ws.next().await, Some(Ok(Message::Text(_)))));

    // No remote session ID was recorded. Only the local unlink can stop this socket.
    let unlink = client
        .delete(&format!("http://{addr}/api/peer-links/{}", link.id))
        .bearer_auth(session["accessToken"].as_str().unwrap())
        .send()
        .await
        .unwrap();
    assert!(unlink.is_success(), "{}", unlink.text());
    assert!(*first.cancelled.borrow() && *second.cancelled.borrow());
    timeout(Duration::from_secs(2), async {
        assert!(!matches!(ws.next().await, Some(Ok(Message::Text(_)))));
        // A closed sender proves this task exited, including its reconnect loop.
        assert!(first.updates.clone().changed().await.is_err());
        let late = relays.feed(&orch, &link.id);
        assert!(late.updates.clone().changed().await.is_err());
    })
    .await
    .unwrap();
    assert!(
        timeout(Duration::from_millis(100), peer.accept())
            .await
            .is_err()
    );
    server.abort();
}
