import {
  App,
  Modal,
  Notice,
  Plugin,
  TFile,
  normalizePath,
  requestUrl,
} from "obsidian";
import { BrainEngine, buildAttachmentDomainMap, VaultBridge, VaultFileInfo } from "./engine";
import { BRAIN2_GRAPH_VIEW_TYPE, Brain2GraphView, matchesDomainScope } from "./graphView3d";
import { buildAufgabenMarkdown, buildHeuteMarkdown } from "./markdown";
import { createProvider } from "./providers";
import { Brain2SettingTab } from "./settings";
import { toggleTaskInMarkdown } from "./tasks";
import {
  BrainPersistedData,
  DEFAULT_SETTINGS,
  DomainScope,
  HttpClient,
  WeeklySynthesis,
} from "./types";

function arrayBufferToBase64(buffer: ArrayBuffer): string {
  const bytes = new Uint8Array(buffer);
  const chunkSize = 0x8000;
  let binary = "";
  for (let i = 0; i < bytes.length; i += chunkSize) {
    const slice = bytes.subarray(i, i + chunkSize);
    binary += String.fromCharCode(...slice);
  }
  return btoa(binary);
}

const obsidianHttpClient: HttpClient = async (req) => {
  const res = await requestUrl({
    url: req.url,
    method: req.method,
    headers: req.headers,
    body: req.body,
    throw: false,
  });
  let parsedJson: unknown = null;
  try {
    parsedJson = res.json;
  } catch {
    parsedJson = null;
  }
  return {
    status: res.status,
    json: parsedJson,
    text: res.text,
  };
};

function getMostRecentMonday0400Ms(nowMs = Date.now()): number {
  const d = new Date(nowMs);
  const daysSinceMonday = (d.getDay() + 6) % 7; // Mon=0, Tue=1, ..., Sun=6
  const monday = new Date(d.getFullYear(), d.getMonth(), d.getDate() - daysSinceMonday, 4, 0, 0, 0);
  if (nowMs < monday.getTime()) {
    monday.setDate(monday.getDate() - 7);
  }
  return monday.getTime();
}

class ConfirmFullRebuildModal extends Modal {
  private resolved = false;
  private timerId: number | null = null;

  constructor(
    app: App,
    private readonly onDecision: (confirmed: boolean) => void
  ) {
    super(app);
  }

  private finish(confirmed: boolean): void {
    if (this.resolved) return;
    this.resolved = true;
    if (this.timerId !== null) {
      window.clearInterval(this.timerId);
      this.timerId = null;
    }
    this.onDecision(confirmed);
    this.close();
  }

  onOpen(): void {
    const { contentEl } = this;
    contentEl.empty();

    contentEl.createEl("h3", { text: "Alles neu aufbauen?" });
    contentEl.createEl("p", {
      text: "Dabei wird der gesamte brain²-Index geleert und alle Notizen im Vault werden komplett neu analysiert (inkl. API-Aufrufen, falls ein API-Key aktiv ist).",
    });
    contentEl.createEl("p", {
      cls: "brain2-modal-sub",
      text: "Deine eigenen Notizen bleiben unverändert. Für normale Änderungen reicht „Aktualisieren“.",
    });

    const actions = contentEl.createDiv({ cls: "brain2-modal-actions" });
    const cancelBtn = actions.createEl("button", { text: "Abbrechen" });
    cancelBtn.addEventListener("click", () => this.finish(false));

    let remaining = 5;
    const okBtn = actions.createEl("button", {
      cls: "mod-warning",
      text: `OK (${remaining}s)`,
    });
    okBtn.disabled = true;
    okBtn.addEventListener("click", () => {
      if (remaining > 0) return;
      this.finish(true);
    });

    this.timerId = window.setInterval(() => {
      remaining--;
      if (remaining <= 0) {
        if (this.timerId !== null) {
          window.clearInterval(this.timerId);
          this.timerId = null;
        }
        okBtn.disabled = false;
        okBtn.setText("OK");
      } else {
        okBtn.setText(`OK (${remaining}s)`);
      }
    }, 1000);
  }

