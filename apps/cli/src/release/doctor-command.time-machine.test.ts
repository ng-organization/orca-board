// 验收测试：#1139（#1103 子单 1）标准 5 后半——orca doctor 在 macOS 上检查工作目录的上一级目录有没有排除出时光机器备份。
// 测试约定（决定第 107 条：机器上不同的值放本机覆盖配置）：工作目录的上一级目录写在本机编排覆盖文件
// <ORCA_HOME>/config/orchestration.toml 的 [worktree] parent_dirs（绝对路径数组）；doctor 经 ServicePlatformAdapter.runCommand
// 对每个目录跑 `tmutil isexcluded <目录>`：输出含 [Excluded] → 检查项 time_machine_worktree_exclusion 为 pass；
// 含 [Included] → warn，并给出修复提示（提示里写出 `tmutil addexclusion <目录>`）。
// 纯内存：平台适配器假装是 macOS，所有外部命令都由测试回包，不真跑 tmutil，不连网。
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import type { DoctorCommandReport } from "@orca-board/contract";
import { afterEach, expect, it } from "vitest";
import { createDefaultCliDeps } from "../runner.ts";
import type { CommandExecResult } from "../system-service/service-platform.ts";
import { executeDoctorCommand } from "./doctor-command.ts";

const CHECK_ID = "time_machine_worktree_exclusion";
const roots: string[] = [];

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

interface CommandCall {
  readonly bin: string;
  readonly args: readonly string[];
}

const finished = (exitCode: number, stdout = ""): CommandExecResult => ({ exitCode, stdout, stderr: "", timedOut: false, spawnErrorCode: null });

/** 一次性数据目录：本机编排覆盖文件里配好工作目录上一级目录；在假 macOS 上跑 doctor，tmutil isexcluded 回 `verdict`。 */
async function doctorOnMac(verdict: "[Included]" | "[Excluded]"): Promise<{ readonly report: DoctorCommandReport; readonly calls: readonly CommandCall[]; readonly parentDir: string }> {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "orca-1139-doctor-")));
  roots.push(root);
  const home = join(root, "home");
  const orcaHome = join(root, "orca-home");
  const parentDir = join(root, "worktrees");
  for (const dir of [home, join(orcaHome, "config"), parentDir]) mkdirSync(dir, { recursive: true });
  writeFileSync(join(orcaHome, "config", "orchestration.toml"), `[worktree]\nparent_dirs = [${JSON.stringify(parentDir)}]\n`, "utf8");
  const env = { HOME: home, ORCA_HOME: orcaHome, ORCA_ISOLATED_RUN: "1", ORCA_LANG: "en", PATH: "/usr/bin:/bin" };
  const calls: CommandCall[] = [];
  const deps = createDefaultCliDeps({ env, homeDir: home, realHomeDir: home });
  const report = await executeDoctorCommand({
    env, homeDir: home, realHomeDir: home, config: null, configFailure: null,
    adapter: {
      ...deps.serviceAdapter,
      platform: "darwin",
      runCommand: (bin, args) => {
        calls.push({ bin, args });
        const isExcludedQuery = basename(bin) === "tmutil" && args[0] === "isexcluded";
        return Promise.resolve(isExcludedQuery ? finished(0, `${verdict}    ${args[1] ?? ""}\n`) : finished(1));
      },
      fetchImpl: () => Promise.reject(new TypeError("offline in #1139 tests")),
    },
    runTailscaleCommand: () => Promise.resolve({ ok: false, kind: "not_installed", detail: "none" }),
    translator: deps.translator,
  });
  return { report, calls, parentDir };
}

function timeMachineCheck(report: DoctorCommandReport): unknown {
  const found = report.checks.find((check) => check.id === CHECK_ID);
  expect(found, `doctor should report ${CHECK_ID}; got ${JSON.stringify(report.checks.map((c) => [c.id, c.status]))}`).toBeDefined();
  return found;
}

const queried = (calls: readonly CommandCall[], dir: string): boolean =>
  calls.some((call) => basename(call.bin) === "tmutil" && call.args.includes("isexcluded") && call.args.includes(dir));

it("标准5：macOS 上工作目录上一级目录没排除（tmutil isexcluded 回 [Included]）时，time_machine_worktree_exclusion 为 warn，并提示 tmutil addexclusion <目录>", async () => {
  const { report, calls, parentDir } = await doctorOnMac("[Included]");
  expect(queried(calls, parentDir), `doctor should run tmutil isexcluded ${parentDir}`).toBe(true);
  const check = timeMachineCheck(report);
  expect(check).toMatchObject({ id: CHECK_ID, status: "warn" });
  expect(JSON.stringify(check), "修复提示要写出 tmutil addexclusion 和目录").toContain("tmutil addexclusion");
  expect(JSON.stringify(check)).toContain(parentDir);
});

it("标准5：macOS 上工作目录上一级目录已排除（tmutil isexcluded 回 [Excluded]）时，time_machine_worktree_exclusion 为 pass", async () => {
  const { report, calls, parentDir } = await doctorOnMac("[Excluded]");
  expect(queried(calls, parentDir), `doctor should run tmutil isexcluded ${parentDir}`).toBe(true);
  expect(timeMachineCheck(report)).toMatchObject({ id: CHECK_ID, status: "pass" });
});
