import { brotliDecompressSync, gunzipSync } from "node:zlib";
import {
  AgentIdSchema, CONTRACT_VERSION, CONTRACT_VERSION_HEADER, ConversationBlockIdSchema, ConversationSessionIdSchema,
  GetConversationOutputSchema, deriveLocalProjectId, parseJson,
  type ConversationEvent, type GetConversationOutput,
} from "@orca-board/contract";
import { afterEach, expect, it } from "vitest";
import { z } from "zod";
import { createNoopLogger } from "../adapters/logger.ts";
import { createSqliteStore } from "../adapters/sqlite-store.ts";
import { createAuthService } from "../service/auth-service.ts";
import { createBoardService } from "../service/board-service.ts";
import type { ConversationService } from "../service/conversation-service.ts";
import { createBoardEventBus } from "../service/event-bus.ts";
import { EmptyHerdrClient } from "../testing/http-app-tailscale-test-fixture.ts";
import { createHttpApp } from "./http-app.ts";

const AGENT_ID = AgentIdSchema.parse("m1:t1");
const SESSION_ID = ConversationSessionIdSchema.parse("sess-compress-1");
const CONVERSATION_PATH = "/api/agents/m1%3At1/conversation";
const CONVERSATION_EVENTS_PATH = "/api/agents/m1%3At1/conversation/events";
const LARGE_JSON_MIN_BYTES = 10 * 1024;
const SMALL_JSON_MAX_BYTES = 512;
const cleanups: Array<() => Promise<void>> = [];

afterEach(async () => {
  while (cleanups.length > 0) await cleanups.pop()?.();
});

function buildLargeConversationPage(): GetConversationOutput {
  const blocks = [...Array.from({ length: 60 }).keys()].map((i) => {
    const text = `第 ${String(i)} 段回复：检查 apps/server/src/api/http-app.ts 第 ${String(i * 7)} 行，`
      + `构建状态 build-${String(i % 5)} 通过，下一步运行 pnpm run check 并汇报结果。`.repeat(4);
    const base = {
      id: ConversationBlockIdSchema.parse(`blk-${String(i)}`), sessionId: SESSION_ID,
      timestamp: `2026-12-20T08:${String(i % 60).padStart(2, "0")}:00.000Z`, text, truncated: false, outputId: null,
    };
    return i % 2 === 0
      ? { ...base, kind: "owner_message" as const, imageCount: 0 }
      : { ...base, kind: "assistant_reply" as const, isError: false };
  });
  return {
    mode: "conversation", agentId: AGENT_ID, serverTime: "2026-12-20T09:00:00.000Z", conversationSeq: 42,
    hasPreviousSessions: false, sessionId: SESSION_ID, isCurrentSession: true, blocks, olderCursor: null, hasMoreOlder: false,
  };
}

function waitForAbort(signal: AbortSignal | undefined): Promise<void> {
  return new Promise<void>((resolve) => {
    if (signal === undefined || signal.aborted) {
      resolve();
      return;
    }
    signal.addEventListener("abort", () => { resolve(); }, { once: true });
  });
}

async function* idleConversationStream(signal: AbortSignal | undefined): AsyncGenerator<ConversationEvent, void, void> {
  await waitForAbort(signal);
  yield* [];
}

function createPageConversationService(page: GetConversationOutput): ConversationService {
  const notFound = { ok: false, code: "AGENT_NOT_FOUND", agentId: page.agentId } as const;
  return {
    getConversation: () => Promise.resolve({ ok: true, output: page }),
    listSessions: () => Promise.resolve(notFound),
    getOutput: () => Promise.resolve(notFound),
    subscribeConversation: (...args) => ({ ok: true, stream: idleConversationStream(args[2]) }),
    capturePreSendWatermark: () =>
      Promise.resolve({ sessionId: null, byteOffset: null, liveSessionVanished: false, remoteForegroundDead: false }),
    registerPendingOutboundMessage: () => undefined,
    untrackOutboundMessage: () => undefined,
    nudgeAfterSend: () => undefined,
    trackOutboundMessage: () => undefined,
    close: () => undefined,
  };
}

interface CompressionFixture {
  readonly page: GetConversationOutput;
  get(path: string, acceptEncoding?: string): Promise<Response>;
  openStream(path: string, acceptEncoding: string): Promise<Response>;
}

