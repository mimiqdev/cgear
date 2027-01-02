import { routeSummary } from "../runtime/routes";
import { computed, effect, linkedSignal, resource, signal, Text, View } from "nsh";
import {
  Alert,
  AlertDescription,
  Checkbox,
  Collapsible,
  CollapsibleContent,
  Empty,
  EmptyDescription,
  EmptyHeader,
  EmptyTitle,
  Field,
  FieldGroup,
  FieldLabel,
  Input,
  Spinner,
  Switch,
  toast,
} from "nsh-shadcn";

import type {
  AdvertisedEndpointsResponse,
  EnvironmentId,
  PeerLinkRecord,
  RuntimeMode,
} from "../contracts";
import type { ClientRegistry, SavedEnvironment } from "../runtime";
import { activeThemeStyle, statusMarkStyle } from "./cgearTheme";
import { HoverCollapsibleTrigger, UiIcon, UiIconButton } from "./icons";
import {
  RUNTIME_MODES,
  describeError,
  runtimeModeLabel,
} from "./logic";
import {
  BROKERED_INVITE_TTL_SECS,
  MANUAL_PEER_CHOICE,
  classifyPeerLinkHealth,
  computeLinkBackOffer,
  filterBrokerableTargetEnvironments,
  hasReversePeerLink,
  peerAddressItems,
  peerTargetTitle,
  routablePeerAddresses,
  selectPeerEndpoints,
} from "./peerLinkPairing";
import { UiButton, UiSelect } from "./primitives";
import { SettingsGroup } from "./SettingsPrimitives";

const PEER_MODE_ITEMS = RUNTIME_MODES.map((mode) => ({
  value: mode,
  title: runtimeModeLabel(mode),
}));

function healthDotClass(state: "healthy" | "degraded" | "unknown"): string {
  if (state === "healthy") return "bg-emerald-500";
  if (state === "degraded") return "bg-red-500";
  return "bg-muted-foreground/50";
}

export interface PeerLinksPanelProps {
  registry: ClientRegistry;
  activeEnvironmentId: EnvironmentId | null;
  open: boolean;
}

