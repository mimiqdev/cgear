// Upstream reference: /tmp/t3code@739704f19f2800bba80974f4b0fb28f8ecee43d6
// - apps/web/src/components/projectScriptEditor.tsx
// - apps/web/src/components/ProjectScriptsControl.tsx
// - apps/web/src/projectScripts.ts
import { computed, effect, Scroll, signal, Text, View, windowSize } from "nsh";
import { Input as BaseInput } from "nsh/base";
import {
  Alert,
  AlertDescription,
  Button,
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  Field,
  FieldContent,
  FieldDescription,
  FieldLabel,
  Popover,
  PopoverContent,
  Separator,
  Spinner,
  Switch,
  toast,
} from "nsh-shadcn";

import type { EnvironmentId, ProjectScript, ThreadId } from "../contracts";
import { HoverButton, HoverView, type IconName, UiIcon } from "./icons";

export const PROJECT_SCRIPT_ID_PREFIX = "settings:";
export const PROJECT_SCRIPT_ID_MAX_LENGTH = 100;
export const PROJECT_SCRIPT_NAME_MAX_LENGTH = 100;
export const PROJECT_SCRIPT_COMMAND_MAX_LENGTH = 16384;

export const PROJECT_SCRIPT_CONFLICT_MESSAGE =
  "Project scripts changed on the server. Reload the latest settings before saving your draft.";

export type ProjectScriptIcon = ProjectScript["icon"];

export const PROJECT_SCRIPT_ICONS: readonly {
  readonly id: ProjectScriptIcon;
  readonly label: string;
  readonly icon: IconName;
}[] = [
  { id: "play", label: "Play", icon: "play" },
  { id: "test", label: "Test", icon: "check" },
  { id: "lint", label: "Lint", icon: "check" },
  { id: "configure", label: "Configure", icon: "settings" },
  { id: "build", label: "Build", icon: "wrench" },
  { id: "debug", label: "Debug", icon: "terminal" },
];

export function projectScriptIconName(icon: ProjectScriptIcon): IconName {
  return PROJECT_SCRIPT_ICONS.find((option) => option.id === icon)?.icon ?? "play";
}

export function ScriptIcon(props: { icon: ProjectScriptIcon; class?: string }) {
  return (
    <UiIcon
      name={projectScriptIconName(props.icon)}
      class={props.class ?? "size-4 tint-muted-foreground"}
    />
  );
}

export interface ProjectScriptDraft {
  readonly name: string;
  readonly command: string;
  readonly icon: ProjectScriptIcon;
  readonly runOnWorktreeCreate: boolean;
  readonly waitForSetup: boolean;
  readonly runOnSettle: boolean;
  readonly stopOnSettle: boolean;
  readonly previewUrl: string;
  readonly autoOpenPreview: boolean;
}

export const EMPTY_PROJECT_SCRIPT_DRAFT: ProjectScriptDraft = {
  name: "",
  command: "",
  icon: "play",
  runOnWorktreeCreate: false,
  waitForSetup: false,
  runOnSettle: false,
  stopOnSettle: false,
  previewUrl: "",
  autoOpenPreview: false,
};

export function projectScriptDraftFrom(script: ProjectScript): ProjectScriptDraft {
  return {
    name: script.name,
    command: script.command,
    icon: script.icon,
    runOnWorktreeCreate: script.runOnWorktreeCreate,
    waitForSetup: script.runOnWorktreeCreate && script.async === false,
    runOnSettle: script.runOnSettle ?? false,
    stopOnSettle: script.stopOnSettle ?? false,
    previewUrl: script.previewUrl ?? "",
    autoOpenPreview: script.previewUrl !== undefined && script.previewUrl !== ""
      ? (script.autoOpenPreview ?? false)
      : false,
  };
}

export interface ProjectScriptDraftValidation {
  readonly ok: boolean;
  readonly name: string;
  readonly command: string;
  readonly previewUrl: string | null;
  readonly error: string | null;
}

