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
import { detectPastedSecrets, redactSecretOccurrences } from "./pastedSecretDetection";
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
  onAnswers: (answers: unknown) => void,
  onSecretRespond: (req: SecretRequestRespondRequest) => void,
  onEphemeral: (value: string) => void,
  shouldFailDispatch: () => boolean,
): ClientRegistry {
  const store = new EnvironmentStore(ENV_ID);
  const internals = store as unknown as {
    threadDetails: Map<ThreadId, ThreadDetail>;
    detailsRevision: { update(next: (revision: number) => number): void };
  };
  const detail: ThreadDetail = {
    thread: THREAD,
    runs: [],
    items: [],
    pendingRequests: [SECRET_QUESTION_REQUEST],
    delegatedTasks: [],
    checkpoints: [],
    seq: 1,
  };
  store.connectionState.set("connected");
  store.shellHydrated.set(true);
  store.threads.set([THREAD]);
  internals.threadDetails.set(THREAD_ID, detail);
  internals.detailsRevision.update((r) => r + 1);
  store.setActiveThread(THREAD_ID);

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
      cmd: { answers?: unknown },
    ): Promise<CommandReceipt> => {
      if (shouldFailDispatch()) {
        throw new Error("Network timeout");
      }
      onAnswers(cmd.answers);
      return {
        commandId: "cmd-1",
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
      onEphemeral(req.value);
      return {
        filePath: "/tmp/cgear-secrets/secret-test.bin",
        ttlSeconds: 300,
        expiresAt: AT,
      };
    },
  };
  return stub as unknown as ClientRegistry;
}

export default function SecretInputsFixture() {
  const lastAnswers = signal("none");
  const lastSecretPayload = signal("none");
  const lastEphemeral = signal("none");
  const failDispatch = signal(false);
  const draft = signal(`token=${SAMPLE_TOKEN}`);
  const registry = makeFixtureRegistry(
    (answers) => lastAnswers.set(JSON.stringify(answers)),
    (payload) => lastSecretPayload.set(JSON.stringify(payload)),
    (value) => lastEphemeral.set(value),
    () => failDispatch(),
  );

  return (
    <View class="gap-3 p-4 bg-background">
      <View
        role="button"
        focusable
        testID="toggle-fail-dispatch"
        onPress={() => failDispatch.set(!failDispatch())}
      >
        <Text>{failDispatch() ? "fail:on" : "fail:off"}</Text>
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
        onRedact={(targets, replacementFor) =>
          draft.set(redactSecretOccurrences(draft(), targets, replacementFor))
        }
      />
      <Text testID="last-answers">{lastAnswers()}</Text>
      <Text testID="last-secret-payload">{lastSecretPayload()}</Text>
      <Text testID="last-ephemeral">{lastEphemeral()}</Text>
      <Text testID="draft-text">{draft()}</Text>
    </View>
  );
}

mount(SecretInputsFixture);
