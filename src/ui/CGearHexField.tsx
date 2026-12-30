import { colorScheme, computed, Image, reduceMotion, signal, Text, View } from "nsh";

import type { ClientRegistry } from "../runtime";
import {
  withAlpha,
  CGEAR_CHROME,
  countThreadStatuses,
  hexagonCellCenter,
  hexagonPoints,
  type CGearChromePalette,
} from "./cgearTheme";
import { pulse } from "./CGearChrome";
import { HUD_FONT_FAMILY } from "./fonts";

const WIDTH = 600;
const HEIGHT = 300;
const CELL = 26;
const LABEL_FONT = HUD_FONT_FAMILY;

/** Axial cells of one cluster: [q, r, strength 0..1]. The first cell carries the callout. */
type Cell = readonly [number, number, number];
const RED_CELLS: readonly Cell[] = [[0, 0, 1], [0, 1, 0.7], [-1, 1, 0.55], [-1, 0, 0.45], [0, -1, 0.6], [1, -1, 0.35], [-1, 2, 0.3], [0, 2, 0.4]];
const BLUE_CELLS: readonly Cell[] = [[0, 0, 1], [0, 1, 0.75], [1, 0, 0.55], [1, 1, 0.5], [0, 2, 0.6], [-1, 1, 0.4], [1, -1, 0.3], [-1, 2, 0.25]];
const AMBER_CELLS: readonly Cell[] = [[0, 0, 1], [1, -1, 0.6], [1, 0, 0.7], [0, 1, 0.55], [1, 1, 0.4], [2, -1, 0.3], [0, 2, 0.35], [2, 0, 0.25]];

export type CGearClusterKey = "needs" | "running" | "servers";

interface ClusterSpec {
  readonly key: CGearClusterKey;
  readonly x: number;
  readonly y: number;
  readonly cells: readonly Cell[];
  readonly color: (p: CGearChromePalette) => string;
}

const CLUSTERS: readonly ClusterSpec[] = [
  { key: "needs", x: 110, y: 120, cells: RED_CELLS, color: (p) => p.red },
  { key: "running", x: 290, y: 100, cells: BLUE_CELLS, color: (p) => p.blue },
  { key: "servers", x: 435, y: 120, cells: AMBER_CELLS, color: (p) => p.amber },
];
const LEADER = { dx: 46, dy: -62 };
/** Wide enough for "NEEDS YOU · 99" on one line; a callout near the field edge must not wrap. */
const CALLOUT_WIDTH = 150;

export interface CGearHexFieldProps {
  registry: ClientRegistry;
  /** Dims every cluster and drops the callouts, for screens whose own text says the state. */
  quiet?: boolean;
  onOpenNeedsYou?: () => void;
  onOpenRunning?: () => void;
  onOpenServers?: () => void;
}

export interface CGearClusterHandlers {
  onOpenNeedsYou?: () => void;
  onOpenRunning?: () => void;
  onOpenServers?: () => void;
}

export interface CGearClusterBounds {
  readonly key: CGearClusterKey;
  readonly left: number;
  readonly top: number;
  readonly width: number;
  readonly height: number;
}

export function resolveCGearClusterHandler(
  key: CGearClusterKey,
  handlers: CGearClusterHandlers,
): (() => void) | undefined {
  if (key === "needs") return handlers.onOpenNeedsYou;
  if (key === "running") return handlers.onOpenRunning;
  return handlers.onOpenServers;
}

export function getCGearClusterHitBounds(): readonly CGearClusterBounds[] {
  const halfH = (CELL * Math.sqrt(3)) / 2;
  return CLUSTERS.map((cluster) => {
    let minX = Number.POSITIVE_INFINITY;
    let maxX = Number.NEGATIVE_INFINITY;
    let minY = Number.POSITIVE_INFINITY;
    let maxY = Number.NEGATIVE_INFINITY;
    for (const [q, r] of cluster.cells) {
      const [cx, cy] = hexagonCellCenter(cluster.x, cluster.y, CELL, q, r);
      minX = Math.min(minX, cx - CELL);
      maxX = Math.max(maxX, cx + CELL);
      minY = Math.min(minY, cy - halfH);
      maxY = Math.max(maxY, cy + halfH);
    }
    return {
      key: cluster.key,
      left: Math.round(minX),
      top: Math.round(minY),
      width: Math.round(maxX - minX),
      height: Math.round(maxY - minY),
    };
  });
}

