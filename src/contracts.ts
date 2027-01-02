/**
 * Wire JSON contract mirror of `crates/cgear-contracts`.
 *
 * Keep field names, optionality, enum values, and tagged union discriminators
 * strictly aligned with the Rust serde definitions.
 */

// --- ids.rs ---

export type EnvironmentId = string;
export type ProjectId = string;
export type ThreadId = string;
export type RunId = string;
export type TurnItemId = string;
export type RequestId = string;
export type CommandId = string;
export type ProviderInstanceId = string;
export type DelegatedTaskId = string;
export type SessionId = string;
export type TopicId = string;
export type TopicMemoryEntryId = string;
export type TopicMemoryHistoryId = string;
export type TopicMemoryCandidateId = string;
export type TopicAskId = string;
export type TopicAskGrantId = string;
export type TopicHandoffId = string;
export type TopicHandoffGrantId = string;
export type TerminalId = string;
export type PeerLinkId = string;
export type HandoffId = string;
export type IsoDateTime = string;

// --- permissions.rs ---

export type RuntimeMode =
  | "approval-required"
  | "auto-accept-edits"
  | "auto"
  | "full-access";

export const RUNTIME_MODE_RANK: Readonly<Record<RuntimeMode, number>> = {
  "approval-required": 0,
  "auto-accept-edits": 1,
  auto: 2,
  "full-access": 3,
};

export function narrowRuntimeMode(a: RuntimeMode, b: RuntimeMode): RuntimeMode {
  return RUNTIME_MODE_RANK[a] <= RUNTIME_MODE_RANK[b] ? a : b;
}

export type InteractionMode = "default" | "plan";

// --- provider.rs ---

export type ProviderDriverKind = "pi" | "codex" | "antigravity" | "claudeAgent" | "acp";

export type RuntimePolicyEnforcement = "native" | "client-boundary";

export interface ProviderSessionCapabilities {
  supportsModelSwitchInSession: boolean;
  supportsRuntimeModeSwitchInSession: boolean;
  canResumeAfterRestart: boolean;
}

export interface ProviderTurnCapabilities {
  supportsInterrupt: boolean;
  supportsActiveSteering: boolean;
  steeringAppliedAck?: boolean;
  supportsQueuedMessages: boolean;
  emitsTurnStarted: boolean;
  emitsTurnCompleted: boolean;
}

export interface ProviderStreamingCapabilities {
  streamsAssistantText: boolean;
  streamsReasoning: boolean;
  streamsToolOutput: boolean;
}

export interface ProviderToolCapabilities {
  emitsToolStarted: boolean;
  emitsToolCompleted: boolean;
  supportsMcpTools: boolean;
}

export interface ProviderApprovalCapabilities {
  supportsCommandApproval: boolean;
  supportsFileChangeApproval: boolean;
  supportsStructuredQuestions: boolean;
}

export type LeadEnforcementLevel = "enforced" | "advisory" | "unsupported";

export type ProviderCapabilitiesSource = "static" | "negotiated";

export interface ProviderCapabilities {
  sessions: ProviderSessionCapabilities;
  turns: ProviderTurnCapabilities;
  streaming: ProviderStreamingCapabilities;
  tools: ProviderToolCapabilities;
  approvals: ProviderApprovalCapabilities;
  runtimePolicyEnforcement: RuntimePolicyEnforcement;
  leadEnforcement?: LeadEnforcementLevel;
  emitsCompactionSignal?: boolean;
  supportsCheckpointRewind?: boolean;
  sessionActivity?: boolean;
  structuredUsage?: boolean;
  rateLimits?: boolean;
  subagentEvents?: boolean;
  nativeForkAtTurn?: boolean;
  source?: ProviderCapabilitiesSource;
}

export type ProviderOptionValue = string | boolean;

export interface ProviderModelOption {
  id: string;
  values: ProviderOptionValue[];
  default?: ProviderOptionValue;
}

export interface ProviderOptionChoice {
  id: string;
  label: string;
  description?: string;
  isDefault?: boolean;
}

export interface ProviderOptionSelection {
  id: string;
  value: ProviderOptionValue;
}

export interface ProviderModelInfo {
  id: string;
  label?: string;
  description?: string;
  options?: ProviderModelOption[];
  contextWindow?: number;
  isDefault?: boolean;
}

export interface ModelSelection {
  instanceId: ProviderInstanceId;
  model: string;
  options?: ProviderOptionSelection[];
}

export type ProviderStatus =
  | { type: "ready" }
  | { type: "starting" }
  | { type: "unavailable"; reason: string }
  | { type: "error"; message: string };

export interface ProviderInstanceDescriptor {
  instanceId: ProviderInstanceId;
  driver: ProviderDriverKind;
  displayName: string;
  enabled: boolean;
  status: ProviderStatus;
  capabilities: ProviderCapabilities;
  models: ProviderModelInfo[];
}

// --- workspace.rs ---

export type WorkspaceMode = "shared" | "worktree";

export type WorkspaceBackendKind = "git-worktree" | "layerfs";

export interface TaskCheckoutInspection {
  path: string;
  blockers: string[];
}

export interface TaskFolderInspection {
  blockers: string[];
  checkouts: TaskCheckoutInspection[];
}

export type LayerfsStoreKind = "sqlite" | "postgres";

export interface LayerfsBindingMeta {
  store: string;
  storeKind?: LayerfsStoreKind;
  project: string;
  branch: string;
  parentBranch?: string;
  workspaceHandle: string;
  workspaceId?: string;
  caller?: string;
  baseLayerfsCommit?: string;
  lastCommitId?: string;
}

export interface LayerfsFileHistoryEntry {
  commit: string;
  change?: string | null;
  message?: string | null;
  parent?: string | null;
  createdAt?: string | null;
}

export interface LayerfsFileHistoryPage {
  entries: LayerfsFileHistoryEntry[];
  truncated: boolean;
}

export interface LayerfsCompactResult {
  store: string;
  outcome?: string;
  freedBytes: number;
  deadBytes?: number;
  discardedBytes?: number;
  reusableBytes?: number;
  generationBefore?: number;
  generationAfter?: number;
  peakTempBytes?: number;
  residueBytes?: number;
  storeBytesBefore?: number;
  storeBytesAfter?: number;
  estimate?: boolean;
}

export type LayerfsProjectInitState = "idle" | "initializing" | "ready" | "failed";

export interface LayerfsProjectStatus {
  projectId: ProjectId;
  state: LayerfsProjectInitState;
  commit?: string;
  error?: string;
  startedAt?: string;
  finishedAt?: string;
}

export interface LayerfsCapability {
  available: boolean;
  version?: string;
  mountRoute?: string;
  binaryPath?: string;
  reason?: string;
}

export interface WorkspaceBackendCapabilities {
  gitWorktree: boolean;
  layerfs: LayerfsCapability;
}

export interface WorkspaceBinding {
  mode: WorkspaceMode;
  backend: WorkspaceBackendKind;
  rootPath: string;
  branch?: string;
  baseCommit?: string;
  repositories?: string[];
  layerfs?: LayerfsBindingMeta;
}

export type GitChangeStatus =
  | "added"
  | "modified"
  | "deleted"
  | "renamed"
  | "untracked"
  | "conflicted";

export interface GitChangeEntry {
  path: string;
  oldPath?: string;
  staged: boolean;
  unstaged: boolean;
  status: GitChangeStatus;
}

export interface GitStatusSnapshot {
  rootPath: string;
  branch?: string;
  headCommit?: string;
  hasPrimaryRemote: boolean;
  isDefaultRef: boolean;
  hasUpstream: boolean;
  upstreamRef?: string;
  aheadOfDefaultCount: number;
  ahead: number;
  behind: number;
  entries: GitChangeEntry[];
}

export type GitRefKind = "all" | "local" | "remote";

export interface GitBranchInfo {
  name: string;
  current: boolean;
  isDefault: boolean;
  worktreePath: string | null;
  upstreamRef?: string;
  headSha?: string;
  isRemote?: boolean;
  remoteName?: string;
}

export interface WorkspaceScannedFolder {
  path: string;
  name: string;
  isGitRepository: boolean;
  source: "child" | "code-workspace";
  hasCommits: boolean;
}

export interface WorkspaceScanFoldersResult {
  workspaceRoot: string;
  isGitRepository: boolean;
  codeWorkspaceFile: string | null;
  folders: WorkspaceScannedFolder[];
}

export interface GitBranchesSnapshot {
  refsRevision: number;
  isRepo: boolean;
  hasPrimaryRemote: boolean;
  isAtRepositoryRoot?: boolean;
  current?: string;
  branches: GitBranchInfo[];
  hasMore?: boolean;
  nextCursor?: number;
  totalCount?: number;
}

export interface ProjectGitRemoteInfo {
  isGitRepo: boolean;
  remoteName: string | null;
  remoteUrl: string | null;
  defaultBranch: string | null;
}

export interface GitFilePatch {
  path: string;
  staged: boolean;
  patch: string;
  truncated: boolean;
  binary: boolean;
}

export interface GitCommitRequest {
  message: string;
}

export interface GitCommitResult {
  commitSha: string;
  summary: string;
}

export type GitActionErrorKind =
  | "hook_failed"
  | "remote_rejected"
  | "nothing_to_commit"
  | "no_upstream"
  | "not_a_git_repo"
  | "other";

export interface GitOperationResult {
  ok: boolean;
  summary: string;
  stdout: string;
  stderr: string;
  errorKind?: GitActionErrorKind;
  branch?: string;
  commit?: string;
}

export type GitStackedAction = "commit" | "commit_push" | "commit_push_pr";

export type GitHookProgress =
  | { kind: "hook_started"; hookName: string }
  | { kind: "hook_output"; hookName: string | null; stream: "stderr" | "stdout"; text: string }
  | { kind: "hook_finished"; hookName: string; durationMs: number; exitCode: number | null };

export interface GitStackedActionRequest {
  actionId?: string;
  action: GitStackedAction;
  featureBranch?: boolean;
  expectedBranch?: string;
  resume?: { step: "push" | "pull_request"; commit: string };
  message: string;
  stageAll: boolean;
  /** Exact repository-relative status paths. Commits their full working copies. */
  filePaths?: string[];
  prTitle?: string;
  prBody?: string;
  prBase?: string;
  draft?: boolean;
}

export interface GitStackedStepResult {
  step: string;
  ok: boolean;
  summary: string;
  stderr?: string;
  errorKind?: GitActionErrorKind;
}

export interface GitStackedActionResult {
  ok: boolean;
  steps: GitStackedStepResult[];
  commit?: string;
  branch?: string;
  pullRequest?: PullRequestInfo;
  errorKind?: GitActionErrorKind;
  error?: string;
}

export interface GitCommitSummary {
  sha: string;
  shortSha: string;
  subject: string;
  author: string;
  committedAt: string;
}

export interface GitCommitsSnapshot {
  branch?: string;
  baseRef?: string;
  commits: GitCommitSummary[];
}

export type GitDiffScope =
  | "working"
  | "staged"
  | "unstaged"
  | "branch_base"
  | "commit"
  | "checkpoint";

export const REVIEW_FILE_GROUP_LIMIT = 32;

export interface ReviewDiffFileInput {
  path: string;
  previousPath: string | null;
}

export interface ReviewDiffFileContentsInput {
  scope: GitDiffScope;
  headRef: string | null;
  baseRef: string | null;
  oldPath: string;
  newPath: string;
  changeType: ReviewDiffFileStat["changeType"];
}

export interface ReviewDiffFileContentsResult {
  oldContents: string;
  newContents: string;
}

export interface ReviewDiffGroupRequest {
  includeFileFingerprints?: boolean;
  scope: GitDiffScope;
  targetRef?: string;
  baseRef?: string;
  ignoreWhitespace: boolean;
  files: ReviewDiffFileInput[];
}

export interface ReviewDiffGroup {
  fingerprints?: Record<string, string>;
  patches: GitFilePatch[];
  truncated: boolean;
}

export interface ReviewDiffFileStat extends ReviewDiffFileInput {
  fingerprint?: string;
  changeType: "change" | "rename-pure" | "rename-changed" | "new" | "deleted";
  additions: number;
  deletions: number;
  binary: boolean;
}

export interface VcsDiffSnapshot {
  incomplete?: boolean;
  completionToken?: string;
  completionMode?: "unchanged" | "append-files";
  mergeBase?: string;
  headRef?: string;
  files?: ReviewDiffFileStat[];
  patchesDeferred?: boolean;
  scope: GitDiffScope;
  path?: string;
  staged: boolean;
  targetRef?: string;
  baseRef?: string;
  ignoreWhitespace: boolean;
  patch: string;
  truncated: boolean;
  binary: boolean;
}

export type ForgeKind = "github" | "forgejo";

