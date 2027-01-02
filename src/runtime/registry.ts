import { manualRoute, mergeLearnedRoutes, type ConnectionRoute } from "./routes";
import { batch, computed, signal, untracked, type Accessor, type Signal } from "nsh";
import { isAvailable } from "nsh/desktop";

import { narrowRuntimeMode } from "../contracts";
import type {
  AdvertisedEndpointsResponse,
  AuthScope,
  Actor,
  ApprovalDecision,
  AuthorizedSessionInfo,
  ChatAttachment,
  CheckpointRecord,
  CiLogsResponse,
  CiRerunResponse,
  CloneProjectRequest,
  CloneProjectResponse,
  CommandId,
  CommandReceipt,
  CreateInviteResponse,
  CreateProjectFromThreadResponse,
  DelegatedTaskId,
  DelegatedWakePolicy,
  EnsureScratchProjectRequest,
  EnsureScratchProjectResponse,
  EnvironmentId,
  ExternalAgentProvider,
  GitHookProgress,
  FileContent,
  FileContentSearchResult,
  FileEntry,
  FileEntryFilter,
  FileEntrySearchResult,
  FileWriteRequest,
  FileWriteResult,
  FsBrowseResult,
  GitBranchesSnapshot,
  WorkspaceScanFoldersResult,
  GitCommitRequest,
  GitCommitResult,
  GitCommitsSnapshot,
  VcsDiffSnapshot,
  ReviewDiffFileContentsInput,
  ReviewDiffFileContentsResult,
  ReviewDiffGroup,
  ReviewDiffGroupRequest,
  GitOperationResult,
  GitStackedActionRequest,
  GitStackedActionResult,
  GitStatusSnapshot,
  GlobalIssueListResponse,
  GlobalPullRequestListResponse,
  GlobalPullRequestListState,
  HandoffId,
  HostResourcesResponse,
  IgnoredFilesResult,
  ImportAgentSessionsRequest,
  ImportAgentSessionsResponse,
  IsoDateTime,
  LinkPullRequestRequest,
  McpServerConfig,
  WorkerPreset,
  WorkerPresetInput,
  McpServerProbeResult,
  ModelSelection,
  OrchestrationCommand,
  PairingExchangeRequest,
  PeerLinkId,
  PeerLinkRecord,
  PeerLinkRemoveResult,
  ProjectId,
  ProjectGitRemoteInfo,
  RunProjectScriptRequest,
  ProjectScriptsSnapshot,
  WorktreeSetupSnapshot,
  RetryWorktreeSetup,
  ProjectScriptSettings,
  SaveProjectScriptsRequest,
  ProviderInstanceDescriptor,
  ProviderInstanceId,
  ProviderModelInfo,
  ProviderModelOption,
  ReviewFastForward,
  PullRequestCreateRequest,
  PullRequestInfo,
  PullRequestActivityKind,
  PullRequestActivityPage,
  PullRequestDiffResponse,
  PullRequestDiscussionPage,
  RequestId,
  RunId,
  RuntimeMode,
  DeleteSavedSecretResponse,
  EphemeralSecretFileRequest,
  EphemeralSecretFileResponse,
  SaveSecretRequest,
  SavedSecretSummary,
  SavedSecretsListResponse,
  ScanAgentSessionsResponse,
  ScheduledTaskRecord,
  SecretRequestRespondRequest,
  ServerUpdateChannelResponse,
  ServerUpdateRequest,
  ServerUpdateResponse,
  ServerUpdateStatus,
  UpdateChannel,
  SecretRequestRespondResponse,
  ServerSettings,
  SessionId,
  StorageCleanupReport,
  StorageCleanupRequest,
  StorageSummaryResponse,
  TerminalCreateRequest,
  TerminalId,
  TaskFolderInspection,
  TerminalSessionInfo,
  ThreadGoalAction,
  ThreadGroup,
  ThreadHandoffRecord,
  ThreadId,
  ThreadItemsPage,
  ThreadPullRequestSnapshot,
  IssueComment,
  IssueCommentCreateRequest,
  IssueDetail,
  IssueListResponse,
  LinkIssueRequest,
  ThreadIssuesResponse,
  ThreadSearchResult,
  ThreadShell,
  ThreadTurnDiff,
  TopicAskApprovalDecision,
  TopicAskGrant,
  TopicAskGrantId,
  TopicAskGrantScope,
  TopicAskId,
  TopicAskRecord,
  TopicHandoffApprovalDecision,
  TopicHandoffGrant,
  TopicHandoffGrantId,
  TopicHandoffGrantScope,
  TopicHandoffId,
  TopicHandoffRecord,
  CandidateGroup,
  TopicDetail,
  TopicId,
  TopicMemoryEntryId,
  TopicMemoryHistoryRecord,
  PendingAttentionItem,
  TopicShell,
  TopicStarterSuggestionsResponse,
  TopicUsageSummaryQuery,
  TopicUsageSummaryResponse,
  TurnItem,
  TurnItemId,
  UsageSummaryQuery,
  UsageSummaryResponse,
  LayerfsCompactResult,
  LayerfsProjectStatus,
  WorkspaceBackendCapabilities,
  WorkspaceBackendKind,
  WorkspaceMode,
} from "../contracts";
import {
  attentionItemKey,
  commandResolvesAttention,
  withoutResolutions,
  withResolutions,
} from "./attentionResolution";
import {
  EnvironmentStore,
  hasUnseenThreadActivity,
  isThreadUnreadEffective,
} from "./environmentStore";
import {
  applyWorkspaceLocationChange,
  DEFAULT_WORKSPACE_VIEW,
  findNavigationStep,
  isWorkspaceLocationNavigable,
  MAX_NAVIGATION_HISTORY,
  nextWorkspaceView,
  pruneDeletedNavigationEntries,
  pruneNavigationForEnvironment,
  pushNavigationEntry,
  resolveWorkspaceLocation,
  type NavigationDirection,
  type NavigationEvent,
  type NavigationHistoryState,
  type NavigationResolution,
  type NavigationStep,
  type NeedsYouTopicFilter,
  type TopicViewMode,
  type WorkspaceLocation,
  type WorkspaceLocationChange,
  type WorkspacePage,
  type WorkspaceViewState,
} from "./navigationHistory";
import {
  adoptThreadHandoff as adoptThreadHandoffHttp,
  browseFilesystem as browseFilesystemHttp,
  buildAttachmentUrl,
  buildWorkspaceRawFileUrl,
  buildHttpBaseUrl,
  canonicalizeOrigin,
  cancelThreadHandoff as cancelThreadHandoffHttp,
  checkProtocolVersion,
  checkoutVcsBranch as checkoutVcsBranchHttp,
  clearRegisteredServerPublicKey,
  cloneProject as cloneProjectHttp,
  commitVcsChanges as commitVcsChangesHttp,
  createMcpServer as createMcpServerHttp,
  createPairingInvite as createPairingInviteHttp,
  createProjectFromThread as createProjectFromThreadHttp,
  compactLayerfsStore as compactLayerfsStoreHttp,
  exportThreadLayerfsGitBranch as exportThreadLayerfsGitBranchHttp,
  fetchWorkspaceBackends as fetchWorkspaceBackendsHttp,
  getProjectLayerfsStatus as getProjectLayerfsStatusHttp,
  getThreadWorkspaceProvenance as getThreadWorkspaceProvenanceHttp,
  initProjectLayerfsBase as initProjectLayerfsBaseHttp,
  refreshProjectLayerfsBase as refreshProjectLayerfsBaseHttp,
  remountThreadWorkspace as remountThreadWorkspaceHttp,
  unmountIdleLayerfsWorkspaces as unmountIdleLayerfsWorkspacesHttp,
  unmountThreadWorkspace as unmountThreadWorkspaceHttp,
  type ExportThreadLayerfsGitBranchRequest,
  type ExportThreadLayerfsGitBranchResponse,
  type RefreshProjectLayerfsBaseResponse,
  type RemountThreadWorkspaceResponse,
  type ThreadWorkspaceProvenanceResponse,
  type UnmountIdleLayerfsResponse,
  type UnmountThreadWorkspaceRequest,
  type UnmountThreadWorkspaceResponse,
  createScheduledTask as createScheduledTaskHttp,
  createTerminal as createTerminalHttp,
  createThreadPullRequest as createThreadPullRequestHttp,
  deleteMcpServer as deleteMcpServerHttp,
  createWorkerPreset as createWorkerPresetHttp,
  deleteWorkerPreset as deleteWorkerPresetHttp,
  fetchWorkerPresets as fetchWorkerPresetsHttp,
  updateWorkerPreset as updateWorkerPresetHttp,
  probeMcpServer as probeMcpServerHttp,
  deleteScheduledTask as deleteScheduledTaskHttp,
  clearTerminalHistory as clearTerminalHistoryHttp,
  restartTerminal as restartTerminalHttp,
  deleteTerminal as deleteTerminalHttp,
  discardVcsFile as discardVcsFileHttp,
  ensureScratchProject as ensureScratchProjectHttp,
  EnvironmentIdentityMismatchError,
  exchangePairingCode,
  fetchAdvertisedEndpoints as fetchAdvertisedEndpointsHttp,
  fetchServerUpdateChannel as fetchServerUpdateChannelHttp,
  fetchServerUpdateStatus as fetchServerUpdateStatusHttp,
  setServerUpdateChannel as setServerUpdateChannelHttp,
  triggerServerUpdate as triggerServerUpdateHttp,
  fetchAuthorizedSessions as fetchAuthorizedSessionsHttp,
  fetchCheckpoints as fetchCheckpointsHttp,
  fetchCheckpointTurnDiff as fetchCheckpointTurnDiffHttp,
  fetchEnvironmentDescriptor,
  fetchFiles as fetchFilesHttp,
  fetchIgnoredFiles as fetchIgnoredFilesHttp,
  fetchMcpServers as fetchMcpServersHttp,
  fetchModels,
  fetchPeerLinks as fetchPeerLinksHttp,
  fetchProjectGitRemote as fetchProjectGitRemoteHttp,
  fetchProjectScriptSettings as fetchProjectScriptSettingsHttp,
  fetchProjectScripts as fetchProjectScriptsHttp,
  fetchWorktreeSetup,
  runProjectScript as runProjectScriptHttp,
  retryWorktreeSetup as retryWorktreeSetupHttp,
  saveProjectScriptSettings as saveProjectScriptSettingsHttp,
  saveProjectScripts as saveProjectScriptsHttp,
  fetchProviders,
  fetchPullRequestActivity as fetchPullRequestActivityHttp,
  fetchPullRequestDiff as fetchPullRequestDiffHttp,
  fetchPullRequestDiscussions as fetchPullRequestDiscussionsHttp,
  fetchPullRequestCiLogs as fetchPullRequestCiLogsHttp,
  fetchScheduledTasks as fetchScheduledTasksHttp,
  fetchServerSettings as fetchServerSettingsHttp,
  fetchHostResources as fetchHostResourcesHttp,
  fetchUsageSummary as fetchUsageSummaryHttp,
  fetchTopicUsageSummary as fetchTopicUsageSummaryHttp,
  getStorageSummary as getStorageSummaryHttp,
  runStorageCleanup as runStorageCleanupHttp,
  fetchTaskFolderInspection,
  fetchTerminals as fetchTerminalsHttp,
  fetchThreadItemsPage as fetchThreadItemsPageHttp,
  fetchThreadTurnItem as fetchThreadTurnItemHttp,
  fetchThreadPreview as fetchThreadPreviewHttp,
  closeThreadPreview as closeThreadPreviewHttp,
  fastForwardReview as fastForwardReviewHttp,
  fetchThreadPullRequest as fetchThreadPullRequestHttp,
  fetchThreadPullRequests as fetchThreadPullRequestsHttp,
  listThreadIssues as listThreadIssuesHttp,
  linkThreadIssue as linkThreadIssueHttp,
  unlinkThreadIssue as unlinkThreadIssueHttp,
  readThreadIssue as readThreadIssueHttp,
  readProjectIssue as readProjectIssueHttp,
  readProjectFile as readProjectFileHttp,
  fetchProjectPullRequestDiscussions as fetchProjectPullRequestDiscussionsHttp,
  fetchProjectPullRequestActivity as fetchProjectPullRequestActivityHttp,
  fetchProjectPullRequestDiff as fetchProjectPullRequestDiffHttp,
  commentThreadIssue as commentThreadIssueHttp,
  listProjectIssues as listProjectIssuesHttp,
  listGlobalPullRequests as listGlobalPullRequestsHttp,
  listGlobalIssues as listGlobalIssuesHttp,
  linkThreadPullRequest as linkThreadPullRequestHttp,
  type LinkThreadIssueResponse,
  type LinkThreadPullRequestResponse,
  type UnlinkThreadIssueRequest,
  type UnlinkThreadIssueResponse,
  watchThreadPullRequest as watchThreadPullRequestHttp,
  unwatchThreadPullRequest as unwatchThreadPullRequestHttp,
  respondThreadPullRequest as respondThreadPullRequestHttp,
  listSavedSecrets as listSavedSecretsHttp,
  saveSecret as saveSecretHttp,
  deleteSavedSecret as deleteSavedSecretHttp,
  respondSecretRequest as respondSecretRequestHttp,
  storeEphemeralSecretFile as storeEphemeralSecretFileHttp,
  reviewThreadPullRequest as reviewThreadPullRequestHttp,
  mergeThreadPullRequest as mergeThreadPullRequestHttp,
  fetchProjectBranches,
  fetchProjectPullRequest,
  fetchProjectFolders,
  fetchVcsBranches as fetchVcsBranchesHttp,
  fetchVcsDiff as fetchVcsDiffHttp,
  fetchReviewFileContents as fetchReviewFileContentsHttp,
  fetchVcsDiffGroup as fetchVcsDiffGroupHttp,
  fetchVcsStatus as fetchVcsStatusHttp,
  gitInit as gitInitHttp,
  gitPull as gitPullHttp,
  gitPush as gitPushHttp,
  gitStackedAction as gitStackedActionHttp,
  listVcsCommits as listVcsCommitsHttp,
  pairPeerLink as pairPeerLinkHttp,
  probePeerLink as probePeerLinkHttp,
  requestPeerClientPairing as requestPeerClientPairingHttp,
  fetchThreadShell as fetchThreadShellHttp,
  cancelUsageLimitRecovery as cancelUsageLimitRecoveryHttp,
  retryUsageLimitRecoveryNow as retryUsageLimitRecoveryNowHttp,
  type CancelUsageLimitRecoveryResponse,
  previewThreadHandoff as previewThreadHandoffHttp,
  purgeRevokedSessions as purgeRevokedSessionsHttp,
  readRemoteFile as readRemoteFileHttp,
  refreshProviderDescriptor as refreshProviderDescriptorHttp,
  rerunPullRequestCi as rerunPullRequestCiHttp,
  revokeAuthorizedSession as revokeAuthorizedSessionHttp,
  revokePeerLink as revokePeerLinkHttp,
  rollbackCheckpoint as rollbackCheckpointHttp,
  RpcHttpError,
  runScheduledTaskNow as runScheduledTaskNowHttp,
  searchFileEntries as searchFileEntriesHttp,
  searchRemoteFiles as searchRemoteFilesHttp,
  searchThreads as searchThreadsHttp,
  stageVcsFile as stageVcsFileHttp,
  startThreadHandoff as startThreadHandoffHttp,
  scanAgentSessions as scanAgentSessionsHttp,
  importAgentSessions as importAgentSessionsHttp,
  unstageVcsFile as unstageVcsFileHttp,
  updateEnvironmentName as updateEnvironmentNameHttp,
  updateMcpServer as updateMcpServerHttp,
  updateScheduledTask as updateScheduledTaskHttp,
  updateServerSettings as updateServerSettingsHttp,
  uploadAttachment as uploadAttachmentHttp,
  fetchAttachmentBytes as fetchAttachmentBytesHttp,
  fetchWorkspaceRawFileBytes as fetchWorkspaceRawFileBytesHttp,
  listTopicsHttp,
  exportTopicMarkdownHttp,
  fetchTopicStarterSuggestionsHttp,
  promoteCandidateHttp,
  getTopicDetailHttp,
  listTopicMemoryHistoryHttp,
  listTopicAsksHttp,
  respondTopicAskApprovalHttp,
  listTopicAskGrantsHttp,
  createTopicAskGrantHttp,
  revokeTopicAskGrantHttp,
  listTopicHandoffsHttp,
  respondTopicHandoffApprovalHttp,
  listTopicHandoffGrantsHttp,
  createTopicHandoffGrantHttp,
  revokeTopicHandoffGrantHttp,
  type TopicMarkdownExportResponse,
  verifyAttachment as verifyAttachmentHttp,
  type AttachmentBytesResult,
  type AttachmentVerification,
  writeRemoteFile as writeRemoteFileHttp,
  type CheckpointTurnDiffOptions,
  type CiLogsOptions,
  type CiRerunOptions,
  type CreateInviteRequest,
  type DirectTarget,
  type FileSearchOptions,
  type HandoffPreviewRequest,
  type HandoffPreviewResponse,
  type McpServerCreateRequest,
  type McpServerUpdateRequest,
  type OkResponse,
  type PairPeerLinkRequest,
  type RunScheduledTaskResponse,
  type ScanAgentSessionsOptions,
  type ScheduledTaskCreateRequest,
  type ScheduledTaskUpdateRequest,
  type StartHandoffRequest,
  type ThreadPullRequestMergeRequest,
  type ThreadPullRequestMergeResponse,
  type ThreadPullRequestRespondRequest,
  type ThreadPullRequestRespondResponse,
  type ThreadPullRequestReviewRequest,
  type ThreadPullRequestReviewResponse,
  type ThreadPullRequestsResponse,
  type ThreadPullRequestUnwatchRequest,
  type ThreadPullRequestWatchRequest,
  type ThreadPullRequestWatchResponse,
  type ThreadSearchOptions,
  type UploadAttachmentInput,
  type VcsBranchesOptions,
  type VcsDiffOptions,
} from "./rpcClient";
import {
  createDefaultCredentialStore,
  migratePlaintextCredentialsToKeychain,
} from "./keychainCredentialStore";
import {
  dedupeSavedEnvironments,
  draftKey,
  draftPrefix,
  loadDrafts,
  loadEnvironmentProfiles,
  loadEnvironmentRecordsWithCredential,
  loadFollowUpBehavior,
  loadLastRuntimeMode,
  loadLastSelection,
  loadProjectModels,
  loadModelPreferences,
  saveModelPreference,
  loadRecentModels,
  loadTheme,
  loadThemeStyle,
  mergeRecentModelEntry,
  recordRecentModel,
  removeEnvironmentWithCredential,
  mergeDraftsSnapshot,
  saveEnvironmentWithCredential,
  saveFollowUpBehavior,
  saveLastModelForProject,
  saveLastRuntimeMode,
  saveLastSelection,
  saveTheme,
  saveThemeStyle,
  setDraft as persistDraft,
  updateEnvironmentProfile,
  type CredentialStorageCapability,
  type CredentialStore,
  type FollowUpBehavior,
  type LastSelection,
  type RecentModelEntry,
  type SavedEnvironment,
  type ThemePreference,
  type ThemeStyle,
} from "./storage";
import {
  connectLinkedEnvironment,
  type LinkedConnectOutcome,
} from "./linkedEnvironmentConnect";
import {
  EnvironmentSupervisor,
  type ConnectionWakeupReason,
  type SupervisorSubscriptionSnapshot,
} from "./supervisor";

/** How long new activity in the open thread waits before one shared visit report. */
const ACTIVE_THREAD_VISIT_DELAY_MS = 1_000;

type WithoutCommandId<T> = T extends { commandId: CommandId } ? Omit<T, "commandId"> : never;

/** An orchestration command before the registry assigns its idempotency `commandId`. */
export type OrchestrationCommandInput = WithoutCommandId<OrchestrationCommand> & {
  commandId?: CommandId;
};

export interface PendingAttentionEntry {
  readonly key: string;
  readonly environmentId: EnvironmentId;
  readonly environmentName: string;
  readonly stale: boolean;
  readonly item: PendingAttentionItem;
  readonly topicTitle?: string;
  readonly threadTitle?: string;
  readonly projectTitle?: string;
}

export interface PendingAttentionIndex {
  readonly all: readonly PendingAttentionEntry[];
  readonly byTopicKey: ReadonlyMap<string, readonly PendingAttentionEntry[]>;
  readonly byThreadKey: ReadonlyMap<string, readonly PendingAttentionEntry[]>;
}

const EMPTY_PENDING_ATTENTION: readonly PendingAttentionEntry[] = [];

/** Collision-free map key for per-Topic pending attention lookups. */
export function pendingAttentionTopicKey(
  environmentId: EnvironmentId,
  topicId: TopicId,
): string {
  return JSON.stringify([environmentId, topicId]);
}

/** Collision-free map key for per-Thread pending attention lookups. */
export function pendingAttentionThreadKey(
  environmentId: EnvironmentId,
  threadId: ThreadId,
): string {
  return JSON.stringify([environmentId, threadId]);
}

export interface SetDraftOptions {
  /** Coalesce rapid writes (e.g. typing) into a single debounced storage flush. */
  debounce?: boolean;
  /**
   * Notify `draftSyncRevision` consumers of content changes even when empty/non-empty
   * presence did not change. Defaults to `true` for external/programmatic writes.
   */
  notifySync?: boolean;
}

export interface ClientRegistryOptions {
  /** WebSocket path on the target server; defaults to `DEFAULT_WS_PATH`. */
  wsPath?: string;
  /** Override the default credential store. */
  credentialStore?: CredentialStore;
  /** Debounce window for `setDraft(..., { debounce: true })` writes in ms. Defaults to 300. */
  draftPersistDebounceMs?: number;
}

export interface PairAndConnectInput {
  host: string;
  port: number;
  useTls: boolean;
  code: string;
  deviceLabel: string;
  deviceOs?: string;
  deviceType?: string;
  /** Optional server X25519 public key (unpadded base64url) to encrypt & pin pairing. */
  serverPublicKey?: string;
  /** When explicitly re-pairing an existing environment, rejects mismatched server identities. */
  expectedEnvironmentId?: EnvironmentId;
  /** False keeps the current selection when a new environment connects. */
  selectOnConnect?: boolean;
}

export interface EnvironmentConnection {
  readonly environmentId: EnvironmentId;
  /** Saved host and preferred route. HTTP uses the supervisor’s verified address. */
  saved: SavedEnvironment;
  readonly store: EnvironmentStore;
  readonly supervisor: EnvironmentSupervisor;
}

export interface ForkThreadOptions {
  upToRunId?: RunId;
  title?: string;
  workspaceMode?: WorkspaceMode;
  workspaceBackend?: WorkspaceBackendKind;
  sideChat?: boolean;
}

export interface RemoteThreadTarget {
  /** Local paired environment holding the peer link used to observe the remote thread. */
  readonly viaEnvironmentId: EnvironmentId;
  /** Peer link id on `viaEnvironmentId`. */
  readonly linkId: PeerLinkId;
  /** Thread id on the execution host. */
  readonly remoteThreadId: ThreadId;
  /** Expected execution host environmentId when already known. */
  readonly remoteEnvironmentId?: EnvironmentId;
}

export type RemoteThreadOpenMode = "direct" | "linked" | "unavailable";

export type RemoteThreadRouteReason =
  | "same_environment"
  | "direct_connected"
  | "direct_offline"
  | "linked_only"
  | "link_missing"
  | "link_revoked"
  | "environment_mismatch"
  | "via_environment_missing";

export interface RemoteThreadRouteResolution {
  readonly mode: RemoteThreadOpenMode;
  readonly executionEnvironmentId: EnvironmentId | null;
  readonly viaEnvironmentId: EnvironmentId;
  readonly linkId: PeerLinkId;
  readonly remoteThreadId: ThreadId;
  readonly link: PeerLinkRecord | null;
  readonly reason: RemoteThreadRouteReason;
}

export type RemoteThreadRoutingErrorCode =
  | RemoteThreadRouteReason
  | "execution_host_not_paired"
  | "request_thread_mismatch"
  | "request_not_pending";

export class RemoteThreadRoutingError extends Error {
  readonly code: RemoteThreadRoutingErrorCode;
  readonly route: RemoteThreadRouteResolution | null;

  constructor(
    code: RemoteThreadRoutingErrorCode,
    message: string,
    route: RemoteThreadRouteResolution | null = null,
  ) {
    super(message);
    this.name = "RemoteThreadRoutingError";
    this.code = code;
    this.route = route;
  }
}

