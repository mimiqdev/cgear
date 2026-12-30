import { cleanup, computed, Scroll, signal, Text, View } from "nsh";
import { Button as BaseButton, Input as RefInput } from "nsh/base";
import {
  Alert,
  AlertDescription,
  Badge,
  Button,
  Card,
  CardContent,
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  Field,
  FieldLabel,
  Input,
  Spinner,
} from "nsh-shadcn";
import type { EnvironmentId, GitBranchInfo, GitBranchesSnapshot, ProjectId, PullRequestInfo, OrchestrationCommand, WorktreeBranch } from "../contracts";
import type { ClientRegistry } from "../runtime";
import { mergeBranchSnapshot } from "./branchToolbarLogic";
import { shouldReusePendingAttempt } from "./AddProjectDialog";
import { describeError, resolvePiModelSelection } from "./logic";
import { HoverButton, UiIcon } from "./icons";

const SHADCN_INPUT_CLASS =
  "shrink h-9 w-full min-w-0 rounded-md border border-input bg-transparent px-3 py-1 text-sm shadow-xs transition outline-none placeholder:text-muted-foreground focus-visible:border-ring focus-visible:ring-[3px] focus-visible:ring-ring/50 dark:bg-input/30";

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
  submitLabel?: string;
  description?: string;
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
    <Dialog
      open={true}
      onOpenChange={({ open }) => {
        if (!open && !busy()) props.onClose();
      }}
    >
      <DialogContent
        showCloseButton={false}
        class="sm:max-w-lg p-6 gap-0 overflow-hidden bg-popover"
      >
        <View
          testID="worktree-base-dialog"
          class="relative gap-4"
          style={{ height: choices().length ? 580 : 480 }}
        >
          <View class="shrink-0 pr-8">
            <DialogHeader>
              <DialogTitle text="New worktree thread" />
              <DialogDescription
                text={props.description ?? project()?.workspaceRoot ?? "Project no longer available"}
              />
            </DialogHeader>
            <HoverButton
              variant="ghost"
              size="icon-sm"
              accessibilityLabel="Close new worktree dialog"
              disabled={busy()}
              onPress={props.onClose}
              class="absolute -top-2 -right-2 text-muted-foreground hover:text-foreground"
            ><UiIcon name="x" class="size-3.5 shrink-0 text-current" /></HoverButton>
          </View>

          <If
            when={!!pending()}
            else={
              <View class="flex-1 min-h-0 gap-3">
                <If when={prMode() || (!scanning() && !plain() && page()?.isRepo)}>
                  <View class="flex-row shrink-0">
                    <Button
                      testID="worktree-pr-toggle"
                      variant="secondary"
                      size="sm"
                      disabled={busy()}
                      label={prMode() ? "Use a branch" : "From pull request…"}
                      onPress={() => {
                        resetLookup();
                        prMode.set(!prMode());
                        if (prMode() && reference().trim()) void resolve();
                      }}
                    />
                  </View>
                </If>
                <If when={prMode()}>
                  <Field class="shrink-0">
                    <FieldLabel label="Pull request number or URL" />
                    <RefInput
                      autoFocus
                      testID="worktree-pr-reference"
                      accessibilityLabel="Pull request number or URL"
                      placeholder="Pull request number or URL"
                      disabled={busy()}
                      value={reference()}
                      onChange={({ value }) => {
                        resetLookup();
                        reference.set(value);
                        if (value.trim()) debounce = setTimeout(() => void resolve(), 450);
                      }}
                      onSubmit={() => void resolve()}
                      class={SHADCN_INPUT_CLASS}
                    />
                  </Field>
                  <View class="flex-1 min-h-0 gap-3">
                    <If when={resolving()}>
                      <View class="flex-row items-center gap-2">
                        <Spinner class="size-3.5" />
                        <Text class="text-xs text-muted-foreground">
                          Looking up pull request…
                        </Text>
                      </View>
                    </If>
                    <If when={!!prError()}>
                      <Alert
                        variant="destructive"
                        testID="worktree-pr-error"
                        class="grid-cols-[1rem_1fr] gap-x-3 py-2.5"
                      >
                        <UiIcon name="alertCircle" class="size-4 shrink-0 translate-y-0.5 text-current" />
                        <AlertDescription description={prError()} class="text-xs" />
                      </Alert>
                      <View class="flex-row">
                        <Button
                          testID="worktree-pr-retry"
                          variant="outline"
                          size="sm"
                          label="Refresh pull request"
                          onPress={() => void resolve()}
                        />
                      </View>
                    </If>
                    <If when={pr()}>
                      {(info) => (
                        <Card testID="worktree-pr-preview" class="py-3.5 gap-0">
                          <CardContent class="px-4 gap-1.5">
                            <Text class="text-sm font-semibold text-foreground truncate">
                              {`#${info().number} · ${info().title}`}
                            </Text>
                            <Text class="text-xs text-muted-foreground truncate">
                              {`${info().state} · ${info().headRepositoryNameWithOwner ?? (info().isCrossRepository === false ? info().repo : "Unknown source")} · ${info().headBranch}`}
                            </Text>
                            <Badge
                              variant="secondary"
                              label={info().headSha?.slice(0, 12) ?? ""}
                              class="font-mono"
                            />
                          </CardContent>
                        </Card>
                      )}
                    </If>
                    <Text class="text-xs text-muted-foreground">
                      Creates an isolated checkout of this commit. Nested repositories are excluded.
                    </Text>
                  </View>
                </If>
                <If when={!prMode()}>
                  <If when={scanning()}>
                    <View class="flex-row items-center gap-2 shrink-0">
                      <Spinner class="size-3.5" />
                      <Text class="text-xs text-muted-foreground">
                        Checking repositories…
                      </Text>
                    </View>
                  </If>
                  <If when={!!folderError()}>
                    <View class="gap-2 shrink-0">
                      <Alert variant="destructive" class="grid-cols-[1rem_1fr] gap-x-3 py-2.5">
                        <UiIcon name="alertCircle" class="size-4 shrink-0 translate-y-0.5 text-current" />
                        <AlertDescription description={folderError()} class="text-xs" />
                      </Alert>
                      <View class="flex-row">
                        <Button
                          variant="outline"
                          size="sm"
                          label="Retry scan"
                          onPress={() => void scan()}
                        />
                      </View>
                    </View>
                  </If>
                  <If when={choices().length > 0}>
                    <View class="gap-1.5 shrink-0">
                      <Text class="text-xs font-medium text-muted-foreground">
                        {`Repositories · ${selected().length}/${choices().length} · Each starts at HEAD`}
                      </Text>
                      <If when={plain()}>
                        <Text class="text-xs text-muted-foreground">
                          Only the selected checkouts will be included. Other files stay in the original folder.
                        </Text>
                      </If>
                      <If when={choices().length > 8}>
                        <Input
                          testID="worktree-repositories-filter"
                          accessibilityLabel="Filter repositories"
                          placeholder="Filter repositories"
                          value={filter()}
                          onChange={({ value }) => filter.set(value)}
                        />
                      </If>
                      <Scroll
                        style={{ height: 96 }}
                        class="rounded-md border border-border bg-muted/20"
                        contentClass="p-1 gap-0.5"
                      >
                        <Each of={visibleChoices()} key={(path) => path}>
                          {(path) => (
                            <BaseButton
                              testID={`worktree-repository-${path()}`}
                              disabled={busy()}
                              class="rounded-md px-2.5 py-1.5 hover:bg-accent"
                              accessibilityState={{ selected: selected().includes(path()) }}
                              onPress={() =>
                                selected.set(
                                  selected().includes(path())
                                    ? selected().filter((id) => id !== path())
                                    : [...selected(), path()],
                                )
                              }
                            >
                              <Text class="text-xs text-foreground">
                                {`${selected().includes(path()) ? "☑" : "☐"} ${path()}`}
                              </Text>
                            </BaseButton>
                          )}
                        </Each>
                      </Scroll>
                    </View>
                  </If>
                  <If when={!plain() || choices().length === 0}>
                    <View class="flex-1 min-h-0 gap-2">
                      <RefInput
                        autoFocus
                        testID="worktree-base-search"
                        accessibilityLabel="Search base branches"
                        placeholder="Search local and remote branches"
                        value={query()}
                        disabled={busy()}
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
                        }}
                        class={SHADCN_INPUT_CLASS}
                      />
                      <Scroll
                        class="flex-1 min-h-0 rounded-md border border-border bg-background/40"
                        contentClass="p-1 gap-0.5"
                      >
                        <BaseButton
                          testID="worktree-base-head"
                          disabled={busy()}
                          onPress={() => selection.set(undefined)}
                          accessibilityState={{ selected: !selection() }}
                          class="rounded-md px-2.5 py-2 hover:bg-accent"
                          classList={{ "bg-accent": !selection() }}
                        >
                          <Text class="text-sm font-medium text-foreground">
                            {`HEAD · ${page()?.current ?? "Current checkout"}`}
                          </Text>
                        </BaseButton>
                        <Each of={page()?.branches ?? []} key={qualified}>
                          {(branch) => (
                            <BaseButton
                              testID={`worktree-base-${qualified(branch())}`}
                              disabled={busy()}
                              class="flex-row items-center gap-2 rounded-md px-2.5 py-2 hover:bg-accent"
                              classList={{ "bg-accent": selection() === qualified(branch()) }}
                              accessibilityState={{ selected: selection() === qualified(branch()) }}
                              onPress={() => selection.set(qualified(branch()))}
                            >
                              <Text class="flex-1 min-w-0 text-sm text-foreground truncate">
                                {branch().name}
                              </Text>
                              <Text class="shrink-0 text-xs text-muted-foreground">
                                {[
                                  branch().isRemote ? "Remote" : "Local",
                                  branch().current && "Current",
                                  !branch().current && branch().worktreePath && "In use",
                                  branch().isDefault && "Default",
                                ]
                                  .filter(Boolean)
                                  .join(" · ")}
                              </Text>
                            </BaseButton>
                          )}
                        </Each>
                        <If when={!loading() && page()?.nextCursor != null && failedPage() === null}>
                          <View class="p-1">
                            <Button
                              variant="outline"
                              size="sm"
                              label="Load more"
                              testID="worktree-base-more"
                              disabled={busy()}
                              onPress={() => void load(page()?.nextCursor)}
                              class="w-full"
                            />
                          </View>
                        </If>
                        <If when={loading()}>
                          <View class="flex-row items-center gap-2 px-2.5 py-2">
                            <Spinner class="size-3.5" />
                            <Text class="text-xs text-muted-foreground">
                              Loading branches…
                            </Text>
                          </View>
                        </If>
                        <If when={page() !== null && !page()?.branches.length}>
                          <Text class="px-2.5 py-2 text-xs text-muted-foreground">
                            {!page()?.isRepo
                              ? "Not a Git repository"
                              : query().trim()
                                ? "No matching branches"
                                : "No branches found"}
                          </Text>
                        </If>
                      </Scroll>
                    </View>
                  </If>
                </If>
                <Field class="shrink-0" invalid={invalidBranch()}>
                  <FieldLabel label="New branch name (optional)" />
                  <Input
                    testID="worktree-new-branch"
                    accessibilityLabel="New branch name"
                    placeholder="New branch name (automatic if blank)"
                    value={newBranch()}
                    disabled={busy()}
                    invalid={invalidBranch()}
                    onChange={({ value }) => {
                      newBranch.set(value);
                      if (failedPage() === null) error.set("");
                    }}
                  />
                </Field>
                <If when={checkoutFailed() && !prMode()}>
                  <View class="flex-row shrink-0">
                    <Button
                      variant="secondary"
                      size="sm"
                      testID="worktree-refresh-existing"
                      label="Refresh branches"
                      disabled={busy() || loading()}
                      onPress={() => {
                        failedCheckoutRef.set(null);
                        selection.set(undefined);
                        page.set(null);
                        void load();
                      }}
                    />
                  </View>
                </If>
                <If when={!!existing()}>
                  <View class="flex-row shrink-0">
                    <Button
                      variant="secondary"
                      size="sm"
                      testID="worktree-checkout-existing"
                      label={`Check out existing branch · ${existing()?.headSha.slice(0, 8)}`}
                      onPress={() => void submit(true)}
                    />
                  </View>
                </If>
                <If when={invalidBranch()}>
                  <Alert
                    variant="destructive"
                    testID="worktree-branch-error"
                    class="grid-cols-[1rem_1fr] gap-x-3 shrink-0 py-2"
                  >
                    <UiIcon name="alertCircle" class="size-4 shrink-0 translate-y-0.5 text-current" />
                    <AlertDescription
                      description="Enter a valid short branch name, such as feature/login."
                      class="text-xs"
                    />
                  </Alert>
                </If>
                <If when={!prMode() && !!error()}>
                  <Alert variant="destructive" class="grid-cols-[1rem_1fr] gap-x-3 shrink-0 py-2">
                    <UiIcon name="alertCircle" class="size-4 shrink-0 translate-y-0.5 text-current" />
                    <AlertDescription description={error()} class="text-xs" />
                  </Alert>
                </If>
                <DialogFooter class="shrink-0">
                  <If when={!prMode() && failedPage() !== null}>
                    <Button
                      variant="outline"
                      label="Retry"
                      testID="worktree-base-retry"
                      onPress={() => void load(failedPage() ?? 0)}
                    />
                  </If>
                  <Button
                    label="Cancel"
                    variant="outline"
                    disabled={busy()}
                    onPress={props.onClose}
                  />
                  <Button
                    variant="default"
                    label={
                      busy()
                        ? props.submitLabel
                          ? "Applying…"
                          : "Creating…"
                        : existing()
                          ? "Create new branch"
                          : (props.submitLabel ?? "Create worktree")
                    }
                    testID="worktree-base-create"
                    disabled={unavailable()}
                    leading={busy() ? <Spinner class="size-4" /> : undefined}
                    onPress={() => void submit()}
                  />
                </DialogFooter>
              </View>
            }
          >
            <View class="flex-1 justify-between gap-4">
              <View class="gap-3">
                <Alert variant="destructive" class="grid-cols-[1rem_1fr] gap-x-3">
                  <UiIcon name="alertCircle" class="size-4 shrink-0 translate-y-0.5 text-current" />
                  <AlertDescription description={error()} />
                </Alert>
                <Text class="text-sm text-foreground">
                  Creation is unconfirmed. Retry the same request to avoid creating another worktree.
                </Text>
              </View>
              <DialogFooter>
                <Button
                  label="Close"
                  variant="outline"
                  disabled={busy()}
                  onPress={props.onClose}
                />
                <Button
                  variant="default"
                  label="Retry"
                  testID="worktree-create-retry"
                  disabled={busy() || !project()}
                  leading={busy() ? <Spinner class="size-4" /> : undefined}
                  onPress={() => void submit()}
                />
              </DialogFooter>
            </View>
          </If>
        </View>
      </DialogContent>
    </Dialog>
  );
}
