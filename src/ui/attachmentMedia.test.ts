import { expect, test } from "nsh/test";

import {
  clearRegisteredServerPublicKey,
  registerServerPublicKey,
  type AttachmentBytesResult,
} from "../runtime";
import {
  bytesToBase64,
  classifyMediaKind,
  createAttachmentImageCache,
  mediaKindIconName,
  resolveAttachmentUrl,
  resolveWorkspaceRawFileUrl,
  type AttachmentMediaRegistry,
} from "./attachmentMedia";
import {
  buildAudioPlayerHtml,
  buildDelimitedDataTable,
  buildMediaPreviewItemFromAttachment,
  buildVideoPlayerHtml,
  decodeBase64ToUtf8,
  escapeHtml,
  parseDelimitedRows,
} from "./AttachmentPreviewDialog";
import {
  extractMarkdownImages,
  resolveMarkdownImageTarget,
} from "./markdownExtensionsLogic";

const PNG_HEADER = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

function waitForMicrotasks(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 0));
}

test("bytesToBase64 emits standard padded base64", () => {
  expect(bytesToBase64(new Uint8Array([]))).toBe("");
  expect(bytesToBase64(new Uint8Array([0xfb]))).toBe("+w==");
  expect(bytesToBase64(new Uint8Array([0xfb, 0xff]))).toBe("+/8=");
  expect(bytesToBase64(new Uint8Array([0xfb, 0xff, 0xfe]))).toBe("+//+");
  expect(bytesToBase64(PNG_HEADER)).toBe("iVBORw0KGgo=");
});

test("pinned environment fetches image bytes via fetchAttachmentBytes and caches data URI", async () => {
  const cache = createAttachmentImageCache();
  let fetchCalls = 0;
  let urlCalls = 0;
  const registry: AttachmentMediaRegistry = {
    getConnection: () => ({
      saved: {
        host: "127.0.0.1",
        port: 7319,
        useTls: false,
        serverPublicKey: "pinned-pub-key",
      },
    }),
    fetchAttachmentBytes: async (_envId, _attId): Promise<AttachmentBytesResult> => {
      fetchCalls += 1;
      return {
        bytes: PNG_HEADER,
        contentType: "image/png; charset=binary",
      };
    },
    attachmentUrl: () => {
      urlCalls += 1;
      return "http://127.0.0.1:7319/api/attachments/att-1?token=secret";
    },
  };

  expect(cache.resolve(registry, "env-1", "att-1", "image/jpeg")).toBeNull();
  // Calling again while in-flight does not trigger a duplicate fetch.
  expect(cache.resolve(registry, "env-1", "att-1", "image/jpeg")).toBeNull();
  await waitForMicrotasks();

  expect(cache.resolve(registry, "env-1", "att-1", "image/jpeg")).toBe(
    "data:image/png;base64,iVBORw0KGgo=",
  );
  // Subsequent re-renders hit the in-memory cache.
  expect(cache.resolve(registry, "env-1", "att-1", "image/jpeg")).toBe(
    "data:image/png;base64,iVBORw0KGgo=",
  );
  expect(fetchCalls).toBe(1);
  expect(urlCalls).toBe(0);
});

test("environment pinned only via registerServerPublicKey avoids attachmentUrl and falls back to attachment mimeType", async () => {
  const baseUrl = "http://10.0.0.42:7319";
  registerServerPublicKey(baseUrl, "registered-pub-key");
  try {
    const cache = createAttachmentImageCache();
    let fetchCalls = 0;
    let urlCalls = 0;
    const registry: AttachmentMediaRegistry = {
      getConnection: () => ({
        saved: {
          host: "10.0.0.42",
          port: 7319,
          useTls: false,
        },
      }),
      fetchAttachmentBytes: async () => {
        fetchCalls += 1;
        return {
          bytes: PNG_HEADER,
          contentType: "application/octet-stream",
        };
      },
      attachmentUrl: () => {
        urlCalls += 1;
        return `${baseUrl}/api/attachments/att-2?token=secret`;
      },
    };

    expect(cache.resolve(registry, "env-2", "att-2", "image/png")).toBeNull();
    await waitForMicrotasks();

    expect(cache.resolve(registry, "env-2", "att-2", "image/png")).toBe(
      "data:image/png;base64,iVBORw0KGgo=",
    );
    expect(fetchCalls).toBe(1);
    expect(urlCalls).toBe(0);
  } finally {
    clearRegisteredServerPublicKey(baseUrl);
  }
});

