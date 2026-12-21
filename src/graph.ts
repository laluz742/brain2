import { computeTaskEffectivePriority } from "./tasks";
import {
  ClusterInfo,
  ExtractedTask,
  GraphEdge,
  IndexedNote,
  ProminenceInfo,
  SavedAssociation,
} from "./types";

const DAY_MS = 24 * 60 * 60 * 1000;

export function cosineSimilarity(a: number[], b: number[]): number {
  if (!a.length || a.length !== b.length) return 0;
  let dot = 0;
  let normA = 0;
  let normB = 0;
  for (let i = 0; i < a.length; i++) {
    dot += a[i] * b[i];
    normA += a[i] * a[i];
    normB += b[i] * b[i];
  }
  const denom = Math.sqrt(normA) * Math.sqrt(normB);
  return denom === 0 ? 0 : dot / denom;
}

export function sharedEntities(a: IndexedNote, b: IndexedNote): string[] {
  const setA = new Set(a.entities.map((e) => e.toLowerCase()));
  const shared: string[] = [];
  for (const e of b.entities) {
    if (setA.has(e.toLowerCase())) {
      shared.push(e);
    }
  }
  return shared;
}

/**
 * Builds the weighted association graph:
 * - Saved user associations and explicit [[...]] links weigh heavier (weight = 1.0)
 * - Automatic kNN links above threshold, boosted by shared entities
 */
export function buildGraphEdges(
  notes: IndexedNote[],
  similarityThreshold: number,
  maxRelatedPerNote: number,
  savedAssociations: SavedAssociation[] = []
): GraphEdge[] {
  const byPath = new Map(notes.map((n) => [n.path, n]));
  const edgeMap = new Map<string, GraphEdge>();

  const pairKey = (a: string, b: string) => (a < b ? `${a}|||${b}` : `${b}|||${a}`);

  // 0. Saved deliberate associations (strongest, user-authored reason)
  for (const assoc of savedAssociations) {
    if (assoc.from === assoc.to || !byPath.has(assoc.from) || !byPath.has(assoc.to)) continue;
    const key = pairKey(assoc.from, assoc.to);
    edgeMap.set(key, {
      from: assoc.from,
      to: assoc.to,
      weight: 1.0,
      type: "manual",
      reason: assoc.reason.trim() || "Gespeicherte Assoziation",
    });
  }

  // 1. Explicit [[...]] links (heavier weight)
  for (const note of notes) {
    for (const target of note.explicitLinks) {
      if (target === note.path || !byPath.has(target)) continue;
      const key = pairKey(note.path, target);
      if (!edgeMap.has(key)) {
        edgeMap.set(key, {
          from: note.path,
          to: target,
          weight: 1.0,
          type: "manual",
          reason: "Gezielte Verbindung",
        });
      }
    }
  }

  // 2. Shared [[Breadcrumbs]] (unresolved links like [[Tom]] bridge notes together)
  const notesByBreadcrumb = new Map<string, string[]>();
  for (const note of notes) {
    for (const bc of note.breadcrumbs ?? []) {
      const key = bc.toLowerCase();
      const list = notesByBreadcrumb.get(key) ?? [];
      list.push(note.path);
      notesByBreadcrumb.set(key, list);
    }
  }
  for (const [bcKey, paths] of notesByBreadcrumb.entries()) {
    if (paths.length < 2 || paths.length > 15) continue;
    for (let i = 0; i < paths.length; i++) {
      for (let j = i + 1; j < paths.length; j++) {
        const key = pairKey(paths[i], paths[j]);
        if (!edgeMap.has(key)) {
          edgeMap.set(key, {
            from: paths[i],
            to: paths[j],
            weight: 0.85,
            type: "auto",
            reason: `Gemeinsamer Breadcrumb: [[${bcKey}]]`,
          });
        }
      }
    }
  }

  // 3. Automatic semantic + entity + #tag boosted kNN links
  for (const note of notes) {
    const candidates: Array<{ other: IndexedNote; weight: number; reason: string }> = [];
    const noteTagsSet = new Set((note.tags ?? []).map((t) => t.toLowerCase()));

    for (const other of notes) {
      if (other.path === note.path) continue;
      const sim = cosineSimilarity(note.embedding, other.embedding);
      const shared = sharedEntities(note, other);
      const sharedTags = (other.tags ?? []).filter((t) => noteTagsSet.has(t.toLowerCase()));
      const entityBoost = Math.min(0.22, shared.length * 0.08);
      const tagBoost = Math.min(0.32, sharedTags.length * 0.16);
      const weight = Math.min(0.95, sim + entityBoost + tagBoost);

      if (weight >= similarityThreshold || sharedTags.length > 0) {
        const reason = sharedTags.length
          ? `Gemeinsame Tags: ${sharedTags.slice(0, 3).map((t) => `#${t}`).join(", ")}`
          : shared.length
            ? `Gemeinsame Begriffe: ${shared.slice(0, 3).join(", ")}`
            : `Inhaltliche Nähe (${Math.round(sim * 100)} %)`;
        candidates.push({ other, weight: Math.max(weight, sharedTags.length > 0 ? 0.68 : weight), reason });
      }
    }

    candidates.sort((a, b) => b.weight - a.weight);
    for (const cand of candidates.slice(0, maxRelatedPerNote)) {
      const key = pairKey(note.path, cand.other.path);
      const existing = edgeMap.get(key);
      if (!existing) {
        edgeMap.set(key, {
          from: note.path,
          to: cand.other.path,
          weight: cand.weight,
          type: "auto",
          reason: cand.reason,
        });
      } else if (existing.type === "auto" && cand.weight > existing.weight) {
        existing.weight = cand.weight;
        existing.reason = cand.reason;
      }
    }
  }

  return Array.from(edgeMap.values()).sort((a, b) => b.weight - a.weight);
}

