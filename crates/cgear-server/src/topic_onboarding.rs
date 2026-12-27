//! Lazy, lightweight starter suggestions for newly created empty Topic Lead threads.
//!
//! Never invoked during Topic creation — only when a user actually opens an empty Lead thread.
//! Uses an ephemeral isolated provider turn (no tools, strict timeout, guaranteed close) with a
//! fast/lightweight model when available, and always degrades gracefully to generic starters.

use std::collections::{HashMap, HashSet};
use std::sync::Arc;
use std::time::{Duration, Instant};

use cgear_contracts::{
    Actor, CreationSource, InteractionMode, ModelSelection, ProviderEvent,
    ProviderInstanceDescriptor, ProviderInstanceId, ProviderOpenSessionInput,
    ProviderRespondRequestInput, ProviderRuntimePolicy, ProviderStartTurnInput, ProviderStatus,
    ProviderTurnMessage, RuntimeMode, SessionId, ThreadId, TopicId, TopicShell,
    TopicStarterSuggestionsResponse, TopicStarterSuggestionsSource, ApprovalDecision,
};
use cgear_core::ProviderRegistry;
use serde::Deserialize;
use tokio::sync::{Mutex, mpsc};
use uuid::Uuid;

pub const STARTER_GENERATION_TIMEOUT: Duration = Duration::from_secs(12);
const GENERATED_CACHE_TTL: Duration = Duration::from_secs(30 * 60);
const FALLBACK_CACHE_TTL: Duration = Duration::from_secs(60);
const MAX_ORIENTATION_CHARS: usize = 320;
const MAX_SUGGESTION_CHARS: usize = 220;
const MAX_BRIEF_CONTEXT_CHARS: usize = 1_500;
const MAX_CACHE_ENTRIES: usize = 256;

#[derive(Debug, Clone, PartialEq, Eq, Hash)]
struct CacheKey {
    topic_id: TopicId,
    brief_revision: u64,
    title: String,
    project_count: usize,
}

#[derive(Debug, Clone)]
struct CacheEntry {
    response: TopicStarterSuggestionsResponse,
    expires_at: Instant,
}

#[derive(Clone, Default)]
pub struct TopicStarterCache {
    inner: Arc<Mutex<HashMap<CacheKey, CacheEntry>>>,
}

impl TopicStarterCache {
    pub fn new() -> Self {
        Self::default()
    }

    async fn get(&self, key: &CacheKey) -> Option<TopicStarterSuggestionsResponse> {
        let now = Instant::now();
        let mut map = self.inner.lock().await;
        if let Some(entry) = map.get(key) {
            if entry.expires_at > now {
                return Some(entry.response.clone());
            }
            map.remove(key);
        }
        None
    }

    async fn insert(&self, key: CacheKey, response: TopicStarterSuggestionsResponse) {
        let ttl = match response.source {
            TopicStarterSuggestionsSource::Generated => GENERATED_CACHE_TTL,
            TopicStarterSuggestionsSource::Fallback => FALLBACK_CACHE_TTL,
        };
        let now = Instant::now();
        let mut map = self.inner.lock().await;
        if map.len() >= MAX_CACHE_ENTRIES {
            map.retain(|_, entry| entry.expires_at > now);
            if map.len() >= MAX_CACHE_ENTRIES {
                if let Some(oldest_key) = map
                    .iter()
                    .min_by_key(|(_, entry)| entry.expires_at)
                    .map(|(k, _)| k.clone())
                {
                    map.remove(&oldest_key);
                }
            }
        }
        map.insert(
            key,
            CacheEntry {
                response,
                expires_at: now + ttl,
            },
        );
    }
}

/// Returns true only when the Topic carries enough context to justify an LLM call.
pub fn has_enough_topic_context(title: &str, brief_md: &str) -> bool {
    if brief_md.trim().chars().count() >= 12 {
        return true;
    }
    let clean_title = title.trim();
    clean_title.split_whitespace().count() >= 4 && clean_title.chars().count() >= 20
}