async function createCompressionFixture(): Promise<CompressionFixture> {
  const store = createSqliteStore({ dbFile: ":memory:", backupsDir: "" });
  const logger = createNoopLogger();
  const authService = createAuthService({ store, logger, credentialFileStore: null, ownerTokenOverride: null });
  const ownerToken = authService.ensureOwnerToken();
  const boardService = createBoardService({
    herdrClient: new EmptyHerdrClient(),
    projectResolver: {
      resolveProject: (input) => Promise.resolve({
        kind: "local", id: deriveLocalProjectId(input.machineCode, input.cwd), machineCode: input.machineCode, name: "app",
      }),
      lookupRemoteRepo: () => Promise.resolve(null),
      clearCache(): void { /* nothing cached in this fake */ },
    },
    store, logger, activityThrottleMs: 100, crashedAgentRetentionHours: 24, machinePollIntervalMs: 60_000,
    eventBus: createBoardEventBus({ store, retentionMaxEvents: 500, retentionMaxHours: 24 }),
  });
  await boardService.start();
  const page = buildLargeConversationPage();
  const app = createHttpApp({
    authService, boardService, logger, sseHeartbeatSeconds: 20, conversationService: createPageConversationService(page),
  });
  const streams: Array<{ readonly ac: AbortController; readonly res: Response }> = [];
  cleanups.push(async () => {
    for (const s of streams) {
      await s.res.body?.cancel();
      s.ac.abort();
    }
    await boardService.stop();
    store.close();
  });
  const apiHeaders = { [CONTRACT_VERSION_HEADER]: CONTRACT_VERSION, authorization: `Bearer ${ownerToken}` };
  const withEncoding = (acceptEncoding: string | undefined): Record<string, string> =>
    acceptEncoding === undefined ? apiHeaders : { ...apiHeaders, "accept-encoding": acceptEncoding };
  return {
    page,
    get: async (path, acceptEncoding) => app.request(path, { headers: withEncoding(acceptEncoding) }),
    openStream: async (path, acceptEncoding) => {
      const ac = new AbortController();
      const res = await app.request(path, {
        headers: { ...withEncoding(acceptEncoding), accept: "text/event-stream" }, signal: ac.signal,
      });
      streams.push({ ac, res });
      return res;
    },
  };
}

async function readBytes(res: Response): Promise<Uint8Array> {
  return new Uint8Array(await res.arrayBuffer());
}

function decodeText(bytes: Uint8Array): string {
  return new TextDecoder().decode(bytes);
}

function varyTokens(res: Response): string[] {
  return (res.headers.get("vary") ?? "")
    .split(",")
    .map((token) => token.trim().toLowerCase())
    .filter((token) => token !== "");
}

async function readUncompressedConversation(fx: CompressionFixture): Promise<Uint8Array> {
  const res = await fx.get(CONVERSATION_PATH);
  expect(res.status).toBe(200);
  expect(res.headers.get("content-type") ?? "").toContain("application/json");
  expect(res.headers.get("content-encoding")).toBeNull();
  const raw = await readBytes(res);
  expect(raw.byteLength).toBeGreaterThanOrEqual(LARGE_JSON_MIN_BYTES);
  expect(parseJson(decodeText(raw), GetConversationOutputSchema)).toEqual(fx.page);
  return raw;
}

async function expectLargeJsonCompressedAs(fx: CompressionFixture, acceptEncoding: string, encoding: "br" | "gzip"): Promise<void> {
  const res = await fx.get(CONVERSATION_PATH, acceptEncoding);
  expect(res.status).toBe(200);
  expect(res.headers.get("content-encoding")).toBe(encoding);
}

it("[AC-1] 带 Accept-Encoding: gzip 请求大对话首屏：返回 gzip，Vary 含 Accept-Encoding，长度为压缩后字节数，解压后逐字节一致且更小", async () => {
  const fx = await createCompressionFixture();
  const raw = await readUncompressedConversation(fx);

  const res = await fx.get(CONVERSATION_PATH, "gzip");
  expect(res.status).toBe(200);
  expect(res.headers.get("content-encoding")).toBe("gzip");
  expect(varyTokens(res)).toContain("accept-encoding");
  const compressed = await readBytes(res);
  expect(res.headers.get("content-length")).toBe(String(compressed.byteLength));
  expect(compressed.byteLength).toBeLessThan(raw.byteLength);

  const restored = new Uint8Array(gunzipSync(compressed));
  expect(restored.byteLength).toBe(raw.byteLength);
  expect(decodeText(restored)).toBe(decodeText(raw));
  expect(Buffer.compare(Buffer.from(restored), Buffer.from(raw))).toBe(0);
});

