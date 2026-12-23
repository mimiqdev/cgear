import type { VcsStatusSnapshot, WsServerFrame } from "../contracts";
import type { RpcWebSocket } from "./rpcClient";

type Socket = Pick<RpcWebSocket, "subscribeVcsStatus" | "unsubscribeVcsStatus">;
type Frame = Extract<WsServerFrame, { type: "vcsStatus" }>;
type Listener = (value: VcsStatusSnapshot | null) => void;
type Target = { id: string; listeners: Set<Listener>; latest: VcsStatusSnapshot | null };

// One subscription per thread per environment. Null releases the UI to HTTP fallback.
export class VcsStatusStreams {
  private socket: Socket | null = null;
  private targets = new Map<string, Target>();
  private sequence = 0;

  private publish(target: Target, snapshot: VcsStatusSnapshot | null) {
    target.latest = snapshot;
    for (const send of [...target.listeners]) send(snapshot);
  }

  private subscribe(threadId: string, target: Target) {
    const socket = this.socket;
    if (!socket) return;
    const id = String(++this.sequence);
    target.id = id;
    void socket.subscribeVcsStatus(threadId, id).catch(() => {
      if (socket === this.socket && target.id === id) this.publish(target, null);
    });
  }

  connect(socket: Socket) {
    if (this.socket === socket) return;
    if (this.socket) this.disconnect(this.socket);
    this.socket = socket;
    for (const [threadId, target] of this.targets) this.subscribe(threadId, target);
  }

  disconnect(socket: Socket) {
    if (this.socket !== socket) return;
    this.socket = null;
    for (const target of this.targets.values()) {
      target.id = "";
      this.publish(target, null);
    }
  }

  reset() {
    if (this.socket) this.disconnect(this.socket);
    this.targets.clear();
  }

  watch(threadId: string, listener: Listener) {
    const target: Target = this.targets.get(threadId) ?? { id: "", listeners: new Set(), latest: null };
    const send: Listener = snapshot => listener(snapshot);
    target.listeners.add(send);
    if (!this.targets.has(threadId)) {
      this.targets.set(threadId, target);
      this.subscribe(threadId, target);
    } else if (target.latest) send(target.latest);
    return () => {
      if (!target.listeners.delete(send) || target.listeners.size || this.targets.get(threadId) !== target) return;
      this.targets.delete(threadId);
      if (target.id) void this.socket?.unsubscribeVcsStatus(threadId, target.id).catch(() => undefined);
    };
  }

  apply(frame: Frame) {
    const target = this.targets.get(frame.threadId);
    if (!this.socket || !target?.id || frame.subscriptionId !== target.id) return;
    this.publish(target, frame.snapshot);
  }
}
