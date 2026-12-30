/**
 * brain² Health – Canonical Versioned Markdown-Container Storage
 * Stores one deterministic, atomically written `.md` container per local date under
 * `Privat/Health/Daten/YYYY-MM-DD.md` with a strictly validated JSON code block.
 *
 * Designed for standard Obsidian Sync (no "Sync all other types" required).
 */

import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import {
  DEFAULT_TIMEZONE,
  HEALTH_DATA_REL_DIR,
  HEALTH_SCHEMA_VERSION,
  computeDayContentHash,
  computeMergedSleepMinutes,
} from "./schema.mjs";

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

/**
 * Per-file in-process serialization locks so concurrent ingests for the same day never race.
 */
const dayLocks = new Map();

export function withDayLock(lockKey, fn) {
  const prev = dayLocks.get(lockKey) || Promise.resolve();
  const next = prev.then(fn, fn);
  dayLocks.set(
    lockKey,
    next.catch(() => {})
  );
  return next;
}

/**
 * Resolves and validates the canonical `.md` container path inside `Privat/Health/Daten/`.
 * Strictly prevents path traversal.
 */
export function resolveDayContainerPath(vaultPath, localDate) {
  if (!DATE_RE.test(String(localDate || ""))) {
    throw new Error(`Invalid localDate: ${localDate}`);
  }
  const baseVault = path.resolve(vaultPath);
  const dataDir = path.resolve(baseVault, HEALTH_DATA_REL_DIR);
  const relPath = `${HEALTH_DATA_REL_DIR}/${localDate}.md`;
  const fullPath = path.resolve(baseVault, relPath);
  if (!fullPath.startsWith(dataDir + path.sep)) {
    throw new Error("Path traversal blocked");
  }
  return { dataDir, relPath, fullPath };
}

export function createEmptyDayDocument(localDate, timeZone = DEFAULT_TIMEZONE) {
  const doc = {
    schemaVersion: HEALTH_SCHEMA_VERSION,
    localDate,
    timezone: timeZone,
    revision: 0,
    contentHash: "",
    metrics: [],
    workouts: [],
    coverage: {},
    workoutLinks: [],
  };
  doc.contentHash = computeDayContentHash(doc);
  return doc;
}

/**
 * Serializes a canonical day document into the versioned Markdown container format.
 */
export function serializeDayContainer(dayDoc) {
  const sortedMetrics = [...dayDoc.metrics].sort((a, b) =>
    `${a.type}|${a.startUtc}|${a.source}|${a.id}`.localeCompare(
      `${b.type}|${b.startUtc}|${b.source}|${b.id}`
    )
  );
  const sortedWorkouts = [...dayDoc.workouts].sort((a, b) =>
    `${a.startUtc}|${a.id}`.localeCompare(`${b.startUtc}|${b.id}`)
  );
  const sortedLinks = [...(dayDoc.workoutLinks || [])].sort((a, b) =>
    `${a.sessionId || ""}|${a.healthWorkoutId || ""}`.localeCompare(
      `${b.sessionId || ""}|${b.healthWorkoutId || ""}`
    )
  );
  const sortedCoverage = {};
  for (const key of Object.keys(dayDoc.coverage || {}).sort()) {
    sortedCoverage[key] = dayDoc.coverage[key];
  }

  const canonical = {
    schemaVersion: dayDoc.schemaVersion || HEALTH_SCHEMA_VERSION,
    localDate: dayDoc.localDate,
    timezone: dayDoc.timezone || DEFAULT_TIMEZONE,
    revision: dayDoc.revision,
    contentHash: "",
    metrics: sortedMetrics,
    workouts: sortedWorkouts,
    coverage: sortedCoverage,
    workoutLinks: sortedLinks,
  };
  canonical.contentHash = computeDayContentHash(canonical);

  const frontmatter = [
    "---",
    "brain_generated: true",
    "health_container: true",
    `schema_version: ${canonical.schemaVersion}`,
    `local_date: ${canonical.localDate}`,
    `revision: ${canonical.revision}`,
    `content_hash: ${canonical.contentHash}`,
    "---",
    "",
    "<!-- brain2-health-container: machine-managed canonical day record; do not edit manually -->",
    "",
    "```json",
    JSON.stringify(canonical, null, 2),
    "```",
    "",
  ].join("\n");

  return { markdown: frontmatter, canonical };
}