pub fn fallback_starter_suggestions(
    title: &str,
    brief_md: &str,
    bound_project_names: &[String],
) -> TopicStarterSuggestionsResponse {
    let clean_title = title.trim();
    let has_brief = !brief_md.trim().is_empty();
    let has_projects = !bound_project_names.is_empty();

    let orientation = if has_brief {
        format!(
            "Lead Coordinator ready for \"{clean_title}\". Start by reviewing the Brief, clarifying open constraints, or mapping out work before delegating."
        )
    } else if !clean_title.is_empty() {
        format!(
            "Lead Coordinator ready for \"{clean_title}\". Add more context or pick a starter below to align on scope and next steps."
        )
    } else {
        "Lead Coordinator ready. Share your goal or pick a starter below to align on scope and next steps."
            .to_owned()
    };

    let inspect_chip = if has_projects {
        "Inspect bound repositories and map key files".to_owned()
    } else {
        "Clarify goals, constraints, and target repositories".to_owned()
    };

    TopicStarterSuggestionsResponse {
        orientation: truncate_chars(&orientation, MAX_ORIENTATION_CHARS),
        suggestions: vec![
            "Clarify scope and break down next steps".to_owned(),
            inspect_chip,
            "Draft an execution plan before delegating".to_owned(),
        ],
        source: TopicStarterSuggestionsSource::Fallback,
    }
}

fn is_fast_model_hint(text: &str) -> bool {
    let lower = text.to_ascii_lowercase();
    [
        "flash_lite",
        "flash-lite",
        "flash",
        "lite",
        "mini",
        "haiku",
        "nano",
        "small",
        "fast",
    ]
    .iter()
    .any(|needle| lower.contains(needle))
}

/// Picks a ready enabled provider and fast/lightweight model when available.
pub fn pick_lightweight_model(
    descriptors: &[ProviderInstanceDescriptor],
    preferred_instance_id: Option<&ProviderInstanceId>,
) -> Option<(ProviderInstanceId, ModelSelection)> {
    let eligible: Vec<&ProviderInstanceDescriptor> = descriptors
        .iter()
        .filter(|d| d.enabled && matches!(d.status, ProviderStatus::Ready) && !d.models.is_empty())
        .collect();
    if eligible.is_empty() {
        return None;
    }

    // 1. Prefer any fast/lightweight model on the preferred provider first, then any ready provider.
    if let Some(pref_id) = preferred_instance_id {
        if let Some(provider) = eligible.iter().find(|d| &d.instance_id == pref_id) {
            if let Some(fast_model) = provider
                .models
                .iter()
                .find(|m| is_fast_model_hint(&m.id) || m.label.as_deref().is_some_and(is_fast_model_hint))
            {
                return Some((
                    provider.instance_id.clone(),
                    ModelSelection {
                        instance_id: provider.instance_id.clone(),
                        model: fast_model.id.clone(),
                        options: Vec::new(),
                    },
                ));
            }
        }
    }

    for provider in &eligible {
        if let Some(fast_model) = provider
            .models
            .iter()
            .find(|m| is_fast_model_hint(&m.id) || m.label.as_deref().is_some_and(is_fast_model_hint))
        {
            return Some((
                provider.instance_id.clone(),
                ModelSelection {
                    instance_id: provider.instance_id.clone(),
                    model: fast_model.id.clone(),
                    options: Vec::new(),
                },
            ));
        }
    }

    // 2. Otherwise fall back to the preferred provider's default model, or the first ready provider's default.
    let chosen = preferred_instance_id
        .and_then(|pref_id| eligible.iter().find(|d| &d.instance_id == pref_id).copied())
        .unwrap_or(eligible[0]);
    let model = chosen
        .models
        .iter()
        .find(|m| m.is_default == Some(true))
        .unwrap_or(&chosen.models[0]);
    Some((
        chosen.instance_id.clone(),
        ModelSelection {
            instance_id: chosen.instance_id.clone(),
            model: model.id.clone(),
            options: Vec::new(),
        },
    ))
}

