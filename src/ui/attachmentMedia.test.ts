import { expect, test } from "nsh/test";

import {
  clearRegisteredServerPublicKey,
  registerServerPublicKey,
  type AttachmentBytesResult,
} from "../runtime";
import {
  bytesToBase64,
  createAttachmentImageCache,
  type AttachmentMediaRegistry,
} from "./attachmentMedia";

const PNG_HEADER = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

function waitForMicrotasks(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 0));
}

test("bytesToBase64 emits standard padded base64", () => {
  expect(bytesToBase64(new Uint8Array([]))).toBe("");
  expect(bytesToBase64(new Uint8Array([0xfb]))).toBe("+w==");
  expect(bytesToBase64(new Uint8Array([0xfb, 0xff]))).toBe("+/8=");
  expect(bytesToBase64(new Uint8Array([0xfb, 0xff, 0xfe]))).toBe("+//+");
  expect(bytesToBase64(PNG_HEADER)).toBe("iVBORw0KGgo=");
});

test("pinned environment fetches image bytes via fetchAttachmentBytes and caches data URI", async () => {
  const cache = createAttachmentImageCache();
  let fetchCalls = 0;
  let urlCalls = 0;
  const registry: AttachmentMediaRegistry = {
    getConnection: () => ({
      saved: {
        host: "127.0.0.1",
        port: 7319,
        useTls: false,
        serverPublicKey: "pinned-pub-key",
      },
    }),
    fetchAttachmentBytes: async (_envId, _attId): Promise<AttachmentBytesResult> => {
      fetchCalls += 1;
      return {
        bytes: PNG_HEADER,
        contentType: "image/png; charset=binary",
      };
    },
    attachmentUrl: () => {
      urlCalls += 1;
      return "http://127.0.0.1:7319/api/attachments/att-1?token=secret";
    },
  };

  expect(cache.resolve(registry, "env-1", "att-1", "image/jpeg")).toBeNull();
  // Calling again while in-flight does not trigger a duplicate fetch.
  expect(cache.resolve(registry, "env-1", "att-1", "image/jpeg")).toBeNull();
  await waitForMicrotasks();

  expect(cache.resolve(registry, "env-1", "att-1", "image/jpeg")).toBe(
    "data:image/png;base64,iVBORw0KGgo=",
  );
  // Subsequent re-renders hit the in-memory cache.
  expect(cache.resolve(registry, "env-1", "att-1", "image/jpeg")).toBe(
    "data:image/png;base64,iVBORw0KGgo=",
  );
  expect(fetchCalls).toBe(1);
  expect(urlCalls).toBe(0);
});

test("environment pinned only via registerServerPublicKey avoids attachmentUrl and falls back to attachment mimeType", async () => {
  const baseUrl = "http://10.0.0.42:7319";
  registerServerPublicKey(baseUrl, "registered-pub-key");
  try {
    const cache = createAttachmentImageCache();
    let fetchCalls = 0;
    let urlCalls = 0;
    const registry: AttachmentMediaRegistry = {
      getConnection: () => ({
        saved: {
          host: "10.0.0.42",
          port: 7319,
          useTls: false,
        },
      }),
      fetchAttachmentBytes: async () => {
        fetchCalls += 1;
        return {
          bytes: PNG_HEADER,
          contentType: "application/octet-stream",
        };
      },
      attachmentUrl: () => {
        urlCalls += 1;
        return `${baseUrl}/api/attachments/att-2?token=secret`;
      },
    };

    expect(cache.resolve(registry, "env-2", "att-2", "image/png")).toBeNull();
    await waitForMicrotasks();

    expect(cache.resolve(registry, "env-2", "att-2", "image/png")).toBe(
      "data:image/png;base64,iVBORw0KGgo=",
    );
    expect(fetchCalls).toBe(1);
    expect(urlCalls).toBe(0);
  } finally {
    clearRegisteredServerPublicKey(baseUrl);
  }
});

test("pinned environment never falls back to attachmentUrl when fetchAttachmentBytes fails", async () => {
  const cache = createAttachmentImageCache();
  let fetchCalls = 0;
  let urlCalls = 0;
  const registry: AttachmentMediaRegistry = {
    getConnection: () => ({
      saved: {
        host: "127.0.0.1",
        port: 7319,
        useTls: false,
        serverPublicKey: "pinned-pub-key",
      },
    }),
    fetchAttachmentBytes: async () => {
      fetchCalls += 1;
      throw new Error("boom");
    },
    attachmentUrl: () => {
      urlCalls += 1;
      return "http://127.0.0.1:7319/api/attachments/att-fail?token=secret";
    },
  };

  expect(cache.resolve(registry, "env-1", "att-fail", "image/png")).toBeNull();
  await waitForMicrotasks();
  expect(cache.resolve(registry, "env-1", "att-fail", "image/png")).toBeNull();
  expect(fetchCalls).toBe(1);
  expect(urlCalls).toBe(0);
});

test("unpinned environment keeps using attachmentUrl directly", () => {
  const cache = createAttachmentImageCache();
  let fetchCalls = 0;
  let urlCalls = 0;
  const registry: AttachmentMediaRegistry = {
    getConnection: () => ({
      saved: {
        host: "127.0.0.1",
        port: 7319,
        useTls: false,
      },
    }),
    fetchAttachmentBytes: async () => {
      fetchCalls += 1;
      return { bytes: PNG_HEADER, contentType: "image/png" };
    },
    attachmentUrl: () => {
      urlCalls += 1;
      return "http://127.0.0.1:7319/api/attachments/att-plain?token=tok";
    },
  };

  expect(cache.resolve(registry, "env-plain", "att-plain", "image/png")).toBe(
    "http://127.0.0.1:7319/api/attachments/att-plain?token=tok",
  );
  expect(fetchCalls).toBe(0);
  expect(urlCalls).toBe(1);
});
