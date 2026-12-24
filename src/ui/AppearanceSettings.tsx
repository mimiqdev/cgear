import type { ViewRef } from "nsh";
import { Text, View } from "nsh";
import { Button as BaseButton } from "nsh/base";
import { Alert, AlertDescription, Badge, Button, Spinner } from "nsh-shadcn";

import type { ThemePreference } from "../runtime";
import {
  THEME_MODE_OPTIONS,
  WIREFRAME_PALETTES,
  activeAppearanceTheme,
  canUndoTheme,
  formatThemeDeviceScopeNote,
  formatThemeStatusSummary,
  formatThemeUndoFeedback,
  hasActiveThemePreview,
  nextThemeOption,
  shouldShowThemeReset,
  themeModeLabel,
  themeTileTestId,
  type AppearanceDraftState,
  type ResolvedAppearance,
  type WireframePalette,
} from "./appearanceSettingsLogic";
import { UiIcon } from "./icons";

function WireframePane(props: { palette: WireframePalette }) {
  const p = () => props.palette;
  return (
    <View
      class="absolute inset-0"
      style={{ backgroundColor: p().canvas }}
    >
      {/* Sidebar column */}
      <View
        class="absolute inset-y-0 left-0"
        style={{
          width: "24%",
          backgroundColor: p().sidebar,
          borderRightWidth: 1,
          borderRightColor: p().border,
        }}
      />
      {/* Sidebar brand/new pill */}
      <View
        class="absolute rounded"
        style={{
          left: "3.5%",
          top: "10%",
          width: "17%",
          height: "9%",
          backgroundColor: p().surface,
          borderWidth: 1,
          borderColor: p().border,
        }}
      />
      {/* Sidebar thread rows */}
      <View
        class="absolute rounded"
        style={{
          left: "3.5%",
          top: "26%",
          width: "17%",
          height: "7%",
          backgroundColor: p().accentSurface,
        }}
      />
      <View
        class="absolute rounded"
        style={{
          left: "3.5%",
          top: "37%",
          width: "15%",
          height: "7%",
          backgroundColor: p().messageSurface,
          opacity: 0.72,
        }}
      />
      <View
        class="absolute rounded"
        style={{
          left: "3.5%",
          top: "48%",
          width: "13%",
          height: "7%",
          backgroundColor: p().messageSurface,
          opacity: 0.48,
        }}
      />

      {/* User message bubble */}
      <View
        class="absolute rounded-md"
        style={{
          right: "28%",
          top: "12%",
          width: "26%",
          height: "11%",
          backgroundColor: p().messageSurface,
        }}
      />
      {/* Assistant message lines */}
      <View
        class="absolute rounded-sm"
        style={{
          left: "29%",
          top: "31%",
          width: "35%",
          height: "5.5%",
          backgroundColor: p().line,
        }}
      />
      <View
        class="absolute rounded-sm"
        style={{
          left: "29%",
          top: "41%",
          width: "27%",
          height: "5.5%",
          backgroundColor: p().lineSoft,
        }}
      />

      {/* Floating right inspector card */}
      <View
        class="absolute rounded-md"
        style={{
          right: "5%",
          top: "10%",
          width: "19%",
          height: "47%",
          backgroundColor: p().surface,
          borderWidth: 1,
          borderColor: p().border,
        }}
      >
        <View
          class="absolute rounded-full"
          style={{
            left: "16%",
            top: "18%",
            width: 5,
            height: 5,
            backgroundColor: p().statusOk,
            opacity: 0.75,
          }}
        />
        <View
          class="absolute rounded-sm"
          style={{
            left: "40%",
            top: "19%",
            width: "44%",
            height: 3,
            backgroundColor: p().line,
          }}
        />
        <View
          class="absolute rounded-full"
          style={{
            left: "16%",
            top: "46%",
            width: 5,
            height: 5,
            backgroundColor: p().messageAction,
            opacity: 0.85,
          }}
        />
        <View
          class="absolute rounded-sm"
          style={{
            left: "40%",
            top: "47%",
            width: "42%",
            height: 3,
            backgroundColor: p().line,
          }}
        />
        <View
          class="absolute rounded-full"
          style={{
            left: "16%",
            top: "74%",
            width: 5,
            height: 5,
            backgroundColor: p().statusWarn,
            opacity: 0.75,
          }}
        />
        <View
          class="absolute rounded-sm"
          style={{
            left: "40%",
            top: "75%",
            width: "36%",
            height: 3,
            backgroundColor: p().lineSoft,
          }}
        />
      </View>

      {/* Composer pill with accent send dot */}
      <View
        class="absolute flex-row items-center justify-between rounded-md px-1.5"
        style={{
          left: "28%",
          right: "5%",
          bottom: "9%",
          height: "18%",
          backgroundColor: p().surface,
          borderWidth: 1,
          borderColor: p().border,
        }}
      >
        <View
          class="rounded-full"
          style={{
            width: "38%",
            height: 4,
            backgroundColor: p().lineSoft,
          }}
        />
        <View
          class="rounded-full"
          style={{
            width: 8,
            height: 8,
            backgroundColor: p().messageAction,
          }}
        />
      </View>
    </View>
  );
}

