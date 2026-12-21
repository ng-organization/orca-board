// 验收测试：#1030（#1013 子单 3）标准 1–5 的后台部分——跨组总等待 POST /work-groups/wait-all 与后台巡检接入。
// 黑盒：真后台（startServer，临时 ORCA_HOME 写 [limits] / [[account_bindings]] / [main_ahead.demo]）+ 假 herdr-core
// （#805 夹具外包巡检层：终端状态、屏幕尾部、terminal.run）+ 可控时钟；只经 HTTP 调用，只看假 core 记下的调用与接口返回。
// 标准 4 用全在临时目录里的 git 仓库（本地 bare 远端 + repoDir + deployedDir），不联网。
// 「不该发生」的断言之前，先等到后台确实看过（读过那块屏幕 / 对仓库 fetch 过），再收一轮提醒，避免空过。
// 标准 5 的命令行部分在 apps/cli/src/work-groups/work-groups.wait-all.test.ts。
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { statusAndCode } from "../device-pairing-test-fixture.ts";
import type { RunningServer } from "../index.ts";
import { toAddress } from "./work-groups-805-core-test-fixture.ts";
import { LEAD, call, donePayload, okJson, report, runCleanups, startGroup } from "./work-groups-805-test-fixture.ts";
import { roleToken } from "./work-groups-855-test-fixture.ts";
import { createMainAheadRepo, type MainAheadRepo } from "./work-groups-supervisor-git-test-fixture.ts";
import {
  ALTERNATE_ACCOUNTS, LEAD_ACCOUNT, PATROL_QUIET_SECONDS, QUOTA_PROMPT, RELAUNCH_GAP_MINUTES, STALL_MINUTES, bootSupervisor,
  drainWaitAll, noticesOf, postWaitAll, runSupervisorCleanups, supervisorToml, waitAll,
  type Notice, type SupervisorRig,
} from "./work-groups-supervisor-test-fixture.ts";

afterEach(async () => {
  await runSupervisorCleanups();
  await runCleanups();
});

const SETTLE = { timeout: 2_500, interval: 25 } as const;
const MEMBER = "m1:t7";
const LIAISON = "m1:t9";
const RosterLeadSchema = z.looseObject({ workGroup: z.looseObject({ leadTerminalId: z.string() }) });

interface Relaunch {
  readonly address: string;
  readonly account: string;
  readonly argv: string;
}

async function rosterLeadAddress(server: RunningServer, groupId: string): Promise<string> {
  const body = okJson(await call(server, "GET", `/work-groups/${groupId}`), "workGroups.get");
  return toAddress(RosterLeadSchema.parse(body).workGroup.leadTerminalId);
}

function sentText(rig: SupervisorRig, id: string): string {
  return rig.core.sendsTo(id).map((send) => send.text).join("\n");
}

function ofKind(notices: readonly Notice[], kind: string): readonly Notice[] {
  return notices.filter((n) => n.kind === kind);
}

function runAt(rig: SupervisorRig, index: number): Relaunch {
  const run = rig.core.runs[index];
  if (run === undefined) throw new Error(`terminal.run #${String(index + 1)} never happened`);
  return { address: run.address, account: run.params.labels?.["orca.account"] ?? "<no orca.account label>", argv: run.params.argv.join(" ") };
}

/** 让 `id` 停在额度提示框：屏幕尾部是额度提示，状态切到 blocked（先切 working 再切回，保证是「新一次」出现）。 */
async function stopAtQuotaPrompt(rig: SupervisorRig, id: string): Promise<void> {
  rig.core.setScreen(id, QUOTA_PROMPT);
  await rig.core.setStatus(id, "working");
  await rig.core.setStatus(id, "blocked");
}

/** 交办人起一个组（负责人 LEAD，带原账号标签），组员 MEMBER 先报一条 done，好让接手说明里能拼出收件箱。 */
async function startQuotaGroup(rig: SupervisorRig): Promise<string> {
  await rig.core.base.setLabels(LEAD, { "orca.role": "lead", "orca.name": "lead-quota", "orca.account": LEAD_ACCOUNT });
  const { groupId } = await startGroup(rig.server);
  await rig.core.base.addTerminal(MEMBER, { group: groupId, "orca.role": "worker", "orca.name": "wk-handoff" });
  okJson(await report(rig.server, groupId, MEMBER, 1, donePayload("1030-handoff")), "member report before quota");
  return groupId;
}

