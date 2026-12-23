import { cleanup, computed, Scroll, signal, Text, View } from "nsh";
import { Button, Dialog, Input } from "nsh/base";
import type { EnvironmentId, GitBranchInfo, GitBranchesSnapshot, ProjectId } from "../contracts";
import type { ClientRegistry } from "../runtime";
import { mergeBranchSnapshot } from "./branchToolbar";
import { describeError } from "./logic";
import { UiButton } from "./primitives";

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
  onCreate: (ref?: string) => Promise<void>;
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
  let disposed = false;
  cleanup(() => {
    disposed = true;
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
      if (cursor && incoming.current !== page()?.current) {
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

  const unavailable = computed(() => busy() || loading() || !project() || !page()?.isRepo ||
    (!selection() && !page()?.current && !page()?.branches.length));
  async function submit() {
    if (unavailable() || disposed) return;
    busy.set(true);
    error.set("");
    try {
      await props.onCreate(selection());
    } catch (err) {
      if (!disposed) error.set(describeError(err));
    } finally {
      if (!disposed) busy.set(false);
    }
  }
  return (
    <Dialog open={true} onClose={() => { if (!busy()) props.onClose(); }}
      accessibilityLabel="New worktree thread" backdropClass="bg-black/40"
      class="w-full max-w-lg rounded-xl border border-border bg-popover p-4 shadow-xl">
      <View testID="worktree-base-dialog" class="gap-2" style={{ height: 420 }}>
        <Text class="text-sm font-semibold text-foreground">New worktree thread</Text>
        <Text class="text-xs text-muted-foreground truncate">
          {project()?.workspaceRoot ?? "Project no longer available"}
        </Text>
        <Input autoFocus testID="worktree-base-search" accessibilityLabel="Search base branches"
          placeholder="Search local and remote branches" value={query()} disabled={busy()}
          onChange={({ value }) => {
            request?.abort();
            clearTimeout(timer);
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
                  {[(branch().isRemote ? "Remote" : "Local"), branch().current && "Current", branch().isDefault && "Default"].filter(Boolean).join(" · ")}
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
        <If when={!!error()}><Text role="alert" class="text-xs text-destructive">{error()}</Text></If>
        <View class="flex-row justify-end items-center gap-2">
          <If when={failedPage() !== null}>
            <UiButton label="Retry" testID="worktree-base-retry" onPress={() => void load(failedPage() ?? 0)} />
          </If>
          <UiButton label="Cancel" variant="secondary" disabled={busy()} onPress={props.onClose} />
          <UiButton label={busy() ? "Creating…" : "Create worktree"} testID="worktree-base-create"
            disabled={unavailable()} onPress={() => void submit()} />
        </View>
      </View>
    </Dialog>
  );
}
