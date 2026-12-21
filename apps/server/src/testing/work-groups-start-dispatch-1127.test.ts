// 验收测试：#1127（#1010 子单 1）标准 1、2、4、5——POST /work-groups 不传 leadTerminalId 时一条命令起组：
// 主控机固定底座 orca-base（orca.role=base、noParent、keep）+ 挂在底座下的负责人（ADR 0026 标签、首条提示带章程），
// 第二组复用同一个底座；远端设备与越权一律拒；传 leadTerminalId 的旧用法照常。
// 黑盒：真后台 + 假 herdr-core（见 work-groups-start-dispatch-1127-test-fixture.ts 顶部的接口约定），
// 只看 HTTP 返回、terminal.run / terminal.send 参数与主控机 owg- / oin- 文档。章程原文取自 @orca-board/charters。
import { resolveRoleCharterBundle } from "@orca-board/charters";
import { StartWorkGroupOutputSchema, WorkGroupInboxDocSchema, WorkGroupRosterDocSchema } from "@orca-board/contract";
import { afterEach, expect, it } from "vitest";
import { z } from "zod";
import { statusAndCode, type ApiResult } from "../device-pairing-test-fixture.ts";
import { okJson, startGroup } from "./work-groups-805-test-fixture.ts";
import { REMOTE, roleToken } from "./work-groups-855-test-fixture.ts";
import {
  ACCOUNT, SMALL_LEAD_CHARTER, baseRuns, bootLaunch, createLaunchHarness, directOk, firstPromptTo, isMasterRun,
  launchedNamed, runLaunchCleanups, sameTerminal, squash, startDirect, startDispatch, type LaunchHarness,
} from "./work-groups-start-dispatch-1127-test-fixture.ts";

afterEach(runLaunchCleanups);

const PROMPT = "Own block A of issue 1127: wire the direct start command.";
/** 拒绝原因须点明只能在主控机 m1 跑（远端 / 主控 / 固定等字样之一）。 */
const REMOTE_REASON = /(remote|master|controller|pinned|only|主控|远端)/iu;
const REMOTE_MACHINES = [REMOTE, "m2"] as const;

async function startInEmpty(body: Readonly<Record<string, unknown>> = {}) {
  const h = await createLaunchHarness();
  const { server } = await bootLaunch(h);
  const res = await startDirect(server, { name: "lead-1127", prompt: PROMPT, ...body });
  const start = directOk(res, "workGroups.start (direct)");
  return { h, server, start, raw: okJson(res, "workGroups.start (direct)") };
}

function onlyBase(h: LaunchHarness) {
  const bases = baseRuns(h);
  expect(bases, `应只建一个底座；terminal.run: ${JSON.stringify(h.launch.spawn.runs.map((r) => r.params))}`).toHaveLength(1);
  const [base] = bases;
  if (base === undefined) throw new Error("no base terminal");
  return base;
}

/** 400 INVALID_INPUT，且回包（不绑字段位置）里写明只能在主控机 m1 跑、不能在远端跑。 */
function expectRemoteRefused(res: ApiResult, label: string): void {
  expect({ label, ...statusAndCode(res) }, res.text.slice(0, 400)).toEqual({ label, status: 400, code: "INVALID_INPUT" });
  expect(res.text, `${label}: 须说明只能在主控机 m1 运行`).toMatch(/\bm1\b/u);
  expect(res.text, `${label}: 须说明不能在远端运行的原因`).toMatch(REMOTE_REASON);
}

it("#1127 标准1：空环境 POST /work-groups（不传 leadTerminalId）→ 主控机自动建固定底座 orca-base（orca.role=base、noParent、keep），返回 baseTerminalId 指向它", async () => {
  const { h, start } = await startInEmpty();
  const base = onlyBase(h);
  expect(base.params).toMatchObject({ name: "orca-base", noParent: true, keep: true, labels: { "orca.role": "base" } });
  expect(isMasterRun(base), `底座须在主控机起：on=${String(base.params.on)}`).toBe(true);
  expect(sameTerminal(start.baseTerminalId, base.address), `baseTerminalId=${start.baseTerminalId} 应指向 ${base.address}`).toBe(true);
});

