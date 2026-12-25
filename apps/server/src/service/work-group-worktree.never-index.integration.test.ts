// 验收测试：macOS 上建工作目录时，给工作目录的上一级写空的 .metadata_never_index；写失败只记一条 warn，不挡建目录。
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { HerdrFileWriteParams } from "../adapters/herdr-cross-machine-types.ts";
import { fakeHcExecResult } from "../adapters/herdr-exec-test-fixture.ts";
import type { HerdrExecResult, RemoteExecParams } from "../adapters/herdr-types.ts";
import { createNoopLogger } from "../adapters/logger.ts";
import { runLocalCommand, writeRealFile } from "../testing/work-groups-gc-sweep-test-fixture.ts";
import { createReapWorld } from "../testing/work-groups-reap-git-test-fixture.ts";
import { provisionWorkGroupWorktree } from "./work-group-worktree.ts";

const ORIGIN = "https://github.com/acme/widgets.git";
const MARKER = ".metadata_never_index";
const FILE_BINS = new Set(["git", "test", "[", "touch", "mkdir", "sh", "ls", "stat", "realpath", "cp", "tee"]);

const roots: string[] = [];
const realPlatform = Object.getOwnPropertyDescriptor(process, "platform");
afterEach(() => {
  if (realPlatform !== undefined) Object.defineProperty(process, "platform", realPlatform);
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function setHostPlatform(platform: "darwin" | "linux"): void {
  Object.defineProperty(process, "platform", { value: platform, configurable: true, enumerable: true, writable: false });
}

type MarkerFailureMode = "exit" | "timeout" | "throw";

interface Device {
  readonly machine: string;
  readonly uname: "Darwin" | "Linux";
  readonly markerFails?: MarkerFailureMode;
}

function checkMarkerFault(mode: MarkerFailureMode | undefined, text: string, attempts: string[]): HerdrExecResult | null {
  if (!text.includes(MARKER)) return null;
  attempts.push(text);
  if (mode === "throw") throw new Error("machine.exec transport closed");
  if (mode === "timeout") return fakeHcExecResult({ code: null, timedOut: true });
  if (mode === "exit") return fakeHcExecResult({ code: 1, stderr: "Operation not permitted\n" });
  return null;
}

function execOnDevice(
  params: RemoteExecParams,
  ctx: { readonly device: Device; readonly worldRoot: string; readonly shimDir: string; readonly attempts: string[] },
): Promise<HerdrExecResult> {
  const failed = checkMarkerFault(ctx.device.markerFails, params.argv.join(" "), ctx.attempts);
  if (failed !== null) return Promise.resolve(failed);
  const bin = basename(params.argv[0] ?? "");
  if (bin === "uname") return Promise.resolve(fakeHcExecResult({ stdout: `${ctx.device.uname}\n` }));
  if (bin === "git" && params.argv.includes("get-url")) return Promise.resolve(fakeHcExecResult({ stdout: `${ORIGIN}\n` }));
  const outside = params.argv.some((arg) => arg.startsWith("/") && !arg.startsWith(`${ctx.worldRoot}/`));
  if (!FILE_BINS.has(bin) || outside) return Promise.resolve(fakeHcExecResult());
  const pathEnv = `PATH=${ctx.shimDir}:${process.env["PATH"] ?? "/usr/bin:/bin"}`;
  return runLocalCommand(["env", pathEnv, ...params.argv], ctx.worldRoot, params.timeoutSeconds);
}

function setUp(device: Device) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "orca-never-index-")));
  roots.push(root);
  const shimDir = join(root, "bin");
  mkdirSync(shimDir, { recursive: true });
  writeFileSync(join(shimDir, "uname"), `#!/bin/sh\necho ${device.uname}\n`, { mode: 0o755 });
  const world = createReapWorld(root, []);
  const parentDir = join(world.root, "worktrees", "wg-1-a1b2c3");
  const tree = join(parentDir, "worker");
  const warn = vi.fn();
  const attempts: string[] = [];
  const noTerminal = () => Promise.reject(new Error("no temporary clone terminal in this test"));
  const deps = {
    client: {
      execOnMachine: (params: RemoteExecParams) => execOnDevice(params, { device, worldRoot: world.root, shimDir, attempts }),
      waitTerminal: noTerminal,
    },
    dispatch: {
      runTerminal: noTerminal, removeTerminal: noTerminal, killTerminal: noTerminal,
      writeFile: async (params: HerdrFileWriteParams) => {
        await Promise.resolve();
        if (checkMarkerFault(device.markerFails, params.path, attempts) !== null) throw new Error("Operation not permitted");
        return writeRealFile(params, world.root);
      },
    },
    logger: { ...createNoopLogger(), warn },
  };
  const provision = (name = "worker", branch = "feat/1-worker") => provisionWorkGroupWorktree(deps, {
    machine: device.machine, repoPath: world.repoPath, originUrl: ORIGIN,
    worktreePath: join(parentDir, name), branch,
    base: { kind: "new_branch", baseRef: "origin/main" },
  });
  return { parentDir, tree, marker: join(parentDir, MARKER), warn, attempts, provision };
}

