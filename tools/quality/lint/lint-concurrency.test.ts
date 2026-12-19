import { expect, it } from "vitest";
import {
  LINT_CONCURRENCY_ENV,
  MAX_DEFAULT_LINT_CONCURRENCY,
  computeDefaultLintConcurrency,
  resolveLintConcurrency,
  runWithConcurrency,
} from "./lint-concurrency.ts";

interface Deferred {
  readonly promise: Promise<void>;
  readonly resolve: () => void;
}

function makeDeferred(): Deferred {
  let resolveFn: () => void = () => undefined;
  const promise = new Promise<void>((res) => {
    resolveFn = res;
  });
  return { promise, resolve: resolveFn };
}

it("computeDefaultLintConcurrency 根据 CPU 核数夹在 1–3 之间", () => {
  expect(MAX_DEFAULT_LINT_CONCURRENCY).toBe(3);
  expect(computeDefaultLintConcurrency(0)).toBe(1);
  expect(computeDefaultLintConcurrency(-2)).toBe(1);
  expect(computeDefaultLintConcurrency(Number.NaN)).toBe(1);
  expect(computeDefaultLintConcurrency(1)).toBe(1);
  expect(computeDefaultLintConcurrency(2)).toBe(2);
  expect(computeDefaultLintConcurrency(3)).toBe(3);
  expect(computeDefaultLintConcurrency(4)).toBe(3);
  expect(computeDefaultLintConcurrency(18)).toBe(3);
});

it("resolveLintConcurrency 支持未设置默认、合法正整数覆写，并拒绝 0/负数/空串/非数字", () => {
  expect(resolveLintConcurrency(undefined, 8)).toEqual({ ok: true, concurrency: 3 });
  expect(resolveLintConcurrency(undefined, 2)).toEqual({ ok: true, concurrency: 2 });
  expect(resolveLintConcurrency("1", 8)).toEqual({ ok: true, concurrency: 1 });
  expect(resolveLintConcurrency(" 2 ", 8)).toEqual({ ok: true, concurrency: 2 });
  expect(resolveLintConcurrency("4", 2)).toEqual({ ok: true, concurrency: 4 });

  for (const invalid of ["0", "-1", "", "   ", "abc", "1.5", "01", "2x", "99999999999999999999999"]) {
    const resolved = resolveLintConcurrency(invalid, 8);
    expect(resolved.ok, `预期 ${invalid} 非法`).toBe(false);
    expect(resolved.ok ? 0 : resolved.exitCode).toBe(2);
    expect(resolved.ok ? "" : resolved.message).toContain(LINT_CONCURRENCY_ENV);
  }
});

it("runWithConcurrency 控制并发上限、处理空列表并串行运行 concurrency=1", async () => {
  await runWithConcurrency([], 3, async () => {
    await Promise.resolve();
  });

  const gates = [0, 1, 2, 3, 4].map(() => makeDeferred());
  const startedSignals = [0, 1, 2, 3, 4].map(() => makeDeferred());
  const started: number[] = [];
  let active = 0;
  let peak = 0;

  const done = runWithConcurrency([0, 1, 2, 3, 4], 2, async (idx) => {
    started.push(idx);
    startedSignals[idx]?.resolve();
    active += 1;
    peak = Math.max(peak, active);
    await gates[idx]?.promise;
    active -= 1;
  });

  await Promise.all([startedSignals[0]?.promise, startedSignals[1]?.promise]);
  expect(started).toEqual([0, 1]);
  expect(peak).toBe(2);

  gates[0]?.resolve();
  await startedSignals[2]?.promise;
  expect(started).toEqual([0, 1, 2]);
  expect(peak).toBe(2);

  for (const gate of gates.slice(1)) {
    gate.resolve();
  }
  await done;
  expect(started).toEqual([0, 1, 2, 3, 4]);
  expect(peak).toBe(2);

  const serialOrder: number[] = [];
  let serialActive = 0;
  let serialPeak = 0;
  await runWithConcurrency([10, 20, 30], 1, async (item) => {
    serialActive += 1;
    serialPeak = Math.max(serialPeak, serialActive);
    serialOrder.push(item);
    await Promise.resolve();
    serialActive -= 1;
  });
  expect(serialOrder).toEqual([10, 20, 30]);
  expect(serialPeak).toBe(1);
});

it("runWithConcurrency 在收到 NaN、非有限数或小于 1 的并发度时直接抛错", async () => {
  for (const invalid of [Number.NaN, 0, -1, Number.NEGATIVE_INFINITY, Number.POSITIVE_INFINITY]) {
    await expect(
      runWithConcurrency([], invalid, async () => {
        await Promise.resolve();
      }),
    ).rejects.toThrow(RangeError);
  }
});

it("runWithConcurrency 出异常后不再取新批，等在跑任务完成后抛出首个异常", async () => {
  const gates = [0, 1, 2, 3].map(() => makeDeferred());
  const startedSignals = [0, 1].map(() => makeDeferred());
  const started: number[] = [];
  const finished: number[] = [];
  const boom = new Error("batch-0 failed");
  let runnerSettled = false;

  const done = runWithConcurrency([0, 1, 2, 3], 2, async (idx) => {
    started.push(idx);
    startedSignals[idx]?.resolve();
    await gates[idx]?.promise;
    if (idx === 0) {
      throw boom;
    }
    finished.push(idx);
  }).finally(() => {
    runnerSettled = true;
  });

  await Promise.all([startedSignals[0]?.promise, startedSignals[1]?.promise]);
  gates[0]?.resolve();

  // 确认 batch-0 失败后 runner 仍在等 batch-1 结束，且未启动 batch-2 / batch-3。
  await Promise.resolve();
  expect(runnerSettled).toBe(false);
  expect(started).toEqual([0, 1]);

  gates[1]?.resolve();
  await expect(done).rejects.toBe(boom);
  expect(started).toEqual([0, 1]);
  expect(finished).toEqual([1]);
});
