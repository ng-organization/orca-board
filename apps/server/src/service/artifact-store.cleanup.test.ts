// 验收测试：样图的两种清理。时间用传进去的 now；「已换名、还没写记录」照口径在磁盘上摆出来。
// 管的标准：到期的清掉、没到期的还在；定时清理不碰没有记录的目录和正在写的；没有记录的目录、
// 记录已清掉却还在的目录、写到一半的临时目录，只在启动时清；别的样图和不是本模块起名的东西都还在。
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
import { newArtifactId, sampleFile, sampleRecord } from "../adapters/sqlite/artifacts-test-fixture.ts";
import {
  closeHarnesses,
  contentOf,
  createStoreHarness,
  draftFile,
  draftOf,
  layOutFolder,
  listDisk,
  pathsOf,
  place,
  readFileText,
  sha256Of,
} from "./artifact-store-test-fixture.ts";

const BODY = "工单详情，改后的样子。";

afterEach(closeHarnesses);

/** 停在半路的上传：交出前一半，然后一直等到 `finish` 被叫。 */
function pausedContent(): { readonly content: AsyncIterable<Uint8Array>; readonly halfway: Promise<void>; readonly finish: () => void } {
  const reached = Promise.withResolvers<undefined>();
  const gate = Promise.withResolvers<undefined>();
  async function* content(): AsyncGenerator<Uint8Array> {
    yield* contentOf(BODY);
    reached.resolve(undefined);
    await gate.promise;
    yield* contentOf(BODY);
  }
  return { content: content(), halfway: reached.promise, finish: () => { gate.resolve(undefined); } };
}

it("定时清理：放满 30 天的清掉，差一点的还在；清掉的查得到什么时候、因为什么，打开说已过期", async () => {
  const { store, rootDir, advanceDays } = await createStoreHarness({ retentionDays: 30 });
  const old = await place(store, draftOf([BODY], { title: "先放的" }));
  advanceDays(1);
  const recent = await place(store, draftOf([BODY], { title: "晚一天放的" }));
  advanceDays(28.9);
  await store.clearExpired();
  expect(listDisk(rootDir)).toEqual(pathsOf(old.record, recent.record));

  advanceDays(0.2);
  await store.clearExpired();

  const at = "2026-12-31T10:24:00.000Z";
  expect(listDisk(rootDir)).toEqual(pathsOf(recent.record));
  expect(await store.get(old.record.id)).toEqual({ ...old.record, cleared: { at, reason: "expired" } });
  expect(await store.openFile(old.record.id, 1)).toEqual({ status: "expired", clearedAt: at });
  expect(await store.remove(old.record.id)).toBe("already_cleared");
  expect(await store.list({ projectId: recent.record.projectId })).toEqual([recent.record, { ...old.record, cleared: { at, reason: "expired" } }]);
  expect(await readFileText(store, recent.record.id)).toBe(BODY);
});

it("留几天照传进来的数，不是写死 30 天", async () => {
  const { store, rootDir, advanceDays } = await createStoreHarness({ retentionDays: 2 });
  await place(store, draftOf([BODY]));
  advanceDays(3);

  await store.clearExpired();

  expect(listDisk(rootDir)).toEqual([]);
});

it("停在「已换名、还没写记录」时跑一次定时清理：这份还在，补上记录能打开", async () => {
  const { store, repo, rootDir, advanceDays } = await createStoreHarness();
  const id = newArtifactId();
  layOutFolder(rootDir, id, [BODY]);
  advanceDays(31);

  await store.clearExpired();

  expect(listDisk(rootDir)).toEqual([id, `${id}/1`]);
  repo.insert(sampleRecord({ id, files: [sampleFile({ sizeBytes: Buffer.byteLength(BODY), sha256: sha256Of(BODY) })] }));
  expect(await readFileText(store, id)).toBe(BODY);
});

it("上传还没传完时跑一次定时清理：接着传完放得上、能打开", async () => {
  const { store } = await createStoreHarness();
  const paused = pausedContent();
  const placing = place(store, draftOf([], { files: [draftFile("", { content: paused.content })] }));
  await paused.halfway;

  await store.clearExpired();
  paused.finish();

  expect(await readFileText(store, (await placing).record.id)).toBe(`${BODY}${BODY}`);
});

it("启动时清三样：没有记录的目录、记录已清掉却还在的目录、写到一半的临时目录；别的样图还在", async () => {
  const before = await createStoreHarness();
  const kept = await place(before.store, draftOf([BODY], { title: "留着的" }));
  before.advanceDays(1);
  const cleared = await place(before.store, draftOf([BODY], { title: "记录已清掉的" }));
  before.repo.markCleared(cleared.record.id, { at: "2026-12-03T00:00:00.000Z", reason: "deleted" });
  layOutFolder(before.rootDir, newArtifactId(), [BODY, BODY]);
  const paused = pausedContent();
  const abandoned = place(before.store, draftOf([], { files: [draftFile("", { content: paused.content })] }));
  await paused.halfway;
  expect(listDisk(before.rootDir).some((path) => path.startsWith(".incoming/")), "写到一半的在临时目录里").toBe(true);

  // 上一个后台就停在这里；下一个在同一个目录、同一个库上启动。
  const next = await createStoreHarness({ workDir: before.workDir });
  await next.store.clearOrphans();

  expect(listDisk(next.rootDir)).toEqual(pathsOf(kept.record));
  expect(await readFileText(next.store, kept.record.id)).toBe(BODY);
  expect(await next.store.list({ projectId: kept.record.projectId })).toEqual([{ ...cleared.record, cleared: { at: "2026-12-03T00:00:00.000Z", reason: "deleted" } }, kept.record]);
  expect(await next.store.openFile(cleared.record.id, 1)).toEqual({ status: "deleted", clearedAt: "2026-12-03T00:00:00.000Z" });
  paused.finish();
  await Promise.allSettled([abandoned]);
});

it("启动时清：不是本模块起名的东西都留着，并记进日志；到期没到期不归它管", async () => {
  const { store, rootDir, advanceDays, logText } = await createStoreHarness();
  const { record } = await place(store, draftOf([BODY]));
  const foreignDirs = ["备份 2026-12", "0123456789ABCDEF0123456789ABCDEF", "0123456789abcdef0123456789abcde", "0123456789abcdef0123456789abcdef0"];
  for (const name of foreignDirs) {
    mkdirSync(join(rootDir, name));
    writeFileSync(join(rootDir, name, "1"), "别人的东西");
  }
  writeFileSync(join(rootDir, "说明.txt"), "手工放进来的");
  const quiet = logText();
  advanceDays(31);

  await store.clearOrphans();

  for (const name of foreignDirs) expect(readFileSync(join(rootDir, name, "1"), "utf8"), name).toBe("别人的东西");
  expect(existsSync(join(rootDir, "说明.txt"))).toBe(true);
  expect(logText().length, "留下的记了日志").toBeGreaterThan(quiet.length);
  expect(await readFileText(store, record.id)).toBe(BODY);
});

it("第一次启动，样图目录还没有：两种清理都不报错，之后照常能放", async () => {
  const { store } = await createStoreHarness();

  await store.clearOrphans();
  await store.clearExpired();

  expect(await readFileText(store, (await place(store, draftOf([BODY]))).record.id)).toBe(BODY);
});
