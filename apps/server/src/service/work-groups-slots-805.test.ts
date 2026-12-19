// 验收测试：#805（#746 M1b-2）标准 2、3——单一 orca-slots 文档的两层并发名额、FIFO 排队、
// 在线已退出自动回收 vs 设备离线严禁自动释放（offlineOccupied: true，仅 force: true 手动放），以及 CAS 冲突处理。
import { afterEach, expect, it, vi } from "vitest";
import {
  PROJECT_ID, SETTLE, acquire, boot, createHarness, expectSlot, okJson, release, runCleanups, slotView, type Harness,
} from "./work-groups-805-test-fixture.ts";

afterEach(runCleanups);

const SLOTS_DOC = "orca-slots";
const PROJECT_SCOPE = `project:${PROJECT_ID}`;
const REMOTE_APP = "resource:box2-core-id:gemini_app";

async function addLive(h: Harness, ids: readonly string[]): Promise<void> {
  for (const id of ids) await h.core.addTerminal(id);
}

it("#805 标准3：project:/resource: 两层作用域同在一份 orca-slots 里互不影响；满了按 FIFO 排队，释放时自动晋升队首", async () => {
  const h = await createHarness();
  const { server } = await boot(h);
  await addLive(h, ["m1:t11", "m1:t12", "m1:t13", "m1:t14", "m1:t15"]);
  for (const holder of ["m1:t11", "m1:t12", "m1:t13", "m1:t14"]) okJson(await acquire(server, PROJECT_SCOPE, holder, 2), `acquire project ${holder}`);
  okJson(await acquire(server, REMOTE_APP, "m1:t11"), "acquire resource t11");
  okJson(await acquire(server, REMOTE_APP, "m1:t15"), "acquire resource t15");
  await expectSlot(server, PROJECT_SCOPE, ["m1:t11", "m1:t12"], ["m1:t13", "m1:t14"]);
  await expectSlot(server, REMOTE_APP, ["m1:t11"], ["m1:t15"]);

  okJson(await release(server, PROJECT_SCOPE, "m1:t11"), "release project t11");
  await expectSlot(server, PROJECT_SCOPE, ["m1:t12", "m1:t13"], ["m1:t14"]);
  await expectSlot(server, REMOTE_APP, ["m1:t11"], ["m1:t15"]);
  okJson(await release(server, REMOTE_APP, "m1:t11"), "release resource t11");
  await expectSlot(server, REMOTE_APP, ["m1:t15"], []);

  const slotDocs = [...new Set(h.core.docSets.map((rec) => rec.name).filter((name) => !/^o(?:wg|in)-/u.test(name)))];
  expect(slotDocs, "名额只写单一文档 orca-slots").toEqual([SLOTS_DOC]);
});

it("#805 标准3：同一独占资源（默认上限 1）被并发申请时只给一个，其余按到达先后排队", async () => {
  const h = await createHarness();
  const { server } = await boot(h);
  await addLive(h, ["m1:t51", "m1:t52", "m1:t53"]);
  const results = await Promise.all(["m1:t51", "m1:t52", "m1:t53"].map((holder) => acquire(server, REMOTE_APP, holder)));
  for (const res of results) okJson(res, "concurrent acquire");
  const view = await slotView(server, REMOTE_APP);
  expect(view.holders).toHaveLength(1);
  expect([...view.holders, ...view.queue].sort()).toEqual(["m1:t51", "m1:t52", "m1:t53"]);
});

it("#805 标准3：持有者在主控机已 finished、或在 connected 设备上已不在 terminal.list 时自动回收，并晋升队首", async () => {
  const h = await createHarness();
  const { server } = await boot(h);
  await addLive(h, ["m1:t21", "m2:t22", "m1:t23", "m1:t24"]);
  const localApp = "resource:m1:gemini_app";
  okJson(await acquire(server, localApp, "m1:t21"), "acquire local");
  okJson(await acquire(server, localApp, "m1:t23"), "queue local");
  okJson(await acquire(server, REMOTE_APP, "m2:t22"), "acquire remote");
  okJson(await acquire(server, REMOTE_APP, "m1:t24"), "queue remote");
  await expectSlot(server, localApp, ["m1:t21"], ["m1:t23"]);
  await expectSlot(server, REMOTE_APP, ["m2:t22"], ["m1:t24"]);

  await h.core.finish("m1:t21");
  await expectSlot(server, localApp, ["m1:t23"], []);
  await h.core.drop("m2:t22");
  await expectSlot(server, REMOTE_APP, ["m1:t24"], []);
  expect((await slotView(server, localApp)).holders).toEqual(["m1:t23"]);
});

