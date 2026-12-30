#!/usr/bin/env node
/**
 * brain2-mcp — Zero-dependency local MCP (Model Context Protocol) server for Brain2 / Obsidian.
 *
 * Usage:
 *   node mcp-server/index.mjs --vault "/path/to/ObsidianVault"
 *   (or set BRAIN2_VAULT_PATH="/path/to/ObsidianVault")
 *
 * Transport: Standard MCP JSON-RPC 2.0 over stdio (newline-delimited JSON).
 * Safe by design: never overwrites existing user notes; writes new agent notes into Inbox/.
 */

import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import readline from "node:readline";
import { handleAlexaRequest, startNightlyShoppingCleanup } from "./alexa.mjs";
import { HealthCache } from "./health/cache.mjs";
import { createHealthHttpRouter } from "./health/ingest.mjs";
import { completeWorkoutSession } from "./health/workouts.mjs";

const HEALTH_PRIVATE_PREFIX = "privat/health";

function isHealthPrivatePath(relPath) {
  const lower = String(relPath || "").replace(/\\/g, "/").replace(/^\/+/, "").toLowerCase();
  return lower === HEALTH_PRIVATE_PREFIX || lower.startsWith(`${HEALTH_PRIVATE_PREFIX}/`);
}

function stripBrain2HealthBlock(markdown) {
  return String(markdown || "").replace(
    /<!--\s*brain2-health:start\s*-->[\s\S]*?<!--\s*brain2-health:end\s*-->/gi,
    "<!-- brain2-health:redacted -->"
  );
}

function parseArgs(argv) {
  let vaultPath = process.env.BRAIN2_VAULT_PATH || "";
  let brainFolder = process.env.BRAIN2_BRAIN_FOLDER || "";
  let inboxFolder = process.env.BRAIN2_INBOX_FOLDER || "";
  let httpMode = process.env.BRAIN2_HTTP === "1" || process.env.BRAIN2_HTTP === "true";
  let host = process.env.BRAIN2_HOST || "127.0.0.1";
  let port = Number(process.env.BRAIN2_PORT || 8787);
  let apiToken = process.env.BRAIN2_API_TOKEN || "";
  let publicUrl = process.env.BRAIN2_PUBLIC_URL || "";
  let healthEnabled =
    process.env.BRAIN2_HEALTH_ENABLED === "1" || process.env.BRAIN2_HEALTH_ENABLED === "true";
  let healthIngestToken = process.env.BRAIN2_HEALTH_INGEST_TOKEN || "";
  let healthMcpToken = process.env.BRAIN2_HEALTH_MCP_TOKEN || "";
  let healthCacheDir = process.env.BRAIN2_HEALTH_CACHE_DIR || "";
  let healthTimezone = process.env.BRAIN2_HEALTH_TIMEZONE || "Europe/Berlin";

  for (let i = 2; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--vault" && argv[i + 1]) {
      vaultPath = argv[++i];
    } else if (arg === "--brain-folder" && argv[i + 1]) {
      brainFolder = argv[++i];
    } else if (arg === "--inbox-folder" && argv[i + 1]) {
      inboxFolder = argv[++i];
    } else if (arg === "--http") {
      httpMode = true;
    } else if (arg === "--host" && argv[i + 1]) {
      host = argv[++i];
    } else if (arg === "--port" && argv[i + 1]) {
      port = Number(argv[++i]) || 8787;
    } else if (arg === "--token" && argv[i + 1]) {
      apiToken = argv[++i];
    } else if (arg === "--public-url" && argv[i + 1]) {
      publicUrl = argv[++i];
    } else if (arg === "--health-enabled") {
      healthEnabled = true;
    } else if (arg === "--health-ingest-token" && argv[i + 1]) {
      healthIngestToken = argv[++i];
    } else if (arg === "--health-mcp-token" && argv[i + 1]) {
      healthMcpToken = argv[++i];
    } else if (arg === "--health-cache-dir" && argv[i + 1]) {
      healthCacheDir = argv[++i];
    } else if (arg === "--health-timezone" && argv[i + 1]) {
      healthTimezone = argv[++i];
    }
  }
  return {
    vaultPath: vaultPath ? path.resolve(vaultPath) : "",
    brainFolder: brainFolder.replace(/^\/+|\/+$/g, ""),
    inboxFolder: inboxFolder.replace(/^\/+|\/+$/g, ""),
    httpMode,
    host,
    port,
    apiToken: apiToken.trim(),
    publicUrl: publicUrl.replace(/\/+$/, ""),
    healthEnabled,
    healthIngestToken: healthIngestToken.trim(),
    healthMcpToken: healthMcpToken.trim(),
    healthCacheDir: healthCacheDir.trim(),
    healthTimezone: healthTimezone.trim() || "Europe/Berlin",
  };
}

const CONFIG = parseArgs(process.argv);

function getActiveInboxFolder() {
  if (CONFIG.inboxFolder) return CONFIG.inboxFolder;
  const brainData = loadBrainIndex();
  const fromSettings = brainData?.settings?.inboxFolder;
  if (typeof fromSettings === "string" && fromSettings.trim()) {
    return fromSettings.replace(/^\/+|\/+$/g, "").trim();
  }
  return "@inbox";
}

function getActiveBrainFolder(brainData = null) {
  if (CONFIG.brainFolder) return CONFIG.brainFolder;
  const data = brainData ?? loadBrainIndex();
  const fromSettings = data?.settings?.brainFolder;
  if (typeof fromSettings === "string" && fromSettings.trim()) {
    return fromSettings.replace(/^\/+|\/+$/g, "").trim();
  }
  // Auto-detect configured brain folder in vault (e.g. if .obsidian/plugins/brain2/data.json is not synced)
  if (CONFIG.vaultPath && fs.existsSync(CONFIG.vaultPath)) {
    try {
      const entries = fs.readdirSync(CONFIG.vaultPath, { withFileTypes: true });
      for (const entry of entries) {
        if (!entry.isDirectory() || entry.name.startsWith(".")) continue;
        const dirPath = path.join(CONFIG.vaultPath, entry.name);
        if (
          fs.existsSync(path.join(dirPath, "AGENT_RULES.md")) ||
          fs.existsSync(path.join(dirPath, "Heute.md")) ||
          fs.existsSync(path.join(dirPath, "Synthese_Arbeit.md")) ||
          fs.existsSync(path.join(dirPath, "Synthese.md"))
        ) {
          return entry.name;
        }
      }
    } catch {
      // ignore read errors
    }
  }
  return "_brain";
}

function ensureVaultConfigured() {
  if (!CONFIG.vaultPath) {
    throw new Error(
      "Kein Vault-Pfad konfiguriert. Starte den Server mit --vault \"/Pfad/zum/ObsidianVault\" oder setze BRAIN2_VAULT_PATH."
    );
  }
  if (!fs.existsSync(CONFIG.vaultPath)) {
    throw new Error(`Vault-Ordner nicht gefunden: ${CONFIG.vaultPath}`);
  }
}

function resolveInsideVault(relPath) {
  ensureVaultConfigured();
  const normalized = path.normalize(relPath).replace(/^(\.\.(\/|\\|$))+/, "");
  const full = path.resolve(CONFIG.vaultPath, normalized);
  if (!full.startsWith(CONFIG.vaultPath)) {
    throw new Error(`Ungültiger Pfad außerhalb des Vaults: ${relPath}`);
  }
  return full;
}

