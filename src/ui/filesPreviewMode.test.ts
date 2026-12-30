import { expect, test } from "nsh/test";

import {
  delimitedSeparatorForPath,
  fileBaseName,
  fileExtension,
  fileParentDirectory,
  mimeTypeForPreviewPath,
  previewCategoryIconName,
  previewCategoryLabel,
  previewModeIconName,
  previewModeLabel,
  resolveFilePreview,
  resolveMarkdownRelativePath,
  shouldSkipTextRead,
} from "./filesPreviewMode";

test("resolveFilePreview classifies raster images as preview-only and skips text read", () => {
  for (const name of [
    "shot.png",
    "photo.jpg",
    "alt.JPEG",
    "anim.gif",
    "hero.webp",
    "favicon.ico",
    "bitmap.bmp",
    "modern.avif",
    "assets/deep/image.jfif",
  ]) {
    const res = resolveFilePreview(name);
    expect(res.category).toBe("image");
    expect(res.modes).toEqual(["preview"]);
    expect(res.defaultMode).toBe("preview");
    expect(res.skipTextRead).toBe(true);
    expect(shouldSkipTextRead(name)).toBe(true);
  }
});

test("resolveFilePreview supports preview and source for svg and honors requestedLine", () => {
  const defaultSvg = resolveFilePreview("icons/logo.svg");
  expect(defaultSvg.category).toBe("svg");
  expect(defaultSvg.modes).toEqual(["preview", "source"]);
  expect(defaultSvg.defaultMode).toBe("preview");
  expect(defaultSvg.skipTextRead).toBe(false);
  expect(shouldSkipTextRead("icons/logo.svg")).toBe(false);

  const lineSvg = resolveFilePreview("icons/logo.svg", { requestedLine: 12 });
  expect(lineSvg.defaultMode).toBe("source");

  const binarySvg = resolveFilePreview("icons/logo.svg", { binary: true });
  expect(binarySvg.category).toBe("binary");
  expect(binarySvg.modes).toEqual(["binary"]);
  expect(binarySvg.defaultMode).toBe("binary");
});

test("resolveFilePreview classifies audio, video, and pdf as preview-only without text read", () => {
  for (const audio of ["track.mp3", "sound.wav", "clip.ogg", "note.m4a", "mix.flac", "fx.aac"]) {
    const res = resolveFilePreview(audio);
    expect(res.category).toBe("audio");
    expect(res.modes).toEqual(["preview"]);
    expect(res.defaultMode).toBe("preview");
    expect(res.skipTextRead).toBe(true);
  }

  for (const video of ["demo.mp4", "clip.webm", "capture.mov"]) {
    const res = resolveFilePreview(video);
    expect(res.category).toBe("video");
    expect(res.modes).toEqual(["preview"]);
    expect(res.defaultMode).toBe("preview");
    expect(res.skipTextRead).toBe(true);
  }

  const pdf = resolveFilePreview("docs/spec.PDF");
  expect(pdf.category).toBe("pdf");
  expect(pdf.modes).toEqual(["preview"]);
  expect(pdf.defaultMode).toBe("preview");
  expect(pdf.skipTextRead).toBe(true);
  expect(pdf.mimeType).toBe("application/pdf");
});

test("resolveFilePreview supports preview and source for markdown and honors requestedLine", () => {
  for (const name of ["README.md", "docs/guide.mdx", "notes/intro.markdown"]) {
    const res = resolveFilePreview(name);
    expect(res.category).toBe("markdown");
    expect(res.modes).toEqual(["preview", "source"]);
    expect(res.defaultMode).toBe("preview");
    expect(res.skipTextRead).toBe(false);

    const jumped = resolveFilePreview(name, { requestedLine: 42 });
    expect(jumped.defaultMode).toBe("source");
  }
});

