// 验收测试：#805（#746 M1b-2）标准 2——oin- 收件箱窗口裁剪，owg-/oin- 单文档 CAS 冲突有界重试、不静默覆盖。
import { afterEach, expect, it } from "vitest";
import type { RunningServer } from "../index.ts";
import {
  LEAD, addMember, boot, createHarness, deliveredSeq, donePayload, entrySeqs, inboxEntries, okJson, report,
  runCleanups, startGroup, type Harness,
} from "./work-groups-805-test-fixture.ts";

afterEach(runCleanups);

const MEMBER = "m2:t5";
const OTHER = "m1:t6";

function isPlainObject(value: unknown): value is Readonly<Record<string, unknown>> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** 按原结构重建文档，只把满足条件的汇报条目改成 read: true（像负责人读过那样）。 */
function withRead(value: unknown, shouldRead: (seq: number) => boolean): unknown {
  if (Array.isArray(value)) return value.map((item: unknown) => withRead(item, shouldRead));
  if (!isPlainObject(value)) return value;
  const rebuilt = Object.fromEntries(Object.entries(value).map(([key, child]) => [key, withRead(child, shouldRead)]));
  const seq = rebuilt["seq"];
  return typeof seq === "number" && typeof rebuilt["read"] === "boolean" && shouldRead(seq) ? { ...rebuilt, read: true } : rebuilt;
}

function range(from: number, to: number): number[] {
  return [...Array(to - from + 1).keys()].map((i) => from + i);
}

async function reportMany(h: Harness, server: RunningServer, groupId: string, seqs: readonly number[]): Promise<void> {
  for (const seq of seqs) okJson(await report(server, groupId, MEMBER, seq, donePayload(String(seq))), `report seq ${String(seq)}`);
  expect(deliveredSeq(h, groupId, MEMBER)).toBe(seqs.at(-1));
}

it("#805 标准2：写入新汇报时 oin- 保留全部未读条目 + 最近 50 条已读条目，丢掉更早的已读", async () => {
  const h = await createHarness();
  const { server } = await boot(h);
  const { groupId } = await startGroup(server);
  await addMember(h, MEMBER, groupId);
  await reportMany(h, server, groupId, range(1, 60));
  expect(entrySeqs(inboxEntries(h, groupId)), "全部未读时一条不丢").toEqual(range(1, 60));

  const inbox = `oin-${groupId}`;
  h.core.writeDocDirect(inbox, withRead(h.core.readDoc(inbox).value, (seq) => seq <= 58));
  await reportMany(h, server, groupId, range(61, 63));
  expect(entrySeqs(inboxEntries(h, groupId)), "已读 1–58 只留最近 50 条（9–58），未读 59–63 全留").toEqual(range(9, 63));
});

it("#805 标准2：oin- 写入遇 conflict 时重读再写，保住并发写入方先写进去的汇报（不静默覆盖）", async () => {
  const h = await createHarness();
  const { server } = await boot(h);
  const { groupId } = await startGroup(server);
  await addMember(h, MEMBER, groupId);
  await addMember(h, OTHER, groupId, "reviewer");
  const inbox = `oin-${groupId}`;
  okJson(await report(server, groupId, MEMBER, 1, donePayload("a1")), "report member seq 1");
  const onlyFirst = h.core.readDoc(inbox).value;
  okJson(await report(server, groupId, OTHER, 1, donePayload("b1")), "report other seq 1");
  const withOther = h.core.readDoc(inbox).value;

  // 收件箱回到只有第一条；后台下一次写时，另一个写入方抢先把 OTHER 那条写回去。
  h.core.writeDocDirect(inbox, onlyFirst);
  h.core.injectConcurrentWrite(inbox, () => withOther);
  const mark = h.core.docSets.length;
  okJson(await report(server, groupId, MEMBER, 2, donePayload("a2")), "report member seq 2");

  const summaries = inboxEntries(h, groupId).map((e) => String(e["summary"])).sort();
  expect(summaries.map((s) => s.replace(/^.*done /u, ""))).toEqual(["a1", "a2", "b1"]);
  const attempts = h.core.docSets.slice(mark).filter((rec) => rec.name === inbox).map((rec) => rec.outcome);
  expect(attempts[0], "先撞上并发写入").toBe("conflict");
  expect(attempts, "冲突后重读再写成功").toContain("ok");
});

it("#805 标准2：owg- 写入遇一次 conflict 时重试成功；持续冲突时有界重试后返回错误，不 200、不推进序号", async () => {
  const h = await createHarness();
  const { server } = await boot(h);
  const { groupId } = await startGroup(server);
  await addMember(h, MEMBER, groupId);
  const roster = `owg-${groupId}`;
  h.core.injectConcurrentWrite(roster, (current) => current.value);
  okJson(await report(server, groupId, MEMBER, 1, donePayload("c1")), "report seq 1 (one conflict)");
  expect(deliveredSeq(h, groupId, MEMBER)).toBe(1);
  expect(entrySeqs(inboxEntries(h, groupId))).toEqual([1]);
  expect(h.core.sendsTo(LEAD)).toHaveLength(1);
  expect(h.core.docSets.some((rec) => rec.name === roster && rec.outcome === "conflict")).toBe(true);

  h.core.conflictForever(roster);
  const before = h.core.setDocCount(roster);
  const res = await report(server, groupId, MEMBER, 2, donePayload("c2"));
  expect(res.status, res.text).toBeGreaterThanOrEqual(400);
  const attempts = h.core.setDocCount(roster) - before;
  expect(attempts, "冲突后要重试").toBeGreaterThan(1);
  expect(attempts, "重试有上限").toBeLessThanOrEqual(20);
  expect(deliveredSeq(h, groupId, MEMBER)).toBe(1);
});