function readTextIfExists(relPath) {
  try {
    const full = resolveInsideVault(relPath);
    if (!fs.existsSync(full)) return null;
    return fs.readFileSync(full, "utf8");
  } catch {
    return null;
  }
}

function sanitizeFilename(name) {
  return (
    String(name || "Notiz")
      .replace(/[\\/:*?"<>|]/g, "-")
      .replace(/\s+/g, " ")
      .trim()
      .slice(0, 90) || "Notiz"
  );
}

function todayIso() {
  const d = new Date();
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, "0");
  const day = String(d.getDate()).padStart(2, "0");
  return `${y}-${m}-${day}`;
}

function walkMarkdownFiles(dir, baseDir, out = [], brainFolder = null) {
  const activeBrain = brainFolder ?? getActiveBrainFolder();
  let entries;
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return out;
  }
  for (const entry of entries) {
    if (entry.name.startsWith(".")) continue;
    const full = path.join(dir, entry.name);
    const rel = path.relative(baseDir, full).replace(/\\/g, "/");
    if (entry.isDirectory()) {
      if (rel === activeBrain || isHealthPrivatePath(rel)) continue;
      walkMarkdownFiles(full, baseDir, out, activeBrain);
    } else if (entry.isFile() && entry.name.toLowerCase().endsWith(".md")) {
      if (isHealthPrivatePath(rel)) continue;
      out.push({ full, rel });
    }
  }
  return out;
}

function loadBrainIndex() {
  try {
    const dataPath = path.join(
      CONFIG.vaultPath,
      ".obsidian",
      "plugins",
      "brain2",
      "data.json"
    );
    if (!fs.existsSync(dataPath)) return null;
    return JSON.parse(fs.readFileSync(dataPath, "utf8"));
  } catch {
    return null;
  }
}

function handleBriefing(args) {
  ensureVaultConfigured();
  const brainFolder = getActiveBrainFolder();
  const includeSynthesis = args?.include_synthesis !== false;
  const domain =
    args?.domain === "work" || args?.domain === "personal" ? args.domain : "all";
  const parts = [];

  const heute =
    readTextIfExists("_Today.md") ?? readTextIfExists(`${brainFolder}/Heute.md`);
  if (heute) parts.push(heute.trim());

  const fokus = readTextIfExists(`${brainFolder}/Fokus.md`);
  if (fokus && !heute) parts.push(fokus.trim());

  if (includeSynthesis) {
    const synthWork = readTextIfExists(`${brainFolder}/Synthese_Arbeit.md`);
    const synthPriv = readTextIfExists(`${brainFolder}/Synthese_Privat.md`);
    const synthAll = readTextIfExists(`${brainFolder}/Synthese.md`);

    if (domain === "work") {
      if (synthWork) parts.push("---\n\n" + synthWork.trim());
      else if (synthAll) parts.push("---\n\n" + synthAll.trim());
    } else if (domain === "personal") {
      if (synthPriv) parts.push("---\n\n" + synthPriv.trim());
      else if (synthAll) parts.push("---\n\n" + synthAll.trim());
    } else {
      if (synthWork) parts.push("---\n\n" + synthWork.trim());
      if (synthPriv) parts.push("---\n\n" + synthPriv.trim());
      if (!synthWork && !synthPriv && synthAll) parts.push("---\n\n" + synthAll.trim());
    }
  }

  if (parts.length === 0) {
    return `Noch kein _Today.md oder ${brainFolder}/Heute.md vorhanden. Öffne brain² in Obsidian und klicke einmal auf 'Aktualisieren'.`;
  }
  return parts.join("\n\n");
}

function handleReadNote(args) {
  ensureVaultConfigured();
  const notePath = String(args?.note_path || "").replace(/^\/+/, "").replace(/\\/g, "/").trim();
  if (!notePath) {
    throw new Error("`note_path` ist erforderlich.");
  }
  const lower = notePath.toLowerCase();
  if (
    lower.startsWith(".obsidian/") ||
    lower === ".obsidian" ||
    lower.startsWith(".trash/") ||
    lower === ".trash" ||
    isHealthPrivatePath(notePath)
  ) {
    throw new Error(`System-/Health-Pfad darf über allgemeine Tools nicht gelesen werden: ${notePath}`);
  }
  const fullPath = resolveInsideVault(notePath);
  if (!fs.existsSync(fullPath) || !fs.statSync(fullPath).isFile()) {
    throw new Error(`Notiz nicht gefunden: ${notePath}`);
  }
  const raw = stripBrain2HealthBlock(fs.readFileSync(fullPath, "utf8"));
  const maxChars = 24000;
  if (raw.length > maxChars) {
    return `${raw.slice(0, maxChars)}\n\n[… gekürzt nach ${maxChars} Zeichen]`;
  }
  return raw;
}

function handleRules() {
  ensureVaultConfigured();
  const brainFolder = getActiveBrainFolder();
  const rules = readTextIfExists(`${brainFolder}/AGENT_RULES.md`);
  if (rules) return rules;
  return [
    "# Brain2 Agent Rules (Fallback)",
    `- Lege neue Notizen in \`${getActiveInboxFolder()}/YYYY-MM-DD Titel.md\` ab.`,
    "- Aufgaben-Format: `- [ ] Text #tag prio:hoch projekt:Name 📅 YYYY-MM-DD`",
    "- Bestehende Notizen nicht überschreiben.",
  ].join("\n");
}

function matchesDomainForMcp(relPath, domain, brainData) {
  if (domain === "all") return true;
  const lower = relPath.replace(/^\/+/, "").toLowerCase();
  if (lower === "clippings" || lower.startsWith("clippings/")) return false;
  const brainDir = getActiveBrainFolder(brainData).toLowerCase();
  if (lower === brainDir || lower.startsWith(`${brainDir}/`)) return false;

  const isPrecise = lower === "precise" || lower.startsWith("precise/");
  const workFolders = (brainData?.settings?.workFolders || ["ZWP", "precise"])
    .map((f) => String(f).replace(/^\/+|\/+$/g, "").trim().toLowerCase())
    .filter(Boolean);
  const inWorkFolder = workFolders.some((wf) => lower === wf || lower.startsWith(`${wf}/`));
  const inPrivatBucket = isPrecise || !inWorkFolder;
  return domain === "personal" ? inPrivatBucket : !inPrivatBucket;
}

