// @vitest-environment happy-dom
// 验收测试：#844（#704）AC2、AC5。有未发出的内容（文字草稿 / 只有引用）时切回页面发现新构建号：
// 不自动刷新、输入框原样、顶上出提示条，点了提示条里的刷新才刷新；草稿不写进 localStorage / sessionStorage；
// 中英两份词典都有这条提示，并守 docs/ui-copy.md 里能用程序查的硬规矩。
// 手指：单元测试里 happy-dom 没有 Playwright 的 hasTouch，用 pointer(touch) + touchstart/touchend 再补 click 模拟一次点按；
// 真 .tap() 在 apps/server/src/board-foreground-version-update.e2e.test.ts 里用 Chromium 触屏上下文测。
import { t } from "@orca-board/i18n";
import { act, cleanup, screen, waitFor, within } from "@testing-library/react";
import { userEvent } from "@testing-library/user-event";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import {
  findTextNode,
  fireMouseSelection,
  getQuoteButton,
  pressQuoteButton,
  selectSubstring,
} from "../../conversation/messages/quote-selection-test-fixture.tsx";
import {
  build,
  expectStoragesFreeOf,
  findUpdateBanner,
  foregroundAndSettle,
  getBannerReloadButton,
  installHealthStub,
  installShellCaches,
  mountVersionBoard,
  openCoderConversation,
  queryUpdateBanner,
  resetBrowserState,
  tapWithFinger,
  typeDraft,
  waitForBaseline,
  type BannerCopy,
} from "./foreground-version-update-test-fixture.tsx";

const ZH_COPY: BannerCopy = { text: /新版本/u, button: /刷新/u };
const EN_COPY: BannerCopy = { text: /new version/iu, button: /reload/iu };
const SHELL_CACHE = "orca-board-shell:old-1:/sw.js";
const OTHER_CACHE = "someone-else-cache";

const ZH_LONG_TAIL =
  "长段落接着写：看换行、看全角逗号，看顿号、看问号？还有感叹号！以及「引号」『双引号』和（括号）……这些都不能丢，也不能被自动刷新冲掉。";
const ZH_TEXT_DRAFT = [
  "**结论。**后文：切回页面先比对 buildId，再决定要不要刷新看板。",
  "",
  `第二段（全角标点！）：iPhone 主屏幕里的 Orca 看板升级到 v2 以后，输入框里没发出去的字——包括 PR #844、\`pnpm run check\` 这种中英混排——都得原样留着；${ZH_LONG_TAIL.repeat(4)}`,
].join("\n");
const ZH_FRAGMENTS: readonly string[] = ["结论。", "全角标点", "中英混排", "原样留着", "长段落接着写"];
const EN_TEXT_DRAFT = "Draft before upgrade: **结论。**后文 — keep this mixed 中英 text exactly as typed, please.";
const EN_FRAGMENTS: readonly string[] = ["Draft before upgrade", "结论。", "mixed 中英"];
const QUOTED = "All done!";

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

const CJK = /[㐀-鿿]/u;

function bannerTextSegments(banner: HTMLElement): string[] {
  const out: string[] = [];
  const walker = document.createTreeWalker(banner, NodeFilter.SHOW_TEXT);
  for (let node = walker.nextNode(); node !== null; node = walker.nextNode()) {
    const text = (node.textContent ?? "").trim();
    if (text.length > 0) out.push(text);
  }
  return out;
}

/** AC5：docs/ui-copy.md 里能用程序查的硬规矩；英文界面不能夹中文（英文词典漏了就会回落成别的字）。 */
function expectCopyRules(banner: HTMLElement, locale: "zh-CN" | "en"): void {
  const segments = bannerTextSegments(banner);
  expect(segments.length).toBeGreaterThan(0);
  for (const seg of segments) {
    expect(seg).not.toContain("...");
    expect(seg).not.toMatch(/^[a-z]+(?:_[a-z]+)*\.[a-z_.]+$/u);
    if (locale === "en") {
      expect(seg).not.toMatch(CJK);
      continue;
    }
    expect(seg).not.toMatch(/[您它]/u);
    expect(seg).not.toMatch(/[了呢啦吧][。！!.]?$/u);
  }
  if (locale === "zh-CN") expect(banner.textContent).toMatch(CJK);
}

function expectBannerAboveComposer(banner: HTMLElement): void {
  const composer = screen.getByTestId("message-composer");
  expect(banner.compareDocumentPosition(composer) & Node.DOCUMENT_POSITION_FOLLOWING).toBe(Node.DOCUMENT_POSITION_FOLLOWING);
  expect(banner.contains(composer)).toBe(false);
}

async function expectStillNoReload(onReload: () => void): Promise<void> {
  await act(async () => {
    await vi.advanceTimersByTimeAsync(3_000);
  });
  expect(onReload).not.toHaveBeenCalled();
}

