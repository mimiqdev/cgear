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
  test("defines CLIENT and SERVER groups covering all 15 sections exactly once", () => {
    expect(SETTINGS_SECTION_GROUPS.map((g) => g.heading)).toEqual([
      "CLIENT",
      "SERVER",
    ]);
    expect(SETTINGS_SECTION_GROUPS[0]?.items).toEqual([
      "appearance",
      "keybindings",
      "app",
      "paired-servers",
    ]);
    expect(SETTINGS_SECTION_GROUPS[1]?.items).toEqual([
      "general",
      "providers",
      "workers",
      "mcp",
      "secrets",
      "scheduler",
      "projects",
      "access",
      "diagnostics",
      "storage",
      "usage",
    ]);
    const flattened = SETTINGS_SECTION_GROUPS.flatMap((g) => g.items);
    expect(flattened).toHaveLength(15);
    expect(new Set(flattened).size).toBe(15);
    expect(new Set(flattened)).toEqual(new Set(SETTINGS_SECTIONS));
    for (const id of SETTINGS_SECTIONS) {
      expect(SETTINGS_SECTION_LABELS[id].length).toBeGreaterThan(0);
    }
  });

  test("marks every CLIENT section (and no SERVER section) as device-local", () => {
    const local = SETTINGS_SECTIONS.filter(isDeviceLocalSection);
    expect(local).toEqual(["appearance", "keybindings", "app", "paired-servers"]);
    expect(local).toEqual([...SETTINGS_SECTION_GROUPS[0]!.items]);
  });

  test("resolves canonical IDs and legacy section aliases", () => {
    expect(resolveSettingsSection("paired-servers")).toBe("paired-servers");
    expect(resolveSettingsSection("servers")).toBe("paired-servers");
    expect(resolveSettingsSection("access")).toBe("access");
    expect(resolveSettingsSection("environments")).toBe("access");
    expect(resolveSettingsSection("sessions")).toBe("access");
    expect(resolveSettingsSection("invites")).toBe("access");
    expect(resolveSettingsSection("app")).toBe("app");
    expect(resolveSettingsSection("updates")).toBe("app");
    expect(resolveSettingsSection("desktop-updates")).toBe("app");
    expect(resolveSettingsSection("local-server")).toBe("app");
    expect(resolveSettingsSection("theme")).toBe("appearance");
    expect(resolveSettingsSection("notifications")).toBe("appearance");
    expect(resolveSettingsSection("shortcuts")).toBe("keybindings");
    expect(resolveSettingsSection("behavior")).toBe("keybindings");
    expect(resolveSettingsSection("vim")).toBe("keybindings");
    expect(resolveSettingsSection("host-resources")).toBe("storage");
    expect(resolveSettingsSection("scheduled-tasks")).toBe("scheduler");
    expect(resolveSettingsSection("worker-presets")).toBe("workers");
    expect(resolveSettingsSection("unknown-section")).toBeNull();
    expect(resolveSettingsSection(undefined)).toBeNull();
  });

  test("maps key settings targets to their CLIENT and SERVER sections", () => {
    expect(resolveSectionForTarget("theme")).toBe("appearance");
    expect(resolveSectionForTarget("theme-style")).toBe("appearance");
    expect(resolveSectionForTarget("notifications")).toBe("appearance");
    expect(resolveSectionForTarget("keybindings-reference")).toBe("keybindings");
    expect(resolveSectionForTarget("follow-up-behavior")).toBe("keybindings");
    expect(resolveSectionForTarget("desktop-updates")).toBe("app");
    expect(resolveSectionForTarget("local-server")).toBe("app");
    expect(resolveSectionForTarget("paired-servers")).toBe("paired-servers");
    expect(resolveSectionForTarget("default-runtime-mode")).toBe("general");
    expect(resolveSectionForTarget("path-pi")).toBe("providers");
    expect(resolveSectionForTarget("worker-presets")).toBe("workers");
    expect(resolveSectionForTarget("mcp-configured")).toBe("mcp");
    expect(resolveSectionForTarget("saved-secrets")).toBe("secrets");
    expect(resolveSectionForTarget("scheduled-tasks")).toBe("scheduler");
    expect(resolveSectionForTarget("projects-list")).toBe("projects");
    expect(resolveSectionForTarget("invite-generate")).toBe("access");
    expect(resolveSectionForTarget("advertised-endpoints")).toBe("access");
    expect(resolveSectionForTarget("peer-client-pairing")).toBe("access");
    expect(resolveSectionForTarget("authorized-sessions")).toBe("access");
    expect(resolveSectionForTarget("server-diagnostics")).toBe("diagnostics");
    expect(resolveSectionForTarget("storage-overview")).toBe("storage");
    expect(resolveSectionForTarget("host-resources")).toBe("storage");
    expect(resolveSectionForTarget("usage-dashboard")).toBe("usage");
  });

  test("finds moved targets through instant search", () => {
    expect(searchSettingsItems("color mode")[0]?.item.id).toBe("theme");
    expect(searchSettingsItems("color mode")[0]?.item.title).toBe("Color mode");
    expect(searchSettingsItems("color mode")[0]?.item.section).toBe("appearance");
    expect(searchSettingsItems("light").some((h) => h.item.id === "theme" && h.item.section === "appearance")).toBe(true);
    expect(searchSettingsItems("dark").some((h) => h.item.id === "theme" && h.item.section === "appearance")).toBe(true);
    expect(searchSettingsItems("theme")[0]?.item.id).toBe("theme-style");
    expect(searchSettingsItems("theme")[0]?.item.title).toBe("Theme");
    expect(searchSettingsItems("theme")[0]?.item.section).toBe("appearance");
    expect(searchSettingsItems("style").some((h) => h.item.id === "theme-style" && h.item.section === "appearance")).toBe(true);
    expect(searchSettingsItems("clean").some((h) => h.item.id === "theme-style" && h.item.section === "appearance")).toBe(true);
    expect(searchSettingsItems("c-gear").some((h) => h.item.id === "theme-style" && h.item.section === "appearance")).toBe(true);
    expect(searchSettingsItems("vim mode").some((h) => h.item.section === "keybindings")).toBe(true);
    expect(searchSettingsItems("updates")[0]?.item.section).toBe("app");
    expect(searchSettingsItems("local server")[0]?.item.section).toBe("app");
    expect(searchSettingsItems("pair").some((h) => h.item.id === "paired-servers" && h.item.section === "paired-servers")).toBe(true);
    expect(searchSettingsItems("linked hosts").some((h) => h.item.id === "peer-client-pairing" && h.item.section === "access")).toBe(true);
    expect(searchSettingsItems("sessions").some((h) => h.item.id === "authorized-sessions" && h.item.section === "access")).toBe(true);
    expect(searchSettingsItems("host resources").some((h) => h.item.section === "storage")).toBe(true);

    for (const query of ["follow-up", "steer", "queue"]) {
      const hits = searchSettingsItems(query);
      expect(hits.some((h) => h.item.id === "follow-up-behavior" && h.item.section === "keybindings")).toBe(true);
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
