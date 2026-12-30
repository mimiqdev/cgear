import type { InputRef, JSX } from "nsh";
import { cleanup, computed, effect, signal, Text, View } from "nsh";
import { Input as BaseInput } from "nsh/base";
import {
  Alert,
  AlertDescription,
  Badge,
  Card,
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
  FieldLabel,
  Separator,
  Spinner,
  Switch,
  Textarea,
  toast,
} from "nsh-shadcn";

import type { EnvironmentId, McpServerConfig } from "../contracts";
import type { ClientRegistry } from "../runtime";
import {
  activeVariablesOf,
  buildMcpCreateRequest,
  buildMcpUpdateRequest,
  clearMcpProbeStateForServer,
  collectSensitiveValuesFromDraft,
  collectSensitiveValuesFromServer,
  createEmptyMcpDraft,
  createMcpDraftFromServer,
  formatMcpErrorMessage,
  formatMcpProbeBadgeLabel,
  formatMcpProbeLatency,
  formatMcpTransportMeta,
  formatMcpTransportSummary,
  getMcpProbeError,
  isMcpDraftDirty,
  keepsSavedSecretValue,
  mcpProblemForField,
  mcpProblemForVariable,
  mcpProblemMessage,
  newMcpVariableDraft,
  shouldApplyMcpAsyncResult,
  takenMcpServerNames,
  validateMcpDraft,
  withActiveVariables,
  type McpProbeUiState,
  type McpServerDraft,
  type McpServerDraftProblem,
  type McpServerFormMode,
  type McpVariableDraft,
} from "./mcpServerForm";
import { UiIcon, UiIconButton } from "./icons";
import { UiButton, UiSelect } from "./primitives";

type FocusableEl = { focus?: () => void } | null;

const SHADCN_INPUT_CLASS =
  "shrink h-9 w-full min-w-0 rounded-md border border-input bg-transparent px-3 py-1 text-sm shadow-none transition outline-none placeholder:text-muted-foreground focus-visible:border-ring focus-visible:ring-[3px] focus-visible:ring-ring/50 disabled:opacity-50 dark:bg-input/30";

const SHADCN_INPUT_INVALID_CLASS =
  "shrink h-9 w-full min-w-0 rounded-md border border-destructive bg-transparent px-3 py-1 text-sm shadow-none transition outline-none placeholder:text-muted-foreground focus-visible:border-destructive focus-visible:ring-[3px] focus-visible:ring-destructive/30 disabled:opacity-50 dark:bg-input/30";

const MCP_TRANSPORT_ITEMS = [
  { value: "stdio", title: "stdio" },
  { value: "http", title: "http" },
];

export interface McpServerFormProps {
  mode: McpServerFormMode;
  draft: McpServerDraft;
  onDraftChange: (next: McpServerDraft) => void;
  existingServers: readonly McpServerConfig[];
  saving: boolean;
  disabled?: boolean;
  removed?: boolean;
  serverError?: string | null;
  submitLabel: string;
  submitBusyLabel: string;
  cancelLabel?: string;
  showCancel?: boolean;
  autoFocusName?: boolean;
  testIDPrefix: string;
  onSubmit: (draft: McpServerDraft) => Promise<void> | void;
  onCancel?: () => void;
  onNameInputRef?: (el: InputRef | null) => void;
  /** Optional externally-managed attempted validation state. */
  attempted?: boolean;
  onAttemptedChange?: (attempted: boolean) => void;
}

