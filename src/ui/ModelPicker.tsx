import type { Accessor } from "nsh";
import { computed, effect, Image, Scroll, signal, Text, View } from "nsh";
import { Button, Dialog, Input } from "nsh/base";

import type { ModelSelection, ProviderInstanceId } from "../contracts";
import type { ClientRegistry } from "../runtime";
import { modelLabelForSelection, modelsForInstance } from "./logic";
import { UiBadge, UiButton } from "./primitives";

const CHEVRON_DOWN_ICON =
  "data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 24 24' fill='none' stroke='black' stroke-width='2' stroke-linecap='round' stroke-linejoin='round'%3E%3Cpath d='m6 9 6 6 6-6'/%3E%3C/svg%3E";

export interface ModelPickerProps {
  registry: ClientRegistry;
  selection: ModelSelection | null;
  onSelect: (instanceId: ProviderInstanceId, modelId: string) => void;
  disabled?: boolean;
  testID?: string;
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
  searchText: string;
}

interface ProviderFilterOption {
  id: string;
  label: string;
  count: number;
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

function entryKey(instanceId: ProviderInstanceId, modelId: string): string {
  return `${instanceId}\u0000${modelId}`;
}

export function ModelPicker(props: ModelPickerProps) {
  const open = signal(false);
  const query = signal("");
  const providerFilter = signal<string>("all");

  const store = computed(() => props.registry.activeStore());
  const environmentId = computed(() => props.registry.activeEnvironmentId());
  const providers = computed(() => store()?.providers() ?? []);

  const catalog = computed<ModelCatalogEntry[]>(() => {
    const currentStore = store();
    const list: ModelCatalogEntry[] = [];
    const seen = new Set<string>();

    for (const provider of providers()) {
      const models = modelsForInstance(currentStore, provider.instanceId);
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

    const tabs: ProviderFilterOption[] = [{ id: "all", label: "All", count: entries.length }];
    const added = new Set<string>();
    for (const provider of providers()) {
      const count = counts.get(provider.instanceId) ?? 0;
      tabs.push({ id: provider.instanceId, label: provider.displayName, count });
      added.add(provider.instanceId);
    }
    for (const [instanceId, count] of counts) {
      if (added.has(instanceId)) continue;
      tabs.push({ id: instanceId, label: instanceId, count });
    }
    return tabs;
  });

  const filteredEntries = computed<ModelCatalogEntry[]>(() => {
    const activeFilter = providerFilter();
    const tokens = query()
      .trim()
      .toLowerCase()
      .split(/\s+/)
      .filter((part) => part !== "");

    return catalog().filter((entry) => {
      if (activeFilter !== "all" && entry.instanceId !== activeFilter) return false;
      if (tokens.length === 0) return true;
      return tokens.every((token) => entry.searchText.includes(token));
    });
  });

  const recentEntries = computed<ModelCatalogEntry[]>(() => {
    if (query().trim() !== "") return [];
    const envId = environmentId();
    if (envId === null) return [];
    const filter = providerFilter();
    const lookup = catalogByKey();
    const recent = props.registry.getRecentModels(envId);
    const resolved: ModelCatalogEntry[] = [];
    for (const item of recent) {
      if (filter !== "all" && item.instanceId !== filter) continue;
      const found = lookup.get(entryKey(item.instanceId, item.model));
      if (found !== undefined) {
        resolved.push(found);
      } else {
        const provider = providers().find((p) => p.instanceId === item.instanceId);
        resolved.push({
          key: entryKey(item.instanceId, item.model),
          instanceId: item.instanceId,
          providerName: provider?.displayName ?? item.instanceId,
          driver: provider?.driver ?? item.instanceId,
          modelId: item.model,
          label: item.model,
          description: null,
          contextLabel: null,
          searchText: `${item.model} ${item.instanceId}`.toLowerCase(),
        });
      }
    }
    return resolved;
  });

  const activeProviderLabel = computed(() => {
    const sel = props.selection;
    if (sel === null) return null;
    const matched = providers().find((p) => p.instanceId === sel.instanceId);
    return matched?.displayName ?? sel.instanceId;
  });

  const triggerLabel = computed(() => modelLabelForSelection(store(), props.selection));

  const isSelected = (entry: ModelCatalogEntry): boolean => {
    const sel = props.selection;
    return sel !== null && sel.instanceId === entry.instanceId && sel.model === entry.modelId;
  };

  effect(() => {
    const activeFilter = providerFilter();
    if (activeFilter !== "all" && !providerFilters().some((tab) => tab.id === activeFilter)) {
      providerFilter.set("all");
    }
  });

  const closePicker = () => {
    open.set(false);
    query.set("");
  };

  const selectEntry = (entry: ModelCatalogEntry) => {
    props.onSelect(entry.instanceId, entry.modelId);
    closePicker();
  };

  const submitSearch = () => {
    const first = filteredEntries()[0];
    if (first !== undefined) {
      selectEntry(first);
    }
  };

  return (
    <>
      <Button
        disabled={props.disabled}
        accessibilityLabel="Model"
        onPress={() => open.set(true)}
        testID={props.testID ?? "model-picker-trigger"}
        class="h-7 flex-row items-center gap-1.5 rounded-full border border-border/80 bg-card px-2.5 text-xs text-foreground shadow-sm transition hover:border-border hover:bg-accent active:opacity-80 disabled:opacity-40"
        style={{ maxWidth: 260 }}
      >
        <View class="flex-row items-center gap-1.5 min-w-0">
          <If when={activeProviderLabel()}>
            {(providerName) => (
              <Text class="shrink-0 text-xs font-medium text-muted-foreground">
                {providerName()}
              </Text>
            )}
          </If>
          <If when={activeProviderLabel() !== null}>
            <Text class="shrink-0 text-xs text-muted-foreground/60">/</Text>
          </If>
          <Text class="min-w-0 truncate text-xs font-medium text-foreground">
            {triggerLabel()}
          </Text>
          <Image src={CHEVRON_DOWN_ICON} class="size-3.5 shrink-0 tint-muted-foreground" />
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
        class="m-auto w-full max-w-2xl rounded-xl border border-border bg-card text-card-foreground shadow-xl"
      >
        <View class="gap-3 p-4" style={{ maxHeight: 560 }}>
          <View class="flex-row items-center gap-2">
            <Text class="text-sm font-semibold text-foreground">Select model</Text>
            <UiBadge label={`${filteredEntries().length} of ${catalog().length}`} tone="neutral" mono />
            <View class="flex-1" />
            <UiButton
              size="xs"
              variant="ghost"
              label="Close"
              accessibilityLabel="Close model picker"
              onPress={closePicker}
              testID="model-picker-close"
            />
          </View>

          <Input
            value={query()}
            onChange={({ value }) => query.set(value)}
            onSubmit={submitSearch}
            placeholder="Search by label, model ID, description, or provider…"
            autoFocus
            autoCapitalize="none"
            autoCorrect={false}
            submitBehavior="submit"
            testID="model-picker-search"
            class="w-full rounded-lg border border-input bg-background px-3 py-2 text-sm text-foreground placeholder:text-muted-foreground focus:border-ring focus:ring-2 focus:ring-ring"
          />

          <View class="flex-row flex-wrap items-center gap-1.5">
            <Each of={providerFilters()} key={(tab) => tab.id}>
              {(tab) => (
                <Button
                  selected={providerFilter() === tab().id}
                  onPress={() => providerFilter.set(tab().id)}
                  testID={`model-picker-filter-${tab().id}`}
                  class="flex-row items-center gap-1 rounded-full border px-2.5 py-1 transition active:opacity-80"
                  classList={{
                    "border-primary/40 bg-primary text-primary-foreground":
                      providerFilter() === tab().id,
                    "border-border/80 bg-muted/40 text-foreground hover:bg-accent":
                      providerFilter() !== tab().id,
                  }}
                >
                  <Text class="text-xs font-medium">{tab().label}</Text>
                  <Text
                    class="text-xs font-mono"
                    classList={{
                      "text-primary-foreground/80": providerFilter() === tab().id,
                      "text-muted-foreground": providerFilter() !== tab().id,
                    }}
                  >
                    {String(tab().count)}
                  </Text>
                </Button>
              )}
            </Each>
          </View>

          <Scroll class="flex-1 min-h-0" contentClass="gap-3 pr-1" style={{ maxHeight: 380 }}>
            <If when={recentEntries().length > 0}>
              <View class="gap-1">
                <Text class="px-1 text-xs font-medium text-muted-foreground">Recent</Text>
                <View class="gap-1">
                  <Each of={recentEntries()} key={(entry) => `recent:${entry.key}`}>
                    {(entry) => (
                      <ModelPickerRow
                        entry={entry}
                        active={isSelected(entry())}
                        onSelect={() => selectEntry(entry())}
                        testID={`model-picker-recent-${entry().instanceId}-${entry().modelId}`}
                      />
                    )}
                  </Each>
                </View>
              </View>
            </If>

            <View class="gap-1">
              <If when={recentEntries().length > 0}>
                <Text class="px-1 text-xs font-medium text-muted-foreground">All models</Text>
              </If>
              <If when={filteredEntries().length === 0}>
                <View class="items-center gap-1 rounded-lg border border-dashed border-border px-4 py-8">
                  <Text class="text-sm font-medium text-foreground">No matching models</Text>
                  <Text class="text-xs text-muted-foreground">
                    Try clearing the search query or switching the provider filter.
                  </Text>
                </View>
              </If>
              <View class="gap-1">
                <Each of={filteredEntries()} key={(entry) => entry.key}>
                  {(entry) => (
                    <ModelPickerRow
                      entry={entry}
                      active={isSelected(entry())}
                      onSelect={() => selectEntry(entry())}
                    />
                  )}
                </Each>
              </View>
            </View>
          </Scroll>
        </View>
      </Dialog>
    </>
  );
}

function ModelPickerRow(props: {
  entry: Accessor<ModelCatalogEntry>;
  active: boolean;
  onSelect: () => void;
  testID?: string;
}) {
  return (
    <View
      role="button"
      onPress={props.onSelect}
      testID={props.testID}
      class="gap-0.5 rounded-lg border px-2.5 py-2 transition active:opacity-80"
      classList={{
        "border-primary/40 bg-primary/10": props.active,
        "border-border/60 bg-background/60 hover:border-border hover:bg-accent/60": !props.active,
      }}
    >
      <View class="flex-row items-center gap-2">
        <Text class="flex-1 min-w-0 truncate text-xs font-semibold text-foreground">
          {props.entry().label}
        </Text>
        <If when={props.active}>
          <UiBadge label="Active" tone="accent" />
        </If>
        <If when={props.entry().contextLabel}>
          {(ctx) => <UiBadge label={`${ctx()} ctx`} tone="neutral" mono />}
        </If>
        <UiBadge label={props.entry().providerName} tone="neutral" />
      </View>
      <Text class="truncate text-xs font-mono text-muted-foreground">{props.entry().modelId}</Text>
      <If when={props.entry().description}>
        {(desc) => (
          <Text class="truncate text-xs text-muted-foreground">{desc()}</Text>
        )}
      </If>
    </View>
  );
}
