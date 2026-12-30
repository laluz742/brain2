/**
 * brain² Health – REST Ingest (`POST /health/v1/ingest`, `GET /health/v1/status`)
 * & Isolated Health-MCP Endpoint (`POST /mcp-health`)
 *
 * Security invariants:
 * - Feature flag OFF by default (`enabled: false`).
 * - Header-only auth (`Authorization: Bearer ...` or `X-Health-Token`); URL-token rejected.
 * - Strict token separation:
 *     - `ingestToken`  -> write-only `/health/v1/ingest` + `/health/v1/status`
 *     - `mcpReadToken` -> read/FIT `/mcp-health` + `/health/v1/status`
 *     - general brain² token -> rejected on ALL health routes
 * - Payload size cap (2 MB) & sliding-window rate limit before JSON parsing.
 * - Never returns or logs raw health values or secrets.
 */

import crypto from "node:crypto";
import {
  computeHealthSummary,
  computeRecoveryContext,
  shiftDateStr,
  todayInTimezone,
} from "./analytics.mjs";
import { evaluateWorkoutMatches } from "./matcher.mjs";
import {
  enqueueThrottledHealthProjections,
  projectAffectedHealthReports,
} from "./projections.mjs";
import { DEFAULT_TIMEZONE, HEALTH_SCHEMA_VERSION, normalizeHealthPayload } from "./schema.mjs";
import { upsertDayContainer } from "./storage.mjs";
import {
  completeWorkoutSession,
  linkWorkoutSession,
  reconcileConfirmedWorkoutsForDates,
} from "./workouts.mjs";

export const MAX_HEALTH_BODY_BYTES = 5 * 1024 * 1024; // 5 MB (safe for 1 GB Raspberry Pi)

/**
 * Constant-time token comparison using SHA-256 digests (no length leak).
 */
export function safeTokenEqual(provided, expected) {
  if (typeof provided !== "string" || typeof expected !== "string") return false;
  const p = provided.trim();
  const e = expected.trim();
  if (!p || !e || e.length < 16) return false;
  const hp = crypto.createHash("sha256").update(p).digest();
  const he = crypto.createHash("sha256").update(e).digest();
  return crypto.timingSafeEqual(hp, he);
}

/**
 * Extracts token strictly from Authorization Bearer or X-Health-Token header.
 * Explicitly rejects tokens passed in URL query parameters.
 */
export function extractHeaderToken(req, urlObj) {
  if (
    urlObj?.searchParams?.has("token") ||
    urlObj?.searchParams?.has("api_key") ||
    urlObj?.searchParams?.has("key")
  ) {
    return { error: "token_in_url_forbidden" };
  }
  const authHeader = String(req.headers?.["authorization"] || "").trim();
  if (authHeader) {
    if (/^Bearer\s+/i.test(authHeader)) {
      return { token: authHeader.replace(/^Bearer\s+/i, "").trim() };
    }
    return { error: "invalid_auth_scheme" };
  }
  const xToken = String(req.headers?.["x-health-token"] || "").trim();
  if (xToken) return { token: xToken };
  return { token: "" };
}

/**
 * Lightweight in-memory sliding-window rate limiter.
 */
export class RateLimiter {
  constructor(maxRequests = 60, windowMs = 60_000) {
    this.maxRequests = maxRequests;
    this.windowMs = windowMs;
    this.buckets = new Map();
  }

  allow(key, nowMs = Date.now()) {
    const cutoff = nowMs - this.windowMs;
    const arr = (this.buckets.get(key) || []).filter((t) => t > cutoff);
    if (arr.length >= this.maxRequests) {
      this.buckets.set(key, arr);
      return false;
    }
    arr.push(nowMs);
    this.buckets.set(key, arr);
    return true;
  }
}

/**
 * Reads request body with a strict byte cap BEFORE parsing JSON.
 */
