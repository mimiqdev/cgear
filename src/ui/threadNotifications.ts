import { cleanup, lifecycle, signal, untracked, Storage, type Accessor } from "nsh";

import type {
  EnvironmentId,
  ProjectId,
  ThreadDetail,
  ThreadId,
  ThreadShell,
  ThreadStatus,
} from "../contracts";
import type { ConnectionState } from "../runtime";
import { threadIdentityKey } from "./sidebarOrganization";
import {
  isEffectivelySnoozedLocal,
  type AsyncStorageLike,
  type ThreadSnoozeRecord,
} from "./sidebarSnooze";

// Upstream reference: /tmp/t3code@739704f1
// - apps/web/src/threadNotifications.ts
//   (NOTIFICATION_MODE_LABELS, hasNotificationSound, hasDesktopNotifications,
//    threadNotificationTag, setNotificationBadge, unlockNotificationAudio,
//    playNotificationSound)
// - apps/web/src/components/ThreadNotificationCoordinator.logic.ts
//   (createThreadNotificationGate, isSnoozedForNotification)
// - apps/web/src/components/ThreadNotificationCoordinator.tsx
//   (startThreadNotifications)
// - apps/web/src/components/settings/NotificationSettings.tsx
//   (four-mode selector & HTTPS/permission-denied guidance)
//
// NOTE: Device-local only! C-Gear's shared contracts and server settings do not
// yet expose `notificationMode`, `inAppNotificationsEnabled`, or
// `notificationsOnlyWhenNeeded` (coordinator wiring required).

export const THREAD_NOTIFICATIONS_STORAGE_KEY = "cgear.ui.threadNotifications";

export type NotificationMode =
  | "off"
  | "notifications"
  | "sound"
  | "notifications-and-sound";

export const NOTIFICATION_MODES: readonly NotificationMode[] = [
  "off",
  "notifications",
  "sound",
  "notifications-and-sound",
];

export const NOTIFICATION_MODE_LABELS: Readonly<Record<NotificationMode, string>> = {
  off: "Off",
  notifications: "Notifications only",
  sound: "Sound only",
  "notifications-and-sound": "Notifications with sound",
};

export const NOTIFICATION_MODE_DESCRIPTIONS: Readonly<Record<NotificationMode, string>> = {
  off: "No system notifications or sounds.",
  notifications: "Silent system alerts in the background.",
  sound: "Play alert chimes without system banners.",
  "notifications-and-sound": "Show system alerts and play alert chimes.",
};

export function hasNotificationSound(mode: NotificationMode): boolean {
  return mode === "sound" || mode === "notifications-and-sound";
}

export function hasDesktopNotifications(mode: NotificationMode): boolean {
  return mode === "notifications" || mode === "notifications-and-sound";
}

export type ThreadNotificationKind = "completion" | "failed" | "approval" | "input";
export type NotificationSoundKind = "completion" | "input";

export const NOTIFICATION_TITLES: Readonly<Record<ThreadNotificationKind, string>> = {
  completion: "Thread completed",
  failed: "Thread failed",
  approval: "Approval needed",
  input: "Input needed",
};

export function soundKindForNotification(kind: ThreadNotificationKind): NotificationSoundKind {
  return kind === "completion" ? "completion" : "input";
}

export interface ThreadNotificationPreferences {
  readonly mode: NotificationMode;
  readonly inAppEnabled: boolean;
  readonly onlyWhenNeeded: boolean;
}

export const DEFAULT_NOTIFICATION_PREFERENCES: ThreadNotificationPreferences = {
  mode: "off",
  inAppEnabled: false,
  onlyWhenNeeded: false,
};

const VALID_MODES = new Set<string>(NOTIFICATION_MODES);

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function parseFiniteIso(value: string | null | undefined): number | null {
  if (typeof value !== "string" || value.trim() === "") return null;
  const ms = Date.parse(value);
  return Number.isFinite(ms) ? ms : null;
}

export function sanitizeNotificationPreferences(raw: unknown): ThreadNotificationPreferences {
  if (!isRecord(raw)) return DEFAULT_NOTIFICATION_PREFERENCES;
  const mode: NotificationMode =
    typeof raw.mode === "string" && VALID_MODES.has(raw.mode)
      ? (raw.mode as NotificationMode)
      : "off";
  return {
    mode,
    inAppEnabled: raw.inAppEnabled === true,
    onlyWhenNeeded: raw.onlyWhenNeeded === true,
  };
}

/** Default NSH Storage adapter (device-local on both Web and native Linux). */
export const nshNotificationStorage: AsyncStorageLike = {
  getItem: (key) => Storage.getItem(key),
  setItem: (key, value) => Storage.setItem(key, value),
  removeItem: (key) => Storage.removeItem(key),
};

let storageMutationChain: Promise<unknown> = Promise.resolve();

function enqueueStorageMutation<T>(operation: () => Promise<T>): Promise<T> {
  const run = storageMutationChain.then(operation, operation);
  storageMutationChain = run.then(
    () => undefined,
    () => undefined,
  );
  return run;
}

export async function loadNotificationPreferences(
  storage: AsyncStorageLike = nshNotificationStorage,
): Promise<ThreadNotificationPreferences> {
  let raw: string | null = null;
  try {
    raw = await storage.getItem(THREAD_NOTIFICATIONS_STORAGE_KEY);
  } catch {
    return DEFAULT_NOTIFICATION_PREFERENCES;
  }
  if (raw === null || raw.trim() === "") return DEFAULT_NOTIFICATION_PREFERENCES;
  try {
    return sanitizeNotificationPreferences(JSON.parse(raw) as unknown);
  } catch {
    return DEFAULT_NOTIFICATION_PREFERENCES;
  }
}

export async function saveNotificationPreferences(
  prefs: ThreadNotificationPreferences,
  storage: AsyncStorageLike = nshNotificationStorage,
): Promise<boolean> {
  const sanitized = sanitizeNotificationPreferences(prefs);
  return enqueueStorageMutation(async () => {
    try {
      await storage.setItem(THREAD_NOTIFICATIONS_STORAGE_KEY, JSON.stringify(sanitized));
      return true;
    } catch {
      return false;
    }
  });
}