function clusterAccessibilityLabel(key: CGearClusterKey, count: number): string {
  if (key === "needs") return `Open Needs You, ${count} waiting`;
  if (key === "running") return `Open All Topics, ${count} running`;
  return `Open Servers, ${count} connected`;
}

/**
 * The C-Gear theme's signature: three neon hexagon clusters with ring-and-leader callouts,
 * one each for Needs You, running threads and connected servers. Powers the permanent Home /
 * Command Radar Hub and also appears dimmed in empty states.
 */
export function CGearHexField(props: CGearHexFieldProps) {
  const palette = computed(() => CGEAR_CHROME[colorScheme()]);
  const hoveredCluster = signal<CGearClusterKey | null>(null);
  const needs = computed(() => props.registry.getAllPendingAttention().length);
  const running = computed(
    () =>
      countThreadStatuses(props.registry.allEnvironmentEntries().flatMap((entry) => entry.store.threads()))
        .running,
  );
  const servers = computed(
    () =>
      props.registry.allEnvironmentEntries().filter((entry) => entry.store.connectionState() === "connected")
        .length,
  );
  const value = (key: CGearClusterKey) =>
    key === "needs" ? needs() : key === "running" ? running() : servers();
  const label = (key: CGearClusterKey) =>
    key === "needs" ? "NEEDS YOU" : key === "running" ? "RUNNING" : "SERVERS";
  const glow = computed(() =>
    `drop-shadow(0 0 4px ${withAlpha(palette().blue, colorScheme() === "dark" ? 0.45 : 0.2)})`,
  );
  const hitBounds = getCGearClusterHitBounds();
  const hasInteractiveClusters = () =>
    props.quiet !== true &&
    (props.onOpenNeedsYou !== undefined ||
      props.onOpenRunning !== undefined ||
      props.onOpenServers !== undefined);

  return (
    <View
      testID="cgear-hex-field"
      class="relative shrink-0 self-center"
      style={{ width: WIDTH, height: HEIGHT }}
      accessible={props.quiet !== true && !hasInteractiveClusters()}
      role={hasInteractiveClusters() ? undefined : "text"}
      accessibilityLabel={
        hasInteractiveClusters()
          ? undefined
          : `${needs()} need you, ${running()} running, ${servers()} servers connected`
      }
    >
      {CLUSTERS.map((cluster, index) => {
        const hot = () => props.quiet !== true && value(cluster.key) > 0;
        const hovered = () => props.quiet !== true && hoveredCluster() === cluster.key;
        return (
          <>
            <Image
              src={clusterSvg(palette(), cluster, props.quiet === true ? 0.3 : hovered() ? 0.85 : 0.5)}
              class="absolute inset-0"
              style={{ filter: glow() }}
            />
            {/* The same cells again at full strength, breathing on its own beat: the field looks live. */}
            <Image
              src={clusterSvg(palette(), cluster, props.quiet === true ? 0.45 : hot() || hovered() ? 1 : 0.7)}
              class="absolute inset-0"
              style={{ filter: glow(), ...pulse(3200 + index * 700, index * 900) }}
            />
            <If when={hot() && !reduceMotion()}>
              <PingRing color={cluster.color(palette())} center={hexagonCellCenter(cluster.x, cluster.y, CELL, 0, 0)} />
            </If>
          </>
        );
      })}
      <If when={props.quiet !== true}>
        <Image src={calloutsSvg(palette())} class="absolute inset-0" />
      </If>
      {props.quiet === true
        ? null
        : hitBounds.map((bounds) => {
            const handler = resolveCGearClusterHandler(bounds.key, props);
            if (handler === undefined) return null;
            return (
              <View
                testID={`cgear-cluster-${bounds.key}`}
                class="absolute cursor-pointer"
                style={{
                  left: bounds.left,
                  top: bounds.top,
                  width: bounds.width,
                  height: bounds.height,
                }}
                role="button"
                focusable={false}
                accessibilityLabel={clusterAccessibilityLabel(bounds.key, value(bounds.key))}
                onMouseEnter={() => hoveredCluster.set(bounds.key)}
                onMouseLeave={() => {
                  if (hoveredCluster() === bounds.key) hoveredCluster.set(null);
                }}
                onPress={handler}
              />
            );
          })}
      {props.quiet === true
        ? null
        : CLUSTERS.map((cluster) => {
            const [hx, hy] = hexagonCellCenter(cluster.x, cluster.y, CELL, 0, 0);
            const left = hx + LEADER.dx + 6;
            const top = hy + LEADER.dy - 9;
            const handler = resolveCGearClusterHandler(cluster.key, props);
            const actionable = handler !== undefined;
            const hovered = () => hoveredCluster() === cluster.key;
            return (
              <View
                class={actionable ? "absolute flex-col gap-0.5 cursor-pointer" : "absolute flex-col gap-0.5"}
                style={{ left, top, width: CALLOUT_WIDTH }}
                role={actionable ? "button" : undefined}
                focusable={actionable}
                accessibilityLabel={actionable ? clusterAccessibilityLabel(cluster.key, value(cluster.key)) : undefined}
                onMouseEnter={actionable ? () => hoveredCluster.set(cluster.key) : undefined}
                onMouseLeave={
                  actionable
                    ? () => {
                        if (hoveredCluster() === cluster.key) hoveredCluster.set(null);
                      }
                    : undefined
                }
                onPress={actionable ? handler : undefined}
                testID={`cgear-callout-${cluster.key}`}
              >
                <Text style={{ color: palette().callout, fontFamily: LABEL_FONT, fontSize: 12, fontWeight: "700", fontVariant: ["tabular-nums"], letterSpacing: 1.4 }}>
                  {`${label(cluster.key)} · ${value(cluster.key)}`}
                </Text>
                {actionable ? (
                  <Text
                    style={{
                      color: cluster.color(palette()),
                      fontFamily: LABEL_FONT,
                      fontSize: 10,
                      letterSpacing: 1,
                      opacity: hovered() || value(cluster.key) > 0 ? 1 : 0.72,
                    }}
                  >
                    OPEN ›
                  </Text>
                ) : null}
              </View>
            );
          })}
    </View>
  );
}

