/**
 * brain² Health – Canonical Schema, Allowlist, Unit Normalization & Vendor v2 Adapters
 * Zero external dependencies. No raw personal data, no LLM calls.
 */

import crypto from "node:crypto";

export const HEALTH_SCHEMA_VERSION = 1;
export const CACHE_SCHEMA_VERSION = 1;
export const ANALYSIS_VERSION = 1;
export const DEFAULT_TIMEZONE = "Europe/Berlin";

export const HEALTH_DATA_REL_DIR = "Privat/Health/Daten";
export const HEALTH_REPORTS_REL_DIR = "Privat/Health/Auswertungen";
export const HEALTH_ROOT_REL_DIR = "Privat/Health";

/**
 * Strict MVP Allowlist of accepted canonical metric types.
 * Anything outside this allowlist is rejected/ignored with a safe warning.
 */
export const ALLOWED_METRIC_TYPES = new Set([
  "weight",
  "body_fat",
  "sleep",
  "resting_heart_rate",
  "hrv_sdnn",
  "hrv_rmssd",
  "steps",
  "vo2_max",
  "workout_effort_score",
  "height",
  "active_energy_kcal",
  "exercise_time_min",
  "move_time_min",
  "stand_time_min",
  "stand_hours",
  "hr_recovery_1min",
]);

/**
 * Explicitly blocked sensitive categories (never stored, never logged with values).
 */
const BLOCKED_CATEGORY_PATTERNS = [
  /route|gps|location|latitude|longitude|elevation/i,
  /ecg|electrocardiogram/i,
  /medication|meds|clinical|allergy|lab|immunization|condition|procedure/i,
  /contact|phone|email|address/i,
  /beat_to_beat|heartbeat_series|heart_rate_variability_raw/i,
];

/**
 * Vendor metric name -> canonical type mapping (Health Auto Export JSON v2 & compatible adapters).
 */
const VENDOR_METRIC_MAP = new Map([
  ["weight_body_mass", "weight"],
  ["body_mass", "weight"],
  ["weight", "weight"],
  ["body_fat_percentage", "body_fat"],
  ["body_fat", "body_fat"],
  ["sleep_analysis", "sleep"],
  ["sleep", "sleep"],
  ["resting_heart_rate", "resting_heart_rate"],
  ["heart_rate_variability", "hrv_sdnn"],
  ["heart_rate_variability_sdnn", "hrv_sdnn"],
  ["hrv_sdnn", "hrv_sdnn"],
  ["heart_rate_variability_rmssd", "hrv_rmssd"],
  ["hrv_rmssd", "hrv_rmssd"],
  ["step_count", "steps"],
  ["steps", "steps"],
  ["vo2_max", "vo2_max"],
  ["vo2max", "vo2_max"],
  ["cardio_fitness", "vo2_max"],
  ["workout_effort_score", "workout_effort_score"],
  ["estimated_workout_effort_score", "workout_effort_score"],
  ["physical_effort", "workout_effort_score"],
  ["height", "height"],
  ["body_height", "height"],
  ["active_energy_burned", "active_energy_kcal"],
  ["active_energy", "active_energy_kcal"],
  ["apple_exercise_time", "exercise_time_min"],
  ["exercise_time", "exercise_time_min"],
  ["apple_move_time", "move_time_min"],
  ["move_time", "move_time_min"],
  ["apple_stand_time", "stand_time_min"],
  ["stand_time", "stand_time_min"],
  ["apple_stand_hour", "stand_hours"],
  ["apple_stand_hours", "stand_hours"],
  ["stand_hour", "stand_hours"],
  ["stand_hours", "stand_hours"],
  ["heart_rate_recovery_one_minute", "hr_recovery_1min"],
  ["heart_rate_recovery_1_min", "hr_recovery_1min"],
  ["heart_rate_recovery_1min", "hr_recovery_1min"],
  ["hr_recovery_1min", "hr_recovery_1min"],
  ["cardio_recovery", "hr_recovery_1min"],
]);

/**
 * Source priority (higher = preferred when deduplicating overlapping sources like Apple Watch vs iPhone).
 */
export function getSourcePriority(source) {
  const s = String(source || "").toLowerCase();
  if (s.includes("watch")) return 100;
  if (s.includes("withings") || s.includes("garmin") || s.includes("waage") || s.includes("scale")) {
    return 90;
  }
  if (s.includes("iphone") || s.includes("phone")) return 50;
  if (s.includes("health") || s.includes("apple")) return 40;
  return 20;
}

/**
 * Parses Health Auto Export timestamps like:
 * - "2026-12-29 12:00:00 +0100"
 * - "2026-12-29T12:00:00+01:00"
 * - "2026-12-29T11:00:00Z"
 * Returns { original, utcIso, utcMs, offset } or null if invalid.
 */
export function parseHealthTimestamp(raw) {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;

  // Normalize "YYYY-MM-DD HH:MM:SS +0100" -> "YYYY-MM-DDTHH:MM:SS+01:00"
  let isoCandidate = trimmed;
  let offset = "";
  const haeMatch = trimmed.match(
    /^(\d{4}-\d{2}-\d{2})[ T](\d{2}:\d{2}:\d{2}(?:\.\d+)?)(?:\s*([+-]\d{2}):?(\d{2})|Z)?$/i
  );
  if (haeMatch) {
    const [, d, t, offH, offM] = haeMatch;
    if (offH && offM) {
      offset = `${offH}:${offM}`;
      isoCandidate = `${d}T${t}${offset}`;
    } else if (/Z$/i.test(trimmed)) {
      offset = "+00:00";
      isoCandidate = `${d}T${t}Z`;
    } else {
      // No offset provided: preserve original and parse as UTC fallback only if valid, mark offset unknown
      isoCandidate = `${d}T${t}Z`;
      offset = "";
    }
  } else {
    const offMatch = trimmed.match(/([+-]\d{2}:\d{2}|Z)$/i);
    if (offMatch) offset = offMatch[1].toUpperCase() === "Z" ? "+00:00" : offMatch[1];
  }

  const ms = Date.parse(isoCandidate);
  if (!Number.isFinite(ms)) return null;
  return {
    original: trimmed,
    utcIso: new Date(ms).toISOString(),
    utcMs: ms,
    offset: offset || null,
  };
}

/**
 * Formats a UTC millisecond timestamp as YYYY-MM-DD in the given IANA timezone (DST-safe).
 */
export function toLocalDate(utcMs, timeZone = DEFAULT_TIMEZONE) {
  const fmt = new Intl.DateTimeFormat("en-CA", {
    timeZone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  });
  return fmt.format(new Date(utcMs));
}

/**
 * Sanitizes a source string so no device serial/UDID/PII leaks into canonical records.
 */
