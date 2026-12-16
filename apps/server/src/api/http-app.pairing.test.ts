import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  AgentIdSchema,
  CONTRACT_VERSION,
  CONTRACT_VERSION_HEADER,
  CreatePairingOutputSchema,
  ExchangePairingOutputSchema,
  LOCAL_MACHINE_CODE,
  ProjectIdSchema,
  formatPairingShortCode,
  parseJson,
  sha256Hex,
} from "@orca-board/contract";
import { afterEach, expect, it } from "vitest";
import { z } from "zod";
import { fakeHcExecResult } from "../adapters/herdr-exec-test-fixture.ts";
import type { HerdrClientHandlers, HerdrClientPort } from "../adapters/herdr-types.ts";
import { createNoopLogger } from "../adapters/logger.ts";
import { createSqliteStore } from "../adapters/sqlite-store.ts";
import { createAuthService } from "../service/auth-service.ts";
import { createBoardService } from "../service/board-service.ts";
import { createBoardEventBus } from "../service/event-bus.ts";
import { createQuestionService } from "../service/question-service.ts";
import { createHttpApp } from "./http-app.ts";

const cleanups: Array<() => Promise<void>> = [];

afterEach(async () => {
  while (cleanups.length > 0) {
    await cleanups.pop()?.();
  }
});

class EmptyHerdr implements HerdrClientPort {
  async start(handlers: HerdrClientHandlers): Promise<void> {
    await handlers.onSnapshot({ source: "initial", seq: 1, terminals: [], machines: [] });
  }
  listTerminals() { return Promise.resolve({ terminals: [], hidden_finished: 0, machines: [] }); }
  listMachines() { return Promise.resolve([]); }
  execOnMachine() { return Promise.resolve(fakeHcExecResult()); }
  isConnected(): boolean { return true; }
  close(): Promise<void> { return Promise.resolve(); }
}

function makeApiCaller(app: ReturnType<typeof createHttpApp>) {
  return async (method: string, path: string, opts?: { readonly token?: string; readonly body?: unknown }) => {
    const headers: Record<string, string> = { [CONTRACT_VERSION_HEADER]: CONTRACT_VERSION };
    if (opts?.token !== undefined) headers["authorization"] = `Bearer ${opts.token}`;
    const hasBody = method !== "GET" || opts?.body !== undefined;
    if (hasBody) headers["content-type"] = "application/json";
    const res = await app.request(`/api${path}`, {
      method,
      headers,
      ...(hasBody ? { body: JSON.stringify(opts?.body ?? {}) } : {}),
    });
    return { status: res.status, text: await res.text() };
  };
}

function readSqliteRawText(dbFile: string): string {
  return ["", "-wal", "-journal", "-shm"]
    .map((ext) => `${dbFile}${ext}`)
    .filter((p) => existsSync(p))
    .map((p) => readFileSync(p).toString("latin1"))
    .join("\n");
}

async function createPairingTestHarness(getPairingBoardUrl?: () => string | null) {
  const dir = mkdtempSync(join(tmpdir(), "orca-pairing-unit-"));
  const dbFile = join(dir, "orca-board.sqlite");
  let nowMs = Date.parse("2026-12-15T12:00:00.000Z");
  const clock = {
    now: () => new Date(nowMs),
    advance: (ms: number) => { nowMs += ms; },
    offsetIso: (ms: number) => new Date(nowMs + ms).toISOString(),
  };
  const store = createSqliteStore({ dbFile, backupsDir: join(dir, "backups") });
  const logger = createNoopLogger();
  const authService = createAuthService({
    store, logger, credentialFileStore: null, ownerTokenOverride: null, now: clock.now,
    ...(getPairingBoardUrl !== undefined ? { getPairingBoardUrl } : {}),
  });
  const ownerToken = authService.ensureOwnerToken();
  const boardService = createBoardService({
    herdrClient: new EmptyHerdr(),
    projectResolver: {
      resolveProject: () => Promise.resolve({ kind: "local", id: ProjectIdSchema.parse("local:m1:0123456789abcdef"), machineCode: LOCAL_MACHINE_CODE, name: "demo" }),
      lookupRemoteRepo: () => Promise.resolve(null),
      clearCache: () => undefined,
    },
    store,
    eventBus: createBoardEventBus({ store, retentionMaxEvents: 500, retentionMaxHours: 24 }),
    logger, activityThrottleMs: 100, crashedAgentRetentionHours: 24, machinePollIntervalMs: 60_000,
  });
  await boardService.start();
  const questionService = createQuestionService({ boardService, store, logger, now: clock.now });
  const app = createHttpApp({
    authService, boardService, questionService, logger, sseHeartbeatSeconds: 20,
    ...(getPairingBoardUrl !== undefined ? { getPairingBoardUrl } : {}),
  });

  cleanups.push(async () => {
    questionService.close();
    await boardService.stop();
    store.close();
    rmSync(dir, { recursive: true, force: true });
  });

  return { clock, store, authService, ownerToken, api: makeApiCaller(app), readDbRawText: () => readSqliteRawText(dbFile) };
}

