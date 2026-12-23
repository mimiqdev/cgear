import { computed, effect, Scroll, signal, Text, View } from "nsh";
import { Button, Input, Popover } from "nsh/base";

import type { GitBranchesSnapshot } from "../contracts";
import type { ClientRegistry } from "../runtime";
import { UiIcon, UiIconButton } from "./icons";
import { describeError, environmentById } from "./logic";
import { UiButton, UiErrorBanner } from "./primitives";

export interface BranchToolbarProps {
  registry: ClientRegistry;
}

export function BranchToolbar(props: BranchToolbarProps) {
  const open = signal(false);
  const branches = signal<GitBranchesSnapshot | null>(null);
  const hasGitRepo = signal(false);
  const loading = signal(false);
  const busy = signal(false);
  const error = signal<string | null>(null);
  const newBranchOpen = signal(false);
  const newBranchName = signal("");

  let generation = 0;

  const store = computed(() => props.registry.activeStore());
  const detail = computed(() => store()?.activeThreadDetail() ?? null);
  const threads = computed(() => store()?.threads() ?? []);
  const environmentId = computed(() => props.registry.activeEnvironmentId());
  const threadId = computed(() => props.registry.activeThreadId());
  const savedEnvironment = computed(() =>
    environmentById(props.registry.environments(), environmentId()),
  );
  const activeThread = computed(() => {
    const tid = threadId();
    if (tid === null) return null;
    const currentDetail = detail();
    if (currentDetail !== null && currentDetail.thread.id === tid) {
      return currentDetail.thread;
    }
    return threads().find((thread) => thread.id === tid) ?? null;
  });

  const machineLabel = computed(() => {
    const env = savedEnvironment();
    if (env === null) return null;
    const display = env.displayName.trim();
    if (display !== "") return display;
    return `${env.host}:${env.port}`;
  });

  const isWorktree = computed(() => activeThread()?.workspace?.mode === "worktree");
  const workspaceModeLabel = computed(() => (isWorktree() ? "Worktree" : "Local"));

  const currentBranch = computed(() => {
    const snap = branches();
    if (snap !== null) {
      if (snap.current && snap.current.trim() !== "") return snap.current;
      const marked = snap.branches.find((b) => b.current);
      if (marked !== undefined) return marked.name;
    }
    const threadBranch = activeThread()?.workspace?.branch;
    if (threadBranch !== undefined && threadBranch.trim() !== "") return threadBranch;
    return null;
  });

  const branchList = computed(() => branches()?.branches ?? []);

  const showBranchSwitcher = computed(
    () => activeThread() !== null && hasGitRepo() && currentBranch() !== null,
  );

  const loadBranches = async (env: string, tid: string, showSpinner = false) => {
    const mine = ++generation;
    if (showSpinner) loading.set(true);
    try {
      const snap = await props.registry.listVcsBranches(env, tid);
      if (mine !== generation) return;
      const hasCurrent =
        (snap.current !== undefined && snap.current.trim() !== "") ||
        snap.branches.some((b) => b.current);
      if (!hasCurrent && snap.branches.length === 0) {
        branches.set(null);
        hasGitRepo.set(false);
        return;
      }
      branches.set(snap);
      hasGitRepo.set(true);
      error.set(null);
    } catch {
      if (mine !== generation) return;
      branches.set(null);
      hasGitRepo.set(false);
    } finally {
      if (mine === generation && showSpinner) {
        loading.set(false);
      }
    }
  };

  effect(() => {
    const env = environmentId();
    const tid = threadId();
    open.set(false);
    newBranchOpen.set(false);
    newBranchName.set("");
    error.set(null);
    if (env === null || tid === null) {
      generation += 1;
      branches.set(null);
      hasGitRepo.set(false);
      loading.set(false);
      return;
    }
    void loadBranches(env, tid, false);
  });

  const switchBranch = async (branch: string) => {
    const env = environmentId();
    const tid = threadId();
    if (env === null || tid === null || busy()) return;
    if (branch === currentBranch()) {
      open.set(false);
      return;
    }
    busy.set(true);
    error.set(null);
    try {
      await props.registry.checkoutVcsBranch(env, tid, branch, false);
      open.set(false);
      await loadBranches(env, tid, false);
    } catch (checkoutError) {
      error.set(describeError(checkoutError));
    } finally {
      busy.set(false);
    }
  };

  const createBranch = async () => {
    const env = environmentId();
    const tid = threadId();
    const name = newBranchName().trim();
    if (env === null || tid === null || busy()) return;
    if (name === "") {
      error.set("Enter a branch name.");
      return;
    }
    busy.set(true);
    error.set(null);
    try {
      await props.registry.checkoutVcsBranch(env, tid, name, true);
      newBranchOpen.set(false);
      newBranchName.set("");
      open.set(false);
      await loadBranches(env, tid, false);
    } catch (createError) {
      error.set(describeError(createError));
    } finally {
      busy.set(false);
    }
  };

  const handleOpenChange = (nextOpen: boolean) => {
    open.set(nextOpen);
    if (nextOpen) {
      error.set(null);
      const env = environmentId();
      const tid = threadId();
      if (env !== null && tid !== null) {
        void loadBranches(env, tid, true);
      }
    } else {
      newBranchOpen.set(false);
      newBranchName.set("");
      error.set(null);
    }
  };

  return (
    <If when={machineLabel() !== null || activeThread() !== null}>
      <View
        testID="branch-toolbar"
        class="w-full self-center flex-row items-center justify-between gap-2 px-2 pt-1.5"
        style={{ maxWidth: 736 }}
      >
        <View class="min-w-0 flex-row items-center gap-2">
          <If when={machineLabel()}>
            {(label) => (
              <View class="min-w-0 flex-row items-center gap-1">
                <UiIcon name="server" class="size-3 shrink-0 tint-muted-foreground" />
                <Text class="truncate text-xs text-muted-foreground" style={{ maxWidth: 160 }}>
                  {label()}
                </Text>
              </View>
            )}
          </If>

          <If when={machineLabel() !== null && activeThread() !== null}>
            <View class="h-3 border-l border-border/70" />
          </If>

          <If when={activeThread() !== null}>
            <View class="shrink-0 flex-row items-center gap-1">
              <UiIcon name="gitBranch" class="size-3 shrink-0 tint-muted-foreground" />
              <Text class="text-xs text-muted-foreground">{workspaceModeLabel()}</Text>
            </View>
          </If>
        </View>

        <If when={showBranchSwitcher()}>
          <Popover
            open={open()}
            onOpenChange={({ open: nextOpen }) => handleOpenChange(nextOpen)}
            placement="top"
            align="end"
            offset={6}
            popupClass="w-64 overflow-hidden rounded-xl border border-border/80 bg-popover p-1.5 text-popover-foreground shadow-xl"
            trigger={
              <Button
                accessibilityLabel="Switch branch"
                testID="branch-toolbar-trigger"
                class="h-6 min-w-0 flex-row items-center gap-1 rounded-md px-1.5 text-xs text-muted-foreground transition hover:bg-accent/70 hover:text-foreground active:opacity-80"
                style={{ maxWidth: 240 }}
              >
                <UiIcon name="gitBranch" class="size-3 shrink-0 tint-muted-foreground" />
                <Text class="min-w-0 truncate text-xs text-muted-foreground">
                  {currentBranch() ?? ""}
                </Text>
                <UiIcon name="chevronDown" class="size-3 shrink-0 tint-muted-foreground" />
              </Button>
            }
          >
            <View class="gap-1">
              <View class="flex-row items-center justify-between px-2 py-1">
                <Text class="text-xs font-medium text-muted-foreground">Branches</Text>
                <If when={loading()}>
                  <Text class="text-xs text-muted-foreground">Loading…</Text>
                </If>
              </View>

              <Scroll style={{ maxHeight: 200 }} contentClass="gap-0.5">
                <Each of={branchList()} key={(branch) => branch.name}>
                  {(branch) => (
                    <Button
                      disabled={busy()}
                      selected={branch().name === currentBranch()}
                      onPress={() => void switchBranch(branch().name)}
                      testID={`branch-toolbar-option-${branch().name}`}
                      class="h-7 w-full flex-row items-center gap-2 rounded-md px-2 text-xs transition hover:bg-accent/70 active:opacity-80 disabled:opacity-40"
                      classList={{
                        "bg-accent/60 text-foreground": branch().name === currentBranch(),
                        "text-foreground/90": branch().name !== currentBranch(),
                      }}
                    >
                      <View class="flex-1 min-w-0 flex-row items-center gap-2">
                        <UiIcon
                          name="gitBranch"
                          class="size-3 shrink-0 tint-muted-foreground"
                        />
                        <Text class="min-w-0 flex-1 truncate text-xs font-medium">
                          {branch().name}
                        </Text>
                        <If when={branch().name === currentBranch()}>
                          <UiIcon name="check" class="size-3.5 shrink-0 tint-foreground" />
                        </If>
                      </View>
                    </Button>
                  )}
                </Each>
              </Scroll>

              <UiErrorBanner message={error()} />

              <View class="my-0.5 border-t border-border/60" />

              <If when={!newBranchOpen()}>
                <Button
                  disabled={busy()}
                  onPress={() => {
                    error.set(null);
                    newBranchOpen.set(true);
                  }}
                  testID="branch-toolbar-new-toggle"
                  class="h-7 w-full flex-row items-center gap-1.5 rounded-md px-2 text-xs text-muted-foreground transition hover:bg-accent/70 hover:text-foreground active:opacity-80 disabled:opacity-40"
                >
                  <UiIcon name="plus" class="size-3 shrink-0 tint-muted-foreground" />
                  <Text class="text-xs font-medium">New branch</Text>
                </Button>
              </If>

              <If when={newBranchOpen()}>
                <View class="flex-row items-center gap-1 px-1 py-0.5">
                  <Input
                    value={newBranchName()}
                    onChange={({ value }) => newBranchName.set(value)}
                    onSubmit={() => void createBranch()}
                    placeholder="feature/my-branch"
                    autoFocus
                    autoCapitalize="none"
                    autoCorrect={false}
                    submitBehavior="submit"
                    testID="branch-toolbar-new-input"
                    class="h-7 flex-1 min-w-0 rounded-md border border-input bg-background px-2 text-xs font-mono text-foreground placeholder:text-muted-foreground focus:border-ring focus:ring-1 focus:ring-ring"
                  />
                  <UiButton
                    size="xs"
                    variant="primary"
                    label={busy() ? "…" : "Create"}
                    disabled={busy()}
                    onPress={() => void createBranch()}
                    testID="branch-toolbar-new-submit"
                  />
                  <UiIconButton
                    icon="x"
                    size="xs"
                    accessibilityLabel="Cancel new branch"
                    onPress={() => {
                      newBranchOpen.set(false);
                      newBranchName.set("");
                      error.set(null);
                    }}
                  />
                </View>
              </If>
            </View>
          </Popover>
        </If>
      </View>
    </If>
  );
}
