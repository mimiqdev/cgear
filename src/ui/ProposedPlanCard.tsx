import type { Accessor } from "nsh";
import { cleanup, computed, effect, Scroll, signal, Text, View } from "nsh";
import { Dialog, Input } from "nsh/base";
import {
  Alert,
  AlertDescription,
  AlertTitle,
  Badge,
  Card,
  CardContent,
  Collapsible,
  CollapsibleContent,
  Field,
  FieldDescription,
  FieldLabel,
  Separator,
  Spinner,
  toast,
} from "nsh-shadcn";

import type { FileContent, FileWriteRequest, FileWriteResult } from "../contracts";
import type { ThemeStyle } from "../runtime";
import { activeThemeStyle, cgearChamferFrameStyles } from "./cgearTheme";
import { UiIconButton, UiIcon, HoverCollapsibleTrigger } from "./icons";
import { describeError, formatBytes } from "./logic";
import type { HtmlPreviewRequest } from "./markdownExtensionsLogic";
import { TimelineMarkdown, type CopyTextFn } from "./MarkdownExtensions";
import { UiBadge, UiButton } from "./primitives";
import {
  buildCollapsedProposedPlanPreviewMarkdown,
  buildProposedPlanMarkdownFilename,
  canCollapseProposedPlan,
  normalizePlanMarkdownForExport,
  proposedPlanStatusMeta,
  proposedPlanTitle,
  stripDisplayedPlanMarkdown,
  validatePlanSavePath,
  type ProposedPlanStatus,
} from "./proposedPlan";

export interface PlanSaveConflictState {
  readonly path: string;
  readonly sha256: string;
  readonly diskContent: string | null;
  readonly sizeBytes?: number;
  readonly binary?: boolean;
  readonly reason: "exists" | "changed";
}

export interface ProposedPlanCardProps {
  planMarkdown: string;
  status?: ProposedPlanStatus;
  streaming?: boolean;
  closed?: boolean;
  compact?: boolean;
  testIdPrefix?: string;
  workspaceRoot?: string | null;
  citationJumpKey?: string | null;
  onLinkPress?: (url: string) => void;
  onOpenHtmlPreview?: (request: HtmlPreviewRequest) => void;
  onCopyText?: CopyTextFn;
  onQuotePlan?: (planMarkdown: string) => void;
  onReadFile?: (path: string) => Promise<FileContent>;
  onWriteFile?: (request: FileWriteRequest) => Promise<FileWriteResult>;
  onSaveDialogOpenChange?: (open: boolean) => void;
  /** Optional explicit theme style (defaults to mirrored app theme style). */
  themeStyle?: Accessor<ThemeStyle>;
}

const MAX_CONFLICT_PREVIEW_CHARS = 1_200;

const SHADCN_INPUT_CLASS =
  "h-8 w-full min-w-0 rounded-md border border-input bg-transparent px-2.5 py-1 font-mono text-xs text-foreground shadow-xs outline-none transition placeholder:text-muted-foreground focus-visible:border-ring focus-visible:ring-[3px] focus-visible:ring-ring/50 disabled:opacity-50 dark:bg-input/30";

function formatConflictPreview(content: string | null, binary?: boolean): string {
  if (binary === true) return "[Binary file — contents hidden]";
  if (content === null) return "";
  if (content.length === 0) return "[Empty file]";
  if (content.length <= MAX_CONFLICT_PREVIEW_CHARS) return content;
  return `${content.slice(0, MAX_CONFLICT_PREVIEW_CHARS)}\n… (truncated)`;
}