export type PullRequestState = "open" | "draft" | "merged" | "closed";

export type PullRequestReviewState =
  | "approved"
  | "changes_requested"
  | "review_required"
  | "commented"
  | "none";

export type CiCheckStatus = "passing" | "failing" | "pending" | "neutral" | "none";

export interface PullRequestCheck {
  name: string;
  status: CiCheckStatus;
  conclusion?: string;
  detailsUrl?: string;
  runId?: string;
}

export interface PullRequestInfo {
  forge: ForgeKind;
  repo: string;
  number: number;
  title: string;
  url: string;
  state: PullRequestState;
  headBranch: string;
  headSha?: string;
  isCrossRepository?: boolean;
  headRepositoryNameWithOwner?: string;
  headRepositoryOwnerLogin?: string;
  baseBranch: string;
  reviewState: PullRequestReviewState;
  ciStatus: CiCheckStatus;
  checks: PullRequestCheck[];
  checksPassed: number;
  checksFailed: number;
  checksPending: number;
  updatedAt?: string;
  body?: string;
  author?: string;
  additions?: number;
  deletions?: number;
  changedFiles?: number;
}

export type WorktreeBranch =
  | { kind: "new"; name: string }
  | { kind: "existing"; name: string; headSha: string };

export interface WorktreePullRequest {
  url: string;
  headSha: string;
}

export interface ReviewFastForward {
  branch: string;
  localSha: string;
  target: WorktreePullRequest;
}

export interface ThreadPullRequestSnapshot {
  reviewLocalSha?: string;
  branch?: string;
  forge?: ForgeKind;
  repo?: string;
  pullRequest?: PullRequestInfo;
  error?: string;
  fetchedAt: IsoDateTime;
}

export type PullRequestLinkSource =
  | "manual"
  | "created"
  | "agent"
  | "stack"
  | "stack-dismissed";

export type PullRequestWatchUntil = "checks" | "merged";

export interface ThreadPullRequestWatch {
  startedAt: IsoDateTime;
  headSha: string | null;
  failedChecks: string[];
  passed: boolean;
  passedChecks: string[];
  owedChecks?: string[];
  remarksThrough: IsoDateTime;
  remarkIds: string[];
  conflicting: boolean;
  wakes: number;
  checksPending?: boolean;
  until?: PullRequestWatchUntil;
  stoppedAt?: IsoDateTime;
}

export interface ThreadPullRequestLink {
  threadId: ThreadId;
  host: string;
  repository: string;
  number: number;
  url: string;
  source: PullRequestLinkSource;
  linkedAt: IsoDateTime;
  snapshot?: PullRequestInfo;
  watch?: ThreadPullRequestWatch;
  endedWatch?: ThreadPullRequestWatch;
}

export type IssueState = "open" | "closed";

export type IssueLinkSource = "manual" | "agent";

export interface IssueComment {
  id: string;
  author: string | null;
  body: string;
  createdAt: IsoDateTime;
  updatedAt?: IsoDateTime;
  url?: string;
}

export interface IssueSummary {
  forge: ForgeKind;
  host: string;
  repository: string;
  number: number;
  url: string;
  displayKey: string;
  title: string;
  state: IssueState;
  labels: string[];
  assignees: string[];
  author: string | null;
  updatedAt: IsoDateTime;
  commentCount: number;
}

export interface IssueDetail {
  forge: ForgeKind;
  host: string;
  repository: string;
  number: number;
  url: string;
  displayKey: string;
  title: string;
  state: IssueState;
  labels: string[];
  assignees: string[];
  author: string | null;
  body: string;
  createdAt: IsoDateTime;
  updatedAt: IsoDateTime;
  closedAt: IsoDateTime | null;
  commentCount: number;
  comments: IssueComment[];
  commentsTruncated: boolean;
  writable: boolean;
}

export interface ThreadIssueLink {
  threadId: ThreadId;
  forge: ForgeKind;
  host: string;
  repository: string;
  number: number;
  url: string;
  displayKey: string;
  title: string;
  state: IssueState;
  source: IssueLinkSource;
  linkedAt: IsoDateTime;
}

export interface ThreadIssuesResponse {
  issues: ThreadIssueLink[];
}

export interface IssueListResponse {
  forge: ForgeKind;
  host: string;
  repository: string;
  issues: IssueSummary[];
  truncated: boolean;
}

export interface IssueCommentCreateRequest {
  body: string;
  host?: string;
  repository?: string;
}

export interface LinkIssueRequest {
  url?: string;
  reference?: string;
  repository?: string;
  number?: number;
  host?: string;
}

export interface InboxLinkedThread {
  threadId: ThreadId;
  title: string;
  status: ThreadStatus;
}

export interface InboxProjectError {
  projectId: ProjectId;
  projectTitle: string;
  message: string;
}

export type GlobalPullRequestListState = "open" | "closed" | "merged" | "all";

export interface GlobalPullRequestEntry {
  projectId: ProjectId;
  projectTitle: string;
  forge: ForgeKind;
  host: string;
  repository: string;
  number: number;
  title: string;
  url: string;
  state: PullRequestState;
  headBranch: string;
  baseBranch: string;
  reviewState: PullRequestReviewState;
  ciStatus: CiCheckStatus;
  checksPassed: number;
  checksFailed: number;
  checksPending: number;
  author?: string;
  updatedAt?: string;
  additions?: number;
  deletions?: number;
  changedFiles?: number;
  linkedThreads: InboxLinkedThread[];
}

export interface GlobalPullRequestListResponse {
  pullRequests: GlobalPullRequestEntry[];
  errors: InboxProjectError[];
  truncated: boolean;
}

export interface GlobalIssueEntry {
  projectId: ProjectId;
  projectTitle: string;
  forge: ForgeKind;
  host: string;
  repository: string;
  number: number;
  url: string;
  displayKey: string;
  title: string;
  state: IssueState;
  labels: string[];
  assignees: string[];
  author?: string;
  updatedAt: IsoDateTime;
  commentCount: number;
  linkedThreads: InboxLinkedThread[];
}

export interface GlobalIssueListResponse {
  issues: GlobalIssueEntry[];
  errors: InboxProjectError[];
  truncated: boolean;
}

export interface LinkPullRequestRequest {
  url?: string;
  repository?: string;
  number?: number;
  host?: string;
}

export interface PullRequestCreateRequest {
  title: string;
  body?: string;
  base?: string;
  head?: string;
  draft?: boolean;
}

export interface CiLogsResult {
  forge: ForgeKind;
  repo: string;
  runId?: string;
  checkName?: string;
  logs: string;
  truncated: boolean;
}

export interface CiRerunResult {
  forge: ForgeKind;
  repo: string;
  runId?: string;
  triggered: boolean;
  message: string;
}

export interface CiLogsResponse {
  ok: boolean;
  output: string;
  summary: string;
}

export interface CiRerunResponse {
  ok: boolean;
  summary: string;
}

export type CheckpointStatus = "pending" | "captured" | "failed";

export interface CheckpointRecord {
  id: string;
  threadId: ThreadId;
  runId: RunId;
  gitRef: string;
  treeSha?: string;
  layerfsCommitId?: string;
  status: CheckpointStatus;
  error?: string;
  createdAt: IsoDateTime;
}

export interface CheckpointRollbackSafety {
  safe: boolean;
  reason?: string;
  dirtyFiles: string[];
}

export interface ThreadTurnRepositoryDiff {
  name: string;
  repositoryPath: string;
  relativePath: string;
  diff: string;
}

export interface ThreadTurnDiff {
  threadId: ThreadId;
  fromTurnCount: number;
  toTurnCount: number;
  diff: string;
  truncated: boolean;
  repositories?: ThreadTurnRepositoryDiff[];
}

export interface FileEntry {
  path: string;
  name: string;
  isDir: boolean;
  sizeBytes: number;
}

export interface FileContent {
  exists: boolean;
  path: string;
  content: string;
  sha256: string;
  sizeBytes: number;
  binary: boolean;
  truncated: boolean;
}

export interface FileWriteRequest {
  path: string;
  content: string;
  ifRevisions?: string[];
  createOnly?: boolean;
}

export interface FileWriteResult {
  path: string;
  sha256: string;
  conflict: boolean;
  missing: boolean;
  diskContent?: string;
}

export interface FileSearchMatchRange {
  start: number;
  end: number;
}

export interface FileSearchMatch {
  path: string;
  line: number;
  preview: string;
  matchRanges?: FileSearchMatchRange[];
}

export interface FileContentSearchResult {
  matches: FileSearchMatch[];
  regexFallbackError?: string;
  truncated: boolean;
}

export interface IgnoredFileEntry {
  path: string;
  byteLength: number;
}

export interface IgnoredFilesResult {
  files: IgnoredFileEntry[];
  truncated: boolean;
}

export interface FsBrowseEntry {
  name: string;
  path: string;
  isDir: boolean;
  isGitRepo: boolean;
}

export interface FsBrowseResult {
  path: string;
  parentPath?: string;
  entries: FsBrowseEntry[];
}

export type FileEntryKind = "file" | "directory";

export interface FileEntryFilter {
  kind?: FileEntryKind;
  imageOnly?: boolean;
}

export interface FileEntryMatch {
  path: string;
  name: string;
  isDir: boolean;
}

export interface FileEntrySearchResult {
  query: string;
  matches: FileEntryMatch[];
  truncated: boolean;
}

export interface ProjectScript {
  icon: "play" | "test" | "lint" | "configure" | "build" | "debug";
  runOnWorktreeCreate: boolean;
  runOnSettle?: boolean;
  stopOnSettle?: boolean;
  async?: boolean;
  previewUrl?: string;
  autoOpenPreview?: boolean;
  id: string;
  name: string;
  command: string;
  source: "cgear" | "t3" | "package.json" | "settings";
}

export interface RunProjectScriptRequest {
  script: ProjectScript;
  preferredTerminalId?: TerminalId;
}

export interface ProjectScriptSettings {
  revision: string;
  scripts: ProjectScript[];
}

export interface SaveProjectScriptsRequest {
  expectedRevision: string;
  scripts: ProjectScript[];
}

export interface WorktreeSetupSnapshot {
  attempt: string;
  status: "pending" | "starting" | "waiting" | "background" | "failed" | "background_failed";
  terminalId: string | null;
  error: string | null;
}

export interface RetryWorktreeSetup {
  attempt: string;
  expectedRevision: string;
}

export interface ProjectScriptsSnapshot extends ProjectScriptSettings {
  setup?: WorktreeSetupSnapshot;
  warnings: string[];
}

export interface TerminalSessionInfo {
  id: TerminalId;
  threadId: ThreadId;
  cwd: string;
  shell: string;
  cols: number;
  rows: number;
  running: boolean;
  exitCode?: number;
  createdAt: IsoDateTime;
}

export interface TerminalCreateRequest {
  stopOnSettle?: boolean;
  cols: number;
  rows: number;
  shell?: string;
}

// --- peer.rs ---

export interface PeerLinkRemoveResult {
  ok: boolean;
  removed: boolean;
  endedThere: boolean;
  remoteStatus: string;
  remoteError?: string;
}

export interface PairPeerLinkRequest {
  host: string;
  port: number;
  useTls?: boolean;
  code: string;
  label?: string;
  maxRuntimeMode?: RuntimeMode;
  alternateUrls?: string[];
  expectedEnvironmentId?: EnvironmentId;
}

export interface PeerLinkRecord {
  id: PeerLinkId;
  peerEnvironmentId: EnvironmentId;
  peerName: string;
  peerBaseUrl: string;
  maxRuntimeMode: RuntimeMode;
  accessTokenHint: string;
  createdAt: IsoDateTime;
  revokedAt?: IsoDateTime;
  lastCheckedAt?: IsoDateTime | null;
  lastReachableAt?: IsoDateTime | null;
  lastError?: string | null;
}

export interface PeerClientPairingRequest {
  scopes: AuthScope[];
  maxRuntimeMode: RuntimeMode;
  label?: string;
  webOrigin?: string;
}

export interface PeerClientPairingGrant {
  environmentId: EnvironmentId;
  code: string;
  expiresAt: IsoDateTime;
  scopes: AuthScope[];
  maxRuntimeMode: RuntimeMode;
  serverPublicKey?: string;
  baseUrl?: string;
}

export interface LinkOrigin {
  sourceEnvironmentId: EnvironmentId;
  linkId: PeerLinkId;
  fenced: boolean;
  sourceTopicId?: TopicId;
}

export type ThreadHandoffMode = "conversation-only" | "with-workspace";

export type ThreadHandoffStatus =
  | "offered"
  | "transferring"
  | "released"
  | "adopted"
  | "cancelled"
  | "failed";

