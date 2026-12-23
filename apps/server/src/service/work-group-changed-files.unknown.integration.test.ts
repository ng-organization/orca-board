// 验收（#1547 标准 7，真 git 这一半）：一台没查成，整台「查不到」、不给半份；别的机器照常。原因分得对不对在内存单测里。
import { rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { fakeHcExecResult, type FakeHcExecOutput } from "../adapters/herdr-exec-test-fixture.ts";
import { ChangedFilesLab, KnownMachine, resultOf } from "./work-group-changed-files-test-fixture.ts";

let lab: ChangedFilesLab;
let repo: string;
let dir: string;

beforeEach(() => {
  lab = new ChangedFilesLab({ "a.ts": "a\n" });
  repo = lab.addMachine("m1");
  dir = lab.addWorktree("work", { branch: "feat/1-work" });
  lab.write(dir, { "mine.ts": "x\n" });
});
afterEach(() => { lab.dispose(); });

describe("另一台没查成，这台照常", () => {
  beforeEach(() => {
    lab.addMachine("m2");
    lab.write(lab.addWorktree("remote", { branch: "feat/2-remote" }, "m2"), { "theirs.ts": "x\n" });
  });

  const scanBoth = async () => {
    const results = await lab.scan();
    return { m1: new KnownMachine(results).paths(dir), m2: resultOf(results, "m2").state };
  };
  const ONLY_M2_UNKNOWN = { m1: ["mine.ts"], m2: "unknown" };

  it("连不上", async () => {
    lab.machineStates.set("m2", "unreachable");
    expect(await scanBoth()).toEqual(ONLY_M2_UNKNOWN);
  });

  it("跑到一半断了", async () => {
    lab.faults.set("m2", () => Promise.reject(new Error("connection lost")));
    expect(await scanBoth()).toEqual(ONLY_M2_UNKNOWN);
  });

  it.each<{ readonly when: string; readonly output: FakeHcExecOutput }>([
    { when: "超时", output: { code: null, timedOut: true } },
    { when: "退出码不是 0", output: { code: 128, stderr: "fatal\n" } },
  ])("$when", async ({ output }) => {
    lab.faults.set("m2", () => Promise.resolve(fakeHcExecResult(output)));
    expect(await scanBoth()).toEqual(ONLY_M2_UNKNOWN);
  });

  it("输出被截断", async () => {
    lab.faults.set("m2", async (run) => ({ ...(await run()), truncated: true }));
    expect(await scanBoth()).toEqual(ONLY_M2_UNKNOWN);
  });
});

describe("只有一处没查成，也是整台查不到", () => {
  beforeEach(() => {
    lab.write(lab.addWorktree("second", { branch: "feat/3-second" }), { "late.ts": "x\n" });
  });

  it("一个目录坏了，git 在里面跑不起来", async () => {
    writeFileSync(join(lab.worktreePath("second"), ".git"), "broken\n");
    expect(resultOf(await lab.scan(), "m1")).toMatchObject({ state: "unknown", reason: "command_failed" });
  });

  it("只有列出 late.ts 的那条命令被截断", async () => {
    lab.faults.set("m1", async (run) => {
      const res = await run();
      return res.stdout.includes("late.ts") ? { ...res, truncated: true } : res;
    });
    expect(resultOf(await lab.scan(), "m1")).toMatchObject({ state: "unknown", reason: "command_failed" });
  });

  it("主干取不到", async () => {
    lab.git(repo, "remote", "set-url", "origin", join(lab.root, "gone"));
    expect(resultOf(await lab.scan(), "m1")).toMatchObject({ state: "unknown", reason: "command_failed" });
  });

  it("有认不出是哪张单的目录，而终端名单取不到", async () => {
    lab.write(lab.addWorktree("spike", { branch: "spike" }), { "spike.ts": "x\n" });
    lab.liveViewFails = true;
    expect(resultOf(await lab.scan(), "m1")).toMatchObject({ state: "unknown", reason: "command_failed" });
  });
});

it("目录已经被删掉、git 还登记着的：跳过，不算查不到", async () => {
  rmSync(lab.addWorktree("removed", { branch: "feat/4-removed" }), { recursive: true });
  expect(new KnownMachine(await lab.scan()).worktrees.map(({ worktreePath }) => worktreePath)).toEqual([dir]);
});