/**
 * Lightweight Louvain modularity optimization in pure TypeScript (no native deps, runs on iOS/iPadOS).
 * Respects manually pinned clusters via note.pinnedCluster.
 */
export function detectCommunities(
  notes: IndexedNote[],
  edges: GraphEdge[]
): Map<string, string[]> {
  if (notes.length === 0) return new Map();

  const paths = notes.map((n) => n.path);
  const pinnedByPath = new Map<string, string>();
  for (const n of notes) {
    if (n.pinnedCluster?.trim()) {
      pinnedByPath.set(n.path, n.pinnedCluster.trim());
    }
  }

  // Adjacency map
  const adj = new Map<string, Map<string, number>>();
  for (const p of paths) adj.set(p, new Map());

  let totalWeight = 0;
  for (const e of edges) {
    if (!adj.has(e.from) || !adj.has(e.to)) continue;
    adj.get(e.from)!.set(e.to, (adj.get(e.from)!.get(e.to) ?? 0) + e.weight);
    adj.get(e.to)!.set(e.from, (adj.get(e.to)!.get(e.from) ?? 0) + e.weight);
    totalWeight += e.weight;
  }

  // Node degrees
  const degree = new Map<string, number>();
  for (const p of paths) {
    let d = 0;
    for (const w of adj.get(p)!.values()) d += w;
    degree.set(p, d);
  }

  // Initial community assignment
  const comm = new Map<string, string>();
  for (const p of paths) {
    comm.set(p, pinnedByPath.get(p) ?? p);
  }

  if (totalWeight > 0) {
    const m2 = 2 * totalWeight;
    const commTot = new Map<string, number>();
    for (const p of paths) {
      const c = comm.get(p)!;
      commTot.set(c, (commTot.get(c) ?? 0) + (degree.get(p) ?? 0));
    }

    for (let iter = 0; iter < 15; iter++) {
      let moved = false;

      for (const p of paths) {
        if (pinnedByPath.has(p)) continue; // keep manual assignment fixed

        const currentComm = comm.get(p)!;
        const kI = degree.get(p) ?? 0;
        const neighbors = adj.get(p)!;
        if (neighbors.size === 0) continue;

        // Weight from node p to each neighboring community
        const weightsToComm = new Map<string, number>();
        for (const [nb, w] of neighbors.entries()) {
          const nbComm = comm.get(nb)!;
          weightsToComm.set(nbComm, (weightsToComm.get(nbComm) ?? 0) + w);
        }

        // Temporarily remove p from currentComm
        commTot.set(currentComm, (commTot.get(currentComm) ?? 0) - kI);
        const kInCurrent = weightsToComm.get(currentComm) ?? 0;
        const sigmaCurrent = commTot.get(currentComm) ?? 0;
        const currentGain = kInCurrent - (sigmaCurrent * kI) / m2;

        let bestComm = currentComm;
        let bestGain = currentGain;

        for (const [candComm, kInCand] of weightsToComm.entries()) {
          const sigmaCand = commTot.get(candComm) ?? 0;
          const gain = kInCand - (sigmaCand * kI) / m2;
          if (gain > bestGain + 1e-9) {
            bestGain = gain;
            bestComm = candComm;
          }
        }

        comm.set(p, bestComm);
        commTot.set(bestComm, (commTot.get(bestComm) ?? 0) + kI);
        if (bestComm !== currentComm) moved = true;
      }

      if (!moved) break;
    }
  }

  const groups = new Map<string, string[]>();
  for (const p of paths) {
    const c = comm.get(p)!;
    const list = groups.get(c) ?? [];
    list.push(p);
    groups.set(c, list);
  }
  return groups;
}

