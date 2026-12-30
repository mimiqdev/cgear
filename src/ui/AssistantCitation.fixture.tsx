import { mount, setColorScheme, setTheme, signal, Text, View } from "nsh";
import { Bubble, BubbleContent, Message, MessageContent } from "nsh-shadcn";

import type { EnvironmentId, ThreadId } from "../contracts";
import type { ThemeStyle } from "../runtime";
import { AssistantCitationCommentEditor, AssistantCitationEmbed } from "./AssistantCitation";
import {
  ASSISTANT_CITATION_MAX_COMMENT_LENGTH,
  createAssistantCitationFromMessage,
  type AssistantCitation,
} from "./assistantCitations";
import { setActiveThemeStyle, themeForStyle } from "./cgearTheme";

function makeCitation(comment?: string): AssistantCitation {
  const base = createAssistantCitationFromMessage({
    environmentId: "env-citation-test" as EnvironmentId,
    threadId: "th-citation-test" as ThreadId,
    messageId: "msg-citation-test",
    messageText: "This is a quoted assistant response snippet used to preview the inline comment card layout and verify single-row footer alignment.",
  });
  if (!base) throw new Error("Failed to create test citation");
  return comment === undefined ? base : { ...base, comment };
}

function makeLongCjkCitation(): AssistantCitation {
  const prefix = "你方便的话请确认一下当前方案，我直接新建 Issue 并派 ";
  const quoted = "Neon";
  const suffix = " 来处理这个消息气泡里引用卡片溢出和右边缘截断的问题。";
  const full = `${prefix}${quoted}${suffix}`;
  const start = prefix.length;
  const end = start + quoted.length;
  const base = createAssistantCitationFromMessage({
    environmentId: "env-citation-test" as EnvironmentId,
    threadId: "th-citation-test" as ThreadId,
    messageId: "msg-citation-cjk",
    messageText: full,
    rawStart: start,
    rawEnd: end,
  });
  if (!base) throw new Error("Failed to create CJK citation");
  return {
    ...base,
    comment: "这个消息框也要处理，确保高亮词不会被长前缀挤出气泡。",
  };
}

function makeLongWholeCitation(): AssistantCitation {
  const base = createAssistantCitationFromMessage({
    environmentId: "env-citation-test" as EnvironmentId,
    threadId: "th-citation-test" as ThreadId,
    messageId: "msg-citation-whole",
    messageText: "这是一段很长的中英文混合引用文本，用来验证 AssistantCitationEmbed 在窄气泡下自动换行且不会溢出圆角边框或被父容器硬裁切 — including long ASCII tokens like assistant_citations_embed_container.",
  });
  if (!base) throw new Error("Failed to create whole citation");
  return { ...base, prefix: "", suffix: "" };
}

function makeLongMixedCitation(): AssistantCitation {
  const prefix = "在执行 git rebase origin/main 之前，请先确认长前缀混排场景不会挤掉引文：";
  const quoted = "需要严格限制容器宽度 min-w-0 max-w-full overflow-hidden，并确保 assistant_citations_embed_container_overflow_guard 这类超长标识也能安全换行。";
  const suffix = " 然后在 Light 和 Dark 两种主题下检查气泡边框、左竖线以及后缀截断效果。";
  const full = `${prefix}${quoted}${suffix}`;
  const start = prefix.length;
  const end = start + quoted.length;
  const base = createAssistantCitationFromMessage({
    environmentId: "env-citation-test" as EnvironmentId,
    threadId: "th-citation-test" as ThreadId,
    messageId: "msg-citation-mixed",
    messageText: full,
    rawStart: start,
    rawEnd: end,
  });
  if (!base) throw new Error("Failed to create mixed citation");
  return {
    ...base,
    comment: "确认长前缀/长引文/长后缀混排时不会越界。",
  };
}

