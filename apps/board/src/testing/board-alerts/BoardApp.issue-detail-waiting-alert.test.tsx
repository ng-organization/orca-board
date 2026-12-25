// @vitest-environment happy-dom
// 手机工单详情页点击顶部多 AI 等待提醒：列表盖在工单详情上拉出来，关掉还在原来那张单。
// 手机 390×844 用手指轻触（hasTouch 指针模拟，不用 click 冒充）；电脑 1280×800 用鼠标点。
import { Segment5BoardEventSchema, type Segment5BoardEvent, type WaitingKind } from "@orca-board/contract";
import { t } from "@orca-board/i18n";
import { act, fireEvent, screen, waitFor, within } from "@testing-library/react";
import { userEvent } from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";
import { openBoardPage } from "../sidebar-tabs/open-board-page-test-fixture.ts";
import {
  FakeIssueDetailApi,
  TARGET_ISSUE,
  wrapWithIssueApis,
} from "../sidebar-tabs/sidebar-issue-detail-test-fixture.tsx";
import { installFakePushEnvironment } from "./board-alerts-browser-test-fixture.ts";
import {
  SERVER_TIME,
  agentJson,
  alertTriggeredEvent,
  resetEventSeq,
  type AgentSpec,
  type ProjectSpec,
} from "./board-alerts-data-test-fixture.ts";
import { renderAlertsBoard, resetBoardBetweenTests, tap } from "./board-alerts-render-test-fixture.tsx";
import { createAlertsFakeServer, type AlertsFakeServer } from "./board-alerts-server-test-fixture.ts";
import {
  countPattern,
  expectNoSummarySoon,
  openDevicesPage,
  partOf,
  summaryNaming,
  theSummary,
  type SummaryBoard,
  type SummaryDevice,
} from "./board-page-alert-summary-test-fixture.tsx";

const ALPHA: ProjectSpec = { id: "repo:aaaaaaaaaaaaaaaa", name: "看板主仓" };
const BETA: ProjectSpec = { id: "repo:bbbbbbbbbbbbbbbb", name: "配套脚本" };
const W1: AgentSpec = { id: "m1:t1", name: "界面工人", project: ALPHA, status: "working" };
const W2: AgentSpec = { id: "m1:t2", name: "接口工人", project: ALPHA, status: "idle" };
const W3: AgentSpec = { id: "m1:t3", name: "测试工人", project: BETA, status: "working" };
const ALL_AGENTS = [W1, W2, W3] as const;

let remoteSeq = 1;

function makeRemoteSnapshot(): Segment5BoardEvent {
  remoteSeq = 1;
  return Segment5BoardEventSchema.parse({
    kind: "snapshot",
    reason: "initial",
    seq: 1,
    serverTime: SERVER_TIME,
    projects: [
      { kind: "remote_repo", id: ALPHA.id, machineCode: null, name: ALPHA.name, agents: [agentJson(W1), agentJson(W2)], terminals: [] },
      { kind: "remote_repo", id: BETA.id, machineCode: null, name: BETA.name, agents: [agentJson(W3)], terminals: [] },
    ],
  });
}

function remoteAgentWaiting(board: SummaryBoard, spec: AgentSpec, kind: WaitingKind): void {
  remoteSeq += 1;
  board.feed.push(Segment5BoardEventSchema.parse({
    kind: "agent_upserted",
    seq: remoteSeq,
    serverTime: SERVER_TIME,
    project: { kind: "remote_repo", id: spec.project.id, machineCode: null, name: spec.project.name },
    agent: { ...agentJson(spec, "waiting", kind), statusSince: SERVER_TIME },
  }));
  board.feed.push(alertTriggeredEvent({ agents: [spec], severity: "waiting", waitingKind: kind }));
}

function markThreeWaiting(board: SummaryBoard): void {
  remoteAgentWaiting(board, W1, "approval");
  remoteAgentWaiting(board, W2, "answer");
  remoteAgentWaiting(board, W3, "login");
}

function createServerWithIssues(): AlertsFakeServer {
  const base = createAlertsFakeServer();
  const detailApi = new FakeIssueDetailApi();
  return { ...base, fetch: wrapWithIssueApis(detailApi)(base.fetch) };
}

