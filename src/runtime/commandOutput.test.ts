import { expect, test } from "nsh/test";
import { CommandOutputStreams, type OutputFrame } from "./commandOutput";

const start: OutputFrame = {
  type: "commandOutput", threadId: "a:b", itemId: "c", seq: 4, kind: "replace",
  text: "start", truncated: false, running: true,
};

function transport() {
  const calls: string[] = [];
  return {
    calls,
    async subscribeCommandOutput(thread: string, item: string, after?: number) {
      calls.push(JSON.stringify([thread, item, after ?? null]));
    },
    async unsubscribeCommandOutput(thread: string, item: string) {
      calls.push(JSON.stringify([thread, item]));
    },
  };
}

test("expanded command rows share an environment stream and reconnect from the applied sequence", () => {
  const outputs = new CommandOutputStreams();
  const first = transport();
  const second = transport();
  const seen: string[] = [];
  const stop = outputs.watch("a:b", "c", frame => seen.push(frame.text));
  outputs.connect(first);
  outputs.apply({ ...start, threadId: "a", itemId: "b:c" });
  outputs.apply(start);
  const shared: string[] = [];
  const release = outputs.watch("a:b", "c", frame => shared.push(frame.text));
  outputs.apply({ ...start, seq: 8, kind: "append", text: "中" });
  outputs.apply({ ...start, seq: 8, kind: "append", text: "duplicate" });
  stop();
  stop();
  expect(first.calls).toEqual(['["a:b","c",null]']);
  outputs.connect(second);
  outputs.disconnect(first);
  outputs.apply({ ...start, seq: 9, truncated: true, text: "new tail" });
  release();
  outputs.apply({ ...start, seq: 10, text: "late" });
  expect(second.calls).toEqual(['["a:b","c",8]', '["a:b","c"]']);
  expect(seen).toEqual(["start", "start中"]);
  expect(shared).toEqual(["start", "start中", "new tail"]);
});

test("terminal output is stable and reset isolates replacement subscriptions", () => {
  const outputs = new CommandOutputStreams();
  const socket = transport();
  const seen: string[] = [];
  outputs.connect(socket);
  const stop = outputs.watch("a:b", "c", frame => seen.push(frame.text));
  outputs.apply({ ...start, kind: "append" });
  outputs.apply({ ...start, running: false, text: "done" });
  outputs.apply({ ...start, seq: 10 });
  outputs.connect(socket);
  expect(socket.calls.length).toBe(1);
  outputs.reset();
  outputs.connect(socket);
  const next = outputs.watch("a:b", "c", frame => seen.push(frame.text));
  stop();
  outputs.apply(start);
  next();
  expect(seen).toEqual(["done", "start"]);
  expect(socket.calls.length).toBe(3);
});
