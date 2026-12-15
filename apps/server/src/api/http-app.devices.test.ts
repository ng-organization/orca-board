import { appendFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  AgentIdSchema, CONTRACT_VERSION, CONTRACT_VERSION_HEADER, ConversationSessionIdSchema,
  CreatePairingOutputSchema, ExchangePairingOutputSchema, LOCAL_MACHINE_CODE,
  ListDevicesOutputSchema, ProjectIdSchema, RevokeDeviceOutputSchema, parseJson,
  type ExchangePairingOutput,
} from "@orca-board/contract";
import { afterEach, expect, it } from "vitest";
import { z } from "zod";
import { fakeHcExecResult } from "../adapters/herdr-exec-test-fixture.ts";
import type {
  HerdrAttachSession, HerdrAttachStreamHandlers, HerdrClientHandlers, HerdrClientPort, HerdrTerminal,
} from "../adapters/herdr-types.ts";
import { createLocalFileSliceReader, type FileSliceReaderPort } from "../adapters/local-file-slice-reader.ts";
import { createNoopLogger } from "../adapters/logger.ts";
import { PerMachineSerialQueue } from "../adapters/remote-file-slice-reader.ts";
import { createSqliteStore } from "../adapters/sqlite-store.ts";
import { createAuthService } from "../service/auth-service.ts";
import { createBoardService } from "../service/board-service.ts";
import { createConversationService } from "../service/conversation-service.ts";
import { createBoardEventBus } from "../service/event-bus.ts";
import { createHttpApp } from "./http-app.ts";

const EVENTS_PATH = "/events";
const CONV_PATH = "/agents/m1%3At1/conversation/events";
const SCREEN_PATH = "/terminals/m1%3At3/screen/stream";
const cleanups: Array<() => Promise<void>> = [];

afterEach(async () => {
  while (cleanups.length > 0) await cleanups.pop()?.();
});

class InMemorySseReader {
  rawText = "";
  ended = false;
  endedAt: number | null = null;
  pumpError: Error | null = null;
  private readonly ac = new AbortController();
  private readonly listeners = new Set<() => void>();
  private reader: ReadableStreamDefaultReader<Uint8Array> | undefined;

  async open(app: ReturnType<typeof createHttpApp>, path: string, token: string): Promise<number> {
    const res = await app.request(`/api${path}`, {
      headers: { [CONTRACT_VERSION_HEADER]: CONTRACT_VERSION, authorization: `Bearer ${token}`, accept: "text/event-stream" },
      signal: this.ac.signal,
    });
    if (res.status === 200 && res.body !== null) {
      this.reader = res.body.getReader();
      this.pump(this.reader).catch((err: unknown) => {
        this.pumpError = err instanceof Error ? err : new Error("SSE stream pump failed");
        this.notify();
      });
    }
    return res.status;
  }

  private async pump(reader: ReadableStreamDefaultReader<Uint8Array>): Promise<void> {
    const dec = new TextDecoder();
    try {
      for (;;) {
        const chunk = await reader.read();
        if (chunk.done) break;
        this.rawText += dec.decode(chunk.value, { stream: true });
        this.notify();
      }
    } catch (err: unknown) {
      if (!this.ac.signal.aborted) throw err;
    } finally {
      this.ended = true;
      this.endedAt = performance.now();
      this.notify();
    }
  }

  waitFor(pred: () => boolean): Promise<void> {
    if (pred()) return Promise.resolve();
    return new Promise<void>((resolve, reject) => {
      const onTick = (): void => {
        if (this.pumpError !== null) {
          this.listeners.delete(onTick);
          reject(this.pumpError);
          return;
        }
        if (pred()) { this.listeners.delete(onTick); resolve(); }
      };
      this.listeners.add(onTick);
    });
  }

  async close(): Promise<void> {
    this.ac.abort();
    await this.reader?.cancel();
  }

