import { activeThemeStyle, cgearChamferFrameStyles, cgearChamferStyle } from "./cgearTheme";
import { FileQuoteLinks } from "./FileQuoteLinks";
import { FileReadResult } from "./FileReadResult";
import { fileReadExcerpt } from "./fileReadExcerpt";
import { SecretRequestCard } from "./SecretRequestCard";
import type { SecretRequestItem } from "./secretRequest";
import type { JumpRequest } from "./jumpRequest";
import type { Accessor, Bounds, ListRef, Modifiers, ScrollEvent, ScrollRef, ViewRef, ViewToken } from "nsh";
import {
  batch,
  cleanup,
  computed,
  createMotion,
  effect,
  Image,
  keymap,
  List,
  reduceMotion,
  Scroll,
  signal,
  Text,
  untracked,
  View,
  windowSize,
} from "nsh";
import {
  Dialog,
  TextView,
  type TextViewDocument,
  type TextViewInline,
  type TextViewRange,
  type TextViewRef,
  type TextViewSelectionEvent,
} from "nsh/base";
import {
  Alert,
  AlertDescription,
  AlertTitle,
  Attachment,
  AttachmentContent,
  AttachmentDescription,
  AttachmentGroup,
  AttachmentMedia,
  AttachmentTitle,
  AttachmentTrigger,
  Bubble,
  BubbleContent,
  Card,
  Collapsible,
  CollapsibleContent,
  CollapsibleTrigger,
  Empty,
  EmptyDescription,
  EmptyHeader,
  EmptyMedia,
  EmptyTitle,
  Marker,
  MarkerContent,
  MarkerIcon,
  Message,
  MessageContent,
  MessageFooter,
  Separator,
  Spinner,
  toast,
  Tooltip,
  TooltipContent,
} from "nsh-shadcn";

import type {
  ChatAttachment,
  FileContent,
  FileWriteRequest,
  FileWriteResult,
  InteractionMode,
  RunId,
  RunRecord,
  DelegationContextRecord,
  ThreadDetail,
  ThreadId,
  ToolCallStatus,
  TurnItem,
  TurnItemId,
} from "../contracts";
import type { OutputFrame } from "../runtime/commandOutput";
import type { ClientRegistry } from "../runtime";
import { onThreadRemoved } from "../runtime/environmentStore";
import { onEnvironmentForgotten } from "../runtime/storage";
import {
  classifyMediaKind,
  inferAttachmentMimeFromId,
  isEnvironmentPinned,
  mediaKindIconName,
  resolveAttachmentImageUrl,
  resolveAttachmentImageUrlState,
  resolveWorkspaceRawFileUrlState,
} from "./attachmentMedia";
import {
  AttachmentPreviewDialog,
  buildMediaPreviewItemFromAttachment,
  type MediaPreviewItem,
} from "./AttachmentPreviewDialog";
import { writeTextToClipboard } from "./clipboard";
import { openExternalUrl } from "./externalUrl";
import { classifyMarkdownLinkUrl } from "./chatMarkdownLinks";
import { parseCgearThreadLink, resolveCgearThreadLink } from "./needsYouLogic";
import { isTopicLeadThread, resolveEffectiveProjectId } from "./topicUiLogic";
import { resolveProposeTopicMemoryTopicId } from "./topicMemoryCandidateLogic";
import {
  FileQuickPreviewDialog,
  type FileQuickPreviewTarget,
} from "./FileQuickPreviewDialog";
import { resolveActiveToolMotion, resolveChevronRotateDeg } from "./iconMotion";
import { HoverBaseButton, UiIcon, UiIconButton, type IconName } from "./icons";
import {
  classifyNonUserTimelineMessage,
  describeError,
  dispatchChecked,
  formatBytes,
  formatClock,
  formatPayload,
  requestKindLabel,
  requestStatusMeta,
  type NonUserTimelineMessageMeta,
} from "./logic";
import { UsageLimitRecoveryBanner } from "./UsageLimitRecoveryBanner";
import { LayerfsMountErrorBanner } from "./LayerfsWorkspaceActions";
import {
  buildForkThreadOptions,
  isLayerfsMountError,
  isLayerfsWorkspace,
  resolveForkTurnActionMeta,
  type ForkTurnActionMeta,
} from "./layerfsWorkspaceLogic";
import { UiBadge, UiButton, UiErrorBanner, UiTooltip } from "./primitives";
import { formatCompactTurnUsage, formatUsageTooltipLines } from "./tokenUsageFormat";
import {
  TIMELINE_MINIMAP_MIN_ITEMS,
  deriveTimelineMinimapItems,
  estimateTimelineVisibleRange,
  resolveTimelineMinimapCurrentIndex,
} from "./timelineMinimapLogic";
import {
  deriveDelegationNotification,
  planWakeFolds,
  isSubagentReturnMessage,
  isVisibleWhileRunQueued,
  type TimelineDelegationNotification,
} from "./timelineNotifications";
import { SIDEBAR_NARROW_BREAKPOINT } from "./workspaceLayout";
import { TimelineMinimap } from "./TimelineMinimap";
import {
  buildTimelineItemIndexMap,
  findTimelineRowIndexForItem,
  resolveVisibleTurnItemRange,
  shareTimelineSegments,
  verticalToViewPosition,
  firstItemIdOfRow,
} from "./timelineListRows";
import {
  resolveRestore,
  timelineReadingStore,
  TimelineReadingSession,
  type ReadingScope,
} from "./timelineReadingState";
import {
  advanceStreamingReveal,
  ASSISTANT_MESSAGE_ENTRANCE_INITIAL,
  ASSISTANT_MESSAGE_ENTRANCE_SPEC,
  createTimelineEntranceTracker,
  resolveRevealedStreamingText,
  STREAM_REVEAL_FRAME_MS,
  USER_MESSAGE_ENTRANCE_INITIAL,
  USER_MESSAGE_ENTRANCE_SPEC,
} from "./timelineMotion";
import {
  hasInlineColorCode,
  parseCssColorLiteral,
  splitTextWithInlineColorCodes,
} from "./colorSwatchLogic";
import {
  COLOR_SWATCH_CUSTOM_NAME,
  isSafeMarkdownLinkUrl,
  resolveMarkdownImageTarget,
  type HtmlPreviewRequest,
} from "./markdownExtensionsLogic";
import { HtmlRenderFrame } from "./HtmlRenderFrame";
import { parseHtmlRenderCard, type HtmlRenderCardData } from "./htmlRenderCards";
import { HtmlPreviewDialog, InlineColorSwatch, TimelineMarkdown } from "./MarkdownExtensions";
import {
  ASSISTANT_CITATION_HIGHLIGHT_TOTAL_MS,
  AssistantCitationEmbed,
  AssistantSelectionToolbar,
} from "./AssistantCitation";
import {
  assistantCitationToPendingQuote,
  createAssistantCitationFromMessage,
  createAssistantCitationFromSelection,
  decodeAssistantCitationSourceTestId,
  encodeAssistantCitationSourceTestId,
  findAssistantCitationText,
  findExactCitationUtf16Range,
  splitTextWithAssistantCitations,
  type AssistantCitation,
  type AssistantCitationJumpRequest,
} from "./assistantCitations";
import {
  buildPlanCitationJumpKey,
  isPlanModeTurn,
  splitAssistantMessagePlanSegments,
} from "./proposedPlan";
import {
  classifyToolCallItem,
  extractReadableToolOutput,
  extractToolCallPaths,
  extractToolCommandPreview,
  extractToolSummary,
  formatDisplayFilePath,
  resolveToolCallPresentation,
  type ToolCallCategory,
} from "./toolCallPresentation";
import { ProposedPlanCard } from "./ProposedPlanCard";
import { DelegationContextCard } from "./DelegationContextCard";
import { TopicHandoffCard } from "./TopicHandoffCard";
import {
  deriveTopicHandoffCard,
  resolveTopicHandoffJumpThreadId,
  type TopicHandoffCardModel,
} from "./topicHandoffLogic";
import { ThreadFindBar } from "./ThreadFindBar";
import { TopicOnboardingEmptyState } from "./TopicOnboardingEmptyState";
import { isEmptyTopicLeadThread, type StarterPromptSendRequest } from "./topicOnboardingLogic";
import {
  extractTurnItemSearchText,
  findMatches,
  indexTurnItems,
  nextMatchIndex,
  prevMatchIndex,
} from "./threadFindLogic";

export type QuotedSnippet = { text: string; author: string };

export interface TimelineVimController {
  scrollBy: (delta: number) => void;
  scrollToTop: () => void;
  scrollToBottom: () => void;
  jumpTurn: (direction: -1 | 1, count?: number) => void;
  openSearch: () => void;
}

/** Where a Timeline jump request lands: a turn item or a cited assistant message. */
export type TimelineJumpTarget =
  | { readonly kind: "item"; readonly itemId: TurnItemId }
  | { readonly kind: "citation"; readonly citation: AssistantCitation };

export interface TimelineProps {
  registry: ClientRegistry;
  threadId?: ThreadId | null;
  embedded?: boolean;
  onOpenFile?: (path: string, line?: number) => void;
  onOpenPullRequest?: (target: { reference: string; url?: string }) => void;
  onOpenIssue?: (target: {
    number: number;
    host: string;
    repository: string;
    url: string;
    title?: string;
  }) => void;
  onOpenTopicOverview?: () => void;
  focusedEditor?: () => { focus: () => void } | null;
  onQuoteText?: (quote: QuotedSnippet) => void;
  onQuoteCitation?: (citation: AssistantCitation, options?: { openComment?: boolean; sourceBounds?: Bounds }) => void;
  onAskInSideChat?: (citation: AssistantCitation) => void;
  onJumpToCitation?: (citation: AssistantCitation) => void;
  /** The pending item or citation jump. Call `onJumpHandled` once it ran. */
  jumpRequest?: JumpRequest<TimelineJumpTarget> | null;
  onJumpHandled?: (nonce: number) => void;
  onOpenThread?: (threadId: ThreadId | null) => void;
  citationEditorOpen?: boolean;
  modalOpen?: boolean;
  onVimController?: (controller: TimelineVimController | null) => void;
  sendingStarterPrompt?: boolean;
  onboardingDismissed?: boolean;
  onSelectStarterPrompt?: (request: StarterPromptSendRequest) => void;
  /** Shows this thread detail read-only, such as a linked host's thread relayed by a peer link. */
  remoteDetail?: ThreadDetail | null;
}

type UserMessageItem = Extract<TurnItem, { type: "user_message" }>;
type AssistantMessageItem = Extract<TurnItem, { type: "assistant_message" }>;
type ReasoningItem = Extract<TurnItem, { type: "reasoning" }>;
type ToolCallItem = Extract<TurnItem, { type: "tool_call" }>;
type RuntimeRequestItem = Extract<TurnItem, { type: "runtime_request" }>;
type ErrorItem = Extract<TurnItem, { type: "error" }>;
type SystemNoteItem = Extract<TurnItem, { type: "system_note" }>;
export type WorkLogItem = ReasoningItem | ToolCallItem;
type NonWorkLogItem = Exclude<TurnItem, WorkLogItem>;

type TimelineSegment =
  | {
      kind: "work_group";
      key: string;
      items: WorkLogItem[];
      running: boolean;
      hasFailure: boolean;
      summary: string;
      liveLabel: string;
      liveIcon: IconName;
      hasSearchMatch: boolean;
      hasActiveSearchMatch: boolean;
      spacingClass: string;
    }
  | {
      kind: "item";
      key: string;
      item: NonWorkLogItem;
      groupedWithPrevious: boolean;
      groupedWithNext: boolean;
      isLatestAssistant: boolean;
      spacingClass: string;
    }
  | {
      kind: "delegation_notifications";
      key: string;
      notifications: readonly TimelineDelegationNotification[];
      folded?: boolean;
      spacingClass: string;
    }
  | {
      kind: "topic_handoff";
      key: string;
      card: TopicHandoffCardModel;
      hasSearchMatch: boolean;
      hasActiveSearchMatch: boolean;
      spacingClass: string;
    };

function formatRelativeTimestamp(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return "";
  const diffSec = Math.round((Date.now() - date.getTime()) / 1000);
  if (diffSec < 45) return "just now";
  const diffMin = Math.round(diffSec / 60);
  if (diffMin < 60) return `${diffMin}m ago`;
  const diffHour = Math.round(diffMin / 60);
  if (diffHour < 24) return `${diffHour}h ago`;
  return formatClock(iso);
}

