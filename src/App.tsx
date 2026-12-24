import { cleanup, mount, signal } from "nsh";
import { Window } from "nsh/desktop";

import { createLocalBackendManager } from "./runtime/localBackendManager";
import { clientRegistry } from "./runtime/registry";
import { bindHostWakeups } from "./runtime/hostWakeups";
import { createDesktopMenuBridge, installDesktopLifecycle } from "./ui/desktopShell";
import { Workspace } from "./ui/Workspace";

function App() {
  const mainWindowOpen = signal(true);
  const localBackendManager = createLocalBackendManager(clientRegistry);
  const menuBridge = createDesktopMenuBridge({
    includeLocalServer: localBackendManager.isSupported,
  });
  bindHostWakeups(reason => clientRegistry.notifyWakeup(reason));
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
      <Workspace
        localBackendManager={localBackendManager}
        onRegisterDesktopMenuActions={(actions) => menuBridge.register(actions)}
      />
    </Window>
  );
}

mount(App);

export default App;
