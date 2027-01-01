import type { JSX } from "nsh";
import {
  cleanup,
  colorScheme,
  computed,
  effect,
  Image,
  keyboardFrame,
  reduceMotion,
  signal,
  Text,
  View,
} from "nsh";
import type { TitleBarArea } from "nsh/desktop";

import type { ClientRegistry } from "../runtime";
import type { WorkspacePage } from "../runtime/navigationHistory";
import {
  CGEAR_CHROME,
  chamferClipPath,
  contextMeterColor,
  countThreadStatuses,
  formatContextMeterTooltip,
  formatLcdClock,
  formatThreadCountsTooltip,
  litSegments,
  withAlpha,
  type CGearChromePalette,
} from "./cgearTheme";
import { CGearHexButton } from "./CGearHexButton";
import { HUD_FONT_FAMILY } from "./fonts";
import { HostPressureIndicator } from "./HostPressureIndicator";
import { CGearMark } from "./icons";
import { isSoftwareKeyboardOpen } from "./keyboardInset";
import { findModelInfoForSelection } from "./logic";
import { UiTooltip } from "./primitives";
import { nextTheme, themeIconName } from "./Sidebar";
import type { NotificationSettings, ThreadNotificationCoordinator } from "./threadNotifications";
import { ThreadNotificationsControl } from "./ThreadNotificationsControl";
import { resolveContextWindowUsage } from "./tokenUsageFormat";
import { settingsToggleLabel } from "./workspaceLayout";

const FRAME_INSET = 28;
const ROW_MIN_HEIGHT = 36;
const METER_SEGMENTS = 12;
const LCD_FONT = HUD_FONT_FAMILY;

export interface CGearFrameProps {
  registry: ClientRegistry;
  /** The window's title bar: the top row takes its place and keeps clear of the window controls. */
  titleBar: TitleBarArea;
  onOpenHome: () => void;
  onOpenNeedsYou: () => void;
  onOpenSettings: () => void;
  settingsOpen?: boolean;
  onOpenCommandPalette: () => void;
  onOpenServers: () => void;
  /** The sidebar's footer tools, which the bottom row shows in its place. */
  activePage: WorkspacePage;
  onOpenPage: (page: WorkspacePage) => void;
  notifications: NotificationSettings;
  notificationCoordinator: ThreadNotificationCoordinator | null;
  children: JSX.Element;
}

/**
 * The C-Gear theme's window chrome: a chamfered two-tone frame, an LCD top row and a
 * bottom row of readouts and hexagon buttons. With the Clean theme it draws nothing
 * around `children`; the tree stays the same so switching themes never remounts the workspace.
 */
export const hasNativeWindowControls = (titleBar: TitleBarArea): boolean =>
  titleBar.left > 0 || titleBar.right > 0;

/**
 * Resolves the outer bezel and 1px gradient-border wrapper styles for `CGearFrame`.
 * Native desktop windows (macOS traffic lights / OS window controls) render flush with
 * zero bezel, zero border, and no clipPath so they never fight OS corners or crowd controls.
 * Frameless/web windows use a 6px bezel and 1px open-notch chamfered border on all 4 sides.
 */
export function resolveCGearFrameStyles(
  active: boolean,
  titleBar: TitleBarArea,
  palette: CGearChromePalette,
): {
  outer: { backgroundColor: string; padding: number };
  border: { padding: number; backgroundImage: string | undefined; clipPath: string };
} {
  const framed = active && !hasNativeWindowControls(titleBar);
  return {
    outer: {
      backgroundColor: framed ? palette.bezel : "transparent",
      padding: framed ? 6 : 0,
    },
    border: {
      padding: framed ? 1 : 0,
      backgroundImage: framed
        ? `linear-gradient(160deg, ${palette.edgeLight}, ${palette.edgeBlue} 40%, ${palette.edgeLight} 75%, ${palette.edgeBlue})`
        : undefined,
      clipPath: framed ? windowChamferClipPath(FRAME_INSET, titleBar) : "none",
    },
  };
}

export function resolveCGearTopRowPadding(titleBar: TitleBarArea): {
  paddingLeft: number;
  paddingRight: number;
} {
  return {
    paddingLeft: titleBar.left > 0 ? titleBar.left + 8 : FRAME_INSET + 8,
    paddingRight: titleBar.right > 0 ? titleBar.right + 8 : 16,
  };
}

