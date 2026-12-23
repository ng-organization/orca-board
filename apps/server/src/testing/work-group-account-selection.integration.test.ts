// 起角色时挑号，走真的服务和 HTTP 接口层：并发分散、保留名额、跳过规则接上了、对接的号不被借走、邮箱和用量数字不外露。
// 排序和跳过规则的枚举在 packages/contract 的单测里。
import { parseJson } from "@orca-board/contract";
import { afterEach, expect, it } from "vitest";
import { z } from "zod";
import { fakeHcExecResult } from "../adapters/herdr-exec-test-fixture.ts";
import type { HerdrClientPort } from "../adapters/herdr-types.ts";
import { account } from "./work-group-account-test-fixture.ts";
import { bindingToml, closeMemorySpawns, startMemorySpawn, type MemorySpawn } from "./work-group-memory-spawn-test-fixture.ts";

afterEach(closeMemorySpawns);

const FAKE_EMAIL = "leak-guard-test@secret-corp.invalid";
const containing = (part: Readonly<Record<string, unknown>>): unknown => expect.objectContaining(part);
const EMPTY = [0, null] as const;

/** 写了并发上限 3，起成了才会占名额；不写的话「拒派后没占名额」永远成立。工人的候选号照名单顺序；绑定在 m1 上依次是第 1、2、3……号。`extra` 是 [roles.worker] 里追加的行。 */
function workerPool(aliases: readonly string[], extra = ""): string {
  const names = aliases.map((alias) => `"${alias}"`).join(", ");
  return [`[roles.worker]\naccount_alias = [${names}]\nmax_concurrent_per_project = 3\n${extra}`, ...aliases.map((alias, i) => bindingToml("m1", alias, "agy_swap", String(i + 1)))].join("\n");
}

// 去掉默认备选：这里看的是号都用不了就拒派，留着会自动换到下一条
const WORKER_ALONE = '[roles.worker.fallbacks.sonnet_agy]\nremove = true\n[roles.worker.fallbacks.sonnet_claude_code]\nremove = true\n';

const SelectionSchema = z.looseObject({ selectedAlias: z.string(), borrowedExpiring: z.boolean() });

async function spawnWorker(env: MemorySpawn, groupId: string, name: string) {
  const res = await env.spawn(groupId, { role: "worker", name });
  expect(res.status, res.text).toBe(200);
  return parseJson(res.text, z.looseObject({ accountSelection: SelectionSchema })).accountSelection;
}

async function spawnThree(env: MemorySpawn, groupId: string) {
  const picks = [];
  for (const name of ["wk-1", "wk-2", "wk-3"]) picks.push(await spawnWorker(env, groupId, name));
  return picks;
}

function gate() {
  let open: () => void = () => undefined;
  const opened = new Promise<void>((resolve) => { open = resolve; });
  return { opened, open: () => { open(); } };
}

it("连起三个工人分散到两个号上，返回、终端标签、花名册记的是同一个号", async () => {
  const env = await startMemorySpawn({
    toml: workerPool(["agy-high", "agy-empty"]), accounts: [account("1", [60, 100], { fiveHour: [20, 2] }), account("2", EMPTY, { fiveHour: EMPTY })],
  });
  const groupId = await env.startGroup();
  const picks = await spawnThree(env, groupId);
  const expected = ["agy-empty", "agy-high", "agy-empty"];
  expect(picks).toEqual(expected.map((selectedAlias) => containing({ selectedAlias, quotaDataStatus: "ok", borrowedExpiring: false })));
  expect(env.wiring.roleRuns().map((run) => run.params.labels?.["orca.account"])).toEqual(expected);
  expect(env.roster(groupId).members.map((member) => member.accountSelection?.selectedAlias)).toEqual(expected);
  expect((await env.leftovers()).slots, "起成的三个各占一个名额").toHaveLength(3);
});

it("用满的号和五小时快满的号都跳过，各记一次原因", async () => {
  const env = await startMemorySpawn({
    toml: workerPool(["agy-full", "agy-5h-high", "agy-ok"]),
    accounts: [account("1", [100, 40], { fiveHour: [10, 2] }), account("2", [10, 40], { fiveHour: [92, 2] }), account("3", [20, 40], { fiveHour: [10, 2] })],
  });
  expect(await spawnWorker(env, await env.startGroup(), "wk")).toMatchObject({ selectedAlias: "agy-ok", skippedByReason: { quota_exhausted: 1, five_hour_quota_high: 1 } });
});

