import { computed, effect, signal, untracked } from "nsh";

/**
 * A one-shot request to jump somewhere, such as a right panel surface or a
 * Timeline item. `nonce` is unique per request, so asking for the same target
 * twice still runs twice.
 */
export interface JumpRequest<T> {
  readonly target: T;
  readonly nonce: number;
}

/** The thread a request was sent from. Requests never run in another one. */
export interface JumpScope {
  readonly environmentId: string | null;
  readonly threadId: string | null;
}

/**
 * Holds at most one pending jump request. The newest request replaces an
 * unhandled one. A request stays pending until a consumer calls `handled`, so a
 * request sent while its consumer is unmounted runs once the consumer mounts.
 * Changing `scope` (switching threads) drops the pending request.
 */
export function createJumpChannel<T>(scope: () => JumpScope) {
  let lastNonce = 0;
  const pending = signal<(JumpRequest<T> & { readonly scope: JumpScope }) | null>(null);
  const sameScope = (a: JumpScope, b: JumpScope) =>
    a.environmentId === b.environmentId && a.threadId === b.threadId;
  const current = computed<JumpRequest<T> | null>(() => {
    const entry = pending();
    return entry !== null && sameScope(entry.scope, scope()) ? entry : null;
  });
  effect(() => {
    const now = scope();
    const entry = untracked(() => pending());
    if (entry !== null && !sameScope(entry.scope, now)) pending.set(null);
  });
  return {
    current,
    request(target: T): void {
      lastNonce += 1;
      pending.set({ target, nonce: lastNonce, scope: untracked(scope) });
    },
    /** Marks one request done. A newer pending request is kept. */
    handled(nonce: number): void {
      if (untracked(() => pending())?.nonce === nonce) pending.set(null);
    },
  };
}
