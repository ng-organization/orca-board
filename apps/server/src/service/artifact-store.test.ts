// 验收测试：样图的存取。磁盘和数据库都是真的（临时目录），时间用传进去的 now，不等真的时间。
// 管的标准：先写临时目录、一步换名、再写记录；目录 0700、文件 0600；同一份放几次、并发放都只有一份；
// 删掉文件留着记录再放，放得上、能打开；打开时按记录写的原因说；日志里没有标题和文件名。
import { existsSync, readdirSync, rmSync, statSync } from "node:fs";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
import { ArtifactRecordSchema, PLACED_AT, type ArtifactRepo } from "../adapters/sqlite/artifacts-test-fixture.ts";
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
  sha256Of,
  type ArtifactDraft,
} from "./artifact-store-test-fixture.ts";

const TITLE = "看板首页，390 宽（iPhone）";
const NOTE = "左边是现在的，右边是改后的：字号 14px → 16px。";
const FIRST_BODY = "第一张：假装是 PNG 的内容。";
const SECOND_BODY = "第二张：比第一张长一点，也是假装的 WebP 内容。";
const BODIES = [FIRST_BODY, SECOND_BODY];
// Node 弃用了只读不改的写法：先随便设一个，拿到原值马上放回去。
const originalUmask = process.umask(0o022);
process.umask(originalUmask);

afterEach(() => {
  process.umask(originalUmask);
  closeHarnesses();
});

const draft = (overrides: Partial<ArtifactDraft> = {}): ArtifactDraft => draftOf(BODIES, { title: TITLE, note: NOTE, ...overrides });

/** 目录或文件的权限，只看最后三位。 */
const modeOf = (path: string): string => (statSync(path).mode & 0o777).toString(8);

it("放一组图：编号后台起，大小和指纹按收到的内容算，正文在 <编号>/<第几个>，拿得到记录、打得开", async () => {
  const { store, repo, rootDir } = await createStoreHarness();

  const { record, alreadyPlaced } = await place(store, draft());

  expect(ArtifactRecordSchema.parse(record)).toEqual({
    id: record.id, projectId: "repo:0123456789abcdef", issue: 1205, title: TITLE, note: NOTE, kind: "images",
    placedBy: { kind: "work_group", id: "m1:wg-1205-a1b2c3" }, placedByAgentId: "m1:agent-1", placedAt: PLACED_AT, cleared: null,
    files: BODIES.map((body) => ({ originalName: "one.png", mimeType: "image/png", width: 1290, height: 2796, sizeBytes: Buffer.byteLength(body), sha256: sha256Of(body) })),
  });
  expect(alreadyPlaced).toBe(false);
  expect(repo.get(record.id)).toEqual(record);
  expect(await store.get(record.id)).toEqual(record);
  expect(await store.list({ projectId: record.projectId, issue: 1205 })).toEqual([record]);
  expect(await store.list({ projectId: record.projectId, issue: 1464 })).toEqual([]);
  expect(listDisk(rootDir)).toEqual(pathsOf(record));
  expect(await store.openFile(record.id, 2)).toMatchObject({ status: "ok", record, file: record.files[1] });
  expect([await readFileText(store, record.id, 1), await readFileText(store, record.id, 2)]).toEqual(BODIES);
});

it("对方给的文件名只当文字存，不拿来拼路径", async () => {
  const { store, rootDir, workDir } = await createStoreHarness();
  const originalName = "../../逃出去/样子 图.png";

  const { record } = await place(store, draft({ files: [draftFile(FIRST_BODY, { originalName })] }));

  expect(record.files[0]?.originalName).toBe(originalName);
  expect(listDisk(rootDir)).toEqual(pathsOf(record));
  expect(readdirSync(workDir).filter((name) => !name.startsWith("board.sqlite")).toSorted()).toEqual(["artifacts"]);
});

it("先后写死：收内容时只在临时目录，写记录前文件已经换好名；清的时候先改记录，文件还在", async () => {
  const seen: Record<string, unknown> = {};
  const { store, rootDir } = await createStoreHarness({
    wrap: (repo) => ({
      insert: (record) => {
        seen["写记录前"] = listDisk(rootDir).filter((path) => path.startsWith(".incoming/") || path.startsWith(record.id));
        return repo.insert(record);
      },
      markCleared: (id, cleared) => {
        seen["改记录时文件还在"] = existsSync(join(rootDir, id, "1"));
        return repo.markCleared(id, cleared);
      },
    }),
  });
  async function* watched(): AsyncGenerator<Uint8Array> {
    for await (const piece of contentOf(FIRST_BODY)) {
      yield piece;
      seen["收内容时"] = listDisk(rootDir).filter((path) => !path.startsWith(".incoming/"));
    }
  }

  const { record } = await place(store, draft({ files: [draftFile("", { content: watched() })] }));
  await store.remove(record.id);

  expect(seen).toEqual({ 收内容时: [], 写记录前: pathsOf(record), 改记录时文件还在: true });
  expect(listDisk(rootDir)).toEqual([]);
});

