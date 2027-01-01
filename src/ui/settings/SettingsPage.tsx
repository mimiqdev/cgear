import type { Accessor, InputRef, ViewRef } from "nsh";
import {
  cleanup,
  computed,
  effect,
  keymap,
  Scroll,
  setColorScheme,
  signal,
  Text,
  untracked,
  View,
} from "nsh";
import { Badge, toast } from "nsh-shadcn";
import { isAvailable as isDesktopAvailable } from "nsh/desktop";

import type {
  AdvertisedEndpoint,
  AuthorizedSessionInfo,
  EnvironmentId,
  McpServerConfig,
  ProjectId,
  ProjectShell,
  ProviderInstanceDescriptor,
  RuntimeMode,
  ServerSettings,
  WorkspaceMode,
} from "../../contracts";
import {
  CommandRejectedError,
  type ClientRegistry,
  type DesktopUpdater,
  type LocalBackendManager,
  type ThemePreference,
} from "../../runtime";
import type { LinkedPairingPrefill } from "../../runtime/linkedEnvironmentConnect";
import { shouldReusePendingAttempt } from "../AddProjectDialog";
import {
  completeThemeSave,
  createAppearanceState,
  failThemeSave,
  markThemeSaving,
  shouldApplyThemeResult,
  shouldCommitThemeSelection,
  syncSavedTheme,
  themeModeLabel,
  type AppearanceDraftState,
} from "../appearanceSettingsLogic";
import { UiIcon } from "../icons";
import { ImportSessionsDialog } from "../ImportSessionsDialog";
import type { KeybindingsStore } from "../keybindings";
import {
  connectionMeta,
  describeError,
  formatHostPort,
  modelLabelForSelection,
  resolvePiModelSelection,
} from "../logic";
import { McpSettingsPanel } from "../McpSettingsPanel";
import { UiButton } from "../primitives";
import { createScheduledTasksSettings } from "../scheduledTasksSettings";
import { ScheduledTasksSettingsPanel } from "../ScheduledTasksSettingsPanel";
import { SecretsSettingsPanel } from "../SecretsSettingsPanel";
import { isSessionInactive } from "../sessionsUiLogic";
import {
  ALL_MACHINES_SCOPE_VALUE,
  allMachinesSelectLabel,
  computeAllServersSettingsSyncStatus,
  effectiveScopeToStorageScope,
  environmentAxisSelectValue,
  hasMixedSettingKey,
  initialSettingsScope,
  resolveEffectiveSettingsScope,
  sectionSupportsAllMachines,
  sectionSupportsProjectScope,
  storageScopeToSettingsScope,
  type SettingsScope,
  type SettingsScopeEnvironment,
} from "../settingsScopeLogic";
import {
  SETTINGS_SEARCH_ITEMS,
  computeProjectModelInheritance,
  filterAvailableSettingsSearchItems,
  isDeviceLocalSection,
  projectResetScopeKey,
  resolveInitialSettingsSection,
  searchSettingsItems,
  shouldApplyScopedModelResult,
  shouldClearSearchOnEscape,
  type SettingsSearchItem,
  type SettingsSection,
  type SettingsTargetId,
} from "../settingsSearch";
import { TargetAnchor } from "../SettingsPrimitives";
import { createNotificationSettings, type NotificationSettings } from "../threadNotifications";
import { UsagePanel } from "../UsagePanel";
import type { VimModeStore } from "../vimMode";
import { WorkerPresetsPanel } from "../WorkerPresetsPanel";
import { AppearanceSection } from "./AppearanceSection";
import { AppUpdatesSection } from "./AppUpdatesSection";
import { DiagnosticsSection } from "./DiagnosticsSection";
import { GeneralSection } from "./GeneralSection";
import { KeybindingsSection } from "./KeybindingsSection";
import { settingsNavMeta } from "./navMeta";
import { PairedServersSection } from "./PairedServersSection";
import { ProjectsSection } from "./ProjectsSection";
import { ProvidersSection } from "./ProvidersSection";
import { ServerScopeBar } from "./ServerScopeBar";
import { ServersAccessSection } from "./ServersAccessSection";
import {
  DEFAULT_SERVER_SETTINGS,
  createSettingsEpochTracker,
  createSettingsWriteQueue,
  enqueueSingleEnvironmentSettingsSave,
  loadSettingsAcrossMachines,
  normalizeOptionalString,
  resolveEnvironmentSettingsBaseline,
  saveSettingsPatchAcrossMachines,
  saveSettingsPatchOnEnvironment,
  shouldApplySettingsSaveToForm,
} from "./settingsSaveHelpers";
import { SettingsSidebarNav } from "./SettingsSidebarNav";
import { StorageResourcesSection } from "./StorageResourcesSection";

export interface SettingsPageProps {
  keybindings?: KeybindingsStore;
  vimMode?: VimModeStore;
  registry: ClientRegistry;
  localBackendManager?: LocalBackendManager;
  updater?: DesktopUpdater;
  onClose: () => void;
  onOpenPairing?: (prefill?: LinkedPairingPrefill) => void;
  notifications?: NotificationSettings;
  initialTarget?: SettingsTargetId;
  initialSection?: string;
  initialProjectId?: ProjectId | null;
  onOpenAddProject?: () => void;
  compact?: Accessor<boolean>;
  titleBarLeftInset?: number;
  titleBarRightInset?: number;
}

const ALL_PROJECTS_SCOPE_VALUE = "__all_projects__";

