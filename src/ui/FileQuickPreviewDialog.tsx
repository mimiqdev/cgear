// Centered Quick-Look file preview dialog for file links in chat.
// Upstream reference: /tmp/t3code @ 739704f1
// - apps/web/src/components/files/FileBreadcrumbs.tsx
// - apps/web/src/components/files/ReadOnlySourcePreview.tsx

import {
  Clipboard,
  cleanup,
  computed,
  effect,
  signal,
  Text,
  untracked,
  View,
  type JSX,
} from "nsh";
import {
  Dialog,
  Editor,
  type EditorRef,
  type EditorSelection,
} from "nsh/base";
import {
  Alert,
  AlertDescription,
  Badge,
  Button,
  Empty,
  EmptyContent,
  EmptyDescription,
  EmptyHeader,
  EmptyMedia,
  EmptyTitle,
  Spinner,
  toast,
} from "nsh-shadcn";

import type { FileContent } from "../contracts";
import { UiIcon, UiIconButton, HoverButton } from "./icons";
import { describeError } from "./logic";
import { UiTooltip } from "./primitives";

export interface FileQuickPreviewTarget {
  readonly path: string;
  readonly line?: number;
  readonly endLine?: number;
  readonly column?: number;
}

export interface FileQuickPreviewDialogProps {
  target: FileQuickPreviewTarget | null;
  workspaceRoot?: string | null;
  projectTitle?: string | null;
  readFile: (path: string) => Promise<FileContent>;
  needsBoundProject?: boolean;
  onOpenTopicOverview?: () => void;
  onClose: () => void;
  onOpenInPanel?: (path: string, line?: number) => void;
  onQuoteFile?: (quote: {
    path: string;
    startLine: number;
    endLine: number;
    text: string;
  }) => void;
}

interface BreadcrumbSegments {
  readonly parents: string[];
  readonly fileName: string;
}

function normalizePath(raw: string): string {
  return raw.replace(/\\/g, "/");
}

function buildBreadcrumbs(
  rawPath: string,
  workspaceRoot?: string | null,
  projectTitle?: string | null,
): BreadcrumbSegments {
  const normalizedPath = normalizePath(rawPath);
  const trimmedRoot = workspaceRoot ? normalizePath(workspaceRoot).replace(/\/+$/, "") : "";
  let relative = normalizedPath;
  let insideRoot = false;

  if (trimmedRoot !== "") {
    if (normalizedPath === trimmedRoot) {
      relative = "";
      insideRoot = true;
    } else if (normalizedPath.startsWith(`${trimmedRoot}/`)) {
      relative = normalizedPath.slice(trimmedRoot.length + 1);
      insideRoot = true;
    }
  }

  const pathSegments = relative.split("/").filter((segment) => segment !== "");
  const title = projectTitle?.trim() ?? "";
  const segments =
    insideRoot && title !== "" ? [title, ...pathSegments] : pathSegments;

  if (segments.length === 0) {
    return { parents: [], fileName: normalizedPath };
  }
  return {
    parents: segments.slice(0, -1),
    fileName: segments[segments.length - 1]!,
  };
}

function formatLineBadge(target: FileQuickPreviewTarget | null): string | null {
  if (target === null || target.line === undefined || !Number.isFinite(target.line)) {
    return null;
  }
  const start = Math.max(1, Math.trunc(target.line));
  if (target.endLine !== undefined && Number.isFinite(target.endLine)) {
    const end = Math.trunc(target.endLine);
    if (end > start) return `L${start}-L${end}`;
  }
  return `L${start}`;
}

function formatCopyTargetPath(target: FileQuickPreviewTarget): string {
  if (target.line !== undefined && Number.isFinite(target.line)) {
    return `${target.path}:${Math.max(1, Math.trunc(target.line))}`;
  }
  return target.path;
}

function resolveQuoteLineRange(
  selections: readonly EditorSelection[],
  target: FileQuickPreviewTarget,
  totalLines: number,
): { startLine: number; endLine: number } {
  const primary = selections[selections.length - 1];
  if (primary !== undefined) {
    const a = primary.anchor;
    const b = primary.head;
    const hasRange = a.line !== b.line || a.column !== b.column;
    if (hasRange) {
      const forward = a.line < b.line || (a.line === b.line && a.column <= b.column);
      const startPos = forward ? a : b;
      const endPos = forward ? b : a;
      const startLine = Math.max(1, Math.min(totalLines, startPos.line + 1));
      let endLine = Math.max(startLine, Math.min(totalLines, endPos.line + 1));
      if (endLine > startLine && endPos.column === 0) {
        endLine -= 1;
      }
      return { startLine, endLine };
    }
  }

  if (target.line !== undefined && Number.isFinite(target.line)) {
    const startLine = Math.max(1, Math.min(totalLines, Math.trunc(target.line)));
    const endLine =
      target.endLine !== undefined && Number.isFinite(target.endLine)
        ? Math.max(startLine, Math.min(totalLines, Math.trunc(target.endLine)))
        : startLine;
    return { startLine, endLine };
  }

  return { startLine: 1, endLine: Math.min(20, totalLines) };
}