export function validateProjectScriptDraft(draft: ProjectScriptDraft): ProjectScriptDraftValidation {
  const rawName = draft.name;
  const rawCommand = draft.command;
  const rawPreviewUrl = draft.previewUrl;
  const name = rawName.trim();
  const command = rawCommand.trim();
  const previewUrl = rawPreviewUrl.trim();
  const fail = (error: string): ProjectScriptDraftValidation => ({
    ok: false,
    name,
    command,
    previewUrl: previewUrl === "" ? null : previewUrl,
    error,
  });

  if (rawName.includes("\0") || name.includes("\0")) {
    return fail("Name cannot contain NUL characters.");
  }
  if (/[\x00-\x1f\x7f-\x9f]/.test(name)) return fail("Name cannot contain control characters.");
  if (name === "") return fail("Name is required.");
  if (name.length > PROJECT_SCRIPT_NAME_MAX_LENGTH) {
    return fail(`Name must be ${PROJECT_SCRIPT_NAME_MAX_LENGTH} characters or fewer.`);
  }
  if (rawCommand.includes("\0") || command.includes("\0")) {
    return fail("Command cannot contain NUL characters.");
  }
  if (command === "") return fail("Command is required.");
  if (command.length > PROJECT_SCRIPT_COMMAND_MAX_LENGTH) {
    return fail(`Command must be ${PROJECT_SCRIPT_COMMAND_MAX_LENGTH} characters or fewer.`);
  }
  if (rawPreviewUrl.includes("\0") || previewUrl.includes("\0")) {
    return fail("Preview URL cannot contain NUL characters.");
  }
  if (/[\x00-\x1f\x7f-\x9f]/.test(previewUrl) || new TextEncoder().encode(previewUrl).length > 2048) {
    return fail("Preview URL must fit in 2048 bytes and contain no control characters.");
  }
  return {
    ok: true,
    name,
    command,
    previewUrl: previewUrl === "" ? null : previewUrl,
    error: null,
  };
}

export function buildSettingsProjectScript(id: string, draft: ProjectScriptDraft): ProjectScript {
  const validation = validateProjectScriptDraft(draft);
  if (!validation.ok) {
    throw new Error(validation.error ?? "Invalid project script.");
  }
  return {
    id,
    name: validation.name,
    command: validation.command,
    icon: draft.icon,
    source: "settings",
    runOnWorktreeCreate: draft.runOnWorktreeCreate,
    ...(draft.runOnWorktreeCreate && draft.waitForSetup ? { async: false } : {}),
    ...(draft.runOnSettle ? { runOnSettle: true } : {}),
    ...(draft.stopOnSettle ? { stopOnSettle: true } : {}),
    ...(validation.previewUrl === null
      ? {}
      : {
          previewUrl: validation.previewUrl,
          autoOpenPreview: draft.autoOpenPreview,
        }),
  };
}

function slugifyProjectScriptName(name: string): string {
  const cleaned = name
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
  return cleaned === "" ? "script" : cleaned;
}

export function nextSettingsProjectScriptId(
  name: string,
  existingIds: Iterable<string>,
): string {
  const taken = new Set(existingIds);
  const maxSuffixLength = PROJECT_SCRIPT_ID_MAX_LENGTH - PROJECT_SCRIPT_ID_PREFIX.length;
  const fit = (value: string) =>
    value.slice(0, maxSuffixLength).replace(/-+$/g, "") || "script";
  const base = fit(slugifyProjectScriptName(name));
  let candidate = `${PROJECT_SCRIPT_ID_PREFIX}${base}`;
  let suffix = 2;
  while (taken.has(candidate)) {
    const tail = `-${suffix}`;
    const stem = fit(base.slice(0, Math.max(1, maxSuffixLength - tail.length)));
    candidate = `${PROJECT_SCRIPT_ID_PREFIX}${stem}${tail}`;
    suffix += 1;
  }
  return candidate;
}

export function settingsProjectScripts(scripts: readonly ProjectScript[]): ProjectScript[] {
  return scripts.filter((script) => script.source === "settings");
}

export function repositoryProjectScripts(scripts: readonly ProjectScript[]): ProjectScript[] {
  return scripts.filter((script) => script.source !== "settings");
}

type ScriptRoles = Pick<ProjectScript, "runOnWorktreeCreate" | "runOnSettle">;

function claimedRoles(script: ProjectScript, saved: ScriptRoles) {
  return {
    setup: script.source === "settings" && saved.runOnWorktreeCreate && script.runOnWorktreeCreate,
    settle: script.source === "settings" && saved.runOnSettle && script.runOnSettle,
  };
}

function releaseClaimedRoles(script: ProjectScript, saved: ScriptRoles): ProjectScript {
  const { setup, settle } = claimedRoles(script, saved);
  if (!setup && !settle) return script;
  return {
    ...script,
    ...(setup ? { runOnWorktreeCreate: false } : {}),
    ...(settle ? { runOnSettle: false } : {}),
  };
}

