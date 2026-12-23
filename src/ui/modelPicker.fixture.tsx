import { mount, signal, Storage, Text, View } from "nsh";
import { Button } from "nsh/base";

import type { ModelSelection, ProviderInstanceId } from "../contracts";
import { ClientRegistry } from "../runtime";
import { ModelPicker } from "./ModelPicker";

export default function ModelPickerFixture() {
  const registry = new ClientRegistry();
  const ready = signal(false);
  const error = signal<string | null>(null);
  const selection = signal<ModelSelection | null>({
    instanceId: "codex:1",
    model: "m:alpha",
    options: [
      { id: "reasoningEffort", value: "high" },
      { id: "legacyFlag", value: "keep-me" },
    ],
  });
  const status = signal("idle");

  const init = async () => {
    try {
      await Storage.clear();
      await registry.pairAndConnect({
        host: "127.0.0.1",
        port: 7341,
        useTls: false,
        code: "env-a",
        deviceLabel: "Fixture",
      });
      await registry.pairAndConnect({
        host: "127.0.0.1",
        port: 7342,
        useTls: false,
        code: "env-b",
        deviceLabel: "Fixture",
      });
      registry.selectEnvironment("env-a");
      ready.set(true);
      status.set("ready:env-a");
    } catch (err) {
      error.set(err instanceof Error ? err.message : String(err));
    }
  };

  const switchToEnv = (envId: string) => {
    registry.selectEnvironment(envId);
    status.set(`ready:${envId}`);
  };

  const setRemovedSelection = () => {
    selection.set({
      instanceId: "codex:1",
      model: "removed-model",
      options: [{ id: "legacyFlag", value: "keep-me" }],
    });
  };

  const onSelect = (instanceId: ProviderInstanceId, modelId: string) => {
    selection.set({ instanceId, model: modelId });
  };

  const onChangeModelOption = (optionId: string, value: unknown) => {
    const current = selection();
    if (current === null || (typeof value !== "string" && typeof value !== "boolean")) return;
    const nextOptions = (current.options ?? []).filter((opt) => opt.id !== optionId);
    nextOptions.push({ id: optionId, value });
    selection.set({ ...current, options: nextOptions });
  };

  return (
    <View class="flex-1 gap-3 p-4 bg-background text-foreground">
      <Text testID="fixture-status">{status()}</Text>
      <If when={error()}>
        {(msg) => <Text testID="fixture-error">{msg()}</Text>}
      </If>
      <Text testID="fixture-selection">
        {selection() ? `${selection()!.instanceId}|${selection()!.model}` : "none"}
      </Text>
      <View class="flex-row gap-2">
        <Button testID="fixture-init" onPress={() => void init()}>
          <Text>Init</Text>
        </Button>
        <Button testID="fixture-env-a" onPress={() => switchToEnv("env-a")}>
          <Text>Env A</Text>
        </Button>
        <Button testID="fixture-env-b" onPress={() => switchToEnv("env-b")}>
          <Text>Env B</Text>
        </Button>
        <Button testID="fixture-removed-sel" onPress={setRemovedSelection}>
          <Text>Set Removed</Text>
        </Button>
      </View>
      <If when={ready()}>
        <ModelPicker
          registry={registry}
          selection={selection()}
          onSelect={onSelect}
          onChangeModelOption={onChangeModelOption}
          effortOptionId="reasoningEffort"
          effortValues={["low", "high"]}
          effortValue="high"
        />
      </If>
    </View>
  );
}

mount(ModelPickerFixture);
