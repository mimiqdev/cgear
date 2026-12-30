import { cleanup, computed, effect, signal, Text, View } from "nsh";
import { Alert, AlertDescription, AlertTitle, Badge, Button } from "nsh-shadcn";

import type { LimitRecoveryState } from "../contracts";
import { describeError } from "./logic";
import { computeUsageLimitRecoveryBannerState } from "./usageLimitRecoveryLogic";
import { UiIcon } from "./icons";

export interface UsageLimitRecoveryBannerProps {
  recovery: LimitRecoveryState;
  onRetryNow: () => Promise<void>;
  onCancel: () => Promise<void>;
}

export function UsageLimitRecoveryBanner(props: UsageLimitRecoveryBannerProps) {
  const nowMs = signal(Date.now());
  const pendingAction = signal<"retry" | "cancel" | null>(null);
  const actionError = signal<string | null>(null);

  const state = computed(() =>
    computeUsageLimitRecoveryBannerState(props.recovery, nowMs()),
  );

  effect(() => {
    const resumeAt = props.recovery.resumeAt;
    nowMs.set(Date.now());
    const resumeMs = Date.parse(resumeAt);
    if (!Number.isFinite(resumeMs) || resumeMs <= Date.now()) return;
    const timer = setInterval(() => {
      const current = Date.now();
      nowMs.set(current);
      if (current >= resumeMs) clearInterval(timer);
    }, 1000);
    cleanup(() => clearInterval(timer));
  });

  const runAction = async (action: "retry" | "cancel") => {
    if (pendingAction() !== null) return;
    pendingAction.set(action);
    actionError.set(null);
    try {
      if (action === "retry") {
        await props.onRetryNow();
      } else {
        await props.onCancel();
      }
    } catch (error) {
      actionError.set(describeError(error));
    } finally {
      pendingAction.set(null);
    }
  };

  return (
    <Alert
      role="status"
      testID="timeline-limit-recovery-banner"
      class="grid-cols-[1rem_1fr] gap-x-3 mb-4 border-amber-500/35 bg-amber-500/10 py-2.5 text-amber-900 dark:text-amber-200"
    >
      <UiIcon name="clock" class="size-4 shrink-0 translate-y-0.5 text-current" />
      <View class="col-start-2 flex-row flex-wrap items-center gap-1.5">
        <AlertTitle
          title={state().title}
          class="text-xs font-semibold text-amber-900 dark:text-amber-200"
        />
        <If when={state().retryBadge !== null}>
          <Badge
            variant="secondary"
            label={state().retryBadge!}
            class="rounded-full bg-amber-500/20 px-1.5 py-0 text-[10px] font-medium tabular-nums text-amber-900 dark:text-amber-200"
          />
        </If>
      </View>
      <AlertDescription class="gap-1.5 text-xs text-amber-900/85 dark:text-amber-200/85">
        <Text class="text-xs text-amber-900/85 dark:text-amber-200/85 select-text">
          {state().reason}
        </Text>
        <View class="flex-row flex-wrap items-center justify-between gap-2 pt-0.5">
          <View class="flex-row flex-wrap items-center gap-1.5">
            <Text
              testID="timeline-limit-recovery-resume"
              class="text-xs font-medium text-amber-950 dark:text-amber-100"
            >
              {state().resumeLabel}
            </Text>
            <If when={state().countdownLabel !== "" && !state().readyToResume}>
              <Badge
                variant="secondary"
                testID="timeline-limit-recovery-countdown"
                label={state().countdownLabel}
                class="rounded bg-amber-500/20 px-1.5 py-0 text-[11px] font-mono tabular-nums text-amber-950 dark:text-amber-100"
              />
            </If>
          </View>
          <View class="flex-row flex-wrap items-center gap-1.5">
            <If when={state().canRetryNow}>
              <Button
                variant="outline"
                size="xs"
                testID="limit-recovery-retry-now"
                disabled={pendingAction() !== null}
                class="h-6 border-amber-500/40 bg-background/70 px-2 text-xs text-amber-950 hover:bg-background dark:text-amber-100"
                onPress={() => void runAction("retry")}
              >
                <Text class="text-xs font-medium">
                  {pendingAction() === "retry" ? "Retrying…" : "Retry now"}
                </Text>
              </Button>
            </If>
            <If when={state().canCancel}>
              <Button
                variant="ghost"
                size="xs"
                testID="limit-recovery-cancel"
                disabled={pendingAction() !== null}
                class="h-6 px-2 text-xs text-amber-900 hover:bg-amber-500/15 dark:text-amber-200"
                onPress={() => void runAction("cancel")}
              >
                <Text class="text-xs font-medium">
                  {pendingAction() === "cancel" ? "Cancelling…" : "Cancel auto-resume"}
                </Text>
              </Button>
            </If>
          </View>
        </View>
        <If when={actionError() !== null}>
          <Text
            testID="limit-recovery-error"
            class="text-xs text-red-700 dark:text-red-300"
          >
            {actionError()!}
          </Text>
        </If>
      </AlertDescription>
    </Alert>
  );
}
