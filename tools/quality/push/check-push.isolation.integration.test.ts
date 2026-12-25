import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { lstat, mkdir, readdir, readlink, symlink, writeFile } from "node:fs/promises";
import { createServer, type Server } from "node:net";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { parseJson } from "@orca-board/contract";
import { afterAll, beforeAll, expect, it } from "vitest";
import { z } from "zod";
import { runRealGit, writeExecutableScript } from "../../testing/fixtures/guard-runner.ts";
import {
  ALL_STEPS,
  buildIsolatedEnv,
  copyRealCheckPushModules,
  createPushFixtureSuite,
  detectReportedFailedSteps,
  disposePushFixtureSuite,
  prepareIsolatedRun,
  runCheckPush,
  type IsolatedPushRepo,
  type PushFixtureSuite,
} from "./check-push-test-fixture.ts";

interface TreeEntrySnapshot {
  readonly relPath: string;
  readonly kind: "file" | "dir" | "symlink";
  readonly linkTarget: string | null;
  readonly sha256: string | null;
  readonly size: bigint;
  readonly mode: bigint;
  readonly mtimeNs: bigint;
}

const HoldRegistrationSchema = z.object({
  role: z.enum(["child", "grandchild"]),
  step: z.string(),
  pid: z.number(),
});

type HoldRegistration = z.infer<typeof HoldRegistrationSchema>;

let suite: PushFixtureSuite;

beforeAll(async () => {
  suite = await createPushFixtureSuite();
});

afterAll(async () => {
  await disposePushFixtureSuite(suite);
});

function hashFileSha256(filePath: string): Promise<string> {
  return new Promise((resolvePromise, rejectPromise) => {
    const hash = createHash("sha256");
    const stream = createReadStream(filePath);
    stream.on("data", (chunk) => {
      hash.update(chunk);
    });
    stream.on("error", rejectPromise);
    stream.on("end", () => {
      resolvePromise(hash.digest("hex"));
    });
  });
}

async function snapshotTree(rootDir: string, relDir = ""): Promise<readonly TreeEntrySnapshot[]> {
  const currentDir = relDir.length === 0 ? rootDir : join(rootDir, relDir);
  const names = (await readdir(currentDir)).sort();
  const out: TreeEntrySnapshot[] = [];
  for (const name of names) {
    const relPath = relDir.length === 0 ? name : `${relDir}/${name}`;
    const fullPath = join(rootDir, relPath);
    const st = await lstat(fullPath, { bigint: true });
    if (st.isSymbolicLink()) {
      out.push({ relPath, kind: "symlink", linkTarget: await readlink(fullPath), sha256: null, size: st.size, mode: st.mode, mtimeNs: st.mtimeNs });
    } else if (st.isDirectory()) {
      out.push({ relPath, kind: "dir", linkTarget: null, sha256: null, size: 0n, mode: st.mode, mtimeNs: st.mtimeNs });
      out.push(...(await snapshotTree(rootDir, relPath)));
    } else {
      out.push({ relPath, kind: "file", linkTarget: null, sha256: await hashFileSha256(fullPath), size: st.size, mode: st.mode, mtimeNs: st.mtimeNs });
    }
  }
  return out;
}

function isPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err: unknown) {
    return !(err instanceof Error && "code" in err && err.code === "ESRCH");
  }
}

function forceKillPids(pids: readonly number[]): void {
  for (const pid of pids) {
    try {
      process.kill(pid, "SIGKILL");
    } catch (err: unknown) {
      if (!(err instanceof Error && "code" in err && err.code === "ESRCH")) throw err;
    }
  }
}

async function startHoldRegistryServer(): Promise<{
  readonly server: Server;
  readonly port: number;
  readonly registered: HoldRegistration[];
  readonly readyPromise: Promise<void>;
}> {
  const registered: HoldRegistration[] = [];
  let onReady: (() => void) | null = null;
  const readyPromise = new Promise<void>((res) => {
    onReady = res;
  });
  const server = createServer((socket) => {
    let buf = "";
    socket.on("data", (chunk: Buffer) => {
      buf += chunk.toString("utf8");
      const lines = buf.split("\n");
      buf = lines.pop() ?? "";
      for (const line of lines.filter((l) => l.length > 0)) {
        registered.push(parseJson(line, HoldRegistrationSchema));
      }
      const childrenReady = registered.filter((r) => r.role === "child").length >= 2;
      const grandchildrenReady = registered.filter((r) => r.role === "grandchild").length >= 2;
      if (childrenReady && grandchildrenReady) onReady?.();
    });
  });
  await new Promise<void>((res) => {
    server.listen(0, "127.0.0.1", res);
  });
  const addr = server.address();
  const port = typeof addr === "object" && addr !== null ? addr.port : 0;
  return { server, port, registered, readyPromise };
}

