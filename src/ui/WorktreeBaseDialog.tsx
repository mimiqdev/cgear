import { cleanup, computed, Scroll, signal, Text, View } from "nsh";
import { Button, Dialog, Input } from "nsh/base";
import type { EnvironmentId, GitBranchInfo, GitBranchesSnapshot, ProjectId, PullRequestInfo, OrchestrationCommand, WorktreeBranch } from "../contracts";
import type { ClientRegistry } from "../runtime";
import { mergeBranchSnapshot } from "./branchToolbarLogic";
import { shouldReusePendingAttempt } from "./AddProjectDialog";
import { describeError, resolvePiModelSelection } from "./logic";
import { UiButton } from "./primitives";

type WorktreeCommand = Extract<OrchestrationCommand, {type: "threadCreate"}>;

export interface WorktreeTarget {
  context: string;
  environmentId: EnvironmentId;
  projectId: ProjectId;
}

function qualified(branch: GitBranchInfo): string {
  return (branch.isRemote ? "refs/remotes/" : "refs/heads/") + branch.name;
}

export function WorktreeBaseDialog(props: {
  registry: ClientRegistry;
  target: WorktreeTarget;
  onClose: () => void;
  onCreate: (command: WorktreeCommand) => Promise<void>;
}) {
  const { environmentId, projectId } = props.target;
  const store = props.registry.getStore(environmentId);
  const project = computed(() => store?.projects().find((item) => item.id === projectId));
  const query = signal("");
  const page = signal<GitBranchesSnapshot | null>(null);
  const selection = signal<string | undefined>(undefined);
  const busy = signal(false);
  const loading = signal(false);
  const error = signal("");
  const failedPage = signal<number | null>(null);
  let request: AbortController | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const choices = signal<string[]>([]);
  const selected = signal<string[]>([]);
  const folderError = signal("");
  const scanning = signal(true);
  const filter = signal("");
  const visibleChoices = computed(() => choices().filter(path =>
    path.toLowerCase().includes(filter().trim().toLowerCase())));
  const plain = signal(false);
  let folderRequest: AbortController | undefined;
  async function scan() {
    folderRequest?.abort();
    const controller = new AbortController();
    folderRequest = controller;
    scanning.set(true);
    folderError.set("");
    try {
      const data = await props.registry.scanProjectFolders(environmentId, projectId, controller.signal);
      if (controller.signal.aborted) return;
      const prefix = data.workspaceRoot.replace(/\/$/, "") + "/";
      const paths = data.folders.filter(folder => folder.isGitRepository && folder.hasCommits &&
        folder.path.startsWith(prefix)).map(folder => folder.path.slice(prefix.length));
      choices.set(paths);
      selected.set(paths.length <= 8 ? paths : []);
      plain.set(!data.isGitRepository);
    } catch (err) {
      if (!controller.signal.aborted) folderError.set(describeError(err));
    } finally {
      if (!controller.signal.aborted) scanning.set(false);
    }
  }
  const prMode = signal(false);
  const reference = signal("");
  const pr = signal<PullRequestInfo | null>(null);
  const resolving = signal(false);
  const prError = signal("");
  let prRequest: AbortController | undefined;
  let debounce: ReturnType<typeof setTimeout> | undefined;
  function resetLookup() {
    clearTimeout(debounce);
    prRequest?.abort();
    pr.set(null);
    resolving.set(false);
    prError.set("");
  }
  async function resolve() {
    resetLookup();
    const ref = reference().trim();
    if (!ref || !prMode() || busy()) return;
    const controller = new AbortController();
    prRequest = controller;
    resolving.set(true);
    try {
      const info = await props.registry.resolveProjectPullRequest(environmentId, projectId, ref, controller.signal);
      if (controller.signal.aborted) return;
      if (!info.url || !info.headSha || /^0+$/.test(info.headSha) || !/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(info.headSha)) {
        prError.set("The host did not report a verifiable pull request head.");
      } else {
        pr.set(info);
      }
    } catch (err) {
      if (!controller.signal.aborted) prError.set(describeError(err));
    } finally {
      if (!controller.signal.aborted) resolving.set(false);
    }
  }
  let disposed = false;
  cleanup(() => {
    disposed = true;
    resetLookup();
    folderRequest?.abort();
    request?.abort();
    clearTimeout(timer);
  });

  async function load(cursor = 0) {
    request?.abort();
    const controller = new AbortController();
    request = controller;
    loading.set(true);
    failedPage.set(null);
    error.set("");
    try {
      const incoming = await props.registry.listProjectBranches(environmentId, projectId, controller.signal, {
        refKind: "all", includeMatchingRemoteRefs: true, query: query().trim(), limit: 40, cursor,
      });
      if (controller.signal.aborted) return;
      if (cursor && (incoming.current !== page()?.current || incoming.refsRevision !== page()?.refsRevision)) {
        page.set(null);
        selection.set(undefined);
        return void load();
      }
      page.set(mergeBranchSnapshot(cursor ? page() : null, incoming));
    } catch (err) {
      if (controller.signal.aborted) return;
      failedPage.set(cursor);
      error.set(describeError(err));
    } finally {
      if (!controller.signal.aborted) loading.set(false);
    }
  }
  void load();
  void scan();

  const newBranch = signal("");
  const invalidBranch = computed(() => {
    const name = newBranch().trim();
    return !!name && (name === "HEAD" || name === "@" || name.startsWith("-") ||
      name.startsWith("refs/") || name.endsWith(".") || name.includes("..") ||
      name.includes("@{") || /[\x00-\x20\x7f~^:?*\[\\]/.test(name) ||
      name.split("/").some(part => !part || part.startsWith(".") || part.endsWith(".lock")));
  });
  const branchUnavailable = computed(() => scanning() || !!folderError() || !project() ||
    (plain() && choices().length > 0 ? selected().length === 0 :
      loading() || !page()?.isRepo || (!selection() && !page()?.current && !page()?.branches.length)));
  const failedCheckoutRef = signal<string | null>(null);
  const checkoutFailed = computed(() => failedCheckoutRef() === selection());
  const existing = computed(() => {
    if (checkoutFailed() || busy() || plain() || selected().length || prMode() || newBranch().trim() || branchUnavailable()) return null;
    const row = page()?.branches.find(branch => qualified(branch) === selection());
    if (!row || row.isRemote || row.current || row.worktreePath ||
        !row.headSha || !/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(row.headSha)) return null;
    return { kind: "existing" as const, name: row.name, headSha: row.headSha };
  });
  const unavailable = computed(() => invalidBranch() || busy() || !project() ||
    (prMode() ? !pr()?.headSha : checkoutFailed() || branchUnavailable()));
  // An ambiguous transport failure can occur after the server has created the
  // checkout. Keep the entire original payload until a definitive receipt arrives.
  const pending = signal<WorktreeCommand | null>(null);
  async function submit(checkout = false) {
    if (busy() || disposed || !project()) return;
    let command = pending();
    if (!command) {
      if (unavailable()) return;
      const picked = existing();
      if (checkout && !picked) return;
      const name = newBranch().trim();
      const branch: WorktreeBranch | undefined = name ? { kind: "new", name } : undefined;
      const info = prMode() ? pr() : null;
      if (prMode() && !info?.headSha) return;
      const fromBase = !checkout && !info;
      command = {
        type: "threadCreate", commandId: crypto.randomUUID(), threadId: crypto.randomUUID(),
        projectId, title: "New thread", workspaceMode: "worktree",
        modelSelection: props.registry.getPreferredModelForProject(environmentId, projectId) ??
          resolvePiModelSelection(store),
        runtimeMode: "full-access", interactionMode: "default", createdBy: "user", creationSource: "client",
        worktreeBranch: checkout && picked ? picked : branch,
        worktreePullRequest: info?.headSha ? {url: info.url, headSha: info.headSha} : undefined,
        worktreeBaseRef: fromBase && !plain() ? selection() : undefined,
        worktreeRepositories: fromBase && selected().length ? selected() : undefined,
      };
    }
    busy.set(true);
    error.set("");
    try {
      await props.onCreate(command);
    } catch (err) {
      if (disposed) return;
      if (shouldReusePendingAttempt(err)) {
        pending.set(command);
        error.set(describeError(err));
        return;
      }
      pending.set(null);
      if (command.worktreePullRequest) {
        resetLookup();
        prError.set(describeError(err));
      } else {
        if (command.worktreeBranch?.kind === "existing") failedCheckoutRef.set(selection() ?? null);
        error.set(describeError(err));
      }
    } finally {
      if (!disposed) busy.set(false);
    }
  }
  return (
    <Dialog open={true} onClose={() => { if (!busy()) props.onClose(); }}
      accessibilityLabel="New worktree thread" backdropClass="bg-black/40"
      class="w-full max-w-lg rounded-xl border border-border bg-popover p-4 shadow-xl">
      <View testID="worktree-base-dialog" class="gap-2" style={{ height: choices().length ? 540 : 420 }}>
        <Text class="text-sm font-semibold text-foreground">New worktree thread</Text>
        <Text class="text-xs text-muted-foreground truncate">
          {project()?.workspaceRoot ?? "Project no longer available"}
        </Text>
        <If when={!!pending()} else={
          <View class="flex-1 gap-2">
            <If when={prMode() || (!scanning() && !plain() && page()?.isRepo)}>
              <UiButton testID="worktree-pr-toggle" variant="secondary" size="xs" disabled={busy()}
                label={prMode() ? "Use a branch" : "From pull request…"}
                onPress={() => {
                  resetLookup();
                  prMode.set(!prMode());
                  if (prMode() && reference().trim()) void resolve();
                }} />
            </If>
            <If when={prMode()}>
              <Input autoFocus testID="worktree-pr-reference" accessibilityLabel="Pull request number or URL"
                placeholder="Pull request number or URL" disabled={busy()} value={reference()}
                onChange={({ value }) => {
                  resetLookup();
                  reference.set(value);
                  if (value.trim()) debounce = setTimeout(() => void resolve(), 450);
                }} onSubmit={() => void resolve()} />
              <View class="flex-1 gap-2">
                <If when={resolving()}><Text class="text-xs text-muted-foreground">Looking up pull request…</Text></If>
                <If when={!!prError()}>
                  <Text testID="worktree-pr-error" role="alert" class="text-xs text-destructive">{prError()}</Text>
                  <UiButton testID="worktree-pr-retry" label="Refresh pull request" onPress={() => void resolve()} />
                </If>
                <If when={pr()}>{info => (
                  <View testID="worktree-pr-preview" class="rounded-md border border-border p-2 gap-1">
                    <Text class="text-sm font-semibold text-foreground truncate">{`#${info().number} · ${info().title}`}</Text>
                    <Text class="text-xs text-muted-foreground truncate">{`${info().state} · ${info().headRepositoryNameWithOwner ?? (info().isCrossRepository === false ? info().repo : "Unknown source")} · ${info().headBranch}`}</Text>
                    <Text class="text-xs font-mono text-foreground">{info().headSha?.slice(0, 12)}</Text>
                  </View>
                )}</If>
                <Text class="text-xs text-muted-foreground">Creates an isolated checkout of this commit. Nested repositories are excluded.</Text>
              </View>
            </If>
            <If when={!prMode()}>
              <If when={scanning()}><Text class="text-xs text-muted-foreground">Checking repositories…</Text></If>
              <If when={!!folderError()}>
                <Text role="alert" class="text-xs text-destructive">{folderError()}</Text>
                <UiButton label="Retry scan" onPress={() => void scan()} />
              </If>
              <If when={choices().length > 0}>
                <Text class="text-xs text-muted-foreground">
                  {`Repositories · ${selected().length}/${choices().length} · Each starts at HEAD`}
                </Text>
                <If when={plain()}>
                  <Text class="text-xs text-muted-foreground">Only the selected checkouts will be included. Other files stay in the original folder.</Text>
                </If>
                <If when={choices().length > 8}>
                  <Input testID="worktree-repositories-filter" accessibilityLabel="Filter repositories" placeholder="Filter repositories" value={filter()} onChange={({ value }) => filter.set(value)} />
                </If>
                <Scroll style={{ height: 88 }}>
                  <Each of={visibleChoices()} key={(path) => path}>{(path) => (
                    <Button testID={`worktree-repository-${path()}`} disabled={busy()}
                      class="rounded-md p-2 hover:bg-accent" accessibilityState={{ selected: selected().includes(path()) }}
                      onPress={() => selected.set(selected().includes(path())
                        ? selected().filter(id => id !== path()) : [...selected(), path()])}>
                      <Text class="text-xs text-foreground">{`${selected().includes(path()) ? "☑" : "☐"} ${path()}`}</Text>
                    </Button>
                  )}</Each>
                </Scroll>
              </If>
              <If when={!plain() || choices().length === 0}>
                <Input autoFocus testID="worktree-base-search" accessibilityLabel="Search base branches"
                  placeholder="Search local and remote branches" value={query()} disabled={busy()}
                  onChange={({ value }) => {
                    request?.abort();
                    clearTimeout(timer);
                    failedCheckoutRef.set(null);
                    query.set(value);
                    selection.set(undefined);
                    page.set(null);
                    error.set("");
                    failedPage.set(null);
                    loading.set(true);
                    timer = setTimeout(() => void load(), 150);
                  }} />
                <Scroll class="flex-1">
                  <Button testID="worktree-base-head" disabled={busy()} onPress={() => selection.set(undefined)}
                    accessibilityState={{ selected: !selection() }} class="rounded-md p-2 hover:bg-accent"
                    classList={{ "bg-accent": !selection() }}>
                    <Text class="text-sm text-foreground">{`HEAD · ${page()?.current ?? "Current checkout"}`}</Text>
                  </Button>
                  <Each of={page()?.branches ?? []} key={qualified}>
                    {(branch) => (
                      <Button testID={`worktree-base-${qualified(branch())}`} disabled={busy()}
                        class="flex-row items-center gap-2 rounded-md p-2 hover:bg-accent"
                        classList={{ "bg-accent": selection() === qualified(branch()) }}
                        accessibilityState={{ selected: selection() === qualified(branch()) }}
                        onPress={() => selection.set(qualified(branch()))}>
                        <Text class="flex-1 text-sm text-foreground truncate">{branch().name}</Text>
                        <Text class="text-xs text-muted-foreground">
                          {[(branch().isRemote ? "Remote" : "Local"), branch().current && "Current", !branch().current && branch().worktreePath && "In use", branch().isDefault && "Default"].filter(Boolean).join(" · ")}
                        </Text>
                      </Button>
                    )}
                  </Each>
                  <If when={!loading() && page()?.nextCursor != null && failedPage() === null}>
                    <UiButton label="Load more" testID="worktree-base-more" disabled={busy()} onPress={() => void load(page()?.nextCursor)} />
                  </If>
                  <If when={loading()}><Text class="text-xs text-muted-foreground">Loading branches…</Text></If>
                  <If when={page() !== null && !page()?.branches.length}>
                    <Text class="text-xs text-muted-foreground">{!page()?.isRepo ? "Not a Git repository" : query().trim() ? "No matching branches" : "No branches found"}</Text>
                  </If>
                </Scroll>
              </If>
            </If>
            <Input testID="worktree-new-branch" accessibilityLabel="New branch name"
              placeholder="New branch name (automatic if blank)" value={newBranch()} disabled={busy()}
              onChange={({ value }) => {
                newBranch.set(value);
                if (failedPage() === null) error.set("");
              }} />
            <If when={checkoutFailed() && !prMode()}>
              <UiButton variant="secondary" size="xs" testID="worktree-refresh-existing"
                label="Refresh branches" disabled={busy() || loading()} onPress={() => {
                  failedCheckoutRef.set(null);
                  selection.set(undefined);
                  page.set(null);
                  void load();
                }} />
            </If>
            <If when={!!existing()}>
              <UiButton variant="secondary" size="xs" testID="worktree-checkout-existing"
                label={`Check out existing branch · ${existing()?.headSha.slice(0, 8)}`}
                onPress={() => void submit(true)} />
            </If>
            <If when={invalidBranch()}>
              <Text testID="worktree-branch-error" role="alert" class="text-xs text-destructive">
                Enter a valid short branch name, such as feature/login.
              </Text>
            </If>
            <If when={!prMode() && !!error()}><Text role="alert" class="text-xs text-destructive">{error()}</Text></If>
            <View class="flex-row justify-end items-center gap-2">
              <If when={!prMode() && failedPage() !== null}>
                <UiButton label="Retry" testID="worktree-base-retry" onPress={() => void load(failedPage() ?? 0)} />
              </If>
              <UiButton label="Cancel" variant="secondary" disabled={busy()} onPress={props.onClose} />
              <UiButton label={busy() ? "Creating…" : existing() ? "Create new branch" : "Create worktree"} testID="worktree-base-create"
                disabled={unavailable()} onPress={() => void submit()} />
            </View>
          </View>
        }>
          <Text role="alert" class="text-sm text-destructive">
            {error()}
          </Text>
          <Text class="text-sm text-foreground">
            Creation is unconfirmed. Retry the same request to avoid creating another worktree.
          </Text>
          <View class="flex-row justify-end gap-2">
            <UiButton label="Close" variant="secondary" disabled={busy()} onPress={props.onClose} />
            <UiButton label="Retry" testID="worktree-create-retry" disabled={busy() || !project()}
              onPress={() => void submit()} />
          </View>
        </If>
      </View>
    </Dialog>
  );
}
