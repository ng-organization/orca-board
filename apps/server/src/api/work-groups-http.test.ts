import {
  API_PREFIX,
  CONTRACT_VERSION,
  CONTRACT_VERSION_HEADER,
  LOCAL_MACHINE_CODE,
  ProjectIdSchema,
  parseJson,
} from "@orca-board/contract";
import { loadOrchestrationConfig } from "@orca-board/host-runtime";
import type { Hono } from "hono";
import { afterEach, expect, it, vi } from "vitest";
import { z } from "zod";
import { createNoopLogger } from "../adapters/logger.ts";
import { createSqliteStore } from "../adapters/sqlite-store.ts";
import { createAuthService } from "../service/auth-service.ts";
import { createBoardService } from "../service/board-service.ts";
import { createBoardEventBus } from "../service/event-bus.ts";
import { createQuestionService } from "../service/question-service.ts";
import { wrapHerdrClientWithObserver, type HerdrActivityObserver } from "../service/work-group-report-labels.ts";
import { createWorkGroupService } from "../service/work-group-service.ts";
import { FakeWorkGroupCore } from "../testing/work-groups-805-core-test-fixture.ts";
import { createHttpApp } from "./http-app.ts";

const REPO_PROJECT = ProjectIdSchema.parse("repo:abcdef0123456789");
const OTHER_PROJECT = ProjectIdSchema.parse("repo:0123456789abcdef");
const tearDowns: (() => Promise<void>)[] = [];

afterEach(async () => {
  while (tearDowns.length > 0) await tearDowns.pop()?.();
});

function createSendHttp(app: Hono, defaultToken: string) {
  return async (method: "GET" | "POST", path: string, body?: unknown, token = defaultToken) => {
    const res = await app.request(`${API_PREFIX}${path}`, {
      method,
      headers: {
        host: "127.0.0.1",
        [CONTRACT_VERSION_HEADER]: CONTRACT_VERSION,
        authorization: `Bearer ${token}`,
        ...(body !== undefined ? { "content-type": "application/json" } : {}),
      },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });
    return { status: res.status, text: await res.text() };
  };
}

async function mountInMemoryApp(core: FakeWorkGroupCore, localOverrideToml?: string) {
  const loaded = await loadOrchestrationConfig(localOverrideToml !== undefined ? { localOverrideToml } : undefined);
  const logger = createNoopLogger();
  const store = createSqliteStore({ dbFile: ":memory:", backupsDir: "" });
  const authService = createAuthService({ store, logger, credentialFileStore: null, ownerTokenOverride: null });
  const ownerToken = authService.ensureOwnerToken();
  let observer: HerdrActivityObserver | null = null;
  const observedClient = wrapHerdrClientWithObserver(core.client, () => observer);
  const eventBus = createBoardEventBus({ store, retentionMaxEvents: 200, retentionMaxHours: 1 });
  const boardService = createBoardService({
    herdrClient: observedClient,
    projectResolver: {
      resolveProject: () => Promise.resolve({ kind: "other", id: "other", machineCode: null, name: "Other" }),
      lookupRemoteRepo: () => Promise.resolve(null),
      clearCache: () => undefined,
    },
    store, eventBus, logger, activityThrottleMs: 10, crashedAgentRetentionHours: 1, machinePollIntervalMs: 60_000,
  });
  const workGroupService = createWorkGroupService({
    herdrClient: core.client, herdrDispatch: core.dispatch, boardService, store, configVersion: loaded.version, roles: loaded.roles, logger,
  });
  observer = { onSnapshot: (s) => workGroupService.handleHerdrSnapshot(s), onEvent: (e) => workGroupService.handleHerdrFactEvent(e) };
  const questionService = createQuestionService({ boardService, herdrDispatch: core.dispatch, store, logger, roles: loaded.roles });
  await boardService.start();
  const app = createHttpApp({ authService, boardService, questionService, workGroupService, logger, sseHeartbeatSeconds: 30 });
  let closed = false;
  const close = async (): Promise<void> => {
    if (closed) return;
    closed = true;
    workGroupService.close(); questionService.close();
    await boardService.stop(); core.detach(); store.close();
  };
  tearDowns.push(close);
  return { authService, ownerToken, configVersion: loaded.version, sendHttp: createSendHttp(app, ownerToken), close };
}

