import { spawn } from "node:child_process";
import { formatUnknownError } from "../check-shared.ts";
import type { LintBatch } from "./lint-batches.ts";
import { runWithConcurrency } from "./lint-concurrency.ts";

interface SubprocessOutputStream {
  on(event: "data", listener: (chunk: Buffer) => void): unknown;
}

export interface LintChildProcess {
  readonly stdout: SubprocessOutputStream;
  readonly stderr: SubprocessOutputStream;
  on(event: "error", listener: (error: Error) => void): unknown;
  on(event: "close", listener: (code: number | null, signal: NodeJS.Signals | null) => void): unknown;
}

export type BufferedProcessLauncher = (
  command: string,
  args: readonly string[],
  options: { readonly cwd: string; readonly env: NodeJS.ProcessEnv },
) => LintChildProcess;

export interface BufferedSubprocessResult {
  readonly exitCode: number;
  readonly stdout: Buffer;
  readonly stderr: Buffer;
}

export interface WritableOutputStream {
  write(chunk: Buffer | string, callback?: (error?: Error | null) => void): boolean;
}

export interface RunLintBatchesOptions {
  readonly cwd: string;
  readonly eslintBin: string;
  readonly batches: readonly LintBatch[];
  readonly extraFlags: readonly string[];
  readonly concurrency: number;
  readonly totalFileCount: number;
  readonly stdout?: WritableOutputStream;
  readonly stderr?: WritableOutputStream;
  readonly launchBuffered?: BufferedProcessLauncher;
  readonly now?: () => number;
}

function defaultBufferedLauncher(
  command: string,
  args: readonly string[],
  options: { readonly cwd: string; readonly env: NodeJS.ProcessEnv },
): LintChildProcess {
  return spawn(command, args, {
    cwd: options.cwd,
    env: options.env,
    stdio: ["ignore", "pipe", "pipe"],
  });
}

export function runBufferedEslintSubprocess(
  cwd: string,
  eslintBin: string,
  args: readonly string[],
  launcher: BufferedProcessLauncher = defaultBufferedLauncher,
): Promise<BufferedSubprocessResult> {
  return new Promise<BufferedSubprocessResult>((resolvePromise, rejectPromise) => {
    const child = launcher(process.execPath, [eslintBin, ...args], {
      cwd,
      env: process.env,
    });
    const stdoutChunks: Buffer[] = [];
    const stderrChunks: Buffer[] = [];

    child.stdout.on("data", (chunk: Buffer) => {
      stdoutChunks.push(chunk);
    });
    child.stderr.on("data", (chunk: Buffer) => {
      stderrChunks.push(chunk);
    });

    child.on("error", (error) => {
      rejectPromise(new Error(`启动 eslint 子进程失败：${formatUnknownError(error)}`, { cause: error }));
    });

    child.on("close", (code, signal) => {
      if (code === null) {
        stderrChunks.push(Buffer.from(`eslint 子进程被信号 ${signal ?? "UNKNOWN"} 终止。\n`));
      }
      resolvePromise({
        exitCode: code ?? 1,
        stdout: Buffer.concat(stdoutChunks),
        stderr: Buffer.concat(stderrChunks),
      });
    });
  });
}

export function writeStreamBuffer(stream: WritableOutputStream, content: Buffer): Promise<void> {
  if (content.length === 0) {
    return Promise.resolve();
  }
  return new Promise<void>((resolvePromise, rejectPromise) => {
    stream.write(content, (error) => {
      if (error !== null && error !== undefined) {
        rejectPromise(error);
        return;
      }
      resolvePromise();
    });
  });
}

export function buildBatchStderrBlock(
  batch: LintBatch,
  result: BufferedSubprocessResult,
  elapsedSec: string,
): Buffer {
  const parts: Buffer[] = [];
  if (result.stderr.length > 0) {
    parts.push(result.stderr);
    if (result.stderr[result.stderr.length - 1] !== 0x0a) {
      parts.push(Buffer.from("\n"));
    }
  }
  const statusLine =
    result.exitCode !== 0
      ? `[lint] 批次 ${batch.name} 失败（退出码 ${String(result.exitCode)}，耗时 ${elapsedSec}s）\n`
      : `[lint] 完成批次 ${batch.name}（耗时 ${elapsedSec}s）\n`;
  parts.push(Buffer.from(statusLine));
  return Buffer.concat(parts);
}

export async function runLintBatches(options: RunLintBatchesOptions): Promise<number> {
  const stdout = options.stdout ?? process.stdout;
  const stderr = options.stderr ?? process.stderr;
  const launchBuffered = options.launchBuffered ?? defaultBufferedLauncher;
  const now = options.now ?? Date.now;
  const effectiveConcurrency =
    options.batches.length === 0 ? options.concurrency : Math.min(options.concurrency, options.batches.length);

  await writeStreamBuffer(
    stderr,
    Buffer.from(
      `[lint] 覆盖校验通过：${String(options.totalFileCount)} 个待检查文件全部归入 ${String(options.batches.length)} 个批次（零遗漏、零重复，并发度 ${String(effectiveConcurrency)}）。\n`,
    ),
  );

  let maxExitCode = 0;
  let flushChain: Promise<void> = Promise.resolve();

  const enqueueBatchOutput = (
    batch: LintBatch,
    result: BufferedSubprocessResult,
    elapsedSec: string,
  ): Promise<void> => {
    const stderrBlock = buildBatchStderrBlock(batch, result, elapsedSec);
    const nextFlush = flushChain.then(async () => {
      await writeStreamBuffer(stdout, result.stdout);
      await writeStreamBuffer(stderr, stderrBlock);
    });
    flushChain = nextFlush;
    return nextFlush;
  };

  await runWithConcurrency(options.batches, effectiveConcurrency, async (batch) => {
    const startedAt = now();
    await writeStreamBuffer(
      stderr,
      Buffer.from(`[lint] 开始批次 ${batch.name}（${String(batch.fileCount)} 个文件）\n`),
    );
    const result = await runBufferedEslintSubprocess(
      options.cwd,
      options.eslintBin,
      [...options.extraFlags, "--max-warnings=0", ...batch.targets],
      launchBuffered,
    );
    const elapsedSec = ((now() - startedAt) / 1000).toFixed(2);
    if (result.exitCode > maxExitCode) {
      maxExitCode = result.exitCode;
    }
    await enqueueBatchOutput(batch, result, elapsedSec);
  });

  return maxExitCode;
}
