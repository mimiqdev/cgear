import type { Accessor } from "nsh";
import { computed, effect, platform, Scroll, signal, Text, View } from "nsh";
import {
  Alert,
  AlertDescription,
  Badge,
  Checkbox,
  Collapsible,
  CollapsibleContent,
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
  Empty,
  EmptyDescription,
  EmptyHeader,
  EmptyMedia,
  EmptyTitle,
  Field,
  FieldDescription,
  FieldGroup,
  FieldLabel,
  Input,
  Spinner,
  Switch,
  Tabs,
  TabsList,
  toast,
} from "nsh-shadcn";

import type {
  AdvertisedEndpointsResponse,
  EnvironmentId,
  PeerLinkRecord,
  RuntimeMode,
} from "../contracts";
import type { ClientRegistry, SavedEnvironment } from "../runtime";
import type { LinkedPairingPrefill } from "../runtime/linkedEnvironmentConnect";
import { activeThemeStyle, cgearChamferStyle } from "./cgearTheme";
import {
  HoverCollapsibleTrigger,
  HoverTabsTrigger,
  UiIcon,
  UiIconButton,
} from "./icons";
import {
  COMPACT_TABS_LIST_CLASS,
  COMPACT_TABS_TRIGGER_CLASS,
  UiButton,
  UiSelect,
} from "./primitives";
import {
  RUNTIME_MODES,
  connectionMeta,
  describeError,
  describePairingError,
  formatHostPort,
  runtimeModeLabel,
} from "./logic";
import {
  BROKERED_INVITE_TTL_SECS,
  MANUAL_PEER_CHOICE,
  classifyPeerLinkHealth,
  computeLinkBackOffer,
  filterBrokerableTargetEnvironments,
  hasReversePeerLink,
  rankRoutableEndpoints,
} from "./peerLinkPairing";
import {
  formatParsedPairingSummary,
  parsePairingInput,
} from "./sessionsUiLogic";

const PEER_MODE_ITEMS = RUNTIME_MODES.map((mode) => ({
  value: mode,
  title: runtimeModeLabel(mode),
}));

function statusDotClass(tone: ReturnType<typeof connectionMeta>["tone"]): string {
  switch (tone) {
    case "success":
      return "bg-emerald-500";
    case "danger":
      return "bg-red-500";
    case "warning":
      return "bg-amber-500";
    case "info":
    case "accent":
      return "bg-sky-500";
    case "neutral":
      return "bg-muted-foreground/50";
  }
}

function healthDotClass(state: "healthy" | "degraded" | "unknown"): string {
  if (state === "healthy") return "bg-emerald-500";
  if (state === "degraded") return "bg-red-500";
  return "bg-muted-foreground/50";
}

export interface PairingDialogProps {
  registry: ClientRegistry;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /** A known server to pair with, such as a linked host opened from a read-only thread. */
  prefill?: LinkedPairingPrefill | null;
  /** Called once the prefilled server is paired; the dialog then keeps the current selection. */
  onPaired?: (environmentId: EnvironmentId) => void;
}

