import {
  cleanup,
  lifecycle,
  Notifications,
  platform as nshPlatform,
  signal,
  untracked,
  Storage,
  type Accessor,
  type NotificationPermission,
  type NotificationPress,
  type NotificationsEvent,
  type ShowNotificationOptions,
} from "nsh";
import { currentWindow, isAvailable as isDesktopAvailable } from "nsh/desktop";

import type {
  EnvironmentId,
  PendingAttentionItem,
  ProjectId,
  ThreadDetail,
  ThreadId,
  ThreadShell,
  ThreadStatus,
} from "../contracts";
import { attentionItemKey, type AttentionKey } from "./needsYouLogic";
import type { ConnectionState } from "../runtime";
import { threadIdentityKey } from "./sidebarOrganization";
import { isThreadUnreadEffective } from "../runtime/environmentStore";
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

export type ThreadNotificationKind =
  | "completion"
  | "failed"
  | "approval"
  | "input"
  | "secret"
  | "paused"
  | "summary"
  | "acceptance";
export type NotificationSoundKind = "completion" | "input";

export const NOTIFICATION_TITLES: Readonly<Record<ThreadNotificationKind, string>> = {
  completion: "Thread completed",
  failed: "Thread failed",
  approval: "Approval needed",
  input: "Input needed",
  secret: "Secret requested",
  paused: "Topic paused",
  summary: "Summary interrupted",
  acceptance: "Decision needed",
};

/**
 * How loudly an event may reach the user:
 * - `log`: never alerts; stays visible where it already lives (Needs You, timeline).
 * - `quiet`: in-app toast; desktop/sound only when "Only when needed" is off.
 * - `interrupt`: in-app toast, desktop banner and sound per the notification mode.
 */
export type AttentionLevel = "log" | "quiet" | "interrupt";

const LEVEL_RANK: Readonly<Record<AttentionLevel, number>> = { log: 0, quiet: 1, interrupt: 2 };

/**
 * Deterministic tier for a server-projected attention item. Decided only from typed
 * fields (kind, pause reason, recovery run), never from model-written text.
 */
export function attentionLevel(
  item: Pick<PendingAttentionItem, "requestKind" | "pauseReason" | "interruptedSummary">,
): AttentionLevel {
  switch (item.requestKind) {
    case "automation_paused":
      // A person paused it on purpose; only an exhausted auto-turn budget blocks them unexpectedly.
      return item.pauseReason === "auto_turn_budget" ? "interrupt" : "log";
    case "summary_interrupted":
      // A queued or running re-summarize turn is already fixing it.
      return item.interruptedSummary?.recoveryRunId !== undefined ? "quiet" : "interrupt";
    case "acceptance_decision":
      return "interrupt";
    default:
      return "interrupt";
  }
}

export function attentionNotificationKind(
  item: Pick<PendingAttentionItem, "requestKind">,
): ThreadNotificationKind {
  switch (item.requestKind) {
    case "user_input":
      return "input";
    case "secret_request":
      return "secret";
    case "automation_paused":
      return "paused";
    case "summary_interrupted":
      return "summary";
    case "acceptance_decision":
      return "acceptance";
    default:
      return "approval";
  }
}

export function soundKindForLevel(level: Exclude<AttentionLevel, "log">): NotificationSoundKind {
  return level === "quiet" ? "completion" : "input";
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
  readonly target?: NotificationTarget;
}

export interface SystemNotificationHandle {
  close(): void;
  onClick(handler: () => void): void;
}

export interface NotificationHostContext {
  readonly isDesktop?: boolean;
  readonly os?: string;
}

export interface NativeNotificationsLike {
  permission(): Promise<NotificationPermission>;
  requestPermission(): Promise<NotificationPermission>;
  show(options: ShowNotificationOptions): Promise<boolean>;
  close(id: string): Promise<void>;
  closeAll(): Promise<void>;
  setBadge(count: number): Promise<void>;
  on(event: NotificationsEvent, listener: (press: NotificationPress) => void): () => void;
}

export interface BrowserNotificationCapabilitiesOptions {
  readonly native?: NativeNotificationsLike | null;
  readonly hostContext?: NotificationHostContext;
}

