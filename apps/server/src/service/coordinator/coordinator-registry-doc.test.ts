// #1427 登记存成什么样：文档名、格式版本、读的六种结果。两个模块的约定见 coordinator-registry-store-test-fixture.ts 开头。
import { HerdrDocNameSchema } from "@orca-board/contract";
import { expect, it } from "vitest";
import {
  actionTypes, askToStart, HOLDER, loadStoreModules, message, openEmptyRig, openRig, OTHER_PROJECT, PROJECT, type RegistryReading, type Rig,
} from "./coordinator-registry-store-test-fixture.ts";

type Fields = Readonly<Record<string, unknown>>;
const without = (fields: Fields, name: string): Fields => Object.fromEntries(Object.entries(fields).filter(([key]) => key !== name));

it("文档名 · 不同的项目名字不同，同一个项目每次一样，都不超过 32 个字符、herdr-core 收得下", async () => {
  const { coordinatorRegistryDocName } = await loadStoreModules();
  const projectIds = [
    PROJECT, OTHER_PROJECT, "other", `repo:${"0123456789abcdef".repeat(4)}`, `repo:${"0123456789abcdef".repeat(4).slice(0, -1)}e`,
    ...Array.from(Array.from({ length: 500 }).keys(), (index) => `local:m${String(index + 1)}:0123456789abcdef`),
  ];
  const names = projectIds.map(coordinatorRegistryDocName);
  expect(new Set(names).size).toBe(projectIds.length);
  expect(names.filter((name) => name.length > 32 || !HerdrDocNameSchema.safeParse(name).success)).toEqual([]);
  expect(projectIds.map(coordinatorRegistryDocName)).toEqual(names);
  // 固定前缀：别的文档不会撞进来。
  expect(new Set(names.map((name) => name.slice(0, 4))).size).toBe(1);
});

it("文档名 · 每个项目存在自己那份里，正文写明第几版格式和完整的项目编号", async () => {
  const rig = await openRig();
  expect([...rig.docs.names()].sort()).toEqual([rig.docName(PROJECT), rig.docName(OTHER_PROJECT)].sort());
  for (const projectId of [PROJECT, OTHER_PROJECT]) {
    expect(rig.storedObject(projectId)).toMatchObject({ format: 1, registry: { projectId } });
  }
});

it("读 · 没有登记：只有这一种能当成没有对接，第一个对接起得来", async () => {
  const rig = await openEmptyRig();
  expect(await rig.store.read(PROJECT)).toEqual({ state: "none" });
  expect(rig.docs.writes).toEqual([]);
  expect(actionTypes(await rig.actionsOf(askToStart("r0")))).toEqual(["start_candidate"]);
  expect((await rig.registry()).replacement).toMatchObject({ id: "r0", stage: "starting_next" });
});

it("读 · 读到了：就是写进去的那份，读多少次都不写", async () => {
  const rig = await openRig();
  await rig.actionsOf(message("a", "先把 #1290 合进去，再看存取这一张，\"满了\"要说清楚。"));
  const seen = rig.watch();
  const reading = await rig.store.read(PROJECT);
  expect(reading).toMatchObject({ state: "found", registry: {
    projectId: PROJECT, current: { terminalId: HOLDER, term: 1, gone: false },
    messages: [{ id: "a", text: "先把 #1290 合进去，再看存取这一张，\"满了\"要说清楚。" }],
  } });
  expect(await rig.open().read(PROJECT)).toEqual(reading);
  expect(seen.attempts()).toBe(0);
});

