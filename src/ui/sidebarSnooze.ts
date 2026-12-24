import { Storage } from "nsh";

import type { EnvironmentId, ThreadId, ThreadShell } from "../contracts";
import { isPinnedThread, threadIdentityKey } from "./sidebarOrganization";

// Upstream reference: /tmp/t3code@739704f1
// - packages/client-runtime/src/state/threadSettled.ts
//   (canSnooze, effectiveSnoozed, threadWokeAt, resolveSnoozePresets, pickSnoozePreset,
//    snoozeWakeLabel, resolveCustomSnooze, localSnoozeDate, localSnoozeTime)
// - packages/contracts/src/settings.ts (DEFAULT_SNOOZE_PRESETS, INDEFINITE_SNOOZE_UNTIL)
// - apps/web/src/components/Sidebar.snooze.ts
//
// NOTE: Device-local only! C-Gear's shared contracts and server do not yet expose
// snooze RPCs or `snoozePresets` settings (handled by the coordinator). Never emit
// server RPCs for snooze from this module.

import { SIDEBAR_SNOOZE_STORAGE_KEY, writeSnoozePreferences } from "../runtime/storage";
export { SIDEBAR_SNOOZE_STORAGE_KEY };

/** A wake so far out it never expires; stays snoozed until unsnoozed manually. */
export const INDEFINITE_SNOOZE_UNTIL = "9999-12-31T23:59:59.000Z";

export const HOUR_MS = 60 * 60 * 1_000;
export const DAY_MS = 24 * HOUR_MS;
export const MAX_TIMEOUT_DELAY_MS = 2_147_483_647;

export type SnoozePresetSetting =
  | { readonly kind: "after"; readonly minutes: number }
  | {
      readonly kind: "at";
      readonly day:
        | "today"
        | "tomorrow"
        | "sunday"
        | "monday"
        | "tuesday"
        | "wednesday"
        | "thursday"
        | "friday"
        | "saturday";
      readonly time: string;
    };

/** Mirrors upstream `DEFAULT_SNOOZE_PRESETS` from `/tmp/t3code@739704f1`. */
export const DEFAULT_LOCAL_SNOOZE_PRESETS: ReadonlyArray<SnoozePresetSetting> = [
  { kind: "after", minutes: 60 },
  { kind: "after", minutes: 180 },
  { kind: "at", day: "today", time: "18:00" },
  { kind: "at", day: "tomorrow", time: "09:00" },
  { kind: "at", day: "monday", time: "09:00" },
];

export interface SnoozePreset {
  readonly id: string;
  readonly label: string;
  readonly whenLabel: string;
  readonly snoozedUntil: string;
}

export interface SnoozePresetOptions {
  readonly presets?: ReadonlyArray<SnoozePresetSetting>;
  readonly formatTime?: (date: Date) => string;
  readonly locale?: string;
}

export interface ThreadSnoozeRecord {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly snoozedAt: string;
  readonly snoozedUntil: string;
}

export interface PersistedSnoozeState {
  readonly entries: Record<string, ThreadSnoozeRecord>;
  readonly shelfExpanded: boolean;
}

export const EMPTY_PERSISTED_SNOOZE_STATE: PersistedSnoozeState = {
  entries: {},
  shelfExpanded: false,
};

export interface AsyncStorageLike {
  getItem(key: string): Promise<string | null> | string | null;
  setItem(key: string, value: string): Promise<void> | void;
  removeItem?(key: string): Promise<void> | void;
}

/** Default NSH Storage adapter (persists on both Web and native Linux). */
export const nshSnoozeStorage: AsyncStorageLike = {
  getItem: (key) => Storage.getItem(key),
  setItem: (_key, value) => writeSnoozePreferences(value),
  removeItem: (key) => Storage.removeItem(key),
};

const WEEKDAY_INDEX = {
  sunday: 0,
  monday: 1,
  tuesday: 2,
  wednesday: 3,
  thursday: 4,
  friday: 5,
  saturday: 6,
} as const;

const WEEKDAY_LABELS: Record<keyof typeof WEEKDAY_INDEX, string> = {
  sunday: "Sunday",
  monday: "Monday",
  tuesday: "Tuesday",
  wednesday: "Wednesday",
  thursday: "Thursday",
  friday: "Friday",
  saturday: "Saturday",
};

