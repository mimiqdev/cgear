import type { AccessibilityState, JSX, StyleProp, ViewRef, ViewStyle } from "nsh";
import { colorScheme, computed, Image, signal, Text, untracked, View } from "nsh";
import {
  Button as BaseButton,
  Select as BaseSelect,
  type SelectEntry,
  type SelectItem,
} from "nsh/base";
import {
  Alert,
  AlertDescription,
  Field,
  FieldDescription,
  FieldLabel,
  Input,
  Select,
  Switch,
  Textarea,
  Tooltip,
} from "nsh-shadcn";

import type { ThemeStyle } from "../runtime";
import { activeThemeStyle, cgearChamferFrameStyles, cgearChamferStyle } from "./cgearTheme";
import { createIconHover, IconHoverScope, UiIcon, UiIconButton } from "./icons";
import type { Tone } from "./logic";

/** Shared compact segmented-control track (Tier B: mutually-exclusive mode switch). */
export const COMPACT_SEGMENT_TRACK_CLASS =
  "inline-flex flex-row items-center gap-0.5 rounded-md bg-muted p-0.5 dark:bg-secondary";

/** Shared compact segmented-control inactive button base. */
export const COMPACT_SEGMENT_ITEM_CLASS =
  "h-5 rounded-[5px] border-0 px-2 text-[11px] font-medium text-muted-foreground transition hover:bg-transparent hover:text-foreground";

/** Shared compact segmented-control active thumb classes. */
export const COMPACT_SEGMENT_ACTIVE_CLASS =
  "bg-background text-foreground shadow-xs dark:bg-accent dark:text-foreground";

/** Shared compact segmented Tabs classes — matches COMPACT_SEGMENT_* across all views. */
export const COMPACT_TABS_LIST_CLASS =
  "h-6 rounded-md border-0 bg-muted p-0.5 dark:bg-secondary";

export const COMPACT_TABS_TRIGGER_CLASS =
  "h-5 rounded-[5px] border-0 px-2 text-[11px] font-medium text-muted-foreground hover:text-foreground selected:bg-background selected:text-foreground selected:shadow-xs dark:selected:border-transparent dark:selected:bg-accent dark:selected:text-foreground";

/**
 * Shared compact workbench input classes.
 * Overrides nsh-shadcn Input's `h-9 text-base md:text-sm border-input shadow-xs`
 * so dense IDE fields stay crisp 12px (`text-xs md:text-xs`) with hairline borders.
 */
export const COMPACT_INPUT_CLASS =
  "h-7 rounded-md border border-border bg-background px-2.5 py-1 text-xs md:text-xs text-foreground shadow-none placeholder:text-muted-foreground/80 focus-visible:border-ring focus-visible:ring-1 focus-visible:ring-ring/35 dark:bg-secondary/50";

/** Shared primary action button polish: borderless low-opacity soft sky fill, calm disabled state. */
export const PRIMARY_ACTION_BUTTON_CLASS =
  "rounded-none border-0 border-transparent bg-sky-600/12 text-sky-700 shadow-none hover:bg-sky-600/20 active:opacity-85 disabled:bg-muted/70 disabled:text-muted-foreground disabled:shadow-none disabled:opacity-100 dark:bg-sky-400/16 dark:text-sky-300 dark:hover:bg-sky-400/24";

/** Shared success/merge action button polish: borderless low-opacity soft emerald fill. */
export const SUCCESS_ACTION_BUTTON_CLASS =
  "rounded-none border-0 border-transparent bg-emerald-600/12 text-emerald-700 shadow-none hover:bg-emerald-600/20 active:opacity-85 disabled:bg-muted/70 disabled:text-muted-foreground disabled:shadow-none disabled:opacity-100 dark:bg-emerald-500/16 dark:text-emerald-300 dark:hover:bg-emerald-500/24";

/** Shared danger action button polish: borderless low-opacity soft red fill. */
export const DANGER_ACTION_BUTTON_CLASS =
  "rounded-none border-0 border-transparent bg-red-600/10 text-red-700 shadow-none hover:bg-red-600/18 active:opacity-85 disabled:bg-muted/70 disabled:text-muted-foreground disabled:shadow-none disabled:opacity-100 dark:bg-red-500/14 dark:text-red-300 dark:hover:bg-red-500/22";

/** Shared calm toolbar ghost button classes (secondary chrome stays muted until hover). */
export const GHOST_TOOLBAR_BUTTON_CLASS =
  "border-0 border-transparent bg-transparent text-muted-foreground shadow-none hover:bg-accent/70 hover:text-foreground active:opacity-80";

