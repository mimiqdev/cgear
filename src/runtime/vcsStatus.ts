import type { WsServerFrame } from "../contracts";
import type { RpcWebSocket } from "./rpcClient";

type Listener<T> = (value: T | null) => void;
type Target<T> = { id: string; listeners: Set<Listener<T>>; latest: T | null };
type Action<S> = (socket: S, thread: string, id: string) => Promise<void>;

class SnapshotStreams<Socket, Frame extends { threadId: string; subscriptionId: string; snapshot: unknown }> {
  constructor(private start: Action<Socket>, private stop: Action<Socket>) {}
  private socket: Socket | null = null;
  private targets = new Map<string, Target<Frame["snapshot"]>>();
  private sequence = 0;

  private publish(target: Target<Frame["snapshot"]>, snapshot: Frame["snapshot"] | null) {
    target.latest = snapshot;
    for (const send of [...target.listeners]) send(snapshot);
  }

  private subscribe(threadId: string, target: Target<Frame["snapshot"]>) {
    const socket = this.socket;
    if (!socket) return;
    const id = String(++this.sequence);
    target.id = id;
    void this.start(socket, threadId, id).catch(() => {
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

  watch(threadId: string, listener: Listener<Frame["snapshot"]>) {
    const target: Target<Frame["snapshot"]> = this.targets.get(threadId) ?? { id: "", listeners: new Set(), latest: null };
    const send: Listener<Frame["snapshot"]> = snapshot => listener(snapshot);
    target.listeners.add(send);
    if (!this.targets.has(threadId)) {
      this.targets.set(threadId, target);
      this.subscribe(threadId, target);
    } else if (target.latest) send(target.latest);
    return () => {
      if (!target.listeners.delete(send) || target.listeners.size || this.targets.get(threadId) !== target) return;
      this.targets.delete(threadId);
      if (target.id && this.socket) void this.stop(this.socket, threadId, target.id).catch(() => undefined);
    };
  }

  apply(frame: Frame) {
    const target = this.targets.get(frame.threadId);
    if (!this.socket || !target?.id || frame.subscriptionId !== target.id) return false;
    this.publish(target, frame.snapshot);
    return true;
  }
}

export class VcsBranchStreams extends SnapshotStreams<
  Pick<RpcWebSocket, "subscribeVcsBranch" | "unsubscribeVcsBranch">,
  Extract<WsServerFrame, { type: "vcsBranch" }>
> {
  constructor() {
    super((socket, thread, id) => socket.subscribeVcsBranch(thread, id),
      (socket, thread, id) => socket.unsubscribeVcsBranch(thread, id));
  }
}

export class VcsStatusStreams extends SnapshotStreams<
  Pick<RpcWebSocket, "subscribeVcsStatus" | "unsubscribeVcsStatus">,
  Extract<WsServerFrame, { type: "vcsStatus" }>
> {
  private revisions = new Map<string, Set<(value: number) => void>>();

  // Observers never start a detailed status subscription or a network fetch.
  observeRefs(threadId: string, notify: (revision: number) => void) {
    const listeners = this.revisions.get(threadId) ?? new Set<(value: number) => void>();
    let seen: number | undefined;
    const onRevision = (value: number) => {
      if (seen === value) return;
      seen = value;
      notify(value);
    };
    listeners.add(onRevision);
    this.revisions.set(threadId, listeners);
    return () => {
      listeners.delete(onRevision);
      if (!listeners.size && this.revisions.get(threadId) === listeners) this.revisions.delete(threadId);
    };
  }

  override apply(frame: Extract<WsServerFrame, { type: "vcsStatus" }>) {
    if (!super.apply(frame)) return false;
    const revision = frame.snapshot?.branches.refsRevision;
    if (revision !== undefined) {
      for (const notify of this.revisions.get(frame.threadId) ?? []) notify(revision);
    }
    return true;
  }

  override reset() {
    this.revisions.clear();
    super.reset();
  }

  constructor() {
    super((socket, thread, id) => socket.subscribeVcsStatus(thread, id),
      (socket, thread, id) => socket.unsubscribeVcsStatus(thread, id));
  }
}

export class PullRequestStreams extends SnapshotStreams<
  Pick<RpcWebSocket, "subscribePullRequest" | "unsubscribePullRequest">,
  Extract<WsServerFrame, { type: "pullRequestStatus" }>
> {
  constructor() {
    super((socket, thread, id) => socket.subscribePullRequest(thread, id),
      (socket, thread, id) => socket.unsubscribePullRequest(thread, id));
  }
}
