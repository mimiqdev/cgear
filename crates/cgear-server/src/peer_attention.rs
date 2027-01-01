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
type Feed = watch::Receiver<Attention>;

#[derive(Clone, Default)]
pub(crate) struct Relays(Arc<Mutex<HashMap<PeerLinkId, Weak<Feed>>>>);

impl Relays {
    fn feed(&self, link: &PeerLinkRecord, token: &str) -> Arc<Feed> {
        let mut feeds = self.0.lock().unwrap();
        if let Some(feed) = feeds.get(&link.id).and_then(Weak::upgrade) {
            return feed;
        }
        feeds.retain(|_, feed| feed.strong_count() > 0);
        let (tx, rx) = watch::channel(None);
        let feed = Arc::new(rx);
        feeds.insert(link.id.clone(), Arc::downgrade(&feed));
        let base = link.peer_base_url.clone();
        let token = token.to_owned();
        tokio::spawn(async move {
            tokio::select! {
                _ = tx.closed() => {}
                _ = async {
                    loop {
                        let _ = relay(&base, &token, &tx).await;
                        tx.send_replace(None);
                        sleep(Duration::from_secs(5)).await;
                    }
                } => {}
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
        let feed = self.feed(&link, &token);
        tokio::spawn(async move {
            let Some(tid) = task.remote_thread_id else {
                return;
            };
            let mut rx = feed.as_ref().clone();
            // Allow the initial WS snapshot to arrive before using HTTP alone.
            if rx.borrow_and_update().is_none() {
                let _ = timeout(Duration::from_millis(500), rx.changed()).await;
            }
            let mut last = None;
            let active = || {
                orch.with_read_connection(|conn| {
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
                        let _ = tokio::task::spawn_blocking(move || {
                            let _ = record_peer_health(local.db(), &id, true, None);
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

#[tokio::test]
async fn delegations_on_one_link_share_the_subscription_until_last_drop() {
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
    let relays = Relays::default();
    let first = relays.feed(&link, "test");
    let second = relays.feed(&link, "test");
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
        let mut rx = second.as_ref().clone();
        rx.wait_for(Option::is_some).await.unwrap();
        drop(rx);
        drop(second);
        assert!(!matches!(ws.next().await, Some(Ok(Message::Text(_)))));
    })
    .await
    .unwrap();
}