/**
 * Strictly parses and validates a Markdown container file.
 * Throws if the container structure, JSON block, schemaVersion, or localDate is invalid.
 */
export function parseDayContainer(rawMarkdown, expectedLocalDate = null) {
  if (typeof rawMarkdown !== "string" || !rawMarkdown.trim()) {
    throw new Error("empty_container");
  }
  const fmMatch = rawMarkdown.match(/^---\r?\n([\s\S]*?)\r?\n---/);
  if (!fmMatch || !/^\s*health_container\s*:\s*true\s*$/m.test(fmMatch[1])) {
    throw new Error("invalid_container_header");
  }
  const jsonMatch = rawMarkdown.match(/```json\r?\n([\s\S]*?)\r?\n```/);
  if (!jsonMatch) {
    throw new Error("missing_json_block");
  }

  let parsed;
  try {
    parsed = JSON.parse(jsonMatch[1]);
  } catch {
    throw new Error("invalid_json_block");
  }

  if (!parsed || typeof parsed !== "object") {
    throw new Error("invalid_day_object");
  }
  if (parsed.schemaVersion !== HEALTH_SCHEMA_VERSION) {
    throw new Error(`unsupported_schema_version:${parsed.schemaVersion}`);
  }
  if (!DATE_RE.test(String(parsed.localDate || ""))) {
    throw new Error("invalid_local_date");
  }
  if (expectedLocalDate && parsed.localDate !== expectedLocalDate) {
    throw new Error(`local_date_mismatch:${parsed.localDate}!=${expectedLocalDate}`);
  }
  if (!Array.isArray(parsed.metrics) || !Array.isArray(parsed.workouts)) {
    throw new Error("invalid_day_arrays");
  }

  const expectedHash = computeDayContentHash(parsed);
  if (parsed.contentHash && parsed.contentHash !== expectedHash) {
    throw new Error("content_hash_mismatch");
  }

  return {
    schemaVersion: parsed.schemaVersion,
    localDate: parsed.localDate,
    timezone: parsed.timezone || DEFAULT_TIMEZONE,
    revision: Number.isInteger(parsed.revision) ? parsed.revision : 1,
    contentHash: expectedHash,
    metrics: parsed.metrics,
    workouts: parsed.workouts,
    coverage: parsed.coverage && typeof parsed.coverage === "object" ? parsed.coverage : {},
    workoutLinks: Array.isArray(parsed.workoutLinks) ? parsed.workoutLinks : [],
  };
}

/**
 * Reads an existing canonical day container, or returns null if not yet created.
 */
export function readDayContainer(vaultPath, localDate) {
  const { fullPath } = resolveDayContainerPath(vaultPath, localDate);
  if (!fs.existsSync(fullPath)) return null;
  const raw = fs.readFileSync(fullPath, "utf8");
  return parseDayContainer(raw, localDate);
}

/**
 * Lists all valid canonical day dates present under `Privat/Health/Daten/*.md`.
 */
export function listDayContainerDates(vaultPath) {
  const dataDir = path.resolve(vaultPath, HEALTH_DATA_REL_DIR);
  if (!fs.existsSync(dataDir)) return [];
  return fs
    .readdirSync(dataDir)
    .filter((name) => /^\d{4}-\d{2}-\d{2}\.md$/.test(name))
    .map((name) => name.slice(0, 10))
    .sort();
}

/**
 * Atomically writes content to `fullPath` using a temp file in the same directory + rename.
 * Preserves the last valid file if any error occurs before rename.
 */
