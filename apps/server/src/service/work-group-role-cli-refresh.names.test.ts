// #1648：原因里给页面的 AI 名字要认得出是哪一个。什么原因码见 work-group-role-cli-refresh.reason.test.ts。
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { Bench, GROUP, LEAD_DIR, START, denied } from "../testing/work-group-role-cli-refresh-bench-test-fixture.ts";

let bench: Bench;

beforeEach(() => {
  vi.useFakeTimers({ now: START });
  bench = new Bench();
  bench.answer = denied;
});

afterEach(() => {
  bench.service.close();
  vi.useRealTimers();
});

/** 起几个换不成的负责人，名字依次是 `names`（null 是没起名字），返回给页面的名字。 */
async function shownNames(...names: readonly (string | null)[]): Promise<readonly string[]> {
  for (const [index, name] of names.entries()) {
    const id = `t${String(index + 1)}`;
    bench.credentials.add(`m1:${id}`);
    await bench.role(id, { group: GROUP, "orca.role": "lead", ...(name === null ? {} : { "orca.name": name }) }, ["agy", "--add-dir", LEAD_DIR]);
  }
  await bench.begin();
  return reasonNames();
}

function reasonNames(): readonly string[] {
  const [item, ...others] = bench.errors.listRecentErrors().items;
  expect(others).toEqual([]);
  return [...(item?.reason?.names ?? [])].sort();
}

it("重名的带上编号，不重名的不带", async () => {
  expect(await shownNames("前端工人", "前端工人", "审查")).toEqual(["前端工人 m1:t1", "前端工人 m1:t2", "审查"]);
});

it("重名又超长：名字截到 40 个字符，编号完整", async () => {
  const long = "frontend-refactor-recent-errors-worker-101";
  const cut = long.slice(0, 40);
  expect(await shownNames(long, long)).toEqual([`${cut} m1:t1`, `${cut} m1:t2`]);
});

it("前 40 个字符相同、后面不同：截完重名，一样带编号", async () => {
  const head = "a".repeat(40);
  expect(await shownNames(`${head}-one`, `${head}-two`)).toEqual([`${head} m1:t1`, `${head} m1:t2`]);
});

it("没起名字或名字全是空格：只给编号，不拿角色名顶替", async () => {
  expect(await shownNames(null, "   ")).toEqual(["m1:t1", "m1:t2"]);
});

it("设备离线、只能照花名册列：给编号，不拿角色名顶替", async () => {
  await bench.remoteWorker();
  const { terminals } = await bench.core.client.listTerminals(true);
  terminals.splice(0);
  await bench.core.setRemoteState("unreachable");
  await bench.begin();
  expect(reasonNames()).toEqual(["m2:t5"]);
});