it("[AC-1] 带 Accept-Encoding: br, gzip 请求同一大对话首屏：优先返回 br，Vary 含 Accept-Encoding，解压后逐字节一致且体积显著缩小", async () => {
  const fx = await createCompressionFixture();
  const raw = await readUncompressedConversation(fx);

  const res = await fx.get(CONVERSATION_PATH, "br, gzip");
  expect(res.status).toBe(200);
  expect(res.headers.get("content-encoding")).toBe("br");
  expect(varyTokens(res)).toContain("accept-encoding");
  const compressed = await readBytes(res);
  expect(res.headers.get("content-length")).toBe(String(compressed.byteLength));
  expect(compressed.byteLength).toBeLessThan(raw.byteLength / 2);

  const restored = new Uint8Array(brotliDecompressSync(compressed));
  expect(restored.byteLength).toBe(raw.byteLength);
  expect(decodeText(restored)).toBe(decodeText(raw));
  expect(Buffer.compare(Buffer.from(restored), Buffer.from(raw))).toBe(0);
});

it.each([
  { label: "不带 Accept-Encoding", acceptEncoding: undefined },
  { label: "带 Accept-Encoding: identity", acceptEncoding: "identity" },
  { label: "带 Accept-Encoding: gzip;q=0, br;q=0", acceptEncoding: "gzip;q=0, br;q=0" },
])("[AC-2] $label 请求大对话首屏：不含 content-encoding，返回未压缩原始 JSON", async ({ acceptEncoding }) => {
  const fx = await createCompressionFixture();
  await expectLargeJsonCompressedAs(fx, "gzip", "gzip");
  const raw = await readUncompressedConversation(fx);

  const res = await fx.get(CONVERSATION_PATH, acceptEncoding);
  expect(res.status).toBe(200);
  expect(res.headers.get("content-encoding")).toBeNull();
  expect(res.headers.get("content-type") ?? "").toContain("application/json");
  const body = await readBytes(res);
  expect(body.byteLength).toBe(raw.byteLength);
  expect(decodeText(body)).toBe(decodeText(raw));
  expect(parseJson(decodeText(body), GetConversationOutputSchema)).toEqual(fx.page);
});

it.each([
  { label: "看板事件流 GET /api/events", path: "/api/events" },
  { label: "对话事件流 GET /api/agents/{id}/conversation/events", path: CONVERSATION_EVENTS_PATH },
])("[AC-3] $label 带 Accept-Encoding: br, gzip：不设 content-encoding，cache-control 保持 no-cache, no-transform", async ({ path }) => {
  const fx = await createCompressionFixture();
  await expectLargeJsonCompressedAs(fx, "br, gzip", "br");

  const res = await fx.openStream(path, "br, gzip");
  expect(res.status).toBe(200);
  expect(res.headers.get("content-type") ?? "").toContain("text/event-stream");
  expect(res.headers.get("content-encoding")).toBeNull();
  const cacheControl = (res.headers.get("cache-control") ?? "").toLowerCase();
  expect(cacheControl).toContain("no-cache");
  expect(cacheControl).toContain("no-transform");
});

it.each([
  { label: "健康检查 GET /health", path: "/health" },
  { label: "空看板 GET /api/agents", path: "/api/agents" },
])("[AC-3] $label 小 JSON 带 Accept-Encoding: br, gzip：不被强制压缩", async ({ path }) => {
  const fx = await createCompressionFixture();
  await expectLargeJsonCompressedAs(fx, "br, gzip", "br");

  const plain = await fx.get(path);
  expect(plain.status).toBe(200);
  const plainBytes = await readBytes(plain);
  expect(plainBytes.byteLength).toBeLessThan(SMALL_JSON_MAX_BYTES);

  const res = await fx.get(path, "br, gzip");
  expect(res.status).toBe(200);
  expect(res.headers.get("content-type") ?? "").toContain("application/json");
  expect(res.headers.get("content-encoding")).toBeNull();
  const body = await readBytes(res);
  expect(body.byteLength).toBeLessThan(SMALL_JSON_MAX_BYTES);
  expect(parseJson(decodeText(body), z.unknown())).toBeDefined();
});
