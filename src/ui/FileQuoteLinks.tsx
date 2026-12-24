import { computed, Scroll, Text } from "nsh";
import { Button } from "nsh/base";
import { fileQuoteTargets } from "./filesSelection";
import { UiIcon } from "./icons";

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
            <Button
              class="h-6 max-w-60 flex-row items-center gap-1 rounded-md border border-border/60 bg-muted/40 px-2 hover:bg-accent focus-visible:ring-1 focus-visible:ring-ring"
              testID={`${props.testPrefix}-${index()}`}
              accessibilityLabel={`Open ${target()} in current workspace`}
              onPress={() => props.onOpenFile?.(target())}
            >
              <UiIcon name="fileCode" class="size-3 shrink-0 tint-muted-foreground" />
              <Text class="min-w-0 truncate text-xs font-mono text-foreground">{target()}</Text>
            </Button>
          )}
        </Each>
      </Scroll>
    </If>
  );
}