it("AC2+AC5：有中文文字草稿（无空格加粗、全角标点、中英混排、长段落）时切回页面 /health 回 b2 → 不刷新、草稿原样、顶上出中文提示条；手指点刷新 → 先清旧壳再刷新；草稿始终不落盘", async () => {
  const health = installHealthStub(build("b1"));
  const events: string[] = [];
  const caches = installShellCaches(events, [SHELL_CACHE, OTHER_CACHE]);
  const board = mountVersionBoard("zh-CN", events);
  const textarea = await openCoderConversation();
  typeDraft(textarea, ZH_TEXT_DRAFT);
  await waitForBaseline(health);

  await foregroundAndSettle(health, build("b2"), "visibilitychange");
  const banner = await findUpdateBanner(ZH_COPY);
  await expectStillNoReload(board.onReload);
  expect(screen.getByTestId("composer-textarea")).toHaveProperty("value", ZH_TEXT_DRAFT);
  expectBannerAboveComposer(banner);
  expectCopyRules(banner, "zh-CN");
  expect(caches.deleted).toEqual([]);
  expectStoragesFreeOf(ZH_FRAGMENTS);

  tapWithFinger(getBannerReloadButton(banner, ZH_COPY));
  await waitFor(() => { expect(board.onReload).toHaveBeenCalledTimes(1); });
  expect(caches.deleted).toEqual([SHELL_CACHE]);
  expect(caches.names.has(OTHER_CACHE)).toBe(true);
  expect(events.indexOf("reload")).toBe(events.length - 1);
  expectStoragesFreeOf(ZH_FRAGMENTS);
});

function quoteRegion(): HTMLElement {
  return screen.getByRole("region", { name: t("zh-CN", "conversation.composer_quotes_aria") });
}

/** 在 AI 回复「All done!」里选中文字，点浮出的「引用」。 */
function quoteFromReply(): void {
  const reply = screen.getByTestId("block-assistant-b-reply");
  selectSubstring(findTextNode(reply, QUOTED), QUOTED);
  fireMouseSelection(reply);
  pressQuoteButton(getQuoteButton("zh-CN"));
}

it("AC2+AC5：只有引用草稿、没打字时切回页面（pageshow）/health 回 b2 → 不刷新、引用原样还在、顶上出提示条；鼠标点刷新 → 刷新；引用原文不落盘", async () => {
  const user = userEvent.setup({ advanceTimers: (ms) => { vi.advanceTimersByTime(ms); } });
  const health = installHealthStub(build("b1"));
  const board = mountVersionBoard("zh-CN");
  const textarea = await openCoderConversation();
  quoteFromReply();
  await waitFor(() => { expect(within(quoteRegion()).getByText(QUOTED)).toBeTruthy(); });
  expect(textarea.value).toBe("");
  await waitForBaseline(health);

  await foregroundAndSettle(health, build("b2"), "pageshow");
  const banner = await findUpdateBanner(ZH_COPY);
  await expectStillNoReload(board.onReload);
  expect(within(quoteRegion()).getByText(QUOTED)).toBeTruthy();
  expectBannerAboveComposer(banner);
  expectStoragesFreeOf([QUOTED]);

  await user.click(getBannerReloadButton(banner, ZH_COPY));
  await waitFor(() => { expect(board.onReload).toHaveBeenCalledTimes(1); });
  expectStoragesFreeOf([QUOTED]);
});

it("AC2+AC5：英文界面有草稿时切回页面 /health 回 b2 → 不刷新、草稿原样、顶上出英文提示条（不夹中文）；鼠标点 Reload → 刷新", async () => {
  const user = userEvent.setup({ advanceTimers: (ms) => { vi.advanceTimersByTime(ms); } });
  const health = installHealthStub(build("b1"));
  const board = mountVersionBoard("en");
  const textarea = await openCoderConversation();
  typeDraft(textarea, EN_TEXT_DRAFT);
  await waitForBaseline(health);

  await foregroundAndSettle(health, build("b2"), "visibilitychange");
  const banner = await findUpdateBanner(EN_COPY);
  await expectStillNoReload(board.onReload);
  expect(screen.getByTestId("composer-textarea")).toHaveProperty("value", EN_TEXT_DRAFT);
  expectBannerAboveComposer(banner);
  expectCopyRules(banner, "en");
  expectStoragesFreeOf(EN_FRAGMENTS);

  await user.click(getBannerReloadButton(banner, EN_COPY));
  await waitFor(() => { expect(board.onReload).toHaveBeenCalledTimes(1); });
  expectStoragesFreeOf(EN_FRAGMENTS);
});

it("AC2：提示条出来以后再切到后台又切回来（还是 b2、草稿还在）→ 仍不自动刷新，提示条还在", async () => {
  const health = installHealthStub(build("b1"));
  const board = mountVersionBoard("zh-CN");
  const textarea = await openCoderConversation();
  typeDraft(textarea, ZH_TEXT_DRAFT);
  await waitForBaseline(health);

  await foregroundAndSettle(health, build("b2"));
  await findUpdateBanner(ZH_COPY);
  await foregroundAndSettle(health, build("b2"), "pageshow");
  await expectStillNoReload(board.onReload);
  expect(queryUpdateBanner(ZH_COPY)).not.toBeNull();
  expect(screen.getByTestId("composer-textarea")).toHaveProperty("value", ZH_TEXT_DRAFT);
});
