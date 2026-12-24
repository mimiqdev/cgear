import { computed, effect, Scroll, signal, Text, View } from "nsh";
import {
  Alert,
  AlertDescription,
  Badge,
  Button,
  Card,
  CardContent,
  Empty,
  EmptyContent,
  EmptyDescription,
  EmptyHeader,
  EmptyMedia,
  EmptyTitle,
  Input,
  Separator,
  Spinner,
  Tooltip,
  TooltipContent,
  toast,
} from "nsh-shadcn";

import type { TerminalId, TerminalSessionInfo } from "../contracts";
import type { ClientRegistry } from "../runtime/registry";
import { describeError } from "./logic";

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
      const message = describeError(err);
      error.set(message);
      toast.error(message);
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
      const message = describeError(err);
      error.set(message);
      toast.error(message);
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
      <View class="shrink-0 flex-row items-center gap-1.5 border-b border-border/60 px-2.5 py-1.5">
        <Scroll horizontal scrollbar={false} class="flex-1 min-w-0">
          <View class="flex-row items-center gap-1">
            {() =>
              terminals().map((item) => {
                const selected = activeId() === item.id;
                return (
                  <View
                    class="flex-row items-center gap-0.5 rounded-md border px-1 py-0.5"
                    classList={{
                      "border-border bg-accent/70": selected,
                      "border-transparent hover:bg-muted/60": !selected,
                    }}
                  >
                    <Button
                      variant="ghost"
                      size="xs"
                      label={item.id.slice(0, 8)}
                      onPress={() => {
                        const env = environmentId();
                        const tid = threadId();
                        activeId.set(item.id);
                        if (env !== null && tid !== null) {
                          void props.registry.attachTerminal(env, tid, item.id);
                        }
                      }}
                      class="h-5 px-1.5 font-mono text-xs"
                    />
                    {canOperate() ? (
                      <Tooltip
                        trigger={
                          <Button
                            variant="ghost"
                            size="icon-xs"
                            icon="x"
                            disabled={busy()}
                            accessibilityLabel="Close terminal"
                            onPress={() => void closeTerminal(item.id)}
                            class="size-4"
                          />
                        }
                      >
                        <TooltipContent text="Close terminal" />
                      </Tooltip>
                    ) : null}
                  </View>
                );
              })
            }
          </View>
        </Scroll>
        <If when={activeSession() !== null}>
          <Badge
            variant="outline"
            label="libghostty pending"
            class="h-5 shrink-0 px-1.5 text-[10px] font-normal text-muted-foreground"
          />
        </If>
        <If when={busy()}>
          <Spinner class="size-3.5 shrink-0 text-muted-foreground" />
        </If>
        {() =>
          canOperate() ? (
            <Tooltip
              trigger={
                <Button
                  variant="ghost"
                  size="icon-xs"
                  icon="plus"
                  disabled={busy()}
                  accessibilityLabel="New terminal"
                  onPress={() => void spawnTerminal()}
                  testID="terminal-new"
                />
              }
            >
              <TooltipContent text="New terminal" />
            </Tooltip>
          ) : null
        }
      </View>

      {() =>
        error() !== null ? (
          <View class="shrink-0 px-2.5 pt-2">
            <Alert variant="destructive" icon="circle-alert" class="py-2">
              <AlertDescription description={error()} />
            </Alert>
          </View>
        ) : null
      }

      {() =>
        activeSession() === null ? (
          <Empty class="flex-1 p-6">
            <EmptyHeader>
              <EmptyMedia variant="icon" icon="terminal" />
              <EmptyTitle title="No active terminal" />
              <EmptyDescription description="Minimal PTY shell (libghostty integration pending)." />
            </EmptyHeader>
            {canOperate() ? (
              <EmptyContent>
                <Button
                  variant="secondary"
                  size="sm"
                  icon="plus"
                  label="New terminal"
                  disabled={busy()}
                  onPress={() => void spawnTerminal()}
                />
              </EmptyContent>
            ) : null}
          </Empty>
        ) : (
          <Card class="flex-1 min-h-0 gap-0 rounded-none border-0 bg-background py-0 shadow-none">
            <CardContent class="flex-1 min-h-0 flex-col p-0">
              <Scroll class="flex-1 min-h-0 px-3 py-2">
                <Text
                  testID="terminal-output"
                  class="font-mono text-xs leading-relaxed text-foreground select-text"
                >
                  {activeBuffer() || "(waiting for output…)"}
                </Text>
              </Scroll>
              {canOperate() ? (
                <View class="shrink-0">
                  <Separator />
                  <View class="flex-row items-center gap-1.5 px-2.5 py-1.5">
                    <Input
                      value={commandInput()}
                      onChange={({ value }) => commandInput.set(value)}
                      onSubmit={sendLine}
                      placeholder="Send command to PTY…"
                      accessibilityLabel="Terminal command input"
                      testID="terminal-input"
                      class="h-7 flex-1 min-w-0 font-mono text-xs"
                    />
                    <Button
                      variant="secondary"
                      size="sm"
                      label="Send"
                      onPress={sendLine}
                      class="h-7 shrink-0 text-xs"
                    />
                  </View>
                </View>
              ) : null}
            </CardContent>
          </Card>
        )
      }
    </View>
  );
}
