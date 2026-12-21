// 验收测试：#1127（#1010 子单 1）标准 3——POST /work-groups/dispatch 起调度：在主控机起、noParent、不进任何工作组、
// ADR 0026 标签齐备、首条提示带调度章程与事件原文；调度退出（finished / removed）只清理它自己、不碰活跃工作组；
// 往上报沿用两步写法（本机 orca.report* 标签 + POST /work-groups/dispatch/report 写进 oin-dispatch，按 from + seq 去重）。
// 黑盒：真后台 + 假 herdr-core（接口约定见 work-groups-start-dispatch-1127-test-fixture.ts 顶部）。
// 凭证是否吊销看用它调 GET /slots 是不是 401（调度不在任何组里，未吊销时可能是 200 或 403，只要不是 401）。
import * as contractModule from "@orca-board/contract";
import { resolveRoleCharterBundle } from "@orca-board/charters";
import { WorkGroupRosterDocSchema } from "@orca-board/contract";
import { afterEach, expect, it, vi } from "vitest";
import { z } from "zod";
import type { RunningServer } from "../index.ts";
import { SETTLE, call, donePayload, inboxEntries, okJson } from "./work-groups-805-test-fixture.ts";
import { tokenStatus } from "./work-groups-855-test-fixture.ts";
import {
  ACCOUNT, EVENT, baseRuns, bootLaunch, createLaunchHarness, directOk, dispatchOk, firstPromptTo, isMasterRun,
  launchAssets, launchedNamed, launchedRole, reportDispatch, runLaunchCleanups, sameTerminal, squash, startDirect,
  startDispatch, type LaunchHarness,
} from "./work-groups-start-dispatch-1127-test-fixture.ts";

afterEach(runLaunchCleanups);

const LINK = "https://example.com/org/repo/pull/1127";
const ReportOutputSchema = z.looseObject({ inboxDocName: z.literal("oin-dispatch"), duplicate: z.boolean(), entry: z.looseObject({ seq: z.number() }) });
const GroupListSchema = z.looseObject({ workGroups: z.array(z.looseObject({ groupId: z.string() })) });

async function dispatchOnly(h: LaunchHarness) {
  const { server } = await bootLaunch(h);
  const output = dispatchOk(await startDispatch(server, { name: "dispatch-1127" }), "workGroups.dispatch");
  return { server, output, run: launchedRole(h, "dispatcher") };
}

/** 先直起一个工作组（底座 + 负责人），再起调度。 */
async function groupThenDispatch(h: LaunchHarness) {
  const { server } = await bootLaunch(h);
  const group = directOk(await startDirect(server, { name: "lead-1127" }), "workGroups.start (direct)");
  const output = dispatchOk(await startDispatch(server, { name: "dispatch-1127" }), "workGroups.dispatch");
  const [base] = baseRuns(h);
  if (base === undefined) throw new Error("direct start built no base terminal");
  return { server, group, output, base, lead: launchedNamed(h, "lead-1127"), run: launchedRole(h, "dispatcher") };
}

async function liveAddresses(h: LaunchHarness): Promise<readonly string[]> {
  const listed = await h.launch.client.listTerminals(false);
  return listed.terminals.filter((t) => t.state === "live").map((t) => t.address);
}

async function groupIds(server: RunningServer): Promise<readonly string[]> {
  return GroupListSchema.parse(okJson(await call(server, "GET", "/work-groups"), "workGroups.list")).workGroups.map((g) => g.groupId);
}

it("#1127 标准3：起调度——主控机、noParent、不传 parent、不贴 group 标签，orca.role / provider / model / name / account 齐备", async () => {
  const h = await createLaunchHarness();
  const { run } = await dispatchOnly(h);
  expect(isMasterRun(run), `调度须在主控机起：on=${String(run.params.on)}`).toBe(true);
  expect({ noParent: run.params.noParent, parent: run.params.parent }).toEqual({ noParent: true, parent: undefined });
  expect(Object.keys(run.params.labels ?? {}), "调度不进任何工作组").not.toContain("group");
  expect(run.params.labels).toMatchObject({
    "orca.role": "dispatcher", "orca.provider": "agy", "orca.model": "gemini-4-neon-high", "orca.name": "dispatch-1127", "orca.account": ACCOUNT,
  });
});