/**
 * Computes prominence for a single note:
 * - Recent edits keep a note active
 * - Open tasks with approaching deadlines push it strongly forward
 * - Untouched notes without upcoming deadlines sink gently into dormant state
 */
export function computeNoteProminence(
  note: IndexedNote,
  nowMs: number,
  archivedPaths?: Set<string>,
  referencePaths?: Set<string>
): ProminenceInfo {
  if (note.archived || archivedPaths?.has(note.path)) {
    return { score: 0.12, tier: "dormant", nearestDueDays: null };
  }
  const isRef = Boolean(note.reference || referencePaths?.has(note.path));
  const ageDays = Math.max(0, (nowMs - note.mtime) / DAY_MS);
  const recency = Math.max(0.12, Math.exp(-ageDays / 14));

  if (isRef) {
    // Reference material (Clippings, Playbooks) stays calm behind own thoughts
    return { score: Math.min(0.36, recency * 0.42), tier: "dormant", nearestDueDays: null };
  }

  let nearestDueDays: number | null = null;
  let maxTaskUrgency = 0;

  for (const task of note.tasks) {
    if (task.done) continue;
    const eff = computeTaskEffectivePriority(task, nowMs);
    const normalized = eff.score / 100;
    if (normalized > maxTaskUrgency) maxTaskUrgency = normalized;
    if (eff.daysLeft !== null && (nearestDueDays === null || eff.daysLeft < nearestDueDays)) {
      nearestDueDays = eff.daysLeft;
    }
  }

  const score = Math.min(1, Math.max(recency * 0.72, maxTaskUrgency));
  const tier: ProminenceInfo["tier"] =
    maxTaskUrgency >= 0.74 ? "urgent" : score >= 0.45 ? "active" : "dormant";

  return { score, tier, nearestDueDays };
}

/**
 * Matches newly detected communities against previous clusters using Jaccard overlap
 * so cluster IDs and names remain stable instead of jumping around.
 */
export function matchStableClusters(
  communities: Map<string, string[]>,
  previousClusters: ClusterInfo[],
  notesByPath: Map<string, IndexedNote>,
  nowMs: number
): Array<{
  id: string;
  existingName?: string;
  existingSummary?: string;
  pinnedName?: string;
  notePaths: string[];
  prominence: number;
  tier: ClusterInfo["tier"];
}> {
  const usedPrevIds = new Set<string>();
  const results: Array<{
    id: string;
    existingName?: string;
    existingSummary?: string;
    pinnedName?: string;
    notePaths: string[];
    prominence: number;
    tier: ClusterInfo["tier"];
  }> = [];

  let nextIdx = 1;
  const communityList = Array.from(communities.values()).sort((a, b) => b.length - a.length);

  for (const notePaths of communityList) {
    const pathSet = new Set(notePaths);

    // Check if any note in this community has a manual pinnedCluster
    let pinnedName: string | undefined;
    for (const p of notePaths) {
      const pin = notesByPath.get(p)?.pinnedCluster?.trim();
      if (pin) {
        pinnedName = pin;
        break;
      }
    }

    // Best Jaccard match with previous clusters
    let bestPrev: ClusterInfo | null = null;
    let bestJaccard = 0;
    for (const prev of previousClusters) {
      if (usedPrevIds.has(prev.id)) continue;
      let intersection = 0;
      for (const p of prev.notePaths) {
        if (pathSet.has(p)) intersection++;
      }
      const union = pathSet.size + prev.notePaths.length - intersection;
      const jaccard = union === 0 ? 0 : intersection / union;
      if (jaccard > bestJaccard) {
        bestJaccard = jaccard;
        bestPrev = prev;
      }
    }

    let id: string;
    let existingName: string | undefined;
    let existingSummary: string | undefined;

    if (bestPrev && bestJaccard >= 0.35) {
      usedPrevIds.add(bestPrev.id);
      id = bestPrev.id;
      existingName = bestPrev.name;
      existingSummary = bestPrev.summary;
    } else {
      id = `cluster-${nowMs}-${nextIdx++}`;
    }

    // Cluster prominence = highest prominence among its notes
    let maxScore = 0.15;
    let hasUrgent = false;
    for (const p of notePaths) {
      const note = notesByPath.get(p);
      if (!note) continue;
      const prom = computeNoteProminence(note, nowMs);
      if (prom.score > maxScore) maxScore = prom.score;
      if (prom.tier === "urgent") hasUrgent = true;
    }

    const tier: ClusterInfo["tier"] = hasUrgent
      ? "urgent"
      : maxScore >= 0.45
        ? "active"
        : "dormant";

    results.push({
      id,
      existingName,
      existingSummary,
      pinnedName,
      notePaths,
      prominence: maxScore,
      tier,
    });
  }

  results.sort((a, b) => b.prominence - a.prominence);
  return results;
}

