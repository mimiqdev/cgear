import type { ViewRef } from "nsh";
import { View } from "nsh";

import type { EnvironmentId } from "../../contracts";
import type { ClientRegistry } from "../../runtime";
import { ConnectionDiagnostics } from "../ConnectionDiagnostics";
import { SettingsSectionHeading, TargetAnchor } from "../SettingsPrimitives";
import type { SettingsTargetId } from "../settingsSearch";

export interface DiagnosticsSectionProps {
  registry: ClientRegistry;
  environmentId: EnvironmentId | null;
  highlightedTargetId: SettingsTargetId | null;
  onTargetRef: (id: SettingsTargetId, el: ViewRef | null) => void;
  onOpenPairing?: () => void;
}

export function DiagnosticsSection(props: DiagnosticsSectionProps) {
  return (
    <View class="gap-5" testID="settings-section-diagnostics">
      <SettingsSectionHeading
        title="Diagnostics"
        description="Inspect connection status, protocol version, session validity, and copy a redacted report."
      />

      <TargetAnchor
        id="server-diagnostics"
        highlighted={props.highlightedTargetId === "server-diagnostics"}
        onTargetRef={props.onTargetRef}
      >
        <ConnectionDiagnostics
          registry={props.registry}
          environmentId={props.environmentId}
          onOpenPairing={props.onOpenPairing}
        />
      </TargetAnchor>
    </View>
  );
}
