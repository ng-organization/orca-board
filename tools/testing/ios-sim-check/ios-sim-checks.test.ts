import { existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { DEFAULT_SERVER_PORT, resolveSystemHomeDir } from "@orca-board/host-runtime";
import { afterEach, describe, expect, it } from "vitest";
import {
  MANUAL_CHECK_ITEMS,
  evaluateLiveZoomCheck,
  evaluateQuoteMenuCheck,
  evaluateSample,
  evaluateZoomCheck,
  isComposerVisibleInViewport,
  rectsIntersect,
  type IosCheckSample,
} from "./ios-sim-checks.ts";
import { acquireSingletonLock, validateLoopbackUrl, validateOutDir } from "./ios-sim-env.ts";
import { onceAsync } from "./appium-safari-session.ts";
import { createCleanupCoordinator } from "./ios-sim-check.ts";
import { collectDescendantPidsPostOrder, isZombieStat, parsePsTable } from "./process-tree.ts";

const VALID_SAMPLE: IosCheckSample = {
  zoomCheck: {
    fontSizePx: 16,
    visualViewportScale: 1,
    keyboardVisible: true,
    composerRect: { x: 12, y: 340, width: 378, height: 44 },
    keyboardRect: { x: 0, y: 590, width: 402, height: 226 },
  },
  quoteMenuCheck: {
    menuItems: [{ label: "Copy", rect: { x: 20, y: 189, width: 68, height: 44 } }],
    quoteButtonRect: { x: 12, y: 663, width: 120, height: 44 },
    quotePreviewVisibleAfterTap: true,
  },
};

const tempDirs: string[] = [];
function makeTmp(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), `orca-ios-unit-${prefix}-`));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("ios-sim-checks 纯判定函数", () => {
  it("rectsIntersect 仅在正面积重叠时返回 true，贴边与零面积矩形均不相交", () => {
    const a = { x: 10, y: 10, width: 50, height: 40 };
    expect(rectsIntersect(a, { x: 60, y: 10, width: 50, height: 40 })).toBe(false);
    expect(rectsIntersect(a, { x: 10, y: 50, width: 50, height: 40 })).toBe(false);
    expect(rectsIntersect(a, { x: 20, y: 20, width: 0, height: 10 })).toBe(false);
    expect(rectsIntersect(a, { x: 20, y: 20, width: 10, height: 0 })).toBe(false);
    expect(rectsIntersect(a, { x: 59, y: 49, width: 50, height: 40 })).toBe(true);
  });

  it("evaluateZoomCheck 与 evaluateLiveZoomCheck 严格按各自坐标口径判定", () => {
    expect(evaluateZoomCheck({ ...VALID_SAMPLE.zoomCheck, visualViewportScale: 1.01, composerRect: { x: 12, y: 547, width: 378, height: 44 } }).status).toBe("pass");
    expect(evaluateZoomCheck({ ...VALID_SAMPLE.zoomCheck, fontSizePx: 15.9 }).status).toBe("fail");
    expect(evaluateZoomCheck({ ...VALID_SAMPLE.zoomCheck, keyboardVisible: false }).status).toBe("fail");
    expect(evaluateLiveZoomCheck({
      fontSizePx: 16, visualViewportScale: 1, keyboardVisible: true,
      composerRect: { x: 12, y: 350, width: 378, height: 44 }, viewportOffsetTop: 0, viewportHeight: 411,
    }).status).toBe("pass");
    expect(evaluateLiveZoomCheck({
      fontSizePx: 16, visualViewportScale: 1, keyboardVisible: true,
      composerRect: { x: 12, y: 380, width: 378, height: 44 }, viewportOffsetTop: 0, viewportHeight: 411,
    }).status).toBe("fail");
    expect(evaluateLiveZoomCheck({
      fontSizePx: 16, visualViewportScale: 1, keyboardVisible: true,
      composerRect: { x: 12, y: 10, width: 378, height: 44 }, viewportOffsetTop: 20, viewportHeight: 411,
    }).status).toBe("fail");
  });

  it("evaluateQuoteMenuCheck 拦截 0 个菜单项、任意相交项与预览条缺失", () => {
    expect(evaluateQuoteMenuCheck(VALID_SAMPLE.quoteMenuCheck).status).toBe("pass");
    expect(evaluateQuoteMenuCheck({ ...VALID_SAMPLE.quoteMenuCheck, menuItems: [] }).status).toBe("fail");
    expect(evaluateQuoteMenuCheck({ ...VALID_SAMPLE.quoteMenuCheck, menuItems: [{ label: "Empty", rect: { x: 12, y: 663, width: 0, height: 44 } }] }).status).toBe("pass");
    expect(evaluateQuoteMenuCheck({ ...VALID_SAMPLE.quoteMenuCheck, menuItems: [{ label: "Look Up", rect: { x: 100, y: 670, width: 80, height: 44 } }] }).status).toBe("fail");
    expect(evaluateQuoteMenuCheck({ ...VALID_SAMPLE.quoteMenuCheck, quotePreviewVisibleAfterTap: false }).status).toBe("fail");
  });

  it("isComposerVisibleInViewport 检查输入框非零尺寸且落在可视视口内", () => {
    expect(isComposerVisibleInViewport({ composerRect: { x: 12, y: 220, width: 850, height: 44 }, viewportOffsetTop: 0, viewportHeight: 292 })).toBe(true);
    expect(isComposerVisibleInViewport({ composerRect: { x: 12, y: 650, width: 378, height: 44 }, viewportOffsetTop: 0, viewportHeight: 714 })).toBe(true);
    expect(isComposerVisibleInViewport({ composerRect: { x: 12, y: 50, width: 378, height: 44 }, viewportOffsetTop: 100, viewportHeight: 411 })).toBe(false);
    expect(isComposerVisibleInViewport({ composerRect: { x: 12, y: 260, width: 850, height: 44 }, viewportOffsetTop: 0, viewportHeight: 292 })).toBe(false);
    expect(isComposerVisibleInViewport({ composerRect: { x: 12, y: 100, width: 0, height: 44 }, viewportOffsetTop: 0, viewportHeight: 292 })).toBe(false);
  });

  it("evaluateSample 汇总状态并保留主屏幕独立窗口 100dvh 核对项", () => {
    const report = evaluateSample(VALID_SAMPLE, "/tmp/demo-out");
    expect(report.status).toBe("pass");
    expect(report.manualCheckItems).toBe(MANUAL_CHECK_ITEMS);
    expect(report.manualCheckItems.some((item) => item.title.includes("100dvh"))).toBe(true);
  });
});

