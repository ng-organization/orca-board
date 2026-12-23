// 验收测试：样图记录的读写。库用后台自己的迁移打开，所以建表那份迁移小文件也一起测到；不写死版本号。
// 管的标准：去重（同一份只有一条，改说明、换图的顺序各算新的，同一个组的角色重起后认得出）、
// 清掉以后还查得到什么时候因为什么、总量只算没清掉的、定时清理找得到到期的。
import type { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, expect, it } from "vitest";
import {
  ArtifactRecordSchema,
  PLACED_AT,
  newArtifactId,
  openArtifactRepo,
  sampleFile,
  sampleRecord,
  type ArtifactRecord,
  type ArtifactRepo,
} from "./artifacts-test-fixture.ts";

const FIRST = sampleFile({ originalName: "首页（改后）.png", sha256: "1".repeat(64), sizeBytes: 70 });
const SECOND = sampleFile({ originalName: "工单详情.webp", mimeType: "image/webp", sha256: "2".repeat(64), sizeBytes: 30 });
/** 去重的那几样都写满的一条；下面每条测试只改自己关心的。 */
const BASE = {
  title: "看板首页，390 宽（iPhone）", note: "左边是现在的，右边是改后的：字号 14px → 16px。", files: [FIRST, SECOND],
} satisfies Partial<ArtifactRecord>;
const CLEARED_AT = "2026-12-22T03:04:05.000Z";

let db: DatabaseSync | undefined;
let repo: ArtifactRepo;

beforeEach(async () => {
  ({ db, repo } = await openArtifactRepo());
});

afterEach(() => { db?.close(); });

function insertNew(overrides: Partial<ArtifactRecord> = {}): ArtifactRecord {
  const record = sampleRecord(overrides);
  expect(repo.insert(record)).toEqual({ inserted: true, record });
  return record;
}

it.each<{ readonly label: string; readonly overrides: Partial<ArtifactRecord> }>([
  { label: "一组图，有说明", overrides: BASE },
  { label: "一个网页，没写说明、没有宽高、不知道是哪个 AI", overrides: { kind: "html", note: null, placedBy: { kind: "local_command" }, placedByAgentId: null, files: [sampleFile({ originalName: "样子图.html", mimeType: "text/html", width: null, height: null })] } },
  { label: "对接放的", overrides: { placedBy: { kind: "coordinator", id: "repo:0123456789abcdef" } } },
  { label: "单独起的 AI 放的", overrides: { placedBy: { kind: "standalone_agent", id: "m1:agent-7" } } },
])("记录写进去、读出来一字不差：$label", ({ overrides }) => {
  const record = insertNew(overrides);

  const read = repo.get(record.id);

  expect(read).toEqual(record);
  expect(ArtifactRecordSchema.safeParse(read).error).toBeUndefined();
  expect(repo.get(newArtifactId())).toBeNull();
});

it.each<{ readonly label: string; readonly base?: Partial<ArtifactRecord>; readonly again?: Partial<ArtifactRecord> }>([
  { label: "原样再放" },
  { label: "两次都没写说明", base: { note: null } },
  { label: "两次都是本机命令放的", base: { placedBy: { kind: "local_command" }, placedByAgentId: null } },
  { label: "本机命令放的，也没写说明", base: { placedBy: { kind: "local_command" }, placedByAgentId: null, note: null } },
  { label: "同一个组换了一个 AI（角色重起）", again: { placedByAgentId: "m1:agent-2" } },
  { label: "过了几天再放", again: { placedAt: "2026-12-05T08:00:00.000Z" } },
])("去重：$label，回已有的那条，不多写", ({ base, again }) => {
  const first = insertNew({ ...BASE, ...base });

  expect(repo.insert(sampleRecord({ ...BASE, ...base, ...again }))).toEqual({ inserted: false, record: first });

  expect(repo.list({ projectId: first.projectId })).toEqual([first]);
  expect(repo.sumLiveBytes()).toBe(100);
});