export interface HandoffWorkspaceSummary {
  rootPath: string;
  branch?: string;
  headCommit?: string;
  unpushedCommits: number;
  dirtyFiles: string[];
  bundleBytesEstimate?: number;
}

export interface ThreadHandoffRecord {
  id: HandoffId;
  threadId: ThreadId;
  mode: ThreadHandoffMode;
  status: ThreadHandoffStatus;
  sourceEnvironmentId: EnvironmentId;
  targetEnvironmentId: EnvironmentId;
  targetProjectId?: ProjectId;
  summary?: HandoffWorkspaceSummary;
  error?: string;
  createdAt: IsoDateTime;
  updatedAt: IsoDateTime;
}

export interface HandoffUntrackedFile {
  path: string;
  contentBase64: string;
  sizeBytes: number;
}

export interface HandoffWorkspaceBundle {
  baseCommit?: string;
  branch?: string;
  gitBundleBase64?: string;
  dirtyPatch?: string;
  untrackedFiles: HandoffUntrackedFile[];
  totalBytes: number;
}

export interface HandoffTransferPayload {
  handoffId: HandoffId;
  thread: ThreadShell;
  transcriptItems: TurnItem[];
  portableContext: string;
  workspaceBundle?: HandoffWorkspaceBundle;
  targetProjectId?: ProjectId;
}

export interface RemoteDelegationRecord {
  taskId: DelegatedTaskId;
  parentThreadId: ThreadId;
  parentRunId: RunId;
  targetEnvironmentId: EnvironmentId;
  remoteThreadId?: ThreadId;
  remoteRunId?: RunId;
  clientRequestId?: string;
  status: RunStatus;
  summary?: string;
  createdAt: IsoDateTime;
  updatedAt: IsoDateTime;
}

// --- orchestration.rs ---

export type Actor = "user" | "agent" | "system";

export type CreationSource = "client" | "mcp" | "provider" | "server";

export type ThreadRelationship = "fork" | "subagent";

export interface ThreadLineage {
  parentThreadId: ThreadId | null;
  relationshipToParent: ThreadRelationship | null;
  rootThreadId: ThreadId;
  sideChatContextThreadId?: ThreadId;
}

export interface ChatAttachment {
  id: string;
  name: string;
  mimeType: string;
  dataBase64?: string;
  filePath?: string;
  sizeBytes?: number;
}

export type ThreadStatus =
  | "idle"
  | "running"
  | "waiting_approval"
  | "error"
  | "interrupted";

export type RunStatus =
  | "queued"
  | "running"
  | "completed"
  | "failed"
  | "interrupted"
  | "cancelled";

export type ToolCallStatus =
  | "pending"
  | "inProgress"
  | "completed"
  | "failed"
  | "declined"
  | "cancelled";

export type RuntimeRequestKind =
  | "command"
  | "file-read"
  | "file-change"
  | "mcp-elicitation"
  | "permission"
  | "user-input";

export type RequestStatus =
  | "pending"
  | "approved"
  | "denied"
  | "answered"
  | "cancelled";

export type SecretDeliveryMode = "file" | "inline" | "secret_ref";

export interface SecretRequestField {
  name: string;
  label?: string;
  placeholder?: string;
  secret?: boolean;
  optional?: boolean;
}

export type SecretRequestStatus =
  | "pending"
  | "saved"
  | "declined"
  | "expired"
  | "cancelled";

export type SecretRequestRespondRequest =
  | { action: "submit"; value: string; values?: never; savedSecretId?: never; providerReference?: never }
  | { action: "submit"; values: Record<string, string>; value?: never; savedSecretId?: never; providerReference?: never }
  | { action: "submit"; savedSecretId: string; value?: never; values?: never; providerReference?: never }
  | { action: "submit"; providerReference: string; value?: never; values?: never; savedSecretId?: never }
  | { action: "cancel" };

export interface EphemeralSecretFileRequest {
  value: string;
  ttlSeconds?: number;
}

export interface EphemeralSecretFileResponse {
  filePath: string;
  ttlSeconds: number;
  expiresAt: IsoDateTime;
}

export interface SecretRequestRespondResponse {
  ok: boolean;
  status: SecretRequestStatus;
}

export interface SavedSecretSummary {
  id: string;
  name: string;
  envVar: string;
  description?: string;
  preview: string;
  createdAt: IsoDateTime;
  updatedAt: IsoDateTime;
}

export interface SavedSecretsListResponse {
  secrets: SavedSecretSummary[];
}

export interface SaveSecretRequest {
  id?: string;
  name: string;
  envVar: string;
  description?: string;
  value?: string;
}

export interface DeleteSavedSecretResponse {
  ok: boolean;
  id: string;
}

export type ApprovalDecision =
  | "accept"
  | "acceptForSession"
  | "acceptAlways"
  | "decline"
  | "cancel";

export interface UserInputOption {
  label: string;
  description: string;
  value?: string;
}

export interface UserInputQuestion {
  id: string;
  header: string;
  question: string;
  options: UserInputOption[];
  allowCustomAnswer?: boolean;
  multiSelect: boolean;
  isSecret?: boolean;
}

export type SystemNoteLevel = "info" | "warning" | "error";

export type DelegatedWakePolicy = "on_complete" | "settled_only" | "silent";

export type DelegatedTaskWorkState =
  | "working"
  | "waiting_for_children"
  | "result_available"
  | "completed"
  | "failed"
  | "cancelled";

export type DelegatedAcceptor = "lead" | "user" | "reviewer";

export interface DelegatedAcceptancePolicy {
  resultSchema?: unknown;
  requiredArtifacts?: string[];
  criteria?: string[];
  fromRequest?: DelegatedRequestCriterion[];
  waive?: DelegatedRequestWaiver;
  maxReworkAttempts?: number;
  reworkOfTaskId?: DelegatedTaskId;
  acceptor: DelegatedAcceptor;
}

export interface DelegatedRequestCriterion {
  quote: string;
  source?: DelegatedCriterionSource;
}

export interface DelegatedCriterionSource {
  itemId: TurnItemId;
  role: DelegationSourceRole;
  sentAt: IsoDateTime;
}

export interface DelegatedRequestWaiver {
  reason: string;
  lines?: string[];
}

export type DelegatedAcceptanceState =
  | "pending"
  | "accepted"
  | "changes_requested"
  | "blocked";

export interface DelegatedEvidenceRef {
  reference: string;
  required: boolean;
  present: boolean | null;
}

export interface DelegatedEvidenceCheck {
  name: string;
  command?: string;
  exitCode?: number;
  output?: string;
}

export interface DelegatedEvidence {
  childRunId: RunId;
  revision?: string;
  unavailableReason?: string;
  submitted: boolean;
  result?: unknown;
  artifacts?: DelegatedEvidenceRef[];
  commits?: DelegatedEvidenceRef[];
  checks?: DelegatedEvidenceCheck[];
  unverified?: string[];
  missing?: string[];
  recordedAt: IsoDateTime;
}

export interface DelegatedAcceptanceDecision {
  state: DelegatedAcceptanceState;
  actor: DelegatedAcceptor;
  childRunId: RunId;
  revision?: string;
  note?: string;
  decidedAt: IsoDateTime;
}

export type DelegatedReworkStopReason = "budget_exhausted" | "no_progress";

export interface DelegatedReworkAttemptSummary {
  taskId: DelegatedTaskId;
  childRunId: RunId;
  attempt: number;
  revision?: string;
  fingerprint: string;
  missing?: string[];
  unverified?: string[];
  failureSignature?: string;
}

export interface DelegatedReworkState {
  logicalTaskId: DelegatedTaskId;
  attempt: number;
  reworkAttemptsUsed: number;
  maxReworkAttempts: number;
  noProgressStreak?: number;
  stopReason?: DelegatedReworkStopReason;
  history?: DelegatedReworkAttemptSummary[];
}

export interface DelegatedAcceptance {
  policy: DelegatedAcceptancePolicy;
  state: DelegatedAcceptanceState;
  evidence?: DelegatedEvidence;
  decision?: DelegatedAcceptanceDecision;
  reviewerTaskId?: DelegatedTaskId;
  rework?: DelegatedReworkState;
}

export interface DelegatedReviewTarget {
  taskId: DelegatedTaskId;
  childRunId: RunId;
  revision?: string;
}

export type ThreadGoalStatus = "active" | "paused" | "completed" | "cancelled";

export interface ThreadGoal {
  objective: string;
  status: ThreadGoalStatus;
  iterations: number;
  updatedAt: IsoDateTime;
}

export type ThreadGoalAction =
  | { type: "set"; objective: string }
  | { type: "pause" }
  | { type: "resume" }
  | { type: "clear" };

export interface TokenUsage {
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  totalTokens: number;
  contextTokens?: number;
}

export type ThreadContextPolicy = "normal" | "blind";
export type TopicLeadMode = "read_only" | "full";
export type TopicStatus = "active" | "done" | "archived";
export type TopicMemoryKind = "decision" | "constraint" | "fact" | "open_question";
export type TopicMemoryInjectionScope = "always" | "on_demand" | "lead_only";
export type TopicMemoryStatus = "active" | "superseded";
export type TopicMemoryAuthor = "user" | "lead";
export type TopicMemoryHistoryAction = "create" | "update" | "supersede" | "restore";

export interface DelegationGrant {
  runtimeCeiling: RuntimeMode;
  grantedBySessionId?: string;
  peerCeiling?: RuntimeMode;
  topicRevision?: number;
}

export interface TopicProjectBinding {
  topicId: TopicId;
  projectId: ProjectId;
  isPrimary: boolean;
  note: string;
  addedAt: IsoDateTime;
}

export interface TopicMemorySourceAnchor {
  threadId: ThreadId;
  messageId?: string;
  sentAt: IsoDateTime;
  timeZone?: string;
}

export interface TopicMemoryEntry {
  id: TopicMemoryEntryId;
  topicId: TopicId;
  slug: string;
  kind: TopicMemoryKind;
  summary: string;
  injectionScope: TopicMemoryInjectionScope;
  content: string;
  status: TopicMemoryStatus;
  locked: boolean;
  author: TopicMemoryAuthor;
  revision: number;
  sourceAnchors?: TopicMemorySourceAnchor[];
  eventDate?: string;
  reviewAfter?: string;
  /** Bound project this entry applies to; absent applies Topic-wide. */
  projectId?: ProjectId;
  createdAt: IsoDateTime;
  updatedAt: IsoDateTime;
}

export type DelegationSourceRole = "request" | "correction";

export interface DelegationSourceMessage {
  itemId: TurnItemId;
  runId?: RunId;
  role: DelegationSourceRole;
  sentAt: IsoDateTime;
  text: string;
}

export interface DelegationConstraint {
  entryId: TopicMemoryEntryId;
  slug: string;
  kind: TopicMemoryKind;
  injectionScope: TopicMemoryInjectionScope;
  reviewAfter?: string;
  injected: boolean;
  revision: number;
  locked: boolean;
  projectId?: ProjectId;
  content: string;
}

export type DelegationContextChangeKind =
  | "constraint_added"
  | "constraint_revised"
  | "constraint_withdrawn"
  | "correction_added"
  | "brief_revised";

export interface DelegationContextChange {
  kind: DelegationContextChangeKind;
  slug?: string;
  itemId?: TurnItemId;
  fromRevision?: number;
  toRevision?: number;
}

export interface DelegationContextStale {
  since: IsoDateTime;
  changes: DelegationContextChange[];
}

export interface DelegationContextRecord {
  taskId: DelegatedTaskId;
  parentThreadId: ThreadId;
  childThreadId: ThreadId;
  topicId: TopicId;
  projectId: ProjectId;
  contextPolicy: ThreadContextPolicy;
  revision: number;
  runId?: RunId;
  originRunId?: RunId;
  sources: DelegationSourceMessage[];
  omittedCorrectionCount?: number;
  constraints: DelegationConstraint[];
  briefRevision?: number;
  brief?: string;
  topicRevision: number;
  changes?: DelegationContextChange[];
  stale?: DelegationContextStale;
  assembledAt: IsoDateTime;
}

export interface TopicMemoryHistoryRecord {
  id: TopicMemoryHistoryId;
  entryId: TopicMemoryEntryId;
  revision: number;
  topicRevision: number;
  action: TopicMemoryHistoryAction;
  snapshot: TopicMemoryEntry;
  author: TopicMemoryAuthor;
  createdAt: IsoDateTime;
}

/** Why Topic automation is paused: a person paused it, or the Lead used its auto-turn budget. */
export type AutomationPauseReason = "manual" | "auto_turn_budget";

export type TopicDreamState = "queued" | "running" | "failed";

