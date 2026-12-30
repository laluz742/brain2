/**
 * brain² Health – Deterministic Markdown Projections
 * Writes idempotent, atomically updated Markdown reports strictly inside `Privat/Health/`:
 * - `Privat/Health/Auswertungen/YYYY-MM-DD Health.md`
 * - `Privat/Health/Auswertungen/YYYY-Www Health-Woche.md`
 * - `Privat/Health/Dashboard.md`
 *
 * Follows brain² formatting: filename is the visible main title (no redundant H1),
 * `brain_generated: true` frontmatter, and zero edits outside `Privat/Health/`.
 */

import fs from "node:fs";
import path from "node:path";
import {
  computeHealthSummary,
  computeRecoveryContext,
  getIsoWeekInfo,
  shiftDateStr,
  todayInTimezone,
} from "./analytics.mjs";
import { evaluateWorkoutMatches } from "./matcher.mjs";
import {
  ANALYSIS_VERSION,
  DEFAULT_TIMEZONE,
  HEALTH_REPORTS_REL_DIR,
  HEALTH_ROOT_REL_DIR,
} from "./schema.mjs";
import { atomicWriteFile } from "./storage.mjs";

function formatVal(val, unit = "") {
  if (val === null || val === undefined) return "nicht vorhanden";
  return unit ? `${val} ${unit}` : String(val);
}

function formatTrendStat(stat) {
  if (!stat) return "unzureichende Daten";
  if (stat.status !== "ok" || stat.value === null) {
    return `unzureichende Daten (${stat.validDays}/${stat.windowDays} Tage, min. ${stat.minRequiredDays})`;
  }
  const srcNote = stat.sourceChanged ? " · Quellenwechsel" : "";
  return `${stat.value} ${stat.unit} (${stat.method}, ${stat.validDays}/${stat.windowDays} Tage${srcNote})`;
}

function formatMinutesAsHm(mins) {
  if (mins === null || mins === undefined) return "nicht vorhanden";
  const h = Math.floor(mins / 60);
  const m = Math.round(mins % 60);
  return `${h} h ${String(m).padStart(2, "0")} min (${mins} min)`;
}

function resolveHealthOutputPath(vaultPath, relPath) {
  const baseVault = path.resolve(vaultPath);
  const healthRoot = path.resolve(baseVault, HEALTH_ROOT_REL_DIR);
  const fullPath = path.resolve(baseVault, relPath);
  if (!fullPath.startsWith(healthRoot + path.sep)) {
    throw new Error(`Health projection path outside Privat/Health blocked: ${relPath}`);
  }
  return fullPath;
}

/**
 * Renders `Privat/Health/Auswertungen/YYYY-MM-DD Health.md`.
 */
