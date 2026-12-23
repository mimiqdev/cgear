import type {
  ModelSelection,
  ProviderInstanceDescriptor,
  ProviderModelInfo,
  ProviderModelOption,
  ProviderOptionValue,
  RuntimeMode,
} from "../contracts";
import { RUNTIME_MODES, thinkingLabel } from "./logic";

export const MODEL_OPTION_LABELS: Readonly<Record<string, string>> = {
  agent: "Agent",
  effort: "Effort",
  reasoningEffort: "Effort",
  variant: "Reasoning",
  thinking: "Thinking",
  thought_level: "Thinking",
  serviceTier: "Service tier",
  fastMode: "Fast mode",
  contextWindow: "Context window",
};

export const EFFORT_OPTION_IDS: ReadonlySet<string> = new Set([
  "thinking",
  "reasoningEffort",
  "thought_level",
]);

export const PRIMARY_EFFORT_OPTION_IDS: ReadonlySet<string> = new Set([
  "thinking",
  "reasoningEffort",
  "thought_level",
  "effort",
  "variant",
]);

export function optionDisplayLabel(id: string): string {
  const known = MODEL_OPTION_LABELS[id];
  if (known !== undefined) return known;
  return id
    .replace(/_/g, " ")
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .replace(/^./, (ch) => ch.toUpperCase());
}

export function isRuntimeDefaultAlias(modelId: string): boolean {
  return modelId === "default" || modelId === "antigravity-default";
}

export function buildOptionScopeKey(
  environmentId: string | null,
  selection: ModelSelection | null,
): string {
  const env = environmentId ?? "";
  if (selection === null) {
    return `scope:${env.length}:${env}:none`;
  }
  return `scope:${env.length}:${env}:${selection.instanceId.length}:${selection.instanceId}:${selection.model}`;
}

export function parseBooleanOptionValue(value: unknown): boolean | null {
  if (typeof value === "boolean") return value;
  if (typeof value === "string") {
    const normalized = value.trim().toLowerCase();
    if (normalized === "true") return true;
    if (normalized === "false") return false;
  }
  return null;
}

export function isBooleanModelOption(option: ProviderModelOption): boolean {
  if (option.values.length === 0) return false;
  if (option.values.every((value) => typeof value === "boolean")) return true;
  if (option.values.length === 2) {
    const parsed = option.values.map(parseBooleanOptionValue);
    if (parsed[0] !== null && parsed[1] !== null && parsed[0] !== parsed[1]) {
      return true;
    }
  }
  return false;
}

export function sameOptionValue(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  const boolA = parseBooleanOptionValue(a);
  const boolB = parseBooleanOptionValue(b);
  if (boolA !== null && boolB !== null) {
    return boolA === boolB;
  }
  return false;
}

export function booleanTargetValue(
  option: ProviderModelOption,
  next: boolean,
): ProviderOptionValue {
  const match = option.values.find((value) => parseBooleanOptionValue(value) === next);
  if (match !== undefined) return match;
  if (option.values.length > 0 && option.values.every((value) => typeof value === "string")) {
    return next ? "true" : "false";
  }
  return next;
}

export function formatOptionChoiceLabel(optionId: string, value: ProviderOptionValue): string {
  if (typeof value === "boolean") return value ? "On" : "Off";
  if (PRIMARY_EFFORT_OPTION_IDS.has(optionId)) {
    return thinkingLabel(value);
  }
  if (/^[a-z][a-z0-9_-]*$/.test(value)) {
    return value.replace(/[-_]/g, " ").replace(/^./, (ch) => ch.toUpperCase());
  }
  return value;
}

export function formatSavedOptionValue(value: unknown): string {
  if (typeof value === "boolean") return value ? "true" : "false";
  if (typeof value === "string") return value;
  try {
    return JSON.stringify(value) ?? String(value);
  } catch {
    return String(value);
  }
}

