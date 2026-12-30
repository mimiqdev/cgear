// Upstream reference: /tmp/t3code@739704f1
// (apps/web/src/components/pullRequest/PullRequestChecksPopover.tsx & PullRequestSummaryTab.tsx)
import { computed, Scroll, signal, Text, View } from "nsh";
import { Button as BaseButton } from "nsh/base";
import {
  Button,
  Popover,
  PopoverContent,
  Separator,
  Spinner,
} from "nsh-shadcn";

import type { CiCheckStatus, PullRequestCheck, PullRequestInfo } from "../contracts";
import { UiIcon, UiIconButton, type IconName, HoverView } from "./icons";
import { UiErrorBanner, UiTooltip } from "./primitives";
import { groupPullRequestChecks } from "./pullRequestTimeline";

export function prCheckStatusVisual(status: CiCheckStatus): {
  icon: IconName;
  iconTintClass: string;
  textClass: string;
} {
  switch (status) {
    case "passing":
      return {
        icon: "checkCircle",
        iconTintClass: "tint-emerald-600 dark:tint-emerald-400",
        textClass: "text-emerald-700 dark:text-emerald-300",
      };
    case "failing":
      return {
        icon: "xCircle",
        iconTintClass: "tint-rose-600 dark:tint-rose-400",
        textClass: "text-rose-700 dark:text-rose-300",
      };
    case "pending":
      return {
        icon: "clock",
        iconTintClass: "tint-amber-600 dark:tint-amber-400",
        textClass: "text-amber-700 dark:text-amber-300",
      };
    case "neutral":
    case "none":
      return {
        icon: "clock",
        iconTintClass: "tint-muted-foreground",
        textClass: "text-muted-foreground",
      };
  }
}

export function formatCheckStatusLabel(check: PullRequestCheck): string {
  if (check.conclusion && check.conclusion.trim() !== "") return check.conclusion;
  switch (check.status) {
    case "passing":
      return "passed";
    case "failing":
      return "failed";
    case "pending":
      return "running";
    case "neutral":
      return "neutral";
    case "none":
      return "none";
  }
}

export function formatChecksSummaryLine(pr: PullRequestInfo): string {
  if (pr.checksFailed > 0) return `${pr.checksFailed} failed`;
  if (pr.checksPending > 0) return `${pr.checksPending} running`;
  if (pr.checksPassed > 0) return `${pr.checksPassed} passed`;
  if (pr.checks.length > 0) return `${pr.checks.length} checks`;
  return "No checks";
}

export interface PullRequestChecksPopoverProps {
  pr: PullRequestInfo;
  onOpenExternal: (url: string) => void;
  onViewChecksSection?: () => void;
}

