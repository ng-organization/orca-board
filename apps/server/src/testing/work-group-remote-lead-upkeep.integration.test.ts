// 负责人在开发设备上时，起好以后的照看：巡检认得他、起失败收得干净、不在 GitHub 上的项目也加得了人；起组撞上收底座时不挂到死终端下。
import { WorkGroupInboxDocSchema, WorkGroupRosterDocSchema, deriveLocalProjectId } from "@orca-board/contract";
import { afterEach, expect, it, vi } from "vitest";
import type { HerdrClientPort, HerdrTerminal } from "../adapters/herdr-types.ts";
import { extractCompletedGroupIds } from "../service/board-activity-tracker.ts";
import { REMOTE, REMOTE_ID } from "./work-group-core-test-fixture.ts";
import { PROJECT_ID, SETTLE, call, okJson, donePayload, report, runCleanups, startGroup } from "./work-groups-805-test-fixture.ts";
import { expectRefused, roleToken, spawn, spawnOk, tokenStatus, workerBody } from "./work-groups-855-test-fixture.ts";
import { bootRelaunch, failToRelaunch, relaunchLead, type RelaunchRig } from "./work-groups-lead-relaunch-test-fixture.ts";
import { runMergeCleanups } from "./work-group-merge-fake-github-test-fixture.ts";
import { AGY_MODELS, bootWiring, createWiringHarness, runWiringCleanups } from "./work-groups-910-test-fixture.ts";
import { baseRuns, bootLaunch, createLaunchHarness, directOk, launchedNamed, runLaunchCleanups, startDirect } from "./work-groups-start-dispatch-1127-test-fixture.ts";
import { createFakeClock } from "./work-groups-supervisor-core-test-fixture.ts";
import { ALTERNATE_ACCOUNTS, LEAD_ACCOUNT, STALL_MINUTES, waitAll } from "./work-groups-supervisor-test-fixture.ts";

afterEach(async () => {
  await runMergeCleanups();
  await runLaunchCleanups();
  await runWiringCleanups();
  await runCleanups();
});

const remoteToml = (base: string, accounts: readonly string[] = [LEAD_ACCOUNT, ...ALTERNATE_ACCOUNTS]): string => [
  base.replace("[roles.lead]", `[roles.lead]\nmachine = "${REMOTE}"`),
  ...accounts.flatMap((alias, index) => [
    "[[account_bindings]]", `machine_id = "${REMOTE_ID}"`, `account_alias = "${alias}"`, 'adapter = "agy_swap"', `account_ref = "${String(index + 1)}"`,
  ]),
  "[roles.worker]", `machine = "${REMOTE}"`, `account_alias = "${LEAD_ACCOUNT}"`, "",
].join("\n");

const patchLead = (client: HerdrClientPort, patch: (lead: HerdrTerminal) => Partial<HerdrTerminal>): HerdrClientPort => ({
  ...client,
  listTerminals: async (all) => {
    const listed = await client.listTerminals(all);
    return { ...listed, terminals: listed.terminals.map((t) => (t.labels["orca.role"] === "lead" ? { ...t, ...patch(t) } : t)) };
  },
});

it.each([
  { what: "停在做完那一步很久", state: "done", kind: "lead_stalled" },
  { what: "报错停下", state: "error", kind: "lead_error" },
] as const)("负责人在开发设备上$what：巡检照样提醒，不误报他不见了", async ({ state, kind }) => {
  const clock = createFakeClock();
  const since = clock.nowMs();
  let settled = false;
  const rig: RelaunchRig = await bootRelaunch({
    toml: remoteToml, now: clock.now,
    wrap: (ports) => ({ ...ports, client: patchLead(ports.client, () => (settled ? { status: { state, app: "agy" }, status_ms: since } : {})) }),
  });
  directOk(await startDirect(rig.server, { name: "lead-watched" }), "start on box2");
  settled = true;
  clock.advanceMinutes(STALL_MINUTES + 1);
  const kinds = (await waitAll(rig.server)).notices.map((n) => n.kind);
  expect(kinds).toEqual([kind]);
});

it("负责人在开发设备上没起成：投到那台设备上的目录和凭证一起收掉", async () => {
  const rig = await bootRelaunch({
    toml: remoteToml,
    wrap: (ports) => ({
      ...ports,
      dispatch: { ...ports.dispatch, runTerminal: (params) => (params.on === REMOTE ? Promise.reject(new Error("fake core refused terminal.run")) : ports.dispatch.runTerminal(params)) },
    }),
  });
  const res = await startDirect(rig.server, { name: "lead-fails" });
  expect(res.status).toBeGreaterThanOrEqual(400);
  const staged = rig.h.spawn.writes.filter((write) => write.machine === REMOTE).map((write) => write.path);
  expect(staged.length, "没往 box2 投过东西，这条就没测到").toBeGreaterThan(0);
  const left = staged.filter((path) => rig.h.spawn.leftovers(REMOTE, path).length > 0);
  expect(left).toEqual([]);
});

