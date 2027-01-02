import { mount, signal, Text, View } from "nsh";
import type { PairPeerLinkRequest } from "../contracts";
import type { ClientRegistry } from "../runtime";
import { PeerLinksPanel } from "./PeerLinksPanel";
import { UiButton } from "./primitives";

function PeerLinksFixture() {
  const request = signal("");
  const servers = ["Source", "Laptop", "Slow", "Loopback"].map((name) => ({
    environmentId: name, displayName: name, host: "127.0.0.1", port: 7319, useTls: false,
  }));
  let completeSlow: () => void;
  const slow = new Promise<void>((resolve) => { completeSlow = resolve; });
  const registry = {
    environments: () => servers,
    getStore: () => ({ activeRoute: () => null, connectionState: () => "connected", peerLinks: () => [] }),
    hasSessionScope: () => true,
    refreshPeerLinks: async () => {},
    fetchAdvertisedEndpoints: async (id: string) => {
      if (id === "Slow") await slow;
      const endpoints = [
        { kind: "loopback", label: "This machine", url: "http://127.0.0.1:7319", tls: false },
      ];
      if (id !== "Loopback") {
        endpoints.push({ kind: "lan", label: "LAN", url: "http://192.168.1.9:7319", tls: false });
      }
      if (id === "Laptop") {
        endpoints.push({ kind: "tailscale", label: "MagicDNS", url: "https://box.ts.net:8443", tls: true });
      }
      return { endpoints };
    },
    createPairingInvite: async () => ({ code: "fixture" }),
    pairPeerLink: async (_source: string, pair: PairPeerLinkRequest) => {
      request.set(JSON.stringify(pair));
      return { peerName: pair.label, peerEnvironmentId: pair.expectedEnvironmentId };
    },
  } as unknown as ClientRegistry;
  return (
    <View class="flex-1">
      <PeerLinksPanel registry={registry} activeEnvironmentId="Source" open={true} />
      <UiButton label="Finish slow request" onPress={() => completeSlow()} />
      <Text testID="pair-request">{request()}</Text>
    </View>
  );
}

mount(PeerLinksFixture);
