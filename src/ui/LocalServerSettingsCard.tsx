import { cleanup, computed, Scroll, signal, Text, View } from "nsh";
import {
  Alert,
  AlertDescription,
  Badge,
  Card,
  CardAction,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
  Field,
  FieldContent,
  FieldDescription,
  FieldLabel,
  Separator,
  Spinner,
  Switch,
  toast,
} from "nsh-shadcn";

import type {
  LocalBackendLogEntry,
  LocalBackendManager,
  LocalBackendStatus,
} from "../runtime/localBackendManager";
import { copyTextWithResult } from "./clipboard";
import type { Tone } from "./logic";
import { UiIcon } from "./icons";
import { SOFT_DANGER_BADGE_CLASS, UiButton } from "./primitives";

export function formatLocalServerLogs(logs: readonly LocalBackendLogEntry[]): string {
  return logs.map((entry) => `[${entry.stream}] ${entry.text}`).join("\n");
}

function localServerStatusMeta(status: LocalBackendStatus): { label: string; tone: Tone } {
  switch (status) {
    case "running":
      return { label: "Running", tone: "success" };
    case "starting":
      return { label: "Starting", tone: "info" };
    case "restarting":
      return { label: "Restarting", tone: "warning" };
    case "error":
      return { label: "Error", tone: "danger" };
    case "stopped":
      return { label: "Stopped", tone: "neutral" };
    case "unsupported":
      return { label: "Unsupported", tone: "neutral" };
  }
}