test("pinned environment never falls back to attachmentUrl when fetchAttachmentBytes fails", async () => {
  const cache = createAttachmentImageCache();
  let fetchCalls = 0;
  let urlCalls = 0;
  const registry: AttachmentMediaRegistry = {
    getConnection: () => ({
      saved: {
        host: "127.0.0.1",
        port: 7319,
        useTls: false,
        serverPublicKey: "pinned-pub-key",
      },
    }),
    fetchAttachmentBytes: async () => {
      fetchCalls += 1;
      throw new Error("boom");
    },
    attachmentUrl: () => {
      urlCalls += 1;
      return "http://127.0.0.1:7319/api/attachments/att-fail?token=secret";
    },
  };

  expect(cache.resolve(registry, "env-1", "att-fail", "image/png")).toBeNull();
  await waitForMicrotasks();
  expect(cache.resolve(registry, "env-1", "att-fail", "image/png")).toBeNull();
  expect(fetchCalls).toBe(1);
  expect(urlCalls).toBe(0);
});

test("unpinned environment keeps using attachmentUrl directly", () => {
  const cache = createAttachmentImageCache();
  let fetchCalls = 0;
  let urlCalls = 0;
  const registry: AttachmentMediaRegistry = {
    getConnection: () => ({
      saved: {
        host: "127.0.0.1",
        port: 7319,
        useTls: false,
      },
    }),
    fetchAttachmentBytes: async () => {
      fetchCalls += 1;
      return { bytes: PNG_HEADER, contentType: "image/png" };
    },
    attachmentUrl: () => {
      urlCalls += 1;
      return "http://127.0.0.1:7319/api/attachments/att-plain?token=tok";
    },
  };

  expect(cache.resolve(registry, "env-plain", "att-plain", "image/png")).toBe(
    "http://127.0.0.1:7319/api/attachments/att-plain?token=tok",
  );
  expect(fetchCalls).toBe(0);
  expect(urlCalls).toBe(1);
});

test("classifyMediaKind categorizes images, media, documents, code, tables, and binaries", () => {
  expect(classifyMediaKind("image/png", "shot.png")).toBe("image");
  expect(classifyMediaKind("application/octet-stream", "photo.webp")).toBe("image");
  expect(classifyMediaKind("video/mp4", "demo.mp4")).toBe("video");
  expect(classifyMediaKind("application/octet-stream", "clip.mov")).toBe("video");
  expect(classifyMediaKind("audio/mpeg", "voice.mp3")).toBe("audio");
  expect(classifyMediaKind("application/octet-stream", "note.flac")).toBe("audio");
  expect(classifyMediaKind("application/pdf", "spec.pdf")).toBe("pdf");
  expect(classifyMediaKind("text/markdown", "README.md")).toBe("markdown");
  expect(classifyMediaKind("text/csv", "data.csv")).toBe("table");
  expect(classifyMediaKind("application/octet-stream", "report.tsv")).toBe("table");
  expect(classifyMediaKind("video/mp2t", "app.ts")).toBe("code");
  expect(classifyMediaKind("text/x-rust", "main.rs")).toBe("code");
  expect(classifyMediaKind("application/json", "config.json")).toBe("code");
  expect(classifyMediaKind("text/plain", "notes.log")).toBe("text");
  expect(classifyMediaKind("application/zip", "archive.zip")).toBe("binary");

  expect(mediaKindIconName("image")).toBe("image");
  expect(mediaKindIconName("video")).toBe("film");
  expect(mediaKindIconName("audio")).toBe("music");
  expect(mediaKindIconName("pdf")).toBe("fileText");
  expect(mediaKindIconName("code")).toBe("fileCode");
  expect(mediaKindIconName("table")).toBe("table");
  expect(mediaKindIconName("binary")).toBe("file");
});

