import { Text, View } from "nsh";
import { Badge } from "nsh-shadcn";

import type { ProjectId, ProjectShell } from "../../contracts";
import { UiIcon } from "../icons";
import type { Tone } from "../logic";
import { UiBadge, UiButton, UiSelect } from "../primitives";
import { MIXED_SETTING_LABEL } from "../settingsScopeLogic";
import { badgeToneClass } from "../SettingsPrimitives";

export interface ServerScopeBarProps {
  hasServers: boolean;
  serverCount: number;
  selectedServerName: string | null;
  selectedServerConnected: boolean;
  connectionLabel: string;
  connectionTone: Tone;
  environmentItems: { value: string; title: string }[];
  selectedEnvironmentValue: string | null;
  isAllServers: boolean;
  allServersCount: number;
  syncState: "loading" | "partial" | "synced" | "mixed";
  loadedServersCount: number;
  mixedCount: number;
  fallbackNotice: string | null;
  showProjectScope: boolean;
  projectItems: { value: string; title: string }[];
  selectedProjectValue: string;
  selectedProjectPlaceholder: string;
  scopedProject: ProjectShell | null;
  onSelectEnvironmentValue: (value: string) => void;
  onSelectProject: (projectId: ProjectId | null) => void;
  onOpenProjectProfile: () => void;
  onOpenPairedServers: () => void;
  allProjectsValue: string;
}

export function ServerScopeBar(props: ServerScopeBarProps) {
  const showOfflineNotice = () =>
    props.hasServers && !props.isAllServers && !props.selectedServerConnected;

  const helperText = () => {
    if (props.isAllServers) {
      if (props.syncState === "mixed" || props.mixedCount > 0) {
        return `Editing applies to all ${props.allServersCount} connected servers.`;
      }
      if (props.syncState === "loading") {
        return `Checking settings across ${props.allServersCount} connected servers…`;
      }
      if (props.syncState === "partial") {
        return `Compared ${props.loadedServersCount} of ${props.allServersCount} connected servers.`;
      }
      return `All ${props.allServersCount} connected servers are in sync.`;
    }
    if (props.fallbackNotice !== null) {
      return props.fallbackNotice;
    }
    if (props.scopedProject !== null) {
      return `Server settings apply across all projects on ${props.selectedServerName ?? "this server"}.`;
    }
    return null;
  };

  return (
    <View testID="settings-server-scope-bar" class="gap-2">
      <If
        when={props.hasServers}
        else={
          <View
            testID="settings-scope-no-servers"
            class="flex-row flex-wrap items-center justify-between gap-2.5 rounded-lg border border-border/60 bg-muted/25 px-3.5 py-2.5"
          >
            <View class="min-w-0 flex-1 flex-row items-center gap-2">
              <UiIcon name="server" class="size-3.5 shrink-0 tint-muted-foreground" />
              <Text class="flex-1 min-w-0 text-xs text-muted-foreground">
                No servers paired yet. Pair a server to configure server settings.
              </Text>
            </View>
            <UiButton
              size="xs"
              variant="primary"
              label="Paired Servers"
              onPress={props.onOpenPairedServers}
              testID="settings-scope-open-paired-servers"
            />
          </View>
        }
      >
        <View class="gap-2 rounded-lg border border-border/50 bg-muted/25 px-3 py-2">
          <View class="flex-row flex-wrap items-center justify-between gap-2">
            <View class="flex-1 min-w-0 flex-row flex-wrap items-center gap-2">
              <View class="flex-row items-center gap-1.5">
                <UiIcon name="server" class="size-3.5 shrink-0 tint-muted-foreground" />
                <Text class="text-xs font-medium text-muted-foreground">Server</Text>
              </View>

              <If
                when={props.serverCount > 1}
                else={
                  <View class="flex-row items-center gap-1.5 rounded-md bg-background/70 px-2.5 py-1">
                    <Text class="max-w-[200px] truncate text-xs font-medium text-foreground">
                      {props.selectedServerName ?? "Server"}
                    </Text>
                    <UiBadge
                      label={props.connectionLabel}
                      tone={props.connectionTone}
                    />
                  </View>
                }
              >
                <UiSelect
                  items={props.environmentItems}
                  value={props.selectedEnvironmentValue}
                  size="sm"
                  onValueChange={({ value }) => {
                    if (value !== null) props.onSelectEnvironmentValue(value);
                  }}
                  placeholder="Select server"
                  accessibilityLabel="Server scope"
                  testID="settings-scope-environment"
                  class="w-[210px]"
                />
              </If>

              <If when={props.showProjectScope}>
                <View class="flex-row items-center gap-1.5">
                  <Text class="text-xs text-muted-foreground/70">/</Text>
                  <UiSelect
                    items={props.projectItems}
                    value={props.selectedProjectValue}
                    size="sm"
                    onValueChange={({ value }) => {
                      if (value === null || value === props.allProjectsValue) {
                        props.onSelectProject(null);
                      } else {
                        props.onSelectProject(value as ProjectId);
                      }
                    }}
                    placeholder={props.selectedProjectPlaceholder}
                    accessibilityLabel="Project scope"
                    testID="settings-scope-project"
                    class="w-[168px]"
                  />
                </View>
              </If>
            </View>

            <View class="shrink-0 flex-row items-center gap-2">
              <If when={props.isAllServers && props.mixedCount > 0}>
                <Badge
                  label={MIXED_SETTING_LABEL}
                  variant="outline"
                  class={badgeToneClass("warning")}
                  testID="settings-scope-mixed-badge"
                />
              </If>
              <If when={!props.isAllServers && props.scopedProject !== null}>
                <UiButton
                  size="xs"
                  variant="secondary"
                  label="Project profile"
                  onPress={props.onOpenProjectProfile}
                  testID="settings-scope-open-project"
                />
                <UiButton
                  size="xs"
                  variant="ghost"
                  label="All projects"
                  onPress={() => props.onSelectProject(null)}
                  testID="settings-scope-clear-project"
                />
              </If>
            </View>
          </View>

          <If when={showOfflineNotice()}>
            <View
              testID="settings-scope-offline-notice"
              role="status"
              class="flex-row flex-wrap items-center justify-between gap-2 rounded-md border border-amber-500/30 bg-amber-500/10 px-2.5 py-1.5"
            >
              <Text class="flex-1 min-w-0 text-xs text-amber-900 dark:text-amber-200">
                {`${props.selectedServerName ?? "Selected server"} is ${props.connectionLabel.toLowerCase()}. Reconnect or manage pairings in Paired Servers.`}
              </Text>
              <UiButton
                size="xs"
                variant="secondary"
                label="Paired Servers"
                onPress={props.onOpenPairedServers}
                testID="settings-scope-offline-manage"
              />
            </View>
          </If>

          <If when={!showOfflineNotice() && helperText() !== null}>
            <Text
              testID="settings-scope-helper"
              class="text-xs text-muted-foreground"
            >
              {helperText()}
            </Text>
          </If>
        </View>
      </If>
    </View>
  );
}
