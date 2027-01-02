import { manualRoute } from "../runtime/routes";
import { mount, View } from "nsh";
import { Toaster } from "nsh-shadcn";
import type { ExitResult } from "process";

import {
  LocalBackendManager,
  type ChildProcessLike,
  type LocalBackendLogEntry,
} from "../runtime/localBackendManager";
import { LocalServerSettingsCard } from "./LocalServerSettingsCard";

const INITIAL_LOGS: readonly LocalBackendLogEntry[] = [
  { seq: 1, timestamp: "2027-01-01T12:00:00Z", stream: "system", text: "Starting cgear-server" },
  { seq: 2, timestamp: "2027-01-01T12:00:01Z", stream: "stdout", text: "Listening on 127.0.0.1:4242" },
  { seq: 3, timestamp: "2027-01-01T12:00:02Z", stream: "stderr", text: "WARN slow disk probe" },
];

function LocalServerSettingsCardFixture() {
  let nextPid = 12345;
  let listening = false;
  const identity = { environmentId: "local", serverPublicKey: "fixture-key" };
  const manager = new LocalBackendManager({
    init: async () => {},
    environments: () => [],
    missingCredentialEnvironmentIds: () => [],
    pairAndConnect: async ({ host, port, useTls }) => ({
      routes: [manualRoute(`http://${host}:${port}`)],
      ...identity, host, port, useTls, displayName: "Local", sessionId: "fixture",
      token: "fixture", maxRuntimeMode: "full-access",
    }),
    fetchAdvertisedEndpoints: async () => ({
      endpoints: [
        { kind: "loopback", label: "This machine", url: "http://127.0.0.1:7319", tls: false },
        { kind: "lan", label: "Local network", url: "http://192.168.1.2:7319", tls: false },
        { kind: "tailscale", label: "Tailscale", url: "http://100.64.1.2:7319", tls: false },
      ],
    }),
  }, {
    deps: {
      desktopAvailable: true,
      spawn: () => {
        listening = true;
        let onExit: (result: ExitResult) => void;
        const child: ChildProcessLike = {
          pid: nextPid++,
          on(event, handler) {
            if (event === "exit") onExit = handler as (result: ExitResult) => void;
            return child;
          },
          kill() {
            listening = false;
            onExit({ signal: "SIGTERM" });
          },
          dispose() {},
        };
        return child;
      },
      fetch: async () => {
        if (!listening) throw new Error("Not listening");
        return new Response(JSON.stringify({ ...identity, ok: true }));
      },
      run: async () => ({
        code: 0, stdout: JSON.stringify({ ...identity, code: "fixture" }), stderr: "",
      }),
    },
  });
  void manager.start().then(() => manager.logs.set(INITIAL_LOGS));

  return (
    <View class="flex-1 bg-background p-6">
      <LocalServerSettingsCard manager={manager} />
      <Toaster />
    </View>
  );
}

mount(LocalServerSettingsCardFixture);