// --- deterministic FNV-1a tag (mirrors upstream threadNotificationTag) -----

const TAG_HASH_OFFSET_BASIS = 0xcbf29ce484222325n;
const TAG_HASH_PRIME = 0x100000001b3n;
const TAG_HASH_MASK = 0xffffffffffffffffn;

/** Windows drops toast notifications with long environment/thread tags. */
export function threadNotificationTag(
  environmentId: EnvironmentId,
  threadId: ThreadId,
): string {
  const key = `${environmentId}:${threadId}`;
  let hash = TAG_HASH_OFFSET_BASIS;
  for (let index = 0; index < key.length; index += 1) {
    hash ^= BigInt(key.charCodeAt(index));
    hash = (hash * TAG_HASH_PRIME) & TAG_HASH_MASK;
  }
  return hash.toString(16).padStart(16, "0");
}

// --- capability adapter (mocked in tests; lazy opt-in in browser) ----------

export type NotificationPermissionState =
  | "granted"
  | "denied"
  | "default"
  | "unsupported"
  | "insecure";

export interface SystemNotificationRequest {
  readonly title: string;
  readonly body: string;
  readonly tag: string;
  readonly silent: boolean;
  readonly requireInteraction: boolean;
}

export interface SystemNotificationHandle {
  close(): void;
  onClick(handler: () => void): void;
}

export interface NotificationCapabilities {
  getPermission(): NotificationPermissionState;
  requestPermission(): Promise<Exclude<NotificationPermissionState, "default">>;
  showSystemNotification(request: SystemNotificationRequest): SystemNotificationHandle | null;
  unlockAudio(): void;
  playSound(kind: NotificationSoundKind, shouldPlay: () => boolean): Promise<boolean> | boolean;
  setBadge(count: number): void;
  isWindowFocused(): boolean;
  focusWindow(): void;
  isWindows(): boolean;
}

export function resolvePermissionDeniedMessage(
  state: Exclude<NotificationPermissionState, "granted" | "default"> | "error",
): string {
  switch (state) {
    case "insecure":
    case "unsupported":
      return "Notifications need a supported browser over HTTPS, or the desktop app. Sound only is still available.";
    case "error":
      return "Notifications are unavailable in this browser. Sound only is still available.";
    case "denied":
      return "Notifications are blocked. Allow notifications in your browser or system settings, then choose this option again. Sound only is still available.";
  }
}

export type NotificationModeChangeResult =
  | {
      readonly ok: true;
      readonly mode: NotificationMode;
      readonly permissionState: NotificationPermissionState;
    }
  | {
      readonly ok: false;
      readonly permissionState: Exclude<NotificationPermissionState, "granted" | "default"> | "error";
      readonly message: string;
    };

/**
 * Validates capability & permission requirements before enabling a notification
 * mode. MUST only be called from an explicit user gesture.
 */
export async function applyNotificationModeChange(
  nextMode: NotificationMode,
  capabilities: NotificationCapabilities,
): Promise<NotificationModeChangeResult> {
  if (hasNotificationSound(nextMode)) {
    try {
      capabilities.unlockAudio();
    } catch {
      // Sound playback stays guarded by context state when audio is unavailable.
    }
  }
  const currentPermission = capabilities.getPermission();
  if (!hasDesktopNotifications(nextMode)) {
    return { ok: true, mode: nextMode, permissionState: currentPermission };
  }
  if (currentPermission === "unsupported" || currentPermission === "insecure") {
    return {
      ok: false,
      permissionState: currentPermission,
      message: resolvePermissionDeniedMessage(currentPermission),
    };
  }
  if (currentPermission === "denied") {
    return {
      ok: false,
      permissionState: "denied",
      message: resolvePermissionDeniedMessage("denied"),
    };
  }
  if (currentPermission === "granted") {
    return { ok: true, mode: nextMode, permissionState: "granted" };
  }
  try {
    const resolved = await capabilities.requestPermission();
    if (resolved !== "granted") {
      return {
        ok: false,
        permissionState: resolved,
        message: resolvePermissionDeniedMessage(resolved),
      };
    }
    return { ok: true, mode: nextMode, permissionState: "granted" };
  } catch {
    return {
      ok: false,
      permissionState: "error",
      message: resolvePermissionDeniedMessage("error"),
    };
  }
}

// --- default browser capabilities (lazy; zero side effects until opt-in) ---

interface BrowserNotificationLike {
  onclick: (() => void) | null;
  addEventListener?: (type: string, listener: () => void) => void;
  close?: () => void;
}

interface BrowserNotificationCtor {
  new (
    title: string,
    options?: {
      body?: string;
      tag?: string;
      silent?: boolean;
      requireInteraction?: boolean;
    },
  ): BrowserNotificationLike;
  readonly permission?: string;
  requestPermission?: () => Promise<unknown> | unknown;
}

interface WebAudioGainNodeLike {
  gain: {
    setValueAtTime: (value: number, startTime: number) => void;
    exponentialRampToValueAtTime: (value: number, endTime: number) => void;
  };
  connect: (dest: unknown) => void;
}

interface WebAudioOscillatorLike {
  type: string;
  frequency: { setValueAtTime: (value: number, startTime: number) => void };
  connect: (dest: unknown) => void;
  start: (when?: number) => void;
  stop: (when?: number) => void;
}

interface WebAudioContextLike {
  state: string;
  currentTime: number;
  destination: unknown;
  resume: () => Promise<unknown>;
  createOscillator: () => WebAudioOscillatorLike;
  createGain: () => WebAudioGainNodeLike;
}

interface WebAudioContextCtor {
  new (): WebAudioContextLike;
}

interface DomIconElementLike {
  rel: string;
  type: string;
  href: string;
  sizes?: { value: string };
  remove?: () => void;
}

interface DomCanvasLike {
  width: number;
  height: number;
  getContext: (type: "2d") => {
    fillStyle: string;
    font: string;
    textAlign: string;
    textBaseline: string;
    beginPath: () => void;
    arc: (x: number, y: number, r: number, s: number, e: number) => void;
    fill: () => void;
    fillText: (text: string, x: number, y: number) => void;
  } | null;
  toDataURL: (mime: string) => string;
}

