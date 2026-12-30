/**
 * brain² Health – Deterministic Analytics Engine (Zero LLM Calls)
 * Computes daily/weekly/monthly summaries, 7d/28d medians & rolling averages,
 * preceding-window personal baselines (excluding target day), source-priority
 * deduplication, and explicit data-coverage / insufficient-data flags.
 */

import { DEFAULT_TIMEZONE, roundNum } from "./schema.mjs";

export const MIN_VALID_DAYS_7D = 3;
export const MIN_VALID_DAYS_28D = 14;

/**
 * Date arithmetic on YYYY-MM-DD strings (pure UTC calendar math, DST-safe).
 */
export function shiftDateStr(dateStr, deltaDays) {
  const [y, m, d] = dateStr.split("-").map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d + deltaDays));
  return dt.toISOString().slice(0, 10);
}

export function enumerateDates(dateFrom, dateTo) {
  const out = [];
  let cur = dateFrom;
  let guard = 0;
  while (cur <= dateTo && guard < 400) {
    out.push(cur);
    cur = shiftDateStr(cur, 1);
    guard++;
  }
  return out;
}

/**
 * Returns ISO week string `YYYY-Www` and Monday..Sunday bounds for a YYYY-MM-DD date.
 */
export function getIsoWeekInfo(dateStr) {
  const [y, m, d] = dateStr.split("-").map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d));
  const dayNum = dt.getUTCDay() || 7; // Mon=1..Sun=7
  const monday = new Date(Date.UTC(y, m - 1, d - (dayNum - 1)));
  const sunday = new Date(Date.UTC(y, m - 1, d + (7 - dayNum)));

  // ISO week year is the year of the Thursday in this week
  const thursday = new Date(Date.UTC(y, m - 1, d + (4 - dayNum)));
  const isoYear = thursday.getUTCFullYear();
  const jan1 = new Date(Date.UTC(isoYear, 0, 1));
  const weekNo = Math.ceil(((thursday - jan1) / 86400000 + 1) / 7);

  return {
    isoWeek: `${isoYear}-W${String(weekNo).padStart(2, "0")}`,
    weekStart: monday.toISOString().slice(0, 10),
    weekEnd: sunday.toISOString().slice(0, 10),
  };
}

