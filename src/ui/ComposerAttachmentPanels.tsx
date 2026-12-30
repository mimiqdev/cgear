// Attachment picker panel and staged attachments strip for ChatComposer.

import { Text, View } from "nsh";
import { Input } from "nsh/base";
import {
  Attachment,
  AttachmentActions,
  AttachmentContent,
  AttachmentDescription,
  AttachmentGroup,
  AttachmentMedia,
  AttachmentTitle,
  AttachmentTrigger,
  Card,
  Spinner,
  Tabs,
  TabsList,
  TabsTrigger,
  Tooltip,
  TooltipContent,
} from "nsh-shadcn";

import type { ChatAttachment } from "../contracts";
import { classifyMediaKind, mediaKindIconName } from "./attachmentMedia";
import { MAX_ATTACHMENT_BYTES, attachmentStatusLabel } from "./composerAttachments";
import {
  hasImagePreview,
  toAttachmentState,
  type ComposerAttachmentsController,
} from "./composerAttachmentsController";
import { HoverButton, UiIcon, UiIconButton } from "./icons";
import { formatBytes } from "./logic";
import {
  COMPACT_TABS_LIST_CLASS,
  COMPACT_TABS_TRIGGER_CLASS,
  UiButton,
  UiErrorBanner,
} from "./primitives";

export interface ComposerAttachPanelProps {
  controller: ComposerAttachmentsController;
  isCGear: boolean;
}

export function ComposerAttachPanel(props: ComposerAttachPanelProps) {
  return (
    <If when={props.controller.attachPanelOpen()}>
      <Card
        testID="composer-attach-panel"
        class={
          props.isCGear
            ? "gap-2 rounded-[2px] border-border/85 bg-popover p-2.5 shadow-none"
            : "gap-2 rounded-xl border-border/80 bg-popover p-2.5 shadow-sm"
        }
      >
        <View class="flex-row items-center gap-1">
          <Tabs
            value={props.controller.attachTab()}
            onValueChange={({ value }) => {
              if (value === "file" || value === "image") {
                props.controller.attachTab.set(value);
                props.controller.attachError.set(null);
              }
            }}
          >
            <TabsList class={COMPACT_TABS_LIST_CLASS} accessibilityLabel="Attachment source">
              <TabsTrigger value="file" label="Workspace file" class={COMPACT_TABS_TRIGGER_CLASS} />
              <TabsTrigger
                value="image"
                label="Image data URL / base64"
                class={COMPACT_TABS_TRIGGER_CLASS}
              />
            </TabsList>
          </Tabs>
          <View class="flex-1" />
          <Tooltip
            side="top"
            delayDuration={400}
            trigger={
              <UiIconButton
                icon="x"
                size="xs"
                accessibilityLabel="Close attach panel"
                onPress={() => props.controller.attachPanelOpen.set(false)}
              />
            }
          >
            <TooltipContent text="Close" />
          </Tooltip>
        </View>

        <If when={props.controller.attachTab() === "file"}>
          <View class="gap-1.5">
            <View class="flex-row flex-wrap items-center gap-2">
              <UiButton
                size="xs"
                variant="secondary"
                label="Choose files"
                accessibilityLabel="Choose files to attach"
                onPress={props.controller.pickFiles}
                testID="composer-pick-files"
              />
              <Text class="min-w-0 flex-1 text-xs text-muted-foreground">
                {`PDF, Office, text, code, or images up to ${formatBytes(MAX_ATTACHMENT_BYTES)}`}
              </Text>
            </View>
            <View class="flex-row items-center gap-2">
              <Input
                value={props.controller.attachFilePath()}
                onChange={({ value }) => props.controller.attachFilePath.set(value)}
                onSubmit={props.controller.addFileAttachment}
                placeholder="src/ui/Timeline.tsx"
                autoCapitalize="none"
                autoCorrect={false}
                submitBehavior="submit"
                testID="composer-attach-file-input"
                class="flex-1 min-w-0 rounded-md border border-input bg-background px-2.5 py-1 text-xs font-mono text-foreground placeholder:text-muted-foreground"
              />
              <UiButton
                size="xs"
                variant="secondary"
                label="Add file"
                onPress={props.controller.addFileAttachment}
                testID="composer-attach-file-add"
              />
            </View>
          </View>
        </If>

        <If when={props.controller.attachTab() === "image"}>
          <View class="gap-1.5">
            <View class="flex-row flex-wrap items-center gap-2">
              <UiButton
                size="xs"
                variant="secondary"
                label="Choose image"
                accessibilityLabel="Choose local image files"
                onPress={props.controller.pickImageFiles}
                testID="composer-pick-image"
              />
              <Text class="min-w-0 flex-1 text-xs text-muted-foreground">
                Pick PNG, JPEG, GIF, or WebP images, or paste a data URL / base64 string
              </Text>
            </View>
            <View class="flex-row flex-wrap items-center gap-2">
              <Input
                value={props.controller.attachImageName()}
                onChange={({ value }) => props.controller.attachImageName.set(value)}
                placeholder="screenshot.png (optional)"
                autoCapitalize="none"
                autoCorrect={false}
                testID="composer-attach-image-name"
                class="min-w-0 flex-1 rounded-md border border-input bg-background px-2.5 py-1 text-xs text-foreground placeholder:text-muted-foreground"
              />
              <Text class="min-w-0 flex-1 text-xs text-muted-foreground">
                Paste a data:image/...;base64,... URL or raw base64 string
              </Text>
            </View>
            <View class="flex-row items-center gap-2">
              <Input
                value={props.controller.attachImageData()}
                onChange={({ value }) => props.controller.attachImageData.set(value)}
                onSubmit={props.controller.addImageAttachment}
                placeholder="data:image/png;base64,iVBORw0KGgo…"
                autoCapitalize="none"
                autoCorrect={false}
                submitBehavior="submit"
                testID="composer-attach-image-input"
                class="flex-1 min-w-0 rounded-md border border-input bg-background px-2.5 py-1 text-xs font-mono text-foreground placeholder:text-muted-foreground"
              />
              <UiButton
                size="xs"
                variant="secondary"
                label="Add image"
                onPress={props.controller.addImageAttachment}
                testID="composer-attach-image-add"
              />
            </View>
          </View>
        </If>

        <UiErrorBanner message={props.controller.attachError()} />
      </Card>
    </If>
  );
}

