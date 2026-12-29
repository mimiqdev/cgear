import { colorScheme, computed, Image, Text, View } from "nsh";

import type { ClientRegistry } from "../runtime";
import { withAlpha } from "./CGearChrome";
import {
  CGEAR_CHROME,
  countThreadStatuses,
  hexagonCellCenter,
  hexagonPoints,
  type CGearChromePalette,
} from "./cgearTheme";

const WIDTH = 600;
const HEIGHT = 300;
const CELL = 26;
const LABEL_FONT = "ui-monospace, \"SF Mono\", \"JetBrains Mono\", Menlo, monospace";

/** Axial cells of one cluster: [q, r, strength 0..1]. The first cell carries the callout. */
type Cell = readonly [number, number, number];
const RED_CELLS: readonly Cell[] = [[0, 0, 1], [0, 1, 0.7], [-1, 1, 0.55], [-1, 0, 0.45], [0, -1, 0.6], [1, -1, 0.35], [-1, 2, 0.3], [0, 2, 0.4]];
const BLUE_CELLS: readonly Cell[] = [[0, 0, 1], [0, 1, 0.75], [1, 0, 0.55], [1, 1, 0.5], [0, 2, 0.6], [-1, 1, 0.4], [1, -1, 0.3], [-1, 2, 0.25]];
const AMBER_CELLS: readonly Cell[] = [[0, 0, 1], [1, -1, 0.6], [1, 0, 0.7], [0, 1, 0.55], [1, 1, 0.4], [2, -1, 0.3], [0, 2, 0.35], [2, 0, 0.25]];

interface ClusterSpec {
  readonly key: "needs" | "running" | "servers";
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
}

/**
 * The C-Gear theme's signature: three neon hexagon clusters with ring-and-leader callouts,
 * one each for Needs You, running threads and connected servers. It only appears in empty
 * space (no thread open, nothing waiting) so it never sits behind text people read.
 */
export function CGearHexField(props: CGearHexFieldProps) {
  const palette = computed(() => CGEAR_CHROME[colorScheme()]);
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
  const value = (key: ClusterSpec["key"]) =>
    key === "needs" ? needs() : key === "running" ? running() : servers();
  const label = (key: ClusterSpec["key"]) =>
    key === "needs" ? "NEEDS YOU" : key === "running" ? "RUNNING" : "SERVERS";
  const art = computed(() =>
    fieldSvg(palette(), props.quiet === true, (key) => value(key) > 0),
  );

  return (
    <View
      testID="cgear-hex-field"
      class="relative shrink-0 self-center"
      style={{ width: WIDTH, height: HEIGHT }}
      accessible={props.quiet !== true}
      role="text"
      accessibilityLabel={`${needs()} need you, ${running()} running, ${servers()} servers connected`}
    >
      <Image
        src={art()}
        class="absolute inset-0"
        style={{ filter: `drop-shadow(0 0 4px ${withAlpha(palette().blue, colorScheme() === "dark" ? 0.45 : 0.2)})` }}
      />
      {props.quiet === true
        ? null
        : CLUSTERS.map((cluster) => {
            const [hx, hy] = hexagonCellCenter(cluster.x, cluster.y, CELL, 0, 0);
            const left = hx + LEADER.dx + 6;
            const top = hy + LEADER.dy - 9;
            const actionable = cluster.key === "needs" && props.onOpenNeedsYou !== undefined && needs() > 0;
            return (
              <View
                class="absolute flex-col gap-0.5"
                style={{ left, top, width: CALLOUT_WIDTH }}
                role={actionable ? "button" : undefined}
                focusable={actionable}
                accessibilityLabel={actionable ? `Open Needs You, ${needs()} waiting` : undefined}
                onPress={actionable ? props.onOpenNeedsYou : undefined}
                testID={`cgear-callout-${cluster.key}`}
              >
                <Text style={{ color: palette().callout, fontFamily: LABEL_FONT, fontSize: 12, fontWeight: "700", letterSpacing: 1.4 }}>
                  {`${label(cluster.key)} · ${value(cluster.key)}`}
                </Text>
                {actionable ? (
                  <Text style={{ color: cluster.color(palette()), fontFamily: LABEL_FONT, fontSize: 10, letterSpacing: 1 }}>OPEN ›</Text>
                ) : null}
              </View>
            );
          })}
    </View>
  );
}

function fieldSvg(p: CGearChromePalette, quiet: boolean, hot: (key: ClusterSpec["key"]) => boolean): string {
  let body = "";
  for (const cluster of CLUSTERS) {
    const color = cluster.color(p);
    const dim = quiet ? 0.45 : hot(cluster.key) ? 1 : 0.55;
    for (const [q, r, strength] of cluster.cells) {
      const [cx, cy] = hexagonCellCenter(cluster.x, cluster.y, CELL, q, r);
      const s = strength * dim;
      body +=
        `<polygon points='${hexagonPoints(cx, cy, CELL)}' fill='${color}' fill-opacity='${(0.09 * s).toFixed(3)}' ` +
        `stroke='${color}' stroke-opacity='${(0.25 + 0.75 * s).toFixed(2)}' stroke-width='${s > 0.8 ? 3 : 2.2}'/>`;
    }
    if (!quiet) {
      const [hx, hy] = hexagonCellCenter(cluster.x, cluster.y, CELL, 0, 0);
      const lx = hx + LEADER.dx;
      const ly = hy + LEADER.dy;
      body +=
        `<circle cx='${hx}' cy='${hy}' r='9' fill='none' stroke='${p.callout}' stroke-width='2.5'/>` +
        `<circle cx='${hx}' cy='${hy}' r='3.5' fill='${p.callout}'/>` +
        `<line x1='${hx + 6}' y1='${hy - 6}' x2='${lx}' y2='${ly}' stroke='${p.callout}' stroke-width='1.6'/>` +
        `<circle cx='${lx}' cy='${ly}' r='2.2' fill='${p.callout}'/>`;
    }
  }
  const svg = `<svg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 ${WIDTH} ${HEIGHT}'>${body}</svg>`;
  return `data:image/svg+xml,${encodeURIComponent(svg)}`;
}
