import { ExtractedTask, TaskPriority } from "./types";

const IGNORED_META_TAGS = new Set(["task", "todo", "aufgabe"]);
const DAY_MS = 24 * 60 * 60 * 1000;

export interface EffectivePriorityResult {
  score: number; // 0..100 (higher = more urgent/important)
  basePriority: TaskPriority;
  daysLeft: number | null;
  level: "critical" | "high" | "medium" | "low";
}

/**
 * Computes the dynamic internal priority (0..100) by combining explicit base priority
 * with a smooth time-pressure curve as the due date approaches (or passes).
 *
 * Base scores: high=65, medium=40, low=20
 * Deadline boost:
 *   - Overdue: +45 (+2 per overdue day)
 *   - Today (0d): +40
 *   - Tomorrow (1d): +34
 *   - Future (2+d): smooth exponential rise 32 * exp(-daysLeft / 5.5)
 */
export function computeTaskEffectivePriority(
  task: Pick<ExtractedTask, "priority" | "dueDate" | "done">,
  nowMs: number = Date.now()
): EffectivePriorityResult {
  const basePriority: TaskPriority = task.priority ?? "medium";
  if (task.done) {
    return { score: 0, basePriority, daysLeft: null, level: "low" };
  }

  const baseScore =
    basePriority === "high" ? 65 : basePriority === "low" ? 20 : 40;

  let daysLeft: number | null = null;
  let dueBoost = 0;

  if (task.dueDate) {
    const today = new Date(nowMs);
    today.setHours(0, 0, 0, 0);
    const dueMs = Date.parse(`${task.dueDate}T00:00:00`);
    if (!Number.isNaN(dueMs)) {
      daysLeft = Math.round((dueMs - today.getTime()) / DAY_MS);
      if (daysLeft < 0) {
        dueBoost = 45 + Math.min(15, Math.abs(daysLeft) * 2);
      } else if (daysLeft === 0) {
        dueBoost = 40;
      } else if (daysLeft === 1) {
        dueBoost = 34;
      } else {
        dueBoost = Math.round(32 * Math.exp(-daysLeft / 5.5));
      }
    }
  }

  const score = Math.min(100, Math.max(0, baseScore + dueBoost));
  const level: EffectivePriorityResult["level"] =
    score >= 80 ? "critical" : score >= 60 ? "high" : score >= 35 ? "medium" : "low";

  return { score, basePriority, daysLeft, level };
}

export function formatPriorityLabel(p: TaskPriority | undefined): string {
  if (p === "high") return "Hoch";
  if (p === "low") return "Niedrig";
  return "Mittel";
}

/**
 * Matches a tag against the user's configured prefix-free project tags (case-insensitive),
 * returning the canonical project name.
 */