function ThemeModeWireframe(props: { mode: ThemePreference }) {
  return (
    <View
      testID={`settings-theme-wireframe-${props.mode}`}
      class="relative w-full overflow-hidden rounded-lg border border-border/60"
      style={{ height: 84 }}
    >
      <If
        when={props.mode === "system"}
        else={
          <WireframePane
            palette={
              props.mode === "dark"
                ? WIREFRAME_PALETTES.dark
                : WIREFRAME_PALETTES.light
            }
          />
        }
      >
        <View class="absolute inset-y-0 left-0 overflow-hidden" style={{ width: "50%" }}>
          <View class="absolute inset-y-0 left-0" style={{ width: "200%" }}>
            <WireframePane palette={WIREFRAME_PALETTES.light} />
          </View>
        </View>
        <View class="absolute inset-y-0 right-0 overflow-hidden" style={{ width: "50%" }}>
          <View class="absolute inset-y-0 right-0" style={{ width: "200%" }}>
            <WireframePane palette={WIREFRAME_PALETTES.dark} />
          </View>
        </View>
        <View
          class="absolute inset-y-0"
          style={{
            left: "50%",
            width: 1,
            backgroundColor: "rgba(128, 128, 136, 0.55)",
          }}
        />
      </If>
    </View>
  );
}

export interface AppearanceSettingsProps {
  state: AppearanceDraftState;
  systemScheme?: ResolvedAppearance;
  environmentName: string | null;
  scopedProjectTitle: string | null;
  onPreview: (mode: ThemePreference) => void;
  onApply: (mode: ThemePreference) => void;
  onRevert: () => void;
  onUndo: () => void;
  onReset: () => void;
  onRetry: () => void;
  onRegisterFocusActive?: (handle: { focus: () => void } | null) => void;
}