  private notify(): void { for (const fn of [...this.listeners]) fn(); }
}

interface FakeAttachState { handlers: HerdrAttachStreamHandlers | null; closed: boolean }

function buildFakeHerdr(workDir: string, createdMs: number) {
  const attaches = new Set<FakeAttachState>();
  let handlersRef: HerdrClientHandlers | null = null;
  let seq = 1;
  const terminals: readonly HerdrTerminal[] = [
    {
      address: "t1", name: "claude-main", parent: null, labels: {}, argv: ["claude"], cwd: workDir,
      state: "live", created_ms: createdMs, title: "", turn: 1, reported: true, pid: process.pid, cols: 120, rows: 40,
      status: { state: "working", app: "claude-code", msg: "initial" }, status_ms: createdMs,
      foreground: { pid: process.pid, name: "claude", argv: ["claude"], cwd: workDir },
    },
    {
      address: "t3", name: "shell", parent: null, labels: {}, argv: ["zsh"], cwd: workDir,
      state: "live", created_ms: createdMs + 1, title: "zsh", turn: 0, reported: false, pid: process.pid + 1,
      cols: 120, rows: 40, status: null, foreground: { pid: process.pid + 2, name: "zsh", argv: ["zsh"], cwd: workDir },
    },
  ];
  const client: HerdrClientPort = {
    start: async (h) => { handlersRef = h; await h.onSnapshot({ source: "initial", seq, terminals, machines: [] }); },
    listTerminals: () => Promise.resolve({ terminals: [...terminals], hidden_finished: 0, machines: [] }),
    listMachines: () => Promise.resolve([]),
    execOnMachine: () => Promise.resolve(fakeHcExecResult()),
    attachTerminalObserve: () => {
      const entry: FakeAttachState = { handlers: null, closed: false };
      attaches.add(entry);
      const sess: HerdrAttachSession = {
        cols: 120, rows: 40, state: "live",
        bind: (h) => { entry.handlers = h; },
        sendCredit: () => undefined,
        close: () => { entry.closed = true; attaches.delete(entry); },
      };
      return Promise.resolve(sess);
    },
    isConnected: () => true,
    close: () => Promise.resolve(),
  };
  return {
    client,
    openAttachCount: () => attaches.size,
    emitBoardChange: async (msg: string) => {
      if (handlersRef === null) return;
      seq += 1;
      await handlersRef.onEvent({ seq, type: "status", terminal: "t1", data: { status: { state: "working", app: "claude-code", msg }, reported: true, status_ms: createdMs + seq } });
    },
    pushScreen: (text: string) => {
      const buf = Buffer.from(text, "utf8");
      for (const a of attaches) if (!a.closed && a.handlers !== null) a.handlers.onData(buf);
    },
  };
}

function createTailReadyReader(transcriptPath: string): { readonly reader: FileSliceReaderPort; readonly waitReady: () => Promise<void> } {
  const base = createLocalFileSliceReader();
  let ready = false;
  const waiters = new Set<() => void>();
  return {
    reader: {
      statFile: (p) => base.statFile(p),
      readRange: (p, off, len) => base.readRange(p, off, len),
      readTail: async (p, max) => {
        const res = await base.readTail(p, max);
        if (p === transcriptPath && !ready) { ready = true; for (const w of [...waiters]) w(); waiters.clear(); }
        return res;
      },
    },
    waitReady: () => ready ? Promise.resolve() : new Promise<void>((resolve) => { waiters.add(resolve); }),
  };
}

function makeApiCaller(app: ReturnType<typeof createHttpApp>) {
  return async (method: string, path: string, opts?: { readonly token?: string; readonly body?: unknown }) => {
    const headers: Record<string, string> = { [CONTRACT_VERSION_HEADER]: CONTRACT_VERSION };
    if (opts?.token !== undefined) headers["authorization"] = `Bearer ${opts.token}`;
    const hasBody = opts?.body !== undefined || method === "POST";
    if (hasBody) headers["content-type"] = "application/json";
    const res = await app.request(`/api${path}`, { method, headers, ...(hasBody ? { body: JSON.stringify(opts?.body ?? {}) } : {}) });
    return { status: res.status, text: await res.text() };
  };
}