export function CGearFrame(props: CGearFrameProps) {
  const active = computed(() => props.registry.themeStyle() === "cgear");
  const palette = computed(() => CGEAR_CHROME[colorScheme()]);
  const frameStyles = computed(() => resolveCGearFrameStyles(active(), props.titleBar, palette()));

  return (
    <View
      testID="cgear-frame"
      class="relative flex-1 flex-col"
      style={frameStyles().outer}
    >
      <View
        class="flex-1 flex-col"
        style={frameStyles().border}
      >
        <View class="flex-1 flex-col bg-background">
          <If when={active()}>
            <CGearTopRow
              registry={props.registry}
              palette={palette()}
              titleBar={props.titleBar}
              activePage={props.activePage}
              onOpenHome={props.onOpenHome}
              onOpenNeedsYou={props.onOpenNeedsYou}
            />
          </If>
          <View class="flex-1 min-h-0 flex-col">{props.children}</View>
          <If when={active() && !isSoftwareKeyboardOpen(keyboardFrame())}>
            <CGearBottomRow
              registry={props.registry}
              palette={palette()}
              onOpenSettings={props.onOpenSettings}
              settingsOpen={props.settingsOpen}
              onOpenCommandPalette={props.onOpenCommandPalette}
              onOpenServers={props.onOpenServers}
              activePage={props.activePage}
              onOpenPage={props.onOpenPage}
              notifications={props.notifications}
              notificationCoordinator={props.notificationCoordinator}
            />
          </If>
        </View>
      </View>
    </View>
  );
}

/**
 * Cuts the top-left and bottom-right corners at 45 degrees (keeping top-right and bottom-left
 * crisp 90 degrees) for frameless/web windows. Native desktop windows with OS titlebar controls
 * render flush with no chamfer clip so they never crowd window controls or fight OS corners.
 */
export function windowChamferClipPath(inset: number, titleBar: TitleBarArea): string {
  if (hasNativeWindowControls(titleBar)) {
    return "none";
  }
  return chamferClipPath(inset);
}

function useThreadCounts(registry: ClientRegistry) {
  return computed(() =>
    countThreadStatuses(
      registry.allEnvironmentEntries().flatMap((entry) => entry.store.threads()),
    ),
  );
}

