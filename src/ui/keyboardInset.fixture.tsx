import { computed, keyboardFrame, mount, Scroll, Text, View, windowSize } from "nsh";

import { isSoftwareKeyboardOpen, resolveKeyboardBottomInset } from "./keyboardInset";

function FixtureApp() {
  const keyboardBottomInset = computed(() =>
    resolveKeyboardBottomInset(keyboardFrame(), windowSize()),
  );
  const keyboardOpen = computed(() => isSoftwareKeyboardOpen(keyboardFrame()));

  return (
    <View
      testID="fixture-root"
      class="flex-1 bg-background text-foreground"
      style={{ paddingBottom: keyboardBottomInset() }}
    >
      <View class="flex-1 min-h-0 flex-col">
        <View
          testID="fixture-header"
          class="shrink-0 justify-center border-b border-border px-4"
          style={{ height: 40 }}
        >
          <Text>Chat Header</Text>
        </View>
        <Scroll testID="fixture-timeline" class="flex-1 min-h-0 flex-col">
          <View class="gap-3 p-4">
            {Array.from({ length: 24 }, (_, idx) => (
              <View class="rounded border border-border p-3">
                <Text>{`Timeline message ${idx + 1}`}</Text>
              </View>
            ))}
          </View>
        </Scroll>
        <View
          testID="fixture-composer"
          class="shrink-0 bg-background px-4 pb-3 pt-1"
          style={{ height: 96 }}
        >
          <View class="flex-1 justify-center rounded border border-border px-3">
            <Text>Message composer</Text>
          </View>
        </View>
        <If when={!keyboardOpen()}>
          <View
            testID="fixture-hud-bar"
            class="shrink-0 flex-row items-center border-t border-border px-4"
            style={{ height: 42 }}
          >
            <Text>HUD Status Bar</Text>
          </View>
        </If>
      </View>
    </View>
  );
}

mount(FixtureApp);

export default FixtureApp;
