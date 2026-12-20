import { computeNoteProminence } from "./graph";
import { ClusterInfo, GraphEdge, IndexedNote } from "./types";

interface CanvasNode {
  id: string;
  type: "group" | "text" | "file";
  x: number;
  y: number;
  width: number;
  height: number;
  color?: string;
  label?: string;
  text?: string;
  file?: string;
}

interface CanvasEdge {
  id: string;
  fromNode: string;
  toNode: string;
  color?: string;
  label?: string;
}

export interface ObsidianCanvasData {
  nodes: CanvasNode[];
  edges: CanvasEdge[];
}

function stableId(prefix: string, raw: string): string {
  let h = 2166136261;
  for (let i = 0; i < raw.length; i++) {
    h ^= raw.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return `${prefix}-${(h >>> 0).toString(16)}`;
}

function formatDueHint(dueDate: string | null, nowMs: number): string {
  if (!dueDate) return "";
  const today = new Date(nowMs);
  today.setHours(0, 0, 0, 0);
  const dueMs = Date.parse(`${dueDate}T00:00:00`);
  if (Number.isNaN(dueMs)) return ` (${dueDate})`;
  const diff = Math.round((dueMs - today.getTime()) / (24 * 60 * 60 * 1000));
  if (diff < 0) return ` · überfällig (${dueDate})`;
  if (diff === 0) return " · heute";
  if (diff === 1) return " · morgen";
  return ` · in ${diff} T (${dueDate})`;
}

/**
 * Generates a clean, spatial Obsidian Canvas JSON (_brain/Karte.canvas).
 * - Clusters are spatially grouped and ordered by prominence
 * - Urgent tasks sit visibly at the top of their cluster
 * - Active notes are larger/highlighted, dormant notes shrink quietly
 */
export function buildKarteCanvas(
  clusters: ClusterInfo[],
  notesByPath: Map<string, IndexedNote>,
  edges: GraphEdge[],
  nowMs: number
): ObsidianCanvasData {
  const canvasNodes: CanvasNode[] = [];
  const canvasEdges: CanvasEdge[] = [];
  const nodeIdByPath = new Map<string, string>();

  const columns = 2;
  const colWidth = 640;
  const colGap = 90;
  const rowGap = 70;
  const colBottomY = new Array<number>(columns).fill(0);

  const sortedClusters = [...clusters].sort((a, b) => b.prominence - a.prominence);

  for (const cluster of sortedClusters) {
    // Pick the shortest column for balanced spatial layout
    let col = 0;
    for (let c = 1; c < columns; c++) {
      if (colBottomY[c] < colBottomY[col]) col = c;
    }

    const groupX = col * (colWidth + colGap);
    const groupY = colBottomY[col];
    const pad = 28;
    const innerWidth = colWidth - pad * 2;
    let cursorY = groupY + pad + 12;

    const clusterNotes = cluster.notePaths
      .map((p) => notesByPath.get(p))
      .filter((n): n is IndexedNote => Boolean(n))
      .sort((a, b) => computeNoteProminence(b, nowMs).score - computeNoteProminence(a, nowMs).score);

    // 1. Cluster-level open tasks card at the top of the cluster (moves forward when due soon)
    const openTasks = clusterNotes
      .flatMap((n) =>
        n.tasks
          .filter((t) => !t.done)
          .map((t) => ({ ...t, noteTitle: n.title, notePath: n.path }))
      )
      .sort((a, b) => {
        if (a.dueDate && b.dueDate) return a.dueDate.localeCompare(b.dueDate);
        if (a.dueDate) return -1;
        if (b.dueDate) return 1;
        return 0;
      });

    if (openTasks.length > 0) {
      const taskLines = openTasks
        .slice(0, 6)
        .map((t) => `- [ ] ${t.text}${formatDueHint(t.dueDate, nowMs)} — [[${t.notePath}|${t.noteTitle}]]`);
      const taskHeight = Math.max(96, 46 + taskLines.length * 26);

      canvasNodes.push({
        id: stableId("tasks", cluster.id),
        type: "text",
        x: groupX + pad,
        y: cursorY,
        width: innerWidth,
        height: taskHeight,
        color: cluster.tier === "urgent" ? "1" : "2",
        text: `### Aufgaben\n${taskLines.join("\n")}`,
      });
      cursorY += taskHeight + 18;
    }

    // 2. Notes inside the cluster (2-up for compact dormant cards, full-width for prominent cards)
    for (const note of clusterNotes) {
      const prom = computeNoteProminence(note, nowMs);
      const nid = stableId("note", note.path);
      nodeIdByPath.set(note.path, nid);

      const isDormant = prom.tier === "dormant";
      const height = isDormant ? 88 : prom.tier === "urgent" ? 150 : 126;
      const color = prom.tier === "urgent" ? "1" : prom.tier === "active" ? "5" : undefined;

      const summaryLine = !isDormant && note.summary ? `\n${note.summary}` : "";
      const kindTag = note.kind !== "note" ? ` *(${note.kind})*` : "";

      canvasNodes.push({
        id: nid,
        type: "text",
        x: groupX + pad,
        y: cursorY,
        width: innerWidth,
        height,
        color,
        text: `#### [[${note.path}|${note.title}]]${kindTag}${summaryLine}`,
      });
      cursorY += height + 14;
    }

    const groupHeight = Math.max(160, cursorY - groupY + pad - 6);
    const groupColor =
      cluster.tier === "urgent" ? "1" : cluster.tier === "active" ? "5" : undefined;

    // Insert group before its children so Obsidian renders it behind them
    canvasNodes.unshift({
      id: stableId("grp", cluster.id),
      type: "group",
      x: groupX,
      y: groupY,
      width: colWidth,
      height: groupHeight,
      color: groupColor,
      label: cluster.name,
    });

    colBottomY[col] = groupY + groupHeight + rowGap;
  }

  // 3. Edges (manual links always included; top automatic links between visible notes)
  let autoCount = 0;
  for (const edge of edges) {
    const fromId = nodeIdByPath.get(edge.from);
    const toId = nodeIdByPath.get(edge.to);
    if (!fromId || !toId) continue;
    if (edge.type === "auto" && autoCount >= 24) continue;
    if (edge.type === "auto") autoCount++;

    canvasEdges.push({
      id: stableId("edge", `${edge.from}->${edge.to}`),
      fromNode: fromId,
      toNode: toId,
      color: edge.type === "manual" ? "5" : undefined,
      label: edge.type === "manual" ? undefined : edge.reason.slice(0, 40),
    });
  }

  return { nodes: canvasNodes, edges: canvasEdges };
}
