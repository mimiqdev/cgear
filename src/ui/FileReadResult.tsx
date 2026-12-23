import { computed, Scroll, signal, Text, View } from "nsh";
import type { ScrollRef } from "nsh";
import { Button, TextView } from "nsh/base";
import { excerptPath, type FileReadExcerpt } from "./fileReadExcerpt";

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
    <View testID="file-read-result" class="rounded-lg border border-border bg-background">
      <View class="flex-row items-center gap-2 px-2 py-1 border-b border-border">
        <Button class="flex-1 items-start" accessibilityLabel={props.excerpt.path}
          disabled={!props.onOpenFile} testID="file-read-open"
          onPress={() => props.onOpenFile?.(path(), props.excerpt.startLine ?? undefined)}>
          <Text class="font-mono text-xs text-foreground truncate">{path()}</Text>
        </Button>
        <Text class="text-xs text-muted-foreground">{range()}</Text>
      </View>
      <View focusable role="region" accessibilityLabel="File contents" testID="file-read-region"
        class="focus-visible:ring-2" onKeyDown={event => {
          if (event.key !== "ArrowDown" && event.key !== "ArrowUp") return;
          scroll?.scrollTo({ y: Math.max(0, y + (event.key === "ArrowDown" ? 48 : -48)) });
        }}>
        <Scroll style={{ maxHeight: 280 }} ref={node => { scroll = node; }}
          onScroll={event => { y = event.offset.y; }}>
          <Each of={chunks()} key={chunk => chunk.at}>
            {chunk => (
              <View class="flex-row">
                <If when={props.excerpt.startLine !== null}>
                  <Text class="font-mono text-xs leading-relaxed text-muted-foreground px-2">{chunk().numbers}</Text>
                </If>
                <TextView document={chunk().document} selectable codeBlockLanguageLabel={false}
                  class="flex-1 text-xs text-foreground"
                  classes={{ codeBlock: "border-0 rounded-none bg-transparent", codeBlockCode: "p-0 font-mono text-xs leading-relaxed" }} />
              </View>
            )}
          </Each>
        </Scroll>
      </View>
      <If when={visible() < props.excerpt.lines.length}>
        <Button testID="file-read-more" class="py-1" onPress={() => visible.update(n => n + CHUNK)}>
          <Text class="text-xs text-muted-foreground">Show more lines</Text>
        </Button>
      </If>
      <If when={!!props.excerpt.note}>
        <Text class="text-xs text-muted-foreground p-2">{props.excerpt.note}</Text>
      </If>
    </View>
  );
}
