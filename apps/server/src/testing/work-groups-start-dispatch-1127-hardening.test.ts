// #1127 审查加固单测：远端默认程序拦截、并发起组底座串行化、reportDispatch 权限收紧、
// 调度上报叫醒对接终端（优先同项目、去重不重叫、无对接静默跳过）以及直起负责人失败回滚顺序与底座保留。
import {
  CONTRACT_VERSION,
  CONTRACT_VERSION_HEADER,
  WorkGroupIndexDocSchema,
  WorkGroupRosterDocSchema,
  type LiaisonRoleIdentity,
  type StandaloneAgentIdentity,
} from "@orca-board/contract";
import { afterEach, expect, it, vi } from "vitest";
import { z } from "zod";
import { statusAndCode } from "../device-pairing-test-fixture.ts";
import { PROJECT_ID, SETTLE, boot, donePayload, inboxEntries, okJson, type Booted } from "./work-groups-805-test-fixture.ts";
import {
  ACCOUNT,
  EVENT,
  baseRuns,
  bootLaunch,
  createLaunchHarness,
  directOk,
  dispatchOk,
  launchAssets,
  launchedNamed,
  launchedRole,
  reportDispatch,
  runLaunchCleanups,
  sameTerminal,
  startDirect,
  startDispatch,
  type LaunchHarness,
} from "./work-groups-start-dispatch-1127-test-fixture.ts";

afterEach(runLaunchCleanups);

const OTHER_PROJECT_ID = `repo:${"f".repeat(16)}`;
const LINK = "https://example.com/org/repo/pull/11271";
const ReportReplySchema = z.looseObject({
  inboxDocName: z.literal("oin-dispatch"),
  duplicate: z.boolean(),
  entry: z.looseObject({ seq: z.number() }),
});

function bootRemoteDefaultDispatcher(h: LaunchHarness): Promise<Booted> {
  const toml = [
    "[ai_programs.remote_agy]",
    'adapter = "builtin:agy"',
    'mode = "cli"',
    'default_machine = "m2"',
    'status_reporting = "unknown"',
    'model_check_command = ["agy", "models", "--plain"]',
    'model_vendor_rules = { "gemini-*" = "google" }',
    "[roles.dispatch_remote_default]",
    "layer = 1",
    'display_name = "Remote Default Dispatcher"',
    'summary = "Dispatcher whose AI program defaults to remote machine."',
    'invocation = "cli"',
    'ai_program = "remote_agy"',
    'model = "gemini-helium-high"',
    `account_alias = "${ACCOUNT}"`,
    "can_spawn_children = false",
    'tool_policy = "read_only"',
    "[[account_bindings]]",
    'machine_id = "hub-core-id"',
    `account_alias = "${ACCOUNT}"`,
    'adapter = "agy_swap"',
    'account_ref = "1"',
  ].join("\n");
  return boot(h, `${toml}\n`, h.launch);
}

it("#1127 加固1：调度角色未显式指定 machine 但其 AI 程序默认在远端时返回 400 INVALID_INPUT，不起终端", async () => {
  const h = await createLaunchHarness();
  const { server } = await bootRemoteDefaultDispatcher(h);
  const res = await startDispatch(server, { role: "dispatch_remote_default", name: "dispatch-remote-default" });
  expect(statusAndCode(res)).toEqual({ status: 400, code: "INVALID_INPUT" });
  expect(res.text).toMatch(/\bm1\b/u);
  expect(res.text).toMatch(/remote/iu);
  expect(h.launch.spawn.runs).toEqual([]);
});

it("#1127 加固2：并发直起两组时串行化底座创建，只建一个 orca-base 且两组复用同一个底座", async () => {
  const h = await createLaunchHarness();
  const originalRun = h.launch.dispatch.runTerminal.bind(h.launch.dispatch);
  const originalList = h.launch.client.listTerminals.bind(h.launch.client);
  let releaseBase: (() => void) | undefined;
  let baseStarted = false;
  let secondListReturned = false;
  h.launch.client.listTerminals = async (all) => {
    const res = await originalList(all);
    if (baseStarted) secondListReturned = true;
    return res;
  };
  h.launch.dispatch.runTerminal = async (params) => {
    if (params.labels?.["orca.role"] === "base" && !baseStarted) {
      baseStarted = true;
      await new Promise<void>((resolve) => {
        releaseBase = resolve;
      });
    }
    return originalRun(params);
  };
  const { server } = await bootLaunch(h);
  const firstPromise = startDirect(server, { name: "lead-conc-a" });
  await vi.waitFor(() => {
    expect(baseStarted).toBe(true);
  }, SETTLE);
  const secondPromise = startDirect(server, { name: "lead-conc-b" });
  await vi.waitFor(() => {
    expect(secondListReturned).toBe(true);
  }, SETTLE);
  releaseBase?.();
  const [firstRes, secondRes] = await Promise.all([firstPromise, secondPromise]);
  const first = directOk(firstRes, "concurrent start A");
  const second = directOk(secondRes, "concurrent start B");
  const bases = baseRuns(h);
  expect(bases).toHaveLength(1);
  const base = bases[0];
  if (base === undefined) throw new Error("expected single base terminal");
  expect(sameTerminal(first.baseTerminalId, base.address)).toBe(true);
  expect(sameTerminal(second.baseTerminalId, base.address)).toBe(true);
  expect(sameTerminal(launchedNamed(h, "lead-conc-a").params.parent, base.address)).toBe(true);
  expect(sameTerminal(launchedNamed(h, "lead-conc-b").params.parent, base.address)).toBe(true);
});

