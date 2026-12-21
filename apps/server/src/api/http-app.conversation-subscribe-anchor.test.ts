import { appendFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  CONTRACT_VERSION,
  CONTRACT_VERSION_HEADER,
  ConversationSessionIdSchema,
  LOCAL_MACHINE_CODE,
  ProjectIdSchema,
} from "@orca-board/contract";
import { afterEach, expect, it } from "vitest";
import { fakeHcExecResult } from "../adapters/herdr-exec-test-fixture.ts";
import type { HerdrClientHandlers, HerdrClientPort, HerdrTerminal } from "../adapters/herdr-types.ts";
import { createLocalFileSliceReader, type FileSliceReaderPort } from "../adapters/local-file-slice-reader.ts";
import { createNoopLogger } from "../adapters/logger.ts";
import { PerMachineSerialQueue } from "../adapters/remote-file-slice-reader.ts";
import { createSqliteStore } from "../adapters/sqlite-store.ts";
import { createAuthService } from "../service/auth-service.ts";
import { createBoardService } from "../service/board-service.ts";
import { createConversationService } from "../service/conversation-service.ts";
import { createBoardEventBus } from "../service/event-bus.ts";
import { createHttpApp } from "./http-app.ts";

const CONV_EVENTS_PATH = "/api/agents/m1%3At1/conversation/events";
const CONV_GET_PATH = "/api/agents/m1%3At1/conversation";
const CREATED_MS = Date.parse("2026-12-20T12:00:00.000Z");
const cleanups: Array<() => Promise<void>> = [];

afterEach(async () => {
  while (cleanups.length > 0) await cleanups.pop()?.();
});

function createFakeHerdr(workDir: string) {
  let handlersRef: HerdrClientHandlers | null = null;
  let seq = 1;
  const terminals: readonly HerdrTerminal[] = [{
    address: "t1", name: "claude-main", parent: null, labels: {}, argv: ["claude"], cwd: workDir,
    state: "live", created_ms: CREATED_MS, title: "", turn: 1, reported: true, pid: process.pid, cols: 120, rows: 40,
    status: { state: "working", app: "claude-code", msg: "initial" }, status_ms: CREATED_MS,
    foreground: { pid: process.pid, name: "claude", argv: ["claude"], cwd: workDir },
  }];
  const client: HerdrClientPort = {
    start: async (h) => { handlersRef = h; await h.onSnapshot({ source: "initial", seq, terminals, machines: [] }); },
    listTerminals: () => Promise.resolve({ terminals: [...terminals], hidden_finished: 0, machines: [] }),
    listMachines: () => Promise.resolve([]),
    execOnMachine: () => Promise.resolve(fakeHcExecResult()),
    isConnected: () => true,
    close: () => Promise.resolve(),
  };
  return {
    client,
    nudge: async (): Promise<void> => {
      if (handlersRef === null) return;
      seq += 1;
      await handlersRef.onEvent({
        seq, type: "status", terminal: "t1",
        data: { status: { state: "working", app: "claude-code", msg: `tick-${String(seq)}` }, reported: true, status_ms: CREATED_MS + seq },
      });
    },
  };
}

function createGatedTailReader(transcriptPath: string, holdFirstReadTail: boolean) {
  const baseReader = createLocalFileSliceReader();
  const tailStarted = Promise.withResolvers<undefined>();
  const tailGate = Promise.withResolvers<undefined>();
  let tailHeld = holdFirstReadTail;
  let tailCompleted = false;
  const reader: FileSliceReaderPort = {
    statFile: (p) => baseReader.statFile(p),
    readRange: (p, off, len) => baseReader.readRange(p, off, len),
    readTail: async (p, max) => {
      if (tailHeld && p === transcriptPath) {
        tailHeld = false;
        tailStarted.resolve(undefined);
        await tailGate.promise;
      }
      const res = await baseReader.readTail(p, max);
      if (p === transcriptPath) tailCompleted = true;
      return res;
    },
  };
  return {
    reader,
    tailStarted: tailStarted.promise,
    releaseTail: () => { tailGate.resolve(undefined); },
    isTailCompleted: () => tailCompleted,
  };
}

