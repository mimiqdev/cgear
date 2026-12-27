import type {
  EnvironmentId,
  ThreadId,
  TopicShell,
  TopicStarterSuggestionsResponse,
} from "../contracts";

export const MIN_TOPIC_BRIEF_CHARS = 12;
export const GENERATED_SUGGESTIONS_TTL_MS = 30 * 60 * 1000;
export const FALLBACK_SUGGESTIONS_TTL_MS = 60 * 1000;
const MAX_CLIENT_CACHE_ENTRIES = 64;

export interface BoundProjectIdentity {
  projectId: string;
  title: string;
}

export interface LeadModelIdentity {
  providerInstanceId?: string | null;
  model?: string | null;
}

export interface EmptyLeadCheckInput {
  activeTopic: TopicShell | null;
  activeThreadId: ThreadId | null;
  itemCount: number;
  hasItems: boolean;
  hasActiveRun: boolean;
  hasDraft?: boolean;
  dismissed?: boolean;
}

export function isEmptyTopicLeadThread(input: EmptyLeadCheckInput): boolean {
  if (input.activeTopic === null) return false;
  if (input.activeThreadId !== input.activeTopic.leadThreadId) return false;
  if (
    input.itemCount > 0 ||
    input.hasItems ||
    input.hasActiveRun ||
    input.hasDraft === true ||
    input.dismissed === true
  ) {
    return false;
  }
  return true;
}

/**
 * Requires non-empty, sufficient Brief content before invoking lightweight generation.
 * Long titles alone intentionally do NOT bypass this requirement.
 */
export function hasEnoughTopicContextForSuggestions(
  _title: string,
  briefMd: string,
): boolean {
  // Count Unicode scalar values to match Rust's `.chars().count()`.
  return Array.from(briefMd.trim()).length >= MIN_TOPIC_BRIEF_CHARS;
}