export interface RemoteRuntimeRequestResponse {
  readonly requestId: RequestId;
  readonly decision?: ApprovalDecision;
  readonly feedback?: string;
  readonly answers?: unknown;
  readonly answeredBy: Actor;
  readonly commandId?: CommandId;
}

export type ModelCatalogPhase = "idle" | "loading" | "ready" | "error";

export interface ModelCatalogStatus {
  readonly phase: ModelCatalogPhase;
  readonly refreshing: boolean;
  readonly error: string | null;
  readonly updatedAt: string | null;
}

const IDLE_MODEL_CATALOG_STATUS: ModelCatalogStatus = {
  phase: "idle",
  refreshing: false,
  error: null,
  updatedAt: null,
};

function errorMessageOf(error: unknown): string {
  if (error instanceof Error) {
    return error.message !== "" ? error.message : error.name;
  }
  if (typeof error === "string") return error;
  return String(error);
}

function modelCatalogEnvKey(environmentId: EnvironmentId): string {
  return `env:${environmentId.length}:${environmentId}`;
}

function modelCatalogKey(environmentId: EnvironmentId, instanceId: string): string {
  return `inst:${environmentId.length}:${environmentId}${instanceId}`;
}

function modelCatalogKeyPrefix(environmentId: EnvironmentId): string {
  return `inst:${environmentId.length}:${environmentId}`;
}

function cloneProviderModelOption(option: ProviderModelOption): ProviderModelOption {
  const cloned: ProviderModelOption = {
    id: option.id,
    values: [...option.values],
  };
  if (option.default !== undefined) cloned.default = option.default;
  return cloned;
}

function cloneProviderModelInfo(model: ProviderModelInfo): ProviderModelInfo {
  const cloned: ProviderModelInfo = { id: model.id };
  if (model.label !== undefined) cloned.label = model.label;
  if (model.description !== undefined) cloned.description = model.description;
  if (model.options !== undefined) cloned.options = model.options.map(cloneProviderModelOption);
  if (model.contextWindow !== undefined) cloned.contextWindow = model.contextWindow;
  if (model.isDefault !== undefined) cloned.isDefault = model.isDefault;
  return cloned;
}

function cloneProviderDescriptor(
  descriptor: ProviderInstanceDescriptor,
): ProviderInstanceDescriptor {
  return {
    ...descriptor,
    status: { ...descriptor.status },
    capabilities: {
      ...descriptor.capabilities,
      sessions: { ...descriptor.capabilities.sessions },
      turns: { ...descriptor.capabilities.turns },
      streaming: { ...descriptor.capabilities.streaming },
      tools: { ...descriptor.capabilities.tools },
      approvals: { ...descriptor.capabilities.approvals },
    },
    models: (descriptor.models ?? []).map(cloneProviderModelInfo),
  };
}

function isLoopbackHost(host: string): boolean {
  const normalized = host.trim().toLowerCase().replace(/^\[|\]$/g, "");
  return normalized === "127.0.0.1" || normalized === "localhost" || normalized === "::1";
}

function cloneModelSelection(selection: ModelSelection): ModelSelection {
  if (selection.options === undefined) {
    return { instanceId: selection.instanceId, model: selection.model };
  }
  return {
    instanceId: selection.instanceId,
    model: selection.model,
    options: selection.options.map((option) => ({ id: option.id, value: option.value })),
  };
}

/**
 * Client-side registry for direct-IP cgear-server environments.
 *
 * Owns saved credentials, per-environment stores/supervisors, the active
 * selection, command dispatch, and unsent thread drafts.
 */
export class ClientRegistry {
  readonly environments: Signal<SavedEnvironment[]> = signal<SavedEnvironment[]>([]);
  readonly activeEnvironmentId: Signal<EnvironmentId | null> = signal<EnvironmentId | null>(null);
  readonly activeProjectId: Signal<ProjectId | null> = signal<ProjectId | null>(null);
  readonly activeThreadId: Signal<ThreadId | null> = signal<ThreadId | null>(null);
  readonly initialized: Signal<boolean> = signal<boolean>(false);
  readonly missingCredentialEnvironmentIds: Signal<EnvironmentId[]> = signal<EnvironmentId[]>(
    [],
  );
  readonly credentialStorageCapability: CredentialStorageCapability;
  readonly activeStore: Accessor<EnvironmentStore | null>;
  readonly theme: Signal<ThemePreference> = signal<ThemePreference>("system");
  readonly themeStyle: Signal<ThemeStyle> = signal<ThemeStyle>("clean");
  readonly followUpBehavior: Signal<FollowUpBehavior> = signal<FollowUpBehavior>("steer");
  readonly recentModelsByEnv: Signal<Record<string, RecentModelEntry[]>> = signal<
    Record<string, RecentModelEntry[]>
  >({});
  readonly storesByEnvironment: Signal<Record<EnvironmentId, EnvironmentStore>> = signal<
    Record<EnvironmentId, EnvironmentStore>
  >({});
  readonly modelCatalogStatuses: Signal<Record<string, ModelCatalogStatus>> = signal<
    Record<string, ModelCatalogStatus>
  >({});
  /** Main page, Topic view, and Needs You filter; change them through `navigate`. */
  readonly activePage: Signal<WorkspacePage> = signal<WorkspacePage>(DEFAULT_WORKSPACE_VIEW.page);
  readonly activeTopicView: Signal<TopicViewMode> = signal<TopicViewMode>(
    DEFAULT_WORKSPACE_VIEW.topicView,
  );
  readonly needsYouTopicFilter: Signal<NeedsYouTopicFilter | null> =
    signal<NeedsYouTopicFilter | null>(DEFAULT_WORKSPACE_VIEW.needsYouTopic);
  readonly canGoBack: Accessor<boolean>;
  readonly canGoForward: Accessor<boolean>;
  readonly lastNavigationEvent: Signal<NavigationEvent | null> = signal<NavigationEvent | null>(
    null,
  );
  readonly draftRevision: Signal<number> = signal<number>(0);
  readonly draftSyncRevision: Signal<number> = signal<number>(0);
  /** Attention identities whose resolution by this client the server accepted. */
  readonly locallyResolvedAttention = signal<ReadonlySet<string>>(new Set());
  /** Computed attention snapshot indexed by `(environmentId, topicId)` and `(environmentId, threadId)`. */
  readonly pendingAttentionIndex: Accessor<PendingAttentionIndex>;

  private readonly connections = new Map<EnvironmentId, EnvironmentConnection>();
  /** Open threads with a visit report scheduled or in flight, keyed by environment and thread. */
  private readonly pendingThreadVisits = new Set<string>();
  private readonly connectionsRevision = signal<number>(0);
  private readonly environmentLocks = new Map<EnvironmentId, Promise<unknown>>();
  private pairAttemptSeq = 0;
  private readonly lastEnvironmentMutationSeq = new Map<EnvironmentId, number>();
  private readonly environmentStateEpoch = new Map<EnvironmentId, number>();
  private catalogRequestSeq = 0;
  private readonly latestProvidersRefreshSeq = new Map<EnvironmentId, number>();
  private readonly latestProvidersAppliedSeq = new Map<EnvironmentId, number>();
  private readonly latestInstanceRequestSeq = new Map<string, number>();
  private readonly latestInstanceAppliedSeq = new Map<string, number>();
  private readonly modelPreferences = new Map<EnvironmentId, ModelSelection[]>();
  private readonly recentModelsWriteSeq = new Map<EnvironmentId, number>();
  private readonly projectModelWriteSeq = new Map<string, number>();
  private readonly navHistory = signal<WorkspaceLocation[]>([]);
  private readonly navIndex = signal<number>(-1);
  private navEventSeq = 0;
  private isTraversingHistory = false;
  private readonly projectModelsByEnv = signal<
    Record<EnvironmentId, Record<ProjectId, ModelSelection>>
  >({});
  private readonly runtimeModesByEnv = signal<Record<EnvironmentId, RuntimeMode>>({});
  private readonly prReads = new Map<string, object>();
  private readonly statusReads = new Map<string, object>();
  private readonly inflightTurnItems = new Map<string, Promise<TurnItem>>();
  private readonly pullRequestsByThread = signal<Record<string, ThreadPullRequestSnapshot>>({});
  private readonly drafts = new Map<string, string>();
  private readonly dirtyDraftKeys = new Set<string>();
  private readonly draftKeyWriteSeq = new Map<string, number>();
  private readonly draftPersistDebounceMs: number;
  private draftsHydrated = false;
  private draftsDirtyNeedsSync = false;
  private draftWriteSeq = 0;
  private draftPersistTimer: ReturnType<typeof setTimeout> | null = null;
  private pendingDraftFlushPromise: Promise<void> | null = null;
  private resolvePendingDraftFlush: (() => void) | null = null;
  private rejectPendingDraftFlush: ((error: unknown) => void) | null = null;
  private cleanupDraftFlushListeners: Array<() => void> = [];
  private lastSelection: LastSelection = {
    environmentId: null,
    projectId: null,
    threadId: null,
  };
  private initPromise: Promise<void> | null = null;
  private readonly wsPath: string | undefined;
  private readonly credentialStore: CredentialStore;

  constructor(options?: ClientRegistryOptions) {
    this.wsPath = options?.wsPath;
    this.draftPersistDebounceMs = Math.max(0, options?.draftPersistDebounceMs ?? 300);
    this.credentialStore = options?.credentialStore ?? createDefaultCredentialStore();
    this.credentialStorageCapability = this.credentialStore.capability;
    this.activeStore = computed(() => {
      this.connectionsRevision();
      const environmentId = this.activeEnvironmentId();
      if (environmentId === null) return null;
      return this.connections.get(environmentId)?.store ?? null;
    });
    this.canGoBack = computed(() => this.findHistoryStep("back") !== null);
    this.canGoForward = computed(() => this.findHistoryStep("forward") !== null);
    this.pendingAttentionIndex = computed<PendingAttentionIndex>(() => {
      this.environments();
      this.connectionsRevision();
      const all: PendingAttentionEntry[] = [];
      for (const [envId, conn] of this.connections) {
        const store = conn.store;
        const items = store.pendingAttention();
        if (items.length === 0) continue;
        const stale = store.connectionState() !== "connected";
        const envName = conn.saved.displayName || conn.saved.host;
        const topicsById = new Map<TopicId, TopicShell>();
        for (const topic of store.topics()) {
          topicsById.set(topic.id, topic);
        }
        const threadsById = new Map<ThreadId, ThreadShell>();
        for (const thread of store.threads()) {
          threadsById.set(thread.id, thread);
        }
        const projectsById = new Map<ProjectId, string>();
        for (const project of store.projects()) {
          projectsById.set(project.id, project.title);
        }
        for (const item of items) {
          const topic = item.topicId !== undefined ? topicsById.get(item.topicId) : undefined;
          const thread = threadsById.get(item.threadId);
          const projectTitle =
            topic !== undefined &&
            (topic.projects?.length ?? 0) >= 2 &&
            thread !== undefined &&
            thread.projectId !== null
              ? projectsById.get(thread.projectId)
              : undefined;
          all.push({
            key: attentionItemKey(envId, item),
            environmentId: envId,
            environmentName: envName,
            stale,
            item,
            ...(topic !== undefined ? { topicTitle: topic.title } : {}),
            ...(thread !== undefined ? { threadTitle: thread.title } : {}),
            ...(projectTitle !== undefined ? { projectTitle } : {}),
          });
        }
      }
      all.sort((a, b) => a.item.createdAt.localeCompare(b.item.createdAt));
      const byTopicKey = new Map<string, PendingAttentionEntry[]>();
      const byThreadKey = new Map<string, PendingAttentionEntry[]>();
      for (const entry of all) {
        if (entry.item.topicId !== undefined) {
          const topicKey = pendingAttentionTopicKey(entry.environmentId, entry.item.topicId);
          const list = byTopicKey.get(topicKey);
          if (list !== undefined) list.push(entry);
          else byTopicKey.set(topicKey, [entry]);
        }
        const threadKey = pendingAttentionThreadKey(entry.environmentId, entry.item.threadId);
        const threadList = byThreadKey.get(threadKey);
        if (threadList !== undefined) threadList.push(entry);
        else byThreadKey.set(threadKey, [entry]);
      }
      return { all, byTopicKey, byThreadKey };
    });
  }

  /** Loads persisted environments, drafts, and selection, then starts supervisors. */
  init(): Promise<void> {
    if (this.initPromise === null) {
      this.initPromise = this.doInit();
    }
    return this.initPromise;
  }

  private async doInit(): Promise<void> {
    if (this.credentialStore.capability.protection === "os-protected") {
      try {
        await migratePlaintextCredentialsToKeychain(this.credentialStore);
      } catch (error) {
        console.warn("Failed to migrate plaintext credentials to OS keychain:", error);
      }
    }
    const [
      loadedEnvironments,
      savedDrafts,
      savedSelection,
      savedTheme,
      savedThemeStyle,
      savedFollowUpBehavior,
    ] = await Promise.all([
      loadEnvironmentRecordsWithCredential(this.credentialStore),
      loadDrafts(),
      loadLastSelection(),
      loadTheme(),
      loadThemeStyle(),
      loadFollowUpBehavior(),
    ]);
    const savedEnvironments = loadedEnvironments.environments;
    const missingCredentialIds = loadedEnvironments.missingCredentialIds;

    this.drafts.clear();
    for (const [key, text] of Object.entries(savedDrafts)) {
      if (text !== "") this.drafts.set(key, text);
    }
    this.draftsHydrated = true;

    const [preferences, recentEntries, projectModels, runtimeModes] = await Promise.all([
      Promise.all(savedEnvironments.map(async ({ environmentId }) =>
        [environmentId, await loadModelPreferences(environmentId)] as const)),
      Promise.all(
        savedEnvironments.map(
          async (saved) =>
            [saved.environmentId, await loadRecentModels(saved.environmentId)] as const,
        ),
      ),
      Promise.all(
        savedEnvironments.map(
          async (saved) =>
            [saved.environmentId, await loadProjectModels(saved.environmentId)] as const,
        ),
      ),
      Promise.all(
        savedEnvironments.map(
          async (saved) =>
            [saved.environmentId, await loadLastRuntimeMode(saved.environmentId)] as const,
        ),
      ),
    ]);

    this.modelPreferences.clear();
    for (const [id, selections] of preferences) this.modelPreferences.set(id, selections);
    const recentByEnv: Record<string, RecentModelEntry[]> = {};
    for (const [environmentId, entries] of recentEntries) {
      recentByEnv[environmentId] = entries;
    }
    const projectModelsByEnv: Record<EnvironmentId, Record<ProjectId, ModelSelection>> = {};
    for (const [environmentId, projects] of projectModels) {
      projectModelsByEnv[environmentId] = projects;
    }
    const runtimeModesByEnv: Record<EnvironmentId, RuntimeMode> = {};
    for (const [environmentId, mode] of runtimeModes) {
      if (mode !== null) runtimeModesByEnv[environmentId] = mode;
    }

    batch(() => {
      this.theme.set(savedTheme);
      this.themeStyle.set(savedThemeStyle);
      this.followUpBehavior.set(savedFollowUpBehavior);
      this.recentModelsByEnv.set(recentByEnv);
      this.projectModelsByEnv.set(projectModelsByEnv);
      this.runtimeModesByEnv.set(runtimeModesByEnv);
      this.missingCredentialEnvironmentIds.set(missingCredentialIds);
    });

    const dedupedEnvironments = dedupeSavedEnvironments(savedEnvironments);
    const connections = dedupedEnvironments.map((saved) => this.createConnection(saved));
    for (const connection of connections) {
      this.connections.set(connection.environmentId, connection);
    }
    this.refreshConnectionSignals();
    this.environments.set([...dedupedEnvironments]);

    let environmentId: EnvironmentId | null = null;
    let projectId: ProjectId | null = null;
    let threadId: ThreadId | null = null;
    if (
      savedSelection.environmentId !== null &&
      this.connections.has(savedSelection.environmentId)
    ) {
      environmentId = savedSelection.environmentId;
      projectId = savedSelection.projectId;
      threadId = savedSelection.threadId;
    } else if (dedupedEnvironments.length > 0) {
      environmentId = dedupedEnvironments[0]?.environmentId ?? null;
    }

    this.lastSelection = { environmentId, projectId, threadId };
    batch(() => {
      this.activeEnvironmentId.set(environmentId);
      this.activeProjectId.set(projectId);
      this.activeThreadId.set(threadId);
      if (environmentId !== null) {
        this.navHistory.set([{ ...DEFAULT_WORKSPACE_VIEW, environmentId, projectId, threadId }]);
        this.navIndex.set(0);
      } else {
        this.navHistory.set([]);
        this.navIndex.set(-1);
      }
    });
    if (environmentId !== null) {
      const connection = this.connections.get(environmentId);
      connection?.store.setActiveThread(threadId);
    }
    this.persistSelection();

    for (const connection of connections) {
      if (this.isDesktopUnpinnedLoopback(connection.saved)) {
        continue;
      }
      connection.supervisor.start();
    }
    this.initialized.set(true);
  }

  private isDesktopUnpinnedLoopback(saved: SavedEnvironment): boolean {
    return (
      isAvailable &&
      !saved.useTls &&
      isLoopbackHost(saved.host) &&
      !(saved.serverPublicKey?.trim())
    );
  }

  private refreshConnectionSignals(): void {
    this.connectionsRevision.update((revision) => revision + 1);
    const stores: Record<EnvironmentId, EnvironmentStore> = {};
    for (const [environmentId, connection] of this.connections) {
      stores[environmentId] = connection.store;
    }
    this.storesByEnvironment.set(stores);
  }

  private clearServerPublicKeyIfUnused(baseUrl: string): void {
    const targetOrigin = canonicalizeOrigin(baseUrl);
    for (const connection of this.connections.values()) {
      if (connection.saved.routes.some(route => route.url === targetOrigin)) {
        return;
      }
    }
    clearRegisteredServerPublicKey(targetOrigin);
  }

  private createConnection(
    saved: SavedEnvironment,
    existingStore?: EnvironmentStore,
    initialSubscriptions?: SupervisorSubscriptionSnapshot,
  ): EnvironmentConnection {
    const store = existingStore ?? new EnvironmentStore(saved.environmentId);
    store.onActiveThreadActivity = (threadId) =>
      this.scheduleActiveThreadVisit(saved.environmentId, threadId);
    const supervisor = new EnvironmentSupervisor({
      environmentId: saved.environmentId,
      routes: saved.routes,
      refreshRoutes: async () => { await this.fetchAdvertisedEndpoints(saved.environmentId); },
      token: saved.token,
      serverPublicKey: saved.serverPublicKey,
      store,
      refreshCatalog: async isCurrent => {
        await this.refreshProviders(saved.environmentId, isCurrent);
      },
      ...(this.wsPath !== undefined ? { wsPath: this.wsPath } : {}),
      ...(initialSubscriptions !== undefined ? { initialSubscriptions } : {}),
    });
    return {
      environmentId: saved.environmentId,
      saved,
      store,
      supervisor,
    };
  }

  private withEnvironmentLock<T>(
    environmentId: EnvironmentId,
    operation: () => Promise<T>,
  ): Promise<T> {
    const previous = this.environmentLocks.get(environmentId) ?? Promise.resolve();
    const run = previous.then(operation, operation);
    const tail = run.then(
      () => undefined,
      () => undefined,
    );
    this.environmentLocks.set(environmentId, tail);
    void tail.finally(() => {
      if (this.environmentLocks.get(environmentId) === tail) {
        this.environmentLocks.delete(environmentId);
      }
    });
    return run;
  }

  // --- environments --------------------------------------------------------

  async pairAndConnect(input: PairAndConnectInput): Promise<SavedEnvironment> {
    await this.init();
    const host = input.host.trim();
    const port = input.port;
    const code = input.code.trim();
    const deviceLabel = input.deviceLabel.trim();
    const expectedEnvironmentId = input.expectedEnvironmentId?.trim();
    if (host === "") throw new Error("Host is required.");
    if (!Number.isInteger(port) || port < 1 || port > 65535) {
      throw new Error("Port must be an integer between 1 and 65535.");
    }
    if (code === "") throw new Error("Pairing code is required.");
    if (deviceLabel === "") throw new Error("Device label is required.");
    if (expectedEnvironmentId !== undefined && expectedEnvironmentId === "") {
      throw new Error("Expected environmentId must be non-empty.");
    }

    const attemptSeq = ++this.pairAttemptSeq;
    const target: DirectTarget = { host, port, useTls: input.useTls };
    const candidateOrigin = canonicalizeOrigin(buildHttpBaseUrl(target));
    const request: PairingExchangeRequest = { code, deviceLabel };
    if (input.deviceOs !== undefined) request.deviceOs = input.deviceOs;
    if (input.deviceType !== undefined) request.deviceType = input.deviceType;
    const explicitServerPublicKey = input.serverPublicKey?.trim() || undefined;
    const savedProfiles = await loadEnvironmentProfiles();
    const findSavedPin = (): string | undefined => {
      if (expectedEnvironmentId !== undefined) {
        const liveById = this.connections.get(expectedEnvironmentId)?.saved.serverPublicKey?.trim();
        if (liveById) return liveById;
        const storedById = savedProfiles
          .find((profile) => profile.environmentId === expectedEnvironmentId)
          ?.serverPublicKey?.trim();
        if (storedById) return storedById;
      }
      for (const connection of this.connections.values()) {
        if (connection.saved.routes.some(route => route.url === candidateOrigin)) {
          const livePin = connection.saved.serverPublicKey?.trim();
          if (livePin) return livePin;
        }
      }
      for (const profile of savedProfiles) {
        if (profile.routes.some(route => route.url === candidateOrigin)) {
          const storedPin = profile.serverPublicKey?.trim();
          if (storedPin) return storedPin;
        }
      }
      return undefined;
    };
    const expectedServerPublicKey = explicitServerPublicKey ?? findSavedPin();

    // Pairing exchange sends no existing credentials to the candidate endpoint.
    const response = await exchangePairingCode(
      buildHttpBaseUrl(target),
      request,
      expectedServerPublicKey,
    );
    if (
      expectedEnvironmentId !== undefined &&
      response.environment.environmentId !== expectedEnvironmentId
    ) {
      throw new EnvironmentIdentityMismatchError(
        expectedEnvironmentId,
        response.environment.environmentId,
      );
    }
    const protocolError = checkProtocolVersion(response.environment);
    if (protocolError !== null) {
      throw protocolError;
    }

    const saved: SavedEnvironment = {
      environmentId: response.environment.environmentId,
      displayName: response.environment.name,
      routes: [manualRoute(candidateOrigin)],
      host,
      port,
      useTls: input.useTls,
      sessionId: response.sessionId,
      token: response.accessToken,
      maxRuntimeMode: response.maxRuntimeMode,
    };
    const responseServerPublicKey =
      typeof response.environment.serverPublicKey === "string" &&
      response.environment.serverPublicKey.trim() !== ""
        ? response.environment.serverPublicKey.trim()
        : undefined;
    if (explicitServerPublicKey === undefined && expectedServerPublicKey === undefined) {
      const existingPin =
        this.connections.get(saved.environmentId)?.saved.serverPublicKey?.trim() ||
        savedProfiles
          .find((profile) => profile.environmentId === saved.environmentId)
          ?.serverPublicKey?.trim();
      if (existingPin && responseServerPublicKey !== existingPin) {
        throw new EnvironmentIdentityMismatchError(
          saved.environmentId,
          saved.environmentId,
          {
            expectedServerPublicKey: existingPin,
            ...(responseServerPublicKey !== undefined
              ? { actualServerPublicKey: responseServerPublicKey }
              : {}),
            message:
              responseServerPublicKey === undefined
                ? `Endpoint did not report serverPublicKey (expected "${existingPin}").`
                : `Endpoint reported serverPublicKey "${responseServerPublicKey}", expected "${existingPin}".`,
          },
        );
      }
    }
    if (responseServerPublicKey !== undefined) {
      saved.serverPublicKey = responseServerPublicKey;
    }

    return this.withEnvironmentLock(saved.environmentId, async () => {
      const committedSeq = this.lastEnvironmentMutationSeq.get(saved.environmentId) ?? 0;
      if (attemptSeq < committedSeq) {
        throw new Error(
          `Pairing attempt for environment ${saved.environmentId} was superseded by a newer update.`,
        );
      }

      const existing = this.connections.get(saved.environmentId);
      let loadedPreferences:
        | {
            preferences: ModelSelection[];
            recentModels: RecentModelEntry[];
            projectModels: Record<ProjectId, ModelSelection>;
            runtimeMode: RuntimeMode | null;
          }
        | undefined;
      if (existing === undefined) {
        const [preferences, recentModels, projectModels, runtimeMode] = await Promise.all([
          loadModelPreferences(saved.environmentId),
          loadRecentModels(saved.environmentId),
          loadProjectModels(saved.environmentId),
          loadLastRuntimeMode(saved.environmentId),
        ]);
        loadedPreferences = { preferences, recentModels, projectModels, runtimeMode };
      }

      const previous = existing?.saved ?? savedProfiles.find(p => p.environmentId === saved.environmentId);
      if (previous) {
        saved.routes.push(...previous.routes.filter(route => route.url !== candidateOrigin));
        saved.ignoredRouteUrls = previous.ignoredRouteUrls?.filter(url => url !== candidateOrigin);
      }
      await saveEnvironmentWithCredential(saved, this.credentialStore);
      this.lastEnvironmentMutationSeq.set(saved.environmentId, attemptSeq);
      this.missingCredentialEnvironmentIds.update((ids) =>
        ids.includes(saved.environmentId)
          ? ids.filter((id) => id !== saved.environmentId)
          : ids,
      );

      const store = existing?.store ?? new EnvironmentStore(saved.environmentId);
      const inheritedSubscriptions = existing?.supervisor.snapshotSubscriptions();
      if (existing !== undefined) {
        // Stop the old supervisor before mutating descriptor/providers so it cannot overwrite new state.
        await existing.supervisor.stop({ preserveStoreState: true });
        store.lastError.set(null);
        this.resetEnvironmentCatalogState(saved.environmentId, false);
      }

      const environmentProviders = (response.environment.providers ?? []).map(
        cloneProviderDescriptor,
      );
      store.sessionScopes.set([...response.scopes]);
      store.setDescriptor(response.environment);
      store.setProviders(environmentProviders);

      if (loadedPreferences !== undefined) {
        this.modelPreferences.set(saved.environmentId, loadedPreferences.preferences);
        this.recentModelsByEnv.update((current) => ({
          ...current,
          [saved.environmentId]: loadedPreferences.recentModels,
        }));
        this.projectModelsByEnv.update((current) => ({
          ...current,
          [saved.environmentId]: loadedPreferences.projectModels,
        }));
        if (loadedPreferences.runtimeMode !== null) {
          this.runtimeModesByEnv.update((current) => ({
            ...current,
            [saved.environmentId]: loadedPreferences.runtimeMode!,
          }));
        }
      }

      const connection = this.createConnection(saved, store, inheritedSubscriptions);
      this.connections.set(saved.environmentId, connection);
      this.refreshConnectionSignals();
      this.environments.update((environments) =>
        dedupeSavedEnvironments([...environments, saved]),
      );

      if (existing === undefined) {
        if (input.selectOnConnect !== false) this.applySelection(saved.environmentId, null, null);
      } else if (this.activeEnvironmentId() === null) {
        const restoreProjectId =
          this.lastSelection.environmentId === saved.environmentId
            ? this.lastSelection.projectId
            : null;
        const restoreThreadId =
          this.lastSelection.environmentId === saved.environmentId
            ? this.lastSelection.threadId
            : null;
        this.applySelection(saved.environmentId, restoreProjectId, restoreThreadId);
      }
      connection.supervisor.start();
      return saved;
    });
  }