it("项目只在开发设备本地、不在 GitHub 上：负责人起在那台以后，照样加得了人", async () => {
  const rig = await bootRelaunch({ toml: remoteToml });
  const projectId = deriveLocalProjectId("m2", "/srv/box-only");
  const { groupId } = directOk(await startDirect(rig.server, { name: "lead-local", projectId }), "start on box2");
  spawnOk(await spawn(rig.server, groupId, workerBody({ name: "wk-local", machine: undefined })), "add a worker");
  expect(rig.h.spawn.started().at(-1)?.params.on).toBe(REMOTE);
});

it("起组时上一个组正在收底座：等它收完再找，新负责人不挂到已经关掉的底座下", async () => {
  const h = await createLaunchHarness();
  let releaseKill: () => void = () => undefined;
  const gate = new Promise<void>((resolve) => { releaseKill = resolve; });
  let baseAddress = "";
  let closing = false;
  const kill = h.launch.dispatch.killTerminal?.bind(h.launch.dispatch);
  if (kill === undefined) throw new Error("fake core has no terminal.kill");
  h.launch.dispatch.killTerminal = async (params) => {
    if (params.terminal === baseAddress) { closing = true; await gate; }
    return kill(params);
  };
  const listedAgain = Promise.withResolvers<undefined>();
  const list = h.launch.client.listTerminals.bind(h.launch.client);
  h.launch.client.listTerminals = (all) => {
    if (closing) listedAgain.resolve(undefined);
    return list(all);
  };

  const { server } = await bootLaunch(h);
  const first = directOk(await startDirect(server, { name: "lead-first" }), "start first");
  baseAddress = baseRuns(h)[0]?.address ?? "";
  const disbanded = call(server, "POST", `/work-groups/${first.groupId}/disband`, {});
  await vi.waitFor(() => { expect(closing).toBe(true); }, SETTLE);

  const second = startDirect(server, { name: "lead-second", projectId: PROJECT_ID });
  // 后发的几次请求都答完了，新组那次早已走到「等底座收完」；不等就先列终端的做法，会在这里列到还没关掉的底座。
  const laterRequests = async (): Promise<void> => {
    for (let round = 0; round < 10; round += 1) await tokenStatus(server, server.ownerToken);
  };
  await Promise.race([listedAgain.promise, laterRequests()]);
  releaseKill();
  okJson(await disbanded, "disband first");
  directOk(await second, "start second");

  const live = (await list(false)).terminals.filter((t) => t.state === "live").map((t) => t.address);
  expect(live, "新负责人挂着的底座必须还活着").toContain(launchedNamed(h, "lead-second").params.parent);
});

it("负责人在开发设备上、那台的 Gemini App 用不了：拒派，不自己换到主控机上起", async () => {
  const h = await createWiringHarness();
  h.wiring.prepareMac(REMOTE, { agentDesktop: false });
  h.wiring.prepareMac("m1");
  const server = await bootWiring(h, {
    toml: [
      AGY_MODELS, "[ai_programs.gemini_app]", `default_machine = "${REMOTE}"`,
      "[roles.worker]", 'invocation = "gemini_app"', 'ai_program = "gemini_app"', "",
    ].join("\n"),
  });
  await h.core.addTerminal("m2:t1");
  const { groupId } = await startGroup(server, "m2:t1");
  const res = await spawn(server, groupId, workerBody({ name: "wk-gem", machine: undefined }));
  expect(h.wiring.roleRuns().map((run) => run.params.on ?? "m1"), "组员只能跟负责人在同一台").toEqual([]);
  expectRefused(res, "gemini_app into a box2 group", /agent-desktop|same machine|\bm2\b/iu);
});

it("开发设备的安全预检没过：负责人也拒起，不往那台放目录和凭证", async () => {
  const h = await createLaunchHarness();
  h.launch.spawn.devices.profile(REMOTE).ghAuthed = false;
  const { server } = await bootLaunch(h);
  expectRefused(await startDirect(server, { machine: REMOTE, name: "lead-unchecked" }), "lead on a device failing preflight", /\bgh\b/u);
  expect(h.launch.spawn.started().filter((run) => run.params.on === REMOTE), "负责人没起").toEqual([]);
  expect(h.launch.spawn.writes.filter((write) => write.machine === REMOTE).map((write) => write.path), "什么都没投放").toEqual([]);
});

