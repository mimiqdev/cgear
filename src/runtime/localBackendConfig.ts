import { RUNTIME_MODE_RANK, type RuntimeMode } from "../contracts";

export const LOCAL_BACKEND_CONFIG_KEY = "cgear.localBackend.launchConfig";
export const DEFAULT_LOCAL_BACKEND_HOST = "127.0.0.1";
export const DEFAULT_LOCAL_BACKEND_PORT = 7319;

export interface LocalBackendConfig {
  readonly bindMode: "loopback" | "all" | "custom";
  readonly customIp: string;
  readonly port: number;
  readonly maxPermission: RuntimeMode;
  readonly allowProviderPathRefresh: boolean;
}

export const DEFAULT_LOCAL_BACKEND_CONFIG: LocalBackendConfig = {
  bindMode: "loopback",
  customIp: "",
  port: DEFAULT_LOCAL_BACKEND_PORT,
  maxPermission: "full-access",
  allowProviderPathRefresh: false,
};

export function validLocalPort(port: number): boolean {
  return Number.isInteger(port) && port >= 1024 && port <= 65535;
}

/** Accept IP literals only. The ready event uses the OS's canonical address spelling. */
export function parseBindIp(text: string): string | null {
  const ip = text.trim();
  if (ip.includes(":")) {
    if (!/^[a-fA-F0-9:.]+$/.test(ip)) return null;
    const url = URL.parse(`http://[${ip}]/`);
    return url ? url.hostname.slice(1, -1) : null;
  }
  const parts = ip.split(".");
  return parts.length === 4 && parts.every(part => /^(0|[1-9]\d{0,2})$/.test(part) && Number(part) <= 255)
    ? ip
    : null;
}

export function readLocalBackendConfig(raw: string | null): LocalBackendConfig | null {
  if (raw === null) return null;
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!value || typeof value !== "object") return null;
  const { bindMode, customIp, port, maxPermission, allowProviderPathRefresh } = value as Partial<LocalBackendConfig>;
  if (bindMode !== "loopback" && bindMode !== "all" && bindMode !== "custom") return null;
  if (typeof port !== "number" || !validLocalPort(port)) return null;
  if (typeof maxPermission !== "string" || !Object.hasOwn(RUNTIME_MODE_RANK, maxPermission)) return null;
  if (typeof allowProviderPathRefresh !== "boolean") return null;
  const ip = bindMode === "custom" ? parseBindIp(typeof customIp === "string" ? customIp : "") : "";
  if (ip === null) return null;
  return { bindMode, customIp: ip, port, maxPermission, allowProviderPathRefresh };
}

export function bindHost(config: LocalBackendConfig): string {
  switch (config.bindMode) {
    case "loopback": return DEFAULT_LOCAL_BACKEND_HOST;
    case "all": return "0.0.0.0";
    case "custom": return config.customIp;
  }
}

/** Wildcard addresses are listener targets only. Keep the desktop connection local. */
export function connectHost(host: string): string {
  if (host === "0.0.0.0") return DEFAULT_LOCAL_BACKEND_HOST;
  if (host === "::") return "::1";
  return host;
}

export function localServeArgs(config: LocalBackendConfig): string[] {
  return [
    "serve", "--host", bindHost(config), "--port", String(config.port),
    "--max-permission", config.maxPermission,
    ...(config.allowProviderPathRefresh ? ["--allow-provider-path-refresh"] : []),
    "--ready-json",
  ];
}