  private updateRoutes(
    environmentId: EnvironmentId,
    change: (current: SavedEnvironment) => ConnectionRoute[],
    owner?: EnvironmentConnection,
  ): Promise<void> {
    return this.withEnvironmentLock(environmentId, async () => {
      if (owner && this.connections.get(environmentId) !== owner) return;
      const connection = this.requireConnection(environmentId);
      const current = connection.saved;
      const routes = change(current);
      if (routes === current.routes) return;
      if (!routes.length) throw new Error("A server needs at least one route.");
      const kept = new Set(routes.map(route => route.url));
      const ignoredRouteUrls = [...(current.ignoredRouteUrls ?? []), ...current.routes.map(r => r.url)]
        .filter(url => !kept.has(url));
      const profile = await updateEnvironmentProfile(environmentId, { routes, ignoredRouteUrls });
      const saved = { ...profile, token: current.token };
      batch(() => {
        connection.saved = saved;
        connection.supervisor.setRoutes(saved.routes);
        this.environments.update(entries => entries.map(e => e.environmentId === environmentId ? saved : e));
      });
      for (const route of current.routes) {
        if (!kept.has(route.url)) this.clearServerPublicKeyIfUnused(route.url);
      }
    });
  }

  reorderEnvironmentRoutes(environmentId: EnvironmentId, routeUrls: string[]): Promise<void> {
    return this.updateRoutes(environmentId, ({ routes }) => {
      const byUrl = new Map(routes.map(r => [r.url, r]));
      if (routeUrls.length !== routes.length || new Set(routeUrls).size !== routes.length ||
          routeUrls.some(url => !byUrl.has(url))) throw new Error("Routes changed. Try again.");
      return routeUrls.map(url => byUrl.get(url)!);
    });
  }

  addEnvironmentRoute(environmentId: EnvironmentId, url: string, label?: string): Promise<void> {
    return this.updateRoutes(environmentId, ({ routes }) => {
      const route = manualRoute(url, label);
      if (routes.some(r => r.url === route.url)) throw new Error("Route already saved.");
      return [...routes, route];
    });
  }

  removeEnvironmentRoute(environmentId: EnvironmentId, url: string): Promise<void> {
    return this.updateRoutes(environmentId, ({ routes }) => routes.filter(r => r.url !== url));
  }

  async renameEnvironment(
    environmentId: EnvironmentId,
    nextName: string,
  ): Promise<{ saved: SavedEnvironment; syncedToServer: boolean; warning?: string }> {
    await this.init();
    const trimmed = nextName.trim();
    if (trimmed === "") {
      throw new Error("Server name must not be empty.");
    }
    if (trimmed.length > 120) {
      throw new Error("Server name must be 120 characters or fewer.");
    }
    return this.withEnvironmentLock(environmentId, async () => {
      const connection = this.connections.get(environmentId);
      const currentSaved =
        connection?.saved ??
        this.environments().find((entry) => entry.environmentId === environmentId);
      if (currentSaved === undefined) {
        throw new Error(`Server ${environmentId} is not saved.`);
      }

      let resolvedName = trimmed;
      let syncedToServer = false;
      let warning: string | undefined;

      if (connection !== undefined && connection.store.connectionState() === "connected") {
        if (!this.hasSessionScope(environmentId, "access:write")) {
          warning = "Saved locally (this session does not have permission to rename the server).";
        } else {
          try {
            const descriptor = await updateEnvironmentNameHttp(
              connection.supervisor.baseUrl,
              connection.saved.token,
              trimmed,
            );
            resolvedName = descriptor.name.trim() || trimmed;
            connection.store.setDescriptor(descriptor);
            syncedToServer = true;
          } catch (err) {
            const isUnsupported =
              err instanceof RpcHttpError && (err.status === 404 || err.status === 405);
            warning = isUnsupported
              ? "Saved locally (this server version does not support renaming yet)."
              : "Saved locally (failed to update the server name remotely).";
          }
        }
      } else if (connection !== undefined) {
        warning = "Saved locally (server is offline).";
      }

      await updateEnvironmentProfile(environmentId, { displayName: resolvedName });
      const updatedSaved: SavedEnvironment = { ...currentSaved, displayName: resolvedName };

      if (connection !== undefined) {
        connection.saved = updatedSaved;
        this.refreshConnectionSignals();
      }
      this.environments.update((environments) =>
        environments.map((entry) =>
          entry.environmentId === environmentId ? updatedSaved : entry,
        ),
      );
      return {
        saved: updatedSaved,
        syncedToServer,
        ...(warning !== undefined ? { warning } : {}),
      };
    });
  }

  async forgetEnvironment(environmentId: EnvironmentId): Promise<void> {
    await this.init();
    const mutationSeq = ++this.pairAttemptSeq;
    await this.withEnvironmentLock(environmentId, async () => {
      this.lastEnvironmentMutationSeq.set(environmentId, mutationSeq);
      const connection = this.connections.get(environmentId);
      const wasActive = this.activeEnvironmentId() === environmentId;

      if (connection !== undefined) {
        this.connections.delete(environmentId);
        for (const route of connection.saved.routes) this.clearServerPublicKeyIfUnused(route.url);
        this.refreshConnectionSignals();
      }
      if (wasActive) {
        batch(() => {
          this.activeEnvironmentId.set(null);
          this.activeProjectId.set(null);
          this.activeThreadId.set(null);
        });
      }
      if (connection !== undefined) {
        await connection.supervisor.stop();
        connection.store.reset();
      }

      await removeEnvironmentWithCredential(environmentId, this.credentialStore);
      this.modelPreferences.delete(environmentId);
      this.resetEnvironmentCatalogState(environmentId, true);
      this.missingCredentialEnvironmentIds.update((ids) =>
        ids.includes(environmentId) ? ids.filter((id) => id !== environmentId) : ids,
      );
      const prefix = draftPrefix(environmentId);
      for (const key of [...this.drafts.keys()]) {
        if (key.startsWith(prefix)) this.drafts.delete(key);
      }
      for (const key of [...this.dirtyDraftKeys]) {
        if (key.startsWith(prefix)) this.dirtyDraftKeys.delete(key);
      }
      for (const key of [...this.draftKeyWriteSeq.keys()]) {
        if (key.startsWith(prefix)) this.draftKeyWriteSeq.delete(key);
      }
      this.recentModelsByEnv.update((current) => {
        if (!(environmentId in current)) return current;
        const next = { ...current };
        delete next[environmentId];
        return next;
      });
      this.projectModelsByEnv.update((current) => {
        if (!(environmentId in current)) return current;
        const next = { ...current };
        delete next[environmentId];
        return next;
      });
      this.runtimeModesByEnv.update((current) => {
        if (!(environmentId in current)) return current;
        const next = { ...current };
        delete next[environmentId];
        return next;
      });
      this.environments.update((environments) =>
        environments.filter((entry) => entry.environmentId !== environmentId),
      );
      this.pruneNavigationHistoryForEnvironment(environmentId);

      if (wasActive) {
        this.lastSelection = { environmentId: null, projectId: null, threadId: null };
        await saveLastSelection(this.lastSelection);
        if (!this.restoreSurvivingHistoryEntry()) {
          const next = this.environments()[0];
          if (next !== undefined) {
            this.selectEnvironment(next.environmentId);
          }
        }
      }
    });
  }

  /**
   * Clears the stored credential for an environment while keeping its saved
   * non-secret profile so the user can re-pair without losing the address.
   * Requires a separated `credentialStore`.
   */
  async clearEnvironmentCredential(environmentId: EnvironmentId, expectedSession?: SessionId): Promise<void> {
    const credentialStore = this.credentialStore;
    await this.init();
    const mutationSeq = ++this.pairAttemptSeq;
    await this.withEnvironmentLock(environmentId, async () => {
      if (expectedSession !== undefined &&
          this.connections.get(environmentId)?.saved.sessionId !== expectedSession) return;
      this.lastEnvironmentMutationSeq.set(environmentId, mutationSeq);
      const connection = this.connections.get(environmentId);
      const wasActive = this.activeEnvironmentId() === environmentId;

      if (connection !== undefined) {
        this.connections.delete(environmentId);
        for (const route of connection.saved.routes) this.clearServerPublicKeyIfUnused(route.url);
        this.refreshConnectionSignals();
      }
      if (wasActive) {
        batch(() => {
          this.activeEnvironmentId.set(null);
          this.activeProjectId.set(null);
          this.activeThreadId.set(null);
        });
      }
      if (connection !== undefined) {
        await connection.supervisor.stop();
        connection.store.reset();
      }

      const profiles = await loadEnvironmentProfiles();
      const hasProfile = profiles.some((entry) => entry.environmentId === environmentId);
      await credentialStore.remove(environmentId);
      this.resetEnvironmentCatalogState(environmentId, true);
      this.environments.update((environments) =>
        environments.filter((entry) => entry.environmentId !== environmentId),
      );
      if (hasProfile) {
        this.missingCredentialEnvironmentIds.update((ids) =>
          ids.includes(environmentId) ? ids : [...ids, environmentId],
        );
      }
      this.pruneNavigationHistoryForEnvironment(environmentId);

      if (wasActive) {
        this.lastSelection = { environmentId: null, projectId: null, threadId: null };
        await saveLastSelection(this.lastSelection);
        if (!this.restoreSurvivingHistoryEntry()) {
          const next = this.environments()[0];
          if (next !== undefined) {
            this.selectEnvironment(next.environmentId);
          }
        }
      }
    });
  }

  selectEnvironment(environmentId: EnvironmentId | null): void {
    if (environmentId !== null && !this.connections.has(environmentId)) return;
    if (this.activeEnvironmentId() === environmentId) return;

    let projectId: ProjectId | null = null;
    let threadId: ThreadId | null = null;
    if (environmentId !== null && this.lastSelection.environmentId === environmentId) {
      projectId = this.lastSelection.projectId;
      threadId = this.lastSelection.threadId;
    }
    this.applySelection(environmentId, projectId, threadId);
  }

  /**
   * Switches active environment, project, and thread together in one batch,
   * subscribing the target environment's supervisor to the selected thread.
   */
  selectEnvironmentProjectThread(
    environmentId: EnvironmentId,
    projectId: ProjectId | null,
    threadId: ThreadId | null,
  ): void {
    if (!this.connections.has(environmentId)) return;
    this.applySelection(environmentId, projectId, threadId);
  }

  selectProject(projectId: ProjectId | null): void {
    const environmentId = this.activeEnvironmentId();
    const connection = environmentId === null ? undefined : this.connections.get(environmentId);
    let threadId = this.activeThreadId();
    if (threadId !== null && connection !== undefined) {
      const thread = connection.store.threads().find((entry) => entry.id === threadId);
      if (thread === undefined || thread.projectId !== projectId) {
        threadId = null;
      }
    }
    this.applySelection(environmentId, projectId, threadId);
  }

  selectThread(threadId: ThreadId | null): void {
    const environmentId = this.activeEnvironmentId();
    if (environmentId === null) return;
    const connection = this.connections.get(environmentId);
    if (connection === undefined) return;

    let projectId = this.activeProjectId();
    if (threadId !== null) {
      const thread = connection.store.threads().find((entry) => entry.id === threadId);
      if (thread !== undefined) projectId = thread.projectId;
    }
    this.applySelection(environmentId, projectId, threadId);
  }

  getNavigationSnapshot(): NavigationHistoryState {
    const entries = this.navHistory().map((entry) => ({ ...entry }));
    return { entries, index: this.navIndex() };
  }

  /** The current location, or null while no environment is active. */
  currentLocation(): WorkspaceLocation | null {
    const environmentId = this.activeEnvironmentId();
    if (environmentId === null) return null;
    return {
      page: this.activePage(),
      environmentId,
      projectId: this.activeProjectId(),
      threadId: this.activeThreadId(),
      topicView: this.activeTopicView(),
      needsYouTopic: this.needsYouTopicFilter(),
    };
  }

  /**
   * The single entry point for moving between pages, threads, and views: updates
   * page, selection, and Topic view together and records one history entry.
   */
  navigate(change: WorkspaceLocationChange): void {
    if (change.environmentId !== undefined && !this.connections.has(change.environmentId)) return;
    const next = applyWorkspaceLocationChange(this.currentLocation(), this.currentView(), change);
    if (next === null) {
      // No environment yet: pages still switch, but there is nothing to record.
      this.applyView(nextWorkspaceView(this.currentView(), change, false));
      return;
    }
    this.applyLocation(next);
  }

  getNavigationEntryAt(direction: NavigationDirection): WorkspaceLocation | null {
    const step = this.findHistoryStep(direction);
    return step !== null ? { ...step.entry } : null;
  }

  pruneDeletedNavigationTargets(): number {
    const state: NavigationHistoryState = {
      entries: this.navHistory(),
      index: this.navIndex(),
    };
    const { state: next, removedCount } = pruneDeletedNavigationEntries(state, (entry) =>
      this.resolveNavigationEntry(entry),
    );
    if (removedCount === 0) return 0;
    batch(() => {
      this.navHistory.set([...next.entries]);
      this.navIndex.set(next.index);
    });
    return removedCount;
  }

  goBack(): boolean {
    return this.stepHistory("back");
  }

  goForward(): boolean {
    return this.stepHistory("forward");
  }

  private stepHistory(direction: NavigationDirection): boolean {
    const step = this.findHistoryStep(direction);
    if (step === null) return false;
    const from = this.currentLocation();
    this.traverseHistoryTo(step.index, step.entry);
    this.navEventSeq += 1;
    this.lastNavigationEvent.set({
      seq: this.navEventSeq,
      direction,
      from,
      to: { ...step.entry },
      skipped: step.skipped,
      skippedTargets: step.skippedTargets.map((target) => ({ ...target })),
    });
    return true;
  }

  private resolveNavigationEntry(entry: WorkspaceLocation): NavigationResolution {
    this.connectionsRevision();
    const connection = this.connections.get(entry.environmentId);
    if (connection === undefined) {
      return resolveWorkspaceLocation(entry, null);
    }
    const projects = connection.store.projects();
    const threads = connection.store.threads();
    const shellSeq = connection.store.shellSeq();
    return resolveWorkspaceLocation(entry, {
      shellReady: shellSeq > 0 || projects.length > 0 || threads.length > 0,
      projects,
      threads,
    });
  }

  private findHistoryStep(direction: NavigationDirection): NavigationStep | null {
    const state: NavigationHistoryState = {
      entries: this.navHistory(),
      index: this.navIndex(),
    };
    return findNavigationStep(
      state,
      direction,
      (entry) => this.resolveNavigationEntry(entry),
      this.currentLocation(),
    );
  }

  private restoreSurvivingHistoryEntry(): boolean {
    const entries = this.navHistory();
    const index = this.navIndex();
    if (entries.length === 0 || index < 0 || index >= entries.length) return false;
    const current = entries[index];
    if (current !== undefined) {
      const resolved = this.resolveNavigationEntry(current);
      if (isWorkspaceLocationNavigable(resolved.status)) {
        this.traverseHistoryTo(index, resolved.target);
        return true;
      }
    }
    const back = this.findHistoryStep("back");
    if (back !== null) {
      this.traverseHistoryTo(back.index, back.entry);
      return true;
    }
    const forward = this.findHistoryStep("forward");
    if (forward !== null) {
      this.traverseHistoryTo(forward.index, forward.entry);
      return true;
    }
    return false;
  }

  private traverseHistoryTo(index: number, entry: WorkspaceLocation): void {
    this.isTraversingHistory = true;
    try {
      this.navIndex.set(index);
      this.applyLocation(entry);
    } finally {
      this.isTraversingHistory = false;
    }
  }

  private pushNavigationHistory(entry: WorkspaceLocation): void {
    if (this.isTraversingHistory) return;
    const current: NavigationHistoryState = {
      entries: this.navHistory(),
      index: this.navIndex(),
    };
    const next = pushNavigationEntry(current, entry, MAX_NAVIGATION_HISTORY);
    if (next === current) return;
    batch(() => {
      this.navHistory.set([...next.entries]);
      this.navIndex.set(next.index);
    });
  }

  private pruneNavigationHistoryForEnvironment(environmentId: EnvironmentId): void {
    const lastEvent = this.lastNavigationEvent();
    if (
      lastEvent !== null &&
      (lastEvent.to.environmentId === environmentId ||
        lastEvent.from?.environmentId === environmentId)
    ) {
      this.lastNavigationEvent.set(null);
    }
    const current: NavigationHistoryState = {
      entries: this.navHistory(),
      index: this.navIndex(),
    };
    const next = pruneNavigationForEnvironment(current, environmentId);
    if (next === current) return;
    batch(() => {
      this.navHistory.set([...next.entries]);
      this.navIndex.set(next.index);
    });
  }

  private currentView(): WorkspaceViewState {
    return {
      page: this.activePage(),
      topicView: this.activeTopicView(),
      needsYouTopic: this.needsYouTopicFilter(),
    };
  }

  private applyView(view: WorkspaceViewState): void {
    batch(() => {
      this.activePage.set(view.page);
      this.activeTopicView.set(view.topicView);
      this.needsYouTopicFilter.set(view.needsYouTopic);
    });
  }

  /** Selection-only moves keep the current page; a new thread opens in its Chat view. */
  private applySelection(
    environmentId: EnvironmentId | null,
    projectId: ProjectId | null,
    threadId: ThreadId | null,
  ): void {
    this.applyLocation(
      environmentId === null
        ? null
        : applyWorkspaceLocationChange(this.currentLocation(), this.currentView(), {
            environmentId,
            projectId,
            threadId,
          }),
    );
  }

  /** Applies a location, or clears the selection when there is none. */
  private applyLocation(location: WorkspaceLocation | null): void {
    const environmentId = location?.environmentId ?? null;
    const projectId = location?.projectId ?? null;
    const threadId = location?.threadId ?? null;
    const previousEnvironmentId = this.activeEnvironmentId();
    const previousThreadId = this.activeThreadId();
    const previousConnection =
      previousEnvironmentId !== null && previousEnvironmentId !== environmentId
        ? this.connections.get(previousEnvironmentId)
        : undefined;
    const nextConnection =
      environmentId === null ? undefined : this.connections.get(environmentId);
    const threadChanged =
      previousEnvironmentId !== environmentId || previousThreadId !== threadId;
    if (threadChanged) {
      void this.flushDrafts().catch(() => undefined);
    }

    // Kick off WebSocket subscribe/unsubscribe before reactive UI flushes so
    // the server snapshot fetch overlaps with client-side rendering.
    if (previousConnection !== undefined && previousThreadId !== null) {
      previousConnection.supervisor.unsubscribeThread(previousThreadId);
    } else if (
      previousEnvironmentId === environmentId &&
      nextConnection !== undefined &&
      previousThreadId !== null &&
      previousThreadId !== threadId
    ) {
      nextConnection.supervisor.unsubscribeThread(previousThreadId);
    }
    if (nextConnection !== undefined && threadId !== null && threadChanged) {
      nextConnection.supervisor.subscribeThread(threadId);
    }

    batch(() => {
      if (previousConnection !== undefined) {
        previousConnection.store.setActiveThread(null);
      }
      this.activeEnvironmentId.set(environmentId);
      this.activeProjectId.set(projectId);
      this.activeThreadId.set(threadId);
      if (location !== null) {
        this.applyView(location);
        this.pushNavigationHistory(location);
      }
      if (nextConnection !== undefined) {
        nextConnection.store.setActiveThread(threadId);
      }
    });
    if (environmentId !== null && threadId !== null) {
      this.visitThreadIfUnread(environmentId, threadId);
    }

    this.setLastSelection({ environmentId, projectId, threadId });
  }

  private setLastSelection(selection: LastSelection): void {
    this.lastSelection = selection;
    this.persistSelection();
  }

  private persistSelection(): void {
    void saveLastSelection(this.lastSelection).catch((error) => {
      console.error("Failed to persist last selection:", error);
    });
  }

  // --- commands and provider metadata --------------------------------------

  async dispatchCommand(
    environmentId: EnvironmentId,
    command: OrchestrationCommandInput,
  ): Promise<CommandReceipt> {
    const connection = this.connections.get(environmentId);
    if (connection === undefined) {
      throw new Error(`Environment ${environmentId} is not registered.`);
    }
    const commandId = command.commandId ?? crypto.randomUUID();
    const fullCommand = { ...command, commandId } as unknown as OrchestrationCommand;
    // Identify before sending: the projection may drop the item before the receipt arrives.
    const resolving = this.attentionKeys(environmentId, (item) =>
      commandResolvesAttention(fullCommand, item),
    );
    this.forgetResolutions((key) => resolving.includes(key));
    const receipt = await connection.supervisor.dispatchCommand(fullCommand);
    if (receipt.status === "accepted") this.recordResolutions(resolving);
    return receipt;
  }

  /** Withdraws a recorded resolution, for a request the server reopened. */
  forgetLocalResolution(environmentId: EnvironmentId, threadId: ThreadId, requestId: string): void {
    const prefix = `${environmentId}\0${threadId}\0`;
    this.forgetResolutions((key) => key.startsWith(prefix) && key.endsWith(`\0${requestId}`));
  }