describe("ios-sim 并发清理协调", () => {
  it("createCleanupCoordinator 与 onceAsync 并发调用共用同一 Promise 且按 LIFO 只跑一次", async () => {
    let releaseFirst: (() => void) | undefined;
    const order: string[] = [];
    const slowCleanup = onceAsync(async () => {
      order.push("first-start");
      await new Promise<void>((res) => { releaseFirst = res; });
      order.push("first-done");
    });
    const coordinator = createCleanupCoordinator();
    coordinator.register(slowCleanup);
    coordinator.register(() => { order.push("second"); return Promise.resolve(); });

    let call1Settled = false;
    let repeatSettled = false;
    const call1 = coordinator.runAll();
    const call2 = coordinator.runAll();
    const directRepeat = slowCleanup();
    const trackedCall1 = call1.finally(() => { call1Settled = true; });
    const trackedRepeat = directRepeat.finally(() => { repeatSettled = true; });
    expect(call2).toBe(call1);
    await Promise.resolve();
    await Promise.resolve();
    expect(order).toEqual(["second", "first-start"]);
    expect(call1Settled).toBe(false);
    expect(repeatSettled).toBe(false);

    releaseFirst?.();
    await Promise.all([trackedCall1, call2, trackedRepeat]);
    expect(call1Settled).toBe(true);
    expect(repeatSettled).toBe(true);
    expect(order).toEqual(["second", "first-start", "first-done"]);
  });
});

