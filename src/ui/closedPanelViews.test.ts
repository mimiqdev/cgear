import { test, expect } from "nsh/test";
import { createClosedPanelViews, type ClosedPanelView } from "./closedPanelViews";

function fixture() {
  let value: string | null = null;
  const storage = {
    getItem: () => value,
    setItem: (_: string, text: string) => { value = text; },
    removeItem: () => { value = null; },
  };
  return () => createClosedPanelViews(storage);
}

function files(environmentId: string, threadId = "same"): ClosedPanelView {
  return { environmentId, threadId, surface: { id: "files", kind: "files" } };
}

test("global restore retains owner, skips deleted owners, waits for loading and forgets environments", () => {
  const create = fixture();
  const history = create();
  history.remember([files("a:b", "c"), files("a", "b:c"), files("removed"), files("end")]);
  history.forget(files("a:b", "c"));
  history.forgetEnvironment("removed");
  const restored = create();
  expect(restored.take(() => "pending")).toBe(null);
  expect(restored.take(view => view.environmentId === "a" ? "skip" : "restore")).toEqual(files("end"));
  expect(restored.available()).toBe(false);
});

test("history caps at 20 and never persists ephemeral preview or child tabs", () => {
  const create = fixture();
  const history = create();
  for (let i = 0; i < 23; i++) history.remember([files(String(i))]);
  history.remember([
    { ...files("a"), surface: { kind: "thread", threadId: "child", id: "thread:child" } },
    { ...files("a"), surface: { kind: "terminal", id: "terminal" } },
    { ...files("a"), surface: { kind: "preview", id: "preview" } },
  ]);
  const restored = create();
  expect(history.take(() => "restore")?.surface.kind).toBe("thread");
  expect(history.take(() => "restore")?.surface.kind).toBe("preview");
  for (let i = 22; i >= 5; i--) expect(restored.take(() => "restore")).toEqual(files(String(i)));
  expect(restored.available()).toBe(false);
});
