import type { Accessor } from "nsh";
import { computed, effect, Scroll, signal, Text, View } from "nsh";
import { Input } from "nsh/base";
import {
  Alert,
  AlertDescription,
  Badge,
  Button,
  Dialog,
  DialogContent,
  Empty,
  EmptyContent,
  EmptyDescription,
  EmptyHeader,
  EmptyTitle,
  Select,
  Separator,
  Spinner,
  Switch,
} from "nsh-shadcn";

import type {
  ModelSelection,
  ProviderInstanceDescriptor,
  ProviderInstanceId,
  ProviderModelInfo,
  ProviderModelOption,
  RuntimeMode,
} from "../contracts";
import type { ClientRegistry, ModelCatalogStatus } from "../runtime";
import { UiIcon, UiIconButton } from "./icons";
import {
  RUNTIME_MODES,
  modelsForInstance,
  runtimeModeLabel,
  thinkingLabel,
} from "./logic";
import {
  isRuntimeDefaultAlias,
  resolveModelOptionsState,
  validateLegacyEffortChange,
  validateModelOptionChange,
  validateRuntimeModeChange,
  type ResolvedModelOptionsState,
} from "./modelPickerOptions";

export interface ModelPickerProps {
  registry: ClientRegistry;
  selection: ModelSelection | null;
  onSelect: (instanceId: ProviderInstanceId, modelId: string) => void;
  disabled?: boolean;
  testID?: string;
  effortOptionId?: string;
  effortValues?: string[];
  effortValue?: string;
  onSelectEffort?: (val: string) => void;
  modelOptions?: readonly ProviderModelOption[];
  selectedOptions?: Readonly<Record<string, unknown>>;
  onChangeModelOption?: (optionId: string, value: unknown) => void;
  runtimeMode?: RuntimeMode;
  allowedRuntimeModes?: RuntimeMode[];
  onSelectRuntimeMode?: (mode: RuntimeMode) => void;
}

interface ModelCatalogEntry {
  key: string;
  instanceId: ProviderInstanceId;
  providerName: string;
  driver: string;
  modelId: string;
  label: string;
  description: string | null;
  contextLabel: string | null;
  unavailable: boolean;
  searchText: string;
}

interface ProviderFilterOption {
  id: string;
  label: string;
  monogram: string;
  count: number;
}

interface WebStorageLike {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
}

const FAVORITES_STORAGE_KEY_PREFIX = "cgear.ui.favoriteModels.";
const favoriteModelsMemoryByEnv = new Map<string, string[]>();

function favoritesStorageKey(environmentId: string): string {
  return `${FAVORITES_STORAGE_KEY_PREFIX}${encodeURIComponent(environmentId)}`;
}

function resolveFavoritesStorage(): WebStorageLike | undefined {
  try {
    const storage = (globalThis as { localStorage?: WebStorageLike | null }).localStorage;
    if (
      storage !== undefined &&
      storage !== null &&
      typeof storage.getItem === "function" &&
      typeof storage.setItem === "function"
    ) {
      return storage;
    }
  } catch {
    // Blocked by privacy settings; use memory fallback.
  }
  return undefined;
}

function loadFavoriteKeys(environmentId: string | null): string[] {
  if (environmentId === null) return [];
  const storage = resolveFavoritesStorage();
  if (storage !== undefined) {
    try {
      const raw = storage.getItem(favoritesStorageKey(environmentId));
      if (raw !== null) {
        const parsed: unknown = JSON.parse(raw);
        if (Array.isArray(parsed)) {
          const valid = parsed.filter((item): item is string => typeof item === "string" && item !== "");
          favoriteModelsMemoryByEnv.set(environmentId, valid);
          return valid;
        }
      }
      return [];
    } catch {
      // Ignore malformed storage payload.
    }
  }
  return [...(favoriteModelsMemoryByEnv.get(environmentId) ?? [])];
}

function saveFavoriteKeys(environmentId: string, keys: string[]): void {
  favoriteModelsMemoryByEnv.set(environmentId, [...keys]);
  const storage = resolveFavoritesStorage();
  if (storage === undefined) return;
  try {
    storage.setItem(favoritesStorageKey(environmentId), JSON.stringify(keys));
  } catch {
    // Ignore quota or privacy errors.
  }
}

function formatContextWindow(tokens: number | undefined): string | null {
  if (tokens === undefined || !Number.isFinite(tokens) || tokens <= 0) return null;
  if (tokens >= 1_000_000) {
    return `${Number((tokens / 1_000_000).toFixed(1))}M`;
  }
  if (tokens >= 1_000) {
    return `${Math.round(tokens / 1_000)}k`;
  }
  return String(tokens);
}

/** Length-prefixed model key prevents delimiter collisions across instance and model IDs. */
function entryKey(instanceId: ProviderInstanceId, modelId: string): string {
  return `model:${instanceId.length}:${instanceId}${modelId}`;
}

function isProviderUnavailable(provider: ProviderInstanceDescriptor | undefined): boolean {
  if (provider === undefined) return false;
  if (!provider.enabled) return true;
  return provider.status.type === "unavailable" || provider.status.type === "error";
}

function providerStatusError(provider: ProviderInstanceDescriptor | undefined): string | null {
  if (provider === undefined) return null;
  if (provider.status.type === "error") return provider.status.message;
  if (provider.status.type === "unavailable") return provider.status.reason;
  return null;
}

