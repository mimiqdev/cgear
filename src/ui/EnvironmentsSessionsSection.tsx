import { EnvironmentRoutesList } from "./EnvironmentRoutesList";
import type { ViewRef } from "nsh";
import { cleanup, computed, effect, signal, Text, View } from "nsh";
import { NumberInput } from "nsh/base";
import {
  Badge,
  CardContent,
  Collapsible,
  CollapsibleContent,
  Input,
  Popover,
  PopoverContent,
  Separator,
  Spinner,
  toast,
} from "nsh-shadcn";

import type {
  AdvertisedEndpoint,
  AuthorizedSessionInfo,
  CreateInviteResponse,
  EnvironmentId,
  RuntimeMode,
  ServerUpdateStatus,
  UpdateChannel,
} from "../contracts";
import type { ClientRegistry, SavedEnvironment } from "../runtime";
import { DEFAULT_APP_VERSION } from "../runtime/desktopUpdater";
import type { LinkedPairingPrefill } from "../runtime/linkedEnvironmentConnect";
import { copyTextToClipboard } from "./commandPaletteLogic";
import {
  HoverCollapsibleTrigger,
  HoverView,
  UiIcon,
} from "./icons";
import { RUNTIME_MODES, describeError, runtimeModeLabel } from "./logic";
import { formatServerInviteJson } from "./PairedServersCard";
import { PeerLinksPanel } from "./PeerLinksPanel";
import { UiButton, UiSelect, UiTooltip } from "./primitives";
import {
  compareSemver,
  deriveServerUpdatePresentation,
  formatShortSha,
  formatVersionTag,
  formatVersionWithSha,
  type ServerUpdatePhase,
} from "./serverUpdateLogic";
import {
  deviceIconForSession,
  formatDeviceMetaLabel,
  formatExpiryCountdown,
  formatRelativeTime,
  formatScopeCountLabel,
  isSessionExpired,
  partitionAuthorizedSessions,
} from "./sessionsUiLogic";
import {
  NoServerNotice,
  RUNTIME_MODE_ITEMS,
  SettingsGroup,
  SettingsRow,
  SettingsSectionHeading,
  SettingsShortInput,
  SettingsSwitch,
  TargetAnchor,
  ToneAlert,
  badgeToneClass,
  formatTimestamp,
} from "./SettingsPrimitives";
import type { SettingsTargetId } from "./settingsSearch";

export interface EnvironmentsSessionsSectionProps {
  registry: ClientRegistry;
  activeEnvironmentId: EnvironmentId | null;
  currentSessionId: string | null;
  open: boolean;
  endpoints: readonly AdvertisedEndpoint[];
  endpointsLoading: boolean;
  endpointsError: string | null;
  onRefreshEndpoints: (envId: EnvironmentId) => void;
  sessions: readonly AuthorizedSessionInfo[];
  sessionsLoading: boolean;
  sessionsError: string | null;
  onRefreshSessions: (envId: EnvironmentId, options?: { includeRevoked?: boolean }) => void;
  onSessionsChange: (next: AuthorizedSessionInfo[]) => void;
  allowPeerClientPairing: boolean;
  allowPeerClientPairingMixed: boolean;
  onToggleAllowPeerClientPairing: (checked: boolean) => void;
  showScopeBadge: boolean;
  highlightedTargetId: SettingsTargetId | null;
  onTargetRef: (id: SettingsTargetId, el: ViewRef | null) => void;
  onControlRef: (id: SettingsTargetId, el: { focus: () => void } | null) => void;
  onOpenPairing?: (prefill?: LinkedPairingPrefill) => void;
}

function formatInvitePairingPayload(
  invite: CreateInviteResponse,
  server?: Pick<SavedEnvironment, "host" | "port" | "useTls" | "serverPublicKey"> | null,
): string | null {
  const serverPublicKey = invite.serverPublicKey?.trim();
  if (!serverPublicKey) return null;
  return formatServerInviteJson(invite, server ?? undefined);
}

