// Stash notice banner and stashed drafts panel for ChatComposer.

import { Image, Scroll, Text, View, type ScrollRef } from "nsh";
import {
  Alert,
  AlertDescription,
  AlertTitle,
  Badge,
  Card,
  Empty,
  EmptyDescription,
  EmptyHeader,
  Tooltip,
  TooltipContent,
} from "nsh-shadcn";

import type { ClientRegistry } from "../runtime";
import {
  assistantCitationChipLabel,
  extractAssistantCitationPreview,
} from "./assistantCitations";
import { cgearChamferFrameStyles } from "./cgearTheme";
import type { ComposerAttachmentsController } from "./composerAttachmentsController";
import {
  type ComposerStashEntry,
  type StashedAttachment,
  getComposerSnapshot,
  hasUploadedStashAttachment,
  stashEntryFileCount,
  stashEntryMissingImageCount,
  stashEntrySnippet,
} from "./composerDraftState";
import {
  STASH_VIEWPORT_HEIGHT,
  type ComposerStashController,
} from "./composerStashController";
import { UiIcon, UiIconButton } from "./icons";
import { SOFT_DANGER_BADGE_CLASS, UiButton } from "./primitives";

export interface ComposerStashNoticeBannerProps {
  registry: ClientRegistry;
  stash: ComposerStashController;
  currentComposerKey: () => string | null;
  focusComposer: () => void;
}

export function ComposerStashNoticeBanner(props: ComposerStashNoticeBannerProps) {
  return (
    <If when={props.stash.stashNotice()}>
      {(notice) => (
        <Alert
          variant={notice().tone === "error" ? "destructive" : "default"}
          testID="composer-stash-notice"
          class="flex flex-row items-start gap-2 rounded-lg px-2.5 py-1.5"
          classList={{
            "border-red-500/35 bg-red-500/10": notice().tone === "error",
            "border-amber-500/35 bg-amber-500/10": notice().tone === "warning",
            "border-border/70 bg-muted/40": notice().tone === "info",
          }}
        >
          <UiIcon
            name={notice().tone === "info" ? "info" : "alertTriangle"}
            class={
              notice().tone === "error"
                ? "size-4 shrink-0 translate-y-0.5 text-red-700 dark:text-red-300"
                : notice().tone === "warning"
                  ? "size-4 shrink-0 translate-y-0.5 text-amber-800 dark:text-amber-300"
                  : "size-4 shrink-0 translate-y-0.5 text-foreground"
            }
          />
          <View class="min-w-0 flex-1 gap-0.5">
            <AlertTitle
              title={notice().title}
              class="text-xs font-medium"
              classList={{
                "text-red-700 dark:text-red-300": notice().tone === "error",
                "text-amber-800 dark:text-amber-300": notice().tone === "warning",
                "text-foreground": notice().tone === "info",
              }}
            />
            <If when={notice().description !== undefined}>
              <AlertDescription
                description={notice().description ?? ""}
                class="text-xs"
                classList={{
                  "text-red-700/90 dark:text-red-300/90": notice().tone === "error",
                  "text-amber-800/90 dark:text-amber-300/90": notice().tone === "warning",
                  "text-muted-foreground": notice().tone === "info",
                }}
              />
            </If>
          </View>
          <UiIconButton
            icon="x"
            size="xs"
            accessibilityLabel="Dismiss stash notice"
            testID="composer-stash-notice-dismiss"
            onPress={() => {
              const key = props.currentComposerKey();
              if (key !== null) {
                props.stash.setSnapshotStashNotice(key, null);
                const snapshot = getComposerSnapshot(props.registry, key);
                snapshot.focused = true;
                queueMicrotask(() => {
                  if (props.currentComposerKey() !== key) return;
                  props.focusComposer();
                });
              } else {
                props.stash.stashNotice.set(null);
              }
            }}
          />
        </Alert>
      )}
    </If>
  );
}

export interface ComposerStashPanelProps {
  registry: ClientRegistry;
  stash: ComposerStashController;
  attachments: ComposerAttachmentsController;
  canStashCurrent: boolean;
  isCGear: boolean;
}

