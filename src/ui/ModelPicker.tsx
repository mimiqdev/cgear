import type { Accessor } from "nsh";
import { computed, effect, Scroll, signal, Text, View } from "nsh";
import { Input, Toggle, ToggleGroup } from "nsh/base";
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
import { UiIcon, UiIconButton, HoverButton, HoverView } from "./icons";
import { CompactSelect } from "./primitives";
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

interface ModelCatalogGroup {
  instanceId: string;
  providerName: string;
  entries: ModelCatalogEntry[];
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

  const showProviderGroups = computed(
    () =>
      searching() ||
      providerFilter() === "all" ||
      providerFilter() === "favorites",
  );

  const groupedFilteredEntries = computed<ModelCatalogGroup[]>(() => {
    const entries = filteredEntries();
    if (entries.length === 0) return [];
    if (!showProviderGroups()) {
      const first = entries[0]!;
      return [
        {
          instanceId: first.instanceId,
          providerName: first.providerName,
          entries,
        },
      ];
    }
    const byInstance = new Map<string, ModelCatalogGroup>();
    const ordered: ModelCatalogGroup[] = [];
    for (const entry of entries) {
      let group = byInstance.get(entry.instanceId);
      if (group === undefined) {
        group = {
          instanceId: entry.instanceId,
          providerName: entry.providerName,
          entries: [],
        };
        byInstance.set(entry.instanceId, group);
        ordered.push(group);
      }
      group.entries.push(entry);
    }
    return ordered;
  });

  const navigableEntries = computed<ModelCatalogEntry[]>(() => [
    ...recentEntries(),
    ...groupedFilteredEntries().flatMap((group) => group.entries),
  ]);

  const entryNavIndex = computed(() => {
    const map = new Map<string, number>();
    let offset = recentEntries().length;
    for (const group of groupedFilteredEntries()) {
      for (const entry of group.entries) {
        map.set(entry.key, offset);
        offset += 1;
      }
    }
    return map;
  });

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

  const selectModelOptions = computed(() =>
    optionsState().options.filter((opt) => opt.kind === "select"),
  );

  const booleanModelOptions = computed(() =>
    optionsState().options.filter((opt) => opt.kind === "boolean"),
  );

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

  const isCGear = computed(() => props.registry.themeStyle() === "cgear");

