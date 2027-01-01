import type {
  EnvironmentId,
  ModelSelection,
  ProjectId,
  ProjectShell,
  ProviderInstanceDescriptor,
  ServerSettings,
} from "../contracts";

export type SettingsSection =
  | "appearance"
  | "keybindings"
  | "app"
  | "paired-servers"
  | "general"
  | "providers"
  | "workers"
  | "mcp"
  | "secrets"
  | "scheduler"
  | "projects"
  | "access"
  | "diagnostics"
  | "storage"
  | "usage";

export const SETTINGS_SECTIONS: readonly SettingsSection[] = [
  "appearance",
  "keybindings",
  "app",
  "paired-servers",
  "general",
  "providers",
  "workers",
  "mcp",
  "secrets",
  "scheduler",
  "projects",
  "access",
  "diagnostics",
  "storage",
  "usage",
];

export type SettingsNavGroupId = "client" | "server";

export interface SettingsNavGroupDef {
  readonly id: SettingsNavGroupId;
  readonly heading: string;
  readonly items: readonly SettingsSection[];
}

export const SETTINGS_SECTION_GROUPS: readonly SettingsNavGroupDef[] = [
  {
    id: "client",
    heading: "CLIENT",
    items: ["appearance", "keybindings", "app", "paired-servers"],
  },
  {
    id: "server",
    heading: "SERVER",
    items: [
      "general",
      "providers",
      "workers",
      "mcp",
      "secrets",
      "scheduler",
      "projects",
      "access",
      "diagnostics",
      "storage",
      "usage",
    ],
  },
];

export function isDeviceLocalSection(section: SettingsSection): boolean {
  return (
    section === "appearance" ||
    section === "keybindings" ||
    section === "app" ||
    section === "paired-servers"
  );
}

const LEGACY_SECTION_ALIASES: Readonly<Record<string, SettingsSection>> = {
  theme: "appearance",
  notifications: "appearance",
  shortcuts: "keybindings",
  behavior: "keybindings",
  vim: "keybindings",
  updates: "app",
  "desktop-updates": "app",
  "local-server": "app",
  servers: "paired-servers",
  environments: "access",
  sessions: "access",
  invites: "access",
  "host-resources": "storage",
  resources: "storage",
  "scheduled-tasks": "scheduler",
  "worker-presets": "workers",
};

export function resolveSettingsSection(value: string | undefined): SettingsSection | null {
  if (value === undefined) return null;
  const normalized = value.trim().toLowerCase();
  if ((SETTINGS_SECTIONS as readonly string[]).includes(normalized)) {
    return normalized as SettingsSection;
  }
  return LEGACY_SECTION_ALIASES[normalized] ?? null;
}

export function resolveInitialSettingsSection(
  initialSection: string | undefined,
  initialTarget: SettingsTargetId | undefined,
): SettingsSection {
  const explicit = resolveSettingsSection(initialSection);
  if (explicit !== null) return explicit;
  const fromTarget = resolveSectionForTarget(initialTarget);
  if (fromTarget !== undefined) return fromTarget;
  return "appearance";
}

export function resolveSectionForTarget(
  target: SettingsTargetId | undefined,
): SettingsSection | undefined {
  if (target === undefined) return undefined;
  return SETTINGS_SEARCH_ITEMS.find((entry) => entry.targetId === target)?.section;
}

export type SettingsFieldScope =
  | "device"
  | "environment"
  | "project"
  | "project-or-environment"
  | "reference";

