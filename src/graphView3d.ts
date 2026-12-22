import { ItemView, MarkdownRenderer, Platform, setIcon, WorkspaceLeaf } from "obsidian";
import {
  drawPolyhedron3D,
  MESH_CLUSTER,
  MESH_NOTE,
  MESH_ORGANIC_SPHERE,
  MESH_REFERENCE,
  MESH_TASK,
} from "./geometry3d";
import { buildAttachmentDomainMap, isAttachmentPath } from "./engine";
import { buildTaskSubgraph, buildTopicSubgraph, computeNoteProminence } from "./graph";
import type Brain2Plugin from "./main";
import { computeTaskEffectivePriority, formatPriorityLabel } from "./tasks";
import { ClusterInfo, DomainScope, IndexedNote, TaskPriority } from "./types";

export const BRAIN2_GRAPH_VIEW_TYPE = "brain2-3d-graph";

interface Vec3 {
  x: number;
  y: number;
  z: number;
}

interface SimNode {
  id: string;
  kind: "cluster" | "note" | "task";
  path: string;
  taskIndex?: number;
  title: string;
  shortTagLabel?: string;
  subtitle?: string;
  summary: string;
  clusterId: string;
  clusterColor: string;
  prominence: number;
  tier: "urgent" | "active" | "dormant";
  archived?: boolean;
  reference?: boolean;
  personal?: boolean;
  openTaskCount?: number;
  dueDate?: string | null;
  done?: boolean;
  tags?: string[];
  project?: string | null;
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
  archived?: boolean;
  personal?: boolean;
  anchor: Vec3;
  noteCount: number;
  openTaskCount: number;
}

interface SimEdge {
  fromId: string;
  toId: string;
  type: "manual" | "auto" | "task" | "cluster";
  weight: number;
  reason: string;
}

type RGB = [number, number, number];

// Beruf / Technik Fokus-Farbskala: Tiefes Blau-Violett -> Indigo -> Cyan -> Magenta
const FOCUS_STOPS: Array<{ t: number; rgb: RGB }> = [
  { t: 0.0, rgb: [45, 50, 104] },   // #2d3268 Tiefes Blau-Violett
  { t: 0.28, rgb: [88, 69, 184] },  // #5845b8 Ruhiges Indigo-Violett
  { t: 0.56, rgb: [34, 197, 220] }, // #22c5dc Klares Cyan
  { t: 0.78, rgb: [184, 69, 232] }, // #b845e8 Violett-Magenta
  { t: 1.0, rgb: [240, 56, 146] },  // #f03892 Brandheißes Magenta
];

// Private Lebensbereiche: warm, freundlich, lebendig (Salbei -> Smaragd-Mint -> Sonnengold -> Apricot -> Korall-Rosé)
const PERSONAL_STOPS: Array<{ t: number; rgb: RGB }> = [
  { t: 0.0, rgb: [79, 107, 94] },   // #4f6b5e Warmes Salbei
  { t: 0.28, rgb: [46, 184, 138] }, // #2eb88a Lebendiges Mint-Smaragd
  { t: 0.56, rgb: [245, 166, 35] }, // #f5a623 Warmes Sonnengold
  { t: 0.78, rgb: [249, 115, 73] }, // #f97349 Freundliches Apricot-Korall
  { t: 1.0, rgb: [251, 90, 125] },  // #fb5a7d Warmes Korall-Rosé
];

function isNeutralUnsortedPath(notePath: string): boolean {
  const lowerPath = notePath.replace(/^\/+/, "").toLowerCase();
  return lowerPath === "clippings" || lowerPath.startsWith("clippings/");
}

function isWorkStylePath(
  notePath: string,
  workFolders: string[] = ["ZWP", "precise"],
  brainFolder = "_brain"
): boolean {
  const lowerPath = notePath.replace(/^\/+/, "").toLowerCase();
  const cleanBrain = brainFolder.replace(/^\/+|\/+$/g, "").trim().toLowerCase() || "_brain";
  if (lowerPath === cleanBrain || lowerPath.startsWith(`${cleanBrain}/`)) {
    return false;
  }
  if (isNeutralUnsortedPath(notePath)) {
    return true; // Clippings stay in the cool/neutral visual palette, not warm personal
  }
  const folders = (workFolders.length > 0 ? workFolders : ["ZWP", "precise"])
    .map((f) => f.replace(/^\/+|\/+$/g, "").trim().toLowerCase())
    .filter(Boolean);
  for (const wf of folders) {
    if (lowerPath === wf || lowerPath.startsWith(`${wf}/`)) {
      return true;
    }
  }
  return false;
}

function isPersonalNotePath(
  notePath: string,
  workFolders: string[] = ["ZWP", "precise"],
  brainFolder = "_brain"
): boolean {
  const lowerPath = notePath.replace(/^\/+/, "").toLowerCase();
  const cleanBrain = brainFolder.replace(/^\/+|\/+$/g, "").trim().toLowerCase() || "_brain";
  if (lowerPath === cleanBrain || lowerPath.startsWith(`${cleanBrain}/`)) {
    return false;
  }
  if (isNeutralUnsortedPath(notePath)) {
    return false;
  }
  return !isWorkStylePath(notePath, workFolders, brainFolder);
}

/**
 * For the Alle | Arbeit | Privat switcher:
 * - "Arbeit" shows main work folders (e.g. ZWP/), excluding "precise" and neutral "Clippings/"
 * - "Privat" includes personal notes AND "precise/" (styled like work), excluding neutral "Clippings/"
 * - "Alle" shows everything including "Clippings/"
 */
function isPrivatBucketPath(
  notePath: string,
  workFolders: string[] = ["ZWP", "precise"],
  brainFolder = "_brain"
): boolean {
  if (isNeutralUnsortedPath(notePath)) {
    return false;
  }
  const lowerPath = notePath.replace(/^\/+/, "").toLowerCase();
  if (lowerPath === "precise" || lowerPath.startsWith("precise/")) {
    return true;
  }
  return isPersonalNotePath(notePath, workFolders, brainFolder);
}

export function matchesDomainScope(
  notePath: string,
  scope: DomainScope,
  workFolders: string[] = ["ZWP", "precise"],
  brainFolder = "_brain",
  attachmentsFolder = "",
  attachmentDomains?: Map<string, "work" | "personal" | "neutral">
): boolean {
  if (scope === "all") return true;
  if (isNeutralUnsortedPath(notePath)) return false;
  if (attachmentsFolder && isAttachmentPath(notePath, attachmentsFolder)) {
    const attDomain = attachmentDomains?.get(notePath) ?? "neutral";
    if (attDomain === "neutral") return false;
    return scope === attDomain;
  }
  const inPrivatBucket = isPrivatBucketPath(notePath, workFolders, brainFolder);
  return scope === "personal" ? inPrivatBucket : !inPrivatBucket;
}

const ARCHIVED_RGB: RGB = [58, 64, 96]; // #3a4060 sanft verblasstes Nacht-Indigo
const ARCHIVED_PERSONAL_RGB: RGB = [82, 76, 84]; // sanft warmes Grau-Pflaume
const TASK_URGENT_COLOR = "#f03892";
const TASK_OPEN_COLOR = "#22c5dc";
const ARCHIVED_COLOR = "#3a4060";

function rgbToHex([r, g, b]: RGB): string {
  const toHex = (n: number) =>
    Math.max(0, Math.min(255, Math.round(n)))
      .toString(16)
      .padStart(2, "0");
  return `#${toHex(r)}${toHex(g)}${toHex(b)}`;
}

function hexToRgb(hex: string): RGB {
  const clean = hex.replace("#", "");
  if (clean.length !== 6) return [120, 110, 210];
  return [
    parseInt(clean.slice(0, 2), 16),
    parseInt(clean.slice(2, 4), 16),
    parseInt(clean.slice(4, 6), 16),
  ];
}

function mixRgb(a: RGB, b: RGB, t: number): RGB {
  const k = Math.max(0, Math.min(1, t));
  return [
    a[0] + (b[0] - a[0]) * k,
    a[1] + (b[1] - a[1]) * k,
    a[2] + (b[2] - a[2]) * k,
  ];
}

function rgbaCss([r, g, b]: RGB, alpha: number): string {
  return `rgba(${Math.round(r)}, ${Math.round(g)}, ${Math.round(b)}, ${alpha})`;
}

