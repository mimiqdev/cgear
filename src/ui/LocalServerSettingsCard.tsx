import { cleanup, computed, resource, Scroll, signal, Text, View } from "nsh";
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
  Input,
  Separator,
  Spinner,
  Switch,
  toast,
} from "nsh-shadcn";

import { parseBindIp, validLocalPort, type LocalBackendConfig } from "../runtime/localBackendConfig";
import type {
  LocalBackendLogEntry,
  LocalBackendManager,
  LocalBackendStatus,
} from "../runtime/localBackendManager";
import { formatHost } from "../runtime/rpcClient";
import { copyTextWithResult } from "./clipboard";
import type { Tone } from "./logic";
import { UiIcon } from "./icons";
import { isLoopbackHost } from "./peerLinkPairing";
import { UiButton, UiSelect } from "./primitives";
import { badgeToneClass, badgeVariantForTone, RUNTIME_MODE_ITEMS } from "./SettingsPrimitives";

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

const BIND_PRESETS = [
  { value: "loopback", title: "Local only (127.0.0.1)" },
  { value: "all", title: "All interfaces (0.0.0.0)" },
  { value: "custom", title: "Custom IP" },
];

type LaunchDraft = Omit<LocalBackendConfig, "port"> & { port: string };

function LocalServerConfiguration(props: LocalServerSettingsCardProps & {
  busy: boolean;
  runAction: (action: () => Promise<void>) => Promise<void>;
}) {
  const manager = props.manager;
  const edits = signal<Partial<LaunchDraft>>({});
  const draft = computed<LaunchDraft>(() => {
    const saved = manager.launchConfig();
    return { ...saved, port: String(saved.port), ...edits() };
  });
  const edit = (change: Partial<LaunchDraft>) => edits.update(previous => ({ ...previous, ...change }));
  const custom = () => draft().bindMode === "custom";
  const customIp = computed(() => custom() ? parseBindIp(draft().customIp) : "");
  const port = computed(() => /^\d+$/.test(draft().port) ? Number(draft().port) : NaN);
  const validPort = () => validLocalPort(port());
  const managed = () => manager.runningConfig() !== null;
  const disabled = () => props.busy || manager.status() === "starting" || manager.status() === "restarting";
  const dirty = computed(() => {
    const baseline = manager.runningConfig() ?? manager.launchConfig();
    return draft().bindMode !== baseline.bindMode ||
      customIp() !== baseline.customIp ||
      port() !== baseline.port ||
      draft().maxPermission !== baseline.maxPermission ||
      draft().allowProviderPathRefresh !== baseline.allowProviderPathRefresh;
  });
  const networkServer = computed(() =>
    manager.status() === "running" && (manager.adopted() || !isLoopbackHost(manager.host))
      ? manager.environmentId()
      : null,
  );
  const addresses = resource(networkServer, async id => {
    const response = await manager.fetchAdvertisedEndpoints(id);
    return response.endpoints
      .filter(endpoint => endpoint.kind !== "loopback")
      .map(endpoint => `${endpoint.label} · ${endpoint.url}`)
      .join("\n");
  });
  const endpoints = computed(() => {
    if (!networkServer() || addresses.loading()) return "";
    return addresses.error() ? "Network addresses unavailable." : addresses();
  });

  const save = async () => {
    const ip = customIp();
    if (ip === null || !validPort()) return;
    try {
      await manager.saveLaunchConfig({ ...draft(), customIp: ip, port: port() });
      edits.set({});
    } catch (error) {
      toast.error(error instanceof Error ? error.message : String(error));
    }
  };

  return (
    <View class="gap-3">
      <If when={endpoints()}>
        <Text class="text-xs font-mono text-muted-foreground select-text" testID="settings-local-server-endpoints">
          {endpoints()}
        </Text>
      </If>
      <View class="flex-row flex-wrap items-center gap-2">
        <Text class="text-sm font-medium text-foreground">Startup settings</Text>
        <If when={dirty()}>
          <Badge
            label={managed() ? "Restart required to apply" : "Unsaved changes"}
            variant="outline"
            class={badgeToneClass("warning")}
            testID="settings-local-server-dirty"
          />
        </If>
        <View class="flex-1" />
        <UiButton
          size="sm"
          variant="primary"
          label={managed() ? "Save & Restart" : "Save"}
          disabled={disabled() || !dirty() || !validPort() || customIp() === null}
          onPress={() => void props.runAction(save)}
          testID="settings-local-server-save"
        />
      </View>
      <If when={manager.adopted()}>
        <FieldDescription label="An external server is running. Saved settings apply the next time the desktop starts its own server." />
      </If>
      <View class="flex-row flex-wrap items-start gap-3">
        <Field class="flex-1 min-w-[210px] gap-1.5">
          <FieldLabel label="Bind address" />
          <UiSelect
            items={BIND_PRESETS}
            value={draft().bindMode}
            disabled={disabled()}
            class="w-full"
            accessibilityLabel="Bind address"
            onValueChange={({ value }) => {
              if (value) edit({ bindMode: value as LocalBackendConfig["bindMode"] });
            }}
            testID="settings-local-server-bind"
          />
        </Field>
        <Field class="w-24 gap-1.5">
          <FieldLabel label="Port" />
          <Input
            value={draft().port}
            type="number"
            invalid={!validPort()}
            disabled={disabled()}
            accessibilityLabel="Port"
            onChange={({ value }) => edit({ port: value })}
            testID="settings-local-server-port"
          />
        </Field>
        <Field class="flex-1 min-w-[180px] gap-1.5">
          <FieldLabel label="Max permission" />
          <UiSelect
            items={RUNTIME_MODE_ITEMS}
            value={draft().maxPermission}
            disabled={disabled()}
            class="w-full"
            accessibilityLabel="Max permission"
            onValueChange={({ value }) => {
              if (value) edit({ maxPermission: value as LocalBackendConfig["maxPermission"] });
            }}
            testID="settings-local-server-permission"
          />
        </Field>
      </View>
      <If when={!validPort()}>
        <Text class="text-sm text-destructive">Enter a whole port number from 1024 to 65535.</Text>
      </If>
      <If when={custom()}>
        <Field class="gap-1.5">
          <FieldLabel label="Custom bind IP" />
          <Input
            value={draft().customIp}
            placeholder="IPv4 or IPv6 address on this machine"
            invalid={customIp() === null}
            disabled={disabled()}
            accessibilityLabel="Custom bind IP"
            onChange={({ value }) => edit({ customIp: value })}
            testID="settings-local-server-ip"
          />
          <If when={customIp() === null}>
            <Text class="text-sm text-destructive">Enter a valid IP address without a port.</Text>
          </If>
        </Field>
      </If>
      <If when={draft().bindMode === "all" || (custom() && !isLoopbackHost(customIp() ?? ""))}>
        <View class="flex-row items-center gap-2" testID="settings-local-server-security">
          <UiIcon name="shield" class="size-4 shrink-0 tint-muted-foreground" />
          <Text class="flex-1 text-sm text-muted-foreground">
            Other devices may reach this server over LAN or Tailscale. Pairing and end-to-end authentication remain required.
          </Text>
        </View>
      </If>
      <Field orientation="horizontal">
        <FieldContent>
          <FieldLabel label="Allow provider path and custom ACP refresh" />
          <FieldDescription label="Full-access administrators can apply saved executable paths on refresh." />
        </FieldContent>
        <Switch
          checked={draft().allowProviderPathRefresh}
          disabled={disabled()}
          onCheckedChange={({ checked }) => edit({ allowProviderPathRefresh: checked })}
          accessibilityLabel="Allow provider path and custom ACP refresh"
          testID="settings-local-server-path-refresh"
        />
      </Field>
    </View>
  );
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
          description={`${formatHost(props.manager.host)}:${props.manager.port} · ${processLabel()}`}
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
        <LocalServerConfiguration manager={props.manager} busy={busy()} runAction={runAction} />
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
