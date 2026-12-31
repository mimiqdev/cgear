import { expect, test } from "nsh/test";

import {
  MAX_ATTACHMENT_BYTES,
  type WebFileLike,
  decodeFileUriToPath,
  extensionForMimeType,
  formatAttachmentRejectionSummary,
  formatTooLargeFileError,
  normalizeNativeFileDropEvent,
  normalizeNativePasteEvent,
  normalizePastedFileName,
  normalizePickedFiles,
  readLocalFileUris,
  renameWebFile,
  validatePickedFile,
} from "./composerAttachments";

const SAMPLE_PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

function makeFile(
  name: string,
  type: string,
  bytes: Uint8Array = SAMPLE_PNG,
): WebFileLike {
  const copy = bytes.slice();
  return {
    name,
    type,
    size: copy.byteLength,
    arrayBuffer: async () => copy.buffer,
  };
}

test("extensionForMimeType infers canonical extensions and ignores generic types", () => {
  expect(extensionForMimeType("image/png")).toBe("png");
  expect(extensionForMimeType("image/jpeg")).toBe("jpg");
  expect(extensionForMimeType("image/jpg")).toBe("jpg");
  expect(extensionForMimeType("image/webp; charset=binary")).toBe("webp");
  expect(extensionForMimeType("application/pdf")).toBe("pdf");
  expect(extensionForMimeType("application/octet-stream")).toBe("");
  expect(extensionForMimeType("")).toBe("");
  expect(extensionForMimeType(undefined)).toBe("");
});

test("normalizePastedFileName renames empty and generic clipboard screenshot names", () => {
  expect(normalizePastedFileName("", "image/png")).toBe("pasted-image.png");
  expect(normalizePastedFileName("image.png", "image/png")).toBe("pasted-image.png");
  expect(normalizePastedFileName("image.png", "image/jpeg")).toBe("pasted-image.jpg");
  expect(normalizePastedFileName("IMAGE", "image/webp")).toBe("pasted-image.webp");
  expect(normalizePastedFileName("blob", "image/gif")).toBe("pasted-image.gif");
  expect(normalizePastedFileName("blob", "application/pdf")).toBe("pasted-file.pdf");
  expect(normalizePastedFileName("file", "application/octet-stream")).toBe("pasted-file");
  expect(normalizePastedFileName("", "image/png", 1)).toBe("pasted-image-2.png");
  expect(normalizePastedFileName("image.png", "image/png", 2)).toBe("pasted-image-3.png");
  expect(normalizePastedFileName("diagram-v1.png", "image/png")).toBe("diagram-v1.png");
  expect(normalizePastedFileName("report.pdf", "application/pdf")).toBe("report.pdf");
});

test("renameWebFile preserves original object when unchanged and keeps bytes when renamed", async () => {
  const original = makeFile("photo.png", "image/png");
  expect(renameWebFile(original, "photo.png")).toBe(original);

  const renamed = renameWebFile(original, "pasted-image.png");
  expect(renamed).not.toBe(original);
  expect(renamed.name).toBe("pasted-image.png");
  expect(renamed.type).toBe("image/png");
  expect(renamed.size).toBe(SAMPLE_PNG.byteLength);
  expect(new Uint8Array(await renamed.arrayBuffer!())).toEqual(SAMPLE_PNG);
});

test("decodeFileUriToPath decodes POSIX, localhost, and Windows file URLs and rejects invalid ones", () => {
  expect(decodeFileUriToPath("file:///tmp/screenshot.png")).toBe("/tmp/screenshot.png");
  expect(decodeFileUriToPath("file:///Users/dev/My%20Shot%201.png")).toBe(
    "/Users/dev/My Shot 1.png",
  );
  expect(decodeFileUriToPath("file://localhost/tmp/notes.md")).toBe("/tmp/notes.md");
  expect(decodeFileUriToPath("file:///C:/Users/dev/doc.pdf")).toBe("C:/Users/dev/doc.pdf");
  expect(decodeFileUriToPath("file:///tmp/raw%ZZ.png")).toBe("/tmp/raw%ZZ.png");
  expect(decodeFileUriToPath("https://example.com/image.png")).toBeNull();
  expect(decodeFileUriToPath("file://remote-host/share/doc.pdf")).toBeNull();
  expect(decodeFileUriToPath("file://")).toBeNull();
  expect(decodeFileUriToPath("")).toBeNull();
});