const NEXT_WEEKDAY_LABELS: Record<keyof typeof WEEKDAY_INDEX, string> = {
  sunday: "Next Sunday",
  monday: "Next Monday",
  tuesday: "Next Tuesday",
  wednesday: "Next Wednesday",
  thursday: "Next Thursday",
  friday: "Next Friday",
  saturday: "Next Saturday",
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function parseFiniteIso(value: unknown): number | null {
  if (typeof value !== "string" || value.trim() === "") return null;
  const ms = Date.parse(value);
  return Number.isFinite(ms) ? ms : null;
}

export function isIndefiniteSnooze(snoozedUntil: string): boolean {
  const wakeMs = parseFiniteIso(snoozedUntil);
  const indefiniteMs = Date.parse(INDEFINITE_SNOOZE_UNTIL);
  return wakeMs !== null && wakeMs >= indefiniteMs;
}

export function localSnoozeDate(date: Date): string {
  return `${String(date.getFullYear()).padStart(4, "0")}-${String(date.getMonth() + 1).padStart(2, "0")}-${String(date.getDate()).padStart(2, "0")}`;
}

export function localSnoozeTime(date: Date): string {
  return `${String(date.getHours()).padStart(2, "0")}:${String(date.getMinutes()).padStart(2, "0")}`;
}

export function startOfLocalDay(ms: number): Date {
  const day = new Date(ms);
  day.setHours(0, 0, 0, 0);
  return day;
}

export function addLocalDays(base: Date, daysAhead: number): Date {
  return new Date(base.getFullYear(), base.getMonth(), base.getDate() + daysAhead);
}

// Build local date and time in one constructor call so DST gaps never drift a day.
function snoozeDateAt(base: Date, daysAhead: number, hour: number, minute: number): Date {
  return new Date(base.getFullYear(), base.getMonth(), base.getDate() + daysAhead, hour, minute);
}

// Date picks the first occurrence of a repeated local time (DST fall-back).
// Once it passes, check the post-transition offset and confirm it applies there.
function nextSnoozeOccurrence(wake: Date, now: Date): Date {
  if (wake.getTime() > now.getTime()) return wake;
  const laterOffset = new Date(wake.getTime() + DAY_MS).getTimezoneOffset();
  const shift = laterOffset - wake.getTimezoneOffset();
  if (shift <= 0) return wake;
  const later = new Date(wake.getTime() + shift * 60_000);
  return later.getTimezoneOffset() === laterOffset ? later : wake;
}

let cachedTimeFormat: Intl.DateTimeFormat | undefined;
function defaultTimeOfDayLabel(date: Date): string {
  try {
    cachedTimeFormat ??= new Intl.DateTimeFormat(undefined, {
      hour: "numeric",
      minute: "2-digit",
    });
    return cachedTimeFormat.format(date);
  } catch {
    return localSnoozeTime(date);
  }
}

function snoozeDurationLabel(minutes: number): string {
  if (minutes % (24 * 60) === 0) {
    const days = minutes / (24 * 60);
    return days === 1 ? "In 1 day" : `In ${days} days`;
  }
  if (minutes % 60 === 0) {
    const hours = minutes / 60;
    return hours === 1 ? "In 1 hour" : `In ${hours} hours`;
  }
  return minutes === 1 ? "In 1 minute" : `In ${minutes} minutes`;
}

function snoozePresetDaysAhead(
  setting: Extract<SnoozePresetSetting, { kind: "at" }>,
  now: Date,
): number {
  if (setting.day === "today") return 0;
  if (setting.day === "tomorrow") return 1;
  return (WEEKDAY_INDEX[setting.day] - now.getDay() + 7) % 7 || 7;
}

function snoozePresetLabel(setting: SnoozePresetSetting, daysAhead: number): string {
  if (setting.kind === "after") return snoozeDurationLabel(setting.minutes);
  if (daysAhead === 0) {
    const hour = Number(setting.time.slice(0, 2));
    return hour < 12 ? "This morning" : hour < 17 ? "This afternoon" : "This evening";
  }
  if (daysAhead === 1) return "Tomorrow";
  if (setting.day === "monday") return "Next week";
  if (setting.day === "today" || setting.day === "tomorrow") return "";
  return daysAhead === 7 ? NEXT_WEEKDAY_LABELS[setting.day] : WEEKDAY_LABELS[setting.day];
}

export function snoozePresetId(setting: SnoozePresetSetting): string {
  return setting.kind === "after"
    ? `after:${setting.minutes}`
    : `at:${setting.day}:${setting.time}`;
}

export function resolveSnoozePreset(
  setting: SnoozePresetSetting,
  now: Date,
  formatTime: (date: Date) => string = defaultTimeOfDayLabel,
  locale?: string,
): SnoozePreset | null {
  let wake: Date;
  let daysAhead = 0;
  if (setting.kind === "after") {
    if (!Number.isFinite(setting.minutes) || setting.minutes <= 0) return null;
    wake = new Date(now.getTime() + setting.minutes * 60_000);
  } else {
    if (!/^\d{2}:\d{2}$/.test(setting.time)) return null;
    const hour = Number(setting.time.slice(0, 2));
    const minute = Number(setting.time.slice(3));
    if (hour > 23 || minute > 59) return null;
    daysAhead = snoozePresetDaysAhead(setting, now);
    wake = snoozeDateAt(now, daysAhead, hour, minute);
    wake = nextSnoozeOccurrence(wake, now);
    if (wake.getTime() <= now.getTime()) return null;
  }
  if (!Number.isFinite(wake.getTime())) return null;
  const label = snoozePresetLabel(setting, daysAhead);
  const labelNamesDay = setting.kind === "at" && !(daysAhead > 1 && setting.day === "monday");
  const time = formatTime(wake);
  const weekOut = snoozeDateAt(now, 7, 0, 0);
  const dayOptions: Intl.DateTimeFormatOptions =
    wake < weekOut
      ? { weekday: "short" }
      : {
          month: "short",
          day: "numeric",
          year: wake.getFullYear() === now.getFullYear() ? undefined : "numeric",
        };
  let dateLabel: string;
  try {
    dateLabel = wake.toLocaleDateString(locale, dayOptions);
  } catch {
    dateLabel = localSnoozeDate(wake);
  }
  return {
    id: snoozePresetId(setting),
    label,
    whenLabel:
      labelNamesDay || wake.toDateString() === now.toDateString()
        ? time
        : `${dateLabel} ${time}`,
    snoozedUntil: wake.toISOString(),
  };
}

/**
 * Resolves the local snooze menu presets sorted soonest-first, deduplicated by
 * wake minute, with `"Indefinitely"` appended last.
 */
export function resolveSnoozePresets(
  now: Date,
  options: SnoozePresetOptions = {},
): ReadonlyArray<SnoozePreset> {
  const wakeMinute = (preset: SnoozePreset) =>
    Math.floor(Date.parse(preset.snoozedUntil) / 60_000);
  const seen = new Set<number>();
  const source = options.presets ?? DEFAULT_LOCAL_SNOOZE_PRESETS;
  const resolved: SnoozePreset[] = [];
  for (const setting of source) {
    const preset = resolveSnoozePreset(setting, now, options.formatTime, options.locale);
    if (preset !== null) resolved.push(preset);
  }
  resolved.sort((a, b) => wakeMinute(a) - wakeMinute(b));
  const deduped: SnoozePreset[] = [];
  for (const preset of resolved) {
    const minute = wakeMinute(preset);
    if (seen.has(minute)) continue;
    seen.add(minute);
    deduped.push(preset);
  }
  deduped.push({
    id: "indefinite",
    label: "Indefinitely",
    whenLabel: "",
    snoozedUntil: INDEFINITE_SNOOZE_UNTIL,
  });
  return deduped;
}

/**
 * Re-resolves a duration preset at click time so the countdown starts when selected;
 * keeps the shown instant for fixed-time presets and rejects any that already passed.
 */
export function pickSnoozePreset(
  shown: ReadonlyArray<SnoozePreset>,
  id: string,
  now: Date,
  options: SnoozePresetOptions = {},
): SnoozePreset | null {
  const original = shown.find((preset) => preset.id === id);
  const ahead =
    original !== undefined && Date.parse(original.snoozedUntil) > now.getTime()
      ? original
      : null;
  if (id === "indefinite") return ahead;
  const source = options.presets ?? DEFAULT_LOCAL_SNOOZE_PRESETS;
  const setting = source.find(
    (candidate) => candidate.kind === "after" && snoozePresetId(candidate) === id,
  );
  if (setting !== undefined) {
    return resolveSnoozePreset(setting, now, options.formatTime, options.locale) ?? ahead;
  }
  return ahead;
}

export type SnoozeDurationUnit = "minutes" | "hours" | "days";

export type CustomSnoozeInput =
  | { readonly mode: "date"; readonly date: string; readonly time: string }
  | { readonly mode: "duration"; readonly amount: string; readonly unit: SnoozeDurationUnit };

export type CustomSnoozeValidationResult =
  | { readonly ok: true; readonly snoozedUntil: string }
  | {
      readonly ok: false;
      readonly field: "date" | "time" | "amount";
      readonly error: string;
    };

const MAX_SNOOZE_MS = Date.parse(INDEFINITE_SNOOZE_UNTIL);

/**
 * Validates custom snooze date/time or duration input. Mirrors upstream
 * `resolveCustomSnooze` while returning the offending field so the dialog can
 * display `role="alert"` feedback and move keyboard focus directly there.
 */
export function validateCustomSnooze(
  input: CustomSnoozeInput,
  now: Date,
): CustomSnoozeValidationResult {
  const nowMs = now.getTime();
  if (!Number.isFinite(nowMs)) {
    return { ok: false, field: input.mode === "duration" ? "amount" : "date", error: "Current clock time is unavailable." };
  }

  if (input.mode === "duration") {
    const normalized = input.amount.trim().replace(",", ".");
    if (!/^\d+(?:\.\d+)?$/.test(normalized)) {
      return { ok: false, field: "amount", error: "Enter a positive duration." };
    }
    const amount = Number(normalized);
    if (!Number.isFinite(amount) || amount <= 0) {
      return { ok: false, field: "amount", error: "Enter a positive duration." };
    }
    const unitMs =
      input.unit === "minutes" ? 60_000 : input.unit === "hours" ? HOUR_MS : DAY_MS;
    const wakeMs = nowMs + amount * unitMs;
    if (!Number.isFinite(wakeMs) || wakeMs <= nowMs) {
      return { ok: false, field: "amount", error: "Enter a positive duration." };
    }
    if (wakeMs >= MAX_SNOOZE_MS) {
      return {
        ok: false,
        field: "amount",
        error: "Duration is too far in the future. Choose Indefinitely instead.",
      };
    }
    return { ok: true, snoozedUntil: new Date(wakeMs).toISOString() };
  }

  const trimmedDate = input.date.trim();
  const trimmedTime = input.time.trim();
  if (!/^\d{4}-\d{2}-\d{2}$/.test(trimmedDate)) {
    return { ok: false, field: "date", error: "Enter a valid date (YYYY-MM-DD)." };
  }
  if (!/^\d{2}:\d{2}$/.test(trimmedTime)) {
    return { ok: false, field: "time", error: "Enter a valid 24-hour time (HH:MM)." };
  }
  const hour = Number(trimmedTime.slice(0, 2));
  const minute = Number(trimmedTime.slice(3));
  if (hour > 23 || minute > 59) {
    return { ok: false, field: "time", error: "Enter a valid 24-hour time (HH:MM)." };
  }

  const year = Number(trimmedDate.slice(0, 4));
  const month = Number(trimmedDate.slice(5, 7));
  const day = Number(trimmedDate.slice(8, 10));
  const checkDate = new Date(year, month - 1, day, 12, 0, 0);
  if (
    !Number.isFinite(checkDate.getTime()) ||
    localSnoozeDate(checkDate) !== trimmedDate
  ) {
    return { ok: false, field: "date", error: "Choose a valid calendar date." };
  }

  let wake = new Date(year, month - 1, day, hour, minute, 0, 0);
  if (
    !Number.isFinite(wake.getTime()) ||
    localSnoozeDate(wake) !== trimmedDate ||
    localSnoozeTime(wake) !== trimmedTime
  ) {
    return {
      ok: false,
      field: "time",
      error: "That time does not exist on the selected date. Choose another time.",
    };
  }
  wake = nextSnoozeOccurrence(wake, now);
  if (wake.getTime() <= nowMs) {
    const isToday = trimmedDate === localSnoozeDate(now);
    return {
      ok: false,
      field: isToday ? "time" : "date",
      error: "Choose a valid date and time in the future.",
    };
  }
  if (wake.getTime() >= MAX_SNOOZE_MS) {
    return {
      ok: false,
      field: "date",
      error: "Date is too far in the future. Choose Indefinitely instead.",
    };
  }
  return { ok: true, snoozedUntil: wake.toISOString() };
}

export function resolveCustomSnooze(input: CustomSnoozeInput, now: Date): string | null {
  const result = validateCustomSnooze(input, now);
  return result.ok ? result.snoozedUntil : null;
}

/** Extracts an ISO `"YYYY-MM-DD"` date string from an NSH `DatePickerValue`. */
export function extractDatePickerDate(value: unknown): string {
  if (typeof value === "string") {
    const match = /^(\d{4}-\d{2}-\d{2})/.exec(value.trim());
    return match ? match[1]! : "";
  }
  return "";
}

/** Normalizes an NSH `TimeField` string (`"HH:MM"` or `"HH:MM:SS"`) to `"HH:MM"`. */
export function normalizeTimeFieldValue(value: string): string {
  const match = /^(\d{2}:\d{2})/.exec(value.trim());
  return match ? match[1]! : "";
}

/** Formats an ISO `"YYYY-MM-DD"` date for the `DatePicker` trigger button. */
export function formatSnoozeDateTriggerLabel(dateText: string, locale?: string): string {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(dateText.trim());
  if (!match) return "Pick a date";
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const parsed = new Date(year, month - 1, day, 12, 0, 0);
  if (!Number.isFinite(parsed.getTime()) || localSnoozeDate(parsed) !== dateText.trim()) {
    return dateText.trim();
  }
  try {
    return parsed.toLocaleDateString(locale, {
      weekday: "short",
      month: "short",
      day: "numeric",
      year: "numeric",
    });
  } catch {
    return dateText.trim();
  }
}

export function snoozeWakeLabel(snoozedUntil: string, nowMs: number): string {
  if (isIndefiniteSnooze(snoozedUntil)) return "∞";
  const wakeMs = parseFiniteIso(snoozedUntil);
  if (wakeMs === null || !Number.isFinite(nowMs) || wakeMs <= nowMs) return "now";
  const minutes = Math.max(1, Math.floor(wakeMs / 60_000) - Math.floor(nowMs / 60_000));
  if (minutes < 60) return `${minutes}m`;
  if (minutes < 24 * 60) return `${Math.ceil(minutes / 60)}h`;
  return `${Math.ceil(minutes / (24 * 60))}d`;
}

export function formatSnoozeWakeDateTime(snoozedUntil: string, locale?: string): string {
  if (isIndefiniteSnooze(snoozedUntil)) return "Indefinitely";
  const wakeMs = parseFiniteIso(snoozedUntil);
  if (wakeMs === null) return "";
  const date = new Date(wakeMs);
  try {
    return date.toLocaleString(locale, {
      month: "short",
      day: "numeric",
      hour: "numeric",
      minute: "2-digit",
    });
  } catch {
    return `${localSnoozeDate(date)} ${localSnoozeTime(date)}`;
  }
}

/**
 * Local snooze eligibility mirrors upstream `canSnooze` within the fields
 * exposed on C-Gear's `ThreadShell`: archived threads and threads awaiting
 * approval cannot be snoozed.
 */
export function canSnoozeLocal(thread: ThreadShell): boolean {
  if (thread.archivedAt !== null) return false;
  if (thread.lineage.relationshipToParent === "subagent") return false;
  if (thread.status === "waiting_approval") return false;
  return true;
}

function threadRaisedHandWhileSnoozedLocal(
  thread: ThreadShell,
  record: ThreadSnoozeRecord,
): boolean {
  if (thread.status === "waiting_approval") return true;
  if (thread.status === "error") {
    const snoozedAtMs = parseFiniteIso(record.snoozedAt);
    const updatedAtMs = parseFiniteIso(thread.updatedAt);
    if (snoozedAtMs === null) return true;
    if (updatedAtMs !== null && updatedAtMs > snoozedAtMs) return true;
  }
  return false;
}

/**
 * Determines whether a thread is currently hidden in the Snoozed section on
 * this device. Automatically returns `false` once the wake time passes, when
 * archived, or when the thread raises its hand (approval request or fresh error).
 */
export function isEffectivelySnoozedLocal(
  thread: ThreadShell,
  record: ThreadSnoozeRecord | undefined,
  nowMs: number,
): boolean {
  if (record === undefined) return false;
  if (thread.archivedAt !== null) return false;
  if (thread.lineage.relationshipToParent === "subagent") return false;
  const wakeMs = parseFiniteIso(record.snoozedUntil);
  if (wakeMs === null || wakeMs <= nowMs) return false;
  return !threadRaisedHandWhileSnoozedLocal(thread, record);
}

/**
 * Returns the delay in ms until the earliest finite future snooze expires,
 * capped at JS `setTimeout`'s 32-bit signed max. Returns `null` when there are
 * no finite future snoozes (zero idle timers).
 */
export function computeNextSnoozeWakeDelayMs(
  entries: Readonly<Record<string, ThreadSnoozeRecord>>,
  nowMs: number,
): number | null {
  let earliest: number | null = null;
  for (const record of Object.values(entries)) {
    if (isIndefiniteSnooze(record.snoozedUntil)) continue;
    const wakeMs = parseFiniteIso(record.snoozedUntil);
    if (wakeMs === null) continue;
    if (wakeMs <= nowMs) return 1;
    if (earliest === null || wakeMs < earliest) {
      earliest = wakeMs;
    }
  }
  if (earliest === null) return null;
  return Math.max(1, Math.min(MAX_TIMEOUT_DELAY_MS, earliest - nowMs));
}

/**
 * Schedules either the next exact expiry wake or the next minute boundary so
 * visible countdown labels (`59m` → `58m`) stay accurate without polling.
 */
export function computeSnoozeTickDelayMs(
  entries: Readonly<Record<string, ThreadSnoozeRecord>>,
  nowMs: number,
): number | null {
  const wakeDelay = computeNextSnoozeWakeDelayMs(entries, nowMs);
  if (wakeDelay === null) return null;
  if (wakeDelay === 1) return 1;
  const msToNextMinute = 60_000 - (Math.abs(nowMs) % 60_000) + 50;
  return Math.max(1, Math.min(wakeDelay, msToNextMinute));
}

/**
 * Removes expired entries from the active snooze map and returns their keys
 * so the UI can mark them as woken and persist the pruned state.
 */
export function pruneExpiredSnoozeEntries(
  entries: Readonly<Record<string, ThreadSnoozeRecord>>,
  nowMs: number,
  threadsByEnv?: ReadonlyMap<EnvironmentId, readonly ThreadShell[]>,
): {
  readonly entries: Record<string, ThreadSnoozeRecord>;
  readonly expiredEntries: readonly ThreadSnoozeRecord[];
  readonly changed: boolean;
} {
  let changed = false;
  const next: Record<string, ThreadSnoozeRecord> = {};
  const expiredEntries: ThreadSnoozeRecord[] = [];
  for (const [key, record] of Object.entries(entries)) {
    const wakeMs = parseFiniteIso(record.snoozedUntil);
    if (wakeMs === null || wakeMs <= nowMs) {
      changed = true;
      if (wakeMs !== null) expiredEntries.push(record);
      continue;
    }
    next[key] = record;
  }
  // Consume early wakes so resolving an approval cannot hide the thread again.
  if (threadsByEnv && Object.keys(next).length) {
    for (const [environmentId, threads] of threadsByEnv) {
      for (const thread of threads) {
        const key = threadIdentityKey(environmentId, thread.id);
        const record = next[key];
        if (!record || !threadRaisedHandWhileSnoozedLocal(thread, record)) continue;
        expiredEntries.push({ ...record, snoozedUntil: new Date(nowMs).toISOString() });
        delete next[key];
        changed = true;
      }
    }
  }
  return { entries: next, expiredEntries, changed };
}

export function applySnoozeToEntries(
  entries: Readonly<Record<string, ThreadSnoozeRecord>>,
  targets: ReadonlyArray<{ readonly environmentId: EnvironmentId; readonly threadId: ThreadId }>,
  snoozedUntil: string,
  snoozedAt: string,
): Record<string, ThreadSnoozeRecord> {
  if (targets.length === 0) return { ...entries };
  const next: Record<string, ThreadSnoozeRecord> = { ...entries };
  for (const target of targets) {
    const key = threadIdentityKey(target.environmentId, target.threadId);
    next[key] = {
      environmentId: target.environmentId,
      threadId: target.threadId,
      snoozedAt,
      snoozedUntil,
    };
  }
  return next;
}

export function removeSnoozeKeys(
  entries: Readonly<Record<string, ThreadSnoozeRecord>>,
  keys: readonly string[],
): { readonly entries: Record<string, ThreadSnoozeRecord>; readonly removedCount: number } {
  if (keys.length === 0) return { entries: { ...entries }, removedCount: 0 };
  const next: Record<string, ThreadSnoozeRecord> = { ...entries };
  let removedCount = 0;
  for (const key of keys) {
    if (Object.prototype.hasOwnProperty.call(next, key)) {
      delete next[key];
      removedCount += 1;
    }
  }
  return { entries: next, removedCount };
}

/**
 * Sanitizes persisted JSON, dropping invalid records individually and verifying
 * that each map key matches `threadIdentityKey(environmentId, threadId)`.
 */
export function sanitizePersistedSnoozeState(raw: unknown): PersistedSnoozeState {
  if (!isRecord(raw)) {
    return { entries: {}, shelfExpanded: false };
  }
  const shelfExpanded = raw.shelfExpanded === true;
  const entries: Record<string, ThreadSnoozeRecord> = {};
  if (isRecord(raw.entries)) {
    for (const [key, value] of Object.entries(raw.entries)) {
      if (!isRecord(value)) continue;
      const { environmentId, threadId, snoozedAt, snoozedUntil } = value;
      if (
        typeof environmentId !== "string" ||
        environmentId === "" ||
        typeof threadId !== "string" ||
        threadId === "" ||
        parseFiniteIso(snoozedAt) === null ||
        parseFiniteIso(snoozedUntil) === null
      ) {
        continue;
      }
      const canonicalKey = threadIdentityKey(environmentId, threadId);
      if (key !== canonicalKey) continue;
      entries[canonicalKey] = {
        environmentId,
        threadId,
        snoozedAt: snoozedAt as string,
        snoozedUntil: snoozedUntil as string,
      };
    }
  }
  return { entries, shelfExpanded };
}

let storageMutationChain: Promise<unknown> = Promise.resolve();

function enqueueSnoozeStorageMutation<T>(operation: () => Promise<T>): Promise<T> {
  const run = storageMutationChain.then(operation, operation);
  storageMutationChain = run.then(
    () => undefined,
    () => undefined,
  );
  return run;
}

export async function loadSnoozeState(
  storage: AsyncStorageLike = nshSnoozeStorage,
  nowMs: number = Date.now(),
): Promise<{
  readonly state: PersistedSnoozeState;
  readonly expiredEntries: readonly ThreadSnoozeRecord[];
  readonly pruned: boolean;
}> {
  let raw: string | null = null;
  try {
    raw = await storage.getItem(SIDEBAR_SNOOZE_STORAGE_KEY);
  } catch {
    return {
      state: { entries: {}, shelfExpanded: false },
      expiredEntries: [],
      pruned: false,
    };
  }
  if (raw === null || raw.trim() === "") {
    return {
      state: { entries: {}, shelfExpanded: false },
      expiredEntries: [],
      pruned: false,
    };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw) as unknown;
  } catch {
    return {
      state: { entries: {}, shelfExpanded: false },
      expiredEntries: [],
      pruned: false,
    };
  }
  const sanitized = sanitizePersistedSnoozeState(parsed);
  const prunedResult = pruneExpiredSnoozeEntries(sanitized.entries, nowMs);
  const nextState: PersistedSnoozeState = {
    entries: prunedResult.entries,
    shelfExpanded: sanitized.shelfExpanded,
  };
  if (prunedResult.changed) {
    await saveSnoozeState(nextState, storage);
  }
  return {
    state: nextState,
    expiredEntries: prunedResult.expiredEntries,
    pruned: prunedResult.changed,
  };
}

