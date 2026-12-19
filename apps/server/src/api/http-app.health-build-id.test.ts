// #826 验收预写：createHttpApp 的 GET /health。
// AC2：保留 ok / shuttingDown / contractVersion / pid / startedAt 等全部既有字段，并新增 buildId / releaseVersion / releaseSeq 三个字段；
// AC3：既无元数据又无看板静态资源时，三字段安全返回 null；
// AC4：即使请求走 Tailscale（ts.net）名字、挂着看板静态资源，响应 JSON 也不含文件路径、目录片段、主机名或 ts.net 域名。
import { homedir, hostname, tmpdir } from "node:os";
import { CONTRACT_VERSION, parseJson } from "@orca-board/contract";
import { expect, it } from "vitest";
import { z } from "zod";
import { fakeHcExecResult } from "../adapters/herdr-exec-test-fixture.ts";
import type { HerdrClientHandlers, HerdrClientPort } from "../adapters/herdr-types.ts";
import { createNoopLogger } from "../adapters/logger.ts";
import { createSqliteStore } from "../adapters/sqlite-store.ts";
import { createAuthService } from "../service/auth-service.ts";
import { createBoardService } from "../service/board-service.ts";
import { createBoardEventBus } from "../service/event-bus.ts";
import { createHttpApp, type CreateHttpAppOptions } from "./http-app.ts";

const FIXED_PID = 48_260;
const FIXED_STARTED_AT = "2026-12-18T09:00:00.000Z";
// 拼出来的 ts.net 名字，避免源码里出现完整域名字面量。
const PROBE_TS_LABEL = "probe826-node";
const PROBE_TS_HOST = [PROBE_TS_LABEL, "tail826b", "ts", "net"].join(".");
const PROBE_ENTRY_DIR = "assets";
const PROBE_ENTRY_FILE = "index-Probe826x.js";

const HealthSchema = z.looseObject({
  ok: z.boolean(),
  shuttingDown: z.boolean(),
  contractVersion: z.string(),
  pid: z.number(),
  startedAt: z.string(),
});

class EmptyHerdrClient implements HerdrClientPort {
  async start(handlers: HerdrClientHandlers): Promise<void> {
    await handlers.onSnapshot({ source: "initial", seq: 1, terminals: [], machines: [] });
  }
  listTerminals() {
    return Promise.resolve({ terminals: [], hidden_finished: 0, machines: [] });
  }
  listMachines() {
    return Promise.resolve([]);
  }
  execOnMachine() {
    return Promise.resolve(fakeHcExecResult());
  }
  isConnected(): boolean {
    return true;
  }
  close(): Promise<void> {
    return Promise.resolve();
  }
}

function createProbeStaticReader() {
  const encoder = new TextEncoder();
  const indexHtml = `<!doctype html><html><head><script type="module" crossorigin src="/${PROBE_ENTRY_DIR}/${PROBE_ENTRY_FILE}"></script></head><body><div id="root"></div></body></html>\n`;
  return (pathname: string) => {
    if (pathname === "/" || pathname === "/index.html") {
      return { body: encoder.encode(indexHtml), contentType: "text/html; charset=utf-8", cacheControl: "no-cache" };
    }
    if (pathname === `/${PROBE_ENTRY_DIR}/${PROBE_ENTRY_FILE}`) {
      return {
        body: encoder.encode("console.log('probe 826 entry');\n"),
        contentType: "text/javascript; charset=utf-8",
        cacheControl: "public, max-age=31536000, immutable",
      };
    }
    return null;
  };
}

async function createHealthApp(overrides?: Partial<CreateHttpAppOptions>) {
  const store = createSqliteStore({ dbFile: ":memory:", backupsDir: "" });
  const logger = createNoopLogger();
  const authService = createAuthService({ store, logger, credentialFileStore: null, ownerTokenOverride: null });
  authService.ensureOwnerToken();
  const boardService = createBoardService({
    herdrClient: new EmptyHerdrClient(),
    projectResolver: {
      resolveProject: () => Promise.resolve({ kind: "other", id: "other", machineCode: null, name: "other" }),
      lookupRemoteRepo: () => Promise.resolve(null),
      clearCache(): void {
        // no-op
      },
    },
    store,
    eventBus: createBoardEventBus({ store, retentionMaxEvents: 5000, retentionMaxHours: 24 }),
    logger,
    activityThrottleMs: 100,
    crashedAgentRetentionHours: 24,
    machinePollIntervalMs: 60_000,
  });
  await boardService.start();
  const app = createHttpApp({
    authService,
    boardService,
    logger,
    sseHeartbeatSeconds: 20,
    pid: FIXED_PID,
    startedAt: FIXED_STARTED_AT,
    ...(overrides ?? {}),
  });
  const close = async (): Promise<void> => {
    await boardService.stop();
    store.close();
  };
  return { app, close };
}

it("AC2/AC3: /health keeps every existing field and reports buildId/releaseVersion/releaseSeq as null when neither release metadata nor board static assets are mounted", async () => {
  const { app, close } = await createHealthApp();
  try {
    const res = await app.request("http://127.0.0.1:47821/health");
    expect(res.status).toBe(200);
    const body = parseJson(await res.text(), HealthSchema);
    expect(body).toMatchObject({
      ok: true,
      shuttingDown: false,
      contractVersion: CONTRACT_VERSION,
      pid: FIXED_PID,
      startedAt: FIXED_STARTED_AT,
    });
    expect({ buildId: body["buildId"], releaseVersion: body["releaseVersion"], releaseSeq: body["releaseSeq"] }).toEqual({
      buildId: null,
      releaseVersion: null,
      releaseSeq: null,
    });
    expect(Object.keys(body)).toEqual(expect.arrayContaining(["buildId", "releaseVersion", "releaseSeq"]));
  } finally {
    await close();
  }
});

it("AC4: /health over a ts.net Host with board assets mounted contains no path, directory fragment, host name or ts.net domain", async () => {
  const { app, close } = await createHealthApp({
    allowedHosts: [PROBE_TS_HOST],
    getTailscaleHostStatus: () => ({ status: "ready" }),
    readBoardStaticAsset: createProbeStaticReader(),
  });
  try {
    const res = await app.request(`http://${PROBE_TS_HOST}/health`, { headers: { host: PROBE_TS_HOST } });
    expect(res.status).toBe(200);
    const text = await res.text();
    const body = parseJson(text, HealthSchema);
    expect(Object.keys(body)).toEqual(expect.arrayContaining(["buildId", "releaseVersion", "releaseSeq"]));
    const lowered = text.toLowerCase();
    for (const forbidden of [".ts.net", PROBE_TS_LABEL, `/${PROBE_ENTRY_DIR}/`, hostname(), homedir(), tmpdir(), process.cwd()]) {
      expect(lowered, `/health must not contain ${JSON.stringify(forbidden)}`).not.toContain(forbidden.toLowerCase());
    }
    expect(JSON.stringify(body["buildId"] ?? null)).not.toMatch(/[/\\]/u);
  } finally {
    await close();
  }
});
