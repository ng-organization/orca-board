// 验收测试：升级后台以后，把正在跑的角色手里的 orca 换成新的。真后台 + 假 herdr-core，只看设备上的文件、看板接口和日志。
//
// 「升级」= 停掉旧后台，角色手里留着上一版写下的 orca，用同一个数据目录、同一个核心起新后台。换好的标准：跟新后台新起的角色手里那份一字不差。
// 没换成的写在看板现成的「最近错误」里（GET /board/recent-errors）：点到是哪个（显示名或 m2:t101 这种编号）、为什么、怎么办，不带本机路径。
import { posix } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import type { RunningServer } from "../index.ts";
import { PROJECT_ID, startGroup } from "./work-group-api-test-fixture.ts";
import { REMOTE } from "./work-group-core-test-fixture.ts";
import { call, okJson, runCleanups } from "./work-group-server-test-fixture.ts";
import {
  bootOn, createRefreshHarness, expectSwapped, freshOrca, logText, mentions, orcaOf, plantTerminal, recentErrors, reportedFor, shutDown,
  startDispatcher, retire, startLead, startWorker, stopServers, tokenOf, type RefreshHarness, type Role,
} from "./work-groups-role-cli-refresh-test-fixture.ts";

afterEach(async () => {
  vi.useRealTimers();
  await stopServers();
  await runCleanups();
});

const DIR = "/tmp/orca-role.";
const OFFLINE = /offline|not connected|disconnected|unreachable|unavailable|离线|不在线|连不上/iu;
const REFUSED = /permission|denied|writ|写/iu;
const WHAT_TO_DO = /reconnect|restart|relaunch|again|retr|when|until|重|再/iu;

interface Team {
  readonly h: RefreshHarness;
  readonly old: RunningServer;
  readonly lead: Role & { readonly groupId: string };
  readonly dispatcher: Role;
  readonly here: Role;
  readonly there: Role;
}

/** 旧后台起好一组人：负责人、调度、主控机上一个工人、远端 box2 上一个工人。 */
async function team(): Promise<Team> {
  const h = await createRefreshHarness();
  const old = await bootOn(h);
  const lead = await startLead(h, old);
  const dispatcher = await startDispatcher(h, old);
  const here = await startWorker(h, old, lead.groupId, "wk-here", "m1");
  const there = await startWorker(h, old, lead.groupId, "wk-there", REMOTE);
  return { h, old, lead, dispatcher, here, there };
}

/** 远端断开或连上：核心推一份重连快照。 */
async function remoteTurns(h: RefreshHarness, state: "connected" | "unreachable"): Promise<void> {
  h.disk.setRemote(state);
  await h.core.setRemoteState(state);
}

/** 再过一分钟：后台按点醒来要做的都做一遍（要先开假时间）。 */
async function aMinuteLater(server: RunningServer): Promise<void> {
  for (let i = 0; i < 4; i += 1) {
    await vi.advanceTimersByTimeAsync(15_000);
    await recentErrors(server);
  }
}

/** 目录里除 orca 以外的全部文件。 */
function besides(h: RefreshHarness, role: Role): unknown {
  return h.disk.tree(role.machine, role.dir)?.filter((file) => file.path !== role.orca);
}

async function namedInErrors(server: RunningServer, roles: readonly Role[]): Promise<readonly string[]> {
  const items = await recentErrors(server);
  return roles.filter((role) => items.some((item) => mentions(item.summary, role))).map((role) => role.name);
}

it("负责人、调度、主控机和远端的工人都换上新的；权限照旧，凭证和目录里别的文件一个没动，也没多出文件", async () => {
  const { h, old, lead, dispatcher, here, there } = await team();
  const roles = [lead, dispatcher, here, there];
  await retire(h, old, roles);
  const before = roles.map((role) => besides(h, role));
  const server = await bootOn(h);
  const wanted = await freshOrca(h, server, lead.groupId);
  await expectSwapped(h, roles, wanted);
  expect(roles.map((role) => orcaOf(h, role).mode)).toEqual(roles.map(() => 0o700));
  expect(roles.map((role) => besides(h, role))).toEqual(before);
  expect(await namedInErrors(server, roles)).toEqual([]);
});