export interface NotificationCapabilities {
  readonly hostContext?: NotificationHostContext;
  getPermission(): NotificationPermissionState;
  refreshPermission?(): Promise<NotificationPermissionState>;
  requestPermission(): Promise<Exclude<NotificationPermissionState, "default">>;
  showSystemNotification(request: SystemNotificationRequest): SystemNotificationHandle | null;
  onPress?(handler: (target: NotificationTarget) => void): () => void;
  unlockAudio(): void;
  playSound(kind: NotificationSoundKind, shouldPlay: () => boolean): Promise<boolean> | boolean;
  setBadge(count: number): void;
  isWindowFocused(): boolean;
  focusWindow(): void;
  isWindows(): boolean;
}

const NOTIFICATION_ID_PREFIX = "cgear:";
const MAX_CLICK_HANDLERS = 200;

export function encodeNotificationId(
  tag: string,
  target?: NotificationTarget,
  useShortTag = false,
): string {
  if (useShortTag || !target) return tag;
  const payload =
    target.attentionKey !== null
      ? [target.environmentId, target.projectId ?? "", target.threadId, target.attentionKey]
      : [target.environmentId, target.projectId ?? "", target.threadId];
  return `${NOTIFICATION_ID_PREFIX}${JSON.stringify(payload)}`;
}

export function decodeNotificationId(id: string): NotificationTarget | null {
  if (!id.startsWith(NOTIFICATION_ID_PREFIX)) return null;
  try {
    const parsed = JSON.parse(id.slice(NOTIFICATION_ID_PREFIX.length)) as unknown;
    if (!Array.isArray(parsed) || (parsed.length !== 3 && parsed.length !== 4)) return null;
    const [environmentId, projectIdRaw, threadId, attentionKeyRaw] = parsed;
    if (
      typeof environmentId !== "string" ||
      environmentId === "" ||
      typeof projectIdRaw !== "string" ||
      typeof threadId !== "string" ||
      threadId === ""
    ) {
      return null;
    }
    if (parsed.length === 4 && typeof attentionKeyRaw !== "string") return null;
    return {
      environmentId,
      projectId: projectIdRaw === "" ? null : projectIdRaw,
      threadId,
      attentionKey: parsed.length === 4 ? (attentionKeyRaw as AttentionKey) : null,
    };
  } catch {
    return null;
  }
}

function getDefaultNotificationHostContext(): NotificationHostContext {
  let isDesktop = false;
  try {
    isDesktop = Boolean(isDesktopAvailable);
  } catch {
    isDesktop = false;
  }
  let os: string | undefined;
  try {
    if (typeof nshPlatform?.os === "string") {
      os = nshPlatform.os;
    }
  } catch {
    os = undefined;
  }
  return { isDesktop, os };
}

function getDefaultNativeNotifications(): NativeNotificationsLike | null {
  try {
    if (typeof Notifications !== "object" || Notifications === null) return null;
    if (
      typeof Notifications.permission !== "function" ||
      typeof Notifications.requestPermission !== "function" ||
      typeof Notifications.show !== "function"
    ) {
      return null;
    }
    return Notifications;
  } catch {
    return null;
  }
}

