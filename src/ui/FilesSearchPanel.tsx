// Search header (input, modes, filters) and search results list for FilesTab,
// backed by FilesSearchController.

import { computed, Scroll, Text, View } from "nsh";
import { Button as BaseButton, Input as BaseInput } from "nsh/base";
import {
  Alert,
  AlertDescription,
  Empty,
  EmptyDescription,
  EmptyHeader,
  EmptyMedia,
  EmptyTitle,
  Spinner,
  Tabs,
  TabsList,
  TabsTrigger,
  Tooltip,
  TooltipContent,
} from "nsh-shadcn";

import { buildSearchLineHighlight, syntaxTokenClass } from "./filesHighlight";
import { previewCategoryIconName } from "./filesPreviewMode";
import { formatByteLength } from "./filesSearch";
import { ENTRY_MODE_ITEMS, type FilesSearchController } from "./filesSearchController";
import { UiIcon, UiIconButton } from "./icons";
import {
  COMPACT_TABS_LIST_CLASS,
  COMPACT_TABS_TRIGGER_CLASS,
  CompactSelect,
  UiButton,
  UiTooltip,
} from "./primitives";

export interface FilesSearchHeaderProps {
  search: FilesSearchController;
  treeLoading: () => boolean;
  onRefresh: () => void;
}

export function FilesSearchHeader(props: FilesSearchHeaderProps) {
  const { search } = props;

  return (
    <View class="shrink-0 border-b border-border/60">
      <View class="h-9 flex-row items-center gap-1.5 border-b border-border/40 px-3">
        <UiIcon name="search" class="size-3.5 shrink-0 tint-muted-foreground" />
        <BaseInput
          ref={(el) => {
            search.setSearchInputRef(el);
          }}
          value={search.searchQuery()}
          onChange={({ value }) => search.handleSearchQueryChange(value)}
          onSubmit={search.handleSearchSubmit}
          onFocus={() => search.searchInputFocused.set(true)}
          onBlur={() => {
            search.searchInputFocused.set(false);
            search.searchImeComposing.set(false);
          }}
          onCompositionChange={({ composing }) => search.searchImeComposing.set(composing)}
          placeholder={search.searchPlaceholder()}
          accessibilityLabel="Search workspace files"
          autoCapitalize="none"
          autoCorrect={false}
          submitBehavior="submit"
          testID="files-search-input"
          class="h-6 flex-1 min-w-0 bg-transparent px-0 text-xs text-foreground placeholder:text-muted-foreground focus:outline-none"
        />
        <If when={search.searchActive() || search.searchQuery() !== ""}>
          <Tooltip
            trigger={
              <UiIconButton
                icon="x"
                size="xs"
                accessibilityLabel="Clear search"
                onPress={search.clearSearch}
                testID="files-search-clear"
              />
            }
          >
            <TooltipContent text="Clear search" />
          </Tooltip>
        </If>
        <If when={search.searchQuery().trim() !== "" || search.searchMode() === "ignored"}>
          <UiButton
            variant="ghost"
            size="xs"
            label={search.searching() ? "…" : search.searchMode() === "ignored" ? "List" : "Search"}
            accessibilityLabel={
              search.searching()
                ? "Searching files"
                : search.searchMode() === "ignored"
                  ? "List ignored files"
                  : "Search files"
            }
            disabled={
              search.searching() ||
              (search.searchQuery().trim() === "" && search.searchMode() !== "ignored")
            }
            onPress={() => void search.runSearch()}
            testID="files-search-submit"
            class="h-5 shrink-0 px-1.5 text-[11px]"
          />
        </If>
        <UiTooltip
          text="Refresh files"
          side="bottom"
          align="end"
          trigger={
            <UiIconButton
              icon="refresh"
              size="xs"
              accessibilityLabel={
                props.treeLoading() || search.searching() ? "Refreshing files" : "Refresh files"
              }
              disabled={props.treeLoading() || search.searching()}
              onPress={props.onRefresh}
              testID="files-refresh"
            />
          }
        />
      </View>

      <View class="flex-row items-center gap-1 px-3 py-1.5">
        <Tabs
          value={search.searchMode()}
          onValueChange={({ value }) => search.handleSearchModeChange(value)}
        >
          <TabsList accessibilityLabel="Search mode" class={COMPACT_TABS_LIST_CLASS}>
            <TabsTrigger
              value="files"
              label="Files"
              accessibilityLabel="Search filenames"
              testID="files-search-mode-files"
              class={COMPACT_TABS_TRIGGER_CLASS}
            />
            <TabsTrigger
              value="content"
              label="Content"
              accessibilityLabel="Search file contents"
              testID="files-search-mode-content"
              class={COMPACT_TABS_TRIGGER_CLASS}
            />
            <TabsTrigger
              value="ignored"
              label="Ignored"
              accessibilityLabel="List git-ignored files"
              testID="files-search-mode-ignored"
              class={COMPACT_TABS_TRIGGER_CLASS}
            />
          </TabsList>
        </Tabs>
        <View class="flex-1" />
        <If when={search.searchMode() === "files"}>
          <CompactSelect
            testID="files-entry-filter"
            accessibilityLabel="Filter names by type"
            items={ENTRY_MODE_ITEMS}
            value={search.entryMode()}
            size="xs"
            onValueChange={({ value }) => search.handleEntryModeChange(value)}
            class="min-w-[64px] max-w-[100px]"
          />
        </If>
        <If when={search.searchMode() === "content"}>
          <View class="flex-row items-center gap-0.5">
            <Tooltip
              trigger={
                <UiButton
                  variant={search.searchCaseSensitive() ? "secondary" : "ghost"}
                  selected={search.searchCaseSensitive()}
                  size="xs"
                  label="Aa"
                  mono
                  accessibilityLabel="Case sensitive"
                  onPress={search.toggleCaseSensitive}
                  testID="files-search-case"
                  class="h-5 min-w-6 px-1 text-[11px]"
                />
              }
            >
              <TooltipContent text="Case sensitive" />
            </Tooltip>
            <Tooltip
              trigger={
                <UiButton
                  variant={search.searchWholeWord() ? "secondary" : "ghost"}
                  selected={search.searchWholeWord()}
                  size="xs"
                  label="W"
                  mono
                  accessibilityLabel="Whole word"
                  onPress={search.toggleWholeWord}
                  testID="files-search-word"
                  class="h-5 min-w-6 px-1 text-[11px]"
                />
              }
            >
              <TooltipContent text="Whole word" />
            </Tooltip>
            <Tooltip
              trigger={
                <UiButton
                  variant={search.searchRegex() ? "secondary" : "ghost"}
                  selected={search.searchRegex()}
                  size="xs"
                  label=".*"
                  mono
                  accessibilityLabel="Use regular expression"
                  onPress={search.toggleRegex}
                  testID="files-search-regex"
                  class="h-5 min-w-6 px-1 text-[11px]"
                />
              }
            >
              <TooltipContent text="Regular expression" />
            </Tooltip>
          </View>
        </If>
      </View>
    </View>
  );
}

