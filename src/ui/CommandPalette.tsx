// Upstream reference: /tmp/t3code@ac5b1a90 (earlier baseline @739704f1)
// - apps/web/src/components/CommandPalette.tsx
// - apps/web/src/components/CommandPaletteContent.tsx
// - apps/web/src/components/CommandPaletteResults.tsx
// - apps/web/src/components/CommandPaletteThreadActions.tsx
// - apps/web/src/components/CommandPaletteThreadItems.tsx
// - apps/web/src/components/CommandPaletteSettingsItems.tsx
// - apps/web/src/components/CommandPaletteThemeItems.tsx

import { cleanup, computed, effect, keymap, signal, Text, untracked, View } from "nsh";
import { Command, Dialog, type CommandRef } from "nsh/base";
import {
  Alert,
  AlertDescription,
  Badge,
  Empty,
  EmptyDescription,
  EmptyHeader,
  EmptyMedia,
  EmptyTitle,
  Kbd,
  KbdGroup,
  Separator,
  Spinner,
  toast,
} from "nsh-shadcn";

import type {
  EnvironmentId,
  ProjectId,
  ThreadId,
  TurnItemId,
} from "../contracts";
import {
  isThreadUnreadEffective,
  type ClientRegistry,
  type ThemePreference,
} from "../runtime";
import { THEME_MODE_OPTIONS, WIREFRAME_PALETTES } from "./appearanceSettingsLogic";
import { showThreadArchivedUndoToast } from "./threadArchiveToast";
import {
  COMMAND_PALETTE_THREADS_TOGGLE_ID,
  CrossEnvMessageSearchCoordinator,
  activeSubmenuView,
  applyShownOrder,
  buildCommandPaletteItems,
  buildNestedSearchSuggestions,
  buildPaletteSettingsItems,
  captureActiveElement,
  copyTextToClipboard,
  createPaletteSearchState,
  effectiveSearchQuery,
  emptyCrossEnvSnapshot,
  foldSearchQuery,
  formatMessageSectionLabel,
  getThreadActionAvailability,
  isActionsOnlyQuery,
  isDefaultVisiblePaletteThread,
  nextShownOrder,
  reducePaletteSearchState,
  resolveCommandShortcutLabel,
  resolveMessageSearchTargets,
  restoreFocusTarget,
  scoreSearchTerms,
  shouldRestoreFocusOnClose,
  splitCommandKeywords,
  type AttributedSearchHit,
  type CommandPaletteAdapterEntry,
  type CommandPaletteSettingsTarget,
  type CrossEnvSearchSnapshot,
  type FlattenedNestedSuggestion,
  type FocusableElementLike,
  type NestedSourceParent,
  type PaletteSearchState,
  type PaletteSettingsEntry,
  type PaletteSubmenuRef,
  type SearchScore,
  type ShownOrderState,
} from "./commandPaletteLogic";
import { UiIcon, UiIconButton, type IconName } from "./icons";
import {
  keybindingsStore as defaultKeybindingsStore,
  type KeybindingsStore,
} from "./keybindings";
import {
  describeError,
  dispatchChecked,
  resolvePiModelSelection,
  threadStatusMeta,
  type StatusMeta,
  type Tone,
} from "./logic";

import type { WorkspacePage } from "../runtime/navigationHistory";

export type { CommandPaletteSettingsTarget } from "./commandPaletteLogic";

export interface CommandPaletteProps {
  registry: ClientRegistry;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onOpenPairing?: () => void;
  onToggleInspector?: () => void;
  onOpenSettings?: () => void;
  onOpenPage?: (page: WorkspacePage) => void;
  onOpenAddProject?: () => void;
  onCreateScratchProject?: () => void;
  onSelectSearchHit?: (
    envId: EnvironmentId,
    projectId: ProjectId | null,
    threadId: ThreadId,
    itemId: TurnItemId | null,
  ) => void;
  /** Optional extension: open Settings straight to a section and target control. */
  onOpenSettingsTarget?: (target: CommandPaletteSettingsTarget) => void;
  /** Optional extension: inject custom keybindings store for shortcut badges. */
  keybindings?: KeybindingsStore;
  /** Optional extension: explicit focus-restore target when closing palette. */
  returnFocusTo?: () => FocusableElementLike | null;
  /** Optional extension: message search debounce override in ms (default 180). */
  searchDebounceMs?: number;
}

interface PaletteThreadItem {
  readonly key: string;
  readonly environmentId: EnvironmentId;
  readonly projectId: ProjectId | null;
  readonly threadId: ThreadId;
  readonly title: string;
  readonly projectTitle: string;
  readonly environmentName: string;
  readonly branch: string | null;
  readonly status: StatusMeta;
  readonly pinned: boolean;
  readonly unread: boolean;
  readonly isCurrent: boolean;
  readonly score: SearchScore;
}

interface PaletteProjectItem {
  readonly key: string;
  readonly environmentId: EnvironmentId;
  readonly projectId: ProjectId;
  readonly title: string;
  readonly workspaceRoot: string;
  readonly environmentName: string;
  readonly score: SearchScore;
}

interface PaletteActionItem {
  readonly key: string;
  readonly title: string;
  readonly detail: string;
  readonly keywords: string;
  readonly icon: IconName;
  readonly disabled: boolean;
  readonly disabledReason?: string;
  readonly shortcut?: string | null;
  readonly isSubmenu?: boolean;
  readonly danger?: boolean;
  readonly current?: boolean;
  readonly swatchMode?: "light" | "dark";
  readonly swatchAll?: boolean;
  readonly testID?: string;
  readonly score: SearchScore;
  readonly run: () => void;
}

type PaletteEntry = CommandPaletteAdapterEntry & {
  readonly disabledReason?: string;
  readonly run: () => void;
} & (
    | { readonly kind: "submenu-action"; readonly item: PaletteActionItem }
    | { readonly kind: "threads-toggle"; readonly count: () => number; readonly expanded: () => boolean }
    | { readonly kind: "thread"; readonly item: PaletteThreadItem }
    | { readonly kind: "message"; readonly item: AttributedSearchHit }
    | { readonly kind: "project"; readonly item: PaletteProjectItem }
    | { readonly kind: "suggestion"; readonly item: FlattenedNestedSuggestion }
    | { readonly kind: "setting"; readonly item: PaletteSettingsEntry }
    | { readonly kind: "action"; readonly item: PaletteActionItem }
  );

const THEME_ORDER: readonly ThemePreference[] = ["system", "dark", "light"];
const DEFAULT_SEARCH_DEBOUNCE_MS = 180;

const COMMAND_ITEM_CLASS =
  "group relative mx-1 flex flex-col items-stretch rounded-md px-2.5 py-1.5 text-xs outline-hidden select-none transition hover:bg-accent/60 focus:bg-accent focus:text-accent-foreground active:opacity-80 disabled:pointer-events-none disabled:opacity-40";
const COMMAND_GROUP_CLASS =
  "mx-1 mt-1 px-2.5 pb-0.5 pt-1 text-[11px] font-medium text-muted-foreground";
const COMMAND_SEARCH_BAR_CLASS =
  "shrink-0 flex-row items-center gap-2 border-b border-border px-3.5 py-2.5";
const COMMAND_SEARCH_CLASS =
  "flex-1 min-w-0 shrink bg-transparent text-sm text-foreground outline-none placeholder:text-muted-foreground";
const COMMAND_LIST_CLASS = "flex-1 min-h-0 max-h-[372px] py-1.5";
const COMMAND_SEPARATOR_CLASS = "my-1 h-px bg-border";

function nextTheme(current: ThemePreference): ThemePreference {
  const index = THEME_ORDER.indexOf(current);
  return THEME_ORDER[(index + 1) % THEME_ORDER.length] ?? "system";
}

function statusDotClass(tone: Tone): Record<string, boolean> {
  return {
    "bg-sky-500": tone === "info",
    "bg-emerald-500": tone === "success",
    "bg-amber-500": tone === "warning",
    "bg-red-500": tone === "danger",
    "bg-primary": tone === "accent",
    "bg-muted-foreground/40": tone === "neutral",
  };
}

