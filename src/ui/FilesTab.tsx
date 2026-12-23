import { computed, effect, Scroll, signal, Text, View } from "nsh";
import { Button, Input } from "nsh/base";

import type {
  FileContent,
  FileEntry,
  FileEntryMatch,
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

function formatFileQuoteSnippet(
  path: string,
  startLine: number,
  endLine: number,
  excerpt: string,
  note: string,
): string {
  const rangeLabel = startLine === endLine ? `L${startLine}` : `L${startLine}-L${endLine}`;
  const ticks = excerpt.match(/`+/g) ?? [];
  let maxTicks = 2;
  for (const run of ticks) {
    if (run.length > maxTicks) maxTicks = run.length;
  }
  const fence = "`".repeat(maxTicks + 1);
  const header = `> \`${path}:${rangeLabel}\``;
  const trimmedNote = note.trim();
  if (trimmedNote === "") {
    return `${header}\n${fence}\n${excerpt}\n${fence}`;
  }
  return `${header}\n${fence}\n${excerpt}\n${fence}\n${trimmedNote}`;
}

function countLines(text: string): number {
  if (text === "") return 1;
  return text.split("\n").length;
}

function locateExcerptLineRange(
  content: string,
  selected: string,
): { startLine: number; endLine: number } | null {
  if (selected === "") return null;
  const index = content.indexOf(selected);
  if (index === -1) return null;
  const before = content.slice(0, index);
  const startLine = before.split("\n").length;
  const endLine = startLine + selected.split("\n").length - 1;
  return { startLine, endLine };
}

interface FilesBrowserSelectionLike {
  toString?: () => string;
}

interface FilesActiveElementLike {
  tagName?: string;
  value?: unknown;
  selectionStart?: unknown;
  selectionEnd?: unknown;
}

interface FilesBrowserGlobal {
  document?: { activeElement?: FilesActiveElementLike | null } | null;
  getSelection?: () => FilesBrowserSelectionLike | string | null | undefined;
}

function readFileSelection(
  content: string,
): { text: string; startLine: number; endLine: number } | null {
  try {
    const host = globalThis as unknown as FilesBrowserGlobal;
    const active = host.document?.activeElement ?? null;
    const tag = active?.tagName?.toUpperCase() ?? "";
    if (
      (tag === "TEXTAREA" || tag === "INPUT") &&
      typeof active?.value === "string" &&
      active.value === content &&
      typeof active.selectionStart === "number" &&
      typeof active.selectionEnd === "number" &&
      active.selectionEnd > active.selectionStart
    ) {
      const selected = content.slice(active.selectionStart, active.selectionEnd);
      if (selected.trim() !== "") {
        const before = content.slice(0, active.selectionStart);
        const startLine = before.split("\n").length;
        const endLine = startLine + selected.split("\n").length - 1;
        return { text: selected, startLine, endLine };
      }
    }
    if (tag === "INPUT" || tag === "TEXTAREA") return null;
    const selection = host.getSelection?.();
    if (selection === null || selection === undefined) return null;
    const raw =
      typeof selection === "string"
        ? selection
        : typeof selection.toString === "function"
          ? selection.toString()
          : "";
    if (typeof raw !== "string" || raw.trim() === "") return null;
    const range = locateExcerptLineRange(content, raw);
    if (range === null) return null;
    return { text: raw, startLine: range.startLine, endLine: range.endLine };
  } catch {
    return null;
  }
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
  const searchMode = signal<"files" | "content">("files");
  const searchCaseSensitive = signal(false);
  const searchWholeWord = signal(false);
  const searchRegex = signal(false);
  const searchResults = signal<FileSearchMatch[] | null>(null);
  const entryResults = signal<FileEntryMatch[] | null>(null);
  const entryResultsTruncated = signal(false);
  const searching = signal(false);
  const searchError = signal<string | null>(null);
  const activeSearchLabel = signal<string | null>(null);
  const searchActive = computed(
    () =>
      searchResults() !== null ||
      entryResults() !== null ||
      activeSearchLabel() !== null,
  );

  const openedFile = signal<FileContent | null>(null);
  const editorValue = signal("");
  const fileLoading = signal(false);
  const fileError = signal<string | null>(null);
  const saving = signal(false);
  const saveError = signal<string | null>(null);
  const saveStatus = signal<string | null>(null);
  const conflict = signal<FileWriteResult | null>(null);
  const quoteOpen = signal(false);
  const quoteStartLine = signal("1");
  const quoteEndLine = signal("1");
  const quoteNote = signal("");
  const quoting = signal(false);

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
    quoteOpen.set(false);
    quoteStartLine.set("1");
    quoteEndLine.set("1");
    quoteNote.set("");
    quoting.set(false);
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
    quoteOpen.set(false);
    quoteNote.set("");
    try {
      const file = await props.registry.readFile(env, tid, path);
      if (mine !== fileGeneration) return;
      openedFile.set(file);
      editorValue.set(file.content);
      const totalLines = countLines(file.content);
      quoteStartLine.set("1");
      quoteEndLine.set(String(Math.min(totalLines, 20)));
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

  const clearSearchResults = () => {
    searchGeneration += 1;
    searchResults.set(null);
    entryResults.set(null);
    entryResultsTruncated.set(false);
    searchError.set(null);
    activeSearchLabel.set(null);
    searching.set(false);
  };

  const runSearch = async () => {
    const env = environmentId();
    const tid = threadId();
    if (env === null || tid === null) return;
    const query = searchQuery().trim();
    if (query === "") {
      clearSearchResults();
      return;
    }
    const mode = searchMode();
    const mine = ++searchGeneration;
    searching.set(true);
    searchError.set(null);
    try {
      if (mode === "files") {
        const result = await props.registry.searchFileEntries(env, tid, query);
        if (mine !== searchGeneration) return;
        searchResults.set(null);
        entryResults.set(result.matches);
        entryResultsTruncated.set(result.truncated);
        activeSearchLabel.set(query);
      } else {
        const result = await props.registry.searchFiles(env, tid, query, undefined, {
          caseSensitive: searchCaseSensitive(),
          wholeWord: searchWholeWord(),
          regex: searchRegex(),
        });
        if (mine !== searchGeneration) return;
        entryResults.set(null);
        entryResultsTruncated.set(result.truncated);
        searchResults.set(result.matches);
        activeSearchLabel.set(query);
      }
    } catch (searchFailure) {
      if (mine !== searchGeneration) return;
      searchResults.set(null);
      entryResults.set(null);
      entryResultsTruncated.set(false);
      activeSearchLabel.set(query);
      searchError.set(describeError(searchFailure));
    } finally {
      if (mine === searchGeneration) searching.set(false);
    }
  };

  const setSearchMode = (mode: "files" | "content") => {
    if (searchMode() === mode) return;
    searchMode.set(mode);
    clearSearchResults();
    if (searchQuery().trim() !== "") {
      void runSearch();
    }
  };

  const toggleCaseSensitive = () => {
    searchCaseSensitive.update((current) => !current);
    if (searchMode() === "content" && searchQuery().trim() !== "") {
      void runSearch();
    }
  };

  const toggleWholeWord = () => {
    searchWholeWord.update((current) => !current);
    if (searchMode() === "content" && searchQuery().trim() !== "") {
      void runSearch();
    }
  };

  const toggleRegex = () => {
    searchRegex.update((current) => !current);
    if (searchMode() === "content" && searchQuery().trim() !== "") {
      void runSearch();
    }
  };

  const clearSearch = () => {
    searchQuery.set("");
    clearSearchResults();
  };

  const revealDirectory = (dirPath: string) => {
    const env = environmentId();
    const tid = threadId();
    if (env === null || tid === null) return;
    clearSearch();
    expandAncestors(`${dirPath}/_`);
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
    entryResults.set(null);
    entryResultsTruncated.set(false);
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

  const appendQuoteToDraft = async (
    path: string,
    startLine: number,
    endLine: number,
    excerpt: string,
    note: string,
  ) => {
    const env = environmentId();
    const tid = threadId();
    if (env === null || tid === null || quoting()) return;
    const snippet = formatFileQuoteSnippet(path, startLine, endLine, excerpt, note);
    const existing = props.registry.getDraft(env, tid);
    const nextDraft =
      existing.trim() === ""
        ? `${snippet}\n\n`
        : `${existing.trimEnd()}\n\n${snippet}\n\n`;
    quoting.set(true);
    saveError.set(null);
    try {
      await props.registry.setDraft(env, tid, nextDraft);
      saveStatus.set("Quoted to composer");
      quoteOpen.set(false);
      quoteNote.set("");
    } catch (quoteError) {
      saveError.set(describeError(quoteError));
    } finally {
      quoting.set(false);
    }
  };

  const handleQuoteButton = () => {
    const file = openedFile();
    if (file === null || file.binary) return;
    const content = editorValue();
    const selected = readFileSelection(content);
    if (selected !== null) {
      void appendQuoteToDraft(
        file.path,
        selected.startLine,
        selected.endLine,
        selected.text,
        "",
      );
      return;
    }
    const nextOpen = !quoteOpen();
    if (nextOpen) {
      const totalLines = countLines(content);
      const parsedStart = Number.parseInt(quoteStartLine().trim(), 10);
      const parsedEnd = Number.parseInt(quoteEndLine().trim(), 10);
      if (!Number.isFinite(parsedStart) || parsedStart < 1 || parsedStart > totalLines) {
        quoteStartLine.set("1");
      }
      if (!Number.isFinite(parsedEnd) || parsedEnd < 1 || parsedEnd > totalLines) {
        quoteEndLine.set(String(Math.min(totalLines, 20)));
      }
    }
    quoteOpen.set(nextOpen);
  };

  const insertQuoteRange = () => {
    const file = openedFile();
    if (file === null || file.binary) return;
    const lines = editorValue().split("\n");
    const totalLines = Math.max(1, lines.length);
    const rawStart = Number.parseInt(quoteStartLine().trim(), 10);
    const rawEnd = Number.parseInt(quoteEndLine().trim(), 10);
    let startLine = Number.isFinite(rawStart) ? Math.min(totalLines, Math.max(1, rawStart)) : 1;
    let endLine = Number.isFinite(rawEnd) ? Math.min(totalLines, Math.max(1, rawEnd)) : startLine;
    if (startLine > endLine) {
      const swap = startLine;
      startLine = endLine;
      endLine = swap;
    }
    const excerpt = lines.slice(startLine - 1, endLine).join("\n");
    void appendQuoteToDraft(file.path, startLine, endLine, excerpt, quoteNote());
  };

  const openConflictContent = computed(() => conflict()?.diskContent ?? null);

  return (
    <View class="h-full min-h-0 flex-col">
      <View class="shrink-0 border-b border-border/60 px-2 py-1.5 gap-1">
        <View class="flex-row items-center gap-1.5">
          <UiIcon name="search" class="size-3.5 shrink-0 tint-muted-foreground" />
          <Input
            value={searchQuery()}
            onChange={({ value }) => {
              searchQuery.set(value);
              if (value.trim() === "") {
                clearSearchResults();
              }
            }}
            onSubmit={() => void runSearch()}
            placeholder={
              searchMode() === "files"
                ? "Find files by name…"
                : "Search file contents…"
            }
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
        <View class="flex-row items-center gap-1">
          <Button
            onPress={() => setSearchMode("files")}
            selected={searchMode() === "files"}
            accessibilityLabel="Search filenames"
            testID="files-search-mode-files"
            class="h-5 rounded px-1.5 items-center justify-center transition active:opacity-80"
            classList={{
              "bg-accent text-foreground": searchMode() === "files",
              "text-muted-foreground hover:bg-accent/50": searchMode() !== "files",
            }}
          >
            <Text
              class="text-[11px] font-medium"
              classList={{
                "text-foreground": searchMode() === "files",
                "text-muted-foreground": searchMode() !== "files",
              }}
            >
              Files
            </Text>
          </Button>
          <Button
            onPress={() => setSearchMode("content")}
            selected={searchMode() === "content"}
            accessibilityLabel="Search file contents"
            testID="files-search-mode-content"
            class="h-5 rounded px-1.5 items-center justify-center transition active:opacity-80"
            classList={{
              "bg-accent text-foreground": searchMode() === "content",
              "text-muted-foreground hover:bg-accent/50": searchMode() !== "content",
            }}
          >
            <Text
              class="text-[11px] font-medium"
              classList={{
                "text-foreground": searchMode() === "content",
                "text-muted-foreground": searchMode() !== "content",
              }}
            >
              Content
            </Text>
          </Button>
          <View class="flex-1" />
          <If when={searchMode() === "content"}>
            <View class="flex-row items-center gap-1">
              <Button
                onPress={toggleCaseSensitive}
                selected={searchCaseSensitive()}
                accessibilityLabel="Case sensitive"
                testID="files-search-case"
                class="h-5 min-w-6 rounded px-1.5 items-center justify-center border transition active:opacity-80"
                classList={{
                  "border-ring bg-accent": searchCaseSensitive(),
                  "border-border/60 bg-transparent hover:bg-accent/50": !searchCaseSensitive(),
                }}
              >
                <Text
                  class="text-[11px] font-mono font-medium"
                  classList={{
                    "text-foreground": searchCaseSensitive(),
                    "text-muted-foreground": !searchCaseSensitive(),
                  }}
                >
                  Aa
                </Text>
              </Button>
              <Button
                onPress={toggleWholeWord}
                selected={searchWholeWord()}
                accessibilityLabel="Whole word"
                testID="files-search-word"
                class="h-5 min-w-6 rounded px-1.5 items-center justify-center border transition active:opacity-80"
                classList={{
                  "border-ring bg-accent": searchWholeWord(),
                  "border-border/60 bg-transparent hover:bg-accent/50": !searchWholeWord(),
                }}
              >
                <Text
                  class="text-[11px] font-mono font-medium"
                  classList={{
                    "text-foreground": searchWholeWord(),
                    "text-muted-foreground": !searchWholeWord(),
                  }}
                >
                  W
                </Text>
              </Button>
              <Button
                onPress={toggleRegex}
                selected={searchRegex()}
                accessibilityLabel="Use regular expression"
                testID="files-search-regex"
                class="h-5 min-w-6 rounded px-1.5 items-center justify-center border transition active:opacity-80"
                classList={{
                  "border-ring bg-accent": searchRegex(),
                  "border-border/60 bg-transparent hover:bg-accent/50": !searchRegex(),
                }}
              >
                <Text
                  class="text-[11px] font-mono font-medium"
                  classList={{
                    "text-foreground": searchRegex(),
                    "text-muted-foreground": !searchRegex(),
                  }}
                >
                  .*
                </Text>
              </Button>
            </View>
          </If>
        </View>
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
            <If when={searchMode() === "files"}>
              <If when={!searching() && (entryResults()?.length ?? 0) === 0}>
                <Text class="px-2 text-xs text-muted-foreground">No matching files.</Text>
              </If>
              <Each
                of={entryResults() ?? []}
                key={(entry) => `${entry.isDir ? "d" : "f"}:${entry.path}`}
              >
                {(entry) => (
                  <Button
                    onPress={() => {
                      if (entry().isDir) revealDirectory(entry().path);
                      else void openFile(entry().path);
                    }}
                    accessibilityLabel={
                      entry().isDir
                        ? `Open folder ${entry().path}`
                        : `Open ${entry().path}`
                    }
                    testID={`files-entry-result-${entry().path}`}
                    class="flex-row items-center gap-2 rounded-md px-2 py-1 transition hover:bg-accent/60 active:opacity-80"
                  >
                    <UiIcon
                      name={entry().isDir ? "folder" : fileIconName(entry().name)}
                      class="size-3.5 shrink-0 tint-muted-foreground"
                    />
                    <Text class="shrink-0 text-xs font-medium text-foreground">
                      {entry().name}
                    </Text>
                    <If when={entry().path !== entry().name}>
                      <Text class="flex-1 min-w-0 truncate text-xs font-mono text-muted-foreground/70">
                        {entry().path}
                      </Text>
                    </If>
                  </Button>
                )}
              </Each>
              <If when={entryResultsTruncated()}>
                <Text class="px-2 pt-1 text-[11px] text-muted-foreground/70">
                  Showing first matches — refine query to narrow.
                </Text>
              </If>
            </If>
            <If when={searchMode() === "content"}>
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
            </If>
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
              <If when={openedFile()?.binary !== true}>
                <UiIconButton
                  icon="quote"
                  size="xs"
                  active={quoteOpen()}
                  disabled={quoting()}
                  accessibilityLabel="Quote file excerpt to chat"
                  onPress={handleQuoteButton}
                  testID="files-quote-to-chat"
                />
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

            <If when={quoteOpen() && openedFile()?.binary !== true}>
              <View
                testID="files-quote-strip"
                class="gap-1.5 rounded-md border border-border/60 bg-muted/30 p-2"
              >
                <View class="flex-row items-center gap-1.5">
                  <Text class="text-[11px] text-muted-foreground">Lines</Text>
                  <Input
                    value={quoteStartLine()}
                    onChange={({ value }) => quoteStartLine.set(value)}
                    placeholder="Start"
                    accessibilityLabel="Start line"
                    testID="files-quote-start"
                    class="h-6 w-14 rounded border border-input bg-background px-1.5 text-xs font-mono text-foreground focus:border-ring focus:ring-1 focus:ring-ring"
                  />
                  <Text class="text-[11px] text-muted-foreground">–</Text>
                  <Input
                    value={quoteEndLine()}
                    onChange={({ value }) => quoteEndLine.set(value)}
                    placeholder="End"
                    accessibilityLabel="End line"
                    testID="files-quote-end"
                    class="h-6 w-14 rounded border border-input bg-background px-1.5 text-xs font-mono text-foreground focus:border-ring focus:ring-1 focus:ring-ring"
                  />
                  <View class="flex-1" />
                  <UiIconButton
                    icon="x"
                    size="xs"
                    accessibilityLabel="Close quote strip"
                    onPress={() => quoteOpen.set(false)}
                  />
                </View>
                <View class="flex-row items-center gap-1.5">
                  <Input
                    value={quoteNote()}
                    onChange={({ value }) => quoteNote.set(value)}
                    onSubmit={insertQuoteRange}
                    placeholder="Optional note…"
                    accessibilityLabel="Quote note"
                    testID="files-quote-note"
                    submitBehavior="submit"
                    class="h-6 flex-1 min-w-0 rounded border border-input bg-background px-1.5 text-xs text-foreground placeholder:text-muted-foreground focus:border-ring focus:ring-1 focus:ring-ring"
                  />
                  <UiButton
                    size="xs"
                    variant="secondary"
                    label={quoting() ? "Inserting…" : "Insert into composer"}
                    busy={quoting()}
                    disabled={quoting()}
                    onPress={insertQuoteRange}
                    testID="files-quote-insert"
                  />
                </View>
              </View>
            </If>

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
