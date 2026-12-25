import { mkdtempSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { findRunningProcessesByCmdline } from "./host-process-inspection-test-fixture.ts";
import { makeRepo } from "./project-other-group-test-fixture.ts";
import { withRetryEnv } from "./project-resolve-retry-test-fixture.ts";

const fsMock = vi.hoisted((): { onRmSync: ((target: string) => void) | null } => ({
  onRmSync: null,
}));

vi.mock("node:fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs")>();
  const wrappedRmSync: typeof actual.rmSync = (path, options) => {
    if (typeof path === "string") fsMock.onRmSync?.(path);
    actual.rmSync(path, options);
  };
  return { ...actual, rmSync: wrappedRmSync };
});

const tempDirs: string[] = [];
const leakedLines: string[] = [];

function killRecordedPids(lines: readonly string[]): void {
  for (const line of lines) {
    const pid = Number.parseInt(line.trim().split(/\s+/u)[0] ?? "", 10);
    if (!Number.isSafeInteger(pid) || pid <= 0 || pid === process.pid) continue;
    try {
      process.kill(pid, "SIGKILL");
    } catch (err: unknown) {
      const code = err instanceof Error && "code" in err && typeof err.code === "string" ? err.code : undefined;
      if (code !== "ESRCH" && code !== "EPERM") throw err;
    }
  }
}

/** 预加载进假 git：在被叫停写 stopped 日志时停顿一小会儿，确保收尾若没等它退出就会撞上。 */
function writeSlowStopPreload(): { readonly preload: string; readonly targetRootFile: string } {
  const dir = mkdtempSync(join(tmpdir(), "orca-retry-slow-stop-"));
  tempDirs.push(dir);
  const targetRootFile = join(dir, "target-root.txt");
  const preload = join(dir, "slow-stop.cjs");
  writeFileSync(
    preload,
    [
      `const fs = require("node:fs");`,
      `const mod = require("node:module");`,
      `const realAppendFileSync = fs.appendFileSync;`,
      `fs.appendFileSync = (file, data, ...rest) => {`,
      `  if (typeof file === "string" && String(data).includes('"stopped"') && fs.existsSync(${JSON.stringify(targetRootFile)})) {`,
      `    const targetRoot = fs.readFileSync(${JSON.stringify(targetRootFile)}, "utf8").trim();`,
      `    if (targetRoot !== "" && file.startsWith(targetRoot)) {`,
      `      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 250);`,
      `    }`,
      `  }`,
      `  return realAppendFileSync(file, data, ...rest);`,
      `};`,
      `mod.syncBuiltinESMExports();`,
    ].join("\n"),
    "utf8",
  );
  return { preload, targetRootFile };
}

afterEach(() => {
  fsMock.onRmSync = null;
  killRecordedPids(leakedLines.splice(0));
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

it("标准 1、3：让假 git 卡住后马上收尾，删临时目录那一刻假 git 一个不剩", async () => {
  const { preload, targetRootFile } = writeSlowStopPreload();
  const prevNodeOptions = process.env["NODE_OPTIONS"];
  process.env["NODE_OPTIONS"] = `${prevNodeOptions ?? ""} --require=${preload}`.trim();

  let capturedRoot = "";
  let repoDir = "";
  let observedRm = false;
  let aliveGitAtRm: string[] = [];

  fsMock.onRmSync = (target) => {
    if (capturedRoot !== "" && target === capturedRoot) {
      observedRm = true;
      aliveGitAtRm = findRunningProcessesByCmdline(repoDir);
    }
  };

  try {
    await withRetryEnv(
      {
        layout: (root) => {
          capturedRoot = root;
          repoDir = makeRepo(join(root, "work", "alpha-repo"), "https://example.com/example-org/alpha-repo.git");
          const targetRootTmp = `${targetRootFile}.tmp`;
          writeFileSync(targetRootTmp, root, "utf8");
          renameSync(targetRootTmp, targetRootFile);
          return [{ address: "t1", name: "alpha-lead", kind: "claude", cwd: repoDir, parent: null }];
        },
      },
      async ({ boot, git }) => {
        git.breakLocal("all");
        await boot();
        await vi.waitFor(
          () => {
            expect(git.local(repoDir).hung).toBeGreaterThanOrEqual(1);
          },
          { timeout: 5_000, interval: 20 },
        );
      },
    );
  } finally {
    leakedLines.push(...aliveGitAtRm);
    if (prevNodeOptions === undefined) {
      Reflect.deleteProperty(process.env, "NODE_OPTIONS");
    } else {
      process.env["NODE_OPTIONS"] = prevNodeOptions;
    }
  }

  expect(observedRm, "收尾时应当删除测试临时目录").toBe(true);
  expect(aliveGitAtRm, "删临时目录那一刻假 git 必须全部退出").toEqual([]);
});