function getBrowserHost() {
  return globalThis as {
    Notification?: unknown;
    AudioContext?: unknown;
    webkitAudioContext?: unknown;
    isSecureContext?: unknown;
    navigator?: { platform?: string };
    document?: {
      visibilityState?: string;
      hasFocus?: () => boolean;
      head?: { append?: (node: unknown) => void };
      querySelector?: (selector: string) => DomIconElementLike | null;
      createElement?: (tag: string) => unknown;
    };
    window?: {
      isSecureContext?: unknown;
      focus?: () => void;
    };
    focus?: () => void;
  };
}

function getNotificationCtor(): BrowserNotificationCtor | null {
  const candidate = getBrowserHost().Notification;
  return typeof candidate === "function" ? (candidate as BrowserNotificationCtor) : null;
}

function isHostSecureContext(): boolean {
  const host = getBrowserHost();
  if (typeof host.window?.isSecureContext === "boolean") return host.window.isSecureContext;
  if (typeof host.isSecureContext === "boolean") return host.isSecureContext;
  return true;
}

function normalizePermissionValue(raw: unknown): NotificationPermissionState {
  if (raw === "granted" || raw === "denied" || raw === "default") return raw;
  return "unsupported";
}

export function createBrowserNotificationCapabilities(): NotificationCapabilities {
  let audioContext: WebAudioContextLike | null = null;
  const playingUntil = new Map<NotificationSoundKind, number>();
  let originalFavicon: DomIconElementLike | null = null;
  let badgeFavicon: DomIconElementLike | null = null;

  const getPermission = (): NotificationPermissionState => {
    const ctor = getNotificationCtor();
    if (ctor === null) return "unsupported";
    if (!isHostSecureContext()) return "insecure";
    return normalizePermissionValue(ctor.permission);
  };

  const requestPermission = async (): Promise<Exclude<NotificationPermissionState, "default">> => {
    const ctor = getNotificationCtor();
    if (ctor === null) return "unsupported";
    if (!isHostSecureContext()) return "insecure";
    const current = normalizePermissionValue(ctor.permission);
    if (current === "granted" || current === "denied") return current;
    if (typeof ctor.requestPermission !== "function") return "unsupported";
    const resolved = await Promise.resolve(ctor.requestPermission.call(ctor));
    const normalized = normalizePermissionValue(resolved);
    return normalized === "default" ? "denied" : normalized;
  };

  const showSystemNotification = (
    request: SystemNotificationRequest,
  ): SystemNotificationHandle | null => {
    const ctor = getNotificationCtor();
    if (ctor === null || normalizePermissionValue(ctor.permission) !== "granted") return null;
    try {
      const notification = new ctor(request.title, {
        body: request.body,
        tag: request.tag,
        silent: request.silent,
        requireInteraction: request.requireInteraction,
      });
      return {
        close: () => {
          try {
            notification.close?.();
          } catch {
            // Closing is best effort.
          }
        },
        onClick: (handler: () => void) => {
          if (typeof notification.addEventListener === "function") {
            notification.addEventListener("click", handler);
          } else {
            notification.onclick = handler;
          }
        },
      };
    } catch {
      return null;
    }
  };

  const unlockAudio = () => {
    const host = getBrowserHost();
    const AudioCtor = (host.AudioContext ?? host.webkitAudioContext) as
      | WebAudioContextCtor
      | undefined;
    if (typeof AudioCtor !== "function") return;
    try {
      audioContext ??= new AudioCtor();
      void audioContext.resume().catch(() => undefined);
    } catch {
      audioContext = null;
    }
  };

  const playSound = (kind: NotificationSoundKind, shouldPlay: () => boolean): boolean => {
    if (audioContext === null || audioContext.state !== "running") return false;
    if (!shouldPlay()) return false;
    const now = audioContext.currentTime;
    // Coalesce same-kind bursts to avoid clipping; input and completion keep separate slots.
    if (now < (playingUntil.get(kind) ?? 0)) return false;
    try {
      const notes =
        kind === "completion"
          ? [
              { freq: 523.25, offset: 0, duration: 0.14 },
              { freq: 659.25, offset: 0.11, duration: 0.22 },
            ]
          : [
              { freq: 698.46, offset: 0, duration: 0.12 },
              { freq: 587.33, offset: 0.13, duration: 0.18 },
            ];
      let endAt = now;
      for (const note of notes) {
        const osc = audioContext.createOscillator();
        const gain = audioContext.createGain();
        osc.type = "sine";
        osc.frequency.setValueAtTime(note.freq, now + note.offset);
        gain.gain.setValueAtTime(0.0001, now + note.offset);
        gain.gain.exponentialRampToValueAtTime(0.08, now + note.offset + 0.02);
        gain.gain.exponentialRampToValueAtTime(0.0001, now + note.offset + note.duration);
        osc.connect(gain);
        gain.connect(audioContext.destination);
        osc.start(now + note.offset);
        osc.stop(now + note.offset + note.duration + 0.02);
        endAt = Math.max(endAt, now + note.offset + note.duration + 0.02);
      }
      playingUntil.set(kind, endAt);
      return true;
    } catch {
      return false;
    }
  };

  const setBadge = (count: number) => {
    const doc = getBrowserHost().document;
    if (!doc?.createElement || !doc.head?.append) return;
    try {
      if (count > 0) {
        const canvas = doc.createElement("canvas") as DomCanvasLike | null;
        if (!canvas || typeof canvas.getContext !== "function") return;
        canvas.width = 64;
        canvas.height = 64;
        const ctx = canvas.getContext("2d");
        if (!ctx) return;
        ctx.fillStyle = "#e5484d";
        ctx.beginPath();
        ctx.arc(32, 32, 28, 0, Math.PI * 2);
        ctx.fill();
        ctx.fillStyle = "white";
        ctx.font = `600 ${count > 9 ? 30 : 40}px "Segoe UI", sans-serif`;
        ctx.textAlign = "center";
        ctx.textBaseline = "middle";
        ctx.fillText(count > 9 ? "9+" : String(count), 32, 34);
        const image = canvas.toDataURL("image/png");
        if (!badgeFavicon) {
          originalFavicon = doc.querySelector?.('link[rel="icon"]') ?? null;
          const link = doc.createElement("link") as DomIconElementLike;
          link.rel = "icon";
          link.type = "image/png";
          if (link.sizes) link.sizes.value = "64x64";
          originalFavicon?.remove?.();
          doc.head.append(link);
          badgeFavicon = link;
        }
        badgeFavicon.href = image;
      } else if (badgeFavicon) {
        badgeFavicon.remove?.();
        badgeFavicon = null;
        if (originalFavicon) {
          doc.head.append(originalFavicon);
          originalFavicon = null;
        }
      }
    } catch {
      // Non-DOM hosts do not expose favicon manipulation.
    }
  };

  // Use NSH's host focus state, including native windows. A focus change
  // alone must not replay a previously observed thread transition.
  const isWindowFocused = () => untracked(() => lifecycle() === "active");

  const focusWindow = () => {
    const host = getBrowserHost();
    try {
      if (typeof host.window?.focus === "function") {
        host.window.focus();
      } else {
        host.focus?.();
      }
    } catch {
      // Focus is unavailable outside browser hosts.
    }
  };

  const isWindows = () => {
    const platform = getBrowserHost().navigator?.platform ?? "";
    return /win/i.test(platform);
  };

  return {
    getPermission,
    requestPermission,
    showSystemNotification,
    unlockAudio,
    playSound,
    setBadge,
    isWindowFocused,
    focusWindow,
    isWindows,
  };
}

