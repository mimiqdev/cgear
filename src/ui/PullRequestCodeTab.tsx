import { cleanup, computed, effect, Scroll, signal, Text, untracked, View } from "nsh";
import { Button, Input } from "nsh/base";

import type {
  PullRequestDiffFile,
  PullRequestDiffFileStatus,
  PullRequestDiffResponse,
  PullRequestInfo,
} from "../contracts";
import type { ClientRegistry } from "../runtime";
import { UiIcon } from "./icons";
import { describeError } from "./logic";
import { UiBadge, UiButton, UiErrorBanner } from "./primitives";
import {
  filterDiffFiles,
  formatDiffFileStatus,
  parseUnifiedPatch,
  type ParsedDiffLineKind,
} from "./pullRequestDiff";

export interface PullRequestCodeTabProps {
  registry: ClientRegistry;
  pr: PullRequestInfo;
  revision: number;
}

function diffFileKey(file: PullRequestDiffFile): string {
  return file.previousPath ? `${file.previousPath}->${file.path}` : file.path;
}

function diffLineRowClassList(kind: ParsedDiffLineKind): Record<string, boolean> {
  return {
    "bg-emerald-500/12": kind === "add",
    "bg-rose-500/12": kind === "del",
    "bg-muted/30": kind === "meta",
  };
}

function diffLineMarker(kind: ParsedDiffLineKind): string {
  switch (kind) {
    case "add":
      return "+";
    case "del":
      return "-";
    case "context":
      return " ";
    case "meta":
      return "";
  }
}

function diffLineMarkerClassList(kind: ParsedDiffLineKind): Record<string, boolean> {
  return {
    "text-emerald-600 dark:text-emerald-400": kind === "add",
    "text-rose-600 dark:text-rose-400": kind === "del",
    "text-muted-foreground/50": kind === "context" || kind === "meta",
  };
}

function diffLineTextClassList(kind: ParsedDiffLineKind): Record<string, boolean> {
  return {
    "text-foreground": kind === "context" || kind === "add" || kind === "del",
    "text-muted-foreground italic": kind === "meta",
  };
}

function fileStatusBadge(status: PullRequestDiffFileStatus) {
  return formatDiffFileStatus(status);
}

function fileDisplayPath(file: PullRequestDiffFile): string {
  return file.previousPath ? `${file.previousPath} → ${file.path}` : file.path;
}

interface PullRequestDiffFileCardProps {
  file: () => PullRequestDiffFile;
  collapsed: () => boolean;
  onToggle: () => void;
}

