import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { resolveAndClampRequestedSlots } from "./test-concurrency-global-setup.ts";
import {
  acquireDeviceQuota,
  formatWaitingNotice,
  isProcessAlive,
} from "./test-concurrency-quota.ts";

const tempDirs: string[] = [];

function createTempStateDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "orca-concurrency-quota-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir !== undefined) rmSync(dir, { recursive: true, force: true });
  }
});

describe("isProcessAlive 与 formatWaitingNotice", () => {
  it("识别当前进程活着、非正整数 PID 为死进程", () => {
    expect(isProcessAlive(process.pid)).toBe(true);
    expect(isProcessAlive(0)).toBe(false);
    expect(isProcessAlive(-1)).toBe(false);
  });

  it("等待提示点名所有占着名额的 PID 和名额数", () => {
    const notice = formatWaitingNotice({
      requestedSlots: 2,
      maxDeviceSlots: 4,
      usedSlots: 4,
      holders: [
        { leaseId: "l1", pid: 41001, slots: 2, acquiredAt: 1, label: "suite-a" },
        { leaseId: "l2", pid: 41002, slots: 2, acquiredAt: 2, label: "suite-b" },
      ],
    });
    expect(notice).toContain("41001");
    expect(notice).toContain("41002");
    expect(notice).toContain("4");
  });
});

it("acquireDeviceQuota：名额占满时排队并点名所有占着名额的 PID，前序释放后立刻拿到名额", async () => {
  const stateDir = createTempStateDir();
  const alivePids = new Set<number>([1001, 1002, 1003]);
  const notices: string[] = [];
  const isPidAlive = (pid: number): boolean => alivePids.has(pid);

  const first = await acquireDeviceQuota({
    stateDir,
    requestedSlots: 2,
    maxDeviceSlots: 4,
    pid: 1001,
    label: "suite-a",
    isPidAlive,
    writeNotice: (text) => { notices.push(text); },
  });
  const second = await acquireDeviceQuota({
    stateDir,
    requestedSlots: 2,
    maxDeviceSlots: 4,
    pid: 1002,
    label: "suite-b",
    isPidAlive,
    writeNotice: (text) => { notices.push(text); },
  });

  let waitCalls = 0;
  const third = await acquireDeviceQuota({
    stateDir,
    requestedSlots: 2,
    maxDeviceSlots: 4,
    pid: 1003,
    label: "suite-c",
    isPidAlive,
    writeNotice: (text) => { notices.push(text); },
    waitNextTurn: () => {
      waitCalls += 1;
      if (waitCalls === 1) {
        first.release();
        first.release();
      }
      return Promise.resolve();
    },
  });

  expect(waitCalls).toBe(1);
  expect(notices).toHaveLength(1);
  expect(notices[0]).toContain("1001");
  expect(notices[0]).toContain("1002");
  expect(third.lease.pid).toBe(1003);
  expect(third.lease.slots).toBe(2);

  second.release();
  third.release();
});

it("acquireDeviceQuota：自动清理已死进程的孤儿名额并允许新运行立即通过", async () => {
  const stateDir = createTempStateDir();
  const alivePids = new Set<number>([2001, 2002]);
  const isPidAlive = (pid: number): boolean => alivePids.has(pid);

  await acquireDeviceQuota({
    stateDir,
    requestedSlots: 2,
    maxDeviceSlots: 2,
    pid: 2001,
    isPidAlive,
  });

  // 模拟 2001 被强杀未调用 release
  alivePids.delete(2001);

  const notices: string[] = [];
  const next = await acquireDeviceQuota({
    stateDir,
    requestedSlots: 2,
    maxDeviceSlots: 2,
    pid: 2002,
    isPidAlive,
    writeNotice: (text) => { notices.push(text); },
    waitNextTurn: () => {
      throw new Error("孤儿名额应被直接回收，不应进入等待");
    },
  });

  expect(notices).toEqual([]);
  expect(next.lease.pid).toBe(2002);
  next.release();
});

it("acquireDeviceQuota：自动回收死进程遗留的互斥锁目录与损坏的账本文件", async () => {
  const stateDir = createTempStateDir();
  const quotaDir = join(stateDir, "test-concurrency");
  const lockDir = join(quotaDir, "quota.lock");
  mkdirSync(lockDir, { recursive: true });
  writeFileSync(
    join(lockDir, "owner.toml"),
    "pid = 99999\nacquired_at = 1\n",
    "utf8",
  );
  writeFileSync(join(quotaDir, "leases.toml"), "version = [broken", "utf8");

  const notices: string[] = [];
  const handle = await acquireDeviceQuota({
    stateDir,
    requestedSlots: 1,
    maxDeviceSlots: 2,
    pid: 3001,
    isPidAlive: (pid) => pid === 3001,
    writeNotice: (text) => { notices.push(text); },
    waitNextTurn: () => Promise.resolve(),
  });

  expect(handle.lease.pid).toBe(3001);
  expect(notices.some((line) => line.includes("损坏"))).toBe(true);
  handle.release();
});

describe("resolveAndClampRequestedSlots", () => {
  function resolveWith(options: { readonly maxWorkers: number; readonly fileCount: number; readonly watch?: boolean }) {
    const unitProject = { config: { maxWorkers: options.maxWorkers } };
    const e2eProject = { config: { maxWorkers: options.maxWorkers } };
    const vitest = {
      config: { maxWorkers: options.maxWorkers, watch: options.watch ?? false },
      projects: [unitProject, e2eProject],
      state: { getPaths: () => Array<string>(options.fileCount).fill("probe.test.ts") },
    };
    const notices: string[] = [];
    const slots = resolveAndClampRequestedSlots({ config: unitProject.config, vitest }, 2, 4, (text) => {
      notices.push(text);
    });
    return { slots, limits: [vitest, unitProject, e2eProject].map(({ config }) => config.maxWorkers), notices };
  }

  it("请求的 maxWorkers 和文件数都超过同设备上限时，同步封顶 vitest 与所有子工程配置并提示", () => {
    const { slots, limits, notices } = resolveWith({ maxWorkers: 8, fileCount: 5 });
    expect(slots).toBe(4);
    expect(limits).toEqual([4, 4, 4]);
    expect(notices).toHaveLength(1);
    expect(notices[0]).toContain("8");
    expect(notices[0]).toContain("4");
  });

  it("文件数比请求的少时，vitest 与所有子工程一起压到文件数，不输出封顶提示", () => {
    expect(resolveWith({ maxWorkers: 8, fileCount: 3 })).toEqual({ slots: 3, limits: [3, 3, 3], notices: [] });
  });

  it("请求的 maxWorkers 不超过文件数和同设备上限时保持原值且不输出提示", () => {
    expect(resolveWith({ maxWorkers: 2, fileCount: 3 })).toEqual({ slots: 2, limits: [2, 2, 2], notices: [] });
  });

  it("监视模式不看文件数，照请求的要", () => {
    expect(resolveWith({ maxWorkers: 2, fileCount: 1, watch: true })).toEqual({ slots: 2, limits: [2, 2, 2], notices: [] });
  });

  it("清单是空的时不看文件数，照请求的要", () => {
    expect(resolveWith({ maxWorkers: 2, fileCount: 0 })).toEqual({ slots: 2, limits: [2, 2, 2], notices: [] });
  });
});
