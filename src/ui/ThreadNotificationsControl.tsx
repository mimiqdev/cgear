import { cleanup, computed, effect, keymap, signal, Text, View } from "nsh";
import { Radio, RadioGroup } from "nsh/base";
import {
  Alert,
  AlertDescription,
  Badge,
  Field,
  FieldContent,
  FieldDescription,
  FieldLabel,
  Popover,
  PopoverContent,
  Separator,
  Switch,
  toast,
} from "nsh-shadcn";

import type { CGearChromePalette } from "./cgearTheme";
import { CGearHexButton } from "./CGearHexButton";
import { UiIcon, HoverView } from "./icons";
import { SOFT_DANGER_BADGE_CLASS, UiButton, UiTooltip } from "./primitives";
import {
  NOTIFICATION_MODE_DESCRIPTIONS,
  NOTIFICATION_MODE_LABELS,
  NOTIFICATION_MODES,
  hasDesktopNotifications,
  type InAppNotificationItem,
  type NotificationMode,
  type NotificationPermissionState,
  type ThreadNotificationKind,
  type ThreadNotificationPreferences,
} from "./threadNotifications";

// Upstream reference: /tmp/t3code@739704f1
// - apps/web/src/components/settings/NotificationSettings.tsx
// - apps/web/src/components/ThreadNotificationCoordinator.tsx (toast structure)

export interface ThreadNotificationsControlProps {
  preferences: ThreadNotificationPreferences;
  permissionState: NotificationPermissionState;
  permissionMessage: string | null;
  pendingCount: number;
  toastCount: number;
  onSelectMode: (mode: NotificationMode) => Promise<void> | void;
  onToggleInApp: (enabled: boolean) => void;
  onToggleOnlyWhenNeeded: (enabled: boolean) => void;
  onClearAll: () => void;
  /** Draws the trigger as a C-Gear hexagon button in this palette, for the C-Gear bottom row. */
  cgearPalette?: CGearChromePalette;
}

function permissionBadge(state: NotificationPermissionState): {
  label: string;
  toneClass: string;
} {
  switch (state) {
    case "granted":
      return {
        label: "Allowed",
        toneClass: "border-emerald-500/25 bg-emerald-500/10 text-emerald-700 dark:border-emerald-400/30 dark:text-emerald-300",
      };
    case "denied":
      return {
        label: "Blocked",
        toneClass: "border-red-500/30 bg-red-500/10 text-red-700 dark:border-red-400/30 dark:text-red-300",
      };
    case "insecure":
      return {
        label: "HTTPS required",
        toneClass: "border-amber-500/30 bg-amber-500/10 text-amber-700 dark:border-amber-400/30 dark:text-amber-300",
      };
    case "unsupported":
      return {
        label: "Unavailable",
        toneClass: "border-border/80 bg-muted/70 text-muted-foreground",
      };
    case "default":
      return {
        label: "Not asked",
        toneClass: "border-border/80 bg-muted/70 text-muted-foreground",
      };
  }
}

export function ThreadNotificationsControl(props: ThreadNotificationsControlProps) {
  const open = signal(false);
  effect(() => {
    if (!open()) return;
    const unbind = keymap.bind("escape", () => open.set(false), {
      when: "always", overFocused: true, repeat: false,
    });
    // A focused Web switch can bypass NSH keymap handling. Capture Escape
    // before the workspace treats it as a request to interrupt a run.
    type Key = { key: string; isComposing?: boolean; keyCode?: number; preventDefault(): void; stopPropagation(): void };
    const host = globalThis as unknown as {
      addEventListener?(type: string, listener: (e: Key) => void, capture: boolean): void;
      removeEventListener?(type: string, listener: (e: Key) => void, capture: boolean): void;
    };
    const dismiss = (event: Key) => {
      if (event.key !== "Escape" || event.isComposing || event.keyCode === 229) return;
      event.preventDefault();
      event.stopPropagation();
      open.set(false);
    };
    host.addEventListener?.("keydown", dismiss, true);
    return () => {
      unbind();
      host.removeEventListener?.("keydown", dismiss, true);
    };
  });

  const isActive = computed(
    () => props.preferences.mode !== "off" || props.preferences.inAppEnabled,
  );
  const badgeCount = computed(() => props.pendingCount);
  const triggerLabel = computed(() =>
    badgeCount() > 0
      ? `Notifications: ${NOTIFICATION_MODE_LABELS[props.preferences.mode]}, ${badgeCount()} unread`
      : `Notifications: ${NOTIFICATION_MODE_LABELS[props.preferences.mode]}`,
  );
  return (
    <UiTooltip
      text="Notifications"
      side="top"
      open={open() ? false : null}
      trigger={
        <Popover
          open={open()}
          onOpenChange={({ open: nextOpen }) => open.set(nextOpen)}
          side="top"
          align={props.cgearPalette !== undefined ? "end" : "start"}
          sideOffset={6}
          trigger={
            props.cgearPalette !== undefined ? (
              <CGearHexButton
                palette={props.cgearPalette}
                icon="bell"
                label={triggerLabel()}
                testID="cgear-toggle-notifications"
                active={isActive()}
                badge={badgeCount()}
                accessibilityState={{ selected: isActive(), expanded: open() }}
              />
            ) : (
            <HoverView
              role="button"
              focusable
              testID="sidebar-toggle-notifications"
              accessibilityState={{ selected: isActive(), expanded: open() }}
              accessibilityLabel={triggerLabel()}
              class="relative size-7 shrink-0 cursor-pointer items-center justify-center rounded-md transition active:opacity-80 focus-visible:ring-2 focus-visible:ring-ring"
              classList={{
                "bg-accent text-foreground": isActive(),
                "bg-transparent hover:bg-accent/80 dark:hover:bg-accent/50": !isActive(),
              }}
            >
          <UiIcon
            name="bell"
            class={
              isActive()
                ? "size-3.5 shrink-0 tint-foreground"
                : "size-3.5 shrink-0 tint-muted-foreground"
            }
          />
          <If when={badgeCount() > 0}>
            <View class="pointer-events-none absolute -right-0.5 -top-0.5 rounded-md bg-background">
              <Badge
                variant="outline"
                label={badgeCount() > 9 ? "9+" : String(badgeCount())}
                testID="sidebar-notifications-badge"
                class={`${SOFT_DANGER_BADGE_CLASS} h-3.5 min-w-3.5 px-1 py-0 text-[9px] font-semibold leading-none`}
              />
            </View>
          </If>
        </HoverView>
            )
      }
    >
      <PopoverContent
        class="w-72 overflow-hidden rounded-xl border-border/80 p-2 shadow-xl"
        style={{ maxWidth: 268 }}
      >
        <NotificationOptions {...props} />
      </PopoverContent>
        </Popover>
      }
    />
  );
}