function compareByScoreAndTitle(
  a: { readonly score: SearchScore; readonly title: string },
  b: { readonly score: SearchScore; readonly title: string },
): number {
  if (b.score.quality !== a.score.quality) return b.score.quality - a.score.quality;
  if (b.score.score !== a.score.score) return b.score.score - a.score.score;
  return a.title.localeCompare(b.title);
}

function renderActionRow(item: PaletteActionItem, isSubmenuRow: boolean) {
  return (
    <View
      testID={item.testID ?? `command-palette-action-${item.key}`}
      class="w-full min-w-0 flex-row items-center gap-2"
    >
      <If when={isSubmenuRow && item.swatchAll === true}>
        <View class="size-3 shrink-0 flex-row overflow-hidden rounded-full border border-border/80">
          <View
            class="h-full flex-1"
            style={{ backgroundColor: WIREFRAME_PALETTES.light.canvas }}
          />
          <View
            class="h-full flex-1"
            style={{ backgroundColor: WIREFRAME_PALETTES.dark.canvas }}
          />
        </View>
      </If>
      <If when={isSubmenuRow && item.swatchAll !== true && item.swatchMode !== undefined}>
        <View
          class="size-3 shrink-0 rounded-full border border-border/80"
          style={{
            backgroundColor: WIREFRAME_PALETTES[item.swatchMode ?? "light"].canvas,
          }}
        />
      </If>
      <If when={!isSubmenuRow || (item.swatchAll !== true && item.swatchMode === undefined)}>
        <UiIcon
          name={item.icon}
          class={
            item.danger
              ? "size-3.5 shrink-0 tint-red-500"
              : "size-3.5 shrink-0 tint-muted-foreground"
          }
        />
      </If>
      <Text
        class={
          item.danger
            ? "min-w-0 flex-1 truncate text-xs text-red-500"
            : "min-w-0 flex-1 truncate text-xs text-foreground"
        }
      >
        {item.title}
      </Text>
      <If when={isSubmenuRow && item.current === true}>
        <Badge
          variant="secondary"
          label="Current"
          class="shrink-0 px-1.5 py-0 text-[10px] leading-tight"
        />
      </If>
      <If when={!isSubmenuRow && item.shortcut !== null && item.shortcut !== undefined}>
        <Kbd
          key={item.shortcut ?? ""}
          class="shrink-0 h-5 px-1.5 font-mono text-[10px]"
        />
      </If>
      <Text
        class="shrink-0 truncate text-xs text-muted-foreground/70"
        style={{ maxWidth: isSubmenuRow ? 200 : 190 }}
      >
        {item.detail}
      </Text>
      <If when={!isSubmenuRow && item.isSubmenu === true}>
        <UiIcon
          name="chevronRight"
          class="size-3 shrink-0 tint-muted-foreground"
        />
      </If>
    </View>
  );
}

function renderPaletteEntry(entry: PaletteEntry | undefined) {
  if (!entry) return <View class="h-0" />;
  switch (entry.kind) {
    case "submenu-action":
      return renderActionRow(entry.item, true);
    case "action":
      return renderActionRow(entry.item, false);
    case "threads-toggle":
      return (
        <View
          testID="command-palette-threads-toggle"
          class="w-full min-w-0 flex-row items-center gap-2"
        >
          <If when={entry.expanded()}>
            <UiIcon name="chevronDown" class="size-3.5 shrink-0 tint-muted-foreground" />
          </If>
          <If when={!entry.expanded()}>
            <UiIcon name="chevronRight" class="size-3.5 shrink-0 tint-muted-foreground" />
          </If>
          <Text class="flex-1 min-w-0 truncate text-xs font-medium text-muted-foreground">
            {() => `Threads (${entry.count()})`}
          </Text>
          <Text class="shrink-0 text-[11px] text-muted-foreground/70">
            {() => (entry.expanded() ? "Hide" : "Show")}
          </Text>
        </View>
      );
    case "thread": {
      const item = entry.item;
      return (
        <View
          testID={`command-palette-thread-${item.threadId}`}
          class="w-full min-w-0 flex-row items-center gap-2"
        >
          <If when={item.unread}>
            <View class="size-1.5 shrink-0 rounded-full bg-primary" />
          </If>
          <If when={!item.unread}>
            <View
              class="size-1.5 shrink-0 rounded-full"
              classList={statusDotClass(item.status.tone)}
            />
          </If>
          <Text class="flex-1 min-w-0 truncate text-xs text-foreground">
            {item.title}
          </Text>
          <If when={item.isCurrent}>
            <Badge
              variant="secondary"
              label="Current"
              class="shrink-0 px-1.5 py-0 text-[10px] leading-tight"
            />
          </If>
          <If when={item.pinned}>
            <View
              testID={`command-palette-pinned-${item.threadId}`}
              class="shrink-0"
            >
              <UiIcon name="pin" class="size-3 shrink-0 tint-muted-foreground" />
            </View>
          </If>
          <Badge
            variant="outline"
            label={
              item.branch !== null
                ? `${item.environmentName} · ${item.branch}`
                : item.environmentName
            }
            class="shrink-0 truncate px-1.5 py-0 text-[10px] font-normal leading-tight text-muted-foreground"
            style={{ maxWidth: 180 }}
          />
        </View>
      );
    }
    case "message": {
      const item = entry.item;
      return (
        <View
          testID={`command-palette-message-${item.threadId}`}
          class="w-full min-w-0 flex-col items-start gap-0.5"
        >
          <View class="w-full min-w-0 flex-row items-center gap-2">
            <UiIcon name="search" class="size-3 shrink-0 tint-muted-foreground" />
            <Text class="flex-1 min-w-0 truncate text-xs font-medium text-foreground">
              {item.threadTitle}
            </Text>
            <Badge
              variant="outline"
              label={item.environmentName}
              class="shrink-0 truncate px-1.5 py-0 text-[10px] font-normal leading-tight text-muted-foreground"
              style={{ maxWidth: 140 }}
            />
          </View>
          <Text class="w-full pl-5 truncate text-xs text-muted-foreground/80">
            {item.snippet}
          </Text>
        </View>
      );
    }
    case "project": {
      const item = entry.item;
      return (
        <View
          testID={`command-palette-project-${item.projectId}`}
          class="w-full min-w-0 flex-row items-center gap-2"
        >
          <UiIcon name="folder" class="size-3.5 shrink-0 tint-muted-foreground" />
          <Text class="flex-1 min-w-0 truncate text-xs text-foreground">
            {item.title}
          </Text>
          <Badge
            variant="outline"
            label={item.environmentName}
            class="shrink-0 truncate px-1.5 py-0 text-[10px] font-normal leading-tight text-muted-foreground"
            style={{ maxWidth: 160 }}
          />
        </View>
      );
    }
    case "suggestion": {
      const item = entry.item;
      return (
        <View
          testID={`command-palette-suggestion-${item.key}`}
          class="w-full min-w-0 flex-row items-center gap-2"
        >
          <UiIcon name="command" class="size-3.5 shrink-0 tint-muted-foreground" />
          <View class="min-w-0 flex-1 flex-row items-center">
            <Text class="shrink-0 text-xs text-muted-foreground">
              {item.prefix}
            </Text>
            <Text class="min-w-0 flex-1 truncate text-xs text-foreground">
              {item.name}
            </Text>
          </View>
          <Text
            class="shrink-0 truncate text-xs text-muted-foreground/70"
            style={{ maxWidth: 160 }}
          >
            {item.detail}
          </Text>
        </View>
      );
    }
    case "setting": {
      const item = entry.item;
      return (
        <View
          testID={`command-palette-setting-${item.id}`}
          class="w-full min-w-0 flex-row items-center gap-2"
        >
          <UiIcon name="settings" class="size-3.5 shrink-0 tint-muted-foreground" />
          <Text class="min-w-0 flex-1 truncate text-xs text-foreground">
            {item.title}
          </Text>
          <Badge
            variant="secondary"
            label={item.scopeLabel}
            class="shrink-0 px-1.5 py-0 text-[10px] leading-tight"
          />
          <Text
            class="shrink-0 truncate text-xs text-muted-foreground/70"
            style={{ maxWidth: 130 }}
          >
            {item.sectionLabel}
          </Text>
        </View>
      );
    }
  }
}

