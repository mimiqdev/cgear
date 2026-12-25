import type { EnvironmentId, ProjectShell, ThreadShell } from "../contracts";
import type { ConnectionState } from "../runtime";
import { buildSameTitleProjectMap } from "./AddProjectDialog";
import { formatHostPort, type ThreadTreeRow } from "./logic";
import {
  buildGroupedThreadRows,
  buildSidebarThreadRows,
  makeSidebarProjectEntry,
  projectIdentityKey,
  safeDomToken,
  sortSidebarProjectEntries,
  threadIdentityKey,
  type SidebarOrganizationPreferences,
  type SidebarProjectEntry,
  type SidebarProjectGroup,
  type SidebarProjectGroupingMode,
  type SidebarProjectSortOrder,
  type SidebarThreadFilter,
} from "./sidebarOrganization";
import type { SidebarVisibleThreadEntry } from "./sidebarSelection";
import {
  SETTLED_SHELF_PAGE_SIZE,
  type SidebarThreadSectionPartition,
  type UnifiedThreadEntry,
} from "./sidebarThreadSections";

export interface SidebarListEnvironmentInput {
  readonly environmentId: EnvironmentId;
  readonly displayName: string;
  readonly hostPort: string;
  readonly connectionState: ConnectionState;
  readonly shellHydrated?: boolean;
  readonly isActiveEnvironment: boolean;
  readonly projects: readonly ProjectShell[];
}

export interface SidebarGroupMemberChip {
  readonly member: SidebarProjectEntry;
  readonly label: string;
  readonly domId: string;
}

export type SidebarListRow =
  | {
      readonly kind: "empty_no_server";
      readonly key: "empty:no-server";
    }
  | {
      readonly kind: "empty_projects";
      readonly key: "empty:projects";
      readonly environments: readonly {
        readonly environmentId: EnvironmentId;
        readonly displayName: string;
        readonly connectionState: ConnectionState;
        readonly hostPort: string;
      }[];
      readonly canAddProject: boolean;
      readonly loading?: boolean;
    }
  | {
      readonly kind: "section_header";
      readonly key: string;
      readonly label: string;
      readonly icon: "pin" | null;
      readonly testID: string;
      readonly topPadding: boolean;
    }
  | {
      readonly kind: "empty_state";
      readonly key: string;
      readonly variant:
        | "active"
        | "search"
        | "filtered"
        | "grouped_no_projects"
        | "grouped_no_matches"
        | "env_no_projects"
        | "env_no_matches"
        | "project_empty";
      readonly title: string;
      readonly description?: string;
      readonly testID?: string;
      readonly environmentId?: EnvironmentId;
      readonly showSingleEnvAddProject?: boolean;
    }
  | {
      readonly kind: "collapsible_section_header";
      readonly key: string;
      readonly section: "snoozed" | "settled" | "archived" | "bottom_snoozed";
      readonly label: string;
      readonly count: number;
      readonly expanded: boolean;
      readonly accessibilityLabel: string;
      readonly headerTestID: string;
      readonly countTestID: string;
      readonly topBorder: boolean;
    }
  | {
      readonly kind: "settled_show_more";
      readonly key: "settled:show-more";
      readonly remainingCount: number;
      readonly nextBatchCount: number;
    }
  | {
      readonly kind: "unified_thread";
      readonly key: string;
      readonly entry: UnifiedThreadEntry;
      readonly showProjectBadge: boolean;
      readonly showEnvironmentLabel: boolean;
    }
  | {
      readonly kind: "environment_header";
      readonly key: string;
      readonly environmentId: EnvironmentId;
      readonly displayName: string;
      readonly hostPort: string;
      readonly connectionState: ConnectionState;
      readonly isActiveEnvironment: boolean;
    }
  | {
      readonly kind: "project_header";
      readonly key: string;
      readonly environmentId: EnvironmentId;
      readonly environmentName: string;
      readonly project: ProjectShell;
      readonly pathHint: string | null;
      readonly collapsed: boolean;
      readonly rowCount: number;
      readonly threadCount: number;
      readonly projectSortOrder: SidebarProjectSortOrder;
      readonly groupingOverride: SidebarProjectGroupingMode | undefined;
      readonly canMoveUp: boolean;
      readonly canMoveDown: boolean;
      readonly visibleKeyRows: readonly (readonly string[])[];
      readonly index: number;
    }
  | {
      readonly kind: "group_header";
      readonly key: string;
      readonly group: SidebarProjectGroup;
      readonly collapsed: boolean;
      readonly rowCount: number;
      readonly totalThreadCount: number;
      readonly singleEnvBadge: string | null;
      readonly projectSortOrder: SidebarProjectSortOrder;
      readonly canMoveUp: boolean;
      readonly canMoveDown: boolean;
      readonly visibleKeyRows: readonly (readonly string[])[];
      readonly index: number;
    }
  | {
      readonly kind: "group_member_chips";
      readonly key: string;
      readonly group: SidebarProjectGroup;
      readonly chips: readonly SidebarGroupMemberChip[];
    }
  | {
      readonly kind: "tree_thread";
      readonly key: string;
      readonly environmentId: EnvironmentId;
      readonly environmentName: string;
      readonly environmentLabel?: string;
      readonly scopeKey: string;
      readonly row: ThreadTreeRow;
      readonly runningSubagentCount: number;
    }
  | {
      readonly kind: "snoozed_shelf_thread";
      readonly key: string;
      readonly entry: SidebarVisibleThreadEntry;
      readonly showEnvironmentLabel: boolean;
    };

