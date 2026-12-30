import { computed, Scroll } from "nsh";
import { Tooltip, TooltipContent } from "nsh-shadcn";
import { fileQuoteTargets } from "./filesSelection";
import { UiIcon } from "./icons";
import { UiButton } from "./primitives";

export function FileQuoteLinks(props: {
  text: string;
  testPrefix: string;
  onOpenFile?: (path: string) => void;
}) {
  const targets = computed(() => props.onOpenFile ? fileQuoteTargets(props.text) : []);
  return (
    <If when={targets().length > 0}>
      <Scroll horizontal scrollbar={false} class="h-7 shrink-0 max-w-full" contentClass="flex-row gap-1 items-center">
        <Each of={targets()} key={(target) => target}>
          {(target, index) => (
            <Tooltip
              side="top"
              delayDuration={400}
              trigger={
                <UiButton
                  variant="secondary"
                  size="xs"
                  leading={<UiIcon name="fileCode" class="size-3 shrink-0 tint-muted-foreground" />}
                  label={target()}
                  class="max-w-60 justify-start gap-1 px-2 font-mono"
                  testID={`${props.testPrefix}-${index()}`}
                  accessibilityLabel={`Open ${target()} in current workspace`}
                  onPress={() => props.onOpenFile?.(target())}
                />
              }
            >
              <TooltipContent text={target()} />
            </Tooltip>
          )}
        </Each>
      </Scroll>
    </If>
  );
}