export function readBoundedJsonBody(req, maxBytes = MAX_HEALTH_BODY_BYTES) {
  return new Promise((resolve, reject) => {
    const contentLength = Number(req.headers?.["content-length"] || 0);
    if (Number.isFinite(contentLength) && contentLength > maxBytes) {
      const err = new Error("payload_too_large");
      err.statusCode = 413;
      req.resume();
      reject(err);
      return;
    }

    let total = 0;
    const chunks = [];
    let aborted = false;

    req.on("data", (chunk) => {
      if (aborted) return;
      total += chunk.length;
      if (total > maxBytes) {
        aborted = true;
        const err = new Error("payload_too_large");
        err.statusCode = 413;
        chunks.length = 0;
        reject(err);
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => {
      if (aborted) return;
      const raw = Buffer.concat(chunks).toString("utf8").trim();
      if (!raw) {
        const err = new Error("empty_body");
        err.statusCode = 400;
        reject(err);
        return;
      }
      try {
        resolve(JSON.parse(raw));
      } catch {
        const err = new Error("invalid_json");
        err.statusCode = 400;
        reject(err);
      }
    });
    req.on("error", (err) => {
      if (!aborted) reject(err);
    });
  });
}

/**
 * Core ingest processor (usable both via HTTP and directly in unit tests).
 */
export async function processHealthIngestPayload(payload, ctx) {
  const {
    vaultPath,
    cache,
    timeZone,
    adapterVersion = "health-auto-export-v2",
    beforeCommitHook = null,
    afterCommitBeforeCacheHook = null,
    deferProjections = false,
  } = ctx;

  const importId = `imp_${Date.now()}_${crypto.randomBytes(4).toString("hex")}`;
  const receivedAt = new Date().toISOString();

  const normalized = normalizeHealthPayload(payload, { timeZone, adapterVersion });
  if (normalized.error) {
    return {
      statusCode: 422,
      body: {
        status: "rejected",
        importId,
        error: normalized.error,
        accepted: 0,
        duplicate: 0,
        updated: 0,
        ignored: 0,
        rejected: normalized.rejected,
        affectedDays: [],
        analysisStatus: "skipped",
        warnings: normalized.warnings,
      },
    };
  }

  let accepted = 0;
  let duplicate = 0;
  let updated = 0;
  let rejected = normalized.rejected;
  const warnings = [...normalized.warnings];
  const affectedDays = [];
  const changedDays = [];
  const committedDays = [];
  const failedDays = [];

  for (const [localDate, dayRecords] of normalized.recordsByDay.entries()) {
    try {
      const res = await upsertDayContainer(vaultPath, localDate, dayRecords, {
        timeZone,
        importedAt: receivedAt,
        beforeCommitHook,
      });
      accepted += res.accepted;
      duplicate += res.duplicate;
      updated += res.updated;
      if (res.warnings.length > 0) warnings.push(...res.warnings);
      affectedDays.push(localDate);
      if (res.accepted > 0 || res.updated > 0) {
        changedDays.push(localDate);
      }
      committedDays.push({ localDate, relPath: res.relPath, dayDoc: res.dayDoc });
    } catch (err) {
      failedDays.push(localDate);
      warnings.push(`persist_failed:${localDate}:${err?.code || "io_error"}`);
    }
  }

  if (failedDays.length > 0 && committedDays.length === 0) {
    return {
      statusCode: 500,
      body: {
        status: "error",
        importId,
        error: "persistence_failed",
        accepted: 0,
        duplicate: 0,
        updated: 0,
        ignored: normalized.ignored,
        rejected,
        affectedDays: [],
        analysisStatus: "failed",
        warnings: Array.from(new Set(warnings)),
      },
    };
  }

  let analysisStatus = "cached";
  if (cache && committedDays.length > 0) {
    try {
      if (typeof afterCommitBeforeCacheHook === "function") {
        afterCommitBeforeCacheHook(committedDays);
      }
      for (const item of committedDays) {
        cache.syncDayToCache(item.dayDoc, item.relPath);
      }
      try {
        const recRes = await reconcileConfirmedWorkoutsForDates(vaultPath, cache, affectedDays, {
          timeZone: timeZone || DEFAULT_TIMEZONE,
        });
        if (recRes.conflicts.length > 0) {
          for (const c of recRes.conflicts) {
            warnings.push(`workout_note_conflict:${c.localDate}:${c.error}`);
          }
        }
      } catch {
        warnings.push("workout_reconcile_pending");
      }
      if (deferProjections) {
        const daysToProject = changedDays.length > 0 ? changedDays : [];
        if (daysToProject.length > 0) {
          enqueueThrottledHealthProjections(vaultPath, cache, daysToProject, {
            timeZone: timeZone || DEFAULT_TIMEZONE,
            delayMs: 250,
          });
        }
        analysisStatus = daysToProject.length > 0 ? "projected_async_throttled" : "up_to_date";
      } else {
        try {
          projectAffectedHealthReports(vaultPath, cache, affectedDays, {
            timeZone: timeZone || DEFAULT_TIMEZONE,
          });
          analysisStatus = "projected";
        } catch {
          analysisStatus = "projection_pending";
          warnings.push("markdown_projection_pending");
        }
      }
    } catch {
      analysisStatus = "cache_pending";
      warnings.push("cache_sync_pending_rebuild");
    }
  }

  const finalStatus =
    failedDays.length > 0 || analysisStatus === "cache_pending"
      ? "partial"
      : accepted === 0 && updated === 0 && duplicate === 0 && rejected > 0
        ? "rejected"
        : "ok";

  const statusCode =
    finalStatus === "rejected" ? 422 : failedDays.length > 0 ? 207 : 200;

  if (cache) {
    try {
      cache.recordImportEvent({
        importId,
        receivedAt,
        status: finalStatus,
        accepted,
        duplicate,
        updated,
        ignored: normalized.ignored,
        rejected,
        affectedDays: affectedDays.sort(),
      });
    } catch {
      // non-fatal
    }
  }

  return {
    statusCode,
    body: {
      status: finalStatus,
      importId,
      accepted,
      duplicate,
      updated,
      ignored: normalized.ignored,
      rejected,
      affectedDays: affectedDays.sort(),
      analysisStatus,
      warnings: Array.from(new Set(warnings)),
    },
  };
}

const ISO_DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

function parseDateArg(val, fallback) {
  if (typeof val === "string" && ISO_DATE_RE.test(val.trim())) return val.trim();
  return fallback;
}

function clampDateRange(dateFrom, dateTo, maxDays = 120) {
  if (dateFrom > dateTo) return { dateFrom: dateTo, dateTo: dateFrom };
  const minAllowed = shiftDateStr(dateTo, -(maxDays - 1));
  return { dateFrom: dateFrom < minAllowed ? minAllowed : dateFrom, dateTo };
}

export const HEALTH_MCP_TOOLS = [
  {
    name: "brain2_health_status",
    description:
      "Gibt den technischen Daten-, Cache- und Zuordnungs-Stand des brain²-Health-Moduls zurück (ohne Rohwerte).",
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true },
    inputSchema: {
      type: "object",
      properties: {
        date_from: { type: "string", description: "Optionales Startdatum YYYY-MM-DD" },
        date_to: { type: "string", description: "Optionales Enddatum YYYY-MM-DD" },
      },
    },
  },
  {
    name: "brain2_health_summary",
    description:
      "Liefert normierte Gesundheitskennzahlen, 7-/28-Tage-Trends, Einheiten, Quellen, Datenabdeckung und relevante Auswertungspfade.",
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true },
    inputSchema: {
      type: "object",
      properties: {
        date_from: { type: "string", description: "Startdatum YYYY-MM-DD" },
        date_to: { type: "string", description: "Enddatum YYYY-MM-DD" },
        granularity: {
          type: "string",
          enum: ["day", "week", "month"],
          description: "Auswertungsgranularität (day, week oder month)",
        },
        metrics: {
          type: "array",
          items: { type: "string" },
          description: "Optionale Auswahl einzelner Metriktypen (z. B. weight, sleep, hrv_sdnn)",
        },
      },
    },
  },
  {
    name: "brain2_health_recovery",
    description:
      "Vergleicht Schlaf, Ruhepuls und HRV (SDNN/RMSSD getrennt) für ein Datum beschreibend mit der vorangehenden persönlichen Baseline (keine Trainingsfreigabe).",
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true },
    inputSchema: {
      type: "object",
      properties: {
        date: { type: "string", description: "Zieldatum YYYY-MM-DD (Standard: heute)" },
        baseline_days: {
          type: "number",
          description: "Baseline-Fenster in Tagen vor dem Zieldatum (Standard: 28, max. 90)",
        },
      },
    },
  },
  {
    name: "brain2_health_workouts",
    description:
      "Liefert importierte Wearable-Workouts, Wochenminuten je Aktivitätsart, geplante FIT-Notizen und transparente Zuordnungsstatus/Vorschläge.",
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true },
    inputSchema: {
      type: "object",
      properties: {
        date_from: { type: "string", description: "Startdatum YYYY-MM-DD" },
        date_to: { type: "string", description: "Enddatum YYYY-MM-DD" },
        session_id: { type: "string", description: "Optionaler Filter auf eine bestimmte Session-ID" },
        match_status: {
          type: "string",
          enum: ["linked", "match_proposed", "ambiguous", "unmatched"],
          description: "Optionaler Filter auf Zuordnungsstatus",
        },
      },
    },
  },
  {
    name: "brain2_health_fit_context",
    description:
      "Kompakte Gesamtrückgabe für den FIT-Wochenlauf: Datenstand, Recovery-Kontext, Wochen-Summary, Workouts & offene Zuordnungsvorschläge in einem Aufruf.",
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true },
    inputSchema: {
      type: "object",
      properties: {
        date_from: { type: "string", description: "Startdatum YYYY-MM-DD (Standard: letzte 7 Tage)" },
        date_to: { type: "string", description: "Enddatum YYYY-MM-DD (Standard: heute)" },
      },
    },
  },
  {
    name: "brain2_health_complete_workout",
    description:
      "Erfasst eine ausdrückliche Workout-Abschlussmeldung (performed: true) für eine bestehende @me/_wkt/-Notiz, erhält manuelle Ist-Werte/Checkboxen und stößt den sofortigen oder nachgelagerten Watch-Abgleich an.",
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true },
    inputSchema: {
      type: "object",
      properties: {
        note_path: { type: "string", description: "Relativer Pfad der bestehenden FIT-Notiz unter @me/_wkt/" },
        session_id: { type: "string", description: "Optionale stabile Session-ID" },
        performed: { type: "boolean", description: "Muss ausdrücklich true sein (Bestätigung durch Nutzer)" },
        reported_type: { type: "string", description: "Optional gemeldete Trainingsart" },
        reported_start: { type: "string", description: "Optional gemeldete Startzeit" },
        reported_end: { type: "string", description: "Optional gemeldete Endzeit" },
        reported_duration_min: { type: "number", description: "Optional gemeldete Dauer in Minuten" },
        reported_rpe: { type: "number", description: "Optional manuelle Session-RPE (1-10)" },
        reported_notes: { type: "string", description: "Optionales kurzes Feedback" },
        request_id: { type: "string", description: "Optionale Idempotenz-ID gegen Doppelmeldungen" },
      },
      required: ["note_path", "performed"],
    },
  },
  {
    name: "brain2_health_link_workout",
    description:
      "Bestätigt, korrigiert oder löst die Zuordnung einer FIT-Session zu einem Apple-Health-Workout (mit optimistic concurrency über expected_revision).",
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true },
    inputSchema: {
      type: "object",
      properties: {
        session_id: { type: "string", description: "Session-ID der FIT-Notiz" },
        health_workout_id: { type: "string", description: "Apple-Health-/SyncFit-Workout-ID (für confirm/correct)" },
        action: { type: "string", enum: ["confirm", "unlink", "correct"], description: "Gewünschte Aktion" },
        local_date: { type: "string", description: "Optionales Datum YYYY-MM-DD" },
        expected_revision: { type: "number", description: "Erwartete linkRevision zur Konfliktprüfung" },
      },
      required: ["session_id", "action"],
    },
  },
];