export function sanitizeSource(raw) {
  const s = String(raw || "unknown")
    .replace(/[\r\n\t]+/g, " ")
    .replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi, "[id]")
    .trim();
  return s.slice(0, 80) || "unknown";
}

/**
 * Deterministic SHA-256 fingerprint (never invents random UUIDs).
 */
export function computeDeterministicFingerprint(parts) {
  const canonical = JSON.stringify(parts);
  return `fp_${crypto.createHash("sha256").update(canonical).digest("hex").slice(0, 24)}`;
}

/**
 * Computes canonical content hash over a day document (excluding contentHash & revision).
 */
export function computeDayContentHash(dayDoc) {
  const stable = {
    schemaVersion: dayDoc.schemaVersion,
    localDate: dayDoc.localDate,
    timezone: dayDoc.timezone,
    metrics: dayDoc.metrics,
    workouts: dayDoc.workouts,
    coverage: dayDoc.coverage,
    workoutLinks: dayDoc.workoutLinks,
  };
  return `sha256:${crypto.createHash("sha256").update(JSON.stringify(stable)).digest("hex")}`;
}

/**
 * Normalizes a numeric metric value + unit into its canonical unit.
 * Returns { value, unit } or { error } if unit/value is invalid or unsupported.
 */
export function normalizeMetricUnit(canonicalType, rawValue, rawUnit) {
  const val = Number(rawValue);
  if (!Number.isFinite(val)) return { error: "non_numeric_value" };
  const u = String(rawUnit || "").trim().toLowerCase();

  switch (canonicalType) {
    case "weight": {
      if (u === "kg" || u === "kilogram" || u === "kilograms") {
        if (val <= 20 || val >= 350) return { error: "implausible_weight" };
        return { value: roundNum(val, 2), unit: "kg" };
      }
      if (u === "lb" || u === "lbs" || u === "pound" || u === "pounds") {
        const kg = val * 0.45359237;
        if (kg <= 20 || kg >= 350) return { error: "implausible_weight" };
        return { value: roundNum(kg, 2), unit: "kg" };
      }
      if (u === "g" || u === "gram" || u === "grams") {
        const kg = val / 1000;
        if (kg <= 20 || kg >= 350) return { error: "implausible_weight" };
        return { value: roundNum(kg, 2), unit: "kg" };
      }
      return { error: `unsupported_unit:${u || "missing"}` };
    }
    case "body_fat": {
      if (u === "%" || u === "percent" || u === "percentage") {
        const pct = val > 0 && val <= 1 ? val * 100 : val;
        if (pct < 2 || pct > 75) return { error: "implausible_body_fat" };
        return { value: roundNum(pct, 2), unit: "%" };
      }
      if (u === "ratio" || u === "decimal" || u === "") {
        const pct = val <= 1 ? val * 100 : val;
        if (pct < 2 || pct > 75) return { error: "implausible_body_fat" };
        return { value: roundNum(pct, 2), unit: "%" };
      }
      return { error: `unsupported_unit:${u}` };
    }
    case "resting_heart_rate": {
      if (u === "bpm" || u === "count/min" || u === "beats/min") {
        if (val < 25 || val > 220) return { error: "implausible_hr" };
        return { value: roundNum(val, 1), unit: "bpm" };
      }
      return { error: `unsupported_unit:${u || "missing"}` };
    }
    case "hrv_sdnn":
    case "hrv_rmssd": {
      if (u === "ms" || u === "millisecond" || u === "milliseconds") {
        if (val <= 0 || val > 500) return { error: "implausible_hrv" };
        return { value: roundNum(val, 1), unit: "ms" };
      }
      if (u === "s" || u === "sec" || u === "seconds") {
        const ms = val * 1000;
        if (ms <= 0 || ms > 500) return { error: "implausible_hrv" };
        return { value: roundNum(ms, 1), unit: "ms" };
      }
      return { error: `unsupported_unit:${u || "missing"}` };
    }
    case "steps": {
      if (u === "count" || u === "steps" || u === "schritte" || u === "") {
        if (val < 0 || val > 200000) return { error: "implausible_steps" };
        return { value: Math.round(val), unit: "count" };
      }
      return { error: `unsupported_unit:${u}` };
    }
    case "sleep": {
      if (u === "min" || u === "mins" || u === "minute" || u === "minutes") {
        if (val < 0 || val > 1440) return { error: "implausible_sleep" };
        return { value: roundNum(val, 1), unit: "min" };
      }
      if (u === "hr" || u === "hrs" || u === "h" || u === "hour" || u === "hours") {
        const mins = val * 60;
        if (mins < 0 || mins > 1440) return { error: "implausible_sleep" };
        return { value: roundNum(mins, 1), unit: "min" };
      }
      if (u === "s" || u === "sec" || u === "seconds") {
        const mins = val / 60;
        if (mins < 0 || mins > 1440) return { error: "implausible_sleep" };
        return { value: roundNum(mins, 1), unit: "min" };
      }
      return { error: `unsupported_unit:${u || "missing"}` };
    }
    case "vo2_max": {
      const compact = u.replace(/\s+/g, "");
      if (
        compact === "" ||
        compact === "ml/kg·min" ||
        compact === "ml/kg/min" ||
        compact === "ml/min·kg" ||
        compact === "ml/min/kg" ||
        compact === "ml/(kg·min)" ||
        compact === "ml/(kg*min)" ||
        compact === "ml/kg*min" ||
        compact === "ml/min*kg" ||
        compact === "ml/kg"
      ) {
        if (val < 10 || val > 95) return { error: "implausible_vo2_max" };
        return { value: roundNum(val, 1), unit: "mL/kg·min" };
      }
      return { error: `unsupported_unit:${u}` };
    }
    case "workout_effort_score": {
      if (
        u === "" ||
        u === "score" ||
        u === "count" ||
        u === "pt" ||
        u === "pts" ||
        u === "effort" ||
        u.includes("effort")
      ) {
        if (val < 0 || val > 10) return { error: "implausible_effort_score" };
        return { value: roundNum(val, 1), unit: "score" };
      }
      return { error: `unsupported_unit:${u}` };
    }
    case "height": {
      if (u === "cm" || u === "centimeter" || u === "centimeters") {
        if (val < 50 || val > 250) return { error: "implausible_height" };
        return { value: roundNum(val, 1), unit: "cm" };
      }
      if (u === "m" || u === "meter" || u === "meters") {
        const cm = val * 100;
        if (cm < 50 || cm > 250) return { error: "implausible_height" };
        return { value: roundNum(cm, 1), unit: "cm" };
      }
      if (u === "in" || u === "inch" || u === "inches") {
        const cm = val * 2.54;
        if (cm < 50 || cm > 250) return { error: "implausible_height" };
        return { value: roundNum(cm, 1), unit: "cm" };
      }
      if (u === "ft" || u === "foot" || u === "feet") {
        const cm = val * 30.48;
        if (cm < 50 || cm > 250) return { error: "implausible_height" };
        return { value: roundNum(cm, 1), unit: "cm" };
      }
      return { error: `unsupported_unit:${u || "missing"}` };
    }
    case "active_energy_kcal": {
      if (u === "" || u === "kcal" || u === "cal" || u === "kilocalories" || u === "calories") {
        if (val < 0 || val > 15000) return { error: "implausible_active_energy" };
        return { value: roundNum(val, 1), unit: "kcal" };
      }
      if (u === "kj" || u === "kilojoules") {
        const kcal = val / 4.184;
        if (kcal < 0 || kcal > 15000) return { error: "implausible_active_energy" };
        return { value: roundNum(kcal, 1), unit: "kcal" };
      }
      return { error: `unsupported_unit:${u}` };
    }
    case "exercise_time_min":
    case "move_time_min":
    case "stand_time_min": {
      if (u === "" || u === "min" || u === "mins" || u === "minute" || u === "minutes") {
        if (val < 0 || val > 1440) return { error: "implausible_duration" };
        return { value: roundNum(val, 1), unit: "min" };
      }
      if (u === "s" || u === "sec" || u === "seconds") {
        const mins = val / 60;
        if (mins < 0 || mins > 1440) return { error: "implausible_duration" };
        return { value: roundNum(mins, 1), unit: "min" };
      }
      if (u === "hr" || u === "hrs" || u === "h" || u === "hour" || u === "hours") {
        const mins = val * 60;
        if (mins < 0 || mins > 1440) return { error: "implausible_duration" };
        return { value: roundNum(mins, 1), unit: "min" };
      }
      return { error: `unsupported_unit:${u}` };
    }
    case "stand_hours": {
      if (u === "" || u === "count" || u === "hr" || u === "hrs" || u === "h" || u === "hour" || u === "hours") {
        if (val < 0 || val > 24) return { error: "implausible_stand_hours" };
        return { value: Math.round(val), unit: "count" };
      }
      return { error: `unsupported_unit:${u}` };
    }
    case "hr_recovery_1min": {
      if (u === "" || u === "bpm" || u === "count/min" || u === "beats/min") {
        if (val < 0 || val > 120) return { error: "implausible_hr_recovery" };
        return { value: roundNum(val, 1), unit: "bpm" };
      }
      return { error: `unsupported_unit:${u}` };
    }
    default:
      return { error: "disallowed_metric_type" };
  }
}

