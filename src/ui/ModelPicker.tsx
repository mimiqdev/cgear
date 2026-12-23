import type { Accessor } from "nsh";
import { computed, effect, Scroll, signal, Text, View } from "nsh";
import { Button, Dialog, Input } from "nsh/base";

import type { ModelSelection, ProviderInstanceId } from "../contracts";
import type { ClientRegistry } from "../runtime";
import { UiIcon, UiIconButton } from "./icons";
import { modelLabelForSelection, modelsForInstance } from "./logic";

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

  const providerOnlyFilters = computed(() =>
    providerFilters().filter((tab) => tab.id !== "all"),
  );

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
        class="h-7 flex-row items-center gap-1 rounded-md px-2 text-xs text-muted-foreground transition hover:bg-accent/80 hover:text-foreground active:opacity-80 disabled:opacity-40"
        style={{ maxWidth: 240 }}
      >
        <View class="flex-row items-center gap-1 min-w-0">
          <If when={activeProviderLabel()}>
            {(providerName) => (
              <Text class="shrink-0 text-xs text-muted-foreground/80">
                {providerName()}
              </Text>
            )}
          </If>
          <If when={activeProviderLabel() !== null}>
            <Text class="shrink-0 text-xs text-muted-foreground/45">/</Text>
          </If>
          <Text class="min-w-0 truncate text-xs font-medium text-foreground">
            {triggerLabel()}
          </Text>
          <UiIcon name="chevronDown" class="size-3 shrink-0 tint-muted-foreground" />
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
        class="m-auto w-full max-w-2xl overflow-hidden rounded-xl border border-border/80 bg-popover text-popover-foreground shadow-xl"
      >
        <View style={{ height: 480 }} class="flex-row">
          <View
            style={{ width: 164 }}
            class="shrink-0 border-r border-border/60 bg-muted/30 p-2 gap-1"
          >
            <Scroll class="flex-1 min-h-0" contentClass="gap-1">
              <ProviderSidebarRow
                label="All"
                count={catalog().length}
                selected={providerFilter() === "all"}
                onPress={() => providerFilter.set("all")}
                testID="model-picker-filter-all"
              />
              <If when={providerOnlyFilters().length > 0}>
                <View class="my-1 border-b border-border/60" />
              </If>
              <Each of={providerOnlyFilters()} key={(tab) => tab.id}>
                {(tab) => (
                  <ProviderSidebarRow
                    label={tab().label}
                    count={tab().count}
                    selected={providerFilter() === tab().id}
                    onPress={() => providerFilter.set(tab().id)}
                    testID={`model-picker-filter-${tab().id}`}
                  />
                )}
              </Each>
            </Scroll>
          </View>

          <View class="flex-1 min-w-0 min-h-0">
            <View class="shrink-0 flex-row items-center gap-2 border-b border-border/60 px-3 py-2">
              <UiIcon name="search" class="size-3.5 shrink-0 tint-muted-foreground" />
              <Input
                value={query()}
                onChange={({ value }) => query.set(value)}
                onSubmit={submitSearch}
                placeholder="Search models…"
                autoFocus
                autoCapitalize="none"
                autoCorrect={false}
                submitBehavior="submit"
                testID="model-picker-search"
                class="flex-1 min-w-0 bg-transparent text-sm text-foreground placeholder:text-muted-foreground focus:outline-none"
              />
              <UiIconButton
                icon="x"
                size="xs"
                accessibilityLabel="Close model picker"
                onPress={closePicker}
                testID="model-picker-close"
              />
            </View>

            <Scroll class="flex-1 min-h-0" contentClass="p-1.5 gap-0.5">
              <If when={recentEntries().length > 0}>
                <Text class="px-2.5 pb-0.5 pt-1 text-xs font-medium text-muted-foreground">
                  Recent
                </Text>
                <Each of={recentEntries()} key={(entry) => `recent:${entry.key}`}>
                  {(entry) => (
                    <ModelListRow
                      entry={entry}
                      active={isSelected(entry())}
                      showProvider={providerFilter() === "all"}
                      onSelect={() => selectEntry(entry())}
                      testID={`model-picker-recent-${entry().instanceId}-${entry().modelId}`}
                    />
                  )}
                </Each>
                <Text class="px-2.5 pb-0.5 pt-2 text-xs font-medium text-muted-foreground">
                  Models
                </Text>
              </If>

              <If when={filteredEntries().length === 0}>
                <View class="items-center gap-1 px-4 py-12">
                  <Text class="text-sm font-medium text-foreground">No matching models</Text>
                  <Text class="text-xs text-muted-foreground">
                    Try another search term or switch providers.
                  </Text>
                </View>
              </If>

              <Each of={filteredEntries()} key={(entry) => entry.key}>
                {(entry) => (
                  <ModelListRow
                    entry={entry}
                    active={isSelected(entry())}
                    showProvider={providerFilter() === "all"}
                    onSelect={() => selectEntry(entry())}
                  />
                )}
              </Each>
            </Scroll>
          </View>
        </View>
      </Dialog>
    </>
  );
}

function ProviderSidebarRow(props: {
  label: string;
  count: number;
  selected: boolean;
  onPress: () => void;
  testID?: string;
}) {
  return (
    <Button
      selected={props.selected}
      onPress={props.onPress}
      testID={props.testID}
      class="h-8 w-full flex-row items-center rounded-md px-2 text-xs transition active:opacity-80"
      classList={{
        "bg-background text-foreground shadow-sm": props.selected,
        "text-muted-foreground hover:bg-accent/60 hover:text-foreground": !props.selected,
      }}
    >
      <View class="flex-1 min-w-0 flex-row items-center justify-between gap-2">
        <Text class="min-w-0 flex-1 truncate text-xs font-medium">{props.label}</Text>
        <Text class="shrink-0 text-xs font-mono text-muted-foreground">
          {String(props.count)}
        </Text>
      </View>
    </Button>
  );
}

function ModelListRow(props: {
  entry: Accessor<ModelCatalogEntry>;
  active: boolean;
  showProvider?: boolean;
  onSelect: () => void;
  testID?: string;
}) {
  return (
    <View
      role="button"
      onPress={props.onSelect}
      testID={props.testID}
      class="h-9 flex-row items-center gap-2 rounded-lg px-2.5 transition active:opacity-80"
      classList={{
        "bg-accent/70": props.active,
        "hover:bg-accent/70": !props.active,
      }}
    >
      <Text class="min-w-0 shrink truncate text-xs font-medium text-foreground">
        {props.entry().label}
      </Text>
      <If when={props.entry().modelId !== props.entry().label}>
        <Text class="min-w-0 shrink truncate text-xs font-mono text-muted-foreground/75">
          {props.entry().modelId}
        </Text>
      </If>
      <View class="flex-1" />
      <If when={props.showProvider === true}>
        <Text class="shrink-0 text-xs text-muted-foreground/70">
          {props.entry().providerName}
        </Text>
      </If>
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
  );
}
