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

const CODE_FILE_EXTENSIONS = new Set([
  "ts",
  "tsx",
  "rs",
  "js",
  "json",
  "css",
  "md",
  "toml",
]);

function fileIconName(name: string): "fileCode" | "file" {
  const dot = name.lastIndexOf(".");
  if (dot <= 0 || dot === name.length - 1) return "file";
  const extension = name.slice(dot + 1).toLowerCase();
  return CODE_FILE_EXTENSIONS.has(extension) ? "fileCode" : "file";
}

function sortEntries(entries: readonly FileEntry[]): FileEntry[] {
  const next = entries.slice();
  next.sort((a, b) => {
    if (a.isDir !== b.isDir) return a.isDir ? -1 : 1;
    return a.name.localeCompare(b.name);
  });
  return next;
}

interface TreeRow {
  readonly key: string;
  readonly kind: "entry" | "note";
  readonly name: string;
  readonly path: string;
  readonly depth: number;
  readonly isDir: boolean;
  readonly expanded: boolean;
  readonly isError: boolean;
  readonly isCode: boolean;
}

export function FilesTab(props: FilesTabProps) {
  const environmentId = computed(() => props.registry.activeEnvironmentId());
  const threadId = computed(() => props.registry.activeThreadId());

  // Directory contents are cached per workspace-relative directory path.
  // The workspace root uses the empty string as its key.
  const childrenByDir = signal<Record<string, FileEntry[]>>({});
  const expandedDirs = signal<Record<string, boolean>>({});
  const loadingDirs = signal<Record<string, boolean>>({});
  const dirErrors = signal<Record<string, string>>({});

  const rootEntries = computed(() => childrenByDir()[""] ?? null);
  const rootError = computed(() => dirErrors()[""] ?? null);
  const rootLoading = computed(() => loadingDirs()[""] === true);
  const treeLoading = computed(() =>
    Object.values(loadingDirs()).some((loading) => loading === true),
  );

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

  let treeGeneration = 0;
  let searchGeneration = 0;
  let fileGeneration = 0;
  let lastContext = "";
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

  const clearDirectoryError = (key: string) => {
    dirErrors.update((errors) => {
      if (errors[key] === undefined) return errors;
      const next = { ...errors };
      delete next[key];
      return next;
    });
  };

  const setDirectoryLoading = (key: string, loading: boolean) => {
    loadingDirs.update((current) => {
      if (loading) return { ...current, [key]: true };
      if (current[key] !== true) return current;
      const next = { ...current };
      delete next[key];
      return next;
    });
  };

  const loadDirectory = async (env: string, tid: string, dir: string | null) => {
    const key = dir ?? "";
    const generation = treeGeneration;
    setDirectoryLoading(key, true);
    clearDirectoryError(key);
    try {
      const list = await props.registry.listFiles(env, tid, dir ?? undefined);
      if (generation !== treeGeneration) return;
      childrenByDir.update((cache) => ({ ...cache, [key]: sortEntries(list) }));
    } catch (listError) {
      if (generation !== treeGeneration) return;
      const message = describeError(listError);
      dirErrors.update((errors) => ({ ...errors, [key]: message }));
      if (key === "") {
        childrenByDir.update((cache) => ({ ...cache, [key]: [] }));
      }
    } finally {
      if (generation === treeGeneration) {
        setDirectoryLoading(key, false);
      }
    }
  };

  const toggleDirectory = (dir: string) => {
    const wasExpanded = expandedDirs()[dir] === true;
    expandedDirs.update((current) => ({ ...current, [dir]: !wasExpanded }));
    if (wasExpanded) return;
    if (childrenByDir()[dir] !== undefined) return;
    if (loadingDirs()[dir] === true) return;
    const env = environmentId();
    const tid = threadId();
    if (env === null || tid === null) return;
    void loadDirectory(env, tid, dir);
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

  const expandAncestors = (path: string) => {
    const segments = path.split("/").filter((segment) => segment !== "");
    if (segments.length <= 1) return;
    const env = environmentId();
    const tid = threadId();
    if (env === null || tid === null) return;
    const nextExpanded = { ...expandedDirs() };
    const cache = childrenByDir();
    const loading = loadingDirs();
    let ancestor = "";
    for (const segment of segments.slice(0, -1)) {
      ancestor = ancestor === "" ? segment : `${ancestor}/${segment}`;
      nextExpanded[ancestor] = true;
      if (cache[ancestor] === undefined && loading[ancestor] !== true) {
        void loadDirectory(env, tid, ancestor);
      }
    }
    expandedDirs.set(nextExpanded);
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
    treeGeneration += 1;
    const expanded = Object.keys(expandedDirs()).filter(
      (dir) => expandedDirs()[dir] === true,
    );
    childrenByDir.set({});
    loadingDirs.set({});
    dirErrors.set({});
    void loadDirectory(env, tid, null);
    for (const dir of expanded) {
      void loadDirectory(env, tid, dir);
    }
  };

  effect(() => {
    const env = environmentId();
    const tid = threadId();
    const contextKey = `${env ?? ""}:${tid ?? ""}`;
    if (contextKey === lastContext) return;
    lastContext = contextKey;
    treeGeneration += 1;
    searchGeneration += 1;
    fileGeneration += 1;
    childrenByDir.set({});
    expandedDirs.set({});
    loadingDirs.set({});
    dirErrors.set({});
    searchQuery.set("");
    searchResults.set(null);
    searching.set(false);
    searchError.set(null);
    activeSearchLabel.set(null);
    lastRequestedPath = null;
    resetFileState();
    if (env !== null && tid !== null) {
      void loadDirectory(env, tid, null);
    }
  });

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
    expandAncestors(requested);
    void openFile(requested).finally(() => {
      if (lastRequestedPath === requested) props.onFileOpened?.();
    });
  });

  const treeRows = computed<TreeRow[]>(() => {
    const cache = childrenByDir();
    const expanded = expandedDirs();
    const loading = loadingDirs();
    const errors = dirErrors();
    const rows: TreeRow[] = [];

    const appendDirectory = (dirKey: string, depth: number) => {
      const entries = cache[dirKey];
      if (entries === undefined) {
        if (loading[dirKey] === true) {
          if (depth > 0) {
            rows.push({
              key: `note:loading:${dirKey}`,
              kind: "note",
              name: "Loading…",
              path: dirKey,
              depth,
              isDir: false,
              expanded: false,
              isError: false,
              isCode: false,
            });
          }
        } else if (errors[dirKey] !== undefined) {
          rows.push({
            key: `note:error:${dirKey}`,
            kind: "note",
            name: errors[dirKey] ?? "Could not list folder.",
            path: dirKey,
            depth,
            isDir: false,
            expanded: false,
            isError: true,
            isCode: false,
          });
        }
        return;
      }
      if (entries.length === 0) {
        if (dirKey !== "") {
          rows.push({
            key: `note:empty:${dirKey}`,
            kind: "note",
            name: "Empty folder",
            path: dirKey,
            depth,
            isDir: false,
            expanded: false,
            isError: false,
            isCode: false,
          });
        }
        return;
      }
      for (const entry of entries) {
        const isExpanded = entry.isDir && expanded[entry.path] === true;
        rows.push({
          key: `${entry.isDir ? "d" : "f"}:${entry.path}`,
          kind: "entry",
          name: entry.name,
          path: entry.path,
          depth,
          isDir: entry.isDir,
          expanded: isExpanded,
          isError: false,
          isCode: !entry.isDir && fileIconName(entry.name) === "fileCode",
        });
        if (isExpanded) appendDirectory(entry.path, depth + 1);
      }
    };

    appendDirectory("", 0);
    return rows;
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
          accessibilityLabel={treeLoading() ? "Refreshing files" : "Refresh files"}
          disabled={treeLoading()}
          onPress={refreshCurrent}
          testID="files-refresh"
        />
      </View>

      <Scroll class="flex-1 min-h-0" contentClass="gap-0.5 p-1.5">
        <UiErrorBanner message={rootError()} />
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
                    <UiIcon
                      name={fileIconName(match().path)}
                      class="size-3.5 shrink-0 tint-muted-foreground"
                    />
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
            <If
              when={
                rootEntries() !== null &&
                rootEntries()?.length === 0 &&
                rootError() === null
              }
            >
              <Text class="px-2 py-1 text-xs text-muted-foreground">
                This folder is empty.
              </Text>
            </If>
            <If when={rootLoading() && rootEntries() === null && rootError() === null}>
              <Text class="px-2 py-1 text-xs text-muted-foreground">Loading files…</Text>
            </If>
            <Each of={treeRows()} key={(row) => row.key}>
              {(row) => (
                <View class="flex-col">
                  <If when={row().kind === "entry"}>
                    <Button
                      onPress={() => {
                        if (row().isDir) toggleDirectory(row().path);
                        else void openFile(row().path);
                      }}
                      accessibilityLabel={
                        row().isDir
                          ? `${row().expanded ? "Collapse" : "Expand"} folder ${row().name}`
                          : `Open file ${row().path}`
                      }
                      testID={`files-entry-${row().path}`}
                      class="h-7 w-full flex-row items-center gap-1.5 rounded-md transition hover:bg-accent/60 active:opacity-80"
                      classList={{
                        "bg-accent/70": openedFile()?.path === row().path,
                      }}
                      style={{ paddingLeft: 8 + row().depth * 12, paddingRight: 8 }}
                    >
                      <If when={row().isDir}>
                        <UiIcon
                          name={row().expanded ? "chevronDown" : "chevronRight"}
                          class="size-3 shrink-0 tint-muted-foreground/70"
                        />
                        <UiIcon
                          name={row().expanded ? "folderOpen" : "folder"}
                          class="size-3.5 shrink-0 tint-muted-foreground"
                        />
                      </If>
                      <If when={!row().isDir}>
                        <View class="size-3 shrink-0" />
                        <UiIcon
                          name={row().isCode ? "fileCode" : "file"}
                          class="size-3.5 shrink-0 tint-muted-foreground"
                        />
                      </If>
                      <Text
                        class="flex-1 min-w-0 truncate text-xs text-foreground"
                        classList={{
                          "font-medium": row().isDir || openedFile()?.path === row().path,
                        }}
                      >
                        {row().name}
                      </Text>
                      <If when={row().isDir && loadingDirs()[row().path] === true}>
                        <Text class="shrink-0 text-xs text-muted-foreground/60">…</Text>
                      </If>
                    </Button>
                  </If>
                  <If when={row().kind === "note"}>
                    <View
                      class="h-6 flex-row items-center"
                      style={{ paddingLeft: 8 + row().depth * 12, paddingRight: 8 }}
                    >
                      <Text
                        class="flex-1 min-w-0 truncate text-xs"
                        classList={{
                          "text-red-700 dark:text-red-300 select-text": row().isError,
                          "text-muted-foreground/70": !row().isError,
                        }}
                        testID={`files-tree-note-${row().key}`}
                      >
                        {row().name}
                      </Text>
                    </View>
                  </If>
                </View>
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
              <UiIcon
                name={fileIconName(openedFile()?.path ?? "")}
                class="size-3.5 shrink-0 tint-muted-foreground"
              />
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
  );
}
