import { mount, signal, Text, View } from "nsh";

import type { EnvironmentId, ThreadId } from "../contracts";
import { AssistantCitationCommentEditor } from "./AssistantCitation";
import {
  ASSISTANT_CITATION_MAX_COMMENT_LENGTH,
  createAssistantCitationFromMessage,
  type AssistantCitation,
} from "./assistantCitations";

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

function Fixture() {
  const mode = signal<"popover" | "dialog">("popover");
  const open = signal(true);
  const withSend = signal(true);
  const citation = signal<AssistantCitation>(makeCitation());
  const events = signal<string[]>([]);

  const record = (entry: string) => {
    events.set([...events(), entry]);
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
      </View>

      <Text testID="fixture-events">{events().join("|") || "NONE"}</Text>

      <AssistantCitationCommentEditor
        citation={citation()}
        open={open()}
        mode={mode()}
        anchorBounds={
          mode() === "popover"
            ? { origin: { x: 400, y: 120 }, size: { width: 120, height: 24 } }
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
    </View>
  );
}

mount(Fixture);