it.each<{ readonly label: string; readonly overrides: Partial<ArtifactRecord> }>([
  { label: "只改说明", overrides: { note: "左边是改后的，右边是现在的。" } },
  { label: "去掉说明", overrides: { note: null } },
  { label: "只换图的顺序", overrides: { files: [SECOND, FIRST] } },
  { label: "少一张图", overrides: { files: [FIRST] } },
  { label: "换标题", overrides: { title: "看板首页，430 宽（iPhone）" } },
  { label: "换单号", overrides: { issue: 1464 } },
  { label: "换项目", overrides: { projectId: "repo:fedcba9876543210" } },
  { label: "换一个组", overrides: { placedBy: { kind: "work_group", id: "m1:wg-1464-d4e5f6" } } },
  { label: "编号一样、种类不同的放的人", overrides: { placedBy: { kind: "standalone_agent", id: "m1:wg-1205-a1b2c3" } } },
  { label: "换成本机命令放", overrides: { placedBy: { kind: "local_command" } } },
])("去重：$label，算新的一份", ({ overrides }) => {
  const first = insertNew(BASE);
  const second = insertNew({ ...BASE, ...overrides });

  expect(repo.get(first.id)).toEqual(first);
  expect(repo.get(second.id)).toEqual(second);
});

it("清掉以后还查得到什么时候、因为什么；已经清掉的不再改；同一份可以重新放", () => {
  const old = insertNew(BASE);

  expect(repo.markCleared(old.id, { at: CLEARED_AT, reason: "expired" })).toBe(true);
  expect(repo.markCleared(old.id, { at: "2026-12-23T00:00:00.000Z", reason: "deleted" })).toBe(false);
  expect(repo.markCleared(newArtifactId(), { at: CLEARED_AT, reason: "deleted" })).toBe(false);

  expect(repo.get(old.id)).toEqual({ ...old, cleared: { at: CLEARED_AT, reason: "expired" } });
  const again = insertNew({ ...BASE, placedAt: "2026-12-23T08:00:00.000Z" });
  expect(repo.list({ projectId: old.projectId })).toEqual([again, repo.get(old.id)]);
  expect(repo.insert(sampleRecord(BASE))).toEqual({ inserted: false, record: again });
});

it("列表：这个项目的都列，清掉的也在里面、写明什么时候因为什么，新的在前，可以只看一张单", () => {
  const middle = insertNew({ title: "中间放的", placedAt: "2026-12-02T08:00:00.000Z" });
  const newest = insertNew({ title: "最后放的", placedAt: "2026-12-03T08:00:00.000Z", issue: 1464 });
  const oldest = insertNew({ title: "最早放的", placedAt: PLACED_AT });
  const cleared = insertNew({ title: "清掉的", placedAt: "2026-12-04T08:00:00.000Z" });
  repo.markCleared(cleared.id, { at: CLEARED_AT, reason: "deleted" });
  insertNew({ title: "别的项目的", projectId: "repo:fedcba9876543210" });
  const listedCleared = { ...cleared, cleared: { at: CLEARED_AT, reason: "deleted" } };

  expect(repo.list({ projectId: middle.projectId })).toEqual([listedCleared, newest, middle, oldest]);
  expect(repo.list({ projectId: middle.projectId, issue: 1205 })).toEqual([listedCleared, middle, oldest]);
  expect(repo.list({ projectId: middle.projectId, issue: 1 })).toEqual([]);
});

it("某个时间以前放的、总字节：都只算没清掉的", () => {
  expect(repo.sumLiveBytes()).toBe(0);
  const early = insertNew({ title: "早放的", placedAt: PLACED_AT, files: [FIRST, SECOND] });
  const late = insertNew({ title: "晚放的", placedAt: "2026-12-10T08:00:00.000Z", files: [FIRST] });
  const cleared = insertNew({ title: "早放、已清掉的", placedAt: PLACED_AT, files: [SECOND] });
  expect(repo.sumLiveBytes()).toBe(200);
  repo.markCleared(cleared.id, { at: CLEARED_AT, reason: "missing" });

  expect(repo.sumLiveBytes()).toBe(170);
  expect(repo.listPlacedBefore("2026-12-05T08:00:00.000Z")).toEqual([early]);
  expect(repo.listPlacedBefore("2026-12-11T08:00:00.000Z").map((record) => record.id).toSorted()).toEqual([early.id, late.id].toSorted());
  expect(repo.listPlacedBefore("2026-11-30T08:00:00.000Z")).toEqual([]);
});
