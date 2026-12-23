import { expect, test } from "nsh/test";

import { RpcHttpError } from "../runtime";
import {
  MAX_ATTACHMENT_BYTES,
  MAX_COMPOSER_ATTACHMENTS,
  attachmentNeedsUploadVerification,
  attachmentSendBlockReason,
  attachmentStatusLabel,
  classifyAttachmentFile,
  describeUploadFailure,
  failedDocumentUploadBanner,
  failedUploadBanner,
  formatAttachmentRejectionSummary,
  guessMimeTypeForName,
  isImageAttachment,
  isSupportedRasterImageMimeType,
  parseDataUrlBase64,
  resolveFileAttachmentMimeType,
  sanitizeAttachmentName,
  stripInlineBinary,
  validatePickedFile,
} from "./composerAttachments";

test("classifies supported raster images separately from SVG, non-native images, and documents", () => {
  expect(classifyAttachmentFile({ name: "photo.png", type: "image/png" })).toBe("image");
  expect(classifyAttachmentFile({ name: "photo.jpg", type: "image/jpg" })).toBe("image");
  expect(classifyAttachmentFile({ name: "anim.gif", type: "" })).toBe("image");
  expect(classifyAttachmentFile({ name: "shot.webp", type: "application/octet-stream" })).toBe(
    "image",
  );
  expect(classifyAttachmentFile({ name: "alt.jfif", type: "" })).toBe("image");

  // Non-native image formats route as files to match server adapters and T3 739704f1.
  expect(classifyAttachmentFile({ name: "diagram.svg", type: "image/svg+xml" })).toBe("file");
  expect(classifyAttachmentFile({ name: "diagram.SVG", type: "" })).toBe("file");
  expect(classifyAttachmentFile({ name: "diagram.svg", type: "application/octet-stream" })).toBe(
    "file",
  );
  expect(classifyAttachmentFile({ name: "raw.dng", type: "image/x-adobe-dng" })).toBe("file");
  expect(classifyAttachmentFile({ name: "scan.tiff", type: "image/tiff" })).toBe("file");
  expect(classifyAttachmentFile({ name: "bitmap.bmp", type: "image/bmp" })).toBe("file");
  expect(classifyAttachmentFile({ name: "layers.psd", type: "image/vnd.adobe.photoshop" })).toBe(
    "file",
  );
  expect(classifyAttachmentFile({ name: "mobile.heic", type: "image/heic" })).toBe("file");

  // Documents & source files (including macOS/Windows video/mp2t for .ts).
  expect(classifyAttachmentFile({ name: "report.pdf", type: "application/pdf" })).toBe("file");
  expect(classifyAttachmentFile({ name: "notes.docx", type: "" })).toBe("file");
  expect(classifyAttachmentFile({ name: "index.ts", type: "video/mp2t" })).toBe("file");
  expect(classifyAttachmentFile({ name: "archive.bin", type: "" })).toBe("file");

  // Unknown image/* MIME types are rejected explicitly.
  expect(classifyAttachmentFile({ name: "mystery.xyz", type: "image/x-unknown" })).toBe(
    "unsupported-image",
  );
});