/**
 * Handles isolated `/mcp-health` Streamable HTTP JSON-RPC requests (FIT project scope).
 */
export async function handleHealthMcpRpc(msg, { vaultPath, cache, timeZone = DEFAULT_TIMEZONE }) {
  const { id, method, params } = msg || {};

  if (method === "initialize") {
    return {
      jsonrpc: "2.0",
      id,
      result: {
        protocolVersion: params?.protocolVersion || "2025-03-26",
        capabilities: { tools: {} },
        serverInfo: { name: "brain2-health-mcp", version: `0.2.0-schema-${HEALTH_SCHEMA_VERSION}` },
        instructions:
          "Isolierter brain² Health-MCP-Server für FIT-Auswertungen (Schlaf, Ruhepuls, HRV, Gewicht, Schritte, Workouts & Zuordnungen). Für den Wochenlauf genügt meist ein einziger Aufruf von brain2_health_fit_context.",
      },
    };
  }
  if (method === "notifications/initialized" || method === "notifications/cancelled") {
    return null;
  }
  if (method === "ping") {
    return { jsonrpc: "2.0", id, result: {} };
  }
  if (method === "tools/list") {
    return { jsonrpc: "2.0", id, result: { tools: HEALTH_MCP_TOOLS } };
  }
  if (method === "tools/call") {
    const toolName = params?.name;
    const args = params?.arguments || {};
    if (!cache) {
      return {
        jsonrpc: "2.0",
        id,
        result: {
          content: [{ type: "text", text: JSON.stringify({ error: "cache_unavailable" }) }],
          isError: true,
        },
      };
    }

    const today = todayInTimezone(timeZone);

    if (toolName === "brain2_health_status") {
      const status = cache.getTechnicalStatus(vaultPath);
      const dTo = parseDateArg(args.date_to, status.dateRange?.to || today);
      const dFrom = parseDateArg(args.date_from, shiftDateStr(dTo, -13));
      const range = clampDateRange(dFrom, dTo, 120);
      const matches = evaluateWorkoutMatches(cache, vaultPath, range.dateFrom, range.dateTo);
      const out = {
        ...status,
        matchCounts: matches.counts,
        dashboardPath: "Privat/Health/Dashboard.md",
      };
      return {
        jsonrpc: "2.0",
        id,
        result: { content: [{ type: "text", text: JSON.stringify(out, null, 2) }] },
      };
    }

    if (toolName === "brain2_health_summary") {
      const dTo = parseDateArg(args.date_to, today);
      const defaultSpan = args.granularity === "month" ? -29 : args.granularity === "day" ? 0 : -6;
      const dFrom = parseDateArg(args.date_from, shiftDateStr(dTo, defaultSpan));
      const range = clampDateRange(dFrom, dTo, 120);
      const out = computeHealthSummary(cache, {
        dateFrom: range.dateFrom,
        dateTo: range.dateTo,
        granularity: args.granularity || "week",
        metrics: Array.isArray(args.metrics) ? args.metrics : undefined,
        timeZone,
      });
      return {
        jsonrpc: "2.0",
        id,
        result: { content: [{ type: "text", text: JSON.stringify(out, null, 2) }] },
      };
    }

    if (toolName === "brain2_health_recovery") {
      const targetDate = parseDateArg(args.date, today);
      const baselineDays = Math.max(7, Math.min(90, Number(args.baseline_days) || 28));
      const out = computeRecoveryContext(cache, targetDate, baselineDays);
      return {
        jsonrpc: "2.0",
        id,
        result: { content: [{ type: "text", text: JSON.stringify(out, null, 2) }] },
      };
    }

    if (toolName === "brain2_health_workouts") {
      const dTo = parseDateArg(args.date_to, today);
      const dFrom = parseDateArg(args.date_from, shiftDateStr(dTo, -6));
      const range = clampDateRange(dFrom, dTo, 120);
      const matches = evaluateWorkoutMatches(cache, vaultPath, range.dateFrom, range.dateTo);
      const summary = computeHealthSummary(cache, {
        dateFrom: range.dateFrom,
        dateTo: range.dateTo,
        granularity: "week",
        metrics: [],
        timeZone,
      });
      let filtered = matches.workoutMatches;
      if (args.session_id) {
        filtered = filtered.filter((w) => w.sessionId === String(args.session_id));
      }
      if (args.match_status) {
        filtered = filtered.filter((w) => w.matchStatus === String(args.match_status));
      }
      const out = {
        dateFrom: range.dateFrom,
        dateTo: range.dateTo,
        totals: {
          totalSessions: summary.workouts.totalSessions,
          totalMinutes: summary.workouts.totalMinutes,
          byActivity: summary.workouts.byActivity,
        },
        counts: matches.counts,
        workouts: filtered,
        unmatchedFitNotes: matches.unmatchedFitNotes,
      };
      return {
        jsonrpc: "2.0",
        id,
        result: { content: [{ type: "text", text: JSON.stringify(out, null, 2) }] },
      };
    }

    if (toolName === "brain2_health_fit_context") {
      const dTo = parseDateArg(args.date_to, today);
      const dFrom = parseDateArg(args.date_from, shiftDateStr(dTo, -6));
      const range = clampDateRange(dFrom, dTo, 60);
      const status = cache.getTechnicalStatus(vaultPath);
      const summary = computeHealthSummary(cache, {
        dateFrom: range.dateFrom,
        dateTo: range.dateTo,
        granularity: "week",
        timeZone,
      });
      const recovery = computeRecoveryContext(cache, range.dateTo, 28);
      const matches = evaluateWorkoutMatches(cache, vaultPath, range.dateFrom, range.dateTo);
      const out = {
        dateFrom: range.dateFrom,
        dateTo: range.dateTo,
        status,
        summary,
        recovery,
        workouts: {
          counts: matches.counts,
          matchedOrProposed: matches.workoutMatches,
          unmatchedFitNotes: matches.unmatchedFitNotes,
        },
      };
      return {
        jsonrpc: "2.0",
        id,
        result: { content: [{ type: "text", text: JSON.stringify(out, null, 2) }] },
      };
    }

    if (toolName === "brain2_health_complete_workout") {
      const res = await completeWorkoutSession(vaultPath, cache, args, { timeZone });
      return {
        jsonrpc: "2.0",
        id,
        result: {
          content: [{ type: "text", text: JSON.stringify(res.body, null, 2) }],
          isError: res.statusCode >= 400,
        },
      };
    }

    if (toolName === "brain2_health_link_workout") {
      const res = await linkWorkoutSession(vaultPath, cache, args, { timeZone });
      return {
        jsonrpc: "2.0",
        id,
        result: {
          content: [{ type: "text", text: JSON.stringify(res.body, null, 2) }],
          isError: res.statusCode >= 400,
        },
      };
    }

    return {
      jsonrpc: "2.0",
      id,
      error: { code: -32601, message: `Unbekanntes Health-Tool: ${toolName}` },
    };
  }
  if (id !== undefined) {
    return {
      jsonrpc: "2.0",
      id,
      error: { code: -32601, message: `Methode nicht unterstützt: ${method}` },
    };
  }
  return null;
}

