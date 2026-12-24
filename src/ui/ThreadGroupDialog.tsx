import { computed, effect, Scroll, signal, Text, View } from "nsh";
import { Button, Dialog, Input } from "nsh/base";

import type { EnvironmentId, ThreadGroup, ThreadShell } from "../contracts";
import type { ClientRegistry } from "../runtime";
import { ICONS, UiIcon, UiIconButton, type IconName } from "./icons";
import { describeError } from "./logic";
import { UiButton, UiErrorBanner } from "./primitives";

// Upstream reference: /tmp/t3code@739704f1
// - apps/web/src/components/ThreadGroupDialog.tsx
// - apps/web/src/components/ThreadGroupIconEditor.tsx

export const MAX_THREAD_GROUP_NAME_LENGTH = 80;

export interface ThreadGroupColorPreset {
  readonly id: string;
  readonly label: string;
  readonly dotClass: string;
  readonly pillClass: string;
  readonly textClass: string;
  readonly tintClass: string;
}

export const THREAD_GROUP_COLORS: readonly ThreadGroupColorPreset[] = [
  {
    id: "slate",
    label: "Slate",
    dotClass: "bg-slate-500",
    pillClass: "border-slate-500/25 bg-slate-500/10",
    textClass: "text-slate-700 dark:text-slate-300",
    tintClass: "tint-slate-600 dark:tint-slate-300",
  },
  {
    id: "blue",
    label: "Blue",
    dotClass: "bg-sky-500",
    pillClass: "border-sky-500/25 bg-sky-500/10",
    textClass: "text-sky-700 dark:text-sky-300",
    tintClass: "tint-sky-600 dark:tint-sky-300",
  },
  {
    id: "emerald",
    label: "Green",
    dotClass: "bg-emerald-500",
    pillClass: "border-emerald-500/25 bg-emerald-500/10",
    textClass: "text-emerald-700 dark:text-emerald-300",
    tintClass: "tint-emerald-600 dark:tint-emerald-300",
  },
  {
    id: "amber",
    label: "Amber",
    dotClass: "bg-amber-500",
    pillClass: "border-amber-500/30 bg-amber-500/10",
    textClass: "text-amber-800 dark:text-amber-300",
    tintClass: "tint-amber-600 dark:tint-amber-300",
  },
  {
    id: "rose",
    label: "Rose",
    dotClass: "bg-rose-500",
    pillClass: "border-rose-500/25 bg-rose-500/10",
    textClass: "text-rose-700 dark:text-rose-300",
    tintClass: "tint-rose-600 dark:tint-rose-300",
  },
  {
    id: "violet",
    label: "Violet",
    dotClass: "bg-violet-500",
    pillClass: "border-violet-500/25 bg-violet-500/10",
    textClass: "text-violet-700 dark:text-violet-300",
    tintClass: "tint-violet-600 dark:tint-violet-300",
  },
  {
    id: "cyan",
    label: "Cyan",
    dotClass: "bg-cyan-500",
    pillClass: "border-cyan-500/25 bg-cyan-500/10",
    textClass: "text-cyan-700 dark:text-cyan-300",
    tintClass: "tint-cyan-600 dark:tint-cyan-300",
  },
];

export const THREAD_GROUP_ICONS: readonly IconName[] = [
  "folder",
  "sparkles",
  "target",
  "bot",
  "gitBranch",
  "star",
  "bookmark",
  "wrench",
  "terminal",
  "fileCode",
  "server",
  "clock",
];

export interface ThreadGroupTarget {
  readonly environmentId: EnvironmentId;
  readonly thread: ThreadShell;
}

export interface ThreadGroupSummary {
  readonly group: ThreadGroup;
  readonly lowercaseName: string;
  readonly memberCount: number;
}

export type ThreadGroupDialogRequest =
  | { readonly kind: "add"; readonly threads: readonly ThreadGroupTarget[] }
  | {
      readonly kind: "rename" | "dissolve";
      readonly threads: readonly ThreadGroupTarget[];
      readonly group: ThreadGroup;
    };

export function normalizeThreadGroupName(raw: string): string | null {
  const trimmed = raw.trim();
  if (trimmed === "" || trimmed.length > MAX_THREAD_GROUP_NAME_LENGTH) {
    return null;
  }
  return trimmed;
}

