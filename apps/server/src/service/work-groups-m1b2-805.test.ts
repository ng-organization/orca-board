// 验收测试：#805（#746 M1b-2）标准 1、2——工作组接口落在主控机 herdr-core 文档上，后台重启直接重建。
// 黑盒：真后台 + 假 herdr-core（work-groups-805-core-test-fixture.ts），只经 HTTP 调用、只看文档与终端调用。
import { afterEach, expect, it } from "vitest";
import {
  LEAD, PROJECT_ID, acquire, addMember, boot, call, createHarness, deliveredSeq, donePayload, entrySeqs,
  findString, inboxEntries, okJson, report, runCleanups, slotView, startGroup,
} from "./work-groups-805-test-fixture.ts";

afterEach(runCleanups);

const MEMBER = "m2:t5";
const DOC_NAME = /^[a-z0-9_-]{1,32}$/u;
const COMPACT_KEYS: ReadonlySet<string> = new Set([
  "id", "seq", "time", "from", "role", "kind", "summary", "links", "read", "recoveredFromLabel",
]);
const CHANGED_ROLES_TOML = '[roles.worker]\nmodel = "gemini-helium-low"\n';

it("#805 标准1：workGroups.start 生成 wg-<6位工单号>-<6位> 全局唯一组号，锁定编排配置版本哈希，写入 owg-/oin- 文档且文档名 ≤ 32 字符", async () => {
  const h = await createHarness();
  const { server, configVersion } = await boot(h);
  const first = await startGroup(server);
  const second = await startGroup(server);
  expect(second.groupId).not.toBe(first.groupId);
  expect(JSON.stringify(first.body), "start 返回里带锁定的配置版本哈希").toContain(configVersion);
  for (const name of [`owg-${first.groupId}`, `oin-${first.groupId}`]) {
    expect(name).toMatch(DOC_NAME);
    expect(h.core.readDoc(name).value, `${name} 应已写入主控机 herdr-core`).not.toBeNull();
  }
  const roster = JSON.stringify(h.core.readDoc(`owg-${first.groupId}`).value);
  expect(roster).toContain(configVersion);
  expect(roster).toContain(PROJECT_ID);
  const written = [...new Set(h.core.docSets.map((rec) => rec.name))];
  expect(written.filter((name) => !DOC_NAME.test(name)), "所有写入的文档名都须 ≤ 32 字符且只含 a-z0-9_-").toEqual([]);
});

it("#805 标准1：workGroups.list / get 从 herdr-core 文档读出；换空数据目录重启后无损重建，配置版本仍是起组那一刻的", async () => {
  const h = await createHarness();
  const first = await boot(h);
  const { groupId } = await startGroup(first.server);
  await addMember(h, MEMBER, groupId);
  okJson(await report(first.server, groupId, MEMBER, 1, donePayload("5")), "workGroups.report");
  await first.server.stop();

  const second = await boot(h, CHANGED_ROLES_TOML);
  expect(second.configVersion, "改过角色表后当前配置版本应变化").not.toBe(first.configVersion);
  const listed = okJson(await call(second.server, "GET", "/work-groups"), "workGroups.list");
  expect(findString(listed, new RegExp(`^${groupId}$`, "u"))).toBe(groupId);
  const got = JSON.stringify(okJson(await call(second.server, "GET", `/work-groups/${groupId}`), "workGroups.get"));
  expect(got).toContain(first.configVersion);
  expect(got).not.toContain(second.configVersion);
  expect(got).toContain(PROJECT_ID);
  expect(got.includes(`"${MEMBER}"`) || got.includes('"box2/t5"'), `get 返回花名册成员：${got}`).toBe(true);
});

const INVALID_REPORTS: readonly { readonly label: string; readonly seq: unknown; readonly payload: unknown }[] = [
  { label: "done 缺 links", seq: 1, payload: { kind: "done", summary: "x", evidence: "y" } },
  { label: "done links 为空", seq: 1, payload: { ...donePayload("1"), links: [] } },
  { label: "done 缺 evidence", seq: 1, payload: { kind: "done", summary: "x", links: ["https://example.com/a"] } },
  { label: "decide 只有 1 个选项", seq: 1, payload: { kind: "decide", question: "q", options: ["a"], recommendation: "a", reason: "r" } },
  { label: "stuck 缺 needs", seq: 1, payload: { kind: "stuck", where: "w", tried: "t" } },
  { label: "未知 kind", seq: 1, payload: { kind: "progress", summary: "x" } },
  { label: "seq 为 0", seq: 0, payload: donePayload("1") },
  { label: "seq 为小数", seq: 1.5, payload: donePayload("1") },
  { label: "seq 为字符串", seq: "1", payload: donePayload("1") },
];

