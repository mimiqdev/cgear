import type { ViewRef } from "nsh";
import { computed, signal, Text, View } from "nsh";
import {
  CardContent,
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  Separator,
  Spinner,
} from "nsh-shadcn";

import type {
  AcpAgentConfig,
  EnvironmentId,
  ProviderInstanceDescriptor,
  ServerSettings,
} from "../../contracts";
import type { ClientRegistry } from "../../runtime";
import { normalizeWorkspacePath } from "../AddProjectDialog";
import { UiIcon } from "../icons";
import { UiBadge, UiButton } from "../primitives";
import { ProviderIcon } from "../ProviderIcon";
import { ServerDirectoryBrowser } from "../ServerDirectoryBrowser";
import { ensureTrailingSeparator } from "../serverDirectoryBrowserLogic";
import {
  NoServerNotice,
  SettingsGroup,
  SettingsRow,
  SettingsSectionHeading,
  SettingsShortInput,
  TargetAnchor,
  ToneAlert,
} from "../SettingsPrimitives";
import type { SettingsTargetId } from "../settingsSearch";
import { AcpAgentsSection } from "./AcpAgentsSection";
import {
  providerStatusDetail,
  providerStatusMeta,
  type AcpAgentsUpdater,
} from "./acpAgentsHelpers";

export interface ProvidersSectionProps {
  registry?: ClientRegistry;
  activeEnvironmentId: EnvironmentId | null;
  isAllMachinesScope?: boolean;
  acpAgents: readonly AcpAgentConfig[];
  acpSettingsLoaded?: boolean;
  settingsError?: string | null;
  providers: readonly ProviderInstanceDescriptor[];
  providersRefreshingAll: boolean;
  refreshingProviderId: string | null;
  providersError: string | null;
  providersSuccess: string | null;
  showScopeBadge: boolean;
  piBin: string;
  codexBin: string;
  agyBin: string;
  agyGeminiDir: string;
  pathsSaving: boolean;
  pathsError: string | null;
  pathsSuccess: string | null;
  settingsLoading: boolean;
  highlightedTargetId: SettingsTargetId | null;
  onTargetRef: (id: SettingsTargetId, el: ViewRef | null) => void;
  onControlRef: (id: SettingsTargetId, el: { focus: () => void } | null) => void;
  onRefreshAll: () => void;
  onRefreshProvider: (provider: ProviderInstanceDescriptor) => void;
  onChangePiBin: (value: string) => void;
  onChangeCodexBin: (value: string) => void;
  onChangeAgyBin: (value: string) => void;
  onChangeAgyGeminiDir: (value: string) => void;
  onSavePaths: () => void;
  onSaveAcpAgents: (update: AcpAgentsUpdater) => Promise<ServerSettings | null>;
  onRetryLoadSettings?: () => void;
  onOpenPairing?: () => void;
}