  /** Keys, under the environment that lists them, of pending items answered on `environmentId`. */
  private attentionKeys(
    environmentId: EnvironmentId,
    matches: (item: PendingAttentionItem) => boolean,
  ): string[] {
    const keys: string[] = [];
    for (const [homeId, connection] of this.connections) {
      // Narrow test doubles may provide no attention list.
      for (const item of untracked(() => connection.store?.pendingAttention?.() ?? [])) {
        if ((item.targetEnvironmentId ?? homeId) === environmentId && matches(item)) {
          keys.push(attentionItemKey(homeId, item));
        }
      }
    }
    return keys;
  }

  private recordResolutions(keys: readonly string[]): void {
    this.locallyResolvedAttention.update((resolved) => withResolutions(resolved, keys));
  }

  private forgetResolutions(drop: (key: string) => boolean): void {
    this.locallyResolvedAttention.update((resolved) => withoutResolutions(resolved, drop));
  }

  async refreshShell(environmentId: EnvironmentId): Promise<void> {
    await this.connections.get(environmentId)?.supervisor.refreshShell();
  }

  getModelCatalogStatus(
    environmentId: EnvironmentId,
    instanceId?: ProviderInstanceId,
  ): ModelCatalogStatus {
    const key =
      instanceId === undefined
        ? modelCatalogEnvKey(environmentId)
        : modelCatalogKey(environmentId, instanceId);
    return this.modelCatalogStatuses()[key] ?? IDLE_MODEL_CATALOG_STATUS;
  }

  getProviderModels(
    environmentId: EnvironmentId,
    instanceId: ProviderInstanceId,
  ): ProviderModelInfo[] {
    const connection = this.connections.get(environmentId);
    if (connection === undefined) return [];
    const modelsMap = connection.store.modelsByProvider();
    if (Object.prototype.hasOwnProperty.call(modelsMap, instanceId)) {
      return modelsMap[instanceId] ?? [];
    }
    const provider = connection.store
      .providers()
      .find((entry) => entry.instanceId === instanceId);
    return provider?.models ?? [];
  }

  async refreshModelCatalog(
    environmentId: EnvironmentId,
    instanceId?: ProviderInstanceId,
  ): Promise<ProviderInstanceDescriptor | ProviderInstanceDescriptor[]> {
    if (instanceId !== undefined) {
      return this.refreshProvider(environmentId, instanceId);
    }
    return this.refreshProviders(environmentId);
  }

  private setModelCatalogStatus(key: string, status: ModelCatalogStatus): void {
    this.modelCatalogStatuses.update((current) => ({
      ...current,
      [key]: status,
    }));
  }

  private resetEnvironmentCatalogState(
    environmentId: EnvironmentId,
    clearUsageSeq: boolean,
  ): void {
    const nextEpoch = (this.environmentStateEpoch.get(environmentId) ?? 0) + 1;
    this.environmentStateEpoch.set(environmentId, nextEpoch);
    if (clearUsageSeq) this.forgetResolutions((key) => key.startsWith(`${environmentId}\0`));
    const prPrefix = JSON.stringify([environmentId]).slice(0, -1) + ",";
    for (const reads of [this.prReads, this.statusReads]) {
      for (const key of reads.keys()) if (key.startsWith(prPrefix)) reads.delete(key);
    }
    this.pullRequestsByThread.update((current) =>
      Object.fromEntries(Object.entries(current).filter(([key]) => !key.startsWith(prPrefix))),
    );
    this.latestProvidersRefreshSeq.delete(environmentId);
    this.latestProvidersAppliedSeq.delete(environmentId);

    const envKey = modelCatalogEnvKey(environmentId);
    const prefix = modelCatalogKeyPrefix(environmentId);
    for (const key of [...this.latestInstanceRequestSeq.keys()]) {
      if (key.startsWith(prefix)) this.latestInstanceRequestSeq.delete(key);
    }
    for (const key of [...this.latestInstanceAppliedSeq.keys()]) {
      if (key.startsWith(prefix)) this.latestInstanceAppliedSeq.delete(key);
    }
    if (clearUsageSeq) {
      this.recentModelsWriteSeq.delete(environmentId);
      for (const key of [...this.projectModelWriteSeq.keys()]) {
        if (key.startsWith(prefix)) this.projectModelWriteSeq.delete(key);
      }
    }
    this.modelCatalogStatuses.update((current) => {
      let changed = false;
      const next: Record<string, ModelCatalogStatus> = {};
      for (const [key, value] of Object.entries(current)) {
        if (key === envKey || key.startsWith(prefix)) {
          changed = true;
          continue;
        }
        next[key] = value;
      }
      return changed ? next : current;
    });
  }

  async refreshProviders(
    environmentId: EnvironmentId,
    isCurrent: () => boolean = () => true,
  ): Promise<ProviderInstanceDescriptor[]> {
    const connection = this.requireConnection(environmentId);
    const epoch = this.environmentStateEpoch.get(environmentId) ?? 0;
    const envKey = modelCatalogEnvKey(environmentId);
    const requestSeq = ++this.catalogRequestSeq;
    this.latestProvidersRefreshSeq.set(environmentId, requestSeq);

    const previousStatus = this.modelCatalogStatuses()[envKey] ?? IDLE_MODEL_CATALOG_STATUS;
    const hasExisting =
      previousStatus.updatedAt !== null || connection.store.providers().length > 0;
    this.setModelCatalogStatus(envKey, {
      phase: "loading",
      refreshing: hasExisting,
      error: null,
      updatedAt: previousStatus.updatedAt,
    });

    const cancelled = () => {
      if (isCurrent()) return false;
      if (this.latestProvidersRefreshSeq.get(environmentId) === requestSeq) {
        this.setModelCatalogStatus(envKey, {
          ...previousStatus,
          phase: previousStatus.updatedAt === null ? "idle" : "ready",
          refreshing: false,
        });
      }
      return true;
    };
    let rawProviders: ProviderInstanceDescriptor[];
    try {
      rawProviders = await fetchProviders(
        connection.supervisor.baseUrl,
        connection.saved.token,
      );
    } catch (error) {
      if (cancelled()) return [];
      if (
        this.connections.get(environmentId) === connection &&
        (this.environmentStateEpoch.get(environmentId) ?? 0) === epoch &&
        this.latestProvidersRefreshSeq.get(environmentId) === requestSeq
      ) {
        const latestStatus = this.modelCatalogStatuses()[envKey] ?? previousStatus;
        this.setModelCatalogStatus(envKey, {
          phase: "error",
          refreshing: false,
          error: errorMessageOf(error),
          updatedAt: latestStatus.updatedAt,
        });
      }
      throw error;
    }

    if (cancelled()) return [];
    const providers = rawProviders.map(cloneProviderDescriptor);
    if (
      this.connections.get(environmentId) !== connection ||
      (this.environmentStateEpoch.get(environmentId) ?? 0) !== epoch ||
      this.latestProvidersRefreshSeq.get(environmentId) !== requestSeq ||
      requestSeq < (this.latestProvidersAppliedSeq.get(environmentId) ?? 0)
    ) {
      return providers;
    }

    this.latestProvidersAppliedSeq.set(environmentId, requestSeq);
    const existingProviders = connection.store.providers();
    const existingById = new Map<ProviderInstanceId, ProviderInstanceDescriptor>();
    for (const entry of existingProviders) {
      existingById.set(entry.instanceId, entry);
    }

    const merged: ProviderInstanceDescriptor[] = [];
    const seenIds = new Set<ProviderInstanceId>();
    const modelUpdates: ProviderInstanceId[] = [];
    const now = new Date().toISOString();

    for (const incoming of providers) {
      if (seenIds.has(incoming.instanceId)) continue;
      seenIds.add(incoming.instanceId);
      const instanceKey = modelCatalogKey(environmentId, incoming.instanceId);
      const instanceApplied = this.latestInstanceAppliedSeq.get(instanceKey) ?? 0;
      const existing = existingById.get(incoming.instanceId);
      if (instanceApplied > requestSeq && existing !== undefined) {
        // Keep the newer per-instance descriptor and models intact.
        merged.push(existing);
      } else {
        merged.push(incoming);
        modelUpdates.push(incoming.instanceId);
      }
    }

    for (const existing of existingProviders) {
      if (seenIds.has(existing.instanceId)) continue;
      const instanceKey = modelCatalogKey(environmentId, existing.instanceId);
      const instanceApplied = this.latestInstanceAppliedSeq.get(instanceKey) ?? 0;
      if (instanceApplied > requestSeq) {
        merged.push(existing);
      } else {
        modelUpdates.push(existing.instanceId);
      }
    }

    batch(() => {
      connection.store.setProviders(merged);
      for (const instanceId of modelUpdates) {
        const instanceKey = modelCatalogKey(environmentId, instanceId);
        if ((this.latestInstanceRequestSeq.get(instanceKey) ?? 0) <= requestSeq) {
          this.latestInstanceAppliedSeq.set(instanceKey, requestSeq);
          if (seenIds.has(instanceId)) {
            this.setModelCatalogStatus(instanceKey, {
              phase: "ready",
              refreshing: false,
              error: null,
              updatedAt: now,
            });
          } else {
            this.modelCatalogStatuses.update((current) => {
              if (!(instanceKey in current)) return current;
              const next = { ...current };
              delete next[instanceKey];
              return next;
            });
          }
        }
      }
      this.setModelCatalogStatus(envKey, {
        phase: "ready",
        refreshing: false,
        error: null,
        updatedAt: now,
      });
    });

    return providers.map(cloneProviderDescriptor);
  }

  async loadModels(
    environmentId: EnvironmentId,
    providerInstanceId: ProviderInstanceId,
  ): Promise<ProviderModelInfo[]> {
    const connection = this.requireConnection(environmentId);
    const epoch = this.environmentStateEpoch.get(environmentId) ?? 0;
    const instanceKey = modelCatalogKey(environmentId, providerInstanceId);
    const requestSeq = ++this.catalogRequestSeq;
    this.latestInstanceRequestSeq.set(instanceKey, requestSeq);

    const previousStatus =
      this.modelCatalogStatuses()[instanceKey] ?? IDLE_MODEL_CATALOG_STATUS;
    const hasExisting =
      previousStatus.updatedAt !== null ||
      this.getProviderModels(environmentId, providerInstanceId).length > 0;
    this.setModelCatalogStatus(instanceKey, {
      phase: "loading",
      refreshing: hasExisting,
      error: null,
      updatedAt: previousStatus.updatedAt,
    });

    let rawModels: ProviderModelInfo[];
    try {
      rawModels = await fetchModels(
        connection.supervisor.baseUrl,
        connection.saved.token,
        providerInstanceId,
      );
    } catch (error) {
      if (
        this.connections.get(environmentId) === connection &&
        (this.environmentStateEpoch.get(environmentId) ?? 0) === epoch &&
        this.latestInstanceRequestSeq.get(instanceKey) === requestSeq &&
        requestSeq >= (this.latestProvidersAppliedSeq.get(environmentId) ?? 0)
      ) {
        const latestStatus = this.modelCatalogStatuses()[instanceKey] ?? previousStatus;
        this.setModelCatalogStatus(instanceKey, {
          phase: "error",
          refreshing: false,
          error: errorMessageOf(error),
          updatedAt: latestStatus.updatedAt,
        });
      }
      throw error;
    }

    const models = rawModels.map(cloneProviderModelInfo);
    if (
      this.connections.get(environmentId) !== connection ||
      (this.environmentStateEpoch.get(environmentId) ?? 0) !== epoch ||
      this.latestInstanceRequestSeq.get(instanceKey) !== requestSeq ||
      requestSeq < (this.latestProvidersAppliedSeq.get(environmentId) ?? 0)
    ) {
      return models;
    }

    this.latestInstanceAppliedSeq.set(instanceKey, requestSeq);
    const now = new Date().toISOString();
    const existingProvider = connection.store
      .providers()
      .find((entry) => entry.instanceId === providerInstanceId);
    batch(() => {
      if (existingProvider !== undefined) {
        connection.store.upsertProvider({ ...existingProvider, models });
      } else {
        connection.store.setModels(providerInstanceId, models);
      }
      this.setModelCatalogStatus(instanceKey, {
        phase: "ready",
        refreshing: false,
        error: null,
        updatedAt: now,
      });
    });

    return models.map(cloneProviderModelInfo);
  }

  retryEnvironment(environmentId: EnvironmentId): void {
    const connection = this.connections.get(environmentId);
    if (connection === undefined || this.isDesktopUnpinnedLoopback(connection.saved)) {
      return;
    }
    connection.supervisor.retryNow();
  }

  /**
   * Broadcasts a network or application wakeup event to every registered
   * environment supervisor independently so an offline or blocked host never
   * delays recovery of other environments.
   */
  notifyWakeup(reason: ConnectionWakeupReason): void {
    for (const connection of this.connections.values()) {
      if (this.isDesktopUnpinnedLoopback(connection.saved)) {
        continue;
      }
      try {
        connection.supervisor.notifyWakeup(reason);
      } catch (error) {
        console.error(
          `Failed to notify wakeup for environment ${connection.environmentId}:`,
          error,
        );
      }
    }
  }

  // --- preferences ---------------------------------------------------------

  async setTheme(theme: ThemePreference): Promise<void> {
    await saveTheme(theme);
    this.theme.set(theme);
  }

  async setThemeStyle(style: ThemeStyle): Promise<void> {
    await saveThemeStyle(style);
    this.themeStyle.set(style);
  }

  async setFollowUpBehavior(mode: FollowUpBehavior): Promise<void> {
    await saveFollowUpBehavior(mode);
    this.followUpBehavior.set(mode);
  }

  getRecentModels(environmentId: EnvironmentId): RecentModelEntry[] {
    return this.recentModelsByEnv()[environmentId] ?? [];
  }

  getPreferredModelForProject(
    environmentId: EnvironmentId,
    projectId: ProjectId,
  ): ModelSelection | null {
    // Explicit project settings take precedence over this device's last selection.
    const project = this.getStore(environmentId)?.projects().find(item => item.id === projectId);
    const selection = project?.defaultModelSelection ?? this.projectModelsByEnv()[environmentId]?.[projectId];
    return selection ? cloneModelSelection(selection) : null;
  }

  getModelPreference(environmentId: EnvironmentId, instanceId: ProviderInstanceId, model: string): ModelSelection | null {
    const saved = this.modelPreferences.get(environmentId)?.find(item =>
      item.instanceId === instanceId && item.model === model);
    return saved ? cloneModelSelection(saved) : null;
  }

  async recordModelUsage(
    environmentId: EnvironmentId,
    projectId: ProjectId,
    selection: ModelSelection,
  ): Promise<void> {
    const epoch = this.environmentStateEpoch.get(environmentId) ?? 0;
    const recentSeq = (this.recentModelsWriteSeq.get(environmentId) ?? 0) + 1;
    this.recentModelsWriteSeq.set(environmentId, recentSeq);
    const projectKey = modelCatalogKey(environmentId, projectId);
    const projectSeq = (this.projectModelWriteSeq.get(projectKey) ?? 0) + 1;
    this.projectModelWriteSeq.set(projectKey, projectSeq);

    const entry: RecentModelEntry = {
      instanceId: selection.instanceId,
      model: selection.model,
      usedAt: new Date().toISOString(),
    };
    const optimisticRecent = mergeRecentModelEntry(
      this.recentModelsByEnv()[environmentId] ?? [],
      entry,
    );
    this.recentModelsByEnv.update((current) => ({
      ...current,
      [environmentId]: optimisticRecent,
    }));
    const snapshot = cloneModelSelection(selection);
    this.projectModelsByEnv.update((current) => ({
      ...current,
      [environmentId]: {
        ...(current[environmentId] ?? {}),
        [projectId]: snapshot,
      },
    }));

    const previous = this.modelPreferences.get(environmentId) ?? [];
    this.modelPreferences.set(environmentId, [
      ...previous.filter(item => item.instanceId !== snapshot.instanceId || item.model !== snapshot.model),
      cloneModelSelection(snapshot),
    ]);
    const [persistedRecent] = await Promise.all([
      recordRecentModel(environmentId, snapshot.instanceId, snapshot.model),
      saveModelPreference(environmentId, snapshot),
    ]);
    if ((this.environmentStateEpoch.get(environmentId) ?? 0) !== epoch) {
      return;
    }
    if (this.recentModelsWriteSeq.get(environmentId) === recentSeq) {
      this.recentModelsByEnv.update((current) => ({
        ...current,
        [environmentId]: persistedRecent,
      }));
    }
    if (this.projectModelWriteSeq.get(projectKey) === projectSeq) {
      await saveLastModelForProject(environmentId, projectId, snapshot);
    }
  }

  getPreferredRuntimeMode(environmentId: EnvironmentId): RuntimeMode {
    const saved = this.connections.get(environmentId)?.saved;
    const maxRuntimeMode: RuntimeMode = saved?.maxRuntimeMode ?? "approval-required";
    const stored = this.runtimeModesByEnv()[environmentId];
    if (stored === undefined) return maxRuntimeMode;
    return narrowRuntimeMode(stored, maxRuntimeMode);
  }

  async setPreferredRuntimeMode(
    environmentId: EnvironmentId,
    mode: RuntimeMode,
  ): Promise<void> {
    const saved = this.connections.get(environmentId)?.saved;
    const effective = saved !== undefined ? narrowRuntimeMode(mode, saved.maxRuntimeMode) : mode;
    this.runtimeModesByEnv.update((current) => ({ ...current, [environmentId]: effective }));
    await saveLastRuntimeMode(environmentId, effective);
  }

  // --- VCS and checkpoints -------------------------------------------------

  private pullRequestCacheKey(
    environmentId: EnvironmentId,
    threadId: ThreadId,
  ): string {
    const store = this.connections.get(environmentId)?.store;
    const topic = store?.getTopicByLeadThreadId(threadId) ?? null;
    if (topic === null) {
      return JSON.stringify([environmentId, threadId]);
    }
    const projects = store?.projects() ?? [];
    const bindings = topic.projects ?? [];
    const isKnown = (pid: ProjectId) => projects.length === 0 || projects.some((p) => p.id === pid);
    const primary = bindings.find((b) => b.isPrimary && isKnown(b.projectId));
    const effectiveProjectId =
      primary?.projectId ?? bindings.find((b) => isKnown(b.projectId))?.projectId ?? null;
    return JSON.stringify([environmentId, threadId, effectiveProjectId]);
  }

  getThreadPullRequest(
    environmentId: EnvironmentId,
    threadId: ThreadId,
  ): ThreadPullRequestSnapshot | null {
    return this.pullRequestsByThread()[this.pullRequestCacheKey(environmentId, threadId)] ?? null;
  }

  clearThreadPullRequest(environmentId: EnvironmentId, threadId: ThreadId): void {
    const key = this.pullRequestCacheKey(environmentId, threadId);
    this.prReads.delete(key);
    this.pullRequestsByThread.update((current) => {
      if (!(key in current)) return current;
      const next = { ...current };
      delete next[key];
      return next;
    });
  }

  applyPullRequestStatus(environmentId: EnvironmentId, threadId: ThreadId, snapshot: ThreadPullRequestSnapshot) {
    const key = this.pullRequestCacheKey(environmentId, threadId);
    const current = this.pullRequestsByThread()[key] ?? null;
    // A checkout clears this slot until its new HTTP read returns. Never replay the old branch.
    if (!current || Date.parse(snapshot.fetchedAt) <= Date.parse(current.fetchedAt)) return;
    if (snapshot.error && current.pullRequest && current.branch === snapshot.branch) return;
    this.pullRequestsByThread.update(values => ({ ...values, [key]: snapshot }));
  }

  async fetchThreadPullRequest(
    environmentId: EnvironmentId,
    threadId: ThreadId,
    refresh = false,
    signal?: AbortSignal,
  ): Promise<ThreadPullRequestSnapshot> {
    const connection = this.requireConnection(environmentId);
    const key = this.pullRequestCacheKey(environmentId, threadId);
    const read = {};
    this.prReads.set(key, read);
    const snapshot = await fetchThreadPullRequestHttp(
      connection.supervisor.baseUrl,
      connection.saved.token,
      threadId,
      refresh,
      signal,
    );
    if (
      !signal?.aborted &&
      this.prReads.get(key) === read &&
      this.connections.get(environmentId) === connection &&
      this.pullRequestCacheKey(environmentId, threadId) === key
    ) {
      const current = this.pullRequestsByThread()[key] ?? null;
      if (current && Date.parse(current.fetchedAt) > Date.parse(snapshot.fetchedAt)) return current;
      this.pullRequestsByThread.update((current) => ({
        ...current,
        [key]: snapshot,
      }));
    }
    return snapshot;
  }

  async fastForwardReview(
    environmentId: EnvironmentId,
    threadId: ThreadId,
    request: ReviewFastForward,
  ): Promise<void> {
    const connection = this.requireConnection(environmentId);
    await fastForwardReviewHttp(connection.supervisor.baseUrl, connection.saved.token, threadId, request);
    if (this.connections.get(environmentId) === connection) {
      await this.fetchThreadPullRequest(environmentId, threadId, true);
    }
  }

  async createThreadPullRequest(
    environmentId: EnvironmentId,
    threadId: ThreadId,
    request: PullRequestCreateRequest,
  ): Promise<PullRequestInfo> {
    const connection = this.requireConnection(environmentId);
    const pr = await createThreadPullRequestHttp(
      connection.supervisor.baseUrl,
      connection.saved.token,
      threadId,
      request,
    );
    if (this.connections.get(environmentId) === connection) {
      await this.fetchThreadPullRequest(environmentId, threadId, true).catch(() => {});
    }
    return pr;
  }

  async createPullRequest(
    environmentId: EnvironmentId,
    threadId: ThreadId,
    request: PullRequestCreateRequest,
  ): Promise<PullRequestInfo> {
    return this.createThreadPullRequest(environmentId, threadId, request);
  }

  async fetchPullRequestDiscussions(
    environmentId: EnvironmentId, threadId: ThreadId, pr: PullRequestInfo,
    signal: AbortSignal, after?: string, reviewThreadId?: string, linked?: boolean,
  ): Promise<PullRequestDiscussionPage> {
    const connection = this.requireConnection(environmentId);
    return fetchPullRequestDiscussionsHttp(
      connection.supervisor.baseUrl, connection.saved.token,
      threadId, pr, signal, after, reviewThreadId, linked,
    );
  }

  async fetchPullRequestActivity(
    environmentId: EnvironmentId, threadId: ThreadId, pr: PullRequestInfo,
    kind: PullRequestActivityKind, page: number, signal: AbortSignal, linked?: boolean,
  ): Promise<PullRequestActivityPage> {
    const connection = this.requireConnection(environmentId);
    return fetchPullRequestActivityHttp(
      connection.supervisor.baseUrl, connection.saved.token,
      threadId, pr, kind, page, signal, linked,
    );
  }

  async fetchPullRequestDiff(
    environmentId: EnvironmentId,
    threadId: ThreadId,
    pr: PullRequestInfo,
    signal: AbortSignal,
  ): Promise<PullRequestDiffResponse> {
    const connection = this.requireConnection(environmentId);
    return fetchPullRequestDiffHttp(
      connection.supervisor.baseUrl,
      connection.saved.token,
      threadId,
      pr,
      signal,
    );
  }

  async fetchProjectPullRequestDiscussions(
    environmentId: EnvironmentId, projectId: ProjectId, pr: PullRequestInfo,
    signal: AbortSignal, after?: string, reviewThreadId?: string, linked?: boolean,
  ): Promise<PullRequestDiscussionPage> {
    const connection = this.requireConnection(environmentId);
    return fetchProjectPullRequestDiscussionsHttp(
      connection.supervisor.baseUrl, connection.saved.token,
      projectId, pr, signal, after, reviewThreadId, linked,
    );
  }

  async fetchProjectPullRequestActivity(
    environmentId: EnvironmentId, projectId: ProjectId, pr: PullRequestInfo,
    kind: PullRequestActivityKind, page: number, signal: AbortSignal, linked?: boolean,
  ): Promise<PullRequestActivityPage> {
    const connection = this.requireConnection(environmentId);
    return fetchProjectPullRequestActivityHttp(
      connection.supervisor.baseUrl, connection.saved.token,
      projectId, pr, kind, page, signal, linked,
    );
  }

