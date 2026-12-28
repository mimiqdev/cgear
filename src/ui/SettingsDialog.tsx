import { NotificationOptions } from "./ThreadNotificationsControl";
import { createNotificationSettings, type NotificationSettings } from "./threadNotifications";
import type { InputRef, JSX, ViewRef } from "nsh";
import { cleanup, colorScheme, computed, effect, Scroll, setColorScheme, signal, Text, View } from "nsh";
import { isAvailable as isDesktopAvailable } from "nsh/desktop";
import { Button as BaseButton, Dialog, Input as BaseInput, NumberInput } from "nsh/base";
import {
  Alert,
  AlertDescription,
  Badge,
  Button,
  Card,
  CardAction,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
  Empty,
  EmptyContent,
  EmptyDescription,
  EmptyHeader,
  EmptyMedia,
  EmptyTitle,
  Field,
  FieldContent,
  FieldDescription,
  FieldLabel,
  Input,
  Select,
  Separator,
  Spinner,
  Switch,
  Tabs,
  TabsList,
  TabsTrigger,
  Textarea,
  toast,
  type IconName as ShadcnIconName,
} from "nsh-shadcn";

import type {
  AdvertisedEndpoint,
  AuthorizedSessionInfo,
  CreateInviteResponse,
  EnvironmentId,
  McpServerConfig,
  ProjectId,
  ProjectShell,
  ProviderInstanceDescriptor,
  ProviderStatus,
  RuntimeMode,
  ScheduledTaskRecord,
  ScheduledThreadStrategy,
  ServerSettings,
  WorkspaceMode,
} from "../contracts";
import {
  CommandRejectedError,
  desktopUpdater as defaultDesktopUpdater,
  type ClientRegistry,
  type DesktopUpdater,
  type LocalBackendManager,
  type ThemePreference,
} from "../runtime";
import { shouldReusePendingAttempt } from "./AddProjectDialog";
import {
  RUNTIME_MODES,
  connectionMeta,
  describeError,
  formatHostPort,
  modelLabelForSelection,
  resolvePiModelSelection,
  runtimeModeDescription,
  runtimeModeLabel,
  type StatusMeta,
  type Tone,
} from "./logic";
import { AppearanceSettings } from "./AppearanceSettings";
import {
  activeAppearanceTheme,
  beginThemePreview,
  completeThemeSave,
  createAppearanceState,
  failThemeSave,
  hasActiveThemePreview,
  markThemeSaving,
  revertThemePreview,
  shouldApplyThemeResult,
  shouldRevertThemeOnEscape,
  syncSavedTheme,
  themeModeLabel,
  type AppearanceDraftState,
  type AppearanceSaveKind,
} from "./appearanceSettingsLogic";
import { KeybindingsSettings } from "./KeybindingsSettings";
import { CompactSelect, UiBadge } from "./primitives";
import type { KeybindingsStore } from "./keybindings";
import type { VimModeStore } from "./vimMode";
import { copyTextToClipboard } from "./commandPaletteLogic";
import { ConnectionDiagnostics } from "./ConnectionDiagnostics";
import { HostResourcesCard } from "./HostResourcesCard";
import { ImportSessionsDialog } from "./ImportSessionsDialog";
import { LocalServerSettingsCard } from "./LocalServerSettingsCard";
import { DesktopUpdatesCard } from "./DesktopUpdatesCard";
import { McpSettingsPanel } from "./McpSettingsPanel";
import { ProjectProfilePanel } from "./ProjectProfilePanel";
import { SecretsSettingsPanel } from "./SecretsSettingsPanel";
import { WorkerPresetsPanel } from "./WorkerPresetsPanel";
import { StorageSettingsPanel } from "./StorageSettingsPanel";
import { UsagePanel } from "./UsagePanel";
import { UiIcon } from "./icons";
import type { IconName } from "./icons";
import {
  ALL_MACHINES_SCOPE_VALUE,
  MIXED_SETTING_LABEL,
  allMachinesSelectLabel,
  computeMixedSettingKeys,
  environmentAxisSelectValue,
  hasMixedSettingKey,
  initialSettingsScope,
  resolveEffectiveSettingsScope,
  scopeToStorageScope,
  storageScopeToSettingsScope,
  type SettingsScope,
  type SettingsScopeEnvironment,
} from "./settingsScopeLogic";
import {
  SETTINGS_SEARCH_ITEMS,
  SETTINGS_SECTION_LABELS,
  computeProjectModelInheritance,
  nextSearchResultIndex,
  projectResetScopeKey,
  searchSettingsItems,
  settingsScopeBadgeLabel,
  settingsScopeBadgeTone,
  shouldApplyScopedModelResult,
  shouldClearSearchOnEscape,
  type SettingsFieldScope,
  type SettingsSearchItem,
  type SettingsSection,
  type SettingsTargetId,
} from "./settingsSearch";

export interface SettingsDialogProps {
  keybindings?: KeybindingsStore;
  vimMode?: VimModeStore;
  registry: ClientRegistry;
  localBackendManager?: LocalBackendManager;
  updater?: DesktopUpdater;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onOpenPairing?: () => void;
  notifications?: NotificationSettings;
  initialTarget?: SettingsTargetId;
  initialSection?: string;
  initialProjectId?: ProjectId | null;
  onOpenAddProject?: () => void;
}

const VALID_SECTIONS: readonly SettingsSection[] = [
  "general",
  "projects",
  "providers",
  "mcp",
  "secrets",
  "workers",
  "environments",
  "scheduler",
  "storage",
  "usage",
  "diagnostics",
];

function resolveInitialSection(value: string | undefined): SettingsSection | null {
  if (value === undefined) return null;
  return (VALID_SECTIONS as readonly string[]).includes(value)
    ? (value as SettingsSection)
    : null;
}

type ScheduleKind = "cron" | "one-shot";

interface SectionNavItem {
  readonly id: SettingsSection;
  readonly label: string;
  readonly description: string;
  readonly icon: IconName;
}

interface SectionNavGroup {
  readonly id: string;
  readonly heading: string;
  readonly headingHidden?: boolean;
  readonly items: readonly SettingsSection[];
}

const SECTION_NAV: readonly SectionNavItem[] = [
  {
    id: "general",
    label: SETTINGS_SECTION_LABELS.general,
    description: "Theme & server defaults",
    icon: "slidersHorizontal",
  },
  {
    id: "projects",
    label: SETTINGS_SECTION_LABELS.projects,
    description: "Title, path & defaults",
    icon: "folder",
  },
  {
    id: "providers",
    label: SETTINGS_SECTION_LABELS.providers,
    description: "Models & binary paths",
    icon: "sparkles",
  },
  {
    id: "mcp",
    label: SETTINGS_SECTION_LABELS.mcp,
    description: "stdio & HTTP tools",
    icon: "server",
  },
  {
    id: "secrets",
    label: SETTINGS_SECTION_LABELS.secrets,
    description: "Encrypted vault",
    icon: "keyRound",
  },
  {
    id: "workers",
    label: SETTINGS_SECTION_LABELS.workers,
    description: "Reusable Worker roles",
    icon: "bot",
  },
  {
    id: "environments",
    label: SETTINGS_SECTION_LABELS.environments,
    description: "Invites & sessions",
    icon: "shield",
  },
  {
    id: "scheduler",
    label: SETTINGS_SECTION_LABELS.scheduler,
    description: "Cron & one-shot jobs",
    icon: "clock",
  },
  {
    id: "storage",
    label: SETTINGS_SECTION_LABELS.storage,
    description: "Disk usage & cleanup",
    icon: "archive",
  },
  {
    id: "usage",
    label: SETTINGS_SECTION_LABELS.usage,
    description: "Tokens, cache & cost",
    icon: "table",
  },
  {
    id: "diagnostics",
    label: SETTINGS_SECTION_LABELS.diagnostics,
    description: "Shortcuts & status",
    icon: "command",
  },
];

const NAV_GROUPS: readonly SectionNavGroup[] = [
  {
    id: "preferences",
    heading: "Preferences",
    headingHidden: true,
    items: ["general"],
  },
  {
    id: "agents",
    heading: "Agents",
    items: ["providers", "mcp", "secrets", "workers", "scheduler"],
  },
  {
    id: "code",
    heading: "Code",
    items: ["projects"],
  },
  {
    id: "connections",
    heading: "Connections",
    items: ["environments"],
  },
  {
    id: "system",
    heading: "More",
    headingHidden: true,
    items: ["storage", "usage", "diagnostics"],
  },
];

function navItemFor(id: SettingsSection): SectionNavItem {
  return SECTION_NAV.find((item) => item.id === id) ?? SECTION_NAV[0]!;
}

const ALL_PROJECTS_SCOPE_VALUE = "__all_projects__";

const THEME_ITEMS = [
  { value: "system", title: "Auto" },
  { value: "dark", title: "Dark" },
  { value: "light", title: "Light" },
];

const RUNTIME_MODE_ITEMS = RUNTIME_MODES.map((mode) => ({
  value: mode,
  title: runtimeModeLabel(mode),
}));

const WORKSPACE_MODES: readonly WorkspaceMode[] = ["shared", "worktree"];

const WORKSPACE_MODE_ITEMS = [
  { value: "shared", title: "Shared workspace" },
  { value: "worktree", title: "Isolated git worktree" },
];

const SCHEDULE_KIND_ITEMS = [
  { value: "cron", title: "Cron expression" },
  { value: "one-shot", title: "One-shot ISO" },
];

const AUTO_COMPACT_ITEMS = [
  { value: "off", title: "Off" },
  { value: "60000", title: "60k tokens" },
  { value: "100000", title: "100k tokens" },
  { value: "150000", title: "150k tokens" },
  { value: "200000", title: "200k tokens" },
];

function autoCompactValue(tokens: number | null): string {
  if (tokens === null || tokens <= 0) return "off";
  return String(tokens);
}

const AUTO_COMPACT_IDLE_ITEMS = [
  { value: "off", title: "Off" },
  { value: "5", title: "5 min" },
  { value: "15", title: "15 min" },
  { value: "30", title: "30 min" },
  { value: "60", title: "60 min" },
];

function autoCompactIdleValue(minutes: number | null): string {
  if (minutes === null || minutes <= 0) return "off";
  return String(minutes);
}

const SCHEDULED_THREAD_STRATEGY_ITEMS = [
  { value: "reuse", title: "Reuse thread" },
  { value: "new_thread", title: "New thread per run" },
];

function threadStrategyBadgeLabel(strategy: ScheduledThreadStrategy | undefined): string {
  return strategy === "new_thread" ? "New thread" : "Reuse thread";
}

const DEFAULT_OVERRIDE_VALUE = "__default__";

const OPTIONAL_RUNTIME_MODE_ITEMS = [
  { value: DEFAULT_OVERRIDE_VALUE, title: "Server default" },
  ...RUNTIME_MODE_ITEMS,
];

const OPTIONAL_WORKSPACE_MODE_ITEMS = [
  { value: DEFAULT_OVERRIDE_VALUE, title: "Server default" },
  ...WORKSPACE_MODE_ITEMS,
];

const DEFAULT_SETTINGS: ServerSettings = {
  defaultRuntimeMode: "approval-required",
  defaultWorkspaceMode: "shared",
  autoTitleEnabled: true,
  keepAwakeWhileAgentsWork: true,
  continueThreadsAfterServerUpdate: true,
  automaticGitFetchInterval: 30_000,
  piBin: null,
  codexBin: null,
  agyBin: null,
  agyGeminiDir: null,
  customInstructions: null,
  autoCompactThresholdTokens: null,
  autoCompactIdleMinutes: null,
};

function normalizeOptionalString(value: string): string | null {
  const trimmed = value.trim();
  return trimmed === "" ? null : trimmed;
}

function providerStatusMeta(status: ProviderStatus): StatusMeta {
  switch (status.type) {
    case "ready":
      return { label: "Ready", tone: "success" };
    case "starting":
      return { label: "Starting", tone: "info" };
    case "unavailable":
      return { label: "Unavailable", tone: "warning" };
    case "error":
      return { label: "Error", tone: "danger" };
  }
}

function providerStatusDetail(status: ProviderStatus): string | null {
  if (status.type === "unavailable") return status.reason;
  if (status.type === "error") return status.message;
  return null;
}

function formatTimestamp(iso: string | null | undefined): string {
  if (iso === undefined || iso === null || iso === "") return "—";
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso;
  return date.toLocaleString();
}

const SHADCN_INPUT_CLASS =
  "shrink h-9 w-full min-w-0 rounded-md border border-input bg-transparent px-3 py-1 text-sm shadow-xs transition outline-none placeholder:text-muted-foreground focus-visible:border-ring focus-visible:ring-[3px] focus-visible:ring-ring/50 disabled:opacity-50 dark:bg-input/30";

const SHADCN_TEXTAREA_CLASS =
  "w-full min-w-0 rounded-md border border-input bg-transparent px-3 py-2 text-sm shadow-xs transition outline-none placeholder:text-muted-foreground focus-visible:border-ring focus-visible:ring-[3px] focus-visible:ring-ring/50 disabled:opacity-50 dark:bg-input/30";

