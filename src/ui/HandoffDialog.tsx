import { cleanup, computed, effect, Scroll, signal, Text, View } from "nsh";
import { Dialog } from "nsh/base";

import type {
  PeerLinkRecord,
  ProjectShell,
  ThreadHandoffMode,
  ThreadHandoffRecord,
  ThreadShell,
} from "../contracts";
import {
  buildHttpBaseUrl,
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
import { UiBadge, UiButton, UiErrorBanner, UiField } from "./primitives";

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

function extractThreadShell(payload: unknown, threadId: string): ThreadShell | null {
  if (typeof payload !== "object" || payload === null) return null;
  const candidate = payload as { thread?: unknown };
  if (typeof candidate.thread !== "object" || candidate.thread === null) return null;
  const thread = candidate.thread as {
    id?: unknown;
    updatedAt?: unknown;
    handoff?: unknown;
  };
  if (thread.id !== threadId || typeof thread.updatedAt !== "string") return null;
  if (
    thread.handoff !== undefined &&
    (typeof thread.handoff !== "object" || thread.handoff === null)
  ) {
    return null;
  }
  return candidate.thread as ThreadShell;
}

function clearResolvedRetryError(record: ThreadHandoffRecord): ThreadHandoffRecord {
  if (record.status !== "released" || !hasHandoffError(record)) return record;
  const next: ThreadHandoffRecord = { ...record };
  delete next.error;
  return next;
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
      const response = await fetch(
        `${buildHttpBaseUrl(connection.saved)}/api/threads/${encodeURIComponent(tid)}`,
        {
          method: "GET",
          headers: {
            Authorization: `Bearer ${connection.saved.token}`,
            Accept: "application/json",
          },
        },
      );
      if (!response.ok || !isCurrent()) return false;
      const payload: unknown = await response.json();
      if (!isCurrent()) return false;
      const updatedThread = extractThreadShell(payload, tid);
      if (updatedThread === null) return false;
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
      const nextRecord = clearResolvedRetryError(updated);
      localRecord.set({ environmentId: env, threadId: tid, record: nextRecord });
      reconcileThreadHandoff(env, tid, nextRecord);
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
      animation="fade"
      role="dialog"
      testID="handoff-dialog"
      accessibilityLabel="Handoff thread"
      onOpenChange={({ open }) => props.onOpenChange(open)}
      backdropClass="bg-black/40"
      class="m-auto w-full max-w-2xl rounded-xl border border-border bg-card text-card-foreground shadow-xl"
    >
      <Scroll style={{ maxHeight: 640 }} contentClass="gap-3 p-5">
        <View class="flex-row items-start gap-3">
          <View class="flex-1 gap-1 min-w-0">
            <Text class="text-lg font-semibold text-foreground">Handoff thread</Text>
            <Text class="text-xs text-muted-foreground">
              Move execution of this thread to another paired environment. The source
              copy stays intact until released.
            </Text>
          </View>
          <UiButton
            variant="ghost"
            size="sm"
            label="Close"
            accessibilityLabel="Close handoff dialog"
            onPress={() => props.onOpenChange(false)}
            testID="handoff-close"
          />
        </View>

        <If when={activeThread() !== null}>
          <Text class="text-xs text-muted-foreground">
            {`Thread: ${activeThread()?.title ?? ""}`}
          </Text>
        </If>

        <If when={activeThread() === null}>
          <Text class="text-xs text-muted-foreground">
            Select a thread before starting a handoff.
          </Text>
        </If>

        <If when={activeThread() !== null && isOriginFenced()}>
          <View
            testID="handoff-fenced-banner"
            class="gap-2 rounded-lg border border-amber-500/40 bg-amber-500/10 p-3"
          >
            <View class="flex-row flex-wrap items-center gap-2">
              <UiBadge label="Limited link" tone="warning" />
              <Text class="flex-1 min-w-0 text-sm font-medium text-amber-900 dark:text-amber-100">
                This thread was moved here over a limited link
              </Text>
            </View>
            <Text class="text-xs text-amber-800 dark:text-amber-200">
              {`Its agent can change only what ${originLabel()} started here and cannot use this machine's links, until you make it a normal thread.`}
            </Text>
            <If when={!adoptConfirming()}>
              <View class="flex-row flex-wrap items-center gap-2">
                <UiButton
                  size="sm"
                  variant="secondary"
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
              <View
                testID="handoff-adopt-confirm-panel"
                class="gap-2 rounded-md border border-border bg-background p-2.5"
              >
                <Text class="text-xs text-foreground">
                  {`Making this a normal thread removes the limited-link restriction from ${originLabel()}. This thread will be allowed to use this machine's peer links and be handed off again. Only continue if you trust its contents.`}
                </Text>
                <View class="flex-row flex-wrap items-center gap-2">
                  <UiButton
                    size="sm"
                    variant="primary"
                    label={actionBusy() === "adopt" ? "Updating…" : "Confirm and make normal"}
                    busy={actionBusy() === "adopt"}
                    disabled={!canAdoptOrigin() || actionBusy() !== null}
                    onPress={() => void confirmAdopt()}
                    testID="handoff-adopt-confirm"
                  />
                  <UiButton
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
              </View>
            </If>
            <If when={adoptError() !== null}>
              <View testID="handoff-adopt-error">
                <UiErrorBanner message={adoptError()} />
              </View>
            </If>
          </View>
        </If>

        <If when={adoptSuccess() && !isOriginFenced()}>
          <View testID="handoff-adopt-success">
            <UiErrorBanner
              tone="success"
              message="This thread is now a normal thread and can be handed off again."
            />
          </View>
        </If>

        <If when={currentHandoff()}>
          {(record) => {
            const meta = computed(() => handoffStatusMeta(record().status));
            return (
              <View
                testID="handoff-current"
                class="gap-2 rounded-lg border border-border bg-background p-3"
              >
                <View class="flex-row flex-wrap items-center gap-2">
                  <UiBadge
                    label={meta().label}
                    tone={meta().tone}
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
                <Text class="text-xs text-muted-foreground">
                  {`Handoff ${record().id}`}
                </Text>
                <If when={record().error !== undefined}>
                  <Text class="text-xs text-red-700 dark:text-red-300 select-text">
                    {record().error}
                  </Text>
                </If>

                <If when={record().status === "released"}>
                  <View
                    testID="handoff-readonly-banner"
                    class="flex-row items-start gap-2 rounded-md border border-amber-500/30 bg-amber-500/10 p-2"
                  >
                    <UiBadge label="Read-only" tone="warning" />
                    <Text class="flex-1 text-xs text-amber-800 dark:text-amber-200">
                      {isUnknownHandoffResult(record())
                        ? `This host could not confirm whether the handoff to ${record().targetEnvironmentId} completed. This thread stays read-only and locked here; cancelling cannot unlock it.`
                        : `This thread has been released to ${record().targetEnvironmentId} and is read-only on this host. ${
                            record().mode === "conversation-only"
                              ? "The workspace and files stay on the origin host."
                              : "The workspace was moved with the handoff."
                          }`}
                    </Text>
                  </View>
                </If>

                <If when={isUnknownHandoffResult(record())}>
                  <View
                    testID="handoff-unknown-result"
                    class="gap-2 rounded-md border border-amber-500/30 bg-amber-500/10 p-2.5"
                  >
                    <View class="flex-row flex-wrap items-center gap-2">
                      <UiBadge label="Unknown result" tone="warning" />
                      <Text class="flex-1 min-w-0 text-xs font-medium text-amber-900 dark:text-amber-100">
                        Retry the handoff manually to the same target project and mode.
                      </Text>
                    </View>
                    <View class="flex-row flex-wrap items-center gap-2">
                      <UiButton
                        size="sm"
                        variant="primary"
                        label={actionBusy() === "retry" ? "Retrying…" : "Retry handoff"}
                        busy={actionBusy() === "retry"}
                        disabled={actionBusy() !== null || retryBlocker() !== null}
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
                  </View>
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
                    <UiButton
                      size="sm"
                      variant="danger"
                      label={actionBusy() === "cancel" ? "Cancelling…" : "Cancel handoff"}
                      busy={actionBusy() === "cancel"}
                      disabled={actionBusy() !== null}
                      onPress={() => void cancel()}
                      testID="handoff-cancel"
                    />
                    <Text class="flex-1 text-xs text-muted-foreground">
                      This handoff has not been released yet. Cancelling unlocks the
                      source thread.
                    </Text>
                  </View>
                </If>
              </View>
            );
          }}
        </If>

        <UiErrorBanner message={actionError()} />

        <If when={activeThread() !== null && canOffer()}>
          <View class="gap-3">
            <View class="gap-1.5">
              <View class="flex-row items-center gap-2">
                <Text class="flex-1 text-xs font-medium text-muted-foreground">
                  Target peer link
                </Text>
                <UiButton
                  size="xs"
                  variant="ghost"
                  label={linksLoading() ? "Refreshing…" : "Refresh links"}
                  disabled={linksLoading()}
                  onPress={() => {
                    if (linksLoading()) return;
                    const env = environmentId();
                    if (env !== null) void loadLinks(env);
                  }}
                  testID="handoff-refresh-links"
                />
              </View>
              <UiErrorBanner message={linksError()} />
              <If when={links().length === 0}>
                <Text class="text-xs text-muted-foreground">
                  No peer links on this environment. Pair another server under
                  Environments → Peer links first.
                </Text>
              </If>
              <If when={links().length > 0}>
                <View class="flex-row flex-wrap gap-1.5">
                  <Each of={links()} key={(link) => link.id}>
                    {(link) => (
                      <UiButton
                        size="sm"
                        variant={linkId() === link().id ? "primary" : "secondary"}
                        selected={linkId() === link().id}
                        label={`${link().peerName} · ${link().peerBaseUrl}`}
                        onPress={() => selectLink(link().id)}
                        testID={`handoff-link-${link().id}`}
                      />
                    )}
                  </Each>
                </View>
              </If>
            </View>

            <View class="gap-1.5">
              <UiField
                label="Target project ID"
                value={targetProjectId()}
                onChange={updateTargetProject}
                placeholder="Project ID on the target host"
                testID="handoff-target-project"
                onSubmit={() => void runPreview()}
              />
              <View class="flex-row flex-wrap items-center gap-2">
                <UiButton
                  size="sm"
                  variant="secondary"
                  label={previewLoading() ? "Previewing…" : "Preview handoff"}
                  busy={previewLoading()}
                  disabled={previewLoading() || actionBusy() !== null}
                  onPress={() => void runPreview()}
                  testID="handoff-preview-btn"
                />
                <Text class="flex-1 text-xs text-muted-foreground">
                  Inspect the source Git summary before starting.
                </Text>
              </View>
              <UiErrorBanner message={previewError()} />
            </View>

            <If when={(activePreview()?.targetProjects?.length ?? 0) > 0}>
              <View class="gap-1">
                <Text class="text-xs font-medium text-muted-foreground">
                  Target projects on the peer
                </Text>
                <View class="flex-row flex-wrap gap-1.5">
                  <Each
                    of={activePreview()?.targetProjects ?? []}
                    key={(project) => project.id}
                  >
                    {(project) => (
                      <UiButton
                        size="xs"
                        variant={
                          targetProjectId() === project().id ? "primary" : "secondary"
                        }
                        selected={targetProjectId() === project().id}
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
                <View
                  testID="handoff-preview-summary"
                  class="gap-1.5 rounded-md border border-border bg-background p-2.5"
                >
                  <If when={response().source}>
                    {(source) => (
                      <View class="gap-1.5">
                        <Text class="text-xs font-medium text-muted-foreground">
                          Source workspace
                        </Text>
                        <Text class="text-xs font-mono text-foreground select-text">
                          {source().rootPath}
                        </Text>
                        <View class="flex-row flex-wrap items-center gap-1.5">
                          <UiBadge
                            label={source().branch ?? "detached"}
                            tone="info"
                          />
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
                </View>
              )}
            </If>

            <If when={bundleTooLarge()}>
              <UiErrorBanner
                tone="warning"
                message={`Estimated workspace bundle (${bundleEstimateLabel()}) exceeds the 50 MiB handoff limit. Choose conversation-only or reduce workspace size.`}
              />
            </If>

            <View class="gap-1.5">
              <Text class="text-xs font-medium text-muted-foreground">
                Transfer mode
              </Text>
              <View class="flex-row flex-wrap items-center gap-1.5">
                <UiButton
                  size="sm"
                  variant={mode() === "conversation-only" ? "primary" : "secondary"}
                  selected={mode() === "conversation-only"}
                  label="Conversation only"
                  onPress={() => mode.set("conversation-only")}
                  testID="handoff-mode-conversation"
                />
                <UiButton
                  size="sm"
                  variant={mode() === "with-workspace" ? "primary" : "secondary"}
                  selected={mode() === "with-workspace"}
                  disabled={multiRepo()}
                  label="With workspace (Git bundle ≤ 50 MiB)"
                  onPress={() => mode.set("with-workspace")}
                  testID="handoff-mode-workspace"
                />
              </View>
              <If when={multiRepo()}>
                <Text class="text-xs text-muted-foreground" testID="handoff-repositories-notice">
                  Only the conversation can move. A single Git bundle cannot include the separate checkouts.
                </Text>
              </If>
              <UiErrorBanner
                tone={mode() === "conversation-only" ? "warning" : "info"}
                message={
                  mode() === "conversation-only"
                    ? "Conversation only: files and workspace changes stay on the origin host. Only the transcript and portable context move to the target."
                    : "With workspace: a Git bundle (≤ 50 MiB) plus uncommitted and untracked files move to the target. The source copy becomes read-only when released."
                }
              />
            </View>

            <If when={startBlocker() !== null}>
              <Text
                testID="handoff-blocker"
                class="text-xs text-amber-700 dark:text-amber-300"
              >
                {startBlocker()}
              </Text>
            </If>

            <View class="flex-row flex-wrap items-center gap-2">
              <UiButton
                variant="primary"
                size="md"
                label={actionBusy() === "start" ? "Starting handoff…" : "Start handoff"}
                busy={actionBusy() === "start"}
                disabled={actionBusy() !== null || startBlocker() !== null}
                onPress={() => void start()}
                testID="handoff-start"
              />
              <Text class="flex-1 text-xs text-muted-foreground">
                {threadRunning() || pendingApprovalCount() > 0
                  ? "Handoff is blocked while this thread is running or has pending approvals."
                  : "Starting locks the source thread until the handoff is cancelled or released."}
              </Text>
            </View>
          </View>
        </If>
      </Scroll>
    </Dialog>
  );
}
