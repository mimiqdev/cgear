import { Text, View } from "nsh";
import { Badge } from "nsh-shadcn";

import type { EnvironmentId, ProjectShell } from "../../contracts";
import { UiIcon, type IconName } from "../icons";
import { UiButton, UiSelect } from "../primitives";
import { MIXED_SETTING_LABEL } from "../settingsScopeLogic";
import { SETTINGS_SECTION_LABELS, type SettingsSection } from "../settingsSearch";
import { badgeToneClass } from "../SettingsPrimitives";

export interface SettingsSectionNavMeta {
  readonly id: SettingsSection;
  readonly label: string;
  readonly description: string;
  readonly icon: IconName;
}

/**
 * Distinct Kubai icon and summary metadata for each of the 13 T3-aligned settings sections.
 * Every section uses a unique icon (no duplicates between `secrets` and `environments`).
 */
export const SETTINGS_SECTION_META: Readonly<Record<SettingsSection, SettingsSectionNavMeta>> = {
  appearance: {
    id: "appearance",
    label: SETTINGS_SECTION_LABELS.appearance,
    description: "Theme, style & notifications",
    icon: "sun",
  },
  keybindings: {
    id: "keybindings",
    label: SETTINGS_SECTION_LABELS.keybindings,
    description: "Shortcuts & Vim mode",
    icon: "keyboard",
  },
  general: {
    id: "general",
    label: SETTINGS_SECTION_LABELS.general,
    description: "Server defaults & instructions",
    icon: "slidersHorizontal",
  },
  providers: {
    id: "providers",
    label: SETTINGS_SECTION_LABELS.providers,
    description: "Models & binary paths",
    icon: "sparkles",
  },
  workers: {
    id: "workers",
    label: SETTINGS_SECTION_LABELS.workers,
    description: "Reusable Worker roles",
    icon: "bot",
  },
  mcp: {
    id: "mcp",
    label: SETTINGS_SECTION_LABELS.mcp,
    description: "stdio & HTTP tools",
    icon: "plug",
  },
  secrets: {
    id: "secrets",
    label: SETTINGS_SECTION_LABELS.secrets,
    description: "Encrypted vault",
    icon: "keyRound",
  },
  scheduler: {
    id: "scheduler",
    label: SETTINGS_SECTION_LABELS.scheduler,
    description: "Cron & one-shot jobs",
    icon: "clock",
  },
  projects: {
    id: "projects",
    label: SETTINGS_SECTION_LABELS.projects,
    description: "Profile, defaults & scripts",
    icon: "folder",
  },
  environments: {
    id: "environments",
    label: SETTINGS_SECTION_LABELS.environments,
    description: "Servers, sessions & updates",
    icon: "server",
  },
  diagnostics: {
    id: "diagnostics",
    label: SETTINGS_SECTION_LABELS.diagnostics,
    description: "Connection & redacted report",
    icon: "activity",
  },
  storage: {
    id: "storage",
    label: SETTINGS_SECTION_LABELS.storage,
    description: "Resources & disk cleanup",
    icon: "hardDrive",
  },
  usage: {
    id: "usage",
    label: SETTINGS_SECTION_LABELS.usage,
    description: "Tokens, cache & cost",
    icon: "chartPie",
  },
};

export function settingsNavMeta(id: SettingsSection): SettingsSectionNavMeta {
  return SETTINGS_SECTION_META[id];
}

export function SettingsScopeNotice(props: {
  message: string;
  items: { value: string; title: string }[];
  value: string | null;
  onSelectMachine: (environmentId: EnvironmentId) => void;
}) {
  return (
    <View
      testID="settings-scope-notice"
      role="status"
      class="flex-row flex-wrap items-center justify-between gap-2.5 rounded-lg border border-amber-500/30 bg-amber-500/10 px-3.5 py-2.5"
    >
      <View class="min-w-0 flex-1 flex-row items-center gap-2">
        <UiIcon name="monitor" class="size-3.5 shrink-0 tint-amber-700 dark:tint-amber-300" />
        <Text class="flex-1 min-w-0 text-xs font-medium text-amber-900 dark:text-amber-200">
          {props.message}
        </Text>
      </View>
      <UiSelect
        items={props.items}
        value={props.value}
        size="sm"
        onValueChange={({ value }) => {
          if (value !== null) {
            props.onSelectMachine(value as EnvironmentId);
          }
        }}
        placeholder="Switch machine"
        accessibilityLabel="Switch machine"
        testID="settings-scope-notice-machine"
        class="w-[180px]"
      />
    </View>
  );
}

export function SettingsScopeBanner(props: {
  environmentName: string;
  scopedProject: ProjectShell | null;
  section: SettingsSection;
  allMachinesCount?: number;
  mixedCount?: number;
  onOpenProjectProfile: () => void;
  onClearProjectScope: () => void;
}) {
  const isAllMachines = props.allMachinesCount !== undefined;
  return (
    <View
      testID="settings-scope-banner"
      class="flex-row flex-wrap items-center justify-between gap-2 rounded-lg border border-border/50 bg-muted/25 px-3.5 py-2.5"
    >
      <Text class="flex-1 min-w-0 text-xs text-muted-foreground">
        {isAllMachines
          ? props.section === "usage"
            ? `All machines selected (${props.allMachinesCount} connected). Usage currently displays ${props.environmentName}.`
            : props.mixedCount !== undefined && props.mixedCount > 0
              ? `All machines selected (${props.allMachinesCount} connected). Changes to server defaults apply to all connected machines.`
              : `Applying server defaults across ${props.allMachinesCount} connected machines.`
          : props.scopedProject !== null
            ? `Viewing “${props.scopedProject.title}” on ${props.environmentName}. Server settings apply to all projects; default model can be overridden per project.`
            : props.section === "general"
              ? `Applying server defaults for All projects on ${props.environmentName}.`
              : `Applying settings for All projects on ${props.environmentName}.`}
      </Text>
      <If when={isAllMachines && props.mixedCount !== undefined && props.mixedCount > 0}>
        <Badge
          label={MIXED_SETTING_LABEL}
          variant="outline"
          class={badgeToneClass("warning")}
          testID="settings-scope-mixed-badge"
        />
      </If>
      <If when={!isAllMachines && props.scopedProject !== null}>
        <View class="shrink-0 flex-row items-center gap-2">
          <UiButton
            size="sm"
            variant="secondary"
            label="Project profile"
            onPress={props.onOpenProjectProfile}
            testID="settings-scope-open-project"
          />
          <UiButton
            size="sm"
            variant="ghost"
            label="All projects"
            onPress={props.onClearProjectScope}
            testID="settings-scope-clear-project"
          />
        </View>
      </If>
    </View>
  );
}
