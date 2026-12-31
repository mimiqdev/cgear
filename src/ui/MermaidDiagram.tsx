import { cleanup, computed, Scroll, signal, Text, View } from "nsh";
import {
  Badge,
  ButtonGroup,
  Card,
  Separator,
  Tooltip,
  TooltipContent,
  toast,
} from "nsh-shadcn";

import { UiIcon, UiIconButton } from "./icons";
import { UiButton } from "./primitives";
import {
  summarizeMermaidDiagram,
  type MermaidDiagramSummary,
} from "./mermaidLogic";

export type MermaidCopyFn = (text: string) => Promise<unknown> | null;

export interface MermaidDiagramProps {
  source: string;
  fenceTitle?: string | null;
  streaming: boolean;
  compact?: boolean;
  onCopyText?: MermaidCopyFn;
}

function useTransientCopied(onCopyText?: MermaidCopyFn) {
  const copied = signal(false);
  let timer: ReturnType<typeof setTimeout> | null = null;
  let generation = 0;
  let disposed = false;

  const clearTimer = () => {
    if (timer !== null) {
      clearTimeout(timer);
      timer = null;
    }
  };

  cleanup(() => {
    disposed = true;
    generation += 1;
    clearTimer();
  });

  const copy = (text: string) => {
    clearTimer();
    copied.set(false);
    const current = ++generation;
    const result = onCopyText?.(text) ?? null;
    if (result === null) return;
    void result.then(
      (ok) => {
        if (disposed || current !== generation) return;
        if (ok === false) {
          toast.error("Failed to copy to clipboard");
          return;
        }
        copied.set(true);
        toast.success("Mermaid source copied");
        timer = setTimeout(() => {
          timer = null;
          if (!disposed) copied.set(false);
        }, 1600);
      },
      () => undefined,
    );
  };

  return { copied, copy };
}

function MermaidStructuredPreview(props: { summary: MermaidDiagramSummary }) {
  const maxSeriesValue = computed(() => {
    let max = 0;
    for (const s of props.summary.series) {
      for (const v of s.values) {
        if (Math.abs(v) > max) max = Math.abs(v);
      }
    }
    return max > 0 ? max : 1;
  });

  return (
    <View testID="mermaid-structured-preview" class="gap-2.5 p-3">
      <If when={props.summary.title !== null}>
        <Text class="text-xs font-medium text-foreground">{props.summary.title!}</Text>
      </If>

      <If when={!props.summary.hasStructuredPreview}>
        <Text class="text-xs text-muted-foreground">
          {`Detected ${props.summary.label} diagram (${props.summary.lineCount} lines). Switch to Source to view the raw Mermaid syntax.`}
        </Text>
      </If>

      <If when={props.summary.nodes.length > 0}>
        <View class="flex-row flex-wrap items-center gap-1.5">
          <Each of={props.summary.nodes} key={(node, idx) => `${idx}:${node}`}>
            {(node) => (
              <View class="rounded-md border border-border/70 bg-background px-2 py-1">
                <Text class="font-mono text-xs text-foreground">{node()}</Text>
              </View>
            )}
          </Each>
        </View>
      </If>

      <If when={props.summary.edges.length > 0}>
        <View class="gap-1">
          <Each of={props.summary.edges} key={(edge, idx) => `${idx}:${edge.from}->${edge.to}`}>
            {(edge) => (
              <View class="flex-row flex-wrap items-center gap-1.5 rounded border border-border/50 bg-background/60 px-2 py-1">
                <Text class="font-mono text-xs font-medium text-foreground">
                  {edge().from}
                </Text>
                <Text class="font-mono text-xs text-muted-foreground">
                  {edge().label ? `— ${edge().label} →` : "→"}
                </Text>
                <Text class="font-mono text-xs font-medium text-foreground">
                  {edge().to}
                </Text>
              </View>
            )}
          </Each>
        </View>
      </If>

      <If when={props.summary.series.length > 0}>
        <View class="gap-1.5">
          <Each of={props.summary.series} key={(series, idx) => `${idx}:${series.label}`}>
            {(series) => (
              <View class="gap-1 rounded border border-border/50 bg-background/60 px-2.5 py-2">
                <View class="flex-row items-center justify-between gap-2">
                  <Text class="text-xs font-medium text-foreground">{series().label}</Text>
                  <Badge
                    variant="outline"
                    label={series().kind}
                    class="px-1.5 py-0 font-mono text-[10px] font-normal text-muted-foreground"
                  />
                </View>
                <View class="flex-row items-end gap-1.5">
                  <Each of={series().values} key={(value, idx) => `${idx}:${value}`}>
                    {(value) => {
                      const heightPct = Math.max(
                        8,
                        Math.round((Math.abs(value()) / maxSeriesValue()) * 36),
                      );
                      return (
                        <View class="items-center gap-0.5">
                          <View
                            class="w-4 rounded-sm bg-primary/70"
                            style={{ height: heightPct }}
                          />
                          <Text class="font-mono text-[10px] text-muted-foreground">
                            {String(value())}
                          </Text>
                        </View>
                      );
                    }}
                  </Each>
                </View>
              </View>
            )}
          </Each>
        </View>
      </If>
    </View>
  );
}

/**
 * Dedicated inline Mermaid diagram card for assistant Markdown.
 * Renders a theme-aware structured diagram summary in Preview mode with a
 * Source view (line-numbered monospace) and Copy Mermaid button, without
 * relying on browser-only SVG/DOM libraries that are unavailable in NSH.
 */