it.each([
  { where: "主控机", machine: "m1", from: (local: string) => local },
  { where: "开发设备", machine: REMOTE, from: (local: string) => `m2/${local}` },
])("自定义的负责人角色报整组做完，看板认得出（$where）", async ({ machine, from }) => {
  const h = await createLaunchHarness();
  const { server } = await bootLaunch(h);
  const { groupId } = directOk(await startDirect(server, { machine, leadRole: "lead_small", name: "lead-custom" }), "start");
  const local = launchedNamed(h, "lead-custom").address.split("/").at(-1) ?? "";
  okJson(await report(server, groupId, from(local), 1, donePayload("1854")), "lead reports the group done");
  const roster = WorkGroupRosterDocSchema.parse(h.core.readDoc(`owg-${groupId}`).value);
  const inbox = WorkGroupInboxDocSchema.parse(h.core.readDoc(`oin-${groupId}`).value);
  expect([...extractCompletedGroupIds([roster], new Map([[groupId, inbox]]))]).toEqual([groupId]);
});

it("解散时开发设备连不上：重连以后那台上不留负责人（当场解散、事后补关，或先拒、重连后再解散，都行）", async () => {
  const rig = await bootRelaunch({ toml: remoteToml });
  const { groupId } = directOk(await startDirect(rig.server, { name: "lead-left" }), "start on box2");
  await rig.h.core.setRemoteState("unreachable");
  const disband = () => call(rig.server, "POST", `/work-groups/${groupId}/disband`, { force: true });
  await disband();
  await rig.h.core.setRemoteState("connected");
  okJson(await disband(), "disband again after reconnecting");
  await waitAll(rig.server);
  const live = (await rig.h.core.client.listTerminals(true)).terminals.filter((t) => t.state === "live" && t.labels["group"] === groupId);
  expect(live.map((t) => t.address)).toEqual([]);
});

const leadAddressIn = (rig: RelaunchRig, name: string): string => {
  const run = rig.h.spawn.started().find((item) => item.params.labels?.["orca.name"] === name);
  if (run === undefined) throw new Error(`${name} was never launched`);
  return run.address;
};

it("开发设备断开：不说负责人不见了；重连以后他真没了，照样提醒", async () => {
  const clock = createFakeClock();
  const rig = await bootRelaunch({ toml: remoteToml, now: clock.now });
  directOk(await startDirect(rig.server, { name: "lead-offline" }), "start on box2");
  const kindsNow = async (): Promise<readonly string[]> => (await waitAll(rig.server)).notices.map((n) => n.kind);

  await rig.h.core.setRemoteState("unreachable");
  clock.advanceMinutes(STALL_MINUTES + 1);
  expect.soft(await kindsNow(), "连不上不等于人没了").not.toContain("lead_missing");

  await rig.h.core.setRemoteState("connected");
  await rig.h.core.remove(leadAddressIn(rig, "lead-offline"));
  clock.advanceMinutes(1);
  expect(await kindsNow(), "重连以后真没了，要提醒").toContain("lead_missing");
});

it.each([
  { what: "安全预检没过", breakDevice: (rig: RelaunchRig) => { rig.h.spawn.devices.profile(REMOTE).ghAuthed = false; } },
  { what: "交办人原话的快照送不过去", breakDevice: (rig: RelaunchRig) => { rig.h.spawn.quote.device(REMOTE).faults.timedOut = true; } },
])("换号重起跟第一次起一样先查那台设备：$what，就不往那台放东西，原来的负责人照旧在岗", async ({ breakDevice }) => {
  const rig = await bootRelaunch({ toml: remoteToml });
  const { groupId } = directOk(await startDirect(rig.server, { name: "lead-unsafe" }), "start on box2");
  const lead = leadAddressIn(rig, "lead-unsafe");
  const rosterOf = () => WorkGroupRosterDocSchema.parse(rig.h.core.readDoc(`owg-${groupId}`).value).leadTerminalId;
  const before = { runs: rig.h.spawn.started().length, writes: rig.h.spawn.writes.length, roster: rosterOf() };
  breakDevice(rig);

  await failToRelaunch(rig, lead);
  expect({ runs: rig.h.spawn.started().length, writes: rig.h.spawn.writes.length, roster: rosterOf() }).toEqual(before);
});