  onClose(): void {
    if (this.timerId !== null) {
      window.clearInterval(this.timerId);
      this.timerId = null;
    }
    if (!this.resolved) {
      this.resolved = true;
      this.onDecision(false);
    }
    this.contentEl.empty();
  }
}

export default class Brain2Plugin extends Plugin {
  data!: BrainPersistedData;
  private statusEl: HTMLElement | null = null;
  private debounceTimer: number | null = null;
  private isRunning = false;
  private synthesisRunning = false;

  async onload(): Promise<void> {
    await this.loadBrainData();

    this.registerView(
      BRAIN2_GRAPH_VIEW_TYPE,
      (leaf) => new Brain2GraphView(leaf, this)
    );

    this.addSettingTab(new Brain2SettingTab(this.app, this));

    this.statusEl = this.addStatusBarItem();
    this.statusEl.addClass("brain2-status");
    this.setStatus("brain² bereit");

    // Primary ribbon icon opens the interactive 3D Network Graph
    this.addRibbonIcon("brain", "brain²: 3D Graph öffnen", async () => {
      await this.activate3DGraphView();
    });

    this.addCommand({
      id: "brain2-open-3d-graph",
      name: "3D Graph öffnen",
      callback: async () => this.activate3DGraphView(),
    });

    this.addCommand({
      id: "brain2-open-fokus",
      name: "Fokus öffnen (_brain/Fokus.md)",
      callback: async () => this.openBrainFile("Fokus.md"),
    });

    this.addCommand({
      id: "brain2-sync-now",
      name: "Jetzt aktualisieren",
      callback: async () => this.runSync(true),
    });

    this.addCommand({
      id: "brain2-full-rebuild",
      name: "Alles neu aufbauen (Index & Cluster zurücksetzen)",
      callback: async () => this.runFullRebuild(true),
    });

    // Quiet vault watchers: ignore _brain/ and wait for a typing pause
    const schedule = (path: string) => {
      const brainPrefix = `${this.data.settings.brainFolder.replace(/\/+$/, "")}/`;
      if (path.startsWith(brainPrefix) || !this.isAutoProcessEnabledOnThisDevice()) return;
      this.scheduleQuietSync();
    };

    this.registerEvent(
      this.app.vault.on("create", (file) => {
        if (file instanceof TFile) schedule(file.path);
      })
    );
    this.registerEvent(
      this.app.vault.on("modify", (file) => {
        if (file instanceof TFile) schedule(file.path);
      })
    );
    this.registerEvent(
      this.app.vault.on("delete", (file) => {
        if (file instanceof TFile) schedule(file.path);
      })
    );
    this.registerEvent(
      this.app.vault.on("rename", (file) => {
        if (file instanceof TFile) schedule(file.path);
      })
    );

    // Startup delta check (picks up notes synced while Obsidian was closed) + periodic local priority refresh
    this.app.workspace.onLayoutReady(() => {
      if (this.isAutoProcessEnabledOnThisDevice()) {
        window.setTimeout(() => {
          void this.runSync(false);
        }, 4000);
        window.setTimeout(() => {
          void this.maybeRunScheduledWeeklySynthesis();
        }, 10000);
      }
    });

    // Every 30 min: refresh dynamic priorities locally + check Monday 04:00 weekly synthesis schedule
    this.registerInterval(
      window.setInterval(() => {
        this.refreshOpenGraphViews();
        void this.maybeRunScheduledWeeklySynthesis();
      }, 30 * 60 * 1000)
    );
  }

  isAutoProcessEnabledOnThisDevice(): boolean {
    const localOverride = window.localStorage.getItem("brain2-auto-process");
    if (localOverride === "true") return true;
    if (localOverride === "false") return false;
    return this.data.settings.autoProcess;
  }

