import { computed, effect, platform, Scroll, signal, Text, View } from "nsh";
import {
  Alert,
  AlertDescription,
  Collapsible,
  CollapsibleContent,
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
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

import type { EnvironmentId } from "../contracts";
import type { ClientRegistry } from "../runtime";
import type { LinkedPairingPrefill } from "../runtime/linkedEnvironmentConnect";
import { activeThemeStyle, cgearChamferStyle } from "./cgearTheme";
import {
  HoverCollapsibleTrigger,
  HoverTabsTrigger,
  UiIcon,
  UiIconButton,
} from "./icons";
import { describePairingError } from "./logic";
import {
  COMPACT_TABS_LIST_CLASS,
  COMPACT_TABS_TRIGGER_CLASS,
  UiButton,
} from "./primitives";
import {
  formatParsedPairingSummary,
  parsePairingInput,
} from "./sessionsUiLogic";

export interface PairingDialogProps {
  registry: ClientRegistry;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /** A known server to pair with, such as a linked host opened from a read-only thread. */
  prefill?: LinkedPairingPrefill | null;
  /** Called once the prefilled server is paired; the dialog then keeps the current selection. */
  onPaired?: (environmentId: EnvironmentId) => void;
}

type PairingMode = "invite" | "manual";

export function PairingDialog(props: PairingDialogProps) {
  const mode = signal<PairingMode>(props.prefill ? "manual" : "invite");
  const host = signal(props.prefill?.host ?? "127.0.0.1");
  const port = signal(String(props.prefill?.port ?? 7319));
  const useTls = signal(props.prefill?.useTls ?? false);
  const inviteInput = signal("");
  const manualCode = signal("");
  const serverPublicKey = signal("");
  const deviceLabel = signal(`c-gear (${platform.os})`);
  const advancedOpen = signal(false);
  const parsedFromPayload = signal(false);
  const busy = signal(false);
  const error = signal<string | null>(null);

  const isCGear = computed(() => activeThemeStyle() === "cgear");

  const parsedSummary = computed(() =>
    formatParsedPairingSummary({
      host: host(),
      port: port(),
      useTls: useTls(),
      serverPublicKey: serverPublicKey(),
    }),
  );

  const hasPinnedKey = computed(() => serverPublicKey().trim() !== "");

  const storageHint = computed(() =>
    props.registry.credentialStorageCapability.protection === "plaintext"
      ? "Credentials are stored locally in plain text on this device."
      : "Host must be reachable with an unexpired invite.",
  );

  effect(() => {
    if (!props.open) {
      advancedOpen.set(false);
      parsedFromPayload.set(false);
      error.set(null);
      return;
    }
    if (props.prefill) {
      host.set(props.prefill.host);
      port.set(String(props.prefill.port));
      useTls.set(props.prefill.useTls);
      mode.set("manual");
    } else {
      mode.set("invite");
    }
  });

  const fillLoopback = () => {
    host.set("127.0.0.1");
    port.set("7319");
    useTls.set(false);
    error.set(null);
  };

  const applyPairingPayload = (value: string): boolean => {
    const parsed = parsePairingInput(value);
    if (parsed === null) return false;
    if (parsed.host !== undefined) host.set(parsed.host);
    if (parsed.port !== undefined) port.set(String(parsed.port));
    if (parsed.useTls !== undefined) useTls.set(parsed.useTls);
    if (parsed.code !== undefined) {
      inviteInput.set(parsed.code);
      manualCode.set(parsed.code);
    }
    serverPublicKey.set(parsed.serverPublicKey ?? "");
    parsedFromPayload.set(true);
    error.set(null);
    return true;
  };

  const handleInviteChange = (value: string) => {
    inviteInput.set(value);
    const parsed = parsePairingInput(value);
    if (parsed !== null) {
      if (parsed.host !== undefined) host.set(parsed.host);
      if (parsed.port !== undefined) port.set(String(parsed.port));
      if (parsed.useTls !== undefined) useTls.set(parsed.useTls);
      if (parsed.code !== undefined) manualCode.set(parsed.code);
      serverPublicKey.set(parsed.serverPublicKey ?? "");
      parsedFromPayload.set(true);
      error.set(null);
      return;
    }
    if (parsedFromPayload()) {
      serverPublicKey.set("");
      parsedFromPayload.set(false);
    }
  };

  const handleManualCodeChange = (value: string) => {
    if (!applyPairingPayload(value)) {
      manualCode.set(value);
    }
  };

  const submit = async () => {
    if (busy()) return;
    busy.set(true);
    error.set(null);
    try {
      const currentMode = mode();
      let codeValue = "";
      if (currentMode === "invite") {
        const raw = inviteInput();
        const parsed = parsePairingInput(raw);
        if (parsed !== null) {
          if (parsed.host !== undefined) host.set(parsed.host);
          if (parsed.port !== undefined) port.set(String(parsed.port));
          if (parsed.useTls !== undefined) useTls.set(parsed.useTls);
          serverPublicKey.set(parsed.serverPublicKey ?? "");
          codeValue = (parsed.code ?? "").trim();
        } else {
          codeValue = raw.trim();
        }
      } else {
        applyPairingPayload(manualCode());
        codeValue = manualCode().trim();
      }

      const parsedPort = Number(port().trim());
      const trimmedServerPublicKey = serverPublicKey().trim();
      await props.registry.pairAndConnect({
        host: host(),
        port: parsedPort,
        useTls: useTls(),
        code: codeValue,
        deviceLabel: deviceLabel().trim() || `c-gear (${platform.os})`,
        deviceOs: platform.os,
        deviceType: platform.idiom,
        ...(trimmedServerPublicKey !== "" ? { serverPublicKey: trimmedServerPublicKey } : {}),
        ...(props.prefill
          ? { expectedEnvironmentId: props.prefill.environmentId, selectOnConnect: false }
          : {}),
      });
      inviteInput.set("");
      manualCode.set("");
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
        class="sm:max-w-lg p-0 gap-0 overflow-hidden bg-card text-card-foreground"
      >
        <View class="relative px-6 pt-5 pb-3">
          <DialogHeader class="pr-8 gap-1">
            <DialogTitle
              text={props.prefill ? `Pair with ${props.prefill.label}` : "Pair a server"}
            />
            <DialogDescription
              text={
                props.prefill
                  ? `Paste a one-time invite from ${props.prefill.label}'s Settings → Servers & Access.`
                  : "Connect directly to a cgear-server by invite payload or IP address."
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
            value={mode()}
            onValueChange={({ value }) => {
              if (value === "invite" || value === "manual") {
                mode.set(value);
                error.set(null);
              }
            }}
          >
            <TabsList
              style={cgearChamferStyle(activeThemeStyle(), 5)}
              class={
                isCGear()
                  ? `w-full h-8 ${COMPACT_TABS_LIST_CLASS.replace("rounded-md", "rounded-none")}`
                  : `w-full h-8 ${COMPACT_TABS_LIST_CLASS}`
              }
              accessibilityLabel="Pairing method"
            >
              <HoverTabsTrigger
                value="invite"
                label="Paste Invite"
                testID="pairing-tab-invite"
                style={cgearChamferStyle(activeThemeStyle(), 4)}
                class={
                  isCGear()
                    ? `flex-1 h-7 text-xs ${COMPACT_TABS_TRIGGER_CLASS.replace("rounded-[5px]", "rounded-none")}`
                    : `flex-1 h-7 text-xs ${COMPACT_TABS_TRIGGER_CLASS}`
                }
              />
              <HoverTabsTrigger
                value="manual"
                label="Manual IP"
                testID="pairing-tab-manual"
                style={cgearChamferStyle(activeThemeStyle(), 4)}
                class={
                  isCGear()
                    ? `flex-1 h-7 text-xs ${COMPACT_TABS_TRIGGER_CLASS.replace("rounded-[5px]", "rounded-none")}`
                    : `flex-1 h-7 text-xs ${COMPACT_TABS_TRIGGER_CLASS}`
                }
              />
            </TabsList>
          </Tabs>
        </View>

        <Scroll style={{ maxHeight: 560 }} contentClass="gap-4 px-6 pt-4 pb-6">
          <If when={mode() === "invite"}>
            <Field class="gap-2">
              <FieldLabel label="Invite JSON payload or URL" />
              <Input
                value={inviteInput()}
                onChange={({ value }) => handleInviteChange(value)}
                placeholder='{"code":"...","host":"...","port":7319,"serverPublicKey":"..."}'
                accessibilityLabel="Invite JSON payload or URL"
                onSubmit={() => void submit()}
                testID="pairing-code"
                class="h-10 font-mono text-sm"
              />
              <View
                testID="pairing-summary"
                class="flex-row flex-wrap items-center gap-1.5 px-0.5 pt-0.5"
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
          </If>

          <If when={mode() === "manual"}>
            <FieldGroup class="gap-3.5">
              <View class="flex-row flex-wrap items-start gap-3">
                <Field class="flex-1 min-w-0 gap-1.5">
                  <View class="flex-row items-center justify-between gap-2">
                    <FieldLabel label="Host / IP" class="w-auto min-w-0" />
                    <UiButton
                      variant="ghost"
                      size="xs"
                      label="Local 127.0.0.1"
                      onPress={fillLoopback}
                      testID="pairing-use-loopback"
                      class="shrink-0 font-normal"
                    />
                  </View>
                  <Input
                    value={host()}
                    onChange={({ value }) => host.set(value)}
                    placeholder="127.0.0.1"
                    accessibilityLabel="Host / IP"
                    testID="pairing-host"
                    class="h-9 font-mono text-sm"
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
                    class="h-9 font-mono text-sm"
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
                <FieldLabel label="Pairing code" />
                <Input
                  value={manualCode()}
                  onChange={({ value }) => handleManualCodeChange(value)}
                  placeholder="One-time pairing code from the server"
                  accessibilityLabel="Pairing code"
                  onSubmit={() => void submit()}
                  testID="pairing-code-manual"
                  class="h-9 font-mono text-sm"
                />
              </Field>

              <Collapsible
                open={advancedOpen()}
                onOpenChange={({ open }) => advancedOpen.set(open)}
                class="border-t border-border/60 pt-2"
              >
                <HoverCollapsibleTrigger
                  testID="pairing-manual-toggle"
                  class="flex-row w-full items-center justify-between gap-2 py-1.5 text-xs font-medium text-muted-foreground hover:text-foreground"
                >
                  <View class="flex-row items-center gap-2">
                    <UiIcon name="slidersHorizontal" class="size-3.5 shrink-0 text-current" />
                    <Text class="text-xs font-medium text-current">Advanced</Text>
                  </View>
                  <UiIcon
                    name={advancedOpen() ? "chevronDown" : "chevronRight"}
                    class="size-3.5 shrink-0 text-current"
                  />
                </HoverCollapsibleTrigger>
                <CollapsibleContent contentClass="gap-3 pt-2.5">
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
                </CollapsibleContent>
              </Collapsible>
            </FieldGroup>
          </If>

          <If when={error() !== null}>
            <Alert variant="destructive" class="flex flex-row items-start gap-2.5 py-2.5">
              <UiIcon name="alertCircle" class="size-4 shrink-0 translate-y-0.5 text-current" />
              <AlertDescription description={error()} class="flex-1 min-w-0 text-xs" />
            </Alert>
          </If>

          <View class="flex-row flex-wrap items-center justify-between gap-3 pt-1 border-t border-border/60">
            <Text class="flex-1 min-w-0 text-xs text-muted-foreground">
              {storageHint()}
            </Text>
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
          </View>
        </Scroll>
      </DialogContent>
    </Dialog>
  );
}
