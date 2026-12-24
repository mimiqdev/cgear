import { computed, mount, signal, Text, View } from "nsh";
import { Button } from "nsh/base";

import type {
  FileContent,
  FileContentSearchResult,
  FileEntry,
  FileEntryMatch,
  FileEntrySearchResult,
  FileSearchMatch,
  IgnoredFileEntry,
  IgnoredFilesResult,
} from "../contracts";
import { ClientRegistry, type FileSearchOptions } from "../runtime";
import { FilesTab } from "./FilesTab";

interface Dataset {
  readonly rootEntries: FileEntry[];
  readonly dirs: Record<string, FileEntry[]>;
  readonly files: Record<string, string>;
  readonly needleMatches: FileSearchMatch[];
  readonly groupMatches?: FileSearchMatch[];
  readonly windowMatches?: FileSearchMatch[];
  readonly longPathMatches?: FileSearchMatch[];
  readonly stickyMatches?: FileSearchMatch[];
  readonly syntaxMatches?: FileSearchMatch[];
  readonly ignoredFiles: IgnoredFileEntry[];
  readonly ignoredTruncated: boolean;
}

function entry(path: string, isDir = false): FileEntry {
  const name = path.slice(path.lastIndexOf("/") + 1);
  return { path, name, isDir, sizeBytes: isDir ? 0 : 32 };
}

function fileContent(path: string, content: string): FileContent {
  return {
    exists: true,
    path,
    content,
    sha256: `sha:${path}:${content.length}`,
    sizeBytes: content.length,
    binary: false,
    truncated: path === "large.txt",
  };
}

const NEEDLE_APP: FileSearchMatch = {
  path: "src/app.ts",
  line: 2,
  preview: "needle 😀 needle",
  matchRanges: [
    { start: 0, end: 6 },
    { start: 10, end: 16 },
  ],
};

const NEEDLE_README: FileSearchMatch = {
  path: "README.md",
  line: 2,
  preview: "needle in docs",
  matchRanges: [{ start: 0, end: 6 }],
};

const GROUP_MATCHES: FileSearchMatch[] = [
  {
    path: "src/app.ts",
    line: 1,
    preview: "groups 😀 groups",
    matchRanges: [
      { start: 0, end: 6 },
      { start: 10, end: 16 },
    ],
  },
  {
    path: "README.md",
    line: 2,
    preview: "groups in docs",
    matchRanges: [{ start: 0, end: 6 }],
  },
  {
    path: "src/util.ts",
    line: 1,
    preview: "groups in util",
    matchRanges: [{ start: 0, end: 6 }],
  },
  {
    path: "src/app.ts",
    line: 3,
    preview: "last groups",
    matchRanges: [{ start: 5, end: 11 }],
  },
];

function buildWindowMatches(): FileSearchMatch[] {
  const matches: FileSearchMatch[] = [];
  for (let line = 1; line <= 135; line += 1) {
    matches.push({
      path: "window.ts",
      line,
      preview: `window line ${line}`,
      matchRanges: [{ start: 0, end: 6 }],
    });
  }
  for (let line = 1; line <= 20; line += 1) {
    matches.push({
      path: "later.ts",
      line,
      preview: `window later ${line}`,
      matchRanges: [{ start: 0, end: 6 }],
    });
  }
  return matches;
}

function numberedFile(lineCount: number, prefix: string): string {
  return (
    Array.from({ length: lineCount }, (_, index) => `${prefix} ${index + 1}`).join("\n") +
    "\n"
  );
}

const WINDOW_MATCHES = buildWindowMatches();

function buildStickyMatches(): FileSearchMatch[] {
  const matches: FileSearchMatch[] = [];
  for (const path of ["alpha.ts", "beta.ts", "gamma.ts"]) {
    for (let line = 1; line <= 15; line += 1) {
      matches.push({
        path,
        line,
        preview: `sticky ${path} line ${line}`,
        matchRanges: [{ start: 0, end: 6 }],
      });
    }
  }
  return matches;
}

