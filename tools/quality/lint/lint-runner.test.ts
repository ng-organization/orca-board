import { EventEmitter } from "node:events";
import { expect, it } from "vitest";
import type { LintBatch } from "./lint-batches.ts";
import {
  buildBatchStderrBlock,
  runBufferedEslintSubprocess,
  runLintBatches,
  writeStreamBuffer,
  type BufferedProcessLauncher,
  type LintChildProcess,
  type WritableOutputStream,
} from "./lint-runner.ts";

interface Deferred {
  readonly promise: Promise<void>;
  readonly resolve: () => void;
}

function makeDeferred(): Deferred {
  let resolveFn: () => void = () => undefined;
  const promise = new Promise<void>((res) => { resolveFn = res; });
  return { promise, resolve: resolveFn };
}

class FakeChildProcess extends EventEmitter implements LintChildProcess {
  readonly stdout = new EventEmitter();
  readonly stderr = new EventEmitter();
  emitStdout(text: string): void { this.stdout.emit("data", Buffer.from(text, "utf8")); }
  emitStderr(text: string): void { this.stderr.emit("data", Buffer.from(text, "utf8")); }
  emitClose(code: number | null, signal: NodeJS.Signals | null = null): void { this.emit("close", code, signal); }
  emitError(error: Error): void { this.emit("error", error); }
}

interface CaptureStream {
  readonly stream: WritableOutputStream;
  readonly writes: string[];
  text(): string;
}

function createCaptureStream(onWrite?: (text: string) => Promise<void> | Error | null): CaptureStream {
  const writes: string[] = [];
  const stream: WritableOutputStream = {
    write(chunk, callback) {
      const text = typeof chunk === "string" ? chunk : chunk.toString("utf8");
      writes.push(text);
      const outcome = onWrite?.(text) ?? null;
      if (outcome instanceof Promise) {
        outcome.then(
          () => { callback?.(null); },
          (err: unknown) => { callback?.(err instanceof Error ? err : new Error(String(err))); },
        );
      } else {
        callback?.(outcome);
      }
      return true;
    },
  };
  return { stream, writes, text: () => writes.join("") };
}

function makeBatch(name: string, targets: readonly string[]): LintBatch {
  return { name, targets, fileCount: targets.length };
}

it("runLintBatches 全部通过时返回 0 并输出校验头与每批完成状态", async () => {
  const calls: { readonly cmd: string; readonly cwd: string; readonly args: readonly string[] }[] = [];
  let tick = 1_000;
  const stdout = createCaptureStream();
  const stderr = createCaptureStream();
  const launchBuffered: BufferedProcessLauncher = (cmd, args, options) => {
    calls.push({ cmd, cwd: options.cwd, args });
    const child = new FakeChildProcess();
    queueMicrotask(() => {
      child.emitStdout(`out:${args[args.length - 1] ?? ""}\n`);
      child.emitClose(0);
    });
    return child;
  };
  const exitCode = await runLintBatches({
    cwd: "/repo",
    eslintBin: "/bin/eslint.js",
    batches: [makeBatch("alpha", ["apps/cli"]), makeBatch("beta", ["packages"])],
    extraFlags: ["--quiet"],
    concurrency: 2,
    totalFileCount: 5,
    stdout: stdout.stream,
    stderr: stderr.stream,
    launchBuffered,
    now: () => {
      tick += 500;
      return tick;
    },
  });
  expect(exitCode).toBe(0);
  expect(calls).toEqual([
    { cmd: process.execPath, cwd: "/repo", args: ["/bin/eslint.js", "--quiet", "--max-warnings=0", "apps/cli"] },
    { cmd: process.execPath, cwd: "/repo", args: ["/bin/eslint.js", "--quiet", "--max-warnings=0", "packages"] },
  ]);
  expect(stderr.text()).toContain("5 个待检查文件全部归入 2 个批次（零遗漏、零重复，并发度 2）");
  expect(stderr.text()).toContain("[lint] 完成批次 alpha（耗时 ");
  expect(stderr.text()).toContain("[lint] 完成批次 beta（耗时 ");
  expect(stdout.text()).toContain("out:apps/cli\n");
  expect(stdout.text()).toContain("out:packages\n");
});

