import { mount, Scroll, signal, Text, View } from "nsh";
import { Button as BaseButton } from "nsh/base";
import { Toaster } from "nsh-shadcn";

import type { EnvironmentId, FsBrowseResult, ProjectShell } from "../contracts";
import type { ClientRegistry, ConnectionState } from "../runtime";
import { AddProjectDialog } from "./AddProjectDialog";
import { ProvidersSection } from "./settings/ProvidersSection";
import { DEFAULT_SERVER_SETTINGS } from "./settings/settingsSaveHelpers";

const ENV_ID = "env-1" as EnvironmentId;

const FS_TREE: Record<string, FsBrowseResult> = {
  __default__: {
    path: "/Users/dev",
    parentPath: "/Users",
    entries: [
      { name: "alpha", path: "/Users/dev/alpha", isDir: true, isGitRepo: false },
      { name: "cgear", path: "/Users/dev/cgear", isDir: true, isGitRepo: true },
      { name: "projects", path: "/Users/dev/projects", isDir: true, isGitRepo: false },
      { name: "proto", path: "/Users/dev/proto", isDir: true, isGitRepo: true },
      { name: "docs", path: "/Users/dev/docs", isDir: true, isGitRepo: false },
    ],
  },
  "/Users/dev": {
    path: "/Users/dev",
    parentPath: "/Users",
    entries: [
      { name: "alpha", path: "/Users/dev/alpha", isDir: true, isGitRepo: false },
      { name: "cgear", path: "/Users/dev/cgear", isDir: true, isGitRepo: true },
      { name: "projects", path: "/Users/dev/projects", isDir: true, isGitRepo: false },
      { name: "proto", path: "/Users/dev/proto", isDir: true, isGitRepo: true },
      { name: "docs", path: "/Users/dev/docs", isDir: true, isGitRepo: false },
    ],
  },
  "/Users/dev/projects": {
    path: "/Users/dev/projects",
    parentPath: "/Users/dev",
    entries: [
      { name: "web-app", path: "/Users/dev/projects/web-app", isDir: true, isGitRepo: true },
    ],
  },
  "/Users": {
    path: "/Users",
    parentPath: "/",
    entries: [{ name: "dev", path: "/Users/dev", isDir: true, isGitRepo: false }],
  },
  "~": {
    path: "/Users/dev",
    parentPath: "/Users",
    entries: [
      { name: "alpha", path: "/Users/dev/alpha", isDir: true, isGitRepo: false },
      { name: "cgear", path: "/Users/dev/cgear", isDir: true, isGitRepo: true },
      { name: "projects", path: "/Users/dev/projects", isDir: true, isGitRepo: false },
    ],
  },
  "~/.gemini": {
    path: "/Users/dev/.gemini",
    parentPath: "/Users/dev",
    entries: [
      { name: "antigravity", path: "/Users/dev/.gemini/antigravity", isDir: true, isGitRepo: false },
    ],
  },
  "/work": {
    path: "/work",
    parentPath: "/",
    entries: [
      { name: "projects", path: "/work/projects", isDir: true, isGitRepo: false },
      { name: "sandbox", path: "/work/sandbox", isDir: true, isGitRepo: false },
    ],
  },
  "/work/projects": {
    path: "/work/projects",
    parentPath: "/work",
    entries: [
      { name: "demo", path: "/work/projects/demo", isDir: true, isGitRepo: true },
    ],
  },
};

