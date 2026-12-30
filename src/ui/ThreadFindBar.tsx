// Upstream reference: /tmp/t3code@739704f1
// - apps/web/src/components/chat/ThreadFindBar.tsx

import type { InputRef } from "nsh";
import { cleanup, effect, Text, View } from "nsh";
import { Input } from "nsh/base";
import { Badge, Tooltip, TooltipContent } from "nsh-shadcn";

import { UiIcon, HoverButton } from "./icons";
import { formatThreadFindCount } from "./threadFindLogic";

export interface ThreadFindBarProps {
  open: boolean;
  query: string;
  matchCount: number;
  activeIndex: number;
  focusRequestId: number;
  onQueryChange: (query: string) => void;
  onNext: () => void;
  onPrev: () => void;
  onClose: () => void;
}

export function ThreadFindBar(props: ThreadFindBarProps) {
  let inputRef: InputRef | undefined;
  let ignoreSubmitFromShiftEnter = false;
  let ignoreSubmitTimer: ReturnType<typeof setTimeout> | null = null;
  cleanup(() => {
    if (ignoreSubmitTimer !== null) {
      clearTimeout(ignoreSubmitTimer);
      ignoreSubmitTimer = null;
    }
  });

  const focusAndSelect = () => {
    const node = inputRef;
    if (node === undefined) return;
    try {
      node.focus();
      const length = props.query.length;
      if (length > 0 && typeof node.setSelection === "function") {
        node.setSelection(0, length);
      }
    } catch {
      // Hosts without imperative selection keep focus only.
    }
  };

  effect(() => {
    props.focusRequestId;
    if (!props.open) return;
    queueMicrotask(focusAndSelect);
  });

  const hasQuery = () => props.query.trim().length > 0;
  const noResults = () => hasQuery() && props.matchCount === 0;
  const countLabel = () =>
    formatThreadFindCount(props.activeIndex, props.matchCount, hasQuery());
  const navigationDisabled = () => props.matchCount === 0;

  return (
    <If when={props.open}>
      <View
        testID="timeline-search-bar"
        class="absolute top-3 right-3 z-40 w-80 max-w-full flex-row items-center gap-1 rounded-lg border border-border bg-popover/95 px-2 py-1 shadow-md"
      >
        <UiIcon name="search" class="size-3.5 shrink-0 tint-muted-foreground" />
        <Input
          ref={(node) => {
            inputRef = node;
          }}
          value={props.query}
          onChange={({ value }) => props.onQueryChange(value)}
          onSubmit={() => {
            if (ignoreSubmitFromShiftEnter) {
              ignoreSubmitFromShiftEnter = false;
              return;
            }
            props.onNext();
          }}
          onKeyDown={(event) => {
            if (event.isComposing) return;
            if (event.key === "Escape") {
              props.onClose();
              return;
            }
            if (event.key !== "Enter") return;
            if (event.modifiers.shift) {
              ignoreSubmitFromShiftEnter = true;
              if (ignoreSubmitTimer !== null) clearTimeout(ignoreSubmitTimer);
              ignoreSubmitTimer = setTimeout(() => {
                ignoreSubmitTimer = null;
                ignoreSubmitFromShiftEnter = false;
              }, 0);
              props.onPrev();
            } else {
              ignoreSubmitFromShiftEnter = false;
            }
          }}
          placeholder="Find in thread…"
          accessibilityLabel="Find in thread"
          autoFocus
          autoCapitalize="none"
          autoCorrect={false}
          submitBehavior="submit"
          testID="timeline-search-input"
          class="h-7 flex-1 min-w-0 bg-transparent px-1 text-xs text-foreground placeholder:text-muted-foreground focus:outline-none"
        />
        <If when={countLabel() !== ""}>
          <Badge
            variant={noResults() ? "destructive" : "secondary"}
            testID="timeline-search-count"
            label={countLabel()}
            class="shrink-0 rounded px-1.5 py-0 font-mono text-[10px] font-medium tabular-nums"
          />
        </If>
        <If when={countLabel() === ""}>
          <Text testID="timeline-search-count" class="w-0 h-0 opacity-0">
            {""}
          </Text>
        </If>
        <Tooltip
          side="bottom"
          delayDuration={400}
          trigger={
            <HoverButton
              variant="ghost"
              size="icon-xs"
              disabled={navigationDisabled()}
              accessibilityLabel="Previous match"
              onPress={props.onPrev}
              testID="timeline-search-prev"
            ><UiIcon name="chevronUp" class="size-3 shrink-0 text-current" /></HoverButton>
          }
        >
          <TooltipContent text="Previous match (Shift+Enter)" />
        </Tooltip>
        <Tooltip
          side="bottom"
          delayDuration={400}
          trigger={
            <HoverButton
              variant="ghost"
              size="icon-xs"
              disabled={navigationDisabled()}
              accessibilityLabel="Next match"
              onPress={props.onNext}
              testID="timeline-search-next"
            ><UiIcon name="chevronDown" class="size-3 shrink-0 text-current" /></HoverButton>
          }
        >
          <TooltipContent text="Next match (Enter)" />
        </Tooltip>
        <Tooltip
          side="bottom"
          delayDuration={400}
          trigger={
            <HoverButton
              variant="ghost"
              size="icon-xs"
              accessibilityLabel="Close find"
              onPress={props.onClose}
              testID="timeline-search-close"
            ><UiIcon name="x" class="size-3 shrink-0 text-current" /></HoverButton>
          }
        >
          <TooltipContent text="Close find (Esc)" />
        </Tooltip>
      </View>
    </If>
  );
}
