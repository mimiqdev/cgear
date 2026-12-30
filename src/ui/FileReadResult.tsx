import { computed, Scroll, signal, Text, View } from "nsh";
import type { ScrollRef } from "nsh";
import { TextView } from "nsh/base";
import {
  Alert,
  AlertDescription,
  Badge,
  Card,
  Separator,
  Tooltip,
  TooltipContent,
} from "nsh-shadcn";
import { excerptPath, type FileReadExcerpt } from "./fileReadExcerpt";
import { UiIcon } from "./icons";
import { UiButton } from "./primitives";

const CHUNK = 24;

export function FileReadResult(props: {
  excerpt: FileReadExcerpt;
  root: string | null;
  onOpenFile?: (path: string, line?: number) => void;
}) {
  const path = computed(() => excerptPath(props.excerpt.path, props.root));
  const range = computed(() => {
    const { startLine, lines } = props.excerpt;
    if (startLine === null) return "";
    return lines.length === 1 ? "L" + startLine : "L" + startLine + "-" + (startLine + lines.length - 1);
  });
  const visible = signal(CHUNK);
  const chunks = computed(() => {
    const { lines, startLine } = props.excerpt;
    const ext = path().split(".").pop()?.toLowerCase();
    const language = ext === "ts" ? "typescript" : ext === "js" ? "javascript" :
      ext === "rs" ? "rust" : ext === "py" ? "python" : ext;
    const chunks = [];
    for (let at = 0; at < Math.min(visible(), lines.length); at += CHUNK) {
      const slice = lines.slice(at, at + CHUNK);
      chunks.push({
        at,
        numbers: startLine === null ? "" : slice.map((_, i) => startLine + at + i).join("\n"),
        document: { blocks: [{ type: "codeBlock" as const, language, code: slice.join("\n"), wrap: false }] },
      });
    }
    return chunks;
  });
  let scroll: ScrollRef | undefined;
  let y = 0;
  return (
    <Card
      testID="file-read-result"
      class="gap-0 overflow-hidden rounded-lg border-border/80 bg-background py-0 shadow-none"
    >
      <View class="flex-row items-center gap-2 bg-muted/35 px-2 py-1">
        <Tooltip
          side="top"
          delayDuration={400}
          trigger={
            <UiButton
              variant="ghost"
              size="xs"
              class="min-w-0 flex-1 justify-start gap-1.5 rounded-sm px-1.5 font-mono text-foreground"
              contentClass="relative min-w-0 flex-1 flex-row items-center justify-start gap-1.5"
              accessibilityLabel={props.excerpt.path}
              disabled={!props.onOpenFile}
              testID="file-read-open"
              leading={<UiIcon name="fileCode" class="size-3 shrink-0 tint-muted-foreground" />}
              onPress={() => props.onOpenFile?.(path(), props.excerpt.startLine ?? undefined)}
            >
              <Text class="min-w-0 flex-1 truncate font-mono text-xs text-foreground">{path()}</Text>
            </UiButton>
          }
        >
          <TooltipContent text={props.excerpt.path} />
        </Tooltip>
        <If when={range() !== ""}>
          <Badge
            variant="secondary"
            label={range()}
            class="shrink-0 rounded-md px-1.5 py-0 font-mono text-[10px] text-muted-foreground"
          />
        </If>
      </View>
      <Separator />
      <View
        focusable
        role="region"
        accessibilityLabel="File contents"
        testID="file-read-region"
        class="focus-visible:ring-2 focus-visible:ring-ring"
        onKeyDown={event => {
          if (event.key !== "ArrowDown" && event.key !== "ArrowUp") return;
          scroll?.scrollTo({ y: Math.max(0, y + (event.key === "ArrowDown" ? 48 : -48)) });
        }}
      >
        <Scroll
          style={{ maxHeight: 280 }}
          ref={node => { scroll = node; }}
          onScroll={event => { y = event.offset.y; }}
        >
          <Each of={chunks()} key={chunk => chunk.at}>
            {chunk => (
              <View class="flex-row">
                <If when={props.excerpt.startLine !== null}>
                  <Text class="font-mono text-xs leading-relaxed text-muted-foreground px-2">{chunk().numbers}</Text>
                </If>
                <TextView
                  document={chunk().document}
                  selectable
                  codeBlockLanguageLabel={false}
                  class="flex-1 text-xs text-foreground"
                  classes={{ codeBlock: "border-0 rounded-none bg-transparent", codeBlockCode: "p-0 font-mono text-xs leading-relaxed" }}
                />
              </View>
            )}
          </Each>
        </Scroll>
      </View>
      <If when={visible() < props.excerpt.lines.length}>
        <Separator />
        <UiButton
          variant="ghost"
          size="xs"
          label="Show more lines"
          testID="file-read-more"
          class="h-7 w-full justify-center rounded-none"
          onPress={() => visible.update(n => n + CHUNK)}
          leading={<UiIcon name="chevronDown" class="size-3 shrink-0 text-current" />}
        />
      </If>
      <If when={!!props.excerpt.note}>
        <Separator />
        <Alert class="rounded-none border-0 bg-muted/25 px-2.5 py-1.5">
          <AlertDescription
            description={props.excerpt.note ?? ""}
            class="text-xs text-muted-foreground"
          />
        </Alert>
      </If>
    </Card>
  );
}
