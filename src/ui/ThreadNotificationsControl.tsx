import { computed, effect, keymap, signal, Text, View } from "nsh";
import { Button, Popover, Switch } from "nsh/base";

import { UiIcon, UiIconButton } from "./icons";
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
}

function permissionBadge(state: NotificationPermissionState): {
  label: string;
  toneClass: string;
} {
  switch (state) {
    case "granted":
      return {
        label: "Allowed",
        toneClass: "text-emerald-700 dark:text-emerald-300",
      };
    case "denied":
      return {
        label: "Blocked",
        toneClass: "text-red-700 dark:text-red-300",
      };
    case "insecure":
      return {
        label: "HTTPS required",
        toneClass: "text-amber-700 dark:text-amber-300",
      };
    case "unsupported":
      return {
        label: "Unavailable",
        toneClass: "text-muted-foreground",
      };
    case "default":
      return {
        label: "Not asked",
        toneClass: "text-muted-foreground",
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
  return (
    <Popover
      open={open()}
      onOpenChange={({ open: nextOpen }) => open.set(nextOpen)}
      placement="top"
      align="start"
      offset={6}
      popupClass="w-72 overflow-hidden rounded-xl border border-border/80 bg-popover p-2 text-popover-foreground shadow-xl"
      style={{ maxWidth: 268 }}
      trigger={
        <Button
          testID="sidebar-toggle-notifications"
          selected={isActive()}
          accessibilityLabel={
            badgeCount() > 0
              ? `Notifications: ${NOTIFICATION_MODE_LABELS[props.preferences.mode]}, ${badgeCount()} unread`
              : `Notifications: ${NOTIFICATION_MODE_LABELS[props.preferences.mode]}`
          }
          class="relative size-7 items-center justify-center rounded-md transition active:opacity-80 focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
          classList={{
            "bg-accent text-foreground": isActive(),
            "bg-transparent hover:bg-accent/80": !isActive(),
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
            <View
              testID="sidebar-notifications-badge"
              class="absolute -right-0.5 -top-0.5 min-w-3.5 h-3.5 items-center justify-center rounded-full bg-red-600 px-1"
            >
              <Text class="text-[9px] font-semibold leading-none text-white tabular-nums">
                {badgeCount() > 9 ? "9+" : String(badgeCount())}
              </Text>
            </View>
          </If>
        </Button>
      }
    >
      <NotificationOptions {...props} />
    </Popover>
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
            <Text class={`text-[10px] font-medium ${statusInfo().toneClass}`}>
              {statusInfo().label}
            </Text>
          </View>
          <If when={(props.pendingCount ?? 0) > 0 || (props.toastCount ?? 0) > 0}>
            <Button
              testID="notification-clear-all"
              accessibilityLabel="Clear all notifications"
              onPress={props.onClearAll}
              class="rounded px-1.5 py-0.5 hover:bg-accent/80 active:opacity-80"
            >
              <Text class="text-[11px] text-muted-foreground">Clear</Text>
            </Button>
          </If>
        </View>

        <View role="radiogroup" accessibilityLabel="Thread notification mode" class="gap-1">
          <Each of={NOTIFICATION_MODES} key={(m) => m}>
            {(mode) => {
              const selected = computed(() => props.preferences.mode === mode());
              return (
                <Button
                  role="radio"
                  testID={`notification-mode-${mode()}`}
                  disabled={busy()}
                  selected={selected()}
                  accessibilityState={{ checked: selected() }}
                  accessibilityLabel={NOTIFICATION_MODE_LABELS[mode()]}
                  onPress={() => handleModePress(mode())}
                  class="flex-row items-start gap-2 rounded-lg border px-2 py-1.5 text-left transition active:opacity-80 focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring disabled:opacity-50"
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
                </Button>
              );
            }}
          </Each>
        </View>

        <If when={showPermissionWarning() && inlineNotice() !== null}>
          <View
            role="alert"
            testID="notification-permission-message"
            class="rounded-lg border border-amber-500/30 bg-amber-500/10 px-2 py-1.5"
          >
            <Text class="text-[11px] leading-snug text-amber-800 dark:text-amber-300">
              {inlineNotice() ?? ""}
            </Text>
          </View>
        </If>

        <View class="border-t border-border/60 pt-2 gap-2 px-1">
          <View class="flex-row items-center justify-between gap-2">
            <View class="flex-1 min-w-0">
              <Text class="text-xs font-medium text-foreground">In-app alerts</Text>
              <Text class="text-[11px] text-muted-foreground">
                Show banners for background threads.
              </Text>
            </View>
            <Switch
              testID="notification-in-app-toggle"
              checked={props.preferences.inAppEnabled}
              onChange={({ checked }) => props.onToggleInApp(checked)}
              accessibilityLabel="Enable in-app notification banners"
              trackClass="h-5 w-9 shrink-0 rounded-full border border-border bg-muted transition-colors checked:border-primary checked:bg-primary"
              thumbClass="size-4 rounded-full bg-background shadow-sm translate-x-0.5 checked:translate-x-4 transition-transform"
            />
          </View>

          <View class="flex-row items-center justify-between gap-2">
            <View class="flex-1 min-w-0">
              <Text class="text-xs font-medium text-foreground">Only when needed</Text>
              <Text class="text-[11px] text-muted-foreground">
                Mute desktop alerts and sounds for finished runs.
              </Text>
            </View>
            <Switch
              testID="notification-only-needed-toggle"
              checked={props.preferences.onlyWhenNeeded}
              onChange={({ checked }) => props.onToggleOnlyWhenNeeded(checked)}
              accessibilityLabel="Only notify when attention is needed"
              trackClass="h-5 w-9 shrink-0 rounded-full border border-border bg-muted transition-colors checked:border-primary checked:bg-primary"
              thumbClass="size-4 rounded-full bg-background shadow-sm translate-x-0.5 checked:translate-x-4 transition-transform"
            />
          </View>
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

function toastToneClass(kind: ThreadNotificationKind): string {
  switch (kind) {
    case "completion":
      return "bg-emerald-500";
    case "failed":
      return "bg-red-500";
    case "approval":
    case "input":
      return "bg-amber-500";
  }
}

export function ThreadNotificationToasts(props: ThreadNotificationToastsProps) {
  return (
    <If when={props.items.length > 0}>
      <View
        role="status"
        testID="notification-toast-stack"
        class="shrink-0 gap-1.5 border-t border-sidebar-border px-2 py-1.5"
      >
        <Each of={props.items} key={(item) => item.id}>
          {(item) => (
            <View
              testID={`notification-toast-${item().threadId}`}
              class="flex-row items-center gap-2 rounded-lg border border-border/80 bg-popover px-2 py-1.5 shadow-sm"
            >
              <View
                class={`size-2 shrink-0 rounded-full ${toastToneClass(item().kind)}`}
              />
              <View class="flex-1 min-w-0">
                <Text class="truncate text-[11px] font-semibold text-foreground">
                  {item().title}
                </Text>
                <Text class="truncate text-[11px] text-muted-foreground">
                  {item().body}
                </Text>
              </View>
              <Button
                testID={`notification-toast-open-${item().threadId}`}
                accessibilityLabel={`Open thread ${item().body}`}
                onPress={() => props.onOpen(item())}
                class="h-6 shrink-0 items-center justify-center rounded-md border border-border/70 bg-background px-2 hover:bg-accent/80 active:opacity-80 focus-visible:ring-2 focus-visible:ring-ring"
              >
                <Text class="text-[11px] font-medium text-foreground">Open</Text>
              </Button>
              <UiIconButton
                icon="x"
                size="xs"
                accessibilityLabel={`Dismiss notification for ${item().body}`}
                onPress={() => props.onDismiss(item().id)}
                testID={`notification-toast-dismiss-${item().threadId}`}
              />
            </View>
          )}
        </Each>
      </View>
    </If>
  );
}