export interface TopicShell {
  id: TopicId;
  slug: string;
  title: string;
  briefMd: string;
  briefRevision: number;
  leadThreadId: ThreadId;
  leadMode: TopicLeadMode;
  strictEnforcement: boolean;
  workerRuntimeCeiling: RuntimeMode;
  automationPaused: boolean;
  autoDreamEnabled: boolean;
  lastDreamAt?: IsoDateTime;
  lastDreamRunOrdinal: number;
  dreamState?: TopicDreamState;
  /** Set exactly when `automationPaused` is true. */
  automationPauseReason?: AutomationPauseReason;
  maxAutoTurnsPerHumanTurn: number;
  defaultModelSelection?: ModelSelection;
  status: TopicStatus;
  revision: number;
  projects?: TopicProjectBinding[];
  createdAt: IsoDateTime;
  updatedAt: IsoDateTime;
  archivedAt?: IsoDateTime;
}

export type TopicMemoryCandidateStatus = "pending" | "confirmed" | "discarded";

export interface TopicMemoryCandidate {
  candidateId: TopicMemoryCandidateId;
  topicId: TopicId;
  sourceThreadId: ThreadId;
  sourceMessageId: string;
  slug: string;
  kind: TopicMemoryKind;
  summary: string;
  injectionScope: TopicMemoryInjectionScope;
  content: string;
  projectId?: ProjectId;
  sourceAnchors?: TopicMemorySourceAnchor[];
  existingEntryId?: TopicMemoryEntryId;
  expectedRevision?: number;
  existingContent?: string;
  existingKind?: TopicMemoryKind;
  existingLocked?: boolean;
  status: TopicMemoryCandidateStatus;
  createdAt: IsoDateTime;
  updatedAt: IsoDateTime;
}

export interface TopicDetail {
  candidateGroups?: CandidateGroup[];
  topic: TopicShell;
  memoryEntries: TopicMemoryEntry[];
  memoryPromotionIds?: TopicMemoryEntryId[];
  memoryInjectionCounts?: Record<TopicMemoryEntryId, number>;
  memoryCandidates?: TopicMemoryCandidate[];
}

export type TopicAskGrantScope = "once" | "always";

export interface TopicAskGrant {
  id: TopicAskGrantId;
  sourceTopicId: TopicId;
  targetTopicId: TopicId;
  scope: TopicAskGrantScope;
  createdAt: IsoDateTime;
  consumedAt?: IsoDateTime;
  revokedAt?: IsoDateTime;
}

export type TopicAskStatus =
  | "pending_approval"
  | "queued"
  | "running"
  | "answered"
  | "denied"
  | "failed";

export type TopicAskApprovalDecision = "allow_once" | "allow_always" | "deny";

export interface TopicAskRecord {
  id: TopicAskId;
  sourceTopicId: TopicId;
  sourceTopicTitle: string;
  sourceThreadId: ThreadId;
  sourceRunId: RunId;
  targetTopicId: TopicId;
  targetTopicTitle: string;
  targetThreadId: ThreadId;
  targetRunId?: RunId;
  question: string;
  status: TopicAskStatus;
  answerSummary?: string;
  answerTruncated: boolean;
  answerTotalBytes?: number;
  answerItemId?: TurnItemId;
  error?: string;
  grantId?: TopicAskGrantId;
  createdAt: IsoDateTime;
  updatedAt: IsoDateTime;
  answeredAt?: IsoDateTime;
}

export interface TopicAskApprovalSummary {
  askId: TopicAskId;
  sourceTopicId: TopicId;
  sourceTopicTitle: string;
  targetTopicId: TopicId;
  targetTopicTitle: string;
  questionPreview: string;
  targetPaused?: boolean;
}

export type TopicHandoffGrantScope = "once" | "always";

export interface TopicHandoffGrant {
  id: TopicHandoffGrantId;
  sourceTopicId: TopicId;
  targetTopicId: TopicId;
  scope: TopicHandoffGrantScope;
  createdAt: IsoDateTime;
  consumedAt?: IsoDateTime;
  revokedAt?: IsoDateTime;
}

export type TopicHandoffStatus =
  | "pending_approval"
  | "dispatched"
  | "replied"
  | "rejected"
  | "failed";

export type TopicHandoffApprovalDecision = "allow_once" | "allow_always" | "deny";

export interface TopicHandoffDeliverable {
  label: string;
  reference: string;
  sourceTopicId?: TopicId;
  sourceTopicTitle?: string;
}

export interface TopicHandoffRecord {
  id: TopicHandoffId;
  sourceTopicId: TopicId;
  sourceTopicTitle: string;
  sourceThreadId: ThreadId;
  sourceRunId: RunId;
  sourceCardItemId?: TurnItemId;
  targetTopicId: TopicId;
  targetTopicTitle: string;
  targetThreadId: ThreadId;
  targetRunId?: RunId;
  senderAgent: string;
  taskBrief: string;
  expectedOutput: string;
  hopDepth: number;
  rootHandoffId: TopicHandoffId;
  visitedTopicIds: TopicId[];
  status: TopicHandoffStatus;
  replySummary?: string;
  deliverables: TopicHandoffDeliverable[];
  replyTruncated: boolean;
  replyTotalBytes?: number;
  replyItemId?: TurnItemId;
  error?: string;
  grantId?: TopicHandoffGrantId;
  createdAt: IsoDateTime;
  updatedAt: IsoDateTime;
  dispatchedAt?: IsoDateTime;
  repliedAt?: IsoDateTime;
}

export interface TopicHandoffApprovalSummary {
  handoffId: TopicHandoffId;
  sourceTopicId: TopicId;
  sourceTopicTitle: string;
  targetTopicId: TopicId;
  targetTopicTitle: string;
  senderAgent: string;
  taskBriefPreview: string;
  expectedOutputPreview: string;
  hopDepth: number;
  targetPaused?: boolean;
}

export type TopicStarterSuggestionsSource = "generated" | "fallback";

export interface TopicStarterSuggestionsResponse {
  orientation: string;
  suggestions: string[];
  source: TopicStarterSuggestionsSource;
}

export interface TopicProjectLinkInput {
  projectId: ProjectId;
  isPrimary?: boolean;
  note?: string;
}

export interface ProjectShell {
  id: ProjectId;
  title: string;
  workspaceRoot: string;
  defaultModelSelection: ModelSelection | null;
  createdAt: IsoDateTime;
  updatedAt: IsoDateTime;
  archivedAt: IsoDateTime | null;
}

export interface EnsureScratchProjectRequest {
  name?: string;
}

export interface EnsureScratchProjectResponse {
  project: ProjectShell;
}

export interface CloneProjectRequest {
  url: string;
  destinationDir?: string;
  name?: string;
  branch?: string;
}

export interface CloneProjectResponse {
  project: ProjectShell;
  path: string;
  remoteUrl: string;
  branch?: string;
}

export interface ForkThreadRequest {
  upToRunId?: RunId;
  title?: string;
  workspaceMode?: WorkspaceMode;
}

export interface ForkThreadResponse {
  threadId: ThreadId;
  thread: ThreadShell;
}

export interface CreateProjectFromThreadRequest {
  title?: string;
}

export interface CreateProjectFromThreadResponse {
  project: ProjectShell;
}

export interface ThreadSearchHit {
  threadId: ThreadId;
  projectId: ProjectId | null;
  threadTitle: string;
  itemId?: TurnItemId;
  snippet: string;
  updatedAt: string;
}

export interface ThreadSearchResult {
  query: string;
  hits: ThreadSearchHit[];
}

export interface LimitRecoveryState {
  failedRunId: RunId;
  resumeAt: IsoDateTime;
  retryCount: number;
  reason: string;
}

export interface ThreadGroup {
  id: string;
  name: string;
  icon?: string;
  color?: string;
}

export type ThreadActivityKind =
  | "terminal"
  | "python"
  | "cargo"
  | "git"
  | "node"
  | "read"
  | "edit"
  | "search"
  | "web"
  | "mcp"
  | "thinking"
  | "tool";

export interface ThreadShell {
  id: ThreadId;
  projectId: ProjectId | null;
  title: string;
  createdBy: Actor;
  creationSource: CreationSource;
  providerInstanceId: ProviderInstanceId;
  modelSelection: ModelSelection;
  runtimeMode: RuntimeMode;
  interactionMode: InteractionMode;
  lineage: ThreadLineage;
  forkedFromThreadId?: ThreadId | null;
  forkedFromRunId?: RunId | null;
  status: ThreadStatus;
  activeActivity?: ThreadActivityKind;
  activeRunId: RunId | null;
  latestRunId: RunId | null;
  activeProviderThreadId: string | null;
  pendingRequestCount: number;
  itemCount: number;
  lastError: string | null;
  latestMessagePreview: string | null;
  createdAt: IsoDateTime;
  updatedAt: IsoDateTime;
  archivedAt: IsoDateTime | null;
  pinnedAt?: IsoDateTime;
  settledOverride?: "settled" | "active";
  settledAt?: IsoDateTime;
  unsettledAt?: IsoDateTime;
  snoozedUntil?: IsoDateTime;
  lastVisitedAt?: IsoDateTime;
  /** Server time of the latest activity worth surfacing as unread; auto-unread while newer than `lastVisitedAt`. */
  lastActivityAt?: IsoDateTime;
  unreadOverride?: boolean;
  tags?: string[];
  group?: ThreadGroup;
  workspace?: WorkspaceBinding;
  linkOrigin?: LinkOrigin;
  handoff?: ThreadHandoffRecord;
  goal?: ThreadGoal;
  sideChat?: boolean;
  queueHeld?: boolean;
  limitRecovery?: LimitRecoveryState;
  issues?: ThreadIssueLink[];
  pullRequests?: ThreadPullRequestLink[];
  sessionEpoch?: number;
  attachedTopicId?: TopicId;
  contextPolicy?: ThreadContextPolicy;
}

export interface RunRecord {
  id: RunId;
  threadId: ThreadId;
  ordinal: number;
  status: RunStatus;
  providerInstanceId: ProviderInstanceId;
  modelSelection: ModelSelection;
  runtimeMode: RuntimeMode;
  interactionMode: InteractionMode;
  createdBy: Actor;
  creationSource: CreationSource;
  parentRunId?: RunId;
  delegatedTaskId?: DelegatedTaskId;
  requestedAt: IsoDateTime;
  startedAt: IsoDateTime | null;
  completedAt: IsoDateTime | null;
  error: string | null;
  attachments?: ChatAttachment[];
  usage?: TokenUsage;
  queueOrder?: number;
  followsThreadSelection?: boolean;
  freshContext?: boolean;
  outputSchema?: unknown;
  structuredOutput?: unknown;
  delegationGrant?: DelegationGrant;
}

export type DelegatedNotification =
  | { kind: "delegated_task"; title: string; taskIds: DelegatedTaskId[]; parentRunId: RunId; status: RunStatus }
  | { kind: "delegated_question"; title: string; taskId: DelegatedTaskId; requestId: RequestId; requestKind: RuntimeRequestKind }
  | { kind: "result_recovery"; results: DelegatedResultRef[] }
  | { kind: "topic_ask"; askId: TopicAskId; sourceTopicId: TopicId; sourceTopicTitle: string; askedAt: IsoDateTime }
  | { kind: "topic_ask_answer"; askId: TopicAskId; targetTopicId: TopicId; targetTopicTitle: string; answeredAt: IsoDateTime; truncated: boolean; totalBytes?: number; answerItemId?: TurnItemId }
  | { kind: "topic_handoff_outgoing"; handoffId: TopicHandoffId; sourceTopicId: TopicId; sourceTopicTitle: string; targetTopicId: TopicId; targetTopicTitle: string; senderAgent: string; taskBrief: string; expectedOutput: string; status: TopicHandoffStatus; hopDepth: number; rootHandoffId: TopicHandoffId; createdAt: IsoDateTime }
  | { kind: "topic_handoff_incoming"; handoffId: TopicHandoffId; sourceTopicId: TopicId; sourceTopicTitle: string; targetTopicId: TopicId; targetTopicTitle: string; senderAgent: string; taskBrief: string; expectedOutput: string; hopDepth: number; rootHandoffId: TopicHandoffId; createdAt: IsoDateTime }
  | { kind: "topic_handoff_reply"; handoffId: TopicHandoffId; sourceTopicId: TopicId; sourceTopicTitle: string; targetTopicId: TopicId; targetTopicTitle: string; replySummary: string; deliverables?: TopicHandoffDeliverable[]; truncated: boolean; totalBytes?: number; replyItemId?: TurnItemId; repliedAt: IsoDateTime; acceptanceRequired?: boolean };

/** Identity of one delegated result: the task and the child run that produced it. */
export interface DelegatedResultRef {
  taskId: DelegatedTaskId;
  childRunId: RunId;
}

