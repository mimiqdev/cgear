#!/usr/bin/env node
/**
 * Repository structural & anti-regression checks for c-gear.
 * Each check encodes a real past mistake from git history so agents cannot repeat it.
 *
 * Usage:
 *   node scripts/check-repo.mjs
 *   node scripts/check-repo.mjs --root /path/to/checkout
 */

import fs from "node:fs";
import path from "node:path";

const rootIdx = process.argv.indexOf("--root");
const REPO_ROOT = rootIdx !== -1 && process.argv[rootIdx + 1]
  ? path.resolve(process.argv[rootIdx + 1])
  : path.resolve(path.dirname(new URL(import.meta.url).pathname), "..");

const failures = [];

function fail(rule, file, line, detail, fix) {
  const loc = line ? `${file}:${line}` : file;
  failures.push({ rule, loc, detail, fix });
}

function walkFiles(dir, exts, out = []) {
  if (!fs.existsSync(dir)) return out;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === "target" || entry.name === "node_modules" || entry.name === ".nsh" || entry.name === ".git") {
      continue;
    }
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      walkFiles(full, exts, out);
    } else if (exts.some((ext) => entry.name.endsWith(ext))) {
      out.push(full);
    }
  }
  return out;
}

function rel(file) {
  return path.relative(REPO_ROOT, file);
}

// 1. Forbid legacy `t3_thread_*` MCP tool names (real fix: cf85b29).
{
  const files = [
    ...walkFiles(path.join(REPO_ROOT, "crates"), [".rs"]),
    ...walkFiles(path.join(REPO_ROOT, "src"), [".ts", ".tsx"]),
  ];
  for (const file of files) {
    const lines = fs.readFileSync(file, "utf8").split("\n");
    lines.forEach((text, idx) => {
      if (text.includes("t3_thread_")) {
        fail(
          "no-t3-thread-prefix",
          rel(file),
          idx + 1,
          "Found legacy `t3_thread_` MCP tool prefix.",
          "Use `cgear_thread_` (cgear_thread_list / cgear_thread_read / cgear_thread_send / cgear_thread_interrupt).",
        );
      }
    });
  }
}

// 2. Forbid T3 Connect / relay cloud re-introduction (core architectural boundary).
{
  const files = [
    ...walkFiles(path.join(REPO_ROOT, "crates"), [".rs"]),
    ...walkFiles(path.join(REPO_ROOT, "src"), [".ts", ".tsx"]),
  ];
  const forbidden = /\b(t3-connect|t3connect|relay\.t3\.gg)\b/i;
  for (const file of files) {
    const lines = fs.readFileSync(file, "utf8").split("\n");
    lines.forEach((text, idx) => {
      if (forbidden.test(text)) {
        fail(
          "no-t3-connect",
          rel(file),
          idx + 1,
          "T3 Connect / cloud relay reference found.",
          "c-gear uses direct-IP pairing and server-to-server PeerLinks only.",
        );
      }
    });
  }
}

