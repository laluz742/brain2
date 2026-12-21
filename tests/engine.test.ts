import { describe, expect, it } from "vitest";
import { BrainEngine, VaultBridge, VaultFileInfo } from "../src/engine";
import {
  buildGraphEdges,
  computeNoteProminence,
  detectCommunities,
  matchStableClusters,
} from "../src/graph";
import { LocalFallbackProvider } from "../src/providers";
import { BrainPersistedData, DEFAULT_SETTINGS, IndexedNote } from "../src/types";

function createMemoryVault(initial: Record<string, { content: string; mtime: number }>) {
  const files = new Map<string, { content: string; mtime: number }>(
    Object.entries(initial)
  );
  const writtenPaths: string[] = [];

  const bridge: VaultBridge = {
    listFiles(): VaultFileInfo[] {
      return Array.from(files.entries()).map(([path, v]) => ({
        path,
        extension: path.split(".").pop() ?? "",
        mtime: v.mtime,
      }));
    },
    exists(path: string): boolean {
      return files.has(path);
    },
    async readText(path: string): Promise<string> {
      const f = files.get(path);
      if (!f) throw new Error(`Missing ${path}`);
      return f.content;
    },
    async readBinaryBase64(path: string): Promise<string> {
      const f = files.get(path);
      if (!f) throw new Error(`Missing ${path}`);
      return Buffer.from(f.content).toString("base64");
    },
    async writeBrainFile(path: string, content: string): Promise<void> {
      writtenPaths.push(path);
      files.set(path, { content, mtime: Date.now() });
    },
    async deleteBrainFile(path: string): Promise<void> {
      files.delete(path);
    },
    listBrainClusterFiles(clusterDir: string): string[] {
      const prefix = `${clusterDir}/`;
      return Array.from(files.keys()).filter(
        (p) => p.startsWith(prefix) && p.endsWith(".md")
      );
    },
  };

  return { files, writtenPaths, bridge };
}

