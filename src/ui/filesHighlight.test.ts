import { describe, expect, test } from "nsh/test";

import { buildSearchPreviewSegments } from "./filesSearch";
import {
  buildSearchLineHighlight,
  MAX_SYNTAX_HIGHLIGHT_LINE_CHARS,
  MAX_SYNTAX_TOKEN_COUNT,
  searchSyntaxLanguageForPath,
  syntaxTokenClass,
  tokenizeSearchLine,
} from "./filesHighlight";

describe("content search syntax language detection", () => {
  test("maps known extensions and special filenames case-insensitively", () => {
    expect(searchSyntaxLanguageForPath("src/app.ts")).toBe("typescript");
    expect(searchSyntaxLanguageForPath("src/App.TSX")).toBe("typescript");
    expect(searchSyntaxLanguageForPath("web/main.mjs")).toBe("javascript");
    expect(searchSyntaxLanguageForPath("crates/core/src/lib.rs")).toBe("rust");
    expect(searchSyntaxLanguageForPath("config.json")).toBe("json");
    expect(searchSyntaxLanguageForPath("styles/site.scss")).toBe("css");
    expect(searchSyntaxLanguageForPath("docs/README.md")).toBe("markdown");
    expect(searchSyntaxLanguageForPath("index.html")).toBe("html");
    expect(searchSyntaxLanguageForPath("assets/icon.svg")).toBe("xml");
    expect(searchSyntaxLanguageForPath("config.yaml")).toBe("yaml");
    expect(searchSyntaxLanguageForPath("Cargo.toml")).toBe("toml");
    expect(searchSyntaxLanguageForPath("scripts/run.sh")).toBe("shell");
    expect(searchSyntaxLanguageForPath("tools/check.py")).toBe("python");
    expect(searchSyntaxLanguageForPath("cmd/server.go")).toBe("go");
    expect(searchSyntaxLanguageForPath("native/add.c")).toBe("c");
    expect(searchSyntaxLanguageForPath("native/add.cpp")).toBe("cpp");
    expect(searchSyntaxLanguageForPath("src/Main.java")).toBe("java");
    expect(searchSyntaxLanguageForPath("src/Program.cs")).toBe("csharp");
    expect(searchSyntaxLanguageForPath("src/Main.kt")).toBe("kotlin");
    expect(searchSyntaxLanguageForPath("src/App.swift")).toBe("swift");
    expect(searchSyntaxLanguageForPath("src/index.php")).toBe("php");
    expect(searchSyntaxLanguageForPath("query.sql")).toBe("sql");
    expect(searchSyntaxLanguageForPath("Dockerfile")).toBe("shell");
    expect(searchSyntaxLanguageForPath("home/.bashrc")).toBe("shell");
  });

  test("returns null for unsupported or missing extensions", () => {
    expect(searchSyntaxLanguageForPath("notes.txt")).toBeNull();
    expect(searchSyntaxLanguageForPath("assets/blob.unknown")).toBeNull();
    expect(searchSyntaxLanguageForPath("Makefile.am")).toBeNull();
    expect(searchSyntaxLanguageForPath("LICENSE")).toBeNull();
    expect(searchSyntaxLanguageForPath("")).toBeNull();
  });
});

