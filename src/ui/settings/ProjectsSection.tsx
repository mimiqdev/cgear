import type { ViewRef } from "nsh";

import type { EnvironmentId, ProjectId } from "../../contracts";
import type { ClientRegistry } from "../../runtime";
import { ProjectProfilePanel } from "../ProjectProfilePanel";
import { TargetAnchor } from "../SettingsPrimitives";
import type { SettingsTargetId } from "../settingsSearch";

export interface ProjectsSectionProps {
  registry: ClientRegistry;
  open: boolean;
  openGeneration: number;
  environmentId: EnvironmentId | null;
  environmentName: string;
  scopedProjectId: ProjectId | null;
  highlightedTargetId: SettingsTargetId | null;
  onTargetRef: (id: SettingsTargetId, el: ViewRef | null) => void;
  onSelectProjectScope: (projectId: ProjectId | null) => void;
  onOpenAddProject?: () => void;
  onCloseSettings: () => void;
  onFlashSavedPill: (envId: EnvironmentId) => void;
  onOpenPairing?: () => void;
  onDirtyEscapeGuardChange: (active: boolean) => void;
  registerEscapeRevert: (fn: (() => boolean) | null) => void;
}

export function ProjectsSection(props: ProjectsSectionProps) {
  return (
    <TargetAnchor
      id="projects-list"
      highlighted={props.highlightedTargetId === "projects-list"}
      onTargetRef={props.onTargetRef}
    >
      <ProjectProfilePanel
        registry={props.registry}
        open={props.open}
        openGeneration={props.openGeneration}
        environmentId={props.environmentId}
        environmentName={props.environmentName}
        scopedProjectId={props.scopedProjectId}
        onSelectProjectScope={props.onSelectProjectScope}
        onOpenAddProject={props.onOpenAddProject}
        onCloseDialog={props.onCloseSettings}
        onFlashSavedPill={props.onFlashSavedPill}
        onOpenPairing={props.onOpenPairing}
        onDirtyEscapeGuardChange={props.onDirtyEscapeGuardChange}
        registerEscapeRevert={props.registerEscapeRevert}
      />
    </TargetAnchor>
  );
}
