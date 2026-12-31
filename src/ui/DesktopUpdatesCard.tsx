import { Text, View } from "nsh";
import {
  Alert,
  AlertDescription,
  Badge,
  CardContent,
  Field,
  FieldContent,
  FieldDescription,
  FieldLabel,
  Progress,
  Separator,
  Spinner,
} from "nsh-shadcn";

import type {
  DesktopUpdateChannel,
  DesktopUpdateState,
  DesktopUpdater,
} from "../runtime/desktopUpdater";
import { UiIcon } from "./icons";
import { SOFT_DANGER_BADGE_CLASS, UiButton, UiSelect } from "./primitives";
import type { Tone } from "./logic";

const UPDATE_CHANNEL_ITEMS: Array<{ value: DesktopUpdateChannel; title: string }> = [
  { value: "stable", title: "Stable" },
  { value: "nightly", title: "Nightly" },
];

export function updateChannelLabel(channel: DesktopUpdateChannel): string {
  return channel === "nightly" ? "Nightly" : "Stable";
}

export function updateStatusBadge(state: DesktopUpdateState): { label: string; tone: Tone } {
  switch (state.status) {
    case "checking":
      return { label: "Checking…", tone: "info" };
    case "available":
      return { label: `v${state.availableVersion ?? "new"} available`, tone: "accent" };
    case "downloading":
      return {
        label:
          state.downloadPercent !== null
            ? `Downloading ${state.downloadPercent}%`
            : "Downloading…",
        tone: "info",
      };
    case "ready":
      return { label: "Ready to install", tone: "success" };
    case "error":
      return { label: "Error", tone: "danger" };
    case "unsupported":
      return { label: "Unavailable", tone: "neutral" };
    case "idle":
      return state.checkedAt !== null
        ? { label: "Up to date", tone: "success" }
        : { label: "Not checked", tone: "neutral" };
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

function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 1024) return `${Math.max(0, Math.round(bytes))} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function formatCheckedAt(iso: string | null): string {
  if (iso === null) return "Never checked";
  const parsed = new Date(iso);
  if (Number.isNaN(parsed.getTime())) return iso;
  return `Last checked ${parsed.toLocaleString()}`;
}

export interface DesktopUpdatesCardProps {
  updater: DesktopUpdater;
}

export function DesktopUpdatesCard(props: DesktopUpdatesCardProps) {
  const state = () => props.updater.state();
  const badge = () => updateStatusBadge(state());
  const isBusy = () => state().status === "checking" || state().status === "downloading";
  const isUnsupported = () => state().status === "unsupported";
  const isErrorBanner = () => state().errorContext !== null || state().status === "error";

  return (
    <CardContent class="gap-4" testID="settings-desktop-updates">
      {/* Version & status row */}
      <View class="gap-3">
        <View class="flex-row flex-wrap items-center justify-between gap-4">
          <View class="flex-1 min-w-0 gap-1">
            <View class="flex-row flex-wrap items-center gap-2">
              <Text class="text-sm font-medium text-foreground">c-gear Desktop</Text>
              <Badge
                label={`v${state().currentVersion}`}
                variant="secondary"
                class="font-mono"
              />
              <If when={state().nshVersion}>
                {(nshVersion) => (
                  <Badge
                    label={`NSH ${nshVersion()}`}
                    variant="secondary"
                    class="font-mono"
                  />
                )}
              </If>
              <Badge
                label={badge().label}
                variant={badgeVariantForTone(badge().tone)}
                class={badgeToneClass(badge().tone)}
                testID="settings-updates-status-badge"
              />
            </View>
            <Text class="text-sm text-muted-foreground">
              {formatCheckedAt(state().checkedAt)}
            </Text>
          </View>

          <View class="shrink-0 flex-row flex-wrap items-center gap-2">
            <If when={state().status === "downloading"}>
              <UiButton
                size="sm"
                variant="secondary"
                label="Cancel"
                onPress={() => props.updater.cancelDownload()}
                testID="settings-updates-cancel"
              />
            </If>
            <If when={state().status === "available" && state().canInstall}>
              <UiButton
                size="sm"
                variant="primary"
                label="Download Update"
                onPress={() => void props.updater.downloadUpdate()}
                testID="settings-updates-download"
              />
            </If>
            <If when={state().status === "ready"}>
              <UiButton
                size="sm"
                variant="secondary"
                label="Install on Quit"
                onPress={() => void props.updater.installOnQuit()}
                testID="settings-updates-install-on-quit"
              />
              <UiButton
                size="sm"
                variant="primary"
                label="Install & Restart"
                onPress={() => void props.updater.installAndRestart()}
                testID="settings-updates-install-restart"
              />
            </If>
            <If
              when={
                state().status === "idle" ||
                state().status === "checking" ||
                state().status === "error" ||
                state().status === "available" ||
                state().status === "unsupported"
              }
            >
              <UiButton
                size="sm"
                variant={state().status === "available" ? "secondary" : "primary"}
                label={state().status === "checking" ? "Checking…" : "Check for Updates"}
                disabled={isUnsupported() || state().status === "checking"}
                leading={
                  state().status === "checking" ? <Spinner class="size-3.5" /> : undefined
                }
                onPress={() => void props.updater.checkForUpdates({ quiet: false })}
                testID="settings-updates-check"
              />
            </If>
          </View>
        </View>

        <If when={state().status === "downloading"}>
          <View class="gap-1.5" testID="settings-updates-progress">
            <Progress
              value={state().downloadPercent ?? 35}
              accessibilityLabel="Update download progress"
            />
            <View class="flex-row items-center justify-between">
              <Text class="text-xs text-muted-foreground">
                {state().totalBytes !== null
                  ? `${formatBytes(state().downloadedBytes)} / ${formatBytes(state().totalBytes!)}`
                  : formatBytes(state().downloadedBytes)}
              </Text>
              <If when={state().downloadPercent !== null}>
                {(percent) => (
                  <Text class="font-mono text-xs text-muted-foreground">{percent()}%</Text>
                )}
              </If>
            </View>
          </View>
        </If>

        <If when={state().message}>
          {(message) => (
            <Alert
              variant={isErrorBanner() ? "destructive" : "default"}
              class={
                !isErrorBanner() && state().status === "ready"
                  ? "grid-cols-[1rem_1fr] gap-x-3 border-emerald-500/30 bg-emerald-500/10 text-emerald-800 dark:border-emerald-400/30 dark:text-emerald-300"
                  : "grid-cols-[1rem_1fr] gap-x-3"
              }
            >
              <UiIcon
                name={
                  isErrorBanner()
                    ? "octagonX"
                    : state().status === "ready"
                      ? "checkCircle"
                      : "info"
                }
                class="size-4 shrink-0 translate-y-0.5 text-current"
              />
              <AlertDescription description={message()} />
            </Alert>
          )}
        </If>

        <If when={state().releaseNotes}>
          {(notes) => (
            <View
              class="gap-1.5 rounded-lg border border-border bg-muted/40 p-3"
              testID="settings-updates-release-notes"
            >
              <View class="flex-row items-center gap-1.5">
                <UiIcon name="sparkles" class="size-3.5 shrink-0 tint-muted-foreground" />
                <Text class="text-xs font-medium text-foreground">
                  Release notes{state().availableVersion ? ` · v${state().availableVersion}` : ""}
                </Text>
              </View>
              <Text class="text-xs leading-relaxed text-muted-foreground select-text">
                {notes()}
              </Text>
            </View>
          )}
        </If>
      </View>

      <Separator />

      {/* Channel selector row */}
      <Field orientation="horizontal">
        <FieldContent>
          <FieldLabel label="Update channel" />
          <FieldDescription label="Choose between Stable releases and Nightly preview builds on this device." />
        </FieldContent>
        <UiSelect
          items={UPDATE_CHANNEL_ITEMS}
          value={state().channel}
          disabled={isBusy() || isUnsupported()}
          onValueChange={({ value }) => {
            if (value === "stable" || value === "nightly") {
              void props.updater.setChannel(value);
            }
          }}
          accessibilityLabel="Update channel"
          testID="settings-updates-channel"
          class="w-[140px] shrink-0"
        />
      </Field>
    </CardContent>
  );
}
