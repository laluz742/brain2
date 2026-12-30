import { computeNoteProminence } from "./graph";
import { computeTaskEffectivePriority, formatPriorityLabel } from "./tasks";
import { ClusterInfo, GraphEdge, IndexedNote } from "./types";

export function sanitizeFilename(name: string): string {
  return name.replace(/[\\/:*?"<>|]/g, "-").replace(/\s+/g, " ").trim() || "Thema";
}

function formatIsoDate(nowMs: number): string {
  const d = new Date(nowMs);
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, "0");
  const day = String(d.getDate()).padStart(2, "0");
  return `${y}-${m}-${day}`;
}

/**
 * Generates _brain/Fokus.md:
 * Calm single-page overview of upcoming tasks (grouped/sorted by urgency) and active clusters.
 */
export function buildFokusMarkdown(
  clusters: ClusterInfo[],
  notesByPath: Map<string, IndexedNote>,
  brainFolder: string,
  nowMs: number,
  archivedPaths: Set<string> = new Set(),
  archivedProjects: Set<string> = new Set()
): string {
  const lines: string[] = [
    "---",
    "brain_generated: true",
    `updated: ${formatIsoDate(nowMs)}`,
    "---",
    "",
    "# Fokus",
    "",
    `> Automatisch aktualisiert am ${formatIsoDate(nowMs)} · [[${brainFolder}/Heute.md|Zur Tagesansicht]]`,
    "",
    "## Aufgaben nach Dringlichkeit",
    "",
  ];

  const clusterNameByPath = new Map<string, string>();
  for (const c of clusters) {
    for (const p of c.notePaths) clusterNameByPath.set(p, c.name);
  }

  const openTasks: Array<{
    text: string;
    dueDate: string | null;
    tags: string[];
    project: string | null;
    notePath: string;
    noteTitle: string;
    clusterName: string;
    effScore: number;
    prioLabel: string;
  }> = [];

  for (const note of notesByPath.values()) {
    if (note.archived || archivedPaths.has(note.path)) continue;
    const clusterName = clusterNameByPath.get(note.path) ?? "Ohne Cluster";
    for (const t of note.tasks) {
      if (t.done) continue;
      const proj = t.project || clusterName;
      if (archivedProjects.has(proj)) continue;
      const eff = computeTaskEffectivePriority(t, nowMs);
      openTasks.push({
        text: t.text,
        dueDate: t.dueDate,
        tags: t.tags ?? [],
        project: t.project ?? null,
        notePath: note.path,
        noteTitle: note.title,
        clusterName,
        effScore: eff.score,
        prioLabel: formatPriorityLabel(eff.basePriority),
      });
    }
  }

  openTasks.sort((a, b) => {
    if (b.effScore !== a.effScore) return b.effScore - a.effScore;
    return a.clusterName.localeCompare(b.clusterName);
  });

  if (openTasks.length === 0) {
    lines.push("_Keine offenen Aufgaben erkannt._", "");
  } else {
    for (const t of openTasks) {
      const due = t.dueDate ? ` · 📅 ${t.dueDate}` : "";
      const proj = t.project || t.clusterName;
      const tagStr = t.tags.length ? ` ${t.tags.map((g) => `#${g}`).join(" ")}` : "";
      lines.push(
        `- [ ] ${t.text}${tagStr}${due} · _${t.prioLabel} (${t.effScore})_ — _${proj}_ · [[${t.notePath}|${t.noteTitle}]]`
      );
    }
    lines.push("");
  }

  lines.push("## Themen-Cluster", "");

  const sortedClusters = [...clusters].sort((a, b) => b.prominence - a.prominence);
  for (const c of sortedClusters) {
    const label =
      c.tier === "urgent" ? "Fokus" : c.tier === "active" ? "Aktiv" : "Ruhend";
    const fileName = sanitizeFilename(c.name);
    lines.push(
      `- **[[${brainFolder}/Cluster/${fileName}|${c.name}]]** (${label}, ${c.notePaths.length} Einträge)${
        c.summary ? ` — ${c.summary}` : ""
      }`
    );
  }

  lines.push("");
  return lines.join("\n");
}

/**
 * Generates _brain/Heute.md:
 * Automatic daily briefing (top tasks by dynamic priority, active clusters, recent notes, saved associations).
 */
export function buildHeuteMarkdown(
  clusters: ClusterInfo[],
  notesByPath: Map<string, IndexedNote>,
  brainFolder: string,
  nowMs: number,
  archivedPaths: Set<string> = new Set(),
  archivedProjects: Set<string> = new Set()
): string {
  const isoToday = formatIsoDate(nowMs);
  const clusterNameByPath = new Map<string, string>();
  for (const c of clusters) {
    for (const p of c.notePaths) clusterNameByPath.set(p, c.name);
  }

  const openTasks: Array<{
    text: string;
    dueDate: string | null;
    project: string;
    notePath: string;
    noteTitle: string;
    effScore: number;
    prioLabel: string;
  }> = [];

  const recentNotes: IndexedNote[] = [];
  const sevenDaysAgo = nowMs - 7 * 24 * 60 * 60 * 1000;

  for (const note of notesByPath.values()) {
    if (note.archived || archivedPaths.has(note.path)) continue;
    const clusterName = clusterNameByPath.get(note.path) ?? "Allgemein";
    if (archivedProjects.has(clusterName)) continue;

    if (note.mtime >= sevenDaysAgo) {
      recentNotes.push(note);
    }
    for (const t of note.tasks) {
      if (t.done) continue;
      const proj = t.project || clusterName;
      if (archivedProjects.has(proj)) continue;
      const eff = computeTaskEffectivePriority(t, nowMs);
      openTasks.push({
        text: t.text,
        dueDate: t.dueDate,
        project: proj,
        notePath: note.path,
        noteTitle: note.title,
        effScore: eff.score,
        prioLabel: formatPriorityLabel(eff.basePriority),
      });
    }
  }

  openTasks.sort((a, b) => b.effScore - a.effScore);
  recentNotes.sort((a, b) => b.mtime - a.mtime);

  const lines: string[] = [
    "---",
    "brain_generated: true",
    `updated: ${isoToday}`,
    "---",
    "",
    `# Heute · ${isoToday}`,
    "",
    `> [[${brainFolder}/Fokus|Fokus]] · [[${brainFolder}/Aufgaben|Aufgaben]] · [[${brainFolder}/Synthese|Wochen-Synthese]]`,
    "",
    "## Was heute zählt (Top-Aufgaben)",
    "",
  ];

  if (openTasks.length === 0) {
    lines.push("_Keine offenen Aufgaben im Fokus._", "");
  } else {
    for (const t of openTasks.slice(0, 8)) {
      const due = t.dueDate ? ` · 📅 ${t.dueDate}` : "";
      lines.push(
        `- [ ] ${t.text}${due} · **${t.prioLabel} (${t.effScore})** — _${t.project}_ · [[${t.notePath}|${t.noteTitle}]]`
      );
    }
    lines.push("");
  }

  lines.push("## Zuletzt bewegt (7 Tage)", "");
  if (recentNotes.length === 0) {
    lines.push("_Keine neuen Notizen in den letzten 7 Tagen._", "");
  } else {
    for (const n of recentNotes.slice(0, 6)) {
      lines.push(`- **[[${n.path}|${n.title}]]**${n.summary ? ` — ${n.summary}` : ""}`);
    }
    lines.push("");
  }

  return lines.join("\n");
}


/**
 * Generates _brain/Aufgaben.md:
 * Complete structured task list grouped by project, showing #tags, due dates, and source note links.
 */
export function buildAufgabenMarkdown(
  clusters: ClusterInfo[],
  notesByPath: Map<string, IndexedNote>,
  brainFolder: string,
  nowMs: number,
  archivedPaths: Set<string> = new Set(),
  archivedProjects: Set<string> = new Set()
): string {
  const clusterNameByPath = new Map<string, string>();
  for (const c of clusters) {
    for (const p of c.notePaths) clusterNameByPath.set(p, c.name);
  }

  const byProject = new Map<
    string,
    Array<{
      text: string;
      done: boolean;
      dueDate: string | null;
      tags: string[];
      notePath: string;
      noteTitle: string;
    }>
  >();

  for (const note of notesByPath.values()) {
    if (note.archived || archivedPaths.has(note.path)) continue;
    const clusterName = clusterNameByPath.get(note.path) ?? "Allgemein";
    for (const t of note.tasks) {
      const proj = t.project || clusterName;
      if (archivedProjects.has(proj)) continue;
      const list = byProject.get(proj) ?? [];
      list.push({
        text: t.text,
        done: t.done,
        dueDate: t.dueDate,
        tags: t.tags ?? [],
        notePath: note.path,
        noteTitle: note.title,
      });
      byProject.set(proj, list);
    }
  }

  const lines: string[] = [
    "---",
    "brain_generated: true",
    `updated: ${formatIsoDate(nowMs)}`,
    "---",
    "",
    "# Aufgaben",
    "",
    `> Automatisch aktualisiert am ${formatIsoDate(nowMs)} · [[${brainFolder}/Fokus|Fokus]]`,
    "",
  ];

  if (byProject.size === 0) {
    lines.push("_Keine Aufgaben gefunden. Schreibe `- [ ] Aufgabe #thema` in eine beliebige Notiz._", "");
    return lines.join("\n");
  }

  const projectNames = Array.from(byProject.keys()).sort((a, b) => a.localeCompare(b));
  for (const proj of projectNames) {
    const tasks = byProject.get(proj)!;
    tasks.sort((a, b) => {
      if (a.done !== b.done) return a.done ? 1 : -1;
      if (a.dueDate && b.dueDate) return a.dueDate.localeCompare(b.dueDate);
      if (a.dueDate) return -1;
      if (b.dueDate) return 1;
      return a.text.localeCompare(b.text);
    });

    const openCount = tasks.filter((t) => !t.done).length;
    lines.push(`## ${proj} (${openCount} offen)`, "");
    for (const t of tasks) {
      const box = t.done ? "x" : " ";
      const tagStr = t.tags.length ? ` ${t.tags.map((g) => `#${g}`).join(" ")}` : "";
      const dueStr = t.dueDate ? ` · 📅 ${t.dueDate}` : "";
      lines.push(`- [${box}] ${t.text}${tagStr}${dueStr} — [[${t.notePath}|${t.noteTitle}]]`);
    }
    lines.push("");
  }

  return lines.join("\n");
}

/**
 * Generates _brain/Cluster/<Name>.md:
 * Contains cluster summary, open/done tasks, notes (including OCR/transcripts from
 * Excalidraw/images/audio so everything is searchable in Obsidian), and related links.
 */
export function buildClusterMarkdown(
  cluster: ClusterInfo,
  notesByPath: Map<string, IndexedNote>,
  edges: GraphEdge[],
  brainFolder: string,
  nowMs: number
): string {
  const notes = cluster.notePaths
    .map((p) => notesByPath.get(p))
    .filter((n): n is IndexedNote => Boolean(n))
    .sort((a, b) => computeNoteProminence(b, nowMs).score - computeNoteProminence(a, nowMs).score);

  const lines: string[] = [
    "---",
    "brain_generated: true",
    `cluster_id: ${cluster.id}`,
    `updated: ${formatIsoDate(nowMs)}`,
    "---",
    "",
    `# ${cluster.name}`,
    "",
    `> [[${brainFolder}/Fokus|← Fokus]] · [[${brainFolder}/Karte.canvas|Karte]]`,
    "",
  ];

  if (cluster.summary) {
    lines.push(cluster.summary, "");
  }

  // Tasks in this cluster
  const allTasks = notes.flatMap((n) =>
    n.tasks.map((t) => ({ ...t, notePath: n.path, noteTitle: n.title }))
  );

  if (allTasks.length > 0) {
    lines.push("## Aufgaben", "");
    allTasks.sort((a, b) => {
      if (a.done !== b.done) return a.done ? 1 : -1;
      if (a.dueDate && b.dueDate) return a.dueDate.localeCompare(b.dueDate);
      if (a.dueDate) return -1;
      if (b.dueDate) return 1;
      return 0;
    });
    for (const t of allTasks) {
      const box = t.done ? "x" : " ";
      const due = t.dueDate ? ` (${t.dueDate})` : "";
      lines.push(`- [${box}] ${t.text}${due} — [[${t.notePath}|${t.noteTitle}]]`);
    }
    lines.push("");
  }

  // Notes & extracted OCR / transcripts
  lines.push("## Inhalte", "");
  for (const n of notes) {
    const kindLabel = n.kind !== "note" ? ` · _${n.kind}_` : "";
    lines.push(`### [[${n.path}|${n.title}]]${kindLabel}`, "");
    if (n.summary) {
      lines.push(n.summary, "");
    }
    if (n.transcriptOrOcr) {
      lines.push(`> **Erkannter Text / Beschreibung:** ${n.transcriptOrOcr}`, "");
    }
  }

  // Connections touching this cluster
  const pathSet = new Set(cluster.notePaths);
  const relevantEdges = edges.filter((e) => pathSet.has(e.from) || pathSet.has(e.to));
  if (relevantEdges.length > 0) {
    lines.push("## Verbindungen", "");
    for (const e of relevantEdges.slice(0, 15)) {
      const a = notesByPath.get(e.from);
      const b = notesByPath.get(e.to);
      if (!a || !b) continue;
      const arrow = e.type === "manual" ? "↔" : "⇢";
      lines.push(
        `- [[${a.path}|${a.title}]] ${arrow} [[${b.path}|${b.title}]] — _${e.reason}_`
      );
    }
    lines.push("");
  }

  return lines.join("\n");
}

/**
 * Generates _brain/AGENT_RULES.md:
 * Live contract for external AI agents (Claude, Antigravity, Cursor, ChatGPT/Dot, MCP)
 * describing active projects, clusters, Inbox conventions, and Brain2's task syntax.
 */
export function buildAgentRulesMarkdown(
  clusters: ClusterInfo[],
  notesByPath: Map<string, IndexedNote>,
  brainFolder: string,
  nowMs: number,
  archivedProjects: Set<string> = new Set(),
  projectTags: string[] = [],
  workFolders: string[] = ["ZWP", "precise"],
  inboxFolder = "@inbox"
): string {
  const cleanInbox = inboxFolder.replace(/^\/+|\/+$/g, "").trim() || "@inbox";
  const cleanBrain = brainFolder.replace(/^\/+|\/+$/g, "").trim() || "_brain";
  const cleanWork = (workFolders.length > 0 ? workFolders : ["ZWP", "precise"])
    .map((f) => f.replace(/^\/+|\/+$/g, "").trim())
    .filter(Boolean);
  const workListMd = cleanWork.map((f) => `\`${f}/\``).join(" und ");
  const activeClusters = clusters
    .filter((c) => !archivedProjects.has(c.name))
    .sort((a, b) => b.prominence - a.prominence);

  const projectsSet = new Set<string>(projectTags);
  const tagsCount = new Map<string, number>();
  const folderStats = new Map<string, { count: number; tags: Map<string, number> }>();

  for (const n of notesByPath.values()) {
    if (n.archived) continue;
    for (const g of n.tags ?? []) {
      tagsCount.set(g, (tagsCount.get(g) ?? 0) + 1);
    }
    for (const t of n.tasks) {
      if (t.project && !archivedProjects.has(t.project)) {
        projectsSet.add(t.project);
      }
      for (const g of t.tags ?? []) {
        tagsCount.set(g, (tagsCount.get(g) ?? 0) + 1);
      }
    }

    const slashIdx = n.path.lastIndexOf("/");
    if (slashIdx > 0) {
      const folder = n.path.slice(0, slashIdx);
      const lowerF = folder.toLowerCase();
      if (
        !lowerF.startsWith(".") &&
        lowerF !== cleanBrain.toLowerCase() &&
        !lowerF.startsWith(`${cleanBrain.toLowerCase()}/`) &&
        lowerF !== cleanInbox.toLowerCase() &&
        !lowerF.startsWith(`${cleanInbox.toLowerCase()}/`) &&
        lowerF !== "clippings" &&
        !lowerF.startsWith("clippings/")
      ) {
        const entry = folderStats.get(folder) ?? { count: 0, tags: new Map<string, number>() };
        entry.count++;
        for (const g of n.tags ?? []) {
          const clean = g.trim();
          if (clean) entry.tags.set(clean, (entry.tags.get(clean) ?? 0) + 1);
        }
        folderStats.set(folder, entry);
      }
    }
  }

  const topTags = Array.from(tagsCount.entries())
    .sort((a, b) => b[1] - a[1])
    .slice(0, 20)
    .map(([tag]) => `#${tag}`);

  const lines: string[] = [
    "---",
    "brain_generated: true",
    `updated: ${formatIsoDate(nowMs)}`,
    "---",
    "",
    "# brain² – Regeln für KI-Agenten (Beruf & Privat)",
    "",
    `> Automatisch aktualisiert am ${formatIsoDate(nowMs)}. Dieses Second Brain trennt sauber zwischen **Beruf** (${workListMd}) und **Privat** (alles andere außerhalb von \`${cleanBrain}/\`).`,
    "",
    "## 1. Vault-Struktur & Ablageorte (WICHTIG)",
    `- **Inbox (\`${cleanInbox}/\`):** Standard-Eingang für schnelle Gedanken, Sprachnotizen oder unklare Themen. \`brain²\` sortiert Dateien aus \`${cleanInbox}/\` automatisch in passende **bestehende** Ordner (siehe Abschnitt 8). Bei Unsicherheit bleibt die Datei sicher in \`${cleanInbox}/\` — **niemals eigenmächtig neue Ordner erfinden ohne vorher zu fragen.**`,
    `- **Beruflich (${workListMd}):** \`ZWP/\` ist Hauptarbeit. \`precise/\` wird strukturell & visuell wie Arbeit behandelt (Projekte, Aufgaben, kühle 3D-Formen), aber im Bereich **Privat** eingegliedert.`,
    `- **Privat (alles andere außer \`${cleanBrain}/\`):** Alle übrigen Ordner und Notizen sind privat (warme Farben & runde 3D-Sphären) — z. B. Sport/Workouts (\`_wkt/\`), Familie, Liebe, Zuhause, Rezepte, Musik/Gitarre, Ziele, Urlaub.`,
    "- **Sport & Workouts (`_wkt/`):** Eigener Hauptzweig für schnellen Zugriff am iPhone. Workoutplanung, Trainings-Ergebnisse, Zyklen, Maximalwerte (PRs) und Entwicklung direkt unter `_wkt/` ablegen.",
    "- **Bestehende Notizen nicht blind überschreiben.** Vor dem Speichern per `brain2_search` prüfen, ob passende Notizen existieren, und per `[[Notiztitel]]` verlinken (oder `brain2_append_note` zum Anhängen nutzen).",
    "- **Schlichte Nomenklatur (Dateinamen):**",
    "  - **Zeitbezogen** (Meetings, Workouts, Tagesnotizen, schnelle Inbox-Gedanken): `YYYY-MM-DD Kurzer Titel.md` (z. B. `2026-12-21 Jour fixe Vevin.md`, `2026-12-21 Beintraining.md`).",
    "  - **Zeitloses Wissen** (Konzepte, Rezepte, Ideen, Nachschlage-Notizen): kurzer, sprechender Titel **ohne** Datum und **ohne** Projekt-Präfix (z. B. `Spannungsfall in Revit.md`, `Südtirol Seiser Alm.md` — bei `brain2_capture` einfach `evergreen: true` setzen). Kontext kommt über Ordner, `#Tags` und `[[Links]]`.",
    "- **Kein Projekt-/Aufgaben-Zwang im Privaten:** Ideen, Rezepte, Song-Skizzen, Momente oder Trainings-Logs brauchen weder Projekt noch Aufgaben — passende `#Tags` reichen.",
    `- **Aktuelles Briefing lesen:** Für den Tagesfokus zuerst \`_Today.md\` (bzw. \`${cleanBrain}/Heute.md\`) und die Wochen-Synthesen \`${cleanBrain}/Synthese_Arbeit.md\` / \`${cleanBrain}/Synthese_Privat.md\` lesen.`,
    "",
    "## 2. Hinweise für Sport & weitere private Bereiche",
    "- **Sport, Workouts & Entwicklung (`_wkt/`, `#sport`, `#training`, `#zyklus`, `#pr`):**",
    "  - Trainingsplanung, Einheiten, Zyklen und Maximalwerte (PRs) mit Datum (`YYYY-MM-DD`) und klaren, auswertbaren Zahlen (Übung · Gewicht · Sätze×Wdh. · Notiz) als kompakte Liste oder Tabelle ablegen.",
    "  - Neue Einheiten per `[[Trainingszyklus ...]]` verknüpfen, damit Fortschritte & Trends über Wochen auswertbar bleiben.",
    "- **Weitere private Themen:** Familie/Tochter, Liebe, Zuhause, Rezepte, Musik/Gitarre, Ziele, Urlaub — frei nach Bedarf mit natürlichen `#Tags`.",
    "",
    `## 3. Notiz-Vorlage für neue Einträge (\`${cleanInbox}/\`)`,
    "Kein YAML-Header und keine doppelte `# Titel`-Zeile oben (Obsidian zeigt den Dateinamen bereits als Titel) – einfach `#tags`, Inhalt und Metadaten dezent ganz unten:",
    "```markdown",
    "#lebensbereich #thema",
    "",
    "Knappe Zusammenfassung, Idee, Rezept oder Trainings-Log.",
    "",
    "## Verknüpfungen (optional)",
    "- [[Bestehende Notiz]]",
    "",
    "## Aufgaben (nur wenn wirklich Handlungsbedarf besteht)",
    "- [ ] Eigene Aufgabe #ProjektTag prio:hoch 2026-12-24",
    "- [ ] Delegierte Aufgabe @Kilian #ProjektTag 2027-01-07",
    "",
    "---",
    "*Erstellt: YYYY-MM-DD · Quelle: dot*",
    "```",
    "",
    "## 4. Aufgaben- & Delegations-Syntax (von Brain2 erkannt)",
    "- Eigene Aufgabe: `- [ ] Aufgabentext #ProjektTag #thema prio:hoch 2026-12-24` (auch deutsches Datum `24.12.2026` oder `@2026-12-24`)",
    "- Delegiert / Wartet auf andere Person: `@Name` (z. B. `@Kilian`) oder `(Name)` am Ende oder `#warten` → landet automatisch im Filter **Warten auf** statt in der eigenen Tagesliste.",
    "- Priorität: `prio:hoch` / `prio:mittel` / `prio:niedrig`",
    "",
    "## 5. Aktive Themen-Cluster (Live-Stand)",
    "",
  ];

  if (activeClusters.length === 0) {
    lines.push("_Noch keine Cluster aufgebaut._", "");
  } else {
    for (const c of activeClusters) {
      const tier = c.tier === "urgent" ? "Fokus" : c.tier === "active" ? "Aktiv" : "Ruhend";
      lines.push(
        `- **${c.name}** (${tier}, ${c.notePaths.length} Notizen)${c.summary ? ` — ${c.summary}` : ""}`
      );
    }
    lines.push("");
  }

  if (projectsSet.size > 0) {
    lines.push("## 6. Bekannte Projekte (als #Tag nutzbar)", "");
    lines.push(
      Array.from(projectsSet)
        .sort((a, b) => a.localeCompare(b))
        .map((p) => `- \`#${p}\``)
        .join("\n"),
      ""
    );
  }

  if (topTags.length > 0) {
    lines.push("## 7. Häufige #Tags im Vault", "");
    lines.push(topTags.join(" · "), "");
  }

  if (folderStats.size > 0) {
    lines.push("## 8. Bestehende Zielordner im Vault (Dynamische Sortier-Karte)", "");
    lines.push(
      `Nutze diese vorhandenen Ordner beim Einsortieren aus \`${cleanInbox}/\` oder direkten Ablegen (keine neuen Ordner ohne Rückfrage anlegen):`,
      ""
    );
    const sortedFolders = Array.from(folderStats.entries()).sort((a, b) =>
      a[0].localeCompare(b[0])
    );
    for (const [folder, info] of sortedFolders) {
      const fTags = Array.from(info.tags.entries())
        .sort((a, b) => b[1] - a[1])
        .slice(0, 4)
        .map(([t]) => `#${t}`);
      lines.push(
        `- \`${folder}/\` (${info.count} Notizen)${fTags.length ? ` — ${fTags.join(", ")}` : ""}`
      );
    }
    lines.push("");
  }

  return lines.join("\n");
}