// --- observation & deduplication gate -------------------------------------

export interface ThreadNotificationObservation {
  readonly status: ThreadStatus;
  readonly attention: string | null;
  readonly attentionKind: Exclude<ThreadNotificationKind, "completion"> | null;
  readonly requestId: string | null;
  readonly settled: boolean;
  readonly hasConfirmedCompletion: boolean;
  readonly completionKey: string | null;
  readonly completedAtMs: number | null;
  readonly isUnread: boolean;
  readonly projectId: ProjectId;
  readonly title: string;
  readonly archived: boolean;
  readonly isSubagent: boolean;
}

export function buildThreadNotificationObservation(
  thread: ThreadShell,
  detail: ThreadDetail | null,
  isUnread: boolean,
): ThreadNotificationObservation {
  let attention: string | null = null;
  let attentionKind: Exclude<ThreadNotificationKind, "completion"> | null = null;
  let requestId: string | null = null;

  const pendingRequests =
    detail?.pendingRequests.filter((req) => req.status === "pending") ?? [];
  if (pendingRequests.length > 0) {
    // Prefer the most recent pending request so chained questions/approvals stay distinct.
    const latestRequest = pendingRequests[pendingRequests.length - 1]!;
    attentionKind = latestRequest.kind === "user-input" ? "input" : "approval";
    requestId = latestRequest.id;
    attention = `${attentionKind}:${latestRequest.id}`;
  } else if (detail !== null) {
    const delegatedAttention = detail.delegatedTasks.find(
      (task) =>
        (task.hasPendingQuestion || task.hasPendingApproval) &&
        task.status !== "completed" &&
        task.status !== "failed" &&
        task.status !== "cancelled",
    );
    if (delegatedAttention !== undefined) {
      attentionKind = delegatedAttention.hasPendingQuestion ? "input" : "approval";
      requestId = `delegated:${delegatedAttention.taskId}:${attentionKind}`;
      attention = `${attentionKind}:${requestId}`;
    }
  }

  const latestRun =
    detail !== null && thread.latestRunId !== null
      ? detail.runs.find((run) => run.id === thread.latestRunId)
      : undefined;

  if (attention === null) {
    if (thread.status === "waiting_approval" || thread.pendingRequestCount > 0) {
      attentionKind = "approval";
      requestId = null;
      attention = `${thread.latestRunId ?? ""}:approval:${thread.pendingRequestCount}`;
    } else if (thread.status === "error") {
      attentionKind = "failed";
      requestId = null;
      attention = `${thread.latestRunId ?? ""}:failed:${thread.lastError ?? ""}`;
    } else if (thread.status === "idle" && latestRun?.status === "failed") {
      attentionKind = "failed";
      requestId = null;
      attention = `${latestRun.id}:failed:${latestRun.error ?? ""}`;
    }
  }

  let settled = false;
  let hasConfirmedCompletion = false;
  let completionKey: string | null = null;
  let completedAtMs: number | null = null;

  if (attention === null && thread.status === "idle") {
    if (latestRun !== undefined) {
      if (latestRun.status === "completed") {
        settled = true;
        hasConfirmedCompletion = true;
        completionKey = latestRun.id;
        completedAtMs =
          parseFiniteIso(latestRun.completedAt) ?? parseFiniteIso(thread.updatedAt);
      }
    } else {
      settled = true;
      hasConfirmedCompletion = false;
      completionKey = thread.latestRunId ?? thread.updatedAt;
      completedAtMs = parseFiniteIso(thread.updatedAt);
    }
  }

  return {
    status: thread.status,
    attention,
    attentionKind,
    requestId,
    settled,
    hasConfirmedCompletion,
    completionKey,
    completedAtMs,
    isUnread,
    projectId: thread.projectId,
    title: thread.title,
    archived: thread.archivedAt !== null,
    isSubagent: thread.lineage.relationshipToParent === "subagent",
  };
}

export interface SnoozeWindow {
  readonly snoozedAtMs: number;
  readonly snoozedUntilMs: number;
}

/**
 * Returns `true` when completion notifications must be suppressed because the
 * thread is snoozed now OR because the completion landed during a snooze window
 * whose record just expired before the update was processed.
 */
