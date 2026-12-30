import type { InputRef, ViewRef } from "nsh";
import { Scroll, Text, View } from "nsh";
import { Button as BaseButton, Input as BaseInput } from "nsh/base";
import { Separator, Tabs, TabsList } from "nsh-shadcn";

import { HoverBaseButton, HoverTabsTrigger, UiIcon, UiIconButton } from "../icons";
import {
  SETTINGS_SECTION_GROUPS,
  SETTINGS_SECTION_LABELS,
  nextSearchResultIndex,
  settingsScopeBadgeLabel,
  type SettingsSearchItem,
  type SettingsSearchResult,
  type SettingsSection,
  type SettingsTargetId,
} from "../settingsSearch";
import { settingsNavMeta } from "./navMeta";

export interface SettingsSidebarNavProps {
  section: SettingsSection;
  onSelectSection: (section: SettingsSection) => void;
  searchQuery: string;
  onSearchQueryChange: (query: string) => void;
  onClearSearch: (refocus: boolean) => void;
  searchResults: readonly SettingsSearchResult[];
  activeResultIndex: number;
  onActiveResultIndexChange: (index: number) => void;
  onJumpToResult: (item: SettingsSearchItem) => void;
  onSearchInputRef: (el: InputRef | undefined) => void;
  onResultRef: (id: SettingsTargetId, el: ViewRef | null) => void;
  navBadgeFor: (id: SettingsSection) => string | null;
  footerHostLabel: string | null;
  fullWidth?: boolean;
}