export function CommandPalette(props: CommandPaletteProps) {
  const activeKeybindings = props.keybindings ?? defaultKeybindingsStore;
  const searchState = signal<PaletteSearchState>(createPaletteSearchState(""));
  const actionError = signal<string | null>(null);
  const statusMessage = signal<string | null>(null);
  const actionBusy = signal<string | null>(null);
  const hasInteractedWithResults = signal(false);
  const threadsExpanded = signal(false);
  const searchSnapshot = signal<CrossEnvSearchSnapshot>(emptyCrossEnvSnapshot());
  const shownOrder = signal<ShownOrderState | null>(null);

  const searchCoordinator = new CrossEnvMessageSearchCoordinator();
  let commandRef: CommandRef | null = null;
  let savedFocusTarget: FocusableElementLike | null = null;
  let suppressFocusRestore = false;
  let wasOpen = false;

  const query = computed(() => searchState().query);
  const currentSubmenu = computed<PaletteSubmenuRef | null>(() =>
    activeSubmenuView(searchState()),
  );
  const isInSubmenu = computed(() => currentSubmenu() !== null);
  const actionsOnly = computed(
    () => !isInSubmenu() && isActionsOnlyQuery(query()),
  );
  const effectiveQuery = computed(() =>
    isInSubmenu() ? query() : effectiveSearchQuery(query()),
  );
  const foldedQuery = computed(() => foldSearchQuery(effectiveQuery()));
  const trimmedSearchQuery = computed(() => effectiveQuery().trim());
  const isEmptyRootQuery = computed(
    () => !isInSubmenu() && !actionsOnly() && foldedQuery() === "",
  );

  const focusCommand = () => {
    queueMicrotask(() => {
      commandRef?.focus();
    });
  };

  const setQuery = (next: string) => {
    if (next === query()) return;
    searchState.update((state) =>
      reducePaletteSearchState(state, { type: "query", query: next }),
    );
    hasInteractedWithResults.set(false);
    actionError.set(null);
    statusMessage.set(null);
  };

  const pushSubmenu = (view: PaletteSubmenuRef) => {
    searchState.update((state) =>
      reducePaletteSearchState(state, { type: "push", view }),
    );
    hasInteractedWithResults.set(false);
    actionError.set(null);
    statusMessage.set(null);
    focusCommand();
  };

  const popSubmenu = (): boolean => {
    if (!isInSubmenu()) return false;
    searchState.update((state) =>
      reducePaletteSearchState(state, { type: "back" }),
    );
    hasInteractedWithResults.set(false);
    actionError.set(null);
    statusMessage.set(null);
    focusCommand();
    return true;
  };

  const close = (options?: { readonly opensOverlay?: boolean }) => {
    if (options?.opensOverlay) {
      suppressFocusRestore = true;
    }
    props.onOpenChange(false);
  };

  const currentTheme = computed(() => props.registry.theme());
  const environmentEntries = computed(() => props.registry.allEnvironmentEntries());
  const environmentCount = computed(() => environmentEntries().length);
  const hasAnyThread = computed(() =>
    environmentEntries().some((entry) => entry.store.threads().length > 0),
  );

  const keybindingRules = computed(() => activeKeybindings.rules());
  const paletteShortcutLabel = computed(() =>
    resolveCommandShortcutLabel(keybindingRules(), "commandPalette.toggle"),
  );
  const settingsShortcutLabel = computed(() =>
    resolveCommandShortcutLabel(keybindingRules(), "settings.toggle"),
  );

  const activeContext = computed(() => {
    const environmentId = props.registry.activeEnvironmentId();
    const projectId = props.registry.activeProjectId();
    const threadId = props.registry.activeThreadId();
    if (environmentId === null) {
      return {
        environmentId: null as EnvironmentId | null,
        projectId: null as ProjectId | null,
        threadId: null as ThreadId | null,
        project: null,
        thread: null,
        connected: false,
      };
    }
    const store = props.registry.getStore(environmentId);
    const connected =
      store !== null &&
      (typeof store.connectionState === "function"
        ? store.connectionState() === "connected"
        : true);
    const project =
      store !== null && projectId !== null
        ? store.projects().find((item) => item.id === projectId) ?? null
        : null;
    const thread =
      store !== null && threadId !== null
        ? store.threads().find((item) => item.id === threadId) ?? null
        : null;
    return {
      environmentId,
      projectId,
      threadId,
      project,
      thread,
      connected,
    };
  });

  const selectThread = (item: PaletteThreadItem) => {
    props.registry.selectEnvironmentProjectThread(
      item.environmentId,
      item.projectId,
      item.threadId,
    );
    props.onOpenPage?.("chat");
    close();
  };

  const selectMessage = (item: AttributedSearchHit) => {
    props.onOpenPage?.("chat");
    if (props.onSelectSearchHit !== undefined) {
      props.onSelectSearchHit(
        item.environmentId,
        item.projectId,
        item.threadId,
        item.itemId,
      );
    } else {
      props.registry.selectEnvironmentProjectThread(
        item.environmentId,
        item.projectId,
        item.threadId,
      );
    }
    close();
  };

  const selectProject = (item: PaletteProjectItem) => {
    props.registry.selectEnvironmentProjectThread(
      item.environmentId,
      item.projectId,
      null,
    );
    props.onOpenPage?.("chat");
    close();
  };

  const selectSetting = (item: PaletteSettingsEntry) => {
    const ctx = activeContext();
    if (props.onOpenSettingsTarget !== undefined) {
      props.onOpenSettingsTarget({
        section: item.section,
        targetId: item.id,
        environmentId: ctx.environmentId,
        projectId:
          item.scope === "project" || item.scope === "project-or-environment"
            ? ctx.projectId
            : null,
      });
      close({ opensOverlay: true });
      return;
    }
    if (props.onOpenSettings !== undefined) {
      props.onOpenSettings();
      close({ opensOverlay: true });
      return;
    }
    statusMessage.set("Settings dialog is not available in this view.");
  };

  const createNewThreadInProject = async (
    environmentId: EnvironmentId,
    projectId: ProjectId,
    busyKey: string,
  ) => {
    if (actionBusy() !== null) return;
    const store = props.registry.getStore(environmentId);
    if (store === null) {
      actionError.set("The target environment is not connected.");
      return;
    }
    actionBusy.set(busyKey);
    actionError.set(null);
    statusMessage.set(null);
    try {
      const threadId = crypto.randomUUID();
      const modelSelection =
        props.registry.getPreferredModelForProject(environmentId, projectId) ??
        resolvePiModelSelection(store);
      await dispatchChecked(props.registry, environmentId, {
        type: "threadCreate",
        threadId,
        projectId,
        title: "New thread",
        modelSelection,
        runtimeMode: "full-access",
        interactionMode: "default",
        createdBy: "user",
        creationSource: "client",
        workspaceMode: "shared",
      });
      props.registry.selectEnvironmentProjectThread(
        environmentId,
        projectId,
        threadId,
      );
      props.onOpenPage?.("chat");
      close();
    } catch (error) {
      actionError.set(describeError(error));
    } finally {
      actionBusy.set(null);
    }
  };

  const createNewThread = async () => {
    const ctx = activeContext();
    if (ctx.environmentId === null || ctx.projectId === null) {
      actionError.set("Select a project before starting a new thread.");
      return;
    }
    await createNewThreadInProject(ctx.environmentId, ctx.projectId, "new-thread");
  };

  const runThreadCommand = async (
    busyKey: string,
    fn: (
      environmentId: EnvironmentId,
      threadId: ThreadId,
      projectId: ProjectId | null,
    ) => Promise<void>,
  ) => {
    if (actionBusy() !== null) return;
    const ctx = activeContext();
    if (ctx.environmentId === null || ctx.thread === null) {
      actionError.set("Open a thread before running thread actions.");
      return;
    }
    actionBusy.set(busyKey);
    actionError.set(null);
    statusMessage.set(null);
    try {
      await fn(ctx.environmentId, ctx.thread.id, ctx.thread.projectId);
    } catch (error) {
      actionError.set(describeError(error));
    } finally {
      actionBusy.set(null);
    }
  };

  const handleCopyText = async (label: string, value: string) => {
    actionError.set(null);
    try {
      const ok = await copyTextToClipboard(value);
      if (ok) {
        statusMessage.set(`Copied ${label}.`);
        toast.success(`Copied ${label}.`);
      } else {
        actionError.set(`Clipboard unavailable. ${label}: ${value}`);
        toast.error(`Clipboard unavailable for ${label}.`);
      }
    } catch (error) {
      actionError.set(describeError(error));
    }
  };

  const applyTheme = (mode: ThemePreference) => {
    actionError.set(null);
    try {
      void Promise.resolve(props.registry.setTheme(mode)).catch((error) =>
        actionError.set(describeError(error)),
      );
      close();
    } catch (error) {
      actionError.set(describeError(error));
    }
  };

  const buildThreadActionsList = (filterQuery: string): PaletteActionItem[] => {
    const ctx = activeContext();
    const availability = getThreadActionAvailability({
      thread: ctx.thread,
      connected: ctx.connected,
      busy: actionBusy() !== null,
    });
    const list: PaletteActionItem[] = [
      {
        key: availability.isPinned ? "thread-unpin" : "thread-pin",
        title: availability.isPinned ? "Unpin thread" : "Pin thread",
        detail: availability.canPin
          ? ctx.thread?.title ?? "Toggle pinned state"
          : availability.disabledReason ?? "Unavailable",
        keywords: "pin unpin star favorite stick thread",
        icon: "pin",
        disabled: !availability.canPin,
        disabledReason: availability.disabledReason,
        score: { quality: 0, score: 0, wholeName: false },
        run: () => {
          void runThreadCommand("thread-pin", async (envId, threadId) => {
            await dispatchChecked(props.registry, envId, {
              type: "threadUpdate",
              threadId,
              pinned: !availability.isPinned,
            });
            close();
          });
        },
      },
      {
        key: availability.isArchived ? "thread-unarchive" : "thread-archive",
        title: availability.isArchived ? "Unarchive thread" : "Archive thread",
        detail: availability.canArchive
          ? availability.isArchived
            ? "Restore thread to active list"
            : "Move thread to archive"
          : availability.disabledReason ?? "Unavailable",
        keywords: "archive unarchive restore hide thread",
        icon: "archive",
        disabled: !availability.canArchive,
        disabledReason: availability.disabledReason,
        score: { quality: 0, score: 0, wholeName: false },
        run: () => {
          const threadTitle = ctx.thread?.title ?? "thread";
          void runThreadCommand("thread-archive", async (envId, threadId) => {
            await dispatchChecked(props.registry, envId, {
              type: availability.isArchived ? "threadUnarchive" : "threadArchive",
              threadId,
            });
            if (!availability.isArchived) {
              showThreadArchivedUndoToast({
                registry: props.registry,
                environmentId: envId,
                threadId,
                title: threadTitle,
              });
            }
            close();
          });
        },
      },
      {
        key: "thread-fork",
        title: "Fork thread",
        detail: availability.canFork
          ? "Create a new thread branching from this conversation"
          : availability.disabledReason ?? "Unavailable",
        keywords: "fork clone branch duplicate thread",
        icon: "gitFork",
        disabled: !availability.canFork,
        disabledReason: availability.disabledReason,
        score: { quality: 0, score: 0, wholeName: false },
        run: () => {
          void runThreadCommand("thread-fork", async (envId, threadId, projectId) => {
            const newThreadId = crypto.randomUUID();
            await dispatchChecked(props.registry, envId, {
              type: "threadFork",
              sourceThreadId: threadId,
              newThreadId,
            });
            if (projectId !== null) {
              props.registry.selectEnvironmentProjectThread(
                envId,
                projectId,
                newThreadId,
              );
            }
            close();
          });
        },
      },
      {
        key: "thread-copy-id",
        title: "Copy thread ID",
        detail: availability.canCopyId
          ? ctx.thread?.id ?? ""
          : availability.disabledReason ?? "Unavailable",
        keywords: "copy thread id clipboard identifier",
        icon: "copy",
        disabled: !availability.canCopyId,
        disabledReason: availability.disabledReason,
        score: { quality: 0, score: 0, wholeName: false },
        run: () => {
          if (ctx.thread !== null) {
            void handleCopyText("thread ID", ctx.thread.id);
          }
        },
      },
      {
        key: "thread-copy-branch",
        title: "Copy branch name",
        detail: availability.canCopyBranch
          ? availability.branch ?? ""
          : availability.branchDisabledReason ?? "No branch attached",
        keywords: "copy git branch name clipboard",
        icon: "gitBranch",
        disabled: !availability.canCopyBranch,
        disabledReason: availability.branchDisabledReason,
        score: { quality: 0, score: 0, wholeName: false },
        run: () => {
          if (availability.branch !== null) {
            void handleCopyText("branch name", availability.branch);
          }
        },
      },
      {
        key: "thread-delete",
        title: "Delete thread…",
        detail: availability.canDelete
          ? "Permanently remove the current thread"
          : availability.deleteDisabledReason ?? "Unavailable",
        keywords: "delete remove trash thread",
        icon: "trash",
        danger: true,
        isSubmenu: true,
        disabled: !availability.canDelete,
        disabledReason: availability.deleteDisabledReason,
        score: { quality: 0, score: 0, wholeName: false },
        run: () => {
          if (!availability.canDelete || ctx.thread === null) return;
          pushSubmenu({
            id: "delete-thread-confirm",
            title: `Delete “${ctx.thread.title}”?`,
          });
        },
      },
    ];

    if (foldSearchQuery(filterQuery) === "") return list;
    const scored: PaletteActionItem[] = [];
    for (const item of list) {
      const score = scoreSearchTerms(filterQuery, item.title, item.keywords, item.detail);
      if (score !== null) {
        scored.push({ ...item, score });
      }
    }
    scored.sort(compareByScoreAndTitle);
    return scored;
  };

  const buildNewThreadInItems = (filterQuery: string): PaletteActionItem[] => {
    const items: PaletteActionItem[] = [];
    for (const entry of environmentEntries()) {
      const envName = entry.saved.displayName;
      for (const project of entry.store.projects()) {
        const score = scoreSearchTerms(
          filterQuery,
          project.title,
          project.workspaceRoot,
          envName,
        );
        if (foldSearchQuery(filterQuery) !== "" && score === null) continue;
        items.push({
          key: `new-thread-in:${entry.environmentId}:${project.id}`,
          title: project.title,
          detail: envName,
          keywords: `${project.title} ${project.workspaceRoot} ${envName}`,
          icon: "folder",
          disabled: actionBusy() !== null,
          disabledReason: actionBusy() !== null ? "Another action is in progress" : undefined,
          testID: `command-palette-new-thread-in-${project.id}`,
          score: score ?? { quality: 0, score: 0, wholeName: false },
          run: () => {
            void createNewThreadInProject(
              entry.environmentId,
              project.id,
              `new-thread-in:${project.id}`,
            );
          },
        });
      }
    }
    if (foldSearchQuery(filterQuery) !== "") {
      items.sort(compareByScoreAndTitle);
    }
    return items;
  };

  const buildThemeSubmenuItems = (filterQuery: string): PaletteActionItem[] => {
    const active = currentTheme();
    const items: PaletteActionItem[] = [];
    for (const option of THEME_MODE_OPTIONS) {
      const score = scoreSearchTerms(
        filterQuery,
        option.label,
        option.description,
        option.value,
        "theme appearance mode",
      );
      if (foldSearchQuery(filterQuery) !== "" && score === null) continue;
      items.push({
        key: `theme:${option.value}`,
        title: option.label,
        detail: option.description,
        keywords: `${option.label} ${option.description} ${option.value} theme`,
        icon: option.icon,
        disabled: false,
        current: active === option.value,
        swatchMode: option.value === "dark" ? "dark" : "light",
        swatchAll: option.value === "system",
        testID: `command-palette-theme-${option.value}`,
        score: score ?? { quality: 0, score: 0, wholeName: false },
        run: () => applyTheme(option.value),
      });
    }
    if (foldSearchQuery(filterQuery) !== "") {
      items.sort(compareByScoreAndTitle);
    }
    return items;
  };

  const buildDeleteConfirmItems = (): PaletteActionItem[] => {
    const ctx = activeContext();
    const availability = getThreadActionAvailability({
      thread: ctx.thread,
      connected: ctx.connected,
      busy: actionBusy() !== null,
    });
    return [
      {
        key: "delete-cancel",
        title: "Cancel",
        detail: "Keep this thread",
        keywords: "cancel back keep",
        icon: "x",
        disabled: false,
        testID: "command-palette-delete-cancel",
        score: { quality: 0, score: 0, wholeName: false },
        run: () => {
          popSubmenu();
        },
      },
      {
        key: "delete-confirm",
        title: "Confirm delete",
        detail:
          ctx.thread !== null
            ? `Permanently delete “${ctx.thread.title}”`
            : "No thread selected",
        keywords: "confirm delete remove permanent",
        icon: "trash",
        danger: true,
        disabled: !availability.canDelete,
        disabledReason: availability.deleteDisabledReason,
        testID: "command-palette-delete-confirm",
        score: { quality: 0, score: 0, wholeName: false },
        run: () => {
          void runThreadCommand("thread-delete", async (envId, threadId) => {
            await dispatchChecked(props.registry, envId, {
              type: "threadDelete",
              threadId,
            });
            props.registry.selectEnvironmentProjectThread(envId, ctx.projectId, null);
            close();
          });
        },
      },
    ];
  };

  const submenuItems = computed<PaletteActionItem[]>(() => {
    const view = currentSubmenu();
    if (view === null) return [];
    switch (view.id) {
      case "new-thread-in":
        return buildNewThreadInItems(query());
      case "change-theme":
        return buildThemeSubmenuItems(query());
      case "thread-actions":
        return buildThreadActionsList(query());
      case "delete-thread-confirm":
        return buildDeleteConfirmItems();
      default:
        return [];
    }
  });

  const baseRootActions = computed<PaletteActionItem[]>(() => {
    const theme = currentTheme();
    const ctx = activeContext();
    const hasActiveProject = ctx.environmentId !== null && ctx.projectId !== null;
    const hasAnyEnvironment = environmentCount() > 0;
    const hasAnyProject = environmentEntries().some(
      (entry) => entry.store.projects().length > 0,
    );
    const hasActiveThread = ctx.thread !== null;

    const actions: PaletteActionItem[] = [
      {
        key: "new-thread",
        title: "New thread in active project",
        detail:
          ctx.project !== null
            ? `Start a thread in ${ctx.project.title}`
            : "Select a project first",
        keywords: "new thread create start active project chat",
        icon: "squarePen",
        disabled: !hasActiveProject || actionBusy() !== null,
        disabledReason: !hasActiveProject
          ? "Select a project first"
          : "Another action is in progress",
        score: { quality: 0, score: 0, wholeName: false },
        run: () => {
          void createNewThread();
        },
      },
      {
        key: "new-thread-in",
        title: "New thread in…",
        detail: hasAnyProject
          ? "Choose a project across paired environments"
          : "Add a project first",
        keywords: "new thread in project choose pick create",
        icon: "plus",
        isSubmenu: true,
        disabled: !hasAnyProject || actionBusy() !== null,
        disabledReason: !hasAnyProject
          ? "Add a project first"
          : "Another action is in progress",
        score: { quality: 0, score: 0, wholeName: false },
        run: () => {
          pushSubmenu({ id: "new-thread-in", title: "New thread in…" });
        },
      },
    ];

    if (hasActiveThread) {
      actions.push({
        key: "thread-actions",
        title: "Thread actions…",
        detail: ctx.thread?.title ?? "Pin, archive, fork, copy, or delete",
        keywords: "thread actions pin archive fork copy delete",
        icon: "slidersHorizontal",
        isSubmenu: true,
        disabled: false,
        score: { quality: 0, score: 0, wholeName: false },
        run: () => {
          pushSubmenu({ id: "thread-actions", title: "Thread actions" });
        },
      });
    }

    actions.push(
      {
        key: "add-project",
        title: "Add project…",
        detail: hasAnyEnvironment
          ? "Connect a local repository or folder"
          : "Pair a server first",
        keywords: "add project open folder repository workspace create",
        icon: "folderOpen",
        disabled: !hasAnyEnvironment || props.onOpenAddProject === undefined,
        disabledReason: !hasAnyEnvironment
          ? "Pair a server first"
          : "Unavailable in this view",
        score: { quality: 0, score: 0, wholeName: false },
        run: () => {
          props.onOpenAddProject?.();
          close({ opensOverlay: true });
        },
      },
      {
        key: "new-scratch-project",
        title: "New scratch project",
        detail: hasAnyEnvironment
          ? "Create or open a temporary scratch workspace"
          : "Pair a server first",
        keywords: "new scratch project temporary sandbox workspace notes",
        icon: "sparkles",
        disabled: !hasAnyEnvironment || props.onCreateScratchProject === undefined,
        disabledReason: !hasAnyEnvironment
          ? "Pair a server first"
          : "Unavailable in this view",
        score: { quality: 0, score: 0, wholeName: false },
        run: () => {
          props.onCreateScratchProject?.();
          close({ opensOverlay: true });
        },
      },
      {
        key: "pair",
        title: "Pair machine",
        detail: "Connect another cgear-server by IP and invite code",
        keywords: "pair server machine add environment connect invite",
        icon: "server",
        disabled: props.onOpenPairing === undefined,
        disabledReason: "Unavailable in this view",
        score: { quality: 0, score: 0, wholeName: false },
        run: () => {
          props.onOpenPairing?.();
          close({ opensOverlay: true });
        },
      },
      {
        key: "toggle-inspector",
        title: "Toggle Inspector",
        detail: "Show or hide the right inspector panel",
        keywords: "inspector panel right changes files terminal toggle",
        icon: "panelRight",
        disabled: props.onToggleInspector === undefined,
        disabledReason: "Unavailable in this view",
        score: { quality: 0, score: 0, wholeName: false },
        run: () => {
          props.onToggleInspector?.();
          close();
        },
      },
      {
        key: "open-pull-requests",
        title: "Pull Requests",
        detail: "Browse open and recent pull requests across projects",
        keywords: "pull requests pr inbox reviews github forgejo",
        icon: "gitPullRequest",
        disabled: props.onOpenPage === undefined,
        disabledReason: "Unavailable in this view",
        score: { quality: 0, score: 0, wholeName: false },
        run: () => {
          props.onOpenPage?.("pull-requests");
          close();
        },
      },
      {
        key: "open-issues",
        title: "Issues",
        detail: "Browse open and recent issues across projects",
        keywords: "issues bugs tickets inbox github forgejo",
        icon: "circleDot",
        disabled: props.onOpenPage === undefined,
        disabledReason: "Unavailable in this view",
        score: { quality: 0, score: 0, wholeName: false },
        run: () => {
          props.onOpenPage?.("issues");
          close();
        },
      },
      {
        key: "open-settings",
        title: "Open Settings",
        detail: "Configure server defaults, MCP servers, scheduled tasks, and access",
        keywords: "settings preferences config server mcp scheduler access account",
        icon: "settings",
        shortcut: settingsShortcutLabel(),
        disabled: props.onOpenSettings === undefined,
        disabledReason: "Unavailable in this view",
        score: { quality: 0, score: 0, wholeName: false },
        run: () => {
          props.onOpenSettings?.();
          close({ opensOverlay: true });
        },
      },
      {
        key: "change-theme",
        title: "Change theme…",
        detail: `Current: ${theme}`,
        keywords: "theme appearance dark light system auto color palette",
        icon: theme === "dark" ? "moon" : theme === "light" ? "sun" : "monitor",
        isSubmenu: true,
        disabled: false,
        score: { quality: 0, score: 0, wholeName: false },
        run: () => {
          pushSubmenu({ id: "change-theme", title: "Change theme" });
        },
      },
      {
        key: "cycle-theme",
        title: "Cycle theme",
        detail: `Current: ${theme} → next: ${nextTheme(theme)}`,
        keywords: "theme appearance dark light system color cycle",
        icon: "refresh",
        disabled: false,
        score: { quality: 0, score: 0, wholeName: false },
        run: () => applyTheme(nextTheme(theme)),
      },
    );

    return actions;
  });

  const inlineThreadActionItems = computed<PaletteActionItem[]>(() => {
    if (isInSubmenu() || activeContext().thread === null) return [];
    const q = foldedQuery();
    if (q === "") return [];
    return buildThreadActionsList(effectiveQuery());
  });

  const actionItems = computed<PaletteActionItem[]>(() => {
    if (isInSubmenu()) return [];
    const q = foldedQuery();
    const base = baseRootActions();
    if (q === "") return base;
    const scoredBase: PaletteActionItem[] = [];
    for (const action of base) {
      const score = scoreSearchTerms(
        effectiveQuery(),
        action.title,
        action.keywords,
        action.detail,
      );
      if (score !== null) {
        scoredBase.push({ ...action, score });
      }
    }
    const combined = [...scoredBase, ...inlineThreadActionItems()];
    combined.sort((a, b) => {
      if (a.disabled !== b.disabled) return Number(a.disabled) - Number(b.disabled);
      return compareByScoreAndTitle(a, b);
    });
    return combined;
  });

  const nestedSuggestions = computed<FlattenedNestedSuggestion[]>(() => {
    if (isInSubmenu() || actionsOnly()) return [];
    const q = foldedQuery();
    if (q === "") return [];
    const topTitles = new Set(baseRootActions().map((item) => item.title));
    const parents: NestedSourceParent[] = [];
    const newThreadChildren = buildNewThreadInItems("").map((item) => ({
      key: item.key,
      title: item.title,
      detail: item.detail,
      keywords: item.keywords,
      disabled: item.disabled,
      disabledReason: item.disabledReason,
      run: item.run,
    }));
    if (newThreadChildren.length > 0) {
      parents.push({
        key: "new-thread-in",
        title: "New thread in…",
        children: newThreadChildren,
      });
    }
    parents.push({
      key: "change-theme",
      title: "Change theme",
      children: buildThemeSubmenuItems("").map((item) => ({
        key: item.key,
        title: item.title,
        detail: item.detail,
        keywords: item.keywords,
        disabled: item.disabled,
        disabledReason: item.disabledReason,
        run: item.run,
      })),
    });
    return buildNestedSearchSuggestions(parents, effectiveQuery(), topTitles, 6);
  });

  const threadItems = computed<PaletteThreadItem[]>(() => {
    if (isInSubmenu() || actionsOnly()) return [];
    const q = foldedQuery();
    const activeEnvId = props.registry.activeEnvironmentId();
    const activeThreadId = props.registry.activeThreadId();
    const items: PaletteThreadItem[] = [];
    for (const entry of environmentEntries()) {
      const environmentName = entry.saved.displayName;
      const storeActiveThreadId = entry.store.activeThreadId();
      const projectTitles = new Map(
        entry.store.projects().map((project) => [project.id, project.title] as const),
      );
      for (const thread of entry.store.threads()) {
        const isCurrent =
          entry.environmentId === activeEnvId && thread.id === activeThreadId;
        if (q === "" && !isDefaultVisiblePaletteThread(thread, { isCurrent })) {
          continue;
        }
        const projectTitle =
          thread.projectId !== null ? (projectTitles.get(thread.projectId) ?? "") : "Topic";
        const branch = thread.workspace?.branch ?? null;
        const score = scoreSearchTerms(
          effectiveQuery(),
          thread.title,
          projectTitle,
          environmentName,
          branch,
        );
        if (q !== "" && score === null) continue;
        items.push({
          key: `${entry.environmentId}:${thread.id}`,
          environmentId: entry.environmentId,
          projectId: thread.projectId,
          threadId: thread.id,
          title: thread.title,
          projectTitle,
          environmentName,
          branch,
          status: threadStatusMeta(thread.status),
          pinned: thread.pinnedAt !== undefined && thread.pinnedAt !== null,
          unread: isThreadUnreadEffective(thread, thread.id === storeActiveThreadId),
          isCurrent,
          score: score ?? { quality: 0, score: 0, wholeName: false },
        });
      }
    }
    if (q !== "") {
      items.sort((a, b) => {
        if (a.isCurrent !== b.isCurrent) return Number(a.isCurrent) - Number(b.isCurrent);
        return compareByScoreAndTitle(a, b);
      });
    }
    return items;
  });

  const orderedMessageItems = computed<AttributedSearchHit[]>(() => {
    if (isInSubmenu() || actionsOnly()) return [];
    const snap = searchSnapshot();
    if (trimmedSearchQuery().length < 2 || snap.query !== trimmedSearchQuery()) {
      return [];
    }
    return applyShownOrder(snap.hits, shownOrder());
  });

  const messageSectionLabel = computed(() => {
    const snap = searchSnapshot();
    return formatMessageSectionLabel({
      query: trimmedSearchQuery(),
      count: orderedMessageItems().length,
      loading: snap.loading,
      failedCount: snap.failedCount,
      offlineCount: snap.offlineCount,
      envCount: snap.entries.length,
    });
  });

  const projectItems = computed<PaletteProjectItem[]>(() => {
    if (isInSubmenu() || actionsOnly()) return [];
    const q = foldedQuery();
    const items: PaletteProjectItem[] = [];
    for (const entry of environmentEntries()) {
      const environmentName = entry.saved.displayName;
      for (const project of entry.store.projects()) {
        const score = scoreSearchTerms(
          effectiveQuery(),
          project.title,
          project.workspaceRoot,
          environmentName,
        );
        if (q !== "" && score === null) continue;
        items.push({
          key: `${entry.environmentId}:${project.id}`,
          environmentId: entry.environmentId,
          projectId: project.id,
          title: project.title,
          workspaceRoot: project.workspaceRoot,
          environmentName,
          score: score ?? { quality: 0, score: 0, wholeName: false },
        });
      }
    }
    if (q !== "") {
      items.sort(compareByScoreAndTitle);
    }
    return items;
  });

  const settingsItems = computed<PaletteSettingsEntry[]>(() => {
    if (isInSubmenu() || actionsOnly()) return [];
    return buildPaletteSettingsItems(effectiveQuery(), environmentCount() > 0, 8);
  });

  const paletteEntries = computed<PaletteEntry[]>(() => {
    if (isInSubmenu()) {
      return submenuItems().map((item) => ({
        id: `sub:${item.key}`,
        kind: "submenu-action" as const,
        item,
        label: item.title,
        keywords: splitCommandKeywords(item.keywords, item.detail),
        group: null,
        disabled: item.disabled,
        disabledReason: item.disabledReason,
        checked: item.current === true,
        run: item.run,
      }));
    }

    const entries: PaletteEntry[] = [];
    const threads = threadItems();
    if (threads.length > 0) {
      if (isEmptyRootQuery()) {
        const expanded = threadsExpanded();
        entries.push({
          id: COMMAND_PALETTE_THREADS_TOGGLE_ID,
          kind: "threads-toggle",
          count: () => threadItems().length,
          expanded: () => threadsExpanded(),
          label: `Threads (${threads.length})`,
          keywords: ["threads", "conversations", "expand", "collapse", "show", "hide"],
          group: null,
          disabled: false,
          run: () => {
            threadsExpanded.update((prev) => !prev);
            focusCommand();
          },
        });
        if (expanded) {
          for (const item of threads) {
            entries.push({
              id: `thread:${item.key}`,
              kind: "thread",
              item,
              label: item.title,
              keywords: splitCommandKeywords(item.projectTitle, item.environmentName, item.branch),
              group: null,
              disabled: false,
              checked: item.isCurrent,
              run: () => selectThread(item),
            });
          }
        }
      } else {
        const group = `Threads (${threads.length})`;
        for (const item of threads) {
          entries.push({
            id: `thread:${item.key}`,
            kind: "thread",
            item,
            label: item.title,
            keywords: splitCommandKeywords(item.projectTitle, item.environmentName, item.branch),
            group,
            disabled: false,
            checked: item.isCurrent,
            run: () => selectThread(item),
          });
        }
      }
    }

    const messages = orderedMessageItems();
    if (messages.length > 0) {
      const group = messageSectionLabel();
      for (const item of messages) {
        entries.push({
          id: `message:${item.key}`,
          kind: "message",
          item,
          label: item.threadTitle,
          keywords: splitCommandKeywords(item.snippet, item.environmentName),
          group,
          disabled: false,
          run: () => selectMessage(item),
        });
      }
    }

    const projects = projectItems();
    if (projects.length > 0) {
      const group = `Projects (${projects.length})`;
      for (const item of projects) {
        entries.push({
          id: `project:${item.key}`,
          kind: "project",
          item,
          label: item.title,
          keywords: splitCommandKeywords(item.workspaceRoot, item.environmentName),
          group,
          disabled: false,
          run: () => selectProject(item),
        });
      }
    }

    const suggestions = nestedSuggestions();
    if (suggestions.length > 0) {
      for (const item of suggestions) {
        entries.push({
          id: `suggestion:${item.key}`,
          kind: "suggestion",
          item,
          label: item.title,
          keywords: splitCommandKeywords(item.detail),
          group: "Suggestions",
          disabled: item.disabled,
          disabledReason: item.disabledReason,
          run: item.run,
        });
      }
    }

    const settings = settingsItems();
    if (settings.length > 0) {
      const group = `Settings (${settings.length})`;
      for (const item of settings) {
        entries.push({
          id: `setting:${item.id}`,
          kind: "setting",
          item,
          label: item.title,
          keywords: splitCommandKeywords(item.sectionLabel, item.scopeLabel, item.description),
          group,
          disabled: false,
          run: () => selectSetting(item),
        });
      }
    }

    const actions = actionItems();
    if (actions.length > 0) {
      for (const item of actions) {
        entries.push({
          id: `action:${item.key}`,
          kind: "action",
          item,
          label: item.title,
          keywords: splitCommandKeywords(item.keywords, item.detail),
          group: "Quick actions",
          disabled: item.disabled,
          disabledReason: item.disabledReason,
          checked: item.current === true,
          run: item.run,
        });
      }
    }

    return entries;
  });

  const paletteList = computed(() => buildCommandPaletteItems(paletteEntries()));

  const handleSelectCommand = (id: string) => {
    const entry = paletteList().byId.get(id);
    if (!entry) return;
    if (entry.disabled) {
      if (entry.disabledReason) {
        statusMessage.set(entry.disabledReason);
      }
      return;
    }
    hasInteractedWithResults.set(true);
    entry.run();
  };

  const handleHighlightChange = (highlighted: string | null) => {
    const firstEnabled = paletteList().firstEnabledId;
    if (highlighted !== null && highlighted !== firstEnabled) {
      hasInteractedWithResults.set(true);
    }
  };

  const handleEscape = () => {
    if (popSubmenu()) return;
    close();
  };

  const finalizeClose = () => {
    if (!wasOpen) return;
    wasOpen = false;
    const target = props.returnFocusTo?.() ?? savedFocusTarget;
    savedFocusTarget = null;
    const shouldRestore = shouldRestoreFocusOnClose({
      suppressFocusRestore,
      hasTarget: target !== null,
    });
    suppressFocusRestore = false;
    searchState.set(createPaletteSearchState(""));
    actionError.set(null);
    statusMessage.set(null);
    hasInteractedWithResults.set(false);
    threadsExpanded.set(false);
    shownOrder.set(null);
    searchSnapshot.set(searchCoordinator.cancel());
    if (shouldRestore) {
      queueMicrotask(() => {
        restoreFocusTarget(target);
      });
    }
  };

  // Focus capture/restore lifecycle.
  effect(() => {
    const open = props.open;
    if (open && !wasOpen) {
      wasOpen = true;
      suppressFocusRestore = false;
      savedFocusTarget = props.returnFocusTo?.() ?? captureActiveElement();
      searchState.set(createPaletteSearchState(""));
      actionError.set(null);
      statusMessage.set(null);
      hasInteractedWithResults.set(false);
      threadsExpanded.set(false);
      shownOrder.set(null);
      focusCommand();
    } else if (!open && wasOpen) {
      finalizeClose();
    }
  });

  cleanup(() => {
    finalizeClose();
  });

  // Bind Backspace to pop submenu ONLY while inside a submenu with an empty query.
  effect(() => {
    if (!props.open || !isInSubmenu() || query() !== "") return;
    const unbindBack = keymap.bind(
      "backspace",
      () => {
        popSubmenu();
      },
      { when: "always", repeat: false, overFocused: true },
    );
    cleanup(() => unbindBack());
  });

  // Cross-environment message search with strict generation & AbortController isolation.
  effect(() => {
    const open = props.open;
    const inSubmenu = isInSubmenu();
    const onlyActions = actionsOnly();
    const trimmed = trimmedSearchQuery();
    const envDescriptors = environmentEntries().map((entry) => ({
      environmentId: entry.environmentId,
      environmentName: entry.saved.displayName,
      connectionState:
        typeof entry.store.connectionState === "function"
          ? entry.store.connectionState()
          : ("connected" as const),
    }));

    if (!open || inSubmenu || onlyActions || trimmed.length < 2 || envDescriptors.length === 0) {
      searchSnapshot.set(searchCoordinator.cancel());
      shownOrder.set(null);
      return;
    }

    const targets = resolveMessageSearchTargets(envDescriptors);
    const dispatch = searchCoordinator.begin(trimmed, targets);
    searchSnapshot.set(dispatch.snapshot);
    shownOrder.set(nextShownOrder(null, trimmed, [], false));

    if (dispatch.targets.length === 0) {
      return;
    }

    const debounceMs = props.searchDebounceMs ?? DEFAULT_SEARCH_DEBOUNCE_MS;
    const timer = setTimeout(() => {
      for (const target of dispatch.targets) {
        if (!searchCoordinator.isCurrent(dispatch.generation, dispatch.query, target.signal)) {
          continue;
        }
        void props.registry
          .searchThreads(
            target.environmentId,
            dispatch.query,
            undefined,
            target.signal,
          )
          .then((result) => {
            const next = searchCoordinator.recordSuccess(
              dispatch.generation,
              dispatch.query,
              target.environmentId,
              target.environmentName,
              result.hits,
              target.signal,
            );
            if (next === null) return;
            searchSnapshot.set(next);
            shownOrder.update((prev) =>
              nextShownOrder(
                prev,
                dispatch.query,
                next.hits.map((hit) => hit.key),
                hasInteractedWithResults() || next.settled,
              ),
            );
          })
          .catch((error) => {
            const next = searchCoordinator.recordError(
              dispatch.generation,
              dispatch.query,
              target.environmentId,
              target.environmentName,
              describeError(error),
              target.signal,
            );
            if (next === null) return;
            searchSnapshot.set(next);
          });
      }
    }, debounceMs);

    cleanup(() => {
      clearTimeout(timer);
      searchCoordinator.cancel();
    });
  });

  const hasMessageSection = computed(() => {
    if (isInSubmenu() || actionsOnly()) return false;
    const snap = searchSnapshot();
    if (trimmedSearchQuery().length < 2) return false;
    return (
      orderedMessageItems().length > 0 ||
      snap.loading ||
      snap.failedCount > 0 ||
      snap.offlineCount > 0
    );
  });

  const inputPlaceholder = computed(() => {
    const view = currentSubmenu();
    if (view !== null) {
      return `Filter ${view.title.replace(/(\.\.\.|…)$/u, "")}…`;
    }
    if (actionsOnly()) {
      return "Filter actions…";
    }
    return "Search threads, projects, settings, and actions… (type > for actions)";
  });

  const isMessageLoading = computed(
    () => !isInSubmenu() && !actionsOnly() && searchSnapshot().loading,
  );

  return (
    <Dialog
      open={props.open}
      animation="fade"
      role="dialog"
      accessibilityLabel="Command palette"
      closeOnEscape={false}
      onCancel={handleEscape}
      onOpenChange={({ open }) => {
        if (!open && isInSubmenu()) {
          popSubmenu();
          return;
        }
        props.onOpenChange(open);
      }}
      backdropClass="bg-black/40"
      class="m-auto w-full max-w-xl overflow-hidden rounded-xl border border-border/80 bg-popover text-popover-foreground shadow-xl"
    >
      <View class="flex-col overflow-hidden" style={{ height: 460 }}>
        <Command
          ref={(el) => {
            commandRef = el;
          }}
          testID="command-palette"
          items={paletteList().items}
          query={query()}
          onQueryChange={({ query: next }) => setQuery(next)}
          filterable={false}
          searchable
          autoFocus={props.open}
          loading={isMessageLoading()}
          separator
          placeholder={inputPlaceholder()}
          accessibilityLabel="Command palette"
          searchAccessibilityLabel="Search threads, projects, settings, and actions"
          onSelect={({ id }) => handleSelectCommand(id)}
          onHighlightChange={({ highlighted }) => handleHighlightChange(highlighted)}
          onCancel={handleEscape}
          class="flex-1 min-h-0 flex flex-col overflow-hidden bg-popover text-popover-foreground"
          searchBarClass={COMMAND_SEARCH_BAR_CLASS}
          searchClass={COMMAND_SEARCH_CLASS}
          listClass={COMMAND_LIST_CLASS}
          itemClass={COMMAND_ITEM_CLASS}
          groupClass={COMMAND_GROUP_CLASS}
          separatorClass={COMMAND_SEPARATOR_CLASS}
          header={
            <If when={!isInSubmenu() && environmentCount() === 0}>
              <View class="shrink-0 px-3 pt-2.5">
                <Alert variant="default" class="grid-cols-[1rem_1fr] gap-x-3 py-2">
                  <UiIcon name="info" class="size-4 shrink-0 translate-y-0.5 text-current" />
                  <AlertDescription
                    description="No machines paired yet. Pair a machine to browse its projects and threads here."
                    class="text-xs"
                  />
                </Alert>
              </View>
            </If>
          }
          searchPrefix={
            <View class="shrink-0 flex-row items-center gap-2">
              <If when={isInSubmenu()}>
                <UiIconButton
                  icon="arrowLeft"
                  size="xs"
                  onPress={() => {
                    popSubmenu();
                  }}
                  accessibilityLabel="Back to command palette"
                  testID="command-palette-back"
                />
                <Badge
                  variant="secondary"
                  label={currentSubmenu()?.title ?? ""}
                  testID="command-palette-submenu-title"
                  class="shrink-0 px-1.5 py-0.5 text-[11px] font-medium"
                />
              </If>
              <If when={!isInSubmenu()}>
                <UiIcon name="search" class="size-3.5 shrink-0 tint-muted-foreground" />
              </If>
            </View>
          }
          searchSuffix={
            <View class="shrink-0 flex-row items-center gap-1.5">
              <If when={isMessageLoading()}>
                <Spinner class="size-3 text-muted-foreground" />
              </If>
              <UiIconButton
                icon="x"
                size="xs"
                accessibilityLabel="Close command palette"
                onPress={() => close()}
                testID="command-palette-close"
              />
            </View>
          }
          renderGroup={({ heading }) => (
            <View class="flex-row items-center gap-1.5">
              <If when={heading.startsWith("Messages") && searchSnapshot().loading}>
                <Spinner class="size-3 text-muted-foreground" />
              </If>
              <Text
                class="text-[11px] font-medium text-muted-foreground"
                testID={
                  heading.startsWith("Messages")
                    ? "command-palette-message-status"
                    : undefined
                }
              >
                {heading}
              </Text>
            </View>
          )}
          renderItem={(entry) =>
            renderPaletteEntry(untracked(() => paletteList().byId.get(entry.id)))
          }
          empty={
            <Empty class="py-10">
              <EmptyHeader>
                <EmptyMedia variant="icon"><UiIcon name="search" class="size-6 shrink-0 text-foreground" /></EmptyMedia>
                <EmptyTitle
                  title={
                    query().trim() === ""
                      ? isInSubmenu()
                        ? "No items available"
                        : "No threads or projects yet"
                      : actionsOnly()
                        ? "No matching actions"
                        : "No matching results"
                  }
                />
                <EmptyDescription
                  description={
                    query().trim() === ""
                      ? isInSubmenu()
                        ? "Nothing to choose in this submenu right now."
                        : "Projects and threads appear here once a paired machine connects."
                      : actionsOnly()
                        ? `No matching actions for “${trimmedSearchQuery()}”.`
                        : `No matches for “${trimmedSearchQuery()}”.`
                  }
                />
              </EmptyHeader>
            </Empty>
          }
          footer={
            <View class="shrink-0 flex-col">
              <If when={actionError() !== null}>
                <View class="px-3 pb-2" testID="command-palette-error">
                  <Alert variant="destructive" class="grid-cols-[1rem_1fr] gap-x-3 py-1.5">
                    <UiIcon name="alertCircle" class="size-4 shrink-0 translate-y-0.5 text-current" />
                    <AlertDescription description={actionError() ?? ""} class="text-xs" />
                  </Alert>
                </View>
              </If>
              <If when={statusMessage() !== null}>
                <View class="px-3 pb-2" testID="command-palette-status">
                  <Alert variant="default" class="grid-cols-[1rem_1fr] gap-x-3 py-1.5">
                    <UiIcon name="info" class="size-4 shrink-0 translate-y-0.5 text-current" />
                    <AlertDescription description={statusMessage() ?? ""} class="text-xs" />
                  </Alert>
                </View>
              </If>
              <If when={hasMessageSection() && orderedMessageItems().length === 0}>
                <View class="flex-row items-center gap-1.5 px-3 pb-2">
                  <If when={searchSnapshot().loading}>
                    <Spinner class="size-3 text-muted-foreground" />
                  </If>
                  <Text
                    class="text-[11px] font-medium text-muted-foreground"
                    testID="command-palette-message-status"
                  >
                    {messageSectionLabel()}
                  </Text>
                </View>
              </If>
              <If
                when={
                  !isInSubmenu() &&
                  query().trim() === "" &&
                  !hasAnyThread() &&
                  projectItems().length === 0 &&
                  paletteList().items.length > 0
                }
              >
                <Text class="px-3 pb-2 text-xs text-muted-foreground">
                  Projects and threads appear here once a paired machine connects.
                </Text>
              </If>
              <Separator />
              <View class="flex-row items-center justify-between px-3 py-1.5">
                <View class="flex-row items-center gap-3">
                  <KbdGroup class="gap-1">
                    <Kbd key="↑↓" class="h-4 px-1 font-mono text-[10px]" />
                    <Text class="text-[11px] text-muted-foreground">Navigate</Text>
                  </KbdGroup>
                  <KbdGroup class="gap-1">
                    <Kbd key="↵" class="h-4 px-1 font-mono text-[10px]" />
                    <Text class="text-[11px] text-muted-foreground">Select</Text>
                  </KbdGroup>
                  <If when={isInSubmenu()}>
                    <KbdGroup class="gap-1">
                      <Kbd key="⌫" class="h-4 px-1 font-mono text-[10px]" />
                      <Text class="text-[11px] text-muted-foreground">Back</Text>
                    </KbdGroup>
                  </If>
                </View>
                <View class="flex-row items-center gap-2">
                  <If when={!isInSubmenu() && paletteShortcutLabel() !== null}>
                    <Kbd
                      key={paletteShortcutLabel() ?? ""}
                      class="h-4 px-1 font-mono text-[10px]"
                    />
                  </If>
                  <KbdGroup class="gap-1">
                    <Kbd key="Esc" class="h-4 px-1 font-mono text-[10px]" />
                    <Text class="text-[11px] text-muted-foreground">
                      {isInSubmenu() ? "Back" : "Close"}
                    </Text>
                  </KbdGroup>
                </View>
              </View>
            </View>
          }
        />
      </View>
    </Dialog>
  );
}