export function McpServerForm(props: McpServerFormProps) {
  const localAttempted = signal(false);
  let alive = true;
  let nameInputRef: InputRef | null = null;
  let commandInputRef: InputRef | null = null;
  let urlInputRef: InputRef | null = null;
  const varNameRefs = new Map<number, InputRef | null>();
  const varValueRefs = new Map<number, InputRef | null>();

  const scheduleFocus = (getTarget: () => FocusableEl) => {
    setTimeout(() => {
      if (!alive) return;
      getTarget()?.focus?.();
    }, 0);
  };

  cleanup(() => {
    alive = false;
    varNameRefs.clear();
    varValueRefs.clear();
  });

  if (props.autoFocusName) {
    scheduleFocus(() => nameInputRef);
  }

  const isAttempted = () => props.attempted ?? localAttempted();
  const setAttempted = (next: boolean) => {
    localAttempted.set(next);
    props.onAttemptedChange?.(next);
  };

  const excludeId = () => (props.mode.kind === "edit" ? props.mode.server.id : null);
  const takenNames = computed(() => takenMcpServerNames(props.existingServers, excludeId()));
  const problems = computed<McpServerDraftProblem[]>(() => {
    if (!isAttempted()) return [];
    return validateMcpDraft(props.draft, takenNames());
  });

  const nameProblem = computed(() => mcpProblemForField(problems(), "name"));
  const commandProblem = computed(() => mcpProblemForField(problems(), "command"));
  const urlProblem = computed(() => mcpProblemForField(problems(), "url"));
  const activeVars = computed(() => activeVariablesOf(props.draft));
  const isFormDisabled = () => props.saving || props.disabled === true || props.removed === true;

  const focusFirstProblem = (list: readonly McpServerDraftProblem[]) => {
    const first = list[0];
    if (!first) return;
    if (first.field === "name") {
      scheduleFocus(() => nameInputRef);
    } else if (first.field === "command") {
      scheduleFocus(() => commandInputRef);
    } else if (first.field === "url") {
      scheduleFocus(() => urlInputRef);
    } else if (first.reason === "value") {
      scheduleFocus(() => varValueRefs.get(first.id) ?? null);
    } else {
      scheduleFocus(() => varNameRefs.get(first.id) ?? null);
    }
  };

  const updateDraft = (patch: Partial<McpServerDraft>) => {
    props.onDraftChange({ ...props.draft, ...patch });
  };

  const updateVariable = (id: number, patch: Partial<McpVariableDraft>) => {
    const next = activeVariablesOf(props.draft).map((item) =>
      item.id === id ? { ...item, ...patch } : item,
    );
    props.onDraftChange(withActiveVariables(props.draft, next));
  };

  const addVariable = () => {
    const created = newMcpVariableDraft(true);
    const next = [...activeVariablesOf(props.draft), created];
    props.onDraftChange(withActiveVariables(props.draft, next));
    scheduleFocus(() => varNameRefs.get(created.id) ?? null);
  };

  const removeVariable = (id: number) => {
    const list = activeVariablesOf(props.draft);
    const index = list.findIndex((item) => item.id === id);
    const next = list.filter((item) => item.id !== id);
    varNameRefs.delete(id);
    varValueRefs.delete(id);
    props.onDraftChange(withActiveVariables(props.draft, next));
    if (next.length > 0) {
      const focusItem = next[Math.min(Math.max(index, 0), next.length - 1)]!;
      scheduleFocus(() => varNameRefs.get(focusItem.id) ?? null);
    } else {
      scheduleFocus(() => (props.draft.kind === "stdio" ? commandInputRef : urlInputRef));
    }
  };

  const handleSubmit = () => {
    if (isFormDisabled()) return;
    setAttempted(true);
    const found = validateMcpDraft(props.draft, takenNames());
    if (found.length > 0) {
      focusFirstProblem(found);
      return;
    }
    void props.onSubmit(props.draft);
  };

  const prefix = props.testIDPrefix;
  const editServerId = () => (props.mode.kind === "edit" ? props.mode.server.id : null);
  const nameTestID = () => {
    const id = editServerId();
    return id === null ? "settings-mcp-new-name" : `${prefix}-name-${id}`;
  };
  const transportTestID = () => {
    const id = editServerId();
    return id === null ? "settings-mcp-new-transport" : `${prefix}-transport-${id}`;
  };
  const commandTestID = () => {
    const id = editServerId();
    return id === null ? "settings-mcp-new-command" : `${prefix}-command-${id}`;
  };
  const argsTestID = () => {
    const id = editServerId();
    return id === null ? "settings-mcp-new-args" : `${prefix}-args-${id}`;
  };
  const urlTestID = () => {
    const id = editServerId();
    return id === null ? "settings-mcp-new-url" : `${prefix}-url-${id}`;
  };
  const submitTestID = () => {
    const id = editServerId();
    return id === null ? "settings-mcp-add" : `${prefix}-save-${id}`;
  };
  const cancelTestID = () => {
    const id = editServerId();
    return id === null ? "settings-mcp-new-clear" : `${prefix}-cancel-${id}`;
  };
  const fieldPrefix = () => {
    const id = editServerId();
    return id === null ? "settings-mcp-new" : `${prefix}-${id}`;
  };

  return (
    <View class="gap-4" testID={`${fieldPrefix()}-form`}>
      <View class="flex-row flex-wrap items-start gap-3">
        <View class="flex-1 min-w-0 gap-1.5">
          <FieldLabel label="Server name" />
          <BaseInput
            ref={(el) => {
              nameInputRef = el ?? null;
              props.onNameInputRef?.(el ?? null);
            }}
            testID={nameTestID()}
            value={props.draft.name}
            disabled={isFormDisabled()}
            onChange={({ value }) => updateDraft({ name: value })}
            onSubmit={handleSubmit}
            placeholder="e.g. filesystem"
            accessibilityLabel="Server name"
            autoCapitalize="none"
            autoCorrect={false}
            submitBehavior="submit"
            class={nameProblem() !== null ? SHADCN_INPUT_INVALID_CLASS : SHADCN_INPUT_CLASS}
          />
          <If when={nameProblem()}>
            {(problem) => (
              <View role="alert" testID={`${fieldPrefix()}-name-error`}>
                <Text class="text-xs text-destructive">
                  {mcpProblemMessage(problem())}
                </Text>
              </View>
            )}
          </If>
        </View>

        <View class="gap-1.5 shrink-0">
          <FieldLabel label="Transport" />
          <UiSelect
            items={MCP_TRANSPORT_ITEMS}
            value={props.draft.kind}
            disabled={isFormDisabled()}
            onValueChange={({ value }) => {
              if (value === "stdio" || value === "http") {
                updateDraft({ kind: value });
              }
            }}
            accessibilityLabel="MCP server transport"
            testID={transportTestID()}
            class="w-[128px] font-mono"
          />
        </View>
      </View>

      <If when={props.draft.kind === "stdio"}>
        <View class="flex-row flex-wrap items-start gap-3">
          <View class="flex-1 min-w-0 gap-1.5">
            <FieldLabel label="Command" />
            <BaseInput
              ref={(el) => {
                commandInputRef = el ?? null;
              }}
              testID={commandTestID()}
              value={props.draft.command}
              disabled={isFormDisabled()}
              onChange={({ value }) => updateDraft({ command: value })}
              onSubmit={handleSubmit}
              placeholder="npx"
              accessibilityLabel="Command"
              autoCapitalize="none"
              autoCorrect={false}
              submitBehavior="submit"
              class={`${commandProblem() !== null ? SHADCN_INPUT_INVALID_CLASS : SHADCN_INPUT_CLASS} font-mono`}
            />
            <If when={commandProblem()}>
              {(problem) => (
                <View role="alert" testID={`${fieldPrefix()}-command-error`}>
                  <Text class="text-xs text-destructive">
                    {mcpProblemMessage(problem())}
                  </Text>
                </View>
              )}
            </If>
          </View>

          <View class="flex-1 min-w-0 gap-1.5">
            <FieldLabel label="Arguments (one per line)" />
            <Textarea
              testID={argsTestID()}
              value={props.draft.args}
              disabled={isFormDisabled()}
              onChange={({ value }) => updateDraft({ args: value })}
              placeholder={"-y\n@modelcontextprotocol/server-filesystem\n."}
              accessibilityLabel="Arguments, one per line"
              class="min-h-[80px] font-mono text-sm"
            />
          </View>
        </View>
      </If>

      <If when={props.draft.kind === "http"}>
        <View class="gap-1.5">
          <FieldLabel label="Server URL" />
          <BaseInput
            ref={(el) => {
              urlInputRef = el ?? null;
            }}
            testID={urlTestID()}
            value={props.draft.url}
            disabled={isFormDisabled()}
            onChange={({ value }) => updateDraft({ url: value })}
            onSubmit={handleSubmit}
            placeholder="https://127.0.0.1:8080/mcp"
            accessibilityLabel="Server URL"
            autoCapitalize="none"
            autoCorrect={false}
            submitBehavior="submit"
            class={`${urlProblem() !== null ? SHADCN_INPUT_INVALID_CLASS : SHADCN_INPUT_CLASS} font-mono`}
          />
          <If when={urlProblem()}>
            {(problem) => (
              <View role="alert" testID={`${fieldPrefix()}-url-error`}>
                <Text class="text-xs text-destructive">
                  {mcpProblemMessage(problem())}
                </Text>
              </View>
            )}
          </If>
        </View>
      </If>

      <View class="gap-2.5">
        <View class="flex-row items-center justify-between gap-2">
          <FieldLabel label={props.draft.kind === "http" ? "Headers" : "Environment variables"} />
          <UiButton
            size="sm"
            variant="secondary"
            label={props.draft.kind === "http" ? "Add header" : "Add variable"}
            disabled={isFormDisabled()}
            onPress={addVariable}
            testID={`${fieldPrefix()}-var-add`}
            leading={<UiIcon name="plus" class="size-3.5 shrink-0 text-current" />}
          />
        </View>

        <Each of={activeVars()} key={(item) => item.id}>
          {(variable, index) => {
            const rowProblem = () => mcpProblemForVariable(problems(), variable().id);
            const keepsSaved = () => keepsSavedSecretValue(variable());
            const nameInvalid = () => {
              const p = rowProblem();
              return p !== null && (p.reason === "name" || p.reason === "duplicate");
            };
            const valueInvalid = () => {
              const p = rowProblem();
              return p !== null && p.reason === "value";
            };
            return (
              <View class="gap-1.5">
                <View class="flex-row flex-wrap items-center gap-2">
                  <View style={{ width: 164 }} class="shrink-0">
                    <BaseInput
                      ref={(el) => {
                        varNameRefs.set(variable().id, el ?? null);
                      }}
                      testID={`${fieldPrefix()}-var-name-${index()}`}
                      value={variable().name}
                      disabled={isFormDisabled()}
                      onChange={({ value }) => updateVariable(variable().id, { name: value })}
                      placeholder={props.draft.kind === "http" ? "Authorization" : "API_KEY"}
                      accessibilityLabel={
                        props.draft.kind === "http" ? "Header name" : "Variable name"
                      }
                      autoCapitalize="none"
                      autoCorrect={false}
                      class={`${nameInvalid() ? SHADCN_INPUT_INVALID_CLASS : SHADCN_INPUT_CLASS} font-mono`}
                    />
                  </View>
                  <View class="flex-1 min-w-0">
                    <BaseInput
                      ref={(el) => {
                        varValueRefs.set(variable().id, el ?? null);
                      }}
                      testID={`${fieldPrefix()}-var-value-${index()}`}
                      value={variable().value}
                      disabled={isFormDisabled()}
                      masked={variable().sensitive}
                      onChange={({ value }) => updateVariable(variable().id, { value })}
                      placeholder={
                        keepsSaved() ? "Saved. Type to replace it." : "Value"
                      }
                      accessibilityLabel={
                        props.draft.kind === "http"
                          ? `Value of header ${variable().name || index() + 1}`
                          : `Value of ${variable().name || index() + 1}`
                      }
                      autoCapitalize="none"
                      autoCorrect={false}
                      class={`${valueInvalid() ? SHADCN_INPUT_INVALID_CLASS : SHADCN_INPUT_CLASS} font-mono`}
                    />
                  </View>
                  <UiButton
                    size="sm"
                    variant="secondary"
                    selected={variable().sensitive}
                    label={variable().sensitive ? "Secret" : "Plain"}
                    disabled={isFormDisabled() || keepsSaved()}
                    accessibilityLabel={
                      variable().sensitive
                        ? `Mark ${variable().name || "entry"} as non-secret`
                        : `Mark ${variable().name || "entry"} as secret`
                    }
                    onPress={() =>
                      updateVariable(variable().id, { sensitive: !variable().sensitive })
                    }
                    testID={`${fieldPrefix()}-var-secret-${index()}`}
                    class={
                      variable().sensitive
                        ? "bg-amber-500/12 text-amber-800 hover:bg-amber-500/20 dark:text-amber-300"
                        : undefined
                    }
                  />
                  <UiIconButton
                    icon="x"
                    size="sm"
                    disabled={isFormDisabled()}
                    accessibilityLabel={
                      props.draft.kind === "http" ? "Remove header" : "Remove variable"
                    }
                    onPress={() => removeVariable(variable().id)}
                    testID={`${fieldPrefix()}-var-remove-${index()}`}
                  />
                </View>
                <If when={rowProblem()}>
                  {(problem) => (
                    <View role="alert" testID={`${fieldPrefix()}-var-error-${index()}`}>
                      <Text class="text-xs text-destructive">
                        {mcpProblemMessage(problem())}
                      </Text>
                    </View>
                  )}
                </If>
              </View>
            );
          }}
        </Each>

        <Text class="text-xs text-muted-foreground">
          {"Write ${NAME} to read a value from the environment instead of storing a secret here."}
        </Text>
      </View>

      <If when={props.removed === true}>
        <View
          role="alert"
          testID={(() => {
            const id = editServerId();
            return id === null ? undefined : `mcp-edit-removed-${id}`;
          })()}
        >
          <Alert variant="destructive" class="grid-cols-[1rem_1fr] gap-x-3">
            <UiIcon name="octagonX" class="size-4 shrink-0 translate-y-0.5 text-current" />
            <AlertDescription description="This MCP server no longer exists." />
          </Alert>
        </View>
      </If>

      <If when={props.serverError}>
        {(message) => (
          <View
            role="alert"
            testID={(() => {
              const id = editServerId();
              return id === null ? "settings-mcp-add-error" : `mcp-edit-error-${id}`;
            })()}
          >
            <Alert variant="destructive" class="grid-cols-[1rem_1fr] gap-x-3">
              <UiIcon name="octagonX" class="size-4 shrink-0 translate-y-0.5 text-current" />
              <AlertDescription description={message()} />
            </Alert>
          </View>
        )}
      </If>

      <View class="flex-row items-center justify-end gap-2 pt-1">
        <If when={props.showCancel && props.onCancel}>
          <UiButton
            size="md"
            variant="ghost"
            label={props.cancelLabel ?? "Cancel"}
            disabled={props.saving}
            onPress={() => props.onCancel?.()}
            testID={cancelTestID()}
          />
        </If>
        <UiButton
          size="md"
          variant="primary"
          label={props.saving ? props.submitBusyLabel : props.submitLabel}
          disabled={isFormDisabled()}
          leading={props.saving ? <Spinner class="size-3.5" /> : undefined}
          onPress={handleSubmit}
          testID={submitTestID()}
        />
      </View>
    </View>
  );
}

