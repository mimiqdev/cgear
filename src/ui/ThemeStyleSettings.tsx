import { colorScheme, computed, Image, signal, Text, View } from "nsh";
import { toast } from "nsh-shadcn";

import type { ClientRegistry, ThemeStyle } from "../runtime";
import { CGEAR_CHROME, hexagonPoints } from "./cgearTheme";

export const THEME_STYLE_ITEMS = [
  { value: "clean", title: "Clean" },
  { value: "cgear", title: "C-Gear" },
];

export function isThemeStyle(value: string): value is ThemeStyle {
  return value === "clean" || value === "cgear";
}

/** Saves the style, reporting a failed write; the shown style follows the saved one. */
export async function applyThemeStyle(registry: ClientRegistry, style: ThemeStyle): Promise<void> {
  try {
    await registry.setThemeStyle(style);
  } catch (error) {
    toast.error(`Could not save the theme style: ${error instanceof Error ? error.message : String(error)}`);
  }
}

const STYLE_COPY: Record<ThemeStyle, { title: string; description: string }> = {
  clean: { title: "Clean", description: "Neutral grays, no decoration" },
  cgear: { title: "C-Gear", description: "Neon hexagons, LCD readouts and a handheld frame" },
};

/** Two preview tiles for the style row; pressing one applies it at once. */
export function ThemeStyleSettings(props: { registry: ClientRegistry }) {
  const saving = signal(false);
  const current = computed(() => props.registry.themeStyle());
  const choose = async (style: ThemeStyle) => {
    if (saving() || style === current()) return;
    saving.set(true);
    await applyThemeStyle(props.registry, style);
    saving.set(false);
  };

  return (
    <View class="flex-row flex-wrap gap-3" role="radiogroup" accessibilityLabel="Theme style">
      {(["clean", "cgear"] as const).map((style) => (
        <View
          role="radio"
          focusable
          accessibilityLabel={`${STYLE_COPY[style].title}: ${STYLE_COPY[style].description}`}
          accessibilityState={{ checked: current() === style, disabled: saving() }}
          testID={`settings-theme-style-${style}`}
          onPress={() => void choose(style)}
          class="w-[220px] gap-2 rounded-lg border p-2 hover:bg-accent/40"
          classList={{
            "border-ring ring-2 ring-ring/40": current() === style,
            "border-border": current() !== style,
          }}
        >
          <StylePreview style={style} />
          <View class="gap-0.5 px-1">
            <Text class="text-sm font-medium text-foreground">{STYLE_COPY[style].title}</Text>
            <Text class="text-xs text-muted-foreground">{STYLE_COPY[style].description}</Text>
          </View>
        </View>
      ))}
    </View>
  );
}

function StylePreview(props: { style: ThemeStyle }) {
  const dark = computed(() => colorScheme() === "dark");
  if (props.style === "clean") {
    return (
      <View
        class="h-[92px] overflow-hidden rounded-md border border-border flex-row"
        style={{ backgroundColor: dark() ? "#000000" : "#ffffff" }}
      >
        <View class="w-[28%] h-full" style={{ backgroundColor: dark() ? "#070709" : "#fafafa" }} />
        <View class="flex-1 gap-2 p-3">
          <View class="h-2 w-3/4 rounded-sm" style={{ backgroundColor: dark() ? "#2a2a2e" : "#e4e4e7" }} />
          <View class="h-2 w-1/2 rounded-sm" style={{ backgroundColor: dark() ? "#1e1e22" : "#ececef" }} />
        </View>
      </View>
    );
  }
  const p = computed(() => CGEAR_CHROME[colorScheme()]);
  return (
    <View class="h-[92px] overflow-hidden rounded-md" style={{ backgroundColor: p().bezel, padding: 3 }}>
      <View class="flex-1 overflow-hidden rounded" style={{ backgroundColor: dark() ? "#07090c" : "#f5f8fa" }}>
        <View class="h-3 flex-row items-center px-1.5" style={{ backgroundColor: p().chrome }}>
          <View class="h-1 w-5 rounded-sm" style={{ backgroundColor: p().lcd }} />
        </View>
        <View class="flex-1 items-center justify-center">
          <Image src={clustersPreviewSvg(p().red, p().blue, p().amber)} style={{ width: 150, height: 54 }} />
        </View>
        <View class="h-3" style={{ backgroundColor: p().chrome }} />
      </View>
    </View>
  );
}

function clustersPreviewSvg(red: string, blue: string, amber: string): string {
  const cluster = (x: number, color: string) =>
    [[0, 0], [0, 18], [15.6, 9], [-15.6, 9]]
      .map(([dx, dy]) => `<polygon points='${hexagonPoints(x + dx, 18 + dy, 9)}' fill='none' stroke='${color}' stroke-width='1.6'/>`)
      .join("");
  const svg = `<svg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 150 54'>${cluster(28, red)}${cluster(75, blue)}${cluster(122, amber)}</svg>`;
  return `data:image/svg+xml,${encodeURIComponent(svg)}`;
}