export function PeerLinksPanel(props: PeerLinksPanelProps) {
  const environments = computed(() => props.registry.environments?.() ?? []);
  const targetEnvironment = computed(() => {
    const id = props.activeEnvironmentId;
    if (id === null) return null;
    return environments().find((entry) => entry.environmentId === id) ?? null;
  });
  const targetStore = computed(() => {
    const id = props.activeEnvironmentId;
    if (id === null) return null;
    return props.registry.getStore?.(id) ?? null;
  });
  const peerLinks = computed(() => targetStore()?.peerLinks() ?? []);

  const peerHost = signal("127.0.0.1");
  const peerPort = signal("7319");
  const peerUseTls = signal(false);
  const peerCode = signal("");
  const peerLabel = signal("");
  const peerMode = signal<RuntimeMode>("approval-required");
  const selectedPeerTarget = signal<string | null>(null);
  const peerManualOpen = signal(false);
  const alsoLinkBack = signal(false);
  const sourceEndpointsState = signal<{
    environmentId: EnvironmentId;
    response: AdvertisedEndpointsResponse;
  } | null>(null);
  const peerBusy = signal(false);
  const peerError = signal<string | null>(null);
  const peerWarning = signal<string | null>(null);
  const peerSuccess = signal<string | null>(null);
  const peerLinksError = signal<string | null>(null);
  const peerLinksLoading = signal(false);
  const revokingId = signal<string | null>(null);
  const confirmingRevokeId = signal<string | null>(null);
  const expandedPeerId = signal<string | null>(null);
  const probingId = signal<string | null>(null);
  let peerLinksGeneration = 0;

  const isEnvConnected = (envId: EnvironmentId): boolean =>
    props.registry.getStore?.(envId)?.connectionState() === "connected";

  const brokerableTargets = computed(() =>
    filterBrokerableTargetEnvironments(
      props.activeEnvironmentId,
      environments(),
      isEnvConnected,
      peerLinks(),
    ),
  );

  const peerTargetItems = computed(() => [
    ...brokerableTargets().map((target) => ({
      value: target.environmentId,
      title: peerTargetTitle(target, props.registry.getStore(target.environmentId)?.activeRoute() ?? null),
    })),
    {
      value: MANUAL_PEER_CHOICE,
      title: "Another server (manual)...",
    },
  ]);

  const effectivePeerTargetChoice = computed<string>(() => {
    const explicit = selectedPeerTarget();
    if (explicit === MANUAL_PEER_CHOICE) return MANUAL_PEER_CHOICE;
    const targets = brokerableTargets();
    if (explicit !== null && targets.some((t) => t.environmentId === explicit)) {
      return explicit;
    }
    return targets[0]?.environmentId ?? MANUAL_PEER_CHOICE;
  });

  const selectedBrokeredTarget = computed<SavedEnvironment | null>(() => {
    const choice = effectivePeerTargetChoice();
    if (choice === MANUAL_PEER_CHOICE) return null;
    return brokerableTargets().find((t) => t.environmentId === choice) ?? null;
  });

  const canBrokerSelectedTarget = computed(() => {
    const target = selectedBrokeredTarget();
    if (target === null) return false;
    return props.registry.hasSessionScope?.(target.environmentId, "access:write") ?? false;
  });

  // NSH discards superseded loads. Include the source even when two servers share a target.
  const addressRequest = computed(() => {
    const source = props.activeEnvironmentId;
    const target = effectivePeerTargetChoice();
    return props.open && source !== null && target !== MANUAL_PEER_CHOICE
      ? { source, target }
      : null;
  });
  const targetEndpoints = resource(addressRequest, ({ target }) =>
    props.registry.fetchAdvertisedEndpoints(target),
  );
  const addressChoice = linkedSignal<string | null>(() => addressRequest() ? "auto" : null);
  const targetAddresses = computed(() => {
    if (!addressRequest() || targetEndpoints.loading()) return [];
    if (targetEndpoints.error()) return routablePeerAddresses(null, selectedBrokeredTarget());
    return routablePeerAddresses(targetEndpoints());
  });
  const addressItems = computed(() => peerAddressItems(targetAddresses()));
  const pairingEndpoints = computed(() =>
    selectPeerEndpoints(targetAddresses(), addressChoice() ?? "auto"),
  );
  const brokered = computed(() => canBrokerSelectedTarget() && !peerManualOpen());

  const linkBackOffer = computed(() => {
    const source = targetEnvironment();
    const target = selectedBrokeredTarget();
    if (source === null || target === null) return null;
    const endpointsState = sourceEndpointsState();
    if (endpointsState === null || endpointsState.environmentId !== source.environmentId) {
      return null;
    }
    const targetLinks = props.registry.getStore?.(target.environmentId)?.peerLinks() ?? [];
    const hasSourceWrite =
      props.registry.hasSessionScope?.(source.environmentId, "access:write") ?? false;
    return computeLinkBackOffer(
      source,
      target,
      endpointsState.response,
      targetLinks,
      hasSourceWrite,
    );
  });

  const loadPeerLinks = async (env: EnvironmentId) => {
    const refreshPeerLinks = props.registry.refreshPeerLinks?.bind(props.registry);
    if (!refreshPeerLinks) return;
    const mine = ++peerLinksGeneration;
    sourceEndpointsState.set(null);
    peerLinksLoading.set(true);
    peerLinksError.set(null);
    try {
      await refreshPeerLinks(env);
      if (mine !== peerLinksGeneration) return;
      const otherConnected = environments().filter(
        (entry) => entry.environmentId !== env && isEnvConnected(entry.environmentId),
      );
      const endpointsTask = props.registry.fetchAdvertisedEndpoints
        ? props.registry
            .fetchAdvertisedEndpoints(env)
            .then((res) => {
              if (mine === peerLinksGeneration) {
                sourceEndpointsState.set({ environmentId: env, response: res });
              }
            })
            .catch(() => {
              if (mine === peerLinksGeneration) sourceEndpointsState.set(null);
            })
        : Promise.resolve();
      const peerTasks = otherConnected.map((entry) =>
        refreshPeerLinks(entry.environmentId).catch(() => undefined),
      );
      await Promise.all([endpointsTask, ...peerTasks]);
    } catch (fetchError) {
      if (mine !== peerLinksGeneration) return;
      peerLinksError.set(describeError(fetchError));
    } finally {
      if (mine === peerLinksGeneration) peerLinksLoading.set(false);
    }
  };

  let loadedEnvId: EnvironmentId | null = null;
  effect(() => {
    const env = props.activeEnvironmentId;
    if (!props.open || env === null) {
      loadedEnvId = null;
      ++peerLinksGeneration;
      sourceEndpointsState.set(null);
      peerLinksLoading.set(false);
      alsoLinkBack.set(false);
      selectedPeerTarget.set(null);
      peerCode.set("");
      peerWarning.set(null);
      confirmingRevokeId.set(null);
      expandedPeerId.set(null);
      peerManualOpen.set(false);
      return;
    }
    if (loadedEnvId === env) return;
    loadedEnvId = env;
    sourceEndpointsState.set(null);
    alsoLinkBack.set(false);
    selectedPeerTarget.set(null);
    peerMode.set("approval-required");
    peerCode.set("");
    peerError.set(null);
    peerWarning.set(null);
    peerSuccess.set(null);
    confirmingRevokeId.set(null);
    expandedPeerId.set(null);
    peerManualOpen.set(false);
    void loadPeerLinks(env);
  });

  const pairPeerBrokered = async (
    source: SavedEnvironment,
    target: SavedEnvironment,
  ) => {
    const requestedMode = peerMode();
    const labelValue = peerLabel().trim();
    const wantsLinkBack = alsoLinkBack() && linkBackOffer()?.offered === true;
    const cachedBackOffer = linkBackOffer();

    const targetRanked = pairingEndpoints();
    if (targetRanked === null) return;

    const forwardInvite = await props.registry.createPairingInvite(target.environmentId, {
      label: `Peer link from ${source.displayName}`,
      maxRuntimeMode: requestedMode,
      ttlSecs: BROKERED_INVITE_TTL_SECS,
    });

    const record = await props.registry.pairPeerLink(source.environmentId, {
      host: targetRanked.primary.host,
      port: targetRanked.primary.port,
      useTls: targetRanked.primary.useTls,
      code: forwardInvite.code,
      label: labelValue !== "" ? labelValue : target.displayName,
      maxRuntimeMode: requestedMode,
      ...(targetRanked.alternateUrls.length > 0
        ? { alternateUrls: targetRanked.alternateUrls }
        : {}),
      expectedEnvironmentId: target.environmentId,
    });

    let reverseLinked = false;
    let reverseError: string | null = null;
    if (
      wantsLinkBack &&
      cachedBackOffer !== null &&
      cachedBackOffer.offered &&
      record.peerEnvironmentId === target.environmentId
    ) {
      try {
        const reverseInvite = await props.registry.createPairingInvite(source.environmentId, {
          label: `Peer link from ${target.displayName}`,
          maxRuntimeMode: requestedMode,
          ttlSecs: BROKERED_INVITE_TTL_SECS,
        });
        await props.registry.pairPeerLink(target.environmentId, {
          host: cachedBackOffer.primary.host,
          port: cachedBackOffer.primary.port,
          useTls: cachedBackOffer.primary.useTls,
          code: reverseInvite.code,
          label: source.displayName,
          maxRuntimeMode: requestedMode,
          ...(cachedBackOffer.alternateUrls.length > 0
            ? { alternateUrls: cachedBackOffer.alternateUrls }
            : {}),
          expectedEnvironmentId: source.environmentId,
        });
        reverseLinked = true;
      } catch (err) {
        reverseError = describeError(err);
      }
    }

    peerLabel.set("");
    alsoLinkBack.set(false);
    selectedPeerTarget.set(null);

    if (reverseLinked) {
      const msg = `Linked ${source.displayName} and ${record.peerName} both ways.`;
      peerSuccess.set(msg);
      toast.success(msg);
    } else if (reverseError !== null) {
      const msg = `Linked ${source.displayName} → ${record.peerName}, but linking back failed: ${reverseError}`;
      peerSuccess.set(`Linked ${source.displayName} → ${record.peerName}.`);
      peerWarning.set(msg);
      toast.warning(`Linked ${record.peerName} one-way only.`, {
        description: reverseError,
      });
    } else {
      const msg = `Linked ${source.displayName} → ${record.peerName}.`;
      peerSuccess.set(msg);
      toast.success(msg);
    }
  };

  const pairPeer = async () => {
    if (peerBusy()) return;
    const source = targetEnvironment();
    if (source === null) {
      peerError.set("Select an active server first.");
      return;
    }

    const brokeredTarget = selectedBrokeredTarget();
    const useBrokered = brokered();

    if (!useBrokered && !peerManualOpen()) {
      peerManualOpen.set(true);
      if (peerCode().trim() === "") {
        peerError.set("Enter the peer address and a one-time pairing code.");
        return;
      }
    }

    peerBusy.set(true);
    peerError.set(null);
    peerWarning.set(null);
    peerSuccess.set(null);
    try {
      if (useBrokered && brokeredTarget !== null) {
        await pairPeerBrokered(source, brokeredTarget);
        return;
      }

      const hostValue = peerHost().trim();
      const portValue = Number(peerPort().trim());
      const codeValue = peerCode().trim();
      if (hostValue === "") {
        peerError.set("Peer host is required.");
        return;
      }
      if (!Number.isInteger(portValue) || portValue < 1 || portValue > 65535) {
        peerError.set("Peer port must be an integer between 1 and 65535.");
        return;
      }
      if (codeValue === "") {
        peerError.set("Peer pairing code is required.");
        return;
      }
      const labelValue = peerLabel().trim();
      const record = await props.registry.pairPeerLink(source.environmentId, {
        host: hostValue,
        port: portValue,
        code: codeValue,
        maxRuntimeMode: peerMode(),
        ...(peerUseTls() ? { useTls: true } : {}),
        ...(labelValue !== "" ? { label: labelValue } : {}),
        ...(brokeredTarget !== null && !canBrokerSelectedTarget()
          ? { expectedEnvironmentId: brokeredTarget.environmentId }
          : {}),
      });
      peerCode.set("");
      peerLabel.set("");
      peerSuccess.set(`Linked ${source.displayName} → ${record.peerName}.`);
      toast.success(`Linked ${record.peerName}.`);
    } catch (pairError) {
      peerError.set(describeError(pairError));
    } finally {
      peerBusy.set(false);
    }
  };

  const probePeerLinkRow = async (link: PeerLinkRecord) => {
    const env = props.activeEnvironmentId;
    if (env === null || probingId() !== null) return;
    probingId.set(link.id);
    peerError.set(null);
    try {
      const updated = await props.registry.probePeerLink(env, link.id);
      const health = classifyPeerLinkHealth(updated);
      if (health.state === "healthy") {
        toast.success(`${updated.peerName} is reachable.`);
      } else if (health.state === "degraded") {
        toast.warning(`${updated.peerName} is unreachable.`, {
          description: health.detail ?? undefined,
        });
      }
    } catch (probeError) {
      peerError.set(describeError(probeError));
    } finally {
      probingId.set(null);
    }
  };

  const revokePeerLink = async (link: PeerLinkRecord) => {
    const env = props.activeEnvironmentId;
    if (env === null || revokingId() !== null) return;
    confirmingRevokeId.set(null);
    revokingId.set(link.id);
    peerError.set(null);
    peerWarning.set(null);
    peerSuccess.set(null);
    try {
      const result = await props.registry.revokePeerLink(env, link.id);
      if (props.activeEnvironmentId !== env) return;
      if (result.endedThere) {
        peerSuccess.set(`Removed ${link.peerName} and ended the remote session.`);
        toast.success(`Removed ${link.peerName}.`);
      } else {
        peerError.set(
          `Removed ${link.peerName} locally. Remote sign-out was not confirmed. Revoke this session on ${link.peerName}.`,
        );
        toast.warning(`Removed ${link.peerName} locally.`, {
          description: "Remote sign-out was not confirmed.",
        });
      }
    } catch (revokeError) {
      peerError.set(describeError(revokeError));
    } finally {
      revokingId.set(null);
    }
  };

  return (
    <SettingsGroup
      label={`Peer Links (${peerLinks().length})`}
      description={
        targetEnvironment() !== null
          ? `Server-to-server links from ${targetEnvironment()?.displayName ?? ""} for handoffs and cross-machine delegation.`
          : "Link another server for handoffs and cross-machine delegation."
      }
      action={
        <UiButton
          size="sm"
          variant="ghost"
          label={peerLinksLoading() ? "Refreshing…" : "Refresh"}
          disabled={peerLinksLoading() || props.activeEnvironmentId === null}
          leading={
            <UiIcon
              name="refresh"
              motion={peerLinksLoading() ? "spin" : undefined}
              class="size-3.5 shrink-0 text-current"
            />
          }
          onPress={() => {
            const env = props.activeEnvironmentId;
            if (env !== null) void loadPeerLinks(env);
            if (addressRequest()) {
              addressChoice.set("auto");
              targetEndpoints.refetch();
            }
          }}
          testID="peer-links-refresh"
        />
      }
    >
      <If
        when={
          peerLinksError() !== null ||
          peerError() !== null ||
          peerWarning() !== null ||
          peerSuccess() !== null
        }
      >
        <View class="gap-2 border-b border-border/60 px-6 py-3">
          <If when={peerLinksError() !== null}>
            <Alert variant="destructive" class="flex flex-row items-start gap-2.5 py-2.5">
              <UiIcon name="alertCircle" class="size-4 shrink-0 translate-y-0.5 text-current" />
              <AlertDescription description={peerLinksError()} class="flex-1 min-w-0 text-xs" />
            </Alert>
          </If>
          <If when={peerError() !== null}>
            <Alert variant="destructive" class="flex flex-row items-start gap-2.5 py-2.5">
              <UiIcon name="alertCircle" class="size-4 shrink-0 translate-y-0.5 text-current" />
              <AlertDescription description={peerError()} class="flex-1 min-w-0 text-xs" />
            </Alert>
          </If>
          <If when={peerWarning() !== null}>
            <Alert class="flex flex-row items-start gap-2.5 border-amber-500/30 bg-amber-500/10 py-2.5 text-amber-900 dark:text-amber-100">
              <UiIcon name="alertTriangle" class="size-4 shrink-0 translate-y-0.5 text-current" />
              <AlertDescription
                description={peerWarning()}
                class="flex-1 min-w-0 text-xs text-amber-800 dark:text-amber-200"
              />
            </Alert>
          </If>
          <If when={peerSuccess() !== null}>
            <Alert class="flex flex-row items-start gap-2.5 border-emerald-500/30 bg-emerald-500/10 py-2.5 text-emerald-900 dark:text-emerald-100">
              <UiIcon name="checkCircle" class="size-4 shrink-0 translate-y-0.5 text-current" />
              <AlertDescription
                description={peerSuccess()}
                class="flex-1 min-w-0 text-xs text-emerald-800 dark:text-emerald-200"
              />
            </Alert>
          </If>
        </View>
      </If>

      <If
        when={peerLinks().length > 0}
        else={
          <Empty class="border-0 py-5 px-6">
            <EmptyHeader class="gap-1">
              <EmptyTitle title="No peer links yet" />
              <EmptyDescription description="Link another server below for handoffs and cross-machine delegation." />
            </EmptyHeader>
          </Empty>
        }
      >
        <View>
          <Each of={peerLinks()} key={(link) => link.id}>
            {(link, index) => {
              const health = computed(() => classifyPeerLinkHealth(link()));
              const bidirectional = computed(() =>
                hasReversePeerLink(
                  props.activeEnvironmentId,
                  link(),
                  (envId) => props.registry.getStore?.(envId)?.peerLinks() ?? [],
                ),
              );
              const isExpanded = computed(() => expandedPeerId() === link().id);
              const isConfirmingRevoke = computed(
                () => confirmingRevokeId() === link().id,
              );
              const isRevoking = computed(() => revokingId() === link().id);
              const peer = computed(() => environments().find(e => e.environmentId === link().peerEnvironmentId));
              const subtitle = computed(() => {
                const route = peer() && props.registry.getStore(link().peerEnvironmentId)?.activeRoute();
                const address = route ? routeSummary(route) : link().peerBaseUrl;
                return `${address} · ${runtimeModeLabel(link().maxRuntimeMode)} · ${health().label}`;
              });

              return (
                <View
                  class="gap-2 px-6 py-3.5"
                  classList={{ "border-t border-border/60": index() > 0 }}
                >
                  <View class="flex-row items-center gap-2.5">
                    <View
                      style={statusMarkStyle(activeThemeStyle(), 8)}
                      class={`size-2 shrink-0 rounded-full ${healthDotClass(health().state)}`}
                    />
                    <View class="flex-1 min-w-0 gap-0.5">
                      <View class="flex-row items-center gap-1.5">
                        <Text class="text-sm font-medium text-foreground truncate">
                          {peer()?.displayName || link().peerName}
                        </Text>
                        <Text class="text-xs text-muted-foreground">
                          {bidirectional() ? "↔" : "→"}
                        </Text>
                      </View>
                      <Text class="text-xs text-muted-foreground truncate">
                        {subtitle()}
                      </Text>
                    </View>
                    <View class="flex-row items-center gap-1 shrink-0">
                      <UiButton
                        size="xs"
                        variant="ghost"
                        label={isExpanded() ? "Hide" : "Details"}
                        onPress={() =>
                          expandedPeerId.set(isExpanded() ? null : link().id)
                        }
                        testID={`peer-details-${link().id}`}
                      />
                      <UiIconButton
                        icon="refresh"
                        iconMotion={probingId() === link().id ? "spin" : undefined}
                        accessibilityLabel={`Probe ${link().peerName}`}
                        size="sm"
                        disabled={
                          probingId() !== null || link().revokedAt !== undefined
                        }
                        onPress={() => void probePeerLinkRow(link())}
                        testID={`peer-probe-${link().id}`}
                      />
                      <If
                        when={isConfirmingRevoke()}
                        else={
                          <UiButton
                            size="xs"
                            variant="ghost"
                            label={isRevoking() ? "Revoking…" : "Revoke"}
                            disabled={
                              revokingId() !== null || link().revokedAt !== undefined
                            }
                            onPress={() => confirmingRevokeId.set(link().id)}
                            testID={`peer-revoke-${link().id}`}
                            class="hover:text-red-600 dark:hover:text-red-400"
                          />
                        }
                      >
                        <UiButton
                          size="xs"
                          variant="danger"
                          label="Confirm"
                          disabled={revokingId() !== null}
                          leading={
                            isRevoking() ? <Spinner class="size-3" /> : undefined
                          }
                          onPress={() => void revokePeerLink(link())}
                          testID={`peer-revoke-confirm-${link().id}`}
                        />
                        <UiButton
                          size="xs"
                          variant="ghost"
                          label="Cancel"
                          onPress={() => confirmingRevokeId.set(null)}
                        />
                      </If>
                    </View>
                  </View>

                  <If when={health().detail !== null && !isExpanded()}>
                    <Text class="pl-4.5 text-xs text-destructive truncate">
                      {health().detail}
                    </Text>
                  </If>

                  <If when={isExpanded()}>
                    <View class="ml-4.5 gap-1 bg-muted/35 px-3 py-2">
                      <Text class="text-xs text-muted-foreground">
                        {bidirectional()
                          ? `Bidirectional link between ${targetEnvironment()?.displayName ?? "this server"} and ${link().peerName}.`
                          : `One-way link: ${targetEnvironment()?.displayName ?? "this server"} → ${link().peerName}.`}
                      </Text>
                      <Text class="font-mono text-xs text-muted-foreground select-text">
                        {`Peer link: ${link().peerBaseUrl}`}
                      </Text>
                      <Text class="font-mono text-xs text-muted-foreground select-text">
                        {`Token hint: ${link().accessTokenHint}`}
                      </Text>
                      <If when={health().detail !== null}>
                        <Text class="text-xs text-destructive select-text">
                          {health().detail}
                        </Text>
                      </If>
                    </View>
                  </If>
                </View>
              );
            }}
          </Each>
        </View>
      </If>

      <View class="gap-3 border-t border-border/60 bg-muted/10 px-6 py-4">
        <Text class="text-sm font-medium text-foreground">
          Link another server
        </Text>
        <FieldGroup class="gap-3">
          <If when={brokerableTargets().length > 0}>
            <Field class="gap-1.5">
              <FieldLabel label="Target server" />
              <UiSelect
                items={peerTargetItems()}
                value={effectivePeerTargetChoice()}
                onValueChange={({ value }) => {
                  if (value === null) return;
                  if (value !== effectivePeerTargetChoice()) {
                    alsoLinkBack.set(false);
                    peerCode.set("");
                    peerError.set(null);
                    peerWarning.set(null);
                  }
                  selectedPeerTarget.set(value);
                  if (value === MANUAL_PEER_CHOICE) {
                    peerManualOpen.set(true);
                  } else {
                    peerManualOpen.set(false);
                  }
                }}
                disabled={peerBusy()}
                testID="peer-target-server"
                accessibilityLabel="Target server to link"
                class="w-full"
              />
            </Field>
          </If>

          <If when={brokered()}>
            <Field class="gap-1.5">
              <FieldLabel label="Target address" />
              <UiSelect
                items={addressItems()}
                value={addressItems().length > 0 ? addressChoice() : null}
                placeholder={targetEndpoints.loading() ? "Loading addresses…" : "No available address"}
                disabled={peerBusy() || addressItems().length < 2}
                onValueChange={({ value }) => {
                  if (value !== null) addressChoice.set(value);
                }}
                accessibilityLabel="Target address"
                testID="peer-target-address"
                class="w-full"
              />
              <If when={!targetEndpoints.loading() && targetEndpoints.error() !== undefined}>
                <Text class="text-xs text-muted-foreground">
                  {targetAddresses().length > 0
                    ? "Couldn’t load advertised addresses. Using the saved address. Refresh to try again."
                    : "Couldn’t load advertised addresses. Refresh or use Manual entry."}
                </Text>
              </If>
              <If when={!targetEndpoints.loading() && !targetEndpoints.error() && targetAddresses().length === 0}>
                <Text class="text-xs text-muted-foreground" testID="peer-target-loopback">
                  The target only advertises loopback (127.0.0.1). Enable All interfaces (0.0.0.0) in its Local Server settings or use Manual entry.
                </Text>
              </If>
            </Field>
          </If>

          <Field class="gap-1.5">
            <FieldLabel label="Maximum permission" />
            <UiSelect
              items={PEER_MODE_ITEMS}
              value={peerMode()}
              onValueChange={({ value }) => {
                if (
                  value !== null &&
                  RUNTIME_MODES.includes(value as RuntimeMode)
                ) {
                  peerMode.set(value as RuntimeMode);
                }
              }}
              accessibilityLabel="Maximum permission for peer link"
              class="w-full"
            />
          </Field>

          <If
            when={brokered() && linkBackOffer() !== null}
          >
            <If
              when={linkBackOffer()?.offered === true}
              else={
                <Text class="text-xs text-muted-foreground">
                  {`One-way only: ${
                    linkBackOffer()?.offered === false
                      ? (linkBackOffer() as { offered: false; reason: string }).reason
                      : ""
                  }`}
                </Text>
              }
            >
              <View class="flex-row items-center gap-2.5">
                <Checkbox
                  checked={alsoLinkBack()}
                  disabled={peerBusy()}
                  onCheckedChange={({ checked }) => alsoLinkBack.set(checked)}
                  accessibilityLabel="Also link back"
                  testID="peer-also-link-back"
                />
                <Text class="text-sm text-foreground">
                  Also link back (bidirectional)
                </Text>
              </View>
            </If>
          </If>

          <If when={brokered()}>
            <Text class="text-xs text-muted-foreground">
              {`Mints a 60s one-time invite on ${selectedBrokeredTarget()?.displayName ?? "the target"} without exposing or storing the code.`}
            </Text>
          </If>

          <If
            when={
              selectedBrokeredTarget() !== null && !canBrokerSelectedTarget()
            }
          >
            <Text class="text-xs text-muted-foreground">
              {`Your session on ${selectedBrokeredTarget()?.displayName ?? "the target"} cannot mint invites. Use Manual entry below.`}
            </Text>
          </If>

          <Collapsible
            open={peerManualOpen()}
            onOpenChange={({ open }) => peerManualOpen.set(open)}
            class="border-t border-border/60 pt-2"
          >
            <HoverCollapsibleTrigger
              testID="peer-manual-toggle"
              class="flex-row w-full items-center justify-between gap-2 py-1.5 text-xs font-medium text-muted-foreground hover:text-foreground"
            >
              <Text class="text-xs font-medium text-current">Manual entry</Text>
              <UiIcon
                name={peerManualOpen() ? "chevronDown" : "chevronRight"}
                class="size-3.5 shrink-0 text-current"
              />
            </HoverCollapsibleTrigger>
            <CollapsibleContent contentClass="gap-3 pt-2.5">
              <View class="flex-row flex-wrap items-start gap-3">
                <Field class="flex-1 min-w-0 gap-1.5">
                  <FieldLabel label="Peer host" />
                  <Input
                    value={peerHost()}
                    onChange={({ value }) => peerHost.set(value)}
                    placeholder="127.0.0.1"
                    accessibilityLabel="Peer host"
                    testID="peer-host"
                    class="font-mono text-sm"
                  />
                </Field>
                <Field class="w-28 shrink-0 gap-1.5">
                  <FieldLabel label="Port" />
                  <Input
                    value={peerPort()}
                    onChange={({ value }) => peerPort.set(value)}
                    placeholder="7319"
                    accessibilityLabel="Peer port"
                    testID="peer-port"
                    class="font-mono text-sm"
                  />
                </Field>
              </View>
              <View class="flex-row flex-wrap items-start gap-3">
                <Field class="flex-1 min-w-0 gap-1.5">
                  <FieldLabel label="Pairing code" />
                  <Input
                    value={peerCode()}
                    onChange={({ value }) => peerCode.set(value)}
                    placeholder="One-time invite from the peer"
                    accessibilityLabel="Peer pairing code"
                    onSubmit={() => void pairPeer()}
                    testID="peer-code"
                    class="font-mono text-sm"
                  />
                </Field>
                <Field class="flex-1 min-w-0 gap-1.5">
                  <FieldLabel label="Label (optional)" />
                  <Input
                    value={peerLabel()}
                    onChange={({ value }) => peerLabel.set(value)}
                    placeholder="Peer display name"
                    accessibilityLabel="Peer label"
                    testID="peer-label"
                  />
                </Field>
              </View>
              <View class="flex-row items-center gap-2">
                <Switch
                  checked={peerUseTls()}
                  onCheckedChange={({ checked }) => peerUseTls.set(checked)}
                  accessibilityLabel="Use TLS for peer link"
                />
                <Text class="text-sm text-foreground">Use TLS</Text>
              </View>
            </CollapsibleContent>
          </Collapsible>
        </FieldGroup>

        <View class="flex-row items-center gap-3 pt-0.5">
          <UiButton
            variant="primary"
            size="md"
            label={peerBusy() ? "Linking…" : "Link server"}
            disabled={peerBusy() || props.activeEnvironmentId === null || (brokered() && !pairingEndpoints())}
            leading={
              peerBusy() ? (
                <Spinner class="size-3.5" />
              ) : (
                <UiIcon name="link" class="size-3.5 shrink-0 text-current" />
              )
            }
            onPress={() => void pairPeer()}
            testID="peer-pair-submit"
          />
        </View>
      </View>
    </SettingsGroup>
  );
}
