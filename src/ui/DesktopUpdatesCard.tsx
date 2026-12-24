import { Text, View } from "nsh";
import { Select } from "nsh/base";

import type {
  DesktopUpdateChannel,
  DesktopUpdateState,
  DesktopUpdater,
} from "../runtime/desktopUpdater";
import { UiIcon } from "./icons";
import type { Tone } from "./logic";
import { SelectTrigger, UiBadge, UiButton, UiErrorBanner } from "./primitives";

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
  const bannerTone = (): "error" | "info" | "success" => {
    if (state().errorContext !== null || state().status === "error") return "error";
    if (state().status === "ready") return "success";
    return "info";
  };

  return (
    <View testID="settings-desktop-updates">
      {/* Version & status row */}
      <View class="gap-3 border-b border-border/50 px-3.5 py-3">
        <View class="flex-row items-center justify-between gap-4">
          <View class="flex-1 min-w-0 gap-1">
            <View class="flex-row flex-wrap items-center gap-2">
              <Text class="text-sm font-medium text-foreground">c-gear Desktop</Text>
              <UiBadge label={`v${state().currentVersion}`} tone="neutral" mono />
              <If when={state().nshVersion}>
                {(nshVersion) => (
                  <UiBadge label={`NSH ${nshVersion()}`} tone="neutral" mono />
                )}
              </If>
              <UiBadge
                label={badge().label}
                tone={badge().tone}
                testID="settings-updates-status-badge"
              />
            </View>
            <Text class="text-xs text-muted-foreground">
              {formatCheckedAt(state().checkedAt)}
            </Text>
          </View>

          <View class="shrink-0 flex-row items-center gap-2">
            <If when={state().status === "downloading"}>
              <UiButton
                size="xs"
                variant="secondary"
                label="Cancel"
                onPress={() => props.updater.cancelDownload()}
                testID="settings-updates-cancel"
              />
            </If>
            <If when={state().status === "available" && state().canInstall}>
              <UiButton
                size="xs"
                variant="primary"
                label="Download Update"
                onPress={() => void props.updater.downloadUpdate()}
                testID="settings-updates-download"
              />
            </If>
            <If when={state().status === "ready"}>
              <UiButton
                size="xs"
                variant="secondary"
                label="Install on Quit"
                onPress={() => void props.updater.installOnQuit()}
                testID="settings-updates-install-on-quit"
              />
              <UiButton
                size="xs"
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
                size="xs"
                variant={state().status === "available" ? "secondary" : "primary"}
                label={state().status === "checking" ? "Checking…" : "Check for Updates"}
                busy={state().status === "checking"}
                disabled={isUnsupported() || state().status === "checking"}
                onPress={() => void props.updater.checkForUpdates({ quiet: false })}
                testID="settings-updates-check"
              />
            </If>
          </View>
        </View>

        <If when={state().status === "downloading"}>
          <View class="gap-1.5" testID="settings-updates-progress">
            <View class="h-1.5 w-full overflow-hidden rounded-full bg-muted">
              <View
                class="h-full rounded-full bg-primary transition-all"
                style={{
                  width: `${state().downloadPercent ?? 35}%`,
                }}
              />
            </View>
            <View class="flex-row items-center justify-between">
              <Text class="text-xs text-muted-foreground">
                {state().totalBytes !== null
                  ? `${formatBytes(state().downloadedBytes)} / ${formatBytes(state().totalBytes!)}`
                  : formatBytes(state().downloadedBytes)}
              </Text>
              <If when={state().downloadPercent !== null}>
                {(percent) => (
                  <Text class="text-xs font-mono text-muted-foreground">{percent()}%</Text>
                )}
              </If>
            </View>
          </View>
        </If>

        <UiErrorBanner message={state().message} tone={bannerTone()} />

        <If when={state().releaseNotes}>
          {(notes) => (
            <View
              class="gap-1 rounded-lg border border-border/60 bg-muted/40 p-2.5"
              testID="settings-updates-release-notes"
            >
              <View class="flex-row items-center gap-1.5">
                <UiIcon name="sparkles" class="size-3 shrink-0 tint-muted-foreground" />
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

      {/* Channel selector row */}
      <View class="flex-row items-center justify-between gap-4 px-3.5 py-3">
        <View class="flex-1 min-w-0 gap-0.5">
          <Text class="text-sm font-medium text-foreground">Update channel</Text>
          <Text class="text-xs text-muted-foreground">
            Choose between Stable releases and Nightly preview builds on this device.
          </Text>
        </View>
        <View class="shrink-0">
          <Select
            items={UPDATE_CHANNEL_ITEMS}
            value={state().channel}
            disabled={isBusy() || isUnsupported()}
            onChange={({ value }) => {
              if (value === "stable" || value === "nightly") {
                void props.updater.setChannel(value);
              }
            }}
            accessibilityLabel="Update channel"
            testID="settings-updates-channel"
            trigger={
              <SelectTrigger
                label={updateChannelLabel(state().channel)}
                minWidth={100}
                maxWidth={140}
              />
            }
            popupClass="rounded-lg border border-border bg-popover p-1 text-popover-foreground shadow-md"
            itemClass="rounded-md px-2 py-1.5 text-xs focus:bg-accent focus:text-accent-foreground disabled:opacity-50"
          />
        </View>
      </View>
    </View>
  );
}
