import type { InputRef, JSX } from "nsh";
import { cleanup, computed, effect, Image, signal, Text, View } from "nsh";
import { Button, Input, Select, Switch } from "nsh/base";

import type { EnvironmentId, McpServerConfig } from "../contracts";
import type { ClientRegistry } from "../runtime";
import { ICONS } from "./icons";
import {
  SelectTrigger,
  UiBadge,
  UiButton,
  UiErrorBanner,
} from "./primitives";
import {
  activeVariablesOf,
  buildMcpCreateRequest,
  buildMcpUpdateRequest,
  collectSensitiveValuesFromDraft,
  collectSensitiveValuesFromServer,
  createEmptyMcpDraft,
  createMcpDraftFromServer,
  formatMcpErrorMessage,
  formatMcpTransportMeta,
  formatMcpTransportSummary,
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
  type McpServerDraft,
  type McpServerDraftProblem,
  type McpServerFormMode,
  type McpTransportKind,
  type McpVariableDraft,
} from "./mcpServerForm";

type FocusableEl = { focus?: () => void } | null;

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
    <View class="gap-2.5" testID={`${fieldPrefix()}-form`}>
      <View class="flex-row flex-wrap items-start gap-2.5">
        <View class="flex-1 min-w-0 gap-1">
          <Text class="text-xs font-medium text-muted-foreground">Server name</Text>
          <Input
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
            class="w-full rounded-md border bg-background px-2.5 py-1.5 text-sm text-foreground placeholder:text-muted-foreground focus:border-ring focus:ring-2 focus:ring-ring disabled:opacity-50"
            classList={{
              "border-red-500/80": nameProblem() !== null,
              "border-input": nameProblem() === null,
            }}
          />
          <If when={nameProblem()}>
            {(problem) => (
              <View role="alert" testID={`${fieldPrefix()}-name-error`}>
                <Text class="text-xs text-red-700 dark:text-red-300">
                  {mcpProblemMessage(problem())}
                </Text>
              </View>
            )}
          </If>
        </View>

        <View class="gap-1 shrink-0">
          <Text class="text-xs font-medium text-muted-foreground">Transport</Text>
          <Select
            items={MCP_TRANSPORT_ITEMS}
            value={props.draft.kind}
            disabled={isFormDisabled()}
            onChange={({ value }) => {
              if (value === "stdio" || value === "http") {
                updateDraft({ kind: value });
              }
            }}
            accessibilityLabel="MCP server transport"
            testID={transportTestID()}
            trigger={
              <SelectTrigger
                label={props.draft.kind}
                minWidth={104}
                maxWidth={140}
                mono
              />
            }
            popupClass="rounded-lg border border-border bg-popover p-1 text-popover-foreground shadow-md"
            itemClass="rounded-md px-2 py-1.5 text-xs focus:bg-accent focus:text-accent-foreground disabled:opacity-50"
          />
        </View>
      </View>

      <If when={props.draft.kind === "stdio"}>
        <View class="gap-2.5">
          <View class="flex-row flex-wrap items-start gap-2.5">
            <View class="flex-1 min-w-0 gap-1">
              <Text class="text-xs font-medium text-muted-foreground">Command</Text>
              <Input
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
                class="w-full rounded-md border bg-background px-2.5 py-1.5 font-mono text-xs text-foreground placeholder:text-muted-foreground focus:border-ring focus:ring-2 focus:ring-ring disabled:opacity-50"
                classList={{
                  "border-red-500/80": commandProblem() !== null,
                  "border-input": commandProblem() === null,
                }}
              />
              <If when={commandProblem()}>
                {(problem) => (
                  <View role="alert" testID={`${fieldPrefix()}-command-error`}>
                    <Text class="text-xs text-red-700 dark:text-red-300">
                      {mcpProblemMessage(problem())}
                    </Text>
                  </View>
                )}
              </If>
            </View>

            <View class="flex-1 min-w-0 gap-1">
              <Text class="text-xs font-medium text-muted-foreground">Arguments (one per line)</Text>
              <Input
                testID={argsTestID()}
                value={props.draft.args}
                disabled={isFormDisabled()}
                onChange={({ value }) => updateDraft({ args: value })}
                placeholder={"-y\n@modelcontextprotocol/server-filesystem\n."}
                accessibilityLabel="Arguments, one per line"
                multiline
                submitBehavior="newline"
                autoCapitalize="none"
                autoCorrect={false}
                style={{ minHeight: 64 }}
                class="w-full rounded-md border border-input bg-background px-2.5 py-1.5 font-mono text-xs text-foreground placeholder:text-muted-foreground focus:border-ring focus:ring-2 focus:ring-ring disabled:opacity-50"
              />
            </View>
          </View>
        </View>
      </If>

      <If when={props.draft.kind === "http"}>
        <View class="gap-1">
          <Text class="text-xs font-medium text-muted-foreground">Server URL</Text>
          <Input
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
            class="w-full rounded-md border bg-background px-2.5 py-1.5 font-mono text-xs text-foreground placeholder:text-muted-foreground focus:border-ring focus:ring-2 focus:ring-ring disabled:opacity-50"
            classList={{
              "border-red-500/80": urlProblem() !== null,
              "border-input": urlProblem() === null,
            }}
          />
          <If when={urlProblem()}>
            {(problem) => (
              <View role="alert" testID={`${fieldPrefix()}-url-error`}>
                <Text class="text-xs text-red-700 dark:text-red-300">
                  {mcpProblemMessage(problem())}
                </Text>
              </View>
            )}
          </If>
        </View>
      </If>

      <View class="gap-2 pt-0.5">
        <View class="flex-row items-center justify-between gap-2">
          <Text class="text-xs font-medium text-muted-foreground">
            {props.draft.kind === "http" ? "Headers" : "Environment variables"}
          </Text>
          <UiButton
            size="xs"
            variant="secondary"
            label={props.draft.kind === "http" ? "Add header" : "Add variable"}
            disabled={isFormDisabled()}
            onPress={addVariable}
            testID={`${fieldPrefix()}-var-add`}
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
              <View class="gap-1">
                <View class="flex-row flex-wrap items-center gap-2">
                  <Input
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
                    style={{ width: 148 }}
                    class="shrink-0 rounded-md border bg-background px-2 py-1 font-mono text-xs text-foreground placeholder:text-muted-foreground focus:border-ring focus:ring-2 focus:ring-ring disabled:opacity-50"
                    classList={{
                      "border-red-500/80": nameInvalid(),
                      "border-input": !nameInvalid(),
                    }}
                  />
                  <Input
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
                    class="flex-1 min-w-0 rounded-md border bg-background px-2 py-1 font-mono text-xs text-foreground placeholder:text-muted-foreground focus:border-ring focus:ring-2 focus:ring-ring disabled:opacity-50"
                    classList={{
                      "border-red-500/80": valueInvalid(),
                      "border-input": !valueInvalid(),
                    }}
                  />
                  <Button
                    testID={`${fieldPrefix()}-var-secret-${index()}`}
                    disabled={isFormDisabled() || keepsSaved()}
                    selected={variable().sensitive}
                    accessibilityLabel={
                      variable().sensitive
                        ? `Mark ${variable().name || "entry"} as non-secret`
                        : `Mark ${variable().name || "entry"} as secret`
                    }
                    accessibilityState={{ checked: variable().sensitive }}
                    onPress={() =>
                      updateVariable(variable().id, { sensitive: !variable().sensitive })
                    }
                    class="h-6 shrink-0 flex-row items-center justify-center rounded-md border px-2 text-xs transition focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring disabled:opacity-40"
                    classList={{
                      "border-amber-500/40 bg-amber-500/12 text-amber-800 dark:text-amber-300":
                        variable().sensitive,
                      "border-border/70 bg-background text-muted-foreground hover:bg-accent/80 hover:text-foreground":
                        !variable().sensitive,
                    }}
                  >
                    <Text class="text-xs font-medium">
                      {variable().sensitive ? "Secret" : "Plain"}
                    </Text>
                  </Button>
                  <Button
                    testID={`${fieldPrefix()}-var-remove-${index()}`}
                    disabled={isFormDisabled()}
                    accessibilityLabel={
                      props.draft.kind === "http" ? "Remove header" : "Remove variable"
                    }
                    onPress={() => removeVariable(variable().id)}
                    class="size-6 shrink-0 items-center justify-center rounded-md text-muted-foreground transition hover:bg-red-500/10 hover:text-red-700 focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring disabled:opacity-40 dark:hover:text-red-300"
                  >
                    <Image src={ICONS.x} class="size-3 shrink-0 tint-muted-foreground" />
                  </Button>
                </View>
                <If when={rowProblem()}>
                  {(problem) => (
                    <View role="alert" testID={`${fieldPrefix()}-var-error-${index()}`}>
                      <Text class="text-xs text-red-700 dark:text-red-300">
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
          class="rounded-md border border-red-500/30 bg-red-500/10 px-2.5 py-2"
        >
          <Text class="text-xs text-red-700 dark:text-red-300">
            This MCP server no longer exists.
          </Text>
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
            class="rounded-md border border-red-500/30 bg-red-500/10 px-2.5 py-2"
          >
            <Text class="text-xs leading-relaxed text-red-700 dark:text-red-300 select-text">
              {message()}
            </Text>
          </View>
        )}
      </If>

      <View class="flex-row items-center justify-end gap-2 pt-0.5">
        <If when={props.showCancel && props.onCancel}>
          <UiButton
            size="xs"
            variant="ghost"
            label={props.cancelLabel ?? "Cancel"}
            disabled={props.saving}
            onPress={() => props.onCancel?.()}
            testID={cancelTestID()}
          />
        </If>
        <UiButton
          size="xs"
          variant="primary"
          label={props.saving ? props.submitBusyLabel : props.submitLabel}
          busy={props.saving}
          disabled={isFormDisabled()}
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

  const resetAllLocalState = () => {
    errorMessage.set(null);
    successMessage.set(null);
    permissionDenied.set(false);
    busyId.set(null);
    confirmDeleteId.set(null);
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
      const focusId = updated.id;
      clearEditState();
      permissionDenied.set(false);
      successMessage.set(`Updated ${updated.name}.`);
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
      permissionDenied.set(false);
      successMessage.set(`${updated.name} ${updated.enabled ? "enabled" : "disabled"}.`);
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
      if (editingId() === server.id) clearEditState();
      confirmDeleteId.set(null);
      permissionDenied.set(false);
      successMessage.set(`Deleted ${server.name}.`);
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

  const displayedBannerError = () => errorMessage() ?? props.loadError ?? null;
  const addDirty = computed(() => isMcpDraftDirty(addDraft(), { kind: "add" }));

  const configuredContent = () => (
    <View class="overflow-hidden rounded-xl border border-border/70 bg-card/70">
      <View class="gap-0.5 border-b border-border/50 px-3.5 py-2.5">
        <Text class="text-xs font-semibold text-foreground">
          {`Configured Servers (${serverList().length})`}
        </Text>
        <Text class="text-xs text-muted-foreground">
          Toggle servers on or off without removing their configuration. Secret values stay masked.
        </Text>
      </View>

      <If
        when={serverList().length > 0}
        else={
          <View class="px-3.5 py-3">
            <Text class="text-xs text-muted-foreground">
              {isLoading()
                ? "Loading MCP servers…"
                : "No MCP servers configured yet. Add a stdio or HTTP server below."}
            </Text>
          </View>
        }
      >
        <Each of={serverList()} key={(server) => server.id}>
          {(server) => (
            <View class="gap-2 border-b border-border/50 px-3.5 py-3 last:border-b-0">
              <View class="flex-row items-center justify-between gap-3">
                <View class="flex-1 min-w-0 gap-1">
                  <View class="flex-row flex-wrap items-center gap-1.5">
                    <Text class="text-sm font-medium text-foreground truncate">
                      {server().name}
                    </Text>
                    <UiBadge
                      label={server().transport.type}
                      tone={server().transport.type === "http" ? "info" : "neutral"}
                      mono
                    />
                    <If when={formatMcpTransportMeta(server().transport)}>
                      {(meta) => (
                        <Text class="text-xs text-muted-foreground">{meta()}</Text>
                      )}
                    </If>
                  </View>
                  <Text class="text-xs font-mono text-muted-foreground truncate select-text">
                    {formatMcpTransportSummary(server().transport)}
                  </Text>
                </View>

                <View class="flex-row items-center gap-2 shrink-0">
                  <Button
                    ref={(el) => {
                      editButtonRefs.set(server().id, el ?? null);
                    }}
                    disabled={!writeAllowed() || busyId() !== null || editSaving()}
                    selected={editingId() === server().id}
                    accessibilityLabel={`Edit ${server().name}`}
                    onPress={() => openEdit(server())}
                    testID={`mcp-edit-${server().id}`}
                    class="size-6 items-center justify-center rounded-md transition active:opacity-80 focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring disabled:opacity-35"
                    classList={{
                      "bg-accent text-foreground": editingId() === server().id,
                      "bg-transparent hover:bg-accent/80": editingId() !== server().id,
                    }}
                  >
                    <Image
                      src={ICONS.pencil}
                      class={`size-3 shrink-0 ${editingId() === server().id ? "tint-foreground" : "tint-muted-foreground"}`}
                    />
                  </Button>

                  <Switch
                    checked={server().enabled}
                    disabled={!writeAllowed() || busyId() !== null}
                    onChange={({ checked }) => void toggleServer(server(), checked)}
                    accessibilityLabel={`Toggle ${server().name}`}
                    testID={`settings-mcp-toggle-${server().id}`}
                    trackClass="h-5 w-9 rounded-full border border-border bg-muted transition-colors checked:border-primary checked:bg-primary disabled:opacity-40"
                    thumbClass="size-4 rounded-full bg-background shadow-sm translate-x-0.5 checked:translate-x-4 transition-transform"
                  />

                  <Button
                    ref={(el) => {
                      deleteButtonRefs.set(server().id, el ?? null);
                    }}
                    disabled={!writeAllowed() || busyId() !== null}
                    busy={busyId() === server().id}
                    accessibilityLabel={`Delete ${server().name}`}
                    onPress={() => requestDelete(server())}
                    testID={`settings-mcp-delete-${server().id}`}
                    class="h-6 flex-row items-center justify-center rounded-md border border-red-600/20 bg-red-600 px-2 text-xs font-medium text-white transition hover:bg-red-700 focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring disabled:opacity-40 dark:border-red-400/30 dark:bg-red-500 dark:hover:bg-red-400"
                  >
                    <Text class="truncate">
                      {busyId() === server().id ? "Deleting…" : "Delete"}
                    </Text>
                  </Button>
                </View>
              </View>

              <If when={confirmDeleteId() === server().id}>
                <View
                  role="alert"
                  testID={`mcp-delete-confirm-row-${server().id}`}
                  class="flex-row flex-wrap items-center justify-between gap-2 rounded-lg border border-red-500/30 bg-red-500/10 px-3 py-2"
                >
                  <Text class="flex-1 min-w-0 text-xs text-red-700 dark:text-red-300">
                    {`Remove "${server().name}" from this environment? Agents will stop receiving it.`}
                  </Text>
                  <View class="flex-row items-center gap-2 shrink-0">
                    <UiButton
                      size="xs"
                      variant="ghost"
                      label="Cancel"
                      disabled={busyId() === server().id}
                      onPress={() => cancelDeleteConfirm(true)}
                      testID={`mcp-delete-cancel-${server().id}`}
                    />
                    <UiButton
                      size="xs"
                      variant="danger"
                      label={busyId() === server().id ? "Removing…" : "Remove"}
                      busy={busyId() === server().id}
                      disabled={busyId() !== null}
                      onPress={() => void confirmDelete(server())}
                      testID={`mcp-delete-confirm-${server().id}`}
                    />
                  </View>
                </View>
              </If>

              <If when={editingId() === server().id}>
                <View class="mt-1 rounded-lg border border-border/70 bg-muted/25 p-3">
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
        <View
          testID={`mcp-edit-orphaned-${editingId()}`}
          class="gap-2.5 border-t border-border/50 bg-muted/25 p-3.5"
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
    </View>
  );

  const addContent = () => (
    <View class="overflow-hidden rounded-xl border border-border/70 bg-card/70">
      <View class="gap-0.5 border-b border-border/50 px-3.5 py-2.5">
        <Text class="text-xs font-semibold text-foreground">Add MCP Server</Text>
        <Text class="text-xs text-muted-foreground">
          Configure a local stdio process or a remote HTTP endpoint for this environment.
        </Text>
      </View>
      <View class="p-3.5">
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
      </View>
    </View>
  );

  return (
    <View class="gap-5" testID="settings-mcp-panel">
      <View class="flex-row items-start justify-between gap-3">
        <View class="flex-1 min-w-0 gap-0.5">
          <Text class="text-base font-semibold tracking-tight text-foreground">MCP Servers</Text>
          <Text class="text-xs leading-relaxed text-muted-foreground">
            Manage Model Context Protocol tool servers exposed to agent sessions.
          </Text>
        </View>
        <UiButton
          size="sm"
          variant="secondary"
          label={isLoading() ? "Loading…" : "Refresh"}
          busy={isLoading()}
          disabled={isLoading() || props.environmentId === null}
          onPress={handleRefresh}
          testID="settings-mcp-refresh"
        />
      </View>

      <If
        when={props.environmentId !== null}
        else={
          <View class="flex-row items-center justify-between gap-3 rounded-xl border border-border/70 bg-muted/35 p-3.5">
            <View class="flex-1 min-w-0 gap-0.5">
              <Text class="text-sm font-medium text-foreground">No environment connected</Text>
              <Text class="text-xs text-muted-foreground">
                Pair or select an environment to configure MCP servers.
              </Text>
            </View>
            <If when={props.onOpenPairing}>
              <UiButton
                size="sm"
                variant="primary"
                label="Pair server"
                onPress={() => props.onOpenPairing?.()}
              />
            </If>
          </View>
        }
      >
        <View class="gap-5">
          <If when={!writeAllowed() || permissionDenied()}>
            <View
              role="alert"
              testID="settings-mcp-permission-notice"
              class="rounded-lg border border-amber-500/30 bg-amber-500/10 px-3 py-2"
            >
              <Text class="text-xs leading-relaxed text-amber-800 dark:text-amber-300">
                {writeAllowed()
                  ? "This session lacks permission (access:write) to modify MCP servers on the selected environment. Drafts are preserved."
                  : "This connection is read-only for MCP servers (missing access:write permission)."}
              </Text>
            </View>
          </If>

          <If when={displayedBannerError()}>
            {(message) => (
              <View role="alert" testID="settings-mcp-error">
                <UiErrorBanner message={message()} />
              </View>
            )}
          </If>

          <If when={successMessage()}>
            {(message) => (
              <View role="status" testID="settings-mcp-success">
                <UiErrorBanner message={message()} tone="success" />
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