export function EnvironmentsSessionsSection(props: EnvironmentsSessionsSectionProps) {
  const nowMs = signal(Date.now());

  const copiedEndpointUrl = signal<string | null>(null);
  let endpointCopyTimer: ReturnType<typeof setTimeout> | null = null;
  const resetEndpointCopyStatus = () => {
    if (endpointCopyTimer !== null) {
      clearTimeout(endpointCopyTimer);
      endpointCopyTimer = null;
    }
    copiedEndpointUrl.set(null);
  };

  const inviteLabel = signal("");
  const inviteTtl = signal<number | null>(600);
  const inviteMaxMode = signal<RuntimeMode>("approval-required");
  const inviteBusy = signal(false);
  const inviteError = signal<string | null>(null);
  const generatedInvite = signal<CreateInviteResponse | null>(null);
  const inviteDetailsOpen = signal(false);
  const inviteCopyStatus = signal<"idle" | "copied" | "failed">("idle");
  let inviteCopyTimer: ReturnType<typeof setTimeout> | null = null;
  const resetInviteCopyStatus = () => {
    if (inviteCopyTimer !== null) {
      clearTimeout(inviteCopyTimer);
      inviteCopyTimer = null;
    }
    inviteCopyStatus.set("idle");
  };

  const sessionsSuccess = signal<string | null>(null);
  const sessionsActionError = signal<string | null>(null);
  const revokingSessionId = signal<string | null>(null);
  const confirmingSessionId = signal<string | null>(null);
  const confirmingRevokeAll = signal(false);
  const revokingAll = signal(false);
  const historyOpen = signal(false);
  const historyLoadedEnvId = signal<EnvironmentId | null>(null);
  const purgingHistory = signal(false);
  const confirmingPurge = signal(false);

  const activeServer = computed(() => {
    const envId = props.activeEnvironmentId;
    if (envId === null) return null;
    const envs = props.registry.environments?.() ?? [];
    return envs.find((entry) => entry.environmentId === envId) ?? null;
  });
  const serverNameDraft = signal("");
  const serverRenameBusy = signal(false);
  const serverRenameError = signal<string | null>(null);
  const serverRenameNote = signal<string | null>(null);

  const serverUpdatePhase = signal<ServerUpdatePhase>("idle");
  const serverUpdateStatus = signal<ServerUpdateStatus | null>(null);
  const selectedUpdateChannel = signal<UpdateChannel | null>(null);
  const persistedServerVersion = signal<string | null>(null);
  const persistedCommitSha = signal<string | null>(null);
  const channelSaving = signal(false);
  const serverUpdateError = signal<string | null>(null);
  const serverUpdateNotice = signal<string | null>(null);
  const serverUpdateNoticeTone = signal<"info" | "success" | "warning">("info");
  const updateCmdCopied = signal(false);
  let updateCmdCopyTimer: ReturnType<typeof setTimeout> | null = null;
  let updateRestartTimer: ReturnType<typeof setTimeout> | null = null;
  let sawRestartDisconnect = false;
  let pendingRestartChannel: UpdateChannel | null = null;
  let pendingRestartTargetVersion: string | null = null;
  let pendingRestartTargetCommitSha: string | null = null;
  let updateCheckSeq = 0;

  const clearUpdateCmdCopyTimer = () => {
    if (updateCmdCopyTimer !== null) {
      clearTimeout(updateCmdCopyTimer);
      updateCmdCopyTimer = null;
    }
    updateCmdCopied.set(false);
  };

  const clearUpdateRestartTimer = () => {
    if (updateRestartTimer !== null) {
      clearTimeout(updateRestartTimer);
      updateRestartTimer = null;
    }
    sawRestartDisconnect = false;
    pendingRestartChannel = null;
    pendingRestartTargetVersion = null;
    pendingRestartTargetCommitSha = null;
  };

  const activeServerStore = computed(() => {
    const envId = props.activeEnvironmentId;
    if (envId === null) return null;
    return props.registry.getStore?.(envId) ?? null;
  });

  const activeServerVersion = computed(() => {
    const desc = activeServerStore()?.descriptor() ?? null;
    return desc?.version ?? null;
  });

  const activeUpdateChannel = computed<UpdateChannel>(
    () => selectedUpdateChannel() ?? serverUpdateStatus()?.channel ?? "stable",
  );

  const serverUpdatePresentation = computed(() =>
    deriveServerUpdatePresentation({
      serverVersion: persistedServerVersion() ?? activeServerVersion(),
      currentCommitSha: persistedCommitSha(),
      clientVersion: DEFAULT_APP_VERSION,
      status: serverUpdateStatus(),
      selectedChannel: selectedUpdateChannel() ?? undefined,
      maxRuntimeMode: activeServer()?.maxRuntimeMode ?? null,
      phase: serverUpdatePhase(),
    }),
  );

  const loadPersistedUpdateChannel = async (envId: EnvironmentId) => {
    const fetchChannel = props.registry.fetchServerUpdateChannel?.bind(props.registry);
    if (!fetchChannel) return;
    if (
      serverUpdatePhase() === "checking" ||
      serverUpdatePhase() === "updating" ||
      serverUpdatePhase() === "restarting" ||
      channelSaving()
    ) {
      return;
    }
    const seq = ++updateCheckSeq;
    try {
      const info = await fetchChannel(envId);
      if (props.activeEnvironmentId !== envId || seq !== updateCheckSeq) return;
      selectedUpdateChannel.set(info.channel);
      persistedServerVersion.set(info.currentVersion);
      persistedCommitSha.set(info.currentCommitSha ?? null);
    } catch {
      // Ignore silent preload failures (e.g. offline server or transient error).
    }
  };

  const checkServerUpdate = async (explicitChannel?: UpdateChannel) => {
    const envId = props.activeEnvironmentId;
    if (
      envId === null ||
      serverUpdatePhase() === "updating" ||
      serverUpdatePhase() === "restarting"
    ) {
      return;
    }
    if (explicitChannel === undefined && serverUpdatePhase() === "checking") {
      return;
    }
    const seq = ++updateCheckSeq;
    serverUpdatePhase.set("checking");
    serverUpdateError.set(null);
    serverUpdateNotice.set(null);
    try {
      const status = await props.registry.fetchServerUpdateStatus(envId, explicitChannel);
      if (props.activeEnvironmentId !== envId || seq !== updateCheckSeq) return;
      serverUpdateStatus.set(status);
      selectedUpdateChannel.set(status.channel);
      serverUpdatePhase.set("idle");
    } catch (error) {
      if (props.activeEnvironmentId !== envId || seq !== updateCheckSeq) return;
      serverUpdatePhase.set("error");
      serverUpdateError.set(describeError(error));
    }
  };

  const switchUpdateChannel = async (nextChannel: UpdateChannel) => {
    const envId = props.activeEnvironmentId;
    if (
      envId === null ||
      channelSaving() ||
      activeServer()?.maxRuntimeMode !== "full-access" ||
      serverUpdatePhase() === "updating" ||
      serverUpdatePhase() === "restarting"
    ) {
      return;
    }
    if (nextChannel === activeUpdateChannel() && serverUpdateStatus()?.channel === nextChannel) {
      return;
    }
    const seq = ++updateCheckSeq;
    const prevChannel = selectedUpdateChannel();
    channelSaving.set(true);
    selectedUpdateChannel.set(nextChannel);
    serverUpdateError.set(null);
    serverUpdateNotice.set(null);
    try {
      const saved = await props.registry.setServerUpdateChannel(envId, nextChannel);
      if (props.activeEnvironmentId !== envId || seq !== updateCheckSeq) return;
      selectedUpdateChannel.set(saved.channel);
      persistedServerVersion.set(saved.currentVersion);
      persistedCommitSha.set(saved.currentCommitSha ?? null);
      serverUpdateStatus.set(null);
      await checkServerUpdate(saved.channel);
    } catch (error) {
      if (props.activeEnvironmentId !== envId || seq !== updateCheckSeq) return;
      selectedUpdateChannel.set(prevChannel);
      serverUpdatePhase.set("error");
      serverUpdateError.set(describeError(error));
    } finally {
      if (props.activeEnvironmentId === envId) {
        channelSaving.set(false);
      }
    }
  };

  const confirmServerUpdate = async () => {
    const envId = props.activeEnvironmentId;
    if (
      envId === null ||
      serverUpdatePhase() === "updating" ||
      serverUpdatePhase() === "restarting"
    ) {
      return;
    }
    const targetChannel = serverUpdatePresentation().channel;
    const seq = ++updateCheckSeq;
    clearUpdateRestartTimer();
    serverUpdatePhase.set("updating");
    serverUpdateError.set(null);
    serverUpdateNotice.set(null);
    try {
      const res = await props.registry.triggerServerUpdate(envId, { channel: targetChannel });
      if (props.activeEnvironmentId !== envId || seq !== updateCheckSeq) return;
      const targetLabel = formatVersionWithSha(
        res.targetVersion,
        res.targetCommitSha,
        res.channel,
      );
      const prevLabel = formatVersionWithSha(
        res.previousVersion,
        res.previousCommitSha,
        res.channel,
      );
      if (!res.updated) {
        serverUpdatePhase.set("idle");
        serverUpdateNoticeTone.set("success");
        serverUpdateNotice.set(`Server is already up to date (${targetLabel}).`);
        return;
      }
      if (res.restarting) {
        sawRestartDisconnect = false;
        pendingRestartChannel = res.channel;
        pendingRestartTargetVersion = res.targetVersion;
        pendingRestartTargetCommitSha = formatShortSha(res.targetCommitSha);
        serverUpdatePhase.set("restarting");
        serverUpdateNoticeTone.set("info");
        serverUpdateNotice.set(
          `Updated ${prevLabel} → ${targetLabel}. Restarting server…`,
        );
        updateRestartTimer = setTimeout(() => {
          updateRestartTimer = null;
          if (serverUpdatePhase() === "restarting") {
            pendingRestartChannel = null;
            pendingRestartTargetVersion = null;
            pendingRestartTargetCommitSha = null;
            serverUpdatePhase.set("idle");
            serverUpdateNoticeTone.set("warning");
            serverUpdateNotice.set(
              `Update installed (${targetLabel}). Reconnect or run \`systemctl --user restart cgear.service\` if it has not come back yet.`,
            );
          }
        }, 60_000);
        return;
      }
      serverUpdatePhase.set("idle");
      serverUpdateStatus.set(null);
      serverUpdateNoticeTone.set("success");
      serverUpdateNotice.set(
        `Updated ${prevLabel} → ${targetLabel}. Restart the server to run the new build.`,
      );
      toast.success(`Server updated to ${targetLabel}.`);
    } catch (error) {
      if (props.activeEnvironmentId !== envId || seq !== updateCheckSeq) return;
      serverUpdatePhase.set("error");
      serverUpdateError.set(describeError(error));
    }
  };

  const copyUpdateCommand = async () => {
    clearUpdateCmdCopyTimer();
    const cmd = serverUpdatePresentation().cliCommand;
    try {
      const ok = await copyTextToClipboard(cmd);
      if (ok) {
        updateCmdCopied.set(true);
        toast.success("Update command copied");
      } else {
        toast.error("Failed to copy command");
      }
    } catch {
      toast.error("Failed to copy command");
    }
    updateCmdCopyTimer = setTimeout(() => {
      updateCmdCopyTimer = null;
      updateCmdCopied.set(false);
    }, 1800);
  };

  const verifyServerVersionAfterRestart = async (
    envId: EnvironmentId,
    expectedChannel: UpdateChannel | null,
    expectedVersion: string | null,
    expectedCommitSha: string | null,
  ) => {
    const seq = ++updateCheckSeq;
    serverUpdatePhase.set("checking");
    serverUpdateError.set(null);
    serverUpdateNoticeTone.set("info");
    serverUpdateNotice.set("Reconnected — verifying server version…");
    try {
      const status = await props.registry.fetchServerUpdateStatus(
        envId,
        expectedChannel ?? undefined,
      );
      if (props.activeEnvironmentId !== envId || seq !== updateCheckSeq) return;
      serverUpdateStatus.set(status);
      selectedUpdateChannel.set(status.channel);
      persistedServerVersion.set(status.currentVersion);
      persistedCommitSha.set(status.currentCommitSha ?? null);
      serverUpdatePhase.set("idle");
      const channel = expectedChannel ?? status.channel;
      const currentLabel = formatVersionWithSha(
        status.currentVersion,
        status.currentCommitSha,
        channel,
      );
      if (channel === "nightly" && expectedCommitSha !== null) {
        const currentSha = formatShortSha(status.currentCommitSha);
        if (currentSha === expectedCommitSha) {
          serverUpdateNoticeTone.set("success");
          serverUpdateNotice.set(`Server restarted and is now running ${currentLabel}.`);
          toast.success(`Server restarted (${currentLabel}).`);
        } else {
          serverUpdateNoticeTone.set("warning");
          serverUpdateNotice.set(
            `Reconnected to ${currentLabel} (expected commit ${expectedCommitSha}).`,
          );
          toast.warning(
            `Reconnected to ${currentLabel} (expected commit ${expectedCommitSha}).`,
          );
        }
      } else if (expectedVersion !== null && compareSemver(status.currentVersion, expectedVersion) === 0) {
        serverUpdateNoticeTone.set("success");
        serverUpdateNotice.set(`Server restarted and is now running ${currentLabel}.`);
        toast.success(`Server restarted (${currentLabel}).`);
      } else if (expectedVersion !== null) {
        const expectedLabel = formatVersionTag(expectedVersion);
        serverUpdateNoticeTone.set("warning");
        serverUpdateNotice.set(`Reconnected to ${currentLabel} (expected ${expectedLabel}).`);
        toast.warning(`Reconnected to ${currentLabel} (expected ${expectedLabel}).`);
      } else {
        serverUpdateNoticeTone.set("success");
        serverUpdateNotice.set(`Reconnected to ${currentLabel}.`);
      }
    } catch (error) {
      if (props.activeEnvironmentId !== envId || seq !== updateCheckSeq) return;
      serverUpdatePhase.set("error");
      serverUpdateNotice.set(null);
      serverUpdateError.set(
        `Reconnected, but failed to verify server version: ${describeError(error)}`,
      );
    }
  };

  // Detect WebSocket disconnect + reconnect after triggering a remote restart.
  effect(() => {
    if (serverUpdatePhase() !== "restarting") return;
    const state = activeServerStore()?.connectionState() ?? null;
    if (state === null) return;
    if (state !== "connected") {
      sawRestartDisconnect = true;
      return;
    }
    if (sawRestartDisconnect) {
      const envId = props.activeEnvironmentId;
      const expectedChannel = pendingRestartChannel;
      const expectedVersion = pendingRestartTargetVersion;
      const expectedCommitSha = pendingRestartTargetCommitSha;
      clearUpdateRestartTimer();
      serverUpdateStatus.set(null);
      if (envId === null) {
        serverUpdatePhase.set("idle");
        return;
      }
      void verifyServerVersionAfterRestart(
        envId,
        expectedChannel,
        expectedVersion,
        expectedCommitSha,
      );
    }
  });

  effect(() => {
    const current = activeServer();
    serverNameDraft.set(current?.displayName ?? "");
    serverRenameError.set(null);
    serverRenameNote.set(null);
  });

  const submitServerRename = async () => {
    const envId = props.activeEnvironmentId;
    const current = activeServer();
    if (envId === null || current === null || serverRenameBusy()) return;
    const trimmed = serverNameDraft().trim();
    if (trimmed === "") {
      serverRenameError.set("Server name must not be empty.");
      return;
    }
    if (trimmed === current.displayName) {
      serverRenameError.set(null);
      return;
    }
    serverRenameBusy.set(true);
    serverRenameError.set(null);
    serverRenameNote.set(null);
    try {
      const result = await props.registry.renameEnvironment(envId, trimmed);
      serverNameDraft.set(result.saved.displayName);
      if (result.warning !== undefined) {
        serverRenameNote.set(result.warning);
        toast.warning(`Renamed to ${result.saved.displayName}.`, {
          description: result.warning,
        });
      } else {
        toast.success(`Renamed server to ${result.saved.displayName}.`);
      }
    } catch (error) {
      serverRenameError.set(describeError(error));
    } finally {
      serverRenameBusy.set(false);
    }
  };

  cleanup(() => {
    resetEndpointCopyStatus();
    resetInviteCopyStatus();
    clearUpdateCmdCopyTimer();
    clearUpdateRestartTimer();
  });

  // Tick every second only while an invite is displayed and the section is open.
  effect(() => {
    const invite = generatedInvite();
    if (!props.open || invite === null) return;
    const timer = setInterval(() => {
      nowMs.set(Date.now());
    }, 1000);
    cleanup(() => clearInterval(timer));
  });

  // Reset per-environment transient state when switching active environment.
  let previousEnvId = props.activeEnvironmentId;
  effect(() => {
    const envId = props.activeEnvironmentId;
    if (envId === previousEnvId) return;
    previousEnvId = envId;
    generatedInvite.set(null);
    inviteDetailsOpen.set(false);
    inviteError.set(null);
    confirmingSessionId.set(null);
    confirmingRevokeAll.set(false);
    confirmingPurge.set(false);
    sessionsSuccess.set(null);
    sessionsActionError.set(null);
    historyOpen.set(false);
    historyLoadedEnvId.set(null);
    ++updateCheckSeq;
    serverUpdatePhase.set("idle");
    serverUpdateStatus.set(null);
    selectedUpdateChannel.set(null);
    persistedServerVersion.set(null);
    persistedCommitSha.set(null);
    channelSaving.set(false);
    serverUpdateError.set(null);
    serverUpdateNotice.set(null);
    serverUpdateNoticeTone.set("info");
    clearUpdateCmdCopyTimer();
    clearUpdateRestartTimer();
  });

  // Load persisted update channel locally (no GitHub API call) when opening Settings or switching servers.
  let loadedChannelEnvId: EnvironmentId | null = null;
  effect(() => {
    const envId = props.activeEnvironmentId;
    if (!props.open || envId === null) {
      loadedChannelEnvId = null;
      return;
    }
    if (loadedChannelEnvId === envId) return;
    loadedChannelEnvId = envId;
    void loadPersistedUpdateChannel(envId);
  });

  const partitioned = computed(() =>
    partitionAuthorizedSessions(props.sessions, nowMs()),
  );
  const activeCount = computed(
    () => partitioned().devices.length + partitioned().peerLinks.length,
  );
  const otherActiveSessions = computed(() =>
    [...partitioned().devices, ...partitioned().peerLinks].filter(
      (entry) => entry.sessionId !== props.currentSessionId,
    ),
  );
  const inviteCountdown = computed(() =>
    formatExpiryCountdown(generatedInvite()?.expiresAt, nowMs()),
  );

  const copyEndpointUrl = async (url: string) => {
    resetEndpointCopyStatus();
    try {
      const ok = await copyTextToClipboard(url);
      if (ok) {
        copiedEndpointUrl.set(url);
        toast.success("Endpoint URL copied");
      }
    } catch {
      copiedEndpointUrl.set(null);
    }
    endpointCopyTimer = setTimeout(() => {
      endpointCopyTimer = null;
      copiedEndpointUrl.set(null);
    }, 1800);
  };

  const generateInvite = async () => {
    const envId = props.activeEnvironmentId;
    if (envId === null || inviteBusy()) return;
    const ttlNumber = inviteTtl();
    if (ttlNumber === null || !Number.isInteger(ttlNumber) || ttlNumber <= 0) {
      inviteError.set("TTL seconds must be a positive integer.");
      return;
    }
    const label = inviteLabel().trim();
    inviteBusy.set(true);
    inviteError.set(null);
    try {
      const invite = await props.registry.createPairingInvite(envId, {
        ...(label !== "" ? { label } : {}),
        ttlSecs: ttlNumber,
        maxRuntimeMode: inviteMaxMode(),
      });
      generatedInvite.set(invite);
      inviteDetailsOpen.set(false);
      nowMs.set(Date.now());
      resetInviteCopyStatus();
      inviteLabel.set("");
    } catch (error) {
      inviteError.set(describeError(error));
    } finally {
      inviteBusy.set(false);
    }
  };

  const copyInvitePayload = async (invite: CreateInviteResponse) => {
    resetInviteCopyStatus();
    const formatted = formatInvitePairingPayload(invite, activeServer());
    const payload = formatted ?? invite.code;
    try {
      const ok = await copyTextToClipboard(payload);
      inviteCopyStatus.set(ok ? "copied" : "failed");
      if (ok) toast.success(formatted ? "Invite JSON copied" : "Invite code copied");
      else toast.error("Failed to copy invite");
    } catch {
      inviteCopyStatus.set("failed");
      toast.error("Failed to copy invite");
    }
    inviteCopyTimer = setTimeout(() => {
      inviteCopyTimer = null;
      inviteCopyStatus.set("idle");
    }, 2000);
  };

  const revokeSession = async (session: AuthorizedSessionInfo) => {
    const envId = props.activeEnvironmentId;
    if (envId === null || revokingSessionId() !== null || revokingAll()) return;
    confirmingSessionId.set(null);
    revokingSessionId.set(session.sessionId);
    sessionsActionError.set(null);
    sessionsSuccess.set(null);
    try {
      await props.registry.revokeAuthorizedSession(envId, session.sessionId);
      const next = props.sessions.filter((entry) => entry.sessionId !== session.sessionId);
      props.onSessionsChange(next);
      const msg =
        session.sessionId === props.currentSessionId
          ? "Signed out this device."
          : `Revoked session "${session.label}".`;
      sessionsSuccess.set(msg);
      toast.success(msg);
      if (historyOpen()) {
        props.onRefreshSessions(envId, { includeRevoked: true });
      } else {
        historyLoadedEnvId.set(null);
      }
    } catch (error) {
      sessionsActionError.set(describeError(error));
    } finally {
      revokingSessionId.set(null);
    }
  };

  const revokeAllOtherDevices = async () => {
    const envId = props.activeEnvironmentId;
    if (envId === null || revokingAll() || revokingSessionId() !== null) return;
    const targets = otherActiveSessions();
    if (targets.length === 0) {
      confirmingRevokeAll.set(false);
      return;
    }
    confirmingRevokeAll.set(false);
    revokingAll.set(true);
    sessionsActionError.set(null);
    sessionsSuccess.set(null);
    const revokedIds = new Set<string>();
    const failures: string[] = [];
    for (const target of targets) {
      try {
        await props.registry.revokeAuthorizedSession(envId, target.sessionId);
        revokedIds.add(target.sessionId);
      } catch (error) {
        failures.push(`${target.label}: ${describeError(error)}`);
      }
    }
    if (revokedIds.size > 0) {
      props.onSessionsChange(
        props.sessions.filter((entry) => !revokedIds.has(entry.sessionId)),
      );
      const msg =
        revokedIds.size === 1
          ? "Revoked 1 other session."
          : `Revoked ${revokedIds.size} other sessions.`;
      sessionsSuccess.set(msg);
      toast.success(msg);
    }
    if (failures.length > 0) {
      sessionsActionError.set(`Failed to revoke: ${failures.join("; ")}`);
    }
    if (historyOpen()) {
      props.onRefreshSessions(envId, { includeRevoked: true });
    } else if (revokedIds.size > 0) {
      historyLoadedEnvId.set(null);
    }
    revokingAll.set(false);
  };

  const toggleHistory = (open: boolean) => {
    historyOpen.set(open);
    confirmingPurge.set(false);
    nowMs.set(Date.now());
    const envId = props.activeEnvironmentId;
    if (open && envId !== null && historyLoadedEnvId() !== envId) {
      historyLoadedEnvId.set(envId);
      props.onRefreshSessions(envId, { includeRevoked: true });
    }
  };

  const clearHistory = async () => {
    const envId = props.activeEnvironmentId;
    if (envId === null || purgingHistory()) return;
    confirmingPurge.set(false);
    purgingHistory.set(true);
    sessionsActionError.set(null);
    sessionsSuccess.set(null);
    try {
      const result = await props.registry.purgeRevokedSessions(envId);
      const activeOnly = props.sessions.filter(
        (entry) => entry.revokedAt === null && !isSessionExpired(entry, nowMs()),
      );
      props.onSessionsChange(activeOnly);
      const msg =
        result.deletedCount === 0
          ? "No revoked or expired sessions to clear."
          : result.deletedCount === 1
            ? "Cleared 1 history entry."
            : `Cleared ${result.deletedCount} history entries.`;
      sessionsSuccess.set(msg);
      toast.success(msg);
    } catch (error) {
      sessionsActionError.set(describeError(error));
    } finally {
      purgingHistory.set(false);
    }
  };

  const combinedSessionsError = computed(
    () => sessionsActionError() ?? props.sessionsError,
  );

  const renderSessionRow = (
    entry: () => AuthorizedSessionInfo,
    showDivider: boolean,
  ) => {
    const isSelf = () => entry().sessionId === props.currentSessionId;
    const isRevoking = () => revokingSessionId() === entry().sessionId;
    const isConfirming = () => confirmingSessionId() === entry().sessionId;
    const metaParts = () => {
      const current = entry();
      const parts = [runtimeModeLabel(current.maxRuntimeMode)];
      const deviceMeta = formatDeviceMetaLabel(current);
      if (deviceMeta !== null) parts.push(deviceMeta);
      parts.push(
        current.lastSeenAt !== null
          ? `Last seen ${formatRelativeTime(current.lastSeenAt, nowMs())}`
          : "Never seen",
      );
      parts.push(`Created ${formatRelativeTime(current.createdAt, nowMs())}`);
      return parts.join(" · ");
    };
    const exactTooltipLines = () => {
      const current = entry();
      const lines = [
        `Created: ${formatTimestamp(current.createdAt)}`,
        `Last seen: ${current.lastSeenAt !== null ? formatTimestamp(current.lastSeenAt) : "Never"}`,
      ];
      if (current.expiresAt) lines.push(`Expires: ${formatTimestamp(current.expiresAt)}`);
      return lines;
    };

    return (
      <View
        testID={`settings-session-row-${entry().sessionId}`}
        class="flex-row items-center gap-3 px-6 py-3.5"
        classList={{ "border-t border-border/60": showDivider }}
      >
        <View class="size-8 shrink-0 items-center justify-center rounded-md bg-muted/60">
          <UiIcon
            name={deviceIconForSession(entry())}
            class="size-4 shrink-0 tint-muted-foreground"
          />
        </View>
        <View class="flex-1 min-w-0 gap-0.5">
          <View class="flex-row flex-wrap items-center gap-2">
            <Text class="text-sm font-medium text-foreground truncate">
              {entry().label}
            </Text>
            <If when={isSelf()}>
              <Badge label="This device" variant="secondary" />
            </If>
          </View>
          <View class="flex-row flex-wrap items-center gap-x-2 gap-y-0.5">
            <UiTooltip
              side="top"
              align="start"
              lines={exactTooltipLines()}
              trigger={
                <View focusable={false}>
                  <Text class="text-xs text-muted-foreground">
                    {metaParts()}
                  </Text>
                </View>
              }
            />
            <If when={entry().scopes.length > 0}>
              <Popover
                side="bottom"
                align="start"
                trigger={
                  <HoverView
                    role="button"
                    focusable
                    testID={`settings-session-scopes-${entry().sessionId}`}
                    accessibilityLabel={`Show scopes for ${entry().label}`}
                    class="flex-row items-center gap-0.5 rounded px-1 py-0.5 text-muted-foreground hover:bg-accent/70 hover:text-foreground"
                  >
                    <Text class="text-xs text-current">
                      {formatScopeCountLabel(entry().scopes)}
                    </Text>
                    <UiIcon name="chevronRight" class="size-3 shrink-0 text-current" />
                  </HoverView>
                }
              >
                <PopoverContent class="w-64 gap-1.5 p-3">
                  <Text class="text-xs font-medium text-foreground">
                    Authorized scopes
                  </Text>
                  <View class="gap-1">
                    <Each of={entry().scopes} key={(scope) => scope}>
                      {(scope) => (
                        <Text class="font-mono text-xs text-muted-foreground select-text">
                          {scope()}
                        </Text>
                      )}
                    </Each>
                  </View>
                </PopoverContent>
              </Popover>
            </If>
          </View>
        </View>
        <View class="shrink-0 flex-row items-center gap-1.5">
          <If
            when={isConfirming()}
            else={
              <UiButton
                size="xs"
                variant="ghost"
                label={isRevoking() ? "Revoking…" : isSelf() ? "Sign out" : "Revoke"}
                disabled={revokingSessionId() !== null || revokingAll()}
                leading={
                  isSelf() ? (
                    <UiIcon name="logOut" class="size-3.5 shrink-0 text-current" />
                  ) : undefined
                }
                onPress={() => confirmingSessionId.set(entry().sessionId)}
                testID={
                  isSelf()
                    ? `settings-session-signout-${entry().sessionId}`
                    : `settings-session-revoke-${entry().sessionId}`
                }
                class={isSelf() ? undefined : "hover:text-red-600 dark:hover:text-red-400"}
              />
            }
          >
            <UiButton
              size="xs"
              variant="danger"
              label={isSelf() ? "Confirm sign out" : "Confirm revoke"}
              disabled={revokingSessionId() !== null}
              leading={isRevoking() ? <Spinner class="size-3" /> : undefined}
              onPress={() => void revokeSession(entry())}
              testID={`settings-session-confirm-${entry().sessionId}`}
            />
            <UiButton
              size="xs"
              variant="ghost"
              label="Cancel"
              onPress={() => confirmingSessionId.set(null)}
            />
          </If>
        </View>
      </View>
    );
  };

  return (
    <View class="gap-5">
      <SettingsSectionHeading
        title="Access & Sessions"
        description="Manage this server's identity, updates, advertised endpoints, pairing invites, linked hosts, and authorized sessions."
      />

      <If
        when={props.activeEnvironmentId !== null}
        else={<NoServerNotice onOpenPairing={props.onOpenPairing ? () => props.onOpenPairing?.() : undefined} />}
      >
        <View class="gap-5">
          <If when={activeServer()}>
            {(server) => (
              <SettingsGroup
                label="This Server"
                description={server().displayName}
              >
                <View class="gap-3 px-6 py-4">
                  <View class="flex-row items-center gap-2.5">
                    <Input
                      value={serverNameDraft()}
                      onChange={({ value }) => {
                        serverNameDraft.set(value);
                        serverRenameError.set(null);
                        serverRenameNote.set(null);
                      }}
                      onSubmit={() => void submitServerRename()}
                      placeholder="Server display name"
                      accessibilityLabel="Server display name"
                      testID="settings-server-name-input"
                      class="h-9 flex-1 min-w-0 text-sm"
                    />
                    <UiButton
                      size="md"
                      variant="primary"
                      label={serverRenameBusy() ? "Saving…" : "Rename"}
                      disabled={
                        serverRenameBusy() ||
                        serverNameDraft().trim() === "" ||
                        serverNameDraft().trim() === server().displayName
                      }
                      leading={serverRenameBusy() ? <Spinner class="size-3.5" /> : undefined}
                      onPress={() => void submitServerRename()}
                      testID="settings-server-name-save"
                    />
                  </View>
                  <ToneAlert message={serverRenameError()} />
                  <ToneAlert message={serverRenameNote()} tone="warning" />
                  <EnvironmentRoutesList registry={props.registry} server={server()} />
                  <Separator />
                  <View class="gap-2.5">
                    <View class="flex-row flex-wrap items-center justify-between gap-2">
                      <View class="flex-row items-center gap-2 min-w-0">
                        <Text class="text-xs font-medium text-muted-foreground">
                          Server version
                        </Text>
                        <Text
                          testID="settings-server-version"
                          class="font-mono text-xs text-foreground tabular-nums"
                        >
                          {serverUpdatePresentation().currentVersionLabel}
                        </Text>
                        <View
                          class="flex-row items-center gap-1"
                          accessibilityLabel="Update channel"
                        >
                          <UiButton
                            size="xs"
                            variant={activeUpdateChannel() === "stable" ? "primary" : "ghost"}
                            selected={activeUpdateChannel() === "stable"}
                            label="Stable"
                            disabled={
                              channelSaving() ||
                              server().maxRuntimeMode !== "full-access" ||
                              serverUpdatePhase() === "updating" ||
                              serverUpdatePhase() === "restarting"
                            }
                            onPress={() => void switchUpdateChannel("stable")}
                            testID="settings-server-channel-stable"
                          />
                          <UiButton
                            size="xs"
                            variant={activeUpdateChannel() === "nightly" ? "primary" : "ghost"}
                            selected={activeUpdateChannel() === "nightly"}
                            label="Nightly"
                            disabled={
                              channelSaving() ||
                              server().maxRuntimeMode !== "full-access" ||
                              serverUpdatePhase() === "updating" ||
                              serverUpdatePhase() === "restarting"
                            }
                            onPress={() => void switchUpdateChannel("nightly")}
                            testID="settings-server-channel-nightly"
                          />
                        </View>
                        <If when={serverUpdatePresentation().isOutdatedVsClient && serverUpdateStatus() === null}>
                          <Badge
                            label={`Client v${DEFAULT_APP_VERSION}`}
                            variant="secondary"
                            class={badgeToneClass("warning")}
                          />
                        </If>
                      </View>
                      <View class="flex-row items-center gap-1.5">
                        <UiButton
                          size="xs"
                          variant="ghost"
                          label={
                            serverUpdatePhase() === "checking"
                              ? "Checking…"
                              : serverUpdatePhase() === "updating"
                                ? "Updating…"
                                : serverUpdatePhase() === "restarting"
                                  ? "Restarting…"
                                  : "Check for update"
                          }
                          disabled={
                            serverUpdatePhase() === "checking" ||
                            serverUpdatePhase() === "updating" ||
                            serverUpdatePhase() === "restarting"
                          }
                          leading={
                            <UiIcon
                              name="refresh"
                              motion={
                                serverUpdatePhase() === "checking" ||
                                serverUpdatePhase() === "updating" ||
                                serverUpdatePhase() === "restarting"
                                  ? "spin"
                                  : undefined
                              }
                              class="size-3.5 shrink-0 text-current"
                            />
                          }
                          onPress={() => void checkServerUpdate()}
                          testID="settings-server-update-check"
                        />
                        <If when={serverUpdatePresentation().canRemoteUpdate}>
                          <If
                            when={serverUpdatePhase() === "confirming"}
                            else={
                              <UiButton
                                size="xs"
                                variant="primary"
                                label={
                                  serverUpdatePhase() === "updating"
                                    ? "Updating…"
                                    : serverUpdatePhase() === "restarting"
                                      ? "Restarting server…"
                                      : "Update & Restart"
                                }
                                disabled={
                                  serverUpdatePhase() === "checking" ||
                                  serverUpdatePhase() === "updating" ||
                                  serverUpdatePhase() === "restarting"
                                }
                                leading={
                                  serverUpdatePhase() === "updating" ||
                                  serverUpdatePhase() === "restarting" ? (
                                    <Spinner class="size-3" />
                                  ) : (
                                    <UiIcon name="download" class="size-3.5 shrink-0 text-current" />
                                  )
                                }
                                onPress={() => {
                                  serverUpdateError.set(null);
                                  serverUpdatePhase.set("confirming");
                                }}
                                testID="settings-server-update-start"
                              />
                            }
                          >
                            <UiButton
                              size="xs"
                              variant="primary"
                              label="Confirm update"
                              onPress={() => void confirmServerUpdate()}
                              testID="settings-server-update-confirm"
                            />
                            <UiButton
                              size="xs"
                              variant="ghost"
                              label="Cancel"
                              onPress={() => serverUpdatePhase.set("idle")}
                              testID="settings-server-update-cancel"
                            />
                          </If>
                        </If>
                      </View>
                    </View>
                    <If when={serverUpdatePresentation().noticeText !== null && serverUpdateNotice() === null}>
                      <ToneAlert
                        message={serverUpdatePresentation().noticeText}
                        tone={serverUpdatePresentation().updateAvailable ? "warning" : "success"}
                      />
                    </If>
                    <ToneAlert
                      message={serverUpdateNotice()}
                      tone={serverUpdateNoticeTone()}
                    />
                    <ToneAlert message={serverUpdateError()} />
                    <If when={serverUpdatePresentation().showCliFallback || serverUpdateError() !== null}>
                      <View class="flex-row items-center justify-between gap-2 bg-muted/40 px-3 py-2">
                        <View class="min-w-0 flex-1 gap-0.5">
                          <Text class="text-xs text-muted-foreground">
                            {server().maxRuntimeMode !== "full-access"
                              ? "This session does not have full-access permission. Update on the server:"
                              : "Update directly on the server host:"}
                          </Text>
                          <Text
                            testID="settings-server-update-command"
                            class="font-mono text-xs text-foreground select-text"
                          >
                            {serverUpdatePresentation().cliCommand}
                          </Text>
                        </View>
                        <UiButton
                          size="xs"
                          variant="ghost"
                          label={updateCmdCopied() ? "Copied" : "Copy"}
                          leading={
                            updateCmdCopied() ? (
                              <UiIcon
                                name="check"
                                motion="pop"
                                class="size-3.5 shrink-0 tint-emerald-600 dark:tint-emerald-400"
                              />
                            ) : (
                              <UiIcon name="copy" class="size-3.5 shrink-0 text-current" />
                            )
                          }
                          onPress={() => void copyUpdateCommand()}
                          testID="settings-server-update-copy-cmd"
                        />
                      </View>
                    </If>
                  </View>
                </View>
              </SettingsGroup>
            )}
          </If>
          <TargetAnchor
            id="advertised-endpoints"
            highlighted={props.highlightedTargetId === "advertised-endpoints"}
            onTargetRef={props.onTargetRef}
          >
            <SettingsGroup
              label={`Advertised Endpoints (${props.endpoints.length})`}
              description="Direct-IP, LAN, and Tailscale addresses advertised by this server."
              action={
                <UiButton
                  size="sm"
                  variant="ghost"
                  label={props.endpointsLoading ? "Refreshing…" : "Refresh"}
                  disabled={props.endpointsLoading}
                  leading={
                    <UiIcon
                      name="refresh"
                      motion={props.endpointsLoading ? "spin" : undefined}
                      class="size-3.5 shrink-0 text-current"
                    />
                  }
                  onPress={() => {
                    const envId = props.activeEnvironmentId;
                    if (envId !== null) props.onRefreshEndpoints(envId);
                  }}
                  testID="settings-endpoints-refresh"
                />
              }
            >
              <If when={props.endpointsError !== null}>
                <View class="border-b border-border/60 px-6 py-3">
                  <ToneAlert message={props.endpointsError} />
                </View>
              </If>
              <If
                when={props.endpoints.length > 0}
                else={
                  <CardContent class="py-5">
                    <Text class="text-sm text-muted-foreground">
                      {props.endpointsLoading
                        ? "Discovering endpoints…"
                        : "No advertised endpoints returned by this server."}
                    </Text>
                  </CardContent>
                }
              >
                <Each of={props.endpoints} key={(ep) => ep.url}>
                  {(ep, index) => (
                    <View>
                      <If when={index() > 0}>
                        <Separator />
                      </If>
                      <View class="flex-row items-center justify-between gap-4 px-6 py-3">
                        <View class="min-w-0 flex-1 gap-0.5">
                          <View class="flex-row items-center gap-2">
                            <Text class="text-sm font-medium text-foreground">{ep().label}</Text>
                            <Text class="text-xs text-muted-foreground">
                              {ep().kind === "tailscale"
                                ? "Tailscale"
                                : ep().kind === "lan"
                                  ? "LAN"
                                  : "Loopback"}
                              {ep().tls ? " · TLS" : ""}
                            </Text>
                          </View>
                          <Text class="font-mono text-xs text-muted-foreground select-text">
                            {ep().url}
                          </Text>
                        </View>
                        <UiButton
                          size="xs"
                          variant="ghost"
                          leading={
                            copiedEndpointUrl() === ep().url ? (
                              <UiIcon
                                name="check"
                                motion="pop"
                                class="size-3.5 shrink-0 tint-emerald-600 dark:tint-emerald-400"
                              />
                            ) : (
                              <UiIcon
                                name="copy"
                                class="size-3.5 shrink-0 text-current"
                              />
                            )
                          }
                          label={copiedEndpointUrl() === ep().url ? "Copied" : "Copy"}
                          onPress={() => void copyEndpointUrl(ep().url)}
                          testID={`settings-endpoint-copy-${ep().kind}`}
                        />
                      </View>
                    </View>
                  )}
                </Each>
              </If>
            </SettingsGroup>
          </TargetAnchor>

          <TargetAnchor
            id="invite-generate"
            highlighted={props.highlightedTargetId === "invite-generate"}
            onTargetRef={props.onTargetRef}
          >
            <SettingsGroup
              label="Generate Pairing Invite"
              description="Create a single-use invite for another device or peer server."
            >
              <SettingsRow
                targetId="invite-label"
                scope="environment"
                showScopeBadge={props.showScopeBadge}
                highlighted={props.highlightedTargetId === "invite-label"}
                onTargetRef={props.onTargetRef}
                title="Invite label"
                description="Optional label shown for the paired device."
                control={
                  <SettingsShortInput
                    onInputRef={(el) => props.onControlRef("invite-label", el)}
                    value={inviteLabel()}
                    onChange={inviteLabel.set}
                    placeholder="e.g. Laptop"
                    testID="settings-invite-label"
                    width={220}
                  />
                }
              />
              <SettingsRow
                targetId="invite-ttl"
                scope="environment"
                showScopeBadge={props.showScopeBadge}
                highlighted={props.highlightedTargetId === "invite-ttl"}
                onTargetRef={props.onTargetRef}
                title="TTL (seconds)"
                description="How long the invite stays valid."
                control={
                  <NumberInput
                    ref={(el) => props.onControlRef("invite-ttl", el)}
                    value={inviteTtl()}
                    min={1}
                    step={60}
                    controlsRight
                    placeholder="600"
                    testID="settings-invite-ttl"
                    accessibilityLabel="Invite TTL in seconds"
                    onChange={({ value }) => inviteTtl.set(value)}
                    onSubmit={({ value }) => inviteTtl.set(value)}
                    onBlur={() => {
                      const current = inviteTtl();
                      if (current !== null && Number.isFinite(current)) {
                        inviteTtl.set(Math.max(1, Math.round(current)));
                      }
                    }}
                    class="h-9 w-28 flex-row items-center overflow-hidden rounded-md border border-input bg-background shadow-xs focus-within:border-ring focus-within:ring-[3px] focus-within:ring-ring/50 disabled:opacity-50"
                    inputClass="min-w-0 flex-1 bg-transparent px-2.5 text-sm font-mono text-foreground placeholder:text-muted-foreground outline-none"
                    controlsClass="h-full w-6 shrink-0 flex-col border-l border-input"
                    incrementButtonClass="flex-1 items-center justify-center border-b border-input hover:bg-accent active:bg-accent/80 disabled:opacity-35"
                    decrementButtonClass="flex-1 items-center justify-center hover:bg-accent active:bg-accent/80 disabled:opacity-35"
                    incrementButton={<UiIcon name="chevronUp" class="size-3 tint-muted-foreground" />}
                    decrementButton={<UiIcon name="chevronDown" class="size-3 tint-muted-foreground" />}
                  />
                }
              />
              <SettingsRow
                targetId="invite-max-mode"
                scope="environment"
                showScopeBadge={props.showScopeBadge}
                highlighted={props.highlightedTargetId === "invite-max-mode"}
                onTargetRef={props.onTargetRef}
                title="Max runtime mode"
                description="Permission ceiling for the paired client."
                control={
                  <UiSelect
                    items={RUNTIME_MODE_ITEMS}
                    value={inviteMaxMode()}
                    onValueChange={({ value }) => {
                      if (value !== null && RUNTIME_MODES.includes(value as RuntimeMode)) {
                        inviteMaxMode.set(value as RuntimeMode);
                      }
                    }}
                    accessibilityLabel="Invite max runtime mode"
                    testID="settings-invite-max-mode"
                    class="w-[220px]"
                  />
                }
              />
              <View class="flex-row items-center justify-between gap-3 px-6 py-4">
                <View class="flex-1 min-w-0">
                  <ToneAlert message={inviteError()} />
                </View>
                <UiButton
                  variant="primary"
                  size="lg"
                  label={inviteBusy() ? "Generating…" : "Generate invite"}
                  disabled={inviteBusy()}
                  leading={inviteBusy() ? <Spinner class="size-3.5" /> : undefined}
                  onPress={() => void generateInvite()}
                  testID="settings-invite-generate"
                />
              </View>

              <If when={generatedInvite()}>
                {(invite) => {
                  const jsonPayload = () => formatInvitePairingPayload(invite(), activeServer());
                  return (
                    <View class="border-t border-border/60 px-6 pb-5 pt-4">
                      <View
                        testID="settings-invite-result"
                        class="gap-3 bg-muted/30 p-4"
                      >
                        <View class="flex-row flex-wrap items-center justify-between gap-2">
                          <View class="flex-row items-center gap-2">
                            <UiIcon name="keyRound" class="size-3.5 shrink-0 tint-muted-foreground" />
                            <Text class="text-xs font-medium text-muted-foreground">
                              One-time invite · {runtimeModeLabel(invite().maxRuntimeMode)}
                              {invite().label ? ` · ${invite().label}` : ""}
                            </Text>
                          </View>
                          <Text
                            testID="settings-invite-countdown"
                            class="font-mono text-xs tabular-nums"
                            classList={{
                              "text-muted-foreground": !inviteCountdown().expired,
                              "text-destructive": inviteCountdown().expired,
                            }}
                          >
                            {inviteCountdown().expired
                              ? "Expired"
                              : `Expires in ${inviteCountdown().label}`}
                          </Text>
                        </View>

                        <View class="flex-row flex-wrap items-center gap-3 border-b border-border/60 bg-background/70 px-3.5 py-2.5">
                          <Text class="flex-1 min-w-0 font-mono text-lg font-semibold tracking-wider text-foreground select-text">
                            {invite().code}
                          </Text>
                          <UiButton
                            size="sm"
                            variant="primary"
                            leading={
                              inviteCopyStatus() === "copied" ? (
                                <UiIcon
                                  name="check"
                                  motion="pop"
                                  class="size-3.5 shrink-0 tint-emerald-600 dark:tint-emerald-400"
                                />
                              ) : (
                                <UiIcon
                                  name="copy"
                                  class="size-3.5 shrink-0 text-current"
                                />
                              )
                            }
                            label={
                              inviteCopyStatus() === "copied"
                                ? "Copied"
                                : inviteCopyStatus() === "failed"
                                  ? "Copy failed"
                                  : jsonPayload()
                                    ? "Copy invite JSON"
                                    : "Copy code"
                            }
                            onPress={() => void copyInvitePayload(invite())}
                            testID="settings-invite-copy-json"
                          />
                        </View>

                        <If when={jsonPayload()}>
                          {(payload) => (
                            <Collapsible
                              open={inviteDetailsOpen()}
                              onOpenChange={({ open }) => inviteDetailsOpen.set(open)}
                            >
                              <HoverCollapsibleTrigger
                                testID="settings-invite-details-toggle"
                                class="flex-row items-center gap-1.5 text-xs text-muted-foreground hover:text-foreground"
                              >
                                <UiIcon
                                  name={inviteDetailsOpen() ? "chevronDown" : "chevronRight"}
                                  class="size-3.5 shrink-0 text-current"
                                />
                                <Text class="text-xs text-current">
                                  {inviteDetailsOpen()
                                    ? "Hide payload details"
                                    : "Show payload details"}
                                </Text>
                              </HoverCollapsibleTrigger>
                              <CollapsibleContent contentClass="gap-2 pt-2.5">
                                <View class="gap-1">
                                  <Text class="text-xs text-muted-foreground">
                                    Server public key (X25519)
                                  </Text>
                                  <Text
                                    testID="settings-invite-server-public-key"
                                    class="bg-background/70 px-3 py-1.5 font-mono text-xs text-foreground select-text"
                                  >
                                    {invite().serverPublicKey?.trim() ?? ""}
                                  </Text>
                                </View>
                                <View class="gap-1">
                                  <Text class="text-xs text-muted-foreground">
                                    Full JSON payload
                                  </Text>
                                  <Text
                                    testID="settings-invite-json-payload"
                                    class="bg-background/70 px-3 py-1.5 font-mono text-xs text-foreground select-text"
                                  >
                                    {payload()}
                                  </Text>
                                </View>
                              </CollapsibleContent>
                            </Collapsible>
                          )}
                        </If>
                      </View>
                    </View>
                  );
                }}
              </If>
            </SettingsGroup>
          </TargetAnchor>

          <PeerLinksPanel
            registry={props.registry}
            activeEnvironmentId={props.activeEnvironmentId}
            open={props.open}
          />

          <SettingsGroup
            label="Linked Hosts"
            description="How hosts that link to this server may help people connect to it."
          >
            <SettingsRow
              targetId="peer-client-pairing"
              scope="environment"
              showScopeBadge={props.showScopeBadge}
              mixed={props.allowPeerClientPairingMixed}
              highlighted={props.highlightedTargetId === "peer-client-pairing"}
              onTargetRef={props.onTargetRef}
              title="Let Full-access links help clients connect"
              description="When someone views one of this server's threads through a host linked here with Full access, that host can get a one-time pairing code so their device connects here in one step. The device gets no more access than it has on the linked host. Turn off to require a code from this server."
              control={
                <SettingsSwitch
                  checked={props.allowPeerClientPairing}
                  onChange={props.onToggleAllowPeerClientPairing}
                  accessibilityLabel="Let Full-access links help clients connect"
                  testID="settings-peer-client-pairing"
                />
              }
            />
          </SettingsGroup>

          <TargetAnchor
            id="authorized-sessions"
            highlighted={props.highlightedTargetId === "authorized-sessions"}
            onTargetRef={props.onTargetRef}
          >
            <SettingsGroup
              label={`Authorized Sessions (${activeCount()})`}
              description="Active devices and peer server links authorized on this server."
              action={
                <View class="flex-row items-center gap-1.5">
                  <If when={otherActiveSessions().length > 1}>
                    <If
                      when={confirmingRevokeAll()}
                      else={
                        <UiButton
                          size="sm"
                          variant="danger"
                          label={revokingAll() ? "Revoking…" : "Revoke all other devices"}
                          disabled={revokingAll() || revokingSessionId() !== null}
                          onPress={() => confirmingRevokeAll.set(true)}
                          testID="settings-sessions-revoke-all"
                        />
                      }
                    >
                      <UiButton
                        size="sm"
                        variant="danger"
                        label={`Confirm (${otherActiveSessions().length})`}
                        disabled={revokingAll()}
                        leading={revokingAll() ? <Spinner class="size-3" /> : undefined}
                        onPress={() => void revokeAllOtherDevices()}
                        testID="settings-sessions-revoke-all-confirm"
                      />
                      <UiButton
                        size="sm"
                        variant="ghost"
                        label="Cancel"
                        onPress={() => confirmingRevokeAll.set(false)}
                      />
                    </If>
                  </If>
                  <UiButton
                    size="sm"
                    variant="ghost"
                    label={props.sessionsLoading ? "Refreshing…" : "Refresh"}
                    disabled={props.sessionsLoading}
                    leading={
                      <UiIcon
                        name="refresh"
                        motion={props.sessionsLoading ? "spin" : undefined}
                        class="size-3.5 shrink-0 text-current"
                      />
                    }
                    onPress={() => {
                      const envId = props.activeEnvironmentId;
                      if (envId !== null) {
                        nowMs.set(Date.now());
                        if (!historyOpen()) {
                          historyLoadedEnvId.set(null);
                        }
                        props.onRefreshSessions(
                          envId,
                          historyOpen() ? { includeRevoked: true } : undefined,
                        );
                      }
                    }}
                    testID="settings-sessions-refresh"
                  />
                </View>
              }
            >
              <If when={combinedSessionsError() !== null || sessionsSuccess() !== null}>
                <View class="gap-2 border-b border-border/60 px-6 py-3">
                  <ToneAlert message={combinedSessionsError()} />
                  <ToneAlert message={sessionsSuccess()} tone="success" />
                </View>
              </If>

              <If
                when={activeCount() > 0}
                else={
                  <CardContent class="py-5">
                    <Text class="text-sm text-muted-foreground">
                      {props.sessionsLoading
                        ? "Loading authorized sessions…"
                        : "No active sessions on this server."}
                    </Text>
                  </CardContent>
                }
              >
                <If when={partitioned().devices.length > 0}>
                  <View testID="settings-sessions-group-devices">
                    <View class="px-6 pt-3 pb-1">
                      <Text class="text-xs font-medium text-muted-foreground">
                        {`Devices (${partitioned().devices.length})`}
                      </Text>
                    </View>
                    <Each of={partitioned().devices} key={(entry) => entry.sessionId}>
                      {(entry, index) => renderSessionRow(entry, index() > 0)}
                    </Each>
                  </View>
                </If>

                <If when={partitioned().peerLinks.length > 0}>
                  <View
                    testID="settings-sessions-group-peers"
                    classList={{ "border-t border-border/60": partitioned().devices.length > 0 }}
                  >
                    <View class="px-6 pt-3 pb-1">
                      <Text class="text-xs font-medium text-muted-foreground">
                        {`Peer server links (${partitioned().peerLinks.length})`}
                      </Text>
                    </View>
                    <Each of={partitioned().peerLinks} key={(entry) => entry.sessionId}>
                      {(entry, index) => renderSessionRow(entry, index() > 0)}
                    </Each>
                  </View>
                </If>
              </If>

              <View class="border-t border-border/60 bg-muted/15">
                <Collapsible
                  open={historyOpen()}
                  onOpenChange={({ open }) => toggleHistory(open)}
                >
                  <View class="flex-row items-center justify-between gap-2 px-6 py-2.5">
                    <HoverCollapsibleTrigger
                      testID="settings-sessions-history-toggle"
                      class="flex-row items-center gap-2 text-xs font-medium text-muted-foreground hover:text-foreground"
                    >
                      <UiIcon name="history" class="size-3.5 shrink-0 text-current" />
                      <Text class="text-xs font-medium text-current">
                        Revoked / expired history
                      </Text>
                      <If when={historyOpen() && partitioned().history.length > 0}>
                        <Text class="text-xs text-muted-foreground tabular-nums">
                          {`(${partitioned().history.length})`}
                        </Text>
                      </If>
                      <UiIcon
                        name={historyOpen() ? "chevronDown" : "chevronRight"}
                        class="size-3.5 shrink-0 text-current"
                      />
                    </HoverCollapsibleTrigger>

                    <If when={historyOpen() && partitioned().history.length > 0}>
                      <If
                        when={confirmingPurge()}
                        else={
                          <UiButton
                            size="xs"
                            variant="ghost"
                            label={purgingHistory() ? "Clearing…" : "Clear history"}
                            disabled={purgingHistory()}
                            onPress={() => confirmingPurge.set(true)}
                            testID="settings-sessions-clear-history"
                            class="hover:text-red-600 dark:hover:text-red-400"
                          />
                        }
                      >
                        <View class="flex-row items-center gap-1">
                          <UiButton
                            size="xs"
                            variant="danger"
                            label="Confirm clear"
                            disabled={purgingHistory()}
                            leading={purgingHistory() ? <Spinner class="size-3" /> : undefined}
                            onPress={() => void clearHistory()}
                            testID="settings-sessions-clear-history-confirm"
                          />
                          <UiButton
                            size="xs"
                            variant="ghost"
                            label="Cancel"
                            onPress={() => confirmingPurge.set(false)}
                          />
                        </View>
                      </If>
                    </If>
                  </View>
                  <CollapsibleContent contentClass="border-t border-border/60">
                    <If
                      when={partitioned().history.length > 0}
                      else={
                        <View class="px-6 py-4">
                          <Text class="text-xs text-muted-foreground">
                            {props.sessionsLoading
                              ? "Loading session history…"
                              : "No revoked or expired sessions."}
                          </Text>
                        </View>
                      }
                    >
                      <Each of={partitioned().history} key={(entry) => entry.sessionId}>
                        {(entry, index) => (
                          <View
                            testID={`settings-session-history-${entry().sessionId}`}
                            class="flex-row items-center justify-between gap-3 px-6 py-3 opacity-75"
                            classList={{ "border-t border-border/50": index() > 0 }}
                          >
                            <View class="flex-1 min-w-0 gap-0.5">
                              <View class="flex-row items-center gap-2">
                                <Text class="text-sm text-foreground truncate">
                                  {entry().label}
                                </Text>
                                <Badge
                                  label={entry().revokedAt !== null ? "Revoked" : "Expired"}
                                  variant="secondary"
                                  class={badgeToneClass("neutral")}
                                />
                              </View>
                              <Text class="text-xs text-muted-foreground">
                                {entry().revokedAt !== null
                                  ? `Revoked ${formatRelativeTime(entry().revokedAt, nowMs())} · ${runtimeModeLabel(entry().maxRuntimeMode)}`
                                  : `Expired ${formatRelativeTime(entry().expiresAt, nowMs())} · ${runtimeModeLabel(entry().maxRuntimeMode)}`}
                              </Text>
                            </View>
                          </View>
                        )}
                      </Each>
                    </If>
                  </CollapsibleContent>
                </Collapsible>
              </View>
            </SettingsGroup>
          </TargetAnchor>
        </View>
      </If>
    </View>
  );
}