test("resolves document MIME types and sanitizes filenames without losing extensions", () => {
  expect(resolveFileAttachmentMimeType({ name: "report.pdf", type: "" })).toBe("application/pdf");
  expect(
    resolveFileAttachmentMimeType({ name: "deck.pptx", type: "application/octet-stream" }),
  ).toBe("application/vnd.openxmlformats-officedocument.presentationml.presentation");
  expect(resolveFileAttachmentMimeType({ name: "sheet.xlsx", type: "" })).toBe(
    "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  );
  expect(resolveFileAttachmentMimeType({ name: "doc.docx", type: "" })).toBe(
    "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  );
  expect(resolveFileAttachmentMimeType({ name: "data.csv", type: "" })).toBe("text/csv");
  expect(resolveFileAttachmentMimeType({ name: "config.yaml", type: "" })).toBe("application/yaml");
  expect(resolveFileAttachmentMimeType({ name: "app.ts", type: "video/mp2t" })).toBe(
    "text/typescript",
  );
  expect(resolveFileAttachmentMimeType({ name: "logo.svg", type: "" })).toBe("image/svg+xml");
  expect(resolveFileAttachmentMimeType({ name: "photo.dng", type: "" })).toBe("image/x-adobe-dng");
  expect(resolveFileAttachmentMimeType({ name: "custom.dat", type: "application/x-my-app" })).toBe(
    "application/x-my-app",
  );
  expect(guessMimeTypeForName("mystery.unknown")).toBe("application/octet-stream");

  expect(sanitizeAttachmentName("folder/sub\\report\r\nfinal.pdf")).toBe("report final.pdf");
  expect(sanitizeAttachmentName("   \n\0  ")).toBe("file");
  expect(sanitizeAttachmentName("中文文档 (v2).docx")).toBe("中文文档 (v2).docx");
  expect(isSupportedRasterImageMimeType("image/jpeg; charset=binary")).toBe(true);
  expect(isSupportedRasterImageMimeType("image/jpg")).toBe(true);
  expect(isSupportedRasterImageMimeType("image/svg+xml")).toBe(false);
});

test("validates file limits, empty files, unsupported images, and data URL parsing", () => {
  expect(
    validatePickedFile({ name: "ok.pdf", type: "application/pdf", size: 128 }, "file", 0),
  ).toBeNull();
  expect(
    validatePickedFile({ name: "empty.pdf", type: "application/pdf", size: 0 }, "file", 0),
  ).toEqual({ error: "'empty.pdf' is empty or could not be read." });
  expect(
    validatePickedFile({ name: "empty.png", type: "image/png", size: 0 }, "image", 0),
  ).toEqual({ error: "'empty.png' could not be read as an image." });
  expect(
    validatePickedFile(
      { name: "huge.pdf", type: "application/pdf", size: MAX_ATTACHMENT_BYTES + 1 },
      "file",
      0,
    )?.error,
  ).toContain("exceeds the 25 MiB upload limit");
  expect(
    validatePickedFile(
      { name: "extra.pdf", type: "application/pdf", size: 10 },
      "file",
      MAX_COMPOSER_ATTACHMENTS,
    )?.error,
  ).toContain(`up to ${MAX_COMPOSER_ATTACHMENTS}`);
  expect(
    validatePickedFile({ name: "bad.xyz", type: "image/xyz", size: 10 }, "unsupported-image", 0)
      ?.error,
  ).toContain("not a supported image type");

  expect(formatAttachmentRejectionSummary([])).toBeNull();
  expect(formatAttachmentRejectionSummary(["one"])).toBe("one");
  expect(formatAttachmentRejectionSummary(["first", "second", "third"])).toBe(
    "first (2 more files skipped)",
  );

  expect(parseDataUrlBase64("data:application/pdf;base64,JVBERi0=")).toEqual({
    mimeType: "application/pdf",
    dataBase64: "JVBERi0=",
    sizeBytes: 5,
  });
  expect(parseDataUrlBase64("data:application/pdf;base64,")).toEqual({
    error: "Attachment payload is empty.",
  });
  expect(parseDataUrlBase64("data:broken")).toEqual({
    error: "Invalid data URL format.",
  });
  expect(parseDataUrlBase64("data:;base64,AAAA", "application/pdf")).toEqual({
    mimeType: "application/pdf",
    dataBase64: "AAAA",
    sizeBytes: 3,
  });
});

test("blocks sending on uploading, failed, or inline documents while keeping raster images and workspace files sendable", () => {
  const docUploading = { id: "doc-1", name: "spec.pdf", mimeType: "application/pdf", sizeBytes: 100 };
  const docFailed = { id: "doc-2", name: "deck.pptx", mimeType: "application/vnd.openxmlformats-officedocument.presentationml.presentation", sizeBytes: 200 };
  const docInline = { id: "doc-3", name: "notes.txt", mimeType: "text/plain", dataBase64: "aGVsbG8=" };
  const docReady = { id: "doc-4", name: "ok.pdf", mimeType: "application/pdf", sizeBytes: 300 };
  const workspaceDoc = { id: "ws-1", name: "README.md", mimeType: "text/markdown", filePath: "README.md" };
  const inlineImage = { id: "img-1", name: "shot.png", mimeType: "image/png", dataBase64: "AAAA" };

  expect(
    attachmentSendBlockReason([docUploading], { "doc-1": { status: "uploading" } }),
  ).toContain("Waiting for 'spec.pdf'");

  expect(
    attachmentSendBlockReason([docFailed], {
      "doc-2": { status: "failed", reason: "Failed to upload 'deck.pptx': 500" },
    }),
  ).toContain("Retry or remove it before sending");

  expect(attachmentSendBlockReason([docInline], {})).toContain("must finish uploading");
  expect(
    attachmentSendBlockReason(
      [docReady, workspaceDoc, inlineImage],
      {
        "doc-4": { status: "ready", source: "uploaded" },
        "ws-1": { status: "ready", source: "workspace" },
        "img-1": { status: "ready", source: "inline-image" },
      },
    ),
  ).toBeNull();

  expect(
    failedDocumentUploadBanner(
      [docFailed, docReady],
      {
        "doc-2": { status: "failed", reason: "Failed to upload 'deck.pptx': boom" },
        "doc-4": { status: "ready", source: "uploaded" },
      },
    ),
  ).toContain("Failed to upload 'deck.pptx': boom");
  expect(
    failedDocumentUploadBanner(
      [docFailed, { id: "doc-5", name: "b.docx", mimeType: "application/vnd.openxmlformats-officedocument.wordprocessingml.document" }],
      {
        "doc-2": { status: "failed", reason: "err1" },
        "doc-5": { status: "failed", reason: "err2" },
      },
    ),
  ).toContain("2 document uploads failed");

  expect(attachmentNeedsUploadVerification(docInline, undefined)).toBe(true);
  expect(attachmentNeedsUploadVerification(docReady, { status: "ready", source: "uploaded" })).toBe(false);
  expect(attachmentNeedsUploadVerification(workspaceDoc, undefined)).toBe(false);
  expect(stripInlineBinary(docInline)).toEqual({
    id: "doc-3",
    name: "notes.txt",
    mimeType: "text/plain",
  });
  expect(attachmentStatusLabel({ status: "uploading" }, 1024)).toBe("Uploading…");
  expect(attachmentStatusLabel({ status: "failed", reason: "boom" }, 1024)).toBe("Upload failed");
  expect(attachmentStatusLabel({ status: "ready", source: "uploaded" }, 1024)).toBe("1 KiB");

  const tooLarge = new RpcHttpError(413, "Failed to parse body: length limit exceeded", null);
  expect(describeUploadFailure(tooLarge, "big.pdf")).toContain("exceeds the server upload limit");
});

test("blocks failed raster image uploads, reports unified upload banners, and keeps disconnected inline images sendable", () => {
  const imgFailed = {
    id: "img-fail-1",
    name: "screenshot.png",
    mimeType: "image/png",
    dataBase64: "AAAA",
    sizeBytes: 3,
  };
  const imgFailed2 = {
    id: "img-fail-2",
    name: "photo.jpg",
    mimeType: "image/jpeg",
    dataBase64: "BBBB",
    sizeBytes: 3,
  };
  const docFailed = {
    id: "doc-fail-1",
    name: "notes.pdf",
    mimeType: "application/pdf",
    sizeBytes: 12,
  };
  const wsImage = {
    id: "ws-img",
    name: "logo.png",
    mimeType: "image/png",
    filePath: "assets/logo.png",
  };
  const inlineImage = {
    id: "img-inline",
    name: "offline.png",
    mimeType: "image/png",
    dataBase64: "CCCC",
  };

  expect(isImageAttachment(imgFailed)).toBe(true);
  expect(isImageAttachment(wsImage)).toBe(false);
  expect(isImageAttachment(docFailed)).toBe(false);

  // Single failed image blocks sending and surfaces in unified banner.
  expect(
    attachmentSendBlockReason([imgFailed], {
      "img-fail-1": { status: "failed", reason: "Failed to upload 'screenshot.png': 500" },
    }),
  ).toBe("Failed to upload 'screenshot.png': 500 Retry or remove it before sending.");
  expect(
    failedUploadBanner([imgFailed], {
      "img-fail-1": { status: "failed", reason: "Failed to upload 'screenshot.png': 500" },
    }),
  ).toBe("Failed to upload 'screenshot.png': 500 Retry or remove it before sending.");

  // Two failed images report image count.
  expect(
    attachmentSendBlockReason([imgFailed, imgFailed2], {
      "img-fail-1": { status: "failed", reason: "err1" },
      "img-fail-2": { status: "failed", reason: "err2" },
    }),
  ).toContain("Upload failed for 2 images");
  expect(
    failedUploadBanner([imgFailed, imgFailed2], {
      "img-fail-1": { status: "failed", reason: "err1" },
      "img-fail-2": { status: "failed", reason: "err2" },
    }),
  ).toContain("2 image uploads failed");

  // Mixed failed image + document report unified attachment count.
  expect(
    attachmentSendBlockReason([imgFailed, docFailed], {
      "img-fail-1": { status: "failed", reason: "err1" },
      "doc-fail-1": { status: "failed", reason: "err2" },
    }),
  ).toContain("Upload failed for 2 attachments");
  expect(
    failedUploadBanner([imgFailed, docFailed], {
      "img-fail-1": { status: "failed", reason: "err1" },
      "doc-fail-1": { status: "failed", reason: "err2" },
    }),
  ).toContain("2 attachment uploads failed");

  // Disconnected inline image with ready/inline-image status stays sendable and produces no banner.
  expect(
    attachmentSendBlockReason([inlineImage, wsImage], {
      "img-inline": { status: "ready", source: "inline-image" },
      "ws-img": { status: "ready", source: "workspace" },
    }),
  ).toBeNull();
  expect(
    failedUploadBanner([inlineImage, wsImage], {
      "img-inline": { status: "ready", source: "inline-image" },
      "ws-img": { status: "ready", source: "workspace" },
    }),
  ).toBeNull();
});
