import { expect, it } from "vitest";

// 验收 #1052 标准 4（角标降级与页面标题计数）。活跃上报见同目录 alerts.presence-1052.test.ts。
// 被测模块 apps/board/src/alerts/push-badge.ts，约定导出（测试只按这些名字黑盒调用）：
//   interface BadgeHostLike { setAppBadge?(count: number): Promise<void>; clearAppBadge?(): Promise<void>; setTitle?(title: string): void }
//   syncBoardUnreadBadge(totalUnread: number, host?: BadgeHostLike): Promise<void>
//     total > 0 → setAppBadge(total)，标题 "(N) orca-board"；total <= 0 → clearAppBadge()，标题恢复 "orca-board"；
//     接口缺失、同步抛错或异步拒绝都静默吞掉，标题照常更新；不传 host 时用当前全局（页面或 Service Worker 里都可能没有 document），也不许抛错。
// 这份在 Node 环境跑：没有 document，navigator 上也没有 setAppBadge，正好模拟“宿主什么都不支持”。

const loadBadge = () => import("./push-badge.ts");

type BadgeMode = "supported" | "missing" | "rejects" | "throws";

// 角标替身用普通函数而不是 vi.fn：vi.fn 会给返回的 Promise 挂上处理，掩盖实现漏接的拒绝。
function createBadgeHost(mode: BadgeMode) {
  const titles: string[] = [];
  const badgeCounts: number[] = [];
  let clears = 0;
  const outcome = (): Promise<void> => {
    if (mode === "throws") throw new Error("badging threw");
    return mode === "rejects" ? Promise.reject(new Error("badging rejected")) : Promise.resolve();
  };
  const setAppBadge = (count: number): Promise<void> => { badgeCounts.push(count); return outcome(); };
  const clearAppBadge = (): Promise<void> => { clears += 1; return outcome(); };
  const setTitle = (title: string): void => { titles.push(title); };
  const host = mode === "missing" ? { setTitle } : { setAppBadge, clearAppBadge, setTitle };
  return { host, titles, badgeCounts, clearCount: () => clears };
}

function watchUnhandledRejections(): { readonly reasons: unknown[]; stop(): void } {
  const reasons: unknown[] = [];
  const listener = (reason: unknown): void => { reasons.push(reason); };
  const nodeProcess: unknown = Reflect.get(globalThis, "process");
  const on: unknown = typeof nodeProcess === "object" && nodeProcess !== null ? Reflect.get(nodeProcess, "on") : undefined;
  const off: unknown = typeof nodeProcess === "object" && nodeProcess !== null ? Reflect.get(nodeProcess, "off") : undefined;
  if (typeof on !== "function" || typeof off !== "function") throw new Error("test runner must expose process.on/off");
  Reflect.apply(on, nodeProcess, ["unhandledRejection", listener]);
  return { reasons, stop: () => { Reflect.apply(off, nodeProcess, ["unhandledRejection", listener]); } };
}

/** 让出一个真正的宏任务：之前排队的微任务跑完，Node 也已派发未处理的拒绝。 */
function nextMacrotask(): Promise<void> {
  const channel = new MessageChannel();
  return new Promise<void>((resolve) => {
    channel.port1.onmessage = () => { channel.port1.close(); resolve(); };
    channel.port2.postMessage(undefined);
  });
}

it("AC4 角标：有待处理时设角标并给标题加 (N) 前缀，数字随总数增减，清零时清角标并恢复标题", async () => {
  const { syncBoardUnreadBadge } = await loadBadge();
  const fake = createBadgeHost("supported");

  await syncBoardUnreadBadge(3, fake.host);
  expect(fake.badgeCounts).toEqual([3]);
  expect(fake.titles.at(-1)).toBe("(3) orca-board");

  await syncBoardUnreadBadge(5, fake.host);
  expect(fake.badgeCounts).toEqual([3, 5]);
  expect(fake.titles.at(-1)).toBe("(5) orca-board");

  await syncBoardUnreadBadge(0, fake.host);
  expect(fake.clearCount()).toBe(1);
  expect(fake.badgeCounts).toEqual([3, 5]);
  expect(fake.titles.at(-1)).toBe("orca-board");
});

it.each([
  { label: "没有 Badging API", mode: "missing" },
  { label: "角标接口异步拒绝", mode: "rejects" },
  { label: "角标接口同步抛错", mode: "throws" },
] as const)("AC4 角标：$label 时静默降级，不抛错、不留未处理的拒绝，标题计数照常增减与清零", async ({ mode }) => {
  const { syncBoardUnreadBadge } = await loadBadge();
  const fake = createBadgeHost(mode);
  const watcher = watchUnhandledRejections();

  await expect(syncBoardUnreadBadge(2, fake.host)).resolves.toBeUndefined();
  expect(fake.titles.at(-1)).toBe("(2) orca-board");
  await expect(syncBoardUnreadBadge(0, fake.host)).resolves.toBeUndefined();
  expect(fake.titles.at(-1)).toBe("orca-board");
  await nextMacrotask();
  watcher.stop();

  expect(watcher.reasons).toEqual([]);
});

it("AC4 角标：负数按 0 处理，清角标而不是设负数", async () => {
  const { syncBoardUnreadBadge } = await loadBadge();
  const fake = createBadgeHost("supported");

  await syncBoardUnreadBadge(-2, fake.host);

  expect(fake.badgeCounts).toEqual([]);
  expect(fake.clearCount()).toBe(1);
  expect(fake.titles.at(-1)).toBe("orca-board");
});

it("AC4 角标：不传宿主时用当前全局，没有 document、也没有 Badging API 时不抛错", async () => {
  const { syncBoardUnreadBadge } = await loadBadge();

  await expect(syncBoardUnreadBadge(4)).resolves.toBeUndefined();
  await expect(syncBoardUnreadBadge(0)).resolves.toBeUndefined();
});