export function FileQuickPreviewDialog(props: FileQuickPreviewDialogProps): JSX.Element {
  const content = signal<FileContent | null>(null);
  const loading = signal(false);
  const error = signal<string | null>(null);
  const wrapLines = signal(false);
  const selection = signal<EditorSelection[]>([]);
  const reloadTick = signal(0);

  let requestGen = 0;
  let loadedKey = "";
  let revealTimer: ReturnType<typeof setTimeout> | null = null;
  let editorRef: EditorRef | null = null;

  const clearRevealTimer = () => {
    if (revealTimer !== null) {
      clearTimeout(revealTimer);
      revealTimer = null;
    }
  };

  const scheduleReveal = (
    file: FileContent,
    target: FileQuickPreviewTarget,
    mine: number,
  ) => {
    clearRevealTimer();
    if (file.binary || target.line === undefined || !Number.isFinite(target.line)) {
      return;
    }
    const reqLine = Math.trunc(target.line);
    const reqEndLine =
      target.endLine !== undefined && Number.isFinite(target.endLine)
        ? Math.trunc(target.endLine)
        : undefined;
    const reqColumn =
      target.column !== undefined && Number.isFinite(target.column)
        ? Math.trunc(target.column)
        : undefined;

    revealTimer = setTimeout(() => {
      revealTimer = null;
      if (mine !== requestGen || editorRef === null) return;
      const lines = file.content.split("\n");
      const totalLines = Math.max(1, lines.length);
      const startLine = Math.max(0, Math.min(totalLines - 1, reqLine - 1));
      const endLine =
        reqEndLine !== undefined
          ? Math.max(startLine, Math.min(totalLines - 1, reqEndLine - 1))
          : startLine;
      const startLineLen = (lines[startLine] ?? "").length;
      const endLineLen = (lines[endLine] ?? "").length;
      const startCol =
        reqColumn !== undefined ? Math.max(0, Math.min(startLineLen, reqColumn - 1)) : 0;

      editorRef.setSelections([
        {
          anchor: { line: startLine, column: 0 },
          head: { line: endLine, column: endLineLen },
        },
      ]);
      editorRef.revealPosition({ line: startLine, column: startCol }, true);
    }, 20);
  };

  cleanup(() => {
    requestGen += 1;
    clearRevealTimer();
    editorRef = null;
  });

  const needsBoundProject = computed(() => props.needsBoundProject === true);
  const canOpenInPanel = computed(
    () => props.onOpenInPanel !== undefined && !needsBoundProject(),
  );

  effect(() => {
    const target = props.target;
    const tick = reloadTick();
    const unbound = needsBoundProject();
    if (target === null || unbound) {
      requestGen += 1;
      loadedKey = "";
      clearRevealTimer();
      loading.set(false);
      error.set(null);
      content.set(null);
      selection.set([]);
      return;
    }

    const nextKey = `${target.path}\0${tick}`;
    const existing = untracked(() => content());
    const existingErr = untracked(() => error());
    if (loadedKey === nextKey && existing !== null && existingErr === null) {
      const mine = requestGen;
      scheduleReveal(existing, target, mine);
      return;
    }

    const mine = ++requestGen;
    loadedKey = "";
    clearRevealTimer();
    selection.set([]);
    loading.set(true);
    error.set(null);
    content.set(null);

    const loadPath = target.path;
    void untracked(() => props.readFile(loadPath))
      .then((file) => {
        if (mine !== requestGen) return;
        if (!file.exists) {
          error.set("File not found.");
          loading.set(false);
          return;
        }
        loadedKey = nextKey;
        content.set(file);
        loading.set(false);
        scheduleReveal(file, target, mine);
      })
      .catch((err) => {
        if (mine !== requestGen) return;
        error.set(describeError(err));
        loading.set(false);
      });
  });

  const breadcrumbs = computed<BreadcrumbSegments>(() => {
    const target = props.target;
    if (target === null) return { parents: [], fileName: "" };
    return buildBreadcrumbs(target.path, props.workspaceRoot, props.projectTitle);
  });

  const lineBadge = computed(() => formatLineBadge(props.target));

  const canQuote = computed(
    () =>
      !needsBoundProject() &&
      props.onQuoteFile !== undefined &&
      !loading() &&
      error() === null &&
      content() !== null &&
      content()?.binary !== true,
  );

  const openInPanel = () => {
    const onOpen = props.onOpenInPanel;
    const target = props.target;
    if (onOpen === undefined) return;
    props.onClose();
    if (target) onOpen(target.path, target.line);
  };

  const handleCopyPath = async () => {
    const target = props.target;
    if (target === null) return;
    try {
      await Clipboard.writeText(formatCopyTargetPath(target));
      toast.success("Path copied");
    } catch {
      toast.error("Could not copy path");
    }
  };

  const handleQuote = () => {
    const target = props.target;
    const file = content();
    if (target === null || file === null || file.binary || !props.onQuoteFile) return;
    const lines = file.content.split("\n");
    const totalLines = Math.max(1, lines.length);
    const { startLine, endLine } = resolveQuoteLineRange(selection(), target, totalLines);
    const text = lines.slice(startLine - 1, endLine).join("\n");
    props.onQuoteFile({
      path: target.path,
      startLine,
      endLine,
      text,
    });
    toast.success("Quoted to composer");
    props.onClose();
  };

  const handleRetry = () => {
    reloadTick.update((n) => n + 1);
  };

  return (
    <Dialog
      open={props.target !== null}
      animation="fade"
      role="dialog"
      closeOnEscape
      closeOnBackdropPress
      autoFocus
      accessibilityLabel="File preview"
      onCancel={props.onClose}
      onOpenChange={({ open }) => {
        if (!open) props.onClose();
      }}
      backdropClass="bg-black/60"
      backdropTestID="file-quick-preview-backdrop"
      testID="file-quick-preview-dialog"
      class="m-auto w-full max-w-[920px] flex-col overflow-hidden rounded-xl border border-border bg-background shadow-2xl"
    >
      <View class="flex-col" style={{ height: 640 }}>
        {/* Top utility bar */}
        <View class="h-9 shrink-0 flex-row items-center justify-end gap-1 border-b border-border/50 bg-muted/20 px-3">
          <If when={canOpenInPanel()}>
            <HoverButton
              variant="ghost"
              size="xs"
              accessibilityLabel="Open file in panel"
              testID="file-quick-preview-open-panel"
              onPress={openInPanel}
              class="h-6 flex-row items-center gap-1.5 px-2 text-xs text-muted-foreground hover:text-foreground"
            >
              <UiIcon name="panelRight" class="size-3.5 shrink-0 tint-muted-foreground" />
              <Text class="text-xs font-medium text-muted-foreground">Open in panel</Text>
            </HoverButton>
          </If>
          <UiIconButton
            icon="x"
            size="xs"
            accessibilityLabel="Close file preview"
            testID="file-quick-preview-close"
            onPress={props.onClose}
          />
        </View>

        {/* Breadcrumb & action toolbar */}
        <View class="h-10 shrink-0 flex-row items-center justify-between gap-2 border-b border-border/60 px-3.5">
          <View class="min-w-0 flex-1 flex-row items-center gap-1">
            <Each of={breadcrumbs().parents} key={(seg, idx) => `${idx}:${seg}`}>
              {(segment) => (
                <View class="shrink-0 flex-row items-center gap-1">
                  <Text class="text-xs text-muted-foreground">{segment()}</Text>
                  <Text class="text-xs text-muted-foreground/60">›</Text>
                </View>
              )}
            </Each>
            <Text
              testID="file-quick-preview-filename"
              class="min-w-0 truncate text-xs font-medium text-foreground"
            >
              {breadcrumbs().fileName}
            </Text>
            <If when={lineBadge() !== null}>
              <Badge
                variant="outline"
                label={lineBadge()!}
                testID="file-quick-preview-line-badge"
                class="ml-1 shrink-0 px-1.5 py-0 font-mono text-[10px] tabular-nums"
              />
            </If>
            <If when={content()?.truncated === true}>
              <Badge
                variant="outline"
                label="Truncated"
                testID="file-quick-preview-truncated-badge"
                class="ml-1 shrink-0 px-1.5 py-0 text-[10px]"
              />
            </If>
          </View>

          <View class="shrink-0 flex-row items-center gap-1">
            <UiTooltip
              text={wrapLines() ? "Disable wrap" : "Wrap lines"}
              side="bottom"
              trigger={
                <UiIconButton
                  icon="wrapText"
                  size="xs"
                  active={wrapLines()}
                  accessibilityLabel={wrapLines() ? "Disable line wrapping" : "Wrap lines"}
                  testID="file-quick-preview-wrap"
                  onPress={() => wrapLines.update((current) => !current)}
                />
              }
            />
            <UiTooltip
              text="Copy path"
              side="bottom"
              align={canQuote() ? "center" : "end"}
              trigger={
                <UiIconButton
                  icon="copy"
                  size="xs"
                  accessibilityLabel="Copy file path"
                  testID="file-quick-preview-copy-path"
                  onPress={() => void handleCopyPath()}
                />
              }
            />
            <If when={canQuote()}>
              <UiTooltip
                text="Quote to composer"
                side="bottom"
                align="end"
                trigger={
                  <UiIconButton
                    icon="quote"
                    size="xs"
                    accessibilityLabel="Quote file to composer"
                    testID="file-quick-preview-quote"
                    onPress={handleQuote}
                  />
                }
              />
            </If>
          </View>
        </View>

        {/* Preview body */}
        <View class="flex-1 min-h-0 flex-col bg-background">
          <If when={needsBoundProject()}>
            <View
              testID="file-quick-preview-topic-unbound-empty"
              class="flex-1 min-h-0 items-center justify-center p-6"
            >
              <Empty class="max-w-sm">
                <EmptyHeader>
                  <EmptyMedia variant="icon">
                    <UiIcon name="folder" class="size-5 tint-muted-foreground" />
                  </EmptyMedia>
                  <EmptyTitle title="Bind a project to this Topic" />
                  <EmptyDescription description="Bind a project to this Topic to preview files." />
                </EmptyHeader>
                <If when={props.onOpenTopicOverview !== undefined}>
                  <EmptyContent>
                    <Button
                      size="sm"
                      variant="secondary"
                      label="Open Overview"
                      testID="file-quick-preview-topic-unbound-open-overview"
                      class="h-7 px-3 text-xs"
                      onPress={() => {
                        props.onClose();
                        props.onOpenTopicOverview?.();
                      }}
                    />
                  </EmptyContent>
                </If>
              </Empty>
            </View>
          </If>

          <If when={!needsBoundProject() && loading()}>
            <View
              testID="file-quick-preview-loading"
              class="flex-1 min-h-0 flex-row items-center justify-center gap-2 p-6"
            >
              <Spinner class="size-4 text-muted-foreground" />
              <Text class="text-xs text-muted-foreground">Loading file…</Text>
            </View>
          </If>

          <If when={!needsBoundProject() && !loading() && error() !== null}>
            <View
              testID="file-quick-preview-error"
              class="flex-1 min-h-0 items-center justify-center p-6"
            >
              <View class="w-full max-w-md flex-col gap-3">
                <Alert variant="destructive" class="grid-cols-[1rem_1fr] gap-x-3">
                  <UiIcon name="alertCircle" class="size-4 shrink-0 translate-y-0.5 text-current" />
                  <AlertDescription description={error() ?? "Could not load file."} class="text-xs" />
                </Alert>
                <View class="flex-row items-center justify-end gap-2">
                  <If when={canOpenInPanel()}>
                    <Button
                      variant="outline"
                      size="xs"
                      label="Open in panel"
                      testID="file-quick-preview-error-open-panel"
                      onPress={openInPanel}
                    />
                  </If>
                  <Button
                    variant="default"
                    size="xs"
                    label="Retry"
                    testID="file-quick-preview-retry"
                    onPress={handleRetry}
                  />
                </View>
              </View>
            </View>
          </If>

          <If when={!needsBoundProject() && !loading() && error() === null && content()?.binary === true}>
            <View
              testID="file-quick-preview-binary"
              class="flex-1 min-h-0 items-center justify-center p-6"
            >
              <Empty class="max-w-sm">
                <EmptyHeader>
                  <EmptyMedia variant="icon">
                    <UiIcon name="file" class="size-5 tint-muted-foreground" />
                  </EmptyMedia>
                  <EmptyTitle title="Binary file" />
                  <EmptyDescription description="This file cannot be previewed as text." />
                </EmptyHeader>
                <If when={canOpenInPanel()}>
                  <Button
                    variant="outline"
                    size="sm"
                    label="Open in panel"
                    testID="file-quick-preview-binary-open-panel"
                    onPress={openInPanel}
                  />
                </If>
              </Empty>
            </View>
          </If>

          <If when={!needsBoundProject() && !loading() && error() === null && content() !== null && content()?.binary !== true}>
            <Editor
              ref={(el) => {
                editorRef = el;
              }}
              value={content()?.content ?? ""}
              language={props.target?.path ?? null}
              readOnly
              lineNumbers
              folding
              activeLine
              indentGuides
              softWrap={wrapLines()}
              fontSize={12}
              lineHeight={20}
              onSelectionChange={(ev) => selection.set(ev.selections)}
              accessibilityLabel={`File preview: ${props.target?.path ?? ""}`}
              testID="file-quick-preview-editor"
              class="flex-1 min-h-0 w-full"
            />
          </If>
        </View>
      </View>
    </Dialog>
  );
}