function dedupeOptionValues(values: readonly ProviderOptionValue[]): ProviderOptionValue[] {
  const deduped: ProviderOptionValue[] = [];
  for (const value of values) {
    if (!deduped.some((existing) => sameOptionValue(existing, value))) {
      deduped.push(value);
    }
  }
  return deduped;
}

function dedupeModelOptions(
  options: readonly ProviderModelOption[],
): ProviderModelOption[] {
  const seen = new Set<string>();
  const deduped: ProviderModelOption[] = [];
  for (const option of options) {
    if (option.id === "" || seen.has(option.id)) continue;
    seen.add(option.id);
    deduped.push(option);
  }
  return deduped;
}

function providerUnavailableNotice(
  provider: ProviderInstanceDescriptor | null,
): string | null {
  if (provider === null) return null;
  if (!provider.enabled) return "Provider disabled — saved options kept";
  if (provider.status.type === "error") {
    return `Provider error: ${provider.status.message}`;
  }
  if (provider.status.type === "unavailable") {
    return `Provider unavailable: ${provider.status.reason}`;
  }
  return null;
}

export interface OptionResolutionInput {
  environmentId: string | null;
  selection: ModelSelection | null;
  activeModelInfo: ProviderModelInfo | null;
  activeProvider: ProviderInstanceDescriptor | null;
  propModelOptions?: readonly ProviderModelOption[];
  propSelectedOptions?: Readonly<Record<string, unknown>>;
  propEffortOptionId?: string;
  propEffortValues?: readonly string[];
  propEffortValue?: string;
}

export interface ResolvedOptionChoice {
  value: ProviderOptionValue;
  label: string;
  isDefault: boolean;
  selected: boolean;
}

export interface ResolvedModelOption {
  id: string;
  label: string;
  kind: "boolean" | "select";
  values: ProviderOptionValue[];
  defaultValue: ProviderOptionValue | null;
  hasValidDefault: boolean;
  savedValue: unknown;
  hasSavedValue: boolean;
  savedValueInvalid: boolean;
  savedValueDisplay: string | null;
  /** Effective canonical value, or null when a select option holds an invalid saved value. */
  currentValue: ProviderOptionValue | null;
  /** Effective switch state for boolean controls (invalid saved values fall back safely). */
  checked: boolean;
  choices: ResolvedOptionChoice[];
  option: ProviderModelOption;
}

export interface SavedOptionEntry {
  key: string;
  label: string;
  display: string;
  reason: "unknown" | "model-unavailable" | "empty-values";
}

export interface ResolvedEffortOption {
  id: string;
  label: string;
  values: string[];
  currentValue: string | null;
  savedValueInvalid: boolean;
  savedValueDisplay: string | null;
}

export interface ResolvedModelOptionsState {
  scopeKey: string;
  hasCatalogModel: boolean;
  hasAuthoritativeModelOptions: boolean;
  modelIsUnavailable: boolean;
  providerIsUnavailable: boolean;
  providerNotice: string | null;
  modelSwitchRequiresRestart: boolean;
  runtimeModeSwitchRequiresRestart: boolean;
  options: ResolvedModelOption[];
  legacyEffort: ResolvedEffortOption | null;
  savedUnknownOptions: SavedOptionEntry[];
  effortSuffix: string | null;
  hasOptionControls: boolean;
}

function buildSelectedOptionsMap(
  selection: ModelSelection | null,
  propSelectedOptions: Readonly<Record<string, unknown>> | undefined,
): Record<string, unknown> {
  if (propSelectedOptions !== undefined) {
    return { ...propSelectedOptions };
  }
  const map: Record<string, unknown> = {};
  for (const entry of selection?.options ?? []) {
    map[entry.id] = entry.value;
  }
  return map;
}