function focusTemperatureColor(score: number, archived?: boolean, personal?: boolean): string {
  if (archived) return rgbToHex(personal ? ARCHIVED_PERSONAL_RGB : ARCHIVED_RGB);
  const stops = personal ? PERSONAL_STOPS : FOCUS_STOPS;
  const t = Math.max(0, Math.min(1, score));
  for (let i = 0; i < stops.length - 1; i++) {
    const a = stops[i];
    const b = stops[i + 1];
    if (t >= a.t && t <= b.t) {
      const localT = (t - a.t) / Math.max(0.0001, b.t - a.t);
      return rgbToHex(mixRgb(a.rgb, b.rgb, localT));
    }
  }
  return rgbToHex(stops[stops.length - 1].rgb);
}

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
  private activeTab: "graph" | "tasks" | "today" = "graph";
  private graphMode: "overview" | "cluster" | "task" | "topic" | "all" = "overview";
  private focusedClusterId: string | null = null;
  private focusedTaskRef: { path: string; taskIndex: number } | null = null;
  private focusedTopic: { query: string; embedding: number[] } | null = null;
  private showTasksInGraph = true;
  // Archiviertes ist standardmäßig sanft verblasst im Hintergrund sichtbar (nie verloren)
  private showArchivedInGraph = true;
  private domainFilter: "all" | "work" | "personal" = "work";
  private showFocusPanel = true;
  private mobileControlsOpen = false;
  private searchQuery = "";

  private rootEl: HTMLElement | null = null;
  private graphControlsEl: HTMLElement | null = null;
  private focusToggleBtnEl: HTMLButtonElement | null = null;
  private optionsToggleBtnEl: HTMLButtonElement | null = null;
  private domainButtons: Partial<Record<"all" | "work" | "personal", HTMLButtonElement>> = {};
  private graphContainerEl: HTMLElement | null = null;
  private focusPanelEl: HTMLElement | null = null;
  private resizerEl: HTMLElement | null = null;
  private graphStageEl: HTMLElement | null = null;
  private tasksViewEl: HTMLElement | null = null;
  private todayViewEl: HTMLElement | null = null;
  private canvasEl: HTMLCanvasElement | null = null;
  private ctx: CanvasRenderingContext2D | null = null;
  private inspectorEl: HTMLElement | null = null;
  private statusLabelEl: HTMLElement | null = null;
  private backBtnEl: HTMLButtonElement | null = null;
  private modeAllBtnEl: HTMLButtonElement | null = null;
  private tabGraphBtnEl: HTMLButtonElement | null = null;
  private tabTasksBtnEl: HTMLButtonElement | null = null;
  private tabTodayBtnEl: HTMLButtonElement | null = null;

  // Task list filter state
  private taskStatusFilter: "open" | "waiting" | "done" | "archived" | "all" = "open";
  private taskProjectFilter = "all";
  private taskTagFilter = "all";
  private taskPriorityFilter: "all" | TaskPriority = "all";

  private simNodes: SimNode[] = [];
  private simClusters: SimCluster[] = [];
  private simEdges: SimEdge[] = [];
  private projectedNodes: Array<{ node: SimNode; sx: number; sy: number; sr: number; depth: number }> = [];

  // True 3D Target Camera
  private camTarget: Vec3 = { x: 0, y: 0, z: 0 };
  private goalTarget: Vec3 = { x: 0, y: 0, z: 0 };
  private yaw = 0.28;
  private pitch = 0.18;
  private distance = 680;
  private goalDistance = 680;

  private selectedId: string | null = null;
  private selectionHistory: string[] = [];
  private hoveredId: string | null = null;

  private dragMode: "none" | "orbit" | "pan" = "none";
  private dragMoved = false;
  private lastX = 0;
  private lastY = 0;
  private lastPinchDist = 0;
  private lastTouchMidX = 0;
  private lastTouchMidY = 0;

  private animFrame: number | null = null;
  private simTicks = 0;
  private resizeObserver: ResizeObserver | null = null;
  private keydownHandler: ((e: KeyboardEvent) => void) | null = null;

  constructor(leaf: WorkspaceLeaf, private readonly plugin: Brain2Plugin) {
    super(leaf);
  }

  getViewType(): string {
    return BRAIN2_GRAPH_VIEW_TYPE;
  }

  getDisplayText(): string {
    return "brain²";
  }

  getIcon(): string {
    return "brain";
  }

  private isCompactViewport(): boolean {
    const w = this.rootEl?.clientWidth || window.innerWidth;
    const h = this.rootEl?.clientHeight || window.innerHeight;
    return Platform.isPhone || w < 780 || (Platform.isMobile && h < 500);
  }

  private setFocusPanelOpen(open: boolean): void {
    this.showFocusPanel = open;
    this.focusToggleBtnEl?.toggleClass("is-active", open);
    this.syncResponsiveState();
    requestAnimationFrame(() => this.resizeCanvas());
  }

  private attachmentDomainCacheKey = "";
  private attachmentDomainCache = new Map<string, "work" | "personal" | "neutral">();

  private getAttachmentDomainMap(): Map<string, "work" | "personal" | "neutral"> {
    const workFolders = this.plugin.data.settings.workFolders ?? ["ZWP", "precise"];
    const attFolder = this.plugin.getEffectiveAttachmentsFolder();
    const notes = Object.values(this.plugin.data.notes);
    const key = `${attFolder}|${workFolders.join(",")}|${notes.length}|${this.plugin.data.lastClusteredAt}`;
    if (key !== this.attachmentDomainCacheKey) {
      this.attachmentDomainCache = buildAttachmentDomainMap(notes, workFolders, attFolder);
      this.attachmentDomainCacheKey = key;
    }
    return this.attachmentDomainCache;
  }

  private matchesDomainPath(notePath: string): boolean {
    if (this.domainFilter === "all") return true;
    const workFolders = this.plugin.data.settings.workFolders ?? ["ZWP", "precise"];
    const brainFolder = this.plugin.data.settings.brainFolder || "_brain";
    const attFolder = this.plugin.getEffectiveAttachmentsFolder();
    return matchesDomainScope(
      notePath,
      this.domainFilter,
      workFolders,
      brainFolder,
      attFolder,
      attFolder ? this.getAttachmentDomainMap() : undefined
    );
  }

  private createIconBtn(
    parent: HTMLElement,
    iconName: string,
    tooltip: string,
    opts?: { label?: string; cls?: string }
  ): HTMLButtonElement {
    const btn = parent.createEl("button", {
      cls: `brain2-btn ${opts?.label ? "brain2-icon-label-btn" : "brain2-icon-btn"} ${opts?.cls ?? ""}`.trim(),
    });
    btn.setAttribute("aria-label", tooltip);
    btn.title = tooltip;
    const iconSpan = btn.createSpan({ cls: "brain2-btn-icon" });
    setIcon(iconSpan, iconName);
    if (opts?.label) {
      btn.createSpan({ cls: "brain2-btn-label", text: opts.label });
    }
    return btn;
  }

  private setDomainFilter(next: "all" | "work" | "personal"): void {
    this.domainFilter = next;
    (["all", "work", "personal"] as const).forEach((k) => {
      this.domainButtons[k]?.toggleClass("is-active", k === next);
    });
    if (this.graphMode === "task" || this.graphMode === "topic" || this.graphMode === "cluster") {
      this.graphMode = "overview";
      this.focusedClusterId = null;
      this.focusedTaskRef = null;
      this.focusedTopic = null;
      this.updateModeButtons();
    }
    this.selectedId = null;
    this.selectionHistory = [];
    this.rebuildSimulation();
    this.renderFocusPanel();
    if (this.activeTab === "tasks") this.renderTasksView();
    if (this.activeTab === "today") this.renderTodayView();
    if (this.activeTab === "graph") this.resetCamera();
  }

  private syncResponsiveState(): void {
    const compact = this.isCompactViewport();
    const isGraph = this.activeTab === "graph";
    this.rootEl?.toggleClass("is-compact", compact);
    this.rootEl?.toggleClass("is-mobile-device", Platform.isMobile);

    this.focusToggleBtnEl?.toggleClass("is-hidden", !isGraph);
    this.optionsToggleBtnEl?.toggleClass("is-hidden", !isGraph || !compact);
    this.optionsToggleBtnEl?.toggleClass("is-active", this.mobileControlsOpen);

    this.graphControlsEl?.toggleClass(
      "is-hidden",
      !isGraph || (compact && !this.mobileControlsOpen)
    );

    this.focusPanelEl?.toggleClass("is-hidden", !this.showFocusPanel);
    this.focusPanelEl?.toggleClass("is-overlay", compact);
    this.resizerEl?.toggleClass("is-hidden", !this.showFocusPanel || compact);

    if (this.backBtnEl) {
      const inSubMode =
        this.graphMode === "cluster" || this.graphMode === "task" || this.graphMode === "topic";
      this.backBtnEl.toggleClass("is-hidden", !isGraph || !inSubMode);
    }
  }

  async onOpen(): Promise<void> {
    const container = this.containerEl.children[1] as HTMLElement;
    container.empty();
    container.addClass("brain2-graph-root");
    this.rootEl = container;

    // Collapse focus panel & extra controls automatically on phones / narrow viewports
    if (this.isCompactViewport()) {
      this.showFocusPanel = false;
      this.mobileControlsOpen = false;
    }

    const toolbar = container.createDiv({ cls: "brain2-toolbar" });
    const primaryRow = toolbar.createDiv({ cls: "brain2-toolbar-primary" });
    const tabsGroup = primaryRow.createDiv({ cls: "brain2-toolbar-group" });

    // 1. Global Focus / Domain Switcher first (applies to Heute, Aufgaben & Graph)
    const domainGroup = tabsGroup.createDiv({ cls: "brain2-domain-group" });
    (
      [
        ["work", "briefcase", "Arbeit (ZWP)"],
        ["personal", "heart", "Privat (inkl. precise)"],
        ["all", "layers", "Alle Bereiche"],
      ] as const
    ).forEach(([key, iconName, tip]) => {
      const btn = this.createIconBtn(domainGroup, iconName, tip, {
        cls: this.domainFilter === key ? "is-active" : "",
      });
      btn.addEventListener("click", () => this.setDomainFilter(key));
      this.domainButtons[key] = btn;
    });

    tabsGroup.createSpan({ cls: "brain2-toolbar-sep" });

    // 2. Application Views: Heute · Aufgaben · Graph
    this.tabTodayBtnEl = this.createIconBtn(tabsGroup, "sun", "Heute & Synthese");
    this.tabTasksBtnEl = this.createIconBtn(tabsGroup, "list-checks", "Aufgaben");
    this.tabGraphBtnEl = this.createIconBtn(tabsGroup, "waypoints", "3D Graph", {
      cls: "is-active",
    });
    // Bespoke minimalist 3D polyhedron-constellation SVG matching brain²'s 3D graph
    const graphIconSlot = this.tabGraphBtnEl.querySelector(".brain2-btn-icon");
    if (graphIconSlot) {
      graphIconSlot.empty();
      const svgNs = "http://www.w3.org/2000/svg";
      const svg = document.createElementNS(svgNs, "svg");
      svg.setAttribute("viewBox", "0 0 24 24");
      svg.setAttribute("fill", "none");
      svg.setAttribute("stroke", "currentColor");
      svg.setAttribute("stroke-width", "1.85");
      svg.setAttribute("stroke-linecap", "round");
      svg.setAttribute("stroke-linejoin", "round");

      const addEl = (tag: string, attrs: Record<string, string>) => {
        const el = document.createElementNS(svgNs, tag);
        for (const [k, v] of Object.entries(attrs)) el.setAttribute(k, v);
        svg.appendChild(el);
      };

      // Central 3D hexagonal polyhedron node
      addEl("polygon", { points: "11.5,7.8 15.2,9.95 15.2,14.25 11.5,16.4 7.8,14.25 7.8,9.95" });
      // Delicate constellation links
      addEl("line", { x1: "14.6", y1: "9.4", x2: "17.7", y2: "6.5" });
      addEl("line", { x1: "8.4", y1: "9.6", x2: "5.7", y2: "7.3" });
      addEl("line", { x1: "14.6", y1: "14.7", x2: "17.7", y2: "17.6" });
      // Satellite nodes
      addEl("circle", { cx: "19.2", cy: "5.2", r: "1.9" });
      addEl("circle", { cx: "4.4", cy: "6.2", r: "1.7" });
      addEl("circle", { cx: "19.1", cy: "18.8", r: "1.6" });

      graphIconSlot.appendChild(svg);
    }

    this.tabTodayBtnEl.addEventListener("click", () => this.switchTab("today"));
    this.tabTasksBtnEl.addEventListener("click", () => this.switchTab("tasks"));
    this.tabGraphBtnEl.addEventListener("click", () => this.switchTab("graph"));

    tabsGroup.createSpan({ cls: "brain2-toolbar-sep" });

    // 3. Fokus-Leiste & Aktualisieren pair
    this.focusToggleBtnEl = this.createIconBtn(
      tabsGroup,
      "panel-left",
      "Fokus-Leiste (aktuelle Aufgaben) ein-/ausblenden",
      { cls: this.showFocusPanel ? "is-active" : "" }
    );
    this.focusToggleBtnEl.addEventListener("click", () => {
      this.setFocusPanelOpen(!this.showFocusPanel);
    });

    const syncBtn = this.createIconBtn(
      tabsGroup,
      "refresh-cw",
      "Aktualisieren (nur neue/geänderte Notizen verarbeiten)"
    );
    syncBtn.addEventListener("click", async () => {
      syncBtn.disabled = true;
      await this.plugin.runSync(true);
      syncBtn.disabled = false;
    });

    const primaryRight = primaryRow.createDiv({ cls: "brain2-toolbar-group" });

    this.backBtnEl = this.createIconBtn(primaryRight, "arrow-left", "Zurück zum Cluster-Überblick", {
      cls: "is-hidden",
    });
    this.backBtnEl.addEventListener("click", () => this.exitFocusMode());

    this.optionsToggleBtnEl = this.createIconBtn(
      primaryRight,
      "sliders-horizontal",
      "Graph-Optionen & Suche ein-/ausblenden",
      { cls: "brain2-options-toggle is-hidden" }
    );
    this.optionsToggleBtnEl.addEventListener("click", () => {
      this.mobileControlsOpen = !this.mobileControlsOpen;
      this.syncResponsiveState();
      requestAnimationFrame(() => this.resizeCanvas());
    });

    // Secondary Graph Controls (collapsible on iPhone/compact, hidden on Aufgaben/Heute tabs)
    this.graphControlsEl = toolbar.createDiv({ cls: "brain2-toolbar-extra" });
    const leftExtra = this.graphControlsEl.createDiv({ cls: "brain2-toolbar-group" });

    const searchInput = leftExtra.createEl("input", {
      cls: "brain2-search",
      type: "search",
      placeholder: "Suchen…",
    });
    searchInput.addEventListener("input", () => {
      this.searchQuery = searchInput.value.trim().toLowerCase();
      if (this.searchQuery && this.graphMode === "overview") {
        this.graphMode = "all";
        this.updateModeButtons();
        this.rebuildSimulation();
      }
    });
    searchInput.addEventListener("keydown", (e) => {
      if (e.key === "Enter" && this.searchQuery) {
        const hit = this.simNodes.find((n) => this.matchesSearch(n));
        if (hit) {
          this.selectedId = hit.id;
          this.flyTo(hit.pos, 260);
          this.renderInspector();
        }
      } else if (e.key === "Escape") {
        searchInput.value = "";
        this.searchQuery = "";
      }
    });

    this.statusLabelEl = leftExtra.createSpan({ cls: "brain2-pill-status", text: "brain²" });

    const rightGroup = this.graphControlsEl.createDiv({ cls: "brain2-toolbar-group" });

    this.modeAllBtnEl = this.createIconBtn(
      rightGroup,
      "network",
      "Gesamtnetz ↔ Cluster-Überblick umschalten"
    );
    this.modeAllBtnEl.addEventListener("click", () => {
      if (this.graphMode === "all") {
        this.graphMode = "overview";
      } else {
        this.graphMode = "all";
      }
      this.focusedClusterId = null;
      this.focusedTaskRef = null;
      this.updateModeButtons();
      this.rebuildSimulation();
      this.resetCamera();
    });

    const tasksToggleBtn = this.createIconBtn(
      rightGroup,
      "gem",
      "Aufgaben-Kristalle ein-/ausblenden",
      { cls: this.showTasksInGraph ? "is-active" : "" }
    );
    tasksToggleBtn.addEventListener("click", () => {
      this.showTasksInGraph = !this.showTasksInGraph;
      tasksToggleBtn.toggleClass("is-active", this.showTasksInGraph);
      this.rebuildSimulation();
    });

    const archivToggleBtn = this.createIconBtn(
      rightGroup,
      "archive",
      "Archivierte Themen sanft verblasst im Hintergrund zeigen/ausblenden",
      { cls: this.showArchivedInGraph ? "is-active" : "" }
    );
    archivToggleBtn.addEventListener("click", () => {
      this.showArchivedInGraph = !this.showArchivedInGraph;
      archivToggleBtn.toggleClass("is-active", this.showArchivedInGraph);
      this.rebuildSimulation();
    });

    const resetBtn = this.createIconBtn(rightGroup, "crosshair", "Kamera zentrieren");
    resetBtn.addEventListener("click", () => this.resetCamera());

    const rebuildBtn = this.createIconBtn(
      rightGroup,
      "rotate-ccw",
      "Alles neu aufbauen (Cache leeren & Cluster neu berechnen)"
    );
    rebuildBtn.addEventListener("click", async () => {
      rebuildBtn.disabled = true;
      await this.plugin.runFullRebuild(true);
      rebuildBtn.disabled = false;
    });

    // 1. Graph Workspace (Resizable Left Focus Sidebar + 3D Stage)
    this.graphContainerEl = container.createDiv({ cls: "brain2-graph-workspace" });

    this.focusPanelEl = this.graphContainerEl.createDiv({
      cls: `brain2-focus-panel ${this.showFocusPanel ? "" : "is-hidden"}`,
    });
    const savedWidth = Number(window.localStorage.getItem("brain2-focus-width") || "250");
    if (!Number.isNaN(savedWidth) && savedWidth >= 170 && savedWidth <= 480) {
      this.focusPanelEl.style.width = `${savedWidth}px`;
    }

    // Drag-to-resize splitter (desktop only)
    this.resizerEl = this.graphContainerEl.createDiv({
      cls: `brain2-resizer ${this.showFocusPanel ? "" : "is-hidden"}`,
    });
    this.bindFocusResizer(this.resizerEl, this.focusPanelEl);

    this.graphStageEl = this.graphContainerEl.createDiv({ cls: "brain2-stage" });
    this.canvasEl = this.graphStageEl.createEl("canvas", { cls: "brain2-canvas" });
    this.ctx = this.canvasEl.getContext("2d");

    if (!Platform.isMobile) {
      this.graphStageEl.createDiv({
        cls: "brain2-hint",
        text: "Klick auf Aufgabe/Cluster: Teil-Graph · Links: Drehen · Mitte: Pan · Rad: Zoom · Esc: Überblick",
      });
    }

    this.inspectorEl = this.graphStageEl.createDiv({ cls: "brain2-inspector is-hidden" });

    // 2. Interactive Tasks List View
    this.tasksViewEl = container.createDiv({ cls: "brain2-tasks-view is-hidden" });

    // 3. Daily Briefing & Weekly Synthesis View ("Heute")
    this.todayViewEl = container.createDiv({ cls: "brain2-today-view is-hidden" });

    this.bindInteractions(this.canvasEl);

    this.keydownHandler = (e: KeyboardEvent) => {
      if (
        e.key === "Escape" &&
        this.activeTab === "graph" &&
        (this.graphMode === "cluster" || this.graphMode === "task" || this.graphMode === "topic")
      ) {
        this.exitFocusMode();
      }
    };
    window.addEventListener("keydown", this.keydownHandler);

    this.resizeObserver = new ResizeObserver(() => {
      this.syncResponsiveState();
      this.resizeCanvas();
    });
    this.resizeObserver.observe(container);
    this.resizeObserver.observe(this.graphStageEl);
    this.syncResponsiveState();
    this.resizeCanvas();

    this.updateModeButtons();
    this.rebuildSimulation();
    this.renderFocusPanel();
    this.startLoop();
  }

  private bindFocusResizer(resizer: HTMLElement, panel: HTMLElement): void {
    let resizing = false;
    let startX = 0;
    let startWidth = 250;

    resizer.addEventListener("pointerdown", (e) => {
      e.preventDefault();
      resizing = true;
      startX = e.clientX;
      startWidth = panel.getBoundingClientRect().width;
      resizer.addClass("is-dragging");
      resizer.setPointerCapture(e.pointerId);
    });

    resizer.addEventListener("pointermove", (e) => {
      if (!resizing) return;
      const nextWidth = Math.max(170, Math.min(480, Math.round(startWidth + (e.clientX - startX))));
      panel.style.width = `${nextWidth}px`;
      this.resizeCanvas();
    });

    resizer.addEventListener("pointerup", () => {
      if (!resizing) return;
      resizing = false;
      resizer.removeClass("is-dragging");
      const finalWidth = Math.round(panel.getBoundingClientRect().width);
      window.localStorage.setItem("brain2-focus-width", String(finalWidth));
      this.resizeCanvas();
    });
  }

  async onClose(): Promise<void> {
    if (this.animFrame !== null) {
      cancelAnimationFrame(this.animFrame);
      this.animFrame = null;
    }
    if (this.keydownHandler) {
      window.removeEventListener("keydown", this.keydownHandler);
      this.keydownHandler = null;
    }
    this.resizeObserver?.disconnect();
    this.resizeObserver = null;
  }

  refreshData(): void {
    this.rebuildSimulation();
    this.renderFocusPanel();
    if (this.activeTab === "tasks") {
      this.renderTasksView();
    } else if (this.activeTab === "today") {
      this.renderTodayView();
    }
  }

  private switchTab(tab: "graph" | "tasks" | "today"): void {
    this.activeTab = tab;
    this.tabGraphBtnEl?.toggleClass("is-active", tab === "graph");
    this.tabTasksBtnEl?.toggleClass("is-active", tab === "tasks");
    this.tabTodayBtnEl?.toggleClass("is-active", tab === "today");
    this.graphContainerEl?.toggleClass("is-hidden", tab !== "graph");
    this.tasksViewEl?.toggleClass("is-hidden", tab !== "tasks");
    this.todayViewEl?.toggleClass("is-hidden", tab !== "today");
    this.syncResponsiveState();
    if (tab === "tasks") {
      this.renderTasksView();
    } else if (tab === "today") {
      this.renderTodayView();
    } else {
      requestAnimationFrame(() => this.resizeCanvas());
    }
  }

  private updateModeButtons(): void {
    this.syncResponsiveState();
    this.modeAllBtnEl?.toggleClass("is-active", this.graphMode === "all");
  }

  private flyTo(target: Vec3, dist: number): void {
    this.goalTarget = { x: target.x, y: target.y, z: target.z };
    this.goalDistance = dist;
  }

  private resetCamera(): void {
    this.yaw = 0.28;
    this.pitch = 0.18;
    this.goalTarget = { x: 0, y: 0, z: 0 };
    this.goalDistance =
      this.graphMode === "task" || this.graphMode === "topic"
        ? 410
        : this.graphMode === "cluster"
          ? 430
          : 680;
  }

  private enterClusterFocus(clusterId: string): void {
    this.graphMode = "cluster";
    this.focusedClusterId = clusterId;
    this.focusedTaskRef = null;
    this.focusedTopic = null;
    this.selectedId = null;
    this.updateModeButtons();
    this.rebuildSimulation();
    this.renderFocusPanel();
    this.flyTo({ x: 0, y: 0, z: 0 }, 430);
  }

  private enterTaskSubgraph(notePath: string, taskIndex: number): void {
    this.switchTab("graph");
    this.graphMode = "task";
    this.focusedTaskRef = { path: notePath, taskIndex };
    this.focusedClusterId = null;
    this.focusedTopic = null;
    this.selectedId = `task:${notePath}#${taskIndex}`;
    this.updateModeButtons();
    this.rebuildSimulation();
    this.renderFocusPanel();
    this.flyTo({ x: 0, y: 0, z: 0 }, 410);
  }

  private async enterTopicSubgraph(rawQuery: string): Promise<void> {
    const query = rawQuery.trim();
    if (!query) return;
    this.switchTab("graph");
    if (this.statusLabelEl) this.statusLabelEl.setText(`Erkunde „${query.slice(0, 24)}“…`);
    const embedding = await this.plugin.embedQuery(query);
    this.graphMode = "topic";
    this.focusedTopic = { query, embedding };
    this.focusedClusterId = null;
    this.focusedTaskRef = null;
    this.selectedId = null;
    this.updateModeButtons();
    this.rebuildSimulation();
    this.renderFocusPanel();
    this.flyTo({ x: 0, y: 0, z: 0 }, 420);
  }

  private exitFocusMode(): void {
    this.graphMode = "overview";
    this.focusedClusterId = null;
    this.focusedTaskRef = null;
    this.focusedTopic = null;
    this.selectedId = null;
    this.updateModeButtons();
    this.rebuildSimulation();
    this.renderFocusPanel();
    this.flyTo({ x: 0, y: 0, z: 0 }, 680);
  }

  private resizeCanvas(): void {
    if (!this.canvasEl || !this.graphStageEl) return;
    const rect = this.graphStageEl.getBoundingClientRect();
    if (rect.width === 0 || rect.height === 0) return;
    const dpr = Math.min(window.devicePixelRatio || 1, 3);
    const targetW = Math.max(1, Math.round(rect.width * dpr));
    const targetH = Math.max(1, Math.round(rect.height * dpr));
    if (this.canvasEl.width !== targetW || this.canvasEl.height !== targetH) {
      this.canvasEl.width = targetW;
      this.canvasEl.height = targetH;
    }
    if (this.ctx) {
      this.ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    }
  }

  private matchesSearch(node: SimNode): boolean {
    if (!this.searchQuery) return true;
    const q = this.searchQuery;
    if (node.title.toLowerCase().includes(q)) return true;
    if (node.summary.toLowerCase().includes(q)) return true;
    if (node.project?.toLowerCase().includes(q)) return true;
    if (node.tags?.some((t) => t.toLowerCase().includes(q))) return true;
    const note = this.plugin.data.notes[node.path];
    if (note) {
      if (note.entities.some((e) => e.toLowerCase().includes(q))) return true;
      if (note.tasks.some((t) => t.text.toLowerCase().includes(q))) return true;
    }
    return false;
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

    let totalOpenTasks = 0;
    const openTasksByCluster = new Map<string, number>();
    const activeNoteCountByCluster = new Map<string, number>();
    const matchingNoteCountByCluster = new Map<string, number>();

    for (const c of sortedClusters) {
      let cOpen = 0;
      let cActive = 0;
      let cMatch = 0;
      const clusterArchived = this.plugin.isProjectArchived(c.name);
      for (const p of c.notePaths) {
        noteToClusterId.set(p, c.id);
        const n = notesByPath.get(p);
        if (!n) continue;
        if (!this.matchesDomainPath(p)) continue;
        cMatch++;
        const noteArchived = clusterArchived || this.plugin.isNoteArchived(p);
        if (!noteArchived) {
          cActive++;
          cOpen += n.tasks.filter(
            (t) => !t.done && !this.plugin.isProjectArchived(t.project || c.name)
          ).length;
        }
      }
      matchingNoteCountByCluster.set(c.id, cMatch);
      activeNoteCountByCluster.set(c.id, cActive);
      openTasksByCluster.set(c.id, cOpen);
      totalOpenTasks += cOpen;
    }

    const visibleClusters = sortedClusters.filter((c) => {
      if (this.domainFilter !== "all" && (matchingNoteCountByCluster.get(c.id) ?? 0) === 0) {
        return false;
      }
      return (
        this.showArchivedInGraph ||
        this.graphMode === "task" ||
        Boolean(this.searchQuery) ||
        (activeNoteCountByCluster.get(c.id) ?? 0) > 0
      );
    });

    const workFolders = this.plugin.data.settings.workFolders ?? ["ZWP", "precise"];
    const brainFolder = this.plugin.data.settings.brainFolder || "_brain";
    const attFolder = this.plugin.getEffectiveAttachmentsFolder();
    const attDomains = attFolder ? this.getAttachmentDomainMap() : undefined;
    const isPathPersonalStyled = (p: string): boolean => {
      if (attFolder && isAttachmentPath(p, attFolder)) {
        return attDomains?.get(p) === "personal";
      }
      return isPersonalNotePath(p, workFolders, brainFolder);
    };
    const totalC = Math.max(1, visibleClusters.length);
    visibleClusters.forEach((c, idx) => {
      const isClusterArchived =
        this.plugin.isProjectArchived(c.name) || (activeNoteCountByCluster.get(c.id) ?? 0) === 0;
      const openCount = openTasksByCluster.get(c.id) ?? 0;

      const domainPaths = c.notePaths.filter((p) => this.matchesDomainPath(p));
      let personalNoteCount = 0;
      for (const p of domainPaths) {
        if (isPathPersonalStyled(p)) {
          personalNoteCount++;
        }
      }
      const isClusterPersonal =
        domainPaths.length > 0 && personalNoteCount >= Math.ceil(domainPaths.length * 0.5);

      const focusScore = isClusterArchived
        ? 0.05
        : Math.min(1, c.prominence + (openCount > 0 ? 0.14 : 0));
      const color = focusTemperatureColor(focusScore, isClusterArchived, isClusterPersonal);
      clusterColorById.set(c.id, color);

      const phi = Math.acos(1 - (2 * (idx + 0.5)) / totalC);
      const theta = Math.PI * (1 + Math.sqrt(5)) * idx;
      const spread = this.graphMode === "overview" ? 260 : totalC <= 4 ? 250 : 360;
      const depthBias = isClusterArchived
        ? -200
        : c.tier === "urgent"
          ? 95
          : c.tier === "active"
            ? 25
            : -110;

      const anchor: Vec3 = {
        x: Math.sin(phi) * Math.cos(theta) * spread,
        y: Math.sin(phi) * Math.sin(theta) * (spread * 0.68),
        z: Math.cos(phi) * (spread * 0.55) + depthBias,
      };
      clusterAnchorById.set(c.id, anchor);

      const shownNoteCount = this.showArchivedInGraph
        ? domainPaths.length
        : activeNoteCountByCluster.get(c.id) ?? domainPaths.length;

      this.simClusters.push({
        id: c.id,
        name: c.name,
        summary: c.summary,
        color,
        prominence: focusScore,
        tier: isClusterArchived ? "dormant" : c.tier,
        archived: isClusterArchived,
        personal: isClusterPersonal,
        anchor,
        noteCount: shownNoteCount,
        openTaskCount: openCount,
      });
    });

    // MODE A: TASK SUBGRAPH (Focused ego-graph around one concrete task)
    if (this.graphMode === "task" && this.focusedTaskRef) {
      const sourceNote = notesByPath.get(this.focusedTaskRef.path);
      const task = sourceNote?.tasks[this.focusedTaskRef.taskIndex];
      if (sourceNote && task) {
        const sub = buildTaskSubgraph(sourceNote.path, task, notesByPath, edges);
        const srcCid = noteToClusterId.get(sourceNote.path) ?? "unassigned";
        const taskId = `task:${sourceNote.path}#${this.focusedTaskRef.taskIndex}`;
        const taskEff = computeTaskEffectivePriority(task, nowMs);

        // Center: the concrete task
        this.simNodes.push({
          id: taskId,
          kind: "task",
          path: sourceNote.path,
          taskIndex: this.focusedTaskRef.taskIndex,
          title: task.text,
          summary: `Aufgabe aus ${sourceNote.title}`,
          clusterId: srcCid,
          clusterColor: task.done
            ? focusTemperatureColor(0.2, true)
            : focusTemperatureColor(Math.max(0.72, taskEff.score / 100), false),
          prominence: 1,
          tier: "urgent",
          dueDate: task.dueDate,
          done: task.done,
          tags: task.tags ?? [],
          project: task.project ?? null,
          pos: { x: 0, y: 0, z: 25 },
          vel: { x: 0, y: 0, z: 0 },
          radius: 11,
        });

        // Source note right next to the task
        const srcNodeId = `note:${sourceNote.path}`;
        this.simNodes.push({
          id: srcNodeId,
          kind: "note",
          path: sourceNote.path,
          title: sourceNote.title,
          summary: sourceNote.summary,
          clusterId: srcCid,
          clusterColor: focusTemperatureColor(0.8, false),
          prominence: 0.9,
          tier: "active",
          openTaskCount: sourceNote.tasks.filter((t) => !t.done).length,
          pos: { x: 0, y: -95, z: 10 },
          vel: { x: 0, y: 0, z: 0 },
          radius: 8.2,
        });
        this.simEdges.push({
          fromId: taskId,
          toId: srcNodeId,
          type: "task",
          weight: 1.0,
          reason: "Quell-Notiz",
        });

        // Inner ring: direct links, saved associations, shared #tags/keywords
        const innerCount = Math.max(1, sub.innerRing.length);
        sub.innerRing.forEach((item, idx) => {
          const n = notesByPath.get(item.path);
          if (!n) return;
          const angle = (idx / innerCount) * Math.PI * 2 + 0.4;
          const cid = noteToClusterId.get(n.path) ?? "unassigned";
          const role = this.plugin.getNoteRole(n.path);
          const nid = `note:${n.path}`;
          this.simNodes.push({
            id: nid,
            kind: "note",
            path: n.path,
            title: n.title,
            summary: n.summary,
            clusterId: cid,
            clusterColor: focusTemperatureColor(
              role === "reference" ? 0.42 : 0.62,
              role === "archived"
            ),
            prominence: 0.72,
            tier: "active",
            archived: role === "archived",
            reference: role === "reference",
            openTaskCount: n.tasks.filter((t) => !t.done).length,
            pos: {
              x: Math.cos(angle) * 145,
              y: Math.sin(angle) * 110,
              z: (idx % 2 === 0 ? 1 : -1) * 30,
            },
            vel: { x: 0, y: 0, z: 0 },
            radius: 6.8,
          });
          this.simEdges.push({
            fromId: taskId,
            toId: nid,
            type: item.isManual ? "manual" : "auto",
            weight: item.isManual ? 1.0 : 0.75,
            reason: item.reason,
          });
        });

        // Outer ring: cross-cluster secondary associations
        const outerCount = Math.max(1, sub.outerRing.length);
        sub.outerRing.forEach((item, idx) => {
          const n = notesByPath.get(item.path);
          if (!n) return;
          const angle = (idx / outerCount) * Math.PI * 2 + 0.9;
          const cid = noteToClusterId.get(n.path) ?? "unassigned";
          const role = this.plugin.getNoteRole(n.path);
          const nid = `note:${n.path}`;
          this.simNodes.push({
            id: nid,
            kind: "note",
            path: n.path,
            title: n.title,
            summary: n.summary,
            clusterId: cid,
            clusterColor: focusTemperatureColor(0.24, role === "archived"),
            prominence: 0.3,
            tier: "dormant",
            archived: role === "archived",
            reference: role === "reference",
            openTaskCount: n.tasks.filter((t) => !t.done).length,
            pos: {
              x: Math.cos(angle) * 245,
              y: Math.sin(angle) * 180,
              z: -65 + (idx % 3) * 20,
            },
            vel: { x: 0, y: 0, z: 0 },
            radius: 5.0,
          });
        });

        // Add edges among all visible notes in this task subgraph
        const visSet = new Set(this.simNodes.filter((n) => n.kind === "note").map((n) => n.path));
        for (const e of edges) {
          if (visSet.has(e.from) && visSet.has(e.to)) {
            this.simEdges.push({
              fromId: `note:${e.from}`,
              toId: `note:${e.to}`,
              type: e.type,
              weight: e.weight,
              reason: e.reason,
            });
          }
        }

        this.simTicks = 60;
        if (this.statusLabelEl) {
          const shortTask = task.text.length > 28 ? `${task.text.slice(0, 27)}…` : task.text;
          this.statusLabelEl.setText(
            `Teil-Graph: ${shortTask} · ${visSet.size} verknüpfte Notizen`
          );
        }
        this.renderInspector();
        return;
      }
    }

    // MODE A2: TOPIC / PROJECT-START SUBGRAPH ("Was weiß ich schon zu …?")
    if (this.graphMode === "topic" && this.focusedTopic) {
      const archivedSet = new Set(this.plugin.data.archivedPaths ?? []);
      const refSet = new Set(this.plugin.data.referencePaths ?? []);
      const res = buildTopicSubgraph(
        this.focusedTopic.query,
        this.focusedTopic.embedding,
        notesByPath,
        archivedSet,
        refSet
      );

      const centerId = "topic:center";
      this.simNodes.push({
        id: centerId,
        kind: "cluster",
        path: "",
        title: this.focusedTopic.query,
        subtitle: `${res.innerRing.length + res.outerRing.length} passende Bausteine`,
        summary: "Themen-Einstieg: eigene Notizen innen, Referenz & Archiv im äußeren Ring.",
        clusterId: "topic",
        clusterColor: focusTemperatureColor(1.0, false),
        prominence: 1,
        tier: "urgent",
        pos: { x: 0, y: 0, z: 30 },
        vel: { x: 0, y: 0, z: 0 },
        radius: 14,
      });

      const placeRing = (
        items: Array<{ path: string; reason: string; score: number }>,
        ringRadius: number,
        zBias: number,
        isOuter: boolean
      ) => {
        const count = Math.max(1, items.length);
        items.forEach((item, idx) => {
          const n = notesByPath.get(item.path);
          if (!n) return;
          const angle = (idx / count) * Math.PI * 2 + (isOuter ? 0.65 : 0.2);
          const cid = noteToClusterId.get(n.path) ?? "unassigned";
          const role = this.plugin.getNoteRole(n.path);
          const nid = `note:${n.path}`;
          const focusScore = isOuter ? 0.3 : Math.min(0.85, 0.55 + item.score * 0.3);
          this.simNodes.push({
            id: nid,
            kind: "note",
            path: n.path,
            title: n.title,
            summary: n.summary,
            clusterId: cid,
            clusterColor: focusTemperatureColor(focusScore, role === "archived"),
            prominence: focusScore,
            tier: isOuter ? "dormant" : "active",
            archived: role === "archived",
            reference: role === "reference",
            openTaskCount: n.tasks.filter((t) => !t.done).length,
            pos: {
              x: Math.cos(angle) * ringRadius,
              y: Math.sin(angle) * (ringRadius * 0.74),
              z: zBias + (idx % 2 === 0 ? 18 : -18),
            },
            vel: { x: 0, y: 0, z: 0 },
            radius: isOuter ? 5.2 : 7.0,
          });
          this.simEdges.push({
            fromId: centerId,
            toId: nid,
            type: isOuter ? "auto" : "manual",
            weight: item.score,
            reason: item.reason,
          });
        });
      };

      placeRing(res.innerRing, 145, 5, false);
      placeRing(res.outerRing, 245, -55, true);

      const visSet = new Set(this.simNodes.filter((n) => n.kind === "note").map((n) => n.path));
      for (const e of edges) {
        if (visSet.has(e.from) && visSet.has(e.to)) {
          this.simEdges.push({
            fromId: `note:${e.from}`,
            toId: `note:${e.to}`,
            type: e.type,
            weight: e.weight,
            reason: e.reason,
          });
        }
      }

      this.simTicks = 50;
      if (this.statusLabelEl) {
        const shortQ =
          this.focusedTopic.query.length > 26
            ? `${this.focusedTopic.query.slice(0, 25)}…`
            : this.focusedTopic.query;
        this.statusLabelEl.setText(`Thema: ${shortQ} · ${visSet.size} Treffer`);
      }
      this.renderInspector();
      return;
    }

    // MODE B: OVERVIEW (Macro constellation of Cluster spheres)
    if (this.graphMode === "overview") {
      for (const sc of this.simClusters) {
        const radius = sc.archived
          ? Math.min(18, 9 + Math.sqrt(sc.noteCount) * 2.2)
          : Math.min(26, 12 + Math.sqrt(sc.noteCount) * 3.2);
        this.simNodes.push({
          id: `cluster:${sc.id}`,
          kind: "cluster",
          path: "",
          title: sc.name,
          subtitle: sc.archived
            ? `Archiv · ${sc.noteCount} Notizen`
            : `${sc.noteCount} Notizen${sc.openTaskCount ? ` · ${sc.openTaskCount} Aufgaben` : ""}`,
          summary: sc.summary,
          clusterId: sc.id,
          clusterColor: sc.color,
          prominence: sc.prominence,
          tier: sc.tier,
          archived: sc.archived,
          personal: sc.personal,
          openTaskCount: sc.openTaskCount,
          pos: { ...sc.anchor },
          vel: { x: 0, y: 0, z: 0 },
          radius,
        });
      }

      const interMap = new Map<string, { a: string; b: string; count: number; weight: number }>();
      for (const e of edges) {
        const ca = noteToClusterId.get(e.from);
        const cb = noteToClusterId.get(e.to);
        if (!ca || !cb || ca === cb) continue;
        const key = ca < cb ? `${ca}|${cb}` : `${cb}|${ca}`;
        const cur = interMap.get(key) ?? { a: ca, b: cb, count: 0, weight: 0 };
        cur.count++;
        cur.weight += e.weight;
        interMap.set(key, cur);
      }

      for (const item of interMap.values()) {
        this.simEdges.push({
          fromId: `cluster:${item.a}`,
          toId: `cluster:${item.b}`,
          type: "cluster",
          weight: item.weight,
          reason: `${item.count} Verbindungen zwischen Themen`,
        });
      }

      this.simTicks = 40;
      if (this.statusLabelEl) {
        this.statusLabelEl.setText(
          `Überblick · ${this.simClusters.length} Cluster · ${notesByPath.size} Notizen · ${totalOpenTasks} Aufgaben`
        );
      }
      this.renderInspector();
      return;
    }

    // MODE C (focused single cluster) or MODE D (full network)
    const activeCluster =
      this.graphMode === "cluster"
        ? this.simClusters.find((c) => c.id === this.focusedClusterId) ?? null
        : null;

    const visibleNotePaths = new Set<string>();
    const notesToShow: IndexedNote[] = [];

    if (activeCluster) {
      for (const note of notesByPath.values()) {
        if (noteToClusterId.get(note.path) === activeCluster.id) {
          if (!this.matchesDomainPath(note.path)) continue;
          notesToShow.push(note);
          visibleNotePaths.add(note.path);
        }
      }
      let bridgeCount = 0;
      for (const e of edges) {
        if (bridgeCount >= 6) break;
        const aIn = visibleNotePaths.has(e.from);
        const bIn = visibleNotePaths.has(e.to);
        if (aIn && !bIn) {
          const other = notesByPath.get(e.to);
          if (other && this.matchesDomainPath(other.path)) {
            notesToShow.push(other);
            visibleNotePaths.add(other.path);
            bridgeCount++;
          }
        } else if (bIn && !aIn) {
          const other = notesByPath.get(e.from);
          if (other && this.matchesDomainPath(other.path)) {
            notesToShow.push(other);
            visibleNotePaths.add(other.path);
            bridgeCount++;
          }
        }
      }
    } else {
      for (const note of notesByPath.values()) {
        if (!this.matchesDomainPath(note.path)) continue;
        notesToShow.push(note);
        visibleNotePaths.add(note.path);
      }
    }

    const degreeByPath = new Map<string, number>();
    for (const e of edges) {
      degreeByPath.set(e.from, (degreeByPath.get(e.from) ?? 0) + 1);
      degreeByPath.set(e.to, (degreeByPath.get(e.to) ?? 0) + 1);
    }

    notesToShow.forEach((note, idx) => {
      const archivedPathsSet = new Set(this.plugin.data.archivedPaths ?? []);
      const refPathsSet = new Set(this.plugin.data.referencePaths ?? []);
      const prom = computeNoteProminence(note, nowMs, archivedPathsSet, refPathsSet);
      const cid = noteToClusterId.get(note.path) ?? "unassigned";
      const clusterObj = this.simClusters.find((c) => c.id === cid);
      const isNoteArch = this.plugin.isNoteArchived(note.path) || Boolean(clusterObj?.archived);
      const isNoteRef = !isNoteArch && this.plugin.isNoteReference(note.path);
      if (isNoteArch && !this.showArchivedInGraph && !this.searchQuery) return;

      const openTaskEntries =
        isNoteArch || isNoteRef
          ? []
          : note.tasks
              .map((task, tIdx) => ({ task, tIdx }))
              .filter((e) => !e.task.done);

      const isBridge = activeCluster !== null && cid !== activeCluster.id;
      const isPersonalNote = isPathPersonalStyled(note.path);
      const noteFocusScore = isNoteArch
        ? 0.05
        : isNoteRef
          ? Math.min(0.32, prom.score)
          : isBridge
            ? Math.min(0.38, prom.score)
            : prom.score;
      const color = focusTemperatureColor(noteFocusScore, isNoteArch, isPersonalNote);

      // Concise Top-Tag label for medium/far zoom in Gesamtnetz (avoids "only balloons")
      const topTags = (note.tags ?? []).slice(0, 2).map((t) => `#${t}`);
      const shortTagLabel =
        topTags.length > 0
          ? topTags.join(" ")
          : note.entities.length > 0
            ? note.entities[0].slice(0, 16)
            : note.title.split(/\s+/).slice(0, 2).join(" ").slice(0, 16);

      let pos: Vec3;
      if (activeCluster) {
        const angle = (idx / Math.max(1, notesToShow.length)) * Math.PI * 2;
        const ring = isBridge ? 220 : isNoteRef ? 155 : 105;
        pos = {
          x: Math.cos(angle) * ring + (hashSeed(note.path + "x") - 0.5) * 40,
          y: Math.sin(angle) * (ring * 0.72) + (hashSeed(note.path + "y") - 0.5) * 40,
          z:
            (hashSeed(note.path + "z") - 0.5) * 100 +
            (isBridge || isNoteArch ? -95 : isNoteRef ? -45 : 15),
        };
      } else {
        const anchor = clusterAnchorById.get(cid) ?? { x: 0, y: 0, z: 0 };
        pos = {
          x: anchor.x + (hashSeed(note.path + "x") - 0.5) * 110,
          y: anchor.y + (hashSeed(note.path + "y") - 0.5) * 110,
          z:
            anchor.z +
            (hashSeed(note.path + "z") - 0.5) * 110 +
            (isNoteArch ? -90 : isNoteRef ? -40 : 12),
        };
      }

      const deg = degreeByPath.get(note.path) ?? 0;
      const degreeBoost = isNoteArch ? 0 : Math.min(6.5, Math.sqrt(deg) * 1.45);
      const baseRadius = isNoteArch
        ? 3.8
        : isNoteRef
          ? 5.0
          : isBridge
            ? 4.6
            : prom.tier === "urgent"
              ? 7.8
              : prom.tier === "active"
                ? 6.4
                : 5.0;
      const radius = baseRadius + degreeBoost;

      this.simNodes.push({
        id: `note:${note.path}`,
        kind: "note",
        path: note.path,
        title: note.title,
        shortTagLabel,
        summary: note.summary,
        clusterId: cid,
        clusterColor: color,
        prominence: noteFocusScore,
        tier: isBridge || isNoteArch || isNoteRef ? "dormant" : prom.tier,
        archived: isNoteArch,
        reference: isNoteRef,
        personal: isPersonalNote,
        openTaskCount: openTaskEntries.length,
        pos,
        vel: { x: 0, y: 0, z: 0 },
        radius,
      });

      if (this.showTasksInGraph && !isBridge) {
        for (const { task, tIdx } of openTaskEntries) {
          const taskId = `task:${note.path}#${tIdx}`;
          const eff = computeTaskEffectivePriority(task, nowMs);
          const norm = Math.max(0, Math.min(1, eff.score / 100));
          const taskUrgent =
            eff.level === "critical" || (prom.nearestDueDays !== null && prom.nearestDueDays <= 3);
          const taskColor = isPersonalNote
            ? rgbToHex(mixRgb([245, 158, 45], [251, 82, 118], norm))
            : rgbToHex(mixRgb([196, 62, 166], [255, 42, 146], norm));
          const taskRadius = 5.5 + norm * 8.5; // 5.5..14.0 scaled directly by calculated dynamic priority
          this.simNodes.push({
            id: taskId,
            kind: "task",
            path: note.path,
            taskIndex: tIdx,
            title: task.text,
            summary: `Prio ${eff.score} · Aus ${note.title}`,
            clusterId: cid,
            clusterColor: taskColor,
            prominence: Math.max(0.75, norm),
            tier: taskUrgent ? "urgent" : "active",
            personal: isPersonalNote,
            dueDate: task.dueDate,
            done: task.done,
            tags: task.tags ?? [],
            project: task.project ?? null,
            pos: {
              x: pos.x + (hashSeed(taskId + "x") - 0.5) * 62,
              y: pos.y + (hashSeed(taskId + "y") - 0.5) * 62,
              z: pos.z + 32 + norm * 24,
            },
            vel: { x: 0, y: 0, z: 0 },
            radius: taskRadius,
          });

          this.simEdges.push({
            fromId: `note:${note.path}`,
            toId: taskId,
            type: "task",
            weight: 0.85,
            reason: "Aufgabe",
          });
        }
      }
    });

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
      if (activeCluster) {
        this.statusLabelEl.setText(
          `${activeCluster.name} · ${activeCluster.noteCount} Notizen · ${activeCluster.openTaskCount} Aufgaben`
        );
      } else {
        this.statusLabelEl.setText(
          `Gesamtnetz · ${visibleNotePaths.size} Notizen · ${this.simClusters.length} Cluster`
        );
      }
    }
    this.renderInspector();
  }

  private renderFocusPanel(): void {
    const panel = this.focusPanelEl;
    if (!panel) return;
    const prevScroll = panel.scrollTop;
    panel.empty();

    const header = panel.createDiv({ cls: "brain2-focus-header" });
    header.createDiv({ cls: "brain2-focus-title", text: "Aktuelle Aufgaben" });

    const clusterNameByPath = new Map<string, string>();
    for (const c of this.plugin.data.clusters) {
      for (const p of c.notePaths) clusterNameByPath.set(p, c.name);
    }

    const nowMs = Date.now();
    const openTasks: Array<{
      notePath: string;
      noteTitle: string;
      taskIndex: number;
      text: string;
      dueDate: string | null;
      project: string;
      mtime: number;
      effScore: number;
      effLevel: "critical" | "high" | "medium" | "low";
      basePriority: TaskPriority;
    }> = [];

    for (const note of Object.values(this.plugin.data.notes)) {
      if (!this.matchesDomainPath(note.path)) continue;
      if (this.plugin.isNoteArchived(note.path) || this.plugin.isNoteReference(note.path)) continue;
      const clusterName = clusterNameByPath.get(note.path) ?? "Allgemein";
      if (this.plugin.isProjectArchived(clusterName)) continue;
      note.tasks.forEach((t, idx) => {
        if (t.done || t.waiting || t.assignee) return;
        const proj = t.project || clusterName;
        if (this.plugin.isProjectArchived(proj)) return;
        const eff = computeTaskEffectivePriority(t, nowMs);
        openTasks.push({
          notePath: note.path,
          noteTitle: note.title,
          taskIndex: idx,
          text: t.text,
          dueDate: t.dueDate,
          project: proj,
          mtime: note.mtime,
          effScore: eff.score,
          effLevel: eff.level,
          basePriority: eff.basePriority,
        });
      });
    }

    openTasks.sort((a, b) => {
      if (b.effScore !== a.effScore) return b.effScore - a.effScore;
      return b.mtime - a.mtime;
    });

    const headRight = header.createDiv({ cls: "brain2-focus-header-right" });
    headRight.createSpan({ cls: "brain2-focus-count", text: `${openTasks.length} offen` });
    if (this.isCompactViewport()) {
      const closeBtn = headRight.createEl("button", { cls: "brain2-close-btn", text: "×" });
      closeBtn.addEventListener("click", () => this.setFocusPanelOpen(false));
    }

    if (openTasks.length === 0) {
      panel.createDiv({
        cls: "brain2-focus-empty",
        text: "Keine offenen Aufgaben. Klicke auf einen Cluster im 3D-Graph.",
      });
      return;
    }

    const list = panel.createDiv({ cls: "brain2-focus-list" });
    for (const t of openTasks.slice(0, 20)) {
      const isFocused =
        this.graphMode === "task" &&
        this.focusedTaskRef?.path === t.notePath &&
        this.focusedTaskRef?.taskIndex === t.taskIndex;

      const item = list.createDiv({
        cls: `brain2-focus-item ${isFocused ? "is-active" : ""}`,
      });

      const cb = item.createEl("input", { type: "checkbox", cls: "brain2-task-cb" });
      cb.checked = false;
      cb.addEventListener("click", (e) => e.stopPropagation());
      cb.addEventListener("change", async () => {
        await this.plugin.toggleTask(t.notePath, t.taskIndex);
      });

      const body = item.createDiv({ cls: "brain2-focus-item-body" });
      body.createDiv({ cls: "brain2-focus-item-text", text: t.text });
      body.createDiv({
        cls: `brain2-focus-item-meta ${t.effLevel === "critical" ? "is-critical" : ""}`,
        text: `Prio ${t.effScore} · ${t.project}${t.dueDate ? ` · 📅 ${t.dueDate}` : ""}`,
      });

      item.addEventListener("click", () => {
        if (this.isCompactViewport()) {
          this.setFocusPanelOpen(false);
        }
        this.enterTaskSubgraph(t.notePath, t.taskIndex);
      });
    }

    panel.scrollTop = prevScroll;
  }

  private stepPhysics(): void {
    if (this.simTicks <= 0 || this.simNodes.length === 0) return;
    this.simTicks--;

    const anchorByCluster = new Map(this.simClusters.map((c) => [c.id, c.anchor]));
    const nodeById = new Map(this.simNodes.map((n) => [n.id, n]));

    if (this.graphMode === "task" || this.graphMode === "topic") {
      // Keep the focused task/topic pinned near the center; gently separate surrounding context notes
      for (let i = 0; i < this.simNodes.length; i++) {
        const a = this.simNodes[i];
        const isCenter = a.kind === "task" || a.id === "topic:center";
        if (isCenter) {
          a.pos.x *= 0.85;
          a.pos.y *= 0.85;
          a.pos.z = 25;
          continue;
        }
        for (let j = i + 1; j < this.simNodes.length; j++) {
          const b = this.simNodes[j];
          const dx = a.pos.x - b.pos.x;
          const dy = a.pos.y - b.pos.y;
          const dz = a.pos.z - b.pos.z;
          const distSq = dx * dx + dy * dy + dz * dz + 40;
          const force = 1600 / distSq;
          const inv = 1 / Math.sqrt(distSq);
          a.vel.x += dx * inv * force;
          a.vel.y += dy * inv * force;
          a.vel.z += dz * inv * force;
          if (b.kind !== "task" && b.id !== "topic:center") {
            b.vel.x -= dx * inv * force;
            b.vel.y -= dy * inv * force;
            b.vel.z -= dz * inv * force;
          }
        }
      }
    } else if (this.graphMode === "overview") {
      for (let i = 0; i < this.simNodes.length; i++) {
        const a = this.simNodes[i];
        a.vel.x += -a.pos.x * 0.004;
        a.vel.y += -a.pos.y * 0.004;
        a.vel.z += -a.pos.z * 0.004;
        for (let j = i + 1; j < this.simNodes.length; j++) {
          const b = this.simNodes[j];
          const dx = a.pos.x - b.pos.x;
          const dy = a.pos.y - b.pos.y;
          const dz = a.pos.z - b.pos.z;
          const distSq = dx * dx + dy * dy + dz * dz + 40;
          const force = 5200 / distSq;
          const inv = 1 / Math.sqrt(distSq);
          a.vel.x += dx * inv * force;
          a.vel.y += dy * inv * force;
          a.vel.z += dz * inv * force;
          b.vel.x -= dx * inv * force;
          b.vel.y -= dy * inv * force;
          b.vel.z -= dz * inv * force;
        }
      }
    } else {
      const focusedMode = this.graphMode === "cluster";
      for (const n of this.simNodes) {
        const anchor = focusedMode
          ? { x: 0, y: 0, z: 0 }
          : anchorByCluster.get(n.clusterId) ?? { x: 0, y: 0, z: 0 };
        const pull = focusedMode ? 0.012 : 0.018;
        n.vel.x += (anchor.x - n.pos.x) * pull;
        n.vel.y += (anchor.y - n.pos.y) * pull;
        n.vel.z += (anchor.z - n.pos.z) * pull;
      }

      for (let i = 0; i < this.simNodes.length; i++) {
        const a = this.simNodes[i];
        for (let j = i + 1; j < this.simNodes.length; j++) {
          const b = this.simNodes[j];
          const dx = a.pos.x - b.pos.x;
          const dy = a.pos.y - b.pos.y;
          const dz = a.pos.z - b.pos.z;
          const distSq = dx * dx + dy * dy + dz * dz + 28;
          const repulse = a.clusterId === b.clusterId ? 1500 : 2800;
          const force = repulse / distSq;
          const inv = 1 / Math.sqrt(distSq);
          a.vel.x += dx * inv * force;
          a.vel.y += dy * inv * force;
          a.vel.z += dz * inv * force;
          b.vel.x -= dx * inv * force;
          b.vel.y -= dy * inv * force;
          b.vel.z -= dz * inv * force;
        }
      }

      for (const e of this.simEdges) {
        const a = nodeById.get(e.fromId);
        const b = nodeById.get(e.toId);
        if (!a || !b) continue;
        const dx = b.pos.x - a.pos.x;
        const dy = b.pos.y - a.pos.y;
        const dz = b.pos.z - a.pos.z;
        const dist = Math.sqrt(dx * dx + dy * dy + dz * dz) || 1;
        const desired = e.type === "task" ? 40 : e.type === "manual" ? 90 : 130;
        const k = (dist - desired) * (e.type === "manual" ? 0.01 : 0.005);
        a.vel.x += (dx / dist) * k;
        a.vel.y += (dy / dist) * k;
        a.vel.z += (dz / dist) * k;
        b.vel.x -= (dx / dist) * k;
        b.vel.y -= (dy / dist) * k;
        b.vel.z -= (dz / dist) * k;
      }
    }

    for (const n of this.simNodes) {
      if (this.graphMode === "task" && n.kind === "task") continue;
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
      if (this.activeTab === "graph") {
        const lerp = 0.14;
        this.camTarget.x += (this.goalTarget.x - this.camTarget.x) * lerp;
        this.camTarget.y += (this.goalTarget.y - this.camTarget.y) * lerp;
        this.camTarget.z += (this.goalTarget.z - this.camTarget.z) * lerp;
        this.distance += (this.goalDistance - this.distance) * lerp;

        this.stepPhysics();
        this.draw();
      }
      this.animFrame = requestAnimationFrame(tick);
    };
    this.animFrame = requestAnimationFrame(tick);
  }

  private draw(): void {
    const canvas = this.canvasEl;
    const ctx = this.ctx;
    if (!canvas || !ctx) return;

    const dpr = Math.min(window.devicePixelRatio || 1, 3);
    if (this.graphStageEl) {
      const rect = this.graphStageEl.getBoundingClientRect();
      if (rect.width > 0 && rect.height > 0) {
        const expectedW = Math.max(1, Math.round(rect.width * dpr));
        const expectedH = Math.max(1, Math.round(rect.height * dpr));
        if (Math.abs(canvas.width - expectedW) > 1 || Math.abs(canvas.height - expectedH) > 1) {
          canvas.width = expectedW;
          canvas.height = expectedH;
        }
      }
    }
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);

    const width = canvas.width / dpr;
    const height = canvas.height / dpr;
    const cx = width / 2;
    const cy = height / 2;
    const fov = 580;

    const textColor = "#eef2ff";
    const mutedColor = "#8e99b8";

    const bgGrad = ctx.createRadialGradient(
      cx,
      cy * 0.92,
      Math.min(width, height) * 0.06,
      cx,
      cy,
      Math.max(width, height) * 0.78
    );
    bgGrad.addColorStop(0, "#15192e");
    bgGrad.addColorStop(0.55, "#0e1120");
    bgGrad.addColorStop(1, "#090b14");
    ctx.fillStyle = bgGrad;
    ctx.fillRect(0, 0, width, height);

    if (this.simNodes.length === 0) {
      ctx.fillStyle = mutedColor;
      ctx.font = "14px sans-serif";
      ctx.textAlign = "center";
      ctx.fillText(
        "Noch keine Einträge — klicke oben rechts auf „Neu aufbauen“.",
        cx,
        cy
      );
      return;
    }

    const project = (p: Vec3) => {
      const rel: Vec3 = {
        x: p.x - this.camTarget.x,
        y: p.y - this.camTarget.y,
        z: p.z - this.camTarget.z,
      };
      const r = rotatePoint(rel, this.yaw, this.pitch);
      const z = r.z + this.distance;
      const scale = fov / Math.max(40, z);
      return {
        sx: cx + r.x * scale,
        sy: cy + r.y * scale,
        scale,
        depth: z,
      };
    };

    const depthAlpha = (depth: number): number => {
      const near = Math.max(40, this.distance - 240);
      const far = this.distance + 340;
      const t = Math.max(0, Math.min(1, (depth - near) / Math.max(1, far - near)));
      return 1 - t * 0.82;
    };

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
      if (p.depth <= 25) continue;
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

    const isDarkTheme = true;
    const coreBg = "rgba(13, 16, 29, 0.88)";

    const activeFocusId = this.hoveredId ?? this.selectedId;
    for (const e of this.simEdges) {
      const a = projById.get(e.fromId);
      const b = projById.get(e.toId);
      if (!a || !b) continue;

      const isHighlighted =
        activeFocusId !== null && (e.fromId === activeFocusId || e.toId === activeFocusId);
      const avgFade = depthAlpha((a.depth + b.depth) / 2);

      const dx = b.sx - a.sx;
      const dy = b.sy - a.sy;
      const len = Math.hypot(dx, dy) || 1;
      const ux = dx / len;
      const uy = dy / len;
      const padA = len > a.sr + b.sr + 6 ? a.sr + 2 : 0;
      const padB = len > a.sr + b.sr + 6 ? b.sr + 2 : 0;
      const x1 = a.sx + ux * padA;
      const y1 = a.sy + uy * padA;
      const x2 = b.sx - ux * padB;
      const y2 = b.sy - uy * padB;

      ctx.save();
      ctx.beginPath();
      ctx.moveTo(x1, y1);
      ctx.lineTo(x2, y2);

      const highlightColor =
        activeFocusId === e.fromId ? a.node.clusterColor : b.node.clusterColor;

      if (e.type === "cluster") {
        ctx.strokeStyle = isHighlighted ? highlightColor : mutedColor;
        ctx.globalAlpha = isHighlighted ? 0.62 : 0.16 * avgFade;
        ctx.lineWidth = isHighlighted ? 0.9 : Math.min(0.95, 0.45 + e.weight * 0.05);
      } else if (e.type === "manual") {
        ctx.strokeStyle = isHighlighted ? highlightColor : mutedColor;
        ctx.globalAlpha = isHighlighted ? 0.78 : 0.26 * avgFade;
        ctx.lineWidth = isHighlighted ? 0.95 : 0.55;
      } else if (e.type === "task") {
        ctx.strokeStyle = b.node.clusterColor;
        ctx.globalAlpha = isHighlighted ? 0.75 : 0.26 * avgFade;
        ctx.lineWidth = isHighlighted ? 0.85 : 0.55;
      } else {
        ctx.setLineDash([2, 4]);
        ctx.strokeStyle = isHighlighted ? highlightColor : mutedColor;
        ctx.globalAlpha = isHighlighted ? 0.56 : 0.14 * avgFade;
        ctx.lineWidth = isHighlighted ? 0.75 : 0.45;
      }
      ctx.stroke();

      // Subtle luminous constellation junction dot on key inter-cluster & manual links
      if ((e.type === "cluster" || e.type === "manual") && len > 48 && avgFade > 0.35) {
        ctx.setLineDash([]);
        const mx = (x1 + x2) * 0.5;
        const my = (y1 + y2) * 0.5;
        ctx.fillStyle = isHighlighted ? highlightColor : mutedColor;
        ctx.globalAlpha = isHighlighted ? 0.82 : 0.24 * avgFade;
        ctx.beginPath();
        ctx.arc(mx, my, isHighlighted ? 1.6 : 1.0, 0, Math.PI * 2);
        ctx.fill();
      }
      ctx.restore();
    }

    projectedList.sort((a, b) => b.depth - a.depth);
    this.projectedNodes = projectedList;

    for (const item of projectedList) {
      const { node, sx, sy, sr, depth } = item;
      const dFade = depthAlpha(depth);
      const isFocused = node.id === this.selectedId || node.id === this.hoveredId;
      const isMatch = this.matchesSearch(node);
      const isHighlightedNode = isFocused || Boolean(this.searchQuery && isMatch);
      const baseRgb = hexToRgb(node.clusterColor);

      let alpha = isFocused
        ? 1
        : node.archived
          ? Math.min(0.28, dFade * 0.34)
          : node.tier === "dormant"
            ? dFade * 0.64
            : Math.min(1, dFade * 1.05);
      if (this.searchQuery && !isMatch) alpha = 0.08;
      else if (activeFocusId && !isFocused && !this.searchQuery) alpha *= 0.65;

      ctx.save();
      ctx.globalAlpha = alpha;

      // Luminous self-colored outer glow (intense & refined on highlight, soft otherwise)
      if (
        !node.archived &&
        (isHighlightedNode ||
          node.kind === "cluster" ||
          (this.graphMode === "task" && node.kind === "task") ||
          node.prominence >= 0.78)
      ) {
        const haloInner = sr * (isHighlightedNode ? 0.72 : 0.88);
        const haloOuter = isHighlightedNode
          ? sr * (node.kind === "cluster" ? 2.45 : 2.35)
          : node.kind === "cluster"
            ? sr * 1.75
            : sr * 1.65;
        const aura = ctx.createRadialGradient(sx, sy, haloInner, sx, sy, haloOuter);
        if (isHighlightedNode) {
          const glowCore = mixRgb(baseRgb, [255, 255, 255], 0.16);
          aura.addColorStop(0, rgbaCss(glowCore, isDarkTheme ? 0.56 : 0.42));
          aura.addColorStop(0.45, rgbaCss(baseRgb, isDarkTheme ? 0.26 : 0.18));
          aura.addColorStop(1, rgbaCss(baseRgb, 0));
        } else {
          aura.addColorStop(0, rgbaCss(baseRgb, isDarkTheme ? 0.22 : 0.14));
          aura.addColorStop(1, rgbaCss(baseRgb, 0));
        }
        ctx.fillStyle = aura;
        ctx.beginPath();
        ctx.arc(sx, sy, haloOuter, 0, Math.PI * 2);
        ctx.fill();
      }

      const useOrganic = Boolean(node.personal) && node.kind !== "task" && !node.reference;
      const mesh =
        node.kind === "task"
          ? MESH_TASK
          : node.reference
            ? MESH_REFERENCE
            : useOrganic
              ? MESH_ORGANIC_SPHERE
              : node.kind === "cluster"
                ? MESH_CLUSTER
                : MESH_NOTE;

      const meshScale = node.kind === "cluster" ? node.radius * 1.12 : node.radius * 1.24;
      const localSpinY = hashSeed(node.id) * Math.PI * 2;

      drawPolyhedron3D({
        ctx,
        mesh,
        centerWorld: node.pos,
        radius: meshScale,
        localSpinY,
        yaw: this.yaw,
        pitch: this.pitch,
        camTarget: this.camTarget,
        cx,
        cy,
        fov,
        distance: this.distance,
        baseRgb,
        fillAlpha: node.archived ? 0.42 : node.reference ? 0.72 : 0.94,
        strokeColor: isHighlightedNode
          ? rgbaCss(mixRgb(baseRgb, [255, 255, 255], 0.34), 0.88)
          : rgbaCss(mixRgb(baseRgb, [255, 255, 255], 0.3), node.archived ? 0.28 : 0.52),
        strokeWidth: isHighlightedNode ? 0.75 : node.kind === "cluster" ? 0.55 : 0.48,
        softOrganic: useOrganic,
        glowBoost: isHighlightedNode ? 0.28 : 0,
      });

      // Delicate self-colored rim halo for highlighted organic spheres (no wireframe mesh)
      if (useOrganic && isHighlightedNode) {
        ctx.beginPath();
        ctx.arc(sx, sy, sr * 1.14, 0, Math.PI * 2);
        ctx.strokeStyle = rgbaCss(mixRgb(baseRgb, [255, 255, 255], 0.24), 0.62);
        ctx.lineWidth = 0.85;
        ctx.stroke();
      }

      // Crisp open-task badge dot on medallion/note rim
      if (
        !node.archived &&
        node.kind !== "task" &&
        (node.openTaskCount ?? 0) > 0 &&
        !this.showTasksInGraph
      ) {
        const dotR = Math.max(2.4, Math.min(4.2, sr * 0.24));
        const bx = sx + sr * 0.72;
        const by = sy - sr * 0.72;
        ctx.beginPath();
        ctx.arc(bx, by, dotR + 1.2, 0, Math.PI * 2);
        ctx.fillStyle = coreBg;
        ctx.fill();
        ctx.beginPath();
        ctx.arc(bx, by, dotR, 0, Math.PI * 2);
        ctx.fillStyle = node.tier === "urgent" ? TASK_URGENT_COLOR : TASK_OPEN_COLOR;
        ctx.fill();
      }

      ctx.restore();
    }

    const placedBoxes: Array<{ x1: number; y1: number; x2: number; y2: number }> = [];
    const canPlace = (x: number, y: number, w: number, h: number): boolean => {
      const x1 = x - w / 2 - 6;
      const y1 = y - h - 2;
      const x2 = x + w / 2 + 6;
      const y2 = y + 4;
      for (const b of placedBoxes) {
        if (x1 < b.x2 && x2 > b.x1 && y1 < b.y2 && y2 > b.y1) return false;
      }
      placedBoxes.push({ x1, y1, x2, y2 });
      return true;
    };

    if (activeFocusId) {
      const focused = projById.get(activeFocusId);
      if (focused) {
        ctx.save();
        const padX = 11;
        const padY = 8;
        const maxContentW = Math.max(160, Math.min(340, width - 44));

        // Word-wrap full title across lines (never truncate!)
        ctx.font = "600 12px sans-serif";
        const words = focused.node.title.split(/\s+/).filter(Boolean);
        const titleLines: string[] = [];
        let curLine = "";
        for (const word of words) {
          const test = curLine ? `${curLine} ${word}` : word;
          if (ctx.measureText(test).width <= maxContentW || !curLine) {
            curLine = test;
          } else {
            titleLines.push(curLine);
            curLine = word;
          }
        }
        if (curLine) titleLines.push(curLine);
        if (titleLines.length === 0) titleLines.push(focused.node.title);

        let subMeta = focused.node.subtitle || "";
        if (!subMeta) {
          if (focused.node.kind === "task") {
            const srcNote = this.plugin.data.notes[focused.node.path];
            const srcTask =
              typeof focused.node.taskIndex === "number"
                ? srcNote?.tasks[focused.node.taskIndex]
                : undefined;
            const eff = srcTask ? computeTaskEffectivePriority(srcTask, Date.now()) : null;
            const parts: string[] = ["Aufgabe"];
            if (eff) {
              parts.push(`${formatPriorityLabel(eff.basePriority)} · Prio ${eff.score}`);
            }
            if (focused.node.project) parts.push(focused.node.project);
            if (focused.node.dueDate) parts.push(`📅 ${focused.node.dueDate}`);
            subMeta = parts.join(" · ");
          } else if (focused.node.reference) {
            subMeta = `Referenz${focused.node.shortTagLabel ? ` · ${focused.node.shortTagLabel}` : ""}`;
          } else if (focused.node.archived) {
            subMeta = "Archiv";
          } else {
            subMeta = focused.node.shortTagLabel || "";
          }
        }

        const maxTitleW = titleLines.reduce(
          (acc, line) => Math.max(acc, ctx.measureText(line).width),
          0
        );
        ctx.font = "10.5px sans-serif";
        const subW = subMeta ? ctx.measureText(subMeta).width : 0;

        const lineH = 15;
        const boxW = Math.min(maxContentW, Math.max(maxTitleW, subW)) + padX * 2;
        const boxH = padY * 2 + titleLines.length * lineH + (subMeta ? 15 : 0);
        const clampedX = Math.max(boxW / 2 + 10, Math.min(width - boxW / 2 - 10, focused.sx));
        const boxX = clampedX - boxW / 2;
        const boxY = Math.max(10, focused.sy - focused.sr - boxH - 12);

        // Rounded floating tooltip pill
        const r = 7;
        ctx.beginPath();
        ctx.moveTo(boxX + r, boxY);
        ctx.lineTo(boxX + boxW - r, boxY);
        ctx.quadraticCurveTo(boxX + boxW, boxY, boxX + boxW, boxY + r);
        ctx.lineTo(boxX + boxW, boxY + boxH - r);
        ctx.quadraticCurveTo(boxX + boxW, boxY + boxH, boxX + boxW - r, boxY + boxH);
        ctx.lineTo(boxX + r, boxY + boxH);
        ctx.quadraticCurveTo(boxX, boxY + boxH, boxX, boxY + boxH - r);
        ctx.lineTo(boxX, boxY + r);
        ctx.quadraticCurveTo(boxX, boxY, boxX + r, boxY);
        ctx.closePath();

        ctx.fillStyle = "rgba(10, 12, 22, 0.94)";
        ctx.fill();
        ctx.strokeStyle = rgbaCss(hexToRgb(focused.node.clusterColor), 0.72);
        ctx.lineWidth = 1;
        ctx.stroke();

        ctx.textAlign = "left";
        ctx.font = "600 12px sans-serif";
        ctx.fillStyle = textColor;
        titleLines.forEach((line, idx) => {
          ctx.fillText(line, boxX + padX, boxY + padY + 11 + idx * lineH);
        });

        if (subMeta) {
          ctx.font = "10.5px sans-serif";
          ctx.fillStyle = focused.node.kind === "task" ? "#f472b6" : mutedColor;
          ctx.fillText(subMeta, boxX + padX, boxY + padY + 11 + titleLines.length * lineH + 2);
        }

        placedBoxes.push({ x1: boxX - 4, y1: boxY - 4, x2: boxX + boxW + 4, y2: boxY + boxH + 4 });
        ctx.restore();
      }
    }

    // In Gesamtnetz ("all"), always show Cluster titles clearly above each cluster
    if (this.graphMode === "all") {
      const clusterCenters = this.simClusters
        .map((cluster) => {
          const members = projectedList.filter(
            (p) => p.node.clusterId === cluster.id && p.node.kind === "note"
          );
          if (members.length === 0) return null;
          let avgX = 0;
          let minY = Infinity;
          let avgDepth = 0;
          for (const m of members) {
            avgX += m.sx;
            avgDepth += m.depth;
            if (m.sy - m.sr < minY) minY = m.sy - m.sr;
          }
          return {
            cluster,
            x: avgX / members.length,
            y: minY - 12,
            depth: avgDepth / members.length,
          };
        })
        .filter((c): c is NonNullable<typeof c> => c !== null)
        .sort((a, b) => a.depth - b.depth);

      const uiFont = '-apple-system, BlinkMacSystemFont, "Segoe UI", Inter, Roboto, sans-serif';
      for (const cc of clusterCenters) {
        ctx.save();
        ctx.font = `600 12.5px ${uiFont}`;
        ctx.textAlign = "center";
        const w = ctx.measureText(cc.cluster.name).width;
        const tx = Math.round(cc.x);
        const ty = Math.round(cc.y);
        if (canPlace(tx, ty, w, 15)) {
          const cFade = depthAlpha(cc.depth);
          ctx.globalAlpha = cc.cluster.archived ? cFade * 0.3 : cFade * 0.95;
          ctx.lineJoin = "round";
          ctx.lineWidth = 3;
          ctx.strokeStyle = "rgba(9, 11, 20, 0.85)";
          ctx.strokeText(cc.cluster.name, tx, ty);
          ctx.fillStyle = cc.cluster.color;
          ctx.fillText(cc.cluster.name, tx, ty);
        }
        ctx.restore();
      }
    }

    const uiFont = '-apple-system, BlinkMacSystemFont, "Segoe UI", Inter, Roboto, sans-serif';
    const frontFirst = [...projectedList].reverse();
    for (const item of frontFirst) {
      const { node, sx, sy, sr, depth } = item;
      if (node.id === activeFocusId) continue;

      const isMatch = this.matchesSearch(node);
      if (this.searchQuery && !isMatch) continue;

      const showInOverview = this.graphMode === "overview" && node.kind === "cluster";
      const showInClusterFocus = this.graphMode === "cluster" && node.kind === "note";
      const showInTaskSubgraph = this.graphMode === "task" || this.graphMode === "topic";
      const showInSearch = Boolean(this.searchQuery && isMatch);
      const showInAllMode = this.graphMode === "all" && node.kind === "note" && !node.archived;
      const showLargeTaskDiamond =
        node.kind === "task" &&
        !node.archived &&
        (this.graphMode === "cluster" || this.graphMode === "all") &&
        sr >= 11;

      if (
        !showInOverview &&
        !showInClusterFocus &&
        !showInTaskSubgraph &&
        !showInSearch &&
        !showInAllMode &&
        !showLargeTaskDiamond
      ) {
        continue;
      }

      // In Gesamtnetz at medium/far distance, show concise Top-Tags instead of full titles!
      const useShortTags =
        this.graphMode === "all" &&
        node.kind !== "task" &&
        !this.searchQuery &&
        this.distance >= 380 &&
        Boolean(node.shortTagLabel);
      const rawLabel = useShortTags ? node.shortTagLabel! : node.title;
      const maxLen = showLargeTaskDiamond ? 28 : 30;
      const label = rawLabel.length > maxLen ? `${rawLabel.slice(0, maxLen - 1)}…` : rawLabel;

      ctx.save();
      ctx.font =
        node.kind === "cluster" || (this.graphMode === "task" && node.kind === "task")
          ? `600 13px ${uiFont}`
          : showLargeTaskDiamond
            ? `500 12px ${uiFont}`
            : useShortTags
              ? `11.5px ${uiFont}`
              : `500 12.5px ${uiFont}`;
      ctx.textAlign = "center";
      const w = ctx.measureText(label).width;
      const verticalClearance = node.kind === "task" ? sr * 1.46 + 15 : sr + 15;
      const tx = Math.round(sx);
      const ty = Math.round(sy + verticalClearance);

      if (canPlace(tx, ty, w, 16)) {
        const dFade = depthAlpha(depth);
        const taskSizeFade = showLargeTaskDiamond ? Math.min(1, (sr - 10) / 5) : 1;
        ctx.globalAlpha = node.archived
          ? Math.min(0.28, dFade * 0.32)
          : showLargeTaskDiamond
            ? dFade * 0.94 * taskSizeFade
            : node.tier === "dormant"
              ? dFade * 0.58
              : useShortTags
                ? dFade * 0.82
                : dFade * 0.96;
        ctx.lineJoin = "round";
        ctx.lineWidth = 3;
        ctx.strokeStyle = "rgba(9, 11, 20, 0.86)";
        ctx.strokeText(label, tx, ty);
        ctx.fillStyle =
          node.kind === "cluster"
            ? node.clusterColor
            : showLargeTaskDiamond
              ? "#fce7f3"
              : useShortTags
                ? mutedColor
                : textColor;
        ctx.fillText(label, tx, ty);

        if (node.kind === "cluster" && node.subtitle) {
          ctx.font = `11.5px ${uiFont}`;
          ctx.fillStyle = mutedColor;
          ctx.globalAlpha = node.archived ? dFade * 0.25 : dFade * 0.72;
          ctx.strokeText(node.subtitle, tx, ty + 15);
          ctx.fillText(node.subtitle, tx, ty + 15);
        }
      }
      ctx.restore();
    }
  }

  private hitTest(clientX: number, clientY: number): SimNode | null {
    if (!this.canvasEl) return null;
    const rect = this.canvasEl.getBoundingClientRect();
    const x = clientX - rect.left;
    const y = clientY - rect.top;

    for (let i = this.projectedNodes.length - 1; i >= 0; i--) {
      const p = this.projectedNodes[i];
      const hitR = Math.max(14, p.sr + 6);
      if (Math.hypot(p.sx - x, p.sy - y) <= hitR) {
        return p.node;
      }
    }
    return null;
  }

  private panByScreenDelta(dx: number, dy: number): void {
    const factor = this.distance / 580;
    const cosY = Math.cos(this.yaw);
    const sinY = Math.sin(this.yaw);
    const cosP = Math.cos(this.pitch);
    const sinP = Math.sin(this.pitch);

    const moveX = (-dx * cosY - dy * sinY * sinP) * factor;
    const moveY = (-dy * cosP) * factor;
    const moveZ = (dx * sinY - dy * cosY * sinP) * factor;

    this.goalTarget.x += moveX;
    this.goalTarget.y += moveY;
    this.goalTarget.z += moveZ;
    this.camTarget.x += moveX;
    this.camTarget.y += moveY;
    this.camTarget.z += moveZ;
  }

  private bindInteractions(canvas: HTMLCanvasElement): void {
    canvas.addEventListener("auxclick", (e) => {
      if (e.button === 1) e.preventDefault();
    });
    canvas.addEventListener("mousedown", (e) => {
      if (e.button === 1) e.preventDefault();
    });

    canvas.addEventListener("pointerdown", (e) => {
      if (e.button === 1 || (e.button === 0 && e.shiftKey)) {
        e.preventDefault();
        this.dragMode = "pan";
        canvas.style.cursor = "move";
      } else if (e.button === 0) {
        this.dragMode = "orbit";
        canvas.style.cursor = "grabbing";
      } else {
        return;
      }
      this.dragMoved = false;
      this.lastX = e.clientX;
      this.lastY = e.clientY;
      canvas.setPointerCapture(e.pointerId);
    });

    canvas.addEventListener("pointermove", (e) => {
      if (this.dragMode === "pan") {
        const dx = e.clientX - this.lastX;
        const dy = e.clientY - this.lastY;
        if (Math.abs(dx) > 2 || Math.abs(dy) > 2) this.dragMoved = true;
        this.panByScreenDelta(dx, dy);
        this.lastX = e.clientX;
        this.lastY = e.clientY;
      } else if (this.dragMode === "orbit") {
        const dx = e.clientX - this.lastX;
        const dy = e.clientY - this.lastY;
        if (Math.abs(dx) > 2 || Math.abs(dy) > 2) this.dragMoved = true;
        this.yaw += dx * 0.0065;
        this.pitch = Math.max(-1.35, Math.min(1.35, this.pitch + dy * 0.0065));
        this.lastX = e.clientX;
        this.lastY = e.clientY;
      } else {
        const hit = this.hitTest(e.clientX, e.clientY);
        this.hoveredId = hit ? hit.id : null;
        canvas.style.cursor = hit ? "pointer" : "grab";
      }
    });

    canvas.addEventListener("pointerup", (e) => {
      const wasOrbitClick = this.dragMode === "orbit" && !this.dragMoved;
      this.dragMode = "none";
      canvas.style.cursor = "grab";
      if (wasOrbitClick) {
        const hit = this.hitTest(e.clientX, e.clientY);
        if (hit && hit.kind === "cluster") {
          this.enterClusterFocus(hit.clusterId);
          return;
        }
        this.selectedId = hit ? hit.id : null;
        if (hit) {
          this.flyTo(hit.pos, Math.min(this.goalDistance, 300));
        }
        this.renderInspector();
      }
    });

    canvas.addEventListener("dblclick", (e) => {
      const hit = this.hitTest(e.clientX, e.clientY);
      if (!hit) return;
      if (hit.kind === "cluster") {
        this.enterClusterFocus(hit.clusterId);
      } else if (hit.kind === "task" && typeof hit.taskIndex === "number") {
        this.enterTaskSubgraph(hit.path, hit.taskIndex);
      } else {
        this.flyTo(hit.pos, 180);
      }
    });

    canvas.addEventListener(
      "wheel",
      (e) => {
        e.preventDefault();
        const factor = Math.exp(e.deltaY * 0.0012);
        const zoomingIn = e.deltaY < 0;

        if (zoomingIn) {
          // 1. Zoom-to-Cursor (Revit/CAD style): pull camera target toward the point under the mouse
          const rect = canvas.getBoundingClientRect();
          const offX = e.clientX - (rect.left + rect.width * 0.5);
          const offY = e.clientY - (rect.top + rect.height * 0.5);
          const pull = Math.min(0.32, Math.max(0.06, (1 - factor) * 0.9));
          this.panByScreenDelta(-offX * pull, -offY * pull);

          // 2. Infinite Forward Dolly when already close: fly smoothly through 3D space to any distant cluster
          if (this.goalDistance <= 130) {
            const cosY = Math.cos(this.yaw);
            const sinY = Math.sin(this.yaw);
            const cosP = Math.cos(this.pitch);
            const sinP = Math.sin(this.pitch);
            const step = Math.min(110, Math.max(24, Math.abs(e.deltaY) * 0.55));
            this.goalTarget.x += sinY * cosP * step;
            this.goalTarget.y += sinP * step;
            this.goalTarget.z += cosY * cosP * step;
          }
        }

        this.goalDistance = Math.max(55, Math.min(2200, this.goalDistance * factor));
      },
      { passive: false }
    );

    canvas.addEventListener(
      "touchstart",
      (e) => {
        if (e.touches.length === 2) {
          this.dragMode = "none";
          this.dragMoved = true;
          this.lastPinchDist = Math.hypot(
            e.touches[0].clientX - e.touches[1].clientX,
            e.touches[0].clientY - e.touches[1].clientY
          );
          this.lastTouchMidX = (e.touches[0].clientX + e.touches[1].clientX) * 0.5;
          this.lastTouchMidY = (e.touches[0].clientY + e.touches[1].clientY) * 0.5;
        }
      },
      { passive: true }
    );

    canvas.addEventListener(
      "touchmove",
      (e) => {
        if (e.touches.length === 2) {
          e.preventDefault();
          const dist = Math.hypot(
            e.touches[0].clientX - e.touches[1].clientX,
            e.touches[0].clientY - e.touches[1].clientY
          );
          const midX = (e.touches[0].clientX + e.touches[1].clientX) * 0.5;
          const midY = (e.touches[0].clientY + e.touches[1].clientY) * 0.5;

          if (this.lastPinchDist > 0) {
            const ratio = this.lastPinchDist / Math.max(10, dist);
            this.goalDistance = Math.max(55, Math.min(1800, this.goalDistance * ratio));
            this.panByScreenDelta(midX - this.lastTouchMidX, midY - this.lastTouchMidY);
          }
          this.lastPinchDist = dist;
          this.lastTouchMidX = midX;
          this.lastTouchMidY = midY;
        }
      },
      { passive: false }
    );

    canvas.addEventListener(
      "touchend",
      (e) => {
        if (e.touches.length < 2) {
          this.lastPinchDist = 0;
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
    if (!node || node.kind === "cluster") {
      el.addClass("is-hidden");
      return;
    }

    el.removeClass("is-hidden");
    const cluster = this.simClusters.find((c) => c.id === node.clusterId);
    const note = this.plugin.data.notes[node.path];

    const header = el.createDiv({ cls: "brain2-inspector-header" });
    const headLeft = header.createDiv({ cls: "brain2-focus-header-right" });
    if (this.selectionHistory.length > 0) {
      const backBtn = headLeft.createEl("button", {
        cls: "brain2-mini-btn",
        text: "← Zurück",
      });
      backBtn.title = "Zum vorherigen Knoten zurückspringen";
      backBtn.addEventListener("click", () => {
        const prevId = this.selectionHistory.pop() ?? null;
        this.selectedId = prevId;
        const prevNode = prevId ? this.simNodes.find((n) => n.id === prevId) : null;
        if (prevNode) {
          this.flyTo(prevNode.pos, 260);
        }
        this.renderInspector();
      });
    }
    headLeft.createDiv({
      cls: "brain2-inspector-cluster",
      text: node.project || (cluster ? cluster.name : "Ohne Cluster"),
    });
    const closeBtn = header.createEl("button", { cls: "brain2-close-btn", text: "×" });
    closeBtn.addEventListener("click", () => {
      this.selectedId = null;
      this.selectionHistory = [];
      this.renderInspector();
    });

    if (node.kind === "task" && typeof node.taskIndex === "number") {
      const taskRow = el.createEl("label", { cls: "brain2-task-check-row" });
      const cb = taskRow.createEl("input", { type: "checkbox" });
      cb.checked = Boolean(node.done);
      cb.addEventListener("change", async () => {
        await this.plugin.toggleTask(node.path, node.taskIndex!);
      });
      taskRow.createSpan({ cls: "brain2-inspector-title", text: node.title });

      const meta = el.createDiv({ cls: "brain2-meta-pills" });
      if (node.project || cluster) {
        meta.createSpan({
          cls: "brain2-meta-pill",
          text: `Projekt: ${node.project || cluster?.name}`,
        });
      }
      if (node.dueDate) {
        meta.createSpan({ cls: "brain2-meta-pill", text: `📅 ${node.dueDate}` });
      }
      for (const tag of node.tags ?? []) {
        meta.createSpan({ cls: "brain2-meta-pill", text: `#${tag}` });
      }

      if (this.graphMode !== "task") {
        const subBtn = el.createEl("button", {
          cls: "brain2-btn",
          text: "Aufgaben-Teilgraph öffnen",
        });
        subBtn.addEventListener("click", () => {
          this.enterTaskSubgraph(node.path, node.taskIndex!);
        });
      }
    } else {
      el.createDiv({ cls: "brain2-inspector-title", text: node.title });
      if (node.summary) {
        el.createDiv({ cls: "brain2-inspector-summary", text: node.summary });
      }
    }

    if (note && note.tasks.length > 0 && node.kind === "note") {
      const taskWrap = el.createDiv({ cls: "brain2-inspector-section" });
      taskWrap.createDiv({ cls: "brain2-inspector-label", text: "Aufgaben" });
      note.tasks.forEach((t, idx) => {
        const row = taskWrap.createDiv({ cls: "brain2-inspector-task-line" });
        const label = row.createEl("label", { cls: "brain2-task-check-row" });
        const cb = label.createEl("input", { type: "checkbox" });
        cb.checked = t.done;
        cb.addEventListener("change", async () => {
          await this.plugin.toggleTask(note.path, idx);
        });
        const span = label.createSpan({
          cls: `brain2-inspector-item ${t.done ? "is-done" : ""}`,
          text: `${t.text}${t.dueDate ? ` (${t.dueDate})` : ""}`,
        });
        if (t.tags?.length) {
          span.createSpan({
            cls: "brain2-inline-tags",
            text: ` ${t.tags.map((g) => `#${g}`).join(" ")}`,
          });
        }
        const subBtn = row.createEl("button", {
          cls: "brain2-mini-btn",
          text: "Graph",
        });
        subBtn.title = "Teil-Graph zu dieser Aufgabe öffnen";
        subBtn.addEventListener("click", () => this.enterTaskSubgraph(note.path, idx));
      });
    }

    // Connections + Pin / Remove Saved Association
    const relEdges = this.simEdges.filter(
      (e) => (e.fromId === node.id || e.toId === node.id) && e.type !== "task"
    );
    if (relEdges.length > 0) {
      const relWrap = el.createDiv({ cls: "brain2-inspector-section" });
      relWrap.createDiv({ cls: "brain2-inspector-label", text: "Verbindungen & Assoziationen" });
      for (const e of relEdges.slice(0, 6)) {
        const otherId = e.fromId === node.id ? e.toId : e.fromId;
        const other = this.simNodes.find((n) => n.id === otherId);
        if (!other || other.kind !== "note") continue;

        const row = relWrap.createDiv({ cls: "brain2-rel-row" });
        const linkBtn = row.createEl("button", {
          cls: "brain2-rel-btn",
          text: `${e.type === "manual" ? "↔" : "⇢"} ${other.title}`,
        });
        linkBtn.title = e.reason;
        linkBtn.addEventListener("click", () => {
          if (this.selectedId && this.selectedId !== other.id) {
            this.selectionHistory.push(this.selectedId);
            if (this.selectionHistory.length > 25) this.selectionHistory.shift();
          }
          this.selectedId = other.id;
          this.flyTo(other.pos, 260);
          this.renderInspector();
        });

        const isSaved = (this.plugin.data.savedAssociations ?? []).some(
          (a) =>
            (a.from === node.path && a.to === other.path) ||
            (a.from === other.path && a.to === node.path)
        );

        if (isSaved) {
          const rmBtn = row.createEl("button", { cls: "brain2-mini-btn", text: "×" });
          rmBtn.title = "Gespeicherte Assoziation lösen";
          rmBtn.addEventListener("click", async () => {
            await this.plugin.removeAssociation(node.path, other.path);
          });
        } else if (e.type === "auto" && node.path && other.path && node.path !== other.path) {
          const pinBtn = row.createEl("button", { cls: "brain2-mini-btn", text: "Merken" });
          pinBtn.title = "Als dauerhafte Assoziation speichern";
          pinBtn.addEventListener("click", async () => {
            await this.plugin.saveAssociation(node.path, other.path, e.reason);
          });
        }
      }
    }

    // Save a new deliberate association from this note/task's source note to any other note
    if (node.path) {
      const assocWrap = el.createDiv({ cls: "brain2-inspector-section" });
      assocWrap.createDiv({ cls: "brain2-inspector-label", text: "+ Assoziation speichern" });

      const targetSelect = assocWrap.createEl("select", { cls: "brain2-select" });
      targetSelect.createEl("option", { value: "", text: "Notiz zum Verknüpfen wählen…" });
      Object.values(this.plugin.data.notes)
        .filter((n) => n.path !== node.path)
        .sort((a, b) => a.title.localeCompare(b.title))
        .forEach((n) => {
          targetSelect.createEl("option", { value: n.path, text: n.title });
        });

      const reasonInput = assocWrap.createEl("input", {
        cls: "brain2-assoc-input",
        type: "text",
        placeholder: "Kurzer Gedanke / Warum? (optional)",
      });

      const saveBtn = assocWrap.createEl("button", {
        cls: "brain2-btn",
        text: "Assoziation merken",
      });
      saveBtn.addEventListener("click", async () => {
        if (!targetSelect.value) return;
        await this.plugin.saveAssociation(node.path, targetSelect.value, reasonInput.value);
      });
    }

    if (node.path) {
      const roleWrap = el.createDiv({ cls: "brain2-inspector-section" });
      roleWrap.createDiv({
        cls: "brain2-inspector-label",
        text: node.kind === "task" ? "Quell-Notiz (Rolle)" : "Handlungsbedarf (Rolle)",
      });
      const roleGroup = roleWrap.createDiv({ cls: "brain2-role-switcher" });
      const currentRole = this.plugin.getNoteRole(node.path);
      (
        [
          ["active", "Aktiv"],
          ["reference", "Referenz"],
          ["archived", "Archiv"],
        ] as const
      ).forEach(([roleKey, label]) => {
        const b = roleGroup.createEl("button", {
          cls: `brain2-btn ${currentRole === roleKey ? "is-active" : ""}`,
          text: label,
        });
        b.addEventListener("click", async () => {
          await this.plugin.setNoteRole(node.path, roleKey);
        });
      });
    }

    const openBtn = el.createEl("button", {
      cls: "brain2-btn brain2-btn-primary brain2-open-note-btn",
      text: "Notiz in Obsidian öffnen",
    });
    openBtn.addEventListener("click", async () => {
      await this.app.workspace.openLinkText(node.path, "", false);
    });
  }

  private renderTasksView(): void {
    const root = this.tasksViewEl;
    if (!root) return;

    // Preserve scroll position so checking off a task never jumps back to top!
    const prevScroll = root.querySelector<HTMLElement>(".brain2-tasks-list")?.scrollTop ?? 0;
    root.empty();

    const clusterNameByPath = new Map<string, string>();
    for (const c of this.plugin.data.clusters) {
      for (const p of c.notePaths) clusterNameByPath.set(p, c.name);
    }

    const nowMs = Date.now();
    const allTasks: Array<{
      notePath: string;
      noteTitle: string;
      taskIndex: number;
      text: string;
      done: boolean;
      waiting: boolean;
      assignee: string | null;
      archived: boolean;
      dueDate: string | null;
      tags: string[];
      project: string;
      basePriority: TaskPriority;
      effScore: number;
      effLevel: "critical" | "high" | "medium" | "low";
    }> = [];

    const projectsSet = new Set<string>();
    const tagsSet = new Set<string>();

    for (const note of Object.values(this.plugin.data.notes)) {
      if (!this.matchesDomainPath(note.path)) continue;
      const clusterName = clusterNameByPath.get(note.path) ?? "Allgemein";
      const noteArchived = this.plugin.isNoteArchived(note.path);
      note.tasks.forEach((t, idx) => {
        const project = t.project || clusterName;
        const isArchived =
          noteArchived ||
          this.plugin.isProjectArchived(project) ||
          this.plugin.isProjectArchived(clusterName);
        const tags = t.tags ?? [];
        const eff = computeTaskEffectivePriority(t, nowMs);
        projectsSet.add(project);
        for (const tag of tags) tagsSet.add(tag);
        allTasks.push({
          notePath: note.path,
          noteTitle: note.title,
          taskIndex: idx,
          text: t.text,
          done: t.done,
          waiting: Boolean(t.waiting || t.assignee),
          assignee: t.assignee ?? null,
          archived: isArchived,
          dueDate: t.dueDate,
          tags,
          project,
          basePriority: eff.basePriority,
          effScore: eff.score,
          effLevel: eff.level,
        });
      });
    }

    if (this.taskProjectFilter !== "all" && !projectsSet.has(this.taskProjectFilter)) {
      this.taskProjectFilter = "all";
    }
    if (this.taskTagFilter !== "all" && !tagsSet.has(this.taskTagFilter)) {
      this.taskTagFilter = "all";
    }

    const filterBar = root.createDiv({ cls: "brain2-tasks-filters" });

    const statusGroup = filterBar.createDiv({ cls: "brain2-toolbar-group" });
    (
      [
        ["open", "Offen"],
        ["waiting", "Warten auf"],
        ["done", "Erledigt"],
        ["archived", "Archiv"],
        ["all", "Alle"],
      ] as const
    ).forEach(([key, label]) => {
      const b = statusGroup.createEl("button", {
        cls: `brain2-btn ${this.taskStatusFilter === key ? "is-active" : ""}`,
        text: label,
      });
      b.addEventListener("click", () => {
        this.taskStatusFilter = key;
        this.renderTasksView();
      });
    });

    const selectGroup = filterBar.createDiv({ cls: "brain2-toolbar-group" });

    const prioSelect = selectGroup.createEl("select", { cls: "brain2-select" });
    (
      [
        ["all", "Alle Prios"],
        ["high", "Prio: Hoch"],
        ["medium", "Prio: Mittel"],
        ["low", "Prio: Niedrig"],
      ] as const
    ).forEach(([val, label]) => {
      const opt = prioSelect.createEl("option", { value: val, text: label });
      if (this.taskPriorityFilter === val) opt.selected = true;
    });
    prioSelect.addEventListener("change", () => {
      this.taskPriorityFilter = prioSelect.value as "all" | TaskPriority;
      this.renderTasksView();
    });

    const projSelect = selectGroup.createEl("select", { cls: "brain2-select" });
    projSelect.createEl("option", { value: "all", text: "Alle Projekte" });
    Array.from(projectsSet)
      .sort((a, b) => a.localeCompare(b))
      .forEach((p) => {
        const isArch = this.plugin.isProjectArchived(p);
        const opt = projSelect.createEl("option", {
          value: p,
          text: isArch ? `${p} (Archiv)` : p,
        });
        if (this.taskProjectFilter === p) opt.selected = true;
      });
    projSelect.addEventListener("change", () => {
      this.taskProjectFilter = projSelect.value;
      this.renderTasksView();
    });

    if (this.taskProjectFilter !== "all") {
      const projArch = this.plugin.isProjectArchived(this.taskProjectFilter);
      const archProjBtn = selectGroup.createEl("button", {
        cls: "brain2-btn",
        text: projArch ? "Projekt reaktivieren" : "Projekt archivieren",
      });
      archProjBtn.addEventListener("click", async () => {
        await this.plugin.toggleArchiveProject(this.taskProjectFilter);
      });
    }

    const tagSelect = selectGroup.createEl("select", { cls: "brain2-select" });
    tagSelect.createEl("option", { value: "all", text: "Alle #Tags" });
    Array.from(tagsSet)
      .sort((a, b) => a.localeCompare(b))
      .forEach((g) => {
        const opt = tagSelect.createEl("option", { value: g, text: `#${g}` });
        if (this.taskTagFilter === g) opt.selected = true;
      });
    tagSelect.addEventListener("change", () => {
      this.taskTagFilter = tagSelect.value;
      this.renderTasksView();
    });

    const filtered = allTasks.filter((t) => {
      if (this.taskStatusFilter === "open" && (t.done || t.archived || t.waiting)) return false;
      if (this.taskStatusFilter === "waiting" && (t.done || t.archived || !t.waiting)) return false;
      if (this.taskStatusFilter === "done" && (!t.done || t.archived)) return false;
      if (this.taskStatusFilter === "archived" && !t.archived) return false;
      if (this.taskPriorityFilter !== "all" && t.basePriority !== this.taskPriorityFilter) return false;
      if (this.taskProjectFilter !== "all" && t.project !== this.taskProjectFilter) return false;
      if (this.taskTagFilter !== "all" && !t.tags.includes(this.taskTagFilter)) return false;
      return true;
    });

    filtered.sort((a, b) => {
      if (a.done !== b.done) return a.done ? 1 : -1;
      if (b.effScore !== a.effScore) return b.effScore - a.effScore;
      if (a.dueDate && b.dueDate) return a.dueDate.localeCompare(b.dueDate);
      return a.project.localeCompare(b.project);
    });

    const listWrap = root.createDiv({ cls: "brain2-tasks-list" });

    if (filtered.length === 0) {
      listWrap.createDiv({
        cls: "brain2-tasks-empty",
        text:
          this.taskStatusFilter === "waiting"
            ? "Keine delegierten Aufgaben. Format: - [ ] Freigabe einholen @Max #Vevin 28.12.2026"
            : "Keine Aufgaben für diesen Filter. Format: - [ ] Aufgabe #Vevin prio:hoch 24.12.2026",
      });
      return;
    }

    for (const t of filtered) {
      const row = listWrap.createDiv({ cls: `brain2-task-card ${t.done ? "is-done" : ""}` });

      const cb = row.createEl("input", { type: "checkbox", cls: "brain2-task-cb" });
      cb.checked = t.done;
      cb.addEventListener("change", async () => {
        await this.plugin.toggleTask(t.notePath, t.taskIndex);
      });

      const body = row.createDiv({ cls: "brain2-task-body" });
      body.createDiv({ cls: "brain2-task-text", text: t.text });

      const meta = body.createDiv({ cls: "brain2-meta-pills" });
      if (t.waiting) {
        meta.createSpan({
          cls: "brain2-meta-pill brain2-prio-pill is-high",
          text: t.assignee ? `⏳ @${t.assignee}` : "⏳ Warten auf",
        });
      }
      if (!t.done) {
        const effPill = meta.createSpan({
          cls: `brain2-meta-pill brain2-prio-pill is-${t.effLevel}`,
          text: `${formatPriorityLabel(t.basePriority)} · ${t.effScore}`,
        });
        effPill.title = "Basis-Prio · errechnete interne Prio (steigt automatisch bis zum Fälligkeitstag)";
      }
      meta.createSpan({ cls: "brain2-meta-pill brain2-proj-pill", text: t.project });
      for (const g of t.tags) {
        const tagPill = meta.createSpan({ cls: "brain2-meta-pill brain2-tag-pill", text: `#${g}` });
        tagPill.addEventListener("click", () => {
          this.taskTagFilter = g;
          this.renderTasksView();
        });
      }
      if (t.dueDate) {
        meta.createSpan({ cls: "brain2-meta-pill brain2-due-pill", text: `📅 ${t.dueDate}` });
      }

      const actions = row.createDiv({ cls: "brain2-task-actions" });
      const graphBtn = actions.createEl("button", {
        cls: "brain2-note-link-btn",
        text: "Teil-Graph",
      });
      graphBtn.title = "Fokussierten Teil-Graph zu dieser Aufgabe öffnen";
      graphBtn.addEventListener("click", () => {
        this.enterTaskSubgraph(t.notePath, t.taskIndex);
      });

      const noteBtn = actions.createEl("button", {
        cls: "brain2-note-link-btn",
        text: t.noteTitle,
      });
      noteBtn.addEventListener("click", async () => {
        await this.app.workspace.openLinkText(t.notePath, "", false);
      });
    }

    listWrap.scrollTop = prevScroll;
  }

  private renderTodayView(): void {
    const root = this.todayViewEl;
    if (!root) return;
    root.empty();

    const wrap = root.createDiv({ cls: "brain2-today-wrap" });
    const nowMs = Date.now();
    const d = new Date(nowMs);
    const dateLabel = d.toLocaleDateString("de-DE", {
      weekday: "long",
      day: "numeric",
      month: "long",
    });

    // Header
    const head = wrap.createDiv({ cls: "brain2-today-header" });
    const titleBox = head.createDiv();
    titleBox.createEl("h2", { cls: "brain2-today-title", text: `Heute · ${dateLabel}` });
    titleBox.createDiv({
      cls: "brain2-today-sub",
      text: "Dein ruhiger Überblick: Top-Aufgaben nach dynamischer Prio, Muster & Wochen-Synthese.",
    });

    const scopeLabel =
      this.domainFilter === "work"
        ? "Arbeit"
        : this.domainFilter === "personal"
          ? "Privat"
          : "Alle";
    const activeSynth = this.plugin.getSynthesisForDomain(this.domainFilter);

    const headActions = head.createDiv({ cls: "brain2-toolbar-group" });
    const synthBtnLabel =
      this.domainFilter === "all"
        ? "Wochen-Synthese erstellen"
        : `Wochen-Synthese (${scopeLabel})`;
    const synthBtn = headActions.createEl("button", {
      cls: "brain2-btn brain2-btn-primary",
      text: synthBtnLabel,
    });
    synthBtn.addEventListener("click", async () => {
      synthBtn.disabled = true;
      synthBtn.setText("Erstelle Synthese…");
      try {
        await this.plugin.runWeeklySynthesis(true, this.domainFilter);
        requestAnimationFrame(() => {
          this.todayViewEl
            ?.querySelector(".brain2-synth-card")
            ?.scrollIntoView({ behavior: "smooth", block: "start" });
        });
      } finally {
        synthBtn.disabled = false;
        synthBtn.setText(synthBtnLabel);
      }
    });

    if (activeSynth?.markdown) {
      const jumpSynthBtn = headActions.createEl("button", {
        cls: "brain2-btn",
        text: "Zur Synthese ↓",
      });
      jumpSynthBtn.addEventListener("click", () => {
        this.todayViewEl
          ?.querySelector(".brain2-synth-card")
          ?.scrollIntoView({ behavior: "smooth", block: "start" });
      });
    }

    const openHeuteBtn = headActions.createEl("button", {
      cls: "brain2-btn",
      text: "_Today.md öffnen",
    });
    openHeuteBtn.addEventListener("click", async () => {
      await this.app.workspace.openLinkText("_Today.md", "", false);
    });

    // 0. Topic / Project-Start Explorer ("Was weiß ich schon zu …?")
    const topicSec = wrap.createDiv({ cls: "brain2-today-card" });
    topicSec.createEl("h3", {
      cls: "brain2-today-section-title",
      text: "Neues Thema / Projektstart erkunden",
    });
    topicSec.createDiv({
      cls: "brain2-today-sub",
      text: "Gib 1 Satz ein – Brain2 baut sofort einen Teil-Graph aus allem, was du früher (inkl. Referenz & Archiv) schon dazu gedacht oder gesammelt hast.",
    });
    const topicRow = topicSec.createDiv({ cls: "brain2-topic-row" });
    const topicInput = topicRow.createEl("input", {
      cls: "brain2-assoc-input brain2-topic-input",
      type: "text",
      placeholder: "z. B. Neues ZWP Verteiler-Konzept für Revit 2027…",
    });
    const topicBtn = topicRow.createEl("button", {
      cls: "brain2-btn brain2-btn-primary",
      text: "Teil-Graph zeigen",
    });
    const launchTopic = async () => {
      if (!topicInput.value.trim()) return;
      topicBtn.disabled = true;
      await this.enterTopicSubgraph(topicInput.value);
      topicBtn.disabled = false;
    };
    topicBtn.addEventListener("click", () => void launchTopic());
    topicInput.addEventListener("keydown", (e) => {
      if (e.key === "Enter") void launchTopic();
    });

    // 1. Top Tasks Section
    const clusterNameByPath = new Map<string, string>();
    for (const c of this.plugin.data.clusters) {
      for (const p of c.notePaths) clusterNameByPath.set(p, c.name);
    }

    const topTasks: Array<{
      notePath: string;
      noteTitle: string;
      taskIndex: number;
      text: string;
      dueDate: string | null;
      project: string;
      effScore: number;
      effLevel: "critical" | "high" | "medium" | "low";
      basePriority: TaskPriority;
    }> = [];

    const recentNotes: IndexedNote[] = [];
    const sevenDaysAgo = nowMs - 7 * 24 * 60 * 60 * 1000;

    for (const note of Object.values(this.plugin.data.notes)) {
      if (!this.matchesDomainPath(note.path)) continue;
      if (this.plugin.isNoteArchived(note.path)) continue;
      const clusterName = clusterNameByPath.get(note.path) ?? "Allgemein";
      if (this.plugin.isProjectArchived(clusterName)) continue;

      if (note.mtime >= sevenDaysAgo) recentNotes.push(note);

      note.tasks.forEach((t, idx) => {
        if (t.done || t.waiting || t.assignee) return;
        const proj = t.project || clusterName;
        if (this.plugin.isProjectArchived(proj)) return;
        const eff = computeTaskEffectivePriority(t, nowMs);
        topTasks.push({
          notePath: note.path,
          noteTitle: note.title,
          taskIndex: idx,
          text: t.text,
          dueDate: t.dueDate,
          project: proj,
          effScore: eff.score,
          effLevel: eff.level,
          basePriority: eff.basePriority,
        });
      });
    }

    topTasks.sort((a, b) => b.effScore - a.effScore);
    recentNotes.sort((a, b) => b.mtime - a.mtime);

    const taskSec = wrap.createDiv({ cls: "brain2-today-card" });
    taskSec.createEl("h3", { cls: "brain2-today-section-title", text: "Was heute zählt" });

    if (topTasks.length === 0) {
      taskSec.createDiv({
        cls: "brain2-tasks-empty",
        text: "Keine offenen Aufgaben im Fokus.",
      });
    } else {
      for (const t of topTasks.slice(0, 8)) {
        const row = taskSec.createDiv({ cls: "brain2-task-card" });
        const cb = row.createEl("input", { type: "checkbox", cls: "brain2-task-cb" });
        cb.checked = false;
        cb.addEventListener("change", async () => {
          await this.plugin.toggleTask(t.notePath, t.taskIndex);
        });

        const body = row.createDiv({ cls: "brain2-task-body" });
        body.createDiv({ cls: "brain2-task-text", text: t.text });
        const meta = body.createDiv({ cls: "brain2-meta-pills" });
        meta.createSpan({
          cls: `brain2-meta-pill brain2-prio-pill is-${t.effLevel}`,
          text: `${formatPriorityLabel(t.basePriority)} · ${t.effScore}`,
        });
        meta.createSpan({ cls: "brain2-meta-pill", text: t.project });
        if (t.dueDate) meta.createSpan({ cls: "brain2-meta-pill", text: `📅 ${t.dueDate}` });

        const actions = row.createDiv({ cls: "brain2-task-actions" });
        const gBtn = actions.createEl("button", { cls: "brain2-note-link-btn", text: "Teil-Graph" });
        gBtn.addEventListener("click", () => this.enterTaskSubgraph(t.notePath, t.taskIndex));
      }
    }

    // 2. Pattern & Weekly Synthesis Section (domain-aware: Arbeit / Privat / Alle)
    const synthSec = wrap.createDiv({ cls: "brain2-today-card brain2-synth-card" });
    const synthHeader = synthSec.createDiv({ cls: "brain2-today-card-head" });
    synthHeader.createEl("h3", {
      cls: "brain2-today-section-title",
      text: `Muster- & Wochen-Synthese · ${scopeLabel} (14 Tage)`,
    });

    const synthFileName = this.plugin.getSynthesisFileName(this.domainFilter);
    if (activeSynth?.markdown) {
      const genDate = new Date(activeSynth.generatedAt).toLocaleString("de-DE", {
        day: "2-digit",
        month: "2-digit",
        hour: "2-digit",
        minute: "2-digit",
      });
      const synthMeta = synthHeader.createDiv({ cls: "brain2-focus-header-right" });
      synthMeta.createSpan({ cls: "brain2-focus-count", text: `Stand ${genDate}` });
      const openSynthBtn = synthMeta.createEl("button", {
        cls: "brain2-mini-btn",
        text: `${synthFileName} öffnen`,
      });
      openSynthBtn.addEventListener("click", async () => {
        const brainDir = this.plugin.data.settings.brainFolder.replace(/\/+$/, "");
        await this.app.workspace.openLinkText(`${brainDir}/${synthFileName}`, "", false);
      });

      const bodyEl = synthSec.createDiv({ cls: "brain2-synth-body markdown-rendered" });
      const brainDir = this.plugin.data.settings.brainFolder.replace(/\/+$/, "");
      void MarkdownRenderer.render(
        this.app,
        activeSynth.markdown,
        bodyEl,
        `${brainDir}/${synthFileName}`,
        this
      );
    } else {
      synthSec.createDiv({
        cls: "brain2-today-sub",
        text: `Noch keine Wochen-Synthese für „${scopeLabel}“ erstellt. Klicke oben auf „${synthBtnLabel}“, um wiederkehrende Themen, Zusammenhänge und offene Fragen aus deinen letzten 14 Tagen herauszufiltern.`,
      });
    }

    // 3. Recently Moved Notes (7 Days)
    const recSec = wrap.createDiv({ cls: "brain2-today-card" });
    recSec.createEl("h3", { cls: "brain2-today-section-title", text: "Zuletzt bewegt (7 Tage)" });

    if (recentNotes.length === 0) {
      recSec.createDiv({ cls: "brain2-today-sub", text: "Keine neuen Notizen in den letzten 7 Tagen." });
    } else {
      for (const n of recentNotes.slice(0, 6)) {
        const item = recSec.createDiv({ cls: "brain2-recent-row" });
        const link = item.createEl("button", { cls: "brain2-rel-btn", text: n.title });
        link.addEventListener("click", async () => {
          await this.app.workspace.openLinkText(n.path, "", false);
        });
        if (n.summary) {
          item.createDiv({ cls: "brain2-today-sub", text: n.summary });
        }
      }
    }
  }
}
