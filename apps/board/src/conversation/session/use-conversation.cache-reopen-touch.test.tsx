// @vitest-environment happy-dom
// #1049 验收测试 AC-4：iPhone 视口 390×844、触屏（`(pointer: coarse)`、`(hover: none)` 为真），手指点选（touchstart/touchend + 触屏指针，
// 不用鼠标 click 冒充）在 A → B → A 之间切换：切回 A 先显示上次内容并标「更新中…」，提示不靠悬停就在、不在隐藏层里；
// 中英双语都对：先切成英文再走一遍，显示「Updating…」。对照 dev-trial/prompts/iphone-pitfalls.md 第 7 条（手指不同于鼠标）。
// jsdom 类环境量不到真实像素：横向溢出、安全区只让一层、加到主屏幕独立窗口的样子，列为真机 / 浏览器核对项。
import { act, cleanup, fireEvent, screen, waitFor, within } from "@testing-library/react";
import { userEvent } from "@testing-library/user-event";
import { afterEach, beforeAll, beforeEach, expect, it } from "vitest";
import {
  findAgentList,
  findProjectToggle,
  makePage,
  renderFastOpenBoard,
  replyBlock,
  warmUpConversationView,
  type FastOpenAgent,
  type FastOpenHarness,
} from "./conversation-fast-open-test-fixture.tsx";
import { switchBoardLocale } from "../../testing/sidebar-tabs/open-board-page-test-fixture.ts";

type User = ReturnType<typeof userEvent.setup>;

const PHONE = { width: 390, height: 844 } as const;
const A_REPLY = "**结论。**后文：手机上切回这个 AI 时先显示上一次的一屏（中英混排 mixed text，全角标点「」，。）。";
const A_NEW_REPLY = "手机上新到的一条：first screen returned later。";
const B_REPLY = "B 在手机上的对话内容，English too。";
const originalMatchMedia = Object.getOwnPropertyDescriptor(window, "matchMedia");

function setViewport(width: number, height: number): void {
  const api: unknown = Reflect.get(window, "happyDOM");
  const setter: unknown = typeof api === "object" && api !== null ? Reflect.get(api, "setViewport") : undefined;
  if (typeof setter !== "function") throw new Error("happy-dom viewport API missing");
  Reflect.apply(setter, api, [{ width, height }]);
}

function matchesPhoneQuery(query: string): boolean {
  const min = /\(min-width:\s*(\d+)px\)/u.exec(query);
  if (min !== null) return window.innerWidth >= Number(min[1]);
  const max = /\(max-width:\s*(\d+)px\)/u.exec(query);
  if (max !== null) return window.innerWidth <= Number(max[1]);
  return query.includes("pointer: coarse") || query.includes("hover: none");
}

function installTouchPhone(): void {
  setViewport(PHONE.width, PHONE.height);
  Object.defineProperty(window, "matchMedia", {
    configurable: true,
    value: (query: string) => ({
      matches: matchesPhoneQuery(query), media: query, onchange: null,
      addEventListener: () => undefined, removeEventListener: () => undefined,
      addListener: () => undefined, removeListener: () => undefined, dispatchEvent: () => false,
    }),
  });
}

beforeAll(async () => {
  installTouchPhone();
  await warmUpConversationView();
});

beforeEach(() => { installTouchPhone(); });

afterEach(() => {
  cleanup();
  if (originalMatchMedia !== undefined) Object.defineProperty(window, "matchMedia", originalMatchMedia);
  setViewport(1024, 768);
  globalThis.localStorage.clear();
});

async function tap(user: User, target: HTMLElement): Promise<void> {
  const point = { clientX: 24, clientY: 24 };
  fireEvent.touchStart(target, { touches: [point], changedTouches: [point] });
  fireEvent.touchEnd(target, { touches: [], changedTouches: [point] });
  await user.pointer([{ keys: "[TouchA]", target }]);
}

