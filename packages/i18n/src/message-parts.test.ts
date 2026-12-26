import { expect, it } from "vitest";

interface PartModule {
  readonly file: string;
  readonly module: unknown;
}

const OLD_MESSAGES = {
  "zh-CN": { "common.ok": "确定", "common.greeting": "你好，{name}" },
  en: { "common.ok": "OK", "common.greeting": "Hello, {name}" },
} as const;

const ZH_NOTICE = {
  "notice.title": "**已保存。**后面的话照常显示",
  "notice.unread": "{project} 有 {count} 条没读",
} as const;

const EN_NOTICE = {
  "notice.title": "**Saved.** The rest reads as usual",
  "notice.unread": { one: "{count} unread in {project}", other: "{count} unread in {project}" },
} as const;

const HEALTHY_PAIR: readonly PartModule[] = [
  { file: "en/healthy.part.ts", module: { part: { "healthy.title": "Fine" } } },
  { file: "zh-CN/healthy.part.ts", module: { part: { "healthy.title": "没问题" } } },
];

const EN_NOTICE_PART: PartModule = { file: "en/notice.part.ts", module: { part: EN_NOTICE } };
const ZH_NOTICE_PART: PartModule = { file: "zh-CN/notice.part.ts", module: { part: ZH_NOTICE } };

async function loadAssemble(): Promise<(modules: readonly PartModule[]) => unknown> {
  const loaded: unknown = await import(new URL("./message-parts.ts", import.meta.url).href);
  const assemble: unknown =
    typeof loaded === "object" && loaded !== null ? Reflect.get(loaded, "assembleMessages") : undefined;
  if (typeof assemble !== "function") throw new Error("message-parts.ts 没有导出 assembleMessages");
  return (modules) => {
    const assembled: unknown = Reflect.apply(assemble, undefined, [OLD_MESSAGES, modules]);
    return assembled;
  };
}

async function readAssembleError(modules: readonly PartModule[]): Promise<string> {
  const assemble = await loadAssemble();
  try {
    assemble([...HEALTHY_PAIR, ...modules]);
  } catch (err: unknown) {
    return err instanceof Error ? err.message : String(err);
  }
  return "没有报错";
}

it("标准 1：成对的小文件拼进两份词典，旧词条都还在", async () => {
  const assemble = await loadAssemble();
  expect(assemble([...HEALTHY_PAIR, EN_NOTICE_PART, ZH_NOTICE_PART])).toEqual({
    "zh-CN": { ...OLD_MESSAGES["zh-CN"], "healthy.title": "没问题", ...ZH_NOTICE },
    en: { ...OLD_MESSAGES.en, "healthy.title": "Fine", ...EN_NOTICE },
  });
});

it("标准 3：一份小文件都没有时，合出来的词典跟旧词典相同", async () => {
  const assemble = await loadAssemble();
  expect(assemble([])).toEqual(OLD_MESSAGES);
});

it.each([
  { title: "只有中文", modules: [ZH_NOTICE_PART] },
  { title: "只有英文", modules: [EN_NOTICE_PART] },
  {
    title: "英文少一个键",
    modules: [{ file: "en/notice.part.ts", module: { part: { "notice.title": "Saved" } } }, ZH_NOTICE_PART],
  },
  {
    title: "英文多一个键",
    modules: [
      { file: "en/notice.part.ts", module: { part: { ...EN_NOTICE, "notice.extra": "Extra" } } },
      ZH_NOTICE_PART,
    ],
  },
])("标准 2：两种语言对不上时报错并写明是哪一对（$title）", async ({ modules }) => {
  const message = await readAssembleError(modules);
  expect(message).toMatch(/(?:zh-CN|en)\/notice\.part\.ts/u);
  expect(message).not.toContain("healthy.part.ts");
});

it("标准 2：词条跟旧词典重复时报错，写明是哪份小文件", async () => {
  const message = await readAssembleError([
    { file: "en/common.part.ts", module: { part: { "common.ok": "Fine" } } },
    { file: "zh-CN/common.part.ts", module: { part: { "common.ok": "好的" } } },
  ]);
  expect(message).toMatch(/(?:zh-CN|en)\/common\.part\.ts/u);
  expect(message).not.toContain("healthy.part.ts");
});

it("标准 2：两份小文件写了同一个词条时报错，两份都写明", async () => {
  const message = await readAssembleError([
    EN_NOTICE_PART,
    { file: "en/reminder.part.ts", module: { part: { "notice.title": "Again" } } },
    ZH_NOTICE_PART,
    { file: "zh-CN/reminder.part.ts", module: { part: { "notice.title": "又来一条" } } },
  ]);
  expect(message).toMatch(/(?:zh-CN|en)\/notice\.part\.ts/u);
  expect(message).toMatch(/(?:zh-CN|en)\/reminder\.part\.ts/u);
  expect(message).not.toContain("healthy.part.ts");
});

it("标准 2：小文件没导出 part 时报错，写明是哪一份", async () => {
  const missingInEnglish = await readAssembleError([
    { file: "en/notice.part.ts", module: { default: EN_NOTICE } },
    ZH_NOTICE_PART,
  ]);
  expect(missingInEnglish).toContain("en/notice.part.ts");
  expect(missingInEnglish).not.toContain("healthy.part.ts");

  const missingInChinese = await readAssembleError([EN_NOTICE_PART, { file: "zh-CN/notice.part.ts", module: {} }]);
  expect(missingInChinese).toContain("zh-CN/notice.part.ts");
  expect(missingInChinese).not.toContain("healthy.part.ts");

  const missingInBoth = await readAssembleError([
    { file: "en/notice.part.ts", module: { default: EN_NOTICE } },
    { file: "zh-CN/notice.part.ts", module: { default: ZH_NOTICE } },
  ]);
  expect(missingInBoth).toMatch(/(?:zh-CN|en)\/notice\.part\.ts/u);
});