it("#1127 加固3：调度终端带 orca.project 标签；非调度 standalone_agent 与跨项目 liaison 调 reportDispatch 返回 403", async () => {
  const h = await createLaunchHarness({ existingLead: true });
  const { server } = await bootLaunch(h);
  const output = dispatchOk(await startDispatch(server, { name: "dispatch-auth" }), "workGroups.dispatch");
  const run = launchedRole(h, "dispatcher");
  expect(run.params.labels?.["orca.project"]).toBe(PROJECT_ID);

  // Non-dispatcher standalone agent matching t1 must be rejected with 403.
  const standaloneIdentity: StandaloneAgentIdentity = {
    kind: "standalone_agent",
    machineCode: "m1",
    agentId: "m1:t1",
  };
  const nonDispatchToken = server.authService.issueCredential(standaloneIdentity).token;
  const nonDispatchRes = await reportDispatch(
    server,
    { from: "m1:t1", seq: 1, report: { ...donePayload("1127"), links: [LINK] } },
    nonDispatchToken,
  );
  expect(statusAndCode(nonDispatchRes).status).toBe(403);

  // Cross-project liaison reporting on dispatcher terminal must be rejected with 403.
  const otherLiaison: LiaisonRoleIdentity = {
    kind: "role",
    role: "liaison",
    machineCode: "m1",
    projectId: OTHER_PROJECT_ID,
    workGroupId: null,
    issueNumber: null,
  };
  const otherLiaisonToken = server.authService.issueCredential(otherLiaison).token;
  const crossProjectRes = await reportDispatch(
    server,
    { from: output.terminalId, seq: 1, report: { ...donePayload("1127"), links: [LINK] } },
    otherLiaisonToken,
  );
  expect(statusAndCode(crossProjectRes).status).toBe(403);

  // Same-project liaison is permitted.
  const sameLiaison: LiaisonRoleIdentity = {
    kind: "role",
    role: "liaison",
    machineCode: "m1",
    projectId: PROJECT_ID,
    workGroupId: null,
    issueNumber: null,
  };
  const sameLiaisonToken = server.authService.issueCredential(sameLiaison).token;
  const okRes = await reportDispatch(
    server,
    { from: output.terminalId, seq: 1, report: { ...donePayload("1127"), links: [LINK] } },
    sameLiaisonToken,
  );
  expect(ReportReplySchema.parse(okJson(okRes, "same-project liaison reportDispatch")).duplicate).toBe(false);
});

it("#1127 加固4：首次调度上报优先叫醒同项目主控机活跃 liaison 终端，重复 seq 不重叫", async () => {
  const h = await createLaunchHarness();
  await h.core.addTerminal("t2");
  await h.core.setLabels("t2", { "orca.role": "liaison", "orca.project": OTHER_PROJECT_ID });
  await h.core.addTerminal("t3");
  await h.core.setLabels("t3", { "orca.role": "liaison", "orca.project": PROJECT_ID });

  const { server } = await bootLaunch(h);
  const output = dispatchOk(await startDispatch(server, { name: "dispatch-wake" }), "workGroups.dispatch");
  const token = launchAssets(h, launchedRole(h, "dispatcher")).token;
  const body = { from: output.terminalId, seq: 1, report: { ...donePayload("1127"), links: [LINK] } };
  const first = ReportReplySchema.parse(okJson(await reportDispatch(server, body, token), "report #1"));
  const dup = ReportReplySchema.parse(okJson(await reportDispatch(server, body, token), "report #1 dup"));
  expect([first.duplicate, dup.duplicate]).toEqual([false, true]);
  expect(h.core.sendsTo("t3")).toHaveLength(1);
  expect(h.core.sendsTo("t3")[0]?.text).toContain("oin-dispatch");
  expect(h.core.sendsTo("t2")).toHaveLength(0);
});

