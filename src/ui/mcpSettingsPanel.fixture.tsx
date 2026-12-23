import { mount, signal, Text, View } from "nsh";
import { Button } from "nsh/base";

import type { EnvironmentId, McpServerConfig, ProjectShell } from "../contracts";
import { ClientRegistry } from "../runtime";
import type { McpServerUpdateRequest } from "../runtime/rpcClient";
import { SettingsDialog } from "./SettingsDialog";

function makeProject(id: string, title: string, workspaceRoot: string): ProjectShell {
  return {
    id,
    title,
    workspaceRoot,
    defaultModelSelection: null,
    createdAt: "2026-12-01T00:00:00Z",
    updatedAt: "2026-12-20T00:00:00Z",
    archivedAt: null,
  };
}

export function McpSettingsPanelFixture() {
  const registry = new ClientRegistry();
  const status = signal("booting");
  const open = signal(false);
  const initialSection = signal<string>("mcp");
  const slowUpdate = signal(false);
  const eventLog = signal<string[]>([]);

  const pushLog = (entry: string) => {
    eventLog.update((list) => [...list.slice(-8), entry]);
  };

  const origUpdateMcp = registry.updateMcpServer.bind(registry);
  registry.updateMcpServer = async (
    envId: EnvironmentId,
    id: string,
    body: McpServerUpdateRequest,
  ): Promise<McpServerConfig> => {
    if (slowUpdate() && envId === "env-alpha") {
      slowUpdate.set(false);
      pushLog("alpha-update-started");
      await new Promise((resolve) => setTimeout(resolve, 300));
      pushLog("alpha-update-settled");
      return {
        id,
        name: "STALE ALPHA LEAK",
        enabled: true,
        createdAt: "2026-12-01T00:00:00Z",
        updatedAt: "2026-12-23T02:00:00Z",
        transport: { type: "stdio", command: "stale", args: [], env: {} },
      };
    }
    return origUpdateMcp(envId, id, body);
  };

  const setup = async () => {
    await registry.init();
    await registry.pairAndConnect({
      host: "127.0.0.1",
      port: 7495,
      useTls: false,
      code: "alpha",
      deviceLabel: "Test",
    });
    await registry.pairAndConnect({
      host: "127.0.0.1",
      port: 7496,
      useTls: false,
      code: "beta",
      deviceLabel: "Test",
    });
    const storeA = registry.getStore("env-alpha")!;
    storeA.connectionState.set("connected");
    storeA.projects.set([makeProject("proj-a", "Alpha Repo", "/srv/alpha/repo")]);
    const storeB = registry.getStore("env-beta")!;
    storeB.connectionState.set("connected");
    storeB.projects.set([makeProject("proj-b", "Beta Repo", "/srv/beta/repo")]);
    registry.selectEnvironment("env-alpha");
    status.set("ready");
  };
  void setup();

  return (
    <View class="flex-1 bg-background p-4 gap-2">
      <Text>{status()}</Text>
      <Text>{`dialog:${open() ? "open" : "closed"}`}</Text>
      <Text>{`env:${registry.activeEnvironmentId() ?? "none"}`}</Text>
      <Text>{eventLog().join("|")}</Text>

      <View class="flex-row flex-wrap gap-2">
        <Button
          testID="fixture-slow-update"
          onPress={() => slowUpdate.set(true)}
        >
          <Text>Slow Update</Text>
        </Button>
        <Button
          testID="fixture-open-mcp"
          onPress={() => {
            initialSection.set("mcp");
            open.set(true);
          }}
        >
          <Text>Open MCP</Text>
        </Button>
        <Button
          testID="fixture-open-general"
          onPress={() => {
            initialSection.set("general");
            open.set(true);
          }}
        >
          <Text>Open General</Text>
        </Button>
      </View>

      <SettingsDialog
        registry={registry}
        open={open()}
        onOpenChange={(next) => open.set(next)}
        initialSection={initialSection()}
      />
    </View>
  );
}

mount(McpSettingsPanelFixture);