export type TurnItem =
  | {
      type: "user_message";
      id: TurnItemId;
      threadId: ThreadId;
      runId: RunId | null;
      createdBy: Actor;
      creationSource: CreationSource;
      senderThreadId?: ThreadId;
      notification?: DelegatedNotification;
      text: string;
      attachments?: ChatAttachment[];
      createdAt: IsoDateTime;
    }
  | {
      type: "assistant_message";
      id: TurnItemId;
      threadId: ThreadId;
      runId: RunId | null;
      text: string;
      streaming: boolean;
      createdAt: IsoDateTime;
      updatedAt: IsoDateTime;
    }
  | {
      type: "reasoning";
      id: TurnItemId;
      threadId: ThreadId;
      runId: RunId | null;
      text: string;
      streaming: boolean;
      createdAt: IsoDateTime;
      updatedAt: IsoDateTime;
    }
  | {
      type: "tool_call";
      id: TurnItemId;
      threadId: ThreadId;
      runId: RunId | null;
      nativeItemId?: string;
      toolName: string;
      input: unknown;
      output?: unknown;
      status: ToolCallStatus;
      exitCode?: number;
      detailsTruncated?: boolean;
      startedAt: IsoDateTime | null;
      completedAt: IsoDateTime | null;
      updatedAt: IsoDateTime;
    }
  | {
      type: "runtime_request";
      id: TurnItemId;
      threadId: ThreadId;
      runId: RunId | null;
      requestId: RequestId;
      kind: RuntimeRequestKind;
      status: RequestStatus;
      prompt?: string;
      reason?: string;
      questions?: UserInputQuestion[];
      decision?: ApprovalDecision;
      answers?: unknown;
      createdAt: IsoDateTime;
      resolvedAt: IsoDateTime | null;
    }
  | {
      type: "error";
      id: TurnItemId;
      threadId: ThreadId;
      runId: RunId | null;
      message: string;
      code?: string;
      retryable: boolean;
      createdAt: IsoDateTime;
    }
  | {
      type: "system_note";
      id: TurnItemId;
      threadId: ThreadId;
      runId: RunId | null;
      message: string;
      level: SystemNoteLevel;
      createdAt: IsoDateTime;
    }
  | {
      type: "secret_request";
      id: TurnItemId;
      threadId: ThreadId;
      runId: RunId | null;
      requestId: string;
      label: string;
      reason: string;
      kind?: string;
      delivery: SecretDeliveryMode;
      placeholder?: string;
      url?: string;
      fields?: SecretRequestField[];
      ttlSeconds: number;
      status: SecretRequestStatus;
      createdAt: IsoDateTime;
      resolvedAt: IsoDateTime | null;
    };

export interface RuntimeRequest {
  id: RequestId;
  threadId: ThreadId;
  runId: RunId | null;
  turnItemId?: TurnItemId;
  nativeRequestId?: string;
  kind: RuntimeRequestKind;
  status: RequestStatus;
  prompt?: string;
  reason?: string;
  toolName?: string;
  input?: unknown;
  questions?: UserInputQuestion[];
  decision?: ApprovalDecision;
  feedback?: string;
  answers?: unknown;
  answeredBy?: Actor;
  createdAt: IsoDateTime;
  resolvedAt: IsoDateTime | null;
}

export interface WorkspaceSnapshotRef {
  threadId: ThreadId;
  checkpointId?: string | null;
  layerfsCommitId?: string | null;
}

export type CandidatePromotionPolicy = "manual" | "lead";
export type CandidateGroupStatus = "running" | "ready" | "promoted" | "cancelled";

export interface CandidateVerifyResult {
  exitCode: number | null;
  passed: boolean;
  output: string;
}

export interface CandidateDiffStats {
  filesChanged: number;
  insertions: number;
  deletions: number;
}

export interface CandidateEntry {
  taskId: DelegatedTaskId;
  threadId: ThreadId;
  title: string;
  role: string | null;
  modelSelection: ModelSelection;
  status: RunStatus;
  summary: string | null;
  diffStats: CandidateDiffStats | null;
  verifyResult: CandidateVerifyResult | null;
  workspaceSnapshot: TaskWorkspaceSnapshot | null;
  eliminated: boolean;
}

export interface CandidateGroup {
  groupId: string;
  topicId: TopicId;
  baseLayerfsCommitId: string;
  promotionPolicy: CandidatePromotionPolicy;
  verifyCommand: string | null;
  status: CandidateGroupStatus;
  entries: CandidateEntry[];
  winnerTaskId: DelegatedTaskId | null;
  workspaceSnapshot: TaskWorkspaceSnapshot | null;
  createdAt: IsoDateTime;
}

export interface TaskWorkspaceSnapshot {
  layerfsCommitId: string;
  workspaceHandle: string;
  branch?: string | null;
}

export interface DelegatedTaskRecord {
  taskId: DelegatedTaskId;
  parentThreadId: ThreadId;
  parentRunId: RunId;
  childThreadId: ThreadId;
  childRunId: RunId | null;
  title: string;
  role?: string;
  modelSelection: ModelSelection;
  runtimeMode: RuntimeMode;
  interactionMode: InteractionMode;
  workState: DelegatedTaskWorkState;
  status: RunStatus;
  summary?: string;
  hasPendingQuestion: boolean;
  hasPendingApproval: boolean;
  clientRequestId?: string;
  wakePolicy?: DelegatedWakePolicy;
  completionDelivery?:
    | { state: "pending" | "disposed" }
    | { state: "claimed" | "delivered"; runId: RunId }
    | { state: "acknowledged"; observedByRunId: RunId | null };
  observedByParentRunId?: RunId;
  notificationDisposedAt?: IsoDateTime | null;
  preset?: DelegatedTaskPreset;
  acceptance?: DelegatedAcceptance;
  reviewTarget?: DelegatedReviewTarget;
  createdAt: IsoDateTime;
  updatedAt: IsoDateTime;
  completedAt: IsoDateTime | null;
}

/** The Worker preset as it was applied to one delegation; later edits never change it. */
export interface DelegatedTaskPreset {
  presetId: string;
  name: string;
  revision: number;
  responsibility: string;
  /** `delegate_task` fields set explicitly instead of taken from the preset. */
  overrides?: string[];
}

export interface ThreadItemsPage {
  items: TurnItem[];
  hasEarlierItems: boolean;
  totalItemCount: number;
  earliestLoadedItemId?: TurnItemId;
  encodedBytes?: number;
  userTurnCount?: number;
}

export interface ThreadImportSource {
  environmentId: EnvironmentId;
  threadId: ThreadId;
  continuationRunId: RunId | null;
}

export interface ThreadDetail {
  candidateGroups?: CandidateGroup[];
  thread: ThreadShell;
  importSource?: ThreadImportSource;
  runs: RunRecord[];
  items: TurnItem[];
  pendingRequests: RuntimeRequest[];
  delegatedTasks: DelegatedTaskRecord[];
  delegationContexts?: DelegationContextRecord[];
  checkpoints: CheckpointRecord[];
  hasEarlierItems?: boolean;
  totalItemCount?: number;
  earliestLoadedItemId?: TurnItemId;
  seq: number;
}

export type AggregateKind = "project" | "thread" | "topic";

export type CommandReceiptStatus = "accepted" | "rejected";

export interface CommandReceipt {
  commandId: CommandId;
  aggregateKind: AggregateKind;
  aggregateId: string;
  commandType: string;
  acceptedAt: IsoDateTime;
  resultSequence: number;
  status: CommandReceiptStatus;
  error?: string;
}