/** Shared soft-tinted danger/attention badge classes (overrides Badge's solid destructive pill). */
export const SOFT_DANGER_BADGE_CLASS =
  "rounded-md border border-red-500/25 bg-red-500/12 text-red-700 dark:border-red-400/25 dark:bg-red-500/15 dark:text-red-300 font-medium tabular-nums";

/** Shared soft-tinted warning/Needs-You badge classes (amber attention pill). */
export const SOFT_WARNING_BADGE_CLASS =
  "rounded-md border border-amber-500/30 bg-amber-500/15 text-amber-700 dark:border-amber-400/30 dark:bg-amber-500/18 dark:text-amber-300 font-semibold tabular-nums";

export type ButtonVariant = "primary" | "success" | "secondary" | "ghost" | "danger";
export type ChamferedButtonVariant = "primary" | "success" | "danger" | "secondary";
export type ButtonSize = "xs" | "sm" | "md" | "lg";

export const CHAMFER_PX_BY_SIZE: Readonly<Record<ButtonSize, number>> = {
  xs: 5,
  sm: 6,
  md: 7,
  lg: 8,
};

export const BUTTON_HEIGHT_BY_SIZE: Readonly<Record<ButtonSize, number>> = {
  xs: 24,
  sm: 28,
  md: 32,
  lg: 36,
};

export interface ChamferFillPalette {
  readonly rest: string;
  readonly hover: string;
  readonly disabled: string;
}

function round1(value: number): number {
  return Math.round(value * 10) / 10;
}

function resolveButtonVariant(variant?: ButtonVariant): ButtonVariant {
  return variant ?? "secondary";
}

export function isChamferedButtonVariant(
  variant: ButtonVariant | undefined,
  selected = false,
): boolean {
  return resolveButtonVariant(variant) !== "ghost" || selected;
}

function resolveChamferPaletteVariant(
  variant: ButtonVariant | undefined,
  selected: boolean,
): ChamferedButtonVariant | null {
  const effective = resolveButtonVariant(variant);
  if (effective !== "ghost") return effective;
  return selected ? "secondary" : null;
}

/**
 * Diagonal 45° chamfer polygon (top-left + bottom-right cut, crisp 90° top-right and
 * bottom-left corners) for a pixel box. Clamps the chamfer inset to half the shortest
 * dimension so tiny buttons never self-intersect.
 */
export function diagonalChamferPoints(
  width: number,
  height: number,
  chamferPx: number,
): string {
  const w = Math.max(1, round1(width));
  const h = Math.max(1, round1(height));
  const c = Math.max(0, round1(Math.min(chamferPx, w / 2, h / 2)));
  return `${c},0 ${w},0 ${w},${round1(h - c)} ${round1(w - c)},${h} 0,${h} 0,${c}`;
}

export function resolveChamferFillPalette(
  variant: ChamferedButtonVariant,
  scheme: "light" | "dark",
): ChamferFillPalette {
  if (scheme === "dark") {
    switch (variant) {
      case "primary":
        return {
          rest: "rgba(56, 189, 248, 0.16)",
          hover: "rgba(56, 189, 248, 0.24)",
          disabled: "rgba(161, 161, 170, 0.12)",
        };
      case "success":
        return {
          rest: "rgba(16, 185, 129, 0.16)",
          hover: "rgba(16, 185, 129, 0.24)",
          disabled: "rgba(161, 161, 170, 0.12)",
        };
      case "danger":
        return {
          rest: "rgba(239, 68, 68, 0.14)",
          hover: "rgba(239, 68, 68, 0.22)",
          disabled: "rgba(161, 161, 170, 0.12)",
        };
      case "secondary":
        return {
          rest: "rgba(148, 163, 184, 0.14)",
          hover: "rgba(148, 163, 184, 0.22)",
          disabled: "rgba(161, 161, 170, 0.10)",
        };
    }
  }
  switch (variant) {
    case "primary":
      return {
        rest: "rgba(2, 132, 199, 0.12)",
        hover: "rgba(2, 132, 199, 0.20)",
        disabled: "rgba(113, 113, 122, 0.10)",
      };
    case "success":
      return {
        rest: "rgba(5, 150, 105, 0.12)",
        hover: "rgba(5, 150, 105, 0.20)",
        disabled: "rgba(113, 113, 122, 0.10)",
      };
    case "danger":
      return {
        rest: "rgba(220, 38, 38, 0.10)",
        hover: "rgba(220, 38, 38, 0.18)",
        disabled: "rgba(113, 113, 122, 0.10)",
      };
    case "secondary":
      return {
        rest: "rgba(15, 23, 42, 0.07)",
        hover: "rgba(15, 23, 42, 0.13)",
        disabled: "rgba(113, 113, 122, 0.08)",
      };
  }
}