function badgeVariantForTone(tone: Tone): "default" | "secondary" | "destructive" | "outline" {
  switch (tone) {
    case "danger":
      return "destructive";
    case "accent":
      return "default";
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

function shadcnNavIcon(id: SettingsSection): ShadcnIconName {
  switch (id) {
    case "general":
      return "settings-2";
    case "projects":
      return "folder";
    case "providers":
      return "sparkles";
    case "mcp":
      return "terminal";
    case "secrets":
      return "lock";
    case "workers":
      return "workflow";
    case "environments":
      return "lock";
    case "scheduler":
      return "clock";
    case "storage":
      return "inbox";
    case "usage":
      return "chart-pie";
    case "diagnostics":
      return "command";
  }
}

function ToneAlert(props: {
  message: string | null | undefined;
  tone?: "error" | "warning" | "info" | "success";
  actionLabel?: string;
  onAction?: () => void;
}) {
  return (
    <If when={props.message}>
      {(message) => {
        const tone = props.tone ?? "error";
        const icon: ShadcnIconName =
          tone === "error"
            ? "octagon-x"
            : tone === "warning"
              ? "triangle-alert"
              : tone === "success"
                ? "circle-check"
                : "info";
        const cls =
          tone === "warning"
            ? "border-amber-500/35 bg-amber-500/10 text-amber-800 dark:border-amber-400/30 dark:text-amber-300"
            : tone === "success"
              ? "border-emerald-500/30 bg-emerald-500/10 text-emerald-800 dark:border-emerald-400/30 dark:text-emerald-300"
              : undefined;
        return (
          <Alert
            variant={tone === "error" ? "destructive" : "default"}
            icon={icon}
            class={cls}
          >
            <View class="flex-row items-center justify-between gap-3">
              <AlertDescription description={message()} class="flex-1" />
              <If when={props.actionLabel && props.onAction}>
                <Button
                  size="sm"
                  variant="outline"
                  label={props.actionLabel}
                  onPress={() => props.onAction?.()}
                />
              </If>
            </View>
          </Alert>
        );
      }}
    </If>
  );
}

interface SettingsFieldProps {
  label?: string;
  value: string;
  onChange: (value: string) => void;
  placeholder?: string;
  multiline?: boolean;
  minHeight?: number;
  hint?: string;
  mono?: boolean;
  testID?: string;
  onSubmit?: () => void;
  onInputRef?: (el: InputRef | null) => void;
}

function SettingsField(props: SettingsFieldProps) {
  return (
    <View class="gap-1.5 min-w-0">
      <If when={props.label}>
        {(label) => <FieldLabel label={label()} />}
      </If>
      <BaseInput
        ref={(el) => props.onInputRef?.(el)}
        testID={props.testID}
        value={props.value}
        onChange={({ value }) => props.onChange(value)}
        onSubmit={() => props.onSubmit?.()}
        placeholder={props.placeholder}
        multiline={props.multiline}
        submitBehavior={props.multiline ? "newline" : "submit"}
        autoCapitalize="none"
        autoCorrect={false}
        style={
          props.multiline
            ? { minHeight: props.minHeight ?? 84 }
            : undefined
        }
        class={`${props.multiline ? SHADCN_TEXTAREA_CLASS : SHADCN_INPUT_CLASS}${props.mono ? " font-mono" : ""}`}
      />
      <If when={props.hint}>
        {(hint) => <FieldDescription label={hint()} />}
      </If>
    </View>
  );
}

function SettingsSwitch(props: {
  checked: boolean;
  onChange: (checked: boolean) => void;
  accessibilityLabel: string;
  testID?: string;
}) {
  return (
    <Switch
      checked={props.checked}
      onCheckedChange={({ checked }) => props.onChange(checked)}
      accessibilityLabel={props.accessibilityLabel}
      testID={props.testID}
    />
  );
}

function SettingsShortInput(props: {
  value: string;
  onChange: (value: string) => void;
  placeholder: string;
  testID: string;
  width?: number;
  mono?: boolean;
  onInputRef?: (el: InputRef | null) => void;
}) {
  return (
    <View style={{ width: props.width ?? 248 }}>
      <BaseInput
        ref={(el) => props.onInputRef?.(el)}
        value={props.value}
        onChange={({ value }) => props.onChange(value)}
        placeholder={props.placeholder}
        autoCapitalize="none"
        autoCorrect={false}
        submitBehavior="submit"
        testID={props.testID}
        class={`${SHADCN_INPUT_CLASS}${props.mono ? " font-mono" : ""}`}
      />
    </View>
  );
}

interface SettingsGroupProps {
  label?: string;
  description?: string;
  action?: JSX.Element;
  children?: JSX.Element;
}

function SettingsGroup(props: SettingsGroupProps) {
  return (
    <Card class="gap-0 overflow-hidden pb-0">
      <If when={props.label}>
        {(label) => (
          <View>
            <CardHeader
              action={props.action ? <CardAction>{props.action}</CardAction> : undefined}
              class="pb-4"
            >
              <CardTitle title={label()} />
              <If when={props.description}>
                {(description) => <CardDescription description={description()} />}
              </If>
            </CardHeader>
            <Separator />
          </View>
        )}
      </If>
      {props.children}
    </Card>
  );
}

interface SettingsRowProps {
  title: string;
  description?: string;
  control?: JSX.Element;
  children?: JSX.Element;
  testID?: string;
  targetId?: SettingsTargetId;
  scope?: SettingsFieldScope;
  showScopeBadge?: boolean;
  mixed?: boolean;
  highlighted?: boolean;
  onTargetRef?: (id: SettingsTargetId, el: ViewRef | null) => void;
}

function SettingsRow(props: SettingsRowProps) {
  return (
    <View
      ref={(el) => {
        if (props.targetId) props.onTargetRef?.(props.targetId, el);
      }}
      testID={props.testID ?? (props.targetId ? `settings-row-${props.targetId}` : undefined)}
      class="gap-3 border-b border-border/60 px-6 py-4 last:border-b-0 transition-colors"
      classList={{
        "bg-accent/55 ring-2 ring-inset ring-ring": props.highlighted === true,
      }}
    >
      <Field orientation="horizontal">
        <FieldContent>
          <View class="flex-row flex-wrap items-center gap-2">
            <FieldLabel label={props.title} />
            <If when={props.showScopeBadge === true && props.scope !== undefined}>
              <Badge
                label={settingsScopeBadgeLabel(props.scope!)}
                variant={badgeVariantForTone(settingsScopeBadgeTone(props.scope!))}
                class={badgeToneClass(settingsScopeBadgeTone(props.scope!))}
              />
            </If>
            <If when={props.mixed === true}>
              <Badge
                label={MIXED_SETTING_LABEL}
                variant="outline"
                class={badgeToneClass("warning")}
                testID={props.targetId ? `settings-mixed-${props.targetId}` : undefined}
              />
            </If>
          </View>
          <If when={props.description}>
            {(description) => <FieldDescription label={description()} />}
          </If>
        </FieldContent>
        <If when={props.control !== undefined}>
          <View class="shrink-0 flex-row items-center gap-2">{props.control}</View>
        </If>
      </Field>
      {props.children}
    </View>
  );
}

function TargetAnchor(props: {
  id: SettingsTargetId;
  highlighted: boolean;
  onTargetRef: (id: SettingsTargetId, el: ViewRef | null) => void;
  children?: JSX.Element;
}) {
  return (
    <View
      ref={(el) => props.onTargetRef(props.id, el)}
      testID={`settings-target-${props.id}`}
      class="rounded-xl transition-colors"
      classList={{
        "ring-2 ring-ring": props.highlighted,
      }}
    >
      {props.children}
    </View>
  );
}

function SettingsScopeNotice(props: {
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
      <Select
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

function SettingsScopeBanner(props: {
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
      class="flex-row flex-wrap items-center justify-between gap-2 rounded-lg border border-border bg-muted/40 px-3.5 py-2.5"
    >
      <Text class="flex-1 min-w-0 text-xs text-muted-foreground">
        {isAllMachines
          ? props.section === "usage"
            ? `All machines selected (${props.allMachinesCount} connected). Usage currently displays ${props.environmentName}.`
            : props.mixedCount !== undefined && props.mixedCount > 0
              ? `All machines selected (${props.allMachinesCount} connected). Changes to server defaults apply to all connected machines. Theme stays local to this device.`
              : `Applying server defaults across ${props.allMachinesCount} connected machines. Theme is saved locally on this device.`
          : props.scopedProject !== null
            ? `Viewing “${props.scopedProject.title}” on ${props.environmentName}. Server settings apply to all projects. You can choose a default model for this project. Theme stays local to this device.`
            : props.section === "general"
              ? `Applying server defaults for All projects on ${props.environmentName}. Theme is saved locally on this device.`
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
          <Button
            size="sm"
            variant="outline"
            label="Project profile"
            onPress={props.onOpenProjectProfile}
            testID="settings-scope-open-project"
          />
          <Button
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

function SettingsSectionHeading(props: {
  title: string;
  description: string;
  actionLabel?: string;
  actionBusy?: boolean;
  actionDisabled?: boolean;
  onAction?: () => void;
  actionTestID?: string;
}) {
  return (
    <View class="flex-row items-start justify-between gap-3 px-0.5">
      <View class="flex-1 min-w-0 gap-1">
        <Text class="text-lg font-semibold tracking-tight text-foreground">{props.title}</Text>
        <Text class="text-sm text-muted-foreground">{props.description}</Text>
      </View>
      <If when={props.actionLabel && props.onAction}>
        <Button
          size="default"
          variant="outline"
          label={props.actionLabel}
          disabled={props.actionDisabled || props.actionBusy}
          leading={
            props.actionBusy ? (
              <UiIcon name="refresh" motion="spin" class="size-3.5 shrink-0 tint-foreground" />
            ) : undefined
          }
          onPress={() => props.onAction?.()}
          testID={props.actionTestID}
        />
      </If>
    </View>
  );
}

function NoServerNotice(props: { onOpenPairing?: () => void }) {
  return (
    <Card>
      <Empty>
        <EmptyHeader>
          <EmptyMedia variant="icon" icon="info" />
          <EmptyTitle title="No active server selected" />
          <EmptyDescription description="Pair or select a cgear-server environment to edit server settings, manage providers, configure MCP servers, and schedule tasks." />
        </EmptyHeader>
        <If when={props.onOpenPairing !== undefined}>
          <EmptyContent>
            <Button
              size="default"
              variant="default"
              label="Pair a server"
              onPress={() => props.onOpenPairing?.()}
              testID="settings-empty-pair"
            />
          </EmptyContent>
        </If>
      </Empty>
    </Card>
  );
}

export function SettingsDialog(props: SettingsDialogProps) {
  const section = signal<SettingsSection>("general");
  const importSessionsOpen = signal(false);
  const searchQuery = signal("");
  const activeResultIndex = signal(0);
  const highlightedTargetId = signal<SettingsTargetId | null>(null);
  const savedPill = signal(false);
  let savedPillTimer: ReturnType<typeof setTimeout> | null = null;
  let highlightTimer: ReturnType<typeof setTimeout> | null = null;
  let pendingJumpTimer: ReturnType<typeof setTimeout> | null = null;
  let searchInputRef: InputRef | undefined;
  let themeFocusHandle: { focus: () => void } | null = null;
  const targetRefs = new Map<SettingsTargetId, ViewRef>();
  const controlRefs = new Map<SettingsTargetId, { focus: () => void }>();
  const resultRefs = new Map<SettingsTargetId, ViewRef>();

  const registerTargetRef = (id: SettingsTargetId, el: ViewRef | null) => {
    if (el) targetRefs.set(id, el);
    else targetRefs.delete(id);
  };

  const registerControlRef = (
    id: SettingsTargetId,
    el: { focus: () => void } | null,
  ) => {
    if (el) controlRefs.set(id, el);
    else controlRefs.delete(id);
  };

  const clearJumpTimers = () => {
    if (highlightTimer !== null) {
      clearTimeout(highlightTimer);
      highlightTimer = null;
    }
    if (pendingJumpTimer !== null) {
      clearTimeout(pendingJumpTimer);
      pendingJumpTimer = null;
    }
  };

  effect(() => {
    cleanup(() => {
      if (savedPillTimer !== null) {
        clearTimeout(savedPillTimer);
        savedPillTimer = null;
      }
      clearJumpTimers();
      if (hasActiveThemePreview(appearanceState())) {
        setColorScheme(appearanceState().savedTheme);
      }
      themeFocusHandle = null;
      targetRefs.clear();
      controlRefs.clear();
      resultRefs.clear();
    });
  });

  const isSearching = computed(() => searchQuery().trim() !== "");
  const searchResults = computed(() => searchSettingsItems(searchQuery()));

  const navGroups = computed(() =>
    NAV_GROUPS.map((group) => ({
      ...group,
      entries: group.items.map((id) => navItemFor(id)),
    })),
  );

  const activeSectionItem = computed(() => navItemFor(section()));

  const activeEnvironmentId = computed(() => props.registry.activeEnvironmentId());
  const environments = computed(() => props.registry.environments());
  const scopeEnvironments = computed<SettingsScopeEnvironment[]>(() =>
    props.registry.allEnvironmentEntries().map((entry) => ({
      environmentId: entry.environmentId,
      displayName: entry.saved.displayName,
      connected: entry.store.connectionState() === "connected",
    })),
  );
  const connectedEnvironments = computed(() =>
    scopeEnvironments().filter((entry) => entry.connected === true),
  );
  const connectedEnvironmentCount = computed(() => connectedEnvironments().length);
  const connectedEnvKey = computed(() =>
    connectedEnvironments()
      .map((entry) => entry.environmentId)
      .sort()
      .join("\n"),
  );
  const requestedScope = signal<SettingsScope>({ kind: "all_machines" });
  const effectiveScope = computed(() =>
    resolveEffectiveSettingsScope(
      requestedScope(),
      section(),
      scopeEnvironments(),
      activeEnvironmentId(),
    ),
  );
  const isAllMachinesEffective = computed(
    () => effectiveScope().effectiveKind === "all_machines",
  );
  const settingsByEnv = signal<Record<string, ServerSettings | null>>({});
  const mixedSettingKeys = computed(() =>
    isAllMachinesEffective() ? computeMixedSettingKeys(settingsByEnv()) : [],
  );
  const activeEnvironment = computed(() => {
    const id = activeEnvironmentId();
    if (id === null) return null;
    return environments().find((entry) => entry.environmentId === id) ?? null;
  });
  const activeStore = computed(() => props.registry.activeStore());
  const appearanceState = signal<AppearanceDraftState>(
    createAppearanceState(props.registry.theme()),
  );
  const resolvedSystemScheme = signal<"light" | "dark">("light");
  const currentTheme = computed(() => activeAppearanceTheme(appearanceState()));

  effect(() => {
    const persisted = props.registry.theme();
    if (appearanceState().saving) return;
    appearanceState.update((state) => syncSavedTheme(state, persisted));
  });

  effect(() => {
    const active = activeAppearanceTheme(appearanceState());
    const current = colorScheme();
    if (active === "system" && (current === "light" || current === "dark")) {
      resolvedSystemScheme.set(current);
    }
  });
  const providers = computed(() => activeStore()?.providers() ?? []);
  const projects = computed(() => activeStore()?.projects() ?? []);
  const connectionState = computed(() => activeStore()?.connectionState() ?? "disconnected");
  const connectionStatus = computed(() => connectionMeta(connectionState()));

  // ServerSettings state (shared baseline so General & Providers saves never clobber each other).
  const settingsBase = signal<ServerSettings>(DEFAULT_SETTINGS);
  const settingsLoading = signal(false);
  const settingsError = signal<string | null>(null);

  const defaultRuntimeMode = signal<RuntimeMode>(DEFAULT_SETTINGS.defaultRuntimeMode);
  const defaultWorkspaceMode = signal<WorkspaceMode>(DEFAULT_SETTINGS.defaultWorkspaceMode);
  const fetchMs = signal(DEFAULT_SETTINGS.automaticGitFetchInterval);
  const fetchDraft = signal<number | null>(DEFAULT_SETTINGS.automaticGitFetchInterval / 1000);
  const autoTitleEnabled = signal<boolean>(DEFAULT_SETTINGS.autoTitleEnabled);
  const keepAwakeWhileAgentsWork = signal<boolean>(DEFAULT_SETTINGS.keepAwakeWhileAgentsWork);
  const continueThreadsAfterServerUpdate = signal<boolean>(
    DEFAULT_SETTINGS.continueThreadsAfterServerUpdate,
  );
  const autoCompactThresholdTokens = signal<number | null>(
    DEFAULT_SETTINGS.autoCompactThresholdTokens ?? null,
  );
  const autoCompactIdleMinutes = signal<number | null>(
    DEFAULT_SETTINGS.autoCompactIdleMinutes ?? null,
  );
  const customInstructions = signal("");
  const generalError = signal<string | null>(null);
  const generalSuccess = signal<string | null>(null);
  const instructionsSaving = signal(false);

  const piBin = signal("");
  const codexBin = signal("");
  const agyBin = signal("");
  const agyGeminiDir = signal("");
  const pathsSaving = signal(false);
  const pathsError = signal<string | null>(null);
  const pathsSuccess = signal<string | null>(null);

  // Projects scope (null = "All projects" scope / Choose a project view).
  const scopedProjectId = signal<ProjectId | null>(null);
  const dialogOpenGeneration = signal(0);
  let cancelKeyRecording: (() => boolean) | null = null;
  const notifications = props.notifications ?? createNotificationSettings();
  const projectEscapeGuard = signal(false);
  let projectEscapeRevert: (() => boolean) | null = null;
  const mcpEscapeGuard = signal(false);
  let mcpEscapeCancel: (() => boolean) | null = null;

  // Project default model inheritance & reset state (General section).
  const inheritanceExpanded = signal(false);
  const resettingModelKeys = signal<Record<string, boolean>>({});
  const modelInheritanceError = signal<string | null>(null);
  const modelInheritanceSuccess = signal<string | null>(null);
  const pendingModelReset = signal<{
    envId: EnvironmentId;
    projectId: ProjectId;
    projectTitle: string;
    commandId: string;
    error: unknown;
  } | null>(null);

  // Providers state.
  const providersRefreshingAll = signal(false);
  const refreshingProviderId = signal<string | null>(null);
  const providersError = signal<string | null>(null);
  const providersSuccess = signal<string | null>(null);

  // MCP servers state (list preloaded for nav count; editing/forms live in McpSettingsPanel).
  const mcpServers = signal<McpServerConfig[]>([]);
  const mcpLoading = signal(false);
  const mcpError = signal<string | null>(null);

  // Environments & Sessions state.
  const endpoints = signal<AdvertisedEndpoint[]>([]);
  const endpointsLoading = signal(false);
  const endpointsError = signal<string | null>(null);
  const copiedEndpointUrl = signal<string | null>(null);
  let endpointCopyTimer: ReturnType<typeof setTimeout> | null = null;
  const resetEndpointCopyStatus = () => {
    if (endpointCopyTimer !== null) {
      clearTimeout(endpointCopyTimer);
      endpointCopyTimer = null;
    }
    copiedEndpointUrl.set(null);
  };
  cleanup(resetEndpointCopyStatus);

  const sessions = signal<AuthorizedSessionInfo[]>([]);
  const sessionsLoading = signal(false);
  const sessionsError = signal<string | null>(null);
  const sessionsSuccess = signal<string | null>(null);
  const revokingSessionId = signal<string | null>(null);

  const inviteLabel = signal("");
  const inviteTtl = signal<number | null>(600);
  const inviteMaxMode = signal<RuntimeMode>("approval-required");
  const inviteBusy = signal(false);
  const inviteError = signal<string | null>(null);
  const generatedInvite = signal<CreateInviteResponse | null>(null);
  const inviteCopyStatus = signal<"idle" | "copied" | "failed">("idle");
  let inviteCopyTimer: ReturnType<typeof setTimeout> | null = null;
  const resetInviteCopyStatus = () => {
    if (inviteCopyTimer !== null) {
      clearTimeout(inviteCopyTimer);
      inviteCopyTimer = null;
    }
    inviteCopyStatus.set("idle");
  };
  cleanup(resetInviteCopyStatus);

  // Scheduled Tasks state.
  const scheduledTasks = signal<ScheduledTaskRecord[]>([]);
  const tasksLoading = signal(false);
  const tasksError = signal<string | null>(null);
  const tasksSuccess = signal<string | null>(null);
  const taskBusyId = signal<string | null>(null);
  const taskRunningId = signal<string | null>(null);
  const taskCreating = signal(false);
  const taskNewProjectId = signal<string | null>(null);
  const taskNewName = signal("");
  const taskNewScheduleKind = signal<ScheduleKind>("cron");
  const taskNewScheduleValue = signal("");
  const taskNewPrompt = signal("");
  const taskNewThreadStrategy = signal<ScheduledThreadStrategy>("reuse");
  const taskNewRuntimeMode = signal<RuntimeMode | null>(null);
  const taskNewWorkspaceMode = signal<WorkspaceMode | null>(null);

  const editingTaskId = signal<string | null>(null);
  const editTaskName = signal("");
  const editTaskScheduleKind = signal<ScheduleKind>("cron");
  const editTaskScheduleValue = signal("");
  const editTaskPrompt = signal("");
  const editTaskThreadStrategy = signal<ScheduledThreadStrategy>("reuse");
  const editTaskRuntimeMode = signal<RuntimeMode | null>(null);
  const editTaskWorkspaceMode = signal<WorkspaceMode | null>(null);
  const editTaskSaving = signal(false);

  let loadGeneration = 0;
  let allSettingsGeneration = 0;
  let lastLoadKey = "";
  let lastAllSettingsKey = "";
  let settingsWriteQueue: Promise<void> = Promise.resolve();
  let generalSaveSeq = 0;
  let instructionsSaveSeq = 0;
  let pathsSaveSeq = 0;
  let themeSeq = 0;

  const applySettingsToForm = (loaded: ServerSettings) => {
    settingsBase.set(loaded);
    defaultRuntimeMode.set(loaded.defaultRuntimeMode);
    defaultWorkspaceMode.set(loaded.defaultWorkspaceMode);
    autoTitleEnabled.set(loaded.autoTitleEnabled);
    keepAwakeWhileAgentsWork.set(loaded.keepAwakeWhileAgentsWork);
    continueThreadsAfterServerUpdate.set(loaded.continueThreadsAfterServerUpdate);
    fetchMs.set(loaded.automaticGitFetchInterval);
    fetchDraft.set(loaded.automaticGitFetchInterval / 1000);
    autoCompactThresholdTokens.set(loaded.autoCompactThresholdTokens ?? null);
    autoCompactIdleMinutes.set(loaded.autoCompactIdleMinutes ?? null);
    customInstructions.set(loaded.customInstructions ?? "");
    piBin.set(loaded.piBin ?? "");
    codexBin.set(loaded.codexBin ?? "");
    agyBin.set(loaded.agyBin ?? "");
    agyGeminiDir.set(loaded.agyGeminiDir ?? "");
  };

  const resetFeedback = () => {
    generalError.set(null);
    generalSuccess.set(null);
    pathsError.set(null);
    pathsSuccess.set(null);
    providersError.set(null);
    providersSuccess.set(null);
    mcpError.set(null);
    endpointsError.set(null);
    sessionsError.set(null);
    sessionsSuccess.set(null);
    inviteError.set(null);
    tasksError.set(null);
    tasksSuccess.set(null);
  };

  const loadSettings = async (envId: EnvironmentId, gen: number) => {
    settingsLoading.set(true);
    settingsError.set(null);
    try {
      const loaded = await props.registry.getServerSettings(envId);
      if (gen !== loadGeneration) return;
      applySettingsToForm(loaded);
      settingsByEnv.update((prev) => ({ ...prev, [envId]: loaded }));
    } catch (error) {
      if (gen !== loadGeneration) return;
      settingsError.set(describeError(error));
    } finally {
      if (gen === loadGeneration) settingsLoading.set(false);
    }
  };

  const loadAllConnectedSettings = async (envIds: readonly EnvironmentId[]) => {
    const gen = ++allSettingsGeneration;
    if (envIds.length === 0) return;
    const settled = await Promise.allSettled(
      envIds.map(async (id) => ({
        id,
        settings: await props.registry.getServerSettings(id),
      })),
    );
    if (gen !== allSettingsGeneration) return;
    settingsByEnv.update((prev) => {
      const next = { ...prev };
      for (let i = 0; i < settled.length; i++) {
        const result = settled[i]!;
        if (result.status === "fulfilled") {
          next[result.value.id] = result.value.settings;
        }
      }
      return next;
    });
  };

  const loadMcpServers = async (envId: EnvironmentId, gen: number) => {
    mcpLoading.set(true);
    mcpError.set(null);
    try {
      const items = await props.registry.listMcpServers(envId);
      if (gen !== loadGeneration) return;
      mcpServers.set(items);
    } catch (error) {
      if (gen !== loadGeneration) return;
      mcpError.set(describeError(error));
    } finally {
      if (gen === loadGeneration) mcpLoading.set(false);
    }
  };

  const loadEndpoints = async (envId: EnvironmentId, gen: number) => {
    endpointsLoading.set(true);
    endpointsError.set(null);
    try {
      const response = await props.registry.fetchAdvertisedEndpoints(envId);
      if (gen !== loadGeneration) return;
      endpoints.set(response.endpoints);
    } catch (error) {
      if (gen !== loadGeneration) return;
      endpointsError.set(describeError(error));
    } finally {
      if (gen === loadGeneration) endpointsLoading.set(false);
    }
  };

  const copyEndpointUrl = async (url: string) => {
    resetEndpointCopyStatus();
    try {
      const ok = await copyTextToClipboard(url);
      if (ok) {
        copiedEndpointUrl.set(url);
        toast.success("Endpoint URL copied");
      }
    } catch {
      copiedEndpointUrl.set(null);
    }
    endpointCopyTimer = setTimeout(() => {
      endpointCopyTimer = null;
      copiedEndpointUrl.set(null);
    }, 1800);
  };

  const loadSessions = async (envId: EnvironmentId, gen: number) => {
    sessionsLoading.set(true);
    sessionsError.set(null);
    try {
      const items = await props.registry.listAuthorizedSessions(envId);
      if (gen !== loadGeneration) return;
      sessions.set(items);
    } catch (error) {
      if (gen !== loadGeneration) return;
      sessionsError.set(describeError(error));
    } finally {
      if (gen === loadGeneration) sessionsLoading.set(false);
    }
  };

  const loadTasks = async (envId: EnvironmentId, gen: number) => {
    tasksLoading.set(true);
    tasksError.set(null);
    try {
      const items = await props.registry.listScheduledTasks(envId);
      if (gen !== loadGeneration) return;
      scheduledTasks.set(items);
    } catch (error) {
      if (gen !== loadGeneration) return;
      tasksError.set(describeError(error));
    } finally {
      if (gen === loadGeneration) tasksLoading.set(false);
    }
  };

  const loadAll = (envId: EnvironmentId) => {
    const gen = ++loadGeneration;
    resetFeedback();
    mcpServers.set([]);
    void loadSettings(envId, gen);
    void loadMcpServers(envId, gen);
    void loadEndpoints(envId, gen);
    void loadSessions(envId, gen);
    void loadTasks(envId, gen);
  };

  let wasDialogOpen = false;
  effect(() => {
    const open = props.open;
    const envId = activeEnvironmentId();
    const initialSec = props.initialSection;
    const initialProj = props.initialProjectId ?? null;
    if (!open) {
      wasDialogOpen = false;
      lastLoadKey = "";
      lastAllSettingsKey = "";
      allSettingsGeneration += 1;
      if (hasActiveThemePreview(appearanceState())) {
        const saved = appearanceState().savedTheme;
        appearanceState.update((state) => revertThemePreview(state));
        setColorScheme(saved);
      }
      searchQuery.set("");
      activeResultIndex.set(0);
      highlightedTargetId.set(null);
      clearJumpTimers();
      inheritanceExpanded.set(false);
      modelInheritanceError.set(null);
      modelInheritanceSuccess.set(null);
      pendingModelReset.set(null);
      editingTaskId.set(null);
      savedPill.set(false);
      if (savedPillTimer !== null) {
        clearTimeout(savedPillTimer);
        savedPillTimer = null;
      }
      return;
    }
    if (!wasDialogOpen) {
      wasDialogOpen = true;
      dialogOpenGeneration.update((n) => n + 1);
      const targetSection = resolveInitialSection(initialSec);
      if (targetSection !== null) {
        section.set(targetSection);
      }
      scopedProjectId.set(initialProj);
      requestedScope.set(
        initialSettingsScope({
          initialSection: targetSection ?? section(),
          initialProjectId: initialProj,
          activeEnvironmentId: envId,
          environments: scopeEnvironments(),
        }),
      );
    }
    const key = envId ?? "__none__";
    if (key === lastLoadKey) return;
    const isInitialOpenLoad = lastLoadKey === "";
    lastLoadKey = key;
    if (!isInitialOpenLoad && requestedScope().kind !== "all_machines" && envId !== null) {
      requestedScope.set({ kind: "machine", environmentId: envId });
    }
    generatedInvite.set(null);
    resetInviteCopyStatus();
    resetEndpointCopyStatus();
    editingTaskId.set(null);
    inheritanceExpanded.set(false);
    modelInheritanceError.set(null);
    modelInheritanceSuccess.set(null);
    pendingModelReset.set(null);
    if (envId === null) {
      loadGeneration += 1;
      resetFeedback();
      mcpServers.set([]);
      endpoints.set([]);
      sessions.set([]);
      scheduledTasks.set([]);
      scopedProjectId.set(null);
      return;
    }
    const defaultTaskProject =
      initialProj ?? props.registry.activeProjectId() ?? projects()[0]?.id ?? null;
    taskNewProjectId.set(defaultTaskProject);
    if (!isInitialOpenLoad) {
      // Environment changed while Settings stayed open: clear stale project scope.
      scopedProjectId.set(null);
    } else if (initialProj !== null) {
      scopedProjectId.set(initialProj);
    }
    loadAll(envId);
  });

  // Load settings across connected machines when viewing General in All machines scope.
  effect(() => {
    const open = props.open;
    const allMode = isAllMachinesEffective();
    const sec = section();
    const key = connectedEnvKey();
    if (!open || !allMode || sec !== "general" || key === "") return;
    if (key === lastAllSettingsKey) return;
    lastAllSettingsKey = key;
    const ids = connectedEnvironments().map((entry) => entry.environmentId);
    void loadAllConnectedSettings(ids);
  });

  // When scopedProjectId is null, stay unscoped ("Choose a project" view).
  const scopedProject = computed<ProjectShell | null>(() => {
    const id = scopedProjectId();
    if (id === null) return null;
    return projects().find((project) => project.id === id) ?? null;
  });

  const machineOnlyScopeItems = computed(() =>
    environments().map((env) => ({
      value: env.environmentId,
      title: env.displayName,
    })),
  );

  const environmentScopeItems = computed(() => {
    const items = machineOnlyScopeItems();
    if (effectiveScope().showAllMachinesOption) {
      return [
        {
          value: ALL_MACHINES_SCOPE_VALUE,
          title: allMachinesSelectLabel(connectedEnvironmentCount()),
        },
        ...items,
      ];
    }
    return items;
  });

  const projectScopeItems = computed(() => [
    { value: ALL_PROJECTS_SCOPE_VALUE, title: "All projects" },
    ...projects().map((project) => ({ value: project.id, title: project.title })),
  ]);

  const projectScopeLabel = computed(() => {
    const project = scopedProject();
    return project !== null ? project.title : "All projects";
  });

  const selectProjectScope = (projectId: ProjectId | null) => {
    scopedProjectId.set(projectId);
    modelInheritanceError.set(null);
    modelInheritanceSuccess.set(null);
    const envId = effectiveScope().environmentId;
    if (envId !== null && requestedScope().kind !== "all_machines") {
      requestedScope.set(
        projectId === null
          ? { kind: "machine", environmentId: envId }
          : { kind: "project", environmentId: envId, projectId },
      );
    }
  };

  const selectEnvironmentScope = (envId: EnvironmentId) => {
    requestedScope.set({ kind: "machine", environmentId: envId });
    props.registry.selectEnvironment(envId);
    scopedProjectId.set(null);
    modelInheritanceError.set(null);
    modelInheritanceSuccess.set(null);
  };

  const selectScopeFromAxis = (value: string) => {
    if (value === ALL_MACHINES_SCOPE_VALUE) {
      requestedScope.set({ kind: "all_machines" });
      scopedProjectId.set(null);
      modelInheritanceError.set(null);
      modelInheritanceSuccess.set(null);
      lastAllSettingsKey = "";
      return;
    }
    selectEnvironmentScope(value as EnvironmentId);
  };

  const clearSearch = (refocus: boolean) => {
    searchQuery.set("");
    activeResultIndex.set(0);
    if (refocus) {
      setTimeout(() => {
        try {
          searchInputRef?.focus();
        } catch {
          // Ignore focus failures on headless hosts.
        }
      }, 0);
    }
  };

  const jumpToSearchResult = (item: SettingsSearchItem) => {
    clearJumpTimers();
    if (section() !== item.section) {
      section.set(item.section);
    }
    highlightedTargetId.set(item.targetId);
    highlightTimer = setTimeout(() => {
      highlightTimer = null;
      if (highlightedTargetId() === item.targetId) {
        highlightedTargetId.set(null);
      }
    }, 3500);
    pendingJumpTimer = setTimeout(() => {
      pendingJumpTimer = null;
      const anchor = targetRefs.get(item.targetId);
      try {
        anchor?.reveal({ vertical: "center", animated: true });
      } catch {
        // Ignore reveal errors if node unmounted.
      }
      const focusTarget = controlRefs.get(item.targetId) ?? anchor;
      try {
        focusTarget?.focus();
      } catch {
        // Ignore focus errors on non-interactive hosts.
      }
    }, 0);
  };

  const modelInheritance = computed(() =>
    computeProjectModelInheritance({
      projects: projects(),
      scopedProject: scopedProject(),
      providers: providers(),
      environmentName: activeEnvironment()?.displayName ?? "active server",
      deviceSelection: activeEnvironmentId() && scopedProject()?.defaultModelSelection === null
        ? props.registry.getPreferredModelForProject(activeEnvironmentId()!, scopedProject()!.id)
        : null,
      providerFallbackLabel: providers().length
        ? modelLabelForSelection(activeStore(), resolvePiModelSelection(activeStore()))
        : undefined,
      formatModelLabel: (selection) => modelLabelForSelection(activeStore(), selection),
    }),
  );

  const openProjectInProjects = (projectId: ProjectId) => {
    selectProjectScope(projectId);
    section.set("projects");
  };

  const resetProjectDefaultModel = async (
    project: Pick<ProjectShell, "id" | "title">,
  ) => {
    const envId = activeEnvironmentId();
    if (envId === null) return;
    const key = projectResetScopeKey(envId, project.id);
    if (resettingModelKeys()[key]) return;

    const prev = pendingModelReset();
    const canReuse =
      prev !== null &&
      prev.envId === envId &&
      prev.projectId === project.id &&
      shouldReusePendingAttempt(prev.error);
    const commandId = canReuse ? prev.commandId : crypto.randomUUID();
    const captured = { gen: loadGeneration, envId };

    resettingModelKeys.update((map) => ({ ...map, [key]: true }));
    modelInheritanceError.set(null);
    modelInheritanceSuccess.set(null);

    try {
      const receipt = await props.registry.dispatchCommand(envId, {
        type: "projectUpdate",
        commandId,
        projectId: project.id,
        clearDefaultModel: true,
      });
      if (receipt.status !== "accepted") {
        throw new CommandRejectedError(null, receipt);
      }
      if (!shouldApplyScopedModelResult(props.open, loadGeneration, activeEnvironmentId(), captured)) {
        return;
      }
      pendingModelReset.set(null);
      const resetMsg = `Removed the default model override for “${project.title}”.`;
      modelInheritanceSuccess.set(resetMsg);
      flashSavedPill();
      toast.success(resetMsg);
    } catch (error) {
      if (!shouldApplyScopedModelResult(props.open, loadGeneration, activeEnvironmentId(), captured)) {
        return;
      }
      pendingModelReset.set({
        envId,
        projectId: project.id,
        projectTitle: project.title,
        commandId,
        error,
      });
      modelInheritanceError.set(
        `Could not reset default model for “${project.title}”: ${describeError(error)}`,
      );
    } finally {
      resettingModelKeys.update((map) => {
        if (!(key in map)) return map;
        const next = { ...map };
        delete next[key];
        return next;
      });
    }
  };

  // Ensure default project selection tracks available projects once loaded.
  effect(() => {
    const list = projects();
    const current = taskNewProjectId();
    if (current !== null && list.some((project) => project.id === current)) return;
    const fallback = props.registry.activeProjectId();
    if (fallback !== null && list.some((project) => project.id === fallback)) {
      taskNewProjectId.set(fallback);
    } else {
      taskNewProjectId.set(list[0]?.id ?? null);
    }
  });

  const projectItems = computed(() =>
    projects().map((project) => ({ value: project.id, title: project.title })),
  );

  const selectedProjectLabel = computed(() => {
    const id = taskNewProjectId();
    if (id === null) return "Select project";
    return projects().find((project) => project.id === id)?.title ?? id;
  });

  const projectTitleFor = (projectId: string): string => {
    return projects().find((project) => project.id === projectId)?.title ?? projectId;
  };

  const navBadgeFor = (id: SettingsSection): string | null => {
    if (activeEnvironmentId() === null) return null;
    switch (id) {
      case "projects":
        return projects().length > 0 ? String(projects().length) : null;
      case "providers":
        return providers().length > 0 ? String(providers().length) : null;
      case "mcp":
        return mcpServers().length > 0 ? String(mcpServers().length) : null;
      case "environments":
        return sessions().length > 0 ? String(sessions().length) : null;
      case "scheduler":
        return scheduledTasks().length > 0 ? String(scheduledTasks().length) : null;
      case "general":
      case "secrets":
      case "workers":
      case "storage":
      case "usage":
      case "diagnostics":
        return null;
    }
  };

  const openPairing = () => {
    props.onOpenChange(false);
    props.onOpenPairing?.();
  };

  // --- Handlers: General & Appearance --------------------------------------

  const clearSavedPill = () => {
    if (savedPillTimer !== null) {
      clearTimeout(savedPillTimer);
      savedPillTimer = null;
    }
    savedPill.set(false);
  };

  const flashSavedPill = () => {
    savedPill.set(true);
    if (savedPillTimer !== null) clearTimeout(savedPillTimer);
    savedPillTimer = setTimeout(() => {
      savedPill.set(false);
      savedPillTimer = null;
    }, 1600);
  };

  const enqueueSettingsWrite = (task: () => Promise<void>): void => {
    settingsWriteQueue = settingsWriteQueue.then(task, task);
  };

  const focusThemeTileIfGeneral = () => {
    if (section() !== "general") return;
    setTimeout(() => {
      themeFocusHandle?.focus();
    }, 0);
  };

  const previewTheme = (candidate: ThemePreference) => {
    const next = beginThemePreview(appearanceState(), candidate);
    appearanceState.set(next);
    setColorScheme(activeAppearanceTheme(next));
  };

  const revertPreviewTheme = () => {
    const next = revertThemePreview(appearanceState());
    appearanceState.set(next);
    setColorScheme(next.savedTheme);
    focusThemeTileIfGeneral();
  };

  const commitTheme = (theme: ThemePreference, kind: AppearanceSaveKind) => {
    const seq = ++themeSeq;
    const previousSaved = appearanceState().savedTheme;
    clearSavedPill();
    generalError.set(null);
    generalSuccess.set(null);
    appearanceState.update((state) => markThemeSaving(state));
    setColorScheme(theme);
    void props.registry
      .setTheme(theme)
      .then(() => {
        if (!shouldApplyThemeResult(themeSeq, seq)) return;
        appearanceState.update((state) => completeThemeSave(state, theme, kind));
        flashSavedPill();
        toast.success(`Theme updated to ${themeModeLabel(theme)}`);
        focusThemeTileIfGeneral();
      })
      .catch((error) => {
        if (!shouldApplyThemeResult(themeSeq, seq)) return;
        setColorScheme(previousSaved);
        appearanceState.update((state) =>
          failThemeSave(state, describeError(error), theme, kind),
        );
      });
  };

  const selectTheme = (theme: ThemePreference) => {
    commitTheme(theme, "apply");
  };

  const undoThemeChange = () => {
    const undo = appearanceState().undoTheme;
    if (undo === null) return;
    commitTheme(undo, "undo");
  };

  const resetThemeToAuto = () => {
    commitTheme("system", "reset");
  };

  const retryThemeSave = () => {
    const state = appearanceState();
    if (state.failedTheme === null || state.failedKind === null) return;
    commitTheme(state.failedTheme, state.failedKind);
  };

  const saveGeneralDefaults = (patch?: Partial<ServerSettings>) => {
    const allMode = isAllMachinesEffective();
    const envId = activeEnvironmentId();
    if (!allMode && envId === null) return;
    const gen = loadGeneration;
    const seq = ++generalSaveSeq;
    const sameEnvironment = () => gen === loadGeneration && envId === activeEnvironmentId();
    generalError.set(null);
    generalSuccess.set(null);
    clearSavedPill();
    enqueueSettingsWrite(async () => {
      if (seq !== generalSaveSeq) return;
      if (allMode && patch !== undefined) {
        const targets = connectedEnvironments().map((entry) => entry.environmentId);
        if (targets.length === 0) return;
        const mapSnapshot = settingsByEnv();
        const settled = await Promise.allSettled(
          targets.map(async (targetId) => {
            const baseline =
              mapSnapshot[targetId] ?? (await props.registry.getServerSettings(targetId));
            const saved = await props.registry.saveServerSettings(targetId, {
              ...baseline,
              ...patch,
            });
            return { targetId, saved };
          }),
        );
        const failures: string[] = [];
        settingsByEnv.update((prev) => {
          const next = { ...prev };
          for (let i = 0; i < settled.length; i++) {
            const result = settled[i]!;
            if (result.status === "fulfilled") {
              next[result.value.targetId] = result.value.saved;
              if (result.value.targetId === activeEnvironmentId()) {
                settingsBase.set(result.value.saved);
              }
            } else {
              failures.push(describeError(result.reason));
            }
          }
          return next;
        });
        if (seq === generalSaveSeq) {
          if (failures.length > 0) {
            generalError.set(
              `Saved on ${settled.length - failures.length}/${settled.length} machines. ${failures[0]}`,
            );
          } else {
            flashSavedPill();
            toast.success(`Settings saved on ${settled.length} connected machines`);
          }
        }
        return;
      }
      if (envId === null || !sameEnvironment()) return;
      try {
        const payload: ServerSettings = {
          ...settingsBase(),
          defaultRuntimeMode: defaultRuntimeMode(),
          defaultWorkspaceMode: defaultWorkspaceMode(),
          autoTitleEnabled: autoTitleEnabled(),
          keepAwakeWhileAgentsWork: keepAwakeWhileAgentsWork(),
          continueThreadsAfterServerUpdate: continueThreadsAfterServerUpdate(),
          automaticGitFetchInterval: fetchMs(),
          autoCompactThresholdTokens: autoCompactThresholdTokens(),
          autoCompactIdleMinutes: autoCompactIdleMinutes(),
        };
        const saved = await props.registry.saveServerSettings(envId, payload);
        if (!sameEnvironment()) return;
        settingsBase.set(saved);
        settingsByEnv.update((prev) => ({ ...prev, [envId]: saved }));
        if (seq === generalSaveSeq) {
          flashSavedPill();
          toast.success("Settings saved");
        }
      } catch (error) {
        if (seq === generalSaveSeq && sameEnvironment()) {
          const savedMs = settingsBase().automaticGitFetchInterval;
          if (fetchDraft() === fetchMs() / 1000) fetchDraft.set(savedMs / 1000);
          fetchMs.set(savedMs);
          generalError.set(describeError(error));
        }
      }
    });
  };

  const commitFetchInterval = (candidate?: number | null) => {
    if (settingsLoading() || activeEnvironmentId() !== lastLoadKey) return;
    const raw = candidate !== undefined ? candidate : fetchDraft();
    const seconds =
      raw !== null && Number.isFinite(raw) ? Math.max(0, Math.round(raw)) : fetchMs() / 1000;
    const ms = Number.isSafeInteger(seconds * 1000) ? seconds * 1000 : fetchMs();
    fetchDraft.set(ms / 1000);
    if (ms === fetchMs()) return;
    fetchMs.set(ms);
    saveGeneralDefaults({ automaticGitFetchInterval: ms });
  };

  const saveCustomInstructions = () => {
    const allMode = isAllMachinesEffective();
    const envId = activeEnvironmentId();
    if ((!allMode && envId === null) || instructionsSaving()) return;
    const seq = ++instructionsSaveSeq;
    instructionsSaving.set(true);
    generalError.set(null);
    generalSuccess.set(null);
    clearSavedPill();
    enqueueSettingsWrite(async () => {
      const normalized = normalizeOptionalString(customInstructions());
      try {
        if (allMode) {
          const targets = connectedEnvironments().map((entry) => entry.environmentId);
          const mapSnapshot = settingsByEnv();
          const settled = await Promise.allSettled(
            targets.map(async (targetId) => {
              const baseline =
                mapSnapshot[targetId] ?? (await props.registry.getServerSettings(targetId));
              const saved = await props.registry.saveServerSettings(targetId, {
                ...baseline,
                customInstructions: normalized,
              });
              return { targetId, saved };
            }),
          );
          const failures: string[] = [];
          settingsByEnv.update((prev) => {
            const next = { ...prev };
            for (const result of settled) {
              if (result.status === "fulfilled") {
                next[result.value.targetId] = result.value.saved;
                if (result.value.targetId === activeEnvironmentId()) {
                  settingsBase.set(result.value.saved);
                  customInstructions.set(result.value.saved.customInstructions ?? "");
                }
              } else {
                failures.push(describeError(result.reason));
              }
            }
            return next;
          });
          if (seq === instructionsSaveSeq) {
            if (failures.length > 0) {
              generalError.set(
                `Saved instructions on ${settled.length - failures.length}/${settled.length} machines. ${failures[0]}`,
              );
            } else {
              generalSuccess.set(`Custom instructions saved on ${settled.length} machines.`);
              flashSavedPill();
              toast.success("Custom instructions saved on all machines");
            }
          }
          return;
        }
        if (envId === null) return;
        const payload: ServerSettings = {
          ...settingsBase(),
          customInstructions: normalized,
        };
        const saved = await props.registry.saveServerSettings(envId, payload);
        settingsBase.set(saved);
        settingsByEnv.update((prev) => ({ ...prev, [envId]: saved }));
        customInstructions.set(saved.customInstructions ?? "");
        if (seq === instructionsSaveSeq) {
          generalSuccess.set("Custom instructions saved.");
          flashSavedPill();
          toast.success("Custom instructions saved");
        }
      } catch (error) {
        if (seq === instructionsSaveSeq) generalError.set(describeError(error));
      } finally {
        if (seq === instructionsSaveSeq) instructionsSaving.set(false);
      }
    });
  };

  // --- Handlers: Providers -------------------------------------------------

  const refreshAllProviders = async () => {
    const envId = activeEnvironmentId();
    if (envId === null || providersRefreshingAll()) return;
    providersRefreshingAll.set(true);
    providersError.set(null);
    providersSuccess.set(null);
    try {
      const list = await props.registry.refreshProviders(envId);
      const msg = `Refreshed ${list.length} ${list.length === 1 ? "provider" : "providers"}.`;
      providersSuccess.set(msg);
      toast.success(msg);
    } catch (error) {
      providersError.set(describeError(error));
    } finally {
      providersRefreshingAll.set(false);
    }
  };

  const refreshSingleProvider = async (provider: ProviderInstanceDescriptor) => {
    const envId = activeEnvironmentId();
    if (envId === null || refreshingProviderId() !== null) return;
    refreshingProviderId.set(provider.instanceId);
    providersError.set(null);
    providersSuccess.set(null);
    try {
      const updated = await props.registry.refreshProvider(envId, provider.instanceId);
      const count = updated.models.length;
      const msg = `Refreshed ${updated.displayName}: ${count} ${count === 1 ? "model" : "models"}.`;
      providersSuccess.set(msg);
      toast.success(msg);
    } catch (error) {
      providersError.set(describeError(error));
    } finally {
      refreshingProviderId.set(null);
    }
  };

  const saveProviderPaths = () => {
    const envId = activeEnvironmentId();
    if (envId === null || pathsSaving()) return;
    const seq = ++pathsSaveSeq;
    pathsSaving.set(true);
    pathsError.set(null);
    pathsSuccess.set(null);
    clearSavedPill();
    enqueueSettingsWrite(async () => {
      try {
        const payload: ServerSettings = {
          ...settingsBase(),
          piBin: normalizeOptionalString(piBin()),
          codexBin: normalizeOptionalString(codexBin()),
          agyBin: normalizeOptionalString(agyBin()),
          agyGeminiDir: normalizeOptionalString(agyGeminiDir()),
        };
        const saved = await props.registry.saveServerSettings(envId, payload);
        settingsBase.set(saved);
        piBin.set(saved.piBin ?? "");
        codexBin.set(saved.codexBin ?? "");
        agyBin.set(saved.agyBin ?? "");
        agyGeminiDir.set(saved.agyGeminiDir ?? "");
        if (seq === pathsSaveSeq) {
          pathsSuccess.set("Provider paths saved.");
          flashSavedPill();
          toast.success("Provider paths saved");
        }
      } catch (error) {
        if (seq === pathsSaveSeq) pathsError.set(describeError(error));
      } finally {
        if (seq === pathsSaveSeq) pathsSaving.set(false);
      }
    });
  };

  // --- Handlers: Environments & Sessions -----------------------------------

  const generateInvite = async () => {
    const envId = activeEnvironmentId();
    if (envId === null || inviteBusy()) return;
    const ttlNumber = inviteTtl();
    if (ttlNumber === null || !Number.isInteger(ttlNumber) || ttlNumber <= 0) {
      inviteError.set("TTL seconds must be a positive integer.");
      return;
    }
    const label = inviteLabel().trim();
    inviteBusy.set(true);
    inviteError.set(null);
    try {
      const invite = await props.registry.createPairingInvite(envId, {
        ...(label !== "" ? { label } : {}),
        ttlSecs: ttlNumber,
        maxRuntimeMode: inviteMaxMode(),
      });
      generatedInvite.set(invite);
      resetInviteCopyStatus();
      inviteLabel.set("");
    } catch (error) {
      inviteError.set(describeError(error));
    } finally {
      inviteBusy.set(false);
    }
  };

  const formatInvitePairingPayload = (invite: CreateInviteResponse): string | null => {
    const serverPublicKey = invite.serverPublicKey?.trim();
    if (!serverPublicKey) return null;
    return JSON.stringify({ code: invite.code, serverPublicKey });
  };

  const copyInvitePayload = async (payload: string) => {
    resetInviteCopyStatus();
    try {
      const ok = await copyTextToClipboard(payload);
      inviteCopyStatus.set(ok ? "copied" : "failed");
      if (ok) toast.success("Invite JSON payload copied");
      else toast.error("Failed to copy invite payload");
    } catch {
      inviteCopyStatus.set("failed");
      toast.error("Failed to copy invite payload");
    }
    inviteCopyTimer = setTimeout(() => {
      inviteCopyTimer = null;
      inviteCopyStatus.set("idle");
    }, 2000);
  };

  const revokeSession = async (session: AuthorizedSessionInfo) => {
    const envId = activeEnvironmentId();
    if (envId === null || revokingSessionId() !== null) return;
    revokingSessionId.set(session.sessionId);
    sessionsError.set(null);
    sessionsSuccess.set(null);
    try {
      await props.registry.revokeAuthorizedSession(envId, session.sessionId);
      const revokedAt = new Date().toISOString();
      sessions.update((list) =>
        list.map((entry) =>
          entry.sessionId === session.sessionId ? { ...entry, revokedAt } : entry,
        ),
      );
      const msg = `Revoked session "${session.label}".`;
      sessionsSuccess.set(msg);
      toast.success(msg);
    } catch (error) {
      sessionsError.set(describeError(error));
    } finally {
      revokingSessionId.set(null);
    }
  };

  // --- Handlers: Scheduled Tasks -------------------------------------------

  const toggleScheduledTask = async (task: ScheduledTaskRecord, enabled: boolean) => {
    const envId = activeEnvironmentId();
    if (envId === null || taskBusyId() !== null) return;
    taskBusyId.set(task.id);
    tasksError.set(null);
    tasksSuccess.set(null);
    try {
      const updated = await props.registry.updateScheduledTask(envId, task.id, { enabled });
      scheduledTasks.update((list) =>
        list.map((item) => (item.id === updated.id ? updated : item)),
      );
      const msg = `${updated.name} ${updated.enabled ? "enabled" : "paused"}.`;
      tasksSuccess.set(msg);
      toast.success(msg);
    } catch (error) {
      tasksError.set(describeError(error));
    } finally {
      taskBusyId.set(null);
    }
  };

  const runTaskNow = async (task: ScheduledTaskRecord) => {
    const envId = activeEnvironmentId();
    if (envId === null || taskRunningId() !== null) return;
    taskRunningId.set(task.id);
    tasksError.set(null);
    tasksSuccess.set(null);
    try {
      const response = await props.registry.runScheduledTaskNow(envId, task.id);
      scheduledTasks.update((list) =>
        list.map((item) => (item.id === response.task.id ? response.task : item)),
      );
      const msg = `Started "${task.name}" (thread ${response.threadId.slice(0, 8)}).`;
      tasksSuccess.set(msg);
      toast.success(msg);
    } catch (error) {
      tasksError.set(describeError(error));
    } finally {
      taskRunningId.set(null);
    }
  };

  const removeScheduledTask = async (task: ScheduledTaskRecord) => {
    const envId = activeEnvironmentId();
    if (envId === null || taskBusyId() !== null) return;
    taskBusyId.set(task.id);
    tasksError.set(null);
    tasksSuccess.set(null);
    try {
      await props.registry.deleteScheduledTask(envId, task.id);
      scheduledTasks.update((list) => list.filter((item) => item.id !== task.id));
      if (editingTaskId() === task.id) editingTaskId.set(null);
      const msg = `Deleted "${task.name}".`;
      tasksSuccess.set(msg);
      toast.success(msg);
    } catch (error) {
      tasksError.set(describeError(error));
    } finally {
      taskBusyId.set(null);
    }
  };

  const toggleEditTask = (task: ScheduledTaskRecord) => {
    tasksError.set(null);
    tasksSuccess.set(null);
    if (editingTaskId() === task.id) {
      editingTaskId.set(null);
      return;
    }
    const isOneShot =
      (task.cronExpression === null || task.cronExpression.trim() === "") &&
      task.runAt !== null &&
      task.runAt.trim() !== "";
    editTaskName.set(task.name);
    editTaskPrompt.set(task.prompt);
    editTaskScheduleKind.set(isOneShot ? "one-shot" : "cron");
    editTaskScheduleValue.set(isOneShot ? (task.runAt ?? "") : (task.cronExpression ?? ""));
    editTaskThreadStrategy.set(task.threadStrategy ?? "reuse");
    editTaskRuntimeMode.set(task.runtimeMode ?? null);
    editTaskWorkspaceMode.set(task.workspaceMode ?? null);
    editingTaskId.set(task.id);
  };

  const saveEditTask = async (task: ScheduledTaskRecord) => {
    const envId = activeEnvironmentId();
    if (envId === null || editTaskSaving()) return;
    const prompt = editTaskPrompt().trim();
    if (prompt === "") {
      tasksError.set("Prompt is required for a scheduled task.");
      return;
    }
    const scheduleValue = editTaskScheduleValue().trim();
    if (scheduleValue === "") {
      tasksError.set(
        editTaskScheduleKind() === "cron"
          ? "Cron expression is required (e.g. 0 9 * * *)."
          : "One-shot ISO timestamp is required (e.g. 2026-12-24T09:00:00Z).",
      );
      return;
    }
    const name = editTaskName().trim();
    editTaskSaving.set(true);
    tasksError.set(null);
    tasksSuccess.set(null);
    try {
      const updated = await props.registry.updateScheduledTask(envId, task.id, {
        ...(name !== "" ? { name } : {}),
        prompt,
        cronExpression: editTaskScheduleKind() === "cron" ? scheduleValue : null,
        runAt: editTaskScheduleKind() === "one-shot" ? scheduleValue : null,
        threadStrategy: editTaskThreadStrategy(),
        runtimeMode: editTaskRuntimeMode(),
        workspaceMode: editTaskWorkspaceMode(),
      });
      scheduledTasks.update((list) =>
        list.map((item) => (item.id === updated.id ? updated : item)),
      );
      editingTaskId.set(null);
      const msg = `Updated "${updated.name}".`;
      tasksSuccess.set(msg);
      toast.success(msg);
    } catch (error) {
      tasksError.set(describeError(error));
    } finally {
      editTaskSaving.set(false);
    }
  };

  const createTask = async () => {
    const envId = activeEnvironmentId();
    if (envId === null || taskCreating()) return;
    const prompt = taskNewPrompt().trim();
    if (prompt === "") {
      tasksError.set("Prompt is required for a scheduled task.");
      return;
    }
    const scheduleValue = taskNewScheduleValue().trim();
    if (scheduleValue === "") {
      tasksError.set(
        taskNewScheduleKind() === "cron"
          ? "Cron expression is required (e.g. 0 9 * * *)."
          : "One-shot ISO timestamp is required (e.g. 2026-12-24T09:00:00Z).",
      );
      return;
    }
    const name = taskNewName().trim();
    const projectId = taskNewProjectId();
    taskCreating.set(true);
    tasksError.set(null);
    tasksSuccess.set(null);
    try {
      const created = await props.registry.createScheduledTask(envId, {
        ...(name !== "" ? { name } : {}),
        ...(projectId !== null ? { projectId } : {}),
        prompt,
        cronExpression: taskNewScheduleKind() === "cron" ? scheduleValue : null,
        runAt: taskNewScheduleKind() === "one-shot" ? scheduleValue : null,
        enabled: true,
        threadStrategy: taskNewThreadStrategy(),
        ...(taskNewRuntimeMode() !== null ? { runtimeMode: taskNewRuntimeMode() } : {}),
        ...(taskNewWorkspaceMode() !== null ? { workspaceMode: taskNewWorkspaceMode() } : {}),
      });
      scheduledTasks.update((list) => [...list, created]);
      taskNewName.set("");
      taskNewScheduleValue.set("");
      taskNewPrompt.set("");
      taskNewThreadStrategy.set("reuse");
      taskNewRuntimeMode.set(null);
      taskNewWorkspaceMode.set(null);
      const msg = `Created "${created.name}".`;
      tasksSuccess.set(msg);
      toast.success(msg);
    } catch (error) {
      tasksError.set(describeError(error));
    } finally {
      taskCreating.set(false);
    }
  };

  return (
    <Dialog
      open={props.open}
      animation="fade"
      role="dialog"
      accessibilityLabel="Settings"
      testID="settings-dialog"
      onOpen={() => {
        const item = SETTINGS_SEARCH_ITEMS.find(entry => entry.targetId === props.initialTarget);
        if (item && section() === item.section) jumpToSearchResult(item);
      }}
      closeOnEscape={false}
      onCancel={() => {
        if (importSessionsOpen()) {
          importSessionsOpen.set(false);
          return;
        }
        if (cancelKeyRecording?.()) return;
        if (section() === "projects" && projectEscapeGuard() && projectEscapeRevert?.()) {
          return;
        }
        if (section() === "mcp" && mcpEscapeGuard() && mcpEscapeCancel?.()) {
          return;
        }
        const activeSectionGuard =
          projectEscapeGuard() || (section() === "mcp" && mcpEscapeGuard());
        if (shouldClearSearchOnEscape(searchQuery(), section(), activeSectionGuard)) {
          clearSearch(true);
          return;
        }
        if (
          shouldRevertThemeOnEscape(
            appearanceState(),
            searchQuery(),
            section(),
            activeSectionGuard,
          )
        ) {
          revertPreviewTheme();
          return;
        }
        props.onOpenChange(false);
      }}
      onOpenChange={({ open }) => props.onOpenChange(open)}
      backdropClass="bg-black/45"
      class="m-auto w-full max-w-5xl overflow-hidden rounded-2xl border border-border/80 bg-background text-foreground shadow-2xl"
    >
      <View class="flex-row" style={{ height: 680 }}>
        {/* Left SettingsSidebarNav */}
        <View
          class="shrink-0 border-r border-sidebar-border bg-sidebar"
          style={{ width: 256 }}
        >
          <View class="gap-3 p-3 pb-2">
            {/* Search bar */}
            <View class="h-8 shrink-0 flex-row items-center gap-2 rounded-md border border-border bg-background px-2.5 shadow-none focus-within:border-ring focus-within:ring-1 focus-within:ring-ring/35">
              <UiIcon name="search" class="size-4 shrink-0 tint-muted-foreground" />
              <BaseInput
                ref={(el) => {
                  searchInputRef = el ?? undefined;
                }}
                value={searchQuery()}
                onChange={({ value }) => {
                  searchQuery.set(value);
                  activeResultIndex.set(0);
                }}
                onSubmit={() => {
                  const results = searchResults();
                  const hit = results[activeResultIndex()] ?? results[0];
                  if (hit) jumpToSearchResult(hit.item);
                }}
                onKeyDown={(event) => {
                  if (event.isComposing) return;
                  const results = searchResults();
                  if (results.length === 0) return;
                  if (event.key === "ArrowDown" || event.key === "ArrowUp") {
                    const delta = event.key === "ArrowDown" ? 1 : -1;
                    const nextIdx = nextSearchResultIndex(
                      activeResultIndex(),
                      delta,
                      results.length,
                    );
                    activeResultIndex.set(nextIdx);
                    const nextItem = results[nextIdx]?.item;
                    if (nextItem) {
                      try {
                        resultRefs.get(nextItem.id)?.reveal({
                          vertical: "nearest",
                          animated: false,
                        });
                      } catch {
                        // Ignore reveal failures on headless hosts.
                      }
                    }
                  }
                }}
                placeholder="Search settings…"
                accessibilityLabel="Search settings"
                autoCapitalize="none"
                autoCorrect={false}
                submitBehavior="submit"
                testID="settings-search-input"
                class="flex-1 min-w-0 bg-transparent text-sm text-foreground placeholder:text-muted-foreground focus:outline-none"
              />
              <If when={searchQuery() !== ""}>
                <Button
                  size="icon-xs"
                  variant="ghost"
                  icon="x"
                  accessibilityLabel="Clear settings search"
                  onPress={() => clearSearch(true)}
                  testID="settings-search-clear"
                />
              </If>
            </View>

            {/* Settings Scope Switcher */}
            <View class="gap-2 px-1 pt-0.5">
              <If
                when={environments().length > 1}
                else={
                  <View class="flex-row items-center gap-2 py-0.5">
                    <UiIcon name="monitor" class="size-3.5 shrink-0 tint-muted-foreground" />
                    <Text class="flex-1 min-w-0 truncate text-xs font-medium text-foreground">
                      {activeEnvironment()?.displayName ?? "No environment"}
                    </Text>
                    <If when={activeEnvironment() !== null}>
                      <UiBadge
                        label={connectionStatus().label}
                        tone={connectionStatus().tone}
                      />
                    </If>
                  </View>
                }
              >
                <View class="gap-1">
                  <Text class="text-[10px] font-medium uppercase tracking-wider text-muted-foreground">
                    Environment
                  </Text>
                  <CompactSelect
                    items={environmentScopeItems()}
                    value={environmentAxisSelectValue(requestedScope(), effectiveScope())}
                    size="sm"
                    onValueChange={({ value }) => {
                      if (value !== null) {
                        selectScopeFromAxis(value);
                      }
                    }}
                    placeholder="Select environment"
                    accessibilityLabel="Environment scope"
                    testID="settings-scope-environment"
                    class="w-full"
                  />
                </View>
              </If>

              <If when={effectiveScope().environmentId !== null && !isAllMachinesEffective()}>
                <View class="gap-1">
                  <Text class="text-[10px] font-medium uppercase tracking-wider text-muted-foreground">
                    Project scope
                  </Text>
                  <CompactSelect
                    items={projectScopeItems()}
                    value={scopedProject()?.id ?? ALL_PROJECTS_SCOPE_VALUE}
                    size="sm"
                    onValueChange={({ value }) => {
                      if (value === null || value === ALL_PROJECTS_SCOPE_VALUE) {
                        selectProjectScope(null);
                      } else {
                        selectProjectScope(value as ProjectId);
                      }
                    }}
                    placeholder={projectScopeLabel()}
                    accessibilityLabel="Project scope"
                    testID="settings-scope-project"
                    class="w-full"
                  />
                </View>
              </If>
            </View>
            <Separator class="opacity-70" />
          </View>

          <Scroll class="flex-1 min-h-0" contentClass="gap-4 px-3 pb-3 pt-1">
            <If
              when={isSearching()}
              else={
                <Tabs
                  orientation="vertical"
                  value={section()}
                  onValueChange={({ value }) => section.set(value as SettingsSection)}
                  class="w-full flex-col gap-4"
                >
                  <View class="w-full flex-col gap-4">
                    <Each of={navGroups()} key={(group) => group.id}>
                      {(group) => (
                        <View class="w-full gap-1">
                          <If when={!group().headingHidden}>
                            <Text class="px-2 pb-0.5 text-[11px] font-medium text-muted-foreground/80">
                              {group().heading}
                            </Text>
                          </If>
                          <TabsList
                            variant="default"
                            accessibilityLabel={group().heading}
                            class="h-auto w-full flex-col items-stretch gap-0.5 bg-transparent p-0"
                          >
                            <Each of={group().entries} key={(item) => item.id}>
                              {(item) => (
                                <TabsTrigger
                                  value={item().id}
                                  label={item().label}
                                  icon={shadcnNavIcon(item().id)}
                                  testID={
                                    item().id === "projects"
                                      ? "settings-tab-projects"
                                      : `settings-nav-${item().id}`
                                  }
                                  class="h-8 w-full justify-start gap-2 rounded-md border-0 px-2.5 text-[13px] font-normal text-muted-foreground hover:bg-accent/60 hover:text-foreground selected:bg-accent selected:font-medium selected:text-foreground selected:shadow-none dark:selected:border-transparent dark:selected:bg-accent dark:selected:text-foreground"
                                >
                                  <If when={navBadgeFor(item().id)}>
                                    {(count) => (
                                      <Text class="ml-auto font-mono text-[11px] tabular-nums text-muted-foreground/75">
                                        {count()}
                                      </Text>
                                    )}
                                  </If>
                                </TabsTrigger>
                              )}
                            </Each>
                          </TabsList>
                        </View>
                      )}
                    </Each>
                  </View>
                </Tabs>
              }
            >
              <If
                when={searchResults().length > 0}
                else={
                  <Text
                    testID="settings-search-empty"
                    class="px-2 py-6 text-center text-sm text-muted-foreground"
                  >
                    No settings found
                  </Text>
                }
              >
                <View
                  testID="settings-search-results"
                  accessibilityLabel="Settings search results"
                  class="gap-0.5"
                >
                  <Each of={searchResults()} key={(entry) => entry.item.id}>
                    {(entry, index) => (
                      <View
                        ref={(el) => {
                          if (el) resultRefs.set(entry().item.id, el);
                          else resultRefs.delete(entry().item.id);
                        }}
                      >
                        <BaseButton
                          onPress={() => {
                            activeResultIndex.set(index());
                            jumpToSearchResult(entry().item);
                          }}
                          testID={`settings-search-result-${entry().item.id}`}
                          class="w-full rounded-md px-2.5 py-2 text-left transition hover:bg-accent/60 focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
                          classList={{
                            "bg-accent text-foreground": activeResultIndex() === index(),
                          }}
                        >
                          <View class="flex-row items-start gap-2">
                            <UiIcon
                              name={navItemFor(entry().item.section).icon}
                              class={`mt-0.5 size-3.5 shrink-0 ${
                                activeResultIndex() === index()
                                  ? "tint-foreground"
                                  : "tint-muted-foreground"
                              }`}
                            />
                            <View class="flex-1 min-w-0 gap-0.5">
                              <Text
                                class="truncate text-sm font-medium"
                                classList={{
                                  "text-foreground": activeResultIndex() === index(),
                                  "text-muted-foreground": activeResultIndex() !== index(),
                                }}
                              >
                                {entry().item.title}
                              </Text>
                              <Text class="truncate text-xs text-muted-foreground">
                                {`${SETTINGS_SECTION_LABELS[entry().item.section]} · ${settingsScopeBadgeLabel(entry().item.scope)}`}
                              </Text>
                            </View>
                          </View>
                        </BaseButton>
                      </View>
                    )}
                  </Each>
                </View>
              </If>
            </If>
          </Scroll>

          <If when={activeEnvironment() !== null}>
            <View class="shrink-0 border-t border-sidebar-border/80 px-3.5 py-2.5">
              <Text class="truncate font-mono text-xs text-muted-foreground">
                {formatHostPort(activeEnvironment()!)}
              </Text>
            </View>
          </If>
        </View>

        {/* Right content column: header + scrollable content */}
        <View class="flex-1 min-w-0 min-h-0 bg-background">
          <View class="h-14 shrink-0 border-b border-border px-6 flex-row items-center justify-between gap-3">
            {/* SettingsBreadcrumb */}
            <View class="flex-1 min-w-0 flex-row items-center gap-1.5">
              <Text class="shrink-0 text-sm text-muted-foreground">Settings</Text>
              <Text class="shrink-0 text-sm text-muted-foreground/60">/</Text>
              <If
                when={section() === "projects" && scopedProject() !== null}
                else={
                  <Text
                    class="truncate text-sm font-medium text-foreground"
                    testID="settings-breadcrumb-section"
                  >
                    {activeSectionItem().label}
                  </Text>
                }
              >
                <View class="flex-1 min-w-0 flex-row items-center gap-1.5">
                  <Button
                    size="sm"
                    variant="ghost"
                    label="Projects"
                    onPress={() => selectProjectScope(null)}
                    testID="settings-breadcrumb-projects"
                  />
                  <Text class="shrink-0 text-sm text-muted-foreground/60">/</Text>
                  <Text
                    class="flex-1 min-w-0 truncate text-sm font-medium text-foreground"
                    testID="settings-breadcrumb-project"
                  >
                    {scopedProject()?.title ?? ""}
                  </Text>
                </View>
              </If>
            </View>

            <View class="shrink-0 flex-row items-center gap-2">
              <If when={savedPill()}>
                <Badge
                  label="Saved"
                  variant="outline"
                  class="border-emerald-500/30 bg-emerald-500/10 text-emerald-700 dark:border-emerald-400/30 dark:text-emerald-300"
                  testID="settings-saved-pill"
                />
              </If>
              <Button
                size="icon-sm"
                variant="ghost"
                icon="x"
                accessibilityLabel="Close settings dialog"
                onPress={() => props.onOpenChange(false)}
                testID="settings-close"
              />
            </View>
          </View>

          <Scroll class="flex-1 min-w-0 min-h-0" contentClass="gap-5 p-6">
            <If when={effectiveScope().fallbackNotice !== null}>
              <SettingsScopeNotice
                message={effectiveScope().fallbackNotice!}
                items={machineOnlyScopeItems()}
                value={effectiveScope().environmentId}
                onSelectMachine={selectEnvironmentScope}
              />
            </If>
            <If
              when={
                effectiveScope().fallbackNotice === null &&
                activeEnvironmentId() !== null &&
                section() !== "projects" &&
                section() !== "diagnostics" &&
                section() !== "storage"
              }
            >
              <SettingsScopeBanner
                environmentName={activeEnvironment()?.displayName ?? "active server"}
                scopedProject={scopedProject()}
                section={section()}
                allMachinesCount={
                  isAllMachinesEffective() ? connectedEnvironmentCount() : undefined
                }
                mixedCount={isAllMachinesEffective() ? mixedSettingKeys().length : undefined}
                onOpenProjectProfile={() => {
                  const project = scopedProject();
                  if (project !== null) openProjectInProjects(project.id);
                }}
                onClearProjectScope={() => selectProjectScope(null)}
              />
            </If>

            {/* 1. General & Appearance */}
            <If when={section() === "general"}>
              <View class="gap-5">
                <SettingsSectionHeading
                  title="General & Appearance"
                  description="Choose your local interface theme and default orchestration behavior for the active server."
                />

                <SettingsGroup label="Appearance">
                  <SettingsRow
                    targetId="theme"
                    scope="device"
                    showScopeBadge
                    highlighted={highlightedTargetId() === "theme"}
                    onTargetRef={registerTargetRef}
                    title="Theme"
                    description="Preview a mode live before applying. Persisted on this device only."
                    control={
                      <Select
                        items={THEME_ITEMS}
                        value={currentTheme()}
                        onValueChange={({ value }) => {
                          if (value === "system" || value === "dark" || value === "light") {
                            selectTheme(value);
                          }
                        }}
                        accessibilityLabel="Theme"
                        testID="settings-theme"
                        class="w-[140px]"
                      />
                    }
                  >
                    <AppearanceSettings
                      state={appearanceState()}
                      systemScheme={resolvedSystemScheme()}
                      environmentName={activeEnvironment()?.displayName ?? null}
                      scopedProjectTitle={scopedProject()?.title ?? null}
                      onPreview={previewTheme}
                      onApply={(mode) => commitTheme(mode, "apply")}
                      onRevert={revertPreviewTheme}
                      onUndo={undoThemeChange}
                      onReset={resetThemeToAuto}
                      onRetry={retryThemeSave}
                      onRegisterFocusActive={(handle) => {
                        themeFocusHandle = handle;
                        registerControlRef("theme", handle);
                      }}
                    />
                  </SettingsRow>
                </SettingsGroup>

                <TargetAnchor
                  id="notifications"
                  highlighted={highlightedTargetId() === "notifications"}
                  onTargetRef={registerTargetRef}
                >
                  <View class="rounded-xl border border-border p-3">
                    <NotificationOptions
                      preferences={notifications.preferences()}
                      permissionState={notifications.permission()}
                      permissionMessage={notifications.message()}
                      onSelectMode={notifications.selectMode}
                      onToggleInApp={(inAppEnabled) => void notifications.update({ inAppEnabled })}
                      onToggleOnlyWhenNeeded={(onlyWhenNeeded) => void notifications.update({ onlyWhenNeeded })}
                    />
                  </View>
                </TargetAnchor>

                <If when={props.localBackendManager?.isSupported === true}>
                  <TargetAnchor
                    id="local-server"
                    highlighted={highlightedTargetId() === "local-server"}
                    onTargetRef={registerTargetRef}
                  >
                    <LocalServerSettingsCard manager={props.localBackendManager!} />
                  </TargetAnchor>
                </If>

                <If when={isDesktopAvailable || props.updater?.isSupported() === true}>
                  <TargetAnchor
                    id="desktop-updates"
                    highlighted={highlightedTargetId() === "desktop-updates"}
                    onTargetRef={registerTargetRef}
                  >
                    <SettingsGroup
                      label="Updates"
                      description="Check for new versions of the c-gear desktop app and manage update preferences."
                    >
                      <DesktopUpdatesCard updater={props.updater ?? defaultDesktopUpdater} />
                    </SettingsGroup>
                  </TargetAnchor>
                </If>

                <If
                  when={activeEnvironmentId() !== null}
                  else={<NoServerNotice onOpenPairing={props.onOpenPairing ? openPairing : undefined} />}
                >
                  <View class="gap-5">
                    <ToneAlert
                      message={settingsError()}
                      actionLabel="Retry"
                      onAction={() => {
                        const envId = activeEnvironmentId();
                        if (envId !== null) void loadSettings(envId, ++loadGeneration);
                      }}
                    />
                    <ToneAlert message={generalError()} />
                    <ToneAlert message={generalSuccess()} tone="success" />

                    <SettingsGroup
                      label="Server Defaults"
                      description={
                        settingsLoading()
                          ? "Loading defaults from the active server…"
                          : "Environment-wide defaults applied to newly created threads on this server."
                      }
                    >
                      <SettingsRow
                        targetId="default-runtime-mode"
                        scope="environment"
                        showScopeBadge={scopedProject() !== null}
                        mixed={hasMixedSettingKey(mixedSettingKeys(), "defaultRuntimeMode")}
                        highlighted={highlightedTargetId() === "default-runtime-mode"}
                        onTargetRef={registerTargetRef}
                        title="Default runtime mode"
                        description={runtimeModeDescription(defaultRuntimeMode())}
                        control={
                          <Select
                            items={RUNTIME_MODE_ITEMS}
                            value={defaultRuntimeMode()}
                            onValueChange={({ value }) => {
                              if (value !== null && RUNTIME_MODES.includes(value as RuntimeMode)) {
                                defaultRuntimeMode.set(value as RuntimeMode);
                                saveGeneralDefaults({ defaultRuntimeMode: value as RuntimeMode });
                              }
                            }}
                            accessibilityLabel="Default runtime mode"
                            testID="settings-default-runtime-mode"
                            class="w-[220px]"
                          />
                        }
                      />
                      <SettingsRow
                        targetId="default-workspace-mode"
                        scope="environment"
                        showScopeBadge={scopedProject() !== null}
                        mixed={hasMixedSettingKey(mixedSettingKeys(), "defaultWorkspaceMode")}
                        highlighted={highlightedTargetId() === "default-workspace-mode"}
                        onTargetRef={registerTargetRef}
                        title="Default workspace mode"
                        description="Choose whether threads share the checkout or create an isolated git worktree."
                        control={
                          <Select
                            items={WORKSPACE_MODE_ITEMS}
                            value={defaultWorkspaceMode()}
                            onValueChange={({ value }) => {
                              if (
                                value !== null &&
                                WORKSPACE_MODES.includes(value as WorkspaceMode)
                              ) {
                                defaultWorkspaceMode.set(value as WorkspaceMode);
                                saveGeneralDefaults({
                                  defaultWorkspaceMode: value as WorkspaceMode,
                                });
                              }
                            }}
                            accessibilityLabel="Default workspace mode"
                            testID="settings-default-workspace-mode"
                            class="w-[220px]"
                          />
                        }
                      />
                      <SettingsRow
                        targetId="auto-title"
                        scope="environment"
                        showScopeBadge={scopedProject() !== null}
                        mixed={hasMixedSettingKey(mixedSettingKeys(), "autoTitleEnabled")}
                        highlighted={highlightedTargetId() === "auto-title"}
                        onTargetRef={registerTargetRef}
                        title="Automatic thread titles"
                        description="Automatically generate concise titles for new threads."
                        control={
                          <SettingsSwitch
                            checked={autoTitleEnabled()}
                            onChange={(checked) => {
                              autoTitleEnabled.set(checked);
                              saveGeneralDefaults({ autoTitleEnabled: checked });
                            }}
                            accessibilityLabel="Auto title enabled"
                            testID="settings-auto-title"
                          />
                        }
                      />
                      <SettingsRow
                        targetId="keep-awake"
                        scope="environment"
                        showScopeBadge={scopedProject() !== null}
                        mixed={hasMixedSettingKey(
                          mixedSettingKeys(),
                          "keepAwakeWhileAgentsWork",
                        )}
                        highlighted={highlightedTargetId() === "keep-awake"}
                        onTargetRef={registerTargetRef}
                        title="Keep awake while agents work"
                        description="Stop the computer from going to sleep while agents are working, and let it sleep once they finish. Closing a laptop lid still puts it to sleep."
                        control={
                          <SettingsSwitch
                            checked={keepAwakeWhileAgentsWork()}
                            onChange={(checked) => {
                              keepAwakeWhileAgentsWork.set(checked);
                              saveGeneralDefaults({ keepAwakeWhileAgentsWork: checked });
                            }}
                            accessibilityLabel="Keep awake while agents work"
                            testID="settings-keep-awake"
                          />
                        }
                      />
                      <SettingsRow
                        targetId="continue-threads-after-restart"
                        scope="environment"
                        showScopeBadge={scopedProject() !== null}
                        mixed={hasMixedSettingKey(
                          mixedSettingKeys(),
                          "continueThreadsAfterServerUpdate",
                        )}
                        highlighted={highlightedTargetId() === "continue-threads-after-restart"}
                        onTargetRef={registerTargetRef}
                        title="Continue threads after server restart"
                        description="Automatically resume threads whose active turn was interrupted by a server restart."
                        control={
                          <SettingsSwitch
                            checked={continueThreadsAfterServerUpdate()}
                            onChange={(checked) => {
                              continueThreadsAfterServerUpdate.set(checked);
                              saveGeneralDefaults({ continueThreadsAfterServerUpdate: checked });
                            }}
                            accessibilityLabel="Continue threads after server restart"
                            testID="settings-continue-threads-after-restart"
                          />
                        }
                      />
                      <SettingsRow
                        targetId="git-fetch-interval"
                        scope="environment"
                        showScopeBadge={scopedProject() !== null}
                        mixed={hasMixedSettingKey(
                          mixedSettingKeys(),
                          "automaticGitFetchInterval",
                        )}
                        highlighted={highlightedTargetId() === "git-fetch-interval"}
                        onTargetRef={registerTargetRef}
                        title="Git fetch interval"
                        description="Refresh remote branches while Changes is open. Set to 0 to disable background fetch."
                        control={
                          <View class="flex-row items-center gap-2">
                            <NumberInput
                              ref={(el) => registerControlRef("git-fetch-interval", el)}
                              value={fetchDraft()}
                              min={0}
                              step={5}
                              testID="settings-fetch-seconds"
                              accessibilityLabel="Git fetch interval in seconds"
                              onChange={({ value }) => {
                                fetchDraft.set(value);
                                if (
                                  value !== null &&
                                  Number.isFinite(value) &&
                                  Number.isInteger(value) &&
                                  value >= 0
                                ) {
                                  commitFetchInterval(value);
                                }
                              }}
                              onSubmit={({ value }) => commitFetchInterval(value)}
                              onBlur={() => commitFetchInterval()}
                              class="h-9 w-36 flex-row items-center overflow-hidden rounded-md border border-input bg-background shadow-xs focus-within:border-ring focus-within:ring-[3px] focus-within:ring-ring/50 disabled:opacity-50"
                              inputClass="min-w-0 flex-1 bg-transparent px-2 text-center font-mono text-sm text-foreground placeholder:text-muted-foreground outline-none"
                              decrementButtonClass="h-full w-8 shrink-0 items-center justify-center border-r border-input hover:bg-accent active:bg-accent/80 disabled:opacity-35"
                              incrementButtonClass="h-full w-8 shrink-0 items-center justify-center border-l border-input hover:bg-accent active:bg-accent/80 disabled:opacity-35"
                              decrementButton={<Text class="text-sm font-medium leading-none text-foreground">−</Text>}
                              incrementButton={<UiIcon name="plus" class="size-3.5 tint-foreground" />}
                            />
                            <Text class="text-xs text-muted-foreground">seconds</Text>
                          </View>
                        }
                      />
                      <SettingsRow
                        targetId="auto-compact-threshold"
                        scope="environment"
                        showScopeBadge={scopedProject() !== null}
                        mixed={hasMixedSettingKey(
                          mixedSettingKeys(),
                          "autoCompactThresholdTokens",
                        )}
                        highlighted={highlightedTargetId() === "auto-compact-threshold"}
                        onTargetRef={registerTargetRef}
                        title="Auto-compact threshold"
                        description="Automatically compact idle threads once cumulative token usage crosses this threshold."
                        control={
                          <Select
                            items={AUTO_COMPACT_ITEMS}
                            value={autoCompactValue(autoCompactThresholdTokens())}
                            onValueChange={({ value }) => {
                              if (value === null) return;
                              if (value === "off") {
                                autoCompactThresholdTokens.set(null);
                                saveGeneralDefaults({ autoCompactThresholdTokens: null });
                                return;
                              }
                              const parsed = Number(value);
                              if (Number.isFinite(parsed) && parsed > 0) {
                                autoCompactThresholdTokens.set(parsed);
                                saveGeneralDefaults({ autoCompactThresholdTokens: parsed });
                              }
                            }}
                            accessibilityLabel="Auto-compact threshold"
                            testID="settings-auto-compact-threshold"
                            class="w-[168px]"
                          />
                        }
                      />
                      <SettingsRow
                        targetId="auto-compact-idle"
                        scope="environment"
                        showScopeBadge={scopedProject() !== null}
                        mixed={hasMixedSettingKey(mixedSettingKeys(), "autoCompactIdleMinutes")}
                        highlighted={highlightedTargetId() === "auto-compact-idle"}
                        onTargetRef={registerTargetRef}
                        title="Auto-compact idle window"
                        description="Wait this long after the latest completed turn before auto-compacting an idle thread."
                        control={
                          <Select
                            items={AUTO_COMPACT_IDLE_ITEMS}
                            value={autoCompactIdleValue(autoCompactIdleMinutes())}
                            onValueChange={({ value }) => {
                              if (value === null) return;
                              if (value === "off") {
                                autoCompactIdleMinutes.set(null);
                                saveGeneralDefaults({ autoCompactIdleMinutes: null });
                                return;
                              }
                              const parsed = Number(value);
                              if (Number.isFinite(parsed) && parsed > 0) {
                                autoCompactIdleMinutes.set(parsed);
                                saveGeneralDefaults({ autoCompactIdleMinutes: parsed });
                              }
                            }}
                            accessibilityLabel="Auto-compact idle window"
                            testID="settings-auto-compact-idle"
                            class="w-[168px]"
                          />
                        }
                      />
                    </SettingsGroup>

                    <SettingsGroup
                      label="Project Model Overrides"
                      description="New threads use the project model first, then the last model used for this project on this device, then the provider default."
                    >
                      <SettingsRow
                        targetId="project-default-model"
                        scope="project"
                        showScopeBadge
                        highlighted={highlightedTargetId() === "project-default-model"}
                        onTargetRef={registerTargetRef}
                        testID="settings-project-model-inheritance"
                        title={
                          scopedProject() !== null
                            ? `Default model (${scopedProject()!.title})`
                            : "Default model"
                        }
                        description={
                          scopedProject() !== null
                            ? `Effective: ${modelInheritance().effectiveLabel}`
                            : modelInheritance().overridingProjects.length > 0
                              ? `Provider default: ${modelInheritance().providerDefaultLabel} · ${modelInheritance().overridingProjects.length} ${modelInheritance().overridingProjects.length === 1 ? "project override" : "project overrides"}`
                              : `Provider default: ${modelInheritance().providerDefaultLabel}`
                        }
                        control={
                          <View class="flex-row items-center gap-2">
                            <Badge
                              label={modelInheritance().badgeLabel}
                              variant={badgeVariantForTone(modelInheritance().badgeTone)}
                              class={badgeToneClass(modelInheritance().badgeTone)}
                              testID="settings-project-model-badge"
                            />
                            <BaseButton
                              ref={(el) => registerControlRef("project-default-model", el)}
                              onPress={() => inheritanceExpanded.update((open) => !open)}
                              accessibilityLabel="Show default model inheritance details"
                              testID="settings-inheritance-toggle-default-model"
                              class="h-8 flex-row items-center gap-1 rounded-md border border-input bg-background px-3 text-xs font-medium text-foreground shadow-xs transition hover:bg-accent/80 focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
                            >
                              <Text class="text-xs font-medium">
                                {inheritanceExpanded() ? "Hide sources" : "Sources"}
                              </Text>
                            </BaseButton>
                            <If
                              when={
                                scopedProject() !== null &&
                                scopedProject()!.defaultModelSelection !== null
                              }
                            >
                              <Button
                                size="sm"
                                variant="ghost"
                                label={
                                  resettingModelKeys()[
                                    projectResetScopeKey(
                                      activeEnvironmentId()!,
                                      scopedProject()!.id,
                                    )
                                  ]
                                    ? "Resetting…"
                                    : "Reset to inherit"
                                }
                                disabled={
                                  resettingModelKeys()[
                                    projectResetScopeKey(
                                      activeEnvironmentId()!,
                                      scopedProject()!.id,
                                    )
                                  ] === true
                                }
                                leading={
                                  resettingModelKeys()[
                                    projectResetScopeKey(
                                      activeEnvironmentId()!,
                                      scopedProject()!.id,
                                    )
                                  ] === true ? (
                                    <Spinner class="size-3.5" />
                                  ) : undefined
                                }
                                onPress={() => {
                                  const project = scopedProject();
                                  if (project !== null) void resetProjectDefaultModel(project);
                                }}
                                testID="settings-project-model-reset"
                              />
                            </If>
                            <If when={scopedProject() !== null}>
                              <Button
                                size="sm"
                                variant="outline"
                                label="Open in Projects"
                                onPress={() => {
                                  const project = scopedProject();
                                  if (project !== null) openProjectInProjects(project.id);
                                }}
                                testID="settings-project-model-open-projects"
                              />
                            </If>
                          </View>
                        }
                      >
                        <If when={modelInheritanceError() !== null || modelInheritanceSuccess() !== null}>
                          <View class="gap-2">
                            <ToneAlert
                              message={modelInheritanceError()}
                              actionLabel={
                                pendingModelReset() !== null &&
                                pendingModelReset()!.envId === activeEnvironmentId()
                                  ? "Retry"
                                  : undefined
                              }
                              onAction={() => {
                                const prev = pendingModelReset();
                                if (prev !== null) {
                                  void resetProjectDefaultModel({
                                    id: prev.projectId,
                                    title: prev.projectTitle,
                                  });
                                }
                              }}
                            />
                            <ToneAlert message={modelInheritanceSuccess()} tone="success" />
                          </View>
                        </If>

                        <If when={inheritanceExpanded()}>
                          <View
                            testID="settings-inheritance-panel-default-model"
                            class="gap-2.5 rounded-lg border border-border bg-muted/30 p-3.5"
                          >
                            <View class="gap-1">
                              <Each of={modelInheritance().layers} key={(layer) => layer.key}>
                                {(layer) => (
                                  <View
                                    class="flex-row items-center justify-between gap-3 rounded-md px-2.5 py-1.5"
                                    classList={{
                                      "bg-accent/70": layer().effective,
                                    }}
                                  >
                                    <Text
                                      class="min-w-0 truncate text-xs"
                                      classList={{
                                        "font-medium text-foreground": layer().effective,
                                        "text-muted-foreground": !layer().effective,
                                      }}
                                    >
                                      {layer().label}
                                    </Text>
                                    <View class="shrink-0 flex-row items-center gap-2">
                                      <Text
                                        class="text-xs font-mono"
                                        classList={{
                                          "font-medium text-foreground": layer().effective,
                                          "text-muted-foreground": !layer().effective,
                                        }}
                                      >
                                        {layer().value}
                                      </Text>
                                      <If when={layer().effective}>
                                        <Badge
                                          label="Active"
                                          variant="outline"
                                          class="border-emerald-500/30 bg-emerald-500/10 text-emerald-700 dark:border-emerald-400/30 dark:text-emerald-300"
                                        />
                                      </If>
                                    </View>
                                  </View>
                                )}
                              </Each>
                            </View>

                            <If when={modelInheritance().mode === "environment"}>
                              <Separator />
                              <View class="gap-1.5">
                                <Text class="px-2 text-xs font-medium text-muted-foreground">
                                  Overridden by
                                </Text>
                                <If
                                  when={modelInheritance().overridingProjects.length > 0}
                                  else={
                                    <Text class="px-2 text-xs text-muted-foreground">
                                      No projects override the default model on this environment.
                                    </Text>
                                  }
                                >
                                  <Each
                                    of={modelInheritance().overridingProjects}
                                    key={(entry) => entry.project.id}
                                  >
                                    {(entry) => (
                                      <View
                                        testID={`settings-override-row-${entry().project.id}`}
                                        class="flex-row items-center justify-between gap-2 rounded-md px-2 py-1"
                                      >
                                        <View class="flex-1 min-w-0 flex-row items-center gap-2">
                                          <Button
                                            size="xs"
                                            variant="link"
                                            label={entry().project.title}
                                            onPress={() => openProjectInProjects(entry().project.id)}
                                            testID={`settings-override-open-${entry().project.id}`}
                                            class="px-0"
                                          />
                                          <If when={entry().isArchived}>
                                            <Badge label="Archived" variant="secondary" />
                                          </If>
                                          <Text class="truncate font-mono text-xs text-muted-foreground">
                                            {entry().modelLabel}
                                          </Text>
                                        </View>
                                        <Button
                                          size="sm"
                                          variant="ghost"
                                          label={
                                            resettingModelKeys()[
                                              projectResetScopeKey(
                                                activeEnvironmentId()!,
                                                entry().project.id,
                                              )
                                            ]
                                              ? "Resetting…"
                                              : "Reset"
                                          }
                                          disabled={
                                            resettingModelKeys()[
                                              projectResetScopeKey(
                                                activeEnvironmentId()!,
                                                entry().project.id,
                                              )
                                            ] === true
                                          }
                                          onPress={() => void resetProjectDefaultModel(entry().project)}
                                          testID={`settings-override-reset-${entry().project.id}`}
                                        />
                                      </View>
                                    )}
                                  </Each>
                                </If>
                              </View>
                            </If>
                          </View>
                        </If>
                      </SettingsRow>
                    </SettingsGroup>

                    <SettingsGroup label="Custom Instructions">
                      <SettingsRow
                        targetId="custom-instructions"
                        scope="environment"
                        showScopeBadge={scopedProject() !== null}
                        mixed={hasMixedSettingKey(mixedSettingKeys(), "customInstructions")}
                        highlighted={highlightedTargetId() === "custom-instructions"}
                        onTargetRef={registerTargetRef}
                        title="Custom instructions"
                        description="Optional instructions prepended to agent sessions on this server."
                      >
                        <View class="gap-3">
                          <SettingsField
                            onInputRef={(el) => registerControlRef("custom-instructions", el)}
                            value={customInstructions()}
                            onChange={customInstructions.set}
                            placeholder="Optional instructions prepended to agent sessions on this server…"
                            multiline
                            minHeight={104}
                            testID="settings-custom-instructions"
                          />
                          <View class="flex-row items-center justify-end gap-2">
                            <Button
                              variant="default"
                              size="default"
                              label={instructionsSaving() ? "Saving…" : "Save instructions"}
                              disabled={instructionsSaving() || settingsLoading()}
                              leading={instructionsSaving() ? <Spinner class="size-3.5" /> : undefined}
                              onPress={() => void saveCustomInstructions()}
                              testID="settings-save-instructions"
                            />
                          </View>
                        </View>
                      </SettingsRow>
                    </SettingsGroup>

                    <SettingsGroup label="Session Import">
                      <SettingsRow
                        targetId="import-cli-sessions"
                        scope="environment"
                        showScopeBadge={scopedProject() !== null}
                        highlighted={highlightedTargetId() === "import-cli-sessions"}
                        onTargetRef={registerTargetRef}
                        title="Import CLI agent sessions"
                        description="Read-only scan of local Codex, Claude Code, and Antigravity transcripts."
                      >
                        <View class="flex-row items-center justify-end">
                          <Button
                            variant="outline"
                            size="default"
                            label="Import CLI sessions…"
                            disabled={activeEnvironmentId() === null}
                            onPress={() => importSessionsOpen.set(true)}
                            testID="settings-open-import-sessions"
                          />
                        </View>
                      </SettingsRow>
                    </SettingsGroup>
                  </View>
                </If>
              </View>
            </If>

            {/* 2. Projects (dedicated ProjectProfilePanel) */}
            <If when={section() === "projects"}>
              <TargetAnchor
                id="projects-list"
                highlighted={highlightedTargetId() === "projects-list"}
                onTargetRef={registerTargetRef}
              >
                <ProjectProfilePanel
                  registry={props.registry}
                  open={props.open}
                  openGeneration={dialogOpenGeneration()}
                  environmentId={activeEnvironmentId()}
                  environmentName={activeEnvironment()?.displayName ?? "active server"}
                  scopedProjectId={scopedProjectId()}
                  onSelectProjectScope={selectProjectScope}
                  onOpenAddProject={props.onOpenAddProject}
                  onCloseDialog={() => props.onOpenChange(false)}
                  onFlashSavedPill={(envId) => {
                    if (props.open && activeEnvironmentId() === envId) {
                      flashSavedPill();
                    }
                  }}
                  onOpenPairing={props.onOpenPairing ? openPairing : undefined}
                  onDirtyEscapeGuardChange={(active) => projectEscapeGuard.set(active)}
                  registerEscapeRevert={(fn) => {
                    projectEscapeRevert = fn;
                  }}
                />
              </TargetAnchor>
            </If>

            {/* 3. Providers */}
            <If when={section() === "providers"}>
              <View class="gap-5">
                <SettingsSectionHeading
                  title="Providers"
                  description="Inspect registered agent drivers, refresh discovered models, and configure binary paths."
                  actionLabel={providersRefreshingAll() ? "Refreshing…" : "Refresh all"}
                  actionBusy={providersRefreshingAll()}
                  actionDisabled={providersRefreshingAll() || activeEnvironmentId() === null}
                  onAction={() => void refreshAllProviders()}
                  actionTestID="settings-providers-refresh-all"
                />

                <If
                  when={activeEnvironmentId() !== null}
                  else={<NoServerNotice onOpenPairing={props.onOpenPairing ? openPairing : undefined} />}
                >
                  <View class="gap-5">
                    <ToneAlert message={providersError()} />
                    <ToneAlert message={providersSuccess()} tone="success" />

                    <TargetAnchor
                      id="providers-registered"
                      highlighted={highlightedTargetId() === "providers-registered"}
                      onTargetRef={registerTargetRef}
                    >
                      <SettingsGroup
                        label={`Registered Providers (${providers().length})`}
                        description="Pi, Codex, and Antigravity instances reported by the active server."
                      >
                        <If
                          when={providers().length > 0}
                          else={
                            <CardContent class="py-6">
                              <Text class="text-sm text-muted-foreground">
                                No providers reported yet. Try refreshing the provider list.
                              </Text>
                            </CardContent>
                          }
                        >
                          <Each of={providers()} key={(provider) => provider.instanceId}>
                            {(provider, index) => (
                              <View>
                                <If when={index() > 0}>
                                  <Separator />
                                </If>
                                <View class="flex-row items-center justify-between gap-4 px-6 py-4">
                                  <View class="flex-1 min-w-0 gap-1">
                                    <View class="flex-row flex-wrap items-center gap-2">
                                      <Text class="text-sm font-medium text-foreground truncate">
                                        {provider().displayName}
                                      </Text>
                                      <Text class="font-mono text-xs text-muted-foreground">
                                        {provider().driver}
                                      </Text>
                                      <UiBadge
                                        label={providerStatusMeta(provider().status).label}
                                        tone={providerStatusMeta(provider().status).tone}
                                      />
                                      <If when={!provider().enabled}>
                                        <UiBadge label="Disabled" tone="neutral" />
                                      </If>
                                    </View>
                                    <View class="flex-row flex-wrap items-center gap-2">
                                      <Text class="font-mono text-xs text-muted-foreground">
                                        {`${provider().models.length} ${provider().models.length === 1 ? "model" : "models"}`}
                                      </Text>
                                      <Text class="font-mono text-xs text-muted-foreground">
                                        {provider().instanceId}
                                      </Text>
                                    </View>
                                    <If when={providerStatusDetail(provider().status)}>
                                      {(detail) => (
                                        <Text class="text-xs text-amber-700 dark:text-amber-300 select-text">
                                          {detail()}
                                        </Text>
                                      )}
                                    </If>
                                  </View>
                                  <Button
                                    size="sm"
                                    variant="outline"
                                    label={
                                      refreshingProviderId() === provider().instanceId
                                        ? "Refreshing…"
                                        : "Refresh models"
                                    }
                                    disabled={refreshingProviderId() !== null}
                                    leading={
                                      <UiIcon
                                        name="refresh"
                                        motion={
                                          refreshingProviderId() === provider().instanceId
                                            ? "spin"
                                            : undefined
                                        }
                                        class="size-3.5 shrink-0 tint-foreground"
                                      />
                                    }
                                    onPress={() => void refreshSingleProvider(provider())}
                                    testID={`settings-provider-refresh-${provider().instanceId}`}
                                  />
                                </View>
                              </View>
                            )}
                          </Each>
                        </If>
                      </SettingsGroup>
                    </TargetAnchor>

                    <SettingsGroup
                      label="Binary & Profile Paths"
                      description="Leave blank to let cgear-server auto-detect executables and profile directories."
                    >
                      <SettingsRow
                        targetId="path-pi"
                        scope="environment"
                        showScopeBadge={scopedProject() !== null}
                        highlighted={highlightedTargetId() === "path-pi"}
                        onTargetRef={registerTargetRef}
                        title="Pi binary path"
                        description="Leave blank to auto-detect."
                        control={
                          <SettingsShortInput
                            onInputRef={(el) => registerControlRef("path-pi", el)}
                            value={piBin()}
                            onChange={piBin.set}
                            placeholder="pi (auto-detected)"
                            testID="settings-path-pi"
                            mono
                          />
                        }
                      />
                      <SettingsRow
                        targetId="path-codex"
                        scope="environment"
                        showScopeBadge={scopedProject() !== null}
                        highlighted={highlightedTargetId() === "path-codex"}
                        onTargetRef={registerTargetRef}
                        title="Codex binary path"
                        description="Leave blank to auto-detect."
                        control={
                          <SettingsShortInput
                            onInputRef={(el) => registerControlRef("path-codex", el)}
                            value={codexBin()}
                            onChange={codexBin.set}
                            placeholder="codex (auto-detected)"
                            testID="settings-path-codex"
                            mono
                          />
                        }
                      />
                      <SettingsRow
                        targetId="path-agy"
                        scope="environment"
                        showScopeBadge={scopedProject() !== null}
                        highlighted={highlightedTargetId() === "path-agy"}
                        onTargetRef={registerTargetRef}
                        title="Antigravity binary path"
                        description="Leave blank to auto-detect."
                        control={
                          <SettingsShortInput
                            onInputRef={(el) => registerControlRef("path-agy", el)}
                            value={agyBin()}
                            onChange={agyBin.set}
                            placeholder="agy (auto-detected)"
                            testID="settings-path-agy"
                            mono
                          />
                        }
                      />
                      <SettingsRow
                        targetId="path-agy-gemini"
                        scope="environment"
                        showScopeBadge={scopedProject() !== null}
                        highlighted={highlightedTargetId() === "path-agy-gemini"}
                        onTargetRef={registerTargetRef}
                        title="Antigravity Gemini dir"
                        description="Profile directory for Antigravity."
                        control={
                          <SettingsShortInput
                            onInputRef={(el) => registerControlRef("path-agy-gemini", el)}
                            value={agyGeminiDir()}
                            onChange={agyGeminiDir.set}
                            placeholder="~/.gemini"
                            testID="settings-path-agy-gemini"
                            mono
                          />
                        }
                      />
                      <View class="flex-row items-center justify-between gap-3 px-6 py-4">
                        <View class="flex-1 min-w-0 gap-1">
                          <ToneAlert message={pathsError()} />
                          <ToneAlert message={pathsSuccess()} tone="success" />
                        </View>
                        <Button
                          variant="default"
                          size="default"
                          label={pathsSaving() ? "Saving…" : "Save paths"}
                          disabled={pathsSaving() || settingsLoading()}
                          leading={pathsSaving() ? <Spinner class="size-3.5" /> : undefined}
                          onPress={() => void saveProviderPaths()}
                          testID="settings-save-paths"
                        />
                      </View>
                    </SettingsGroup>
                  </View>
                </If>
              </View>
            </If>

            {/* 3. MCP Servers */}
            <If when={section() === "mcp"}>
              <McpSettingsPanel
                canWrite={props.registry.hasSessionScope(activeEnvironmentId(), "access:write")}
                registry={props.registry}
                environmentId={activeEnvironmentId()}
                open={props.open}
                servers={mcpServers()}
                loading={mcpLoading()}
                loadError={mcpError()}
                onServersChange={(envId, items) => {
                  if (activeEnvironmentId() === envId) mcpServers.set(items);
                }}
                onRefresh={() => {
                  const envId = activeEnvironmentId();
                  if (envId !== null) void loadMcpServers(envId, loadGeneration);
                }}
                onGuardChange={(active) => mcpEscapeGuard.set(active)}
                registerEscapeCancel={(fn) => {
                  mcpEscapeCancel = fn;
                }}
                onOpenPairing={props.onOpenPairing ? openPairing : undefined}
                wrapSection={(id, child) => (
                  <TargetAnchor
                    id={id}
                    highlighted={highlightedTargetId() === id}
                    onTargetRef={registerTargetRef}
                  >
                    {child}
                  </TargetAnchor>
                )}
              />
            </If>

            {/* Saved Secrets Vault */}
            <If when={section() === "secrets"}>
              <TargetAnchor
                id="saved-secrets"
                highlighted={highlightedTargetId() === "saved-secrets"}
                onTargetRef={registerTargetRef}
              >
                <SecretsSettingsPanel
                  registry={props.registry}
                  environmentId={activeEnvironmentId()}
                  open={props.open && section() === "secrets"}
                />
              </TargetAnchor>
            </If>

            <If when={section() === "workers"}>
              <TargetAnchor
                id="worker-presets"
                highlighted={highlightedTargetId() === "worker-presets"}
                onTargetRef={registerTargetRef}
              >
                <WorkerPresetsPanel
                  registry={props.registry}
                  environmentId={activeEnvironmentId()}
                  open={props.open && section() === "workers"}
                />
              </TargetAnchor>
            </If>

            {/* 4. Environments & Sessions */}
            <If when={section() === "environments"}>
              <View class="gap-5">
                <SettingsSectionHeading
                  title="Environments & Sessions"
                  description="Generate one-time pairing invites, review authorized device sessions, and pair other machines."
                  actionLabel={props.onOpenPairing ? "Pair another machine" : undefined}
                  onAction={props.onOpenPairing ? openPairing : undefined}
                  actionTestID="settings-open-pairing"
                />

                <If
                  when={activeEnvironmentId() !== null}
                  else={<NoServerNotice onOpenPairing={props.onOpenPairing ? openPairing : undefined} />}
                >
                  <View class="gap-5">
                    <TargetAnchor
                      id="advertised-endpoints"
                      highlighted={highlightedTargetId() === "advertised-endpoints"}
                      onTargetRef={registerTargetRef}
                    >
                      <SettingsGroup
                        label={`Advertised Endpoints (${endpoints().length})`}
                        description="Direct-IP, LAN, and Tailscale addresses advertised by this server."
                        action={
                          <Button
                            size="sm"
                            variant="outline"
                            label={endpointsLoading() ? "Refreshing…" : "Refresh"}
                            disabled={endpointsLoading()}
                            leading={
                              <UiIcon
                                name="refresh"
                                motion={endpointsLoading() ? "spin" : undefined}
                                class="size-3.5 shrink-0 tint-foreground"
                              />
                            }
                            onPress={() => {
                              const envId = activeEnvironmentId();
                              if (envId !== null) void loadEndpoints(envId, loadGeneration);
                            }}
                            testID="settings-endpoints-refresh"
                          />
                        }
                      >
                        <If when={endpointsError() !== null}>
                          <View class="border-b border-border/60 px-6 py-3">
                            <ToneAlert message={endpointsError()} />
                          </View>
                        </If>
                        <If
                          when={endpoints().length > 0}
                          else={
                            <CardContent class="py-6">
                              <Text class="text-sm text-muted-foreground">
                                {endpointsLoading()
                                  ? "Discovering endpoints…"
                                  : "No advertised endpoints returned by this server."}
                              </Text>
                            </CardContent>
                          }
                        >
                          <Each of={endpoints()} key={(ep) => ep.url}>
                            {(ep, index) => (
                              <View>
                                <If when={index() > 0}>
                                  <Separator />
                                </If>
                                <View class="flex-row items-center justify-between gap-4 px-6 py-3.5">
                                  <View class="min-w-0 flex-1 gap-1">
                                    <View class="flex-row items-center gap-2">
                                      <Text class="text-sm font-medium text-foreground">{ep().label}</Text>
                                      <Badge
                                        label={ep().kind === "tailscale" ? "Tailscale" : ep().kind === "lan" ? "LAN" : "Loopback"}
                                        variant={ep().kind === "loopback" ? "secondary" : "outline"}
                                        class={
                                          ep().kind === "tailscale"
                                            ? badgeToneClass("info")
                                            : ep().kind === "lan"
                                              ? badgeToneClass("success")
                                              : undefined
                                        }
                                      />
                                      <If when={ep().tls}>
                                        <Badge
                                          label="TLS"
                                          variant="outline"
                                          class={badgeToneClass("success")}
                                        />
                                      </If>
                                    </View>
                                    <Text class="font-mono text-xs text-muted-foreground select-text">
                                      {ep().url}
                                    </Text>
                                  </View>
                                  <Button
                                    size="sm"
                                    variant="outline"
                                    leading={
                                      copiedEndpointUrl() === ep().url ? (
                                        <UiIcon
                                          name="check"
                                          motion="pop"
                                          class="size-3.5 shrink-0 tint-emerald-600 dark:tint-emerald-400"
                                        />
                                      ) : (
                                        <UiIcon
                                          name="copy"
                                          class="size-3.5 shrink-0 tint-foreground"
                                        />
                                      )
                                    }
                                    label={copiedEndpointUrl() === ep().url ? "Copied" : "Copy"}
                                    onPress={() => void copyEndpointUrl(ep().url)}
                                    testID={`settings-endpoint-copy-${ep().kind}`}
                                  />
                                </View>
                              </View>
                            )}
                          </Each>
                        </If>
                      </SettingsGroup>
                    </TargetAnchor>

                    <TargetAnchor
                      id="invite-generate"
                      highlighted={highlightedTargetId() === "invite-generate"}
                      onTargetRef={registerTargetRef}
                    >
                      <SettingsGroup
                        label="Generate Pairing Invite"
                        description="Create a single-use code for another device or peer to connect to this server."
                      >
                        <SettingsRow
                          targetId="invite-label"
                          scope="environment"
                          showScopeBadge={scopedProject() !== null}
                          highlighted={highlightedTargetId() === "invite-label"}
                          onTargetRef={registerTargetRef}
                          title="Invite label"
                          description="Optional label shown for the paired device."
                          control={
                            <SettingsShortInput
                              onInputRef={(el) => registerControlRef("invite-label", el)}
                              value={inviteLabel()}
                              onChange={inviteLabel.set}
                              placeholder="e.g. Laptop"
                              testID="settings-invite-label"
                              width={220}
                            />
                          }
                        />
                        <SettingsRow
                          targetId="invite-ttl"
                          scope="environment"
                          showScopeBadge={scopedProject() !== null}
                          highlighted={highlightedTargetId() === "invite-ttl"}
                          onTargetRef={registerTargetRef}
                          title="TTL (seconds)"
                          description="How long the invite stays valid."
                          control={
                            <NumberInput
                              ref={(el) => registerControlRef("invite-ttl", el)}
                              value={inviteTtl()}
                              min={1}
                              step={60}
                              controlsRight
                              placeholder="600"
                              testID="settings-invite-ttl"
                              accessibilityLabel="Invite TTL in seconds"
                              onChange={({ value }) => inviteTtl.set(value)}
                              onSubmit={({ value }) => inviteTtl.set(value)}
                              onBlur={() => {
                                const current = inviteTtl();
                                if (current !== null && Number.isFinite(current)) {
                                  inviteTtl.set(Math.max(1, Math.round(current)));
                                }
                              }}
                              class="h-9 w-28 flex-row items-center overflow-hidden rounded-md border border-input bg-background shadow-xs focus-within:border-ring focus-within:ring-[3px] focus-within:ring-ring/50 disabled:opacity-50"
                              inputClass="min-w-0 flex-1 bg-transparent px-2.5 text-sm font-mono text-foreground placeholder:text-muted-foreground outline-none"
                              controlsClass="h-full w-6 shrink-0 flex-col border-l border-input"
                              incrementButtonClass="flex-1 items-center justify-center border-b border-input hover:bg-accent active:bg-accent/80 disabled:opacity-35"
                              decrementButtonClass="flex-1 items-center justify-center hover:bg-accent active:bg-accent/80 disabled:opacity-35"
                              incrementButton={<UiIcon name="chevronUp" class="size-3 tint-muted-foreground" />}
                              decrementButton={<UiIcon name="chevronDown" class="size-3 tint-muted-foreground" />}
                            />
                          }
                        />
                        <SettingsRow
                          targetId="invite-max-mode"
                          scope="environment"
                          showScopeBadge={scopedProject() !== null}
                          highlighted={highlightedTargetId() === "invite-max-mode"}
                          onTargetRef={registerTargetRef}
                          title="Max runtime mode"
                          description="Permission ceiling for the paired client."
                          control={
                            <Select
                              items={RUNTIME_MODE_ITEMS}
                              value={inviteMaxMode()}
                              onValueChange={({ value }) => {
                                if (value !== null && RUNTIME_MODES.includes(value as RuntimeMode)) {
                                  inviteMaxMode.set(value as RuntimeMode);
                                }
                              }}
                              accessibilityLabel="Invite max runtime mode"
                              testID="settings-invite-max-mode"
                              class="w-[220px]"
                            />
                          }
                        />
                        <View class="flex-row items-center justify-between gap-3 px-6 py-4">
                          <View class="flex-1 min-w-0">
                            <ToneAlert message={inviteError()} />
                          </View>
                          <Button
                            variant="default"
                            size="default"
                            label={inviteBusy() ? "Generating…" : "Generate invite"}
                            disabled={inviteBusy()}
                            leading={inviteBusy() ? <Spinner class="size-3.5" /> : undefined}
                            onPress={() => void generateInvite()}
                            testID="settings-invite-generate"
                          />
                        </View>

                        <If when={generatedInvite()}>
                          {(invite) => (
                            <View class="px-6 pb-5">
                              <View
                                testID="settings-invite-result"
                                class="gap-2.5 rounded-lg border border-emerald-500/35 bg-emerald-500/10 p-4"
                              >
                                <View class="flex-row items-center justify-between gap-2">
                                  <Text class="text-xs font-medium text-emerald-800 dark:text-emerald-300">
                                    One-time pairing invite code
                                  </Text>
                                  <Badge
                                    label={runtimeModeLabel(invite().maxRuntimeMode)}
                                    variant="outline"
                                    class={badgeToneClass("success")}
                                  />
                                </View>
                                <Text class="rounded-md border border-emerald-500/25 bg-background px-3 py-2 font-mono text-lg font-semibold tracking-wider text-foreground select-text">
                                  {invite().code}
                                </Text>
                                <If when={formatInvitePairingPayload(invite())}>
                                  {(payload) => (
                                    <View class="gap-1.5 pt-1">
                                      <Text class="text-xs font-medium text-emerald-800 dark:text-emerald-300">
                                        Server public key (E2E)
                                      </Text>
                                      <Text
                                        testID="settings-invite-server-public-key"
                                        class="rounded-md border border-emerald-500/25 bg-background px-3 py-1.5 font-mono text-xs text-foreground select-text"
                                      >
                                        {invite().serverPublicKey?.trim() ?? ""}
                                      </Text>
                                      <View class="flex-row items-center justify-between gap-2 pt-0.5">
                                        <Text class="text-xs font-medium text-emerald-800 dark:text-emerald-300">
                                          Full JSON payload (paste into pairing code field)
                                        </Text>
                                        <Button
                                          size="sm"
                                          variant="outline"
                                          leading={
                                            inviteCopyStatus() === "copied" ? (
                                              <UiIcon
                                                name="check"
                                                motion="pop"
                                                class="size-3.5 shrink-0 tint-emerald-600 dark:tint-emerald-400"
                                              />
                                            ) : (
                                              <UiIcon
                                                name="copy"
                                                class="size-3.5 shrink-0 tint-foreground"
                                              />
                                            )
                                          }
                                          label={
                                            inviteCopyStatus() === "copied"
                                              ? "Copied"
                                              : inviteCopyStatus() === "failed"
                                                ? "Copy failed"
                                                : "Copy JSON"
                                          }
                                          onPress={() => void copyInvitePayload(payload())}
                                          testID="settings-invite-copy-json"
                                        />
                                      </View>
                                      <Text
                                        testID="settings-invite-json-payload"
                                        class="rounded-md border border-emerald-500/25 bg-background px-3 py-1.5 font-mono text-xs text-foreground select-text"
                                      >
                                        {payload()}
                                      </Text>
                                    </View>
                                  )}
                                </If>
                                <Text class="text-xs text-muted-foreground select-text">
                                  {`Expires: ${formatTimestamp(invite().expiresAt)}${
                                    invite().label ? ` · Label: ${invite().label}` : ""
                                  }`}
                                </Text>
                              </View>
                            </View>
                          )}
                        </If>
                      </SettingsGroup>
                    </TargetAnchor>

                    <TargetAnchor
                      id="authorized-sessions"
                      highlighted={highlightedTargetId() === "authorized-sessions"}
                      onTargetRef={registerTargetRef}
                    >
                      <SettingsGroup
                        label={`Authorized Sessions (${sessions().length})`}
                        description="Active and revoked client sessions authorized on this server."
                        action={
                          <Button
                            size="sm"
                            variant="outline"
                            label={sessionsLoading() ? "Refreshing…" : "Refresh"}
                            disabled={sessionsLoading()}
                            leading={
                              <UiIcon
                                name="refresh"
                                motion={sessionsLoading() ? "spin" : undefined}
                                class="size-3.5 shrink-0 tint-foreground"
                              />
                            }
                            onPress={() => {
                              const envId = activeEnvironmentId();
                              if (envId !== null) void loadSessions(envId, loadGeneration);
                            }}
                            testID="settings-sessions-refresh"
                          />
                        }
                      >
                        <If when={sessionsError() !== null || sessionsSuccess() !== null}>
                          <View class="gap-2 border-b border-border/60 px-6 py-3">
                            <ToneAlert message={sessionsError()} />
                            <ToneAlert message={sessionsSuccess()} tone="success" />
                          </View>
                        </If>
                        <If
                          when={sessions().length > 0}
                          else={
                            <CardContent class="py-6">
                              <Text class="text-sm text-muted-foreground">
                                {sessionsLoading()
                                  ? "Loading authorized sessions…"
                                  : "No authorized sessions returned by this server."}
                              </Text>
                            </CardContent>
                          }
                        >
                          <Each of={sessions()} key={(entry) => entry.sessionId}>
                            {(entry, index) => (
                              <View>
                                <If when={index() > 0}>
                                  <Separator />
                                </If>
                                <View class="flex-row items-center justify-between gap-4 px-6 py-4">
                                  <View class="flex-1 min-w-0 gap-1">
                                    <View class="flex-row flex-wrap items-center gap-2">
                                      <Text class="text-sm font-medium text-foreground truncate">
                                        {entry().label}
                                      </Text>
                                      <Badge
                                        label={entry().revokedAt !== null ? "Revoked" : "Active"}
                                        variant={entry().revokedAt !== null ? "secondary" : "outline"}
                                        class={entry().revokedAt !== null ? undefined : badgeToneClass("success")}
                                      />
                                      <If when={activeEnvironment()?.sessionId === entry().sessionId}>
                                        <Badge label="This device" variant="default" />
                                      </If>
                                    </View>
                                    <Text class="text-xs text-muted-foreground">
                                      {`Max permission: ${runtimeModeLabel(entry().maxRuntimeMode)}`}
                                    </Text>
                                    <Text class="text-xs text-muted-foreground">
                                      {`Created: ${formatTimestamp(entry().createdAt)} · Last seen: ${
                                        entry().lastSeenAt !== null
                                          ? formatTimestamp(entry().lastSeenAt)
                                          : "Never"
                                      }`}
                                    </Text>
                                    <If when={entry().scopes.length > 0}>
                                      <Text class="truncate font-mono text-xs text-muted-foreground">
                                        {entry().scopes.join(", ")}
                                      </Text>
                                    </If>
                                  </View>
                                  <Button
                                    size="sm"
                                    variant="destructive"
                                    label={
                                      revokingSessionId() === entry().sessionId ? "Revoking…" : "Revoke"
                                    }
                                    disabled={
                                      revokingSessionId() !== null || entry().revokedAt !== null
                                    }
                                    leading={
                                      revokingSessionId() === entry().sessionId ? (
                                        <Spinner class="size-3.5" />
                                      ) : undefined
                                    }
                                    onPress={() => void revokeSession(entry())}
                                    testID={`settings-session-revoke-${entry().sessionId}`}
                                  />
                                </View>
                              </View>
                            )}
                          </Each>
                        </If>
                      </SettingsGroup>
                    </TargetAnchor>
                  </View>
                </If>
              </View>
            </If>

            {/* 5. Scheduled Tasks */}
            <If when={section() === "scheduler"}>
              <View class="gap-5">
                <SettingsSectionHeading
                  title="Scheduled Tasks"
                  description="Automate recurring cron prompts or one-shot runs on the active server."
                  actionLabel={tasksLoading() ? "Loading…" : "Refresh"}
                  actionBusy={tasksLoading()}
                  actionDisabled={tasksLoading() || activeEnvironmentId() === null}
                  onAction={() => {
                    const envId = activeEnvironmentId();
                    if (envId !== null) void loadTasks(envId, loadGeneration);
                  }}
                  actionTestID="settings-tasks-refresh"
                />

                <If
                  when={activeEnvironmentId() !== null}
                  else={<NoServerNotice onOpenPairing={props.onOpenPairing ? openPairing : undefined} />}
                >
                  <View class="gap-5">
                    <ToneAlert message={tasksError()} />
                    <ToneAlert message={tasksSuccess()} tone="success" />

                    <TargetAnchor
                      id="scheduled-tasks"
                      highlighted={highlightedTargetId() === "scheduled-tasks"}
                      onTargetRef={registerTargetRef}
                    >
                      <SettingsGroup
                        label={`Tasks (${scheduledTasks().length})`}
                        description="Enable, trigger immediately, or delete scheduled prompts."
                      >
                        <If
                          when={scheduledTasks().length > 0}
                          else={
                            <CardContent class="py-6">
                              <Text class="text-sm text-muted-foreground">
                                {tasksLoading()
                                  ? "Loading scheduled tasks…"
                                  : "No scheduled tasks yet. Create one below."}
                              </Text>
                            </CardContent>
                          }
                        >
                          <Each of={scheduledTasks()} key={(task) => task.id}>
                            {(task, index) => (
                              <View>
                                <If when={index() > 0}>
                                  <Separator />
                                </If>
                                <View class="gap-3 px-6 py-4">
                                  <View class="flex-row items-start justify-between gap-4">
                                    <View class="flex-1 min-w-0 gap-1.5">
                                      <View class="flex-row flex-wrap items-center gap-2">
                                        <Text class="text-sm font-medium text-foreground truncate">
                                          {task().name}
                                        </Text>
                                        <Badge
                                          label={projectTitleFor(task().projectId)}
                                          variant="secondary"
                                        />
                                        <If when={task().cronExpression}>
                                          {(cron) => (
                                            <Badge
                                              label={cron()}
                                              variant="outline"
                                              class={`font-mono ${badgeToneClass("info")}`}
                                            />
                                          )}
                                        </If>
                                        <If when={!task().cronExpression}>
                                          <If when={task().runAt}>
                                            {(runAt) => (
                                              <Badge
                                                label={`At ${formatTimestamp(runAt())}`}
                                                variant="outline"
                                                class={badgeToneClass("info")}
                                              />
                                            )}
                                          </If>
                                        </If>
                                        <Badge
                                          label={threadStrategyBadgeLabel(task().threadStrategy)}
                                          variant="secondary"
                                        />
                                        <If when={task().runtimeMode}>
                                          {(mode) => (
                                            <Badge
                                              label={mode()}
                                              variant="secondary"
                                              class="font-mono"
                                            />
                                          )}
                                        </If>
                                        <If when={task().workspaceMode}>
                                          {(mode) => (
                                            <Badge
                                              label={mode()}
                                              variant="secondary"
                                              class="font-mono"
                                            />
                                          )}
                                        </If>
                                      </View>
                                      <Text class="text-sm text-foreground/90 select-text">
                                        {task().prompt}
                                      </Text>
                                      <Text class="text-xs text-muted-foreground">
                                        {`Last run: ${formatTimestamp(task().lastRunAt)} · Next run: ${formatTimestamp(task().nextRunAt)}`}
                                      </Text>
                                      <If when={task().lastError}>
                                        {(err) => (
                                          <Text class="text-xs text-destructive select-text">
                                            {`Last error: ${err()}`}
                                          </Text>
                                        )}
                                      </If>
                                    </View>
                                    <View class="shrink-0 flex-row items-center gap-2">
                                      <Button
                                        size="icon-sm"
                                        variant={editingTaskId() === task().id ? "secondary" : "ghost"}
                                        icon="square-pen"
                                        accessibilityLabel={`Edit ${task().name}`}
                                        onPress={() => toggleEditTask(task())}
                                        testID={`schedule-edit-${task().id}`}
                                      />
                                      <SettingsSwitch
                                        checked={task().enabled}
                                        onChange={(checked) => void toggleScheduledTask(task(), checked)}
                                        accessibilityLabel={`Toggle ${task().name}`}
                                        testID={`settings-task-toggle-${task().id}`}
                                      />
                                    </View>
                                  </View>

                                  <View class="flex-row items-center gap-2">
                                    <Button
                                      size="sm"
                                      variant="outline"
                                      label={taskRunningId() === task().id ? "Running…" : "Run now"}
                                      disabled={taskRunningId() !== null}
                                      leading={
                                        taskRunningId() === task().id ? (
                                          <Spinner class="size-3.5" />
                                        ) : undefined
                                      }
                                      onPress={() => void runTaskNow(task())}
                                      testID={`settings-task-run-${task().id}`}
                                    />
                                    <Button
                                      size="sm"
                                      variant="destructive"
                                      label={taskBusyId() === task().id ? "Deleting…" : "Delete"}
                                      disabled={taskBusyId() !== null}
                                      leading={
                                        taskBusyId() === task().id ? (
                                          <Spinner class="size-3.5" />
                                        ) : undefined
                                      }
                                      onPress={() => void removeScheduledTask(task())}
                                      testID={`settings-task-delete-${task().id}`}
                                    />
                                  </View>

                                  <If when={editingTaskId() === task().id}>
                                    <View class="mt-1 gap-3 rounded-lg border border-border bg-muted/30 p-4">
                                      <View class="flex-row flex-wrap items-start gap-3">
                                        <View class="flex-1 min-w-0 gap-1.5">
                                          <FieldLabel label="Task name" />
                                          <Input
                                            value={editTaskName()}
                                            onChange={({ value }) => editTaskName.set(value)}
                                            placeholder="e.g. Daily repo triage"
                                            testID={`schedule-edit-name-${task().id}`}
                                          />
                                        </View>
                                        <View class="gap-1.5">
                                          <FieldLabel label="Schedule mode" />
                                          <Select
                                            items={SCHEDULE_KIND_ITEMS}
                                            value={editTaskScheduleKind()}
                                            onValueChange={({ value }) => {
                                              if (value === "cron" || value === "one-shot") {
                                                editTaskScheduleKind.set(value);
                                              }
                                            }}
                                            accessibilityLabel="Edit schedule mode"
                                            class="w-[172px]"
                                          />
                                        </View>
                                      </View>

                                      <View class="gap-1.5">
                                        <FieldLabel
                                          label={
                                            editTaskScheduleKind() === "cron"
                                              ? "Cron expression"
                                              : "Run at (ISO timestamp)"
                                          }
                                        />
                                        <Input
                                          value={editTaskScheduleValue()}
                                          onChange={({ value }) => editTaskScheduleValue.set(value)}
                                          placeholder={
                                            editTaskScheduleKind() === "cron"
                                              ? "0 9 * * *"
                                              : "2026-12-24T09:00:00Z"
                                          }
                                          class="font-mono"
                                          testID={`schedule-edit-value-${task().id}`}
                                        />
                                      </View>

                                      <View class="flex-row flex-wrap items-start gap-3">
                                        <View class="gap-1.5">
                                          <FieldLabel label="Thread strategy" />
                                          <Select
                                            items={SCHEDULED_THREAD_STRATEGY_ITEMS}
                                            value={editTaskThreadStrategy()}
                                            onValueChange={({ value }) => {
                                              if (value === "reuse" || value === "new_thread") {
                                                editTaskThreadStrategy.set(value);
                                              }
                                            }}
                                            accessibilityLabel="Edit thread strategy"
                                            class="w-[180px]"
                                          />
                                        </View>
                                        <View class="gap-1.5">
                                          <FieldLabel label="Runtime mode" />
                                          <Select
                                            items={OPTIONAL_RUNTIME_MODE_ITEMS}
                                            value={editTaskRuntimeMode() ?? DEFAULT_OVERRIDE_VALUE}
                                            onValueChange={({ value }) => {
                                              if (value === null || value === DEFAULT_OVERRIDE_VALUE) {
                                                editTaskRuntimeMode.set(null);
                                              } else if (RUNTIME_MODES.includes(value as RuntimeMode)) {
                                                editTaskRuntimeMode.set(value as RuntimeMode);
                                              }
                                            }}
                                            accessibilityLabel="Edit runtime mode"
                                            class="w-[196px]"
                                          />
                                        </View>
                                        <View class="gap-1.5">
                                          <FieldLabel label="Workspace mode" />
                                          <Select
                                            items={OPTIONAL_WORKSPACE_MODE_ITEMS}
                                            value={editTaskWorkspaceMode() ?? DEFAULT_OVERRIDE_VALUE}
                                            onValueChange={({ value }) => {
                                              if (value === null || value === DEFAULT_OVERRIDE_VALUE) {
                                                editTaskWorkspaceMode.set(null);
                                              } else if (
                                                WORKSPACE_MODES.includes(value as WorkspaceMode)
                                              ) {
                                                editTaskWorkspaceMode.set(value as WorkspaceMode);
                                              }
                                            }}
                                            accessibilityLabel="Edit workspace mode"
                                            class="w-[196px]"
                                          />
                                        </View>
                                      </View>

                                      <View class="gap-1.5">
                                        <FieldLabel label="Prompt" />
                                        <Textarea
                                          value={editTaskPrompt()}
                                          onChange={({ value }) => editTaskPrompt.set(value)}
                                          placeholder="Summarize failing checks and open PRs…"
                                          class="min-h-[84px]"
                                          testID={`schedule-edit-prompt-${task().id}`}
                                        />
                                      </View>

                                      <View class="flex-row items-center justify-end gap-2 pt-1">
                                        <Button
                                          size="default"
                                          variant="ghost"
                                          label="Cancel"
                                          disabled={editTaskSaving()}
                                          onPress={() => editingTaskId.set(null)}
                                        />
                                        <Button
                                          size="default"
                                          variant="default"
                                          label={editTaskSaving() ? "Saving…" : "Save changes"}
                                          disabled={editTaskSaving()}
                                          leading={editTaskSaving() ? <Spinner class="size-3.5" /> : undefined}
                                          onPress={() => void saveEditTask(task())}
                                          testID={`schedule-edit-save-${task().id}`}
                                        />
                                      </View>
                                    </View>
                                  </If>
                                </View>
                              </View>
                            )}
                          </Each>
                        </If>
                      </SettingsGroup>
                    </TargetAnchor>

                    <TargetAnchor
                      id="scheduled-task-new"
                      highlighted={highlightedTargetId() === "scheduled-task-new"}
                      onTargetRef={registerTargetRef}
                    >
                      <SettingsGroup
                        label="New Scheduled Task"
                        description="Schedule a prompt using a cron expression or a single ISO timestamp."
                      >
                        <SettingsRow
                          title="Project"
                          description="Project context for the scheduled run."
                          control={
                            <Select
                              items={projectItems()}
                              value={taskNewProjectId()}
                              onValueChange={({ value }) => taskNewProjectId.set(value)}
                              disabled={projectItems().length === 0}
                              placeholder={selectedProjectLabel()}
                              accessibilityLabel="Task project"
                              testID="settings-task-new-project"
                              class="w-[220px]"
                            />
                          }
                        />
                        <SettingsRow
                          title="Task name"
                          description="Shown in the task list and notifications."
                          control={
                            <View style={{ width: 248 }}>
                              <Input
                                value={taskNewName()}
                                onChange={({ value }) => taskNewName.set(value)}
                                placeholder="e.g. Daily repo triage"
                                testID="settings-task-new-name"
                              />
                            </View>
                          }
                        />
                        <SettingsRow
                          title="Schedule mode"
                          description="Choose a recurring cron expression or a one-shot timestamp."
                          control={
                            <Select
                              items={SCHEDULE_KIND_ITEMS}
                              value={taskNewScheduleKind()}
                              onValueChange={({ value }) => {
                                if (value === "cron" || value === "one-shot") {
                                  taskNewScheduleKind.set(value);
                                }
                              }}
                              accessibilityLabel="Schedule mode"
                              testID="settings-task-new-schedule-kind"
                              class="w-[180px]"
                            />
                          }
                        />
                        <SettingsRow
                          title={
                            taskNewScheduleKind() === "cron"
                              ? "Cron expression"
                              : "Run at (ISO timestamp)"
                          }
                          description={
                            taskNewScheduleKind() === "cron"
                              ? "Five-field cron expression in UTC."
                              : "ISO-8601 timestamp for the one-shot run."
                          }
                          control={
                            <View style={{ width: 228 }}>
                              <Input
                                value={taskNewScheduleValue()}
                                onChange={({ value }) => taskNewScheduleValue.set(value)}
                                placeholder={
                                  taskNewScheduleKind() === "cron"
                                    ? "0 9 * * *"
                                    : "2026-12-24T09:00:00Z"
                                }
                                class="font-mono"
                                testID="settings-task-new-schedule-value"
                              />
                            </View>
                          }
                        />
                        <SettingsRow
                          title="Thread strategy"
                          description="Reuse the same thread across runs or create a fresh thread each time."
                          control={
                            <Select
                              items={SCHEDULED_THREAD_STRATEGY_ITEMS}
                              value={taskNewThreadStrategy()}
                              onValueChange={({ value }) => {
                                if (value === "reuse" || value === "new_thread") {
                                  taskNewThreadStrategy.set(value);
                                }
                              }}
                              accessibilityLabel="Task thread strategy"
                              testID="settings-task-new-thread-strategy"
                              class="w-[220px]"
                            />
                          }
                        />
                        <SettingsRow
                          targetId="scheduled-task-runtime-mode"
                          scope="project-or-environment"
                          showScopeBadge
                          highlighted={highlightedTargetId() === "scheduled-task-runtime-mode"}
                          onTargetRef={registerTargetRef}
                          title="Runtime mode"
                          description="Optional permission mode override for scheduled runs."
                          control={
                            <Select
                              items={OPTIONAL_RUNTIME_MODE_ITEMS}
                              value={taskNewRuntimeMode() ?? DEFAULT_OVERRIDE_VALUE}
                              onValueChange={({ value }) => {
                                if (value === null || value === DEFAULT_OVERRIDE_VALUE) {
                                  taskNewRuntimeMode.set(null);
                                } else if (RUNTIME_MODES.includes(value as RuntimeMode)) {
                                  taskNewRuntimeMode.set(value as RuntimeMode);
                                }
                              }}
                              accessibilityLabel="Task runtime mode"
                              testID="settings-task-new-runtime-mode"
                              class="w-[220px]"
                            />
                          }
                        />
                        <SettingsRow
                          targetId="scheduled-task-workspace-mode"
                          scope="project-or-environment"
                          showScopeBadge
                          highlighted={highlightedTargetId() === "scheduled-task-workspace-mode"}
                          onTargetRef={registerTargetRef}
                          title="Workspace mode"
                          description="Optional workspace isolation override for scheduled runs."
                          control={
                            <Select
                              items={OPTIONAL_WORKSPACE_MODE_ITEMS}
                              value={taskNewWorkspaceMode() ?? DEFAULT_OVERRIDE_VALUE}
                              onValueChange={({ value }) => {
                                if (value === null || value === DEFAULT_OVERRIDE_VALUE) {
                                  taskNewWorkspaceMode.set(null);
                                } else if (WORKSPACE_MODES.includes(value as WorkspaceMode)) {
                                  taskNewWorkspaceMode.set(value as WorkspaceMode);
                                }
                              }}
                              accessibilityLabel="Task workspace mode"
                              testID="settings-task-new-workspace-mode"
                              class="w-[220px]"
                            />
                          }
                        />
                        <SettingsRow
                          targetId="scheduled-task-prompt"
                          scope="environment"
                          showScopeBadge={scopedProject() !== null}
                          highlighted={highlightedTargetId() === "scheduled-task-prompt"}
                          onTargetRef={registerTargetRef}
                          title="Prompt"
                          description="What the agent should do when the task runs."
                        >
                          <View class="gap-3">
                            <SettingsField
                              onInputRef={(el) => registerControlRef("scheduled-task-prompt", el)}
                              value={taskNewPrompt()}
                              onChange={taskNewPrompt.set}
                              placeholder="Summarize failing checks and open PRs…"
                              multiline
                              minHeight={84}
                              testID="settings-task-new-prompt"
                            />
                            <View class="flex-row items-center justify-end gap-2">
                              <Button
                                variant="default"
                                size="default"
                                label={taskCreating() ? "Creating…" : "Create task"}
                                disabled={taskCreating()}
                                leading={taskCreating() ? <Spinner class="size-3.5" /> : undefined}
                                onPress={() => void createTask()}
                                testID="settings-task-create"
                              />
                            </View>
                          </View>
                        </SettingsRow>
                      </SettingsGroup>
                    </TargetAnchor>
                  </View>
                </If>
              </View>
            </If>

            {/* 6. Storage */}
            <If when={section() === "storage"}>
              <TargetAnchor
                id="storage-overview"
                highlighted={highlightedTargetId() === "storage-overview"}
                onTargetRef={registerTargetRef}
              >
                <StorageSettingsPanel
                  registry={props.registry}
                  environmentId={effectiveScope().environmentId}
                  open={props.open && section() === "storage"}
                  scope={scopeToStorageScope(requestedScope())}
                  onScopeChange={(next) => {
                    const nextScope = storageScopeToSettingsScope(next);
                    requestedScope.set(nextScope);
                    if (nextScope.kind === "machine") {
                      props.registry.selectEnvironment(nextScope.environmentId);
                    }
                  }}
                />
              </TargetAnchor>
            </If>

            {/* 7. Usage */}
            <If when={section() === "usage"}>
              <TargetAnchor
                id="usage-dashboard"
                highlighted={highlightedTargetId() === "usage-dashboard"}
                onTargetRef={registerTargetRef}
              >
                <UsagePanel
                  registry={props.registry}
                  environmentId={effectiveScope().environmentId}
                  open={props.open && section() === "usage"}
                />
              </TargetAnchor>
            </If>

            {/* 7. Keybindings & Diagnostics */}
            <If when={section() === "diagnostics"}>
              <View class="gap-5">
                <SettingsSectionHeading
                  title="Keybindings & Diagnostics"
                  description="Customize shortcuts on this device and check the active server connection."
                />

                <TargetAnchor
                  id="keybindings-reference"
                  highlighted={highlightedTargetId() === "keybindings-reference"}
                  onTargetRef={registerTargetRef}
                >
                  <SettingsGroup
                    label="Keyboard Shortcuts"
                    description="Record a shortcut or choose when it works."
                  >
                    <KeybindingsSettings
                      store={props.keybindings}
                      vimMode={props.vimMode}
                      registerEscapeCancel={(cancel) => { cancelKeyRecording = cancel; }}
                    />
                  </SettingsGroup>
                </TargetAnchor>

                <TargetAnchor
                  id="server-diagnostics"
                  highlighted={highlightedTargetId() === "server-diagnostics"}
                  onTargetRef={registerTargetRef}
                >
                  <ConnectionDiagnostics
                    registry={props.registry}
                    environmentId={activeEnvironmentId()}
                    onOpenPairing={props.onOpenPairing ? openPairing : undefined}
                  />
                </TargetAnchor>

                <TargetAnchor
                  id="host-resources"
                  highlighted={highlightedTargetId() === "host-resources"}
                  onTargetRef={registerTargetRef}
                >
                  <HostResourcesCard
                    registry={props.registry}
                    environmentId={activeEnvironmentId()}
                    open={props.open && section() === "diagnostics"}
                  />
                </TargetAnchor>
              </View>
            </If>
          </Scroll>
        </View>
      </View>
      <ImportSessionsDialog
        registry={props.registry}
        environmentId={activeEnvironmentId()}
        open={importSessionsOpen()}
        onOpenChange={(open) => importSessionsOpen.set(open)}
        onImported={() => props.onOpenChange(false)}
      />
    </Dialog>
  );
}
