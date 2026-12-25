import { computed, Scroll, Text, View } from "nsh";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
  Kbd,
  Separator,
} from "nsh-shadcn";

import {
  VIM_CHEAT_SHEET_SECTIONS,
  vimModeLabel,
  WHICH_KEY_GROUPS,
  type VimModeStore,
} from "./vimMode";

export interface VimModeOverlayProps {
  vimMode: VimModeStore;
}

export function VimModeOverlay(props: VimModeOverlayProps) {
  const activeGroup = computed(() => {
    const prefix = props.vimMode.pendingPrefix();
    return prefix !== null ? WHICH_KEY_GROUPS[prefix] : null;
  });

  const statusDotClass = computed(() => {
    switch (props.vimMode.mode()) {
      case "insert":
        return "bg-emerald-500";
      case "terminal":
        return "bg-amber-500";
      case "normal":
        return "bg-primary";
    }
  });

  const modeText = computed(() =>
    vimModeLabel(props.vimMode.mode(), props.vimMode.activePane()),
  );

  const pendingOrLastText = computed(() => {
    const count = props.vimMode.pendingCount();
    const prefix = props.vimMode.pendingPrefix();
    if (count !== "" || prefix !== null) {
      return `${count}${prefix ?? ""}_`;
    }
    return props.vimMode.lastCommand();
  });

  return (
    <If when={props.vimMode.enabled()}>
      <View class="absolute right-3 bottom-3 z-40 items-end gap-2" testID="vim-mode-overlay">
        <If when={props.vimMode.whichKeyOpen() && activeGroup() !== null}>
          {() => {
            const group = computed(() => activeGroup()!);
            return (
              <View
                testID="vim-which-key"
                class="w-72 rounded-lg border border-border bg-card/95 p-3 shadow-lg gap-2"
              >
                <View class="flex-row items-center justify-between gap-2">
                  <View class="flex-row items-center gap-1.5">
                    <Kbd key={group().prefix} class="h-5 min-w-5 px-1.5 font-mono text-[11px]" />
                    <Text class="text-xs font-medium text-foreground">
                      {`· ${group().title}`}
                    </Text>
                  </View>
                  <View class="flex-row items-center gap-1">
                    <Kbd key="Esc" class="h-4 px-1 font-mono text-[10px]" />
                    <Text class="text-[10px] text-muted-foreground">Cancel</Text>
                  </View>
                </View>
                <Separator />
                <View class="flex-row flex-wrap gap-y-1.5">
                  <Each of={group().entries} key={(entry) => entry.key}>
                    {(entry) => (
                      <View class="w-1/2 flex-row items-center gap-1.5 pr-2">
                        <Kbd key={entry().key} class="h-5 min-w-5 px-1 font-mono text-[10px]" />
                        <Text class="flex-1 min-w-0 truncate text-xs text-muted-foreground">
                          {entry().label}
                        </Text>
                      </View>
                    )}
                  </Each>
                </View>
              </View>
            );
          }}
        </If>

        <View
          role="button"
          focusable
          testID="vim-mode-pill"
          accessibilityLabel={`${modeText()}. Open Vim cheat sheet`}
          onPress={() => props.vimMode.cheatSheetOpen.update((open) => !open)}
          class="h-6 px-2.5 rounded-full border border-border bg-card/95 shadow-sm flex-row items-center gap-1.5 hover:bg-accent/80 focus-visible:ring-2 focus-visible:ring-ring"
        >
          <View class={`size-1.5 rounded-full shrink-0 ${statusDotClass()}`} />
          <Text class="font-mono text-[11px] font-medium text-foreground">
            {modeText()}
          </Text>
          <If when={pendingOrLastText() !== null}>
            <Text
              testID="vim-mode-cmd"
              class="font-mono text-[11px] text-muted-foreground pl-1"
            >
              {pendingOrLastText() ?? ""}
            </Text>
          </If>
        </View>

        <Dialog
          open={props.vimMode.cheatSheetOpen()}
          onOpenChange={({ open }) => props.vimMode.cheatSheetOpen.set(open)}
        >
          <DialogContent
            class="max-w-lg bg-popover p-6 gap-4"
            accessibilityLabel="Vim keybindings cheat sheet"
            testID="vim-cheat-sheet-dialog"
          >
            <View class="flex-col gap-3" style={{ height: 480 }}>
              <DialogHeader>
                <DialogTitle text="Vim Mode Cheat Sheet" />
                <DialogDescription text="Modal keyboard navigation across Sidebar, Timeline, and Right Panel. Press ? to toggle or Esc to close." />
              </DialogHeader>
              <Scroll
                class="flex-1 min-h-0"
                style={{ height: 420 }}
                contentClass="gap-4 pr-2 pb-2"
                testID="vim-cheat-sheet-scroll"
              >
                <Each of={VIM_CHEAT_SHEET_SECTIONS} key={(section) => section.id}>
                  {(section) => (
                    <View class="gap-2">
                      <Text class="text-xs font-semibold uppercase tracking-wider text-muted-foreground">
                        {section().title}
                      </Text>
                      <View class="rounded-md border border-border bg-card/60">
                        <Each of={section().entries} key={(entry) => entry.label}>
                          {(entry, index) => (
                            <View>
                              <If when={index() > 0}>
                                <Separator />
                              </If>
                              <View class="flex-row items-center justify-between gap-3 px-3 py-2">
                                <Text class="flex-1 min-w-0 text-xs text-foreground">
                                  {entry().label}
                                </Text>
                                <View class="shrink-0 flex-row items-center gap-1">
                                  <Each of={entry().keys} key={(key) => key}>
                                    {(key) => (
                                      <Kbd
                                        key={key()}
                                        class="h-5 min-w-5 px-1.5 font-mono text-[10px]"
                                      />
                                    )}
                                  </Each>
                                </View>
                              </View>
                            </View>
                          )}
                        </Each>
                      </View>
                    </View>
                  )}
                </Each>
              </Scroll>
            </View>
          </DialogContent>
        </Dialog>
      </View>
    </If>
  );
}