export function diagonalChamferSvgUri(options: {
  fill: string;
  width?: number | null;
  height?: number | null;
  chamferPx?: number;
  fallbackWidth?: number;
  fallbackHeight?: number;
}): string {
  const measured =
    typeof options.width === "number" &&
    options.width > 0 &&
    typeof options.height === "number" &&
    options.height > 0;
  const w = measured ? options.width! : (options.fallbackWidth ?? 96);
  const h = measured ? options.height! : (options.fallbackHeight ?? 28);
  const c = options.chamferPx ?? 6;
  const points = diagonalChamferPoints(w, h, c);
  const svg = `<svg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 ${round1(w)} ${round1(h)}' preserveAspectRatio='none'><polygon points='${points}' fill='${options.fill}'/></svg>`;
  return `data:image/svg+xml,${encodeURIComponent(svg)}`;
}

export function resolveUiButtonTextColorClass(
  variant: ButtonVariant | undefined,
  disabled: boolean,
  selected: boolean,
): string {
  const effective = resolveButtonVariant(variant);
  if (disabled) return "text-muted-foreground";
  if (effective === "primary") return "text-sky-700 dark:text-sky-300";
  if (effective === "success") return "text-emerald-700 dark:text-emerald-300";
  if (effective === "danger") return "text-red-700 dark:text-red-300";
  if (selected) return "text-foreground";
  if (effective === "ghost") return "text-muted-foreground group-hover:text-foreground";
  return "text-foreground";
}

export interface UiButtonProps {
  ref?: (el: ViewRef | null) => void;
  variant?: ButtonVariant;
  size?: ButtonSize;
  /** Optional chamfer corner cut in px (defaults to `CHAMFER_PX_BY_SIZE[size]`). */
  chamferPx?: number;
  label?: string;
  leading?: JSX.Element;
  trailing?: JSX.Element;
  children?: JSX.Element;
  onPress?: () => void;
  onMouseEnter?: (e: any) => void;
  onMouseLeave?: (e: any) => void;
  disabled?: boolean;
  busy?: boolean;
  selected?: boolean;
  expanded?: boolean | null;
  accessibilityLabel?: string;
  accessibilityHint?: string | null;
  accessibilityState?: AccessibilityState;
  class?: string;
  classList?: Record<string, boolean | undefined>;
  contentClass?: string;
  style?: StyleProp<ViewStyle>;
  testID?: string;
  mono?: boolean;
}

