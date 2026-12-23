// 替身脚本真跑起来是什么样，以及包过的 child_process 用起来跟原来一样。
// 这里的「真的」是本文件写的假程序，被执行就留下记号。
import { execFile, exec, fork, spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { promisify } from "node:util";
import { afterEach, beforeEach, expect, it } from "vitest";
import { applyGuardToProcessEnv, guardChildEnv } from "./real-program-env.ts";
import { prepareRealProgramGuard } from "./real-program-guard-global-setup.ts";
import { RealProgramReporter } from "./real-program-guard-install.ts";
import { assertNoRealProgramTouches, createStandIns, createTouchDir, type StandIns } from "./real-program-stand-ins.ts";

const TAILSCALE_BIN_MODULE = join(import.meta.dirname, "../../../packages/host-runtime/src/paths/tailscale-bin.ts");

let root = "";
let realDir = "";
let ranMarker = "";
let standIns: StandIns;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "real-program-guard-"));
  realDir = join(root, "real");
  ranMarker = join(root, "real-ran");
  mkdirSync(realDir);
  writeFileSync(join(realDir, "tailscale"), `#!/bin/sh\n: > '${ranMarker}'\n`);
  chmodSync(join(realDir, "tailscale"), 0o755);
  standIns = createStandIns(root, join(root, "persistent"));
});
afterEach(() => { rmSync(root, { recursive: true, force: true }); });

it("looks not installed to a caller that resolved it, and stops a shell before the real one", () => {
  const byPath = spawnSync(standIns.quietBin, ["status"]);
  expect(byPath.error).toMatchObject({ code: "ENOENT" });
  const PATH = [standIns.quietDir, standIns.notFoundDir, realDir].join(delimiter);
  expect(spawnSync("/bin/sh", ["-c", "tailscale status"], { env: { PATH } }).status).not.toBe(0);
  expect(existsSync(ranMarker)).toBe(false);
  expect(() => { assertNoRealProgramTouches(standIns); }).not.toThrow();
});

it("records which test reached for the real one through its own PATH, without any other program on it", () => {
  const touchDir = createTouchDir(standIns, "blocked: some.test.ts > some test");
  const run = spawnSync("/bin/sh", ["-c", "tailscale status"], { env: { PATH: [touchDir, realDir].join(delimiter) }, encoding: "utf8" });
  expect(run).toMatchObject({ status: 127, stderr: "blocked: some.test.ts > some test\n" });
  expect(existsSync(ranMarker)).toBe(false);
  expect(() => { assertNoRealProgramTouches(standIns); }).toThrow("blocked: some.test.ts > some test");
});

it("writes down every run of the planted recorder and fails on it", () => {
  spawnSync(standIns.recorderBin, ["serve", "status"], { env: { ORCA_HOME: "/some/home" } });
  expect(() => { assertNoRealProgramTouches(standIns); }).toThrow(/ORCA_HOME=\/some\/home .*args=serve status/u);
});

it("keeps the promisified exec and execFile results and their child", async () => {
  const viaFile = promisify(execFile)(process.execPath, ["-p", "1+1"]);
  const viaShell = promisify(exec)("echo two");
  expect(viaFile.child.pid).toBeGreaterThan(0);
  expect(viaShell.child.pid).toBeGreaterThan(0);
  expect([(await viaFile).stdout, (await viaShell).stdout]).toEqual(["2\n", "two\n"]);
});

it("guards the environment of fork as well", async () => {
  const script = join(root, "report.cjs");
  writeFileSync(script, "process.send(process.env.ORCA_TAILSCALE_APP_BIN)");
  const seen = await new Promise<unknown>((done, fail) => {
    fork(script, [], { env: { PATH: "/nowhere" } }).once("message", done).once("error", fail);
  });
  expect(seen).toBe(process.env["ORCA_TAILSCALE_APP_BIN"]);
  expect(existsSync(String(seen))).toBe(false);
});

// vitest 被停掉、或测试留下脱离的子进程时，运行目录先没了，子进程还在按时叫 tailscale。
it.each(["copied from the test process", "built by the test with the real directory on it"])(
  "a child that outlives the run directory still finds tailscale not installed, PATH %s",
  async (how) => {
    const runDir = join(root, "run");
    mkdirSync(runDir);
    const guard = prepareRealProgramGuard({ PATH: realDir }, runDir, join(root, "persistent"));
    const processEnv: Record<string, string | undefined> = { PATH: realDir };
    if (how.startsWith("copied")) applyGuardToProcessEnv(processEnv, guard);
    const { touchDirFor } = new RealProgramReporter(guard.standIns, () => "some.test.ts");
    const script = join(root, "child.mts");
    writeFileSync(script, `
      import { spawnSync } from "node:child_process";
      import { resolveTailscaleCommand } from ${JSON.stringify(TAILSCALE_BIN_MODULE)};
      process.stdin.once("data", () => {
        const { bin, env } = resolveTailscaleCommand();
        const product = spawnSync(bin, ["status"], { env }).error?.code;
        const shell = spawnSync("/bin/sh", ["-c", "tailscale status"]).status;
        process.stdout.write(JSON.stringify({ product, shell }));
        process.stdin.destroy();
      });
    `);
    const child = spawn(process.execPath, [script], { env: guardChildEnv(processEnv, { ...guard, touchDirFor }), stdio: ["pipe", "pipe", "inherit"] });
    rmSync(runDir, { recursive: true });
    child.stdin.end("go");
    let seen = "";
    child.stdout.on("data", (chunk: Buffer) => { seen += chunk.toString("utf8"); });
    await once(child, "close");
    // 替身的解释器故意不存在：Linux 的 sh 会接着往后找，落到下一个替身退 127；Mac 的 sh（bash 3.2）当场停下退 126。
    expect(seen).toMatch(/^\{"product":"ENOENT","shell":12[67]\}$/u);
    expect(existsSync(ranMarker)).toBe(false);
  },
);
