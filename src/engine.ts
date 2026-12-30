import {
  buildGraphEdges,
  cosineSimilarity,
  detectCommunities,
  matchStableClusters,
} from "./graph";
import {
  buildAgentRulesMarkdown,
  buildAufgabenMarkdown,
  buildClusterMarkdown,
  buildFokusMarkdown,
  buildHeuteMarkdown,
  sanitizeFilename,
} from "./markdown";
import { AIProvider } from "./providers";
import {
  detectTrailingAssignee,
  extractFrontmatterProject,
  inferProjectFromPath,
  isOwnAssignee,
  mergeTasks,
  parseMarkdownTasks,
} from "./tasks";
import {
  BrainPersistedData,
  ClusterInfo,
  IndexedNote,
  NoteKind,
} from "./types";

export interface VaultFileInfo {
  path: string;
  extension: string;
  mtime: number;
}

export interface VaultBridge {
  listFiles(): VaultFileInfo[];
  exists(path: string): boolean;
  readText(path: string): Promise<string>;
  readBinaryBase64(path: string): Promise<string>;
  writeBrainFile(path: string, content: string): Promise<void>;
  deleteBrainFile(path: string): Promise<void>;
  listBrainClusterFiles(clusterDir: string): string[];
  moveInboxFile?(fromPath: string, toPath: string): Promise<string | null>;
  getAttachmentsFolder?(): string;
}

const IMAGE_EXTS = new Set(["png", "jpg", "jpeg", "webp"]);
const AUDIO_EXTS = new Set(["m4a", "mp3", "wav", "ogg", "webm"]);

const MIME_BY_EXT: Record<string, string> = {
  png: "image/png",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  webp: "image/webp",
  m4a: "audio/mp4",
  mp3: "audio/mpeg",
  wav: "audio/wav",
  ogg: "audio/ogg",
  webm: "audio/webm",
};

function hashString(input: string): string {
  let h = 2166136261;
  for (let i = 0; i < input.length; i++) {
    h ^= input.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return (h >>> 0).toString(16);
}

function isoDateFromMs(ms: number): string {
  const d = new Date(ms);
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, "0");
  const day = String(d.getDate()).padStart(2, "0");
  return `${y}-${m}-${day}`;
}

