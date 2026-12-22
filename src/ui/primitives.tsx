import type { JSX, StyleProp, ViewStyle } from "nsh";
import { Image, Text, View } from "nsh";
import { Button as BaseButton, Input, Switch } from "nsh/base";

import type { Tone } from "./logic";

const CHEVRON_DOWN_ICON =
  "data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 24 24' fill='none' stroke='black' stroke-width='2' stroke-linecap='round' stroke-linejoin='round'%3E%3Cpath d='m6 9 6 6 6-6'/%3E%3C/svg%3E";

export type ButtonVariant = "primary" | "secondary" | "ghost" | "danger";
export type ButtonSize = "xs" | "sm" | "md";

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
}

export function UiButton(props: UiButtonProps) {
  return (
    <BaseButton
      disabled={props.disabled || props.busy}
      busy={props.busy}
      selected={props.selected}
      accessibilityLabel={props.accessibilityLabel}
      onPress={props.onPress}
      style={props.style}
      testID={props.testID}
      class="flex-row items-center justify-center gap-1.5 rounded-md border font-medium transition active:opacity-80 focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring disabled:opacity-40"
      classList={{
        "h-6 px-2 text-xs": props.size === "xs",
        "h-7 px-2.5 text-xs": props.size === "sm",
        "h-8 px-3 text-sm": props.size === "md" || props.size === undefined,
        "border-transparent bg-primary text-primary-foreground hover:bg-primary/90":
          props.variant === "primary",
        "border-transparent bg-red-600 text-white hover:bg-red-700 dark:bg-red-500 dark:hover:bg-red-400":
          props.variant === "danger",
        "border-transparent bg-transparent text-foreground hover:bg-accent hover:text-accent-foreground":
          props.variant === "ghost",
        "border-border bg-card text-foreground hover:bg-accent hover:text-accent-foreground":
          props.variant === "secondary" || props.variant === undefined,
      }}
    >
      <View class="flex-row items-center justify-center gap-1.5">
        <If when={props.label}>{(label) => <Text class="truncate">{label()}</Text>}</If>
        {props.children}
      </View>
    </BaseButton>
  );
}

export interface UiBadgeProps {
  label: string;
  tone?: Tone;
  testID?: string;
}

export function UiBadge(props: UiBadgeProps) {
  return (
    <View
      testID={props.testID}
      class="flex-row items-center rounded-full border px-2 py-0.5 text-xs font-medium"
      classList={{
        "border-border bg-muted text-muted-foreground":
          props.tone === undefined || props.tone === "neutral",
        "border-sky-500/30 bg-sky-500/15 text-sky-700 dark:text-sky-300": props.tone === "info",
        "border-emerald-500/30 bg-emerald-500/15 text-emerald-700 dark:text-emerald-300":
          props.tone === "success",
        "border-amber-500/30 bg-amber-500/15 text-amber-700 dark:text-amber-300":
          props.tone === "warning",
        "border-red-500/30 bg-red-500/15 text-red-700 dark:text-red-300": props.tone === "danger",
        "border-primary/30 bg-primary/10 text-primary": props.tone === "accent",
      }}
    >
      <Text class="text-xs">{props.label}</Text>
    </View>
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
        <View
          class="flex-row items-start gap-2 rounded-md border px-2.5 py-2"
          classList={{
            "border-red-500/30 bg-red-500/10 text-red-700 dark:text-red-300":
              props.tone === undefined || props.tone === "error",
            "border-amber-500/30 bg-amber-500/10 text-amber-700 dark:text-amber-300":
              props.tone === "warning",
            "border-sky-500/30 bg-sky-500/10 text-sky-700 dark:text-sky-300":
              props.tone === "info",
            "border-emerald-500/30 bg-emerald-500/10 text-emerald-700 dark:text-emerald-300":
              props.tone === "success",
          }}
        >
          <Text class="flex-1 text-xs select-text">{message()}</Text>
          <If when={props.actionLabel && props.onAction}>
            <UiButton
              size="xs"
              variant="secondary"
              label={props.actionLabel}
              onPress={() => props.onAction?.()}
            />
          </If>
        </View>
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
}

export function UiField(props: UiFieldProps) {
  return (
    <View class="flex-1 gap-1 min-w-0">
      <Text class="text-xs font-medium text-muted-foreground">{props.label}</Text>
      <Input
        testID={props.testID}
        value={props.value}
        onChange={({ value }) => props.onChange(value)}
        onSubmit={() => props.onSubmit?.()}
        placeholder={props.placeholder}
        masked={props.masked}
        multiline={props.multiline}
        submitBehavior={props.multiline ? "newline" : "submit"}
        autoCapitalize="none"
        autoCorrect={false}
        class="w-full rounded-md border border-input bg-background px-2.5 py-1.5 text-sm text-foreground placeholder:text-muted-foreground focus:border-ring focus:ring-2 focus:ring-ring"
      />
      <If when={props.hint}>
        {(hint) => <Text class="text-xs text-muted-foreground">{hint()}</Text>}
      </If>
    </View>
  );
}

export interface SelectTriggerProps {
  label: string;
  minWidth?: number;
  maxWidth?: number;
}

export function SelectTrigger(props: SelectTriggerProps) {
  return (
    <View
      class="flex-row items-center justify-between gap-2 rounded-md border border-border bg-card px-2.5 py-1.5 text-xs text-foreground hover:bg-accent"
      style={{ minWidth: props.minWidth ?? 112, maxWidth: props.maxWidth ?? 220 }}
    >
      <Text class="flex-1 min-w-0 truncate text-xs">{props.label}</Text>
      <Image src={CHEVRON_DOWN_ICON} class="size-3.5 shrink-0 tint-muted-foreground" />
    </View>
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
        onChange={({ checked }) => props.onChange(checked)}
        accessibilityLabel={props.accessibilityLabel ?? props.label}
        trackClass="h-5 w-9 rounded-full border border-border bg-muted transition-colors checked:border-primary checked:bg-primary"
        thumbClass="size-4 rounded-full bg-background shadow-sm translate-x-0.5 checked:translate-x-4 transition-transform"
      />
      <Text class="text-xs text-muted-foreground">{props.label}</Text>
    </View>
  );
}

export interface UiStatProps {
  label: string;
  value: string;
  tone?: Tone;
}

export function UiStat(props: UiStatProps) {
  return (
    <View class="flex-1 gap-0.5 rounded-md border border-border bg-card px-3 py-2">
      <Text class="text-xs text-muted-foreground">{props.label}</Text>
      <Text
        class="text-sm font-medium text-foreground"
        classList={{
          "text-foreground": props.tone === undefined || props.tone === "neutral",
          "text-sky-700 dark:text-sky-300": props.tone === "info",
          "text-emerald-700 dark:text-emerald-300": props.tone === "success",
          "text-amber-700 dark:text-amber-300": props.tone === "warning",
          "text-red-700 dark:text-red-300": props.tone === "danger",
          "text-primary": props.tone === "accent",
        }}
      >
        {props.value}
      </Text>
    </View>
  );
}
