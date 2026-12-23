// 验收测试：两处强行杀掉再启动。真起子进程，它在指定的那一步给自己发 SIGKILL；
// 然后在同一个目录、同一份数据库上新建一套，照启动时那样先清一遍。
// 管的标准：没有指向空处的记录，没人认的目录被清掉，别的样图还在。
import { afterEach, expect, it } from "vitest";
import type { ArtifactRecord } from "../adapters/sqlite/artifacts-test-fixture.ts";
import { closeHarnesses, createStoreHarness, draftOf, listDisk, pathsOf, place, readFileText, type StoreHarness } from "./artifact-store-test-fixture.ts";
import { doomedDraft, runKilledProcess } from "./artifact-store.integration-helper.ts";

const KEPT_BODY = "别的样图：看板首页，390 宽（iPhone）。";

afterEach(closeHarnesses);

/** 每条没清掉的记录都打得开，磁盘上也只有它们的文件。 */
async function expectConsistent(next: StoreHarness, live: readonly ArtifactRecord[]): Promise<void> {
  expect(listDisk(next.rootDir)).toEqual(pathsOf(...live));
  const listed = (await next.store.list({ projectId: "repo:0123456789abcdef" })).filter((record) => record.cleared === null);
  expect(listed.map((record) => record.id).toSorted()).toEqual(live.map((record) => record.id).toSorted());
  for (const record of live) expect(await readFileText(next.store, record.id), record.title).not.toMatch(/^<.*>$/u);
}

it("换名后、写记录前被强行杀掉，再启动：没人认的目录清掉，没有指向空处的记录，别的样图还在，同一份能重放", async () => {
  const first = await createStoreHarness();
  const kept = await place(first.store, draftOf([KEPT_BODY], { title: "留着的那份" }));
  first.close();

  const killed = await runKilledProcess("before-record", first.workDir);
  expect(killed.signal, killed.stderr).toBe("SIGKILL");

  const next = await createStoreHarness({ workDir: first.workDir });
  const leftBehind = listDisk(next.rootDir).filter((path) => !pathsOf(kept.record).includes(path));
  expect(leftBehind, "死的时候已经换好名").toEqual([expect.stringMatching(/^[0-9a-f]{32}$/u), expect.stringMatching(/^[0-9a-f]{32}\/1$/u)]);
  await next.store.clearOrphans();

  await expectConsistent(next, [kept.record]);
  expect(await readFileText(next.store, kept.record.id)).toBe(KEPT_BODY);
  const again = await place(next.store, doomedDraft());
  expect(again.alreadyPlaced).toBe(false);
  await expectConsistent(next, [kept.record, again.record]);
});

it.each([
  { label: "到期清", point: "after-expired-mark" as const, reason: "expired" as const },
  { label: "手动删", point: "after-deleted-mark" as const, reason: "deleted" as const },
])("改记录后、删文件前被强行杀掉（$label），再启动：还在的目录清掉，说得出为什么清的，别的样图还在", async ({ point, reason }) => {
  const first = await createStoreHarness();
  const doomed = await place(first.store, doomedDraft());
  first.advanceDays(20);
  const kept = await place(first.store, draftOf([KEPT_BODY], { title: "留着的那份" }));
  first.close();

  const killed = await runKilledProcess(point, first.workDir, doomed.record.id);
  expect(killed.signal, killed.stderr).toBe("SIGKILL");

  const next = await createStoreHarness({ workDir: first.workDir });
  expect(next.repo.get(doomed.record.id)?.cleared?.reason, "死的时候记录已经改了").toBe(reason);
  expect(listDisk(next.rootDir), "死的时候文件还没删").toEqual(pathsOf(doomed.record, kept.record));
  await next.store.clearOrphans();

  await expectConsistent(next, [kept.record]);
  expect(await readFileText(next.store, kept.record.id)).toBe(KEPT_BODY);
  expect(await readFileText(next.store, doomed.record.id)).toBe(`<${reason}>`);
});
