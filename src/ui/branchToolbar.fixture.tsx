import { cleanup, keymap, mount, signal, Storage, Text, View } from "nsh";
import { Button } from "nsh/base";

import type {
  EnvironmentDescriptor,
  GitBranchInfo,
  GitBranchesSnapshot,
  GitStatusSnapshot,
  ProjectShell,
  ThreadDetail,
  ThreadShell,
} from "../contracts";
import { ClientRegistry, type VcsBranchesOptions } from "../runtime";
import { BranchToolbar } from "./BranchToolbar";

const envADescriptor: EnvironmentDescriptor = {
  environmentId: "env-a",
  name: "Host A",
  version: "0.1.0",
  protocolVersion: 1,
  listenAddr: "127.0.0.1:7351",
  requiresPairing: true,
  providers: [],
};

const envBDescriptor: EnvironmentDescriptor = {
  environmentId: "env-b",
  name: "Host B",
  version: "0.1.0",
  protocolVersion: 1,
  listenAddr: "127.0.0.1:7352",
  requiresPairing: true,
  providers: [],
};

const projectA: ProjectShell = {
  id: "proj-a",
  title: "Alpha Repo",
  workspaceRoot: "/tmp/repo-a",
  defaultModelSelection: null,
  createdAt: "2026-12-23T00:00:00Z",
  updatedAt: "2026-12-23T00:00:00Z",
  archivedAt: null,
};

const projectB: ProjectShell = {
  id: "proj-b",
  title: "Beta Repo",
  workspaceRoot: "/tmp/repo-b",
  defaultModelSelection: null,
  createdAt: "2026-12-23T00:00:00Z",
  updatedAt: "2026-12-23T00:00:00Z",
  archivedAt: null,
};

function makeThread(
  id: string,
  projectId: string,
  title: string,
  branch: string,
): ThreadShell {
  return {
    id,
    projectId,
    title,
    createdBy: "user",
    creationSource: "client",
    providerInstanceId: "codex",
    modelSelection: { instanceId: "codex", model: "gpt-5" },
    runtimeMode: "approval-required",
    interactionMode: "default",
    lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: id },
    status: "idle",
    activeRunId: null,
    latestRunId: null,
    activeProviderThreadId: null,
    pendingRequestCount: 0,
    itemCount: 0,
    lastError: null,
    latestMessagePreview: null,
    createdAt: "2026-12-23T00:00:00Z",
    updatedAt: "2026-12-23T00:00:00Z",
    archivedAt: null,
    workspace: {
      mode: "shared",
      backend: "git-worktree",
      rootPath: `/tmp/${projectId}`,
      branch,
    },
  };
}

function makeDetail(thread: ThreadShell): ThreadDetail {
  return {
    thread,
    runs: [],
    items: [],
    pendingRequests: [],
    delegatedTasks: [],
    checkpoints: [],
    seq: 2,
  };
}

function emptyStatus(branch?: string): GitStatusSnapshot {
  return {
    rootPath: "/tmp/repo-a",
    ...(branch !== undefined ? { branch } : {}),
    hasPrimaryRemote: true, isDefaultRef: false, hasUpstream: false, aheadOfDefaultCount: 0,
    ahead: 0,
    behind: 0,
    entries: [],
  };
}

function asciiLower(value: string): string {
  return value.replace(/[A-Z]/g, (char) => char.toLowerCase());
}