export function buildDailyHealthMarkdown(cache, vaultPath, localDate, opts = {}) {
  const summary = computeHealthSummary(cache, {
    dateFrom: localDate,
    dateTo: localDate,
    granularity: "day",
    timeZone: opts.timeZone || DEFAULT_TIMEZONE,
  });
  const recovery = computeRecoveryContext(cache, localDate, 28);
  const matches = evaluateWorkoutMatches(cache, vaultPath, localDate, localDate, opts);
  const weekInfo = getIsoWeekInfo(localDate);
  const status = cache.getTechnicalStatus(vaultPath);

  const m = summary.metrics;
  const lines = [
    "---",
    "brain_generated: true",
    "health_report: daily",
    `local_date: ${localDate}`,
    `analysis_version: ${ANALYSIS_VERSION}`,
    "---",
    "",
    `> [[${HEALTH_ROOT_REL_DIR}/Dashboard|← Health Dashboard]] · [[${HEALTH_REPORTS_REL_DIR}/${weekInfo.isoWeek} Health-Woche|Woche ${weekInfo.isoWeek}]]`,
    `> Datenstand lokal: ${status.lastLocalImport || "unbekannt"} · Analyse-Version: v${ANALYSIS_VERSION}`,
    "",
    "## Tageswerte",
    `- **Gewicht:** ${formatVal(m.weight?.latest?.value, "kg")}${m.weight?.latest?.source ? ` *(${m.weight.latest.source})*` : ""}`,
    `- **Körperfett (BIA-Schätzwert):** ${formatVal(m.body_fat?.latest?.value, "%")}`,
    `- **Schlaf:** ${formatMinutesAsHm(m.sleep?.latest?.value)}${m.sleep?.latest?.stages ? ` *(Core ${m.sleep.latest.stages.coreMin} / Deep ${m.sleep.latest.stages.deepMin} / REM ${m.sleep.latest.stages.remMin} min)*` : ""}`,
    `- **Ruhepuls:** ${formatVal(m.resting_heart_rate?.latest?.value, "bpm")}`,
    `- **HRV (SDNN):** ${formatVal(m.hrv_sdnn?.latest?.value, "ms")}`,
    `- **HRV (RMSSD):** ${formatVal(m.hrv_rmssd?.latest?.value, "ms")}`,
    `- **Schritte:** ${formatVal(m.steps?.latest?.value, "")}${m.steps?.latest?.source ? ` *(${m.steps.latest.source})*` : ""}`,
    `- **VO2max:** ${formatVal(m.vo2_max?.latest?.value, "mL/kg·min")}`,
    `- **HF-Erholung (1 min):** ${formatVal(m.hr_recovery_1min?.latest?.value, "bpm")}`,
    `- **Workout Effort Score:** ${formatVal(m.workout_effort_score?.latest?.value, "/ 10")}`,
    `- **Aktivitätskalorien (Wearable-Schätzung):** ${formatVal(m.active_energy_kcal?.latest?.value, "kcal")}`,
    `- **Trainingsminuten (Apple Exercise):** ${formatVal(m.exercise_time_min?.latest?.value, "min")}`,
    "",
    "## Recovery-Kontext (gegen vorangehende 28-Tage-Baseline)",
    `- **Schlaf:** ${recovery.sleep.descriptiveLabel}${recovery.sleep.delta !== null ? ` (${recovery.sleep.delta > 0 ? "+" : ""}${recovery.sleep.delta} min)` : ""}`,
    `- **Ruhepuls:** ${recovery.restingHeartRate.descriptiveLabel}${recovery.restingHeartRate.delta !== null ? ` (${recovery.restingHeartRate.delta > 0 ? "+" : ""}${recovery.restingHeartRate.delta} bpm)` : ""}`,
    `- **HRV (SDNN):** ${recovery.hrvSdnn.descriptiveLabel}${recovery.hrvSdnn.delta !== null ? ` (${recovery.hrvSdnn.delta > 0 ? "+" : ""}${recovery.hrvSdnn.delta} ms)` : ""}`,
    `- *Hinweis: ${recovery.note}*`,
    "",
    "## Workouts & Zuordnung",
  ];

  if (matches.workoutMatches.length === 0) {
    lines.push("- Keine importierten Wearable-Workouts für diesen Tag.");
  } else {
    for (const w of matches.workoutMatches) {
      const hr = w.avgHr != null ? ` · Ø ${w.avgHr}${w.maxHr != null ? ` / max ${w.maxHr}` : ""} bpm` : "";
      const noteRef = w.notePath ? ` → [[${w.notePath.replace(/\.md$/i, "")}]]` : "";
      lines.push(
        `- **${w.vendorName}** (${w.activityType}, ${formatVal(w.durationMin, "min")}${hr}) · Status: \`${w.matchStatus}\`${noteRef}`
      );
    }
  }

  if (matches.unmatchedFitNotes.length > 0) {
    lines.push("", "### FIT-Notizen ohne Messdaten-Zuordnung");
    for (const n of matches.unmatchedFitNotes) {
      lines.push(`- [[${n.notePath.replace(/\.md$/i, "")}]] · Status: \`${n.status}\``);
    }
  }

  lines.push("");
  return lines.join("\n");
}

/**
 * Renders `Privat/Health/Auswertungen/YYYY-Www Health-Woche.md`.
 */
