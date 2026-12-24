// 起手下挑账号时，「哪个号是对接的」按眼下的配置认，不按起组时锁定的那版；手下自己的角色和 AI 程序照旧用锁定的。
// 对接的号受保护、不外借。建组以后给对接换了号、而对接当时又没在跑，老组起手下不能把对接现在的号借走。
// 能走到的换法是「原来写着号，现在不写、用本机默认登录号」：写着号的那些，配置本身就不许标成可外借。
// 走真的服务和 HTTP 接口层。
import { parseJson } from "@orca-board/contract";
import { afterEach, expect, it } from "vitest";
import { z } from "zod";
import { account } from "./work-group-account-test-fixture.ts";
import { bindingToml, closeMemorySpawns, startMemorySpawn, type MemorySpawn } from "./work-group-memory-spawn-test-fixture.ts";

afterEach(closeMemorySpawns);

const EMPTY = [0, null] as const;
const LIAISON_ON_AGY = '[roles.liaison]\nai_program = "agy"\nmodel = "gemini-4-neon-high"\n';

/** 工人自己的号只有 agy-pool，另外允许借快清零的外借号（agy-next）；`liaison` 是对接那一段。 */
function tables(liaison: string): string {
  return [
    liaison,
    '[roles.worker]\naccount_alias = ["agy-pool"]\nmax_concurrent_per_project = 3\nallow_borrow_expiring = true\n',
    bindingToml("m1", "agy-pool", "agy_swap", "1"), bindingToml("m1", "agy-next", "agy_swap", "2", "lendable = true"),
    bindingToml("m1", "agy-before", "agy_swap", "3"),
  ].join("\n");
}

/** agy-next 是本机默认登录号，快清零、用得少，不拦着的话一定借它。 */
const ACCOUNTS = [
  account("1", EMPTY, { fiveHour: EMPTY }), account("2", [20, 4], { fiveHour: [10, 2], active: true }), account("3", [50, 100]),
];

async function pickedForWorker(env: MemorySpawn, groupId: string, name: string): Promise<string> {
  const res = await env.spawn(groupId, { role: "worker", name });
  expect(res.status, res.text).toBe(200);
  return parseJson(res.text, z.looseObject({ accountSelection: z.looseObject({ selectedAlias: z.string() }) })).accountSelection.selectedAlias;
}

it("1555 留言：起组以后给对接换了号、对接又没在跑，老组起手下借不走对接现在的号", async () => {
  const old = await startMemorySpawn({ toml: tables(`${LIAISON_ON_AGY}account_alias = "agy-before"\n`), accounts: ACCOUNTS });
  const groupA = await old.startGroup();
  await old.close();
  const env = await startMemorySpawn({ toml: tables(LIAISON_ON_AGY), accounts: ACCOUNTS, restart: old });
  expect(await pickedForWorker(env, await env.startGroup(), "wk-b"), "对照：新起的组借不走它").toBe("agy-pool");
  expect(await pickedForWorker(env, groupA, "wk-a"), "老组也不该借到对接现在的号").toBe("agy-pool");
});