  async fetchProjectPullRequestDiff(
    environmentId: EnvironmentId,
    projectId: ProjectId,
    pr: PullRequestInfo,
    signal: AbortSignal,
  ): Promise<PullRequestDiffResponse> {
    const connection = this.requireConnection(environmentId);
    return fetchProjectPullRequestDiffHttp(
      connection.supervisor.baseUrl,
      connection.saved.token,
      projectId,
      pr,
      signal,
    );
  }

  async fetchPullRequestCiLogs(
    environmentId: EnvironmentId,
    threadId: ThreadId,
    options?: CiLogsOptions,
    signal?: AbortSignal,
  ): Promise<CiLogsResponse> {
    const connection = this.requireConnection(environmentId);
    return fetchPullRequestCiLogsHttp(
      connection.supervisor.baseUrl,
      connection.saved.token,
      threadId,
      options,
      signal,
    );
  }

  async rerunPullRequestCi(
    environmentId: EnvironmentId,
    threadId: ThreadId,
    options?: CiRerunOptions,
  ): Promise<CiRerunResponse> {
    const connection = this.requireConnection(environmentId);
    const result = await rerunPullRequestCiHttp(
      connection.supervisor.baseUrl,
      connection.saved.token,
      threadId,
      options,
    );
    if (this.connections.get(environmentId) === connection) {
      await this.fetchThreadPullRequest(environmentId, threadId, true).catch(() => {});
    }
    return result;
  }

  async fetchThreadPullRequests(
    environmentId: EnvironmentId,
    threadId: ThreadId,
    signal?: AbortSignal,
  ): Promise<ThreadPullRequestsResponse> {
    const connection = this.requireConnection(environmentId);
    return fetchThreadPullRequestsHttp(
      connection.supervisor.baseUrl,
      connection.saved.token,
      threadId,
      signal,
    );
  }

  async listThreadIssues(
    environmentId: EnvironmentId,
    threadId: ThreadId,
    signal?: AbortSignal,
  ): Promise<ThreadIssuesResponse> {
    const connection = this.requireConnection(environmentId);
    return listThreadIssuesHttp(
      connection.supervisor.baseUrl,
      connection.saved.token,
      threadId,
      signal,
    );
  }

  async linkThreadIssue(
    environmentId: EnvironmentId,
    threadId: ThreadId,
    request: LinkIssueRequest,
  ): Promise<LinkThreadIssueResponse> {
    const connection = this.requireConnection(environmentId);
    return linkThreadIssueHttp(
      connection.supervisor.baseUrl,
      connection.saved.token,
      threadId,
      request,
    );
  }

  async unlinkThreadIssue(
    environmentId: EnvironmentId,
    threadId: ThreadId,
    request: UnlinkThreadIssueRequest,
  ): Promise<UnlinkThreadIssueResponse> {
    const connection = this.requireConnection(environmentId);
    return unlinkThreadIssueHttp(
      connection.supervisor.baseUrl,
      connection.saved.token,
      threadId,
      request,
    );
  }

  async readThreadIssue(
    environmentId: EnvironmentId,
    threadId: ThreadId,
    number: number,
    options?: { host?: string; repository?: string; signal?: AbortSignal },
  ): Promise<IssueDetail> {
    const connection = this.requireConnection(environmentId);
    return readThreadIssueHttp(
      connection.supervisor.baseUrl,
      connection.saved.token,
      threadId,
      number,
      options,
    );
  }

  async readProjectIssue(
    environmentId: EnvironmentId,
    projectId: ProjectId,
    number: number,
    options?: { host?: string; repository?: string; signal?: AbortSignal },
  ): Promise<IssueDetail> {
    const connection = this.requireConnection(environmentId);
    return readProjectIssueHttp(
      connection.supervisor.baseUrl,
      connection.saved.token,
      projectId,
      number,
      options,
    );
  }

  async commentThreadIssue(
    environmentId: EnvironmentId,
    threadId: ThreadId,
    number: number,
    request: IssueCommentCreateRequest,
  ): Promise<IssueComment> {
    const connection = this.requireConnection(environmentId);
    return commentThreadIssueHttp(
      connection.supervisor.baseUrl,
      connection.saved.token,
      threadId,
      number,
      request,
    );
  }

  async listProjectIssues(
    environmentId: EnvironmentId,
    projectId: ProjectId,
    options?: { state?: "open" | "closed" | "all"; query?: string; limit?: number; signal?: AbortSignal },
  ): Promise<IssueListResponse> {
    const connection = this.requireConnection(environmentId);
    return listProjectIssuesHttp(
      connection.supervisor.baseUrl,
      connection.saved.token,
      projectId,
      options,
    );
  }

  async listGlobalPullRequests(
    environmentId: EnvironmentId,
    options?: {
      projectId?: ProjectId;
      state?: GlobalPullRequestListState;
      q?: string;
      limit?: number;
      signal?: AbortSignal;
    },
  ): Promise<GlobalPullRequestListResponse> {
    const connection = this.requireConnection(environmentId);
    return listGlobalPullRequestsHttp(
      connection.supervisor.baseUrl,
      connection.saved.token,
      options,
    );
  }

  async listGlobalIssues(
    environmentId: EnvironmentId,
    options?: {
      projectId?: ProjectId;
      state?: "open" | "closed" | "all";
      q?: string;
      limit?: number;
      signal?: AbortSignal;
    },
  ): Promise<GlobalIssueListResponse> {
    const connection = this.requireConnection(environmentId);
    return listGlobalIssuesHttp(
      connection.supervisor.baseUrl,
      connection.saved.token,
      options,
    );
  }

  async linkThreadPullRequest(
    environmentId: EnvironmentId,
    threadId: ThreadId,
    request: LinkPullRequestRequest,
  ): Promise<LinkThreadPullRequestResponse> {
    const connection = this.requireConnection(environmentId);
    return linkThreadPullRequestHttp(
      connection.supervisor.baseUrl,
      connection.saved.token,
      threadId,
      request,
    );
  }

  async watchThreadPullRequest(
    environmentId: EnvironmentId,
    threadId: ThreadId,
    request: ThreadPullRequestWatchRequest,
  ): Promise<ThreadPullRequestWatchResponse> {
    const connection = this.requireConnection(environmentId);
    return watchThreadPullRequestHttp(
      connection.supervisor.baseUrl,
      connection.saved.token,
      threadId,
      request,
    );
  }

  async unwatchThreadPullRequest(
    environmentId: EnvironmentId,
    threadId: ThreadId,
    request: ThreadPullRequestUnwatchRequest,
  ): Promise<ThreadPullRequestWatchResponse> {
    const connection = this.requireConnection(environmentId);
    return unwatchThreadPullRequestHttp(
      connection.supervisor.baseUrl,
      connection.saved.token,
      threadId,
      request,
    );
  }

  async respondThreadPullRequest(
    environmentId: EnvironmentId,
    threadId: ThreadId,
    request: ThreadPullRequestRespondRequest,
  ): Promise<ThreadPullRequestRespondResponse> {
    const connection = this.requireConnection(environmentId);
    return respondThreadPullRequestHttp(
      connection.supervisor.baseUrl,
      connection.saved.token,
      threadId,
      request,
    );
  }

  async respondSecretRequest(
    environmentId: EnvironmentId,
    threadId: ThreadId,
    requestId: string,
    request: SecretRequestRespondRequest,
  ): Promise<SecretRequestRespondResponse> {
    const connection = this.requireConnection(environmentId);
    const resolving = this.attentionKeys(
      environmentId,
      (item) =>
        item.requestKind === "secret_request" &&
        item.threadId === threadId &&
        item.requestId === requestId,
    );
    this.forgetResolutions((key) => resolving.includes(key));
    const response = await respondSecretRequestHttp(
      connection.supervisor.baseUrl,
      connection.saved.token,
      threadId,
      requestId,
      request,
    );
    if (response.ok) this.recordResolutions(resolving);
    return response;
  }

  async listSavedSecrets(
    environmentId: EnvironmentId,
    signal?: AbortSignal,
  ): Promise<SavedSecretsListResponse> {
    const connection = this.requireConnection(environmentId);
    return listSavedSecretsHttp(
      connection.supervisor.baseUrl,
      connection.saved.token,
      signal,
    );
  }

  async saveSecret(
    environmentId: EnvironmentId,
    request: SaveSecretRequest,
  ): Promise<SavedSecretSummary> {
    const connection = this.requireConnection(environmentId);
    return saveSecretHttp(
      connection.supervisor.baseUrl,
      connection.saved.token,
      request,
    );
  }

  async deleteSavedSecret(
    environmentId: EnvironmentId,
    id: string,
  ): Promise<DeleteSavedSecretResponse> {
    const connection = this.requireConnection(environmentId);
    return deleteSavedSecretHttp(
      connection.supervisor.baseUrl,
      connection.saved.token,
      id,
    );
  }

  async storeEphemeralSecretFile(
    environmentId: EnvironmentId,
    request: EphemeralSecretFileRequest,
  ): Promise<EphemeralSecretFileResponse> {
    const connection = this.requireConnection(environmentId);
    return storeEphemeralSecretFileHttp(
      connection.supervisor.baseUrl,
      connection.saved.token,
      request,
    );
  }

  async reviewThreadPullRequest(
    environmentId: EnvironmentId,
    threadId: ThreadId,
    request: ThreadPullRequestReviewRequest,
  ): Promise<ThreadPullRequestReviewResponse> {
    const connection = this.requireConnection(environmentId);
    const result = await reviewThreadPullRequestHttp(
      connection.supervisor.baseUrl,
      connection.saved.token,
      threadId,
      request,
    );
    if (this.connections.get(environmentId) === connection) {
      await this.fetchThreadPullRequest(environmentId, threadId, true).catch(() => {});
    }
    return result;
  }

  async mergeThreadPullRequest(
    environmentId: EnvironmentId,
    threadId: ThreadId,
    request: ThreadPullRequestMergeRequest,
  ): Promise<ThreadPullRequestMergeResponse> {
    const connection = this.requireConnection(environmentId);
    const result = await mergeThreadPullRequestHttp(
      connection.supervisor.baseUrl,
      connection.saved.token,
      threadId,
      request,
    );
    if (this.connections.get(environmentId) === connection) {
      await this.fetchThreadPullRequest(environmentId, threadId, true).catch(() => {});
    }
    return result;
  }

  observeVcsBranch(environmentId: EnvironmentId, threadId: ThreadId, status: GitStatusSnapshot) {
    const previous = this.getThreadPullRequest(environmentId, threadId);
    if (previous && previous.branch !== status.branch) this.reloadBranchPr(environmentId, threadId);
  }

  async fetchVcsStatus(
    environmentId: EnvironmentId,
    threadId: ThreadId,
    signal?: AbortSignal,
  ): Promise<GitStatusSnapshot> {
    const connection = this.requireConnection(environmentId);
    const key = JSON.stringify([environmentId, threadId]);
    const read = {};
    this.statusReads.set(key, read);
    const status = await fetchVcsStatusHttp(
      connection.supervisor.baseUrl,
      connection.saved.token,
      threadId,
      signal,
    );
    if (!signal?.aborted && this.statusReads.get(key) === read && this.connections.get(environmentId) === connection) {
      this.observeVcsBranch(environmentId, threadId, status);
    }
    return status;
  }

  private reloadBranchPr(environmentId: EnvironmentId, threadId: ThreadId): void {
    const statusKey = JSON.stringify([environmentId, threadId]);
    this.statusReads.delete(statusKey);
    this.clearThreadPullRequest(environmentId, threadId);
    void this.fetchThreadPullRequest(environmentId, threadId, true).catch(() => {});
  }

  async fetchVcsDiff(
    environmentId: EnvironmentId,
    threadId: ThreadId,
    path: string,
    staged = false,
    signal?: AbortSignal,
    options?: VcsDiffOptions,
  ): Promise<VcsDiffSnapshot> {
    const connection = this.requireConnection(environmentId);
    return fetchVcsDiffHttp(
      connection.supervisor.baseUrl,
      connection.saved.token,
      threadId,
      path,
      staged,
      signal,
      options,
    );
  }

  async fetchReviewFileContents(
    environmentId: EnvironmentId,
    threadId: ThreadId,
    request: ReviewDiffFileContentsInput,
    signal?: AbortSignal,
  ): Promise<ReviewDiffFileContentsResult> {
    const connection = this.requireConnection(environmentId);
    return fetchReviewFileContentsHttp(
      connection.supervisor.baseUrl, connection.saved.token, threadId, request, signal,
    );
  }

  async fetchVcsDiffGroup(
    environmentId: EnvironmentId,
    threadId: ThreadId,
    request: ReviewDiffGroupRequest,
    signal?: AbortSignal,
  ): Promise<ReviewDiffGroup> {
    const connection = this.requireConnection(environmentId);
    return fetchVcsDiffGroupHttp(
      connection.supervisor.baseUrl, connection.saved.token, threadId, request, signal,
    );
  }

  async gitInit(
    environmentId: EnvironmentId,
    threadId: ThreadId,
  ): Promise<GitOperationResult> {
    const connection = this.requireConnection(environmentId);
    return gitInitHttp(
      connection.supervisor.baseUrl,
      connection.saved.token,
      threadId,
    );
  }

  async gitPull(
    environmentId: EnvironmentId,
    threadId: ThreadId,
  ): Promise<GitOperationResult> {
    const connection = this.requireConnection(environmentId);
    return gitPullHttp(
      connection.supervisor.baseUrl,
      connection.saved.token,
      threadId,
    );
  }

  async gitPush(
    environmentId: EnvironmentId,
    threadId: ThreadId,
    setUpstream = false,
    expectedBranch?: string,
  ): Promise<GitOperationResult> {
    const connection = this.requireConnection(environmentId);
    return gitPushHttp(
      connection.supervisor.baseUrl,
      connection.saved.token,
      threadId,
      setUpstream,
      expectedBranch,
    );
  }

  async gitStackedAction(
    environmentId: EnvironmentId,
    threadId: ThreadId,
    request: GitStackedActionRequest,
    onProgress?: (phase: string, hook?: GitHookProgress) => void,
  ): Promise<GitStackedActionResult> {
    const connection = this.requireConnection(environmentId);
    const actionId = crypto.randomUUID();
    const stop = onProgress && connection.store.watchGitAction(threadId, actionId, onProgress);
    let result: GitStackedActionResult;
    try {
      result = await gitStackedActionHttp(
        connection.supervisor.baseUrl,
        connection.saved.token,
        threadId,
        onProgress ? { ...request, actionId } : request,
      );
    } finally {
      stop?.();
    }
    if (result.pullRequest !== undefined && this.connections.get(environmentId) === connection) {
      await this.fetchThreadPullRequest(environmentId, threadId, true).catch(() => {});
    }
    return result;
  }

  async listVcsCommits(
    environmentId: EnvironmentId,
    threadId: ThreadId,
    limit = 30,
    signal?: AbortSignal,
  ): Promise<GitCommitsSnapshot> {
    const connection = this.requireConnection(environmentId);
    return listVcsCommitsHttp(
      connection.supervisor.baseUrl,
      connection.saved.token,
      threadId,
      limit,
      signal,
    );
  }

  async stageFile(
    environmentId: EnvironmentId,
    threadId: ThreadId,
    path: string,
  ): Promise<GitStatusSnapshot> {
    const connection = this.requireConnection(environmentId);
    return stageVcsFileHttp(
      connection.supervisor.baseUrl,
      connection.saved.token,
      threadId,
      path,
    );
  }

  async unstageFile(
    environmentId: EnvironmentId,
    threadId: ThreadId,
    path: string,
  ): Promise<GitStatusSnapshot> {
    const connection = this.requireConnection(environmentId);
    return unstageVcsFileHttp(
      connection.supervisor.baseUrl,
      connection.saved.token,
      threadId,
      path,
    );
  }

  async discardVcsFile(
    environmentId: EnvironmentId,
    threadId: ThreadId,
    path: string,
  ): Promise<GitStatusSnapshot> {
    const connection = this.requireConnection(environmentId);
    return discardVcsFileHttp(
      connection.supervisor.baseUrl,
      connection.saved.token,
      threadId,
      path,
    );
  }

  async scanProjectFolders(
    environmentId: EnvironmentId,
    projectId: ProjectId,
    signal?: AbortSignal,
  ): Promise<WorkspaceScanFoldersResult> {
    const connection = this.requireConnection(environmentId);
    return fetchProjectFolders(
      connection.supervisor.baseUrl,
      connection.saved.token,
      projectId,
      signal,
    );
  }

  async resolveProjectPullRequest(
    environmentId: EnvironmentId, projectId: ProjectId, reference: string, signal?: AbortSignal,
  ): Promise<PullRequestInfo> {
    const connection = this.requireConnection(environmentId);
    return fetchProjectPullRequest(
      connection.supervisor.baseUrl, connection.saved.token, projectId, reference, signal,
    );
  }

  async listProjectBranches(
    environmentId: EnvironmentId,
    projectId: ProjectId,
    signal?: AbortSignal,
    options?: VcsBranchesOptions,
  ): Promise<GitBranchesSnapshot> {
    const connection = this.requireConnection(environmentId);
    return fetchProjectBranches(
      connection.supervisor.baseUrl,
      connection.saved.token,
      projectId,
      signal,
      options,
    );
  }

  async listVcsBranches(
    environmentId: EnvironmentId,
    threadId: ThreadId,
    signal?: AbortSignal,
    options?: VcsBranchesOptions,
  ): Promise<GitBranchesSnapshot> {
    const connection = this.requireConnection(environmentId);
    return fetchVcsBranchesHttp(
      connection.supervisor.baseUrl,
      connection.saved.token,
      threadId,
      signal,
      options,
    );
  }

  async checkoutVcsBranch(
    environmentId: EnvironmentId,
    threadId: ThreadId,
    branch: string,
    create?: boolean,
  ): Promise<GitStatusSnapshot> {
    const connection = this.requireConnection(environmentId);
    const status = await checkoutVcsBranchHttp(
      connection.supervisor.baseUrl,
      connection.saved.token,
      threadId,
      branch,
      create,
    );
    if (this.connections.get(environmentId) === connection &&
        this.prReads.has(this.pullRequestCacheKey(environmentId, threadId))) {
      this.reloadBranchPr(environmentId, threadId);
    }
    return status;
  }

  async commitChanges(
    environmentId: EnvironmentId,
    threadId: ThreadId,
    request: GitCommitRequest | string,
  ): Promise<GitCommitResult> {
    const connection = this.requireConnection(environmentId);
    const body: GitCommitRequest = typeof request === "string" ? { message: request } : request;
    return commitVcsChangesHttp(
      connection.supervisor.baseUrl,
      connection.saved.token,
      threadId,
      body,
    );
  }

  async fetchCheckpoints(
    environmentId: EnvironmentId,
    threadId: ThreadId,
    signal?: AbortSignal,
  ): Promise<CheckpointRecord[]> {
    const connection = this.requireConnection(environmentId);
    return fetchCheckpointsHttp(
      connection.supervisor.baseUrl,
      connection.saved.token,
      threadId,
      signal,
    );
  }

  async fetchCheckpointTurnDiff(
    environmentId: EnvironmentId,
    threadId: ThreadId,
    options?: CheckpointTurnDiffOptions,
    signal?: AbortSignal,
  ): Promise<ThreadTurnDiff> {
    const connection = this.requireConnection(environmentId);
    return fetchCheckpointTurnDiffHttp(
      connection.supervisor.baseUrl,
      connection.saved.token,
      threadId,
      options,
      signal,
    );
  }

  async rollbackCheckpoint(
    environmentId: EnvironmentId,
    threadId: ThreadId,
    runId: RunId,
  ): Promise<OkResponse> {
    const connection = this.requireConnection(environmentId);
    return rollbackCheckpointHttp(
      connection.supervisor.baseUrl,
      connection.saved.token,
      threadId,
      runId,
    );
  }

  // --- remote filesystem ---------------------------------------------------

  async listFiles(
    environmentId: EnvironmentId,
    threadId: ThreadId,
    dir?: string,
    signal?: AbortSignal,
  ): Promise<FileEntry[]> {
    const connection = this.requireConnection(environmentId);
    return fetchFilesHttp(
      connection.supervisor.baseUrl,
      connection.saved.token,
      threadId,
      dir,
      signal,
    );
  }

  async readFile(
    environmentId: EnvironmentId,
    threadId: ThreadId,
    path: string,
    signal?: AbortSignal,
    options?: { allowMissing?: boolean },
  ): Promise<FileContent> {
    const connection = this.requireConnection(environmentId);
    return readRemoteFileHttp(
      connection.supervisor.baseUrl,
      connection.saved.token,
      threadId,
      path,
      signal,
      options,
    );
  }

  async readProjectFile(
    environmentId: EnvironmentId,
    projectId: ProjectId,
    path: string,
    signal?: AbortSignal,
    options?: { allowMissing?: boolean },
  ): Promise<FileContent> {
    const connection = this.requireConnection(environmentId);
    return readProjectFileHttp(
      connection.supervisor.baseUrl,
      connection.saved.token,
      projectId,
      path,
      signal,
      options,
    );
  }

  async writeFile(
    environmentId: EnvironmentId,
    threadId: ThreadId,
    request: FileWriteRequest,
  ): Promise<FileWriteResult> {
    const connection = this.requireConnection(environmentId);
    return writeRemoteFileHttp(
      connection.supervisor.baseUrl,
      connection.saved.token,
      threadId,
      request,
    );
  }

  async searchFiles(
    environmentId: EnvironmentId,
    threadId: ThreadId,
    query: string,
    signal?: AbortSignal,
    options?: FileSearchOptions,
  ): Promise<FileContentSearchResult> {
    const connection = this.requireConnection(environmentId);
    return searchRemoteFilesHttp(
      connection.supervisor.baseUrl,
      connection.saved.token,
      threadId,
      query,
      signal,
      options,
    );
  }

  async listIgnoredFiles(
    environmentId: EnvironmentId,
    threadId: ThreadId,
    query?: string,
    limit?: number,
    signal?: AbortSignal,
  ): Promise<IgnoredFilesResult> {
    const connection = this.requireConnection(environmentId);
    return fetchIgnoredFilesHttp(
      connection.supervisor.baseUrl,
      connection.saved.token,
      threadId,
      query,
      limit,
      signal,
    );
  }

  async browseFilesystem(
    environmentId: EnvironmentId,
    path?: string,
    signal?: AbortSignal,
  ): Promise<FsBrowseResult> {
    const connection = this.requireConnection(environmentId);
    return browseFilesystemHttp(
      connection.supervisor.baseUrl,
      connection.saved.token,
      path,
      signal,
    );
  }

  async ensureScratchProject(
    environmentId: EnvironmentId,
    request?: EnsureScratchProjectRequest,
  ): Promise<EnsureScratchProjectResponse> {
    const connection = this.requireConnection(environmentId);
    return ensureScratchProjectHttp(
      connection.supervisor.baseUrl,
      connection.saved.token,
      request,
    );
  }

  async cloneProject(
    environmentId: EnvironmentId,
    request: CloneProjectRequest,
  ): Promise<CloneProjectResponse> {
    const connection = this.requireConnection(environmentId);
    return cloneProjectHttp(
      connection.supervisor.baseUrl,
      connection.saved.token,
      request,
    );
  }

  async getProjectGitRemote(
    environmentId: EnvironmentId,
    projectId: ProjectId,
    signal?: AbortSignal,
  ): Promise<ProjectGitRemoteInfo> {
    const connection = this.requireConnection(environmentId);
    return fetchProjectGitRemoteHttp(
      connection.supervisor.baseUrl,
      connection.saved.token,
      projectId,
      signal,
    );
  }

  async getProjectScriptSettings(
    environmentId: EnvironmentId,
    projectId: ProjectId,
    signal?: AbortSignal,
  ): Promise<ProjectScriptSettings> {
    const connection = this.requireConnection(environmentId);
    return fetchProjectScriptSettingsHttp(
      connection.supervisor.baseUrl,
      connection.saved.token,
      projectId,
      signal,
    );
  }

  async saveProjectScriptSettings(
    environmentId: EnvironmentId,
    projectId: ProjectId,
    request: SaveProjectScriptsRequest,
  ): Promise<ProjectScriptSettings> {
    const connection = this.requireConnection(environmentId);
    return saveProjectScriptSettingsHttp(
      connection.supervisor.baseUrl,
      connection.saved.token,
      projectId,
      request,
    );
  }

