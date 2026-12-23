import { test, expect } from "nsh/test";
import { resolvePreviewTarget } from "./previewTarget";

test("loopback requests follow the paired private host and retain path, query and fragment", () => {
  expect(resolvePreviewTarget("https://localhost:4000/app?q=a#b", "192.168.2.6", 8080)?.url)
    .toBe("https://192.168.2.6:4000/app?q=a#b");
  expect(resolvePreviewTarget("0.0.0.0:3000", "::1", 8080)?.origin).toBe("http://[::1]:3000");
  expect(resolvePreviewTarget("localhost:3000", "127.0.0.1", 8080)?.url).toBe("http://127.0.0.1:3000/");
});
test("preview rejects other hosts, credentials, control port and unroutable environments", () => {
  for (const address of ["localhost:8080", "localhost:0", "localhost:65536", "https://user@localhost:3000",
    "file:///tmp", "localhost:3000\\bad", "other:3000", "192.168.1.6:3000"]) {
    expect(resolvePreviewTarget(address, "10.0.0.1", 8080)).toBe(null);
  }
  expect(resolvePreviewTarget("localhost:3000", "203.0.113.4", 8080)).toBe(null);
});