export type OrchestrationCommand =
  | {
      type: "projectCreate";
      commandId: CommandId;
      projectId: ProjectId;
      title: string;
      workspaceRoot: string;
      defaultModelSelection?: ModelSelection;
    }
  | {
      type: "projectUpdate";
      commandId: CommandId;
      projectId: ProjectId;
      title?: string;
      defaultModelSelection?: ModelSelection;
      clearDefaultModel?: boolean;
    }
  | {
      type: "projectDelete";
      commandId: CommandId;
      projectId: ProjectId;
    }
  | {
      type: "threadCreate";
      commandId: CommandId;
      threadId: ThreadId;
      projectId?: ProjectId | null;
      title: string;
      modelSelection: ModelSelection;
      runtimeMode: RuntimeMode;
      interactionMode: InteractionMode;
      createdBy: Actor;
      creationSource: CreationSource;
      initialText?: string;
      worktreeBaseRef?: string;
      worktreeBranch?: WorktreeBranch;
      worktreePullRequest?: WorktreePullRequest;
      worktreeRepositories?: string[];
      workspaceMode?: WorkspaceMode;
      workspaceBackend?: WorkspaceBackendKind;
      linkOrigin?: LinkOrigin;
      outputSchema?: unknown;
    }
  | {
      type: "threadUpdate";
      commandId: CommandId;
      threadId: ThreadId;
      title?: string;
      pinned?: boolean;
      modelSelection?: ModelSelection;
      runtimeMode?: RuntimeMode;
      interactionMode?: InteractionMode;
    }
  | {
      type: "threadFork";
      commandId: CommandId;
      sourceThreadId: ThreadId;
      newThreadId: ThreadId;
      upToRunId?: RunId;
      title?: string;
      workspaceMode?: WorkspaceMode;
      workspaceBackend?: WorkspaceBackendKind;
      sideChat?: boolean;
    }
  | {
      type: "threadMergeFork";
      commandId: CommandId;
      forkThreadId: ThreadId;
      targetThreadId?: ThreadId;
      summary?: string;
      sourceRunId?: RunId;
      sourceItemId?: TurnItemId;
    }
  | {
      type: "threadSettle";
      commandId: CommandId;
      threadId: ThreadId;
    }
  | {
      type: "threadUnsettle";
      commandId: CommandId;
      threadId: ThreadId;
    }
  | {
      type: "threadSnooze";
      commandId: CommandId;
      threadId: ThreadId;
      until: IsoDateTime;
    }
  | {
      type: "threadUnsnooze";
      commandId: CommandId;
      threadId: ThreadId;
    }
  | {
      type: "threadVisit";
      commandId: CommandId;
      threadId: ThreadId;
    }
  | {
      type: "threadMarkUnread";
      commandId: CommandId;
      threadId: ThreadId;
    }
  | {
      type: "threadTagSet";
      commandId: CommandId;
      threadId: ThreadId;
      tags: string[];
    }
  | {
      type: "threadGroupSet";
      commandId: CommandId;
      threadId: ThreadId;
      group: ThreadGroup | null;
      expectedGroupId?: string;
    }
  | {
      type: "threadArchive";
      commandId: CommandId;
      threadId: ThreadId;
    }
  | {
      type: "threadUnarchive";
      commandId: CommandId;
      threadId: ThreadId;
    }
  | {
      type: "threadDelete";
      commandId: CommandId;
      threadId: ThreadId;
      onlyIfUnused?: boolean;
    }
  | {
      type: "runSendMessage";
      commandId: CommandId;
      threadId: ThreadId;
      runId: RunId;
      text: string;
      createdBy: Actor;
      creationSource: CreationSource;
      senderThreadId?: ThreadId;
      modelSelection?: ModelSelection;
      queueIfRunning?: boolean;
      freshContext?: boolean;
      restartActive?: boolean;
      attachments?: ChatAttachment[];
      outputSchema?: unknown;
    }
  | {
      type: "runSubmitOutput";
      commandId: CommandId;
      threadId: ThreadId;
      runId: RunId;
      output: unknown;
    }
  | {
      type: "runSteer";
      commandId: CommandId;
      threadId: ThreadId;
      targetRunId: RunId;
      text: string;
      createdBy: Actor;
      creationSource: CreationSource;
    }
  | {
      type: "runInterrupt";
      commandId: CommandId;
      threadId: ThreadId;
      runId?: RunId;
      reason?: string;
      holdQueue?: boolean;
    }
  | {
      type: "threadForceStop";
      commandId: CommandId;
      threadId: ThreadId;
      runId?: RunId;
    }
  | {
      type: "queueResume";
      commandId: CommandId;
      threadId: ThreadId;
    }
  | {
      type: "runStartQueued";
      commandId: CommandId;
      threadId: ThreadId;
      runId: RunId;
    }
  | {
      type: "runCancelQueued";
      commandId: CommandId;
      threadId: ThreadId;
      runId: RunId;
    }
  | {
      type: "runPromoteQueuedToSteer";
      commandId: CommandId;
      threadId: ThreadId;
      runId: RunId;
    }
  | {
      type: "runEditQueued";
      commandId: CommandId;
      threadId: ThreadId;
      runId: RunId;
      text: string;
      attachments?: ChatAttachment[];
      modelSelection?: ModelSelection;
    }
  | {
      type: "runReorderQueued";
      commandId: CommandId;
      threadId: ThreadId;
      runIds: RunId[];
    }
  | {
      type: "runtimeRequestRespond";
      commandId: CommandId;
      threadId: ThreadId;
      requestId: RequestId;
      decision?: ApprovalDecision;
      feedback?: string;
      answers?: unknown;
      answeredBy: Actor;
    }
  | {
      type: "threadUserInputDismiss";
      commandId: CommandId;
      threadId: ThreadId;
      requestId: RequestId;
    }
  | {
      type: "delegatedTaskCreate";
      commandId: CommandId;
      taskId: DelegatedTaskId;
      parentThreadId: ThreadId;
      parentRunId: RunId;
      childThreadId: ThreadId;
      childRunId: RunId;
      title: string;
      task: string;
      role?: string;
      modelSelection: ModelSelection;
      runtimeMode: RuntimeMode;
      interactionMode: InteractionMode;
      clientRequestId?: string;
      isolation?: WorkspaceMode;
      workspaceBackend?: WorkspaceBackendKind;
      wakePolicy?: DelegatedWakePolicy;
      targetProjectId?: ProjectId;
      targetThreadId?: ThreadId;
      contextPolicy?: ThreadContextPolicy;
      acceptance?: DelegatedAcceptancePolicy;
      reviewsTaskId?: DelegatedTaskId;
      fromSnapshot?: WorkspaceSnapshotRef | null;
    }
  | {
      type: "delegatedTaskCancel";
      commandId: CommandId;
      parentThreadId: ThreadId;
      taskId: DelegatedTaskId;
      reason?: string;
    }
  | {
      type: "delegatedTaskUpdateWakePolicy";
      commandId: CommandId;
      parentThreadId: ThreadId;
      taskId: DelegatedTaskId;
      wakePolicy: DelegatedWakePolicy;
    }
  | {
      type: "delegatedTaskDisposeNotification";
      commandId: CommandId;
      parentThreadId: ThreadId;
      taskId: DelegatedTaskId;
    }
  | {
      type: "delegatedTaskAcknowledgeCompletion";
      commandId: CommandId;
      taskId: DelegatedTaskId;
    }
  | {
      type: "delegatedTaskRecordAcceptance";
      commandId: CommandId;
      taskId: DelegatedTaskId;
      childRunId: RunId;
      revision?: string;
      state: DelegatedAcceptanceState;
      actor: DelegatedAcceptor;
      actorThreadId?: ThreadId;
      note?: string;
    }
  | {
      type: "leadResummarize";
      commandId: CommandId;
      threadId: ThreadId;
      runId: RunId;
      results: DelegatedResultRef[];
    }
  | {
      type: "checkpointRollback";
      commandId: CommandId;
      threadId: ThreadId;
      runId: RunId;
    }
  | {
      type: "threadGoalUpdate";
      commandId: CommandId;
      threadId: ThreadId;
      action: ThreadGoalAction;
    }
  | {
      type: "threadCompact";
      commandId: CommandId;
      threadId: ThreadId;
      summary?: string | null;
    }
  | {
      type: "secretRequestRecord";
      commandId: CommandId;
      threadId: ThreadId;
      runId: RunId | null;
      turnItemId: TurnItemId;
      requestId: string;
      label: string;
      reason: string;
      kind?: string;
      delivery: SecretDeliveryMode;
      placeholder?: string;
      url?: string;
      fields?: SecretRequestField[];
      ttlSeconds: number;
      status: SecretRequestStatus;
      resolvedAt?: IsoDateTime | null;
    }
  | {
      type: "topicCreate";
      commandId: CommandId;
      topicId: TopicId;
      slug: string;
      title: string;
      briefMd?: string;
      leadThreadId: ThreadId;
      providerInstanceId: ProviderInstanceId;
      modelSelection: ModelSelection;
      leadMode?: TopicLeadMode;
      strictEnforcement?: boolean;
      workerRuntimeCeiling?: RuntimeMode;
      maxAutoTurnsPerHumanTurn?: number;
      projects?: TopicProjectLinkInput[];
    }
  | {
      type: "topicDreamNow";
      commandId: CommandId;
      topicId: TopicId;
    }
  | {
      type: "topicMemoryPromotionReview";
      commandId: CommandId;
      topicId: TopicId;
      entryId: TopicMemoryEntryId;
      expectedRevision: number;
      accept: boolean;
    }
  | {
      type: "topicUpdate";
      commandId: CommandId;
      topicId: TopicId;
      expectedRevision?: number;
      title?: string;
      leadMode?: TopicLeadMode;
      strictEnforcement?: boolean;
      workerRuntimeCeiling?: RuntimeMode;
      automationPaused?: boolean;
      autoDreamEnabled?: boolean;
      maxAutoTurnsPerHumanTurn?: number;
      defaultModelSelection?: ModelSelection;
      clearDefaultModel?: boolean;
      status?: TopicStatus;
    }
  | {
      type: "topicArchive";
      commandId: CommandId;
      topicId: TopicId;
    }
  | {
      type: "topicBriefUpdate";
      commandId: CommandId;
      topicId: TopicId;
      briefMd: string;
      expectedBriefRevision: number;
    }
  | {
      type: "topicLinkProject";
      commandId: CommandId;
      topicId: TopicId;
      projectId: ProjectId;
      isPrimary?: boolean;
      note?: string;
    }
  | {
      type: "topicUnlinkProject";
      commandId: CommandId;
      topicId: TopicId;
      projectId: ProjectId;
    }
  | {
      type: "topicMemoryUpsert";
      commandId: CommandId;
      topicId: TopicId;
      slug: string;
      kind: TopicMemoryKind;
      summary?: string;
      injectionScope?: TopicMemoryInjectionScope;
      content: string;
      author: TopicMemoryAuthor;
      locked?: boolean;
      expectedRevision?: number;
      sourceAnchors?: TopicMemorySourceAnchor[];
      eventDate?: string;
      reviewAfter?: string;
      projectId?: ProjectId;
    }
  | {
      type: "topicMemorySupersede";
      commandId: CommandId;
      topicId: TopicId;
      entryId: TopicMemoryEntryId;
      author: TopicMemoryAuthor;
      expectedRevision: number;
    }
  | {
      type: "topicMemoryRestore";
      commandId: CommandId;
      topicId: TopicId;
      entryId: TopicMemoryEntryId;
      author: TopicMemoryAuthor;
      expectedRevision: number;
    }
  | {
      type: "topicMemoryCandidatePropose";
      commandId: CommandId;
      candidateId: TopicMemoryCandidateId;
      topicId: TopicId;
      sourceThreadId: ThreadId;
      sourceMessageId: TurnItemId;
    }
  | {
      type: "topicMemoryCandidateConfirm";
      commandId: CommandId;
      topicId: TopicId;
      candidateId: TopicMemoryCandidateId;
      slug?: string;
      kind?: TopicMemoryKind;
      content?: string;
      projectId?: ProjectId;
      clearProjectId?: boolean;
      locked?: boolean;
      expectedRevision?: number;
    }
  | {
      type: "topicMemoryCandidateDiscard";
      commandId: CommandId;
      topicId: TopicId;
      candidateId: TopicMemoryCandidateId;
    }
  | {
      type: "topicAttachThread";
      commandId: CommandId;
      topicId: TopicId;
      threadId: ThreadId;
    }
  | {
      type: "topicDetachThread";
      commandId: CommandId;
      topicId: TopicId;
      threadId: ThreadId;
    }
  | {
      type: "topicLeadRolloverSession";
      commandId: CommandId;
      topicId: TopicId;
      modelSelection?: ModelSelection;
      reason?: string;
    }
  | {
      type: "topicBroadcastMessage";
      commandId: CommandId;
      topicId: TopicId;
      runId: RunId;
      text: string;
      queueIfRunning?: boolean;
      attachments?: ChatAttachment[];
    };

export type OrchestrationEvent =
  | { type: "projectUpserted"; project: ProjectShell }
  | { type: "projectDeleted"; projectId: ProjectId }
  | { type: "threadCreated"; thread: ThreadShell }
  | { type: "threadUpdated"; thread: ThreadShell }
  | { type: "threadDeleted"; threadId: ThreadId }
  | { type: "runUpdated"; run: RunRecord }
  | { type: "turnItemUpserted"; item: TurnItem }
  | { type: "runtimeRequestUpdated"; request: RuntimeRequest }
  | { type: "delegatedTaskUpdated"; task: DelegatedTaskRecord }
  | { type: "topicCreated"; topic: TopicShell }
  | { type: "topicUpdated"; topic: TopicShell }
  | { type: "topicProjectLinked"; topic: TopicShell; binding: TopicProjectBinding }
  | { type: "topicProjectUnlinked"; topic: TopicShell; projectId: ProjectId }
  | {
      type: "topicMemoryChanged";
      topicId: TopicId;
      topicRevision: number;
      entry: TopicMemoryEntry;
      history: TopicMemoryHistoryRecord;
    }
  | { type: "topicThreadAttachmentChanged"; topicId: TopicId; thread: ThreadShell }
  | { type: "delegationContextUpdated"; context: DelegationContextRecord };

export type EffectLane = "turnStart" | "control" | "notification";

export type OutboxEffect =
  | {
      type: "startTurn";
      threadId: ThreadId;
      runId: RunId;
      prompt: string;
    }
  | {
      type: "steerTurn";
      sessionId: SessionId;
      threadId: ThreadId;
      runId: RunId;
      itemId: TurnItemId;
    }
  | {
      type: "interruptTurn";
      sessionId: SessionId;
      threadId: ThreadId;
      runId: RunId;
    }
  | {
      type: "respondRuntimeRequest";
      sessionId: SessionId;
      threadId: ThreadId;
      requestId: RequestId;
      decision?: ApprovalDecision;
      feedback?: string;
      answers?: unknown;
    }
  | {
      type: "closeSession";
      sessionId: SessionId;
      threadId: ThreadId;
    }
  | {
      type: "deliverDelegatedResult";
      parentThreadId: ThreadId;
      parentRunId: RunId;
      taskId: DelegatedTaskId;
    }
  | {
      type: "notifyDelegatedQuestion";
      parentThreadId: ThreadId;
      taskId: DelegatedTaskId;
      requestId: RequestId;
    }
  | {
      type: "captureCheckpoint";
      threadId: ThreadId;
      runId: RunId;
    };

export type AttentionRequestKind =
  | "command"
  | "file_change"
  | "file_read"
  | "permission"
  | "mcp_elicitation"
  | "user_input"
  | "secret_request"
  | "automation_paused"
  | "summary_interrupted"
  | "topic_ask_approval"
  | "topic_handoff_approval"
  | "acceptance_decision";

export interface AcceptanceDecisionAttention {
  taskId: DelegatedTaskId;
  childRunId: RunId;
  /** Checkpoint tree SHA the evidence was checked against, when available. */
  revision?: string;
  /** True when evidence has no missing required items and Accept is allowed. */
  canAccept: boolean;
  /** Number of missing required evidence items. */
  missingCount?: number;
  /** 1-based attempt number in the logical rework chain, when tracked. */
  attempt?: number;
  reworkAttemptsUsed?: number;
  maxReworkAttempts?: number;
  noProgressStreak?: number;
  /** Set when this decision was escalated because bounded rework halted. */
  stopReason?: DelegatedReworkStopReason;
  /** Distinct revisions recorded across attempts in this logical chain (oldest first). */
  priorRevisions?: string[];
}

export interface PendingAttentionItem {
  threadId: ThreadId;
  topicId?: TopicId;
  targetEnvironmentId?: EnvironmentId;
  requestKind: AttentionRequestKind;
  requestId: string;
  title: string;
  summary?: string;
  createdAt: IsoDateTime;
  /** Set only for `summary_interrupted`; `requestId` is then the task id. */
  interruptedSummary?: InterruptedSummary;
  /** Set only for `automation_paused`. */
  pauseReason?: AutomationPauseReason;
  /** Set only for `topic_ask_approval`. */
  topicAsk?: TopicAskApprovalSummary;
  /** Set only for `topic_handoff_approval`. */
  topicHandoff?: TopicHandoffApprovalSummary;
  /** Set only for `acceptance_decision`; `requestId` identifies `(taskId, childRunId, revision)`. */
  acceptanceDecision?: AcceptanceDecisionAttention;
}

export interface InterruptedSummary {
  /** Result version to pass back in `leadResummarize`. */
  childRunId: RunId;
  /** Queued or running re-summarize turn that already covers this result. */
  recoveryRunId?: RunId;
}

