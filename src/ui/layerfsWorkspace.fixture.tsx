import { mount, Scroll, signal, Text, View } from "nsh";
import { Toaster } from "nsh-shadcn";

import type {
  EnvironmentId,
  ProjectId,
  ProjectShell,
  ServerSettings,
  ThreadId,
  WorkspaceBackendCapabilities,
  WorkspaceBinding,
} from "../contracts";
import { LayerfsSettingsSection } from "./LayerfsSettingsSection";
import {
  LayerfsMountErrorBanner,
  LayerfsWorkspaceActions,
} from "./LayerfsWorkspaceActions";
import { UiButton } from "./primitives";
import { DEFAULT_SERVER_SETTINGS } from "./settings/settingsSaveHelpers";

const ENV_ID = "env-layerfs-test" as EnvironmentId;
const PROJECT_ID = "proj-layerfs-1" as ProjectId;
const THREAD_ID = "thread-layerfs-1" as ThreadId;

const PROJECTS: ProjectShell[] = [
  {
    id: PROJECT_ID,
    title: "CGear Repo",
    workspaceRoot: "/repos/cgear",
    defaultModelSelection: null,
    createdAt: "2027-01-01T00:00:00Z",
    updatedAt: "2027-01-01T00:00:00Z",
    archivedAt: null,
  },
];

const INITIAL_WORKSPACE: WorkspaceBinding = {
  mode: "worktree",
  backend: "layerfs",
  rootPath: "/data/layerfs-mounts/t1",
  branch: "feat/layerfs-ui",
  layerfs: {
    store: "cgear",
    storeKind: "sqlite",
    project: "cgear",
    branch: "topic/1/worker-1",
    parentBranch: "topic/1",
    workspaceHandle: "ws-1",
    lastCommitId: "1234567890abcdef",
  },
};