it("#1127 标准1：负责人在主控机起、挂在底座下（parent = 底座地址），标签 group / orca.role / orca.ticket / orca.model / orca.provider / orca.name / orca.account 齐备", async () => {
  const { h, start } = await startInEmpty();
  const base = onlyBase(h);
  const lead = launchedNamed(h, "lead-1127");
  expect(isMasterRun(lead), `负责人须在主控机起：on=${String(lead.params.on)}`).toBe(true);
  expect(sameTerminal(lead.params.parent, base.address), `负责人 parent=${String(lead.params.parent)} 应指向底座 ${base.address}`).toBe(true);
  expect(lead.params.labels).toMatchObject({
    group: start.groupId, "orca.role": "lead", "orca.ticket": "1127", "orca.model": "gemini-4-neon-high",
    "orca.provider": "agy", "orca.name": "lead-1127", "orca.account": ACCOUNT,
  });
});

it("#1127 标准1：负责人收到的第一条提示含 @orca-board/charters 渲染出的负责人章程，也含补充 prompt", async () => {
  const { h } = await startInEmpty();
  const lead = launchedNamed(h, "lead-1127");
  const text = await firstPromptTo(h, lead.address);
  expect(squash(text)).toContain(squash(resolveRoleCharterBundle("lead").roleCharter));
  expect(squash(text)).toContain(squash(PROMPT));
});

it("#1127 标准1：owg-<groupId> 与 oin-<groupId> 已初始化、leadTerminalId 指向新负责人；返回过契约 StartWorkGroupOutputSchema 且 leadLaunched: true", async () => {
  const { h, start, raw } = await startInEmpty();
  const lead = launchedNamed(h, "lead-1127");
  const roster = WorkGroupRosterDocSchema.parse(h.core.readDoc(`owg-${start.groupId}`).value);
  expect(sameTerminal(roster.leadTerminalId, lead.address), `owg leadTerminalId=${roster.leadTerminalId} 应指向 ${lead.address}`).toBe(true);
  expect({ groupId: roster.groupId, issueNumber: roster.issueNumber }).toEqual({ groupId: start.groupId, issueNumber: 1127 });
  const inbox = WorkGroupInboxDocSchema.parse(h.core.readDoc(`oin-${start.groupId}`).value);
  expect({ groupId: inbox.groupId, entries: inbox.entries }).toEqual({ groupId: start.groupId, entries: [] });
  expect(sameTerminal(start.workGroup.leadTerminalId, lead.address)).toBe(true);
  const checked = StartWorkGroupOutputSchema.safeParse(raw);
  expect(checked.success, `直起模式的返回须过契约 StartWorkGroupOutputSchema：${checked.error?.message ?? ""}`).toBe(true);
});

it("#1127 标准2：第二组用自定义小块负责人 lead_small 起——复用同一个底座（不重建），两组负责人的 parent 都指向它，返回的 baseTerminalId 相同", async () => {
  const { h, server, start: first } = await startInEmpty({ name: "lead-big" });
  const second = directOk(await startDirect(server, { leadRole: "lead_small", name: "lead-small" }), "workGroups.start (lead_small)");
  const base = onlyBase(h);
  const big = launchedNamed(h, "lead-big");
  const small = launchedNamed(h, "lead-small");
  expect(second.groupId).not.toBe(first.groupId);
  expect([big, small].map((run) => sameTerminal(run.params.parent, base.address)), "两组负责人都挂在同一个底座下").toEqual([true, true]);
  expect([first, second].map((s) => sameTerminal(s.baseTerminalId, base.address)), "两次返回的 baseTerminalId 都是同一个底座").toEqual([true, true]);
});