describe("Brain2 Core Engine", () => {
  it("never modifies user notes and generates Karte.canvas, Fokus.md, and Cluster notes", async () => {
    const now = Date.parse("2026-12-20T12:00:00Z");
    const old = Date.parse("2026-11-20T12:00:00Z");

    const { files, writtenPaths, bridge } = createMemoryVault({
      "Meeting Atlas.md": {
        content:
          "# Meeting Atlas\nAbstimmung mit Tom zum Event-Schema.\n[[Skizze Datenmodell.excalidraw]]\n- [ ] API-Schnittstelle mit Tom finalisieren 📅 2026-12-21\n",
        mtime: now,
      },
      "Skizze Datenmodell.excalidraw.md": {
        content: "## Text Elements\nClient Event-Bus Sync-Store Tom\n%%\nJSON",
        mtime: now,
      },
      "Skizze Datenmodell.excalidraw.png": {
        content: "PNG_BINARY_BYTES",
        mtime: now,
      },
      "Angebote Schreiner.md": {
        content: "# Angebote Schreiner\nVergleich Eichenfronten Küche Altbau.",
        mtime: old,
      },
    });

    const data: BrainPersistedData = {
      settings: { ...DEFAULT_SETTINGS, provider: "local" },
      notes: {},
      clusters: [],
      edges: [],
      savedAssociations: [],
      archivedPaths: [],
      archivedProjects: [],
      referencePaths: [],
      queue: [],
      lastClusteredAt: 0,
    };

    const engine = new BrainEngine(
      bridge,
      new LocalFallbackProvider(),
      data,
      async () => {}
    );

    const res = await engine.syncAll(now);
    expect(res.processed).toBe(3); // Excalidraw PNG companion is not double-indexed
    expect(res.failed).toBe(0);
    expect(res.clusters).toBeGreaterThanOrEqual(1);

    // Guarantee: ONLY _brain/ files and root _Today.md were written
    expect(writtenPaths.length).toBeGreaterThanOrEqual(3);
    for (const p of writtenPaths) {
      expect(p.startsWith("_brain/") || p === "_Today.md").toBe(true);
    }
    expect(files.has("_Today.md")).toBe(true);

    // Verify AGENT_RULES.md is generated and documents ZWP/ & precise/ vs Privat
    const rulesRaw = files.get("_brain/AGENT_RULES.md")?.content ?? "";
    expect(rulesRaw).toContain("`ZWP/`");
    expect(rulesRaw).toContain("`precise/`");
    expect(rulesRaw).toContain("_wkt/");

    // Verify Fokus.md & Aufgaben.md contain the urgent task
    const fokus = files.get("_brain/Fokus.md")?.content ?? "";
    expect(fokus).toContain("API-Schnittstelle mit Tom finalisieren");
    expect(fokus).toContain("2026-12-21");

    const aufgaben = files.get("_brain/Aufgaben.md")?.content ?? "";
    expect(aufgaben).toContain("API-Schnittstelle mit Tom finalisieren");
  });

  it("raises prominence as a task deadline approaches and lets dormant notes sink", () => {
    const now = Date.parse("2026-12-20T12:00:00Z");

    const urgentNote: IndexedNote = {
      path: "urgent.md",
      kind: "note",
      mtime: now - 10 * 86400_000,
      contentHash: "1",
      title: "Urgent",
      summary: "",
      transcriptOrOcr: null,
      entities: [],
      tasks: [{ text: "Abgabe", dueDate: "2026-12-21", done: false, tags: [], project: null }],
      explicitLinks: [],
      embedding: [1, 0],
      processedAt: now,
    };

    const dormantNote: IndexedNote = {
      ...urgentNote,
      path: "dormant.md",
      mtime: now - 30 * 86400_000,
      tasks: [],
    };

    const urgentProm = computeNoteProminence(urgentNote, now);
    const dormantProm = computeNoteProminence(dormantNote, now);

    expect(urgentProm.tier).toBe("urgent");
    expect(dormantProm.tier).toBe("dormant");
    expect(urgentProm.score).toBeGreaterThan(dormantProm.score);
  });

  it("parses - [ ] tasks with #tags, project, due date and toggles checkboxes cleanly", async () => {
    const { parseMarkdownTasks, toggleTaskInMarkdown } = await import("../src/tasks");
    const md = [
      "---",
      "projekt: ZWP",
      "---",
      "- [ ] Verteiler prüfen #revit #elektro 📅 2026-12-24",
      "- [ ] Angebot abstimmen #budget projekt:Atlas @2026-12-28",
    ].join("\n");

    const tasks = parseMarkdownTasks(md, "ZWP/Meeting.md");
    expect(tasks).toHaveLength(2);
    expect(tasks[0].text).toBe("Verteiler prüfen");
    expect(tasks[0].tags).toEqual(["revit", "elektro"]);
    expect(tasks[0].project).toBe("ZWP");
    expect(tasks[0].dueDate).toBe("2026-12-24");

    expect(tasks[1].project).toBe("Atlas");
    expect(tasks[1].tags).toEqual(["budget"]);
    expect(tasks[1].dueDate).toBe("2026-12-28");

    const toggled = toggleTaskInMarkdown(md, tasks[0]);
    expect(toggled).toContain("- [x] Verteiler prüfen #revit #elektro 📅 2026-12-24");
  });

  it("preserves stable cluster names via Jaccard overlap and weights manual links heavier", () => {
    const now = Date.parse("2026-12-20T12:00:00Z");
    const makeNote = (path: string, embedding: number[], explicitLinks: string[] = []): IndexedNote => ({
      path,
      kind: "note",
      mtime: now,
      contentHash: path,
      title: path,
      summary: path,
      transcriptOrOcr: null,
      entities: ["Atlas"],
      tasks: [],
      explicitLinks,
      embedding,
      processedAt: now,
    });

    const notes = [
      makeNote("a.md", [1, 0], ["b.md"]),
      makeNote("b.md", [0.95, 0.05]),
      makeNote("c.md", [0, 1]),
    ];

    const edges = buildGraphEdges(notes, 0.7, 3);
    const manualEdge = edges.find((e) => e.from === "a.md" && e.to === "b.md");
    expect(manualEdge?.type).toBe("manual");
    expect(manualEdge?.weight).toBe(1.0);

    const communities = detectCommunities(notes, edges);
    const prevClusters = [
      {
        id: "stable-1",
        name: "Projekt Atlas",
        summary: "Alt",
        notePaths: ["a.md", "b.md"],
        prominence: 0.8,
        tier: "active" as const,
      },
    ];

    const matched = matchStableClusters(
      communities,
      prevClusters,
      new Map(notes.map((n) => [n.path, n])),
      now
    );

    const atlasMatch = matched.find((m) => m.notePaths.includes("a.md"));
    expect(atlasMatch?.id).toBe("stable-1");
    expect(atlasMatch?.existingName).toBe("Projekt Atlas");
  });

  it("builds a task ego-graph with saved associations and shared-tag context", async () => {
    const { buildTaskSubgraph } = await import("../src/graph");
    const now = Date.parse("2026-12-20T12:00:00Z");
    const mk = (path: string, title: string, summary: string, entities: string[]): IndexedNote => ({
      path,
      kind: "note",
      mtime: now,
      contentHash: path,
      title,
      summary,
      transcriptOrOcr: null,
      entities,
      tasks: [],
      explicitLinks: [],
      embedding: [1, 0],
      processedAt: now,
    });

    const n1 = mk("src.md", "Meeting ZWP", "Verteiler Abstimmung", ["ZWP"]);
    const n2 = mk("linked.md", "Schaltplan", "Direkte Assoziation", ["Plan"]);
    const n3 = mk("tagmatch.md", "Revit Leitfaden", "Hinweise zu Revit und Verteiler", ["Revit"]);

    const edges = buildGraphEdges([n1, n2, n3], 0.99, 2, [
      { id: "a1", from: "src.md", to: "linked.md", reason: "Wichtiger Schaltplan", createdAt: now },
    ]);

    const sub = buildTaskSubgraph(
      "src.md",
      { text: "Verteiler prüfen", dueDate: "2026-12-24", done: false, tags: ["revit"], project: "ZWP" },
      new Map([n1, n2, n3].map((n) => [n.path, n])),
      edges
    );

    expect(sub.innerRing.some((r) => r.path === "linked.md" && r.isManual)).toBe(true);
    expect(sub.innerRing.some((r) => r.path === "tagmatch.md")).toBe(true);
  });

  it("combines explicit priority and due date into a rising internal effectivePriority", async () => {
    const { computeTaskEffectivePriority, parseMarkdownTasks } = await import("../src/tasks");
    const parsed = parseMarkdownTasks(
      "- [ ] Wichtiges Thema #revit prio:hoch 📅 2026-12-25\n- [ ] Kleinkram #low 📅 2026-12-25",
      "ZWP/Plan.md"
    );
    expect(parsed[0].priority).toBe("high");
    expect(parsed[1].priority).toBe("low");

    const dayFar = Date.parse("2026-12-10T12:00:00Z");
    const dayNear = Date.parse("2026-12-24T12:00:00Z");
    const dayDue = Date.parse("2026-12-25T12:00:00Z");

    const farScore = computeTaskEffectivePriority(parsed[1], dayFar).score;
    const nearScore = computeTaskEffectivePriority(parsed[1], dayNear).score;
    const dueScore = computeTaskEffectivePriority(parsed[1], dayDue).score;

    expect(nearScore).toBeGreaterThan(farScore);
    expect(dueScore).toBeGreaterThan(nearScore);
    expect(computeTaskEffectivePriority(parsed[0], dayNear).score).toBeGreaterThan(nearScore);
  });

  it("detects archived notes from frontmatter/folder and keeps their knowledge for associations without cluttering Fokus.md", async () => {
    const { detectArchivedNote } = await import("../src/engine");
    const { buildFokusMarkdown } = await import("../src/markdown");
    const now = Date.parse("2026-12-21T08:00:00Z");

    expect(detectArchivedNote("---\nstatus: abgeschlossen\n---\nText", "Vevin/M1.md")).toBe(true);
    expect(detectArchivedNote("Text", "Archiv/Alt.md")).toBe(true);
    expect(detectArchivedNote("Text", "Vevin/Aktiv.md")).toBe(false);

    const archivedNote: IndexedNote = {
      path: "Vevin/Milestone 1.0.md",
      kind: "note",
      mtime: now,
      contentHash: "a",
      title: "Milestone 1.0",
      summary: "Abgeschlossener Meilenstein",
      transcriptOrOcr: null,
      entities: ["Vevin"],
      tasks: [{ text: "Alte Checkliste", dueDate: "2026-12-21", done: false, tags: [], project: "Vevin" }],
      explicitLinks: [],
      archived: true,
      embedding: [1, 0],
      processedAt: now,
    };

    expect(computeNoteProminence(archivedNote, now).tier).toBe("dormant");
    const fokus = buildFokusMarkdown([], new Map([[archivedNote.path, archivedNote]]), "_brain", now);
    expect(fokus).not.toContain("Alte Checkliste");
  });

  it("connects notes via shared #tags and unresolved [[Breadcrumbs]] and generates Heute.md", async () => {
    const { extractNoteTags, extractLinksAndBreadcrumbs } = await import("../src/engine");
    const { buildHeuteMarkdown } = await import("../src/markdown");
    const now = Date.parse("2026-12-21T09:00:00Z");

    const mdA = "---\ntags: [revit, elektro]\n---\nMit [[Tom]] zu #verteiler gesprochen.";
    const mdB = "Notiz zu [[Tom]] und #verteiler Planung.";

    expect(extractNoteTags(mdA)).toEqual(["revit", "elektro", "verteiler"]);
    const linksA = extractLinksAndBreadcrumbs(mdA, ["a.md", "b.md"]);
    const linksB = extractLinksAndBreadcrumbs(mdB, ["a.md", "b.md"]);
    expect(linksA.breadcrumbs).toContain("Tom");
    expect(linksB.breadcrumbs).toContain("Tom");

    const mk = (
      path: string,
      tags: string[],
      breadcrumbs: string[],
      embedding: number[]
    ): IndexedNote => ({
      path,
      kind: "note",
      mtime: now,
      contentHash: path,
      title: path,
      summary: "Kurzfassung",
      transcriptOrOcr: null,
      entities: [],
      tags,
      breadcrumbs,
      tasks: [{ text: "Verteiler prüfen", dueDate: "2026-12-22", done: false, tags: ["revit"], project: "ZWP" }],
      explicitLinks: [],
      embedding,
      processedAt: now,
    });

    const nA = mk("a.md", ["revit", "verteiler"], ["Tom"], [1, 0, 0]);
    const nB = mk("b.md", [], ["Tom"], [0, 1, 0]);
    const nC = mk("c.md", ["verteiler"], [], [0, 0, 1]);
    const edges = buildGraphEdges([nA, nB, nC], 0.99, 3);
    expect(edges.some((e) => e.reason.includes("Breadcrumb"))).toBe(true);
    expect(edges.some((e) => e.reason.includes("Gemeinsame Tags"))).toBe(true);

    const heute = buildHeuteMarkdown([], new Map([[nA.path, nA]]), "_brain", now);
    expect(heute).toContain("# Heute");
    expect(heute).toContain("Verteiler prüfen");
  });

  it("prioritizes own thoughts over Clippings/reference notes and builds Topic Subgraphs", async () => {
    const { detectReferenceNote } = await import("../src/engine");
    const { buildTopicSubgraph } = await import("../src/graph");
    const now = Date.parse("2026-12-21T09:00:00Z");

    expect(detectReferenceNote("---\nsource: https://example.com\n---\nWeb article", "Note.md")).toBe(true);
    expect(detectReferenceNote("Playbook", "Clippings/Revit Article.md")).toBe(true);
    expect(detectReferenceNote("Mein eigener Gedanke", "ZWP/Idee.md")).toBe(false);

    const ownNote: IndexedNote = {
      path: "ZWP/Verteiler Idee.md",
      kind: "note",
      mtime: now,
      contentHash: "1",
      title: "Verteiler Idee",
      summary: "Eigenes Konzept für Revit Verteiler",
      transcriptOrOcr: null,
      entities: ["Revit", "Verteiler"],
      tags: ["revit"],
      tasks: [],
      explicitLinks: [],
      reference: false,
      embedding: [0.9, 0.1],
      processedAt: now,
    };

    const clippingNote: IndexedNote = {
      ...ownNote,
      path: "Clippings/Revit Blog.md",
      title: "Revit Blog",
      reference: true,
    };

    expect(computeNoteProminence(ownNote, now).score).toBeGreaterThan(
      computeNoteProminence(clippingNote, now).score
    );

    const topic = buildTopicSubgraph(
      "Neues Revit Verteiler Konzept",
      [0.95, 0.05],
      new Map([
        [ownNote.path, ownNote],
        [clippingNote.path, clippingNote],
      ])
    );
    expect(topic.innerRing[0].path).toBe("ZWP/Verteiler Idee.md");
  });

  it("detects Copilot (Kilian) delegated tasks, respects myName, prefix-free projectTags, and German dates", async () => {
    const { mergeTasks, parseMarkdownTasks } = await import("../src/tasks");

    const parsed = parseMarkdownTasks(
      "# Meeting\n- [ ] Verteiler prüfen #vevin 24.12.2026\n- [ ] Freigabe einholen @Max #ZWP 28.12.2026\n",
      "Inbox/Meeting.md",
      ["Vevin", "ZWP"]
    );
    expect(parsed[0].project).toBe("Vevin");
    expect(parsed[0].dueDate).toBe("2026-12-24");
    expect(parsed[0].waiting).toBe(false);
    expect(parsed[1].project).toBe("ZWP");
    expect(parsed[1].assignee).toBe("Max");
    expect(parsed[1].waiting).toBe(true);

    const merged = mergeTasks(
      [],
      [
        {
          text: "Versende die Einladung für den ersten Teamtermin am Donnerstag, 7. Januar 2027, und füge eine kurze Agenda hinzu. (Kilian)",
          dueDate: "2027-01-07",
          done: false,
          tags: [],
          project: null,
        },
        {
          text: "Architektur-Entwurf fertigstellen (Sascha)",
          dueDate: null,
          done: false,
          tags: [],
          project: null,
        },
      ],
      "Vevin",
      "Sascha"
    );
    expect(merged[0].assignee).toBe("Kilian");
    expect(merged[0].waiting).toBe(true);
    expect(merged[0].text.endsWith("(Kilian)")).toBe(false);
    expect(merged[1].assignee).toBeNull();
    expect(merged[1].waiting).toBe(false);
  });

  it("dynamically sorts @inbox notes into existing folders and leaves unsure notes safely in @inbox", async () => {
    const { pickDynamicFolderForInboxNote } = await import("../src/engine");
    const now = Date.parse("2026-12-21T12:00:00Z");
    const mk = (
      path: string,
      title: string,
      embedding: number[],
      tags: string[] = []
    ): IndexedNote => ({
      path,
      kind: "note",
      mtime: now,
      contentHash: path,
      title,
      summary: title,
      transcriptOrOcr: null,
      entities: [],
      tags,
      tasks: [],
      explicitLinks: [],
      embedding,
      processedAt: now,
    });

    const existing = [
      mk("ZWP/Vevin/Playbook.md", "Vevin Playbook", [1, 0, 0], ["Vevin", "Revit"]),
      mk("_wkt/Zyklus.md", "Trainingszyklus", [0, 1, 0], ["sport"]),
      mk("Privat/Rezepte/Pasta.md", "Pasta Rezept", [0, 0, 1], ["rezept"]),
    ];

    // 1. Direct sport match -> _wkt
    const sportInbox = mk("@inbox/2026-12-21 Beintraining.md", "Kniebeugen 4x5", [0.1, 0.2, 0.1], ["sport"]);
    expect(pickDynamicFolderForInboxNote(sportInbox, existing, "@inbox", "_brain")).toBe("_wkt");

    // 2. Dynamic embedding centroid match -> Privat/Rezepte (no explicit tag needed!)
    const recipeInbox = mk("@inbox/Lasagne.md", "Lasagne Idee", [0.02, 0.01, 0.99], []);
    expect(pickDynamicFolderForInboxNote(recipeInbox, existing, "@inbox", "_brain")).toBe("Privat/Rezepte");

    // 3. Unsure / brand-new topic -> returns null so it stays safely in @inbox
    const unsureInbox = mk("@inbox/Steuer.md", "Steuererklärung", [0.57, 0.57, 0.57], []);
    expect(pickDynamicFolderForInboxNote(unsureInbox, existing, "@inbox", "_brain")).toBeNull();
  });

  it("never indexes files inside the configured brainFolder (case/slash-insensitive) or brain_generated notes", async () => {
    const { classifyFile, isBrainGeneratedMarkdown } = await import("../src/engine");
    const paths = new Set([
      "Brain/Cluster/Vevin MCP Dokumentation.md",
      "brain/Heute.md",
      ".trash/Alte Notiz.md",
      "ZWP/Echte Notiz.md",
    ]);

    expect(
      classifyFile({ path: "Brain/Cluster/Vevin MCP Dokumentation.md", extension: "md", mtime: 1 }, "brain", paths)
    ).toBeNull();
    expect(
      classifyFile({ path: "brain/Heute.md", extension: "md", mtime: 1 }, "/Brain/", paths)
    ).toBeNull();
    expect(
      classifyFile({ path: ".trash/Alte Notiz.md", extension: "md", mtime: 1 }, "_brain", paths)
    ).toBeNull();
    expect(
      classifyFile({ path: "ZWP/Echte Notiz.md", extension: "md", mtime: 1 }, "brain", paths)
    ).toBe("note");

    expect(isBrainGeneratedMarkdown("---\nbrain_generated: true\ncluster_id: c1\n---\n# Test")).toBe(true);
    expect(isBrainGeneratedMarkdown("---\ntags: [vevin]\n---\n# Echte Notiz")).toBe(false);
  });

  it("inherits work/personal domain for files in Attachments/ and keeps unreferenced attachments neutral", async () => {
    const { buildAttachmentDomainMap, classifyDomainBucket, extractLinksAndBreadcrumbs } =
      await import("../src/engine");
    const now = Date.parse("2026-12-21T12:00:00Z");

    const allPaths = [
      "ZWP/AI/Vevin/Activitdy Dock/Plan.md",
      "Privat/Urlaub.md",
      "Attachments/Activity_Dock.png",
      "Attachments/Urlaub_Karte.jpg",
      "Attachments/Orphan_Shot.png",
    ];
    const workLinks = extractLinksAndBreadcrumbs("Siehe ![[Activity_Dock.png]]", allPaths).explicitLinks;
    expect(workLinks).toEqual(["Attachments/Activity_Dock.png"]);

    const mk = (path: string, explicitLinks: string[] = []): IndexedNote => ({
      path,
      kind: path.endsWith(".md") ? "note" : "image",
      mtime: now,
      contentHash: path,
      title: path,
      summary: path,
      transcriptOrOcr: null,
      entities: [],
      tasks: [],
      explicitLinks,
      embedding: [1, 0],
      processedAt: now,
    });

    const notes = [
      mk("ZWP/AI/Vevin/Activitdy Dock/Plan.md", workLinks),
      mk("Privat/Urlaub.md", ["Attachments/Urlaub_Karte.jpg"]),
      mk("Attachments/Activity_Dock.png"),
      mk("Attachments/Urlaub_Karte.jpg"),
      mk("Attachments/Orphan_Shot.png"),
    ];

    const attMap = buildAttachmentDomainMap(notes, ["ZWP", "precise"], "Attachments");
    expect(classifyDomainBucket("Attachments/Activity_Dock.png", ["ZWP", "precise"], "Attachments", attMap)).toBe("work");
    expect(classifyDomainBucket("Attachments/Urlaub_Karte.jpg", ["ZWP", "precise"], "Attachments", attMap)).toBe("personal");
    expect(classifyDomainBucket("Attachments/Orphan_Shot.png", ["ZWP", "precise"], "Attachments", attMap)).toBe("neutral");
  });
});