async function createDevicesTestHarness() {
  const root = mkdtempSync(join(tmpdir(), "orca-devices-unit-"));
  const workDir = join(root, "work");
  mkdirSync(workDir, { recursive: true });
  const transcriptPath = join(root, "sess.jsonl");
  writeFileSync(transcriptPath, `${JSON.stringify({ type: "user", message: { content: "seed" } })}\n`, "utf8");

  let nowMs = Date.parse("2026-12-15T12:00:00.000Z");
  const clock = { now: () => new Date(nowMs), advance: (ms: number) => { nowMs += ms; } };
  const store = createSqliteStore({ dbFile: ":memory:", backupsDir: "" });
  const logger = createNoopLogger();
  const authService = createAuthService({ store, logger, credentialFileStore: null, ownerTokenOverride: null, now: clock.now });
  const ownerToken = authService.ensureOwnerToken();
  const eventBus = createBoardEventBus({ store, retentionMaxEvents: 500, retentionMaxHours: 24, now: clock.now });
  authService.onDeviceRevoked((id) => { eventBus.closeSubscribersForDevice(id); });
  const herdr = buildFakeHerdr(workDir, nowMs);
  const projectResolver = {
    resolveProject: () => Promise.resolve({ kind: "local" as const, id: ProjectIdSchema.parse("local:m1:0123456789abcdef"), machineCode: LOCAL_MACHINE_CODE, name: "demo" }),
    lookupRemoteRepo: () => Promise.resolve(null),
    clearCache: () => undefined,
  };
  const boardService = createBoardService({ herdrClient: herdr.client, projectResolver, store, eventBus, logger, activityThrottleMs: 100, crashedAgentRetentionHours: 24, machinePollIntervalMs: 60_000, now: clock.now });
  await boardService.start();
  const tailReader = createTailReadyReader(transcriptPath);
  const sessionLocator = {
    locate: (t: { readonly rootPid: number | null }) => Promise.resolve(t.rootPid === process.pid
      ? { kind: "located" as const, session: { provider: "claude_code" as const, sessionId: ConversationSessionIdSchema.parse("sess-1"), filePath: transcriptPath, fullFilePath: null, fileExists: true } }
      : { kind: "empty" as const }),
  };
  const conversationService = createConversationService({ boardService, herdrClient: herdr.client, store, logger, remoteQueue: new PerMachineSerialQueue(), remoteExecTimeoutSeconds: 5, localFileReader: tailReader.reader, now: clock.now, sessionLocator });
  const app = createHttpApp({ authService, boardService, conversationService, logger, sseHeartbeatSeconds: 20 });
  const api = makeApiCaller(app);

  cleanups.push(async () => { conversationService.close(); await boardService.stop(); authService.flushDeviceUsage(); store.close(); rmSync(root, { recursive: true, force: true }); });

  return {
    app, api, clock, store, authService, ownerToken, herdr, waitTailReady: tailReader.waitReady,
    pairDevice: async (deviceName: string): Promise<ExchangePairingOutput> => {
      const created = parseJson((await api("POST", "/pairing", { token: ownerToken, body: { deviceName } })).text, CreatePairingOutputSchema);
      clock.advance(1_100);
      return parseJson((await api("POST", "/pairing/exchange", { body: { kind: "one_time_code", code: created.code } })).text, ExchangePairingOutputSchema);
    },
    appendTranscript: async (text: string) => {
      appendFileSync(transcriptPath, `${JSON.stringify({ type: "user", message: { content: text } })}\n`, "utf8");
      await herdr.emitBoardChange(`conv:${text}`);
    },
  };
}