export function roundNum(v, decimals = 2) {
  const f = Math.pow(10, decimals);
  return Math.round(v * f) / f;
}

/**
 * Maps vendor workout names to a transparent canonical activity category.
 */
export function mapWorkoutActivity(vendorName) {
  const s = String(vendorName || "").trim().toLowerCase();
  if (/strength|kraft|weight|lifting|functional/i.test(s)) return "strength";
  if (/run|lauf|jog/i.test(s)) return "running";
  if (/cycl|bike|rad/i.test(s)) return "cycling";
  if (/walk|gehen|spazier|hike|wander/i.test(s)) return "walking";
  if (/hiit|interval|cross|metcon/i.test(s)) return "hiit";
  if (/yoga|mobil|stretch|pilates|core/i.test(s)) return "mobility";
  if (/swim|schwimm/i.test(s)) return "swimming";
  if (/row|ruder/i.test(s)) return "rowing";
  return "other";
}

/**
 * Merges overlapping sleep intervals (in UTC ms) respecting source priority.
 * Never counts `inBed` or `awake` segments as sleep.
 * Returns { totalSleepMin, stages: { coreMin, deepMin, remMin, asleepMin }, mergedIntervals }.
 */
export function computeMergedSleepMinutes(segments) {
  const validSleepStages = new Set(["asleep", "core", "deep", "rem", "unspecified"]);
  const filtered = segments
    .filter((seg) => {
      const stage = String(seg.stage || "asleep").toLowerCase();
      if (stage === "inbed" || stage === "in_bed" || stage === "awake") return false;
      return validSleepStages.has(stage) && seg.endMs > seg.startMs;
    })
    .sort((a, b) => b.priority - a.priority || a.startMs - b.startMs);

  // Merge intervals greedily by highest-priority source first (no double-counting overlaps)
  const accepted = [];
  for (const seg of filtered) {
    let slices = [{ startMs: seg.startMs, endMs: seg.endMs }];
    for (const ex of accepted) {
      const nextSlices = [];
      for (const sl of slices) {
        if (sl.endMs <= ex.startMs || sl.startMs >= ex.endMs) {
          nextSlices.push(sl);
        } else {
          if (sl.startMs < ex.startMs) nextSlices.push({ startMs: sl.startMs, endMs: ex.startMs });
          if (sl.endMs > ex.endMs) nextSlices.push({ startMs: ex.endMs, endMs: sl.endMs });
        }
      }
      slices = nextSlices;
      if (slices.length === 0) break;
    }
    for (const sl of slices) {
      if (sl.endMs > sl.startMs) {
        accepted.push({
          startMs: sl.startMs,
          endMs: sl.endMs,
          stage: seg.stage,
          source: seg.source,
        });
      }
    }
  }

  let totalMs = 0;
  const stages = { coreMin: 0, deepMin: 0, remMin: 0, asleepMin: 0 };
  for (const a of accepted) {
    const mins = (a.endMs - a.startMs) / 60000;
    totalMs += a.endMs - a.startMs;
    if (a.stage === "core") stages.coreMin += mins;
    else if (a.stage === "deep") stages.deepMin += mins;
    else if (a.stage === "rem") stages.remMin += mins;
    else stages.asleepMin += mins;
  }

  return {
    totalSleepMin: roundNum(totalMs / 60000, 1),
    stages: {
      coreMin: roundNum(stages.coreMin, 1),
      deepMin: roundNum(stages.deepMin, 1),
      remMin: roundNum(stages.remMin, 1),
      asleepMin: roundNum(stages.asleepMin, 1),
    },
    intervalCount: accepted.length,
  };
}

/**
 * Normalizes a Health Auto Export JSON v2 payload into canonical metric & workout records
 * partitioned by localDate (Europe/Berlin).
 *
 * Returns:
 *   { recordsByDay: Map<localDate, { metrics, workouts, coverageHints }>,
 *     ignored: number, rejected: number, warnings: string[] }
 */