export function appendSettingsProjectScript(scripts: readonly ProjectScript[], saved: ProjectScript): ProjectScript[] {
  return [...scripts.map(script => releaseClaimedRoles(script, saved)), saved];
}

export function scriptRoleChanges(scripts: readonly ProjectScript[], saved: ScriptRoles, excludeId: string | null): string[] {
  return scripts.flatMap(script => {
    if (script.id === excludeId) return [];
    const { setup, settle } = claimedRoles(script, saved);
    if (!setup && !settle) return [];
    const label = setup && settle ? "setup and settlement roles" : setup ? "setup role" : "settlement role";
    return [`Saving removes the ${label} from “${script.name}”.`];
  });
}

export function replaceSettingsProjectScript(
  scripts: readonly ProjectScript[],
  scriptId: string,
  updated: ProjectScript,
): ProjectScript[] | null {
  if (!scripts.some((script) => script.id === scriptId)) return null;
  return scripts.map((script) => (script.id === scriptId ? updated : releaseClaimedRoles(script, updated)));
}

export function removeSettingsProjectScript(
  scripts: readonly ProjectScript[],
  scriptId: string,
): ProjectScript[] | null {
  if (!scripts.some((script) => script.id === scriptId)) return null;
  return scripts.filter((script) => script.id !== scriptId);
}

function sameScriptName(a: string, b: string): boolean {
  return a.trim().toLowerCase() === b.trim().toLowerCase();
}

export type ImportRepositoryScriptResult =
  | {
      readonly ok: true;
      readonly script: ProjectScript;
      readonly scripts: ProjectScript[];
    }
  | { readonly ok: false; readonly error: string };

export function upsertSettingsProjectScriptByName(
  mergedScripts: readonly ProjectScript[],
  scripts: readonly ProjectScript[],
  draft: ProjectScriptDraft,
): ImportRepositoryScriptResult {
  const validation = validateProjectScriptDraft(draft);
  if (!validation.ok) {
    return { ok: false, error: validation.error ?? "Invalid repository script." };
  }
  const existingSameName = scripts.find((script) => sameScriptName(script.name, draft.name.trim()));
  const existingIds = new Set<string>([
    ...mergedScripts.map((script) => script.id),
    ...scripts.map((script) => script.id),
  ]);
  const id = existingSameName?.id
    ?? nextSettingsProjectScriptId(draft.name, existingIds);
  const built = {
    ...buildSettingsProjectScript(id, draft),
    source: "settings" as const,
  };
  if (existingSameName === undefined) {
    return { ok: true, script: built, scripts: appendSettingsProjectScript(scripts, built) };
  }
  const result: ProjectScript[] = [];
  let replaced = false;
  for (const script of scripts) {
    if (sameScriptName(script.name, draft.name.trim())) {
      if (!replaced) {
        result.push(built);
        replaced = true;
      }
      continue;
    }
    result.push(releaseClaimedRoles(script, built));
  }
  if (!replaced) result.push(built);
  return { ok: true, script: built, scripts: result };
}

export function importRepositoryProjectScript(
  mergedScripts: readonly ProjectScript[],
  scripts: readonly ProjectScript[],
  repositoryScript: ProjectScript,
): ImportRepositoryScriptResult {
  return upsertSettingsProjectScriptByName(
    mergedScripts,
    scripts,
    projectScriptDraftFrom(repositoryScript),
  );
}

export interface SaveProjectScriptsPayload {
  readonly expectedRevision: string;
  readonly scripts: ProjectScript[];
}

export function buildSaveProjectScriptsPayload(
  expectedRevision: string,
  scripts: readonly ProjectScript[],
): SaveProjectScriptsPayload {
  return {
    expectedRevision,
    scripts: scripts.map((script) => ({
      ...script,
      source: "settings" as const,
    })),
  };
}

export function isProjectScriptsConflict(error: unknown): boolean {
  if (typeof error !== "object" || error === null) return false;
  const candidate = error as { status?: unknown; code?: unknown };
  if (candidate.status === 409) return true;
  return typeof candidate.code === "string" && candidate.code.toLowerCase() === "conflict";
}

export interface ProjectScriptEditorRequest {
  readonly token: number;
  readonly mode: "add" | "edit";
  readonly scriptId: string | null;
  readonly initial: ProjectScriptDraft;
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly scopeKey: string;
  readonly initialError?: string | null;
  readonly initialConflict?: boolean;
  readonly importFromRepository?: boolean;
}

export type ProjectScriptEditorResult =
  | { readonly ok: true }
  | {
      readonly ok: false;
      readonly message: string;
      readonly conflict?: boolean;
    };