const IDLE_CATALOG_STATUS: ModelCatalogStatus = {
  phase: "idle",
  refreshing: false,
  error: null,
  updatedAt: null,
};

function monogramOf(name: string): string {
  const trimmed = name.trim();
  if (trimmed === "") return "?";
  return trimmed.slice(0, 1).toUpperCase();
}

export function ModelPicker(props: ModelPickerProps) {
  const open = signal(false);
  const query = signal("");
  const providerFilter = signal<string>("all");
  const favoritesRevision = signal(0);
  const highlightedIndex = signal(0);
  let navKeyGate = false;
  let wasOpen = false;
  let lastRefreshedEnvId: string | null = null;
  let previousEnvironmentId: string | null | undefined;

  const store = computed(() => props.registry.activeStore());
  const environmentId = computed(() => props.registry.activeEnvironmentId());
  const providers = computed(() => store()?.providers() ?? []);

  const favoriteKeys = computed<string[]>(() => {
    favoritesRevision();
    return loadFavoriteKeys(environmentId());
  });
  const favoriteSet = computed(() => new Set(favoriteKeys()));

  const isFavorite = (key: string): boolean => favoriteSet().has(key);

  const toggleFavorite = (key: string) => {
    const envId = environmentId();
    if (envId === null) return;
    const current = favoriteKeys();
    const next = current.includes(key)
      ? current.filter((item) => item !== key)
      : [...current, key];
    saveFavoriteKeys(envId, next);
    favoritesRevision.update((rev) => rev + 1);
  };

  const catalog = computed<ModelCatalogEntry[]>(() => {
    const currentStore = store();
    const list: ModelCatalogEntry[] = [];
    const seen = new Set<string>();

    for (const provider of providers()) {
      const models = modelsForInstance(currentStore, provider.instanceId);
      const unavailable = isProviderUnavailable(provider);
      for (const model of models) {
        const key = entryKey(provider.instanceId, model.id);
        if (seen.has(key)) continue;
        seen.add(key);
        const label =
          model.label ??
          (isRuntimeDefaultAlias(model.id)
            ? `${provider.displayName} default`
            : model.id);
        const description = model.description?.trim() ?? "";
        list.push({
          key,
          instanceId: provider.instanceId,
          providerName: provider.displayName,
          driver: provider.driver,
          modelId: model.id,
          label,
          description: description !== "" ? description : null,
          contextLabel: formatContextWindow(model.contextWindow),
          unavailable,
          searchText: `${label} ${model.id} ${description} ${provider.displayName} ${provider.driver}`.toLowerCase(),
        });
      }
    }

    const sel = props.selection;
    if (sel !== null) {
      const key = entryKey(sel.instanceId, sel.model);
      if (!seen.has(key)) {
        const matchedProvider = providers().find((p) => p.instanceId === sel.instanceId);
        const providerName = matchedProvider?.displayName ?? sel.instanceId;
        const label = isRuntimeDefaultAlias(sel.model)
          ? `${providerName} default`
          : sel.model;
        list.unshift({
          key,
          instanceId: sel.instanceId,
          providerName,
          driver: matchedProvider?.driver ?? sel.instanceId,
          modelId: sel.model,
          label,
          description: null,
          contextLabel: null,
          unavailable: true,
          searchText: `${label} ${sel.model} ${providerName}`.toLowerCase(),
        });
      }
    }

    return list;
  });

  const catalogByKey = computed(() => {
    const map = new Map<string, ModelCatalogEntry>();
    for (const entry of catalog()) {
      map.set(entry.key, entry);
    }
    return map;
  });

  const providerFilters = computed<ProviderFilterOption[]>(() => {
    const entries = catalog();
    const counts = new Map<string, number>();
    for (const entry of entries) {
      counts.set(entry.instanceId, (counts.get(entry.instanceId) ?? 0) + 1);
    }

    const tabs: ProviderFilterOption[] = [
      { id: "all", label: "All", monogram: "All", count: entries.length },
    ];
    const added = new Set<string>();
    for (const provider of providers()) {
      const count = counts.get(provider.instanceId) ?? 0;
      tabs.push({
        id: provider.instanceId,
        label: provider.displayName,
        monogram: monogramOf(provider.displayName),
        count,
      });
      added.add(provider.instanceId);
    }
    for (const [instanceId, count] of counts) {
      if (added.has(instanceId)) continue;
      tabs.push({
        id: instanceId,
        label: instanceId,
        monogram: monogramOf(instanceId),
        count,
      });
    }
    return tabs;
  });

  const searching = computed(() => query().trim() !== "");

  const filteredEntries = computed<ModelCatalogEntry[]>(() => {
    const activeFilter = searching() ? "all" : providerFilter();
    const favs = favoriteSet();
    const tokens = query()
      .trim()
      .toLowerCase()
      .split(/\s+/)
      .filter((part) => part !== "");

    return catalog().filter((entry) => {
      if (activeFilter === "favorites") {
        if (!favs.has(entry.key)) return false;
      } else if (activeFilter !== "all" && entry.instanceId !== activeFilter) {
        return false;
      }
      if (tokens.length === 0) return true;
      return tokens.every((token) => entry.searchText.includes(token));
    });
  });

  const recentEntries = computed<ModelCatalogEntry[]>(() => {
    if (searching() || providerFilter() === "favorites") return [];
    const envId = environmentId();
    if (envId === null) return [];
    const filter = providerFilter();
    const lookup = catalogByKey();
    const recent = props.registry.getRecentModels(envId);
    const resolved: ModelCatalogEntry[] = [];
    for (const item of recent) {
      if (filter !== "all" && item.instanceId !== filter) continue;
      const key = entryKey(item.instanceId, item.model);
      const found = lookup.get(key);
      if (found !== undefined) {
        resolved.push(found);
      } else {
        const provider = providers().find((p) => p.instanceId === item.instanceId);
        resolved.push({
          key,
          instanceId: item.instanceId,
          providerName: provider?.displayName ?? item.instanceId,
          driver: provider?.driver ?? item.instanceId,
          modelId: item.model,
          label: item.model,
          description: null,
          contextLabel: null,
          unavailable: true,
          searchText: `${item.model} ${item.instanceId}`.toLowerCase(),
        });
      }
    }
    return resolved;
  });

  const navigableEntries = computed<ModelCatalogEntry[]>(() => [
    ...recentEntries(),
    ...filteredEntries(),
  ]);

  const activeModelInfo = computed<ProviderModelInfo | null>(() => {
    const sel = props.selection;
    if (sel === null) return null;
    const models = modelsForInstance(store(), sel.instanceId);
    return models.find((entry) => entry.id === sel.model) ?? null;
  });

  const activeProviderDescriptor = computed(() => {
    const sel = props.selection;
    if (sel === null) return null;
    return providers().find((p) => p.instanceId === sel.instanceId) ?? null;
  });

  const activeProviderLabel = computed(() => {
    const sel = props.selection;
    if (sel === null) return null;
    return activeProviderDescriptor()?.displayName ?? sel.instanceId;
  });

  const activeProviderMonogram = computed(() => {
    const name = activeProviderLabel();
    if (name === null) return null;
    return monogramOf(name);
  });

  const triggerLabel = computed(() => {
    const sel = props.selection;
    if (sel === null) return "Pi default";
    const info = activeModelInfo();
    if (info?.label !== undefined) return info.label;
    if (isRuntimeDefaultAlias(sel.model)) {
      return `${activeProviderLabel() ?? sel.instanceId} default`;
    }
    return sel.model;
  });

  const optionsState = computed<ResolvedModelOptionsState>(() =>
    resolveModelOptionsState({
      environmentId: environmentId(),
      selection: props.selection,
      activeModelInfo: activeModelInfo(),
      activeProvider: activeProviderDescriptor(),
      propModelOptions: props.modelOptions,
      propSelectedOptions: props.selectedOptions,
      propEffortOptionId: props.effortOptionId,
      propEffortValues: props.effortValues,
      propEffortValue: props.effortValue,
    }),
  );

  const activeFilterInstanceId = computed<ProviderInstanceId | undefined>(() => {
    const filter = providerFilter();
    if (filter === "all" || filter === "favorites") return undefined;
    return filter;
  });

  const activeCatalogStatus = computed<ModelCatalogStatus>(() => {
    const envId = environmentId();
    if (envId === null) return IDLE_CATALOG_STATUS;
    const envStatus = props.registry.getModelCatalogStatus(envId);
    const instanceId = activeFilterInstanceId();
    if (instanceId !== undefined) {
      const instStatus = props.registry.getModelCatalogStatus(envId, instanceId);
      if (instStatus.phase !== "idle") return instStatus;
    }
    return envStatus;
  });

  const activeFilterProviderError = computed<string | null>(() => {
    const instanceId = activeFilterInstanceId();
    if (instanceId === undefined) return null;
    const provider = providers().find((entry) => entry.instanceId === instanceId);
    return providerStatusError(provider);
  });

  const catalogErrorText = computed<string | null>(() => {
    const status = activeCatalogStatus();
    if (status.phase === "error" && status.error !== null && status.error !== "") {
      return status.error;
    }
    return activeFilterProviderError();
  });

  const catalogLoading = computed(() => activeCatalogStatus().phase === "loading");

  const effortSuffix = computed(() => optionsState().effortSuffix);

  const showPermissionsSection = computed(
    () =>
      props.allowedRuntimeModes !== undefined &&
      props.allowedRuntimeModes.length > 0,
  );

  const showEffortColumn = computed(() => {
    const state = optionsState();
    return (
      state.hasOptionControls ||
      state.providerNotice !== null ||
      state.modelSwitchRequiresRestart ||
      showPermissionsSection()
    );
  });

  const runtimeSelectItems = computed(() => {
    const allowed = new Set(props.allowedRuntimeModes ?? []);
    return RUNTIME_MODES.map((mode) => ({
      value: mode,
      title: allowed.has(mode)
        ? runtimeModeLabel(mode)
        : `${runtimeModeLabel(mode)} (blocked by limit)`,
      disabled: !allowed.has(mode),
    }));
  });

  const isSelected = (entry: ModelCatalogEntry): boolean => {
    const sel = props.selection;
    return sel !== null && sel.instanceId === entry.instanceId && sel.model === entry.modelId;
  };

  effect(() => {
    const envId = environmentId();
    if (previousEnvironmentId !== undefined && previousEnvironmentId !== envId) {
      query.set("");
      providerFilter.set("all");
      highlightedIndex.set(0);
    }
    previousEnvironmentId = envId;
  });

  effect(() => {
    const isOpen = open();
    const envId = environmentId();
    if (isOpen && envId !== null && (!wasOpen || lastRefreshedEnvId !== envId)) {
      lastRefreshedEnvId = envId;
      void props.registry.refreshModelCatalog(envId).catch(() => undefined);
    }
    if (!isOpen) {
      lastRefreshedEnvId = null;
    }
    wasOpen = isOpen;
  });

  const triggerCatalogRefresh = () => {
    const envId = environmentId();
    if (envId === null || catalogLoading()) return;
    const instanceId = activeFilterInstanceId();
    void props.registry.refreshModelCatalog(envId, instanceId).catch(() => undefined);
  };

  effect(() => {
    const activeFilter = providerFilter();
    if (
      activeFilter !== "all" &&
      activeFilter !== "favorites" &&
      !providerFilters().some((tab) => tab.id === activeFilter)
    ) {
      providerFilter.set("all");
    }
  });

  effect(() => {
    query();
    providerFilter();
    highlightedIndex.set(0);
  });

  effect(() => {
    const count = navigableEntries().length;
    const current = highlightedIndex();
    if (count === 0 && current !== 0) highlightedIndex.set(0);
    else if (count > 0 && current >= count) highlightedIndex.set(count - 1);
  });

  const closePicker = () => {
    open.set(false);
    query.set("");
    highlightedIndex.set(0);
  };

  const selectEntry = (entry: ModelCatalogEntry) => {
    if (props.disabled) return;
    props.onSelect(entry.instanceId, entry.modelId);
    closePicker();
  };

  const handleModelOptionChange = (
    expectedScopeKey: string,
    optionId: string,
    rawValue: unknown,
  ) => {
    if (props.disabled || props.onChangeModelOption === undefined) return;
    const validated = validateModelOptionChange(
      optionsState(),
      expectedScopeKey,
      optionId,
      rawValue,
    );
    if (validated === null) return;
    props.onChangeModelOption(validated.optionId, validated.value);
  };

  const handleLegacyEffortSelect = (expectedScopeKey: string, value: string) => {
    if (props.disabled || props.onSelectEffort === undefined) return;
    const validated = validateLegacyEffortChange(
      optionsState(),
      expectedScopeKey,
      value,
    );
    if (validated === null) return;
    props.onSelectEffort(validated);
  };

  const providerOnlyFilters = computed(() =>
    providerFilters().filter((tab) => tab.id !== "all"),
  );

  const moveHighlight = (delta: number) => {
    if (navKeyGate) return;
    const list = navigableEntries();
    if (list.length === 0) return;
    navKeyGate = true;
    queueMicrotask(() => {
      navKeyGate = false;
    });
    const next = (highlightedIndex() + delta + list.length) % list.length;
    highlightedIndex.set(next);
  };

  const submitHighlighted = () => {
    const list = navigableEntries();
    const chosen = list[highlightedIndex()] ?? list[0];
    if (chosen !== undefined) {
      selectEntry(chosen);
    }
  };

  const handleDialogKeyDown = (event: { key?: string; isComposing?: boolean }) => {
    if (event.isComposing) return;
    if (event.key === "ArrowDown") {
      moveHighlight(1);
    } else if (event.key === "ArrowUp") {
      moveHighlight(-1);
    }
  };

  const handleRuntimeModeChange = (value: string | null) => {
    if (props.disabled || props.onSelectRuntimeMode === undefined) return;
    const mode = validateRuntimeModeChange(value, props.allowedRuntimeModes);
    if (mode !== null) {
      props.onSelectRuntimeMode(mode);
    }
  };

  return (
    <>
      <Button
        variant="ghost"
        size="sm"
        disabled={props.disabled}
        accessibilityLabel="Model"
        onPress={() => open.set(true)}
        testID={props.testID ?? "model-picker-trigger"}
        class="h-7 flex-row items-center gap-1.5 rounded-full px-2 text-xs text-muted-foreground hover:bg-accent/70 hover:text-foreground"
        style={{ maxWidth: 280 }}
      >
        <View class="flex-row items-center gap-1.5 min-w-0">
          <If when={activeProviderMonogram()}>
            {(initial) => (
              <View class="size-4 shrink-0 items-center justify-center rounded-full bg-muted/90">
                <Text class="text-xs font-semibold leading-none text-muted-foreground">
                  {initial()}
                </Text>
              </View>
            )}
          </If>
          <Text class="min-w-0 truncate text-xs font-medium text-foreground">
            {triggerLabel()}
          </Text>
          <If when={effortSuffix()}>
            {(suffix) => (
              <Text class="shrink-0 text-xs text-muted-foreground">
                {`· ${suffix()}`}
              </Text>
            )}
          </If>
        </View>
      </Button>

      <Dialog
        open={open()}
        onOpenChange={({ open: nextOpen }) => {
          if (!nextOpen) closePicker();
          else open.set(true);
        }}
      >
        <DialogContent
          showCloseButton={false}
          accessibilityLabel="Select model"
          testID="model-picker-dialog"
          class="m-auto w-full max-w-3xl gap-0 overflow-hidden rounded-xl border-border/80 bg-popover p-0 text-popover-foreground shadow-xl"
        >
        <View style={{ height: 460 }} class="flex-row" onKeyDown={handleDialogKeyDown}>
          <If when={!searching()}>
            <View
              style={{ width: 48 }}
              class="shrink-0 border-r border-border/60 bg-muted/30 py-2 items-center gap-1.5"
              testID="model-picker-rail"
            >
              <RailItem
                active={providerFilter() === "favorites"}
                accessibilityLabel="Favorites"
                onPress={() => providerFilter.set("favorites")}
                testID="model-picker-filter-favorites"
              >
                <UiIcon
                  name="star"
                  class={
                    providerFilter() === "favorites"
                      ? "size-4 shrink-0 tint-foreground"
                      : "size-4 shrink-0 tint-muted-foreground"
                  }
                />
              </RailItem>

              <RailItem
                active={providerFilter() === "all"}
                accessibilityLabel="All providers"
                onPress={() => providerFilter.set("all")}
                testID="model-picker-filter-all"
              >
                <Text
                  class="text-xs font-semibold"
                  classList={{
                    "text-foreground": providerFilter() === "all",
                    "text-muted-foreground": providerFilter() !== "all",
                  }}
                >
                  All
                </Text>
              </RailItem>

              <If when={providerOnlyFilters().length > 0}>
                <Separator class="my-0.5 w-6 bg-border/60" />
              </If>

              <Scroll class="flex-1 min-h-0 w-full" contentClass="items-center gap-1.5">
                <Each of={providerOnlyFilters()} key={(tab) => tab.id}>
                  {(tab) => (
                    <RailItem
                      active={providerFilter() === tab().id}
                      accessibilityLabel={tab().label}
                      onPress={() => providerFilter.set(tab().id)}
                      testID={`model-picker-filter-${tab().id}`}
                    >
                      <Text
                        class="text-xs font-semibold"
                        classList={{
                          "text-foreground": providerFilter() === tab().id,
                          "text-muted-foreground": providerFilter() !== tab().id,
                        }}
                      >
                        {tab().monogram}
                      </Text>
                    </RailItem>
                  )}
                </Each>
              </Scroll>
            </View>
          </If>

          <View class="flex-1 min-w-0 min-h-0">
            <View class="shrink-0 flex-row items-center gap-2 border-b border-border/60 px-3 py-1.5">
              <UiIcon name="search" class="size-3.5 shrink-0 tint-muted-foreground" />
              <Input
                value={query()}
                onChange={({ value }) => query.set(value)}
                onSubmit={submitHighlighted}
                onKeyDown={handleDialogKeyDown}
                placeholder="Search models…"
                autoFocus
                autoCapitalize="none"
                autoCorrect={false}
                submitBehavior="submit"
                testID="model-picker-search"
                class="h-7 flex-1 min-w-0 bg-transparent text-xs text-foreground placeholder:text-muted-foreground focus:outline-none"
              />
              <UiIconButton
                icon="refresh"
                size="xs"
                disabled={environmentId() === null || catalogLoading()}
                accessibilityLabel={
                  activeFilterInstanceId() !== undefined
                    ? "Refresh provider models"
                    : "Refresh models"
                }
                onPress={triggerCatalogRefresh}
                testID="model-picker-refresh"
              />
              <UiIconButton
                icon="x"
                size="xs"
                accessibilityLabel="Close model picker"
                onPress={closePicker}
                testID="model-picker-close"
              />
            </View>

            <If when={catalogLoading()}>
              <View
                class="shrink-0 flex-row items-center gap-2 border-b border-border/50 bg-muted/20 px-3 py-1.5"
                testID="model-picker-loading"
              >
                <Spinner class="size-3 shrink-0 text-muted-foreground" />
                <Text class="text-xs text-muted-foreground">
                  {activeCatalogStatus().refreshing
                    ? "Refreshing models…"
                    : "Loading models…"}
                </Text>
              </View>
            </If>

            <If when={catalogErrorText()}>
              {(message) => (
                <Alert
                  variant="destructive"
                  testID="model-picker-error"
                  class="flex shrink-0 flex-row items-center gap-2 rounded-none border-x-0 border-t-0 border-b border-red-500/30 bg-red-500/10 px-3 py-1.5"
                >
                  <UiIcon
                    name="alertCircle"
                    class="size-3.5 shrink-0 tint-red-600 dark:tint-red-400"
                  />
                  <AlertDescription
                    description={`Failed to load models: ${message()}`}
                    class="flex min-w-0 flex-1 truncate text-xs text-red-700 dark:text-red-300"
                  />
                  <Button
                    variant="outline"
                    size="xs"
                    label="Retry"
                    disabled={environmentId() === null || catalogLoading()}
                    onPress={triggerCatalogRefresh}
                    testID="model-picker-retry"
                    class="h-6 shrink-0 border-red-500/40 bg-background/80 px-2 text-xs text-red-700 hover:bg-red-500/15 dark:text-red-300"
                  />
                </Alert>
              )}
            </If>

            <Scroll class="flex-1 min-h-0" contentClass="p-1.5 gap-0.5">
              <If when={recentEntries().length > 0}>
                <Text class="px-2.5 pb-0.5 pt-1 text-xs font-medium text-muted-foreground">
                  Recent
                </Text>
                <Each of={recentEntries()} key={(entry) => `recent:${entry.key}`}>
                  {(entry, index) => (
                    <ModelListRow
                      entry={entry}
                      active={isSelected(entry())}
                      highlighted={highlightedIndex() === index()}
                      favorite={isFavorite(entry().key)}
                      showProvider={providerFilter() === "all" || searching()}
                      onSelect={() => selectEntry(entry())}
                      onToggleFavorite={() => toggleFavorite(entry().key)}
                      testID={`model-picker-recent-${entry().instanceId}-${entry().modelId}`}
                    />
                  )}
                </Each>
                <Text class="px-2.5 pb-0.5 pt-2 text-xs font-medium text-muted-foreground">
                  Models
                </Text>
              </If>

              <If when={filteredEntries().length === 0}>
                <Empty class="border-0 px-4 py-12">
                  <EmptyHeader>
                    <EmptyTitle
                      title={
                        providerFilter() === "favorites" && !searching()
                          ? "No favorite models"
                          : catalogLoading()
                            ? "Loading models…"
                            : catalogErrorText() !== null
                              ? "Could not load models"
                              : "No matching models"
                      }
                      class="text-sm"
                    />
                    <EmptyDescription
                      description={
                        providerFilter() === "favorites" && !searching()
                          ? "Click the star next to a model to pin it here."
                          : catalogLoading()
                            ? "Fetching the latest model catalog from the server."
                            : catalogErrorText() !== null
                              ? catalogErrorText() ?? "Check the provider and try again."
                              : "Try another search term or switch providers."
                      }
                      class="text-xs"
                    />
                  </EmptyHeader>
                  <If when={catalogErrorText() !== null && !catalogLoading()}>
                    <EmptyContent>
                      <Button
                        variant="outline"
                        size="sm"
                        label="Retry"
                        onPress={triggerCatalogRefresh}
                        testID="model-picker-empty-retry"
                        class="h-7 px-3 text-xs"
                      />
                    </EmptyContent>
                  </If>
                </Empty>
              </If>

              <Each of={filteredEntries()} key={(entry) => entry.key}>
                {(entry, index) => (
                  <ModelListRow
                    entry={entry}
                    active={isSelected(entry())}
                    highlighted={highlightedIndex() === recentEntries().length + index()}
                    favorite={isFavorite(entry().key)}
                    showProvider={
                      providerFilter() === "all" ||
                      providerFilter() === "favorites" ||
                      searching()
                    }
                    onSelect={() => selectEntry(entry())}
                    onToggleFavorite={() => toggleFavorite(entry().key)}
                  />
                )}
              </Each>
            </Scroll>
          </View>

          <If when={showEffortColumn()}>
            <View
              style={{ width: 204 }}
              class="shrink-0 flex-col justify-between gap-2 border-l border-border/60 bg-muted/20 p-2.5"
              testID="model-picker-effort-column"
            >
              <View class="flex-1 min-h-0 gap-1.5">
                <If when={optionsState().providerNotice}>
                  {(notice) => (
                    <Alert
                      testID="model-picker-provider-notice"
                      class="flex shrink-0 rounded-md border-amber-500/30 bg-amber-500/10 px-2 py-1"
                    >
                      <AlertDescription
                        description={notice()}
                        class="flex min-w-0 flex-1 text-[11px] leading-snug text-amber-800 dark:text-amber-300"
                      />
                    </Alert>
                  )}
                </If>
                <If when={optionsState().modelIsUnavailable}>
                  <Alert
                    testID="model-picker-model-unavailable-notice"
                    class="flex shrink-0 rounded-md border-border/70 bg-muted/50 px-2 py-1"
                  >
                    <AlertDescription
                      description="Model unavailable — saved options kept"
                      class="flex min-w-0 flex-1 text-[11px] leading-snug text-muted-foreground"
                    />
                  </Alert>
                </If>
                <If when={optionsState().options.length > 0}>
                  <Scroll class="flex-1 min-h-0" contentClass="gap-2.5">
                    <Each of={optionsState().options} key={(opt) => `${optionsState().scopeKey}:${opt.id}`}>
                      {(opt) => {
                        const scopeKey = optionsState().scopeKey;
                        return (
                          <View class="gap-1">
                            <If when={opt().kind === "boolean"}>
                              <View class="gap-0.5 px-1">
                                <View class="h-7 flex-row items-center justify-between gap-2">
                                  <View class="min-w-0 flex-1 flex-row items-center gap-1">
                                    <Text class="min-w-0 truncate text-xs font-medium text-muted-foreground">
                                      {opt().label}
                                    </Text>
                                    <If when={opt().hasValidDefault}>
                                      <Badge
                                        variant="outline"
                                        label={`Def: ${opt().defaultValue === true || String(opt().defaultValue).toLowerCase() === "true" ? "On" : "Off"}`}
                                        class="h-4 shrink-0 rounded border-border/60 bg-background/70 px-1 py-0 text-[10px] font-normal text-muted-foreground"
                                        testID={`model-picker-option-default-${opt().id}`}
                                      />
                                    </If>
                                  </View>
                                  <Switch
                                    size="sm"
                                    checked={opt().checked}
                                    disabled={
                                      props.disabled === true ||
                                      props.onChangeModelOption === undefined
                                    }
                                    onCheckedChange={({ checked }) =>
                                      handleModelOptionChange(scopeKey, opt().id, checked)
                                    }
                                    accessibilityLabel={opt().label}
                                    testID={`model-picker-option-${opt().id}`}
                                  />
                                </View>
                                <If when={opt().savedValueInvalid && opt().savedValueDisplay !== null}>
                                  <Text
                                    class="truncate text-[11px] text-amber-700 dark:text-amber-300"
                                    testID={`model-picker-option-invalid-${opt().id}`}
                                  >
                                    {`Saved: ${opt().savedValueDisplay} (unsupported)`}
                                  </Text>
                                </If>
                              </View>
                            </If>
                            <If when={opt().kind === "select"}>
                              <View class="gap-1 px-1">
                                <Text class="text-xs font-medium text-muted-foreground">
                                  {opt().label}
                                </Text>
                                <View class="flex-row flex-wrap gap-1">
                                  <Each
                                    of={opt().choices}
                                    key={(choice) => `${scopeKey}:${opt().id}:${String(choice.value)}`}
                                  >
                                    {(choice) => (
                                      <Button
                                        variant={choice().selected ? "secondary" : "outline"}
                                        size="xs"
                                        disabled={
                                          props.disabled === true ||
                                          props.onChangeModelOption === undefined
                                        }
                                        accessibilityState={{
                                          selected: choice().selected,
                                          disabled:
                                            props.disabled === true ||
                                            props.onChangeModelOption === undefined,
                                        }}
                                        onPress={() =>
                                          handleModelOptionChange(
                                            scopeKey,
                                            opt().id,
                                            choice().value,
                                          )
                                        }
                                        testID={`model-picker-option-${opt().id}-${String(choice().value)}`}
                                        class="h-6 gap-1 rounded-md px-2 text-xs"
                                        classList={{
                                          "border-primary/50 bg-accent font-medium text-foreground":
                                            choice().selected,
                                          "border-border/60 bg-background/60 text-muted-foreground hover:text-foreground":
                                            !choice().selected,
                                        }}
                                      >
                                        <View class="flex-row items-center gap-1">
                                          <Text class="text-xs">{choice().label}</Text>
                                          <If when={choice().isDefault}>
                                            <Badge
                                              variant="outline"
                                              label="Default"
                                              class="h-3.5 rounded border-border/60 bg-muted/60 px-1 py-0 text-[10px] font-normal leading-tight text-muted-foreground"
                                              testID={`model-picker-option-default-${opt().id}-${String(choice().value)}`}
                                            />
                                          </If>
                                        </View>
                                      </Button>
                                    )}
                                  </Each>
                                </View>
                                <If when={opt().savedValueInvalid && opt().savedValueDisplay !== null}>
                                  <Text
                                    class="truncate text-[11px] text-amber-700 dark:text-amber-300"
                                    testID={`model-picker-option-invalid-${opt().id}`}
                                  >
                                    {`Saved: ${opt().savedValueDisplay} (unsupported)`}
                                  </Text>
                                </If>
                              </View>
                            </If>
                          </View>
                        );
                      }}
                    </Each>
                  </Scroll>
                </If>
                <If when={optionsState().options.length === 0 && optionsState().legacyEffort !== null}>
                  <Text class="px-2 pt-0.5 text-xs font-medium text-muted-foreground">
                    {optionsState().legacyEffort!.label}
                  </Text>
                  <Scroll class="flex-1 min-h-0" contentClass="gap-0.5">
                    <Each
                      of={optionsState().legacyEffort!.values}
                      key={(level) => `${optionsState().scopeKey}:legacy:${level}`}
                    >
                      {(level) => {
                        const scopeKey = optionsState().scopeKey;
                        const active = () => optionsState().legacyEffort?.currentValue === level();
                        return (
                          <Button
                            variant={active() ? "secondary" : "ghost"}
                            size="sm"
                            disabled={props.disabled === true || props.onSelectEffort === undefined}
                            accessibilityState={{
                              selected: active(),
                              disabled: props.disabled === true || props.onSelectEffort === undefined,
                            }}
                            onPress={() => handleLegacyEffortSelect(scopeKey, level())}
                            testID={`model-picker-effort-${level()}`}
                            class="h-7 w-full justify-between rounded-md px-2 text-xs"
                            classList={{
                              "bg-accent font-medium text-foreground": active(),
                              "text-muted-foreground hover:text-foreground": !active(),
                            }}
                          >
                            <View class="flex-1 min-w-0 flex-row items-center justify-between gap-2">
                              <Text class="truncate text-xs">
                                {thinkingLabel(level())}
                              </Text>
                              <If when={active()}>
                                <UiIcon name="check" class="size-3.5 shrink-0 tint-foreground" />
                              </If>
                            </View>
                          </Button>
                        );
                      }}
                    </Each>
                  </Scroll>
                  <If
                    when={
                      optionsState().legacyEffort!.savedValueInvalid &&
                      optionsState().legacyEffort!.savedValueDisplay !== null
                    }
                  >
                    <Text
                      class="px-2 truncate text-[11px] text-amber-700 dark:text-amber-300"
                      testID="model-picker-effort-invalid"
                    >
                      {`Saved: ${optionsState().legacyEffort!.savedValueDisplay} (unsupported)`}
                    </Text>
                  </If>
                </If>
                <If when={optionsState().savedUnknownOptions.length > 0}>
                  <View
                    class="shrink-0 gap-0.5 px-1 pt-1"
                    testID="model-picker-saved-options"
                  >
                    <Separator class="mb-1 bg-border/50" />
                    <Text class="text-[10px] font-medium uppercase tracking-wide text-muted-foreground/80">
                      Saved options
                    </Text>
                    <Each of={optionsState().savedUnknownOptions} key={(entry) => entry.key}>
                      {(entry) => (
                        <Text class="truncate text-[11px] text-muted-foreground">
                          {`Saved: ${entry().key}=${entry().display}`}
                        </Text>
                      )}
                    </Each>
                  </View>
                </If>
                <If when={optionsState().modelSwitchRequiresRestart}>
                  <Text
                    class="shrink-0 px-1 text-[11px] leading-snug text-muted-foreground"
                    testID="model-picker-model-switch-note"
                  >
                    Model change starts a new session
                  </Text>
                </If>
              </View>

              <If when={showPermissionsSection()}>
                <View class="shrink-0 gap-1.5 pt-1">
                  <Separator class="mb-1 bg-border/60" />
                  <View class="flex-row items-center gap-1 px-1">
                    <UiIcon name="shield" class="size-3 shrink-0 tint-muted-foreground" />
                    <Text class="text-xs font-medium text-muted-foreground">Permissions</Text>
                  </View>
                  <Select
                    size="sm"
                    items={runtimeSelectItems()}
                    value={props.runtimeMode ?? "approval-required"}
                    disabled={props.disabled === true}
                    onValueChange={({ value }) => handleRuntimeModeChange(value)}
                    accessibilityLabel="Permissions"
                    testID="model-picker-permissions-trigger"
                    class="h-7 w-full text-xs"
                    contentClass="rounded-lg border-border/80 bg-popover p-1 text-popover-foreground shadow-md"
                  />
                  <If when={optionsState().runtimeModeSwitchRequiresRestart}>
                    <Text
                      class="px-1 text-[11px] leading-snug text-muted-foreground"
                      testID="model-picker-runtime-switch-note"
                    >
                      Permission change starts a new session
                    </Text>
                  </If>
                </View>
              </If>
            </View>
          </If>
        </View>
        </DialogContent>
      </Dialog>
    </>
  );
}

