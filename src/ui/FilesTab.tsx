import { computed, effect, Scroll, signal, Text, View } from "nsh";
import { Button, Input } from "nsh/base";

import type {
  FileContent,
  FileEntry,
  FileSearchMatch,
  FileWriteRequest,
  FileWriteResult,
} from "../contracts";
import type { ClientRegistry } from "../runtime";
import { UiIcon, UiIconButton } from "./icons";
import { describeError } from "./logic";
import { UiButton, UiErrorBanner } from "./primitives";

export interface FilesTabProps {
  registry: ClientRegistry;
  requestedFilePath?: string | null;
  onFileOpened?: () => void;
}

function sortEntries(entries: readonly FileEntry[]): FileEntry[] {
  const next = entries.slice();
  next.sort((a, b) => {
    if (a.isDir !== b.isDir) return a.isDir ? -1 : 1;
    return a.name.localeCompare(b.name);
  });
  return next;
}

export function FilesTab(props: FilesTabProps) {
  const environmentId = computed(() => props.registry.activeEnvironmentId());
  const threadId = computed(() => props.registry.activeThreadId());

  const dirStack = signal<Array<string | null>>([null]);
  const currentDir = computed(() => {
    const stack = dirStack();
    return stack[stack.length - 1] ?? null;
  });
  const canGoUp = computed(() => dirStack().length > 1);

  const entries = signal<FileEntry[]>([]);
  const browserLoading = signal(false);
  const browserError = signal<string | null>(null);
  const sortedEntries = computed(() => sortEntries(entries()));

  const searchQuery = signal("");
  const searchResults = signal<FileSearchMatch[] | null>(null);
  const searching = signal(false);
  const searchError = signal<string | null>(null);
  const activeSearchLabel = signal<string | null>(null);
  const searchActive = computed(
    () => searchResults() !== null || activeSearchLabel() !== null,
  );

  const openedFile = signal<FileContent | null>(null);
  const editorValue = signal("");
  const fileLoading = signal(false);
  const fileError = signal<string | null>(null);
  const saving = signal(false);
  const saveError = signal<string | null>(null);
  const saveStatus = signal<string | null>(null);
  const conflict = signal<FileWriteResult | null>(null);

  let entriesGeneration = 0;
  let searchGeneration = 0;
  let fileGeneration = 0;
  let lastContext = "";
  let lastLoadKey = "";
  let lastRequestedPath: string | null = null;

  const resetFileState = () => {
    fileGeneration += 1;
    openedFile.set(null);
    editorValue.set("");
    fileLoading.set(false);
    fileError.set(null);
    saving.set(false);
    saveError.set(null);
    saveStatus.set(null);
    conflict.set(null);
  };

  const loadEntries = async (
    env: string,
    tid: string,
    dir: string | null,
  ) => {
    const mine = ++entriesGeneration;
    browserLoading.set(true);
    browserError.set(null);
    try {
      const list = await props.registry.listFiles(env, tid, dir ?? undefined);
      if (mine !== entriesGeneration) return;
      entries.set(list);
    } catch (listError) {
      if (mine !== entriesGeneration) return;
      entries.set([]);
      browserError.set(describeError(listError));
    } finally {
      if (mine === entriesGeneration) browserLoading.set(false);
    }
  };

  effect(() => {
    const env = environmentId();
    const tid = threadId();
    const contextKey = `${env ?? ""}:${tid ?? ""}`;
    if (contextKey !== lastContext) {
      lastContext = contextKey;
      lastLoadKey = "";
      lastRequestedPath = null;
      entriesGeneration += 1;
      searchGeneration += 1;
      dirStack.set([null]);
      entries.set([]);
      browserLoading.set(false);
      browserError.set(null);
      searchQuery.set("");
      searchResults.set(null);
      searching.set(false);
      searchError.set(null);
      activeSearchLabel.set(null);
      resetFileState();
    }

    const dir = currentDir();
    if (env === null || tid === null) return;
    const loadKey = `${contextKey}:${dir ?? ""}`;
    if (loadKey === lastLoadKey) return;
    lastLoadKey = loadKey;
    void loadEntries(env, tid, dir);
  });

  const goInto = (dir: string) => {
    dirStack.update((stack) => [...stack, dir]);
    searchQuery.set("");
    searchResults.set(null);
    searchError.set(null);
    activeSearchLabel.set(null);
  };

  const goUp = () => {
    dirStack.update((stack) => (stack.length > 1 ? stack.slice(0, -1) : stack));
    searchQuery.set("");
    searchResults.set(null);
    searchError.set(null);
    activeSearchLabel.set(null);
  };

  const runSearch = async () => {
    const env = environmentId();
    const tid = threadId();
    if (env === null || tid === null) return;
    const query = searchQuery().trim();
    if (query === "") {
      searchGeneration += 1;
      searchResults.set(null);
      searchError.set(null);
      activeSearchLabel.set(null);
      searching.set(false);
      return;
    }
    const mine = ++searchGeneration;
    searching.set(true);
    searchError.set(null);
    try {
      const results = await props.registry.searchFiles(env, tid, query);
      if (mine !== searchGeneration) return;
      searchResults.set(results);
      activeSearchLabel.set(query);
    } catch (searchFailure) {
      if (mine !== searchGeneration) return;
      searchResults.set(null);
      activeSearchLabel.set(query);
      searchError.set(describeError(searchFailure));
    } finally {
      if (mine === searchGeneration) searching.set(false);
    }
  };

  const clearSearch = () => {
    searchGeneration += 1;
    searchQuery.set("");
    searchResults.set(null);
    searchError.set(null);
    activeSearchLabel.set(null);
    searching.set(false);
  };

  const refreshCurrent = () => {
    const env = environmentId();
    const tid = threadId();
    if (env === null || tid === null) return;
    if (searchActive()) {
      void runSearch();
      return;
    }
    void loadEntries(env, tid, currentDir());
  };

  const openFile = async (path: string) => {
    const env = environmentId();
    const tid = threadId();
    if (env === null || tid === null) return;
    const mine = ++fileGeneration;
    fileLoading.set(true);
    fileError.set(null);
    saveError.set(null);
    saveStatus.set(null);
    conflict.set(null);
    try {
      const file = await props.registry.readFile(env, tid, path);
      if (mine !== fileGeneration) return;
      openedFile.set(file);
      editorValue.set(file.content);
    } catch (readError) {
      if (mine !== fileGeneration) return;
      fileError.set(describeError(readError));
    } finally {
      if (mine === fileGeneration) fileLoading.set(false);
    }
  };

  effect(() => {
    const requested = props.requestedFilePath ?? null;
    if (requested === null) {
      lastRequestedPath = null;
      return;
    }
    const env = environmentId();
    const tid = threadId();
    if (env === null || tid === null) return;
    if (requested === lastRequestedPath) return;
    lastRequestedPath = requested;
    void openFile(requested).finally(() => {
      if (lastRequestedPath === requested) props.onFileOpened?.();
    });
  });

  const save = async (force = false) => {
    const env = environmentId();
    const tid = threadId();
    const file = openedFile();
    if (env === null || tid === null || file === null || file.binary || saving()) {
      return;
    }
    const content = editorValue();
    saving.set(true);
    saveError.set(null);
    saveStatus.set(null);
    try {
      const request: FileWriteRequest = { path: file.path, content };
      if (!force && file.sha256 !== "") request.expectedSha256 = file.sha256;
      const result = await props.registry.writeFile(env, tid, request);
      if (result.conflict) {
        conflict.set(result);
        return;
      }
      conflict.set(null);
      openedFile.set({ ...file, content, sha256: result.sha256 });
      saveStatus.set(`Saved ${result.path}`);
    } catch (writeError) {
      saveError.set(describeError(writeError));
    } finally {
      saving.set(false);
    }
  };

  const reloadFromDisk = () => {
    const file = openedFile();
    if (file === null) return;
    conflict.set(null);
    void openFile(file.path);
  };

  const openConflictContent = computed(() => conflict()?.diskContent ?? null);

  return (
    <View class="h-full min-h-0 flex-col">
      <View class="shrink-0 border-b border-border/60 px-2 py-1.5 flex-row items-center gap-1.5">
        <UiIcon name="search" class="size-3.5 shrink-0 tint-muted-foreground" />
        <Input
          value={searchQuery()}
          onChange={({ value }) => {
            searchQuery.set(value);
            if (value.trim() === "") {
              searchGeneration += 1;
              searchResults.set(null);
              searchError.set(null);
              activeSearchLabel.set(null);
              searching.set(false);
            }
          }}
          onSubmit={() => void runSearch()}
          placeholder="Search workspace files…"
          autoCapitalize="none"
          autoCorrect={false}
          submitBehavior="submit"
          testID="files-search-input"
          class="h-7 flex-1 min-w-0 bg-transparent px-0 text-xs text-foreground placeholder:text-muted-foreground focus:outline-none"
        />
        <If when={searchActive()}>
          <UiIconButton
            icon="x"
            size="xs"
            accessibilityLabel="Clear search"
            onPress={clearSearch}
            testID="files-search-clear"
          />
        </If>
        <UiIconButton
          icon="search"
          size="xs"
          accessibilityLabel={searching() ? "Searching files" : "Search files"}
          disabled={searching() || searchQuery().trim() === ""}
          onPress={() => void runSearch()}
          testID="files-search-submit"
        />
        <UiIconButton
          icon="refresh"
          size="xs"
          accessibilityLabel={browserLoading() ? "Refreshing files" : "Refresh files"}
          disabled={browserLoading()}
          onPress={refreshCurrent}
          testID="files-refresh"
        />
      </View>

      <View class="shrink-0 h-8 border-b border-border/60 px-2 flex-row items-center gap-1.5">
        <If when={canGoUp()}>
          <UiIconButton
            icon="arrowUp"
            size="xs"
            accessibilityLabel="Parent folder"
            onPress={goUp}
            testID="files-dir-up"
          />
        </If>
        <UiIcon name="folder" class="size-3.5 shrink-0 tint-muted-foreground" />
        <Text class="flex-1 min-w-0 truncate text-xs font-mono text-muted-foreground">
          {currentDir() ?? "Workspace root"}
        </Text>
      </View>

      <View class="flex-1 min-h-0 flex-col">
        <Scroll class="flex-1 min-h-0" contentClass="gap-0.5 p-1.5">
          <UiErrorBanner message={browserError()} />
          <UiErrorBanner message={searchError()} />

          <If when={searchActive()}>
            <View class="gap-0.5">
              <Text class="px-2 pb-0.5 pt-1 text-xs font-medium text-muted-foreground">
                {activeSearchLabel() !== null
                  ? `Results for “${activeSearchLabel() ?? ""}”`
                  : "Search results"}
              </Text>
              <If when={!searching() && (searchResults()?.length ?? 0) === 0}>
                <Text class="px-2 text-xs text-muted-foreground">No matching files.</Text>
              </If>
              <Each
                of={searchResults() ?? []}
                key={(match, index) => `${match.path}:${match.line}:${index}`}
              >
                {(match) => (
                  <Button
                    onPress={() => void openFile(match().path)}
                    accessibilityLabel={`Open ${match().path}`}
                    testID={`files-search-result-${match().path}:${match().line}`}
                    class="gap-0.5 rounded-md px-2 py-1 transition hover:bg-accent/60 active:opacity-80"
                  >
                    <View class="flex-row items-center gap-2">
                      <UiIcon name="fileCode" class="size-3.5 shrink-0 tint-muted-foreground" />
                      <Text class="flex-1 min-w-0 truncate text-xs font-mono text-foreground">
                        {match().path}
                      </Text>
                      <Text class="shrink-0 text-xs font-mono text-muted-foreground/60">
                        {`L${match().line}`}
                      </Text>
                    </View>
                    <Text class="pl-5 text-xs text-muted-foreground truncate">
                      {match().preview}
                    </Text>
                  </Button>
                )}
              </Each>
            </View>
          </If>

          <If when={!searchActive()}>
            <View class="gap-0.5">
              <If when={browserLoading() && entries().length === 0}>
                <Text class="px-2 py-1 text-xs text-muted-foreground">Loading files…</Text>
              </If>
              <If when={!browserLoading() && entries().length === 0 && browserError() === null}>
                <Text class="px-2 py-1 text-xs text-muted-foreground">This folder is empty.</Text>
              </If>
              <Each of={sortedEntries()} key={(entry) => `${entry.isDir ? "d" : "f"}:${entry.path}`}>
                {(entry) => (
                  <Button
                    onPress={() => {
                      if (entry().isDir) goInto(entry().path);
                      else void openFile(entry().path);
                    }}
                    accessibilityLabel={
                      entry().isDir ? `Open folder ${entry().name}` : `Open file ${entry().path}`
                    }
                    testID={`files-entry-${entry().name}`}
                    class="h-7 w-full flex-row items-center gap-2 rounded-md px-2 transition hover:bg-accent/60 active:opacity-80"
                  >
                    <UiIcon
                      name={entry().isDir ? "folder" : "fileCode"}
                      class="size-3.5 shrink-0 tint-muted-foreground"
                    />
                    <Text
                      class="flex-1 min-w-0 truncate text-xs text-foreground"
                      classList={{ "font-medium": entry().isDir }}
                    >
                      {entry().name}
                    </Text>
                    <If when={entry().isDir}>
                      <UiIcon
                        name="chevronRight"
                        class="size-3 shrink-0 tint-muted-foreground/50"
                      />
                    </If>
                  </Button>
                )}
              </Each>
            </View>
          </If>
        </Scroll>

        <If when={fileLoading() || fileError() !== null || openedFile() !== null}>
          <View
            class="shrink-0 gap-1.5 border-t border-border/60 bg-background p-2"
            style={{ maxHeight: 380 }}
          >
            <UiErrorBanner message={fileError()} />

            <If when={fileLoading() && openedFile() === null}>
              <Text class="text-xs text-muted-foreground">Opening file…</Text>
            </If>

            <If when={openedFile() !== null}>
              <View class="flex-row items-center gap-1.5">
                <UiIcon name="fileCode" class="size-3.5 shrink-0 tint-muted-foreground" />
                <Text class="flex-1 min-w-0 truncate text-xs font-mono font-medium text-foreground">
                  {openedFile()?.path}
                </Text>
                <If when={openedFile()?.binary === true}>
                  <Text class="shrink-0 text-xs text-muted-foreground">binary</Text>
                </If>
                <UiButton
                  size="xs"
                  variant="primary"
                  label={saving() ? "Saving…" : "Save"}
                  busy={saving()}
                  disabled={saving() || openedFile()?.binary === true}
                  onPress={() => void save()}
                  testID="files-save"
                />
              </View>

              <UiErrorBanner message={saveError()} />
              <If when={saveStatus() !== null}>
                <Text class="text-xs text-emerald-700 dark:text-emerald-300">
                  {saveStatus()}
                </Text>
              </If>

              <If when={conflict() !== null}>
                <View
                  testID="files-conflict"
                  class="gap-1.5 rounded-md border border-amber-500/30 bg-amber-500/10 p-2"
                >
                  <View class="flex-row items-center gap-1.5">
                    <Text class="shrink-0 text-xs font-medium text-amber-800 dark:text-amber-200">
                      External edit conflict
                    </Text>
                    <Text class="flex-1 text-xs text-amber-800/90 dark:text-amber-200/90">
                      This file changed on disk after it was opened. Your save was not written.
                    </Text>
                  </View>
                  <View class="gap-1">
                    <Text class="text-xs font-medium text-amber-800 dark:text-amber-200">
                      Disk content
                    </Text>
                    <Scroll
                      style={{ maxHeight: 120 }}
                      contentClass="rounded-md border border-border/60 bg-background p-2"
                    >
                      <Text class="text-xs font-mono select-text text-foreground">
                        {openConflictContent() ?? "(disk content unavailable)"}
                      </Text>
                    </Scroll>
                  </View>
                  <View class="flex-row flex-wrap items-center gap-1.5">
                    <UiButton
                      size="xs"
                      variant="secondary"
                      label="Reload disk version"
                      onPress={reloadFromDisk}
                      testID="files-conflict-reload"
                    />
                    <UiButton
                      size="xs"
                      variant="danger"
                      label="Overwrite disk"
                      disabled={saving()}
                      onPress={() => void save(true)}
                      testID="files-conflict-overwrite"
                    />
                  </View>
                </View>
              </If>

              <If when={openedFile()?.binary === true}>
                <Text class="text-xs text-muted-foreground">
                  {`Binary file (${openedFile()?.sizeBytes ?? 0} bytes) cannot be edited as text.`}
                </Text>
              </If>

              <If when={openedFile()?.binary !== true}>
                <Input
                  value={editorValue()}
                  onChange={({ value }) => {
                    editorValue.set(value);
                    saveStatus.set(null);
                  }}
                  multiline
                  submitBehavior="newline"
                  autoCapitalize="none"
                  autoCorrect={false}
                  testID="files-editor"
                  class="w-full rounded-md bg-muted/30 px-2.5 py-2 text-xs font-mono text-foreground placeholder:text-muted-foreground focus:ring-2 focus:ring-ring"
                  style={{ minHeight: 170 }}
                />
              </If>
            </If>
          </View>
        </If>
      </View>
    </View>
  );
}
