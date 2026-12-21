import { ItemView, WorkspaceLeaf } from "obsidian";
import { computeNoteProminence } from "./graph";
import type Brain2Plugin from "./main";
import { ClusterInfo, GraphEdge, IndexedNote } from "./types";

export const BRAIN2_GRAPH_VIEW_TYPE = "brain2-3d-graph";

interface Vec3 {
  x: number;
  y: number;
  z: number;
}

interface SimNode {
  id: string;
  kind: "note" | "task";
  path: string;
  title: string;
  summary: string;
  clusterId: string;
  clusterColor: string;
  prominence: number;
  tier: "urgent" | "active" | "dormant";
  dueDate?: string | null;
  done?: boolean;
  pos: Vec3;
  vel: Vec3;
  radius: number;
}

interface SimCluster {
  id: string;
  name: string;
  summary: string;
  color: string;
  prominence: number;
  tier: ClusterInfo["tier"];
  anchor: Vec3;
  noteCount: number;
}

interface SimEdge {
  fromId: string;
  toId: string;
  type: "manual" | "auto" | "task";
  weight: number;
  reason: string;
}

const CLUSTER_PALETTE = [
  "#60a5fa", // klarblau
  "#34d399", // smaragd
  "#c084fc", // violett
  "#fbbf24", // bernstein
  "#f472b6", // rose
  "#38bdf8", // himmelblau
  "#a3e635", // limette
  "#fb923c", // koralle
];

