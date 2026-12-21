import { ExtractedTask } from "./types";

const IGNORED_META_TAGS = new Set(["task", "todo", "aufgabe"]);

/**
 * Extracts frontmatter `project:` (or `projekt:`) if present.
 */
export function extractFrontmatterProject(markdown: string): string | null {
  const fm = markdown.match(/^---\r?\n([\s\S]*?)\r?\n---/);
  if (!fm) return null;
  const match = fm[1].match(/^(?:project|projekt)\s*:\s*(.+)$/im);
  if (!match) return null;
  return match[1].trim().replace(/^["']|["']$/g, "") || null;
}

/**
 * Infers a default project name from the note's top-level folder (if not root).
 * Example: "Operon/Meeting.md" -> "Operon", "ZWP/Verteiler.md" -> "ZWP".
 */
export function inferProjectFromPath(path: string): string | null {
  const parts = path.split("/").filter(Boolean);
  if (parts.length < 2) return null;
  const folder = parts[0].trim();
  if (!folder || folder.startsWith("_") || folder.startsWith(".")) return null;
  return folder;
}

/**
 * Deterministically parses Markdown tasks (`- [ ] ...` / `- [x] ...`) with:
 * - `#tags` for topics (e.g. `#revit`, `#elektro`, `#budget`)
 * - project via `projekt:Name` / `project:Name`, `#projekt/Name` / `#p/Name`,
 *   frontmatter `project:`, or top-level folder
 * - due date via `📅 YYYY-MM-DD`, `@YYYY-MM-DD`, `due:YYYY-MM-DD`, or bare `YYYY-MM-DD`
 * - exact `lineIndex` so Brain2 can toggle `- [ ]` <-> `- [x]` directly in the source note.
 */
export function parseMarkdownTasks(markdown: string, notePath: string): ExtractedTask[] {
  const lines = markdown.split(/\r?\n/);
  const defaultProject =
    extractFrontmatterProject(markdown) ?? inferProjectFromPath(notePath);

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

    // 1. Extract explicit due date
    let dueDate: string | null = null;
    const dueMatch =
      body.match(/(?:📅|due:|@)\s*(\d{4}-\d{2}-\d{2})/i) ??
      body.match(/\b(\d{4}-\d{2}-\d{2})\b/);
    if (dueMatch) {
      dueDate = dueMatch[1];
      body = body.replace(dueMatch[0], " ");
    }

    // 2. Extract explicit project (`project:Atlas`, `projekt:Atlas`, `#projekt/Atlas`, `#p/Atlas`)
    let project: string | null = defaultProject;
    const explicitProjMatch = body.match(/(?:project|projekt):([^\s#]+)/i);
    if (explicitProjMatch) {
      project = explicitProjMatch[1].trim();
      body = body.replace(explicitProjMatch[0], " ");
    }

    // 3. Extract #tags (topic tags; `#projekt/Name` or `#p/Name` sets project)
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
      tags,
      project,
      lineIndex: i,
    });
  }

  return tasks;
}

/**
 * Merges deterministically parsed Markdown tasks (which carry exact tags, project, and lineIndex)
 * with AI-extracted tasks (which may include relative due dates or implicit to-dos).
 */
export function mergeTasks(
  parsed: ExtractedTask[],
  aiTasks: ExtractedTask[],
  fallbackProject: string | null
): ExtractedTask[] {
  const result: ExtractedTask[] = parsed.map((t) => ({
    ...t,
    project: t.project ?? fallbackProject,
  }));

  const norm = (s: string) =>
    s
      .toLowerCase()
      .replace(/[^a-zäöüß0-9]+/g, " ")
      .trim();

  for (const ai of aiTasks) {
    const aiNorm = norm(ai.text);
    if (!aiNorm) continue;

    // If an AI task matches an already-parsed Markdown checkbox, enrich missing fields (e.g. relative dueDate)
    const existing = result.find((p) => {
      const pNorm = norm(p.text);
      return pNorm === aiNorm || pNorm.includes(aiNorm) || aiNorm.includes(pNorm);
    });

    if (existing) {
      if (!existing.dueDate && ai.dueDate) existing.dueDate = ai.dueDate;
      if (!existing.project && ai.project) existing.project = ai.project;
      for (const tag of ai.tags ?? []) {
        if (!existing.tags.includes(tag)) existing.tags.push(tag);
      }
    } else {
      result.push({
        text: ai.text.trim(),
        dueDate: ai.dueDate ?? null,
        done: Boolean(ai.done),
        tags: Array.isArray(ai.tags) ? ai.tags : [],
        project: ai.project ?? fallbackProject,
      });
    }
  }

  return result;
}

/**
 * Toggles a specific task checkbox (`- [ ]` <-> `- [x]`) in raw Markdown text.
 * Returns the updated Markdown or null if the line could not be safely matched.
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

  // Fallback: match by task text if line numbers shifted slightly
  const needle = task.text.toLowerCase().trim();
  for (let i = 0; i < lines.length; i++) {
    if (/^\s*[-*]\s+\[[ xX]\]/.test(lines[i]) && lines[i].toLowerCase().includes(needle)) {
      if (toggleLine(i)) return lines.join("\n");
    }
  }

  return null;
}
