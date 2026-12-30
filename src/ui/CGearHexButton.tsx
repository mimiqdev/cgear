import { Image, Text, View } from "nsh";

import { hexagonPoints, withAlpha, type CGearChromePalette } from "./cgearTheme";
import { HoverView, UiIcon, type IconName } from "./icons";

export interface CGearHexButtonProps {
  palette: CGearChromePalette;
  icon: IconName;
  label: string;
  testID: string;
  /** Omitted when an overlay (a Popover) wraps the button as its trigger and opens itself. */
  onPress?: () => void;
  /** Lit: the page it opens is showing, or the feature it controls is on. */
  active?: boolean;
  /** A count in a red corner pip, such as unread notifications. */
  badge?: number;
  accessibilityState?: { selected?: boolean; expanded?: boolean };
}

/** A C-Gear bottom-row button: a glowing hexagon outline around an LCD-green icon. */
export function CGearHexButton(props: CGearHexButtonProps) {
  const p = () => props.palette;
  const badge = () => props.badge ?? 0;
  return (
    <HoverView
      role="button"
      focusable
      testID={props.testID}
      accessibilityLabel={props.label}
      accessibilityState={props.accessibilityState}
      onPress={props.onPress}
      class="items-center justify-center opacity-90 hover:opacity-100 active:opacity-70 focus-visible:opacity-100"
      style={{ width: 32, height: 30 }}
    >
      <Image
        src={hexSvg(p().lcd, props.active === true)}
        class="absolute inset-0"
        style={{ filter: `drop-shadow(0 0 ${props.active === true ? 5 : 3}px ${withAlpha(p().lcd, 0.6)})` }}
      />
      <UiIcon name={props.icon} class="size-3.5 shrink-0 tint-emerald-400" />
      <If when={badge() > 0}>
        <View
          class="absolute items-center justify-center rounded-full px-0.5"
          style={{
            right: -2,
            top: -1,
            minWidth: 13,
            height: 13,
            backgroundColor: p().red,
            boxShadow: `0 0 6px ${p().red}`,
          }}
        >
          <Text style={{ color: "#ffffff", fontSize: 8, fontWeight: "700" }}>{badge() > 9 ? "9+" : String(badge())}</Text>
        </View>
      </If>
    </HoverView>
  );
}

function hexSvg(color: string, active: boolean): string {
  const fill = active ? withAlpha(color, 0.22) : "none";
  return `data:image/svg+xml,${encodeURIComponent(
    `<svg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 32 30'><polygon points='${hexagonPoints(16, 15, 13.5)}' fill='${fill}' stroke='${color}' stroke-width='1.8'/></svg>`,
  )}`;
}