export function resolvePermissionDeniedMessage(
  state: Exclude<NotificationPermissionState, "granted" | "default"> | "error",
  context?: NotificationHostContext,
): string {
  const host = context ?? getDefaultNotificationHostContext();
  const isDesktop = host.isDesktop === true;
  const isMacos = host.os === "macos";

  switch (state) {
    case "insecure":
      return "Notifications need a supported browser over HTTPS, or the desktop app. Sound only is still available.";
    case "unsupported":
      if (isDesktop && isMacos) {
        return "System notifications are unavailable in this desktop build (for example, an unsigned dev build). Sound only is still available.";
      }
      if (isDesktop) {
        return "System notifications are unavailable on this platform or build. Sound only is still available.";
      }
      return "Notifications need a supported browser over HTTPS, or the desktop app. Sound only is still available.";
    case "error":
      if (isDesktop) {
        return "Notifications are unavailable in this desktop build. Sound only is still available.";
      }
      return "Notifications are unavailable in this browser. Sound only is still available.";
    case "denied":
      if (isDesktop && isMacos) {
        return "Notifications are blocked. Open System Settings → Notifications, allow C-Gear, then choose this option again. Sound only is still available.";
      }
      if (isDesktop) {
        return "Notifications are blocked. Allow notifications for C-Gear in your system settings, then choose this option again. Sound only is still available.";
      }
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
      message: resolvePermissionDeniedMessage(currentPermission, capabilities.hostContext),
    };
  }
  if (currentPermission === "denied") {
    return {
      ok: false,
      permissionState: "denied",
      message: resolvePermissionDeniedMessage("denied", capabilities.hostContext),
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
        message: resolvePermissionDeniedMessage(resolved, capabilities.hostContext),
      };
    }
    return { ok: true, mode: nextMode, permissionState: "granted" };
  } catch {
    return {
      ok: false,
      permissionState: "error",
      message: resolvePermissionDeniedMessage("error", capabilities.hostContext),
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

export function createBrowserNotificationCapabilities(
  options?: BrowserNotificationCapabilitiesOptions,
): NotificationCapabilities {
  const hostContext = options?.hostContext ?? getDefaultNotificationHostContext();
  const isDesktop = hostContext.isDesktop === true;
  const native = options?.native !== undefined ? options.native : getDefaultNativeNotifications();

  let cachedNativePermission: NotificationPermissionState = "default";
  let handleSeq = 0;
  const activeNotificationSeq = new Map<string, number>();
  const clickHandlers = new Map<string, () => void>();

  let audioContext: WebAudioContextLike | null = null;
  const playingUntil = new Map<NotificationSoundKind, number>();
  let originalFavicon: DomIconElementLike | null = null;
  let badgeFavicon: DomIconElementLike | null = null;

  const isWindows = () => {
    if (typeof hostContext.os === "string" && hostContext.os !== "") {
      return hostContext.os === "windows";
    }
    const platform = getBrowserHost().navigator?.platform ?? "";
    return /win/i.test(platform);
  };

  const mapNativePermission = (raw: unknown): NotificationPermissionState => {
    if (raw === "granted" || raw === "denied" || raw === "default") return raw;
    if (!isDesktop && !isHostSecureContext()) return "insecure";
    return "unsupported";
  };

  const setClickHandler = (id: string, handler: () => void) => {
    if (clickHandlers.has(id)) {
      clickHandlers.delete(id);
    } else if (clickHandlers.size >= MAX_CLICK_HANDLERS) {
      const oldest = clickHandlers.keys().next().value;
      if (oldest !== undefined) clickHandlers.delete(oldest);
    }
    clickHandlers.set(id, handler);
  };

  const getBrowserPermission = (): NotificationPermissionState => {
    const ctor = getNotificationCtor();
    if (ctor === null) return "unsupported";
    if (!isHostSecureContext()) return "insecure";
    return normalizePermissionValue(ctor.permission);
  };

  const getPermission = (): NotificationPermissionState => {
    if (native !== null) return cachedNativePermission;
    return getBrowserPermission();
  };

  const refreshPermission = async (): Promise<NotificationPermissionState> => {
    if (native === null) return getBrowserPermission();
    try {
      const resolved = await native.permission();
      cachedNativePermission = mapNativePermission(resolved);
    } catch {
      cachedNativePermission = "unsupported";
    }
    return cachedNativePermission;
  };

  const requestPermission = async (): Promise<Exclude<NotificationPermissionState, "default">> => {
    if (native !== null) {
      try {
        const resolved = await native.requestPermission();
        const mapped = mapNativePermission(resolved);
        cachedNativePermission = mapped;
        return mapped === "default" ? "denied" : mapped;
      } catch {
        cachedNativePermission = "unsupported";
        return "unsupported";
      }
    }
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
    if (native !== null) {
      if (cachedNativePermission !== "granted") return null;
      const id = encodeNotificationId(request.tag, request.target, isWindows()).trim();
      const title = request.title.trim();
      if (id === "" || title === "") return null;
      const seq = ++handleSeq;
      activeNotificationSeq.set(id, seq);
      try {
        const shownPromise = native.show({
          id,
          title,
          body: request.body,
          silent: request.silent,
        });
        void Promise.resolve(shownPromise).then(
          (shown) => {
            if (!shown && activeNotificationSeq.get(id) === seq) {
              activeNotificationSeq.delete(id);
              clickHandlers.delete(id);
            }
          },
          () => {
            if (activeNotificationSeq.get(id) === seq) {
              activeNotificationSeq.delete(id);
              clickHandlers.delete(id);
            }
          },
        );
      } catch {
        if (activeNotificationSeq.get(id) === seq) {
          activeNotificationSeq.delete(id);
          clickHandlers.delete(id);
        }
        return null;
      }
      return {
        close: () => {
          if (activeNotificationSeq.get(id) !== seq) return;
          activeNotificationSeq.delete(id);
          clickHandlers.delete(id);
          if (typeof native.close === "function") {
            try {
              void Promise.resolve(native.close(id)).catch(() => undefined);
            } catch {
              // Closing is best effort.
            }
          }
        },
        onClick: (handler: () => void) => {
          if (activeNotificationSeq.get(id) !== seq) return;
          setClickHandler(id, handler);
        },
      };
    }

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

  const onPress = (handler: (target: NotificationTarget) => void): (() => void) => {
    if (native === null || typeof native.on !== "function") return () => {};
    try {
      return native.on("press", (press) => {
        const clickHandler = clickHandlers.get(press.id);
        if (clickHandler !== undefined) {
          clickHandler();
          return;
        }
        const decoded = decodeNotificationId(press.id);
        if (decoded !== null) {
          handler(decoded);
        }
      });
    } catch {
      return () => {};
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

  const setFaviconBadge = (count: number) => {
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

  const setBadge = (count: number) => {
    const normalized = Number.isFinite(count) && count > 0 ? Math.floor(count) : 0;
    if (native !== null && typeof native.setBadge === "function") {
      try {
        void Promise.resolve(native.setBadge(normalized)).catch(() => undefined);
      } catch {
        // Badge updates are best effort when permission is absent or unsupported.
      }
    }
    if (!isDesktop) {
      setFaviconBadge(normalized);
    }
  };

  // Use NSH's host focus state, including native windows. A focus change
  // alone must not replay a previously observed thread transition.
  const isWindowFocused = () => untracked(() => lifecycle() === "active");

  const focusWindow = () => {
    if (isDesktop) {
      try {
        const win = currentWindow();
        if (win && typeof win.focus === "function") {
          win.focus();
          return;
        }
      } catch {
        // Fall through to host focus fallback.
      }
    }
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

  return {
    hostContext,
    getPermission,
    refreshPermission,
    requestPermission,
    showSystemNotification,
    onPress,
    unlockAudio,
    playSound,
    setBadge,
    isWindowFocused,
    focusWindow,
    isWindows,
  };
}

// --- observation & deduplication gate -------------------------------------

/**
 * Thread-level facts that drive completion and failure alerts. Approvals, input,
 * secrets, pauses and interrupted summaries come from `PendingAttentionItem`s instead.
 */
export interface ThreadNotificationObservation {
  readonly status: ThreadStatus;
  /** Identity of the current failure, or `null` when the thread has not failed. */
  readonly failure: string | null;
  readonly settled: boolean;
  readonly hasConfirmedCompletion: boolean;
  readonly completionKey: string | null;
  readonly completedAtMs: number | null;
  readonly isUnread: boolean;
  readonly projectId: ProjectId | null;
  readonly title: string;
  readonly archived: boolean;
  readonly isSubagent: boolean;
}

export function buildThreadNotificationObservation(
  thread: ThreadShell,
  detail: ThreadDetail | null,
  isUnread: boolean,
): ThreadNotificationObservation {
  const latestRun =
    detail !== null && thread.latestRunId !== null
      ? detail.runs.find((run) => run.id === thread.latestRunId)
      : undefined;

  let failure: string | null = null;
  if (thread.status === "error") {
    failure = `${thread.latestRunId ?? ""}:failed:${thread.lastError ?? ""}`;
  } else if (thread.status === "idle" && latestRun?.status === "failed") {
    failure = `${latestRun.id}:failed:${latestRun.error ?? ""}`;
  }

  let settled = false;
  let hasConfirmedCompletion = false;
  let completionKey: string | null = null;
  let completedAtMs: number | null = null;

  if (failure === null && thread.status === "idle") {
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
    failure,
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
 * Tracks deduplicated failure and completion transitions per thread key.
 * - First sighting establishes baseline without emitting.
 * - A failure announces once per failure identity.
 * - Archived/quiet/snoozed completions are marked handled so waking later
 *   never replays a stale completion alert.
 */
export function createThreadNotificationGate<Key>(
  notify: (key: Key, kind: "completion" | "failed") => void,
) {
  const handledCompletions = new Map<Key, Set<string>>();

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
      if (!prior) {
        if (next.settled) markCompletionHandled(key, next.completionKey);
        return;
      }
      if (options.archived) {
        if (next.settled) markCompletionHandled(key, next.completionKey);
        return;
      }
      if (next.failure !== null && next.failure !== prior.failure) {
        if (options.quiet || options.attentionSnoozed) return;
        notify(key, "failed");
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
    },
    delete(key: Key): void {
      handledCompletions.delete(key);
    },
    clear(): void {
      handledCompletions.clear();
    },
  };
}

// --- coordinator -----------------------------------------------------------

/** Where selecting a notification goes: the attention item when set, else the thread. */
export interface NotificationTarget {
  readonly environmentId: EnvironmentId;
  /** `null` for a peer Worker this client has no shell for. */
  readonly projectId: ProjectId | null;
  readonly threadId: ThreadId;
  readonly attentionKey: AttentionKey | null;
}

export interface InAppNotificationItem extends NotificationTarget {
  readonly id: string;
  readonly tag: string;
  readonly kind: ThreadNotificationKind;
  readonly level: Exclude<AttentionLevel, "log">;
  readonly title: string;
  readonly body: string;
  readonly createdAtMs: number;
}

export interface NotificationObservedEnvironment {
  readonly environmentId: EnvironmentId;
  readonly connectionState: ConnectionState;
  readonly threads: readonly ThreadShell[];
  readonly getThreadDetail: (threadId: ThreadId) => ThreadDetail | null;
  readonly isThreadUnread?: (threadId: ThreadId) => boolean;
  /** False until the first shell snapshot, so its items become the baseline instead of alerts. */
  readonly shellHydrated: boolean;
  readonly pendingAttention: readonly PendingAttentionItem[];
  readonly topicTitle: (topicId: PendingAttentionItem["topicId"]) => string | null;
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
  readonly onOpen: (target: NotificationTarget) => void;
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
  readonly attentionKey: AttentionKey | null;
  readonly handle: SystemNotificationHandle;
}

/** One alert to present. `body` is built from fixed templates and titles only. */
interface NotificationRequest extends NotificationTarget {
  readonly kind: ThreadNotificationKind;
  readonly level: Exclude<AttentionLevel, "log">;
  readonly body: string;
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
  const unsubscribePress = caps.onPress?.((target) => {
    caps.focusWindow();
    options.onOpen(target);
  });

  const toasts = signal<InAppNotificationItem[]>([]);
  const pendingCount = signal(0);

  let currentPrefs: ThreadNotificationPreferences = DEFAULT_NOTIFICATION_PREFERENCES;
  let lastBadgeCount = 0;
  let notificationSequence = 0;
  let toastSequence = 0;

  const pendingSystem = new Map<string, PendingSystemEntry>();
  const toastTimers = new Map<string, ReturnType<typeof setTimeout>>();
  const previousByEnv = new Map<EnvironmentId, Map<ThreadId, ThreadNotificationObservation>>();
  /** Highest level already announced (or baselined) per attention identity. */
  const attentionSeenByEnv = new Map<EnvironmentId, Map<AttentionKey, AttentionLevel>>();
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

  const closeAttention = (attentionKey: AttentionKey) => {
    closePendingMatching((entry) => entry.attentionKey === attentionKey);
    closeToastsMatching((item) => item.attentionKey === attentionKey);
  };

  const closeThreadAlertsMatching = (
    predicate: (threadKey: string, attentionKey: AttentionKey | null) => boolean,
  ) => {
    closePendingMatching((entry) => predicate(entry.threadKey, entry.attentionKey));
    closeToastsMatching((item) =>
      predicate(threadIdentityKey(item.environmentId, item.threadId), item.attentionKey),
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

  const inScope = (environmentId: EnvironmentId, projectId: ProjectId | null) => {
    const scoped = latestSnapshotState.scopedProject;
    return (
      scoped === null ||
      (scoped.environmentId === environmentId && scoped.projectId === projectId)
    );
  };

  const effectiveModeFor = (
    prefs: ThreadNotificationPreferences,
    level: Exclude<AttentionLevel, "log">,
  ): NotificationMode => (level === "quiet" && prefs.onlyWhenNeeded ? "off" : prefs.mode);

  const presentNotification = (request: NotificationRequest) => {
    const { environmentId, threadId, projectId, kind, level, attentionKey } = request;
    if (projectId !== null && !inScope(environmentId, projectId)) return;
    const isActiveThread =
      latestSnapshotState.activeEnvironmentId === environmentId &&
      latestSnapshotState.activeThreadId === threadId;
    if (isActiveThread && caps.isWindowFocused()) return;

    const { inAppEnabled } = currentPrefs;
    const effectiveMode = effectiveModeFor(currentPrefs, level);
    const title = NOTIFICATION_TITLES[kind];
    const body = request.body;
    const tag =
      attentionKey === null
        ? threadNotificationTag(environmentId, threadId)
        : threadNotificationTag(environmentId, attentionKey);

    // Play sound only when the user explicitly enabled a sound mode.
    let soundPlayed = false;
    if (hasNotificationSound(effectiveMode)) {
      try {
        const result = caps.playSound(soundKindForLevel(level), () =>
          hasNotificationSound(effectiveModeFor(currentPrefs, level)),
        );
        if (typeof result === "boolean") {
          soundPlayed = result;
        } else {
          void Promise.resolve(result).catch(() => undefined);
          soundPlayed = true;
        }
      } catch {
        soundPlayed = false;
      }
    }

    const windowFocused = caps.isWindowFocused();
    if (inAppEnabled && windowFocused && !isActiveThread) {
      toastSequence += 1;
      const toastId = `toast-${toastSequence}`;
      const nextItem: InAppNotificationItem = {
        id: toastId,
        tag,
        environmentId,
        projectId,
        threadId,
        attentionKey,
        kind,
        level,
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
      if (level === "quiet" && completionAutoDismissMs > 0) {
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
    const target: NotificationTarget = { environmentId, projectId, threadId, attentionKey };
    const handle = caps.showSystemNotification({
      title,
      body,
      tag: osTag,
      silent: !hasNotificationSound(effectiveMode) || soundPlayed,
      requireInteraction: level === "quiet" && caps.isWindows(),
      target,
    });
    if (handle === null) return;

    const existing = pendingSystem.get(tag);
    if (existing !== undefined) {
      existing.handle.close();
    }
    const key = threadIdentityKey(environmentId, threadId);
    pendingSystem.set(tag, { environmentId, threadId, threadKey: key, attentionKey, handle });
    syncBadge();

    handle.onClick(() => {
      if (attentionKey === null) closePendingForThread(environmentId, threadId);
      else closeAttention(attentionKey);
      caps.focusWindow();
      options.onOpen(target);
    });
  };

  const gate = createThreadNotificationGate<string>((key, kind) => {
    const parsed = parseIdentityKey(key);
    if (parsed === null) return;
    const envPrev = previousByEnv.get(parsed.environmentId);
    const observation = envPrev?.get(parsed.threadId);
    if (!observation) return;
    if (observation.archived || observation.isSubagent) return;
    presentNotification({
      environmentId: parsed.environmentId,
      projectId: observation.projectId,
      threadId: parsed.threadId,
      attentionKey: null,
      kind,
      level: kind === "completion" ? "quiet" : "interrupt",
      body: observation.title,
    });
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
    const attentionAlerts: NotificationRequest[] = [];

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
        const isOpened =
          snapshot.activeEnvironmentId === env.environmentId &&
          snapshot.activeThreadId === thread.id;
        const unread =
          env.isThreadUnread !== undefined
            ? env.isThreadUnread(thread.id)
            : isThreadUnreadEffective(thread, isOpened);
        const obs = buildThreadNotificationObservation(thread, detail, unread);
        nextMap.set(thread.id, obs);

        // Close pending alerts when the thread is opened, read elsewhere, archived, or out of scope.
        const wasUnread = wasUnreadByKey.get(key) === true;
        wasUnreadByKey.set(key, unread);
        const readTransition = wasUnread && !unread;
        const outOfScope = !inScope(env.environmentId, thread.projectId);
        if (isOpened || readTransition || obs.archived || outOfScope) {
          closePendingForThread(env.environmentId, thread.id);
        } else if (obs.isSubagent) {
          // Worker completions never alert; its attention items keep theirs until resolved.
          closeThreadAlertsMatching(
            (threadKey, attentionKey) => threadKey === key && attentionKey === null,
          );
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
      if (env.shellHydrated) {
        observeAttention(env, wasReconnecting, notificationsActive, snapshot, attentionAlerts);
      }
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
    // Attention alerts close when their item resolves, even for peer Workers with no local shell.
    closePendingMatching(
      (entry) =>
        entry.attentionKey === null &&
        !isThreadLiveOrReconnecting(entry.environmentId, entry.threadKey),
    );
    closeToastsMatching(
      (item) =>
        item.attentionKey === null &&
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
    // Blocked human requests do not wait behind completion handling or coalescing.
    for (const request of attentionAlerts) presentNotification(request);
  };

  /**
   * Diffs one environment's pending-attention identities against those already seen.
   * New identities (and ones whose level rose) alert once; vanished ones close their alerts.
   * The first hydrated snapshot and the first snapshot after a reconnect only set the baseline.
   */
  const observeAttention = (
    env: NotificationObservedEnvironment,
    wasReconnecting: boolean,
    notificationsActive: boolean,
    snapshot: NotificationObserveSnapshot,
    out: NotificationRequest[],
  ) => {
    const prevSeen = attentionSeenByEnv.get(env.environmentId);
    const baseline = prevSeen === undefined || wasReconnecting;
    const nextSeen = new Map<AttentionKey, AttentionLevel>();
    const threadsById = new Map(env.threads.map((thread) => [thread.id, thread]));
    for (const item of env.pendingAttention) {
      const key = attentionItemKey(env.environmentId, item);
      const level = attentionLevel(item);
      const announced = prevSeen?.get(key);
      const rose = announced === undefined || LEVEL_RANK[level] > LEVEL_RANK[announced];
      nextSeen.set(key, rose ? level : announced);
      if (baseline || !rose || level === "log" || !notificationsActive) continue;
      const thread = threadsById.get(item.threadId);
      if (thread?.archivedAt != null) continue;
      if (
        level === "quiet" &&
        thread !== undefined &&
        isEffectivelySnoozedLocal(
          thread,
          snapshot.snoozeEntries[threadIdentityKey(env.environmentId, thread.id)],
          snapshot.nowMs,
        )
      ) {
        continue;
      }
      out.push({
        environmentId: env.environmentId,
        projectId: thread?.projectId ?? null,
        threadId: item.threadId,
        attentionKey: key,
        kind: attentionNotificationKind(item),
        level,
        body: attentionNotificationBody(item, thread, env.topicTitle(item.topicId)),
      });
    }
    if (prevSeen !== undefined) {
      for (const key of prevSeen.keys()) {
        if (!nextSeen.has(key)) closeAttention(key);
      }
    }
    attentionSeenByEnv.set(env.environmentId, nextSeen);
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
    attentionSeenByEnv.delete(environmentId);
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
    unsubscribePress?.();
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
    attentionSeenByEnv.clear();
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

/**
 * Notification body from titles only. Request prompts, reasons, secret labels and
 * command payloads never reach a banner, toast or lock screen.
 */
export function attentionNotificationBody(
  item: Pick<PendingAttentionItem, "requestKind">,
  thread: Pick<ThreadShell, "title"> | undefined,
  topicTitle: string | null,
): string {
  const threadTitle = thread?.title ?? "Remote Worker";
  if (item.requestKind === "automation_paused") return topicTitle ?? threadTitle;
  return topicTitle !== null && topicTitle !== threadTitle
    ? `${threadTitle} · ${topicTitle}`
    : threadTitle;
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
  let permissionSeq = 0;
  let disposed = false;
  cleanup(() => { disposed = true; });
  void loadNotificationPreferences(storage).then(value => {
    if (!disposed && !version) preferences.set(value);
  });

  const refreshPermission = async (): Promise<NotificationPermissionState> => {
    const seq = ++permissionSeq;
    try {
      const next = capabilities.refreshPermission
        ? await capabilities.refreshPermission()
        : capabilities.getPermission();
      if (!disposed && seq === permissionSeq) permission.set(next);
      return next;
    } catch {
      return permission();
    }
  };
  void refreshPermission();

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
    const permSeq = ++permissionSeq;
    message.set(null);
    const result = await applyNotificationModeChange(mode, capabilities);
    if (disposed || seq !== request) return;
    if (!result.ok) {
      if (permSeq === permissionSeq) {
        permission.set(result.permissionState === "error" ? capabilities.getPermission() : result.permissionState);
      }
      message.set(result.message);
      return;
    }
    if (permSeq === permissionSeq) {
      permission.set(result.permissionState);
    }
    await update({ mode: result.mode });
  };
  return { capabilities, preferences, permission, message, refreshPermission, selectMode, update };
}

export type NotificationSettings = ReturnType<typeof createNotificationSettings>;