test("resolveFilePreview supports table and source for csv and tsv and honors requestedLine", () => {
  const csv = resolveFilePreview("data/report.csv");
  expect(csv.category).toBe("table");
  expect(csv.modes).toEqual(["table", "source"]);
  expect(csv.defaultMode).toBe("table");
  expect(csv.skipTextRead).toBe(false);
  expect(delimitedSeparatorForPath("data/report.csv")).toBe(",");

  const tsv = resolveFilePreview("data/metrics.tsv");
  expect(tsv.category).toBe("table");
  expect(tsv.modes).toEqual(["table", "source"]);
  expect(tsv.defaultMode).toBe("table");
  expect(tsv.skipTextRead).toBe(false);
  expect(delimitedSeparatorForPath("data/metrics.tsv")).toBe("\t");

  expect(resolveFilePreview("data/report.csv", { requestedLine: 5 }).defaultMode).toBe("source");
  expect(resolveFilePreview("data/metrics.tsv", { requestedLine: 1 }).defaultMode).toBe("source");
});

test("resolveFilePreview keeps source-only mode for TypeScript, Rust, and generic text files", () => {
  for (const name of ["src/index.ts", "src/App.tsx", "crates/core/src/lib.rs", "Cargo.toml", "notes.txt"]) {
    const res = resolveFilePreview(name);
    expect(res.category).toBe("text");
    expect(res.modes).toEqual(["source"]);
    expect(res.defaultMode).toBe("source");
    expect(res.skipTextRead).toBe(false);
  }
});

test("resolveFilePreview classifies known binary extensions and binary flag as binary card", () => {
  for (const name of [
    "pkg/module.wasm",
    "dist/archive.zip",
    "dist/bundle.tar",
    "dist/bundle.gz",
    "bin/tool.exe",
    "docs/report.docx",
    "docs/sheet.xlsx",
    "docs/deck.pptx",
    "data/app.sqlite",
    "data/cgear.db",
  ]) {
    const res = resolveFilePreview(name);
    expect(res.category).toBe("binary");
    expect(res.modes).toEqual(["binary"]);
    expect(res.defaultMode).toBe("binary");
    expect(res.skipTextRead).toBe(true);
    expect(shouldSkipTextRead(name)).toBe(true);
  }

  const unknownBinary = resolveFilePreview("assets/blob.custom", { binary: true });
  expect(unknownBinary.category).toBe("binary");
  expect(unknownBinary.modes).toEqual(["binary"]);
  expect(unknownBinary.defaultMode).toBe("binary");
  expect(unknownBinary.skipTextRead).toBe(false);
});

test("mode labels, icons, category labels, and path helpers return expected values", () => {
  expect(previewModeLabel("preview")).toBe("Preview");
  expect(previewModeLabel("table")).toBe("Table");
  expect(previewModeLabel("source")).toBe("Source");
  expect(previewModeLabel("binary")).toBe("Binary");

  expect(previewModeIconName("preview")).toBe("eye");
  expect(previewModeIconName("table")).toBe("table");
  expect(previewModeIconName("source")).toBe("fileCode");
  expect(previewModeIconName("binary")).toBe("file");

  expect(previewCategoryLabel("table", "a.csv")).toBe("CSV");
  expect(previewCategoryLabel("table", "a.tsv")).toBe("TSV");
  expect(previewCategoryLabel("binary", "app.wasm")).toBe("WASM");
  expect(previewCategoryLabel("svg")).toBe("SVG");

  expect(previewCategoryIconName("shot.png", true)).toBe("image");
  expect(previewCategoryIconName("clip.mp4", true)).toBe("film");
  expect(previewCategoryIconName("song.mp3", true)).toBe("music");
  expect(previewCategoryIconName("spec.pdf", true)).toBe("fileText");
  expect(previewCategoryIconName("data.csv")).toBe("table");
  expect(previewCategoryIconName("src/main.rs")).toBe("fileCode");
  expect(previewCategoryIconName("archive.zip", true)).toBe("file");

  expect(fileBaseName("docs/guides/intro.md")).toBe("intro.md");
  expect(fileExtension("docs/guides/intro.MD")).toBe("md");
  expect(fileParentDirectory("docs/guides/intro.md")).toBe("docs/guides");
  expect(fileParentDirectory("README.md")).toBe("");
  expect(mimeTypeForPreviewPath("a/b/video.mp4")).toBe("video/mp4");
  expect(mimeTypeForPreviewPath("a/b/unknown.xyz")).toBeUndefined();
});

