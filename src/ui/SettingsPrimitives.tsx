// Shared layout primitives for Settings sections (SettingsDialog and its section panels).

import type { InputRef, JSX, ViewRef } from "nsh";
import { Text, View } from "nsh";
import { Input as BaseInput } from "nsh/base";
import {
  Alert,
  AlertDescription,
  Badge,
  Card,
  CardAction,
  CardDescription,
  CardHeader,
  CardTitle,
  Empty,
  EmptyContent,
  EmptyDescription,
  EmptyHeader,
  EmptyMedia,
  EmptyTitle,
  Field,
  FieldContent,
  FieldDescription,
  FieldLabel,
  Separator,
  Switch,
} from "nsh-shadcn";

import type { WorkspaceMode } from "../contracts";
import { RUNTIME_MODES, runtimeModeLabel, type Tone } from "./logic";
import { type IconName, UiIcon } from "./icons";
import { SOFT_DANGER_BADGE_CLASS, UiButton } from "./primitives";
import { MIXED_SETTING_LABEL } from "./settingsScopeLogic";
import {
  settingsScopeBadgeLabel,
  settingsScopeBadgeTone,
  type SettingsFieldScope,
  type SettingsTargetId,
} from "./settingsSearch";

export const RUNTIME_MODE_ITEMS = RUNTIME_MODES.map((mode) => ({
  value: mode,
  title: runtimeModeLabel(mode),
}));

export const WORKSPACE_MODES: readonly WorkspaceMode[] = ["shared", "worktree"];

export const WORKSPACE_MODE_ITEMS = [
  { value: "shared", title: "Shared workspace" },
  { value: "worktree", title: "Isolated git worktree" },
];

export function formatTimestamp(iso: string | null | undefined): string {
  if (iso === undefined || iso === null || iso === "") return "—";
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso;
  return date.toLocaleString();
}

const SHADCN_INPUT_CLASS =
  "shrink h-9 w-full min-w-0 rounded-md border border-input bg-transparent px-3 py-1 text-sm shadow-none transition outline-none placeholder:text-muted-foreground focus-visible:border-ring focus-visible:ring-[3px] focus-visible:ring-ring/50 disabled:opacity-50 dark:bg-input/30";

const SHADCN_TEXTAREA_CLASS =
  "w-full min-w-0 rounded-md border border-input bg-transparent px-3 py-2 text-sm shadow-none transition outline-none placeholder:text-muted-foreground focus-visible:border-ring focus-visible:ring-[3px] focus-visible:ring-ring/50 disabled:opacity-50 dark:bg-input/30";

export function badgeVariantForTone(tone: Tone): "default" | "secondary" | "outline" {
  switch (tone) {
    case "accent":
      return "default";
    case "danger":
    case "success":
    case "warning":
    case "info":
      return "outline";
    case "neutral":
      return "secondary";
  }
}

export function badgeToneClass(tone: Tone): string | undefined {
  switch (tone) {
    case "danger":
      return SOFT_DANGER_BADGE_CLASS;
    case "success":
      return "border-emerald-500/30 bg-emerald-500/10 text-emerald-700 dark:border-emerald-400/30 dark:text-emerald-300";
    case "warning":
      return "border-amber-500/30 bg-amber-500/10 text-amber-800 dark:border-amber-400/30 dark:text-amber-300";
    case "info":
      return "border-sky-500/30 bg-sky-500/10 text-sky-700 dark:border-sky-400/30 dark:text-sky-300";
    default:
      return undefined;
  }
}

export function ToneAlert(props: {
  message: string | null | undefined;
  tone?: "error" | "warning" | "info" | "success";
  actionLabel?: string;
  onAction?: () => void;
}) {
  return (
    <If when={props.message}>
      {(message) => {
        const tone = props.tone ?? "error";
        const icon: IconName =
          tone === "error"
            ? "octagonX"
            : tone === "warning"
              ? "alertTriangle"
              : tone === "success"
                ? "checkCircle"
                : "info";
        const cls =
          tone === "warning"
            ? "grid-cols-[1rem_1fr] gap-x-3 border-amber-500/35 bg-amber-500/10 text-amber-800 dark:border-amber-400/30 dark:text-amber-300"
            : tone === "success"
              ? "grid-cols-[1rem_1fr] gap-x-3 border-emerald-500/30 bg-emerald-500/10 text-emerald-800 dark:border-emerald-400/30 dark:text-emerald-300"
              : "grid-cols-[1rem_1fr] gap-x-3";
        return (
          <Alert
            variant={tone === "error" ? "destructive" : "default"}
            class={cls}
          >
            <UiIcon name={icon} class="size-4 shrink-0 translate-y-0.5 text-current" />
            <View class="flex-row items-center justify-between gap-3">
              <AlertDescription description={message()} class="flex-1" />
              <If when={props.actionLabel && props.onAction}>
                <UiButton
                  size="sm"
                  variant="secondary"
                  label={props.actionLabel}
                  onPress={() => props.onAction?.()}
                />
              </If>
            </View>
          </Alert>
        );
      }}
    </If>
  );
}

