import type { Accessor } from "nsh";
import { computed, effect, Scroll, signal, Text, View } from "nsh";
import { Button, Dialog, Input, Select, Switch } from "nsh/base";

import type {
  ModelSelection,
  ProviderInstanceDescriptor,
  ProviderInstanceId,
  ProviderModelInfo,
  ProviderModelOption,
  ProviderOptionValue,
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

const MODEL_OPTION_LABELS: Readonly<Record<string, string>> = {
  agent: "Agent",
  effort: "Effort",
  reasoningEffort: "Effort",
  variant: "Reasoning",
  thinking: "Thinking",
  thought_level: "Thinking",
  serviceTier: "Service tier",
  fastMode: "Fast mode",
  contextWindow: "Context window",
};

const EFFORT_OPTION_IDS = new Set(["thinking", "reasoningEffort", "thought_level"]);

function optionDisplayLabel(id: string): string {
  const known = MODEL_OPTION_LABELS[id];
  if (known !== undefined) return known;
  return id
    .replace(/_/g, " ")
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .replace(/^./, (ch) => ch.toUpperCase());
}

function isBooleanModelOption(option: ProviderModelOption): boolean {
  if (option.values.length === 0) return false;
  if (option.values.every((value) => typeof value === "boolean")) return true;
  if (option.values.length === 2) {
    const normalized = option.values
      .map((value) => (typeof value === "string" ? value.toLowerCase() : String(value)))
      .sort();
    return normalized[0] === "false" && normalized[1] === "true";
  }
  return false;
}

function toBooleanValue(value: unknown): boolean {
  if (typeof value === "boolean") return value;
  if (typeof value === "string") return value.toLowerCase() === "true";
  return Boolean(value);
}

function booleanTargetValue(option: ProviderModelOption, next: boolean): ProviderOptionValue {
  const match = option.values.find((value) => toBooleanValue(value) === next);
  if (match !== undefined) return match;
  if (option.values.every((value) => typeof value === "string")) {
    return next ? "true" : "false";
  }
  return next;
}

function formatOptionChoiceLabel(optionId: string, value: ProviderOptionValue): string {
  if (typeof value === "boolean") return value ? "On" : "Off";
  if (EFFORT_OPTION_IDS.has(optionId) || optionId === "effort" || optionId === "variant") {
    return thinkingLabel(value);
  }
  if (/^[a-z][a-z0-9_-]*$/.test(value)) {
    return value.replace(/[-_]/g, " ").replace(/^./, (ch) => ch.toUpperCase());
  }
  return value;
}

function formatSavedOptionValue(value: unknown): string {
  if (typeof value === "boolean") return value ? "true" : "false";
  if (typeof value === "string") return value;
  try {
    return JSON.stringify(value) ?? String(value);
  } catch {
    return String(value);
  }
}

function sameOptionValue(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (typeof a === "boolean" && typeof b === "string") {
    return String(a) === b.toLowerCase();
  }
  if (typeof a === "string" && typeof b === "boolean") {
    return a.toLowerCase() === String(b);
  }
  return false;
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
          (model.id === "default" || model.id === "antigravity-default"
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
        const label =
          sel.model === "default" || sel.model === "antigravity-default"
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
    if (sel.model === "default" || sel.model === "antigravity-default") {
      return `${activeProviderLabel() ?? sel.instanceId} default`;
    }
    return sel.model;
  });

  const hasAuthoritativeModelOptions = computed(
    () => activeModelInfo()?.options !== undefined,
  );

  const effectiveModelOptions = computed<readonly ProviderModelOption[]>(() => {
    if (hasAuthoritativeModelOptions()) {
      return activeModelInfo()?.options ?? [];
    }
    return props.modelOptions ?? [];
  });

  const effectiveSelectedOptions = computed<Readonly<Record<string, unknown>>>(() => {
    if (props.selectedOptions !== undefined) return props.selectedOptions;
    const map: Record<string, unknown> = {};
    for (const entry of props.selection?.options ?? []) {
      map[entry.id] = entry.value;
    }
    return map;
  });

  const hasDynamicOptions = computed(() => effectiveModelOptions().length > 0);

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

  const effortSuffix = computed(() => {
    if (hasDynamicOptions()) {
      const opts = effectiveModelOptions();
      const primary = opts.find((opt) => EFFORT_OPTION_IDS.has(opt.id));
      if (primary !== undefined && !isBooleanModelOption(primary)) {
        const selected = effectiveSelectedOptions()[primary.id];
        const raw =
          selected !== undefined ? selected : (primary.default ?? primary.values[0]);
        if (typeof raw === "string" && raw !== "") return thinkingLabel(raw);
      }
    }
    if (hasAuthoritativeModelOptions()) return null;
    const val = props.effortValue;
    if (val === undefined || val === "") return null;
    return thinkingLabel(val);
  });

  const savedUnknownOptions = computed(() => {
    const selected = effectiveSelectedOptions();
    const known = new Set(
      hasDynamicOptions()
        ? effectiveModelOptions().map((opt) => opt.id)
        : !hasAuthoritativeModelOptions() && props.effortOptionId !== undefined
          ? [props.effortOptionId]
          : [],
    );
    const entries: Array<{ key: string; display: string }> = [];
    for (const [key, value] of Object.entries(selected)) {
      if (value === undefined || value === null || known.has(key)) continue;
      entries.push({ key, display: formatSavedOptionValue(value) });
    }
    return entries;
  });

  const effortOptions = computed(() => {
    if (hasAuthoritativeModelOptions()) return [];
    const vals = props.effortValues ?? [];
    const current = props.effortValue;
    if (current !== undefined && current !== "" && !vals.includes(current)) {
      return [current, ...vals];
    }
    return vals;
  });

  const showEffortColumn = computed(
    () =>
      hasDynamicOptions() ||
      effortOptions().length > 0 ||
      savedUnknownOptions().length > 0 ||
      (props.allowedRuntimeModes !== undefined && props.allowedRuntimeModes.length > 0),
  );

  const optionCurrentValue = (option: ProviderModelOption): unknown => {
    const selected = effectiveSelectedOptions()[option.id];
    if (selected !== undefined) return selected;
    if (option.default !== undefined) return option.default;
    return option.values[0];
  };

  const optionDisplayValues = (option: ProviderModelOption): ProviderOptionValue[] => {
    const current = effectiveSelectedOptions()[option.id];
    if (
      (typeof current === "string" || typeof current === "boolean") &&
      !option.values.some((val) => sameOptionValue(val, current))
    ) {
      return [current, ...option.values];
    }
    return option.values;
  };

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
    if (isOpen && !wasOpen && envId !== null) {
      void props.registry.refreshModelCatalog(envId).catch(() => undefined);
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
    props.onSelect(entry.instanceId, entry.modelId);
    closePicker();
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
    if (value === null || props.onSelectRuntimeMode === undefined) return;
    const mode = RUNTIME_MODES.find((entry) => entry === value);
    if (mode !== undefined) {
      props.onSelectRuntimeMode(mode);
    }
  };

  return (
    <>
      <Button
        disabled={props.disabled}
        accessibilityLabel="Model"
        onPress={() => open.set(true)}
        testID={props.testID ?? "model-picker-trigger"}
        class="h-7 flex-row items-center gap-1.5 rounded-full bg-transparent px-2 text-xs text-muted-foreground transition hover:bg-accent/70 hover:text-foreground active:opacity-80 disabled:opacity-40"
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
        animation="fade"
        role="dialog"
        accessibilityLabel="Select model"
        onOpenChange={({ open: nextOpen }) => {
          if (!nextOpen) closePicker();
          else open.set(true);
        }}
        backdropClass="bg-black/40"
        testID="model-picker-dialog"
        class="m-auto w-full max-w-3xl overflow-hidden rounded-xl border border-border/80 bg-popover text-popover-foreground shadow-xl"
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
                <View class="my-0.5 w-6 border-b border-border/60" />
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
            <View class="shrink-0 flex-row items-center gap-2 border-b border-border/60 px-3 py-2">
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
                class="flex-1 min-w-0 bg-transparent text-sm text-foreground placeholder:text-muted-foreground focus:outline-none"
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
                <Text class="text-xs text-muted-foreground">
                  {activeCatalogStatus().refreshing
                    ? "Refreshing models…"
                    : "Loading models…"}
                </Text>
              </View>
            </If>

            <If when={catalogErrorText()}>
              {(message) => (
                <View
                  class="shrink-0 flex-row items-center gap-2 border-b border-red-500/30 bg-red-500/10 px-3 py-1.5"
                  testID="model-picker-error"
                >
                  <UiIcon
                    name="alertCircle"
                    class="size-3.5 shrink-0 tint-red-600 dark:tint-red-400"
                  />
                  <Text class="min-w-0 flex-1 truncate text-xs text-red-700 dark:text-red-300">
                    {`Failed to load models: ${message()}`}
                  </Text>
                  <Button
                    disabled={environmentId() === null || catalogLoading()}
                    onPress={triggerCatalogRefresh}
                    testID="model-picker-retry"
                    class="h-6 shrink-0 rounded-md border border-red-500/40 bg-background/80 px-2 text-xs font-medium text-red-700 transition hover:bg-red-500/15 active:opacity-80 disabled:opacity-40 dark:text-red-300"
                  >
                    <Text class="text-xs font-medium">Retry</Text>
                  </Button>
                </View>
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
                <View class="items-center gap-2 px-4 py-12">
                  <Text class="text-sm font-medium text-foreground">
                    {providerFilter() === "favorites" && !searching()
                      ? "No favorite models"
                      : catalogLoading()
                        ? "Loading models…"
                        : catalogErrorText() !== null
                          ? "Could not load models"
                          : "No matching models"}
                  </Text>
                  <Text class="text-xs text-muted-foreground">
                    {providerFilter() === "favorites" && !searching()
                      ? "Click the star next to a model to pin it here."
                      : catalogLoading()
                        ? "Fetching the latest model catalog from the server."
                        : catalogErrorText() !== null
                          ? catalogErrorText() ?? "Check the provider and try again."
                          : "Try another search term or switch providers."}
                  </Text>
                  <If when={catalogErrorText() !== null && !catalogLoading()}>
                    <Button
                      onPress={triggerCatalogRefresh}
                      testID="model-picker-empty-retry"
                      class="mt-1 h-7 rounded-md border border-border bg-background px-3 text-xs font-medium text-foreground transition hover:bg-accent/70 active:opacity-80"
                    >
                      <Text class="text-xs font-medium">Retry</Text>
                    </Button>
                  </If>
                </View>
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
              style={{ width: 176 }}
              class="shrink-0 flex-col justify-between gap-2 border-l border-border/60 bg-muted/20 p-2.5"
              testID="model-picker-effort-column"
            >
              <View class="flex-1 min-h-0 gap-1.5">
                <If when={hasDynamicOptions()}>
                  <Scroll class="flex-1 min-h-0" contentClass="gap-2.5">
                    <Each of={effectiveModelOptions()} key={(opt) => opt.id}>
                      {(opt) => (
                        <View class="gap-1">
                          <If when={isBooleanModelOption(opt())}>
                            <View class="h-7 flex-row items-center justify-between gap-2 px-1">
                              <Text class="min-w-0 flex-1 truncate text-xs font-medium text-muted-foreground">
                                {optionDisplayLabel(opt().id)}
                              </Text>
                              <Switch
                                checked={toBooleanValue(optionCurrentValue(opt()))}
                                disabled={props.onChangeModelOption === undefined}
                                onChange={({ checked }) =>
                                  props.onChangeModelOption?.(
                                    opt().id,
                                    booleanTargetValue(opt(), checked),
                                  )
                                }
                                accessibilityLabel={optionDisplayLabel(opt().id)}
                                testID={`model-picker-option-${opt().id}`}
                                trackClass="h-4 w-7 rounded-full border border-border bg-muted transition-colors checked:border-primary checked:bg-primary"
                                thumbClass="size-3 rounded-full bg-background shadow-sm translate-x-0.5 checked:translate-x-3 transition-transform"
                              />
                            </View>
                          </If>
                          <If when={!isBooleanModelOption(opt())}>
                            <View class="gap-1 px-1">
                              <Text class="text-xs font-medium text-muted-foreground">
                                {optionDisplayLabel(opt().id)}
                              </Text>
                              <View class="flex-row flex-wrap gap-1">
                                <Each
                                  of={optionDisplayValues(opt())}
                                  key={(val) => `${opt().id}:${String(val)}`}
                                >
                                  {(val) => (
                                    <Button
                                      selected={sameOptionValue(optionCurrentValue(opt()), val())}
                                      disabled={props.onChangeModelOption === undefined}
                                      onPress={() =>
                                        props.onChangeModelOption?.(opt().id, val())
                                      }
                                      testID={`model-picker-option-${opt().id}-${String(val())}`}
                                      class="h-6 flex-row items-center gap-1 rounded-md border px-2 text-xs transition hover:bg-accent/70 active:opacity-80 disabled:opacity-40"
                                      classList={{
                                        "border-primary/50 bg-accent text-foreground font-medium":
                                          sameOptionValue(optionCurrentValue(opt()), val()),
                                        "border-border/60 bg-background/60 text-muted-foreground hover:text-foreground":
                                          !sameOptionValue(optionCurrentValue(opt()), val()),
                                      }}
                                    >
                                      <Text class="text-xs">
                                        {formatOptionChoiceLabel(opt().id, val())}
                                      </Text>
                                    </Button>
                                  )}
                                </Each>
                              </View>
                            </View>
                          </If>
                        </View>
                      )}
                    </Each>
                  </Scroll>
                </If>
                <If when={!hasDynamicOptions()}>
                  <Text class="px-2 pt-0.5 text-xs font-medium text-muted-foreground">
                    {props.effortOptionId === "reasoningEffort" ? "Effort" : "Thinking"}
                  </Text>
                  <If when={effortOptions().length === 0}>
                    <Text class="px-2 py-1 text-xs text-muted-foreground">
                      No effort levels
                    </Text>
                  </If>
                  <If when={effortOptions().length > 0}>
                    <Scroll class="flex-1 min-h-0" contentClass="gap-0.5">
                      <Each of={effortOptions()} key={(level) => level}>
                        {(level) => (
                          <Button
                            selected={props.effortValue === level()}
                            disabled={props.onSelectEffort === undefined}
                            onPress={() => props.onSelectEffort?.(level())}
                            testID={`model-picker-effort-${level()}`}
                            class="h-8 w-full flex-row items-center justify-between rounded-md px-2.5 text-xs transition hover:bg-accent/70 active:opacity-80 disabled:opacity-40"
                            classList={{
                              "bg-accent text-foreground font-medium":
                                props.effortValue === level(),
                              "text-muted-foreground hover:text-foreground":
                                props.effortValue !== level(),
                            }}
                          >
                            <View class="flex-1 min-w-0 flex-row items-center justify-between gap-2">
                              <Text class="truncate text-xs">
                                {thinkingLabel(level())}
                              </Text>
                              <If when={props.effortValue === level()}>
                                <UiIcon name="check" class="size-3.5 shrink-0 tint-foreground" />
                              </If>
                            </View>
                          </Button>
                        )}
                      </Each>
                    </Scroll>
                  </If>
                </If>
                <If when={savedUnknownOptions().length > 0}>
                  <View
                    class="shrink-0 gap-0.5 border-t border-border/50 px-1 pt-1.5"
                    testID="model-picker-saved-options"
                  >
                    <Each of={savedUnknownOptions()} key={(entry) => entry.key}>
                      {(entry) => (
                        <Text class="truncate text-[11px] text-muted-foreground">
                          {`Saved: ${entry().key}=${entry().display}`}
                        </Text>
                      )}
                    </Each>
                  </View>
                </If>
              </View>

              <If
                when={
                  props.allowedRuntimeModes !== undefined &&
                  props.allowedRuntimeModes.length > 0
                }
              >
                <View class="shrink-0 gap-1.5 border-t border-border/60 pt-2">
                  <View class="flex-row items-center gap-1 px-1">
                    <UiIcon name="shield" class="size-3 shrink-0 tint-muted-foreground" />
                    <Text class="text-xs font-medium text-muted-foreground">Permissions</Text>
                  </View>
                  <Select
                    items={runtimeSelectItems()}
                    value={props.runtimeMode ?? "approval-required"}
                    onChange={({ value }) => handleRuntimeModeChange(value)}
                    accessibilityLabel="Permissions"
                    trigger={
                      <View
                        testID="model-picker-permissions-trigger"
                        class="h-7 w-full flex-row items-center justify-between gap-1 rounded-md border border-border/70 bg-background/70 px-2 text-xs text-foreground hover:bg-accent/70"
                      >
                        <Text class="min-w-0 flex-1 truncate text-xs font-medium">
                          {runtimeModeLabel(props.runtimeMode ?? "approval-required")}
                        </Text>
                        <UiIcon
                          name="chevronUp"
                          class="size-3 shrink-0 tint-muted-foreground"
                        />
                      </View>
                    }
                    popupClass="rounded-lg border border-border/80 bg-popover p-1 text-popover-foreground shadow-md"
                    itemClass="rounded-md px-2 py-1.5 text-xs focus:bg-accent focus:text-accent-foreground disabled:opacity-50"
                  />
                </View>
              </If>
            </View>
          </If>
        </View>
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
        selected={props.active}
        accessibilityLabel={props.accessibilityLabel}
        onPress={props.onPress}
        testID={props.testID}
        class="size-8 items-center justify-center rounded-lg transition active:opacity-80"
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
      class="h-8 flex-row items-center gap-1 rounded-lg px-1.5 transition"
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
          <Text class="shrink-0 rounded border border-border/70 bg-muted/60 px-1 py-0.5 text-[10px] font-medium text-muted-foreground">
            Unavailable
          </Text>
        </If>
        <View class="flex-1" />
        <If when={props.entry().contextLabel}>
          {(ctx) => (
            <Text class="shrink-0 rounded bg-muted/70 px-1.5 py-0.5 text-xs font-mono text-muted-foreground">
              {ctx()}
            </Text>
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