  async scanAgentSessions(
    environmentId: EnvironmentId,
    options?: ScanAgentSessionsOptions,
  ): Promise<ScanAgentSessionsResponse> {
    const connection = this.requireConnection(environmentId);
    return scanAgentSessionsHttp(
      connection.supervisor.baseUrl,
      connection.saved.token,
      options,
    );
  }

  async importAgentSessions(
    environmentId: EnvironmentId,
    request: ImportAgentSessionsRequest,
  ): Promise<ImportAgentSessionsResponse> {
    const connection = this.requireConnection(environmentId);
    return importAgentSessionsHttp(
      connection.supervisor.baseUrl,
      connection.saved.token,
      request,
    );
  }

  async createProjectFromThread(
    environmentId: EnvironmentId,
    threadId: ThreadId,
    title?: string,
  ): Promise<CreateProjectFromThreadResponse> {
    const connection = this.requireConnection(environmentId);
    return createProjectFromThreadHttp(
      connection.supervisor.baseUrl,
      connection.saved.token,
      threadId,
      title,
    );
  }

  async getWorkspaceBackends(
    environmentId: EnvironmentId,
    signal?: AbortSignal,
  ): Promise<WorkspaceBackendCapabilities> {
    const connection = this.requireConnection(environmentId);
    return fetchWorkspaceBackendsHttp(
      connection.supervisor.baseUrl,
      connection.saved.token,
      signal,
    );
  }

  async remountThreadWorkspace(
    environmentId: EnvironmentId,
    threadId: ThreadId,
  ): Promise<RemountThreadWorkspaceResponse> {
    const connection = this.requireConnection(environmentId);
    const response = await remountThreadWorkspaceHttp(
      connection.supervisor.baseUrl,
      connection.saved.token,
      threadId,
    );
    const store = this.getStore(environmentId);
    if (store !== null) {
      store.setThreadWorkspace(threadId, response.workspace);
    }
    return response;
  }

  async refreshProjectLayerfsBase(
    environmentId: EnvironmentId,
    projectId: ProjectId,
  ): Promise<RefreshProjectLayerfsBaseResponse> {
    const connection = this.requireConnection(environmentId);
    return refreshProjectLayerfsBaseHttp(
      connection.supervisor.baseUrl,
      connection.saved.token,
      projectId,
    );
  }

  async initProjectLayerfsBase(
    environmentId: EnvironmentId,
    projectId: ProjectId,
  ): Promise<LayerfsProjectStatus> {
    const connection = this.requireConnection(environmentId);
    return initProjectLayerfsBaseHttp(
      connection.supervisor.baseUrl,
      connection.saved.token,
      projectId,
    );
  }

  async getProjectLayerfsStatus(
    environmentId: EnvironmentId,
    projectId: ProjectId,
    signal?: AbortSignal,
  ): Promise<LayerfsProjectStatus> {
    const connection = this.requireConnection(environmentId);
    return getProjectLayerfsStatusHttp(
      connection.supervisor.baseUrl,
      connection.saved.token,
      projectId,
      signal,
    );
  }

  async compactLayerfsStore(
    environmentId: EnvironmentId,
  ): Promise<LayerfsCompactResult> {
    const connection = this.requireConnection(environmentId);
    return compactLayerfsStoreHttp(
      connection.supervisor.baseUrl,
      connection.saved.token,
    );
  }

  async unmountThreadWorkspace(
    environmentId: EnvironmentId,
    threadId: ThreadId,
    request: UnmountThreadWorkspaceRequest = {},
  ): Promise<UnmountThreadWorkspaceResponse> {
    const connection = this.requireConnection(environmentId);
    const response = await unmountThreadWorkspaceHttp(
      connection.supervisor.baseUrl,
      connection.saved.token,
      threadId,
      request,
    );
    const store = this.getStore(environmentId);
    if (store !== null) {
      store.setThreadWorkspace(threadId, response.workspace);
    }
    return response;
  }

  async unmountIdleLayerfsWorkspaces(
    environmentId: EnvironmentId,
  ): Promise<UnmountIdleLayerfsResponse> {
    const connection = this.requireConnection(environmentId);
    return unmountIdleLayerfsWorkspacesHttp(
      connection.supervisor.baseUrl,
      connection.saved.token,
    );
  }

  async exportThreadLayerfsGitBranch(
    environmentId: EnvironmentId,
    threadId: ThreadId,
    request: ExportThreadLayerfsGitBranchRequest = {},
  ): Promise<ExportThreadLayerfsGitBranchResponse> {
    const connection = this.requireConnection(environmentId);
    return exportThreadLayerfsGitBranchHttp(
      connection.supervisor.baseUrl,
      connection.saved.token,
      threadId,
      request,
    );
  }

  async getThreadWorkspaceProvenance(
    environmentId: EnvironmentId,
    threadId: ThreadId,
    path: string,
    signal?: AbortSignal,
  ): Promise<ThreadWorkspaceProvenanceResponse> {
    const connection = this.requireConnection(environmentId);
    return getThreadWorkspaceProvenanceHttp(
      connection.supervisor.baseUrl,
      connection.saved.token,
      threadId,
      path,
      signal,
    );
  }

  async searchFileEntries(
    environmentId: EnvironmentId,
    threadId: ThreadId,
    query: string,
    limit?: number,
    signal?: AbortSignal,
    filter?: FileEntryFilter,
  ): Promise<FileEntrySearchResult> {
    const connection = this.requireConnection(environmentId);
    return searchFileEntriesHttp(
      connection.supervisor.baseUrl,
      connection.saved.token,
      threadId,
      query,
      limit,
      signal,
      filter,
    );
  }

  async searchThreads(
    environmentId: EnvironmentId,
    query: string,
    options?: ThreadSearchOptions,
    signal?: AbortSignal,
  ): Promise<ThreadSearchResult> {
    const connection = this.requireConnection(environmentId);
    return searchThreadsHttp(
      connection.supervisor.baseUrl,
      connection.saved.token,
      query,
      options,
      signal,
    );
  }

  async listProjectScripts(
    environmentId: EnvironmentId,
    threadId: ThreadId,
    signal?: AbortSignal,
  ): Promise<ProjectScriptsSnapshot> {
    const connection = this.requireConnection(environmentId);
    return fetchProjectScriptsHttp(
      connection.supervisor.baseUrl,
      connection.saved.token,
      threadId,
      signal,
    );
  }

  getThreadPreviewState(
    environmentId: EnvironmentId,
    threadId: ThreadId,
  ): import("../contracts").ThreadPreviewState | null {
    return this.getStore(environmentId)?.getThreadPreviewState(threadId) ?? null;
  }

  async fetchThreadPreview(
    environmentId: EnvironmentId,
    threadId: ThreadId,
    signal?: AbortSignal,
  ): Promise<import("../contracts").ThreadPreviewState> {
    const connection = this.requireConnection(environmentId);
    const state = await fetchThreadPreviewHttp(
      connection.supervisor.baseUrl,
      connection.saved.token,
      threadId,
      signal,
    );
    connection.store.setThreadPreviewState(threadId, state);
    return state;
  }

  async closeThreadPreview(
    environmentId: EnvironmentId,
    threadId: ThreadId,
    signal?: AbortSignal,
  ): Promise<import("../contracts").ThreadPreviewState> {
    const connection = this.requireConnection(environmentId);
    const state = await closeThreadPreviewHttp(
      connection.supervisor.baseUrl,
      connection.saved.token,
      threadId,
      signal,
    );
    connection.store.setThreadPreviewState(threadId, state);
    return state;
  }

  async getWorktreeSetup(environmentId: EnvironmentId, threadId: ThreadId, signal?: AbortSignal) {
    const { saved, supervisor } = this.requireConnection(environmentId);
    return fetchWorktreeSetup(supervisor.baseUrl, saved.token, threadId, signal);
  }

  async runProjectScript(
    environmentId: EnvironmentId,
    threadId: ThreadId,
    request: RunProjectScriptRequest,
  ): Promise<TerminalSessionInfo> {
    const { saved, supervisor } = this.requireConnection(environmentId);
    return runProjectScriptHttp(supervisor.baseUrl, saved.token, threadId, request);
  }

  async retryWorktreeSetup(
    environmentId: EnvironmentId,
    threadId: ThreadId,
    request: RetryWorktreeSetup,
  ): Promise<WorktreeSetupSnapshot> {
    const { saved, supervisor } = this.requireConnection(environmentId);
    return retryWorktreeSetupHttp(supervisor.baseUrl, saved.token, threadId, request);
  }

  async saveProjectScripts(
    environmentId: EnvironmentId,
    threadId: ThreadId,
    request: SaveProjectScriptsRequest,
  ): Promise<ProjectScriptSettings> {
    const connection = this.requireConnection(environmentId);
    return saveProjectScriptsHttp(
      connection.supervisor.baseUrl,
      connection.saved.token,
      threadId,
      request,
    );
  }

  // --- remote terminals ----------------------------------------------------

  async createTerminal(
    environmentId: EnvironmentId,
    threadId: ThreadId,
    request: TerminalCreateRequest,
  ): Promise<TerminalSessionInfo> {
    const connection = this.requireConnection(environmentId);
    return createTerminalHttp(
      connection.supervisor.baseUrl,
      connection.saved.token,
      threadId,
      request,
    );
  }

  async inspectTaskFolder(
    environmentId: EnvironmentId,
    threadId: ThreadId,
    signal?: AbortSignal,
  ): Promise<TaskFolderInspection> {
    const connection = this.requireConnection(environmentId);
    return fetchTaskFolderInspection(
      connection.supervisor.baseUrl,
      connection.saved.token,
      threadId,
      signal,
    );
  }

  async listTerminals(
    environmentId: EnvironmentId,
    threadId: ThreadId,
    signal?: AbortSignal,
  ): Promise<TerminalSessionInfo[]> {
    const connection = this.requireConnection(environmentId);
    return fetchTerminalsHttp(
      connection.supervisor.baseUrl,
      connection.saved.token,
      threadId,
      signal,
    );
  }

  async clearTerminalHistory(
    environmentId: EnvironmentId,
    threadId: ThreadId,
    terminalId: TerminalId,
    sessionGeneration: string,
  ): Promise<OkResponse> {
    const connection = this.requireConnection(environmentId);
    return clearTerminalHistoryHttp(
      connection.supervisor.baseUrl,
      connection.saved.token,
      threadId,
      terminalId,
      sessionGeneration,
    );
  }

  async restartTerminal(
    environmentId: EnvironmentId,
    threadId: ThreadId,
    terminalId: TerminalId,
    sessionGeneration: string,
  ): Promise<TerminalSessionInfo> {
    const connection = this.requireConnection(environmentId);
    return restartTerminalHttp(
      connection.supervisor.baseUrl,
      connection.saved.token,
      threadId,
      terminalId,
      sessionGeneration,
    );
  }

  async deleteTerminal(
    environmentId: EnvironmentId,
    threadId: ThreadId,
    terminalId: TerminalId,
  ): Promise<OkResponse> {
    const connection = this.requireConnection(environmentId);
    const result = await deleteTerminalHttp(
      connection.supervisor.baseUrl,
      connection.saved.token,
      threadId,
      terminalId,
      this.getStore(environmentId)?.getTerminalBuffer(terminalId)?.sessionGeneration ?? terminalId,
    );
    await connection.supervisor.terminalDetach(terminalId);
    return result;
  }

  async attachTerminal(
    environmentId: EnvironmentId,
    threadId: ThreadId,
    terminalId: TerminalId,
  ): Promise<void> {
    const connection = this.requireConnection(environmentId);
    await connection.supervisor.terminalAttach(threadId, terminalId);
  }

  async sendTerminalInput(
    environmentId: EnvironmentId,
    terminalId: TerminalId,
    data: string,
  ): Promise<void> {
    const connection = this.requireConnection(environmentId);
    await connection.supervisor.terminalInput(terminalId, data);
  }

  async resizeTerminal(
    environmentId: EnvironmentId,
    terminalId: TerminalId,
    cols: number,
    rows: number,
  ): Promise<void> {
    const connection = this.requireConnection(environmentId);
    await connection.supervisor.terminalResize(terminalId, cols, rows);
  }

  async detachTerminal(environmentId: EnvironmentId, terminalId: TerminalId): Promise<void> {
    const connection = this.requireConnection(environmentId);
    await connection.supervisor.terminalDetach(terminalId);
  }

  // --- peers and handoff ---------------------------------------------------

  async refreshPeerLinks(
    environmentId: EnvironmentId,
    signal?: AbortSignal,
  ): Promise<PeerLinkRecord[]> {
    const connection = this.requireConnection(environmentId);
    const startEpoch = connection.store.getPeerLinksEpoch();
    const links = await fetchPeerLinksHttp(
      connection.supervisor.baseUrl,
      connection.saved.token,
      signal,
    );
    if (
      this.connections.get(environmentId) === connection &&
      connection.store.getPeerLinksEpoch() === startEpoch
    ) {
      const removedLinkIds = connection.store.setPeerLinks(links);
      for (const linkId of removedLinkIds) {
        connection.supervisor.unsubscribePeerLink(linkId);
      }
    }
    return links;
  }

  async pairPeerLink(
    environmentId: EnvironmentId,
    request: PairPeerLinkRequest,
  ): Promise<PeerLinkRecord> {
    const connection = this.requireConnection(environmentId);
    const record = await pairPeerLinkHttp(
      connection.supervisor.baseUrl,
      connection.saved.token,
      request,
    );
    if (this.connections.get(environmentId) === connection) {
      connection.store.upsertPeerLink(record);
      if (record.revokedAt !== undefined && record.revokedAt !== null) {
        connection.supervisor.unsubscribePeerLink(record.id);
      }
    }
    return record;
  }

  async probePeerLink(
    environmentId: EnvironmentId,
    linkId: PeerLinkId,
  ): Promise<PeerLinkRecord> {
    const connection = this.requireConnection(environmentId);
    const record = await probePeerLinkHttp(
      connection.supervisor.baseUrl,
      connection.saved.token,
      linkId,
    );
    if (this.connections.get(environmentId) === connection) {
      connection.store.upsertPeerLink(record);
    }
    return record;
  }

  async revokePeerLink(environmentId: EnvironmentId, linkId: PeerLinkId): Promise<PeerLinkRemoveResult> {
    const connection = this.requireConnection(environmentId);
    const result = await revokePeerLinkHttp(
      connection.supervisor.baseUrl,
      connection.saved.token,
      linkId,
    );
    if (this.connections.get(environmentId) === connection) {
      connection.store.removePeerLink(linkId);
      connection.supervisor.unsubscribePeerLink(linkId);
    }
    return result;
  }

  async subscribePeerThread(
    environmentId: EnvironmentId,
    linkId: PeerLinkId,
    remoteThreadId: ThreadId,
    afterSeq?: number,
  ): Promise<void> {
    const connection = this.requireConnection(environmentId);
    connection.supervisor.subscribePeerThread(linkId, remoteThreadId, afterSeq);
  }

  async unsubscribePeerThread(
    environmentId: EnvironmentId,
    linkId: PeerLinkId,
    remoteThreadId: ThreadId,
  ): Promise<void> {
    const connection = this.connections.get(environmentId);
    if (connection === undefined) return;
    connection.supervisor.unsubscribePeerThread(linkId, remoteThreadId);
  }

  /**
   * Resolves whether a remote thread should open directly against its execution
   * host or through the peer-link relay, matching upstream `resolveLinkedThreadOpen`.
   * Rejects revoked links and mismatched execution host identities.
   */
  resolveRemoteThreadRoute(target: RemoteThreadTarget): RemoteThreadRouteResolution {
    const viaConnection = this.connections.get(target.viaEnvironmentId);
    const base = {
      viaEnvironmentId: target.viaEnvironmentId,
      linkId: target.linkId,
      remoteThreadId: target.remoteThreadId,
    };
    if (viaConnection === undefined) {
      return {
        ...base,
        mode: "unavailable",
        executionEnvironmentId: null,
        link: null,
        reason: "via_environment_missing",
      };
    }

    const link = viaConnection.store.getPeerLink(target.linkId);
    if (viaConnection.store.isPeerLinkRevoked(target.linkId)) {
      return {
        ...base,
        mode: "unavailable",
        executionEnvironmentId: null,
        link,
        reason: "link_revoked",
      };
    }

    if (
      link !== null &&
      target.remoteEnvironmentId !== undefined &&
      link.peerEnvironmentId !== target.remoteEnvironmentId
    ) {
      return {
        ...base,
        mode: "unavailable",
        executionEnvironmentId: null,
        link,
        reason: "environment_mismatch",
      };
    }

    if (
      target.remoteEnvironmentId !== undefined &&
      target.remoteEnvironmentId === target.viaEnvironmentId
    ) {
      return {
        ...base,
        mode: "direct",
        executionEnvironmentId: target.viaEnvironmentId,
        link: null,
        reason: "same_environment",
      };
    }

    const executionEnvironmentId = link?.peerEnvironmentId ?? target.remoteEnvironmentId ?? null;
    if (executionEnvironmentId === null) {
      return {
        ...base,
        mode: "unavailable",
        executionEnvironmentId: null,
        link: null,
        reason: "link_missing",
      };
    }

    const directConnection = this.connections.get(executionEnvironmentId);
    if (directConnection !== undefined) {
      const descriptor = directConnection.store.descriptor();
      if (descriptor !== null && descriptor.environmentId !== executionEnvironmentId) {
        return {
          ...base,
          mode: "unavailable",
          executionEnvironmentId: null,
          link,
          reason: "environment_mismatch",
        };
      }
    }

    const directConnected =
      directConnection !== undefined &&
      directConnection.store.connectionState() === "connected" &&
      !directConnection.supervisor.isProtocolBlocked;
    if (directConnected) {
      return {
        ...base,
        mode: "direct",
        executionEnvironmentId,
        link,
        reason: "direct_connected",
      };
    }
    if (link !== null) {
      return {
        ...base,
        mode: "linked",
        executionEnvironmentId,
        link,
        reason: "linked_only",
      };
    }
    if (directConnection !== undefined) {
      return {
        ...base,
        mode: "direct",
        executionEnvironmentId,
        link: null,
        reason: "direct_offline",
      };
    }
    return {
      ...base,
      mode: "unavailable",
      executionEnvironmentId: null,
      link: null,
      reason: "link_missing",
    };
  }

  /**
   * Switches to a remote thread using the execution host directly when paired
   * and connected, or subscribes through the peer-link relay otherwise.
   */
  openRemoteThread(target: RemoteThreadTarget): RemoteThreadRouteResolution {
    const route = this.resolveRemoteThreadRoute(target);
    if (route.mode === "direct" && route.executionEnvironmentId !== null) {
      const directConnection = this.connections.get(route.executionEnvironmentId);
      const thread = directConnection?.store
        .threads()
        .find((entry) => entry.id === target.remoteThreadId);
      this.selectEnvironmentProjectThread(
        route.executionEnvironmentId,
        thread?.projectId ?? null,
        target.remoteThreadId,
      );
      return route;
    }
    if (route.mode === "linked") {
      const viaConnection = this.connections.get(target.viaEnvironmentId);
      viaConnection?.supervisor.subscribePeerThread(target.linkId, target.remoteThreadId);
    }
    return route;
  }

