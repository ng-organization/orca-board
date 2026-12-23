// 样图存取的边角：清理时删不掉或编号两边都有、占额的几种错用、空说明、正好到期。
import { chmodSync, cpSync, existsSync } from "node:fs";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
import {
  brokenContent,
  closeHarnesses,
  contentOf,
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

const BODY = "工单详情，改后的样子。";
/** 改成只读的目录，测完改回来，临时目录才收得掉。 */
const locked: string[] = [];

afterEach(() => {
  for (const path of locked.splice(0)) {
    if (existsSync(path)) chmodSync(path, 0o700);
  }
  closeHarnesses();
});

function lock(path: string): void {
  chmodSync(path, 0o500);
  locked.push(path);
}

async function placeTwo(harness: StoreHarness): Promise<readonly [string, string]> {
  const first = await place(harness.store, draftOf([BODY], { title: "一" }));
  const second = await place(harness.store, draftOf([BODY], { title: "二" }));
  return [first.record.id, second.record.id];
}

it("启动时清：临时目录里出现没清掉那份的编号，只删临时的，正式的那份还打得开", async () => {
  const { store, rootDir } = await createStoreHarness();
  const { record } = await place(store, draftOf([BODY]));
  cpSync(join(rootDir, record.id), join(rootDir, ".incoming", record.id), { recursive: true });

  await store.clearOrphans();

  expect(listDisk(rootDir)).toEqual(pathsOf(record));
  expect(await readFileText(store, record.id)).toBe(BODY);
});

it.each([
  { label: "定时清理", run: async (harness: StoreHarness) => { await harness.store.clearExpired(); } },
  { label: "启动清理", run: async (harness: StoreHarness, ids: readonly string[]) => {
    for (const id of ids) harness.repo.markCleared(id, { at: "2026-12-31T00:00:00.000Z", reason: "expired" });
    await harness.store.clearOrphans();
  } },
])("$label：一个目录删不掉，不抛错，记下编号和错误码，别的照清", async ({ run }) => {
  const harness = await createStoreHarness({ retentionDays: 30 });
  const ids = await placeTwo(harness);
  const [stuck, other] = ids.toSorted();
  if (stuck === undefined || other === undefined) throw new Error("two artifacts expected");
  lock(join(harness.rootDir, stuck));
  harness.advanceDays(31);

  await run(harness, ids);

  expect(existsSync(join(harness.rootDir, other))).toBe(false);
  expect(existsSync(join(harness.rootDir, stuck, "1"))).toBe(true);
  expect(harness.logText()).toMatch(new RegExp(`artifact_delete_failed[\\s\\S]*${stuck}[\\s\\S]*code: 'E[A-Z]+'`, "u"));
});

it("放到一半断开、自己写的又删不掉：抛出去的仍是原来的错", async () => {
  const { store, rootDir } = await createStoreHarness();
  const lost = new Error("connection lost");
  async function* breaking(): AsyncGenerator<Uint8Array> {
    lock(join(rootDir, ".incoming"));
    yield* brokenContent(BODY, lost);
  }

  await expect(place(store, draftOf([], { files: [draftFile("", { content: breaking() })] }))).rejects.toBe(lost);
});

it.each([0, -1, 1.5, Number.NaN])("占额收到 %s 就抛错", async (bytes) => {
  const { store } = await createStoreHarness();

  expect(() => store.reserve(bytes)).toThrow();
});

it("已经还掉的占额再拿去放：抛错，什么都不写", async () => {
  const { store, rootDir } = await createStoreHarness();
  const reservation = await reserveOrThrow(store, 100);
  await reservation.release();

  await expect(store.add(reservation, draftOf([BODY]))).rejects.toThrow();

  expect(listDisk(rootDir)).toEqual([]);
});

it("放到一半时提前还占额不生效：那份额度还算着", async () => {
  const { store } = await createStoreHarness({ maxTotalBytes: 300 });
  const reservation = await reserveOrThrow(store, 200);
  let used: number | undefined;
  async function* releasing(): AsyncGenerator<Uint8Array> {
    await reservation.release();
    used = (await readUsage(store)).usedBytes;
    yield* contentOf(BODY);
  }

  await store.add(reservation, draftOf([], { files: [draftFile("", { content: releasing() })] }));

  expect(used).toBe(200);
});

it("说明是空字符串：存成没写，跟没写说明是同一份", async () => {
  const { store } = await createStoreHarness();

  const first = await place(store, draftOf([BODY], { note: "" }));
  const again = await place(store, draftOf([BODY], { note: null }));

  expect(first.record.note).toBeNull();
  expect(again).toEqual({ record: first.record, alreadyPlaced: true });
});

it("正好放满期限那一刻算到期：定时清掉", async () => {
  const { store, rootDir, advanceDays } = await createStoreHarness({ retentionDays: 30 });
  await place(store, draftOf([BODY]));
  advanceDays(30);

  await store.clearExpired();

  expect(listDisk(rootDir)).toEqual([]);
});

it("正好放满期限那一刻算到期：再放同一份，照新的收", async () => {
  const { store, advanceDays } = await createStoreHarness({ retentionDays: 30 });
  await place(store, draftOf([BODY]));
  advanceDays(30);

  expect((await place(store, draftOf([BODY]))).alreadyPlaced).toBe(false);
});

it.each<{ readonly label: string; readonly failing: "listPlacedBefore" | "markCleared" }>([
  { label: "查到期的那一步", failing: "listPlacedBefore" },
  { label: "改记录的那一步", failing: "markCleared" },
])("定时清理时$label出错：不抛错，只记错误码，不带标题和文件名", async ({ failing }) => {
  const failure = Object.assign(new Error("绝密标题甲 绝密文件名丙.png"), { code: "ERR_SQLITE_ERROR" });
  const fail = (): never => { throw failure; };
  const { store, advanceDays, logText } = await createStoreHarness({ wrap: () => ({ [failing]: fail }) });
  await place(store, draftOf([BODY], { title: "绝密标题甲", files: [draftFile(BODY, { originalName: "绝密文件名丙.png" })] }));
  advanceDays(31);

  await store.clearExpired();

  expect(logText()).toContain("artifact_expiry_failed");
  expect(logText()).toContain("ERR_SQLITE_ERROR");
  expect(logText()).not.toContain("绝密");
});

it("定时清理时一条记录改不动，别的照清", async () => {
  let stuck = "";
  const { store, rootDir, advanceDays, logText } = await createStoreHarness({
    wrap: (repo) => ({
      markCleared: (id, cleared) => {
        if (id === stuck) throw new Error("database is locked");
        return repo.markCleared(id, cleared);
      },
    }),
  });
  const first = await place(store, draftOf([BODY], { title: "一" }));
  advanceDays(1);
  await place(store, draftOf([BODY], { title: "二" }));
  stuck = first.record.id;
  advanceDays(31);

  await store.clearExpired();

  expect(listDisk(rootDir)).toEqual(pathsOf(first.record));
  expect(logText()).toContain(stuck);
});