export function UiButton(props: UiButtonProps) {
  const isDisabled = () => Boolean(props.disabled || props.busy);
  const iconHover = createIconHover(isDisabled);
  const measuredSize = signal<{ width: number; height: number } | null>(null);
  const resolvedSize = (): ButtonSize => props.size ?? "md";
  const chamferPaletteVariant = () =>
    resolveChamferPaletteVariant(props.variant, props.selected === true);
  const chamfered = () => chamferPaletteVariant() !== null;

  const chamferSvg = computed(() => {
    const variant = chamferPaletteVariant();
    if (variant === null) return "";
    const palette = resolveChamferFillPalette(variant, colorScheme());
    const fill = isDisabled()
      ? palette.disabled
      : iconHover.hovered()
        ? palette.hover
        : palette.rest;
    const size = resolvedSize();
    const box = measuredSize();
    return diagonalChamferSvgUri({
      fill,
      width: box?.width ?? null,
      height: box?.height ?? null,
      chamferPx: props.chamferPx ?? CHAMFER_PX_BY_SIZE[size],
      fallbackHeight: BUTTON_HEIGHT_BY_SIZE[size],
    });
  });

  const textSizeClass = () => {
    const size = resolvedSize();
    if (size === "xs" || size === "sm") return "text-xs";
    return "text-sm";
  };

  const sizeClass = () => {
    switch (resolvedSize()) {
      case "xs":
        return "h-6 gap-1 px-2 text-xs";
      case "sm":
        return "h-7 gap-1.5 px-2.5 text-xs";
      case "md":
        return "h-8 gap-1.5 px-3 text-sm";
      case "lg":
        return "h-9 gap-2 px-4 text-sm";
    }
  };

  const variantClass = () => {
    const variant = props.variant;
    const selected = props.selected === true;
    if (isChamferedButtonVariant(variant, selected)) {
      return `rounded-none border-0 border-transparent bg-transparent shadow-none disabled:opacity-100 ${resolveUiButtonTextColorClass(variant, isDisabled(), selected)}`;
    }
    return "rounded-[2px] border-0 border-transparent bg-transparent text-muted-foreground shadow-none hover:bg-accent/70 hover:text-foreground disabled:opacity-45";
  };

  const rootClass = () =>
    [
      "group relative shrink-0 flex-row items-center justify-center font-medium transition select-none active:opacity-85 outline-none focus-visible:ring-2 focus-visible:ring-ring/50",
      sizeClass(),
      variantClass(),
      props.mono === true ? "font-mono" : "",
      props.class ?? "",
    ]
      .filter(Boolean)
      .join(" ");

  const labelClass = () =>
    [
      "leading-none font-medium whitespace-nowrap",
      textSizeClass(),
      props.mono === true ? "font-mono" : "",
      resolveUiButtonTextColorClass(props.variant, isDisabled(), props.selected === true),
    ]
      .filter(Boolean)
      .join(" ");

  return (
    <BaseButton
      ref={props.ref}
      disabled={isDisabled()}
      selected={props.selected}
      busy={props.busy}
      expanded={props.expanded}
      accessibilityLabel={props.accessibilityLabel ?? props.label ?? null}
      accessibilityHint={props.accessibilityHint}
      accessibilityState={{
        ...props.accessibilityState,
        selected: props.selected ?? props.accessibilityState?.selected,
        busy: props.busy ?? props.accessibilityState?.busy,
        disabled: isDisabled(),
        expanded: props.expanded ?? props.accessibilityState?.expanded,
      }}
      onPress={props.onPress}
      onMouseEnter={(e) => {
        iconHover.onMouseEnter();
        props.onMouseEnter?.(e);
      }}
      onMouseLeave={(e) => {
        iconHover.onMouseLeave();
        props.onMouseLeave?.(e);
      }}
      onLayout={(event) => {
        const w = Math.round(event.bounds.size.width);
        const h = Math.round(event.bounds.size.height);
        const prev = untracked(measuredSize);
        if (w > 0 && h > 0 && (prev?.width !== w || prev?.height !== h)) {
          measuredSize.set({ width: w, height: h });
        }
      }}
      style={props.style}
      testID={props.testID}
      class={rootClass()}
      classList={props.classList}
    >
      <If when={chamfered()}>
        <Image
          src={chamferSvg()}
          importantForAccessibility="no"
          class="pointer-events-none absolute inset-0"
          style={{ width: "100%", height: "100%", objectFit: "fill" }}
        />
      </If>
      <IconHoverScope hover={iconHover.hovered}>
        <If when={props.leading !== undefined}>
          <View class="relative shrink-0 flex-row items-center justify-center">
            {props.leading}
          </View>
        </If>
        <If when={props.label !== undefined}>
          <Text class={`relative ${labelClass()}`}>{props.label}</Text>
        </If>
        <If when={props.children !== undefined}>
          <View class={props.contentClass ?? "relative flex-row items-center justify-center gap-1.5"}>
            {props.children}
          </View>
        </If>
        <If when={props.trailing !== undefined}>
          <View class="relative shrink-0 flex-row items-center justify-center">
            {props.trailing}
          </View>
        </If>
      </IconHoverScope>
    </BaseButton>
  );
}

export interface UiBadgeProps {
  label: string;
  tone?: Tone;
  testID?: string;
  mono?: boolean;
}

export function UiBadge(props: UiBadgeProps) {
  const isShortMonoGlyph = () => props.mono === true && props.label.trim().length <= 2;
  const showDot = () =>
    !isShortMonoGlyph() &&
    props.tone !== undefined &&
    props.tone !== "neutral";

  return (
    <View
      testID={props.testID}
      class="shrink-0 flex-row items-center gap-1"
    >
      <If when={showDot()}>
        <View
          class="size-1.5 shrink-0 rounded-full"
          classList={{
            "bg-sky-500": props.tone === "info",
            "bg-emerald-500": props.tone === "success",
            "bg-amber-500": props.tone === "warning",
            "bg-red-500": props.tone === "danger",
            "bg-foreground/70": props.tone === "accent",
          }}
        />
      </If>
      <Text
        class="text-[11px] font-medium leading-none"
        classList={{
          "font-mono": props.mono === true,
          "font-semibold": isShortMonoGlyph(),
          "text-muted-foreground":
            props.tone === undefined || props.tone === "neutral",
          "text-sky-600 dark:text-sky-400": props.tone === "info",
          "text-emerald-600 dark:text-emerald-400": props.tone === "success",
          "text-amber-700 dark:text-amber-400": props.tone === "warning",
          "text-red-600 dark:text-red-400": props.tone === "danger",
          "text-foreground": props.tone === "accent",
        }}
      >
        {props.label}
      </Text>
    </View>
  );
}