it.each([
  { what: "没有别的号可换", accounts: [LEAD_ACCOUNT], ghAuthed: true, code: "no_alternate_account" },
  { what: "刚换过一次、没起成", accounts: [LEAD_ACCOUNT, ...ALTERNATE_ACCOUNTS], ghAuthed: true, code: "launch_failed" },
  { what: "那台的安全预检没过", accounts: [LEAD_ACCOUNT, ...ALTERNATE_ACCOUNTS], ghAuthed: false, code: "launch_failed" },
])("负责人额度用完、$what：后面几轮巡检不再每轮都到那台设备上跑一遍预检", async ({ accounts, ghAuthed, code }) => {
  const rig = await bootRelaunch({
    toml: (base) => remoteToml(base, accounts),
    wrap: (ports) => ({
      ...ports,
      dispatch: {
        ...ports.dispatch,
        runTerminal: (params) => (ALTERNATE_ACCOUNTS.includes(params.labels?.["orca.account"] ?? "")
          ? Promise.reject(new Error("fake core refused terminal.run")) : ports.dispatch.runTerminal(params)),
      },
    }),
  });
  directOk(await startDirect(rig.server, { name: "lead-stuck" }), "start on box2");
  rig.h.spawn.devices.profile(REMOTE).ghAuthed = ghAuthed;
  rig.core.exhaust(leadAddressIn(rig, "lead-stuck"));
  const preflights = (): number => rig.h.spawn.devices.execsWith(REMOTE, "auth", "status").length;

  expect((await waitAll(rig.server)).notices.map((n) => n.meta?.["code"])).toContain(code);
  const afterFirstRound = preflights();
  for (let round = 0; round < 3; round += 1) await waitAll(rig.server);
  expect(preflights()).toBe(afterFirstRound);
});

it("换号重起以后，花名册里新负责人写的是设备代号，不是真设备名", async () => {
  const rig = await bootRelaunch({ toml: remoteToml });
  const { groupId } = directOk(await startDirect(rig.server, { name: "lead-swapped" }), "start on box2");
  const next = await relaunchLead(rig, leadAddressIn(rig, "lead-swapped"));
  const roster = WorkGroupRosterDocSchema.parse(rig.h.core.readDoc(`owg-${groupId}`).value);
  expect(roster.leadTerminalId).toBe(next.address.replace(`${REMOTE}/`, "m2:"));
});

it.each(["m2:t9", "m2/t9", `${REMOTE}/t9`])("登记开发设备上已有的终端当负责人，写成 %s：他报整组做完，看板都认得出", async (ref) => {
  const h = await createLaunchHarness();
  const { server } = await bootLaunch(h);
  await h.core.addTerminal("m2:t9");
  const { groupId } = await startGroup(server, ref);
  okJson(await report(server, groupId, "m2/t9", 1, donePayload("1854")), "lead reports the group done");
  const roster = WorkGroupRosterDocSchema.parse(h.core.readDoc(`owg-${groupId}`).value);
  const inbox = WorkGroupInboxDocSchema.parse(h.core.readDoc(`oin-${groupId}`).value);
  expect([...extractCompletedGroupIds([roster], new Map([[groupId, inbox]]))]).toEqual([groupId]);
});

it("没写设备、角色表把负责人放在开发设备上：~ 开头的目录不拿主控机的家目录去展开", async () => {
  const rig = await bootRelaunch({ toml: remoteToml });
  const { groupId } = directOk(await startDirect(rig.server, { name: "lead-first" }), "start on box2");
  await startDirect(rig.server, { name: "lead-home", cwd: "~/repo" }, roleToken(rig.server, "dispatcher", groupId));
  const cwds = rig.h.spawn.started().filter((run) => run.params.labels?.["orca.name"] === "lead-home").map((run) => run.params.cwd ?? "");
  expect(cwds.filter((cwd) => cwd.startsWith("~") || cwd.includes(rig.h.root)), "拒掉，或者按那台自己的家目录展开").toEqual([]);
});

it("两台设备的家目录同名：没写设备、给的是绝对路径，照样在开发设备上按原样用", async () => {
  const rig = await bootRelaunch({ toml: remoteToml });
  const { groupId } = directOk(await startDirect(rig.server, { name: "lead-first" }), "start on box2");
  const dispatcher = roleToken(rig.server, "dispatcher", groupId);
  const runOf = (name: string) => rig.h.spawn.started().find((run) => run.params.labels?.["orca.name"] === name)?.params;
  directOk(await startDirect(rig.server, { name: "lead-hub", machine: "m1", cwd: "~/repo" }, dispatcher), "learn the controller's home");
  const sameOnBoth = runOf("lead-hub")?.cwd ?? "";
  expect(sameOnBoth).toMatch(/^\/.+\/repo$/u);

  directOk(await startDirect(rig.server, { name: "lead-same-home", cwd: sameOnBoth }, dispatcher), "an absolute path that also exists on box2");
  expect(runOf("lead-same-home")).toMatchObject({ on: REMOTE, cwd: sameOnBoth });
});
