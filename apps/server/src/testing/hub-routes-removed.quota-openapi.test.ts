import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { expect, it } from "vitest";

// 旧中枢 OpenAPI 禁令只移出已依决定第 95 条② / ADR 0027 重建的 /quota 路径与 "quota" 标签；
// 其余旧中枢专属路径与标签仍须拦截。这里直接读取 hub-routes-removed 验收测试里的字面量核对。

const HUB_TEST_SOURCE = readFileSync(resolve(import.meta.dirname, "hub-routes-removed.acceptance.integration.test.ts"), "utf8");

const KEPT_HUB_PATHS = [
  "/roles",
  "/role-questions",
  "/role-reports",
  "/liaison",
  "/panel-review",
  "/work-groups/wg1/plan",
  "/work-groups/wg1/scope",
];
const KEPT_HUB_TAGS = ["roles", "role-questions", "role-reports", "liaison", "panel-reviews"];

function readHubPathRe(): RegExp {
  const match = /^const HUB_PATH_RE\b[^=]*=\s*\/(.+)\/([a-z]*);?$/mu.exec(HUB_TEST_SOURCE);
  expect(match, "找不到 HUB_PATH_RE 字面量").not.toBeNull();
  return new RegExp(match?.[1] ?? "", (match?.[2] ?? "").replace(/[gy]/gu, ""));
}

function readHubTags(): string[] {
  const body = /^const HUB_TAGS\b[^=]*=\s*\[([^\]]*)\]/mu.exec(HUB_TEST_SOURCE)?.[1];
  expect(body, "找不到 HUB_TAGS 数组").toBeDefined();
  return [...(body ?? "").matchAll(/"([^"]*)"/gu)].map((match) => match[1] ?? "");
}

it("HUB_PATH_RE no longer blocks the rebuilt /quota paths but still blocks the other hub-only paths", () => {
  const hubPathRe = readHubPathRe();
  expect(["/quota", "/quota/foo"].filter((path) => hubPathRe.test(path))).toEqual([]);
  expect(KEPT_HUB_PATHS.filter((path) => !hubPathRe.test(path))).toEqual([]);
});

it("HUB_TAGS no longer contains the rebuilt quota tag but keeps the other hub-only tags", () => {
  const hubTags = readHubTags();
  expect(hubTags).not.toContain("quota");
  expect(KEPT_HUB_TAGS.filter((tag) => !hubTags.includes(tag))).toEqual([]);
});