function resolveDeclaredOption(
  option: ProviderModelOption,
  selectedMap: Readonly<Record<string, unknown>>,
): ResolvedModelOption | null {
  const values = dedupeOptionValues(option.values);
  if (values.length === 0) return null;

  const isBoolean = isBooleanModelOption({ ...option, values });
  const kind: "boolean" | "select" = isBoolean ? "boolean" : "select";

  let defaultValue: ProviderOptionValue | null = null;
  let hasValidDefault = false;
  if (option.default !== undefined) {
    const matchedDefault = values.find((candidate) =>
      sameOptionValue(candidate, option.default),
    );
    if (matchedDefault !== undefined) {
      defaultValue = matchedDefault;
      hasValidDefault = true;
    }
  }

  const rawSaved = selectedMap[option.id];
  const hasSavedValue = rawSaved !== undefined && rawSaved !== null;
  let matchedSaved: ProviderOptionValue | undefined;
  let savedValueInvalid = false;

  if (hasSavedValue) {
    if (isBoolean) {
      const parsed = parseBooleanOptionValue(rawSaved);
      if (parsed !== null) {
        matchedSaved = values.find((candidate) => parseBooleanOptionValue(candidate) === parsed);
      }
      if (matchedSaved === undefined) {
        savedValueInvalid = true;
      }
    } else {
      if (typeof rawSaved === "string" || typeof rawSaved === "boolean") {
        matchedSaved = values.find((candidate) => sameOptionValue(candidate, rawSaved));
      }
      if (matchedSaved === undefined) {
        savedValueInvalid = true;
      }
    }
  }

  let fallbackValue: ProviderOptionValue;
  if (hasValidDefault && defaultValue !== null) {
    fallbackValue = defaultValue;
  } else if (isBoolean && option.id === "fastMode") {
    // Match T3 `withImplicitFastModeDefault`: fastMode defaults to off unless explicitly chosen.
    fallbackValue =
      values.find((candidate) => parseBooleanOptionValue(candidate) === false) ?? values[0]!;
  } else {
    fallbackValue = values[0]!;
  }

  const currentValue: ProviderOptionValue | null =
    matchedSaved !== undefined
      ? matchedSaved
      : savedValueInvalid
        ? null
        : fallbackValue;

  const checked = isBoolean
    ? (parseBooleanOptionValue(matchedSaved ?? fallbackValue) ?? false)
    : false;

  const choices: ResolvedOptionChoice[] = values.map((value) => ({
    value,
    label: formatOptionChoiceLabel(option.id, value),
    isDefault: hasValidDefault && defaultValue !== null && sameOptionValue(value, defaultValue),
    selected: currentValue !== null && sameOptionValue(value, currentValue),
  }));

  return {
    id: option.id,
    label: optionDisplayLabel(option.id),
    kind,
    values,
    defaultValue,
    hasValidDefault,
    savedValue: rawSaved,
    hasSavedValue,
    savedValueInvalid,
    savedValueDisplay: savedValueInvalid ? formatSavedOptionValue(rawSaved) : null,
    currentValue,
    checked,
    choices,
    option: { ...option, values },
  };
}