export function normalizeHealthAutoExportV2(payload, opts = {}) {
  const timeZone = opts.timeZone || DEFAULT_TIMEZONE;
  const vendorVersion = String(opts.adapterVersion || "health-auto-export-v2");
  const warnings = [];
  let ignored = 0;
  let rejected = 0;

  if (!payload || typeof payload !== "object" || !payload.data || typeof payload.data !== "object") {
    return { error: "invalid_payload_structure", recordsByDay: new Map(), ignored: 0, rejected: 1, warnings };
  }

  const recordsByDay = new Map();
  const ensureDay = (localDate) => {
    let bucket = recordsByDay.get(localDate);
    if (!bucket) {
      bucket = { metrics: [], workouts: [], sleepSegments: [], coverageHints: [] };
      recordsByDay.set(localDate, bucket);
    }
    return bucket;
  };

  // 1. Metrics
  const rawMetrics = Array.isArray(payload.data.metrics) ? payload.data.metrics : [];
  for (const metricBlock of rawMetrics) {
    if (!metricBlock || typeof metricBlock !== "object") {
      rejected++;
      continue;
    }
    const vendorName = String(metricBlock.name || "").trim().toLowerCase();
    const vendorUnits = String(metricBlock.units || "").trim();
    const points = Array.isArray(metricBlock.data) ? metricBlock.data : [];

    if (!vendorName) {
      rejected++;
      warnings.push("metric_missing_name");
      continue;
    }

    if (BLOCKED_CATEGORY_PATTERNS.some((re) => re.test(vendorName))) {
      rejected += Math.max(1, points.length);
      warnings.push(`blocked_category:${vendorName}`);
      continue;
    }

    const canonicalType = VENDOR_METRIC_MAP.get(vendorName);
    if (!canonicalType || !ALLOWED_METRIC_TYPES.has(canonicalType)) {
      ignored += Math.max(1, points.length);
      warnings.push(`ignored_metric:${vendorName}`);
      continue;
    }

    for (const pt of points) {
      if (!pt || typeof pt !== "object") {
        rejected++;
        continue;
      }

      // Sleep analysis has special handling (both raw segments and vendor daily aggregates)
      if (canonicalType === "sleep") {
        const res = normalizeSleepPoint(pt, vendorUnits, timeZone, vendorVersion);
        if (res.error) {
          rejected++;
          warnings.push(`sleep_${res.error}`);
          continue;
        }
        if (res.ignored) {
          ignored++;
          continue;
        }
        const day = ensureDay(res.localDate);
        if (res.segment) {
          day.sleepSegments.push(res.segment);
        } else if (res.metric) {
          day.metrics.push(res.metric);
        }
        continue;
      }

      const ts = parseHealthTimestamp(pt.date || pt.start || pt.timestamp);
      if (!ts) {
        rejected++;
        warnings.push(`invalid_timestamp:${canonicalType}`);
        continue;
      }
      const endTs = pt.end ? parseHealthTimestamp(pt.end) : null;
      const rawVal = pt.qty ?? pt.value ?? pt.Avg ?? pt.avg;
      const norm = normalizeMetricUnit(canonicalType, rawVal, pt.units || vendorUnits);
      if (norm.error) {
        rejected++;
        warnings.push(`${canonicalType}:${norm.error}`);
        continue;
      }

      const source = sanitizeSource(pt.source || metricBlock.source || "Apple Health");
      const aggregation =
        pt.aggregation === "daily" || pt.aggregation === "hourly" || pt.aggregation === "raw"
          ? pt.aggregation
          : canonicalType === "steps" || typeof pt.Avg === "number"
            ? "daily"
            : "raw";
      const localDate = toLocalDate(ts.utcMs, timeZone);

      const vendorId = typeof pt.id === "string" && pt.id.trim() ? pt.id.trim().slice(0, 120) : null;
      const id =
        vendorId ||
        (aggregation === "raw"
          ? computeDeterministicFingerprint([
              canonicalType,
              source,
              ts.utcIso,
              endTs?.utcIso || null,
              norm.value,
              norm.unit,
            ])
          : computeDeterministicFingerprint([
              "bucket",
              canonicalType,
              source,
              aggregation,
              localDate,
              aggregation === "hourly" ? ts.utcIso.slice(0, 13) : localDate,
            ]));

      const record = {
        id,
        idSource: vendorId ? "vendor" : aggregation === "raw" ? "fingerprint" : "bucket",
        type: canonicalType,
        value: norm.value,
        unit: norm.unit,
        start: ts.original,
        startUtc: ts.utcIso,
        offset: ts.offset,
        end: endTs ? endTs.original : null,
        endUtc: endTs ? endTs.utcIso : null,
        source,
        sourcePriority: getSourcePriority(source),
        aggregation,
        valueSemantic: typeof pt.Avg === "number" && pt.qty == null ? "vendor_average" : "measured",
        quality: "valid",
        vendorVersion,
      };

      ensureDay(localDate).metrics.push(record);
    }
  }

  // Finalize raw sleep segments per wake-date into canonical deduplicated sleep records
  for (const [localDate, day] of recordsByDay.entries()) {
    if (day.sleepSegments.length > 0) {
      const merged = computeMergedSleepMinutes(day.sleepSegments);
      const sources = Array.from(new Set(day.sleepSegments.map((s) => s.source))).sort();
      const earliest = Math.min(...day.sleepSegments.map((s) => s.startMs));
      const latest = Math.max(...day.sleepSegments.map((s) => s.endMs));
      const primarySource = sources[0] || "Apple Health";
      day.metrics.push({
        id: computeDeterministicFingerprint(["sleep_night", localDate, "merged_segments"]),
        idSource: "bucket",
        type: "sleep",
        value: merged.totalSleepMin,
        unit: "min",
        start: new Date(earliest).toISOString(),
        startUtc: new Date(earliest).toISOString(),
        offset: null,
        end: new Date(latest).toISOString(),
        endUtc: new Date(latest).toISOString(),
        source: primarySource,
        sourcePriority: Math.max(...day.sleepSegments.map((s) => s.priority)),
        aggregation: "daily",
        valueSemantic: "merged_raw_segments",
        stages: merged.stages,
        segments: day.sleepSegments.map((s) => ({
          start: s.startOriginal,
          end: s.endOriginal,
          startUtc: new Date(s.startMs).toISOString(),
          endUtc: new Date(s.endMs).toISOString(),
          stage: s.stage,
          source: s.source,
          priority: s.priority,
        })),
        quality: "valid",
        vendorVersion,
      });
    }
    delete day.sleepSegments;
  }

  // 2. Workouts (Health Auto Export JSON v2)
  const rawWorkouts = Array.isArray(payload.data.workouts) ? payload.data.workouts : [];
  for (const w of rawWorkouts) {
    if (!w || typeof w !== "object") {
      rejected++;
      continue;
    }

    const startTs = parseHealthTimestamp(w.start || w.startDate);
    if (!startTs) {
      rejected++;
      warnings.push("workout_invalid_start");
      continue;
    }
    const endTs = w.end || w.endDate ? parseHealthTimestamp(w.end || w.endDate) : null;

    let durationMin = null;
    if (typeof w.duration === "number" && Number.isFinite(w.duration) && w.duration > 0) {
      // Health Auto Export v2 sends workout duration in seconds
      durationMin = roundNum(w.duration > 600 ? w.duration / 60 : w.duration > 180 ? w.duration / 60 : w.duration / 60, 1);
      // Explicit unit check if provided
      const durUnit = String(w.durationUnits || w.durationUnit || "s").toLowerCase();
      if (durUnit === "min" || durUnit === "minutes") {
        durationMin = roundNum(w.duration, 1);
      } else {
        durationMin = roundNum(w.duration / 60, 1);
      }
    } else if (endTs && endTs.utcMs > startTs.utcMs) {
      durationMin = roundNum((endTs.utcMs - startTs.utcMs) / 60000, 1);
    }

    if (durationMin !== null && (durationMin <= 0 || durationMin > 1440)) {
      rejected++;
      warnings.push("workout_implausible_duration");
      continue;
    }

    // Extract optional distance (normalized to km)
    let distanceKm = null;
    if (w.distance && typeof w.distance === "object" && Number.isFinite(Number(w.distance.qty))) {
      const dq = Number(w.distance.qty);
      const du = String(w.distance.units || "km").toLowerCase();
      if (du === "m" || du === "meters") distanceKm = roundNum(dq / 1000, 3);
      else if (du === "mi" || du === "miles") distanceKm = roundNum(dq * 1.60934, 3);
      else distanceKm = roundNum(dq, 3);
    }

    // Extract optional summary HR only (never store beat-to-beat arrays!)
    let avgHr = null;
    let maxHr = null;
    let hrSource = null;
    if (w.heartRate && typeof w.heartRate === "object") {
      if (Number.isFinite(Number(w.heartRate.avg?.qty ?? w.heartRate.avg))) {
        avgHr = roundNum(Number(w.heartRate.avg?.qty ?? w.heartRate.avg), 1);
      }
      if (Number.isFinite(Number(w.heartRate.max?.qty ?? w.heartRate.max))) {
        maxHr = roundNum(Number(w.heartRate.max?.qty ?? w.heartRate.max), 1);
      }
      hrSource = "vendor_summary";
    } else if (Array.isArray(w.heartRateData) && w.heartRateData.length > 0) {
      // Summarize only; discard high-frequency series per privacy policy
      const vals = w.heartRateData
        .map((p) => Number(p?.Avg ?? p?.qty ?? p?.value))
        .filter((v) => Number.isFinite(v) && v >= 30 && v <= 230);
      if (vals.length > 0) {
        avgHr = roundNum(vals.reduce((a, b) => a + b, 0) / vals.length, 1);
        maxHr = roundNum(Math.max(...vals), 1);
        hrSource = "aggregated_from_workout_hr";
      }
    }

    // Optional active energy (marked as wearable estimate)
    let activeEnergyKcal = null;
    const rawEnergy = w.activeEnergyBurned?.qty ?? w.activeEnergy?.qty ?? w.activeEnergyBurned;
    if (Number.isFinite(Number(rawEnergy)) && Number(rawEnergy) > 0) {
      const eu = String(w.activeEnergyBurned?.units || w.activeEnergy?.units || "kcal").toLowerCase();
      activeEnergyKcal =
        eu === "kj" ? roundNum(Number(rawEnergy) / 4.184, 0) : roundNum(Number(rawEnergy), 0);
    }

    // Optional Apple Workout Effort (kept strictly separate from manual FIT RPE)
    const vendorEffort =
      Number.isFinite(Number(w.effort?.qty ?? w.workoutEffort))
        ? roundNum(Number(w.effort?.qty ?? w.workoutEffort), 1)
        : null;

    if (w.route || w.locations) {
      warnings.push("workout_route_stripped");
    }

    const vendorName = String(w.name || w.activityType || "Workout").trim().slice(0, 80);
    const activityType = mapWorkoutActivity(vendorName);
    const source = sanitizeSource(w.source || "Apple Watch");
    const localDate = toLocalDate(startTs.utcMs, timeZone);

    const vendorId = typeof w.id === "string" && w.id.trim() ? w.id.trim().slice(0, 120) : null;
    const id =
      vendorId ||
      computeDeterministicFingerprint([
        "workout",
        activityType,
        vendorName,
        startTs.utcIso,
        endTs?.utcIso || durationMin,
        source,
      ]);

    ensureDay(localDate).workouts.push({
      id,
      idSource: vendorId ? "vendor" : "fingerprint",
      activityType,
      vendorName,
      start: startTs.original,
      startUtc: startTs.utcIso,
      offset: startTs.offset,
      end: endTs ? endTs.original : null,
      endUtc: endTs ? endTs.utcIso : null,
      durationMin,
      distanceKm,
      avgHr,
      maxHr,
      hrSource,
      activeEnergyKcal,
      activeEnergyIsEstimate: activeEnergyKcal !== null,
      vendorEffort,
      source,
      sourcePriority: getSourcePriority(source),
      vendorVersion,
    });
  }

  return {
    recordsByDay,
    ignored,
    rejected,
    warnings: Array.from(new Set(warnings)),
  };
}