it("runLintBatches 任一批失败时继续跑完其余批次并返回最大退出码", async () => {
  const exitCodes = [1, 3, 0];
  const stdout = createCaptureStream();
  const stderr = createCaptureStream();
  let spawnIdx = 0;
  const result = await runLintBatches({
    cwd: "/repo",
    eslintBin: "/bin/eslint.js",
    batches: [makeBatch("b0", ["t0"]), makeBatch("b1", ["t1"]), makeBatch("b2", ["t2"])],
    extraFlags: [],
    concurrency: 2,
    totalFileCount: 3,
    stdout: stdout.stream,
    stderr: stderr.stream,
    launchBuffered: () => {
      const code = exitCodes[spawnIdx] ?? 0;
      spawnIdx += 1;
      const child = new FakeChildProcess();
      queueMicrotask(() => {
        child.emitStderr(`err-code-${String(code)}\n`);
        child.emitClose(code);
      });
      return child;
    },
  });
  expect(result).toBe(3);
  expect(stderr.text()).toContain("[lint] 批次 b0 失败（退出码 1");
  expect(stderr.text()).toContain("[lint] 批次 b1 失败（退出码 3");
  expect(stderr.text()).toContain("[lint] 完成批次 b2");
});

it("runBufferedEslintSubprocess 与 runLintBatches 在信号终止时记为退出码 1 并记录信号名", async () => {
  const sigChild = new FakeChildProcess();
  const sigPromise = runBufferedEslintSubprocess("/repo", "/bin/eslint.js", ["a.ts"], () => sigChild);
  sigChild.emitStdout("partial");
  sigChild.emitClose(null, "SIGTERM");
  const sigResult = await sigPromise;
  expect(sigResult.exitCode).toBe(1);
  expect(sigResult.stdout.toString("utf8")).toBe("partial");
  expect(sigResult.stderr.toString("utf8")).toBe("eslint 子进程被信号 SIGTERM 终止。\n");

  const unknownChild = new FakeChildProcess();
  const unknownPromise = runBufferedEslintSubprocess("/repo", "/bin/eslint.js", ["b.ts"], () => unknownChild);
  unknownChild.emitClose(null, null);
  const unknownResult = await unknownPromise;
  expect(unknownResult.exitCode).toBe(1);
  expect(unknownResult.stderr.toString("utf8")).toBe("eslint 子进程被信号 UNKNOWN 终止。\n");

  const stdout = createCaptureStream();
  const stderr = createCaptureStream();
  const exitCode = await runLintBatches({
    cwd: "/repo",
    eslintBin: "/bin/eslint.js",
    batches: [makeBatch("sig", ["a.ts"])],
    extraFlags: [],
    concurrency: 1,
    totalFileCount: 1,
    stdout: stdout.stream,
    stderr: stderr.stream,
    launchBuffered: () => {
      const child = new FakeChildProcess();
      queueMicrotask(() => { child.emitClose(null, "SIGKILL"); });
      return child;
    },
  });
  expect(exitCode).toBe(1);
  expect(stderr.text()).toContain("eslint 子进程被信号 SIGKILL 终止。\n[lint] 批次 sig 失败（退出码 1");
});

it("runLintBatches 并发执行时按批次成块刷出 stdout 与 stderr，不穿插", async () => {
  const children: FakeChildProcess[] = [];
  const bothSpawned = makeDeferred();
  const releaseFirstStdout = makeDeferred();
  const firstStdoutEntered = makeDeferred();
  const stdout = createCaptureStream(async (text) => {
    if (text.includes("A-1\nA-2\n")) {
      firstStdoutEntered.resolve();
      await releaseFirstStdout.promise;
    }
  });
  const stderr = createCaptureStream();
  const done = runLintBatches({
    cwd: "/repo",
    eslintBin: "/bin/eslint.js",
    batches: [makeBatch("first", ["a"]), makeBatch("second", ["b"])],
    extraFlags: [],
    concurrency: 2,
    totalFileCount: 2,
    stdout: stdout.stream,
    stderr: stderr.stream,
    launchBuffered: () => {
      const child = new FakeChildProcess();
      children.push(child);
      if (children.length === 2) bothSpawned.resolve();
      return child;
    },
  });
  await bothSpawned.promise;
  const first = children[0];
  const second = children[1];
  first?.emitStdout("A-1\n");
  second?.emitStdout("B-1\n");
  first?.emitStderr("AE-1\n");
  second?.emitStderr("BE-1\n");
  first?.emitStdout("A-2\n");
  second?.emitStdout("B-2\n");
  first?.emitStderr("AE-2\n");
  second?.emitStderr("BE-2\n");
  first?.emitClose(0);
  await firstStdoutEntered.promise;
  second?.emitClose(0);
  releaseFirstStdout.resolve();
  expect(await done).toBe(0);
  expect(stdout.writes).toEqual(["A-1\nA-2\n", "B-1\nB-2\n"]);
  const stderrBlocks = stderr.writes.filter((chunk) => chunk.includes("AE-1") || chunk.includes("BE-1"));
  expect(stderrBlocks).toHaveLength(2);
  expect(stderrBlocks[0]).toMatch(/^AE-1\nAE-2\n\[lint\] 完成批次 first/u);
  expect(stderrBlocks[1]).toMatch(/^BE-1\nBE-2\n\[lint\] 完成批次 second/u);
});

