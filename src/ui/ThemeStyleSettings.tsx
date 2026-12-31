import { computed, Image, signal, Text, View } from "nsh";
import { Badge, toast } from "nsh-shadcn";

import type { ClientRegistry, ThemePreference, ThemeStyle } from "../runtime";
import {
  WIREFRAME_PALETTES,
  resolveThemePreviewMode,
  themePreviewCaption,
  type ResolvedAppearance,
} from "./appearanceSettingsLogic";
import { CGEAR_CHROME, hexagonPoints } from "./cgearTheme";

const THEME_OPTIONS: readonly ThemeStyle[] = ["clean", "cgear"];

const THEME_COPY: Record<ThemeStyle, { title: string; description: string }> = {
  clean: {
    title: "Clean",
    description: "Neutral surfaces with crisp borders and minimal chrome.",
  },
  cgear: {
    title: "C-Gear",
    description: "Handheld bezel, glowing LCD readouts, and chamfered frames.",
  },
};

/** Saves the theme, reporting a failed write; the shown theme follows the saved one. */
export async function applyThemeStyle(registry: ClientRegistry, style: ThemeStyle): Promise<void> {
  try {
    await registry.setThemeStyle(style);
  } catch (error) {
    toast.error(`Could not save the theme: ${error instanceof Error ? error.message : String(error)}`);
  }
}

export interface ThemeStyleSettingsProps {
  registry: ClientRegistry;
  colorMode: ThemePreference;
}

/** Two hero preview cards for choosing between Clean and C-Gear themes. */
export function ThemeStyleSettings(props: ThemeStyleSettingsProps) {
  const saving = signal(false);
  const current = computed(() => props.registry.themeStyle());
  const choose = async (style: ThemeStyle) => {
    if (saving() || style === current()) return;
    saving.set(true);
    try {
      await applyThemeStyle(props.registry, style);
    } finally {
      saving.set(false);
    }
  };

  return (
    <View
      class="flex-row gap-4"
      role="radiogroup"
      accessibilityLabel="Theme"
      testID="settings-theme-style-group"
    >
      <Each of={THEME_OPTIONS} key={(style) => style}>
        {(style) => {
          const id = style();
          const isActive = () => current() === id;
          const caption = () => themePreviewCaption(props.colorMode);
          return (
            <View
              role="radio"
              focusable
              accessibilityLabel={`${THEME_COPY[id].title}: ${THEME_COPY[id].description} (${caption()} preview)`}
              accessibilityState={{ checked: isActive(), disabled: saving() }}
              testID={`settings-theme-style-${id}`}
              onPress={() => void choose(id)}
              class="flex-1 min-w-0 cursor-pointer gap-3 rounded-xl border p-3 transition-colors focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
              classList={{
                "border-ring bg-accent/30 ring-1 ring-inset ring-ring": isActive(),
                "border-border bg-card hover:bg-accent/20": !isActive(),
                "opacity-60": saving(),
              }}
            >
              <ThemePreview style={id} colorMode={props.colorMode} />
              <View class="gap-1 px-0.5">
                <View class="flex-row items-center justify-between gap-2">
                  <Text
                    class="text-sm font-semibold"
                    classList={{
                      "text-foreground": isActive(),
                      "text-muted-foreground": !isActive(),
                    }}
                  >
                    {THEME_COPY[id].title}
                  </Text>
                  <If
                    when={isActive()}
                    else={
                      <Text class="text-[11px] font-medium text-muted-foreground">
                        {caption()}
                      </Text>
                    }
                  >
                    <Badge label="Active" variant="default" />
                  </If>
                </View>
                <Text class="text-xs leading-snug text-muted-foreground">
                  {THEME_COPY[id].description}
                </Text>
              </View>
            </View>
          );
        }}
      </Each>
    </View>
  );
}

function ThemeWireframePane(props: { style: ThemeStyle; mode: ResolvedAppearance }) {
  return (
    <If
      when={props.style === "clean"}
      else={<CGearWireframePane mode={props.mode} />}
    >
      <CleanWireframePane mode={props.mode} />
    </If>
  );
}