export type SettingsTargetId =
  | "notifications"
  | "theme"
  | "theme-style"
  | "local-server"
  | "desktop-updates"
  | "paired-servers"
  | "follow-up-behavior"
  | "default-runtime-mode"
  | "default-workspace-mode"
  | "git-fetch-interval"
  | "auto-title"
  | "keep-awake"
  | "continue-threads-after-restart"
  | "auto-compact-threshold"
  | "auto-compact-idle"
  | "custom-instructions"
  | "import-cli-sessions"
  | "project-default-model"
  | "projects-list"
  | "providers-registered"
  | "path-pi"
  | "path-codex"
  | "path-agy"
  | "path-agy-gemini"
  | "acp-agents"
  | "mcp-configured"
  | "mcp-add"
  | "saved-secrets"
  | "worker-presets"
  | "invite-generate"
  | "invite-label"
  | "invite-ttl"
  | "invite-max-mode"
  | "advertised-endpoints"
  | "peer-client-pairing"
  | "authorized-sessions"
  | "scheduled-tasks"
  | "scheduled-task-new"
  | "scheduled-task-runtime-mode"
  | "scheduled-task-workspace-mode"
  | "scheduled-task-prompt"
  | "storage-overview"
  | "usage-dashboard"
  | "keybindings-reference"
  | "server-diagnostics"
  | "host-resources";

export const SETTINGS_SECTION_LABELS: Readonly<Record<SettingsSection, string>> = {
  appearance: "Appearance",
  keybindings: "Behavior & Shortcuts",
  app: "App & Updates",
  "paired-servers": "Paired Servers",
  general: "General",
  providers: "Providers",
  workers: "Workers",
  mcp: "MCP",
  secrets: "Secrets",
  scheduler: "Scheduler",
  projects: "Projects",
  access: "Access & Sessions",
  diagnostics: "Diagnostics",
  storage: "Storage",
  usage: "Usage",
};

export interface SettingsSearchItem {
  readonly id: SettingsTargetId;
  readonly title: string;
  readonly description: string;
  readonly section: SettingsSection;
  readonly targetId: SettingsTargetId;
  readonly scope: SettingsFieldScope;
  readonly terms: readonly string[];
  readonly serverField?: keyof ServerSettings | "project.defaultModelSelection";
  readonly requiresEnvironment?: boolean;
  readonly secondary?: boolean;
}

