import type { Accessor } from "nsh";
import { cleanup, computed, signal, Text, View } from "nsh";
import {
  Badge,
  Empty,
  EmptyDescription,
  EmptyHeader,
  EmptyMedia,
  EmptyTitle,
  Input,
  toast,
} from "nsh-shadcn";

import type { CreateInviteResponse, EnvironmentId } from "../contracts";
import type { ClientRegistry, SavedEnvironment } from "../runtime";
import type { LinkedPairingPrefill } from "../runtime/linkedEnvironmentConnect";
import { activeThemeStyle, statusMarkStyle } from "./cgearTheme";
import { copyTextToClipboard } from "./commandPaletteLogic";
import { UiIcon, UiIconButton } from "./icons";
import { connectionMeta, describeError, formatHostPort } from "./logic";
import { UiButton } from "./primitives";
import { SettingsGroup } from "./SettingsPrimitives";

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

export function formatServerInviteJson(
  invite: CreateInviteResponse,
  server?: Pick<SavedEnvironment, "host" | "port" | "useTls" | "serverPublicKey">,
): string {
  const payload: Record<string, unknown> = { code: invite.code };
  if (server) {
    payload.host = server.host;
    payload.port = server.port;
    payload.useTls = Boolean(server.useTls);
  }
  const serverPublicKey = invite.serverPublicKey?.trim() || server?.serverPublicKey?.trim();
  if (serverPublicKey) payload.serverPublicKey = serverPublicKey;
  return JSON.stringify(payload);
}

export interface PairedServersCardProps {
  registry: ClientRegistry;
  onOpenPairing?: (prefill?: LinkedPairingPrefill) => void;
}

export function PairedServersCard(props: PairedServersCardProps) {
  const environments = computed(() => props.registry.environments?.() ?? []);

  return (
    <SettingsGroup
      label={`Paired Servers (${environments().length})`}
      description="Manage saved server connections, mint one-click invites, rename, or remove servers."
      action={
        <If when={props.onOpenPairing !== undefined}>
          <UiButton
            variant="primary"
            size="sm"
            label="Pair server"
            leading={<UiIcon name="plus" class="size-3.5 shrink-0 text-current" />}
            onPress={() => props.onOpenPairing?.()}
            testID="settings-open-pairing"
          />
        </If>
      }
    >
      <If
        when={environments().length === 0}
        else={
          <View testID="settings-paired-servers-list">
            <Each of={environments()} key={(saved) => saved.environmentId}>
              {(saved, index) => (
                <PairedServerRow
                  registry={props.registry}
                  saved={saved}
                  showDivider={index() > 0}
                  onRePair={() => {
                    const current = saved();
                    props.onOpenPairing?.({
                      environmentId: current.environmentId,
                      label: current.displayName,
                      host: current.host,
                      port: current.port,
                      useTls: Boolean(current.useTls),
                    });
                  }}
                />
              )}
            </Each>
          </View>
        }
      >
        <Empty class="gap-1.5 border-0 py-6 px-6">
          <EmptyHeader class="gap-1">
            <EmptyMedia variant="icon" class="mb-0">
              <UiIcon name="cloud" class="size-5 shrink-0 tint-muted-foreground" />
            </EmptyMedia>
            <EmptyTitle title="No servers paired yet" />
            <EmptyDescription description="Click Pair server to connect with an invite payload or manual IP." />
          </EmptyHeader>
        </Empty>
      </If>
    </SettingsGroup>
  );
}

interface PairedServerRowProps {
  registry: ClientRegistry;
  saved: Accessor<SavedEnvironment>;
  showDivider: boolean;
  onRePair: () => void;
}

function PairedServerRow(props: PairedServerRowProps) {
  const busy = signal(false);
  const confirmingForget = signal(false);
  const editing = signal(false);
  const draftName = signal("");
  const renaming = signal(false);
  const inviting = signal(false);
  const inviteCopied = signal(false);
  const rowError = signal<string | null>(null);
  let inviteCopiedTimer: ReturnType<typeof setTimeout> | null = null;

  cleanup(() => {
    if (inviteCopiedTimer !== null) {
      clearTimeout(inviteCopiedTimer);
      inviteCopiedTimer = null;
    }
  });

  const store = computed(() => {
    const envId: EnvironmentId = props.saved().environmentId;
    return (
      props.registry.getStore?.(envId) ??
      props.registry.getConnection?.(envId)?.store ??
      null
    );
  });
  const connectionState = computed(
    () => store()?.connectionState() ?? "disconnected",
  );
  const isConnected = computed(() => connectionState() === "connected");
  const lastError = computed(() => store()?.lastError() ?? null);
  const isActive = computed(
    () => props.registry.activeEnvironmentId?.() === props.saved().environmentId,
  );
  const meta = computed(() => connectionMeta(connectionState()));

  const useEnvironment = () => {
    props.registry.selectEnvironment(props.saved().environmentId);
  };

  const reconnect = () => {
    rowError.set(null);
    props.registry.retryEnvironment(props.saved().environmentId);
  };

  const createAndCopyInvite = async () => {
    if (inviting() || !isConnected()) return;
    inviting.set(true);
    rowError.set(null);
    try {
      const current = props.saved();
      const invite = await props.registry.createPairingInvite(current.environmentId);
      const payload = formatServerInviteJson(invite, current);
      const ok = await copyTextToClipboard(payload);
      if (ok) {
        if (inviteCopiedTimer !== null) clearTimeout(inviteCopiedTimer);
        inviteCopied.set(true);
        toast.success("Invite JSON copied");
        inviteCopiedTimer = setTimeout(() => {
          inviteCopiedTimer = null;
          inviteCopied.set(false);
        }, 2000);
      } else {
        rowError.set("Failed to copy invite JSON to clipboard.");
        toast.error("Failed to copy invite JSON");
      }
    } catch (inviteErr) {
      const message = describeError(inviteErr);
      rowError.set(message);
      toast.error("Failed to create invite", { description: message });
    } finally {
      inviting.set(false);
    }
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
      class="gap-1.5 px-6 py-3.5"
      classList={{ "border-t border-border/60": props.showDivider }}
    >
      <View class="flex-row flex-wrap items-center gap-2.5">
        <View
          style={statusMarkStyle(activeThemeStyle(), 8)}
          class={`size-2 shrink-0 rounded-full ${statusDotClass(meta().tone)}`}
        />
        <View class="flex-1 min-w-[160px] gap-0.5">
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
          <View class="flex-row flex-wrap items-center gap-1 shrink-0">
            <If when={!confirmingForget()}>
              <If when={!isActive()}>
                <UiButton
                  size="xs"
                  variant="ghost"
                  label="Switch"
                  onPress={useEnvironment}
                  testID={`pairing-env-switch-${props.saved().environmentId}`}
                />
              </If>
              <If when={isConnected()}>
                <UiButton
                  size="xs"
                  variant="secondary"
                  label={
                    inviting()
                      ? "Inviting…"
                      : inviteCopied()
                        ? "Copied"
                        : "Invite"
                  }
                  disabled={inviting() || busy()}
                  leading={
                    inviteCopied() ? (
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
                  onPress={() => void createAndCopyInvite()}
                  testID={`pairing-env-invite-${props.saved().environmentId}`}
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
                  testID={`pairing-env-repair-${props.saved().environmentId}`}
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
