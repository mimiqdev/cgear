// @ file/thread mention and / slash-command completion dropdown for ChatComposer.

import { Scroll, Text, View, type ScrollRef } from "nsh";
import { Card, Separator, Spinner } from "nsh-shadcn";

import type { CompletionEntry, ComposerCompletionController } from "./composerCompletionController";
import { cgearChamferFrameStyles } from "./cgearTheme";
import { UiIcon, UiIconButton } from "./icons";

export interface ComposerCompletionMenuProps {
  controller: ComposerCompletionController;
  isCGear: boolean;
}

export function ComposerCompletionMenu(props: ComposerCompletionMenuProps) {
  const themeStyle = () => (props.isCGear ? "cgear" : "clean");

  return (
    <If when={props.controller.mentionMenuOpen()}>
      <Card
        testID="composer-mention-list"
        style={cgearChamferFrameStyles(themeStyle(), 8).outer}
        class={
          props.isCGear
            ? "gap-0.5 rounded-none border border-border/85 bg-popover p-1 shadow-md"
            : "gap-0.5 rounded-xl border-border/80 bg-popover p-1 shadow-md"
        }
      >
        <View class="flex-row items-center gap-2 px-2 py-1">
          <If
            when={
              props.controller.activeTrigger()?.kind !== "slash-command" &&
              props.controller.mentionLoading()
            }
          >
            <Spinner class="size-3 shrink-0 text-muted-foreground" />
          </If>
          <Text class="text-xs font-medium text-muted-foreground">
            {props.controller.activeTrigger()?.kind === "slash-command"
              ? "Commands"
              : props.controller.isThreadMentionQuery()
                ? "Mention thread"
                : props.controller.mentionLoading()
                  ? "Searching files…"
                  : "Mention file"}
          </Text>
          <View class="flex-1" />
          <UiIconButton
            icon="x"
            size="xs"
            accessibilityLabel="Dismiss mention suggestions"
            onPress={props.controller.dismissCompletion}
          />
        </View>
        <Separator class="bg-border/50" />
        <Scroll
          ref={(el: ScrollRef | undefined) => props.controller.setMentionScroll(el)}
          style={{ maxHeight: 176 }}
          contentClass="gap-0.5"
        >
          <Each of={props.controller.completionItems()} key={(entry: CompletionEntry) => entry.id}>
            {(entry, index) => (
              <View
                role="button"
                accessibilityLabel={(() => {
                  const current = entry();
                  if (current.kind === "path") return current.item.path;
                  if (current.kind === "thread") return current.item.title;
                  return current.item.label;
                })()}
                accessibilityState={{ selected: props.controller.activeCompletionIndex() === index() }}
                testID={(() => {
                  const current = entry();
                  if (current.kind === "slash-command") {
                    return `composer-command-${current.item.id}`;
                  }
                  if (current.kind === "thread") {
                    return `composer-thread-mention-${current.item.threadId}`;
                  }
                  return undefined;
                })()}
                onPress={() => props.controller.applyCompletion(entry())}
                class={`h-7 flex-row items-center gap-2 rounded-lg px-2 hover:bg-accent/70 active:opacity-80 ${props.controller.activeCompletionIndex() === index() ? "bg-accent" : ""}`}
              >
                <If when={entry().kind === "slash-command"}>
                  {() => {
                    const cmd = entry();
                    if (cmd.kind !== "slash-command") return null;
                    return (
                      <>
                        <UiIcon
                          name={cmd.item.icon}
                          class="size-3.5 shrink-0 tint-muted-foreground"
                        />
                        <Text class="shrink-0 text-xs font-mono font-medium text-foreground">
                          {cmd.item.label}
                        </Text>
                        <Text class="flex-1 min-w-0 truncate text-xs text-muted-foreground">
                          {cmd.item.description}
                        </Text>
                        <If when={cmd.item.scopeHint !== undefined}>
                          <Text class="shrink-0 text-[11px] text-muted-foreground/75">
                            {cmd.item.scopeHint ?? ""}
                          </Text>
                        </If>
                      </>
                    );
                  }}
                </If>
                <If when={entry().kind === "path"}>
                  {() => {
                    const file = entry();
                    if (file.kind !== "path") return null;
                    return (
                      <>
                        <UiIcon
                          name={file.item.source === "dir" ? "folder" : "fileCode"}
                          class="size-3.5 shrink-0 tint-muted-foreground"
                        />
                        <Text class="flex-1 min-w-0 truncate text-xs font-mono text-foreground">
                          {file.item.path}
                        </Text>
                      </>
                    );
                  }}
                </If>
                <If when={entry().kind === "thread"}>
                  {() => {
                    const threadEntry = entry();
                    if (threadEntry.kind !== "thread") return null;
                    return (
                      <>
                        <UiIcon
                          name="messageSquare"
                          class="size-3.5 shrink-0 tint-muted-foreground"
                        />
                        <Text class="flex-1 min-w-0 truncate text-xs font-medium text-foreground">
                          {threadEntry.item.title}
                        </Text>
                      </>
                    );
                  }}
                </If>
              </View>
            )}
          </Each>
        </Scroll>
      </Card>
    </If>
  );
}