export interface TaskSubgraphContext {
  sourcePath: string;
  innerRing: Array<{ path: string; reason: string; isManual: boolean }>;
  outerRing: Array<{ path: string; reason: string }>;
}

/**
 * Computes a focused ego-graph around a concrete task:
 * - Center: the task itself
 * - Inner ring: source note + directly linked / saved-association notes + top shared-tag/keyword notes
 * - Outer ring: secondary semantic neighbors (cross-cluster context)
 */
export function buildTaskSubgraph(
  sourcePath: string,
  task: ExtractedTask,
  notesByPath: Map<string, IndexedNote>,
  edges: GraphEdge[]
): TaskSubgraphContext {
  const innerRing: Array<{ path: string; reason: string; isManual: boolean }> = [];
  const outerRing: Array<{ path: string; reason: string }> = [];
  const seen = new Set<string>([sourcePath]);

  const taskTags = new Set((task.tags ?? []).map((t) => t.toLowerCase()));
  const taskKeywords = new Set(
    task.text
      .toLowerCase()
      .replace(/[^a-zäöüß0-9\s]/g, " ")
      .split(/\s+/)
      .filter((w) => w.length >= 4)
  );
  const taskProject = task.project?.toLowerCase() ?? null;

  // 1. Direct neighbors of the source note (manual / saved associations first)
  const directNeighbors = edges
    .filter((e) => e.from === sourcePath || e.to === sourcePath)
    .map((e) => ({
      other: e.from === sourcePath ? e.to : e.from,
      edge: e,
    }))
    .sort((a, b) => {
      if (a.edge.type !== b.edge.type) return a.edge.type === "manual" ? -1 : 1;
      return b.edge.weight - a.edge.weight;
    });

  for (const { other, edge } of directNeighbors) {
    if (seen.has(other) || !notesByPath.has(other)) continue;
    if (innerRing.length >= 7) break;
    seen.add(other);
    innerRing.push({
      path: other,
      reason: edge.reason,
      isManual: edge.type === "manual",
    });
  }

  // 2. Score all other notes by direct relevance to THIS specific task (#tags, project, keywords)
  const taskCandidates: Array<{ path: string; score: number; reason: string }> = [];
  for (const note of notesByPath.values()) {
    if (seen.has(note.path)) continue;
    let score = 0;
    const reasons: string[] = [];

    // Shared #tags with any task in that note or entity match
    const noteTextLower = `${note.title} ${note.summary} ${note.entities.join(" ")}`.toLowerCase();
    for (const tag of taskTags) {
      if (
        noteTextLower.includes(tag) ||
        note.tasks.some((t) => (t.tags ?? []).some((g) => g.toLowerCase() === tag))
      ) {
        score += 3;
        reasons.push(`#${tag}`);
      }
    }

    if (taskProject && noteTextLower.includes(taskProject)) {
      score += 2;
      reasons.push(`Projekt ${task.project}`);
    }

    let kwHits = 0;
    for (const kw of taskKeywords) {
      if (noteTextLower.includes(kw)) kwHits++;
    }
    if (kwHits > 0) {
      score += Math.min(4, kwHits * 1.5);
      reasons.push("Thematischer Bezug zur Aufgabe");
    }

    if (score >= 2) {
      taskCandidates.push({
        path: note.path,
        score,
        reason: Array.from(new Set(reasons)).slice(0, 2).join(" · "),
      });
    }
  }

  taskCandidates.sort((a, b) => b.score - a.score);
  for (const cand of taskCandidates.slice(0, 6)) {
    if (seen.has(cand.path)) continue;
    seen.add(cand.path);
    if (innerRing.length < 7 && cand.score >= 3) {
      innerRing.push({ path: cand.path, reason: cand.reason, isManual: false });
    } else {
      outerRing.push({ path: cand.path, reason: cand.reason });
    }
  }

  // 3. Second-hop semantic neighbors of the inner ring (outer ring, capped to keep calm)
  const innerPaths = new Set(innerRing.map((r) => r.path));
  for (const e of edges) {
    if (outerRing.length >= 8) break;
    const aIn = innerPaths.has(e.from);
    const bIn = innerPaths.has(e.to);
    if (aIn && !seen.has(e.to) && notesByPath.has(e.to)) {
      seen.add(e.to);
      outerRing.push({ path: e.to, reason: e.reason });
    } else if (bIn && !seen.has(e.from) && notesByPath.has(e.from)) {
      seen.add(e.from);
      outerRing.push({ path: e.from, reason: e.reason });
    }
  }

  return { sourcePath, innerRing, outerRing };
}