it("#1127 标准3：起调度的返回为 { dispatchId, terminalId, address, machine, role, aiProgram, model, inboxDocName: oin-dispatch }，且与起的终端一致", async () => {
  const h = await createLaunchHarness();
  const { output, run } = await dispatchOnly(h);
  expect(output).toMatchObject({ machine: "m1", role: "dispatcher", aiProgram: "agy", model: "gemini-4-neon-high", inboxDocName: "oin-dispatch" });
  expect([sameTerminal(output.address, run.address), sameTerminal(output.terminalId, run.address)]).toEqual([true, true]);
  const schema: unknown = Reflect.get(contractModule, "DispatchWorkGroupsOutputSchema");
  expect(schema instanceof z.ZodType, "契约须导出 DispatchWorkGroupsOutputSchema").toBe(true);
  const checked = schema instanceof z.ZodType ? schema.safeParse(output) : null;
  expect(checked?.success, checked?.error?.message ?? "").toBe(true);
});

it("#1127 标准3：调度收到的第一条提示含 @orca-board/charters 渲染出的调度章程与 event 原文", async () => {
  const h = await createLaunchHarness();
  const { run } = await dispatchOnly(h);
  const text = squash(await firstPromptTo(h, run.address));
  expect(text).toContain(squash(resolveRoleCharterBundle("dispatcher").roleCharter));
  expect(text).toContain(squash(EVENT));
});

it("#1127 标准3：已有活跃工作组时起调度，调度不登记进该组花名册，也不当底座或负责人的父终端", async () => {
  const h = await createLaunchHarness();
  const { group, run, lead, base } = await groupThenDispatch(h);
  const roster = WorkGroupRosterDocSchema.parse(h.core.readDoc(`owg-${group.groupId}`).value);
  expect(roster.members.filter((m) => sameTerminal(m.address, run.address) || sameTerminal(m.terminalId, run.address))).toEqual([]);
  expect([lead, base].map((r) => sameTerminal(r.params.parent, run.address))).toEqual([false, false]);
});

for (const exit of ["finished", "removed"] as const) {
  it(`#1127 标准3：调度 ${exit} 后只清理调度自己（它的凭证吊销），活跃工作组的负责人、底座、花名册与凭证都不受影响`, async () => {
    const h = await createLaunchHarness();
    const { server, group, run, lead, base } = await groupThenDispatch(h);
    const dispatcherToken = launchAssets(h, run).token;
    const leadToken = launchAssets(h, lead).token;
    expect(await tokenStatus(server, dispatcherToken), "调度凭证起好后可用").not.toBe(401);
    await (exit === "finished" ? h.core.finish(run.address) : h.core.remove(run.address));
    await vi.waitFor(async () => {
      expect(await tokenStatus(server, dispatcherToken), "调度退出后它自己的凭证应吊销").toBe(401);
    }, SETTLE);
    expect([...h.core.kills, ...h.core.removes].filter((a) => a === lead.address || a === base.address), "不能连带关掉负责人或底座").toEqual([]);
    expect(await liveAddresses(h)).toEqual(expect.arrayContaining([lead.address, base.address]));
    expect(await groupIds(server), "工作组仍在").toContain(group.groupId);
    const roster = WorkGroupRosterDocSchema.parse(h.core.readDoc(`owg-${group.groupId}`).value);
    expect(sameTerminal(roster.leadTerminalId, lead.address)).toBe(true);
    expect(await tokenStatus(server, leadToken), "负责人凭证不受影响").toBe(200);
  });
}

it("#1127 标准3：两步上报——本机贴好 orca.report* 后 POST /work-groups/dispatch/report 写进 oin-dispatch；同一 from + seq 重报去重", async () => {
  const h = await createLaunchHarness();
  const { server, output, run } = await dispatchOnly(h);
  const token = launchAssets(h, run).token;
  await h.core.setLabels(run.address, { "orca.report": "done", "orca.report.seq": "1", "orca.report.ref": LINK });
  const body = { from: output.terminalId, seq: 1, report: { ...donePayload("1127"), links: [LINK] } };
  const first = ReportOutputSchema.parse(okJson(await reportDispatch(server, body, token), "workGroups.reportDispatch #1"));
  const again = ReportOutputSchema.parse(okJson(await reportDispatch(server, body, token), "workGroups.reportDispatch #1 again"));
  expect([first.duplicate, again.duplicate]).toEqual([false, true]);
  expect([first.entry.seq, again.entry.seq]).toEqual([1, 1]);
  const entries = inboxEntries(h, "dispatch");
  expect(entries.map((e) => ({ seq: e["seq"], kind: e["kind"], links: e["links"] }))).toEqual([{ seq: 1, kind: "done", links: [LINK] }]);
});