export function isSnoozedForCompletionNotification(
  thread: ThreadShell,
  record: ThreadSnoozeRecord | undefined,
  lastWindow: SnoozeWindow | undefined,
  completedAtMs: number | null,
  nowMs: number,
): boolean {
  if (isEffectivelySnoozedLocal(thread, record, nowMs)) return true;
  const activeWindow: SnoozeWindow | null = (() => {
    if (record !== undefined) {
      const snoozedAtMs = parseFiniteIso(record.snoozedAt);
      const snoozedUntilMs = parseFiniteIso(record.snoozedUntil);
      if (snoozedAtMs !== null && snoozedUntilMs !== null) {
        return { snoozedAtMs, snoozedUntilMs };
      }
    }
    return lastWindow ?? null;
  })();
  if (activeWindow === null || completedAtMs === null) return false;
  return (
    completedAtMs >= activeWindow.snoozedAtMs &&
    completedAtMs < activeWindow.snoozedUntilMs
  );
}

/**
 * Tracks deduplicated attention and completion transitions per thread key.
 * - First sighting establishes baseline without emitting.
 * - Attention keys backed by `requestId` announce once per pending request.
 * - Shell-to-detail hydration for an already-announced waiting request does
 *   not emit a duplicate alert.
 * - Archived/quiet/snoozed completions are marked handled so waking later
 *   never replays a stale completion alert.
 */
export function createThreadNotificationGate<Key>(
  notify: (key: Key, kind: ThreadNotificationKind) => void,
) {
  const handledCompletions = new Map<Key, Set<string>>();
  const attended = new Map<Key, Set<string>>();

  const markCompletionHandled = (key: Key, completionKey: string | null) => {
    if (completionKey === null) return;
    let seen = handledCompletions.get(key);
    if (!seen) {
      seen = new Set();
      handledCompletions.set(key, seen);
    }
    seen.add(completionKey);
  };

  const hasHandledCompletion = (key: Key, completionKey: string | null): boolean => {
    if (completionKey === null) return true;
    return handledCompletions.get(key)?.has(completionKey) === true;
  };

  const recordAttention = (
    key: Key,
    prior: ThreadNotificationObservation | undefined,
    next: ThreadNotificationObservation,
  ): boolean => {
    if (next.attention === null || next.attentionKind === null) {
      attended.delete(key);
      return false;
    }
    let seen = attended.get(key);
    if (!seen) {
      seen = new Set();
      attended.set(key, seen);
    }
    if (next.requestId === null) {
      if (prior?.attention === next.attention) return false;
      seen.add(next.attention);
      return true;
    }
    if (seen.has(next.attention)) return false;
    seen.add(next.attention);
    // Avoid double-buzzing when detail hydrates for a pending request already
    // announced from shell-only `waiting_approval` state.
    if (
      prior !== undefined &&
      prior.requestId === null &&
      prior.attention !== null &&
      prior.attentionKind === "approval" &&
      (next.attentionKind === "approval" || next.attentionKind === "input")
    ) {
      return false;
    }
    return true;
  };

  return {
    observe(
      key: Key,
      prior: ThreadNotificationObservation | undefined,
      next: ThreadNotificationObservation,
      options: {
        readonly archived: boolean;
        readonly quiet: boolean;
        readonly completionSnoozed: boolean;
        readonly attentionSnoozed: boolean;
      },
    ): void {
      const freshAttention = recordAttention(key, prior, next);
      if (!prior) {
        if (next.settled) markCompletionHandled(key, next.completionKey);
        return;
      }
      if (options.archived) {
        if (next.settled) markCompletionHandled(key, next.completionKey);
        return;
      }
      if (freshAttention && next.attentionKind !== null) {
        if (options.quiet) return;
        // Approvals/inputs always wake early; stale errors before snoozedAt stay suppressed.
        if (next.attentionKind === "failed" && options.attentionSnoozed) return;
        notify(key, next.attentionKind);
        return;
      }
      if (options.quiet || options.completionSnoozed) {
        if (next.settled) markCompletionHandled(key, next.completionKey);
        return;
      }
      if (!next.settled || next.completionKey === null) return;
      if (hasHandledCompletion(key, next.completionKey)) return;
      if (!next.hasConfirmedCompletion && prior.status !== "running") return;
      markCompletionHandled(key, next.completionKey);
      notify(key, "completion");
    },
    retain(keys: ReadonlySet<Key>): void {
      for (const key of handledCompletions.keys()) {
        if (!keys.has(key)) handledCompletions.delete(key);
      }
      for (const key of attended.keys()) {
        if (!keys.has(key)) attended.delete(key);
      }
    },
    delete(key: Key): void {
      handledCompletions.delete(key);
      attended.delete(key);
    },
    clear(): void {
      handledCompletions.clear();
      attended.clear();
    },
  };
}

// --- coordinator -----------------------------------------------------------

export interface InAppNotificationItem {
  readonly id: string;
  readonly tag: string;
  readonly environmentId: EnvironmentId;
  readonly projectId: ProjectId;
  readonly threadId: ThreadId;
  readonly kind: ThreadNotificationKind;
  readonly title: string;
  readonly body: string;
  readonly createdAtMs: number;
}

export interface NotificationObservedEnvironment {
  readonly environmentId: EnvironmentId;
  readonly connectionState: ConnectionState;
  readonly threads: readonly ThreadShell[];
  readonly getThreadDetail: (threadId: ThreadId) => ThreadDetail | null;
  readonly isThreadUnread: (threadId: ThreadId) => boolean;
}

export interface NotificationObserveSnapshot {
  readonly environments: readonly NotificationObservedEnvironment[];
  readonly activeEnvironmentId: EnvironmentId | null;
  readonly activeThreadId: ThreadId | null;
  readonly scopedProject: {
    readonly environmentId: EnvironmentId;
    readonly projectId: ProjectId;
  } | null;
  readonly snoozeEntries: Readonly<Record<string, ThreadSnoozeRecord>>;
  readonly nowMs: number;
  readonly preferences: ThreadNotificationPreferences;
}

export interface ThreadNotificationCoordinatorOptions {
  readonly capabilities: NotificationCapabilities;
  readonly onOpenThread: (
    environmentId: EnvironmentId,
    projectId: ProjectId,
    threadId: ThreadId,
  ) => void;
  readonly completionAutoDismissMs?: number;
  readonly maxToasts?: number;
}

