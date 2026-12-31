import type { InputRef, JSX } from "nsh";
import { cleanup, computed, effect, Scroll, signal, Text, View } from "nsh";
import { Input as RefInput } from "nsh/base";
import { Alert, AlertDescription, Badge, Spinner } from "nsh-shadcn";

import type { EnvironmentId, FsBrowseResult } from "../contracts";
import type { ClientRegistry } from "../runtime";
import { HoverBaseButton, UiIcon, UiIconButton } from "./icons";
import { describeError } from "./logic";
import { UiButton } from "./primitives";
import {
  browseRequestKey,
  buildBrowseRows,
  ensureTrailingSeparator,
  filterBrowseEntries,
  moveBrowseHighlight,
  parseBrowseInput,
  resolveBrowseTabRow,
  type BrowseRow,
} from "./serverDirectoryBrowserLogic";

const SHADCN_INPUT_CLASS =
  "shrink h-9 w-full min-w-0 rounded-md border border-input bg-transparent px-3 py-1 text-sm shadow-xs transition outline-none placeholder:text-muted-foreground focus-visible:border-ring focus-visible:ring-[3px] focus-visible:ring-ring/50 disabled:opacity-50 dark:bg-input/30";

const BROWSE_DEBOUNCE_MS = 120;

export interface ServerDirectoryBrowserProps {
  registry: ClientRegistry;
  environmentId: EnvironmentId | null;
  value: string;
  onChange: (value: string) => void;
  onSubmit?: () => void;
  /** Fired whenever the resolved directory listing changes (`null` on clear/switch). */
  onResolvedPathChange?: (path: string | null) => void;
  disabled?: boolean;
  autoFocus?: boolean;
  placeholder?: string;
  inputTestID?: string;
  listTestID?: string;
  headerTestID?: string;
  homeButtonTestID?: string;
  refreshButtonTestID?: string;
  inputAccessibilityLabel?: string;
  headerLabel?: string;
  showGitBadge?: boolean;
  emptyMessage?: string;
  class?: string;
  inputTrailing?: JSX.Element;
  onInputRef?: (el: InputRef | null) => void;
}