export function resolveThreadGroupColorPreset(color?: string): ThreadGroupColorPreset {
  if (color !== undefined && color.trim() !== "") {
    const match = THREAD_GROUP_COLORS.find((preset) => preset.id === color);
    if (match !== undefined) return match;
  }
  return THREAD_GROUP_COLORS[0]!;
}

export function resolveThreadGroupIcon(icon?: string): IconName | null {
  if (icon === undefined || icon.trim() === "") return null;
  return icon in ICONS ? (icon as IconName) : null;
}

export function collectExistingThreadGroups(
  threadsByEnv: ReadonlyMap<EnvironmentId, readonly ThreadShell[]>,
): ThreadGroupSummary[] {
  const byId = new Map<string, ThreadGroupSummary>();
  for (const threads of threadsByEnv.values()) {
    for (const thread of threads) {
      const group = thread.group;
      if (group === undefined) continue;
      const existing = byId.get(group.id);
      if (existing !== undefined) {
        const mergedGroup: ThreadGroup = {
          id: existing.group.id,
          name: existing.group.name,
          ...(existing.group.icon !== undefined
            ? { icon: existing.group.icon }
            : group.icon !== undefined
              ? { icon: group.icon }
              : {}),
          ...(existing.group.color !== undefined
            ? { color: existing.group.color }
            : group.color !== undefined
              ? { color: group.color }
              : {}),
        };
        byId.set(group.id, {
          group: mergedGroup,
          lowercaseName: mergedGroup.name.toLowerCase(),
          memberCount: existing.memberCount + 1,
        });
      } else {
        byId.set(group.id, {
          group: { ...group },
          lowercaseName: group.name.toLowerCase(),
          memberCount: 1,
        });
      }
    }
  }
  return Array.from(byId.values()).sort((a, b) =>
    a.lowercaseName.localeCompare(b.lowercaseName),
  );
}

export function filterThreadGroups(
  groups: readonly ThreadGroupSummary[],
  query: string,
): ThreadGroupSummary[] {
  const normalized = query.trim().toLowerCase();
  if (normalized === "") return [...groups];
  return groups.filter((entry) => entry.lowercaseName.includes(normalized));
}

export function buildThreadGroupPayload(input: {
  id: string;
  name: string;
  icon?: string | null;
  color?: string | null;
}): ThreadGroup | null {
  const normalizedName = normalizeThreadGroupName(input.name);
  if (normalizedName === null || input.id.trim() === "") return null;
  const group: ThreadGroup = {
    id: input.id.trim(),
    name: normalizedName,
  };
  if (typeof input.icon === "string" && input.icon.trim() !== "") {
    group.icon = input.icon.trim();
  }
  if (typeof input.color === "string" && input.color.trim() !== "") {
    group.color = input.color.trim();
  }
  return group;
}

export interface ThreadGroupDialogProps {
  registry: ClientRegistry;
  request: ThreadGroupDialogRequest | null;
  existingGroups: readonly ThreadGroupSummary[];
  allMembersForGroup?: (groupId: string) => ThreadGroupTarget[];
  onClose: () => void;
}