test("normalizeNativePasteEvent ignores text-only pastes", () => {
  const result = normalizeNativePasteEvent({
    text: "hello world",
    html: "<p>hello world</p>",
    files: [],
    tooLarge: [],
    uris: [],
  });
  expect(result).toEqual({ files: [], errors: [], uris: [] });
});

test("normalizeNativePasteEvent normalizes pasted files, preserves real names, and formats tooLarge rejections", async () => {
  const realFile = makeFile("architecture.pdf", "application/pdf");
  const shot1 = makeFile("", "image/png");
  const shot2 = makeFile("image.png", "image/jpeg");

  const result = normalizeNativePasteEvent({
    text: "",
    html: "",
    files: [realFile, shot1, shot2],
    tooLarge: [
      { name: "video.mp4", type: "video/mp4", size: MAX_ATTACHMENT_BYTES + 1024 },
      { name: "archive.zip", type: "application/zip", size: MAX_ATTACHMENT_BYTES + 2048 },
    ],
    uris: ["file:///tmp/should-be-ignored-when-files-present.png"],
  });

  expect(result.files.map((f) => f.name)).toEqual([
    "architecture.pdf",
    "pasted-image.png",
    "pasted-image-2.jpg",
  ]);
  expect(result.files[0]).toBe(realFile);
  expect(new Uint8Array(await result.files[1]!.arrayBuffer!())).toEqual(SAMPLE_PNG);
  expect(result.uris).toEqual([]);
  expect(result.errors).toEqual([
    formatTooLargeFileError({ name: "video.mp4", size: MAX_ATTACHMENT_BYTES + 1024 }),
    formatTooLargeFileError({ name: "archive.zip", size: MAX_ATTACHMENT_BYTES + 2048 }),
  ]);
  expect(formatAttachmentRejectionSummary(result.errors)).toContain("1 more file skipped");
});

test("normalizeNativePasteEvent keeps deduped file URIs when files is empty", () => {
  const result = normalizeNativePasteEvent({
    files: [],
    tooLarge: [{ name: "huge.bin", type: "application/octet-stream", size: MAX_ATTACHMENT_BYTES + 1 }],
    uris: [
      "file:///tmp/a.png",
      " file:///tmp/a.png ",
      "https://example.com/ignored.png",
      "file:///tmp/b.pdf",
    ],
  });
  expect(result.files).toEqual([]);
  expect(result.uris).toEqual(["file:///tmp/a.png", "file:///tmp/b.pdf"]);
  expect(result.errors.length).toBe(1);
});