export function SettingsSidebarNav(props: SettingsSidebarNavProps) {
  const isSearching = () => props.searchQuery.trim() !== "";
  let searchInputEl: InputRef | undefined;
  const resultRefs = new Map<SettingsTargetId, ViewRef>();

  return (
    <View
      testID="settings-sidebar-nav"
      class={`shrink-0 flex-col bg-sidebar ${props.fullWidth ? "flex-1 min-w-0" : "border-r border-sidebar-border/60"}`}
      style={props.fullWidth ? undefined : { width: 240 }}
    >
      <View class="gap-3 p-3 pb-2">
        <View class="h-8 shrink-0 flex-row items-center gap-2 rounded-md border border-border/60 bg-background/80 px-2.5 focus-within:border-ring focus-within:ring-1 focus-within:ring-ring/35">
          <UiIcon name="search" class="size-3.5 shrink-0 tint-muted-foreground" />
          <BaseInput
            ref={(el) => {
              searchInputEl = el ?? undefined;
              props.onSearchInputRef(searchInputEl);
            }}
            value={props.searchQuery}
            onChange={({ value }) => {
              props.onSearchQueryChange(value);
              props.onActiveResultIndexChange(0);
            }}
            onSubmit={() => {
              const hit =
                props.searchResults[props.activeResultIndex] ?? props.searchResults[0];
              if (hit) props.onJumpToResult(hit.item);
            }}
            onKeyDown={(event) => {
              if (event.isComposing) return;
              if (event.key === "Escape") {
                if (props.searchQuery !== "") {
                  props.onClearSearch(true);
                } else {
                  try {
                    searchInputEl?.blur();
                  } catch {
                    // Ignore blur failures on headless hosts.
                  }
                }
                return;
              }
              if (props.searchResults.length === 0) return;
              if (event.key === "ArrowDown" || event.key === "ArrowUp") {
                const delta = event.key === "ArrowDown" ? 1 : -1;
                const nextIdx = nextSearchResultIndex(
                  props.activeResultIndex,
                  delta,
                  props.searchResults.length,
                );
                props.onActiveResultIndexChange(nextIdx);
                const nextItem = props.searchResults[nextIdx]?.item;
                if (nextItem) {
                  try {
                    resultRefs.get(nextItem.id)?.reveal({
                      vertical: "nearest",
                      animated: false,
                    });
                  } catch {
                    // Ignore reveal failures on headless hosts.
                  }
                }
              }
            }}
            placeholder="Search settings…"
            accessibilityLabel="Search settings"
            autoCapitalize="none"
            autoCorrect={false}
            submitBehavior="submit"
            testID="settings-search-input"
            class="flex-1 min-w-0 bg-transparent text-xs text-foreground placeholder:text-muted-foreground focus:outline-none"
          />
          <If when={props.searchQuery !== ""}>
            <UiIconButton
              icon="x"
              size="xs"
              accessibilityLabel="Clear settings search"
              onPress={() => props.onClearSearch(true)}
              testID="settings-search-clear"
            />
          </If>
        </View>
        <Separator class="bg-sidebar-border/60" />
      </View>

      <Scroll class="flex-1 min-h-0" smoothWheel contentClass="gap-4 px-2.5 pb-4 pt-1">
        <If
          when={isSearching()}
          else={
            <If
              when={props.fullWidth === true}
              else={
                <Tabs
                  orientation="vertical"
                  value={props.section}
                  onValueChange={({ value }) => props.onSelectSection(value as SettingsSection)}
                  class="w-full flex-col gap-4"
                >
                  <View class="w-full flex-col gap-4">
                    <Each of={SETTINGS_SECTION_GROUPS} key={(group) => group.id}>
                      {(group) => (
                        <View class="w-full gap-1">
                          <Text class="px-2 pb-0.5 text-[10px] font-semibold tracking-wider text-muted-foreground/80">
                            {group().heading}
                          </Text>
                          <TabsList
                            variant="default"
                            accessibilityLabel={group().heading}
                            class="h-auto w-full flex-col items-stretch gap-0.5 bg-transparent p-0"
                          >
                            <Each of={group().items} key={(id) => id}>
                              {(id) => {
                                const meta = () => settingsNavMeta(id());
                                return (
                                  <HoverTabsTrigger
                                    value={id()}
                                    accessibilityLabel={meta().label}
                                    testID={
                                      id() === "projects"
                                        ? "settings-tab-projects"
                                        : `settings-nav-${id()}`
                                    }
                                    class="h-8 w-full justify-start gap-2 rounded-md border-0 px-2.5 text-[13px] font-normal text-muted-foreground hover:bg-accent/60 hover:text-foreground selected:bg-accent selected:font-medium selected:text-foreground selected:shadow-none dark:selected:border-transparent dark:selected:bg-accent dark:selected:text-foreground"
                                  >
                                    <UiIcon
                                      name={meta().icon}
                                      class="size-3.5 shrink-0 text-current"
                                    />
                                    <Text class="truncate">{meta().label}</Text>
                                    <If when={props.navBadgeFor(id())}>
                                      {(count) => (
                                        <Text class="ml-auto font-mono text-[11px] tabular-nums text-muted-foreground/75">
                                          {count()}
                                        </Text>
                                      )}
                                    </If>
                                  </HoverTabsTrigger>
                                );
                              }}
                            </Each>
                          </TabsList>
                        </View>
                      )}
                    </Each>
                  </View>
                </Tabs>
              }
            >
              <View class="w-full flex-col gap-4">
                <Each of={SETTINGS_SECTION_GROUPS} key={(group) => group.id}>
                  {(group) => (
                    <View class="w-full gap-1">
                      <Text class="px-2 pb-0.5 text-[10px] font-semibold tracking-wider text-muted-foreground/80">
                        {group().heading}
                      </Text>
                      <View class="w-full flex-col gap-0.5">
                        <Each of={group().items} key={(id) => id}>
                          {(id) => {
                            const meta = () => settingsNavMeta(id());
                            const active = () => props.section === id();
                            return (
                              <HoverBaseButton
                                onPress={() => props.onSelectSection(id())}
                                accessibilityLabel={meta().label}
                                testID={
                                  id() === "projects"
                                    ? "settings-tab-projects"
                                    : `settings-nav-${id()}`
                                }
                                class="h-10 w-full flex-row items-center justify-between gap-2 rounded-md px-3 text-left transition hover:bg-accent/60 focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
                                classList={{
                                  "bg-accent text-foreground": active(),
                                  "text-muted-foreground": !active(),
                                }}
                              >
                                <View class="flex-1 min-w-0 flex-row items-center gap-2.5">
                                  <UiIcon
                                    name={meta().icon}
                                    class="size-4 shrink-0 text-current"
                                  />
                                  <View class="flex-1 min-w-0">
                                    <Text class="truncate text-sm font-medium text-foreground">
                                      {meta().label}
                                    </Text>
                                    <Text class="truncate text-[11px] text-muted-foreground">
                                      {meta().description}
                                    </Text>
                                  </View>
                                </View>
                                <View class="shrink-0 flex-row items-center gap-1.5">
                                  <If when={props.navBadgeFor(id())}>
                                    {(count) => (
                                      <Text class="font-mono text-xs tabular-nums text-muted-foreground">
                                        {count()}
                                      </Text>
                                    )}
                                  </If>
                                  <UiIcon
                                    name="chevronRight"
                                    class="size-3.5 shrink-0 tint-muted-foreground"
                                  />
                                </View>
                              </HoverBaseButton>
                            );
                          }}
                        </Each>
                      </View>
                    </View>
                  )}
                </Each>
              </View>
            </If>
          }
        >
          <If
            when={props.searchResults.length > 0}
            else={
              <Text
                testID="settings-search-empty"
                class="px-2 py-6 text-center text-xs text-muted-foreground"
              >
                No settings found
              </Text>
            }
          >
            <View
              testID="settings-search-results"
              accessibilityLabel="Settings search results"
              class="gap-0.5"
            >
              <Each of={props.searchResults} key={(entry) => entry.item.id}>
                {(entry, index) => (
                  <View
                    ref={(el) => {
                      if (el) resultRefs.set(entry().item.id, el);
                      else resultRefs.delete(entry().item.id);
                      props.onResultRef(entry().item.id, el);
                    }}
                  >
                    <BaseButton
                      onPress={() => {
                        props.onActiveResultIndexChange(index());
                        props.onJumpToResult(entry().item);
                      }}
                      testID={`settings-search-result-${entry().item.id}`}
                      class="w-full rounded-md px-2.5 py-2 text-left transition hover:bg-accent/60 focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
                      classList={{
                        "bg-accent text-foreground": props.activeResultIndex === index(),
                      }}
                    >
                      <View class="flex-row items-start gap-2">
                        <UiIcon
                          name={settingsNavMeta(entry().item.section).icon}
                          class={`mt-0.5 size-3.5 shrink-0 ${
                            props.activeResultIndex === index()
                              ? "tint-foreground"
                              : "tint-muted-foreground"
                          }`}
                        />
                        <View class="flex-1 min-w-0 gap-0.5">
                          <Text
                            class="truncate text-xs font-medium"
                            classList={{
                              "text-foreground": props.activeResultIndex === index(),
                              "text-muted-foreground": props.activeResultIndex !== index(),
                            }}
                          >
                            {entry().item.title}
                          </Text>
                          <Text class="truncate text-[11px] text-muted-foreground">
                            {`${SETTINGS_SECTION_LABELS[entry().item.section]} · ${settingsScopeBadgeLabel(entry().item.scope)}`}
                          </Text>
                        </View>
                      </View>
                    </BaseButton>
                  </View>
                )}
              </Each>
            </View>
          </If>
        </If>
      </Scroll>

      <If when={props.footerHostLabel !== null}>
        {(label) => (
          <View class="shrink-0 border-t border-sidebar-border/60 px-3.5 py-2.5">
            <Text class="truncate font-mono text-[11px] text-muted-foreground">
              {label()}
            </Text>
          </View>
        )}
      </If>
    </View>
  );
}