async function tapOpenAgent(user: User, agentId: string): Promise<void> {
  if (screen.queryByTestId("conversation-view") !== null) {
    await tap(user, screen.getByTestId("mobile-drawer-trigger"));
    await screen.findByTestId("mobile-drawer-content");
  }
  const list = findAgentList();
  const toggle = findProjectToggle(list);
  if (toggle !== null) await tap(user, toggle);
  await tap(user, await within(list).findByTestId(`agent-open-${agentId}`));
}

interface HintWords {
  readonly shown: RegExp;
  readonly otherLocale: RegExp;
}

function expectHintShownWithoutHover(words: HintWords): void {
  const hints = screen.getAllByText(words.shown);
  expect(hints.length, `切回 A 时应立即可见 ${String(words.shown)} 提示`).toBeGreaterThan(0);
  for (const hint of hints) {
    expect(hint.closest("[hidden]"), "提示不能放在隐藏层里").toBeNull();
  }
  expect(screen.queryByText(words.otherLocale), "另一种语言的提示不能同时残留").toBeNull();
}

async function tapABackToA(h: FastOpenHarness, user: User, a: FastOpenAgent, b: FastOpenAgent, hint: HintWords): Promise<void> {
  h.server.setPage(a.id, makePage(a.id, 3, [replyBlock("a-r1", A_REPLY)]));
  h.server.setPage(b.id, makePage(b.id, 2, [replyBlock("b-r1", B_REPLY)]));
  await tapOpenAgent(user, a.id);
  await waitFor(() => { expect(screen.getByTestId("block-assistant-a-r1").textContent).toContain("手机上切回"); });
  await tapOpenAgent(user, b.id);
  await waitFor(() => { expect(screen.getByTestId("block-assistant-b-r1").textContent).toContain("B 在手机上"); });

  h.server.hold(a.id);
  await tapOpenAgent(user, a.id);
  await waitFor(() => {
    const reply = screen.getByTestId("block-assistant-a-r1");
    expect(reply.textContent).toContain("手机上切回");
    expect(Array.from(reply.querySelectorAll("strong"), (el) => el.textContent)).toContain("结论。");
    expectHintShownWithoutHover(hint);
  }, { timeout: 100 });
  expect(screen.queryByTestId("block-assistant-b-r1")).toBeNull();

  act(() => { h.server.release(a.id, makePage(a.id, 4, [replyBlock("a-r1", A_REPLY), replyBlock("a-r2", A_NEW_REPLY)])); });
  await waitFor(() => { expect(screen.getByTestId("block-assistant-a-r2").textContent).toContain("手机上新到的一条"); });
  await waitFor(() => { expect(screen.queryByText(hint.shown), "新首屏返回后提示应消失").toBeNull(); });
}

it("[AC-4] iPhone 390×844 触屏手指点 A → B → A：切回 A 先显示上次内容并标「更新中…」，提示不靠悬停、新内容到后消失", async () => {
  const user = userEvent.setup({ delay: null });
  expect(window.matchMedia("(pointer: coarse)").matches).toBe(true);
  const a: FastOpenAgent = { id: "m1:t41", name: "ac4-alpha" };
  const b: FastOpenAgent = { id: "m1:t42", name: "ac4-beta" };
  const h = renderFastOpenBoard([a, b], "zh-CN");
  await screen.findByTestId("project-list");
  expect(screen.queryByTestId("sidebar-project-list"), "390 宽应是手机整页列表，不是桌面左栏").toBeNull();
  await tapABackToA(h, user, a, b, { shown: /更新中/u, otherLocale: /Updating/iu });
});

it("[AC-4] iPhone 390×844 触屏：手指点语言切换成英文后再走 A → B → A，切回 A 标「Updating…」、中文提示不残留", async () => {
  const user = userEvent.setup({ delay: null });
  const a: FastOpenAgent = { id: "m1:t43", name: "ac4-alpha-en" };
  const b: FastOpenAgent = { id: "m1:t44", name: "ac4-beta-en" };
  const h = renderFastOpenBoard([a, b], "zh-CN");
  await screen.findByTestId("project-list");
  await switchBoardLocale((el) => tap(user, el));
  await waitFor(() => { expect(document.documentElement.lang).toBe("en"); });
  await tapABackToA(h, user, a, b, { shown: /Updating/iu, otherLocale: /更新中/u });
});
