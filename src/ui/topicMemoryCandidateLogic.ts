import type {
  DelegationContextRecord,
  ProjectId,
  ThreadId,
  ThreadShell,
  TopicId,
  TopicMemoryCandidate,
  TopicMemoryKind,
  TopicShell,
} from "../contracts";

export interface TopicMemoryCandidateDraft {
  slug: string;
  kind: TopicMemoryKind;
  content: string;
  /** Bound project ID, or "" for Topic-wide. */
  projectId: string;
}

export interface LineDiffRow {
  kind: "same" | "remove" | "add";
  text: string;
}

export const TOPIC_MEMORY_CANDIDATE_KINDS: readonly TopicMemoryKind[] = [
  "decision",
  "constraint",
  "fact",
  "open_question",
];

/**
 * Resolves the Topic ID for proposing a Topic Memory candidate from a thread's assistant message.
 * Returns `null` for read-only views, non-Topic threads, and `blind` Worker threads.
 */
export function resolveProposeTopicMemoryTopicId(args: {
  readOnly?: boolean;
  thread: ThreadShell | null;
  topicByLeadThread: TopicShell | null;
  topicByParentLeadThread?: TopicShell | null;
  delegationContexts?: readonly DelegationContextRecord[];
}): TopicId | null {
  if (args.readOnly) return null;
  const thread = args.thread;
  if (thread === null) return null;
  if (thread.contextPolicy === "blind") return null;

  if (args.topicByLeadThread !== null && args.topicByLeadThread.leadThreadId === thread.id) {
    return args.topicByLeadThread.id;
  }
  if (thread.attachedTopicId !== undefined && thread.attachedTopicId !== null) {
    return thread.attachedTopicId;
  }
  const fromContext = args.delegationContexts?.[0]?.topicId;
  if (fromContext !== undefined && fromContext !== null && fromContext !== "") {
    return fromContext;
  }
  if (
    args.topicByParentLeadThread !== undefined &&
    args.topicByParentLeadThread !== null &&
    thread.lineage.parentThreadId === args.topicByParentLeadThread.leadThreadId
  ) {
    return args.topicByParentLeadThread.id;
  }
  return null;
}

export function candidateHasConflict(candidate: TopicMemoryCandidate): boolean {
  return (
    candidate.existingEntryId !== undefined ||
    candidate.expectedRevision !== undefined
  );
}

export function initialCandidateDraft(
  candidate: TopicMemoryCandidate,
): TopicMemoryCandidateDraft {
  return {
    slug: candidate.slug,
    kind: candidate.kind,
    content: candidate.content,
    projectId: candidate.projectId ?? "",
  };
}

export function buildCandidateConfirmPayload(
  candidate: TopicMemoryCandidate,
  draft: TopicMemoryCandidateDraft,
): {
  type: "topicMemoryCandidateConfirm";
  topicId: TopicId;
  candidateId: TopicMemoryCandidate["candidateId"];
  slug: string;
  kind: TopicMemoryKind;
  content: string;
  projectId?: ProjectId;
  clearProjectId: boolean;
  expectedRevision?: number;
} {
  const trimmedSlug = draft.slug.trim();
  const trimmedProjectId = draft.projectId.trim();
  const slugChanged = trimmedSlug !== candidate.slug;
  return {
    type: "topicMemoryCandidateConfirm",
    topicId: candidate.topicId,
    candidateId: candidate.candidateId,
    slug: trimmedSlug,
    kind: draft.kind,
    content: draft.content.trim(),
    ...(trimmedProjectId !== "" ? { projectId: trimmedProjectId } : {}),
    clearProjectId: trimmedProjectId === "" && candidate.projectId !== undefined,
    ...(!slugChanged && candidate.expectedRevision !== undefined
      ? { expectedRevision: candidate.expectedRevision }
      : {}),
  };
}

export function isCandidateConflictError(message: string | null | undefined): boolean {
  if (!message) return false;
  const lower = message.toLowerCase();
  return lower.includes("revision conflict") || lower.includes("expectedrevision is required");
}

export function formatCandidateSourceLabel(
  candidate: TopicMemoryCandidate,
  threadTitleById: ReadonlyMap<ThreadId, string>,
  leadThreadId: ThreadId,
): string {
  if (candidate.sourceThreadId === leadThreadId) {
    return "Lead thread";
  }
  return threadTitleById.get(candidate.sourceThreadId) ?? candidate.sourceThreadId;
}

/**
 * Compact LCS line diff for previewing updates to an existing Topic Memory entry.
 * Falls back to remove-all / add-all when either input exceeds 200 lines so UI stays snappy.
 */
export function computeLineDiff(beforeText: string, afterText: string): LineDiffRow[] {
  const before = beforeText.split(/\r?\n/);
  const after = afterText.split(/\r?\n/);
  if (before.length > 200 || after.length > 200) {
    return [
      ...before.map((text) => ({ kind: "remove" as const, text })),
      ...after.map((text) => ({ kind: "add" as const, text })),
    ];
  }

  const m = before.length;
  const n = after.length;
  const dp: number[][] = Array.from({ length: m + 1 }, () => new Array<number>(n + 1).fill(0));
  for (let i = m - 1; i >= 0; i -= 1) {
    for (let j = n - 1; j >= 0; j -= 1) {
      dp[i]![j] =
        before[i] === after[j]
          ? dp[i + 1]![j + 1]! + 1
          : Math.max(dp[i + 1]![j]!, dp[i]![j + 1]!);
    }
  }

  const out: LineDiffRow[] = [];
  let i = 0;
  let j = 0;
  while (i < m && j < n) {
    if (before[i] === after[j]) {
      out.push({ kind: "same", text: before[i]! });
      i += 1;
      j += 1;
    } else if (dp[i + 1]![j]! >= dp[i]![j + 1]!) {
      out.push({ kind: "remove", text: before[i]! });
      i += 1;
    } else {
      out.push({ kind: "add", text: after[j]! });
      j += 1;
    }
  }
  while (i < m) {
    out.push({ kind: "remove", text: before[i]! });
    i += 1;
  }
  while (j < n) {
    out.push({ kind: "add", text: after[j]! });
    j += 1;
  }
  return out;
}