export interface ProjectScriptEditorDialogProps {
  readonly canPreview: (url: string) => boolean;
  readonly request: ProjectScriptEditorRequest | null;
  readonly scripts: readonly ProjectScript[];
  readonly busy: boolean;
  readonly onSubmit: (
    draft: ProjectScriptDraft,
    request: ProjectScriptEditorRequest,
  ) => Promise<ProjectScriptEditorResult>;
  readonly onDelete: (request: ProjectScriptEditorRequest) => Promise<ProjectScriptEditorResult>;
  readonly onReload: (request: ProjectScriptEditorRequest) => Promise<ProjectScriptEditorResult>;
  readonly onClose: () => void;
}

function errorMessage(error: unknown): string {
  if (error instanceof Error) return error.message !== "" ? error.message : error.name;
  if (typeof error === "string") return error;
  return String(error);
}

function ScriptOptionToggle(props: {
  label: string;
  hint?: string;
  checked: boolean;
  disabled?: boolean;
  testID: string;
  onChange: (checked: boolean) => void;
}) {
  return (
    <Field
      orientation="horizontal"
      disabled={props.disabled}
      class="items-center justify-between gap-2.5 rounded-md border border-border/70 bg-background/50 px-2.5 py-1.5"
      classList={{ "opacity-50": props.disabled === true }}
    >
      <FieldContent class="flex-1 min-w-0 gap-0.5">
        <FieldLabel label={props.label} class="text-xs font-normal text-foreground" />
        <If when={props.hint !== undefined}>
          <FieldDescription
            label={props.hint ?? ""}
            class="mt-0 text-[11px] leading-snug text-muted-foreground"
          />
        </If>
      </FieldContent>
      <Switch
        testID={props.testID}
        size="sm"
        checked={props.checked}
        disabled={props.disabled}
        accessibilityLabel={props.label}
        onCheckedChange={({ checked }) => props.onChange(checked)}
      />
    </Field>
  );
}

