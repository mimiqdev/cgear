import type { ViewRef } from "nsh";
import { cleanup, computed, effect, linkedSignal, signal, Text, View } from "nsh";
import { Badge, Separator, Spinner } from "nsh-shadcn";

import type {
  EnvironmentId,
  LayerfsProjectStatus,
  OrchestratorMode,
  ProjectId,
  ProjectShell,
  ServerSettings,
  WorkspaceBackendCapabilities,
  WorkspaceBackendKind,
} from "../contracts";
import type { ClientRegistry } from "../runtime";
import { UiIcon } from "./icons";
import {
  ORCHESTRATOR_MODE_OPTIONS,
  WORKSPACE_BACKEND_OPTIONS,
  formatLayerfsCapabilityStatus,
  formatLayerfsCompactSummary,
  formatLayerfsProjectStatusBadge,
  parseLayerfsIdleUnmountMinutes,
  shortLayerfsCommit,
} from "./layerfsWorkspaceLogic";
import { describeError } from "./logic";
import { UiButton } from "./primitives";
import { normalizeOptionalString } from "./settings/settingsSaveHelpers";
import {
  SettingsGroup,
  SettingsRow,
  SettingsShortInput,
  ToneAlert,
  badgeToneClass,
  badgeVariantForTone,
} from "./SettingsPrimitives";
import type { SettingsTargetId } from "./settingsSearch";

export type LayerfsSettingsRegistry = Pick<
  ClientRegistry,
  "getWorkspaceBackends" | "refreshProjectLayerfsBase"
> &
  Partial<
    Pick<
      ClientRegistry,
      "initProjectLayerfsBase" | "getProjectLayerfsStatus" | "compactLayerfsStore"
    >
  >;

export interface LayerfsSettingsSectionProps {
  registry?: LayerfsSettingsRegistry;
  activeEnvironmentId: EnvironmentId | null;
  isAllMachinesScope?: boolean;
  projects: readonly ProjectShell[];
  settingsBase: ServerSettings;
  settingsLoading: boolean;
  showScopeBadge?: boolean;
  mixedBackend?: boolean;
  mixedOrchestratorMode?: boolean;
  highlighted?: boolean;
  onTargetRef?: (id: SettingsTargetId, el: ViewRef | null) => void;
  onChangeDefaultBackend: (backend: WorkspaceBackendKind) => void;
  onChangeOrchestratorMode?: (mode: OrchestratorMode) => void;
  onSaveLayerfsPaths: (patch: {
    layerfsBin: string | null;
    layerfsRoot: string | null;
    layerfsIdleUnmountMinutes: number;
  }) => Promise<ServerSettings | null>;
}

interface RefreshProjectFeedback {
  readonly kind: "success" | "error";
  readonly message: string;
}