export function buildWeeklyHealthMarkdown(cache, vaultPath, anchorDate, opts = {}) {
  const weekInfo = getIsoWeekInfo(anchorDate);
  const summary = computeHealthSummary(cache, {
    dateFrom: weekInfo.weekStart,
    dateTo: weekInfo.weekEnd,
    granularity: "week",
    timeZone: opts.timeZone || DEFAULT_TIMEZONE,
  });
  const matches = evaluateWorkoutMatches(
    cache,
    vaultPath,
    weekInfo.weekStart,
    weekInfo.weekEnd,
    opts
  );
  const status = cache.getTechnicalStatus(vaultPath);
  const m = summary.metrics;

  const lines = [
    "---",
    "brain_generated: true",
    "health_report: weekly",
    `iso_week: ${weekInfo.isoWeek}`,
    `date_from: ${weekInfo.weekStart}`,
    `date_to: ${weekInfo.weekEnd}`,
    `analysis_version: ${ANALYSIS_VERSION}`,
    "---",
    "",
    `> [[${HEALTH_ROOT_REL_DIR}/Dashboard|← Health Dashboard]] · Zeitraum: ${weekInfo.weekStart} bis ${weekInfo.weekEnd}`,
    `> Datenstand lokal: ${status.lastLocalImport || "unbekannt"} · Analyse-Version: v${ANALYSIS_VERSION}`,
    "",
    "## Wochen-Kennzahlen & Trends",
    `- **Gewicht (7T / 28T):** ${formatTrendStat(m.weight?.rolling7d)} | ${formatTrendStat(m.weight?.rolling28d)}`,
    `- **Körperfett (7T / 28T):** ${formatTrendStat(m.body_fat?.rolling7d)} | ${formatTrendStat(m.body_fat?.rolling28d)}`,
    `- **Schlaf (7T / 28T):** ${formatTrendStat(m.sleep?.rolling7d)} | ${formatTrendStat(m.sleep?.rolling28d)}`,
    `- **Ruhepuls (7T / 28T):** ${formatTrendStat(m.resting_heart_rate?.rolling7d)} | ${formatTrendStat(m.resting_heart_rate?.rolling28d)}`,
    `- **HRV SDNN (7T / 28T):** ${formatTrendStat(m.hrv_sdnn?.rolling7d)} | ${formatTrendStat(m.hrv_sdnn?.rolling28d)}`,
    `- **HRV RMSSD (7T / 28T):** ${formatTrendStat(m.hrv_rmssd?.rolling7d)} | ${formatTrendStat(m.hrv_rmssd?.rolling28d)}`,
    `- **Schritte (Woche):** ${m.steps?.periodValue ? `${m.steps.periodValue.total} gesamt (Ø ${m.steps.periodValue.dailyMean}/Tag, ${m.steps.coverage.validDays}/7 Tage)` : "unzureichende Daten"}`,
    "",
    "## Trainingsumfang (Wearable-Sessions)",
    `- **Gesamt:** ${summary.workouts.totalSessions} Einheiten · ${summary.workouts.totalMinutes} min`,
  ];

  const acts = Object.entries(summary.workouts.byActivity);
  if (acts.length > 0) {
    for (const [act, info] of acts) {
      lines.push(`  - \`${act}\`: ${info.sessions} Einheiten (${info.totalMinutes} min)`);
    }
  }

  lines.push(
    "",
    "## Workout-Zuordnungsstatus (Dry-Run / Bestätigt)",
    `- Bestätigt (\`linked\`): ${matches.counts.linked} · Vorschläge (\`match_proposed\`): ${matches.counts.matchProposed} · Uneindeutig (\`ambiguous\`): ${matches.counts.ambiguous} · Ohne FIT-Notiz (\`unmatched\`): ${matches.counts.unmatched}`,
    ""
  );

  return lines.join("\n");
}

/**
 * Renders `Privat/Health/Dashboard.md`.
 */
