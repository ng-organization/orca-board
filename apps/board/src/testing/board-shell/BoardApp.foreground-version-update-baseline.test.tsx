// @vitest-environment happy-dom
// 验收测试：#844（#704）AC4：基线与防死循环。
// 「已自动刷新过」只用黑盒方式测：同一个标签页里 sessionStorage 不清、把看板卸掉重挂（模拟刷新后的新页面），
// 不读写、不假定 sessionStorage 里的具体 key。
import { cleanup, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import {
  build,
  findUpdateBanner,
  flushAsync,
  foregroundAndSettle,
  getBannerReloadButton,
  installHealthStub,
  mountVersionBoard,
  openCoderConversation,
  queryUpdateBanner,
  resetBrowserState,
  tapWithFinger,
  typeDraft,
  waitForBaseline,
  type HealthReply,
  type HealthStub,
  type VersionBoard,
} from "./foreground-version-update-test-fixture.tsx";

const ZH_COPY = { text: /新版本/u, button: /刷新/u };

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

const MOUNT_FAILURES: ReadonlyArray<{ readonly label: string; readonly mountReply: HealthReply }> = [
  { label: "网络抛错", mountReply: { kind: "reject" } },
  { label: "返回 HTTP 500", mountReply: { kind: "status", status: 500 } },
  { label: "buildId 为 null", mountReply: build(null) },
];

it.each(MOUNT_FAILURES)(
  "AC4：挂载时 /health $label → 切回页面第一次拿到 b1 只记作基线、不刷新不出提示；之后再拿到 b2 才自动刷新",
  async ({ mountReply }) => {
    const health = installHealthStub(mountReply);
    const board = mountVersionBoard("zh-CN");
    await openCoderConversation();
    await waitForBaseline(health);

    await foregroundAndSettle(health, build("b1"));
    expect(board.onReload).not.toHaveBeenCalled();
    expect(queryUpdateBanner(ZH_COPY)).toBeNull();

    await foregroundAndSettle(health, build("b1"), "pageshow");
    expect(board.onReload).not.toHaveBeenCalled();

    await foregroundAndSettle(health, build("b2"));
    await waitFor(() => { expect(board.onReload).toHaveBeenCalledTimes(1); });
  },
);

it("AC4：挂载时 /health 失败、切回页面拿到 b1 作基线后，有未发出的字时再拿到 b2 → 出提示条不刷新（基线确实记下了）", async () => {
  const health = installHealthStub({ kind: "reject" });
  const board = mountVersionBoard("zh-CN");
  const textarea = await openCoderConversation();
  typeDraft(textarea, "草稿：**结论。**后文");
  await waitForBaseline(health);

  await foregroundAndSettle(health, build("b1"));
  expect(queryUpdateBanner(ZH_COPY)).toBeNull();
  await foregroundAndSettle(health, build("b2"));
  await findUpdateBanner(ZH_COPY);
  expect(board.onReload).not.toHaveBeenCalled();
});

/** 第一个看板：基线 b1、输入框空，切回页面拿到 b2 自动刷新一次；然后卸掉（sessionStorage 留着）。 */
async function autoReloadOnceForB2(health: HealthStub): Promise<VersionBoard> {
  const first = mountVersionBoard("zh-CN");
  await openCoderConversation();
  await waitForBaseline(health);
  await foregroundAndSettle(health, build("b2"));
  await waitFor(() => { expect(first.onReload).toHaveBeenCalledTimes(1); });
  return first;
}

/** 刷新后的新页面：sessionStorage 不清，重新挂看板；挂载时 /health 仍回 b1（基线 b1）。 */
async function remountWithBaselineB1(health: HealthStub): Promise<{ readonly board: VersionBoard; readonly textarea: HTMLTextAreaElement }> {
  cleanup();
  health.reply = build("b1");
  const callsBefore = health.calls.length;
  const board = mountVersionBoard("zh-CN");
  const textarea = await openCoderConversation();
  await waitForBaseline(health, callsBefore + 1);
  return { board, textarea };
}

it("AC4：同一目标 b2 已自动刷新过一次 → 同一页面再切回页面仍是 b2 不再刷新；重挂看板（sessionStorage 留着）后仍是 b2 也不再自动刷新；后台再升到 b3 仍会自动刷新", async () => {
  const health = installHealthStub(build("b1"));
  const first = await autoReloadOnceForB2(health);
  await foregroundAndSettle(health, build("b2"), "pageshow");
  expect(first.onReload).toHaveBeenCalledTimes(1);

  const { board: second } = await remountWithBaselineB1(health);
  await foregroundAndSettle(health, build("b2"));
  await flushAsync();
  expect(second.onReload).not.toHaveBeenCalled();
  await foregroundAndSettle(health, build("b2"), "pageshow");
  expect(second.onReload).not.toHaveBeenCalled();

  await foregroundAndSettle(health, build("b3"));
  await waitFor(() => { expect(second.onReload).toHaveBeenCalledTimes(1); });
});

it("AC4：b2 已自动刷新过一次后，重挂看板、输入框里有未发出的字、切回页面仍是 b2 → 出提示条；手指点刷新照样刷新，不受防死循环阻拦", async () => {
  const health = installHealthStub(build("b1"));
  await autoReloadOnceForB2(health);

  const { board: second, textarea } = await remountWithBaselineB1(health);
  typeDraft(textarea, "还没发出去的话：先别刷新，**结论。**后文");
  await foregroundAndSettle(health, build("b2"));
  const banner = await findUpdateBanner(ZH_COPY);
  expect(second.onReload).not.toHaveBeenCalled();

  tapWithFinger(getBannerReloadButton(banner, ZH_COPY));
  await waitFor(() => { expect(second.onReload).toHaveBeenCalledTimes(1); });
});