export const SETTINGS_SEARCH_ITEMS: readonly SettingsSearchItem[] = [
  // Appearance (Device-local)
  {
    id: "notifications",
    title: "Notifications",
    description: "Desktop notifications, sound and in-app alerts on this device",
    section: "appearance",
    targetId: "notifications",
    scope: "device",
    terms: ["sound", "alerts", "notification mode", "only when needed"],
  },
  {
    id: "theme",
    title: "Color mode",
    description: "Choose light, dark, or match your system on this device",
    section: "appearance",
    targetId: "theme",
    scope: "device",
    terms: ["appearance", "color mode", "color scheme", "dark", "light", "system", "auto", "mode", "theme"],
  },
  {
    id: "theme-style",
    title: "Theme",
    description: "Clean or the C-Gear handheld look, stored on this device",
    section: "appearance",
    targetId: "theme-style",
    scope: "device",
    terms: ["appearance", "theme", "style", "c-gear", "cgear", "pokemon", "hexagon", "clean", "decoration", "frame"],
  },
  // App & Updates (Client-local)
  {
    id: "desktop-updates",
    title: "Updates",
    description: "Check for c-gear desktop updates and choose update channel",
    section: "app",
    targetId: "desktop-updates",
    scope: "device",
    terms: ["update", "updates", "upgrade", "version", "channel", "stable", "nightly", "release", "desktop"],
  },
  {
    id: "local-server",
    title: "Local server",
    description: "Manage the bundled local cgear-server process on this desktop",
    section: "app",
    targetId: "local-server",
    scope: "device",
    terms: ["local", "backend", "sidecar", "daemon", "start", "stop", "restart", "logs"],
  },
  // Paired Servers (Client-local)
  {
    id: "paired-servers",
    title: "Paired servers",
    description: "Add, reconnect, rename, invite, or remove paired servers on this client",
    section: "paired-servers",
    targetId: "paired-servers",
    scope: "device",
    terms: ["pair", "paired", "server", "servers", "connect", "reconnect", "forget", "remove", "add server", "rename", "host", "machine"],
  },
  // Behavior & Shortcuts (Client-local)
  {
    id: "follow-up-behavior",
    title: "Follow-up behavior",
    description: "Choose whether messages sent while a run is active steer the current run or queue for next.",
    section: "keybindings",
    targetId: "follow-up-behavior",
    scope: "device",
    terms: ["follow-up", "follow up", "steer", "queue", "running", "active", "send mode", "behavior"],
  },
  {
    id: "default-runtime-mode",
    title: "Default runtime mode",
    description: "Permission mode applied to newly created threads on this environment",
    section: "general",
    targetId: "default-runtime-mode",
    scope: "environment",
    serverField: "defaultRuntimeMode",
    requiresEnvironment: true,
    terms: ["permissions", "approval", "supervised", "full access", "server default"],
  },
  {
    id: "default-workspace-mode",
    title: "Default workspace mode",
    description: "Shared checkout or isolated git worktree for new threads",
    section: "general",
    targetId: "default-workspace-mode",
    scope: "environment",
    serverField: "defaultWorkspaceMode",
    requiresEnvironment: true,
    terms: ["shared", "worktree", "git", "branch", "checkout", "isolation", "server default"],
  },
  {
    id: "git-fetch-interval",
    title: "Git fetch interval",
    description: "Refresh remote branch status in the background",
    section: "general",
    targetId: "git-fetch-interval",
    scope: "environment",
    serverField: "automaticGitFetchInterval",
    requiresEnvironment: true,
    terms: ["git", "fetch", "remote", "background", "polling", "seconds"],
  },
  {
    id: "auto-title",
    title: "Automatic thread titles",
    description: "Generate concise titles for new threads automatically",
    section: "general",
    targetId: "auto-title",
    scope: "environment",
    serverField: "autoTitleEnabled",
    requiresEnvironment: true,
    terms: ["auto title", "naming", "threads", "generate"],
  },
  {
    id: "keep-awake",
    title: "Keep awake while agents work",
    description: "Stop the computer from sleeping while agents or PR check watches run",
    section: "general",
    targetId: "keep-awake",
    scope: "environment",
    serverField: "keepAwakeWhileAgentsWork",
    requiresEnvironment: true,
    terms: ["caffeinate", "sleep", "prevent", "stay awake", "power", "inhibit", "laptop", "lid"],
  },
  {
    id: "continue-threads-after-restart",
    title: "Continue threads after server restart",
    description: "Automatically resume threads whose active turn was interrupted by a server restart",
    section: "general",
    targetId: "continue-threads-after-restart",
    scope: "environment",
    serverField: "continueThreadsAfterServerUpdate",
    requiresEnvironment: true,
    terms: ["restart", "resume", "continue", "update", "recovery", "interrupted"],
  },
  {
    id: "auto-compact-threshold",
    title: "Auto-compact threshold",
    description: "Token threshold before idle threads compact automatically",
    section: "general",
    targetId: "auto-compact-threshold",
    scope: "environment",
    serverField: "autoCompactThresholdTokens",
    requiresEnvironment: true,
    terms: ["compact", "compaction", "tokens", "context window", "60k", "100k", "150k", "200k"],
  },
  {
    id: "auto-compact-idle",
    title: "Auto-compact idle window",
    description: "Minutes to wait after turn completion before auto-compacting",
    section: "general",
    targetId: "auto-compact-idle",
    scope: "environment",
    serverField: "autoCompactIdleMinutes",
    requiresEnvironment: true,
    terms: ["compact", "compaction", "idle", "minutes", "timeout", "window"],
  },
  {
    id: "custom-instructions",
    title: "Custom instructions",
    description: "Instructions prepended to agent sessions on this environment",
    section: "general",
    targetId: "custom-instructions",
    scope: "environment",
    serverField: "customInstructions",
    requiresEnvironment: true,
    terms: ["instructions", "system prompt", "prepend", "global", "agent"],
  },
  {
    id: "import-cli-sessions",
    title: "Import CLI sessions",
    description: "Scan and import local Codex, Claude Code, and Antigravity transcripts",
    section: "general",
    targetId: "import-cli-sessions",
    scope: "environment",
    requiresEnvironment: true,
    terms: ["import", "cli", "sessions", "codex", "claude", "antigravity", "transcript", "history"],
  },
  {
    id: "project-default-model",
    title: "Project default model",
    description: "Per-project default model override, inheritance chain, and reset",
    section: "general",
    targetId: "project-default-model",
    scope: "project",
    serverField: "project.defaultModelSelection",
    requiresEnvironment: true,
    terms: ["default model", "project", "override", "inherit", "reset", "provider default", "model"],
  },

  // Projects (A05 ProjectProfilePanel — read-only target anchor to avoid editing it)
  {
    id: "projects-list",
    title: "Projects",
    description: "Project title, workspace path, default model, and deletion",
    section: "projects",
    targetId: "projects-list",
    scope: "project",
    requiresEnvironment: true,
    terms: ["project", "profile", "title", "rename", "path", "workspace", "delete", "danger"],
  },

  // Providers
  {
    id: "providers-registered",
    title: "Registered providers",
    description: "Inspect agent drivers and refresh discovered model catalogs",
    section: "providers",
    targetId: "providers-registered",
    scope: "environment",
    requiresEnvironment: true,
    terms: ["providers", "models", "refresh", "pi", "codex", "antigravity", "agy", "status"],
  },
  {
    id: "path-pi",
    title: "Pi binary path",
    description: "Override executable path for the Pi provider",
    section: "providers",
    targetId: "path-pi",
    scope: "environment",
    serverField: "providers",
    requiresEnvironment: true,
    terms: ["pi", "binary", "path", "cli", "executable", "auto detect"],
  },
  {
    id: "path-codex",
    title: "Codex binary path",
    description: "Override executable path for the Codex provider",
    section: "providers",
    targetId: "path-codex",
    scope: "environment",
    serverField: "providers",
    requiresEnvironment: true,
    terms: ["codex", "binary", "path", "cli", "executable", "auto detect"],
  },
  {
    id: "path-agy",
    title: "Antigravity binary path",
    description: "Override executable path for the Antigravity provider",
    section: "providers",
    targetId: "path-agy",
    scope: "environment",
    serverField: "providers",
    requiresEnvironment: true,
    terms: ["antigravity", "agy", "binary", "path", "cli", "executable", "auto detect"],
  },
  {
    id: "path-agy-gemini",
    title: "Antigravity Gemini dir",
    description: "Profile directory used by Antigravity",
    section: "providers",
    targetId: "path-agy-gemini",
    scope: "environment",
    serverField: "providers",
    requiresEnvironment: true,
    terms: ["gemini", "dir", "directory", "profile", "antigravity", "agy"],
  },
  {
    id: "acp-agents",
    title: "Custom ACP agents",
    description: "Add, edit, toggle, or remove generic ACP v1 providers",
    section: "providers",
    targetId: "acp-agents",
    scope: "environment",
    serverField: "providers",
    requiresEnvironment: true,
    terms: ["acp", "agent", "custom", "provider", "lody", "command", "env"],
  },

  // MCP Servers
  {
    id: "mcp-configured",
    title: "Configured MCP servers",
    description: "Enable, edit, or delete stdio and HTTP MCP tool servers",
    section: "mcp",
    targetId: "mcp-configured",
    scope: "environment",
    requiresEnvironment: true,
    terms: ["mcp", "servers", "tools", "toggle", "edit", "delete", "stdio", "http"],
  },
  {
    id: "mcp-add",
    title: "Add MCP server",
    description: "Create a new local stdio or remote HTTP MCP server",
    section: "mcp",
    targetId: "mcp-add",
    scope: "environment",
    requiresEnvironment: true,
    terms: ["mcp", "add", "create", "new", "stdio", "http", "command", "args", "env", "url", "headers"],
  },

  // Saved Secrets Vault
  {
    id: "saved-secrets",
    title: "Saved secrets",
    description: "Encrypted server-local API keys, tokens, and environment secrets",
    section: "secrets",
    targetId: "saved-secrets",
    scope: "environment",
    requiresEnvironment: true,
    terms: ["secret", "secrets", "vault", "api key", "token", "password", "env", "encrypted", "credential"],
  },

  // Access & Sessions (Server)
  {
    id: "invite-generate",
    title: "Generate pairing invite",
    description: "Create a one-time pairing code for another device or peer",
    section: "access",
    targetId: "invite-generate",
    scope: "environment",
    requiresEnvironment: true,
    terms: ["pairing", "invite", "code", "pair", "machine", "device", "one-time"],
  },
  {
    id: "invite-label",
    title: "Invite label",
    description: "Optional label assigned to a newly paired device",
    section: "access",
    targetId: "invite-label",
    scope: "environment",
    requiresEnvironment: true,
    secondary: true,
    terms: ["invite", "label", "device", "name", "pairing"],
  },
  {
    id: "invite-ttl",
    title: "Invite TTL (seconds)",
    description: "Validity duration for newly generated pairing codes",
    section: "access",
    targetId: "invite-ttl",
    scope: "environment",
    requiresEnvironment: true,
    secondary: true,
    terms: ["invite", "ttl", "expires", "expiry", "seconds", "pairing"],
  },
  {
    id: "invite-max-mode",
    title: "Invite max runtime mode",
    description: "Permission ceiling granted to a newly paired client",
    section: "access",
    targetId: "invite-max-mode",
    scope: "environment",
    requiresEnvironment: true,
    secondary: true,
    terms: ["invite", "max", "permission", "runtime mode", "pairing"],
  },
  {
    id: "advertised-endpoints",
    title: "Advertised endpoints",
    description: "Discovered direct-IP, LAN, and Tailscale URLs for this server",
    section: "access",
    targetId: "advertised-endpoints",
    scope: "environment",
    requiresEnvironment: true,
    terms: ["endpoints", "lan", "tailscale", "magicdns", "loopback", "direct ip", "url", "copy"],
  },
  {
    id: "peer-client-pairing",
    title: "Let Full-access links help clients connect",
    description: "Allow a Full-access linked host to get a one-time pairing code for a person viewing this server's threads",
    section: "access",
    targetId: "peer-client-pairing",
    scope: "environment",
    serverField: "allowPeerClientPairing",
    requiresEnvironment: true,
    terms: ["peer", "link", "linked", "linked hosts", "hosts", "pairing", "connect", "one-time", "code", "access", "remote"],
  },
  {
    id: "authorized-sessions",
    title: "Authorized sessions",
    description: "Inspect and revoke active device sessions on this environment",
    section: "access",
    targetId: "authorized-sessions",
    scope: "environment",
    requiresEnvironment: true,
    terms: ["sessions", "authorized", "devices", "revoke", "token", "access"],
  },

  // Worker Presets
  {
    id: "worker-presets",
    title: "Worker presets",
    description: "Reusable Worker roles the Topic Lead can pick when delegating",
    section: "workers",
    targetId: "worker-presets",
    scope: "environment",
    requiresEnvironment: true,
    terms: ["worker", "preset", "role", "reviewer", "tester", "delegate", "subagent", "topic"],
  },

  // Scheduled Tasks
  {
    id: "scheduled-tasks",
    title: "Scheduled tasks",
    description: "Manage recurring cron and one-shot automated prompts",
    section: "scheduler",
    targetId: "scheduled-tasks",
    scope: "environment",
    requiresEnvironment: true,
    terms: ["scheduled", "tasks", "cron", "one-shot", "run now", "pause", "edit", "delete", "automation"],
  },
  {
    id: "scheduled-task-new",
    title: "New scheduled task",
    description: "Create a scheduled prompt with cron or ISO timestamp",
    section: "scheduler",
    targetId: "scheduled-task-new",
    scope: "environment",
    requiresEnvironment: true,
    terms: ["create", "new", "schedule", "task", "cron", "one-shot", "automation"],
  },
  {
    id: "scheduled-task-runtime-mode",
    title: "Task runtime mode",
    description: "Optional permission override that inherits server default when unset",
    section: "scheduler",
    targetId: "scheduled-task-runtime-mode",
    scope: "project-or-environment",
    requiresEnvironment: true,
    secondary: true,
    terms: ["task", "runtime mode", "override", "inherit", "server default", "permission"],
  },
  {
    id: "scheduled-task-workspace-mode",
    title: "Task workspace mode",
    description: "Optional workspace isolation override that inherits server default when unset",
    section: "scheduler",
    targetId: "scheduled-task-workspace-mode",
    scope: "project-or-environment",
    requiresEnvironment: true,
    secondary: true,
    terms: ["task", "workspace mode", "override", "inherit", "server default", "worktree", "shared"],
  },
  {
    id: "scheduled-task-prompt",
    title: "Task prompt",
    description: "Prompt text executed when the scheduled task triggers",
    section: "scheduler",
    targetId: "scheduled-task-prompt",
    scope: "environment",
    requiresEnvironment: true,
    secondary: true,
    terms: ["task", "prompt", "schedule", "message"],
  },

  // Storage
  {
    id: "storage-overview",
    title: "Storage & Disk Cleanup",
    description: "Inspect disk usage and clean up SQLite WAL, orphan attachments, temp files, and idle worktrees",
    section: "storage",
    targetId: "storage-overview",
    scope: "environment",
    requiresEnvironment: true,
    terms: ["storage", "disk", "cleanup", "wal", "vacuum", "attachments", "orphan", "worktree", "target", "cache", "space", "temp"],
  },

  // Usage
  {
    id: "usage-dashboard",
    title: "Usage & Cache Dashboard",
    description: "Global token consumption, prompt cache hit rates, daily activity, and estimated costs",
    section: "usage",
    targetId: "usage-dashboard",
    scope: "environment",
    requiresEnvironment: true,
    terms: ["usage", "tokens", "cache", "hit rate", "cost", "pricing", "spend", "billing", "models", "daily", "dashboard"],
  },

  // Keybindings (Device-local)
  {
    id: "keybindings-reference",
    title: "Keyboard shortcuts",
    description: "Record, change or reset workspace shortcuts and Vim mode on this device",
    section: "keybindings",
    targetId: "keybindings-reference",
    scope: "device",
    terms: [
      "keybindings",
      "shortcuts",
      "hotkey",
      "record",
      "conflict",
      "navigation",
      "command palette",
      "settings",
      "sidebar",
      "esc",
      "vim",
      "vim mode",
      "normal mode",
      "hjkl",
    ],
  },

  // Diagnostics (Device/Server)
  {
    id: "server-diagnostics",
    title: "Active server diagnostics",
    description: "Check the connection, verify the session and copy a redacted report",
    section: "diagnostics",
    targetId: "server-diagnostics",
    scope: "reference",
    requiresEnvironment: true,
    secondary: true,
    terms: ["diagnostics", "status", "connection", "protocol version", "server version", "host", "port", "check session", "retry connection", "credential", "redacted report"],
  },

  // Storage & Resources
  {
    id: "host-resources",
    title: "Host resources & pressure",
    description: "Monitor live CPU, memory, disk usage, load average and pressure warnings",
    section: "storage",
    targetId: "host-resources",
    scope: "reference",
    requiresEnvironment: true,
    secondary: true,
    terms: ["host", "resources", "telemetry", "cpu", "memory", "ram", "disk", "load", "pressure", "warning"],
  },
];

