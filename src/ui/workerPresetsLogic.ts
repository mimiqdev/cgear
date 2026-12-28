import type { DelegatedTaskPreset, WorkerPreset } from "../contracts";
import { runtimeModeLabel } from "./logic";

const PRESET_NAME_MAX_CHARS = 60;

/** Returns "<name> copy", then "<name> copy 2", … avoiding case-insensitive collisions. */
export function copyPresetName(name: string, existingNames: readonly string[]): string {
  const taken = new Set(existingNames.map((entry) => entry.toLocaleLowerCase()));
  for (let n = 1; ; n += 1) {
    const suffix = n === 1 ? " copy" : ` copy ${n}`;
    const base = [...name].slice(0, PRESET_NAME_MAX_CHARS - [...suffix].length).join("");
    const candidate = `${base}${suffix}`;
    if (!taken.has(candidate.toLocaleLowerCase())) return candidate;
  }
}

/** Short badges describing what a preset sets, in display order. */
export function workerPresetSummary(preset: WorkerPreset, modelLabel: string | null): string[] {
  const labels: string[] = [];
  if (modelLabel !== null) labels.push(modelLabel);
  if (preset.runtimeCeiling) labels.push(`Up to ${runtimeModeLabel(preset.runtimeCeiling)}`);
  if (preset.interactionMode === "plan") labels.push("Plan first");
  if (preset.isolation === "worktree") labels.push("Worktree");
  if (preset.isolation === "shared") labels.push("Shared workspace");
  if (preset.blind) labels.push("Blind");
  return labels;
}

/** One-line description of the preset a Worker ran with, e.g. "Linux tester r3 · model overridden". */
export function delegatedPresetLabel(preset: DelegatedTaskPreset): string {
  const overrides = preset.overrides ?? [];
  const base = `${preset.name} r${preset.revision}`;
  return overrides.length === 0 ? base : `${base} · ${overrides.join(", ")} overridden`;
}
