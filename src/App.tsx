import { cleanup, mount, signal } from "nsh";
import { Window } from "nsh/desktop";

import { clientRegistry } from "./runtime/registry";
import { bindHostWakeups } from "./runtime/hostWakeups";
import { createDesktopMenuBridge, installDesktopLifecycle } from "./ui/desktopShell";
import { Workspace } from "./ui/Workspace";

function App() {
  const mainWindowOpen = signal(true);
  const menuBridge = createDesktopMenuBridge();
  bindHostWakeups(reason => clientRegistry.notifyWakeup(reason));
  cleanup(
    installDesktopLifecycle({
      actions: menuBridge.actions,
      setMainWindowOpen: (open) => mainWindowOpen.set(open),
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
      <Workspace onRegisterDesktopMenuActions={(actions) => menuBridge.register(actions)} />
    </Window>
  );
}

mount(App);

export default App;
