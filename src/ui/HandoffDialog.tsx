import { cleanup, computed, effect, Scroll, signal, Text, View } from "nsh";
import {
  Alert,
  AlertDescription,
  Badge,
  Button,
  Card,
  CardContent,
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
  Field,
  FieldLabel,
  Input,
  Separator,
  Spinner,
  toast,
} from "nsh-shadcn";

import type {
  PeerLinkRecord,
  ProjectShell,
  ThreadHandoffMode,
  ThreadHandoffRecord,
} from "../contracts";
import {
  isAuthHttpError,
  RpcHttpError,
  type ClientRegistry,
  type HandoffPreviewResponse,
} from "../runtime";
import {
  MAX_HANDOFF_BUNDLE_BYTES,
  describeError,
  formatBytes,
  handoffModeLabel,
  handoffStatusMeta,
  shortCommit,
} from "./logic";
import { HoverButton, UiIcon } from "./icons";

function statusBadgeStyle(tone: ReturnType<typeof handoffStatusMeta>["tone"]): {
  variant: "default" | "secondary" | "destructive" | "outline";
  class?: string;
} {
  if (tone === "success") {
    return {
      variant: "outline",
      class:
        "border-emerald-500/30 bg-emerald-500/10 text-emerald-700 dark:text-emerald-300",
    };
  }
  if (tone === "danger") return { variant: "destructive" };
  if (tone === "warning") {
    return {
      variant: "outline",
      class:
        "border-amber-500/30 bg-amber-500/10 text-amber-800 dark:text-amber-300",
    };
  }
  if (tone === "info" || tone === "accent") {
    return {
      variant: "outline",
      class: "border-sky-500/30 bg-sky-500/10 text-sky-700 dark:text-sky-300",
    };
  }
  return { variant: "secondary" };
}

export interface HandoffDialogProps {
  registry: ClientRegistry;
  open: boolean;
  onOpenChange: (open: boolean) => void;
}

function isCancellableHandoffStatus(status: ThreadHandoffRecord["status"]): boolean {
  return status === "offered" || status === "transferring";
}

function formatAdoptHandoffError(error: unknown): string {
  const detail = describeError(error);
  const needsPermissionNote =
    isAuthHttpError(error) && !/full[- ]access/i.test(detail);
  const suffix = needsPermissionNote ? " (full-access permission required)" : "";
  return `Could not make it a normal thread: ${detail}${suffix}`;
}

function hasHandoffError(record: ThreadHandoffRecord): boolean {
  return typeof record.error === "string" && record.error.trim() !== "";
}

function isUnknownHandoffResult(
  record: ThreadHandoffRecord | null | undefined,
): record is ThreadHandoffRecord {
  return (
    record !== null &&
    record !== undefined &&
    record.status === "released" &&
    hasHandoffError(record)
  );
}

function httpStatusOf(error: unknown): number | null {
  if (error instanceof RpcHttpError) return error.status;
  if (typeof error === "object" && error !== null && "status" in error) {
    const status = (error as { status?: unknown }).status;
    return typeof status === "number" ? status : null;
  }
  return null;
}

