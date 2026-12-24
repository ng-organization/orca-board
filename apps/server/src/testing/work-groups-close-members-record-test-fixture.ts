// 花名册留底的验收夹具：一份混着首条提示和假凭证的启动参数，以及在组文档里找某个人留底的办法（不绑字段名）。
import { parseJson } from "@orca-board/contract";
import { z } from "zod";
import { mentions } from "./work-groups-close-members-test-fixture.ts";

export const FIRST_PROMPT = "FIRST-PROMPT implement ticket one hundred and one";
/** 一眼认得出是假的。 */
export const SECRETS = ["fake-key-0001", "fake-token-0002", "fake-token-0003"] as const;
const [API_KEY, FLAG_TOKEN, ENV_TOKEN] = SECRETS;
const RELAUNCH_MARK = "--dangerously-skip-permissions";

export const LAUNCH_ARGV: readonly string[] = [
  "env", `GH_TOKEN=${ENV_TOKEN}`, "claude", "--model", "claude-opus-5-6", "--effort", "xhigh", RELAUNCH_MARK,
  "--api-key", API_KEY, `--token=${FLAG_TOKEN}`, FIRST_PROMPT,
];

type JsonObject = Readonly<Record<string, unknown>>;
const isObject = (value: unknown): value is JsonObject => typeof value === "object" && value !== null && !Array.isArray(value);

/** 花名册里（任何一层）说的是这个人、又写着关掉时间的最小那个对象。 */
function collect(value: unknown, id: string): JsonObject[] {
  if (Array.isArray(value)) return value.flatMap((item: unknown) => collect(item, id));
  if (!isObject(value)) return [];
  const inner = Object.values(value).flatMap((item) => collect(item, id));
  if (inner.length > 0) return inner;
  const text = JSON.stringify(value);
  return mentions(text, id) && /\d{4}-\d\d-\d\dT[\d:.]+Z/u.test(text) ? [value] : [];
}

/** 组文档全文里，`id` 被关掉以后的留底。整份文档自己不算：它本来就有成员编号和建组时间，没留底时也对得上。 */
export function closedRecords(rosterText: string, id: string): readonly JsonObject[] {
  const roster = parseJson(rosterText, z.unknown());
  return isObject(roster) ? Object.values(roster).flatMap((item) => collect(item, id)) : [];
}

/** `value` 在这份留底里放在哪几层键下面；没有就是 null。 */
export function keysTo(record: unknown, value: string): readonly string[] | null {
  if (!isObject(record)) return null;
  for (const [key, child] of Object.entries(record)) {
    if (child === value) return [key];
    const deeper = keysTo(child, value);
    if (deeper !== null) return [key, ...deeper];
  }
  return null;
}

/** 顺着这几层键取值；半路没有就是 undefined。 */
export function valueAt(record: unknown, keys: readonly string[]): unknown {
  return keys.reduce((here: unknown, key) => (isObject(here) ? here[key] : undefined), record);
}