export async function saveSnoozeState(
  state: PersistedSnoozeState,
  storage: AsyncStorageLike = nshSnoozeStorage,
): Promise<boolean> {
  const sanitized = sanitizePersistedSnoozeState(state);
  const write = async () => {
    try {
      await storage.setItem(SIDEBAR_SNOOZE_STORAGE_KEY, JSON.stringify(sanitized));
      return true;
    } catch {
      return false;
    }
  };
  return storage === nshSnoozeStorage ? write() : enqueueSnoozeStorageMutation(write);
}

export interface SidebarFilterCounts {
  readonly all: number;
  readonly running: number;
  readonly pinned: number;
  readonly snoozed: number;
  readonly settled: number;
  readonly archived: number;
}

/**
 * Determines the effective snooze timestamp for a thread, preferring a valid
 * future server `thread.snoozedUntil` over any device-local fallback entry.
 */
export function resolveEffectiveSnoozedUntil(
  thread: ThreadShell,
  localRecord: ThreadSnoozeRecord | undefined,
  nowMs: number,
): string | null {
  if (thread.archivedAt !== null) return null;
  if (thread.lineage.relationshipToParent === "subagent") return null;
  if (thread.snoozedUntil !== undefined) {
    const serverWakeMs = parseFiniteIso(thread.snoozedUntil);
    if (serverWakeMs !== null && serverWakeMs > nowMs) {
      if (thread.status === "waiting_approval") return null;
      return thread.snoozedUntil;
    }
  }
  if (isEffectivelySnoozedLocal(thread, localRecord, nowMs)) {
    return localRecord!.snoozedUntil;
  }
  return null;
}