function seedDatasets(): Map<string, GitBranchInfo[]> {
  const datasets = new Map<string, GitBranchInfo[]>();

  const a1: GitBranchInfo[] = [];
  for (let index = 1; index <= 50; index += 1) {
    a1.push({
      name: `feature/${String(index).padStart(3, "0")}`,
      current: false, isDefault: false, worktreePath: index === 2 ? "/tmp/other tree" : index === 3 || index === 4 ? "/tmp/owner" : index === 5 ? "/tmp/shared" : null,
      isRemote: false,
    });
  }
  a1.push({
    name: "main",
    current: true, isDefault: false, worktreePath: null,
    isRemote: false,
    upstreamRef: "origin/main",
    headSha: "abc1234",
  });
  a1.push({
    name: "release/v1",
    current: false, isDefault: false, worktreePath: null,
    isRemote: false,
    upstreamRef: "origin/release/v1",
  });
  a1.push({
    name: "origin/feature/001",
    current: false, isDefault: false, worktreePath: null,
    isRemote: true,
    remoteName: "origin",
  });
  a1.push({
    name: "origin/main",
    current: false, isDefault: false, worktreePath: null,
    isRemote: true,
    remoteName: "origin",
  });
  datasets.set("env-a:t-a1", a1);
  datasets.set("env-a:owner", [{name: "feature/003", current: true, isDefault: false, worktreePath: "/tmp/owner", isRemote: false}]);

  datasets.set("env-a:t-a2", [
    { name: "alpha", current: false, isDefault: false, worktreePath: null, isRemote: false },
    {
      name: "feature/alpha",
      current: false, isDefault: false, worktreePath: null,
      isRemote: false,
      upstreamRef: "origin/feature/alpha",
    },
    {
      name: "main",
      current: true, isDefault: true, worktreePath: null,
      isRemote: false,
      upstreamRef: "origin/main",
      headSha: "abc1234",
    },
    {
      name: "origin/alpha",
      current: false, isDefault: false, worktreePath: null,
      isRemote: true,
      remoteName: "origin",
    },
    {
      name: "origin/main",
      current: false, isDefault: false, worktreePath: null,
      isRemote: true,
      remoteName: "origin",
    },
  ]);

  datasets.set("env-b:t-a2", [
    { name: "beta-main", current: true, isDefault: false, worktreePath: null, isRemote: false },
    { name: "beta-feature", current: false, isDefault: false, worktreePath: null, isRemote: false },
    {
      name: "origin/beta-main",
      current: false, isDefault: false, worktreePath: null,
      isRemote: true,
      remoteName: "origin",
    },
  ]);

  return datasets;
}

