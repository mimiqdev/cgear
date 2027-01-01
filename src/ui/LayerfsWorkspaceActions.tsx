import { computed, effect, signal, Text, View } from "nsh";
import { Input as BaseInput } from "nsh/base";
import { Alert, AlertDescription, AlertTitle, Badge, Spinner, toast } from "nsh-shadcn";

import type { EnvironmentId, ThreadId, WorkspaceBinding } from "../contracts";
import type { ClientRegistry } from "../runtime";
import { UiIcon } from "./icons";
import {
  classifyLayerfsMountError,
  defaultExportBranchName,
  formatLayerfsWorkspaceSummary,
  isLayerfsExportBranchConflictError,
  isLayerfsWorkspace,
  layerfsMountErrorBannerMeta,
  shortLayerfsCommit,
} from "./layerfsWorkspaceLogic";
import { describeError } from "./logic";
import { UiButton, UiTooltip } from "./primitives";

export type LayerfsWorkspaceRegistry = Pick<
  ClientRegistry,
  "remountThreadWorkspace" | "exportThreadLayerfsGitBranch"
>;

export interface LayerfsWorkspaceBadgeProps {
  workspace: WorkspaceBinding | null | undefined;
  label?: string;
  testID?: string;
}

export function LayerfsWorkspaceBadge(props: LayerfsWorkspaceBadgeProps) {
  const summary = computed(() => formatLayerfsWorkspaceSummary(props.workspace));
  const badgeText = computed(() => props.label ?? "LayerFS");
  return (
    <If when={summary()}>
      {(info) => (
        <UiTooltip
          text={info().summaryLabel}
          side="top"
          trigger={
            <View class="shrink-0">
              <Badge
                variant="outline"
                testID={props.testID ?? "layerfs-workspace-badge"}
                class="gap-1 border-sky-500/35 bg-sky-500/10 px-1.5 py-0 text-[10px] font-medium text-sky-700 dark:border-sky-400/30 dark:text-sky-300"
              >
                <UiIcon name="hardDrive" class="size-2.5 shrink-0 tint-sky-700 dark:tint-sky-300" />
                <Text class="text-[10px] font-medium text-sky-700 dark:text-sky-300">
                  {badgeText()}
                </Text>
              </Badge>
            </View>
          }
        />
      )}
    </If>
  );
}

export interface LayerfsMountErrorBannerProps {
  error: unknown;
  registry?: Pick<ClientRegistry, "remountThreadWorkspace">;
  environmentId?: EnvironmentId | null;
  threadId?: ThreadId | null;
  testID?: string;
  onRemounted?: (workspace: WorkspaceBinding) => void;
}

export function LayerfsMountErrorBanner(props: LayerfsMountErrorBannerProps) {
  const errorKind = computed(() => classifyLayerfsMountError(props.error));
  const meta = computed(() => {
    const kind = errorKind();
    return kind !== null ? layerfsMountErrorBannerMeta(kind) : null;
  });
  const detailMessage = computed(() => {
    const raw = props.error;
    if (typeof raw === "string") return raw;
    if (raw === null || raw === undefined) return "";
    return describeError(raw);
  });

  const remounting = signal(false);
  const remountError = signal<string | null>(null);

  let contextGen = 0;
  let lastContextKey: string | null = null;
  const isStale = (envId: EnvironmentId, tid: ThreadId, gen: number) =>
    gen !== contextGen || props.environmentId !== envId || props.threadId !== tid;

  effect(() => {
    const envId = props.environmentId ?? null;
    const tid = props.threadId ?? null;
    const key = `${envId ?? ""}\0${tid ?? ""}`;
    if (key !== lastContextKey) {
      lastContextKey = key;
      const gen = ++contextGen;
      queueMicrotask(() => {
        if (gen !== contextGen) return;
        remounting.set(false);
        remountError.set(null);
      });
    }
  });

  const canRemount = computed(
    () =>
      meta()?.canRemount === true &&
      props.registry !== undefined &&
      props.environmentId !== undefined &&
      props.environmentId !== null &&
      props.threadId !== undefined &&
      props.threadId !== null,
  );

  const handleRemount = async () => {
    const registry = props.registry;
    const envId = props.environmentId;
    const tid = props.threadId;
    if (!registry || !envId || !tid || remounting()) return;
    const gen = contextGen;
    remounting.set(true);
    remountError.set(null);
    try {
      const result = await registry.remountThreadWorkspace(envId, tid);
      if (isStale(envId, tid, gen)) return;
      toast.success("LayerFS workspace remounted");
      props.onRemounted?.(result.workspace);
    } catch (error) {
      if (isStale(envId, tid, gen)) return;
      const msg = describeError(error);
      remountError.set(msg);
      toast.error(`Remount failed: ${msg}`);
    } finally {
      if (!isStale(envId, tid, gen)) {
        remounting.set(false);
      }
    }
  };

  return (
    <If when={meta()}>
      {(info) => (
        <Alert
          variant="destructive"
          testID={props.testID ?? "layerfs-mount-error-banner"}
          class="flex mb-3 flex-row items-start justify-between gap-3 border-red-500/30 bg-red-500/10 px-3 py-2"
        >
          <UiIcon
            name="alertTriangle"
            class="mt-0.5 size-4 shrink-0 tint-red-700 dark:tint-red-300"
          />
          <View class="min-w-0 flex-1 gap-1">
            <AlertTitle
              title={info().title}
              class="text-xs font-medium text-red-900 dark:text-red-100"
            />
            <AlertDescription
              description={detailMessage() || info().guidance}
              class="text-xs text-red-800 dark:text-red-200 select-text"
            />
            <Text class="text-[11px] text-red-800/90 dark:text-red-200/90">
              {info().guidance}
            </Text>
            <If when={remountError() !== null}>
              <Text class="text-[11px] font-medium text-red-900 dark:text-red-100">
                {`Remount failed: ${remountError()}`}
              </Text>
            </If>
          </View>
          <If when={canRemount()}>
            <UiButton
              size="xs"
              variant="secondary"
              label={remounting() ? "Remounting…" : "Remount"}
              disabled={remounting()}
              leading={
                remounting() ? (
                  <Spinner class="size-3" />
                ) : (
                  <UiIcon name="refresh" class="size-3 shrink-0 tint-foreground" />
                )
              }
              onPress={() => void handleRemount()}
              testID="layerfs-mount-error-remount"
            />
          </If>
        </Alert>
      )}
    </If>
  );
}

