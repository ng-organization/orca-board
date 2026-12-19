import { formatUnknownError } from "../check-shared.ts";

export const LINT_CONCURRENCY_ENV = "ORCA_LINT_CONCURRENCY";
export const MAX_DEFAULT_LINT_CONCURRENCY = 3;

const POSITIVE_INT_RE = /^[1-9]\d*$/u;

export type LintConcurrencyResolution =
  | { readonly ok: true; readonly concurrency: number }
  | { readonly ok: false; readonly exitCode: number; readonly message: string };

export function computeDefaultLintConcurrency(cpuCount: number): number {
  const normalizedCpu = Number.isFinite(cpuCount) ? Math.floor(cpuCount) : 1;
  return Math.max(1, Math.min(MAX_DEFAULT_LINT_CONCURRENCY, normalizedCpu));
}

export function resolveLintConcurrency(
  rawValue: string | undefined,
  cpuCount: number,
): LintConcurrencyResolution {
  if (rawValue === undefined) {
    return { ok: true, concurrency: computeDefaultLintConcurrency(cpuCount) };
  }
  const trimmed = rawValue.trim();
  const parsed = POSITIVE_INT_RE.test(trimmed) ? Number(trimmed) : Number.NaN;
  if (!Number.isSafeInteger(parsed) || parsed < 1) {
    return {
      ok: false,
      exitCode: 2,
      message: `Lint 并发度配置错误：${LINT_CONCURRENCY_ENV}="${rawValue}" 无效，请设为正整数（例如 1、2、3）或取消设置以使用默认值。`,
    };
  }
  return { ok: true, concurrency: parsed };
}

interface ConcurrencyFailureState {
  failed: boolean;
  firstError: Error | undefined;
}

type WorkerOutcome = { readonly ok: true } | { readonly ok: false; readonly error: Error };

function normalizeThrownError(error: unknown): Error {
  return error instanceof Error ? error : new Error(formatUnknownError(error), { cause: error });
}

function recordFailure(state: ConcurrencyFailureState, error: Error): void {
  if (!state.failed) {
    state.failed = true;
    state.firstError = error;
  }
}

async function invokeWorkerSafely<T>(
  worker: (item: T) => Promise<void>,
  item: T,
): Promise<WorkerOutcome> {
  try {
    await worker(item);
    return { ok: true };
  } catch (error: unknown) {
    return { ok: false, error: normalizeThrownError(error) };
  }
}

export async function runWithConcurrency<T>(
  items: readonly T[],
  concurrency: number,
  worker: (item: T) => Promise<void>,
): Promise<void> {
  if (!Number.isFinite(concurrency) || concurrency < 1) {
    throw new RangeError(`并发度必须为不小于 1 的有限数，收到：${String(concurrency)}`);
  }
  if (items.length === 0) {
    return;
  }
  const limit = Math.min(Math.floor(concurrency), items.length);
  const state: ConcurrencyFailureState = { failed: false, firstError: undefined };
  let nextIndex = 0;

  async function runWorker(): Promise<void> {
    while (!state.failed) {
      const idx = nextIndex;
      if (idx >= items.length) {
        return;
      }
      nextIndex += 1;
      const item = items[idx];
      if (item === undefined) {
        continue;
      }
      const outcome = await invokeWorkerSafely(worker, item);
      if (!outcome.ok) {
        recordFailure(state, outcome.error);
        return;
      }
    }
  }

  const workers: Promise<void>[] = [];
  for (let i = 0; i < limit; i += 1) {
    workers.push(runWorker());
  }
  await Promise.all(workers);
  if (state.failed) {
    throw state.firstError ?? new Error("并发任务执行失败");
  }
}
