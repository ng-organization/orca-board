// 真后台的接线：startServer 起来后，herdr 的初始快照、实时事件、重连快照都要送到工作组服务去对账，重启前的组也读得回来。
// 对账规则本身由 service/work-group-reconcile.test.ts 守，这里只证明三条来路在真后台里都接上了。
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { addMember, deliveredSeq, entrySeqs, inboxEntries } from "./work-group-api-test-fixture.ts";
import { closeMemoryWorkGroups, startGroup, startMemoryWorkGroups } from "./work-group-memory-service-test-fixture.ts";
import { LEAD, call, createHarness, createIsolatedHome, okJson, runCleanups, startIsolatedServer } from "./work-group-server-test-fixture.ts";

afterEach(async () => {
  await closeMemoryWorkGroups();
  await runCleanups();
});

const MEMBER = "m2:t41";
/** 三条来路各等一次，加起来仍在单条用例时限内，哪条断了都报得出来。 */
const SETTLE = { timeout: 1_000, interval: 20 } as const;

it("真后台在空数据目录上起来：停机、运行、断线期间贴的上报标签都补进收件箱，重启前的组和它的配置版本照样查得到", async () => {
  const h = await createHarness();
  // 重启前的那一份只在内存里跑，真后台只起一次。
  const before = await startMemoryWorkGroups(h.core);
  const groupId = await startGroup(before);
  await addMember(h, MEMBER, groupId);
  await before.close();
  const label = (seq: number) => h.core.setLabels(MEMBER, { "orca.report": "done", "orca.report.seq": String(seq), "orca.report.ref": `pr#${String(seq)}` });
  const expectDelivered = (seq: number) => vi.waitFor(() => {
    expect({ delivered: deliveredSeq(h, groupId, MEMBER), entries: entrySeqs(inboxEntries(h, groupId)), wakeups: h.core.sendsTo(LEAD).length })
      .toEqual({ delivered: seq, entries: [1, 2, 3].slice(0, seq), wakeups: seq });
  }, SETTLE);
  await label(1);

  const { home } = createIsolatedHome(h, '[roles.worker]\nmodel = "gemini-helium-low"\n');
  // 测试不碰本机的 Tailscale：指到一个不存在的命令。
  const server = await startIsolatedServer(home, h.core, { ORCA_TAILSCALE_BIN: join(h.root, "no-tailscale") });
  await expect.soft(expectDelivered(1), "初始快照").resolves.toBeUndefined();
  await label(2);
  await expect.soft(expectDelivered(2), "实时事件").resolves.toBeUndefined();
  await h.core.setRemoteState("unreachable");
  await label(3);
  await h.core.setRemoteState("connected");
  await expect.soft(expectDelivered(3), "重连快照").resolves.toBeUndefined();

  const detail = okJson(await call(server, "GET", `/work-groups/${groupId}`), "workGroups.get");
  expect(detail).toMatchObject({
    workGroup: { groupId, configVersion: before.orchestration.version, members: [{ address: "box2/t41", deliveredReportSeq: 3 }] },
    inbox: [{ seq: 1, links: ["pr#1"] }, { seq: 2, links: ["pr#2"] }, { seq: 3, links: ["pr#3"] }],
  });
});