function normalizeSleepPoint(pt, vendorUnits, timeZone, vendorVersion) {
  const source = sanitizeSource(pt.source || "Apple Watch");

  // Case A: Raw sleep segment with startDate/endDate + value stage ("asleep", "core", "deep", "rem", "inBed", "awake")
  if ((pt.startDate || pt.start) && (pt.endDate || pt.end) && typeof pt.value === "string") {
    const startTs = parseHealthTimestamp(pt.startDate || pt.start);
    const endTs = parseHealthTimestamp(pt.endDate || pt.end);
    if (!startTs || !endTs || endTs.utcMs <= startTs.utcMs) {
      return { error: "invalid_segment_interval" };
    }
    const stageRaw = pt.value.trim().toLowerCase().replace(/^hkcategoryvaluesleepanalysis/i, "");
    let stage = "asleep";
    if (stageRaw.includes("inbed") || stageRaw.includes("in_bed")) stage = "inBed";
    else if (stageRaw.includes("awake")) stage = "awake";
    else if (stageRaw.includes("deep")) stage = "deep";
    else if (stageRaw.includes("rem")) stage = "rem";
    else if (stageRaw.includes("core")) stage = "core";
    else if (stageRaw.includes("asleep")) stage = "asleep";
    else return { ignored: true };

    if (stage === "inBed" || stage === "awake") {
      return { ignored: true };
    }

    // Assign night canonically to the local date of sleep END (wake date) in Europe/Berlin
    const wakeLocalDate = toLocalDate(endTs.utcMs, timeZone);
    return {
      localDate: wakeLocalDate,
      segment: {
        startMs: startTs.utcMs,
        endMs: endTs.utcMs,
        startOriginal: startTs.original,
        endOriginal: endTs.original,
        stage,
        source,
        priority: getSourcePriority(source),
      },
    };
  }

  // Case B: Health Auto Export v2 daily sleep aggregate ({ date, asleep/totalSleep, core, deep, rem, inBed, awake })
  const ts = parseHealthTimestamp(pt.sleepEnd || pt.date);
  if (!ts) return { error: "invalid_timestamp" };
  const localDate = toLocalDate(ts.utcMs, timeZone);

  const rawSleep = pt.asleep ?? pt.totalSleep ?? pt.qty;
  if (rawSleep == null) return { error: "missing_sleep_value" };
  const norm = normalizeMetricUnit("sleep", rawSleep, pt.units || vendorUnits || "hr");
  if (norm.error) return { error: norm.error };

  const unitForStages = pt.units || vendorUnits || "hr";
  const stageVal = (v) => {
    if (v == null) return 0;
    const n = normalizeMetricUnit("sleep", v, unitForStages);
    return n.error ? 0 : n.value;
  };

  return {
    localDate,
    metric: {
      id: computeDeterministicFingerprint(["sleep_vendor_agg", localDate, source]),
      idSource: "bucket",
      type: "sleep",
      value: norm.value,
      unit: "min",
      start: pt.sleepStart || ts.original,
      startUtc: parseHealthTimestamp(pt.sleepStart)?.utcIso || ts.utcIso,
      offset: ts.offset,
      end: pt.sleepEnd || ts.original,
      endUtc: ts.utcIso,
      source,
      sourcePriority: getSourcePriority(source),
      aggregation: "daily",
      valueSemantic: "vendor_daily_aggregate",
      stages: {
        coreMin: stageVal(pt.core),
        deepMin: stageVal(pt.deep),
        remMin: stageVal(pt.rem),
        asleepMin: norm.value,
      },
      quality: "valid",
      vendorVersion,
    },
  };
}

