import { expect, it } from "vitest";
import { t, zhCnMessages } from "./index.ts";

function collectMessageTexts(value: unknown): readonly string[] {
  if (typeof value === "string") return [value];
  if (typeof value === "object" && value !== null) {
    return Object.values(value).flatMap(collectMessageTexts);
  }
  return [];
}

function findZhCnEntriesContaining(needle: string): Record<string, string> {
  const matched: Record<string, string> = {};
  for (const [key, value] of Object.entries(zhCnMessages)) {
    const hit = collectMessageTexts(value).find((text) => text.includes(needle));
    if (hit !== undefined) {
      matched[key] = hit;
    }
  }
  return matched;
}

it("#727 标准 1：中文菜单与读屏文案改为「置顶」「取消置顶」，英文 Pin / Unpin 不变", () => {
  expect(t("zh-CN", "board.pin_item_title")).toBe("置顶");
  expect(t("zh-CN", "board.unpin_item_title")).toBe("取消置顶");

  const pinAria = t("zh-CN", "board.pin_item_aria", { name: "demo" });
  expect(pinAria).toContain("置顶");
  expect(pinAria).not.toContain("钉住");

  const unpinAria = t("zh-CN", "board.unpin_item_aria", { name: "demo" });
  expect(unpinAria).toContain("取消置顶");
  expect(unpinAria).not.toContain("钉住");

  expect(t("en", "board.pin_item_title")).toBe("Pin");
  expect(t("en", "board.unpin_item_title")).toBe("Unpin");
});

it("#727 标准 1：中文全量词典不再出现「钉住」", () => {
  expect(findZhCnEntriesContaining("钉住")).toEqual({});
});