export function summarizeTopicBrief(briefMd: string, maxChars = 180): string | null {
  const cleaned = briefMd
    .replace(/^#{1,6}\s+/gm, "")
    .replace(/[`*_~>]/g, "")
    .replace(/\s+/g, " ")
    .trim();
  if (cleaned.length === 0) return null;
  if (cleaned.length <= maxChars) return cleaned;
  return `${cleaned.slice(0, maxChars).trimEnd()}…`;
}

export function buildFallbackTopicOnboarding(
  topic: Pick<TopicShell, "title" | "briefMd"> & { projects?: readonly unknown[] },
): TopicStarterSuggestionsResponse {
  const cleanTitle = topic.title.trim();
  const hasBrief = topic.briefMd.trim().length > 0;
  const hasProjects = (topic.projects?.length ?? 0) > 0;

  const orientation = hasBrief
    ? `Lead Coordinator ready for "${cleanTitle}". Start by reviewing the Brief, clarifying open constraints, or mapping out work before delegating.`
    : cleanTitle.length > 0
      ? `Lead Coordinator ready for "${cleanTitle}". Add more context or pick a starter below to align on scope and next steps.`
      : "Lead Coordinator ready. Share your goal or pick a starter below to align on scope and next steps.";

  return {
    orientation,
    suggestions: [
      "Clarify scope and break down next steps",
      hasProjects
        ? "Inspect bound repositories and map key files"
        : "Clarify goals, constraints, and target repositories",
      "Draft an execution plan before delegating",
    ],
    source: "fallback",
  };
}

/**
 * Deterministic structured serialization of the exact prompt inputs shared with the server:
 * `(environmentId, topicId, briefRevision, title, sorted [(projectId, title)], leadProviderInstanceId, leadModel)`.
 */
export function onboardingCacheKey(
  environmentId: string,
  topic: Pick<TopicShell, "id" | "briefRevision" | "title">,
  boundProjects: readonly BoundProjectIdentity[],
  leadModel?: LeadModelIdentity,
): string {
  const sortedProjects = [...boundProjects]
    .map((entry) => [entry.projectId, entry.title] as const)
    .sort((a, b) => {
      if (a[0] !== b[0]) return a[0].localeCompare(b[0]);
      return a[1].localeCompare(b[1]);
    });
  return JSON.stringify([
    environmentId,
    topic.id,
    topic.briefRevision,
    topic.title.trim(),
    sortedProjects,
    leadModel?.providerInstanceId ?? null,
    leadModel?.model ?? null,
  ]);
}

interface CachedOnboardingEntry {
  value: TopicStarterSuggestionsResponse;
  expiresAt: number;
}

export class TopicOnboardingCache {
  private readonly entries = new Map<string, CachedOnboardingEntry>();

  get(key: string, now = Date.now()): TopicStarterSuggestionsResponse | null {
    const entry = this.entries.get(key);
    if (!entry) return null;
    if (entry.expiresAt <= now) {
      this.entries.delete(key);
      return null;
    }
    return entry.value;
  }

  set(key: string, value: TopicStarterSuggestionsResponse, now = Date.now()): void {
    if (this.entries.size >= MAX_CLIENT_CACHE_ENTRIES) {
      for (const [entryKey, entry] of this.entries) {
        if (entry.expiresAt <= now) {
          this.entries.delete(entryKey);
        }
      }
      if (this.entries.size >= MAX_CLIENT_CACHE_ENTRIES) {
        const oldest = this.entries.keys().next().value;
        if (oldest !== undefined) this.entries.delete(oldest);
      }
    }
    const ttl =
      value.source === "generated"
        ? GENERATED_SUGGESTIONS_TTL_MS
        : FALLBACK_SUGGESTIONS_TTL_MS;
    this.entries.set(key, { value, expiresAt: now + ttl });
  }

  clear(): void {
    this.entries.clear();
  }
}

export interface StarterPromptSendRequest {
  environmentId: EnvironmentId;
  threadId: ThreadId;
  prompt: string;
}

export interface StarterPromptSendDeps {
  environmentId: EnvironmentId;
  threadId: ThreadId;
  prompt: string;
  getDraft: (envId: EnvironmentId, threadId: ThreadId) => string;
  setDraft: (envId: EnvironmentId, threadId: ThreadId, text: string) => Promise<void>;
  dispatchSend: (envId: EnvironmentId, threadId: ThreadId, text: string) => Promise<void>;
  canSend?: (envId: EnvironmentId, threadId: ThreadId) => boolean;
  isActiveThread: (envId: EnvironmentId, threadId: ThreadId) => boolean;
  onDraftConflict: () => void;
  onError: (err: unknown) => void;
  onFocusComposer: () => void;
  isKeyBusy: (originKey: string) => boolean;
  setKeyBusy: (originKey: string, busy: boolean) => void;
  onDismiss?: (envId: EnvironmentId, threadId: ThreadId) => void;
}

export function starterPromptContextKey(envId: EnvironmentId, threadId: ThreadId): string {
  return JSON.stringify([envId, threadId]);
}

export function isSlashCommandPrompt(prompt: string): boolean {
  return prompt.trim().startsWith("/");
}

/**
 * Safely dispatches a starter prompt from an empty Lead thread using a per-thread
 * busy Set so concurrent `A -> B -> A` switches can never send A twice, rejects
 * slash-command-shaped suggestions, and never overwrites a draft typed before click
 * or while dispatch is in flight.
 */
export async function runStarterPromptSend(
  deps: StarterPromptSendDeps,
): Promise<"sent" | "conflict" | "error" | "skipped"> {
  const text = deps.prompt.trim();
  const originKey = starterPromptContextKey(deps.environmentId, deps.threadId);
  if (!text || isSlashCommandPrompt(text) || deps.isKeyBusy(originKey)) return "skipped";
  if (deps.canSend !== undefined && !deps.canSend(deps.environmentId, deps.threadId)) {
    return "skipped";
  }

  if (deps.getDraft(deps.environmentId, deps.threadId).length > 0) {
    deps.onDraftConflict();
    if (deps.isActiveThread(deps.environmentId, deps.threadId)) {
      deps.onFocusComposer();
    }
    return "conflict";
  }

  deps.setKeyBusy(originKey, true);
  // Dismiss onboarding immediately before awaiting dispatch; preserve dismissal even on failure.
  deps.onDismiss?.(deps.environmentId, deps.threadId);
  try {
    await deps.dispatchSend(deps.environmentId, deps.threadId, text);
    return "sent";
  } catch (err) {
    // Only restore the starter prompt when the originating draft is still empty.
    if (deps.getDraft(deps.environmentId, deps.threadId) === "") {
      await deps.setDraft(deps.environmentId, deps.threadId, text).catch(() => undefined);
    }
    deps.onError(err);
    if (deps.isActiveThread(deps.environmentId, deps.threadId)) {
      deps.onFocusComposer();
    }
    return "error";
  } finally {
    deps.setKeyBusy(originKey, false);
  }
}

export function shouldApplyOnboardingResponse(input: {
  mySeq: number;
  currentSeq: number;
  aborted: boolean;
  dismissed: boolean;
}): boolean {
  if (input.mySeq !== input.currentSeq) return false;
  if (input.aborted || input.dismissed) return false;
  return true;
}