  return (
    <>
      <Button
        variant="ghost"
        size="sm"
        disabled={props.disabled}
        accessibilityLabel="Model"
        onPress={() => open.set(true)}
        testID={props.testID ?? "model-picker-trigger"}
        class={
          isCGear()
            ? "h-7 min-w-0 shrink flex-row items-center gap-1.5 rounded-[2px] px-2 text-xs text-muted-foreground hover:bg-accent/70 hover:text-foreground"
            : "h-7 min-w-0 shrink flex-row items-center gap-1.5 rounded-full px-2 text-xs text-muted-foreground hover:bg-accent/70 hover:text-foreground"
        }
        style={{ maxWidth: 280 }}
      >
        <View class="flex-row items-center gap-1.5 min-w-0">
          <If when={activeProviderMonogram()}>
            {(initial) => (
              <View
                class={
                  isCGear()
                    ? "size-4 shrink-0 items-center justify-center rounded-[2px] bg-muted/90"
                    : "size-4 shrink-0 items-center justify-center rounded-full bg-muted/90"
                }
              >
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
          class="m-auto w-full max-w-[480px] sm:max-w-[500px] gap-0 overflow-hidden rounded-xl border-border/80 bg-popover p-0 text-popover-foreground shadow-xl"
        >
          <View
            style={{ height: 500 }}
            class="flex-col min-w-0 min-h-0"
            onKeyDown={handleDialogKeyDown}
          >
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
                class="h-8 flex-1 min-w-0 bg-transparent text-xs text-foreground placeholder:text-muted-foreground focus:outline-none"
              />
              <If when={catalogLoading()}>
                <View
                  class="shrink-0 items-center justify-center px-0.5"
                  testID="model-picker-loading"
                >
                  <Spinner class="size-3.5 shrink-0 text-muted-foreground" />
                </View>
              </If>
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

            <If when={!searching()}>
              <View
                class="shrink-0 border-b border-border/60 bg-muted/25 px-2.5 py-1.5"
                testID="model-picker-rail"
              >
                <Scroll
                  horizontal
                  scrollbar={false}
                  class="w-full"
                  contentClass="flex-row items-center gap-1"
                >
                  <FilterPill
                    active={providerFilter() === "all"}
                    label="All"
                    accessibilityLabel="All providers"
                    onPress={() => providerFilter.set("all")}
                    testID="model-picker-filter-all"
                  />
                  <FilterPill
                    active={providerFilter() === "favorites"}
                    label="Favorites"
                    icon="star"
                    accessibilityLabel="Favorites"
                    onPress={() => providerFilter.set("favorites")}
                    testID="model-picker-filter-favorites"
                  />
                  <If when={providerOnlyFilters().length > 0}>
                    <View class="mx-0.5 h-3.5 w-px shrink-0 bg-border/70" />
                  </If>
                  <Each of={providerOnlyFilters()} key={(tab) => tab.id}>
                    {(tab) => (
                      <FilterPill
                        active={providerFilter() === tab().id}
                        label={tab().label}
                        monogram={tab().monogram}
                        accessibilityLabel={tab().label}
                        onPress={() => providerFilter.set(tab().id)}
                        testID={`model-picker-filter-${tab().id}`}
                      />
                    )}
                  </Each>
                </Scroll>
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
                <Text class="px-2.5 pb-0.5 pt-0.5 text-[11px] font-medium text-muted-foreground">
                  Recent
                </Text>
                <Each of={recentEntries()} key={(entry) => `recent:${entry.key}`}>
                  {(entry, index) => (
                    <ModelListRow
                      entry={entry}
                      active={isSelected(entry())}
                      highlighted={highlightedIndex() === index()}
                      favorite={isFavorite(entry().key)}
                      showProvider={providerFilter() === "all"}
                      onSelect={() => selectEntry(entry())}
                      onToggleFavorite={() => toggleFavorite(entry().key)}
                      testID={`model-picker-recent-${entry().instanceId}-${entry().modelId}`}
                    />
                  )}
                </Each>
                <If when={showProviderGroups()}>
                  <Separator class="mx-2 my-1.5 bg-border/50" />
                </If>
                <If when={!showProviderGroups()}>
                  <Text class="px-2.5 pb-0.5 pt-2 text-[11px] font-medium text-muted-foreground">
                    Models
                  </Text>
                </If>
              </If>

              <If when={groupedFilteredEntries().length === 0}>
                <Empty class="border-0 px-4 py-10">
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

              <Each of={groupedFilteredEntries()} key={(group) => group.instanceId}>
                {(group, groupIndex) => (
                  <View class={groupIndex() > 0 ? "pt-1.5" : ""}>
                    <If when={showProviderGroups()}>
                      <View class="flex-row items-center gap-1.5 px-2.5 pb-0.5 pt-0.5">
                        <View class="size-3.5 shrink-0 items-center justify-center rounded-sm bg-muted/90">
                          <Text class="text-[9px] font-semibold leading-none text-muted-foreground">
                            {monogramOf(group().providerName)}
                          </Text>
                        </View>
                        <Text class="text-[11px] font-medium text-muted-foreground">
                          {group().providerName}
                        </Text>
                      </View>
                    </If>
                    <View class="gap-0.5">
                      <Each of={group().entries} key={(entry) => entry.key}>
                        {(entry) => (
                          <ModelListRow
                            entry={entry}
                            active={isSelected(entry())}
                            highlighted={
                              highlightedIndex() === entryNavIndex().get(entry().key)
                            }
                            favorite={isFavorite(entry().key)}
                            showProvider={false}
                            onSelect={() => selectEntry(entry())}
                            onToggleFavorite={() => toggleFavorite(entry().key)}
                          />
                        )}
                      </Each>
                    </View>
                  </View>
                )}
              </Each>
            </Scroll>

            <If when={showEffortColumn()}>
              <Separator class="bg-border/60" />
              <View
                class="shrink-0 gap-2 bg-muted/20 px-3 py-2.5"
                testID="model-picker-effort-column"
              >
                <If when={optionsState().providerNotice}>
                  {(notice) => (
                    <Alert
                      testID="model-picker-provider-notice"
                      class="flex shrink-0 rounded-md border-amber-500/30 bg-amber-500/10 px-2.5 py-1"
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
                    class="flex shrink-0 rounded-md border-border/70 bg-muted/50 px-2.5 py-1"
                  >
                    <AlertDescription
                      description="Model unavailable — saved options kept"
                      class="flex min-w-0 flex-1 text-[11px] leading-snug text-muted-foreground"
                    />
                  </Alert>
                </If>

                <Each
                  of={selectModelOptions()}
                  key={(opt) => `${optionsState().scopeKey}:${opt.id}`}
                >
                  {(opt) => {
                    const scopeKey = optionsState().scopeKey;
                    const defaultChoice = () =>
                      opt().choices.find((choice) => choice.isDefault) ?? null;
                    const compactRow = () => opt().choices.length <= 6;
                    return (
                      <View class="gap-1">
                        <View class="flex-row items-center justify-between gap-2">
                          <Text class="text-[11px] font-medium text-muted-foreground">
                            {opt().label}
                          </Text>
                          <View class="flex-row items-center gap-2 min-w-0">
                            <If when={defaultChoice()}>
                              {(def) => (
                                <Text
                                  class="shrink-0 text-[10px] text-muted-foreground/80"
                                  testID={`model-picker-option-default-${opt().id}-${String(def().value)}`}
                                >
                                  {`Default: ${def().label}`}
                                </Text>
                              )}
                            </If>
                            <If when={opt().savedValueInvalid && opt().savedValueDisplay !== null}>
                              <Text
                                class="truncate text-[10px] text-amber-700 dark:text-amber-300"
                                testID={`model-picker-option-invalid-${opt().id}`}
                              >
                                {`Saved: ${opt().savedValueDisplay} (unsupported)`}
                              </Text>
                            </If>
                          </View>
                        </View>
                        <View
                          class="flex-row items-center gap-0.5 rounded-md bg-muted p-0.5 dark:bg-secondary"
                          classList={{
                            "flex-wrap": !compactRow(),
                          }}
                        >
                          <Each
                            of={opt().choices}
                            key={(choice) => `${scopeKey}:${opt().id}:${String(choice.value)}`}
                          >
                            {(choice) => (
                              <Button
                                variant="ghost"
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
                                class="h-6 min-w-0 justify-center rounded px-2 text-xs transition"
                                classList={{
                                  "flex-1": compactRow(),
                                  "shrink-0": !compactRow(),
                                  "bg-background text-foreground shadow-xs font-medium hover:bg-background":
                                    choice().selected,
                                  "text-muted-foreground hover:text-foreground hover:bg-background/40":
                                    !choice().selected,
                                }}
                              >
                                <View class="flex-row items-center justify-center gap-1 min-w-0">
                                  <Text
                                    class="truncate text-xs"
                                    classList={{
                                      "font-medium text-foreground": choice().selected,
                                      "text-muted-foreground": !choice().selected,
                                    }}
                                  >
                                    {choice().label}
                                  </Text>
                                  <If when={choice().isDefault && !choice().selected}>
                                    <View class="size-1 shrink-0 rounded-full bg-muted-foreground/50" />
                                  </If>
                                </View>
                              </Button>
                            )}
                          </Each>
                        </View>
                      </View>
                    );
                  }}
                </Each>

                <If when={booleanModelOptions().length > 0}>
                  <View class="flex-row flex-wrap items-center gap-x-4 gap-y-1.5">
                    <Each
                      of={booleanModelOptions()}
                      key={(opt) => `${optionsState().scopeKey}:bool:${opt.id}`}
                    >
                      {(opt) => {
                        const scopeKey = optionsState().scopeKey;
                        return (
                          <View class="gap-0.5">
                            <View class="h-6 flex-row items-center gap-2">
                              <Text class="text-[11px] font-medium text-muted-foreground">
                                {opt().label}
                              </Text>
                              <If when={opt().hasValidDefault}>
                                <Text
                                  class="text-[10px] text-muted-foreground/75"
                                  testID={`model-picker-option-default-${opt().id}`}
                                >
                                  {`(${opt().defaultValue === true || String(opt().defaultValue).toLowerCase() === "true" ? "On" : "Off"})`}
                                </Text>
                              </If>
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
                                class="truncate text-[10px] text-amber-700 dark:text-amber-300"
                                testID={`model-picker-option-invalid-${opt().id}`}
                              >
                                {`Saved: ${opt().savedValueDisplay} (unsupported)`}
                              </Text>
                            </If>
                          </View>
                        );
                      }}
                    </Each>
                  </View>
                </If>

                <If when={optionsState().options.length === 0 && optionsState().legacyEffort !== null}>
                  <View class="gap-1">
                    <View class="flex-row items-center justify-between gap-2">
                      <Text class="text-[11px] font-medium text-muted-foreground">
                        {optionsState().legacyEffort!.label}
                      </Text>
                      <If
                        when={
                          optionsState().legacyEffort!.savedValueInvalid &&
                          optionsState().legacyEffort!.savedValueDisplay !== null
                        }
                      >
                        <Text
                          class="truncate text-[10px] text-amber-700 dark:text-amber-300"
                          testID="model-picker-effort-invalid"
                        >
                          {`Saved: ${optionsState().legacyEffort!.savedValueDisplay} (unsupported)`}
                        </Text>
                      </If>
                    </View>
                    <ToggleGroup
                      axis="horizontal"
                      disabled={props.disabled === true || props.onSelectEffort === undefined}
                      class="flex-row items-center gap-0.5 rounded-md bg-muted p-0.5 dark:bg-secondary"
                      classList={{
                        "flex-wrap": optionsState().legacyEffort!.values.length > 6,
                      }}
                    >
                      <Each
                        of={optionsState().legacyEffort!.values}
                        key={(level) => `${optionsState().scopeKey}:legacy:${level}`}
                      >
                        {(level) => {
                          const scopeKey = optionsState().scopeKey;
                          const active = () =>
                            optionsState().legacyEffort?.currentValue === level();
                          const compactRow = () =>
                            (optionsState().legacyEffort?.values.length ?? 0) <= 6;
                          return (
                            <Toggle
                              pressed={active()}
                              disabled={props.disabled === true || props.onSelectEffort === undefined}
                              accessibilityLabel={thinkingLabel(level())}
                              onChange={() => handleLegacyEffortSelect(scopeKey, level())}
                              testID={`model-picker-effort-${level()}`}
                              class="h-6 min-w-0 cursor-pointer items-center justify-center rounded px-2 text-xs transition focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-50"
                              classList={{
                                "flex-1": compactRow(),
                                "shrink-0": !compactRow(),
                                "bg-background text-foreground shadow-xs font-medium hover:bg-background":
                                  active(),
                                "text-muted-foreground hover:text-foreground hover:bg-background/40":
                                  !active(),
                              }}
                            >
                              <Text
                                class="truncate text-xs"
                                classList={{
                                  "font-medium text-foreground": active(),
                                  "text-muted-foreground": !active(),
                                }}
                              >
                                {thinkingLabel(level())}
                              </Text>
                            </Toggle>
                          );
                        }}
                      </Each>
                    </ToggleGroup>
                  </View>
                </If>

                <If when={optionsState().savedUnknownOptions.length > 0}>
                  <View
                    class="flex-row flex-wrap items-center gap-x-2 gap-y-0.5"
                    testID="model-picker-saved-options"
                  >
                    <Text class="text-[10px] font-medium uppercase tracking-wide text-muted-foreground/80">
                      Saved:
                    </Text>
                    <Each of={optionsState().savedUnknownOptions} key={(entry) => entry.key}>
                      {(entry) => (
                        <Text class="truncate text-[11px] text-muted-foreground">
                          {`${entry().key}=${entry().display}`}
                        </Text>
                      )}
                    </Each>
                  </View>
                </If>

                <If when={optionsState().modelSwitchRequiresRestart}>
                  <Text
                    class="text-[11px] leading-snug text-muted-foreground"
                    testID="model-picker-model-switch-note"
                  >
                    Model change starts a new session
                  </Text>
                </If>

                <If when={showPermissionsSection()}>
                  <View class="flex-row items-center gap-2 pt-0.5">
                    <View class="shrink-0 flex-row items-center gap-1.5">
                      <UiIcon name="shield" class="size-3.5 shrink-0 tint-muted-foreground" />
                      <Text class="text-xs font-medium text-muted-foreground">Permissions</Text>
                    </View>
                    <CompactSelect
                      size="sm"
                      items={runtimeSelectItems()}
                      value={props.runtimeMode ?? "approval-required"}
                      disabled={props.disabled === true}
                      onValueChange={({ value }) => handleRuntimeModeChange(value)}
                      accessibilityLabel="Permissions"
                      testID="model-picker-permissions-trigger"
                      class="w-[176px] shrink-0"
                    />
                    <If when={optionsState().runtimeModeSwitchRequiresRestart}>
                      <Text
                        class="min-w-0 flex-1 truncate text-[11px] text-muted-foreground"
                        testID="model-picker-runtime-switch-note"
                      >
                        Starts new session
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

function FilterPill(props: {
  active: boolean;
  label: string;
  monogram?: string;
  icon?: "star";
  accessibilityLabel: string;
  onPress: () => void;
  testID?: string;
}) {
  return (
    <HoverButton
      variant="ghost"
      size="xs"
      accessibilityState={{ selected: props.active }}
      accessibilityLabel={props.accessibilityLabel}
      onPress={props.onPress}
      testID={props.testID}
      class="h-6 shrink-0 flex-row items-center gap-1 rounded-md border px-2 text-xs transition"
      classList={{
        "border-border/70 bg-background text-foreground shadow-xs font-medium hover:bg-background":
          props.active,
        "border-transparent text-muted-foreground hover:bg-accent/60 hover:text-foreground":
          !props.active,
      }}
    >
      <View class="flex-row items-center gap-1.5">
        <If when={props.icon === "star"}>
          <UiIcon
            name="star"
            class={
              props.active
                ? "size-3 shrink-0 tint-foreground"
                : "size-3 shrink-0 tint-muted-foreground"
            }
          />
        </If>
        <If when={props.monogram}>
          {(initial) => (
            <View
              class="size-3.5 shrink-0 items-center justify-center rounded-sm"
              classList={{
                "bg-muted": props.active,
                "bg-muted/80": !props.active,
              }}
            >
              <Text
                class="text-[9px] font-semibold leading-none"
                classList={{
                  "text-foreground": props.active,
                  "text-muted-foreground": !props.active,
                }}
              >
                {initial()}
              </Text>
            </View>
          )}
        </If>
        <Text
          class="text-xs leading-none"
          classList={{
            "font-medium text-foreground": props.active,
            "text-muted-foreground": !props.active,
          }}
        >
          {props.label}
        </Text>
      </View>
    </HoverButton>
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
      <HoverView
        role="button"
        onPress={props.onSelect}
        class="flex-1 min-w-0 h-full flex-row items-center gap-2 px-1 active:opacity-80"
      >
        <Text class="min-w-0 shrink truncate text-xs font-medium text-foreground">
          {props.entry().label}
        </Text>
        <If when={props.showProvider === true}>
          <Text class="shrink-0 text-[11px] text-muted-foreground/70">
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
          <UiIcon name="check" class="size-3.5 shrink-0 tint-primary" />
        </If>
      </HoverView>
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
