import { colorScheme, mount, signal, Text, View } from "nsh";
import { Button } from "nsh/base";

import type { ProjectShell } from "../contracts";
import { ClientRegistry, type ThemePreference } from "../runtime";
import { SettingsDialog } from "./SettingsDialog";

function makeProject(
  id: string,
  title: string,
  workspaceRoot: string,
): ProjectShell {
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

export function AppearanceSettingsFixture() {
  const registry = new ClientRegistry();
  const status = signal("booting");
  const open = signal(false);
  const failNextSave = signal(false);
  const saveCalls = signal(0);
  const lastSavedArg = signal<ThemePreference | null>(null);

  const origSetTheme = registry.setTheme.bind(registry);
  registry.setTheme = async (theme: ThemePreference): Promise<void> => {
    saveCalls.update((n) => n + 1);
    lastSavedArg.set(theme);
    if (failNextSave()) {
      failNextSave.set(false);
      throw new Error("Simulated storage failure");
    }
    await origSetTheme(theme);
  };

  const setup = async () => {
    await registry.init();
    await registry.pairAndConnect({
      host: "127.0.0.1",
      port: 7491,
      useTls: false,
      code: "alpha",
      deviceLabel: "Test",
    });
    await registry.pairAndConnect({
      host: "127.0.0.1",
      port: 7492,
      useTls: false,
      code: "beta",
      deviceLabel: "Test",
    });
    const storeA = registry.getStore("env-alpha")!;
    storeA.connectionState.set("connected");
    storeA.projects.set([
      makeProject("proj-a", "Alpha Repo", "/srv/alpha/repo"),
    ]);
    const storeB = registry.getStore("env-beta")!;
    storeB.connectionState.set("connected");
    storeB.projects.set([
      makeProject("proj-b", "Beta Repo", "/srv/beta/repo"),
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
      <Text>{`saved:${registry.theme()}`}</Text>
      <Text>{`live:${colorScheme()}`}</Text>
      <Text>{`saves:${saveCalls()}`}</Text>
      <Text>{`lastArg:${lastSavedArg() ?? "none"}`}</Text>
      <View class="flex-row gap-2">
        <Button
          testID="fixture-open-settings"
          onPress={() => open.set(true)}
        >
          <Text>Open settings</Text>
        </Button>
        <Button
          testID="fixture-fail-next-save"
          onPress={() => failNextSave.set(true)}
        >
          <Text>Arm save failure</Text>
        </Button>
      </View>
      <SettingsDialog
        registry={registry}
        open={open()}
        onOpenChange={(next) => open.set(next)}
        initialSection="general"
      />
    </View>
  );
}

mount(AppearanceSettingsFixture);
