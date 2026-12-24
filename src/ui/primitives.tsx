import type { JSX, StyleProp, ViewStyle } from "nsh";
import { Image, Text, View } from "nsh";
import {
  Alert,
  AlertDescription,
  Badge,
  type BadgeVariant,
  Button,
  type ButtonVariant as ShadcnButtonVariant,
  Card,
  CardContent,
  Field,
  FieldDescription,
  FieldLabel,
  Input,
  Switch,
  Textarea,
} from "nsh-shadcn";

import type { Tone } from "./logic";

const CHEVRON_DOWN_ICON =
  "data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 24 24' fill='none' stroke='black' stroke-width='2' stroke-linecap='round' stroke-linejoin='round'%3E%3Cpath d='m6 9 6 6 6-6'/%3E%3C/svg%3E";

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
        "border-border bg-accent text-accent-foreground":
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

export interface SelectTriggerProps {
  label: string;
  minWidth?: number;
  maxWidth?: number;
  mono?: boolean;
}

export function SelectTrigger(props: SelectTriggerProps) {
  return (
    <View
      class="h-7 flex-row items-center justify-between gap-1 rounded-md px-2 text-xs text-muted-foreground transition hover:bg-accent/80 hover:text-foreground"
      style={{ minWidth: props.minWidth ?? 80, maxWidth: props.maxWidth ?? 220 }}
    >
      <Text
        class="flex-1 min-w-0 truncate text-xs font-medium"
        classList={{ "font-mono": props.mono === true }}
      >
        {props.label}
      </Text>
      <Image src={CHEVRON_DOWN_ICON} class="size-3 shrink-0 tint-muted-foreground" />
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
        onCheckedChange={(e) => props.onChange(e.checked)}
        accessibilityLabel={props.accessibilityLabel ?? props.label}
      />
      <Text class="text-xs text-muted-foreground">{props.label}</Text>
    </View>
  );
}

export interface UiStatProps {
  label: string;
  value: string;
  tone?: Tone;
  mono?: boolean;
}

export function UiStat(props: UiStatProps) {
  return (
    <Card class="flex-1 gap-0 rounded-lg border-border/80 py-0 shadow-sm">
      <CardContent class="gap-0.5 px-3 py-2">
        <Text class="text-xs text-muted-foreground">{props.label}</Text>
        <Text
          class="text-sm font-semibold text-foreground"
          classList={{
            "font-mono": props.mono === true,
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
      </CardContent>
    </Card>
  );
}