async function startIssueBoard(device: SummaryDevice): Promise<SummaryBoard> {
  resetEventSeq();
  installFakePushEnvironment({ device, permission: "granted" });
  const user = userEvent.setup();
  const { feed } = renderAlertsBoard({
    server: createServerWithIssues(),
    device,
    snapshot: makeRemoteSnapshot(),
    locale: "zh-CN",
  });
  await screen.findByTestId(device === "desktop" ? "sidebar-project-list" : "project-list");
  const press = device === "desktop" ? (el: Element) => user.click(el) : (el: Element) => tap(user, el);
  return { feed, device, locale: "zh-CN", press };
}

async function expandProjects(board: SummaryBoard, container: HTMLElement): Promise<void> {
  for (let round = 0; round < 4; round += 1) {
    const toggle = container.querySelector('[data-testid^="project-row-"] [aria-expanded="false"]');
    if (!(toggle instanceof HTMLElement)) return;
    await board.press(toggle);
  }
}

async function openIssuesList(board: SummaryBoard): Promise<HTMLElement> {
  return openBoardPage((el) => board.press(el), "issues");
}

async function openIssueDetail(board: SummaryBoard): Promise<HTMLElement> {
  const page = await openIssuesList(board);
  const alphaCard = await within(page).findByTestId(`issues-project-${ALPHA.id}`);
  const toggle = within(within(alphaCard).getByRole("heading", { level: 3 })).getByRole("button");
  if (toggle.getAttribute("aria-expanded") === "false") await board.press(toggle);
  await board.press(await within(alphaCard).findByRole("button", { name: new RegExp(TARGET_ISSUE.title, "u") }));
  const detail = await screen.findByTestId("issue-detail-view");
  await within(detail).findByText(TARGET_ISSUE.body);
  return detail;
}

function waitingSummary(board: SummaryBoard): Promise<HTMLElement> {
  const waitingWord = t(board.locale, "board.status_waiting");
  return theSummary(board, (copy) => countPattern(board.locale, 3).test(copy) && copy.includes(waitingWord), "写着 3 个 AI 等你");
}

async function openDrawerByAlert(board: SummaryBoard): Promise<{ readonly drawer: HTMLElement; readonly trigger: HTMLElement }> {
  const summary = await waitingSummary(board);
  const trigger = partOf(summary, "page-alert-summary-open");
  await board.press(trigger);
  const drawer = await screen.findByRole("dialog");
  await within(drawer).findByTestId("project-list");
  return { drawer, trigger };
}

async function expectWaitingAgentsInDrawer(board: SummaryBoard, drawer: HTMLElement): Promise<void> {
  const list = await within(drawer).findByTestId("project-list");
  await expandProjects(board, list);
  const waitingWord = t(board.locale, "board.status_waiting");
  for (const spec of ALL_AGENTS) {
    const row = await within(list).findByTestId(`agent-row-${spec.id}`);
    expect(row.getAttribute("aria-label") ?? "", `列表里有等待中的 ${spec.name}`).toContain(waitingWord);
  }
}

function isElementVisible(el: HTMLElement | null): boolean {
  return el !== null && el.closest('[hidden], [aria-hidden="true"], [inert]') === null;
}

function fireTouchSwipe(target: Element, fromX: number, toX: number, y = 320, baseMs = 1_000): void {
  const makePt = (x: number): Touch => new Touch({ identifier: 1, target, clientX: x, clientY: y });
  const dispatch = (type: "touchstart" | "touchmove" | "touchend", x: number, timeMs: number): void => {
    const pt = makePt(x);
    const ev = new TouchEvent(type, {
      bubbles: true,
      cancelable: true,
      touches: type === "touchend" ? [] : [pt],
      changedTouches: [pt],
    });
    Object.defineProperty(ev, "timeStamp", { configurable: true, value: timeMs });
    target.dispatchEvent(ev);
  };
  act(() => {
    dispatch("touchstart", fromX, baseMs);
    dispatch("touchmove", fromX + (toX - fromX) * 0.2, baseMs + 20);
    dispatch("touchmove", toX, baseMs + 60);
    dispatch("touchend", toX, baseMs + 80);
  });
}