export function PullRequestChecksPopover(props: PullRequestChecksPopoverProps) {
  const open = signal(false);
  const showAll = signal(false);

  const visual = computed(() => prCheckStatusVisual(props.pr.ciStatus));
  const summaryLabel = computed(() => formatChecksSummaryLine(props.pr));
  const grouped = computed(() => groupPullRequestChecks(props.pr.checks));
  const canCollapseCompleted = computed(
    () =>
      grouped().attention.length + grouped().running.length > 0 &&
      grouped().completed.length > 0,
  );
  const visibleChecks = computed(() => {
    const g = grouped();
    if (showAll() || !canCollapseCompleted()) {
      return [...g.attention, ...g.running, ...g.completed];
    }
    return [...g.attention, ...g.running];
  });

  return (
    <Popover
      open={open()}
      side="bottom"
      align="end"
      onOpenChange={({ open: next }) => {
        open.set(next);
        if (!next) showAll.set(false);
      }}
      trigger={
        <HoverView
          role="button"
          focusable
          testID="pr-tab-checks"
          accessibilityLabel={`Checks: ${summaryLabel()}`}
          onPress={() => open.update((v) => !v)}
          class="h-6 shrink-0 flex-row items-center gap-1.5 rounded-md px-2 transition hover:bg-accent/70 active:opacity-80"
        >
          <UiIcon
            name={visual().icon}
            class={`size-3.5 shrink-0 ${visual().iconTintClass}`}
          />
          <Text class={`text-xs font-medium tabular-nums ${visual().textClass}`}>
            {summaryLabel()}
          </Text>
        </HoverView>
      }
    >
      <PopoverContent class="w-80 gap-2 p-3">
        <View class="flex-row items-center justify-between gap-2">
          <Text class="text-xs font-semibold text-foreground">Checks</Text>
          <Text class="text-[11px] text-muted-foreground tabular-nums">
            {`${props.pr.checksPassed} passed · ${props.pr.checksFailed} failed · ${props.pr.checksPending} pending`}
          </Text>
        </View>

        <If when={props.pr.checks.length === 0}>
          <Text class="py-1 text-xs text-muted-foreground">No checks reported.</Text>
        </If>

        <If when={props.pr.checks.length > 0}>
          <Scroll style={{ maxHeight: 240 }} contentClass="gap-1">
            <Each of={visibleChecks()} key={(check) => `${check.name}:${check.runId ?? ""}:${check.detailsUrl ?? ""}`}>
              {(check) => {
                const rowVis = () => prCheckStatusVisual(check().status);
                return (
                  <View class="flex-row items-center gap-2 rounded-md px-1.5 py-1 hover:bg-accent/50">
                    <UiIcon
                      name={rowVis().icon}
                      class={`size-3.5 shrink-0 ${rowVis().iconTintClass}`}
                    />
                    <Text class="min-w-0 flex-1 truncate text-xs text-foreground">
                      {check().name}
                    </Text>
                    <Text class="shrink-0 text-[11px] text-muted-foreground">
                      {formatCheckStatusLabel(check())}
                    </Text>
                    <If when={Boolean(check().detailsUrl)}>
                      <UiIconButton
                        icon="externalLink"
                        size="xs"
                        accessibilityLabel={`Open ${check().name} details`}
                        onPress={() => props.onOpenExternal(check().detailsUrl ?? "")}
                      />
                    </If>
                  </View>
                );
              }}
            </Each>
          </Scroll>
        </If>

        <If when={canCollapseCompleted() || props.onViewChecksSection !== undefined}>
          <Separator class="bg-border/60" />
          <View class="flex-row items-center justify-between gap-2">
            <If when={canCollapseCompleted()}>
              <Button
                size="xs"
                variant="ghost"
                label={
                  showAll()
                    ? "Hide passing checks"
                    : `Show ${grouped().completed.length} passing`
                }
                class="h-6 px-2 text-xs text-muted-foreground"
                onPress={() => showAll.update((v) => !v)}
              />
            </If>
            <If when={props.onViewChecksSection !== undefined}>
              <Button
                size="xs"
                variant="ghost"
                label="View details & logs"
                class="ml-auto h-6 px-2 text-xs"
                onPress={() => {
                  open.set(false);
                  props.onViewChecksSection?.();
                }}
              />
            </If>
          </View>
        </If>
      </PopoverContent>
    </Popover>
  );
}

export interface PullRequestChecksSectionBodyProps {
  pr: PullRequestInfo;
  isForeignLinkedPr: boolean;
  isArchived: boolean;
  ciLogsOpen: () => boolean;
  ciLogsLoading: () => boolean;
  ciLogsOutput: () => string;
  ciLogsSummary: () => string;
  ciLogsError: () => string | null;
  ciRerunBusy: () => boolean;
  onLoadCiLogs: () => void;
  onRerunCi: () => void;
  onOpenExternal: (url: string) => void;
}

