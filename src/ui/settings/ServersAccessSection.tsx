import type { ViewRef } from "nsh";
import { View } from "nsh";

import type {
  AdvertisedEndpoint,
  AuthorizedSessionInfo,
  EnvironmentId,
} from "../../contracts";
import type { ClientRegistry } from "../../runtime";
import type { LinkedPairingPrefill } from "../../runtime/linkedEnvironmentConnect";
import { EnvironmentsSessionsSection } from "../EnvironmentsSessionsSection";
import type { SettingsTargetId } from "../settingsSearch";

export interface ServersAccessSectionProps {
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

export function ServersAccessSection(props: ServersAccessSectionProps) {
  return (
    <View class="gap-5" testID="settings-section-access">
      <EnvironmentsSessionsSection
        registry={props.registry}
        activeEnvironmentId={props.activeEnvironmentId}
        currentSessionId={props.currentSessionId}
        open={props.open}
        endpoints={props.endpoints}
        endpointsLoading={props.endpointsLoading}
        endpointsError={props.endpointsError}
        onRefreshEndpoints={props.onRefreshEndpoints}
        sessions={props.sessions}
        sessionsLoading={props.sessionsLoading}
        sessionsError={props.sessionsError}
        onRefreshSessions={props.onRefreshSessions}
        onSessionsChange={props.onSessionsChange}
        allowPeerClientPairing={props.allowPeerClientPairing}
        allowPeerClientPairingMixed={props.allowPeerClientPairingMixed}
        onToggleAllowPeerClientPairing={props.onToggleAllowPeerClientPairing}
        showScopeBadge={props.showScopeBadge}
        highlightedTargetId={props.highlightedTargetId}
        onTargetRef={props.onTargetRef}
        onControlRef={props.onControlRef}
        onOpenPairing={props.onOpenPairing}
      />
    </View>
  );
}