/**
 * Apple HealthKit HKWorkoutActivityType raw numeric values -> canonical activity & readable name.
 */
const HK_WORKOUT_ACTIVITY_MAP = new Map([
  [50, { activityType: "strength", vendorName: "Traditional Strength Training" }],
  [20, { activityType: "strength", vendorName: "Functional Strength Training" }],
  [37, { activityType: "running", vendorName: "Running" }],
  [13, { activityType: "cycling", vendorName: "Cycling" }],
  [52, { activityType: "walking", vendorName: "Walking" }],
  [24, { activityType: "walking", vendorName: "Hiking" }],
  [63, { activityType: "hiit", vendorName: "High Intensity Interval Training" }],
  [57, { activityType: "mobility", vendorName: "Yoga" }],
  [59, { activityType: "mobility", vendorName: "Core Training" }],
  [66, { activityType: "mobility", vendorName: "Pilates" }],
  [72, { activityType: "mobility", vendorName: "Flexibility" }],
  [80, { activityType: "mobility", vendorName: "Cooldown" }],
  [46, { activityType: "swimming", vendorName: "Swimming" }],
  [35, { activityType: "rowing", vendorName: "Rowing" }],
]);

/**
 * SyncFit `sleep_analysis` category enum raw values (Apple HKCategoryValueSleepAnalysis):
 * 0 = inBed (ignored), 1 = asleep (unspecified), 2 = awake (ignored), 3 = core, 4 = deep, 5 = rem
 */
const SYNCFIT_SLEEP_STAGE_MAP = new Map([
  [0, "inBed"],
  [1, "asleep"],
  [2, "awake"],
  [3, "core"],
  [4, "deep"],
  [5, "rem"],
]);

/**
 * Native SyncFit JSON v1 Adapter (`https://syncfitapp.com/api`).
 * Expected envelope: `{ "schemaVersion": 1, "samples": [ { id, metric, start, end, value, unit, source, details, aggregation, ... } ] }`.
 */