  /**
   * Connects this client directly to the host a linked thread runs on ("Connect to act").
   * Reuses a working connection, probes reachability from this device, and only then asks the
   * linking host for a one-time code when its link has Full access and this session manages
   * access there. Never changes the selection and never answers any request.
   */
  async connectLinkedEnvironment(
    target: RemoteThreadTarget,
    deviceLabel: string,
  ): Promise<LinkedConnectOutcome> {
    const via = this.connections.get(target.viaEnvironmentId);
    const link = via?.store.getPeerLink(target.linkId) ?? null;
    if (via === undefined || link === null || via.store.isPeerLinkRevoked(target.linkId)) {
      return { type: "revoked", message: "The link this view reads through was removed." };
    }
    const environmentId = link.peerEnvironmentId;
    return connectLinkedEnvironment({
      label: link.peerName,
      baseUrl: link.peerBaseUrl,
      environmentId,
      connected: () => this.resolveRemoteThreadRoute(target).reason === "direct_connected",
      reaches: async () => {
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), 8_000);
        try {
          const descriptor = await fetchEnvironmentDescriptor(link.peerBaseUrl, controller.signal);
          return descriptor.environmentId === environmentId ? "ok" : "mismatch";
        } catch {
          return "unreachable";
        } finally {
          clearTimeout(timer);
        }
      },
      pairingBlocker: () =>
        link.maxRuntimeMode !== "full-access"
          ? "not_full_access"
          : via.store.sessionScopes().includes("access:write")
            ? null
            : "cannot_manage_access",
      requestPairing: () =>
        requestPeerClientPairingHttp(
          via.supervisor.baseUrl,
          via.saved.token,
          target.linkId,
        ),
      pair: async (grant, prefill) => {
        await this.pairAndConnect({
          host: prefill.host,
          port: prefill.port,
          useTls: prefill.useTls,
          code: grant.code,
          deviceLabel,
          expectedEnvironmentId: environmentId,
          ...(grant.serverPublicKey !== undefined ? { serverPublicKey: grant.serverPublicKey } : {}),
          selectOnConnect: false,
        });
      },
    });
  }

  /**
   * Routes an approval or user-input response for a remote thread strictly to
   * its execution host. Never falls back to `viaEnvironmentId` or the active
   * environment when the execution host is not directly paired, because C-Gear
   * has no peer-link request-response relay protocol.
   */
  async respondToRemoteRuntimeRequest(
    target: RemoteThreadTarget,
    input: RemoteRuntimeRequestResponse,
  ): Promise<CommandReceipt> {
    const route = this.resolveRemoteThreadRoute(target);
    if (route.executionEnvironmentId === null) {
      throw new RemoteThreadRoutingError(
        route.reason,
        `Cannot route request response for remote thread "${target.remoteThreadId}" (${route.reason}).`,
        route,
      );
    }

    const executionConnection = this.connections.get(route.executionEnvironmentId);
    if (executionConnection === undefined) {
      throw new RemoteThreadRoutingError(
        "execution_host_not_paired",
        `Cannot respond to remote thread "${target.remoteThreadId}" because execution host "${route.executionEnvironmentId}" is not directly paired and peer-link approval relay is unavailable.`,
        route,
      );
    }

    const descriptor = executionConnection.store.descriptor();
    if (
      executionConnection.saved.environmentId !== route.executionEnvironmentId ||
      (descriptor !== null && descriptor.environmentId !== route.executionEnvironmentId)
    ) {
      throw new RemoteThreadRoutingError(
        "environment_mismatch",
        `Direct connection for "${route.executionEnvironmentId}" reported a mismatched environmentId.`,
        route,
      );
    }

    const viaConnection = this.connections.get(target.viaEnvironmentId);
    const directDetail = executionConnection.store.getThreadDetail(target.remoteThreadId);
    const peerDetail = viaConnection?.store.getPeerThreadDetail(
      target.linkId,
      target.remoteThreadId,
    );
    const cachedRequest =
      directDetail?.pendingRequests.find((req) => req.id === input.requestId) ??
      peerDetail?.pendingRequests.find((req) => req.id === input.requestId);
    if (cachedRequest !== undefined) {
      if (cachedRequest.threadId !== target.remoteThreadId) {
        throw new RemoteThreadRoutingError(
          "request_thread_mismatch",
          `Request "${input.requestId}" belongs to thread "${cachedRequest.threadId}", not "${target.remoteThreadId}".`,
          route,
        );
      }
      if (cachedRequest.status !== "pending") {
        throw new RemoteThreadRoutingError(
          "request_not_pending",
          `Request "${input.requestId}" is already "${cachedRequest.status}".`,
          route,
        );
      }
    }

    const command: OrchestrationCommandInput = {
      type: "runtimeRequestRespond",
      threadId: target.remoteThreadId,
      requestId: input.requestId,
      answeredBy: input.answeredBy,
    };
    if (input.commandId !== undefined) command.commandId = input.commandId;
    if (input.decision !== undefined) command.decision = input.decision;
    if (input.feedback !== undefined) command.feedback = input.feedback;
    if (input.answers !== undefined) command.answers = input.answers;
    return this.dispatchCommand(route.executionEnvironmentId, command);
  }

  /**
   * Ref-counted side-thread stream subscription (for right-sidebar subagent
   * panes). Returns an idempotent disposer that decrements the refcount.
   */
  subscribeSideThread(
    environmentId: EnvironmentId,
    threadId: ThreadId,
    afterSeq?: number,
  ): () => void {
    const connection = this.connections.get(environmentId);
    if (connection === undefined) return () => {};
    connection.supervisor.subscribeSideThread(threadId, afterSeq);
    let disposed = false;
    return () => {
      if (disposed) return;
      disposed = true;
      connection.supervisor.unsubscribeSideThread(threadId);
    };
  }

  async fetchThreadShell(environmentId: EnvironmentId, threadId: ThreadId, signal?: AbortSignal) {
    const connection = this.requireConnection(environmentId);
    return fetchThreadShellHttp(
      connection.supervisor.baseUrl,
      connection.saved.token,
      threadId,
      signal,
    );
  }

  async previewHandoff(
    environmentId: EnvironmentId,
    threadId: ThreadId,
    request: HandoffPreviewRequest,
    signal?: AbortSignal,
  ): Promise<HandoffPreviewResponse> {
    const connection = this.requireConnection(environmentId);
    return previewThreadHandoffHttp(
      connection.supervisor.baseUrl,
      connection.saved.token,
      threadId,
      request,
      signal,
    );
  }

  async startHandoff(
    environmentId: EnvironmentId,
    threadId: ThreadId,
    request: StartHandoffRequest,
  ): Promise<ThreadHandoffRecord> {
    const connection = this.requireConnection(environmentId);
    return startThreadHandoffHttp(
      connection.supervisor.baseUrl,
      connection.saved.token,
      threadId,
      request,
    );
  }

  async cancelHandoff(
    environmentId: EnvironmentId,
    threadId: ThreadId,
    handoffId: HandoffId,
  ): Promise<ThreadHandoffRecord> {
    const connection = this.requireConnection(environmentId);
    return cancelThreadHandoffHttp(
      connection.supervisor.baseUrl,
      connection.saved.token,
      threadId,
      handoffId,
    );
  }

  async adoptHandoff(
    environmentId: EnvironmentId,
    threadId: ThreadId,
    linkId: PeerLinkId,
  ): Promise<ThreadShell> {
    const connection = this.requireConnection(environmentId);
    const updated = await adoptThreadHandoffHttp(
      connection.supervisor.baseUrl,
      connection.saved.token,
      threadId,
      linkId,
    );
    if (this.connections.get(environmentId) === connection) {
      connection.store.reconcileThreadShell(updated);
    }
    return updated;
  }

  // --- Phase 5 settings, MCP, scheduler, access, and provider refresh ------

  async fetchAdvertisedEndpoints(
    environmentId: EnvironmentId,
  ): Promise<AdvertisedEndpointsResponse> {
    const connection = this.requireConnection(environmentId);
    const active = connection.store.activeRoute();
    const response = await fetchAdvertisedEndpointsHttp(
      connection.supervisor.baseUrl,
      connection.saved.token,
    );
    if (active && Array.isArray(response.endpoints)) {
      await this.updateRoutes(environmentId, saved => {
        if (connection.store.activeRoute()?.url !== active.url) return saved.routes;
        const allowHttp = !!saved.serverPublicKey || (active.url.startsWith("http:") &&
          (active.kind === "lan" || active.kind === "public" || active.kind === "vpn"));
        return mergeLearnedRoutes(saved.routes, response.endpoints, allowHttp, saved.ignoredRouteUrls);
      }, connection);
    }
    return response;
  }

  async fetchServerUpdateChannel(
    environmentId: EnvironmentId,
  ): Promise<ServerUpdateChannelResponse> {
    const connection = this.requireConnection(environmentId);
    return fetchServerUpdateChannelHttp(
      connection.supervisor.baseUrl,
      connection.saved.token,
    );
  }

  async fetchServerUpdateStatus(
    environmentId: EnvironmentId,
    channel?: UpdateChannel,
  ): Promise<ServerUpdateStatus> {
    const connection = this.requireConnection(environmentId);
    return fetchServerUpdateStatusHttp(
      connection.supervisor.baseUrl,
      connection.saved.token,
      channel,
    );
  }

  async setServerUpdateChannel(
    environmentId: EnvironmentId,
    channel: UpdateChannel,
  ): Promise<ServerUpdateChannelResponse> {
    const connection = this.requireConnection(environmentId);
    return setServerUpdateChannelHttp(
      connection.supervisor.baseUrl,
      connection.saved.token,
      channel,
    );
  }

  async triggerServerUpdate(
    environmentId: EnvironmentId,
    body?: ServerUpdateRequest,
  ): Promise<ServerUpdateResponse> {
    const connection = this.requireConnection(environmentId);
    return triggerServerUpdateHttp(
      connection.supervisor.baseUrl,
      connection.saved.token,
      body,
    );
  }

  async getServerSettings(environmentId: EnvironmentId): Promise<ServerSettings> {
    const connection = this.requireConnection(environmentId);
    return fetchServerSettingsHttp(
      connection.supervisor.baseUrl,
      connection.saved.token,
    );
  }

  async fetchUsageSummary(
    environmentId: EnvironmentId,
    query?: UsageSummaryQuery,
  ): Promise<UsageSummaryResponse> {
    const connection = this.requireConnection(environmentId);
    return fetchUsageSummaryHttp(
      connection.supervisor.baseUrl,
      connection.saved.token,
      query,
    );
  }

  async getHostResources(
    environmentId: EnvironmentId,
    options?: { signal?: AbortSignal },
  ): Promise<HostResourcesResponse> {
    const connection = this.requireConnection(environmentId);
    return fetchHostResourcesHttp(
      connection.supervisor.baseUrl,
      connection.saved.token,
      options,
    );
  }

  async getStorageSummary(
    environmentId: EnvironmentId,
    signal?: AbortSignal,
  ): Promise<StorageSummaryResponse> {
    const connection = this.requireConnection(environmentId);
    return getStorageSummaryHttp(
      connection.supervisor.baseUrl,
      connection.saved.token,
      signal,
    );
  }

  async runStorageCleanup(
    environmentId: EnvironmentId,
    request: StorageCleanupRequest,
  ): Promise<StorageCleanupReport> {
    const connection = this.requireConnection(environmentId);
    return runStorageCleanupHttp(
      connection.supervisor.baseUrl,
      connection.saved.token,
      request,
    );
  }

  async saveServerSettings(
    environmentId: EnvironmentId,
    settings: ServerSettings,
  ): Promise<ServerSettings> {
    const connection = this.requireConnection(environmentId);
    return updateServerSettingsHttp(
      connection.supervisor.baseUrl,
      connection.saved.token,
      settings,
    );
  }

  async listWorkerPresets(environmentId: EnvironmentId): Promise<WorkerPreset[]> {
    const connection = this.requireConnection(environmentId);
    return fetchWorkerPresetsHttp(
      connection.supervisor.baseUrl,
      connection.saved.token,
    );
  }

  async createWorkerPreset(
    environmentId: EnvironmentId,
    body: WorkerPresetInput,
  ): Promise<WorkerPreset> {
    const connection = this.requireConnection(environmentId);
    return createWorkerPresetHttp(
      connection.supervisor.baseUrl,
      connection.saved.token,
      body,
    );
  }

  async updateWorkerPreset(
    environmentId: EnvironmentId,
    id: string,
    body: WorkerPresetInput,
  ): Promise<WorkerPreset> {
    const connection = this.requireConnection(environmentId);
    return updateWorkerPresetHttp(
      connection.supervisor.baseUrl,
      connection.saved.token,
      id,
      body,
    );
  }

  async deleteWorkerPreset(environmentId: EnvironmentId, id: string): Promise<void> {
    const connection = this.requireConnection(environmentId);
    await deleteWorkerPresetHttp(
      connection.supervisor.baseUrl,
      connection.saved.token,
      id,
    );
  }

  async listMcpServers(environmentId: EnvironmentId): Promise<McpServerConfig[]> {
    const connection = this.requireConnection(environmentId);
    return fetchMcpServersHttp(
      connection.supervisor.baseUrl,
      connection.saved.token,
    );
  }

  async createMcpServer(
    environmentId: EnvironmentId,
    body: McpServerCreateRequest,
  ): Promise<McpServerConfig> {
    const connection = this.requireConnection(environmentId);
    return createMcpServerHttp(
      connection.supervisor.baseUrl,
      connection.saved.token,
      body,
    );
  }

  async updateMcpServer(
    environmentId: EnvironmentId,
    id: string,
    body: McpServerUpdateRequest,
  ): Promise<McpServerConfig> {
    const connection = this.requireConnection(environmentId);
    return updateMcpServerHttp(
      connection.supervisor.baseUrl,
      connection.saved.token,
      id,
      body,
    );
  }

  async deleteMcpServer(environmentId: EnvironmentId, id: string): Promise<{ ok: boolean }> {
    const connection = this.requireConnection(environmentId);
    return deleteMcpServerHttp(
      connection.supervisor.baseUrl,
      connection.saved.token,
      id,
    );
  }

  async probeMcpServer(
    environmentId: EnvironmentId,
    id: string,
  ): Promise<McpServerProbeResult> {
    const connection = this.requireConnection(environmentId);
    return probeMcpServerHttp(
      connection.supervisor.baseUrl,
      connection.saved.token,
      id,
    );
  }

  async listScheduledTasks(environmentId: EnvironmentId): Promise<ScheduledTaskRecord[]> {
    const connection = this.requireConnection(environmentId);
    return fetchScheduledTasksHttp(
      connection.supervisor.baseUrl,
      connection.saved.token,
    );
  }

  async createScheduledTask(
    environmentId: EnvironmentId,
    body: ScheduledTaskCreateRequest,
  ): Promise<ScheduledTaskRecord> {
    const connection = this.requireConnection(environmentId);
    return createScheduledTaskHttp(
      connection.supervisor.baseUrl,
      connection.saved.token,
      body,
    );
  }

  async updateScheduledTask(
    environmentId: EnvironmentId,
    id: string,
    body: ScheduledTaskUpdateRequest,
  ): Promise<ScheduledTaskRecord> {
    const connection = this.requireConnection(environmentId);
    return updateScheduledTaskHttp(
      connection.supervisor.baseUrl,
      connection.saved.token,
      id,
      body,
    );
  }

  async deleteScheduledTask(
    environmentId: EnvironmentId,
    id: string,
  ): Promise<{ ok: boolean }> {
    const connection = this.requireConnection(environmentId);
    return deleteScheduledTaskHttp(
      connection.supervisor.baseUrl,
      connection.saved.token,
      id,
    );
  }

  async runScheduledTaskNow(
    environmentId: EnvironmentId,
    id: string,
  ): Promise<RunScheduledTaskResponse> {
    const connection = this.requireConnection(environmentId);
    return runScheduledTaskNowHttp(
      connection.supervisor.baseUrl,
      connection.saved.token,
      id,
    );
  }

  async listAuthorizedSessions(
    environmentId: EnvironmentId,
    options?: { includeRevoked?: boolean },
  ): Promise<AuthorizedSessionInfo[]> {
    const connection = this.requireConnection(environmentId);
    const baseUrl = connection.supervisor.baseUrl;
    // Session diagnostics can run while WS is down. Verify the destination
    // before sending credentials to a saved address after disconnection.
    if (connection.store.connectionState() !== "connected") {
      const descriptor = await fetchEnvironmentDescriptor(baseUrl);
      if (descriptor.environmentId !== environmentId) {
        throw new EnvironmentIdentityMismatchError(environmentId, descriptor.environmentId);
      }
      const error = checkProtocolVersion(descriptor);
      if (error !== null) throw error;
      // Route edits retain the connection object. Re-read baseUrl to restore
      // the pin for the verified origin just before the authenticated request.
      if (
        this.connections.get(environmentId) !== connection ||
        !connection.saved.routes.some(route => route.url === baseUrl) ||
        connection.supervisor.baseUrl !== baseUrl
      ) {
        throw new Error("Connection changed during session check.");
      }
    }
    return fetchAuthorizedSessionsHttp(baseUrl, connection.saved.token, options);
  }

  async purgeRevokedSessions(environmentId: EnvironmentId): Promise<{ deletedCount: number }> {
    const connection = this.requireConnection(environmentId);
    return purgeRevokedSessionsHttp(
      connection.supervisor.baseUrl,
      connection.saved.token,
    );
  }

  async revokeAuthorizedSession(
    environmentId: EnvironmentId,
    sessionId: SessionId,
  ): Promise<{ ok: boolean }> {
    const connection = this.requireConnection(environmentId);
    const result = await revokeAuthorizedSessionHttp(
      connection.supervisor.baseUrl,
      connection.saved.token,
      sessionId,
    );
    if (result.ok && sessionId === connection.saved.sessionId) {
      await this.clearEnvironmentCredential(environmentId, sessionId);
    }
    return result;
  }

  async createPairingInvite(
    environmentId: EnvironmentId,
    body?: CreateInviteRequest,
  ): Promise<CreateInviteResponse> {
    const connection = this.requireConnection(environmentId);
    return createPairingInviteHttp(
      connection.supervisor.baseUrl,
      connection.saved.token,
      body,
    );
  }

  async refreshProvider(
    environmentId: EnvironmentId,
    instanceId: ProviderInstanceId,
  ): Promise<ProviderInstanceDescriptor> {
    const connection = this.requireConnection(environmentId);
    const epoch = this.environmentStateEpoch.get(environmentId) ?? 0;
    const instanceKey = modelCatalogKey(environmentId, instanceId);
    const requestSeq = ++this.catalogRequestSeq;
    this.latestInstanceRequestSeq.set(instanceKey, requestSeq);

    const previousStatus =
      this.modelCatalogStatuses()[instanceKey] ?? IDLE_MODEL_CATALOG_STATUS;
    const hasExisting =
      previousStatus.updatedAt !== null ||
      this.getProviderModels(environmentId, instanceId).length > 0;
    this.setModelCatalogStatus(instanceKey, {
      phase: "loading",
      refreshing: hasExisting,
      error: null,
      updatedAt: previousStatus.updatedAt,
    });

    let rawDescriptor: ProviderInstanceDescriptor;
    try {
      rawDescriptor = await refreshProviderDescriptorHttp(
        connection.supervisor.baseUrl,
        connection.saved.token,
        instanceId,
      );
      if (rawDescriptor.instanceId !== instanceId) {
        throw new Error(
          `Provider refresh returned mismatched instance "${rawDescriptor.instanceId}" for "${instanceId}".`,
        );
      }
    } catch (error) {
      if (
        this.connections.get(environmentId) === connection &&
        (this.environmentStateEpoch.get(environmentId) ?? 0) === epoch &&
        this.latestInstanceRequestSeq.get(instanceKey) === requestSeq &&
        requestSeq >= (this.latestProvidersAppliedSeq.get(environmentId) ?? 0)
      ) {
        const latestStatus = this.modelCatalogStatuses()[instanceKey] ?? previousStatus;
        this.setModelCatalogStatus(instanceKey, {
          phase: "error",
          refreshing: false,
          error: errorMessageOf(error),
          updatedAt: latestStatus.updatedAt,
        });
      }
      throw error;
    }

    const descriptor = cloneProviderDescriptor(rawDescriptor);
    if (
      this.connections.get(environmentId) === connection &&
      (this.environmentStateEpoch.get(environmentId) ?? 0) === epoch &&
      this.latestInstanceRequestSeq.get(instanceKey) === requestSeq &&
      requestSeq >= (this.latestProvidersAppliedSeq.get(environmentId) ?? 0)
    ) {
      this.latestInstanceAppliedSeq.set(instanceKey, requestSeq);
      const now = new Date().toISOString();
      batch(() => {
        connection.store.upsertProvider(descriptor);
        this.setModelCatalogStatus(instanceKey, {
          phase: "ready",
          refreshing: false,
          error: null,
          updatedAt: now,
        });
      });
    }
    return cloneProviderDescriptor(descriptor);
  }

  // --- thread actions ------------------------------------------------------

  async updateThreadGoal(
    environmentId: EnvironmentId,
    threadId: ThreadId,
    action: ThreadGoalAction,
  ): Promise<CommandReceipt> {
    return this.dispatchCommand(environmentId, {
      type: "threadGoalUpdate",
      threadId,
      action,
    });
  }

  async compactThread(
    environmentId: EnvironmentId,
    threadId: ThreadId,
    summary?: string,
  ): Promise<CommandReceipt> {
    const command: OrchestrationCommandInput = { type: "threadCompact", threadId };
    if (summary !== undefined) command.summary = summary;
    return this.dispatchCommand(environmentId, command);
  }

  async cancelUsageLimitRecovery(
    environmentId: EnvironmentId,
    threadId: ThreadId,
  ): Promise<CancelUsageLimitRecoveryResponse> {
    const connection = this.requireConnection(environmentId);
    return cancelUsageLimitRecoveryHttp(
      connection.supervisor.baseUrl,
      connection.saved.token,
      threadId,
    );
  }

  async retryUsageLimitRecoveryNow(
    environmentId: EnvironmentId,
    threadId: ThreadId,
  ): Promise<CommandReceipt> {
    const connection = this.requireConnection(environmentId);
    return retryUsageLimitRecoveryNowHttp(
      connection.supervisor.baseUrl,
      connection.saved.token,
      threadId,
    );
  }

  async renameThread(
    environmentId: EnvironmentId,
    threadId: ThreadId,
    title: string,
  ): Promise<CommandReceipt> {
    return this.dispatchCommand(environmentId, {
      type: "threadUpdate",
      threadId,
      title,
    });
  }

  async togglePinThread(
    environmentId: EnvironmentId,
    threadId: ThreadId,
    pinned: boolean,
  ): Promise<CommandReceipt> {
    return this.dispatchCommand(environmentId, {
      type: "threadUpdate",
      threadId,
      pinned,
    });
  }

  async resumeQueue(
    environmentId: EnvironmentId,
    threadId: ThreadId,
  ): Promise<CommandReceipt> {
    return this.dispatchCommand(environmentId, {
      type: "queueResume",
      threadId,
    });
  }

  async startQueuedRun(
    environmentId: EnvironmentId,
    threadId: ThreadId,
    runId: RunId,
  ): Promise<CommandReceipt> {
    return this.dispatchCommand(environmentId, {
      type: "runStartQueued",
      threadId,
      runId,
    });
  }

  async promoteQueuedRunToSteer(
    environmentId: EnvironmentId,
    threadId: ThreadId,
    runId: RunId,
  ): Promise<CommandReceipt> {
    return this.dispatchCommand(environmentId, {
      type: "runPromoteQueuedToSteer",
      threadId,
      runId,
    });
  }

  async editQueuedRun(
    environmentId: EnvironmentId,
    threadId: ThreadId,
    runId: RunId,
    text: string,
    attachments?: ChatAttachment[],
    modelSelection?: ModelSelection,
  ): Promise<CommandReceipt> {
    const command: OrchestrationCommandInput = {
      type: "runEditQueued",
      threadId,
      runId,
      text,
    };
    if (attachments !== undefined) command.attachments = attachments;
    if (modelSelection !== undefined) command.modelSelection = modelSelection;
    return this.dispatchCommand(environmentId, command);
  }

  async reorderQueuedRuns(
    environmentId: EnvironmentId,
    threadId: ThreadId,
    runIds: RunId[],
  ): Promise<CommandReceipt> {
    return this.dispatchCommand(environmentId, {
      type: "runReorderQueued",
      threadId,
      runIds,
    });
  }

  async loadEarlierThreadItems(
    environmentId: EnvironmentId,
    threadId: ThreadId,
    limit?: number,
    untilItemId?: string,
  ): Promise<ThreadItemsPage | null> {
    const connection = this.requireConnection(environmentId);
    const detail = connection.store.getThreadDetail(threadId);
    if (detail === null || detail.hasEarlierItems !== true) {
      return null;
    }
    const beforeItemId = detail.earliestLoadedItemId ?? detail.items[0]?.id;
    const options: { beforeItemId?: string; untilItemId?: string; limit?: number } = {};
    if (beforeItemId !== undefined) options.beforeItemId = beforeItemId;
    if (untilItemId !== undefined) options.untilItemId = untilItemId;
    if (limit !== undefined) options.limit = limit;
    const page = await fetchThreadItemsPageHttp(
      connection.supervisor.baseUrl,
      connection.saved.token,
      threadId,
      options,
    );
    if (this.connections.get(environmentId) === connection) {
      connection.store.prependEarlierItems(threadId, page);
    }
    return page;
  }

  async loadThreadTurnItem(
    environmentId: EnvironmentId,
    threadId: ThreadId,
    itemId: TurnItemId,
  ): Promise<TurnItem> {
    const key = `${environmentId}\0${threadId}\0${itemId}`;
    const existing = this.inflightTurnItems.get(key);
    if (existing !== undefined) return existing;

    const connection = this.requireConnection(environmentId);
    const request = fetchThreadTurnItemHttp(
      connection.supervisor.baseUrl,
      connection.saved.token,
      threadId,
      itemId,
    )
      .then((item) => {
        if (this.connections.get(environmentId) === connection) {
          connection.store.replaceTurnItem(threadId, item);
        }
        return item;
      })
      .finally(() => {
        if (this.inflightTurnItems.get(key) === request) {
          this.inflightTurnItems.delete(key);
        }
      });

    this.inflightTurnItems.set(key, request);
    return request;
  }

  async mergeForkThread(
    environmentId: EnvironmentId,
    forkThreadId: ThreadId,
    targetThreadId?: ThreadId,
    summary?: string,
    sourcePoint?: { sourceRunId?: RunId; sourceItemId?: TurnItemId },
  ): Promise<CommandReceipt> {
    const command: OrchestrationCommandInput = {
      type: "threadMergeFork",
      forkThreadId,
    };
    if (targetThreadId !== undefined) command.targetThreadId = targetThreadId;
    if (summary !== undefined) command.summary = summary;
    if (sourcePoint?.sourceRunId !== undefined) {
      command.sourceRunId = sourcePoint.sourceRunId;
    }
    if (sourcePoint?.sourceItemId !== undefined) {
      command.sourceItemId = sourcePoint.sourceItemId;
    }
    return this.dispatchCommand(environmentId, command);
  }

  async updateDelegatedTaskWakePolicy(
    environmentId: EnvironmentId,
    parentThreadId: ThreadId,
    taskId: DelegatedTaskId,
    wakePolicy: DelegatedWakePolicy,
  ): Promise<CommandReceipt> {
    return this.dispatchCommand(environmentId, {
      type: "delegatedTaskUpdateWakePolicy",
      parentThreadId,
      taskId,
      wakePolicy,
    });
  }

  async disposeDelegatedTaskNotification(
    environmentId: EnvironmentId,
    parentThreadId: ThreadId,
    taskId: DelegatedTaskId,
  ): Promise<CommandReceipt> {
    return this.dispatchCommand(environmentId, {
      type: "delegatedTaskDisposeNotification",
      parentThreadId,
      taskId,
    });
  }

  async snoozeThread(
    environmentId: EnvironmentId,
    threadId: ThreadId,
    until: IsoDateTime,
  ): Promise<CommandReceipt> {
    return this.dispatchCommand(environmentId, {
      type: "threadSnooze",
      threadId,
      until,
    });
  }

  async unsnoozeThread(
    environmentId: EnvironmentId,
    threadId: ThreadId,
  ): Promise<CommandReceipt> {
    return this.dispatchCommand(environmentId, {
      type: "threadUnsnooze",
      threadId,
    });
  }

  async visitThread(
    environmentId: EnvironmentId,
    threadId: ThreadId,
  ): Promise<CommandReceipt> {
    return this.dispatchCommand(environmentId, {
      type: "threadVisit",
      threadId,
    });
  }

  /** Report a visit when opening a thread that is unread on the server. */
  private visitThreadIfUnread(environmentId: EnvironmentId, threadId: ThreadId): void {
    const thread = this.connections
      .get(environmentId)
      ?.store.threads()
      .find((entry) => entry.id === threadId);
    if (thread === undefined || !isThreadUnreadEffective(thread, false)) return;
    void this.visitThread(environmentId, threadId).catch(() => {});
  }

  /**
   * Report a visit for new activity in the open thread. Streaming output can
   * update the shell many times a second, so updates within the delay share one
   * report, and the report is skipped if the thread was left or already visited.
   */
  private scheduleActiveThreadVisit(environmentId: EnvironmentId, threadId: ThreadId): void {
    const key = `${environmentId}\u0000${threadId}`;
    if (this.pendingThreadVisits.has(key)) return;
    this.pendingThreadVisits.add(key);
    setTimeout(() => {
      const store = this.connections.get(environmentId)?.store;
      const thread = store?.threads().find((entry) => entry.id === threadId);
      if (
        store === undefined ||
        thread === undefined ||
        this.activeEnvironmentId() !== environmentId ||
        store.activeThreadId() !== threadId ||
        thread.unreadOverride === true ||
        !hasUnseenThreadActivity(thread)
      ) {
        this.pendingThreadVisits.delete(key);
        return;
      }
      void this.visitThread(environmentId, threadId)
        .catch(() => {})
        .finally(() => this.pendingThreadVisits.delete(key));
    }, ACTIVE_THREAD_VISIT_DELAY_MS);
  }

  async markThreadUnread(
    environmentId: EnvironmentId,
    threadId: ThreadId,
  ): Promise<CommandReceipt> {
    return this.dispatchCommand(environmentId, {
      type: "threadMarkUnread",
      threadId,
    });
  }

  async setThreadTags(
    environmentId: EnvironmentId,
    threadId: ThreadId,
    tags: string[],
  ): Promise<CommandReceipt> {
    return this.dispatchCommand(environmentId, {
      type: "threadTagSet",
      threadId,
      tags,
    });
  }

  async setThreadGroup(
    environmentId: EnvironmentId,
    threadId: ThreadId,
    group: ThreadGroup | null,
    expectedGroupId?: string,
  ): Promise<CommandReceipt> {
    const command: OrchestrationCommandInput = {
      type: "threadGroupSet",
      threadId,
      group,
    };
    if (expectedGroupId !== undefined) {
      command.expectedGroupId = expectedGroupId;
    }
    return this.dispatchCommand(environmentId, command);
  }

  async forceStopThread(
    environmentId: EnvironmentId,
    threadId: ThreadId,
    runId?: RunId,
  ): Promise<CommandReceipt> {
    const command: OrchestrationCommandInput = {
      type: "threadForceStop",
      threadId,
    };
    if (runId !== undefined) {
      command.runId = runId;
    }
    return this.dispatchCommand(environmentId, command);
  }

  async dismissUserInput(
    environmentId: EnvironmentId,
    threadId: ThreadId,
    requestId: RequestId,
  ): Promise<CommandReceipt> {
    return this.dispatchCommand(environmentId, {
      type: "threadUserInputDismiss",
      threadId,
      requestId,
    });
  }

  async deleteThread(
    environmentId: EnvironmentId,
    threadId: ThreadId,
    options?: { onlyIfUnused?: boolean },
  ): Promise<CommandReceipt> {
    const command: OrchestrationCommandInput = {
      type: "threadDelete",
      threadId,
    };
    if (options?.onlyIfUnused !== undefined) {
      command.onlyIfUnused = options.onlyIfUnused;
    }
    return this.dispatchCommand(environmentId, command);
  }

  async forkThread(
    environmentId: EnvironmentId,
    sourceThreadId: ThreadId,
    options?: ForkThreadOptions,
  ): Promise<ThreadId> {
    const connection = this.requireConnection(environmentId);
    const newThreadId = crypto.randomUUID();
    const command: OrchestrationCommandInput = {
      type: "threadFork",
      sourceThreadId,
      newThreadId,
    };
    if (options?.upToRunId !== undefined) command.upToRunId = options.upToRunId;
    if (options?.title !== undefined) command.title = options.title;
    if (options?.workspaceMode !== undefined) {
      command.workspaceMode = options.workspaceMode;
    }
    if (options?.workspaceBackend !== undefined) {
      command.workspaceBackend = options.workspaceBackend;
    }
    if (options?.sideChat !== undefined) {
      command.sideChat = options.sideChat;
    }
    const receipt = await this.dispatchCommand(environmentId, command);
    if (receipt.status !== "accepted") {
      throw new Error(receipt.error ?? "The server rejected the fork command.");
    }
    const forked = connection.store.threads().find((thread) => thread.id === newThreadId);
    const source = connection.store.threads().find((thread) => thread.id === sourceThreadId);
    const projectId = forked?.projectId ?? source?.projectId ?? this.activeProjectId();
    this.selectEnvironmentProjectThread(environmentId, projectId, newThreadId);
    return newThreadId;
  }

  // --- accessors -----------------------------------------------------------

  /**
   * Returns live connections for every paired environment, in saved order.
   * Reads the reactive environment list and connection revision so callers in
   * a reactive scope re-run when environments are paired, updated, or removed.
   */
  allEnvironmentEntries(): EnvironmentConnection[] {
    const savedEnvironments = this.environments();
    this.connectionsRevision();
    const entries: EnvironmentConnection[] = [];
    for (const saved of savedEnvironments) {
      const connection = this.connections.get(saved.environmentId);
      if (connection !== undefined) entries.push(connection);
    }
    return entries;
  }

  hasSessionScope(environmentId: EnvironmentId | null, scope: AuthScope): boolean {
    this.connectionsRevision();
    if (environmentId === null) return false;
    return this.connections.get(environmentId)?.store.sessionScopes().includes(scope) ?? false;
  }

  getStore(environmentId: EnvironmentId): EnvironmentStore | null {
    return this.connections.get(environmentId)?.store ?? null;
  }

  getConnection(environmentId: EnvironmentId): EnvironmentConnection | null {
    return this.connections.get(environmentId) ?? null;
  }

  async uploadAttachment(
    environmentId: EnvironmentId,
    input: UploadAttachmentInput,
  ): Promise<ChatAttachment> {
    const connection = this.requireConnection(environmentId);
    return uploadAttachmentHttp(
      connection.supervisor.baseUrl,
      connection.saved.token,
      input,
    );
  }

  async verifyAttachment(environmentId: EnvironmentId, attachmentId: string): Promise<AttachmentVerification> {
    const connection = this.connections.get(environmentId);
    if (!connection) return "unknown";
    const result = await verifyAttachmentHttp(
      connection.supervisor.baseUrl, connection.saved.token, attachmentId,
    );
    return connection === this.connections.get(environmentId) ? result : "unknown";
  }

  async fetchAttachmentBytes(
    environmentId: EnvironmentId,
    attachmentId: string,
    signal?: AbortSignal,
  ): Promise<AttachmentBytesResult> {
    const connection = this.requireConnection(environmentId);
    return fetchAttachmentBytesHttp(
      connection.supervisor.baseUrl,
      connection.saved.token,
      attachmentId,
      signal,
    );
  }

  async fetchWorkspaceRawFileBytes(
    environmentId: EnvironmentId,
    threadId: ThreadId,
    filePath: string,
    signal?: AbortSignal,
  ): Promise<AttachmentBytesResult> {
    const connection = this.requireConnection(environmentId);
    return fetchWorkspaceRawFileBytesHttp(
      connection.supervisor.baseUrl,
      connection.saved.token,
      threadId,
      filePath,
      signal,
    );
  }

  attachmentUrl(environmentId: EnvironmentId, attachmentId: string): string | null {
    const connection = this.connections.get(environmentId);
    if (connection === undefined || attachmentId.trim() === "") return null;
    return buildAttachmentUrl(
      connection.supervisor.baseUrl,
      connection.saved.token,
      attachmentId,
    );
  }

  workspaceRawFileUrl(
    environmentId: EnvironmentId,
    threadId: ThreadId,
    filePath: string,
  ): string | null {
    const connection = this.connections.get(environmentId);
    if (connection === undefined || threadId.trim() === "" || filePath.trim() === "") return null;
    return buildWorkspaceRawFileUrl(
      connection.supervisor.baseUrl,
      connection.saved.token,
      threadId,
      filePath,
    );
  }

  isThreadUnread(environmentId: EnvironmentId, threadId: ThreadId): boolean {
    return this.connections.get(environmentId)?.store.isThreadUnread(threadId) ?? false;
  }

  getTopicByLeadThreadId(environmentId: EnvironmentId, threadId: ThreadId): TopicShell | null {
    return this.connections.get(environmentId)?.store.getTopicByLeadThreadId(threadId) ?? null;
  }

  getTopicForThread(environmentId: EnvironmentId, threadId: ThreadId): TopicShell | null {
    const store = this.connections.get(environmentId)?.store;
    if (store === undefined) return null;
    const asLead = store.getTopicByLeadThreadId(threadId);
    if (asLead !== null) return asLead;
    const thread = store.threads().find((t) => t.id === threadId);
    if (thread === undefined) return null;
    if (thread.attachedTopicId !== undefined) {
      const attached = store.topics().find((topic) => topic.id === thread.attachedTopicId);
      if (attached !== undefined) return attached;
    }
    const parentId = thread.lineage.parentThreadId;
    if (parentId !== undefined && parentId !== null) {
      return store.getTopicByLeadThreadId(parentId);
    }
    return null;
  }

  getActiveTopic(): { environmentId: EnvironmentId; topic: TopicShell } | null {
    const ctx = this.getActiveTopicContext();
    if (ctx === null) return null;
    return { environmentId: ctx.environmentId, topic: ctx.topic };
  }

  getActiveTopicContext(): {
    environmentId: EnvironmentId;
    topic: TopicShell;
    activeThread: ThreadShell;
    isViewingWorker: boolean;
  } | null {
    const envId = this.activeEnvironmentId();
    if (envId === null) return null;
    const store = this.connections.get(envId)?.store;
    if (store === undefined) return null;
    const threadId = store.activeThreadId();
    if (threadId === null) return null;
    const activeThread = store.threads().find((t) => t.id === threadId);
    if (activeThread === undefined) return null;
    const topic = this.getTopicForThread(envId, threadId);
    if (topic === null) return null;
    return {
      environmentId: envId,
      topic,
      activeThread,
      isViewingWorker: threadId !== topic.leadThreadId,
    };
  }

  /** O(1) lookup for pending attention items belonging to a Topic. */
  pendingAttentionByTopicKey(
    environmentId: EnvironmentId,
    topicId: TopicId,
  ): readonly PendingAttentionEntry[] {
    return (
      this.pendingAttentionIndex().byTopicKey.get(
        pendingAttentionTopicKey(environmentId, topicId),
      ) ?? EMPTY_PENDING_ATTENTION
    );
  }

  /** O(1) lookup for pending attention items belonging to a Thread. */
  pendingAttentionByThreadKey(
    environmentId: EnvironmentId,
    threadId: ThreadId,
  ): readonly PendingAttentionEntry[] {
    return (
      this.pendingAttentionIndex().byThreadKey.get(
        pendingAttentionThreadKey(environmentId, threadId),
      ) ?? EMPTY_PENDING_ATTENTION
    );
  }

  getAllPendingAttention(): PendingAttentionEntry[] {
    const all = this.pendingAttentionIndex().all;
    return all.length === 0 ? [] : all.slice();
  }

  getTopicPendingAttention(
    environmentId: EnvironmentId,
    topicId: TopicId,
  ): PendingAttentionEntry[] {
    const bucket = this.pendingAttentionByTopicKey(environmentId, topicId);
    return bucket.length === 0 ? [] : bucket.slice();
  }

  async listTopics(environmentId: EnvironmentId): Promise<TopicShell[]> {
    const connection = this.requireConnection(environmentId);
    const topics = await listTopicsHttp(
      connection.supervisor.baseUrl,
      connection.saved.token,
      { includeArchived: true },
    );
    connection.store.reconcileTopics(topics);
    return connection.store.topics();
  }

  async promoteCandidate(
    environmentId: EnvironmentId,
    groupId: string,
    winnerTaskId: DelegatedTaskId,
  ): Promise<CandidateGroup> {
    const connection = this.requireConnection(environmentId);
    const group = await promoteCandidateHttp(
      connection.supervisor.baseUrl,
      connection.saved.token,
      groupId,
      winnerTaskId,
    );
    const detail = connection.store.getTopicDetail(group.topicId);
    if (detail?.candidateGroups) {
      connection.store.setTopicDetail({
        ...detail,
        candidateGroups: detail.candidateGroups.map((g) => g.groupId === groupId ? group : g),
      });
    }
    return group;
  }

  async fetchTopicDetail(environmentId: EnvironmentId, topicId: TopicId): Promise<TopicDetail> {
    const connection = this.requireConnection(environmentId);
    const detail = await getTopicDetailHttp(
      connection.supervisor.baseUrl,
      connection.saved.token,
      topicId,
    );
    const applied = connection.store.setTopicDetail(detail);
    if (!applied) {
      return connection.store.getTopicDetail(topicId) ?? detail;
    }
    return detail;
  }

  async fetchTopicUsageSummary(
    environmentId: EnvironmentId,
    topicId: TopicId,
    query?: TopicUsageSummaryQuery,
  ): Promise<TopicUsageSummaryResponse> {
    const connection = this.requireConnection(environmentId);
    return fetchTopicUsageSummaryHttp(
      connection.supervisor.baseUrl,
      connection.saved.token,
      topicId,
      query,
    );
  }

  async fetchTopicStarterSuggestions(
    environmentId: EnvironmentId,
    topicId: TopicId,
    signal?: AbortSignal,
  ): Promise<TopicStarterSuggestionsResponse> {
    const connection = this.requireConnection(environmentId);
    return fetchTopicStarterSuggestionsHttp(
      connection.supervisor.baseUrl,
      connection.saved.token,
      topicId,
      signal,
    );
  }

  async exportTopicMarkdown(
    environmentId: EnvironmentId,
    topicId: TopicId,
    projectId?: ProjectId,
  ): Promise<TopicMarkdownExportResponse> {
    const connection = this.requireConnection(environmentId);
    return exportTopicMarkdownHttp(
      connection.supervisor.baseUrl,
      connection.saved.token,
      topicId,
      projectId,
    );
  }

  async listTopicMemoryHistory(
    environmentId: EnvironmentId,
    topicId: TopicId,
    entryId: TopicMemoryEntryId,
  ): Promise<TopicMemoryHistoryRecord[]> {
    const connection = this.requireConnection(environmentId);
    return listTopicMemoryHistoryHttp(
      connection.supervisor.baseUrl,
      connection.saved.token,
      topicId,
      entryId,
    );
  }

  async listTopicAsks(
    environmentId: EnvironmentId,
    topicId: TopicId,
    limit = 50,
  ): Promise<TopicAskRecord[]> {
    const connection = this.requireConnection(environmentId);
    return listTopicAsksHttp(
      connection.supervisor.baseUrl,
      connection.saved.token,
      topicId,
      limit,
    );
  }

  async respondTopicAskApproval(
    environmentId: EnvironmentId,
    topicId: TopicId,
    askId: TopicAskId,
    decision: TopicAskApprovalDecision,
  ): Promise<TopicAskRecord> {
    const connection = this.requireConnection(environmentId);
    const result = await respondTopicAskApprovalHttp(
      connection.supervisor.baseUrl,
      connection.saved.token,
      topicId,
      askId,
      decision,
    );
    await this.refreshShell(environmentId);
    return result;
  }

  async listTopicHandoffs(
    environmentId: EnvironmentId,
    topicId: TopicId,
    limit = 50,
  ): Promise<TopicHandoffRecord[]> {
    const connection = this.requireConnection(environmentId);
    return listTopicHandoffsHttp(
      connection.supervisor.baseUrl,
      connection.saved.token,
      topicId,
      limit,
    );
  }

  async respondTopicHandoffApproval(
    environmentId: EnvironmentId,
    topicId: TopicId,
    handoffId: TopicHandoffId,
    decision: TopicHandoffApprovalDecision,
  ): Promise<TopicHandoffRecord> {
    const connection = this.requireConnection(environmentId);
    const result = await respondTopicHandoffApprovalHttp(
      connection.supervisor.baseUrl,
      connection.saved.token,
      topicId,
      handoffId,
      decision,
    );
    await this.refreshShell(environmentId);
    return result;
  }

  async listTopicHandoffGrants(
    environmentId: EnvironmentId,
    topicId: TopicId,
  ): Promise<TopicHandoffGrant[]> {
    const connection = this.requireConnection(environmentId);
    return listTopicHandoffGrantsHttp(
      connection.supervisor.baseUrl,
      connection.saved.token,
      topicId,
    );
  }

  async createTopicHandoffGrant(
    environmentId: EnvironmentId,
    sourceTopicId: TopicId,
    targetTopicId: TopicId,
    scope: TopicHandoffGrantScope,
  ): Promise<TopicHandoffGrant> {
    const connection = this.requireConnection(environmentId);
    return createTopicHandoffGrantHttp(
      connection.supervisor.baseUrl,
      connection.saved.token,
      sourceTopicId,
      targetTopicId,
      scope,
    );
  }

  async revokeTopicHandoffGrant(
    environmentId: EnvironmentId,
    sourceTopicId: TopicId,
    grantId: TopicHandoffGrantId,
  ): Promise<TopicHandoffGrant> {
    const connection = this.requireConnection(environmentId);
    return revokeTopicHandoffGrantHttp(
      connection.supervisor.baseUrl,
      connection.saved.token,
      sourceTopicId,
      grantId,
    );
  }

  async listTopicAskGrants(
    environmentId: EnvironmentId,
    topicId: TopicId,
  ): Promise<TopicAskGrant[]> {
    const connection = this.requireConnection(environmentId);
    return listTopicAskGrantsHttp(
      connection.supervisor.baseUrl,
      connection.saved.token,
      topicId,
    );
  }

  async createTopicAskGrant(
    environmentId: EnvironmentId,
    sourceTopicId: TopicId,
    targetTopicId: TopicId,
    scope: TopicAskGrantScope,
  ): Promise<TopicAskGrant> {
    const connection = this.requireConnection(environmentId);
    return createTopicAskGrantHttp(
      connection.supervisor.baseUrl,
      connection.saved.token,
      sourceTopicId,
      targetTopicId,
      scope,
    );
  }

  async revokeTopicAskGrant(
    environmentId: EnvironmentId,
    sourceTopicId: TopicId,
    grantId: TopicAskGrantId,
  ): Promise<TopicAskGrant> {
    const connection = this.requireConnection(environmentId);
    return revokeTopicAskGrantHttp(
      connection.supervisor.baseUrl,
      connection.saved.token,
      sourceTopicId,
      grantId,
    );
  }

  private requireConnection(environmentId: EnvironmentId): EnvironmentConnection {
    const connection = this.connections.get(environmentId);
    if (connection === undefined) {
      throw new Error(`Environment ${environmentId} is not registered.`);
    }
    return connection;
  }

  // --- drafts --------------------------------------------------------------

  private attachDraftFlushListeners(): void {
    if (this.cleanupDraftFlushListeners.length > 0) return;
    const g = globalThis as {
      addEventListener?: (type: string, listener: () => void) => void;
      removeEventListener?: (type: string, listener: () => void) => void;
      document?: {
        visibilityState?: string;
        addEventListener?: (type: string, listener: () => void) => void;
        removeEventListener?: (type: string, listener: () => void) => void;
      };
    };
    const onFlush = () => {
      void this.flushDrafts().catch(() => undefined);
    };
    const onVisibilityChange = () => {
      if (g.document?.visibilityState === "hidden") {
        onFlush();
      }
    };
    if (typeof g.addEventListener === "function") {
      g.addEventListener("pagehide", onFlush);
      g.addEventListener("beforeunload", onFlush);
      this.cleanupDraftFlushListeners.push(() => {
        g.removeEventListener?.("pagehide", onFlush);
        g.removeEventListener?.("beforeunload", onFlush);
      });
    }
    if (typeof g.document?.addEventListener === "function") {
      g.document.addEventListener("visibilitychange", onVisibilityChange);
      this.cleanupDraftFlushListeners.push(() => {
        g.document?.removeEventListener?.("visibilitychange", onVisibilityChange);
      });
    }
  }

  private detachDraftFlushListeners(): void {
    if (this.cleanupDraftFlushListeners.length === 0) return;
    const cleanups = this.cleanupDraftFlushListeners;
    this.cleanupDraftFlushListeners = [];
    for (const cleanupFn of cleanups) {
      cleanupFn();
    }
  }

  private ensurePendingDraftFlushPromise(): Promise<void> {
    if (this.pendingDraftFlushPromise === null) {
      this.pendingDraftFlushPromise = new Promise<void>((resolve, reject) => {
        this.resolvePendingDraftFlush = resolve;
        this.rejectPendingDraftFlush = reject;
      });
    }
    return this.pendingDraftFlushPromise;
  }

  /** Flushes any pending debounced draft writes from memory immediately. */
  async flushDrafts(): Promise<void> {
    if (this.draftPersistTimer !== null) {
      globalThis.clearTimeout(this.draftPersistTimer);
      this.draftPersistTimer = null;
    }
    this.detachDraftFlushListeners();

    const resolvePending = this.resolvePendingDraftFlush;
    const rejectPending = this.rejectPendingDraftFlush;
    this.pendingDraftFlushPromise = null;
    this.resolvePendingDraftFlush = null;
    this.rejectPendingDraftFlush = null;

    if (this.dirtyDraftKeys.size === 0) {
      resolvePending?.();
      return;
    }

    const needsSync = this.draftsDirtyNeedsSync;
    const dirtyKeys = [...this.dirtyDraftKeys];
    this.dirtyDraftKeys.clear();
    this.draftsDirtyNeedsSync = false;
    if (needsSync) {
      this.draftSyncRevision.update((rev) => rev + 1);
    }

    if (!this.draftsHydrated) {
      resolvePending?.();
      return;
    }

    const patch: Record<string, string> = {};
    const writeSeq = ++this.draftWriteSeq;
    for (const key of dirtyKeys) {
      patch[key] = this.drafts.get(key) ?? "";
      this.draftKeyWriteSeq.set(key, writeSeq);
    }

    try {
      await mergeDraftsSnapshot(patch);
      for (const key of dirtyKeys) {
        if (this.draftKeyWriteSeq.get(key) === writeSeq) {
          this.draftKeyWriteSeq.delete(key);
        }
      }
      resolvePending?.();
    } catch (error) {
      let restoredAny = false;
      for (const key of dirtyKeys) {
        if (this.draftKeyWriteSeq.get(key) === writeSeq) {
          this.dirtyDraftKeys.add(key);
          this.draftKeyWriteSeq.delete(key);
          restoredAny = true;
        }
      }
      if (restoredAny && needsSync) {
        this.draftsDirtyNeedsSync = true;
      }
      rejectPending?.(error);
      throw error;
    }
  }

  /** Flushes pending debounced drafts and removes any registered page lifecycle listeners. */
  dispose(): void {
    void this.flushDrafts().catch(() => undefined);
    this.detachDraftFlushListeners();
  }

  getDraft(environmentId: EnvironmentId, threadId: ThreadId): string {
    return this.drafts.get(draftKey(environmentId, threadId)) ?? "";
  }

  async setDraft(
    environmentId: EnvironmentId,
    threadId: ThreadId,
    text: string,
    options?: SetDraftOptions,
  ): Promise<void> {
    const key = draftKey(environmentId, threadId);
    const previous = this.drafts.get(key) ?? "";
    const changed = previous !== text;
    const presenceChanged = (previous !== "") !== (text !== "");
    const notifySync = options?.notifySync ?? true;
    const debounce = options?.debounce ?? false;

    if (text === "") this.drafts.delete(key);
    else this.drafts.set(key, text);

    batch(() => {
      if (presenceChanged) {
        this.draftRevision.update((rev) => rev + 1);
      }
      if (changed && notifySync) {
        this.draftSyncRevision.update((rev) => rev + 1);
      }
    });

    if (!this.draftsHydrated) {
      await persistDraft(environmentId, threadId, text);
      return;
    }

    if (!changed) {
      if (debounce) {
        return this.pendingDraftFlushPromise ?? Promise.resolve();
      }
      if (this.dirtyDraftKeys.size > 0) {
        return this.flushDrafts();
      }
      return;
    }

    this.dirtyDraftKeys.add(key);
    if (notifySync) {
      this.draftsDirtyNeedsSync = false;
    } else {
      this.draftsDirtyNeedsSync = true;
    }

    if (debounce) {
      this.attachDraftFlushListeners();
      if (this.draftPersistTimer !== null) {
        globalThis.clearTimeout(this.draftPersistTimer);
      }
      const promise = this.ensurePendingDraftFlushPromise();
      this.draftPersistTimer = globalThis.setTimeout(() => {
        this.draftPersistTimer = null;
        void this.flushDrafts().catch(() => undefined);
      }, this.draftPersistDebounceMs);
      return promise;
    }

    return this.flushDrafts();
  }

  async clearDraft(environmentId: EnvironmentId, threadId: ThreadId): Promise<void> {
    return this.setDraft(environmentId, threadId, "");
  }
}

/** Convenience shared registry instance for the app. */
export const clientRegistry = new ClientRegistry();
