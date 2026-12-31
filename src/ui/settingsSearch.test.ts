import { describe, expect, test } from "nsh/test";

import {
  SETTINGS_SECTIONS,
  SETTINGS_SECTION_GROUPS,
  SETTINGS_SECTION_LABELS,
  SETTINGS_SEARCH_ITEMS,
  filterAvailableSettingsSearchItems,
  isDeviceLocalSection,
  resolveSectionForTarget,
  resolveSettingsSection,
  searchSettingsItems,
} from "./settingsSearch";

describe("settingsSearch", () => {
  test("defines the 5 T3-aligned groups covering all 13 sections exactly once", () => {
    expect(SETTINGS_SECTION_GROUPS.map((g) => g.heading)).toEqual([
      "PREFERENCES",
      "AGENTS",
      "CODE",
      "CONNECTIONS",
      "MAINTENANCE",
    ]);
    const flattened = SETTINGS_SECTION_GROUPS.flatMap((g) => g.items);
    expect(flattened).toHaveLength(13);
    expect(new Set(flattened).size).toBe(13);
    expect(new Set(flattened)).toEqual(new Set(SETTINGS_SECTIONS));
    for (const id of SETTINGS_SECTIONS) {
      expect(SETTINGS_SECTION_LABELS[id].length).toBeGreaterThan(0);
    }
  });

  test("marks only appearance and keybindings as device-local sections", () => {
    const local = SETTINGS_SECTIONS.filter(isDeviceLocalSection);
    expect(local).toEqual(["appearance", "keybindings"]);
  });

  test("resolves canonical IDs and legacy section aliases", () => {
    expect(resolveSettingsSection("environments")).toBe("environments");
    expect(resolveSettingsSection("servers")).toBe("environments");
    expect(resolveSettingsSection("desktop-updates")).toBe("environments");
    expect(resolveSettingsSection("local-server")).toBe("environments");
    expect(resolveSettingsSection("theme")).toBe("appearance");
    expect(resolveSettingsSection("notifications")).toBe("appearance");
    expect(resolveSettingsSection("shortcuts")).toBe("keybindings");
    expect(resolveSettingsSection("vim")).toBe("keybindings");
    expect(resolveSettingsSection("host-resources")).toBe("storage");
    expect(resolveSettingsSection("scheduled-tasks")).toBe("scheduler");
    expect(resolveSettingsSection("worker-presets")).toBe("workers");
    expect(resolveSettingsSection("unknown-section")).toBeNull();
    expect(resolveSettingsSection(undefined)).toBeNull();
  });

  test("maps key settings targets to their refactored sections", () => {
    expect(resolveSectionForTarget("theme")).toBe("appearance");
    expect(resolveSectionForTarget("theme-style")).toBe("appearance");
    expect(resolveSectionForTarget("notifications")).toBe("appearance");
    expect(resolveSectionForTarget("keybindings-reference")).toBe("keybindings");
    expect(resolveSectionForTarget("follow-up-behavior")).toBe("general");
    expect(resolveSectionForTarget("default-runtime-mode")).toBe("general");
    expect(resolveSectionForTarget("path-pi")).toBe("providers");
    expect(resolveSectionForTarget("worker-presets")).toBe("workers");
    expect(resolveSectionForTarget("mcp-configured")).toBe("mcp");
    expect(resolveSectionForTarget("saved-secrets")).toBe("secrets");
    expect(resolveSectionForTarget("scheduled-tasks")).toBe("scheduler");
    expect(resolveSectionForTarget("projects-list")).toBe("projects");
    expect(resolveSectionForTarget("desktop-updates")).toBe("environments");
    expect(resolveSectionForTarget("local-server")).toBe("environments");
    expect(resolveSectionForTarget("authorized-sessions")).toBe("environments");
    expect(resolveSectionForTarget("server-diagnostics")).toBe("diagnostics");
    expect(resolveSectionForTarget("storage-overview")).toBe("storage");
    expect(resolveSectionForTarget("host-resources")).toBe("storage");
    expect(resolveSectionForTarget("usage-dashboard")).toBe("usage");
  });

  test("finds moved targets through instant search", () => {
    const themeHits = searchSettingsItems("theme");
    expect(themeHits[0]?.item.section).toBe("appearance");

    const vimHits = searchSettingsItems("vim mode");
    expect(vimHits.some((h) => h.item.section === "keybindings")).toBe(true);

    const localServerHits = searchSettingsItems("local server");
    expect(localServerHits[0]?.item.section).toBe("environments");

    const resourceHits = searchSettingsItems("host resources");
    expect(resourceHits.some((h) => h.item.section === "storage")).toBe(true);

    for (const query of ["follow-up", "steer", "queue"]) {
      const hits = searchSettingsItems(query);
      expect(hits.some((h) => h.item.id === "follow-up-behavior" && h.item.section === "general")).toBe(true);
    }

    // Every item references a valid section.
    for (const item of SETTINGS_SEARCH_ITEMS) {
      expect(SETTINGS_SECTIONS).toContain(item.section);
    }
  });

  test("filters unavailable platform-specific search items in web mode", () => {
    const webItems = filterAvailableSettingsSearchItems(SETTINGS_SEARCH_ITEMS, {
      desktopUpdates: false,
      localServer: false,
    });
    expect(
      searchSettingsItems("desktop updates", webItems).some((h) => h.item.id === "desktop-updates"),
    ).toBe(false);
    expect(
      searchSettingsItems("local server", webItems).some((h) => h.item.id === "local-server"),
    ).toBe(false);
    expect(webItems.some((item) => item.id === "desktop-updates")).toBe(false);
    expect(webItems.some((item) => item.id === "local-server")).toBe(false);
    expect(searchSettingsItems("theme", webItems).length).toBeGreaterThan(0);

    const desktopItems = filterAvailableSettingsSearchItems(SETTINGS_SEARCH_ITEMS, {
      desktopUpdates: true,
      localServer: true,
    });
    expect(
      searchSettingsItems("desktop updates", desktopItems).some(
        (h) => h.item.id === "desktop-updates",
      ),
    ).toBe(true);
    expect(
      searchSettingsItems("local server", desktopItems).some((h) => h.item.id === "local-server"),
    ).toBe(true);
  });
});