it("一个能用的号都没有就拒派，把原因记进花名册", async () => {
  const env = await startMemorySpawn({ toml: `${workerPool(["agy-full"])}\n${WORKER_ALONE}`, accounts: [account("1", [100, 40], { fiveHour: [10, 2] })] });
  const groupId = await env.startGroup();
  const res = await env.spawn(groupId, { role: "worker", name: "wk" });
  expect.soft(res.status, res.text).toBe(400);
  expect.soft(env.roster(groupId).recentSelectionFailures).toEqual([
    containing({ role: "worker", code: "NO_ACCOUNT_AVAILABLE", accountSelection: containing({ selectedAlias: null, skippedByReason: { quota_exhausted: 1 } }) }),
  ]);
  expect.soft(await env.leftovers()).toEqual({ terminals: [], sideEffects: [], slots: [] });
});

it("快重置的外借号和池里的空号轮着用，不扎堆；在跑的对接终端占着的号不借", async () => {
  const env = await startMemorySpawn({
    toml: [
      workerPool(["agy-pool"], "allow_borrow_expiring = true\n"),
      bindingToml("m1", "agy-lend", "agy_swap", "2", "lendable = true"), bindingToml("m1", "agy-liaison-live", "agy_swap", "3", "lendable = true"),
    ].join("\n"),
    accounts: [account("1", EMPTY, { fiveHour: EMPTY }), account("2", [20, 4], { fiveHour: [10, 2] }), account("3", [10, 2], { fiveHour: [5, 2] })],
  });
  await env.core.addTerminal("m1:t-liaison", { "orca.role": "liaison", "orca.account": "agy-liaison-live" });
  const picks = await spawnThree(env, await env.startGroup());
  expect(picks.map((pick) => [pick.selectedAlias, pick.borrowedExpiring])).toEqual([["agy-lend", true], ["agy-pool", false], ["agy-lend", true]]);
});

it("绑定要求独立会话时，跳过本机的默认登录号", async () => {
  const env = await startMemorySpawn({
    toml: [
      '[roles.worker]\naccount_alias = ["agy-default", "agy-alt"]\n',
      bindingToml("m1", "agy-default", "agy_swap", "1", 'extra_args = ["--require-session"]'), bindingToml("m1", "agy-alt", "agy_swap", "2"),
    ].join("\n"),
    accounts: [account("1", EMPTY, { fiveHour: EMPTY, active: true }), account("2", [20, 50], { fiveHour: [10, 2] })],
  });
  expect(await spawnWorker(env, await env.startGroup(), "wk")).toMatchObject({ selectedAlias: "agy-alt", skippedByReason: { account_is_default_login: 1 } });
});

it("换号工具报错里带邮箱：坏号先核对到，换下一个号；返回值、花名册、服务端日志里都没有邮箱", async () => {
  const checked: string[] = [];
  const env = await startMemorySpawn({
    toml: workerPool(["agy-leak", "agy-good"]),
    // 坏号每小时该烧的更多，一定排在前面；反过来的话会漏邮箱的号根本不会被核对到，这条就成了空的
    accounts: [account("1", [10, 20]), account("2", [30, 80])],
    wrap: ({ client, dispatch }) => ({
      dispatch,
      client: {
        ...client,
        execOnMachine: (params) => {
          const [tool, , ref = ""] = params.argv;
          if (tool !== "agy-swap" || !params.argv.includes("models")) return client.execOnMachine(params);
          checked.push(ref);
          return ref === "1" ? Promise.resolve(fakeHcExecResult({ code: 1, stderr: `ERROR: auth rejected for ${FAKE_EMAIL}\n` })) : client.execOnMachine(params);
        },
      } satisfies HerdrClientPort,
    }),
  });
  const groupId = await env.startGroup();
  const res = await env.spawn(groupId, { role: "worker", name: "wk" });
  expect.soft(res.status, res.text).toBe(200);
  expect.soft(checked, "先核对坏号，再核对好号").toEqual(["1", "2"]);
  expect.soft(res.text).toContain('"selectedAlias":"agy-good"');
  const rejected = env.logs.filter((line) => line.includes("account_selection_candidate_rejected"));
  expect.soft(rejected.map((line) => parseJson(line, z.unknown()))).toEqual([
    { level: "info", event: "account_selection_candidate_rejected", fields: { accountAlias: "agy-leak", scope: "account", reason: "model_check_failed" } },
  ]);
  expect.soft(res.text).not.toContain(FAKE_EMAIL);
  expect.soft(JSON.stringify([...env.core.docs.values()])).not.toContain(FAKE_EMAIL);
  expect.soft(env.logs.join("\n")).not.toContain(FAKE_EMAIL);
});