function readCode(res: { readonly status: number; readonly text: string }) {
  return { status: res.status, code: parseJson(res.text, z.looseObject({ code: z.string() })).code };
}

it("enforces owner-only RBAC on pairing.create, supports paired device tokens, and returns 404 on retired /auth/* routes", async () => {
  const h = await createPairingTestHarness();

  expect(readCode(await h.api("POST", "/pairing"))).toEqual({ status: 401, code: "UNAUTHORIZED" });
  expect(readCode(await h.api("POST", "/pairing", { token: `orca_${"0".repeat(43)}` }))).toEqual({ status: 401, code: "UNAUTHORIZED" });

  const roleTok = h.authService.issueCredential({
    kind: "role",
    role: "worker",
    machineCode: LOCAL_MACHINE_CODE,
    projectId: ProjectIdSchema.parse("local:m1:0123456789abcdef"),
    workGroupId: "m1:wg1",
    issueNumber: 575,
  }).token;
  const hookTok = h.authService.issueCredential({
    kind: "standalone_agent",
    machineCode: LOCAL_MACHINE_CODE,
    agentId: AgentIdSchema.parse("m1:t1"),
  }).token;
  expect(readCode(await h.api("POST", "/pairing", { token: roleTok }))).toEqual({ status: 403, code: "FORBIDDEN" });
  expect(readCode(await h.api("POST", "/pairing", { token: hookTok }))).toEqual({ status: 403, code: "FORBIDDEN" });

  const expiringOwner = h.authService.issueCredential({ kind: "owner" }, 30).token;
  expect((await h.api("POST", "/pairing", { token: expiringOwner })).status).toBe(200);
  h.clock.advance(31_000);
  expect(readCode(await h.api("POST", "/pairing", { token: expiringOwner }))).toEqual({ status: 401, code: "UNAUTHORIZED" });

  const created = parseJson((await h.api("POST", "/pairing", { token: h.ownerToken })).text, CreatePairingOutputSchema);
  expect(created.ttlSeconds).toBe(180);
  expect(created.expiresAt).toBe(h.clock.offsetIso(180_000));
  expect(created.boardUrl).toBeNull();

  const httpsPrefix = ["https", "://"].join("");
  let activeBoardUrl: string | null = `${httpsPrefix}m1.tailnet.example:8443`;
  const tsHarness = await createPairingTestHarness(() => activeBoardUrl);
  const withTs = parseJson((await tsHarness.api("POST", "/pairing", { token: tsHarness.ownerToken })).text, CreatePairingOutputSchema);
  expect(withTs.boardUrl).toBe(`${httpsPrefix}m1.tailnet.example:8443`);
  activeBoardUrl = null;
  const withoutTs = parseJson((await tsHarness.api("POST", "/pairing", { token: tsHarness.ownerToken })).text, CreatePairingOutputSchema);
  expect(withoutTs.boardUrl).toBeNull();

  h.clock.advance(1_100);
  const device = parseJson(
    (await h.api("POST", "/pairing/exchange", { body: { kind: "one_time_code", code: created.code } })).text,
    ExchangePairingOutputSchema,
  );
  expect(device.device.id.startsWith("dev:")).toBe(true);
  expect(device.device.pairedAt).toBe(device.device.lastUsedAt);
  expect(device.expiresAt).toBeNull();
  expect((await h.api("POST", "/pairing", { token: device.token })).status).toBe(200);

  expect((await h.api("POST", "/auth/one-time-code", { token: h.ownerToken })).status).toBe(404);
  expect((await h.api("POST", "/auth/exchange", { body: { code: "otc_retired_12345678" } })).status).toBe(404);
});

