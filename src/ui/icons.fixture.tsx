import { mount, signal, Text, View } from "nsh";
import { Button } from "nsh-shadcn";
import { CGearMark, UiIcon, UiIconButton, type IconName } from "./icons";

function IconsFixture() {
  const pressed = signal(0);
  const rotated = signal(false);
  const dynamicIcon = signal<IconName>("cargo");

  return (
    <View testID="icons-fixture-root" class="flex-col gap-3 p-4">
      <CGearMark class="size-4 shrink-0" />
      <View class="flex-row items-center gap-2">
        <UiIcon name="search" class="size-4 tint-muted-foreground" />
        <UiIcon
          name="chevronRight"
          rotateDeg={() => (rotated() ? 90 : 0)}
          class="size-3 tint-foreground"
        />
        <UiIcon name="refresh" motion="spin" class="size-3.5 tint-primary" />
        <UiIcon name="python" class="size-3.5 tint-muted-foreground" />
        <UiIcon name="node" class="size-3.5 tint-muted-foreground" />
        <UiIcon name={dynamicIcon()} class="size-4 tint-foreground" />
      </View>
      <View class="flex-row items-center gap-2">
        <UiIconButton
          testID="fixture-delete-button"
          icon="trash"
          tone="danger"
          size="sm"
          accessibilityLabel="Delete item"
          onPress={() => pressed.set(pressed() + 1)}
        />
        <Button
          testID="fixture-toggle-rotate"
          label="Toggle rotate"
          onPress={() => rotated.set(!rotated())}
        />
        <Button
          testID="fixture-swap-icon"
          label="Swap icon"
          onPress={() => dynamicIcon.set(dynamicIcon() === "cargo" ? "python" : "cargo")}
        />
      </View>
      <Text testID="fixture-press-count">{String(pressed())}</Text>
      <Text testID="fixture-dynamic-icon">{dynamicIcon()}</Text>
    </View>
  );
}

mount(() => <IconsFixture />);
