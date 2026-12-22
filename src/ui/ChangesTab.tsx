import type { Accessor } from "nsh";
import { computed, effect, Scroll, signal, Text, View } from "nsh";
import { Button, Input, Select } from "nsh/base";

import type {
  CheckpointRecord,
  GitBranchesSnapshot,
  GitFilePatch,
  GitStatusSnapshot,
} from "../contracts";
import type { ClientRegistry } from "../runtime";
import {
  checkpointStatusMeta,
  classifyDiffLines,
  describeError,
  formatClock,
  shortCommit,
  vcsChangeStatusLabel,
  vcsChangeStatusTone,
  vcsEntryRows,
  type DiffDisplayLine,
  type VcsEntryRow,
} from "./logic";
import { SelectTrigger, UiBadge, UiButton, UiErrorBanner } from "./primitives";

export interface ChangesTabProps {
  registry: ClientRegistry;
}

function diffLineClassList(kind: DiffDisplayLine["kind"]): Record<string, boolean> {
  return {
    "bg-emerald-500/10 text-emerald-700 dark:text-emerald-300": kind === "add",
    "bg-red-500/10 text-red-700 dark:text-red-300": kind === "del",
    "bg-primary/10 text-primary font-medium": kind === "hunk",
    "text-muted-foreground": kind === "meta",
    "text-foreground": kind === "context",
  };
}

interface VcsFileRowProps {
  row: Accessor<VcsEntryRow>;
  selectedKey: Accessor<string | null>;
  stagingKey: Accessor<string | null>;
  discardingKey: Accessor<string | null>;
  confirmDiscardKey: Accessor<string | null>;
  onSelect: (row: VcsEntryRow) => void;
  onToggleStage: (row: VcsEntryRow) => void;
  onDiscardRequest: (row: VcsEntryRow) => void;
  onDiscardConfirm: (row: VcsEntryRow) => void;
  onDiscardCancel: () => void;
}

function VcsFileRow(props: VcsFileRowProps) {
  const selected = computed(() => props.selectedKey() === props.row().key);
  const staging = computed(() => props.stagingKey() === props.row().key);
  const discarding = computed(() => props.discardingKey() === props.row().key);
  const confirmingDiscard = computed(
    () => props.confirmDiscardKey() === props.row().key,
  );
  const statusLabel = computed(() => vcsChangeStatusLabel(props.row().status));
  const statusTone = computed(() => vcsChangeStatusTone(props.row().status));
  const side = computed(() => (props.row().staged ? "staged" : "unstaged"));
  const otherActionBusy = computed(
    () => props.discardingKey() !== null || (props.stagingKey() !== null && !staging()),
  );

  return (
    <View class="gap-1 rounded-md" classList={{ "bg-accent": selected() }}>
      <View class="flex-row items-center gap-1">
        <Button
          onPress={() => props.onSelect(props.row())}
          accessibilityLabel={`View diff for ${props.row().path}`}
          testID={`vcs-file-${side()}-${props.row().path}`}
          class="flex-1 min-w-0 flex-row items-center gap-1.5 rounded-md px-1.5 py-1 hover:bg-accent"
        >
          <UiBadge label={statusLabel()} tone={statusTone()} />
          <Text class="flex-1 min-w-0 truncate text-xs text-foreground">
            {props.row().path}
          </Text>
          <If when={props.row().oldPath !== undefined}>
            <Text class="text-xs text-muted-foreground truncate">
              {`← ${props.row().oldPath ?? ""}`}
            </Text>
          </If>
        </Button>
        <UiButton
          size="xs"
          variant={props.row().staged ? "secondary" : "primary"}
          label={staging() ? "…" : props.row().staged ? "Unstage" : "Stage"}
          accessibilityLabel={`${props.row().staged ? "Unstage" : "Stage"} ${props.row().path}`}
          disabled={otherActionBusy()}
          busy={staging()}
          onPress={() => props.onToggleStage(props.row())}
          testID={`vcs-${props.row().staged ? "unstage" : "stage"}-${props.row().path}`}
        />
        <If when={!confirmingDiscard()}>
          <UiButton
            size="xs"
            variant="ghost"
            label="Discard"
            accessibilityLabel={`Discard changes to ${props.row().path}`}
            disabled={otherActionBusy()}
            onPress={() => props.onDiscardRequest(props.row())}
            testID={`vcs-discard-${props.row().path}`}
          />
        </If>
      </View>
      <If when={confirmingDiscard()}>
        <View class="flex-row flex-wrap items-center gap-1 px-1.5 pb-1">
          <UiButton
            size="xs"
            variant="danger"
            label={discarding() ? "Discarding…" : "Confirm discard?"}
            accessibilityLabel={`Confirm discard changes to ${props.row().path}`}
            busy={discarding()}
            disabled={props.discardingKey() !== null}
            onPress={() => props.onDiscardConfirm(props.row())}
            testID={`vcs-discard-${props.row().path}`}
          />
          <UiButton
            size="xs"
            variant="ghost"
            label="Cancel"
            accessibilityLabel={`Cancel discard for ${props.row().path}`}
            disabled={discarding()}
            onPress={props.onDiscardCancel}
            testID={`vcs-cancel-discard-${props.row().path}`}
          />
        </View>
      </If>
    </View>
  );
}