export interface SettingsSearchResult {
  readonly item: SettingsSearchItem;
  readonly rank: number;
}

export function normalizeSettingsSearchQuery(input: string): string {
  return input.trim().toLowerCase().replace(/\s+/g, " ");
}

function titleMatchRank(title: string, query: string, tokens: readonly string[]): number {
  if (title === query) return 5;
  if (title.startsWith(query)) return 4;
  if (title.includes(query)) return 3;
  return tokens.every((token) => title.includes(token)) ? 2 : 0;
}

export function filterAvailableSettingsSearchItems(
  items: readonly SettingsSearchItem[],
  availability: {
    readonly desktopUpdates: boolean;
    readonly localServer: boolean;
  },
): SettingsSearchItem[] {
  return items.filter((item) => {
    if (item.id === "desktop-updates" && !availability.desktopUpdates) return false;
    if (item.id === "local-server" && !availability.localServer) return false;
    return true;
  });
}

export function searchSettingsItems(
  query: string,
  items: readonly SettingsSearchItem[] = SETTINGS_SEARCH_ITEMS,
): SettingsSearchResult[] {
  const normalized = normalizeSettingsSearchQuery(query);
  if (normalized === "") return [];
  const tokens = normalized.split(" ");

  const ranked: Array<{ item: SettingsSearchItem; index: number; rank: number }> = [];
  for (let index = 0; index < items.length; index += 1) {
    const item = items[index]!;
    const title = normalizeSettingsSearchQuery(item.title);
    const sectionLabel = normalizeSettingsSearchQuery(SETTINGS_SECTION_LABELS[item.section]);
    const description = normalizeSettingsSearchQuery(item.description);
    const field = item.serverField ? normalizeSettingsSearchQuery(item.serverField) : "";
    const fields = [
      title,
      sectionLabel,
      description,
      field,
      ...item.terms.map((term) => normalizeSettingsSearchQuery(term)),
    ].filter((entry) => entry !== "");

    if (!tokens.every((token) => fields.some((entry) => entry.includes(token)))) {
      continue;
    }

    const rank = Math.max(
      titleMatchRank(title, normalized, tokens),
      fields.some((entry) => entry.includes(normalized)) ? 1 : 0,
    );
    ranked.push({ item, index, rank });
  }

  ranked.sort(
    (left, right) =>
      Number(left.item.secondary ?? false) - Number(right.item.secondary ?? false) ||
      right.rank - left.rank ||
      left.index - right.index,
  );

  return ranked.map(({ item, rank }) => ({ item, rank }));
}