#[derive(Debug, Deserialize)]
struct RawStarterPayload {
    orientation: Option<String>,
    suggestions: Option<Vec<String>>,
}

fn strip_code_fences(raw: &str) -> &str {
    let trimmed = raw.trim();
    if let Some(rest) = trimmed.strip_prefix("```") {
        let after_lang = rest
            .split_once('\n')
            .map(|(_, body)| body)
            .unwrap_or(rest);
        return after_lang
            .trim()
            .strip_suffix("```")
            .unwrap_or(after_lang)
            .trim();
    }
    trimmed
}

fn extract_json_object(raw: &str) -> Option<&str> {
    let cleaned = strip_code_fences(raw);
    let start = cleaned.find('{')?;
    let end = cleaned.rfind('}')?;
    if end < start {
        return None;
    }
    cleaned.get(start..=end)
}

fn truncate_chars(text: &str, max_chars: usize) -> String {
    let normalized = text.split_whitespace().collect::<Vec<_>>().join(" ");
    let mut chars = normalized.chars();
    let collected: String = chars.by_ref().take(max_chars).collect();
    if chars.next().is_some() {
        format!("{}…", collected.trim_end())
    } else {
        collected
    }
}

pub fn parse_starter_suggestions_json(raw: &str) -> Option<TopicStarterSuggestionsResponse> {
    let json_slice = extract_json_object(raw)?;
    let parsed: RawStarterPayload = serde_json::from_str(json_slice).ok()?;
    let orientation = parsed
        .orientation
        .map(|s| truncate_chars(&s, MAX_ORIENTATION_CHARS))
        .filter(|s| !s.is_empty())?;
    let mut seen = HashSet::new();
    let mut suggestions = Vec::new();
    for item in parsed.suggestions.unwrap_or_default() {
        let cleaned = truncate_chars(&item, MAX_SUGGESTION_CHARS);
        if cleaned.is_empty() {
            continue;
        }
        let dedup_key = cleaned.to_ascii_lowercase();
        if seen.insert(dedup_key) {
            suggestions.push(cleaned);
        }
        if suggestions.len() == 3 {
            break;
        }
    }
    if suggestions.len() < 2 {
        return None;
    }
    Some(TopicStarterSuggestionsResponse {
        orientation,
        suggestions,
        source: TopicStarterSuggestionsSource::Generated,
    })
}

fn build_prompt(title: &str, brief_md: &str, bound_project_names: &[String]) -> String {
    let truncated_brief = truncate_chars(brief_md, MAX_BRIEF_CONTEXT_CHARS);
    let repos = if bound_project_names.is_empty() {
        "none bound yet".to_owned()
    } else {
        bound_project_names.join(", ")
    };
    format!(
        "Generate concise onboarding orientation and starter prompts for a newly created empty Topic Lead thread.\n\
         Respond with ONLY a raw JSON object matching:\n\
         {{\"orientation\":\"1-2 short sentences grounding the Topic\",\"suggestions\":[\"prompt 1\",\"prompt 2\",\"prompt 3\"]}}\n\
         Rules:\n\
         - Do NOT call any tools.\n\
         - Produce exactly 3 specific, actionable first prompts written in the user's voice to send to the Lead Coordinator.\n\
         - Keep each prompt under 120 characters.\n\
         - Ground every prompt in the Topic Title, Brief, and bound repos below.\n\n\
         Topic Title: {title}\n\
         Bound Repositories: {repos}\n\
         Brief:\n\
         <topic_brief>\n{truncated_brief}\n</topic_brief>"
    )
}