/** 负责人停在额度提示框，等后台换号重起出第 1 个新负责人。 */
async function firstRelaunch(rig: SupervisorRig): Promise<Relaunch> {
  await stopAtQuotaPrompt(rig, LEAD);
  await waitAll(rig.server);
  await vi.waitFor(() => { expect(rig.core.runs).toHaveLength(1); }, SETTLE);
  return runAt(rig, 0);
}

it("#1030 标准1：负责人停在额度提示框 → 后台换备选账号重起 1 次，花名册 leadTerminalId 换成新终端，新负责人收到由花名册与收件箱拼出的接手说明", async () => {
  const rig = await bootSupervisor();
  const groupId = await startQuotaGroup(rig);
  const first = await firstRelaunch(rig);
  expect(ALTERNATE_ACCOUNTS, "换用的必须是备选账号，不能还是原账号").toContain(first.account);
  expect(first.argv, "新负责人的启动命令按备选账号的绑定包装").toContain(`acct-run --account ${first.account}`);
  await vi.waitFor(async () => { expect(await rosterLeadAddress(rig.server, groupId)).toBe(first.address); }, SETTLE);
  await vi.waitFor(() => { expect(sentText(rig, first.address)).toContain("1030-handoff"); }, SETTLE);
  const handoff = sentText(rig, first.address);
  expect(handoff, "接手说明带组号（花名册）").toContain(groupId);
  expect(handoff, "接手说明列出组员（花名册）").toMatch(/\bt7\b/u);
  expect(handoff, "接手说明带收件箱里的上报").toContain("1030-handoff");
  await drainWaitAll(rig.server);
  expect(rig.core.runs, "同一次额度提示只重起一次").toHaveLength(1);
});

it("#1030 标准1：quotaRelaunchGapMinutes 间隔内新负责人又停在额度提示框，进门扫描加一轮定时巡检后也不再重起（去掉最短间隔限制此处必红）", async () => {
  const rig = await bootSupervisor();
  await startQuotaGroup(rig);
  const first = await firstRelaunch(rig);
  rig.clock.advanceMinutes(5);
  await stopAtQuotaPrompt(rig, first.address);
  await drainWaitAll(rig.server, PATROL_QUIET_SECONDS);
  expect(rig.core.runs.map((run) => run.address), `离上次重起 5 分钟 < ${String(RELAUNCH_GAP_MINUTES)} 分钟，不得再起终端`).toEqual([first.address]);
});

it("#1030 标准1：过了 quotaRelaunchGapMinutes 新负责人再停在额度提示框，才再换一次号（证明上一条的不重起来自间隔限制）", async () => {
  const rig = await bootSupervisor();
  await startQuotaGroup(rig);
  const first = await firstRelaunch(rig);
  rig.clock.advanceMinutes(RELAUNCH_GAP_MINUTES + 5);
  await stopAtQuotaPrompt(rig, first.address);
  await waitAll(rig.server);
  await vi.waitFor(() => { expect(rig.core.runs).toHaveLength(2); }, SETTLE);
  expect(runAt(rig, 1).account).not.toBe(first.account);
});

it("#1030 标准2：负责人 done、无工作中子终端、无 gemini_app 名额，时钟推过 stallMinutes 后 wait-all 与在线 liaison 各收到 1 条 lead_stalled，继续巡检不刷屏", async () => {
  const rig = await bootSupervisor();
  await rig.core.base.setLabels(LEAD, { "orca.role": "lead", "orca.name": "lead-stall" });
  await rig.core.base.addTerminal(LIAISON, { "orca.role": "liaison", "orca.name": "liaison-desk" });
  const { groupId } = await startGroup(rig.server);
  await rig.core.setStatus(LEAD, "done");

  rig.clock.advanceMinutes(STALL_MINUTES - 1);
  expect(ofKind(await drainWaitAll(rig.server), "lead_stalled"), "还没到阈值不报").toEqual([]);

  rig.clock.advanceMinutes(2);
  const hit = await waitAll(rig.server, { timeoutSeconds: 2 });
  expect(noticesOf(hit, "lead_stalled").map((n) => n.groupId)).toEqual([groupId]);
  await vi.waitFor(() => { expect(rig.core.sendsTo(LIAISON)).toHaveLength(1); }, SETTLE);
  expect(sentText(rig, LIAISON), "直推给对接的内容要说明是哪个组 / 哪个负责人").toMatch(new RegExp(`${groupId}|lead-stall`, "u"));

  rig.clock.advanceMinutes(STALL_MINUTES);
  const again = await drainWaitAll(rig.server);
  rig.clock.advanceMinutes(1);
  const third = await drainWaitAll(rig.server);
  expect(ofKind([...again, ...third], "lead_stalled"), "同一次停顿只报一次").toEqual([]);
  expect(rig.core.sendsTo(LIAISON), "对接终端也只收到一次").toHaveLength(1);
});