it("normalizes lowercase hyphenated shortCode, persists only hashes on disk, and authorizes questions.answer for paired devices", async () => {
  const h = await createPairingTestHarness();
  const created = parseJson(
    (await h.api("POST", "/pairing", { token: h.ownerToken, body: { deviceName: "Pocket iPhone" } })).text,
    CreatePairingOutputSchema,
  );
  const formattedLower = formatPairingShortCode(created.shortCode).toLowerCase();

  h.clock.advance(1_100);
  const exchanged = parseJson(
    (await h.api("POST", "/pairing/exchange", { body: { kind: "short_code", shortCode: formattedLower } })).text,
    ExchangePairingOutputSchema,
  );
  expect(exchanged.device.name).toBe("Pocket iPhone");
  expect((await h.api("GET", "/agents", { token: exchanged.token })).status).toBe(200);

  const rawBytes = h.readDbRawText();
  expect(rawBytes.includes(exchanged.token)).toBe(false);
  expect(rawBytes.includes(created.code)).toBe(false);
  expect(rawBytes.includes(sha256Hex(exchanged.token))).toBe(true);
  expect(h.store.getDevice(exchanged.device.id)?.tokenHash).toBe(sha256Hex(exchanged.token));

  const roleTok = h.authService.issueCredential({
    kind: "role",
    role: "worker",
    machineCode: LOCAL_MACHINE_CODE,
    projectId: ProjectIdSchema.parse("local:m1:0123456789abcdef"),
    workGroupId: "m1:wg1",
    issueNumber: 575,
  }).token;
  const reg = await h.api("POST", "/questions", {
    token: roleTok,
    body: {
      source: "cli",
      kind: "ask_user",
      askUser: { items: [{ question: "Ship?", multiSelect: false, allowFreeText: true, options: [{ label: "Yes" }] }] },
    },
  });
  const qid = parseJson(reg.text, z.looseObject({ question: z.looseObject({ id: z.string() }) })).question.id;
  const ansPayload = { answer: { kind: "ask_user", answers: [{ question: "Ship?", selectedLabels: ["Yes"] }] } };
  const ansPath = `/questions/${encodeURIComponent(qid)}/answer`;

  expect(readCode(await h.api("POST", ansPath, { token: h.ownerToken, body: ansPayload }))).toEqual({
    status: 403,
    code: "BOARD_DEVICE_CREDENTIAL_REQUIRED",
  });
  expect((await h.api("POST", ansPath, { token: exchanged.token, body: ansPayload })).status).toBe(200);
});

it("enforces single-use, session replacement, 180s expiry, 1 req/s rate limit, and survives repeated wrong guesses", async () => {
  const h = await createPairingTestHarness();

  const first = parseJson((await h.api("POST", "/pairing", { token: h.ownerToken })).text, CreatePairingOutputSchema);
  h.clock.advance(1_100);
  expect((await h.api("POST", "/pairing/exchange", { body: { kind: "one_time_code", code: first.code } })).status).toBe(200);
  h.clock.advance(1_100);
  expect(readCode(await h.api("POST", "/pairing/exchange", { body: { kind: "short_code", shortCode: first.shortCode } }))).toEqual({
    status: 401,
    code: "INVALID_ONE_TIME_CODE",
  });

  const superseded = parseJson((await h.api("POST", "/pairing", { token: h.ownerToken })).text, CreatePairingOutputSchema);
  const replacement = parseJson((await h.api("POST", "/pairing", { token: h.ownerToken })).text, CreatePairingOutputSchema);
  h.clock.advance(1_100);
  expect(readCode(await h.api("POST", "/pairing/exchange", { body: { kind: "one_time_code", code: superseded.code } }))).toEqual({
    status: 401,
    code: "INVALID_ONE_TIME_CODE",
  });

  expect(readCode(await h.api("POST", "/pairing/exchange", { body: { kind: "one_time_code", code: replacement.code } }))).toEqual({
    status: 429,
    code: "RATE_LIMITED",
  });

  for (let i = 0; i < 4; i += 1) {
    h.clock.advance(1_100);
    expect(
      readCode(await h.api("POST", "/pairing/exchange", { body: { kind: "short_code", shortCode: "23456789" } })),
    ).toEqual({ status: 401, code: "INVALID_ONE_TIME_CODE" });
  }
  h.clock.advance(1_100);
  expect((await h.api("POST", "/pairing/exchange", { body: { kind: "short_code", shortCode: replacement.shortCode } })).status).toBe(200);

  const expired = parseJson((await h.api("POST", "/pairing", { token: h.ownerToken })).text, CreatePairingOutputSchema);
  h.clock.advance(180_000);
  expect(readCode(await h.api("POST", "/pairing/exchange", { body: { kind: "one_time_code", code: expired.code } }))).toEqual({
    status: 401,
    code: "INVALID_ONE_TIME_CODE",
  });
});

it("does not falsely rate-limit pairing.exchange after wall-clock rollback and resets the rate-limit anchor", async () => {
  const h = await createPairingTestHarness();

  const initial = parseJson((await h.api("POST", "/pairing", { token: h.ownerToken })).text, CreatePairingOutputSchema);
  expect((await h.api("POST", "/pairing/exchange", { body: { kind: "one_time_code", code: initial.code } })).status).toBe(200);

  // Simulate NTP / wall-clock rollback by 5 seconds.
  h.clock.advance(-5_000);
  const afterRollback = parseJson((await h.api("POST", "/pairing", { token: h.ownerToken })).text, CreatePairingOutputSchema);
  const exchanged = await h.api("POST", "/pairing/exchange", { body: { kind: "one_time_code", code: afterRollback.code } });
  expect(exchanged.status).toBe(200);

  // Within 400ms of the new anchor, rate limiting still takes effect normally.
  h.clock.advance(400);
  const limited = await h.api("POST", "/pairing/exchange", { body: { kind: "short_code", shortCode: "23456789" } });
  expect(readCode(limited)).toEqual({ status: 429, code: "RATE_LIMITED" });
});
