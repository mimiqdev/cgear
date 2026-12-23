import { mount, signal, Text, View } from "nsh";
import { Button } from "nsh/base";

import type {
  CommandReceipt,
  EnvironmentId,
  ProjectId,
  ProjectShell,
} from "../contracts";
import { ClientRegistry, type OrchestrationCommandInput } from "../runtime";
import { SettingsDialog } from "./SettingsDialog";

function makeProject(
  id: string,
  title: string,
  workspaceRoot: string,
  defaultModelSelection: { instanceId: string; model: string; options: [] } | null = null,
  archivedAt: string | null = null,
): ProjectShell {
  return {
    id,
    title,
    workspaceRoot,
    defaultModelSelection,
    createdAt: "2026-12-01T00:00:00Z",
    updatedAt: "2026-12-20T00:00:00Z",
    archivedAt,
  };
}

export function SettingsSearchFixture() {
  const registry = new ClientRegistry();
  const status = signal("booting");
  const open = signal(false);
  const initialSection = signal<string>("general");
  const initialProjectId = signal<ProjectId | null>(null);
  const eventLog = signal<string[]>([]);
  const slowReset = signal(false);

  const pushLog = (entry: string) => {
    eventLog.update((list) => [...list.slice(-10), entry]);
  };

  const origDispatch = registry.dispatchCommand.bind(registry);
  registry.dispatchCommand = async (
    envId: EnvironmentId,
    command: OrchestrationCommandInput,
  ): Promise<CommandReceipt> => {
    if (
      slowReset() &&
      envId === "env-alpha" &&
      command.type === "projectUpdate"
    ) {
      pushLog("alpha-reset-started");
      await new Promise((resolve) => setTimeout(resolve, 260));
      pushLog("alpha-reset-settled");
      throw new Error("delayed alpha reset failure");
    }
    const receipt = await origDispatch(envId, command);
    if (
      receipt.status === "accepted" &&
      command.type === "projectUpdate" &&
      command.clearDefaultModel
    ) {
      const store = registry.getStore(envId);
      if (store) {
        store.projects.update((list) =>
          list.map((proj) =>
            proj.id === command.projectId
              ? {
                  ...proj,
                  defaultModelSelection: null,
                  updatedAt: "2026-12-23T01:00:00Z",
                }
              : proj,
          ),
        );
      }
    }
    return receipt;
  };

  const setup = async () => {
    await registry.init();
    await registry.pairAndConnect({
      host: "127.0.0.1",
      port: 7481,
      useTls: false,
      code: "alpha",
      deviceLabel: "Test",
    });
    await registry.pairAndConnect({
      host: "127.0.0.1",
      port: 7482,
      useTls: false,
      code: "beta",
      deviceLabel: "Test",
    });
    const storeA = registry.getStore("env-alpha")!;
    storeA.connectionState.set("connected");
    storeA.projects.set([
      makeProject("proj-override", "Override Repo", "/srv/alpha/override", {
        instanceId: "pi",
        model: "fast",
        options: [],
      }),
      makeProject("proj-inherit", "Inherit Repo", "/srv/alpha/inherit", null),
      makeProject(
        "proj-archived",
        "Archived Repo",
        "/srv/alpha/archived",
        { instanceId: "pi", model: "default", options: [] },
        "2026-12-10T00:00:00Z",
      ),
    ]);
    const storeB = registry.getStore("env-beta")!;
    storeB.connectionState.set("connected");
    storeB.projects.set([
      makeProject("proj-override", "Beta Override", "/srv/beta/override", {
        instanceId: "pi",
        model: "fast",
        options: [],
      }),
    ]);
    registry.selectEnvironment("env-alpha");
    status.set("ready");
  };

  void setup();

  return (
    <View class="flex-1 bg-background p-4 gap-2">
      <Text>{status()}</Text>
      <Text>{`dialog:${open() ? "open" : "closed"}`}</Text>
      <Text>{`env:${registry.activeEnvironmentId() ?? "none"}`}</Text>
      <Each of={eventLog()} key={(item) => item}>
        {(item) => <Text>{item()}</Text>}
      </Each>

      <View class="flex-row flex-wrap gap-2">
        <Button
          testID="fixture-open-general"
          onPress={() => {
            initialSection.set("general");
            initialProjectId.set(null);
            open.set(true);
          }}
        >
          <Text>Open General</Text>
        </Button>
        <Button
          testID="fixture-open-override"
          onPress={() => {
            initialSection.set("general");
            initialProjectId.set("proj-override");
            open.set(true);
          }}
        >
          <Text>Open Override</Text>
        </Button>
        <Button
          testID="fixture-open-inherit"
          onPress={() => {
            initialSection.set("general");
            initialProjectId.set("proj-inherit");
            open.set(true);
          }}
        >
          <Text>Open Inherit</Text>
        </Button>
        <Button
          testID="fixture-slow-reset"
          onPress={() => slowReset.set(true)}
        >
          <Text>Enable Slow Reset</Text>
        </Button>
      </View>

      <SettingsDialog
        registry={registry}
        open={open()}
        initialSection={initialSection()}
        initialProjectId={initialProjectId()}
        onOpenChange={(next) => open.set(next)}
      />
    </View>
  );
}

mount(SettingsSearchFixture);
