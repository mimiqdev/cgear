import type { ViewRef } from "nsh";
import { View } from "nsh";

import type { ClientRegistry } from "../../runtime";
import type { LinkedPairingPrefill } from "../../runtime/linkedEnvironmentConnect";
import { PairedServersCard } from "../PairedServersCard";
import { SettingsSectionHeading, TargetAnchor } from "../SettingsPrimitives";
import type { SettingsTargetId } from "../settingsSearch";

export interface PairedServersSectionProps {
  registry: ClientRegistry;
  highlightedTargetId: SettingsTargetId | null;
  onTargetRef: (id: SettingsTargetId, el: ViewRef | null) => void;
  onOpenPairing?: (prefill?: LinkedPairingPrefill) => void;
}

export function PairedServersSection(props: PairedServersSectionProps) {
  return (
    <View class="gap-5" testID="settings-section-paired-servers">
      <SettingsSectionHeading
        title="Paired Servers"
        description="Manage servers paired with this client. Add a new pairing, reconnect, rename, or remove saved connections."
      />

      <TargetAnchor
        id="paired-servers"
        highlighted={props.highlightedTargetId === "paired-servers"}
        onTargetRef={props.onTargetRef}
      >
        <PairedServersCard
          registry={props.registry}
          onOpenPairing={props.onOpenPairing}
        />
      </TargetAnchor>
    </View>
  );
}