export function ProposedPlanCard(props: ProposedPlanCardProps) {
  const expanded = signal(false);
  const saveDialogOpen = signal(false);
  const savePath = signal("");
  const lastSavedPath = signal<string | null>(null);
  const saving = signal(false);
  const saveError = signal<string | null>(null);
  const saveConflict = signal<PlanSaveConflictState | null>(null);
  const copied = signal(false);

  let copyResetTimer: ReturnType<typeof setTimeout> | null = null;
  let copyGeneration = 0;
  let lastJumpKey: string | null = null;
  let disposed = false;

  const prefix = computed(() => props.testIdPrefix ?? "proposed-plan");
  const effectiveStatus = computed<ProposedPlanStatus>(() => {
    if (props.status !== undefined) return props.status;
    return props.streaming === true || props.closed === false ? "draft" : "active";
  });
  const statusMeta = computed(() => proposedPlanStatusMeta(effectiveStatus()));
  const isStreaming = computed(() => props.streaming === true);
  const isClosed = computed(() => props.closed !== false);
  const title = computed(() => proposedPlanTitle(props.planMarkdown) ?? "Proposed plan");
  const canCollapse = computed(() => canCollapseProposedPlan(props.planMarkdown));
  const isCollapsed = computed(() => canCollapse() && !expanded());
  const displayedBody = computed(() => stripDisplayedPlanMarkdown(props.planMarkdown));
  const collapsedPreview = computed(() =>
    canCollapse() ? buildCollapsedProposedPlanPreviewMarkdown(props.planMarkdown) : "",
  );
  const exportMarkdown = computed(() => normalizePlanMarkdownForExport(props.planMarkdown));
  const defaultFilename = computed(() => buildProposedPlanMarkdownFilename(props.planMarkdown));
  const canSaveToWorkspace = computed(
    () =>
      props.onReadFile !== undefined &&
      props.onWriteFile !== undefined &&
      !isStreaming() &&
      isClosed() &&
      props.planMarkdown.trim().length > 0,
  );
  const saveDisabledReason = computed(() => {
    if (props.onReadFile === undefined || props.onWriteFile === undefined) {
      return "Workspace write API is unavailable in this view.";
    }
    if (isStreaming() || !isClosed()) {
      return "Wait for the plan to finish streaming before saving.";
    }
    if (props.planMarkdown.trim().length === 0) {
      return "Plan content is empty.";
    }
    return null;
  });

  const clearCopyTimer = () => {
    if (copyResetTimer !== null) {
      clearTimeout(copyResetTimer);
      copyResetTimer = null;
    }
  };

  cleanup(() => {
    disposed = true;
    copyGeneration += 1;
    clearCopyTimer();
    if (saveDialogOpen()) {
      props.onSaveDialogOpenChange?.(false);
    }
  });

  // Auto-expand once per new A39 citation jump targeting this plan message;
  // do not reopen if the user later collapses it manually.
  effect(() => {
    const key = props.citationJumpKey ?? null;
    if (key !== lastJumpKey) {
      lastJumpKey = key;
      if (key !== null) expanded.set(true);
    }
  });

  const setDialogOpen = (open: boolean) => {
    if (saveDialogOpen() === open) return;
    saveDialogOpen.set(open);
    props.onSaveDialogOpenChange?.(open);
  };

  const copyPlan = () => {
    clearCopyTimer();
    copied.set(false);
    const generation = ++copyGeneration;
    const write = props.onCopyText?.(exportMarkdown()) ?? null;
    if (write === null) return;
    void write.then(
      (ok) => {
        if (disposed || generation !== copyGeneration) return;
        if (ok === false) {
          toast.error("Failed to copy plan");
          return;
        }
        clearCopyTimer();
        copied.set(true);
        toast.success("Plan copied");
        copyResetTimer = setTimeout(() => {
          copyResetTimer = null;
          if (!disposed) copied.set(false);
        }, 1600);
      },
      () => undefined,
    );
  };

  const openSaveDialog = () => {
    if (!canSaveToWorkspace()) return;
    saveError.set(null);
    saveConflict.set(null);
    if (savePath().trim() === "") {
      savePath.set(lastSavedPath() ?? defaultFilename());
    }
    setDialogOpen(true);
  };

  const closeSaveDialog = () => {
    if (saving()) return;
    saveError.set(null);
    saveConflict.set(null);
    setDialogOpen(false);
  };

  const handleSave = async () => {
    const onReadFile = props.onReadFile;
    const onWriteFile = props.onWriteFile;
    if (saving() || onReadFile === undefined || onWriteFile === undefined || !canSaveToWorkspace()) {
      return;
    }

    const validation = validatePlanSavePath(savePath());
    if (!validation.valid) {
      saveError.set(validation.error);
      saveConflict.set(null);
      return;
    }

    const targetPath = validation.normalizedPath;
    const contents = exportMarkdown();
    saving.set(true);
    saveError.set(null);
    saveConflict.set(null);

    try {
      const existing = await onReadFile(targetPath);
      if (disposed) return;
      if (existing.exists !== false) {
        saveConflict.set({
          path: existing.path,
          sha256: existing.sha256,
          diskContent: existing.binary || existing.truncated ? null : existing.content,
          sizeBytes: existing.sizeBytes,
          binary: existing.binary,
          reason: "exists",
        });
        return;
      }

      // Only the explicit confirmation below may replace an existing file.
      const result = await onWriteFile({
        path: targetPath,
        content: contents,
        createOnly: true,
      });
      if (disposed) return;
      if (result.conflict) {
        saveConflict.set({
          path: result.path,
          sha256: result.sha256,
          diskContent: result.diskContent ?? null,
          reason: "changed",
        });
        return;
      }
      lastSavedPath.set(result.path);
      toast.success(`Saved plan to ${result.path}`);
      setDialogOpen(false);
    } catch (err) {
      if (!disposed) saveError.set(describeError(err));
    } finally {
      if (!disposed) saving.set(false);
    }
  };

  const confirmOverwrite = async () => {
    const onWriteFile = props.onWriteFile;
    const currentConflict = saveConflict();
    if (saving() || onWriteFile === undefined || currentConflict?.diskContent == null || !canSaveToWorkspace()) {
      return;
    }
    const contents = exportMarkdown();
    saving.set(true);
    saveError.set(null);
    try {
      // Always guard overwrite with the exact sha256 the user just confirmed.
      const result = await onWriteFile({
        path: currentConflict.path,
        content: contents,
        ifRevisions: [currentConflict.sha256],
      });
      if (disposed) return;
      if (result.conflict) {
        saveConflict.set({
          path: result.path,
          sha256: result.sha256,
          diskContent: result.diskContent ?? null,
          reason: "changed",
        });
        return;
      }
      saveConflict.set(null);
      lastSavedPath.set(result.path);
      toast.success(`Overwrote ${result.path}`);
      setDialogOpen(false);
    } catch (err) {
      if (!disposed) saveError.set(describeError(err));
    } finally {
      if (!disposed) saving.set(false);
    }
  };

  const effectiveThemeStyle = () => props.themeStyle?.() ?? activeThemeStyle();
  const isCGear = () => effectiveThemeStyle() === "cgear";

  return (
    <Card
      testID={`${prefix()}-card`}
      style={cgearChamferFrameStyles(effectiveThemeStyle(), 8).outer}
      class={
        isCGear()
          ? "my-1 gap-0 overflow-hidden rounded-none border border-border/80 bg-card/70 py-0 shadow-none"
          : "my-1 gap-0 overflow-hidden rounded-xl border border-border/80 bg-card/70 py-0 shadow-xs"
      }
    >
      <View class="flex-row flex-wrap items-center justify-between gap-2 bg-muted/25 px-3 py-2">
        <View class="min-w-0 flex-1 flex-row items-center gap-1.5">
          <UiBadge label="Plan" tone="accent" testID={`${prefix()}-badge`} />
          <UiBadge
            label={statusMeta().label}
            tone={statusMeta().tone}
            testID={`${prefix()}-status`}
          />
          <If when={isStreaming()}>
            <Badge
              variant="outline"
              label="Streaming"
              testID={`${prefix()}-streaming`}
              class="gap-1 border-sky-500/25 bg-sky-500/12 px-1.5 py-0.5 text-[11px] font-medium leading-none text-sky-700 dark:border-sky-400/30 dark:text-sky-300"
            >
              <Spinner class="size-2.5 text-sky-700 dark:text-sky-300" />
            </Badge>
          </If>
          <Text
            testID={`${prefix()}-title`}
            class="min-w-0 flex-1 truncate text-xs font-semibold text-foreground select-text"
          >
            {title()}
          </Text>
        </View>
        <View class="shrink-0 flex-row items-center gap-1">
          <UiIconButton
            icon={copied() ? "check" : "copy"}
            size="xs"
            accessibilityLabel={copied() ? "Plan copied" : "Copy plan"}
            onPress={copyPlan}
            testID={`${prefix()}-copy`}
          />
          <If when={props.onQuotePlan !== undefined && props.planMarkdown.trim().length > 0}>
            <UiIconButton
              icon="quote"
              size="xs"
              accessibilityLabel="Quote plan"
              onPress={() => props.onQuotePlan?.(exportMarkdown())}
              testID={`${prefix()}-quote`}
            />
          </If>
          <If when={props.onReadFile !== undefined && props.onWriteFile !== undefined}>
            <UiButton
              size="xs"
              variant="secondary"
              label="Save"
              accessibilityLabel={saveDisabledReason() ?? "Save plan to workspace"}
              disabled={!canSaveToWorkspace()}
              onPress={openSaveDialog}
              testID={`${prefix()}-save`}
            />
          </If>
        </View>
      </View>

      <Separator />

      <CardContent class="gap-2 px-3 py-2.5">
        <If when={props.planMarkdown.trim().length === 0}>
          <Text
            testID={`${prefix()}-empty`}
            class="text-xs italic text-muted-foreground"
          >
            {isStreaming() ? "Drafting plan…" : "No plan content provided."}
          </Text>
        </If>

        <If when={props.planMarkdown.trim().length > 0 && !canCollapse()}>
          <View testID={`${prefix()}-body`}>
            <TimelineMarkdown
              markdown={displayedBody() !== "" ? displayedBody() : props.planMarkdown}
              streaming={isStreaming()}
              compact={props.compact}
              onLinkPress={props.onLinkPress ?? (() => undefined)}
              onOpenHtmlPreview={props.onOpenHtmlPreview}
              onCopyText={props.onCopyText}
            />
          </View>
        </If>

        <If when={props.planMarkdown.trim().length > 0 && canCollapse()}>
          <Collapsible
            open={expanded()}
            onOpenChange={({ open }) => expanded.set(open)}
            class="gap-2"
          >
            <If when={isCollapsed()}>
              <View testID={`${prefix()}-collapsed-body`}>
                <TimelineMarkdown
                  markdown={collapsedPreview()}
                  streaming={false}
                  compact={props.compact}
                  onLinkPress={props.onLinkPress ?? (() => undefined)}
                  onOpenHtmlPreview={props.onOpenHtmlPreview}
                  onCopyText={props.onCopyText}
                />
              </View>
            </If>
            <CollapsibleContent>
              <View testID={`${prefix()}-body`}>
                <TimelineMarkdown
                  markdown={displayedBody() !== "" ? displayedBody() : props.planMarkdown}
                  streaming={isStreaming()}
                  compact={props.compact}
                  onLinkPress={props.onLinkPress ?? (() => undefined)}
                  onOpenHtmlPreview={props.onOpenHtmlPreview}
                  onCopyText={props.onCopyText}
                />
              </View>
            </CollapsibleContent>
            <View class="flex-row justify-center pt-0.5">
              <HoverCollapsibleTrigger
                variant="outline"
                size="xs"
                accessibilityLabel={expanded() ? "Collapse plan" : "Expand plan"}
                testID={`${prefix()}-toggle`}
                class="h-6 px-2.5 text-xs"
              >
                <UiIcon
                  name={expanded() ? "chevronUp" : "chevronDown"}
                  class="size-3 shrink-0 text-current"
                />
                <Text>{expanded() ? "Collapse plan" : "Expand plan"}</Text>
              </HoverCollapsibleTrigger>
            </View>
          </Collapsible>
        </If>

        <If when={lastSavedPath() !== null}>
          <Alert
            variant="default"
            testID={`${prefix()}-saved-banner`}
            class="flex flex-row items-center gap-1.5 border-emerald-500/25 bg-emerald-500/10 px-2.5 py-1.5"
          >
            <UiIcon name="checkCircle" class="size-4 shrink-0 text-current" />
            <AlertDescription
              description={`Saved to ${lastSavedPath()}`}
              class="min-w-0 flex-1 truncate font-mono text-xs text-emerald-800 dark:text-emerald-200"
            />
          </Alert>
        </If>
      </CardContent>

      <Dialog
        open={saveDialogOpen()}
        animation="fade"
        role="dialog"
        accessibilityLabel="Save plan to workspace"
        closeOnEscape={!saving()}
        closeOnBackdropPress={!saving()}
        onOpenChange={({ open }) => {
          if (!open) closeSaveDialog();
        }}
        backdropClass="bg-black/60"
        testID={`${prefix()}-save-dialog`}
        class="m-auto w-full max-w-xl overflow-hidden rounded-xl border border-border/80 bg-popover text-popover-foreground shadow-2xl"
      >
        <View class="gap-3 p-4">
          <View class="flex-row items-start justify-between gap-2">
            <View class="min-w-0 flex-1 gap-0.5">
              <Text class="text-sm font-semibold text-foreground">Save plan to workspace</Text>
              <Text class="truncate font-mono text-xs text-muted-foreground">
                {props.workspaceRoot !== null &&
                props.workspaceRoot !== undefined &&
                props.workspaceRoot !== ""
                  ? `Relative to ${props.workspaceRoot}`
                  : "Enter a path relative to the thread workspace root"}
              </Text>
            </View>
            <UiIconButton
              icon="x"
              size="sm"
              accessibilityLabel="Close save plan dialog"
              disabled={saving()}
              onPress={closeSaveDialog}
              testID={`${prefix()}-save-close`}
            />
          </View>

          <Separator />

          <Field class="gap-1.5">
            <FieldLabel label="Workspace path" class="text-xs font-medium text-foreground" />
            <Input
              value={savePath()}
              onChange={({ value }) => {
                savePath.set(value);
                if (saveError() !== null) saveError.set(null);
                if (saveConflict() !== null) saveConflict.set(null);
              }}
              onSubmit={() => {
                if (saveConflict() === null) void handleSave();
              }}
              placeholder={defaultFilename()}
              autoCapitalize="none"
              autoCorrect={false}
              disabled={saving()}
              submitBehavior="submit"
              testID={`${prefix()}-save-path-input`}
              class={SHADCN_INPUT_CLASS}
            />
            <FieldDescription
              label="Markdown export will be written relative to the workspace root."
              class="text-xs text-muted-foreground"
            />
          </Field>

          <If when={saveError() !== null}>
            <Alert
              variant="destructive"
              testID={`${prefix()}-save-error`}
              class="grid-cols-[1rem_1fr] gap-x-3"
            >
              <UiIcon name="alertCircle" class="size-4 shrink-0 translate-y-0.5 text-current" />
              <AlertDescription description={saveError() ?? ""} class="text-xs" />
            </Alert>
          </If>

          <If when={saveConflict()}>
            {(conflict) => (
              <Alert
                variant="default"
                testID={`${prefix()}-save-conflict`}
                class="grid-cols-[1rem_1fr] gap-x-3 gap-2 border-amber-500/35 bg-amber-500/10 p-3"
              >
                <UiIcon name="alertTriangle" class="size-4 shrink-0 translate-y-0.5 text-current" />
                <AlertTitle
                  title={
                    conflict().diskContent === null
                      ? "Cannot review current file"
                      : conflict().reason === "changed"
                        ? "File changed on disk"
                        : "File already exists"
                  }
                  class="text-xs font-semibold text-amber-900 dark:text-amber-200"
                />
                <AlertDescription
                  description={
                    conflict().diskContent === null
                      ? "Choose another path or reopen Save."
                      : conflict().reason === "changed"
                        ? `${conflict().path} changed on disk. Review before overwriting.`
                        : `${conflict().path} already exists. Confirm to overwrite it.`
                  }
                  class="text-xs text-amber-900/90 dark:text-amber-200/90"
                />
                <View class="mt-2 gap-1.5">
                  <Text class="font-mono text-[11px] text-muted-foreground">
                    {conflict().sizeBytes !== undefined
                      ? `Current size: ${formatBytes(conflict().sizeBytes ?? 0)} · sha256 ${conflict().sha256.slice(0, 12)}`
                      : `sha256 ${conflict().sha256.slice(0, 12)}`}
                  </Text>
                  <If
                    when={
                      conflict().binary === true || conflict().diskContent !== null
                    }
                  >
                    <Scroll
                      class="max-h-40 rounded-md border border-border/60 bg-background/80 p-2"
                      style={{ height: 112 }}
                    >
                      <Text
                        testID={`${prefix()}-save-conflict-preview`}
                        class="font-mono text-xs leading-relaxed text-foreground select-text"
                      >
                        {formatConflictPreview(conflict().diskContent, conflict().binary)}
                      </Text>
                    </Scroll>
                  </If>
                </View>
              </Alert>
            )}
          </If>

          <Separator />

          <View class="flex-row items-center justify-end gap-2">
            <UiButton
              variant="secondary"
              size="sm"
              label="Cancel"
              disabled={saving()}
              onPress={closeSaveDialog}
              testID={`${prefix()}-save-cancel`}
            />
            <If when={saveConflict() !== null}>
              <UiButton
                size="sm"
                variant="danger"
                label={saving() ? "Overwriting…" : "Overwrite file"}
                disabled={saving() || saveConflict()?.diskContent == null}
                busy={saving()}
                onPress={() => void confirmOverwrite()}
                testID={`${prefix()}-save-overwrite`}
                leading={saving() ? <Spinner class="size-3" /> : undefined}
              />
            </If>
            <If when={saveConflict() === null}>
              <UiButton
                size="sm"
                variant="primary"
                label={saving() ? "Saving…" : "Save"}
                disabled={saving() || !canSaveToWorkspace()}
                busy={saving()}
                onPress={() => void handleSave()}
                testID={`${prefix()}-save-submit`}
                leading={saving() ? <Spinner class="size-3" /> : undefined}
              />
            </If>
          </View>
        </View>
      </Dialog>
    </Card>
  );
}
