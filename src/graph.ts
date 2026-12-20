import {
  ClusterInfo,
  GraphEdge,
  IndexedNote,
  ProminenceInfo,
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
 * - Explicit user links [[...]] weigh heavier (weight = 1.0)
 * - Automatic kNN links above threshold, boosted by shared entities
 */
export function buildGraphEdges(
  notes: IndexedNote[],
  similarityThreshold: number,
  maxRelatedPerNote: number
): GraphEdge[] {
  const byPath = new Map(notes.map((n) => [n.path, n]));
  const edgeMap = new Map<string, GraphEdge>();

  const pairKey = (a: string, b: string) => (a < b ? `${a}|||${b}` : `${b}|||${a}`);

  // 1. Explicit links first (always preserved, heavier weight)
  for (const note of notes) {
    for (const target of note.explicitLinks) {
      if (target === note.path || !byPath.has(target)) continue;
      const key = pairKey(note.path, target);
      edgeMap.set(key, {
        from: note.path,
        to: target,
        weight: 1.0,
        type: "manual",
        reason: "Gezielte Verbindung",
      });
    }
  }

  // 2. Automatic semantic + entity-boosted kNN links
  for (const note of notes) {
    const candidates: Array<{ other: IndexedNote; weight: number; reason: string }> = [];

    for (const other of notes) {
      if (other.path === note.path) continue;
      const sim = cosineSimilarity(note.embedding, other.embedding);
      const shared = sharedEntities(note, other);
      const entityBoost = Math.min(0.24, shared.length * 0.08);
      const weight = Math.min(0.95, sim + entityBoost);

      if (weight >= similarityThreshold) {
        const reason = shared.length
          ? `Gemeinsame Begriffe: ${shared.slice(0, 3).join(", ")}`
          : `Inhaltliche Nähe (${Math.round(sim * 100)} %)`;
        candidates.push({ other, weight, reason });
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
export function computeNoteProminence(note: IndexedNote, nowMs: number): ProminenceInfo {
  const ageDays = Math.max(0, (nowMs - note.mtime) / DAY_MS);
  const recency = Math.max(0.12, Math.exp(-ageDays / 14));

  const todayMidnight = new Date(nowMs);
  todayMidnight.setHours(0, 0, 0, 0);
  const todayMs = todayMidnight.getTime();

  let nearestDueDays: number | null = null;
  for (const task of note.tasks) {
    if (task.done || !task.dueDate) continue;
    const parsed = Date.parse(`${task.dueDate}T00:00:00`);
    if (Number.isNaN(parsed)) continue;
    const diffDays = Math.round((parsed - todayMs) / DAY_MS);
    if (nearestDueDays === null || diffDays < nearestDueDays) {
      nearestDueDays = diffDays;
    }
  }

  let urgency = 0;
  if (nearestDueDays !== null) {
    if (nearestDueDays <= 1) urgency = 1.0;
    else if (nearestDueDays <= 3) urgency = 0.82;
    else if (nearestDueDays <= 7) urgency = 0.58;
    else if (nearestDueDays <= 14) urgency = 0.38;
    else urgency = 0.22;
  }

  const score = Math.min(1, Math.max(recency * 0.72, urgency));
  const tier: ProminenceInfo["tier"] =
    urgency >= 0.75 ? "urgent" : score >= 0.45 ? "active" : "dormant";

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