export interface LayerfsWorkspaceActionsProps {
  workspace: WorkspaceBinding | null | undefined;
  registry: LayerfsWorkspaceRegistry;
  environmentId: EnvironmentId | null;
  threadId: ThreadId | null;
  compact?: boolean;
  hideBadge?: boolean;
  onRemounted?: (workspace: WorkspaceBinding) => void;
}

export function LayerfsWorkspaceActions(props: LayerfsWorkspaceActionsProps) {
  const summary = computed(() => formatLayerfsWorkspaceSummary(props.workspace));
  const remounting = signal(false);
  const exporting = signal(false);
  const exportPromptOpen = signal(false);
  const exportBranchDraft = signal("");
  const feedback = signal<{ kind: "success" | "error"; message: string } | null>(null);

  let contextGen = 0;
  let lastContextKey: string | null = null;
  const isStale = (envId: EnvironmentId, tid: ThreadId, gen: number) =>
    gen !== contextGen || props.environmentId !== envId || props.threadId !== tid;

  effect(() => {
    const envId = props.environmentId;
    const tid = props.threadId;
    const key = `${envId ?? ""}\0${tid ?? ""}`;
    if (key !== lastContextKey) {
      lastContextKey = key;
      const gen = ++contextGen;
      queueMicrotask(() => {
        if (gen !== contextGen) return;
        remounting.set(false);
        exporting.set(false);
        exportPromptOpen.set(false);
        exportBranchDraft.set("");
        feedback.set(null);
      });
    }
  });

  const canAct = computed(
    () =>
      isLayerfsWorkspace(props.workspace) &&
      props.environmentId !== null &&
      props.threadId !== null,
  );

  const handleRemount = async () => {
    const envId = props.environmentId;
    const tid = props.threadId;
    if (!envId || !tid || remounting()) return;
    const gen = contextGen;
    remounting.set(true);
    feedback.set(null);
    try {
      const result = await props.registry.remountThreadWorkspace(envId, tid);
      if (isStale(envId, tid, gen)) return;
      const shortSha = shortLayerfsCommit(result.workspace.layerfs?.lastCommitId);
      const message = shortSha
        ? `Remounted LayerFS workspace (@${shortSha}).`
        : "Remounted LayerFS workspace.";
      feedback.set({ kind: "success", message });
      toast.success(message);
      props.onRemounted?.(result.workspace);
    } catch (error) {
      if (isStale(envId, tid, gen)) return;
      const msg = describeError(error);
      feedback.set({ kind: "error", message: msg });
      toast.error(`Remount failed: ${msg}`);
    } finally {
      if (!isStale(envId, tid, gen)) {
        remounting.set(false);
      }
    }
  };

  const handleExport = async (targetBranch?: string) => {
    const envId = props.environmentId;
    const tid = props.threadId;
    if (!envId || !tid || exporting()) return;
    const gen = contextGen;
    const trimmed = targetBranch?.trim() ?? "";
    exporting.set(true);
    feedback.set(null);
    try {
      const result = await props.registry.exportThreadLayerfsGitBranch(
        envId,
        tid,
        trimmed !== "" ? { targetBranch: trimmed } : {},
      );
      if (isStale(envId, tid, gen)) return;
      const shortSha = shortLayerfsCommit(result.headSha) ?? result.headSha;
      const message = `Exported to Git branch ${result.branch} (${shortSha}).`;
      feedback.set({ kind: "success", message });
      exportPromptOpen.set(false);
      toast.success(message);
    } catch (error) {
      if (isStale(envId, tid, gen)) return;
      const msg = describeError(error);
      if (isLayerfsExportBranchConflictError(error)) {
        exportBranchDraft.set(trimmed || defaultExportBranchName(props.workspace));
        exportPromptOpen.set(true);
      }
      feedback.set({ kind: "error", message: msg });
      toast.error(`Export failed: ${msg}`);
    } finally {
      if (!isStale(envId, tid, gen)) {
        exporting.set(false);
      }
    }
  };

  const triggerExportClick = () => {
    const defaultBranch = defaultExportBranchName(props.workspace);
    if (defaultBranch !== "") {
      void handleExport(defaultBranch);
      return;
    }
    exportBranchDraft.set("");
    exportPromptOpen.set(true);
  };

  return (
    <If when={summary()}>
      {(info) => (
        <View
          class="gap-1.5 rounded-md border border-sky-500/20 bg-sky-500/5 px-2 py-1.5"
          testID="layerfs-workspace-actions"
        >
          <View class="flex-row flex-wrap items-center justify-between gap-1.5">
            <If when={!props.hideBadge}>
              <LayerfsWorkspaceBadge workspace={props.workspace} />
            </If>
            <If when={info().shortCommit !== null}>
              <Text
                class="font-mono text-[11px] text-muted-foreground select-text"
                testID="layerfs-workspace-commit"
              >
                {`@${info().shortCommit}`}
              </Text>
            </If>
          </View>

          <If when={!props.compact}>
            <View class="gap-0.5">
              <If when={info().branch !== null}>
                <View class="flex-row items-center gap-1.5">
                  <Text class="shrink-0 text-[11px] text-muted-foreground">Branch</Text>
                  <Text
                    class="min-w-0 flex-1 truncate font-mono text-[11px] text-foreground select-text"
                    testID="layerfs-workspace-branch"
                  >
                    {info().branch}
                  </Text>
                </View>
              </If>
              <If when={info().parentBranch !== null}>
                <View class="flex-row items-center gap-1.5">
                  <Text class="shrink-0 text-[11px] text-muted-foreground">Parent</Text>
                  <Text
                    class="min-w-0 flex-1 truncate font-mono text-[11px] text-muted-foreground select-text"
                    testID="layerfs-workspace-parent-branch"
                  >
                    {info().parentBranch}
                  </Text>
                </View>
              </If>
            </View>
          </If>

          <If when={canAct()}>
            <View class="flex-row flex-wrap items-center gap-1.5">
              <UiButton
                size="xs"
                variant="secondary"
                label={remounting() ? "Remounting…" : "Remount"}
                disabled={remounting() || exporting()}
                leading={
                  remounting() ? (
                    <Spinner class="size-3" />
                  ) : (
                    <UiIcon name="refresh" class="size-3 shrink-0 tint-foreground" />
                  )
                }
                onPress={() => void handleRemount()}
                testID="layerfs-action-remount"
              />
              <UiButton
                size="xs"
                variant="secondary"
                label={exporting() ? "Exporting…" : "Export Git Branch"}
                disabled={exporting() || remounting()}
                leading={
                  exporting() ? (
                    <Spinner class="size-3" />
                  ) : (
                    <UiIcon name="gitBranch" class="size-3 shrink-0 tint-foreground" />
                  )
                }
                onPress={triggerExportClick}
                testID="layerfs-action-export-git"
              />
            </View>
          </If>

          <If when={exportPromptOpen()}>
            <View class="flex-row items-center gap-1.5 pt-0.5" testID="layerfs-export-prompt">
              <BaseInput
                value={exportBranchDraft()}
                onChange={({ value }) => exportBranchDraft.set(value)}
                onSubmit={() => {
                  if (exportBranchDraft().trim() !== "") {
                    void handleExport(exportBranchDraft());
                  }
                }}
                placeholder="target branch name"
                autoCapitalize="none"
                autoCorrect={false}
                testID="layerfs-export-branch-input"
                class="h-6 min-w-0 flex-1 rounded-md border border-input bg-background px-2 font-mono text-[11px] text-foreground outline-none focus-visible:border-ring"
              />
              <UiButton
                size="xs"
                variant="primary"
                label="Export"
                disabled={exporting() || exportBranchDraft().trim() === ""}
                onPress={() => void handleExport(exportBranchDraft())}
                testID="layerfs-export-branch-confirm"
              />
              <UiButton
                size="xs"
                variant="ghost"
                label="Cancel"
                onPress={() => exportPromptOpen.set(false)}
                testID="layerfs-export-branch-cancel"
              />
            </View>
          </If>

          <If when={feedback() !== null}>
            <Text
              testID="layerfs-workspace-feedback"
              class="text-[11px]"
              classList={{
                "text-emerald-700 dark:text-emerald-300": feedback()?.kind === "success",
                "text-destructive": feedback()?.kind === "error",
              }}
            >
              {feedback()?.message}
            </Text>
          </If>
        </View>
      )}
    </If>
  );
}