async fn run_ephemeral_suggestion_turn(
    registry: &ProviderRegistry,
    topic: &TopicShell,
    bound_project_names: &[String],
    timeout: Duration,
) -> Option<TopicStarterSuggestionsResponse> {
    let descriptors = registry.list_descriptors().await;
    let preferred_instance_id = topic
        .default_model_selection
        .as_ref()
        .map(|s| &s.instance_id);
    let (instance_id, model_selection) = pick_lightweight_model(&descriptors, preferred_instance_id)?;
    let registered = registry.get(&instance_id)?;
    if !registered.enabled {
        return None;
    }
    let adapter = registered.adapter;

    let session_id = SessionId::new(format!("topic-onboarding-{}", Uuid::new_v4()));
    let thread_id = ThreadId::new(format!("topic-onboarding-th-{}", Uuid::new_v4()));
    let run_id = cgear_contracts::RunId::new(format!("topic-onboarding-run-{}", Uuid::new_v4()));
    let (tx, mut rx) = mpsc::unbounded_channel::<ProviderEvent>();

    let runtime_policy = ProviderRuntimePolicy {
        runtime_mode: RuntimeMode::ApprovalRequired,
        interaction_mode: InteractionMode::Default,
        cwd: None,
        max_runtime_mode: Some(RuntimeMode::ApprovalRequired),
        env: Default::default(),
        lead_gating: None,
        isolate_external_mcp: true,
    };

    let open_future = adapter.open_session(
        ProviderOpenSessionInput {
            session_id: session_id.clone(),
            thread_id: thread_id.clone(),
            model_selection: model_selection.clone(),
            runtime_policy: runtime_policy.clone(),
            native_thread_id: None,
            extra_mcp_servers: Vec::new(),
            developer_instructions: Some(
                "You are generating JSON starter suggestions for a new Topic. Do not call any tools. Reply with valid JSON only."
                    .to_owned(),
            ),
        },
        tx,
    );
    let opened = tokio::time::timeout(timeout, open_future).await;
    if !matches!(opened, Ok(Ok(_))) {
        let _ = adapter.close_session(&session_id).await;
        return None;
    }

    let prompt = build_prompt(&topic.title, &topic.brief_md, bound_project_names);
    let start_result = tokio::time::timeout(
        timeout,
        adapter.start_turn(ProviderStartTurnInput {
            session_id: session_id.clone(),
            thread_id: thread_id.clone(),
            run_id: run_id.clone(),
            model_selection,
            runtime_policy,
            message: ProviderTurnMessage {
                text: prompt,
                sender_thread_id: None,
                created_by: Actor::System,
                creation_source: CreationSource::Server,
            },
            attachments: Vec::new(),
        }),
    )
    .await;

    let parsed = if matches!(start_result, Ok(Ok(()))) {
        let collect = tokio::time::timeout(timeout, async {
            let mut buffer = String::new();
            while let Some(event) = rx.recv().await {
                match event {
                    ProviderEvent::TextDelta { delta, .. } => {
                        buffer.push_str(&delta);
                        if buffer.len() > 16_384 {
                            return None;
                        }
                    }
                    ProviderEvent::RuntimeRequestOpened {
                        request_id,
                        native_request_id,
                        ..
                    } => {
                        // Never allow tools/approvals during ephemeral onboarding generation.
                        let _ = adapter
                            .respond_to_request(ProviderRespondRequestInput {
                                session_id: session_id.clone(),
                                request_id,
                                native_request_id,
                                decision: Some(ApprovalDecision::Decline),
                                feedback: Some("Tool use disabled for starter suggestions.".to_owned()),
                                answers: None,
                            })
                            .await;
                        return None;
                    }
                    ProviderEvent::TurnSettled { summary, .. } => {
                        let candidate = if !buffer.trim().is_empty() {
                            buffer
                        } else {
                            summary.unwrap_or_default()
                        };
                        return parse_starter_suggestions_json(&candidate);
                    }
                    ProviderEvent::TurnFailed { .. } | ProviderEvent::SessionClosed { .. } => {
                        return None;
                    }
                    _ => {}
                }
            }
            None
        })
        .await;
        collect.ok().flatten()
    } else {
        None
    };

    let _ = tokio::time::timeout(Duration::from_secs(2), adapter.close_session(&session_id)).await;
    parsed
}