it("一台不在线、一个写不进去：点到是哪两个、为什么、怎么办，别的照样换上，后台照样起得来；路径和凭证不外露", async () => {
  const { h, old, lead, dispatcher, here, there } = await team();
  const secrets = [lead, dispatcher, here, there].map((role) => tokenOf(h, role));
  await retire(h, old, [lead, dispatcher, here, there]);
  const [oldHere, oldThere] = [orcaOf(h, here), orcaOf(h, there)];
  const earlier = new Set(logText(h).split("\n"));
  h.disk.refuseWrites(here.dir);
  await remoteTurns(h, "unreachable");
  const server = await bootOn(h);
  await expectSwapped(h, [lead, dispatcher], await freshOrca(h, server, lead.groupId));
  const [offline, refused] = [await reportedFor(server, there), await reportedFor(server, here)];
  expect(offline.map((item) => item.summary).join("\n")).toMatch(OFFLINE);
  expect(refused.map((item) => item.summary).join("\n")).toMatch(REFUSED);
  for (const item of [...offline, ...refused]) expect(item.summary, "写清怎么办").toMatch(WHAT_TO_DO);
  expect(await namedInErrors(server, [lead, dispatcher]), "换成了的不该点名").toEqual([]);
  expect([orcaOf(h, here), orcaOf(h, there)], "没换成的还是原来那份").toEqual([oldHere, oldThere]);
  const log = logText(h).split("\n").filter((line) => !earlier.has(line));
  const logged = [here, there].filter((role) => log.some((line) => mentions(line, role) && (OFFLINE.test(line) || REFUSED.test(line))));
  expect(logged.map((role) => role.name), "日志里也写明是哪几个").toEqual([here.name, there.name]);
  const shown = `${log.join("\n")}\n${JSON.stringify(await recentErrors(server))}`;
  expect([DIR, h.root, ...secrets].filter((text) => shown.includes(text))).toEqual([]);
});

it("设备后来连上：不重启后台就接着换；只换一次、只报一次，来回断线不再写、不再报", async () => {
  const { h, old, lead, there } = await team();
  await retire(h, old, [lead, there]);
  await remoteTurns(h, "unreachable");
  vi.useFakeTimers({ shouldAdvanceTime: true });
  const server = await bootOn(h);
  const wanted = await freshOrca(h, server, lead.groupId);
  await reportedFor(server, there);
  await remoteTurns(h, "unreachable");
  await aMinuteLater(server);
  await remoteTurns(h, "connected");
  await aMinuteLater(server);
  await expectSwapped(h, [there], wanted);
  const swapped = orcaOf(h, there);
  for (const state of ["unreachable", "connected", "unreachable", "connected"] as const) {
    await remoteTurns(h, state);
    await aMinuteLater(server);
  }
  await startWorker(h, server, lead.groupId, "wk-later", REMOTE);
  expect(orcaOf(h, there), "同一份文件，没有再写").toEqual(swapped);
  const reports = (await recentErrors(server)).filter((item) => mentions(item.summary, there));
  expect(reports.reduce((sum, item) => sum + item.count, 0), JSON.stringify(reports)).toBe(1);
});

it("已经收掉的不碰，也不重新建出目录；还在跑、目录却没了的，同样不建，写明没换成", async () => {
  const { h, old, lead, dispatcher, here, there } = await team();
  await h.core.finish(there.address);
  await vi.waitFor(() => { expect(h.disk.tree(there.machine, there.dir)).toBeNull(); });
  await retire(h, old, [lead, dispatcher, here]);
  await h.core.finish(dispatcher.address);
  h.disk.drop(dispatcher.machine, dispatcher.dir);
  h.disk.drop(here.machine, here.dir);
  const server = await bootOn(h);
  await expectSwapped(h, [lead], await freshOrca(h, server, lead.groupId));
  await reportedFor(server, here);
  expect([dispatcher, here, there].map((role) => h.disk.tree(role.machine, role.dir))).toEqual([null, null, null]);
  expect(await namedInErrors(server, [dispatcher, there]), "已经收掉的不用报").toEqual([]);
});

it.each(["before", "after"] as const)("换到一半后台没了（断在写的那一步 %s）：留下的是完整的一份，再起一次就换好，不留多余文件", async (at) => {
  const { h, old, lead, there } = await team();
  await retire(h, old, [lead, there]);
  const names = h.disk.tree(there.machine, there.dir)?.map((file) => file.path);
  const outdated = orcaOf(h, there);
  h.disk.watch(there.machine, there.orca);
  const reached = h.disk.cutAtFirstChange(there.dir, at);
  const dying = await bootOn(h);
  await vi.waitFor(() => Promise.race([reached, Promise.reject(new Error("the new backend never tried to refresh the role"))]), { timeout: 1_000 });
  await shutDown(h, dying);
  const left = orcaOf(h, there);
  const server = await bootOn(h);
  const wanted = await freshOrca(h, server, lead.groupId);
  await expectSwapped(h, [there], wanted);
  expect([outdated.text, wanted]).toContain(left.text);
  expect([left.mode, orcaOf(h, there).mode]).toEqual([0o700, 0o700]);
  expect(h.disk.tree(there.machine, there.dir)?.map((file) => file.path)).toEqual(names);
});

it("换的那一刻角色正好在用：每一步之后都是完整的旧的或完整的新的、都能执行，不在原文件上改", async () => {
  const { h, old, lead, there } = await team();
  await retire(h, old, [lead, there]);
  const outdated = orcaOf(h, there);
  h.disk.watch(there.machine, there.orca);
  const server = await bootOn(h);
  const wanted = await freshOrca(h, server, lead.groupId);
  await expectSwapped(h, [there], wanted);
  const partial = h.disk.seen.filter((face) => face === null || face.mode !== 0o700 || ![outdated.text, wanted].includes(face.text));
  expect(partial).toEqual([]);
  expect(orcaOf(h, there).ino, "整份换掉，手里正读着旧的那份不受影响").not.toBe(outdated.ino);
});