it.each(["unreachable", "connecting", "needs_login"] as const)(
  "#805 标准3：持有者设备 %s 时严禁自动释放，slots.list 标 offlineOccupied: true；不带 force 放不掉，force: true 才放并晋升队首",
  async (state) => {
    const h = await createHarness();
    const { server } = await boot(h);
    await addLive(h, ["m2:t31", "m1:t32"]);
    okJson(await acquire(server, REMOTE_APP, "m2:t31"), "acquire remote holder");
    okJson(await acquire(server, REMOTE_APP, "m1:t32"), "queue local waiter");
    expect((await slotView(server, REMOTE_APP)).offline["m2:t31"], "在线时不标离线占用").not.toBe(true);

    await h.core.setRemoteState(state);
    await vi.waitFor(async () => {
      expect((await slotView(server, REMOTE_APP)).offline["m2:t31"]).toBe(true);
    }, SETTLE);
    await h.core.snapshot("reconnect");
    expect(await slotView(server, REMOTE_APP)).toMatchObject({ holders: ["m2:t31"], queue: ["m1:t32"] });

    await release(server, REMOTE_APP, "m2:t31");
    expect((await slotView(server, REMOTE_APP)).holders, "不带 force 不得放掉离线占用").toEqual(["m2:t31"]);
    okJson(await release(server, REMOTE_APP, "m2:t31", true), "force release");
    await expectSlot(server, REMOTE_APP, ["m1:t32"], []);
  },
);

it("#805 标准2：orca-slots 写入遇 conflict 时重读再写，保住并发写入方抢到的名额（不静默覆盖）", async () => {
  const h = await createHarness();
  const { server } = await boot(h);
  await addLive(h, ["m1:t41", "m1:t42", "m1:t43"]);
  okJson(await acquire(server, "resource:m1:app-a", "m1:t41"), "acquire app-a");
  const onlyA = h.core.readDoc(SLOTS_DOC).value;
  okJson(await acquire(server, "resource:m1:app-b", "m1:t42"), "acquire app-b");
  const withB = h.core.readDoc(SLOTS_DOC).value;

  // 文档回到只有 app-a；后台下一次写时，另一个写入方抢先把 app-b 的占用写回去。
  h.core.writeDocDirect(SLOTS_DOC, onlyA);
  h.core.injectConcurrentWrite(SLOTS_DOC, () => withB);
  okJson(await acquire(server, "resource:m1:app-c", "m1:t43"), "acquire app-c");
  await expectSlot(server, "resource:m1:app-a", ["m1:t41"], []);
  await expectSlot(server, "resource:m1:app-b", ["m1:t42"], []);
  await expectSlot(server, "resource:m1:app-c", ["m1:t43"], []);
  expect(h.core.docSets.some((rec) => rec.name === SLOTS_DOC && rec.outcome === "conflict"), "确实撞上过冲突").toBe(true);
});

it("#805 标准2：orca-slots 持续冲突时有界重试后返回错误（不 200），文档内容不被改写", async () => {
  const h = await createHarness();
  const { server } = await boot(h);
  await addLive(h, ["m1:t61", "m1:t62"]);
  okJson(await acquire(server, "resource:m1:app-d", "m1:t61"), "acquire app-d");
  const settled = JSON.stringify(h.core.readDoc(SLOTS_DOC).value);
  h.core.conflictForever(SLOTS_DOC);
  const before = h.core.setDocCount(SLOTS_DOC);
  const res = await acquire(server, "resource:m1:app-e", "m1:t62");
  expect(res.status, res.text).toBeGreaterThanOrEqual(400);
  const attempts = h.core.setDocCount(SLOTS_DOC) - before;
  expect(attempts, "冲突后要重试").toBeGreaterThan(1);
  expect(attempts, "重试有上限").toBeLessThanOrEqual(20);
  expect(JSON.stringify(h.core.readDoc(SLOTS_DOC).value)).toBe(settled);
});