pub async fn generate_topic_starter_suggestions(
    registry: &ProviderRegistry,
    cache: &TopicStarterCache,
    topic: &TopicShell,
    bound_project_names: &[String],
    lead_item_count: usize,
) -> TopicStarterSuggestionsResponse {
    if lead_item_count > 0 || !has_enough_topic_context(&topic.title, &topic.brief_md) {
        return fallback_starter_suggestions(&topic.title, &topic.brief_md, bound_project_names);
    }

    let key = CacheKey {
        topic_id: topic.id.clone(),
        brief_revision: topic.brief_revision,
        title: topic.title.trim().to_owned(),
        project_count: bound_project_names.len(),
    };
    if let Some(cached) = cache.get(&key).await {
        return cached;
    }

    let response = run_ephemeral_suggestion_turn(
        registry,
        topic,
        bound_project_names,
        STARTER_GENERATION_TIMEOUT,
    )
    .await
    .unwrap_or_else(|| {
        fallback_starter_suggestions(&topic.title, &topic.brief_md, bound_project_names)
    });

    cache.insert(key, response.clone()).await;
    response
}

#[cfg(test)]
mod tests {
    use super::*;
    use async_trait::async_trait;
    use cgear_contracts::{
        LeadEnforcementLevel, ProviderAdapter, ProviderAdapterError,
        ProviderApprovalCapabilities, ProviderCapabilities, ProviderDriverKind,
        ProviderInterruptTurnInput, ProviderModelInfo, ProviderOpenSessionOutput,
        ProviderSessionCapabilities, ProviderSteerTurnInput, ProviderStreamingCapabilities,
        ProviderToolCapabilities, ProviderTurnCapabilities, RuntimePolicyEnforcement,
        TopicStatus, TurnItemId,
    };
    use std::sync::atomic::{AtomicBool, Ordering};

    fn make_capabilities() -> ProviderCapabilities {
        ProviderCapabilities {
            sessions: ProviderSessionCapabilities {
                supports_model_switch_in_session: true,
                supports_runtime_mode_switch_in_session: true,
                can_resume_after_restart: true,
            },
            turns: ProviderTurnCapabilities {
                supports_interrupt: true,
                supports_active_steering: true,
                supports_queued_messages: true,
                emits_turn_started: true,
                emits_turn_completed: true,
            },
            streaming: ProviderStreamingCapabilities {
                streams_assistant_text: true,
                streams_reasoning: false,
                streams_tool_output: false,
            },
            tools: ProviderToolCapabilities {
                emits_tool_started: false,
                emits_tool_completed: false,
                supports_mcp_tools: true,
            },
            approvals: ProviderApprovalCapabilities {
                supports_command_approval: true,
                supports_file_change_approval: true,
                supports_structured_questions: false,
            },
            runtime_policy_enforcement: RuntimePolicyEnforcement::Native,
            lead_enforcement: LeadEnforcementLevel::Enforced,
        }
    }

    fn make_descriptor(
        instance_id: &str,
        enabled: bool,
        status: ProviderStatus,
        models: Vec<(&str, Option<bool>)>,
    ) -> ProviderInstanceDescriptor {
        ProviderInstanceDescriptor {
            instance_id: ProviderInstanceId::new(instance_id),
            driver: ProviderDriverKind::Pi,
            display_name: instance_id.to_owned(),
            enabled,
            status,
            capabilities: make_capabilities(),
            models: models
                .into_iter()
                .map(|(id, is_default)| ProviderModelInfo {
                    id: id.to_owned(),
                    label: Some(id.to_owned()),
                    description: None,
                    options: Vec::new(),
                    context_window: None,
                    is_default,
                })
                .collect(),
        }
    }

    struct StubSuggestionAdapter {
        id: ProviderInstanceId,
        models: Vec<ProviderModelInfo>,
        reply: String,
        fail_open: bool,
        closed: Arc<AtomicBool>,
        events_tx: Arc<Mutex<Option<mpsc::UnboundedSender<ProviderEvent>>>>,
    }

