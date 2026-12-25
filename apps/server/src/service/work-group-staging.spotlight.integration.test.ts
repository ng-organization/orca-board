// 验收测试：在 macOS 机器上投放角色临时目录时，目录里要有空的 .metadata_never_index，让 Spotlight 不去索引（标准 1、2、3、5）。
// 从 stageWorkGroupRoleAssets 进；命令在沙盒目录里真跑，只看目录里最后有什么，不认用哪条命令写。
import { existsSync, lstatSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { loadOrchestrationConfig } from "@orca-board/host-runtime";
import { afterEach, expect, it } from "vitest";
import {
  MARKER, RoleDirSandbox, resetSandboxes, setHostPlatform, type SandboxOptions,
} from "../testing/work-group-role-dir-sandbox-test-fixture.ts";
import { FakeWorkGroupCore } from "../testing/work-groups-805-core-test-fixture.ts";
import { createNoopLogger } from "../adapters/logger.ts";
import { stageWorkGroupRoleAssets, type StagedRoleAssets } from "./work-group-staging.ts";

const REMOTE = "box2";

afterEach(resetSandboxes);

interface Target {
  readonly host: "darwin" | "linux";
  readonly machine: "m1" | typeof REMOTE;
}

async function stage(sandbox: RoleDirSandbox, target: Target): Promise<StagedRoleAssets> {
  const { roles, aiPrograms } = await loadOrchestrationConfig({ localOverrideToml: "" });
  const role = roles.find((r) => r.id === "worker");
  const program = aiPrograms.find((p) => p.id === role?.aiProgram);
  if (role === undefined || program === undefined) throw new Error("default orchestration config has no worker role");
  const core = new FakeWorkGroupCore(sandbox.root);
  setHostPlatform(target.host);
  return stageWorkGroupRoleAssets({
    herdrClient: { ...core.client, execOnMachine: (params) => sandbox.exec(params) },
    herdrDispatch: { ...core.dispatch, writeFile: (params) => sandbox.writeFile(params) },
    hcMachineName: target.machine, isLocal: target.machine === "m1", role, program,
    token: "fake-token", backendUrl: "https://hub.example.com/api", prompt: "Do the task.",
    logger: createNoopLogger(),
  });
}

async function stagedOn(options: SandboxOptions, target: Target): Promise<RoleDirSandbox> {
  const sandbox = new RoleDirSandbox(options);
  const staged = await stage(sandbox, target);
  expect(staged.dirPath).toBe(sandbox.roleDir);
  expect(sandbox.hasRoleFiles(), "角色文件照常投放").toBe(true);
  expect([...new Set(sandbox.calls.map((call) => call.machine))], "命令只发给目标机器").toEqual([target.machine]);
  return sandbox;
}

const EMPTY_FILE = { isFile: true, size: 0 };
const EMPTY_MARKER_HINT = `角色目录里应有空文件 ${MARKER}`;

/** 标记文件的类型与大小；没有标记时回目录里实际有什么，方便看失败原因。 */
function markerState(sandbox: RoleDirSandbox): typeof EMPTY_FILE | { readonly missingFrom: readonly string[] } {
  if (!existsSync(sandbox.markerPath)) return { missingFrom: readdirSync(sandbox.roleDir) };
  const stat = lstatSync(sandbox.markerPath);
  return { isFile: stat.isFile(), size: stat.size };
}

it("标准1：本机是 macOS（只看 process.platform，uname 说别的也不算）时，投放出的角色目录里有空文件 .metadata_never_index", async () => {
  const sandbox = await stagedOn({ os: "Linux" }, { host: "darwin", machine: "m1" });
  expect(markerState(sandbox), EMPTY_MARKER_HINT).toEqual(EMPTY_FILE);
});

it("标准1：远端 uname -s 是 Darwin 时，远端投放出的角色目录里有空文件 .metadata_never_index", async () => {
  const sandbox = await stagedOn({ os: "Darwin" }, { host: "darwin", machine: REMOTE });
  expect(markerState(sandbox), EMPTY_MARKER_HINT).toEqual(EMPTY_FILE);
});

it("标准2：只按目标机器判——主控机 macOS、目标 Linux 不写；主控机 Linux、目标 macOS 要写；本机不是 macOS 不写", async () => {
  const hasMarker = async (os: SandboxOptions["os"], target: Target): Promise<boolean> =>
    existsSync((await stagedOn({ os }, target)).markerPath);
  expect({
    macHostToLinuxRemote: await hasMarker("Linux", { host: "darwin", machine: REMOTE }),
    linuxHostToLinuxRemote: await hasMarker("Linux", { host: "linux", machine: REMOTE }),
    linuxHostLocal: await hasMarker("Darwin", { host: "linux", machine: "m1" }),
    linuxHostToMacRemote: await hasMarker("Darwin", { host: "linux", machine: REMOTE }),
  }).toEqual({ macHostToLinuxRemote: false, linuxHostToLinuxRemote: false, linuxHostLocal: false, linuxHostToMacRemote: true });
});

it.each<Target>([{ host: "darwin", machine: "m1" }, { host: "linux", machine: REMOTE }])(
  "标准3：目录里已经有 .metadata_never_index 时再投放一次不报错，已有内容原样保留（$machine）", async (target) => {
    const sandbox = await stagedOn({ os: "Darwin", reuseRoleDir: true }, target);
    expect(markerState(sandbox), EMPTY_MARKER_HINT).toEqual(EMPTY_FILE);
    writeFileSync(sandbox.markerPath, "keep me\n");
    const again = await stage(sandbox, target);
    expect(again.dirPath).toBe(sandbox.roleDir);
    expect(readFileSync(sandbox.markerPath, "utf8")).toBe("keep me\n");
  });

it.each([
  { label: "空", reportedRoleDir: "" },
  { label: "相对路径", reportedRoleDir: "tmp/orca-role.abc" },
  { label: "根目录", reportedRoleDir: "/" },
  { label: "含 ..", reportedRoleDir: "/tmp/../srv/orca-role.abc" },
  { label: "含换行", reportedRoleDir: "/tmp/orca-role.a\nb" },
  { label: "含控制字符", reportedRoleDir: "/tmp/orca-role.a\u0007b" },
])("标准5：mktemp 回了不干净的路径（$label）时，不为写标记执行任何命令；干净路径照写", async ({ reportedRoleDir }) => {
  const target: Target = { host: "linux", machine: REMOTE };
  const bad = new RoleDirSandbox({ os: "Darwin", reportedRoleDir });
  // 整次投放是继续还是报错，标准没有规定，两种都接受；只看有没有为标记发过命令。
  await Promise.allSettled([stage(bad, target)]);
  expect(bad.callsWith("mktemp"), "应走到 mktemp 这一步").toHaveLength(1);
  expect([...bad.callsWith(MARKER), ...bad.callsWith("uname")]).toEqual([]);
  expect(markerState(await stagedOn({ os: "Darwin" }, target)), EMPTY_MARKER_HINT).toEqual(EMPTY_FILE);
});
