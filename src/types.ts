export type ProviderKind = "gemini" | "openai" | "local";

export type NoteKind =
  | "note"
  | "excalidraw"
  | "image"
  | "audio";

export type TaskPriority = "high" | "medium" | "low";

export interface ExtractedTask {
  text: string;
  dueDate: string | null; // ISO YYYY-MM-DD or null
  done: boolean;
  priority?: TaskPriority; // explicit user/AI priority (default: medium)
  tags: string[]; // #thema tags without leading '#'
  project: string | null; // explicit project or inferred from folder/frontmatter/cluster
  assignee?: string | null; // delegated person via @Name (e.g. "Max")
  waiting?: boolean; // true if delegated (@Name) or tagged #warten/#waiting/#delegiert
  lineIndex?: number; // 0-based line index in source Markdown note for live check-off
}

export interface ExtractionResult {
  title: string;
  summary: string;
  transcriptOrOcr: string | null;
  entities: string[];
  tasks: ExtractedTask[];
}

export interface IndexedNote {
  path: string;
  kind: NoteKind;
  mtime: number;
  contentHash: string;
  title: string;
  summary: string;
  transcriptOrOcr: string | null;
  entities: string[];
  tags?: string[]; // note-level #tags (frontmatter + inline)
  breadcrumbs?: string[]; // unresolved [[links]] acting as shared bridges
  tasks: ExtractedTask[];
  explicitLinks: string[]; // resolved note paths from [[...]]
  pinnedCluster?: string; // optional manual cluster override from frontmatter
  archived?: boolean; // auto-detected from frontmatter status or folder (Archiv/)
  reference?: boolean; // auto-detected from Clippings/, Resources/, Playbooks/, or frontmatter
  embedding: number[];
  processedAt: number;
}

export interface WeeklySynthesis {
  generatedAt: number;
  markdown: string;
}

export interface GraphEdge {
  from: string; // note path
  to: string; // note path
  weight: number;
  type: "manual" | "auto";
  reason: string;
}

export interface ClusterInfo {
  id: string;
  name: string;
  summary: string;
  notePaths: string[];
  prominence: number; // 0..1
  tier: "urgent" | "active" | "dormant";
}

export interface ProminenceInfo {
  score: number; // 0..1
  tier: "urgent" | "active" | "dormant";
  nearestDueDays: number | null;
}

export interface PendingJob {
  path: string;
  attempts: number;
  nextRetryAt: number;
  lastError?: string;
}

export interface BrainSettings {
  provider: ProviderKind;
  geminiApiKey: string;
  geminiModel: string;
  geminiEmbeddingModel: string;
  openaiApiKey: string;
  openaiModel: string;
  openaiEmbeddingModel: string;
  brainFolder: string;
  inboxFolder: string;
  attachmentsFolder: string;
  autoSortInbox: boolean;
  autoProcess: boolean;
  quietDelaySeconds: number;
  similarityThreshold: number;
  maxRelatedPerNote: number;
  projectTags: string[];
  workFolders: string[];
  personalTags: string[];
  myName: string;
}

export interface SavedAssociation {
  id: string;
  from: string; // note path
  to: string; // note path
  reason: string;
  createdAt: number;
}

export type DomainScope = "all" | "work" | "personal";

export interface BrainPersistedData {
  settings: BrainSettings;
  notes: Record<string, IndexedNote>;
  clusters: ClusterInfo[];
  edges: GraphEdge[];
  savedAssociations: SavedAssociation[];
  archivedPaths: string[];
  archivedProjects: string[];
  referencePaths: string[];
  lastSynthesis?: WeeklySynthesis | null;
  synthesesByDomain?: Partial<Record<DomainScope, WeeklySynthesis>>;
  queue: PendingJob[];
  lastClusteredAt: number;
}

export const DEFAULT_SETTINGS: BrainSettings = {
  provider: "gemini",
  geminiApiKey: "",
  geminiModel: "gemini-3.5-flash-lite",
  geminiEmbeddingModel: "gemini-embedding-001",
  openaiApiKey: "",
  openaiModel: "gpt-4o-mini",
  openaiEmbeddingModel: "text-embedding-3-small",
  brainFolder: "_brain",
  inboxFolder: "@inbox",
  attachmentsFolder: "",
  autoSortInbox: true,
  autoProcess: true,
  quietDelaySeconds: 20,
  similarityThreshold: 0.62,
  maxRelatedPerNote: 5,
  projectTags: [],
  workFolders: ["ZWP", "precise"],
  personalTags: [],
  myName: "",
};

export interface HttpRequest {
  url: string;
  method: "POST" | "GET";
  headers: Record<string, string>;
  body?: string;
}

export interface HttpResponse {
  status: number;
  json: unknown;
  text: string;
}

export type HttpClient = (req: HttpRequest) => Promise<HttpResponse>;