function buildHarness(options: { readonly holdFirstReadTail: boolean }) {
  const root = mkdtempSync(join(tmpdir(), "orca-conv-anchor-"));
  const workDir = join(root, "work");
  mkdirSync(workDir, { recursive: true });
  const transcriptPath = join(root, "sess.jsonl");
  writeFileSync(transcriptPath, `${JSON.stringify({ type: "assistant", message: { content: [{ type: "text", text: "SEED_MSG" }] } })}\n`, "utf8");

  const now = (): Date => new Date(CREATED_MS);
  const store = createSqliteStore({ dbFile: ":memory:", backupsDir: "" });
  const logger = createNoopLogger();
  const authService = createAuthService({ store, logger, credentialFileStore: null, ownerTokenOverride: null, now });
  const ownerToken = authService.ensureOwnerToken();
  const eventBus = createBoardEventBus({ store, retentionMaxEvents: 500, retentionMaxHours: 24, now });
  const herdr = createFakeHerdr(workDir);
  const projectResolver = {
    resolveProject: () => Promise.resolve({ kind: "local" as const, id: ProjectIdSchema.parse("local:m1:0123456789abcdef"), machineCode: LOCAL_MACHINE_CODE, name: "demo" }),
    lookupRemoteRepo: () => Promise.resolve(null),
    clearCache: () => undefined,
  };
  const boardService = createBoardService({
    herdrClient: herdr.client, projectResolver, store, eventBus, logger,
    activityThrottleMs: 100, crashedAgentRetentionHours: 24, machinePollIntervalMs: 60_000, now,
  });
  const gatedTail = createGatedTailReader(transcriptPath, options.holdFirstReadTail);
  const sessionLocator = {
    locate: () => Promise.resolve({
      kind: "located" as const,
      session: {
        provider: "claude_code" as const,
        sessionId: ConversationSessionIdSchema.parse("sess-1"),
        filePath: transcriptPath,
        fullFilePath: null,
        fileExists: true,
      },
    }),
  };
  const conversationService = createConversationService({
    boardService, herdrClient: herdr.client, store, logger,
    remoteQueue: new PerMachineSerialQueue(), remoteExecTimeoutSeconds: 5,
    localFileReader: gatedTail.reader, now, sessionLocator,
  });
  const app = createHttpApp({ authService, boardService, conversationService, logger, sseHeartbeatSeconds: 20 });

  cleanups.push(async () => {
    gatedTail.releaseTail();
    conversationService.close();
    await boardService.stop();
    store.close();
    rmSync(root, { recursive: true, force: true });
  });

  return { app, ownerToken, transcriptPath, boardService, nudge: herdr.nudge, ...gatedTail };
}

async function readUntilMatch(reader: ReadableStreamDefaultReader<Uint8Array>, needle: string): Promise<string> {
  const dec = new TextDecoder();
  let buf = "";
  for (;;) {
    const chunk = await reader.read();
    if (chunk.done) break;
    buf += dec.decode(chunk.value, { stream: true });
    if (buf.includes(needle)) return buf;
  }
  return buf;
}

it("anchors initial tail EOF cursor before HTTP 200 SSE response so messages written right after GET are never swallowed", async () => {
  const h = buildHarness({ holdFirstReadTail: true });
  await h.boardService.start();

  const ac = new AbortController();
  let sseResolved = false;
  const ssePromise = Promise.resolve(h.app.request(CONV_EVENTS_PATH, {
    headers: { [CONTRACT_VERSION_HEADER]: CONTRACT_VERSION, authorization: `Bearer ${h.ownerToken}`, accept: "text/event-stream" },
    signal: ac.signal,
  })).then((res) => {
    sseResolved = true;
    return res;
  });

  await h.tailStarted;
  await Promise.resolve();
  expect(sseResolved).toBe(false);
  expect(h.isTailCompleted()).toBe(false);

  h.releaseTail();
  const sseRes = await ssePromise;
  expect(sseRes.status).toBe(200);
  expect(h.isTailCompleted()).toBe(true);

  const getRes = await h.app.request(CONV_GET_PATH, {
    headers: { [CONTRACT_VERSION_HEADER]: CONTRACT_VERSION, authorization: `Bearer ${h.ownerToken}` },
  });
  expect(getRes.status).toBe(200);
  expect(await getRes.text()).toContain("SEED_MSG");

  appendFileSync(
    h.transcriptPath,
    `${JSON.stringify({ type: "assistant", message: { content: [{ type: "text", text: "LIVE_AFTER_SUBSCRIBE_ANCHOR" }] } })}\n`,
    "utf8",
  );
  await h.nudge();

  if (sseRes.body === null) throw new Error("expected SSE body");
  const reader = sseRes.body.getReader();
  try {
    const payload = await readUntilMatch(reader, "LIVE_AFTER_SUBSCRIBE_ANCHOR");
    expect(payload).toContain("LIVE_AFTER_SUBSCRIBE_ANCHOR");
  } finally {
    ac.abort();
    await reader.cancel();
  }
});

it("unblocks cleanly without hanging when client aborts while waiting for initial tail anchor", async () => {
  const h = buildHarness({ holdFirstReadTail: true });
  await h.boardService.start();

  const ac = new AbortController();
  const ssePromise = Promise.resolve(h.app.request(CONV_EVENTS_PATH, {
    headers: { [CONTRACT_VERSION_HEADER]: CONTRACT_VERSION, authorization: `Bearer ${h.ownerToken}`, accept: "text/event-stream" },
    signal: ac.signal,
  }));

  await h.tailStarted;
  ac.abort();
  const res = await ssePromise;
  expect(res.status).toBe(200);
  expect(await res.text()).not.toContain("data:");
});