export interface UiErrorBannerProps {
  message: string | null | undefined;
  tone?: "error" | "warning" | "info" | "success";
  actionLabel?: string;
  onAction?: () => void;
  onDismiss?: () => void;
  dismissTestID?: string;
  testID?: string;
}

export function UiErrorBanner(props: UiErrorBannerProps) {
  return (
    <If when={props.message}>
      {(message) => (
        <Alert
          testID={props.testID}
          variant={
            props.tone === undefined || props.tone === "error"
              ? "destructive"
              : "default"
          }
          class="flex flex-row items-start gap-2 rounded-lg border px-2.5 py-2 text-xs"
          classList={{
            "border-red-500/30 bg-red-500/10 text-red-700 dark:border-red-400/30 dark:text-red-300":
              props.tone === undefined || props.tone === "error",
            "border-amber-500/30 bg-amber-500/10 text-amber-800 dark:border-amber-400/30 dark:text-amber-300":
              props.tone === "warning",
            "border-sky-500/30 bg-sky-500/10 text-sky-800 dark:border-sky-400/30 dark:text-sky-300":
              props.tone === "info",
            "border-emerald-500/30 bg-emerald-500/10 text-emerald-800 dark:border-emerald-400/30 dark:text-emerald-300":
              props.tone === "success",
          }}
        >
          <AlertDescription
            description={message()}
            class="flex flex-1 min-w-0 text-xs leading-relaxed select-text"
            classList={{
              "text-red-700 dark:text-red-300":
                props.tone === undefined || props.tone === "error",
              "text-amber-800 dark:text-amber-300": props.tone === "warning",
              "text-sky-800 dark:text-sky-300": props.tone === "info",
              "text-emerald-800 dark:text-emerald-300": props.tone === "success",
            }}
          />
          <If when={props.actionLabel && props.onAction}>
            <UiButton
              size="xs"
              variant="secondary"
              label={props.actionLabel}
              onPress={() => props.onAction?.()}
            />
          </If>
          <If when={props.onDismiss !== undefined}>
            <UiIconButton
              icon="x"
              size="xs"
              accessibilityLabel="Dismiss"
              testID={props.dismissTestID}
              class="-my-0.5 -mr-1 shrink-0"
              onPress={() => props.onDismiss?.()}
            />
          </If>
        </Alert>
      )}
    </If>
  );
}

export interface UiFieldProps {
  label: string;
  value: string;
  onChange: (value: string) => void;
  placeholder?: string;
  masked?: boolean;
  multiline?: boolean;
  hint?: string;
  testID?: string;
  onSubmit?: () => void;
  mono?: boolean;
}

export function UiField(props: UiFieldProps) {
  return (
    <Field class="flex-1 gap-1 min-w-0">
      <FieldLabel
        label={props.label}
        class="text-xs font-medium text-muted-foreground"
      />
      <If
        when={props.multiline}
        else={
          <Input
            testID={props.testID}
            type={props.masked ? "password" : "text"}
            value={props.value}
            onChange={({ value }) => props.onChange(value)}
            onSubmit={() => props.onSubmit?.()}
            placeholder={props.placeholder}
            class="h-8 w-full rounded-md border border-input bg-background px-2.5 py-1.5 text-sm text-foreground placeholder:text-muted-foreground"
            classList={{ "font-mono text-xs": props.mono === true }}
          />
        }
      >
        <Textarea
          testID={props.testID}
          value={props.value}
          onChange={({ value }) => props.onChange(value)}
          onSubmit={() => props.onSubmit?.()}
          placeholder={props.placeholder}
          class="min-h-16 w-full rounded-md border border-input bg-background px-2.5 py-1.5 text-sm text-foreground placeholder:text-muted-foreground"
          classList={{ "font-mono text-xs": props.mono === true }}
        />
      </If>
      <If when={props.hint}>
        {(hint) => (
          <FieldDescription
            label={hint()}
            class="mt-0 text-xs text-muted-foreground"
          />
        )}
      </If>
    </Field>
  );
}