export function normalizeSyncFitV1(payload, opts = {}) {
  const timeZone = opts.timeZone || DEFAULT_TIMEZONE;
  const vendorVersion = "syncfit-json-v1";
  const warnings = [];
  let ignored = 0;
  let rejected = 0;

  if (
    !payload ||
    typeof payload !== "object" ||
    payload.schemaVersion !== 1 ||
    !Array.isArray(payload.samples)
  ) {
    return {
      error: "invalid_syncfit_v1_payload",
      recordsByDay: new Map(),
      ignored: 0,
      rejected: 1,
      warnings,
    };
  }

  const recordsByDay = new Map();
  const ensureDay = (localDate) => {
    let bucket = recordsByDay.get(localDate);
    if (!bucket) {
      bucket = { metrics: [], workouts: [], sleepSegments: [], coverageHints: [] };
      recordsByDay.set(localDate, bucket);
    }
    return bucket;
  };

  for (const s of payload.samples) {
    if (!s || typeof s !== "object") {
      rejected++;
      continue;
    }

    const metricName = String(s.metric || "").trim().toLowerCase();
    if (!metricName) {
      rejected++;
      warnings.push("sample_missing_metric");
      continue;
    }

    // Explicitly block sensitive categories (ECG, routes, clinical, raw non-workout HR, etc.)
    if (
      metricName === "heart_rate" ||
      metricName === "state_of_mind" ||
      metricName === "audiogram" ||
      BLOCKED_CATEGORY_PATTERNS.some((re) => re.test(metricName))
    ) {
      rejected++;
      warnings.push(`blocked_category:${metricName}`);
      continue;
    }

    const startTs = parseHealthTimestamp(s.start);
    const endTs = s.end ? parseHealthTimestamp(s.end) : null;
    if (!startTs) {
      rejected++;
      warnings.push(`invalid_timestamp:${metricName}`);
      continue;
    }

    const source = sanitizeSource(s.source || "Apple Health");
    const vendorId = typeof s.id === "string" && s.id.trim() ? s.id.trim().slice(0, 120) : null;

    // 1. Native SyncFit Workout sample (`metric: "workout"`, `value`: duration in seconds, `details`: { activityType, totalDistance, totalEnergy, route, heartRateData })
    if (metricName === "workout") {
      const details = s.details && typeof s.details === "object" ? s.details : {};
      if (details.route || details.locations) {
        warnings.push("workout_route_stripped");
      }

      const rawDur = Number(s.value);
      let durationMin = null;
      if (Number.isFinite(rawDur) && rawDur > 0) {
        const u = String(s.unit || "s").trim().toLowerCase();
        durationMin = u === "min" || u === "minutes" ? roundNum(rawDur, 1) : roundNum(rawDur / 60, 1);
      } else if (endTs && endTs.utcMs > startTs.utcMs) {
        durationMin = roundNum((endTs.utcMs - startTs.utcMs) / 60000, 1);
      }
      if (durationMin !== null && (durationMin <= 0 || durationMin > 1440)) {
        rejected++;
        warnings.push("workout_implausible_duration");
        continue;
      }

      let activityType = "other";
      let vendorName = "Workout";
      if (typeof details.activityType === "number" && HK_WORKOUT_ACTIVITY_MAP.has(details.activityType)) {
        const mapped = HK_WORKOUT_ACTIVITY_MAP.get(details.activityType);
        activityType = mapped.activityType;
        vendorName = mapped.vendorName;
      } else if (typeof details.activityType === "string" && details.activityType.trim()) {
        vendorName = details.activityType.trim().slice(0, 80);
        activityType = mapWorkoutActivity(vendorName);
      } else if (typeof details.activityName === "string" && details.activityName.trim()) {
        vendorName = details.activityName.trim().slice(0, 80);
        activityType = mapWorkoutActivity(vendorName);
      }

      let distanceKm = null;
      const rawDist = details.totalDistance?.qty ?? details.totalDistance;
      if (Number.isFinite(Number(rawDist)) && Number(rawDist) > 0) {
        const du = String(details.totalDistance?.units || details.distanceUnit || "km").toLowerCase();
        distanceKm = du === "m" || du === "meters" ? roundNum(Number(rawDist) / 1000, 3) : roundNum(Number(rawDist), 3);
      }

      let activeEnergyKcal = null;
      const rawEnergy = details.totalEnergy?.qty ?? details.totalEnergy;
      if (Number.isFinite(Number(rawEnergy)) && Number(rawEnergy) > 0) {
        const eu = String(details.totalEnergy?.units || "kcal").toLowerCase();
        activeEnergyKcal = eu === "kj" ? roundNum(Number(rawEnergy) / 4.184, 0) : roundNum(Number(rawEnergy), 0);
      }

      // Summarize workout HR only — never store raw beat-to-beat array
      let avgHr = null;
      let maxHr = null;
      let hrSource = null;
      if (Array.isArray(details.heartRateData) && details.heartRateData.length > 0) {
        const vals = details.heartRateData
          .map((p) => Number(typeof p === "number" ? p : p?.value ?? p?.qty ?? p?.avg))
          .filter((v) => Number.isFinite(v) && v >= 30 && v <= 230);
        if (vals.length > 0) {
          avgHr = roundNum(vals.reduce((a, b) => a + b, 0) / vals.length, 1);
          maxHr = roundNum(Math.max(...vals), 1);
          hrSource = "aggregated_from_syncfit_workout_hr";
        }
      }

      const localDate = toLocalDate(startTs.utcMs, timeZone);
      const id =
        vendorId ||
        computeDeterministicFingerprint([
          "workout",
          activityType,
          vendorName,
          startTs.utcIso,
          endTs?.utcIso || durationMin,
          source,
        ]);

      ensureDay(localDate).workouts.push({
        id,
        idSource: vendorId ? "vendor" : "fingerprint",
        activityType,
        vendorName,
        start: startTs.original,
        startUtc: startTs.utcIso,
        offset: startTs.offset,
        end: endTs ? endTs.original : null,
        endUtc: endTs ? endTs.utcIso : null,
        durationMin,
        distanceKm,
        avgHr,
        maxHr,
        hrSource,
        activeEnergyKcal,
        activeEnergyIsEstimate: activeEnergyKcal !== null,
        vendorEffort: null,
        source,
        sourcePriority: getSourcePriority(source),
        vendorVersion,
      });
      continue;
    }

    // 2. Native SyncFit Sleep Analysis (`metric: "sleep_analysis"`, `value`: 0..5 enum, duration = end - start)
    if (metricName === "sleep_analysis") {
      if (!endTs || endTs.utcMs <= startTs.utcMs) {
        rejected++;
        warnings.push("sleep_invalid_segment_interval");
        continue;
      }
      const stageEnum = Number(s.value);
      const stage = SYNCFIT_SLEEP_STAGE_MAP.get(stageEnum);
      if (!stage) {
        ignored++;
        continue;
      }
      if (stage === "inBed" || stage === "awake") {
        ignored++;
        continue;
      }
      const wakeLocalDate = toLocalDate(endTs.utcMs, timeZone);
      ensureDay(wakeLocalDate).sleepSegments.push({
        startMs: startTs.utcMs,
        endMs: endTs.utcMs,
        startOriginal: startTs.original,
        endOriginal: endTs.original,
        stage,
        source,
        priority: getSourcePriority(source),
      });
      continue;
    }

    // 2b. Native SyncFit Activity Summary / Activity Rings (`activity_summary` / `activity_rings`)
    if (
      metricName === "activity_summary" ||
      metricName === "activity_rings" ||
      metricName === "apple_activity_summary"
    ) {
      const details = s.details && typeof s.details === "object" ? s.details : {};
      const localDate = toLocalDate(startTs.utcMs, timeZone);
      const pushRingMetric = (type, rawVal, unit) => {
        if (rawVal == null || !Number.isFinite(Number(rawVal))) return;
        const norm = normalizeMetricUnit(type, rawVal, unit);
        if (norm.error) return;
        ensureDay(localDate).metrics.push({
          id: computeDeterministicFingerprint(["bucket", type, source, "daily", localDate, "rings"]),
          idSource: "bucket",
          type,
          value: norm.value,
          unit: norm.unit,
          start: startTs.original,
          startUtc: startTs.utcIso,
          offset: startTs.offset,
          end: endTs ? endTs.original : startTs.original,
          endUtc: endTs ? endTs.utcIso : startTs.utcIso,
          source,
          sourcePriority: getSourcePriority(source),
          aggregation: "daily",
          valueSemantic: "daily_snapshot",
          vendorVersion,
        });
      };
      pushRingMetric("active_energy_kcal", details.activeEnergyBurned ?? details.activeEnergy, "kcal");
      pushRingMetric("exercise_time_min", details.appleExerciseTime ?? details.exerciseTime, "min");
      pushRingMetric("stand_hours", details.appleStandHours ?? details.standHours, "count");
      continue;
    }

    // 3. Standard allowlisted numeric metrics
    const canonicalType = VENDOR_METRIC_MAP.get(metricName);
    if (!canonicalType || !ALLOWED_METRIC_TYPES.has(canonicalType)) {
      ignored++;
      warnings.push(`ignored_metric:${metricName}`);
      continue;
    }

    const norm = normalizeMetricUnit(canonicalType, s.value, s.unit);
    if (norm.error) {
      rejected++;
      warnings.push(`${canonicalType}:${norm.error}`);
      continue;
    }

    const rawAgg = String(s.aggregation || "raw").toLowerCase();
    const aggregation =
      rawAgg === "day" || rawAgg === "daily"
        ? "daily"
        : rawAgg === "hour" || rawAgg === "hourly"
          ? "hourly"
          : "raw";
    const localDate = toLocalDate(startTs.utcMs, timeZone);

    // Pre-aggregate high-frequency raw cumulative ticks (e.g. 1-min Apple Watch energy/steps)
    // into deterministic hourly buckets per (localDate, type, source) to keep .md containers compact.
    const isRawCumulative =
      aggregation === "raw" &&
      (canonicalType === "steps" ||
        canonicalType === "active_energy_kcal" ||
        canonicalType === "exercise_time_min" ||
        canonicalType === "move_time_min" ||
        canonicalType === "stand_time_min" ||
        canonicalType === "stand_hours");

    if (isRawCumulative) {
      const day = ensureDay(localDate);
      if (!day.hourlyBuckets) day.hourlyBuckets = new Map();
      const hourKey = startTs.utcIso.slice(0, 13); // YYYY-MM-DDTHH
      const bucketKey = `${canonicalType}|${source}|${hourKey}`;
      let b = day.hourlyBuckets.get(bucketKey);
      if (!b) {
        b = {
          id: computeDeterministicFingerprint([
            "bucket",
            canonicalType,
            source,
            "hourly",
            localDate,
            hourKey,
          ]),
          idSource: "bucket",
          type: canonicalType,
          value: 0,
          unit: norm.unit,
          start: startTs.original,
          startUtc: startTs.utcIso,
          offset: startTs.offset,
          end: endTs ? endTs.original : startTs.original,
          endUtc: endTs ? endTs.utcIso : startTs.utcIso,
          source,
          sourcePriority: getSourcePriority(source),
          aggregation: "hourly",
          valueSemantic: "hourly_sum_from_raw",
          quality: "valid",
          vendorVersion,
        };
        day.hourlyBuckets.set(bucketKey, b);
      }
      b.value =
        canonicalType === "steps" || canonicalType === "stand_hours"
          ? Math.round(b.value + norm.value)
          : roundNum(b.value + norm.value, 2);
      if (startTs.utcIso < b.startUtc) {
        b.start = startTs.original;
        b.startUtc = startTs.utcIso;
      }
      const candEndUtc = endTs ? endTs.utcIso : startTs.utcIso;
      if (candEndUtc > b.endUtc) {
        b.end = endTs ? endTs.original : startTs.original;
        b.endUtc = candEndUtc;
      }
      continue;
    }

    const id =
      vendorId ||
      (aggregation === "raw"
        ? computeDeterministicFingerprint([
            canonicalType,
            source,
            startTs.utcIso,
            endTs?.utcIso || null,
            norm.value,
            norm.unit,
          ])
        : computeDeterministicFingerprint([
            "bucket",
            canonicalType,
            source,
            aggregation,
            localDate,
            aggregation === "hourly" ? startTs.utcIso.slice(0, 13) : localDate,
          ]));

    ensureDay(localDate).metrics.push({
      id,
      idSource: vendorId ? "vendor" : aggregation === "raw" ? "fingerprint" : "bucket",
      type: canonicalType,
      value: norm.value,
      unit: norm.unit,
      start: startTs.original,
      startUtc: startTs.utcIso,
      offset: startTs.offset,
      end: endTs ? endTs.original : null,
      endUtc: endTs ? endTs.utcIso : null,
      source,
      sourcePriority: getSourcePriority(source),
      aggregation,
      valueSemantic: "measured",
      quality: "valid",
      vendorVersion,
    });
  }

  // Finalize hourly cumulative buckets and raw sleep segments per wake-date
  for (const [localDate, day] of recordsByDay.entries()) {
    if (day.hourlyBuckets && day.hourlyBuckets.size > 0) {
      for (const b of day.hourlyBuckets.values()) {
        day.metrics.push(b);
      }
      delete day.hourlyBuckets;
    }
    if (day.sleepSegments.length > 0) {
      const merged = computeMergedSleepMinutes(day.sleepSegments);
      const sources = Array.from(new Set(day.sleepSegments.map((s) => s.source))).sort();
      const earliest = Math.min(...day.sleepSegments.map((s) => s.startMs));
      const latest = Math.max(...day.sleepSegments.map((s) => s.endMs));
      day.metrics.push({
        id: computeDeterministicFingerprint(["sleep_night", localDate, "merged_segments"]),
        idSource: "bucket",
        type: "sleep",
        value: merged.totalSleepMin,
        unit: "min",
        start: new Date(earliest).toISOString(),
        startUtc: new Date(earliest).toISOString(),
        offset: null,
        end: new Date(latest).toISOString(),
        endUtc: new Date(latest).toISOString(),
        source: sources[0] || "Apple Health",
        sourcePriority: Math.max(...day.sleepSegments.map((s) => s.priority)),
        aggregation: "daily",
        valueSemantic: "merged_raw_segments",
        stages: merged.stages,
        segments: day.sleepSegments.map((s) => ({
          start: s.startOriginal,
          end: s.endOriginal,
          startUtc: new Date(s.startMs).toISOString(),
          endUtc: new Date(s.endMs).toISOString(),
          stage: s.stage,
          source: s.source,
          priority: s.priority,
        })),
        quality: "valid",
        vendorVersion,
      });
    }
    delete day.sleepSegments;
  }

  return {
    recordsByDay,
    ignored,
    rejected,
    warnings: Array.from(new Set(warnings)),
  };
}

/**
 * Unified adapter dispatcher: detects SyncFit JSON v1 (`{ schemaVersion: 1, samples: [...] }`)
 * or Health Auto Export JSON v2 (`{ data: { metrics?, workouts? } }`).
 */
export function normalizeHealthPayload(payload, opts = {}) {
  const hint = String(opts.adapterVersion || "").toLowerCase();
  if (
    hint.includes("syncfit") ||
    (payload && typeof payload === "object" && payload.schemaVersion === 1 && Array.isArray(payload.samples))
  ) {
    return normalizeSyncFitV1(payload, opts);
  }
  if (payload && typeof payload === "object" && payload.data && typeof payload.data === "object") {
    return normalizeHealthAutoExportV2(payload, opts);
  }
  return {
    error: "unsupported_payload_format",
    recordsByDay: new Map(),
    ignored: 0,
    rejected: 1,
    warnings: ["expected_syncfit_v1_or_health_auto_export_v2"],
  };
}
