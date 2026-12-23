import { expect, it } from "vitest";
import { assembleMessages } from "./message-parts.ts";

it.each([
  { title: "part 不是对象", part: "已保存" },
  { title: "part 是列表", part: ["已保存"] },
  { title: "词条是数字", part: { "notice.title": 1 } },
  { title: "复数词条缺 other", part: { "notice.title": { one: "一条" } } },
  { title: "复数词条里有一档不是文字", part: { "notice.title": { one: 1, other: "几条" } } },
])("小文件的 part 形状不对时报错，写明是哪一份（$title）", ({ part }) => {
  const healthy = { "notice.title": "Saved" };
  expect(() =>
    assembleMessages({ "zh-CN": {}, en: {} }, [
      { file: "en/notice.part.ts", module: { part: healthy } },
      { file: "zh-CN/notice.part.ts", module: { part } },
    ]),
  ).toThrow("zh-CN/notice.part.ts");
});
