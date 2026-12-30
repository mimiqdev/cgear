import { computed, effect, Scroll, signal, Text, View } from "nsh";
import { Button as BaseButton, Toggle, ToggleGroup } from "nsh/base";
import {
  Alert,
  AlertDescription,
  Badge,
  Button,
  Checkbox,
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  Empty,
  EmptyDescription,
  EmptyHeader,
  EmptyMedia,
  EmptyTitle,
  Input,
  Spinner,
  toast,
} from "nsh-shadcn";

import type {
  EnvironmentId,
  ExternalAgentSessionSummary,
  ImportedAgentSessionEntry,
} from "../contracts";
import type { ClientRegistry } from "../runtime";
import { describeError } from "./logic";
import { HoverBaseButton, UiIcon, HoverButton } from "./icons";
import {
  PROVIDER_FILTER_OPTIONS,
  filterAgentSessions,
  formatSessionRelativeTime,
  importButtonLabel,
  markSessionsImported,
  providerDisplayLabel,
  pruneSelection,
  selectAllImportable,
  selectedSessionsForImport,
  sessionSelectionKey,
  toggleSessionSelection,
  type AgentSessionProviderFilter,
} from "./importSessionsLogic";

export interface ImportSessionsDialogProps {
  registry: ClientRegistry;
  environmentId: EnvironmentId | null;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onImported?: (
    environmentId: EnvironmentId,
    imported: ImportedAgentSessionEntry[],
  ) => void;
}