export function BranchToolbarFixture() {
  const registry = new ClientRegistry();
  const ready = signal(false);
  const envAId = signal<string | null>(null);
  const envBId = signal<string | null>(null);
  const lastRequest = signal("");
  const requestLog = signal<string[]>([]);
  const checkoutLog = signal<string[]>([]);
  const heldListCount = signal(0);
  const heldCheckoutCount = signal(0);
  const actionLog = signal<string[]>([]);

  const datasets = seedDatasets();
  let failListCount = 0;
  let holdListCount = 0;
  let failCheckoutCount = 0;
  let holdCheckoutCount = 0;
  const deferredLists: Array<{
    snapshot: GitBranchesSnapshot;
    resolve: () => void;
    reject: (error: Error) => void;
  }> = [];
  const deferredCheckouts: Array<{
    resolve: () => void;
    reject: (error: Error) => void;
  }> = [];

  const pushAction = (entry: string) => {
    actionLog.update((list) => [...list.slice(-10), entry]);
  };

  const buildSnapshot = (
    envId: string,
    threadId: string,
    options: VcsBranchesOptions,
  ): GitBranchesSnapshot => {
    const all = datasets.get(`${envId}:${threadId}`) ?? [];
    const kind = options.refKind ?? "local";
    const query = (options.query ?? "").trim();
    let refs: GitBranchInfo[];
    if (kind === "local") {
      refs = all.filter((branch) => branch.isRemote !== true);
      if (query !== "" && options.includeMatchingRemoteRefs === true) {
        refs = [...refs, ...all.filter((branch) => branch.isRemote === true)];
      }
    } else if (kind === "remote") {
      refs = all.filter((branch) => branch.isRemote === true);
    } else {
      refs = all.slice();
    }
    if (query !== "") {
      const needle = asciiLower(query);
      refs = refs.filter((branch) => asciiLower(branch.name).includes(needle));
    }
    const current = all.find(
      (branch) => branch.current === true && branch.isRemote !== true,
    )?.name;
    const total = refs.length;
    const cursor = options.cursor ?? 0;
    const limit = options.limit ?? 0;
    const start = Math.min(cursor, total);
    const end = limit <= 0 ? total : Math.min(total, start + limit);
    const branches = refs.slice(start, end);
    const hasMore = end < total;
    return {
      isRepo: true, refsRevision: 1, hasPrimaryRemote: true,
      ...(current !== undefined ? { current } : {}),
      branches,
      hasMore,
      ...(hasMore ? { nextCursor: end } : {}),
      totalCount: total,
    };
  };

  const applyCheckout = (
    envId: string,
    threadId: string,
    branchName: string,
    create: boolean,
  ) => {
    const key = `${envId}:${threadId}`;
    const list = datasets.get(key);
    if (list === undefined) return;
    const existing = list.find((branch) => !branch.isRemote && branch.name === branchName);
    if (existing === undefined) {
      if (!create) return;
      list.push({ name: branchName, current: false, isDefault: false, worktreePath: null, isRemote: false });
    }
    for (const branch of list) {
      if (!branch.isRemote) branch.current = branch.name === branchName;
    }
    for (const branch of list) {
      if (branch.isRemote) branch.current = false;
    }
  };

  registry.listVcsBranches = async (
    envId,
    threadId,
    _signal,
    options,
  ): Promise<GitBranchesSnapshot> => {
    const requestOptions = options ?? {};
    const summary = `${envId}|${threadId}|${JSON.stringify(requestOptions)}|keys:${Object.keys(
      requestOptions,
    ).join(",")}`;
    lastRequest.set(summary);
    requestLog.update((list) => [...list.slice(-20), summary]);
    if (failListCount > 0) {
      failListCount -= 1;
      throw new Error("branches unavailable");
    }
    const snapshot = buildSnapshot(envId, threadId, requestOptions);
    if (holdListCount > 0) {
      holdListCount -= 1;
      heldListCount.update((count) => count + 1);
      return await new Promise<GitBranchesSnapshot>((resolve, reject) => {
        deferredLists.push({
          snapshot,
          resolve: () => {
            heldListCount.update((count) => Math.max(0, count - 1));
            resolve(snapshot);
          },
          reject: (error) => {
            heldListCount.update((count) => Math.max(0, count - 1));
            reject(error);
          },
        });
      });
    }
    return snapshot;
  };

  registry.checkoutVcsBranch = async (
    envId,
    threadId,
    branchName,
    create,
  ): Promise<GitStatusSnapshot> => {
    const entry = `${envId}|${threadId}|${branchName}|${create === true ? "create" : "checkout"}`;
    checkoutLog.update((list) => [...list.slice(-20), entry]);
    if (failCheckoutCount > 0) {
      failCheckoutCount -= 1;
      throw new Error("checkout unavailable");
    }
    const complete = () => {
      applyCheckout(envId, threadId, branchName, create === true);
      return emptyStatus(branchName);
    };
    if (holdCheckoutCount > 0) {
      holdCheckoutCount -= 1;
      heldCheckoutCount.update((count) => count + 1);
      return await new Promise<GitStatusSnapshot>((resolve, reject) => {
        deferredCheckouts.push({
          resolve: () => {
            heldCheckoutCount.update((count) => Math.max(0, count - 1));
            resolve(complete());
          },
          reject: (error) => {
            heldCheckoutCount.update((count) => Math.max(0, count - 1));
            reject(error);
          },
        });
      });
    }
    return complete();
  };

  const setup = async () => {
    await Storage.clear();
    const savedA = await registry.pairAndConnect({
      host: "127.0.0.1",
      port: 7351,
      useTls: false,
      code: "pair-a",
      deviceLabel: "Branch Fixture A",
    });
    const savedB = await registry.pairAndConnect({
      host: "127.0.0.1",
      port: 7352,
      useTls: false,
      code: "pair-b",
      deviceLabel: "Branch Fixture B",
    });
    envAId.set(savedA.environmentId);
    envBId.set(savedB.environmentId);

    const threadA1 = makeThread("t-a1", "proj-a", "Alpha One", "main");
    const threadA2 = makeThread("t-a2", "proj-a", "Alpha Two", "feature/alpha");
    const owner = makeThread("owner", "proj-a", "Other worktree", "feature/003");
    owner.workspace = {mode:"worktree", backend:"git-worktree", rootPath:"/tmp/owner", branch:"feature/003"};
    const shared = ["shared-one", "shared-two"].map(id => {
      const thread = makeThread(id, "proj-a", id, "feature/005");
      thread.workspace = { mode: "shared", backend: "git-worktree", rootPath: "/tmp/shared", branch: "feature/005" };
      return thread;
    });
    const storeA = registry.getStore(savedA.environmentId)!;
    storeA.applyShellMessage({
      type: "snapshot",
      seq: 10,
      projects: [projectA],
      threads: [threadA1, threadA2, owner, ...shared],
    });
    storeA.applyThreadMessage("owner", {type:"snapshot", seq:2, detail:makeDetail(owner)});
    storeA.applyThreadMessage("t-a1", {
      type: "snapshot",
      seq: 2,
      detail: makeDetail(threadA1),
    });
    storeA.applyThreadMessage("t-a2", {
      type: "snapshot",
      seq: 2,
      detail: makeDetail(threadA2),
    });

    const threadB = makeThread("t-a2", "proj-b", "Beta Same ID", "beta-main");
    const storeB = registry.getStore(savedB.environmentId)!;
    storeB.applyShellMessage({
      type: "snapshot",
      seq: 5,
      projects: [projectB],
      threads: [threadB],
    });
    storeB.applyThreadMessage("t-a2", {
      type: "snapshot",
      seq: 2,
      detail: makeDetail(threadB),
    });

    registry.selectEnvironmentProjectThread(savedA.environmentId, "proj-a", "t-a2");
    ready.set(true);
  };

  const selectThread = (envSignal: typeof envAId, projectId: string, threadId: string) => {
    const envId = envSignal();
    if (envId === null) return;
    registry.selectEnvironmentProjectThread(envId, projectId, threadId);
  };

  const addLocalBranch = () => {
    const envId = registry.activeEnvironmentId();
    const threadId = registry.activeThreadId();
    if (envId === null || threadId === null) return;
    const list = datasets.get(`${envId}:${threadId}`);
    if (list === undefined) return;
    if (!list.some((branch) => branch.isRemote !== true && branch.name === "hotfix/new")) {
      list.unshift({ name: "hotfix/new", current: false, isDefault: false, worktreePath: null, isRemote: false });
    }
    pushAction("add-local-branch");
  };

  const resolveHeldLists = () => {
    while (deferredLists.length > 0) {
      const next = deferredLists.shift();
      next?.resolve();
    }
  };

  const rejectHeldLists = () => {
    while (deferredLists.length > 0) {
      const next = deferredLists.shift();
      next?.reject(new Error("stale list failure"));
    }
  };

  const resolveHeldCheckouts = () => {
    while (deferredCheckouts.length > 0) {
      const next = deferredCheckouts.shift();
      next?.resolve();
    }
  };

  const rejectHeldCheckouts = () => {
    while (deferredCheckouts.length > 0) {
      const next = deferredCheckouts.shift();
      next?.reject(new Error("stale checkout failure"));
    }
  };

  cleanup(
    keymap.bind(
      "mod+alt+1",
      () => {
        failListCount += 1;
        pushAction("fail-next-list");
      },
      { when: "always", repeat: false },
    ),
  );
  cleanup(
    keymap.bind(
      "mod+alt+2",
      () => {
        holdListCount += 1;
        pushAction("hold-next-list");
      },
      { when: "always", repeat: false },
    ),
  );
  cleanup(keymap.bind("mod+alt+3", resolveHeldLists, { when: "always", repeat: false }));
  cleanup(keymap.bind("mod+alt+4", rejectHeldLists, { when: "always", repeat: false }));
  cleanup(
    keymap.bind(
      "mod+alt+5",
      () => {
        failCheckoutCount += 1;
        pushAction("fail-next-checkout");
      },
      { when: "always", repeat: false },
    ),
  );
  cleanup(
    keymap.bind(
      "mod+alt+6",
      () => {
        holdCheckoutCount += 1;
        pushAction("hold-next-checkout");
      },
      { when: "always", repeat: false },
    ),
  );
  cleanup(keymap.bind("mod+alt+7", resolveHeldCheckouts, { when: "always", repeat: false }));
  cleanup(keymap.bind("mod+alt+8", rejectHeldCheckouts, { when: "always", repeat: false }));
  cleanup(keymap.bind("mod+alt+9", () => {
    const key = "env-a:t-a1";
    datasets.set(key, datasets.get(key)!.map(branch => ({
      ...branch,
      current: branch.name === "feature/003",
    })));
  }, { when: "always", repeat: false }));
  cleanup(keymap.bind("mod+alt+0", addLocalBranch, { when: "always", repeat: false }));

  return (
    <View class="flex-1 bg-background p-2 gap-2" style={{ height: 720 }}>
      <View class="flex-row flex-wrap items-center gap-1">
        <Button testID="fixture-init" onPress={() => void setup()}>
          <Text class="text-xs">Init</Text>
        </Button>
        <Button testID="fixture-select-a1" onPress={() => selectThread(envAId, "proj-a", "t-a1")}>
          <Text class="text-xs">A1</Text>
        </Button>
        <Button testID="fixture-select-a2" onPress={() => selectThread(envAId, "proj-a", "t-a2")}>
          <Text class="text-xs">A2</Text>
        </Button>
        <Button testID="fixture-select-b" onPress={() => selectThread(envBId, "proj-b", "t-a2")}>
          <Text class="text-xs">EnvB same thread id</Text>
        </Button>
        <Button
          testID="fixture-fail-next-list"
          onPress={() => {
            failListCount += 1;
            pushAction("fail-next-list");
          }}
        >
          <Text class="text-xs">Fail next list</Text>
        </Button>
        <Button
          testID="fixture-hold-next-list"
          onPress={() => {
            holdListCount += 1;
            pushAction("hold-next-list");
          }}
        >
          <Text class="text-xs">Hold next list</Text>
        </Button>
        <Button testID="fixture-release-list-success" onPress={resolveHeldLists}>
          <Text class="text-xs">Release list ok</Text>
        </Button>
        <Button testID="fixture-release-list-error" onPress={rejectHeldLists}>
          <Text class="text-xs">Release list error</Text>
        </Button>
        <Button
          testID="fixture-fail-next-checkout"
          onPress={() => {
            failCheckoutCount += 1;
            pushAction("fail-next-checkout");
          }}
        >
          <Text class="text-xs">Fail next checkout</Text>
        </Button>
        <Button
          testID="fixture-hold-next-checkout"
          onPress={() => {
            holdCheckoutCount += 1;
            pushAction("hold-next-checkout");
          }}
        >
          <Text class="text-xs">Hold next checkout</Text>
        </Button>
        <Button testID="fixture-release-checkout-success" onPress={resolveHeldCheckouts}>
          <Text class="text-xs">Release checkout ok</Text>
        </Button>
        <Button testID="fixture-release-checkout-error" onPress={rejectHeldCheckouts}>
          <Text class="text-xs">Release checkout error</Text>
        </Button>
        <Button testID="fixture-add-local-branch" onPress={addLocalBranch}>
          <Text class="text-xs">Add local branch</Text>
        </Button>
      </View>

      <View class="flex-row flex-wrap items-center gap-3">
        <Text testID="fixture-ready" class="text-xs font-mono text-muted-foreground">
          {`ready:${ready() ? "yes" : "no"}:${registry.activeEnvironmentId() ?? "none"}:${
            registry.activeThreadId() ?? "none"
          }`}
        </Text>
        <Text testID="fixture-held" class="text-xs font-mono text-muted-foreground">
          {`held:list=${heldListCount()},checkout=${heldCheckoutCount()}`}
        </Text>
        <Text>{`active=${registry.activeThreadId()}`}</Text>
        <Text testID="fixture-last-request" class="text-xs font-mono text-muted-foreground">
          {lastRequest()}
        </Text>
        <Text testID="fixture-request-log" class="text-xs font-mono text-muted-foreground">
          {requestLog().join(" || ")}
        </Text>
        <Text testID="fixture-checkout-log" class="text-xs font-mono text-muted-foreground">
          {checkoutLog().join(" || ")}
        </Text>
        <Text testID="fixture-action-log" class="text-xs font-mono text-muted-foreground">
          {actionLog().join(" || ")}
        </Text>
      </View>

      <If when={ready()}>
        <BranchToolbar registry={registry} />
      </If>
    </View>
  );
}

mount(BranchToolbarFixture);