export function LayerfsWorkspaceFixture() {
  const mode = signal<"available" | "unavailable" | "all-machines">("available");
  const settings = signal<ServerSettings>({
    ...DEFAULT_SERVER_SETTINGS,
    defaultWorkspaceBackend: "git-worktree",
    layerfsBin: "/usr/local/bin/layerfs",
    layerfsRoot: "/var/lib/layerfs",
  });
  const workspace = signal<WorkspaceBinding>(INITIAL_WORKSPACE);
  const lastAction = signal("none");
  const envId = signal<EnvironmentId>(ENV_ID);
  const exportShouldConflict = signal(false);
  let pendingSaveResolve: ((saved: ServerSettings) => void) | null = null;
  const deferNextSave = signal(false);

  const capabilities = (): WorkspaceBackendCapabilities =>
    mode() === "available"
      ? {
          gitWorktree: true,
          layerfs: {
            available: true,
            version: "2.0.2",
            mountRoute: "fuse-user",
            binaryPath: "/usr/local/bin/layerfs",
          },
        }
      : {
          gitWorktree: true,
          layerfs: {
            available: false,
            reason: "layerfs binary not found on PATH",
          },
        };

  const registry = {
    getWorkspaceBackends: async () => capabilities(),
    getProjectLayerfsStatus: async (_env: EnvironmentId, projectId: ProjectId) => ({
      projectId,
      state: "idle" as const,
    }),
    initProjectLayerfsBase: async (_env: EnvironmentId, projectId: ProjectId) => {
      lastAction.set(`init:${projectId}`);
      return {
        projectId,
        state: "ready" as const,
        commit: "aabbccddeeff0011",
      };
    },
    compactLayerfsStore: async (_env: EnvironmentId) => {
      lastAction.set("compact:cgear");
      return {
        store: "cgear",
        outcome: "compacted",
        freedBytes: 3 * 1024 * 1024,
        storeBytesBefore: 12 * 1024 * 1024,
        storeBytesAfter: 9 * 1024 * 1024,
      };
    },
    refreshProjectLayerfsBase: async (_env: EnvironmentId, projectId: ProjectId) => {
      lastAction.set(`refresh:${projectId}`);
      return { projectId, commit: "fedcba9876543210" };
    },
    remountThreadWorkspace: async (_env: EnvironmentId, threadId: ThreadId) => {
      lastAction.set(`remount:${threadId}`);
      const next: WorkspaceBinding = {
        ...workspace(),
        layerfs: {
          ...workspace().layerfs!,
          lastCommitId: "deadbeef12345678",
        },
      };
      workspace.set(next);
      return { workspace: next };
    },
    exportThreadLayerfsGitBranch: async (
      _env: EnvironmentId,
      threadId: ThreadId,
      request?: { targetBranch?: string; force?: boolean },
    ) => {
      const branch = request?.targetBranch ?? "feat/layerfs-ui";
      if (exportShouldConflict() && branch === "feat/layerfs-ui") {
        const err = new Error("Branch 'feat/layerfs-ui' already exists in the host repository.") as Error & { code: string };
        err.code = "branch_already_exists";
        throw err;
      }
      lastAction.set(`export:${threadId}:${branch}`);
      return {
        branch,
        headSha: "0123456789abcdef",
        sourceMount: "/data/layerfs-mounts/t1",
      };
    },
  };

  const switchMode = (next: "available" | "unavailable" | "all-machines") => {
    mode.set(next);
    // Bump env key to force capability re-probe in fixture.
    envId.set(
      (next === "available"
        ? ENV_ID
        : next === "unavailable"
          ? `${ENV_ID}-off`
          : `${ENV_ID}-all`) as EnvironmentId,
    );
  };

  const switchToEnvB = () => {
    settings.set({
      ...DEFAULT_SERVER_SETTINGS,
      defaultWorkspaceBackend: "git-worktree",
      layerfsBin: "/opt/env-b/layerfs",
      layerfsRoot: "/opt/env-b/root",
      layerfsIdleUnmountMinutes: 0,
    });
    envId.set("env-b" as EnvironmentId);
    lastAction.set("switched:env-b");
  };

  const resolvePendingSave = () => {
    const fn = pendingSaveResolve;
    pendingSaveResolve = null;
    if (fn) {
      fn({
        ...DEFAULT_SERVER_SETTINGS,
        layerfsBin: "/opt/stale-env-a/layerfs",
        layerfsRoot: "/opt/stale-env-a/root",
      });
      lastAction.set("resolved:stale-save");
    }
  };

  return (
    <Scroll class="flex-1 bg-background p-4">
      <Toaster />
      <View class="gap-4">
        <View class="flex-row flex-wrap items-center gap-2">
          <UiButton
            size="sm"
            variant="secondary"
            label="Mode Available"
            testID="fixture-mode-available"
            onPress={() => switchMode("available")}
          />
          <UiButton
            size="sm"
            variant="secondary"
            label="Mode Unavailable"
            testID="fixture-mode-unavailable"
            onPress={() => switchMode("unavailable")}
          />
          <UiButton
            size="sm"
            variant="secondary"
            label="Mode All Machines"
            testID="fixture-mode-all-machines"
            onPress={() => switchMode("all-machines")}
          />
          <UiButton
            size="sm"
            variant="secondary"
            label="Defer Save"
            testID="fixture-defer-save"
            onPress={() => deferNextSave.set(true)}
          />
          <UiButton
            size="sm"
            variant="secondary"
            label="Switch Env B"
            testID="fixture-switch-env-b"
            onPress={switchToEnvB}
          />
          <UiButton
            size="sm"
            variant="secondary"
            label="Resolve Stale Save"
            testID="fixture-resolve-stale-save"
            onPress={resolvePendingSave}
          />
          <UiButton
            size="sm"
            variant="secondary"
            label="Toggle Export Conflict"
            testID="fixture-toggle-export-conflict"
            onPress={() => exportShouldConflict.update((v) => !v)}
          />
          <Text testID="fixture-last-action">{lastAction()}</Text>
        </View>

        <LayerfsSettingsSection
          registry={registry}
          activeEnvironmentId={envId()}
          isAllMachinesScope={mode() === "all-machines"}
          projects={PROJECTS}
          settingsBase={settings()}
          settingsLoading={false}
          onChangeDefaultBackend={(defaultWorkspaceBackend) => {
            lastAction.set(`backend:${defaultWorkspaceBackend}`);
            settings.update((prev) => ({ ...prev, defaultWorkspaceBackend }));
          }}
          onSaveLayerfsPaths={async (patch) => {
            lastAction.set(`save:${patch.layerfsBin ?? ""}:${patch.layerfsRoot ?? ""}:${patch.layerfsIdleUnmountMinutes}`);
            if (deferNextSave()) {
              deferNextSave.set(false);
              return new Promise<ServerSettings>((resolve) => {
                pendingSaveResolve = resolve;
              });
            }
            const next = { ...settings(), ...patch };
            settings.set(next);
            return next;
          }}
        />

        <LayerfsWorkspaceActions
          workspace={workspace()}
          registry={registry}
          environmentId={envId()}
          threadId={THREAD_ID}
        />

        <LayerfsMountErrorBanner
          error="workspace_mount_broken: transport endpoint not connected"
          registry={registry}
          environmentId={envId()}
          threadId={THREAD_ID}
        />
      </View>
    </Scroll>
  );
}

mount(LayerfsWorkspaceFixture);