function readCode(res: { readonly status: number; readonly text: string }) {
  return { status: res.status, code: parseJson(res.text, z.looseObject({ code: z.string() })).code };
}

it("lists unrevoked devices with currentDeviceId, enforces 401/403 RBAC and 404 DEVICE_NOT_FOUND, and updates lastUsedAt within 60s", async () => {
  const h = await createDevicesTestHarness();
  expect(parseJson((await h.api("GET", "/devices", { token: h.ownerToken })).text, ListDevicesOutputSchema)).toEqual({
    serverTime: h.clock.now().toISOString(), currentDeviceId: null, devices: [],
  });

  const devA = await h.pairDevice("Phone Alpha");
  const devB = await h.pairDevice("Tablet Beta");

  const roleTok = h.authService.issueCredential({ kind: "role", role: "worker", machineCode: LOCAL_MACHINE_CODE, projectId: ProjectIdSchema.parse("local:m1:0123456789abcdef"), workGroupId: "m1:wg1", issueNumber: 571 }).token;
  const hookTok = h.authService.issueCredential({ kind: "standalone_agent", machineCode: LOCAL_MACHINE_CODE, agentId: AgentIdSchema.parse("m1:t1") }).token;
  for (const [tok, code, status] of [[undefined, "UNAUTHORIZED", 401], [`orca_${"0".repeat(43)}`, "UNAUTHORIZED", 401], [roleTok, "FORBIDDEN", 403], [hookTok, "FORBIDDEN", 403]] as const) {
    expect(readCode(await h.api("GET", "/devices", tok !== undefined ? { token: tok } : {}))).toEqual({ status, code });
    expect(readCode(await h.api("DELETE", `/devices/${encodeURIComponent(devA.device.id)}`, tok !== undefined ? { token: tok } : {}))).toEqual({ status, code });
  }

  expect(parseJson((await h.api("GET", "/devices", { token: h.ownerToken })).text, ListDevicesOutputSchema).currentDeviceId).toBeNull();
  expect(parseJson((await h.api("GET", "/devices", { token: devA.token })).text, ListDevicesOutputSchema).currentDeviceId).toBe(devA.device.id);

  h.clock.advance(10_000);
  const burstIso = h.clock.now().toISOString();
  expect((await h.api("GET", "/agents", { token: devA.token })).status).toBe(200);
  const listedBurst = parseJson((await h.api("GET", "/devices", { token: h.ownerToken })).text, ListDevicesOutputSchema);
  expect(listedBurst.devices.find((d) => d.id === devA.device.id)?.lastUsedAt).toBe(burstIso);
  expect(listedBurst.devices.find((d) => d.id === devB.device.id)?.lastUsedAt).toBe(devB.device.pairedAt);

  h.clock.advance(600_000);
  const sseIso = h.clock.now().toISOString();
  const sse = new InMemorySseReader();
  expect(await sse.open(h.app, EVENTS_PATH, devA.token)).toBe(200);
  await sse.waitFor(() => sse.rawText.includes('"snapshot"'));
  await sse.close();
  const listedSse = parseJson((await h.api("GET", "/devices", { token: h.ownerToken })).text, ListDevicesOutputSchema);
  expect(listedSse.devices.find((d) => d.id === devA.device.id)?.lastUsedAt).toBe(sseIso);

  expect(readCode(await h.api("DELETE", "/devices/dev%3A000000000000000000000000", { token: h.ownerToken }))).toEqual({ status: 404, code: "DEVICE_NOT_FOUND" });
  const rev = parseJson((await h.api("DELETE", `/devices/${encodeURIComponent(devA.device.id)}`, { token: devB.token })).text, RevokeDeviceOutputSchema);
  expect(rev).toEqual({ deviceId: devA.device.id, revokedAt: h.clock.now().toISOString() });
  expect(readCode(await h.api("DELETE", `/devices/${encodeURIComponent(devA.device.id)}`, { token: h.ownerToken }))).toEqual({ status: 404, code: "DEVICE_NOT_FOUND" });

  // Self-revocation succeeds and immediately invalidates the caller's token.
  expect((await h.api("DELETE", `/devices/${encodeURIComponent(devB.device.id)}`, { token: devB.token })).status).toBe(200);
  expect(readCode(await h.api("GET", "/devices", { token: devB.token }))).toEqual({ status: 401, code: "UNAUTHORIZED" });
});