export function AppearanceSettings(props: AppearanceSettingsProps) {
  const tileRefs = new Map<ThemePreference, ViewRef>();

  const focusTile = (mode: ThemePreference) => {
    try {
      tileRefs.get(mode)?.focus();
    } catch {
      // Ignore focus errors on non-interactive hosts.
    }
  };

  const focusActiveTile = () => {
    focusTile(activeAppearanceTheme(props.state));
  };

  const registerTileRef = (mode: ThemePreference, el: ViewRef | null) => {
    if (el) tileRefs.set(mode, el);
    else tileRefs.delete(mode);
    if (props.onRegisterFocusActive) {
      props.onRegisterFocusActive(tileRefs.size > 0 ? { focus: focusActiveTile } : null);
    }
  };

  const previewing = () => hasActiveThemePreview(props.state);
  const undoAvailable = () => canUndoTheme(props.state);
  const undoFeedback = () => formatThemeUndoFeedback(props.state);
  const statusSummary = () => formatThemeStatusSummary(props.state, props.systemScheme);
  const scopeNote = () =>
    formatThemeDeviceScopeNote(props.environmentName, props.scopedProjectTitle);

  return (
    <View class="gap-3" testID="settings-appearance-panel">
      {/* Mode wireframe tiles (1:1 T3 ThemeSettings::renderModeTiles) */}
      <View
        testID="settings-theme-mode-group"
        accessibilityLabel="Appearance mode"
        class="flex-row gap-3"
      >
        <Each of={THEME_MODE_OPTIONS} key={(option) => option.value}>
          {(option) => {
            const mode = option().value;
            const isActive = () => activeAppearanceTheme(props.state) === mode;
            const isSaved = () => props.state.savedTheme === mode;
            const isPreviewed = () =>
              props.state.previewTheme !== null &&
              props.state.previewTheme !== props.state.savedTheme &&
              props.state.previewTheme === mode;

            return (
              <View
                class="flex-1 min-w-0"
                onKeyDown={(event) => {
                  if (event.isComposing) return;
                  const next = nextThemeOption(mode, event.key);
                  if (next !== null) {
                    props.onPreview(next);
                    focusTile(next);
                  }
                }}
              >
                <BaseButton
                  ref={(el) => registerTileRef(mode, el)}
                  disabled={props.state.saving}
                  selected={isActive()}
                  accessibilityLabel={option().accessibilityLabel}
                  testID={themeTileTestId(mode)}
                  onPress={() => {
                    focusTile(mode);
                    props.onPreview(mode);
                  }}
                  class="w-full flex-col items-stretch gap-2 rounded-xl border p-2.5 text-left transition-colors focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring disabled:opacity-60"
                  classList={{
                    "border-ring bg-accent/35 ring-1 ring-inset ring-ring": isActive(),
                    "border-border bg-card hover:bg-accent/20": !isActive(),
                  }}
                >
                  <ThemeModeWireframe mode={mode} />
                  <View class="flex-row items-center justify-between gap-2 px-0.5">
                    <View class="flex-row items-center gap-1.5 min-w-0">
                      <UiIcon
                        name={option().icon}
                        class={`size-3.5 shrink-0 ${
                          isActive() ? "tint-foreground" : "tint-muted-foreground"
                        }`}
                      />
                      <Text
                        class="truncate text-sm font-medium"
                        classList={{
                          "text-foreground": isActive(),
                          "text-muted-foreground": !isActive(),
                        }}
                      >
                        {option().label}
                      </Text>
                    </View>
                    <If when={isPreviewed()}>
                      <Badge
                        label="Preview"
                        variant="outline"
                        class="border-amber-500/35 bg-amber-500/10 text-amber-800 dark:border-amber-400/30 dark:text-amber-300"
                      />
                    </If>
                    <If when={!isPreviewed() && isSaved()}>
                      <Badge
                        label={previewing() ? "Saved" : "Active"}
                        variant={previewing() ? "secondary" : "default"}
                      />
                    </If>
                  </View>
                </BaseButton>
              </View>
            );
          }}
        </Each>
      </View>

      {/* Live preview bar (shown when previewing an unsaved theme) */}
      <If when={previewing()}>
        <View
          testID="settings-theme-preview-bar"
          class="flex-row flex-wrap items-center justify-between gap-3 rounded-lg border border-amber-500/35 bg-amber-500/10 px-3.5 py-2.5"
        >
          <View class="flex-1 min-w-0 flex-row flex-wrap items-center gap-2">
            <Badge
              label="Previewing"
              variant="outline"
              class="border-amber-500/40 bg-amber-500/15 text-amber-800 dark:border-amber-400/30 dark:text-amber-300"
            />
            <Text class="text-sm font-medium text-foreground">{statusSummary()}</Text>
          </View>
          <View class="shrink-0 flex-row items-center gap-2">
            <Button
              size="sm"
              variant="ghost"
              label="Revert"
              disabled={props.state.saving}
              onPress={() => {
                props.onRevert();
                focusTile(props.state.savedTheme);
              }}
              testID="settings-theme-revert"
            />
            <Button
              size="sm"
              variant="default"
              label={props.state.saving ? "Applying…" : "Apply"}
              disabled={props.state.saving}
              leading={props.state.saving ? <Spinner class="size-3.5" /> : undefined}
              onPress={() => {
                const target = props.state.previewTheme;
                if (target !== null) props.onApply(target);
              }}
              testID="settings-theme-apply"
            />
          </View>
        </View>
      </If>

      {/* Save error with Retry */}
      <If when={props.state.error}>
        {(error) => (
          <Alert variant="destructive" icon="octagon-x">
            <View class="flex-row items-center justify-between gap-3">
              <AlertDescription description={error()} class="flex-1" />
              <If when={props.state.failedTheme !== null}>
                <Button
                  size="sm"
                  variant="outline"
                  label="Retry"
                  onPress={props.onRetry}
                />
              </If>
            </View>
          </Alert>
        )}
      </If>

      {/* Undo / Reset & live status line */}
      <If when={!previewing()}>
        <View
          testID="settings-theme-status-row"
          class="flex-row flex-wrap items-center justify-between gap-2 px-0.5"
        >
          <Text
            testID="settings-theme-status-text"
            class="flex-1 min-w-0 text-sm text-muted-foreground"
          >
            {undoFeedback() ?? statusSummary()}
          </Text>
          <View class="shrink-0 flex-row items-center gap-2">
            <If when={undoAvailable()}>
              <Button
                size="sm"
                variant="outline"
                label={`Undo (${themeModeLabel(props.state.undoTheme!)})`}
                disabled={props.state.saving}
                onPress={() => {
                  const target = props.state.undoTheme;
                  props.onUndo();
                  if (target !== null) focusTile(target);
                }}
                testID="settings-theme-undo"
              />
            </If>
            <If when={shouldShowThemeReset(props.state)}>
              <Button
                size="sm"
                variant="ghost"
                label="Reset to Auto"
                disabled={props.state.saving}
                onPress={() => {
                  props.onReset();
                  focusTile("system");
                }}
                testID="settings-theme-reset"
              />
            </If>
          </View>
        </View>
      </If>

      {/* Device-scope linkage note */}
      <View
        testID="settings-theme-scope-note"
        class="flex-row items-center gap-2 rounded-lg border border-border/60 bg-muted/40 px-3 py-2"
      >
        <UiIcon name="monitor" class="size-3.5 shrink-0 tint-muted-foreground" />
        <Text class="flex-1 min-w-0 text-xs text-muted-foreground">
          {scopeNote()}
        </Text>
      </View>
    </View>
  );
}