function CGearTopRow(props: {
  registry: ClientRegistry;
  palette: CGearChromePalette;
  titleBar: TitleBarArea;
  activePage: WorkspacePage;
  onOpenHome: () => void;
  onOpenNeedsYou: () => void;
}) {
  const now = signal(new Date());
  effect(() => {
    const timer = setInterval(() => now.set(new Date()), 15_000);
    cleanup(() => clearInterval(timer));
  });
  const clock = computed(() => formatLcdClock(now()));
  const needsYou = computed(() => props.registry.getAllPendingAttention().length);
  const servers = computed(() => {
    const entries = props.registry.allEnvironmentEntries();
    const connected = entries.filter((entry) => entry.store.connectionState() === "connected").length;
    return { connected, total: entries.length };
  });
  const activeConnection = computed(
    () => props.registry.activeStore()?.connectionState() ?? "disconnected",
  );
  const activeName = computed(() => {
    const id = props.registry.activeEnvironmentId();
    const env = props.registry.environments().find((item) => item.environmentId === id);
    return env?.displayName ?? "No server";
  });
  const signalBars = computed(() =>
    activeConnection() === "connected" ? 4 : activeConnection() === "connecting" ? 2 : 0,
  );
  const p = () => props.palette;
  const height = () => Math.max(ROW_MIN_HEIGHT, props.titleBar.height);

  return (
    <View
      testID="cgear-top-row"
      desktop={{ windowDrag: true }}
      class="shrink-0 flex-row items-center gap-3"
      style={{
        height: height(),
        // Clear native window controls, or the top-left chamfer on frameless/web windows.
        ...resolveCGearTopRowPadding(props.titleBar),
        backgroundColor: p().chrome,
        borderBottomWidth: 1,
        borderBottomColor: p().chromeLine,
      }}
    >
      <View class="flex-row items-end gap-0.5" accessible role="text" accessibilityLabel={`Time ${clock().time} ${clock().meridiem}`}>
        <Text style={lcdText(p(), 15)}>{clock().time}</Text>
        <Text style={{ ...lcdText(p(), 10), marginBottom: 1 }}>{clock().meridiem}</Text>
      </View>
      <If when={needsYou() > 0}>
        <View
          role="button"
          focusable
          testID="cgear-needs-you"
          accessibilityLabel={`${needsYou()} need you. Open Needs You`}
          onPress={props.onOpenNeedsYou}
          class="flex-row items-center gap-1.5 rounded px-1.5 py-0.5"
          style={pulse(2200)}
        >
          <View style={{ width: 7, height: 7, borderRadius: 4, backgroundColor: p().red, boxShadow: `0 0 6px ${p().red}` }} />
          <Text style={capText(p().red)}>{`${needsYou()} NEED YOU`}</Text>
        </View>
      </If>
      <View class="flex-1" />
      <UiTooltip
        text="Home — Command Radar"
        side="bottom"
        trigger={
          <View
            role="button"
            focusable
            testID="cgear-top-home"
            accessibilityLabel="Home — Command Radar"
            accessibilityState={{ selected: props.activePage === "home" }}
            onPress={props.onOpenHome}
            class="flex-row items-center gap-2 rounded-sm px-1.5 py-0.5 cursor-pointer hover:bg-white/10 active:opacity-80"
          >
            <CGearMark class="size-4 shrink-0" dark />
            <Text
              style={{
                color: props.activePage === "home" ? p().lcd : p().chromeForeground,
                fontFamily: HUD_FONT_FAMILY,
                fontSize: 12,
                fontWeight: "700",
                letterSpacing: 3.6,
              }}
            >
              C-GEAR
            </Text>
          </View>
        }
      />
      <View class="flex-1" />
      <View
        class="flex-row items-center gap-2"
        accessible
        role="text"
        accessibilityLabel={`${servers().connected} of ${servers().total} servers connected`}
      >
        <Text style={capText(p().chromeMuted)}>SERVERS</Text>
        <View
          class="flex-row gap-0.5 rounded-sm p-0.5"
          style={{ borderWidth: 1.5, borderColor: p().lcd, boxShadow: `0 0 6px ${withAlpha(p().lcd, 0.4)}` }}
        >
          {[0, 1, 2, 3].map((index) => (
            <View
              style={{
                width: 6,
                height: 9,
                borderRadius: 1,
                backgroundColor: index < Math.min(4, servers().connected) ? p().lcd : "transparent",
                borderWidth: index < Math.min(4, servers().connected) ? 0 : 1,
                borderColor: withAlpha(p().lcd, 0.35),
              }}
            />
          ))}
        </View>
      </View>
      <View
        class="flex-row items-center gap-2"
        accessible
        role="text"
        accessibilityLabel={`${activeName()} ${activeConnection()}`}
      >
        <Text class="truncate" style={{ ...capText(p().chromeMuted), maxWidth: 140 }}>{activeName().toUpperCase()}</Text>
        <View class="flex-row items-end gap-0.5" style={{ height: 14 }}>
          {[4, 7, 10, 14].map((barHeight, index) => (
            <View
              style={{
                width: 3,
                height: barHeight,
                borderRadius: 1,
                backgroundColor: index < signalBars() ? p().chromeForeground : withAlpha(p().chromeForeground, 0.22),
              }}
            />
          ))}
        </View>
      </View>
    </View>
  );
}