export interface BuildSidebarListRowsInput {
  readonly environments: readonly SidebarListEnvironmentInput[];
  readonly visibleEnvironments: readonly SidebarListEnvironmentInput[];
  readonly allProjectCount: number;
  readonly isUnifiedMode: boolean;
  readonly orgPrefs: SidebarOrganizationPreferences;
  readonly searchQuery: string;
  readonly threadFilter: SidebarThreadFilter;
  readonly scopedProject: {
    readonly environmentId: EnvironmentId;
    readonly projectId: string;
  } | null;
  readonly showProjectBadge: boolean;
  readonly hasNewThreadTarget: boolean;
  readonly defaultEnvId: EnvironmentId | null;
  readonly unifiedSections: SidebarThreadSectionPartition;
  readonly unifiedSnoozedExpanded: boolean;
  readonly unifiedSettledExpanded: boolean;
  readonly unifiedArchivedExpanded?: boolean;
  readonly visibleProjectGroups: readonly SidebarProjectGroup[];
  readonly visibleGroupKeyRows: readonly (readonly string[])[];
  readonly threadsByEnv: ReadonlyMap<EnvironmentId, readonly ThreadShell[]>;
  readonly collapsedProjects: Readonly<Record<string, boolean>>;
  readonly snoozedKeys: ReadonlySet<string>;
  readonly showBottomSnoozedShelf: boolean;
  readonly bottomSnoozedExpanded: boolean;
  readonly snoozedShelfEntries: readonly SidebarVisibleThreadEntry[];
}

function emptyTextForProjectFilter(filter: SidebarThreadFilter, hasTopLevelThreads: boolean): string {
  if (!hasTopLevelThreads) return "No threads yet.";
  if (filter === "running") return "No running threads.";
  if (filter === "pinned") return "No pinned threads.";
  if (filter === "settled") return "No settled threads.";
  if (filter === "snoozed") return "No snoozed threads on this device.";
  if (filter === "archived") return "No archived threads.";
  return "No threads yet.";
}

function buildGroupMemberChips(group: SidebarProjectGroup): SidebarGroupMemberChip[] {
  if (group.members.length <= 1) return [];
  const envCounts = new Map<EnvironmentId, number>();
  for (const member of group.members) {
    envCounts.set(member.environmentId, (envCounts.get(member.environmentId) ?? 0) + 1);
  }
  return group.members.map((member) => {
    const dupInEnv = (envCounts.get(member.environmentId) ?? 0) > 1;
    const label = dupInEnv
      ? `${member.environmentName} #${member.project.id.slice(0, 6)}`
      : member.environmentName;
    return {
      member,
      label,
      domId: safeDomToken(member.identityKey),
    };
  });
}