export function ComposerStashPanel(props: ComposerStashPanelProps) {
  const themeStyle = () => (props.isCGear ? "cgear" : "clean");
  const cardChamfer = () => cgearChamferFrameStyles(themeStyle(), 8).outer;
  const rowChamfer = () => cgearChamferFrameStyles(themeStyle(), 5).outer;
  const chipChamfer = () => cgearChamferFrameStyles(themeStyle(), 4).outer;

  return (
    <If when={props.stash.stashPanelOpen()}>
      <Card
        testID="composer-stashed-drafts"
        style={cardChamfer()}
        class={
          props.isCGear
            ? "gap-1.5 rounded-none border border-border/85 bg-muted/30 px-2.5 py-2 shadow-none"
            : "gap-1.5 rounded-xl border-border/70 bg-muted/30 px-2.5 py-2 shadow-none"
        }
      >
        <View class="flex-row items-center justify-between gap-2">
          <View class="flex-row items-center gap-1.5">
            <UiIcon name="bookmark" class="size-3 shrink-0 tint-muted-foreground" />
            <Text class="text-xs font-medium text-muted-foreground">
              {`Stashed drafts (${props.stash.stashedDrafts().length})`}
            </Text>
          </View>
          <View class="flex-row items-center gap-1">
            <If when={props.canStashCurrent}>
              <UiButton
                size="xs"
                variant="secondary"
                label="Stash current"
                onPress={() => void props.stash.stashDraft()}
                testID="composer-stash-current"
              />
            </If>
            <UiIconButton
              icon="x"
              size="xs"
              accessibilityLabel="Close stash panel"
              onPress={() => props.stash.closeStashPanel(true)}
            />
          </View>
        </View>
        <If when={props.stash.stashedDrafts().length === 0}>
          <Empty class="py-2">
            <EmptyHeader>
              <EmptyDescription description="Nothing stashed yet." class="text-xs" />
            </EmptyHeader>
          </Empty>
        </If>
        <If when={props.stash.stashedDrafts().length > 0}>
          <Scroll
            ref={(el: ScrollRef | undefined) => props.stash.setStashScroll(el)}
            style={{ maxHeight: STASH_VIEWPORT_HEIGHT }}
            contentClass="gap-1"
          >
            <Each of={props.stash.stashedDrafts()} key={(entry: ComposerStashEntry) => entry.id}>
              {(entry, index) => (
                <View
                  style={rowChamfer()}
                  class={
                    props.isCGear
                      ? "flex-row items-center gap-1.5 rounded-none border px-1.5 py-1"
                      : "flex-row items-center gap-1.5 rounded-lg border px-1.5 py-1"
                  }
                  classList={{
                    "border-ring/60 bg-accent": props.stash.activeStashIndex() === index(),
                    "border-border/70 bg-background/70 hover:bg-accent/50":
                      props.stash.activeStashIndex() !== index(),
                  }}
                >
                  <UiButton
                    variant="ghost"
                    size="xs"
                    selected={props.stash.activeStashIndex() === index()}
                    onPress={() => void props.stash.restoreStashedDraft(entry().id)}
                    accessibilityLabel={`Restore stashed draft: ${stashEntrySnippet(entry())}`}
                    testID={`composer-stashed-draft-${index()}`}
                    class="min-w-0 flex-1 justify-start rounded-sm px-1 py-0.5 hover:bg-transparent hover:opacity-85"
                    contentClass="relative flex-1 min-w-0 flex-row items-center justify-start gap-1.5"
                  >
                    {() => {
                      const previewParts = () => extractAssistantCitationPreview(entry().prompt);
                      const hasCitations = () => previewParts().citations.length > 0;
                      return (
                        <View class="min-w-0 flex-1 flex-row items-center gap-1.5">
                          <If when={hasCitations()}>
                            <Each
                              of={previewParts().citations.slice(0, 2)}
                              key={(cit, cIdx) => `${cit.messageId}:${cit.start}:${cIdx}`}
                            >
                              {(cit, cIdx) => (
                                <View
                                  testID={`stashed-citation-chip-${index()}-${cIdx()}`}
                                  style={chipChamfer()}
                                  class={
                                    props.isCGear
                                      ? "max-w-36 shrink-0 flex-row items-center gap-1 rounded-none border border-border/75 bg-muted/60 px-1.5 py-0.5"
                                      : "max-w-36 shrink-0 flex-row items-center gap-1 rounded-sm border border-border/70 bg-muted/60 px-1.5 py-0.5"
                                  }
                                >
                                  <UiIcon
                                    name="quote"
                                    class="size-2.5 shrink-0 tint-muted-foreground"
                                  />
                                  <Text class="min-w-0 truncate text-[11px] text-muted-foreground">
                                    {assistantCitationChipLabel(cit(), 28)}
                                  </Text>
                                </View>
                              )}
                            </Each>
                            <If when={previewParts().citations.length > 2}>
                              <Text class="shrink-0 font-mono text-[10px] text-muted-foreground">
                                {`+${previewParts().citations.length - 2}`}
                              </Text>
                            </If>
                          </If>
                          <If when={!hasCitations() || previewParts().text !== ""}>
                            <Text class="min-w-0 flex-1 truncate text-xs text-foreground">
                              {hasCitations() ? previewParts().text : stashEntrySnippet(entry())}
                            </Text>
                          </If>
                        </View>
                      );
                    }}
                    <If when={(entry().pendingImageCount ?? 0) > 0}>
                      <Badge
                        variant="secondary"
                        label={`saving ${entry().pendingImageCount} ${entry().pendingImageCount === 1 ? "image" : "images"}…`}
                        class="shrink-0 px-1.5 py-0 text-[10px]"
                      />
                    </If>
                    <If
                      when={
                        !(entry().pendingImageCount ?? 0) &&
                        stashEntryMissingImageCount(entry()) > 0
                      }
                    >
                      <Badge
                        variant="outline"
                        label={`${stashEntryMissingImageCount(entry())} ${stashEntryMissingImageCount(entry()) === 1 ? "image" : "images"} dropped`}
                        class="shrink-0 border-amber-500/30 bg-amber-500/10 px-1.5 py-0 text-[10px] font-medium text-amber-700 dark:text-amber-300"
                      />
                    </If>
                    <If
                      when={
                        hasUploadedStashAttachment(entry()) &&
                        entry().environmentId !== undefined &&
                        entry().environmentId !== props.registry.activeEnvironmentId()
                      }
                    >
                      <Badge
                        variant="outline"
                        label="Other env"
                        class={`shrink-0 px-1.5 py-0 text-[10px] ${SOFT_DANGER_BADGE_CLASS}`}
                      />
                    </If>
                    <If when={entry().attachments.some((att) => att.kind === "image")}>
                      <View class="flex-row items-center gap-0.5 shrink-0">
                        <Each
                          of={entry().attachments.filter((att) => att.kind === "image").slice(0, 3)}
                          key={(att: StashedAttachment) => att.id}
                        >
                          {(att) => (
                            <>
                              <If
                                when={props.attachments.stashAttachmentImageSrc(entry(), att()) !== null}
                              >
                                <Image
                                  src={props.attachments.stashAttachmentImageSrc(entry(), att()) ?? ""}
                                  accessibilityLabel={att().name}
                                  class="size-5 shrink-0 rounded-sm border border-border/70 object-cover"
                                />
                              </If>
                              <If
                                when={props.attachments.stashAttachmentImageSrc(entry(), att()) === null}
                              >
                                <UiIcon
                                  name="file"
                                  class="size-3 shrink-0 tint-muted-foreground"
                                />
                              </If>
                            </>
                          )}
                        </Each>
                      </View>
                    </If>
                    <If when={stashEntryFileCount(entry()) > 0}>
                      <Badge
                        variant="secondary"
                        class="shrink-0 gap-0.5 rounded px-1 py-0 font-mono text-[10px]"
                      >
                        <UiIcon name="file" class="size-3 shrink-0 text-current" />
                        <Text>{`${stashEntryFileCount(entry())}`}</Text>
                      </Badge>
                    </If>
                  </UiButton>
                  <Tooltip
                    side="top"
                    delayDuration={400}
                    trigger={
                      <UiIconButton
                        icon="x"
                        size="xs"
                        accessibilityLabel="Delete stashed draft"
                        testID={`composer-delete-stashed-${index()}`}
                        onPress={() => void props.stash.deleteStashedDraft(entry().id)}
                      />
                    }
                  >
                    <TooltipContent text="Delete" />
                  </Tooltip>
                </View>
              )}
            </Each>
          </Scroll>
        </If>
      </Card>
    </If>
  );
}
