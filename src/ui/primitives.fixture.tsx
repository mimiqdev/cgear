import { colorScheme, mount, setColorScheme, signal, Text, View } from "nsh";
import { UiIcon, resolveEffectiveIconHover, useIconHover } from "./icons";
import { UiButton, UiErrorBanner } from "./primitives";

function HoverText(props: { testID: string }) {
  const inherited = useIconHover();
  return <Text testID={props.testID}>{String(resolveEffectiveIconHover(undefined, undefined, inherited()))}</Text>;
}

function PrimitivesFixture() {
  const presses = signal(0);
  const lastPressed = signal("none");
  const bannerError = signal<string | null>("Sample dismissible error");
  const trigger = (name: string) => {
    presses.set(presses() + 1);
    lastPressed.set(name);
  };

  return (
    <View testID="primitives-fixture-root" class="flex-col gap-3 bg-background p-4">
      <View class="flex-row flex-wrap items-center gap-2">
        <UiButton
          testID="btn-primary"
          variant="primary"
          size="sm"
          label="Save"
          leading={<UiIcon name="check" class="size-3 shrink-0 tint-sky-700 dark:tint-sky-300" />}
          onPress={() => trigger("primary")}
        >
          <HoverText testID="btn-primary-hover" />
        </UiButton>
        <UiButton
          testID="btn-success"
          variant="success"
          size="xs"
          label="Squash & merge"
          leading={<UiIcon name="gitMerge" class="size-3 shrink-0 tint-emerald-700 dark:tint-emerald-300" />}
          onPress={() => trigger("success")}
        />
        <UiButton
          testID="btn-danger"
          variant="danger"
          size="xs"
          label="Revoke"
          onPress={() => trigger("danger")}
        />
        <UiButton
          testID="btn-secondary"
          variant="secondary"
          size="md"
          label="Cancel"
          onPress={() => trigger("secondary")}
        />
        <UiButton
          testID="btn-default"
          size="sm"
          label="Default"
          onPress={() => trigger("default")}
        />
        <UiButton
          testID="btn-ghost"
          variant="ghost"
          size="sm"
          label="Pause"
          leading={<UiIcon name="pause" class="size-3 shrink-0 tint-muted-foreground" />}
          onPress={() => trigger("ghost")}
        />
        <UiButton
          testID="btn-ghost-selected"
          variant="ghost"
          size="sm"
          label="Active Ghost"
          selected
          onPress={() => trigger("ghost-selected")}
        />
        <UiButton
          testID="btn-primary-disabled"
          variant="primary"
          size="sm"
          label="Disabled Save"
          disabled
          onPress={() => trigger("disabled")}
        />
        <UiButton
          testID="btn-secondary-disabled"
          variant="secondary"
          size="sm"
          label="Disabled Cancel"
          disabled
          onPress={() => trigger("secondary-disabled")}
        />
        <UiButton
          testID="btn-success-busy"
          variant="success"
          size="xs"
          label="Merging…"
          busy
          onPress={() => trigger("busy")}
        />
        <UiButton
          testID="btn-toggle-scheme"
          variant="secondary"
          size="xs"
          label="Toggle theme"
          onPress={() => setColorScheme(colorScheme() === "dark" ? "light" : "dark")}
        />
      </View>
      <UiErrorBanner
        testID="primitives-error-banner"
        message={bannerError()}
        onDismiss={() => bannerError.set(null)}
        dismissTestID="primitives-error-banner-dismiss"
      />
      <View testID="btn-away" style={{ width: 20, height: 20 }} />
      <Text testID="btn-press-count">{String(presses())}</Text>
      <Text testID="btn-last-pressed">{lastPressed()}</Text>
      <Text testID="btn-scheme">{colorScheme()}</Text>
    </View>
  );
}

mount(() => <PrimitivesFixture />);