export function ServerDirectoryBrowser(props: ServerDirectoryBrowserProps) {
  const browseResult = signal<FsBrowseResult | null>(null);
  const browseResultKey = signal<string | null>(null);
  const browseLoading = signal(false);
  const browseError = signal<string | null>(null);
  const highlightedIndex = signal<number | null>(null);

  let requestGeneration = 0;
  let debounceTimer: ReturnType<typeof setTimeout> | null = null;
  let activeController: AbortController | null = null;
  let lastRequestedKey: string | null = null;
  let lastEnvId: EnvironmentId | null = null;
  let inputRef: InputRef | null = null;
  let disposed = false;

  const parsed = computed(() => parseBrowseInput(props.value));
  const currentReqKey = computed(() =>
    browseRequestKey(props.environmentId, parsed().directoryToLoad),
  );
  const currentResult = computed(() => {
    const reqKey = currentReqKey();
    if (reqKey === null || browseResultKey() !== reqKey) return null;
    return browseResult();
  });
  const visibleEntries = computed(() =>
    filterBrowseEntries(currentResult()?.entries ?? [], parsed().filterQuery),
  );
  const rows = computed(() => buildBrowseRows(currentResult(), visibleEntries()));
  const effectiveHighlight = computed<number | null>(() => {
    const idx = highlightedIndex();
    const len = rows().length;
    if (idx === null || len === 0 || idx < 0 || idx >= len) return null;
    return idx;
  });

  const clearDebounce = () => {
    if (debounceTimer !== null) {
      clearTimeout(debounceTimer);
      debounceTimer = null;
    }
  };

  const abortActiveRequest = () => {
    if (activeController !== null) {
      activeController.abort();
      activeController = null;
    }
  };

  cleanup(() => {
    disposed = true;
    requestGeneration += 1;
    clearDebounce();
    abortActiveRequest();
  });

  const setResult = (result: FsBrowseResult | null, reqKey: string | null) => {
    browseResult.set(result);
    browseResultKey.set(result === null ? null : reqKey);
    props.onResolvedPathChange?.(result?.path ?? null);
  };

  const loadDirectory = async (
    envId: EnvironmentId,
    targetDir: string | undefined,
    options?: { readonly force?: boolean; readonly syncValueToResult?: boolean },
  ) => {
    const reqKey = browseRequestKey(envId, targetDir);
    clearDebounce();
    if (!options?.force && reqKey !== null && reqKey === lastRequestedKey) {
      return;
    }
    abortActiveRequest();
    const controller = new AbortController();
    activeController = controller;
    lastRequestedKey = reqKey;
    const mine = ++requestGeneration;
    browseLoading.set(true);
    browseError.set(null);

    try {
      const result = await props.registry.browseFilesystem(envId, targetDir, controller.signal);
      if (disposed || mine !== requestGeneration || props.environmentId !== envId) return;
      if (options?.syncValueToResult) {
        const nextValue = ensureTrailingSeparator(result.path);
        const resolvedKey = browseRequestKey(envId, parseBrowseInput(nextValue).directoryToLoad);
        // Update key to the normalized path so the reactive value effect won't re-fetch.
        lastRequestedKey = resolvedKey;
        setResult(result, resolvedKey);
        highlightedIndex.set(null);
        props.onChange(nextValue);
      } else {
        setResult(result, reqKey);
        highlightedIndex.set(null);
      }
    } catch (err) {
      if (
        disposed ||
        mine !== requestGeneration ||
        props.environmentId !== envId ||
        controller.signal.aborted
      ) {
        return;
      }
      browseError.set(describeError(err));
    } finally {
      if (mine === requestGeneration) {
        if (activeController === controller) activeController = null;
        if (!disposed) browseLoading.set(false);
      }
    }
  };

  const scheduleLoad = (
    envId: EnvironmentId,
    targetDir: string | undefined,
    immediate: boolean,
    resetBeforeLoad = false,
  ) => {
    const reqKey = browseRequestKey(envId, targetDir);
    clearDebounce();
    if (!resetBeforeLoad && reqKey === lastRequestedKey) return;
    debounceTimer = setTimeout(() => {
      debounceTimer = null;
      if (disposed || props.environmentId !== envId) return;
      if (resetBeforeLoad) {
        highlightedIndex.set(null);
        browseError.set(null);
        setResult(null, null);
      }
      void loadDirectory(envId, targetDir, { force: true });
    }, immediate ? 0 : BROWSE_DEBOUNCE_MS);
  };

  effect(() => {
    const envId = props.environmentId;
    const { directoryToLoad } = parsed();
    if (envId === null) {
      if (lastEnvId !== null || lastRequestedKey !== null) {
        requestGeneration += 1;
        clearDebounce();
        abortActiveRequest();
        lastEnvId = null;
        lastRequestedKey = null;
        debounceTimer = setTimeout(() => {
          debounceTimer = null;
          if (disposed || props.environmentId !== null) return;
          browseLoading.set(false);
          browseError.set(null);
          highlightedIndex.set(null);
          setResult(null, null);
        }, 0);
      }
      return;
    }

    const envChanged = envId !== lastEnvId;
    if (envChanged) {
      lastEnvId = envId;
      lastRequestedKey = null;
      scheduleLoad(envId, directoryToLoad, true, true);
      return;
    }

    scheduleLoad(envId, directoryToLoad, false);
  });

  const navigateToRow = (row: BrowseRow) => {
    if (props.disabled) return;
    const envId = props.environmentId;
    if (envId === null) return;
    const targetPath = row.kind === "up" ? row.path : row.entry.path;
    const nextValue = ensureTrailingSeparator(targetPath);
    highlightedIndex.set(null);
    props.onChange(nextValue);
    const nextDir = parseBrowseInput(nextValue).directoryToLoad;
    void loadDirectory(envId, nextDir, { force: true });
    inputRef?.focus();
  };

  const goHome = () => {
    const envId = props.environmentId;
    if (props.disabled || envId === null) return;
    highlightedIndex.set(null);
    void loadDirectory(envId, undefined, { force: true, syncValueToResult: true });
    inputRef?.focus();
  };

  const refresh = () => {
    const envId = props.environmentId;
    if (props.disabled || envId === null) return;
    void loadDirectory(envId, parsed().directoryToLoad, { force: true });
    inputRef?.focus();
  };

  const handleKeyDown = (event: {
    key?: string;
    isComposing?: boolean;
    keyCode?: number;
    preventDefault?: () => void;
  }) => {
    if (event.isComposing || event.keyCode === 229) return;
    const currentRows = rows();
    if (event.key === "ArrowDown") {
      if (currentRows.length === 0) return;
      event.preventDefault?.();
      highlightedIndex.set(moveBrowseHighlight(effectiveHighlight(), currentRows.length, 1));
    } else if (event.key === "ArrowUp") {
      if (currentRows.length === 0) return;
      event.preventDefault?.();
      highlightedIndex.set(moveBrowseHighlight(effectiveHighlight(), currentRows.length, -1));
    } else if (event.key === "Tab") {
      const targetRow = resolveBrowseTabRow(
        currentRows,
        effectiveHighlight(),
        parsed().filterQuery,
      );
      if (targetRow !== null) {
        event.preventDefault?.();
        navigateToRow(targetRow);
      }
    }
  };

  const handleSubmit = () => {
    if (props.disabled) return;
    const idx = effectiveHighlight();
    const row = idx !== null ? rows()[idx] : undefined;
    if (row !== undefined) {
      navigateToRow(row);
      return;
    }
    props.onSubmit?.();
  };

  const headerLabel = () => props.headerLabel ?? "Directories";
  const showGitBadge = () => props.showGitBadge !== false;
  const emptyMessage = () =>
    props.emptyMessage ??
    (parsed().filterQuery.trim() !== ""
      ? `No matching directories for “${parsed().filterQuery.trim()}”.`
      : "No subdirectories in this folder.");

  return (
    <View class={props.class ?? "flex-1 min-h-0 flex-col gap-2"}>
      <View class="shrink-0 flex-row items-center gap-2">
        <RefInput
          ref={(el) => {
            inputRef = el;
            props.onInputRef?.(el);
          }}
          autoFocus={props.autoFocus}
          disabled={props.disabled}
          testID={props.inputTestID}
          accessibilityLabel={props.inputAccessibilityLabel ?? "Directory path"}
          value={props.value}
          onChange={({ value }) => {
            highlightedIndex.set(null);
            props.onChange(value);
          }}
          onKeyDown={handleKeyDown}
          onSubmit={handleSubmit}
          placeholder={props.placeholder ?? "/path/to/directory/"}
          submitBehavior="submit"
          autoCapitalize="none"
          autoCorrect={false}
          class={`${SHADCN_INPUT_CLASS} flex-1 font-mono`}
        />
        {props.inputTrailing}
      </View>

      <View class="flex-1 min-h-0 flex-col overflow-hidden rounded-lg border border-border bg-background/60">
        <View
          testID={props.headerTestID}
          class="shrink-0 flex-row items-center gap-2 border-b border-border bg-muted/30 px-2.5 py-1.5"
        >
          <Text class="shrink-0 text-[11px] font-medium text-muted-foreground">
            {headerLabel()}
          </Text>
          <Text class="flex-1 min-w-0 truncate font-mono text-[11px] text-foreground/80">
            {currentResult()?.path ??
              (props.environmentId === null
                ? "No server selected"
                : browseError() === null
                  ? "Loading…"
                  : "")}
          </Text>
          <If when={browseLoading() && currentResult() !== null}>
            <Spinner class="size-3 shrink-0" />
          </If>
          <View class="shrink-0 flex-row items-center gap-0.5">
            <UiIconButton
              icon="home"
              size="xs"
              disabled={props.disabled || props.environmentId === null}
              accessibilityLabel="Go to home directory"
              onPress={goHome}
              testID={props.homeButtonTestID}
            />
            <UiIconButton
              icon="refresh"
              iconMotion={browseLoading() ? "spin" : undefined}
              size="xs"
              disabled={props.disabled || props.environmentId === null || browseLoading()}
              accessibilityLabel="Refresh directory"
              onPress={refresh}
              testID={props.refreshButtonTestID}
            />
          </View>
        </View>

        <If when={browseError() !== null}>
          <View class="shrink-0 p-2.5 gap-2 border-b border-border/60">
            <Alert variant="destructive" class="grid-cols-[1rem_1fr] gap-x-3 py-2">
              <UiIcon name="alertCircle" class="size-4 shrink-0 translate-y-0.5 text-current" />
              <AlertDescription description={browseError()} class="text-xs" />
            </Alert>
            <View class="flex-row justify-end">
              <UiButton
                size="sm"
                variant="secondary"
                label="Retry"
                disabled={props.disabled || props.environmentId === null || browseLoading()}
                onPress={refresh}
              />
            </View>
          </View>
        </If>

        <Scroll
          class="flex-1 min-h-0"
          contentClass="p-1.5 gap-0.5"
          testID={props.listTestID}
        >
          <If
            when={
              props.environmentId !== null &&
              currentResult() === null &&
              browseError() === null
            }
          >
            <View class="flex-row items-center gap-2 px-2.5 py-2.5">
              <Spinner class="size-3.5 shrink-0" />
              <Text class="text-xs text-muted-foreground">Loading folders…</Text>
            </View>
          </If>

          <Each of={rows()} key={(row) => row.key}>
            {(row, index) => {
              const isHighlighted = computed(() => effectiveHighlight() === index());
              const dirEntry = computed(() => {
                const current = row();
                return current.kind === "dir" ? current.entry : null;
              });
              return (
                <HoverBaseButton
                  disabled={props.disabled}
                  accessibilityLabel={
                    dirEntry() === null
                      ? "Open parent directory"
                      : `Open folder ${dirEntry()!.name}`
                  }
                  onPress={() => navigateToRow(row())}
                  class="h-7 w-full flex-row items-center gap-2 rounded-md px-2.5 transition hover:bg-accent active:opacity-80 disabled:opacity-50"
                  classList={{
                    "bg-accent text-accent-foreground": isHighlighted(),
                    "bg-transparent": !isHighlighted(),
                  }}
                >
                  <If
                    when={dirEntry()}
                    else={
                      <>
                        <UiIcon
                          name="cornerLeftUp"
                          class="size-3.5 shrink-0 tint-muted-foreground"
                        />
                        <Text class="flex-1 min-w-0 truncate font-mono text-[13px] text-foreground">
                          ..
                        </Text>
                      </>
                    }
                  >
                    {(entry) => (
                      <>
                        <UiIcon
                          name="folder"
                          class="size-3.5 shrink-0 tint-muted-foreground"
                        />
                        <Text class="flex-1 min-w-0 truncate text-[13px] text-foreground">
                          {entry().name}
                        </Text>
                        <If when={showGitBadge() && entry().isGitRepo}>
                          <Badge variant="secondary" label="git" class="font-mono text-[10px]" />
                        </If>
                        <UiIcon
                          name="chevronRight"
                          class="size-3.5 shrink-0 tint-muted-foreground/70"
                        />
                      </>
                    )}
                  </If>
                </HoverBaseButton>
              );
            }}
          </Each>

          <If
            when={
              !browseLoading() &&
              browseError() === null &&
              currentResult() !== null &&
              visibleEntries().length === 0
            }
          >
            <Text class="px-2.5 py-2.5 text-xs text-muted-foreground">
              {emptyMessage()}
            </Text>
          </If>
        </Scroll>
      </View>
    </View>
  );
}
