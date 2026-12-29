import { mount, signal, Text, View } from "nsh";

import type {
  CommandReceipt,
  EphemeralSecretFileResponse,
  EnvironmentId,
  ProjectId,
  RuntimeRequest,
  SecretRequestRespondRequest,
  SecretRequestRespondResponse,
  ThreadDetail,
  ThreadId,
  ThreadShell,
} from "../contracts";
import { EnvironmentStore } from "../runtime/environmentStore";
import { ClientRegistry } from "../runtime/registry";
import { ApprovalBar } from "./ApprovalBar";
import {
  detectPastedSecrets,
  hasAnySecretRemaining,
  redactSecretOccurrences,
} from "./pastedSecretDetection";
import { PastedSecretChips } from "./PastedSecretChips";
import { SecretRequestCard } from "./SecretRequestCard";
import type { SecretRequestItem } from "./secretRequest";

const ENV_ID = "env-secret-fixture" as EnvironmentId;
const PROJECT_ID = "proj-secret" as ProjectId;
const THREAD_ID = "th-secret-1" as ThreadId;
const AT = "2026-12-29T12:00:00Z";
const SAMPLE_TOKEN = "ghp_1234567890ABCDEFGHIJKLMNOPQRSTuvwx";

const THREAD: ThreadShell = {
  id: THREAD_ID,
  projectId: PROJECT_ID,
  title: "Secret Inputs Thread",
  createdBy: "user",
  creationSource: "client",
  status: "waiting_approval",
  activeRunId: "run-1",
  latestRunId: "run-1",
  activeProviderThreadId: null,
  pendingRequestCount: 1,
  itemCount: 0,
  lastError: null,
  latestMessagePreview: null,
  providerInstanceId: "codex",
  modelSelection: { instanceId: "codex", model: "default", options: [] },
  runtimeMode: "approval-required",
  interactionMode: "default",
  workspace: { mode: "shared", backend: "git-worktree", rootPath: "/tmp/w", branch: "main" },
  lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: THREAD_ID },
  createdAt: AT,
  updatedAt: AT,
  archivedAt: null,
};

const SECRET_QUESTION_REQUEST: RuntimeRequest = {
  id: "req-secret-q",
  threadId: THREAD_ID,
  runId: "run-1",
  kind: "user-input",
  status: "pending",
  prompt: "Enter API credentials",
  questions: [
    {
      id: "api_key",
      header: "API Key",
      question: "Provide the API key",
      options: [],
      allowCustomAnswer: true,
      multiSelect: false,
      isSecret: true,
    },
  ],
  createdAt: AT,
  resolvedAt: null,
};

const PLAIN_QUESTION_REQUEST: RuntimeRequest = {
  id: "req-plain-q",
  threadId: THREAD_ID,
  runId: "run-1",
  kind: "user-input",
  status: "pending",
  prompt: "Pick a name",
  questions: [
    {
      id: "env_name",
      header: "Environment",
      question: "Environment name?",
      options: [],
      allowCustomAnswer: true,
      multiSelect: false,
      isSecret: false,
    },
  ],
  createdAt: AT,
  resolvedAt: null,
};

const LOCKED_SECRET_QUESTION_REQUEST: RuntimeRequest = {
  id: "req-locked-secret-q",
  threadId: THREAD_ID,
  runId: "run-1",
  kind: "user-input",
  status: "pending",
  prompt: "Enter PIN",
  questions: [
    {
      id: "pin",
      header: "PIN",
      question: "Provide PIN",
      options: [],
      allowCustomAnswer: false,
      multiSelect: false,
      isSecret: true,
    },
  ],
  createdAt: AT,
  resolvedAt: null,
};

const MULTI_FIELD_SECRET: SecretRequestItem = {
  type: "secret_request",
  id: "turn-item:secret:sec_multi",
  threadId: THREAD_ID,
  runId: "run-1",
  requestId: "sec_multi",
  label: "Staging Login",
  reason: "Enter staging credentials",
  delivery: "file",
  fields: [
    { name: "username", label: "Username", secret: false },
    { name: "password", label: "Password", secret: true },
    { name: "otp", label: "OTP", secret: true, optional: true },
  ],
  ttlSeconds: 300,
  status: "pending",
  createdAt: AT,
  resolvedAt: null,
};