interface SettingsFieldProps {
  label?: string;
  value: string;
  onChange: (value: string) => void;
  placeholder?: string;
  multiline?: boolean;
  minHeight?: number;
  hint?: string;
  mono?: boolean;
  testID?: string;
  onSubmit?: () => void;
  onInputRef?: (el: InputRef | null) => void;
}

export function SettingsField(props: SettingsFieldProps) {
  return (
    <View class="gap-1.5 min-w-0">
      <If when={props.label}>
        {(label) => <FieldLabel label={label()} />}
      </If>
      <BaseInput
        ref={(el) => props.onInputRef?.(el)}
        testID={props.testID}
        value={props.value}
        onChange={({ value }) => props.onChange(value)}
        onSubmit={() => props.onSubmit?.()}
        placeholder={props.placeholder}
        multiline={props.multiline}
        submitBehavior={props.multiline ? "newline" : "submit"}
        autoCapitalize="none"
        autoCorrect={false}
        style={
          props.multiline
            ? { minHeight: props.minHeight ?? 84 }
            : undefined
        }
        class={`${props.multiline ? SHADCN_TEXTAREA_CLASS : SHADCN_INPUT_CLASS}${props.mono ? " font-mono" : ""}`}
      />
      <If when={props.hint}>
        {(hint) => <FieldDescription label={hint()} />}
      </If>
    </View>
  );
}

export function SettingsSwitch(props: {
  checked: boolean;
  onChange: (checked: boolean) => void;
  accessibilityLabel: string;
  disabled?: boolean;
  testID?: string;
}) {
  return (
    <Switch
      checked={props.checked}
      disabled={props.disabled}
      onCheckedChange={({ checked }) => props.onChange(checked)}
      accessibilityLabel={props.accessibilityLabel}
      testID={props.testID}
    />
  );
}

export function SettingsShortInput(props: {
  value: string;
  onChange: (value: string) => void;
  placeholder: string;
  testID: string;
  width?: number;
  mono?: boolean;
  onInputRef?: (el: InputRef | null) => void;
}) {
  return (
    <View style={{ width: props.width ?? 248 }}>
      <BaseInput
        ref={(el) => props.onInputRef?.(el)}
        value={props.value}
        onChange={({ value }) => props.onChange(value)}
        placeholder={props.placeholder}
        autoCapitalize="none"
        autoCorrect={false}
        submitBehavior="submit"
        testID={props.testID}
        class={`${SHADCN_INPUT_CLASS}${props.mono ? " font-mono" : ""}`}
      />
    </View>
  );
}

interface SettingsGroupProps {
  label?: string;
  description?: string;
  action?: JSX.Element;
  children?: JSX.Element;
}

export function SettingsGroup(props: SettingsGroupProps) {
  return (
    <Card class="gap-0 overflow-hidden border border-border/50 bg-card/50 pb-0 shadow-none">
      <If when={props.label}>
        {(label) => (
          <View>
            <CardHeader
              action={props.action ? <CardAction>{props.action}</CardAction> : undefined}
              class="pb-3.5"
            >
              <CardTitle title={label()} />
              <If when={props.description}>
                {(description) => <CardDescription description={description()} />}
              </If>
            </CardHeader>
            <Separator class="bg-border/50" />
          </View>
        )}
      </If>
      {props.children}
    </Card>
  );
}

interface SettingsRowProps {
  title: string;
  titleLeading?: JSX.Element;
  description?: string;
  control?: JSX.Element;
  children?: JSX.Element;
  testID?: string;
  targetId?: SettingsTargetId;
  scope?: SettingsFieldScope;
  showScopeBadge?: boolean;
  mixed?: boolean;
  highlighted?: boolean;
  onTargetRef?: (id: SettingsTargetId, el: ViewRef | null) => void;
}

