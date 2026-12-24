import { computed, effect, Scroll, signal, Text, View } from "nsh";
import { Button, Input } from "nsh/base";

import type { TerminalId, TerminalSessionInfo } from "../contracts";
import type { ClientRegistry } from "../runtime/registry";
import { UiIcon } from "./icons";
import { describeError } from "./logic";
import { UiButton, UiErrorBanner } from "./primitives";

export interface TerminalTabProps {
  registry: ClientRegistry;
  onOpenFile?: ((path: string, line?: number) => void) | undefined;
  requestedTerminalId?: TerminalId | null | undefined;
  onTerminalOpened?: ((terminalId: TerminalId) => void) | undefined;
}

/**
 * Minimal PTY shell placeholder. Custom VT/pane/find/link rendering has been removed
 * ahead of the upcoming `libghostty` integration; backend `PtyManager` stays intact.
 */
export function TerminalTab(props: TerminalTabProps) {
  const store = computed(() => props.registry.activeStore());
  const environmentId = computed(() => props.registry.activeEnvironmentId());
  const threadId = computed(() => props.registry.activeThreadId());
  const canOperate = computed(() =>
    props.registry.hasSessionScope(environmentId(), "orchestration:operate"),
  );

  const terminals = signal<TerminalSessionInfo[]>([]);
  const activeId = signal<TerminalId | null>(null);
  const commandInput = signal("");
  const busy = signal(false);
  const error = signal<string | null>(null);
  let lastScopeKey: string | null = null;

  const activeBuffer = computed(() => {
    const id = activeId();
    if (id === null) return "";
    const buf = store()?.terminalBuffers()[id];
    if (!buf) return "";
    return buf.chunks.join("");
  });

  const activeSession = computed(
    () => terminals().find((t) => t.id === activeId()) ?? null,
  );

  const refresh = async () => {
    const env = environmentId();
    const tid = threadId();
    if (env === null || tid === null) {
      terminals.set([]);
      activeId.set(null);
      return;
    }
    try {
      const list = await props.registry.listTerminals(env, tid);
      terminals.set(list);
      const current = activeId();
      if (current === null || !list.some((t) => t.id === current)) {
        const next = list[0]?.id ?? null;
        activeId.set(next);
        if (next !== null) void props.registry.attachTerminal(env, tid, next);
      }
    } catch (err) {
      error.set(describeError(err));
    }
  };

  effect(() => {
    const env = environmentId();
    const tid = threadId();
    const key = `${env ?? ""}:${tid ?? ""}`;
    if (key !== lastScopeKey) {
      lastScopeKey = key;
      error.set(null);
      activeId.set(null);
      void refresh();
    }
  });

  effect(() => {
    const req = props.requestedTerminalId ?? null;
    const env = environmentId();
    const tid = threadId();
    if (req === null || env === null || tid === null) return;
    activeId.set(req);
    void props.registry.attachTerminal(env, tid, req);
    props.onTerminalOpened?.(req);
    void refresh();
  });

  const spawnTerminal = async () => {
    const env = environmentId();
    const tid = threadId();
    if (env === null || tid === null || busy()) return;
    busy.set(true);
    error.set(null);
    try {
      const created = await props.registry.createTerminal(env, tid, { cols: 100, rows: 28 });
      terminals.update((prev) => [...prev.filter((t) => t.id !== created.id), created]);
      activeId.set(created.id);
      void props.registry.attachTerminal(env, tid, created.id);
    } catch (err) {
      error.set(describeError(err));
    } finally {
      busy.set(false);
    }
  };

  const closeTerminal = async (id: TerminalId) => {
    const env = environmentId();
    const tid = threadId();
    if (env === null || tid === null || busy()) return;
    busy.set(true);
    error.set(null);
    try {
      await props.registry.deleteTerminal(env, tid, id);
      const nextList = terminals().filter((t) => t.id !== id);
      terminals.set(nextList);
      if (activeId() === id) {
        activeId.set(nextList[0]?.id ?? null);
      }
    } catch (err) {
      error.set(describeError(err));
    } finally {
      busy.set(false);
    }
  };

  const sendLine = () => {
    const env = environmentId();
    const id = activeId();
    if (env === null || id === null) return;
    const text = commandInput();
    void props.registry.sendTerminalInput(env, id, `${text}\n`);
    commandInput.set("");
  };

  return (
    <View testID="terminal-tab" class="flex-1 min-h-0 flex-col bg-background">
      <View class="flex-row items-center gap-1.5 border-b border-border/60 px-3 py-2">
        <Scroll horizontal scrollbar={false} class="flex-1 min-w-0">
          <View class="flex-row items-center gap-1">
            {() =>
              terminals().map((item) => {
                const selected = activeId() === item.id;
                return (
                  <View
                    class="flex-row items-center gap-1 rounded-md border px-2 py-1"
                    classList={{
                      "border-border bg-accent/70": selected,
                      "border-transparent hover:bg-muted/60": !selected,
                    }}
                  >
                    <Button
                      onPress={() => {
                        const env = environmentId();
                        const tid = threadId();
                        activeId.set(item.id);
                        if (env !== null && tid !== null) {
                          void props.registry.attachTerminal(env, tid, item.id);
                        }
                      }}
                      class="h-5 px-0 text-xs font-mono text-foreground"
                    >
                      {item.id.slice(0, 8)}
                    </Button>
                    {canOperate() ? (
                      <Button
                        accessibilityLabel="Close terminal"
                        onPress={() => void closeTerminal(item.id)}
                        class="size-4 items-center justify-center rounded hover:bg-accent"
                      >
                        <UiIcon name="x" class="size-3 tint-muted-foreground" />
                      </Button>
                    ) : null}
                  </View>
                );
              })
            }
          </View>
        </Scroll>
        {() =>
          canOperate() ? (
            <Button
              disabled={busy()}
              accessibilityLabel="New terminal"
              onPress={() => void spawnTerminal()}
              testID="terminal-new"
              class="size-7 items-center justify-center rounded-md hover:bg-accent"
            >
              <UiIcon name="plus" class="size-3.5 tint-muted-foreground" />
            </Button>
          ) : null
        }
      </View>

      {() =>
        error() !== null ? (
          <View class="px-3 pt-2">
            <UiErrorBanner message={error()} />
          </View>
        ) : null
      }

      {() =>
        activeSession() === null ? (
          <View class="flex-1 items-center justify-center gap-2 p-6">
            <UiIcon name="terminal" class="size-6 tint-muted-foreground" />
            <Text class="text-sm font-medium text-foreground">No active terminal</Text>
            <Text class="text-center text-xs text-muted-foreground">
              Minimal PTY shell (libghostty integration pending).
            </Text>
            {canOperate() ? (
              <UiButton variant="secondary" size="sm" onPress={() => void spawnTerminal()}>
                New terminal
              </UiButton>
            ) : null}
          </View>
        ) : (
          <View class="flex-1 min-h-0 flex-col">
            <Scroll class="flex-1 min-h-0 px-3 py-2">
              <Text
                testID="terminal-output"
                class="font-mono text-xs leading-relaxed text-foreground"
              >
                {activeBuffer() || "(waiting for output…)"}
              </Text>
            </Scroll>
            {canOperate() ? (
              <View class="flex-row items-center gap-2 border-t border-border/60 px-3 py-2">
                <Input
                  value={commandInput()}
                  onChange={(e: { value: string }) => commandInput.set(e.value)}
                  onSubmit={sendLine}
                  placeholder="Send command to PTY…"
                  testID="terminal-input"
                  class="flex-1 font-mono text-xs"
                />
                <UiButton variant="secondary" size="sm" onPress={sendLine}>
                  Send
                </UiButton>
              </View>
            ) : null}
          </View>
        )
      }
    </View>
  );
}
