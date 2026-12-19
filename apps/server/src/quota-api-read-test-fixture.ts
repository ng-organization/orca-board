// #770 验收测试用的读响应小工具（#738 额度页 4/5）：从 GET /quota 的 JSON 里按程序、编号取分组、账号、窗口，
// 以及认号结果归一、隐私串查找。只读不改，配合 quota-api-test-fixture.ts 用。
import { inspect } from "node:util";
import type { QuotaProvider } from "@orca-board/contract";

export type Rec = Readonly<Record<string, unknown>>;

function isRec(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function rec(value: unknown): Rec {
  return isRec(value) ? value : {};
}

export function listAt(value: unknown, key: string): readonly unknown[] {
  const found = rec(value)[key];
  return Array.isArray(found) ? found.map((item: unknown) => item) : [];
}

export function groupOf(body: unknown, provider: QuotaProvider): Rec {
  const hit = listAt(body, "providers").find((group) => rec(group)["provider"] === provider);
  if (hit === undefined) throw new Error(`provider ${provider} missing from GET /quota`);
  return rec(hit);
}

export function accountIds(group: Rec): readonly unknown[] {
  return listAt(group, "accounts").map((account) => rec(account)["accountId"]);
}

export function accountOf(group: Rec, accountId: string): Rec {
  const hit = listAt(group, "accounts").find((account) => rec(account)["accountId"] === accountId);
  if (hit === undefined) throw new Error(`account ${accountId} missing from ${String(group["provider"])}`);
  return rec(hit);
}

export const windowOf = (owner: Rec, key: "fiveHour" | "sevenDay"): Rec => rec(owner[key]);
export const poolsOf = (account: Rec): readonly Rec[] => listAt(account, "extraPools").map(rec);

/** 这个号主窗口和 extraPools 里所有「实测」窗口的百分比。 */
export function measuredPcts(account: Rec): readonly unknown[] {
  const owners = [account, ...poolsOf(account)];
  return owners
    .flatMap((owner) => [windowOf(owner, "fiveHour"), windowOf(owner, "sevenDay")])
    .filter((window) => window["status"] === "measured")
    .map((window) => window["usedPct"]);
}

/** 认号结果统一成编号字符串（实现回字符串、数字或带 accountId 的对象都行）；认不出（null / undefined）是 null。 */
export function accountIdOf(value: unknown): string | null {
  if (value === null || value === undefined) return null;
  if (typeof value === "string" || typeof value === "number") return String(value);
  const id = rec(value)["accountId"];
  return typeof id === "string" || typeof id === "number" ? String(id) : `<unrecognized ${inspect(value)}>`;
}

export function instantOf(value: unknown): number | null {
  return typeof value === "string" ? Date.parse(value) : null;
}

/** 这些文字里出现了哪些片段。 */
export function leakHits(texts: readonly string[], tokens: readonly string[]): readonly string[] {
  return tokens.filter((token) => texts.some((text) => text.includes(token)));
}