  setAutoProcessOnThisDevice(enabled: boolean): void {
    window.localStorage.setItem("brain2-auto-process", enabled ? "true" : "false");
  }

  onunload(): void {
    if (this.debounceTimer !== null) {
      window.clearTimeout(this.debounceTimer);
    }
  }

  async loadBrainData(): Promise<void> {
    const raw = (await this.loadData()) as Partial<BrainPersistedData> | null;
    const settings = { ...DEFAULT_SETTINGS, ...(raw?.settings ?? {}) };
    if (settings.geminiModel === "gemini-2.5-flash") {
      settings.geminiModel = "gemini-3.5-flash-lite";
    }
    const synthesesByDomain: Partial<Record<DomainScope, WeeklySynthesis>> = {
      ...(raw?.synthesesByDomain ?? {}),
    };
    if (raw?.lastSynthesis && !synthesesByDomain.all) {
      synthesesByDomain.all = raw.lastSynthesis;
    }
    this.data = {
      settings,
      notes: raw?.notes ?? {},
      clusters: raw?.clusters ?? [],
      edges: raw?.edges ?? [],
      savedAssociations: raw?.savedAssociations ?? [],
      archivedPaths: raw?.archivedPaths ?? [],
      archivedProjects: raw?.archivedProjects ?? [],
      referencePaths: raw?.referencePaths ?? [],
      lastSynthesis: raw?.lastSynthesis ?? null,
      synthesesByDomain,
      queue: raw?.queue ?? [],
      lastClusteredAt: raw?.lastClusteredAt ?? 0,
    };
  }

  async saveBrainData(): Promise<void> {
    await this.saveData(this.data);
  }

  private setStatus(text: string): void {
    if (this.statusEl) {
      this.statusEl.setText(text);
    }
  }

  private refreshOpenGraphViews(): void {
    const leaves = this.app.workspace.getLeavesOfType(BRAIN2_GRAPH_VIEW_TYPE);
    for (const leaf of leaves) {
      if (leaf.view instanceof Brain2GraphView) {
        leaf.view.refreshData();
      }
    }
  }

  async activate3DGraphView(): Promise<void> {
    const { workspace } = this.app;
    let leaf = workspace.getLeavesOfType(BRAIN2_GRAPH_VIEW_TYPE)[0];
    if (!leaf) {
      leaf = workspace.getLeaf(false);
      await leaf.setViewState({ type: BRAIN2_GRAPH_VIEW_TYPE, active: true });
    }
    workspace.revealLeaf(leaf);

    if (Object.keys(this.data.notes).length === 0) {
      void this.runSync(false);
    }
  }

  private scheduleQuietSync(): void {
    if (this.debounceTimer !== null) {
      window.clearTimeout(this.debounceTimer);
    }
    const delayMs = Math.max(5, this.data.settings.quietDelaySeconds) * 1000;
    this.debounceTimer = window.setTimeout(() => {
      this.debounceTimer = null;
      void this.runSync(false);
    }, delayMs);
  }

