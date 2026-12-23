import type { WsServerFrame } from "../contracts";
import type { RpcWebSocket } from "./rpcClient";

export type OutputFrame = Extract<WsServerFrame, { type: "commandOutput" }>;
type Transport = Pick<RpcWebSocket, "subscribeCommandOutput" | "unsubscribeCommandOutput">;
type Listener = (output: OutputFrame) => void;

interface Target {
  threadId: string;
  itemId: string;
  latest?: OutputFrame;
  listeners: Set<Listener>;
}

// Owned by the environment store so an in-place re-pair keeps mounted rows.
export class CommandOutputStreams {
  private socket: Transport | null = null;
  private targets = new Map<string, Target>();

  connect(socket: Transport): void {
    this.socket = socket;
    for (const target of this.targets.values()) this.subscribe(target);
  }

  disconnect(socket: Transport): void {
    if (this.socket === socket) this.socket = null;
  }

  reset(): void {
    this.socket = null;
    this.targets.clear();
  }

  private subscribe(target: Target): void {
    if (target.latest?.running === false) return;
    // The supervisor handles transport failures and reconnects from the last applied frame.
    void this.socket?.subscribeCommandOutput(target.threadId, target.itemId, target.latest?.seq)
      .catch(() => undefined);
  }

  watch(threadId: string, itemId: string, listener: Listener): () => void {
    const key = JSON.stringify([threadId, itemId]);
    const target: Target = this.targets.get(key) ?? { threadId, itemId, listeners: new Set() };
    const notify: Listener = frame => listener(frame);
    target.listeners.add(notify);
    if (!this.targets.has(key)) {
      this.targets.set(key, target);
      this.subscribe(target);
    } else if (target.latest) notify(target.latest);
    return () => {
      if (!target.listeners.delete(notify) || target.listeners.size || this.targets.get(key) !== target) return;
      this.targets.delete(key);
      if (target.latest?.running !== false) {
        void this.socket?.unsubscribeCommandOutput(threadId, itemId).catch(() => undefined);
      }
    };
  }

  apply(frame: OutputFrame): void {
    const target = this.targets.get(JSON.stringify([frame.threadId, frame.itemId]));
    if (!target || !Number.isSafeInteger(frame.seq) || frame.seq < 0 ||
        typeof frame.text !== "string" || typeof frame.running !== "boolean" ||
        typeof frame.truncated !== "boolean" ||
        (frame.kind !== "replace" && frame.kind !== "append")) return;
    const previous = target.latest;
    if (previous && (!previous.running || frame.seq <= previous.seq)) return;
    if (frame.kind === "append" && !previous) return;
    const text = frame.kind === "append" ? previous!.text + frame.text : frame.text;
    // The server replaces the snapshot whenever the beginning of the tail moves.
    if (text.length > 65536) return;
    const next: OutputFrame = { ...frame, text, kind: "replace" };
    target.latest = next;
    for (const notify of target.listeners) notify(next);
  }
}