export function buildHealthDashboardMarkdown(cache, vaultPath, opts = {}) {
  const status = cache.getTechnicalStatus(vaultPath);
  const latestDate =
    status.dateRange?.to || todayInTimezone(opts.timeZone || DEFAULT_TIMEZONE);
  const weekInfo = getIsoWeekInfo(latestDate);
  const summary = computeHealthSummary(cache, {
    dateFrom: shiftDateStr(latestDate, -6),
    dateTo: latestDate,
    granularity: "week",
    timeZone: opts.timeZone || DEFAULT_TIMEZONE,
  });
  const matches = evaluateWorkoutMatches(
    cache,
    vaultPath,
    shiftDateStr(latestDate, -13),
    latestDate,
    opts
  );
  const m = summary.metrics;

  const lines = [
    "---",
    "brain_generated: true",
    "health_report: dashboard",
    `analysis_version: ${ANALYSIS_VERSION}`,
    "---",
    "",
    "## Datenstand & Systemstatus",
    `- **Letzter Exporter-Kontakt:** ${status.lastExporterContact || "noch keiner"}`,
    `- **Lokal dauerhaft importiert:** ${status.lastLocalImport || "noch kein Import"}`,
    `- **Indizierte Tage:** ${status.indexedDays}${status.dateRange ? ` (${status.dateRange.from} bis ${status.dateRange.to})` : ""}`,
    `- **Cache-Status:** ${status.cacheInSync ? "synchron mit kanonischen Dateien" : "Rebuild ausstehend"} · Sync-Status: \`${status.syncStatus}\``,
    "",
    "## Aktuelle Auswertungen",
    `- [[${HEALTH_REPORTS_REL_DIR}/${latestDate} Health|Tagesauswertung ${latestDate}]]`,
    `- [[${HEALTH_REPORTS_REL_DIR}/${weekInfo.isoWeek} Health-Woche|Wochenauswertung ${weekInfo.isoWeek}]]`,
    "",
    "## 7-Tage- & 28-Tage-Überblick",
    `- **Gewicht:** ${formatTrendStat(m.weight?.rolling7d)} · 28T: ${formatTrendStat(m.weight?.rolling28d)}`,
    `- **Schlaf:** ${formatTrendStat(m.sleep?.rolling7d)} · 28T: ${formatTrendStat(m.sleep?.rolling28d)}`,
    `- **Ruhepuls:** ${formatTrendStat(m.resting_heart_rate?.rolling7d)} · 28T: ${formatTrendStat(m.resting_heart_rate?.rolling28d)}`,
    `- **HRV (SDNN):** ${formatTrendStat(m.hrv_sdnn?.rolling7d)} · 28T: ${formatTrendStat(m.hrv_sdnn?.rolling28d)}`,
    `- **Schritte (7T):** ${formatTrendStat(m.steps?.rolling7d)}`,
    "",
    "## Offene Workout-Zuordnungen (letzte 14 Tage)",
  ];

  const openMatches = matches.workoutMatches.filter(
    (w) => w.matchStatus === "match_proposed" || w.matchStatus === "ambiguous"
  );
  if (openMatches.length === 0) {
    lines.push("- Keine offenen Zuordnungsvorschläge oder Konflikte.");
  } else {
    for (const w of openMatches.slice(0, 10)) {
      const candText = w.candidates.map((c) => `[[${c.notePath.replace(/\.md$/i, "")}]]`).join(", ");
      lines.push(
        `- ${w.localDate} · **${w.vendorName}** (${formatVal(w.durationMin, "min")}) · \`${w.matchStatus}\`${candText ? ` → ${candText}` : ""}`
      );
    }
  }

  lines.push("");
  return lines.join("\n");
}

function writeReportIfChanged(vaultPath, relPath, content) {
  const fullPath = resolveHealthOutputPath(vaultPath, relPath);
  try {
    if (fs.existsSync(fullPath) && fs.readFileSync(fullPath, "utf8") === content) {
      return false;
    }
  } catch {
    // fall through and write
  }
  atomicWriteFile(fullPath, content);
  return true;
}

/**
 * Incrementally writes ONLY the affected daily reports, affected ISO weekly reports,
 * and `Privat/Health/Dashboard.md` using atomic writes (skipping unchanged files).
 */
