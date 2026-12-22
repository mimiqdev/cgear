import type { Accessor } from "nsh";
import { computed, effect, Scroll, signal, Text, View } from "nsh";
import { Button, Input } from "nsh/base";

import type {
  CheckpointRecord,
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
import { UiBadge, UiButton, UiErrorBanner } from "./primitives";

export interface ChangesTabProps {
  registry: ClientRegistry;
}

function diffLineClassList(kind: DiffDisplayLine["kind"]): Record<string, boolean> {
  return {
    "bg-emerald-500/10 text-emerald-700 dark:text-emerald-300": kind === "add",
    "bg-red-500/10 text-red-700 dark:text-red-300": kind === "del",
    "bg-sky-500/10 text-sky-700 dark:text-sky-300": kind === "hunk",
    "text-muted-foreground": kind === "meta",
    "text-foreground": kind === "context",
  };
}

interface VcsFileRowProps {
  row: Accessor<VcsEntryRow>;
  selectedKey: Accessor<string | null>;
  stagingKey: Accessor<string | null>;
  onSelect: (row: VcsEntryRow) => void;
  onToggleStage: (row: VcsEntryRow) => void;
}

function VcsFileRow(props: VcsFileRowProps) {
  const selected = computed(() => props.selectedKey() === props.row().key);
  const staging = computed(() => props.stagingKey() === props.row().key);
  const statusLabel = computed(() => vcsChangeStatusLabel(props.row().status));
  const statusTone = computed(() => vcsChangeStatusTone(props.row().status));
  const side = computed(() => (props.row().staged ? "staged" : "unstaged"));

  return (
    <View
      class="flex-row items-center gap-1 rounded-md"
      classList={{ "bg-accent": selected() }}
    >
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
        label={
          staging() ? "…" : props.row().staged ? "Unstage" : "Stage"
        }
        accessibilityLabel={`${props.row().staged ? "Unstage" : "Stage"} ${props.row().path}`}
        disabled={props.stagingKey() !== null && !staging()}
        busy={staging()}
        onPress={() => props.onToggleStage(props.row())}
        testID={`vcs-${props.row().staged ? "unstage" : "stage"}-${props.row().path}`}
      />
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
  const loading = signal(false);
  const error = signal<string | null>(null);
  const actionError = signal<string | null>(null);

  const commitMessage = signal("");
  const commitBusy = signal(false);
  const commitResult = signal<string | null>(null);

  const selectedKey = signal<string | null>(null);
  const diff = signal<GitFilePatch | null>(null);
  const diffLoading = signal(false);
  const diffError = signal<string | null>(null);

  const stagingKey = signal<string | null>(null);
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

  const refresh = async () => {
    const env = environmentId();
    const tid = threadId();
    if (env === null || tid === null) return;
    const mine = ++generation;
    loading.set(true);
    error.set(null);
    try {
      const [nextStatus, nextCheckpoints] = await Promise.all([
        props.registry.fetchVcsStatus(env, tid),
        props.registry.fetchCheckpoints(env, tid),
      ]);
      if (mine !== generation) return;
      status.set(nextStatus);
      checkpoints.set(nextCheckpoints);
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
    loading.set(false);
    error.set(null);
    actionError.set(null);
    commitMessage.set("");
    commitResult.set(null);
    selectedKey.set(null);
    diff.set(null);
    diffError.set(null);
    diffLoading.set(false);
    stagingKey.set(null);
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
      if (selectedKey() !== null && selectedKey()?.endsWith(`:${row.path}`) === true) {
        selectedKey.set(null);
        diff.set(null);
        diffError.set(null);
        diffGeneration += 1;
        diffLoading.set(false);
      }
    } catch (stageError) {
      actionError.set(describeError(stageError));
    } finally {
      stagingKey.set(null);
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
      <View class="shrink-0 gap-1.5 border-b border-border px-3 py-2">
        <View class="flex-row items-center gap-2">
          <View class="flex-1 min-w-0 flex-row flex-wrap items-center gap-1.5">
            <UiBadge
              label={
                status()?.branch !== undefined && status()?.branch !== ""
                  ? (status()?.branch ?? "detached")
                  : "detached"
              }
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
                    onSelect={(entry) => void selectFile(entry)}
                    onToggleStage={(entry) => void toggleStage(entry)}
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
                    onSelect={(entry) => void selectFile(entry)}
                    onToggleStage={(entry) => void toggleStage(entry)}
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