export default function ServerDirectoryBrowserFixture() {
  const mode = signal<"add-project" | "providers">("add-project");
  const dialogEnvId = signal<EnvironmentId | null>(null);
  const connState = signal<ConnectionState>("connected");
  const browseCalls = signal<string[]>([]);
  const submittedProjects = signal<string[]>([]);
  const failNextBrowse = signal(false);
  const holdWorkBrowse = signal(false);
  const heldBrowseCount = signal(0);
  const agyGeminiDir = signal("~/.gemini");
  const projects = signal<ProjectShell[]>([
    {
      id: "proj-existing",
      title: "cgear",
      workspaceRoot: "/Users/dev/cgear",
      createdAt: "2026-12-01T00:00:00Z",
      archivedAt: null,
    } as ProjectShell,
  ]);

  const fakeRegistry = {
    allEnvironmentEntries: () => [
      {
        environmentId: ENV_ID,
        saved: {
          id: ENV_ID,
          displayName: "Dev Box",
          host: "127.0.0.1",
          port: 7319,
          useTls: false,
          token: "tok",
        },
        store: {
          projects: () => projects(),
          connectionState: () => connState(),
        },
      },
    ],
    activeEnvironmentId: () => ENV_ID,
    activeProjectId: () => null,
    browseFilesystem: async (_envId: EnvironmentId, targetPath?: string) => {
      const key = targetPath ?? "__default__";
      browseCalls.update((prev) => [...prev, key]);
      if (failNextBrowse()) {
        failNextBrowse.set(false);
        throw new Error("Simulated browse failure");
      }
      if (holdWorkBrowse() && key === "/work") {
        heldBrowseCount.update((n) => n + 1);
        await new Promise<void>((resolve) => {
          setTimeout(resolve, 400);
        });
      }
      const hit = FS_TREE[key];
      if (!hit) {
        throw new Error(`directory does not exist: ${key}`);
      }
      return hit;
    },
    dispatchCommand: async (_envId: EnvironmentId, cmd: { type: string; workspaceRoot?: string; title?: string }) => {
      if (cmd.type === "projectCreate") {
        submittedProjects.update((prev) => [
          ...prev,
          `${cmd.title ?? ""}|${cmd.workspaceRoot ?? ""}`,
        ]);
      }
      return { status: "accepted" };
    },
    selectEnvironmentProjectThread: () => undefined,
  } as unknown as ClientRegistry;

  return (
    <View class="flex-1 bg-background p-4 gap-3">
      <Toaster />
      <Text testID="browse-calls">{browseCalls().join(",") || "NONE"}</Text>
      <Text testID="browse-call-count">{String(browseCalls().length)}</Text>
      <Text testID="held-browse-count">{String(heldBrowseCount())}</Text>
      <Text testID="submitted-projects">{submittedProjects().join(";") || "NONE"}</Text>
      <Text testID="agy-dir-value">{agyGeminiDir()}</Text>
      <View class="flex-row gap-2">
        <BaseButton
          testID="switch-to-providers"
          onPress={() => {
            dialogEnvId.set(null);
            mode.set("providers");
          }}
        >
          <Text>providers</Text>
        </BaseButton>
        <BaseButton
          testID="switch-to-add-project"
          onPress={() => {
            mode.set("add-project");
            dialogEnvId.set(ENV_ID);
          }}
        >
          <Text>add-project</Text>
        </BaseButton>
        <BaseButton
          testID="toggle-offline"
          onPress={() =>
            connState.update((s) => (s === "connected" ? "disconnected" : "connected"))
          }
        >
          <Text>offline</Text>
        </BaseButton>
        <BaseButton testID="arm-browse-error" onPress={() => failNextBrowse.set(true)}>
          <Text>arm-error</Text>
        </BaseButton>
        <BaseButton testID="hold-work-browse" onPress={() => holdWorkBrowse.set(true)}>
          <Text>hold-work</Text>
        </BaseButton>
      </View>

      <If when={mode() === "add-project"}>
        <AddProjectDialog
          registry={fakeRegistry}
          environmentId={dialogEnvId()}
          onClose={() => dialogEnvId.set(null)}
        />
      </If>

      <If when={mode() === "providers"}>
        <Scroll class="flex-1 min-h-0">
          <ProvidersSection
            registry={fakeRegistry}
            activeEnvironmentId={ENV_ID}
            providersConfig={{
              antigravity: {
                driver: "antigravity",
                enabled: true,
                options: { geminiDir: agyGeminiDir() },
              },
            }}
            settingsLoaded={true}
            providers={[]}
            providersRefreshingAll={false}
            refreshingProviderId={null}
            providersError={null}
            providersSuccess={null}
            settingsLoading={false}
            highlightedTargetId={null}
            onTargetRef={() => undefined}
            onRefreshAll={() => undefined}
            onRefreshProvider={() => undefined}
            onSaveProviders={async (update) => {
              const next = update({
                antigravity: {
                  driver: "antigravity",
                  enabled: true,
                  options: { geminiDir: agyGeminiDir() },
                },
              });
              agyGeminiDir.set(next.antigravity?.options?.geminiDir ?? "");
              return { ...DEFAULT_SERVER_SETTINGS, providers: next };
            }}
          />
        </Scroll>
      </If>
    </View>
  );
}

mount(ServerDirectoryBrowserFixture);