export function extractFrontmatterCluster(markdown: string): string | undefined {
  const fm = markdown.match(/^---\r?\n([\s\S]*?)\r?\n---/);
  if (!fm) return undefined;
  const line = fm[1].match(/^brain_cluster\s*:\s*(.+)$/m);
  if (!line) return undefined;
  return line[1].trim().replace(/^["']|["']$/g, "") || undefined;
}

export function detectArchivedNote(markdown: string | undefined, path: string): boolean {
  const lowerPath = path.toLowerCase();
  if (/(?:^|\/)(?:archiv|archive|abgeschlossen)\//i.test(lowerPath)) {
    return true;
  }
  if (!markdown) return false;
  if (/(?:^|[·|]\s*)Rolle\s*:\s*(?:archived|archiv|archiviert)\b/im.test(markdown)) {
    return true;
  }
  const fm = markdown.match(/^---\r?\n([\s\S]*?)\r?\n---/);
  if (!fm) return false;
  if (/^brain_archived\s*:\s*true\b/im.test(fm[1])) return true;
  const statusMatch = fm[1].match(/^status\s*:\s*(.+)$/im);
  if (statusMatch) {
    const val = statusMatch[1].trim().replace(/^["']|["']$/g, "").toLowerCase();
    if (["done", "completed", "abgeschlossen", "erledigt", "archived", "archiv", "archiviert"].includes(val)) {
      return true;
    }
  }
  return false;
}

export function detectReferenceNote(markdown: string | undefined, path: string): boolean {
  const lowerPath = path.toLowerCase();
  if (/(?:^|\/)(?:clippings|resources|referenz|reference|playbooks|literatur|quellen|reading)\//i.test(lowerPath)) {
    return true;
  }
  if (!markdown) return false;
  if (/(?:^|[·|]\s*)Rolle\s*:\s*(?:reference|referenz|clipping|resource)\b/im.test(markdown)) {
    return true;
  }
  const fm = markdown.match(/^---\r?\n([\s\S]*?)\r?\n---/);
  if (!fm) return false;
  if (/^(?:brain_role|type|status)\s*:\s*["']?(?:reference|referenz|clipping|resource)["']?\b/im.test(fm[1])) {
    return true;
  }
  // Obsidian Web Clipper typically adds `source: http...` or `author:` + `published:`
  if (/^source\s*:\s*["']?https?:\/\//im.test(fm[1])) {
    return true;
  }
  return false;
}

export function extractNoteTags(markdown: string): string[] {
  const tags = new Set<string>();
  const ignored = new Set(["task", "todo", "aufgabe", "high", "hoch", "medium", "mittel", "low", "niedrig", "p1", "p2", "p3"]);

  // 1. Frontmatter tags: [a, b] or YAML list
  const fm = markdown.match(/^---\r?\n([\s\S]*?)\r?\n---/);
  if (fm) {
    const inlineList = fm[1].match(/^tags\s*:\s*\[([^\]]*)\]/im);
    if (inlineList) {
      for (const raw of inlineList[1].split(",")) {
        const clean = raw.trim().replace(/^["'#]+|["']+$/g, "");
        if (clean && !ignored.has(clean.toLowerCase())) tags.add(clean);
      }
    } else {
      const block = fm[1].match(/^tags\s*:\s*\r?\n((?:\s*-\s*.+\r?\n?)+)/im);
      if (block) {
        for (const line of block[1].split(/\r?\n/)) {
          const item = line.match(/^\s*-\s*(.+)$/);
          if (!item) continue;
          const clean = item[1].trim().replace(/^["'#]+|["']+$/g, "");
          if (clean && !ignored.has(clean.toLowerCase())) tags.add(clean);
        }
      }
    }
  }

  // 2. Inline #tags in body (strip frontmatter first)
  const body = fm ? markdown.slice(fm[0].length) : markdown;
  for (const m of body.matchAll(/(?:^|\s)#([a-zA-ZäöüÄÖÜß][a-zA-ZäöüÄÖÜß0-9_/-]{1,32})/g)) {
    const clean = m[1].trim();
    if (!ignored.has(clean.toLowerCase()) && !/^(?:projekt|project|p)\//i.test(clean)) {
      tags.add(clean);
    }
  }

  return Array.from(tags).slice(0, 12);
}

export function extractLinksAndBreadcrumbs(
  markdown: string,
  allNotePaths: string[]
): { explicitLinks: string[]; breadcrumbs: string[] } {
  const matches = markdown.matchAll(/\[\[([^\]|#]+)(?:#[^\]|]+)?(?:\|[^\]]+)?\]\]/g);
  const explicitLinks: string[] = [];
  const breadcrumbs: string[] = [];

  for (const m of matches) {
    const rawTarget = m[1].trim();
    if (!rawTarget) continue;
    const normalized = rawTarget.toLowerCase();

    const hit = allNotePaths.find((p) => {
      const lower = p.toLowerCase();
      const baseName = lower.split("/").pop() ?? "";
      const baseNoExt = baseName.replace(/\.excalidraw\.md$|\.md$/i, "");
      return (
        lower === normalized ||
        lower === `${normalized}.md` ||
        baseName === normalized ||
        baseNoExt === normalized
      );
    });

    if (hit) {
      if (!explicitLinks.includes(hit)) explicitLinks.push(hit);
    } else if (!breadcrumbs.includes(rawTarget)) {
      breadcrumbs.push(rawTarget);
    }
  }
  return { explicitLinks, breadcrumbs };
}

export function extractExplicitLinks(
  markdown: string,
  allNotePaths: string[]
): string[] {
  return extractLinksAndBreadcrumbs(markdown, allNotePaths).explicitLinks;
}

function extractExcalidrawPlainText(markdown: string): string {
  const section = markdown.match(/##\s+Text Elements\s*\r?\n([\s\S]*?)(?:\r?\n%%|\r?\n##\s+|$)/i);
  if (!section) return "";
  return section[1]
    .replace(/\^[a-zA-Z0-9_-]+/g, "")
    .trim();
}

export function isAttachmentPath(notePath: string, attachmentsFolder = "Attachments"): boolean {
  const cleanAtt = (attachmentsFolder || "")
    .replace(/\\/g, "/")
    .replace(/^(\.\/|\/)+|\/+$/g, "")
    .trim()
    .toLowerCase();
  if (!cleanAtt || cleanAtt === ".") return false;
  const lower = notePath.replace(/\\/g, "/").replace(/^\/+/, "").toLowerCase();
  return lower === cleanAtt || lower.startsWith(`${cleanAtt}/`);
}

/**
 * Resolves the domain ("work" | "personal" | "neutral") for files stored inside the
 * configured Attachments folder by inheriting the domain of the notes that link/embed them.
 * Unreferenced attachments stay "neutral" so work screenshots never leak into Privat.
 */
export function buildAttachmentDomainMap(
  notes: Iterable<IndexedNote>,
  workFolders: string[] = ["ZWP", "precise"],
  attachmentsFolder = "Attachments"
): Map<string, "work" | "personal" | "neutral"> {
  const map = new Map<string, "work" | "personal" | "neutral">();
  const cleanAtt = (attachmentsFolder || "")
    .replace(/\\/g, "/")
    .replace(/^(\.\/|\/)+|\/+$/g, "")
    .trim();
  if (!cleanAtt || cleanAtt === ".") return map;

  const refDomains = new Map<string, Set<"work" | "personal">>();
  const allNotes = Array.from(notes);
  for (const n of allNotes) {
    if (isAttachmentPath(n.path, cleanAtt)) continue;
    const ownerDomain = classifyDomainBucket(n.path, workFolders);
    if (ownerDomain === "neutral") continue;
    for (const target of n.explicitLinks ?? []) {
      if (!isAttachmentPath(target, cleanAtt)) continue;
      let set = refDomains.get(target);
      if (!set) {
        set = new Set();
        refDomains.set(target, set);
      }
      set.add(ownerDomain);
    }
  }

  for (const n of allNotes) {
    if (!isAttachmentPath(n.path, cleanAtt)) continue;
    const domains = refDomains.get(n.path);
    if (domains?.has("work")) {
      map.set(n.path, "work");
    } else if (domains?.has("personal")) {
      map.set(n.path, "personal");
    } else {
      map.set(n.path, "neutral");
    }
  }
  return map;
}

export function classifyDomainBucket(
  notePath: string,
  workFolders: string[] = ["ZWP", "precise"],
  attachmentsFolder = "",
  attachmentDomains?: Map<string, "work" | "personal" | "neutral">
): "work" | "personal" | "neutral" {
  const lower = notePath.replace(/\\/g, "/").replace(/^\/+/, "").toLowerCase();
  if (lower === "clippings" || lower.startsWith("clippings/")) {
    return "neutral";
  }
  if (attachmentsFolder && isAttachmentPath(notePath, attachmentsFolder)) {
    return attachmentDomains?.get(notePath) ?? "neutral";
  }
  if (lower === "precise" || lower.startsWith("precise/")) {
    return "personal";
  }
  const folders = (workFolders.length > 0 ? workFolders : ["ZWP", "precise"])
    .map((f) => f.replace(/\\/g, "/").replace(/^\/+|\/+$/g, "").trim().toLowerCase())
    .filter(Boolean);
  for (const wf of folders) {
    if (lower === wf || lower.startsWith(`${wf}/`)) {
      return "work";
    }
  }
  return "personal";
}

export function isBrainGeneratedMarkdown(markdown: string): boolean {
  const fmMatch = markdown.match(/^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/);
  if (!fmMatch) return false;
  return /^\s*brain_generated\s*:\s*true\s*$/im.test(fmMatch[1]);
}

export function isHealthPrivatePath(notePath: string): boolean {
  const lower = notePath.replace(/\\/g, "/").replace(/^\/+/, "").toLowerCase();
  return lower === "privat/health" || lower.startsWith("privat/health/");
}

export function stripBrain2HealthBlock(markdown: string): string {
  return markdown.replace(
    /<!--\s*brain2-health:start\s*-->[\s\S]*?<!--\s*brain2-health:end\s*-->/gi,
    ""
  );
}

export function classifyFile(
  file: VaultFileInfo,
  brainFolder: string,
  allPathsSet: Set<string>
): NoteKind | null {
  const cleanBrain = (brainFolder || "_brain")
    .replace(/\\/g, "/")
    .replace(/^\/+|\/+$/g, "")
    .trim()
    .toLowerCase();
  const lower = file.path.replace(/\\/g, "/").replace(/^\/+/, "").toLowerCase();
  if (
    (cleanBrain && (lower === cleanBrain || lower.startsWith(`${cleanBrain}/`))) ||
    isHealthPrivatePath(lower) ||
    lower.startsWith(".obsidian/") ||
    lower.startsWith(".trash/") ||
    lower === "_today.md"
  ) {
    return null;
  }
  if (lower.endsWith(".excalidraw.md")) {
    return "excalidraw";
  }

  // Skip auto-exported Excalidraw PNGs when the companion .excalidraw.md exists
  if (lower.endsWith(".excalidraw.png")) {
    const companionMd = file.path.replace(/\.png$/i, ".md");
    if (allPathsSet.has(companionMd)) return null;
  }

  // Skip raw Obsidian pasted screenshot attachments so they don't form standalone clusters
  const baseName = lower.split("/").pop() ?? "";
  if (/^pasted image \d+\.(png|jpe?g|webp)$/i.test(baseName)) {
    return null;
  }

  const ext = file.extension.toLowerCase();
  if (ext === "md") return "note";
  if (IMAGE_EXTS.has(ext)) return "image";
  if (AUDIO_EXTS.has(ext)) return "audio";
  return null;
}

export class BrainEngine {
  constructor(
    private readonly vault: VaultBridge,
    private readonly provider: AIProvider,
    private readonly data: BrainPersistedData,
    private readonly saveState: () => Promise<void>,
    private readonly onStatus?: (msg: string) => void
  ) {}

  enqueuePath(path: string): void {
    const existing = this.data.queue.find((j) => j.path === path);
    if (existing) {
      existing.nextRetryAt = 0;
      return;
    }
    this.data.queue.push({ path, attempts: 0, nextRetryAt: 0 });
  }

  removeDeletedPaths(currentPaths: Set<string>): boolean {
    let changed = false;
    for (const p of Object.keys(this.data.notes)) {
      if (!currentPaths.has(p)) {
        delete this.data.notes[p];
        changed = true;
      }
    }
    this.data.queue = this.data.queue.filter((j) => currentPaths.has(j.path));
    return changed;
  }

  /**
   * Scans the vault for new/changed files, queues them, processes pending jobs,
   * updates the association graph + clusters, and regenerates _brain/.
   * Never modifies any file outside _brain/.
   */
  async syncAll(nowMs: number = Date.now()): Promise<{
    processed: number;
    failed: number;
    clusters: number;
    lastError?: string;
  }> {
    const allFiles = this.vault.listFiles();
    const allPathsSet = new Set(allFiles.map((f) => f.path));
    const eligibleFiles = allFiles.filter(
      (f) => classifyFile(f, this.data.settings.brainFolder, allPathsSet) !== null
    );
    const eligiblePaths = new Set(eligibleFiles.map((f) => f.path));

    let dirty = this.removeDeletedPaths(eligiblePaths);

    for (const file of eligibleFiles) {
      const indexed = this.data.notes[file.path];
      if (!indexed || indexed.mtime !== file.mtime) {
        this.enqueuePath(file.path);
      }
    }

    let processed = 0;
    let failed = 0;
    let lastError: string | undefined;
    const filesByPath = new Map(eligibleFiles.map((f) => [f.path, f]));
    const allNotePaths = eligibleFiles.map((f) => f.path);

    const totalJobs = this.data.queue.length;
    let doneCount = 0;
    const remainingQueue = [];
    for (const job of this.data.queue) {
      if (job.nextRetryAt > nowMs) {
        remainingQueue.push(job);
        continue;
      }
      const file = filesByPath.get(job.path);
      if (!file) continue;

      const kind = classifyFile(file, this.data.settings.brainFolder, allPathsSet);
      if (!kind) continue;

      doneCount++;
      try {
        this.onStatus?.(`Verarbeite ${doneCount}/${totalJobs}: ${file.path}`);
        const updated = await this.processFile(file, kind, allNotePaths, nowMs);
        if (updated) {
          processed++;
          dirty = true;
        }
      } catch (err) {
        failed++;
        const msg = err instanceof Error ? err.message : String(err);
        lastError = msg;
        const attempts = job.attempts + 1;
        const backoffMs = Math.min(30 * 60 * 1000, Math.pow(2, attempts) * 15_000);
        remainingQueue.push({
          path: job.path,
          attempts,
          nextRetryAt: nowMs + backoffMs,
          lastError: msg,
        });
      }
    }

    this.data.queue = remainingQueue;

    const workFolders = this.data.settings.workFolders ?? ["ZWP", "precise"];
    const attachmentsFolder =
      (this.data.settings.attachmentsFolder || "").trim() ||
      this.vault.getAttachmentsFolder?.() ||
      "Attachments";
    const attachmentDomains = buildAttachmentDomainMap(
      Object.values(this.data.notes),
      workFolders,
      attachmentsFolder
    );
    const hasMixedDomainCluster = this.data.clusters.some((c) => {
      const buckets = new Set(
        c.notePaths.map((p) =>
          classifyDomainBucket(p, workFolders, attachmentsFolder, attachmentDomains)
        )
      );
      return buckets.size > 1;
    });

    if (dirty || this.data.clusters.length === 0 || hasMixedDomainCluster) {
      await this.rebuildGraphAndBrain(nowMs);
    }

    await this.saveState();
    this.onStatus?.("Bereit");
    return { processed, failed, clusters: this.data.clusters.length, lastError };
  }

  private async processFile(
    file: VaultFileInfo,
    kind: NoteKind,
    allNotePaths: string[],
    nowMs: number
  ): Promise<boolean> {
    let markdownText: string | undefined;
    let binaryBase64: string | undefined;
    let mimeType: string | undefined;
    let contentHash = "";
    let explicitLinks: string[] = [];
    let breadcrumbs: string[] = [];
    let noteTags: string[] = [];
    let pinnedCluster: string | undefined;

    if (kind === "note") {
      const rawMarkdown = await this.vault.readText(file.path);
      if (isBrainGeneratedMarkdown(rawMarkdown)) {
        if (this.data.notes[file.path]) {
          delete this.data.notes[file.path];
          return true;
        }
        return false;
      }
      markdownText = stripBrain2HealthBlock(rawMarkdown);
      contentHash = hashString(markdownText);
      const parsedLinks = extractLinksAndBreadcrumbs(markdownText, allNotePaths);
      explicitLinks = parsedLinks.explicitLinks;
      breadcrumbs = parsedLinks.breadcrumbs;
      noteTags = extractNoteTags(markdownText);
      pinnedCluster = extractFrontmatterCluster(markdownText);
    } else if (kind === "excalidraw") {
      const rawMd = await this.vault.readText(file.path);
      const plainText = extractExcalidrawPlainText(rawMd);
      pinnedCluster = extractFrontmatterCluster(rawMd);
      const parsedLinks = extractLinksAndBreadcrumbs(plainText, allNotePaths);
      explicitLinks = parsedLinks.explicitLinks;
      breadcrumbs = parsedLinks.breadcrumbs;
      noteTags = extractNoteTags(rawMd);

      const pngPath = file.path.replace(/\.md$/i, ".png");
      if (this.vault.exists(pngPath)) {
        binaryBase64 = await this.vault.readBinaryBase64(pngPath);
        mimeType = "image/png";
      }
      markdownText = plainText || undefined;
      contentHash = hashString(`${plainText}::${binaryBase64 ?? ""}`);
    } else {
      binaryBase64 = await this.vault.readBinaryBase64(file.path);
      mimeType = MIME_BY_EXT[file.extension.toLowerCase()];
      contentHash = hashString(`${file.path}::${binaryBase64}`);
    }

    const existing = this.data.notes[file.path];
    if (existing && existing.contentHash === contentHash) {
      existing.mtime = file.mtime;
      return false;
    }

    const myName = this.data.settings.myName ?? "";
    const extraction = await this.provider.extract({
      path: file.path,
      kind,
      referenceDateIso: isoDateFromMs(file.mtime),
      myName,
      markdownText,
      binaryBase64,
      mimeType,
    });

    const projectTags = this.data.settings.projectTags ?? [];
    const parsedTasks = markdownText
      ? parseMarkdownTasks(markdownText, file.path, projectTags)
      : [];
    const fallbackProject =
      (markdownText ? extractFrontmatterProject(markdownText, projectTags) : null) ??
      inferProjectFromPath(file.path);
    const mergedTasks = mergeTasks(parsedTasks, extraction.tasks, fallbackProject, myName);

    // Combine note-level tags with any task-level tags
    const allTagsSet = new Set<string>(noteTags);
    for (const t of mergedTasks) {
      for (const g of t.tags ?? []) allTagsSet.add(g);
    }

    const embedSource = [
      extraction.title,
      extraction.summary,
      extraction.transcriptOrOcr ?? "",
      extraction.entities.join(", "),
      Array.from(allTagsSet).join(", "),
    ]
      .filter(Boolean)
      .join("\n");

    const embedding = await this.provider.embed(embedSource);

    const indexed: IndexedNote = {
      path: file.path,
      kind,
      mtime: file.mtime,
      contentHash,
      title: extraction.title,
      summary: extraction.summary,
      transcriptOrOcr: extraction.transcriptOrOcr,
      entities: extraction.entities,
      tags: Array.from(allTagsSet),
      breadcrumbs,
      tasks: mergedTasks,
      explicitLinks,
      pinnedCluster,
      archived: detectArchivedNote(markdownText, file.path),
      reference: detectReferenceNote(markdownText, file.path),
      embedding,
      processedAt: nowMs,
    };

    this.data.notes[file.path] = indexed;
    return true;
  }

  private async autoSortInboxNotes(): Promise<void> {
    if (this.data.settings.autoSortInbox === false) return;
    if (!this.vault.moveInboxFile) return;

    const inboxDir = (this.data.settings.inboxFolder || "@inbox")
      .replace(/^\/+|\/+$/g, "")
      .trim();
    if (!inboxDir) return;
    const inboxPrefix = `${inboxDir.toLowerCase()}/`;
    const brainDir = (this.data.settings.brainFolder || "_brain")
      .replace(/^\/+|\/+$/g, "")
      .trim();

    const allNotes = Object.values(this.data.notes);
    const inboxNotes = allNotes.filter((n) => n.path.toLowerCase().startsWith(inboxPrefix));
    if (inboxNotes.length === 0) return;

    const existingOutsideInbox = allNotes.filter(
      (n) => !n.path.toLowerCase().startsWith(inboxPrefix)
    );
    if (existingOutsideInbox.length === 0) return;

    for (const note of inboxNotes) {
      const targetFolder = pickDynamicFolderForInboxNote(
        note,
        existingOutsideInbox,
        inboxDir,
        brainDir
      );
      if (!targetFolder) continue;

      const fileName = note.path.split("/").pop();
      if (!fileName) continue;
      const targetPath = `${targetFolder}/${fileName}`;
      if (this.vault.exists(targetPath)) continue;

      const movedPath = await this.vault.moveInboxFile(note.path, targetPath);
      if (!movedPath || movedPath === note.path) continue;

      const oldPath = note.path;
      delete this.data.notes[oldPath];
      note.path = movedPath;
      this.data.notes[movedPath] = note;
      existingOutsideInbox.push(note);
    }
  }

  async rebuildGraphAndBrain(nowMs: number = Date.now()): Promise<void> {
    await this.autoSortInboxNotes();
    const notes = Object.values(this.data.notes);
    const notesByPath = new Map(notes.map((n) => [n.path, n]));

    this.onStatus?.("Aktualisiere Graph & Cluster…");
    const edges = buildGraphEdges(
      notes,
      this.data.settings.similarityThreshold,
      this.data.settings.maxRelatedPerNote,
      this.data.savedAssociations ?? []
    );

    const workFolders = this.data.settings.workFolders ?? ["ZWP", "precise"];
    const attachmentsFolder =
      (this.data.settings.attachmentsFolder || "").trim() ||
      this.vault.getAttachmentsFolder?.() ||
      "Attachments";
    const attachmentDomains = buildAttachmentDomainMap(notes, workFolders, attachmentsFolder);
    const bucketedNotes: Record<"work" | "personal" | "neutral", IndexedNote[]> = {
      work: [],
      personal: [],
      neutral: [],
    };
    for (const n of notes) {
      bucketedNotes[
        classifyDomainBucket(n.path, workFolders, attachmentsFolder, attachmentDomains)
      ].push(n);
    }

    const communities = new Map<string, string[]>();
    for (const bucket of ["work", "personal", "neutral"] as const) {
      const subNotes = bucketedNotes[bucket];
      if (subNotes.length === 0) continue;
      const subComms = detectCommunities(subNotes, edges);
      for (const [key, members] of subComms.entries()) {
        // Keep exact key if it is an explicit pinnedCluster name, otherwise namespace by bucket
        const isPinned = members.some((p) => notesByPath.get(p)?.pinnedCluster?.trim() === key);
        const mergedKey = isPinned ? key : `${bucket}::${key}`;
        const existingMembers = communities.get(mergedKey);
        if (existingMembers) {
          existingMembers.push(...members);
        } else {
          communities.set(mergedKey, [...members]);
        }
      }
    }
    const matched = matchStableClusters(
      communities,
      this.data.clusters,
      notesByPath,
      nowMs
    );

    const newClusters: ClusterInfo[] = [];
    for (const m of matched) {
      let name = m.pinnedName || m.existingName;
      let summary = m.existingSummary ?? "";

      if (!name) {
        const summaries = m.notePaths
          .map((p) => notesByPath.get(p))
          .filter((n): n is IndexedNote => Boolean(n))
          .map((n) => `${n.title}: ${n.summary}`);
        const named = await this.provider.nameCluster(summaries);
        name = named.name;
        summary = named.summary;
      }

      newClusters.push({
        id: m.id,
        name,
        summary,
        notePaths: m.notePaths,
        prominence: m.prominence,
        tier: m.tier,
      });
    }

    this.data.edges = edges;
    this.data.clusters = newClusters;
    this.data.lastClusteredAt = nowMs;

    // Write _brain/ artifacts (never touches user notes)
    const myName = this.data.settings.myName ?? "";
    for (const note of notes) {
      for (const t of note.tasks) {
        if (t.assignee && isOwnAssignee(t.assignee, myName)) {
          t.assignee = null;
          t.waiting = false;
        } else if (!t.assignee) {
          const hit = detectTrailingAssignee(t.text, myName);
          if (hit.assignee) {
            t.assignee = hit.assignee;
            t.waiting = hit.waiting;
            t.text = hit.cleanedText || t.text;
          }
        }
      }
    }

    const brainDir = this.data.settings.brainFolder.replace(/\/+$/, "");
    const clusterDir = `${brainDir}/Cluster`;

    const archivedPathsSet = new Set(this.data.archivedPaths ?? []);
    const archivedProjectsSet = new Set(this.data.archivedProjects ?? []);

    const fokusMd = buildFokusMarkdown(
      newClusters,
      notesByPath,
      brainDir,
      nowMs,
      archivedPathsSet,
      archivedProjectsSet
    );
    await this.vault.writeBrainFile(`${brainDir}/Fokus.md`, fokusMd);

    const aufgabenMd = buildAufgabenMarkdown(
      newClusters,
      notesByPath,
      brainDir,
      nowMs,
      archivedPathsSet,
      archivedProjectsSet
    );
    await this.vault.writeBrainFile(`${brainDir}/Aufgaben.md`, aufgabenMd);

    const heuteMd = buildHeuteMarkdown(
      newClusters,
      notesByPath,
      brainDir,
      nowMs,
      archivedPathsSet,
      archivedProjectsSet
    );
    await this.vault.writeBrainFile("_Today.md", heuteMd);
    await this.vault.writeBrainFile(`${brainDir}/Heute.md`, heuteMd);

    const agentRulesMd = buildAgentRulesMarkdown(
      newClusters,
      notesByPath,
      brainDir,
      nowMs,
      archivedProjectsSet,
      this.data.settings.projectTags ?? [],
      this.data.settings.workFolders ?? ["ZWP", "precise"],
      this.data.settings.inboxFolder || "@inbox"
    );
    await this.vault.writeBrainFile(`${brainDir}/AGENT_RULES.md`, agentRulesMd);

    const expectedClusterFiles = new Set<string>();
    for (const cluster of newClusters) {
      const filePath = `${clusterDir}/${sanitizeFilename(cluster.name)}.md`;
      expectedClusterFiles.add(filePath);
      const md = buildClusterMarkdown(cluster, notesByPath, edges, brainDir, nowMs);
      await this.vault.writeBrainFile(filePath, md);
    }

    // Clean up stale cluster files inside _brain/Cluster/
    for (const existingPath of this.vault.listBrainClusterFiles(clusterDir)) {
      if (!expectedClusterFiles.has(existingPath)) {
        await this.vault.deleteBrainFile(existingPath);
      }
    }
  }
}

/**
 * Dynamically picks the best existing vault folder for a note currently in `inboxFolder`.
 * Never invents new folders; returns null if no existing folder is a confident match.
 */
export function pickDynamicFolderForInboxNote(
  note: IndexedNote,
  existingNotes: IndexedNote[],
  inboxFolder = "@inbox",
  brainFolder = "_brain"
): string | null {
  const cleanInbox = inboxFolder.replace(/^\/+|\/+$/g, "").trim().toLowerCase();
  const cleanBrain = brainFolder.replace(/^\/+|\/+$/g, "").trim().toLowerCase();

  const folderBuckets = new Map<
    string,
    { embeddings: number[][]; tags: Set<string>; leafLower: string }
  >();

  for (const existing of existingNotes) {
    const slashIdx = existing.path.lastIndexOf("/");
    if (slashIdx <= 0) continue;
    const folder = existing.path.slice(0, slashIdx);
    const lowerF = folder.toLowerCase();
    if (
      lowerF.startsWith(".") ||
      lowerF === cleanBrain ||
      lowerF.startsWith(`${cleanBrain}/`) ||
      lowerF === cleanInbox ||
      lowerF.startsWith(`${cleanInbox}/`) ||
      lowerF === "clippings" ||
      lowerF.startsWith("clippings/")
    ) {
      continue;
    }

    const leafLower = (folder.split("/").pop() || folder).toLowerCase();
    let bucket = folderBuckets.get(folder);
    if (!bucket) {
      bucket = { embeddings: [], tags: new Set<string>(), leafLower };
      folderBuckets.set(folder, bucket);
    }
    if (existing.embedding && existing.embedding.length > 0) {
      bucket.embeddings.push(existing.embedding);
    }
    for (const t of existing.tags ?? []) {
      const k = t.trim().toLowerCase();
      if (k) bucket.tags.add(k);
    }
  }

  if (folderBuckets.size === 0) return null;

  // Stage 1: Deterministic signal (exact tag / project / sport keyword matching an existing folder)
  const noteSignals = new Set<string>();
  for (const t of note.tags ?? []) noteSignals.add(t.trim().toLowerCase());
  for (const e of note.entities ?? []) noteSignals.add(e.trim().toLowerCase());
  for (const task of note.tasks ?? []) {
    if (task.project) noteSignals.add(task.project.trim().toLowerCase());
    for (const t of task.tags ?? []) noteSignals.add(t.trim().toLowerCase());
  }
  const titleWords = `${note.title} ${note.summary}`.toLowerCase();

  const directMatches: string[] = [];
  for (const [folder, bucket] of folderBuckets.entries()) {
    const leaf = bucket.leafLower;
    if (leaf === "_wkt") {
      if (
        noteSignals.has("sport") ||
        noteSignals.has("workout") ||
        noteSignals.has("training") ||
        /\b(workout|training|kniebeugen|bankdrücken|kreuzheben|pr\b|sätze)\b/i.test(titleWords)
      ) {
        directMatches.push(folder);
      }
      continue;
    }
    if (leaf.length >= 3 && noteSignals.has(leaf)) {
      directMatches.push(folder);
    }
  }
  if (directMatches.length === 1) {
    return directMatches[0];
  }

  // Stage 2: Dynamic embedding centroid similarity across all existing folders
  if (!note.embedding || note.embedding.length === 0) return null;
  const dim = note.embedding.length;

  const scored: Array<{ folder: string; score: number }> = [];
  for (const [folder, bucket] of folderBuckets.entries()) {
    const matchingDim = bucket.embeddings.filter((v) => v.length === dim);
    if (matchingDim.length === 0) continue;

    const centroid = new Array<number>(dim).fill(0);
    for (const vec of matchingDim) {
      for (let i = 0; i < dim; i++) centroid[i] += vec[i];
    }
    for (let i = 0; i < dim; i++) centroid[i] /= matchingDim.length;

    let sim = cosineSimilarity(note.embedding, centroid);
    let tagOverlap = 0;
    for (const t of note.tags ?? []) {
      if (bucket.tags.has(t.trim().toLowerCase())) tagOverlap++;
    }
    if (tagOverlap > 0) sim += Math.min(0.06, tagOverlap * 0.03);
    scored.push({ folder, score: sim });
  }

  scored.sort((a, b) => b.score - a.score);
  if (scored.length === 0) return null;

  const best = scored[0];
  const second = scored[1];
  const clearMargin = !second || best.score - second.score >= 0.04;
  if (best.score >= 0.62 && clearMargin) {
    return best.folder;
  }

  return null;
}
