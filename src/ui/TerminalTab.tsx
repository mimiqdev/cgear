import { computed, effect, Scroll, signal, Text, View } from "nsh";
import { Button, Input } from "nsh/base";

import type { TerminalId, TerminalSessionInfo } from "../contracts";
import type { ClientRegistry } from "../runtime";
import { describeError, stripAnsi } from "./logic";
import { UiBadge, UiButton, UiErrorBanner } from "./primitives";

export interface TerminalTabProps {
  registry: ClientRegistry;
}

export function TerminalTab(props: TerminalTabProps) {
  const environmentId = computed(() => props.registry.activeEnvironmentId());
  const threadId = computed(() => props.registry.activeThreadId());
  const store = computed(() => props.registry.activeStore());

  const terminals = signal<TerminalSessionInfo[]>([]);
  const selectedId = signal<TerminalId | null>(null);
  const loading = signal(false);
  const error = signal<string | null>(null);
  const actionError = signal<string | null>(null);
  const creating = signal(false);
  const closingId = signal<TerminalId | null>(null);

  const commandInput = signal("");
  const sending = signal(false);
  const colsInput = signal("80");
  const rowsInput = signal("24");
  const resizing = signal(false);
  const resizeStatus = signal<string | null>(null);

  let listGeneration = 0;
  let lastContext = "";

  const selectedTerminal = computed(() => {
    const id = selectedId();
    if (id === null) return null;
    return terminals().find((terminal) => terminal.id === id) ?? null;
  });
  const buffer = computed(() => {
    const id = selectedId();
    if (id === null) return null;
    const currentStore = store();
    if (currentStore === null) return null;
    return currentStore.terminalBuffers()[id] ?? null;
  });
  const outputText = computed(() => stripAnsi(buffer()?.output ?? ""));

  const loadTerminals = async (env: string, tid: string) => {
    const mine = ++listGeneration;
    loading.set(true);
    error.set(null);
    try {
      const list = await props.registry.listTerminals(env, tid);
      if (mine !== listGeneration) return;
      terminals.set(list);
      const current = selectedId();
      if (current === null || !list.some((terminal) => terminal.id === current)) {
        selectedId.set(list[0]?.id ?? null);
      }
    } catch (listError) {
      if (mine !== listGeneration) return;
      error.set(describeError(listError));
    } finally {
      if (mine === listGeneration) loading.set(false);
    }
  };

  effect(() => {
    const env = environmentId();
    const tid = threadId();
    const contextKey = `${env ?? ""}:${tid ?? ""}`;
    if (contextKey !== lastContext) {
      lastContext = contextKey;
      listGeneration += 1;
      terminals.set([]);
      selectedId.set(null);
      loading.set(false);
      error.set(null);
      actionError.set(null);
      creating.set(false);
      closingId.set(null);
      commandInput.set("");
      sending.set(false);
      colsInput.set("80");
      rowsInput.set("24");
      resizing.set(false);
      resizeStatus.set(null);
    }
    if (env !== null && tid !== null) {
      void loadTerminals(env, tid);
    }
  });

  effect(() => {
    const env = environmentId();
    const tid = threadId();
    const id = selectedId();
    if (env === null || tid === null || id === null) return;
    void props.registry
      .attachTerminal(env, tid, id)
      .catch((attachError) => actionError.set(describeError(attachError)));
    return () => {
      void props.registry.detachTerminal(env, id).catch(() => undefined);
    };
  });

  effect(() => {
    const terminal = selectedTerminal();
    if (terminal === null) return;
    colsInput.set(String(terminal.cols));
    rowsInput.set(String(terminal.rows));
    resizeStatus.set(null);
  });

  const selectTerminal = (id: TerminalId) => {
    if (selectedId() === id) return;
    actionError.set(null);
    resizeStatus.set(null);
    selectedId.set(id);
  };

  const createTerminal = async () => {
    const env = environmentId();
    const tid = threadId();
    if (env === null || tid === null || creating()) return;
    creating.set(true);
    actionError.set(null);
    try {
      const created = await props.registry.createTerminal(env, tid, {
        cols: 80,
        rows: 24,
      });
      terminals.update((list) => [
        ...list.filter((terminal) => terminal.id !== created.id),
        created,
      ]);
      selectedId.set(created.id);
    } catch (createError) {
      actionError.set(describeError(createError));
    } finally {
      creating.set(false);
    }
  };

  const closeTerminal = async (terminal: TerminalSessionInfo) => {
    const env = environmentId();
    const tid = threadId();
    if (env === null || tid === null || closingId() !== null) return;
    closingId.set(terminal.id);
    actionError.set(null);
    try {
      await props.registry.deleteTerminal(env, tid, terminal.id);
      store()?.clearTerminalBuffer(terminal.id);
      const remaining = terminals().filter((entry) => entry.id !== terminal.id);
      terminals.set(remaining);
      if (selectedId() === terminal.id) {
        selectedId.set(remaining[0]?.id ?? null);
      }
    } catch (deleteError) {
      actionError.set(describeError(deleteError));
    } finally {
      closingId.set(null);
    }
  };

  const sendInput = async () => {
    const env = environmentId();
    const id = selectedId();
    if (env === null || id === null || sending()) return;
    const value = commandInput();
    if (value === "") return;
    sending.set(true);
    actionError.set(null);
    try {
      await props.registry.sendTerminalInput(env, id, `${value}\n`);
      commandInput.set("");
    } catch (sendError) {
      actionError.set(describeError(sendError));
    } finally {
      sending.set(false);
    }
  };

  const resizeTerminal = async () => {
    const env = environmentId();
    const id = selectedId();
    if (env === null || id === null || resizing()) return;
    const cols = Number(colsInput().trim());
    const rows = Number(rowsInput().trim());
    if (
      !Number.isInteger(cols) ||
      !Number.isInteger(rows) ||
      cols < 1 ||
      cols > 1000 ||
      rows < 1 ||
      rows > 1000
    ) {
      actionError.set("Columns and rows must be whole numbers between 1 and 1000.");
      return;
    }
    resizing.set(true);
    actionError.set(null);
    resizeStatus.set(null);
    try {
      await props.registry.resizeTerminal(env, id, cols, rows);
      terminals.update((list) =>
        list.map((terminal) =>
          terminal.id === id ? { ...terminal, cols, rows } : terminal,
        ),
      );
      resizeStatus.set(`Resized to ${cols}×${rows}`);
    } catch (resizeError) {
      actionError.set(describeError(resizeError));
    } finally {
      resizing.set(false);
    }
  };

  return (
    <View class="h-full min-h-0 flex-col">
      <View class="shrink-0 gap-2 border-b border-border p-2">
        <View class="flex-row items-center gap-2">
          <Text class="flex-1 text-xs font-medium text-muted-foreground">
            {`Terminals (${terminals().length})`}
          </Text>
          <UiButton
            size="xs"
            variant="secondary"
            label={loading() ? "Refreshing…" : "Refresh"}
            disabled={loading()}
            onPress={() => {
              const env = environmentId();
              const tid = threadId();
              if (env !== null && tid !== null) void loadTerminals(env, tid);
            }}
            testID="terminal-refresh"
          />
          <UiButton
            size="xs"
            variant="primary"
            label={creating() ? "Creating…" : "New terminal"}
            busy={creating()}
            disabled={creating()}
            onPress={() => void createTerminal()}
            testID="terminal-new"
          />
        </View>

        <If when={terminals().length === 0}>
          <Text class="text-xs text-muted-foreground">
            No terminals yet. Create one to start an interactive shell.
          </Text>
        </If>

        <If when={terminals().length > 0}>
          <Scroll style={{ maxHeight: 150 }} contentClass="gap-0.5">
            <Each of={terminals()} key={(terminal) => terminal.id}>
              {(terminal) => (
                <View
                  class="flex-row items-center gap-1 rounded-md"
                  classList={{ "bg-accent": selectedId() === terminal().id }}
                >
                  <Button
                    onPress={() => selectTerminal(terminal().id)}
                    accessibilityLabel={`Attach terminal ${terminal().id}`}
                    testID={`terminal-select-${terminal().id}`}
                    class="flex-1 min-w-0 flex-row items-center gap-1.5 rounded-md px-1.5 py-1 hover:bg-accent"
                  >
                    <UiBadge
                      label={terminal().running ? "Running" : "Exited"}
                      tone={terminal().running ? "success" : "neutral"}
                    />
                    <Text class="flex-1 min-w-0 truncate text-xs text-foreground">
                      {terminal().shell}
                    </Text>
                    <Text class="text-xs text-muted-foreground">
                      {`${terminal().cols}×${terminal().rows}`}
                    </Text>
                  </Button>
                  <UiButton
                    size="xs"
                    variant="ghost"
                    label={closingId() === terminal().id ? "Closing…" : "Close"}
                    busy={closingId() === terminal().id}
                    disabled={closingId() !== null}
                    onPress={() => void closeTerminal(terminal())}
                    testID={`terminal-close-${terminal().id}`}
                  />
                </View>
              )}
            </Each>
          </Scroll>
        </If>
      </View>

      <View class="flex-1 min-h-0 gap-2 p-2">
        <UiErrorBanner message={error()} />
        <UiErrorBanner message={actionError()} />

        <If when={selectedTerminal() !== null}>
          <View class="flex-1 min-h-0 gap-2">
            <View class="flex-row flex-wrap items-center gap-1.5">
              <Text class="text-xs font-medium text-foreground">
                {selectedTerminal()?.shell ?? ""}
              </Text>
              <Text class="flex-1 min-w-0 truncate text-xs text-muted-foreground">
                {selectedTerminal()?.cwd ?? ""}
              </Text>
              <UiBadge
                label={selectedTerminal()?.running === true ? "Running" : "Exited"}
                tone={selectedTerminal()?.running === true ? "success" : "neutral"}
              />
            </View>

            <Scroll
              testID="terminal-output"
              class="flex-1 min-h-0 rounded-md border border-border bg-background"
              contentClass="p-2"
            >
              <If when={outputText() === ""}>
                <Text class="text-xs text-muted-foreground">
                  No output yet. Send a command below.
                </Text>
              </If>
              <If when={outputText() !== ""}>
                <Text class="text-xs font-mono text-foreground select-text">
                  {outputText()}
                </Text>
              </If>
              <If when={buffer()?.exited === true}>
                <Text class="pt-1 text-xs text-muted-foreground">
                  {`Process exited${buffer()?.exitCode !== null && buffer()?.exitCode !== undefined ? ` (code ${buffer()?.exitCode})` : ""}.`}
                </Text>
              </If>
            </Scroll>

            <View class="flex-row items-center gap-1.5">
              <Input
                value={commandInput()}
                onChange={({ value }) => commandInput.set(value)}
                onSubmit={() => void sendInput()}
                placeholder="Type a command and press Enter…"
                autoCapitalize="none"
                autoCorrect={false}
                testID="terminal-input"
                class="flex-1 min-w-0 rounded-md border border-input bg-background px-2 py-1 text-xs font-mono text-foreground placeholder:text-muted-foreground focus:border-ring focus:ring-2 focus:ring-ring"
              />
              <UiButton
                size="xs"
                variant="primary"
                label={sending() ? "Sending…" : "Send"}
                busy={sending()}
                disabled={sending() || commandInput() === ""}
                onPress={() => void sendInput()}
                testID="terminal-send"
              />
            </View>

            <View class="flex-row flex-wrap items-center gap-1.5">
              <Text class="text-xs text-muted-foreground">Size</Text>
              <Input
                value={colsInput()}
                onChange={({ value }) => colsInput.set(value)}
                accessibilityLabel="Terminal columns"
                testID="terminal-cols"
                class="rounded-md border border-input bg-background px-1.5 py-1 text-xs text-foreground focus:border-ring focus:ring-2 focus:ring-ring"
                style={{ width: 56 }}
              />
              <Text class="text-xs text-muted-foreground">×</Text>
              <Input
                value={rowsInput()}
                onChange={({ value }) => rowsInput.set(value)}
                accessibilityLabel="Terminal rows"
                testID="terminal-rows"
                class="rounded-md border border-input bg-background px-1.5 py-1 text-xs text-foreground focus:border-ring focus:ring-2 focus:ring-ring"
                style={{ width: 56 }}
              />
              <UiButton
                size="xs"
                variant="secondary"
                label={resizing() ? "Resizing…" : "Resize"}
                busy={resizing()}
                disabled={resizing()}
                onPress={() => void resizeTerminal()}
                testID="terminal-resize"
              />
              <If when={resizeStatus() !== null}>
                <Text class="text-xs text-emerald-700 dark:text-emerald-300">
                  {resizeStatus()}
                </Text>
              </If>
            </View>
          </View>
        </If>

        <If when={selectedTerminal() === null}>
          <View class="flex-1 items-center justify-center rounded-md border border-dashed border-border p-4">
            <Text class="text-center text-xs text-muted-foreground">
              Select a terminal or create a new one to attach and view live output.
            </Text>
          </View>
        </If>
      </View>
    </View>
  );
}