describe("content search syntax tokenization", () => {
  test("tokenizes TypeScript with UTF-16 offsets and match-friendly tokens", () => {
    const line = 'const syntax = "syntax 😀 syntax"; // syntax';
    const tokens = tokenizeSearchLine(line, "src/highlight.ts");
    expect(tokens).not.toBeNull();
    if (tokens === null) return;
    expect(tokens.map((token) => token.text).join("")).toBe(line);
    expect(tokens.find((token) => token.text === "const")).toEqual({
      text: "const",
      start: 0,
      end: 5,
      kind: "keyword",
    });
    expect(tokens.find((token) => token.kind === "string")).toEqual({
      text: '"syntax 😀 syntax"',
      start: 15,
      end: 33,
      kind: "string",
    });
    expect(tokens.find((token) => token.kind === "comment")).toEqual({
      text: "// syntax",
      start: 35,
      end: 44,
      kind: "comment",
    });
  });

  test("classifies functions, types, numbers, properties, and literals", () => {
    const line = "function syntax(count: number) { return count + 42; }";
    const tokens = tokenizeSearchLine(line, "src/highlight.ts");
    expect(tokens).not.toBeNull();
    if (tokens === null) return;
    const kinds = new Map(
      tokens.filter((token) => token.kind !== "plain").map((token) => [token.text, token.kind]),
    );
    expect(kinds.get("function")).toBe("keyword");
    expect(kinds.get("syntax")).toBe("function");
    expect(kinds.get("number")).toBe("type");
    expect(kinds.get("return")).toBe("keyword");
    expect(kinds.get("42")).toBe("number");

    const propertyTokens = tokenizeSearchLine("const value = item.label;", "src/highlight.ts");
    expect(propertyTokens?.find((token) => token.text === "label")?.kind).toBe("property");
    const rustTokens = tokenizeSearchLine("pub fn run() -> Result<(), Error> { // ✅", "src/lib.rs");
    expect(rustTokens).not.toBeNull();
    if (rustTokens !== null) {
      expect(rustTokens.map((token) => token.text).join("")).toBe(
        "pub fn run() -> Result<(), Error> { // ✅",
      );
      expect(rustTokens.find((token) => token.text === "pub")?.kind).toBe("keyword");
      expect(rustTokens.find((token) => token.text === "run")?.kind).toBe("function");
      expect(rustTokens.find((token) => token.text === "Result")?.kind).toBe("type");
      expect(rustTokens.find((token) => token.kind === "comment")?.text).toBe("// ✅");
    }
  });

  test("tokenizes JSON, markup, YAML/TOML, shell, Python, CSS, SQL, and Markdown", () => {
    const jsonTokens = tokenizeSearchLine('{"key": "value", "n": 42}', "data.json");
    expect(jsonTokens?.map((token) => token.text).join("")).toBe('{"key": "value", "n": 42}');
    expect(jsonTokens?.find((token) => token.text === '"key"')?.kind).toBe("property");
    expect(jsonTokens?.find((token) => token.text === '"value"')?.kind).toBe("string");
    expect(jsonTokens?.find((token) => token.text === "42")?.kind).toBe("number");

    const htmlLine = '<div class="needle">text &amp;</div>';
    const htmlTokens = tokenizeSearchLine(htmlLine, "index.html");
    expect(htmlTokens?.map((token) => token.text).join("")).toBe(htmlLine);
    expect(htmlTokens?.find((token) => token.text === "div")?.kind).toBe("tag");
    expect(htmlTokens?.find((token) => token.text === "class")?.kind).toBe("attribute");
    expect(htmlTokens?.find((token) => token.text === '"needle"')?.kind).toBe("string");
    expect(htmlTokens?.find((token) => token.text === "&amp;")?.kind).toBe("literal");

    const yamlTokens = tokenizeSearchLine('needle: "value" # note', "config.yaml");
    expect(yamlTokens?.find((token) => token.text === "needle")?.kind).toBe("property");
    expect(yamlTokens?.find((token) => token.kind === "comment")?.text).toBe("# note");

    const tomlTokens = tokenizeSearchLine('name = "needle" # note', "Cargo.toml");
    expect(tomlTokens?.find((token) => token.text === "name")?.kind).toBe("property");
    expect(tomlTokens?.find((token) => token.kind === "comment")?.text).toBe("# note");

    const shellTokens = tokenizeSearchLine('export NAME="needle" # note $HOME', "run.sh");
    expect(shellTokens?.find((token) => token.text === "export")?.kind).toBe("keyword");
    expect(shellTokens?.find((token) => token.kind === "comment")?.text).toBe("# note $HOME");
    const shellVarTokens = tokenizeSearchLine("echo $HOME", "run.sh");
    expect(shellVarTokens?.find((token) => token.text === "$HOME")?.kind).toBe("property");

    const pythonTokens = tokenizeSearchLine("def run(flag=True): # note", "check.py");
    expect(pythonTokens?.find((token) => token.text === "def")?.kind).toBe("keyword");
    expect(pythonTokens?.find((token) => token.text === "run")?.kind).toBe("function");
    expect(pythonTokens?.find((token) => token.text === "True")?.kind).toBe("literal");
    expect(pythonTokens?.find((token) => token.kind === "comment")?.text).toBe("# note");

    const cssLine = ".needle { color: #fff; width: 12px; /* note */ }";
    const cssTokens = tokenizeSearchLine(cssLine, "site.css");
    expect(cssTokens?.map((token) => token.text).join("")).toBe(cssLine);
    expect(cssTokens?.find((token) => token.text === "color")?.kind).toBe("property");
    expect(cssTokens?.find((token) => token.text === "#fff")?.kind).toBe("number");
    expect(cssTokens?.find((token) => token.text === "12px")?.kind).toBe("number");
    expect(cssTokens?.find((token) => token.kind === "comment")?.text).toBe("/* note */");

    const sqlTokens = tokenizeSearchLine("SELECT name FROM users WHERE id = 42 -- note", "query.sql");
    expect(sqlTokens?.find((token) => token.text === "SELECT")?.kind).toBe("keyword");
    expect(sqlTokens?.find((token) => token.text === "FROM")?.kind).toBe("keyword");
    expect(sqlTokens?.find((token) => token.text === "42")?.kind).toBe("number");
    expect(sqlTokens?.find((token) => token.kind === "comment")?.text).toBe("-- note");

    const markdownLine = "## Heading with `code` and [link](https://example.com)";
    const markdownTokens = tokenizeSearchLine(markdownLine, "README.md");
    expect(markdownTokens?.map((token) => token.text).join("")).toBe(markdownLine);
    expect(markdownTokens?.find((token) => token.text === "##")?.kind).toBe("keyword");
    expect(markdownTokens?.find((token) => token.text === "`code`")?.kind).toBe("string");
    expect(markdownTokens?.find((token) => token.text === "link")?.kind).toBe("type");
    expect(markdownTokens?.find((token) => token.text === "https://example.com")?.kind).toBe(
      "string",
    );
  });

  test("maps token kinds to distinct theme-aware classes", () => {
    expect(syntaxTokenClass("plain")).toBe("");
    expect(syntaxTokenClass("keyword")).toContain("text-purple");
    expect(syntaxTokenClass("string")).toContain("text-emerald");
    expect(syntaxTokenClass("comment")).toContain("italic");
    expect(syntaxTokenClass("number")).toContain("text-amber");
    expect(syntaxTokenClass("type")).toContain("text-sky");
    expect(new Set(Object.values(["keyword", "string", "number", "type"] as const).map(syntaxTokenClass)).size).toBe(4);
  });
});