it("#1030 标准3：两个工作组同时上报，单次 wait-all 收到全部 2 条 report（不漏不覆盖），再调不重复返回", async () => {
  const rig = await bootSupervisor();
  const leadB = "m1:t2";
  await rig.core.base.addTerminal(leadB);
  const groupA = (await startGroup(rig.server, LEAD)).groupId;
  const groupB = (await startGroup(rig.server, leadB)).groupId;
  await rig.core.base.addTerminal("m1:t5", { group: groupA, "orca.role": "worker" });
  await rig.core.base.addTerminal("m1:t6", { group: groupB, "orca.role": "worker" });
  const [resA, resB] = await Promise.all([
    report(rig.server, groupA, "m1:t5", 1, donePayload("1030-group-a")),
    report(rig.server, groupB, "m1:t6", 1, donePayload("1030-group-b")),
  ]);
  okJson(resA, "report group A");
  okJson(resB, "report group B");

  const reports = noticesOf(await waitAll(rig.server, { timeoutSeconds: 2 }), "report");
  expect(reports.map((n) => n.groupId).sort()).toEqual([groupA, groupB].sort());
  expect(JSON.stringify(reports.find((n) => n.groupId === groupA))).toContain("1030-group-a");
  expect(JSON.stringify(reports.find((n) => n.groupId === groupB))).toContain("1030-group-b");
  expect(new Set(reports.map((n) => n.dedupeKey)).size, "两条各有自己的 dedupeKey").toBe(2);
  expect(ofKind(await drainWaitAll(rig.server), "report"), "已收过的上报不再返回").toEqual([]);
});

describe("#1030 标准4：主干新合入（临时 git 仓库，不联网）", () => {
  let repo: MainAheadRepo | null = null;
  let docsSha = "";
  // 建仓与「只改文档」的合入放在这里：后台起来后第一轮扫描看到的主干就领先部署目录一个只改 docs/note.md 的提交。
  beforeAll(() => {
    repo = createMainAheadRepo();
    docsSha = repo.pushCommit("docs/note.md", "# note\n\nmore words\n", "docs: expand the note");
  });
  afterAll(() => { repo?.dispose(); });

  it("#1030 标准4：主干新合入只改 docs/note.md 不报 main_ahead；再合入改 src/app.ts 的提交报 1 条，再扫不重复", async () => {
    if (repo === null) throw new Error("main-ahead repo was not created");
    const git = repo;
    const rig = await bootSupervisor(supervisorToml({ repoDir: git.repoDir, deployedDir: git.deployedDir }));
    const docsOnly = await drainWaitAll(rig.server);
    await vi.waitFor(() => { expect(git.fetchedHead(), "后台应当已 fetch 到这次只改文档的合入").toBe(docsSha); }, SETTLE);
    expect(ofKind(docsOnly, "main_ahead"), "只改文档不报（晚到的误报也会在下一步多出一条而被抓到）").toEqual([]);

    const headSha = git.pushCommit("src/app.ts", "export const app = 2;\n", "feat: bump the app entry");
    const ahead = noticesOf(await waitAll(rig.server, { timeoutSeconds: 2 }), "main_ahead");
    expect(ahead).toHaveLength(1);
    expect(JSON.stringify(ahead[0]), "提醒里能认出是哪个提交").toMatch(new RegExp(`${headSha.slice(0, 7)}|bump the app entry`, "u"));

    const stamp = git.fetchStampMs();
    const again = await drainWaitAll(rig.server);
    await vi.waitFor(() => { expect(git.fetchStampMs(), "后台应当又扫过一轮").toBeGreaterThan(stamp); }, SETTLE);
    expect(ofKind([...again, ...await drainWaitAll(rig.server)], "main_ahead"), "同一个主干提交只报一次").toEqual([]);
  });
});

it("#1030 标准5：普通第二层工人凭证调 POST /work-groups/wait-all 返回 403 FORBIDDEN，交办人照常 200", async () => {
  const rig = await bootSupervisor();
  const { groupId } = await startGroup(rig.server);
  const denied = await postWaitAll(rig.server, { timeoutSeconds: 1 }, roleToken(rig.server, "worker", groupId));
  expect(statusAndCode(denied)).toEqual({ status: 403, code: "FORBIDDEN" });
  const owner = await waitAll(rig.server);
  expect(owner.reason).not.toBe("aborted");
});