it("AI 身份起角色、列组、查组，返回里都没有用量数字", async () => {
  const env = await startMemorySpawn({
    toml: workerPool(["agy-full", "agy-ok"]), accounts: [account("1", [100, 30], { fiveHour: [10, 2] }), account("2", [40, 50], { fiveHour: [25, 3] })],
  });
  const groupId = await env.startGroup();
  const token = env.roleToken("lead", groupId);
  const replies = [
    await env.send("POST", `/work-groups/${groupId}/spawn`, { role: "worker", name: "wk" }, token),
    await env.send("GET", "/work-groups", undefined, token), await env.send("GET", `/work-groups/${groupId}`, undefined, token),
  ];
  for (const reply of replies) {
    expect.soft(reply.status, reply.text).toBe(200);
    expect.soft(reply.text).toContain('"selectedAlias":"agy-ok"');
    expect.soft(reply.text).not.toMatch(/usedPct|resetsInHours|burnRateScore/u);
  }
});

const threeEmpty = ["1", "2", "3"].map((id) => account(id, EMPTY, { fiveHour: EMPTY }));

it("三个组同时挑：丙的新快照里有甲的终端，也不提前删甲的保留；乙拿着旧快照，照样把甲和丙算进去", async () => {
  const captured = gate();
  const release = gate();
  let holdNext = false;
  const env = await startMemorySpawn({
    toml: workerPool(["agy-1", "agy-2", "agy-3"]), accounts: threeEmpty,
    wrap: ({ client, dispatch }) => ({
      dispatch,
      client: {
        ...client,
        listTerminals: async (all) => {
          const snapshot = await client.listTerminals(all);
          if (holdNext) { holdNext = false; captured.open(); await release.opened; }
          return snapshot;
        },
      },
    }),
  });
  await env.core.addTerminal("m1:t2");
  await env.core.addTerminal("m1:t3");
  const [a, b, c] = [await env.startGroup(101, "m1:t1"), await env.startGroup(102, "m1:t2"), await env.startGroup(103, "m1:t3")];
  holdNext = true;
  const pendingB = spawnWorker(env, b, "wk-b");
  await captured.opened;
  env.advanceMs(500);
  const pickA = await spawnWorker(env, a, "wk-a");
  env.advanceMs(500);
  const pickC = await spawnWorker(env, c, "wk-c");
  env.advanceMs(500);
  release.open();
  expect([pickA, pickC, await pendingB].map((pick) => pick.selectedAlias)).toEqual(["agy-1", "agy-2", "agy-3"]);
});

it("两个组同时挑：甲的终端还没起来，乙靠甲的保留避开同一个号", async () => {
  const entered = gate();
  const finish = gate();
  let runs = 0;
  const env = await startMemorySpawn({
    toml: workerPool(["agy-1", "agy-2"]), accounts: threeEmpty.slice(0, 2),
    wrap: ({ client, dispatch }) => ({
      client,
      dispatch: {
        ...dispatch,
        runTerminal: async (params) => {
          runs += 1;
          if (runs === 1) { entered.open(); await finish.opened; }
          return dispatch.runTerminal(params);
        },
      },
    }),
  });
  await env.core.addTerminal("m1:t2");
  const [a, b] = [await env.startGroup(101, "m1:t1"), await env.startGroup(102, "m1:t2")];
  const pendingA = spawnWorker(env, a, "wk-a");
  await entered.opened;
  const pickB = await spawnWorker(env, b, "wk-b");
  finish.open();
  expect([(await pendingA).selectedAlias, pickB.selectedAlias]).toEqual(["agy-1", "agy-2"]);
});