function makeFixtureRegistry(
  onAnswers: (answers: unknown, commandId: string) => void,
  onSecretRespond: (req: SecretRequestRespondRequest) => void,
  onEphemeral: (value: string) => Promise<void>,
  dispatchMode: () => "ok" | "throw" | "reject-once",
): { registry: ClientRegistry; setRequests: (requests: RuntimeRequest[]) => void } {
  const store = new EnvironmentStore(ENV_ID);
  const internals = store as unknown as {
    threadDetails: Map<ThreadId, ThreadDetail>;
    detailsRevision: { update(next: (revision: number) => number): void };
  };
  const setRequests = (requests: RuntimeRequest[]) => {
    const detail: ThreadDetail = {
      thread: THREAD,
      runs: [],
      items: [],
      pendingRequests: requests,
      delegatedTasks: [],
      checkpoints: [],
      seq: 1,
    };
    internals.threadDetails.set(THREAD_ID, detail);
    internals.detailsRevision.update((r) => r + 1);
  };
  store.connectionState.set("connected");
  store.shellHydrated.set(true);
  store.threads.set([THREAD]);
  setRequests([SECRET_QUESTION_REQUEST]);
  store.setActiveThread(THREAD_ID);

  let rejectedOnce = false;

  const stub = {
    activeEnvironmentId: () => ENV_ID,
    activeThreadId: () => THREAD_ID,
    environments: () => [
      {
        environmentId: ENV_ID,
        name: "Fixture",
        host: "127.0.0.1",
        port: 3000,
        token: "tok",
        scopes: ["orchestration:read", "orchestration:operate"],
        maxRuntimeMode: "full-access",
      },
    ],
    themeStyle: () => "clean",
    getStore: (id: EnvironmentId) => (id === ENV_ID ? store : null),
    getConnection: () => ({
      saved: { maxRuntimeMode: "full-access" },
      supervisor: { subscribeThread: () => {}, unsubscribeThread: () => {} },
    }),
    getActiveTopicContext: () => null,
    forgetLocalResolution: () => {},
    dispatchCommand: async (
      _envId: EnvironmentId,
      cmd: { commandId: string; answers?: unknown },
    ): Promise<CommandReceipt> => {
      const mode = dispatchMode();
      if (mode === "throw") {
        throw new Error("Network timeout");
      }
      if (mode === "reject-once" && !rejectedOnce) {
        rejectedOnce = true;
        return {
          commandId: cmd.commandId,
          aggregateKind: "thread",
          aggregateId: THREAD_ID,
          commandType: "runtimeRequestRespond",
          acceptedAt: AT,
          resultSequence: 1,
          status: "rejected",
          error: "Temporary conflict",
        };
      }
      onAnswers(cmd.answers, cmd.commandId);
      return {
        commandId: cmd.commandId,
        aggregateKind: "thread",
        aggregateId: THREAD_ID,
        commandType: "runtimeRequestRespond",
        acceptedAt: AT,
        resultSequence: 1,
        status: "accepted",
      };
    },
    listSavedSecrets: async () => ({ secrets: [] }),
    respondSecretRequest: async (
      _envId: EnvironmentId,
      _threadId: ThreadId,
      _reqId: string,
      payload: SecretRequestRespondRequest,
    ): Promise<SecretRequestRespondResponse> => {
      onSecretRespond(payload);
      return { ok: true, status: "saved" };
    },
    storeEphemeralSecretFile: async (
      _envId: EnvironmentId,
      req: { value: string },
    ): Promise<EphemeralSecretFileResponse> => {
      await onEphemeral(req.value);
      return {
        filePath: "/tmp/cgear-secrets/secret-test.bin",
        ttlSeconds: 300,
        expiresAt: AT,
      };
    },
  };
  return { registry: stub as unknown as ClientRegistry, setRequests };
}

export default function SecretInputsFixture() {
  const lastAnswers = signal("none");
  const lastCommandId = signal("none");
  const lastSecretPayload = signal("none");
  const lastEphemeral = signal("none");
  const dispatchMode = signal<"ok" | "throw" | "reject-once">("ok");
  const mutateDraftDuringSave = signal(false);
  const draft = signal(`token=${SAMPLE_TOKEN}`);
  const { registry, setRequests } = makeFixtureRegistry(
    (answers, commandId) => {
      lastAnswers.set(JSON.stringify(answers));
      lastCommandId.set(commandId);
    },
    (payload) => lastSecretPayload.set(JSON.stringify(payload)),
    async (value) => {
      lastEphemeral.set(value);
      if (mutateDraftDuringSave()) {
        await new Promise((resolve) => setTimeout(resolve, 20));
        draft.set("completely replaced draft");
      }
    },
    () => dispatchMode(),
  );

  return (
    <View class="gap-3 p-4 bg-background">
      <View class="flex-row gap-2">
        <View
          role="button"
          focusable
          testID="toggle-fail-dispatch"
          onPress={() => dispatchMode.set(dispatchMode() === "throw" ? "ok" : "throw")}
        >
          <Text>{`mode:${dispatchMode()}`}</Text>
        </View>
        <View
          role="button"
          focusable
          testID="mode-reject-once"
          onPress={() => {
            setRequests([PLAIN_QUESTION_REQUEST]);
            dispatchMode.set("reject-once");
          }}
        >
          <Text>plain-reject-once</Text>
        </View>
        <View
          role="button"
          focusable
          testID="toggle-mutate-draft"
          onPress={() => mutateDraftDuringSave.set(true)}
        >
          <Text>mutate-draft</Text>
        </View>
        <View
          role="button"
          focusable
          testID="mode-locked-secret"
          onPress={() => {
            setRequests([LOCKED_SECRET_QUESTION_REQUEST]);
            dispatchMode.set("ok");
          }}
        >
          <Text>locked-secret</Text>
        </View>
      </View>
      <ApprovalBar registry={registry} threadId={THREAD_ID} />
      <SecretRequestCard
        registry={registry}
        environmentId={() => ENV_ID}
        item={() => MULTI_FIELD_SECRET}
      />
      <PastedSecretChips
        registry={registry}
        environmentId={ENV_ID}
        secrets={detectPastedSecrets(draft())}
        onRedact={(targets, replacementFor) => {
          const current = draft();
          const next = redactSecretOccurrences(current, targets, replacementFor);
          if (next === current) return false;
          draft.set(next);
          return !hasAnySecretRemaining(next, targets);
        }}
      />
      <Text testID="last-answers">{lastAnswers()}</Text>
      <Text testID="last-command-id">{lastCommandId()}</Text>
      <Text testID="last-secret-payload">{lastSecretPayload()}</Text>
      <Text testID="last-ephemeral">{lastEphemeral()}</Text>
      <Text testID="draft-text">{draft()}</Text>
    </View>
  );
}

mount(SecretInputsFixture);