test("resolveMarkdownRelativePath resolves sibling and parent paths and blocks escapes", () => {
  expect(resolveMarkdownRelativePath("docs/guide.md", "./img/diagram.png")).toBe(
    "docs/img/diagram.png",
  );
  expect(resolveMarkdownRelativePath("docs/sub/page.md", "../assets/logo.svg")).toBe(
    "docs/assets/logo.svg",
  );
  expect(resolveMarkdownRelativePath("README.md", "src/main.rs#L12")).toBe("src/main.rs");
  expect(resolveMarkdownRelativePath("docs/guide.md", "../../secret.txt")).toBeNull();
  expect(resolveMarkdownRelativePath("docs/guide.md", "https://example.com/a.png")).toBeNull();
  expect(resolveMarkdownRelativePath("docs/guide.md", "#section")).toBeNull();
  expect(resolveMarkdownRelativePath("docs/guide.md", "mailto:hi@example.com")).toBeNull();
  expect(resolveMarkdownRelativePath("docs/guide.md", "/abs/path.png")).toBe("/abs/path.png");
});

test("resolveMarkdownRelativePath preserves leading slash for POSIX absolute markdown paths", () => {
  const readme = "/home/user/.local/share/cgear/worktrees/foo/README.md";
  expect(
    resolveMarkdownRelativePath(readme, "assets/c-gear-icon-kit/brand/c-gear-logo.svg"),
  ).toBe("/home/user/.local/share/cgear/worktrees/foo/assets/c-gear-icon-kit/brand/c-gear-logo.svg");
  expect(resolveMarkdownRelativePath(readme, "./docs/guide.md#intro")).toBe(
    "/home/user/.local/share/cgear/worktrees/foo/docs/guide.md",
  );
  expect(resolveMarkdownRelativePath(readme, "../bar/assets/logo.svg")).toBe(
    "/home/user/.local/share/cgear/worktrees/bar/assets/logo.svg",
  );
  expect(resolveMarkdownRelativePath("/README.md", "assets/logo.svg")).toBe("/assets/logo.svg");
  expect(resolveMarkdownRelativePath("/README.md", ".")).toBeNull();
  expect(resolveMarkdownRelativePath("/README.md", "../etc/passwd")).toBeNull();
  expect(resolveMarkdownRelativePath("/a/guide.md", "..")).toBeNull();
  expect(resolveMarkdownRelativePath("/a/guide.md", "../")).toBeNull();
  expect(resolveMarkdownRelativePath("/a/guide.md", "../../secret.txt")).toBeNull();
});

test("resolveMarkdownRelativePath preserves Windows drive prefix and blocks drive-root escape", () => {
  expect(resolveMarkdownRelativePath("C:/repo/README.md", "assets/logo.svg")).toBe(
    "C:/repo/assets/logo.svg",
  );
  expect(resolveMarkdownRelativePath("C:\\repo\\README.md", "assets\\logo.svg")).toBe(
    "C:/repo/assets/logo.svg",
  );
  expect(resolveMarkdownRelativePath("C:/repo/docs/guide.md", "./img/diagram.png")).toBe(
    "C:/repo/docs/img/diagram.png",
  );
  expect(resolveMarkdownRelativePath("C:/repo/docs/guide.md", "../assets/logo.svg")).toBe(
    "C:/repo/assets/logo.svg",
  );
  expect(resolveMarkdownRelativePath("C:/README.md", "assets/logo.svg")).toBe("C:/assets/logo.svg");
  expect(resolveMarkdownRelativePath("C:/README.md", ".")).toBeNull();
  expect(resolveMarkdownRelativePath("C:/repo/README.md", "..")).toBeNull();
  expect(resolveMarkdownRelativePath("C:/repo/README.md", "../../secret.txt")).toBeNull();
  expect(resolveMarkdownRelativePath("C:/README.md", "../secret.txt")).toBeNull();
});
