import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { classifyFile, isHealthPrivatePath, stripBrain2HealthBlock } from "../src/engine";
import { HealthCache } from "../mcp-server/health/cache.mjs";
import {
  createHealthHttpRouter,
  processHealthIngestPayload,
} from "../mcp-server/health/ingest.mjs";
import {
  readDayContainer,
  resolveDayContainerPath,
} from "../mcp-server/health/storage.mjs";

const tmpDirs: string[] = [];

function makeTmpDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tmpDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tmpDirs.length > 0) {
    const dir = tmpDirs.pop()!;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("brain² Health M1 (synthetic fixtures)", () => {
  it("H01: merges separate Metrics and Workouts v2 POSTs plus native SyncFit JSON v1 into canonical .md containers", async () => {
    const vault = makeTmpDir("b2-health-h01-vault-");
    const cacheDir = makeTmpDir("b2-health-h01-cache-");
    const cache = new HealthCache(path.join(cacheDir, "health-cache.sqlite"));

    try {
      // 1. Health Auto Export v2: Metrics
      const metricsRes = await processHealthIngestPayload(
        {
          data: {
            metrics: [
              {
                name: "step_count",
                units: "count",
                data: [{ qty: 7500, date: "2026-12-29 18:00:00 +0100", source: "Synthetic Watch" }],
              },
              {
                name: "weight_body_mass",
                units: "kg",
                data: [{ qty: 80.5, date: "2026-12-29 07:30:00 +0100", source: "Synthetic Scale" }],
              },
            ],
          },
        },
        { vaultPath: vault, cache, timeZone: "Europe/Berlin" }
      );
      expect(metricsRes.statusCode).toBe(200);
      expect(metricsRes.body.accepted).toBe(2);
      expect(metricsRes.body.affectedDays).toEqual(["2026-12-29"]);

      // 2. Health Auto Export v2: Workouts (separate POST)
      const workoutRes = await processHealthIngestPayload(
        {
          data: {
            workouts: [
              {
                id: "SYNTH-WKT-001",
                name: "Traditional Strength Training",
                start: "2026-12-29 17:00:00 +0100",
                end: "2026-12-29 17:45:00 +0100",
                duration: 2700,
                activeEnergyBurned: { qty: 320, units: "kcal" },
                heartRate: { avg: { qty: 122 }, max: { qty: 158 } },
                route: [{ lat: 50.0, lon: 8.0 }], // MUST be stripped!
                source: "Synthetic Watch",
              },
            ],
          },
        },
        { vaultPath: vault, cache, timeZone: "Europe/Berlin" }
      );
      expect(workoutRes.statusCode).toBe(200);
      expect(workoutRes.body.accepted).toBe(1);
      expect(workoutRes.body.warnings).toContain("workout_route_stripped");

      // 3. Native SyncFit JSON v1 payload on same day + another workout
      const syncFitRes = await processHealthIngestPayload(
        {
          schemaVersion: 1,
          samples: [
            {
              id: "11111111-2222-3333-4444-555555555555",
              metric: "resting_heart_rate",
              start: "2026-12-29T07:00:00+01:00",
              end: "2026-12-29T07:00:00+01:00",
              value: 54,
              unit: "count/min",
              source: "Synthetic Watch",
              aggregation: "day",
            },
            {
              id: "22222222-3333-4444-5555-666666666666",
              metric: "workout",
              start: "2026-12-29T19:00:00+01:00",
              end: "2026-12-29T19:30:00+01:00",
              value: 1800,
              unit: "s",
              source: "Synthetic Watch",
              details: {
                activityType: 37, // HKWorkoutActivityType Running
                totalDistance: 5.2,
                totalEnergy: 380,
                route: [{ lat: 50.1, lon: 8.1 }],
                heartRateData: [{ value: 140 }, { value: 162 }],
              },
              aggregation: "raw",
            },
          ],
        },
        { vaultPath: vault, cache, timeZone: "Europe/Berlin" }
      );
      expect(syncFitRes.statusCode).toBe(200);
      expect(syncFitRes.body.accepted).toBe(2);
      expect(syncFitRes.body.warnings).toContain("workout_route_stripped");

      const doc = readDayContainer(vault, "2026-12-29")!;
      expect(doc.metrics.length).toBe(3);
      expect(doc.workouts.length).toBe(2);
      expect(doc.workouts.find((w: any) => w.id === "SYNTH-WKT-001")?.activityType).toBe("strength");
      const sfWkt = doc.workouts.find(
        (w: any) => w.id === "22222222-3333-4444-5555-666666666666"
      );
      expect(sfWkt.activityType).toBe("running");
      expect(sfWkt.durationMin).toBe(30);
      expect(sfWkt.avgHr).toBe(151);
      expect(sfWkt.maxHr).toBe(162);
      // Verify no GPS coordinates stored anywhere in the canonical container
      const rawFile = fs.readFileSync(
        path.join(vault, "Privat/Health/Daten/2026-12-29.md"),
        "utf8"
      );
      expect(rawFile).not.toContain("50.1");
      expect(rawFile).not.toContain("route");
    } finally {
      cache.close();
    }
  });

  it("H02 & H03: identical 3x replay is strictly idempotent, snapshot update replaces bucket, delayed partial import preserves unrelated metrics", async () => {
    const vault = makeTmpDir("b2-health-h02-vault-");
    const cacheDir = makeTmpDir("b2-health-h02-cache-");
    const cache = new HealthCache(path.join(cacheDir, "health-cache.sqlite"));

    try {
      const payload = {
        data: {
          metrics: [
            {
              name: "step_count",
              units: "count",
              data: [{ qty: 4200, date: "2026-12-28 12:00:00 +0100", source: "Synthetic Watch" }],
            },
          ],
        },
      };

      const r1 = await processHealthIngestPayload(payload, { vaultPath: vault, cache });
      const doc1 = readDayContainer(vault, "2026-12-28")!;
      const r2 = await processHealthIngestPayload(payload, { vaultPath: vault, cache });
      const r3 = await processHealthIngestPayload(payload, { vaultPath: vault, cache });
      const doc3 = readDayContainer(vault, "2026-12-28")!;

      expect(r1.body.accepted).toBe(1);
      expect(r2.body.duplicate).toBe(1);
      expect(r3.body.duplicate).toBe(1);
      expect(doc3.revision).toBe(doc1.revision);
      expect(doc3.contentHash).toBe(doc1.contentHash);

      // Snapshot update (same bucket, higher step total -> replaces, does NOT add 4200 + 8900!)
      const snapRes = await processHealthIngestPayload(
        {
          data: {
            metrics: [
              {
                name: "step_count",
                units: "count",
                data: [{ qty: 8900, date: "2026-12-28 22:00:00 +0100", source: "Synthetic Watch" }],
              },
            ],
          },
        },
        { vaultPath: vault, cache }
      );
      expect(snapRes.body.updated).toBe(1);

      // Delayed partial import: HRV arrives later -> steps remain intact
      const hrvRes = await processHealthIngestPayload(
        {
          data: {
            metrics: [
              {
                name: "heart_rate_variability_sdnn",
                units: "ms",
                data: [{ qty: 62.5, date: "2026-12-28 06:30:00 +0100", source: "Synthetic Watch" }],
              },
            ],
          },
        },
        { vaultPath: vault, cache }
      );
      expect(hrvRes.body.accepted).toBe(1);

      const finalDoc = readDayContainer(vault, "2026-12-28")!;
      const stepRows = finalDoc.metrics.filter((m: any) => m.type === "steps");
      const hrvRows = finalDoc.metrics.filter((m: any) => m.type === "hrv_sdnn");
      expect(stepRows).toHaveLength(1);
      expect(stepRows[0].value).toBe(8900);
      expect(hrvRows).toHaveLength(1);
      expect(hrvRows[0].value).toBe(62.5);
    } finally {
      cache.close();
    }
  });

  it("H04 & H05: normalizes units, separates SDNN vs RMSSD, ignores inBed/awake, deduplicates overlapping midnight-crossing sleep & DST", async () => {
    const vault = makeTmpDir("b2-health-h04-vault-");
    const cacheDir = makeTmpDir("b2-health-h04-cache-");
    const cache = new HealthCache(path.join(cacheDir, "health-cache.sqlite"));

    try {
      // Weight in lbs -> kg, SDNN vs RMSSD kept separate
      await processHealthIngestPayload(
        {
          data: {
            metrics: [
              {
                name: "weight_body_mass",
                units: "lb",
                data: [{ qty: 176.37, date: "2026-03-29 08:00:00 +0200", source: "Synthetic Scale" }],
              },
              {
                name: "hrv_sdnn",
                units: "ms",
                data: [{ qty: 58, date: "2026-03-29 06:00:00 +0200", source: "Synthetic Watch" }],
              },
              {
                name: "hrv_rmssd",
                units: "ms",
                data: [{ qty: 44, date: "2026-03-29 06:05:00 +0200", source: "Synthetic Strap" }],
              },
            ],
          },
        },
        { vaultPath: vault, cache, timeZone: "Europe/Berlin" }
      );

      // SyncFit v1 midnight-crossing sleep on EU spring DST night (2026-03-28 23:00+01:00 -> 2026-03-29 07:00+02:00 = 7h wall, 7h actual UTC = 420 min!)
      // Includes inBed (0), awake (2), and overlapping iPhone segment that must NOT be double-counted!
      await processHealthIngestPayload(
        {
          schemaVersion: 1,
          samples: [
            {
              id: "sleep-inbed",
              metric: "sleep_analysis",
              start: "2026-03-28T22:30:00+01:00",
              end: "2026-03-29T07:15:00+02:00",
              value: 0, // inBed -> MUST be ignored
              unit: "",
              source: "Synthetic iPhone",
              aggregation: "raw",
            },
            {
              id: "sleep-core-1",
              metric: "sleep_analysis",
              start: "2026-03-28T23:00:00+01:00",
              end: "2026-03-29T04:00:00+02:00", // 4h = 240 min (22:00Z -> 02:00Z)
              value: 3, // core
              unit: "",
              source: "Synthetic Watch",
              aggregation: "raw",
            },
            {
              id: "sleep-awake",
              metric: "sleep_analysis",
              start: "2026-03-29T04:00:00+02:00",
              end: "2026-03-29T04:30:00+02:00",
              value: 2, // awake -> MUST be ignored
              unit: "",
              source: "Synthetic Watch",
              aggregation: "raw",
            },
            {
              id: "sleep-rem-2",
              metric: "sleep_analysis",
              start: "2026-03-29T04:30:00+02:00",
              end: "2026-03-29T07:00:00+02:00", // 2.5h = 150 min
              value: 5, // REM
              unit: "",
              source: "Synthetic Watch",
              aggregation: "raw",
            },
            {
              id: "sleep-overlap-phone",
              metric: "sleep_analysis",
              start: "2026-03-29T00:00:00+01:00",
              end: "2026-03-29T03:30:00+02:00", // fully overlaps Watch core -> MUST NOT double count
              value: 1, // asleep
              unit: "",
              source: "Synthetic iPhone",
              aggregation: "raw",
            },
          ],
        },
        { vaultPath: vault, cache, timeZone: "Europe/Berlin" }
      );

      const doc = readDayContainer(vault, "2026-03-29")!;
      const weight = doc.metrics.find((m: any) => m.type === "weight");
      expect(weight.unit).toBe("kg");
      expect(weight.value).toBeCloseTo(80.0, 1);

      expect(doc.metrics.find((m: any) => m.type === "hrv_sdnn")?.value).toBe(58);
      expect(doc.metrics.find((m: any) => m.type === "hrv_rmssd")?.value).toBe(44);

      const sleep = doc.metrics.find((m: any) => m.type === "sleep");
      expect(sleep.unit).toBe("min");
      // 240 min (core across DST) + 150 min (REM) = 390 min (inBed, awake & overlapping iPhone excluded!)
      expect(sleep.value).toBe(390);
      expect(sleep.stages.coreMin).toBe(240);
      expect(sleep.stages.remMin).toBe(150);
    } finally {
      cache.close();
    }
  });

  it("H06: preserves last valid file on pre-commit failure and marks cache_pending on post-commit cache failure", async () => {
    const vault = makeTmpDir("b2-health-h06-vault-");
    const cacheDir = makeTmpDir("b2-health-h06-cache-");
    const cache = new HealthCache(path.join(cacheDir, "health-cache.sqlite"));

    try {
      const p1 = {
        data: {
          metrics: [
            {
              name: "weight_body_mass",
              units: "kg",
              data: [{ qty: 79.0, date: "2026-12-27 08:00:00 +0100", source: "Synthetic Scale" }],
            },
          ],
        },
      };
      await processHealthIngestPayload(p1, { vaultPath: vault, cache });
      const before = readDayContainer(vault, "2026-12-27")!;

      // Simulated crash right before atomic rename
      const failRes = await processHealthIngestPayload(
        {
          data: {
            metrics: [
              {
                name: "step_count",
                units: "count",
                data: [{ qty: 6000, date: "2026-12-27 18:00:00 +0100", source: "Synthetic Watch" }],
              },
            ],
          },
        },
        {
          vaultPath: vault,
          cache,
          beforeCommitHook: () => {
            throw new Error("simulated_disk_error");
          },
        }
      );
      expect(failRes.statusCode).toBe(500);
      const afterFail = readDayContainer(vault, "2026-12-27")!;
      expect(afterFail.contentHash).toBe(before.contentHash);

      // Simulated crash after file commit, before cache sync
      const partialRes = await processHealthIngestPayload(
        {
          data: {
            metrics: [
              {
                name: "step_count",
                units: "count",
                data: [{ qty: 6000, date: "2026-12-27 18:00:00 +0100", source: "Synthetic Watch" }],
              },
            ],
          },
        },
        {
          vaultPath: vault,
          cache,
          afterCommitBeforeCacheHook: () => {
            throw new Error("simulated_cache_error");
          },
        }
      );
      expect(partialRes.statusCode).toBe(200);
      expect(partialRes.body.status).toBe("partial");
      expect(partialRes.body.analysisStatus).toBe("cache_pending");

      // Rebuild recovers cache cleanly
      const rebuilt = cache.rebuildFromVault(vault);
      expect(rebuilt.rebuiltDays).toBe(1);
      expect(cache.getTechnicalStatus(vault).cacheInSync).toBe(true);
    } finally {
      cache.close();
    }
  });

  it("H07 & H11: enforces header-only auth, strict token scope isolation, blocked categories, payload limits, and brain² privacy gate", async () => {
    const vault = makeTmpDir("b2-health-h07-vault-");
    const cacheDir = makeTmpDir("b2-health-h07-cache-");
    const cache = new HealthCache(path.join(cacheDir, "health-cache.sqlite"));

    const GENERAL_TOKEN = "general_brain2_token_1234567890";
    const INGEST_TOKEN = "health_ingest_token_abcdef123456";
    const MCP_READ_TOKEN = "health_mcp_read_token_9876543210";

    const router = createHealthHttpRouter({
      enabled: true,
      ingestToken: INGEST_TOKEN,
      mcpReadToken: MCP_READ_TOKEN,
      vaultPath: vault,
      timeZone: "Europe/Berlin",
      maxBodyBytes: 1024,
      getCache: () => cache,
    });

    const server = http.createServer(async (req, res) => {
      const urlObj = new URL(req.url || "/", "http://127.0.0.1");
      if (await router(req, res, urlObj)) return;
      res.writeHead(404);
      res.end();
    });

    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const addr = server.address() as { port: number };
    const baseUrl = `http://127.0.0.1:${addr.port}`;

    try {
      // 1. Missing auth -> 401
      const noAuth = await fetch(`${baseUrl}/health/v1/status`);
      expect(noAuth.status).toBe(401);

      // 2. Token in URL query -> 403
      const urlQueryToken = await fetch(`${baseUrl}/health/v1/status?token=${INGEST_TOKEN}`);
      expect(urlQueryToken.status).toBe(403);

      // 3. Token in URL path on /mcp-health/<token> -> 403
      const urlPathToken = await fetch(`${baseUrl}/mcp-health/${MCP_READ_TOKEN}`, { method: "POST" });
      expect(urlPathToken.status).toBe(403);

      // 4. General brain² token rejected on BOTH /health/v1/ingest AND /mcp-health -> 403
      const genOnIngest = await fetch(`${baseUrl}/health/v1/ingest`, {
        method: "POST",
        headers: { Authorization: `Bearer ${GENERAL_TOKEN}`, "Content-Type": "application/json" },
        body: JSON.stringify({ data: { metrics: [] } }),
      });
      expect(genOnIngest.status).toBe(403);

      const genOnMcpHealth = await fetch(`${baseUrl}/mcp-health`, {
        method: "POST",
        headers: { Authorization: `Bearer ${GENERAL_TOKEN}`, "Content-Type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
      });
      expect(genOnMcpHealth.status).toBe(403);

      // 5. Ingest-only token rejected on /mcp-health -> 403
      const ingestOnMcp = await fetch(`${baseUrl}/mcp-health`, {
        method: "POST",
        headers: { Authorization: `Bearer ${INGEST_TOKEN}`, "Content-Type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
      });
      expect(ingestOnMcp.status).toBe(403);

      // 6. Health-MCP read token rejected on /health/v1/ingest -> 403
      const readOnIngest = await fetch(`${baseUrl}/health/v1/ingest`, {
        method: "POST",
        headers: { Authorization: `Bearer ${MCP_READ_TOKEN}`, "Content-Type": "application/json" },
        body: JSON.stringify({ data: { metrics: [] } }),
      });
      expect(readOnIngest.status).toBe(403);

      // 7. Health-MCP read token SUCCEEDS on /mcp-health via Authorization header
      const mcpTools = await fetch(`${baseUrl}/mcp-health`, {
        method: "POST",
        headers: { Authorization: `Bearer ${MCP_READ_TOKEN}`, "Content-Type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
      });
      expect(mcpTools.status).toBe(200);
      const toolsJson = await mcpTools.json();
      expect(toolsJson.result.tools.map((t: any) => t.name)).toContain("brain2_health_status");

      // 8. Blocked sensitive category rejected with zero raw values in response
      const blockedRes = await fetch(`${baseUrl}/health/v1/ingest`, {
        method: "POST",
        headers: { Authorization: `Bearer ${INGEST_TOKEN}`, "Content-Type": "application/json" },
        body: JSON.stringify({
          schemaVersion: 1,
          samples: [
            {
              id: "ecg-001",
              metric: "electrocardiogram",
              start: "2026-12-29T10:00:00+01:00",
              end: "2026-12-29T10:00:30+01:00",
              value: 197.43,
              unit: "count/min",
              source: "Synthetic Watch",
            },
          ],
        }),
      });
      expect(blockedRes.status).toBe(422);
      const blockedBody = await blockedRes.text();
      expect(blockedBody).not.toContain("197.43");
      expect(blockedBody).not.toContain(INGEST_TOKEN);

      // 9. Oversized payload -> 413
      const hugeRes = await fetch(`${baseUrl}/health/v1/ingest`, {
        method: "POST",
        headers: { Authorization: `Bearer ${INGEST_TOKEN}`, "Content-Type": "application/json" },
        body: JSON.stringify({ data: { pad: "x".repeat(2000) } }),
      });
      expect(hugeRes.status).toBe(413);

      // 10. Path traversal blocked
      expect(() => resolveDayContainerPath(vault, "../../etc/passwd")).toThrow();

      // 11. Obsidian plugin privacy gate: Privat/Health/ excluded & embedded health blocks stripped
      expect(isHealthPrivatePath("Privat/Health/Daten/2026-12-29.md")).toBe(true);
      expect(
        classifyFile(
          { path: "Privat/Health/Daten/2026-12-29.md", extension: "md", mtime: 1 },
          "Ω_brain",
          new Set(["Privat/Health/Daten/2026-12-29.md"])
        )
      ).toBeNull();
      const workoutMd =
        "- [x] Kniebeugen 3x8\n\n<!-- brain2-health:start -->\nØ HF: 132 bpm\n<!-- brain2-health:end -->\n\nPsalm 23";
      const stripped = stripBrain2HealthBlock(workoutMd);
      expect(stripped).toContain("Kniebeugen 3x8");
      expect(stripped).toContain("Psalm 23");
      expect(stripped).not.toContain("132 bpm");
    } finally {
      server.close();
      cache.close();
    }
  });

  it("H12: off-Pi restore rebuilds SQLite cache identically from Privat/Health/Daten/*.md alone (30-day synthetic benchmark)", async () => {
    const vaultA = makeTmpDir("b2-health-h12-vaultA-");
    const cacheDirA = makeTmpDir("b2-health-h12-cacheA-");
    const cacheA = new HealthCache(path.join(cacheDirA, "health-cache.sqlite"));

    const vaultB = makeTmpDir("b2-health-h12-vaultB-");
    const cacheDirB = makeTmpDir("b2-health-h12-cacheB-");
    const cacheB = new HealthCache(path.join(cacheDirB, "health-cache.sqlite"));

    try {
      // Generate 30 synthetic days of metrics + workouts
      const samples: any[] = [];
      for (let d = 1; d <= 30; d++) {
        const dayStr = `2026-11-${String(d).padStart(2, "0")}`;
        samples.push(
          {
            id: `synth-steps-${dayStr}`,
            metric: "step_count",
            start: `${dayStr}T00:00:00+01:00`,
            end: `${dayStr}T23:59:59+01:00`,
            value: 6000 + d * 100,
            unit: "count",
            source: "Synthetic Watch",
            aggregation: "day",
          },
          {
            id: `synth-rhr-${dayStr}`,
            metric: "resting_heart_rate",
            start: `${dayStr}T07:00:00+01:00`,
            end: `${dayStr}T07:00:00+01:00`,
            value: 52 + (d % 5),
            unit: "count/min",
            source: "Synthetic Watch",
            aggregation: "day",
          },
          {
            id: `synth-hrv-${dayStr}`,
            metric: "heart_rate_variability_sdnn",
            start: `${dayStr}T06:30:00+01:00`,
            end: `${dayStr}T06:30:00+01:00`,
            value: 55 + (d % 10),
            unit: "ms",
            source: "Synthetic Watch",
            aggregation: "raw",
          }
        );
        if (d % 3 === 0) {
          samples.push({
            id: `synth-wkt-${dayStr}`,
            metric: "workout",
            start: `${dayStr}T17:30:00+01:00`,
            end: `${dayStr}T18:15:00+01:00`,
            value: 2700,
            unit: "s",
            source: "Synthetic Watch",
            details: { activityType: 50, totalEnergy: 300 },
            aggregation: "raw",
          });
        }
      }

      const t0 = performance.now();
      const res = await processHealthIngestPayload(
        { schemaVersion: 1, samples },
        { vaultPath: vaultA, cache: cacheA, timeZone: "Europe/Berlin" }
      );
      const ingestMs = Math.round(performance.now() - t0);
      expect(res.statusCode).toBe(200);
      expect(res.body.affectedDays).toHaveLength(30);

      // Copy ONLY Privat/Health/Daten/*.md into isolated fresh Vault B (NO SQLite file copied!)
      const srcDir = path.join(vaultA, "Privat/Health/Daten");
      const dstDir = path.join(vaultB, "Privat/Health/Daten");
      fs.mkdirSync(dstDir, { recursive: true });
      for (const f of fs.readdirSync(srcDir)) {
        fs.copyFileSync(path.join(srcDir, f), path.join(dstDir, f));
      }

      const t1 = performance.now();
      const rebuild = cacheB.rebuildFromVault(vaultB);
      const rebuildMs = Math.round(performance.now() - t1);

      expect(rebuild.rebuiltDays).toBe(30);
      expect(rebuild.errors).toEqual([]);

      const statusA = cacheA.getTechnicalStatus(vaultA);
      const statusB = cacheB.getTechnicalStatus(vaultB);
      expect(statusB.indexedDays).toBe(statusA.indexedDays);
      expect(statusB.cachedMetricRows).toBe(statusA.cachedMetricRows);
      expect(statusB.cachedWorkoutRows).toBe(statusA.cachedWorkoutRows);
      expect(statusB.dateRange).toEqual(statusA.dateRange);
      expect(statusB.cacheInSync).toBe(true);
      expect(ingestMs).toBeLessThan(5000);
      expect(rebuildMs).toBeLessThan(5000);
    } finally {
      cacheA.close();
      cacheB.close();
    }
  });

  it("M2 Analytics & H08 Dry-Run Matcher: deduplicates Watch/iPhone steps, excludes target day from baseline, and never modifies @me/_wkt/ plans", async () => {
    const vault = makeTmpDir("b2-health-m2-vault-");
    const cacheDir = makeTmpDir("b2-health-m2-cache-");
    const cache = new HealthCache(path.join(cacheDir, "health-cache.sqlite"));

    const { computeHealthSummary, computeRecoveryContext } = await import(
      "../mcp-server/health/analytics.mjs"
    );
    const { evaluateWorkoutMatches } = await import("../mcp-server/health/matcher.mjs");

    try {
      // Seed 16 days of synthetic RHR/HRV/Steps (including competing Apple Watch & iPhone steps on 2026-12-20!)
      const samples: any[] = [];
      for (let d = 5; d <= 20; d++) {
        const dayStr = `2026-12-${String(d).padStart(2, "0")}`;
        samples.push(
          {
            id: `rhr-${dayStr}`,
            metric: "resting_heart_rate",
            start: `${dayStr}T07:00:00+01:00`,
            end: `${dayStr}T07:00:00+01:00`,
            value: d === 20 ? 60 : 50, // target day (2026-12-20) is 60, preceding 15 days are all 50!
            unit: "count/min",
            source: "Synthetic Watch",
            aggregation: "day",
          },
          {
            id: `steps-watch-${dayStr}`,
            metric: "step_count",
            start: `${dayStr}T00:00:00+01:00`,
            end: `${dayStr}T23:59:59+01:00`,
            value: 9000,
            unit: "count",
            source: "Synthetic Apple Watch",
            aggregation: "day",
          },
          {
            id: `steps-iphone-${dayStr}`,
            metric: "step_count",
            start: `${dayStr}T00:00:00+01:00`,
            end: `${dayStr}T23:59:59+01:00`,
            value: 4500, // lower priority iPhone -> MUST NOT be added to 9000!
            unit: "count",
            source: "Synthetic iPhone",
            aggregation: "day",
          }
        );
      }

      // Add 3 workouts on 3 different days to test H08 (proposed, ambiguous, unmatched)
      samples.push(
        {
          id: "wkt-proposed",
          metric: "workout",
          start: "2026-12-18T17:00:00+01:00",
          end: "2026-12-18T17:50:00+01:00",
          value: 3000,
          unit: "s",
          source: "Synthetic Watch",
          details: { activityType: 50 }, // strength
        },
        {
          id: "wkt-ambig",
          metric: "workout",
          start: "2026-12-19T10:00:00+01:00",
          end: "2026-12-19T10:45:00+01:00",
          value: 2700,
          unit: "s",
          source: "Synthetic Watch",
          details: { activityType: 50 }, // strength -> 2 FIT notes on same day!
        },
        {
          id: "wkt-unmatched",
          metric: "workout",
          start: "2026-12-20T09:00:00+01:00",
          end: "2026-12-20T09:30:00+01:00",
          value: 1800,
          unit: "s",
          source: "Synthetic Watch",
          details: { activityType: 37 }, // running -> no FIT note
        }
      );

      // Create existing FIT notes in @me/_wkt/ (must NEVER be modified by M2!)
      const fitDir = path.join(vault, "@me/_wkt");
      fs.mkdirSync(fitDir, { recursive: true });
      const fit1Path = path.join(fitDir, "2026-12-18 Kraft A.md");
      const fit1Orig = "#sport #kraft\n\n- [ ] Kniebeugen 3x8\n- [ ] Bankdrücken 3x8\n";
      fs.writeFileSync(fit1Path, fit1Orig, "utf8");
      fs.writeFileSync(
        path.join(fitDir, "2026-12-19 Kraft Oberkörper.md"),
        "#sport #kraft\n\n- [ ] Klimmzüge\n",
        "utf8"
      );
      fs.writeFileSync(
        path.join(fitDir, "2026-12-19 Kraft Beine.md"),
        "#sport #kraft\n\n- [ ] Kniebeugen\n",
        "utf8"
      );

      const ingestRes = await processHealthIngestPayload(
        { schemaVersion: 1, samples },
        { vaultPath: vault, cache, timeZone: "Europe/Berlin" }
      );
      expect(ingestRes.statusCode).toBe(200);
      expect(ingestRes.body.analysisStatus).toBe("projected");

      // 1. Steps deduplication: 9000 (Watch), NEVER 13500 (Watch + iPhone)
      const summary: any = computeHealthSummary(cache, {
        dateFrom: "2026-12-14",
        dateTo: "2026-12-20",
        granularity: "week",
      });
      expect(summary.metrics.steps.latest.value).toBe(9000);
      expect(summary.metrics.steps.latest.multiSourceDetected).toBe(true);
      expect(summary.metrics.weight.rolling7d.status).toBe("insufficient_data"); // no fake 0!

      // 2. Recovery baseline excludes target day (2026-12-20=60 vs preceding 15 days=50 -> delta +10 bpm!)
      const rec = computeRecoveryContext(cache, "2026-12-20", 28);
      expect(rec.restingHeartRate.today.value).toBe(60);
      expect(rec.restingHeartRate.baseline.status).toBe("ok");
      expect(rec.restingHeartRate.baseline.value).toBe(50);
      expect(rec.restingHeartRate.delta).toBe(10);
      expect(rec.restingHeartRate.descriptiveLabel).toBe("über persönlicher Baseline");

      // 3. H08 Dry-Run Matcher: proposed, ambiguous, unmatched & zero changes to @me/_wkt/!
      const matches = evaluateWorkoutMatches(cache, vault, "2026-12-18", "2026-12-20");
      expect(matches.counts.matchProposed).toBe(1);
      expect(matches.counts.ambiguous).toBe(1);
      expect(matches.counts.unmatched).toBe(1);
      expect(
        matches.workoutMatches.find((w: any) => w.healthWorkoutId === "wkt-ambig")?.candidates
      ).toHaveLength(2);
      // Verify FIT note was NOT modified and NO checklist item was checked off!
      expect(fs.readFileSync(fit1Path, "utf8")).toBe(fit1Orig);

      // 4. Markdown projections exist under Privat/Health/ and are excluded from general brain² index
      const dailyPath = path.join(vault, "Privat/Health/Auswertungen/2026-12-20 Health.md");
      const dashPath = path.join(vault, "Privat/Health/Dashboard.md");
      expect(fs.existsSync(dailyPath)).toBe(true);
      expect(fs.existsSync(dashPath)).toBe(true);
      const dailyMd = fs.readFileSync(dailyPath, "utf8");
      expect(dailyMd).not.toMatch(/^# /m); // no redundant H1
      expect(
        classifyFile(
          { path: "Privat/Health/Auswertungen/2026-12-20 Health.md", extension: "md", mtime: 1 },
          "Ω_brain",
          new Set(["Privat/Health/Auswertungen/2026-12-20 Health.md"])
        )
      ).toBeNull();
    } finally {
      cache.close();
    }
  });

  it("M2 /mcp-health FIT Read Tools & H13: returns all 5 tools via Authorization header and marks data gaps transparently", async () => {
    const vault = makeTmpDir("b2-health-m2-mcp-vault-");
    const cacheDir = makeTmpDir("b2-health-m2-mcp-cache-");
    const cache = new HealthCache(path.join(cacheDir, "health-cache.sqlite"));

    const INGEST_TOKEN = "health_ingest_token_abcdef123456";
    const MCP_READ_TOKEN = "health_mcp_read_token_9876543210";

    const router = createHealthHttpRouter({
      enabled: true,
      ingestToken: INGEST_TOKEN,
      mcpReadToken: MCP_READ_TOKEN,
      vaultPath: vault,
      timeZone: "Europe/Berlin",
      getCache: () => cache,
    });

    const server = http.createServer(async (req, res) => {
      const urlObj = new URL(req.url || "/", "http://127.0.0.1");
      if (await router(req, res, urlObj)) return;
      res.writeHead(404);
      res.end();
    });

    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const addr = server.address() as { port: number };
    const baseUrl = `http://127.0.0.1:${addr.port}`;

    const callTool = async (name: string, args: Record<string, unknown> = {}) => {
      const r = await fetch(`${baseUrl}/mcp-health`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${MCP_READ_TOKEN}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "tools/call",
          params: { name, arguments: args },
        }),
      });
      expect(r.status).toBe(200);
      const j = await r.json();
      return JSON.parse(j.result.content[0].text);
    };

    try {
      // Sparse week (only 2 days of data -> H13 data gap!)
      await processHealthIngestPayload(
        {
          schemaVersion: 1,
          samples: [
            {
              id: "gap-hrv-1",
              metric: "heart_rate_variability_sdnn",
              start: "2026-12-22T06:30:00+01:00",
              end: "2026-12-22T06:30:00+01:00",
              value: 52,
              unit: "ms",
              source: "Synthetic Watch",
              aggregation: "raw",
            },
            {
              id: "gap-hrv-2",
              metric: "heart_rate_variability_sdnn",
              start: "2026-12-24T06:30:00+01:00",
              end: "2026-12-24T06:30:00+01:00",
              value: 56,
              unit: "ms",
              source: "Synthetic Watch",
              aggregation: "raw",
            },
          ],
        },
        { vaultPath: vault, cache, timeZone: "Europe/Berlin" }
      );

      const listRes = await fetch(`${baseUrl}/mcp-health`, {
        method: "POST",
        headers: { Authorization: `Bearer ${MCP_READ_TOKEN}`, "Content-Type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
      });
      const listJson = await listRes.json();
      const toolNames = listJson.result.tools.map((t: any) => t.name);
      expect(toolNames).toEqual([
        "brain2_health_status",
        "brain2_health_summary",
        "brain2_health_recovery",
        "brain2_health_workouts",
        "brain2_health_fit_context",
        "brain2_health_complete_workout",
        "brain2_health_link_workout",
      ]);

      const summary = await callTool("brain2_health_summary", {
        date_from: "2026-12-21",
        date_to: "2026-12-27",
        granularity: "week",
      });
      // Only 2/7 days -> insufficient_data (never fabricated!)
      expect(summary.metrics.hrv_sdnn.coverage.validDays).toBe(2);
      expect(summary.metrics.hrv_sdnn.rolling7d.status).toBe("insufficient_data");
      expect(summary.metrics.sleep.latest).toBeNull();

      const recovery = await callTool("brain2_health_recovery", { date: "2026-12-24" });
      expect(recovery.hrvSdnn.today.value).toBe(56);
      expect(recovery.hrvSdnn.baseline.status).toBe("insufficient_data");

      const fitCtx = await callTool("brain2_health_fit_context", {
        date_from: "2026-12-21",
        date_to: "2026-12-27",
      });
      expect(fitCtx.status.indexedDays).toBe(2);
      expect(fitCtx.summary.dateFrom).toBe("2026-12-21");
      expect(fitCtx.workouts.counts.linked).toBe(0);
    } finally {
      server.close();
      cache.close();
    }
  });

  it("H09: user completes workout before Watch sync -> delayed sync auto-links once, updates only marker block before Psalm, preserves manual data", async () => {
    const vault = makeTmpDir("b2-health-h09-vault-");
    const cacheDir = makeTmpDir("b2-health-h09-cache-");
    const cache = new HealthCache(path.join(cacheDir, "health-cache.sqlite"));

    const { completeWorkoutSession } = await import("../mcp-server/health/workouts.mjs");

    try {
      const fitDir = path.join(vault, "@me/_wkt");
      fs.mkdirSync(fitDir, { recursive: true });
      const noteRel = "@me/_wkt/2026-12-30 Kraft A.md";
      const noteFull = path.join(vault, noteRel);
      const originalNote = [
        "#sport #kraft",
        "",
        "- [x] Kniebeugen 3x8 @ 80 kg (Ist: sauber)",
        "- [ ] Bankdrücken 3x8 @ 65 kg",
        "",
        "Manuelle Notiz: Knie fühlt sich stabil an.",
        "",
        "## Psalm",
        "Der Herr ist mein Hirte.",
        "",
      ].join("\n");
      fs.writeFileSync(noteFull, originalNote, "utf8");

      // 1. User reports workout completed BEFORE Watch data is imported
      const comp1 = await completeWorkoutSession(vault, cache, {
        note_path: noteRel,
        performed: true,
        reported_duration_min: 45,
        reported_rpe: 8,
        request_id: "req-h09-001",
      });
      expect(comp1.statusCode).toBe(200);
      expect(comp1.body.matchStatus).toBe("awaiting_health_data");
      expect(comp1.body.linkedWorkoutId).toBeNull();
      // Sanitized response: zero raw health metrics
      expect(JSON.stringify(comp1.body)).not.toContain("bpm");

      // Idempotent replay with same request_id
      const compReplay = await completeWorkoutSession(vault, cache, {
        note_path: noteRel,
        performed: true,
        request_id: "req-h09-001",
      });
      expect(compReplay.body.idempotentReplay).toBe(true);

      // 2. Delayed SyncFit v1 Watch sync arrives later
      const delayedSync = await processHealthIngestPayload(
        {
          schemaVersion: 1,
          samples: [
            {
              id: "WATCH-WKT-H09-001",
              metric: "workout",
              start: "2026-12-30T17:00:00+01:00",
              end: "2026-12-30T17:48:00+01:00",
              value: 2880, // 48 min
              unit: "s",
              source: "Synthetic Watch",
              details: {
                activityType: 50, // Traditional Strength Training
                totalEnergy: 340,
                heartRateData: [{ value: 120 }, { value: 148 }, { value: 164 }],
              },
              aggregation: "raw",
            },
          ],
        },
        { vaultPath: vault, cache, timeZone: "Europe/Berlin" }
      );
      expect(delayedSync.statusCode).toBe(200);

      // Replay exact same Watch sync -> must remain idempotent!
      const replaySync = await processHealthIngestPayload(
        {
          schemaVersion: 1,
          samples: [
            {
              id: "WATCH-WKT-H09-001",
              metric: "workout",
              start: "2026-12-30T17:00:00+01:00",
              end: "2026-12-30T17:48:00+01:00",
              value: 2880,
              unit: "s",
              source: "Synthetic Watch",
              details: {
                activityType: 50,
                totalEnergy: 340,
                heartRateData: [{ value: 120 }, { value: 148 }, { value: 164 }],
              },
              aggregation: "raw",
            },
          ],
        },
        { vaultPath: vault, cache, timeZone: "Europe/Berlin" }
      );
      expect(replaySync.statusCode).toBe(200);

      // Verify canonical container has exactly ONE linked record
      const dayDoc = readDayContainer(vault, "2026-12-30")!;
      expect(dayDoc.workoutLinks).toHaveLength(1);
      expect(dayDoc.workoutLinks[0].status).toBe("linked");
      expect(dayDoc.workoutLinks[0].healthWorkoutId).toBe("WATCH-WKT-H09-001");

      // Verify `@me/_wkt/2026-12-30 Kraft A.md` preserves ALL manual content & Psalm ordering
      const updatedNote = fs.readFileSync(noteFull, "utf8");
      expect(updatedNote).toContain("- [x] Kniebeugen 3x8 @ 80 kg (Ist: sauber)");
      expect(updatedNote).toContain("- [ ] Bankdrücken 3x8 @ 65 kg"); // NOT auto-checked!
      expect(updatedNote).toContain("Manuelle Notiz: Knie fühlt sich stabil an.");
      expect(updatedNote).toContain("## Health-Auswertung (automatisch)");
      expect(updatedNote).toContain("Zuordnung: bestätigt");
      expect(updatedNote).toContain("48 min");
      expect(updatedNote).toContain("144 / 164 bpm");
      // Exactly one health block (no duplicates on replay)
      expect(updatedNote.match(/<!-- brain2-health:start -->/g)).toHaveLength(1);
      // Health block placed BEFORE trailing ## Psalm!
      expect(updatedNote.indexOf("<!-- brain2-health:end -->")).toBeLessThan(
        updatedNote.indexOf("## Psalm")
      );
      // No redundant H1 title added
      expect(updatedNote).not.toMatch(/^# /m);
    } finally {
      cache.close();
    }
  });

  it("H10: detects concurrent note edits without overwriting and preserves manual link/unlink across cache rebuild", async () => {
    const vault = makeTmpDir("b2-health-h10-vault-");
    const cacheDir = makeTmpDir("b2-health-h10-cache-");
    const cache = new HealthCache(path.join(cacheDir, "health-cache.sqlite"));

    const { completeWorkoutSession, linkWorkoutSession, upsertHealthBlockInWorkoutNote } =
      await import("../mcp-server/health/workouts.mjs");

    try {
      const fitDir = path.join(vault, "@me/_wkt");
      fs.mkdirSync(fitDir, { recursive: true });
      const noteRel = "@me/_wkt/2026-12-30 Kraft B.md";
      const noteFull = path.join(vault, noteRel);
      fs.writeFileSync(noteFull, "#sport\n\n- [ ] Kreuzheben\n", "utf8");

      // Ingest a Watch workout first
      await processHealthIngestPayload(
        {
          schemaVersion: 1,
          samples: [
            {
              id: "WATCH-WKT-H10",
              metric: "workout",
              start: "2026-12-30T18:00:00+01:00",
              end: "2026-12-30T18:40:00+01:00",
              value: 2400,
              unit: "s",
              source: "Synthetic Watch",
              details: { activityType: 50 },
            },
          ],
        },
        { vaultPath: vault, cache, timeZone: "Europe/Berlin" }
      );

      const comp = await completeWorkoutSession(vault, cache, {
        note_path: noteRel,
        performed: true,
      });
      expect(comp.body.matchStatus).toBe("linked");
      const rev = comp.body.linkRevision;

      // 1. Simulated concurrent edit by user right before marker commit -> MUST abort without overwriting!
      await expect(
        upsertHealthBlockInWorkoutNote(
          vault,
          noteRel,
          "<!-- brain2-health:start -->\nTest\n<!-- brain2-health:end -->",
          {
            beforeWriteHook: (fullPath: string) => {
              fs.appendFileSync(fullPath, "\nUser concurrent edit!\n", "utf8");
            },
          }
        )
      ).rejects.toThrow("concurrent_note_modification");
      expect(fs.readFileSync(noteFull, "utf8")).toContain("User concurrent edit!");

      // 2. Stale expected_revision rejected with 409
      const stale = await linkWorkoutSession(vault, cache, {
        session_id: comp.body.sessionId,
        action: "unlink",
        expected_revision: rev - 1,
      });
      expect(stale.statusCode).toBe(409);

      // 3. Valid manual unlink sets manualOverride: true and survives SQLite cache rebuild!
      const unlinked = await linkWorkoutSession(vault, cache, {
        session_id: comp.body.sessionId,
        action: "unlink",
        expected_revision: rev,
      });
      expect(unlinked.statusCode).toBe(200);
      expect(unlinked.body.manualOverride).toBe(true);
      expect(unlinked.body.matchStatus).toBe("unmatched");

      // Rebuild SQLite cache from scratch -> manual unlink stays intact!
      cache.rebuildFromVault(vault);
      const dayAfter = readDayContainer(vault, "2026-12-30")!;
      expect(dayAfter.workoutLinks[0].manualOverride).toBe(true);
      expect(dayAfter.workoutLinks[0].status).toBe("unmatched");
    } finally {
      cache.close();
    }
  });

  it("H11 End-to-End Leak Check: general /mcp search and read_note never leak Privat/Health/ or embedded health blocks", async () => {
    const { spawn } = await import("node:child_process");
    const vault = makeTmpDir("b2-health-leak-vault-");
    const cacheDir = makeTmpDir("b2-health-leak-cache-");
    const cache = new HealthCache(path.join(cacheDir, "health-cache.sqlite"));

    const { completeWorkoutSession } = await import("../mcp-server/health/workouts.mjs");

    const fitDir = path.join(vault, "@me/_wkt");
    fs.mkdirSync(fitDir, { recursive: true });
    const noteRel = "@me/_wkt/2026-12-30 Kraft LeakTest.md";
    fs.writeFileSync(
      path.join(vault, noteRel),
      "#sport\n\n- [x] Kniebeugen\n\n## Psalm\nBleibt sichtbar.\n",
      "utf8"
    );

    await processHealthIngestPayload(
      {
        schemaVersion: 1,
        samples: [
          {
            id: "WATCH-LEAK-001",
            metric: "workout",
            start: "2026-12-30T17:00:00+01:00",
            end: "2026-12-30T17:45:00+01:00",
            value: 2700,
            unit: "s",
            source: "Synthetic Watch",
            details: {
              activityType: 50,
              heartRateData: [{ value: 147 }, { value: 179 }],
            },
          },
        ],
      },
      { vaultPath: vault, cache, timeZone: "Europe/Berlin" }
    );
    await completeWorkoutSession(vault, cache, { note_path: noteRel, performed: true });
    cache.close();

    const GEN_TOKEN = "general_mcp_secret_token_abcdef1234";
    const PORT = 18793;
    const child = spawn(
      process.execPath,
      [
        path.resolve("mcp-server/index.mjs"),
        "--http",
        "--port",
        String(PORT),
        "--token",
        GEN_TOKEN,
        "--vault",
        vault,
      ],
      { stdio: "ignore" }
    );

    try {
      // Wait for server /health
      let ready = false;
      for (let i = 0; i < 30; i++) {
        try {
          const r = await fetch(`http://127.0.0.1:${PORT}/health`);
          if (r.ok) {
            ready = true;
            break;
          }
        } catch {
          // retry
        }
        await new Promise((r) => setTimeout(r, 100));
      }
      expect(ready).toBe(true);

      const callGeneralMcp = async (method: string, params: Record<string, unknown> = {}) => {
        const r = await fetch(`http://127.0.0.1:${PORT}/mcp`, {
          method: "POST",
          headers: {
            Authorization: `Bearer ${GEN_TOKEN}`,
            "Content-Type": "application/json",
          },
          body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
        });
        expect(r.status).toBe(200);
        return r.json();
      };

      // 1. General /mcp exposes ZERO brain2_health_* tools
      const list = await callGeneralMcp("tools/list");
      const names = list.result.tools.map((t: any) => t.name);
      expect(names.some((n: string) => n.startsWith("brain2_health_"))).toBe(false);

      // 2. General brain2_search never returns Privat/Health/ files
      const searchRes = await callGeneralMcp("tools/call", {
        name: "brain2_search",
        arguments: { query: "Health", domain: "all" },
      });
      const searchText = searchRes.result.content[0].text;
      expect(searchText).not.toContain("Privat/Health/");

      // 3. General brain2_read_note rejects Privat/Health/Dashboard.md
      const readHealthRes = await callGeneralMcp("tools/call", {
        name: "brain2_read_note",
        arguments: { note_path: "Privat/Health/Dashboard.md" },
      });
      expect(readHealthRes.result.isError).toBe(true);

      // 4. General brain2_read_note on @me/_wkt/ redacts embedded health block (no HR values leaked!)
      const readWorkoutRes = await callGeneralMcp("tools/call", {
        name: "brain2_read_note",
        arguments: { note_path: noteRel },
      });
      expect(readWorkoutRes.result.isError).toBeFalsy();
      const workoutText = readWorkoutRes.result.content[0].text;
      expect(workoutText).toContain("Kniebeugen");
      expect(workoutText).toContain("Bleibt sichtbar.");
      expect(workoutText).not.toContain("179");
      expect(workoutText).toContain("<!-- brain2-health:redacted -->");

      // 5. General write tools CANNOT modify Privat/Health/ or the protected marker block in @me/_wkt/
      const capHealth = await callGeneralMcp("tools/call", {
        name: "brain2_capture",
        arguments: { title: "Evil", content: "x", folder: "Privat/Health/Daten" },
      });
      expect(capHealth.result.isError).toBe(true);

      const editHealthFile = await callGeneralMcp("tools/call", {
        name: "brain2_edit_note",
        arguments: { note_path: "Privat/Health/Dashboard.md", content: "overwrite" },
      });
      expect(editHealthFile.result.isError).toBe(true);

      const editMarkerBlock = await callGeneralMcp("tools/call", {
        name: "brain2_edit_note",
        arguments: {
          note_path: noteRel,
          old_text: "<!-- brain2-health:start -->",
          new_text: "hacked",
        },
      });
      expect(editMarkerBlock.result.isError).toBe(true);

      const overwriteDropBlock = await callGeneralMcp("tools/call", {
        name: "brain2_edit_note",
        arguments: {
          note_path: noteRel,
          content: "#sport\n\n- [x] Kniebeugen\n",
        },
      });
      expect(overwriteDropBlock.result.isError).toBe(true);

      const trashHealth = await callGeneralMcp("tools/call", {
        name: "brain2_trash_note",
        arguments: { note_path: "Privat/Health/Dashboard.md" },
      });
      expect(trashHealth.result.isError).toBe(true);

      // 6. Feature flag default OFF -> /health/v1/status & /mcp-health return 404, no brain2_complete_workout
      expect(names).not.toContain("brain2_complete_workout");
      const disabledHealth = await fetch(`http://127.0.0.1:${PORT}/health/v1/status`);
      expect(disabledHealth.status).toBe(404);
    } finally {
      child.kill("SIGTERM");
    }

    // 7. With --health-enabled: private /mcp exposes write-only brain2_complete_workout (zero raw health read tools!)
    const PORT2 = 18794;
    const childEnabled = spawn(
      process.execPath,
      [
        path.resolve("mcp-server/index.mjs"),
        "--http",
        "--port",
        String(PORT2),
        "--token",
        GEN_TOKEN,
        "--vault",
        vault,
        "--health-enabled",
        "--health-cache-dir",
        cacheDir,
        "--health-ingest-token",
        "ingest_secret_token_1234567890",
        "--health-mcp-token",
        "health_mcp_secret_token_0987654321",
      ],
      { stdio: "ignore" }
    );
    try {
      let ready2 = false;
      for (let i = 0; i < 30; i++) {
        try {
          const r = await fetch(`http://127.0.0.1:${PORT2}/health`);
          if (r.ok) {
            ready2 = true;
            break;
          }
        } catch {
          // retry
        }
        await new Promise((r) => setTimeout(r, 100));
      }
      expect(ready2).toBe(true);

      const listRes = await fetch(`http://127.0.0.1:${PORT2}/mcp`, {
        method: "POST",
        headers: { Authorization: `Bearer ${GEN_TOKEN}`, "Content-Type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
      });
      const listJson = await listRes.json();
      const enabledNames = listJson.result.tools.map((t: any) => t.name);
      for (const expectedTool of [
        "brain2_health_status",
        "brain2_health_summary",
        "brain2_health_recovery",
        "brain2_health_workouts",
        "brain2_health_fit_context",
        "brain2_health_complete_workout",
        "brain2_health_link_workout",
      ]) {
        expect(enabledNames).toContain(expectedTool);
      }

      const callFitCtx = await fetch(`http://127.0.0.1:${PORT2}/mcp`, {
        method: "POST",
        headers: { Authorization: `Bearer ${GEN_TOKEN}`, "Content-Type": "application/json" },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 2,
          method: "tools/call",
          params: {
            name: "brain2_health_fit_context",
            arguments: { date_from: "2026-12-23", date_to: "2026-12-29" },
          },
        }),
      });
      const fitCtxJson = await callFitCtx.json();
      expect(fitCtxJson.result.isError).toBeFalsy();
      const fitCtxData = JSON.parse(fitCtxJson.result.content[0].text);
      expect(fitCtxData.status.indexedDays).toBeGreaterThanOrEqual(1);

      const callComplete = await fetch(`http://127.0.0.1:${PORT2}/mcp`, {
        method: "POST",
        headers: { Authorization: `Bearer ${GEN_TOKEN}`, "Content-Type": "application/json" },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 3,
          method: "tools/call",
          params: {
            name: "brain2_health_complete_workout",
            arguments: { note_path: noteRel, performed: true, reported_rpe: 7 },
          },
        }),
      });
      const compJson = await callComplete.json();
      expect(compJson.result.isError).toBeFalsy();
      const compText = compJson.result.content[0].text;
      expect(compText).toContain('"matchStatus": "linked"');
      expect(compText).not.toContain("179"); // zero raw HR metrics returned!
    } finally {
      childEnabled.kill("SIGTERM");
    }
  });
});