function CGearBottomRow(props: {
  registry: ClientRegistry;
  palette: CGearChromePalette;
  onOpenSettings: () => void;
  settingsOpen?: boolean;
  onOpenCommandPalette: () => void;
  onOpenServers: () => void;
  activePage: WorkspacePage;
  onOpenPage: (page: WorkspacePage) => void;
  notifications: NotificationSettings;
  notificationCoordinator: ThreadNotificationCoordinator | null;
}) {
  const counts = useThreadCounts(props.registry);
  const theme = computed(() => props.registry.theme());
  // A second press on a lit page button goes back to the chat, as the sidebar's buttons do.
  const togglePage = (page: WorkspacePage) => props.onOpenPage(props.activePage === page ? "chat" : page);
  const activeStore = computed(() => props.registry.activeStore());
  const activeDetail = computed(() => activeStore()?.activeThreadDetail() ?? null);
  const activeThread = computed(() => {
    const store = activeStore();
    const threadId = props.registry.activeThreadId();
    if (!store || threadId === null) return null;
    const detail = activeDetail();
    if (detail !== null && detail.thread.id === threadId) return detail.thread;
    return store.threads().find((thread) => thread.id === threadId) ?? null;
  });
  const contextUsage = computed(() => {
    const store = activeStore();
    const thread = activeThread();
    if (!thread) return resolveContextWindowUsage([], null);
    const modelInfo = findModelInfoForSelection(store, thread.modelSelection);
    return resolveContextWindowUsage(activeDetail()?.runs ?? [], modelInfo?.contextWindow);
  });
  const ctxPercent = computed(() => contextUsage().usedPercent);
  const ctxLit = computed(() => {
    const pct = ctxPercent();
    return pct === null ? 0 : litSegments(pct, 100, METER_SEGMENTS);
  });
  const p = () => props.palette;
  const ctxColor = computed(() => contextMeterColor(p(), ctxPercent()));
  const ctxLabel = computed(() => {
    const pct = ctxPercent();
    return pct === null ? "CTX --" : `CTX ${pct}%`;
  });
  const ctxTooltip = computed(() => {
    const info = contextUsage();
    return formatContextMeterTooltip(info.usedTokens, info.maxTokens, info.usedPercent);
  });
  const threadTooltip = computed(() => formatThreadCountsTooltip(counts()));
  const pieGradient = computed(() => {
    const { running, needs, failed, total } = counts();
    if (total === 0) return `conic-gradient(${withAlpha(p().lcd, 0.25)} 0 100%)`;
    const a = (running / total) * 100;
    const b = a + (needs / total) * 100;
    const c = b + (failed / total) * 100;
    return `conic-gradient(${p().blue} 0 ${a}%, ${p().red} ${a}% ${b}%, ${p().amber} ${b}% ${c}%, ${p().lcd} ${c}% 100%)`;
  });

  return (
    <View
      testID="cgear-bottom-row"
      class="shrink-0 flex-row items-center gap-3"
      style={{
        height: 42,
        paddingLeft: FRAME_INSET + 14,
        paddingRight: FRAME_INSET + 14,
        backgroundColor: p().chrome,
        borderTopWidth: 1,
        borderTopColor: p().chromeLine,
      }}
    >
      <UiTooltip
        text={threadTooltip()}
        side="top"
        align="start"
        trigger={
          <View
            testID="cgear-thread-pie"
            accessible
            role="text"
            accessibilityLabel={`${counts().total} active threads: ${counts().running} running, ${counts().needs} waiting, ${counts().failed} failed, ${counts().idle} idle`}
            class="flex-row items-center gap-2"
          >
            <View
              style={{
                width: 20,
                height: 20,
                borderRadius: 10,
                backgroundImage: pieGradient(),
                borderWidth: 1.5,
                borderColor: p().chromeLine,
              }}
            />
            <Text style={capText(p().chromeMuted)}>{`THREADS ${counts().total}`}</Text>
          </View>
        }
      />
      <UiTooltip
        text={ctxTooltip()}
        side="top"
        align="center"
        trigger={
          <View class="flex-row items-center gap-3" style={{ marginLeft: 10 }}>
            <Text
              testID="cgear-ctx-label"
              style={capText(ctxPercent() !== null && ctxPercent()! >= 75 ? ctxColor() : p().chromeMuted)}
            >
              {ctxLabel()}
            </Text>
            <View
              testID="cgear-ctx-meter"
              class="flex-row items-center gap-1 px-3"
              style={{ height: 18, minWidth: 220 }}
              accessible
              role="progressbar"
              accessibilityLabel={`Context window usage: ${ctxTooltip()}`}
            >
              <Image
                src={meterFrameSvg(ctxColor())}
                class="absolute inset-0"
                style={{ filter: `drop-shadow(0 0 3px ${withAlpha(ctxColor(), 0.6)})` }}
              />
              {Array.from({ length: METER_SEGMENTS }, (_, index) => (
                <View
                  style={{
                    width: 13,
                    height: 8,
                    borderRadius: 1,
                    transform: [{ skewX: "-20deg" }],
                    backgroundColor: index < ctxLit() ? ctxColor() : withAlpha(ctxColor(), 0.2),
                    ...(index < ctxLit() && activeThread()?.status === "running" ? pulse(1600, index * 110) : {}),
                  }}
                />
              ))}
            </View>
          </View>
        }
      />
      <View class="flex-1" />
      <HostPressureIndicator registry={props.registry} />
      <View class="flex-row items-center gap-1.5">
        <CGearHexButton
          palette={p()}
          icon="settings"
          label={settingsToggleLabel(props.settingsOpen === true)}
          active={props.settingsOpen === true}
          testID="cgear-open-settings"
          onPress={props.onOpenSettings}
        />
        <CGearHexButton
          palette={p()}
          icon="gitPullRequest"
          label={props.activePage === "pull-requests" ? "Return to chat from Pull Requests" : "Open Pull Requests inbox"}
          testID="cgear-nav-pull-requests"
          active={props.activePage === "pull-requests"}
          onPress={() => togglePage("pull-requests")}
        />
        <CGearHexButton
          palette={p()}
          icon="circleDot"
          label={props.activePage === "issues" ? "Return to chat from Issues" : "Open Issues inbox"}
          testID="cgear-nav-issues"
          active={props.activePage === "issues"}
          onPress={() => togglePage("issues")}
        />
        <If when={props.notificationCoordinator !== null}>
          <ThreadNotificationsControl
            cgearPalette={p()}
            preferences={props.notifications.preferences()}
            permissionState={props.notifications.permission()}
            permissionMessage={props.notifications.message()}
            pendingCount={props.notificationCoordinator?.pendingCount() ?? 0}
            toastCount={props.notificationCoordinator?.toasts().length ?? 0}
            onSelectMode={props.notifications.selectMode}
            onToggleInApp={(inAppEnabled) => void props.notifications.update({ inAppEnabled })}
            onToggleOnlyWhenNeeded={(onlyWhenNeeded) => void props.notifications.update({ onlyWhenNeeded })}
            onClearAll={() => props.notificationCoordinator?.clearAll()}
          />
        </If>
        <CGearHexButton
          palette={p()}
          icon={themeIconName(theme())}
          label={`Color theme: ${theme()}. Switch to ${nextTheme(theme())}`}
          testID="cgear-theme-toggle"
          onPress={() => void props.registry.setTheme(nextTheme(theme())).catch(() => {})}
        />
        <CGearHexButton palette={p()} icon="command" label="Open command palette" testID="cgear-open-commands" onPress={props.onOpenCommandPalette} />
        <CGearHexButton palette={p()} icon="server" label="Pair server" testID="cgear-open-servers" onPress={props.onOpenServers} />
      </View>
    </View>
  );
}

