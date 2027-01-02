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
  createAttachmentMediaCache,
  createWorkspaceRawFileCache,
  inferAttachmentMimeFromId,
  inferMimeTypeFromPath,
  mediaKindIconName,
  resolveAttachmentUrl,
  resolveWorkspaceRawFileUrl,
  type AttachmentMediaRegistry,
} from "./attachmentMedia";
import {
  buildAudioPlayerHtml,
  buildDelimitedDataTable,
  buildMediaPreviewItemFromAttachment,
  buildMediaPreviewItemFromMarkdownImage,
  buildVideoPlayerHtml,
  canEmbedSandboxedHtmlPreview,
  decodeBase64ToUtf8,
  escapeHtml,
  isHtmlPreviewItem,
  parseDelimitedRows,
  wrapSandboxedHtmlPreview,
} from "./AttachmentPreviewDialog";
import {
  computeInlineMarkdownImageSize,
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

test("Markdown images use their source for preview and keep extensionless alt text as the title", () => {
  const alt = "#279 Command Deck 原型";
  for (const [source, mime] of [
    [{ path: "shots/deck.webp", url: "/api/raw?token=abc" }, "image/webp"],
    [{ url: "https://example.org/deck.JPG?v=1#view" }, "image/jpeg"],
    [{ url: "http://example.org/render?id=279" }, "image/png"],
    [{ url: "https://example.org/render.html" }, "image/png"],
    [{ url: "/api/attachments/att-1-svg", attachmentId: "att-1-svg" }, "image/svg+xml"],
    [{ url: "data:image/gif;base64,R0lGODlh" }, "image/gif"],
  ] as const) {
    const item = buildMediaPreviewItemFromMarkdownImage({ ...source, alt });
    expect(item.name).toBe(alt);
    expect(item.mimeType).toBe(mime);
    expect(classifyMediaKind(item.mimeType, item.name)).toBe("image");
  }
});

test("classifyMediaKind categorizes images, media, documents, code, tables, and binaries", () => {
  expect(classifyMediaKind("image/png", "shot.png")).toBe("image");
  expect(classifyMediaKind("image/png", "Screenshot of app.ts")).toBe("image");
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

test("resolveAttachmentUrl and resolveWorkspaceRawFileUrl tunnel on pinned environments and stay direct on unpinned", async () => {
  let rawFetchCalls = 0;
  let attFetchCalls = 0;
  let rawUrlCalls = 0;
  let attUrlCalls = 0;

  const unpinned: AttachmentMediaRegistry = {
    getConnection: () => ({
      saved: { host: "127.0.0.1", port: 7319, useTls: false },
    }),
    fetchAttachmentBytes: async () => {
      attFetchCalls += 1;
      return { bytes: new Uint8Array([0x25, 0x50, 0x44, 0x46]), contentType: "application/pdf" };
    },
    fetchWorkspaceRawFileBytes: async () => {
      rawFetchCalls += 1;
      return { bytes: PNG_HEADER, contentType: "image/png" };
    },
    attachmentUrl: (_envId, attId) => {
      attUrlCalls += 1;
      return `http://127.0.0.1:7319/api/attachments/${attId}?token=tok`;
    },
    workspaceRawFileUrl: (_envId, threadId, path) => {
      rawUrlCalls += 1;
      return `http://127.0.0.1:7319/api/threads/${threadId}/files/raw?path=${encodeURIComponent(path)}&token=tok`;
    },
  };
  const pinned: AttachmentMediaRegistry = {
    ...unpinned,
    getConnection: () => ({
      saved: { host: "127.0.0.1", port: 7319, useTls: false, serverPublicKey: "pk" },
    }),
  };

  expect(resolveAttachmentUrl(unpinned, "env-plain-url", "att-9")).toBe(
    "http://127.0.0.1:7319/api/attachments/att-9?token=tok",
  );
  expect(resolveAttachmentUrl(unpinned, "env-plain-url", "   ")).toBeNull();
  expect(resolveWorkspaceRawFileUrl(unpinned, "env-plain-url", "thr-1", "docs/pic.png")).toBe(
    "http://127.0.0.1:7319/api/threads/thr-1/files/raw?path=docs%2Fpic.png&token=tok",
  );
  expect(resolveWorkspaceRawFileUrl(unpinned, "env-plain-url", "", "docs/pic.png")).toBeNull();
  expect(attUrlCalls).toBe(1);
  expect(rawUrlCalls).toBe(1);
  expect(attFetchCalls).toBe(0);
  expect(rawFetchCalls).toBe(0);

  // On pinned environments, initial call starts the E2E fetch and never emits a ?token= URL.
  expect(resolveAttachmentUrl(pinned, "env-pinned-url", "att-pdf-pinned", "application/pdf")).toBeNull();
  expect(resolveWorkspaceRawFileUrl(pinned, "env-pinned-url", "thr-1", "docs/pic-pinned.png")).toBeNull();
  expect(attUrlCalls).toBe(1);
  expect(rawUrlCalls).toBe(1);
  expect(attFetchCalls).toBe(1);
  expect(rawFetchCalls).toBe(1);

  await waitForMicrotasks();

  expect(resolveAttachmentUrl(pinned, "env-pinned-url", "att-pdf-pinned", "application/pdf")).toBe(
    `data:application/pdf;base64,${bytesToBase64(new Uint8Array([0x25, 0x50, 0x44, 0x46]))}`,
  );
  expect(resolveWorkspaceRawFileUrl(pinned, "env-pinned-url", "thr-1", "docs/pic-pinned.png")).toBe(
    "data:image/png;base64,iVBORw0KGgo=",
  );
  // Cached hits do not re-fetch.
  expect(attFetchCalls).toBe(1);
  expect(rawFetchCalls).toBe(1);
  expect(attUrlCalls).toBe(1);
  expect(rawUrlCalls).toBe(1);
});

test("createWorkspaceRawFileCache tracks loading, error, MIME fallback, and bounded LRU eviction", async () => {
  const cache = createWorkspaceRawFileCache({ maxEntries: 2 });
  const calls: string[] = [];
  let shouldFail = false;

  const registry: AttachmentMediaRegistry = {
    getConnection: () => ({
      saved: { host: "127.0.0.1", port: 7319, useTls: false, serverPublicKey: "pk" },
    }),
    fetchAttachmentBytes: async () => ({ bytes: PNG_HEADER, contentType: "image/png" }),
    fetchWorkspaceRawFileBytes: async (_envId, _threadId, filePath) => {
      calls.push(filePath);
      if (shouldFail) throw new Error("not found");
      return { bytes: PNG_HEADER, contentType: "application/octet-stream" };
    },
    attachmentUrl: () => "http://127.0.0.1:7319/api/attachments/x?token=secret",
    workspaceRawFileUrl: () => "http://127.0.0.1:7319/api/threads/t/files/raw?token=secret",
  };

  expect(inferMimeTypeFromPath("shots/hero.webp")).toBe("image/webp");
  expect(inferMimeTypeFromPath("audio/clip.mp3")).toBe("audio/mpeg");

  // Loading -> ready with inferred MIME when response sends application/octet-stream.
  expect(cache.resolveState(registry, "env-1", "thr-1", "a.png")).toEqual({
    status: "loading",
    url: null,
  });
  expect(cache.resolveState(registry, "env-1", "thr-1", "a.png")).toEqual({
    status: "loading",
    url: null,
  });
  await waitForMicrotasks();
  expect(cache.resolveState(registry, "env-1", "thr-1", "a.png")).toEqual({
    status: "ready",
    url: "data:image/png;base64,iVBORw0KGgo=",
  });
  expect(calls).toEqual(["a.png"]);

  // Fill second slot, touch a.png so b.png becomes oldest, then insert c.png (evicts b.png).
  expect(cache.resolveState(registry, "env-1", "thr-1", "b.jpg").status).toBe("loading");
  await waitForMicrotasks();
  expect(cache.resolveState(registry, "env-1", "thr-1", "b.jpg").url).toBe(
    "data:image/jpeg;base64,iVBORw0KGgo=",
  );
  // Touch a.png so it stays hot.
  expect(cache.resolveState(registry, "env-1", "thr-1", "a.png").status).toBe("ready");
  expect(cache.resolveState(registry, "env-1", "thr-1", "c.webp").status).toBe("loading");
  await waitForMicrotasks();
  expect(cache.resolveState(registry, "env-1", "thr-1", "c.webp").url).toBe(
    "data:image/webp;base64,iVBORw0KGgo=",
  );

  // a.png is still cached; b.jpg was evicted and triggers a refetch.
  expect(cache.resolveState(registry, "env-1", "thr-1", "a.png").status).toBe("ready");
  expect(calls.length).toBe(3);
  expect(cache.resolveState(registry, "env-1", "thr-1", "b.jpg").status).toBe("loading");
  await waitForMicrotasks();
  expect(calls.length).toBe(4);

  // Failure transitions to error and caches the failure without falling back to ?token=.
  shouldFail = true;
  expect(cache.resolveState(registry, "env-1", "thr-1", "missing.png").status).toBe("loading");
  await waitForMicrotasks();
  expect(cache.resolveState(registry, "env-1", "thr-1", "missing.png")).toEqual({
    status: "error",
    url: null,
  });
  expect(cache.resolveState(registry, "env-1", "thr-1", "missing.png")).toEqual({
    status: "error",
    url: null,
  });
  expect(calls.length).toBe(5);
});

test("createAttachmentMediaCache handles pinned PDF/audio/video loading, ready, and error states", async () => {
  const cache = createAttachmentMediaCache({ maxEntries: 2 });
  let shouldFail = false;
  let fetchCalls = 0;
  let urlCalls = 0;

  const registry: AttachmentMediaRegistry = {
    getConnection: () => ({
      saved: { host: "127.0.0.1", port: 7319, useTls: false, serverPublicKey: "pk" },
    }),
    fetchAttachmentBytes: async () => {
      fetchCalls += 1;
      if (shouldFail) throw new Error("boom");
      return { bytes: new Uint8Array([1, 2, 3]), contentType: "application/octet-stream" };
    },
    attachmentUrl: () => {
      urlCalls += 1;
      return "http://127.0.0.1:7319/api/attachments/a?token=secret";
    },
  };

  expect(cache.resolveState(registry, "env-1", "att-audio", "audio/mpeg")).toEqual({
    status: "loading",
    url: null,
  });
  await waitForMicrotasks();
  expect(cache.resolveState(registry, "env-1", "att-audio", "audio/mpeg")).toEqual({
    status: "ready",
    url: `data:audio/mpeg;base64,${bytesToBase64(new Uint8Array([1, 2, 3]))}`,
  });

  shouldFail = true;
  expect(cache.resolveState(registry, "env-1", "att-bad", "video/mp4").status).toBe("loading");
  await waitForMicrotasks();
  expect(cache.resolveState(registry, "env-1", "att-bad", "video/mp4")).toEqual({
    status: "error",
    url: null,
  });
  expect(fetchCalls).toBe(2);
  expect(urlCalls).toBe(0);
});

test("resolveMarkdownImageTarget distinguishes loading, ready, and blocked via resolveWorkspaceFileState", () => {
  expect(
    resolveMarkdownImageTarget("./assets/shot.png", {
      workspaceRoot: "/repo",
      resolveWorkspaceFileState: () => ({ status: "loading", url: null }),
    }),
  ).toEqual({ kind: "loading", path: "assets/shot.png" });

  expect(
    resolveMarkdownImageTarget("./assets/shot.png", {
      workspaceRoot: "/repo",
      resolveWorkspaceFileState: () => ({
        status: "ready",
        url: "data:image/png;base64,iVBORw0KGgo=",
      }),
    }),
  ).toEqual({
    kind: "workspace",
    path: "assets/shot.png",
    url: "data:image/png;base64,iVBORw0KGgo=",
  });

  expect(
    resolveMarkdownImageTarget("./assets/shot.png", {
      workspaceRoot: "/repo",
      resolveWorkspaceFileState: () => ({ status: "error", url: null }),
    }).kind,
  ).toBe("blocked");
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

test("resolveMarkdownImageTarget resolves safe /api/attachments/<id> paths and rejects traversal/query smuggling", () => {
  let workspaceLookups = 0;
  const resolvedStates: string[] = [];
  const opts = {
    workspaceRoot: "/repo",
    resolveAttachmentState: (attachmentId: string) => {
      resolvedStates.push(attachmentId);
      if (attachmentId === "att-loading-png") return { status: "loading" as const, url: null };
      if (attachmentId === "att-missing-png") return { status: "error" as const, url: null };
      return {
        status: "ready" as const,
        url: `http://127.0.0.1:7319/api/attachments/${attachmentId}?token=tok`,
      };
    },
    resolveWorkspaceFileState: () => {
      workspaceLookups += 1;
      return { status: "ready" as const, url: "data:image/png;base64,iVBORw0KGgo=" };
    },
  };

  expect(resolveMarkdownImageTarget("/api/attachments/att-550e8400-e29b-41d4-a716-446655440000-png", opts)).toEqual({
    kind: "attachment",
    attachmentId: "att-550e8400-e29b-41d4-a716-446655440000-png",
    url: "http://127.0.0.1:7319/api/attachments/att-550e8400-e29b-41d4-a716-446655440000-png?token=tok",
  });
  expect(resolveMarkdownImageTarget("/api/attachments/att-loading-png", opts)).toEqual({
    kind: "loading",
    path: "/api/attachments/att-loading-png",
  });
  expect(resolveMarkdownImageTarget("/api/attachments/att-missing-png", opts).kind).toBe("blocked");

  // Traversal, dots, query smuggling, fragments, and nested segments must stay blocked without workspace fallback.
  for (const bad of [
    "/api/attachments/../secret",
    "/api/attachments/.bad-id",
    "/api/attachments/att-123-png?token=evil",
    "/api/attachments/att-123-png#frag",
    "/api/attachments/att-123-png/extra",
    "/api/attachments/",
    "/api/attachments",
  ]) {
    expect(resolveMarkdownImageTarget(bad, opts).kind).toBe("blocked");
  }

  expect(
    resolveMarkdownImageTarget("/api/attachments/att-123-png", {
      workspaceRoot: "/repo",
      resolveAttachmentUrl: (id) => `data:image/png;base64,id-${id}`,
    }),
  ).toEqual({
    kind: "attachment",
    attachmentId: "att-123-png",
    url: "data:image/png;base64,id-att-123-png",
  });

  // Never falls through to workspace file lookup for any /api/attachments path.
  expect(workspaceLookups).toBe(0);
  expect(resolvedStates).toEqual([
    "att-550e8400-e29b-41d4-a716-446655440000-png",
    "att-loading-png",
    "att-missing-png",
  ]);
});

test("inferAttachmentMimeFromId and HTML preview guards handle server attachment IDs safely", () => {
  expect(inferAttachmentMimeFromId("att-550e8400-e29b-41d4-a716-446655440000-png")).toBe("image/png");
  expect(inferAttachmentMimeFromId("att-550e8400-e29b-41d4-a716-446655440000-html")).toBe("text/html");
  expect(inferAttachmentMimeFromId("att-550e8400-e29b-41d4-a716-446655440000-svg")).toBe("image/svg+xml");
  expect(inferAttachmentMimeFromId("att-550e8400-e29b-41d4-a716-446655440000-pdf")).toBe("application/pdf");
  expect(inferAttachmentMimeFromId("att-123-part")).toBeUndefined();
  expect(inferAttachmentMimeFromId("att-noext")).toBeUndefined();

  expect(isHtmlPreviewItem({ mimeType: "text/html", name: "att-123-html" })).toBe(true);
  expect(isHtmlPreviewItem({ mimeType: undefined, name: "overview.html" })).toBe(true);
  expect(isHtmlPreviewItem({ mimeType: "image/png", name: "shot.png" })).toBe(false);

  expect(
    canEmbedSandboxedHtmlPreview("http://127.0.0.1:7319/api/attachments/att-123-html?token=tok"),
  ).toBe(true);
  expect(
    canEmbedSandboxedHtmlPreview("https://cgear.local/api/attachments/att-123-html"),
  ).toBe(true);
  expect(canEmbedSandboxedHtmlPreview("data:text/html;base64,PHNjcmlwdD4=")).toBe(false);
  expect(canEmbedSandboxedHtmlPreview("http://127.0.0.1:7319/api/attachments/../secret")).toBe(false);
  expect(canEmbedSandboxedHtmlPreview("http://127.0.0.1:7319/api/threads/t1/files/raw?path=a.html")).toBe(false);
});

test("wrapSandboxedHtmlPreview injects CSP after doctype and computeInlineMarkdownImageSize scales aspect ratios", () => {
  const withDoctype = wrapSandboxedHtmlPreview("<!DOCTYPE html><html><body>hi</body></html>");
  expect(withDoctype.startsWith('<!DOCTYPE html><meta http-equiv="Content-Security-Policy"')).toBe(true);
  expect(withDoctype).toContain("default-src 'none'");
  expect(withDoctype).toContain("script-src 'unsafe-inline'");
  expect(withDoctype).toContain("connect-src 'none'");
  expect(withDoctype.endsWith("<html><body>hi</body></html>")).toBe(true);

  const withoutDoctype = wrapSandboxedHtmlPreview("<div>hello</div>");
  expect(withoutDoctype.startsWith('<meta http-equiv="Content-Security-Policy"')).toBe(true);
  expect(withoutDoctype.endsWith("<div>hello</div>")).toBe(true);

  expect(computeInlineMarkdownImageSize({ width: 1024, height: 1024 })).toEqual({
    width: 360,
    height: 360,
  });
  expect(computeInlineMarkdownImageSize({ width: 1200, height: 600 })).toEqual({
    width: 520,
    height: 260,
  });
  expect(computeInlineMarkdownImageSize({ width: 200, height: 100 })).toEqual({
    width: 200,
    height: 100,
  });
  expect(computeInlineMarkdownImageSize({ width: 0, height: 0 })).toBeNull();
  expect(computeInlineMarkdownImageSize(null)).toBeNull();
});