export function SettingsRow(props: SettingsRowProps) {
  return (
    <View
      ref={(el) => {
        if (props.targetId) props.onTargetRef?.(props.targetId, el);
      }}
      testID={props.testID ?? (props.targetId ? `settings-row-${props.targetId}` : undefined)}
      class="gap-3 border-b border-border/50 px-6 py-4 last:border-b-0 transition-colors"
      classList={{
        "bg-accent/55 ring-2 ring-inset ring-ring": props.highlighted === true,
      }}
    >
      <Field orientation="horizontal">
        <FieldContent>
          <View class="flex-row flex-wrap items-center gap-2">
            <If when={props.titleLeading !== undefined}>
              <View class="shrink-0 items-center justify-center">{props.titleLeading}</View>
            </If>
            <FieldLabel label={props.title} />
            <If when={props.showScopeBadge === true && props.scope !== undefined}>
              <Badge
                label={settingsScopeBadgeLabel(props.scope!)}
                variant={badgeVariantForTone(settingsScopeBadgeTone(props.scope!))}
                class={badgeToneClass(settingsScopeBadgeTone(props.scope!))}
              />
            </If>
            <If when={props.mixed === true}>
              <Badge
                label={MIXED_SETTING_LABEL}
                variant="outline"
                class={badgeToneClass("warning")}
                testID={props.targetId ? `settings-mixed-${props.targetId}` : undefined}
              />
            </If>
          </View>
          <If when={props.description}>
            {(description) => <FieldDescription label={description()} />}
          </If>
        </FieldContent>
        <If when={props.control !== undefined}>
          <View class="shrink-0 flex-row items-center gap-2">{props.control}</View>
        </If>
      </Field>
      {props.children}
    </View>
  );
}

export function TargetAnchor(props: {
  id: SettingsTargetId;
  highlighted: boolean;
  onTargetRef: (id: SettingsTargetId, el: ViewRef | null) => void;
  children?: JSX.Element;
}) {
  return (
    <View
      ref={(el) => props.onTargetRef(props.id, el)}
      testID={`settings-target-${props.id}`}
      class="rounded-xl transition-colors"
      classList={{
        "ring-2 ring-ring": props.highlighted,
      }}
    >
      {props.children}
    </View>
  );
}

export function SettingsSectionHeading(props: {
  title: string;
  description: string;
  actionLabel?: string;
  actionBusy?: boolean;
  actionDisabled?: boolean;
  onAction?: () => void;
  actionTestID?: string;
}) {
  return (
    <View class="flex-row items-start justify-between gap-3 px-0.5">
      <View class="flex-1 min-w-0 gap-1">
        <Text class="text-lg font-semibold tracking-tight text-foreground">{props.title}</Text>
        <Text class="text-sm text-muted-foreground">{props.description}</Text>
      </View>
      <If when={props.actionLabel && props.onAction}>
        <UiButton
          size="md"
          variant="secondary"
          label={props.actionLabel}
          disabled={props.actionDisabled || props.actionBusy}
          leading={
            props.actionBusy ? (
              <UiIcon name="refresh" motion="spin" class="size-3.5 shrink-0 tint-foreground" />
            ) : undefined
          }
          onPress={() => props.onAction?.()}
          testID={props.actionTestID}
        />
      </If>
    </View>
  );
}

export function NoServerNotice(props: { onOpenPairing?: () => void }) {
  return (
    <Card class="border border-border/50 bg-card/50 shadow-none">
      <Empty>
        <EmptyHeader>
          <EmptyMedia variant="icon"><UiIcon name="info" class="size-6 shrink-0 text-foreground" /></EmptyMedia>
          <EmptyTitle title="No active server selected" />
          <EmptyDescription description="Pair or select a cgear-server environment to edit server settings, manage providers, configure MCP servers, and schedule tasks." />
        </EmptyHeader>
        <If when={props.onOpenPairing !== undefined}>
          <EmptyContent>
            <UiButton
              size="md"
              variant="primary"
              label="Pair a server"
              onPress={() => props.onOpenPairing?.()}
              testID="settings-empty-pair"
            />
          </EmptyContent>
        </If>
      </Empty>
    </Card>
  );
}
