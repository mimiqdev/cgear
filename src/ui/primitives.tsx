import type { JSX, StyleProp, ViewStyle } from "nsh";
import { computed, signal, Text, View } from "nsh";
import { Select as BaseSelect, type SelectEntry, type SelectItem } from "nsh/base";
import {
  Alert,
  AlertDescription,
  Badge,
  type BadgeVariant,
  Button,
  type ButtonVariant as ShadcnButtonVariant,
  Field,
  FieldDescription,
  FieldLabel,
  Input,
  Switch,
  Textarea,
  Tooltip,
} from "nsh-shadcn";

import { UiIcon } from "./icons";
import type { Tone } from "./logic";

/** Shared compact segmented Tabs classes — removes nsh-shadcn's stark dark-mode active border box. */
export const COMPACT_TABS_LIST_CLASS =
  "h-6 rounded-md border-0 bg-muted/80 p-0.5 dark:bg-secondary/80";

export const COMPACT_TABS_TRIGGER_CLASS =
  "h-5 rounded-[5px] border-0 px-2 text-[11px] font-medium text-muted-foreground hover:text-foreground selected:bg-background selected:text-foreground selected:shadow-xs dark:selected:border-transparent dark:selected:bg-accent dark:selected:text-foreground";

export type ButtonVariant = "primary" | "secondary" | "ghost" | "danger";
export type ButtonSize = "xs" | "sm" | "md" | "lg";

function mapButtonVariant(variant: ButtonVariant | undefined): ShadcnButtonVariant {
  switch (variant) {
    case "primary":
      return "default";
    case "danger":
      return "destructive";
    case "ghost":
      return "ghost";
    case "secondary":
    case undefined:
      return "outline";
  }
}

export interface UiButtonProps {
  variant?: ButtonVariant;
  size?: ButtonSize;
  label?: string;
  children?: JSX.Element;
  onPress?: () => void;
  disabled?: boolean;
  busy?: boolean;
  selected?: boolean;
  accessibilityLabel?: string;
  style?: StyleProp<ViewStyle>;
  testID?: string;
  mono?: boolean;
}

export function UiButton(props: UiButtonProps) {
  const isDisabled = () => Boolean(props.disabled || props.busy);
  return (
    <Button
      variant={mapButtonVariant(props.variant)}
      size={props.size === "lg" ? "lg" : props.size === "xs" ? "xs" : "sm"}
      label={props.label}
      disabled={isDisabled()}
      accessibilityLabel={props.accessibilityLabel}
      accessibilityState={{
        selected: props.selected,
        busy: props.busy,
        disabled: isDisabled(),
      }}
      onPress={props.onPress}
      style={props.style}
      testID={props.testID}
      class="flex-row items-center justify-center rounded-md border font-medium transition active:opacity-80 disabled:opacity-40"
      classList={{
        "h-6 gap-1 px-2 text-xs": props.size === "xs",
        "h-7 gap-1.5 px-2.5 text-xs": props.size === "sm",
        "h-8 gap-1.5 px-3 text-sm": props.size === "md" || props.size === undefined,
        "h-9 gap-2 px-4 text-sm": props.size === "lg",
        "font-mono": props.mono === true,
        "border-transparent":
          props.variant === "primary" ||
          props.variant === "ghost" ||
          props.variant === "danger",
        "border-border/70":
          (props.variant === "secondary" || props.variant === undefined) &&
          props.selected !== true,
        "border-transparent bg-accent text-accent-foreground":
          props.selected === true &&
          props.variant !== "primary" &&
          props.variant !== "danger",
      }}
    >
      <If when={props.children !== undefined}>
        <View class="flex-row items-center justify-center gap-1.5">
          {props.children}
        </View>
      </If>
    </Button>
  );
}

function mapBadgeVariant(tone: Tone | undefined): BadgeVariant {
  switch (tone) {
    case "accent":
      return "default";
    case "danger":
      return "destructive";
    case "info":
    case "success":
    case "warning":
      return "outline";
    case "neutral":
    case undefined:
      return "secondary";
  }
}

export interface UiBadgeProps {
  label: string;
  tone?: Tone;
  testID?: string;
  mono?: boolean;
}

export function UiBadge(props: UiBadgeProps) {
  return (
    <Badge
      label={props.label}
      variant={mapBadgeVariant(props.tone)}
      testID={props.testID}
      class="flex-row items-center rounded-full border px-1.5 py-0.5 text-xs font-medium leading-none"
      classList={{
        "font-mono": props.mono === true,
        "border-border/80 bg-muted/70 text-muted-foreground":
          props.tone === undefined || props.tone === "neutral",
        "border-sky-500/25 bg-sky-500/12 text-sky-700 dark:border-sky-400/30 dark:text-sky-300":
          props.tone === "info",
        "border-emerald-500/25 bg-emerald-500/12 text-emerald-700 dark:border-emerald-400/30 dark:text-emerald-300":
          props.tone === "success",
        "border-amber-500/30 bg-amber-500/12 text-amber-800 dark:border-amber-400/30 dark:text-amber-300":
          props.tone === "warning",
        "border-red-500/30 bg-red-500/12 text-red-700 dark:border-red-400/30 dark:text-red-300":
          props.tone === "danger",
        "border-primary/25 bg-primary/10 text-primary": props.tone === "accent",
      }}
    />
  );
}

export interface UiErrorBannerProps {
  message: string | null | undefined;
  tone?: "error" | "warning" | "info" | "success";
  actionLabel?: string;
  onAction?: () => void;
}

export function UiErrorBanner(props: UiErrorBannerProps) {
  return (
    <If when={props.message}>
      {(message) => (
        <Alert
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
  accessibilityLabel?: string | null;
  testID?: string;
  class?: string;
  contentClass?: string;
  onValueChange?: (event: { value: string | null }) => void;
}

const COMPACT_SELECT_POPUP_BASE =
  "relative z-50 min-w-[9.5rem] rounded-lg border border-border/80 bg-popover text-popover-foreground shadow-md";
const COMPACT_SELECT_ITEM_CLASS =
  "group relative flex-row w-full cursor-default items-center justify-between gap-2 rounded-sm py-1 px-2 text-xs outline-hidden select-none focus:bg-accent focus:text-accent-foreground disabled:opacity-40";
const COMPACT_SELECT_GROUP_CLASS =
  "px-2 py-1 text-[10px] font-semibold uppercase tracking-wider text-muted-foreground";

/**
 * Compact desktop-IDE Select built on `nsh/base`'s native `Select`.
 * Matches T3's borderless soft-pill toolbar dropdown (`h-6`/`h-7`, `text-xs`)
 * instead of `nsh-shadcn` 0.1.5's hardcoded `h-8 text-sm border-input` form trigger.
 */
export function CompactSelect(props: CompactSelectProps) {
  const ownValue = signal<string | null>(props.defaultValue ?? null);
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
      "flex-row items-center justify-between rounded-md font-medium transition outline-none",
      "bg-secondary/90 text-foreground hover:bg-accent active:opacity-85",
      "dark:bg-accent/70 dark:hover:bg-accent",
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
          <Text
            class="min-w-0 flex-1 truncate text-xs text-popover-foreground"
            classList={{ "font-mono": isMono() }}
          >
            {entry.title}
          </Text>
          <UiIcon
            name="check"
            class="size-3 shrink-0 tint-muted-foreground opacity-0 group-selected:opacity-100"
          />
        </View>
      )}
      trigger={
        <View class={triggerClass()}>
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
        </View>
      }
      onChange={({ value }) => {
        if (props.value === undefined) ownValue.set(value);
        props.onValueChange?.({ value });
      }}
    />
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