export interface McpSettingsPanelProps {
  registry: ClientRegistry;
  environmentId: EnvironmentId | null;
  open: boolean;
  /** External write permission override (e.g. false for read-only session). */
  canWrite?: boolean;
  /** Server list owned by parent when preloaded for nav counts. */
  servers?: McpServerConfig[];
  loading?: boolean;
  loadError?: string | null;
  onServersChange?: (envId: EnvironmentId, items: McpServerConfig[]) => void;
  onRefresh?: () => void;
  onGuardChange?: (active: boolean) => void;
  registerEscapeCancel?: (cancel: (() => boolean) | null) => void;
  onOpenPairing?: () => void;
  wrapSection?: (id: "mcp-configured" | "mcp-add", child: JSX.Element) => JSX.Element;
}

export function McpSettingsPanel(props: McpSettingsPanelProps) {
  const internalServers = signal<McpServerConfig[]>([]);
  const internalLoading = signal(false);
  const errorMessage = signal<string | null>(null);
  const successMessage = signal<string | null>(null);
  const permissionDenied = signal(false);

  const busyId = signal<string | null>(null);
  const confirmDeleteId = signal<string | null>(null);
  const probeStates = signal<Record<string, McpProbeUiState>>({});
  const expandedProbeIds = signal<Record<string, boolean>>({});

  const editingId = signal<string | null>(null);
  const editingBaseline = signal<McpServerConfig | null>(null);
  const editDraft = signal<McpServerDraft>(createEmptyMcpDraft("stdio"));
  const editAttempted = signal(false);
  const editSaving = signal(false);
  const editError = signal<string | null>(null);
  const editRemoved = signal(false);

  const addDraft = signal<McpServerDraft>(createEmptyMcpDraft("stdio"));
  const addAttempted = signal(false);
  const addSaving = signal(false);
  const addError = signal<string | null>(null);

  const editButtonRefs = new Map<string, FocusableEl>();
  const deleteButtonRefs = new Map<string, FocusableEl>();
  let addNameInputRef: InputRef | null = null;
  let envGeneration = 0;
  let lastEnvKey = "";
  let wasOpen = false;
  let alive = true;

  const scheduleFocus = (getTarget: () => FocusableEl) => {
    setTimeout(() => {
      if (!alive) return;
      getTarget()?.focus?.();
    }, 0);
  };

  const serverList = () => props.servers ?? internalServers();
  const isLoading = () => props.loading ?? internalLoading();
  const writeAllowed = () => props.canWrite !== false;

  const setServersForEnv = (envId: EnvironmentId, items: McpServerConfig[]) => {
    internalServers.set(items);
    props.onServersChange?.(envId, items);
  };

  const clearEditState = () => {
    editingId.set(null);
    editingBaseline.set(null);
    editDraft.set(createEmptyMcpDraft("stdio"));
    editAttempted.set(false);
    editSaving.set(false);
    editError.set(null);
    editRemoved.set(false);
  };

  const clearAddState = () => {
    addDraft.set(createEmptyMcpDraft("stdio"));
    addAttempted.set(false);
    addSaving.set(false);
    addError.set(null);
  };

  const clearProbeState = (serverId: string) => {
    probeStates.set(clearMcpProbeStateForServer(probeStates(), serverId));
    if (Object.hasOwn(expandedProbeIds(), serverId)) {
      const next = { ...expandedProbeIds() };
      delete next[serverId];
      expandedProbeIds.set(next);
    }
  };

  const resetAllLocalState = () => {
    errorMessage.set(null);
    successMessage.set(null);
    permissionDenied.set(false);
    busyId.set(null);
    confirmDeleteId.set(null);
    probeStates.set({});
    expandedProbeIds.set({});
    clearEditState();
    clearAddState();
  };

  const loadOwnServers = async (envId: EnvironmentId, gen: number) => {
    internalLoading.set(true);
    errorMessage.set(null);
    try {
      const items = await props.registry.listMcpServers(envId);
      if (!shouldApplyMcpAsyncResult(envId, props.environmentId, gen, envGeneration)) return;
      permissionDenied.set(false);
      setServersForEnv(envId, items);
    } catch (error) {
      if (!shouldApplyMcpAsyncResult(envId, props.environmentId, gen, envGeneration)) return;
      const formatted = formatMcpErrorMessage(error, [], "load");
      errorMessage.set(formatted.message);
      if (formatted.permissionDenied) permissionDenied.set(true);
    } finally {
      if (shouldApplyMcpAsyncResult(envId, props.environmentId, gen, envGeneration)) {
        internalLoading.set(false);
      }
    }
  };

  // Isolate state completely when dialog closes or environment changes.
  effect(() => {
    const open = props.open;
    const envId = props.environmentId;
    if (!open) {
      if (wasOpen) {
        wasOpen = false;
        lastEnvKey = "";
        envGeneration += 1;
        resetAllLocalState();
      }
      return;
    }
    wasOpen = true;
    const key = envId ?? "__none__";
    if (key === lastEnvKey) return;
    lastEnvKey = key;
    envGeneration += 1;
    resetAllLocalState();
    if (envId === null) {
      internalServers.set([]);
      internalLoading.set(false);
      return;
    }
    if (props.servers === undefined) {
      void loadOwnServers(envId, envGeneration);
    }
  });

  // Detect if the server currently being edited was removed externally.
  effect(() => {
    const activeEdit = editingId();
    const list = serverList();
    if (activeEdit === null) return;
    if (!editRemoved() && !list.some((item) => item.id === activeEdit)) {
      editRemoved.set(true);
    }
  });

  const guardActive = computed(
    () => confirmDeleteId() !== null || editingId() !== null,
  );

  effect(() => {
    props.onGuardChange?.(guardActive());
  });

  const cancelEdit = (restoreFocus: boolean) => {
    const id = editingId();
    if (id === null || editSaving()) return false;
    clearEditState();
    if (restoreFocus) {
      scheduleFocus(() => editButtonRefs.get(id) ?? null);
    }
    return true;
  };

  const cancelDeleteConfirm = (restoreFocus: boolean) => {
    const id = confirmDeleteId();
    if (id === null) return false;
    if (busyId() === id) return true;
    confirmDeleteId.set(null);
    if (restoreFocus) {
      scheduleFocus(() => deleteButtonRefs.get(id) ?? null);
    }
    return true;
  };

  const handleEscapeCancel = (): boolean => {
    if (confirmDeleteId() !== null) {
      return cancelDeleteConfirm(true);
    }
    if (editingId() !== null) {
      return cancelEdit(true);
    }
    return false;
  };

  props.registerEscapeCancel?.(handleEscapeCancel);

  cleanup(() => {
    alive = false;
    envGeneration += 1;
    editButtonRefs.clear();
    deleteButtonRefs.clear();
    props.onGuardChange?.(false);
    props.registerEscapeCancel?.(null);
  });

  const handleRefresh = () => {
    const envId = props.environmentId;
    if (envId === null || isLoading()) return;
    errorMessage.set(null);
    successMessage.set(null);
    permissionDenied.set(false);
    if (props.onRefresh) {
      props.onRefresh();
    } else {
      void loadOwnServers(envId, envGeneration);
    }
  };

  const openEdit = (server: McpServerConfig) => {
    if (!writeAllowed()) return;
    errorMessage.set(null);
    successMessage.set(null);
    confirmDeleteId.set(null);
    if (editingId() === server.id) {
      cancelEdit(true);
      return;
    }
    editingBaseline.set(server);
    editDraft.set(createMcpDraftFromServer(server));
    editAttempted.set(false);
    editError.set(null);
    editRemoved.set(false);
    editingId.set(server.id);
  };

  const saveEdit = async (draft: McpServerDraft) => {
    const envId = props.environmentId;
    const target = editingBaseline();
    if (envId === null || target === null || editSaving() || editRemoved() || !writeAllowed()) {
      return;
    }
    if (!serverList().some((item) => item.id === target.id)) {
      editRemoved.set(true);
      return;
    }
    const gen = envGeneration;
    const sensitiveValues = [
      ...collectSensitiveValuesFromDraft(draft),
      ...collectSensitiveValuesFromServer(target),
    ];
    editSaving.set(true);
    editError.set(null);
    errorMessage.set(null);
    successMessage.set(null);
    try {
      const updated = await props.registry.updateMcpServer(
        envId,
        target.id,
        buildMcpUpdateRequest(draft),
      );
      if (!shouldApplyMcpAsyncResult(envId, props.environmentId, gen, envGeneration)) return;
      const next = serverList().map((item) => (item.id === updated.id ? updated : item));
      setServersForEnv(envId, next);
      clearProbeState(updated.id);
      const focusId = updated.id;
      clearEditState();
      permissionDenied.set(false);
      successMessage.set(`Updated ${updated.name}.`);
      toast.success(`Updated ${updated.name}`);
      scheduleFocus(() => editButtonRefs.get(focusId) ?? null);
    } catch (error) {
      if (!shouldApplyMcpAsyncResult(envId, props.environmentId, gen, envGeneration)) return;
      const formatted = formatMcpErrorMessage(error, sensitiveValues, "update");
      editError.set(formatted.message);
      if (formatted.permissionDenied) permissionDenied.set(true);
    } finally {
      if (shouldApplyMcpAsyncResult(envId, props.environmentId, gen, envGeneration)) {
        editSaving.set(false);
      }
    }
  };

  const toggleServer = async (server: McpServerConfig, enabled: boolean) => {
    const envId = props.environmentId;
    if (envId === null || busyId() !== null || !writeAllowed()) return;
    const gen = envGeneration;
    const sensitiveValues = collectSensitiveValuesFromServer(server);
    busyId.set(server.id);
    errorMessage.set(null);
    successMessage.set(null);
    try {
      const updated = await props.registry.updateMcpServer(envId, server.id, { enabled });
      if (!shouldApplyMcpAsyncResult(envId, props.environmentId, gen, envGeneration)) return;
      setServersForEnv(
        envId,
        serverList().map((item) => (item.id === updated.id ? updated : item)),
      );
      clearProbeState(updated.id);
      permissionDenied.set(false);
      const msg = `${updated.name} ${updated.enabled ? "enabled" : "disabled"}.`;
      successMessage.set(msg);
      toast.success(msg);
    } catch (error) {
      if (!shouldApplyMcpAsyncResult(envId, props.environmentId, gen, envGeneration)) return;
      const formatted = formatMcpErrorMessage(error, sensitiveValues, "toggle");
      errorMessage.set(formatted.message);
      if (formatted.permissionDenied) permissionDenied.set(true);
    } finally {
      if (shouldApplyMcpAsyncResult(envId, props.environmentId, gen, envGeneration)) {
        busyId.set(null);
      }
    }
  };

  const requestDelete = (server: McpServerConfig) => {
    if (!writeAllowed() || busyId() !== null) return;
    errorMessage.set(null);
    successMessage.set(null);
    if (confirmDeleteId() === server.id) {
      cancelDeleteConfirm(true);
      return;
    }
    confirmDeleteId.set(server.id);
  };

  const confirmDelete = async (server: McpServerConfig) => {
    const envId = props.environmentId;
    if (envId === null || busyId() !== null || !writeAllowed()) return;
    const gen = envGeneration;
    const sensitiveValues = collectSensitiveValuesFromServer(server);
    busyId.set(server.id);
    errorMessage.set(null);
    successMessage.set(null);
    try {
      await props.registry.deleteMcpServer(envId, server.id);
      if (!shouldApplyMcpAsyncResult(envId, props.environmentId, gen, envGeneration)) return;
      setServersForEnv(
        envId,
        serverList().filter((item) => item.id !== server.id),
      );
      clearProbeState(server.id);
      if (editingId() === server.id) clearEditState();
      confirmDeleteId.set(null);
      permissionDenied.set(false);
      successMessage.set(`Deleted ${server.name}.`);
      toast.success(`Deleted ${server.name}`);
      scheduleFocus(() => addNameInputRef);
    } catch (error) {
      if (!shouldApplyMcpAsyncResult(envId, props.environmentId, gen, envGeneration)) return;
      const formatted = formatMcpErrorMessage(error, sensitiveValues, "delete");
      errorMessage.set(formatted.message);
      if (formatted.permissionDenied) permissionDenied.set(true);
    } finally {
      if (shouldApplyMcpAsyncResult(envId, props.environmentId, gen, envGeneration)) {
        busyId.set(null);
      }
    }
  };

  const addServer = async (draft: McpServerDraft) => {
    const envId = props.environmentId;
    if (envId === null || addSaving() || !writeAllowed()) return;
    const gen = envGeneration;
    const sensitiveValues = collectSensitiveValuesFromDraft(draft);
    addSaving.set(true);
    addError.set(null);
    errorMessage.set(null);
    successMessage.set(null);
    try {
      const created = await props.registry.createMcpServer(envId, buildMcpCreateRequest(draft));
      if (!shouldApplyMcpAsyncResult(envId, props.environmentId, gen, envGeneration)) return;
      setServersForEnv(envId, [...serverList(), created]);
      clearAddState();
      permissionDenied.set(false);
      successMessage.set(`Added ${created.name}.`);
      toast.success(`Added ${created.name}`);
      scheduleFocus(() => addNameInputRef);
    } catch (error) {
      if (!shouldApplyMcpAsyncResult(envId, props.environmentId, gen, envGeneration)) return;
      const formatted = formatMcpErrorMessage(error, sensitiveValues, "create");
      addError.set(formatted.message);
      if (formatted.permissionDenied) permissionDenied.set(true);
    } finally {
      if (shouldApplyMcpAsyncResult(envId, props.environmentId, gen, envGeneration)) {
        addSaving.set(false);
      }
    }
  };

  const probeServer = async (server: McpServerConfig) => {
    const envId = props.environmentId;
    if (envId === null || !writeAllowed()) return;
    if (probeStates()[server.id]?.status === "checking") return;
    const gen = envGeneration;
    const sensitiveValues = collectSensitiveValuesFromServer(server);
    probeStates.set({ ...probeStates(), [server.id]: { status: "checking" } });
    try {
      const result = await props.registry.probeMcpServer(envId, server.id);
      if (!shouldApplyMcpAsyncResult(envId, props.environmentId, gen, envGeneration)) return;
      probeStates.set({
        ...probeStates(),
        [server.id]: { status: "done", result },
      });
      if (result.status === "connected" && result.toolCount > 0) {
        expandedProbeIds.set({ ...expandedProbeIds(), [server.id]: true });
      }
      permissionDenied.set(false);
    } catch (error) {
      if (!shouldApplyMcpAsyncResult(envId, props.environmentId, gen, envGeneration)) return;
      const formatted = formatMcpErrorMessage(error, sensitiveValues, "probe");
      probeStates.set({
        ...probeStates(),
        [server.id]: { status: "failed", error: formatted.message },
      });
      if (formatted.permissionDenied) permissionDenied.set(true);
    }
  };

  const toggleProbeDetails = (serverId: string) => {
    const current = expandedProbeIds()[serverId] === true;
    expandedProbeIds.set({ ...expandedProbeIds(), [serverId]: !current });
  };

  const displayedBannerError = () => errorMessage() ?? props.loadError ?? null;
  const addDirty = computed(() => isMcpDraftDirty(addDraft(), { kind: "add" }));

  const configuredContent = () => (
    <Card class="gap-0 overflow-hidden border border-border/50 bg-card/50 pb-0 shadow-none">
      <CardHeader class="pb-4">
        <CardTitle title={`Configured Servers (${serverList().length})`} />
        <CardDescription description="Toggle servers on or off without removing their configuration. Secret values stay masked." />
      </CardHeader>

      <Separator class="bg-border/50" />

      <If
        when={serverList().length > 0}
        else={
          <CardContent class="py-6">
            <Text class="text-sm text-muted-foreground">
              {isLoading()
                ? "Loading MCP servers…"
                : "No MCP servers configured yet. Add a stdio or HTTP server below."}
            </Text>
          </CardContent>
        }
      >
        <Each of={serverList()} key={(server) => server.id}>
          {(server, index) => (
            <View>
              <If when={index() > 0}>
                <Separator class="bg-border/50" />
              </If>
              <View class="gap-3 px-6 py-4">
                <View class="flex-row items-center justify-between gap-4">
                  <View class="flex-1 min-w-0 gap-1">
                    <View class="flex-row flex-wrap items-center gap-2">
                      <Text class="text-sm font-medium text-foreground truncate">
                        {server().name}
                      </Text>
                      <Badge
                        label={server().transport.type}
                        variant={server().transport.type === "http" ? "outline" : "secondary"}
                        class={
                          server().transport.type === "http"
                            ? "font-mono border-sky-500/30 bg-sky-500/10 text-sky-700 dark:border-sky-400/30 dark:text-sky-300"
                            : "font-mono"
                        }
                      />
                      <If when={formatMcpProbeBadgeLabel(probeStates()[server().id])}>
                        {(label) => {
                          const state = () => probeStates()[server().id];
                          const badgeClass = () => {
                            const s = state();
                            if (!s || s.status === "checking") {
                              return "border-sky-500/30 bg-sky-500/10 text-sky-700 dark:border-sky-400/30 dark:text-sky-300";
                            }
                            if (s.status === "failed" || !s.result.ok || s.result.status === "error") {
                              return "border-destructive/40 bg-destructive/10 text-destructive";
                            }
                            if (s.result.status === "disabled") {
                              return "text-muted-foreground";
                            }
                            return "border-emerald-500/35 bg-emerald-500/10 text-emerald-800 dark:border-emerald-400/30 dark:text-emerald-300";
                          };
                          return (
                            <Badge
                              label={label()}
                              variant="outline"
                              class={badgeClass()}
                              testID={`mcp-server-probe-status-${server().id}`}
                            />
                          );
                        }}
                      </If>
                      <If when={formatMcpTransportMeta(server().transport)}>
                        {(meta) => (
                          <Text class="text-xs text-muted-foreground">{meta()}</Text>
                        )}
                      </If>
                      <If when={formatMcpProbeLatency(probeStates()[server().id])}>
                        {(latency) => (
                          <Text class="font-mono text-xs text-muted-foreground">{latency()}</Text>
                        )}
                      </If>
                    </View>
                    <Text class="font-mono text-xs text-muted-foreground truncate select-text">
                      {formatMcpTransportSummary(server().transport)}
                    </Text>
                  </View>

                  <View class="flex-row items-center gap-2 shrink-0">
                    <UiButton
                      size="sm"
                      variant="secondary"
                      label={probeStates()[server().id]?.status === "checking" ? "Testing…" : "Test"}
                      disabled={
                        !writeAllowed() ||
                        busyId() !== null ||
                        probeStates()[server().id]?.status === "checking"
                      }
                      leading={
                        probeStates()[server().id]?.status === "checking"
                          ? <Spinner class="size-3.5" />
                          : undefined
                      }
                      accessibilityLabel={`Test ${server().name}`}
                      onPress={() => void probeServer(server())}
                      testID={`mcp-server-probe-${server().id}`}
                    />
                    <View
                      ref={(el) => {
                        editButtonRefs.set(server().id, el as FocusableEl);
                      }}
                    >
                      <UiIconButton
                        icon="squarePen"
                        size="sm"
                        active={editingId() === server().id}
                        disabled={!writeAllowed() || busyId() !== null || editSaving()}
                        accessibilityLabel={`Edit ${server().name}`}
                        onPress={() => openEdit(server())}
                        testID={`mcp-edit-${server().id}`}
                      />
                    </View>

                    <Switch
                      checked={server().enabled}
                      disabled={!writeAllowed() || busyId() !== null}
                      onCheckedChange={({ checked }) => void toggleServer(server(), checked)}
                      accessibilityLabel={`Toggle ${server().name}`}
                      testID={`settings-mcp-toggle-${server().id}`}
                    />

                    <View
                      ref={(el) => {
                        deleteButtonRefs.set(server().id, el as FocusableEl);
                      }}
                    >
                      <UiButton
                        size="sm"
                        variant="danger"
                        label={busyId() === server().id ? "Deleting…" : "Delete"}
                        disabled={!writeAllowed() || busyId() !== null}
                        leading={busyId() === server().id ? <Spinner class="size-3.5" /> : undefined}
                        accessibilityLabel={`Delete ${server().name}`}
                        onPress={() => requestDelete(server())}
                        testID={`settings-mcp-delete-${server().id}`}
                      />
                    </View>
                  </View>
                </View>

                <If when={getMcpProbeError(probeStates()[server().id])}>
                  {(probeErr) => (
                    <View role="alert" testID={`mcp-server-probe-error-${server().id}`}>
                      <Alert variant="destructive" class="grid-cols-[1rem_1fr] gap-x-3">
                        <UiIcon name="octagonX" class="size-4 shrink-0 translate-y-0.5 text-current" />
                        <AlertDescription description={probeErr()} />
                      </Alert>
                    </View>
                  )}
                </If>

                <If
                  when={(() => {
                    const s = probeStates()[server().id];
                    return s?.status === "done" && s.result.status === "connected" && s.result.tools.length > 0
                      ? s.result
                      : null;
                  })()}
                >
                  {(result) => (
                    <View class="gap-2 rounded-lg border border-border/50 bg-muted/20 px-3 py-2" testID={`mcp-server-probe-tools-${server().id}`}>
                      <View class="flex-row items-center justify-between gap-2">
                        <Text class="text-xs font-medium text-foreground">
                          {`Discovered ${result().toolCount} ${result().toolCount === 1 ? "tool" : "tools"} (${result().latencyMs}ms)`}
                        </Text>
                        <UiButton
                          size="sm"
                          variant="ghost"
                          label={expandedProbeIds()[server().id] ? "Hide tools" : "Show tools"}
                          onPress={() => toggleProbeDetails(server().id)}
                          testID={`mcp-server-probe-toggle-${server().id}`}
                        />
                      </View>
                      <If when={expandedProbeIds()[server().id] === true}>
                        <View class="gap-1.5">
                          <Each of={result().tools} key={(tool) => tool.name}>
                            {(tool) => (
                              <View class="flex-row flex-wrap items-baseline gap-2">
                                <Text class="font-mono text-xs text-foreground">{tool().name}</Text>
                                <If when={tool().description}>
                                  {(desc) => (
                                    <Text class="text-xs text-muted-foreground flex-1 min-w-0 truncate">
                                      {desc()}
                                    </Text>
                                  )}
                                </If>
                              </View>
                            )}
                          </Each>
                        </View>
                      </If>
                    </View>
                  )}
                </If>

                <If when={confirmDeleteId() === server().id}>
                  <View role="alert" testID={`mcp-delete-confirm-row-${server().id}`}>
                    <Alert variant="destructive" class="grid-cols-[1rem_1fr] gap-x-3">
                      <UiIcon name="alertTriangle" class="size-4 shrink-0 translate-y-0.5 text-current" />
                      <View class="flex-row flex-wrap items-center justify-between gap-3">
                        <AlertDescription
                          description={`Remove "${server().name}" from this environment? Agents will stop receiving it.`}
                          class="flex-1 min-w-0"
                        />
                        <View class="flex-row items-center gap-2 shrink-0">
                          <UiButton
                            size="sm"
                            variant="secondary"
                            label="Cancel"
                            disabled={busyId() === server().id}
                            onPress={() => cancelDeleteConfirm(true)}
                            testID={`mcp-delete-cancel-${server().id}`}
                          />
                          <UiButton
                            size="sm"
                            variant="danger"
                            label={busyId() === server().id ? "Removing…" : "Remove"}
                            disabled={busyId() !== null}
                            leading={busyId() === server().id ? <Spinner class="size-3.5" /> : undefined}
                            onPress={() => void confirmDelete(server())}
                            testID={`mcp-delete-confirm-${server().id}`}
                          />
                        </View>
                      </View>
                    </Alert>
                  </View>
                </If>

                <If when={editingId() === server().id}>
                  <View class="mt-1 rounded-lg border border-border/50 bg-muted/20 p-4">
                    <McpServerForm
                      mode={{ kind: "edit", server: editingBaseline() ?? server() }}
                      draft={editDraft()}
                      onDraftChange={editDraft.set}
                      existingServers={serverList()}
                      saving={editSaving()}
                      disabled={!writeAllowed()}
                      removed={editRemoved()}
                      serverError={editError()}
                      submitLabel="Save changes"
                      submitBusyLabel="Saving…"
                      showCancel
                      cancelLabel="Cancel"
                      autoFocusName
                      testIDPrefix="mcp-edit"
                      attempted={editAttempted()}
                      onAttemptedChange={editAttempted.set}
                      onSubmit={saveEdit}
                      onCancel={() => cancelEdit(true)}
                    />
                  </View>
                </If>
              </View>
            </View>
          )}
        </Each>
      </If>

      <If
        when={
          editingId() !== null &&
          editingBaseline() !== null &&
          !serverList().some((item) => item.id === editingId())
        }
      >
        <Separator class="bg-border/50" />
        <View
          testID={`mcp-edit-orphaned-${editingId()}`}
          class="bg-muted/20 p-6"
        >
          <McpServerForm
            mode={{ kind: "edit", server: editingBaseline()! }}
            draft={editDraft()}
            onDraftChange={editDraft.set}
            existingServers={serverList()}
            saving={false}
            disabled
            removed
            serverError={editError()}
            submitLabel="Save changes"
            submitBusyLabel="Saving…"
            showCancel
            cancelLabel="Close"
            testIDPrefix="mcp-edit"
            attempted={editAttempted()}
            onAttemptedChange={editAttempted.set}
            onSubmit={saveEdit}
            onCancel={() => cancelEdit(true)}
          />
        </View>
      </If>
    </Card>
  );

  const addContent = () => (
    <Card class="gap-0 overflow-hidden border border-border/50 bg-card/50 shadow-none">
      <CardHeader class="pb-4">
        <CardTitle title="Add MCP Server" />
        <CardDescription description="Configure a local stdio process or a remote HTTP endpoint for this environment." />
      </CardHeader>
      <Separator class="bg-border/50" />
      <CardContent class="pt-5">
        <McpServerForm
          mode={{ kind: "add" }}
          draft={addDraft()}
          onDraftChange={addDraft.set}
          existingServers={serverList()}
          saving={addSaving()}
          disabled={!writeAllowed()}
          serverError={addError()}
          submitLabel="Add MCP server"
          submitBusyLabel="Adding…"
          showCancel={addDirty()}
          cancelLabel="Clear"
          testIDPrefix="settings-mcp-new"
          attempted={addAttempted()}
          onAttemptedChange={addAttempted.set}
          onSubmit={addServer}
          onCancel={() => {
            clearAddState();
            scheduleFocus(() => addNameInputRef);
          }}
          onNameInputRef={(el) => {
            addNameInputRef = el;
          }}
        />
      </CardContent>
    </Card>
  );

  return (
    <View class="gap-5" testID="settings-mcp-panel">
      <View class="flex-row items-start justify-between gap-3">
        <View class="flex-1 min-w-0 gap-1">
          <Text class="text-lg font-semibold tracking-tight text-foreground">MCP Servers</Text>
          <Text class="text-sm text-muted-foreground">
            Changes apply immediately to new sessions without restarting cgear.
          </Text>
        </View>
        <UiButton
          size="md"
          variant="secondary"
          label={isLoading() ? "Loading…" : "Refresh"}
          disabled={isLoading() || props.environmentId === null}
          leading={
            isLoading() ? (
              <Spinner class="size-3.5" />
            ) : (
              <UiIcon name="refresh" class="size-3.5 shrink-0 text-current" />
            )
          }
          onPress={handleRefresh}
          testID="settings-mcp-refresh"
        />
      </View>

      <If
        when={props.environmentId !== null}
        else={
          <Card class="border border-border/50 bg-card/50 shadow-none">
            <Empty>
              <EmptyHeader>
                <EmptyMedia variant="icon"><UiIcon name="terminal" class="size-6 shrink-0 text-foreground" /></EmptyMedia>
                <EmptyTitle title="No environment connected" />
                <EmptyDescription description="Pair or select an environment to configure MCP servers." />
              </EmptyHeader>
              <If when={props.onOpenPairing}>
                <EmptyContent>
                  <UiButton
                    size="md"
                    variant="primary"
                    label="Pair server"
                    onPress={() => props.onOpenPairing?.()}
                  />
                </EmptyContent>
              </If>
            </Empty>
          </Card>
        }
      >
        <View class="gap-5">
          <If when={!writeAllowed() || permissionDenied()}>
            <View role="alert" testID="settings-mcp-permission-notice">
              <Alert
                variant="default"
                class="grid-cols-[1rem_1fr] gap-x-3 border-amber-500/35 bg-amber-500/10 text-amber-800 dark:border-amber-400/30 dark:text-amber-300"
              >
                <UiIcon name="alertTriangle" class="size-4 shrink-0 translate-y-0.5 text-current" />
                <AlertDescription
                  description={
                    writeAllowed()
                      ? "This session lacks permission (access:write) to modify MCP servers on the selected environment. Drafts are preserved."
                      : "This connection is read-only for MCP servers (missing access:write permission)."
                  }
                />
              </Alert>
            </View>
          </If>

          <If when={displayedBannerError()}>
            {(message) => (
              <View role="alert" testID="settings-mcp-error">
                <Alert variant="destructive" class="grid-cols-[1rem_1fr] gap-x-3">
                  <UiIcon name="octagonX" class="size-4 shrink-0 translate-y-0.5 text-current" />
                  <AlertDescription description={message()} />
                </Alert>
              </View>
            )}
          </If>

          <If when={successMessage()}>
            {(message) => (
              <View role="status" testID="settings-mcp-success">
                <Alert
                  variant="default"
                  class="grid-cols-[1rem_1fr] gap-x-3 border-emerald-500/30 bg-emerald-500/10 text-emerald-800 dark:border-emerald-400/30 dark:text-emerald-300"
                >
                  <UiIcon name="checkCircle" class="size-4 shrink-0 translate-y-0.5 text-current" />
                  <AlertDescription description={message()} />
                </Alert>
              </View>
            )}
          </If>

          {props.wrapSection
            ? props.wrapSection("mcp-configured", configuredContent())
            : configuredContent()}
          {props.wrapSection
            ? props.wrapSection("mcp-add", addContent())
            : addContent()}
        </View>
      </If>
    </View>
  );
}