/** 手工摆一个升级前就在跑的老负责人：启动参数是 `argv`，后台没有它目录的记录。 */
async function plantLead(h: RefreshHarness, server: RunningServer, like: Role, id: string, name: string, argv: readonly string[]): Promise<Role> {
  const labels = { ...like.labels, "orca.name": name };
  await plantTerminal(h, id, labels, argv);
  const { groupId } = await startGroup(server, id);
  await h.core.setLabels(id, { group: groupId });
  return { ...like, address: id.slice(id.indexOf(":") + 1), name, argv, labels: { ...labels, group: groupId } };
}

function copyRoleDir(h: RefreshHarness, from: Role, dir: string, only: (path: string) => boolean = () => true): void {
  for (const file of h.disk.tree(from.machine, from.dir) ?? []) {
    if (only(file.path)) h.disk.put("m1", posix.join(dir, file.path.slice(from.dir.length)), file.text, file.mode);
  }
}

it("升级前就在跑、后台没记目录的老角色：启动参数里认得出就换上，认不出的写明没换成", async () => {
  const h = await createRefreshHarness();
  const old = await bootOn(h);
  const lead = await startLead(h, old);
  const dir = `${DIR}OldLead001`;
  copyRoleDir(h, lead, dir);
  const known = await plantLead(h, old, lead, "m1:t901", "old-known", lead.argv.map((arg) => arg.replaceAll(lead.dir, dir)));
  const unknown = await plantLead(h, old, lead, "m1:t902", "old-unknown", ["codex", "--model", "gpt-5", "--cd", "/srv/work"]);
  await retire(h, old, [lead, { machine: "m1", dir }]);
  const server = await bootOn(h);
  const swapped = { ...known, dir, orca: posix.join(dir, "orca") };
  await expectSwapped(h, [swapped], await freshOrca(h, server, lead.groupId));
  expect(orcaOf(h, swapped).mode).toBe(0o700);
  const [report] = await reportedFor(server, unknown);
  expect(report?.summary).toMatch(WHAT_TO_DO);
  expect(await namedInErrors(server, [known])).toEqual([]);
});

it("启动参数里写着别的目录的，一个字都不写：不是产品建的、里面没有 orca 的、已经不在的；交办人自己开的 AI 不碰也不报", async () => {
  const h = await createRefreshHarness();
  const old = await bootOn(h);
  const lead = await startLead(h, old);
  const [foreign, empty, missing] = ["/srv/decoy/kit", `${DIR}NoOrcaHere`, `${DIR}LongGone01`] as const;
  copyRoleDir(h, lead, foreign);
  copyRoleDir(h, lead, empty, (path) => path !== lead.orca);
  const strays: Role[] = [];
  for (const [i, dir] of [foreign, empty, missing].entries()) {
    strays.push(await plantLead(h, old, lead, `m1:t91${String(i)}`, `stray-${String(i)}`, lead.argv.map((arg) => arg.replaceAll(lead.dir, dir))));
  }
  const own = { ...lead, address: "t920", name: "owner-terminal" };
  await plantTerminal(h, "m1:t920", {}, ["claude", "--settings", `${foreign}/role-settings.json`]);
  await retire(h, old, [lead, { machine: "m1", dir: foreign }]);
  const before = [foreign, empty, missing].map((dir) => h.disk.tree("m1", dir));
  const server = await bootOn(h);
  await expectSwapped(h, [lead], await freshOrca(h, server, lead.groupId));
  for (const stray of strays) await reportedFor(server, stray);
  expect([foreign, empty, missing].map((dir) => h.disk.tree("m1", dir))).toEqual(before);
  expect(before[2]).toBeNull();
  expect(await namedInErrors(server, [own])).toEqual([]);
});

it("旁活目录里本来就没有 orca：不往里写，也不报没换成", async () => {
  const h = await createRefreshHarness();
  const old = await bootOn(h);
  const lead = await startLead(h, old);
  okJson(await call(old, "POST", "/side/start", { role: "researcher", purpose: "Look around", prompt: "Write findings.", projectId: PROJECT_ID }), "side.start");
  const run = h.spawn.started().find((r) => r.params.labels?.["orca.side"] === "1");
  const settings = run?.params.argv.find((arg) => arg.endsWith("/role-settings.json")) ?? "";
  const side: Role = { ...lead, address: run?.address ?? "", name: run?.params.labels?.["orca.name"] ?? "", dir: posix.dirname(settings) };
  const before = h.disk.tree("m1", side.dir);
  expect(before?.length).toBeGreaterThan(0);
  await retire(h, old, [lead]);
  const server = await bootOn(h);
  await expectSwapped(h, [lead], await freshOrca(h, server, lead.groupId));
  expect(h.disk.tree("m1", side.dir)).toEqual(before);
  expect(await namedInErrors(server, [side])).toEqual([]);
});
