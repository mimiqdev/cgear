import type {
  ThreadId,
  TopicShell,
  TopicStarterSuggestionsResponse,
} from "../contracts";

export interface EmptyLeadCheckInput {
  activeTopic: TopicShell | null;
  activeThreadId: ThreadId | null;
  itemCount: number;
  hasItems: boolean;
  hasActiveRun: boolean;
}

export function isEmptyTopicLeadThread(input: EmptyLeadCheckInput): boolean {
  if (input.activeTopic === null) return false;
  if (input.activeThreadId !== input.activeTopic.leadThreadId) return false;
  if (input.itemCount > 0 || input.hasItems || input.hasActiveRun) return false;
  return true;
}

export function hasEnoughTopicContextForSuggestions(
  title: string,
  briefMd: string,
): boolean {
  if (briefMd.trim().length >= 12) return true;
  const cleanTitle = title.trim();
  return cleanTitle.split(/\s+/).filter(Boolean).length >= 4 && cleanTitle.length >= 20;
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

export function onboardingCacheKey(
  environmentId: string,
  topic: Pick<TopicShell, "id" | "briefRevision" | "title" | "projects">,
): string {
  return `${environmentId}:${topic.id}:${topic.briefRevision}:${topic.title.trim()}:${topic.projects?.length ?? 0}`;
}
