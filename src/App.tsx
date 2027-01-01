import {
  cleanup,
  computed,
  effect,
  keyboardFrame,
  mount,
  setTheme,
  signal,
  View,
  windowSize,
} from "nsh";
import { Window } from "nsh/desktop";
import { Toaster } from "nsh-shadcn";

import { createLocalBackendManager } from "./runtime/localBackendManager";
import { clientRegistry } from "./runtime/registry";
import { bindHostWakeups } from "./runtime/hostWakeups";
import "./ui/fonts";
import { setActiveThemeStyle, themeForStyle } from "./ui/cgearTheme";
import { createDesktopMenuBridge, installDesktopLifecycle } from "./ui/desktopShell";
import { resolveKeyboardBottomInset } from "./ui/keyboardInset";
import { hydrateUiStorage } from "./ui/nshPersistence";
import { Workspace } from "./ui/Workspace";

function App() {
  const mainWindowOpen = signal(true);
  const keyboardBottomInset = computed(() =>
    resolveKeyboardBottomInset(keyboardFrame(), windowSize()),
  );
  void hydrateUiStorage();
  const localBackendManager = createLocalBackendManager(clientRegistry);
  const menuBridge = createDesktopMenuBridge({
    includeLocalServer: localBackendManager.isSupported,
  });
  bindHostWakeups(reason => clientRegistry.notifyWakeup(reason));
  effect(() => {
    const style = clientRegistry.themeStyle();
    setActiveThemeStyle(style);
    setTheme(themeForStyle(style));
  });
  if (localBackendManager.isSupported) {
    void localBackendManager.start();
  }
  cleanup(
    installDesktopLifecycle({
      actions: menuBridge.actions,
      setMainWindowOpen: (open) => mainWindowOpen.set(open),
      onQuit: () => localBackendManager.handleAppQuit(),
    }),
  );
  return (
    <Window
      id="main"
      open={mainWindowOpen()}
      onOpenChange={({ open }) => mainWindowOpen.set(open)}
      title="c-gear"
      titleBar={{ style: "hidden", height: 40, controls: "system" }}
      restoreBounds={true}
      defaultSize={{ width: 1280, height: 820 }}
      minSize={{ width: 760, height: 520 }}
    >
      <View
        class="flex-1 bg-background text-foreground"
        style={{ paddingBottom: keyboardBottomInset() }}
      >
        <Workspace
          localBackendManager={localBackendManager}
          onRegisterDesktopMenuActions={(actions) => menuBridge.register(actions)}
        />
        <Toaster position="bottom-right" />
      </View>
    </Window>
  );
}

mount(App);

export default App;