  private createVaultBridge(): VaultBridge {
    const vault = this.app.vault;
    const ensureParentDir = async (filePath: string) => {
      const normalized = normalizePath(filePath);
      const parts = normalized.split("/");
      parts.pop();
      let current = "";
      for (const part of parts) {
        current = current ? `${current}/${part}` : part;
        if (!vault.getAbstractFileByPath(current)) {
          await vault.createFolder(current);
        }
      }
    };

    return {
      listFiles(): VaultFileInfo[] {
        return vault.getFiles().map((f) => ({
          path: f.path,
          extension: f.extension,
          mtime: f.stat.mtime,
        }));
      },
      exists(path: string): boolean {
        return vault.getAbstractFileByPath(normalizePath(path)) !== null;
      },
      async readText(path: string): Promise<string> {
        const file = vault.getAbstractFileByPath(normalizePath(path));
        if (!(file instanceof TFile)) throw new Error(`Not found: ${path}`);
        return vault.cachedRead(file);
      },
      async readBinaryBase64(path: string): Promise<string> {
        const file = vault.getAbstractFileByPath(normalizePath(path));
        if (!(file instanceof TFile)) throw new Error(`Not found: ${path}`);
        const buf = await vault.readBinary(file);
        return arrayBufferToBase64(buf);
      },
      async writeBrainFile(path: string, content: string): Promise<void> {
        const normalized = normalizePath(path);
        await ensureParentDir(normalized);
        const existing = vault.getAbstractFileByPath(normalized);
        if (existing instanceof TFile) {
          await vault.modify(existing, content);
        } else {
          await vault.create(normalized, content);
        }
      },
      async deleteBrainFile(path: string): Promise<void> {
        const existing = vault.getAbstractFileByPath(normalizePath(path));
        if (existing instanceof TFile) {
          await vault.delete(existing);
        }
      },
      listBrainClusterFiles(clusterDir: string): string[] {
        const prefix = `${normalizePath(clusterDir)}/`;
        return vault
          .getFiles()
          .map((f) => f.path)
          .filter((p) => p.startsWith(prefix) && p.endsWith(".md"));
      },
      moveInboxFile: async (fromPath: string, toPath: string): Promise<string | null> => {
        const srcNorm = normalizePath(fromPath);
        const dstNorm = normalizePath(toPath);
        const srcFile = vault.getAbstractFileByPath(srcNorm);
        if (!(srcFile instanceof TFile)) return null;
        if (vault.getAbstractFileByPath(dstNorm)) return null;
        await ensureParentDir(dstNorm);
        await this.app.fileManager.renameFile(srcFile, dstNorm);
        return dstNorm;
      },
      getAttachmentsFolder: (): string => this.getEffectiveAttachmentsFolder(),
    };
  }

  getEffectiveAttachmentsFolder(): string {
    const configured = (this.data.settings.attachmentsFolder || "")
      .replace(/\\/g, "/")
      .replace(/^(\.\/|\/)+|\/+$/g, "")
      .trim();
    if (configured && configured !== ".") return configured;

    try {
      const vaultWithConfig = this.app.vault as unknown as {
        getConfig?: (key: string) => unknown;
      };
      const rawObsidian = vaultWithConfig.getConfig?.("attachmentFolderPath");
      if (typeof rawObsidian === "string") {
        const cleaned = rawObsidian
          .replace(/\\/g, "/")
          .replace(/^(\.\/|\/)+|\/+$/g, "")
          .trim();
        if (cleaned && cleaned !== ".") return cleaned;
      }
    } catch {
      // ignore if Obsidian config unavailable
    }
    return "Attachments";
  }

  private confirmFullRebuild(): Promise<boolean> {
    return new Promise((resolve) => {
      new ConfirmFullRebuildModal(this.app, resolve).open();
    });
  }

  async runFullRebuild(showNotice: boolean): Promise<void> {
    if (this.isRunning) {
      if (showNotice) new Notice("brain² arbeitet bereits…");
      return;
    }
    const confirmed = await this.confirmFullRebuild();
    if (!confirmed) return;

    this.data.notes = {};
    this.data.clusters = [];
    this.data.edges = [];
    this.data.queue = [];
    this.data.lastClusteredAt = 0;
    await this.saveBrainData();
    this.refreshOpenGraphViews();
    if (showNotice) {
      new Notice("brain²: Index geleert — baue Graph & Cluster komplett neu auf…");
    }
    await this.runSync(showNotice);
  }

