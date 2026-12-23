import { describe, expect, it } from "vitest";
import { fakeHcExecResult } from "../adapters/herdr-exec-test-fixture.ts";
import type { HerdrExecResult, RemoteExecParams } from "../adapters/herdr-types.ts";
import type { ServerLogger } from "../adapters/logger.ts";
import { homeDesktopRegistryPath, pruneDesktopRegistry, resolveDesktopRegistryWorktrees, type DesktopRegistryDeps } from "./work-group-desktop-registry.ts";

const ODD_PATH = `/srv/it's "odd" $(x)/wt`;

function setUp(reply: (params: RemoteExecParams) => HerdrExecResult = () => fakeHcExecResult(), registryPath: DesktopRegistryDeps["registryPath"] = (machine) => `/reg/${machine}/workers.json`) {
  const calls: RemoteExecParams[] = [];
  const warns: unknown[] = [];
  const quiet = (): void => undefined;
  const logger: ServerLogger = {
    debug: quiet, info: quiet, error: quiet, operation: quiet, usage: quiet, registerRemoteMachines: quiet, getDroppedCount: () => 0,
    warn: (event, fields) => { warns.push({ event, ...fields }); },
  };
  const client = {
    execOnMachine: (params: RemoteExecParams): Promise<HerdrExecResult> => {
      calls.push(params);
      return Promise.resolve().then(() => reply(params));
    },
  };
  return { calls, warns, deps: { client, logger, registryPath } satisfies DesktopRegistryDeps };
}

/** argv：sh -c <外壳> sh <python 脚本> <注册表路径> <工作目录路径…> */
const registryAndPaths = (params: RemoteExecParams | undefined): readonly string[] => params?.argv.slice(5) ?? [];

describe("桌面工人注册表：发给各台机器的命令", () => {
  it("没给注册表路径时一条命令都不发", async () => {
    const { calls, deps } = setUp();
    const off = { ...deps, registryPath: undefined };
    const worktrees = [{ machine: "m1", worktreePath: "/w/a" }];
    expect(await resolveDesktopRegistryWorktrees(off, worktrees)).toEqual(worktrees);
    await pruneDesktopRegistry(off, worktrees);
    expect(calls).toEqual([]);
  });

  it("没有收掉的目录时一条命令都不发", async () => {
    const { calls, deps } = setUp();
    await pruneDesktopRegistry(deps, []);
    expect(calls).toEqual([]);
  });

  it("按机器各发一条，登记路径和真实路径都带上，引号和空格原样走参数", async () => {
    const { calls, warns, deps } = setUp();
    await pruneDesktopRegistry(deps, [
      { machine: "m1", worktreePath: ODD_PATH, realPath: "/real/wt" }, { machine: "box2", worktreePath: "/w/b", realPath: "/w/b" }, { machine: "m1", worktreePath: "/w/c" },
    ]);
    expect(calls.map((call) => [call.machineName, call.onLocalCore, ...registryAndPaths(call)])).toEqual([
      ["m1", true, "/reg/m1/workers.json", ODD_PATH, "/real/wt", "/w/c"],
      ["box2", undefined, "/reg/box2/workers.json", "/w/b"],
    ]);
    for (const call of calls) expect(call.argv.slice(0, 5).join("\n")).not.toContain("/w/");
    expect(warns).toEqual([]);
  });

  it("默认路径原样交给目标机器展开，不用后台自己的家目录", async () => {
    const { calls, deps } = setUp(undefined, homeDesktopRegistryPath);
    await pruneDesktopRegistry(deps, [{ machine: "box2", worktreePath: "/w/a" }]);
    expect(registryAndPaths(calls[0])).toEqual(["~/.agent-desktop/gemini-workers.json", "/w/a"]);
  });

  it("解析出的真实路径按机器对回各自的工作目录", async () => {
    const { deps } = setUp((params) => fakeHcExecResult({ stdout: `${JSON.stringify(registryAndPaths(params).slice(1).map((path) => `/real/${params.machineName}${path}`))}\n` }));
    const out = await resolveDesktopRegistryWorktrees(deps, [{ machine: "m1", worktreePath: "/a" }, { machine: "box2", worktreePath: "/a" }, { machine: "m1", worktreePath: "/b" }]);
    expect(out).toEqual([
      { machine: "m1", worktreePath: "/a", realPath: "/real/m1/a" }, { machine: "box2", worktreePath: "/a", realPath: "/real/box2/a" },
      { machine: "m1", worktreePath: "/b", realPath: "/real/m1/b" },
    ]);
  });

  it("机器上没有注册表（输出为空）时原样返回，不记 warn", async () => {
    const { warns, deps } = setUp();
    const worktrees = [{ machine: "m1", worktreePath: "/w/a" }];
    expect(await resolveDesktopRegistryWorktrees(deps, worktrees)).toEqual(worktrees);
    expect(warns).toEqual([]);
  });

});

describe("桌面工人注册表：失败不外抛", () => {
  it.each<readonly [string, () => HerdrExecResult]>([
    ["退出码非 0", () => fakeHcExecResult({ code: 1, stderr: "registry lock is busy\n" })],
    ["超时", () => fakeHcExecResult({ code: null, timedOut: true })],
    ["抛错", () => { throw new Error("unreachable"); }],
  ])("命令失败（%s）只记 warn、不抛错，另一台照常", async (kind, failure) => {
    const { calls, warns, deps } = setUp((params) => (params.machineName === "m1" ? failure() : fakeHcExecResult()));
    const worktrees = [{ machine: "m1", worktreePath: "/w/a" }, { machine: "box2", worktreePath: "/w/b" }];
    expect(await resolveDesktopRegistryWorktrees(deps, worktrees)).toEqual(worktrees);
    await pruneDesktopRegistry(deps, worktrees);
    expect(calls.map((call) => call.machineName), kind).toEqual(["m1", "box2", "m1", "box2"]);
    expect(warns).toEqual([expect.objectContaining({ machine: "m1" }), expect.objectContaining({ machine: "m1" })]);
  });

  it("解析真实路径的输出不认识时记 warn，按登记路径继续", async () => {
    const { warns, deps } = setUp(() => fakeHcExecResult({ stdout: "not json" }));
    const worktrees = [{ machine: "m1", worktreePath: "/w/a" }];
    expect(await resolveDesktopRegistryWorktrees(deps, worktrees)).toEqual(worktrees);
    expect(warns).toEqual([expect.objectContaining({ machine: "m1" })]);
  });
});