export function HandoffDialog(props: HandoffDialogProps) {
  const store = computed(() => props.registry.activeStore());
  const environmentId = computed(() => props.registry.activeEnvironmentId());
  const threadId = computed(() => props.registry.activeThreadId());
  const activeThread = computed(() => {
    const id = threadId();
    if (id === null) return null;
    const currentStore = store();
    if (currentStore === null) return null;
    const detail = currentStore.activeThreadDetail();
    if (detail !== null && detail.thread.id === id) return detail.thread;
    return currentStore.threads().find((thread) => thread.id === id) ?? null;
  });
  const pendingRequests = computed(() => {
    const currentStore = store();
    const id = threadId();
    if (currentStore === null || id === null) return [];
    const detail = currentStore.activeThreadDetail();
    if (detail !== null && detail.thread.id === id) return detail.pendingRequests;
    return currentStore.getThreadDetail(id)?.pendingRequests ?? [];
  });

  const links = computed(() =>
    (store()?.peerLinks() ?? []).filter((link) => link.revokedAt === undefined),
  );
  const linkId = signal<string | null>(null);
  const targetProjectId = signal("");
  const preview = signal<{ key: string; response: HandoffPreviewResponse } | null>(null);
  const mode = signal<ThreadHandoffMode>("conversation-only");
  const localRecord = signal<{
    environmentId: string;
    threadId: string;
    record: ThreadHandoffRecord;
  } | null>(null);

  const linksLoading = signal(false);
  const linksError = signal<string | null>(null);
  const previewLoading = signal(false);
  const previewError = signal<string | null>(null);
  const actionError = signal<string | null>(null);
  const actionBusy = signal<"start" | "cancel" | "adopt" | "retry" | null>(null);
  const adoptConfirming = signal(false);
  const adoptError = signal<string | null>(null);
  const adoptSuccess = signal(false);

  let dialogEpoch = 0;
  let linksGeneration = 0;
  let previewGeneration = 0;
  let actionToken = 0;
  let lastOpenScope = "";

  cleanup(() => {
    dialogEpoch += 1;
    linksGeneration += 1;
    previewGeneration += 1;
    actionToken += 1;
  });

  const activeEnvironment = computed(() => {
    const envId = environmentId();
    if (envId === null) return null;
    return props.registry.environments().find((env) => env.environmentId === envId) ?? null;
  });
  const linkOrigin = computed(() => activeThread()?.linkOrigin ?? null);
  const isOriginFenced = computed(() => linkOrigin()?.fenced === true);
  const originLabel = computed(() => {
    const origin = linkOrigin();
    if (origin === null) return "";
    const matched = (store()?.peerLinks() ?? []).find((link) => link.id === origin.linkId);
    if (matched !== undefined && matched.peerName.trim() !== "") return matched.peerName;
    return origin.sourceEnvironmentId;
  });
  const canAdoptOrigin = computed(() => activeEnvironment()?.maxRuntimeMode === "full-access");

  const previewScopeKey = computed(() => {
    const env = environmentId();
    const tid = threadId();
    const link = linkId();
    const project = targetProjectId().trim();
    if (env === null || tid === null || link === null || project === "") return null;
    return JSON.stringify([env, tid, link, project]);
  });
  const activePreview = computed(() => {
    const current = preview();
    if (current === null) return null;
    return current.key === previewScopeKey() ? current.response : null;
  });

  const currentHandoff = computed<ThreadHandoffRecord | null>(() => {
    const local = localRecord();
    const remote = activeThread()?.handoff ?? null;
    const currentEnvironmentId = environmentId();
    const currentThreadId = threadId();
    const localRecordValue =
      local !== null &&
      local.environmentId === currentEnvironmentId &&
      local.threadId === currentThreadId
        ? local.record
        : null;
    if (localRecordValue === null) return remote;
    if (remote === null) return localRecordValue;
    return remote.updatedAt >= localRecordValue.updatedAt ? remote : localRecordValue;
  });
  const currentStatus = computed(() => currentHandoff()?.status ?? null);
  const canOffer = computed(() => {
    if (isOriginFenced()) return false;
    const status = currentStatus();
    return (
      status === null ||
      status === "adopted" ||
      status === "cancelled" ||
      status === "failed"
    );
  });
  const pendingApprovalCount = computed(() => {
    const thread = activeThread();
    return Math.max(thread?.pendingRequestCount ?? 0, pendingRequests().length);
  });
  const threadRunning = computed(() => {
    const thread = activeThread();
    if (thread === null) return false;
    return (
      thread.status === "running" ||
      thread.status === "waiting_approval" ||
      thread.activeRunId !== null
    );
  });
  const bundleEstimate = computed(() => activePreview()?.source?.bundleBytesEstimate ?? null);
  const multiRepo = computed(
    () =>
      activePreview()?.source === null ||
      (activeThread()?.workspace?.repositories?.length ?? 0) > 0,
  );
  const bundleTooLarge = computed(() => {
    const estimate = bundleEstimate();
    return estimate !== null && estimate > MAX_HANDOFF_BUNDLE_BYTES;
  });
  const bundleEstimateLabel = computed(() => {
    const estimate = bundleEstimate();
    return estimate === null ? "Not reported" : formatBytes(estimate);
  });
  const retryTargetLink = computed<PeerLinkRecord | null>(() => {
    const record = currentHandoff();
    if (!isUnknownHandoffResult(record)) return null;
    const matches = links().filter(
      (link) => link.peerEnvironmentId === record.targetEnvironmentId,
    );
    return matches.length === 1 ? matches[0] ?? null : null;
  });
  const retryBlocker = computed<string | null>(() => {
    const record = currentHandoff();
    if (!isUnknownHandoffResult(record)) return null;
    if (isOriginFenced()) {
      return "This thread arrived over a limited link. Make it a normal thread before handing it off again.";
    }
    if (record.targetProjectId === undefined || record.targetProjectId.trim() === "") {
      return "The target project for this handoff is missing, so it cannot be retried.";
    }
    const matches = links().filter(
      (link) => link.peerEnvironmentId === record.targetEnvironmentId,
    );
    if (matches.length === 0) {
      return `No active peer link targets ${record.targetEnvironmentId}. Restore the original link to retry this handoff.`;
    }
    if (matches.length > 1) {
      return `Multiple active peer links target ${record.targetEnvironmentId}. Keep only the original link to retry this handoff.`;
    }
    return null;
  });
  const startBlocker = computed<string | null>(() => {
    const thread = activeThread();
    if (thread === null) return "No active thread.";
    if (isOriginFenced()) {
      return "This thread arrived over a limited link. Make it a normal thread before handing it off again.";
    }
    if (thread.status === "running" || thread.activeRunId !== null) {
      return "Wait for the running turn to finish before handing off.";
    }
    if (thread.status === "waiting_approval" || pendingApprovalCount() > 0) {
      return "Resolve pending approvals before handing off.";
    }
    if (!canOffer()) {
      return "This thread already has an active or completed handoff.";
    }
    if (linkId() === null) return "Choose a target peer link.";
    if (targetProjectId().trim() === "") {
      return "Enter the target project ID on the peer host.";
    }
    if (activePreview() === null) {
      return "Preview the handoff to inspect the source workspace before starting.";
    }
    if (mode() === "with-workspace" && multiRepo()) {
      return "Multiple repository checkouts cannot be transferred in one Git bundle.";
    }
    if (mode() === "with-workspace" && bundleTooLarge()) {
      return "Estimated workspace bundle exceeds the 50 MiB handoff limit.";
    }
    return null;
  });

  const clearPreview = () => {
    previewGeneration += 1;
    preview.set(null);
    previewError.set(null);
    previewLoading.set(false);
  };

  const resetScopeState = () => {
    dialogEpoch += 1;
    linksGeneration += 1;
    previewGeneration += 1;
    actionToken += 1;
    linkId.set(null);
    targetProjectId.set("");
    preview.set(null);
    mode.set("conversation-only");
    localRecord.set(null);
    linksLoading.set(false);
    linksError.set(null);
    previewLoading.set(false);
    previewError.set(null);
    actionError.set(null);
    actionBusy.set(null);
    adoptConfirming.set(false);
    adoptError.set(null);
    adoptSuccess.set(false);
  };

  const loadLinks = async (env: string) => {
    const epoch = dialogEpoch;
    const mine = ++linksGeneration;
    linksLoading.set(true);
    linksError.set(null);
    try {
      await props.registry.refreshPeerLinks(env);
    } catch (fetchError) {
      if (
        mine !== linksGeneration ||
        epoch !== dialogEpoch ||
        !props.open ||
        environmentId() !== env
      ) {
        return;
      }
      linksError.set(describeError(fetchError));
    } finally {
      if (
        mine === linksGeneration &&
        epoch === dialogEpoch &&
        props.open &&
        environmentId() === env
      ) {
        linksLoading.set(false);
      }
    }
  };

  effect(() => {
    const open = props.open;
    const env = environmentId();
    const tid = threadId();
    if (!open) {
      if (lastOpenScope !== "") {
        lastOpenScope = "";
        resetScopeState();
      }
      return;
    }
    const key = `${env ?? ""}:${tid ?? ""}`;
    if (key !== lastOpenScope) {
      lastOpenScope = key;
      resetScopeState();
    }
    if (env !== null) void loadLinks(env);
  });

  effect(() => {
    if (!isOriginFenced()) {
      adoptConfirming.set(false);
      adoptError.set(null);
    }
  });

  effect(() => {
    if (!props.open) return;
    const current = linkId();
    const available = links();
    if (available.length === 0) {
      if (current !== null) {
        linkId.set(null);
        clearPreview();
        actionError.set(null);
      }
      return;
    }
    if (current === null || !available.some((link) => link.id === current)) {
      linkId.set(available[0]?.id ?? null);
      clearPreview();
      actionError.set(null);
    }
  });

  const selectLink = (id: string) => {
    if (linkId() === id) return;
    linkId.set(id);
    clearPreview();
    actionError.set(null);
  };

  const updateTargetProject = (value: string) => {
    if (targetProjectId() === value) return;
    targetProjectId.set(value);
    clearPreview();
    actionError.set(null);
  };

  const runPreview = async () => {
    if (actionBusy() !== null || previewLoading()) return;
    const env = environmentId();
    const tid = threadId();
    const link = linkId();
    const project = targetProjectId().trim();
    if (env === null || tid === null) return;
    if (link === null) {
      clearPreview();
      previewError.set("Choose a target peer link.");
      return;
    }
    if (project === "") {
      clearPreview();
      previewError.set("Enter the target project ID on the peer host.");
      return;
    }
    const key = JSON.stringify([env, tid, link, project]);
    const epoch = dialogEpoch;
    const mine = ++previewGeneration;
    previewLoading.set(true);
    previewError.set(null);
    actionError.set(null);
    try {
      const response = await props.registry.previewHandoff(env, tid, {
        linkId: link,
        targetProjectId: project,
      });
      if (
        mine !== previewGeneration ||
        epoch !== dialogEpoch ||
        !props.open ||
        environmentId() !== env ||
        threadId() !== tid ||
        previewScopeKey() !== key
      ) {
        return;
      }
      preview.set({ key, response });
    } catch (fetchError) {
      if (
        mine !== previewGeneration ||
        epoch !== dialogEpoch ||
        !props.open ||
        environmentId() !== env ||
        threadId() !== tid ||
        previewScopeKey() !== key
      ) {
        return;
      }
      preview.set(null);
      previewError.set(describeError(fetchError));
    } finally {
      if (
        mine === previewGeneration &&
        epoch === dialogEpoch &&
        props.open &&
        environmentId() === env &&
        threadId() === tid
      ) {
        previewLoading.set(false);
      }
    }
  };

  const chooseTargetProject = (project: ProjectShell) => {
    updateTargetProject(project.id);
    void runPreview();
  };

  const localThreadHasUnknownResult = (env: string, tid: string): boolean => {
    const connection = props.registry.getConnection(env);
    if (connection === null) return false;
    const thread =
      connection.store.getThreadDetail(tid)?.thread ??
      connection.store.threads().find((entry) => entry.id === tid);
    return isUnknownHandoffResult(thread?.handoff);
  };

  const refreshThreadAfterUnknownStart = async (
    env: string,
    tid: string,
    epoch: number,
    token: number,
  ): Promise<boolean> => {
    const connection = props.registry.getConnection(env);
    if (connection === null) return false;
    if (localThreadHasUnknownResult(env, tid)) return true;
    const isCurrent = () =>
      props.open &&
      epoch === dialogEpoch &&
      token === actionToken &&
      environmentId() === env &&
      threadId() === tid &&
      props.registry.getConnection(env) === connection;
    if (!isCurrent()) return false;
    try {
      const updatedThread = await props.registry.fetchThreadShell(env, tid);
      if (!isCurrent()) return false;
      connection.store.reconcileThreadShell(updatedThread);
      return localThreadHasUnknownResult(env, tid);
    } catch {
      return false;
    }
  };

  const reconcileThreadHandoff = (
    env: string,
    tid: string,
    record: ThreadHandoffRecord,
  ) => {
    const store = props.registry.getConnection(env)?.store;
    if (store === undefined) return;
    const thread =
      store.getThreadDetail(tid)?.thread ??
      store.threads().find((entry) => entry.id === tid);
    if (thread === undefined) return;
    store.reconcileThreadShell({ ...thread, handoff: record });
  };

  const start = async () => {
    if (actionBusy() !== null) return;
    const env = environmentId();
    const tid = threadId();
    const link = linkId();
    const project = targetProjectId().trim();
    const requestMode = mode();
    if (env === null || tid === null) return;
    const blocker = startBlocker();
    if (blocker !== null) {
      actionError.set(blocker);
      return;
    }
    if (link === null) return;
    const formKey = JSON.stringify([link, project, requestMode]);
    const epoch = dialogEpoch;
    const token = ++actionToken;
    actionBusy.set("start");
    actionError.set(null);
    adoptSuccess.set(false);
    try {
      const record = await props.registry.startHandoff(env, tid, {
        linkId: link,
        targetProjectId: project,
        mode: requestMode,
      });
      if (token !== actionToken || epoch !== dialogEpoch || !props.open) return;
      if (environmentId() !== env || threadId() !== tid) return;
      localRecord.set({ environmentId: env, threadId: tid, record });
      toast.success("Thread handoff started.");
    } catch (handoffError) {
      if (token !== actionToken || epoch !== dialogEpoch || !props.open) return;
      if (environmentId() !== env || threadId() !== tid) return;
      if (JSON.stringify([linkId(), targetProjectId().trim(), mode()]) !== formKey) return;
      actionError.set(describeError(handoffError));
      if (httpStatusOf(handoffError) === 502) {
        const refreshed = await refreshThreadAfterUnknownStart(env, tid, epoch, token);
        if (token !== actionToken || epoch !== dialogEpoch || !props.open) return;
        if (environmentId() !== env || threadId() !== tid) return;
        if (refreshed) actionError.set(null);
      }
    } finally {
      if (
        token === actionToken &&
        epoch === dialogEpoch &&
        props.open &&
        environmentId() === env &&
        threadId() === tid
      ) {
        actionBusy.set(null);
      }
    }
  };

  const retry = async () => {
    if (actionBusy() !== null) return;
    const env = environmentId();
    const tid = threadId();
    const record = currentHandoff();
    if (env === null || tid === null || !isUnknownHandoffResult(record)) return;
    if (retryBlocker() !== null) return;
    const link = retryTargetLink();
    const targetProject = record.targetProjectId;
    if (
      link === null ||
      targetProject === undefined ||
      targetProject.trim() === ""
    ) {
      return;
    }
    const requestMode = record.mode;
    const epoch = dialogEpoch;
    const token = ++actionToken;
    actionBusy.set("retry");
    actionError.set(null);
    adoptSuccess.set(false);
    try {
      const updated = await props.registry.startHandoff(env, tid, {
        linkId: link.id,
        targetProjectId: targetProject,
        mode: requestMode,
      });
      if (token !== actionToken || epoch !== dialogEpoch || !props.open) return;
      if (environmentId() !== env || threadId() !== tid) return;
      const current = currentHandoff();
      if (
        current === null ||
        current.id !== record.id ||
        current.targetEnvironmentId !== record.targetEnvironmentId ||
        current.targetProjectId !== record.targetProjectId ||
        current.mode !== record.mode
      ) {
        return;
      }
      if (
        updated.id !== record.id || updated.threadId !== tid ||
        updated.sourceEnvironmentId !== record.sourceEnvironmentId ||
        updated.targetEnvironmentId !== record.targetEnvironmentId ||
        updated.targetProjectId !== record.targetProjectId ||
        updated.mode !== record.mode || updated.status !== "released"
      ) {
        throw new Error("Retry returned a different handoff. Refresh the thread before retrying.");
      }
      localRecord.set({ environmentId: env, threadId: tid, record: updated });
      reconcileThreadHandoff(env, tid, updated);
      actionError.set(null);
    } catch (retryError) {
      if (token !== actionToken || epoch !== dialogEpoch || !props.open) return;
      if (environmentId() !== env || threadId() !== tid) return;
      const current = currentHandoff();
      if (current === null || current.id !== record.id) return;
      if (!isUnknownHandoffResult(current)) return;
      actionError.set(describeError(retryError));
    } finally {
      if (
        token === actionToken &&
        epoch === dialogEpoch &&
        props.open &&
        environmentId() === env &&
        threadId() === tid
      ) {
        actionBusy.set(null);
      }
    }
  };

  const confirmAdopt = async () => {
    if (actionBusy() !== null || !adoptConfirming() || !canAdoptOrigin()) return;
    const env = environmentId();
    const tid = threadId();
    const origin = linkOrigin();
    if (env === null || tid === null || origin === null || !origin.fenced) return;
    const epoch = dialogEpoch;
    const token = ++actionToken;
    actionBusy.set("adopt");
    adoptError.set(null);
    adoptSuccess.set(false);
    try {
      await props.registry.adoptHandoff(env, tid, origin.linkId);
      if (token !== actionToken || epoch !== dialogEpoch || !props.open) return;
      if (environmentId() !== env || threadId() !== tid) return;
      const currentOrigin = linkOrigin();
      if (currentOrigin === null || currentOrigin.linkId !== origin.linkId) return;
      adoptConfirming.set(false);
      adoptSuccess.set(true);
      toast.success("Thread is now a normal thread.");
    } catch (err) {
      if (token !== actionToken || epoch !== dialogEpoch || !props.open) return;
      if (environmentId() !== env || threadId() !== tid) return;
      const currentOrigin = linkOrigin();
      if (
        currentOrigin === null ||
        currentOrigin.linkId !== origin.linkId ||
        !isOriginFenced()
      ) {
        return;
      }
      adoptError.set(formatAdoptHandoffError(err));
    } finally {
      if (
        token === actionToken &&
        epoch === dialogEpoch &&
        props.open &&
        environmentId() === env &&
        threadId() === tid
      ) {
        actionBusy.set(null);
      }
    }
  };

  const cancel = async () => {
    if (actionBusy() !== null) return;
    const env = environmentId();
    const tid = threadId();
    const record = currentHandoff();
    if (env === null || tid === null || record === null) return;
    if (!isCancellableHandoffStatus(record.status)) return;
    const epoch = dialogEpoch;
    const token = ++actionToken;
    actionBusy.set("cancel");
    actionError.set(null);
    try {
      const next = await props.registry.cancelHandoff(env, tid, record.id);
      if (token !== actionToken || epoch !== dialogEpoch || !props.open) return;
      if (environmentId() !== env || threadId() !== tid) return;
      const current = currentHandoff();
      if (current !== null && current.id !== record.id) return;
      localRecord.set({ environmentId: env, threadId: tid, record: next });
      toast.success("Thread handoff cancelled.");
    } catch (cancelError) {
      if (token !== actionToken || epoch !== dialogEpoch || !props.open) return;
      if (environmentId() !== env || threadId() !== tid) return;
      const current = currentHandoff();
      if (current !== null && current.id !== record.id) return;
      actionError.set(describeError(cancelError));
    } finally {
      if (
        token === actionToken &&
        epoch === dialogEpoch &&
        props.open &&
        environmentId() === env &&
        threadId() === tid
      ) {
        actionBusy.set(null);
      }
    }
  };

  return (
    <Dialog
      open={props.open}
      onOpenChange={({ open }) => props.onOpenChange(open)}
    >
      <DialogContent
        showCloseButton={false}
        testID="handoff-dialog"
        class="sm:max-w-2xl p-0 gap-0 overflow-hidden bg-card text-card-foreground"
      >
        <View class="relative p-6 pb-4">
          <DialogHeader class="pr-8">
            <DialogTitle text="Handoff thread" />
            <DialogDescription text="Move execution of this thread to another paired environment. The source copy stays intact until released." />
          </DialogHeader>
          <HoverButton
            variant="ghost"
            size="icon-sm"
            accessibilityLabel="Close handoff dialog"
            onPress={() => props.onOpenChange(false)}
            testID="handoff-close"
            class="absolute top-4 right-4 text-muted-foreground hover:text-foreground"
          ><UiIcon name="x" class="size-3.5 shrink-0 text-current" /></HoverButton>
        </View>

        <Separator />

        <Scroll style={{ maxHeight: 560 }} contentClass="gap-4 p-6">
          <If when={activeThread() !== null}>
            <Text class="text-xs text-muted-foreground">
              {`Thread: ${activeThread()?.title ?? ""}`}
            </Text>
          </If>

          <If when={activeThread() === null}>
            <Text class="text-sm text-muted-foreground">
              Select a thread before starting a handoff.
            </Text>
          </If>

          <If when={activeThread() !== null && isOriginFenced()}>
            <Card
              testID="handoff-fenced-banner"
              class="border-amber-500/40 bg-amber-500/10 py-4 gap-3"
            >
              <CardContent class="px-4 gap-3">
                <View class="flex-row flex-wrap items-center gap-2">
                  <Badge
                    label="Limited link"
                    variant="outline"
                    class="border-amber-500/40 bg-amber-500/15 text-amber-900 dark:text-amber-100"
                  />
                  <Text class="flex-1 min-w-0 text-sm font-medium text-amber-900 dark:text-amber-100">
                    This thread was moved here over a limited link
                  </Text>
                </View>
                <Text class="text-xs text-amber-800 dark:text-amber-200">
                  {`Its agent can change only what ${originLabel()} started here and cannot use this machine's links, until you make it a normal thread.`}
                </Text>
                <If when={!adoptConfirming()}>
                  <View class="flex-row flex-wrap items-center gap-2">
                    <Button
                      size="sm"
                      variant="outline"
                      label="Make it a normal thread"
                      disabled={!canAdoptOrigin() || actionBusy() !== null}
                      onPress={() => {
                        if (!canAdoptOrigin() || actionBusy() !== null) return;
                        adoptError.set(null);
                        adoptConfirming.set(true);
                      }}
                      testID="handoff-adopt-open"
                    />
                    <If when={!canAdoptOrigin()}>
                      <Text
                        testID="handoff-adopt-permission-hint"
                        class="flex-1 text-xs text-amber-800/90 dark:text-amber-200/90"
                      >
                        Only a full-access session can make this a normal thread.
                      </Text>
                    </If>
                  </View>
                </If>
                <If when={adoptConfirming()}>
                  <Card
                    testID="handoff-adopt-confirm-panel"
                    class="bg-background py-3 gap-0"
                  >
                    <CardContent class="px-3.5 gap-3">
                      <Text class="text-xs text-foreground">
                        {`Making this a normal thread removes the limited-link restriction from ${originLabel()}. This thread will be allowed to use this machine's peer links and be handed off again. Only continue if you trust its contents.`}
                      </Text>
                      <View class="flex-row flex-wrap items-center gap-2">
                        <Button
                          size="sm"
                          variant="default"
                          label={
                            actionBusy() === "adopt"
                              ? "Updating…"
                              : "Confirm and make normal"
                          }
                          disabled={!canAdoptOrigin() || actionBusy() !== null}
                          leading={
                            actionBusy() === "adopt" ? (
                              <Spinner class="size-3.5" />
                            ) : undefined
                          }
                          onPress={() => void confirmAdopt()}
                          testID="handoff-adopt-confirm"
                        />
                        <Button
                          size="sm"
                          variant="ghost"
                          label="Cancel"
                          disabled={actionBusy() !== null}
                          onPress={() => {
                            adoptConfirming.set(false);
                            adoptError.set(null);
                          }}
                          testID="handoff-adopt-cancel"
                        />
                      </View>
                      <If when={!canAdoptOrigin()}>
                        <Text
                          testID="handoff-adopt-permission-hint"
                          class="text-xs text-amber-800/90 dark:text-amber-200/90"
                        >
                          Only a full-access session can make this a normal thread.
                        </Text>
                      </If>
                    </CardContent>
                  </Card>
                </If>
                <If when={adoptError() !== null}>
                  <View testID="handoff-adopt-error">
                    <Alert variant="destructive" class="grid-cols-[1rem_1fr] gap-x-3 py-2.5">
                      <UiIcon name="alertCircle" class="size-4 shrink-0 translate-y-0.5 text-current" />
                      <AlertDescription description={adoptError()} class="text-xs" />
                    </Alert>
                  </View>
                </If>
              </CardContent>
            </Card>
          </If>

          <If when={adoptSuccess() && !isOriginFenced()}>
            <View testID="handoff-adopt-success">
              <Alert
                class="grid-cols-[1rem_1fr] gap-x-3 border-emerald-500/30 bg-emerald-500/10 py-2.5 text-emerald-900 dark:text-emerald-100"
              >
                <UiIcon name="checkCircle" class="size-4 shrink-0 translate-y-0.5 text-current" />
                <AlertDescription
                  description="This thread is now a normal thread and can be handed off again."
                  class="text-xs text-emerald-800 dark:text-emerald-200"
                />
              </Alert>
            </View>
          </If>

          <If when={currentHandoff()}>
            {(record) => {
              const meta = computed(() => handoffStatusMeta(record().status));
              const badgeStyle = computed(() => statusBadgeStyle(meta().tone));
              return (
                <Card testID="handoff-current" class="py-4 gap-3">
                  <CardContent class="px-4 gap-2.5">
                    <View class="flex-row flex-wrap items-center gap-2">
                      <Badge
                        label={meta().label}
                        variant={badgeStyle().variant}
                        class={badgeStyle().class}
                        testID="handoff-status"
                      />
                      <Text class="text-sm font-medium text-foreground">
                        {handoffModeLabel(record().mode)}
                      </Text>
                      <Text class="flex-1 min-w-0 truncate text-xs text-muted-foreground">
                        {`→ ${record().targetEnvironmentId}${
                          record().targetProjectId !== undefined
                            ? ` / ${record().targetProjectId ?? ""}`
                            : ""
                        }`}
                      </Text>
                    </View>
                    <Text class="text-xs font-mono text-muted-foreground">
                      {`Handoff ${record().id}`}
                    </Text>
                    <If when={record().error !== undefined}>
                      <Text class="text-xs text-destructive select-text">
                        {record().error}
                      </Text>
                    </If>

                    <If when={record().status === "released"}>
                      <Alert
                        testID="handoff-readonly-banner"
                        class="grid-cols-[1rem_1fr] gap-x-3 border-amber-500/30 bg-amber-500/10 py-2.5 text-amber-900 dark:text-amber-100"
                      >
                        <UiIcon name="alertTriangle" class="size-4 shrink-0 translate-y-0.5 text-current" />
                        <AlertDescription
                          description={
                            isUnknownHandoffResult(record())
                              ? `This host could not confirm whether the handoff to ${record().targetEnvironmentId} completed. This thread stays read-only and locked here; cancelling cannot unlock it.`
                              : `This thread has been released to ${record().targetEnvironmentId} and is read-only on this host. ${
                                  record().mode === "conversation-only"
                                    ? "The workspace and files stay on the origin host."
                                    : "The workspace was moved with the handoff."
                                }`
                          }
                          class="text-xs text-amber-800 dark:text-amber-200"
                        />
                      </Alert>
                    </If>

                    <If when={isUnknownHandoffResult(record())}>
                      <Card
                        testID="handoff-unknown-result"
                        class="border-amber-500/30 bg-amber-500/10 py-3 gap-0"
                      >
                        <CardContent class="px-3.5 gap-2.5">
                          <View class="flex-row flex-wrap items-center gap-2">
                            <Badge
                              label="Unknown result"
                              variant="outline"
                              class="border-amber-500/40 bg-amber-500/15 text-amber-900 dark:text-amber-100"
                            />
                            <Text class="flex-1 min-w-0 text-xs font-medium text-amber-900 dark:text-amber-100">
                              The server retries every 30 seconds while authorized. You can also retry now.
                            </Text>
                          </View>
                          <View class="flex-row flex-wrap items-center gap-2">
                            <Button
                              size="sm"
                              variant="default"
                              label={
                                actionBusy() === "retry" ? "Retrying…" : "Retry handoff"
                              }
                              disabled={actionBusy() !== null || retryBlocker() !== null}
                              leading={
                                actionBusy() === "retry" ? (
                                  <Spinner class="size-3.5" />
                                ) : undefined
                              }
                              onPress={() => void retry()}
                              testID="handoff-retry"
                            />
                            <If when={retryBlocker() === null}>
                              <Text class="flex-1 text-xs text-muted-foreground">
                                Retrying sends the same target project and mode again. The server reuses this handoff.
                              </Text>
                            </If>
                          </View>
                          <If when={retryBlocker() !== null}>
                            <Text
                              testID="handoff-retry-blocker"
                              class="text-xs text-amber-800 dark:text-amber-200"
                            >
                              {retryBlocker()}
                            </Text>
                          </If>
                        </CardContent>
                      </Card>
                    </If>

                    <If when={record().status === "adopted"}>
                      <Text class="text-xs text-emerald-700 dark:text-emerald-300">
                        {isOriginFenced()
                          ? "Adopted here over a limited link. Make it a normal thread before handing it off again."
                          : record().targetEnvironmentId === environmentId()
                            ? "Adopted on this host. You can hand this thread off again."
                            : "The target host has adopted this thread."}
                      </Text>
                    </If>

                    <If when={isCancellableHandoffStatus(record().status)}>
                      <View class="flex-row flex-wrap items-center gap-2">
                        <Button
                          size="sm"
                          variant="destructive"
                          label={
                            actionBusy() === "cancel" ? "Cancelling…" : "Cancel handoff"
                          }
                          disabled={actionBusy() !== null}
                          leading={
                            actionBusy() === "cancel" ? (
                              <Spinner class="size-3.5" />
                            ) : undefined
                          }
                          onPress={() => void cancel()}
                          testID="handoff-cancel"
                        />
                        <Text class="flex-1 text-xs text-muted-foreground">
                          This handoff has not been released yet. Cancelling unlocks the
                          source thread.
                        </Text>
                      </View>
                    </If>
                  </CardContent>
                </Card>
              );
            }}
          </If>

          <If when={actionError() !== null}>
            <Alert variant="destructive" class="grid-cols-[1rem_1fr] gap-x-3 py-2.5">
              <UiIcon name="alertCircle" class="size-4 shrink-0 translate-y-0.5 text-current" />
              <AlertDescription description={actionError()} class="text-xs" />
            </Alert>
          </If>

          <If when={activeThread() !== null && canOffer()}>
            <View class="gap-4">
              <View class="gap-2">
                <View class="flex-row items-center gap-2">
                  <Text class="flex-1 text-sm font-medium text-foreground">
                    Target peer link
                  </Text>
                  <Button
                    size="sm"
                    variant="ghost"
                    label={linksLoading() ? "Refreshing…" : "Refresh links"}
                    disabled={linksLoading()}
                    leading={
                      linksLoading() ? <Spinner class="size-3.5" /> : undefined
                    }
                    onPress={() => {
                      if (linksLoading()) return;
                      const env = environmentId();
                      if (env !== null) void loadLinks(env);
                    }}
                    testID="handoff-refresh-links"
                  />
                </View>
                <If when={linksError() !== null}>
                  <Alert variant="destructive" class="grid-cols-[1rem_1fr] gap-x-3 py-2">
                    <UiIcon name="alertCircle" class="size-4 shrink-0 translate-y-0.5 text-current" />
                    <AlertDescription description={linksError()} class="text-xs" />
                  </Alert>
                </If>
                <If when={links().length === 0}>
                  <Text class="text-xs text-muted-foreground">
                    No peer links on this environment. Pair another server under
                    Environments → Peer links first.
                  </Text>
                </If>
                <If when={links().length > 0}>
                  <View class="flex-row flex-wrap gap-2">
                    <Each of={links()} key={(link) => link.id}>
                      {(link) => (
                        <Button
                          size="sm"
                          variant={linkId() === link().id ? "default" : "outline"}
                          accessibilityState={{ selected: linkId() === link().id }}
                          label={`${link().peerName} · ${link().peerBaseUrl}`}
                          onPress={() => selectLink(link().id)}
                          testID={`handoff-link-${link().id}`}
                        />
                      )}
                    </Each>
                  </View>
                </If>
              </View>

              <Field>
                <FieldLabel label="Target project ID" />
                <Input
                  value={targetProjectId()}
                  onChange={({ value }) => updateTargetProject(value)}
                  placeholder="Project ID on the target host"
                  accessibilityLabel="Target project ID"
                  onSubmit={() => void runPreview()}
                  testID="handoff-target-project"
                />
                <View class="flex-row flex-wrap items-center gap-3 pt-1">
                  <Button
                    size="sm"
                    variant="outline"
                    label={previewLoading() ? "Previewing…" : "Preview handoff"}
                    disabled={previewLoading() || actionBusy() !== null}
                    leading={
                      previewLoading() ? <Spinner class="size-3.5" /> : undefined
                    }
                    onPress={() => void runPreview()}
                    testID="handoff-preview-btn"
                  />
                  <Text class="flex-1 text-xs text-muted-foreground">
                    Inspect the source Git summary before starting.
                  </Text>
                </View>
                <If when={previewError() !== null}>
                  <Alert variant="destructive" class="grid-cols-[1rem_1fr] gap-x-3 py-2 mt-1">
                    <UiIcon name="alertCircle" class="size-4 shrink-0 translate-y-0.5 text-current" />
                    <AlertDescription description={previewError()} class="text-xs" />
                  </Alert>
                </If>
              </Field>

              <If when={(activePreview()?.targetProjects?.length ?? 0) > 0}>
                <View class="gap-2">
                  <Text class="text-sm font-medium text-foreground">
                    Target projects on the peer
                  </Text>
                  <View class="flex-row flex-wrap gap-2">
                    <Each
                      of={activePreview()?.targetProjects ?? []}
                      key={(project) => project.id}
                    >
                      {(project) => (
                        <Button
                          size="sm"
                          variant={
                            targetProjectId() === project().id ? "default" : "outline"
                          }
                          accessibilityState={{
                            selected: targetProjectId() === project().id,
                          }}
                          label={`${project().title} (${project().id})`}
                          onPress={() => chooseTargetProject(project())}
                          testID={`handoff-target-project-${project().id}`}
                        />
                      )}
                    </Each>
                  </View>
                </View>
              </If>

              <If when={activePreview()}>
                {(response) => (
                  <Card testID="handoff-preview-summary" class="py-3.5 gap-0">
                    <CardContent class="px-4 gap-2">
                      <If when={response().source}>
                        {(source) => (
                          <View class="gap-2">
                            <Text class="text-xs font-medium text-muted-foreground">
                              Source workspace
                            </Text>
                            <Text class="text-xs font-mono text-foreground select-text">
                              {source().rootPath}
                            </Text>
                            <View class="flex-row flex-wrap items-center gap-2">
                              <Badge
                                variant="outline"
                                class="border-sky-500/30 bg-sky-500/10 text-sky-700 dark:text-sky-300"
                              >
                                <UiIcon name="gitBranch" class="size-3 shrink-0 text-current" />
                                <Text>{source().branch ?? "detached"}</Text>
                              </Badge>
                              <Text class="text-xs text-muted-foreground">
                                {`HEAD ${shortCommit(source().headCommit)}`}
                              </Text>
                              <Text class="text-xs text-muted-foreground">
                                {`Unpushed commits: ${source().unpushedCommits}`}
                              </Text>
                            </View>
                            <View class="gap-0.5">
                              <Text class="text-xs font-medium text-muted-foreground">
                                {`Dirty files (${source().dirtyFiles.length})`}
                              </Text>
                              <If when={source().dirtyFiles.length === 0}>
                                <Text class="text-xs text-muted-foreground">
                                  No uncommitted changes.
                                </Text>
                              </If>
                              <Each of={source().dirtyFiles} key="index">
                                {(file) => (
                                  <Text class="text-xs font-mono text-foreground truncate">
                                    {file()}
                                  </Text>
                                )}
                              </Each>
                            </View>
                            <Text class="text-xs text-muted-foreground">
                              {`Estimated workspace bundle: ${bundleEstimateLabel()}`}
                            </Text>
                          </View>
                        )}
                      </If>
                      <Text class="text-xs text-muted-foreground">
                        {`Target environment: ${response().targetEnvironmentId}`}
                      </Text>
                    </CardContent>
                  </Card>
                )}
              </If>

              <If when={bundleTooLarge()}>
                <Alert
                  class="grid-cols-[1rem_1fr] gap-x-3 border-amber-500/30 bg-amber-500/10 py-2.5 text-amber-900 dark:text-amber-100"
                >
                  <UiIcon name="alertTriangle" class="size-4 shrink-0 translate-y-0.5 text-current" />
                  <AlertDescription
                    description={`Estimated workspace bundle (${bundleEstimateLabel()}) exceeds the 50 MiB handoff limit. Choose conversation-only or reduce workspace size.`}
                    class="text-xs text-amber-800 dark:text-amber-200"
                  />
                </Alert>
              </If>

              <View class="gap-2">
                <Text class="text-sm font-medium text-foreground">Transfer mode</Text>
                <View class="flex-row flex-wrap items-center gap-2">
                  <Button
                    size="sm"
                    variant={mode() === "conversation-only" ? "default" : "outline"}
                    accessibilityState={{ selected: mode() === "conversation-only" }}
                    label="Conversation only"
                    onPress={() => mode.set("conversation-only")}
                    testID="handoff-mode-conversation"
                  />
                  <Button
                    size="sm"
                    variant={mode() === "with-workspace" ? "default" : "outline"}
                    accessibilityState={{ selected: mode() === "with-workspace" }}
                    disabled={multiRepo()}
                    label="With workspace (Git bundle ≤ 50 MiB)"
                    onPress={() => mode.set("with-workspace")}
                    testID="handoff-mode-workspace"
                  />
                </View>
                <If when={multiRepo()}>
                  <Text
                    class="text-xs text-muted-foreground"
                    testID="handoff-repositories-notice"
                  >
                    Only the conversation can move. A single Git bundle cannot include the separate checkouts.
                  </Text>
                </If>
                <Alert
                  class={
                    mode() === "conversation-only"
                      ? "grid-cols-[1rem_1fr] gap-x-3 border-amber-500/30 bg-amber-500/10 py-2.5 text-amber-900 dark:text-amber-100"
                      : "grid-cols-[1rem_1fr] gap-x-3 border-sky-500/30 bg-sky-500/10 py-2.5 text-sky-900 dark:text-sky-100"
                  }
                >
                  <UiIcon
                    name={mode() === "conversation-only" ? "alertTriangle" : "info"}
                    class="size-4 shrink-0 translate-y-0.5 text-current"
                  />
                  <AlertDescription
                    description={
                      mode() === "conversation-only"
                        ? "Conversation only: files and workspace changes stay on the origin host. Only the transcript and portable context move to the target."
                        : "With workspace: a Git bundle (≤ 50 MiB) plus uncommitted and untracked files move to the target. The source copy becomes read-only when released."
                    }
                    class={
                      mode() === "conversation-only"
                        ? "text-xs text-amber-800 dark:text-amber-200"
                        : "text-xs text-sky-800 dark:text-sky-200"
                    }
                  />
                </Alert>
              </View>

              <If when={startBlocker() !== null}>
                <Text
                  testID="handoff-blocker"
                  class="text-xs text-amber-700 dark:text-amber-300"
                >
                  {startBlocker()}
                </Text>
              </If>

              <View class="flex-row flex-wrap items-center gap-3 pt-1">
                <Button
                  variant="default"
                  label={actionBusy() === "start" ? "Starting handoff…" : "Start handoff"}
                  disabled={actionBusy() !== null || startBlocker() !== null}
                  leading={
                    actionBusy() === "start" ? <Spinner class="size-4" /> : undefined
                  }
                  onPress={() => void start()}
                  testID="handoff-start"
                />
                <Text class="flex-1 min-w-0 text-xs text-muted-foreground">
                  {threadRunning() || pendingApprovalCount() > 0
                    ? "Handoff is blocked while this thread is running or has pending approvals."
                    : "Starting locks the source thread until the handoff is cancelled or released."}
                </Text>
              </View>
            </View>
          </If>
        </Scroll>
      </DialogContent>
    </Dialog>
  );
}