function openExternalBrowserUrl(url: string): void {
  const trimmed = url.trim();
  if (trimmed === "" || !/^https?:\/\//i.test(trimmed) || !isSafeMarkdownLinkUrl(trimmed)) return;
  void openExternalUrl(trimmed);
}

function userMessageAuthor(item: UserMessageItem): string {
  return item.createdBy === "user"
    ? "You"
    : item.senderThreadId !== undefined
      ? "Delegated agent"
      : "Agent";
}

function firstLinePreview(text: string, maxLen = 96): string {
  const line = text
    .split(/\r?\n/)
    .map((entry) => entry.trim())
    .find((entry) => entry !== "");
  if (line === undefined) return "";
  return line.length > maxLen ? `${line.slice(0, maxLen)}…` : line;
}

function isWorkLogItem(item: TurnItem): item is WorkLogItem {
  return item.type === "reasoning" || item.type === "tool_call";
}

export function summarizeWorkGroup(entries: readonly WorkLogItem[]): {
  summary: string;
  running: boolean;
  hasFailure: boolean;
  liveLabel: string;
  liveIcon: IconName;
} {
  let reads = 0;
  let searches = 0;
  let edits = 0;
  let commands = 0;
  let tools = 0;
  let thoughts = 0;
  let running = false;
  let hasFailure = false;
  let activeEntry: WorkLogItem | null = null;

  for (const entry of entries) {
    if (entry.type === "reasoning") {
      thoughts += 1;
      if (entry.streaming) {
        running = true;
        activeEntry = entry;
      }
    } else {
      const category = classifyToolCallItem(entry);
      if (category === "read") reads += 1;
      else if (category === "search") searches += 1;
      else if (category === "edit") edits += 1;
      else if (category === "command") commands += 1;
      else tools += 1;

      if (entry.status === "inProgress" || entry.status === "pending") {
        running = true;
        activeEntry = entry;
      }
      if (entry.status === "failed" || (entry.exitCode !== undefined && entry.exitCode !== 0)) {
        hasFailure = true;
      }
    }
  }

  const toolCount = reads + searches + edits + commands + tools;
  let summary: string;
  if (toolCount === 0) {
    summary = thoughts > 1 ? `Thought · ${thoughts} steps` : "Thought";
  } else if (reads === 0 && searches === 0 && edits === 0 && commands === 0) {
    summary =
      thoughts > 0
        ? `Thought · ${tools} tool call${tools === 1 ? "" : "s"}`
        : `Ran ${tools} tool call${tools === 1 ? "" : "s"}`;
  } else {
    const parts: string[] = [];
    if (reads > 0) parts.push(`explored ${reads} file${reads === 1 ? "" : "s"}`);
    if (searches > 0) parts.push(`searched ${searches} time${searches === 1 ? "" : "s"}`);
    if (edits > 0) parts.push(`edited ${edits} file${edits === 1 ? "" : "s"}`);
    if (commands > 0) parts.push(`ran ${commands} command${commands === 1 ? "" : "s"}`);
    if (tools > 0) parts.push(`used ${tools} tool${tools === 1 ? "" : "s"}`);
    const joined = parts.join(", ");
    summary = joined.charAt(0).toUpperCase() + joined.slice(1);
  }

  const fallbackEntry = activeEntry ?? entries[entries.length - 1] ?? null;
  let liveLabel = "Working…";
  let liveIcon: IconName = "sparkles";
  if (fallbackEntry !== null) {
    if (fallbackEntry.type === "reasoning") {
      liveLabel = fallbackEntry.streaming ? "Thinking…" : "Thought";
      liveIcon = "sparkles";
    } else {
      const category = classifyToolCallItem(fallbackEntry);
      const summaryText = extractToolSummary(fallbackEntry.input);
      const cmd = extractToolCommandPreview(fallbackEntry.input, fallbackEntry.toolName);
      const paths = extractToolCallPaths(fallbackEntry.input);
      const pres = resolveToolCallPresentation(fallbackEntry);
      if (cmd !== null) {
        const text = summaryText ?? cmd;
        const preview = text.length > 72 ? `${text.slice(0, 72)}…` : text;
        liveLabel = `Running ${preview}…`;
        liveIcon = "terminal";
      } else if (category === "search") {
        liveLabel = `Running ${pres.label}…`;
        liveIcon = "search";
      } else if (paths[0] !== undefined) {
        liveLabel = `Running ${pres.label} ${paths[0]}…`;
        liveIcon = "fileCode";
      } else {
        liveLabel = `Running ${pres.label}…`;
        liveIcon = "wrench";
      }
    }
  }

  return { summary, running, hasFailure, liveLabel, liveIcon };
}

function toolStatusDotClass(status: ToolCallStatus): Record<string, boolean> {
  return {
    "bg-emerald-500": status === "completed",
    "bg-sky-500": status === "inProgress",
    "bg-red-500": status === "failed",
    "bg-amber-500": status === "declined",
    "bg-muted-foreground/50": status === "pending" || status === "cancelled",
  };
}

function toolIconName(
  command: string | null,
  paths: string[],
  category?: ToolCallCategory,
): IconName {
  if (command !== null) return "terminal";
  if (category === "search") return "search";
  if (paths.length > 0) return "fileCode";
  return "wrench";
}

interface TimelineDomNodeLike {
  parentElement?: TimelineDomElementLike | null;
  parentNode?: TimelineDomNodeLike | null;
  nodeType?: number;
  textContent?: string | null;
}

interface TimelineDomElementLike extends TimelineDomNodeLike {
  dataset?: { testid?: string };
  getAttribute?: (name: string) => string | null;
}

interface TimelineDomRangeLike {
  collapsed?: boolean;
  startContainer?: TimelineDomNodeLike | null;
  endContainer?: TimelineDomNodeLike | null;
  startOffset?: number;
  endOffset?: number;
  setStart?: (node: TimelineDomNodeLike, offset: number) => void;
  setEnd?: (node: TimelineDomNodeLike, offset: number) => void;
  toString?: () => string;
}

interface TimelineBrowserSelection {
  rangeCount?: number;
  isCollapsed?: boolean;
  getRangeAt?: (index: number) => TimelineDomRangeLike;
  toString?: () => string;
  removeAllRanges?: () => void;
}

interface TimelineBrowserDocument {
  addEventListener?: (type: string, fn: (event: unknown) => void) => void;
  removeEventListener?: (type: string, fn: (event: unknown) => void) => void;
  createRange?: () => TimelineDomRangeLike;
  activeElement?: { tagName?: string; focus?: () => void; isConnected?: boolean } | null;
}

interface TimelineBrowserGlobal {
  addEventListener?: (type: string, fn: (event: unknown) => void, capture?: boolean) => void;
  removeEventListener?: (type: string, fn: (event: unknown) => void, capture?: boolean) => void;
  getSelection?: () => TimelineBrowserSelection | string | null | undefined;
  document?: TimelineBrowserDocument;
}

interface SelectionQuoteState {
  text: string;
  citation: AssistantCitation | null;
}

interface AssistantSelectionSnapshot {
  text: string;
  citation: AssistantCitation;
  pageBounds: Bounds;
  messageId: TurnItemId;
  segmentIndex: number;
  start: number;
}

interface CitationTextHighlight {
  messageId: TurnItemId;
  segmentIndex: number;
  range: TextViewRange;
}

const CITATION_SEARCH_HIGHLIGHT_CLASSES = {
  searchMatch: "rounded-sm bg-amber-500/35",
  currentSearchMatch: "rounded-sm bg-amber-500/55",
};

function hasNonEmptyBounds(bounds: Bounds | null | undefined): bounds is Bounds {
  return (
    bounds !== null &&
    bounds !== undefined &&
    (bounds.size.width > 0 || bounds.size.height > 0)
  );
}

function findAssistantSourceAncestor(
  node: TimelineDomNodeLike | null | undefined,
): { element: TimelineDomElementLike; testId: string } | null {
  let current: TimelineDomNodeLike | null | undefined = node;
  while (current !== null && current !== undefined) {
    const asEl = current as TimelineDomElementLike;
    const testId =
      typeof asEl.dataset?.testid === "string"
        ? asEl.dataset.testid
        : typeof asEl.getAttribute === "function"
          ? asEl.getAttribute("data-testid")
          : null;
    if (
      typeof testId === "string" &&
      decodeAssistantCitationSourceTestId(testId) !== null
    ) {
      return { element: asEl, testId };
    }
    current = asEl.parentElement ?? asEl.parentNode;
  }
  return null;
}

function citationMatchesMessageText(
  messageText: string,
  citation: AssistantCitation,
): boolean {
  if (findAssistantCitationText(messageText, citation) !== null) return true;
  const strippedMessage = messageText.replace(/[`*_~>#]/g, "").replace(/\s+/g, " ");
  const strippedQuote = citation.text.replace(/[`*_~>#]/g, "").replace(/\s+/g, " ");
  return strippedQuote.trim() !== "" && strippedMessage.includes(strippedQuote);
}

// Module level: reading state outlives the component, and so does its cleanup.
onEnvironmentForgotten((environmentId) => timelineReadingStore.forgetEnvironment(environmentId));
onThreadRemoved((environmentId, threadId) =>
  timelineReadingStore.forgetThread(environmentId, threadId),
);

const ESTIMATED_ROW_HEIGHT = 120;
const FOLLOW_THRESHOLD = 32;

export function Timeline(props: TimelineProps) {
  const stickToBottom = signal(true);
  const loadingEarlier = signal(false);
  const loadEarlierError = signal<string | null>(null);
  const forkError = signal<string | null>(null);
  const forkingRunId = signal<RunId | null>(null);
  const searchOpen = signal(false);
  const searchQuery = signal("");
  const activeMatchIndex = signal(0);
  const searchFocusRequestId = signal(0);
  const selectionQuote = signal<SelectionQuoteState | null>(null);
  const toolbarSelection = signal<AssistantSelectionSnapshot | null>(null);
  const citationHighlight = signal<CitationTextHighlight | null>(null);
  const citationNotice = signal<{ tone: "warning" | "info"; message: string } | null>(null);
  // Keyed by item id: a work group's row key changes when earlier items are prepended.
  const expandedWorkItems = signal<Record<TurnItemId, boolean>>({});
  const expandedDelegationNotifications = signal<Record<TurnItemId, boolean>>({});
  const highlightedItemId = signal<TurnItemId | null>(null);
  const minimapVisibleStart = signal<number | null>(null);
  const minimapVisibleEnd = signal<number | null>(null);
  const minimapCurrentIndex = signal<number | null>(null);
  const minimapAtEnd = signal(true);
  const minimapContainerHeight = signal(0);
  const minimapSideGutter = signal(48);
  // Ref callbacks may run before the context reset effect. Scope on access
  // so that a reset cannot discard refs already mounted for the new thread.
  let refsContext: string | undefined;
  const mountedRows = new Map<string, ViewRef>();
  const mountedAssistantTextViews = new Map<string, TextViewRef>();
  const itemRefs = () => {
    const key = timelineContext();
    if (refsContext !== key) {
      mountedRows.clear();
      mountedAssistantTextViews.clear();
      refsContext = key;
    }
    return mountedRows;
  };
  const assistantTextViews = () => {
    const key = timelineContext();
    if (refsContext !== key) {
      mountedRows.clear();
      mountedAssistantTextViews.clear();
      refsContext = key;
    }
    return mountedAssistantTextViews;
  };
  const registerItemRef = (id: string, node: ViewRef) => {
    itemRefs().set(id, node);
  };
  const unregisterItemRef = (id: string, node: ViewRef) => {
    const map = itemRefs();
    if (map.get(id) === node) map.delete(id);
  };
  const registerAssistantTextView = (
    messageId: TurnItemId,
    segmentIndex: number,
    ref: TextViewRef,
  ) => {
    assistantTextViews().set(`${messageId}:${segmentIndex}`, ref);
  };
  const unregisterAssistantTextView = (
    messageId: TurnItemId,
    segmentIndex: number,
    ref: TextViewRef,
  ) => {
    const key = `${messageId}:${segmentIndex}`;
    const map = assistantTextViews();
    if (map.get(key) === ref) map.delete(key);
  };
  let listRef: ListRef | undefined;
  let lastScrollOffsetY = 0;
  let lastViewportHeight = 600;
  let lastContentHeight = 0;
  let lastContext: string | null = null;
  let lastScrolledListContext: string | null = null;
  const readyContext = signal<string | null>(null);
  let escapePreviewTimer: ReturnType<typeof setTimeout> | null = null;
  let minimapConsumedEscape = false;
  let highlightTimer: ReturnType<typeof setTimeout> | null = null;
  let citationHighlightTimer: ReturnType<typeof setTimeout> | null = null;
  let toolbarClearTimer: ReturnType<typeof setTimeout> | null = null;
  let toolbarPointerInside = false;
  let nativeDragStart: { x: number; y: number } | null = null;
  let nativeDragLatest: { x: number; y: number } | null = null;
  let selectionWasDragging = false;
  let dblClickRefreshTimer: ReturnType<typeof setTimeout> | null = null;
  let requestedScrollTimer: ReturnType<typeof setTimeout> | null = null;
  let searchScrollTimer: ReturnType<typeof setTimeout> | null = null;
  let anchorScrollTimer: ReturnType<typeof setTimeout> | null = null;
  let lastRequestedKey: string | null = null;
  let lastJumpCursorId: string | null = null;
  let lastCitationKey: string | null = null;
  let lastCitationCursorId: string | null = null;
  let lastScrolledSearchKey: string | null = null;
  const requestedItemId = (): TurnItemId | null => {
    const request = props.jumpRequest ?? null;
    return request?.target.kind === "item" ? request.target.itemId : null;
  };
  const requestedCitation = (): AssistantCitationJumpRequest | null => {
    const request = props.jumpRequest ?? null;
    return request?.target.kind === "citation"
      ? { citation: request.target.citation, activation: request.nonce }
      : null;
  };
  const finishJump = (kind: TimelineJumpTarget["kind"]) => {
    const request = untracked(() => props.jumpRequest ?? null);
    if (request !== null && request.target.kind === kind) props.onJumpHandled?.(request.nonce);
  };
  let pendingPaginationAnchor: { threadId: ThreadId; itemId: TurnItemId; prevCount: number } | null =
    null;
  const readingSession = new TimelineReadingSession(timelineReadingStore);
  const entranceTracker = createTimelineEntranceTracker();
  let restoreTimer: ReturnType<typeof setTimeout> | null = null;
  let savedFocusBeforeSearch: { focus?: () => void; isConnected?: boolean } | null = null;

  const clearHighlightTimer = () => {
    if (highlightTimer !== null) {
      clearTimeout(highlightTimer);
      highlightTimer = null;
    }
  };

  const clearCitationHighlightTimer = () => {
    if (citationHighlightTimer !== null) {
      clearTimeout(citationHighlightTimer);
      citationHighlightTimer = null;
    }
  };

  const clearToolbarClearTimer = () => {
    if (toolbarClearTimer !== null) {
      clearTimeout(toolbarClearTimer);
      toolbarClearTimer = null;
    }
  };

  const clearRequestedScrollTimer = () => {
    if (requestedScrollTimer !== null) {
      clearTimeout(requestedScrollTimer);
      requestedScrollTimer = null;
    }
  };

  const clearSearchScrollTimer = () => {
    if (searchScrollTimer !== null) {
      clearTimeout(searchScrollTimer);
      searchScrollTimer = null;
    }
  };

  const clearAnchorScrollTimer = () => {
    if (anchorScrollTimer !== null) {
      clearTimeout(anchorScrollTimer);
      anchorScrollTimer = null;
    }
  };

  const clearRestoreTimer = () => {
    if (restoreTimer !== null) {
      clearTimeout(restoreTimer);
      restoreTimer = null;
    }
  };

  const cancelRestore = () => {
    clearRestoreTimer();
    readingSession.cancelRestore();
  };

  const store = computed(() => props.registry.activeStore());
  // A remote thread read through a peer link has no environment to act on from here: files,
  // attachments, forks and history pages stay on its execution host until the user connects.
  const readOnly = () => props.remoteDetail !== undefined;
  const actionEnvironmentId = computed(() =>
    readOnly() ? null : props.registry.activeEnvironmentId(),
  );
  const previewMedia = signal<MediaPreviewItem | null>(null);
  const quickPreviewFile = signal<FileQuickPreviewTarget | null>(null);
  const htmlPreview = signal<HtmlPreviewRequest | null>(null);
  const planSaveDialogOpenCount = signal(0);
  const planSaveDialogOpen = computed(() => planSaveDialogOpenCount() > 0);
  const activeCitationExpand = signal<{ messageId: TurnItemId; key: string } | null>(null);
  const onPlanSaveDialogOpenChange = (open: boolean) => {
    planSaveDialogOpenCount.update((count) => Math.max(0, count + (open ? 1 : -1)));
  };

  const resolveAttachmentImageSrc = (attachment: ChatAttachment): string | null => {
    if (!attachment.mimeType.toLowerCase().startsWith("image/")) return null;
    if (attachment.dataBase64 !== undefined && attachment.dataBase64.trim() !== "") {
      return `data:${attachment.mimeType};base64,${attachment.dataBase64}`;
    }
    if (attachment.filePath !== undefined) return null;
    const envId = actionEnvironmentId();
    if (envId === null) return null;
    return resolveAttachmentImageUrl(props.registry, envId, attachment.id, attachment.mimeType);
  };

  const openAttachmentPreview = (attachment: ChatAttachment, src?: string | null) => {
    const item = buildMediaPreviewItemFromAttachment(attachment, {
      registry: props.registry,
      environmentId: actionEnvironmentId(),
      threadId: targetThreadId(),
    });
    if (src !== undefined && src !== null && src !== "") {
      item.src = src;
      if (item.downloadUrl === null || item.downloadUrl === undefined) {
        item.downloadUrl = src;
      }
    }
    previewMedia.set(item);
  };

  const resolveMarkdownImage = (target: string) =>
    resolveMarkdownImageTarget(target, {
      workspaceRoot: workspaceRoot(),
      resolveAttachmentState: (attachmentId) => {
        const envId = actionEnvironmentId();
        if (envId === null) return { status: "unavailable", url: null };
        return resolveAttachmentImageUrlState(
          props.registry,
          envId,
          attachmentId,
          inferAttachmentMimeFromId(attachmentId) ?? "image/png",
        );
      },
      resolveWorkspaceFileState: (relativePath) => {
        const envId = actionEnvironmentId();
        const tid = targetThreadId();
        if (envId === null || tid === null) return { status: "unavailable", url: null };
        return resolveWorkspaceRawFileUrlState(props.registry, envId, tid, relativePath);
      },
    });

  const openMarkdownImagePreview = (image: {
    url: string;
    alt: string;
    path?: string;
    attachmentId?: string;
  }) => {
    previewMedia.set({
      id: `md-img:${image.attachmentId ?? image.path ?? image.url}`,
      name: image.alt || image.path || image.attachmentId || "Image",
      mimeType: image.url.startsWith("data:")
        ? (image.url.slice(5).split(";", 1)[0] ?? "image/png")
        : image.attachmentId !== undefined
          ? (inferAttachmentMimeFromId(image.attachmentId) ?? "image/png")
          : undefined,
      src: image.url,
      downloadUrl: image.url,
      ...(image.path !== undefined ? { filePath: image.path } : {}),
      ...(image.attachmentId !== undefined ? { attachmentId: image.attachmentId } : {}),
      environmentId: actionEnvironmentId(),
      threadId: targetThreadId(),
    });
  };

  const targetThreadId = computed<ThreadId | null>(() =>
    props.threadId !== undefined ? props.threadId : props.registry.activeThreadId(),
  );
  const timelineContext = computed(() =>
    JSON.stringify([props.registry.activeEnvironmentId(), targetThreadId()]),
  );
  const detail = computed(() => {
    if (props.remoteDetail !== undefined) return props.remoteDetail;
    const id = targetThreadId();
    return id !== null ? (store()?.getThreadDetailForStructure(id) ?? null) : null;
  });
  const getStreamingItemText = (itemId: TurnItemId, fallbackText: string): string => {
    if (props.remoteDetail !== undefined) return fallbackText;
    const id = targetThreadId();
    if (id === null) return fallbackText;
    return store()?.getStreamingItemText(id, itemId, fallbackText) ?? fallbackText;
  };
  const thread = computed(() => {
    const currentDetail = detail();
    if (currentDetail !== null) return currentDetail.thread;
    const id = targetThreadId();
    if (id === null) return null;
    return store()?.threads().find((entry) => entry.id === id) ?? null;
  });
  const limitRecovery = computed(() => (readOnly() ? null : (thread()?.limitRecovery ?? null)));
  const retryLimitRecoveryNow = async () => {
    const envId = actionEnvironmentId();
    const tid = targetThreadId();
    if (envId === null || tid === null) return;
    await props.registry.retryUsageLimitRecoveryNow(envId, tid);
  };
  const cancelLimitRecovery = async () => {
    const envId = actionEnvironmentId();
    const tid = targetThreadId();
    if (envId === null || tid === null) return;
    await props.registry.cancelUsageLimitRecovery(envId, tid);
  };
  const activeTopic = computed(() => {
    const tid = targetThreadId();
    const currentStore = store();
    if (tid === null || currentStore === null) return null;
    return currentStore.getTopicByLeadThreadId(tid);
  });
  const isTopicLead = computed(() =>
    isTopicLeadThread({
      threadId: targetThreadId(),
      topicByLeadThread: activeTopic(),
    }),
  );
  const topicByParentLeadThread = computed(() => {
    const parentId = thread()?.lineage.parentThreadId;
    const currentStore = store();
    if (!parentId || currentStore === null) return null;
    return currentStore.getTopicByLeadThreadId(parentId);
  });
  const proposeTopicMemoryTopicId = computed(() =>
    resolveProposeTopicMemoryTopicId({
      readOnly: readOnly(),
      thread: thread(),
      topicByLeadThread: activeTopic(),
      topicByParentLeadThread: topicByParentLeadThread(),
      delegationContexts: detail()?.delegationContexts,
    }),
  );
  const proposingMemoryItemId = signal<TurnItemId | null>(null);
  const proposeTopicMemory = async (item: AssistantMessageItem) => {
    const envId = actionEnvironmentId();
    const tid = targetThreadId();
    const topicId = proposeTopicMemoryTopicId();
    if (envId === null || tid === null || topicId === null) return;
    if (proposingMemoryItemId() !== null) return;
    proposingMemoryItemId.set(item.id);
    try {
      const candidateId = `tmemc_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
      await dispatchChecked(props.registry, envId, {
        type: "topicMemoryCandidatePropose",
        candidateId,
        topicId,
        sourceThreadId: tid,
        sourceMessageId: item.id,
      });
      toast.success("Topic Memory candidate created — review in Topic Overview → Memory");
    } catch (err) {
      toast.error(describeError(err));
    } finally {
      proposingMemoryItemId.set(null);
    }
  };
  const effectiveProjectId = computed(() =>
    resolveEffectiveProjectId({
      thread: thread(),
      topicByLeadThread: activeTopic(),
      projects: store()?.projects(),
      fallbackProjectId: null,
    }),
  );
  const needsBoundProject = computed(() => isTopicLead() && effectiveProjectId() === null);
  const workspaceRoot = computed<string | null>(() => {
    const activeThread = thread();
    if (activeThread === null) return null;
    if (isTopicLead()) {
      const pid = effectiveProjectId();
      if (pid === null) return null;
      return store()?.projects().find((project) => project.id === pid)?.workspaceRoot ?? null;
    }
    if (activeThread.workspace?.rootPath) return activeThread.workspace.rootPath;
    return (
      store()?.projects().find((project) => project.id === activeThread.projectId)?.workspaceRoot ??
      null
    );
  });
  const projectTitle = computed<string | null>(() => {
    const activeThread = thread();
    if (activeThread === null) return null;
    const pid = effectiveProjectId();
    if (pid === null) return null;
    return store()?.projects().find((project) => project.id === pid)?.title ?? null;
  });
  const defaultRepo = computed<string | null>(() => {
    if (needsBoundProject()) return null;
    const envId = actionEnvironmentId();
    const tid = targetThreadId();
    if (envId === null || tid === null) return null;
    return props.registry.getThreadPullRequest(envId, tid)?.pullRequest?.repo ?? null;
  });
  const openFileFromChat = (
    path: string,
    line?: number,
    options?: { endLine?: number; column?: number; openInPanel?: boolean },
  ) => {
    const trimmed = path.trim();
    if (trimmed === "") return;
    if (options?.openInPanel === true && !needsBoundProject()) {
      props.onOpenFile?.(trimmed, line);
      return;
    }
    const mediaKind = classifyMediaKind(undefined, trimmed);
    if (
      mediaKind === "image" ||
      mediaKind === "video" ||
      mediaKind === "audio" ||
      mediaKind === "pdf"
    ) {
      const name = trimmed.split(/[\\/]/).filter(Boolean).pop() ?? trimmed;
      previewMedia.set({
        id: trimmed,
        name,
        filePath: trimmed,
        environmentId: actionEnvironmentId(),
        threadId: targetThreadId(),
      });
      return;
    }
    quickPreviewFile.set({
      path: trimmed,
      ...(line !== undefined ? { line } : {}),
      ...(options?.endLine !== undefined ? { endLine: options.endLine } : {}),
      ...(options?.column !== undefined ? { column: options.column } : {}),
    });
  };
  const handleChatLinkPress = (url: string, modifiers?: Modifiers) => {
    // Anti-hallucination cgear://thread/<id> deep links: only navigate if the thread exists
    // and is non-archived in the active environment store.
    if (parseCgearThreadLink(url) !== null) {
      const envId = actionEnvironmentId();
      if (envId !== null) {
        const resolved = resolveCgearThreadLink(url, store()?.threads() ?? []);
        if (resolved !== null) {
          props.registry.selectEnvironmentProjectThread(envId, resolved.projectId, resolved.id);
        }
      }
      return;
    }
    const target = classifyMarkdownLinkUrl(url);
    if (target === null) return;
    const externalMod = Boolean(modifiers?.platform || modifiers?.control);
    switch (target.kind) {
      case "file":
        openFileFromChat(target.path, target.line, {
          endLine: target.endLine,
          column: target.column,
          openInPanel: externalMod,
        });
        return;
      case "pullRequest":
        if (externalMod || props.onOpenPullRequest === undefined) {
          if (target.url !== undefined) openExternalBrowserUrl(target.url);
          return;
        }
        props.onOpenPullRequest({
          reference: target.reference,
          ...(target.url !== undefined ? { url: target.url } : {}),
        });
        return;
      case "issue":
        if (externalMod || props.onOpenIssue === undefined) {
          openExternalBrowserUrl(target.url);
          return;
        }
        props.onOpenIssue({
          number: target.number,
          host: target.host,
          repository: target.repository,
          url: target.url,
        });
        return;
      case "thread":
        openDelegationThread(target.threadId);
        return;
      case "task": {
        const matched = (detail()?.delegatedTasks ?? []).find((t) => t.taskId === target.taskId);
        openDelegationThread(matched?.childThreadId ?? null);
        return;
      }
      case "attachment": {
        const envId = actionEnvironmentId();
        const inferredMime = inferAttachmentMimeFromId(target.attachmentId);
        if (externalMod && envId !== null && !isEnvironmentPinned(props.registry, envId)) {
          const directUrl = props.registry.attachmentUrl(envId, target.attachmentId);
          if (directUrl !== null) {
            openExternalBrowserUrl(directUrl);
            return;
          }
        }
        previewMedia.set({
          id: `md-att:${target.attachmentId}`,
          name: target.attachmentId,
          ...(inferredMime !== undefined ? { mimeType: inferredMime } : {}),
          attachmentId: target.attachmentId,
          environmentId: envId,
          threadId: targetThreadId(),
        });
        return;
      }
      case "external":
        openExternalBrowserUrl(target.url);
        return;
      case "anchor":
        return;
    }
  };
  const readWorkspaceFile = (path: string): Promise<FileContent> => {
    const envId = actionEnvironmentId();
    const tid = targetThreadId();
    if (envId === null || tid === null) {
      return Promise.reject(new Error("Workspace thread is unavailable."));
    }
    if (isTopicLead()) {
      const projectId = effectiveProjectId();
      if (projectId === null) {
        return Promise.reject(new Error("Bind a project to this Topic to preview files."));
      }
      return props.registry.readProjectFile(envId, projectId, path, undefined, {
        allowMissing: true,
      });
    }
    return props.registry.readFile(envId, tid, path, undefined, {allowMissing: true});
  };
  const writeWorkspaceFile = (request: FileWriteRequest): Promise<FileWriteResult> => {
    const envId = actionEnvironmentId();
    const tid = targetThreadId();
    if (envId === null || tid === null) {
      return Promise.reject(new Error("Workspace thread is unavailable."));
    }
    if (needsBoundProject()) {
      return Promise.reject(new Error("Bind a project to this Topic to edit files."));
    }
    return props.registry.writeFile(envId, tid, request);
  };
  const importSource = computed(() => detail()?.importSource);
  const isImportContinuation = (item: TurnItem) => {
    const source = importSource();
    return source?.continuationRunId != null &&
      item.type === "user_message" && item.createdBy === "agent" && item.creationSource === "mcp" &&
      item.threadId === targetThreadId() && item.runId === source.continuationRunId &&
      item.id === `${item.threadId}:continue`;
  };
  const importLabel = computed(() => {
    const source = importSource();
    if (!source) return "";
    const envs = props.registry.environments();
    const from = envs.find(env => env.environmentId === source.environmentId)?.displayName;
    const destination = props.registry.activeEnvironmentId();
    const to = envs.find(env => env.environmentId === destination)?.displayName;
    return `Thread imported from ${from || "another machine"}${to && destination !== source.environmentId ? " → " + to : ""}`;
  });
  const originalThread = computed(() => {
    const source = importSource();
    if (!source || source.environmentId === props.registry.activeEnvironmentId() && source.threadId === targetThreadId()) return null;
    const thread = props.registry.getStore(source.environmentId)?.threads().find(t => t.id === source.threadId);
    return thread ? { environmentId: source.environmentId, thread } : null;
  });
  const openOriginalThread = () => {
    const original = originalThread();
    if (original) props.registry.selectEnvironmentProjectThread(
      original.environmentId, original.thread.projectId, original.thread.id,
    );
  };

  const loadedItems = computed(() => detail()?.items ?? []);
  // Earlier pages load from the execution host, which a read-only remote view cannot reach.
  const hasEarlierItems = computed(() => !readOnly() && detail()?.hasEarlierItems === true);
  const remainingEarlierCount = computed<number | null>(() => {
    const total = detail()?.totalItemCount;
    if (typeof total !== "number" || !Number.isFinite(total)) return null;
    const remaining = total - loadedItems().length;
    return remaining > 0 ? remaining : null;
  });
  const loadEarlierLabel = computed(() => {
    if (loadingEarlier()) return "Loading earlier…";
    const remaining = remainingEarlierCount();
    return remaining !== null
      ? `Load earlier messages (${remaining} more)`
      : "Load earlier messages";
  });
  const delegationContextsByRun = computed(() => {
    const map = new Map<RunId, DelegationContextRecord>();
    for (const context of detail()?.delegationContexts ?? []) {
      if (context.runId !== undefined) map.set(context.runId, context);
    }
    return map;
  });
  const runsById = computed(() => {
    const map = new Map<RunId, RunRecord>();
    for (const run of detail()?.runs ?? []) {
      map.set(run.id, run);
    }
    return map;
  });
  const layerfsCommitByRun = computed(() => {
    const map = new Map<RunId, string>();
    for (const checkpoint of detail()?.checkpoints ?? []) {
      const commitId = checkpoint.layerfsCommitId?.trim();
      if (commitId) {
        map.set(checkpoint.runId, commitId);
      }
    }
    return map;
  });
  const forkMetaForRun = (runId: RunId | null): ForkTurnActionMeta =>
    resolveForkTurnActionMeta(
      thread()?.workspace,
      runId !== null ? layerfsCommitByRun().get(runId) : undefined,
    );

  const filterVisibleItems = (
    list: readonly TurnItem[],
    runs: ReadonlyMap<RunId, RunRecord>,
    activeRunId: RunId | null,
  ): TurnItem[] =>
    list.filter((item) => {
      if (item.type !== "user_message" || item.runId === null) return true;
      const run = runs.get(item.runId);
      const unsent =
        (run?.status === "queued" && run.id !== activeRunId) ||
        (run?.status === "cancelled" && run.startedAt === null);
      return !unsent || isVisibleWhileRunQueued(item);
    });

  // The queue owns unsent follow-up inputs. The active run starts in `queued`
  // while its provider turn is starting, so keep the active run's user message
  // visible immediately (matching ChatComposer's queued-run filter).
  const items = computed(() => {
    const runs = runsById();
    const activeRunId = detail()?.thread.activeRunId ?? thread()?.activeRunId ?? null;
    return filterVisibleItems(loadedItems(), runs, activeRunId);
  });

  const lastAssistantIdByRun = computed(() => {
    const map = new Map<RunId, string>();
    for (const item of items()) {
      if (item.type === "assistant_message" && item.runId !== null) {
        map.set(item.runId, item.id);
      }
    }
    return map;
  });

  const threadSynchronized = computed(() => {
    const currentThreadId = targetThreadId();
    if (readOnly()) return detail() !== null;
    if (currentThreadId === null || detail() === null) return false;
    return store()?.isThreadSynchronized(currentThreadId) === true;
  });

  // Sync once per list/context/synchronization update instead of re-scanning on every mounted row.
  const entranceSyncedContext = computed(() => {
    const ctx = timelineContext();
    entranceTracker.sync(ctx, items(), threadSynchronized());
    return ctx;
  });
  const consumeEntranceAnimation = (itemId: TurnItemId): boolean => {
    const ctx = untracked(entranceSyncedContext);
    return entranceTracker.consume(ctx, itemId);
  };

  effect(() => {
    entranceSyncedContext();
  });

  const latestAssistantId = computed<string | null>(() => {
    const list = items();
    for (let i = list.length - 1; i >= 0; i -= 1) {
      const entry = list[i];
      if (entry !== undefined && entry.type === "assistant_message") {
        return entry.id;
      }
    }
    return null;
  });

  const searchEntries = computed(() => {
    if (!searchOpen()) return [];
    const id = targetThreadId();
    const liveItems =
      props.remoteDetail !== undefined || id === null
        ? items()
        : filterVisibleItems(
            store()?.getThreadDetail(id)?.items ?? items(),
            runsById(),
            detail()?.thread.activeRunId ?? thread()?.activeRunId ?? null,
          );
    return indexTurnItems(liveItems, {
      getItemText: (item) =>
        isImportContinuation(item) ? importLabel() : extractTurnItemSearchText(item),
    });
  });

  const searchMatches = computed(() => {
    if (!searchOpen()) return [];
    return findMatches(searchEntries(), searchQuery());
  });

  const searchMatchIds = computed(() => searchMatches().map((match) => match.itemId));

  const searchMatchSet = computed(() => new Set(searchMatchIds()));
  const searchMatchCount = computed(() => searchMatchIds().length);
  const activeSearchMatchIndex = computed(() => {
    const count = searchMatchCount();
    if (count === 0) return 0;
    return Math.min(Math.max(activeMatchIndex(), 0), count - 1);
  });
  const activeSearchMatchId = computed(() => {
    const ids = searchMatchIds();
    if (ids.length === 0) return null;
    return ids[activeSearchMatchIndex()] ?? null;
  });

  const minimapItems = computed(() => deriveTimelineMinimapItems(items()));
  const minimapVisible = computed(() =>
    props.embedded !== true &&
    windowSize().width >= SIDEBAR_NARROW_BREAKPOINT &&
    minimapItems().length >= TIMELINE_MINIMAP_MIN_ITEMS,
  );
  const itemIndexById = computed(() => buildTimelineItemIndexMap(items()));

  const wakeFolds = computed(() =>
    planWakeFolds(items(), runsById(), detail()?.delegatedTasks ?? []),
  );
  let previousSegments: TimelineSegment[] = [];
  const segments = computed<TimelineSegment[]>(() => {
    const folds = wakeFolds();
    const list = items();
    const matches = searchMatchSet();
    const activeMatch = activeSearchMatchId();
    const latestAsst = latestAssistantId();

    const raw: Array<
      | { kind: "work_group"; items: WorkLogItem[] }
      | { kind: "delegation_notifications"; folded?: boolean; notifications: TimelineDelegationNotification[] }
      | { kind: "topic_handoff"; card: TopicHandoffCardModel }
      | { kind: "item"; item: NonWorkLogItem }
    > = [];

    for (const item of list) {
      if (isWorkLogItem(item)) {
        const prev = raw[raw.length - 1];
        if (prev !== undefined && prev.kind === "work_group") {
          prev.items.push(item);
        } else {
          raw.push({ kind: "work_group", items: [item] });
        }
        continue;
      }
      if (folds.folded.has(item.id)) continue;
      const handoffCard = deriveTopicHandoffCard(item);
      if (handoffCard !== null) {
        raw.push({ kind: "topic_handoff", card: handoffCard });
        continue;
      }
      const notification = deriveDelegationNotification(item);
      if (notification !== null) {
        const prev = raw[raw.length - 1];
        if (prev !== undefined && prev.kind === "delegation_notifications" && !prev.folded) {
          prev.notifications.push(notification);
        } else {
          raw.push({ kind: "delegation_notifications", notifications: [notification] });
        }
        continue;
      }
      raw.push({ kind: "item", item });
      const results = folds.atAnchor.get(item.id);
      if (results) raw.push({ kind: "delegation_notifications", notifications: results, folded: true });
    }

    const nextSegments = raw.map((entry, index): TimelineSegment => {
      const prev = raw[index - 1];
      const next = raw[index + 1];
      const isLast = index === raw.length - 1;

      if (entry.kind === "work_group") {
        const first = entry.items[0]!;
        const meta = summarizeWorkGroup(entry.items);
        const hasSearchMatch = entry.items.some((it) => matches.has(it.id));
        const hasActiveSearchMatch = entry.items.some((it) => activeMatch === it.id);
        const spacingClass = isLast ? "pb-0" : "pb-2";
        return {
          kind: "work_group",
          key: `wg:${first.id}`,
          items: entry.items,
          running: meta.running,
          hasFailure: meta.hasFailure,
          summary: meta.summary,
          liveLabel: meta.liveLabel,
          liveIcon: meta.liveIcon,
          hasSearchMatch,
          hasActiveSearchMatch,
          spacingClass,
        };
      }

      if (entry.kind === "topic_handoff") {
        const spacingClass = isLast ? "pb-0" : "pb-2";
        return {
          kind: "topic_handoff",
          key: `th:${entry.card.itemId}`,
          card: entry.card,
          hasSearchMatch: matches.has(entry.card.itemId),
          hasActiveSearchMatch: activeMatch === entry.card.itemId,
          spacingClass,
        };
      }

      if (entry.kind === "delegation_notifications") {
        const first = entry.notifications[0]!;
        const spacingClass = isLast ? "pb-0" : entry.folded ? "pb-1.5" : "pb-2";
        return {
          kind: "delegation_notifications",
          key: entry.folded ? `wake:${first.id}` : `dg:${first.id}`,
          folded: entry.folded,
          notifications: entry.notifications,
          spacingClass,
        };
      }

      const isHumanUserMessage = (item: TurnItem): boolean =>
        item.type === "user_message" &&
        item.createdBy === "user" &&
        !isSubagentReturnMessage(item) &&
        !isImportContinuation(item);
      const isUser = isHumanUserMessage(entry.item);
      const groupedWithPrevious =
        isUser &&
        prev !== undefined &&
        prev.kind === "item" &&
        isHumanUserMessage(prev.item);
      const groupedWithNext =
        isUser &&
        next !== undefined &&
        next.kind === "item" &&
        isHumanUserMessage(next.item);
      const continuation = next?.kind === "item" && next.item.type === "assistant_message" &&
        next.item.runId && entry.item.runId && folds.targetByRunId.has(next.item.runId) &&
        folds.targetByRunId.get(next.item.runId) === (folds.targetByRunId.get(entry.item.runId) ?? entry.item.runId);
      const isCompactRow =
        isImportContinuation(entry.item) ||
        entry.item.type === "system_note" ||
        (entry.item.type === "user_message" && classifyNonUserTimelineMessage(entry.item) !== null);
      const spacingClass = isLast
        ? "pb-0"
        : groupedWithNext || continuation
          ? "pb-1.5"
          : isCompactRow
            ? "pb-2"
            : "pb-4";

      return {
        kind: "item",
        key: entry.item.id,
        item: entry.item,
        groupedWithPrevious,
        groupedWithNext,
        isLatestAssistant: entry.item.type === "assistant_message" && entry.item.id === latestAsst,
        spacingClass,
      };
    });
    previousSegments = shareTimelineSegments(previousSegments, nextSegments);
    return previousSegments;
  });

  const selectionPreview = computed(() => {
    const quote = selectionQuote();
    if (quote === null) return "";
    const collapsed = quote.text.replace(/\s+/g, " ").trim();
    return collapsed.length > 72 ? `${collapsed.slice(0, 72)}…` : collapsed;
  });

  const readingScope = (): ReadingScope | null =>
    untracked(() => {
      const environmentId = props.registry.activeEnvironmentId();
      const threadId = targetThreadId();
      return environmentId === null || threadId === null
        ? null
        : { environmentId, threadId, embedded: props.embedded === true };
    });

  const footerHeight = props.embedded === true ? 12 : 20;
  const rowHeights = new Map<string, number>();
  let visibleRows: ViewToken<TimelineSegment>[] = [];
  let activeScope: ReadingScope | null = null;
  let readingTimer: ReturnType<typeof setTimeout> | null = null;
  let pendingRows: readonly TimelineSegment[] | null = null;

  const cancelReadingPosition = () => {
    if (readingTimer !== null) clearTimeout(readingTimer);
    readingTimer = null;
    pendingRows = null;
  };

  // A bridge read at teardown sees the next thread or a detached list.
  // NSH already reported the first visible row. Recover its pixel offset
  // from the outgoing list's measured rows and estimates only on early exit.
  const leaveReadingPosition = () => {
    const firstVisibleRow = visibleRows[0]?.index ?? 0;
    const row = pendingRows?.[firstVisibleRow];
    if (pendingRows && row) {
      let top = lastContentHeight - footerHeight;
      for (let i = pendingRows.length - 1; i >= firstVisibleRow; i--) {
        top -= rowHeights.get(pendingRows[i]!.key) ?? ESTIMATED_ROW_HEIGHT;
      }
      const offset = lastScrollOffsetY - top;
      readingSession.record(activeScope, {
        atBottom: false,
        hasItems: true,
        anchor: { itemId: firstItemIdOfRow(row), offset },
      });
    }
    cancelReadingPosition();
    rowHeights.clear();
  };

  const recordReadingPosition = () => {
    cancelReadingPosition();
    if (activeScope === null || readingSession.pendingRestore() !== null || untracked(items).length === 0) return;
    if (untracked(stickToBottom)) {
      readingSession.record(readingScope(), { atBottom: true, hasItems: true });
      return;
    }
    pendingRows = untracked(segments);
    const timer = setTimeout(async () => {
      const position = await listRef?.measureScrollPosition();
      if (timer !== readingTimer || !position || untracked(stickToBottom)) return;
      const row = untracked(segments)[position.index];
      if (!row) return;
      readingSession.record(readingScope(), {
        atBottom: false,
        hasItems: true,
        anchor: { itemId: firstItemIdOfRow(row), offset: position.offset },
      });
      pendingRows = null;
      readingTimer = null;
    }, 160);
    readingTimer = timer;
  };

  const saveExpansion = () => {
    readingSession.saveExpansion(
      untracked(expandedWorkItems),
      untracked(expandedDelegationNotifications),
    );
  };

  const isWorkGroupExpanded = (group: readonly WorkLogItem[]) => {
    const expanded = expandedWorkItems();
    return group.some((entry) => expanded[entry.id] === true);
  };

  const setWorkGroupExpanded = (group: readonly WorkLogItem[], open: boolean) => {
    expandedWorkItems.update((prev) => {
      const next = { ...prev };
      for (const entry of group) {
        if (open) next[entry.id] = true;
        else delete next[entry.id];
      }
      return next;
    });
    saveExpansion();
  };

  const toggleDelegationNotification = (itemId: TurnItemId) => {
    expandedDelegationNotifications.update((prev) => ({
      ...prev,
      [itemId]: prev[itemId] !== true,
    }));
    saveExpansion();
  };

  const expandDelegationNotification = (itemId: TurnItemId) => {
    const item = items().find((entry) => entry.id === itemId);
    if (item === undefined || !isSubagentReturnMessage(item)) return;
    expandedDelegationNotifications.update((prev) =>
      prev[itemId] === true ? prev : { ...prev, [itemId]: true },
    );
    saveExpansion();
  };

  const openDelegationThread = (childThreadId: ThreadId | null) => {
    if (props.onOpenThread !== undefined) {
      props.onOpenThread(childThreadId);
      return;
    }
    if (childThreadId !== null) props.registry.selectThread(childThreadId);
  };

  const scrollItemIntoView = (
    itemId: TurnItemId,
    options: { vertical: "start" | "center" | "end"; animated: boolean; highlight?: boolean },
  ) => {
    cancelRestore();
    expandDelegationNotification(itemId);
    const owningGroup = segments().find(
      (seg): seg is Extract<TimelineSegment, { kind: "work_group" }> =>
        seg.kind === "work_group" && seg.items.some((it) => it.id === itemId),
    );
    if (owningGroup !== undefined && !isWorkGroupExpanded(owningGroup.items)) {
      setWorkGroupExpanded(owningGroup.items, true);
    }
    if (options.highlight === true) {
      clearHighlightTimer();
      highlightedItemId.set(itemId);
      highlightTimer = setTimeout(() => {
        highlightTimer = null;
        if (highlightedItemId() === itemId) {
          highlightedItemId.set(null);
        }
      }, 2200);
    }
    clearSearchScrollTimer();
    searchScrollTimer = setTimeout(() => {
      searchScrollTimer = null;
      const rowIndex = findTimelineRowIndexForItem(segments(), itemId);
      if (rowIndex >= 0 && listRef !== undefined) {
        listRef.scrollToIndex({
          index: rowIndex,
          viewPosition: verticalToViewPosition(options.vertical),
          animated: options.animated,
        });
      }
    }, 0);
  };

  const restoreFocusBeforeSearch = () => {
    const saved = savedFocusBeforeSearch;
    savedFocusBeforeSearch = null;
    if (saved === null || typeof saved.focus !== "function") return;
    if (saved.isConnected === false) return;
    try {
      saved.focus();
    } catch {
      // Hosts without element focus restoration need no fallback.
    }
  };

  const isFindBlockedByModal = () =>
    props.modalOpen === true ||
    props.citationEditorOpen === true ||
    htmlPreview() !== null ||
    previewMedia() !== null ||
    planSaveDialogOpen();

  const openSearch = () => {
    if (thread() === null || isFindBlockedByModal()) return;
    if (!searchOpen()) {
      const active = props.focusedEditor?.() ?? browserGlobal.document?.activeElement;
      savedFocusBeforeSearch = active !== undefined && active !== null ? active : null;
    }
    searchOpen.set(true);
    searchFocusRequestId.update((n) => n + 1);
  };

  const closeSearch = () => {
    if (!searchOpen()) return;
    searchOpen.set(false);
    searchQuery.set("");
    activeMatchIndex.set(0);
    lastScrolledSearchKey = null;
    clearSearchScrollTimer();
    restoreFocusBeforeSearch();
  };

  const goToNextMatch = () => {
    const count = searchMatchCount();
    if (count === 0) return;
    const nextIdx = nextMatchIndex(activeSearchMatchIndex(), count);
    activeMatchIndex.set(nextIdx);
    const matchId = searchMatchIds()[nextIdx];
    if (matchId !== undefined) {
      stickToBottom.set(false);
      lastScrolledSearchKey = `${searchQuery().trim()}:${nextIdx}:${matchId}`;
      scrollItemIntoView(matchId, { vertical: "center", animated: true });
    }
  };

  const goToPreviousMatch = () => {
    const count = searchMatchCount();
    if (count === 0) return;
    const prevIdx = prevMatchIndex(activeSearchMatchIndex(), count);
    activeMatchIndex.set(prevIdx);
    const matchId = searchMatchIds()[prevIdx];
    if (matchId !== undefined) {
      stickToBottom.set(false);
      lastScrolledSearchKey = `${searchQuery().trim()}:${prevIdx}:${matchId}`;
      scrollItemIntoView(matchId, { vertical: "center", animated: true });
    }
  };

  const browserGlobal = globalThis as unknown as TimelineBrowserGlobal;

  const readSelectedQuote = (): SelectionQuoteState | null => {
    try {
      const activeTag = browserGlobal.document?.activeElement?.tagName?.toUpperCase() ?? "";
      if (activeTag === "INPUT" || activeTag === "TEXTAREA") return null;
      const selection = browserGlobal.getSelection?.();
      if (selection === null || selection === undefined) return null;
      const raw =
        typeof selection === "string"
          ? selection
          : typeof selection.toString === "function"
            ? selection.toString()
            : "";
      const text = typeof raw === "string" ? raw.trim() : "";
      if (text === "") return null;

      let citation: AssistantCitation | null = null;
      if (
        typeof selection !== "string" &&
        typeof selection.getRangeAt === "function" &&
        (selection.rangeCount ?? 0) > 0 &&
        selection.isCollapsed !== true
      ) {
        const range = selection.getRangeAt(0);
        const startSource = findAssistantSourceAncestor(range.startContainer);
        const endSource = findAssistantSourceAncestor(range.endContainer);
        if (
          startSource !== null &&
          endSource !== null &&
          startSource.element === endSource.element
        ) {
          const decoded = decodeAssistantCitationSourceTestId(startSource.testId);
          const envId = actionEnvironmentId();
          const activeThread = targetThreadId();
          if (
            decoded !== null &&
            envId !== null &&
            activeThread !== null &&
            decoded.environmentId === envId &&
            decoded.threadId === activeThread
          ) {
            const matched = items().find((entry) => entry.id === decoded.messageId);
            if (matched !== undefined && matched.type === "assistant_message") {
              const renderedText =
                typeof startSource.element.textContent === "string"
                  ? startSource.element.textContent
                  : "";
              let rawStart: number | undefined;
              let rawEnd: number | undefined;
              let sourceText = matched.text;
              if (
                renderedText.trim() !== "" &&
                typeof browserGlobal.document?.createRange === "function" &&
                range.startContainer != null &&
                range.endContainer != null &&
                typeof range.startOffset === "number" &&
                typeof range.endOffset === "number"
              ) {
                try {
                  const prefixRange = browserGlobal.document.createRange();
                  if (
                    typeof prefixRange.setStart === "function" &&
                    typeof prefixRange.setEnd === "function" &&
                    typeof prefixRange.toString === "function"
                  ) {
                    prefixRange.setStart(startSource.element, 0);
                    prefixRange.setEnd(range.startContainer, range.startOffset);
                    const beforeText = prefixRange.toString();
                    rawStart = beforeText.length;
                    const rangeText =
                      typeof range.toString === "function" ? range.toString() : raw;
                    rawEnd = rawStart + rangeText.length;
                    sourceText = renderedText;
                  }
                } catch {
                  rawStart = undefined;
                  rawEnd = undefined;
                  sourceText = matched.text;
                }
              }
              citation = createAssistantCitationFromSelection({
                environmentId: decoded.environmentId,
                threadId: decoded.threadId,
                messageId: decoded.messageId,
                selectedText: text,
                sourceText,
                rawStart,
                rawEnd,
              });
            }
          }
        }
      }

      return { text, citation };
    } catch {
      return null;
    }
  };

  const refreshSelectionQuote = () => {
    selectionQuote.set(readSelectedQuote());
  };

  const clearBrowserSelection = (messageId?: TurnItemId, segmentIndex?: number) => {
    if (messageId !== undefined && segmentIndex !== undefined) {
      try {
        assistantTextViews().get(`${messageId}:${segmentIndex}`)?.node?.clearSelection?.();
      } catch {
        // Ignore mock/unmounted refs.
      }
    }
    try {
      const selection = browserGlobal.getSelection?.();
      if (selection !== null && selection !== undefined && typeof selection !== "string") {
        selection.removeAllRanges?.();
      }
    } catch {
      // Hosts without a DOM selection API need no cleanup.
    }
  };

  const clearDblClickRefreshTimer = () => {
    if (dblClickRefreshTimer !== null) {
      clearTimeout(dblClickRefreshTimer);
      dblClickRefreshTimer = null;
    }
  };

  const resolveTimelineViewportRect = (): { left: number; top: number; right: number; bottom: number } | null => {
    try {
      const doc = browserGlobal.document as
        | {
            querySelector?: (
              selector: string,
            ) => {
              getBoundingClientRect?: () => {
                left: number;
                top: number;
                right: number;
                bottom: number;
                width: number;
                height: number;
              };
            } | null;
          }
        | undefined;
      const selector =
        props.embedded === true
          ? '[data-testid="workspace-inspector-panel"]'
          : '[data-testid="workspace-chat-panel"]';
      const panel = doc?.querySelector?.(selector);
      const rect = panel?.getBoundingClientRect?.();
      if (rect && rect.width > 0 && rect.height > 0) {
        return {
          left: rect.left + 8,
          top: rect.top + 48,
          right: rect.right - 8,
          bottom: rect.bottom - 96,
        };
      }
    } catch {
      // Headless hosts without DOM querySelector fall back to pageBounds directly.
    }
    return null;
  };

  const resolveReleaseAnchor = (release: { x: number; y: number }): Bounds => {
    const viewport = resolveTimelineViewportRect();
    const x = viewport
      ? Math.max(
          viewport.left,
          Math.min(release.x - 16, Math.max(viewport.left, viewport.right - 200)),
        )
      : Math.max(8, release.x - 16);
    const y = viewport
      ? Math.max(viewport.top, Math.min(release.y, viewport.bottom))
      : Math.max(8, release.y);
    return {
      origin: { x, y },
      size: { width: 1, height: 1 },
    };
  };

  const resolveToolbarAnchor = (pageBounds: Bounds): Bounds => {
    if (
      selectionWasDragging &&
      nativeDragStart !== null &&
      nativeDragLatest !== null &&
      Math.hypot(
        nativeDragLatest.x - nativeDragStart.x,
        nativeDragLatest.y - nativeDragStart.y,
      ) >= 4
    ) {
      return resolveReleaseAnchor(nativeDragLatest);
    }
    const viewport = resolveTimelineViewportRect();
    if (viewport === null) return pageBounds;
    const rawTop = pageBounds.origin.y;
    const rawBottom = pageBounds.origin.y + pageBounds.size.height;
    const clampedTop = Math.max(viewport.top, Math.min(rawTop, viewport.bottom));
    const clampedBottom = Math.max(clampedTop + 1, Math.min(rawBottom, viewport.bottom));
    const clampedLeft = Math.max(
      viewport.left,
      Math.min(pageBounds.origin.x, Math.max(viewport.left, viewport.right - 200)),
    );
    return {
      origin: { x: clampedLeft, y: clampedTop },
      size: {
        width: Math.max(1, Math.min(pageBounds.size.width, viewport.right - clampedLeft)),
        height: Math.max(1, clampedBottom - clampedTop),
      },
    };
  };

  const dismissToolbarSelection = (clearNative = true) => {
    clearToolbarClearTimer();
    const current = toolbarSelection();
    toolbarPointerInside = false;
    toolbarSelection.set(null);
    if (clearNative && current !== null) {
      clearBrowserSelection(current.messageId, current.segmentIndex);
    }
  };

  const handleAssistantSelectionChange = (
    messageId: TurnItemId,
    markdown: string,
    streaming: boolean,
    segmentIndex: number,
    event: TextViewSelectionEvent,
  ) => {
    if (event.dragging) {
      selectionWasDragging = true;
      clearToolbarClearTimer();
      return;
    }
    const text = event.text.trim();
    if (text === "") {
      // NSH Web clears the browser selection on pointerdown outside .nsh-area BEFORE Overlay button onPress fires.
      // Defer clearing briefly so a click on Cite / Ask in side chat completes cleanly.
      if (toolbarSelection() !== null) {
        clearToolbarClearTimer();
        toolbarClearTimer = setTimeout(() => {
          toolbarClearTimer = null;
          if (!toolbarPointerInside) {
            toolbarSelection.set(null);
          }
        }, toolbarPointerInside ? 180 : 90);
      }
      return;
    }
    if (!hasNonEmptyBounds(event.pageBounds)) {
      return;
    }
    const envId = actionEnvironmentId();
    const threadId = targetThreadId();
    if (envId === null || threadId === null) return;
    clearToolbarClearTimer();
    let plainText = markdown;
    try {
      plainText = TextView.plainText(
        TextView.parse(markdown, { streaming, preserveLineBreaks: true }),
      );
    } catch {
      plainText = markdown;
    }
    const rawStart =
      typeof event.start === "number" && event.start >= 0 ? event.start : undefined;
    const rawEnd = rawStart !== undefined ? rawStart + event.text.length : undefined;
    const citation = createAssistantCitationFromSelection({
      environmentId: envId,
      threadId,
      messageId,
      selectedText: event.text,
      sourceText: plainText,
      rawStart,
      rawEnd,
    });
    if (citation === null) return;
    selectionQuote.set(null);
    toolbarSelection.set({
      text: event.text,
      citation,
      pageBounds: resolveToolbarAnchor(event.pageBounds),
      messageId,
      segmentIndex,
      start: citation.start,
    });
  };

  const citeFromToolbar = (citation: AssistantCitation) => {
    const current = toolbarSelection();
    if (props.onQuoteCitation !== undefined) {
      props.onQuoteCitation(citation, {
        openComment: true,
        ...(current !== null ? { sourceBounds: current.pageBounds } : {}),
      });
    } else {
      props.onQuoteText?.(assistantCitationToPendingQuote(citation));
    }
    clearToolbarClearTimer();
    toolbarPointerInside = false;
    toolbarSelection.set(null);
    clearBrowserSelection(current?.messageId, current?.segmentIndex);
  };

  const askInSideChatFromToolbar = (citation: AssistantCitation) => {
    const current = toolbarSelection();
    props.onAskInSideChat?.(citation);
    clearToolbarClearTimer();
    toolbarPointerInside = false;
    toolbarSelection.set(null);
    clearBrowserSelection(current?.messageId, current?.segmentIndex);
  };

  const dismissSelectionQuote = () => {
    selectionQuote.set(null);
    clearBrowserSelection();
  };

  const quoteSelection = () => {
    const quote = selectionQuote();
    if (quote === null || quote.text === "") return;
    if (quote.citation !== null) {
      if (props.onQuoteCitation !== undefined) {
        props.onQuoteCitation(quote.citation, { openComment: true });
      } else {
        props.onQuoteText?.(assistantCitationToPendingQuote(quote.citation));
      }
    } else {
      props.onQuoteText?.({ text: quote.text, author: "Selection" });
    }
    selectionQuote.set(null);
    clearBrowserSelection();
  };

  if (props.embedded !== true) {
    cleanup(keymap.bind("mod+f", openSearch, { when: "always" }));
    effect(() => {
      if (searchOpen() && !isFindBlockedByModal()) {
        return keymap.bind("escape", closeSearch, { when: "always" });
      }
    });
  }

  const onGlobalKeyDown = (raw: unknown) => {
    const event = raw as {
      key?: string;
      metaKey?: boolean;
      ctrlKey?: boolean;
      isComposing?: boolean;
      defaultPrevented?: boolean;
      preventDefault?: () => void;
      stopPropagation?: () => void;
      stopImmediatePropagation?: () => void;
    };
    if (event.isComposing === true || event.defaultPrevented === true) return;
    const key = (event.key ?? "").toLowerCase();
    if (key === "escape") {
      if (isFindBlockedByModal()) {
        return;
      }
      if (minimapConsumedEscape) {
        minimapConsumedEscape = false;
        if (escapePreviewTimer !== null) {
          clearTimeout(escapePreviewTimer);
          escapePreviewTimer = null;
        }
        return;
      }
      if (searchOpen()) {
        event.preventDefault?.();
        event.stopPropagation?.();
        event.stopImmediatePropagation?.();
        closeSearch();
        return;
      }
      if (toolbarSelection() !== null) {
        event.preventDefault?.();
        event.stopPropagation?.();
        event.stopImmediatePropagation?.();
        dismissToolbarSelection(true);
        return;
      }
      if (selectionQuote() !== null) {
        event.preventDefault?.();
        event.stopPropagation?.();
        event.stopImmediatePropagation?.();
        dismissSelectionQuote();
      }
    }
  };

  const onGlobalMouseUp = (raw: unknown) => {
    const event = raw as { button?: number; detail?: number };
    if (event.button !== undefined && event.button !== 0) return;
    if ((event.detail ?? 1) >= 2) {
      selectionWasDragging = false;
      nativeDragStart = null;
      nativeDragLatest = null;
      // If NSH deduped an identical double-click selection after an earlier outside dismiss, restore the toolbar.
      clearDblClickRefreshTimer();
      dblClickRefreshTimer = setTimeout(() => {
        dblClickRefreshTimer = null;
        if (toolbarSelection() !== null) return;
        const quote = readSelectedQuote();
        if (quote === null || quote.citation === null) return;
        try {
          const sel = browserGlobal.getSelection?.();
          if (
            sel &&
            typeof sel !== "string" &&
            typeof sel.getRangeAt === "function" &&
            (sel.rangeCount ?? 0) > 0
          ) {
            const range = sel.getRangeAt(0) as unknown as {
              getBoundingClientRect?: () => { left: number; top: number; width: number; height: number };
            };
            const rect = range.getBoundingClientRect?.();
            if (rect && rect.width > 0 && rect.height > 0) {
              selectionQuote.set(null);
              toolbarSelection.set({
                text: quote.text,
                citation: quote.citation,
                pageBounds: resolveToolbarAnchor({
                  origin: { x: rect.left, y: rect.top },
                  size: { width: rect.width, height: rect.height },
                }),
                messageId: quote.citation.messageId,
                segmentIndex: 0,
                start: quote.citation.start,
              });
            }
          }
        } catch {
          // Non-DOM host: ignore.
        }
      }, 30);
    }
    refreshSelectionQuote();
  };

  if (typeof browserGlobal.addEventListener === "function") {
    browserGlobal.addEventListener("pointerup", refreshSelectionQuote);
    browserGlobal.addEventListener("mouseup", onGlobalMouseUp);
    browserGlobal.addEventListener("selectionchange", refreshSelectionQuote);
    if (props.embedded !== true) {
      browserGlobal.addEventListener("keydown", onGlobalKeyDown);
    }
  }
  const browserDocument = browserGlobal.document;
  if (browserDocument !== undefined && typeof browserDocument.addEventListener === "function") {
    browserDocument.addEventListener("selectionchange", refreshSelectionQuote);
  }
  cleanup(() => {
    browserGlobal.removeEventListener?.("pointerup", refreshSelectionQuote);
    browserGlobal.removeEventListener?.("mouseup", onGlobalMouseUp);
    browserGlobal.removeEventListener?.("selectionchange", refreshSelectionQuote);
    if (props.embedded !== true) {
      browserGlobal.removeEventListener?.("keydown", onGlobalKeyDown);
    }
    browserDocument?.removeEventListener?.("selectionchange", refreshSelectionQuote);
    if (escapePreviewTimer !== null) {
      clearTimeout(escapePreviewTimer);
      escapePreviewTimer = null;
    }
    clearHighlightTimer();
    clearCitationHighlightTimer();
    clearToolbarClearTimer();
    clearDblClickRefreshTimer();
    clearRequestedScrollTimer();
    clearSearchScrollTimer();
    clearAnchorScrollTimer();
    clearRestoreTimer();
    leaveReadingPosition();
    readingSession.end();
    pendingPaginationAnchor = null;
    savedFocusBeforeSearch = null;
    mountedRows.clear();
    mountedAssistantTextViews.clear();
    entranceTracker.reset();
  });

  effect(() => {
    const context = timelineContext();
    if (context !== lastContext) {
      leaveReadingPosition();
      activeScope = readingScope();
      lastScrollOffsetY = 0;
      lastContext = context;
      lastScrolledListContext = null;
      toolbarPointerInside = false;
      minimapConsumedEscape = false;
      if (escapePreviewTimer !== null) {
        clearTimeout(escapePreviewTimer);
        escapePreviewTimer = null;
      }
      clearHighlightTimer();
      clearCitationHighlightTimer();
      clearToolbarClearTimer();
      clearRequestedScrollTimer();
      clearSearchScrollTimer();
      clearAnchorScrollTimer();
      clearRestoreTimer();
      pendingPaginationAnchor = null;
      savedFocusBeforeSearch = null;
      lastRequestedKey = null;
      lastJumpCursorId = null;
      lastCitationKey = null;
      lastCitationCursorId = null;
      lastScrolledSearchKey = null;
      const { plan, saved } = readingSession.begin(
        activeScope,
        untracked(
          () => requestedItemId() !== null || requestedCitation() !== null,
        ),
      );
      const followOutput = plan.kind !== "anchor";
      batch(() => {
        if (untracked(stickToBottom) !== followOutput) stickToBottom.set(followOutput);
        if (untracked(loadingEarlier)) loadingEarlier.set(false);
        if (untracked(loadEarlierError) !== null) loadEarlierError.set(null);
        if (untracked(forkError) !== null) forkError.set(null);
        if (untracked(forkingRunId) !== null) forkingRunId.set(null);
        if (untracked(searchOpen)) searchOpen.set(false);
        if (untracked(searchQuery) !== "") searchQuery.set("");
        if (untracked(activeMatchIndex) !== 0) activeMatchIndex.set(0);
        if (untracked(selectionQuote) !== null) selectionQuote.set(null);
        if (untracked(toolbarSelection) !== null) toolbarSelection.set(null);
        if (untracked(citationHighlight) !== null) citationHighlight.set(null);
        if (untracked(citationNotice) !== null) citationNotice.set(null);
        expandedWorkItems.set({ ...saved.expandedWorkItems });
        expandedDelegationNotifications.set({ ...saved.expandedDelegations });
        if (untracked(highlightedItemId) !== null) highlightedItemId.set(null);
        if (untracked(minimapVisibleStart) !== null) minimapVisibleStart.set(null);
        if (untracked(minimapVisibleEnd) !== null) minimapVisibleEnd.set(null);
        if (untracked(minimapCurrentIndex) !== null) minimapCurrentIndex.set(null);
        if (untracked(minimapAtEnd) !== followOutput) minimapAtEnd.set(followOutput);
        if (untracked(previewMedia) !== null) previewMedia.set(null);
        if (untracked(quickPreviewFile) !== null) quickPreviewFile.set(null);
        if (untracked(htmlPreview) !== null) htmlPreview.set(null);
        if (untracked(activeCitationExpand) !== null) activeCitationExpand.set(null);
        readyContext.set(context);
      });
    }
  });

  // Scroll the active search match into view when query or match index changes.
  effect(() => {
    const isOpen = searchOpen();
    const matchId = activeSearchMatchId();
    const matchIndex = activeSearchMatchIndex();
    const query = searchQuery().trim();
    if (!isOpen || query === "" || matchId === null) {
      lastScrolledSearchKey = null;
      return;
    }
    const key = `${query}:${matchIndex}:${matchId}`;
    if (key === lastScrolledSearchKey) return;
    lastScrolledSearchKey = key;
    stickToBottom.set(false);
    scrollItemIntoView(matchId, { vertical: "center", animated: true });
  });

  // Keep minimap position synced with thread items when at bottom or before first scroll event.
  effect(() => {
    if (!minimapVisible()) return;
    const turns = minimapItems();
    const total = items().length;
    if (stickToBottom()) {
      const targetIndex = turns.length - 1;
      batch(() => {
        if (!untracked(minimapAtEnd)) minimapAtEnd.set(true);
        if (untracked(minimapCurrentIndex) !== targetIndex) minimapCurrentIndex.set(targetIndex);
        if (untracked(minimapVisibleEnd) === null) {
          minimapVisibleStart.set(Math.max(0, total - 1));
          minimapVisibleEnd.set(total - 1);
        }
      });
      return;
    }
    const current = minimapCurrentIndex();
    if (current !== null && current >= turns.length) {
      minimapCurrentIndex.set(turns.length - 1);
    }
  });

  // Restore scroll anchor after manual "Load earlier messages" prepends older items.
  effect(() => {
    const threadId = targetThreadId();
    const list = items();
    const anchor = pendingPaginationAnchor;
    if (anchor === null || threadId !== anchor.threadId) return;
    if (requestedItemId() !== null) {
      pendingPaginationAnchor = null;
      return;
    }
    if (list.length > anchor.prevCount) {
      const anchorId = anchor.itemId;
      pendingPaginationAnchor = null;
      clearAnchorScrollTimer();
      anchorScrollTimer = setTimeout(() => {
        anchorScrollTimer = null;
        const rowIndex = findTimelineRowIndexForItem(segments(), anchorId);
        if (rowIndex >= 0 && listRef !== undefined) {
          listRef.scrollToIndex({ index: rowIndex, viewPosition: 0, animated: false });
        }
      }, 0);
    }
  });

  effect(() => {
    const context = readyContext();
    const segs = segments();
    if (
      context === null ||
      context !== untracked(timelineContext) ||
      requestedItemId() !== null ||
      requestedCitation() !== null ||
      pendingPaginationAnchor !== null ||
      segs.length === 0 ||
      !stickToBottom()
    ) {
      return;
    }
    if (context !== lastScrolledListContext) {
      lastScrolledListContext = context;
      clearAnchorScrollTimer();
      anchorScrollTimer = setTimeout(() => {
        anchorScrollTimer = null;
        if (
          readyContext() === context &&
          requestedItemId() === null &&
          requestedCitation() === null &&
          stickToBottom()
        ) {
          listRef?.scrollToEnd({ animated: false });
        }
      }, 0);
      return;
    }
    listRef?.scrollToEnd({ animated: false });
  });

  // Restore the saved reading position once the thread's items are available.
  effect(() => {
    const context = readyContext();
    const segs = segments();
    const currentDetail = detail();
    const itemCount = items().length;
    const hasTarget = requestedItemId() !== null || requestedCitation() !== null;
    if (context === null || context !== untracked(timelineContext)) return;
    const plan = readingSession.pendingRestore();
    if (plan === null) return;
    if (hasTarget) {
      cancelRestore();
      return;
    }
    if (restoreTimer !== null) return;
    const step = resolveRestore(plan, {
      detailReady: currentDetail !== null && currentDetail.thread.id === untracked(targetThreadId),
      itemCount,
      rowIndexOf: (itemId) => findTimelineRowIndexForItem(segs, itemId),
    });
    if (step.kind === "wait") return;
    if (step.kind === "bottom" && !untracked(stickToBottom)) stickToBottom.set(true);
    const anchorItemId = step.kind === "anchor" ? step.itemId : null;
    // Returns false after falling back because the anchor left in the meantime.
    const scrollToAnchor = (): boolean => {
      if (anchorItemId === null) return true;
      const rows = untracked(segments);
      const index = findTimelineRowIndexForItem(rows, anchorItemId);
      if (index < 0) {
        readingSession.finishRestore(null, Date.now());
        stickToBottom.set(true);
        recordReadingPosition();
        return false;
      }
      // The offset is meaningless if prepended items grew the row above the anchor.
      const offset =
        step.kind === "anchor" && firstItemIdOfRow(rows[index]!) === anchorItemId ? step.offset : 0;
      listRef?.scrollToIndex({ index, viewPosition: 0, viewOffset: -offset, animated: false });
      return true;
    };
    // Same two ticks as a requested item: initial layout first, then confirm.
    restoreTimer = setTimeout(() => {
      restoreTimer = null;
      if (!scrollToAnchor()) return;
      restoreTimer = setTimeout(() => {
        restoreTimer = null;
        if (!scrollToAnchor()) return;
        if (anchorItemId === null && untracked(stickToBottom)) {
          listRef?.scrollToEnd({ animated: false });
        }
        readingSession.finishRestore(anchorItemId, Date.now());
        if (anchorItemId === null) recordReadingPosition();
      }, 120);
    }, 32);
  });

  // A fresh snapshot can replace cached history right after a restore.
  effect(() => {
    const segs = segments();
    if (segs.length === 0) return;
    const dropped = readingSession.takeDroppedAnchor(
      readingScope(),
      (itemId) => findTimelineRowIndexForItem(segs, itemId) >= 0,
      Date.now(),
    );
    if (!dropped) return;
    stickToBottom.set(true);
    recordReadingPosition();
  });

  const visibleTurnRange = () => resolveVisibleTurnItemRange(
    segments(),
    visibleRows.map((token) => token.index),
    itemIndexById(),
  );

  const turnForRange = (start: number | null, end: number | null) =>
    resolveTimelineMinimapCurrentIndex({
      items: minimapItems(),
      visibleStartIndex: start,
      visibleEndIndex: end,
    });

  const updateMinimapRange = (start: number | null, end: number | null) => {
    if (minimapVisibleStart() !== start) minimapVisibleStart.set(start);
    if (minimapVisibleEnd() !== end) minimapVisibleEnd.set(end);
    const current = turnForRange(start, end);
    if (current !== null && current !== minimapCurrentIndex()) minimapCurrentIndex.set(current);
  };

  const handleViewableItemsChange = (info: { viewableItems: ViewToken<TimelineSegment>[] }) => {
    visibleRows = info.viewableItems;
    if (!minimapVisible()) return;
    const range = visibleTurnRange();
    if (range !== null) batch(() => updateMinimapRange(range.start, range.end));
  };

  const handleScroll = (event: ScrollEvent) => batch(() => {
    const previousY = lastScrollOffsetY;
    lastScrollOffsetY = event.offset.y;
    if (event.size.height > 0) lastViewportHeight = event.size.height;
    if (event.contentSize.height > 0) lastContentHeight = event.contentSize.height;
    if (toolbarSelection() !== null) dismissToolbarSelection(false);
    const distanceFromBottom = event.contentSize.height - (event.offset.y + event.size.height);
    const atEnd = distanceFromBottom <= 1;
    // Row estimates can shrink while still pinned to the end. Once the reader
    // moves away, only a downward scroll should re-enter the follow threshold.
    const wasFollowing = stickToBottom();
    if (requestedScrollTimer === null && readingSession.pendingRestore() === null) {
      const follow = atEnd || (
        distanceFromBottom <= FOLLOW_THRESHOLD &&
        (wasFollowing ? event.offset.y >= previousY - 2 : event.offset.y > previousY)
      );
      if (follow !== wasFollowing) stickToBottom.set(follow);
    }
    if (event.size.height > 0 && (!stickToBottom() || !wasFollowing || pendingRows !== null)) {
      recordReadingPosition();
    }
    if (!minimapVisible()) return;
    if (minimapAtEnd() !== atEnd) minimapAtEnd.set(atEnd);
    if (event.size.height > 0 && minimapContainerHeight() !== event.size.height) {
      minimapContainerHeight.set(event.size.height);
    }
    const gutter = Math.max(0, Math.floor((event.size.width - 736) / 2));
    if (event.size.width > 0 && minimapSideGutter() !== gutter) minimapSideGutter.set(gutter);
    const range = estimateTimelineVisibleRange({
      itemCount: items().length,
      scrollY: event.offset.y,
      viewportHeight: event.size.height,
      contentHeight: event.contentSize.height,
    });
    updateMinimapRange(range.start, range.end);
  });

  const loadEarlier = async (untilItemId?: string) => {
    if (loadingEarlier()) return;
    const environmentId = actionEnvironmentId();
    const threadId = targetThreadId();
    if (environmentId === null || threadId === null) return;
    const currentList = items();
    if (untilItemId === undefined && currentList.length > 0) {
      const anchorId = currentList[0]!.id;
      pendingPaginationAnchor = {
        threadId,
        itemId: anchorId,
        prevCount: currentList.length,
      };
    } else if (untilItemId !== undefined) {
      pendingPaginationAnchor = null;
    }
    cancelRestore();
    loadEarlierError.set(null);
    stickToBottom.set(false);
    loadingEarlier.set(true);
    try {
      await props.registry.loadEarlierThreadItems(environmentId, threadId, undefined, untilItemId);
    } catch (error) {
      if (
        actionEnvironmentId() === environmentId &&
        targetThreadId() === threadId
      ) {
        pendingPaginationAnchor = null;
        loadEarlierError.set(describeError(error));
      }
    } finally {
      if (
        actionEnvironmentId() === environmentId &&
        targetThreadId() === threadId
      ) {
        loadingEarlier.set(false);
      }
    }
  };

  effect(() => {
    const reqId = requestedItemId();
    const threadId = targetThreadId();
    const currentDetail = detail();
    const list = items();
    const isLoading = loadingEarlier();
    // Navigation can arrive before the reset effect clears timers for the old thread.
    if (readyContext() !== JSON.stringify([actionEnvironmentId(), threadId])) return;

    if (reqId === null) {
      lastRequestedKey = null;
      lastJumpCursorId = null;
      return;
    }
    if (threadId === null || currentDetail === null || currentDetail.thread.id !== threadId) {
      return;
    }

    cancelRestore();
    const requestKey = `${threadId}:${reqId}`;
    if (requestKey !== lastRequestedKey) {
      lastRequestedKey = requestKey;
      lastJumpCursorId = null;
    }

    const matched = list.find((entry) => entry.id === reqId);
    if (matched !== undefined) {
      stickToBottom.set(false);
      expandDelegationNotification(reqId);
      const owningGroup = segments().find(
        (seg): seg is Extract<TimelineSegment, { kind: "work_group" }> =>
          seg.kind === "work_group" && seg.items.some((it) => it.id === reqId),
      );
      if (owningGroup !== undefined && !untracked(() => isWorkGroupExpanded(owningGroup.items))) {
        setWorkGroupExpanded(owningGroup.items, true);
      }
      clearHighlightTimer();
      highlightedItemId.set(reqId);
      highlightTimer = setTimeout(() => {
        highlightTimer = null;
        if (highlightedItemId() === reqId) {
          highlightedItemId.set(null);
        }
      }, 2500);
      clearRequestedScrollTimer();
      requestedScrollTimer = setTimeout(() => {
        // Let the initial layout and focus restoration finish before jumping.
        stickToBottom.set(false);
        const rowIndex = findTimelineRowIndexForItem(segments(), reqId);
        if (rowIndex >= 0 && listRef !== undefined) {
          listRef.scrollToIndex({ index: rowIndex, viewPosition: 0.5, animated: false });
        }
        // The opening scroll can arrive after the first jump. Keep bottom
        // following disabled for two ticks and confirm the row is centered.
        requestedScrollTimer = setTimeout(() => {
          requestedScrollTimer = null;
          if (highlightedItemId() !== reqId || targetThreadId() !== threadId) return;
          const retryIndex = findTimelineRowIndexForItem(segments(), reqId);
          if (retryIndex >= 0 && listRef !== undefined) {
            listRef.scrollToIndex({ index: retryIndex, viewPosition: 0.5, animated: false });
          }
        }, 120);
      }, 32);
      finishJump("item");
      return;
    }

    if (currentDetail.items.some(item => item.id === reqId)) {
      finishJump("item");
      return;
    }
    if (isLoading) return;
    const currentCursor = currentDetail.earliestLoadedItemId ?? list[0]?.id ?? "";
    if (
      currentDetail.hasEarlierItems === true &&
      loadEarlierError() === null &&
      currentCursor !== lastJumpCursorId
    ) {
      lastJumpCursorId = currentCursor;
      void loadEarlier(reqId);
      return;
    }
    finishJump("item");
  });

  const revealCitationInMessage = (
    matched: TurnItem,
    citation: AssistantCitation,
    envId: string,
    threadId: ThreadId,
    activation: number,
  ) => {
    cancelRestore();
    stickToBottom.set(false);
    clearCitationHighlightTimer();
    citationHighlight.set(null);
    let exactMatch: CitationTextHighlight | null = null;
    if (matched.type === "assistant_message") {
      const jumpKey = buildPlanCitationJumpKey(
        { citation, activation },
        envId,
        threadId,
        matched.id,
      );
      if (jumpKey !== null) {
        activeCitationExpand.set({ messageId: matched.id, key: jumpKey });
      }
      const run = matched.runId !== null ? runsById().get(matched.runId) : undefined;
      const planMode = isPlanModeTurn(matched, run, thread()?.interactionMode ?? null);
      const segs = splitAssistantMessagePlanSegments(matched.text, {
        isPlanMode: planMode,
        streaming: matched.streaming,
      });
      for (let i = 0; i < segs.length; i += 1) {
        const seg = segs[i];
        if (seg === undefined || seg.kind !== "markdown") continue;
        let plainText = seg.text;
        try {
          plainText = TextView.plainText(
            TextView.parse(seg.text, {
              streaming: matched.streaming && i === segs.length - 1,
              preserveLineBreaks: true,
            }),
          );
        } catch {
          plainText = seg.text;
        }
        const range = findExactCitationUtf16Range(plainText, citation);
        if (range !== null) {
          exactMatch = { messageId: matched.id, segmentIndex: i, range };
          break;
        }
      }
      if (exactMatch !== null) {
        citationHighlight.set(exactMatch);
        citationNotice.set(null);
      } else {
        citationNotice.set(
          citationMatchesMessageText(matched.text, citation)
            ? null
            : {
                tone: "warning",
                message: "The quoted text has changed. Showing the source message.",
              },
        );
      }
    } else {
      citationNotice.set({
        tone: "warning",
        message: "Cited source is no longer an assistant message.",
      });
    }
    clearHighlightTimer();
    highlightedItemId.set(matched.id);
    highlightTimer = setTimeout(() => {
      highlightTimer = null;
      if (highlightedItemId() === matched.id) {
        highlightedItemId.set(null);
      }
    }, ASSISTANT_CITATION_HIGHLIGHT_TOTAL_MS);
    if (exactMatch !== null) {
      const targetHighlight = exactMatch;
      citationHighlightTimer = setTimeout(() => {
        citationHighlightTimer = null;
        const current = citationHighlight();
        if (
          current !== null &&
          current.messageId === targetHighlight.messageId &&
          current.segmentIndex === targetHighlight.segmentIndex &&
          current.range.start === targetHighlight.range.start &&
          current.range.end === targetHighlight.range.end
        ) {
          citationHighlight.set(null);
        }
      }, ASSISTANT_CITATION_HIGHLIGHT_TOTAL_MS);
    }
    clearRequestedScrollTimer();
    requestedScrollTimer = setTimeout(() => {
      const rowIndex = findTimelineRowIndexForItem(segments(), matched.id);
      if (rowIndex >= 0 && listRef !== undefined) {
        listRef.scrollToIndex({ index: rowIndex, viewPosition: 0.5, animated: true });
      }
      if (exactMatch !== null) {
        const targetMatch = exactMatch;
        requestedScrollTimer = setTimeout(() => {
          requestedScrollTimer = null;
          const tv = assistantTextViews().get(`${targetMatch.messageId}:${targetMatch.segmentIndex}`);
          if (tv !== undefined && typeof tv.revealRange === "function") {
            tv.revealRange(targetMatch.range);
          }
        }, 64);
        return;
      }
      requestedScrollTimer = null;
    }, 16);
  };

  let localCitationActivation = 0;
  const handleJumpToCitation = (citation: AssistantCitation) => {
    if (props.onJumpToCitation !== undefined) {
      props.onJumpToCitation(citation);
      return;
    }
    const envId = actionEnvironmentId();
    const threadId = targetThreadId();
    if (envId === null || threadId === null) return;
    if (citation.environmentId !== envId || citation.threadId !== threadId) {
      citationNotice.set({
        tone: "warning",
        message: "Cited source belongs to a different thread or environment.",
      });
      return;
    }
    const matched = items().find((entry) => entry.id === citation.messageId);
    if (matched !== undefined) {
      localCitationActivation += 1;
      revealCitationInMessage(matched, citation, envId, threadId, localCitationActivation);
      return;
    }
    if (hasEarlierItems() && loadEarlierError() === null) {
      void loadEarlier(citation.messageId);
      return;
    }
    citationNotice.set({
      tone: "warning",
      message: "Cited source message is no longer available in this thread.",
    });
  };

  effect(() => {
    const req = requestedCitation();
    const envId = actionEnvironmentId();
    const threadId = targetThreadId();
    const currentDetail = detail();
    const list = items();
    const isLoading = loadingEarlier();
    // Navigation can arrive before the reset effect clears timers for the old thread.
    if (readyContext() !== JSON.stringify([actionEnvironmentId(), threadId])) return;

    if (req === null) {
      lastCitationKey = null;
      lastCitationCursorId = null;
      return;
    }
    if (
      envId === null ||
      threadId === null ||
      currentDetail === null ||
      currentDetail.thread.id !== threadId
    ) {
      return;
    }
    if (req.citation.environmentId !== envId || req.citation.threadId !== threadId) {
      citationNotice.set({
        tone: "warning",
        message: "Cited source belongs to a different thread or environment.",
      });
      finishJump("citation");
      return;
    }

    const requestKey = `${envId}:${threadId}:${req.citation.messageId}:${req.activation}`;
    if (requestKey !== lastCitationKey) {
      lastCitationKey = requestKey;
      lastCitationCursorId = null;
    }

    const matched = list.find((entry) => entry.id === req.citation.messageId);
    if (matched !== undefined) {
      revealCitationInMessage(matched, req.citation, envId, threadId, req.activation);
      finishJump("citation");
      return;
    }

    if (isLoading) return;
    const currentCursor = currentDetail.earliestLoadedItemId ?? list[0]?.id ?? "";
    if (
      currentDetail.hasEarlierItems === true &&
      loadEarlierError() === null &&
      currentCursor !== lastCitationCursorId
    ) {
      lastCitationCursorId = currentCursor;
      void loadEarlier(req.citation.messageId);
      return;
    }
    citationNotice.set({
      tone: "warning",
      message: "Cited source message is no longer available in this thread.",
    });
    finishJump("citation");
  });

  const jumpToLatest = () => {
    cancelRestore();
    pendingPaginationAnchor = null;
    stickToBottom.set(true);
    recordReadingPosition();
    minimapAtEnd.set(true);
    const turns = minimapItems();
    if (turns.length > 0) {
      minimapCurrentIndex.set(turns.length - 1);
    }
    listRef?.scrollToEnd({ animated: true });
  };

  if (props.onVimController !== undefined) {
    const scrollTimelineBy = (delta: number) => {
      if (listRef === undefined) return;
      cancelRestore();
      const step = delta === 0 ? 0 : delta;
      const maxOffset = Math.max(0, lastContentHeight - lastViewportHeight);
      const nextOffset = Math.max(
        0,
        lastContentHeight > 0 ? Math.min(maxOffset, lastScrollOffsetY + step) : lastScrollOffsetY + step,
      );
      lastScrollOffsetY = nextOffset;
      stickToBottom.set(lastContentHeight > 0 && maxOffset - nextOffset <= FOLLOW_THRESHOLD);
      if (stickToBottom()) recordReadingPosition();
      listRef.scrollToOffset({ offset: nextOffset, animated: false });
    };
    const scrollTimelineToTop = () => {
      if (listRef === undefined) return;
      cancelRestore();
      pendingPaginationAnchor = null;
      stickToBottom.set(false);
      minimapAtEnd.set(false);
      lastScrollOffsetY = 0;
      const turns = minimapItems();
      if (turns.length > 0) minimapCurrentIndex.set(0);
      listRef.scrollToIndex({ index: 0, viewPosition: 0, animated: false });
    };
    const jumpTimelineTurn = (direction: -1 | 1, count = 1) => {
      const turns = minimapItems();
      if (turns.length === 0) return;
      // With no rail, resolve the current turn only when the shortcut is used.
      const range = minimapVisible() ? null : visibleTurnRange();
      const index = range ? turnForRange(range.start, range.end) : minimapCurrentIndex();
      const current = index ?? (stickToBottom() ? turns.length - 1 : 0);
      const targetIndex = Math.max(0, Math.min(turns.length - 1, current + direction * Math.max(1, count)));
      const target = turns[targetIndex];
      if (target !== undefined) {
        handleMinimapSelect(target, targetIndex);
      }
    };
    props.onVimController({
      scrollBy: (delta) => {
        // Scaled step so j/k move comfortably; large deltas pass through directly (half-page).
        if (Math.abs(delta) >= 120) {
          scrollTimelineBy(delta);
        } else {
          scrollTimelineBy(delta * 96);
        }
      },
      scrollToTop: scrollTimelineToTop,
      scrollToBottom: () => {
        jumpToLatest();
      },
      jumpTurn: jumpTimelineTurn,
      openSearch,
    });
    cleanup(() => props.onVimController?.(null));
  }

  const handleMinimapSelect = (item: { id: TurnItemId; itemIndex: number }, position: number) => {
    pendingPaginationAnchor = null;
    stickToBottom.set(false);
    const turns = minimapItems();
    minimapCurrentIndex.set(position);
    minimapAtEnd.set(position >= turns.length - 1 && items().length - 1 <= item.itemIndex);
    const nextTurn = turns[position + 1];
    minimapVisibleStart.set(item.itemIndex);
    minimapVisibleEnd.set(nextTurn !== undefined ? nextTurn.itemIndex - 1 : items().length - 1);
    scrollItemIntoView(item.id, { vertical: "start", animated: true, highlight: true });
  };

  const forkFromRun = async (runId: RunId) => {
    if (forkingRunId() !== null) return;
    const environmentId = actionEnvironmentId();
    const activeThread = thread();
    if (environmentId === null || activeThread === null) return;
    const forkMeta = forkMetaForRun(runId);
    forkError.set(null);
    forkingRunId.set(runId);
    try {
      await props.registry.forkThread(
        environmentId,
        activeThread.id,
        buildForkThreadOptions(activeThread.workspace, runId),
      );
      toast.success(forkMeta.toastSuccess);
    } catch (error) {
      const message = describeError(error);
      forkError.set(message);
      toast.error(message);
    } finally {
      forkingRunId.set(null);
    }
  };

  const canForkItem = (item: TurnItem): boolean => {
    if (item.runId === null || readOnly()) return false;
    const run = runsById().get(item.runId);
    const isCompleted = run === undefined || run.status === "completed";
    if (!isCompleted) return false;
    if (item.type === "assistant_message") {
      if (item.streaming) return false;
      return lastAssistantIdByRun().get(item.runId) === item.id;
    }
    if (item.type === "user_message") {
      return (
        item.createdBy === "user" &&
        !isSubagentReturnMessage(item) &&
        !isImportContinuation(item)
      );
    }
    return false;
  };

  return (
    <View
      class="flex-1 min-h-0 flex-col relative bg-background"
      onMouseMove={(event) => {
        if (event.pressedButton === "left" && event.pointerType !== "touch") {
          if (nativeDragStart === null) {
            nativeDragStart = event.pagePosition;
          }
          nativeDragLatest = event.pagePosition;
        }
      }}
      onMouseUp={(event) => {
        if (event.button !== "left") return;
        const dragged =
          selectionWasDragging &&
          event.pointerType !== "touch" &&
          nativeDragStart !== null &&
          Math.hypot(
            event.pagePosition.x - nativeDragStart.x,
            event.pagePosition.y - nativeDragStart.y,
          ) >= 4;
        if (dragged) {
          const current = toolbarSelection();
          if (current !== null) {
            toolbarSelection.set({
              ...current,
              pageBounds: resolveReleaseAnchor(event.pagePosition),
            });
          }
        }
        nativeDragStart = null;
        nativeDragLatest = null;
        selectionWasDragging = false;
      }}
    >
      <ThreadFindBar
        open={searchOpen()}
        query={searchQuery()}
        matchCount={searchMatchCount()}
        activeIndex={activeSearchMatchIndex()}
        focusRequestId={searchFocusRequestId()}
        onQueryChange={(value) => {
          searchQuery.set(value);
          activeMatchIndex.set(0);
        }}
        onNext={goToNextMatch}
        onPrev={goToPreviousMatch}
        onClose={closeSearch}
      />

      <View class="absolute top-0 bottom-0 left-2 z-20 justify-center">
        <If when={minimapVisible()}>
          <TimelineMinimap
            items={minimapItems}
            currentIndex={minimapCurrentIndex}
            visibleStartIndex={minimapVisibleStart}
            visibleEndIndex={minimapVisibleEnd}
            atEnd={minimapAtEnd}
            containerHeight={minimapContainerHeight}
            sideGutter={minimapSideGutter}
            resetKey={timelineContext}
            onSelect={handleMinimapSelect}
            onEscapePreview={() => {
              minimapConsumedEscape = true;
              if (escapePreviewTimer !== null) clearTimeout(escapePreviewTimer);
              escapePreviewTimer = setTimeout(() => {
                escapePreviewTimer = null;
                minimapConsumedEscape = false;
              }, 0);
            }}
          />
        </If>
      </View>

      <List
        ref={(node) => {
          listRef = node;
        }}
        class="flex-1 min-h-0"
        smoothWheel
        contentStyle={{ alignItems: "stretch" }}
        each={segments()}
        keyExtractor={(seg) => seg.key}
        estimatedItemSize={ESTIMATED_ROW_HEIGHT}
        initialScrollAtEnd={
          requestedItemId() === null &&
          requestedCitation() === null &&
          untracked(() => {
            const scope = readingScope();
            const saved = scope === null ? null : timelineReadingStore.get(scope);
            return saved === null || saved.atBottom;
          })
        }
        maintainVisibleContentPosition={
          stickToBottom() ? { autoscrollToBottomThreshold: FOLLOW_THRESHOLD, animated: false } : undefined
        }
        onScroll={handleScroll}
        onViewableItemsChange={handleViewableItemsChange}
        viewabilityConfig={{ minimumViewTime: 0 }}
        scrollEventThrottle={60}
        testID="timeline-scroll"
        header={() => (
          <View
            class={props.embedded === true ? "w-full px-3.5 pt-3" : "w-full self-center px-5 pt-5"}
            style={props.embedded === true ? undefined : { maxWidth: 736 }}
          >
            <If when={hasEarlierItems() || loadEarlierError() !== null}>
              <View class="mb-4 gap-1.5">
                <If when={hasEarlierItems()}>
                  <Marker variant="separator">
                    <MarkerContent>
                      <UiButton
                        variant="secondary"
                        size="xs"
                        disabled={loadingEarlier()}
                        busy={loadingEarlier()}
                        accessibilityLabel={loadEarlierLabel()}
                        label={loadEarlierLabel()}
                        leading={loadingEarlier() ? <Spinner class="size-3 shrink-0" /> : undefined}
                        onPress={() => void loadEarlier()}
                        testID="timeline-load-earlier"
                        class="px-2.5 text-muted-foreground"
                      />
                    </MarkerContent>
                  </Marker>
                </If>
                <If when={loadEarlierError() !== null}>
                  <UiErrorBanner message={loadEarlierError()} />
                </If>
              </View>
            </If>

            <If when={forkError() !== null}>
              <View class="mb-4">
                <UiErrorBanner message={forkError()} />
              </View>
            </If>

            <If when={citationNotice()}>
              {(notice) => (
                <View class="mb-4" testID="timeline-citation-notice">
                  <UiErrorBanner
                    tone={notice().tone}
                    message={notice().message}
                    actionLabel="Dismiss"
                    onAction={() => citationNotice.set(null)}
                  />
                </View>
              )}
            </If>

            <If when={limitRecovery()}>
              {(recovery) => (
                <UsageLimitRecoveryBanner
                  recovery={recovery()}
                  onRetryNow={retryLimitRecoveryNow}
                  onCancel={cancelLimitRecovery}
                />
              )}
            </If>

            <If when={thread()?.status === "interrupted"}>
              <Alert
                class="grid-cols-[1rem_1fr] gap-x-3 mb-4 border-amber-500/25 bg-amber-500/10 py-2"
              >
                <UiIcon name="alertTriangle" class="size-4 shrink-0 translate-y-0.5 text-current" />
                <AlertTitle title="Run interrupted" class="text-xs font-medium text-foreground" />
                <AlertDescription
                  description="The previous response stopped before completion. Send a message below to continue."
                  class="text-xs text-muted-foreground"
                />
              </Alert>
            </If>

            <If
              when={
                thread()?.status === "error" &&
                thread()?.lastError !== null &&
                (thread()?.lastError ?? "") !== ""
              }
            >
              <If
                when={
                  isLayerfsWorkspace(thread()?.workspace) &&
                  isLayerfsMountError(thread()?.lastError)
                }
                else={
                  <Alert
                    variant="destructive"
                    class="grid-cols-[1rem_1fr] gap-x-3 mb-4 border-red-500/25 bg-red-500/10 py-2"
                  >
                    <UiIcon name="alertCircle" class="size-4 shrink-0 translate-y-0.5 text-current" />
                    <AlertDescription class="text-xs text-red-800 dark:text-red-200">
                      <Text class="text-xs text-red-800 dark:text-red-200 select-text">
                        {thread()?.lastError}
                      </Text>
                    </AlertDescription>
                  </Alert>
                }
              >
                <LayerfsMountErrorBanner
                  error={thread()?.lastError}
                  registry={props.registry}
                  environmentId={actionEnvironmentId()}
                  threadId={thread()?.id ?? null}
                />
              </If>
            </If>
          </View>
        )}
        empty={() => {
          const onboardingCtx = computed(() => {
            if (props.embedded === true || props.onSelectStarterPrompt === undefined) {
              return null;
            }
            const activeEnvId = actionEnvironmentId();
            const currentThread = thread();
            if (activeEnvId === null || currentThread === null) return null;
            // Read reactive draftRevision so typing or restored drafts (including whitespace)
            // immediately dismiss onboarding.
            props.registry.draftRevision();
            const hasDraft = props.registry.getDraft(activeEnvId, currentThread.id).length > 0;
            const topic = props.registry.getTopicForThread(activeEnvId, currentThread.id);
            if (
              !isEmptyTopicLeadThread({
                activeTopic: topic,
                activeThreadId: currentThread.id,
                itemCount: currentThread.itemCount,
                hasItems: items().length > 0,
                hasActiveRun: currentThread.activeRunId !== null,
                hasDraft,
                dismissed: props.onboardingDismissed === true,
              })
            ) {
              return null;
            }
            return {
              environmentId: activeEnvId,
              topic: topic!,
              leadProviderInstanceId: currentThread.providerInstanceId,
              leadModel: currentThread.modelSelection?.model ?? null,
            };
          });
          return (
            <View
              class={props.embedded === true ? "w-full px-3.5" : "w-full self-center px-5"}
              style={props.embedded === true ? undefined : { maxWidth: 736 }}
            >
              <If when={onboardingCtx() !== null}>
                <TopicOnboardingEmptyState
                  registry={props.registry}
                  environmentId={onboardingCtx()!.environmentId}
                  topic={onboardingCtx()!.topic}
                  leadProviderInstanceId={onboardingCtx()!.leadProviderInstanceId}
                  leadModel={onboardingCtx()!.leadModel}
                  sending={props.sendingStarterPrompt}
                  dismissed={props.onboardingDismissed === true}
                  onSelectPrompt={(request) => props.onSelectStarterPrompt?.(request)}
                />
              </If>
              <If when={onboardingCtx() === null}>
                <Empty class="py-16">
                  <EmptyHeader>
                    <EmptyMedia variant="icon"><UiIcon name="sparkles" class="size-6 shrink-0 text-foreground" /></EmptyMedia>
                    <EmptyTitle title="No messages yet" />
                    <EmptyDescription description="Send a message below to begin. Use @ to reference workspace files." />
                  </EmptyHeader>
                </Empty>
              </If>
            </View>
          );
        }}
        footer={() => (
          <View style={{ height: footerHeight }} />
        )}
      >
        {(seg) => {
          // Recycled cells of equal height do not fire another layout event.
          let height: number | undefined;
          effect(() => {
            const key = seg().key;
            if (height !== undefined) rowHeights.set(key, height);
          });
          return <View
            onLayout={({ bounds }) => {
              height = bounds.size.height;
              rowHeights.set(seg().key, height);
            }}
            class={props.embedded === true ? "w-full px-3.5" : "w-full self-center px-5"}
            style={props.embedded === true ? undefined : { maxWidth: 736 }}
          >
            <View class={seg().spacingClass}>
              <If when={seg().kind === "work_group"}>
                {() => {
                  const group = computed(
                    () => seg() as Extract<TimelineSegment, { kind: "work_group" }>,
                  );
                  let groupNode: ViewRef | undefined;
                  effect(() => {
                    const key = group().key;
                    const node = groupNode;
                    if (node === undefined) return;
                    registerItemRef(key, node);
                    return () => unregisterItemRef(key, node);
                  });
                  return (
                    <View
                      ref={(node) => {
                        groupNode = node;
                        registerItemRef(group().key, node);
                      }}
                    >
                      <WorkGroupView
                        root={workspaceRoot}
                        defaultRepo={defaultRepo}
                        environmentId={computed(() => actionEnvironmentId())}
                        registry={props.registry}
                        group={group}
                        getStreamingItemText={getStreamingItemText}
                        expanded={computed(() => isWorkGroupExpanded(group().items))}
                        highlightedItemId={highlightedItemId}
                        onItemRef={registerItemRef}
                        onItemUnref={unregisterItemRef}
                        onToggle={() =>
                          setWorkGroupExpanded(group().items, !isWorkGroupExpanded(group().items))
                        }
                        onOpenFile={openFileFromChat}
                        onLinkPress={handleChatLinkPress}
                        onOpenHtmlPreview={(req) => htmlPreview.set(req)}
                      />
                    </View>
                  );
                }}
              </If>
              <If when={seg().kind === "topic_handoff"}>
                {() => {
                  const handoffSeg = computed(
                    () => seg() as Extract<TimelineSegment, { kind: "topic_handoff" }>,
                  );
                  const jumpThreadId = computed(() =>
                    resolveTopicHandoffJumpThreadId(
                      handoffSeg().card,
                      props.registry.activeStore()?.topics() ?? [],
                    ),
                  );
                  let handoffNode: ViewRef | undefined;
                  effect(() => {
                    const id = handoffSeg().card.itemId;
                    const node = handoffNode;
                    if (node) registerItemRef(id, node);
                    cleanup(() => {
                      if (node) unregisterItemRef(id, node);
                    });
                  });
                  return (
                    <View ref={(node: ViewRef) => { handoffNode = node; }}>
                      <TopicHandoffCard
                        card={computed(() => handoffSeg().card)}
                        highlighted={computed(
                          () => highlightedItemId() === handoffSeg().card.itemId,
                        )}
                        searchMatch={computed(() => handoffSeg().hasSearchMatch)}
                        activeSearchMatch={computed(() => handoffSeg().hasActiveSearchMatch)}
                        canJump={computed(
                          () => props.onOpenThread !== undefined && jumpThreadId() !== null,
                        )}
                        onJump={() => {
                          const target = jumpThreadId();
                          if (target !== null) props.onOpenThread?.(target as ThreadId);
                        }}
                      />
                    </View>
                  );
                }}
              </If>
              <If when={seg().kind === "delegation_notifications"}>
                {() => {
                  const group = computed(
                    () =>
                      seg() as Extract<TimelineSegment, { kind: "delegation_notifications" }>,
                  );
                  return (
                    <DelegationNotificationGroup
                      folded={computed(() => group().folded === true)}
                      notifications={computed(() => group().notifications)}
                      expandedIds={expandedDelegationNotifications}
                      highlightedItemId={highlightedItemId}
                      searchMatchSet={searchMatchSet}
                      activeSearchMatchId={activeSearchMatchId}
                      onToggle={toggleDelegationNotification}
                      onOpenThread={openDelegationThread}
                      canOpenGroup={props.onOpenThread !== undefined}
                      onItemRef={registerItemRef}
                      onItemUnref={unregisterItemRef}
                    />
                  );
                }}
              </If>
              <If when={seg().kind === "item"}>
                {() => {
                  const entry = computed(
                    () => seg() as Extract<TimelineSegment, { kind: "item" }>,
                  );
                  const item = computed(() => entry().item);
                  let itemNode: ViewRef | undefined;
                  effect(() => {
                    const id = item().id;
                    const node = itemNode;
                    if (node === undefined) return;
                    registerItemRef(id, node);
                    return () => unregisterItemRef(id, node);
                  });
                  return (
                    <View
                      ref={(node) => {
                        itemNode = node;
                        registerItemRef(item().id, node);
                      }}
                      class="rounded-lg"
                      classList={{
                        "ring-1 ring-amber-500/50 bg-amber-500/5":
                          highlightedItemId() !== item().id &&
                          searchMatchSet().has(item().id) &&
                          activeSearchMatchId() !== item().id,
                        "ring-2 ring-primary/60 bg-amber-500/5":
                          highlightedItemId() !== item().id &&
                          activeSearchMatchId() === item().id,
                        "ring-2 ring-primary/60 bg-primary/5 rounded-xl":
                          highlightedItemId() === item().id,
                      }}
                    >
                      <If when={isImportContinuation(item())}>
                        <Marker
                          variant="separator"
                          testID="timeline-import-divider"
                          class="py-1.5 text-xs"
                        >
                          <MarkerIcon>
                            <UiIcon name="gitBranch" class="size-3.5 shrink-0 tint-muted-foreground" />
                          </MarkerIcon>
                          <MarkerContent class="flex-row items-center gap-1.5">
                            <Text class="shrink truncate text-xs text-muted-foreground">{importLabel()}</Text>
                            <If when={originalThread() !== null}>
                              <UiButton
                                variant="ghost"
                                size="xs"
                                label="Open original thread"
                                testID="timeline-import-open"
                                onPress={openOriginalThread}
                                class="h-5 px-1.5"
                              />
                            </If>
                          </MarkerContent>
                        </Marker>
                      </If>
                      <If when={!isImportContinuation(item())}>
                        <NonWorkTimelineItem
                          registry={props.registry}
                          item={item}
                          getStreamingItemText={getStreamingItemText}
                          environmentId={computed(() => actionEnvironmentId())}
                          threadId={targetThreadId}
                          threadInteractionMode={computed(() => thread()?.interactionMode ?? null)}
                          workspaceRoot={workspaceRoot}
                          defaultRepo={defaultRepo}
                          citationJumpKey={computed(() => {
                            const active = activeCitationExpand();
                            return active !== null && active.messageId === item().id
                              ? active.key
                              : null;
                          })}
                          groupedWithPrevious={computed(() => entry().groupedWithPrevious)}
                          groupedWithNext={computed(() => entry().groupedWithNext)}
                          isLatestAssistant={computed(() => entry().isLatestAssistant)}
                          onOpenFile={openFileFromChat}
                          onLinkPress={handleChatLinkPress}
                          onOpenHtmlPreview={(req) => htmlPreview.set(req)}
                          onQuoteText={props.onQuoteText}
                          onQuoteCitation={props.onQuoteCitation}
                          onJumpToCitation={handleJumpToCitation}
                          onAssistantSelectionChange={handleAssistantSelectionChange}
                          onRegisterTextView={registerAssistantTextView}
                          onUnregisterTextView={unregisterAssistantTextView}
                          citationHighlight={citationHighlight}
                          onReadFile={readWorkspaceFile}
                          onWriteFile={needsBoundProject() ? undefined : writeWorkspaceFile}
                          onPlanSaveDialogOpenChange={onPlanSaveDialogOpenChange}
                          resolveImageSrc={resolveAttachmentImageSrc}
                          onPreviewAttachment={openAttachmentPreview}
                          resolveMarkdownImage={resolveMarkdownImage}
                          onPreviewMarkdownImage={openMarkdownImagePreview}
                          runsById={runsById}
                          delegationContextsByRun={delegationContextsByRun}
                          showFork={canForkItem(item())}
                          forking={item().runId !== null && forkingRunId() === item().runId}
                          forkMeta={forkMetaForRun(item().runId)}
                          canProposeTopicMemory={() => proposeTopicMemoryTopicId() !== null}
                          proposingTopicMemoryItemId={proposingMemoryItemId}
                          onProposeTopicMemory={(msg) => void proposeTopicMemory(msg)}
                          isSynchronized={threadSynchronized}
                          consumeEntranceAnimation={consumeEntranceAnimation}
                          onFork={() => {
                            const runId = item().runId;
                            if (runId !== null) void forkFromRun(runId);
                          }}
                        />
                      </If>
                    </View>
                  );
                }}
              </If>
            </View>
          </View>;
        }}
      </List>

      <If when={toolbarSelection()}>
        {(snap) => (
          <AssistantSelectionToolbar
            citation={snap().citation}
            anchor={snap().pageBounds}
            themeStyle={props.registry.themeStyle()}
            onCite={citeFromToolbar}
            onAskInSideChat={
              props.onAskInSideChat !== undefined ? askInSideChatFromToolbar : undefined
            }
            onDismiss={() => dismissToolbarSelection(false)}
            onPointerInsideChange={(inside) => {
              toolbarPointerInside = inside;
            }}
          />
        )}
      </If>

      <If when={selectionQuote() !== null && toolbarSelection() === null}>
        <View class="absolute bottom-14 self-center flex-row items-center gap-1 rounded-md border border-border/80 bg-background/95 py-0.5 pl-1 pr-1 shadow-sm">
          <UiButton
            variant="ghost"
            size="xs"
            onPress={quoteSelection}
            accessibilityLabel="Quote selection"
            testID="timeline-quote-selection"
            leading={<UiIcon name="quote" class="size-3 shrink-0 tint-muted-foreground" />}
            class="px-1.5"
          >
            <Text class="shrink-0 text-xs font-medium text-foreground">Quote selection</Text>
            <If when={selectionQuote()?.citation !== null}>
              <Text
                testID="timeline-quote-source-badge"
                class="shrink-0 text-[11px] text-muted-foreground"
              >
                · Assistant
              </Text>
            </If>
            <Text class="max-w-64 truncate text-xs text-muted-foreground">
              {selectionPreview()}
            </Text>
          </UiButton>
          <Tooltip
            side="top"
            delayDuration={400}
            trigger={
              <UiIconButton
                icon="x"
                size="xs"
                accessibilityLabel="Dismiss quote selection"
                onPress={dismissSelectionQuote}
                testID="timeline-quote-dismiss"
              />
            }
          >
            <TooltipContent text="Dismiss" />
          </Tooltip>
        </View>
      </If>

      <If when={!stickToBottom() && items().length > 0}>
        <View class="absolute bottom-3 self-center">
          <Tooltip
            side="top"
            delayDuration={350}
            trigger={
              <UiIconButton
                icon="arrowDown"
                size="md"
                onPress={jumpToLatest}
                accessibilityLabel="Jump to latest message"
                testID="timeline-jump-latest"
                class="bg-background/95 shadow-sm"
              />
            }
          >
            <TooltipContent text="Jump to latest" />
          </Tooltip>
        </View>
      </If>

      <If when={previewMedia() !== null}>
        <AttachmentPreviewDialog
          open={previewMedia() !== null}
          items={previewMedia() !== null ? [previewMedia()!] : []}
          initialIndex={0}
          registry={props.registry}
          onReadFile={readWorkspaceFile}
          onOpenFile={props.onOpenFile}
          onClose={() => previewMedia.set(null)}
        />
      </If>

      <If when={quickPreviewFile() !== null}>
        <FileQuickPreviewDialog
          target={quickPreviewFile()}
          workspaceRoot={workspaceRoot()}
          projectTitle={projectTitle()}
          readFile={readWorkspaceFile}
          needsBoundProject={needsBoundProject()}
          onOpenTopicOverview={props.onOpenTopicOverview}
          onClose={() => quickPreviewFile.set(null)}
          onOpenInPanel={
            needsBoundProject() || props.onOpenFile === undefined
              ? undefined
              : (path, line) => props.onOpenFile?.(path, line)
          }
          onQuoteFile={
            props.onQuoteText !== undefined
              ? (quote) => {
                  const rangeLabel =
                    quote.endLine > quote.startLine
                      ? `${quote.path}:${quote.startLine}-${quote.endLine}`
                      : `${quote.path}:${quote.startLine}`;
                  props.onQuoteText?.({
                    author: rangeLabel,
                    text: quote.text,
                  });
                }
              : undefined
          }
        />
      </If>

      <If when={htmlPreview() !== null}>
        <HtmlPreviewDialog
          request={htmlPreview()}
          onClose={() => htmlPreview.set(null)}
          onCopyText={writeTextToClipboard}
        />
      </If>
    </View>
  );
}

function DelegationNotificationGroup(props: {
  folded: Accessor<boolean>;
  notifications: Accessor<readonly TimelineDelegationNotification[]>;
  expandedIds: Accessor<Record<TurnItemId, boolean>>;
  highlightedItemId: Accessor<TurnItemId | null>;
  searchMatchSet: Accessor<Set<TurnItemId>>;
  activeSearchMatchId: Accessor<TurnItemId | null>;
  onToggle: (itemId: TurnItemId) => void;
  canOpenGroup: boolean;
  onOpenThread: (childThreadId: ThreadId | null) => void;
  onItemRef: (itemId: TurnItemId, node: ViewRef) => void;
  onItemUnref: (itemId: TurnItemId, node: ViewRef) => void;
}) {
  const firstId = computed(() => props.notifications()[0]?.id ?? "");
  const compact = computed(() => {
    const rows = props.notifications();
    const parent = rows[0]?.completedParentRunId;
    return props.folded() || (rows.length > 1 && !!parent && rows.every(row => row.completedParentRunId === parent));
  });
  const showRows = signal(false);
  effect(() => {
    firstId();
    showRows.set(false);
  });
  effect(() => {
    const target = props.activeSearchMatchId() ?? props.highlightedItemId();
    if (target && props.notifications().some(row => row.id === target)) showRows.set(true);
  });
  const visibleRows = computed(() => !compact() || showRows() ? props.notifications() : []);
  return (
    <Card
      testID={`timeline-delegation-group-${firstId()}`}
      class="gap-0.5 rounded-lg border-border/50 bg-muted/15 p-1 shadow-none"
    >
      <If when={props.folded() || props.notifications().length > 1}>
        <View class="flex-row items-center gap-1.5 px-1">
          <UiIcon name="bot" class="size-3 shrink-0 tint-muted-foreground" />
          <Text
            testID={`timeline-delegation-group-count-${firstId()}`}
            class="text-[11px] font-medium text-muted-foreground"
          >
            {props.folded() && props.notifications().length === 1
              ? props.notifications()[0]?.preview : `${props.notifications().length} agent updates`}
          </Text>
          <If when={compact()}>
            <UiButton
              variant="ghost"
              size="xs"
              testID={`timeline-delegation-group-toggle-${firstId()}`}
              label={showRows() ? "Collapse" : "Show results"}
              onPress={() => showRows.update(value => !value)}
              class="h-5 px-1.5 text-[11px]"
            />
          </If>
        </View>
      </If>
      <Each of={visibleRows()} key={(notification) => notification.id}>
        {(notification) => {
          let rowNode: ViewRef | undefined;
          effect(() => {
            const id = notification().id;
            const node = rowNode;
            if (node === undefined) return;
            props.onItemRef(id, node);
            return () => props.onItemUnref(id, node);
          });
          return (
            <DelegationNotificationRow
              notification={notification}
              expanded={computed(() => props.expandedIds()[notification().id] === true)}
              highlighted={computed(() => props.highlightedItemId() === notification().id)}
              searchMatch={computed(() => props.searchMatchSet().has(notification().id))}
              activeSearchMatch={computed(
                () => props.activeSearchMatchId() === notification().id,
              )}
              onToggle={() => props.onToggle(notification().id)}
              canOpen={props.canOpenGroup || notification().childThreadId !== null}
              onOpenThread={() => props.onOpenThread(notification().childThreadId)}
              onRef={(node) => {
                rowNode = node;
                props.onItemRef(notification().id, node);
              }}
            />
          );
        }}
      </Each>
    </Card>
  );
}

function DelegationNotificationRow(props: {
  notification: Accessor<TimelineDelegationNotification>;
  expanded: Accessor<boolean>;
  highlighted: Accessor<boolean>;
  searchMatch: Accessor<boolean>;
  activeSearchMatch: Accessor<boolean>;
  onToggle: () => void;
  canOpen: boolean;
  onOpenThread: () => void;
  onRef: (node: ViewRef) => void;
}) {
  const id = computed(() => props.notification().id);
  const lines = computed(() => props.notification().text.split(/\r?\n/));
  return (
    <View
      ref={props.onRef}
      testID={`timeline-delegation-notification-${id()}`}
      class="rounded-lg"
      classList={{
        "ring-1 ring-amber-500/50 bg-amber-500/5":
          !props.highlighted() && props.searchMatch() && !props.activeSearchMatch(),
        "ring-2 ring-primary/60 bg-amber-500/5":
          !props.highlighted() && props.activeSearchMatch(),
        "ring-2 ring-primary/60 bg-primary/5": props.highlighted(),
      }}
    >
      <Collapsible
        open={props.expanded()}
        onOpenChange={({ open }) => {
          if (open !== props.expanded()) props.onToggle();
        }}
      >
        <View class="min-h-6 flex-row items-center gap-1 px-1 py-0.5">
          <CollapsibleTrigger
            accessibilityLabel={`${props.expanded() ? "Collapse" : "Expand"} agent update`}
            testID={`timeline-delegation-toggle-${id()}`}
            class="flex-1 min-w-0 flex-row items-center gap-2 rounded-md py-0.5 hover:bg-accent/35 active:opacity-70"
          >
            <UiIcon name="bot" class="size-3.5 shrink-0 tint-muted-foreground" />
            <If when={props.notification().badge !== undefined}>
              <UiBadge
                label={props.notification().badge?.label ?? ""}
                tone={props.notification().badge?.tone ?? "neutral"}
                testID={`timeline-delegation-status-${id()}`}
              />
            </If>
            <Text
              testID={`timeline-delegation-summary-${id()}`}
              class="min-w-0 flex-1 truncate text-xs text-muted-foreground"
            >
              {props.notification().preview}
            </Text>
            <UiIcon
              name={props.expanded() ? "chevronDown" : "chevronRight"}
              class="size-3 shrink-0 tint-muted-foreground"
            />
          </CollapsibleTrigger>
          <If when={props.canOpen}>
            <Tooltip
              side="top"
              delayDuration={400}
              trigger={
                <UiIconButton
                  icon="externalLink"
                  size="xs"
                  accessibilityLabel={props.notification().childThreadId === null
                    ? "Open subagents" : `Open subagent thread ${props.notification().childThreadId}`}
                  onPress={props.onOpenThread}
                  testID={`timeline-delegation-open-${id()}`}
                />
              }
            >
              <TooltipContent
                text={props.notification().childThreadId === null
                  ? "Open subagents" : "Open subagent thread"}
              />
            </Tooltip>
          </If>
        </View>
        <CollapsibleContent contentClass="ml-5 mb-1 mt-0.5">
          <Card
            testID={`timeline-delegation-body-${id()}`}
            class="gap-1.5 rounded-lg border-border/50 bg-background/70 px-3 py-2 shadow-none"
          >
            <View
              testID={`timeline-delegation-full-${id()}`}
              class="gap-0.5"
            >
              <Each of={lines()} key={(line, index) => `${index}`}>
                {(line) => (
                  <Text class="text-xs leading-relaxed text-foreground select-text">
                    {line()}
                  </Text>
                )}
              </Each>
            </View>
            <If when={props.notification().attachments.length > 0}>
              <AttachmentGroup>
                <Each
                  of={props.notification().attachments}
                  key={(attachment) => attachment.id}
                >
                  {(attachment) => (
                    <Attachment size="xs" state="done" class="min-w-0">
                      <AttachmentMedia variant="icon">
                        <UiIcon name="paperclip" class="size-3.5 shrink-0 tint-muted-foreground" />
                      </AttachmentMedia>
                      <AttachmentContent>
                        <AttachmentTitle text={attachment().name} />
                      </AttachmentContent>
                    </Attachment>
                  )}
                </Each>
              </AttachmentGroup>
            </If>
          </Card>
        </CollapsibleContent>
      </Collapsible>
    </View>
  );
}

function WorkGroupView(props: {
  root: Accessor<string | null>;
  defaultRepo: Accessor<string | null>;
  environmentId: Accessor<string | null>;
  registry: ClientRegistry;
  group: Accessor<Extract<TimelineSegment, { kind: "work_group" }>>;
  getStreamingItemText: (itemId: TurnItemId, fallbackText: string) => string;
  expanded: Accessor<boolean>;
  highlightedItemId: Accessor<TurnItemId | null>;
  onItemRef: (id: TurnItemId, node: ViewRef) => void;
  onItemUnref: (id: TurnItemId, node: ViewRef) => void;
  onToggle: () => void;
  onOpenFile: ((path: string, line?: number) => void) | undefined;
  onLinkPress: (url: string, modifiers?: Modifiers) => void;
  onOpenHtmlPreview: (request: HtmlPreviewRequest) => void;
}) {
  const label = computed(() => (props.group().running ? props.group().liveLabel : props.group().summary));
  const icon = computed<IconName>(() => (props.group().running ? props.group().liveIcon : "wrench"));
  const hasHighlightedItem = computed(() => {
    const reqId = props.highlightedItemId();
    return reqId !== null && props.group().items.some((entry) => entry.id === reqId);
  });
  const promotedHtmlRenders = computed<Array<{ id: TurnItemId; card: HtmlRenderCardData }>>(() => {
    const out: Array<{ id: TurnItemId; card: HtmlRenderCardData }> = [];
    for (const entry of props.group().items) {
      if (entry.type !== "tool_call") continue;
      const card = parseHtmlRenderCard(entry);
      if (card !== null) out.push({ id: entry.id, card });
    }
    return out;
  });

  return (
    <View
      class="rounded-md"
      classList={{
        "ring-1 ring-amber-500/50 bg-amber-500/5":
          !hasHighlightedItem() &&
          props.group().hasSearchMatch &&
          !props.group().hasActiveSearchMatch,
        "ring-2 ring-primary/60 bg-amber-500/5":
          !hasHighlightedItem() && props.group().hasActiveSearchMatch,
        "ring-2 ring-primary/60 bg-primary/5 rounded-xl": hasHighlightedItem(),
      }}
    >
      <Collapsible
        open={props.expanded()}
        onOpenChange={({ open }) => {
          if (open !== props.expanded()) props.onToggle();
        }}
      >
        <CollapsibleTrigger
          accessibilityLabel={
            props.group().hasFailure ? `${label()}, tool call failed` : label()
          }
          testID={`work-group-${props.group().key}`}
          class="min-h-6 w-full flex-row items-center gap-2 rounded-md px-1 py-0.5 hover:bg-accent/40 active:opacity-70"
        >
          <If when={props.group().running}>
            <UiIcon
              name={icon()}
              motion={resolveActiveToolMotion(icon())}
              class="size-3.5 shrink-0 tint-sky-500"
            />
          </If>
          <If when={!props.group().running}>
            <UiIcon name={icon()} class="size-3.5 shrink-0 tint-muted-foreground" />
          </If>
          <Text
            class="min-w-0 truncate text-xs text-muted-foreground"
            classList={{
              "text-foreground": props.group().running,
            }}
          >
            {label()}
          </Text>
          <UiIcon
            name="chevronRight"
            rotateDeg={() => resolveChevronRotateDeg(props.expanded())}
            class="size-3 shrink-0 tint-muted-foreground"
          />
        </CollapsibleTrigger>
        <CollapsibleContent contentClass="ml-5 mt-1 gap-0.5">
          <Each of={props.group().items} key={(entry) => entry.id}>
            {(entry) => {
              let entryNode: ViewRef | undefined;
              effect(() => {
                const id = entry().id;
                const node = entryNode;
                if (node === undefined) return;
                props.onItemRef(id, node);
                return () => props.onItemUnref(id, node);
              });
              return (
                <View
                  ref={(node) => {
                    entryNode = node;
                    props.onItemRef(entry().id, node);
                  }}
                  classList={{
                    "ring-2 ring-primary/60 bg-primary/5 rounded-xl":
                      props.highlightedItemId() === entry().id,
                  }}
                >
                <If when={entry().type === "reasoning"}>
                  <ReasoningRow
                    item={entry as Accessor<ReasoningItem>}
                    getStreamingItemText={props.getStreamingItemText}
                    workspaceRoot={props.root}
                    defaultRepo={props.defaultRepo}
                    onLinkPress={props.onLinkPress}
                    onOpenHtmlPreview={props.onOpenHtmlPreview}
                  />
                </If>
                <If when={entry().type === "tool_call"}>
                  <ToolCallRow
                    root={props.root}
                    environmentId={props.environmentId}
                    registry={props.registry}
                    expanded={props.expanded}
                    item={entry as Accessor<ToolCallItem>}
                    onOpenFile={props.onOpenFile}
                  />
                </If>
              </View>
              );
            }}
          </Each>
        </CollapsibleContent>
      </Collapsible>
      <If when={!props.expanded() && promotedHtmlRenders().length > 0}>
        <View class="ml-5 mt-1 gap-1.5">
          <Each of={promotedHtmlRenders()} key={(entry) => entry.id}>
            {(entry) => (
              <HtmlRenderFrame
                registry={props.registry}
                environmentId={props.environmentId()}
                card={entry().card}
              />
            )}
          </Each>
        </View>
      </If>
    </View>
  );
}

function NonWorkTimelineItem(props: {
  registry: ClientRegistry;
  item: Accessor<NonWorkLogItem>;
  getStreamingItemText: (itemId: TurnItemId, fallbackText: string) => string;
  environmentId: Accessor<string | null>;
  threadId: Accessor<ThreadId | null>;
  threadInteractionMode: Accessor<InteractionMode | null>;
  workspaceRoot: Accessor<string | null>;
  defaultRepo: Accessor<string | null>;
  citationJumpKey: Accessor<string | null>;
  groupedWithPrevious: Accessor<boolean>;
  groupedWithNext: Accessor<boolean>;
  isLatestAssistant: Accessor<boolean>;
  onOpenFile: ((path: string, line?: number) => void) | undefined;
  onLinkPress: (url: string, modifiers?: Modifiers) => void;
  onOpenHtmlPreview: (request: HtmlPreviewRequest) => void;
  onQuoteText: ((quote: QuotedSnippet) => void) | undefined;
  onQuoteCitation:
    | ((citation: AssistantCitation, options?: { openComment?: boolean }) => void)
    | undefined;
  onJumpToCitation: (citation: AssistantCitation) => void;
  onAssistantSelectionChange: (
    messageId: TurnItemId,
    markdown: string,
    streaming: boolean,
    segmentIndex: number,
    event: TextViewSelectionEvent,
  ) => void;
  onRegisterTextView: (messageId: TurnItemId, segmentIndex: number, ref: TextViewRef) => void;
  onUnregisterTextView: (messageId: TurnItemId, segmentIndex: number, ref: TextViewRef) => void;
  citationHighlight: Accessor<CitationTextHighlight | null>;
  onReadFile: (path: string) => Promise<FileContent>;
  onWriteFile?: (request: FileWriteRequest) => Promise<FileWriteResult>;
  onPlanSaveDialogOpenChange: (open: boolean) => void;
  resolveImageSrc: (attachment: ChatAttachment) => string | null;
  onPreviewAttachment: (attachment: ChatAttachment, src?: string | null) => void;
  resolveMarkdownImage: (target: string) => ReturnType<typeof resolveMarkdownImageTarget>;
  onPreviewMarkdownImage: (image: { url: string; alt: string; path?: string }) => void;
  runsById: Accessor<Map<RunId, RunRecord>>;
  delegationContextsByRun: Accessor<Map<RunId, DelegationContextRecord>>;
  showFork: boolean;
  forking: boolean;
  forkMeta: ForkTurnActionMeta;
  canProposeTopicMemory: Accessor<boolean>;
  proposingTopicMemoryItemId: Accessor<TurnItemId | null>;
  onProposeTopicMemory: (item: AssistantMessageItem) => void;
  isSynchronized: Accessor<boolean>;
  consumeEntranceAnimation: (itemId: TurnItemId) => boolean;
  onFork: () => void;
}) {
  return (
    <>
      <If when={props.item().type === "user_message"}>
        {() => {
          const msgItem = computed(() => props.item() as UserMessageItem);
          const nonUserMeta = computed(() => classifyNonUserTimelineMessage(msgItem()));
          // The Lead's delegated prompt opens each task's run in a Worker thread.
          const delegationContext = computed(() => {
            const item = msgItem();
            if (item.runId === null || item.senderThreadId === undefined) return null;
            const context = props.delegationContextsByRun().get(item.runId);
            return context !== undefined && context.parentThreadId === item.senderThreadId
              ? context
              : null;
          });
          return (
            <>
              <If when={delegationContext()}>
                {(context) => <DelegationContextCard context={context} />}
              </If>
              <If when={nonUserMeta()}>
                {(meta) => (
                  <NonUserPromptRow
                    item={msgItem}
                    meta={meta}
                    onOpenFile={props.onOpenFile}
                    resolveImageSrc={props.resolveImageSrc}
                    onPreviewAttachment={props.onPreviewAttachment}
                  />
                )}
              </If>
              <If when={nonUserMeta() === null}>
                <UserMessageRow
                  item={msgItem}
                  groupedWithPrevious={props.groupedWithPrevious}
                  groupedWithNext={props.groupedWithNext}
                  consumeEntranceAnimation={props.consumeEntranceAnimation}
                  onOpenFile={props.onOpenFile}
                  onQuoteText={props.onQuoteText}
                  onJumpToCitation={props.onJumpToCitation}
                  resolveImageSrc={props.resolveImageSrc}
                  onPreviewAttachment={props.onPreviewAttachment}
                  showFork={props.showFork}
                  forking={props.forking}
                  forkMeta={props.forkMeta}
                  onFork={props.onFork}
                />
              </If>
            </>
          );
        }}
      </If>
      <If when={props.item().type === "assistant_message"}>
        <AssistantMessageRow
          item={props.item as Accessor<AssistantMessageItem>}
          getStreamingItemText={props.getStreamingItemText}
          environmentId={props.environmentId}
          threadId={props.threadId}
          threadInteractionMode={props.threadInteractionMode}
          workspaceRoot={props.workspaceRoot}
          defaultRepo={props.defaultRepo}
          citationJumpKey={props.citationJumpKey}
          isLatest={props.isLatestAssistant}
          isSynchronized={props.isSynchronized}
          consumeEntranceAnimation={props.consumeEntranceAnimation}
          runsById={props.runsById}
          onLinkPress={props.onLinkPress}
          onOpenHtmlPreview={props.onOpenHtmlPreview}
          onQuoteText={props.onQuoteText}
          onQuoteCitation={props.onQuoteCitation}
          onAssistantSelectionChange={props.onAssistantSelectionChange}
          onRegisterTextView={props.onRegisterTextView}
          onUnregisterTextView={props.onUnregisterTextView}
          citationHighlight={props.citationHighlight}
          onReadFile={props.onReadFile}
          onWriteFile={props.onWriteFile}
          onPlanSaveDialogOpenChange={props.onPlanSaveDialogOpenChange}
          resolveMarkdownImage={props.resolveMarkdownImage}
          onPreviewMarkdownImage={props.onPreviewMarkdownImage}
          showFork={props.showFork}
          forking={props.forking}
          forkMeta={props.forkMeta}
          canProposeTopicMemory={props.canProposeTopicMemory}
          proposingTopicMemory={
            () => props.proposingTopicMemoryItemId() === props.item().id
          }
          onProposeTopicMemory={props.onProposeTopicMemory}
          onFork={props.onFork}
        />
      </If>
      <If when={props.item().type === "runtime_request"}>
        <RuntimeRequestRow item={props.item as Accessor<RuntimeRequestItem>} />
      </If>
      <If when={props.item().type === "secret_request"}>
        <SecretRequestCard
          registry={props.registry}
          environmentId={props.environmentId}
          item={props.item as Accessor<SecretRequestItem>}
          onLinkPress={(url) => props.onLinkPress(url)}
        />
      </If>
      <If when={props.item().type === "error"}>
        <ErrorRow item={props.item as Accessor<ErrorItem>} />
      </If>
      <If when={props.item().type === "system_note"}>
        <SystemNoteRow item={props.item as Accessor<SystemNoteItem>} />
      </If>
    </>
  );
}

function MessageAttachments(props: {
  attachments: Accessor<readonly ChatAttachment[]>;
  onOpenFile: ((path: string) => void) | undefined;
  resolveImageSrc: (attachment: ChatAttachment) => string | null;
  onPreviewAttachment: (attachment: ChatAttachment, src?: string | null) => void;
}) {
  const imageAttachments = computed(() =>
    props
      .attachments()
      .map((attachment) => {
        const src = props.resolveImageSrc(attachment);
        return src !== null ? { attachment, src } : null;
      })
      .filter((entry): entry is { attachment: ChatAttachment; src: string } => entry !== null),
  );
  const nonImageAttachments = computed(() =>
    props.attachments().filter((attachment) => props.resolveImageSrc(attachment) === null),
  );

  return (
    <>
      <If when={imageAttachments().length > 0}>
        <AttachmentGroup testID="timeline-image-attachments" class="max-w-full">
          <Each of={imageAttachments()} key={(entry) => entry.attachment.id}>
            {(entry) => (
              <Attachment
                orientation="vertical"
                size="sm"
                state="done"
                style={cgearChamferFrameStyles(activeThemeStyle(), 6).outer}
                class={
                  activeThemeStyle() === "cgear"
                    ? "w-32 rounded-none border border-border/70 bg-background/85"
                    : "w-32 rounded-lg border-border/70 bg-background/85"
                }
              >
                <AttachmentMedia
                  variant="image"
                  src={entry().src}
                  alt={entry().attachment.name}
                  style={cgearChamferStyle(activeThemeStyle(), 4)}
                  class={
                    activeThemeStyle() === "cgear"
                      ? "rounded-none bg-muted/40"
                      : "rounded-md bg-muted/40"
                  }
                />
                <AttachmentContent>
                  <AttachmentTitle text={entry().attachment.name} />
                  <If when={entry().attachment.sizeBytes !== undefined}>
                    <AttachmentDescription
                      text={formatBytes(entry().attachment.sizeBytes ?? 0)}
                    />
                  </If>
                </AttachmentContent>
                <AttachmentTrigger
                  accessibilityLabel={`Preview ${entry().attachment.name}`}
                  testID={`timeline-image-thumb-${entry().attachment.id}`}
                  onPress={() => props.onPreviewAttachment(entry().attachment, entry().src)}
                />
              </Attachment>
            )}
          </Each>
        </AttachmentGroup>
      </If>
      <If when={nonImageAttachments().length > 0}>
        <AttachmentGroup testID="timeline-file-attachments" class="max-w-full">
          <Each of={nonImageAttachments()} key={(att) => att.id}>
            {(att) => (
              <Attachment
                orientation="horizontal"
                size="xs"
                state="done"
                style={cgearChamferFrameStyles(activeThemeStyle(), 6).outer}
                class={
                  activeThemeStyle() === "cgear"
                    ? "min-w-0 max-w-56 rounded-none border border-border/70 bg-background/80"
                    : "min-w-0 max-w-56 rounded-lg border-border/70 bg-background/80"
                }
              >
                <AttachmentMedia variant="icon">
                  <UiIcon
                    name={mediaKindIconName(
                      classifyMediaKind(att().mimeType, att().name),
                    )}
                    class="size-3.5 shrink-0 tint-muted-foreground"
                  />
                </AttachmentMedia>
                <AttachmentContent>
                  <AttachmentTitle text={att().name} />
                  <If when={att().sizeBytes !== undefined}>
                    <AttachmentDescription
                      text={formatBytes(att().sizeBytes ?? 0)}
                    />
                  </If>
                </AttachmentContent>
                <AttachmentTrigger
                  accessibilityLabel={`Preview ${att().name}`}
                  testID={`timeline-attachment-preview-${att().id}`}
                  onPress={() => props.onPreviewAttachment(att())}
                />
              </Attachment>
            )}
          </Each>
        </AttachmentGroup>
      </If>
    </>
  );
}

function NonUserPromptRow(props: {
  item: Accessor<UserMessageItem>;
  meta: Accessor<NonUserTimelineMessageMeta>;
  onOpenFile: ((path: string) => void) | undefined;
  resolveImageSrc: (attachment: ChatAttachment) => string | null;
  onPreviewAttachment: (attachment: ChatAttachment, src?: string | null) => void;
}) {
  const expanded = signal(false);
  effect(() => {
    props.item().id;
    expanded.set(false);
  });
  const attachments = computed(() => props.item().attachments ?? []);
  const timestampText = computed(() => formatRelativeTimestamp(props.item().createdAt));

  return (
    <View testID={`timeline-system-prompt-${props.item().id}`} class="rounded-md">
      <Collapsible
        open={expanded()}
        onOpenChange={({ open }) => expanded.set(open)}
      >
        <CollapsibleTrigger
          accessibilityLabel={`${expanded() ? "Collapse" : "Expand"} ${props.meta().title}`}
          testID={`timeline-system-prompt-toggle-${props.item().id}`}
          class="min-h-6 w-full flex-row items-center gap-2 rounded-md px-1 py-0.5 hover:bg-accent/35 active:opacity-70"
        >
          <If when={props.meta().badge !== null}>
            <Text class="shrink-0 font-mono text-[10px] font-semibold tracking-tight text-muted-foreground/80">
              {props.meta().badge!}
            </Text>
          </If>
          <If when={props.meta().badge === null && props.meta().icon !== null}>
            <UiIcon
              name={props.meta().icon!}
              class="size-3.5 shrink-0 tint-muted-foreground"
            />
          </If>
          <Text class="min-w-0 flex-1 truncate text-xs font-medium text-muted-foreground">
            {props.meta().title}
          </Text>
          <If when={timestampText() !== ""}>
            <Text class="shrink-0 text-[11px] font-mono text-muted-foreground/70">
              {timestampText()}
            </Text>
          </If>
          <UiIcon
            name={expanded() ? "chevronDown" : "chevronRight"}
            class="size-3 shrink-0 tint-muted-foreground"
          />
        </CollapsibleTrigger>
        <CollapsibleContent contentClass="ml-2.5 mb-1.5 mt-0.5 border-l border-border/50 pl-3.5 py-0.5">
          <View
            testID={`timeline-system-prompt-body-${props.item().id}`}
            class="min-w-0 gap-2"
          >
            <If when={props.item().text !== ""}>
              <Text class="text-xs leading-relaxed font-mono text-muted-foreground select-text">
                {props.item().text}
              </Text>
            </If>
            <If when={attachments().length > 0}>
              <MessageAttachments
                attachments={attachments}
                onOpenFile={props.onOpenFile}
                resolveImageSrc={props.resolveImageSrc}
                onPreviewAttachment={props.onPreviewAttachment}
              />
            </If>
          </View>
        </CollapsibleContent>
      </Collapsible>
    </View>
  );
}

function buildUserColorCodeDocument(text: string): TextViewDocument {
  const segments = splitTextWithInlineColorCodes(text);
  const content: TextViewInline[] = [];
  for (const seg of segments) {
    if (seg.kind === "colorCode") {
      content.push({ type: "code", code: seg.raw });
      content.push({
        type: "custom",
        name: COLOR_SWATCH_CUSTOM_NAME,
        attributes: { color: seg.color, raw: seg.raw },
      });
      continue;
    }
    if (seg.kind === "bareHex") {
      content.push({ type: "text", text: seg.raw });
      content.push({
        type: "custom",
        name: COLOR_SWATCH_CUSTOM_NAME,
        attributes: { color: seg.color, raw: seg.raw },
      });
      continue;
    }
    const lines = seg.text.split(/\r?\n/);
    for (let i = 0; i < lines.length; i += 1) {
      if (i > 0) content.push({ type: "break" });
      if (lines[i] !== "") {
        content.push({ type: "text", text: lines[i]! });
      }
    }
  }
  return { blocks: [{ type: "paragraph", content }] };
}

function UserMessageText(props: { text: string }) {
  const colorDoc = computed(() =>
    hasInlineColorCode(props.text) ? buildUserColorCodeDocument(props.text) : null,
  );
  return (
    <If
      when={colorDoc() !== null}
      else={
        <Text class="text-sm leading-relaxed text-message-foreground">
          {props.text}
        </Text>
      }
    >
      <TextView
        document={colorDoc()!}
        selectable
        class="text-sm leading-relaxed text-message-foreground"
        classes={{
          paragraph: "text-sm leading-relaxed text-message-foreground",
          code: "rounded bg-foreground/10 px-1 py-0.5 font-mono text-xs text-message-foreground",
        }}
        renderCustom={(node) => {
          if (node.name === COLOR_SWATCH_CUSTOM_NAME) {
            const color = parseCssColorLiteral(node.attributes?.color ?? "");
            if (color !== null) {
              return <InlineColorSwatch color={color} raw={node.attributes?.raw ?? color} />;
            }
          }
          return <View />;
        }}
      />
    </If>
  );
}

function UserMessageRow(props: {
  item: Accessor<UserMessageItem>;
  groupedWithPrevious: Accessor<boolean>;
  groupedWithNext: Accessor<boolean>;
  consumeEntranceAnimation: (itemId: TurnItemId) => boolean;
  onOpenFile: ((path: string) => void) | undefined;
  onQuoteText: ((quote: QuotedSnippet) => void) | undefined;
  onJumpToCitation: (citation: AssistantCitation) => void;
  resolveImageSrc: (attachment: ChatAttachment) => string | null;
  onPreviewAttachment: (attachment: ChatAttachment, src?: string | null) => void;
  showFork: boolean;
  forking: boolean;
  forkMeta: ForkTurnActionMeta;
  onFork: () => void;
}) {
  const hovered = signal(false);
  const entranceMotion = createMotion();
  let lastItemId: TurnItemId | null = null;
  effect(() => {
    const id = props.item().id;
    if (id === lastItemId) return;
    lastItemId = id;
    hovered.set(false);
    if (props.consumeEntranceAnimation(id) && !reduceMotion()) {
      entranceMotion.stop();
      entranceMotion.opacity.set(USER_MESSAGE_ENTRANCE_INITIAL.opacity);
      entranceMotion.translateY.set(USER_MESSAGE_ENTRANCE_INITIAL.translateY);
      entranceMotion.scale.set(USER_MESSAGE_ENTRANCE_INITIAL.scale);
      void entranceMotion.play(USER_MESSAGE_ENTRANCE_SPEC);
    } else {
      entranceMotion.reset();
    }
  });
  cleanup(() => {
    entranceMotion.stop();
  });
  const attachments = computed(() => props.item().attachments ?? []);
  const author = computed(() => userMessageAuthor(props.item()));
  const timestampText = computed(() => formatRelativeTimestamp(props.item().createdAt));
  const textSegments = computed(() => splitTextWithAssistantCitations(props.item().text));
  const hasCitations = computed(() =>
    textSegments().some((seg) => seg.kind === "citation"),
  );

  return (
    <View
      testID={`timeline-user-message-${props.item().id}`}
      style={entranceMotion.style}
      onMouseEnter={() => hovered.set(true)}
      onMouseLeave={() => hovered.set(false)}
      onFocusIn={() => hovered.set(true)}
      onFocusOut={() => hovered.set(false)}
    >
      <Message align="end">
        <MessageContent class="gap-1">
          <If when={props.item().text !== ""}>
            {/* Avoid nested w-fit inside Bubble+BubbleContent: Taffy 0.16.1 discards the
                max-w-[80%] clamp when resolving fit-content on the cross axis, causing
                unbreakable text to measure as one line and overlap MessageFooter (#335). */}
            <View
              testID={`timeline-user-bubble-${props.item().id}`}
              style={cgearChamferStyle(activeThemeStyle(), 8)}
              class={
                activeThemeStyle() === "cgear"
                  ? "self-end max-w-[80%] min-w-0 overflow-hidden rounded-none border border-transparent bg-message-surface px-3.5 py-2.5 text-sm leading-relaxed text-message-foreground"
                  : "self-end max-w-[80%] min-w-0 overflow-hidden rounded-xl border border-transparent bg-message-surface px-3.5 py-2.5 text-sm leading-relaxed text-message-foreground"
              }
              classList={{
                "rounded-tr-md": activeThemeStyle() !== "cgear" && props.groupedWithPrevious(),
                "rounded-br-md": activeThemeStyle() !== "cgear" && props.groupedWithNext(),
              }}
            >
                <View class="min-w-0 max-w-full gap-1.5" selectable>
                  <FileQuoteLinks
                    text={props.item().text}
                    testPrefix={`timeline-file-quote-${props.item().id}`}
                    onOpenFile={props.onOpenFile}
                  />
                  <If when={!hasCitations()}>
                    <UserMessageText text={props.item().text} />
                  </If>
                  <If when={hasCitations()}>
                    <View class="min-w-0 max-w-full">
                      <Each of={textSegments()} key={(_, idx) => `seg:${idx}`}>
                        {(seg, idx) => (
                          <>
                            <If when={seg().kind === "citation"}>
                              {() => {
                                const citSeg = computed(
                                  () =>
                                    seg() as Extract<
                                      ReturnType<typeof splitTextWithAssistantCitations>[number],
                                      { kind: "citation" }
                                    >,
                                );
                                return (
                                  <AssistantCitationEmbed
                                    citation={citSeg().citation}
                                    leading={citSeg().leading}
                                    trailing={citSeg().trailing}
                                    onJumpToCitation={props.onJumpToCitation}
                                    testID={`timeline-citation-embed-${props.item().id}-${idx()}`}
                                  />
                                );
                              }}
                            </If>
                            <If when={seg().kind === "text"}>
                              {() => {
                                const txtSeg = computed(
                                  () =>
                                    seg() as Extract<
                                      ReturnType<typeof splitTextWithAssistantCitations>[number],
                                      { kind: "text" }
                                    >,
                                );
                                return <UserMessageText text={txtSeg().text} />;
                              }}
                            </If>
                          </>
                        )}
                      </Each>
                    </View>
                  </If>
                </View>
            </View>
          </If>
          <If when={attachments().length > 0}>
            <MessageAttachments
              attachments={attachments}
              onOpenFile={props.onOpenFile}
              resolveImageSrc={props.resolveImageSrc}
              onPreviewAttachment={props.onPreviewAttachment}
            />
          </If>
          <MessageFooter
            class="h-6 shrink-0 gap-1 px-0.5 transition-opacity duration-150"
            classList={{
              "opacity-100": hovered(),
              "opacity-0 pointer-events-none": !hovered(),
            }}
          >
            <If when={timestampText() !== ""}>
              <Text class="pr-0.5 text-[11px] font-normal text-muted-foreground">
                {timestampText()}
              </Text>
            </If>
            <If when={props.onQuoteText !== undefined}>
              <Tooltip
                side="top"
                delayDuration={400}
                trigger={
                  <UiIconButton
                    icon="quote"
                    size="xs"
                    accessibilityLabel="Quote message"
                    onPress={() =>
                      props.onQuoteText?.({
                        text: props.item().text.slice(0, 400),
                        author: author(),
                      })
                    }
                    testID={`quote-user-${props.item().id}`}
                  />
                }
              >
                <TooltipContent text="Quote message" />
              </Tooltip>
            </If>
            <If when={props.showFork}>
              <Tooltip
                side="top"
                delayDuration={400}
                trigger={
                  <UiIconButton
                    icon="gitFork"
                    size="xs"
                    accessibilityLabel={props.forkMeta.label}
                    disabled={props.forking}
                    onPress={props.onFork}
                    testID={`fork-from-user-${props.item().id}`}
                  />
                }
              >
                <TooltipContent text={props.forkMeta.tooltip} />
              </Tooltip>
              <If when={props.forkMeta.hasLayerfsSnapshot && props.forkMeta.shortCommit !== null}>
                <UiBadge
                  label={props.forkMeta.shortCommit!}
                  tone="info"
                  mono
                  testID={`fork-layerfs-badge-user-${props.item().id}`}
                />
              </If>
            </If>
            <Tooltip
              side="top"
              delayDuration={400}
              trigger={
                <UiIconButton
                  icon="copy"
                  size="xs"
                  accessibilityLabel="Copy message"
                  onPress={() => {
                    void writeTextToClipboard(props.item().text).then((ok) => {
                      if (ok) toast.success("Copied to clipboard");
                      else toast.error("Failed to copy to clipboard");
                    });
                  }}
                />
              }
            >
              <TooltipContent text="Copy message" />
            </Tooltip>
          </MessageFooter>
        </MessageContent>
      </Message>
    </View>
  );
}

function AssistantMessageRow(props: {
  item: Accessor<AssistantMessageItem>;
  getStreamingItemText: (itemId: TurnItemId, fallbackText: string) => string;
  environmentId: Accessor<string | null>;
  threadId: Accessor<ThreadId | null>;
  threadInteractionMode: Accessor<InteractionMode | null>;
  workspaceRoot: Accessor<string | null>;
  defaultRepo: Accessor<string | null>;
  citationJumpKey: Accessor<string | null>;
  isLatest: Accessor<boolean>;
  isSynchronized: Accessor<boolean>;
  consumeEntranceAnimation: (itemId: TurnItemId) => boolean;
  runsById: Accessor<Map<RunId, RunRecord>>;
  onLinkPress: (url: string, modifiers?: Modifiers) => void;
  onOpenHtmlPreview: (request: HtmlPreviewRequest) => void;
  onQuoteText: ((quote: QuotedSnippet) => void) | undefined;
  onQuoteCitation:
    | ((citation: AssistantCitation, options?: { openComment?: boolean }) => void)
    | undefined;
  onAssistantSelectionChange: (
    messageId: TurnItemId,
    markdown: string,
    streaming: boolean,
    segmentIndex: number,
    event: TextViewSelectionEvent,
  ) => void;
  onRegisterTextView: (messageId: TurnItemId, segmentIndex: number, ref: TextViewRef) => void;
  onUnregisterTextView: (messageId: TurnItemId, segmentIndex: number, ref: TextViewRef) => void;
  citationHighlight: Accessor<CitationTextHighlight | null>;
  onReadFile: (path: string) => Promise<FileContent>;
  onWriteFile?: (request: FileWriteRequest) => Promise<FileWriteResult>;
  onPlanSaveDialogOpenChange: (open: boolean) => void;
  resolveMarkdownImage: (target: string) => ReturnType<typeof resolveMarkdownImageTarget>;
  onPreviewMarkdownImage: (image: { url: string; alt: string; path?: string }) => void;
  showFork: boolean;
  forking: boolean;
  forkMeta: ForkTurnActionMeta;
  canProposeTopicMemory: Accessor<boolean>;
  proposingTopicMemory: Accessor<boolean>;
  onProposeTopicMemory: (item: AssistantMessageItem) => void;
  onFork: () => void;
}) {
  const streaming = computed(() => props.item().streaming);
  const targetText = computed(() => {
    const item = props.item();
    if (!item.streaming) return item.text;
    return props.getStreamingItemText(item.id, item.text);
  });
  const revealedLength = signal(untracked(targetText).length);
  const revealedText = computed(() =>
    resolveRevealedStreamingText(
      targetText(),
      revealedLength(),
      streaming() && props.isSynchronized(),
      reduceMotion(),
    ),
  );
  const isPlanTurn = computed(() => {
    const runId = props.item().runId;
    const run = runId !== null ? props.runsById().get(runId) : undefined;
    return isPlanModeTurn(props.item(), run, props.threadInteractionMode());
  });
  const STREAM_PLAN_SEGMENTS_THROTTLE_MS = 60;
  const planSegments = signal(
    splitAssistantMessagePlanSegments(untracked(revealedText), {
      isPlanMode: untracked(isPlanTurn),
      streaming: untracked(streaming),
    }),
  );
  let lastPlanCommitAt = Date.now();
  let lastPlanText = untracked(revealedText);
  let lastPlanItemId: TurnItemId | null = untracked(() => props.item().id);
  let lastPlanMode = untracked(isPlanTurn);
  let lastPlanStreaming = untracked(streaming);
  let planFlushTimer: ReturnType<typeof setTimeout> | null = null;
  const clearPlanFlushTimer = () => {
    if (planFlushTimer !== null) {
      clearTimeout(planFlushTimer);
      planFlushTimer = null;
    }
  };
  const commitPlanSegments = (
    itemId: TurnItemId,
    text: string,
    isPlanMode: boolean,
    isStreaming: boolean,
  ) => {
    lastPlanItemId = itemId;
    lastPlanMode = isPlanMode;
    lastPlanStreaming = isStreaming;
    lastPlanText = text;
    lastPlanCommitAt = Date.now();
    planSegments.set(
      splitAssistantMessagePlanSegments(text, {
        isPlanMode,
        streaming: isStreaming,
      }),
    );
  };
  effect(() => {
    const itemId = props.item().id;
    const nextText = revealedText();
    const nextIsPlanMode = isPlanTurn();
    const nextStreaming = streaming();
    if (
      itemId === lastPlanItemId &&
      nextIsPlanMode === lastPlanMode &&
      nextStreaming === lastPlanStreaming &&
      nextText === lastPlanText
    ) {
      return;
    }
    if (
      !nextStreaming ||
      itemId !== lastPlanItemId ||
      nextIsPlanMode !== lastPlanMode ||
      nextText.length < lastPlanText.length ||
      !nextText.startsWith(lastPlanText)
    ) {
      clearPlanFlushTimer();
      commitPlanSegments(itemId, nextText, nextIsPlanMode, nextStreaming);
      return;
    }
    const elapsed = Date.now() - lastPlanCommitAt;
    if (elapsed >= STREAM_PLAN_SEGMENTS_THROTTLE_MS) {
      clearPlanFlushTimer();
      commitPlanSegments(itemId, nextText, nextIsPlanMode, nextStreaming);
      return;
    }
    if (planFlushTimer === null) {
      planFlushTimer = setTimeout(() => {
        planFlushTimer = null;
        if (disposed) return;
        commitPlanSegments(
          untracked(() => props.item().id),
          untracked(revealedText),
          untracked(isPlanTurn),
          untracked(streaming),
        );
      }, STREAM_PLAN_SEGMENTS_THROTTLE_MS - elapsed);
    }
  });
  const sourceTestId = computed(() => {
    const envId = props.environmentId();
    const threadId = props.threadId();
    if (envId === null || threadId === null) return undefined;
    return encodeAssistantCitationSourceTestId(envId, threadId, props.item().id);
  });
  const quotePlan =
    props.onQuoteCitation !== undefined || props.onQuoteText !== undefined
      ? (planMarkdown: string) => {
          const envId = props.environmentId();
          const threadId = props.threadId();
          if (props.onQuoteCitation !== undefined && envId !== null && threadId !== null) {
            const citation = createAssistantCitationFromMessage({
              environmentId: envId,
              threadId,
              messageId: props.item().id,
              messageText: planMarkdown,
            });
            if (citation !== null) {
              props.onQuoteCitation(citation);
              return;
            }
          }
          props.onQuoteText?.({
            text: planMarkdown.slice(0, 400),
            author: "Assistant",
          });
        }
      : undefined;
  const quoteResponse = () => {
    const envId = props.environmentId();
    const threadId = props.threadId();
    const liveText = untracked(targetText);
    if (props.onQuoteCitation !== undefined && envId !== null && threadId !== null) {
      const citation = createAssistantCitationFromMessage({
        environmentId: envId,
        threadId,
        messageId: props.item().id,
        messageText: liveText,
      });
      if (citation !== null) {
        props.onQuoteCitation(citation);
        return;
      }
    }
    props.onQuoteText?.({
      text: liveText.slice(0, 400),
      author: "Assistant",
    });
  };
  const hovered = signal(false);
  const copied = signal(false);
  const entranceMotion = createMotion();
  let lastItemId: TurnItemId | null = null;
  let copyResetTimer: ReturnType<typeof setTimeout> | null = null;
  let revealRafId: number | null = null;
  let revealTimerId: ReturnType<typeof setTimeout> | null = null;
  let copyGeneration = 0;
  let disposed = false;

  const clearCopyResetTimer = () => {
    if (copyResetTimer !== null) {
      clearTimeout(copyResetTimer);
      copyResetTimer = null;
    }
  };

  const cancelRevealTick = () => {
    if (revealRafId !== null) {
      if (typeof cancelAnimationFrame === "function") {
        cancelAnimationFrame(revealRafId);
      }
      revealRafId = null;
    }
    if (revealTimerId !== null) {
      clearTimeout(revealTimerId);
      revealTimerId = null;
    }
  };

  const stepReveal = () => {
    revealRafId = null;
    revealTimerId = null;
    if (disposed) return;
    const text = untracked(targetText);
    if (!untracked(streaming) || !untracked(props.isSynchronized) || reduceMotion()) {
      revealedLength.set(text.length);
      return;
    }
    const current = untracked(revealedLength);
    const next = advanceStreamingReveal(text, current, true);
    if (next !== current) {
      revealedLength.set(next);
    }
    if (next < text.length) {
      scheduleRevealTick();
    }
  };

  const scheduleRevealTick = () => {
    if (disposed || revealRafId !== null || revealTimerId !== null) return;
    if (typeof requestAnimationFrame === "function") {
      revealRafId = requestAnimationFrame(stepReveal);
    } else {
      revealTimerId = setTimeout(stepReveal, STREAM_REVEAL_FRAME_MS);
    }
  };

  effect(() => {
    const id = props.item().id;
    if (id === lastItemId) return;
    lastItemId = id;
    hovered.set(false);
    copied.set(false);
    copyGeneration += 1;
    clearCopyResetTimer();
    cancelRevealTick();

    const shouldAnimate = props.consumeEntranceAnimation(id);
    const reduced = reduceMotion();
    if (shouldAnimate && !reduced) {
      entranceMotion.stop();
      entranceMotion.opacity.set(ASSISTANT_MESSAGE_ENTRANCE_INITIAL.opacity);
      entranceMotion.translateY.set(ASSISTANT_MESSAGE_ENTRANCE_INITIAL.translateY);
      void entranceMotion.play(ASSISTANT_MESSAGE_ENTRANCE_SPEC);
    } else {
      entranceMotion.reset();
    }

    const initialText = untracked(targetText);
    const isStreaming = untracked(streaming);
    const synced = untracked(props.isSynchronized);
    if (shouldAnimate && isStreaming && synced && !reduced) {
      if (untracked(revealedLength) !== 0) revealedLength.set(0);
      if (initialText.length > 0) scheduleRevealTick();
    } else if (untracked(revealedLength) !== initialText.length) {
      revealedLength.set(initialText.length);
    }
  });

  effect(() => {
    const text = targetText();
    const isStreaming = streaming();
    const synced = props.isSynchronized();
    const reduced = reduceMotion();
    if (!isStreaming || !synced || reduced) {
      cancelRevealTick();
      if (untracked(revealedLength) !== text.length) {
        revealedLength.set(text.length);
      }
      return;
    }
    const current = untracked(revealedLength);
    if (text.length < current) {
      cancelRevealTick();
      revealedLength.set(text.length);
      return;
    }
    if (current < text.length) {
      scheduleRevealTick();
    }
  });

  cleanup(() => {
    disposed = true;
    copyGeneration += 1;
    clearCopyResetTimer();
    clearPlanFlushTimer();
    cancelRevealTick();
    entranceMotion.stop();
  });

  const copyResponse = () => {
    clearCopyResetTimer();
    copied.set(false);
    const generation = ++copyGeneration;
    void writeTextToClipboard(untracked(targetText)).then((ok) => {
      if (disposed || generation !== copyGeneration) return;
      if (!ok) {
        toast.error("Failed to copy to clipboard");
        return;
      }
      clearCopyResetTimer();
      copied.set(true);
      toast.success("Copied to clipboard");
      copyResetTimer = setTimeout(() => {
        copyResetTimer = null;
        if (!disposed) copied.set(false);
      }, 1600);
    });
  };

  const usageInfo = computed(() => {
    if (props.item().streaming) return null;
    const runId = props.item().runId;
    if (runId === null) return null;
    const run = props.runsById().get(runId);
    if (run === undefined || run.status !== "completed" || run.usage === undefined) {
      return null;
    }
    return {
      label: formatCompactTurnUsage(run.usage),
      lines: formatUsageTooltipLines(run.usage),
    };
  });

  const timestampText = computed(() =>
    props.item().streaming ? "" : formatRelativeTimestamp(props.item().createdAt),
  );

  return (
    <View
      class="min-w-0 px-1 py-0.5"
      style={entranceMotion.style}
      onMouseEnter={() => hovered.set(true)}
      onMouseLeave={() => hovered.set(false)}
      onFocusIn={() => hovered.set(true)}
      onFocusOut={() => hovered.set(false)}
    >
      <Message align="start">
        <MessageContent class="gap-1">
          <Bubble variant="ghost" align="start">
            <BubbleContent class="w-full min-w-0 gap-1" testID={sourceTestId()}>
              <Each
                of={planSegments()}
                key={(seg, idx) =>
                  seg.kind === "proposed_plan" ? `plan:${seg.planIndex}` : `md:${idx}`
                }
              >
                {(seg, idx) => (
                  <>
                    <If when={seg().kind === "markdown"}>
                      {() => {
                        const mdSeg = computed(
                          () => seg() as Extract<typeof planSegments extends Accessor<Array<infer T>> ? T : never, { kind: "markdown" }>,
                        );
                        const isLast = computed(() => idx() === planSegments().length - 1);
                        return (
                          <If when={mdSeg().text.trim().length > 0 || planSegments().length === 1}>
                            {() => {
                              const activeRanges = computed<TextViewRange[]>(() => {
                                const hl = props.citationHighlight();
                                if (
                                  hl !== null &&
                                  hl.messageId === props.item().id &&
                                  hl.segmentIndex === idx()
                                ) {
                                  return [hl.range];
                                }
                                return [];
                              });
                              let currentTv: TextViewRef | undefined;
                              effect(() => {
                                const msgId = props.item().id;
                                const segIdx = idx();
                                const tv = currentTv;
                                if (tv === undefined) return;
                                props.onRegisterTextView(msgId, segIdx, tv);
                                return () => props.onUnregisterTextView(msgId, segIdx, tv);
                              });
                              return (
                                <TimelineMarkdown
                                  markdown={mdSeg().text}
                                  streaming={streaming() && isLast()}
                                  streamingThrottleMs={
                                    streaming() && isLast() && props.isSynchronized() && !reduceMotion()
                                      ? 0
                                      : undefined
                                  }
                                  streamingCaret={
                                    streaming() && isLast() ? (
                                      <View class="ml-0.5 h-4 w-1.5 rounded-sm bg-primary" />
                                    ) : undefined
                                  }
                                  workspaceRoot={props.workspaceRoot()}
                                  defaultRepo={props.defaultRepo()}
                                  onLinkPress={props.onLinkPress}
                                  onOpenHtmlPreview={props.onOpenHtmlPreview}
                                  onCopyText={writeTextToClipboard}
                                  resolveImageUrl={props.resolveMarkdownImage}
                                  onPreviewImage={props.onPreviewMarkdownImage}
                                  textViewRef={(ref) => {
                                    currentTv = ref;
                                    props.onRegisterTextView(props.item().id, idx(), ref);
                                  }}
                                  onSelectionChange={(event) =>
                                    props.onAssistantSelectionChange(
                                      props.item().id,
                                      mdSeg().text,
                                      streaming() && isLast(),
                                      idx(),
                                      event,
                                    )
                                  }
                                  searchMatches={activeRanges().length > 0 ? activeRanges() : undefined}
                                  currentSearchMatch={activeRanges().length > 0 ? 0 : null}
                                  highlightClasses={CITATION_SEARCH_HIGHLIGHT_CLASSES}
                                />
                              );
                            }}
                          </If>
                        );
                      }}
                    </If>
                    <If when={seg().kind === "proposed_plan"}>
                      {() => {
                        const planSeg = computed(
                          () => seg() as Extract<typeof planSegments extends Accessor<Array<infer T>> ? T : never, { kind: "proposed_plan" }>,
                        );
                        return (
                          <ProposedPlanCard
                            planMarkdown={planSeg().planMarkdown}
                            status={planSeg().status}
                            streaming={planSeg().streaming}
                            closed={planSeg().closed}
                            testIdPrefix={`proposed-plan-${props.item().id}-${planSeg().planIndex}`}
                            workspaceRoot={props.workspaceRoot()}
                            citationJumpKey={props.citationJumpKey()}
                            onLinkPress={props.onLinkPress}
                            onOpenHtmlPreview={props.onOpenHtmlPreview}
                            onCopyText={writeTextToClipboard}
                            onQuotePlan={quotePlan}
                            onReadFile={props.onReadFile}
                            onWriteFile={props.onWriteFile}
                            onSaveDialogOpenChange={props.onPlanSaveDialogOpenChange}
                          />
                        );
                      }}
                    </If>
                  </>
                )}
              </Each>
            </BubbleContent>
          </Bubble>
          <MessageFooter
            class="mt-0.5 h-6 shrink-0 gap-1 transition-opacity duration-150"
            classList={{
              "opacity-100": !streaming() && (props.isLatest() || hovered()),
              "opacity-0 pointer-events-none": streaming() || (!props.isLatest() && !hovered()),
            }}
          >
            <If when={!streaming()}>
              <Tooltip
                side="top"
                delayDuration={400}
                trigger={
                  <UiIconButton
                    icon={copied() ? "check" : "copy"}
                    iconMotion={copied() ? "pop" : undefined}
                    size="xs"
                    accessibilityLabel={copied() ? "Copied" : "Copy response"}
                    onPress={copyResponse}
                    testID={`copy-assistant-${props.item().id}`}
                  />
                }
              >
                <TooltipContent text={copied() ? "Copied" : "Copy response"} />
              </Tooltip>
              <If when={props.onQuoteCitation !== undefined || props.onQuoteText !== undefined}>
                <Tooltip
                  side="top"
                  delayDuration={400}
                  trigger={
                    <UiIconButton
                      icon="quote"
                      size="xs"
                      accessibilityLabel="Quote response"
                      onPress={quoteResponse}
                      testID={`quote-assistant-${props.item().id}`}
                    />
                  }
                >
                  <TooltipContent text="Quote response" />
                </Tooltip>
              </If>
              <If when={props.canProposeTopicMemory() && targetText().trim() !== ""}>
                <Tooltip
                  side="top"
                  delayDuration={400}
                  trigger={
                    <UiIconButton
                      icon="bookmark"
                      size="xs"
                      accessibilityLabel="Propose Topic Memory"
                      disabled={props.proposingTopicMemory()}
                      onPress={() => props.onProposeTopicMemory(props.item())}
                      testID={`propose-memory-${props.item().id}`}
                    />
                  }
                >
                  <TooltipContent text="Propose Topic Memory" />
                </Tooltip>
              </If>
              <If when={props.showFork}>
                <Tooltip
                  side="top"
                  delayDuration={400}
                  trigger={
                    <UiIconButton
                      icon="gitFork"
                      size="xs"
                      accessibilityLabel={props.forkMeta.label}
                      disabled={props.forking}
                      onPress={props.onFork}
                      testID={`fork-from-run-${props.item().runId ?? ""}`}
                    />
                  }
                >
                  <TooltipContent text={props.forkMeta.tooltip} />
                </Tooltip>
                <If when={props.forkMeta.hasLayerfsSnapshot && props.forkMeta.shortCommit !== null}>
                  <UiBadge
                    label={props.forkMeta.shortCommit!}
                    tone="info"
                    mono
                    testID={`fork-layerfs-badge-run-${props.item().runId ?? ""}`}
                  />
                </If>
              </If>
              <If when={timestampText() !== ""}>
                <Text class="pl-1 text-[11px] font-normal text-muted-foreground">{timestampText()}</Text>
              </If>
              <If when={usageInfo()}>
                {(usage) => (
                  <UiTooltip
                    lines={usage().lines}
                    side="top"
                    trigger={
                      <View focusable class="flex-row items-center gap-1 rounded px-0.5">
                        <Text class="text-[11px] text-muted-foreground/50">·</Text>
                        <Text
                          testID={`assistant-usage-${props.item().runId ?? ""}`}
                          class="font-mono text-[11px] tabular-nums text-muted-foreground/80"
                        >
                          {usage().label}
                        </Text>
                      </View>
                    }
                  />
                )}
              </If>
            </If>
          </MessageFooter>
        </MessageContent>
      </Message>
    </View>
  );
}

function ReasoningRow(props: {
  item: Accessor<ReasoningItem>;
  getStreamingItemText: (itemId: TurnItemId, fallbackText: string) => string;
  workspaceRoot: Accessor<string | null>;
  defaultRepo: Accessor<string | null>;
  onLinkPress: (url: string, modifiers?: Modifiers) => void;
  onOpenHtmlPreview: (request: HtmlPreviewRequest) => void;
}) {
  const open = signal(props.item().streaming);
  effect(() => {
    props.item().id;
    open.set(props.item().streaming);
  });
  const streaming = computed(() => props.item().streaming);
  const itemText = computed(() => {
    const item = props.item();
    if (!item.streaming) return item.text;
    return props.getStreamingItemText(item.id, item.text);
  });
  const preview = computed(() => firstLinePreview(itemText(), 92));

  return (
    <View class="mb-0">
      <Collapsible
        open={open()}
        onOpenChange={({ open: next }) => open.set(next)}
      >
        <CollapsibleTrigger
          class="min-h-6 w-full flex-row items-center gap-2 rounded-md px-1 hover:bg-accent/35 active:opacity-70"
        >
          <If when={streaming()}>
            <UiIcon
              name="sparkles"
              motion="breathe"
              class="size-3.5 shrink-0 tint-sky-500"
            />
          </If>
          <If when={!streaming()}>
            <UiIcon name="sparkles" class="size-3.5 shrink-0 tint-muted-foreground" />
          </If>
          <Text class="shrink-0 text-xs font-medium text-muted-foreground">
            {streaming() ? "Thinking…" : "Thought"}
          </Text>
          <Text class="flex-1 min-w-0 truncate text-xs text-muted-foreground opacity-80">
            {preview() !== "" ? preview() : "Reasoning"}
          </Text>
          <UiIcon
            name="chevronRight"
            rotateDeg={() => resolveChevronRotateDeg(open())}
            class="size-3 shrink-0 tint-muted-foreground"
          />
        </CollapsibleTrigger>
        <CollapsibleContent contentClass="ml-2.5 mb-1.5 mt-0.5 border-l border-border/50 pl-3.5 py-0.5">
          <View class="min-w-0">
            <TimelineMarkdown
              markdown={itemText()}
              streaming={streaming()}
              compact
              workspaceRoot={props.workspaceRoot()}
              defaultRepo={props.defaultRepo()}
              onLinkPress={props.onLinkPress}
              onOpenHtmlPreview={props.onOpenHtmlPreview}
              onCopyText={writeTextToClipboard}
            />
          </View>
        </CollapsibleContent>
      </Collapsible>
    </View>
  );
}

function ToolCallRow(props: {
  root: Accessor<string | null>;
  environmentId: Accessor<string | null>;
  registry: ClientRegistry;
  expanded: Accessor<boolean>;
  item: Accessor<ToolCallItem>;
  onOpenFile: ((path: string, line?: number) => void) | undefined;
}) {
  const open = signal(false);
  const loadingDetails = signal(false);
  const detailsError = signal<string | null>(null);
  let detailsRequestGen = 0;
  effect(() => {
    props.item().id;
    detailsRequestGen += 1;
    open.set(false);
    loadingDetails.set(false);
    detailsError.set(null);
  });
  const htmlRenderCard = computed(() => parseHtmlRenderCard(props.item()));
  const excerpt = computed(() => open() && props.expanded() ? fileReadExcerpt(props.item()) : null);
  const inputText = computed(() => formatPayload(props.item().input));
  let outputScroll: ScrollRef | undefined;
  let followOutput = true;
  const stream = signal<OutputFrame | null>(null);
  const command = computed(() => classifyToolCallItem(props.item()) === "command");
  const itemId = computed(() => props.item().id);
  const threadId = computed(() => props.item().threadId);
  const detailsTruncated = computed(() => props.item().detailsTruncated === true);
  const fetchFullDetails = () => {
    const envId = props.environmentId();
    if (envId === null) return;
    const gen = ++detailsRequestGen;
    loadingDetails.set(true);
    detailsError.set(null);
    void props.registry
      .loadThreadTurnItem(envId, threadId(), itemId())
      .then(() => {
        if (gen !== detailsRequestGen) return;
        loadingDetails.set(false);
      })
      .catch((error: unknown) => {
        if (gen !== detailsRequestGen) return;
        loadingDetails.set(false);
        detailsError.set(error instanceof Error ? error.message : String(error));
      });
  };
  effect(() => {
    const isExpanded = props.expanded() && open();
    const isTruncated = detailsTruncated();
    const envId = props.environmentId();
    itemId();
    threadId();
    if (!isExpanded || !isTruncated || envId === null) return;
    fetchFullDetails();
  });
  effect(() => {
    followOutput = true;
    stream.set(null);
    if (!props.expanded() || !open() || !command()) return;
    return props.registry.activeStore()?.commandOutputs.watch(threadId(), itemId(), frame => stream.set(frame));
  });
  const outputText = computed(
    () =>
      stream()?.text ??
      extractReadableToolOutput(props.item().output) ??
      formatPayload(props.item().output),
  );
  const detectedPaths = computed(() => extractToolCallPaths(props.item().input));
  const presentation = computed(() => resolveToolCallPresentation(props.item(), props.root()));
  const extraInputText = computed(() => {
    const extra = presentation().extraInput;
    return extra !== null ? formatPayload(extra) : "";
  });
  const icon = computed(() =>
    toolIconName(
      presentation().rawCommand,
      detectedPaths(),
      classifyToolCallItem(props.item()),
    ),
  );
  const hasDetails = computed(
    () =>
      presentation().rawCommand !== null ||
      inputText().trim() !== "" ||
      outputText().trim() !== "" ||
      props.item().exitCode !== undefined,
  );
  const copySectionText = (text: string, label: string) => {
    void writeTextToClipboard(text).then((ok) => {
      if (ok) toast.success(`${label} copied`);
      else toast.error(`Failed to copy ${label}`);
    });
  };

  return (
    <View class="mb-0">
      <Collapsible
        open={open()}
        onOpenChange={({ open: next }) => open.set(next)}
      >
        <CollapsibleTrigger
          testID={`tool-call-toggle-${itemId()}`}
          class="h-6 w-full flex-row items-center gap-2 overflow-hidden rounded-md px-1 hover:bg-accent/35 active:opacity-70"
        >
          <If when={props.item().status === "inProgress"}>
            <UiIcon
              name={icon()}
              motion={resolveActiveToolMotion(icon())}
              class="size-3.5 shrink-0 tint-sky-500"
            />
          </If>
          <If when={props.item().status !== "inProgress"}>
            <UiIcon name={icon()} class="size-3.5 shrink-0 tint-muted-foreground" />
          </If>
          <Text class="max-w-44 shrink-0 truncate text-xs font-medium text-muted-foreground">
            {presentation().label}
          </Text>
          <Text
            class="flex-1 min-w-0 truncate text-xs text-muted-foreground opacity-85"
            classList={{ "font-mono": presentation().detailMono }}
          >
            {presentation().detail}
          </Text>
          <If when={presentation().lineCountHint !== null}>
            <Text class="shrink-0 font-mono text-[11px] text-muted-foreground/70">
              {presentation().lineCountHint}
            </Text>
          </If>
          <If when={props.item().exitCode !== undefined && props.item().exitCode !== 0}>
            <Text class="shrink-0 font-mono text-[11px] font-medium text-red-600 dark:text-red-400">
              {`exit ${props.item().exitCode}`}
            </Text>
          </If>
          <If when={props.item().status !== "inProgress"}>
            <View
              class="size-1.5 shrink-0 rounded-full"
              classList={toolStatusDotClass(props.item().status)}
            />
          </If>
          <UiIcon
            name="chevronRight"
            rotateDeg={() => resolveChevronRotateDeg(open())}
            class="size-3 shrink-0 tint-muted-foreground"
          />
        </CollapsibleTrigger>
        <CollapsibleContent contentClass="ml-2.5 mb-1.5 mt-0.5 border-l border-border/50 pl-3.5 py-0.5">
          <If when={htmlRenderCard() !== null}>
            <HtmlRenderFrame
              registry={props.registry}
              environmentId={props.environmentId()}
              card={htmlRenderCard()!}
            />
          </If>
          <View class="min-w-0 gap-2">
            <If when={excerpt() !== null}>
              <FileReadResult excerpt={excerpt()!} root={props.root()} onOpenFile={props.onOpenFile} />
            </If>
            <If when={!excerpt() && detectedPaths().length > 0}>
              <View class="min-w-0 gap-1">
                <Each of={detectedPaths()} key={(path) => path}>
                  {(path) => {
                    const displayPath = computed(() =>
                      formatDisplayFilePath(path(), props.root(), 72),
                    );
                    return (
                      <View class="min-w-0 flex-row items-center gap-1">
                        <If when={props.onOpenFile !== undefined}>
                          <UiTooltip
                            text={path()}
                            side="top"
                            trigger={
                              <HoverBaseButton
                                onPress={() => props.onOpenFile?.(path())}
                                accessibilityLabel={`Open ${path()}`}
                                class="min-w-0 max-w-full flex-row items-center gap-1.5 rounded-md px-1 py-0.5 text-left transition hover:bg-accent/60 active:opacity-80"
                              >
                                <UiIcon
                                  name="fileCode"
                                  class="size-3.5 shrink-0 tint-muted-foreground"
                                />
                                <Text class="min-w-0 flex-1 truncate font-mono text-xs text-foreground/85">
                                  {displayPath()}
                                </Text>
                              </HoverBaseButton>
                            }
                          />
                        </If>
                        <If when={props.onOpenFile === undefined}>
                          <UiTooltip
                            text={path()}
                            side="top"
                            trigger={
                              <View class="min-w-0 max-w-full flex-row items-center gap-1.5 px-1 py-0.5">
                                <UiIcon
                                  name="fileCode"
                                  class="size-3.5 shrink-0 tint-muted-foreground"
                                />
                                <Text class="min-w-0 flex-1 truncate font-mono text-xs text-muted-foreground">
                                  {displayPath()}
                                </Text>
                              </View>
                            }
                          />
                        </If>
                        <UiIconButton
                          icon="copy"
                          size="xs"
                          accessibilityLabel="Copy file path"
                          onPress={() => copySectionText(path(), "Path")}
                          class="size-5 shrink-0"
                        />
                      </View>
                    );
                  }}
                </Each>
              </View>
            </If>
            <If when={!excerpt() && presentation().rawCommand !== null}>
              <View class="min-w-0 gap-1" selectable>
                <View class="flex-row items-center justify-between gap-2">
                  <Text class="text-xs text-muted-foreground">
                    {presentation().commandLineCount > 1
                      ? `Command · ${presentation().commandLineCount} lines`
                      : "Command"}
                  </Text>
                  <UiIconButton
                    icon="copy"
                    size="xs"
                    accessibilityLabel="Copy command"
                    onPress={() => copySectionText(presentation().rawCommand!, "Command")}
                    class="size-5"
                  />
                </View>
                <Scroll style={{ maxHeight: 220 }}>
                  <Text
                    testID="tool-command-body"
                    class="text-xs font-mono leading-relaxed text-foreground"
                  >
                    {presentation().rawCommand}
                  </Text>
                </Scroll>
              </View>
            </If>
            <If when={!excerpt() && presentation().rawCommand !== null && extraInputText().trim() !== ""}>
              <View class="min-w-0 gap-0.5" selectable>
                <Text class="text-xs text-muted-foreground">Arguments</Text>
                <Scroll style={{ maxHeight: 160 }}>
                  <Text class="text-xs font-mono leading-relaxed text-foreground">
                    {extraInputText()}
                  </Text>
                </Scroll>
              </View>
            </If>
            <If
              when={
                !excerpt() &&
                presentation().rawCommand === null &&
                !presentation().hideRedundantInput &&
                inputText().trim() !== ""
              }
            >
              <View class="min-w-0 gap-1" selectable>
                <View class="flex-row items-center justify-between gap-2">
                  <Text class="text-xs text-muted-foreground">Input</Text>
                  <UiIconButton
                    icon="copy"
                    size="xs"
                    accessibilityLabel="Copy input"
                    onPress={() => copySectionText(inputText(), "Input")}
                    class="size-5"
                  />
                </View>
                <Scroll style={{ maxHeight: 220 }}>
                  <Text class="text-xs font-mono leading-relaxed text-foreground">{inputText()}</Text>
                </Scroll>
              </View>
            </If>
            <If when={!excerpt() && outputText().trim() !== ""}>
              <View class="min-w-0 gap-1" selectable>
                <View class="flex-row items-center justify-between gap-2">
                  <Text class="text-xs text-muted-foreground">
                    {stream()?.truncated ? "Output · earlier lines omitted" : "Output"}
                  </Text>
                  <UiIconButton
                    icon="copy"
                    size="xs"
                    accessibilityLabel="Copy output"
                    onPress={() => copySectionText(outputText(), "Output")}
                    class="size-5"
                  />
                </View>
                <Scroll
                  style={{ maxHeight: 280 }}
                  ref={node => { outputScroll = node; }}
                  onScroll={e => { followOutput = e.contentSize.height - e.offset.y - e.size.height <= 8; }}
                >
                  <Text testID={stream() ? "command-output-tail" : "tool-output"}
                    onLayout={() => {
                      if (command() && followOutput) outputScroll?.scrollToEnd({ animated: false });
                    }}
                    class="text-xs font-mono leading-relaxed text-foreground">{outputText()}</Text>
                </Scroll>
              </View>
            </If>
            <If when={loadingDetails()}>
              <Text class="text-xs text-muted-foreground">
                Loading tool details…
              </Text>
            </If>
            <If when={detailsError() !== null}>
              <View class="flex-row items-center gap-2">
                <Text class="flex-1 min-w-0 text-xs text-red-600 dark:text-red-400">
                  {`Failed to load tool details: ${detailsError() ?? ""}`}
                </Text>
                <UiButton
                  variant="secondary"
                  size="xs"
                  label="Retry"
                  onPress={fetchFullDetails}
                />
              </View>
            </If>
            <If when={!hasDetails() && !loadingDetails() && detailsError() === null && !detailsTruncated()}>
              <Text class="text-xs text-muted-foreground">
                No arguments or output recorded.
              </Text>
            </If>
          </View>
        </CollapsibleContent>
      </Collapsible>
    </View>
  );
}

function RuntimeRequestRow(props: { item: Accessor<RuntimeRequestItem> }) {
  const status = computed(() => requestStatusMeta(props.item().status));
  const questions = computed(() => props.item().questions ?? []);

  return (
    <Card
      class="gap-2 rounded-lg px-3 py-2.5 shadow-none"
      classList={{
        "border-amber-500/35 bg-amber-500/10": props.item().status === "pending",
        "border-emerald-500/25 bg-emerald-500/10":
          props.item().status === "approved" || props.item().status === "answered",
        "border-red-500/25 bg-red-500/10": props.item().status === "denied",
        "border-border/60 bg-muted/30": props.item().status === "cancelled",
      }}
    >
      <View class="flex-row items-center gap-2">
        <Text class="text-xs font-medium text-foreground">
          {requestKindLabel(props.item().kind)}
        </Text>
        <UiBadge label={status().label} tone={status().tone} />
        <Text class="flex-1 text-xs font-mono text-muted-foreground">
          {formatClock(props.item().createdAt)}
        </Text>
      </View>
      <If when={props.item().prompt}>
        {(prompt) => <Text class="text-sm text-foreground select-text">{prompt()}</Text>}
      </If>
      <If when={props.item().reason}>
        {(reason) => <Text class="text-xs text-muted-foreground select-text">{reason()}</Text>}
      </If>
      <Each of={questions()} key={(question) => question.id}>
        {(question) => (
          <Card class="gap-1 rounded-md border-border/60 bg-background/70 px-2.5 py-2 shadow-none">
            <Text class="text-xs font-medium text-muted-foreground">
              {question().header}
            </Text>
            <Text class="text-sm text-foreground select-text">{question().question}</Text>
            <If when={question().options.length > 0}>
              <View class="gap-1">
                <Each of={question().options} key={(option) => option.value ?? option.label}>
                  {(option) => (
                    <Text class="text-xs text-muted-foreground">
                      {option().description !== ""
                        ? `${option().label} — ${option().description}`
                        : option().label}
                    </Text>
                  )}
                </Each>
              </View>
            </If>
          </Card>
        )}
      </Each>
      <If when={props.item().decision !== undefined}>
        <Text class="text-xs font-mono text-muted-foreground">
          {`Decision: ${props.item().decision}`}
        </Text>
      </If>
      <If when={props.item().answers !== undefined}>
        <View class="gap-1">
          <Separator />
          <Text class="text-xs font-medium text-muted-foreground">Answer</Text>
          <Text class="text-xs font-mono text-foreground select-text">
            {formatPayload(props.item().answers)}
          </Text>
        </View>
      </If>
    </Card>
  );
}

function ErrorRow(props: { item: Accessor<ErrorItem> }) {
  return (
    <Alert
      variant="destructive"
      class="grid-cols-[1rem_1fr] gap-x-3 border-red-500/30 bg-red-500/10 py-2.5"
    >
      <UiIcon name="alertCircle" class="size-4 shrink-0 translate-y-0.5 text-current" />
      <View class="col-start-2 flex-row items-center gap-2">
        <AlertTitle
          title="Error"
          class="text-xs font-medium text-red-700 dark:text-red-300"
        />
        <If when={props.item().code}>
          {(code) => (
            <Text class="font-mono text-[11px] text-red-700/80 dark:text-red-300/80">
              {code()}
            </Text>
          )}
        </If>
        <Text class="flex-1 text-xs font-mono font-normal text-muted-foreground">
          {formatClock(props.item().createdAt)}
        </Text>
      </View>
      <AlertDescription class="gap-1 text-red-800 dark:text-red-200">
        <Text class="text-sm text-red-800 dark:text-red-200 select-text">
          {props.item().message}
        </Text>
        <If when={props.item().retryable}>
          <Text class="text-xs text-muted-foreground">This failure may be retryable.</Text>
        </If>
      </AlertDescription>
    </Alert>
  );
}

function SystemNoteRow(props: { item: Accessor<SystemNoteItem> }) {
  return (
    <>
      <If when={props.item().level === "info"}>
        <Marker variant="default" class="rounded-md bg-muted/25 px-2.5 py-1.5 text-xs">
          <MarkerIcon class="size-3.5">
            <UiIcon name="info" class="size-3.5 shrink-0 text-current" />
          </MarkerIcon>
          <MarkerContent class="flex-1 gap-0.5">
            <Text class="text-xs leading-relaxed text-foreground select-text">
              {props.item().message}
            </Text>
            <Text class="text-[11px] font-mono text-muted-foreground">
              {`Note · ${formatClock(props.item().createdAt)}`}
            </Text>
          </MarkerContent>
        </Marker>
      </If>
      <If when={props.item().level === "warning"}>
        <Alert
          class="grid-cols-[1rem_1fr] gap-x-3 border-amber-500/25 bg-amber-500/10 py-2"
        >
          <UiIcon name="alertTriangle" class="size-4 shrink-0 translate-y-0.5 text-current" />
          <AlertTitle
            title={`Warning · ${formatClock(props.item().createdAt)}`}
            class="text-xs font-medium text-muted-foreground"
          />
          <AlertDescription class="text-xs leading-relaxed text-foreground">
            <Text class="text-xs leading-relaxed text-foreground select-text">
              {props.item().message}
            </Text>
          </AlertDescription>
        </Alert>
      </If>
      <If when={props.item().level === "error"}>
        <Alert
          variant="destructive"
          class="grid-cols-[1rem_1fr] gap-x-3 border-red-500/25 bg-red-500/10 py-2"
        >
          <UiIcon name="alertCircle" class="size-4 shrink-0 translate-y-0.5 text-current" />
          <AlertTitle
            title={`System error · ${formatClock(props.item().createdAt)}`}
            class="text-xs font-medium text-red-700 dark:text-red-300"
          />
          <AlertDescription class="text-xs leading-relaxed text-foreground">
            <Text class="text-xs leading-relaxed text-foreground select-text">
              {props.item().message}
            </Text>
          </AlertDescription>
        </Alert>
      </If>
    </>
  );
}
