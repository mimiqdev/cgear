import { describe, expect, test } from "nsh/test";

import type { FsBrowseEntry, FsBrowseResult } from "../contracts";
import {
  browseRequestKey,
  buildBrowseRows,
  ensureTrailingSeparator,
  filterBrowseEntries,
  moveBrowseHighlight,
  parseBrowseInput,
  resolveBrowseTabRow,
} from "./serverDirectoryBrowserLogic";

function makeDir(name: string, path: string, isGitRepo = false): FsBrowseEntry {
  return { name, path, isDir: true, isGitRepo };
}

describe("parseBrowseInput", () => {
  test("empty and whitespace inputs load server default directory", () => {
    expect(parseBrowseInput("")).toEqual({ directoryToLoad: undefined, filterQuery: "" });
    expect(parseBrowseInput("   ")).toEqual({ directoryToLoad: undefined, filterQuery: "" });
  });

  test("handles home tilde paths cleanly", () => {
    expect(parseBrowseInput("~")).toEqual({ directoryToLoad: "~", filterQuery: "" });
    expect(parseBrowseInput("~/")).toEqual({ directoryToLoad: "~", filterQuery: "" });
    expect(parseBrowseInput("~/pr")).toEqual({ directoryToLoad: "~", filterQuery: "pr" });
    expect(parseBrowseInput("~/code/")).toEqual({
      directoryToLoad: "~/code",
      filterQuery: "",
    });
    expect(parseBrowseInput("~/code/cg")).toEqual({
      directoryToLoad: "~/code",
      filterQuery: "cg",
    });
  });

  test("handles POSIX root, trailing slashes, and partial leaf filters", () => {
    expect(parseBrowseInput("/")).toEqual({ directoryToLoad: "/", filterQuery: "" });
    expect(parseBrowseInput("///")).toEqual({ directoryToLoad: "/", filterQuery: "" });
    expect(parseBrowseInput("/pr")).toEqual({ directoryToLoad: "/", filterQuery: "pr" });
    expect(parseBrowseInput("/Users/tony.liu/")).toEqual({
      directoryToLoad: "/Users/tony.liu",
      filterQuery: "",
    });
    expect(parseBrowseInput("/Users/tony.liu///")).toEqual({
      directoryToLoad: "/Users/tony.liu",
      filterQuery: "",
    });
    expect(parseBrowseInput("/Users/tony.liu/pr")).toEqual({
      directoryToLoad: "/Users/tony.liu",
      filterQuery: "pr",
    });
  });

  test("keeps directoryToLoad identical between trailing slash and partial leaf", () => {
    const inside = parseBrowseInput("/Users/tony.liu/");
    const filtering = parseBrowseInput("/Users/tony.liu/pr");
    expect(inside.directoryToLoad).toBe(filtering.directoryToLoad);
    expect(inside.filterQuery).toBe("");
    expect(filtering.filterQuery).toBe("pr");
  });

  test("handles Windows drive roots and backslash separators", () => {
    expect(parseBrowseInput("C:")).toEqual({ directoryToLoad: "C:\\", filterQuery: "" });
    expect(parseBrowseInput("C:\\")).toEqual({ directoryToLoad: "C:\\", filterQuery: "" });
    expect(parseBrowseInput("C:\\pr")).toEqual({
      directoryToLoad: "C:\\",
      filterQuery: "pr",
    });
    expect(parseBrowseInput("C:\\Users\\tony\\")).toEqual({
      directoryToLoad: "C:\\Users\\tony",
      filterQuery: "",
    });
    expect(parseBrowseInput("C:\\Users\\tony\\pr")).toEqual({
      directoryToLoad: "C:\\Users\\tony",
      filterQuery: "pr",
    });
    expect(parseBrowseInput("D:/code/")).toEqual({
      directoryToLoad: "D:/code",
      filterQuery: "",
    });
  });

  test("treats bare text without separator as filter against default directory", () => {
    expect(parseBrowseInput("proj")).toEqual({
      directoryToLoad: undefined,
      filterQuery: "proj",
    });
  });
});