    #[async_trait]
    impl ProviderAdapter for StubSuggestionAdapter {
        fn instance_id(&self) -> &ProviderInstanceId {
            &self.id
        }

        fn driver(&self) -> ProviderDriverKind {
            ProviderDriverKind::Pi
        }

        fn capabilities(&self) -> ProviderCapabilities {
            make_capabilities()
        }

        async fn list_models(&self) -> Result<Vec<ProviderModelInfo>, ProviderAdapterError> {
            Ok(self.models.clone())
        }

        async fn open_session(
            &self,
            _input: ProviderOpenSessionInput,
            events: mpsc::UnboundedSender<ProviderEvent>,
        ) -> Result<ProviderOpenSessionOutput, ProviderAdapterError> {
            if self.fail_open {
                return Err(ProviderAdapterError::SessionOpenFailed("boom".into()));
            }
            *self.events_tx.lock().await = Some(events);
            Ok(ProviderOpenSessionOutput::created("native-ephemeral"))
        }

        async fn start_turn(
            &self,
            input: ProviderStartTurnInput,
        ) -> Result<(), ProviderAdapterError> {
            let tx = self.events_tx.lock().await.clone().expect("events tx");
            let now = cgear_contracts::IsoDateTime::now();
            let _ = tx.send(ProviderEvent::TextDelta {
                thread_id: input.thread_id.clone(),
                run_id: input.run_id.clone(),
                item_id: TurnItemId::new("item-1"),
                delta: self.reply.clone(),
            });
            let _ = tx.send(ProviderEvent::TurnSettled {
                thread_id: input.thread_id,
                run_id: input.run_id,
                native_turn_id: None,
                summary: None,
                usage: None,
                completed_at: now,
            });
            Ok(())
        }

        async fn steer_turn(&self, _: ProviderSteerTurnInput) -> Result<(), ProviderAdapterError> {
            Ok(())
        }

        async fn interrupt_turn(
            &self,
            _: ProviderInterruptTurnInput,
        ) -> Result<(), ProviderAdapterError> {
            Ok(())
        }

        async fn respond_to_request(
            &self,
            _: ProviderRespondRequestInput,
        ) -> Result<(), ProviderAdapterError> {
            Ok(())
        }

        async fn close_session(&self, _session_id: &SessionId) -> Result<(), ProviderAdapterError> {
            self.closed.store(true, Ordering::SeqCst);
            Ok(())
        }
    }

    fn make_topic(title: &str, brief_md: &str) -> TopicShell {
        let now = cgear_contracts::IsoDateTime::now();
        TopicShell {
            id: TopicId::new("topic_1"),
            slug: "auth-migration".to_owned(),
            title: title.to_owned(),
            brief_md: brief_md.to_owned(),
            brief_revision: 1,
            lead_thread_id: ThreadId::new("thread_lead"),
            scratch_project_id: cgear_contracts::ProjectId::new("proj_scratch"),
            strict_enforcement: false,
            worker_runtime_ceiling: RuntimeMode::FullAccess,
            automation_paused: false,
            max_auto_turns_per_human_turn: 15,
            default_model_selection: None,
            status: TopicStatus::Active,
            revision: 1,
            projects: Vec::new(),
            created_at: now.clone(),
            updated_at: now,
            archived_at: None,
        }
    }

    #[test]
    fn context_check_skips_empty_or_vague_topics() {
        assert!(!has_enough_topic_context("Auth", ""));
        assert!(!has_enough_topic_context("Fix bug", "todo"));
        assert!(has_enough_topic_context("Auth", "Migrate pairing auth tokens to direct-IP."));
        assert!(has_enough_topic_context(
            "Direct-IP Auth Token Migration Plan",
            ""
        ));
    }