it("buildBatchStderrBlock 在 stderr 末尾无换行时补换行，已有换行时不重复补", () => {
  const batch = makeBatch("fmt", ["src"]);
  expect(
    buildBatchStderrBlock(batch, { exitCode: 0, stdout: Buffer.alloc(0), stderr: Buffer.from("warn") }, "1.23").toString("utf8"),
  ).toBe("warn\n[lint] 完成批次 fmt（耗时 1.23s）\n");
  expect(
    buildBatchStderrBlock(batch, { exitCode: 2, stdout: Buffer.alloc(0), stderr: Buffer.from("err\n") }, "0.50").toString("utf8"),
  ).toBe("err\n[lint] 批次 fmt 失败（退出码 2，耗时 0.50s）\n");
  expect(
    buildBatchStderrBlock(batch, { exitCode: 0, stdout: Buffer.alloc(0), stderr: Buffer.alloc(0) }, "0.01").toString("utf8"),
  ).toBe("[lint] 完成批次 fmt（耗时 0.01s）\n");
});

it("writeStreamBuffer 对空 Buffer 直接完成，写出失败时抛出错误且 runLintBatches 停止启动新批次", async () => {
  const noop = createCaptureStream();
  await expect(writeStreamBuffer(noop.stream, Buffer.alloc(0))).resolves.toBeUndefined();
  expect(noop.writes).toEqual([]);
  const writeError = new Error("stdout broken pipe");
  const failingStdout = createCaptureStream((text) => (text.length > 0 ? writeError : null));
  const stderr = createCaptureStream();
  const startedBatches: string[] = [];
  await expect(
    runLintBatches({
      cwd: "/repo",
      eslintBin: "/bin/eslint.js",
      batches: [makeBatch("b1", ["a"]), makeBatch("b2", ["b"])],
      extraFlags: [],
      concurrency: 1,
      totalFileCount: 2,
      stdout: failingStdout.stream,
      stderr: stderr.stream,
      launchBuffered: (cmd, args) => {
        expect(cmd).toBe(process.execPath);
        startedBatches.push(args[args.length - 1] ?? "");
        const child = new FakeChildProcess();
        queueMicrotask(() => { child.emitStdout("output\n"); child.emitClose(0); });
        return child;
      },
    }),
  ).rejects.toBe(writeError);
  expect(startedBatches).toEqual(["a"]);
});

it("runBufferedEslintSubprocess 与 runLintBatches 正确传播子进程 error 事件和同步启动异常", async () => {
  const errChild = new FakeChildProcess();
  const errPromise = runBufferedEslintSubprocess("/repo", "/bin/eslint.js", ["a.ts"], () => errChild);
  errChild.emitError(new Error("ENOENT fake"));
  await expect(errPromise).rejects.toThrow("启动 eslint 子进程失败：ENOENT fake");
  const syncErr = new Error("EACCES sync");
  const stdout = createCaptureStream();
  const stderr = createCaptureStream();
  await expect(
    runLintBatches({
      cwd: "/repo",
      eslintBin: "/bin/eslint.js",
      batches: [makeBatch("boom", ["a.ts"])],
      extraFlags: [],
      concurrency: 1,
      totalFileCount: 1,
      stdout: stdout.stream,
      stderr: stderr.stream,
      launchBuffered: () => { throw syncErr; },
    }),
  ).rejects.toBe(syncErr);
});

it("runLintBatches 在批次列表为空且并发度合法时直接返回 0", async () => {
  const stdout = createCaptureStream();
  const stderr = createCaptureStream();
  const code = await runLintBatches({
    cwd: "/repo",
    eslintBin: "/bin/eslint.js",
    batches: [],
    extraFlags: [],
    concurrency: 2,
    totalFileCount: 0,
    stdout: stdout.stream,
    stderr: stderr.stream,
  });
  expect(code).toBe(0);
  expect(stderr.text()).toContain("0 个待检查文件全部归入 0 个批次（零遗漏、零重复，并发度 2）");
});
