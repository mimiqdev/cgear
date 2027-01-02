import { manualRoute } from "../runtime/routes";
import { mount, Scroll, signal, Text, View } from "nsh";

import type { AuthorizedSessionInfo, CreateInviteResponse } from "../contracts";
import type { ClientRegistry } from "../runtime";
import { EnvironmentsSessionsSection } from "./EnvironmentsSessionsSection";
import { PairedServersCard } from "./PairedServersCard";

const ACTIVE_SESSIONS: AuthorizedSessionInfo[] = [
  {
    sessionId: "sess-self",
    label: "Tony MacBook",
    deviceOs: "macos",
    deviceType: "desktop",
    scopes: [
      "orchestration:read",
      "orchestration:operate",
      "access:read",
      "access:write",
      "providers:manage",
      "terminal:read",
    ],
    maxRuntimeMode: "full-access",
    createdAt: "2026-12-27T08:00:00Z",
    lastSeenAt: "2026-12-30T08:06:00Z",
    expiresAt: "2027-12-30T08:00:00Z",
    revokedAt: null,
  },
  {
    sessionId: "sess-other-1",
    label: "Linux Workstation",
    deviceOs: "linux",
    deviceType: "desktop",
    scopes: ["orchestration:read", "orchestration:operate"],
    maxRuntimeMode: "approval-required",
    createdAt: "2026-12-28T08:00:00Z",
    lastSeenAt: "2026-12-30T07:00:00Z",
    expiresAt: "2027-12-30T08:00:00Z",
    revokedAt: null,
  },
  {
    sessionId: "sess-other-2",
    label: "Phone Browser",
    deviceOs: "ios",
    deviceType: "mobile",
    scopes: ["orchestration:read"],
    maxRuntimeMode: "approval-required",
    createdAt: "2026-12-29T08:00:00Z",
    lastSeenAt: null,
    expiresAt: "2027-12-30T08:00:00Z",
    revokedAt: null,
  },
  {
    sessionId: "sess-peer-1",
    label: "Build Server",
    deviceOs: "linux",
    deviceType: "peer-server",
    scopes: ["orchestration:read", "orchestration:operate", "preview:operate"],
    maxRuntimeMode: "auto",
    createdAt: "2026-12-20T08:00:00Z",
    lastSeenAt: "2026-12-30T08:00:00Z",
    expiresAt: "2027-12-30T08:00:00Z",
    revokedAt: null,
  },
];

const REVOKED_SESSION: AuthorizedSessionInfo = {
  sessionId: "sess-revoked-1",
  label: "Old Laptop",
  deviceOs: "windows",
  deviceType: "desktop",
  scopes: ["orchestration:read"],
  maxRuntimeMode: "approval-required",
  createdAt: "2026-12-01T08:00:00Z",
  lastSeenAt: "2026-12-05T08:00:00Z",
  expiresAt: "2027-12-30T08:00:00Z",
  revokedAt: "2026-12-10T08:00:00Z",
};