export function NotificationOptions(props: Omit<ThreadNotificationsControlProps, "pendingCount" | "toastCount" | "onClearAll"> & {
  pendingCount?: number;
  toastCount?: number;
  onClearAll?: () => void;
}) {
  const busy = signal(false);
  const statusInfo = computed(() => permissionBadge(props.permissionState));
  const showPermissionWarning = computed(
    () =>
      props.permissionMessage !== null ||
      (hasDesktopNotifications(props.preferences.mode) &&
        props.permissionState !== "granted"),
  );
  const inlineNotice = computed(() => {
    if (props.permissionMessage !== null) return props.permissionMessage;
    if (!hasDesktopNotifications(props.preferences.mode)) return null;
    switch (props.permissionState) {
      case "denied":
        return "Notifications are blocked. Allow notifications in your browser or system settings, then choose this option again. Sound only is still available.";
      case "insecure":
      case "unsupported":
        return "Notifications need a supported browser over HTTPS, or the desktop app. Sound only is still available.";
      case "default":
        return "Permission has not been granted yet. Choose this option again to request permission.";
      case "granted":
        return null;
    }
  });

  const handleModePress = (mode: NotificationMode) => {
    if (busy()) return;
    busy.set(true);
    void Promise.resolve(props.onSelectMode(mode)).finally(() => {
      busy.set(false);
    });
  };

  return (
    <View class="gap-2" testID="notification-settings-popover">
      <View class="flex-row items-center justify-between gap-2 px-1">
        <View class="min-w-0 flex-row items-center gap-1.5">
          <Text class="text-xs font-semibold text-foreground">Notifications</Text>
          <Badge
            variant="outline"
            label={statusInfo().label}
            class={`px-1.5 py-0 text-[10px] font-medium leading-tight ${statusInfo().toneClass}`}
          />
        </View>
        <If when={(props.pendingCount ?? 0) > 0 || (props.toastCount ?? 0) > 0}>
          <UiButton
            variant="ghost"
            size="xs"
            label="Clear"
            testID="notification-clear-all"
            accessibilityLabel="Clear all notifications"
            onPress={props.onClearAll}
            class="h-5 px-1.5 text-[11px]"
          />
        </If>
      </View>

      <RadioGroup
        axis="vertical"
        accessibilityLabel="Thread notification mode"
        class="gap-1"
      >
        <Each of={NOTIFICATION_MODES} key={(m) => m}>
          {(mode) => {
            const selected = computed(() => props.preferences.mode === mode());
            return (
              <Radio
                checked={selected()}
                disabled={busy()}
                testID={`notification-mode-${mode()}`}
                accessibilityLabel={NOTIFICATION_MODE_LABELS[mode()]}
                onChange={({ checked }) => {
                  if (checked) handleModePress(mode());
                }}
                class="group h-auto w-full cursor-pointer flex-row items-start justify-start gap-2 rounded-lg border px-2 py-1.5 text-left transition active:opacity-80 disabled:opacity-50 focus-visible:ring-2 focus-visible:ring-ring"
                classList={{
                  "border-primary/40 bg-primary/8": selected(),
                  "border-transparent bg-transparent hover:bg-accent/60": !selected(),
                }}
              >
                <View
                  class="mt-0.5 size-3.5 shrink-0 items-center justify-center rounded-full border"
                  classList={{
                    "border-primary bg-primary": selected(),
                    "border-muted-foreground/40 bg-background": !selected(),
                  }}
                >
                  <If when={selected()}>
                    <View class="size-1.5 rounded-full bg-primary-foreground" />
                  </If>
                </View>
                <View class="flex-1 min-w-0 gap-0.5">
                  <Text
                    class="text-xs font-medium"
                    classList={{
                      "text-foreground": selected(),
                      "text-popover-foreground/90": !selected(),
                    }}
                  >
                    {NOTIFICATION_MODE_LABELS[mode()]}
                  </Text>
                  <Text class="text-[11px] leading-tight text-muted-foreground">
                    {NOTIFICATION_MODE_DESCRIPTIONS[mode()]}
                  </Text>
                </View>
              </Radio>
            );
          }}
        </Each>
      </RadioGroup>

      <If when={showPermissionWarning() && inlineNotice() !== null}>
        <Alert
          testID="notification-permission-message"
          class="flex flex-row rounded-lg border-amber-500/30 bg-amber-500/10 px-2 py-1.5"
        >
          <AlertDescription
            description={inlineNotice() ?? ""}
            class="flex min-w-0 flex-1 text-[11px] leading-snug text-amber-800 dark:text-amber-300"
          />
        </Alert>
      </If>

      <Separator class="bg-border/60" />

      <View class="gap-2 px-1">
        <Field orientation="horizontal" class="items-center justify-between gap-2">
          <FieldContent class="gap-0 min-w-0">
            <FieldLabel
              label="In-app alerts"
              class="text-xs font-medium text-foreground"
            />
            <FieldDescription
              label="Show banners for background threads."
              class="mt-0 text-[11px] leading-tight text-muted-foreground"
            />
          </FieldContent>
          <Switch
            testID="notification-in-app-toggle"
            checked={props.preferences.inAppEnabled}
            onCheckedChange={({ checked }) => props.onToggleInApp(checked)}
            accessibilityLabel="Enable in-app notification banners"
          />
        </Field>

        <Field orientation="horizontal" class="items-center justify-between gap-2">
          <FieldContent class="gap-0 min-w-0">
            <FieldLabel
              label="Only when needed"
              class="text-xs font-medium text-foreground"
            />
            <FieldDescription
              label="Mute desktop alerts and sounds for finished runs and other routine updates."
              class="mt-0 text-[11px] leading-tight text-muted-foreground"
            />
          </FieldContent>
          <Switch
            testID="notification-only-needed-toggle"
            checked={props.preferences.onlyWhenNeeded}
            onCheckedChange={({ checked }) => props.onToggleOnlyWhenNeeded(checked)}
            accessibilityLabel="Only notify when attention is needed"
          />
        </Field>
      </View>

      <Text class="px-1 text-[10px] leading-tight text-muted-foreground">
        This device only. Settings sync is not yet connected.
      </Text>
    </View>
  );
}

