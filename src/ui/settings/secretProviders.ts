import type { KeyringSecretRequest, SecretProviderInfo } from "../../contracts";
import { encryptHttpTunnel, type E2eHttpRequest } from "../../runtime/e2eCrypto";
import { buildHttpBaseUrl, fetchWithBodyTimeout } from "../../runtime/rpcClient";
import type { SavedEnvironment } from "../../runtime/storage";

export function validKeyringKey(key: string): boolean {
  return /^[A-Za-z0-9_][A-Za-z0-9_.-]{0,119}$/.test(key);
}

export type SecretOperation =
  | { action: "list" }
  | { action: "probe"; id: string }
  | { action: "store"; entry: KeyringSecretRequest }
  | { action: "delete"; key: string };

export function secretRequest(operation: SecretOperation, token: string): E2eHttpRequest {
  const headers = { authorization: `Bearer ${token}` };
  switch (operation.action) {
    case "list":
      return { method: "GET", path: "/api/secrets/providers", headers };
    case "probe":
      return { method: "POST", path: `/api/secrets/providers/${encodeURIComponent(operation.id)}/probe`, headers };
    case "store":
      return {
        method: "POST", path: "/api/secrets/keyring",
        headers: { ...headers, "content-type": "application/json" },
        bodyEncoding: "utf8", body: JSON.stringify(operation.entry),
      };
    case "delete":
      return { method: "DELETE", path: `/api/secrets/keyring/${encodeURIComponent(operation.key)}`, headers };
  }
}

// The keyring routes exist only inside /api/e2e. Bind the request to this
// connection's pinned key, including when several environments share an origin.
export async function runSecretOperation(
  saved: SavedEnvironment,
  operation: SecretOperation,
): Promise<SecretProviderInfo[]> {
  if (!saved.serverPublicKey) throw new Error("Missing server key");
  const exchange = await encryptHttpTunnel(saved.serverPublicKey, secretRequest(operation, saved.token));
  const envelope = await fetchWithBodyTimeout(
    `${buildHttpBaseUrl(saved)}/api/e2e`,
    {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(exchange.envelope),
    },
    async (response) => response.json(),
    20_000,
  );
  const response = await exchange.decryptResponse(envelope);
  if (response.status === 204) return [];
  if (response.status !== 200) throw new Error("Secret provider request failed");
  const result = JSON.parse(response.body);
  return operation.action === "probe" ? [result] : result;
}
