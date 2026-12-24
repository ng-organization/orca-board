// 角色目录删不掉（`rm` 失败、超时、抛错）时：登记进 pendingCleanupDirs 留给下次清，再起一次照起。真后台 + 假设备。
import { parseJson, workGroupRosterDocName, WorkGroupDocGroupIdSchema, WorkGroupRosterDocSchema } from "@orca-board/contract";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { z } from "zod";
import { fakeHcExecResult } from "../adapters/herdr-exec-test-fixture.ts";
import type { HerdrExecResult, RemoteExecParams } from "../adapters/herdr-types.ts";
import { bootSandboxWorld, launched, spawnRole, type SandboxWorld } from "../testing/work-group-command-sandbox-test-fixture.ts";
import { ORIGIN_URL } from "../testing/work-group-devices-test-fixture.ts";
import { runCleanups } from "../testing/work-group-server-test-fixture.ts";

let world: SandboxWorld;
/** 这一项里每次 `rm` 角色目录、产出目录怎么坏；`stuck` 是被试着删过的那些。 */
let how: "fail" | "timeout" | "throw" | null = null;
const stuck: string[] = [];
let restore: (() => void) | undefined;

beforeAll(async () => {
  world = await bootSandboxWorld(true);
  const { client } = world.h.spawn;
  const real = client.execOnMachine.bind(client);
  client.execOnMachine = (params: RemoteExecParams): Promise<HerdrExecResult> => {
    const path = params.argv.at(-1) ?? "";
    if (how === null || params.argv[0] !== "rm" || !/orca-(?:role|out)\./u.test(path)) return real(params);
    stuck.push(path);
    if (how === "throw") return Promise.reject(new Error("link lost"));
    return Promise.resolve(fakeHcExecResult(how === "fail" ? { code: 1 } : { code: null, timed_out: true }));
  };
  restore = () => { client.execOnMachine = real; };
});

afterEach(() => {
  how = null;
  stuck.length = 0;
  world.exits.length = 0;
  Object.assign(world.broken, { send: false, settingsWrite: false, outputDir: false });
});

afterAll(async () => {
  restore?.();
  await runCleanups();
});

const pending = () => {
  const name = workGroupRosterDocName(WorkGroupDocGroupIdSchema.parse(world.groupId));
  return WorkGroupRosterDocSchema.parse(world.h.core.readDoc(name).value).pendingCleanupDirs;
};

describe("再起一次时第一次的目录没删掉", () => {
  it.each(["fail", "timeout", "throw"] as const)("rm %s：第一次的目录记下来，第二次照起", async (mode) => {
    how = mode;
    world.exits.push("before_task");
    const { res, runs } = await spawnRole(world);
    expect(res.status, res.text).toBe(200);
    expect(runs).toHaveLength(2);
    const [first] = runs.map((run) => launched(world, run));
    expect(pending().map((item) => item.dirPath)).toContain(first?.roleDir);
    expect(pending().find((item) => item.dirPath === first?.roleDir)).toMatchObject({ issueNumber: 1505 });
    // 两个目录都试过：第一个删不掉，第二个也不能跳过。
    expect(stuck).toEqual(expect.arrayContaining([first?.roleDir, first?.outputDir]));
  });

  it("删掉了的不记", async () => {
    world.exits.push("before_task");
    const { runs } = await spawnRole(world);
    const [first] = runs.map((run) => launched(world, run));
    expect(pending().map((item) => item.dirPath)).not.toContain(first?.roleDir);
  });
});

describe("起到一半失败的撤回也不把没删掉的当删掉", () => {
  const madeDirs = () => world.argvs().filter((argv) => argv[0] === "chmod" && argv[1] === "0700").map((argv) => argv[2] ?? "")
    .filter((path) => /^\/tmp\/orca-role\.[^/]+$/u.test(path));

  it("文件铺到一半失败（还没进花名册）：记下来", async () => {
    how = "fail";
    world.broken.settingsWrite = true;
    const { res } = await spawnRole(world);
    expect(res.status).not.toBe(200);
    expect(pending().map((item) => item.dirPath)).toContain(madeDirs().at(-1));
  });

  it("终端起不起来（还没进花名册）：记下来", async () => {
    how = "fail";
    const { dispatch } = world.h.spawn;
    const run = dispatch.runTerminal.bind(dispatch);
    dispatch.runTerminal = () => Promise.reject(new Error("no terminal"));
    try {
      expect((await spawnRole(world)).res.status).not.toBe(200);
    } finally {
      dispatch.runTerminal = run;
    }
    expect(pending().map((item) => item.dirPath)).toContain(madeDirs().at(-1));
  });

  it("发任务失败（花名册已记过）：登记留着", async () => {
    how = "fail";
    world.broken.send = true;
    const { res, runs } = await spawnRole(world);
    expect(res.status).not.toBe(200);
    const [first] = runs.map((one) => launched(world, one));
    expect(pending().map((item) => item.dirPath)).toContain(first?.roleDir);
  });
});

describe("返回里的提示过长要截住", () => {
  it("工作目录很长时，返回照样过得了校验、手工起的写法还是完整的", async () => {
    world.exits.push("before_task");
    const worktreePath = `/srv/${"deep-directory/".repeat(66)}tree`;
    const { res } = await spawnRole(world, {
      worktree: { originUrl: ORIGIN_URL, repoPath: "/srv/repos/app", worktreePath, branch: "feat/long", baseRef: "origin/main" },
    });
    expect(res.status, res.text).toBe(200);
    const { commandSandbox } = parseJson(res.text, z.looseObject({ commandSandbox: z.looseObject({ nextStep: z.string() }) }));
    expect(commandSandbox.nextStep.length).toBeLessThanOrEqual(1000);
    expect(commandSandbox.nextStep).toContain(`--settings '{"sandbox":{"enabled":true,"failIfUnavailable":true}}'`);
  });
});