/** NSH's native pulse, for the live parts of the chrome; still when the user asks for less motion. */
export function pulse(durationMs: number, delayMs = 0) {
  return reduceMotion()
    ? {}
    : {
        animationName: "pulse" as const,
        animationDuration: durationMs,
        animationDelay: delayMs,
        animationIterationCount: "infinite" as const,
        animationTimingFunction: "ease-in-out" as const,
        animationFrameRate: 30,
      };
}

function lcdText(p: CGearChromePalette, size: number) {
  return {
    color: p.lcd,
    fontFamily: LCD_FONT,
    fontSize: size,
    fontWeight: "700" as const,
    fontVariant: ["tabular-nums" as const],
    letterSpacing: 0.6,
    textShadow: `0 0 6px ${withAlpha(p.lcd, 0.6)}`,
  };
}

function capText(color: string) {
  return {
    color,
    fontFamily: LCD_FONT,
    fontSize: 10,
    fontWeight: "700" as const,
    fontVariant: ["tabular-nums" as const],
    letterSpacing: 0.8,
  };
}

function svgUri(svg: string): string {
  return `data:image/svg+xml,${encodeURIComponent(svg)}`;
}

function meterFrameSvg(color: string): string {
  return svgUri(
    `<svg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 220 18' preserveAspectRatio='none'><polygon points='8,1 212,1 219,9 212,17 8,17 1,9' fill='none' stroke='${color}' stroke-width='1.5' vector-effect='non-scaling-stroke'/></svg>`,
  );
}