export function ChangesTab(props: ChangesTabProps) {
  const store = computed(() => props.registry.activeStore());
  const environmentId = computed(() => props.registry.activeEnvironmentId());
  const threadId = computed(() => props.registry.activeThreadId());
  const activeThread = computed(() => {
    const id = threadId();
    if (id === null) return null;
    const currentStore = store();
    if (currentStore === null) return null;
    const detail = currentStore.activeThreadDetail();
    if (detail !== null && detail.thread.id === id) return detail.thread;
    return currentStore.threads().find((thread) => thread.id === id) ?? null;
  });
  const threadBusy = computed(() => {
    const thread = activeThread();
    if (thread === null) return false;
    return (
      thread.status === "running" ||
      thread.status === "waiting_approval" ||
      thread.activeRunId !== null
    );
  });

  const status = signal<GitStatusSnapshot | null>(null);
  const checkpoints = signal<CheckpointRecord[]>([]);
  const branches = signal<GitBranchesSnapshot | null>(null);
  const loading = signal(false);
  const error = signal<string | null>(null);
  const actionError = signal<string | null>(null);
  const branchError = signal<string | null>(null);
  const branchBusy = signal(false);
  const newBranchOpen = signal(false);
  const newBranchName = signal("");

  const commitMessage = signal("");
  const commitBusy = signal(false);
  const commitResult = signal<string | null>(null);

  const selectedKey = signal<string | null>(null);
  const diff = signal<GitFilePatch | null>(null);
  const diffLoading = signal(false);
  const diffError = signal<string | null>(null);

  const stagingKey = signal<string | null>(null);
  const discardingKey = signal<string | null>(null);
  const confirmDiscardKey = signal<string | null>(null);
  const rollingBackId = signal<string | null>(null);

  let generation = 0;
  let diffGeneration = 0;

  const rows = computed(() => vcsEntryRows(status()));
  const unstagedRows = computed(() => rows().filter((row) => !row.staged));
  const stagedRows = computed(() => rows().filter((row) => row.staged));
  const diffLines = computed(() => {
    const patch = diff();
    if (patch === null) return [];
    return classifyDiffLines(patch.patch);
  });
  const currentBranch = computed(() => {
    const fromStatus = status()?.branch;
    if (fromStatus !== undefined && fromStatus !== "") return fromStatus;
    const fromBranches = branches()?.current;
    if (fromBranches !== undefined && fromBranches !== "") return fromBranches;
    return null;
  });
  const branchItems = computed(() => {
    const snapshot = branches();
    const items = (snapshot?.branches ?? []).map((branch) => ({
      value: branch.name,
      title: branch.name,
    }));
    const current = currentBranch();
    if (current !== null && !items.some((item) => item.value === current)) {
      items.unshift({ value: current, title: current });
    }
    return items;
  });

  const clearSelectedDiff = () => {
    selectedKey.set(null);
    diff.set(null);
    diffError.set(null);
    diffGeneration += 1;
    diffLoading.set(false);
  };

  const refresh = async () => {
    const env = environmentId();
    const tid = threadId();
    if (env === null || tid === null) return;
    const mine = ++generation;
    loading.set(true);
    error.set(null);
    let branchFetchError: string | null = null;
    const branchesPromise = Promise.resolve()
      .then(() => props.registry.listVcsBranches(env, tid))
      .catch((fetchError) => {
        branchFetchError = describeError(fetchError);
        return null;
      });
    try {
      const [nextStatus, nextCheckpoints, nextBranches] = await Promise.all([
        props.registry.fetchVcsStatus(env, tid),
        props.registry.fetchCheckpoints(env, tid),
        branchesPromise,
      ]);
      if (mine !== generation) return;
      status.set(nextStatus);
      checkpoints.set(nextCheckpoints);
      branches.set(nextBranches);
      branchError.set(branchFetchError);
    } catch (fetchError) {
      if (mine !== generation) return;
      error.set(describeError(fetchError));
    } finally {
      if (mine === generation) loading.set(false);
    }
  };

  effect(() => {
    const env = environmentId();
    const tid = threadId();
    generation += 1;
    diffGeneration += 1;
    status.set(null);
    checkpoints.set([]);
    branches.set(null);
    loading.set(false);
    error.set(null);
    actionError.set(null);
    branchError.set(null);
    branchBusy.set(false);
    newBranchOpen.set(false);
    newBranchName.set("");
    commitMessage.set("");
    commitResult.set(null);
    selectedKey.set(null);
    diff.set(null);
    diffError.set(null);
    diffLoading.set(false);
    stagingKey.set(null);
    discardingKey.set(null);
    confirmDiscardKey.set(null);
    rollingBackId.set(null);
    if (env !== null && tid !== null) {
      void refresh();
    }
  });

  const selectFile = async (row: VcsEntryRow) => {
    const env = environmentId();
    const tid = threadId();
    if (env === null || tid === null) return;
    const mine = ++diffGeneration;
    confirmDiscardKey.set(null);
    selectedKey.set(row.key);
    diff.set(null);
    diffError.set(null);
    diffLoading.set(true);
    try {
      const patch = await props.registry.fetchVcsDiff(env, tid, row.path, row.staged);
      if (mine !== diffGeneration) return;
      diff.set(patch);
    } catch (fetchError) {
      if (mine !== diffGeneration) return;
      diffError.set(describeError(fetchError));
    } finally {
      if (mine === diffGeneration) diffLoading.set(false);
    }
  };

  const toggleStage = async (row: VcsEntryRow) => {
    const env = environmentId();
    const tid = threadId();
    if (env === null || tid === null || stagingKey() !== null) return;
    stagingKey.set(row.key);
    actionError.set(null);
    try {
      const next = row.staged
        ? await props.registry.unstageFile(env, tid, row.path)
        : await props.registry.stageFile(env, tid, row.path);
      status.set(next);
      confirmDiscardKey.set(null);
      if (selectedKey() !== null && selectedKey()?.endsWith(`:${row.path}`) === true) {
        clearSelectedDiff();
      }
    } catch (stageError) {
      actionError.set(describeError(stageError));
    } finally {
      stagingKey.set(null);
    }
  };

  const switchBranch = async (branch: string) => {
    const env = environmentId();
    const tid = threadId();
    if (env === null || tid === null || branchBusy()) return;
    if (branch === currentBranch()) return;
    branchBusy.set(true);
    branchError.set(null);
    actionError.set(null);
    try {
      const next = await props.registry.checkoutVcsBranch(env, tid, branch, false);
      status.set(next);
      clearSelectedDiff();
      confirmDiscardKey.set(null);
      await refresh();
    } catch (checkoutError) {
      branchError.set(describeError(checkoutError));
    } finally {
      branchBusy.set(false);
    }
  };

  const createBranch = async () => {
    const env = environmentId();
    const tid = threadId();
    const name = newBranchName().trim();
    if (env === null || tid === null || branchBusy()) return;
    if (name === "") {
      branchError.set("Enter a new branch name.");
      return;
    }
    branchBusy.set(true);
    branchError.set(null);
    actionError.set(null);
    try {
      const next = await props.registry.checkoutVcsBranch(env, tid, name, true);
      status.set(next);
      newBranchOpen.set(false);
      newBranchName.set("");
      clearSelectedDiff();
      confirmDiscardKey.set(null);
      await refresh();
    } catch (checkoutError) {
      branchError.set(describeError(checkoutError));
    } finally {
      branchBusy.set(false);
    }
  };

  const requestDiscard = (row: VcsEntryRow) => {
    if (discardingKey() !== null || stagingKey() !== null) return;
    confirmDiscardKey.set(row.key);
  };

  const cancelDiscard = () => {
    confirmDiscardKey.set(null);
  };

  const confirmDiscard = async (row: VcsEntryRow) => {
    const env = environmentId();
    const tid = threadId();
    if (env === null || tid === null || discardingKey() !== null) return;
    discardingKey.set(row.key);
    actionError.set(null);
    try {
      await props.registry.discardVcsFile(env, tid, row.path);
      if (confirmDiscardKey() === row.key) confirmDiscardKey.set(null);
      await refresh();
      const remainingSelected = selectedKey();
      if (remainingSelected !== null) {
        const selectedRow = rows().find((entry) => entry.key === remainingSelected);
        if (selectedRow !== undefined) {
          await selectFile(selectedRow);
        } else {
          clearSelectedDiff();
        }
      }
    } catch (discardError) {
      actionError.set(describeError(discardError));
    } finally {
      discardingKey.set(null);
    }
  };

  const commit = async () => {
    const env = environmentId();
    const tid = threadId();
    if (env === null || tid === null || commitBusy()) return;
    const message = commitMessage().trim();
    if (message === "") {
      actionError.set("Enter a commit message.");
      return;
    }
    commitBusy.set(true);
    actionError.set(null);
    commitResult.set(null);
    try {
      const result = await props.registry.commitChanges(env, tid, message);
      commitMessage.set("");
      commitResult.set(`${shortCommit(result.commitSha)} — ${result.summary}`);
      await refresh();
    } catch (commitError) {
      actionError.set(describeError(commitError));
    } finally {
      commitBusy.set(false);
    }
  };

  const rollback = async (checkpoint: CheckpointRecord) => {
    const env = environmentId();
    const tid = threadId();
    if (env === null || tid === null) return;
    if (checkpoint.status !== "captured" || threadBusy() || rollingBackId() !== null) {
      return;
    }
    rollingBackId.set(checkpoint.id);
    actionError.set(null);
    try {
      await props.registry.rollbackCheckpoint(env, tid, checkpoint.runId);
      await refresh();
    } catch (rollbackError) {
      actionError.set(describeError(rollbackError));
    } finally {
      rollingBackId.set(null);
    }
  };

  return (
    <View class="h-full min-h-0 flex-col">
      <View class="shrink-0 gap-1.5 border-b border-border px-3 py-2" testID="vcs-branch-bar">
        <View class="flex-row flex-wrap items-center gap-1.5">
          <Text class="text-xs font-medium text-muted-foreground">Branch</Text>
          <Select
            items={branchItems()}
            value={currentBranch()}
            onChange={({ value }) => {
              if (value !== null) void switchBranch(value);
            }}
            disabled={branchBusy() || (loading() && currentBranch() === null)}
            accessibilityLabel="Current git branch"
            trigger={
              <SelectTrigger
                label={currentBranch() ?? "detached"}
                minWidth={128}
                maxWidth={210}
              />
            }
            testID="vcs-branch-select"
            popupClass="rounded-lg border border-border bg-popover p-1 text-popover-foreground shadow-md"
            itemClass="rounded-md px-2 py-1.5 text-xs focus:bg-accent focus:text-accent-foreground disabled:opacity-50"
          />
          <UiButton
            size="xs"
            variant="secondary"
            label={newBranchOpen() ? "Cancel" : "+ New branch"}
            accessibilityLabel="Create a new git branch"
            disabled={branchBusy()}
            onPress={() => {
              newBranchOpen.update((open) => !open);
              newBranchName.set("");
              branchError.set(null);
            }}
            testID="vcs-new-branch-toggle"
          />
          <If when={branchBusy()}>
            <Text class="text-xs text-muted-foreground">Updating branch…</Text>
          </If>
        </View>
        <If when={newBranchOpen()}>
          <View class="flex-row items-center gap-1.5">
            <Input
              value={newBranchName()}
              onChange={({ value }) => newBranchName.set(value)}
              onSubmit={() => void createBranch()}
              placeholder="New branch name"
              autoCapitalize="none"
              autoCorrect={false}
              testID="vcs-new-branch-input"
              class="flex-1 min-w-0 rounded-md border border-input bg-background px-2 py-1 text-xs text-foreground placeholder:text-muted-foreground focus:border-ring focus:ring-2 focus:ring-ring"
            />
            <UiButton
              size="xs"
              variant="primary"
              label={branchBusy() ? "Creating…" : "Create"}
              busy={branchBusy()}
              disabled={branchBusy() || newBranchName().trim() === ""}
              onPress={() => void createBranch()}
              testID="vcs-new-branch-submit"
            />
          </View>
        </If>
        <UiErrorBanner message={branchError()} />
      </View>

      <View class="shrink-0 gap-1.5 border-b border-border px-3 py-2">
        <View class="flex-row items-center gap-2">
          <View class="flex-1 min-w-0 flex-row flex-wrap items-center gap-1.5">
            <UiBadge
              label={currentBranch() ?? "detached"}
              tone="info"
              testID="vcs-branch"
            />
            <Text class="text-xs text-muted-foreground">{`HEAD ${shortCommit(status()?.headCommit)}`}</Text>
            <Text class="text-xs text-muted-foreground">
              {`↑${status()?.ahead ?? 0} ↓${status()?.behind ?? 0}`}
            </Text>
          </View>
          <UiButton
            size="xs"
            variant="secondary"
            label={loading() ? "Refreshing…" : "Refresh"}
            busy={loading()}
            disabled={loading()}
            onPress={() => void refresh()}
            testID="vcs-refresh"
          />
        </View>
        <If when={(status()?.rootPath ?? "") !== ""}>
          <Text class="text-xs text-muted-foreground truncate">
            {status()?.rootPath}
          </Text>
        </If>
      </View>

      <Scroll class="flex-1 min-h-0" contentClass="gap-3 p-3">
        <UiErrorBanner message={error()} />
        <UiErrorBanner message={actionError()} />
        <UiErrorBanner message={commitResult()} tone="success" />

        <If when={loading() && status() === null}>
          <Text class="text-xs text-muted-foreground">Loading changes…</Text>
        </If>

        <If when={status() !== null && !loading() && rows().length === 0}>
          <Text class="text-xs text-muted-foreground">No uncommitted changes.</Text>
        </If>

        <If when={unstagedRows().length > 0}>
          <View class="gap-1">
            <Text class="text-xs font-medium text-muted-foreground">
              {`Unstaged (${unstagedRows().length})`}
            </Text>
            <View class="gap-0.5">
              <Each of={unstagedRows()} key={(row) => row.key}>
                {(row) => (
                  <VcsFileRow
                    row={row}
                    selectedKey={selectedKey}
                    stagingKey={stagingKey}
                    discardingKey={discardingKey}
                    confirmDiscardKey={confirmDiscardKey}
                    onSelect={(entry) => void selectFile(entry)}
                    onToggleStage={(entry) => void toggleStage(entry)}
                    onDiscardRequest={requestDiscard}
                    onDiscardConfirm={(entry) => void confirmDiscard(entry)}
                    onDiscardCancel={cancelDiscard}
                  />
                )}
              </Each>
            </View>
          </View>
        </If>

        <If when={stagedRows().length > 0}>
          <View class="gap-1">
            <Text class="text-xs font-medium text-muted-foreground">
              {`Staged (${stagedRows().length})`}
            </Text>
            <View class="gap-0.5">
              <Each of={stagedRows()} key={(row) => row.key}>
                {(row) => (
                  <VcsFileRow
                    row={row}
                    selectedKey={selectedKey}
                    stagingKey={stagingKey}
                    discardingKey={discardingKey}
                    confirmDiscardKey={confirmDiscardKey}
                    onSelect={(entry) => void selectFile(entry)}
                    onToggleStage={(entry) => void toggleStage(entry)}
                    onDiscardRequest={requestDiscard}
                    onDiscardConfirm={(entry) => void confirmDiscard(entry)}
                    onDiscardCancel={cancelDiscard}
                  />
                )}
              </Each>
            </View>
          </View>
        </If>

        <If when={status() !== null}>
          <View class="gap-1.5 rounded-md border border-border bg-background p-2">
            <Text class="text-xs font-medium text-muted-foreground">Commit</Text>
            <View class="flex-row items-center gap-1.5">
              <Input
                value={commitMessage()}
                onChange={({ value }) => commitMessage.set(value)}
                onSubmit={() => void commit()}
                placeholder="Commit message"
                testID="vcs-commit-input"
                class="flex-1 min-w-0 rounded-md border border-input bg-card px-2 py-1 text-xs text-foreground placeholder:text-muted-foreground focus:border-ring focus:ring-2 focus:ring-ring"
              />
              <UiButton
                size="xs"
                variant="primary"
                label={commitBusy() ? "Committing…" : "Commit"}
                busy={commitBusy()}
                disabled={commitBusy() || commitMessage().trim() === ""}
                onPress={() => void commit()}
                testID="vcs-commit-submit"
              />
            </View>
          </View>
        </If>

        <If when={selectedKey() !== null}>
          <View class="gap-1.5">
            <Text class="text-xs font-medium text-muted-foreground">
              {selectedKey()?.startsWith("staged:") ? "Staged diff" : "Unstaged diff"}
            </Text>
            <UiErrorBanner message={diffError()} />
            <If when={diffLoading()}>
              <Text class="text-xs text-muted-foreground">Loading diff…</Text>
            </If>
            <If when={diff() !== null}>
              <View class="gap-1.5">
                <If when={diff()?.binary === true}>
                  <Text class="text-xs text-muted-foreground">Binary file cannot be shown as text.</Text>
                </If>
                <If when={diff()?.truncated === true}>
                  <UiErrorBanner
                    tone="warning"
                    message="This diff is truncated by the server."
                  />
                </If>
                <If when={diff()?.binary !== true && diffLines().length === 0}>
                  <Text class="text-xs text-muted-foreground">No diff output.</Text>
                </If>
                <If when={diff()?.binary !== true && diffLines().length > 0}>
                  <View class="overflow-hidden rounded-md border border-border bg-background">
                    <Scroll style={{ maxHeight: 320 }} contentClass="py-1">
                      <View class="min-w-full">
                        <Each of={diffLines()} key="index">
                          {(line) => (
                            <View class="px-2" classList={diffLineClassList(line().kind)}>
                              <Text
                                class="text-xs font-mono select-text"
                                classList={diffLineClassList(line().kind)}
                              >
                                {line().text === "" ? " " : line().text}
                              </Text>
                            </View>
                          )}
                        </Each>
                      </View>
                    </Scroll>
                  </View>
                </If>
              </View>
            </If>
          </View>
        </If>

        <View class="gap-1.5">
          <View class="flex-row items-center gap-2">
            <Text class="flex-1 text-xs font-medium text-muted-foreground">
              {`Checkpoints (${checkpoints().length})`}
            </Text>
            <If when={threadBusy()}>
              <Text class="text-xs text-amber-700 dark:text-amber-300">
                Turn running
              </Text>
            </If>
          </View>
          <If when={checkpoints().length === 0}>
            <Text class="text-xs text-muted-foreground">No checkpoints captured yet.</Text>
          </If>
          <View class="gap-1">
            <Each of={checkpoints()} key={(checkpoint) => checkpoint.id}>
              {(checkpoint) => {
                const meta = computed(() => checkpointStatusMeta(checkpoint().status));
                const busy = computed(() => rollingBackId() === checkpoint().id);
                const rollbackDisabled = computed(
                  () =>
                    checkpoint().status !== "captured" ||
                    threadBusy() ||
                    rollingBackId() !== null,
                );
                return (
                  <View class="gap-1 rounded-md border border-border bg-background p-2">
                    <View class="flex-row items-center gap-1.5">
                      <UiBadge label={meta().label} tone={meta().tone} />
                      <Text class="flex-1 min-w-0 truncate text-xs font-mono text-foreground">
                        {checkpoint().gitRef}
                      </Text>
                    </View>
                    <Text class="text-xs text-muted-foreground">
                      {`Run ${checkpoint().runId} · ${formatClock(checkpoint().createdAt)}`}
                    </Text>
                    <If when={checkpoint().error !== undefined}>
                      <Text class="text-xs text-red-700 dark:text-red-300 select-text">
                        {checkpoint().error}
                      </Text>
                    </If>
                    <View class="flex-row items-center gap-2">
                      <UiButton
                        size="xs"
                        variant="secondary"
                        label={busy() ? "Rolling back…" : "Rollback"}
                        busy={busy()}
                        disabled={rollbackDisabled()}
                        onPress={() => void rollback(checkpoint())}
                        testID={`checkpoint-rollback-${checkpoint().id}`}
                      />
                      <If when={checkpoint().status === "pending"}>
                        <Text class="flex-1 text-xs text-muted-foreground">
                          Rollback is disabled while this checkpoint is still pending.
                        </Text>
                      </If>
                      <If
                        when={
                          checkpoint().status === "captured" &&
                          threadBusy() &&
                          !busy()
                        }
                      >
                        <Text class="flex-1 text-xs text-muted-foreground">
                          Wait for the current turn to settle before rolling back.
                        </Text>
                      </If>
                    </View>
                  </View>
                );
              }}
            </Each>
          </View>
        </View>
      </Scroll>
    </View>
  );
}
