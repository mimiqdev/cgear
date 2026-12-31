import type { ViewRef } from "nsh";
import { View } from "nsh";

import type { EnvironmentId } from "../../contracts";
import type { ClientRegistry } from "../../runtime";
import { HostResourcesCard } from "../HostResourcesCard";
import { TargetAnchor } from "../SettingsPrimitives";
import { StorageSettingsPanel } from "../StorageSettingsPanel";
import type { SettingsTargetId } from "../settingsSearch";
import type { StorageScope } from "../storageSettingsLogic";

export interface StorageResourcesSectionProps {
  registry: ClientRegistry;
  environmentId: EnvironmentId | null;
  hostEnvironmentId: EnvironmentId | null;
  open: boolean;
  scope: StorageScope;
  onScopeChange: (scope: StorageScope) => void;
  highlightedTargetId: SettingsTargetId | null;
  onTargetRef: (id: SettingsTargetId, el: ViewRef | null) => void;
}

export function StorageResourcesSection(props: StorageResourcesSectionProps) {
  return (
    <View class="gap-5" testID="settings-section-storage">
      <TargetAnchor
        id="storage-overview"
        highlighted={props.highlightedTargetId === "storage-overview"}
        onTargetRef={props.onTargetRef}
      >
        <StorageSettingsPanel
          registry={props.registry}
          environmentId={props.environmentId}
          open={props.open}
          scope={props.scope}
          onScopeChange={props.onScopeChange}
        />
      </TargetAnchor>

      <TargetAnchor
        id="host-resources"
        highlighted={props.highlightedTargetId === "host-resources"}
        onTargetRef={props.onTargetRef}
      >
        <HostResourcesCard
          registry={props.registry}
          environmentId={props.environmentId ?? props.hostEnvironmentId}
          open={props.open}
        />
      </TargetAnchor>
    </View>
  );
}
