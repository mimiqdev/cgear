import type {
  SecretDeliveryMode,
  SecretRequestField,
  SecretRequestStatus,
  TurnItem,
} from "../contracts";
import type { Tone } from "./logic";

export type SecretRequestItem = Extract<TurnItem, { type: "secret_request" }>;

const SECRET_KIND_LABELS: Readonly<Record<string, string>> = {
  password: "Password",
  api_key: "API key",
  token: "Token",
  passphrase: "Passphrase",
  other: "Secret",
};

export function formatSecretTtl(ttlSeconds: number): string {
  const safe = Math.max(0, Math.floor(ttlSeconds));
  if (safe < 60) return `${safe}s`;
  const hours = Math.floor(safe / 3600);
  const minutes = Math.floor((safe % 3600) / 60);
  const seconds = safe % 60;
  if (hours > 0) {
    return minutes > 0 ? `${hours}h ${minutes}m` : `${hours}h`;
  }
  return seconds > 0 ? `${minutes}m ${seconds}s` : `${minutes}m`;
}

export function secretRequestPrivacyLabel(delivery: SecretDeliveryMode): string {
  switch (delivery) {
    case "file":
      return "0600 temp file · auto-expires";
    case "secret_ref":
      return "One-use ref · not exposed";
    case "inline":
      return "Inline · not persisted";
  }
}

export function secretRequestPrivacyNote(
  delivery: SecretDeliveryMode,
  ttlSeconds: number,
): string {
  const ttl = formatSecretTtl(ttlSeconds);
  switch (delivery) {
    case "file":
      return `Saved to an owner-only (0600) temporary file and deleted automatically after ${ttl}. Never stored in the database or chat history.`;
    case "secret_ref":
      return `Held in server memory behind a single-use opaque handle for ${ttl}. Neither plaintext nor file paths are exposed to the model.`;
    case "inline":
      return `Delivered only in memory to the waiting tool call. Never stored in the database, logs, or chat history.`;
  }
}

export function secretRequestKindLabel(kind: string | undefined): string | null {
  if (kind === undefined) return null;
  const trimmed = kind.trim();
  if (trimmed === "") return null;
  const mapped = SECRET_KIND_LABELS[trimmed.toLowerCase()];
  if (mapped !== undefined) return mapped;
  return trimmed;
}

export interface SecretRequestStatusMeta {
  label: string;
  tone: Tone;
  resolvedText: string;
}

export function secretRequestStatusMeta(
  status: SecretRequestStatus,
): SecretRequestStatusMeta {
  switch (status) {
    case "pending":
      return {
        label: "Pending",
        tone: "warning",
        resolvedText: "Waiting for input",
      };
    case "saved":
      return {
        label: "Saved",
        tone: "success",
        resolvedText: "Saved securely",
      };
    case "declined":
      return {
        label: "Declined",
        tone: "neutral",
        resolvedText: "Declined",
      };
    case "expired":
      return {
        label: "Expired",
        tone: "neutral",
        resolvedText: "Expired",
      };
    case "cancelled":
      return {
        label: "Cancelled",
        tone: "neutral",
        resolvedText: "Cancelled",
      };
  }
}

export function isSecretRequestPending(item: SecretRequestItem): boolean {
  return item.status === "pending";
}

export function extractPendingSecretRequests(
  items: readonly TurnItem[],
): SecretRequestItem[] {
  const pending: SecretRequestItem[] = [];
  for (const item of items) {
    if (item.type === "secret_request" && item.status === "pending") {
      pending.push(item);
    }
  }
  return pending;
}

export function ownFieldValue(
  record: Readonly<Record<string, string>>,
  key: string,
): string {
  return Object.prototype.hasOwnProperty.call(record, key) ? (record[key] ?? "") : "";
}

export function ownFieldFlag(
  record: Readonly<Record<string, boolean>>,
  key: string,
): boolean {
  return Object.prototype.hasOwnProperty.call(record, key) && record[key] === true;
}

export function setOwnFieldEntry<T>(
  record: Readonly<Record<string, T>>,
  key: string,
  value: T,
): Record<string, T> {
  const next: Record<string, T> = Object.create(null) as Record<string, T>;
  for (const existingKey of Object.keys(record)) {
    next[existingKey] = record[existingKey]!;
  }
  next[key] = value;
  return next;
}

/** Validates multi-field submission values, omitting empty optional fields. */
export function buildMultiFieldSubmission(
  fields: readonly SecretRequestField[],
  rawValues: Readonly<Record<string, string>>,
): { ok: true; values: Record<string, string> } | { ok: false; error: string } {
  const values: Record<string, string> = Object.create(null) as Record<string, string>;
  for (const field of fields) {
    const raw = ownFieldValue(rawValues, field.name);
    if (raw.trim() === "") {
      if (field.optional !== true) {
        const display = (field.label ?? field.name).trim() || field.name;
        return { ok: false, error: `${display} must not be empty.` };
      }
      continue;
    }
    values[field.name] = raw;
  }
  return { ok: true, values };
}

export function isMultiFieldSecretRequest(item: SecretRequestItem): boolean {
  return Array.isArray(item.fields) && item.fields.length > 0;
}

/** Picks the single-field pending request eligible for one-click paste redirect, if any. */
export function findPasteRedirectSecretRequest(
  items: readonly TurnItem[],
): SecretRequestItem | null {
  for (let idx = items.length - 1; idx >= 0; idx -= 1) {
    const item = items[idx];
    if (
      item !== undefined &&
      item.type === "secret_request" &&
      item.status === "pending" &&
      !isMultiFieldSecretRequest(item)
    ) {
      return item;
    }
  }
  return null;
}

/** Validates an optional URL, allowing only `http://` or `https://` with a non-empty host. */
export function sanitizeSecretRequestUrl(raw: string | undefined): string | null {
  if (raw === undefined) return null;
  const trimmed = raw.trim();
  if (trimmed === "") return null;
  if (/[\s\u0000-\u001f\u007f]/.test(trimmed)) return null;
  const sepIndex = trimmed.indexOf("://");
  if (sepIndex <= 0) return null;
  const scheme = trimmed.slice(0, sepIndex).toLowerCase();
  if (scheme !== "http" && scheme !== "https") return null;
  const rest = trimmed.slice(sepIndex + 3);
  const authority = rest.split(/[/?#]/, 1)[0] ?? "";
  const atIndex = authority.lastIndexOf("@");
  const host = (atIndex >= 0 ? authority.slice(atIndex + 1) : authority).trim();
  if (host === "") return null;
  return trimmed;
}

export function extractUrlHost(rawUrl: string): string {
  const sepIndex = rawUrl.indexOf("://");
  const rest = sepIndex >= 0 ? rawUrl.slice(sepIndex + 3) : rawUrl;
  const authority = rest.split(/[/?#]/, 1)[0] ?? rest;
  const atIndex = authority.lastIndexOf("@");
  const host = atIndex >= 0 ? authority.slice(atIndex + 1) : authority;
  return host || rawUrl;
}

export function secretRequestFailureMessage(error: unknown): string {
  if (error instanceof Error && error.message.trim() !== "") {
    return error.message.trim();
  }
  if (typeof error === "string" && error.trim() !== "") {
    return error.trim();
  }
  return "Could not submit secret request response. Please try again.";
}