export function ProvidersSection(props: ProvidersSectionProps) {
  const browseOpen = signal(false);
  const browseDraft = signal("");
  const browseResolvedPath = signal<string | null>(null);

  const canBrowseServerDir = computed(() => {
    const registry = props.registry;
    const envId = props.activeEnvironmentId;
    if (!registry || envId === null) return false;
    const entry = registry
      .allEnvironmentEntries()
      .find((candidate) => candidate.environmentId === envId);
    return entry?.store.connectionState() === "connected";
  });

  const pickedProfileDir = computed(
    () =>
      normalizeWorkspacePath(browseDraft()) ||
      normalizeWorkspacePath(browseResolvedPath() ?? ""),
  );

  const openProfileDirBrowser = () => {
    if (!canBrowseServerDir()) return;
    const current = props.agyGeminiDir.trim();
    browseDraft.set(current !== "" ? ensureTrailingSeparator(current) : "");
    browseResolvedPath.set(null);
    browseOpen.set(true);
  };

  const closeProfileDirBrowser = () => {
    browseOpen.set(false);
  };

  const confirmProfileDirBrowser = () => {
    const picked = pickedProfileDir();
    if (picked === "") return;
    props.onChangeAgyGeminiDir(picked);
    browseOpen.set(false);
  };

  return (
    <View class="gap-5" testID="settings-section-providers">
      <SettingsSectionHeading
        title="Providers"
        description="Inspect registered agent drivers, refresh discovered models, and configure binary paths."
        actionLabel={props.providersRefreshingAll ? "Refreshing…" : "Refresh all"}
        actionBusy={props.providersRefreshingAll}
        actionDisabled={props.providersRefreshingAll || props.activeEnvironmentId === null}
        onAction={props.onRefreshAll}
        actionTestID="settings-providers-refresh-all"
      />

      <If
        when={props.activeEnvironmentId !== null}
        else={<NoServerNotice onOpenPairing={props.onOpenPairing} />}
      >
        <View class="gap-5">
          <ToneAlert message={props.providersError} />
          <ToneAlert message={props.providersSuccess} tone="success" />

          <TargetAnchor
            id="providers-registered"
            highlighted={props.highlightedTargetId === "providers-registered"}
            onTargetRef={props.onTargetRef}
          >
            <SettingsGroup
              label={`Registered Providers (${props.providers.length})`}
              description="Pi, Codex, Antigravity, and Claude instances reported by the active server."
            >
              <If
                when={props.providers.length > 0}
                else={
                  <CardContent class="py-6">
                    <Text class="text-sm text-muted-foreground">
                      No providers reported yet. Try refreshing the provider list.
                    </Text>
                  </CardContent>
                }
              >
                <Each of={props.providers} key={(provider) => provider.instanceId}>
                  {(provider, index) => (
                    <View>
                      <If when={index() > 0}>
                        <Separator class="bg-border/50" />
                      </If>
                      <View class="flex-row items-center justify-between gap-4 px-6 py-4">
                        <View class="flex-1 min-w-0 gap-1">
                          <View class="flex-row flex-wrap items-center gap-2">
                            <ProviderIcon
                              provider={provider().driver || provider().instanceId}
                              size="md"
                              testID={`settings-provider-icon-${provider().instanceId}`}
                            />
                            <Text class="text-sm font-medium text-foreground truncate">
                              {provider().displayName}
                            </Text>
                            <Text class="font-mono text-xs text-muted-foreground">
                              {provider().driver}
                            </Text>
                            <UiBadge
                              label={providerStatusMeta(provider().status).label}
                              tone={providerStatusMeta(provider().status).tone}
                            />
                            <If when={!provider().enabled}>
                              <UiBadge label="Disabled" tone="neutral" />
                            </If>
                          </View>
                          <View class="flex-row flex-wrap items-center gap-2">
                            <Text class="font-mono text-xs text-muted-foreground">
                              {`${provider().models.length} ${provider().models.length === 1 ? "model" : "models"}`}
                            </Text>
                            <Text class="font-mono text-xs text-muted-foreground">
                              {provider().instanceId}
                            </Text>
                          </View>
                          <If when={providerStatusDetail(provider().status)}>
                            {(detail) => (
                              <Text class="text-xs text-amber-700 dark:text-amber-300 select-text">
                                {detail()}
                              </Text>
                            )}
                          </If>
                        </View>
                        <UiButton
                          size="sm"
                          variant="secondary"
                          label={
                            props.refreshingProviderId === provider().instanceId
                              ? "Refreshing…"
                              : "Refresh models"
                          }
                          disabled={props.refreshingProviderId !== null}
                          leading={
                            <UiIcon
                              name="refresh"
                              motion={
                                props.refreshingProviderId === provider().instanceId
                                  ? "spin"
                                  : undefined
                              }
                              class="size-3.5 shrink-0 tint-foreground"
                            />
                          }
                          onPress={() => props.onRefreshProvider(provider())}
                          testID={`settings-provider-refresh-${provider().instanceId}`}
                        />
                      </View>
                    </View>
                  )}
                </Each>
              </If>
            </SettingsGroup>
          </TargetAnchor>

          <SettingsGroup
            label="Binary & Profile Paths"
            description="Leave blank to let cgear-server auto-detect executables and profile directories."
          >
            <SettingsRow
              targetId="path-pi"
              scope="environment"
              showScopeBadge={props.showScopeBadge}
              highlighted={props.highlightedTargetId === "path-pi"}
              onTargetRef={props.onTargetRef}
              title="Pi binary path"
              titleLeading={<ProviderIcon provider="pi" size="sm" />}
              description="Leave blank to auto-detect (including mise shims). Refresh models to validate."
              control={
                <SettingsShortInput
                  onInputRef={(el) => props.onControlRef("path-pi", el)}
                  value={props.piBin}
                  onChange={props.onChangePiBin}
                  placeholder="pi (auto-detected)"
                  testID="settings-path-pi"
                  mono
                />
              }
            />
            <SettingsRow
              targetId="path-codex"
              scope="environment"
              showScopeBadge={props.showScopeBadge}
              highlighted={props.highlightedTargetId === "path-codex"}
              onTargetRef={props.onTargetRef}
              title="Codex binary path"
              titleLeading={<ProviderIcon provider="codex" size="sm" />}
              description="Leave blank to auto-detect."
              control={
                <SettingsShortInput
                  onInputRef={(el) => props.onControlRef("path-codex", el)}
                  value={props.codexBin}
                  onChange={props.onChangeCodexBin}
                  placeholder="codex (auto-detected)"
                  testID="settings-path-codex"
                  mono
                />
              }
            />
            <SettingsRow
              targetId="path-agy"
              scope="environment"
              showScopeBadge={props.showScopeBadge}
              highlighted={props.highlightedTargetId === "path-agy"}
              onTargetRef={props.onTargetRef}
              title="Antigravity binary path"
              titleLeading={<ProviderIcon provider="antigravity" size="sm" />}
              description="Leave blank to auto-detect."
              control={
                <SettingsShortInput
                  onInputRef={(el) => props.onControlRef("path-agy", el)}
                  value={props.agyBin}
                  onChange={props.onChangeAgyBin}
                  placeholder="agy (auto-detected)"
                  testID="settings-path-agy"
                  mono
                />
              }
            />
            <SettingsRow
              targetId="path-agy-gemini"
              scope="environment"
              showScopeBadge={props.showScopeBadge}
              highlighted={props.highlightedTargetId === "path-agy-gemini"}
              onTargetRef={props.onTargetRef}
              title="Antigravity Gemini dir"
              titleLeading={<ProviderIcon provider="antigravity" size="sm" />}
              description="Profile directory for Antigravity."
              control={
                <View class="flex-row items-center gap-2">
                  <SettingsShortInput
                    onInputRef={(el) => props.onControlRef("path-agy-gemini", el)}
                    value={props.agyGeminiDir}
                    onChange={props.onChangeAgyGeminiDir}
                    placeholder="~/.gemini"
                    testID="settings-path-agy-gemini"
                    mono
                  />
                  <UiButton
                    variant="secondary"
                    label="Browse…"
                    disabled={!canBrowseServerDir()}
                    onPress={openProfileDirBrowser}
                    testID="settings-path-agy-gemini-browse"
                  />
                </View>
              }
            />
            <View class="flex-row items-center justify-between gap-3 px-6 py-4">
              <View class="flex-1 min-w-0 gap-1">
                <ToneAlert message={props.pathsError} />
                <ToneAlert message={props.pathsSuccess} tone="success" />
              </View>
              <UiButton
                variant="primary"
                size="md"
                label={props.pathsSaving ? "Saving…" : "Save paths"}
                disabled={props.pathsSaving || props.settingsLoading}
                leading={props.pathsSaving ? <Spinner class="size-3.5" /> : undefined}
                onPress={props.onSavePaths}
                testID="settings-save-paths"
              />
            </View>
          </SettingsGroup>

          <AcpAgentsSection
            activeEnvironmentId={props.activeEnvironmentId}
            isAllMachinesScope={props.isAllMachinesScope}
            acpAgents={props.acpAgents}
            acpSettingsLoaded={props.acpSettingsLoaded}
            settingsError={props.settingsError}
            providers={props.providers}
            settingsLoading={props.settingsLoading}
            highlightedTargetId={props.highlightedTargetId}
            onTargetRef={props.onTargetRef}
            onSaveAcpAgents={props.onSaveAcpAgents}
            onRetryLoadSettings={props.onRetryLoadSettings}
          />
        </View>
      </If>

      <If when={props.registry}>
        {(registry) => (
          <Dialog
            open={browseOpen()}
            onOpenChange={({ open }) => {
              if (!open) closeProfileDirBrowser();
            }}
          >
            <DialogContent
              showCloseButton={true}
              class="sm:max-w-xl p-6 gap-0 overflow-hidden bg-popover"
            >
              <View
                testID="settings-agy-gemini-browse-dialog"
                class="flex-col gap-3"
                style={{ height: 500 }}
              >
                <DialogHeader class="shrink-0">
                  <DialogTitle text="Antigravity profile directory" />
                  <DialogDescription text="Select the profile directory on the active server." />
                </DialogHeader>

                <ServerDirectoryBrowser
                  registry={registry()}
                  environmentId={props.activeEnvironmentId}
                  value={browseDraft()}
                  onChange={browseDraft.set}
                  onResolvedPathChange={browseResolvedPath.set}
                  onSubmit={confirmProfileDirBrowser}
                  autoFocus={browseOpen()}
                  placeholder="~/.gemini/"
                  headerLabel="Directories"
                  showGitBadge={false}
                  inputTestID="settings-agy-gemini-browse-input"
                  listTestID="settings-agy-gemini-browse-list"
                  homeButtonTestID="settings-agy-gemini-browse-home"
                  refreshButtonTestID="settings-agy-gemini-browse-refresh"
                  inputAccessibilityLabel="Antigravity profile directory"
                />

                <DialogFooter class="shrink-0">
                  <UiButton
                    variant="secondary"
                    label="Cancel"
                    onPress={closeProfileDirBrowser}
                    testID="settings-agy-gemini-browse-cancel"
                  />
                  <UiButton
                    variant="primary"
                    label="Select folder"
                    disabled={pickedProfileDir() === ""}
                    onPress={confirmProfileDirBrowser}
                    testID="settings-agy-gemini-browse-confirm"
                  />
                </DialogFooter>
              </View>
            </DialogContent>
          </Dialog>
        )}
      </If>
    </View>
  );
}