const STICKY_MATCHES = buildStickyMatches();

const SYNTAX_TS_LINE = 'const syntax = "syntax 😀 syntax"; // syntax';
const SYNTAX_FN_LINE = "function syntax(count: number) { return count + 42; }";
const SYNTAX_LONG_LINE = `const syntax = "${"x".repeat(520)}";`;
const SYNTAX_UNKNOWN_LINE = "const syntax = 42; // syntax";

const SYNTAX_MATCHES: FileSearchMatch[] = [
  {
    path: "src/highlight.ts",
    line: 1,
    preview: SYNTAX_TS_LINE,
    matchRanges: [
      { start: 6, end: 12 },
      { start: 16, end: 22 },
      { start: 26, end: 32 },
      { start: 38, end: 44 },
    ],
  },
  {
    path: "src/highlight.ts",
    line: 2,
    preview: SYNTAX_FN_LINE,
    matchRanges: [{ start: 9, end: 15 }],
  },
  {
    path: "src/long.ts",
    line: 1,
    preview: SYNTAX_LONG_LINE,
    matchRanges: [{ start: 6, end: 12 }],
  },
  {
    path: "assets/blob.unknown",
    line: 1,
    preview: SYNTAX_UNKNOWN_LINE,
    matchRanges: [
      { start: 6, end: 12 },
      { start: 22, end: 28 },
    ],
  },
];

const LONG_SEARCH_PATH =
  "packages/workspace-browser/src/features/deeply/nested/component/ExtremelyLongFileNameThatShouldRemainReadableInNarrowPanels.tsx";

const LONG_PATH_MATCHES: FileSearchMatch[] = [
  {
    path: LONG_SEARCH_PATH,
    line: 7,
    preview: "long needle first",
    matchRanges: [{ start: 0, end: 4 }],
  },
  {
    path: LONG_SEARCH_PATH,
    line: 123456,
    preview: "long needle sixth line",
    matchRanges: [{ start: 0, end: 4 }],
  },
  {
    path: "README.md",
    line: 42,
    preview: "long needle readme",
    matchRanges: [{ start: 0, end: 4 }],
  },
];

const NEEDLE_T2: FileSearchMatch = {
  path: "thread2.ts",
  line: 2,
  preview: "needle in thread two",
  matchRanges: [{ start: 0, end: 6 }],
};

const NEEDLE_B: FileSearchMatch = {
  path: "b.ts",
  line: 2,
  preview: "needle in env b",
  matchRanges: [{ start: 0, end: 6 }],
};

function seedDatasets(): Map<string, Dataset> {
  const datasets = new Map<string, Dataset>();
  datasets.set("env-a:t-1", {
    rootEntries: [entry("src", true), entry("README.md"), entry("large.txt")],
    dirs: {
      src: [entry("src/app.ts"), entry("src/crlf.ts"), entry("src/util.ts")],
    },
    files: {
      "large.txt": "Preview only",
      "README.md": "# Readme\nneedle in docs\n",
      "src/app.ts": "const first = 1;\nneedle 😀 needle\nconst third = 3;\n",
      "src/crlf.ts": "first\r\nsecond\r\nthird",
      "src/util.ts": "export const util = true;\n",
      "dist/bundle.js": "console.log('ignored');\n",
      ".env.local": "SECRET=1\n",
      "window.ts": numberedFile(135, "line"),
      "later.ts": numberedFile(20, "later line"),
      "alpha.ts": numberedFile(15, "alpha line"),
      "beta.ts": numberedFile(15, "beta line"),
      "gamma.ts": numberedFile(15, "gamma line"),
      "src/highlight.ts": `${SYNTAX_TS_LINE}\n${SYNTAX_FN_LINE}\n`,
      "src/long.ts": SYNTAX_LONG_LINE,
      "assets/blob.unknown": SYNTAX_UNKNOWN_LINE,
    },
    needleMatches: [NEEDLE_APP, NEEDLE_README],
    groupMatches: GROUP_MATCHES,
    windowMatches: WINDOW_MATCHES,
    longPathMatches: LONG_PATH_MATCHES,
    stickyMatches: STICKY_MATCHES,
    syntaxMatches: SYNTAX_MATCHES,
    ignoredFiles: [
      { path: "dist/bundle.js", byteLength: 1536 },
      { path: ".env.local", byteLength: 20 },
    ],
    ignoredTruncated: true,
  });
  datasets.set("env-a:t-2", {
    rootEntries: [entry("thread2.ts")],
    dirs: {},
    files: {
      "thread2.ts": "line one\nneedle in thread two\nline three\n",
    },
    needleMatches: [NEEDLE_T2],
    ignoredFiles: [],
    ignoredTruncated: false,
  });
  datasets.set("env-b:t-1", {
    rootEntries: [entry("b.ts")],
    dirs: {},
    files: {
      "b.ts": "env b first\nneedle in env b\n",
    },
    needleMatches: [NEEDLE_B],
    ignoredFiles: [],
    ignoredTruncated: false,
  });
  return datasets;
}

