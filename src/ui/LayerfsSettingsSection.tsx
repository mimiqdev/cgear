import type { ViewRef } from "nsh";
import { computed, effect, linkedSignal, signal, Text, View } from "nsh";
import { Badge, Separator, Spinner } from "nsh-shadcn";

import type {
  EnvironmentId,
  ProjectId,
  ProjectShell,
  ServerSettings,
  WorkspaceBackendCapabilities,
  WorkspaceBackendKind,
} from "../contracts";
import type { ClientRegistry } from "../runtime";
import { UiIcon } from "./icons";
import {
  WORKSPACE_BACKEND_OPTIONS,
  formatLayerfsCapabilityStatus,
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
  highlighted?: boolean;
  onTargetRef?: (id: SettingsTargetId, el: ViewRef | null) => void;
  onChangeDefaultBackend: (backend: WorkspaceBackendKind) => void;
  onSaveLayerfsPaths: (patch: {
    layerfsBin: string | null;
    layerfsRoot: string | null;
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
  const pathsSaving = signal(false);
  const pathsError = signal<string | null>(null);
  const pathsSuccess = signal<string | null>(null);

  const refreshingByProject = signal<Record<string, boolean>>({});
  const refreshFeedbackByProject = signal<Record<string, RefreshProjectFeedback>>({});

  let probeSeq = 0;
  let sectionGen = 0;
  let lastScopeKey: string | null = null;

  const isStale = (envId: EnvironmentId, gen: number) =>
    gen !== sectionGen ||
    props.isAllMachinesScope === true ||
    props.activeEnvironmentId !== envId;

  const loadCapabilities = async (envId: EnvironmentId, gen: number) => {
    if (!props.registry || props.isAllMachinesScope === true) return;
    const seq = ++probeSeq;
    probeLoading.set(true);
    probeError.set(null);
    try {
      const caps = await props.registry.getWorkspaceBackends(envId);
      if (seq !== probeSeq || isStale(envId, gen)) return;
      capabilities.set(caps);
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
      const saved = await props.onSaveLayerfsPaths({
        layerfsBin: normalizeOptionalString(layerfsBinDraft()),
        layerfsRoot: normalizeOptionalString(layerfsRootDraft()),
      });
      if (isStale(envId, gen)) return;
      if (saved !== null) {
        layerfsBinDraft.set(saved.layerfsBin ?? "");
        layerfsRootDraft.set(saved.layerfsRoot ?? "");
        pathsSuccess.set(
          "Saved LayerFS paths. Restart cgear for binary or root changes to take effect.",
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

  const refreshProjectId = (id: ProjectId) => refreshingByProject()[id] === true;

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

        <SettingsRow
          scope="environment"
          showScopeBadge={props.showScopeBadge}
          testID="settings-layerfs-paths-row"
          title="Optional LayerFS paths"
          description="Changes to LayerFS binary or root take effect after restarting cgear."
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
              <UiButton
                size="md"
                variant="secondary"
                label={pathsSaving() ? "Saving…" : "Save LayerFS paths"}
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
            title="Refresh Base snapshots"
            description="Non-destructively updates each project's LayerFS base snapshot without mutating active thread branches."
          >
            <View class="gap-2" testID="settings-layerfs-project-list">
              <Each of={props.projects} key={(project) => project.id}>
                {(project) => {
                  const feedback = () => refreshFeedbackByProject()[project().id] ?? null;
                  const busy = () => refreshProjectId(project().id);
                  return (
                    <View
                      class="gap-1 rounded-md border border-border/50 bg-muted/20 px-3 py-2"
                      testID={`settings-layerfs-project-${project().id}`}
                    >
                      <View class="flex-row items-center justify-between gap-2">
                        <View class="min-w-0 flex-1 gap-0.5">
                          <Text class="truncate text-sm font-medium text-foreground">
                            {project().title}
                          </Text>
                          <Text class="truncate font-mono text-xs text-muted-foreground">
                            {project().workspaceRoot}
                          </Text>
                        </View>
                        <UiButton
                          size="sm"
                          variant="secondary"
                          label={busy() ? "Refreshing…" : "Refresh Base"}
                          disabled={busy()}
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
          </>
        </If>
      </SettingsGroup>
    </View>
  );
}