describe("建工作目录时的防索引标记", () => {
  it.each([
    { label: "本机是 macOS", hub: "darwin", macDevice: { machine: "m1", uname: "Darwin" }, linuxDevice: { machine: "box2", uname: "Linux" } },
    { label: "远端是 macOS、主控机不是", hub: "linux", macDevice: { machine: "box2", uname: "Darwin" }, linuxDevice: { machine: "m1", uname: "Linux" } },
  ] as const)("$label：上一级目录有空的 .metadata_never_index，工作目录内没有，非 macOS 机器不写", async ({ hub, macDevice, linuxDevice }) => {
    setHostPlatform(hub);
    const mac = setUp(macDevice);
    const linux = setUp(linuxDevice);

    expect(await mac.provision()).toMatchObject({ ok: true, worktreePath: mac.tree });
    expect(await linux.provision()).toMatchObject({ ok: true, worktreePath: linux.tree });

    expect(existsSync(mac.marker), "工作目录的上一级应有防索引标记").toBe(true);
    const stat = lstatSync(mac.marker);
    expect({ isFile: stat.isFile(), size: stat.size }, "标记应是空普通文件").toEqual({ isFile: true, size: 0 });
    expect(existsSync(join(mac.tree, MARKER)), "不写进工作目录里").toBe(false);
    expect(mac.warn).not.toHaveBeenCalled();
    expect(existsSync(linux.marker), "非 macOS 机器不写标记").toBe(false);

    writeFileSync(mac.marker, "keep existing\n", "utf8");
    const secondTree = join(mac.parentDir, "reviewer");
    expect(await mac.provision("reviewer", "feat/1-reviewer")).toMatchObject({ ok: true, worktreePath: secondTree });
    expect(readFileSync(mac.marker, "utf8"), "已有标记内容保持不动").toBe("keep existing\n");
    expect(mac.warn).not.toHaveBeenCalled();
  });

  it.each<MarkerFailureMode>(["exit", "timeout", "throw"])("写标记失败（%s）只记一条 warn，工作目录照常建好", async (markerFails) => {
    setHostPlatform("darwin");
    const { tree, marker, warn, attempts, provision } = setUp({ machine: "m1", uname: "Darwin", markerFails });

    expect(await provision()).toMatchObject({ ok: true, worktreePath: tree });

    expect(attempts.length, "应试过写防索引标记").toBeGreaterThan(0);
    expect(existsSync(marker)).toBe(false);
    expect(existsSync(join(tree, ".git")), "工作目录应照常建好").toBe(true);
    expect(warn, "写失败只记一条 warn").toHaveBeenCalledTimes(1);
  });
});