export type ShellStreamMessage =
  | {
      type: "snapshot";
      seq: number;
      projects: ProjectShell[];
      threads: ThreadShell[];
      topics?: TopicShell[];
      pendingAttention?: PendingAttentionItem[];
    }
  | {
      type: "projectUpserted";
      seq: number;
      project: ProjectShell;
    }
  | {
      type: "projectRemoved";
      seq: number;
      projectId: ProjectId;
    }
  | {
      type: "threadUpserted";
      seq: number;
      thread: ThreadShell;
    }
  | {
      type: "threadRemoved";
      seq: number;
      threadId: ThreadId;
    }
  | {
      type: "topicUpserted";
      seq: number;
      topic: TopicShell;
    }
  | {
      type: "topicMemoryCandidateUpdated";
      seq: number;
      candidate: TopicMemoryCandidate;
    }
  | {
      type: "attentionUpdated";
      seq: number;
      items: PendingAttentionItem[];
    }
  | {
      type: "synchronized";
      seq: number;
    };

export interface ThreadPreviewState {
  threadId: ThreadId;
  active: boolean;
  tabId?: string;
  url?: string;
  title?: string;
  viewportWidth?: number;
  viewportHeight?: number;
  updatedAt: IsoDateTime;
}

export type ThreadStreamMessage =
  | {
      type: "snapshot";
      seq: number;
      detail: ThreadDetail;
    }
  | {
      type: "threadUpdated";
      seq: number;
      thread: ThreadShell;
    }
  | {
      type: "runUpdated";
      seq: number;
      run: RunRecord;
    }
  | {
      type: "itemUpserted";
      seq: number;
      item: TurnItem;
    }
  | {
      type: "textDelta";
      seq: number;
      threadId: ThreadId;
      runId: RunId | null;
      itemId: TurnItemId;
      delta: string;
      isReasoning: boolean;
    }
  | {
      type: "requestUpdated";
      seq: number;
      request: RuntimeRequest;
    }
  | {
      type: "delegatedTaskUpdated";
      seq: number;
      task: DelegatedTaskRecord;
    }
  | {
      type: "delegationContextUpdated";
      seq: number;
      context: DelegationContextRecord;
    }
  | {
      type: "previewStateUpdated";
      seq: number;
      state: ThreadPreviewState;
    }
  | {
      type: "synchronized";
      seq: number;
    };

// --- rpc.rs ---

export const PROTOCOL_VERSION = 1;

export const AUTH_SCOPES = [
  "orchestration:read",
  "orchestration:operate",
  "providers:manage",
  "access:read",
  "access:write",
  "preview:operate",
  "terminal:read",
] as const;
export type AuthScope = typeof AUTH_SCOPES[number];

export interface EnvironmentDescriptor {
  environmentId: EnvironmentId;
  name: string;
  version: string;
  protocolVersion: number;
  listenAddr: string;
  requiresPairing: boolean;
  serverPublicKey?: string;
  providers: ProviderInstanceDescriptor[];
}

export interface PairingInvite {
  id: string;
  code: string;
  label?: string;
  scopes: AuthScope[];
  maxRuntimeMode: RuntimeMode;
  serverPublicKey?: string;
  createdAt: IsoDateTime;
  expiresAt: IsoDateTime;
}

export interface PairingExchangeRequest {
  code: string;
  deviceLabel: string;
  deviceOs?: string;
  deviceType?: string;
}

export interface PairingExchangeResponse {
  sessionId: SessionId;
  accessToken: string;
  environment: EnvironmentDescriptor;
  scopes: AuthScope[];
  maxRuntimeMode: RuntimeMode;
  expiresAt: IsoDateTime;
}

export interface WsTicketResponse {
  ticket: string;
  expiresAt: IsoDateTime;
  scopes: AuthScope[];
}

export interface SessionInfo {
  sessionId: SessionId;
  deviceLabel: string;
  deviceOs?: string;
  deviceType?: string;
  scopes: AuthScope[];
  maxRuntimeMode: RuntimeMode;
  issuedAt: IsoDateTime;
  expiresAt: IsoDateTime;
  lastConnectedAt: IsoDateTime | null;
  revokedAt: IsoDateTime | null;
  current: boolean;
}

export interface RpcError {
  code: string;
  message: string;
  retryable: boolean;
  details?: unknown;
}

export type AdvertisedEndpointKind = "loopback" | "lan" | "tailscale";

export interface AdvertisedEndpoint {
  url: string;
  kind: AdvertisedEndpointKind;
  label: string;
  tls: boolean;
}

export interface AdvertisedEndpointsResponse {
  endpoints: AdvertisedEndpoint[];
}

export type UpdateChannel = "stable" | "nightly";

export interface ServerUpdateStatus {
  channel: UpdateChannel;
  currentVersion: string;
  currentCommitSha?: string | null;
  latestVersion?: string | null;
  latestCommitSha?: string | null;
  updateAvailable: boolean;
  releaseUrl?: string | null;
  publishedAt?: string | null;
  canSelfRestart: boolean;
  target: string;
}

export interface ServerUpdateRequest {
  version?: string;
  channel?: UpdateChannel;
  restart?: boolean;
}

export interface ServerUpdateChannelRequest {
  channel: UpdateChannel;
}

export interface ServerUpdateChannelResponse {
  channel: UpdateChannel;
  currentVersion: string;
  currentCommitSha?: string | null;
  canSelfRestart: boolean;
}

export interface ServerUpdateResponse {
  channel: UpdateChannel;
  previousVersion: string;
  previousCommitSha?: string | null;
  targetVersion: string;
  targetCommitSha?: string | null;
  updated: boolean;
  restarting: boolean;
}

// --- settings.rs ---

export interface ProviderSpecificOptions {
  geminiDir?: string | null;
}

export interface ProviderSettingsEntry {
  driver: ProviderDriverKind;
  enabled: boolean;
  displayName?: string | null;
  command?: string | null;
  args?: string[];
  env?: Record<string, string>;
  defaultModel?: string | null;
  options?: ProviderSpecificOptions;
}

export type OrchestratorMode = "v1" | "v2";

export interface ServerSettings {
  defaultRuntimeMode: RuntimeMode;
  defaultWorkspaceMode: WorkspaceMode;
  defaultWorkspaceBackend?: WorkspaceBackendKind;
  orchestratorMode?: OrchestratorMode;
  autoTitleEnabled: boolean;
  keepAwakeWhileAgentsWork: boolean;
  continueThreadsAfterServerUpdate: boolean;
  allowPeerClientPairing: boolean;
  automaticGitFetchInterval: number;
  providers?: Record<string, ProviderSettingsEntry>;
  layerfsBin?: string | null;
  layerfsRoot?: string | null;
  layerfsIdleUnmountMinutes?: number | null;
  customInstructions: string | null;
  autoCompactThresholdTokens?: number | null;
  autoCompactIdleMinutes?: number | null;
}

export type McpTransport =
  | {
      type: "stdio";
      command: string;
      args: string[];
      env: Record<string, string>;
    }
  | {
      type: "http";
      url: string;
      headers: Record<string, string>;
    };

export interface McpServerConfig {
  id: string;
  name: string;
  transport: McpTransport;
  enabled: boolean;
  createdAt: IsoDateTime;
  updatedAt: IsoDateTime;
}

/** A reusable Worker role saved in the Lead's environment. It only fills or narrows delegations. */
export interface WorkerPreset {
  id: string;
  name: string;
  responsibility: string;
  modelSelection?: ModelSelection;
  /** Upper bound for the Worker's runtime mode. */
  runtimeCeiling?: RuntimeMode;
  interactionMode?: InteractionMode;
  isolation?: WorkspaceMode;
  blind: boolean;
  revision: number;
  createdAt: IsoDateTime;
  updatedAt: IsoDateTime;
}

/** Editable preset fields; update replaces all of them. */
export interface WorkerPresetInput {
  name: string;
  responsibility: string;
  modelSelection?: ModelSelection;
  runtimeCeiling?: RuntimeMode;
  interactionMode?: InteractionMode;
  isolation?: WorkspaceMode;
  blind: boolean;
}

export type McpServerProbeStatus = "connected" | "disabled" | "error";

export interface McpProbeToolSummary {
  name: string;
  description?: string | null;
}

export interface McpServerProbeResult {
  serverId: string;
  name: string;
  ok: boolean;
  status: McpServerProbeStatus;
  toolCount: number;
  tools: McpProbeToolSummary[];
  latencyMs: number;
  error: string | null;
}

export type ScheduledThreadStrategy = "reuse" | "new_thread";

export interface ScheduledTaskRecord {
  id: string;
  projectId: ProjectId | null;
  threadId: ThreadId | null;
  name: string;
  cronExpression: string | null;
  runAt: IsoDateTime | null;
  prompt: string;
  enabled: boolean;
  threadStrategy?: ScheduledThreadStrategy;
  modelSelection?: ModelSelection;
  runtimeMode?: RuntimeMode;
  workspaceMode?: WorkspaceMode;
  lastRunAt: IsoDateTime | null;
  nextRunAt: IsoDateTime | null;
  lastError: string | null;
  createdAt: IsoDateTime;
  updatedAt: IsoDateTime;
}

export interface AuthorizedSessionInfo {
  sessionId: SessionId;
  label: string;
  deviceOs?: string | null;
  deviceType?: string | null;
  scopes: AuthScope[];
  maxRuntimeMode: RuntimeMode;
  createdAt: IsoDateTime;
  expiresAt?: IsoDateTime | null;
  lastSeenAt: IsoDateTime | null;
  revokedAt: IsoDateTime | null;
}

export interface CreateInviteResponse {
  code: string;
  expiresAt: IsoDateTime;
  label: string | null;
  maxRuntimeMode: RuntimeMode;
  serverPublicKey?: string;
}

export type CommandOutputKind = "replace" | "append";

export type TerminalContinuation = "escape" | "intermediate" | "csi" | "osc" | "stringControl";

export interface TerminalReplayOptions {
  sessionGeneration?: string;
  afterSequence?: number;
  maxHistoryBytes?: number;
}

export interface VcsBranchSnapshot {
  isRepo: boolean;
  current: string | null;
}
export interface VcsStatusSnapshot {
  status: GitStatusSnapshot;
  branches: GitBranchesSnapshot;
  checkpoints: CheckpointRecord[];
}

export type WsClientFrame =
  | { type: "subscribeVcsBranch"; threadId: ThreadId; subscriptionId: string }
  | { type: "subscribeVcsStatus"; threadId: ThreadId; subscriptionId: string }
  | { type: "subscribePullRequest"; threadId: ThreadId; subscriptionId: string }
  | { type: "unsubscribeVcsBranch"; threadId: ThreadId; subscriptionId: string }
  | { type: "unsubscribeVcsStatus"; threadId: ThreadId; subscriptionId: string }
  | { type: "unsubscribePullRequest"; threadId: ThreadId; subscriptionId: string }
  | { type: "subscribeShell"; afterSeq?: number }
  | { type: "unsubscribeShell" }
  | { type: "subscribeThread"; threadId: ThreadId; afterSeq?: number }
  | { type: "unsubscribeThread"; threadId: ThreadId }
  | {
      type: "subscribeCommandOutput";
      threadId: ThreadId;
      itemId: TurnItemId;
      afterSeq?: number;
    }
  | {
      type: "unsubscribeCommandOutput";
      threadId: ThreadId;
      itemId: TurnItemId;
    }
  | { type: "dispatchCommand"; requestId: string; command: OrchestrationCommand }
  | ({ type: "terminalAttach" | "terminalObserve"; threadId: ThreadId; terminalId: TerminalId } & TerminalReplayOptions)
  | { type: "terminalInput"; terminalId: TerminalId; sessionGeneration: string; data: string }
  | { type: "terminalResize"; terminalId: TerminalId; sessionGeneration: string; cols: number; rows: number }
  | { type: "terminalDetach"; terminalId: TerminalId }
  | {
      type: "subscribePeerThread";
      linkId: PeerLinkId;
      remoteThreadId: ThreadId;
      afterSeq?: number;
    }
  | {
      type: "unsubscribePeerThread";
      linkId: PeerLinkId;
      remoteThreadId: ThreadId;
    }
  | { type: "ping"; ts: number };

export type WsServerFrame =
  | { type: "gitActionProgress"; threadId: ThreadId; actionId: string; phase: string; hook?: GitHookProgress }
  | { type: "vcsBranch"; threadId: ThreadId; subscriptionId: string; snapshot: VcsBranchSnapshot | null }
  | { type: "vcsStatus"; threadId: ThreadId; subscriptionId: string; snapshot: VcsStatusSnapshot | null }
  | { type: "pullRequestStatus"; threadId: ThreadId; subscriptionId: string; snapshot: ThreadPullRequestSnapshot }
  | { type: "shellEvent"; message: ShellStreamMessage }
  | { type: "threadEvent"; threadId: ThreadId; message: ThreadStreamMessage }
  | {
      type: "commandOutput";
      threadId: ThreadId;
      itemId: TurnItemId;
      seq: number;
      kind: CommandOutputKind;
      text: string;
      truncated: boolean;
      running: boolean;
    }
  | { type: "commandResult"; requestId: string; receipt: CommandReceipt }
  | { type: "error"; requestId?: string; error: RpcError }
  | { type: "terminalOutput"; terminalId: TerminalId; data: string; sequence: number; sessionGeneration: string; replace: boolean; continuation?: TerminalContinuation; alternateScreen?: number; privateModes?: string }
  | { type: "terminalExit"; terminalId: TerminalId; exitCode: number | null }
  | {
      type: "peerThreadEvent";
      linkId: PeerLinkId;
      remoteThreadId: ThreadId;
      message: ThreadStreamMessage;
    }
  | { type: "pong"; ts: number };

