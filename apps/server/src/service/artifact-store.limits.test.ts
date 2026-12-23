// 验收测试：样图的总量。上限用几百字节的小数，不真写大文件。
// 管的标准：先占再写、失败还回去；离上限只够一份时同时放两份只成一份；满了拒绝新的、旧的一个不少，
// 报出已用和上限；上传到一半断开，不重启也没有留下文件，占的总量还回去。
import { afterEach, expect, it } from "vitest";
import {
  brokenContent,
  closeHarnesses,
  createStoreHarness,
  draftFile,
  draftOf,
  listDisk,
  pathsOf,
  place,
  readFileText,
  readUsage,
  reserveOrThrow,
  type StoreHarness,
} from "./artifact-store-test-fixture.ts";

const MAX = 300;
/** 正好 100 字节的内容，第一个字不同，指纹就不同。 */
const body = (mark: string): string => mark.padEnd(100, ".");

afterEach(closeHarnesses);

async function startWithOne(): Promise<StoreHarness & { readonly kept: Awaited<ReturnType<typeof place>>["record"] }> {
  const harness = await createStoreHarness({ maxTotalBytes: MAX });
  const { record } = await place(harness.store, draftOf([body("a")], { title: "早就在的那份" }), 100);
  return { ...harness, kept: record };
}

it("离上限只够一份时同时占两次，只成一次；没占到的说清已用和上限，占着没还的也算已用", async () => {
  const { store } = await createStoreHarness({ maxTotalBytes: MAX });

  const both = await Promise.all([store.reserve(200), store.reserve(200)]);

  expect(both.map((result) => result.ok).toSorted()).toEqual([false, true]);
  expect(both.find((result) => !result.ok)).toEqual({ ok: false, usedBytes: 200, maxTotalBytes: MAX });
  expect(await store.reserve(101)).toEqual({ ok: false, usedBytes: 200, maxTotalBytes: MAX });
  await reserveOrThrow(store, 100);
});

it("离上限只够一份时同时放两份不同的，只成一份，旧的还在", async () => {
  const { store, rootDir, kept } = await startWithOne();
  const attempt = async (mark: string): Promise<string> => {
    const reserved = await store.reserve(150);
    if (!reserved.ok) return "满了";
    return (await store.add(reserved.reservation, draftOf([body(mark)], { title: `同时放的 ${mark}` }))).record.id;
  };

  const results = await Promise.all([attempt("b"), attempt("c")]);

  expect(results.filter((result) => result === "满了")).toHaveLength(1);
  const listed = await store.list({ projectId: kept.projectId });
  expect(listed.map((record) => record.id).toSorted()).toEqual([kept.id, ...results.filter((result) => result !== "满了")].toSorted());
  expect(listDisk(rootDir)).toEqual(pathsOf(...listed));
});

it("加到上限：新的被拒，旧的一个不少；删掉一份、或一份到期清掉以后又放得下", async () => {
  const { store, rootDir, kept, advanceDays } = await startWithOne();
  advanceDays(10);
  const second = await place(store, draftOf([body("b"), body("c")], { title: "正好放满" }), 200);

  expect(await store.reserve(1)).toEqual({ ok: false, usedBytes: MAX, maxTotalBytes: MAX });
  expect(listDisk(rootDir)).toEqual(pathsOf(kept, second.record));
  expect([await readFileText(store, kept.id), await readFileText(store, second.record.id, 2)]).toEqual([body("a"), body("c")]);

  await store.remove(second.record.id);
  expect((await readUsage(store)).usedBytes).toBe(100);
  advanceDays(21);
  await store.clearExpired();
  await reserveOrThrow(store, MAX);
});

it("占了没放就还：还了能再占满；同一份还两次不会多还", async () => {
  const { store } = await createStoreHarness({ maxTotalBytes: MAX });
  const first = await reserveOrThrow(store, 200);
  const second = await reserveOrThrow(store, 100);

  await first.release();
  await first.release();

  expect((await readUsage(store)).usedBytes).toBe(100);
  await second.release();
  await reserveOrThrow(store, MAX);
});

it("放成以后按实际大小算；之后再还那次占的，也不会把已放的减掉；重新打开同一个库，总量还在", async () => {
  const { store, workDir } = await createStoreHarness({ maxTotalBytes: MAX });
  const reservation = await reserveOrThrow(store, MAX);

  await store.add(reservation, draftOf([body("a")]));
  await reservation.release();

  expect(await readUsage(store)).toEqual({ usedBytes: 100, maxTotalBytes: MAX });
  const reopened = await createStoreHarness({ maxTotalBytes: MAX, workDir });
  expect((await readUsage(reopened.store)).usedBytes).toBe(100);
});

it("实际比占的多就拒：几个文件加起来算，没有留下文件和记录，占的还回去", async () => {
  const { store, rootDir, kept } = await startWithOne();

  await expect(place(store, draftOf([body("b"), body("c")], { title: "说好 150、来了 200" }), 150)).rejects.toThrow();

  expect(listDisk(rootDir)).toEqual(pathsOf(kept));
  expect(await store.list({ projectId: kept.projectId })).toEqual([kept]);
  expect((await readUsage(store)).usedBytes).toBe(100);
  await reserveOrThrow(store, 200);
});

it("上传到一半断开：原来的错抛出来，不重启也没有留下文件和记录，总量回到原样，能再占满，同一份能重放", async () => {
  const { store, rootDir, kept } = await startWithOne();
  const lost = new Error("connection lost");
  const halfway = draftOf([body("b")], { title: "断开的那份" });
  const files = [...halfway.files, draftFile("", { content: brokenContent(body("c"), lost) })];

  await expect(place(store, { ...halfway, files }, 200)).rejects.toBe(lost);

  expect(listDisk(rootDir)).toEqual(pathsOf(kept));
  expect(await store.list({ projectId: kept.projectId })).toEqual([kept]);
  await (await reserveOrThrow(store, 200)).release();
  const again = await place(store, draftOf([body("b"), body("c")], { title: "断开的那份" }), 200);
  expect(again.alreadyPlaced).toBe(false);
  expect(await readFileText(store, again.record.id, 2)).toBe(body("c"));
});

it("写记录时出错：错抛出来，已经换好名的文件也删掉，占的还回去", async () => {
  const failure = new Error("database is locked");
  const { store, rootDir } = await createStoreHarness({ maxTotalBytes: MAX, wrap: () => ({ insert: () => { throw failure; } }) });

  await expect(place(store, draftOf([body("a")]), MAX)).rejects.toBe(failure);

  expect(listDisk(rootDir)).toEqual([]);
  await reserveOrThrow(store, MAX);
});

it("重复放：占的还回去，不多算一份", async () => {
  const { store, kept } = await startWithOne();

  expect((await place(store, draftOf([body("a")], { title: "早就在的那份" }), 200)).record).toEqual(kept);

  expect((await readUsage(store)).usedBytes).toBe(100);
  await reserveOrThrow(store, 200);
});
