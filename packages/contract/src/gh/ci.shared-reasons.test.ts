import { expect, it } from "vitest";
import { z } from "zod";
import * as contract from "../index.ts";

const SHARED = [...contract.GITHUB_UNAVAILABLE_REASONS].sort();
const sameSet = (values: readonly unknown[]): boolean =>
  values.length === SHARED.length && values.map(String).sort().join(",") === SHARED.join(",");

function collectEnums(node: unknown, out: unknown[][]): void {
  if (Array.isArray(node)) {
    for (const item of node) collectEnums(item, out);
    return;
  }
  if (typeof node !== "object" || node === null) return;
  for (const [key, value] of Object.entries(node)) {
    if (key === "enum" && Array.isArray(value)) out.push(value);
    else collectEnums(value, out);
  }
}

it("#542 第 3 条 ci.list 返回里出错种类的取值就是共用的 6 种（项目出错、机器读不到、任务读不到）", () => {
  const enums: unknown[][] = [];
  collectEnums(z.toJSONSchema(contract.ListCiOutputSchema, { io: "output", unrepresentable: "any" }), enums);
  const reasonEnums = enums.filter((values) => values.includes("not_logged_in") || values.includes("gh_not_found"));
  expect(reasonEnums.length).toBeGreaterThan(0);
  for (const values of reasonEnums) expect(sameSet(values), JSON.stringify(values)).toBe(true);
});

it("#542 第 3 条 contract 对外导出里只有一份失败原因列表（不再有 CI 自己的第二份）", () => {
  const lists = Object.entries(contract).filter(([, value]) => Array.isArray(value) && sameSet(value));
  const distinct = new Set(lists.map(([, value]) => value));
  expect(distinct.size, lists.map(([name]) => name).join(", ")).toBe(1);
  expect(distinct.has(contract.GITHUB_UNAVAILABLE_REASONS)).toBe(true);

  const enumSchemas = Object.entries(contract).filter(
    ([, value]) => value instanceof z.ZodEnum && sameSet(value.options),
  );
  const distinctSchemas = new Set(enumSchemas.map(([, value]) => value));
  expect(distinctSchemas.size, enumSchemas.map(([name]) => name).join(", ")).toBe(1);
  expect(distinctSchemas.has(contract.GithubUnavailableReasonSchema)).toBe(true);
});

it("#542 第 3 条 每种失败原因都对得上 errors.github.<原因> 词典键", () => {
  const keys: Readonly<Record<string, string>> = contract.GITHUB_UNAVAILABLE_REASON_I18N_KEYS;
  expect(Object.keys(keys).sort()).toEqual(SHARED);
  for (const reason of SHARED) expect(keys[reason]).toBe(`errors.github.${reason}`);
});