export interface TopicSubgraphResult {
  query: string;
  innerRing: Array<{ path: string; reason: string; score: number }>;
  outerRing: Array<{ path: string; reason: string; score: number }>;
}

/**
 * Surfaces all relevant existing knowledge (own notes, reference clippings, AND archived milestones)
 * for a new topic or project start ("Intermediate Packets").
 * Own thoughts are preferred for the inner ring; reference/archived building blocks fill the outer ring.
 */
export function buildTopicSubgraph(
  query: string,
  queryEmbedding: number[],
  notesByPath: Map<string, IndexedNote>,
  archivedPaths: Set<string> = new Set(),
  referencePaths: Set<string> = new Set()
): TopicSubgraphResult {
  const keywords = query
    .toLowerCase()
    .replace(/[^a-zäöüß0-9\s]/g, " ")
    .split(/\s+/)
    .filter((w) => w.length >= 3);

  const scored: Array<{
    path: string;
    score: number;
    reason: string;
    isOwnActive: boolean;
  }> = [];

  for (const note of notesByPath.values()) {
    const sim =
      queryEmbedding.length > 0 && queryEmbedding.length === note.embedding.length
        ? Math.max(0, cosineSimilarity(queryEmbedding, note.embedding))
        : 0;

    const hay = `${note.title} ${note.summary} ${note.entities.join(" ")} ${(note.tags ?? []).join(" ")}`.toLowerCase();
    let kwHits = 0;
    for (const kw of keywords) {
      if (hay.includes(kw)) kwHits++;
    }
    const kwScore = keywords.length > 0 ? Math.min(0.5, (kwHits / keywords.length) * 0.5) : 0;

    const isArch = Boolean(note.archived || archivedPaths.has(note.path));
    const isRef = Boolean(note.reference || referencePaths.has(note.path));
    const isOwnActive = !isArch && !isRef;

    // Slight boost for own active thoughts so they sit cleanly in the inner ring
    const totalScore = sim * 0.8 + kwScore + (isOwnActive ? 0.08 : 0);
    if (totalScore < 0.28 && kwHits === 0) continue;

    const roleTag = isArch ? "Archiv" : isRef ? "Referenz" : "Eigene Notiz";
    const reason =
      kwHits > 0
        ? `${roleTag} · Treffer (${Math.round(Math.min(1, totalScore) * 100)} %)`
        : `${roleTag} · Ähnlichkeit ${Math.round(sim * 100)} %`;

    scored.push({ path: note.path, score: totalScore, reason, isOwnActive });
  }

  scored.sort((a, b) => b.score - a.score);
  const top = scored.slice(0, 14);

  const innerRing: Array<{ path: string; reason: string; score: number }> = [];
  const outerRing: Array<{ path: string; reason: string; score: number }> = [];

  for (const item of top) {
    if (item.isOwnActive && innerRing.length < 7) {
      innerRing.push({ path: item.path, reason: item.reason, score: item.score });
    } else if (innerRing.length < 5) {
      innerRing.push({ path: item.path, reason: item.reason, score: item.score });
    } else {
      outerRing.push({ path: item.path, reason: item.reason, score: item.score });
    }
  }

  return { query, innerRing, outerRing };
}


