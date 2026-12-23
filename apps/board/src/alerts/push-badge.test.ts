import { expect, it } from "vitest";
import { watchUnhandledRejections } from "../testing/board-alerts/board-alerts-browser-test-fixture.ts";
import { syncBoardUnreadBadge } from "./push-badge.ts";

// 这份在 Node 环境跑：没有 document，navigator 上也没有 setAppBadge，正好是「宿主什么都不支持」。

type BadgeMode = "supported" | "missing" | "rejects" | "throws";

function createBadgeHost(mode: BadgeMode) {
  const titles: string[] = [];
  const badgeCalls: (number | "clear")[] = [];
  const call = (what: number | "clear"): Promise<void> => {
    badgeCalls.push(what);
    if (mode === "throws") throw new Error("badging threw");
    return mode === "rejects" ? Promise.reject(new Error("badging rejected")) : Promise.resolve();
  };
  const setTitle = (title: string): void => { titles.push(title); };
  const host = mode === "missing"
    ? { setTitle }
    : { setTitle, setAppBadge: (count: number) => call(count), clearAppBadge: () => call("clear") };
  return { host, titles, badgeCalls };
}

it("有待处理时设角标并给标题加 (N) 前缀，数字随总数增减，清零时清角标并恢复标题", async () => {
  const fake = createBadgeHost("supported");

  for (const total of [3, 5, 0]) await syncBoardUnreadBadge(total, fake.host);

  expect(fake.badgeCalls).toEqual([3, 5, "clear"]);
  expect(fake.titles).toEqual(["(3) orca-board", "(5) orca-board", "orca-board"]);
});

it.each([
  { label: "没有角标接口", mode: "missing" },
  { label: "角标接口异步拒绝", mode: "rejects" },
  { label: "角标接口同步抛错", mode: "throws" },
] as const)("$label 时静默降级：不抛错、不留未处理的拒绝，标题计数照常增减与清零", async ({ mode }) => {
  const fake = createBadgeHost(mode);
  const unhandledRejections = watchUnhandledRejections();

  await expect(syncBoardUnreadBadge(2, fake.host)).resolves.toBeUndefined();
  await expect(syncBoardUnreadBadge(0, fake.host)).resolves.toBeUndefined();

  expect(fake.titles).toEqual(["(2) orca-board", "orca-board"]);
  expect(await unhandledRejections()).toEqual([]);
});

it("负数按 0 处理，清角标而不是设负数", async () => {
  const fake = createBadgeHost("supported");

  await syncBoardUnreadBadge(-2, fake.host);

  expect(fake.badgeCalls).toEqual(["clear"]);
  expect(fake.titles).toEqual(["orca-board"]);
});

it("不传宿主时用当前全局，没有 document、也没有角标接口时不抛错", async () => {
  await expect(syncBoardUnreadBadge(4)).resolves.toBeUndefined();
  await expect(syncBoardUnreadBadge(0)).resolves.toBeUndefined();
});