    #[test]
    fn picks_fast_model_over_default_when_available() {
        let descriptors = vec![
            make_descriptor("pi", false, ProviderStatus::Ready, vec![("flash-fast", Some(false))]),
            make_descriptor(
                "codex",
                true,
                ProviderStatus::Ready,
                vec![("gpt-5.4", Some(true)), ("gpt-5.4-mini", Some(false))],
            ),
        ];
        let (_, sel) = pick_lightweight_model(&descriptors, None).expect("selection");
        assert_eq!(sel.instance_id.as_str(), "codex");
        assert_eq!(sel.model, "gpt-5.4-mini");
    }

    #[test]
    fn parses_json_with_code_fences_and_caps_at_three() {
        let raw = "```json\n{\"orientation\":\"Ready to migrate auth.\",\"suggestions\":[\"Map current auth flow\",\"Map current auth flow\",\"Design token rotation\",\"List test gaps\",\"Extra ignored\"]}\n```";
        let parsed = parse_starter_suggestions_json(raw).expect("valid payload");
        assert_eq!(parsed.source, TopicStarterSuggestionsSource::Generated);
        assert_eq!(parsed.suggestions.len(), 3);
        assert_eq!(parsed.suggestions[0], "Map current auth flow");
        assert_eq!(parsed.suggestions[1], "Design token rotation");
        assert_eq!(parsed.suggestions[2], "List test gaps");
    }

    #[tokio::test]
    async fn generates_caches_and_closes_ephemeral_session() {
        let closed = Arc::new(AtomicBool::new(false));
        let registry = ProviderRegistry::new();
        registry.register(
            Arc::new(StubSuggestionAdapter {
                id: ProviderInstanceId::new("pi"),
                models: vec![ProviderModelInfo {
                    id: "deepseek-flash".into(),
                    label: Some("Flash".into()),
                    description: None,
                    options: Vec::new(),
                    context_window: None,
                    is_default: Some(true),
                }],
                reply: r#"{"orientation":"Auth migration overview.","suggestions":["Audit token handlers","Plan rollout steps"]}"#.into(),
                fail_open: false,
                closed: closed.clone(),
                events_tx: Arc::new(Mutex::new(None)),
            }),
            "Pi",
            true,
        );
        let cache = TopicStarterCache::new();
        let topic = make_topic("Auth Migration", "Migrate pairing auth tokens cleanly.");
        let first = generate_topic_starter_suggestions(
            &registry,
            &cache,
            &topic,
            &["cgear".to_owned()],
            0,
        )
        .await;
        assert_eq!(first.source, TopicStarterSuggestionsSource::Generated);
        assert_eq!(first.suggestions.len(), 2);
        assert!(closed.load(Ordering::SeqCst));

        let cached = generate_topic_starter_suggestions(
            &registry,
            &cache,
            &topic,
            &["cgear".to_owned()],
            0,
        )
        .await;
        assert_eq!(cached, first);
    }

    #[tokio::test]
    async fn falls_back_gracefully_on_provider_error_and_non_empty_threads() {
        let closed = Arc::new(AtomicBool::new(false));
        let registry = ProviderRegistry::new();
        registry.register(
            Arc::new(StubSuggestionAdapter {
                id: ProviderInstanceId::new("pi"),
                models: vec![ProviderModelInfo {
                    id: "deepseek-flash".into(),
                    label: None,
                    description: None,
                    options: Vec::new(),
                    context_window: None,
                    is_default: Some(true),
                }],
                reply: "not json".into(),
                fail_open: true,
                closed: closed.clone(),
                events_tx: Arc::new(Mutex::new(None)),
            }),
            "Pi",
            true,
        );
        let cache = TopicStarterCache::new();
        let topic = make_topic("Auth Migration", "Migrate pairing auth tokens cleanly.");
        let res = generate_topic_starter_suggestions(&registry, &cache, &topic, &[], 0).await;
        assert_eq!(res.source, TopicStarterSuggestionsSource::Fallback);
        assert_eq!(res.suggestions.len(), 3);
        assert!(closed.load(Ordering::SeqCst));

        let non_empty =
            generate_topic_starter_suggestions(&registry, &cache, &topic, &[], 2).await;
        assert_eq!(non_empty.source, TopicStarterSuggestionsSource::Fallback);
    }
}
