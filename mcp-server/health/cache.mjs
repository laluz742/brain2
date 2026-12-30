/**
 * brain² Health – Local Reconstructible SQLite Cache (Node 22 built-in `node:sqlite`)
 * Always stored OUTSIDE the synced Obsidian vault (never synced as SQLite/WAL/SHM).
 * Can be deleted and rebuilt 100% deterministically from `Privat/Health/Daten/*.md`.
 */

import fs from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";

const require = createRequire(import.meta.url);
const { DatabaseSync } = require("node:sqlite");
import {
  ANALYSIS_VERSION,
  CACHE_SCHEMA_VERSION,
  HEALTH_SCHEMA_VERSION,
} from "./schema.mjs";
import { listDayContainerDates, readDayContainer } from "./storage.mjs";

export function resolveDefaultCachePath() {
  const base =
    process.env.BRAIN2_HEALTH_CACHE_DIR ||
    path.join(os.homedir(), ".local", "share", "brain2");
  return path.join(base, "health-cache.sqlite");
}

export class HealthCache {
  constructor(dbPath = resolveDefaultCachePath()) {
    this.dbPath = path.resolve(dbPath);
    fs.mkdirSync(path.dirname(this.dbPath), { recursive: true });
    this.db = new DatabaseSync(this.dbPath);
    this.initSchema();
  }

  initSchema() {
    this.db.exec("PRAGMA journal_mode = WAL;");
    this.db.exec("PRAGMA synchronous = NORMAL;");
    this.db.exec("PRAGMA foreign_keys = ON;");

    this.db.exec(`
      CREATE TABLE IF NOT EXISTS meta (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS day_files (
        local_date TEXT PRIMARY KEY,
        rel_path TEXT NOT NULL,
        schema_version INTEGER NOT NULL,
        revision INTEGER NOT NULL,
        content_hash TEXT NOT NULL,
        timezone TEXT NOT NULL,
        indexed_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS metrics (
        id TEXT NOT NULL,
        local_date TEXT NOT NULL,
        type TEXT NOT NULL,
        value REAL NOT NULL,
        unit TEXT NOT NULL,
        start_orig TEXT NOT NULL,
        start_utc TEXT NOT NULL,
        offset TEXT,
        end_orig TEXT,
        end_utc TEXT,
        source TEXT NOT NULL,
        source_priority INTEGER NOT NULL,
        aggregation TEXT NOT NULL,
        value_semantic TEXT NOT NULL,
        quality TEXT NOT NULL,
        vendor_version TEXT NOT NULL,
        stages_json TEXT,
        PRIMARY KEY (local_date, id)
      );

      CREATE INDEX IF NOT EXISTS idx_metrics_type_date
        ON metrics (type, local_date);

      CREATE TABLE IF NOT EXISTS workouts (
        id TEXT NOT NULL,
        local_date TEXT NOT NULL,
        activity_type TEXT NOT NULL,
        vendor_name TEXT NOT NULL,
        start_orig TEXT NOT NULL,
        start_utc TEXT NOT NULL,
        offset TEXT,
        end_orig TEXT,
        end_utc TEXT,
        duration_min REAL,
        distance_km REAL,
        avg_hr REAL,
        max_hr REAL,
        hr_source TEXT,
        active_energy_kcal REAL,
        vendor_effort REAL,
        source TEXT NOT NULL,
        source_priority INTEGER NOT NULL,
        vendor_version TEXT NOT NULL,
        PRIMARY KEY (local_date, id)
      );

      CREATE INDEX IF NOT EXISTS idx_workouts_date
        ON workouts (local_date);

      CREATE TABLE IF NOT EXISTS workout_links (
        local_date TEXT NOT NULL,
        session_id TEXT NOT NULL,
        note_path TEXT,
        health_workout_id TEXT,
        status TEXT NOT NULL,
        payload_json TEXT,
        PRIMARY KEY (local_date, session_id)
      );

      CREATE TABLE IF NOT EXISTS coverage (
        local_date TEXT NOT NULL,
        metric_type TEXT NOT NULL,
        sources_json TEXT NOT NULL,
        aggregations_json TEXT NOT NULL,
        sample_count INTEGER NOT NULL,
        provisional INTEGER NOT NULL,
        completeness TEXT NOT NULL,
        last_imported_at TEXT NOT NULL,
        PRIMARY KEY (local_date, metric_type)
      );

      CREATE TABLE IF NOT EXISTS import_log (
        import_id TEXT PRIMARY KEY,
        received_at TEXT NOT NULL,
        status TEXT NOT NULL,
        accepted INTEGER NOT NULL,
        duplicate INTEGER NOT NULL,
        updated INTEGER NOT NULL,
        ignored INTEGER NOT NULL,
        rejected INTEGER NOT NULL,
        affected_days_json TEXT NOT NULL
      );
    `);

    this.setMeta("cache_schema_version", String(CACHE_SCHEMA_VERSION));
    this.setMeta("analysis_version", String(ANALYSIS_VERSION));
    this.setMeta("data_schema_version", String(HEALTH_SCHEMA_VERSION));
  }

