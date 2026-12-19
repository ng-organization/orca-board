// @vitest-environment happy-dom
// 验收测试：#844（#704 看板切回页面比对构建号换新版）AC1、AC3。
// 整页渲染看板，只碰外面看得到的东西：全局 fetch 上的 GET /health、全局 caches、传给 BoardApp 的 onReload、
// 屏幕上的提示条（按 role 和可见文字找）与错误横幅、输入框。
// 测不了的（真机核对项）：真 iOS 挂起冻结后切回、主屏幕独立窗口里切到别的 App 再切回来。
import { act, cleanup, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import {
  build,
  expectNoAlerts,
  flushAsync,
  foregroundAndSettle,
  installHealthStub,
  installShellCaches,
  mountVersionBoard,
  openCoderConversation,
  queryUpdateBanner,
  resetBrowserState,
  returnToForeground,
  typeDraft,
  waitForBaseline,
  type CachesFailure,
  type ForegroundVia,
  type HealthReply,
} from "./foreground-version-update-test-fixture.tsx";

const ZH_COPY = { text: /新版本/u, button: /刷新/u };
const SHELL_CACHES: readonly string[] = ["orca-board-shell:old-1:/sw.js", "orca-board-shell:old-2:/sw.js"];
const OTHER_CACHES: readonly string[] = ["someone-else-cache", "orca-board-shellfish"];

beforeEach(() => {
  vi.useFakeTimers({ shouldAdvanceTime: true });
  resetBrowserState();
});

afterEach(() => {
  cleanup();
  resetBrowserState();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

const VIAS: readonly ForegroundVia[] = ["visibilitychange", "pageshow"];

it.each(VIAS)(
  "AC1：基线 b1，切回页面（%s）/health 回 b2，输入框空 → 先清掉 orca-board-shell:* 旧壳缓存（别的缓存不动）再触发刷新，只刷一次；/health 都带 cache: no-store",
  async (via) => {
    const health = installHealthStub(build("b1"));
    const events: string[] = [];
    const caches = installShellCaches(events, [...SHELL_CACHES, ...OTHER_CACHES]);
    const board = mountVersionBoard("zh-CN", events);
    const textarea = await openCoderConversation();
    expect(textarea.value).toBe("");
    await waitForBaseline(health);
    expect(board.onReload).not.toHaveBeenCalled();
    expect(caches.deleted).toEqual([]);

    await returnToForeground(health, build("b2"), via);
    await waitFor(() => { expect(board.onReload).toHaveBeenCalledTimes(1); });
    await flushAsync();
    expect(board.onReload).toHaveBeenCalledTimes(1);
    expect([...caches.deleted].sort()).toEqual([...SHELL_CACHES].sort());
    for (const other of OTHER_CACHES) expect(caches.names.has(other)).toBe(true);
    // 删除旧壳缓存发生在刷新之前。
    expect(events.indexOf("reload")).toBe(events.length - 1);
    expect(health.calls.length).toBeGreaterThanOrEqual(2);
    for (const call of health.calls) expect(call.cache).toBe("no-store");
    expect(queryUpdateBanner(ZH_COPY)).toBeNull();
  },
);

it("AC1：输入框里只有空格和换行（trim 后为空）也算没有未发出的内容 → 切回页面拿到 b2 自动刷新", async () => {
  const health = installHealthStub(build("b1"));
  const board = mountVersionBoard("zh-CN");
  const textarea = await openCoderConversation();
  typeDraft(textarea, "   \n\t  \n");
  await waitForBaseline(health);

  await returnToForeground(health, build("b2"), "visibilitychange");
  await waitFor(() => { expect(board.onReload).toHaveBeenCalledTimes(1); });
  expect(queryUpdateBanner(ZH_COPY)).toBeNull();
});

it("AC1：打过字又删光（内容清空）后，切回页面拿到 b2 照样自动刷新，不出提示条", async () => {
  const health = installHealthStub(build("b1"));
  const board = mountVersionBoard("zh-CN");
  const textarea = await openCoderConversation();
  typeDraft(textarea, "先写一句，**结论。**后文");
  await flushAsync();
  typeDraft(textarea, "");
  await waitForBaseline(health);

  await returnToForeground(health, build("b2"), "pageshow");
  await waitFor(() => { expect(board.onReload).toHaveBeenCalledTimes(1); });
  expect(queryUpdateBanner(ZH_COPY)).toBeNull();
});

const CACHE_TROUBLES: ReadonlyArray<{ readonly label: string; readonly trouble: CachesFailure | "absent" }> = [
  { label: "浏览器没有 caches", trouble: "absent" },
  { label: "caches.keys() 报错", trouble: "keys-rejects" },
  { label: "caches.delete() 报错", trouble: "delete-rejects" },
];

it.each(CACHE_TROUBLES)("AC1：$label 时清缓存静默失败，照样触发刷新、不弹错误横幅", async ({ trouble }) => {
  const health = installHealthStub(build("b1"));
  const events: string[] = [];
  if (trouble !== "absent") installShellCaches(events, [...SHELL_CACHES], trouble);
  expect(trouble !== "absent" || !("caches" in globalThis)).toBe(true);
  const board = mountVersionBoard("zh-CN", events);
  await openCoderConversation();
  await waitForBaseline(health);

  await returnToForeground(health, build("b2"), "visibilitychange");
  await waitFor(() => { expect(board.onReload).toHaveBeenCalledTimes(1); });
  expectNoAlerts();
});

const FAILURES: ReadonlyArray<{ readonly label: string; readonly reply: HealthReply }> = [
  { label: "网络抛错", reply: { kind: "reject" } },
  { label: "返回 HTTP 500", reply: { kind: "status", status: 500 } },
  { label: "返回 HTTP 503", reply: { kind: "status", status: 503 } },
  { label: "返回非法 JSON", reply: { kind: "text", body: "{not json" } },
  { label: "缺少 buildId", reply: { kind: "json", body: { ok: true } } },
  { label: "buildId 为 null", reply: build(null) },
  { label: "buildId 含斜杠 bad/id", reply: build("bad/id") },
  { label: "buildId 含空格", reply: build("b2 b3") },
  { label: "buildId 含尖括号", reply: build("<b2>") },
  { label: "buildId 含中文", reply: build("版本2") },
];

async function expectSilentAfterFailure(onReload: () => void): Promise<void> {
  // 过了切回页面的 2 秒安静期再看一眼，错误横幅也不能迟到。
  await waitFor(() => { expect(onReload).not.toHaveBeenCalled(); });
  await flushAsync();
  await act(async () => {
    await vi.advanceTimersByTimeAsync(3_000);
  });
  await flushAsync();
  expect(onReload).not.toHaveBeenCalled();
  expect(queryUpdateBanner(ZH_COPY)).toBeNull();
  expectNoAlerts();
}

it.each(FAILURES)("AC3：基线 b1，切回页面时 /health $label（输入框空）→ 不刷新、不出提示条、不弹错误横幅；这次失败被忽略，之后拿到 b2 仍按基线 b1 自动刷新", async ({ reply }) => {
  const health = installHealthStub(build("b1"));
  const events: string[] = [];
  const caches = installShellCaches(events, [...SHELL_CACHES]);
  const board = mountVersionBoard("zh-CN", events);
  await openCoderConversation();
  await waitForBaseline(health);
  expectNoAlerts();

  await foregroundAndSettle(health, reply);
  await expectSilentAfterFailure(board.onReload);
  expect(caches.deleted).toEqual([]);

  await returnToForeground(health, build("b2"), "visibilitychange");
  await waitFor(() => { expect(board.onReload).toHaveBeenCalledTimes(1); });
});

it.each(FAILURES)("AC3：基线 b1，有未发出的字时切回页面 /health $label → 不刷新、不出提示条、不弹错误横幅", async ({ reply }) => {
  const health = installHealthStub(build("b1"));
  const board = mountVersionBoard("zh-CN");
  const textarea = await openCoderConversation();
  typeDraft(textarea, "还没发出去：**结论。**后文");
  await waitForBaseline(health);

  await foregroundAndSettle(health, reply, "pageshow");
  await expectSilentAfterFailure(board.onReload);
  expect(textarea.value).toBe("还没发出去：**结论。**后文");
});