export interface UiToggleProps {
  checked: boolean;
  onChange: (checked: boolean) => void;
  label: string;
  accessibilityLabel?: string;
}

export function UiToggle(props: UiToggleProps) {
  return (
    <View class="flex-row items-center gap-2">
      <Switch
        checked={props.checked}
        onCheckedChange={(e) => props.onChange(e.checked)}
        accessibilityLabel={props.accessibilityLabel ?? props.label}
      />
      <Text class="text-xs text-muted-foreground">{props.label}</Text>
    </View>
  );
}

export interface CompactSelectProps {
  items: readonly SelectItem[];
  value?: string | null;
  defaultValue?: string | null;
  placeholder?: string | null;
  size?: "xs" | "sm";
  disabled?: boolean;
  mono?: boolean;
  themeStyle?: ThemeStyle;
  accessibilityLabel?: string | null;
  testID?: string;
  class?: string;
  contentClass?: string;
  leading?: JSX.Element;
  renderItemLeading?: (entry: SelectEntry) => JSX.Element;
  onValueChange?: (event: { value: string | null }) => void;
}

const COMPACT_SELECT_POPUP_BASE =
  "relative z-50 min-w-[9.5rem] rounded-lg border border-border/80 bg-popover text-popover-foreground shadow-md";
const COMPACT_SELECT_ITEM_CLASS =
  "group relative flex-row w-full cursor-default items-center justify-between min-h-7 gap-2 rounded-sm py-1.5 px-2.5 text-xs outline-hidden select-none focus:bg-accent focus:text-accent-foreground disabled:opacity-40";
const COMPACT_SELECT_GROUP_CLASS =
  "px-2 py-1 text-[10px] font-semibold uppercase tracking-wider text-muted-foreground";

/**
 * Compact desktop-IDE Select built on `nsh/base`'s native `Select`.
 * Matches T3's borderless soft-pill toolbar dropdown (`h-6`/`h-7`, `text-xs`)
 * instead of `nsh-shadcn` 0.1.5's hardcoded `h-8 text-sm border-input` form trigger.
 * Under C-Gear, applies the unified 45° top-left + bottom-right chamfer (`c = 5px`).
 */
export function CompactSelect(props: CompactSelectProps) {
  const ownValue = signal<string | null>(props.defaultValue ?? null);
  const triggerHover = createIconHover(() => props.disabled === true);
  const effectiveThemeStyle = () => props.themeStyle ?? activeThemeStyle();
  const isCGear = () => effectiveThemeStyle() === "cgear";
  const currentValue = computed(() =>
    props.value !== undefined ? props.value : ownValue(),
  );
  const selectedTitle = computed(() => {
    const val = currentValue();
    if (val === null || val === undefined) return null;
    const match = props.items.find((item) => item.value === val);
    return match?.title ?? null;
  });
  const isMono = () =>
    props.mono === true || (props.class?.includes("font-mono") ?? false);
  const sizeClass = () =>
    props.size === "sm" ? "h-7 gap-1.5 px-2.5 text-xs" : "h-6 gap-1 px-2 text-xs";
  const triggerClass = () =>
    [
      "flex-row items-center justify-between font-medium transition outline-none",
      isCGear() ? "rounded-none" : "rounded-md",
      "bg-muted/85 text-foreground/90 hover:bg-accent active:opacity-85",
      "dark:bg-secondary dark:hover:bg-accent",
      "focus-visible:ring-2 focus-visible:ring-ring/50",
      "disabled:opacity-45",
      sizeClass(),
      props.class ?? "",
    ]
      .filter(Boolean)
      .join(" ");
  const popupClass = () =>
    props.contentClass
      ? `${COMPACT_SELECT_POPUP_BASE} ${props.contentClass}`
      : COMPACT_SELECT_POPUP_BASE;

  return (
    <BaseSelect
      items={[...props.items]}
      {...(props.value !== undefined ? { value: props.value } : {})}
      defaultValue={props.defaultValue ?? null}
      placeholder={props.placeholder ?? null}
      disabled={props.disabled === true}
      accessibilityLabel={props.accessibilityLabel ?? null}
      testID={props.testID}
      presentation="popover"
      placement="bottom"
      align="start"
      offset={4}
      popupClass={popupClass()}
      listClass="p-1"
      groupClass={COMPACT_SELECT_GROUP_CLASS}
      itemClass={COMPACT_SELECT_ITEM_CLASS}
      renderItem={(entry: SelectEntry) => (
        <View class="flex-1 min-w-0 flex-row items-center justify-between gap-2">
          <View class="min-w-0 flex-1 flex-row items-center gap-2">
            <If when={props.renderItemLeading !== undefined}>
              <View class="shrink-0 items-center justify-center">
                {props.renderItemLeading?.(entry)}
              </View>
            </If>
            <Text
              class="min-w-0 flex-1 truncate text-xs text-popover-foreground"
              classList={{ "font-mono": isMono() }}
            >
              {entry.title}
            </Text>
          </View>
          <UiIcon
            name="check"
            class="size-3 shrink-0 tint-muted-foreground opacity-0 group-selected:opacity-100"
          />
        </View>
      )}
      trigger={
        <View
          class={triggerClass()}
          style={cgearChamferStyle(effectiveThemeStyle(), 5)}
          onMouseEnter={triggerHover.onMouseEnter}
          onMouseLeave={triggerHover.onMouseLeave}
        >
          <IconHoverScope hover={triggerHover.hovered}>
            <If when={props.leading !== undefined}>
              <View class="shrink-0 items-center justify-center">
                {props.leading}
              </View>
            </If>
            <Text
              class="min-w-0 flex-1 truncate text-xs"
              classList={{
                "text-muted-foreground": selectedTitle() === null,
                "font-mono": isMono(),
              }}
            >
              {selectedTitle() ?? props.placeholder ?? ""}
            </Text>
            <UiIcon
              name="chevronDown"
              class="size-3 shrink-0 tint-muted-foreground opacity-70"
            />
          </IconHoverScope>
        </View>
      }
      onChange={({ value }) => {
        if (props.value === undefined) ownValue.set(value);
        props.onValueChange?.({ value });
      }}
    />
  );
}