export interface ThreadNotificationCoordinator {
  readonly toasts: Accessor<readonly InAppNotificationItem[]>;
  readonly pendingCount: Accessor<number>;
  observe(snapshot: NotificationObserveSnapshot): void;
  syncPreferences(prefs: ThreadNotificationPreferences): void;
  handleEnvironmentForgotten(environmentId: EnvironmentId): void;
  handleWindowFocus(): void;
  dismissToast(toastId: string): void;
  clearAll(): void;
  dispose(): void;
}

interface PendingSystemEntry {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly threadKey: string;
  readonly handle: SystemNotificationHandle;
}

const DEFAULT_MAX_TOASTS = 4;
const DEFAULT_COMPLETION_AUTO_DISMISS_MS = 10_000;

export function createThreadNotificationCoordinator(
  options: ThreadNotificationCoordinatorOptions,
): ThreadNotificationCoordinator {
  const maxToasts = options.maxToasts ?? DEFAULT_MAX_TOASTS;
  const completionAutoDismissMs =
    options.completionAutoDismissMs ?? DEFAULT_COMPLETION_AUTO_DISMISS_MS;
  const caps = options.capabilities;

  const toasts = signal<InAppNotificationItem[]>([]);
  const pendingCount = signal(0);

  let currentPrefs: ThreadNotificationPreferences = DEFAULT_NOTIFICATION_PREFERENCES;
  let lastBadgeCount = 0;
  let notificationSequence = 0;
  let toastSequence = 0;

  const pendingSystem = new Map<string, PendingSystemEntry>();
  const toastTimers = new Map<string, ReturnType<typeof setTimeout>>();
  const previousByEnv = new Map<EnvironmentId, Map<ThreadId, ThreadNotificationObservation>>();
  const reconnectingEnvs = new Set<EnvironmentId>();
  const recentSnoozeWindows = new Map<string, SnoozeWindow>();
  const wasUnreadByKey = new Map<string, boolean>();
  const latestSnapshotState = {
    activeEnvironmentId: null as EnvironmentId | null,
    activeThreadId: null as ThreadId | null,
    scopedProject: null as { environmentId: EnvironmentId; projectId: ProjectId } | null,
    nowMs: 0,
  };

  const syncBadge = () => {
    const count = pendingSystem.size;
    pendingCount.set(count);
    if (count === lastBadgeCount) return;
    lastBadgeCount = count;
    caps.setBadge(count);
  };

  const clearToastTimer = (toastId: string) => {
    const timer = toastTimers.get(toastId);
    if (timer !== undefined) {
      clearTimeout(timer);
      toastTimers.delete(toastId);
    }
  };

  const closeToastsMatching = (predicate: (item: InAppNotificationItem) => boolean) => {
    const current = toasts();
    const kept: InAppNotificationItem[] = [];
    let removed = false;
    for (const item of current) {
      if (predicate(item)) {
        clearToastTimer(item.id);
        removed = true;
      } else {
        kept.push(item);
      }
    }
    if (removed) toasts.set(kept);
  };

  const closePendingMatching = (predicate: (entry: PendingSystemEntry) => boolean) => {
    let changed = false;
    for (const [tag, entry] of pendingSystem) {
      if (!predicate(entry)) continue;
      entry.handle.close();
      pendingSystem.delete(tag);
      changed = true;
    }
    if (changed) syncBadge();
  };

  const closePendingForThread = (environmentId: EnvironmentId, threadId: ThreadId) => {
    const key = threadIdentityKey(environmentId, threadId);
    closePendingMatching((entry) => entry.threadKey === key);
    closeToastsMatching(
      (item) => item.environmentId === environmentId && item.threadId === threadId,
    );
  };

  const clearAllPendingSystem = () => {
    if (pendingSystem.size === 0) return;
    for (const entry of pendingSystem.values()) {
      entry.handle.close();
    }
    pendingSystem.clear();
    syncBadge();
  };

  const clearAllToasts = () => {
    for (const timer of toastTimers.values()) clearTimeout(timer);
    toastTimers.clear();
    if (toasts().length > 0) toasts.set([]);
  };

  const inScope = (environmentId: EnvironmentId, projectId: ProjectId) => {
    const scoped = latestSnapshotState.scopedProject;
    return (
      scoped === null ||
      (scoped.environmentId === environmentId && scoped.projectId === projectId)
    );
  };

  const presentNotification = (
    environmentId: EnvironmentId,
    threadId: ThreadId,
    observation: ThreadNotificationObservation,
    kind: ThreadNotificationKind,
  ) => {
    if (observation.archived || observation.isSubagent) return;
    if (!inScope(environmentId, observation.projectId)) return;
    const isActiveThread =
      latestSnapshotState.activeEnvironmentId === environmentId &&
      latestSnapshotState.activeThreadId === threadId;
    if (isActiveThread && caps.isWindowFocused()) return;

    const { mode, inAppEnabled, onlyWhenNeeded } = currentPrefs;
    const effectiveMode: NotificationMode =
      kind === "completion" && onlyWhenNeeded ? "off" : mode;
    const title = NOTIFICATION_TITLES[kind];
    const body = observation.title;
    const tag = threadNotificationTag(environmentId, threadId);

    // Play sound only when the user explicitly enabled a sound mode.
    if (hasNotificationSound(effectiveMode)) {
      const soundKind = soundKindForNotification(kind);
      void Promise.resolve(
        caps.playSound(soundKind, () => {
          const active = currentPrefs;
          const activeEffective =
            kind === "completion" && active.onlyWhenNeeded ? "off" : active.mode;
          return hasNotificationSound(activeEffective);
        }),
      ).catch(() => undefined);
    }

    const windowFocused = caps.isWindowFocused();
    if (inAppEnabled && windowFocused && !isActiveThread) {
      toastSequence += 1;
      const toastId = `toast-${toastSequence}`;
      const nextItem: InAppNotificationItem = {
        id: toastId,
        tag,
        environmentId,
        projectId: observation.projectId,
        threadId,
        kind,
        title,
        body,
        createdAtMs: latestSnapshotState.nowMs,
      };
      const existing = toasts();
      const deduped: InAppNotificationItem[] = [];
      for (const item of existing) {
        if (item.tag === tag) {
          clearToastTimer(item.id);
        } else {
          deduped.push(item);
        }
      }
      deduped.push(nextItem);
      while (deduped.length > maxToasts) {
        const dropped = deduped.shift();
        if (dropped) clearToastTimer(dropped.id);
      }
      toasts.set(deduped);
      if (kind === "completion" && completionAutoDismissMs > 0) {
        const timer = setTimeout(() => {
          toastTimers.delete(toastId);
          closeToastsMatching((item) => item.id === toastId);
        }, completionAutoDismissMs);
        toastTimers.set(toastId, timer);
      }
      return;
    }

    if (
      !hasDesktopNotifications(effectiveMode) ||
      windowFocused ||
      caps.getPermission() !== "granted"
    ) {
      return;
    }

    notificationSequence += 1;
    const osTag = caps.isWindows() ? `${tag}-${notificationSequence}` : tag;
    const handle = caps.showSystemNotification({
      title,
      body,
      tag: osTag,
      silent: true,
      requireInteraction: kind === "completion" && caps.isWindows(),
    });
    if (handle === null) return;

    const existing = pendingSystem.get(tag);
    if (existing !== undefined) {
      existing.handle.close();
    }
    const key = threadIdentityKey(environmentId, threadId);
    pendingSystem.set(tag, { environmentId, threadId, threadKey: key, handle });
    syncBadge();

    handle.onClick(() => {
      closePendingForThread(environmentId, threadId);
      caps.focusWindow();
      options.onOpenThread(environmentId, observation.projectId, threadId);
    });
  };

  const gate = createThreadNotificationGate<string>((key, kind) => {
    const parsed = parseIdentityKey(key);
    if (parsed === null) return;
    const envPrev = previousByEnv.get(parsed.environmentId);
    const observation = envPrev?.get(parsed.threadId);
    if (!observation) return;
    presentNotification(parsed.environmentId, parsed.threadId, observation, kind);
  });

  const recordSnoozeWindows = (
    snoozeEntries: Readonly<Record<string, ThreadSnoozeRecord>>,
  ) => {
    for (const [key, record] of Object.entries(snoozeEntries)) {
      const snoozedAtMs = parseFiniteIso(record.snoozedAt);
      const snoozedUntilMs = parseFiniteIso(record.snoozedUntil);
      if (snoozedAtMs === null || snoozedUntilMs === null) continue;
      recentSnoozeWindows.set(key, { snoozedAtMs, snoozedUntilMs });
    }
  };

  const syncPreferences = (prefs: ThreadNotificationPreferences) => {
    const prev = currentPrefs;
    currentPrefs = prefs;
    if (prev.mode !== prefs.mode && !hasDesktopNotifications(prefs.mode)) {
      clearAllPendingSystem();
    }
    if (prev.inAppEnabled && !prefs.inAppEnabled) {
      clearAllToasts();
    }
  };

  const observe = (snapshot: NotificationObserveSnapshot) => {
    syncPreferences(snapshot.preferences);
    latestSnapshotState.activeEnvironmentId = snapshot.activeEnvironmentId;
    latestSnapshotState.activeThreadId = snapshot.activeThreadId;
    latestSnapshotState.scopedProject = snapshot.scopedProject;
    latestSnapshotState.nowMs = snapshot.nowMs;

    recordSnoozeWindows(snapshot.snoozeEntries);

    const activeEnvIds = new Set<EnvironmentId>();
    const liveKeys = new Set<string>();
    const notificationsActive =
      snapshot.preferences.mode !== "off" || snapshot.preferences.inAppEnabled;

    const transitions: Array<{
      key: string;
      prior: ThreadNotificationObservation | undefined;
      next: ThreadNotificationObservation;
      thread: ThreadShell;
      environmentId: EnvironmentId;
    }> = [];

    for (const env of snapshot.environments) {
      activeEnvIds.add(env.environmentId);
      if (env.connectionState !== "connected") {
        reconnectingEnvs.add(env.environmentId);
        // Keep previously seen threads so reconnect re-baselines cleanly.
        continue;
      }
      const wasReconnecting = reconnectingEnvs.delete(env.environmentId);
      const prevMap = previousByEnv.get(env.environmentId) ?? new Map();
      const nextMap = new Map<ThreadId, ThreadNotificationObservation>();

      for (const thread of env.threads) {
        const key = threadIdentityKey(env.environmentId, thread.id);
        liveKeys.add(key);
        const detail = env.getThreadDetail(thread.id);
        const unread = env.isThreadUnread(thread.id);
        const obs = buildThreadNotificationObservation(thread, detail, unread);
        nextMap.set(thread.id, obs);

        // Close pending alerts when the thread is opened, read elsewhere, archived, or out of scope.
        const wasUnread = wasUnreadByKey.get(key) === true;
        wasUnreadByKey.set(key, unread);
        const isOpened =
          snapshot.activeEnvironmentId === env.environmentId &&
          snapshot.activeThreadId === thread.id;
        const readTransition = wasUnread && !unread;
        const outOfScope = !inScope(env.environmentId, thread.projectId);
        if (isOpened || readTransition || obs.archived || obs.isSubagent || outOfScope) {
          closePendingForThread(env.environmentId, thread.id);
        }

        if (wasReconnecting) {
          // On reconnect, refresh baseline without replaying notifications for already-seen rows.
          continue;
        }
        transitions.push({
          key,
          prior: prevMap.get(thread.id),
          next: obs,
          thread,
          environmentId: env.environmentId,
        });
      }

      previousByEnv.set(env.environmentId, nextMap);
    }

    // Prune environments that disappeared.
    for (const envId of [...previousByEnv.keys()]) {
      if (activeEnvIds.has(envId)) continue;
      handleEnvironmentForgotten(envId);
    }
    for (const envId of [...reconnectingEnvs]) {
      if (!activeEnvIds.has(envId)) reconnectingEnvs.delete(envId);
    }

    // Close pending notifications / toasts for threads removed from connected snapshots.
    // Reconnecting environments keep their existing pending alerts and gate state intact.
    const isThreadLiveOrReconnecting = (environmentId: EnvironmentId, key: string) =>
      reconnectingEnvs.has(environmentId) || liveKeys.has(key);
    closePendingMatching(
      (entry) => !isThreadLiveOrReconnecting(entry.environmentId, entry.threadKey),
    );
    closeToastsMatching(
      (item) =>
        !isThreadLiveOrReconnecting(
          item.environmentId,
          threadIdentityKey(item.environmentId, item.threadId),
        ),
    );
    const retainedKeys = new Set(liveKeys);
    for (const envId of reconnectingEnvs) {
      const prevMap = previousByEnv.get(envId);
      if (!prevMap) continue;
      for (const threadId of prevMap.keys()) {
        retainedKeys.add(threadIdentityKey(envId, threadId));
      }
    }
    gate.retain(retainedKeys);
    for (const key of [...wasUnreadByKey.keys()]) {
      if (!retainedKeys.has(key)) wasUnreadByKey.delete(key);
    }
    for (const key of [...recentSnoozeWindows.keys()]) {
      if (!retainedKeys.has(key) && !(key in snapshot.snoozeEntries)) {
        recentSnoozeWindows.delete(key);
      }
    }

    for (const item of transitions) {
      const record = snapshot.snoozeEntries[item.key];
      const lastWindow = recentSnoozeWindows.get(item.key);
      const completionSnoozed = isSnoozedForCompletionNotification(
        item.thread,
        record,
        lastWindow,
        item.next.completedAtMs,
        snapshot.nowMs,
      );
      const attentionSnoozed = isEffectivelySnoozedLocal(
        item.thread,
        record,
        snapshot.nowMs,
      );
      gate.observe(item.key, item.prior, item.next, {
        archived: item.next.archived || item.next.isSubagent,
        quiet: !notificationsActive || !inScope(item.environmentId, item.next.projectId),
        completionSnoozed,
        attentionSnoozed,
      });
    }
  };

  const handleEnvironmentForgotten = (environmentId: EnvironmentId) => {
    const prevMap = previousByEnv.get(environmentId);
    if (prevMap) {
      for (const threadId of prevMap.keys()) {
        const key = threadIdentityKey(environmentId, threadId);
        gate.delete(key);
        recentSnoozeWindows.delete(key);
        wasUnreadByKey.delete(key);
      }
      previousByEnv.delete(environmentId);
    }
    reconnectingEnvs.delete(environmentId);
    closePendingMatching((entry) => entry.environmentId === environmentId);
    closeToastsMatching((item) => item.environmentId === environmentId);
  };

  const handleWindowFocus = () => {
    if (hasDesktopNotifications(currentPrefs.mode)) {
      clearAllPendingSystem();
    }
    const activeEnvId = latestSnapshotState.activeEnvironmentId;
    const activeThreadId = latestSnapshotState.activeThreadId;
    if (activeEnvId !== null && activeThreadId !== null) {
      closePendingForThread(activeEnvId, activeThreadId);
    }
  };

  const dismissToast = (toastId: string) => {
    closeToastsMatching((item) => item.id === toastId);
  };

  const clearAll = () => {
    clearAllPendingSystem();
    clearAllToasts();
  };

  const dispose = () => {
    for (const entry of pendingSystem.values()) {
      entry.handle.close();
    }
    pendingSystem.clear();
    for (const timer of toastTimers.values()) clearTimeout(timer);
    toastTimers.clear();
    toasts.set([]);
    if (lastBadgeCount !== 0) {
      lastBadgeCount = 0;
      caps.setBadge(0);
    }
    pendingCount.set(0);
    gate.clear();
    previousByEnv.clear();
    reconnectingEnvs.clear();
    recentSnoozeWindows.clear();
    wasUnreadByKey.clear();
  };

  return {
    toasts,
    pendingCount,
    observe,
    syncPreferences,
    handleEnvironmentForgotten,
    handleWindowFocus,
    dismissToast,
    clearAll,
    dispose,
  };
}