export function nextSearchResultIndex(
  current: number,
  delta: number,
  count: number,
): number {
  if (count <= 0) return 0;
  return ((current + delta) % count + count) % count;
}

export function settingsScopeBadgeLabel(scope: SettingsFieldScope): string {
  switch (scope) {
    case "device":
      return "Device";
    case "environment":
      return "Environment";
    case "project":
      return "Project";
    case "project-or-environment":
      return "Override";
    case "reference":
      return "Reference";
  }
}

export function settingsScopeBadgeTone(
  scope: SettingsFieldScope,
): "neutral" | "info" | "accent" {
  switch (scope) {
    case "device":
      return "neutral";
    case "environment":
      return "info";
    case "project":
    case "project-or-environment":
      return "accent";
    case "reference":
      return "neutral";
  }
}

export interface InheritanceLayerEntry {
  readonly key: "project" | "environment" | "built-in";
  readonly label: string;
  readonly value: string;
  readonly set: boolean;
  readonly effective: boolean;
}

export interface ProjectModelOverrideEntry {
  readonly project: ProjectShell;
  readonly selection: ModelSelection;
  readonly modelLabel: string;
  readonly isArchived: boolean;
}

export interface ProjectModelInheritanceModel {
  readonly mode: "project" | "environment";
  readonly state: "overridden" | "inherited" | "has-overrides" | "default";
  readonly badgeLabel: string;
  readonly badgeTone: "neutral" | "accent";
  readonly effectiveLabel: string;
  readonly providerDefaultLabel: string;
  readonly layers: readonly InheritanceLayerEntry[];
  readonly overridingProjects: readonly ProjectModelOverrideEntry[];
}