function PullRequestDiffFileCard(props: PullRequestDiffFileCardProps) {
  const statusMeta = computed(() => fileStatusBadge(props.file().status));
  const hunks = computed(() => {
    const file = props.file();
    if (file.patchOmitted || !file.patch) return [];
    return parseUnifiedPatch(file.patch).map((hunk, hunkIndex) => ({
      key: `${hunkIndex}:${hunk.oldStart}:${hunk.newStart}`,
      header: hunk.header,
      lines: hunk.lines.map((line, lineIndex) => ({
        key: `${lineIndex}:${line.kind}:${line.oldLine ?? ""}:${line.newLine ?? ""}`,
        ...line,
      })),
    }));
  });

  return (
    <View
      class="overflow-hidden rounded-lg border border-border/60 bg-background"
      testID={`pr-code-file-${props.file().path}`}
    >
      <Button
        onPress={props.onToggle}
        accessibilityLabel={`${props.collapsed() ? "Expand" : "Collapse"} diff for ${props.file().path}`}
        testID={`pr-code-file-toggle-${props.file().path}`}
        class="w-full flex-row items-center gap-2 bg-muted/25 px-2.5 py-2 transition hover:bg-muted/45 active:opacity-80"
      >
        <UiIcon
          name={props.collapsed() ? "chevronRight" : "chevronDown"}
          class="size-3.5 shrink-0 tint-muted-foreground"
        />
        <UiBadge label={statusMeta().badge} tone={statusMeta().tone} mono />
        <Text class="flex-1 min-w-0 truncate text-xs font-mono text-foreground select-text">
          {fileDisplayPath(props.file())}
        </Text>
        <View class="shrink-0 flex-row items-center gap-1.5">
          <If when={props.file().additions > 0 || props.file().deletions === 0}>
            <Text class="text-[11px] font-mono tabular-nums text-emerald-600 dark:text-emerald-400">
              {`+${props.file().additions}`}
            </Text>
          </If>
          <If when={props.file().deletions > 0}>
            <Text class="text-[11px] font-mono tabular-nums text-rose-600 dark:text-rose-400">
              {`-${props.file().deletions}`}
            </Text>
          </If>
        </View>
      </Button>

      <If when={!props.collapsed()}>
        <View class="border-t border-border/50">
          <If when={props.file().patchOmitted === true || !props.file().patch}>
            <View class="px-3 py-2.5">
              <Text class="text-xs text-muted-foreground">
                Diff omitted for this file (binary or too large). Open on host to view.
              </Text>
            </View>
          </If>

          <If when={props.file().patchOmitted !== true && Boolean(props.file().patch)}>
            <If when={hunks().length === 0}>
              <View class="px-3 py-2.5">
                <Text class="text-xs text-muted-foreground">
                  No textual changes in this file.
                </Text>
              </View>
            </If>

            <Each of={hunks()} key={(hunk) => hunk.key}>
              {(hunk) => (
                <View>
                  <View class="border-y border-border/50 bg-muted/50 px-2.5 py-1">
                    <Text class="font-mono text-[11px] text-muted-foreground select-text">
                      {hunk().header}
                    </Text>
                  </View>
                  <Each of={hunk().lines} key={(line) => line.key}>
                    {(line) => (
                      <View
                        class="flex-row items-start px-1.5"
                        classList={diffLineRowClassList(line().kind)}
                      >
                        <Text class="w-9 shrink-0 pr-1.5 text-right font-mono text-[11px] leading-5 tabular-nums text-muted-foreground/70">
                          {line().oldLine === null ? "" : String(line().oldLine)}
                        </Text>
                        <Text class="w-9 shrink-0 pr-1.5 text-right font-mono text-[11px] leading-5 tabular-nums text-muted-foreground/70">
                          {line().newLine === null ? "" : String(line().newLine)}
                        </Text>
                        <Text
                          class="w-3.5 shrink-0 text-center font-mono text-[11px] leading-5"
                          classList={diffLineMarkerClassList(line().kind)}
                        >
                          {diffLineMarker(line().kind)}
                        </Text>
                        <Text
                          class="flex-1 min-w-0 font-mono text-[11px] leading-5 select-text"
                          classList={diffLineTextClassList(line().kind)}
                        >
                          {line().text === "" ? " " : line().text}
                        </Text>
                      </View>
                    )}
                  </Each>
                </View>
              )}
            </Each>
          </If>
        </View>
      </If>
    </View>
  );
}