export function SettingsPage(props: SettingsPageProps) {
  const initialResolvedSection = resolveInitialSettingsSection(
    props.initialSection,
    props.initialTarget,
  );
  const section = signal<SettingsSection>(initialResolvedSection);
  const isCompact = computed(() => props.compact?.() ?? false);
  const mobileShowDetail = signal(
    props.initialTarget !== undefined || props.initialSection !== undefined,
  );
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
  let mounted = true;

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
      mounted = false;
      if (savedPillTimer !== null) {
        clearTimeout(savedPillTimer);
        savedPillTimer = null;
      }
      clearJumpTimers();
      themeFocusHandle = null;
      targetRefs.clear();
      controlRefs.clear();
      resultRefs.clear();
    });
  });

  const availableSearchItems = computed(() =>
    filterAvailableSettingsSearchItems(SETTINGS_SEARCH_ITEMS, {
      desktopUpdates: isDesktopAvailable || props.updater?.isSupported() === true,
      localServer: props.localBackendManager?.isSupported === true,
    }),
  );
  const searchResults = computed(() =>
    searchSettingsItems(searchQuery(), availableSearchItems()),
  );
  const activeSectionItem = computed(() => settingsNavMeta(section()));
  const isDeviceSection = computed(() => isDeviceLocalSection(section()));

  const hostEnvironmentId = computed(() => props.registry.activeEnvironmentId());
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
  const requestedScope = signal<SettingsScope>(
    initialSettingsScope({
      initialSection: initialResolvedSection,
      initialProjectId: props.initialProjectId ?? null,
      activeEnvironmentId: hostEnvironmentId(),
      environments: scopeEnvironments(),
    }),
  );
  const effectiveScope = computed(() =>
    resolveEffectiveSettingsScope(
      requestedScope(),
      section(),
      scopeEnvironments(),
      hostEnvironmentId(),
    ),
  );
  const activeEnvironmentId = computed(() => effectiveScope().environmentId);
  const isAllMachinesEffective = computed(
    () => effectiveScope().effectiveKind === "all_machines",
  );
  const settingsByEnv = signal<Record<string, ServerSettings | null>>({});
  const allSettingsLoading = signal(false);
  const failedAllSettingsIds = signal<ReadonlySet<EnvironmentId>>(new Set());
  const allServersSyncStatus = computed(() =>
    isAllMachinesEffective()
      ? computeAllServersSettingsSyncStatus({
          settingsByEnv: settingsByEnv(),
          connectedEnvironmentIds: connectedEnvironments().map((entry) => entry.environmentId),
          loading: allSettingsLoading(),
          failedEnvironmentIds: failedAllSettingsIds(),
        })
      : {
          state: "synced" as const,
          loadedCount: 0,
          totalCount: 0,
          mixedKeys: [] as (keyof ServerSettings)[],
        },
  );
  const mixedSettingKeys = computed(() => allServersSyncStatus().mixedKeys);
  const activeEnvironment = computed(() => {
    const id = activeEnvironmentId();
    if (id === null) return null;
    return environments().find((entry) => entry.environmentId === id) ?? null;
  });
  const activeStore = computed(() => {
    const id = activeEnvironmentId();
    return id === null ? null : props.registry.getStore(id);
  });
  const appearanceState = signal<AppearanceDraftState>(
    createAppearanceState(props.registry.theme()),
  );
  const currentTheme = computed(() => appearanceState().savedTheme);

  effect(() => {
    const persisted = props.registry.theme();
    if (appearanceState().saving) return;
    appearanceState.update((state) => syncSavedTheme(state, persisted));
  });

  const providers = computed(() => activeStore()?.providers() ?? []);
  const projects = computed(() => activeStore()?.projects() ?? []);
  const connectionState = computed(() => activeStore()?.connectionState() ?? "disconnected");
  const connectionStatus = computed(() => connectionMeta(connectionState()));

  // ServerSettings baseline (shared so General & Providers saves never clobber each other).
  const settingsBase = signal<ServerSettings>(DEFAULT_SERVER_SETTINGS);
  const settingsLoading = signal(false);
  const settingsError = signal<string | null>(null);

  const defaultRuntimeMode = signal<RuntimeMode>(DEFAULT_SERVER_SETTINGS.defaultRuntimeMode);
  const defaultWorkspaceMode = signal<WorkspaceMode>(DEFAULT_SERVER_SETTINGS.defaultWorkspaceMode);
  const fetchMs = signal(DEFAULT_SERVER_SETTINGS.automaticGitFetchInterval);
  const fetchDraft = signal<number | null>(DEFAULT_SERVER_SETTINGS.automaticGitFetchInterval / 1000);
  const autoTitleEnabled = signal<boolean>(DEFAULT_SERVER_SETTINGS.autoTitleEnabled);
  const keepAwakeWhileAgentsWork = signal<boolean>(DEFAULT_SERVER_SETTINGS.keepAwakeWhileAgentsWork);
  const continueThreadsAfterServerUpdate = signal<boolean>(
    DEFAULT_SERVER_SETTINGS.continueThreadsAfterServerUpdate,
  );
  const allowPeerClientPairing = signal<boolean>(DEFAULT_SERVER_SETTINGS.allowPeerClientPairing);
  const autoCompactThresholdTokens = signal<number | null>(
    DEFAULT_SERVER_SETTINGS.autoCompactThresholdTokens ?? null,
  );
  const autoCompactIdleMinutes = signal<number | null>(
    DEFAULT_SERVER_SETTINGS.autoCompactIdleMinutes ?? null,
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

  const scopedProjectId = signal<ProjectId | null>(props.initialProjectId ?? null);
  const openGeneration = signal(1);
  let cancelKeyRecording: (() => boolean) | null = null;
  const notifications = props.notifications ?? createNotificationSettings();
  const projectEscapeGuard = signal(false);
  let projectEscapeRevert: (() => boolean) | null = null;
  const mcpEscapeGuard = signal(false);
  let mcpEscapeCancel: (() => boolean) | null = null;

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

  const providersRefreshingAll = signal(false);
  const refreshingProviderId = signal<string | null>(null);
  const providersError = signal<string | null>(null);
  const providersSuccess = signal<string | null>(null);

  const mcpServers = signal<McpServerConfig[]>([]);
  const mcpLoading = signal(false);
  const mcpError = signal<string | null>(null);

  const endpoints = signal<AdvertisedEndpoint[]>([]);
  const endpointsLoading = signal(false);
  const endpointsError = signal<string | null>(null);

  const sessions = signal<AuthorizedSessionInfo[]>([]);
  const sessionsLoading = signal(false);
  const sessionsError = signal<string | null>(null);

  const scheduledTasks = createScheduledTasksSettings({
    registry: props.registry,
    environmentId: activeEnvironmentId,
    projects,
  });

  let loadGeneration = 0;
  let allSettingsGeneration = 0;
  let lastLoadKey = "";
  let lastAllSettingsKey = "";
  const settingsEpochs = createSettingsEpochTracker();
  const enqueueSettingsWrite = createSettingsWriteQueue();
  let generalSaveSeq = 0;
  let instructionsSaveSeq = 0;
  let pathsSaveSeq = 0;
  let themeSeq = 0;

  const resetPendingSettingsSaves = () => {
    generalSaveSeq += 1;
    instructionsSaveSeq += 1;
    pathsSaveSeq += 1;
    instructionsSaving.set(false);
    pathsSaving.set(false);
  };

  const applySettingsToForm = (loaded: ServerSettings) => {
    settingsBase.set(loaded);
    defaultRuntimeMode.set(loaded.defaultRuntimeMode);
    defaultWorkspaceMode.set(loaded.defaultWorkspaceMode);
    autoTitleEnabled.set(loaded.autoTitleEnabled);
    keepAwakeWhileAgentsWork.set(loaded.keepAwakeWhileAgentsWork);
    continueThreadsAfterServerUpdate.set(loaded.continueThreadsAfterServerUpdate);
    allowPeerClientPairing.set(loaded.allowPeerClientPairing);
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
    scheduledTasks.clearFeedback();
  };

  const loadSettings = async (envId: EnvironmentId, gen: number) => {
    const capturedEpoch = settingsEpochs.epochOf(envId);
    settingsLoading.set(true);
    settingsError.set(null);
    try {
      const loaded = await props.registry.getServerSettings(envId);
      if (gen !== loadGeneration) return;
      if (!settingsEpochs.canApplyRead(envId, capturedEpoch)) return;
      applySettingsToForm(loaded);
      settingsByEnv.update((prev) => ({ ...prev, [envId]: loaded }));
      failedAllSettingsIds.update((prev) => {
        if (!prev.has(envId)) return prev;
        const next = new Set(prev);
        next.delete(envId);
        return next;
      });
    } catch (error) {
      if (gen !== loadGeneration) return;
      settingsError.set(describeError(error));
    } finally {
      if (gen === loadGeneration) settingsLoading.set(false);
    }
  };

  const loadAllConnectedSettings = async (envIds: readonly EnvironmentId[]) => {
    const gen = ++allSettingsGeneration;
    if (envIds.length === 0) {
      allSettingsLoading.set(false);
      return;
    }
    allSettingsLoading.set(true);
    const result = await loadSettingsAcrossMachines({
      registry: props.registry,
      targets: envIds,
      epochs: settingsEpochs,
    });
    if (gen !== allSettingsGeneration) return;
    settingsByEnv.update((prev) => {
      const next: Record<string, ServerSettings | null> = { ...prev };
      for (const [id, loaded] of Object.entries(result.applied)) {
        next[id] = loaded;
      }
      for (const id of result.failedIds) {
        next[id] = null;
      }
      return next;
    });
    failedAllSettingsIds.update((prev) => {
      const next = new Set(prev);
      for (const id of result.succeededIds) next.delete(id);
      for (const id of result.failedIds) next.add(id);
      return next;
    });
    allSettingsLoading.set(false);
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

  const loadSessions = async (
    envId: EnvironmentId,
    gen: number,
    options?: { includeRevoked?: boolean },
  ) => {
    sessionsLoading.set(true);
    sessionsError.set(null);
    try {
      const items = await props.registry.listAuthorizedSessions(envId, options);
      if (gen !== loadGeneration) return;
      sessions.set(items);
    } catch (error) {
      if (gen !== loadGeneration) return;
      sessionsError.set(describeError(error));
    } finally {
      if (gen === loadGeneration) sessionsLoading.set(false);
    }
  };

  const loadTasks = (envId: EnvironmentId, gen: number) =>
    scheduledTasks.load(envId, () => gen === loadGeneration);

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

  effect(() => {
    const envId = activeEnvironmentId();
    const key = envId ?? "__none__";
    if (key === lastLoadKey) return;
    const isInitialOpenLoad = lastLoadKey === "";
    lastLoadKey = key;
    resetPendingSettingsSaves();
    scheduledTasks.editingId.set(null);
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
      scheduledTasks.tasks.set([]);
      scopedProjectId.set(null);
      return;
    }
    const defaultTaskProject =
      props.initialProjectId ??
      (envId === hostEnvironmentId() ? props.registry.activeProjectId() : null) ??
      projects()[0]?.id ??
      null;
    scheduledTasks.draft.projectId.set(defaultTaskProject);
    if (!isInitialOpenLoad) {
      scopedProjectId.set(null);
    }
    loadAll(envId);
  });

  // Jump to initialTarget once per deep-link target without locking section navigation.
  let lastInitialTarget: SettingsTargetId | undefined;
  effect(() => {
    const target = props.initialTarget;
    if (target === undefined || target === lastInitialTarget) return;
    lastInitialTarget = target;
    const item = SETTINGS_SEARCH_ITEMS.find((entry) => entry.targetId === target);
    if (item) {
      untracked(() => {
        section.set(item.section);
        mobileShowDetail.set(true);
        jumpToSearchResult(item);
      });
    }
  });

  // Load settings across connected machines when viewing any All-servers-capable section.
  effect(() => {
    const allMode = isAllMachinesEffective();
    const sec = section();
    const key = connectedEnvKey();
    if (!allMode || key === "") {
      lastAllSettingsKey = "";
      return;
    }
    if (!sectionSupportsAllMachines(sec)) return;
    if (key === lastAllSettingsKey) return;
    lastAllSettingsKey = key;
    const ids = connectedEnvironments().map((entry) => entry.environmentId);
    void loadAllConnectedSettings(ids);
  });

  // Focus Settings search on Ctrl/Cmd+F or / when not editing an input.
  effect(() => {
    const handleFocusSearch = () => {
      if (importSessionsOpen()) return;
      if (cancelKeyRecording?.()) return;
      if (isCompact() && mobileShowDetail()) {
        mobileShowDetail.set(false);
      }
      setTimeout(() => {
        try {
          searchInputRef?.focus();
        } catch {
          // Ignore focus failures on headless hosts.
        }
      }, 0);
    };
    const unbindModF = keymap.bind("mod+f", handleFocusSearch, {
      when: "notEditing",
      repeat: false,
    });
    const unbindSlash = keymap.bind("/", handleFocusSearch, {
      when: "notEditing",
      repeat: false,
    });
    cleanup(() => {
      unbindModF();
      unbindSlash();
    });
  });

  // Escape handler respecting active dialogs, recorders, guards, and search clear.
  effect(() => {
    return keymap.bind(
      "escape",
      () => {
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
        if (isCompact() && mobileShowDetail()) {
          mobileShowDetail.set(false);
          return;
        }
        props.onClose();
      },
      { when: "notEditing", repeat: false },
    );
  });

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

  const selectSection = (next: SettingsSection) => {
    section.set(next);
    if (isCompact()) mobileShowDetail.set(true);
  };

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
    if (isCompact()) {
      mobileShowDetail.set(true);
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
      deviceSelection:
        activeEnvironmentId() && scopedProject()?.defaultModelSelection === null
          ? props.registry.getPreferredModelForProject(
              activeEnvironmentId()!,
              scopedProject()!.id,
            )
          : null,
      providerFallbackLabel: providers().length
        ? modelLabelForSelection(activeStore(), resolvePiModelSelection(activeStore()))
        : undefined,
      formatModelLabel: (selection) => modelLabelForSelection(activeStore(), selection),
    }),
  );

  const openProjectInProjects = (projectId: ProjectId) => {
    selectProjectScope(projectId);
    selectSection("projects");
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
      if (!shouldApplyScopedModelResult(mounted, loadGeneration, activeEnvironmentId(), captured)) {
        return;
      }
      pendingModelReset.set(null);
      const resetMsg = `Removed the default model override for “${project.title}”.`;
      modelInheritanceSuccess.set(resetMsg);
      flashSavedPill();
      toast.success(resetMsg);
    } catch (error) {
      if (!shouldApplyScopedModelResult(mounted, loadGeneration, activeEnvironmentId(), captured)) {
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

  const navBadgeFor = (id: SettingsSection): string | null => {
    if (id === "paired-servers") {
      return environments().length > 0 ? String(environments().length) : null;
    }
    if (activeEnvironmentId() === null) return null;
    switch (id) {
      case "projects":
        return projects().length > 0 ? String(projects().length) : null;
      case "providers":
        return providers().length > 0 ? String(providers().length) : null;
      case "mcp":
        return mcpServers().length > 0 ? String(mcpServers().length) : null;
      case "access": {
        const activeCount = sessions().filter((entry) => !isSessionInactive(entry)).length;
        return activeCount > 0 ? String(activeCount) : null;
      }
      case "scheduler":
        return scheduledTasks.tasks().length > 0
          ? String(scheduledTasks.tasks().length)
          : null;
      case "appearance":
      case "keybindings":
      case "app":
      case "general":
      case "secrets":
      case "workers":
      case "storage":
      case "usage":
      case "diagnostics":
        return null;
    }
  };

  const openPairing = (prefill?: LinkedPairingPrefill) => {
    props.onClose();
    props.onOpenPairing?.(prefill);
  };
  const openPairingPlain = () => openPairing();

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

  const focusThemeTileIfAppearance = () => {
    if (section() !== "appearance") return;
    setTimeout(() => {
      themeFocusHandle?.focus();
    }, 0);
  };

  const commitTheme = (theme: ThemePreference) => {
    const seq = ++themeSeq;
    const previousSaved = appearanceState().savedTheme;
    clearSavedPill();
    appearanceState.update((state) => markThemeSaving(state));
    setColorScheme(theme);
    void props.registry
      .setTheme(theme)
      .then(() => {
        if (!shouldApplyThemeResult(themeSeq, seq)) return;
        appearanceState.set(completeThemeSave(theme));
        flashSavedPill();
        toast.success(`Color mode updated to ${themeModeLabel(theme)}`);
        focusThemeTileIfAppearance();
      })
      .catch((error) => {
        if (!shouldApplyThemeResult(themeSeq, seq)) return;
        setColorScheme(previousSaved);
        appearanceState.update((state) =>
          failThemeSave(state, describeError(error), theme),
        );
      });
  };

  const isSameEnvironment = (gen: number, envId: EnvironmentId | null) =>
    envId !== null &&
    shouldApplySettingsSaveToForm({
      capturedGeneration: gen,
      currentGeneration: loadGeneration,
      capturedEnvironmentId: envId,
      currentEnvironmentId: activeEnvironmentId(),
    });

  const recordSavedEnvironmentSettings = (envId: EnvironmentId, saved: ServerSettings) => {
    settingsEpochs.bumpEnv(envId);
    settingsByEnv.update((prev) => ({ ...prev, [envId]: saved }));
    failedAllSettingsIds.update((prev) => {
      if (!prev.has(envId)) return prev;
      const next = new Set(prev);
      next.delete(envId);
      return next;
    });
  };

  const recordMultiMachineSettings = (
    gen: number,
    savedByEnv: ReadonlyArray<{ targetId: EnvironmentId; saved: ServerSettings }>,
    onActiveSaved?: (saved: ServerSettings) => void,
  ) => {
    if (savedByEnv.length > 0) {
      settingsEpochs.bumpMany(savedByEnv.map((entry) => entry.targetId));
    }
    settingsByEnv.update((prev) => {
      const next = { ...prev };
      for (const entry of savedByEnv) next[entry.targetId] = entry.saved;
      return next;
    });
    if (savedByEnv.length > 0) {
      failedAllSettingsIds.update((prev) => {
        const next = new Set(prev);
        let changed = false;
        for (const entry of savedByEnv) {
          if (next.delete(entry.targetId)) changed = true;
        }
        return changed ? next : prev;
      });
    }
    const activeId = activeEnvironmentId();
    if (gen !== loadGeneration || activeId === null) return;
    const match = savedByEnv.find((entry) => entry.targetId === activeId);
    if (match) {
      settingsBase.set(match.saved);
      onActiveSaved?.(match.saved);
    }
  };

  const saveGeneralDefaults = (patch: Partial<ServerSettings>) => {
    const allMode = isAllMachinesEffective();
    const envId = activeEnvironmentId();
    if (!allMode && envId === null) return;
    const gen = loadGeneration;
    const seq = ++generalSaveSeq;
    const sameEnvironment = () => isSameEnvironment(gen, envId);
    const allTargets = allMode ? connectedEnvironments().map((entry) => entry.environmentId) : [];
    if (allMode && allTargets.length > 0) {
      settingsEpochs.bumpMany(allTargets);
    } else if (envId !== null) {
      settingsEpochs.bumpEnv(envId);
    }
    generalError.set(null);
    generalSuccess.set(null);
    clearSavedPill();
    enqueueSettingsWrite(async () => {
      if (allMode) {
        if (allTargets.length === 0) return;
        const result = await saveSettingsPatchAcrossMachines({
          registry: props.registry,
          targets: allTargets,
          baselineByEnv: settingsByEnv(),
          patch,
        });
        recordMultiMachineSettings(gen, result.savedByEnv);
        if (seq !== generalSaveSeq || gen !== loadGeneration) return;
        if (result.failures.length > 0) {
          generalError.set(
            `Saved on ${result.savedByEnv.length}/${result.total} servers. ${result.failures[0]}`,
          );
        } else {
          flashSavedPill();
          toast.success(`Settings saved on ${result.total} connected servers`);
        }
        return;
      }
      if (envId === null) return;
      try {
        const baseline = await resolveEnvironmentSettingsBaseline({
          registry: props.registry,
          environmentId: envId,
          settingsByEnv: settingsByEnv(),
          activeBaseline: settingsBase(),
          isActiveEnvironment: sameEnvironment(),
        });
        const saved = await saveSettingsPatchOnEnvironment({
          registry: props.registry,
          environmentId: envId,
          baseline,
          patch,
        });
        recordSavedEnvironmentSettings(envId, saved);
        if (!sameEnvironment()) return;
        settingsBase.set(saved);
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
    const gen = loadGeneration;
    const seq = ++instructionsSaveSeq;
    const sameEnvironment = () => isSameEnvironment(gen, envId);
    const patch: Partial<ServerSettings> = {
      customInstructions: normalizeOptionalString(customInstructions()),
    };
    const allTargets = allMode ? connectedEnvironments().map((entry) => entry.environmentId) : [];
    if (allMode && allTargets.length > 0) {
      settingsEpochs.bumpMany(allTargets);
    } else if (envId !== null) {
      settingsEpochs.bumpEnv(envId);
    }
    instructionsSaving.set(true);
    generalError.set(null);
    generalSuccess.set(null);
    clearSavedPill();
    enqueueSettingsWrite(async () => {
      try {
        if (allMode) {
          const result = await saveSettingsPatchAcrossMachines({
            registry: props.registry,
            targets: allTargets,
            baselineByEnv: settingsByEnv(),
            patch,
          });
          recordMultiMachineSettings(gen, result.savedByEnv, (saved) => {
            if (seq === instructionsSaveSeq) {
              customInstructions.set(saved.customInstructions ?? "");
            }
          });
          if (seq !== instructionsSaveSeq || gen !== loadGeneration) return;
          if (result.failures.length > 0) {
            generalError.set(
              `Saved instructions on ${result.savedByEnv.length}/${result.total} servers. ${result.failures[0]}`,
            );
          } else {
            generalSuccess.set(`Custom instructions saved on ${result.total} servers.`);
            flashSavedPill();
            toast.success("Custom instructions saved on all servers");
          }
          return;
        }
        if (envId === null) return;
        const baseline = await resolveEnvironmentSettingsBaseline({
          registry: props.registry,
          environmentId: envId,
          settingsByEnv: settingsByEnv(),
          activeBaseline: settingsBase(),
          isActiveEnvironment: sameEnvironment(),
        });
        const saved = await saveSettingsPatchOnEnvironment({
          registry: props.registry,
          environmentId: envId,
          baseline,
          patch,
        });
        recordSavedEnvironmentSettings(envId, saved);
        if (!sameEnvironment()) return;
        settingsBase.set(saved);
        if (seq === instructionsSaveSeq) {
          customInstructions.set(saved.customInstructions ?? "");
          generalSuccess.set("Custom instructions saved.");
          flashSavedPill();
          toast.success("Custom instructions saved");
        }
      } catch (error) {
        if (seq === instructionsSaveSeq && sameEnvironment()) {
          generalError.set(describeError(error));
        }
      } finally {
        if (seq === instructionsSaveSeq && (allMode ? gen === loadGeneration : sameEnvironment())) {
          instructionsSaving.set(false);
        }
      }
    });
  };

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
    const gen = loadGeneration;
    const seq = ++pathsSaveSeq;
    const sameEnvironment = () => isSameEnvironment(gen, envId);
    const patch: Partial<ServerSettings> = {
      piBin: normalizeOptionalString(piBin()),
      codexBin: normalizeOptionalString(codexBin()),
      agyBin: normalizeOptionalString(agyBin()),
      agyGeminiDir: normalizeOptionalString(agyGeminiDir()),
    };
    settingsEpochs.bumpEnv(envId);
    pathsSaving.set(true);
    pathsError.set(null);
    pathsSuccess.set(null);
    clearSavedPill();
    enqueueSettingsWrite(async () => {
      try {
        const baseline = await resolveEnvironmentSettingsBaseline({
          registry: props.registry,
          environmentId: envId,
          settingsByEnv: settingsByEnv(),
          activeBaseline: settingsBase(),
          isActiveEnvironment: sameEnvironment(),
        });
        const saved = await saveSettingsPatchOnEnvironment({
          registry: props.registry,
          environmentId: envId,
          baseline,
          patch,
        });
        recordSavedEnvironmentSettings(envId, saved);
        if (!sameEnvironment()) return;
        settingsBase.set(saved);
        if (seq === pathsSaveSeq) {
          piBin.set(saved.piBin ?? "");
          codexBin.set(saved.codexBin ?? "");
          agyBin.set(saved.agyBin ?? "");
          agyGeminiDir.set(saved.agyGeminiDir ?? "");
          pathsSuccess.set("Provider paths saved.");
          flashSavedPill();
          toast.success("Provider paths saved");
        }
      } catch (error) {
        if (seq === pathsSaveSeq && sameEnvironment()) {
          pathsError.set(describeError(error));
        }
      } finally {
        if (seq === pathsSaveSeq && sameEnvironment()) {
          pathsSaving.set(false);
        }
      }
    });
  };

  const activeEnvSettings = computed(() => { const id = activeEnvironmentId(); return id !== null && !isAllMachinesEffective() ? (settingsByEnv()[id] ?? null) : null; });
  const saveSingleEnvPatch = (patch: Partial<ServerSettings> | ((b: ServerSettings) => Partial<ServerSettings>), msg: string) => {
    const envId = activeEnvironmentId();
    if (envId === null || isAllMachinesEffective()) return Promise.resolve(null);
    const gen = loadGeneration;
    clearSavedPill();
    return enqueueSingleEnvironmentSettingsSave({ enqueue: enqueueSettingsWrite, epochs: settingsEpochs, registry: props.registry, environmentId: envId, getSettingsByEnv: () => settingsByEnv(), getLoadError: () => (activeEnvironmentId() === envId ? settingsError() : null), patch, onSaved: (saved) => { recordSavedEnvironmentSettings(envId, saved); if (isSameEnvironment(gen, envId)) { settingsBase.set(saved); flashSavedPill(); toast.success(msg); } } });
  };

  const renderSidebar = (fullWidth: boolean) => (
    <SettingsSidebarNav
      section={section()}
      onSelectSection={selectSection}
      searchQuery={searchQuery()}
      onSearchQueryChange={searchQuery.set}
      onClearSearch={clearSearch}
      searchResults={searchResults()}
      activeResultIndex={activeResultIndex()}
      onActiveResultIndexChange={activeResultIndex.set}
      onJumpToResult={jumpToSearchResult}
      onSearchInputRef={(el) => {
        searchInputRef = el;
      }}
      onResultRef={(id, el) => {
        if (el) resultRefs.set(id, el);
        else resultRefs.delete(id);
      }}
      navBadgeFor={navBadgeFor}
      footerHostLabel={
        !isDeviceSection() && activeEnvironment() !== null
          ? formatHostPort(activeEnvironment()!)
          : null
      }
      fullWidth={fullWidth}
    />
  );

  const renderDetailContent = () => (
    <Scroll class="flex-1 min-w-0 min-h-0 bg-background" smoothWheel contentClass="p-6">
      <View class="mx-auto w-full max-w-3xl gap-5">
        <If when={!isDeviceSection()}>
          <ServerScopeBar
            hasServers={environments().length > 0}
            serverCount={environments().length}
            selectedServerName={activeEnvironment()?.displayName ?? null}
            selectedServerConnected={connectionState() === "connected"}
            connectionLabel={connectionStatus().label}
            connectionTone={connectionStatus().tone}
            environmentItems={environmentScopeItems()}
            selectedEnvironmentValue={environmentAxisSelectValue(
              requestedScope(),
              effectiveScope(),
            )}
            isAllServers={isAllMachinesEffective()}
            allServersCount={connectedEnvironmentCount()}
            syncState={allServersSyncStatus().state}
            loadedServersCount={allServersSyncStatus().loadedCount}
            mixedCount={mixedSettingKeys().length}
            fallbackNotice={effectiveScope().fallbackNotice}
            showProjectScope={
              !isCompact() &&
              sectionSupportsProjectScope(section()) &&
              effectiveScope().environmentId !== null &&
              !isAllMachinesEffective()
            }
            projectItems={projectScopeItems()}
            selectedProjectValue={scopedProject()?.id ?? ALL_PROJECTS_SCOPE_VALUE}
            selectedProjectPlaceholder={projectScopeLabel()}
            scopedProject={scopedProject()}
            allProjectsValue={ALL_PROJECTS_SCOPE_VALUE}
            onSelectEnvironmentValue={selectScopeFromAxis}
            onSelectProject={selectProjectScope}
            onOpenProjectProfile={() => {
              const project = scopedProject();
              if (project !== null) openProjectInProjects(project.id);
            }}
            onOpenPairedServers={() => selectSection("paired-servers")}
          />
        </If>

        <If when={section() === "appearance"}>
          <AppearanceSection
            registry={props.registry}
            appearanceState={appearanceState()}
            currentTheme={currentTheme()}
            notifications={notifications}
            highlightedTargetId={highlightedTargetId()}
            onTargetRef={registerTargetRef}
            onControlRef={registerControlRef}
            onSelectTheme={(mode) => {
              if (shouldCommitThemeSelection(appearanceState(), mode)) {
                commitTheme(mode);
              }
            }}
            onRetryTheme={() => {
              const failedTheme = appearanceState().failedTheme;
              if (failedTheme !== null) {
                commitTheme(failedTheme);
              }
            }}
            onRegisterThemeFocus={(handle) => {
              themeFocusHandle = handle;
            }}
          />
        </If>

        <If when={section() === "keybindings"}>
          <KeybindingsSection
            keybindings={props.keybindings}
            vimMode={props.vimMode}
            followUpBehavior={props.registry.followUpBehavior()}
            onChangeFollowUpBehavior={(mode) => {
              void props.registry.setFollowUpBehavior(mode).catch((error) => {
                toast.error(`Could not save follow-up behavior: ${describeError(error)}`);
              });
            }}
            highlightedTargetId={highlightedTargetId()}
            onTargetRef={registerTargetRef}
            registerEscapeCancel={(cancel) => {
              cancelKeyRecording = cancel;
            }}
          />
        </If>

        <If when={section() === "app"}>
          <AppUpdatesSection
            localBackendManager={props.localBackendManager}
            updater={props.updater}
            highlightedTargetId={highlightedTargetId()}
            onTargetRef={registerTargetRef}
          />
        </If>

        <If when={section() === "paired-servers"}>
          <PairedServersSection
            registry={props.registry}
            highlightedTargetId={highlightedTargetId()}
            onTargetRef={registerTargetRef}
            onOpenPairing={props.onOpenPairing ? openPairing : undefined}
          />
        </If>

        <If when={section() === "general"}>
          <GeneralSection
            activeEnvironmentId={activeEnvironmentId()}
            isAllMachinesScope={isAllMachinesEffective()}
            registry={props.registry}
            projects={projects()}
            settingsBase={settingsBase()}
            onChangeWorkspaceBackend={(defaultWorkspaceBackend) => { void saveSingleEnvPatch({ defaultWorkspaceBackend }, "Default workspace backend saved").catch((e) => generalError.set(describeError(e))); }}
            onSaveLayerfsPaths={(patch) => saveSingleEnvPatch(patch, "LayerFS paths saved")}
            scopedProject={scopedProject()}
            settingsLoading={settingsLoading()}
            settingsError={settingsError()}
            generalError={generalError()}
            generalSuccess={generalSuccess()}
            mixedSettingKeys={mixedSettingKeys()}
            defaultRuntimeMode={defaultRuntimeMode()}
            defaultWorkspaceMode={defaultWorkspaceMode()}
            autoTitleEnabled={autoTitleEnabled()}
            keepAwakeWhileAgentsWork={keepAwakeWhileAgentsWork()}
            continueThreadsAfterServerUpdate={continueThreadsAfterServerUpdate()}
            fetchDraft={fetchDraft()}
            autoCompactThresholdTokens={autoCompactThresholdTokens()}
            autoCompactIdleMinutes={autoCompactIdleMinutes()}
            customInstructions={customInstructions()}
            instructionsSaving={instructionsSaving()}
            modelInheritance={modelInheritance()}
            inheritanceExpanded={inheritanceExpanded()}
            resettingModelKeys={resettingModelKeys()}
            modelInheritanceError={modelInheritanceError()}
            modelInheritanceSuccess={modelInheritanceSuccess()}
            pendingModelReset={pendingModelReset()}
            highlightedTargetId={highlightedTargetId()}
            onTargetRef={registerTargetRef}
            onControlRef={registerControlRef}
            onRetryLoadSettings={() => {
              const envId = activeEnvironmentId();
              if (envId !== null) {
                resetPendingSettingsSaves();
                void loadSettings(envId, ++loadGeneration);
              }
            }}
            onChangeRuntimeMode={(mode) => {
              defaultRuntimeMode.set(mode);
              saveGeneralDefaults({ defaultRuntimeMode: mode });
            }}
            onChangeWorkspaceMode={(mode) => {
              defaultWorkspaceMode.set(mode);
              saveGeneralDefaults({ defaultWorkspaceMode: mode });
            }}
            onToggleAutoTitle={(checked) => {
              autoTitleEnabled.set(checked);
              saveGeneralDefaults({ autoTitleEnabled: checked });
            }}
            onToggleKeepAwake={(checked) => {
              keepAwakeWhileAgentsWork.set(checked);
              saveGeneralDefaults({ keepAwakeWhileAgentsWork: checked });
            }}
            onToggleContinueAfterRestart={(checked) => {
              continueThreadsAfterServerUpdate.set(checked);
              saveGeneralDefaults({ continueThreadsAfterServerUpdate: checked });
            }}
            onChangeFetchDraft={fetchDraft.set}
            onCommitFetchInterval={commitFetchInterval}
            onChangeAutoCompactThreshold={(tokens) => {
              autoCompactThresholdTokens.set(tokens);
              saveGeneralDefaults({ autoCompactThresholdTokens: tokens });
            }}
            onChangeAutoCompactIdle={(minutes) => {
              autoCompactIdleMinutes.set(minutes);
              saveGeneralDefaults({ autoCompactIdleMinutes: minutes });
            }}
            onToggleInheritanceExpanded={() => inheritanceExpanded.update((open) => !open)}
            onResetProjectDefaultModel={(project) => void resetProjectDefaultModel(project)}
            onOpenProjectInProjects={openProjectInProjects}
            onChangeCustomInstructions={customInstructions.set}
            onSaveCustomInstructions={() => void saveCustomInstructions()}
            onOpenImportSessions={() => importSessionsOpen.set(true)}
            onOpenPairing={props.onOpenPairing ? openPairingPlain : undefined}
          />
        </If>

        <If when={section() === "providers"}>
          <ProvidersSection
            registry={props.registry}
            activeEnvironmentId={activeEnvironmentId()}
            isAllMachinesScope={isAllMachinesEffective()}
            acpAgents={activeEnvSettings()?.acpAgents ?? []}
            acpSettingsLoaded={activeEnvSettings() !== null}
            settingsError={settingsError()}
            onRetryLoadSettings={() => { const id = activeEnvironmentId(); if (id !== null) { resetPendingSettingsSaves(); void loadSettings(id, ++loadGeneration); } }}
            onSaveAcpAgents={(update) => saveSingleEnvPatch((b) => ({ acpAgents: update(b.acpAgents ?? []) }), "ACP agents saved")}
            providers={providers()}
            providersRefreshingAll={providersRefreshingAll()}
            refreshingProviderId={refreshingProviderId()}
            providersError={providersError()}
            providersSuccess={providersSuccess()}
            showScopeBadge={scopedProject() !== null}
            piBin={piBin()}
            codexBin={codexBin()}
            agyBin={agyBin()}
            agyGeminiDir={agyGeminiDir()}
            pathsSaving={pathsSaving()}
            pathsError={pathsError()}
            pathsSuccess={pathsSuccess()}
            settingsLoading={settingsLoading()}
            highlightedTargetId={highlightedTargetId()}
            onTargetRef={registerTargetRef}
            onControlRef={registerControlRef}
            onRefreshAll={() => void refreshAllProviders()}
            onRefreshProvider={(provider) => void refreshSingleProvider(provider)}
            onChangePiBin={piBin.set}
            onChangeCodexBin={codexBin.set}
            onChangeAgyBin={agyBin.set}
            onChangeAgyGeminiDir={agyGeminiDir.set}
            onSavePaths={() => void saveProviderPaths()}
            onOpenPairing={props.onOpenPairing ? openPairingPlain : undefined}
          />
        </If>

        <If when={section() === "projects"}>
          <ProjectsSection
            registry={props.registry}
            open={true}
            openGeneration={openGeneration()}
            environmentId={activeEnvironmentId()}
            environmentName={activeEnvironment()?.displayName ?? "active server"}
            scopedProjectId={scopedProjectId()}
            highlightedTargetId={highlightedTargetId()}
            onTargetRef={registerTargetRef}
            onSelectProjectScope={selectProjectScope}
            onOpenAddProject={props.onOpenAddProject}
            onCloseSettings={props.onClose}
            onFlashSavedPill={(envId) => {
              if (mounted && activeEnvironmentId() === envId) {
                flashSavedPill();
              }
            }}
            onOpenPairing={props.onOpenPairing ? openPairingPlain : undefined}
            onDirtyEscapeGuardChange={(active) => projectEscapeGuard.set(active)}
            registerEscapeRevert={(fn) => {
              projectEscapeRevert = fn;
            }}
          />
        </If>

        <If when={section() === "mcp"}>
          <McpSettingsPanel
            canWrite={props.registry.hasSessionScope(activeEnvironmentId(), "access:write")}
            registry={props.registry}
            environmentId={activeEnvironmentId()}
            open={true}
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
            onOpenPairing={props.onOpenPairing ? openPairingPlain : undefined}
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

        <If when={section() === "secrets"}>
          <TargetAnchor
            id="saved-secrets"
            highlighted={highlightedTargetId() === "saved-secrets"}
            onTargetRef={registerTargetRef}
          >
            <SecretsSettingsPanel
              registry={props.registry}
              environmentId={activeEnvironmentId()}
              open={section() === "secrets"}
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
              open={section() === "workers"}
            />
          </TargetAnchor>
        </If>

        <If when={section() === "scheduler"}>
          <ScheduledTasksSettingsPanel
            tasks={scheduledTasks}
            environmentId={activeEnvironmentId()}
            showPromptScopeBadge={scopedProject() !== null}
            highlightedTargetId={highlightedTargetId()}
            onTargetRef={registerTargetRef}
            onControlRef={registerControlRef}
            onRefresh={() => {
              const envId = activeEnvironmentId();
              if (envId !== null) void loadTasks(envId, loadGeneration);
            }}
            onOpenPairing={props.onOpenPairing ? openPairingPlain : undefined}
          />
        </If>

        <If when={section() === "access"}>
          <ServersAccessSection
            registry={props.registry}
            activeEnvironmentId={activeEnvironmentId()}
            currentSessionId={activeEnvironment()?.sessionId ?? null}
            open={section() === "access"}
            endpoints={endpoints()}
            endpointsLoading={endpointsLoading()}
            endpointsError={endpointsError()}
            onRefreshEndpoints={(envId) => void loadEndpoints(envId, loadGeneration)}
            sessions={sessions()}
            sessionsLoading={sessionsLoading()}
            sessionsError={sessionsError()}
            onRefreshSessions={(envId, options) =>
              void loadSessions(envId, loadGeneration, options)
            }
            onSessionsChange={(next) => sessions.set(next)}
            allowPeerClientPairing={allowPeerClientPairing()}
            allowPeerClientPairingMixed={hasMixedSettingKey(
              mixedSettingKeys(),
              "allowPeerClientPairing",
            )}
            onToggleAllowPeerClientPairing={(checked) => {
              allowPeerClientPairing.set(checked);
              saveGeneralDefaults({ allowPeerClientPairing: checked });
            }}
            showScopeBadge={scopedProject() !== null}
            highlightedTargetId={highlightedTargetId()}
            onTargetRef={registerTargetRef}
            onControlRef={registerControlRef}
            onOpenPairing={props.onOpenPairing ? openPairing : undefined}
          />
        </If>

        <If when={section() === "diagnostics"}>
          <DiagnosticsSection
            registry={props.registry}
            environmentId={activeEnvironmentId()}
            highlightedTargetId={highlightedTargetId()}
            onTargetRef={registerTargetRef}
            onOpenPairing={props.onOpenPairing ? openPairingPlain : undefined}
          />
        </If>

        <If when={section() === "storage"}>
          <StorageResourcesSection
            registry={props.registry}
            environmentId={effectiveScope().environmentId}
            hostEnvironmentId={hostEnvironmentId()}
            open={section() === "storage"}
            scope={effectiveScopeToStorageScope(effectiveScope())}
            onScopeChange={(next) => {
              const nextScope = storageScopeToSettingsScope(next);
              requestedScope.set(nextScope);
            }}
            highlightedTargetId={highlightedTargetId()}
            onTargetRef={registerTargetRef}
          />
        </If>

        <If when={section() === "usage"}>
          <TargetAnchor
            id="usage-dashboard"
            highlighted={highlightedTargetId() === "usage-dashboard"}
            onTargetRef={registerTargetRef}
          >
            <UsagePanel
              registry={props.registry}
              environmentId={effectiveScope().environmentId}
              open={section() === "usage"}
            />
          </TargetAnchor>
        </If>
      </View>
    </Scroll>
  );

  return (
    <View
      testID="settings-page"
      accessibilityLabel="Settings"
      class="flex-1 min-h-0 flex-col bg-background text-foreground"
    >
      {/* Top workspace header */}
      <View
        class="h-12 shrink-0 flex-row items-center justify-between gap-3 border-b border-border/50 px-4"
        style={{
          paddingLeft: (props.titleBarLeftInset ?? 0) + 12,
          paddingRight: (props.titleBarRightInset ?? 0) + 16,
        }}
      >
        <View class="flex-1 min-w-0 flex-row items-center gap-2">
          <If
            when={isCompact() && mobileShowDetail()}
            else={
              <UiButton
                size="sm"
                variant="ghost"
                label="Back"
                leading={<UiIcon name="arrowLeft" class="size-3.5 shrink-0 text-current" />}
                onPress={props.onClose}
                accessibilityLabel="Back to workspace"
                testID="settings-back"
              />
            }
          >
            <UiButton
              size="sm"
              variant="ghost"
              label="Settings"
              leading={<UiIcon name="arrowLeft" class="size-3.5 shrink-0 text-current" />}
              onPress={() => mobileShowDetail.set(false)}
              accessibilityLabel="Back to settings navigation"
              testID="settings-mobile-back"
            />
          </If>

          <If when={!isCompact() || mobileShowDetail()}>
            <Text class="shrink-0 text-sm text-muted-foreground/50">|</Text>
            <View class="flex-1 min-w-0 flex-row items-center gap-1.5">
              <If when={!isCompact()}>
                <Text class="shrink-0 text-sm text-muted-foreground">Settings</Text>
                <Text class="shrink-0 text-sm text-muted-foreground/60">/</Text>
              </If>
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
                  <UiButton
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
          </If>
          <If when={isCompact() && !mobileShowDetail()}>
            <Text class="shrink-0 text-sm text-muted-foreground/50">|</Text>
            <Text class="text-sm font-medium text-foreground">Settings</Text>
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
        </View>
      </View>

      {/* Body: desktop split view vs mobile stack navigation */}
      <If
        when={isCompact()}
        else={
          <View class="flex-1 min-h-0 flex-row">
            {renderSidebar(false)}
            {renderDetailContent()}
          </View>
        }
      >
        <If when={mobileShowDetail()} else={renderSidebar(true)}>
          {renderDetailContent()}
        </If>
      </If>

      <ImportSessionsDialog
        registry={props.registry}
        environmentId={activeEnvironmentId()}
        open={importSessionsOpen()}
        onOpenChange={(open) => importSessionsOpen.set(open)}
        onImported={props.onClose}
      />
    </View>
  );
}
