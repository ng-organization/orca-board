// 验收（#1547 标准 7 的原因、标准 6 的作废规则）：全在内存里，不起真 git。
// 这里只看「没查成」的机器，所以每条命令都答同一个结果就够，不用管扫描跑了哪些命令。
import { describe, expect, it } from "vitest";
import { fakeHcExecResult, type FakeHcExecOutput } from "../adapters/herdr-exec-test-fixture.ts";
import { HerdrRpcError } from "../adapters/herdr-rpc-protocol.ts";
import type { HerdrMachineState } from "../adapters/herdr-types.ts";
import { machineCtx, resultOf, type MachineEntry } from "./work-group-changed-files-test-fixture.ts";
import { keepIgnoredAfterClaim, scanChangedFiles, type IgnoredChange, type MachineChangedFiles } from "./work-group-changed-files.ts";

const PRINTED = "printed-by-the-command";
interface Trouble { readonly reply: FakeHcExecOutput | Error; readonly state?: HerdrMachineState | "missing" }

const NOISE = { stdout: `${PRINTED}\n`, stderr: `fatal: ${PRINTED}\n` };
const OFFLINE: Trouble = { reply: new HerdrRpcError(-32000, "machine is offline", { kind: "machine_offline" }) };
const TIMED_OUT: Trouble = { reply: { ...NOISE, code: null, timedOut: true } };
const FAILED: Trouble = { reply: { ...NOISE, code: 128 } };
const TRUNCATED: Trouble = { reply: { ...NOISE, truncated: true } };
// 查原因的两条不给标准输出：不查退出码、不查截断的实现会当成「什么都没有」照常报 known。给了假输出，它反而可能在别处碰巧报错蒙混过去。
const FAILED_SILENT: Trouble = { reply: { stderr: NOISE.stderr, code: 128 } };
const TRUNCATED_SILENT: Trouble = { reply: { stderr: NOISE.stderr, truncated: true } };

/** 第几台遇上第几种情形，从 m2 起编号。 */
function scanTroubled(troubles: readonly Trouble[], viewFails = false): Promise<readonly MachineChangedFiles[]> {
  const machines = troubles.map((trouble, at) => ({ ...trouble, machineCode: `m${String(at + 2)}`, name: `box-${String(at + 2)}` }));
  const entries = machines.flatMap(({ machineCode, name, state = "connected" }): readonly MachineEntry[] => state === "missing" ? [] : [{ machineCode, name, state }]);
  const execOnMachine = ({ machineName }: { readonly machineName: string }) => {
    const reply = machines.find(({ name }) => name === machineName)?.reply ?? new Error(`no machine is called ${machineName}`);
    return reply instanceof Error ? Promise.reject(reply) : Promise.resolve(fakeHcExecResult(reply));
  };
  return scanChangedFiles({ client: { execOnMachine } }, {
    repos: machines.map(({ machineCode }) => ({ machineCode, repoPath: "/srv/repo" })), registered: [], ignored: [],
    readLiveView: () => viewFails ? Promise.reject(new Error("connection lost")) : Promise.resolve({ terminals: [], machineCtx: machineCtx(entries) }),
  });
}

describe("没查成的机器写明原因", () => {
  it.each<{ readonly when: string; readonly trouble: Trouble; readonly reason: string }>([
    { when: "机器断着", trouble: { ...FAILED, state: "unreachable" }, reason: "offline" },
    { when: "没有这台机器的记录", trouble: { ...FAILED, state: "missing" }, reason: "offline" },
    { when: "跑命令时才发现机器断了", trouble: OFFLINE, reason: "offline" },
    { when: "命令超时", trouble: TIMED_OUT, reason: "timed_out" },
    { when: "退出码不是 0", trouble: FAILED_SILENT, reason: "command_failed" },
    { when: "输出被截断", trouble: TRUNCATED_SILENT, reason: "command_failed" },
  ])("$when", async ({ trouble, reason }) => {
    expect(resultOf(await scanTroubled([trouble]), "m2")).toMatchObject({ state: "unknown", reason });
  });

  it("终端名单取不到：不当成没人、也不当成没改", async () => {
    expect(resultOf(await scanTroubled([FAILED], true), "m2")).toMatchObject({ state: "unknown", reason: "command_failed" });
  });

  it("几台各出各的问题：各报各的", async () => {
    const results = await scanTroubled([TIMED_OUT, OFFLINE, FAILED]);
    expect(results.map((result) => [result.machineCode, result.state === "unknown" ? result.reason : result.state]).toSorted()).toEqual([
      ["m2", "timed_out"], ["m3", "offline"], ["m4", "command_failed"],
    ]);
  });

  it.each([{ when: "超时", trouble: TIMED_OUT }, { when: "退出码不是 0", trouble: FAILED }, { when: "截断", trouble: TRUNCATED }])("$when：detail 有话说，但不带命令打印的内容", async ({ trouble }) => {
    const result = resultOf(await scanTroubled([trouble]), "m2");
    expect(result).toMatchObject({ detail: expect.stringMatching(/\S/u) });
    expect(JSON.stringify(result)).not.toContain(PRINTED);
  });
});

describe("这张单重新占上文件时，哪些「不算」还留着", () => {
  const ignored = (reason: IgnoredChange["reason"], issueNumber: number | null, path: string): IgnoredChange =>
    ({ machineCode: "m1", worktreePath: "/srv/wt/one", path, fingerprint: "f", reason, issueNumber });
  const MERGED = [ignored("merged", 7, "src/a.ts"), ignored("merged", 7, "src/b.ts")];
  const CLOSED = [ignored("closed", 7, "src/a.ts"), ignored("closed", 7, "docs/c.md")];
  const MANUAL = [ignored("manual", 7, "src/a.ts"), ignored("manual", null, "src/a.ts")];
  const OTHERS = [ignored("merged", 8, "src/a.ts"), ignored("closed", 8, "src/a.ts"), ignored("closed", null, "src/a.ts")];
  const claim = (list: readonly IgnoredChange[], covers: (path: string) => boolean): readonly IgnoredChange[] =>
    keepIgnoredAfterClaim(list, { issueNumber: 7, covers });
  const onlyA = (path: string): boolean => path === "src/a.ts";

  it("合入记的：只作废占到的那个文件", () => {
    expect(claim(MERGED, onlyA)).toEqual([MERGED[1]]);
  });

  it("合入记的：占的是文件夹，里面的都作废", () => {
    expect(claim(MERGED, (path) => path.startsWith("src/"))).toEqual([]);
  });

  it("关掉记的：一占上就全部作废，不看占了哪些", () => {
    expect(claim(CLOSED, () => false)).toEqual([]);
  });

  it("手工标的不受影响", () => {
    expect(claim(MANUAL, () => true)).toEqual(MANUAL);
  });

  it("别的单记的都不动", () => {
    expect(claim(OTHERS, () => true)).toEqual(OTHERS);
  });

  it("混在一起：留下的次序不变，传进来的那份不改", () => {
    const all = [...MERGED, ...OTHERS, ...CLOSED, ...MANUAL];
    const copy = structuredClone(all);
    expect(claim(all, onlyA)).toEqual([MERGED[1], ...OTHERS, ...MANUAL]);
    expect(all).toEqual(copy);
  });
});