  setMeta(key, value) {
    this.db
      .prepare(
        "INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value"
      )
      .run(key, String(value));
  }

  getMeta(key) {
    const row = this.db.prepare("SELECT value FROM meta WHERE key = ?").get(key);
    return row ? row.value : null;
  }

  /**
   * Incrementally syncs a single canonical day document into SQLite inside a transaction.
   */
  syncDayToCache(dayDoc, relPath) {
    const nowIso = new Date().toISOString();
    this.db.exec("BEGIN");
    try {
      this.db.prepare("DELETE FROM metrics WHERE local_date = ?").run(dayDoc.localDate);
      this.db.prepare("DELETE FROM workouts WHERE local_date = ?").run(dayDoc.localDate);
      this.db.prepare("DELETE FROM workout_links WHERE local_date = ?").run(dayDoc.localDate);
      this.db.prepare("DELETE FROM coverage WHERE local_date = ?").run(dayDoc.localDate);

      this.db
        .prepare(
          `INSERT INTO day_files (local_date, rel_path, schema_version, revision, content_hash, timezone, indexed_at)
           VALUES (?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT(local_date) DO UPDATE SET
             rel_path = excluded.rel_path,
             schema_version = excluded.schema_version,
             revision = excluded.revision,
             content_hash = excluded.content_hash,
             timezone = excluded.timezone,
             indexed_at = excluded.indexed_at`
        )
        .run(
          dayDoc.localDate,
          relPath,
          dayDoc.schemaVersion,
          dayDoc.revision,
          dayDoc.contentHash,
          dayDoc.timezone,
          nowIso
        );

      const insertMetric = this.db.prepare(`
        INSERT INTO metrics (
          id, local_date, type, value, unit, start_orig, start_utc, offset,
          end_orig, end_utc, source, source_priority, aggregation,
          value_semantic, quality, vendor_version, stages_json
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `);

      for (const m of dayDoc.metrics || []) {
        insertMetric.run(
          m.id,
          dayDoc.localDate,
          m.type,
          m.value,
          m.unit,
          m.start,
          m.startUtc,
          m.offset ?? null,
          m.end ?? null,
          m.endUtc ?? null,
          m.source,
          m.sourcePriority ?? 20,
          m.aggregation,
          m.valueSemantic || "measured",
          m.quality || "valid",
          m.vendorVersion || "unknown",
          m.stages ? JSON.stringify(m.stages) : null
        );
      }

      const insertWorkout = this.db.prepare(`
        INSERT INTO workouts (
          id, local_date, activity_type, vendor_name, start_orig, start_utc, offset,
          end_orig, end_utc, duration_min, distance_km, avg_hr, max_hr, hr_source,
          active_energy_kcal, vendor_effort, source, source_priority, vendor_version
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `);

      for (const w of dayDoc.workouts || []) {
        insertWorkout.run(
          w.id,
          dayDoc.localDate,
          w.activityType,
          w.vendorName,
          w.start,
          w.startUtc,
          w.offset ?? null,
          w.end ?? null,
          w.endUtc ?? null,
          w.durationMin ?? null,
          w.distanceKm ?? null,
          w.avgHr ?? null,
          w.maxHr ?? null,
          w.hrSource ?? null,
          w.activeEnergyKcal ?? null,
          w.vendorEffort ?? null,
          w.source,
          w.sourcePriority ?? 20,
          w.vendorVersion || "unknown"
        );
      }

      const insertLink = this.db.prepare(`
        INSERT INTO workout_links (local_date, session_id, note_path, health_workout_id, status, payload_json)
        VALUES (?, ?, ?, ?, ?, ?)
      `);
      for (const link of dayDoc.workoutLinks || []) {
        if (!link?.sessionId) continue;
        insertLink.run(
          dayDoc.localDate,
          link.sessionId,
          link.notePath ?? null,
          link.healthWorkoutId ?? null,
          link.status || "planned",
          JSON.stringify(link)
        );
      }

      const insertCoverage = this.db.prepare(`
        INSERT INTO coverage (
          local_date, metric_type, sources_json, aggregations_json,
          sample_count, provisional, completeness, last_imported_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      `);
      for (const [metricType, cov] of Object.entries(dayDoc.coverage || {})) {
        insertCoverage.run(
          dayDoc.localDate,
          metricType,
          JSON.stringify(cov.sources || []),
          JSON.stringify(cov.aggregations || []),
          cov.count || 0,
          cov.provisional ? 1 : 0,
          cov.completeness || "observed",
          cov.lastImportedAt || nowIso
        );
      }

      this.db.exec("COMMIT");
    } catch (err) {
      this.db.exec("ROLLBACK");
      throw err;
    }
  }