export function ImportSessionsDialog(props: ImportSessionsDialogProps) {
  const sessions = signal<ExternalAgentSessionSummary[]>([]);
  const providerFilter = signal<AgentSessionProviderFilter>("all");
  const searchQuery = signal("");
  const selectedKeys = signal<Set<string>>(new Set());
  const loading = signal(false);
  const importing = signal(false);
  const error = signal<string | null>(null);
  const hasScanned = signal(false);
  let scanAbort: AbortController | null = null;
  let scanToken = 0;

  const filteredSessions = computed(() =>
    filterAgentSessions(sessions(), providerFilter(), searchQuery()),
  );

  const importableFiltered = computed(() =>
    filteredSessions().filter((s) => !s.alreadyImported),
  );

  const allFilteredSelected = computed(() => {
    const list = importableFiltered();
    if (list.length === 0) return false;
    const keys = selectedKeys();
    return list.every((s) => keys.has(sessionSelectionKey(s)));
  });

  const selectedCount = computed(() => {
    const keys = selectedKeys();
    return sessions().filter(
      (s) => !s.alreadyImported && keys.has(sessionSelectionKey(s)),
    ).length;
  });

  const runScan = async (envId: EnvironmentId) => {
    scanAbort?.abort();
    const controller = new AbortController();
    scanAbort = controller;
    const token = ++scanToken;

    loading.set(true);
    error.set(null);
    try {
      const response = await props.registry.scanAgentSessions(envId, {
        limit: 200,
        signal: controller.signal,
      });
      if (token !== scanToken || controller.signal.aborted) return;
      sessions.set(response.sessions);
      selectedKeys.set(pruneSelection(response.sessions, selectedKeys()));
      hasScanned.set(true);
    } catch (err) {
      if (token !== scanToken || controller.signal.aborted) return;
      error.set(describeError(err));
      hasScanned.set(true);
    } finally {
      if (token === scanToken) {
        loading.set(false);
      }
    }
  };

  effect(() => {
    const isOpen = props.open;
    const envId = props.environmentId;
    if (!isOpen) {
      scanAbort?.abort();
      scanAbort = null;
      return;
    }
    if (envId !== null) {
      void runScan(envId);
    } else {
      sessions.set([]);
      selectedKeys.set(new Set());
      error.set("Connect to a server before scanning CLI agent sessions.");
      hasScanned.set(true);
    }
  });

  const handleClose = () => {
    if (importing()) return;
    props.onOpenChange(false);
  };

  const handleImport = async () => {
    const envId = props.environmentId;
    if (envId === null || importing()) return;
    const targets = selectedSessionsForImport(sessions(), selectedKeys());
    if (targets.length === 0) return;

    importing.set(true);
    error.set(null);
    try {
      const result = await props.registry.importAgentSessions(envId, {
        sessions: targets,
      });
      const importedIds = new Set(result.imported.map((entry) => entry.sessionId));
      const nextSessions = markSessionsImported(sessions(), importedIds);
      sessions.set(nextSessions);
      selectedKeys.set(pruneSelection(nextSessions, selectedKeys()));

      if (result.imported.length > 0) {
        const first = result.imported[0]!;
        toast.success(
          result.imported.length === 1
            ? `Imported "${first.title}"`
            : `Imported ${result.imported.length} sessions`,
        );
        props.registry.selectEnvironmentProjectThread(
          envId,
          first.projectId,
          first.threadId,
        );
        props.onImported?.(envId, result.imported);
        props.onOpenChange(false);
      } else if (result.skipped.length > 0) {
        const firstReason = result.skipped[0]!.reason;
        toast.warning(`No sessions imported (${firstReason})`);
        error.set(
          `Skipped ${result.skipped.length} session${result.skipped.length === 1 ? "" : "s"} (${firstReason}).`,
        );
      }
    } catch (err) {
      error.set(describeError(err));
    } finally {
      importing.set(false);
    }
  };

  const providerBadgeVariant = (provider: ExternalAgentSessionSummary["provider"]) => {
    switch (provider) {
      case "codex":
        return "secondary" as const;
      case "claude":
        return "outline" as const;
      case "antigravity":
        return "default" as const;
    }
  };

  return (
    <Dialog
      open={props.open}
      onOpenChange={({ open }) => {
        if (!open) handleClose();
      }}
    >
      <DialogContent
        showCloseButton={false}
        class="sm:max-w-2xl p-6 gap-4 overflow-hidden bg-popover"
      >
        <View testID="import-sessions-dialog" class="relative flex-col gap-4">
          <View class="shrink-0">
            <DialogHeader class="pr-8">
              <DialogTitle text="Import CLI agent sessions" />
              <DialogDescription text="Scan local Codex, Claude Code, and Antigravity transcripts on the active server and import selected conversations as threads." />
            </DialogHeader>
            <HoverButton
              variant="ghost"
              size="icon-sm"
              disabled={importing()}
              accessibilityLabel="Close import sessions dialog"
              onPress={handleClose}
              testID="import-sessions-close"
              class="absolute -top-2 -right-2 text-muted-foreground hover:text-foreground"
            ><UiIcon name="x" class="size-3.5 shrink-0 text-current" /></HoverButton>
          </View>

          {/* Controls: provider filter, search input, refresh button */}
          <View class="shrink-0 flex-col gap-3">
            <View class="flex-row flex-wrap items-center justify-between gap-2">
              <ToggleGroup
                axis="horizontal"
                accessibilityLabel="Filter by CLI agent provider"
                testID="import-sessions-provider-filter"
                class="flex-row items-center gap-0.5 rounded-lg border border-border bg-muted/40 p-0.5"
              >
                <Each of={PROVIDER_FILTER_OPTIONS} key={(option) => option.key}>
                  {(option) => {
                    const isActive = () => providerFilter() === option().key;
                    return (
                      <Toggle
                        pressed={isActive()}
                        testID={`import-sessions-filter-${option().key}`}
                        accessibilityLabel={`Show ${option().label} sessions`}
                        onChange={() => providerFilter.set(option().key)}
                        class="h-7 cursor-pointer items-center justify-center rounded-md px-2.5 text-xs font-medium transition-colors"
                        classList={{
                          "bg-background text-foreground shadow-xs": isActive(),
                          "text-muted-foreground hover:text-foreground": !isActive(),
                        }}
                      >
                        <Text class="text-xs font-medium">{option().label}</Text>
                      </Toggle>
                    );
                  }}
                </Each>
              </ToggleGroup>

              <HoverBaseButton
                disabled={loading() || importing() || props.environmentId === null}
                accessibilityLabel="Refresh session scan"
                testID="import-sessions-refresh"
                onPress={() => {
                  const envId = props.environmentId;
                  if (envId !== null) void runScan(envId);
                }}
                class="h-8 flex-row items-center gap-1.5 rounded-md border border-border bg-background px-2.5 text-xs font-medium text-foreground hover:bg-accent disabled:opacity-50"
              >
                <If
                  when={loading()}
                  else={<UiIcon name="refresh" class="size-3.5 text-muted-foreground" />}
                >
                  <Spinner class="size-3.5" />
                </If>
                <Text class="text-xs font-medium text-foreground">
                  {loading() ? "Scanning…" : "Refresh"}
                </Text>
              </HoverBaseButton>
            </View>

            <View class="flex-row items-center gap-2">
              <View class="min-w-0 flex-1">
                <Input
                  value={searchQuery()}
                  onChange={({ value }) => searchQuery.set(value)}
                  placeholder="Search by title, workspace path, or session ID…"
                  testID="import-sessions-search"
                />
              </View>
            </View>

            <View class="flex-row items-center justify-between gap-2 px-1">
              <View class="flex-row items-center gap-2">
                <Checkbox
                  checked={allFilteredSelected()}
                  disabled={loading() || importing() || importableFiltered().length === 0}
                  onCheckedChange={() =>
                    selectedKeys.set(selectAllImportable(filteredSessions(), selectedKeys()))
                  }
                  accessibilityLabel="Select all importable sessions"
                  testID="import-sessions-select-all"
                />
                <Text class="text-xs text-muted-foreground">
                  {importableFiltered().length === 0
                    ? "No importable sessions shown"
                    : `Select all (${importableFiltered().length} available)`}
                </Text>
              </View>
              <Text class="text-xs tabular-nums text-muted-foreground">
                {`${filteredSessions().length} shown`}
              </Text>
            </View>
          </View>

          <If when={error() !== null}>
            <Alert variant="destructive" class="shrink-0">
              <AlertDescription>{error() ?? ""}</AlertDescription>
            </Alert>
          </If>

          {/* Definite-height scrollable session list */}
          <Scroll
            class="w-full rounded-lg border border-border bg-background"
            style={{ height: 340 }}
            testID="import-sessions-list"
          >
            <If
              when={filteredSessions().length > 0}
              else={
                <View class="items-center justify-center px-6 py-12">
                  <If
                    when={loading() && !hasScanned()}
                    else={
                      <Empty>
                        <EmptyHeader>
                          <EmptyMedia>
                            <UiIcon name="messageSquare" class="size-5 text-muted-foreground" />
                          </EmptyMedia>
                          <EmptyTitle>
                            {sessions().length === 0
                              ? "No CLI agent sessions found"
                              : "No matching sessions"}
                          </EmptyTitle>
                          <EmptyDescription>
                            {sessions().length === 0
                              ? "Local Codex (~/.codex/sessions), Claude Code (~/.claude/projects), and Antigravity transcripts will appear here."
                              : "Try clearing the search query or selecting a different provider filter."}
                          </EmptyDescription>
                        </EmptyHeader>
                      </Empty>
                    }
                  >
                    <View class="flex-row items-center gap-2">
                      <Spinner class="size-4" />
                      <Text class="text-sm text-muted-foreground">
                        Scanning local CLI session directories…
                      </Text>
                    </View>
                  </If>
                </View>
              }
            >
              <View class="flex-col">
                <Each of={filteredSessions()} key={(item) => sessionSelectionKey(item)}>
                  {(item) => {
                    const isChecked = () =>
                      selectedKeys().has(sessionSelectionKey(item()));
                    const isDisabled = () => item().alreadyImported || importing();
                    const toggleRow = () => {
                      if (isDisabled()) return;
                      selectedKeys.set(toggleSessionSelection(selectedKeys(), item()));
                    };
                    return (
                      <View
                        class="flex-row items-start gap-3 border-b border-border/60 px-3 py-2.5 transition-colors"
                        classList={{
                          "bg-accent/40": isChecked() && !item().alreadyImported,
                          "hover:bg-muted/40": !item().alreadyImported,
                          "opacity-65": item().alreadyImported,
                        }}
                        testID={`import-session-row-${item().sessionId}`}
                      >
                        <View class="pt-0.5 shrink-0">
                          <Checkbox
                            checked={isChecked()}
                            disabled={isDisabled()}
                            onCheckedChange={toggleRow}
                            accessibilityLabel={`Select ${item().title}`}
                            testID={`import-session-check-${item().sessionId}`}
                          />
                        </View>
                        <BaseButton
                          disabled={isDisabled()}
                          onPress={toggleRow}
                          accessibilityLabel={`Toggle ${item().title}`}
                          class="min-w-0 flex-1 flex-col items-start gap-1 text-left"
                        >
                          <View class="w-full flex-row items-center justify-between gap-2">
                            <Text
                              class="min-w-0 flex-1 truncate text-sm font-medium text-foreground"
                            >
                              {item().title}
                            </Text>
                            <View class="shrink-0 flex-row items-center gap-1.5">
                              <Badge
                                variant={providerBadgeVariant(item().provider)}
                                class="text-[11px]"
                              >
                                {providerDisplayLabel(item().provider)}
                              </Badge>
                              <If when={item().alreadyImported}>
                                <Badge variant="secondary" class="text-[11px]">
                                  Already imported
                                </Badge>
                              </If>
                            </View>
                          </View>
                          <View class="w-full flex-row items-center justify-between gap-3">
                            <Text
                              class="min-w-0 flex-1 truncate font-mono text-xs text-muted-foreground"
                            >
                              {item().cwd || item().sourcePath}
                            </Text>
                            <Text class="shrink-0 text-xs tabular-nums text-muted-foreground">
                              {`${item().messageCount} msg · ${formatSessionRelativeTime(item().updatedAt)}`}
                            </Text>
                          </View>
                        </BaseButton>
                      </View>
                    );
                  }}
                </Each>
              </View>
            </If>
          </Scroll>

          <DialogFooter class="shrink-0 flex-row items-center justify-between gap-3 pt-1">
            <Text class="text-xs text-muted-foreground">
              {selectedCount() === 0
                ? "Select one or more sessions to import."
                : `${selectedCount()} selected · existing transcripts stay untouched.`}
            </Text>
            <View class="flex-row items-center gap-2">
              <Button
                variant="outline"
                size="default"
                label="Cancel"
                disabled={importing()}
                onPress={handleClose}
                testID="import-sessions-cancel"
              />
              <Button
                variant="default"
                size="default"
                label={importButtonLabel(selectedCount(), importing())}
                disabled={selectedCount() === 0 || importing() || props.environmentId === null}
                leading={importing() ? <Spinner class="size-3.5" /> : undefined}
                onPress={() => void handleImport()}
                testID="import-sessions-submit"
              />
            </View>
          </DialogFooter>
        </View>
      </DialogContent>
    </Dialog>
  );
}
