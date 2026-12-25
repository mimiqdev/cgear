import { expect, test } from "nsh/test";

import {
  detectMermaidDiagramType,
  summarizeMermaidDiagram,
} from "./mermaidLogic";

test("detectMermaidDiagramType identifies all supported diagram types", () => {
  expect(detectMermaidDiagramType("flowchart LR\n  A --> B")).toBe("flowchart");
  expect(detectMermaidDiagramType("graph TD\n  A --> B")).toBe("flowchart");
  expect(detectMermaidDiagramType("sequenceDiagram\n  A->>B: hi")).toBe("sequence");
  expect(detectMermaidDiagramType("stateDiagram-v2\n  [*] --> Idle")).toBe("state");
  expect(detectMermaidDiagramType("classDiagram\n  class Foo")).toBe("class");
  expect(detectMermaidDiagramType("erDiagram\n  USER ||--o{ ORDER : places")).toBe("er");
  expect(detectMermaidDiagramType("xychart-beta\n  title \"Perf\"\n  bar [1, 2]")).toBe("xychart");
  expect(detectMermaidDiagramType("somethingElse")).toBe("unknown");
});

test("summarizeMermaidDiagram extracts flowchart nodes, edges, and direction", () => {
  const summary = summarizeMermaidDiagram(`
flowchart LR
  A["Start"] -->|go| B[Process]
  B --> C{Done?}
`);
  expect(summary.type).toBe("flowchart");
  expect(summary.label).toBe("Flowchart");
  expect(summary.direction).toBe("LR");
  expect(summary.nodes).toEqual(["Start", "Process", "Done?"]);
  expect(summary.edges).toEqual([
    { from: "Start", to: "Process", label: "go" },
    { from: "Process", to: "Done?" },
  ]);
  expect(summary.hasStructuredPreview).toBe(true);
});

test("summarizeMermaidDiagram extracts sequence participants and messages", () => {
  const summary = summarizeMermaidDiagram(`
sequenceDiagram
  participant C as Client
  participant S as Server
  C->>S: POST /rpc
  S-->>C: 200 OK
`);
  expect(summary.type).toBe("sequence");
  expect(summary.nodes).toEqual(["Client", "Server"]);
  expect(summary.edges).toEqual([
    { from: "Client", to: "Server", label: "POST /rpc" },
    { from: "Server", to: "Client", label: "200 OK" },
  ]);
});

test("summarizeMermaidDiagram extracts state, class, er, and xychart summaries", () => {
  const state = summarizeMermaidDiagram("stateDiagram-v2\n  [*] --> Ready : init\n  Ready --> [*]");
  expect(state.edges).toEqual([
    { from: "Start", to: "Ready", label: "init" },
    { from: "Ready", to: "End" },
  ]);

  const er = summarizeMermaidDiagram('erDiagram\n  USER ||--o{ ORDER : "places"');
  expect(er.edges).toEqual([{ from: "USER", to: "ORDER", label: "places" }]);

  const cls = summarizeMermaidDiagram("classDiagram\n  Base <|-- Child");
  expect(cls.edges).toEqual([{ from: "Base", to: "Child" }]);

  const chart = summarizeMermaidDiagram('xychart-beta\n  title "Throughput"\n  bar [10, 20, 30]\n  line [12, 18, 25]');
  expect(chart.title).toBe("Throughput");
  expect(chart.series).toEqual([
    { kind: "bar", label: "Bar", values: [10, 20, 30] },
    { kind: "line", label: "Line", values: [12, 18, 25] },
  ]);
});