async function writeHoldCustomModule(runRoot: string, port: number): Promise<string> {
  const grandchildPath = join(runRoot, "grandchild-hold.mjs");
  const holdModulePath = join(runRoot, "custom-hold.mjs");
  await writeFile(
    grandchildPath,
    'import { createConnection } from "node:net";\nconst [step, p] = process.argv.slice(2);\nconst s = createConnection({ host: "127.0.0.1", port: Number(p) }, () => { s.write(JSON.stringify({ role: "grandchild", step, pid: process.pid }) + "\\n"); });\ns.on("error", () => {});\n',
    "utf8",
  );
  await writeFile(
    holdModulePath,
    [
      'import { spawn } from "node:child_process";',
      'import { createConnection } from "node:net";',
      "export async function runCustomStep(step) {",
      `  spawn(process.execPath, [${JSON.stringify(grandchildPath)}, step, ${JSON.stringify(String(port))}], { stdio: "ignore" });`,
      `  const s = createConnection({ host: "127.0.0.1", port: ${String(port)} }, () => {`,
      '    s.write(JSON.stringify({ role: "child", step, pid: process.pid }) + "\\n");',
      "  });",
      '  s.on("error", () => {});',
      "}",
      "",
    ].join("\n"),
    "utf8",
  );
  return pathToFileURL(holdModulePath).href;
}

async function runStopSignalScenario(isolated: IsolatedPushRepo, stopSignal: "SIGTERM" | "SIGINT") {
  const entryExists = await copyRealCheckPushModules(isolated.repoDir);
  const { server, port, registered, readyPromise } = await startHoldRegistryServer();
  try {
    const href = await writeHoldCustomModule(isolated.runRoot, port);
    const holdPlan = {
      unused: { kind: "custom-module", href },
      "typecheck-root": { kind: "custom-module", href },
    } as const;
    await writeFile(join(isolated.probeDir, "plan.json"), `${JSON.stringify(holdPlan)}\n`, "utf8");
    await writeFile(join(isolated.probeDir, "invocations.jsonl"), "", "utf8");
    await writeFile(join(isolated.probeDir, "pnpm-calls.jsonl"), "", "utf8");
    await mkdir(join(isolated.runRoot, "home"), { recursive: true });

    const child = spawn(process.execPath, ["tools/quality/push/check-push.ts"], {
      cwd: isolated.repoDir,
      env: buildIsolatedEnv(isolated),
      stdio: ["ignore", "pipe", "pipe"],
    });
    const closePromise = new Promise<{ exitCode: number | null; exitSignal: NodeJS.Signals | null }>((res, rej) => {
      child.on("error", rej);
      child.on("close", (code, sig) => {
        res({ exitCode: code, exitSignal: sig });
      });
    });
    if (entryExists) {
      await Promise.race([readyPromise, closePromise]);
      child.kill(stopSignal);
    }
    const { exitCode, exitSignal } = await closePromise;
    return {
      entryExists,
      exitCode,
      exitSignal,
      registeredRoles: registered.map((r) => `${r.step}:${r.role}`).sort(),
      survivingPids: registered.map((r) => r.pid).filter((pid) => isPidAlive(pid)),
    };
  } finally {
    forceKillPids(registered.map((r) => r.pid));
    await new Promise<void>((res) => {
      server.close(() => {
        res();
      });
    });
  }
}