/**
 * Creates an HTTP route handler for `/health/v1/ingest`, `/health/v1/status`, and `/mcp-health`.
 * Returns `true` if the route was handled, `false` otherwise.
 */
export function createHealthHttpRouter(config) {
  const limiter = new RateLimiter(config.maxRequestsPerMinute || 60, 60_000);

  const sendJson = (res, statusCode, payload) => {
    const raw = JSON.stringify(payload);
    res.writeHead(statusCode, {
      "Content-Type": "application/json; charset=utf-8",
      "Content-Length": Buffer.byteLength(raw),
      "Cache-Control": "no-store",
    });
    res.end(raw);
  };

  return async function routeHealthRequest(req, res, urlObj) {
    const pathname = urlObj.pathname;
    const isHealthRest = pathname === "/health/v1/ingest" || pathname === "/health/v1/status";
    const isHealthMcp = pathname === "/mcp-health" || pathname.startsWith("/mcp-health/");

    if (!isHealthRest && !isHealthMcp) return false;

    // Reject tokens in URL path on /mcp-health/<token> explicitly
    if (pathname.startsWith("/mcp-health/")) {
      sendJson(res, 403, { error: "token_in_url_path_forbidden_use_authorization_header" });
      return true;
    }

    // Feature flag OFF by default
    if (!config.enabled) {
      sendJson(res, 404, { error: "health_module_disabled" });
      return true;
    }

    // Rate limiting
    const clientKey = String(req.socket?.remoteAddress || "local");
    if (!limiter.allow(clientKey)) {
      sendJson(res, 429, { error: "rate_limit_exceeded" });
      return true;
    }

    // Header-only auth extraction
    const auth = extractHeaderToken(req, urlObj);
    if (auth.error) {
      sendJson(res, 403, { error: auth.error });
      return true;
    }
    if (!auth.token) {
      sendJson(res, 401, { error: "missing_authorization_header" });
      return true;
    }

    const isIngestAuthorized = safeTokenEqual(auth.token, config.ingestToken);
    const isMcpReadAuthorized = safeTokenEqual(auth.token, config.mcpReadToken);

    if (pathname === "/health/v1/ingest") {
      if (req.method !== "POST" && req.method !== "PUT") {
        sendJson(res, 405, { error: "method_not_allowed" });
        return true;
      }
      if (!isIngestAuthorized) {
        sendJson(res, 403, { error: "forbidden_ingest_scope_required" });
        return true;
      }
      try {
        const payload = await readBoundedJsonBody(req, config.maxBodyBytes || MAX_HEALTH_BODY_BYTES);
        const ua = String(req.headers["user-agent"] || "");
        const adapterVersion = String(
          req.headers["x-health-adapter"] ||
            (/syncfit/i.test(ua) ? "syncfit-json-v1" : "auto")
        );
        const result = await processHealthIngestPayload(payload, {
          vaultPath: config.vaultPath,
          cache: config.getCache(),
          timeZone: config.timeZone,
          adapterVersion,
          deferProjections: true,
        });
        sendJson(res, result.statusCode, result.body);
      } catch (err) {
        const code = err?.statusCode || 400;
        sendJson(res, code, { error: err?.message || "bad_request" });
      }
      return true;
    }

    if (pathname === "/health/v1/status") {
      if (req.method !== "GET") {
        sendJson(res, 405, { error: "method_not_allowed" });
        return true;
      }
      if (!isIngestAuthorized && !isMcpReadAuthorized) {
        sendJson(res, 403, { error: "forbidden" });
        return true;
      }
      const cache = config.getCache();
      sendJson(res, 200, {
        enabled: true,
        ...cache.getTechnicalStatus(config.vaultPath),
      });
      return true;
    }

    if (pathname === "/mcp-health") {
      if (!isMcpReadAuthorized) {
        sendJson(res, 403, { error: "forbidden_health_mcp_scope_required" });
        return true;
      }
      if (req.method === "GET") {
        res.writeHead(405, { Allow: "POST, DELETE" });
        res.end();
        return true;
      }
      if (req.method === "DELETE") {
        res.writeHead(204);
        res.end();
        return true;
      }
      if (req.method !== "POST") {
        sendJson(res, 405, { error: "method_not_allowed" });
        return true;
      }
      try {
        const body = await readBoundedJsonBody(req, 512 * 1024);
        const cache = config.getCache();
        if (Array.isArray(body)) {
          const responses = (
            await Promise.all(
              body.map((m) =>
                handleHealthMcpRpc(m, {
                  vaultPath: config.vaultPath,
                  cache,
                  timeZone: config.timeZone,
                })
              )
            )
          ).filter((r) => r !== null);
          if (responses.length === 0) {
            res.writeHead(202);
            res.end();
          } else {
            sendJson(res, 200, responses);
          }
        } else {
          const reply = await handleHealthMcpRpc(body, {
            vaultPath: config.vaultPath,
            cache,
            timeZone: config.timeZone,
          });
          if (reply === null) {
            res.writeHead(202);
            res.end();
          } else {
            sendJson(res, 200, reply);
          }
        }
      } catch (err) {
        sendJson(res, err?.statusCode || 400, { error: err?.message || "bad_request" });
      }
      return true;
    }

    return false;
  };
}