function badgeVariantForTone(tone: Tone): "default" | "secondary" | "outline" {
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

function badgeToneClass(tone: Tone): string | undefined {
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

export interface LocalServerSettingsCardProps {
  manager: LocalBackendManager;
}

export function LocalServerSettingsCard(props: LocalServerSettingsCardProps) {
  const showLogs = signal(false);
  const busy = signal(false);
  const copied = signal(false);
  let copyResetTimer: ReturnType<typeof setTimeout> | null = null;
  let disposed = false;

  const clearCopyTimer = () => {
    if (copyResetTimer !== null) {
      clearTimeout(copyResetTimer);
      copyResetTimer = null;
    }
  };

  cleanup(() => {
    disposed = true;
    clearCopyTimer();
  });

  const statusMeta = computed(() => localServerStatusMeta(props.manager.status()));
  const status = computed(() => props.manager.status());
  const isActive = computed(
    () =>
      status() === "running" ||
      status() === "starting" ||
      status() === "restarting",
  );
  const processLabel = computed(() => {
    if (props.manager.adopted()) return "External (adopted)";
    const pid = props.manager.pid();
    return pid !== null ? `PID ${pid}` : "—";
  });
  const logs = computed(() => props.manager.logs());

  const copyLogs = async () => {
    const entries = logs();
    if (entries.length === 0) return;
    const result = await copyTextWithResult(formatLocalServerLogs(entries));
    if (disposed) return;
    if (!result.ok) {
      copied.set(false);
      toast.error(result.error);
      return;
    }
    copied.set(true);
    toast.success("Logs copied");
    clearCopyTimer();
    copyResetTimer = setTimeout(() => {
      copyResetTimer = null;
      if (!disposed) copied.set(false);
    }, 1800);
  };

  const runAction = async (action: () => Promise<void>) => {
    busy.set(true);
    try {
      await action();
    } finally {
      busy.set(false);
    }
  };

  return (
    <Card testID="settings-local-server-card">
      <CardHeader
        action={
          <CardAction>
            <View class="flex-row flex-wrap items-center gap-2">
              <If when={!isActive()}>
                <UiButton
                  size="sm"
                  variant="primary"
                  label="Start"
                  disabled={busy()}
                  leading={busy() ? <Spinner class="size-3.5" /> : undefined}
                  onPress={() => void runAction(() => props.manager.start())}
                  testID="settings-local-server-start"
                />
              </If>
              <If when={isActive()}>
                <UiButton
                  size="sm"
                  variant="secondary"
                  label="Stop"
                  disabled={busy()}
                  leading={busy() ? <Spinner class="size-3.5" /> : undefined}
                  onPress={() => void runAction(() => props.manager.stop())}
                  testID="settings-local-server-stop"
                />
              </If>
              <UiButton
                size="sm"
                variant="secondary"
                label="Restart"
                disabled={busy()}
                leading={busy() ? <Spinner class="size-3.5" /> : undefined}
                onPress={() => void runAction(() => props.manager.restart())}
                testID="settings-local-server-restart"
              />
              <UiButton
                size="sm"
                variant="ghost"
                label={showLogs() ? "Hide Logs" : "View Logs"}
                onPress={() => showLogs.set(!showLogs())}
                testID="settings-local-server-toggle-logs"
              />
            </View>
          </CardAction>
        }
      >
        <View class="flex-row flex-wrap items-center gap-2">
          <CardTitle title="Local Server" />
          <Badge
            label={statusMeta().label}
            variant={badgeVariantForTone(statusMeta().tone)}
            class={badgeToneClass(statusMeta().tone)}
            testID="settings-local-server-status"
          />
        </View>
        <CardDescription
          description={`${props.manager.host}:${props.manager.port} · ${processLabel()}`}
          class="font-mono"
        />
      </CardHeader>

      <CardContent class="gap-4">
        <If when={props.manager.lastError() !== null}>
          <Alert variant="destructive" class="grid-cols-[1rem_1fr] gap-x-3">
            <UiIcon name="octagonX" class="size-4 shrink-0 translate-y-0.5 text-current" />
            <AlertDescription description={props.manager.lastError() ?? ""} />
          </Alert>
        </If>

        <Separator />

        <Field orientation="horizontal">
          <FieldContent>
            <FieldLabel label="Keep local server running when quitting" />
            <FieldDescription label="When disabled, quitting c-gear stops the managed local server. Closing the window leaves it running." />
          </FieldContent>
          <Switch
            checked={props.manager.keepRunningOnQuit()}
            onCheckedChange={({ checked }) => {
              void props.manager.setKeepRunningOnQuit(checked).catch(() => {
                // Error is reverted, logged, and surfaced via manager.lastError.
              });
            }}
            accessibilityLabel="Keep local server running when quitting"
            testID="settings-local-server-keep-running"
          />
        </Field>

        <If when={showLogs()}>
          <Separator />
          <View class="gap-2">
            <View class="flex-row items-center justify-between gap-2">
              <Text class="text-sm font-medium text-foreground">
                {`Logs (${logs().length})`}
              </Text>
              <View class="flex-row items-center gap-1">
                <UiButton
                  size="xs"
                  variant="ghost"
                  label={copied() ? "Copied" : "Copy"}
                  leading={
                    <UiIcon
                      name={copied() ? "check" : "copy"}
                      class="size-3 shrink-0 text-current"
                    />
                  }
                  disabled={logs().length === 0}
                  onPress={() => void copyLogs()}
                  testID="settings-local-server-copy-logs"
                />
                <UiButton
                  size="xs"
                  variant="ghost"
                  label="Clear"
                  disabled={logs().length === 0}
                  onPress={() => {
                    clearCopyTimer();
                    copied.set(false);
                    props.manager.clearLogs();
                  }}
                  testID="settings-local-server-clear-logs"
                />
              </View>
            </View>
            <Scroll
              style={{ height: 180 }}
              class="rounded-md border border-border bg-muted/40 p-2.5"
              testID="settings-local-server-logs"
            >
              <If
                when={logs().length > 0}
                else={
                  <Text class="font-mono text-xs text-muted-foreground">
                    No log output yet.
                  </Text>
                }
              >
                <Text
                  class="font-mono text-xs text-foreground select-text"
                  testID="settings-local-server-logs-text"
                >
                  {formatLocalServerLogs(logs())}
                </Text>
              </If>
            </Scroll>
          </View>
        </If>
      </CardContent>
    </Card>
  );
}