function ThemePreview(props: { style: ThemeStyle; colorMode: ThemePreference }) {
  const previewMode = () => resolveThemePreviewMode(props.colorMode);

  return (
    <View
      testID={`settings-theme-style-preview-${props.style}`}
      class="relative w-full overflow-hidden rounded-lg border border-border/70"
      style={{ height: 132 }}
    >
      <If
        when={previewMode() === "split"}
        else={
          <ThemeWireframePane
            style={props.style}
            mode={previewMode() === "dark" ? "dark" : "light"}
          />
        }
      >
        <View class="absolute inset-y-0 left-0 overflow-hidden" style={{ width: "50%" }}>
          <View class="absolute inset-y-0 left-0" style={{ width: "200%" }}>
            <ThemeWireframePane style={props.style} mode="light" />
          </View>
        </View>
        <View class="absolute inset-y-0 right-0 overflow-hidden" style={{ width: "50%" }}>
          <View class="absolute inset-y-0 right-0" style={{ width: "200%" }}>
            <ThemeWireframePane style={props.style} mode="dark" />
          </View>
        </View>
        <View
          testID={`settings-theme-style-split-${props.style}`}
          class="absolute inset-y-0"
          style={{
            left: "50%",
            width: 1,
            backgroundColor: "rgba(128, 128, 136, 0.55)",
          }}
        />
      </If>
    </View>
  );
}

function CleanWireframePane(props: { mode: ResolvedAppearance }) {
  const p = () => WIREFRAME_PALETTES[props.mode];
  return (
    <View
      testID={`settings-theme-style-pane-clean-${props.mode}`}
      class="absolute inset-0"
      style={{ backgroundColor: p().canvas }}
    >
      {/* Sidebar column */}
      <View
        class="absolute inset-y-0 left-0"
        style={{
          width: "24%",
          backgroundColor: p().sidebar,
          borderRightWidth: 1,
          borderRightColor: p().border,
        }}
      />
      {/* Sidebar brand/new pill */}
      <View
        class="absolute rounded"
        style={{
          left: "4%",
          top: "8.5%",
          width: "16%",
          height: "8.5%",
          backgroundColor: p().surface,
          borderWidth: 1,
          borderColor: p().border,
        }}
      />
      {/* Sidebar thread rows */}
      <View
        class="absolute rounded"
        style={{
          left: "4%",
          top: "24%",
          width: "16%",
          height: "7%",
          backgroundColor: p().accentSurface,
        }}
      />
      <View
        class="absolute rounded"
        style={{
          left: "4%",
          top: "35.5%",
          width: "14%",
          height: "6.5%",
          backgroundColor: p().messageSurface,
          opacity: 0.72,
        }}
      />
      <View
        class="absolute rounded"
        style={{
          left: "4%",
          top: "46.5%",
          width: "12%",
          height: "6.5%",
          backgroundColor: p().messageSurface,
          opacity: 0.45,
        }}
      />

      {/* Neutral top header bar */}
      <View
        class="absolute top-0 right-0 flex-row items-center justify-between px-2.5"
        style={{
          left: "24%",
          height: "15%",
          backgroundColor: p().surface,
          borderBottomWidth: 1,
          borderBottomColor: p().border,
        }}
      >
        <View
          class="rounded-sm"
          style={{
            width: "28%",
            height: 5,
            backgroundColor: p().line,
          }}
        />
        <View
          class="rounded-full"
          style={{
            width: 7,
            height: 7,
            backgroundColor: p().lineSoft,
          }}
        />
      </View>

      {/* User message bubble */}
      <View
        class="absolute rounded-md"
        style={{
          right: "27%",
          top: "24%",
          width: "28%",
          height: "11.5%",
          backgroundColor: p().messageSurface,
        }}
      />

      {/* Assistant message lines */}
      <View
        class="absolute rounded-sm"
        style={{
          left: "28.5%",
          top: "42.5%",
          width: "36%",
          height: "5%",
          backgroundColor: p().line,
        }}
      />
      <View
        class="absolute rounded-sm"
        style={{
          left: "28.5%",
          top: "52%",
          width: "28%",
          height: "5%",
          backgroundColor: p().lineSoft,
        }}
      />
      <View
        class="absolute rounded-sm"
        style={{
          left: "28.5%",
          top: "61.5%",
          width: "19%",
          height: "5%",
          backgroundColor: p().lineSoft,
          opacity: 0.75,
        }}
      />

      {/* Floating right inspector card */}
      <View
        class="absolute rounded-md"
        style={{
          right: "4.5%",
          top: "23%",
          width: "19%",
          height: "46%",
          backgroundColor: p().surface,
          borderWidth: 1,
          borderColor: p().border,
        }}
      >
        <View
          class="absolute rounded-full"
          style={{
            left: "16%",
            top: "18%",
            width: 5,
            height: 5,
            backgroundColor: p().statusOk,
            opacity: 0.85,
          }}
        />
        <View
          class="absolute rounded-sm"
          style={{
            left: "38%",
            top: "19.5%",
            width: "46%",
            height: 3.5,
            backgroundColor: p().line,
          }}
        />
        <View
          class="absolute rounded-full"
          style={{
            left: "16%",
            top: "46%",
            width: 5,
            height: 5,
            backgroundColor: p().messageAction,
            opacity: 0.85,
          }}
        />
        <View
          class="absolute rounded-sm"
          style={{
            left: "38%",
            top: "47.5%",
            width: "42%",
            height: 3.5,
            backgroundColor: p().line,
          }}
        />
        <View
          class="absolute rounded-full"
          style={{
            left: "16%",
            top: "74%",
            width: 5,
            height: 5,
            backgroundColor: p().statusWarn,
            opacity: 0.8,
          }}
        />
        <View
          class="absolute rounded-sm"
          style={{
            left: "38%",
            top: "75.5%",
            width: "36%",
            height: 3.5,
            backgroundColor: p().lineSoft,
          }}
        />
      </View>

      {/* Composer pill with monochrome primary send dot */}
      <View
        class="absolute flex-row items-center justify-between rounded-md px-2"
        style={{
          left: "28.5%",
          right: "4.5%",
          bottom: "8%",
          height: "16%",
          backgroundColor: p().surface,
          borderWidth: 1,
          borderColor: p().border,
        }}
      >
        <View
          class="rounded-full"
          style={{
            width: "38%",
            height: 4,
            backgroundColor: p().lineSoft,
          }}
        />
        <View
          class="rounded-full"
          style={{
            width: 9,
            height: 9,
            backgroundColor: p().messageAction,
          }}
        />
      </View>
    </View>
  );
}