export function resolveModelOptionsState(
  input: OptionResolutionInput,
): ResolvedModelOptionsState {
  const { selection, activeModelInfo, activeProvider } = input;
  const scopeKey = buildOptionScopeKey(input.environmentId, selection);
  const selectedMap = buildSelectedOptionsMap(selection, input.propSelectedOptions);

  const hasCatalogModel = activeModelInfo !== null;
  // Rust serde omits empty `options` Vec via `skip_serializing_if = "Vec::is_empty"`,
  // so any exact catalog model entry is authoritative for its options (empty when omitted).
  const hasAuthoritativeModelOptions = hasCatalogModel;
  const modelIsUnavailable =
    selection !== null &&
    !hasCatalogModel &&
    !isRuntimeDefaultAlias(selection.model);

  const providerNotice = providerUnavailableNotice(activeProvider);
  const providerIsUnavailable = providerNotice !== null;
  const modelSwitchRequiresRestart =
    activeProvider !== null && !activeProvider.capabilities.sessions.supportsModelSwitchInSession;
  const runtimeModeSwitchRequiresRestart =
    activeProvider !== null &&
    !activeProvider.capabilities.sessions.supportsRuntimeModeSwitchInSession;

  const savedUnknownOptions: SavedOptionEntry[] = [];
  const rawOptions = modelIsUnavailable
    ? []
    : hasAuthoritativeModelOptions
      ? activeModelInfo.options ?? []
      : input.propModelOptions ?? [];
  const dedupedRawOptions = dedupeModelOptions(rawOptions);

  const resolvedOptions: ResolvedModelOption[] = [];
  const declaredIds = new Set<string>();
  const emptyValueIds = new Set<string>();

  for (const option of dedupedRawOptions) {
    declaredIds.add(option.id);
    const resolved = resolveDeclaredOption(option, selectedMap);
    if (resolved !== null) {
      resolvedOptions.push(resolved);
    } else {
      emptyValueIds.add(option.id);
    }
  }

  let legacyEffort: ResolvedEffortOption | null = null;
  if (
    !modelIsUnavailable &&
    !hasAuthoritativeModelOptions &&
    resolvedOptions.length === 0 &&
    input.propEffortValues !== undefined &&
    input.propEffortValues.length > 0
  ) {
    const dedupedValues: string[] = [];
    for (const val of input.propEffortValues) {
      if (val !== "" && !dedupedValues.includes(val)) {
        dedupedValues.push(val);
      }
    }
    if (dedupedValues.length > 0) {
      const optionId = input.propEffortOptionId ?? "thinking";
      const rawValue = input.propEffortValue;
      const hasRaw = rawValue !== undefined && rawValue !== "";
      const isValid = hasRaw && dedupedValues.includes(rawValue);
      legacyEffort = {
        id: optionId,
        label: optionDisplayLabel(optionId),
        values: dedupedValues,
        currentValue: isValid ? rawValue : null,
        savedValueInvalid: hasRaw && !isValid,
        savedValueDisplay: hasRaw && !isValid ? rawValue : null,
      };
      declaredIds.add(optionId);
    }
  }

  const knownEditableIds = new Set<string>(resolvedOptions.map((opt) => opt.id));
  if (legacyEffort !== null) {
    knownEditableIds.add(legacyEffort.id);
  }

  for (const [key, value] of Object.entries(selectedMap)) {
    if (value === undefined || value === null || knownEditableIds.has(key)) continue;
    const reason: SavedOptionEntry["reason"] = modelIsUnavailable
      ? "model-unavailable"
      : emptyValueIds.has(key)
        ? "empty-values"
        : "unknown";
    savedUnknownOptions.push({
      key,
      label: optionDisplayLabel(key),
      display: formatSavedOptionValue(value),
      reason,
    });
  }

  let effortSuffix: string | null = null;
  if (!modelIsUnavailable) {
    if (resolvedOptions.length > 0) {
      const primary = resolvedOptions.find(
        (opt) => opt.kind === "select" && PRIMARY_EFFORT_OPTION_IDS.has(opt.id),
      );
      if (
        primary !== undefined &&
        typeof primary.currentValue === "string" &&
        primary.currentValue !== ""
      ) {
        effortSuffix = thinkingLabel(primary.currentValue);
      }
    } else if (legacyEffort !== null) {
      if (legacyEffort.currentValue !== null && legacyEffort.currentValue !== "") {
        effortSuffix = thinkingLabel(legacyEffort.currentValue);
      }
    } else if (
      !hasAuthoritativeModelOptions &&
      input.propEffortValue !== undefined &&
      input.propEffortValue !== ""
    ) {
      effortSuffix = thinkingLabel(input.propEffortValue);
    }
  }

  const hasOptionControls =
    resolvedOptions.length > 0 ||
    legacyEffort !== null ||
    savedUnknownOptions.length > 0 ||
    modelIsUnavailable;

  return {
    scopeKey,
    hasCatalogModel,
    hasAuthoritativeModelOptions,
    modelIsUnavailable,
    providerIsUnavailable,
    providerNotice,
    modelSwitchRequiresRestart,
    runtimeModeSwitchRequiresRestart,
    options: resolvedOptions,
    legacyEffort,
    savedUnknownOptions,
    effortSuffix,
    hasOptionControls,
  };
}

