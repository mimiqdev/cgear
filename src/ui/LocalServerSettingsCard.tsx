import { computed, Scroll, signal, Text, View } from "nsh";
import { Switch } from "nsh/base";

import type { LocalBackendManager, LocalBackendStatus } from "../runtime/localBackendManager";
import type { Tone } from "./logic";
import { UiBadge, UiButton, UiErrorBanner } from "./primitives";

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

export interface LocalServerSettingsCardProps {
  manager: LocalBackendManager;
}

export function LocalServerSettingsCard(props: LocalServerSettingsCardProps) {
  const showLogs = signal(false);
  const busy = signal(false);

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

  const runAction = async (action: () => Promise<void>) => {
    busy.set(true);
    try {
      await action();
    } finally {
      busy.set(false);
    }
  };

  return (
    <View
      testID="settings-local-server-card"
      class="overflow-hidden rounded-xl border border-border/70 bg-card/40"
    >
      <View class="flex-row flex-wrap items-center justify-between gap-2 border-b border-border/50 px-3.5 py-2.5">
        <View class="min-w-0 flex-1 gap-0.5">
          <View class="flex-row items-center gap-2">
            <Text class="text-sm font-medium text-foreground">Local Server</Text>
            <UiBadge
              label={statusMeta().label}
              tone={statusMeta().tone}
              testID="settings-local-server-status"
            />
          </View>
          <Text class="font-mono text-xs text-muted-foreground">
            {`${props.manager.host}:${props.manager.port} · ${processLabel()}`}
          </Text>
        </View>

        <View class="shrink-0 flex-row items-center gap-1.5">
          <If when={!isActive()}>
            <UiButton
              size="xs"
              variant="primary"
              label="Start"
              busy={busy()}
              onPress={() => void runAction(() => props.manager.start())}
              testID="settings-local-server-start"
            />
          </If>
          <If when={isActive()}>
            <UiButton
              size="xs"
              variant="secondary"
              label="Stop"
              busy={busy()}
              onPress={() => void runAction(() => props.manager.stop())}
              testID="settings-local-server-stop"
            />
          </If>
          <UiButton
            size="xs"
            variant="secondary"
            label="Restart"
            busy={busy()}
            onPress={() => void runAction(() => props.manager.restart())}
            testID="settings-local-server-restart"
          />
          <UiButton
            size="xs"
            variant="ghost"
            label={showLogs() ? "Hide Logs" : "View Logs"}
            onPress={() => showLogs.set(!showLogs())}
            testID="settings-local-server-toggle-logs"
          />
        </View>
      </View>

      <If when={props.manager.lastError() !== null}>
        <View class="border-b border-border/50 px-3.5 py-2.5">
          <UiErrorBanner message={props.manager.lastError()} />
        </View>
      </If>

      <View class="flex-row items-center justify-between gap-3 px-3.5 py-2.5">
        <View class="min-w-0 flex-1 gap-0.5">
          <Text class="text-xs font-medium text-foreground">
            Keep local server running when quitting
          </Text>
          <Text class="text-xs text-muted-foreground">
            When disabled, quitting c-gear stops the managed local server. Closing the window leaves it running.
          </Text>
        </View>
        <Switch
          checked={props.manager.keepRunningOnQuit()}
          onChange={({ checked }) => {
            void props.manager.setKeepRunningOnQuit(checked).catch(() => {
              // Error is reverted, logged, and surfaced via manager.lastError.
            });
          }}
          accessibilityLabel="Keep local server running when quitting"
          testID="settings-local-server-keep-running"
          trackClass="h-5 w-9 rounded-full border border-border bg-muted transition-colors checked:border-primary checked:bg-primary"
          thumbClass="size-4 rounded-full bg-background shadow-sm translate-x-0.5 checked:translate-x-4 transition-transform"
        />
      </View>

      <If when={showLogs()}>
        <View class="gap-2 border-t border-border/50 px-3.5 py-2.5">
          <View class="flex-row items-center justify-between gap-2">
            <Text class="text-xs font-medium text-muted-foreground">
              {`Logs (${logs().length})`}
            </Text>
            <UiButton
              size="xs"
              variant="ghost"
              label="Clear"
              disabled={logs().length === 0}
              onPress={() => props.manager.clearLogs()}
              testID="settings-local-server-clear-logs"
            />
          </View>
          <Scroll
            style={{ height: 180 }}
            class="rounded-md border border-border/60 bg-muted/40 p-2"
            testID="settings-local-server-logs"
          >
            <If
              when={logs().length > 0}
              else={
                <Text class="font-mono text-[11px] text-muted-foreground">
                  No log output yet.
                </Text>
              }
            >
              <View class="gap-0.5">
                <Each of={logs()} key={(entry) => String(entry.seq)}>
                  {(entry) => (
                    <Text class="font-mono text-[11px] text-foreground select-text">
                      {`[${entry().stream}] ${entry().text}`}
                    </Text>
                  )}
                </Each>
              </View>
            </If>
          </Scroll>
        </View>
      </If>
    </View>
  );
}