it("reconstructs work groups across empty-SQLite restarts, prunes inbox window, and tombstones on disband", async () => {
  const core = new FakeWorkGroupCore("/tmp/work-unit");
  await core.addTerminal("m1:t1");
  const bootA = await mountInMemoryApp(core);
  const started = parseJson(
    (await bootA.sendHttp("POST", "/work-groups", { projectId: REPO_PROJECT, issueNumber: 805001, leadTerminalId: "m1:t1" })).text,
    z.object({ groupId: z.string(), configVersion: z.string() }),
  );
  expect(started.configVersion).toBe(bootA.configVersion);
  await core.addTerminal("m2:t5", { group: started.groupId, "orca.role": "worker" });

  const badRes = await bootA.sendHttp("POST", `/work-groups/${started.groupId}/report`, {
    from: "m2:t5", seq: 0, report: { kind: "done", summary: "bad", links: ["https://example.com/org/repo/pull/1"], evidence: "ev" },
  });
  expect(badRes.status).toBe(400);
  const strSeqRes = await bootA.sendHttp("POST", `/work-groups/${started.groupId}/report`, {
    from: "m2:t5", seq: "1", report: { kind: "done", summary: "bad", links: ["https://example.com/org/repo/pull/1"], evidence: "ev" },
  });
  expect(strSeqRes.status).toBe(400);

  for (let seq = 1; seq <= 55; seq += 1) {
    const res = await bootA.sendHttp("POST", `/work-groups/${started.groupId}/report`, {
      from: "m2:t5", seq, report: { kind: "done", summary: `step-${String(seq)}`, links: ["https://example.com/org/repo/pull/2"], evidence: "LONG-BODY" },
    });
    expect(res.status).toBe(200);
  }
  const inboxName = `oin-${started.groupId}`;
  const rawInbox = parseJson(JSON.stringify(core.readDoc(inboxName).value), z.object({
    groupId: z.string(), entries: z.array(z.looseObject({ seq: z.number(), read: z.boolean() })),
  }));
  core.writeDocDirect(inboxName, {
    groupId: rawInbox.groupId, entries: rawInbox.entries.map((e) => (e.seq <= 53 ? { ...e, read: true } : e)),
  });
  await bootA.sendHttp("POST", `/work-groups/${started.groupId}/report`, {
    from: "m2:t5", seq: 56, report: { kind: "stuck", where: "ci", tried: "retry", needs: "review" },
  });
  await bootA.close();

  const bootB = await mountInMemoryApp(core, '[roles.worker]\nmodel = "gemini-helium-low"\n');
  expect(bootB.configVersion).not.toBe(bootA.configVersion);
  const detail = parseJson(
    (await bootB.sendHttp("GET", `/work-groups/${started.groupId}`)).text,
    z.object({
      workGroup: z.object({ configVersion: z.string(), members: z.array(z.object({ deliveredReportSeq: z.number() })) }),
      inbox: z.array(z.object({ seq: z.number() })),
    }),
  );
  expect(detail.workGroup.configVersion).toBe(bootA.configVersion);
  expect(detail.workGroup.members[0]?.deliveredReportSeq).toBe(56);
  expect(detail.inbox.map((e) => e.seq)).toEqual([...Array(53).keys()].map((i) => i + 4));
  expect(JSON.stringify(core.readDoc(inboxName).value)).not.toContain("LONG-BODY");

  expect((await bootB.sendHttp("POST", `/work-groups/${started.groupId}/wait`, { timeoutSeconds: 2 })).status).toBe(200);
  expect(core.waits.length).toBe(1);

  expect((await bootB.sendHttp("POST", `/work-groups/${started.groupId}/disband`, {})).status).toBe(200);
  expect(core.readDoc(`owg-${started.groupId}`).value).toBeNull();
  expect(core.readDoc(inboxName).value).toBeNull();
});

