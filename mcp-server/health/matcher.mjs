/**
 * brain² Health – Dry-Run Workout Matcher (READ-ONLY on `@me/_wkt/`)
 * Scans existing FIT workout notes under `@me/_wkt/` without modifying them,
 * and computes transparent, conservative match statuses (`linked`, `match_proposed`,
 * `ambiguous`, `unmatched`, `planned`, `user_reported`).
 *
 * Rules (Section 6.1):
 * - Never checks off exercises or claims a plan was completed based solely on Watch data.
 * - Never guesses when multiple plausible notes or multiple workouts exist on the same day.
 * - One Apple Health workout ID is never assigned to multiple independent FIT sessions.
 */

import fs from "node:fs";
import path from "node:path";

export const DEFAULT_FIT_WORKOUTS_DIR = "@me/_wkt";

function walkFitMarkdownFiles(dir, baseVault, out = []) {
  if (!fs.existsSync(dir)) return out;
  let entries;
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return out;
  }
  for (const entry of entries) {
    if (entry.name.startsWith(".")) continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      walkFitMarkdownFiles(full, baseVault, out);
    } else if (entry.isFile() && entry.name.toLowerCase().endsWith(".md")) {
      out.push({
        full,
        rel: path.relative(baseVault, full).replace(/\\/g, "/"),
        name: entry.name,
      });
    }
  }
  return out;
}

/**
 * Infers planned activity category from a FIT note filename/title/tags.
 */
export function inferPlannedActivityType(titleAndTags) {
  const s = String(titleAndTags || "").toLowerCase();
  if (/\b(kraft|strength|oberkörper|unterkörper|push|pull|legs|bein|ganzkörper|hypertroph|hantel|gym)\b/i.test(s)) {
    return "strength";
  }
  if (/\b(lauf|run|jog|tempo|intervall.*lauf|zone\s*2.*lauf)\b/i.test(s)) {
    return "running";
  }
  if (/\b(rad|bike|cycl|ergometer|spinning|zwift)\b/i.test(s)) {
    return "cycling";
  }
  if (/\b(mobility|yoga|stretch|dehn|core|pilates|regen|beweglichkeit)\b/i.test(s)) {
    return "mobility";
  }
  if (/\b(hiit|metcon|zirkel|tabata|circuit|conditioning)\b/i.test(s)) {
    return "hiit";
  }
  if (/\b(walk|spazier|wander|hike|gehen)\b/i.test(s)) {
    return "walking";
  }
  if (/\b(schwimm|swim)\b/i.test(s)) {
    return "swimming";
  }
  if (/\b(ruder|row)\b/i.test(s)) {
    return "rowing";
  }
  return "other";
}

/**
 * Parses a FIT workout Markdown note (read-only) to extract date, session_id,
 * inferred activity type, and checklist counts.
 */
export function parseFitWorkoutNote(relPath, rawMarkdown) {
  const baseName = path.basename(relPath, ".md");
  const dateMatch =
    baseName.match(/^(\d{4}-\d{2}-\d{2})\b/) ||
    rawMarkdown.match(/(?:^|\n)(?:datum|date)\s*:\s*(\d{4}-\d{2}-\d{2})\b/i);
  const localDate = dateMatch ? dateMatch[1] : null;

  const sessionMatch = rawMarkdown.match(/\bsession_id\s*:\s*([a-zA-Z0-9._-]+)\b/i);
  const sessionId = sessionMatch ? sessionMatch[1] : `note:${relPath}`;

  // Exclude any embedded health block from checklist analysis
  const cleanBody = rawMarkdown.replace(
    /<!--\s*brain2-health:start\s*-->[\s\S]*?<!--\s*brain2-health:end\s*-->/gi,
    ""
  );
  const lines = cleanBody.split(/\r?\n/);
  let openTasks = 0;
  let doneTasks = 0;
  for (const l of lines) {
    if (/^\s*-\s*\[\s\]\s+/.test(l)) openTasks++;
    else if (/^\s*-\s*\[[xX]\]\s+/.test(l)) doneTasks++;
  }

  const tagsLine = lines.slice(0, 6).join(" ");
  const plannedActivityType = inferPlannedActivityType(`${baseName} ${tagsLine}`);
  const hasHealthBlock = /<!--\s*brain2-health:start\s*-->/i.test(rawMarkdown);

  return {
    notePath: relPath,
    title: baseName,
    localDate,
    sessionId,
    plannedActivityType,
    openTasks,
    doneTasks,
    hasUserCheckedItems: doneTasks > 0,
    hasHealthBlock,
  };
}