export function LayerfsSettingsSection(props: LayerfsSettingsSectionProps) {
  const capabilities = signal<WorkspaceBackendCapabilities | null>(null);
  const probeLoading = signal(false);
  const probeError = signal<string | null>(null);

  const layerfsBinDraft = linkedSignal(() => props.settingsBase.layerfsBin ?? "");
  const layerfsRootDraft = linkedSignal(() => props.settingsBase.layerfsRoot ?? "");
  const idleMinutesDraft = linkedSignal(() => String(props.settingsBase.layerfsIdleUnmountMinutes ?? 45));
  const pathsSaving = signal(false);
  const pathsError = signal<string | null>(null);
  const pathsSuccess = signal<string | null>(null);

  const refreshingByProject = signal<Record<string, boolean>>({});
  const refreshFeedbackByProject = signal<Record<string, RefreshProjectFeedback>>({});
  const projectStatusById = signal<Record<string, LayerfsProjectStatus>>({});
  const projectStatusLoadingById = signal<Record<string, boolean>>({});
  const initSubmittingByProject = signal<Record<string, boolean>>({});

  const compacting = signal(false);
  const compactFeedback = signal<RefreshProjectFeedback | null>(null);

  let probeSeq = 0;
  let sectionGen = 0;
  let lastScopeKey: string | null = null;
  const pollTimers = new Map<string, ReturnType<typeof setTimeout>>();
  const pollFailuresByProject = new Map<string, number>();

  const STATUS_POLL_INTERVAL_MS = 2000;
  const STATUS_POLL_RETRY_MS = 3000;
  const MAX_STATUS_POLL_FAILURES = 5;

  const clearPollTimers = () => {
    for (const timer of pollTimers.values()) {
      clearTimeout(timer);
    }
    pollTimers.clear();
    pollFailuresByProject.clear();
  };

  cleanup(() => {
    sectionGen += 1;
    clearPollTimers();
  });

  const isStale = (envId: EnvironmentId, gen: number) =>
    gen !== sectionGen ||
    props.isAllMachinesScope === true ||
    props.activeEnvironmentId !== envId;

  const scheduleStatusPoll = (
    envId: EnvironmentId,
    projectId: ProjectId,
    gen: number,
    delayMs = STATUS_POLL_INTERVAL_MS,
  ) => {
    const existing = pollTimers.get(projectId);
    if (existing !== undefined) {
      clearTimeout(existing);
    }
    const timer = setTimeout(() => {
      pollTimers.delete(projectId);
      if (isStale(envId, gen)) return;
      void loadProjectStatus(envId, projectId, gen);
    }, delayMs);
    pollTimers.set(projectId, timer);
  };

  const loadProjectStatus = async (
    envId: EnvironmentId,
    projectId: ProjectId,
    gen: number,
  ) => {
    const fn = props.registry?.getProjectLayerfsStatus;
    if (!fn || props.isAllMachinesScope === true) return;
    projectStatusLoadingById.update((prev) => ({ ...prev, [projectId]: true }));
    try {
      const status = await fn.call(props.registry, envId, projectId);
      if (isStale(envId, gen)) return;
      pollFailuresByProject.delete(projectId);
      projectStatusById.update((prev) => ({ ...prev, [projectId]: status }));
      if (status.state === "initializing") {
        scheduleStatusPoll(envId, projectId, gen, STATUS_POLL_INTERVAL_MS);
      }
    } catch (error) {
      if (isStale(envId, gen)) return;
      if (projectStatusById()[projectId]?.state === "initializing") {
        const failures = (pollFailuresByProject.get(projectId) ?? 0) + 1;
        if (failures < MAX_STATUS_POLL_FAILURES) {
          pollFailuresByProject.set(projectId, failures);
          scheduleStatusPoll(envId, projectId, gen, STATUS_POLL_RETRY_MS);
        } else {
          pollFailuresByProject.delete(projectId);
          projectStatusById.update((prev) => ({
            ...prev,
            [projectId]: {
              projectId,
              state: "failed",
              error: `Lost connection while checking initialization status: ${describeError(error)}`,
            },
          }));
        }
      }
    } finally {
      if (!isStale(envId, gen)) {
        projectStatusLoadingById.update((prev) => {
          if (!(projectId in prev)) return prev;
          const next = { ...prev };
          delete next[projectId];
          return next;
        });
      }
    }
  };

  const loadCapabilities = async (envId: EnvironmentId, gen: number) => {
    if (!props.registry || props.isAllMachinesScope === true) return;
    const seq = ++probeSeq;
    probeLoading.set(true);
    probeError.set(null);
    try {
      const caps = await props.registry.getWorkspaceBackends(envId);
      if (seq !== probeSeq || isStale(envId, gen)) return;
      capabilities.set(caps);
      if (caps.layerfs.available && props.registry.getProjectLayerfsStatus) {
        for (const project of props.projects) {
          void loadProjectStatus(envId, project.id, gen);
        }
      }
    } catch (error) {
      if (seq !== probeSeq || isStale(envId, gen)) return;
      capabilities.set(null);
      probeError.set(describeError(error));
    } finally {
      if (seq === probeSeq && !isStale(envId, gen)) {
        probeLoading.set(false);
      }
    }
  };

  effect(() => {
    const envId = props.activeEnvironmentId;
    const allMachines = props.isAllMachinesScope === true;
    const scopeKey = allMachines ? "__all_machines__" : (envId ?? "__none__");
    if (scopeKey !== lastScopeKey) {
      lastScopeKey = scopeKey;
      const gen = ++sectionGen;
      probeSeq += 1;
      clearPollTimers();
      queueMicrotask(() => {
        if (gen !== sectionGen) return;
        capabilities.set(null);
        probeLoading.set(false);
        probeError.set(null);
        pathsSaving.set(false);
        pathsError.set(null);
        pathsSuccess.set(null);
        refreshingByProject.set({});
        refreshFeedbackByProject.set({});
        projectStatusById.set({});
        projectStatusLoadingById.set({});
        initSubmittingByProject.set({});
        compacting.set(false);
        compactFeedback.set(null);
        if (!allMachines && envId !== null && props.registry) {
          void loadCapabilities(envId, gen);
        }
      });
    }
  });

  const capabilityStatus = computed(() =>
    formatLayerfsCapabilityStatus(
      capabilities()?.layerfs ?? null,
      probeLoading(),
      probeError(),
    ),
  );
  const layerfsAvailable = computed(() => capabilityStatus().available);
  const selectedBackend = computed<WorkspaceBackendKind>(
    () => props.settingsBase.defaultWorkspaceBackend ?? "git-worktree",
  );
  const selectedOrchestratorMode = computed<OrchestratorMode>(
    () => props.settingsBase.orchestratorMode ?? "v1",
  );
  const canRefreshProjects = computed(
    () =>
      props.activeEnvironmentId !== null &&
      props.registry !== undefined &&
      layerfsAvailable() &&
      props.projects.length > 0,
  );

  const savePaths = async () => {
    const envId = props.activeEnvironmentId;
    if (envId === null || props.isAllMachinesScope === true || pathsSaving()) return;
    const gen = sectionGen;
    pathsSaving.set(true);
    pathsError.set(null);
    pathsSuccess.set(null);
    try {
      const layerfsIdleUnmountMinutes = parseLayerfsIdleUnmountMinutes(idleMinutesDraft());
      if (layerfsIdleUnmountMinutes === null) {
        pathsError.set("Enter a whole number of minutes from 0 to 4294967295.");
        return;
      }
      const saved = await props.onSaveLayerfsPaths({
        layerfsIdleUnmountMinutes,
        layerfsBin: normalizeOptionalString(layerfsBinDraft()),
        layerfsRoot: normalizeOptionalString(layerfsRootDraft()),
      });
      if (isStale(envId, gen)) return;
      if (saved !== null) {
        layerfsBinDraft.set(saved.layerfsBin ?? "");
        layerfsRootDraft.set(saved.layerfsRoot ?? "");
        idleMinutesDraft.set(String(saved.layerfsIdleUnmountMinutes ?? 45));
        pathsSuccess.set(
          "Saved LayerFS settings. Restart cgear for binary or root changes to take effect.",
        );
      }
    } catch (error) {
      if (isStale(envId, gen)) return;
      pathsError.set(describeError(error));
    } finally {
      if (!isStale(envId, gen)) {
        pathsSaving.set(false);
      }
    }
  };

  const refreshProjectBase = async (project: ProjectShell) => {
    const envId = props.activeEnvironmentId;
    const registry = props.registry;
    if (envId === null || props.isAllMachinesScope === true || !registry) return;
    if (refreshingByProject()[project.id]) return;
    const gen = sectionGen;

    refreshingByProject.update((prev) => ({ ...prev, [project.id]: true }));
    refreshFeedbackByProject.update((prev) => {
      if (!(project.id in prev)) return prev;
      const next = { ...prev };
      delete next[project.id];
      return next;
    });
    try {
      const result = await registry.refreshProjectLayerfsBase(envId, project.id);
      if (isStale(envId, gen)) return;
      const shortSha = shortLayerfsCommit(result.commit) ?? result.commit;
      projectStatusById.update((prev) => ({
        ...prev,
        [project.id]: {
          projectId: project.id,
          state: "ready",
          commit: result.commit,
        },
      }));
      refreshFeedbackByProject.update((prev) => ({
        ...prev,
        [project.id]: {
          kind: "success",
          message: `Base refreshed (${shortSha}).`,
        },
      }));
    } catch (error) {
      if (isStale(envId, gen)) return;
      refreshFeedbackByProject.update((prev) => ({
        ...prev,
        [project.id]: {
          kind: "error",
          message: describeError(error),
        },
      }));
    } finally {
      if (!isStale(envId, gen)) {
        refreshingByProject.update((prev) => {
          if (!(project.id in prev)) return prev;
          const next = { ...prev };
          delete next[project.id];
          return next;
        });
      }
    }
  };

  const initProjectBase = async (project: ProjectShell) => {
    const envId = props.activeEnvironmentId;
    const fn = props.registry?.initProjectLayerfsBase;
    if (envId === null || props.isAllMachinesScope === true || !fn) return;
    if (initSubmittingByProject()[project.id]) return;
    const gen = sectionGen;

    initSubmittingByProject.update((prev) => ({ ...prev, [project.id]: true }));
    refreshFeedbackByProject.update((prev) => {
      if (!(project.id in prev)) return prev;
      const next = { ...prev };
      delete next[project.id];
      return next;
    });
    try {
      const status = await fn.call(props.registry, envId, project.id);
      if (isStale(envId, gen)) return;
      projectStatusById.update((prev) => ({ ...prev, [project.id]: status }));
      if (status.state === "initializing") {
        pollFailuresByProject.delete(project.id);
        scheduleStatusPoll(envId, project.id, gen, STATUS_POLL_INTERVAL_MS);
      } else if (status.state === "ready") {
        const shortSha = shortLayerfsCommit(status.commit);
        refreshFeedbackByProject.update((prev) => ({
          ...prev,
          [project.id]: {
            kind: "success",
            message: shortSha ? `Base ready (${shortSha}).` : "Base ready.",
          },
        }));
      }
    } catch (error) {
      if (isStale(envId, gen)) return;
      refreshFeedbackByProject.update((prev) => ({
        ...prev,
        [project.id]: {
          kind: "error",
          message: describeError(error),
        },
      }));
    } finally {
      if (!isStale(envId, gen)) {
        initSubmittingByProject.update((prev) => {
          if (!(project.id in prev)) return prev;
          const next = { ...prev };
          delete next[project.id];
          return next;
        });
      }
    }
  };

  const compactStore = async () => {
    const envId = props.activeEnvironmentId;
    const fn = props.registry?.compactLayerfsStore;
    if (envId === null || props.isAllMachinesScope === true || !fn || compacting()) return;
    const gen = sectionGen;

    compacting.set(true);
    compactFeedback.set(null);
    try {
      const result = await fn.call(props.registry, envId);
      if (isStale(envId, gen)) return;
      compactFeedback.set({
        kind: "success",
        message: formatLayerfsCompactSummary(result),
      });
    } catch (error) {
      if (isStale(envId, gen)) return;
      compactFeedback.set({
        kind: "error",
        message: describeError(error),
      });
    } finally {
      if (!isStale(envId, gen)) {
        compacting.set(false);
      }
    }
  };

  const refreshProjectId = (id: ProjectId) => refreshingByProject()[id] === true;
  const initProjectBusy = (id: ProjectId) =>
    initSubmittingByProject()[id] === true || projectStatusById()[id]?.state === "initializing";

  return (
    <View testID="settings-layerfs-section">
      <SettingsGroup
        label="Workspace Backend (LayerFS)"
        description="Optional ephemeral multi-agent filesystem substrate. Git Worktree remains the default and durable delivery authority."
        action={
          <If
            when={
              props.isAllMachinesScope !== true &&
              props.activeEnvironmentId !== null &&
              props.registry !== undefined
            }
          >
            <UiButton
              size="sm"
              variant="ghost"
              label={probeLoading() ? "Checking…" : "Recheck"}
              disabled={probeLoading()}
              leading={
                probeLoading() ? (
                  <Spinner class="size-3.5" />
                ) : (
                  <UiIcon name="refresh" class="size-3.5 shrink-0 tint-muted-foreground" />
                )
              }
              onPress={() => {
                const envId = props.activeEnvironmentId;
                if (envId !== null && props.isAllMachinesScope !== true) {
                  void loadCapabilities(envId, sectionGen);
                }
              }}
              testID="settings-layerfs-recheck"
            />
          </If>
        }
      >
        <If
          when={props.isAllMachinesScope !== true}
          else={
            <View class="px-6 py-4" testID="settings-layerfs-all-machines-notice">
              <ToneAlert
                tone="info"
                message="Select a specific machine to configure the LayerFS workspace backend, binary/root paths, and base refresh."
              />
            </View>
          }
        >
          <>
        <SettingsRow
          targetId="default-workspace-mode"
          scope="environment"
          showScopeBadge={props.showScopeBadge}
          mixed={props.mixedBackend}
          highlighted={props.highlighted}
          onTargetRef={props.onTargetRef}
          testID="settings-layerfs-status-row"
          title="LayerFS status"
          description={capabilityStatus().detail ?? undefined}
          control={
            <Badge
              label={capabilityStatus().label}
              variant={badgeVariantForTone(capabilityStatus().tone)}
              class={badgeToneClass(capabilityStatus().tone)}
              testID="settings-layerfs-status-badge"
            />
          }
        />

        <SettingsRow
          scope="environment"
          showScopeBadge={props.showScopeBadge}
          mixed={props.mixedBackend}
          testID="settings-layerfs-default-backend-row"
          title="Default workspace backend"
          description={
            layerfsAvailable()
              ? "Choose which backend creates new isolated workspaces on this environment."
              : "LayerFS is unavailable on this host, so only Git Worktree can be selected."
          }
          control={
            <View class="flex-row items-center gap-1.5" testID="settings-layerfs-backend-options">
              <Each of={WORKSPACE_BACKEND_OPTIONS} key={(opt) => opt.value}>
                {(opt) => {
                  const isSelected = () => selectedBackend() === opt().value;
                  const isDisabled = () =>
                    opt().value === "layerfs" && !layerfsAvailable();
                  return (
                    <UiButton
                      size="sm"
                      variant={isSelected() ? "primary" : "secondary"}
                      label={opt().title}
                      disabled={isDisabled() || props.settingsLoading}
                      onPress={() => props.onChangeDefaultBackend(opt().value)}
                      testID={`settings-workspace-backend-${opt().value}`}
                    />
                  );
                }}
              </Each>
            </View>
          }
        />

        <If when={props.onChangeOrchestratorMode !== undefined}>
          <SettingsRow
            scope="environment"
            showScopeBadge={props.showScopeBadge}
            mixed={props.mixedOrchestratorMode}
            testID="settings-orchestrator-mode-row"
            title="Orchestrator mode"
            description={
              layerfsAvailable()
                ? "Opt in to Orchestrator v2 to unlock LayerFS snapshot handoff (fromSnapshot) and snapshot receipts."
                : "Requires LayerFS to be available on this host."
            }
            control={
              <View class="flex-row items-center gap-1.5" testID="settings-orchestrator-mode-options">
                <Each of={ORCHESTRATOR_MODE_OPTIONS} key={(opt) => opt.value}>
                  {(opt) => {
                    const isSelected = () => selectedOrchestratorMode() === opt().value;
                    const isDisabled = () =>
                      opt().value === "v2" &&
                      (!layerfsAvailable() || props.isAllMachinesScope === true);
                    return (
                      <UiButton
                        size="sm"
                        variant={isSelected() ? "primary" : "secondary"}
                        label={opt().title}
                        disabled={isDisabled() || props.settingsLoading}
                        onPress={() => props.onChangeOrchestratorMode?.(opt().value)}
                        testID={`settings-orchestrator-mode-${opt().value}`}
                      />
                    );
                  }}
                </Each>
              </View>
            }
          />
        </If>

        <SettingsRow
          scope="environment"
          showScopeBadge={props.showScopeBadge}
          testID="settings-layerfs-paths-row"
          title="LayerFS storage"
          description="Set idle minutes to 0 to disable the timer. Settling or archiving still releases idle mounts. Only path changes require a restart."
        >
          <View class="gap-3">
            <ToneAlert message={pathsError()} />
            <ToneAlert message={pathsSuccess()} tone="success" />

            <View class="flex-row flex-wrap items-end gap-3">
              <View class="gap-1.5">
                <Text class="text-xs font-medium text-muted-foreground">
                  LayerFS binary (optional)
                </Text>
                <SettingsShortInput
                  value={layerfsBinDraft()}
                  onChange={layerfsBinDraft.set}
                  placeholder="layerfs (from PATH)"
                  mono
                  width={260}
                  testID="settings-layerfs-bin"
                />
              </View>
              <View class="gap-1.5">
                <Text class="text-xs font-medium text-muted-foreground">
                  LayerFS root directory (optional)
                </Text>
                <SettingsShortInput
                  value={layerfsRootDraft()}
                  onChange={layerfsRootDraft.set}
                  placeholder="Default (<data_dir>/layerfs)"
                  mono
                  width={280}
                  testID="settings-layerfs-root"
                />
              </View>
              <View class="gap-1.5">
                <Text class="text-xs font-medium text-muted-foreground">
                  Idle unmount (minutes)
                </Text>
                <SettingsShortInput
                  value={idleMinutesDraft()}
                  onChange={idleMinutesDraft.set}
                  placeholder="45"
                  width={148}
                  testID="settings-layerfs-idle-minutes"
                />
              </View>
              <UiButton
                size="md"
                variant="secondary"
                label={pathsSaving() ? "Saving…" : "Save LayerFS settings"}
                disabled={pathsSaving() || props.settingsLoading}
                leading={pathsSaving() ? <Spinner class="size-3.5" /> : undefined}
                onPress={() => void savePaths()}
                testID="settings-layerfs-save-paths"
              />
            </View>
          </View>
        </SettingsRow>

        <If when={canRefreshProjects()}>
          <Separator class="bg-border/50" />
          <SettingsRow
            scope="environment"
            testID="settings-layerfs-refresh-base-row"
            title="Project base snapshots"
            description="Initialize LayerFS base snapshots asynchronously or non-destructively refresh them without mutating active thread branches."
          >
            <View class="gap-2" testID="settings-layerfs-project-list">
              <Each of={props.projects} key={(project) => project.id}>
                {(project) => {
                  const feedback = () => refreshFeedbackByProject()[project().id] ?? null;
                  const status = () => projectStatusById()[project().id] ?? null;
                  const statusLoading = () => projectStatusLoadingById()[project().id] === true;
                  const badge = () => formatLayerfsProjectStatusBadge(status(), statusLoading());
                  const busy = () => refreshProjectId(project().id);
                  const initializing = () => initProjectBusy(project().id);
                  return (
                    <View
                      class="gap-1 rounded-md border border-border/50 bg-muted/20 px-3 py-2"
                      testID={`settings-layerfs-project-${project().id}`}
                    >
                      <View class="flex-row items-center justify-between gap-2">
                        <View class="min-w-0 flex-1 gap-0.5">
                          <View class="flex-row items-center gap-2">
                            <Text class="truncate text-sm font-medium text-foreground">
                              {project().title}
                            </Text>
                            <Badge
                              label={badge().label}
                              variant={badgeVariantForTone(badge().tone)}
                              class={badgeToneClass(badge().tone)}
                              testID={`settings-layerfs-project-status-${project().id}`}
                            />
                          </View>
                          <Text class="truncate font-mono text-xs text-muted-foreground">
                            {project().workspaceRoot}
                          </Text>
                        </View>
                        <View class="flex-row items-center gap-1.5">
                          <If when={props.registry?.initProjectLayerfsBase !== undefined}>
                            <UiButton
                              size="sm"
                              variant="secondary"
                              label={initializing() ? "Initializing…" : "Initialize Base"}
                              disabled={initializing() || busy()}
                              leading={
                                initializing() ? (
                                  <Spinner class="size-3.5" />
                                ) : (
                                  <UiIcon name="play" class="size-3.5 shrink-0 tint-foreground" />
                                )
                              }
                              onPress={() => void initProjectBase(project())}
                              testID={`settings-layerfs-init-${project().id}`}
                            />
                          </If>
                          <UiButton
                            size="sm"
                            variant="secondary"
                            label={busy() ? "Refreshing…" : "Refresh Base"}
                            disabled={busy() || initializing()}
                            leading={
                              busy() ? (
                                <Spinner class="size-3.5" />
                              ) : (
                                <UiIcon name="refresh" class="size-3.5 shrink-0 tint-foreground" />
                              )
                            }
                            onPress={() => void refreshProjectBase(project())}
                            testID={`settings-layerfs-refresh-${project().id}`}
                          />
                        </View>
                      </View>
                      <If when={status()?.state === "failed" && badge().detail !== null}>
                        <Text
                          testID={`settings-layerfs-init-error-${project().id}`}
                          class="text-xs text-destructive"
                        >
                          {badge().detail}
                        </Text>
                      </If>
                      <If when={feedback() !== null}>
                        <Text
                          testID={`settings-layerfs-refresh-feedback-${project().id}`}
                          class="text-xs"
                          classList={{
                            "text-emerald-700 dark:text-emerald-300": feedback()?.kind === "success",
                            "text-destructive": feedback()?.kind === "error",
                          }}
                        >
                          {feedback()?.message}
                        </Text>
                      </If>
                    </View>
                  );
                }}
              </Each>
            </View>
          </SettingsRow>
        </If>

        <If
          when={
            layerfsAvailable() &&
            props.activeEnvironmentId !== null &&
            props.registry?.compactLayerfsStore !== undefined
          }
        >
          <Separator class="bg-border/50" />
          <SettingsRow
            scope="environment"
            testID="settings-layerfs-compact-row"
            title="Store maintenance"
            description="Reclaim dead bytes from removed branches and old snapshots inside the LayerFS SQLite store."
            control={
              <UiButton
                size="sm"
                variant="secondary"
                label={compacting() ? "Compacting…" : "Compact Store"}
                disabled={compacting()}
                leading={
                  compacting() ? (
                    <Spinner class="size-3.5" />
                  ) : (
                    <UiIcon name="archive" class="size-3.5 shrink-0 tint-foreground" />
                  )
                }
                onPress={() => void compactStore()}
                testID="settings-layerfs-compact-store"
              />
            }
          >
            <If when={compactFeedback() !== null}>
              <Text
                testID="settings-layerfs-compact-feedback"
                class="text-xs"
                classList={{
                  "text-emerald-700 dark:text-emerald-300": compactFeedback()?.kind === "success",
                  "text-destructive": compactFeedback()?.kind === "error",
                }}
              >
                {compactFeedback()?.message}
              </Text>
            </If>
          </SettingsRow>
        </If>
          </>
        </If>
      </SettingsGroup>
    </View>
  );
}