export interface ComposerAttachmentsStripProps {
  controller: ComposerAttachmentsController;
  composerAttachmentClass: string;
  cgearAttachmentMediaClass: string | undefined;
  cgearAttachmentActionClass: string | undefined;
}

export function ComposerAttachmentsStrip(props: ComposerAttachmentsStripProps) {
  return (
    <If when={props.controller.attachments().length > 0}>
      <AttachmentGroup
        class="flex-row flex-wrap items-center gap-1.5"
        testID="composer-attachments"
      >
        <Each of={props.controller.attachments()} key={(item: ChatAttachment) => item.id}>
          {(item) => (
            <>
              <If
                when={
                  props.controller.attachmentImageSrc(item()) ??
                  (hasImagePreview(item())
                    ? `data:${item().mimeType};base64,${item().dataBase64 ?? ""}`
                    : null)
                }
              >
                {(src) => (
                  <Attachment
                    size="sm"
                    state={toAttachmentState(props.controller.attachmentStatuses()[item().id])}
                    class={props.composerAttachmentClass}
                  >
                    <AttachmentMedia
                      variant="image"
                      src={src()}
                      alt={item().name}
                      class={props.cgearAttachmentMediaClass}
                    />
                    <AttachmentContent>
                      <AttachmentTitle text={item().name} />
                      <If
                        when={attachmentStatusLabel(
                          props.controller.attachmentStatuses()[item().id],
                          item().sizeBytes,
                        )}
                      >
                        {(label) => <AttachmentDescription text={label()} />}
                      </If>
                    </AttachmentContent>
                    <AttachmentActions>
                      <If when={props.controller.attachmentStatuses()[item().id]?.status === "failed"}>
                        <HoverButton
                          variant="ghost"
                          size="icon-xs"
                          accessibilityLabel={`Retry upload for ${item().name}`}
                          onPress={() => props.controller.retryAttachmentUpload(item().id)}
                          class={props.cgearAttachmentActionClass}
                          testID={`composer-retry-attachment-${item().id}`}
                        >
                          <UiIcon name="refresh" class="size-3 shrink-0 text-current" />
                        </HoverButton>
                      </If>
                      <HoverButton
                        variant="ghost"
                        size="icon-xs"
                        accessibilityLabel={`Remove ${item().name}`}
                        onPress={() => props.controller.removeAttachment(item().id)}
                        class={props.cgearAttachmentActionClass}
                      >
                        <UiIcon name="x" class="size-3 shrink-0 text-current" />
                      </HoverButton>
                    </AttachmentActions>
                    <AttachmentTrigger
                      accessibilityLabel={`Preview ${item().name}`}
                      testID={`composer-preview-image-${item().id}`}
                      onPress={() => props.controller.openImagePreview(item().id)}
                    />
                  </Attachment>
                )}
              </If>
              <If
                when={
                  props.controller.attachmentImageSrc(item()) === null &&
                  !hasImagePreview(item())
                }
              >
                <Attachment
                  size="xs"
                  state={toAttachmentState(props.controller.attachmentStatuses()[item().id])}
                  class={props.composerAttachmentClass}
                >
                  <AttachmentMedia
                    variant="icon"
                    class={props.cgearAttachmentMediaClass}
                  >
                    <If
                      when={props.controller.attachmentStatuses()[item().id]?.status === "failed"}
                    >
                      <UiIcon name="alertCircle" class="size-3.5 shrink-0 text-destructive" />
                    </If>
                    <If
                      when={props.controller.attachmentStatuses()[item().id]?.status === "uploading"}
                    >
                      <Spinner class="size-3.5 text-muted-foreground" />
                    </If>
                    <If
                      when={
                        props.controller.attachmentStatuses()[item().id]?.status !== "uploading" &&
                        props.controller.attachmentStatuses()[item().id]?.status !== "failed"
                      }
                    >
                      <UiIcon
                        name={mediaKindIconName(classifyMediaKind(item().mimeType, item().name))}
                        motion={
                          props.controller.attachmentStatuses()[item().id]?.status === "ready"
                            ? "pop"
                            : undefined
                        }
                        class="size-3.5 shrink-0 tint-muted-foreground"
                      />
                    </If>
                  </AttachmentMedia>
                  <AttachmentContent>
                    <AttachmentTitle text={item().name} />
                    <If
                      when={attachmentStatusLabel(
                        props.controller.attachmentStatuses()[item().id],
                        item().sizeBytes,
                      )}
                    >
                      {(label) => <AttachmentDescription text={label()} />}
                    </If>
                  </AttachmentContent>
                  <AttachmentActions>
                    <If when={props.controller.attachmentStatuses()[item().id]?.status === "failed"}>
                      <HoverButton
                        variant="ghost"
                        size="icon-xs"
                        accessibilityLabel={`Retry upload for ${item().name}`}
                        onPress={() => props.controller.retryAttachmentUpload(item().id)}
                        class={props.cgearAttachmentActionClass}
                        testID={`composer-retry-attachment-${item().id}`}
                      >
                        <UiIcon name="refresh" class="size-3 shrink-0 text-current" />
                      </HoverButton>
                    </If>
                    <HoverButton
                      variant="ghost"
                      size="icon-xs"
                      accessibilityLabel={`Remove ${item().name}`}
                      onPress={() => props.controller.removeAttachment(item().id)}
                      class={props.cgearAttachmentActionClass}
                    >
                      <UiIcon name="x" class="size-3 shrink-0 text-current" />
                    </HoverButton>
                  </AttachmentActions>
                  <AttachmentTrigger
                    accessibilityLabel={`Preview ${item().name}`}
                    testID={`composer-preview-attachment-${item().id}`}
                    onPress={() => props.controller.openImagePreview(item().id)}
                  />
                </Attachment>
              </If>
            </>
          )}
        </Each>
      </AttachmentGroup>
    </If>
  );
}