it.each([{ label: "0000", umask: 0o000 }, { label: "0077", umask: 0o077 }])("目录 0700、文件 0600，进程的 umask 是 $label 也一样", async ({ umask }) => {
  const { store, rootDir } = await createStoreHarness();
  const whileWriting: string[] = [];
  async function* watched(): AsyncGenerator<Uint8Array> {
    for await (const piece of contentOf(FIRST_BODY)) {
      yield piece;
      const staging = join(rootDir, ".incoming");
      whileWriting.push(modeOf(staging), ...readdirSync(staging).map((name) => modeOf(join(staging, name))));
    }
  }
  process.umask(umask);

  const { record } = await place(store, draft({ files: [draftFile("", { content: watched() }), draftFile(SECOND_BODY)] }));

  const folder = join(rootDir, record.id);
  expect([rootDir, folder, join(folder, "1"), join(folder, "2")].map(modeOf)).toEqual(["700", "700", "600", "600"]);
  expect(new Set(whileWriting)).toEqual(new Set(["700"]));
  expect(whileWriting.length).toBeGreaterThanOrEqual(2);
});

it.each<{ readonly label: string; readonly first?: Partial<ArtifactDraft>; readonly again?: Partial<ArtifactDraft> }>([
  { label: "原样放两次" },
  { label: "两次都没写说明", first: { note: null }, again: { note: null } },
  { label: "同一个组的角色重起后再放", again: { placedByAgentId: "m1:agent-2" } },
])("去重：$label，只有一份，回原来那条，自己写的删掉", async ({ first, again }) => {
  const { store, rootDir } = await createStoreHarness();
  const placed = await place(store, draft(first));
  const used = await readUsage(store);

  expect(await place(store, draft(again))).toEqual({ record: placed.record, alreadyPlaced: true });

  expect(listDisk(rootDir)).toEqual(pathsOf(placed.record));
  expect(await readUsage(store)).toEqual(used);
  expect(await readFileText(store, placed.record.id, 2)).toBe(SECOND_BODY);
});

it("去重：同一份同时放 10 次也只有一份，10 次拿到同一个编号，总量只算一份", async () => {
  const { store, rootDir } = await createStoreHarness();

  const results = await Promise.all(Array.from({ length: 10 }, () => place(store, draft())));

  const [first] = results;
  if (first === undefined) throw new Error("no result");
  expect(new Set(results.map((result) => result.record.id)).size).toBe(1);
  expect(results.filter((result) => !result.alreadyPlaced)).toHaveLength(1);
  expect(await store.list({ projectId: first.record.projectId })).toEqual([first.record]);
  expect(listDisk(rootDir)).toEqual(pathsOf(first.record));
  expect((await readUsage(store)).usedBytes).toBe(Buffer.byteLength(BODIES.join("")));
});

it.each<{ readonly label: string; readonly bodies: readonly string[]; readonly note: string }>([
  { label: "只改说明", bodies: BODIES, note: "左边是改后的，右边是现在的。" },
  { label: "只换图的顺序", bodies: [SECOND_BODY, FIRST_BODY], note: NOTE },
])("去重：$label，算新的一份，两份都打得开", async ({ bodies, note }) => {
  const { store, rootDir } = await createStoreHarness();
  const one = await place(store, draft());
  const other = await place(store, draftOf(bodies, { title: TITLE, note }));

  expect(other.alreadyPlaced).toBe(false);
  expect(listDisk(rootDir)).toEqual(pathsOf(one.record, other.record));
  expect([await readFileText(store, one.record.id, 1), await readFileText(store, one.record.id, 2)]).toEqual(BODIES);
  expect([await readFileText(store, other.record.id, 1), await readFileText(store, other.record.id, 2)]).toEqual(bodies);
});

it.each([
  { label: "整个目录", lost: "" },
  { label: "两张里的第二张", lost: "2" },
])("删掉文件（$label）、留着记录，再放同一份：放得上、能打开，旧的标成文件没了", async ({ lost }) => {
  const { store, rootDir, advanceDays } = await createStoreHarness();
  const old = await place(store, draft());
  rmSync(join(rootDir, old.record.id, lost), { recursive: true });
  advanceDays(1);

  const again = await place(store, draft());

  expect(again.alreadyPlaced).toBe(false);
  expect(again.record.id).not.toBe(old.record.id);
  expect([await readFileText(store, again.record.id, 1), await readFileText(store, again.record.id, 2)]).toEqual(BODIES);
  expect(await store.get(old.record.id)).toEqual({ ...old.record, cleared: { at: "2026-12-02T08:00:00.000Z", reason: "missing" } });
  expect(await readFileText(store, old.record.id)).toBe("<missing>");
  expect(await store.list({ projectId: old.record.projectId })).toEqual([again.record, await store.get(old.record.id)]);
  expect((await readUsage(store)).usedBytes).toBe(Buffer.byteLength(BODIES.join("")));
});

