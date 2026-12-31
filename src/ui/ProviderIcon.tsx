import { View } from "nsh";

import { UiIcon, type IconName } from "./icons";

export type ProviderIconKind =
  | "codex"
  | "claude"
  | "antigravity"
  | "pi"
  | "unknown";

export type ProviderIconSize = "xs" | "sm" | "md";

const SIZE_CLASS_BY_SIZE: Readonly<Record<ProviderIconSize, string>> = {
  xs: "size-3",
  sm: "size-3.5",
  md: "size-4",
};

const ICON_NAME_BY_KIND: Readonly<Record<ProviderIconKind, IconName>> = {
  codex: "providerCodex",
  claude: "providerClaude",
  antigravity: "providerAntigravity",
  pi: "providerPi",
  unknown: "bot",
};

/**
 * Resolve a provider driver kind or instance ID (optionally with an `:instance`
 * suffix) to the matching brand icon kind. Falls back to `"unknown"`.
 */
export function resolveProviderIconKind(
  providerIdOrKind: string | null | undefined,
): ProviderIconKind {
  if (typeof providerIdOrKind !== "string") return "unknown";
  const trimmed = providerIdOrKind.trim().toLowerCase();
  if (trimmed === "") return "unknown";
  const base = trimmed.split(":", 1)[0] ?? "";
  switch (base) {
    case "codex":
    case "openai":
      return "codex";
    case "claude":
    case "claude-code":
    case "claude_code":
    case "claudeagent":
    case "claude-agent":
    case "claude_agent":
      return "claude";
    case "antigravity":
    case "agy":
    case "gemini":
      return "antigravity";
    case "pi":
      return "pi";
    default:
      return "unknown";
  }
}

export function providerIconName(kind: ProviderIconKind): IconName {
  return ICON_NAME_BY_KIND[kind];
}

function hasExplicitTintClass(className: string): boolean {
  return className
    .split(/\s+/)
    .some((token) => /^(?:[a-z0-9-]+:)*tint-/.test(token));
}

export interface ProviderIconProps {
  provider: string | null | undefined;
  size?: ProviderIconSize;
  class?: string;
  testID?: string;
}

/**
 * Brand mark for a supported provider (Codex/OpenAI, Claude, Antigravity, Pi).
 * - Claude (`#d97757`) and Antigravity (official gradient mark from T3) keep
 *   their brand colors automatically via `preserveColor` in `src/ui/icons.tsx`.
 * - Codex and Pi default to `tint-foreground` for high contrast in Light & Dark
 *   mode unless the caller passes an explicit `tint-*` class.
 * - Unknown providers fall back to the Kubai `bot` icon.
 */
export function ProviderIcon(props: ProviderIconProps) {
  const kind = () => resolveProviderIconKind(props.provider);
  const iconName = () => providerIconName(kind());
  const iconClass = () => {
    const sizeClass = SIZE_CLASS_BY_SIZE[props.size ?? "sm"];
    const extra = (props.class ?? "").trim();
    const defaultTint = kind() === "unknown" ? "tint-muted-foreground" : "tint-foreground";
    const parts = [sizeClass, "shrink-0"];
    if (!hasExplicitTintClass(extra)) {
      parts.push(defaultTint);
    }
    if (extra !== "") {
      parts.push(extra);
    }
    return parts.join(" ");
  };

  return (
    <If
      when={props.testID !== undefined}
      else={<UiIcon name={iconName()} class={iconClass()} />}
    >
      <View
        testID={props.testID}
        class="shrink-0 items-center justify-center"
      >
        <UiIcon name={iconName()} class={iconClass()} />
      </View>
    </If>
  );
}
