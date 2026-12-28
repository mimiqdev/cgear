import type { Accessor, JSX } from "nsh";
import { computed, signal, Text, View } from "nsh";
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "nsh-shadcn";

import type { DelegationConstraint, DelegationContextRecord } from "../contracts";
import { UiIcon } from "./icons";
import { UiBadge } from "./primitives";
import { describeDelegationChange, formatMemoryKindLabel } from "./topicUiLogic";

/**
 * Read-only view of what C-Gear attached to a delegated Topic task: the user's messages and
 * the Topic constraints at the revisions the Worker received, plus anything that changed after.
 */
export function DelegationContextCard(props: { context: Accessor<DelegationContextRecord> }) {
  const expanded = signal(false);
  const request = computed(() => props.context().sources.find((s) => s.role === "request") ?? null);
  const corrections = computed(() => props.context().sources.filter((s) => s.role === "correction"));
  const locked = computed(() => props.context().constraints.filter((c) => c.locked));
  const advisory = computed(() => props.context().constraints.filter((c) => !c.locked));
  const stale = computed(() => props.context().stale?.changes ?? []);
  const changes = computed(() => props.context().changes ?? []);
  const summary = computed(() => {
    const parts = [`${locked().length} required`];
    if (advisory().length > 0) parts.push(`${advisory().length} recorded`);
    if (corrections().length > 0) parts.push(`${corrections().length} later message${corrections().length === 1 ? "" : "s"}`);
    return parts.join(" · ");
  });
  const testID = computed(() => `delegation-context-${props.context().taskId}`);

  return (
    <View testID={testID()} class="rounded-md">
      <Collapsible open={expanded()} onOpenChange={({ open }) => expanded.set(open)}>
        <CollapsibleTrigger
          accessibilityLabel={`${expanded() ? "Collapse" : "Expand"} delegation context`}
          testID={`${testID()}-toggle`}
          class="min-h-6 w-full flex-row items-center gap-2 rounded-md px-1 py-0.5 hover:bg-accent/35 active:opacity-70"
        >
          <UiIcon name="shieldCheck" class="size-3.5 shrink-0 tint-muted-foreground" />
          <Text class="shrink-0 text-xs font-medium text-muted-foreground">
            Delegation context
          </Text>
          <Text class="min-w-0 flex-1 truncate text-[11px] text-muted-foreground/80">
            {`rev ${props.context().revision} · ${summary()}`}
          </Text>
          <If when={stale().length > 0}>
            <UiBadge label="Requirements changed" tone="warning" testID={`${testID()}-stale`} />
          </If>
          <UiIcon
            name={expanded() ? "chevronDown" : "chevronRight"}
            class="size-3 shrink-0 tint-muted-foreground"
          />
        </CollapsibleTrigger>
        <CollapsibleContent contentClass="ml-2.5 mb-1.5 mt-0.5 border-l border-border/50 pl-3.5 py-0.5">
          <View testID={`${testID()}-body`} class="min-w-0 gap-3">
            <If when={stale().length > 0}>
              <ContextSection title="Changed after this context was assembled" tone="warning">
                <Each of={stale()} key={(_, i) => `stale:${i}`}>
                  {(change) => <ContextLine text={describeDelegationChange(change())} />}
                </Each>
                <Text class="text-[11px] leading-relaxed text-muted-foreground">
                  The Worker keeps its current run. Its next run, retry, or follow-up gets the current requirements.
                </Text>
              </ContextSection>
            </If>
            <ContextSection title="User request">
              <If when={request()}>
                {(source) => <SourceText text={source().text} sentAt={source().sentAt} />}
              </If>
              <If when={request() === null}>
                <Text class="text-xs text-muted-foreground">
                  No human message is linked; an automatic or scheduled Lead turn started this task.
                </Text>
              </If>
            </ContextSection>
            <If when={corrections().length > 0}>
              <ContextSection title="Later messages to the Lead">
                <Each of={corrections()} key={(source) => source.itemId}>
                  {(source) => <SourceText text={source().text} sentAt={source().sentAt} />}
                </Each>
              </ContextSection>
            </If>
            <ContextSection title="Required constraints">
              <If when={locked().length === 0}>
                <Text class="text-xs text-muted-foreground">None</Text>
              </If>
              <Each of={locked()} key={(c) => c.entryId}>
                {(constraint) => <ConstraintLine constraint={constraint()} />}
              </Each>
            </ContextSection>
            <If when={advisory().length > 0}>
              <ContextSection title="Recorded constraints and decisions">
                <Each of={advisory()} key={(c) => c.entryId}>
                  {(constraint) => <ConstraintLine constraint={constraint()} />}
                </Each>
              </ContextSection>
            </If>
            <If when={changes().length > 0}>
              <ContextSection title="Changed since the previous context">
                <Each of={changes()} key={(_, i) => `change:${i}`}>
                  {(change) => <ContextLine text={describeDelegationChange(change())} />}
                </Each>
              </ContextSection>
            </If>
            <Text class="text-[11px] text-muted-foreground/80">
              {[
                props.context().contextPolicy === "blind" ? "Blind review" : null,
                props.context().briefRevision !== undefined
                  ? `Topic Brief rev ${props.context().briefRevision}`
                  : "No Topic Brief",
                `Topic rev ${props.context().topicRevision}`,
              ]
                .filter((part) => part !== null)
                .join(" · ")}
            </Text>
          </View>
        </CollapsibleContent>
      </Collapsible>
    </View>
  );
}

function ContextSection(props: { title: string; tone?: "warning"; children: JSX.Element }) {
  return (
    <View class="min-w-0 gap-1">
      <Text
        class="text-[11px] font-semibold uppercase tracking-wide"
        classList={{
          "text-muted-foreground": props.tone === undefined,
          "text-amber-600": props.tone === "warning",
        }}
      >
        {props.title}
      </Text>
      {props.children}
    </View>
  );
}

function ContextLine(props: { text: string }) {
  return <Text class="text-xs leading-relaxed text-foreground">{props.text}</Text>;
}

function SourceText(props: { text: string; sentAt: string }) {
  return (
    <View class="min-w-0 gap-0.5">
      <View selectable>
        <Text class="text-xs leading-relaxed text-foreground">{props.text}</Text>
      </View>
      <Text class="font-mono text-[10px] text-muted-foreground/70">{props.sentAt}</Text>
    </View>
  );
}

function ConstraintLine(props: { constraint: DelegationConstraint }) {
  return (
    <View class="min-w-0 gap-0.5">
      <View class="flex-row items-center gap-1.5">
        <If when={props.constraint.locked}>
          <UiIcon name="lock" class="size-3 shrink-0 tint-muted-foreground" />
        </If>
        <Text class="min-w-0 truncate font-mono text-[11px] text-foreground">
          {props.constraint.slug}
        </Text>
        <Text class="shrink-0 text-[11px] text-muted-foreground">
          {`${formatMemoryKindLabel(props.constraint.kind)} · rev ${props.constraint.revision} · ${
            props.constraint.projectId === undefined ? "Topic-wide" : "This project"
          }`}
        </Text>
      </View>
      <View selectable>
        <Text class="text-xs leading-relaxed text-muted-foreground">
          {props.constraint.content}
        </Text>
      </View>
    </View>
  );
}