it("旧的过了期限、还没被定时清到，再放同一份：旧的按到期清掉，照新的收", async () => {
  const { store, rootDir, advanceDays } = await createStoreHarness({ retentionDays: 30 });
  const old = await place(store, draft());
  advanceDays(31);

  const again = await place(store, draft());

  expect(again).toMatchObject({ alreadyPlaced: false, record: { placedAt: "2027-01-01T08:00:00.000Z", cleared: null } });
  expect(await store.openFile(old.record.id, 1)).toEqual({ status: "expired", clearedAt: "2027-01-01T08:00:00.000Z" });
  expect(listDisk(rootDir)).toEqual(pathsOf(again.record));
  expect(await readFileText(store, again.record.id)).toBe(FIRST_BODY);
});

it("打不开时说清是哪一种：没有这条、没有第几个、已删除、文件没了", async () => {
  const { store, rootDir, advanceDays } = await createStoreHarness();
  const { record } = await place(store, draft());
  const lost = await place(store, draft({ title: "文件丢了的那份" }));
  rmSync(join(rootDir, lost.record.id), { recursive: true });

  for (const index of [0, 3, -1, 1.5]) expect(await store.openFile(record.id, index), `第 ${String(index)} 个`).toEqual({ status: "not_found" });
  expect(await store.openFile("0".repeat(32), 1)).toEqual({ status: "not_found" });
  expect(await store.openFile(`../artifacts/${record.id}`, 1)).toEqual({ status: "not_found" });
  expect(await store.openFile(lost.record.id, 1)).toEqual({ status: "missing" });

  advanceDays(1);
  expect(await store.remove(record.id)).toBe("removed");
  expect(await store.remove(record.id)).toBe("already_cleared");
  expect(await store.remove("0".repeat(32))).toBe("not_found");
  expect(await store.openFile(record.id, 1)).toEqual({ status: "deleted", clearedAt: "2026-12-02T08:00:00.000Z" });
  expect(await store.get("0".repeat(32))).toBeNull();
});

it.each([
  { reason: "expired" as const, label: "到期" },
  { reason: "deleted" as const, label: "手动删" },
])("读到一半正好被清（$label）：第一次查还说在，随后文件没了，按记录写的原因说，不说文件不在了", async ({ reason }) => {
  const clearedAt = "2026-12-31T08:00:00.000Z";
  const race = { armed: false };
  const wrap = (repo: ArtifactRepo): Partial<ArtifactRepo> => ({
    get: (id) => {
      const record = repo.get(id);
      if (race.armed) {
        race.armed = false;
        repo.markCleared(id, { at: clearedAt, reason });
        rmSync(join(rootDir, id), { recursive: true });
      }
      return record;
    },
  });
  const { store, rootDir } = await createStoreHarness({ wrap });
  const { record } = await place(store, draft());
  race.armed = true;

  expect(await store.openFile(record.id, 1)).toEqual({ status: reason, clearedAt });
  expect(race.armed, "打开时查过记录").toBe(false);
});

it("日志只记编号、大小、类别：放、重复放、断开、文件没了、删、到期、启动时清，都搜不到标题、说明和文件名", async () => {
  const { store, rootDir, advanceDays, logText } = await createStoreHarness();
  const secret = { title: "绝密标题甲", note: "绝密说明乙", originalName: "绝密文件名丙.png" };
  const files = (): ArtifactDraft["files"] => [draftFile(FIRST_BODY, { originalName: secret.originalName })];
  const named = (title: string): ArtifactDraft => draft({ title, note: secret.note, files: files() });

  const { record } = await place(store, named(secret.title));
  await place(store, named(secret.title));
  rmSync(join(rootDir, record.id), { recursive: true });
  await readFileText(store, record.id);
  await place(store, named(secret.title));
  const broken = draftFile("", { originalName: secret.originalName, content: brokenContent(FIRST_BODY, new Error("connection lost")) });
  await expect(place(store, draft({ title: secret.title, files: [broken] }))).rejects.toThrow("connection lost");
  await store.remove((await place(store, named(`${secret.title}，要删的`))).record.id);
  advanceDays(31);
  await store.clearExpired();
  rmSync(join(rootDir, record.id), { recursive: true, force: true });
  await store.clearOrphans();

  for (const word of Object.values(secret)) expect(logText()).not.toContain(word);
});