/** A ring that swells out of a cluster's hot cell and fades, while that count is above zero. */
function PingRing(props: { color: string; center: readonly [number, number] }) {
  const size = 34;
  return (
    <View
      class="absolute"
      style={{
        pointerEvents: "none",
        left: props.center[0] - size / 2,
        top: props.center[1] - size / 2,
        width: size,
        height: size,
        borderRadius: size / 2,
        borderWidth: 2,
        borderColor: props.color,
        animationName: "ping",
        animationDuration: 2000,
        animationIterationCount: "infinite",
        animationFrameRate: 30,
      }}
    />
  );
}

function clusterSvg(p: CGearChromePalette, cluster: ClusterSpec, dim: number): string {
  const color = cluster.color(p);
  let body = "";
  for (const [q, r, strength] of cluster.cells) {
    const [cx, cy] = hexagonCellCenter(cluster.x, cluster.y, CELL, q, r);
    const s = strength * dim;
    body +=
      `<polygon points='${hexagonPoints(cx, cy, CELL)}' fill='${color}' fill-opacity='${(0.09 * s).toFixed(3)}' ` +
      `stroke='${color}' stroke-opacity='${(0.25 + 0.75 * s).toFixed(2)}' stroke-width='${s > 0.8 ? 3 : 2.2}'/>`;
  }
  return svgUri(WIDTH, HEIGHT, body);
}