function RailItem(props: {
  active: boolean;
  accessibilityLabel: string;
  onPress: () => void;
  testID?: string;
  children: unknown;
}) {
  return (
    <View class="relative w-full items-center justify-center">
      <If when={props.active}>
        <View
          class="absolute left-0 h-5 w-0.5 rounded-r-full bg-primary"
          style={{ left: 0 }}
        />
      </If>
      <Button
        variant={props.active ? "secondary" : "ghost"}
        size="icon-sm"
        accessibilityState={{ selected: props.active }}
        accessibilityLabel={props.accessibilityLabel}
        onPress={props.onPress}
        testID={props.testID}
        class="size-8 items-center justify-center rounded-lg"
        classList={{
          "bg-background shadow-sm": props.active,
          "hover:bg-accent/60": !props.active,
        }}
      >
        <View class="items-center justify-center">{props.children as never}</View>
      </Button>
    </View>
  );
}

function ModelListRow(props: {
  entry: Accessor<ModelCatalogEntry>;
  active: boolean;
  highlighted: boolean;
  favorite: boolean;
  showProvider?: boolean;
  onSelect: () => void;
  onToggleFavorite: () => void;
  testID?: string;
}) {
  return (
    <View
      testID={props.testID}
      class="h-7 flex-row items-center gap-1 rounded-md px-1.5 transition"
      classList={{
        "bg-accent/80": props.highlighted,
        "bg-accent/50": !props.highlighted && props.active,
        "hover:bg-accent/60": !props.highlighted && !props.active,
      }}
    >
      <View
        role="button"
        onPress={props.onSelect}
        class="flex-1 min-w-0 h-full flex-row items-center gap-2 px-1 active:opacity-80"
      >
        <Text class="min-w-0 shrink truncate text-xs font-medium text-foreground">
          {props.entry().label}
        </Text>
        <If when={props.showProvider === true}>
          <Text class="shrink-0 text-xs text-muted-foreground/70">
            {props.entry().providerName}
          </Text>
        </If>
        <If when={props.entry().unavailable}>
          <Badge
            variant="outline"
            label="Unavailable"
            class="h-4 shrink-0 rounded border-border/70 bg-muted/60 px-1 py-0 text-[10px] font-medium text-muted-foreground"
          />
        </If>
        <View class="flex-1" />
        <If when={props.entry().contextLabel}>
          {(ctx) => (
            <Badge
              variant="secondary"
              label={ctx()}
              class="h-4 shrink-0 rounded bg-muted/70 px-1.5 py-0 font-mono text-[10px] font-normal text-muted-foreground"
            />
          )}
        </If>
        <If when={props.active}>
          <UiIcon name="check" class="size-3.5 shrink-0 tint-foreground" />
        </If>
      </View>
      <UiIconButton
        icon="star"
        size="xs"
        active={props.favorite}
        accessibilityLabel={
          props.favorite ? `Remove ${props.entry().label} from favorites` : `Add ${props.entry().label} to favorites`
        }
        onPress={props.onToggleFavorite}
        testID={`model-picker-fav-${props.entry().instanceId}-${props.entry().modelId}`}
      />
    </View>
  );
}