export function matchConfiguredProjectTag(
  rawTag: string,
  projectTags: string[] = []
): string | null {
  const clean = rawTag.replace(/^#/, "").trim().toLowerCase();
  if (!clean || projectTags.length === 0) return null;
  for (const pt of projectTags) {
    const trimmed = pt.replace(/^#/, "").trim();
    if (trimmed && trimmed.toLowerCase() === clean) {
      return trimmed;
    }
  }
  return null;
}

/**
 * Extracts project from:
 * 1. YAML frontmatter `project:` / `projekt:`
 * 2. Note-level `#projekt/Name` / `#project/Name` / `#p/Name`
 * 3. Any note tag (frontmatter `tags:` or inline `#Tag`) matching user's configured `projectTags`
 */
export function extractFrontmatterProject(
  markdown: string,
  projectTags: string[] = []
): string | null {
  const fm = markdown.match(/^---\r?\n([\s\S]*?)\r?\n---/);
  if (fm) {
    const match = fm[1].match(/^(?:project|projekt)\s*:\s*(.+)$/im);
    if (match) {
      const val = match[1].trim().replace(/^["']|["']$/g, "");
      if (val) return val;
    }
    if (projectTags.length > 0) {
      const inlineTags = fm[1].match(/^tags\s*:\s*\[([^\]]+)\]/im);
      if (inlineTags) {
        for (const item of inlineTags[1].split(",")) {
          const hit = matchConfiguredProjectTag(item.replace(/^["'\s]+|["'\s]+$/g, ""), projectTags);
          if (hit) return hit;
        }
      }
      const listTags = fm[1].match(/^tags\s*:\s*\r?\n((?:\s*-\s*.+\r?\n?)+)/im);
      if (listTags) {
        for (const line of listTags[1].split(/\r?\n/)) {
          const m = line.match(/^\s*-\s*(.+)$/);
          if (!m) continue;
          const hit = matchConfiguredProjectTag(m[1].replace(/^["'\s]+|["'\s]+$/g, ""), projectTags);
          if (hit) return hit;
        }
      }
    }
  }

  // Note-level #projekt/Name tag
  const body = fm ? markdown.slice(fm[0].length) : markdown;
  const noteProjTag = body.match(/(?:^|\s)#(?:projekt|project|p)\/([a-zA-ZäöüÄÖÜß0-9_-]+)/i);
  if (noteProjTag) {
    return noteProjTag[1].trim();
  }

  // Note-level prefix-free configured project tag (e.g. #Vevin, #ZWP)
  if (projectTags.length > 0) {
    const allInline = body.matchAll(/(?:^|\s)#([a-zA-ZäöüÄÖÜß0-9_/-]+)/g);
    for (const m of allInline) {
      const hit = matchConfiguredProjectTag(m[1], projectTags);
      if (hit) return hit;
    }
  }

  return null;
}

/**
 * Infers a default project name from the note's top-level folder (if not root).
 */
export function inferProjectFromPath(path: string): string | null {
  const parts = path.split("/").filter(Boolean);
  if (parts.length < 2) return null;
  const folder = parts[0].trim();
  if (!folder || folder.startsWith(".")) return null;
  if (folder.toLowerCase() === "_wkt") return "Sport";
  if (folder.startsWith("_")) return null;
  if (folder.startsWith("@")) {
    if (parts.length >= 3) {
      const sub = parts[1].trim();
      if (sub.toLowerCase() === "_wkt") return "Sport";
      return sub.replace(/^_+/, "") || "Privat";
    }
    return "Privat";
  }
  return folder;
}

/**
 * Deterministically parses Markdown tasks (`- [ ] ...` / `- [x] ...`) with:
 * - explicit priority (`⏫`, `🔺`, `prio:hoch`, `#high`, `#p1`, `!1`, `🔼`/`prio:mittel`, `🔽`/`prio:niedrig`/`#low`/`#p3`)
 * - `#tags` for topics
 * - project via configured prefix-free `#ProjectTag`, `projekt:Name`, `#projekt/Name`, frontmatter, or folder
 * - due date via `📅 YYYY-MM-DD`, `@YYYY-MM-DD`, `due:YYYY-MM-DD`, or bare `YYYY-MM-DD`
 */
export function parseMarkdownTasks(
  markdown: string,
  notePath: string,
  projectTags: string[] = []
): ExtractedTask[] {
  const lines = markdown.split(/\r?\n/);
  const defaultProject =
    extractFrontmatterProject(markdown, projectTags) ?? inferProjectFromPath(notePath);

  const tasks: ExtractedTask[] = [];
  let inFrontmatter = false;

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (i === 0 && line.trim() === "---") {
      inFrontmatter = true;
      continue;
    }
    if (inFrontmatter) {
      if (line.trim() === "---") inFrontmatter = false;
      continue;
    }

    const m = line.match(/^\s*[-*]\s+\[([ xX])\]\s+(.+)$/);
    if (!m) continue;

    const done = m[1].toLowerCase() === "x";
    let body = m[2].trim();

    // 1. Extract explicit priority
    let priority: TaskPriority = "medium";
    const prioExplicit = body.match(/(?:prio|priority):(hoch|high|mittel|medium|niedrig|low|1|2|3)\b/i);
    if (prioExplicit) {
      const val = prioExplicit[1].toLowerCase();
      if (val === "hoch" || val === "high" || val === "1") priority = "high";
      else if (val === "niedrig" || val === "low" || val === "3") priority = "low";
      else priority = "medium";
      body = body.replace(prioExplicit[0], " ");
    } else if (/(?:⏫|🔺)|(?:\s|^)!1\b/u.test(body)) {
      priority = "high";
      body = body.replace(/(?:⏫|🔺)|(?:\s|^)!1\b/gu, " ");
    } else if (/(?:🔽|⏬)|(?:\s|^)!3\b/u.test(body)) {
      priority = "low";
      body = body.replace(/(?:🔽|⏬)|(?:\s|^)!3\b/gu, " ");
    } else if (/(?:🔼)|(?:\s|^)!2\b/u.test(body)) {
      priority = "medium";
      body = body.replace(/(?:🔼)|(?:\s|^)!2\b/gu, " ");
    }

    // 2. Extract explicit due date (ISO YYYY-MM-DD or German DD.MM.YYYY)
    let dueDate: string | null = null;
    const dueIso =
      body.match(/(?:📅|due:|@)\s*(\d{4}-\d{2}-\d{2})/i) ??
      body.match(/\b(\d{4}-\d{2}-\d{2})\b/);
    if (dueIso) {
      dueDate = dueIso[1];
      body = body.replace(dueIso[0], " ");
    } else {
      const dueDe =
        body.match(/(?:📅|due:|@)\s*(\d{1,2})\.(\d{1,2})\.(\d{4})/i) ??
        body.match(/\b(\d{1,2})\.(\d{1,2})\.(\d{4})\b/);
      if (dueDe) {
        const dd = dueDe[1].padStart(2, "0");
        const mm = dueDe[2].padStart(2, "0");
        const yyyy = dueDe[3];
        dueDate = `${yyyy}-${mm}-${dd}`;
        body = body.replace(dueDe[0], " ");
      }
    }

    // 2b. Extract delegated assignee (@Name, e.g. @Max — runs after @date extraction)
    let assignee: string | null = null;
    let waiting = false;
    const assigneeMatch = body.match(/(?:^|\s)@([a-zA-ZäöüÄÖÜß][a-zA-ZäöüÄÖÜß0-9._-]{1,28})\b/);
    if (assigneeMatch) {
      assignee = assigneeMatch[1].trim();
      waiting = true;
      body = body.replace(assigneeMatch[0], " ");
    }

    // 3. Extract explicit project
    let project: string | null = defaultProject;
    const explicitProjMatch = body.match(/(?:project|projekt):([^\s#]+)/i);
    if (explicitProjMatch) {
      project = explicitProjMatch[1].trim();
      body = body.replace(explicitProjMatch[0], " ");
    }

    // 4. Extract #tags (configured project tags, #projekt/Name, #warten/#delegiert, priority tags, and topic tags)
    const tags: string[] = [];
    const tagMatches = Array.from(body.matchAll(/(?:^|\s)#([a-zA-ZäöüÄÖÜß0-9_/-]+)/g));
    for (const tm of tagMatches) {
      const rawTag = tm[1].trim();
      const lower = rawTag.toLowerCase();

      const projTag = rawTag.match(/^(?:projekt|project|p)\/(.+)$/i);
      if (projTag) {
        project = projTag[1].trim();
        body = body.replace(tm[0], " ");
        continue;
      }

      const matchedProj = matchConfiguredProjectTag(rawTag, projectTags);
      if (matchedProj) {
        project = matchedProj;
        body = body.replace(tm[0], " ");
        continue;
      }

      if (lower === "warten" || lower === "waiting" || lower === "delegiert" || lower === "delegated") {
        waiting = true;
        body = body.replace(tm[0], " ");
        continue;
      }

      if (lower === "high" || lower === "hoch" || lower === "p1") {
        priority = "high";
        body = body.replace(tm[0], " ");
        continue;
      }
      if (lower === "medium" || lower === "mittel" || lower === "p2") {
        priority = "medium";
        body = body.replace(tm[0], " ");
        continue;
      }
      if (lower === "low" || lower === "niedrig" || lower === "p3") {
        priority = "low";
        body = body.replace(tm[0], " ");
        continue;
      }

      if (!IGNORED_META_TAGS.has(lower) && !tags.includes(rawTag)) {
        tags.push(rawTag);
      }
      body = body.replace(tm[0], " ");
    }

    const cleanText = body.replace(/\s+/g, " ").trim();
    if (!cleanText) continue;

    tasks.push({
      text: cleanText,
      dueDate,
      done,
      priority,
      tags,
      project,
      assignee,
      waiting,
      lineIndex: i,
    });
  }

  return tasks;
}

const NON_ASSIGNEE_PARENS = new Set([
  "offen",
  "erledigt",
  "optional",
  "hoch",
  "mittel",
  "niedrig",
  "high",
  "medium",
  "low",
  "wip",
  "todo",
  "entwurf",
  "draft",
  "tbd",
  "neu",
  "alt",
  "info",
  "hinweis",
  "doku",
  "intern",
  "extern",
  "dringend",
  "wichtig",
  "privat",
  "allgemein",
]);

export function parseMyNameAliases(myNameCsv?: string): string[] {
  if (!myNameCsv) return [];
  return myNameCsv
    .split(/[,;/]+/)
    .map((s) => s.trim().toLowerCase())
    .filter((s) => s.length >= 2);
}

export function isOwnAssignee(name: string, myNameCsv?: string): boolean {
  const aliases = parseMyNameAliases(myNameCsv);
  if (aliases.length === 0) return false;
  const lower = name.trim().toLowerCase();
  return aliases.some(
    (a) => lower === a || lower.startsWith(`${a} `) || a.startsWith(`${lower} `)
  );
}

/**
 * Detects Copilot / Meeting-Minutes trailing parenthetical assignees such as:
 * "Versende die Einladung ... hinzu. (Kilian)"
 */
export function detectTrailingAssignee(
  text: string,
  myNameCsv?: string
): { assignee: string | null; waiting: boolean; cleanedText: string } {
  const m = text.match(/\s*\(([A-ZÄÖÜ][a-zäöüßA-ZÄÖÜ.\- ]{1,32})\)\s*$/);
  if (!m) {
    return { assignee: null, waiting: false, cleanedText: text };
  }
  const candidate = m[1].trim();
  const words = candidate.split(/\s+/);
  // Expect 1–3 capitalized name tokens without digits
  if (
    words.length === 0 ||
    words.length > 3 ||
    /\d/.test(candidate) ||
    NON_ASSIGNEE_PARENS.has(candidate.toLowerCase())
  ) {
    return { assignee: null, waiting: false, cleanedText: text };
  }
  const cleanedText = text.slice(0, m.index).trim();
  if (isOwnAssignee(candidate, myNameCsv)) {
    return { assignee: null, waiting: false, cleanedText };
  }
  return { assignee: candidate, waiting: true, cleanedText };
}

/**
 * Merges deterministically parsed Markdown tasks with AI-extracted tasks.
 */
export function mergeTasks(
  parsed: ExtractedTask[],
  aiTasks: ExtractedTask[],
  fallbackProject: string | null,
  myNameCsv?: string
): ExtractedTask[] {
  const enrichAssignee = (t: ExtractedTask): ExtractedTask => {
    let assignee = t.assignee ?? null;
    let waiting = Boolean(t.waiting || assignee);
    let text = t.text.trim();

    if (assignee && isOwnAssignee(assignee, myNameCsv)) {
      assignee = null;
      waiting = false;
    }

    if (!assignee) {
      const trailing = detectTrailingAssignee(text, myNameCsv);
      if (trailing.assignee) {
        assignee = trailing.assignee;
        waiting = trailing.waiting;
        text = trailing.cleanedText || text;
      }
    }

    return {
      ...t,
      text,
      assignee,
      waiting,
      priority: t.priority ?? "medium",
      project: t.project ?? fallbackProject,
    };
  };

  const result: ExtractedTask[] = parsed.map(enrichAssignee);

  const norm = (s: string) =>
    s
      .toLowerCase()
      .replace(/[^a-zäöüß0-9]+/g, " ")
      .trim();

  for (const rawAi of aiTasks) {
    const ai = enrichAssignee({
      text: rawAi.text.trim(),
      dueDate: rawAi.dueDate ?? null,
      done: Boolean(rawAi.done),
      priority: rawAi.priority ?? "medium",
      tags: Array.isArray(rawAi.tags) ? rawAi.tags : [],
      project: rawAi.project ?? fallbackProject,
      assignee: rawAi.assignee ?? null,
      waiting: Boolean(rawAi.waiting || rawAi.assignee),
    });
    const aiNorm = norm(ai.text);
    if (!aiNorm) continue;

    const existing = result.find((p) => {
      const pNorm = norm(p.text);
      return pNorm === aiNorm || pNorm.includes(aiNorm) || aiNorm.includes(pNorm);
    });

    if (existing) {
      if (!existing.dueDate && ai.dueDate) existing.dueDate = ai.dueDate;
      if (!existing.project && ai.project) existing.project = ai.project;
      if (!existing.assignee && ai.assignee) {
        existing.assignee = ai.assignee;
        existing.waiting = Boolean(ai.waiting);
      }
      if (existing.priority === "medium" && ai.priority && ai.priority !== "medium") {
        existing.priority = ai.priority;
      }
      for (const tag of ai.tags ?? []) {
        if (!existing.tags.includes(tag)) existing.tags.push(tag);
      }
    } else {
      result.push(ai);
    }
  }

  return result;
}

/**
 * Toggles a specific task checkbox (`- [ ]` <-> `- [x]`) in raw Markdown text.
 */
export function toggleTaskInMarkdown(
  markdown: string,
  task: Pick<ExtractedTask, "text" | "lineIndex">
): string | null {
  const lines = markdown.split(/\r?\n/);

  const toggleLine = (idx: number): boolean => {
    if (idx < 0 || idx >= lines.length) return false;
    const line = lines[idx];
    if (/^\s*[-*]\s+\[ \]/.test(line)) {
      lines[idx] = line.replace(/^(\s*[-*]\s+)\[ \]/, "$1[x]");
      return true;
    }
    if (/^\s*[-*]\s+\[[xX]\]/.test(line)) {
      lines[idx] = line.replace(/^(\s*[-*]\s+)\[[xX]\]/, "$1[ ]");
      return true;
    }
    return false;
  };

  if (typeof task.lineIndex === "number" && toggleLine(task.lineIndex)) {
    return lines.join("\n");
  }

  const needle = task.text.toLowerCase().trim();
  for (let i = 0; i < lines.length; i++) {
    if (/^\s*[-*]\s+\[[ xX]\]/.test(lines[i]) && lines[i].toLowerCase().includes(needle)) {
      if (toggleLine(i)) return lines.join("\n");
    }
  }

  return null;
}