it("单子第 5 条：借用别处依赖的 git worktree 工作目录里直接跑 node tools/quality/push/check-push.ts，外部依赖一个字不变", async () => {
  const isolated = await prepareIsolatedRun(suite, { ownNodeModulesCopy: true });
  const donorNm = join(isolated.runRoot, "local-nm");
  const worktreeDir = join(isolated.runRoot, "borrowed-worktree");
  const gitEnv = { HOME: join(isolated.runRoot, "home"), PATH: isolated.suite.binDir };
  await mkdir(gitEnv.HOME, { recursive: true });
  await runRealGit(isolated.suite.realGitPath, isolated.repoDir, ["worktree", "add", "-q", "-b", "chore/wt-borrow", worktreeDir, "HEAD"], gitEnv);
  await symlink(donorNm, join(worktreeDir, "node_modules"), "dir");
  await writeFile(join(worktreeDir, "packages/sample/src/changed.ts"), "export const changedValue = 42;\n", "utf8");

  const beforeSnap = await snapshotTree(donorNm);
  const result = await runCheckPush(isolated, { cwd: worktreeDir });
  const afterSnap = await snapshotTree(donorNm);
  const linkStat = await lstat(join(worktreeDir, "node_modules"));

  expect(result.entryExists, "缺少 tools/quality/push/check-push.ts").toBe(true);
  expect(result.pnpmCalls).toEqual([]);
  expect(result.exitCode, result.output).toBe(0);
  expect([...new Set(result.invocations.map((i) => i.step))].sort()).toEqual([...ALL_STEPS].sort());
  expect(linkStat.isSymbolicLink()).toBe(true);
  expect(await readlink(join(worktreeDir, "node_modules"))).toBe(donorNm);
  expect(afterSnap).toEqual(beforeSnap);
});

it("套在外层排队入口里跑时：子步骤继承环境变量、不起第二层排队，退出码与报出的毛病原样传出来", async () => {
  const isolated = await prepareIsolatedRun(suite);
  const wrapperPath = join(isolated.runRoot, "fake-outer-queue.mjs");
  await writeExecutableScript(
    wrapperPath,
    [
      "#!/usr/bin/env node",
      'import { spawn } from "node:child_process";',
      "const [bin, ...args] = process.argv.slice(2);",
      'const env = { ...process.env, ORCA_TEST_OUTER_QUEUE_TOKEN: "outer-slot-7" };',
      'const child = spawn(bin, args, { stdio: "inherit", env });',
      'child.on("close", (code, sig) => { process.exit(code ?? (sig ? 128 : 1)); });',
      "",
    ].join("\n"),
  );

  const green = await runCheckPush(isolated, {
    wrapperCommand: [process.execPath, wrapperPath, process.execPath, "tools/quality/push/check-push.ts"],
  });
  expect(green.entryExists, "缺少 tools/quality/push/check-push.ts").toBe(true);
  expect(green.exitCode, green.output).toBe(0);
  expect(green.invocations.every((i) => i.outerQueueToken === "outer-slot-7")).toBe(true);

  const failurePlan = {
    layout: { kind: "exit", code: 1, message: "tools/foo.ts:1:1 OUTER_QUEUE_LAYOUT_ERR" },
    deps: { kind: "exit", code: 2, message: "apps/cli/src/x.ts:3:1 OUTER_QUEUE_DEPS_ERR" },
  } as const;
  const directRed = await runCheckPush(isolated, { plan: failurePlan });
  const queuedRed = await runCheckPush(isolated, {
    plan: failurePlan,
    wrapperCommand: [process.execPath, wrapperPath, process.execPath, "tools/quality/push/check-push.ts"],
  });
  expect(queuedRed.exitCode).not.toBe(0);
  expect(queuedRed.exitCode).toBe(directRed.exitCode);
  expect(queuedRed.output).toContain("OUTER_QUEUE_LAYOUT_ERR");
  expect(queuedRed.output).toContain("OUTER_QUEUE_DEPS_ERR");
  expect([...detectReportedFailedSteps(queuedRed.output)].sort()).toEqual(["deps", "layout"]);
});

it.each(["SIGTERM", "SIGINT"] as const)(
  "外面发 %s 叫停时，check-push 起的子进程连同孙进程全部收掉，不留后台进程",
  async (sig) => {
    const isolated = await prepareIsolatedRun(suite);
    const outcome = await runStopSignalScenario(isolated, sig);
    expect(outcome.entryExists, "缺少 tools/quality/push/check-push.ts").toBe(true);
    expect(outcome.registeredRoles).toEqual([
      "typecheck-root:child",
      "typecheck-root:grandchild",
      "unused:child",
      "unused:grandchild",
    ]);
    expect(outcome.exitCode === 0 && outcome.exitSignal === null).toBe(false);
    expect(outcome.survivingPids).toEqual([]);
  },
);