test("resolveAttachmentUrl and resolveWorkspaceRawFileUrl respect pinned environments", () => {
  const unpinned: AttachmentMediaRegistry = {
    getConnection: () => ({
      saved: { host: "127.0.0.1", port: 7319, useTls: false },
    }),
    fetchAttachmentBytes: async () => ({ bytes: PNG_HEADER, contentType: "image/png" }),
    attachmentUrl: (_envId, attId) => `http://127.0.0.1:7319/api/attachments/${attId}?token=tok`,
    workspaceRawFileUrl: (_envId, threadId, path) =>
      `http://127.0.0.1:7319/api/threads/${threadId}/files/raw?path=${encodeURIComponent(path)}&token=tok`,
  };
  const pinned: AttachmentMediaRegistry = {
    ...unpinned,
    getConnection: () => ({
      saved: { host: "127.0.0.1", port: 7319, useTls: false, serverPublicKey: "pk" },
    }),
  };

  expect(resolveAttachmentUrl(unpinned, "env-1", "att-9")).toBe(
    "http://127.0.0.1:7319/api/attachments/att-9?token=tok",
  );
  expect(resolveAttachmentUrl(pinned, "env-1", "att-9")).toBeNull();
  expect(resolveAttachmentUrl(unpinned, "env-1", "   ")).toBeNull();

  expect(resolveWorkspaceRawFileUrl(unpinned, "env-1", "thr-1", "docs/pic.png")).toBe(
    "http://127.0.0.1:7319/api/threads/thr-1/files/raw?path=docs%2Fpic.png&token=tok",
  );
  expect(resolveWorkspaceRawFileUrl(pinned, "env-1", "thr-1", "docs/pic.png")).toBeNull();
  expect(resolveWorkspaceRawFileUrl(unpinned, "env-1", "", "docs/pic.png")).toBeNull();
});

test("extractMarkdownImages ignores fenced code blocks and inline code spans", () => {
  const md = [
    "Here is a chart: ![Sales chart](assets/sales.png \"Q4\")",
    "Inline code `![ignored](code/a.png)` should not match.",
    "```md",
    "![fenced](fenced/b.png)",
    "```",
    "~~~markdown",
    "![tilde-fenced](fenced/c.png)",
    "~~~",
    "And an external one ![logo](https://example.com/logo.webp) plus ![spaced](<docs/my file.png>).",
  ].join("\n");

  expect(extractMarkdownImages(md)).toEqual([
    { alt: "Sales chart", target: "assets/sales.png", title: "Q4" },
    { alt: "logo", target: "https://example.com/logo.webp" },
    { alt: "spaced", target: "docs/my file.png" },
  ]);
});