export function atomicWriteFile(fullPath, content, beforeCommitHook = null) {
  const dir = path.dirname(fullPath);
  fs.mkdirSync(dir, { recursive: true });
  const tmpName = `.tmp-${process.pid}-${crypto.randomBytes(6).toString("hex")}`;
  const tmpPath = path.join(dir, tmpName);
  try {
    const fd = fs.openSync(tmpPath, "w", 0o600);
    try {
      fs.writeFileSync(fd, content, "utf8");
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
    if (typeof beforeCommitHook === "function") {
      beforeCommitHook(tmpPath, fullPath);
    }
    fs.renameSync(tmpPath, fullPath);
  } catch (err) {
    try {
      if (fs.existsSync(tmpPath)) fs.unlinkSync(tmpPath);
    } catch {
      // ignore cleanup error
    }
    throw err;
  }
}

/**
 * Merges incoming normalized metrics & workouts into a day document idempotently.
 * - Identical replays produce zero changes (`changed: false`).
 * - Snapshot/bucket metrics replace only their matching bucket (never double-adding).
 * - Raw sleep segments merge cleanly with previously stored segments (no double counting).
 * - Unrelated metric types and existing `workoutLinks` are strictly preserved.
 */
export function mergeDayRecords(existingDoc, incoming, opts = {}) {
  const importedAt = opts.importedAt || new Date().toISOString();
  const base = existingDoc
    ? structuredClone(existingDoc)
    : createEmptyDayDocument(opts.localDate, opts.timeZone || DEFAULT_TIMEZONE);

  let accepted = 0;
  let duplicate = 0;
  let updated = 0;
  const warnings = [];

  const metricIndex = new Map(base.metrics.map((m, idx) => [m.id, idx]));

  for (const m of incoming.metrics || []) {
    // Special case: re-merge raw sleep segments across partial/overlapping imports
    if (m.type === "sleep" && m.valueSemantic === "merged_raw_segments" && Array.isArray(m.segments)) {
      const idx = metricIndex.get(m.id);
      if (idx === undefined) {
        base.metrics.push(m);
        metricIndex.set(m.id, base.metrics.length - 1);
        accepted++;
      } else {
        const prev = base.metrics[idx];
        const prevSegs = Array.isArray(prev.segments) ? prev.segments : [];
        const segMap = new Map();
        for (const s of [...prevSegs, ...m.segments]) {
          const key = `${s.startUtc}|${s.endUtc}|${s.stage}|${s.source}`;
          segMap.set(key, s);
        }
        const combinedSegs = Array.from(segMap.values()).sort((a, b) =>
          `${a.startUtc}|${a.source}`.localeCompare(`${b.startUtc}|${b.source}`)
        );
        const recomputed = computeMergedSleepMinutes(
          combinedSegs.map((s) => ({
            startMs: Date.parse(s.startUtc),
            endMs: Date.parse(s.endUtc),
            stage: s.stage,
            source: s.source,
            priority: s.priority ?? 50,
          }))
        );
        const nextMetric = {
          ...prev,
          value: recomputed.totalSleepMin,
          stages: recomputed.stages,
          segments: combinedSegs,
        };
        if (JSON.stringify(prev) === JSON.stringify(nextMetric)) {
          duplicate++;
        } else {
          base.metrics[idx] = nextMetric;
          updated++;
        }
      }
      continue;
    }

    const idx = metricIndex.get(m.id);
    if (idx === undefined) {
      base.metrics.push(m);
      metricIndex.set(m.id, base.metrics.length - 1);
      accepted++;
    } else {
      const prev = base.metrics[idx];
      if (JSON.stringify(prev) === JSON.stringify(m)) {
        duplicate++;
      } else if (m.idSource === "bucket" || m.idSource === "vendor") {
        // Snapshot bucket or vendor-ID update replaces the bucket/record cleanly
        base.metrics[idx] = m;
        updated++;
      } else {
        // Conflicting raw measurement without vendor version/ID -> preserve existing and warn
        warnings.push(`metric_conflict:${m.type}`);
      }
    }
  }

  const workoutIndex = new Map(base.workouts.map((w, idx) => [w.id, idx]));
  for (const w of incoming.workouts || []) {
    const idx = workoutIndex.get(w.id);
    if (idx === undefined) {
      base.workouts.push(w);
      workoutIndex.set(w.id, base.workouts.length - 1);
      accepted++;
    } else {
      const prev = base.workouts[idx];
      if (JSON.stringify(prev) === JSON.stringify(w)) {
        duplicate++;
      } else {
        base.workouts[idx] = w;
        updated++;
      }
    }
  }

  // Update coverage metadata ONLY for types actually present in this import (never wipe other types!)
  const touchedTypes = new Set([
    ...(incoming.metrics || []).map((m) => m.type),
    ...((incoming.workouts || []).length > 0 ? ["workouts"] : []),
  ]);

  const todayLocal = new Intl.DateTimeFormat("en-CA", {
    timeZone: base.timezone || DEFAULT_TIMEZONE,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(new Date(importedAt));

  for (const t of touchedTypes) {
    const relevantMetrics = t === "workouts" ? [] : base.metrics.filter((m) => m.type === t);
    const sources =
      t === "workouts"
        ? Array.from(new Set(base.workouts.map((w) => w.source))).sort()
        : Array.from(new Set(relevantMetrics.map((m) => m.source))).sort();
    const aggregations =
      t === "workouts"
        ? ["session"]
        : Array.from(new Set(relevantMetrics.map((m) => m.aggregation))).sort();

    const prevCov = base.coverage[t];
    const provisional = base.localDate >= todayLocal;
    const nextCov = {
      sources,
      aggregations,
      count: t === "workouts" ? base.workouts.length : relevantMetrics.length,
      provisional,
      completeness: provisional ? "partial" : "observed",
      lastImportedAt:
        accepted > 0 || updated > 0 || !prevCov ? importedAt : prevCov.lastImportedAt,
    };
    base.coverage[t] = nextCov;
  }

  const nextHash = computeDayContentHash(base);
  const changed = !existingDoc || nextHash !== existingDoc.contentHash;
  if (changed) {
    base.revision = (existingDoc?.revision || 0) + 1;
    base.contentHash = nextHash;
  }

  return {
    dayDoc: base,
    changed,
    accepted,
    duplicate,
    updated,
    warnings,
  };
}

/**
 * Serialized, atomic, conflict-checked upsert for a single localDate `.md` container.
 */
export async function upsertDayContainer(vaultPath, localDate, incoming, opts = {}) {
  const { fullPath, relPath } = resolveDayContainerPath(vaultPath, localDate);
  return withDayLock(fullPath, async () => {
    const existingRaw = fs.existsSync(fullPath) ? fs.readFileSync(fullPath, "utf8") : null;
    const existingDoc = existingRaw ? parseDayContainer(existingRaw, localDate) : null;

    if (
      opts.expectedRevision !== undefined &&
      existingDoc &&
      existingDoc.revision !== opts.expectedRevision
    ) {
      const err = new Error("revision_conflict");
      err.code = "REVISION_CONFLICT";
      throw err;
    }

    const merged = mergeDayRecords(existingDoc, incoming, {
      localDate,
      timeZone: opts.timeZone || DEFAULT_TIMEZONE,
      importedAt: opts.importedAt,
    });

    if (!merged.changed) {
      return {
        relPath,
        dayDoc: existingDoc,
        changed: false,
        accepted: merged.accepted,
        duplicate: merged.duplicate,
        updated: merged.updated,
        warnings: merged.warnings,
      };
    }

    const { markdown, canonical } = serializeDayContainer(merged.dayDoc);

    // Concurrent-modification check right before commit
    const currentRaw = fs.existsSync(fullPath) ? fs.readFileSync(fullPath, "utf8") : null;
    if (currentRaw !== existingRaw) {
      const err = new Error("concurrent_modification_detected");
      err.code = "CONCURRENT_MODIFICATION";
      throw err;
    }

    atomicWriteFile(fullPath, markdown, opts.beforeCommitHook);
    return {
      relPath,
      dayDoc: canonical,
      changed: true,
      accepted: merged.accepted,
      duplicate: merged.duplicate,
      updated: merged.updated,
      warnings: merged.warnings,
    };
  });
}