export function projectAffectedHealthReports(vaultPath, cache, affectedDates = [], opts = {}) {
  const uniqueDates = Array.from(new Set(affectedDates)).sort();
  const writtenPaths = [];

  for (const d of uniqueDates) {
    const dailyRel = `${HEALTH_REPORTS_REL_DIR}/${d} Health.md`;
    const dailyMd = buildDailyHealthMarkdown(cache, vaultPath, d, opts);
    if (writeReportIfChanged(vaultPath, dailyRel, dailyMd)) {
      writtenPaths.push(dailyRel);
    }
  }

  const weeksToUpdate = new Map();
  for (const d of uniqueDates) {
    const w = getIsoWeekInfo(d);
    weeksToUpdate.set(w.isoWeek, d);
  }
  for (const [isoWeek, anchorDate] of weeksToUpdate.entries()) {
    const weeklyRel = `${HEALTH_REPORTS_REL_DIR}/${isoWeek} Health-Woche.md`;
    const weeklyMd = buildWeeklyHealthMarkdown(cache, vaultPath, anchorDate, opts);
    if (writeReportIfChanged(vaultPath, weeklyRel, weeklyMd)) {
      writtenPaths.push(weeklyRel);
    }
  }

  const dashRel = `${HEALTH_ROOT_REL_DIR}/Dashboard.md`;
  const dashMd = buildHealthDashboardMarkdown(cache, vaultPath, opts);
  if (writeReportIfChanged(vaultPath, dashRel, dashMd)) {
    writtenPaths.push(dashRel);
  }

  return writtenPaths;
}

const projectionQueues = new Map();

/**
 * Throttled background projection queue for HTTP ingests.
 * Coalesces dates across rapid requests and paces writes (default 250 ms/file)
 * so Raspberry Pi CPU load and Obsidian Sync stay calm.
 */
export function enqueueThrottledHealthProjections(vaultPath, cache, affectedDates = [], opts = {}) {
  const delayMs = Number.isFinite(opts.delayMs) ? Math.max(0, opts.delayMs) : 250;
  const key = path.resolve(vaultPath);
  let state = projectionQueues.get(key);
  if (!state) {
    state = { dates: new Set(), running: false, cache, opts };
    projectionQueues.set(key, state);
  }
  state.cache = cache;
  state.opts = opts;
  for (const d of affectedDates) {
    if (d) state.dates.add(d);
  }
  if (state.running) return;
  state.running = true;

  const drain = async () => {
    try {
      while (state.dates.size > 0) {
        const batch = Array.from(state.dates).sort();
        state.dates.clear();
        const weeks = new Map();

        for (const d of batch) {
          try {
            const dailyRel = `${HEALTH_REPORTS_REL_DIR}/${d} Health.md`;
            const dailyMd = buildDailyHealthMarkdown(state.cache, vaultPath, d, state.opts);
            writeReportIfChanged(vaultPath, dailyRel, dailyMd);
          } catch {
            // non-fatal
          }
          const w = getIsoWeekInfo(d);
          weeks.set(w.isoWeek, d);
          if (delayMs > 0) await new Promise((r) => setTimeout(r, delayMs));
        }

        for (const [isoWeek, anchorDate] of weeks.entries()) {
          try {
            const weeklyRel = `${HEALTH_REPORTS_REL_DIR}/${isoWeek} Health-Woche.md`;
            const weeklyMd = buildWeeklyHealthMarkdown(state.cache, vaultPath, anchorDate, state.opts);
            writeReportIfChanged(vaultPath, weeklyRel, weeklyMd);
          } catch {
            // non-fatal
          }
          if (delayMs > 0) await new Promise((r) => setTimeout(r, delayMs));
        }

        try {
          const dashRel = `${HEALTH_ROOT_REL_DIR}/Dashboard.md`;
          const dashMd = buildHealthDashboardMarkdown(state.cache, vaultPath, state.opts);
          writeReportIfChanged(vaultPath, dashRel, dashMd);
        } catch {
          // non-fatal
        }
      }
    } finally {
      state.running = false;
      if (state.dates.size > 0) {
        enqueueThrottledHealthProjections(vaultPath, state.cache, [], state.opts);
      }
    }
  };

  setImmediate(drain);
}