it("disconnects all three SSE streams of a revoked device immediately, rejects subsequent calls with 401, and keeps other devices unaffected", async () => {
  const h = await createDevicesTestHarness();
  const devA = await h.pairDevice("Revoked Phone");
  const devB = await h.pairDevice("Kept Laptop");

  const openTriplet = async (token: string) => {
    const [events, conv, screen] = [new InMemorySseReader(), new InMemorySseReader(), new InMemorySseReader()];
    expect(await Promise.all([events.open(h.app, EVENTS_PATH, token), conv.open(h.app, CONV_PATH, token), screen.open(h.app, SCREEN_PATH, token)])).toEqual([200, 200, 200]);
    await Promise.all([events.waitFor(() => events.rawText.includes('"snapshot"')), conv.waitFor(() => conv.rawText.length > 0), screen.waitFor(() => screen.rawText.includes('"init"'))]);
    cleanups.push(async () => { await Promise.all([events.close(), conv.close(), screen.close()]); });
    return { events, conv, screen };
  };

  const [streamsA, streamsB] = [await openTriplet(devA.token), await openTriplet(devB.token)];
  expect(h.herdr.openAttachCount()).toBe(2);
  await h.waitTailReady();
  await h.appendTranscript("before-revoke");
  await Promise.all([streamsA.conv.waitFor(() => streamsA.conv.rawText.includes("before-revoke")), streamsB.conv.waitFor(() => streamsB.conv.rawText.includes("before-revoke"))]);

  const t0 = performance.now();
  expect((await h.api("DELETE", `/devices/${encodeURIComponent(devA.device.id)}`, { token: h.ownerToken })).status).toBe(200);
  await Promise.all([streamsA.events.waitFor(() => streamsA.events.ended), streamsA.conv.waitFor(() => streamsA.conv.ended), streamsA.screen.waitFor(() => streamsA.screen.ended)]);
  for (const s of [streamsA.events, streamsA.conv, streamsA.screen]) expect((s.endedAt ?? Number.POSITIVE_INFINITY) - t0).toBeLessThan(1_000);
  expect(h.herdr.openAttachCount()).toBe(1);

  for (const [m, p] of [["GET", "/agents"], ["GET", "/devices"], ["POST", "/pairing"], ["DELETE", `/devices/${encodeURIComponent(devB.device.id)}`], ["GET", EVENTS_PATH], ["GET", CONV_PATH], ["GET", SCREEN_PATH]] as const) {
    expect(readCode(await h.api(m, p, { token: devA.token }))).toEqual({ status: 401, code: "UNAUTHORIZED" });
  }

  await h.herdr.emitBoardChange("after-revoke-board");
  await h.appendTranscript("after-revoke-conv");
  h.herdr.pushScreen("after-revoke-screen\r\n");
  const screenB64 = Buffer.from("after-revoke-screen\r\n", "utf8").toString("base64");
  await Promise.all([
    streamsB.events.waitFor(() => streamsB.events.rawText.includes("after-revoke-board")),
    streamsB.conv.waitFor(() => streamsB.conv.rawText.includes("after-revoke-conv")),
    streamsB.screen.waitFor(() => streamsB.screen.rawText.includes(screenB64)),
  ]);
  expect([streamsB.events.ended, streamsB.conv.ended, streamsB.screen.ended]).toEqual([false, false, false]);
  expect((await h.api("GET", "/agents", { token: devB.token })).status).toBe(200);
});