it("#1127 标准2：大块 lead 与小块 lead_small 各用各角色的模型、标签与章程", async () => {
  const { h, server, start: first } = await startInEmpty({ name: "lead-big" });
  const second = directOk(await startDirect(server, { leadRole: "lead_small", name: "lead-small" }), "workGroups.start (lead_small)");
  const big = launchedNamed(h, "lead-big");
  const small = launchedNamed(h, "lead-small");
  expect(big.params.labels).toMatchObject({ group: first.groupId, "orca.role": "lead", "orca.model": "gemini-4-neon-high", "orca.provider": "agy" });
  expect(small.params.labels).toMatchObject({
    group: second.groupId, "orca.role": "lead_small", "orca.model": "gemini-helium-high", "orca.provider": "agy",
    "orca.ticket": "1127", "orca.name": "lead-small", "orca.account": ACCOUNT,
  });
  expect(squash(await firstPromptTo(h, small.address))).toContain(squash(SMALL_LEAD_CHARTER));
  expect(squash(await firstPromptTo(h, big.address))).toContain(squash(resolveRoleCharterBundle("lead").roleCharter));
});

for (const machine of REMOTE_MACHINES) {
  it(`#1127 标准4：POST /work-groups 直起负责人传远端设备 ${machine} → 400 INVALID_INPUT 并说明只能在主控机 m1 跑，不建底座、不起终端`, async () => {
    const h = await createLaunchHarness();
    const { server } = await bootLaunch(h);
    const res = await startDirect(server, { machine, name: "lead-remote" });
    expectRemoteRefused(res, `start on ${machine}`);
    expect(h.launch.spawn.runs, "拒绝时不能调 terminal.run（底座与负责人都不起）").toEqual([]);
  });

  it(`#1127 标准4：POST /work-groups/dispatch 起调度传远端设备 ${machine} → 400 INVALID_INPUT 并说明只能在主控机 m1 跑，不起终端`, async () => {
    const h = await createLaunchHarness();
    const { server } = await bootLaunch(h);
    const res = await startDispatch(server, { machine, name: "dispatch-remote" });
    expectRemoteRefused(res, `dispatch on ${machine}`);
    expect(h.launch.spawn.runs, "拒绝时不能调 terminal.run").toEqual([]);
  });
}

it("#1127 标准4：普通 worker 与 lead 的角色凭证调 POST /work-groups/dispatch 一律 403，不起终端", async () => {
  const h = await createLaunchHarness({ existingLead: true });
  const { server } = await bootLaunch(h);
  const { groupId } = await startGroup(server);
  const outcomes: { readonly role: string; readonly status: number }[] = [];
  for (const role of ["worker", "lead"]) {
    const res = await startDispatch(server, { name: `dispatch-by-${role}` }, roleToken(server, role, groupId));
    outcomes.push({ role, status: statusAndCode(res).status });
  }
  expect(outcomes).toEqual([{ role: "worker", status: 403 }, { role: "lead", status: 403 }]);
  expect(h.launch.spawn.runs).toEqual([]);
});

it("#1127 标准5：既有传 leadTerminalId 的 POST /work-groups 照常通过——登记现有终端为负责人、返回过契约，不另起底座或负责人", async () => {
  const h = await createLaunchHarness({ existingLead: true });
  const { server } = await bootLaunch(h);
  const { groupId, body } = await startGroup(server);
  const checked = StartWorkGroupOutputSchema.safeParse(body);
  expect(checked.success, checked.error?.message ?? "").toBe(true);
  const roster = WorkGroupRosterDocSchema.parse(h.core.readDoc(`owg-${groupId}`).value);
  expect(sameTerminal(roster.leadTerminalId, "t1")).toBe(true);
  expect(z.looseObject({ leadLaunched: z.boolean().optional() }).parse(body).leadLaunched).not.toBe(true);
  expect(h.launch.spawn.runs, "旧用法不起新终端").toEqual([]);
});