describe("ios-sim-env 安全校验与单例锁", () => {
  it("validateOutDir 拒绝仓库内相对路径、..、符号链接、换大小写路径及交办人目录", () => {
    const base = makeTmp("repo-base");
    const repo = join(base, "my-repo");
    const external = join(base, "reports");
    mkdirSync(repo, { recursive: true });
    mkdirSync(external, { recursive: true });
    const linkIntoRepo = join(base, "link-to-repo");
    symlinkSync(repo, linkIntoRepo);

    expect(validateOutDir("sub/out", repo, repo, {}).ok).toBe(false);
    expect(validateOutDir("../my-repo/out", repo, external, {}).ok).toBe(false);
    expect(validateOutDir(join(linkIntoRepo, "out"), repo, base, {}).ok).toBe(false);
    const ownerDataDir = join(resolveSystemHomeDir(), ".local", "share", "orca-board");
    expect(validateOutDir(ownerDataDir, repo, base, {}).ok).toBe(false);
    expect(validateOutDir(external, repo, base, {}).ok).toBe(true);
  });

  it.skipIf(process.platform !== "darwin")("validateOutDir 在 macOS 大小写不敏感文件系统上拦截换大小写的仓库路径", () => {
    const base = makeTmp("repo-case");
    const repo = join(base, "my-repo");
    mkdirSync(repo, { recursive: true });
    expect(validateOutDir(join(dirname(repo), "MY-REPO", "out"), repo, base, {}).ok).toBe(false);
  });

  it("validateLoopbackUrl 拒绝 user@host、0.0.0.0、IPv4-mapped IPv6、file: 与交办人默认端口", () => {
    expect(validateLoopbackUrl("http://user:pass@127.0.0.1:18080/").ok).toBe(false);
    expect(validateLoopbackUrl("http://0.0.0.0:18080/").ok).toBe(false);
    expect(validateLoopbackUrl("http://[::ffff:127.0.0.1]:18080/").ok).toBe(false);
    expect(validateLoopbackUrl("file:///etc/passwd").ok).toBe(false);
    expect(validateLoopbackUrl("http://127.0.0.1.nip.io:18080/").ok).toBe(false);
    expect(validateLoopbackUrl(`http://127.0.0.1:${String(DEFAULT_SERVER_PORT)}/`).ok).toBe(false);
    expect(validateLoopbackUrl("http://127.0.0.1:18080/").ok).toBe(true);
    expect(validateLoopbackUrl("http://localhost:18080/").ok).toBe(true);
  });

  it("acquireSingletonLock 处理活进程互斥、空锁文件不误删、陈旧锁回收与核对 PID 释放", () => {
    const dir = makeTmp("lock");
    const lockPath = resolve(dir, "ios-sim-check.lock");
    const first = acquireSingletonLock({}, lockPath);
    expect(first.ok).toBe(true);
    if (!first.ok) return;
    expect(acquireSingletonLock({}, lockPath).ok).toBe(false);

    // 另一进程刚写进去不同 PID 时，release 不应误删他人锁
    writeFileSync(lockPath, "99999999\n", "utf8");
    first.lock.release();
    expect(existsSync(lockPath)).toBe(true);

    // 陈旧死 PID 可回收
    const reclaimed = acquireSingletonLock({}, lockPath);
    expect(reclaimed.ok).toBe(true);
    if (!reclaimed.ok) return;
    reclaimed.lock.release();
    expect(existsSync(lockPath)).toBe(false);

    // 空锁文件视为正被创建，不误删
    writeFileSync(lockPath, "", "utf8");
    expect(acquireSingletonLock({}, lockPath).ok).toBe(false);
    expect(existsSync(lockPath)).toBe(true);
  });
});

describe("process-tree 纯解析与后序收集", () => {
  it("parsePsTable 解析 ps -axo pid=,ppid=,stat=,lstart= 并跳过畸形行", () => {
    const sample = [
      "    1     0 Ss   Tue Dec  1 20:19:01 2026    ",
      "  100     1 S    Sun Dec 20 13:00:00 2026",
      "  200   100 Z    Sun Dec 20 13:00:01 2026",
      "bad line",
      "    0     0 S    Sun Dec 20 13:00:00 2026",
    ].join("\n");
    expect(parsePsTable(sample)).toEqual([
      { pid: 1, ppid: 0, stat: "Ss", lstart: "Tue Dec  1 20:19:01 2026" },
      { pid: 100, ppid: 1, stat: "S", lstart: "Sun Dec 20 13:00:00 2026" },
      { pid: 200, ppid: 100, stat: "Z", lstart: "Sun Dec 20 13:00:01 2026" },
    ]);
    expect(isZombieStat("Z")).toBe(true);
    expect(isZombieStat("Z+")).toBe(true);
    expect(isZombieStat("Ss")).toBe(false);
  });

  it("collectDescendantPidsPostOrder 叶子在前根在后、跳过僵尸并处理已孤儿化子孙", () => {
    const table = [
      { pid: 100, ppid: 1, stat: "S", lstart: "T1" },
      { pid: 200, ppid: 100, stat: "Ss", lstart: "T2" },
      { pid: 300, ppid: 200, stat: "S", lstart: "T3" },
      { pid: 400, ppid: 100, stat: "Z", lstart: "T4" },
      { pid: 500, ppid: 400, stat: "S", lstart: "T5" },
      { pid: 600, ppid: 1, stat: "Ss", lstart: "T6" },
      { pid: 700, ppid: 600, stat: "S", lstart: "T7" },
      { pid: 900, ppid: 1, stat: "S", lstart: "T9" },
    ];
    expect(collectDescendantPidsPostOrder(table, [100])).toEqual([300, 200, 100]);
    expect(collectDescendantPidsPostOrder(table, [100, 200, 600])).toEqual([300, 200, 100, 700, 600]);
  });

  it("collectDescendantPidsPostOrder 遇到循环 ppid 不会死循环", () => {
    const table = [
      { pid: 10, ppid: 20, stat: "S", lstart: "T1" },
      { pid: 20, ppid: 10, stat: "S", lstart: "T2" },
    ];
    const result = collectDescendantPidsPostOrder(table, [10]);
    expect([...result].sort((a, b) => a - b)).toEqual([10, 20]);
  });
});