/**
 * Computes live per-filter counts for the scoped top-level threads so every
 * badge inside the scope/filter popover matches the rows shown by that filter.
 */
export function computeSidebarFilterCounts(
  items: ReadonlyArray<{
    readonly environmentId: EnvironmentId;
    readonly thread: ThreadShell;
  }>,
  snoozeEntries: Readonly<Record<string, ThreadSnoozeRecord>>,
  nowMs: number,
): SidebarFilterCounts {
  let all = 0;
  let running = 0;
  let pinned = 0;
  let snoozed = 0;
  let settled = 0;
  let archived = 0;

  for (const item of items) {
    const thread = item.thread;
    if (thread.lineage.relationshipToParent === "subagent") continue;
    if (thread.archivedAt !== null) {
      archived += 1;
      continue;
    }
    const record = snoozeEntries[threadIdentityKey(item.environmentId, thread.id)];
    if (resolveEffectiveSnoozedUntil(thread, record, nowMs) !== null) {
      snoozed += 1;
      continue;
    }
    all += 1;
    if (thread.settledOverride === "settled") settled += 1;
    if (thread.status === "running") running += 1;
    if (isPinnedThread(thread)) pinned += 1;
  }

  return { all, running, pinned, snoozed, settled, archived };
}

/**
 * Builds the `Set<string>` of currently effectively snoozed thread identity
 * keys (server `snoozedUntil` or local fallback, excluding expired, archived,
 * or hand-raised threads).
 */
export function buildEffectiveSnoozedKeySet(
  threadsByEnv: ReadonlyMap<EnvironmentId, readonly ThreadShell[]>,
  snoozeEntries: Readonly<Record<string, ThreadSnoozeRecord>>,
  nowMs: number,
): Set<string> {
  const result = new Set<string>();
  for (const [envId, threads] of threadsByEnv) {
    for (const thread of threads) {
      const key = threadIdentityKey(envId, thread.id);
      if (resolveEffectiveSnoozedUntil(thread, snoozeEntries[key], nowMs) !== null) {
        result.add(key);
      }
    }
  }
  return result;
}