describe("ensureTrailingSeparator", () => {
  test("appends the appropriate separator without duplicating slashes", () => {
    expect(ensureTrailingSeparator("")).toBe("");
    expect(ensureTrailingSeparator("/")).toBe("/");
    expect(ensureTrailingSeparator("///")).toBe("/");
    expect(ensureTrailingSeparator("~")).toBe("~/");
    expect(ensureTrailingSeparator("/Users/tony.liu")).toBe("/Users/tony.liu/");
    expect(ensureTrailingSeparator("/Users/tony.liu/")).toBe("/Users/tony.liu/");
    expect(ensureTrailingSeparator("C:")).toBe("C:\\");
    expect(ensureTrailingSeparator("C:\\")).toBe("C:\\");
    expect(ensureTrailingSeparator("C:\\Users\\tony")).toBe("C:\\Users\\tony\\");
  });
});

describe("filterBrowseEntries", () => {
  const entries: FsBrowseEntry[] = [
    makeDir("my-project", "/code/my-project", true),
    makeDir("alpha", "/code/alpha"),
    makeDir("Projects", "/code/Projects"),
    makeDir("proto", "/code/proto"),
    makeDir("repro", "/code/repro"),
    { name: "README.md", path: "/code/README.md", isDir: false, isGitRepo: false },
  ];

  test("drops non-directory entries and preserves order when query is blank", () => {
    expect(filterBrowseEntries(entries, "").map((e) => e.name)).toEqual([
      "my-project",
      "alpha",
      "Projects",
      "proto",
      "repro",
    ]);
    expect(filterBrowseEntries(entries, "   ").map((e) => e.name)).toEqual([
      "my-project",
      "alpha",
      "Projects",
      "proto",
      "repro",
    ]);
  });

  test("ranks case-insensitive prefix matches ahead of substring matches", () => {
    expect(filterBrowseEntries(entries, "pro").map((e) => e.name)).toEqual([
      "Projects",
      "proto",
      "my-project",
      "repro",
    ]);
  });

  test("matches NFC and NFD normalized names consistently", () => {
    const decomposed = "cafe\u0301";
    const composed = "caf\u00e9";
    const result = filterBrowseEntries(
      [makeDir(decomposed, "/code/cafe")],
      composed,
    );
    expect(result).toHaveLength(1);
    expect(result[0]?.name).toBe(decomposed);
  });
});

describe("buildBrowseRows & keyboard helpers", () => {
  const result: FsBrowseResult = {
    path: "/Users/tony/code",
    parentPath: "/Users/tony",
    entries: [
      makeDir("alpha", "/Users/tony/code/alpha"),
      makeDir("cgear", "/Users/tony/code/cgear", true),
    ],
  };

  test("includes parent row when parentPath differs from current path", () => {
    const rows = buildBrowseRows(result, result.entries);
    expect(rows.map((r) => r.key)).toEqual([
      "browse:up",
      "browse:/Users/tony/code/alpha",
      "browse:/Users/tony/code/cgear",
    ]);
  });

  test("omits parent row at root when parentPath is missing or equals path", () => {
    expect(buildBrowseRows({ path: "/", entries: [] }, [])).toEqual([]);
    expect(buildBrowseRows({ path: "/", parentPath: "/", entries: [] }, [])).toEqual([]);
  });

  test("moves highlight cleanly from null and wraps around", () => {
    expect(moveBrowseHighlight(null, 0, 1)).toBeNull();
    expect(moveBrowseHighlight(null, 3, 1)).toBe(0);
    expect(moveBrowseHighlight(null, 3, -1)).toBe(2);
    expect(moveBrowseHighlight(0, 3, 1)).toBe(1);
    expect(moveBrowseHighlight(2, 3, 1)).toBe(0);
    expect(moveBrowseHighlight(0, 3, -1)).toBe(2);
  });

  test("Tab resolves highlighted row or first directory match when filtering", () => {
    const rows = buildBrowseRows(result, result.entries);
    expect(resolveBrowseTabRow(rows, 0, "")?.key).toBe("browse:up");
    expect(resolveBrowseTabRow(rows, 2, "cg")?.key).toBe("browse:/Users/tony/code/cgear");
    expect(resolveBrowseTabRow(rows, null, "al")?.key).toBe("browse:/Users/tony/code/alpha");
    expect(resolveBrowseTabRow(rows, null, "")).toBeNull();
    expect(resolveBrowseTabRow([], null, "missing")).toBeNull();
  });

  test("browseRequestKey scopes requests per environment and default path", () => {
    expect(browseRequestKey(null, undefined)).toBeNull();
    expect(browseRequestKey("env-1", undefined)).toBe("env-1::__default__");
    expect(browseRequestKey("env-1", "/code")).toBe("env-1::/code");
    expect(browseRequestKey("env-2", "/code")).not.toBe(browseRequestKey("env-1", "/code"));
  });
});