it("#805 标准1：workGroups.report 按 #785 汇报 Schema 严格校验、seq 须为正整数；不合法一律 400，收件箱不动、不叫醒", async () => {
  const h = await createHarness();
  const { server } = await boot(h);
  const { groupId } = await startGroup(server);
  await addMember(h, MEMBER, groupId);
  const before = h.core.setDocCount(`oin-${groupId}`);
  const outcomes: { readonly label: string; readonly status: number }[] = [];
  for (const bad of INVALID_REPORTS) {
    const res = await report(server, groupId, MEMBER, bad.seq, bad.payload);
    outcomes.push({ label: bad.label, status: res.status });
  }
  expect(outcomes).toEqual(INVALID_REPORTS.map((bad) => ({ label: bad.label, status: 400 })));
  expect(h.core.setDocCount(`oin-${groupId}`)).toBe(before);
  expect(h.core.sendsTo(LEAD)).toEqual([]);
});

it("#805 标准1/2：合法 done/decide/stuck 以紧凑摘要 + 外部链接写进 oin-，推进 deliveredReportSeq，每条经 terminal.send 叫醒负责人一次", async () => {
  const h = await createHarness();
  const { server } = await boot(h);
  const { groupId } = await startGroup(server);
  await addMember(h, MEMBER, groupId);
  okJson(await report(server, groupId, MEMBER, 1, donePayload("7")), "report done");
  const decide = { kind: "decide", question: "Which cache?", options: ["redis", "memory"], recommendation: "memory", reason: "simpler" };
  okJson(await report(server, groupId, MEMBER, 2, decide), "report decide");
  okJson(await report(server, groupId, MEMBER, 3, { kind: "stuck", where: "build", tried: "rerun", needs: "token" }), "report stuck");

  const entries = inboxEntries(h, groupId);
  expect(entrySeqs(entries)).toEqual([1, 2, 3]);
  expect(entries.map((e) => e["kind"]).sort()).toEqual(["decide", "done", "stuck"]);
  for (const entry of entries) {
    expect(Object.keys(entry).filter((key) => !COMPACT_KEYS.has(key)), "条目只存紧凑字段").toEqual([]);
    expect(entry["read"]).toBe(false);
  }
  const done = entries.find((e) => e["seq"] === 1);
  expect(done?.["kind"]).toBe("done");
  expect(String(done?.["summary"])).toContain("done 7");
  expect(done?.["links"]).toEqual(["https://example.com/org/repo/pull/7"]);
  expect(JSON.stringify(h.core.readDoc(`oin-${groupId}`).value), "不存长证据正文").not.toContain("EVIDENCE-7");
  expect(deliveredSeq(h, groupId, MEMBER)).toBe(3);
  expect(h.core.sendsTo(LEAD)).toHaveLength(3);
});

it("#805 标准1：workGroups.wait 经 herdr-core waitTerminal 等组内子终端", async () => {
  const h = await createHarness();
  const { server } = await boot(h);
  const { groupId } = await startGroup(server);
  await addMember(h, MEMBER, groupId);
  okJson(await call(server, "POST", `/work-groups/${groupId}/wait`, { timeoutSeconds: 5 }), "workGroups.wait");
  expect(h.core.waits.length, "wait 须调用 herdr-core terminal.wait").toBeGreaterThan(0);
});

it("#805 标准1：workGroups.disband 收掉成员终端、只释放本组成员的名额，并以 null tombstone 清掉 owg-/oin-", async () => {
  const h = await createHarness();
  const { server } = await boot(h);
  const { groupId } = await startGroup(server);
  await addMember(h, MEMBER, groupId);
  await addMember(h, "m1:t6", groupId, "reviewer");
  await h.core.addTerminal("m1:t9");
  okJson(await report(server, groupId, MEMBER, 1, donePayload("8")), "report m2:t5");
  okJson(await report(server, groupId, "m1:t6", 1, donePayload("9")), "report m1:t6");
  const projectScope = `project:${PROJECT_ID}`;
  for (const holder of [MEMBER, "m1:t6", "m1:t9"]) okJson(await acquire(server, projectScope, holder, 3), `acquire ${holder}`);

  okJson(await call(server, "POST", `/work-groups/${groupId}/disband`, {}), "workGroups.disband");
  expect([...h.core.kills, ...h.core.removes]).toEqual(expect.arrayContaining(["box2/t5", "t6"]));
  for (const name of [`owg-${groupId}`, `oin-${groupId}`]) {
    expect(h.core.docSets.some((rec) => rec.name === name && rec.outcome === "ok" && rec.value === null), `${name} 以 null 写入`).toBe(true);
    expect(h.core.readDoc(name).value).toBeNull();
  }
  expect((await slotView(server, projectScope)).holders).toEqual(["m1:t9"]);
  const listed = okJson(await call(server, "GET", "/work-groups"), "workGroups.list");
  expect(findString(listed, new RegExp(`^${groupId}$`, "u"))).toBeNull();
});