it("protects offline device slots, auto-reclaims online exited holders, handles CAS conflicts, and reconciles report labels", async () => {
  const core = new FakeWorkGroupCore("/tmp/work-slots");
  await core.addTerminal("m1:t1");
  await core.addTerminal("m2:t10");
  await core.addTerminal("m1:t11");
  await core.addTerminal("m1:t12");
  const booted = await mountInMemoryApp(core);

  const scope = "resource:box2-core-id:gemini_app";
  expect((await booted.sendHttp("POST", "/slots/acquire", { scope, holder: "m2:t10" })).status).toBe(200);
  expect((await booted.sendHttp("POST", "/slots/acquire", { scope, holder: "m1:t11" })).status).toBe(200);

  core.injectConcurrentWrite("orca-slots", (cur) => cur.value);
  expect((await booted.sendHttp("POST", "/slots/acquire", { scope: "resource:m1:app-x", holder: "m1:t12" })).status).toBe(200);
  expect((await booted.sendHttp("POST", "/slots/release", { scope: "resource:m1:app-x", holder: "m1:t12" })).status).toBe(200);

  await core.setRemoteState("needs_login");
  const offlineList = parseJson(
    (await booted.sendHttp("GET", "/slots")).text,
    z.object({ slots: z.array(z.object({ holders: z.array(z.object({ holder: z.string(), offlineOccupied: z.boolean() })) })) }),
  );
  expect(offlineList.slots[0]?.holders).toEqual([{ holder: "m2:t10", offlineOccupied: true }]);
  expect((await booted.sendHttp("POST", "/slots/release", { scope, holder: "m2:t10" })).status).toBe(400);
  expect((await booted.sendHttp("POST", "/slots/release", { scope, holder: "m2:t10", force: true })).status).toBe(200);
  await core.finish("m1:t11");
  expect(parseJson((await booted.sendHttp("GET", "/slots")).text, z.object({ slots: z.array(z.unknown()) })).slots).toEqual([]);

  await core.setRemoteState("connected");
  const started = parseJson(
    (await booted.sendHttp("POST", "/work-groups", { projectId: REPO_PROJECT, issueNumber: 805002, leadTerminalId: "m1:t1" })).text,
    z.object({ groupId: z.string() }),
  );
  await core.addTerminal("m2:t20", { group: started.groupId, "orca.role": "worker" });
  await core.setRemoteState("unreachable");
  await core.setLabels("m2:t20", { "orca.report": "done", "orca.report.seq": "1", "orca.report.ref": "pr#20" });
  await core.setRemoteState("connected");
  await vi.waitFor(() => {
    expect(core.sendsTo("m1:t1").length).toBe(1);
  });
  const detail = parseJson(
    (await booted.sendHttp("GET", `/work-groups/${started.groupId}`)).text,
    z.object({ inbox: z.array(z.object({ seq: z.number(), recoveredFromLabel: z.boolean().optional(), links: z.array(z.string()) })) }),
  );
  expect(detail.inbox).toEqual([{ seq: 1, recoveredFromLabel: true, links: ["pr#20"] }]);

  const roleToken = booted.authService.issueCredential({
    kind: "role", role: "worker", machineCode: LOCAL_MACHINE_CODE, projectId: REPO_PROJECT,
    workGroupId: `m1:${started.groupId}`, issueNumber: 805002,
  }).token;
  const ownList = parseJson(
    (await booted.sendHttp("GET", "/work-groups", undefined, roleToken)).text,
    z.object({ workGroups: z.array(z.object({ groupId: z.string() })) }),
  );
  expect(ownList.workGroups.map((w) => w.groupId)).toEqual([started.groupId]);
});