async function clickBackdrop(): Promise<void> {
  const backdrop = document.querySelector<HTMLElement>('[data-slot="drawer-backdrop"]');
  expect(backdrop, "列表后面有遮罩").not.toBeNull();
  if (backdrop !== null) await userEvent.setup().click(backdrop);
}

function dispatchEscape(): void {
  fireEvent.keyDown(document.activeElement ?? document.body, { key: "Escape", bubbles: true, cancelable: true });
}

async function expectDrawerClosedWithDetailKept(): Promise<void> {
  await waitFor(() => {
    expect(screen.queryByRole("dialog"), "列表收起").toBeNull();
  });
  const detail = screen.getByTestId("issue-detail-view");
  expect(isElementVisible(detail), "工单详情还在原处且未隐藏").toBe(true);
  expect(within(detail).getByText(TARGET_ISSUE.body)).toBeTruthy();
}

function expectConversationMatchesOtherPages(agent: AgentSpec, historyBefore: number): void {
  expect(screen.queryByRole("dialog"), "列表已收起").toBeNull();
  expect(screen.queryByTestId("issue-detail-view"), "工单详情已退出").toBeNull();
  expect(screen.queryByTestId("sidebar-issues-page"), "工单列表页已退出").toBeNull();
  expect(screen.getByTestId("conversation-view").textContent, `开着 ${agent.name} 的对话`).toContain(agent.name);
  expect(isElementVisible(screen.queryByTestId("mobile-drawer-trigger")), "左上角三条杠可见").toBe(true);
  expect(screen.queryByTestId("sidebar-bottom-entries"), "对话页没有底栏").toBeNull();
  expect(window.history.length, "不往浏览器历史多加记录").toBe(historyBefore);
}

resetBoardBetweenTests();