function EnvironmentsSessionsFixture() {
  const sessions = signal<AuthorizedSessionInfo[]>([...ACTIVE_SESSIONS]);
  const revokedIds = signal<string[]>([]);
  const historyFetches = signal(0);
  const purgeCalls = signal(0);
  const inviteCalls = signal<string[]>([]);
  const lastPrefill = signal("");
  const viewEnvId = signal("env-1");
  const env3EndpointsResolved = signal(false);
  let resolveEnv3Endpoints: (() => void) | null = null;

  const mockEnvironments = [
    {
      routes: [manualRoute("http://192.168.1.10:7319")],
      environmentId: "env-1",
      displayName: "Primary Studio",
      host: "192.168.1.10",
      port: 7319,
      useTls: false,
      maxRuntimeMode: "full-access" as const,
      sessionId: "sess-self",
      serverPublicKey: "x25519-pub-key-sample",
    },
    {
      routes: [manualRoute("http://10.0.0.8:7319")],
      environmentId: "env-2",
      displayName: "Offline Box",
      host: "10.0.0.8",
      port: 7319,
      useTls: false,
      maxRuntimeMode: "approval-required" as const,
      sessionId: "sess-other-box",
    },
    {
      routes: [manualRoute("https://10.0.0.99:7443")],
      environmentId: "env-3",
      displayName: "Revoked Box",
      host: "10.0.0.99",
      port: 7443,
      useTls: true,
      maxRuntimeMode: "full-access" as const,
      sessionId: "sess-revoked-box",
    },
    {
      routes: [manualRoute("http://10.0.0.50:7319")],
      environmentId: "env-4",
      displayName: "Build Box",
      host: "10.0.0.50",
      port: 7319,
      useTls: false,
      maxRuntimeMode: "full-access" as const,
      sessionId: "sess-build-box",
    },
  ];

  const env1Store = {
    activeRoute: () => mockEnvironments[0].routes[0],
    connectionState: () => "connected",
    lastError: () => null,
    descriptor: () => ({
      environmentId: "env-1",
      name: "Primary Studio",
      version: "0.9.1",
      protocolVersion: 1,
      listenAddr: "192.168.1.10:7319",
      requiresPairing: true,
      providers: [],
    }),
    peerLinks: () => [],
  };

  const env2Store = {
    activeRoute: () => null,
    connectionState: () => "disconnected",
    lastError: () => null,
    descriptor: () => ({
      environmentId: "env-2",
      name: "Offline Box",
      version: "0.8.0",
      protocolVersion: 1,
      listenAddr: "10.0.0.8:7319",
      requiresPairing: true,
      providers: [],
    }),
    peerLinks: () => [],
  };

  const env3Store = {
    activeRoute: () => null,
    connectionState: () => "auth_error",
    lastError: () => null,
    descriptor: () => ({
      environmentId: "env-3",
      name: "Revoked Box",
      version: "0.9.0",
      protocolVersion: 1,
      listenAddr: "10.0.0.99:7443",
      requiresPairing: true,
      providers: [],
    }),
    peerLinks: () => [],
  };

  const env4Store = {
    activeRoute: () => mockEnvironments[3].routes[0],
    connectionState: () => "connected",
    lastError: () => null,
    descriptor: () => ({
      environmentId: "env-4",
      name: "Build Box",
      version: "0.9.1",
      protocolVersion: 1,
      listenAddr: "10.0.0.50:7319",
      requiresPairing: true,
      providers: [],
    }),
    peerLinks: () => [],
  };

  const mockRegistry = {
    environments: () => mockEnvironments,
    activeEnvironmentId: () => "env-2",
    activeStore: () => env2Store,
    hasSessionScope: () => true,
    getStore: (envId: string) =>
      envId === "env-1"
        ? env1Store
        : envId === "env-2"
          ? env2Store
          : envId === "env-3"
            ? env3Store
            : envId === "env-4"
              ? env4Store
              : null,
    getConnection: (envId: string) => {
      const store =
        envId === "env-1"
          ? env1Store
          : envId === "env-2"
            ? env2Store
            : envId === "env-3"
              ? env3Store
              : envId === "env-4"
                ? env4Store
                : null;
      return store ? { store } : null;
    },
    refreshPeerLinks: async () => undefined,
    fetchAdvertisedEndpoints: async (envId: string) => {
      if (envId === "env-1") {
        return {
          endpoints: [
            {
              label: "Tailscale",
              kind: "tailscale" as const,
              url: "http://100.64.0.1:7319",
              tls: false,
            },
          ],
        };
      }
      if (envId === "env-3" && !env3EndpointsResolved()) {
        await new Promise<void>((resolve) => {
          resolveEnv3Endpoints = resolve;
        });
      }
      return {
        endpoints: [
          {
            label: "Loopback",
            kind: "loopback" as const,
            url: "http://127.0.0.1:7443",
            tls: false,
          },
        ],
      };
    },
    createPairingInvite: async (envId: string): Promise<CreateInviteResponse> => {
      inviteCalls.update((list) => [...list, envId]);
      return {
        code: "INV-268-XYZ",
        expiresAt: new Date(Date.now() + 600_000).toISOString(),
        label: "Test Device",
        maxRuntimeMode: "approval-required",
        serverPublicKey: "x25519-pub-key-sample",
      };
    },
    revokeAuthorizedSession: async (_envId: string, sessionId: string) => {
      revokedIds.update((list) => [...list, sessionId]);
      return { ok: true };
    },
    purgeRevokedSessions: async () => {
      purgeCalls.update((n) => n + 1);
      return { deletedCount: 1 };
    },
  } as unknown as ClientRegistry;

  return (
    <Scroll class="flex-1 bg-background p-6">
      <View class="gap-3">
        <Text testID="fixture-history-fetches">{String(historyFetches())}</Text>
        <Text testID="fixture-purge-calls">{String(purgeCalls())}</Text>
        <Text testID="fixture-revoked-ids">{revokedIds().join(",")}</Text>
        <Text testID="fixture-invite-calls">{inviteCalls().join(",")}</Text>
        <Text testID="fixture-last-prefill">{lastPrefill()}</Text>
        <Text
          testID="fixture-switch-env-3"
          role="button"
          focusable
          onPress={() => viewEnvId.set("env-3")}
        >
          Switch to env-3
        </Text>
        <Text
          testID="fixture-resolve-env-3"
          role="button"
          focusable
          onPress={() => {
            env3EndpointsResolved.set(true);
            resolveEnv3Endpoints?.();
            resolveEnv3Endpoints = null;
          }}
        >
          Resolve env-3
        </Text>
        <PairedServersCard
          registry={mockRegistry}
          onOpenPairing={(prefill) => lastPrefill.set(JSON.stringify(prefill ?? null))}
        />
        <EnvironmentsSessionsSection
          registry={mockRegistry}
          activeEnvironmentId={viewEnvId()}
          currentSessionId="sess-self"
          open={true}
          onOpenPairing={(prefill) => lastPrefill.set(JSON.stringify(prefill ?? null))}
          endpoints={[
            {
              label: "Loopback",
              kind: "loopback",
              url: "http://127.0.0.1:7319",
              tls: false,
            },
          ]}
          endpointsLoading={false}
          endpointsError={null}
          onRefreshEndpoints={() => undefined}
          sessions={sessions()}
          sessionsLoading={false}
          sessionsError={null}
          onRefreshSessions={(_envId, options) => {
            const revoked = new Set(revokedIds());
            const remainingActive = ACTIVE_SESSIONS.filter(
              (entry) => !revoked.has(entry.sessionId),
            );
            if (options?.includeRevoked) {
              historyFetches.update((n) => n + 1);
              const revokedRows = ACTIVE_SESSIONS.filter((entry) =>
                revoked.has(entry.sessionId),
              ).map((entry) => ({
                ...entry,
                revokedAt: new Date().toISOString(),
              }));
              sessions.set([...remainingActive, ...revokedRows, REVOKED_SESSION]);
            } else {
              sessions.set(remainingActive);
            }
          }}
          onSessionsChange={(next) => sessions.set(next)}
          allowPeerClientPairing={true}
          allowPeerClientPairingMixed={false}
          onToggleAllowPeerClientPairing={() => undefined}
          showScopeBadge={false}
          highlightedTargetId={null}
          onTargetRef={() => undefined}
          onControlRef={() => undefined}
        />
      </View>
    </Scroll>
  );
}

mount(EnvironmentsSessionsFixture);