export interface FilesSearchResultsProps {
  search: FilesSearchController;
  onOpenFile: (path: string, line?: number | null) => void;
  onRevealDirectory: (dirPath: string) => void;
}

export function FilesSearchResults(props: FilesSearchResultsProps) {
  const { search } = props;

  return (
    <Scroll
      class="flex-1 min-h-0"
      contentClass="gap-0.5 px-3 py-1.5"
      onScroll={search.handleFilesScroll}
      scrollEventThrottle={80}
      testID="files-scroll"
    >
      <View class="gap-0.5">
        <View class="flex-row items-center justify-between gap-2 px-1.5 pb-0.5 pt-0.5">
          <Text class="flex-1 min-w-0 truncate text-xs font-medium text-muted-foreground">
            {search.searchHeaderLabel()}
          </Text>
          <If when={search.searchCountLabel() !== ""}>
            <Text
              testID="files-search-count"
              class="shrink-0 font-mono text-[11px] tabular-nums text-muted-foreground/80"
            >
              {search.searchCountLabel()}
            </Text>
          </If>
        </View>

        <If when={!!search.regexWarning()}>
          <Alert class="grid-cols-[1rem_1fr] gap-x-3 my-0.5 py-1.5">
            <UiIcon name="alertTriangle" class="size-4 shrink-0 translate-y-0.5 text-current" />
            <AlertDescription
              description={`Searching as literal text. ${search.regexWarning()}`}
              testID="files-search-regex-warning"
            />
          </Alert>
        </If>

        <If when={search.searchError() !== null}>
          <Alert
            variant="destructive"
            testID="files-search-error"
            class="grid-cols-[1rem_1fr] gap-x-3 my-0.5 py-1.5"
          >
            <UiIcon name="alertCircle" class="size-4 shrink-0 translate-y-0.5 text-current" />
            <AlertDescription description={search.searchError() ?? ""} />
            <View class="pt-1">
              <UiButton
                size="xs"
                variant="secondary"
                label="Retry"
                disabled={search.searching()}
                onPress={() => void search.runSearch()}
                testID="files-search-retry"
              />
            </View>
          </Alert>
        </If>

        <If when={search.searching() && search.searchOutcome() === null}>
          <View
            testID="files-search-loading"
            class="flex-row items-center gap-1.5 px-2 py-2"
          >
            <Spinner class="size-3.5 text-muted-foreground" />
            <Text class="text-xs text-muted-foreground">Searching…</Text>
          </View>
        </If>

        <If
          when={
            search.searchOutcome() !== null &&
            !search.searching() &&
            search.searchResultCount() === 0 &&
            search.searchError() === null
          }
        >
          <Empty testID="files-search-empty" class="py-6">
            <EmptyHeader>
              <EmptyMedia variant="icon"><UiIcon name="search" class="size-6 shrink-0 text-foreground" /></EmptyMedia>
              <EmptyTitle title={search.searchEmptyLabel()} />
              <EmptyDescription description="Try a different query or search mode." />
            </EmptyHeader>
          </Empty>
        </If>

        <If when={search.fileOutcome()}>
          {(outcome) => (
            <Each of={outcome().matches} key={(entry) => `files:${entry.path}`}>
              {(entry, index) => {
                const rowKey = () => `files:${entry().path}`;
                const highlighted = () =>
                  search.hasCurrentSearchOutcome() && search.resolvedSearchHighlight() === index();
                return (
                  <BaseButton
                    ref={(el) => search.setResultRowRef(rowKey(), el)}
                    selected={highlighted()}
                    onPress={() => {
                      const current = entry();
                      if (current.isDir) props.onRevealDirectory(current.path);
                      else props.onOpenFile(current.path);
                    }}
                    onMouseEnter={() => {
                      if (search.hasCurrentSearchOutcome()) search.searchHighlight.set(index());
                    }}
                    onFocusIn={() => {
                      if (search.hasCurrentSearchOutcome()) search.searchHighlight.set(index());
                    }}
                    accessibilityLabel={
                      entry().isDir
                        ? `Open folder ${entry().path}`
                        : `Open ${entry().path}`
                    }
                    testID={`files-entry-result-${entry().path}`}
                    class="flex-row items-center gap-2 rounded-md px-2 py-1 transition active:opacity-80"
                    classList={{
                      "bg-accent/80 ring-1 ring-inset ring-ring": highlighted(),
                      "hover:bg-accent/60": !highlighted(),
                    }}
                  >
                    <UiIcon
                      name={entry().isDir ? "folder" : previewCategoryIconName(entry().path)}
                      class="size-3.5 shrink-0 tint-muted-foreground"
                    />
                    <Text class="shrink-0 text-xs font-medium text-foreground">
                      {entry().name}
                    </Text>
                    <If when={entry().path !== entry().name}>
                      <Text class="flex-1 min-w-0 truncate text-xs font-mono text-muted-foreground/70">
                        {entry().path}
                      </Text>
                    </If>
                  </BaseButton>
                );
              }}
            </Each>
          )}
        </If>

        <If when={search.contentOutcome()}>
          {(outcome) => (
            <View
              class="gap-0.5"
              onLayout={({ bounds }) => {
                const width = bounds.size.width;
                if (Math.abs(width - search.contentResultsWidth()) > 0.5) {
                  search.contentResultsWidth.set(width);
                }
              }}
              onKeyDown={(event) => search.handleSearchResultKeyDown(event)}
            >
              <Each
                of={search.visibleContentMatchGroups()}
                key={(group) => `content-group:${group.path}`}
              >
                {(group) => {
                  const collapsed = () => search.collapsedSearchGroups()[group().path] === true;
                  const matchCount = () =>
                    search.contentMatchCounts().get(group().path) ?? group().matches.length;
                  return (
                    <View class="gap-0.5">
                      <BaseButton
                        ref={(el) => search.setGroupHeaderRef(group().path, el)}
                        accessibilityLabel={`${
                          collapsed() ? "Expand" : "Collapse"
                        } ${group().path}, ${matchCount()} ${
                          matchCount() === 1 ? "match" : "matches"
                        }`}
                        accessibilityState={{ expanded: !collapsed() }}
                        onPress={() => search.toggleSearchGroup(group().path, true)}
                        testID={`files-search-group-${group().path}`}
                        class="sticky top-0 z-10 min-h-7 w-full min-w-0 shrink-0 flex-row items-center gap-1.5 rounded-md px-1.5 py-0.5 backdrop-blur-sm transition focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring active:opacity-80"
                        classList={{
                          "bg-muted/95 hover:bg-accent/95": !collapsed(),
                          "bg-popover/95 hover:bg-accent/95": collapsed(),
                        }}
                      >
                        <UiIcon
                          name={collapsed() ? "chevronRight" : "chevronDown"}
                          class="size-3 shrink-0 tint-muted-foreground/70"
                        />
                        <UiIcon
                          name={previewCategoryIconName(group().path)}
                          class="size-3.5 shrink-0 tint-muted-foreground"
                        />
                        <View
                          testID={`files-search-group-path-${group().path}`}
                          class="min-w-0 flex-1"
                          classList={{
                            "flex-row items-center gap-1.5": !search.compactContentGroupHeader(),
                            "flex-col gap-0": search.compactContentGroupHeader(),
                          }}
                          style={{ direction: "ltr" }}
                        >
                          <Text
                            testID={`files-search-group-name-${group().path}`}
                            class="min-w-0 truncate text-xs font-medium text-foreground"
                            classList={{
                              "w-full": search.compactContentGroupHeader(),
                              shrink: !search.compactContentGroupHeader(),
                            }}
                            style={
                              search.compactContentGroupHeader()
                                ? { width: "100%" }
                                : { maxWidth: "55%" }
                            }
                          >
                            {group().name}
                          </Text>
                          <If when={group().directory !== ""}>
                            <Text
                              testID={`files-search-group-directory-${group().path}`}
                              class="min-w-0 truncate text-[11px] font-mono text-muted-foreground/70"
                              classList={{
                                "w-full": search.compactContentGroupHeader(),
                                "flex-1": !search.compactContentGroupHeader(),
                              }}
                              style={
                                search.compactContentGroupHeader()
                                  ? { writingDirection: "ltr", textOverflow: "ellipsis-middle" }
                                  : { writingDirection: "ltr", textOverflow: "ellipsis" }
                              }
                            >
                              {group().directory}
                            </Text>
                          </If>
                          <If when={group().directory === "" && !search.compactContentGroupHeader()}>
                            <View class="flex-1" />
                          </If>
                        </View>
                        <Text
                          testID={`files-search-group-count-${group().path}`}
                          class="shrink-0 font-mono text-[11px] tabular-nums text-muted-foreground/75"
                        >
                          {`${matchCount()}`}
                        </Text>
                      </BaseButton>
                      <If when={!collapsed()}>
                        <Each
                          of={group().matches}
                          key={(entry) =>
                            `${entry.match.path}:${entry.match.line}:${entry.resultIndex}`
                          }
                        >
                          {(entry) => {
                            const match = () => entry().match;
                            const resultIndex = () => entry().resultIndex;
                            const rowKey = () =>
                              `content:${match().path}:${match().line}:${resultIndex()}`;
                            const highlighted = () =>
                              search.hasCurrentSearchOutcome() &&
                              search.resolvedSearchHighlight() === resultIndex();
                            const highlightLine = computed(() =>
                              buildSearchLineHighlight(
                                match().preview,
                                match().matchRanges,
                                match().path,
                              ),
                            );
                            return (
                              <BaseButton
                                ref={(el) => search.setResultRowRef(rowKey(), el)}
                                selected={highlighted()}
                                onPress={() => props.onOpenFile(match().path, match().line)}
                                onMouseEnter={() => {
                                  if (search.hasCurrentSearchOutcome()) {
                                    search.searchHighlight.set(resultIndex());
                                  }
                                }}
                                onFocusIn={() => {
                                  if (search.hasCurrentSearchOutcome()) {
                                    search.searchHighlight.set(resultIndex());
                                  }
                                }}
                                accessibilityLabel={`Open ${match().path}, line ${match().line}`}
                                accessibilityDescription={
                                  match().preview.trim() === ""
                                    ? undefined
                                    : match().preview
                                }
                                testID={`files-search-result-${match().path}:${match().line}`}
                                class="h-7 w-full min-w-0 flex-row items-center gap-2 rounded-md px-1.5 transition active:opacity-80"
                                classList={{
                                  "bg-accent/80 ring-1 ring-inset ring-ring": highlighted(),
                                  "hover:bg-accent/60": !highlighted(),
                                }}
                              >
                                <Text
                                  testID={`files-search-line-${resultIndex()}`}
                                  class="shrink-0 text-right text-[11px] font-mono tabular-nums text-muted-foreground/70"
                                  style={{ width: search.contentLineNumberWidth() }}
                                >
                                  {String(match().line)}
                                </Text>
                                <Text
                                  testID={`files-search-preview-${resultIndex()}`}
                                  class="flex-1 min-w-0 truncate text-xs font-mono text-muted-foreground"
                                  style={{ writingDirection: "ltr" }}
                                >
                                  <Each
                                    of={highlightLine().segments}
                                    key={(segment, partIndex) =>
                                      `${segment.start}:${segment.end}:${partIndex}`
                                    }
                                  >
                                    {(segment, partIndex) => (
                                      <Text
                                        testID={
                                          segment().highlighted
                                            ? `files-search-highlight-${resultIndex()}-${partIndex()}`
                                            : undefined
                                        }
                                        class={
                                          segment().highlighted
                                            ? "rounded-xs bg-primary/20"
                                            : ""
                                        }
                                      >
                                        <If when={highlightLine().syntaxEnabled}>
                                          <Each
                                            of={segment().runs}
                                            key={(run, runIndex) =>
                                              `${run.start}:${run.end}:${run.kind}:${runIndex}`
                                            }
                                          >
                                            {(run) => (
                                              <Text
                                                testID={`files-search-token-${resultIndex()}-${run().start}`}
                                                class={syntaxTokenClass(run().kind)}
                                              >
                                                {run().text}
                                              </Text>
                                            )}
                                          </Each>
                                        </If>
                                        <If when={!highlightLine().syntaxEnabled}>
                                          {segment().text}
                                        </If>
                                      </Text>
                                    )}
                                  </Each>
                                </Text>
                              </BaseButton>
                            );
                          }}
                        </Each>
                      </If>
                    </View>
                  );
                }}
              </Each>
              <If when={outcome().matches.length > search.visibleMatchCount()}>
                <UiButton
                  variant="secondary"
                  size="xs"
                  label={`Show more matches (${Math.min(
                    search.visibleMatchCount(),
                    outcome().matches.length,
                  )} of ${outcome().matches.length})`}
                  onPress={search.showMoreContentMatches}
                  testID="files-search-load-more"
                  class="w-full"
                />
              </If>
            </View>
          )}
        </If>

        <If when={search.ignoredOutcome()}>
          {(outcome) => (
            <Each of={outcome().files} key={(file) => `ignored:${file.path}`}>
              {(file, index) => {
                const rowKey = () => `ignored:${file().path}`;
                const highlighted = () =>
                  search.hasCurrentSearchOutcome() && search.resolvedSearchHighlight() === index();
                return (
                  <BaseButton
                    ref={(el) => search.setResultRowRef(rowKey(), el)}
                    selected={highlighted()}
                    onPress={() => props.onOpenFile(file().path)}
                    onMouseEnter={() => {
                      if (search.hasCurrentSearchOutcome()) search.searchHighlight.set(index());
                    }}
                    onFocusIn={() => {
                      if (search.hasCurrentSearchOutcome()) search.searchHighlight.set(index());
                    }}
                    accessibilityLabel={`Open ignored file ${file().path}, ${formatByteLength(
                      file().byteLength,
                    )}`}
                    testID={`files-ignored-result-${file().path}`}
                    class="flex-row items-center gap-2 rounded-md px-2 py-1 transition active:opacity-80"
                    classList={{
                      "bg-accent/80 ring-1 ring-inset ring-ring": highlighted(),
                      "hover:bg-accent/60": !highlighted(),
                    }}
                  >
                    <UiIcon
                      name={previewCategoryIconName(file().path)}
                      class="size-3.5 shrink-0 tint-muted-foreground"
                    />
                    <Text class="flex-1 min-w-0 truncate text-xs font-mono text-foreground">
                      {file().path}
                    </Text>
                    <Text class="shrink-0 font-mono text-[11px] tabular-nums text-muted-foreground/75">
                      {formatByteLength(file().byteLength)}
                    </Text>
                  </BaseButton>
                );
              }}
            </Each>
          )}
        </If>

        <If when={search.searchTruncatedNote() !== null}>
          <Text
            testID="files-search-truncated"
            class="px-2 pt-1 text-[11px] text-muted-foreground/70"
          >
            {search.searchTruncatedNote() ?? ""}
          </Text>
        </If>
      </View>
    </Scroll>
  );
}