  /**
   * Records sanitized technical import metadata (never stores raw measurements or secrets).
   */
  recordImportEvent(event) {
    const nowIso = event.receivedAt || new Date().toISOString();
    this.setMeta("last_exporter_contact", nowIso);
    if (event.status === "ok" || event.status === "partial") {
      this.setMeta("last_local_import", nowIso);
    }
    this.db
      .prepare(
        `INSERT OR REPLACE INTO import_log (
          import_id, received_at, status, accepted, duplicate, updated, ignored, rejected, affected_days_json
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        event.importId,
        nowIso,
        event.status,
        event.accepted || 0,
        event.duplicate || 0,
        event.updated || 0,
        event.ignored || 0,
        event.rejected || 0,
        JSON.stringify(event.affectedDays || [])
      );
  }

  /**
   * Fully wipes and deterministically rebuilds the SQLite cache exclusively from
   * `Privat/Health/Daten/*.md` inside `vaultPath` (proves off-Pi restore!).
   */
  rebuildFromVault(vaultPath) {
    const dates = listDayContainerDates(vaultPath);
    const errors = [];
    const loaded = [];

    for (const d of dates) {
      try {
        const doc = readDayContainer(vaultPath, d);
        if (doc) loaded.push({ doc, relPath: `Privat/Health/Daten/${d}.md` });
      } catch (err) {
        errors.push({ localDate: d, error: err instanceof Error ? err.message : String(err) });
      }
    }

    this.db.exec("BEGIN");
    try {
      this.db.exec("DELETE FROM day_files;");
      this.db.exec("DELETE FROM metrics;");
      this.db.exec("DELETE FROM workouts;");
      this.db.exec("DELETE FROM workout_links;");
      this.db.exec("DELETE FROM coverage;");
      this.db.exec("COMMIT");
    } catch (err) {
      this.db.exec("ROLLBACK");
      throw err;
    }

    for (const item of loaded) {
      this.syncDayToCache(item.doc, item.relPath);
    }

    const rebuiltAt = new Date().toISOString();
    this.setMeta("last_rebuild_at", rebuiltAt);
    return {
      rebuiltDays: loaded.length,
      errors,
      rebuiltAt,
    };
  }

  /**
   * Checks whether cached day hashes match the `.md` containers on disk.
   */
  detectDrift(vaultPath) {
    const diskDates = new Set(listDayContainerDates(vaultPath));
    const cachedRows = this.db
      .prepare("SELECT local_date, revision, content_hash FROM day_files")
      .all();
    const cachedMap = new Map(cachedRows.map((r) => [r.local_date, r]));

    const missingInCache = [];
    const deletedFromDisk = [];
    const modifiedOnDisk = [];

    for (const d of diskDates) {
      const cached = cachedMap.get(d);
      if (!cached) {
        missingInCache.push(d);
        continue;
      }
      try {
        const doc = readDayContainer(vaultPath, d);
        if (!doc || doc.contentHash !== cached.content_hash || doc.revision !== cached.revision) {
          modifiedOnDisk.push(d);
        }
      } catch {
        modifiedOnDisk.push(d);
      }
    }
    for (const d of cachedMap.keys()) {
      if (!diskDates.has(d)) deletedFromDisk.push(d);
    }

    return { missingInCache, deletedFromDisk, modifiedOnDisk };
  }

  /**
   * Returns minimal technical status without leaking any raw health measurements.
   */
  getTechnicalStatus(vaultPath) {
    const dayCount = this.db.prepare("SELECT COUNT(*) AS c FROM day_files").get()?.c ?? 0;
    const metricCount = this.db.prepare("SELECT COUNT(*) AS c FROM metrics").get()?.c ?? 0;
    const workoutCount = this.db.prepare("SELECT COUNT(*) AS c FROM workouts").get()?.c ?? 0;
    const dateRange = this.db
      .prepare("SELECT MIN(local_date) AS min_d, MAX(local_date) AS max_d FROM day_files")
      .get();

    const drift = vaultPath ? this.detectDrift(vaultPath) : null;
    const cacheInSync = drift
      ? drift.missingInCache.length === 0 &&
        drift.deletedFromDisk.length === 0 &&
        drift.modifiedOnDisk.length === 0
      : true;

    return {
      schemaVersion: HEALTH_SCHEMA_VERSION,
      cacheSchemaVersion: CACHE_SCHEMA_VERSION,
      analysisVersion: ANALYSIS_VERSION,
      lastExporterContact: this.getMeta("last_exporter_contact"),
      lastLocalImport: this.getMeta("last_local_import"),
      lastCacheRebuild: this.getMeta("last_rebuild_at"),
      indexedDays: dayCount,
      cachedMetricRows: metricCount,
      cachedWorkoutRows: workoutCount,
      dateRange: dateRange?.min_d ? { from: dateRange.min_d, to: dateRange.max_d } : null,
      cacheInSync,
      syncStatus: "local_only_unverified_off_device",
    };
  }

  close() {
    this.db.close();
  }
}