export function PullRequestChecksSectionBody(props: PullRequestChecksSectionBodyProps) {
  const sortedChecks = computed(() => {
    const g = groupPullRequestChecks(props.pr.checks);
    return [...g.attention, ...g.running, ...g.completed];
  });

  return (
    <View class="gap-2" testID="pr-checks-section-body">
      <If when={props.pr.checks.length === 0}>
        <Text class="text-xs text-muted-foreground">No checks reported.</Text>
      </If>

      <If when={props.pr.checks.length > 0}>
        <View class="gap-0.5">
          <Each of={sortedChecks()} key={(check) => `${check.name}:${check.runId ?? ""}:${check.detailsUrl ?? ""}`}>
            {(check) => {
              const vis = () => prCheckStatusVisual(check().status);
              return (
                <View class="flex-row items-center gap-2 rounded-md px-2 py-1.5 transition hover:bg-accent/50">
                  <BaseButton
                    disabled={!check().detailsUrl}
                    onPress={() => {
                      if (check().detailsUrl) props.onOpenExternal(check().detailsUrl!);
                    }}
                    accessibilityLabel={
                      check().detailsUrl
                        ? `Open ${check().name} details`
                        : `${check().name}: ${formatCheckStatusLabel(check())}`
                    }
                    class="min-w-0 flex-1 flex-row items-center gap-2 text-left"
                  >
                    <UiIcon
                      name={vis().icon}
                      class={`size-3.5 shrink-0 ${vis().iconTintClass}`}
                    />
                    <Text class="min-w-0 flex-1 truncate text-xs text-foreground">
                      {check().name}
                    </Text>
                    <Text class="shrink-0 text-xs text-muted-foreground">
                      {formatCheckStatusLabel(check())}
                    </Text>
                  </BaseButton>
                  <If when={Boolean(check().detailsUrl)}>
                    <UiTooltip
                      text="Open check details"
                      side="bottom"
                      align="end"
                      trigger={
                        <UiIconButton
                          icon="externalLink"
                          size="xs"
                          accessibilityLabel={`Open ${check().name} details`}
                          onPress={() => props.onOpenExternal(check().detailsUrl ?? "")}
                        />
                      }
                    />
                  </If>
                </View>
              );
            }}
          </Each>
        </View>
      </If>

      <If when={!props.isForeignLinkedPr && props.pr.checks.length > 0}>
        <View class="flex-row flex-wrap items-center gap-1.5 pt-1">
          <Button
            size="xs"
            variant="outline"
            label={
              props.ciLogsLoading()
                ? "Loading…"
                : props.pr.forge === "forgejo"
                  ? "View CI tasks"
                  : "View CI logs"
            }
            disabled={props.ciLogsLoading()}
            testID="pr-view-ci-logs"
            class="h-6 px-2 text-xs"
            onPress={props.onLoadCiLogs}
          >
            <If when={props.ciLogsLoading()}>
              <Spinner class="size-3" accessibilityLabel="Loading CI logs" />
            </If>
          </Button>
          <If when={props.pr.checksFailed > 0 && !props.isArchived}>
            <Button
              size="xs"
              variant="secondary"
              label={props.ciRerunBusy() ? "Rerunning…" : "Rerun failed"}
              disabled={props.ciRerunBusy()}
              testID="pr-rerun-ci"
              class="h-6 px-2 text-xs"
              onPress={props.onRerunCi}
            >
              <If when={props.ciRerunBusy()}>
                <Spinner class="size-3" accessibilityLabel="Rerunning CI" />
              </If>
            </Button>
          </If>
        </View>
      </If>

      <If when={props.ciLogsError() !== null}>
        <UiErrorBanner message={props.ciLogsError()} />
      </If>

      <If when={props.ciLogsOpen() && props.ciLogsOutput() !== ""}>
        <View class="overflow-hidden rounded-lg border border-border/60 bg-muted/25">
          <If when={props.ciLogsSummary() !== ""}>
            <View class="border-b border-border/50 px-2.5 py-1.5">
              <Text class="text-[11px] font-medium text-muted-foreground">
                {props.ciLogsSummary()}
              </Text>
            </View>
          </If>
          <Scroll style={{ maxHeight: 220 }} contentClass="p-2.5">
            <Text class="font-mono text-[11px] leading-relaxed text-foreground select-text">
              {props.ciLogsOutput()}
            </Text>
          </Scroll>
        </View>
      </If>
    </View>
  );
}