function parseIdentityKey(
  key: string,
): { environmentId: EnvironmentId; threadId: ThreadId } | null {
  try {
    const parsed = JSON.parse(key) as unknown;
    if (
      Array.isArray(parsed) &&
      parsed.length === 2 &&
      typeof parsed[0] === "string" &&
      typeof parsed[1] === "string"
    ) {
      return { environmentId: parsed[0], threadId: parsed[1] };
    }
    return null;
  } catch {
    return null;
  }
}

/** One device preference owner across sidebar remounts and the settings editor. */
export function createNotificationSettings(
  capabilities = createBrowserNotificationCapabilities(),
  storage: AsyncStorageLike = nshNotificationStorage,
) {
  const preferences = signal<ThreadNotificationPreferences>(DEFAULT_NOTIFICATION_PREFERENCES);
  const permission = signal<NotificationPermissionState>(capabilities.getPermission());
  const message = signal<string | null>(null);
  let version = 0;
  let request = 0;
  let disposed = false;
  cleanup(() => { disposed = true; });
  void loadNotificationPreferences(storage).then(value => {
    if (!disposed && !version) preferences.set(value);
  });

  const update = async (patch: Partial<ThreadNotificationPreferences>) => {
    const seq = ++version;
    const next = { ...preferences(), ...patch };
    preferences.set(next);
    const saved = await saveNotificationPreferences(next, storage);
    if (!disposed && seq === version) {
      message.set(saved ? null : "Changes apply for this session only. Device storage failed.");
    }
  };

  const selectMode = async (mode: NotificationMode) => {
    const seq = ++request;
    message.set(null);
    const result = await applyNotificationModeChange(mode, capabilities);
    if (disposed || seq !== request) return;
    if (!result.ok) {
      permission.set(result.permissionState === "error" ? capabilities.getPermission() : result.permissionState);
      message.set(result.message);
      return;
    }
    permission.set(result.permissionState);
    await update({ mode: result.mode });
  };
  return { capabilities, preferences, permission, message, selectMode, update };
}

export type NotificationSettings = ReturnType<typeof createNotificationSettings>;