describe("content search syntax fallback and match combination", () => {
  test("falls back to plain text for unsupported languages and long or dense lines", () => {
    expect(tokenizeSearchLine("const x = 1;", "notes.txt")).toBeNull();
    expect(tokenizeSearchLine("const x = 1;", "assets/blob.unknown")).toBeNull();

    const maxLine = "a".repeat(MAX_SYNTAX_HIGHLIGHT_LINE_CHARS);
    expect(MAX_SYNTAX_HIGHLIGHT_LINE_CHARS).toBe(500);
    expect(tokenizeSearchLine(maxLine, "a.ts")).not.toBeNull();
    expect(
      tokenizeSearchLine("a".repeat(MAX_SYNTAX_HIGHLIGHT_LINE_CHARS + 1), "a.ts"),
    ).toBeNull();
    const dense = "1 ".repeat(MAX_SYNTAX_TOKEN_COUNT);
    expect(tokenizeSearchLine(dense, "a.ts")).toBeNull();
  });

  test("combines syntax tokens with existing UTF-16 match segments without losing text", () => {
    const line = 'const syntax = "syntax 😀 syntax"; // syntax';
    const ranges = [
      { start: 6, end: 12 },
      { start: 16, end: 22 },
      { start: 26, end: 32 },
      { start: 38, end: 44 },
    ];
    const highlight = buildSearchLineHighlight(line, ranges, "src/highlight.ts");
    expect(highlight.language).toBe("typescript");
    expect(highlight.syntaxEnabled).toBe(true);
    expect(
      highlight.segments.map(({ text, start, end, highlighted }) => ({
        text,
        start,
        end,
        highlighted,
      })),
    ).toEqual(buildSearchPreviewSegments(line, ranges));
    expect(highlight.segments.map((segment) => segment.text).join("")).toBe(line);
    for (const segment of highlight.segments) {
      expect(segment.runs.map((run) => run.text).join("")).toBe(segment.text);
    }
    const stringMatch = highlight.segments.find(
      (segment) => segment.highlighted && segment.start === 16,
    );
    expect(stringMatch?.runs).toEqual([
      { text: "syntax", start: 16, end: 22, kind: "string" },
    ]);
    const commentMatch = highlight.segments.find(
      (segment) => segment.highlighted && segment.start === 38,
    );
    expect(commentMatch?.runs).toEqual([
      { text: "syntax", start: 38, end: 44, kind: "comment" },
    ]);
  });

  test("splits runs at both syntax and match boundaries and degrades only syntax", () => {
    const line = 'const label = "value";';
    const quotedStart = line.indexOf('"value"');
    const quotedEnd = quotedStart + '"value"'.length;
    const crossing = buildSearchLineHighlight(
      line,
      [{ start: line.indexOf("label"), end: quotedEnd }],
      "src/app.ts",
    );
    const matched = crossing.segments.find((segment) => segment.highlighted);
    expect(matched?.text).toBe('label = "value"');
    expect(matched?.runs.map((run) => run.text).join("")).toBe('label = "value"');
    expect(matched?.runs.some((run) => run.kind === "string")).toBe(true);
    expect(matched?.runs.some((run) => run.kind === "plain")).toBe(true);

    const unknownLine = "const syntax = 42; // syntax";
    const unknown = buildSearchLineHighlight(
      unknownLine,
      [
        { start: 6, end: 12 },
        { start: 22, end: 28 },
      ],
      "assets/blob.unknown",
    );
    expect(unknown.language).toBeNull();
    expect(unknown.syntaxEnabled).toBe(false);
    expect(unknown.segments.filter((segment) => segment.highlighted).map((segment) => segment.text)).toEqual([
      "syntax",
      "syntax",
    ]);
    expect(unknown.segments.every((segment) => segment.runs.every((run) => run.kind === "plain"))).toBe(true);

    const longLine = `const syntax = "${"x".repeat(520)}";`;
    const longHighlight = buildSearchLineHighlight(
      longLine,
      [{ start: 6, end: 12 }],
      "src/long.ts",
    );
    expect(longHighlight.syntaxEnabled).toBe(false);
    const longMatch = longHighlight.segments.find((segment) => segment.highlighted);
    expect(longMatch?.text).toBe("syntax");
    expect(longMatch?.runs).toEqual([{ text: "syntax", start: 6, end: 12, kind: "plain" }]);
  });
});