export function MermaidDiagram(props: MermaidDiagramProps) {
  const mode = signal<"preview" | "source">("preview");
  const wrapped = signal(false);
  const { copied, copy } = useTransientCopied(props.onCopyText);

  const normalizedSource = computed(() =>
    props.source.endsWith("\n") ? props.source.slice(0, -1) : props.source,
  );
  const summary = computed(() => summarizeMermaidDiagram(normalizedSource()));
  const sourceLines = computed(() => normalizedSource().split("\n"));
  const canPreview = computed(
    () => !props.streaming && normalizedSource().trim().length > 0,
  );
  const activeMode = computed<"preview" | "source">(() =>
    canPreview() ? mode() : "source",
  );

  return (
    <Card
      testID="markdown-mermaid-card"
      class="my-1.5 gap-0 overflow-hidden rounded-lg border-border/70 bg-muted/35 py-0 shadow-none"
    >
      <View
        selectable={false}
        class="flex-row items-center justify-between gap-2 bg-muted/45 px-2.5 py-1"
      >
        <View selectable={false} class="min-w-0 flex-1 flex-row items-center gap-1.5">
          <UiIcon name="workflow" class="size-3.5 shrink-0 tint-muted-foreground" />
          <Badge
            variant="secondary"
            label={summary().label}
            testID="mermaid-diagram-type-badge"
            class="shrink-0 rounded px-1.5 py-0 text-[10px] font-medium"
          />
          <If when={summary().direction !== null}>
            <Badge
              variant="outline"
              label={summary().direction!}
              class="shrink-0 rounded px-1.5 py-0 font-mono text-[10px] font-normal text-muted-foreground"
            />
          </If>
          <If when={props.fenceTitle !== undefined && props.fenceTitle !== null && props.fenceTitle !== ""}>
            <Text class="min-w-0 truncate font-mono text-xs text-muted-foreground">
              {props.fenceTitle!}
            </Text>
          </If>
          <If when={props.streaming}>
            <Text class="truncate text-xs text-muted-foreground">Streaming…</Text>
          </If>
        </View>

        <View class="shrink-0 flex-row items-center gap-1">
          <If when={canPreview()}>
            <ButtonGroup accessibilityLabel="Mermaid view mode">
              <UiButton
                size="xs"
                variant="ghost"
                selected={activeMode() === "preview"}
                label="Preview"
                accessibilityLabel="Show diagram preview"
                onPress={() => mode.set("preview")}
                testID="mermaid-toggle-preview"
                leading={<UiIcon name="eye" class="size-3 shrink-0 text-current" />}
              />
              <UiButton
                size="xs"
                variant="ghost"
                selected={activeMode() === "source"}
                label="Source"
                accessibilityLabel="Show Mermaid source"
                onPress={() => mode.set("source")}
                testID="mermaid-toggle-source"
                leading={<UiIcon name="code" class="size-3 shrink-0 text-current" />}
              />
            </ButtonGroup>
          </If>
          <If when={activeMode() === "source"}>
            <Tooltip
              side="top"
              delayDuration={400}
              trigger={
                <UiIconButton
                  icon="wrapText"
                  size="xs"
                  active={wrapped()}
                  accessibilityLabel={wrapped() ? "Disable line wrap" : "Wrap lines"}
                  onPress={() => wrapped.update((v) => !v)}
                  testID="mermaid-wrap-toggle"
                />
              }
            >
              <TooltipContent text={wrapped() ? "Disable line wrap" : "Wrap lines"} />
            </Tooltip>
          </If>
          <Tooltip
            side="top"
            delayDuration={400}
            trigger={
              <UiButton
                size="xs"
                variant="ghost"
                label={copied() ? "Copied" : "Copy Mermaid"}
                accessibilityLabel={copied() ? "Copied Mermaid source" : "Copy Mermaid source"}
                onPress={() => copy(normalizedSource())}
                testID="mermaid-copy-button"
                leading={<UiIcon name={copied() ? "check" : "copy"} class="size-3 shrink-0 text-current" />}
              />
            }
          >
            <TooltipContent text={copied() ? "Copied" : "Copy Mermaid source"} />
          </Tooltip>
        </View>
      </View>

      <Separator class="bg-border/50" />

      <If when={activeMode() === "preview"}>
        <MermaidStructuredPreview summary={summary()} />
      </If>

      <If when={activeMode() === "source"}>
        <Scroll horizontal={!wrapped()} class="w-full" contentClass="min-w-full">
          <View testID="mermaid-source-view" class="gap-0.5 px-3 py-2">
            <Each of={sourceLines()} key={(_, idx) => String(idx)}>
              {(line, idx) => (
                <View class="flex-row gap-3">
                  <View selectable={false} class="w-6 shrink-0">
                    <Text class="select-none text-right font-mono text-[11px] leading-relaxed text-muted-foreground/60">
                      {String(idx() + 1)}
                    </Text>
                  </View>
                  <Text
                    class={
                      wrapped()
                        ? "flex-1 min-w-0 font-mono text-xs leading-relaxed text-foreground"
                        : "font-mono text-xs leading-relaxed text-foreground"
                    }
                  >
                    {line() === "" ? " " : line()}
                  </Text>
                </View>
              )}
            </Each>
          </View>
        </Scroll>
      </If>
    </Card>
  );
}
