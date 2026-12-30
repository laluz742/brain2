/**
 * brain² Health – Workout Completion, Delayed Auto-Reconciliation,
 * Manual Linking/Correction & Conflict-Safe Marker-Block Projection
 *
 * Strictly preserves:
 * - Existing `@me/_wkt/` workout filenames (no duplicate files, no H1 added)
 * - Manual checklists, Ist-values, tags, user notes, and trailing Psalm/Impuls blocks
 * - Manual link overrides across subsequent imports & full SQLite cache rebuilds
 */

import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { DEFAULT_FIT_WORKOUTS_DIR, parseFitWorkoutNote } from "./matcher.mjs";
import { projectAffectedHealthReports } from "./projections.mjs";
import { DEFAULT_TIMEZONE, HEALTH_REPORTS_REL_DIR, computeDayContentHash } from "./schema.mjs";
import {
  atomicWriteFile,
  createEmptyDayDocument,
  parseDayContainer,
  resolveDayContainerPath,
  serializeDayContainer,
  withDayLock,
} from "./storage.mjs";

const HEALTH_START_MARKER = "<!-- brain2-health:start -->";
const HEALTH_END_MARKER = "<!-- brain2-health:end -->";
const HEALTH_BLOCK_RE =
  /<!--\s*brain2-health:start\s*-->[\s\S]*?<!--\s*brain2-health:end\s*-->/i;

function sha256Text(text) {
  return crypto.createHash("sha256").update(String(text || ""), "utf8").digest("hex");
}

/**
 * Validates that a workout note path is strictly inside `@me/_wkt/` and safe against traversal.
 */
export function resolveFitNotePath(vaultPath, notePath, fitDir = DEFAULT_FIT_WORKOUTS_DIR) {
  const cleanRel = String(notePath || "").replace(/\\/g, "/").replace(/^\/+/, "").trim();
  const cleanFit = String(fitDir || DEFAULT_FIT_WORKOUTS_DIR)
    .replace(/\\/g, "/")
    .replace(/^\/+|\/+$/g, "");
  if (!cleanRel || !cleanRel.toLowerCase().endsWith(".md")) {
    throw new Error("invalid_workout_note_path");
  }
  const baseVault = path.resolve(vaultPath);
  const fitRoot = path.resolve(baseVault, cleanFit);
  const fullPath = path.resolve(baseVault, cleanRel);
  if (!fullPath.startsWith(fitRoot + path.sep)) {
    throw new Error("workout_note_outside_fit_dir");
  }
  return { relPath: cleanRel, fullPath };
}

/**
 * Builds the managed `<!-- brain2-health:start --> ... <!-- brain2-health:end -->` Markdown block.
 * Never adds a redundant H1 and never alters user Ist-fields or checklists.
 */
export function renderWorkoutHealthBlock({ localDate, linkRecord, healthWorkout, syncedAt }) {
  const statusLabel =
    linkRecord.status === "linked"
      ? "bestätigt"
      : linkRecord.status === "ambiguous"
        ? "uneindeutig (Rückfrage offen)"
        : "ausstehend (warte auf Watch-Daten)";

  const durText =
    healthWorkout?.durationMin != null
      ? `${healthWorkout.durationMin} min (${healthWorkout.source || "Wearable"})`
      : "noch nicht vorhanden";

  const hrText =
    healthWorkout?.avgHr != null
      ? `${healthWorkout.avgHr}${healthWorkout.maxHr != null ? ` / ${healthWorkout.maxHr}` : ""} bpm (${healthWorkout.hrSource || healthWorkout.source || "Wearable"})`
      : "nicht vorhanden";

  const compareParts = [];
  if (linkRecord.userReported?.durationMin != null && healthWorkout?.durationMin != null) {
    compareParts.push(
      `Gemeldet ${linkRecord.userReported.durationMin} min vs. gemessen ${healthWorkout.durationMin} min`
    );
  } else if (healthWorkout?.vendorName) {
    compareParts.push(`Aktivität: ${healthWorkout.vendorName} (${healthWorkout.activityType})`);
  }
  if (linkRecord.userReported?.rpe != null) {
    compareParts.push(`Manuelle RPE: ${linkRecord.userReported.rpe}`);
  }
  if (healthWorkout?.vendorEffort != null) {
    compareParts.push(`Apple Effort: ${healthWorkout.vendorEffort}`);
  }
  const compareText = compareParts.length > 0 ? compareParts.join(" · ") : "wird nach Dateneingang ergänzt";

  const lines = [
    HEALTH_START_MARKER,
    "## Health-Auswertung (automatisch)",
    `- Datenstand: ${syncedAt || new Date().toISOString()}`,
    `- Zuordnung: ${statusLabel}`,
    `- Gemessene Dauer: ${durText}`,
    `- Ø / max. HF: ${hrText}`,
    `- Soll-Ist-Vergleich: ${compareText}`,
    `- Auswertung: [[${HEALTH_REPORTS_REL_DIR}/${localDate} Health]]`,
    HEALTH_END_MARKER,
  ];
  return lines.join("\n");
}