export function resolveProviderDefaultModelLabel(
  providers: readonly ProviderInstanceDescriptor[],
): string {
  const ready = providers.find(
    (provider) => provider.enabled && provider.status.type === "ready" && provider.models.length > 0,
  );
  const candidate =
    ready ?? providers.find((provider) => provider.enabled && provider.models.length > 0);
  if (!candidate) return "Automatic (provider default)";
  const defaultModel =
    candidate.models.find((model) => model.isDefault) ?? candidate.models[0];
  if (!defaultModel) return "Automatic (provider default)";
  const label = defaultModel.label ?? defaultModel.id;
  return providers.length > 1
    ? `${label} · ${candidate.displayName}`
    : label;
}

function defaultFormatModelLabel(selection: ModelSelection): string {
  return `${selection.model} · ${selection.instanceId}`;
}

export function computeProjectModelInheritance(params: {
  projects: readonly ProjectShell[];
  scopedProject: ProjectShell | null;
  providers: readonly ProviderInstanceDescriptor[];
  environmentName: string;
  deviceSelection?: ModelSelection | null;
  providerFallbackLabel?: string;
  formatModelLabel?: (selection: ModelSelection) => string;
}): ProjectModelInheritanceModel {
  const format = params.formatModelLabel ?? defaultFormatModelLabel;
  const providerDefaultLabel = params.providerFallbackLabel ?? resolveProviderDefaultModelLabel(params.providers);

  if (params.scopedProject !== null) {
    const selection = params.scopedProject.defaultModelSelection;
    const overridden = selection !== null;
    const deviceLabel = !overridden && params.deviceSelection ? format(params.deviceSelection) : null;
    const effectiveLabel = overridden ? format(selection) : deviceLabel ?? providerDefaultLabel;
    return {
      mode: "project",
      state: overridden ? "overridden" : "inherited",
      badgeLabel: overridden ? "Overridden" : "Inherited",
      badgeTone: overridden ? "accent" : "neutral",
      effectiveLabel,
      providerDefaultLabel,
      layers: [
        {
          key: "project",
          label: `Project (${params.scopedProject.title})`,
          value: overridden ? format(selection) : "Inherits",
          set: overridden,
          effective: overridden,
        },
        {
          key: "environment",
          label: `Environment (${params.environmentName})`,
          value: "No env-wide override",
          set: false,
          effective: false,
        },
        {
          key: "built-in",
          label: deviceLabel ? "Last used on this device" : "Provider default",
          value: deviceLabel ?? providerDefaultLabel,
          set: true,
          effective: !overridden,
        },
      ],
      overridingProjects: [],
    };
  }

  const overridingProjects = params.projects
    .filter(
      (project): project is ProjectShell & { defaultModelSelection: ModelSelection } =>
        project.defaultModelSelection !== null,
    )
    .map((project) => ({
      project,
      selection: project.defaultModelSelection,
      modelLabel: format(project.defaultModelSelection),
      isArchived: project.archivedAt !== null,
    }))
    .sort((left, right) => {
      if (left.isArchived !== right.isArchived) return left.isArchived ? 1 : -1;
      const byTitle = left.project.title.localeCompare(right.project.title);
      return byTitle !== 0 ? byTitle : left.project.id.localeCompare(right.project.id);
    });

  const count = overridingProjects.length;
  return {
    mode: "environment",
    state: count > 0 ? "has-overrides" : "default",
    badgeLabel:
      count === 0 ? "Provider default" : `${count} ${count === 1 ? "override" : "overrides"}`,
    badgeTone: count > 0 ? "accent" : "neutral",
    effectiveLabel: providerDefaultLabel,
    providerDefaultLabel,
    layers: [
      {
        key: "environment",
        label: `Environment (${params.environmentName})`,
        value: "No env-wide override",
        set: false,
        effective: false,
      },
      {
        key: "built-in",
        label: "Provider default",
        value: providerDefaultLabel,
        set: true,
        effective: true,
      },
    ],
    overridingProjects,
  };
}

export function shouldApplyScopedModelResult(
  open: boolean,
  currentGen: number,
  currentEnvId: EnvironmentId | null,
  captured: {
    readonly gen: number;
    readonly envId: EnvironmentId;
  },
): boolean {
  return open && currentGen === captured.gen && currentEnvId === captured.envId;
}

export function projectResetScopeKey(envId: EnvironmentId, projectId: ProjectId): string {
  return `${envId}\u0000${projectId}`;
}

export function shouldClearSearchOnEscape(
  searchQuery: string,
  section: SettingsSection,
  projectEscapeGuard: boolean,
): boolean {
  if (section === "projects" && projectEscapeGuard) return false;
  return searchQuery.trim() !== "";
}