/** The white ring on each cluster's hot cell and the leader line to its label. */
function calloutsSvg(p: CGearChromePalette): string {
  let body = "";
  for (const cluster of CLUSTERS) {
    const [hx, hy] = hexagonCellCenter(cluster.x, cluster.y, CELL, 0, 0);
    const lx = hx + LEADER.dx;
    const ly = hy + LEADER.dy;
    body +=
      `<circle cx='${hx}' cy='${hy}' r='9' fill='none' stroke='${p.callout}' stroke-width='2.5'/>` +
      `<circle cx='${hx}' cy='${hy}' r='3.5' fill='${p.callout}'/>` +
      `<line x1='${hx + 6}' y1='${hy - 6}' x2='${lx}' y2='${ly}' stroke='${p.callout}' stroke-width='1.6'/>` +
      `<circle cx='${lx}' cy='${ly}' r='2.2' fill='${p.callout}'/>`;
  }
  return svgUri(WIDTH, HEIGHT, body);
}

function svgUri(width: number, height: number, body: string): string {
  const svg = `<svg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 ${width} ${height}'>${body}</svg>`;
  return `data:image/svg+xml,${encodeURIComponent(svg)}`;
}

const FRAGMENT_CELLS: readonly Cell[] = [[0, 0, 0.45], [-1, 1, 0.3], [0, 1, 0.35], [-1, 0, 0.2]];
const FRAGMENT_CELL = 17;
const FRAGMENT_SIZE = { width: 80, height: 110 };

export interface CGearEdgeFragmentProps {
  registry: ClientRegistry;
  /** The pane edge the fragment hangs off; the pane clips the cells that cross it. */
  edge: "left" | "right";
  /** Points from the pane's bottom to the fragment's bottom. */
  bottom: number;
}

/**
 * A dim blue hexagon fragment at a pane edge, as on the device's screens, breathing slowly.
 * C-Gear only; it ignores the pointer and sits in the lower part of a pane, below most content.
 */
export function CGearEdgeFragment(props: CGearEdgeFragmentProps) {
  const palette = computed(() => CGEAR_CHROME[colorScheme()]);
  const art = computed(() => {
    const p = palette();
    // Mirror the cluster for the left edge so its fuller side faces into the pane.
    const flip = props.edge === "left" ? -1 : 1;
    const originX = props.edge === "right" ? FRAGMENT_SIZE.width - 8 : 8;
    let body = "";
    for (const [q, r, strength] of FRAGMENT_CELLS) {
      const [cx, cy] = hexagonCellCenter(originX, 34, FRAGMENT_CELL, q * flip, r + (flip === -1 ? q : 0));
      body +=
        `<polygon points='${hexagonPoints(cx, cy, FRAGMENT_CELL)}' fill='${p.blue}' fill-opacity='${(0.08 * strength).toFixed(3)}' ` +
        `stroke='${p.blue}' stroke-opacity='${(0.3 + 0.7 * strength).toFixed(2)}' stroke-width='2.2'/>`;
    }
    return svgUri(FRAGMENT_SIZE.width, FRAGMENT_SIZE.height, body);
  });
  return (
    <If when={props.registry.themeStyle() === "cgear"}>
      <View
        testID={`cgear-edge-fragment-${props.edge}`}
        class="absolute"
        accessible={false}
        style={{
          pointerEvents: "none",
          bottom: props.bottom,
          [props.edge]: 0,
          width: FRAGMENT_SIZE.width,
          height: FRAGMENT_SIZE.height,
          opacity: colorScheme() === "dark" ? 0.85 : 0.6,
        }}
      >
        <Image
          src={art()}
          class="absolute inset-0"
          style={{
            filter: `drop-shadow(0 0 4px ${withAlpha(palette().blue, colorScheme() === "dark" ? 0.5 : 0.25)})`,
            ...pulse(4600, props.edge === "left" ? 1800 : 0),
          }}
        />
      </View>
    </If>
  );
}
