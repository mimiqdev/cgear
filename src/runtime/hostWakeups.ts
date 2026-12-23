import { effect, lifecycle, network, untracked, wakeCount } from "nsh";
import type { ConnectionWakeupReason } from "./supervisor";

/** Bind once in the application scope. Focus alone does not imply suspension. */
export function bindHostWakeups(notify: (reason: ConnectionWakeupReason) => void): void {
  let previous = { state: lifecycle(), link: network(), wakes: wakeCount() };
  effect(() => {
    const state = lifecycle();
    const link = network();
    const wakes = wakeCount();
    const before = previous;
    previous = { state, link, wakes };
    if (!link.online) return;
    untracked(() => {
      if (wakes !== before.wakes) notify("application-active-long");
      else if (!before.link.online) notify("network-online");
      else if (link.kind !== before.link.kind) notify("network-changed");
      else if (before.state === "background" && state !== "background") notify("application-active");
    });
  });
}