function CGearWireframePane(props: { mode: ResolvedAppearance }) {
  const dark = () => props.mode === "dark";
  const p = () => CGEAR_CHROME[props.mode];
  const screenBg = () => (dark() ? "#07090c" : "#f5f8fa");
  const railBg = () => (dark() ? "#0b1117" : "#eaf0f4");
  const railBorder = () => (dark() ? "rgba(61, 184, 255, 0.22)" : "#c9d8e2");
  const rowMuted = () => (dark() ? "rgba(230, 237, 242, 0.16)" : "rgba(14, 26, 35, 0.14)");
  const rowAccent = () => (dark() ? "rgba(61, 184, 255, 0.28)" : "rgba(10, 111, 159, 0.2)");

  return (
    <View
      testID={`settings-theme-style-pane-cgear-${props.mode}`}
      class="absolute inset-0"
      style={{ backgroundColor: p().bezel, padding: 4 }}
    >
      <View
        class="relative flex-1 overflow-hidden"
        style={{
          backgroundColor: screenBg(),
          borderRadius: 3,
          borderWidth: 1,
          borderColor: p().chromeLine,
        }}
      >
        {/* Top handheld LCD chrome bar */}
        <View
          class="flex-row items-center justify-between px-2"
          style={{
            height: 18,
            backgroundColor: p().chrome,
            borderBottomWidth: 1,
            borderBottomColor: p().chromeLine,
          }}
        >
          <View class="flex-row items-center gap-1.5">
            <View class="rounded-full" style={{ width: 5, height: 5, backgroundColor: p().lcd }} />
            <View class="rounded-sm" style={{ width: 26, height: 4, backgroundColor: p().lcd, opacity: 0.9 }} />
            <View class="rounded-sm" style={{ width: 16, height: 3, backgroundColor: p().chromeMuted, opacity: 0.4 }} />
          </View>
          <View class="flex-row items-center gap-1">
            <View class="rounded-sm" style={{ width: 6, height: 4, backgroundColor: p().blue, opacity: 0.8 }} />
            <View class="rounded-sm" style={{ width: 6, height: 4, backgroundColor: p().amber, opacity: 0.8 }} />
          </View>
        </View>

        {/* Main handheld screen with LCD rails and neon hexagon clusters */}
        <View class="relative flex-1 overflow-hidden">
          {/* Left chamfered sidebar rail */}
          <View
            class="absolute inset-y-0 left-0"
            style={{
              width: "21%",
              backgroundColor: railBg(),
              borderRightWidth: 1,
              borderRightColor: railBorder(),
            }}
          />
          <View
            class="absolute"
            style={{
              left: "3.5%",
              top: "14%",
              width: "14%",
              height: 5,
              backgroundColor: rowAccent(),
            }}
          />
          <View
            class="absolute"
            style={{
              left: "3.5%",
              top: "30%",
              width: "12%",
              height: 4,
              backgroundColor: rowMuted(),
            }}
          />
          <View
            class="absolute"
            style={{
              left: "3.5%",
              top: "44%",
              width: "10%",
              height: 4,
              backgroundColor: rowMuted(),
              opacity: 0.65,
            }}
          />

          {/* Centered neon hexagon clusters SVG */}
          <View
            class="absolute inset-y-0 right-0 items-center justify-center"
            style={{ left: "21%" }}
          >
            <Image
              src={clustersPreviewSvg(p().red, p().blue, p().amber, dark())}
              class="h-full w-full"
            />
          </View>

          {/* Subtle bottom-right chamfered action indicator */}
          <View
            class="absolute"
            style={{
              right: "5%",
              bottom: "10%",
              width: 24,
              height: 5,
              backgroundColor: p().blue,
              opacity: dark() ? 0.55 : 0.45,
            }}
          />
        </View>

        {/* Bottom handheld LCD chrome bar with meter segments */}
        <View
          class="flex-row items-center justify-between px-2"
          style={{
            height: 15,
            backgroundColor: p().chrome,
            borderTopWidth: 1,
            borderTopColor: p().chromeLine,
          }}
        >
          <View class="flex-row items-center gap-0.5">
            <View style={{ width: 6, height: 4, backgroundColor: p().lcd }} />
            <View style={{ width: 6, height: 4, backgroundColor: p().lcd }} />
            <View style={{ width: 6, height: 4, backgroundColor: p().lcd }} />
            <View style={{ width: 6, height: 4, backgroundColor: p().lcd, opacity: 0.25 }} />
            <View style={{ width: 6, height: 4, backgroundColor: p().lcd, opacity: 0.25 }} />
          </View>
          <View class="flex-row items-center gap-1">
            <View style={{ width: 4, height: 4, backgroundColor: p().red }} />
            <View style={{ width: 4, height: 4, backgroundColor: p().amber }} />
            <View style={{ width: 4, height: 4, backgroundColor: p().green }} />
          </View>
        </View>
      </View>
    </View>
  );
}

function clustersPreviewSvg(red: string, blue: string, amber: string, dark: boolean): string {
  const glow = dark ? "0.28" : "0.14";
  const cluster = (x: number, color: string) =>
    [
      [0, 0],
      [0, 20],
      [17.3, 10],
      [-17.3, 10],
    ]
      .map(
        ([dx, dy]) =>
          `<polygon points='${hexagonPoints(x + dx, 24 + dy, 10)}' fill='${color}' fill-opacity='${glow}' stroke='${color}' stroke-width='1.6'/>`,
      )
      .join("");
  const lines = `<line x1='8' y1='42' x2='182' y2='42' stroke='${blue}' stroke-opacity='${dark ? "0.18" : "0.14"}' stroke-width='1'/>`;
  const svg = `<svg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 190 68' preserveAspectRatio='xMidYMid meet'>${lines}${cluster(36, red)}${cluster(95, blue)}${cluster(154, amber)}</svg>`;
  return `data:image/svg+xml,${encodeURIComponent(svg)}`;
}