test("resolveMarkdownImageTarget allows http(s), safe data URIs, workspace files, and absolute local files", () => {
  const resolveWorkspaceFileUrl = (filePath: string) =>
    `http://127.0.0.1:7319/api/threads/t1/files/raw?path=${encodeURIComponent(filePath)}&token=tok`;
  const opts = { workspaceRoot: "/repo/app", resolveWorkspaceFileUrl };

  expect(resolveMarkdownImageTarget("https://example.com/a.png", opts)).toEqual({
    kind: "external",
    url: "https://example.com/a.png",
  });
  expect(resolveMarkdownImageTarget("http://example.com/b.jpg", opts)).toEqual({
    kind: "external",
    url: "http://example.com/b.jpg",
  });
  expect(
    resolveMarkdownImageTarget("data:image/png;base64,iVBORw0KGgo=", opts).kind,
  ).toBe("data");
  expect(resolveMarkdownImageTarget("data:text/html;base64,PHNjcmlwdD4=", opts).kind).toBe(
    "blocked",
  );
  expect(resolveMarkdownImageTarget("javascript:alert(1)", opts).kind).toBe("blocked");

  expect(resolveMarkdownImageTarget("./assets/pic.png", opts)).toEqual({
    kind: "workspace",
    path: "assets/pic.png",
    url: "http://127.0.0.1:7319/api/threads/t1/files/raw?path=assets%2Fpic.png&token=tok",
  });
  expect(resolveMarkdownImageTarget("file:///repo/app/docs/shot%201.png", opts)).toEqual({
    kind: "workspace",
    path: "docs/shot 1.png",
    url: "http://127.0.0.1:7319/api/threads/t1/files/raw?path=docs%2Fshot%201.png&token=tok",
  });
  expect(resolveMarkdownImageTarget("/repo/app/img/ok.webp", opts)).toEqual({
    kind: "workspace",
    path: "img/ok.webp",
    url: "http://127.0.0.1:7319/api/threads/t1/files/raw?path=img%2Fok.webp&token=tok",
  });

  // Absolute local & file:// paths outside workspaceRoot resolve via the authenticated raw endpoint.
  const brainShot =
    "/home/user/.t3/userdata/providers/antigravity/abc/verify-tooltip.png";
  expect(resolveMarkdownImageTarget(brainShot, opts)).toEqual({
    kind: "workspace",
    path: brainShot,
    url: `http://127.0.0.1:7319/api/threads/t1/files/raw?path=${encodeURIComponent(brainShot)}&token=tok`,
  });
  expect(resolveMarkdownImageTarget(`file://${brainShot}`, opts)).toEqual({
    kind: "workspace",
    path: brainShot,
    url: `http://127.0.0.1:7319/api/threads/t1/files/raw?path=${encodeURIComponent(brainShot)}&token=tok`,
  });
  expect(resolveMarkdownImageTarget("file://localhost/tmp/artifact%201.png", opts)).toEqual({
    kind: "workspace",
    path: "/tmp/artifact 1.png",
    url: `http://127.0.0.1:7319/api/threads/t1/files/raw?path=${encodeURIComponent("/tmp/artifact 1.png")}&token=tok`,
  });
  expect(resolveMarkdownImageTarget("/tmp/shot.png", { resolveWorkspaceFileUrl })).toEqual({
    kind: "workspace",
    path: "/tmp/shot.png",
    url: `http://127.0.0.1:7319/api/threads/t1/files/raw?path=${encodeURIComponent("/tmp/shot.png")}&token=tok`,
  });

  // Traversal, UNC/network paths, and non-local file:// authorities remain blocked.
  expect(resolveMarkdownImageTarget("../../escape.png", opts).kind).toBe("blocked");
  expect(resolveMarkdownImageTarget("/tmp/../etc/passwd", opts).kind).toBe("blocked");
  expect(resolveMarkdownImageTarget("file:///tmp/../secret.png", opts).kind).toBe("blocked");
  expect(resolveMarkdownImageTarget("//server/share/shot.png", opts).kind).toBe("blocked");
  expect(resolveMarkdownImageTarget("\\\\server\\share\\shot.png", opts).kind).toBe("blocked");
  expect(resolveMarkdownImageTarget("file://evil.example/share/shot.png", opts).kind).toBe(
    "blocked",
  );
  expect(resolveMarkdownImageTarget("file:////server/share/shot.png", opts).kind).toBe("blocked");
});

