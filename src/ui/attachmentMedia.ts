import { signal } from "nsh";

import type { EnvironmentId } from "../contracts";
import {
  buildHttpBaseUrl,
  getRegisteredServerPublicKey,
  type AttachmentBytesResult,
} from "../runtime";

const B64_ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";

/** Encodes raw bytes as standard padded base64 for `data:` URIs. */
export function bytesToBase64(bytes: Uint8Array): string {
  const len = bytes.length;
  let out = "";
  let i = 0;
  while (i + 2 < len) {
    const n = (bytes[i]! << 16) | (bytes[i + 1]! << 8) | bytes[i + 2]!;
    out +=
      B64_ALPHABET[(n >>> 18) & 63]! +
      B64_ALPHABET[(n >>> 12) & 63]! +
      B64_ALPHABET[(n >>> 6) & 63]! +
      B64_ALPHABET[n & 63]!;
    i += 3;
  }
  const rem = len - i;
  if (rem === 1) {
    const n = bytes[i]! << 16;
    out += `${B64_ALPHABET[(n >>> 18) & 63]!}${B64_ALPHABET[(n >>> 12) & 63]!}==`;
  } else if (rem === 2) {
    const n = (bytes[i]! << 16) | (bytes[i + 1]! << 8);
    out += `${B64_ALPHABET[(n >>> 18) & 63]!}${B64_ALPHABET[(n >>> 12) & 63]!}${B64_ALPHABET[(n >>> 6) & 63]!}=`;
  }
  return out;
}

export interface AttachmentMediaTarget {
  host: string;
  port: number;
  useTls: boolean;
  serverPublicKey?: string;
}

export interface AttachmentMediaRegistry {
  getConnection(environmentId: EnvironmentId): { saved: AttachmentMediaTarget } | null;
  environments?(): ReadonlyArray<AttachmentMediaTarget & { environmentId: EnvironmentId }>;
  fetchAttachmentBytes(
    environmentId: EnvironmentId,
    attachmentId: string,
  ): Promise<AttachmentBytesResult>;
  attachmentUrl(environmentId: EnvironmentId, attachmentId: string): string | null;
}

export function isEnvironmentPinned(
  registry: Pick<AttachmentMediaRegistry, "getConnection" | "environments">,
  envId: EnvironmentId,
): boolean {
  const connectionSaved = registry.getConnection(envId)?.saved;
  const profileSaved = registry.environments?.().find((entry) => entry.environmentId === envId);
  if (connectionSaved?.serverPublicKey?.trim() || profileSaved?.serverPublicKey?.trim()) {
    return true;
  }
  const target = connectionSaved ?? profileSaved;
  if (target === undefined) return false;
  return getRegisteredServerPublicKey(buildHttpBaseUrl(target)) !== undefined;
}

export interface AttachmentImageCache {
  resolve(
    registry: AttachmentMediaRegistry,
    envId: EnvironmentId,
    attachmentId: string,
    fallbackMimeType: string,
  ): string | null;
  clear(): void;
}

export function createAttachmentImageCache(): AttachmentImageCache {
  const cache = new Map<string, string>();
  const inFlight = new Set<string>();
  const failed = new Set<string>();
  const revision = signal(0);

  return {
    resolve(registry, envId, attachmentId, fallbackMimeType) {
      if (attachmentId.trim() === "") return null;
      if (!isEnvironmentPinned(registry, envId)) {
        return registry.attachmentUrl(envId, attachmentId);
      }

      // Subscribe reactive callers so they re-render once the tunneled fetch finishes.
      revision();

      const cacheKey = JSON.stringify([envId, attachmentId]);
      const cached = cache.get(cacheKey);
      if (cached !== undefined) return cached;
      if (inFlight.has(cacheKey) || failed.has(cacheKey)) return null;

      inFlight.add(cacheKey);
      void registry
        .fetchAttachmentBytes(envId, attachmentId)
        .then((result) => {
          inFlight.delete(cacheKey);
          const responseMime = result.contentType.split(";")[0]?.trim().toLowerCase() ?? "";
          const mimeType = responseMime.startsWith("image/") ? responseMime : fallbackMimeType;
          cache.set(cacheKey, `data:${mimeType};base64,${bytesToBase64(result.bytes)}`);
          revision.update((value) => value + 1);
        })
        .catch(() => {
          inFlight.delete(cacheKey);
          failed.add(cacheKey);
        });

      return null;
    },
    clear() {
      cache.clear();
      inFlight.clear();
      failed.clear();
      revision.update((value) => value + 1);
    },
  };
}

const defaultAttachmentImageCache = createAttachmentImageCache();

export function resolveAttachmentImageUrl(
  registry: AttachmentMediaRegistry,
  envId: EnvironmentId,
  attachmentId: string,
  fallbackMimeType: string,
): string | null {
  return defaultAttachmentImageCache.resolve(registry, envId, attachmentId, fallbackMimeType);
}