export function PullRequestCodeTab(props: PullRequestCodeTabProps) {
  const diff = signal<PullRequestDiffResponse | null>(null);
  const loading = signal(false);
  const error = signal<string | null>(null);
  const filterQuery = signal("");
  const collapsedKeys = signal<ReadonlySet<string>>(new Set());

  const prIdentity = computed(
    () =>
      `${props.pr.forge}:${props.pr.repo}:${props.pr.number}:${props.pr.headSha ?? ""}`,
  );
  const scope = computed(() =>
    JSON.stringify([
      props.registry.activeEnvironmentId(),
      props.registry.activeThreadId(),
      prIdentity(),
      props.revision,
    ]),
  );

  let previousIdentity = "";
  let previousScope = "";
  let controller: AbortController | undefined;

  cleanup(() => {
    controller?.abort();
    controller = undefined;
  });

  const load = async () => {
    const envId = props.registry.activeEnvironmentId();
    const threadId = props.registry.activeThreadId();
    const key = scope();
    controller?.abort();
    controller = undefined;
    if (envId === null || threadId === null) {
      loading.set(false);
      return;
    }
    const request = new AbortController();
    controller = request;
    const valid = () => !request.signal.aborted && scope() === key;
    loading.set(true);
    error.set(null);
    try {
      const response = await props.registry.fetchPullRequestDiff(
        envId,
        threadId,
        props.pr,
        request.signal,
      );
      if (!valid()) return;
      diff.set(response);
    } catch (err) {
      if (!valid()) return;
      error.set(describeError(err));
    } finally {
      if (controller === request) {
        controller = undefined;
        loading.set(false);
      }
    }
  };

  effect(() => {
    const identity = prIdentity();
    const key = scope();
    if (identity !== previousIdentity) {
      previousIdentity = identity;
      diff.set(null);
      filterQuery.set("");
      collapsedKeys.set(new Set());
    }
    if (key !== previousScope) {
      previousScope = key;
      error.set(null);
    }
    untracked(() => void load());
  });

  const allFiles = computed(() => diff()?.files ?? []);
  const filteredFiles = computed(() => filterDiffFiles(allFiles(), filterQuery()));
  const totalAdditions = computed(() => diff()?.totalAdditions ?? 0);
  const totalDeletions = computed(() => diff()?.totalDeletions ?? 0);
  const fileCountLabel = computed(() => {
    const count = allFiles().length;
    return `${count} ${count === 1 ? "file" : "files"}`;
  });

  const allCollapsed = computed(() => {
    const visible = filteredFiles();
    if (visible.length === 0) return false;
    const collapsed = collapsedKeys();
    return visible.every((file) => collapsed.has(diffFileKey(file)));
  });

  const toggleFile = (file: PullRequestDiffFile) => {
    const key = diffFileKey(file);
    const next = new Set(collapsedKeys());
    if (next.has(key)) next.delete(key);
    else next.add(key);
    collapsedKeys.set(next);
  };

  const toggleAllFiles = () => {
    const visible = filteredFiles();
    if (visible.length === 0) return;
    const next = new Set(collapsedKeys());
    if (allCollapsed()) {
      for (const file of visible) next.delete(diffFileKey(file));
    } else {
      for (const file of visible) next.add(diffFileKey(file));
    }
    collapsedKeys.set(next);
  };

  return (
    <View class="flex-1 min-h-0 flex-col gap-2" testID="pr-code-tab">
      <View class="shrink-0 gap-2 border-b border-border/60 pb-2">
        <View class="flex-row flex-wrap items-center justify-between gap-2">
          <View class="flex-row items-center gap-2 min-w-0">
            <Text class="text-xs font-medium text-muted-foreground tabular-nums">
              {diff() === null ? "Changed files" : fileCountLabel()}
            </Text>
            <If when={diff() !== null}>
              <View class="flex-row items-center gap-1.5">
                <Text class="text-[11px] font-mono tabular-nums text-emerald-600 dark:text-emerald-400">
                  {`+${totalAdditions()}`}
                </Text>
                <Text class="text-[11px] font-mono tabular-nums text-rose-600 dark:text-rose-400">
                  {`-${totalDeletions()}`}
                </Text>
              </View>
            </If>
          </View>
          <UiButton
            size="xs"
            variant="ghost"
            label={allCollapsed() ? "Expand all" : "Collapse all"}
            disabled={filteredFiles().length === 0}
            testID="pr-code-toggle-all"
            onPress={toggleAllFiles}
          />
        </View>

        <Input
          testID="pr-code-filter"
          value={filterQuery()}
          onChange={({ value }) => filterQuery.set(value)}
          placeholder="Filter files…"
          autoCapitalize="none"
          autoCorrect={false}
          class="h-7 w-full rounded-md border border-border/60 bg-background px-2 text-xs text-foreground placeholder:text-muted-foreground focus:border-ring focus:ring-2 focus:ring-ring"
        />

        <If when={diff()?.truncated === true}>
          <UiErrorBanner
            tone="warning"
            message="Diff truncated at 100 changed files. Open on host to view the remaining files."
          />
        </If>
      </View>

      <If when={error() !== null}>
        <View class="shrink-0 gap-2">
          <UiErrorBanner
            message={error()}
            actionLabel="Retry"
            onAction={() => void load()}
          />
        </View>
      </If>

      <Scroll class="flex-1 min-h-0" contentClass="gap-2 pb-4">
        <If when={loading() && diff() === null}>
          <View class="items-center py-8">
            <Text class="text-xs text-muted-foreground">Loading diff…</Text>
          </View>
        </If>

        <If when={!loading() && error() === null && diff() !== null && allFiles().length === 0}>
          <View class="items-center py-8">
            <Text class="text-xs text-muted-foreground">
              No changed files in this pull request.
            </Text>
          </View>
        </If>

        <If when={allFiles().length > 0 && filteredFiles().length === 0}>
          <View class="items-center gap-2 py-8">
            <Text class="text-xs text-muted-foreground">
              No files match your filter.
            </Text>
            <UiButton
              size="xs"
              variant="ghost"
              label="Clear filter"
              onPress={() => filterQuery.set("")}
            />
          </View>
        </If>

        <Each of={filteredFiles()} key={(file) => diffFileKey(file)}>
          {(file) => (
            <PullRequestDiffFileCard
              file={file}
              collapsed={() => collapsedKeys().has(diffFileKey(file()))}
              onToggle={() => toggleFile(file())}
            />
          )}
        </Each>
      </Scroll>
    </View>
  );
}
