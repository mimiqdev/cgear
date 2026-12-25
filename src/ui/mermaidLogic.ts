export type MermaidDiagramType =
  | "flowchart"
  | "sequence"
  | "state"
  | "class"
  | "er"
  | "xychart"
  | "gantt"
  | "pie"
  | "mindmap"
  | "gitGraph"
  | "unknown";

export interface MermaidEdgeSummary {
  readonly from: string;
  readonly to: string;
  readonly label?: string;
}

export interface MermaidSeriesSummary {
  readonly kind: "bar" | "line" | "slice";
  readonly label: string;
  readonly values: readonly number[];
}

export interface MermaidDiagramSummary {
  readonly type: MermaidDiagramType;
  readonly label: string;
  readonly direction: string | null;
  readonly title: string | null;
  readonly lineCount: number;
  readonly nodes: readonly string[];
  readonly edges: readonly MermaidEdgeSummary[];
  readonly series: readonly MermaidSeriesSummary[];
  readonly hasStructuredPreview: boolean;
}

const MAX_NODES = 18;
const MAX_EDGES = 16;
const MAX_SERIES = 8;

const DIAGRAM_LABELS: Record<MermaidDiagramType, string> = {
  flowchart: "Flowchart",
  sequence: "Sequence",
  state: "State",
  class: "Class",
  er: "ER",
  xychart: "XY Chart",
  gantt: "Gantt",
  pie: "Pie",
  mindmap: "Mindmap",
  gitGraph: "Git Graph",
  unknown: "Mermaid",
};

function stripFrontmatterAndComments(source: string): string[] {
  const lines = source.replace(/\r\n?/g, "\n").split("\n");
  const out: string[] = [];
  let inFrontmatter = false;
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i]!;
    const trimmed = line.trim();
    if (i === 0 && trimmed === "---") {
      inFrontmatter = true;
      continue;
    }
    if (inFrontmatter) {
      if (trimmed === "---") inFrontmatter = false;
      continue;
    }
    if (trimmed === "" || trimmed.startsWith("%%")) continue;
    out.push(trimmed);
  }
  return out;
}

export function detectMermaidDiagramType(source: string): MermaidDiagramType {
  const lines = stripFrontmatterAndComments(source);
  const first = lines[0] ?? "";
  if (first === "") return "unknown";
  if (/^(flowchart|graph)\b/i.test(first)) return "flowchart";
  if (/^sequenceDiagram\b/i.test(first)) return "sequence";
  if (/^stateDiagram(?:-v2)?\b/i.test(first)) return "state";
  if (/^classDiagram\b/i.test(first)) return "class";
  if (/^erDiagram\b/i.test(first)) return "er";
  if (/^xychart(?:-beta)?\b/i.test(first)) return "xychart";
  if (/^gantt\b/i.test(first)) return "gantt";
  if (/^pie\b/i.test(first)) return "pie";
  if (/^mindmap\b/i.test(first)) return "mindmap";
  if (/^gitGraph\b/i.test(first)) return "gitGraph";
  return "unknown";
}

export function mermaidDiagramTypeLabel(type: MermaidDiagramType): string {
  return DIAGRAM_LABELS[type];
}

function cleanNodeToken(raw: string): string {
  let token = raw.trim();
  // Extract inline label from shapes like id["Label"], id(Label), id{Label}, id([Label]).
  const shapeMatch =
    token.match(/^[A-Za-z0-9_.-]+\s*\[\s*(?:"([^"]+)"|([^\]"]+?))\s*\]$/) ??
    token.match(/^[A-Za-z0-9_.-]+\s*\(\s*\[\s*(?:"([^"]+)"|([^\]"]+?))\s*\]\s*\)$/) ??
    token.match(/^[A-Za-z0-9_.-]+\s*\(\s*\(\s*(?:"([^"]+)"|([^)"]+?))\s*\)\s*\)$/) ??
    token.match(/^[A-Za-z0-9_.-]+\s*\(\s*(?:"([^"]+)"|([^)"]+?))\s*\)$/) ??
    token.match(/^[A-Za-z0-9_.-]+\s*\{\s*(?:"([^"]+)"|([^}"]+?))\s*\}$/);
  if (shapeMatch) {
    token = (shapeMatch[1] ?? shapeMatch[2] ?? token).trim();
  }
  token = token.replace(/^"(.*)"$/, "$1").trim();
  return token;
}