export function PairingDialog(props: PairingDialogProps) {
  const host = signal(props.prefill?.host ?? "127.0.0.1");
  const port = signal(String(props.prefill?.port ?? 7319));
  const useTls = signal(props.prefill?.useTls ?? false);
  const code = signal("");
  const serverPublicKey = signal("");
  const deviceLabel = signal(`c-gear (${platform.os})`);
  const manualOpen = signal(Boolean(props.prefill));
  const parsedFromPayload = signal(false);
  const busy = signal(false);
  const error = signal<string | null>(null);
  const section = signal<"pair" | "peer-links">("pair");

  const environments = computed(() => props.registry.environments());
  const activeEnvironment = computed(() => {
    const id = props.registry.activeEnvironmentId();
    if (id === null) return null;
    return environments().find((entry) => entry.environmentId === id) ?? null;
  });
  const activeStore = computed(() => props.registry.activeStore());
  const peerLinks = computed(() => activeStore()?.peerLinks() ?? []);

  const peerHost = signal("127.0.0.1");
  const peerPort = signal("7319");
  const peerUseTls = signal(false);
  const peerCode = signal("");
  const peerLabel = signal("");
  const peerMode = signal<RuntimeMode>("approval-required");
  const selectedPeerTarget = signal<string | null>(null);
  const peerManualOpen = signal(false);
  const alsoLinkBack = signal(false);
  const sourceEndpoints = signal<AdvertisedEndpointsResponse | null>(null);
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

  const parsedSummary = computed(() =>
    formatParsedPairingSummary({
      host: host(),
      port: port(),
      useTls: useTls(),
      serverPublicKey: serverPublicKey(),
    }),
  );

  const hasPinnedKey = computed(() => serverPublicKey().trim() !== "");

  const isEnvConnected = (envId: EnvironmentId): boolean =>
    props.registry.getStore(envId)?.connectionState() === "connected";

  const brokerableTargets = computed(() =>
    filterBrokerableTargetEnvironments(
      props.registry.activeEnvironmentId(),
      environments(),
      isEnvConnected,
      peerLinks(),
    ),
  );

  const peerTargetItems = computed(() => [
    ...brokerableTargets().map((target) => ({
      value: target.environmentId,
      title: `${target.displayName} (${formatHostPort(target)})`,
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
    return props.registry.hasSessionScope(target.environmentId, "access:write");
  });

  const linkBackOffer = computed(() => {
    const source = activeEnvironment();
    const target = selectedBrokeredTarget();
    if (source === null || target === null) return null;
    const targetLinks = props.registry.getStore(target.environmentId)?.peerLinks() ?? [];
    const hasSourceWrite = props.registry.hasSessionScope(
      source.environmentId,
      "access:write",
    );
    return computeLinkBackOffer(
      source,
      target,
      sourceEndpoints(),
      targetLinks,
      hasSourceWrite,
    );
  });

  const loadPeerLinks = async (env: string) => {
    const mine = ++peerLinksGeneration;
    peerLinksLoading.set(true);
    peerLinksError.set(null);
    try {
      await props.registry.refreshPeerLinks(env);
      if (mine !== peerLinksGeneration) return;
      const otherConnected = environments().filter(
        (entry) => entry.environmentId !== env && isEnvConnected(entry.environmentId),
      );
      const endpointsTask = props.registry
        .fetchAdvertisedEndpoints(env)
        .then((res) => {
          if (mine === peerLinksGeneration) sourceEndpoints.set(res);
        })
        .catch(() => {
          if (mine === peerLinksGeneration) sourceEndpoints.set(null);
        });
      const peerTasks = otherConnected.map((entry) =>
        props.registry.refreshPeerLinks(entry.environmentId).catch(() => undefined),
      );
      await Promise.all([endpointsTask, ...peerTasks]);
    } catch (fetchError) {
      if (mine !== peerLinksGeneration) return;
      peerLinksError.set(describeError(fetchError));
    } finally {
      if (mine === peerLinksGeneration) peerLinksLoading.set(false);
    }
  };

  effect(() => {
    if (!props.open) {
      alsoLinkBack.set(false);
      selectedPeerTarget.set(null);
      peerMode.set("approval-required");
      peerCode.set("");
      peerWarning.set(null);
      confirmingRevokeId.set(null);
      expandedPeerId.set(null);
      peerManualOpen.set(false);
      parsedFromPayload.set(false);
      return;
    }
    if (props.prefill) {
      host.set(props.prefill.host);
      port.set(String(props.prefill.port));
      useTls.set(props.prefill.useTls);
      manualOpen.set(true);
    }
    if (section() !== "peer-links") return;
    const env = props.registry.activeEnvironmentId();
    if (env === null) return;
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

    let targetEndpoints: AdvertisedEndpointsResponse | null = null;
    try {
      targetEndpoints = await props.registry.fetchAdvertisedEndpoints(target.environmentId);
    } catch {
      targetEndpoints = null;
    }
    const targetRanked =
      rankRoutableEndpoints(targetEndpoints) ??
      rankRoutableEndpoints(null, target);
    if (targetRanked === null) {
      peerError.set(
        `No LAN or Tailscale address found for ${target.displayName}. Open "Manual entry" to enter an address.`,
      );
      return;
    }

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
    const source = activeEnvironment();
    if (source === null) {
      peerError.set("Select an active server first.");
      return;
    }

    const brokeredTarget = selectedBrokeredTarget();
    const hasManualInput = peerManualOpen() || peerCode().trim() !== "";
    const useBrokered =
      brokeredTarget !== null && canBrokerSelectedTarget() && !hasManualInput;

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
    const env = props.registry.activeEnvironmentId();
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
    const env = props.registry.activeEnvironmentId();
    if (env === null || revokingId() !== null) return;
    confirmingRevokeId.set(null);
    revokingId.set(link.id);
    peerError.set(null);
    peerWarning.set(null);
    peerSuccess.set(null);
    try {
      const result = await props.registry.revokePeerLink(env, link.id);
      if (props.registry.activeEnvironmentId() !== env) return;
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

  const useLoopback = () => {
    host.set("127.0.0.1");
    port.set("7319");
    useTls.set(false);
    serverPublicKey.set("");
    parsedFromPayload.set(false);
    error.set(null);
  };

  const applyPairingPayload = (value: string): boolean => {
    const parsed = parsePairingInput(value);
    if (parsed === null) return false;
    if (parsed.host !== undefined) host.set(parsed.host);
    if (parsed.port !== undefined) port.set(String(parsed.port));
    if (parsed.useTls !== undefined) useTls.set(parsed.useTls);
    if (parsed.code !== undefined) code.set(parsed.code);
    serverPublicKey.set(parsed.serverPublicKey ?? "");
    parsedFromPayload.set(true);
    error.set(null);
    return true;
  };

  const handleCodeChange = (value: string) => {
    if (!applyPairingPayload(value)) {
      code.set(value);
      if (value.trim() === "") {
        parsedFromPayload.set(false);
      }
    }
  };

  const handleRePair = (saved: SavedEnvironment) => {
    host.set(saved.host);
    port.set(String(saved.port));
    useTls.set(saved.useTls);
    code.set("");
    serverPublicKey.set("");
    parsedFromPayload.set(false);
    manualOpen.set(true);
    error.set(null);
    section.set("pair");
  };

  const submit = async () => {
    if (busy()) return;
    busy.set(true);
    error.set(null);
    try {
      applyPairingPayload(code());
      const parsedPort = Number(port().trim());
      const trimmedServerPublicKey = serverPublicKey().trim();
      await props.registry.pairAndConnect({
        host: host(),
        port: parsedPort,
        useTls: useTls(),
        code: code().trim(),
        deviceLabel: deviceLabel().trim() || `c-gear (${platform.os})`,
        deviceOs: platform.os,
        deviceType: platform.idiom,
        ...(trimmedServerPublicKey !== "" ? { serverPublicKey: trimmedServerPublicKey } : {}),
        ...(props.prefill
          ? { expectedEnvironmentId: props.prefill.environmentId, selectOnConnect: false }
          : {}),
      });
      code.set("");
      serverPublicKey.set("");
      parsedFromPayload.set(false);
      toast.success("Server paired and connected.");
      props.onOpenChange(false);
      if (props.prefill) props.onPaired?.(props.prefill.environmentId);
    } catch (pairingError) {
      error.set(describePairingError(pairingError, host(), port(), useTls()));
    } finally {
      busy.set(false);
    }
  };

  return (
    <Dialog
      open={props.open}
      onOpenChange={({ open }) => props.onOpenChange(open)}
    >
      <DialogContent
        showCloseButton={false}
        class="sm:max-w-xl p-0 gap-0 overflow-hidden bg-card text-card-foreground"
      >
        <View class="relative px-6 pt-5 pb-3">
          <DialogHeader class="pr-8 gap-1">
            <DialogTitle
              text={props.prefill ? `Pair with ${props.prefill.label}` : "Pair a server"}
            />
            <DialogDescription
              text={
                props.prefill
                  ? `Paste a one-time invite from ${props.prefill.label}'s Settings → Environments & Sessions.`
                  : "Connect directly to a cgear-server by IP address and one-time invite."
              }
            />
          </DialogHeader>
          <UiIconButton
            icon="x"
            size="sm"
            accessibilityLabel="Close pairing dialog"
            onPress={() => props.onOpenChange(false)}
            testID="pairing-close"
            class="absolute top-4 right-4"
          />
        </View>

        <View class="px-6 pb-1">
          <Tabs
            orientation="horizontal"
            value={section()}
            onValueChange={({ value }) => {
              if (value === "pair" || value === "peer-links") {
                section.set(value);
              }
            }}
          >
            <TabsList
              style={cgearChamferStyle(activeThemeStyle(), 5)}
              class={
                activeThemeStyle() === "cgear"
                  ? `w-full h-8 ${COMPACT_TABS_LIST_CLASS.replace("rounded-md", "rounded-none")}`
                  : `w-full h-8 ${COMPACT_TABS_LIST_CLASS}`
              }
              accessibilityLabel="Pairing sections"
            >
              <HoverTabsTrigger
                value="pair"
                label="Pair server"
                testID="pairing-tab-pair"
                style={cgearChamferStyle(activeThemeStyle(), 4)}
                class={
                  activeThemeStyle() === "cgear"
                    ? `flex-1 h-7 text-xs ${COMPACT_TABS_TRIGGER_CLASS.replace("rounded-[5px]", "rounded-none")}`
                    : `flex-1 h-7 text-xs ${COMPACT_TABS_TRIGGER_CLASS}`
                }
              />
              <HoverTabsTrigger
                value="peer-links"
                label="Peer links"
                testID="pairing-tab-peer-links"
                style={cgearChamferStyle(activeThemeStyle(), 4)}
                class={
                  activeThemeStyle() === "cgear"
                    ? `flex-1 h-7 text-xs ${COMPACT_TABS_TRIGGER_CLASS.replace("rounded-[5px]", "rounded-none")}`
                    : `flex-1 h-7 text-xs ${COMPACT_TABS_TRIGGER_CLASS}`
                }
              />
            </TabsList>
          </Tabs>
        </View>

        <Scroll style={{ maxHeight: 620 }} contentClass="gap-5 px-6 pt-4 pb-6">
          <If when={section() === "pair"}>
            <View class="gap-3.5">
              <Field class="gap-2">
                <View class="flex-row flex-wrap items-center justify-between gap-x-2 gap-y-1">
                  <FieldLabel
                    label="Paste invite JSON or pairing code"
                    class="w-auto min-w-0"
                  />
                  <UiButton
                    variant="ghost"
                    size="xs"
                    label="Use local server (127.0.0.1:7319)"
                    onPress={useLoopback}
                    testID="pairing-use-loopback"
                    class="shrink-0 font-normal"
                  />
                </View>
                <Input
                  value={code()}
                  onChange={({ value }) => handleCodeChange(value)}
                  placeholder='{"code":"...","host":"..."} or pairing code'
                  accessibilityLabel="Paste invite JSON or pairing code"
                  onSubmit={() => void submit()}
                  testID="pairing-code"
                  class="h-10 font-mono text-sm"
                />
                <View
                  testID="pairing-summary"
                  class="flex-row flex-wrap items-center gap-1.5 px-0.5"
                >
                  <UiIcon
                    name={hasPinnedKey() ? "shieldCheck" : "globe"}
                    class={`size-3.5 shrink-0 ${
                      hasPinnedKey()
                        ? "tint-emerald-600 dark:tint-emerald-400"
                        : "tint-muted-foreground"
                    }`}
                  />
                  <Text class="font-mono text-xs text-muted-foreground">
                    {parsedSummary()}
                  </Text>
                  <If when={parsedFromPayload()}>
                    <Text class="text-xs text-emerald-700 dark:text-emerald-400">
                      · Parsed
                    </Text>
                  </If>
                </View>
              </Field>

              <If when={error() !== null}>
                <Alert variant="destructive" class="flex flex-row items-start gap-2.5 py-2.5">
                  <UiIcon name="alertCircle" class="size-4 shrink-0 translate-y-0.5 text-current" />
                  <AlertDescription description={error()} class="flex-1 min-w-0 text-xs" />
                </Alert>
              </If>

              <View class="flex-row flex-wrap items-center justify-between gap-3">
                <UiButton
                  variant="primary"
                  size="lg"
                  label={busy() ? "Pairing…" : "Pair & connect"}
                  disabled={busy()}
                  leading={
                    busy() ? (
                      <Spinner class="size-3.5" />
                    ) : (
                      <UiIcon name="link" class="size-3.5 shrink-0 text-current" />
                    )
                  }
                  onPress={() => void submit()}
                  testID="pairing-submit"
                />
                <Text class="flex-1 min-w-0 text-right text-xs text-muted-foreground">
                  {props.registry.credentialStorageCapability.protection === "plaintext"
                    ? "Credentials are stored locally in plain text on this device."
                    : "Host must be reachable with an unexpired invite."}
                </Text>
              </View>

              <Collapsible
                open={manualOpen()}
                onOpenChange={({ open }) => manualOpen.set(open)}
                class="rounded-lg border border-border/70 bg-muted/20"
              >
                <HoverCollapsibleTrigger
                  testID="pairing-manual-toggle"
                  class="flex-row w-full items-center justify-between gap-2 px-3.5 py-2.5 text-xs font-medium text-muted-foreground hover:text-foreground"
                >
                  <View class="flex-row items-center gap-2">
                    <UiIcon name="slidersHorizontal" class="size-3.5 shrink-0 text-current" />
                    <Text class="text-xs font-medium text-current">Manual / Advanced</Text>
                  </View>
                  <UiIcon
                    name={manualOpen() ? "chevronDown" : "chevronRight"}
                    class="size-3.5 shrink-0 text-current"
                  />
                </HoverCollapsibleTrigger>
                <CollapsibleContent contentClass="gap-3 border-t border-border/60 px-3.5 py-3">
                  <FieldGroup class="gap-3">
                    <View class="flex-row flex-wrap items-start gap-3">
                      <Field class="flex-1 min-w-0 gap-1.5">
                        <FieldLabel label="Host / IP" />
                        <Input
                          value={host()}
                          onChange={({ value }) => host.set(value)}
                          placeholder="127.0.0.1"
                          accessibilityLabel="Host / IP"
                          testID="pairing-host"
                          class="font-mono text-sm"
                        />
                      </Field>
                      <Field class="w-28 shrink-0 gap-1.5">
                        <FieldLabel label="Port" />
                        <Input
                          value={port()}
                          onChange={({ value }) => port.set(value)}
                          placeholder="7319"
                          accessibilityLabel="Port"
                          testID="pairing-port"
                          class="font-mono text-sm"
                        />
                      </Field>
                    </View>

                    <View class="flex-row items-center justify-between gap-3 py-0.5">
                      <View class="flex-row items-center gap-2.5">
                        <Switch
                          checked={useTls()}
                          onCheckedChange={({ checked }) => useTls.set(checked)}
                          accessibilityLabel="Use TLS"
                        />
                        <Text class="text-sm text-foreground">Use TLS (https / wss)</Text>
                      </View>
                      <Text class="font-mono text-xs text-muted-foreground">
                        {`${useTls() ? "https" : "http"}://${host().trim() || "?"}:${port().trim() || "?"}`}
                      </Text>
                    </View>

                    <Field class="gap-1.5">
                      <FieldLabel label="Device label" />
                      <Input
                        value={deviceLabel()}
                        onChange={({ value }) => deviceLabel.set(value)}
                        placeholder={`c-gear (${platform.os})`}
                        accessibilityLabel="Device label"
                        onSubmit={() => void submit()}
                        testID="pairing-device-label"
                      />
                    </Field>

                    <Field class="gap-1.5">
                      <FieldLabel label="Server public key (X25519)" />
                      <Input
                        value={serverPublicKey()}
                        onChange={({ value }) => serverPublicKey.set(value)}
                        placeholder="Optional key from invite JSON to pin E2E transport"
                        accessibilityLabel="Server public key"
                        onSubmit={() => void submit()}
                        testID="pairing-server-public-key"
                        class="font-mono text-xs"
                      />
                      <FieldDescription label="Automatically filled when pasting an invite JSON payload." />
                    </Field>
                  </FieldGroup>
                </CollapsibleContent>
              </Collapsible>
            </View>

            <View class="gap-2">
              <View class="flex-row items-center justify-between gap-2 px-0.5">
                <Text class="text-xs font-medium text-muted-foreground">
                  Paired servers
                </Text>
                <Text class="text-xs text-muted-foreground tabular-nums">
                  {`${environments().length} saved`}
                </Text>
              </View>
              <If
                when={environments().length === 0}
                else={
                  <View class="overflow-hidden rounded-lg border border-border/80 bg-background/50">
                    <Each of={environments()} key={(saved) => saved.environmentId}>
                      {(saved, index) => (
                        <EnvironmentRow
                          registry={props.registry}
                          saved={saved}
                          showDivider={index() > 0}
                          onUse={() => props.onOpenChange(false)}
                          onRePair={() => handleRePair(saved())}
                        />
                      )}
                    </Each>
                  </View>
                }
              >
                <Empty class="gap-1.5 rounded-lg border border-dashed border-border py-5 px-4 md:p-5">
                  <EmptyHeader class="gap-1">
                    <EmptyMedia variant="icon" class="mb-0">
                      <UiIcon name="cloud" class="size-5 shrink-0 tint-muted-foreground" />
                    </EmptyMedia>
                    <EmptyTitle title="No servers paired yet" />
                    <EmptyDescription description="Paste an invite payload or use the local server shortcut above." />
                  </EmptyHeader>
                </Empty>
              </If>
            </View>
          </If>

          <If when={section() === "peer-links"}>
            <View class="gap-5">
              <View class="flex-row items-center justify-between gap-3">
                <View class="flex-1 min-w-0 gap-0.5">
                  <Text class="text-sm font-semibold text-foreground">
                    {`Linked servers (${peerLinks().length})`}
                  </Text>
                  <Text class="text-xs text-muted-foreground">
                    {activeEnvironment() !== null
                      ? `Connected from ${activeEnvironment()?.displayName ?? ""}`
                      : "Select or pair a server first."}
                  </Text>
                </View>
                <UiButton
                  size="sm"
                  variant="ghost"
                  label={peerLinksLoading() ? "Refreshing…" : "Refresh"}
                  disabled={peerLinksLoading()}
                  leading={
                    <UiIcon
                      name="refresh"
                      motion={peerLinksLoading() ? "spin" : undefined}
                      class="size-3.5 shrink-0 text-current"
                    />
                  }
                  onPress={() => {
                    const env = props.registry.activeEnvironmentId();
                    if (env !== null) void loadPeerLinks(env);
                  }}
                  testID="peer-links-refresh"
                />
              </View>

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

              <If
                when={peerLinks().length > 0}
                else={
                  <Empty class="rounded-lg border border-dashed border-border py-5 px-4 md:p-5">
                    <EmptyHeader class="gap-1">
                      <EmptyTitle title="No peer links yet" />
                      <EmptyDescription description="Link another server below for handoffs and cross-machine delegation." />
                    </EmptyHeader>
                  </Empty>
                }
              >
                <View class="overflow-hidden rounded-lg border border-border/80 bg-background/50">
                  <Each of={peerLinks()} key={(link) => link.id}>
                    {(link, index) => {
                      const health = computed(() => classifyPeerLinkHealth(link()));
                      const bidirectional = computed(() =>
                        hasReversePeerLink(
                          props.registry.activeEnvironmentId(),
                          link(),
                          (envId) => props.registry.getStore(envId)?.peerLinks() ?? [],
                        ),
                      );
                      const isExpanded = computed(() => expandedPeerId() === link().id);
                      const isConfirmingRevoke = computed(
                        () => confirmingRevokeId() === link().id,
                      );
                      const isRevoking = computed(() => revokingId() === link().id);
                      const subtitle = computed(
                        () =>
                          `${link().peerBaseUrl} · ${runtimeModeLabel(link().maxRuntimeMode)} · ${health().label}`,
                      );

                      return (
                        <View
                          class="gap-2 px-3.5 py-2.5"
                          classList={{ "border-t border-border/60": index() > 0 }}
                        >
                          <View class="flex-row items-center gap-2.5">
                            <View
                              class={`size-2 shrink-0 rounded-full ${healthDotClass(health().state)}`}
                            />
                            <View class="flex-1 min-w-0 gap-0.5">
                              <View class="flex-row items-center gap-1.5">
                                <Text class="text-sm font-medium text-foreground truncate">
                                  {link().peerName}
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
                            <View class="ml-4.5 gap-1 rounded-md bg-muted/40 px-3 py-2">
                              <Text class="text-xs text-muted-foreground">
                                {bidirectional()
                                  ? `Bidirectional link between ${activeEnvironment()?.displayName ?? "this server"} and ${link().peerName}.`
                                  : `One-way link: ${activeEnvironment()?.displayName ?? "this server"} → ${link().peerName}.`}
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

              <View class="gap-3 rounded-lg border border-border/80 bg-muted/15 p-4">
                <Text class="text-sm font-semibold text-foreground">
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
                        accessibilityLabel="Target server to link"
                        class="w-full"
                      />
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
                    when={
                      selectedBrokeredTarget() !== null &&
                      canBrokerSelectedTarget() &&
                      !peerManualOpen() &&
                      linkBackOffer() !== null
                    }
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

                  <If
                    when={
                      selectedBrokeredTarget() !== null &&
                      canBrokerSelectedTarget() &&
                      !peerManualOpen()
                    }
                  >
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
                    class="rounded-md border border-border/60 bg-background/60"
                  >
                    <HoverCollapsibleTrigger
                      testID="peer-manual-toggle"
                      class="flex-row w-full items-center justify-between gap-2 px-3 py-2 text-xs font-medium text-muted-foreground hover:text-foreground"
                    >
                      <Text class="text-xs font-medium text-current">Manual entry</Text>
                      <UiIcon
                        name={peerManualOpen() ? "chevronDown" : "chevronRight"}
                        class="size-3.5 shrink-0 text-current"
                      />
                    </HoverCollapsibleTrigger>
                    <CollapsibleContent contentClass="gap-3 border-t border-border/60 px-3 py-3">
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
                    disabled={
                      peerBusy() || props.registry.activeEnvironmentId() === null
                    }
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
            </View>
          </If>
        </Scroll>
      </DialogContent>
    </Dialog>
  );
}

interface EnvironmentRowProps {
  registry: ClientRegistry;
  saved: Accessor<SavedEnvironment>;
  showDivider: boolean;
  onUse: () => void;
  onRePair: () => void;
}

function EnvironmentRow(props: EnvironmentRowProps) {
  const busy = signal(false);
  const confirmingForget = signal(false);
  const editing = signal(false);
  const draftName = signal("");
  const renaming = signal(false);
  const rowError = signal<string | null>(null);

  const connection = computed(() => props.registry.getConnection(props.saved().environmentId));
  const connectionState = computed(
    () => connection()?.store.connectionState() ?? "disconnected",
  );
  const lastError = computed(() => connection()?.store.lastError() ?? null);
  const isActive = computed(
    () => props.registry.activeEnvironmentId() === props.saved().environmentId,
  );
  const meta = computed(() => connectionMeta(connectionState()));

  const useEnvironment = () => {
    props.registry.selectEnvironment(props.saved().environmentId);
    props.onUse();
  };

  const reconnect = () => {
    rowError.set(null);
    props.registry.retryEnvironment(props.saved().environmentId);
  };

  const startRename = () => {
    confirmingForget.set(false);
    rowError.set(null);
    draftName.set(props.saved().displayName);
    editing.set(true);
  };

  const cancelRename = () => {
    editing.set(false);
    rowError.set(null);
  };

  const submitRename = async () => {
    if (renaming()) return;
    const trimmed = draftName().trim();
    if (trimmed === "") {
      rowError.set("Server name must not be empty.");
      return;
    }
    if (trimmed === props.saved().displayName) {
      editing.set(false);
      rowError.set(null);
      return;
    }
    renaming.set(true);
    rowError.set(null);
    try {
      const result = await props.registry.renameEnvironment(
        props.saved().environmentId,
        trimmed,
      );
      editing.set(false);
      if (result.warning !== undefined) {
        toast.warning(`Renamed to ${result.saved.displayName}.`, {
          description: result.warning,
        });
      } else {
        toast.success(`Renamed server to ${result.saved.displayName}.`);
      }
    } catch (renameError) {
      rowError.set(describeError(renameError));
    } finally {
      renaming.set(false);
    }
  };

  const forget = async () => {
    if (busy()) return;
    confirmingForget.set(false);
    busy.set(true);
    rowError.set(null);
    try {
      await props.registry.forgetEnvironment(props.saved().environmentId);
    } catch (forgetError) {
      rowError.set(describeError(forgetError));
    } finally {
      busy.set(false);
    }
  };

  return (
    <View
      testID={`pairing-env-row-${props.saved().environmentId}`}
      class="gap-1.5 px-3.5 py-2.5"
      classList={{ "border-t border-border/60": props.showDivider }}
    >
      <View class="flex-row items-center gap-2.5">
        <View class={`size-2 shrink-0 rounded-full ${statusDotClass(meta().tone)}`} />
        <View class="flex-1 min-w-0 gap-0.5">
          <If
            when={editing()}
            else={
              <View class="flex-row items-center gap-2 min-w-0">
                <Text class="text-sm font-medium text-foreground truncate">
                  {props.saved().displayName}
                </Text>
                <If when={isActive()}>
                  <Badge label="Active" variant="secondary" />
                </If>
              </View>
            }
          >
            <View class="flex-row items-center gap-1.5 min-w-0">
              <Input
                value={draftName()}
                onChange={({ value }) => {
                  draftName.set(value);
                  rowError.set(null);
                }}
                onSubmit={() => void submitRename()}
                placeholder="Server name"
                accessibilityLabel={`New name for ${props.saved().displayName}`}
                testID={`pairing-env-rename-input-${props.saved().environmentId}`}
                class="h-7 flex-1 min-w-0 text-xs"
              />
              <UiButton
                size="xs"
                variant="primary"
                label={renaming() ? "Saving…" : "Save"}
                disabled={renaming()}
                onPress={() => void submitRename()}
                testID={`pairing-env-rename-save-${props.saved().environmentId}`}
              />
              <UiButton
                size="xs"
                variant="ghost"
                label="Cancel"
                disabled={renaming()}
                onPress={cancelRename}
                testID={`pairing-env-rename-cancel-${props.saved().environmentId}`}
              />
            </View>
          </If>
          <View class="flex-row items-center gap-1.5 min-w-0">
            <Text class="font-mono text-xs text-muted-foreground truncate select-text">
              {formatHostPort(props.saved())}
            </Text>
            <Text class="shrink-0 text-xs text-muted-foreground">·</Text>
            <Text
              class="shrink-0 text-xs"
              classList={{
                "text-emerald-700 dark:text-emerald-400": meta().tone === "success",
                "text-amber-700 dark:text-amber-300": meta().tone === "warning",
                "text-destructive": meta().tone === "danger",
                "text-muted-foreground":
                  meta().tone !== "success" &&
                  meta().tone !== "warning" &&
                  meta().tone !== "danger",
              }}
            >
              {meta().label}
            </Text>
          </View>
        </View>
        <If when={!editing()}>
          <View class="flex-row items-center gap-1 shrink-0">
            <If when={!confirmingForget()}>
              <If when={!isActive()}>
                <UiButton
                  size="xs"
                  variant="ghost"
                  label="Switch"
                  onPress={useEnvironment}
                />
              </If>
              <UiIconButton
                icon="pencil"
                size="xs"
                accessibilityLabel={`Rename ${props.saved().displayName}`}
                disabled={busy()}
                onPress={startRename}
                testID={`pairing-env-rename-${props.saved().environmentId}`}
              />
              <If
                when={connectionState() === "auth_error"}
                else={
                  <UiButton
                    size="xs"
                    variant="ghost"
                    label="Reconnect"
                    onPress={reconnect}
                  />
                }
              >
                <UiButton
                  size="xs"
                  variant="primary"
                  label="Re-pair"
                  onPress={props.onRePair}
                />
              </If>
              <UiButton
                size="xs"
                variant="ghost"
                label={busy() ? "Forgetting…" : "Forget"}
                disabled={busy()}
                onPress={() => confirmingForget.set(true)}
                testID={`pairing-env-forget-${props.saved().environmentId}`}
                class="hover:text-red-600 dark:hover:text-red-400"
              />
            </If>
            <If when={confirmingForget()}>
              <UiButton
                size="xs"
                variant="danger"
                label="Confirm forget"
                disabled={busy()}
                onPress={() => void forget()}
              />
              <UiButton
                size="xs"
                variant="ghost"
                label="Cancel"
                onPress={() => confirmingForget.set(false)}
              />
            </If>
          </View>
        </If>
      </View>

      <If when={lastError()}>
        {(message) => (
          <Text class="pl-4.5 text-xs text-destructive select-text">{message()}</Text>
        )}
      </If>

      <If when={connectionState() === "auth_error" && lastError() === null}>
        <Text class="pl-4.5 text-xs text-amber-700 dark:text-amber-300">
          Session rejected or revoked. Re-pair with a fresh invite code.
        </Text>
      </If>

      <If when={rowError() !== null}>
        <Text class="pl-4.5 text-xs text-destructive select-text">{rowError()}</Text>
      </If>
    </View>
  );
}