export function buildSidebarListRows(input: BuildSidebarListRowsInput): SidebarListRow[] {
  const rows: SidebarListRow[] = [];
  const searching = input.searchQuery.trim() !== "";
  const isSingleEnv = input.environments.length === 1;
  const showEnvLabel = input.environments.length > 1;

  if (input.environments.length === 0) {
    rows.push({ kind: "empty_no_server", key: "empty:no-server" });
    return rows;
  }

  if (input.isUnifiedMode) {
    if (input.allProjectCount === 0) {
      const loading = input.environments.some(
        (env) => env.shellHydrated === false,
      );
      rows.push({
        kind: "empty_projects",
        key: "empty:projects",
        environments: input.environments.map((env) => ({
          environmentId: env.environmentId,
          displayName: env.displayName,
          connectionState: env.connectionState,
          hostPort: env.hostPort,
        })),
        canAddProject: !loading && input.defaultEnvId !== null,
        loading,
      });
      return rows;
    }

    if (input.threadFilter === "all") {
      const { pinned, active, snoozed, settled, visibleSettled, remainingSettledCount, archived } =
        input.unifiedSections;

      if (pinned.length > 0) {
        rows.push({
          kind: "section_header",
          key: "sec:pinned",
          label: "Pinned",
          icon: "pin",
          testID: "sidebar-pinned-section",
          topPadding: false,
        });
        for (const entry of pinned) {
          rows.push({
            kind: "unified_thread",
            key: `u:${entry.key}`,
            entry,
            showProjectBadge: input.showProjectBadge,
            showEnvironmentLabel: showEnvLabel,
          });
        }
      }

      if (pinned.length > 0 && active.length > 0) {
        rows.push({
          kind: "section_header",
          key: "sec:active",
          label: "Active",
          icon: null,
          testID: "sidebar-active-section",
          topPadding: true,
        });
      }

      if (pinned.length === 0 && active.length === 0 && !searching) {
        rows.push({
          kind: "empty_state",
          key: "empty:active",
          variant: "active",
          title: "No active threads",
          testID: "sidebar-empty-active",
        });
      } else if (
        searching &&
        pinned.length === 0 &&
        active.length === 0 &&
        snoozed.length === 0 &&
        settled.length === 0 &&
        archived.length === 0
      ) {
        rows.push({
          kind: "empty_state",
          key: "empty:search",
          variant: "search",
          title: "No matching threads",
        });
      }

      for (const entry of active) {
        rows.push({
          kind: "unified_thread",
          key: `u:${entry.key}`,
          entry,
          showProjectBadge: input.showProjectBadge,
          showEnvironmentLabel: showEnvLabel,
        });
      }

      if (snoozed.length > 0) {
        rows.push({
          kind: "collapsible_section_header",
          key: "sec:snoozed",
          section: "snoozed",
          label: "Snoozed",
          count: snoozed.length,
          expanded: input.unifiedSnoozedExpanded,
          accessibilityLabel: input.unifiedSnoozedExpanded
            ? `Collapse snoozed threads (${snoozed.length})`
            : `Expand snoozed threads (${snoozed.length})`,
          headerTestID: "sidebar-snoozed-header",
          countTestID: "sidebar-snoozed-count",
          topBorder: false,
        });
        if (input.unifiedSnoozedExpanded) {
          for (const entry of snoozed) {
            rows.push({
              kind: "unified_thread",
              key: `u:${entry.key}`,
              entry,
              showProjectBadge: input.showProjectBadge,
              showEnvironmentLabel: showEnvLabel,
            });
          }
        }
      }

      if (settled.length > 0) {
        rows.push({
          kind: "collapsible_section_header",
          key: "sec:settled",
          section: "settled",
          label: "Settled",
          count: settled.length,
          expanded: input.unifiedSettledExpanded,
          accessibilityLabel: input.unifiedSettledExpanded
            ? `Collapse settled threads (${settled.length})`
            : `Expand settled threads (${settled.length})`,
          headerTestID: "sidebar-settled-header",
          countTestID: "sidebar-settled-count",
          topBorder: false,
        });
        if (input.unifiedSettledExpanded) {
          for (const entry of visibleSettled) {
            rows.push({
              kind: "unified_thread",
              key: `u:${entry.key}`,
              entry,
              showProjectBadge: input.showProjectBadge,
              showEnvironmentLabel: showEnvLabel,
            });
          }
          if (remainingSettledCount > 0) {
            rows.push({
              kind: "settled_show_more",
              key: "settled:show-more",
              remainingCount: remainingSettledCount,
              nextBatchCount: Math.min(remainingSettledCount, SETTLED_SHELF_PAGE_SIZE),
            });
          }
        }
      }

      if (archived.length > 0) {
        const archivedExpanded = input.unifiedArchivedExpanded === true;
        rows.push({
          kind: "collapsible_section_header",
          key: "sec:archived",
          section: "archived",
          label: "Archived",
          count: archived.length,
          expanded: archivedExpanded,
          accessibilityLabel: archivedExpanded
            ? `Collapse archived threads (${archived.length})`
            : `Expand archived threads (${archived.length})`,
          headerTestID: "sidebar-archived-header",
          countTestID: "sidebar-archived-count",
          topBorder: false,
        });
        if (archivedExpanded) {
          for (const entry of archived) {
            rows.push({
              kind: "unified_thread",
              key: `u:${entry.key}`,
              entry,
              showProjectBadge: input.showProjectBadge,
              showEnvironmentLabel: showEnvLabel,
            });
          }
        }
      }
      return rows;
    }

    // Unified filtered view
    if (input.unifiedSections.filtered.length === 0) {
      rows.push({
        kind: "empty_state",
        key: "empty:filtered",
        variant: "filtered",
        title: "No matching threads.",
        testID: "sidebar-filtered-section",
      });
    } else {
      for (const entry of input.unifiedSections.filtered) {
        rows.push({
          kind: "unified_thread",
          key: `u:${entry.key}`,
          entry,
          showProjectBadge: input.showProjectBadge,
          showEnvironmentLabel: showEnvLabel,
        });
      }
    }
    return rows;
  }

  // By-project modes (separate or grouped)
  if (input.orgPrefs.projectGroupingMode === "separate") {
    for (const env of input.visibleEnvironments) {
      const showMachineHeader = !isSingleEnv || env.projects.length === 0;
      if (showMachineHeader) {
        rows.push({
          kind: "environment_header",
          key: `env:${env.environmentId}`,
          environmentId: env.environmentId,
          displayName: env.displayName,
          hostPort: env.hostPort,
          connectionState: env.connectionState,
          isActiveEnvironment: env.isActiveEnvironment,
        });
      }

      if (env.projects.length === 0) {
        const loading = env.connectionState === "connected" && env.shellHydrated === false;
        rows.push({
          kind: "empty_state",
          key: `empty:env:${env.environmentId}`,
          variant: "env_no_projects",
          title:
            loading
              ? "Loading workspace…"
              : env.connectionState === "connected"
                ? "No projects yet"
                : "Waiting for server…",
          description:
            loading
              ? "Syncing projects and threads from this server…"
              : env.connectionState === "connected"
                ? "Add a workspace directory to start a thread."
                : "Projects load once this environment connects.",
          environmentId: env.environmentId,
          showSingleEnvAddProject: isSingleEnv && env.connectionState === "connected" && !loading,
        });
        continue;
      }

      const envThreads = input.threadsByEnv.get(env.environmentId) ?? [];
      const sameTitleHints = buildSameTitleProjectMap(env.projects);
      const scopedId =
        input.scopedProject?.environmentId === env.environmentId
          ? input.scopedProject.projectId
          : null;
      const base =
        scopedId !== null
          ? env.projects.filter((project) => project.id === scopedId)
          : env.projects;

      const filtered = !searching
        ? base
        : base.filter(
            (project) =>
              buildSidebarThreadRows(
                envThreads.filter((thread) => thread.projectId === project.id),
                input.searchQuery,
                input.threadFilter,
                project.title,
                (thread) =>
                  input.snoozedKeys.has(threadIdentityKey(env.environmentId, thread.id)),
              ).length > 0,
          );

      const wrapped = filtered.map((project) =>
        makeSidebarProjectEntry(
          env.environmentId,
          env.displayName,
          env.connectionState,
          project,
        ),
      );
      const visibleProjects = sortSidebarProjectEntries(
        wrapped,
        input.threadsByEnv,
        input.orgPrefs.projectSortOrder,
        input.orgPrefs.manualProjectOrder,
      ).map((item) => item.project);

      if (searching && visibleProjects.length === 0) {
        rows.push({
          kind: "empty_state",
          key: `empty:env-search:${env.environmentId}`,
          variant: "env_no_matches",
          title: "No matching threads.",
        });
        continue;
      }

      const visibleKeyRows = visibleProjects.map((project) => [
        projectIdentityKey(env.environmentId, project.id),
      ]);

      for (let index = 0; index < visibleProjects.length; index += 1) {
        const project = visibleProjects[index]!;
        const projKey = projectIdentityKey(env.environmentId, project.id);
        const projectThreads = envThreads.filter((thread) => thread.projectId === project.id);
        const threadRows = buildSidebarThreadRows(
          projectThreads,
          input.searchQuery,
          input.threadFilter,
          project.title,
          (thread) => input.snoozedKeys.has(threadIdentityKey(env.environmentId, thread.id)),
        );
        const collapsed =
          !searching &&
          input.collapsedProjects[`${env.environmentId}:${project.id}`] === true;

        rows.push({
          kind: "project_header",
          key: `proj:${projKey}`,
          environmentId: env.environmentId,
          environmentName: env.displayName,
          project,
          pathHint: sameTitleHints.get(project.id) ?? null,
          collapsed,
          rowCount: threadRows.length,
          threadCount: projectThreads.length,
          projectSortOrder: input.orgPrefs.projectSortOrder,
          groupingOverride: input.orgPrefs.projectGroupingOverrides[projKey],
          canMoveUp: index > 0,
          canMoveDown: index < visibleProjects.length - 1,
          visibleKeyRows,
          index,
        });

        if (collapsed) continue;

        if (threadRows.length === 0) {
          const hasTopLevel = projectThreads.some(
            (thread) => thread.lineage.relationshipToParent !== "subagent",
          );
          rows.push({
            kind: "empty_state",
            key: `empty:proj:${projKey}`,
            variant: "project_empty",
            title: emptyTextForProjectFilter(input.threadFilter, hasTopLevel),
          });
          continue;
        }

        const runningSubagentsByParent = new Map<string, number>();
        for (const thread of projectThreads) {
          const parentId = thread.lineage.parentThreadId;
          if (
            parentId !== null &&
            thread.lineage.relationshipToParent === "subagent" &&
            thread.status === "running"
          ) {
            runningSubagentsByParent.set(
              parentId,
              (runningSubagentsByParent.get(parentId) ?? 0) + 1,
            );
          }
        }

        for (const row of threadRows) {
          rows.push({
            kind: "tree_thread",
            key: `t:${projKey}:${row.thread.id}`,
            environmentId: env.environmentId,
            environmentName: env.displayName,
            scopeKey: projKey,
            row,
            runningSubagentCount: runningSubagentsByParent.get(row.thread.id) ?? 0,
          });
        }
      }
    }
  } else {
    // Grouped projects mode
    if (input.allProjectCount === 0) {
      const loading = input.environments.some((env) => env.shellHydrated === false);
      rows.push({
        kind: "empty_state",
        key: "empty:grouped-no-projects",
        variant: "grouped_no_projects",
        title: loading ? "Loading workspace…" : "No projects yet",
        description: loading
          ? "Syncing projects and threads from connected servers…"
          : "Add a workspace directory to start a thread.",
      });
    } else if (searching && input.visibleProjectGroups.length === 0) {
      rows.push({
        kind: "empty_state",
        key: "empty:grouped-no-matches",
        variant: "grouped_no_matches",
        title: "No matching threads.",
      });
    } else {
      for (let index = 0; index < input.visibleProjectGroups.length; index += 1) {
        const group = input.visibleProjectGroups[index]!;
        const groupRows = buildGroupedThreadRows(
          group.members,
          input.threadsByEnv,
          input.searchQuery,
          input.threadFilter,
          group.displayName,
          input.snoozedKeys,
        );
        const runningSubagentsByThreadKey = new Map<string, number>();
        let totalThreadCount = 0;
        for (const member of group.members) {
          const threads = input.threadsByEnv.get(member.environmentId) ?? [];
          for (const thread of threads) {
            if (thread.projectId !== member.project.id) continue;
            totalThreadCount += 1;
            const parentId = thread.lineage.parentThreadId;
            if (
              parentId !== null &&
              thread.lineage.relationshipToParent === "subagent" &&
              thread.status === "running"
            ) {
              const parentKey = threadIdentityKey(member.environmentId, parentId);
              runningSubagentsByThreadKey.set(
                parentKey,
                (runningSubagentsByThreadKey.get(parentKey) ?? 0) + 1,
              );
            }
          }
        }
        const collapsed =
          !searching && input.orgPrefs.collapsedGroups[group.groupKey] === true;
        const singleEnvBadge =
          showEnvLabel && group.members.length === 1
            ? group.representative.environmentName
            : null;

        rows.push({
          kind: "group_header",
          key: `grp:${group.groupKey}`,
          group,
          collapsed,
          rowCount: groupRows.length,
          totalThreadCount,
          singleEnvBadge,
          projectSortOrder: input.orgPrefs.projectSortOrder,
          canMoveUp: index > 0,
          canMoveDown: index < input.visibleProjectGroups.length - 1,
          visibleKeyRows: input.visibleGroupKeyRows,
          index,
        });

        if (collapsed) continue;

        const chips = buildGroupMemberChips(group);
        if (chips.length > 1) {
          rows.push({
            kind: "group_member_chips",
            key: `grp-chips:${group.groupKey}`,
            group,
            chips,
          });
        }

        if (groupRows.length === 0) {
          rows.push({
            kind: "empty_state",
            key: `empty:grp:${group.groupKey}`,
            variant: "project_empty",
            title: emptyTextForProjectFilter(input.threadFilter, true),
          });
          continue;
        }

        for (const row of groupRows) {
          rows.push({
            kind: "tree_thread",
            key: `t:${group.groupKey}:${row.threadKey}`,
            environmentId: row.environmentId,
            environmentName: row.environmentName,
            environmentLabel: group.spansEnvironments ? row.environmentName : undefined,
            scopeKey: group.groupKey,
            row,
            runningSubagentCount: runningSubagentsByThreadKey.get(row.threadKey) ?? 0,
          });
        }
      }
    }
  }

  if (input.showBottomSnoozedShelf && input.snoozedShelfEntries.length > 0) {
    rows.push({
      kind: "collapsible_section_header",
      key: "sec:bottom-snoozed",
      section: "bottom_snoozed",
      label: "Snoozed",
      count: input.snoozedShelfEntries.length,
      expanded: input.bottomSnoozedExpanded,
      accessibilityLabel: input.bottomSnoozedExpanded
        ? `Collapse snoozed threads on this device (${input.snoozedShelfEntries.length})`
        : `Expand snoozed threads on this device (${input.snoozedShelfEntries.length})`,
      headerTestID: "sidebar-snoozed-header",
      countTestID: "sidebar-snoozed-count",
      topBorder: true,
    });
    if (input.bottomSnoozedExpanded) {
      for (const entry of input.snoozedShelfEntries) {
        rows.push({
          kind: "snoozed_shelf_thread",
          key: `sn:${entry.key}`,
          entry,
          showEnvironmentLabel: showEnvLabel,
        });
      }
    }
  }

  return rows;
}

export function formatEnvironmentHostPort(saved: { host: string; port: number }): string {
  return formatHostPort(saved as Parameters<typeof formatHostPort>[0]);
}
