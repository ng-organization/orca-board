import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, describe, expect, it } from "vitest";

const PROCESS_TREE_URL = pathToFileURL(resolve(import.meta.dirname, "process-tree.ts")).href;

const tempDirs: string[] = [];
const leftoverPids: number[] = [];

function killForce(pid: number): void {
  if (!Number.isInteger(pid) || pid <= 0 || pid === process.pid) return;
  try {
    process.kill(pid, "SIGKILL");
  } catch (err: unknown) {
    if (err instanceof Error && "code" in err && (err.code === "ESRCH" || err.code === "EPERM")) return;
    throw err;
  }
}

function isPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err: unknown) {
    if (err instanceof Error && "code" in err && err.code === "ESRCH") return false;
    if (err instanceof Error && "code" in err && err.code === "EPERM") return true;
    throw err;
  }
}

function parsePidLine(output: string, key: string): number | null {
  const match = new RegExp(`^${key}=(\\d+)$`, "mu").exec(output);
  if (match === null) return null;
  const pid = Number(match[1]);
  return Number.isInteger(pid) && pid > 0 ? pid : null;
}

afterEach(() => {
  for (const pid of leftoverPids.splice(0)) killForce(pid);
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function writeProbeScripts(dir: string): { readonly runnerPath: string } {
  const fakeAppiumPath = join(dir, "fake-appium.mjs");
  const runnerPath = join(dir, "runner.mjs");
  writeFileSync(
    fakeAppiumPath,
    [
      'import { spawn } from "node:child_process";',
      'const gc = spawn(process.execPath, ["-e", "process.on(\'SIGTERM\',()=>{}); setInterval(()=>{},1000)"], { detached: true, stdio: "ignore" });',
      "gc.unref();",
      "process.stdout.write(`ready grandchild=${gc.pid}\\n`);",
      "setInterval(() => {}, 1000);",
      'process.on("SIGTERM", () => process.exit(0));',
      "",
    ].join("\n"),
  );
  writeFileSync(
    runnerPath,
    [
      'import { spawn } from "node:child_process";',
      `import { createProcessTreeTracker } from ${JSON.stringify(PROCESS_TREE_URL)};`,
      `const child = spawn(process.execPath, [${JSON.stringify(fakeAppiumPath)}], { stdio: ["ignore", "pipe", "pipe"] });`,
      "const tracker = createProcessTreeTracker(child);",
      "let resolved = false;",
      'process.on("exit", (code) => {',
      "  process.stdout.write(`stop-resolved=${String(resolved)}\\nexit-code=${String(code)}\\n`);",
      "});",
      "async function run() {",
      "  tracker.capture();",
      '  const line = await new Promise((r) => child.stdout.once("data", (b) => r(b.toString())));',
      "  const gcMatch = /grandchild=(\\d+)/u.exec(line);",
      '  if (gcMatch === null) throw new Error("missing grandchild pid");',
      "  const gcPid = Number(gcMatch[1]);",
      "  const captured = tracker.capture();",
      "  process.stdout.write(`appium=${child.pid}\\ngrandchild=${gcPid}\\ncaptured=${JSON.stringify(captured)}\\n`);",
      "  await tracker.stop();",
      "  resolved = true;",
      "  return 0;",
      "}",
      "run().then((code) => { process.exitCode = code; });",
      "",
    ].join("\n"),
  );
  return { runnerPath };
}

describe("process-tree 默认计时器事件循环保活", () => {
  it("独立 node 进程无其它保活句柄时，stop() 会等到 SIGKILL 完成再退出且孙进程已死", () => {
    const dir = mkdtempSync(join(tmpdir(), "orca-pt-keepalive-"));
    tempDirs.push(dir);
    const { runnerPath } = writeProbeScripts(dir);

    const run = spawnSync(process.execPath, [runnerPath], {
      encoding: "utf8",
      timeout: 4_500,
    });
    const combined = `${run.stdout}\n${run.stderr}`;
    const appiumPid = parsePidLine(combined, "appium");
    const gcPid = parsePidLine(combined, "grandchild");
    if (appiumPid !== null) leftoverPids.push(appiumPid);
    if (gcPid !== null) leftoverPids.push(gcPid);

    expect(appiumPid).not.toBeNull();
    expect(gcPid).not.toBeNull();
    expect(run.error).toBeUndefined();
    expect(run.status).toBe(0);
    expect(combined).toContain("stop-resolved=true");
    expect(gcPid !== null && isPidAlive(gcPid)).toBe(false);
    expect(appiumPid !== null && isPidAlive(appiumPid)).toBe(false);
  });
});
