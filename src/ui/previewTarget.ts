import type { ClientRegistry } from "../runtime";
export interface PreviewTarget {
  url: string;
  origin: string;
}

function privateHost(host: string): boolean {
  if (host === "localhost" || host === "[::1]" || /^\[f[cd][0-9a-f]{2}:/.test(host)) return true;
  const [a, b] = host.split(".").map(Number);
  return /^\d+\.\d+\.\d+\.\d+$/.test(host) &&
    (a === 127 || a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168));
}

// Only resolve an explicitly selected service on this connection. Never retry on device loopback.
export function resolvePreviewTarget(raw: string, host: string, serverPort: number): PreviewTarget | null {
  const value = raw.trim();
  if (!value || /[\s\\\x00-\x1f\x7f]/.test(value) || !/^[a-z0-9.:\[\]-]+$/i.test(host)) return null;
  const match = /^(?:(https?):\/\/)?(\[[\da-f:]+\]|[\w.-]+):(\d{1,5})([/?#].*)?$/i.exec(value);
  if (!match) return null;
  const port = Number(match[3]);
  if (!port || port > 65535 || port === serverPort) return null;
  try {
    const authority = host.includes(":") && !host.startsWith("[") ? "[" + host + "]" : host;
    const destination = new URL("http://" + authority);
    if (destination.port || !privateHost(destination.hostname)) return null;
    const requested = match[2].toLowerCase();
    if (!["localhost", "127.0.0.1", "0.0.0.0", "[::1]", "[::]", destination.hostname].includes(requested)) return null;
    const url = new URL((match[1] ?? "http") + "://" + destination.hostname + ":" + port + (match[4] ?? "/"));
    return { url: url.href, origin: url.origin };
  } catch {
    return null;
  }
}

export interface ScriptPreviewRequest {
  key: string;
  raw: string;
}

export function scriptPreviewRequest(
  registry: ClientRegistry,
  raw: string,
): ScriptPreviewRequest | null {
  const env = registry.activeEnvironmentId();
  const thread = registry.activeThreadId();
  if (!env || !thread || registry.getStore(env)?.connectionState() !== "connected" ||
      !registry.hasSessionScope(env, "preview:operate")) return null;
  const profile = registry.environments().find(p => p.environmentId === env);
  if (!profile || !resolvePreviewTarget(raw, profile.host, profile.port)) return null;
  return { key: JSON.stringify([env, thread, profile.host, profile.port, profile.sessionId]), raw };
}