/**
 * Targeted, conflict-safe edit of ONLY the `<!-- brain2-health:start/end -->` block
 * in an existing `@me/_wkt/` Markdown file.
 * - Preserves checklists, tags, user notes, Ist-values, and trailing Psalm/Impuls blocks.
 * - Detects concurrent external changes via SHA-256 hash check before atomic write.
 */
export async function upsertHealthBlockInWorkoutNote(vaultPath, notePath, blockMarkdown, opts = {}) {
  const { fullPath, relPath } = resolveFitNotePath(vaultPath, notePath, opts.fitDir);
  return withDayLock(`note:${fullPath}`, async () => {
    if (!fs.existsSync(fullPath)) {
      const err = new Error("workout_note_not_found");
      err.code = "NOT_FOUND";
      throw err;
    }

    const originalRaw = fs.readFileSync(fullPath, "utf8");
    const originalHash = sha256Text(originalRaw);

    if (opts.expectedFileHash && opts.expectedFileHash !== originalHash) {
      const err = new Error("concurrent_note_modification");
      err.code = "CONCURRENT_MODIFICATION";
      throw err;
    }

    let nextContent;
    if (HEALTH_BLOCK_RE.test(originalRaw)) {
      // Replace ONLY the managed marker block; everything outside stays byte-for-byte intact
      nextContent = originalRaw.replace(HEALTH_BLOCK_RE, blockMarkdown);
    } else {
      // Insert cleanly BEFORE any trailing Psalm/Impuls section or trailing metadata footer
      const psalmMatch = originalRaw.match(
        /\r?\n(?=(?:#{1,3}\s*(?:Psalm|Impuls|Bibelvers|Segen)\b|>\s*(?:\*\*)?Psalm\b|---\r?\n\*Erstellt:))/i
      );
      if (psalmMatch && psalmMatch.index !== undefined) {
        const before = originalRaw.slice(0, psalmMatch.index).trimEnd();
        const after = originalRaw.slice(psalmMatch.index).replace(/^\r?\n/, "");
        nextContent = `${before}\n\n${blockMarkdown}\n\n${after}`;
      } else {
        const trimmed = originalRaw.trimEnd();
        nextContent = `${trimmed}\n\n${blockMarkdown}\n`;
      }
    }

    if (nextContent === originalRaw) {
      return { relPath, changed: false, fileHash: originalHash };
    }

    // Optional test hook to simulate concurrent user edit before commit
    if (typeof opts.beforeWriteHook === "function") {
      opts.beforeWriteHook(fullPath);
    }

    // Re-read hash right before atomic commit to detect concurrent user/Sync edits
    const currentRaw = fs.readFileSync(fullPath, "utf8");
    if (sha256Text(currentRaw) !== originalHash) {
      const err = new Error("concurrent_note_modification");
      err.code = "CONCURRENT_MODIFICATION";
      throw err;
    }

    atomicWriteFile(fullPath, nextContent);
    return { relPath, changed: true, fileHash: sha256Text(nextContent) };
  });
}

/**
 * Persists a single `workoutLinks` entry mutation inside the canonical day `.md` container
 * and syncs it to SQLite cache atomically.
 */
async function mutateDayWorkoutLinks(vaultPath, cache, localDate, mutatorFn, opts = {}) {
  const { fullPath, relPath } = resolveDayContainerPath(vaultPath, localDate);
  return withDayLock(fullPath, async () => {
    const existingRaw = fs.existsSync(fullPath) ? fs.readFileSync(fullPath, "utf8") : null;
    const existingDoc = existingRaw
      ? parseDayContainer(existingRaw, localDate)
      : createEmptyDayDocument(localDate, opts.timeZone || DEFAULT_TIMEZONE);

    const cloned = structuredClone(existingDoc);
    const result = mutatorFn(cloned);
    if (result?.abort) {
      return { changed: false, dayDoc: existingDoc, result };
    }

    const nextHash = computeDayContentHash(cloned);
    const changed = !existingRaw || nextHash !== existingDoc.contentHash;
    if (!changed) {
      return { changed: false, dayDoc: existingDoc, result };
    }

    cloned.revision = (existingDoc.revision || 0) + 1;
    cloned.contentHash = nextHash;
    const { markdown, canonical } = serializeDayContainer(cloned);

    const currentRaw = fs.existsSync(fullPath) ? fs.readFileSync(fullPath, "utf8") : null;
    if (currentRaw !== existingRaw) {
      const err = new Error("concurrent_day_modification");
      err.code = "CONCURRENT_MODIFICATION";
      throw err;
    }

    atomicWriteFile(fullPath, markdown);
    if (cache) {
      cache.syncDayToCache(canonical, relPath);
    }
    return { changed: true, dayDoc: canonical, result };
  });
}

/**
 * Reconciles all `userConfirmed` FIT sessions on the given `affectedDates` against
 * imported Health workouts. Called automatically after every Health ingest AND right after
 * `completeWorkoutSession`.
 *
 * Rules:
 * - Never overwrites `manualOverride: true` links.
 * - Never assigns one Health workout ID to multiple independent FIT sessions.
 * - Never guesses when multiple plausible workouts exist on the same day -> sets `ambiguous`.
 * - Updates ONLY the `<!-- brain2-health:start/end -->` block in `@me/_wkt/` when linked or updated.
 */
export async function reconcileConfirmedWorkoutsForDates(vaultPath, cache, affectedDates = [], opts = {}) {
  const uniqueDates = Array.from(new Set(affectedDates)).sort();
  const reconciled = [];
  const conflicts = [];

  for (const localDate of uniqueDates) {
    const { fullPath } = resolveDayContainerPath(vaultPath, localDate);
    if (!fs.existsSync(fullPath)) continue;

    const noteUpdates = [];

    const mutation = await mutateDayWorkoutLinks(
      vaultPath,
      cache,
      localDate,
      (dayDoc) => {
        const links = Array.isArray(dayDoc.workoutLinks) ? dayDoc.workoutLinks : [];
        const confirmedLinks = links.filter((l) => l && l.userConfirmed);
        if (confirmedLinks.length === 0) return { abort: true };

        const usedWorkoutIds = new Set(
          links
            .filter((l) => l.status === "linked" && l.healthWorkoutId)
            .map((l) => l.healthWorkoutId)
        );

        let anyLinkChange = false;
        const nowIso = new Date().toISOString();

        for (const link of confirmedLinks) {
          // Case 1: Already linked (manual or auto) -> refresh projection if workout exists
          if (link.status === "linked" && link.healthWorkoutId) {
            const w = dayDoc.workouts.find((hw) => hw.id === link.healthWorkoutId) || null;
            if (w && link.notePath) {
              noteUpdates.push({ localDate, linkRecord: structuredClone(link), healthWorkout: w, syncedAt: nowIso });
            }
            continue;
          }

          // Respect explicit manual unlink/override
          if (link.manualOverride) continue;

          // Case 2: awaiting_health_data or ambiguous -> check available unlinked Health workouts on this day
          const availableWorkouts = dayDoc.workouts.filter((w) => !usedWorkoutIds.has(w.id));
          if (availableWorkouts.length === 0) {
            if (link.status !== "awaiting_health_data") {
              link.status = "awaiting_health_data";
              link.updatedAt = nowIso;
              anyLinkChange = true;
            }
            continue;
          }

          const desiredCat = link.plannedActivityType || "other";
          const compatible = availableWorkouts.filter(
            (w) =>
              w.activityType === desiredCat || desiredCat === "other" || w.activityType === "other"
          );
          const pool = compatible.length > 0 ? compatible : availableWorkouts;

          // Also check if another confirmed unlinked session on the same day competes for the same workout
          const otherUnlinkedSessions = confirmedLinks.filter(
            (other) => other.sessionId !== link.sessionId && other.status !== "linked" && !other.manualOverride
          );

          if (pool.length === 1 && otherUnlinkedSessions.length === 0) {
            const match = pool[0];
            link.status = "linked";
            link.healthWorkoutId = match.id;
            link.matchedAt = nowIso;
            link.updatedAt = nowIso;
            link.linkRevision = (link.linkRevision || 1) + 1;
            link.matchEvidence = [
              "user_confirmed_session",
              "same_local_date",
              match.activityType === desiredCat && desiredCat !== "other"
                ? `activity_category_match:${desiredCat}`
                : "single_workout_on_local_date",
            ];
            link.candidates = [];
            usedWorkoutIds.add(match.id);
            anyLinkChange = true;

            if (link.notePath) {
              noteUpdates.push({
                localDate,
                linkRecord: structuredClone(link),
                healthWorkout: match,
                syncedAt: nowIso,
              });
            }
            reconciled.push({
              localDate,
              sessionId: link.sessionId,
              notePath: link.notePath,
              healthWorkoutId: match.id,
              status: "linked",
            });
          } else {
            const nextCands = pool.slice(0, 5).map((w) => ({
              healthWorkoutId: w.id,
              activityType: w.activityType,
              vendorName: w.vendorName,
              start: w.start,
              durationMin: w.durationMin,
            }));
            if (
              link.status !== "ambiguous" ||
              JSON.stringify(link.candidates || []) !== JSON.stringify(nextCands)
            ) {
              link.status = "ambiguous";
              link.candidates = nextCands;
              link.updatedAt = nowIso;
              link.linkRevision = (link.linkRevision || 1) + 1;
              anyLinkChange = true;
            }
            reconciled.push({
              localDate,
              sessionId: link.sessionId,
              notePath: link.notePath,
              healthWorkoutId: null,
              status: "ambiguous",
              candidates: nextCands,
            });
          }
        }

        return { abort: !anyLinkChange };
      },
      opts
    );

    // Apply targeted marker-block edits to `@me/_wkt/` files safely outside the day-container lock
    for (const upd of noteUpdates) {
      try {
        const block = renderWorkoutHealthBlock(upd);
        await upsertHealthBlockInWorkoutNote(vaultPath, upd.linkRecord.notePath, block, {
          fitDir: opts.fitDir,
          beforeWriteHook: opts.beforeNoteWriteHook,
        });
      } catch (err) {
        conflicts.push({
          localDate: upd.localDate,
          notePath: upd.linkRecord.notePath,
          error: err?.code || err?.message || "note_update_failed",
        });
      }
    }

    if (mutation.changed && cache) {
      try {
        projectAffectedHealthReports(vaultPath, cache, [localDate], {
          timeZone: opts.timeZone || DEFAULT_TIMEZONE,
        });
      } catch {
        // non-fatal
      }
    }
  }

  return { reconciled, conflicts };
}

/**
 * `brain2_health_complete_workout` (also used by Wichtel's scoped write-only endpoint!):
 * Records explicit user workout completion (`performed: true`) without overwriting existing
 * manual Ist-fields or checkboxes, persists confirmation in the canonical day container,
 * and triggers immediate or delayed reconciliation.
 *
 * Returns a sanitized response with ZERO raw health measurements (safe for Wichtel!).
 */
export async function completeWorkoutSession(vaultPath, cache, args, opts = {}) {
  if (!args || args.performed !== true) {
    return { statusCode: 422, body: { error: "explicit_performed_true_required" } };
  }

  const notePathArg = String(args.note_path || "").trim();
  if (!notePathArg) {
    return { statusCode: 422, body: { error: "note_path_required" } };
  }

  let resolved;
  try {
    resolved = resolveFitNotePath(vaultPath, notePathArg, opts.fitDir);
  } catch (err) {
    return { statusCode: 422, body: { error: err.message } };
  }

  if (!fs.existsSync(resolved.fullPath)) {
    return { statusCode: 404, body: { error: "workout_note_not_found" } };
  }

  const rawMd = fs.readFileSync(resolved.fullPath, "utf8");
  const parsedNote = parseFitWorkoutNote(resolved.relPath, rawMd);
  if (!parsedNote.localDate) {
    return { statusCode: 422, body: { error: "workout_note_missing_date" } };
  }

  const sessionId = String(args.session_id || parsedNote.sessionId).trim();
  const requestId = args.request_id ? String(args.request_id).trim().slice(0, 120) : null;
  const nowIso = new Date().toISOString();

  const userReported = {
    reportedAt: nowIso,
    type: args.reported_type ? String(args.reported_type).trim().slice(0, 80) : null,
    start: args.reported_start ? String(args.reported_start).trim().slice(0, 40) : null,
    end: args.reported_end ? String(args.reported_end).trim().slice(0, 40) : null,
    durationMin: Number.isFinite(Number(args.reported_duration_min))
      ? Number(args.reported_duration_min)
      : null,
    rpe: Number.isFinite(Number(args.reported_rpe)) ? Number(args.reported_rpe) : null,
    notes: args.reported_notes ? String(args.reported_notes).trim().slice(0, 500) : null,
  };

  let idempotentReplay = false;
  let linkRecord = null;

  await mutateDayWorkoutLinks(
    vaultPath,
    cache,
    parsedNote.localDate,
    (dayDoc) => {
      if (!Array.isArray(dayDoc.workoutLinks)) dayDoc.workoutLinks = [];
      const existing = dayDoc.workoutLinks.find(
        (l) => l.sessionId === sessionId || l.notePath === resolved.relPath
      );

      if (existing && requestId && existing.requestId === requestId) {
        idempotentReplay = true;
        linkRecord = structuredClone(existing);
        return { abort: true };
      }

      if (existing) {
        existing.userConfirmed = true;
        existing.performed = true;
        existing.notePath = resolved.relPath;
        existing.plannedActivityType = parsedNote.plannedActivityType;
        if (requestId) existing.requestId = requestId;
        existing.userReported = {
          ...(existing.userReported || {}),
          ...Object.fromEntries(Object.entries(userReported).filter(([, v]) => v !== null)),
        };
        if (existing.status === "planned" || !existing.status) {
          existing.status = "awaiting_health_data";
        }
        existing.updatedAt = nowIso;
        existing.linkRevision = (existing.linkRevision || 1) + 1;
        linkRecord = structuredClone(existing);
      } else {
        const created = {
          sessionId,
          notePath: resolved.relPath,
          localDate: parsedNote.localDate,
          plannedActivityType: parsedNote.plannedActivityType,
          userConfirmed: true,
          performed: true,
          status: "awaiting_health_data",
          healthWorkoutId: null,
          manualOverride: false,
          requestId,
          userReported,
          linkRevision: 1,
          createdAt: nowIso,
          updatedAt: nowIso,
          candidates: [],
        };
        dayDoc.workoutLinks.push(created);
        linkRecord = structuredClone(created);
      }
      return { abort: false };
    },
    opts
  );

  // Immediately attempt reconciliation in case Watch data is already present
  const rec = await reconcileConfirmedWorkoutsForDates(
    vaultPath,
    cache,
    [parsedNote.localDate],
    opts
  );

  // Reload updated link status after reconciliation
  const { fullPath: dayFullPath } = resolveDayContainerPath(vaultPath, parsedNote.localDate);
  const updatedDay = parseDayContainer(fs.readFileSync(dayFullPath, "utf8"), parsedNote.localDate);
  const finalLink =
    updatedDay.workoutLinks.find((l) => l.sessionId === sessionId) || linkRecord;

  // If still awaiting_health_data (no Watch workout yet), write/update pending health block safely
  if (finalLink.status === "awaiting_health_data") {
    const block = renderWorkoutHealthBlock({
      localDate: parsedNote.localDate,
      linkRecord: finalLink,
      healthWorkout: null,
      syncedAt: nowIso,
    });
    try {
      await upsertHealthBlockInWorkoutNote(vaultPath, resolved.relPath, block, {
        fitDir: opts.fitDir,
        beforeWriteHook: opts.beforeNoteWriteHook,
      });
    } catch {
      // non-fatal; confirmation is safely persisted in canonical container
    }
  }

  // Sanitized response: ZERO raw health measurements (safe for Wichtel & FIT alike!)
  return {
    statusCode: 200,
    body: {
      status: "ok",
      idempotentReplay,
      sessionId: finalLink.sessionId,
      notePath: finalLink.notePath,
      localDate: parsedNote.localDate,
      matchStatus: finalLink.status,
      linkedWorkoutId: finalLink.healthWorkoutId || null,
      linkRevision: finalLink.linkRevision,
      candidates: finalLink.status === "ambiguous" ? finalLink.candidates || [] : [],
      conflicts: rec.conflicts,
    },
  };
}

/**
 * `brain2_health_link_workout`:
 * Explicit manual confirmation, correction, or unlinking of a workout session with
 * optimistic concurrency (`expected_revision`). Manual decisions survive later imports & rebuilds.
 */
export async function linkWorkoutSession(vaultPath, cache, args, opts = {}) {
  const action = String(args?.action || "").trim().toLowerCase();
  const sessionId = String(args?.session_id || "").trim();
  const healthWorkoutId = args?.health_workout_id ? String(args.health_workout_id).trim() : null;
  const localDateArg = args?.local_date ? String(args.local_date).trim() : null;
  const expectedRevision =
    args?.expected_revision !== undefined ? Number(args.expected_revision) : undefined;

  if (!["confirm", "unlink", "correct"].includes(action)) {
    return { statusCode: 422, body: { error: "invalid_action_expected_confirm_unlink_correct" } };
  }
  if (!sessionId) {
    return { statusCode: 422, body: { error: "session_id_required" } };
  }
  if ((action === "confirm" || action === "correct") && !healthWorkoutId) {
    return { statusCode: 422, body: { error: "health_workout_id_required" } };
  }

  // Locate the session's localDate via SQLite cache (or explicit local_date)
  let localDate = localDateArg;
  if (!localDate && cache) {
    const row = cache.db
      .prepare("SELECT local_date FROM workout_links WHERE session_id = ?")
      .get(sessionId);
    if (row?.local_date) localDate = row.local_date;
  }
  if (!localDate) {
    return { statusCode: 404, body: { error: "session_not_found" } };
  }

  let outLink = null;
  let matchedWorkout = null;
  let conflictError = null;
  const nowIso = new Date().toISOString();

  await mutateDayWorkoutLinks(
    vaultPath,
    cache,
    localDate,
    (dayDoc) => {
      const link = (dayDoc.workoutLinks || []).find((l) => l.sessionId === sessionId);
      if (!link) {
        conflictError = { code: 404, error: "session_not_found" };
        return { abort: true };
      }

      if (expectedRevision !== undefined && link.linkRevision !== expectedRevision) {
        conflictError = {
          code: 409,
          error: "revision_conflict",
          currentRevision: link.linkRevision,
        };
        return { abort: true };
      }

      if (action === "unlink") {
        link.status = "unmatched";
        link.healthWorkoutId = null;
        link.manualOverride = true;
        link.updatedAt = nowIso;
        link.linkRevision = (link.linkRevision || 1) + 1;
        outLink = structuredClone(link);
        return { abort: false };
      }

      // confirm or correct: verify target workout exists and is not already linked to another session
      const targetWorkout = (dayDoc.workouts || []).find((w) => w.id === healthWorkoutId);
      if (!targetWorkout) {
        conflictError = { code: 404, error: "health_workout_not_found" };
        return { abort: true };
      }
      const takenByOther = (dayDoc.workoutLinks || []).find(
        (l) =>
          l.sessionId !== sessionId &&
          l.status === "linked" &&
          l.healthWorkoutId === healthWorkoutId
      );
      if (takenByOther) {
        conflictError = { code: 409, error: "health_workout_already_linked_to_another_session" };
        return { abort: true };
      }

      link.status = "linked";
      link.healthWorkoutId = healthWorkoutId;
      link.manualOverride = true;
      link.candidates = [];
      link.matchEvidence = [`manual_${action}`];
      link.updatedAt = nowIso;
      link.linkRevision = (link.linkRevision || 1) + 1;
      outLink = structuredClone(link);
      matchedWorkout = targetWorkout;
      return { abort: false };
    },
    opts
  );

  if (conflictError) {
    return { statusCode: conflictError.code, body: conflictError };
  }

  // Update the `@me/_wkt/` marker block cleanly
  if (outLink?.notePath) {
    const block = renderWorkoutHealthBlock({
      localDate,
      linkRecord: outLink,
      healthWorkout: matchedWorkout,
      syncedAt: nowIso,
    });
    try {
      await upsertHealthBlockInWorkoutNote(vaultPath, outLink.notePath, block, {
        fitDir: opts.fitDir,
        beforeWriteHook: opts.beforeNoteWriteHook,
      });
    } catch (err) {
      return {
        statusCode: 409,
        body: {
          status: "conflict",
          error: err?.code || "note_conflict",
          sessionId: outLink.sessionId,
          linkRevision: outLink.linkRevision,
        },
      };
    }
  }

  if (cache) {
    try {
      projectAffectedHealthReports(vaultPath, cache, [localDate], {
        timeZone: opts.timeZone || DEFAULT_TIMEZONE,
      });
    } catch {
      // non-fatal
    }
  }

  return {
    statusCode: 200,
    body: {
      status: "ok",
      action,
      sessionId: outLink.sessionId,
      notePath: outLink.notePath,
      localDate,
      matchStatus: outLink.status,
      healthWorkoutId: outLink.healthWorkoutId,
      manualOverride: outLink.manualOverride,
      linkRevision: outLink.linkRevision,
    },
  };
}
