//! Batch adjacent provider tokens before the orchestrator fans them out.
//! A session is ordered. Any item/kind change or lifecycle event ends a batch.
use std::sync::Arc;
use std::time::Duration;

use async_trait::async_trait;
use cgear_contracts::*;
use tokio::sync::mpsc::{self, UnboundedSender};
use tokio::time::Instant;

const WINDOW: Duration = Duration::from_millis(16);
const MAX_BYTES: usize = 4096;

#[derive(PartialEq)]
struct Key(ThreadId, RunId, TurnItemId, bool);

fn chunk(event: &mut ProviderEvent) -> Option<(Key, &mut String)> {
    let reasoning = matches!(event, ProviderEvent::ReasoningDelta { .. });
    match event {
        ProviderEvent::TextDelta {
            thread_id,
            run_id,
            item_id,
            delta,
        }
        | ProviderEvent::ReasoningDelta {
            thread_id,
            run_id,
            item_id,
            delta,
        } => Some((
            Key(
                thread_id.clone(),
                run_id.clone(),
                item_id.clone(),
                reasoning,
            ),
            delta,
        )),
        _ => None,
    }
}

fn batch_events(out: UnboundedSender<ProviderEvent>) -> UnboundedSender<ProviderEvent> {
    let (tx, mut rx) = mpsc::unbounded_channel();
    tokio::spawn(async move {
        let mut pending: Option<ProviderEvent> = None;
        let mut last = None;
        let mut deadline = Instant::now();
        loop {
            let mut event = tokio::select! {
                biased;
                _ = out.closed() => break,
                _ = tokio::time::sleep_until(deadline), if pending.is_some() => {
                    let _ = out.send(pending.take().unwrap());
                    deadline = Instant::now() + WINDOW;
                    continue;
                }
                value = rx.recv() => match value {
                    Some(event) => event,
                    None => {
                        if let Some(event) = pending { let _ = out.send(event); }
                        break;
                    }
                }
            };
            if let Some((key, delta)) = chunk(&mut event) {
                if last.as_ref() == Some(&key) && Instant::now() < deadline {
                    if let Some(prev) = pending.as_mut() {
                        let (ProviderEvent::TextDelta { delta: text, .. }
                        | ProviderEvent::ReasoningDelta { delta: text, .. }) = prev
                        else {
                            unreachable!()
                        };
                        text.push_str(delta);
                        if text.len() < MAX_BYTES {
                            continue;
                        }
                        event = pending.take().unwrap();
                    } else if delta.len() < MAX_BYTES {
                        pending = Some(event);
                        continue;
                    }
                }
                last = Some(key);
                deadline = Instant::now() + WINDOW;
            } else {
                last = None;
            }
            if let Some(buffered) = pending.take() {
                let _ = out.send(buffered);
            }
            if out.send(event).is_err() {
                break;
            }
        }
    });
    tx
}

/// Install at registration, including replacement adapters created by settings refresh.
pub fn streaming_provider(inner: Arc<dyn ProviderAdapter>) -> Arc<dyn ProviderAdapter> {
    Arc::new(Streaming(inner))
}
struct Streaming(Arc<dyn ProviderAdapter>);

#[async_trait]
impl ProviderAdapter for Streaming {
    fn instance_id(&self) -> &ProviderInstanceId {
        self.0.instance_id()
    }
    fn driver(&self) -> ProviderDriverKind {
        self.0.driver()
    }
    fn capabilities(&self) -> ProviderCapabilities {
        self.0.capabilities()
    }
    async fn generate_isolated(
        &self, model: &str, instructions: &str, data: &str,
    ) -> Result<String, ProviderAdapterError> {
        self.0.generate_isolated(model, instructions, data).await
    }
    async fn negotiate_capabilities(
        &self,
        cwd: &std::path::Path,
    ) -> Result<ProviderCapabilities, ProviderAdapterError> {
        self.0.negotiate_capabilities(cwd).await
    }
    async fn list_models(&self) -> Result<Vec<ProviderModelInfo>, ProviderAdapterError> {
        self.0.list_models().await
    }
    async fn open_session(
        &self,
        input: ProviderOpenSessionInput,
        events: UnboundedSender<ProviderEvent>,
    ) -> Result<ProviderOpenSessionOutput, ProviderAdapterError> {
        self.0.open_session(input, batch_events(events)).await
    }
    async fn start_turn(&self, input: ProviderStartTurnInput) -> Result<(), ProviderAdapterError> {
        self.0.start_turn(input).await
    }
    async fn steer_turn(&self, input: ProviderSteerTurnInput) -> Result<(), ProviderAdapterError> {
        self.0.steer_turn(input).await
    }
    async fn interrupt_turn(
        &self,
        input: ProviderInterruptTurnInput,
    ) -> Result<(), ProviderAdapterError> {
        self.0.interrupt_turn(input).await
    }
    async fn respond_to_request(
        &self,
        input: ProviderRespondRequestInput,
    ) -> Result<(), ProviderAdapterError> {
        self.0.respond_to_request(input).await
    }
    fn supports_checkpoint_rewind(&self) -> bool {
        self.0.supports_checkpoint_rewind()
    }
    async fn rewind_checkpoint(
        &self,
        input: ProviderCheckpointRewind,
    ) -> Result<(), ProviderRewindFailure> {
        self.0.rewind_checkpoint(input).await
    }
    async fn query_rate_limits(
        &self,
    ) -> Result<Option<Vec<ProviderRateLimitWindow>>, ProviderAdapterError> {
        self.0.query_rate_limits().await
    }
    async fn native_fork_at_turn(
        &self,
        req: NativeForkAtTurnRequest,
    ) -> Result<NativeForkAtTurnResult, ProviderAdapterError> {
        self.0.native_fork_at_turn(req).await
    }
    async fn close_session(&self, session_id: &SessionId) -> Result<(), ProviderAdapterError> {
        self.0.close_session(session_id).await
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn text(delta: &str) -> ProviderEvent {
        ProviderEvent::TextDelta {
            thread_id: ThreadId::new("t"),
            run_id: RunId::new("r"),
            item_id: TurnItemId::new("i"),
            delta: delta.to_owned(),
        }
    }

    #[tokio::test]
    async fn batches_until_size_timer_or_barrier_and_flushes_on_close() {
        let (out, mut rx) = mpsc::unbounded_channel();
        let tx = batch_events(out);
        let barrier = ProviderEvent::TurnStarted {
            thread_id: ThreadId::new("t"),
            run_id: RunId::new("r"),
            native_turn_id: None,
            started_at: IsoDateTime::now(),
        };
        let large = "x".repeat(MAX_BYTES / 2);
        for value in ["first", &large, &large, "a", "b"] {
            tx.send(text(value)).unwrap();
        }
        tx.send(barrier.clone()).unwrap();
        assert_eq!(rx.recv().await, Some(text("first")));
        assert_eq!(rx.recv().await, Some(text(&large.repeat(2))));
        assert_eq!(rx.recv().await, Some(text("ab")));
        assert_eq!(rx.recv().await, Some(barrier));
        tx.send(text("lead")).unwrap();
        tx.send(text("timed")).unwrap();
        assert_eq!(rx.recv().await, Some(text("lead")));
        assert_eq!(
            tokio::time::timeout(Duration::from_secs(1), rx.recv())
                .await
                .unwrap(),
            Some(text("timed"))
        );
        tx.send(text("last")).unwrap();
        drop(tx);
        assert_eq!(rx.recv().await, Some(text("last")));
        assert_eq!(rx.recv().await, None);
    }
}