export interface UiSelectProps {
  items?: readonly SelectItem[];
  value?: string | null;
  defaultValue?: string | null;
  placeholder?: string | null;
  size?: "default" | "sm";
  disabled?: boolean;
  invalid?: boolean;
  themeStyle?: ThemeStyle;
  accessibilityLabel?: string | null;
  testID?: string;
  class?: string;
  contentClass?: string | null;
  onValueChange?: (event: { value: string | null }) => void;
  onOpenChange?: (event: { open: boolean }) => void;
}

const UI_SELECT_POPUP_BASE =
  "relative z-50 min-w-[9.5rem] rounded-md border border-border bg-popover text-popover-foreground shadow-md";
const UI_SELECT_ITEM_CLASS =
  "group relative flex-row w-full cursor-default items-center justify-between min-h-7 gap-2 rounded-sm py-1.5 px-2.5 text-sm outline-hidden select-none focus:bg-accent focus:text-accent-foreground disabled:opacity-50";

/**
 * Form-density Select matching `nsh-shadcn` `Select` (`h-9`/`h-8`, `text-sm`, bordered).
 * In Clean theme, renders `nsh-shadcn`'s `<Select>` directly (preserving default shadow,
 * menu min-width, icon size, animation, and responsive sheet presentation on mobile).
 * In C-Gear theme, uses a custom trigger with the unified 45° top-left + bottom-right
 * open-notch chamfer (`c = 5px`).
 */
