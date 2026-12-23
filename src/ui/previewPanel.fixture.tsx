import { mount, signal, View } from "nsh";
import { Button } from "nsh/base";
import type { ClientRegistry } from "../runtime";
import { PreviewPanel } from "./PreviewPanel";

function Fixture() {
  const online = signal(true);
  const granted = signal(false);
  const thread = signal("a");
  const registry = {
    activeEnvironmentId: () => "env",
    activeThreadId: thread,
    environments: () => [{ environmentId: "env", host: "10.0.0.2", port: 7319, sessionId: "session" }],
    hasSessionScope: (_: string, scope: string) => granted() && scope === "preview:operate",
    getStore: () => ({ connectionState: () => online() ? "connected" : "disconnected" }),
    listProjectScripts: async () => ({
      scripts: [
        { previewUrl: "http://localhost:3000/" },
        { previewUrl: "http://evil.example:3000/" },
        { previewUrl: "http://localhost:7319/" },
      ],
    }),
  } as unknown as ClientRegistry;
  return <View class="flex-1">
    <Button testID="grant" onPress={() => granted.set(!granted())}>Permission</Button>
    <Button testID="network" onPress={() => online.set(!online())}>Connection</Button>
    <Button testID="switch" onPress={() => thread.set("b")}>Switch</Button>
    <Button testID="fixture-focus-anchor">Anchor</Button>
    <PreviewPanel registry={registry} />
  </View>;
}
mount(Fixture);