interface Unusable {
  readonly why: string;
  readonly reading: RegistryReading;
  readonly spoil: (rig: Rig) => void;
}
const plant = (value: (stored: Fields) => unknown) => (rig: Rig): void => { rig.docs.plant(rig.docName(), value(rig.storedObject())); };
const editRegistry = (edit: (registry: Fields) => Fields) => (rig: Rig): void => { rig.editStored(edit); };
const DAMAGED: RegistryReading = { state: "damaged" };
const UNUSABLE: readonly Unusable[] = [
  { why: "连不上", reading: { state: "unreachable" }, spoil: (rig) => { rig.docs.failingReads.set(rig.docName(), Infinity); } },
  { why: "内容坏了：是一句话", reading: DAMAGED, spoil: plant(() => "对接登记") },
  { why: "内容坏了：是空的对象", reading: DAMAGED, spoil: plant(() => ({})) },
  { why: "内容坏了：没写第几版", reading: DAMAGED, spoil: plant((stored) => without(stored, "format")) },
  { why: "内容坏了：版本写成了文字", reading: DAMAGED, spoil: plant((stored) => ({ ...stored, format: "1" })) },
  { why: "内容坏了：版本是 0", reading: DAMAGED, spoil: plant((stored) => ({ ...stored, format: 0 })) },
  { why: "内容坏了：没有登记那一格", reading: DAMAGED, spoil: plant((stored) => without(stored, "registry")) },
  { why: "内容坏了：同一版却少一格", reading: DAMAGED, spoil: editRegistry((registry) => without(registry, "messages")) },
  { why: "内容坏了：同一版却多一格", reading: DAMAGED, spoil: editRegistry((registry) => ({ ...registry, mood: "good" })) },
  { why: "版本太新：别的都没变", reading: { state: "too_new", format: 2 }, spoil: plant((stored) => ({ ...stored, format: 2 })) },
  { why: "版本太新：多了一格", reading: { state: "too_new", format: 2 }, spoil: plant((stored) => ({ ...stored, format: 2, registry: { projectId: PROJECT, images: [] } })) },
  { why: "版本太新：样子全变了", reading: { state: "too_new", format: 7 }, spoil: plant(() => ({ format: 7, coordinators: [] })) },
  { why: "项目编号对不上", reading: { state: "project_mismatch" }, spoil: (rig) => { rig.docs.plant(rig.docName(), rig.storedObject(OTHER_PROJECT)); } },
];

it.each(UNUSABLE)("读 · $why：照实说，不当成没有对接，也不覆盖它", async ({ reading, spoil }) => {
  const rig = await openRig();
  spoil(rig);
  const seen = rig.watch();
  expect(await rig.store.read(PROJECT)).toEqual(reading);
  for (const event of [askToStart("r1"), message("a")]) {
    expect(await rig.apply(event)).toEqual({ outcome: reading.state });
  }
  expect(seen.attempts()).toBe(0);
  expect(seen.untouched()).toBe(true);
});

/** 三版格式：第 2 版加了「上次没换成」，第 3 版加了「用量」。补格的办法由调用的人给，跟正式代码用的是同一个入口。 */
const UPGRADES = [
  (registry: Fields): Fields => ({ ...registry, lastDeferral: null }),
  (registry: Fields): Fields => ({ ...registry, usage: registry["lastDeferral"] === null ? { tokens: null, at: 0 } : null }),
];

it("格式 · 旧版本读得进来，一版一版补，缺的格是默认值；已经是新版的不再补", async () => {
  const { parseStoredRegistry } = await loadStoreModules();
  const rig = await openRig();
  const registry = await rig.registry();
  const stored = rig.storedObject();
  const first = { ...stored, format: 1, registry: without(without({ ...registry }, "lastDeferral"), "usage") };
  const second = { ...stored, format: 2, registry: { ...without({ ...registry }, "usage"), lastDeferral: { current: "answering", at: 5 } } };
  const third = { ...stored, format: 3, registry: { ...registry, usage: { tokens: 9, at: 5 } } };
  const before = structuredClone(first);
  expect(parseStoredRegistry(first, UPGRADES)).toMatchObject({ state: "found", registry: { ...registry, lastDeferral: null, usage: { tokens: null, at: 0 } } });
  expect(parseStoredRegistry(second, UPGRADES)).toMatchObject({ state: "found", registry: { lastDeferral: { current: "answering", at: 5 }, usage: null } });
  expect(parseStoredRegistry(third, UPGRADES)).toMatchObject({ state: "found", registry: { usage: { tokens: 9, at: 5 } } });
  expect(first).toEqual(before);
});

it("格式 · 比程序新的认得出是第几版；补完还是不对的算坏了", async () => {
  const { parseStoredRegistry } = await loadStoreModules();
  const rig = await openRig();
  const stored = rig.storedObject();
  expect(parseStoredRegistry({ ...stored, format: 4 }, UPGRADES)).toEqual({ state: "too_new", format: 4 });
  const registry = without(without({ ...await rig.registry() }, "usage"), "messages");
  expect(parseStoredRegistry({ ...stored, format: 1, registry }, UPGRADES)).toEqual({ state: "damaged" });
});