test("AttachmentPreviewDialog helpers escape HTML, build players, decode text, and parse CSV/TSV", () => {
  expect(escapeHtml(`<a href="x">&'</a>`)).toBe("&lt;a href=&quot;x&quot;&gt;&amp;&#39;&lt;/a&gt;");

  const audioHtml = buildAudioPlayerHtml("http://host/a.mp3?x=1&y=2", `song "1"`, "audio/mpeg");
  expect(audioHtml).toContain(`<audio controls preload="metadata" src="http://host/a.mp3?x=1&amp;y=2"`);
  expect(audioHtml).toContain(`song &quot;1&quot;`);

  const videoHtml = buildVideoPlayerHtml("http://host/v.mp4", "demo.mp4", "video/mp4");
  expect(videoHtml).toContain(`<video controls playsinline preload="metadata" src="http://host/v.mp4"`);

  expect(decodeBase64ToUtf8(btoa("hello world"))).toBe("hello world");

  const csv = `name,note\n"Alice","a, ""quoted"" value"\nBob,plain\n`;
  expect(parseDelimitedRows(csv, ",")).toEqual({
    headers: ["name", "note"],
    rows: [
      ["Alice", `a, "quoted" value`],
      ["Bob", "plain"],
    ],
    truncated: false,
  });

  const tsv = "col1\tcol2\n1\t2\n3\t4";
  expect(parseDelimitedRows(tsv, "\t")).toEqual({
    headers: ["col1", "col2"],
    rows: [
      ["1", "2"],
      ["3", "4"],
    ],
    truncated: false,
  });

  const registry: AttachmentMediaRegistry = {
    getConnection: () => ({ saved: { host: "127.0.0.1", port: 7319, useTls: false } }),
    fetchAttachmentBytes: async () => ({ bytes: PNG_HEADER, contentType: "application/pdf" }),
    attachmentUrl: (_env, id) => `http://127.0.0.1:7319/api/attachments/${id}?token=t`,
    workspaceRawFileUrl: (_env, tid, p) =>
      `http://127.0.0.1:7319/api/threads/${tid}/files/raw?path=${encodeURIComponent(p)}&token=t`,
  };
  const pdfItem = buildMediaPreviewItemFromAttachment(
    { id: "att-pdf", name: "spec.pdf", mimeType: "application/pdf", sizeBytes: 42 },
    { registry, environmentId: "env-1", threadId: "thr-1" },
  );
  expect(pdfItem.src).toBe("http://127.0.0.1:7319/api/attachments/att-pdf?token=t");
  expect(pdfItem.attachmentId).toBe("att-pdf");
  const wsItem = buildMediaPreviewItemFromAttachment(
    { id: "ws-1", name: "data.csv", mimeType: "text/csv", filePath: "reports/data.csv" },
    { registry, environmentId: "env-1", threadId: "thr-1" },
  );
  expect(wsItem.src).toBe(
    "http://127.0.0.1:7319/api/threads/thr-1/files/raw?path=reports%2Fdata.csv&token=t",
  );
  expect(wsItem.filePath).toBe("reports/data.csv");
});

test("buildDelimitedDataTable maps headers, handles ragged/duplicate columns, and sorts values", () => {
  expect(buildDelimitedDataTable({ headers: [], rows: [], truncated: false })).toEqual({
    columns: [],
    data: [],
  });

  const parsed = {
    headers: ["id", "", "id"],
    rows: [
      ["10", "beta", "x", "extra"],
      ["2", "alpha", "y"],
      ["", "gamma", "z"],
    ],
    truncated: false,
  };

  const unsorted = buildDelimitedDataTable(parsed);
  expect(unsorted.columns.map((c) => ({ key: c.key, title: c.title }))).toEqual([
    { key: "c0", title: "id" },
    { key: "c1", title: "Column 2" },
    { key: "c2", title: "id" },
    { key: "c3", title: "Column 4" },
  ]);
  expect(unsorted.data).toEqual([
    { c0: "10", c1: "beta", c2: "x", c3: "extra" },
    { c0: "2", c1: "alpha", c2: "y", c3: "" },
    { c0: "", c1: "gamma", c2: "z", c3: "" },
  ]);

  const sortedNumAsc = buildDelimitedDataTable(parsed, { key: "c0", direction: "ascending" });
  expect(sortedNumAsc.data.map((r) => r.c0)).toEqual(["2", "10", ""]);

  const sortedTextDesc = buildDelimitedDataTable(parsed, { key: "c1", direction: "descending" });
  expect(sortedTextDesc.data.map((r) => r.c1)).toEqual(["gamma", "beta", "alpha"]);
});