export function todayInTimezone(timeZone = DEFAULT_TIMEZONE) {
  return new Intl.DateTimeFormat("en-CA", {
    timeZone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(new Date());
}

export function computeMedian(values) {
  if (!values || values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  const res = sorted.length % 2 === 1 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
  return roundNum(res, 2);
}

export function computeMean(values) {
  if (!values || values.length === 0) return null;
  const sum = values.reduce((a, b) => a + b, 0);
  return roundNum(sum / values.length, 2);
}

/**
 * Selects the canonical daily value for a metric type from all rows on a single local_date.
 * - `steps`: highest-priority source (never sums Watch + iPhone together!).
 * - `weight` / `body_fat`: latest measured (non-average) reading by `start_utc` + source priority.
 * - `sleep`: merged_raw_segments preferred over vendor_daily_aggregate; highest priority source.
 * - `resting_heart_rate` / `hrv_sdnn` / `hrv_rmssd`: median of highest-priority source readings on that day.
 */
export function selectDailyMetricValue(type, rows) {
  if (!rows || rows.length === 0) return null;

  const sources = Array.from(new Set(rows.map((r) => r.source))).sort();
  const maxPriority = Math.max(...rows.map((r) => Number(r.source_priority || 0)));
  const topRows = rows.filter((r) => Number(r.source_priority || 0) === maxPriority);

  const isCumulative =
    type === "steps" ||
    type === "active_energy_kcal" ||
    type === "exercise_time_min" ||
    type === "move_time_min" ||
    type === "stand_time_min" ||
    type === "stand_hours";

  if (isCumulative) {
    const unit = topRows[0].unit || defaultUnitForType(type);
    const fmt = (v) => (type === "steps" || type === "stand_hours" ? Math.round(v) : roundNum(v, 1));
    // Prefer daily aggregate snapshot over raw sum if present for top source
    const dailyRows = topRows.filter((r) => r.aggregation === "daily");
    if (dailyRows.length > 0) {
      const latest = [...dailyRows].sort((a, b) => b.start_utc.localeCompare(a.start_utc))[0];
      return {
        value: fmt(latest.value),
        unit,
        source: latest.source,
        allSources: sources,
        multiSourceDetected: sources.length > 1,
        semantic: "daily_snapshot_highest_priority_source",
      };
    }
    // Otherwise sum hourly/raw ONLY within the single highest-priority source
    const primarySource = topRows[0].source;
    const sameSource = topRows.filter((r) => r.source === primarySource);
    const total = sameSource.reduce((acc, r) => acc + Number(r.value || 0), 0);
    return {
      value: fmt(total),
      unit,
      source: primarySource,
      allSources: sources,
      multiSourceDetected: sources.length > 1,
      semantic: "sum_single_priority_source",
    };
  }

  if (type === "weight" || type === "body_fat") {
    // Prefer measured readings over vendor_average; pick latest timestamp
    const measured = topRows.filter((r) => r.value_semantic !== "vendor_average");
    const pool = measured.length > 0 ? measured : topRows;
    const latest = [...pool].sort((a, b) => b.start_utc.localeCompare(a.start_utc))[0];
    return {
      value: roundNum(Number(latest.value), 2),
      unit: latest.unit,
      source: latest.source,
      timestamp: latest.start_orig,
      allSources: sources,
      multiSourceDetected: sources.length > 1,
      semantic:
        latest.value_semantic === "vendor_average"
          ? "vendor_average_only"
          : type === "body_fat"
            ? "latest_bia_estimate"
            : "latest_measured",
    };
  }

  if (type === "sleep") {
    const mergedRaw = rows.filter((r) => r.value_semantic === "merged_raw_segments");
    const pool = mergedRaw.length > 0 ? mergedRaw : topRows;
    const best = [...pool].sort((a, b) => (b.source_priority || 0) - (a.source_priority || 0))[0];
    let stages = null;
    try {
      stages = best.stages_json ? JSON.parse(best.stages_json) : null;
    } catch {
      stages = null;
    }
    return {
      value: roundNum(Number(best.value), 1),
      unit: "min",
      source: best.source,
      stages,
      allSources: sources,
      multiSourceDetected: sources.length > 1,
      semantic: best.value_semantic || "measured",
    };
  }

  // resting_heart_rate, hrv_sdnn, hrv_rmssd -> median of top-priority source samples
  const vals = topRows.map((r) => Number(r.value)).filter(Number.isFinite);
  if (vals.length === 0) return null;
  return {
    value: computeMedian(vals),
    unit: topRows[0].unit,
    source: topRows[0].source,
    sampleCount: vals.length,
    allSources: sources,
    multiSourceDetected: sources.length > 1,
    semantic: vals.length > 1 ? "daily_median" : "measured",
  };
}

/**
 * Queries SQLite cache for all daily canonical values of `type` within `[dateFrom, dateTo]`.
 * Returns Map<localDate, dailyRecord>.
 */
export function queryDailyMetricSeries(cache, type, dateFrom, dateTo) {
  const rows = cache.db
    .prepare(
      `SELECT id, local_date, type, value, unit, start_orig, start_utc, source,
              source_priority, aggregation, value_semantic, stages_json
       FROM metrics
       WHERE type = ? AND local_date >= ? AND local_date <= ?
       ORDER BY local_date ASC, start_utc ASC`
    )
    .all(type, dateFrom, dateTo);

  const grouped = new Map();
  for (const r of rows) {
    let arr = grouped.get(r.local_date);
    if (!arr) {
      arr = [];
      grouped.set(r.local_date, arr);
    }
    arr.push(r);
  }

  const daily = new Map();
  for (const [d, dayRows] of grouped.entries()) {
    const sel = selectDailyMetricValue(type, dayRows);
    if (sel) daily.set(d, sel);
  }
  return daily;
}

/**
 * Computes a descriptive trend block for a metric over a window ending on `endDate`.
 * Enforces minimum coverage thresholds (no interpolation, no fake 0s).
 */
export function computeWindowStat(
  cache,
  type,
  endDate,
  windowDays,
  statMethod = "mean",
  minValidDays = windowDays <= 7 ? MIN_VALID_DAYS_7D : MIN_VALID_DAYS_28D
) {
  const startDate = shiftDateStr(endDate, -(windowDays - 1));
  const series = queryDailyMetricSeries(cache, type, startDate, endDate);
  const entries = Array.from(series.entries()).sort((a, b) => a[0].localeCompare(b[0]));
  const values = entries.map(([, v]) => v.value);
  const sources = Array.from(new Set(entries.map(([, v]) => v.source))).sort();
  const unit = entries[0]?.[1]?.unit || defaultUnitForType(type);

  if (values.length < minValidDays) {
    return {
      status: "insufficient_data",
      value: null,
      unit,
      method: statMethod,
      validDays: values.length,
      windowDays,
      minRequiredDays: minValidDays,
      dateFrom: startDate,
      dateTo: endDate,
      sources,
      sourceChanged: sources.length > 1,
    };
  }

  const statValue = statMethod === "median" ? computeMedian(values) : computeMean(values);
  return {
    status: "ok",
    value: statValue,
    unit,
    method: statMethod,
    validDays: values.length,
    windowDays,
    minRequiredDays: minValidDays,
    dateFrom: startDate,
    dateTo: endDate,
    sources,
    sourceChanged: sources.length > 1,
  };
}

function defaultUnitForType(type) {
  switch (type) {
    case "weight":
      return "kg";
    case "body_fat":
      return "%";
    case "sleep":
      return "min";
    case "resting_heart_rate":
      return "bpm";
    case "hrv_sdnn":
    case "hrv_rmssd":
      return "ms";
    case "steps":
      return "count";
    case "vo2_max":
      return "mL/kg·min";
    case "workout_effort_score":
      return "score";
    case "height":
      return "cm";
    case "active_energy_kcal":
      return "kcal";
    case "exercise_time_min":
    case "move_time_min":
    case "stand_time_min":
      return "min";
    case "stand_hours":
      return "count";
    case "hr_recovery_1min":
      return "bpm";
    default:
      return "";
  }
}

/**
 * Computes personal recovery context for `targetDate` against the PRECEDING `baselineDays`
 * (strictly excluding `targetDate` itself per Section 5.2!).
 * Never outputs medical thresholds or automated training clearance.
 */
export function computeRecoveryContext(cache, targetDate, baselineDays = 28) {
  const baselineEnd = shiftDateStr(targetDate, -1);
  const baselineStart = shiftDateStr(targetDate, -baselineDays);
  const minBaselineDays = baselineDays <= 7 ? MIN_VALID_DAYS_7D : MIN_VALID_DAYS_28D;

  const evalMetric = (type, method, unit) => {
    const todaySeries = queryDailyMetricSeries(cache, type, targetDate, targetDate);
    const todayVal = todaySeries.get(targetDate) || null;
    const baseline = computeWindowStat(cache, type, baselineEnd, baselineDays, method, minBaselineDays);

    let delta = null;
    let deltaPct = null;
    let descriptiveLabel = "unzureichende Daten";

    if (todayVal && baseline.status === "ok" && baseline.value !== null && baseline.value !== 0) {
      delta = roundNum(todayVal.value - baseline.value, 2);
      deltaPct = roundNum((delta / baseline.value) * 100, 1);
      if (Math.abs(deltaPct) <= 4) descriptiveLabel = "im persönlichen Normalbereich";
      else if (deltaPct > 4) descriptiveLabel = "über persönlicher Baseline";
      else descriptiveLabel = "unter persönlicher Baseline";
    } else if (todayVal && baseline.status !== "ok") {
      descriptiveLabel = "Messwert vorhanden, Baseline noch unzureichend";
    } else if (!todayVal) {
      descriptiveLabel = "kein Messwert für diesen Tag";
    }

    return {
      type,
      unit,
      today: todayVal,
      baseline: {
        ...baseline,
        dateFrom: baselineStart,
        dateTo: baselineEnd,
      },
      delta,
      deltaPct,
      descriptiveLabel,
    };
  };

  return {
    date: targetDate,
    baselineDays,
    baselineWindow: { from: baselineStart, to: baselineEnd },
    note: "Rein beschreibender Vergleich zur individuellen Baseline – keine medizinische Bewertung oder automatische Trainingsfreigabe.",
    sleep: evalMetric("sleep", "mean", "min"),
    restingHeartRate: evalMetric("resting_heart_rate", "median", "bpm"),
    hrvSdnn: evalMetric("hrv_sdnn", "median", "ms"),
    hrvRmssd: evalMetric("hrv_rmssd", "median", "ms"),
  };
}

/**
 * Computes workouts summary (sessions & total minutes per activityType) for `[dateFrom, dateTo]`.
 */
export function queryWorkoutsSummary(cache, dateFrom, dateTo) {
  const rows = cache.db
    .prepare(
      `SELECT id, local_date, activity_type, vendor_name, start_orig, start_utc,
              end_orig, end_utc, duration_min, distance_km, avg_hr, max_hr,
              hr_source, active_energy_kcal, vendor_effort, source
       FROM workouts
       WHERE local_date >= ? AND local_date <= ?
       ORDER BY start_utc ASC`
    )
    .all(dateFrom, dateTo);

  const byActivity = {};
  let totalMinutes = 0;
  for (const w of rows) {
    const act = w.activity_type || "other";
    if (!byActivity[act]) {
      byActivity[act] = { sessions: 0, totalMinutes: 0 };
    }
    byActivity[act].sessions++;
    const mins = Number(w.duration_min || 0);
    byActivity[act].totalMinutes = roundNum(byActivity[act].totalMinutes + mins, 1);
    totalMinutes = roundNum(totalMinutes + mins, 1);
  }

  return {
    dateFrom,
    dateTo,
    totalSessions: rows.length,
    totalMinutes,
    byActivity,
    sessions: rows.map((w) => ({
      id: w.id,
      localDate: w.local_date,
      activityType: w.activity_type,
      vendorName: w.vendor_name,
      start: w.start_orig,
      end: w.end_orig,
      durationMin: w.duration_min,
      distanceKm: w.distance_km,
      avgHr: w.avg_hr,
      maxHr: w.max_hr,
      hrSource: w.hr_source,
      activeEnergyKcal: w.active_energy_kcal,
      activeEnergyIsEstimate: w.active_energy_kcal != null,
      vendorEffort: w.vendor_effort,
      source: w.source,
    })),
  };
}

/**
 * Computes a complete structured summary for `[dateFrom, dateTo]` (`day` / `week` / `month`).
 */
export function computeHealthSummary(cache, opts = {}) {
  const dateTo = opts.dateTo || todayInTimezone(opts.timeZone || DEFAULT_TIMEZONE);
  const dateFrom = opts.dateFrom || shiftDateStr(dateTo, -6);
  const granularity = opts.granularity || "week";
  const requestedMetrics =
    Array.isArray(opts.metrics) && opts.metrics.length > 0
      ? opts.metrics
      : [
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
        ];

  const totalDays = enumerateDates(dateFrom, dateTo).length;
  const metricsSummary = {};

  for (const type of requestedMetrics) {
    const series = queryDailyMetricSeries(cache, type, dateFrom, dateTo);
    const entries = Array.from(series.entries()).sort((a, b) => a[0].localeCompare(b[0]));
    const values = entries.map(([, v]) => v.value);
    const sources = Array.from(new Set(entries.map(([, v]) => v.source))).sort();
    const isPhysio = type === "resting_heart_rate" || type === "hrv_sdnn" || type === "hrv_rmssd";
    const statMethod = isPhysio ? "median" : "mean";

    const rolling7 = computeWindowStat(cache, type, dateTo, 7, statMethod, MIN_VALID_DAYS_7D);
    const rolling28 = computeWindowStat(cache, type, dateTo, 28, statMethod, MIN_VALID_DAYS_28D);
    const prev7 = computeWindowStat(
      cache,
      type,
      shiftDateStr(dateTo, -7),
      7,
      statMethod,
      MIN_VALID_DAYS_7D
    );

    let trend7dDelta = null;
    if (rolling7.status === "ok" && prev7.status === "ok") {
      trend7dDelta = roundNum(rolling7.value - prev7.value, 2);
    }

    metricsSummary[type] = {
      unit: entries[0]?.[1]?.unit || defaultUnitForType(type),
      coverage: {
        validDays: values.length,
        totalDays,
        ratio: totalDays > 0 ? roundNum(values.length / totalDays, 2) : 0,
      },
      latest: entries.length > 0 ? { date: entries[entries.length - 1][0], ...entries[entries.length - 1][1] } : null,
      periodValue:
        type === "steps"
          ? values.length > 0
            ? { total: values.reduce((a, b) => a + b, 0), dailyMean: computeMean(values) }
            : null
          : values.length > 0
            ? statMethod === "median"
              ? computeMedian(values)
              : computeMean(values)
            : null,
      rolling7d: rolling7,
      rolling28d: rolling28,
      trend7dDelta,
      sources,
      sourceChanged: sources.length > 1,
    };
  }

  const workouts = queryWorkoutsSummary(cache, dateFrom, dateTo);
  const weekInfo = getIsoWeekInfo(dateTo);

  return {
    dateFrom,
    dateTo,
    granularity,
    totalDays,
    metrics: metricsSummary,
    workouts,
    reportPaths: {
      daily: `Privat/Health/Auswertungen/${dateTo} Health.md`,
      weekly: `Privat/Health/Auswertungen/${weekInfo.isoWeek} Health-Woche.md`,
      dashboard: "Privat/Health/Dashboard.md",
    },
  };
}
