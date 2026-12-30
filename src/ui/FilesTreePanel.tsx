// Directory tree panel for FilesTab, backed by FilesTreeController.

import { Text, View } from "nsh";
import { Tree, type TreeEntry } from "nsh/base";
import {
  Empty,
  EmptyDescription,
  EmptyHeader,
  EmptyMedia,
  Spinner,
  EmptyTitle,
} from "nsh-shadcn";

import { previewCategoryIconName } from "./filesPreviewMode";
import {
  TREE_NOTE_ERROR,
  TREE_NOTE_PREFIX,
  type FilesTreeController,
} from "./filesTreeController";
import { UiIcon } from "./icons";

export interface FilesTreePanelProps {
  tree: FilesTreeController;
}

export function FilesTreePanel(props: FilesTreePanelProps) {
  const { tree } = props;

  const renderTreeItem = (entry: TreeEntry) => {
    if (entry.id.startsWith(TREE_NOTE_PREFIX)) {
      const isError = entry.id.startsWith(TREE_NOTE_ERROR);
      return (
        <View
          testID={`files-tree-note-${entry.id}`}
          class="h-6 w-full flex-row items-center"
          style={{ paddingLeft: 8 + entry.depth * 12, paddingRight: 8 }}
        >
          <Text
            class="flex-1 min-w-0 truncate text-xs"
            classList={{
              "text-destructive select-text": isError,
              "text-muted-foreground/70": !isError,
            }}
          >
            {entry.label}
          </Text>
        </View>
      );
    }
    return (
      <View
        testID={`files-entry-${entry.id}`}
        accessibilityLabel={entry.folder ? `Folder ${entry.label}` : `Open file ${entry.id}`}
        class="h-6 w-full flex-row items-center gap-1.5"
        style={{ paddingLeft: 6 + entry.depth * 12, paddingRight: 8 }}
      >
        <If when={entry.folder}>
          <UiIcon
            name="chevronRight"
            class="size-3 shrink-0 tint-muted-foreground/70 transition-transform group-aria-expanded:rotate-90"
          />
          <UiIcon name="folder" class="size-3.5 shrink-0 tint-muted-foreground" />
        </If>
        <If when={!entry.folder}>
          <View class="size-3 shrink-0" />
          <UiIcon
            name={previewCategoryIconName(entry.id)}
            class="size-3.5 shrink-0 tint-muted-foreground"
          />
        </If>
        <Text
          class="flex-1 min-w-0 truncate text-xs text-foreground"
          classList={{
            "font-medium": entry.folder,
          }}
        >
          {entry.label}
        </Text>
        <If when={entry.folder && tree.loadingDirs()[entry.id] === true}>
          <Spinner class="size-3 shrink-0 text-muted-foreground" />
        </If>
      </View>
    );
  };

  return (
    <Tree
      ref={(el) => {
        tree.setTreeRef(el);
      }}
      items={tree.treeItems()}
      expanded={tree.expandedDirList()}
      selected={tree.selectedTreeId()}
      onExpandedChange={({ expanded }) => tree.handleExpandedChange(expanded)}
      onSelectedChange={({ selected }) => tree.selectedTreeId.set(selected)}
      onItemPress={({ id, clicks }) => {
        if (clicks < 2) tree.handleActivate(id);
      }}
      onAction={({ id }) => tree.handleActivate(id)}
      accessibilityLabel="Workspace files"
      testID="files-scroll"
      class="flex-1 min-h-0"
      listClass="p-1.5"
      itemClass="group rounded-md transition hover:bg-accent/60 selected:bg-accent/80 focus-visible:ring-1 focus-visible:ring-inset focus-visible:ring-ring disabled:opacity-100"
      renderItem={renderTreeItem}
      empty={
        <View class="w-full">
          <If when={tree.rootLoading() && tree.rootEntries() === null && tree.rootError() === null}>
            <View class="flex-row items-center justify-center gap-2 py-8">
              <Spinner class="size-3.5 text-muted-foreground" />
              <Text class="text-xs text-muted-foreground">Loading files…</Text>
            </View>
          </If>
          <If
            when={
              tree.rootEntries() !== null &&
              tree.rootEntries()?.length === 0 &&
              tree.rootError() === null
            }
          >
            <Empty class="py-8">
              <EmptyHeader>
                <EmptyMedia variant="icon"><UiIcon name="folder" class="size-6 shrink-0 text-foreground" /></EmptyMedia>
                <EmptyTitle title="This folder is empty." />
                <EmptyDescription description="No files found in the workspace root." />
              </EmptyHeader>
            </Empty>
          </If>
        </View>
      }
    />
  );
}