export function UiSelect(props: UiSelectProps) {
  const ownValue = signal<string | null>(props.defaultValue ?? null);
  const triggerHover = createIconHover(() => props.disabled === true);
  const effectiveThemeStyle = () => props.themeStyle ?? activeThemeStyle();
  const isCGear = () => effectiveThemeStyle() === "cgear";
  const currentValue = computed(() =>
    props.value !== undefined ? props.value : ownValue(),
  );
  const selectedTitle = computed(() => {
    const val = currentValue();
    if (val === null || val === undefined) return null;
    const match = (props.items ?? []).find((item) => item.value === val);
    return match?.title ?? null;
  });
  const sizeClass = () =>
    props.size === "sm" ? "h-8 gap-1.5 px-2.5 text-sm" : "h-9 gap-2 px-3 text-sm";
  const triggerClass = () =>
    [
      "flex-row items-center justify-between rounded-none border bg-transparent shadow-none outline-none transition",
      "dark:bg-input/30 dark:hover:bg-input/50",
      props.invalid === true ? "border-destructive" : "border-input",
      "focus-visible:border-ring focus-visible:ring-2 focus-visible:ring-ring/40",
      "disabled:opacity-50",
      sizeClass(),
      props.class ?? "",
    ]
      .filter(Boolean)
      .join(" ");
  const popupClass = () =>
    props.contentClass
      ? `${UI_SELECT_POPUP_BASE} ${props.contentClass}`
      : UI_SELECT_POPUP_BASE;

  return (
    <If
      when={isCGear()}
      else={
        <Select
          items={props.items ? [...props.items] : undefined}
          {...(props.value !== undefined ? { value: props.value } : {})}
          defaultValue={props.value === undefined ? ownValue() : props.defaultValue}
          placeholder={props.placeholder}
          size={props.size}
          disabled={props.disabled}
          invalid={props.invalid}
          accessibilityLabel={props.accessibilityLabel}
          testID={props.testID}
          class={props.class}
          contentClass={props.contentClass}
          onValueChange={(event) => {
            if (props.value === undefined) ownValue.set(event.value);
            props.onValueChange?.(event);
          }}
          onOpenChange={props.onOpenChange}
        />
      }
    >
      <BaseSelect
        items={[...(props.items ?? [])]}
        {...(props.value !== undefined ? { value: props.value } : {})}
        defaultValue={props.value === undefined ? ownValue() : (props.defaultValue ?? null)}
        placeholder={props.placeholder ?? null}
        disabled={props.disabled === true}
        accessibilityLabel={props.accessibilityLabel ?? null}
        testID={props.testID}
        presentation="popover"
        placement="bottom"
        align="start"
        offset={4}
        popupClass={popupClass()}
        listClass="p-1"
        groupClass={COMPACT_SELECT_GROUP_CLASS}
        itemClass={UI_SELECT_ITEM_CLASS}
        onOpenChange={props.onOpenChange}
        renderItem={(entry: SelectEntry) => (
          <View class="flex-1 min-w-0 flex-row items-center justify-between gap-2">
            <Text class="min-w-0 flex-1 truncate text-sm text-popover-foreground">
              {entry.title}
            </Text>
            <UiIcon
              name="check"
              class="size-3.5 shrink-0 tint-muted-foreground opacity-0 group-selected:opacity-100"
            />
          </View>
        )}
        trigger={
          <View
            class={triggerClass()}
            style={cgearChamferFrameStyles("cgear", 5).outer}
            onMouseEnter={triggerHover.onMouseEnter}
            onMouseLeave={triggerHover.onMouseLeave}
          >
            <IconHoverScope hover={triggerHover.hovered}>
              <Text
                class="min-w-0 flex-1 truncate text-sm"
                classList={{
                  "text-muted-foreground": selectedTitle() === null,
                  "text-foreground": selectedTitle() !== null,
                }}
              >
                {selectedTitle() ?? props.placeholder ?? ""}
              </Text>
              <UiIcon
                name="chevronDown"
                class="size-3.5 shrink-0 tint-muted-foreground opacity-65"
              />
            </IconHoverScope>
          </View>
        }
        onChange={({ value }) => {
          if (props.value === undefined) ownValue.set(value);
          props.onValueChange?.({ value });
        }}
      />
    </If>
  );
}

export interface UiTooltipProps {
  text?: string;
  lines?: readonly string[];
  side?: "top" | "bottom" | "left" | "right";
  align?: "start" | "center" | "end";
  delayDuration?: number;
  sideOffset?: number;
  open?: boolean | null;
  trigger: JSX.Element;
}

export function UiTooltip(props: UiTooltipProps) {
  return (
    <Tooltip
      open={props.open ?? null}
      side={props.side ?? "top"}
      align={props.align ?? "center"}
      delayDuration={props.delayDuration ?? 400}
      sideOffset={props.sideOffset ?? 0}
      trigger={props.trigger}
    >
      <View class="z-50 w-fit rounded-md bg-foreground px-2.5 py-1 shadow-md">
        <If when={props.lines !== undefined && props.lines.length > 0}>
          <View class="gap-0.5">
            <Each of={props.lines ?? []} key={(_line, idx) => String(idx)}>
              {(line) => <Text class="font-mono text-xs text-background">{line()}</Text>}
            </Each>
          </View>
        </If>
        <If when={props.lines === undefined || props.lines.length === 0}>
          <Text class="text-xs text-background">{props.text ?? ""}</Text>
        </If>
      </View>
    </Tooltip>
  );
}