interface HeldRequest {
  readonly kind: string;
  readonly env: string;
  readonly tid: string;
  readonly resolve: () => void;
  readonly reject: (error: Error) => void;
}

export function FilesTabFixture() {
  const registry = new ClientRegistry();
  const ready = signal(false);
  const requestedFile = signal<string | null>(null);
  const heldCount = signal(0);
  const lastRequest = signal("none");
  const requestLog = signal<string[]>([]);
  const abortLog = signal<string[]>([]);
  const datasets = seedDatasets();
  let failSearch = 0;
  let holdSearch = 0;
  let holdRead = 0;
  let holdList = 0;
  const held: HeldRequest[] = [];

  const statusText = computed(
    () =>
      `ready:${ready() ? "yes" : "no"}:${registry.activeEnvironmentId() ?? "none"}:${
        registry.activeThreadId() ?? "none"
      }`,
  );

  const record = (summary: string) => {
    lastRequest.set(summary);
    requestLog.update((list) => [...list.slice(-24), summary]);
  };

  const watchAbort = (
    kind: string,
    env: string,
    tid: string,
    abortSignal?: AbortSignal,
  ) => {
    if (abortSignal === undefined || abortSignal === null) return () => {};
    const onAbort = () => {
      abortLog.update((list) => [...list.slice(-20), `${kind}|${env}|${tid}`]);
    };
    if (abortSignal.aborted) {
      onAbort();
      return () => {};
    }
    abortSignal.addEventListener("abort", onAbort, { once: true });
    return () => abortSignal.removeEventListener("abort", onAbort);
  };

  const waitIfHeld = async (
    kind: "search" | "read" | "list",
    env: string,
    tid: string,
    abortSignal?: AbortSignal,
  ) => {
    const removeAbort = watchAbort(kind, env, tid, abortSignal);
    const shouldHold =
      (kind === "search" && holdSearch > 0) ||
      (kind === "read" && holdRead > 0) ||
      (kind === "list" && holdList > 0);
    if (!shouldHold) {
      removeAbort();
      return;
    }
    if (kind === "search") holdSearch -= 1;
    else if (kind === "read") holdRead -= 1;
    else holdList -= 1;
    heldCount.update((count) => count + 1);
    try {
      await new Promise<void>((resolve, reject) => {
        held.push({ kind, env, tid, resolve, reject });
      });
    } finally {
      removeAbort();
    }
  };

  const maybeFailSearch = () => {
    if (failSearch > 0) {
      failSearch -= 1;
      throw new Error("search service unavailable");
    }
  };

  const datasetFor = (env: string, tid: string): Dataset => {
    const dataset = datasets.get(`${env}:${tid}`);
    if (dataset === undefined) throw new Error("workspace unavailable");
    return dataset;
  };

  registry.listFiles = async (envId, threadId, dir, abortSignal) => {
    record(`list|${envId}|${threadId}|${dir ?? ""}`);
    await waitIfHeld("list", envId, threadId, abortSignal);
    const dataset = datasetFor(envId, threadId);
    const entries =
      dir === undefined ? dataset.rootEntries : (dataset.dirs[dir] ?? []);
    return entries.map((item) => ({ ...item }));
  };

  registry.readFile = async (envId, threadId, path, abortSignal) => {
    record(`read|${envId}|${threadId}|${path}`);
    await waitIfHeld("read", envId, threadId, abortSignal);
    const dataset = datasetFor(envId, threadId);
    const content = dataset.files[path];
    if (content === undefined) throw new Error(`file not found: ${path}`);
    return fileContent(path, content);
  };

  let revision = 0;
  let forceWriteOk = false;
  let omitConflictContent = false;
  let deleted = false;
  registry.writeFile = async (envId, threadId, req) => {
    record(`save|${req.ifRevisions?.join(",") ?? (req.createOnly ? "create" : "unconditional")}`);
    revision += 1;
    const dataset = datasetFor(envId, threadId);
    if (deleted && !req.createOnly) {
      return { path: req.path, missing: true, sha256: "absent", conflict: true };
    }
    if (forceWriteOk || (deleted && req.createOnly)) {
      deleted = false;
      dataset.files[req.path] = req.content;
      return {
        path: req.path,
        sha256: `saved-${revision}`,
        missing: false, conflict: false,
      };
    }
    if (revision < 3) {
      const diskContent = `external version ${revision}`;
      dataset.files[req.path] = diskContent;
      return {
        path: req.path,
        sha256: `revision-${revision}`,
        missing: false, conflict: true,
        ...(omitConflictContent ? {} : { diskContent }),
      };
    }
    dataset.files[req.path] = req.content;
    return {
      path: req.path,
      sha256: `revision-${revision}`,
      missing: false, conflict: false,
    };
  };

  registry.searchFiles = async (
    envId,
    threadId,
    query,
    abortSignal,
    options,
  ): Promise<FileContentSearchResult> => {
    const effective = options ?? {};
    record(
      `search|${envId}|${threadId}|${query}|${JSON.stringify({
        caseSensitive: effective.caseSensitive === true,
        wholeWord: effective.wholeWord === true,
        regex: effective.regex === true,
      })}`,
    );
    await waitIfHeld("search", envId, threadId, abortSignal);
    maybeFailSearch();
    const dataset = datasetFor(envId, threadId);
    if (query === "(bad") {
      return {
        matches: [{ path: "src/util.ts", line: 1, preview: "(bad", matchRanges: [{ start: 0, end: 4 }] }],
        truncated: false,
        regexFallbackError: effective.regex ? "invalid regex at character 5" : undefined,
      };
    }
    if (query === "needle") {
      return { matches: dataset.needleMatches, truncated: false };
    }
    if (query === "groups") {
      return { matches: dataset.groupMatches ?? [], truncated: false };
    }
    if (query === "window") {
      return { matches: dataset.windowMatches ?? [], truncated: false };
    }
    if (query === "longlines") {
      return { matches: dataset.longPathMatches ?? [], truncated: false };
    }
    if (query === "sticky") {
      return { matches: dataset.stickyMatches ?? [], truncated: false };
    }
    if (query === "syntax") {
      return { matches: dataset.syntaxMatches ?? [], truncated: false };
    }
    if (query === "truncated") {
      return {
        matches: [
          {
            path: "src/util.ts",
            line: 1,
            preview: "truncated preview",
            matchRanges: [{ start: 0, end: 9 }],
          },
        ],
        truncated: true,
      };
    }
    return { matches: [], truncated: false };
  };

  registry.searchFileEntries = async (
    envId,
    threadId,
    query,
    limit,
    abortSignal,
    filter,
  ): Promise<FileEntrySearchResult> => {
    record(`entries|${envId}|${threadId}|${query}|${limit ?? 0}`);
    await waitIfHeld("search", envId, threadId, abortSignal);
    maybeFailSearch();
    const dataset = datasetFor(envId, threadId);
    const needle = query.trim().toLowerCase();
    const all: FileEntry[] = [
      ...dataset.rootEntries,
      ...Object.values(dataset.dirs).flat(),
      entry("src/icon.png"),
    ];
    const matches: FileEntryMatch[] = all
      .filter(item => filter?.imageOnly ? item.path.endsWith(".png")
        : !filter?.kind || (filter.kind === "directory") === item.isDir)
      .filter(
        (item) =>
          item.name.toLowerCase().includes(needle) ||
          item.path.toLowerCase().includes(needle),
      )
      .map(({ path, name, isDir }) => ({ path, name, isDir }));
    return { query, matches, truncated: false };
  };

  registry.listIgnoredFiles = async (
    envId,
    threadId,
    query,
    limit,
    abortSignal,
  ): Promise<IgnoredFilesResult> => {
    record(`ignored|${envId}|${threadId}|${query ?? ""}|${limit ?? 0}`);
    await waitIfHeld("search", envId, threadId, abortSignal);
    maybeFailSearch();
    const dataset = datasetFor(envId, threadId);
    const filtered =
      query === undefined || query === ""
        ? dataset.ignoredFiles
        : dataset.ignoredFiles.filter((file) =>
            file.path.toLowerCase().includes(query.toLowerCase()),
          );
    return {
      files: filtered,
      truncated:
        query === undefined || query === ""
          ? dataset.ignoredTruncated
          : false,
    };
  };

  const init = () => {
    registry.activeEnvironmentId.set("env-a");
    registry.activeThreadId.set("t-1");
    ready.set(true);
  };

  const select = (env: string, tid: string) => {
    registry.activeEnvironmentId.set(env);
    registry.activeThreadId.set(tid);
  };

  const armFailSearch = () => {
    failSearch += 1;
    record("arm|fail-search");
  };
  const armHoldSearch = () => {
    holdSearch += 1;
    record("arm|hold-search");
  };
  const armHoldRead = () => {
    holdRead += 1;
    record("arm|hold-read");
  };
  const armHoldList = () => {
    holdList += 1;
    record("arm|hold-list");
  };
  const releaseHeld = (ok: boolean) => {
    const pending = held.splice(0);
    heldCount.set(0);
    for (const request of pending) {
      if (ok) request.resolve();
      else request.reject(new Error("held request failed"));
    }
  };

  return (
    <View class="flex-1 bg-background p-2 gap-2" style={{ height: 840 }}>
      <View class="flex-row flex-wrap items-center gap-1">
        <Button testID="fix-init" onPress={init}>
          <Text class="text-xs">Init</Text>
        </Button>
        <Button testID="fix-select-a1" onPress={() => select("env-a", "t-1")}>
          <Text class="text-xs">A1</Text>
        </Button>
        <Button testID="fix-select-a2" onPress={() => select("env-a", "t-2")}>
          <Text class="text-xs">A2</Text>
        </Button>
        <Button testID="fix-select-b1" onPress={() => select("env-b", "t-1")}>
          <Text class="text-xs">B1</Text>
        </Button>
        <Button testID="fix-fail-search" onPress={armFailSearch}>
          <Text class="text-xs">Fail search</Text>
        </Button>
        <Button testID="fix-hold-search" onPress={armHoldSearch}>
          <Text class="text-xs">Hold search</Text>
        </Button>
        <Button testID="fix-hold-read" onPress={armHoldRead}>
          <Text class="text-xs">Hold read</Text>
        </Button>
        <Button testID="fix-hold-list" onPress={armHoldList}>
          <Text class="text-xs">Hold list</Text>
        </Button>
        <Button testID="fix-release-ok" onPress={() => releaseHeld(true)}>
          <Text class="text-xs">Release ok</Text>
        </Button>
        <Button testID="fix-release-error" onPress={() => releaseHeld(false)}>
          <Text class="text-xs">Release error</Text>
        </Button>
        <Button
          testID="fix-request-line"
          onPress={() => requestedFile.set("README.md:2-3")}
        >
          <Text class="text-xs">Request README line</Text>
        </Button>
        <Button
          testID="fix-request-hash"
          onPress={() => requestedFile.set("src/app.ts#L2-L3")}
        >
          <Text class="text-xs">Request app hash</Text>
        </Button>
        <Button
          testID="fix-request-out-of-range"
          onPress={() => requestedFile.set("README.md:L40-L50")}
        >
          <Text class="text-xs">Request beyond README</Text>
        </Button>
        <Button
          testID="fix-request-crlf-valid"
          onPress={() => requestedFile.set("src/crlf.ts:L2-L3")}
        >
          <Text class="text-xs">Request CRLF range</Text>
        </Button>
        <Button
          testID="fix-request-crlf-out-of-range"
          onPress={() => requestedFile.set("src/crlf.ts:L4-L5")}
        >
          <Text class="text-xs">Request beyond CRLF</Text>
        </Button>
        <Button
          testID="fix-request-truncated-out-of-range"
          onPress={() => requestedFile.set("large.txt:L40-L50")}
        >
          <Text class="text-xs">Request beyond truncated</Text>
        </Button>
        <Button
          testID="fix-request-truncated-range"
          onPress={() => requestedFile.set("large.txt:L1-L2")}
        >
          <Text class="text-xs">Request partial truncated</Text>
        </Button>
        <Button
          testID="fix-clear-request"
          onPress={() => requestedFile.set(null)}
        >
          <Text class="text-xs">Clear request</Text>
        </Button>
        <Button testID="fix-deleted" onPress={() => { deleted = true; }}>
          <Text class="text-xs">Delete on disk</Text>
        </Button>
        <Button testID="fix-write-ok" onPress={() => { forceWriteOk = true; }}>
          <Text class="text-xs">Allow writes</Text>
        </Button>
        <Button
          testID="fix-omit-conflict-content"
          onPress={() => {
            omitConflictContent = true;
          }}
        >
          <Text class="text-xs">Omit conflict content</Text>
        </Button>
        <Button
          testID="fix-seed-quote-draft"
          onPress={() => {
            void registry.setDraft(
              "env-a",
              "t-1",
              "> `README.md:L2-L3`\n\nSeed\n",
            );
          }}
        >
          <Text class="text-xs">Seed quote draft</Text>
        </Button>
        <Button
          testID="fix-seed-bounds-draft"
          onPress={() => {
            void registry.setDraft(
              "env-a",
              "t-1",
              "> `README.md:L40-L50`\n\nSeed\n",
            );
          }}
        >
          <Text class="text-xs">Seed bounds draft</Text>
        </Button>
      </View>

      <View class="flex-row flex-wrap items-center gap-3">
        <Text testID="fix-status" class="text-xs font-mono text-muted-foreground">
          {statusText()}
        </Text>
        <Text testID="fix-held" class="text-xs font-mono text-muted-foreground">
          {`held:${heldCount()}`}
        </Text>
        <Text testID="fix-last-request" class="text-xs font-mono text-muted-foreground">
          {lastRequest()}
        </Text>
        <Text testID="fix-aborts" class="text-xs font-mono text-muted-foreground">
          {`aborts:${abortLog().join(",")}`}
        </Text>
        <Text testID="fix-request-log" class="text-xs font-mono text-muted-foreground">
          {requestLog().join(" || ")}
        </Text>
      </View>

      <If when={ready()}>
        <View class="flex-1 min-h-0 rounded-md border border-border">
          <FilesTab
            registry={registry}
            requestedFilePath={requestedFile()}
            onFileOpened={() => {
              record("opened-request");
              requestedFile.set(null);
            }}
          />
        </View>
      </If>
    </View>
  );
}

mount(FilesTabFixture);
