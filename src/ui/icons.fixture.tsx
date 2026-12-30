import { mount, signal, Text, View } from "nsh";
import { DropdownMenu } from "nsh-shadcn";
import {
  CGearMark,
  HoverBaseButton,
  HoverDropdownMenuTrigger,
  HoverView,
  IconHoverScope,
  UiIcon,
  UiIconButton,
  resolveEffectiveIconHover,
  useIconHover,
  type IconMotionPreset,
  type IconName,
} from "./icons";
import { UiButton } from "./primitives";

function HoverProbe(props: {
  testID: string;
  hover?: boolean;
  motion?: IconMotionPreset;
}) {
  const inherited = useIconHover();
  const effective = () =>
    resolveEffectiveIconHover(props.hover, props.motion, inherited());
  return (
    <View class="flex-row items-center gap-1">
      <UiIcon name="workflow" hover={props.hover} motion={props.motion} class="size-3.5 tint-foreground" />
      <Text testID={props.testID}>{String(effective())}</Text>
    </View>
  );
}

function IconsFixture() {
  const pressed = signal(0);
  const rotated = signal(false);
  const dynamicIcon = signal<IconName>("cargo");
  const manualScope = signal(false);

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
        <HoverProbe testID="probe-outside" />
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
        <UiButton
          testID="fixture-toggle-rotate"
          variant="secondary"
          size="sm"
          label="Toggle rotate"
          onPress={() => rotated.set(!rotated())}
        />
        <UiButton
          testID="fixture-swap-icon"
          variant="secondary"
          size="sm"
          label="Swap icon"
          onPress={() => dynamicIcon.set(dynamicIcon() === "cargo" ? "python" : "cargo")}
        />
        <View testID="fixture-away" style={{ width: 20, height: 20 }} />
      </View>
      <View class="flex-row items-center gap-2">
        <UiButton testID="probe-uibutton" size="sm" variant="ghost">
          <HoverProbe testID="probe-uibutton-state" />
          <HoverProbe testID="probe-uibutton-explicit-false" hover={false} />
          <HoverProbe testID="probe-uibutton-motion" motion="spin" />
        </UiButton>
        <UiButton testID="probe-uibutton-disabled" size="sm" variant="ghost" disabled>
          <HoverProbe testID="probe-uibutton-disabled-state" />
        </UiButton>
        <UiButton testID="probe-uibutton-busy" size="sm" variant="ghost" busy>
          <HoverProbe testID="probe-uibutton-busy-state" />
        </UiButton>
        <UiButton
          testID="probe-uibutton-leading"
          variant="ghost"
          size="xs"
          leading={<HoverProbe testID="probe-uibutton-leading-state" />}
        >
          <HoverProbe testID="probe-uibutton-child-state" />
        </UiButton>
        <DropdownMenu
          trigger={
            <HoverDropdownMenuTrigger
              testID="probe-dropdown-trigger"
              variant="ghost"
              size="icon-sm"
              accessibilityLabel="Scripts"
            >
              <HoverProbe testID="probe-dropdown-state" />
            </HoverDropdownMenuTrigger>
          }
        >
          <View />
        </DropdownMenu>
        <HoverView testID="probe-hoverview" role="button" focusable>
          <HoverProbe testID="probe-hoverview-state" />
        </HoverView>
        <HoverBaseButton testID="probe-hoverbasebutton">
          <HoverProbe testID="probe-hoverbasebutton-state" />
        </HoverBaseButton>
        <HoverBaseButton testID="probe-hoverbasebutton-disabled" disabled>
          <HoverProbe testID="probe-hoverbasebutton-disabled-state" />
        </HoverBaseButton>
      </View>
      <View class="flex-row items-center gap-2">
        <UiButton
          testID="fixture-toggle-scope"
          variant="secondary"
          size="sm"
          label="Toggle scope"
          onPress={() => manualScope.set(!manualScope())}
        />
        <IconHoverScope hover={manualScope}>
          <HoverProbe testID="probe-scope-default" />
          <HoverProbe testID="probe-scope-false" hover={false} />
          <HoverProbe testID="probe-scope-true" hover={true} />
          <HoverProbe testID="probe-scope-motion" motion="spin" />
        </IconHoverScope>
      </View>
      <Text testID="fixture-press-count">{String(pressed())}</Text>
      <Text testID="fixture-dynamic-icon">{dynamicIcon()}</Text>
    </View>
  );
}

mount(() => <IconsFixture />);