function handleSearch(args) {
  ensureVaultConfigured();
  const query = String(args?.query || "").trim().toLowerCase();
  const folderFilter = args?.folder
    ? String(args.folder).replace(/^\/+|\/+$/g, "").trim()
    : "";
  const domain =
    args?.domain === "work" || args?.domain === "personal" ? args.domain : "all";
  const limit = Math.max(1, Math.min(25, Number(args?.limit) || 8));

  // Without query: list newest notes in `folder` (or entire vault)
  if (!query) {
    return handleListNotes({ folder: folderFilter, limit: Math.max(limit, 15) });
  }

  const terms = query
    .split(/\s+/)
    .map((t) => t.replace(/^#/, ""))
    .filter((t) => t.length >= 2);
  if (terms.length === 0) return "Suchbegriff zu kurz.";

  const brainData = loadBrainIndex();
  const indexedNotes = brainData?.notes || {};
  const edges = Array.isArray(brainData?.edges) ? brainData.edges : [];
  const folderPrefixLower = folderFilter ? `${folderFilter.toLowerCase()}/` : "";

  const neighborsByPath = new Map();
  for (const e of edges) {
    if (!e?.from || !e?.to) continue;
    if (!neighborsByPath.has(e.from)) neighborsByPath.set(e.from, []);
    if (!neighborsByPath.has(e.to)) neighborsByPath.set(e.to, []);
    neighborsByPath.get(e.from).push({ path: e.to, weight: e.weight || 0.5 });
    neighborsByPath.get(e.to).push({ path: e.from, weight: e.weight || 0.5 });
  }

  const matchesScope = (relPath) => {
    if (isHealthPrivatePath(relPath)) return false;
    if (folderPrefixLower && !relPath.toLowerCase().startsWith(folderPrefixLower)) {
      return false;
    }
    return matchesDomainForMcp(relPath, domain, brainData);
  };

  const scoredByPath = new Map();

  // 1. Fast Index-First pass (~1ms from data.json)
  for (const [rel, meta] of Object.entries(indexedNotes)) {
    if (!meta || !matchesScope(rel)) continue;
    const title = meta.title || path.basename(rel, ".md");
    const summary = meta.summary || "";
    const tags = (meta.tags || []).join(" ");
    const entities = (meta.entities || []).join(" ");
    const tasksText = (meta.tasks || []).map((t) => t.text || "").join(" ");
    const hayTitle = `${title} ${rel} ${tags} ${entities}`.toLowerCase();
    const hayBody = `${summary}\n${tasksText}`.toLowerCase();

    let score = 0;
    for (const term of terms) {
      if (hayTitle.includes(term)) score += 4;
      if (hayBody.includes(term)) score += 2;
    }
    if (score === 0) continue;

    const openTasks = (meta.tasks || [])
      .filter((t) => !t.done)
      .slice(0, 3)
      .map((t) => t.text);
    const linked = (neighborsByPath.get(rel) || [])
      .sort((a, b) => b.weight - a.weight)
      .slice(0, 3)
      .map((n) => indexedNotes[n.path]?.title || path.basename(n.path, ".md"));

    scoredByPath.set(rel, {
      rel,
      title,
      score,
      tags: meta.tags || [],
      snippet: summary || (openTasks[0] ? `Aufgabe: ${openTasks[0]}` : ""),
      openTasks,
      linked,
    });
  }

  // 2. Always include fresh files in active Inbox (even before Obsidian indexes them)
  const activeInbox = getActiveInboxFolder();
  const inboxFullDir = resolveInsideVault(activeInbox);
  if (fs.existsSync(inboxFullDir) && fs.statSync(inboxFullDir).isDirectory()) {
    for (const f of walkMarkdownFiles(inboxFullDir, CONFIG.vaultPath)) {
      if (scoredByPath.has(f.rel) || !matchesScope(f.rel)) continue;
      let content = "";
      try {
        content = fs.readFileSync(f.full, "utf8");
      } catch {
        continue;
      }
      const title = path.basename(f.rel, ".md");
      const hay = `${title}\n${content}`.toLowerCase();
      let score = 0;
      for (const term of terms) {
        if (title.toLowerCase().includes(term)) score += 4;
        if (hay.includes(term)) score += 2;
      }
      if (score === 0) continue;
      const idx = hay.indexOf(terms[0]);
      const snippet =
        idx >= 0
          ? content.slice(Math.max(0, idx - 60), idx + 140).replace(/\s+/g, " ").trim()
          : content.slice(0, 160).replace(/\s+/g, " ").trim();
      scoredByPath.set(f.rel, {
        rel: f.rel,
        title,
        score,
        tags: [],
        snippet,
        openTasks: [],
        linked: [],
      });
    }
  }

  // 3. Full-text disk fallback ONLY if index + inbox yielded fewer than `limit` hits
  if (scoredByPath.size < limit) {
    const startDir = folderFilter ? resolveInsideVault(folderFilter) : CONFIG.vaultPath;
    if (fs.existsSync(startDir) && fs.statSync(startDir).isDirectory()) {
      for (const f of walkMarkdownFiles(startDir, CONFIG.vaultPath)) {
        if (scoredByPath.has(f.rel) || !matchesScope(f.rel)) continue;
        let content = "";
        try {
          content = fs.readFileSync(f.full, "utf8");
        } catch {
          continue;
        }
        const meta = indexedNotes[f.rel];
        const title = meta?.title || path.basename(f.rel, ".md");
        const hayBody = content.toLowerCase();
        let score = 0;
        for (const term of terms) {
          if (title.toLowerCase().includes(term)) score += 3;
          if (hayBody.includes(term)) score += 1;
        }
        if (score === 0) continue;
        const idx = hayBody.indexOf(terms[0]);
        const snippet =
          meta?.summary ||
          (idx >= 0
            ? content.slice(Math.max(0, idx - 60), idx + 140).replace(/\s+/g, " ").trim()
            : "");
        scoredByPath.set(f.rel, {
          rel: f.rel,
          title,
          score,
          tags: meta?.tags || [],
          snippet,
          openTasks: [],
          linked: [],
        });
      }
    }
  }

  const scored = Array.from(scoredByPath.values()).sort((a, b) => b.score - a.score);
  if (scored.length === 0) {
    return `Keine Treffer für „${args.query}“ gefunden.`;
  }

  return scored
    .slice(0, limit)
    .map((s) => {
      const tagStr = s.tags.length ? ` [${s.tags.map((t) => `#${t}`).join(" ")}]` : "";
      const extras = [];
      if (s.snippet) extras.push(`  ${s.snippet}`);
      if (s.openTasks.length) extras.push(`  Offen: ${s.openTasks.join(" · ")}`);
      if (s.linked.length) extras.push(`  Verknüpft: ${s.linked.map((l) => `[[${l}]]`).join(", ")}`);
      return `- **${s.title}** (\`${s.rel}\`)${tagStr}${extras.length ? `\n${extras.join("\n")}` : ""}`;
    })
    .join("\n");
}

function handleCapture(args) {
  ensureVaultConfigured();
  const title = String(args?.title || "").trim();
  const content = String(args?.content || "").trim();
  if (!title || !content) {
    throw new Error("`title` und `content` sind Pflichtfelder.");
  }

  const project = args?.project ? String(args.project).trim() : "";
  const tags = Array.isArray(args?.tags)
    ? args.tags.map((t) => String(t).replace(/^#/, "").trim()).filter(Boolean)
    : [];
  const role =
    args?.role === "reference" || args?.role === "archived" ? args.role : "active";
  const source = args?.source ? String(args.source).trim() : "agent";
  const folder = args?.folder
    ? String(args.folder).replace(/^\/+|\/+$/g, "")
    : getActiveInboxFolder();
  if (isHealthPrivatePath(folder) || folder.toLowerCase().startsWith(".obsidian") || folder.toLowerCase().startsWith(".trash")) {
    throw new Error(`System-/Health-Ordner darf über brain2_capture nicht beschrieben werden: ${folder}`);
  }
  const links = Array.isArray(args?.links)
    ? args.links.map((l) => String(l).trim()).filter(Boolean)
    : [];
  const tasks = Array.isArray(args?.tasks) ? args.tasks : [];

  const targetDir = resolveInsideVault(folder);
  fs.mkdirSync(targetDir, { recursive: true });

  const datePrefix = todayIso();
  const isEvergreen = Boolean(args?.evergreen);
  const cleanTitle = sanitizeFilename(title);
  const hasDateAlready = /^\d{4}-\d{2}-\d{2}\b/.test(cleanTitle);
  const baseName = isEvergreen || hasDateAlready ? cleanTitle : `${datePrefix} ${cleanTitle}`;
  let relPath = `${folder}/${baseName}.md`;
  let fullPath = resolveInsideVault(relPath);
  let counter = 2;
  while (fs.existsSync(fullPath)) {
    relPath = `${folder}/${baseName} (${counter++}).md`;
    fullPath = resolveInsideVault(relPath);
  }

  const body = [];
  if (tags.length > 0) {
    body.push(tags.map((t) => `#${t}`).join(" "), "");
  }
  body.push(content, "");

  if (tasks.length > 0) {
    body.push("## Aufgaben", "");
    for (const t of tasks) {
      if (typeof t === "string") {
        body.push(`- [ ] ${t}`);
      } else if (t && typeof t === "object" && t.text) {
        const parts = [`- [ ] ${String(t.text).trim()}`];
        if (Array.isArray(t.tags)) {
          for (const g of t.tags) {
            const clean = String(g).replace(/^#/, "").trim();
            if (clean) parts.push(`#${clean}`);
          }
        }
        if (t.priority === "high" || t.priority === "hoch") parts.push("prio:hoch");
        else if (t.priority === "low" || t.priority === "niedrig") parts.push("prio:niedrig");
        const taskProj = t.project || project;
        if (taskProj) parts.push(`projekt:${taskProj}`);
        if (t.due_date) parts.push(`📅 ${t.due_date}`);
        body.push(parts.join(" "));
      }
    }
    body.push("");
  }

  if (links.length > 0) {
    body.push("## Verknüpfungen", "");
    for (const l of links) {
      const clean = l.replace(/^\[\[|\]\]$/g, "");
      body.push(`- [[${clean}]]`);
    }
    body.push("");
  }

  const metaParts = [`Erstellt: ${datePrefix}`, `Quelle: ${source}`];
  if (project) metaParts.push(`Projekt: ${project}`);
  if (role !== "active") metaParts.push(`Rolle: ${role}`);
  body.push("---", `*${metaParts.join(" · ")}*`, "");

  fs.writeFileSync(fullPath, body.join("\n"), "utf8");
  return `Notiz erfolgreich gespeichert unter \`${relPath}\`. Brain2 indiziert und verknüpft sie beim nächsten Sync automatisch.`;
}

function handleCompleteTask(args) {
  ensureVaultConfigured();
  const notePath = assertUserNotePath(args?.note_path, "note_path");
  const taskQuery = String(args?.task_query || "").trim().toLowerCase();
  if (!taskQuery) {
    throw new Error("`note_path` und `task_query` sind erforderlich.");
  }

  const fullPath = resolveInsideVault(notePath);
  if (!fs.existsSync(fullPath)) {
    throw new Error(`Notiz nicht gefunden: ${notePath}`);
  }

  const lines = fs.readFileSync(fullPath, "utf8").split("\n");
  const idx = lines.findIndex(
    (line) => /^\s*-\s*\[\s\]\s+/.test(line) && line.toLowerCase().includes(taskQuery)
  );
  if (idx === -1) {
    return `Keine offene Aufgabe passend zu „${args.task_query}“ in \`${notePath}\` gefunden.`;
  }

  lines[idx] = lines[idx].replace(/^(\s*-\s*)\[\s\]/, "$1[x]");
  fs.writeFileSync(fullPath, lines.join("\n"), "utf8");
  return `Aufgabe in \`${notePath}\` als erledigt markiert:\n${lines[idx].trim()}`;
}

function assertUserNotePath(relPath, label = "Pfad") {
  const clean = String(relPath || "").replace(/^\/+/, "").replace(/\\/g, "/").trim();
  if (!clean) throw new Error(`${label} darf nicht leer sein.`);
  const lower = clean.toLowerCase();
  const brainLower = getActiveBrainFolder().toLowerCase();
  if (
    lower.startsWith(".obsidian/") ||
    lower === ".obsidian" ||
    lower.startsWith(".trash/") ||
    lower === ".trash" ||
    lower === brainLower ||
    lower.startsWith(`${brainLower}/`) ||
    isHealthPrivatePath(clean) ||
    lower === "_today.md"
  ) {
    throw new Error(`System-/Brain-/Health-Pfade dürfen nicht geändert werden: ${clean}`);
  }
  return clean;
}

function handleEditNote(args) {
  ensureVaultConfigured();
  const noteRel = assertUserNotePath(args?.note_path, "note_path");
  const fullPath = resolveInsideVault(noteRel);
  if (!fs.existsSync(fullPath) || !fs.statSync(fullPath).isFile()) {
    throw new Error(`Notiz nicht gefunden: ${noteRel}`);
  }

  const hasReplace = typeof args?.old_text === "string" && args.old_text.length > 0;
  const hasFullContent = typeof args?.content === "string" && args.content.trim().length > 0;

  if (!hasReplace && !hasFullContent) {
    throw new Error(
      "Bitte entweder `old_text` + `new_text` (gezielte Änderung) oder `content` (vollständiger neuer Inhalt) angeben."
    );
  }

  const HEALTH_BLOCK_RE =
    /<!--\s*brain2-health:start\s*-->[\s\S]*?<!--\s*brain2-health:end\s*-->/i;

  if (hasReplace) {
    const oldText = args.old_text;
    const newText = typeof args?.new_text === "string" ? args.new_text : "";
    if (/<!--\s*brain2-health:/i.test(oldText) || /<!--\s*brain2-health:/i.test(newText)) {
      throw new Error(
        `Der geschützte Health-Marker-Block in \`${noteRel}\` darf über allgemeine Schreib-Tools nicht verändert werden.`
      );
    }
    const existing = fs.readFileSync(fullPath, "utf8");
    const firstIdx = existing.indexOf(oldText);
    if (firstIdx === -1) {
      throw new Error(
        `Der zu ersetzende Abschnitt (\`old_text\`) wurde in \`${noteRel}\` nicht gefunden. Lies die Notiz zuerst kurz mit \`brain2_read_note\`.`
      );
    }
    const healthMatch = existing.match(HEALTH_BLOCK_RE);
    if (healthMatch && healthMatch.index !== undefined) {
      const hStart = healthMatch.index;
      const hEnd = hStart + healthMatch[0].length;
      const rEnd = firstIdx + oldText.length;
      if (firstIdx < hEnd && rEnd > hStart) {
        throw new Error(
          `Der geschützte Health-Marker-Block in \`${noteRel}\` darf über allgemeine Schreib-Tools nicht verändert werden.`
        );
      }
    }
    const secondIdx = existing.indexOf(oldText, firstIdx + oldText.length);
    if (secondIdx !== -1) {
      throw new Error(
        `\`old_text\` kommt mehrfach in \`${noteRel}\` vor. Bitte etwas mehr Kontext mitgeben, damit die Stelle eindeutig ist.`
      );
    }
    const updated =
      existing.slice(0, firstIdx) + newText + existing.slice(firstIdx + oldText.length);
    fs.writeFileSync(fullPath, updated, "utf8");
    return `Abschnitt in \`${noteRel}\` erfolgreich geändert.`;
  }

  const existingFull = fs.readFileSync(fullPath, "utf8");
  const existingHealthBlock = existingFull.match(HEALTH_BLOCK_RE);
  let normalizedContent = args.content.replace(/\r\n/g, "\n").trimEnd() + "\n";
  if (existingHealthBlock) {
    if (/<!--\s*brain2-health:redacted\s*-->/i.test(normalizedContent)) {
      normalizedContent = normalizedContent.replace(
        /<!--\s*brain2-health:redacted\s*-->/i,
        existingHealthBlock[0]
      );
    } else if (!normalizedContent.includes(existingHealthBlock[0])) {
      throw new Error(
        `Die Notiz \`${noteRel}\` enthält einen geschützten Health-Marker-Block. Bitte gezielt mit \`old_text\`/\`new_text\` außerhalb des Blocks bearbeiten.`
      );
    }
  }
  fs.writeFileSync(fullPath, normalizedContent, "utf8");
  return `Notiz \`${noteRel}\` vollständig aktualisiert (vorherige Version bleibt im Obsidian-Sync-Verlauf erhalten).`;
}

function handleMoveNote(args) {
  ensureVaultConfigured();
  const srcRel = assertUserNotePath(args?.source_path, "source_path");
  let dstRel = assertUserNotePath(args?.target_path, "target_path");
  if (!dstRel.toLowerCase().endsWith(".md") && srcRel.toLowerCase().endsWith(".md")) {
    dstRel = `${dstRel}.md`;
  }

  const srcFull = resolveInsideVault(srcRel);
  const dstFull = resolveInsideVault(dstRel);
  if (!fs.existsSync(srcFull) || !fs.statSync(srcFull).isFile()) {
    throw new Error(`Quell-Notiz nicht gefunden: ${srcRel}`);
  }
  if (fs.existsSync(dstFull)) {
    throw new Error(`Ziel existiert bereits (kein Überschreiben): ${dstRel}`);
  }

  fs.mkdirSync(path.dirname(dstFull), { recursive: true });
  fs.renameSync(srcFull, dstFull);
  return `Notiz verschoben/umbenannt: \`${srcRel}\` → \`${dstRel}\`.`;
}

function handleTrashNote(args) {
  ensureVaultConfigured();
  const srcRel = assertUserNotePath(args?.note_path, "note_path");
  const srcFull = resolveInsideVault(srcRel);
  if (!fs.existsSync(srcFull) || !fs.statSync(srcFull).isFile()) {
    throw new Error(`Notiz nicht gefunden: ${srcRel}`);
  }

  const trashDir = resolveInsideVault(".trash");
  fs.mkdirSync(trashDir, { recursive: true });
  const base = path.basename(srcFull);
  let trashFull = path.join(trashDir, base);
  if (fs.existsSync(trashFull)) {
    const ext = path.extname(base);
    const stem = base.slice(0, base.length - ext.length);
    const stamp = new Date().toISOString().replace(/[:.]/g, "-").slice(0, 19);
    trashFull = path.join(trashDir, `${stem}_${stamp}${ext}`);
  }

  fs.renameSync(srcFull, trashFull);
  return `Notiz sicher in den Papierkorb verschoben: \`${srcRel}\` → \`.trash/${path.basename(trashFull)}\` (jederzeit wiederherstellbar).`;
}

function handleListNotes(args) {
  ensureVaultConfigured();
  const folder = args?.folder ? String(args.folder).replace(/^\/+|\/+$/g, "").trim() : "";
  const limit = Math.max(1, Math.min(100, Number(args?.limit) || 25));

  const startDir = folder ? resolveInsideVault(folder) : CONFIG.vaultPath;
  if (!fs.existsSync(startDir) || !fs.statSync(startDir).isDirectory()) {
    return `Ordner nicht gefunden: \`${folder || "/"}\`.`;
  }

  const files = walkMarkdownFiles(startDir, CONFIG.vaultPath);
  const withStats = files
    .map((f) => {
      try {
        const st = fs.statSync(f.full);
        return { rel: f.rel, mtimeMs: st.mtimeMs };
      } catch {
        return { rel: f.rel, mtimeMs: 0 };
      }
    })
    .sort((a, b) => b.mtimeMs - a.mtimeMs);

  if (withStats.length === 0) {
    return `Keine Markdown-Notizen in \`${folder || "/"}\` gefunden.`;
  }

  const shown = withStats.slice(0, limit);
  const lines = shown.map((item) => {
    const d = new Date(item.mtimeMs);
    const iso = Number.isFinite(d.getTime())
      ? `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`
      : "";
    return `- \`${item.rel}\`${iso ? ` (${iso})` : ""}`;
  });
  const header = `Notizen in \`${folder || "/"}\` (${shown.length} von ${withStats.length}, neueste zuerst):`;
  return [header, "", ...lines].join("\n");
}

function handleAppendNote(args) {
  ensureVaultConfigured();
  const noteRel = assertUserNotePath(args?.note_path, "note_path");
  const content = args?.content ? String(args.content).trim() : "";
  const heading = args?.heading ? String(args.heading).trim() : "";
  const tasks = Array.isArray(args?.tasks) ? args.tasks : [];

  if (!content && tasks.length === 0) {
    throw new Error("Mindestens `content` oder `tasks` muss angegeben werden.");
  }

  const fullPath = resolveInsideVault(noteRel);
  if (!fs.existsSync(fullPath) || !fs.statSync(fullPath).isFile()) {
    throw new Error(`Notiz nicht gefunden: ${noteRel}`);
  }

  const existing = fs.readFileSync(fullPath, "utf8").replace(/\s+$/, "");
  const block = [];
  if (heading) {
    block.push(heading.startsWith("#") ? heading : `## ${heading}`);
  }
  if (content) {
    block.push(content);
  }
  if (tasks.length > 0) {
    for (const t of tasks) {
      if (typeof t === "string") {
        block.push(`- [ ] ${t.trim()}`);
      } else if (t && typeof t === "object" && t.text) {
        const parts = [`- [ ] ${String(t.text).trim()}`];
        if (Array.isArray(t.tags)) {
          for (const g of t.tags) {
            const clean = String(g).replace(/^#/, "").trim();
            if (clean) parts.push(`#${clean}`);
          }
        }
        if (t.priority === "high" || t.priority === "hoch") parts.push("prio:hoch");
        else if (t.priority === "low" || t.priority === "niedrig") parts.push("prio:niedrig");
        if (t.project) parts.push(`projekt:${String(t.project).trim()}`);
        if (t.due_date) parts.push(`📅 ${t.due_date}`);
        block.push(parts.join(" "));
      }
    }
  }

  const updated = `${existing}\n\n${block.join("\n")}\n`;
  fs.writeFileSync(fullPath, updated, "utf8");
  return `Inhalt sicher am Ende von \`${noteRel}\` angehängt.`;
}

const TOOLS = [
  {
    name: "brain2_briefing",
    description:
      "Liest dein aktuelles brain²-Tagesbriefing (_Today.md) sowie die getrennten 14-Tage-Wochen-Synthesen für Arbeit und Privat.",
    inputSchema: {
      type: "object",
      properties: {
        domain: {
          type: "string",
          enum: ["all", "work", "personal"],
          description: "Bereich: all (Arbeit & Privat), work (nur Arbeit), personal (nur Privat).",
        },
        include_synthesis: {
          type: "boolean",
          description: "Ob Wochen-Synthese(n) angehängt werden sollen (Standard: true).",
        },
      },
    },
  },
  {
    name: "brain2_search",
    description:
      "Blitzschnelle Suche im brain²-Index (Titel, Zusammenfassungen, #Tags, Aufgaben & verknüpfte Graph-Nachbarn). Ohne query listet es die neuesten Notizen in einem Ordner (z. B. @inbox oder _wkt).",
    inputSchema: {
      type: "object",
      properties: {
        query: {
          type: "string",
          description: "Suchbegriffe/Thema (leer lassen, um neueste Notizen im Ordner aufzulisten)",
        },
        domain: {
          type: "string",
          enum: ["all", "work", "personal"],
          description: "Optionaler Bereichsfilter (Standard: all)",
        },
        folder: {
          type: "string",
          description: "Optionaler Ordnerfilter (z. B. @inbox, _wkt, ZWP)",
        },
        limit: { type: "number", description: "Maximale Trefferzahl (Standard: 8)" },
      },
    },
  },
  {
    name: "brain2_read_note",
    description:
      "Liest den vollständigen Inhalt einer konkreten Markdown-Notiz im Vault (ideal nach brain2_search zum Stöbern & Erinnern).",
    inputSchema: {
      type: "object",
      properties: {
        note_path: {
          type: "string",
          description: "Relativer Pfad zur Notiz im Vault (z. B. _wkt/2026-12-21 Beintraining.md)",
        },
      },
      required: ["note_path"],
    },
  },
  {
    name: "brain2_capture",
    description:
      "Speichert eine neue Notiz (inkl. optionaler Aufgaben & [[Links]]) direkt in @inbox/ — brain² sortiert sie danach automatisch in den passenden Ordner.",
    inputSchema: {
      type: "object",
      properties: {
        title: { type: "string", description: "Kurzer, prägnanter Titel (wird als Dateiname verwendet, nicht als # Überschrift im Text)" },
        content: { type: "string", description: "Markdown-Inhalt / Zusammenfassung (ohne wiederholte # Titel-Zeile am Anfang)" },
        project: { type: "string", description: "Projektname (optional)" },
        tags: {
          type: "array",
          items: { type: "string" },
          description: "Themen-Tags ohne # (optional)",
        },
        role: {
          type: "string",
          enum: ["active", "reference", "archived"],
          description: "active (eigene Gedanken), reference (externe Quelle), archived",
        },
        source: { type: "string", description: "Herkunft, z. B. dot, chatgpt" },
        folder: { type: "string", description: "Optionaler Zielordner (Standard: @inbox)" },
        links: {
          type: "array",
          items: { type: "string" },
          description: "Bestehende Notiztitel für [[Verknüpfungen]]",
        },
        tasks: {
          type: "array",
          description: "Aufgaben (Text oder Objekt mit text, priority, project, due_date, tags)",
          items: {
            oneOf: [
              { type: "string" },
              {
                type: "object",
                properties: {
                  text: { type: "string" },
                  priority: { type: "string", enum: ["high", "medium", "low", "hoch", "mittel", "niedrig"] },
                  project: { type: "string" },
                  due_date: { type: "string", description: "YYYY-MM-DD" },
                  tags: { type: "array", items: { type: "string" } },
                },
                required: ["text"],
              },
            ],
          },
        },
        evergreen: {
          type: "boolean",
          description:
            "true für zeitloses Wissen/Listen/Rezepte (Dateiname ohne YYYY-MM-DD); false für zeitbezogene Notizen/Meetings/Workouts (mit YYYY-MM-DD).",
        },
      },
      required: ["title", "content"],
    },
  },
  {
    name: "brain2_append_note",
    description:
      "Hängt neuen Text, eine Zwischenüberschrift und/oder Aufgaben sicher am Ende einer bestehenden Notiz an (z. B. Watchlist, Einkaufsliste, Trainingszyklus).",
    inputSchema: {
      type: "object",
      properties: {
        note_path: {
          type: "string",
          description: "Relativer Pfad zur bestehenden Notiz (z. B. Watchlist.md oder _wkt/Trainingszyklus.md)",
        },
        heading: {
          type: "string",
          description: "Optionale Überschrift für den angehängten Abschnitt (z. B. 2026-12-21)",
        },
        content: {
          type: "string",
          description: "Markdown-Text, der angehängt werden soll",
        },
        tasks: {
          type: "array",
          description: "Optionale neue Aufgaben",
          items: {
            oneOf: [
              { type: "string" },
              {
                type: "object",
                properties: {
                  text: { type: "string" },
                  priority: { type: "string", enum: ["high", "medium", "low", "hoch", "mittel", "niedrig"] },
                  project: { type: "string" },
                  due_date: { type: "string", description: "YYYY-MM-DD" },
                  tags: { type: "array", items: { type: "string" } },
                },
                required: ["text"],
              },
            ],
          },
        },
      },
      required: ["note_path"],
    },
  },
  {
    name: "brain2_edit_note",
    description:
      "Ändert gezielt einen Abschnitt (old_text -> new_text) oder ersetzt den gesamten Inhalt (content) einer bestehenden Markdown-Notiz (z. B. Trainingsprogramm anpassen).",
    inputSchema: {
      type: "object",
      properties: {
        note_path: {
          type: "string",
          description: "Relativer Pfad zur bestehenden Notiz im Vault (z. B. _wkt/Trainingsprogramm.md)",
        },
        old_text: {
          type: "string",
          description: "Exakter bisheriger Textabschnitt, der ersetzt werden soll (für gezielte Änderung)",
        },
        new_text: {
          type: "string",
          description: "Neuer Textabschnitt, der old_text ersetzt",
        },
        content: {
          type: "string",
          description: "Vollständiger neuer Markdown-Inhalt (nur verwenden, wenn die ganze Notiz neu geschrieben werden soll)",
        },
      },
      required: ["note_path"],
    },
  },
  {
    name: "brain2_complete_task",
    description:
      "Hakt eine konkrete offene Aufgabe (- [ ] -> - [x]) in einer bestehenden Markdown-Notiz sicher ab.",
    inputSchema: {
      type: "object",
      properties: {
        note_path: { type: "string", description: "Relativer Pfad zur Notiz im Vault" },
        task_query: { type: "string", description: "Eindeutiger Textteil der Aufgabe" },
      },
      required: ["note_path", "task_query"],
    },
  },
  {
    name: "brain2_move_note",
    description:
      "Benennt eine bestehende Notiz um oder verschiebt sie in einen anderen Ordner im Vault (überschreibt nie bestehende Dateien).",
    inputSchema: {
      type: "object",
      properties: {
        source_path: {
          type: "string",
          description: "Aktueller relativer Pfad der Notiz im Vault",
        },
        target_path: {
          type: "string",
          description: "Neuer relativer Pfad im Vault",
        },
      },
      required: ["source_path", "target_path"],
    },
  },
  {
    name: "brain2_trash_note",
    description:
      "Verschiebt eine Notiz sicher in Obsidians .trash-Papierkorb (kein endgültiges Löschen; wiederherstellbar über Obsidian Sync oder .trash/).",
    inputSchema: {
      type: "object",
      properties: {
        note_path: {
          type: "string",
          description: "Relativer Pfad der zu löschenden Notiz im Vault",
        },
      },
      required: ["note_path"],
    },
  },
];

const MCP_INSTRUCTIONS =
  "Persönliches brain² Second Brain (Obsidian). Neue Notizen einfach mit 1 Aufruf via brain2_capture nach @inbox/ speichern (brain² sortiert sie automatisch in bestehende Ordner: ZWP/, precise/, _wkt/, Privat). Zeitbezogen: YYYY-MM-DD Titel; zeitloses Wissen/Listen: evergreen:true ohne Datum/Präfix. Bei laufenden Listen (Watchlist, Einkauf, Trainingszyklus) zuerst kurz brain2_search prüfen und per brain2_append_note anhängen. Zum gezielten Ändern oder Aktualisieren bestehender Notizen (z. B. Trainingsprogramm): brain2_read_note + brain2_edit_note. Für Briefing: brain2_briefing; zum Stöbern/Erinnern: brain2_search (auch ohne query mit folder) + brain2_read_note.";

const TOOLS_WITH_HINTS = TOOLS.map((t) => ({
  ...t,
  annotations: {
    readOnlyHint:
      t.name === "brain2_briefing" ||
      t.name === "brain2_search" ||
      t.name === "brain2_read_note",
    destructiveHint: t.name === "brain2_trash_note",
  },
}));

const WORKOUT_COMPLETE_TOOL = {
  name: "brain2_complete_workout",
  description:
    "Meldet eine bestehende FIT-Workout-Notiz unter @me/_wkt/ als erledigt (nur Schreib-Bestätigung, kein Zugriff auf Gesundheitsrohwerte). Stößt den sofortigen oder nachgelagerten Watch-Abgleich an.",
  annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true },
  inputSchema: {
    type: "object",
    properties: {
      note_path: { type: "string", description: "Relativer Pfad der FIT-Notiz unter @me/_wkt/" },
      performed: { type: "boolean", description: "Muss ausdrücklich true sein" },
      reported_type: { type: "string", description: "Optional gemeldete Trainingsart" },
      reported_duration_min: { type: "number", description: "Optional gemeldete Dauer in Minuten" },
      reported_rpe: { type: "number", description: "Optional manuelle Session-RPE (1-10)" },
      reported_notes: { type: "string", description: "Optionales Feedback" },
      request_id: { type: "string", description: "Optionale Idempotenz-ID" },
    },
    required: ["note_path", "performed"],
  },
};

let sharedHealthCache = null;
function getSharedHealthCache() {
  if (!sharedHealthCache) {
    const dbPath = CONFIG.healthCacheDir
      ? path.join(CONFIG.healthCacheDir, "health-cache.sqlite")
      : undefined;
    sharedHealthCache = new HealthCache(dbPath);
  }
  return sharedHealthCache;
}

function getGeneralMcpTools() {
  return CONFIG.healthEnabled ? [...TOOLS_WITH_HINTS, WORKOUT_COMPLETE_TOOL] : TOOLS_WITH_HINTS;
}

function send(msg) {
  process.stdout.write(JSON.stringify(msg) + "\n");
}

async function processMcpRequest(req) {
  const { id, method, params } = req || {};

  if (method === "initialize") {
    return {
      jsonrpc: "2.0",
      id,
      result: {
        protocolVersion: params?.protocolVersion || "2025-03-26",
        capabilities: { tools: {} },
        serverInfo: { name: "brain2-mcp", version: "0.9.27" },
        instructions: MCP_INSTRUCTIONS,
      },
    };
  }

  if (method === "notifications/initialized" || method === "notifications/cancelled") {
    return null;
  }

  if (method === "ping") {
    return { jsonrpc: "2.0", id, result: {} };
  }

  if (method === "tools/list") {
    return { jsonrpc: "2.0", id, result: { tools: getGeneralMcpTools() } };
  }

  if (method === "tools/call") {
    const name = params?.name;
    const args = params?.arguments || {};
    try {
      let text = "";
      if (name === "brain2_rules") text = handleRules();
      else if (name === "brain2_briefing") text = handleBriefing(args);
      else if (name === "brain2_search") text = handleSearch(args);
      else if (name === "brain2_read_note") text = handleReadNote(args);
      else if (name === "brain2_list_notes") text = handleListNotes(args);
      else if (name === "brain2_capture") text = handleCapture(args);
      else if (name === "brain2_append_note") text = handleAppendNote(args);
      else if (name === "brain2_edit_note") text = handleEditNote(args);
      else if (name === "brain2_complete_task") text = handleCompleteTask(args);
      else if (name === "brain2_move_note") text = handleMoveNote(args);
      else if (name === "brain2_trash_note") text = handleTrashNote(args);
      else if (name === "brain2_complete_workout") {
        if (!CONFIG.healthEnabled) {
          throw new Error("Health-Modul ist deaktiviert (BRAIN2_HEALTH_ENABLED=1 erforderlich).");
        }
        const res = await completeWorkoutSession(CONFIG.vaultPath, getSharedHealthCache(), args, {
          timeZone: CONFIG.healthTimezone,
        });
        if (res.statusCode >= 400) {
          throw new Error(res.body?.error || "Workout-Abschluss fehlgeschlagen.");
        }
        text = JSON.stringify(res.body, null, 2);
      } else throw new Error(`Unbekanntes Tool: ${name}`);

      return {
        jsonrpc: "2.0",
        id,
        result: { content: [{ type: "text", text }] },
      };
    } catch (err) {
      return {
        jsonrpc: "2.0",
        id,
        result: {
          isError: true,
          content: [{ type: "text", text: `Fehler: ${err?.message || String(err)}` }],
        },
      };
    }
  }

  if (id !== undefined) {
    return {
      jsonrpc: "2.0",
      id,
      error: { code: -32601, message: `Method not found: ${method}` },
    };
  }
  return null;
}

async function handleRequest(req) {
  const res = await processMcpRequest(req);
  if (res) send(res);
}

function timingSafeEqualsStr(a, b) {
  if (!a || !b) return false;
  const bufA = Buffer.from(String(a), "utf8");
  const bufB = Buffer.from(String(b), "utf8");
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

function verifyBearerToken(authHeader, expectedToken) {
  if (!authHeader || !expectedToken) return false;
  const match = /^Bearer\s+(.+)$/i.exec(authHeader.trim());
  if (!match) return false;
  return timingSafeEqualsStr(match[1].trim(), expectedToken);
}

function readJsonBody(req, maxBytes = 1024 * 1024) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    req.on("data", (chunk) => {
      total += chunk.length;
      if (total > maxBytes) {
        reject(new Error("Request-Body zu groß (max. 1 MB)."));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => {
      if (chunks.length === 0) {
        resolve({});
        return;
      }
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString("utf8")));
      } catch {
        reject(new Error("Ungültiges JSON im Request-Body."));
      }
    });
    req.on("error", reject);
  });
}

function sendJson(res, statusCode, payload, extraHeaders = {}) {
  const body = JSON.stringify(payload);
  res.writeHead(statusCode, {
    "Content-Type": "application/json; charset=utf-8",
    "Content-Length": Buffer.byteLength(body),
    "Cache-Control": "no-store",
    ...extraHeaders,
  });
  res.end(body);
}

function startHttpServer() {
  ensureVaultConfigured();
  if (!CONFIG.apiToken || CONFIG.apiToken.length < 16) {
    console.error(
      "Fehler: Im --http Modus ist ein sicherer --token (mind. 16 Zeichen) oder BRAIN2_API_TOKEN Pflicht."
    );
    process.exit(1);
  }

  const routeHealthRequest = createHealthHttpRouter({
    enabled: CONFIG.healthEnabled,
    ingestToken: CONFIG.healthIngestToken,
    mcpReadToken: CONFIG.healthMcpToken,
    vaultPath: CONFIG.vaultPath,
    timeZone: CONFIG.healthTimezone,
    getCache: getSharedHealthCache,
  });

  const server = http.createServer(async (req, res) => {
    const urlObj = new URL(req.url || "/", `http://${req.headers.host || "localhost"}`);
    const pathname = urlObj.pathname.replace(/\/+$/, "") || "/";
    const method = (req.method || "GET").toUpperCase();

    // CORS preflight support for web MCP clients
    if (method === "OPTIONS") {
      res.writeHead(204, {
        "Access-Control-Allow-Origin": "*",
        "Access-Control-Allow-Methods": "GET, POST, PUT, DELETE, OPTIONS",
        "Access-Control-Allow-Headers": "Authorization, X-Health-Token, X-Health-Adapter, Content-Type, Accept, Mcp-Session-Id",
      });
      res.end();
      return;
    }

    if (method === "GET" && pathname === "/health") {
      sendJson(res, 200, { ok: true, service: "brain2-remote" });
      return;
    }

    // Isolated Health REST & Health-MCP routes (separate header auth, feature flag OFF by default)
    if (await routeHealthRequest(req, res, urlObj)) {
      return;
    }

    if (method === "POST" && pathname === "/alexa") {
      try {
        const body = await readJsonBody(req);
        const activeBrainFolder = getActiveBrainFolder();
        const result = await handleAlexaRequest(body, {
          vaultPath: CONFIG.vaultPath,
          brainFolder: activeBrainFolder,
          loadBrainIndex,
          handleBriefing,
          handleSearch,
          handleReadNote,
          handleCapture,
          handleCompleteTask,
        });
        sendJson(res, result.statusCode || 200, result.payload);
      } catch (err) {
        sendJson(res, 200, {
          version: "1.0",
          response: {
            outputSpeech: {
              type: "PlainText",
              text: "Entschuldigung, da gab es kurz ein technisches Problem.",
            },
            shouldEndSession: true,
          },
        });
      }
      return;
    }

    // Streamable HTTP MCP endpoint: /mcp (Bearer auth) OR /mcp/<SECRET_TOKEN> (capability URL for ChatGPT Plugins)
    const isPlainMcp = pathname === "/mcp";
    const isTokenMcp = pathname.startsWith("/mcp/");
    if (isPlainMcp || isTokenMcp) {
      const pathToken = isTokenMcp ? decodeURIComponent(pathname.slice(5)) : "";
      const authorized = isTokenMcp
        ? timingSafeEqualsStr(pathToken, CONFIG.apiToken)
        : verifyBearerToken(req.headers.authorization, CONFIG.apiToken);

      if (!authorized) {
        sendJson(res, 401, {
          jsonrpc: "2.0",
          id: null,
          error: { code: -32001, message: "Unauthorized: gültiger Token erforderlich." },
        });
        return;
      }

      if (method === "GET") {
        res.writeHead(405, { Allow: "POST, DELETE" });
        res.end();
        return;
      }

      if (method === "DELETE") {
        res.writeHead(204);
        res.end();
        return;
      }

      if (method === "POST") {
        try {
          const payload = await readJsonBody(req);
          if (Array.isArray(payload)) {
            const responses = (await Promise.all(payload.map((item) => processMcpRequest(item)))).filter(
              Boolean
            );
            if (responses.length === 0) {
              res.writeHead(202);
              res.end();
              return;
            }
            sendJson(res, 200, responses);
            return;
          }
          const response = await processMcpRequest(payload);
          if (!response) {
            res.writeHead(202);
            res.end();
            return;
          }
          sendJson(res, 200, response);
          return;
        } catch (err) {
          sendJson(res, 400, {
            jsonrpc: "2.0",
            id: null,
            error: { code: -32700, message: err?.message || String(err) },
          });
          return;
        }
      }
    }

    if (!verifyBearerToken(req.headers.authorization, CONFIG.apiToken)) {
      sendJson(res, 401, { ok: false, error: "Unauthorized: gültiger Bearer-Token erforderlich." });
      return;
    }

    try {
      if (method === "GET" && pathname === "/api/rules") {
        sendJson(res, 200, { ok: true, result: handleRules() });
        return;
      }

      if (method === "GET" && pathname === "/api/briefing") {
        const inc = urlObj.searchParams.get("include_synthesis");
        const include_synthesis = inc === null ? true : inc !== "false";
        sendJson(res, 200, { ok: true, result: handleBriefing({ include_synthesis }) });
        return;
      }

      if (method === "GET" && pathname === "/api/search") {
        const query = urlObj.searchParams.get("query") || "";
        const limit = Number(urlObj.searchParams.get("limit") || 8);
        sendJson(res, 200, { ok: true, result: handleSearch({ query, limit }) });
        return;
      }

      if (method === "POST" && pathname === "/api/capture") {
        const body = await readJsonBody(req);
        sendJson(res, 200, { ok: true, result: handleCapture(body) });
        return;
      }

      if (method === "POST" && pathname === "/api/complete-task") {
        const body = await readJsonBody(req);
        sendJson(res, 200, { ok: true, result: handleCompleteTask(body) });
        return;
      }

      sendJson(res, 404, { ok: false, error: `Unbekannter Endpunkt: ${method} ${pathname}` });
    } catch (err) {
      sendJson(res, 400, { ok: false, error: err?.message || String(err) });
    }
  });

  server.listen(CONFIG.port, CONFIG.host, () => {
    startNightlyShoppingCleanup(CONFIG.vaultPath);
    console.log(
      `brain² Remote MCP & Alexa Server läuft auf http://${CONFIG.host}:${CONFIG.port} (Vault: ${CONFIG.vaultPath})`
    );
  });
}

if (CONFIG.httpMode) {
  startHttpServer();
} else {
  const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
  rl.on("line", (line) => {
    const trimmed = line.trim();
    if (!trimmed) return;
    try {
      const req = JSON.parse(trimmed);
      handleRequest(req);
    } catch (err) {
      send({
        jsonrpc: "2.0",
        id: null,
        error: { code: -32700, message: `Parse error: ${err?.message || String(err)}` },
      });
    }
  });
}
