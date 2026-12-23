import { mount } from "nsh";
import { Window } from "nsh/desktop";

import { clientRegistry } from "./runtime/registry";
import { bindHostWakeups } from "./runtime/hostWakeups";
import { Workspace } from "./ui/Workspace";

function App() {
  bindHostWakeups(reason => clientRegistry.notifyWakeup(reason));
  return (
    <Window
      id="main"
      title="c-gear"
      defaultSize={{ width: 1200, height: 800 }}
      minSize={{ width: 760, height: 520 }}
    >
      <Workspace />
    </Window>
  );
}

mount(App);

export default App;