/**
 * Scans `@me/_wkt/` (read-only) for FIT workout notes within `[dateFrom, dateTo]`.
 */
export function scanFitWorkoutNotes(vaultPath, dateFrom, dateTo, fitDir = DEFAULT_FIT_WORKOUTS_DIR) {
  const fullDir = path.resolve(vaultPath, fitDir);
  const files = walkFitMarkdownFiles(fullDir, path.resolve(vaultPath));
  const notes = [];
  for (const f of files) {
    try {
      const raw = fs.readFileSync(f.full, "utf8");
      const parsed = parseFitWorkoutNote(f.rel, raw);
      if (!parsed.localDate) continue;
      if (dateFrom && parsed.localDate < dateFrom) continue;
      if (dateTo && parsed.localDate > dateTo) continue;
      notes.push(parsed);
    } catch {
      // skip unreadable file
    }
  }
  return notes.sort((a, b) => `${a.localDate}|${a.notePath}`.localeCompare(`${b.localDate}|${b.notePath}`));
}

/**
 * Computes conservative Dry-Run workout match proposals between SQLite Health workouts
 * and existing `@me/_wkt/` FIT workout notes within `[dateFrom, dateTo]`.
 */
export function evaluateWorkoutMatches(cache, vaultPath, dateFrom, dateTo, opts = {}) {
  const fitDir = opts.fitDir || DEFAULT_FIT_WORKOUTS_DIR;
  const maxCandidates = opts.maxCandidates || 5;

  const healthWorkouts = cache.db
    .prepare(
      `SELECT id, local_date, activity_type, vendor_name, start_orig, start_utc,
              end_orig, end_utc, duration_min, distance_km, avg_hr, max_hr,
              hr_source, active_energy_kcal, vendor_effort, source
       FROM workouts
       WHERE local_date >= ? AND local_date <= ?
       ORDER BY start_utc ASC`
    )
    .all(dateFrom, dateTo);

  const existingLinks = cache.db
    .prepare(
      `SELECT local_date, session_id, note_path, health_workout_id, status, payload_json
       FROM workout_links
       WHERE local_date >= ? AND local_date <= ?`
    )
    .all(dateFrom, dateTo);

  const linkByWorkoutId = new Map();
  const linkBySessionId = new Map();
  for (const l of existingLinks) {
    if (l.health_workout_id) linkByWorkoutId.set(l.health_workout_id, l);
    if (l.session_id) linkBySessionId.set(l.session_id, l);
  }

  const fitNotes = scanFitWorkoutNotes(vaultPath, dateFrom, dateTo, fitDir);
  const notesByDate = new Map();
  for (const n of fitNotes) {
    let arr = notesByDate.get(n.localDate);
    if (!arr) {
      arr = [];
      notesByDate.set(n.localDate, arr);
    }
    arr.push(n);
  }

  // Group unlinked health workouts by date to detect multi-workout ambiguity on the same day
  const workoutsByDate = new Map();
  for (const w of healthWorkouts) {
    let arr = workoutsByDate.get(w.local_date);
    if (!arr) {
      arr = [];
      workoutsByDate.set(w.local_date, arr);
    }
    arr.push(w);
  }

  const matchedNotePaths = new Set();
  const workoutMatches = [];

  for (const w of healthWorkouts) {
    const existing = linkByWorkoutId.get(w.id);
    if (existing && existing.status === "linked") {
      if (existing.note_path) matchedNotePaths.add(existing.note_path);
      workoutMatches.push({
        healthWorkoutId: w.id,
        localDate: w.local_date,
        activityType: w.activity_type,
        vendorName: w.vendor_name,
        durationMin: w.duration_min,
        avgHr: w.avg_hr,
        maxHr: w.max_hr,
        source: w.source,
        matchStatus: "linked",
        sessionId: existing.session_id,
        notePath: existing.note_path,
        evidence: ["confirmed_manual_or_persisted_link"],
        candidates: [],
      });
      continue;
    }

    const sameDayNotes = (notesByDate.get(w.local_date) || []).filter(
      (n) => !linkBySessionId.get(n.sessionId)?.health_workout_id
    );
    const sameDayWorkouts = (workoutsByDate.get(w.local_date) || []).filter(
      (ow) => !linkByWorkoutId.get(ow.id)
    );

    if (sameDayNotes.length === 0) {
      workoutMatches.push({
        healthWorkoutId: w.id,
        localDate: w.local_date,
        activityType: w.activity_type,
        vendorName: w.vendor_name,
        durationMin: w.duration_min,
        avgHr: w.avg_hr,
        maxHr: w.max_hr,
        source: w.source,
        matchStatus: "unmatched",
        sessionId: null,
        notePath: null,
        evidence: ["no_fit_note_on_local_date"],
        candidates: [],
      });
      continue;
    }

    // Score compatible candidates on the same local date
    const compatible = sameDayNotes.filter(
      (n) =>
        n.plannedActivityType === w.activity_type ||
        n.plannedActivityType === "other" ||
        w.activity_type === "other"
    );
    const pool = compatible.length > 0 ? compatible : sameDayNotes;

    const competingWorkouts = sameDayWorkouts.filter(
      (ow) => ow.id !== w.id && (ow.activity_type === w.activity_type || pool.length === 1)
    );

    if (pool.length === 1 && competingWorkouts.length === 0) {
      const candidate = pool[0];
      const exactCat = candidate.plannedActivityType === w.activity_type && w.activity_type !== "other";
      matchedNotePaths.add(candidate.notePath);
      workoutMatches.push({
        healthWorkoutId: w.id,
        localDate: w.local_date,
        activityType: w.activity_type,
        vendorName: w.vendor_name,
        durationMin: w.duration_min,
        avgHr: w.avg_hr,
        maxHr: w.max_hr,
        source: w.source,
        matchStatus: "match_proposed",
        sessionId: candidate.sessionId,
        notePath: candidate.notePath,
        userConfirmed: false,
        evidence: [
          "same_local_date",
          exactCat ? `activity_category_match:${w.activity_type}` : "single_note_on_local_date",
          "dry_run_awaiting_user_confirmation",
        ],
        candidates: [
          {
            sessionId: candidate.sessionId,
            notePath: candidate.notePath,
            title: candidate.title,
            plannedActivityType: candidate.plannedActivityType,
          },
        ],
      });
    } else {
      workoutMatches.push({
        healthWorkoutId: w.id,
        localDate: w.local_date,
        activityType: w.activity_type,
        vendorName: w.vendor_name,
        durationMin: w.duration_min,
        avgHr: w.avg_hr,
        maxHr: w.max_hr,
        source: w.source,
        matchStatus: "ambiguous",
        sessionId: null,
        notePath: null,
        userConfirmed: false,
        evidence: [
          pool.length > 1
            ? `multiple_fit_notes_same_day:${pool.length}`
            : `multiple_workouts_same_day:${sameDayWorkouts.length}`,
        ],
        candidates: pool.slice(0, maxCandidates).map((c) => ({
          sessionId: c.sessionId,
          notePath: c.notePath,
          title: c.title,
          plannedActivityType: c.plannedActivityType,
        })),
      });
    }
  }

  // Also summarize FIT notes without a linked/proposed Health workout
  const unmatchedFitNotes = fitNotes
    .filter((n) => !matchedNotePaths.has(n.notePath))
    .map((n) => {
      const link = linkBySessionId.get(n.sessionId);
      return {
        sessionId: n.sessionId,
        notePath: n.notePath,
        localDate: n.localDate,
        title: n.title,
        plannedActivityType: n.plannedActivityType,
        status: link?.status || (n.hasUserCheckedItems ? "user_reported" : "planned"),
        openTasks: n.openTasks,
        doneTasks: n.doneTasks,
      };
    });

  return {
    dateFrom,
    dateTo,
    workoutMatches,
    unmatchedFitNotes,
    counts: {
      linked: workoutMatches.filter((m) => m.matchStatus === "linked").length,
      matchProposed: workoutMatches.filter((m) => m.matchStatus === "match_proposed").length,
      ambiguous: workoutMatches.filter((m) => m.matchStatus === "ambiguous").length,
      unmatched: workoutMatches.filter((m) => m.matchStatus === "unmatched").length,
    },
  };
}