export function ProjectScriptEditorDialog(props: ProjectScriptEditorDialogProps) {
  const initial = props.request?.initial ?? EMPTY_PROJECT_SCRIPT_DRAFT;
  const name = signal(initial.name);
  const command = signal(initial.command);
  const icon = signal<ProjectScriptIcon>(initial.icon);
  const runOnWorktreeCreate = signal(initial.runOnWorktreeCreate);
  const waitForSetup = signal(initial.waitForSetup);
  const runOnSettle = signal(initial.runOnSettle);
  const stopOnSettle = signal(initial.stopOnSettle);
  const previewUrl = signal(initial.previewUrl);
  const autoOpenPreview = signal(initial.autoOpenPreview);
  const roleChanges = computed(() => {
    const excludeId = props.request?.importFromRepository
      ? settingsProjectScripts(props.scripts).find(script => sameScriptName(script.name, name()))?.id
      : props.request?.scriptId;
    return scriptRoleChanges(props.scripts, {
      runOnWorktreeCreate: runOnWorktreeCreate(),
      runOnSettle: runOnSettle(),
    }, excludeId ?? null);
  });
  const previewUnavailable = computed(() => {
    const url = previewUrl().trim();
    return !!url && autoOpenPreview() && !props.canPreview(url);
  });
  const error = signal<string | null>(props.request?.initialError ?? null);
  const conflict = signal(props.request?.initialConflict === true);
  const notice = signal<string | null>(null);
  const iconPickerOpen = signal(false);
  const deleteConfirmOpen = signal(false);
  const submitting = signal(false);
  const reloading = signal(false);
  const removed = signal(false);

  let loadedToken = props.request?.token ?? -1;
  let submissionGeneration = 0;

  const busy = computed(() => props.busy || submitting());

  const isEditing = computed(
    () => props.request?.mode === "edit" && props.request?.scriptId !== null,
  );
  const title = computed(() =>
    isEditing() ? "Edit project script" : "Add project script",
  );
  const savedName = computed(() => props.request?.initial.name ?? "");
  const dialogMaxWidth = computed(() =>
    Math.max(280, Math.min(560, windowSize().width - 24)),
  );
  const scrollMaxHeight = computed(() =>
    Math.max(160, Math.min(440, windowSize().height - 240)),
  );

  const resetFor = (req: ProjectScriptEditorRequest) => {
    const next = req.initial;
    name.set(next.name);
    command.set(next.command);
    icon.set(next.icon);
    runOnWorktreeCreate.set(next.runOnWorktreeCreate);
    waitForSetup.set(next.waitForSetup);
    runOnSettle.set(next.runOnSettle);
    stopOnSettle.set(next.stopOnSettle);
    previewUrl.set(next.previewUrl);
    autoOpenPreview.set(next.autoOpenPreview);
    error.set(req.initialError ?? null);
    conflict.set(req.initialConflict === true);
    notice.set(null);
    iconPickerOpen.set(false);
    deleteConfirmOpen.set(false);
    submitting.set(false);
    reloading.set(false);
    removed.set(false);
    submissionGeneration += 1;
  };

  effect(() => {
    const req = props.request;
    const scripts = props.scripts;
    if (req === null) {
      if (loadedToken !== -1) {
        loadedToken = -1;
        submissionGeneration += 1;
        submitting.set(false);
        reloading.set(false);
        iconPickerOpen.set(false);
        deleteConfirmOpen.set(false);
      }
      return;
    }
    if (req.token !== loadedToken) {
      loadedToken = req.token;
      resetFor(req);
    } else if (req.mode === "edit" && req.scriptId !== null && !removed()) {
      if (!scripts.some((script) => script.id === req.scriptId)) removed.set(true);
    }
  });

  const draft = (): ProjectScriptDraft => ({
    name: name(),
    command: command(),
    icon: icon(),
    runOnWorktreeCreate: runOnWorktreeCreate(),
    waitForSetup: waitForSetup(),
    runOnSettle: runOnSettle(),
    stopOnSettle: stopOnSettle(),
    previewUrl: previewUrl(),
    autoOpenPreview: autoOpenPreview(),
  });

  const close = () => {
    if (busy()) return;
    submissionGeneration += 1;
    submitting.set(false);
    reloading.set(false);
    iconPickerOpen.set(false);
    deleteConfirmOpen.set(false);
    props.onClose();
  };

  const clearDraftError = () => {
    if (!conflict()) error.set(null);
    notice.set(null);
  };

  const submit = async () => {
    const req = props.request;
    if (req === null || busy()) return;
    const current = draft();
    const validation = validateProjectScriptDraft(current);
    if (!validation.ok) {
      error.set(validation.error);
      conflict.set(false);
      notice.set(null);
      return;
    }
    if (removed()) {
      error.set("Script not found.");
      conflict.set(false);
      notice.set(null);
      return;
    }
    const mine = ++submissionGeneration;
    const token = req.token;
    submitting.set(true);
    error.set(null);
    notice.set(null);
    try {
      const result = await props.onSubmit(current, req);
      if (mine !== submissionGeneration || props.request?.token !== token) return;
      if (result.ok) {
        toast.success(isEditing() ? "Project script updated." : "Project script saved.");
        props.onClose();
        return;
      }
      error.set(result.message);
      conflict.set(result.conflict === true);
      toast.error(result.message);
    } catch (err) {
      if (mine === submissionGeneration && props.request?.token === token) {
        const message = errorMessage(err);
        error.set(message);
        conflict.set(false);
        toast.error(message);
      }
    } finally {
      if (mine === submissionGeneration) submitting.set(false);
    }
  };

  const confirmDelete = async () => {
    const req = props.request;
    if (req === null || req.scriptId === null || busy()) return;
    deleteConfirmOpen.set(false);
    const mine = ++submissionGeneration;
    const token = req.token;
    submitting.set(true);
    error.set(null);
    notice.set(null);
    try {
      const result = await props.onDelete(req);
      if (mine !== submissionGeneration || props.request?.token !== token) return;
      if (result.ok) {
        toast.success("Project script deleted.");
        props.onClose();
        return;
      }
      error.set(result.message);
      conflict.set(result.conflict === true);
      toast.error(result.message);
    } catch (err) {
      if (mine === submissionGeneration && props.request?.token === token) {
        const message = errorMessage(err);
        error.set(message);
        conflict.set(false);
        toast.error(message);
      }
    } finally {
      if (mine === submissionGeneration) submitting.set(false);
    }
  };

  const reload = async () => {
    const req = props.request;
    if (req === null || busy() || reloading()) return;
    const token = req.token;
    reloading.set(true);
    notice.set(null);
    try {
      const result = await props.onReload(req);
      if (props.request?.token !== token) return;
      if (result.ok) {
        error.set(null);
        conflict.set(false);
        notice.set("Reloaded latest project settings. Your draft is unchanged.");
        toast.success("Reloaded latest project settings.");
      } else {
        error.set(result.message);
        conflict.set(result.conflict === true);
        toast.error(result.message);
      }
    } catch (err) {
      if (props.request?.token === token) {
        const message = errorMessage(err);
        error.set(message);
        conflict.set(false);
        toast.error(message);
      }
    } finally {
      if (props.request?.token === token) reloading.set(false);
    }
  };

  return (
    <Dialog
      open={props.request !== null}
      onOpenChange={({ open }) => {
        if (!open && !busy()) close();
      }}
    >
      <DialogContent
        showCloseButton={false}
        testID="project-script-editor-dialog"
        accessibilityLabel={title()}
        class="gap-0 overflow-hidden bg-popover p-4 sm:max-w-lg"
        style={{ maxWidth: dialogMaxWidth() }}
      >
        <View class="relative gap-3">
          <View class="shrink-0 pr-8">
            <DialogHeader class="gap-0.5">
              <DialogTitle text={title()} class="text-sm font-semibold" />
              <DialogDescription
                text={
                  isEditing()
                    ? "Update this project's script settings."
                    : "Project-scoped commands you can run from the script menu."
                }
                class="text-xs leading-snug"
              />
            </DialogHeader>
            <HoverButton
              variant="ghost"
              size="icon-sm"
              accessibilityLabel="Close project script editor"
              disabled={busy()}
              onPress={close}
              testID="project-script-close"
              class="absolute -right-1 -top-1 text-muted-foreground hover:text-foreground"
            ><UiIcon name="x" class="size-3.5 shrink-0 text-current" /></HoverButton>
          </View>

          <Scroll
            testID="project-script-editor-scroll"
            style={{ maxHeight: scrollMaxHeight() }}
            contentClass="gap-2.5 pr-1"
          >
            <Field class="min-w-0 gap-1">
              <FieldLabel label="Name" class="text-xs font-medium text-muted-foreground" />
              <View class="flex-row items-center gap-1.5 min-w-0">
                <Popover
                  open={iconPickerOpen()}
                  onOpenChange={({ open }) => {
                    if (open && busy()) return;
                    iconPickerOpen.set(open);
                  }}
                  side="bottom"
                  align="start"
                  sideOffset={4}
                  trigger={
                    <HoverView
                      role="button"
                      focusable={!busy()}
                      disabled={busy()}
                      testID="project-script-icon-trigger"
                      accessibilityLabel="Choose icon"
                      accessibilityState={{ disabled: busy(), expanded: iconPickerOpen() }}
                      class="size-8 shrink-0 cursor-pointer items-center justify-center rounded-md border border-border bg-background shadow-xs transition hover:bg-accent dark:border-input dark:bg-input/30 dark:hover:bg-input/50 active:opacity-80 focus-visible:ring-2 focus-visible:ring-ring"
                      classList={{ "pointer-events-none opacity-50": busy() }}
                    >
                      <ScriptIcon icon={icon()} class="size-3.5 tint-foreground" />
                    </HoverView>
                  }
                >
                  <PopoverContent class="w-auto rounded-lg border-border bg-popover p-2 shadow-lg">
                    <View class="flex-row flex-wrap gap-1.5" style={{ width: 212 }}>
                      <Each of={PROJECT_SCRIPT_ICONS} key={(option) => option.id}>
                        {(option) => (
                          <HoverButton
                            variant={icon() === option().id ? "secondary" : "outline"}
                            size="sm"
                            testID={`project-script-icon-${option().id}`}
                            accessibilityLabel={option().label}
                            accessibilityState={{
                              selected: icon() === option().id,
                              pressed: icon() === option().id,
                            }}
                            onPress={() => {
                              icon.set(option().id);
                              iconPickerOpen.set(false);
                            }}
                            class="h-auto flex-col items-center justify-center gap-1 rounded-md px-2 py-1.5"
                            classList={{
                              "border-primary/70 bg-primary/10": icon() === option().id,
                              "border-border/70": icon() !== option().id,
                            }}
                            style={{ width: 66 }}
                          >
                            <ScriptIcon icon={option().id} class="size-3.5 tint-foreground" />
                            <Text class="text-[11px] font-normal text-foreground">{option().label}</Text>
                          </HoverButton>
                        )}
                      </Each>
                    </View>
                  </PopoverContent>
                </Popover>
                <BaseInput
                  testID="project-script-name"
                  accessibilityLabel="Name"
                  value={name()}
                  onChange={({ value }) => {
                    name.set(value);
                    clearDraftError();
                  }}
                  onSubmit={() => void submit()}
                  placeholder="Test"
                  autoFocus
                  submitBehavior="submit"
                  disabled={busy()}
                  class="flex-1 min-w-0 h-8 rounded-md border border-input bg-background px-2.5 text-xs text-foreground placeholder:text-muted-foreground focus:border-ring focus:ring-2 focus:ring-ring"
                />
              </View>
            </Field>

            <Field class="min-w-0 gap-1">
              <FieldLabel label="Command" class="text-xs font-medium text-muted-foreground" />
              <BaseInput
                testID="project-script-command"
                accessibilityLabel="Command"
                value={command()}
                onChange={({ value }) => {
                  command.set(value);
                  clearDraftError();
                }}
                placeholder="bun test"
                multiline
                submitBehavior="newline"
                autoCapitalize="none"
                autoCorrect={false}
                disabled={busy()}
                style={{ minHeight: 80, direction: "ltr" }}
                class="w-full rounded-md border border-input bg-background px-2.5 py-1.5 font-mono text-xs text-foreground placeholder:text-muted-foreground focus:border-ring focus:ring-2 focus:ring-ring"
              />
            </Field>

            <Field class="min-w-0 gap-1">
              <FieldLabel label="Preview URL (optional)" class="text-xs font-medium text-muted-foreground" />
              <BaseInput
                testID="project-script-preview-url"
                accessibilityLabel="Preview URL"
                value={previewUrl()}
                onChange={({ value }) => {
                  previewUrl.set(value);
                  clearDraftError();
                }}
                placeholder="http://localhost:5173"
                autoCapitalize="none"
                autoCorrect={false}
                disabled={busy()}
                class="w-full h-8 rounded-md border border-input bg-background px-2.5 font-mono text-xs text-foreground placeholder:text-muted-foreground focus:border-ring focus:ring-2 focus:ring-ring"
              />
              <If when={previewUnavailable()} else={
                <FieldDescription
                  label={
                    autoOpenPreview() && previewUrl().trim()
                      ? "Running this script opens the paired server’s URL in Preview."
                      : "Use localhost with a port on the paired server, for example localhost:5173."
                  }
                  class="mt-0 text-[11px] leading-snug text-muted-foreground"
                />
              }>
                <Alert class="border-amber-500/30 bg-amber-500/10 px-2.5 py-1.5">
                  <AlertDescription
                    testID="project-script-preview-unavailable"
                    role="status"
                    description="Auto-open unavailable here. Check the address, connection and preview permission. You can still save this script."
                    class="text-[11px] leading-snug text-amber-800 dark:text-amber-300"
                  />
                </Alert>
              </If>
            </Field>

            <Separator class="my-0.5 bg-border/60" />

            <View class="gap-1.5">
              <Text class="text-[11px] leading-snug text-muted-foreground">
                Only enable automatic scripts for trusted checkouts. They run as the server account.
              </Text>
              <If when={roleChanges().length > 0}>
                <Alert class="border-border/70 bg-muted/40 px-2.5 py-1.5">
                  <AlertDescription
                    testID="project-script-role-changes"
                    role="status"
                    description={roleChanges().join(" ")}
                    class="text-xs leading-snug text-foreground"
                  />
                </Alert>
              </If>
              <ScriptOptionToggle
                label="Run automatically on worktree creation"
                testID="project-script-run-on-worktree-create"
                checked={runOnWorktreeCreate()}
                disabled={busy()}
                onChange={(checked) => {
                  runOnWorktreeCreate.set(checked);
                  clearDraftError();
                }}
              />
              <ScriptOptionToggle
                label="Wait for it to finish before the agent starts"
                testID="project-script-wait-for-setup"
                checked={waitForSetup()}
                disabled={busy() || !runOnWorktreeCreate()}
                onChange={(checked) => {
                  waitForSetup.set(checked);
                  clearDraftError();
                }}
              />
              <ScriptOptionToggle
                label="Run in the thread's worktree when the thread settles"
                hint="Saving enables automatic execution in managed worktrees."
                testID="project-script-run-on-settle"
                checked={runOnSettle()}
                disabled={busy()}
                onChange={(checked) => {
                  runOnSettle.set(checked);
                  clearDraftError();
                }}
              />
              <ScriptOptionToggle
                label="Stop this script when the thread settles"
                testID="project-script-stop-on-settle"
                checked={stopOnSettle()}
                disabled={busy()}
                onChange={(checked) => {
                  stopOnSettle.set(checked);
                  clearDraftError();
                }}
              />
              <ScriptOptionToggle
                label="Open preview automatically when this script runs"
                testID="project-script-auto-open-preview"
                checked={autoOpenPreview()}
                disabled={busy() || previewUrl().trim() === ""}
                onChange={(checked) => {
                  autoOpenPreview.set(checked);
                  clearDraftError();
                }}
              />
            </View>

            <If when={notice() !== null}>
              <Alert
                testID="project-script-editor-notice"
                class="rounded-lg border-emerald-500/30 bg-emerald-500/10 px-2.5 py-2"
              >
                <AlertDescription
                  description={notice() ?? ""}
                  class="text-xs leading-snug text-emerald-800 dark:text-emerald-300"
                />
              </Alert>
            </If>

            <If when={error() !== null}>
              <View testID="project-script-editor-error" role="alert" class="gap-1.5">
                <Alert
                  variant={conflict() ? "default" : "destructive"}
                  class="rounded-lg px-2.5 py-2"
                  classList={{
                    "border-amber-500/30 bg-amber-500/10 text-amber-800 dark:text-amber-300":
                      conflict(),
                    "border-red-500/30 bg-red-500/10 text-red-700 dark:text-red-300":
                      !conflict(),
                  }}
                >
                  <AlertDescription
                    description={error() ?? ""}
                    class="text-xs leading-relaxed"
                    classList={{
                      "text-amber-800 dark:text-amber-300": conflict(),
                      "text-red-700 dark:text-red-300": !conflict(),
                    }}
                  />
                </Alert>
                <If when={conflict()}>
                  <View class="flex-row justify-end">
                    <Button
                      size="xs"
                      variant="outline"
                      label={reloading() ? "Reloading…" : "Reload"}
                      disabled={busy() || reloading()}
                      onPress={() => void reload()}
                      testID="project-script-editor-reload"
                      class="h-6 px-2.5 text-xs"
                    >
                      <If when={reloading()}>
                        <Spinner class="size-3" accessibilityLabel="Reloading settings" />
                      </If>
                    </Button>
                  </View>
                </If>
              </View>
            </If>

            <If when={deleteConfirmOpen()}>
              <Alert
                variant="destructive"
                testID="project-script-delete-confirm-panel"
                class="flex-col gap-2 rounded-lg border-red-500/30 bg-red-500/10 p-2.5"
              >
                <AlertDescription
                  description={`Delete project script "${savedName()}"? This cannot be undone.`}
                  class="text-xs leading-snug text-foreground"
                />
                <View class="flex-row flex-wrap justify-end gap-1.5">
                  <Button
                    size="xs"
                    variant="ghost"
                    label="Cancel"
                    disabled={busy()}
                    onPress={() => deleteConfirmOpen.set(false)}
                    testID="project-script-delete-cancel"
                    class="h-6 px-2 text-xs"
                  />
                  <Button
                    size="xs"
                    variant="destructive"
                    label={submitting() ? "Deleting…" : "Delete action"}
                    disabled={busy()}
                    onPress={() => void confirmDelete()}
                    testID="project-script-delete-confirm"
                    class="h-6 px-2.5 text-xs"
                  >
                    <If when={submitting()}>
                      <Spinner class="size-3" accessibilityLabel="Deleting script" />
                    </If>
                  </Button>
                </View>
              </Alert>
            </If>
          </Scroll>

          <DialogFooter class="flex-row flex-wrap items-center gap-2 border-t border-border/60 pt-2.5 sm:justify-between">
            <View>
              <If when={isEditing()}>
                <Button
                  size="sm"
                  variant="ghost"
                  label="Delete"
                  disabled={busy()}
                  onPress={() => deleteConfirmOpen.set(true)}
                  testID="project-script-delete"
                  class="h-7 px-2.5 text-xs text-destructive hover:text-destructive"
                />
              </If>
            </View>
            <View class="flex-row items-center gap-1.5">
              <Button
                size="sm"
                variant="ghost"
                label="Cancel"
                disabled={busy()}
                onPress={close}
                testID="project-script-cancel"
                class="h-7 px-2.5 text-xs"
              />
              <Button
                size="sm"
                variant="default"
                label={
                  submitting()
                    ? "Saving…"
                    : isEditing()
                      ? "Save changes"
                      : "Save script"
                }
                disabled={busy()}
                onPress={() => void submit()}
                testID="project-script-save"
                class="h-7 px-3 text-xs"
              >
                <If when={submitting()}>
                  <Spinner class="size-3" accessibilityLabel="Saving script" />
                </If>
              </Button>
            </View>
          </DialogFooter>
        </View>
      </DialogContent>
    </Dialog>
  );
}
