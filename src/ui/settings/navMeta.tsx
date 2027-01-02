import type { IconName } from "../icons";
import { SETTINGS_SECTION_LABELS, type SettingsSection } from "../settingsSearch";

export interface SettingsSectionNavMeta {
  readonly id: SettingsSection;
  readonly label: string;
  readonly description: string;
  readonly icon: IconName;
}

/**
 * Distinct Kubai icon and summary metadata for each settings section across CLIENT and SERVER groups.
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
    description: "Follow-ups, shortcuts & Vim",
    icon: "keyboard",
  },
  app: {
    id: "app",
    label: SETTINGS_SECTION_LABELS.app,
    description: "Desktop updates & local server",
    icon: "laptop",
  },
  "paired-servers": {
    id: "paired-servers",
    label: SETTINGS_SECTION_LABELS["paired-servers"],
    description: "Pair, reconnect & manage servers",
    icon: "server",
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
    description: "Secret providers and encrypted vault",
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
  access: {
    id: "access",
    label: SETTINGS_SECTION_LABELS.access,
    description: "Linked hosts, invites & sessions",
    icon: "shieldCheck",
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