function Fixture() {
  const mode = signal<"popover" | "dialog" | "embed">("popover");
  const open = signal(true);
  const withSend = signal(true);
  const themeStyle = signal<ThemeStyle>("clean");
  const citation = signal<AssistantCitation>(makeCitation());
  const cjkCitation = makeLongCjkCitation();
  const mixedCitation = makeLongMixedCitation();
  const wholeCitation = makeLongWholeCitation();
  const events = signal<string[]>([]);

  const record = (entry: string) => {
    events.set([...events(), entry]);
  };

  const applyStyle = (style: ThemeStyle, appearance: "dark" | "light") => {
    themeStyle.set(style);
    setActiveThemeStyle(style);
    setTheme(themeForStyle(style));
    setColorScheme(appearance);
  };

  return (
    <View class="flex-1 bg-background p-6">
      <View class="flex-row flex-wrap gap-2">
        <View
          role="button"
          focusable
          testID="fixture-mode-popover"
          onPress={() => {
            mode.set("popover");
            citation.set(makeCitation());
            withSend.set(true);
            open.set(true);
          }}
        >
          <Text>Popover with send</Text>
        </View>
        <View
          role="button"
          focusable
          testID="fixture-mode-popover-no-send"
          onPress={() => {
            mode.set("popover");
            citation.set(makeCitation());
            withSend.set(false);
            open.set(true);
          }}
        >
          <Text>Popover no send</Text>
        </View>
        <View
          role="button"
          focusable
          testID="fixture-mode-dialog"
          onPress={() => {
            mode.set("dialog");
            citation.set(makeCitation("Existing note"));
            withSend.set(true);
            open.set(true);
          }}
        >
          <Text>Dialog</Text>
        </View>
        <View
          role="button"
          focusable
          testID="fixture-near-limit"
          onPress={() => {
            mode.set("popover");
            citation.set(makeCitation("a".repeat(ASSISTANT_CITATION_MAX_COMMENT_LENGTH - 100)));
            withSend.set(true);
            open.set(true);
          }}
        >
          <Text>Near limit</Text>
        </View>
        <View
          role="button"
          focusable
          testID="fixture-over-limit"
          onPress={() => {
            mode.set("popover");
            citation.set(makeCitation("a".repeat(ASSISTANT_CITATION_MAX_COMMENT_LENGTH + 5)));
            withSend.set(true);
            open.set(true);
          }}
        >
          <Text>Over limit</Text>
        </View>
        <View
          role="button"
          focusable
          testID="fixture-mode-embed"
          onPress={() => {
            mode.set("embed");
            open.set(false);
          }}
        >
          <Text>Embed preview</Text>
        </View>
        <View
          role="button"
          focusable
          testID="theme-cgear-dark"
          onPress={() => applyStyle("cgear", "dark")}
        >
          <Text>C-Gear Dark</Text>
        </View>
        <View
          role="button"
          focusable
          testID="theme-cgear-light"
          onPress={() => applyStyle("cgear", "light")}
        >
          <Text>C-Gear Light</Text>
        </View>
        <View
          role="button"
          focusable
          testID="theme-clean-dark"
          onPress={() => applyStyle("clean", "dark")}
        >
          <Text>Clean Dark</Text>
        </View>
        <View
          role="button"
          focusable
          testID="theme-clean-light"
          onPress={() => applyStyle("clean", "light")}
        >
          <Text>Clean Light</Text>
        </View>
      </View>

      <Text testID="fixture-events">{events().join("|") || "NONE"}</Text>

      <If when={mode() === "embed"}>
        <View
          testID="embed-narrow-lane"
          class="mt-4 gap-3"
          style={{ width: 380 }}
        >
          <Message align="end">
            <MessageContent class="gap-1">
              <Bubble variant="default" align="end">
                <BubbleContent
                  testID="embed-bubble-cjk"
                  class="rounded-xl border-transparent bg-message-surface px-3 py-2 text-sm text-message-foreground"
                >
                  <View class="min-w-0 max-w-full gap-1.5" selectable>
                    <View class="min-w-0 max-w-full">
                      <AssistantCitationEmbed
                        citation={cjkCitation}
                        leading
                        trailing={false}
                        onJumpToCitation={(cit) => record(`jump:${cit.messageId}`)}
                        testID="embed-cjk"
                      />
                      <Text
                        testID="embed-cjk-reply"
                        class="text-sm leading-relaxed text-message-foreground"
                      >
                        好的，请把 Light 和 Dark 主题一起检查。
                      </Text>
                    </View>
                  </View>
                </BubbleContent>
              </Bubble>
            </MessageContent>
          </Message>

          <Message align="end">
            <MessageContent class="gap-1">
              <Bubble variant="default" align="end">
                <BubbleContent
                  testID="embed-bubble-mixed"
                  class="rounded-xl border-transparent bg-message-surface px-3 py-2 text-sm text-message-foreground"
                >
                  <View class="min-w-0 max-w-full gap-1.5" selectable>
                    <View class="min-w-0 max-w-full">
                      <AssistantCitationEmbed
                        citation={mixedCitation}
                        leading
                        trailing
                        onJumpToCitation={(cit) => record(`jump:${cit.messageId}`)}
                        testID="embed-mixed"
                      />
                    </View>
                  </View>
                </BubbleContent>
              </Bubble>
            </MessageContent>
          </Message>

          <Message align="end">
            <MessageContent class="gap-1">
              <Bubble variant="default" align="end">
                <BubbleContent
                  testID="embed-bubble-whole"
                  class="rounded-xl border-transparent bg-message-surface px-3 py-2 text-sm text-message-foreground"
                >
                  <View class="min-w-0 max-w-full gap-1.5" selectable>
                    <View class="min-w-0 max-w-full">
                      <AssistantCitationEmbed
                        citation={wholeCitation}
                        leading
                        trailing
                        onJumpToCitation={(cit) => record(`jump:${cit.messageId}`)}
                        testID="embed-whole"
                      />
                    </View>
                  </View>
                </BubbleContent>
              </Bubble>
            </MessageContent>
          </Message>
        </View>
      </If>

      <If when={mode() !== "embed"}>
        <AssistantCitationCommentEditor
          citation={citation()}
          open={open()}
          themeStyle={themeStyle()}
          mode={mode() === "dialog" ? "dialog" : "popover"}
          anchorBounds={
            mode() === "popover"
              ? { origin: { x: 24, y: 120 }, size: { width: 120, height: 24 } }
              : null
          }
          onOpenChange={(next) => {
            open.set(next);
            if (!next) record("close");
          }}
          onSave={(comment) => record(`save:${comment}`)}
          onSaveAndSend={withSend() ? (comment) => record(`send:${comment}`) : undefined}
          onCancel={() => {
            open.set(false);
            record("cancel");
          }}
        />
      </If>
    </View>
  );
}

mount(Fixture);
