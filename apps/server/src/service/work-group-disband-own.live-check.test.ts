// 解散收目录之前现查活终端：没查成（机器刚离线、解不出真实路径、名单取不到）一律不删 (#1957)。
import { describe, expect, it } from "vitest";
import { fakeHcExecResult } from "../adapters/herdr-exec-test-fixture.ts";
import type { HerdrClientPort } from "../adapters/herdr-types.ts";
import { createNoopLogger } from "../adapters/logger.ts";
import { FakeWorkGroupCore, REMOTE, REMOTE_ID } from "../testing/work-group-core-test-fixture.ts";
import { cleanupRegisteredWorktrees } from "./work-group-disband-own.ts";

const SHA = "a".repeat(40);
const TREE = { repoPath: "/srv/repo-live", worktreePath: "/srv/wt/one", branch: "review/1-1" };
/** 解散开始时记下的机器状态：还在线。 */
const CACHED = {
  machineCode: "m2", hcMachineName: REMOTE, hcMachineId: REMOTE_ID, hcSession: "", host: "box2.invalid", target: "ssh", state: "connected",
} as const;

/** 没有 PR、内容全在主干、干净的目录；另有一个终端在别的目录里活着。返回处理结果和发出去的删除命令。 */
async function disbandTree(machineCode: "m1" | "m2", wrap: (client: HerdrClientPort) => Partial<HerdrClientPort>) {
  const core = new FakeWorkGroupCore("/srv/elsewhere");
  await core.addTerminal(`${machineCode}:t8`, {}, "/srv/elsewhere");
  const removals: string[] = [];
  const answers: Readonly<Record<string, string>> = {
    gh: "[]", "symbolic-ref": `refs/heads/${TREE.branch}\n`, "rev-parse": `${SHA}\n`, "rev-list": `${SHA}\n`, cherry: `- ${SHA}\n`,
  };
  const execOnMachine: HerdrClientPort["execOnMachine"] = ({ argv }) => {
    const verb = argv[0] === "git" ? argv[3] ?? "" : argv[0] ?? "";
    if (verb === "worktree") removals.push(argv.slice(3).join(" "));
    // 分支推没推：`rev-list` 带 `--not` 时问的是这个，回空就是都推了。
    if (verb === "rev-list" && argv.includes("--not")) return Promise.resolve(fakeHcExecResult());
    return Promise.resolve(fakeHcExecResult({ stdout: verb === "realpath" ? `${argv[1] ?? ""}\n` : answers[verb] ?? "" }));
  };
  const base = { ...core.client, execOnMachine };
  const known = { byCode: new Map([["m2", CACHED]]), byName: new Map([[REMOTE, CACHED]]) };
  const result = cleanupRegisteredWorktrees({
    herdrClient: { ...base, ...wrap(base) }, logger: createNoopLogger(),
    boardService: { listMachineStates: () => [CACHED] }, store: { ensureMachineCode: () => "m2" }, nowIso: "2026-12-25T00:00:00.000Z",
  }, "wg-1-abc123", [{ ...TREE, machineCode }], known, false);
  return { result, removals };
}

const offline = (client: HerdrClientPort): Partial<HerdrClientPort> => ({
  listTerminals: async (all) => ({ ...await client.listTerminals(all), machines: [] }),
});
const realpathTimesOut = (client: HerdrClientPort): Partial<HerdrClientPort> => ({
  execOnMachine: (params) => params.argv[0] === "realpath"
    ? Promise.resolve(fakeHcExecResult({ code: null, timedOut: true }))
    : client.execOnMachine(params),
});

describe("解散收目录之前现查活终端 (#1957)", () => {
  it.each(["m1", "m2"] as const)("%s 上查得成、里面没有活终端 → 收掉", async (machineCode) => {
    const { result, removals } = await disbandTree(machineCode, () => ({}));
    expect(await result).toMatchObject([{ status: "removed" }]);
    expect(removals).toEqual(["worktree remove -- /srv/wt/one"]);
  });

  it.each([
    { when: "机器不在现取的名单里，只有旧记录说它在线", machineCode: "m2", wrap: offline },
    { when: "解不出真实路径", machineCode: "m1", wrap: realpathTimesOut },
  ] as const)("$when → 不删，说明是没查成", async ({ machineCode, wrap }) => {
    const { result, removals } = await disbandTree(machineCode, wrap);
    const [outcome] = await result;
    expect(outcome?.status).toBe("check_failed_preserved");
    expect(outcome?.detail).toContain("could not be checked");
    expect(removals).toEqual([]);
  });

  it("终端名单取不到 → 抛错停下，不删，解散可以重来", async () => {
    const { result, removals } = await disbandTree("m1", () => ({ listTerminals: () => Promise.reject(new Error("hc is down")) }));
    await expect(result).rejects.toThrow("hc is down");
    expect(removals).toEqual([]);
  });
});