// --- adapter inputs ---

export type LeadGatingPolicy = "coordinator-read-only";

export type SessionOpenDisposition = "resumed" | "created" | "unconfirmed";

export interface ProviderOpenSessionOutput {
  nativeThreadId: string;
  disposition: SessionOpenDisposition;
}

export interface ProviderRuntimePolicy {
  runtimeMode: RuntimeMode;
  interactionMode: InteractionMode;
  cwd: string | null;
  maxRuntimeMode?: RuntimeMode;
  env: Record<string, string>;
  leadGating?: LeadGatingPolicy;
  isolateExternalMcp?: boolean;
}

export interface ProviderOpenSessionInput {
  sessionId: SessionId;
  threadId: ThreadId;
  modelSelection: ModelSelection;
  runtimePolicy: ProviderRuntimePolicy;
  nativeThreadId?: string;
  extraMcpServers?: McpServerConfig[];
  developerInstructions?: string;
}

// --- adapter.rs ---

export type SessionActivityState = "idle" | "running" | "requires_action";

export interface ProviderRateLimitWindow {
  windowId: string;
  label?: string;
  usedPercent?: number;
  remaining?: number;
  limit?: number;
  resetsAt?: string;
  status?: string;
}

export type SubagentEventKind = "snapshot" | "progress" | "output";

export type ProviderEvent =
  | {
      type: "turnStarted";
      threadId: ThreadId;
      runId: RunId;
      nativeTurnId?: string;
      startedAt: IsoDateTime;
    }
  | {
      type: "textDelta";
      threadId: ThreadId;
      runId: RunId;
      itemId: TurnItemId;
      delta: string;
    }
  | {
      type: "reasoningDelta";
      threadId: ThreadId;
      runId: RunId;
      itemId: TurnItemId;
      delta: string;
    }
  | {
      type: "toolCallStarted";
      threadId: ThreadId;
      runId: RunId;
      itemId: TurnItemId;
      nativeItemId?: string;
      toolName: string;
      input: unknown;
      startedAt: IsoDateTime;
    }
  | {
      type: "toolCallUpdated";
      threadId: ThreadId;
      runId: RunId;
      itemId: TurnItemId;
      output?: unknown;
      status: ToolCallStatus;
      updatedAt: IsoDateTime;
    }
  | {
      type: "toolCallCompleted";
      threadId: ThreadId;
      runId: RunId;
      itemId: TurnItemId;
      output?: unknown;
      exitCode?: number;
      status: ToolCallStatus;
      completedAt: IsoDateTime;
    }
  | {
      type: "runtimeRequestOpened";
      threadId: ThreadId;
      runId: RunId;
      requestId: RequestId;
      nativeRequestId?: string;
      kind: RuntimeRequestKind;
      prompt?: string;
      reason?: string;
      toolName?: string;
      input?: unknown;
      questions: UserInputQuestion[];
      createdAt: IsoDateTime;
    }
  | {
      type: "turnSettled";
      threadId: ThreadId;
      runId: RunId;
      nativeTurnId?: string;
      summary?: string;
      usage?: TokenUsage;
      completedAt: IsoDateTime;
    }
  | {
      type: "turnFailed";
      threadId: ThreadId;
      runId: RunId;
      nativeTurnId?: string;
      message: string;
      code?: string;
      retryable: boolean;
      failedAt: IsoDateTime;
    }
  | {
      type: "contextCompacted";
      sessionId: SessionId;
      threadId: ThreadId;
      runId?: RunId;
      reason?: string;
      compactedAt: IsoDateTime;
    }
  | {
      type: "sessionClosed";
      sessionId: SessionId;
      threadId: ThreadId;
      reason?: string;
      closedAt: IsoDateTime;
    }
  | {
      type: "sessionActivityChanged";
      sessionId: SessionId;
      threadId: ThreadId;
      state: SessionActivityState;
      backgroundTaskCount: number;
    }
  | {
      type: "usageUpdated";
      sessionId: SessionId;
      threadId: ThreadId;
      runId?: RunId;
      usage: TokenUsage;
      modelUsage?: Record<string, TokenUsage>;
      delta?: TokenUsage;
      scopeId?: string;
    }
  | {
      type: "rateLimitsUpdated";
      instanceId: ProviderInstanceId;
      windows: ProviderRateLimitWindow[];
    }
  | {
      type: "subagentEvent";
      sessionId: SessionId;
      threadId: ThreadId;
      runId: string;
      kind: SubagentEventKind;
      label?: string;
      status?: string;
      summary?: string;
      output?: string;
    };

export type PullRequestActivityKind = "comments" | "reviews" | "commits" | "artifacts";

export interface PullRequestArtifactMetadata {
  name: string;
  artifactType: string;
  commitSha?: string;
}

export interface PullRequestActivityEntry {
  artifact?: PullRequestArtifactMetadata;
  id: string;
  author: string;
  text: string;
  truncated: boolean;
  occurredAt?: string;
  reviewState?: string;
}

export interface PullRequestActivityPage {
  number: number;
  headBranch: string;
  kind: PullRequestActivityKind;
  entries: PullRequestActivityEntry[];
  nextPage?: number;
}

export interface PullRequestReviewThread {
  id: string;
  path: string;
  line: number | null;
  side: "left" | "right";
  isResolved: boolean;
  isOutdated: boolean;
  comments: PullRequestActivityEntry[];
  nextCommentsCursor: string | null;
}

export type PullRequestDiscussionPage =
  | { kind: "threads"; threads: PullRequestReviewThread[]; nextCursor: string | null }
  | { kind: "replies"; reviewThreadId: string; comments: PullRequestActivityEntry[]; nextCursor: string | null };

export type PullRequestDiffFileStatus =
  | "added"
  | "modified"
  | "removed"
  | "renamed"
  | "copied"
  | "changed";

export interface PullRequestDiffFile {
  path: string;
  previousPath?: string;
  status: PullRequestDiffFileStatus;
  additions: number;
  deletions: number;
  patch?: string;
  patchOmitted?: boolean;
}

export interface PullRequestDiffResponse {
  forge: ForgeKind;
  repo: string;
  number: number;
  headSha?: string;
  files: PullRequestDiffFile[];
  totalAdditions: number;
  totalDeletions: number;
  truncated?: boolean;
}

export interface UsageTotals {
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  totalTokens: number;
  runCount: number;
  threadCount: number;
}

export interface UsageDailyBucket {
  date: string;
  totals: UsageTotals;
}

export interface UsageModelBucket {
  providerInstanceId: ProviderInstanceId;
  modelId: string;
  totals: UsageTotals;
}

export interface UsageProjectBucket {
  projectId: ProjectId;
  projectName: string;
  totals: UsageTotals;
}

export interface UsageSummaryResponse {
  days?: number;
  totals: UsageTotals;
  daily: UsageDailyBucket[];
  byModel: UsageModelBucket[];
  byProject: UsageProjectBucket[];
}

export interface UsageSummaryQuery {
  days?: number;
  projectId?: ProjectId;
  providerInstanceId?: ProviderInstanceId;
}

export interface TopicUnknownUsageCounts {
  total: number;
  lead: number;
  workers: number;
  human: number;
  auto: number;
  leadAuto: number;
}

export interface TopicUsageSummaryResponse {
  topicId: TopicId;
  days?: number;
  includesArchivedWorkers: boolean;
  workerCount: number;
  archivedWorkerCount: number;
  remoteDelegationCount: number;
  totals: UsageTotals;
  lead: UsageTotals;
  workers: UsageTotals;
  human: UsageTotals;
  auto: UsageTotals;
  leadAuto: UsageTotals;
  unknownRuns: TopicUnknownUsageCounts;
  byModel: UsageModelBucket[];
}

export interface TopicUsageSummaryQuery {
  days?: number;
}

// --- external CLI agent session scan & import ---

export type ExternalAgentProvider = "codex" | "claude" | "antigravity";

export interface ExternalAgentSessionSummary {
  sessionId: string;
  provider: ExternalAgentProvider;
  title: string;
  cwd: string;
  updatedAt: IsoDateTime;
  messageCount: number;
  sourcePath: string;
  alreadyImported: boolean;
}

export interface ScanAgentSessionsResponse {
  sessions: ExternalAgentSessionSummary[];
}

export interface ImportAgentSessionTarget {
  provider?: ExternalAgentProvider;
  sessionId?: string;
  sourcePath?: string;
  projectId?: ProjectId;
}

export interface ImportAgentSessionsRequest {
  sessions: ImportAgentSessionTarget[];
}

export interface ImportedAgentSessionEntry {
  sessionId: string;
  threadId: ThreadId;
  projectId: ProjectId;
  title: string;
}

export interface SkippedAgentSessionEntry {
  sessionId: string;
  reason: string;
}

export interface ImportAgentSessionsResponse {
  imported: ImportedAgentSessionEntry[];
  skipped: SkippedAgentSessionEntry[];
}

// --- host resource telemetry & pressure ---

export type HostPressureLevel = "calm" | "elevated" | "severe";

export type HostPressureKind = "cpu" | "memory" | "disk";

export interface HostPressure {
  level: HostPressureLevel;
  kinds: HostPressureKind[];
  summary: string | null;
  sampledAt: string;
}

export interface HostDiskMetrics {
  mountPath: string;
  totalBytes: number;
  availableBytes: number;
  usedBytes: number;
  usedPercent: number;
}

export interface HostResourceSample {
  sampledAt: string;
  cpuPercent: number;
  cpuCores: number;
  loadAvg1m: number;
  loadAvg5m: number;
  loadAvg15m: number;
  memoryTotalBytes: number;
  memoryUsedBytes: number;
  memoryAvailableBytes: number;
  memoryUsedPercent: number;
  disk: HostDiskMetrics;
  activeRuns: number;
  pressure: HostPressure;
}

export interface HostResourcesResponse {
  current: HostResourceSample;
  history: HostResourceSample[];
}

// --- storage cleanup & disk governance ---

export type StorageCleanupAction = "deleted" | "would_delete" | "checkpointed" | "skipped";

export interface StorageSummaryResponse {
  dataDir: string;
  measuredAt: IsoDateTime;
  databaseBytes: number;
  walBytes: number;
  shmBytes: number;
  attachmentsBytes: number;
  attachmentCount: number;
  orphanAttachmentBytes: number;
  orphanAttachmentCount: number;
  worktreesBytes: number;
  worktreeCount: number;
  worktreeTargetBytes: number;
  worktreeTargetCount: number;
  archivedCleanWorktreeBytes: number;
  archivedCleanWorktreeCount: number;
  tempBytes: number;
  diskTotalBytes: number;
  diskAvailableBytes: number;
  diskUsedPercent: number;
  lastCleanupAt?: IsoDateTime;
  lastReclaimedBytes?: number;
}

export interface StorageCleanupRequest {
  dryRun: boolean;
  orphanAttachments: boolean;
  walCheckpoint: boolean;
  vacuum: boolean;
  staleWorktreeTargets: boolean;
  archivedCleanWorktrees: boolean;
  tempFiles: boolean;
}

export interface StorageCleanupEntry {
  category: string;
  path: string;
  bytes: number;
  action: StorageCleanupAction;
  reason: string;
}

export interface StorageCleanupReport {
  dryRun: boolean;
  executedAt: IsoDateTime;
  reclaimedBytes: number;
  deletedCount: number;
  skippedCount: number;
  entries: StorageCleanupEntry[];
  summaryAfter: StorageSummaryResponse;
}

export type SecretProviderKind = "keyring" | "1password" | "bitwarden";
export type SecretProviderHealth = "available" | "unavailable";

export interface SecretProviderCapabilities {
  read: boolean;
  write: boolean;
  delete: boolean;
}

export interface SecretProviderInfo {
  id: string;
  kind: SecretProviderKind;
  displayName: string;
  capabilities: SecretProviderCapabilities;
  health: SecretProviderHealth;
  referenceSyntax: string[];
}

export interface KeyringSecretRequest {
  key: string;
  secret: string;
}