it("enforces role permissions, cross-group isolation, leadTerminalId validity, and report.from membership", async () => {
  const core = new FakeWorkGroupCore("/tmp/work-auth");
  await core.addTerminal("m1:t1");
  await core.addTerminal("m1:t2");
  await core.addTerminal("m2:t9");
  await core.addTerminal("m1:t88");
  const booted = await mountInMemoryApp(core);
  const issueRole = (role: "worker" | "lead" | "liaison", groupId: string | null, issueNumber: number | null) =>
    booted.authService.issueCredential(
      role === "liaison"
        ? { kind: "role", role: "liaison", machineCode: LOCAL_MACHINE_CODE, projectId: REPO_PROJECT, workGroupId: null, issueNumber: null }
        : { kind: "role", role, machineCode: LOCAL_MACHINE_CODE, projectId: REPO_PROJECT, workGroupId: `m1:${groupId ?? "wg-1-aaaaaa"}`, issueNumber: issueNumber ?? 1 },
    ).token;

  expect((await booted.sendHttp("POST", "/work-groups", { projectId: REPO_PROJECT, issueNumber: 805010, leadTerminalId: "m1:missing" })).status).toBe(400);
  expect((await booted.sendHttp("POST", "/work-groups", { projectId: REPO_PROJECT, issueNumber: 805010, leadTerminalId: "m2:t9" })).status).toBe(400);

  const gA = parseJson(
    (await booted.sendHttp("POST", "/work-groups", { projectId: REPO_PROJECT, issueNumber: 805011, leadTerminalId: "m1:t1" })).text,
    z.object({ groupId: z.string() }),
  ).groupId;
  const gB = parseJson(
    (await booted.sendHttp("POST", "/work-groups", { projectId: REPO_PROJECT, issueNumber: 805012, leadTerminalId: "m1:t2" })).text,
    z.object({ groupId: z.string() }),
  ).groupId;
  await core.addTerminal("m2:t5", { group: gA, "orca.role": "worker" });
  await core.addTerminal("m2:t6", { group: gB, "orca.role": "worker" });

  const workerA = issueRole("worker", gA, 805011);
  const leadA = issueRole("lead", gA, 805011);
  const liaison = issueRole("liaison", null, null);

  expect((await booted.sendHttp("POST", "/work-groups", { projectId: REPO_PROJECT, issueNumber: 805013, leadTerminalId: "m1:t1" }, workerA)).status).toBe(403);
  expect((await booted.sendHttp("POST", "/work-groups", { projectId: OTHER_PROJECT, issueNumber: 805013, leadTerminalId: "m1:t1" }, liaison)).status).toBe(403);
  expect((await booted.sendHttp("POST", "/work-groups", { projectId: OTHER_PROJECT, issueNumber: 805013, leadTerminalId: "m1:t1" }, leadA)).status).toBe(403);
  expect((await booted.sendHttp("POST", "/work-groups", { projectId: REPO_PROJECT, issueNumber: 805013, leadTerminalId: "m1:t1" }, liaison)).status).toBe(200);
  const listA = parseJson((await booted.sendHttp("GET", "/work-groups", undefined, workerA)).text, z.object({ workGroups: z.array(z.object({ groupId: z.string() })) }));
  expect(listA.workGroups.map((w) => w.groupId)).toEqual([gA]);
  expect((await booted.sendHttp("GET", `/work-groups/${gB}`, undefined, workerA)).status).toBe(403);
  expect((await booted.sendHttp("POST", `/work-groups/${gB}/wait`, { timeoutSeconds: 1 }, workerA)).status).toBe(403);
  expect((await booted.sendHttp("POST", `/work-groups/${gB}/report`, { from: "m2:t6", seq: 1, report: { kind: "done", summary: "x", links: ["https://example.com/org/repo/pull/1"], evidence: "e" } }, workerA)).status).toBe(403);
  expect((await booted.sendHttp("POST", `/work-groups/${gA}/report`, { from: "m1:t88", seq: 1, report: { kind: "done", summary: "x", links: ["https://example.com/org/repo/pull/1"], evidence: "e" } })).status).toBe(400);
  expect((await booted.sendHttp("POST", `/work-groups/${gA}/disband`, {}, workerA)).status).toBe(403);
  expect((await booted.sendHttp("POST", `/work-groups/${gB}/disband`, {}, leadA)).status).toBe(403);

  const scope = "resource:box2-core-id:gemini_app";
  expect((await booted.sendHttp("POST", `/work-groups/${gA}/report`, { from: "m2:t5", seq: 1, report: { kind: "done", summary: "ok", links: ["https://example.com/org/repo/pull/5"], evidence: "e" } }, workerA)).status).toBe(200);
  expect((await booted.sendHttp("POST", "/slots/acquire", { scope, holder: "m2:t6" }, workerA)).status).toBe(403);
  expect((await booted.sendHttp("POST", "/slots/acquire", { scope, holder: "m9:ghost" }, leadA)).status).toBe(403);
  expect((await booted.sendHttp("POST", "/slots/acquire", { scope, holder: "m2:t5" }, workerA)).status).toBe(200);
  expect((await booted.sendHttp("POST", "/slots/acquire", { scope, holder: "m2:t6" })).status).toBe(200);
  expect((await booted.sendHttp("POST", "/slots/release", { scope, holder: "m2:t6" }, workerA)).status).toBe(403);
  await core.setRemoteState("unreachable");
  expect((await booted.sendHttp("POST", "/slots/release", { scope, holder: "m2:t6", force: true }, workerA)).status).toBe(403);
  expect((await booted.sendHttp("POST", "/slots/release", { scope, holder: "m2:t6", force: true }, leadA)).status).toBe(403);
  expect((await booted.sendHttp("POST", "/slots/release", { scope, holder: "m2:t5", force: true }, leadA)).status).toBe(200);
  expect((await booted.sendHttp("POST", "/slots/release", { scope, holder: "m2:t6", force: true })).status).toBe(200);
  expect((await booted.sendHttp("POST", `/work-groups/${gA}/disband`, {}, leadA)).status).toBe(200);
});