function hashSeed(str: string): number {
  let h = 2166136261;
  for (let i = 0; i < str.length; i++) {
    h ^= str.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return (h >>> 0) / 4294967295;
}

function rotatePoint(p: Vec3, yaw: number, pitch: number): Vec3 {
  const cosY = Math.cos(yaw);
  const sinY = Math.sin(yaw);
  const x1 = p.x * cosY - p.z * sinY;
  const z1 = p.x * sinY + p.z * cosY;

  const cosP = Math.cos(pitch);
  const sinP = Math.sin(pitch);
  const y2 = p.y * cosP - z1 * sinP;
  const z2 = p.y * sinP + z1 * cosP;

  return { x: x1, y: y2, z: z2 };
}

export class Brain2GraphView extends ItemView {
  private canvasEl: HTMLCanvasElement | null = null;
  private ctx: CanvasRenderingContext2D | null = null;
  private inspectorEl: HTMLElement | null = null;
  private statusLabelEl: HTMLElement | null = null;
  private filterOnlyFocus = false;

  private simNodes: SimNode[] = [];
  private simClusters: SimCluster[] = [];
  private simEdges: SimEdge[] = [];
  private projectedNodes: Array<{ node: SimNode; sx: number; sy: number; sr: number; depth: number }> = [];

  // 3D Camera state
  private yaw = 0.35;
  private pitch = 0.22;
  private distance = 680;
  private autoRotate = true;
  private selectedId: string | null = null;
  private hoveredId: string | null = null;

  // Pointer/Touch state
  private isDragging = false;
  private dragMoved = false;
  private lastX = 0;
  private lastY = 0;
  private lastPinchDist = 0;

  private animFrame: number | null = null;
  private simTicks = 0;
  private resizeObserver: ResizeObserver | null = null;

  constructor(leaf: WorkspaceLeaf, private readonly plugin: Brain2Plugin) {
    super(leaf);
  }

  getViewType(): string {
    return BRAIN2_GRAPH_VIEW_TYPE;
  }

  getDisplayText(): string {
    return "Brain2 · 3D Graph";
  }

  getIcon(): string {
    return "brain";
  }

  async onOpen(): Promise<void> {
    const container = this.containerEl.children[1] as HTMLElement;
    container.empty();
    container.addClass("brain2-graph-root");

    // Minimal floating top bar
    const toolbar = container.createDiv({ cls: "brain2-toolbar" });
    const leftGroup = toolbar.createDiv({ cls: "brain2-toolbar-group" });
    this.statusLabelEl = leftGroup.createSpan({ cls: "brain2-pill-status", text: "3D Graph" });

    const filterBtn = leftGroup.createEl("button", {
      cls: "brain2-btn",
      text: "Alle",
    });
    filterBtn.addEventListener("click", () => {
      this.filterOnlyFocus = !this.filterOnlyFocus;
      filterBtn.setText(this.filterOnlyFocus ? "Nur Fokus & Aufgaben" : "Alle");
      filterBtn.toggleClass("is-active", this.filterOnlyFocus);
      this.rebuildSimulation();
    });

    const rightGroup = toolbar.createDiv({ cls: "brain2-toolbar-group" });

    const resetBtn = rightGroup.createEl("button", { cls: "brain2-btn", text: "Zentrieren" });
    resetBtn.addEventListener("click", () => {
      this.yaw = 0.35;
      this.pitch = 0.22;
      this.distance = 680;
      this.autoRotate = true;
    });

    const syncBtn = rightGroup.createEl("button", { cls: "brain2-btn", text: "Aktualisieren" });
    syncBtn.addEventListener("click", async () => {
      syncBtn.disabled = true;
      await this.plugin.runSync(true);
      syncBtn.disabled = false;
    });

    const rebuildBtn = rightGroup.createEl("button", {
      cls: "brain2-btn brain2-btn-primary",
      text: "Alles neu aufbauen",
    });
    rebuildBtn.addEventListener("click", async () => {
      rebuildBtn.disabled = true;
      await this.plugin.runFullRebuild(true);
      rebuildBtn.disabled = false;
    });

    // Canvas stage
    const stage = container.createDiv({ cls: "brain2-stage" });
    this.canvasEl = stage.createEl("canvas", { cls: "brain2-canvas" });
    this.ctx = this.canvasEl.getContext("2d");

    // Minimal Inspector overlay (bottom-left / side)
    this.inspectorEl = stage.createDiv({ cls: "brain2-inspector is-hidden" });

    this.bindInteractions(this.canvasEl);

    this.resizeObserver = new ResizeObserver(() => this.resizeCanvas());
    this.resizeObserver.observe(stage);
    this.resizeCanvas();

    this.rebuildSimulation();
    this.startLoop();
  }

  async onClose(): Promise<void> {
    if (this.animFrame !== null) {
      cancelAnimationFrame(this.animFrame);
      this.animFrame = null;
    }
    this.resizeObserver?.disconnect();
    this.resizeObserver = null;
  }

  refreshData(): void {
    this.rebuildSimulation();
  }

  private resizeCanvas(): void {
    if (!this.canvasEl) return;
    const parent = this.canvasEl.parentElement;
    if (!parent) return;
    const rect = parent.getBoundingClientRect();
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    this.canvasEl.width = Math.max(1, Math.floor(rect.width * dpr));
    this.canvasEl.height = Math.max(1, Math.floor(rect.height * dpr));
    if (this.ctx) {
      this.ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    }
  }

  private rebuildSimulation(): void {
    const nowMs = Date.now();
    const notesByPath = new Map<string, IndexedNote>(
      Object.entries(this.plugin.data.notes)
    );
    const clusters = this.plugin.data.clusters;
    const edges = this.plugin.data.edges;

    const sortedClusters = [...clusters].sort((a, b) => b.prominence - a.prominence);
    this.simClusters = [];
    this.simNodes = [];
    this.simEdges = [];

    const clusterColorById = new Map<string, string>();
    const clusterAnchorById = new Map<string, Vec3>();
    const noteToClusterId = new Map<string, string>();

    // Arrange cluster anchors in a golden-spiral 3D constellation.
    // Urgent/active clusters sit closer to the front (+Z), dormant clusters further back (-Z).
    const totalC = Math.max(1, sortedClusters.length);
    sortedClusters.forEach((c, idx) => {
      const color = CLUSTER_PALETTE[idx % CLUSTER_PALETTE.length];
      clusterColorById.set(c.id, color);

      const phi = Math.acos(1 - (2 * (idx + 0.5)) / totalC);
      const theta = Math.PI * (1 + Math.sqrt(5)) * idx;
      const spread = totalC <= 3 ? 170 : 240;

      // Prominence pulls cluster forward along Z
      const depthBias = c.tier === "urgent" ? 110 : c.tier === "active" ? 25 : -130;
      const anchor: Vec3 = {
        x: Math.sin(phi) * Math.cos(theta) * spread,
        y: Math.sin(phi) * Math.sin(theta) * (spread * 0.72),
        z: Math.cos(phi) * (spread * 0.55) + depthBias,
      };
      clusterAnchorById.set(c.id, anchor);

      this.simClusters.push({
        id: c.id,
        name: c.name,
        summary: c.summary,
        color,
        prominence: c.prominence,
        tier: c.tier,
        anchor,
        noteCount: c.notePaths.length,
      });

      for (const p of c.notePaths) {
        noteToClusterId.set(p, c.id);
      }
    });

    const visibleNotePaths = new Set<string>();

    for (const note of notesByPath.values()) {
      const prom = computeNoteProminence(note, nowMs);
      const openTasks = note.tasks.filter((t) => !t.done);
      if (this.filterOnlyFocus && prom.tier === "dormant" && openTasks.length === 0) {
        continue;
      }

      const cid = noteToClusterId.get(note.path) ?? "unassigned";
      const anchor = clusterAnchorById.get(cid) ?? { x: 0, y: 0, z: 0 };
      const color = clusterColorById.get(cid) ?? CLUSTER_PALETTE[0];

      const s1 = hashSeed(note.path + "x") - 0.5;
      const s2 = hashSeed(note.path + "y") - 0.5;
      const s3 = hashSeed(note.path + "z") - 0.5;
      const jitter = 75;

      const radius = prom.tier === "urgent" ? 11 : prom.tier === "active" ? 8 : 5.5;
      visibleNotePaths.add(note.path);

      this.simNodes.push({
        id: `note:${note.path}`,
        kind: "note",
        path: note.path,
        title: note.title,
        summary: note.summary,
        clusterId: cid,
        clusterColor: color,
        prominence: prom.score,
        tier: prom.tier,
        pos: {
          x: anchor.x + s1 * jitter,
          y: anchor.y + s2 * jitter,
          z: anchor.z + s3 * jitter + (prom.tier === "urgent" ? 35 : 0),
        },
        vel: { x: 0, y: 0, z: 0 },
        radius,
      });

      // Open tasks appear as distinct luminous diamond nodes inside their cluster,
      // pulled closer to the viewer as their deadline nears.
      openTasks.forEach((task, ti) => {
        const taskId = `task:${note.path}#${ti}`;
        const taskUrgent = prom.nearestDueDays !== null && prom.nearestDueDays <= 3;
        this.simNodes.push({
          id: taskId,
          kind: "task",
          path: note.path,
          title: task.text,
          summary: `Aufgabe aus ${note.title}${task.dueDate ? ` · Termin: ${task.dueDate}` : ""}`,
          clusterId: cid,
          clusterColor: taskUrgent ? "#f87171" : "#fbbf24",
          prominence: taskUrgent ? 1 : 0.82,
          tier: taskUrgent ? "urgent" : "active",
          dueDate: task.dueDate,
          done: task.done,
          pos: {
            x: anchor.x + (hashSeed(taskId + "x") - 0.5) * 60,
            y: anchor.y + (hashSeed(taskId + "y") - 0.5) * 60,
            z: anchor.z + (taskUrgent ? 80 : 45),
          },
          vel: { x: 0, y: 0, z: 0 },
          radius: taskUrgent ? 8.5 : 6.5,
        });

        this.simEdges.push({
          fromId: `note:${note.path}`,
          toId: taskId,
          type: "task",
          weight: 0.9,
          reason: "Aufgabe",
        });
      });
    }

    for (const e of edges) {
      if (!visibleNotePaths.has(e.from) || !visibleNotePaths.has(e.to)) continue;
      this.simEdges.push({
        fromId: `note:${e.from}`,
        toId: `note:${e.to}`,
        type: e.type,
        weight: e.weight,
        reason: e.reason,
      });
    }

    this.simTicks = 110;
    if (this.statusLabelEl) {
      this.statusLabelEl.setText(
        `${visibleNotePaths.size} Notizen · ${this.simClusters.length} Cluster`
      );
    }
    this.renderInspector();
  }

  private stepPhysics(): void {
    if (this.simTicks <= 0 || this.simNodes.length === 0) return;
    this.simTicks--;

    const anchorByCluster = new Map(this.simClusters.map((c) => [c.id, c.anchor]));
    const nodeById = new Map(this.simNodes.map((n) => [n.id, n]));

    // 1. Pull softly toward cluster anchor + Z-depth by prominence
    for (const n of this.simNodes) {
      const anchor = anchorByCluster.get(n.clusterId) ?? { x: 0, y: 0, z: 0 };
      const pull = n.kind === "task" ? 0.03 : 0.022;
      const targetZ = anchor.z + (n.kind === "task" ? 55 : (n.prominence - 0.4) * 70);
      n.vel.x += (anchor.x - n.pos.x) * pull;
      n.vel.y += (anchor.y - n.pos.y) * pull;
      n.vel.z += (targetZ - n.pos.z) * pull;
    }

    // 2. Pairwise repulsion so nodes never pile on top of each other
    const count = this.simNodes.length;
    for (let i = 0; i < count; i++) {
      const a = this.simNodes[i];
      for (let j = i + 1; j < count; j++) {
        const b = this.simNodes[j];
        const dx = a.pos.x - b.pos.x;
        const dy = a.pos.y - b.pos.y;
        const dz = a.pos.z - b.pos.z;
        const distSq = dx * dx + dy * dy + dz * dz + 16;
        const sameCluster = a.clusterId === b.clusterId;
        const repulse = sameCluster ? 900 : 1800;
        const force = repulse / distSq;
        const invDist = 1 / Math.sqrt(distSq);
        const fx = dx * invDist * force;
        const fy = dy * invDist * force;
        const fz = dz * invDist * force;
        a.vel.x += fx;
        a.vel.y += fy;
        a.vel.z += fz;
        b.vel.x -= fx;
        b.vel.y -= fy;
        b.vel.z -= fz;
      }
    }

    // 3. Spring attraction along edges
    for (const e of this.simEdges) {
      const a = nodeById.get(e.fromId);
      const b = nodeById.get(e.toId);
      if (!a || !b) continue;
      const dx = b.pos.x - a.pos.x;
      const dy = b.pos.y - a.pos.y;
      const dz = b.pos.z - a.pos.z;
      const dist = Math.sqrt(dx * dx + dy * dy + dz * dz) || 1;
      const desired = e.type === "task" ? 42 : e.type === "manual" ? 75 : 105;
      const k = (dist - desired) * (e.type === "manual" ? 0.012 : 0.006);
      const fx = (dx / dist) * k;
      const fy = (dy / dist) * k;
      const fz = (dz / dist) * k;
      a.vel.x += fx;
      a.vel.y += fy;
      a.vel.z += fz;
      b.vel.x -= fx;
      b.vel.y -= fy;
      b.vel.z -= fz;
    }

    // 4. Integrate with damping
    for (const n of this.simNodes) {
      n.vel.x *= 0.82;
      n.vel.y *= 0.82;
      n.vel.z *= 0.82;
      n.pos.x += n.vel.x;
      n.pos.y += n.vel.y;
      n.pos.z += n.vel.z;
    }
  }

  private startLoop(): void {
    const tick = () => {
      if (this.autoRotate && !this.isDragging) {
        this.yaw += 0.0018;
      }
      this.stepPhysics();
      this.draw();
      this.animFrame = requestAnimationFrame(tick);
    };
    this.animFrame = requestAnimationFrame(tick);
  }

  private draw(): void {
    const canvas = this.canvasEl;
    const ctx = this.ctx;
    if (!canvas || !ctx) return;

    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    const width = canvas.width / dpr;
    const height = canvas.height / dpr;
    const cx = width / 2;
    const cy = height / 2;
    const fov = 560;

    const styles = getComputedStyle(document.body);
    const textColor = styles.getPropertyValue("--text-normal").trim() || "#e5e7eb";
    const mutedColor = styles.getPropertyValue("--text-muted").trim() || "#9ca3af";

    ctx.clearRect(0, 0, width, height);

    if (this.simNodes.length === 0) {
      ctx.fillStyle = mutedColor;
      ctx.font = "14px sans-serif";
      ctx.textAlign = "center";
      ctx.fillText(
        "Noch keine Einträge im Graph — klicke oben auf „Alles neu aufbauen“.",
        cx,
        cy
      );
      return;
    }

    const project = (p: Vec3) => {
      const r = rotatePoint(p, this.yaw, this.pitch);
      const z = r.z + this.distance;
      const scale = fov / Math.max(120, z);
      return {
        sx: cx + r.x * scale,
        sy: cy + r.y * scale,
        scale,
        depth: z,
      };
    };

    // Project all nodes
    const projById = new Map<
      string,
      { node: SimNode; sx: number; sy: number; sr: number; scale: number; depth: number }
    >();
    const projectedList: Array<{
      node: SimNode;
      sx: number;
      sy: number;
      sr: number;
      scale: number;
      depth: number;
    }> = [];

    for (const node of this.simNodes) {
      const p = project(node.pos);
      const item = {
        node,
        sx: p.sx,
        sy: p.sy,
        sr: Math.max(3, node.radius * p.scale),
        scale: p.scale,
        depth: p.depth,
      };
      projById.set(node.id, item);
      projectedList.push(item);
    }

    // 1. Subtle Cluster Halos (spatial nebulae)
    for (const cluster of this.simClusters) {
      const members = projectedList.filter((p) => p.node.clusterId === cluster.id);
      if (members.length === 0) continue;

      let avgX = 0;
      let avgY = 0;
      let avgDepth = 0;
      for (const m of members) {
        avgX += m.sx;
        avgY += m.sy;
        avgDepth += m.depth;
      }
      avgX /= members.length;
      avgY /= members.length;
      avgDepth /= members.length;

      let maxR = 45;
      for (const m of members) {
        const d = Math.hypot(m.sx - avgX, m.sy - avgY) + m.sr + 22;
        if (d > maxR) maxR = d;
      }
      maxR = Math.min(maxR, 190);

      const haloAlpha = cluster.tier === "dormant" ? 0.05 : 0.11;
      const grad = ctx.createRadialGradient(avgX, avgY, 4, avgX, avgY, maxR);
      grad.addColorStop(0, `${cluster.color}${Math.round(haloAlpha * 255).toString(16).padStart(2, "0")}`);
      grad.addColorStop(1, `${cluster.color}00`);
      ctx.fillStyle = grad;
      ctx.beginPath();
      ctx.arc(avgX, avgY, maxR, 0, Math.PI * 2);
      ctx.fill();
    }

    // 2. Edges
    const activeFocusId = this.hoveredId ?? this.selectedId;
    for (const e of this.simEdges) {
      const a = projById.get(e.fromId);
      const b = projById.get(e.toId);
      if (!a || !b) continue;

      const isHighlighted =
        activeFocusId !== null && (e.fromId === activeFocusId || e.toId === activeFocusId);

      ctx.save();
      ctx.beginPath();
      ctx.moveTo(a.sx, a.sy);
      ctx.lineTo(b.sx, b.sy);

      if (e.type === "manual") {
        ctx.strokeStyle = isHighlighted ? a.node.clusterColor : textColor;
        ctx.globalAlpha = isHighlighted ? 0.9 : 0.36;
        ctx.lineWidth = isHighlighted ? 2 : 1.4;
      } else if (e.type === "task") {
        ctx.strokeStyle = b.node.clusterColor;
        ctx.globalAlpha = isHighlighted ? 0.85 : 0.35;
        ctx.lineWidth = 1.2;
      } else {
        ctx.setLineDash([4, 4]);
        ctx.strokeStyle = isHighlighted ? a.node.clusterColor : mutedColor;
        ctx.globalAlpha = isHighlighted ? 0.75 : 0.16;
        ctx.lineWidth = isHighlighted ? 1.4 : 0.9;
      }
      ctx.stroke();
      ctx.restore();
    }

    // 3. Nodes (painter's algorithm: back-to-front)
    projectedList.sort((a, b) => b.depth - a.depth);
    this.projectedNodes = projectedList;

    for (const item of projectedList) {
      const { node, sx, sy, sr, depth } = item;
      const depthFade = Math.max(0.28, Math.min(1, 950 / Math.max(300, depth)));
      const alpha = node.tier === "dormant" ? depthFade * 0.55 : depthFade;
      const isSelected = node.id === this.selectedId || node.id === this.hoveredId;

      ctx.save();
      ctx.globalAlpha = isSelected ? 1 : alpha;

      // Soft glow for urgent or selected nodes
      if (node.tier === "urgent" || isSelected) {
        ctx.shadowColor = node.clusterColor;
        ctx.shadowBlur = isSelected ? 16 : 11;
      }

      ctx.fillStyle = node.clusterColor;
      ctx.beginPath();
      if (node.kind === "task") {
        // Diamond shape for tasks
        ctx.moveTo(sx, sy - sr);
        ctx.lineTo(sx + sr, sy);
        ctx.lineTo(sx, sy + sr);
        ctx.lineTo(sx - sr, sy);
        ctx.closePath();
      } else {
        ctx.arc(sx, sy, sr, 0, Math.PI * 2);
      }
      ctx.fill();

      if (isSelected) {
        ctx.shadowBlur = 0;
        ctx.strokeStyle = textColor;
        ctx.lineWidth = 1.8;
        ctx.stroke();
      }

      // Show crisp label for selected, hovered, urgent, or foreground nodes
      if (isSelected || node.tier === "urgent" || sr >= 7.5) {
        ctx.shadowBlur = 0;
        ctx.font = isSelected ? "600 12px sans-serif" : "12px sans-serif";
        ctx.fillStyle = isSelected ? textColor : mutedColor;
        ctx.textAlign = "center";
        const shortTitle =
          node.title.length > 26 ? `${node.title.slice(0, 25)}…` : node.title;
        ctx.fillText(shortTitle, sx, sy + sr + 14);
      }

      ctx.restore();
    }

    // 4. Floating Cluster Titles (drawn on top, clean & readable)
    for (const cluster of this.simClusters) {
      const members = projectedList.filter(
        (p) => p.node.clusterId === cluster.id && p.node.kind === "note"
      );
      if (members.length === 0) continue;

      let avgX = 0;
      let minY = Infinity;
      for (const m of members) {
        avgX += m.sx;
        if (m.sy - m.sr < minY) minY = m.sy - m.sr;
      }
      avgX /= members.length;

      ctx.save();
      ctx.font = "600 13px sans-serif";
      ctx.textAlign = "center";
      ctx.globalAlpha = cluster.tier === "dormant" ? 0.55 : 0.92;
      ctx.fillStyle = cluster.color;
      ctx.fillText(cluster.name, avgX, minY - 12);
      ctx.restore();
    }
  }

  private hitTest(clientX: number, clientY: number): SimNode | null {
    if (!this.canvasEl) return null;
    const rect = this.canvasEl.getBoundingClientRect();
    const x = clientX - rect.left;
    const y = clientY - rect.top;

    // Check front-to-back
    for (let i = this.projectedNodes.length - 1; i >= 0; i--) {
      const p = this.projectedNodes[i];
      const hitR = Math.max(14, p.sr + 6);
      if (Math.hypot(p.sx - x, p.sy - y) <= hitR) {
        return p.node;
      }
    }
    return null;
  }

  private bindInteractions(canvas: HTMLCanvasElement): void {
    canvas.addEventListener("pointerdown", (e) => {
      this.isDragging = true;
      this.dragMoved = false;
      this.autoRotate = false;
      this.lastX = e.clientX;
      this.lastY = e.clientY;
      canvas.setPointerCapture(e.pointerId);
    });

    canvas.addEventListener("pointermove", (e) => {
      if (this.isDragging) {
        const dx = e.clientX - this.lastX;
        const dy = e.clientY - this.lastY;
        if (Math.abs(dx) > 2 || Math.abs(dy) > 2) this.dragMoved = true;
        this.yaw += dx * 0.007;
        this.pitch = Math.max(-1.35, Math.min(1.35, this.pitch + dy * 0.007));
        this.lastX = e.clientX;
        this.lastY = e.clientY;
      } else {
        const hit = this.hitTest(e.clientX, e.clientY);
        this.hoveredId = hit ? hit.id : null;
        canvas.style.cursor = hit ? "pointer" : "grab";
      }
    });

    canvas.addEventListener("pointerup", (e) => {
      const wasDrag = this.dragMoved;
      this.isDragging = false;
      if (!wasDrag) {
        const hit = this.hitTest(e.clientX, e.clientY);
        this.selectedId = hit ? hit.id : null;
        this.renderInspector();
      }
    });

    canvas.addEventListener(
      "wheel",
      (e) => {
        e.preventDefault();
        this.distance = Math.max(260, Math.min(1300, this.distance + e.deltaY * 0.55));
      },
      { passive: false }
    );

    // Pinch zoom for iPad / iPhone
    canvas.addEventListener(
      "touchstart",
      (e) => {
        if (e.touches.length === 2) {
          this.lastPinchDist = Math.hypot(
            e.touches[0].clientX - e.touches[1].clientX,
            e.touches[0].clientY - e.touches[1].clientY
          );
        }
      },
      { passive: true }
    );

    canvas.addEventListener(
      "touchmove",
      (e) => {
        if (e.touches.length === 2) {
          const dist = Math.hypot(
            e.touches[0].clientX - e.touches[1].clientX,
            e.touches[0].clientY - e.touches[1].clientY
          );
          if (this.lastPinchDist > 0) {
            const delta = this.lastPinchDist - dist;
            this.distance = Math.max(260, Math.min(1300, this.distance + delta * 1.4));
          }
          this.lastPinchDist = dist;
        }
      },
      { passive: true }
    );
  }

  private renderInspector(): void {
    const el = this.inspectorEl;
    if (!el) return;
    el.empty();

    if (!this.selectedId) {
      el.addClass("is-hidden");
      return;
    }

    const node = this.simNodes.find((n) => n.id === this.selectedId);
    if (!node) {
      el.addClass("is-hidden");
      return;
    }

    el.removeClass("is-hidden");
    const cluster = this.simClusters.find((c) => c.id === node.clusterId);
    const note = this.plugin.data.notes[node.path];

    const header = el.createDiv({ cls: "brain2-inspector-header" });
    header.createDiv({
      cls: "brain2-inspector-cluster",
      text: cluster ? cluster.name : "Ohne Cluster",
    });
    const closeBtn = header.createEl("button", { cls: "brain2-close-btn", text: "×" });
    closeBtn.addEventListener("click", () => {
      this.selectedId = null;
      this.renderInspector();
    });

    el.createDiv({ cls: "brain2-inspector-title", text: node.title });
    if (node.summary) {
      el.createDiv({ cls: "brain2-inspector-summary", text: node.summary });
    }

    if (note && note.tasks.length > 0 && node.kind === "note") {
      const taskWrap = el.createDiv({ cls: "brain2-inspector-section" });
      taskWrap.createDiv({ cls: "brain2-inspector-label", text: "Aufgaben" });
      for (const t of note.tasks.slice(0, 4)) {
        taskWrap.createDiv({
          cls: "brain2-inspector-item",
          text: `${t.done ? "✓" : "○"} ${t.text}${t.dueDate ? ` (${t.dueDate})` : ""}`,
        });
      }
    }

    const relEdges = this.simEdges.filter(
      (e) => (e.fromId === node.id || e.toId === node.id) && e.type !== "task"
    );
    if (relEdges.length > 0) {
      const relWrap = el.createDiv({ cls: "brain2-inspector-section" });
      relWrap.createDiv({ cls: "brain2-inspector-label", text: "Verbindungen" });
      for (const e of relEdges.slice(0, 4)) {
        const otherId = e.fromId === node.id ? e.toId : e.fromId;
        const other = this.simNodes.find((n) => n.id === otherId);
        if (!other) continue;
        const linkBtn = relWrap.createEl("button", {
          cls: "brain2-rel-btn",
          text: `${e.type === "manual" ? "↔" : "⇢"} ${other.title}`,
        });
        linkBtn.title = e.reason;
        linkBtn.addEventListener("click", () => {
          this.selectedId = other.id;
          this.renderInspector();
        });
      }
    }

    const openBtn = el.createEl("button", {
      cls: "brain2-btn brain2-btn-primary brain2-open-note-btn",
      text: "Notiz in Obsidian öffnen",
    });
    openBtn.addEventListener("click", async () => {
      await this.app.workspace.openLinkText(node.path, "", false);
    });
  }
}