  async runSync(showNotice: boolean): Promise<void> {
    if (this.isRunning) return;
    this.isRunning = true;
    try {
      const provider = createProvider(this.data.settings, obsidianHttpClient);
      const engine = new BrainEngine(
        this.createVaultBridge(),
        provider,
        this.data,
        () => this.saveBrainData(),
        (msg) => this.setStatus(`Brain2: ${msg}`)
      );

      const res = await engine.syncAll(Date.now());
      this.setStatus(
        res.failed && res.clusters === 0
          ? `Brain2: Fehler (${provider.name})`
          : `Brain2 · ${res.clusters} Cluster (${provider.name})`
      );
      this.refreshOpenGraphViews();

      if (showNotice) {
        if (res.failed > 0 && res.lastError) {
          new Notice(
            `Brain2 (${provider.name}): ${res.processed} OK, ${res.failed} fehlgeschlagen.\nGrund: ${res.lastError}`,
            12000
          );
        } else {
          new Notice(
            `Brain2 aktualisiert (${provider.name}): ${res.processed} verarbeitet, ${res.clusters} Cluster.`
          );
        }
      }
    } catch (err) {
      this.setStatus("Brain2: Fehler");
      if (showNotice) {
        new Notice(`Brain2 Fehler: ${err instanceof Error ? err.message : String(err)}`, 10000);
      }
    } finally {
      this.isRunning = false;
    }
  }

  async toggleTask(notePath: string, taskIndex: number): Promise<void> {
    const note = this.data.notes[notePath];
    if (!note || !note.tasks[taskIndex]) return;
    const task = note.tasks[taskIndex];

    // Toggle in source Markdown note if available
    const abstractFile = this.app.vault.getAbstractFileByPath(normalizePath(notePath));
    if (abstractFile instanceof TFile && abstractFile.extension.toLowerCase() === "md") {
      const content = await this.app.vault.read(abstractFile);
      const updated = toggleTaskInMarkdown(content, task);
      if (updated !== null) {
        await this.app.vault.modify(abstractFile, updated);
      }
    }

    // Update local state immediately so 3D Graph and Task List react without delay
    task.done = !task.done;
    await this.saveBrainData();
    this.refreshOpenGraphViews();

    // Also keep _Today.md, Heute.md & Aufgaben.md immediately in sync (0 API cost)
    const nowMs = Date.now();
    const brainDir = this.data.settings.brainFolder.replace(/\/+$/, "");
    const notesByPath = new Map(Object.entries(this.data.notes));
    const archivedPathsSet = new Set(this.data.archivedPaths ?? []);
    const archivedProjectsSet = new Set(this.data.archivedProjects ?? []);
    const bridge = this.createVaultBridge();

    const heuteMd = buildHeuteMarkdown(
      this.data.clusters,
      notesByPath,
      brainDir,
      nowMs,
      archivedPathsSet,
      archivedProjectsSet
    );
    const aufgabenMd = buildAufgabenMarkdown(
      this.data.clusters,
      notesByPath,
      brainDir,
      nowMs,
      archivedPathsSet,
      archivedProjectsSet
    );
    await bridge.writeBrainFile("_Today.md", heuteMd);
    await bridge.writeBrainFile(`${brainDir}/Heute.md`, heuteMd);
    await bridge.writeBrainFile(`${brainDir}/Aufgaben.md`, aufgabenMd);
  }