function pushUnique(target: string[], value: string, max: number): void {
  const cleaned = value.trim();
  if (cleaned === "" || target.includes(cleaned) || target.length >= max) return;
  target.push(cleaned);
}

function parseNumberList(raw: string): number[] {
  const out: number[] = [];
  for (const part of raw.split(",")) {
    const num = Number(part.trim());
    if (Number.isFinite(num)) out.push(num);
  }
  return out;
}

export function summarizeMermaidDiagram(source: string): MermaidDiagramSummary {
  const lines = stripFrontmatterAndComments(source);
  const type = detectMermaidDiagramType(source);
  const first = lines[0] ?? "";

  let direction: string | null = null;
  if (type === "flowchart") {
    const dirMatch = first.match(/^(?:flowchart|graph)\s+(TD|TB|BT|RL|LR)\b/i);
    direction = dirMatch?.[1]?.toUpperCase() ?? null;
  }

  let title: string | null = null;
  const nodes: string[] = [];
  const edges: MermaidEdgeSummary[] = [];
  const series: MermaidSeriesSummary[] = [];
  const nodeAliases = new Map<string, string>();

  const registerNode = (raw: string): string => {
    const trimmed = raw.trim();
    const idMatch = trimmed.match(/^([A-Za-z0-9_.-]+)/);
    const id = idMatch?.[1] ?? trimmed;
    const cleaned = cleanNodeToken(trimmed);
    if (cleaned !== "" && cleaned !== id) {
      nodeAliases.set(id, cleaned);
    }
    const resolved = nodeAliases.get(id) ?? cleaned;
    pushUnique(nodes, resolved, MAX_NODES);
    return resolved;
  };

  for (let i = 1; i < lines.length; i += 1) {
    const line = lines[i]!;

    const titleMatch = line.match(/^title\s+(?:"([^"]+)"|(.+))$/i);
    if (titleMatch && title === null) {
      title = (titleMatch[1] ?? titleMatch[2] ?? "").trim();
      continue;
    }

    if (type === "sequence") {
      const partMatch = line.match(/^(?:participant|actor)\s+([A-Za-z0-9_.-]+)(?:\s+as\s+(.+))?$/i);
      if (partMatch) {
        const id = partMatch[1]!;
        const alias = (partMatch[2] ?? id).trim().replace(/^"(.*)"$/, "$1");
        nodeAliases.set(id, alias);
        pushUnique(nodes, alias, MAX_NODES);
        continue;
      }
      const seqEdge = line.match(/^([A-Za-z0-9_.-]+?)\s*(?:->>|-->>|->|-->|-x|--x|-\)|--\))\s*([A-Za-z0-9_.-]+?)\s*(?::\s*(.*))?$/);
      if (seqEdge) {
        const from = registerNode(seqEdge[1]!);
        const to = registerNode(seqEdge[2]!);
        const label = seqEdge[3]?.trim();
        if (edges.length < MAX_EDGES) {
          edges.push(label ? { from, to, label } : { from, to });
        }
        continue;
      }
    }

    if (type === "flowchart") {
      if (/^(?:subgraph|end|classDef|class|style|linkStyle|click|direction)\b/i.test(line)) {
        const dirMatch = line.match(/^direction\s+(TD|TB|BT|RL|LR)\b/i);
        if (dirMatch && direction === null) {
          direction = dirMatch[1]!.toUpperCase();
        }
        continue;
      }
      const labeledEdge = line.match(/^(.+?)\s*(?:-->|==>|-.->|---)\s*\|([^|]+)\|\s*(.+)$/);
      if (labeledEdge) {
        const from = registerNode(labeledEdge[1]!);
        const label = labeledEdge[2]!.trim();
        const to = registerNode(labeledEdge[3]!);
        if (edges.length < MAX_EDGES) {
          edges.push({ from, to, label });
        }
        continue;
      }
      const plainEdge = line.match(/^(.+?)\s*(?:-->|==>|-.->|---)\s*(.+)$/);
      if (plainEdge) {
        const from = registerNode(plainEdge[1]!);
        const to = registerNode(plainEdge[2]!);
        if (edges.length < MAX_EDGES) {
          edges.push({ from, to });
        }
        continue;
      }
    }

    if (type === "state") {
      const stateEdge = line.match(/^(.+?)\s*-->\s*(.+?)(?:\s*:\s*(.*))?$/);
      if (stateEdge) {
        const from = stateEdge[1]!.trim() === "[*]" ? "Start" : registerNode(stateEdge[1]!);
        const to = stateEdge[2]!.trim() === "[*]" ? "End" : registerNode(stateEdge[2]!);
        if (from === "Start") pushUnique(nodes, "Start", MAX_NODES);
        if (to === "End") pushUnique(nodes, "End", MAX_NODES);
        const label = stateEdge[3]?.trim();
        if (edges.length < MAX_EDGES) {
          edges.push(label ? { from, to, label } : { from, to });
        }
        continue;
      }
    }

    if (type === "class") {
      const classDecl = line.match(/^class\s+([A-Za-z0-9_.-]+)/);
      if (classDecl) {
        pushUnique(nodes, classDecl[1]!, MAX_NODES);
        continue;
      }
      const classRel = line.match(/^([A-Za-z0-9_.-]+)\s*(?:<\|--|--\|>|\*--|o--|-->|<--|\.\.>|\.\.\|>|<\|\.\.|--)\s*([A-Za-z0-9_.-]+)(?:\s*:\s*(.*))?$/);
      if (classRel) {
        const from = registerNode(classRel[1]!);
        const to = registerNode(classRel[2]!);
        const label = classRel[3]?.trim();
        if (edges.length < MAX_EDGES) {
          edges.push(label ? { from, to, label } : { from, to });
        }
        continue;
      }
    }

    if (type === "er") {
      const erRel = line.match(/^([A-Za-z0-9_.-]+)\s+[|o}{][|o}-]{2,6}[|o}{]\s+([A-Za-z0-9_.-]+)(?:\s*:\s*(.*))?$/);
      if (erRel) {
        const from = registerNode(erRel[1]!);
        const to = registerNode(erRel[2]!);
        const label = erRel[3]?.trim().replace(/^"(.*)"$/, "$1");
        if (edges.length < MAX_EDGES) {
          edges.push(label ? { from, to, label } : { from, to });
        }
        continue;
      }
    }

    if (type === "xychart") {
      const barMatch = line.match(/^(bar|line)\s*(?:"([^"]+)")?\s*\[([^\]]+)\]/i);
      if (barMatch && series.length < MAX_SERIES) {
        const kind = barMatch[1]!.toLowerCase() === "line" ? "line" : "bar";
        const values = parseNumberList(barMatch[3]!);
        if (values.length > 0) {
          series.push({
            kind,
            label: barMatch[2]?.trim() || (kind === "line" ? "Line" : "Bar"),
            values,
          });
        }
        continue;
      }
    }

    if (type === "pie") {
      const sliceMatch = line.match(/^"([^"]+)"\s*:\s*(-?\d+(?:\.\d+)?)$/);
      if (sliceMatch && series.length < MAX_SERIES) {
        const value = Number(sliceMatch[2]!);
        if (Number.isFinite(value)) {
          series.push({
            kind: "slice",
            label: sliceMatch[1]!.trim(),
            values: [value],
          });
        }
        continue;
      }
    }
  }

  return {
    type,
    label: mermaidDiagramTypeLabel(type),
    direction,
    title,
    lineCount: lines.length,
    nodes,
    edges,
    series,
    hasStructuredPreview: nodes.length > 0 || edges.length > 0 || series.length > 0,
  };
}
