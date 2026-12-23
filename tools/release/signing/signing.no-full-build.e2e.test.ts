// #1088 验收，标准 1、2、5，以及标准 3 的命令行部分。
// 标准 1、5：起子 vitest 单跑 signing.terminal-env.e2e.test.ts，再单跑把它导进去的 signing.no-dash-c.acceptance.e2e.test.ts；
// PATH 最前面放会记账、一调就失败的假 pnpm。真的整仓构建（含前端构建）第一步就是 pnpm install，所以一次都没调到就是没构建。
// 标准 2：同一次运行里，原有 8 条用例按名字逐条核对，全部真的跑过并通过。
// 标准 3：真起 release-sign.ts 的命令行，看命令行参数和环境变量能不能绕开干净重建；联网换成永远不返回，不碰外网。
// 子进程自成一个进程组，超时直接杀掉，退出后把组里剩下的也清掉；TMPDIR 指到本测试建的目录，跑完连它一起删。
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdir, mkdtemp, readFile, readdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { text } from "node:stream/consumers";
import { parseJson } from "@orca-board/contract";
import { afterEach, describe, expect, it } from "vitest";
import { z } from "zod";
import { runDetachedNode } from "../../testing/fixtures/detached-node.integration-helper.ts";
import { removeAll } from "./install-script-signature.e2e-helper.ts";
import {
  LOOKALIKE_STAGE_APP_ENV,
  installRecordingPnpm,
  packLightRelease,
} from "./light-release.integration-helper.ts";

const REPO_ROOT = resolve(import.meta.dirname, "../../..");
const VITEST_CLI = join(REPO_ROOT, "node_modules/vitest/vitest.mjs");
const RELEASE_SIGN_SCRIPT = join(REPO_ROOT, "tools/release/release-sign.ts");
const CHILD_TIMEOUT_MS = 17_000;

const DIR_CASE = "#182 criterion 1 / sign-ops release:sign (--dir)";
const TAG_CASE = "#182 criterion 1 / sign-github release:sign (--tag, fake GitHub)";
const TERMINAL_VARS = ["HC_TERMINAL_ID", "HC_TERMINAL_SOCKET", "HC_SCOPE"] as const;
const ORIGINAL_CASES = [
  `${DIR_CASE} baseline without terminal variables: signs, and the signature file verifies with the public key`,
  ...TERMINAL_VARS.map((name) => `${DIR_CASE} with only ${name} set: still signs (no AI-terminal refusal), and the signature file verifies with the public key`),
  `${TAG_CASE} baseline without terminal variables: signs, uploads a signature that verifies with the public key, and publishes`,
  ...TERMINAL_VARS.map((name) => `${TAG_CASE} with only ${name} set: still signs (no AI-terminal refusal), uploads a signature that verifies with the public key, and publishes`),
];

const VitestReportSchema = z.object({
  testResults: z.array(z.object({ assertionResults: z.array(z.object({ fullName: z.string(), status: z.string() })) })),
});

const workDirs: string[] = [];

afterEach(async () => {
  await removeAll(workDirs);
});

async function makeWorkDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "orca-1088-no-build-"));
  workDirs.push(dir);
  return dir;
}

/** 子 vitest 正常退出时组里已经没人（ESRCH）；超时被杀时可能剩下它的工作进程。 */
function killLeftoverGroup(pid: number | undefined): void {
  if (pid === undefined) return;
  try {
    process.kill(-pid, "SIGKILL");
  } catch (err: unknown) {
    if (!(err instanceof Error && "code" in err && err.code === "ESRCH")) throw err;
  }
}