// 3. Guard against NSH Dialog + `<Scroll class="...flex-1...">` collapsing to 0px height
//    when the Dialog body only sets `maxHeight` without a definite `height` (real fix: f71757b).
{
  const uiFiles = walkFiles(path.join(REPO_ROOT, "src/ui"), [".tsx"]);
  for (const file of uiFiles) {
    const content = fs.readFileSync(file, "utf8");
    if (!content.includes("<Dialog")) continue;
    const dialogStart = content.indexOf("<Dialog");
    const afterDialog = content.slice(dialogStart);
    const hasFlexScroll = /<Scroll\b[^>]*\bflex-1\b/.test(afterDialog);
    if (!hasFlexScroll) continue;
    const hasDefiniteHeight = /style=\{\{[^}]*\bheight\s*:/.test(afterDialog);
    if (!hasDefiniteHeight) {
      const scrollIdx = content.indexOf("<Scroll", dialogStart);
      const line = content.slice(0, scrollIdx).split("\n").length;
      fail(
        "dialog-flex-scroll-height",
        rel(file),
        line,
        "`<Scroll class=\"...flex-1...\">` inside `<Dialog>` without a definite `style={{ height: ... }}` container collapses to 0px in NSH Yoga layout.",
        "Give the Dialog's root `<View>` a definite `style={{ height: 480 }}` (or remove `flex-1` from `<Scroll>`).",
      );
    }
  }
}

// 4. Ensure static HTML Web UI responses disable caching (real fix: 63bd94c).
{
  const httpWs = path.join(REPO_ROOT, "crates/cgear-server/src/http_ws.rs");
  if (fs.existsSync(httpWs)) {
    const content = fs.readFileSync(httpWs, "utf8");
    if (!content.includes("no-cache") || !content.includes("CACHE_CONTROL")) {
      fail(
        "web-html-no-cache",
        rel(httpWs),
        null,
        "Static Web UI handler must set `Cache-Control: no-cache, ...` on HTML responses.",
        "Set `header::CACHE_CONTROL` to `no-cache, no-store, must-revalidate` for `.html` in `serve_web_asset`.",
      );
    }
    // 5. Ensure large payload routes raise Axum's 2 MiB default body limit (real fixes: b821e0c, c8ca201).
    for (const route of ["/api/rpc/dispatch", "/api/attachments", "/api/peer/handoff/receive"]) {
      const idx = content.indexOf(route);
      if (idx === -1) continue;
      const snippet = content.slice(idx, idx + 300);
      if (!snippet.includes("DefaultBodyLimit::max")) {
        const line = content.slice(0, idx).split("\n").length;
        fail(
          "large-body-limit",
          rel(httpWs),
          line,
          `Route \`${route}\` is missing \`DefaultBodyLimit::max(...)\` and will reject payloads > 2 MiB.`,
          `Attach \`.layer(axum::extract::DefaultBodyLimit::max(...))\` to \`${route}\`.`,
        );
      }
    }
  }
}

// 6. Forbid development-phase, wave, batch, slice, or ticket names in test files and test names.
{
  const testFileBadName =
    /(?:^|[_.-])(phase\d|stage\d|wave\d|batch\d|slice\d|p\d+[a-z]?|a\d{2,}|b\d{2,}|m\d+|v2)(?:[_.-]|$)|^smoke\.test\./i;
  const rustTestFnBadName =
    /(?:^|_)(phase\d|stage\d|waveo?\d|batch\d|slice\d|item\d+|p\d+[a-z]?|a\d{2,}|b\d{2,}|v2)(?:_|$)/i;
  const tsTestTitleBadName =
    /\b(phase\s*\d|stage\s*\d|wave\s*o?\d|batch\s*\d|slice\s*\d|item\s*\d+|p\d+[a-z]?|a\d{2,}|b\d{2,})\b/i;
  const testBodyBadMarker =
    /\b(phase[ _-]?\d|stage[ _-]?\d|wave[ _-]?o?\d|batch[ _-]?\d|slice[ _-]?\d|cgear-p\d)/i;

  const rustFiles = walkFiles(path.join(REPO_ROOT, "crates"), [".rs"]);
  const rustIntegrationTestFiles = rustFiles.filter((file) => rel(file).includes("/tests/"));
  const tsTestFiles = walkFiles(path.join(REPO_ROOT, "src"), [".test.ts", ".test.tsx"]);
  const verifyScripts = walkFiles(path.join(REPO_ROOT, "scripts"), [".mjs"]).filter((file) =>
    path.basename(file).startsWith("verify-"),
  );

  for (const file of [...rustIntegrationTestFiles, ...tsTestFiles, ...verifyScripts]) {
    const base = path.basename(file);
    if (testFileBadName.test(base)) {
      fail(
        "no-phase-named-tests",
        rel(file),
        null,
        `Test file \`${base}\` uses a development phase/wave/batch/ticket or catch-all name.`,
        "Rename the test file after the module and functionality it verifies.",
      );
    }
    const lines = fs.readFileSync(file, "utf8").split("\n");
    lines.forEach((text, idx) => {
      const m = text.match(testBodyBadMarker);
      if (m) {
        fail(
          "no-phase-named-tests",
          rel(file),
          idx + 1,
          `Found development-phase marker \`${m[0]}\` inside test file.`,
          "Use module/feature names instead of development phase/wave/batch/slice markers in test files.",
        );
      }
    });
  }

  const rustTestAttrRe = /#\[(?:tokio::)?test(?:\([^\]]*\))?\]/g;
  for (const file of rustFiles) {
    const content = fs.readFileSync(file, "utf8");
    for (const match of content.matchAll(rustTestAttrRe)) {
      const after = content.slice(match.index + match[0].length, match.index + match[0].length + 240);
      const fnMatch = after.match(/^(?:\s*#\[[^\]]*\])*\s*(?:pub\s+)?(?:async\s+)?fn\s+([A-Za-z0-9_]+)/);
      if (!fnMatch) continue;
      const fnName = fnMatch[1];
      if (rustTestFnBadName.test(fnName)) {
        const line = content.slice(0, match.index).split("\n").length;
        fail(
          "no-phase-named-tests",
          rel(file),
          line,
          `Rust test function \`${fnName}\` contains a development phase/wave/item/ticket marker.`,
          "Rename the test function to describe the module behavior under test.",
        );
      }
    }
  }

  const tsTestCallRe = /(?:^|[^\w$])(?:test|it|describe)\s*\(\s*(["'`])((?:\\.|(?!\1).)*)\1/gm;
  for (const file of tsTestFiles) {
    const content = fs.readFileSync(file, "utf8");
    for (const match of content.matchAll(tsTestCallRe)) {
      const title = match[2];
      if (tsTestTitleBadName.test(title)) {
        const line = content.slice(0, match.index).split("\n").length;
        fail(
          "no-phase-named-tests",
          rel(file),
          line,
          `Test title \`${title}\` contains a development phase/slice/ticket marker.`,
          "Rename the test title to describe the behavior under test.",
        );
      }
    }
  }
}

// 7. Forbid interactive Button elements inside Popover / DropdownMenu / HoverCard `trigger={...}` slots.
//    In NSH, `nsh-base` trigger slots wrap their content and listen for presses on the wrapper;
//    a Button inside the trigger consumes the press itself so the overlay never opens.
{
  const uiFiles = walkFiles(path.join(REPO_ROOT, "src/ui"), [".tsx"]);
  const overlayRe = /<(Popover|DropdownMenu|HoverCard|AssistantCitationCommentEditor)\b/g;
  const forbiddenTriggerChildRe = /<(Button|BaseButton|UiButton|UiIconButton)\b/;

  function extractBalancedBraces(src, openIdx) {
    let depth = 0;
    let quote = null;
    for (let i = openIdx; i < src.length; i += 1) {
      const ch = src[i];
      if (quote) {
        if (ch === "\\") {
          i += 1;
          continue;
        }
        if (ch === quote) quote = null;
        continue;
      }
      if (ch === '"' || ch === "'" || ch === "`") {
        quote = ch;
        continue;
      }
      if (ch === "{") depth += 1;
      else if (ch === "}") {
        depth -= 1;
        if (depth === 0) return src.slice(openIdx, i + 1);
      }
    }
    return null;
  }

  for (const file of uiFiles) {
    const content = fs.readFileSync(file, "utf8");
    for (const match of content.matchAll(overlayRe)) {
      const tag = match[1];
      let i = match.index + match[0].length;
      let quote = null;
      let braceDepth = 0;
      let tagEnd = -1;
      for (; i < content.length; i += 1) {
        const ch = content[i];
        if (quote) {
          if (ch === "\\") {
            i += 1;
            continue;
          }
          if (ch === quote) quote = null;
          continue;
        }
        if (ch === '"' || ch === "'" || ch === "`") {
          quote = ch;
          continue;
        }
        if (ch === "{") braceDepth += 1;
        else if (ch === "}") braceDepth = Math.max(0, braceDepth - 1);
        else if (ch === ">" && braceDepth === 0) {
          tagEnd = i;
          break;
        }
      }
      if (tagEnd === -1) continue;
      const openTag = content.slice(match.index, tagEnd + 1);
      const triggerMatch = openTag.match(/\btrigger\s*=\s*\{/);
      if (!triggerMatch) continue;
      const triggerBraceIdx = match.index + triggerMatch.index + triggerMatch[0].length - 1;
      const triggerExpr = extractBalancedBraces(content, triggerBraceIdx);
      if (!triggerExpr) continue;
      const badBtn = triggerExpr.match(forbiddenTriggerChildRe);
      if (badBtn) {
        const line = content.slice(0, triggerBraceIdx).split("\n").length;
        fail(
          "no-button-in-overlay-trigger",
          rel(file),
          line,
          `Found \`<${badBtn[1]}>\` inside \`<${tag} trigger={...}>\`, which consumes presses in NSH so the overlay never opens.`,
          tag === "DropdownMenu"
            ? "Use `<DropdownMenuTrigger>` or a plain `<View role=\"button\" focusable>` in `trigger={...}` instead of a Button component."
            : "Use a plain `<View role=\"button\" focusable>` styled with button classes in `trigger={...}` instead of a Button component.",
        );
      }
    }
  }
}

// 8. Stop the largest UI components from growing (issue #160). Ceilings are each file's size
// when the guard landed, rounded up to the next 250 lines; lower one when a split shrinks its file.
{
  const ceilings = {
    "src/ui/ChangesTab.tsx": 4250,
    "src/ui/ChatComposer.tsx": 1250,
    "src/ui/Sidebar.tsx": 6250,
    "src/ui/FilesTab.tsx": 750,
    "src/ui/settings/SettingsPage.tsx": 1850,
    "src/ui/Workspace.tsx": 3000,
  };
  for (const [file, ceiling] of Object.entries(ceilings)) {
    const full = path.join(REPO_ROOT, file);
    if (!fs.existsSync(full)) continue;
    const lines = fs.readFileSync(full, "utf8").replace(/\n$/, "").split("\n").length;
    if (lines > ceiling) {
      fail(
        "ui-component-size-ceiling",
        file,
        null,
        `${lines} lines exceeds this component's ${ceiling}-line ceiling.`,
        "Split a responsibility (its state, actions and rendering) into its own module instead of raising the ceiling; see issue #160.",
      );
    }
  }
}

// 9. The C-Gear theme replaces nsh.json's theme whole at runtime (setTheme), so a token it
// leaves out falls back to stock shadcn instead of c-gear's value. Keep its key set in step.
{
  const themeFile = "src/ui/cgearTheme.ts";
  const full = path.join(REPO_ROOT, themeFile);
  const config = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, "nsh.json"), "utf8"));
  if (fs.existsSync(full)) {
    const source = fs.readFileSync(full, "utf8");
    for (const scope of ["theme", "light", "dark"]) {
      const block = source.match(new RegExp(`\\n    ${scope}: \\{([\\s\\S]*?)\\n    \\}`));
      const ours = new Set(block ? [...block[1].matchAll(/^\s+"?([a-z0-9-]+)"?:/gm)].map((m) => m[1]) : []);
      const expected = Object.keys(config.theme?.cssVars?.[scope] ?? {});
      const missing = expected.filter((key) => !ours.has(key));
      if (missing.length > 0) {
        fail(
          "cgear-theme-token-parity",
          themeFile,
          null,
          `CGEAR_THEME.cssVars.${scope} lacks ${missing.join(", ")} from nsh.json.`,
          "Add the token to both C-Gear appearances so switching styles never drops to shadcn's default.",
        );
      }
    }
  }
}

// 10. Forbid nsh-shadcn Lucide `icon=` props and `IconName` imports in non-test `src/ui/*.tsx` files (issue #265).
//     All UI icons must go through Kubai `<UiIcon>` / `<UiIconButton>` in `src/ui/icons.tsx` (camelCase `IconName`).
{
  const uiFiles = walkFiles(path.join(REPO_ROOT, "src/ui"), [".tsx"]).filter(
    (file) => !file.endsWith(".test.tsx"),
  );
  // Every component in nsh-shadcn 0.1.9 with `pub icon: Prop<IconSource>`, plus our Hover* wrappers.
  const shadcnIconComponents = new Set([
    "Alert",
    "AlertDialogMedia",
    "AttachmentAction",
    "AttachmentMedia",
    "AvatarBadge",
    "AvatarGroupCount",
    "Badge",
    "BreadcrumbSeparator",
    "Button",
    "ButtonGroupText",
    "CodeBlockTitle",
    "CollapsibleTrigger",
    "ContextMenuItem",
    "DropdownMenuItem",
    "DropdownMenuTrigger",
    "EmptyMedia",
    "InputGroupAddon",
    "InputGroupButton",
    "InputGroupText",
    "ItemMedia",
    "Kbd",
    "MarkerIcon",
    "MenubarItem",
    "SidebarGroupAction",
    "SidebarMenuAction",
    "SidebarMenuButton",
    "SidebarMenuSubButton",
    "TabsTrigger",
    "Toggle",
    "ToggleGroupItem",
    "TraceIcon",
    "HoverCollapsibleTrigger",
    "HoverDropdownMenuTrigger",
    "HoverTabsTrigger",
  ]);
  const shadcnIconImportRe = /import\s+(?:type\s+)?\{[^}]*\bIconName\b[^}]*\}\s+from\s+["']nsh-shadcn["']/;
  const openTagRe = /<([A-Z][A-Za-z0-9_]*)\b/g;

  for (const file of uiFiles) {
    const content = fs.readFileSync(file, "utf8");
    const importMatch = shadcnIconImportRe.exec(content);
    if (importMatch) {
      const line = content.slice(0, importMatch.index).split("\n").length;
      fail(
        "no-shadcn-icon-prop",
        rel(file),
        line,
        "Importing `IconName` from `nsh-shadcn` leaks Lucide icons instead of Kubai `<UiIcon>`.",
        "Import `type IconName` from `./icons` and render `<UiIcon name={...} />`.",
      );
    }

    for (const match of content.matchAll(openTagRe)) {
      const tag = match[1];
      let i = match.index + match[0].length;
      let quote = null;
      let braceDepth = 0;
      let tagEnd = -1;
      for (; i < content.length; i += 1) {
        const ch = content[i];
        if (quote) {
          if (ch === "\\") {
            i += 1;
            continue;
          }
          if (ch === quote) quote = null;
          continue;
        }
        if (ch === '"' || ch === "'" || ch === "`") {
          quote = ch;
          continue;
        }
        if (ch === "{") braceDepth += 1;
        else if (ch === "}") braceDepth = Math.max(0, braceDepth - 1);
        else if (ch === ">" && braceDepth === 0) {
          tagEnd = i;
          break;
        }
      }
      if (tagEnd === -1) continue;
      const openTag = content.slice(match.index, tagEnd + 1);
      const iconMatch = openTag.match(/\bicon\s*=\s*(?:["']([a-z0-9-]+)["']|\{([^}]*)\})/);
      if (iconMatch) {
        const line = content.slice(0, match.index + iconMatch.index).split("\n").length;
        const isKebabString = iconMatch[1] !== undefined && iconMatch[1].includes("-");
        if (shadcnIconComponents.has(tag)) {
          fail(
            "no-shadcn-icon-prop",
            rel(file),
            line,
            `Found \`icon=\` prop on \`<${tag}>\`, which renders a Lucide icon instead of Kubai \`<UiIcon>\`.`,
            "Use `<UiIcon name={...} />` as a child (or `leading={<UiIcon ... />}` on `<UiButton>`).",
          );
        } else if (isKebabString) {
          fail(
            "no-shadcn-icon-prop",
            rel(file),
            line,
            `Found kebab-case Lucide icon \`icon="${iconMatch[1]}"\` on \`<${tag}>\`.`,
            "Use a camelCase Kubai `IconName` key from `src/ui/icons.tsx` (e.g., `gitBranch`, `alertCircle`).",
          );
        }
      }
      if (tag === "Alert" && /\bflex-row\b/.test(openTag) && !/(?:^|[\s"'])flex(?:[\s"']|$)/.test(openTag)) {
        const line = content.slice(0, match.index).split("\n").length;
        fail(
          "alert-flex-row-requires-flex",
          rel(file),
          line,
          "`<Alert>` defaults to `grid` (`grid-cols-[0_1fr]`); `flex-row` without `flex` leaves a 0-width first column and overlaps the icon.",
          "Add `flex` alongside `flex-row` (e.g., `class=\"flex flex-row ...\"`).",
        );
      }
    }
  }
}

// 12. Forbid raw `Button` imports from `nsh-shadcn` in `src/ui/` (issue #285).
//     All UI buttons must use `<UiButton>` from `./primitives` or `<UiIconButton>` from `./icons`
//     so chamfer geometry, soft-fill variants, and Kubai icon hover stay unified.
{
  const uiFiles = walkFiles(path.join(REPO_ROOT, "src/ui"), [".ts", ".tsx"]);
  const rawShadcnButtonImportRe = /import\s*\{[^}]*\bButton\b[^}]*\}\s*from\s*["']nsh-shadcn["']/s;
  for (const file of uiFiles) {
    const content = fs.readFileSync(file, "utf8");
    const match = rawShadcnButtonImportRe.exec(content);
    if (match) {
      const line = content.slice(0, match.index).split("\n").length;
      fail(
        "no-raw-shadcn-button",
        rel(file),
        line,
        "Found raw `Button` import from `nsh-shadcn`, bypassing unified `UiButton` / `UiIconButton` styling and hover.",
        "Use `UiButton` from `./primitives` or `UiIconButton` from `./icons` (use `Button as BaseButton` from `nsh/base` only for custom non-button rows/backdrops).",
      );
    }
  }
}

// 13. Forbid raw `navigator.clipboard` / `.clipboard?.writeText` outside `src/ui/clipboard.ts` (issue #390).
//     In the native macOS Desktop App, `navigator.clipboard` is undefined; all clipboard
//     writes must go through `src/ui/clipboard.ts` (backed by NSH `Clipboard.writeText`).
{
  const srcFiles = walkFiles(path.join(REPO_ROOT, "src"), [".ts", ".tsx"])
    .filter((f) => !/\.test\.tsx?$/.test(f))
    .filter((f) => rel(f).replaceAll(path.sep, "/") !== "src/ui/clipboard.ts");
  const rawNavClipboardRe = /\bnavigator\s*\??\.\s*clipboard\b|\.clipboard\s*\??\.\s*writeText\b/;
  for (const file of srcFiles) {
    const lines = fs.readFileSync(file, "utf8").split("\n");
    lines.forEach((text, idx) => {
      if (rawNavClipboardRe.test(text)) {
        fail(
          "no-raw-navigator-clipboard",
          rel(file),
          idx + 1,
          "Found raw `navigator.clipboard` / `.clipboard?.writeText` access, which is undefined in the native macOS Desktop App.",
          "Use `writeTextToClipboard` or `copyTextWithResult` from `src/ui/clipboard.ts` (backed by NSH `Clipboard.writeText`).",
        );
      }
    });
  }
}

// 14. Forbid raw `window.open(` / `globalThis as { open?:` outside `src/ui/externalUrl.ts` (issue #403).
//     In the native macOS Desktop App, `globalThis.open` is undefined; all external URL
//     opens must go through `src/ui/externalUrl.ts` (backed by NSH `openUrl`).
{
  const srcFiles = walkFiles(path.join(REPO_ROOT, "src"), [".ts", ".tsx"])
    .filter((f) => !/\.test\.tsx?$/.test(f))
    .filter((f) => rel(f).replaceAll(path.sep, "/") !== "src/ui/externalUrl.ts");
  const rawWindowOpenRe =
    /\bwindow\s*\??\.\s*open\s*\(|globalThis\s+as\s+(?:unknown\s+as\s+)?\{\s*open\s*\??\s*:/g;
  for (const file of srcFiles) {
    const content = fs.readFileSync(file, "utf8");
    for (const match of content.matchAll(rawWindowOpenRe)) {
      const line = content.slice(0, match.index).split("\n").length;
      fail(
        "no-raw-window-open",
        rel(file),
        line,
        "Found raw `window.open(` / `globalThis.open` access, which is undefined in the native macOS Desktop App.",
        "Use `openExternalUrl` from `src/ui/externalUrl.ts` (backed by NSH `openUrl`).",
      );
    }
  }
}

// 15. Forbid direct `localStorage` / `sessionStorage` references in non-test `src/ui/` files (issue #401).
//     Web storage does not exist in the native macOS Desktop App; all UI layout and preference
//     persistence must go through `src/ui/nshPersistence.ts` (backed by NSH `Storage`).
{
  const uiFiles = walkFiles(path.join(REPO_ROOT, "src/ui"), [".ts", ".tsx"]).filter(
    (f) => !/\.test\.tsx?$/.test(f),
  );
  const rawWebStorageRe = /\b(localStorage|sessionStorage)\b/;
  for (const file of uiFiles) {
    const content = fs.readFileSync(file, "utf8");
    const stripped = content
      .replace(/\/\*[\s\S]*?\*\//g, (block) => block.replace(/[^\n]/g, " "))
      .replace(/\/\/[^\n]*/g, "");
    const lines = stripped.split("\n");
    lines.forEach((text, idx) => {
      const m = rawWebStorageRe.exec(text);
      if (m) {
        fail(
          "no-raw-web-storage",
          rel(file),
          idx + 1,
          `Found raw \`${m[1]}\` reference, which does not exist in the native macOS Desktop App.`,
          "Use `uiStorage` from `src/ui/nshPersistence.ts` (backed by NSH `Storage`).",
        );
      }
    });
  }
}

// 16. Forbid new driver-identity behavioral branches in orchestration and UI logic (issue #451).
//     Branch on declared/negotiated `ProviderCapabilities` instead of `ProviderDriverKind::X`,
//     `driver === "x"`, or `instanceId === "x"`. Adapter registration modules and explicitly
//     annotated display/default lines (`// driver-branch-ok:` or `// driver-display-only:`) are allowed.
{
  const allowAnnotation = /\/\/\s*(?:driver-branch-ok|driver-display-only):/;
  const stripCfgTestTail = (content) => {
    const idx = content.indexOf("#[cfg(test)]");
    return idx === -1 ? content : content.slice(0, idx);
  };
  const isCommentLine = (line) => {
    const trimmed = line.trimStart();
    return trimmed.startsWith("//") || trimmed.startsWith("/*") || trimmed.startsWith("*");
  };
  const hasAllowAnnotation = (lines, idx) =>
    allowAnnotation.test(lines[idx] ?? "") || allowAnnotation.test(lines[idx - 1] ?? "");

  const rustAllowlistedFiles = new Set([
    "crates/cgear-server/src/provider_config.rs",
  ]);
  const rustFiles = [
    ...walkFiles(path.join(REPO_ROOT, "crates/cgear-core/src"), [".rs"]),
    ...walkFiles(path.join(REPO_ROOT, "crates/cgear-server/src"), [".rs"]),
  ].filter((file) => !rustAllowlistedFiles.has(rel(file).replaceAll(path.sep, "/")));
  const rustBadRe =
    /\bProviderDriverKind::(?:Pi|Codex|Antigravity|ClaudeAgent|Acp)\b|\bdriver\s*[!=]=\s*"(?:pi|codex|antigravity|claudeAgent|claude|acp)"/;

  for (const file of rustFiles) {
    const content = stripCfgTestTail(fs.readFileSync(file, "utf8"));
    const lines = content.split("\n");
    lines.forEach((text, idx) => {
      if (isCommentLine(text) || hasAllowAnnotation(lines, idx)) return;
      const m = rustBadRe.exec(text);
      if (m) {
        fail(
          "no-driver-behavior-branch",
          rel(file),
          idx + 1,
          `Found driver-identity branch \`${m[0]}\` outside adapter registration.`,
          "Branch on `ProviderCapabilities` (or add `// driver-branch-ok: <reason>` for non-behavioral display/default sites).",
        );
      }
    });
  }

  const uiLogicFiles = walkFiles(path.join(REPO_ROOT, "src/ui"), [".ts", ".tsx"]).filter(
    (file) => !/\.test\.tsx?$/.test(file),
  );
  const tsBadRe =
    /\bdriver\s*[!=]==\s*["'](?:pi|codex|antigravity|claudeAgent|claude|acp)["']|\binstanceId\s*[!=]==\s*["'](?:pi|codex|antigravity|claudeAgent|claude|acp)["']/;
  for (const file of uiLogicFiles) {
    const lines = fs.readFileSync(file, "utf8").split("\n");
    lines.forEach((text, idx) => {
      if (isCommentLine(text) || hasAllowAnnotation(lines, idx)) return;
      const m = tsBadRe.exec(text);
      if (m) {
        fail(
          "no-driver-behavior-branch",
          rel(file),
          idx + 1,
          `Found driver/instanceId branch \`${m[0]}\` in UI code.`,
          "Derive behavior from `ProviderCapabilities` / `ProviderModelInfo` (or annotate `// driver-display-only: <reason>` / `// driver-branch-ok: <reason>`).",
        );
      }
    });
  }
}

if (failures.length > 0) {
  console.error(`check-repo FAILED (${failures.length} issue${failures.length === 1 ? "" : "s"}):\n`);
  for (const f of failures) {
    console.error(`  [${f.rule}] ${f.loc}`);
    console.error(`    Problem: ${f.detail}`);
    console.error(`    Fix:     ${f.fix}\n`);
  }
  process.exit(1);
}

console.log("✓ check-repo passed (16 structural checks, 0 violations)");