export interface ThreadNotificationToastsProps {
  items: readonly InAppNotificationItem[];
  onOpen: (item: InAppNotificationItem) => void;
  onDismiss: (toastId: string) => void;
}

function showNotificationToast(
  kind: ThreadNotificationKind,
  title: string,
  options: {
    description: string;
    duration: null;
    action: { label: string; onClick: () => void };
  },
): number {
  switch (kind) {
    case "completion":
      return toast.success(title, options);
    case "failed":
      return toast.error(title, options);
    case "approval":
    case "input":
    case "secret":
    case "paused":
    case "summary":
      return toast.warning(title, options);
  }
}

export function ThreadNotificationToasts(props: ThreadNotificationToastsProps) {
  const shownIds = new Map<string, number>();

  effect(() => {
    const items = props.items;
    const currentIds = new Set<string>();
    for (const item of items) {
      currentIds.add(item.id);
      if (shownIds.has(item.id)) continue;
      const numericId = showNotificationToast(item.kind, item.title, {
        description: item.body,
        // Coordinator owns auto-dismiss timing for quiet toasts and keeps
        // interrupt-level alerts open until dismissed, opened, or resolved.
        duration: null,
        action: {
          label: "Open",
          onClick: () => {
            shownIds.delete(item.id);
            props.onOpen(item);
          },
        },
      });
      shownIds.set(item.id, numericId);
    }
    for (const [itemId, numericId] of shownIds) {
      if (!currentIds.has(itemId)) {
        toast.dismiss(numericId);
        shownIds.delete(itemId);
      }
    }
  });

  cleanup(() => {
    for (const numericId of shownIds.values()) {
      toast.dismiss(numericId);
    }
    shownIds.clear();
  });

  return null;
}