async function runVitestFile(file: string, work: string, path: string) {
  const childTmp = join(work, "tmp");
  const reportPath = join(work, "report.json");
  await mkdir(childTmp);
  const inherited = Object.entries(process.env).filter(([key]) => !key.startsWith("VITEST"));
  const child = spawn(
    process.execPath,
    [VITEST_CLI, "run", "--root", REPO_ROOT, "--project", "e2e", "--reporter=json", `--outputFile=${reportPath}`, file],
    {
      cwd: REPO_ROOT,
      env: { ...Object.fromEntries(inherited), PATH: path, TMPDIR: childTmp },
      stdio: ["ignore", "pipe", "pipe"],
      detached: true,
      timeout: CHILD_TIMEOUT_MS,
      killSignal: "SIGKILL",
    },
  );
  child.once("exit", () => {
    killLeftoverGroup(child.pid);
  });
  const [stdout, stderr] = await Promise.all([text(child.stdout), text(child.stderr), once(child, "close")]);
  const timedOut = child.signalCode === "SIGKILL";
  const output = `${stdout}\n${stderr}`.slice(-3_000);
  if (timedOut) return { timedOut, output, cases: [] };
  const report = parseJson(await readFile(reportPath, "utf8"), VitestReportSchema);
  return { timedOut, output, cases: report.testResults.flatMap((result) => result.assertionResults) };
}

describe("#1088 标准 1、2、5 终端变量盖章测试不做整仓构建，原有用例一条不减", () => {
  it.each([
    { criterion: "标准 1、2", file: "tools/release/signing/signing.terminal-env.e2e.test.ts" },
    { criterion: "标准 5（把它导进去跑的那份）、2", file: "tools/release/signing/signing.no-dash-c.acceptance.e2e.test.ts" },
  ])("$criterion：单跑 $file，一次 pnpm 都没调，原有 8 条全部跑过并通过", async ({ file }) => {
    const work = await makeWorkDir();
    const pnpm = await installRecordingPnpm(work);
    const run = await runVitestFile(file, work, pnpm.path);
    expect(await pnpm.calls(), "调了 pnpm，说明还在做整仓构建").toEqual([]);
    expect(run.timedOut, run.output).toBe(false);
    expect(run.cases.filter((item) => item.status !== "passed"), run.output).toEqual([]);
    const names = run.cases.map((item) => item.fullName);
    expect(ORIGINAL_CASES.filter((name) => !names.some((full) => full.endsWith(name)))).toEqual([]);
  });
});

/** 预先换掉 fetch：不给 localNodeBin 时会去下载官方 Node，这里让它一直等着，由构建失败来收场。 */
const HANGING_FETCH = "--import=data:text/javascript,globalThis.fetch=()=>new Promise(()=>{})";

describe("#1088 标准 3 命令行碰不到替换入口", () => {
  it("标准 3：release:sign --dir 真跑命令行，环境变量里写满像样的名字，照旧从干净提交做整仓构建；构建不成就不写签名", async () => {
    const work = await makeWorkDir();
    const pnpm = await installRecordingPnpm(work);
    const fx = await packLightRelease({ repoRoot: REPO_ROOT, passphrase: "acceptance-1088-cli-pass", version: "0.1.0", bucket: workDirs });
    const res = await runDetachedNode({
      args: [HANGING_FETCH, RELEASE_SIGN_SCRIPT, "sign", "--dir", fx.packedDir, "--private-key", fx.privPath, "--public-key", fx.pubPath],
      cwd: work,
      env: { ...process.env, ...LOOKALIKE_STAGE_APP_ENV, PATH: pnpm.path },
    });
    expect(await pnpm.calls(), res.stderr).toContainEqual(expect.stringMatching(/^install --prod --frozen-lockfile /u));
    expect(res.code).toBe(1);
    expect((await readdir(fx.packedDir)).filter((name) => name.includes(".sig"))).toEqual([]);
  });

  it.each(["--stage-app", "--stageApp"])("标准 3：release:sign 的 --dir、--tag 都不认 %s", async (flag) => {
    const work = await makeWorkDir();
    const results = await Promise.all(
      [["--dir", work], ["--tag", "v0.1.0"]].map((target) =>
        runDetachedNode({ args: [HANGING_FETCH, RELEASE_SIGN_SCRIPT, "sign", ...target, flag, work], cwd: work }),
      ),
    );
    expect(results.map((res) => ({ code: res.code, namesFlag: res.stderr.includes(`'${flag}'`) }))).toEqual([
      { code: 1, namesFlag: true },
      { code: 1, namesFlag: true },
    ]);
  });
});