export function ThreadGroupDialog(props: ThreadGroupDialogProps) {
  const name = signal("");
  const selectedIcon = signal<IconName | null>(null);
  const selectedColor = signal<string | null>(null);
  const busy = signal(false);
  const error = signal<string | null>(null);
  const pendingTargets = signal<readonly ThreadGroupTarget[]>([]);
  const offeredGroups = signal<readonly ThreadGroupSummary[]>([]);
  let lastRequest: ThreadGroupDialogRequest | null = null;

  effect(() => {
    const req = props.request;
    if (req === lastRequest) return;
    lastRequest = req;
    if (req === null) {
      busy.set(false);
      error.set(null);
      pendingTargets.set([]);
      offeredGroups.set([]);
      return;
    }
    error.set(null);
    busy.set(false);
    offeredGroups.set([...props.existingGroups]);
    if (req.kind === "rename") {
      name.set(req.group.name);
      selectedIcon.set(resolveThreadGroupIcon(req.group.icon));
      selectedColor.set(req.group.color ?? null);
      pendingTargets.set([]);
    } else if (req.kind === "dissolve") {
      name.set(req.group.name);
      selectedIcon.set(resolveThreadGroupIcon(req.group.icon));
      selectedColor.set(req.group.color ?? null);
      pendingTargets.set([]);
    } else {
      name.set("");
      selectedIcon.set(null);
      selectedColor.set(null);
      pendingTargets.set([...req.threads]);
    }
  });

  const isRename = computed(() => props.request?.kind === "rename");
  const isDissolve = computed(() => props.request?.kind === "dissolve");
  const isAdd = computed(() => props.request?.kind === "add");

  const normalizedName = computed(() => normalizeThreadGroupName(name()));

  const namedExistingGroup = computed(() => {
    if (!isAdd()) return undefined;
    const current = normalizedName();
    if (current === null) return undefined;
    const lower = current.toLowerCase();
    return offeredGroups().find((entry) => entry.lowercaseName === lower)?.group;
  });

  const matchingGroups = computed(() => {
    const req = props.request;
    if (req === null || req.kind !== "add") return [];
    const filtered = filterThreadGroups(offeredGroups(), name());
    return filtered.filter((entry) =>
      req.threads.some((target) => target.thread.group?.id !== entry.group.id),
    );
  });

  const titleText = computed(() => {
    if (isRename()) return "Edit group";
    if (isDissolve()) return "Ungroup threads";
    return "Add to group";
  });

  const descriptionText = computed(() => {
    if (isRename()) return "Change the group's name, icon, and color.";
    if (isDissolve()) return "Threads stay in their current lists.";
    return "Choose an existing group or create a new one.";
  });

  const submitLabel = computed(() => {
    if (busy()) return "Saving…";
    if (isDissolve()) return "Ungroup threads";
    if (isRename()) return "Save";
    return namedExistingGroup() !== undefined ? "Add to group" : "Create group";
  });

  const previewPreset = computed(() =>
    resolveThreadGroupColorPreset(selectedColor() ?? undefined),
  );

  const previewName = computed(() => {
    const req = props.request;
    const trimmed = name().trim();
    if (trimmed !== "") return trimmed;
    if (req !== null && req.kind !== "add") return req.group.name;
    return "Group name";
  });

  const apply = async (targetGroup: ThreadGroup | null) => {
    const req = props.request;
    if (req === null || busy()) return;
    busy.set(true);
    error.set(null);

    const targets =
      req.kind === "add"
        ? pendingTargets()
        : (props.allMembersForGroup?.(req.group.id) ?? req.threads);

    const results = await Promise.all(
      targets.map(async (target) => {
        try {
          const receipt = await props.registry.setThreadGroup(
            target.environmentId,
            target.thread.id,
            targetGroup,
            target.thread.group?.id,
          );
          if (receipt.status !== "accepted") {
            return {
              target,
              error: receipt.error ?? "The server rejected updating the thread group.",
            };
          }
          return null;
        } catch (err) {
          return { target, error: describeError(err) };
        }
      }),
    );

    const failures = results.filter(
      (item): item is { target: ThreadGroupTarget; error: string } => item !== null,
    );

    if (failures.length === 0) {
      busy.set(false);
      props.onClose();
      return;
    }

    if (req.kind === "add") {
      pendingTargets.set(failures.map((item) => item.target));
    }
    const firstError = failures[0]!.error;
    error.set(
      failures.length === 1
        ? `Could not update thread: ${firstError}`
        : `Could not update ${failures.length} threads: ${firstError}`,
    );
    busy.set(false);
  };

  const submit = () => {
    const req = props.request;
    if (req === null || busy()) return;
    if (req.kind === "dissolve") {
      void apply(null);
      return;
    }
    const currentName = normalizedName();
    if (currentName === null) return;
    if (req.kind === "rename") {
      const updated = buildThreadGroupPayload({
        id: req.group.id,
        name: currentName,
        icon: selectedIcon(),
        color: selectedColor(),
      });
      if (updated !== null) void apply(updated);
      return;
    }
    const existing = namedExistingGroup();
    if (existing !== undefined) {
      void apply(existing);
      return;
    }
    const created = buildThreadGroupPayload({
      id: crypto.randomUUID(),
      name: currentName,
      icon: selectedIcon(),
      color: selectedColor(),
    });
    if (created !== null) void apply(created);
  };

  const dialogHeight = computed(() => {
    if (isDissolve()) return 196;
    if (isRename()) return 420;
    return 440;
  });

  return (
    <Dialog
      open={props.request !== null}
      onClose={() => {
        if (!busy()) props.onClose();
      }}
      accessibilityLabel={titleText()}
      backdropClass="bg-black/40"
      class="w-full max-w-md overflow-hidden rounded-xl border border-border/80 bg-popover p-4 shadow-xl"
    >
      <View
        class="gap-3"
        style={{ height: dialogHeight() }}
        testID="thread-group-dialog"
      >
        <View class="flex-row items-start justify-between gap-2 shrink-0">
          <View class="gap-0.5 flex-1 min-w-0">
            <View class="flex-row items-center gap-1.5">
              <UiIcon name="folder" class="size-4 shrink-0 tint-muted-foreground" />
              <Text class="text-sm font-semibold text-foreground">{titleText()}</Text>
            </View>
            <Text class="text-xs text-muted-foreground">{descriptionText()}</Text>
          </View>
          <UiIconButton
            icon="x"
            size="sm"
            accessibilityLabel="Close group dialog"
            disabled={busy()}
            onPress={props.onClose}
          />
        </View>

        <If when={!isDissolve()}>
          <Scroll class="flex-1 min-h-0" contentClass="gap-3 pr-1">
            <View class="gap-1">
              <Text class="text-xs font-medium text-muted-foreground">
                {isAdd() ? "Group name or search" : "Name"}
              </Text>
              <Input
                value={name()}
                onChange={({ value }) => name.set(value)}
                onSubmit={submit}
                placeholder="Group name"
                autoFocus
                autoCapitalize="none"
                autoCorrect={false}
                maxLength={MAX_THREAD_GROUP_NAME_LENGTH}
                testID="thread-group-name-input"
                class="w-full rounded-md border border-input bg-background px-2.5 py-1.5 text-sm text-foreground placeholder:text-muted-foreground focus:border-ring focus:ring-2 focus:ring-ring"
              />
            </View>

            <If when={isAdd() && matchingGroups().length > 0}>
              <View class="gap-1" testID="thread-group-existing-list">
                <Text class="text-xs font-medium text-muted-foreground">Existing groups</Text>
                <View class="gap-0.5 rounded-lg border border-border/60 bg-muted/20 p-1">
                  <Each of={matchingGroups()} key={(entry) => entry.group.id}>
                    {(entry) => {
                      const preset = computed(() =>
                        resolveThreadGroupColorPreset(entry().group.color),
                      );
                      const icon = computed(() =>
                        resolveThreadGroupIcon(entry().group.icon),
                      );
                      return (
                        <Button
                          disabled={busy()}
                          onPress={() => void apply(entry().group)}
                          testID={`thread-group-option-${entry().group.id}`}
                          class="h-8 flex-row items-center gap-2 rounded-md px-2 hover:bg-accent active:opacity-80 disabled:opacity-40"
                        >
                          <If when={icon() !== null}>
                            <UiIcon
                              name={icon()!}
                              class={`size-3.5 shrink-0 ${preset().tintClass}`}
                            />
                          </If>
                          <If when={icon() === null}>
                            <View class={`size-2 shrink-0 rounded-full ${preset().dotClass}`} />
                          </If>
                          <Text class="flex-1 min-w-0 truncate text-xs font-medium text-foreground">
                            {entry().group.name}
                          </Text>
                          <Text class="shrink-0 text-[11px] tabular-nums text-muted-foreground">
                            {String(entry().memberCount)}
                          </Text>
                        </Button>
                      );
                    }}
                  </Each>
                </View>
              </View>
            </If>

            <If when={isRename() || (isAdd() && namedExistingGroup() === undefined)}>
              <View class="gap-2">
                <View class="gap-1.5">
                  <Text class="text-xs font-medium text-muted-foreground">Color</Text>
                  <View class="flex-row flex-wrap items-center gap-1.5">
                    <Each of={THREAD_GROUP_COLORS} key={(preset) => preset.id}>
                      {(preset) => (
                        <Button
                          accessibilityLabel={`Group color ${preset().label}`}
                          selected={selectedColor() === preset().id}
                          onPress={() =>
                            selectedColor.set(
                              selectedColor() === preset().id ? null : preset().id,
                            )
                          }
                          testID={`thread-group-color-${preset().id}`}
                          class="h-7 flex-row items-center gap-1.5 rounded-md border px-2 transition active:opacity-80"
                          classList={{
                            "border-primary bg-primary/10": selectedColor() === preset().id,
                            "border-border/70 bg-background hover:bg-accent/60":
                              selectedColor() !== preset().id,
                          }}
                        >
                          <View class={`size-2.5 rounded-full ${preset().dotClass}`} />
                          <Text class="text-xs text-foreground">{preset().label}</Text>
                        </Button>
                      )}
                    </Each>
                  </View>
                </View>

                <View class="gap-1.5">
                  <View class="flex-row items-center justify-between">
                    <Text class="text-xs font-medium text-muted-foreground">Icon</Text>
                    <If when={selectedIcon() !== null}>
                      <Button
                        onPress={() => selectedIcon.set(null)}
                        class="rounded px-1.5 py-0.5 text-xs text-muted-foreground hover:bg-accent hover:text-foreground"
                      >
                        <Text class="text-xs">Clear</Text>
                      </Button>
                    </If>
                  </View>
                  <View class="flex-row flex-wrap items-center gap-1">
                    <Each of={THREAD_GROUP_ICONS} key={(iconName) => iconName}>
                      {(iconName) => (
                        <Button
                          accessibilityLabel={`Group icon ${iconName()}`}
                          selected={selectedIcon() === iconName()}
                          onPress={() =>
                            selectedIcon.set(
                              selectedIcon() === iconName() ? null : iconName(),
                            )
                          }
                          testID={`thread-group-icon-${iconName()}`}
                          class="size-8 items-center justify-center rounded-md border transition active:opacity-80"
                          classList={{
                            "border-primary bg-primary/10": selectedIcon() === iconName(),
                            "border-border/60 bg-background hover:bg-accent/60":
                              selectedIcon() !== iconName(),
                          }}
                        >
                          <UiIcon
                            name={iconName()}
                            class={
                              selectedIcon() === iconName()
                                ? `size-4 shrink-0 ${previewPreset().tintClass}`
                                : "size-4 shrink-0 tint-muted-foreground"
                            }
                          />
                        </Button>
                      )}
                    </Each>
                  </View>
                </View>

                <View class="gap-1">
                  <Text class="text-xs font-medium text-muted-foreground">Preview</Text>
                  <View class="h-9 flex-row items-center gap-2 rounded-lg border border-border/60 bg-muted/20 px-2.5">
                    <View
                      class={`flex-row items-center gap-1 rounded-full border px-2 py-0.5 ${previewPreset().pillClass}`}
                    >
                      <If when={selectedIcon() !== null}>
                        <UiIcon
                          name={selectedIcon()!}
                          class={`size-3 shrink-0 ${previewPreset().tintClass}`}
                        />
                      </If>
                      <If when={selectedIcon() === null}>
                        <View class={`size-1.5 rounded-full ${previewPreset().dotClass}`} />
                      </If>
                      <Text class={`text-xs font-medium ${previewPreset().textClass}`}>
                        {previewName()}
                      </Text>
                    </View>
                  </View>
                </View>
              </View>
            </If>
          </Scroll>
        </If>

        <UiErrorBanner message={error()} />

        <View class="flex-row items-center justify-end gap-2 pt-1 shrink-0">
          <UiButton
            size="sm"
            variant="ghost"
            label="Cancel"
            disabled={busy()}
            onPress={props.onClose}
            testID="thread-group-cancel"
          />
          <UiButton
            size="sm"
            variant={isDissolve() ? "danger" : "primary"}
            label={submitLabel()}
            busy={busy()}
            disabled={busy() || (!isDissolve() && normalizedName() === null)}
            onPress={submit}
            testID="thread-group-submit"
          />
        </View>
      </View>
    </Dialog>
  );
}