it("#1127 加固5：直起负责人中途 sendToTerminal 失败时按序停终端/吊销凭证/清目录再 tombstones 文档，底座保持存活", async () => {
  const h = await createLaunchHarness();
  const originalSend = h.launch.dispatch.sendToTerminal.bind(h.launch.dispatch);
  const originalKill = h.launch.dispatch.killTerminal?.bind(h.launch.dispatch);
  const originalSetDoc = h.launch.dispatch.setDoc?.bind(h.launch.dispatch);
  const rollbackOrder: string[] = [];
  let leadAddress = "";
  if (originalKill !== undefined) {
    h.launch.dispatch.killTerminal = (params) => {
      if (params.terminal === leadAddress) rollbackOrder.push("kill_terminal");
      return originalKill(params);
    };
  }
  if (originalSetDoc !== undefined) {
    h.launch.dispatch.setDoc = (params) => {
      if (params.value === null && params.name.startsWith("owg-")) rollbackOrder.push("tombstone_doc");
      return originalSetDoc(params);
    };
  }
  h.launch.dispatch.sendToTerminal = (params) => {
    leadAddress = params.terminal;
    return Promise.reject(new Error("simulated send failure"));
  };
  const { server } = await bootLaunch(h);
  const res = await startDirect(server, { name: "lead-fail" });
  expect(statusAndCode(res)).toEqual({ status: 503, code: "BACKEND_UNAVAILABLE" });
  h.launch.dispatch.sendToTerminal = originalSend;

  const base = baseRuns(h)[0];
  if (base === undefined) throw new Error("expected base terminal");
  const lead = launchedNamed(h, "lead-fail");
  expect(leadAddress).toBe(lead.address);
  expect(rollbackOrder).toEqual(["kill_terminal", "tombstone_doc"]);
  expect(h.core.kills).toContain(lead.address);
  expect(h.core.kills).not.toContain(base.address);
  expect(h.core.removes).not.toContain(base.address);

  const leadToken = launchAssets(h, lead).token;
  const tokenRes = await fetch(`${server.baseUrl}/api/slots`, {
    headers: { authorization: `Bearer ${leadToken}`, [CONTRACT_VERSION_HEADER]: CONTRACT_VERSION },
  });
  expect(tokenRes.status).toBe(401);

  const indexRaw = h.core.readDoc("owg-index").value;
  expect(indexRaw === null ? [] : WorkGroupIndexDocSchema.parse(indexRaw).groups).toEqual([]);
  const listed = await h.launch.client.listTerminals(false);
  expect(listed.terminals.filter((t) => t.state === "live").map((t) => t.address)).toContain(base.address);
});

it("#1127 加固4b：无活跃对接终端时调度上报仍返回 200 且不报错", async () => {
  const h = await createLaunchHarness();
  const { server } = await bootLaunch(h);
  const output = dispatchOk(await startDispatch(server, { name: "dispatch-no-liaison", event: EVENT }), "workGroups.dispatch");
  const token = launchAssets(h, launchedRole(h, "dispatcher")).token;
  const res = await reportDispatch(server, { from: output.terminalId, seq: 1, report: { ...donePayload("1127"), links: [LINK] } }, token);
  expect(ReportReplySchema.parse(okJson(res, "report without liaison")).duplicate).toBe(false);
});

it("#1127 加固4c：叫醒 liaison 的 sendToTerminal 抛错时 reportDispatch 仍返回 200 且写入 oin-dispatch", async () => {
  const h = await createLaunchHarness();
  await h.core.addTerminal("t3");
  await h.core.setLabels("t3", { "orca.role": "liaison", "orca.project": PROJECT_ID });
  const { server } = await bootLaunch(h);
  const output = dispatchOk(await startDispatch(server, { name: "dispatch-wake-fail", event: EVENT }), "workGroups.dispatch");
  const token = launchAssets(h, launchedRole(h, "dispatcher")).token;
  const originalSend = h.launch.dispatch.sendToTerminal.bind(h.launch.dispatch);
  h.launch.dispatch.sendToTerminal = (params) => {
    if (params.terminal === "t3") return Promise.reject(new Error("liaison offline"));
    return originalSend(params);
  };
  const res = await reportDispatch(server, { from: output.terminalId, seq: 1, report: { ...donePayload("1127"), links: [LINK] } }, token);
  expect(ReportReplySchema.parse(okJson(res, "report despite wake failure")).duplicate).toBe(false);
  expect(inboxEntries(h, "dispatch").map((e) => e["seq"])).toEqual([1]);
});

it("#1127 加固6：直起负责人模式传 issueQueue 时，owg-* 正确落盘 issueQueue", async () => {
  const h = await createLaunchHarness();
  const { server } = await bootLaunch(h);
  const res = await startDirect(server, { name: "lead-queue", issueQueue: [1127, 2001, 2002] });
  const start = directOk(res, "direct start with issueQueue");
  const roster = WorkGroupRosterDocSchema.parse(h.core.readDoc(`owg-${start.groupId}`).value);
  expect(roster.issueQueue).toEqual([1127, 2001, 2002]);
});