  async saveAssociation(fromPath: string, toPath: string, reason: string): Promise<void> {
    if (!fromPath || !toPath || fromPath === toPath) return;
    if (!this.data.savedAssociations) this.data.savedAssociations = [];

    const existing = this.data.savedAssociations.find(
      (a) =>
        (a.from === fromPath && a.to === toPath) ||
        (a.from === toPath && a.to === fromPath)
    );
    const cleanReason = reason.trim() || "Gespeicherte Assoziation";
    if (existing) {
      existing.reason = cleanReason;
    } else {
      this.data.savedAssociations.push({
        id: `assoc-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
        from: fromPath,
        to: toPath,
        reason: cleanReason,
        createdAt: Date.now(),
      });
    }

    // Update live edges immediately
    const existingEdge = this.data.edges.find(
      (e) =>
        (e.from === fromPath && e.to === toPath) ||
        (e.from === toPath && e.to === fromPath)
    );
    if (existingEdge) {
      existingEdge.type = "manual";
      existingEdge.weight = 1.0;
      existingEdge.reason = cleanReason;
    } else {
      this.data.edges.unshift({
        from: fromPath,
        to: toPath,
        weight: 1.0,
        type: "manual",
        reason: cleanReason,
      });
    }

    await this.saveBrainData();
    this.refreshOpenGraphViews();
    new Notice("Assoziation gespeichert.");
  }

  async removeAssociation(fromPath: string, toPath: string): Promise<void> {
    if (!this.data.savedAssociations) return;
    this.data.savedAssociations = this.data.savedAssociations.filter(
      (a) =>
        !(
          (a.from === fromPath && a.to === toPath) ||
          (a.from === toPath && a.to === fromPath)
        )
    );
    this.data.edges = this.data.edges.filter(
      (e) =>
        !(
          e.type === "manual" &&
          ((e.from === fromPath && e.to === toPath) ||
            (e.from === toPath && e.to === fromPath))
        )
    );
    await this.saveBrainData();
    this.refreshOpenGraphViews();
    new Notice("Assoziation entfernt.");
  }

  isNoteArchived(notePath: string): boolean {
    const note = this.data.notes[notePath];
    if (note?.archived) return true;
    return (this.data.archivedPaths ?? []).includes(notePath);
  }

  isProjectArchived(projectName: string): boolean {
    return (this.data.archivedProjects ?? []).includes(projectName);
  }

  async toggleArchiveNote(notePath: string): Promise<void> {
    if (!this.data.archivedPaths) this.data.archivedPaths = [];
    const idx = this.data.archivedPaths.indexOf(notePath);
    if (idx >= 0) {
      this.data.archivedPaths.splice(idx, 1);
      new Notice("Notiz wieder aktiv (Aufgaben wieder im Fokus).");
    } else {
      this.data.archivedPaths.push(notePath);
      new Notice("Notiz abgeschlossen/archiviert — bleibt für Assoziationen erhalten.");
    }
    await this.saveBrainData();
    this.refreshOpenGraphViews();
  }

  async toggleArchiveProject(projectName: string): Promise<void> {
    if (!this.data.archivedProjects) this.data.archivedProjects = [];
    const idx = this.data.archivedProjects.indexOf(projectName);
    if (idx >= 0) {
      this.data.archivedProjects.splice(idx, 1);
      new Notice(`Projekt „${projectName}“ wieder aktiv.`);
    } else {
      this.data.archivedProjects.push(projectName);
      new Notice(`Projekt „${projectName}“ archiviert — Inhalte bleiben als Assoziationen erhalten.`);
    }
    await this.saveBrainData();
    this.refreshOpenGraphViews();
  }

  isNoteReference(notePath: string): boolean {
    if ((this.data.archivedPaths ?? []).includes(notePath)) return false;
    if ((this.data.referencePaths ?? []).includes(notePath)) return true;
    return Boolean(this.data.notes[notePath]?.reference);
  }

  getNoteRole(notePath: string): "active" | "reference" | "archived" {
    if (this.isNoteArchived(notePath)) return "archived";
    if (this.isNoteReference(notePath)) return "reference";
    return "active";
  }

  async setNoteRole(notePath: string, role: "active" | "reference" | "archived"): Promise<void> {
    if (!this.data.archivedPaths) this.data.archivedPaths = [];
    if (!this.data.referencePaths) this.data.referencePaths = [];

    this.data.archivedPaths = this.data.archivedPaths.filter((p) => p !== notePath);
    this.data.referencePaths = this.data.referencePaths.filter((p) => p !== notePath);

    const note = this.data.notes[notePath];
    if (role === "archived") {
      this.data.archivedPaths.push(notePath);
      if (note) {
        note.archived = true;
        note.reference = false;
      }
      new Notice("Als Archiv markiert — bleibt für Assoziationen erhalten.");
    } else if (role === "reference") {
      this.data.referencePaths.push(notePath);
      if (note) {
        note.reference = true;
        note.archived = false;
      }
      new Notice("Als Referenz markiert — bleibt ruhig im Hintergrund.");
    } else {
      if (note) {
        note.archived = false;
        note.reference = false;
      }
      new Notice("Als Aktiv markiert — wieder im Vordergrund.");
    }

    await this.saveBrainData();
    this.refreshOpenGraphViews();
  }

  async embedQuery(text: string): Promise<number[]> {
    const provider = createProvider(this.data.settings, obsidianHttpClient);
    try {
      return await provider.embed(text);
    } catch {
      return [];
    }
  }

  getSynthesisFileName(scope: DomainScope): string {
    if (scope === "work") return "Synthese_Arbeit.md";
    if (scope === "personal") return "Synthese_Privat.md";
    return "Synthese.md";
  }

  getSynthesisForDomain(scope: DomainScope): WeeklySynthesis | null {
    const byDomain = this.data.synthesesByDomain ?? {};
    if (byDomain[scope]) return byDomain[scope] ?? null;
    if (scope === "all" && this.data.lastSynthesis) return this.data.lastSynthesis;
    return null;
  }

  private async maybeRunScheduledWeeklySynthesis(): Promise<void> {
    if (!this.isAutoProcessEnabledOnThisDevice()) return;
    if (this.synthesisRunning) return;
    if (Object.keys(this.data.notes).length < 2) return;

    const lastMonday0400 = getMostRecentMonday0400Ms(Date.now());
    const workFolders = this.data.settings.workFolders ?? ["ZWP", "precise"];
    const brainFolder = this.data.settings.brainFolder || "_brain";
    const attFolder = this.getEffectiveAttachmentsFolder();
    const attDomains = buildAttachmentDomainMap(
      Object.values(this.data.notes),
      workFolders,
      attFolder
    );

    for (const scope of ["work", "personal"] as const) {
      const existing = this.getSynthesisForDomain(scope);
      if ((existing?.generatedAt ?? 0) >= lastMonday0400) continue;

      const domainNotesCount = Object.values(this.data.notes).filter(
        (n) =>
          !this.isNoteArchived(n.path) &&
          matchesDomainScope(n.path, scope, workFolders, brainFolder, attFolder, attDomains)
      ).length;
      if (domainNotesCount < 2) continue;

      try {
        await this.runWeeklySynthesis(false, scope);
      } catch {
        // Silent background retry on next check
      }
    }
  }

  async runWeeklySynthesis(
    showNotice: boolean = true,
    scope: DomainScope = "all"
  ): Promise<string> {
    if (this.synthesisRunning) {
      return this.getSynthesisForDomain(scope)?.markdown ?? "";
    }
    this.synthesisRunning = true;
    try {
      const provider = createProvider(this.data.settings, obsidianHttpClient);
      const nowMs = Date.now();
      const cutoff = nowMs - 14 * 24 * 60 * 60 * 1000;
      const workFolders = this.data.settings.workFolders ?? ["ZWP", "precise"];
      const brainFolder = this.data.settings.brainFolder || "_brain";
      const attFolder = this.getEffectiveAttachmentsFolder();
      const attDomains = buildAttachmentDomainMap(
        Object.values(this.data.notes),
        workFolders,
        attFolder
      );
      const scopeLabel =
        scope === "work" ? "Arbeit" : scope === "personal" ? "Privat" : "Alle Bereiche";

      const recentNotes = Object.values(this.data.notes)
        .filter(
          (n) =>
            !this.isNoteArchived(n.path) &&
            matchesDomainScope(n.path, scope, workFolders, brainFolder, attFolder, attDomains)
        )
        .sort((a, b) => b.mtime - a.mtime);

      if (recentNotes.length === 0) {
        if (showNotice) {
          new Notice(`brain²: Noch keine aktiven Notizen im Bereich „${scopeLabel}“ für eine Synthese.`);
        }
        return "";
      }

      const inWindow = recentNotes.filter((n) => n.mtime >= cutoff);
      const chosen = (inWindow.length >= 3 ? inWindow : recentNotes).slice(0, 30);

      const entries = chosen.map((n) => {
        const openCount = n.tasks.filter((t) => !t.done).length;
        const tagsStr = n.tags?.length ? ` [${n.tags.map((g) => `#${g}`).join(", ")}]` : "";
        return `${n.title}${tagsStr}: ${n.summary || "(keine Kurzfassung)"}${
          openCount ? ` (${openCount} offene Aufgaben)` : ""
        }`;
      });

      if (showNotice) {
        new Notice(`brain²: Erstelle Wochen-Synthese (${scopeLabel} · ${provider.name})…`);
      }

      const d = new Date(nowMs);
      const isoToday = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(
        d.getDate()
      ).padStart(2, "0")}`;

      const body = await provider.synthesizePeriod(entries, isoToday);
      const titleSuffix = scope === "all" ? "" : ` (${scopeLabel})`;
      const fullMd = [
        "---",
        "brain_generated: true",
        `domain: ${scope}`,
        `updated: ${isoToday}`,
        "---",
        "",
        `# Wochen-Synthese${titleSuffix} · ${isoToday}`,
        "",
        body,
        "",
      ].join("\n");

      const brainDir = this.data.settings.brainFolder.replace(/\/+$/, "");
      const fileName = this.getSynthesisFileName(scope);
      await this.createVaultBridge().writeBrainFile(`${brainDir}/${fileName}`, fullMd);

      if (!this.data.synthesesByDomain) this.data.synthesesByDomain = {};
      const synthObj: WeeklySynthesis = { generatedAt: nowMs, markdown: body };
      this.data.synthesesByDomain[scope] = synthObj;
      if (scope === "all") {
        this.data.lastSynthesis = synthObj;
      }
      await this.saveBrainData();
      this.refreshOpenGraphViews();

      if (showNotice) {
        new Notice(`brain²: Wochen-Synthese (${scopeLabel}) aktualisiert (${brainDir}/${fileName}).`);
      }
      return body;
    } finally {
      this.synthesisRunning = false;
    }
  }

  async testProviderConnection(): Promise<void> {
    const provider = createProvider(this.data.settings, obsidianHttpClient);
    new Notice(`Brain2: Teste Verbindung (${provider.name})…`);
    try {
      const vec = await provider.embed("Kurzer Verbindungstest für Brain2.");
      new Notice(`Brain2: Verbindung zu ${provider.name} OK! (Embedding: ${vec.length} Dimensionen)`, 6000);
    } catch (err) {
      new Notice(
        `Brain2: Verbindung fehlgeschlagen (${provider.name}): ${err instanceof Error ? err.message : String(err)}`,
        12000
      );
    }
  }

  private async openBrainFile(relativeName: string): Promise<void> {
    const brainDir = this.data.settings.brainFolder.replace(/\/+$/, "");
    const targetPath = normalizePath(`${brainDir}/${relativeName}`);
    let file = this.app.vault.getAbstractFileByPath(targetPath);
    if (!file) {
      await this.runSync(false);
      file = this.app.vault.getAbstractFileByPath(targetPath);
    }
    if (file instanceof TFile) {
      await this.app.workspace.getLeaf(false).openFile(file);
    } else {
      new Notice(`Brain2: ${targetPath} konnte noch nicht geöffnet werden.`);
    }
  }
}