test("normalizeNativeFileDropEvent separates read files, tooLarge rejections, and desktop URIs", () => {
  const pngFile = makeFile("ui.png", "image/png");
  const unnamedFile = makeFile("", "text/plain");
  const webDrop = normalizeNativeFileDropEvent({
    uris: ["file:///tmp/ignored-on-web.png"],
    files: [
      { file: pngFile, name: "ui.png", type: "image/png", size: SAMPLE_PNG.byteLength, status: "read" },
      { file: unnamedFile, name: "notes.txt", type: "text/plain", size: SAMPLE_PNG.byteLength, status: "read" },
      { file: null, name: "missing.bin", type: "application/octet-stream", size: 100, status: "read" },
      { file: null, name: "raw-recording.mov", type: "video/quicktime", size: MAX_ATTACHMENT_BYTES + 1, status: "tooLarge" },
    ],
    links: [],
  });

  expect(webDrop.files.map((f) => f.name)).toEqual(["ui.png", "notes.txt"]);
  expect(webDrop.files[0]).toBe(pngFile);
  expect(webDrop.errors).toEqual([
    formatTooLargeFileError({ name: "raw-recording.mov", size: MAX_ATTACHMENT_BYTES + 1 }),
  ]);
  expect(webDrop.uris).toEqual([]);

  const desktopDrop = normalizeNativeFileDropEvent({
    uris: ["file:///Users/dev/spec%20draft.pdf", "file:///Users/dev/spec%20draft.pdf", "https://example.com"],
    files: [],
    links: ["https://example.com"],
  });
  expect(desktopDrop.files).toEqual([]);
  expect(desktopDrop.errors).toEqual([]);
  expect(desktopDrop.uris).toEqual(["file:///Users/dev/spec%20draft.pdf"]);

  const linkOnlyDrop = normalizeNativeFileDropEvent({
    uris: [],
    files: [],
    links: ["https://example.com/article"],
  });
  expect(linkOnlyDrop).toEqual({ files: [], errors: [], uris: [] });
});

test("readLocalFileUris reads bytes into WebFileLike with exact slice and handles failures", async () => {
  const backing = new Uint8Array([0xaa, 0xbb, ...SAMPLE_PNG, 0xcc]);
  const view = backing.subarray(2, 2 + SAMPLE_PNG.byteLength);

  const result = await readLocalFileUris(
    [
      "file:///tmp/capture.png",
      "file:///tmp/empty.txt",
      "file:///tmp/oversized.bin",
      "file:///tmp/unreadable.pdf",
      "file://remote/bad.png",
    ],
    async (path) => {
      if (path === "/tmp/capture.png") return view;
      if (path === "/tmp/empty.txt") return new Uint8Array(0);
      if (path === "/tmp/oversized.bin") return new Uint8Array(MAX_ATTACHMENT_BYTES + 1);
      throw new Error("permission denied");
    },
  );

  expect(result.files.length).toBe(1);
  expect(result.files[0]!.name).toBe("capture.png");
  expect(result.files[0]!.type).toBe("image/png");
  expect(result.files[0]!.size).toBe(SAMPLE_PNG.byteLength);
  expect(new Uint8Array(await result.files[0]!.arrayBuffer!())).toEqual(SAMPLE_PNG);

  expect(result.errors).toEqual([
    "'empty.txt' is empty or could not be read.",
    formatTooLargeFileError({ name: "oversized.bin", size: MAX_ATTACHMENT_BYTES + 1 }),
    "Could not read 'unreadable.pdf'.",
    "'bad.png' could not be read from its path.",
  ]);
});

test("validatePickedFile reuses the same too-large message format as native events", () => {
  const oversized = makeFile("bundle.zip", "application/zip", new Uint8Array(1));
  const withLargeSize: WebFileLike = { ...oversized, size: MAX_ATTACHMENT_BYTES + 1 };
  expect(validatePickedFile(withLargeSize, "file", 0)).toEqual({
    error: formatTooLargeFileError({ name: "bundle.zip", size: MAX_ATTACHMENT_BYTES + 1 }),
  });
});

test("normalizePickedFiles separates read files, tooLarge rejections, and null files", () => {
  const doc = makeFile("report.pdf", "application/pdf");
  const result = normalizePickedFiles([
    { file: doc, name: "report.pdf", type: "application/pdf", size: SAMPLE_PNG.byteLength, status: "read" },
    { file: null, name: "missing.bin", type: "application/octet-stream", size: 16, status: "read" },
    {
      file: null,
      name: "recording.mov",
      type: "video/quicktime",
      size: MAX_ATTACHMENT_BYTES + 5,
      status: "tooLarge",
    },
  ]);

  expect(result.files).toEqual([doc]);
  expect(result.errors).toEqual([
    formatTooLargeFileError({ name: "recording.mov", size: MAX_ATTACHMENT_BYTES + 5 }),
  ]);
});