describe("手机工单详情页点击顶部等待提醒", () => {
  it("标准 1、4（手机 390×844，手指）：工单详情页 3 个 AI 在等，点那条看得到对话列表，等着的 3 个都在里面，工单详情留在下面", async () => {
    const board = await startIssueBoard("iphone_standalone");
    await openIssueDetail(board);
    markThreeWaiting(board);

    const { drawer } = await openDrawerByAlert(board);
    await expectWaitingAgentsInDrawer(board, drawer);
    const detail = screen.getByTestId("issue-detail-view");
    expect(detail.isConnected, "工单详情没有被卸载").toBe(true);
    expect(within(detail).getByText(TARGET_ISSUE.body)).toBeTruthy();
  });

  it("标准 2（手机 390×844，手指）：工单详情页只有 1 个 AI 在等时，照旧直接进它的对话", async () => {
    const board = await startIssueBoard("iphone_standalone");
    await openIssueDetail(board);
    remoteAgentWaiting(board, W1, "approval");

    const summary = await summaryNaming(board, W1);
    await board.press(partOf(summary, "page-alert-summary-open"));
    await waitFor(() => {
      expect(screen.getByTestId("conversation-view").textContent).toContain(W1.name);
    });
    expect(screen.queryByRole("dialog"), "不拉出对话列表").toBeNull();
    expect(screen.queryByTestId("issue-detail-view"), "工单详情已退出").toBeNull();
    await expectNoSummarySoon("正在看它了，顶部不再提它");
  });

  it("标准 3（手机 390×844，手指）：工单列表页和设备页点等待提醒跟现在一样", async () => {
    const listBoard = await startIssueBoard("iphone_standalone");
    await openIssuesList(listBoard);
    markThreeWaiting(listBoard);
    const { drawer: listDrawer } = await openDrawerByAlert(listBoard);
    await expectWaitingAgentsInDrawer(listBoard, listDrawer);
    expect(screen.getByTestId("sidebar-issues-page").isConnected, "工单列表页留在下面").toBe(true);
    dispatchEscape();
    await waitFor(() => { expect(screen.queryByRole("dialog")).toBeNull(); });

    await openDevicesPage(listBoard);
    const { drawer: devicesDrawer } = await openDrawerByAlert(listBoard);
    await expectWaitingAgentsInDrawer(listBoard, devicesDrawer);
    expect(screen.getByTestId("devices-view").isConnected, "设备页留在下面").toBe(true);
  });

  it("标准 3（手机 390×844，手指）：工单列表页和对话页点提醒拉出列表，关掉后焦点跟现在一样（底栏「工单」、三条杠），不改到提醒上", async () => {
    const board = await startIssueBoard("iphone_standalone");
    await openIssuesList(board);
    markThreeWaiting(board);
    await openDrawerByAlert(board);
    dispatchEscape();
    await waitFor(() => { expect(screen.queryByRole("dialog")).toBeNull(); });
    await waitFor(() => {
      expect(document.activeElement?.getAttribute("data-testid"), "工单列表页关掉列表后焦点在底栏「工单」上").toBe("issues-open-button");
    });

    // 从列表点进 W1 的对话：正在看的不算，顶上剩 2 个在等。
    const { drawer } = await openDrawerByAlert(board);
    const list = await within(drawer).findByTestId("project-list");
    await expandProjects(board, list);
    await board.press(await within(list).findByTestId(`agent-open-${W1.id}`));
    await waitFor(() => { expect(screen.getByTestId("conversation-view").textContent).toContain(W1.name); });
    const summary = await theSummary(board, (copy) => countPattern(board.locale, 2).test(copy), "写着 2 个 AI 等你");
    await board.press(partOf(summary, "page-alert-summary-open"));
    await screen.findByRole("dialog");
    dispatchEscape();
    await waitFor(() => { expect(screen.queryByRole("dialog")).toBeNull(); });
    await waitFor(() => {
      expect(document.activeElement?.getAttribute("data-testid"), "对话页关掉列表后焦点在三条杠上").toBe("mobile-drawer-trigger");
    });
  });

  it("标准 3（电脑 1280×800，鼠标）：工单详情页点等待提醒跟现在一样，不拉抽屉、不跳走", async () => {
    const desktop = await startIssueBoard("desktop");
    await openIssueDetail(desktop);
    markThreeWaiting(desktop);
    const summary = await waitingSummary(desktop);
    await desktop.press(partOf(summary, "page-alert-summary-open"));
    expect(screen.queryByRole("dialog"), "电脑上不拉出抽屉").toBeNull();
    expect(screen.getByTestId("sidebar-project-list"), "左栏照旧开着").toBeTruthy();
    expect(within(screen.getByTestId("issue-detail-view")).getByText(TARGET_ISSUE.body)).toBeTruthy();
  });

  it("标准 5（电脑 1280×800，鼠标）：工单详情滚动区只在电脑宽度留出底部安全区", async () => {
    const desktop = await startIssueBoard("desktop");
    const detail = await openIssueDetail(desktop);
    const scroller = within(detail).getByText(TARGET_ISSUE.body).closest(".overflow-y-auto");
    expect(scroller?.classList.contains("lg:pb-(--space-safe-bottom)"), "电脑宽度留出底部安全区").toBe(true);
    expect(scroller?.classList.contains("pb-(--space-safe-bottom)"), "手机宽度不重复留").toBe(false);
  });

  it("标准 6（手机 390×844，手指）：工单详情页列表没开着时，右滑不被拉出列表手势劫持", async () => {
    const board = await startIssueBoard("iphone_standalone");
    const detail = await openIssueDetail(board);
    markThreeWaiting(board);
    await waitingSummary(board);

    fireTouchSwipe(detail, 40, 220);
    expect(screen.queryByRole("dialog"), "右滑没有拉出对话列表").toBeNull();
    expect(isElementVisible(screen.getByTestId("issue-detail-view")), "工单详情保持打开").toBe(true);
  });

  it("标准 7（手机 390×844，手指）：从工单详情拉出的列表点进某个 AI，对话页与按返回都跟别的页一致，不卡在空白页", async () => {
    const board = await startIssueBoard("iphone_standalone");
    await openIssueDetail(board);
    markThreeWaiting(board);
    const historyBefore = window.history.length;

    const { drawer } = await openDrawerByAlert(board);
    const list = await within(drawer).findByTestId("project-list");
    await expandProjects(board, list);
    await board.press(await within(list).findByTestId(`agent-open-${W1.id}`));

    await waitFor(() => { expectConversationMatchesOtherPages(W1, historyBefore); });
    dispatchEscape();
    expect(screen.getByTestId("conversation-view").textContent, "按返回不会卡在空白页").toContain(W1.name);

    await openIssuesList(board);
    expect(screen.queryByTestId("issue-detail-view"), "再进工单页是列表，不是卡在旧详情").toBeNull();
  });

  it("标准 8（手机 390×844，手指）：列表开着时右滑、左滑关列表、点遮罩、按返回，先关列表，不会一下把工单详情也关了", async () => {
    const board = await startIssueBoard("iphone_standalone");
    await openIssueDetail(board);
    markThreeWaiting(board);

    // 列表开着时右滑：工单详情不被关掉
    const { drawer: swipeDrawer } = await openDrawerByAlert(board);
    Object.defineProperty(swipeDrawer, "offsetWidth", { configurable: true, value: 300 });
    const listBody = await within(swipeDrawer).findByTestId("project-list");
    vi.spyOn(document, "elementFromPoint").mockReturnValue(listBody);
    fireTouchSwipe(listBody, 40, 220, 320, 1_000);
    expect(screen.getByTestId("issue-detail-view").isConnected, "列表开着右滑不关工单详情").toBe(true);
    expect(screen.queryByRole("dialog"), "列表开着右滑仍停在列表上").not.toBeNull();

    // 列表开着时左滑收起抽屉：只关列表，工单详情还在
    fireTouchSwipe(listBody, 220, 24, 320, 2_000);
    await expectDrawerClosedWithDetailKept();
    vi.restoreAllMocks();

    // 点遮罩：只关列表，工单详情还在
    await openDrawerByAlert(board);
    await clickBackdrop();
    await expectDrawerClosedWithDetailKept();

    // 按返回（Escape）：第一次只关列表，工单详情还在；第二次才关工单详情回工单列表
    await openDrawerByAlert(board);
    dispatchEscape();
    await expectDrawerClosedWithDetailKept();

    dispatchEscape();
    await waitFor(() => {
      expect(screen.queryByTestId("issue-detail-view"), "列表已关后再按返回才关工单详情").toBeNull();
      expect(isElementVisible(screen.getByTestId("sidebar-issues-page")), "回到工单列表页").toBe(true);
    });
  });

  it("标准 9（手机 390×844，手指）：读屏焦点进列表，关掉后回到那条提醒上", async () => {
    // happy-dom 不读取 focus({ preventScroll })，Base UI 的 FloatingFocusManager 点遮罩关闭时会跳过归还焦点；
    // 沿用 BoardListDrawer.test.tsx 的做法，仅在本条测试里补上 preventScroll 选项读取，结束后还原。
    const origFocus: unknown = Object.getOwnPropertyDescriptor(HTMLElement.prototype, "focus")?.value;
    const focusSpy = vi.spyOn(HTMLElement.prototype, "focus").mockImplementation(function focusWithOptions(
      this: HTMLElement,
      options?: FocusOptions,
    ): void {
      const preventScroll = options?.preventScroll === true;
      if (typeof origFocus === "function") {
        Reflect.apply(origFocus, this, [preventScroll ? { preventScroll: true } : undefined]);
      }
    });
    try {
      const board = await startIssueBoard("iphone_standalone");
      await openIssueDetail(board);
      markThreeWaiting(board);

      const { drawer, trigger } = await openDrawerByAlert(board);
      await waitFor(() => {
        expect(drawer.contains(document.activeElement), "打开后读屏焦点进入对话列表").toBe(true);
      });

      dispatchEscape();
      await expectDrawerClosedWithDetailKept();
      await waitFor(() => {
        expect(document.activeElement, "按返回关闭后焦点回到等待提醒上").toBe(trigger);
      });

      await openDrawerByAlert(board);
      await clickBackdrop();
      await expectDrawerClosedWithDetailKept();
      await waitFor(() => {
        expect(document.activeElement, "点遮罩关闭后焦点回到等待提醒上").toBe(trigger);
      });
    } finally {
      focusSpy.mockRestore();
    }
  });
});
