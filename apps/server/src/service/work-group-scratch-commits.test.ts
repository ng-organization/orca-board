import { describe, expect, it } from "vitest";
import { fakeHcExecResult } from "../adapters/herdr-exec-test-fixture.ts";
import type { HerdrExecResult, RemoteExecParams } from "../adapters/herdr-types.ts";
import { checkScratchCommits, describeScratchRefusal } from "./work-group-scratch-commits.ts";

const SCRATCH = "/srv/scratch";
const SHA = "a".repeat(40);

interface GitDir { readonly probe: HerdrExecResult; readonly unpushed?: string; readonly cherry?: string }
const clone = (unpushed = ""): GitDir => ({ probe: fakeHcExecResult({ stdout: "\n.git\n" }), unpushed });
const linked = (unpushed = ""): GitDir => ({ probe: fakeHcExecResult({ stdout: "\n/srv/repo/.git/worktrees/one\n" }), unpushed });

function fakeScratch(dirs: Readonly<Record<string, GitDir>>, found: Partial<Record<"test" | "find" | "realpath", HerdrExecResult>> = {}) {
  const calls: string[] = [];
  const execOnMachine = ({ argv }: RemoteExecParams): Promise<HerdrExecResult> => {
    calls.push(argv.join(" "));
    if (argv[0] === "test") return Promise.resolve(found.test ?? fakeHcExecResult());
    if (argv[0] === "realpath") return Promise.resolve(found.realpath ?? fakeHcExecResult({ stdout: `${argv[1] ?? ""}\n` }));
    if (argv[0] === "find") return Promise.resolve(found.find ?? fakeHcExecResult({ stdout: Object.keys(dirs).map((dir) => `${dir}/.git\n`).join("") }));
    const dir = dirs[argv[2] ?? ""];
    if (dir === undefined) return Promise.resolve(fakeHcExecResult({ code: 128 }));
    if (argv[3] === "rev-parse") return Promise.resolve(dir.probe);
    return Promise.resolve(fakeHcExecResult({ stdout: argv[3] === "rev-list" ? dir.unpushed ?? "" : dir.cherry ?? "" }));
  };
  return { calls, check: () => checkScratchCommits({ client: { execOnMachine } }, "m1", SCRATCH) };
}

describe("checkScratchCommits", () => {
  it("目录已经没了、里面没有 git 目录、提交都推了 → 可以删", async () => {
    expect(await fakeScratch({}, { test: fakeHcExecResult({ code: 1 }) }).check()).toEqual({ ok: true });
    expect(await fakeScratch({}).check()).toEqual({ ok: true });
    expect(await fakeScratch({ [`${SCRATCH}/app`]: clone(), [`${SCRATCH}/tree`]: linked() }).check()).toEqual({ ok: true });
  });

  it("独立克隆看全部本地引用，登记在别处的工作目录只看它的 HEAD", async () => {
    const { calls, check } = fakeScratch({ [`${SCRATCH}/app`]: clone(), [`${SCRATCH}/tree`]: linked() });
    await check();
    expect(calls).toContain(`git -C ${SCRATCH}/app rev-list --parents --exclude=refs/tags/* --exclude=refs/stash --all --not --remotes --`);
    expect(calls).toContain(`git -C ${SCRATCH}/tree rev-list --parents HEAD --not --remotes --`);
  });

  it("每个没过的 git 目录都列出来；有一个确定没推就算没推", async () => {
    const refusal = await fakeScratch({ [`${SCRATCH}/broken`]: { probe: fakeHcExecResult({ code: 128, stderr: "fatal" }) }, [`${SCRATCH}/app`]: clone(`${SHA}\n`) }).check();
    expect(refusal).toMatchObject({ ok: false, kind: "unpushed", findings: [{ gitDir: `${SCRATCH}/broken`, commits: [] }, { gitDir: `${SCRATCH}/app`, commits: [SHA] }] });
    expect(refusal.ok ? "" : describeScratchRefusal(refusal)).toContain(`${SCRATCH}/app: never pushed ${SHA.slice(0, 12)}`);
  });

  it("里面的 .git 坏了、git 往上找到外层仓库来答 → 查不出来，不当成没有", async () => {
    const outer = fakeHcExecResult({ stdout: "scratch/app/\n/srv/.git\n" });
    expect(await fakeScratch({ [`${SCRATCH}/app`]: { probe: outer } }).check()).toMatchObject({ ok: false, kind: "unknown" });
  });

  it("登记的路径是符号链接 → 到真实路径里找", async () => {
    const { calls, check } = fakeScratch({ "/data/real/app": clone(`${SHA}\n`) }, { realpath: fakeHcExecResult({ stdout: "/data/real\n" }) });
    expect(await check()).toMatchObject({ ok: false, kind: "unpushed", findings: [{ gitDir: "/data/real/app" }] });
    expect(calls.filter((call) => call.startsWith("find "))).toEqual([expect.stringMatching(/^find \/data\/real /u)]);
  });

  it.each([
    { when: "目录在不在问不出来", found: { test: fakeHcExecResult({ code: null, timedOut: true }) } },
    { when: "真实路径解不出来", found: { realpath: fakeHcExecResult({ code: 137 }) } },
    { when: "刚还在、解真实路径时没了", found: { realpath: fakeHcExecResult({ code: 1 }) } },
    { when: "find 报错", found: { find: fakeHcExecResult({ code: 1, stderr: "Permission denied" }) } },
    { when: "find 的输出被截断", found: { find: { ...fakeHcExecResult(), truncated: true } } },
  ])("$when → 查不出来", async ({ found }) => {
    expect(await fakeScratch({}, found).check()).toMatchObject({ ok: false, kind: "unknown", findings: [{ gitDir: SCRATCH }] });
  });
});