/**
 * Validates an option edit against the currently active resolved state and scope key,
 * blocking stale callbacks fired after an environment, instance, model, or catalog change.
 */
export function validateModelOptionChange(
  state: ResolvedModelOptionsState,
  expectedScopeKey: string,
  optionId: string,
  rawValue: unknown,
): { optionId: string; value: ProviderOptionValue } | null {
  if (state.scopeKey !== expectedScopeKey || state.modelIsUnavailable) {
    return null;
  }
  const target = state.options.find((opt) => opt.id === optionId);
  if (target === undefined) {
    return null;
  }
  if (target.kind === "boolean") {
    const parsed = parseBooleanOptionValue(rawValue);
    if (parsed === null) return null;
    return {
      optionId,
      value: booleanTargetValue(target.option, parsed),
    };
  }
  if (typeof rawValue !== "string" && typeof rawValue !== "boolean") {
    return null;
  }
  const canonical = target.values.find((candidate) => sameOptionValue(candidate, rawValue));
  if (canonical === undefined) {
    return null;
  }
  return {
    optionId,
    value: canonical,
  };
}

export function validateLegacyEffortChange(
  state: ResolvedModelOptionsState,
  expectedScopeKey: string,
  value: string,
): string | null {
  if (
    state.scopeKey !== expectedScopeKey ||
    state.modelIsUnavailable ||
    state.legacyEffort === null
  ) {
    return null;
  }
  if (!state.legacyEffort.values.includes(value)) {
    return null;
  }
  return value;
}

export function validateRuntimeModeChange(
  value: string | null,
  allowedRuntimeModes: readonly RuntimeMode[] | undefined,
): RuntimeMode | null {
  if (value === null) return null;
  const mode = RUNTIME_MODES.find((entry) => entry === value);
  if (mode === undefined) return null;
  if (allowedRuntimeModes !== undefined && !allowedRuntimeModes.includes(mode)) {
    return null;
  }
  return mode;
}


/** Restore only options supported by the target model, in catalog order. */
export function selectionForModelSwitch(
  instanceId: string,
  model: string,
  info: ProviderModelInfo | null,
  previous: ModelSelection,
  saved: ModelSelection | null,
): ModelSelection {
  const selection: ModelSelection = { instanceId, model };
  if (!info || info.id !== model) return selection;
  const remembered = saved?.instanceId === instanceId && saved.model === model ? saved : null;
  const source = previous.instanceId === instanceId && previous.model === model
    ? previous : remembered ?? (previous.instanceId === instanceId ? previous : null);
  const values = buildSelectedOptionsMap(source, undefined);
  const options = dedupeModelOptions(info.options ?? []).flatMap(option => {
    const selected = resolveDeclaredOption(option, values);
    if (!selected) return [];
    if (selected.hasSavedValue && !selected.savedValueInvalid && selected.currentValue !== null) {
      return [{ id: option.id, value: selected.currentValue }];
    }
    if (selected.defaultValue !== null) return [{ id: option.id, value: selected.defaultValue }];
    if (option.id === "fastMode" && selected.kind === "boolean") {
      const off = selected.values.find(value => parseBooleanOptionValue(value) === false);
      if (off !== undefined) return [{ id: option.id, value: off }];
    }
    return [];
  });
  return options.length ? { ...selection, options } : selection;
}
