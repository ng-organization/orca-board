// @vitest-environment happy-dom
// 验收测试：#1843 看板接上「总览」入口、三处「等你定」件数一致、自动刷新（收件箱、AI 等你状态、断线重连、切回前台、短时间合并、定时重查）。
// 入口位置与词条照 #1345 与 #1349【交接】：overview-open-button、board.overview_entry（总览 / Work）、work_overview.title（进度总览 / Work overview）。
// 真起后台 + 真浏览器（电脑 1280 鼠标、手机 390 `.tap()`、320/375/390 底栏、#1842 主屏幕高度、断开/恢复 gh）在 apps/server/src/api/work-overview.entry.e2e.test.ts。
import type { ConversationEvent, Segment5BoardEvent } from "@orca-board/contract";
import { t, type Locale } from "@orca-board/i18n";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { userEvent, type UserEvent } from "@testing-library/user-event";
import { afterEach, expect, it, vi } from "vitest";
import { z } from "zod";
import { BoardApp } from "../../BoardApp.tsx";
import { createBrowserCredentialStore } from "../../pairing/shell/auth.ts";
import { createBoardApiClient } from "../../shared/api/api-client.ts";
import { formatBlockCount } from "../../work-groups/work-overview-text.ts";
import {
  found,
  gap,
  githubGap,
  issue,
  lost,
  merged,
  overview,
  review,
  waiting,
  type WorkOverview,
} from "../../work-groups/work-overview-test-fixture.ts";
import {
  QueueStream,
  createFakeSeg3Fetch,
  createMemoryStorage,
  makeSeg3BoardSnapshot,
} from "../conversation/board-conversation-test-fixture.ts";
import { setViewportWidth } from "./sidebar-issues-test-fixture.tsx";

const PHONE = 390;
const DESKTOP = 1280;
const NOW_ISO = "2026-12-07T10:10:00.000Z";
const PROJECT_ID = "repo:1111111111111111";
const ORIGIN = `${["http", "://"].join("")}127.0.0.1:47130`;
const DEFAULT_GITHUB_REFRESH_MS = 60_000;

const OVERVIEW_PATH = "/api/work-overview";
const SAMPLE_ISSUE = issue(101, "总览入口接线", PROJECT_ID);

const STATIC_BODIES: Readonly<Record<string, unknown>> = {
  "/api/questions": { serverTime: NOW_ISO, totalCount: 0, questions: [], groups: [] },
  "/api/ci": { projects: [] },
  "/api/devices": { serverTime: NOW_ISO, currentDeviceId: null, devices: [] },
  "/api/quota": { providers: [], fetchedAt: NOW_ISO, cacheTtlSeconds: 180, nextManualRefreshAt: null },
  "/api/board/recent-errors": { items: [] },
};

interface MountedBoard {
  readonly user: UserEvent;
  readonly push: (event: Segment5BoardEvent) => void;
  readonly reconnect: (nextEvents?: readonly Segment5BoardEvent[]) => Promise<void>;
  readonly getOverviewCalls: () => number;
  readonly setOverviewResponse: (next: { readonly status: number; readonly body: unknown }) => void;
  readonly setOverviewData: (data: WorkOverview) => void;
  /** 从现在起每个请求发出去 `ms` 后才到得了回答的时候；到点的由 `answerDue` 放回来。 */
  readonly setOverviewDelay: (ms: number) => void;
  readonly answerDue: () => void;
  readonly holdNextOverview: () => { readonly waitStarted: Promise<void>; readonly release: () => void };
}

function setDocumentVisibility(state: "visible" | "hidden"): void {
  Object.defineProperty(document, "visibilityState", { configurable: true, get: () => state });
  Object.defineProperty(document, "hidden", { configurable: true, get: () => state === "hidden" });
  document.dispatchEvent(new Event("visibilitychange"));
}

function mountBoard(options: {
  readonly width: number;
  readonly locale?: Locale;
  readonly initialOverview?: WorkOverview;
  readonly initialStatus?: number;
  readonly initialBody?: unknown;
}): MountedBoard {
  const locale = options.locale ?? "zh-CN";
  setViewportWidth(options.width);

  let currentStream = new QueueStream<Segment5BoardEvent>();
  let streamCount = 0;
  let streamOpenedWaiters: (() => void)[] = [];
  const conversation = new QueueStream<ConversationEvent>();
  const baseFetch = createFakeSeg3Fetch(
    { sendAttempts: 0, interruptCalls: 0, markReadCalls: 0, uploadedImages: 0 },
    conversation,
  );

  let overviewCalls = 0;
  let overviewDelayMs = 0;
  let pending: { readonly dueAt: number; readonly answer: () => void }[] = [];
  let overviewResponse: { readonly status: number; readonly body: unknown } = {
    status: options.initialStatus ?? 200,
    body: options.initialBody ?? options.initialOverview ?? overview({}),
  };
  let heldGate: {
    readonly promise: Promise<void>;
    readonly resolve: () => void;
    readonly started: () => void;
  } | null = null;

  const credentialStore = createBrowserCredentialStore(createMemoryStorage());
  credentialStore.write("tok-owner");
  const apiBundle = createBoardApiClient({
    baseUrl: ORIGIN,
    getToken: () => credentialStore.read(),
    fetch: async (input, init) => {
      const request = input instanceof Request ? input : new Request(input, init);
      const pathname = decodeURIComponent(new URL(request.url).pathname);
      if (pathname === OVERVIEW_PATH) {
        overviewCalls += 1;
        const gate = heldGate;
        if (gate !== null) {
          heldGate = null;
          gate.started();
          await gate.promise;
        }
        if (overviewDelayMs > 0) {
          // 跟真请求一样：回什么在发出去时就定了；被取消的请求不回。
          const answer = overviewResponse;
          const reply = Promise.withResolvers<Response>();
          pending.push({ dueAt: Date.now() + overviewDelayMs, answer: () => { reply.resolve(new Response(JSON.stringify(answer.body), { status: answer.status, headers: { "content-type": "application/json" } })); } });
          request.signal.addEventListener("abort", () => { reply.reject(new DOMException("aborted", "AbortError")); }, { once: true });
          return reply.promise;
        }
        return new Response(JSON.stringify(overviewResponse.body), {
          status: overviewResponse.status,
          headers: { "content-type": "application/json" },
        });
      }
      const body = STATIC_BODIES[pathname];
      return body === undefined
        ? baseFetch(request)
        : new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } });
    },
  });

  globalThis.sessionStorage.clear();
  render(
    <BoardApp
      apiBundle={apiBundle}
      credentialStore={credentialStore}
      initialLocale={locale}
      onReload={vi.fn()}
      now={() => Date.parse(NOW_ISO)}
      eventStreamAdapter={{
        subscribeEvents: (...args) => {
          streamCount += 1;
          const next = new QueueStream<Segment5BoardEvent>();
          currentStream = next;
          const waiters = streamOpenedWaiters;
          streamOpenedWaiters = [];
          for (const notify of waiters) notify();
          return Promise.resolve(next.toIterable(args[1].signal));
        },
      }}
      conversationStreamAdapter={{
        subscribeConversation: (...args) => Promise.resolve(conversation.toIterable(args[1].signal)),
      }}
      terminalScreenStreamAdapter={{
        watchScreen: (...args) => Promise.resolve(new QueueStream<never>().toIterable(args[1].signal)),
      }}
      locationHistory={{ location: { pathname: "/", search: "", hash: "" }, history: { replaceState: () => undefined } }}
    />,
  );

  return {
    user: userEvent.setup(),
    push: (event) => {
      currentStream.push(event);
    },
    reconnect: async (nextEvents = [makeSeg3BoardSnapshot()]) => {
      const before = streamCount;
      const opened = new Promise<void>((resolve) => {
        streamOpenedWaiters.push(resolve);
      });
      currentStream.close();
      await opened;
      expect(streamCount).toBeGreaterThan(before);
      for (const event of nextEvents) currentStream.push(event);
    },
    getOverviewCalls: () => overviewCalls,
    setOverviewResponse: (next) => {
      overviewResponse = next;
    },
    setOverviewData: (data) => {
      overviewResponse = { status: 200, body: data };
    },
    setOverviewDelay: (ms) => {
      overviewDelayMs = ms;
    },
    answerDue: () => {
      for (const { dueAt, answer } of pending) if (dueAt <= Date.now()) answer();
      pending = pending.filter(({ dueAt }) => dueAt > Date.now());
    },
    holdNextOverview: () => {
      const start = Promise.withResolvers<undefined>();
      const gate = Promise.withResolvers<undefined>();
      heldGate = { promise: gate.promise.then(() => undefined), resolve: () => { gate.resolve(undefined); }, started: () => { start.resolve(undefined); } };
      return { waitStarted: start.promise.then(() => undefined), release: () => { gate.resolve(undefined); } };
    },
  };
}

const inDrawer = (el: Element): boolean => el.closest('[data-testid="mobile-drawer-content"]') !== null;
const shown = (testId: string): readonly HTMLElement[] =>
  screen.queryAllByTestId(testId).filter((el) => el.closest("[hidden]") === null && !inDrawer(el));

function pageBar(): HTMLElement {
  const bars = shown("sidebar-bottom-entries");
  const [bar] = bars;
  if (bar === undefined || bars.length !== 1) {
    throw new Error(`expected one visible bottom bar, got ${String(bars.length)}`);
  }
  return bar;
}

function readEntryCountText(button: HTMLElement, locale: Locale): string {
  const label = t(locale, "board.overview_entry");
  return button.textContent.replace(label, "").trim();
}

function readWaitingBlockCount(locale: Locale): { readonly headingCount: string; readonly jumpCount: string | null } {
  const blockName = t(locale, "work_overview.waiting");
  const region = screen.getByRole("region", { name: blockName });
  const afterHeading = region.textContent.trim().slice(blockName.length).trim();
  const unavailable = t(locale, "quota.account_unavailable");
  const headingMatch = /^(?:至少 \d+|At least \d+|\d+)/u.exec(afterHeading);
  const headingCount = afterHeading.startsWith(unavailable)
    ? unavailable
    : (headingMatch?.[0] ?? afterHeading.slice(0, 20));

  const jumpNav = screen.queryByRole("navigation", { name: t(locale, "work_overview.jump_label") });
  const jumpButton = jumpNav === null
    ? undefined
    : within(jumpNav).getAllByRole("button").find((el) => el.textContent.includes(blockName));
  const jumpCount = jumpButton === undefined ? null : jumpButton.textContent.replace(blockName, "").trim();
  return { headingCount, jumpCount };
}

async function openAgentOnPhone(user: UserEvent): Promise<void> {
  const list = await screen.findByTestId("project-list");
  const collapsed = within(list).getByTestId(`project-row-${PROJECT_ID}`).querySelector('[aria-expanded="false"]');
  if (collapsed instanceof HTMLElement) await user.click(collapsed);
  await user.click(await within(list).findByTestId("agent-open-m1:t1"));
  await screen.findByTestId("conversation-view");
}

function makeAgentUpserted(seq: number, status: "working" | "waiting"): Segment5BoardEvent {
  const base = {
    id: "m1:t1",
    terminalId: "m1:t1",
    machineCode: "m1",
    machineLabel: null,
    projectId: PROJECT_ID,
    name: "claude-coder",
    parentTerminalId: null,
    roleLabel: null,
    groupLabel: null,
    provider: "claude_code" as const,
    statusSince: NOW_ISO,
    activity: null,
    turnSeq: seq,
  };
  return {
    kind: "agent_upserted",
    seq,
    serverTime: NOW_ISO,
    project: { kind: "remote_repo", id: PROJECT_ID, machineCode: null, name: "orca-board" },
    agent: status === "waiting"
      ? { ...base, status: "waiting", waitingKind: "answer" }
      : { ...base, status: "working", waitingKind: null },
  };
}

function makeAgentRemoved(seq: number, agentId: "m1:t2"): Segment5BoardEvent {
  return {
    kind: "agent_removed",
    seq,
    serverTime: NOW_ISO,
    projectId: PROJECT_ID,
    agentId,
  };
}

function makeInboxChanged(seq: number): Segment5BoardEvent {
  return {
    kind: "inbox_changed",
    seq,
    serverTime: NOW_ISO,
    projectId: PROJECT_ID,
    groupId: "wg-101-abc123",
  };
}

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  setDocumentVisibility("visible");
  for (const key of ["orca-board.expanded-projects", "orca-board.locale"]) {
    globalThis.localStorage.removeItem(key);
  }
  globalThis.sessionStorage.clear();
  setViewportWidth(1024);
});

it.each(["zh-CN", "en"] as const)(
  "做什么 1（%s）：手机底栏、抽屉底栏、电脑左栏都有「总览」/ Work，点击进入总览页且按钮亮着、页头有标题",
  async (locale) => {
    const entryLabel = t(locale, "board.overview_entry");
    const pageTitle = t(locale, "work_overview.title");
    const expectedPhoneOrder = [
      t(locale, "board.conversations_title"),
      entryLabel,
      t(locale, "board.issues_entry"),
      t(locale, "board.more_entry"),
    ];
    const expectedDesktopOrder = [entryLabel, t(locale, "board.issues_entry"), t(locale, "board.more_entry")];

    const phone = mountBoard({ width: PHONE, locale, initialOverview: overview({}) });
    phone.push(makeSeg3BoardSnapshot());
    await screen.findByTestId("project-list");

    const phoneButtons = within(pageBar()).getAllByRole("button");
    expect(phoneButtons.map((el) => el.dataset["testid"])).toEqual([
      "conversations-open-button",
      "overview-open-button",
      "issues-open-button",
      "more-open-button",
    ]);
    expect(phoneButtons[0]?.textContent.trim()).toBe(expectedPhoneOrder[0]);
    expect(phoneButtons[1]?.textContent).toContain(expectedPhoneOrder[1]);
    expect(phoneButtons[2]?.textContent.trim()).toBe(expectedPhoneOrder[2]);
    expect(phoneButtons[3]?.textContent.trim()).toBe(expectedPhoneOrder[3]);

    await phone.user.click(within(pageBar()).getByTestId("overview-open-button"));
    await screen.findByRole("heading", { level: 2, name: pageTitle });
    expect(within(pageBar()).getByTestId("overview-open-button").getAttribute("aria-pressed")).toBe("true");
    expect(shown("mobile-drawer-trigger"), "手机总览页没有三条杠").toEqual([]);

    await phone.user.click(within(pageBar()).getByTestId("conversations-open-button"));
    await openAgentOnPhone(phone.user);
    await phone.user.click(screen.getByTestId("mobile-drawer-trigger"));
    const drawer = within(await screen.findByTestId("mobile-drawer-content"));
    const drawerOverviewBtn = drawer.getByTestId("overview-open-button");
    expect(drawerOverviewBtn.textContent).toContain(entryLabel);
    await phone.user.click(drawerOverviewBtn);
    await waitFor(() => { expect(screen.queryByTestId("mobile-drawer-content")).toBeNull(); });
    await screen.findByRole("heading", { level: 2, name: pageTitle });
    expect(within(pageBar()).getByTestId("overview-open-button").getAttribute("aria-pressed")).toBe("true");
    cleanup();

    const desktop = mountBoard({ width: DESKTOP, locale, initialOverview: overview({}) });
    desktop.push(makeSeg3BoardSnapshot());
    await screen.findByTestId("sidebar-project-list");
    const desktopBar = pageBar();
    expect(desktopBar.closest("aside.board-sidebar")).not.toBeNull();
    const desktopButtons = within(desktopBar).getAllByRole("button");
    expect(desktopButtons.map((el) => el.dataset["testid"])).toEqual([
      "overview-open-button",
      "issues-open-button",
      "more-open-button",
    ]);
    expect(desktopButtons[0]?.textContent).toContain(expectedDesktopOrder[0]);
    expect(desktopButtons[1]?.textContent.trim()).toBe(expectedDesktopOrder[1]);
    expect(desktopButtons[2]?.textContent.trim()).toBe(expectedDesktopOrder[2]);

    await desktop.user.click(within(desktopBar).getByTestId("overview-open-button"));
    await screen.findByRole("heading", { level: 2, name: pageTitle });
    expect(within(desktopBar).getByTestId("overview-open-button").getAttribute("aria-pressed")).toBe("true");
  },
);

const WAITING_INVARIANT_CASES: readonly {
  readonly label: string;
  readonly data: WorkOverview;
}[] = [
  { label: "0 件", data: overview({ waiting: found([]) }) },
  { label: "1 件", data: overview({ waiting: found([waiting("agent/m1:t2", { question: "选哪个方案？" })]) }) },
  {
    label: "12 件",
    data: overview({
      waiting: found(Array.from(Array.from({ length: 12 }).keys(), (idx) => waiting(`report/item_${String(idx)}`, { question: `问题 ${String(idx)}` }))),
    }),
  },
  { label: "有缺口但 0 条可见（至少 0）", data: overview({ waiting: found([], [gap("inbox")]) }) },
  {
    label: "有缺口且 3 条可见（至少 3）",
    data: overview({
      waiting: found(
        [
          waiting("agent/m1:t2", { question: "A" }),
          waiting("report/r1", { question: "B" }),
          waiting("report/r2", { question: "C" }),
        ],
        [gap("terminals")],
      ),
    }),
  },
  {
    label: "GitHub 缺口且 2 条可见（至少 2）",
    data: overview({
      waiting: found(
        [waiting("agent/m1:t2", { question: "A" }), waiting("report/r1", { question: "B" })],
        [githubGap("failed", PROJECT_ID)],
      ),
    }),
  },
  {
    label: "只有升级前留下的旧条目（不算进数，仍是 0）",
    data: overview({
      waiting: {
        status: "ok",
        items: [],
        beforeUpdate: [{ id: "report/legacy_1", question: "升级前的问题", since: NOW_ISO }],
        gaps: [],
        unrecordedCount: 0,
      },
    }),
  },
  {
    label: "包含没记答复的条目（算进数，是 1）",
    data: overview({
      waiting: found([waiting("report/unrec_1", { question: "没记答复的问题", unrecorded: true })]),
    }),
  },
  {
    label: "waiting 整块查不到（不写 0）",
    data: overview({ waiting: lost(gap("terminals"), gap("inbox"), githubGap("failed", PROJECT_ID)) }),
  },
];

it.each(["zh-CN", "en"] as const)(
  "永远成立的话（%s）：不管什么输入，入口件数、三条杠件数、页面「等你定」件数都一样；查不到时三处都写查不到、不写 0",
  async (locale) => {
    const unavailableWord = t(locale, "quota.account_unavailable");
    for (const { label, data } of WAITING_INVARIANT_CASES) {
      const expected = formatBlockCount(locale, data.waiting);
      const isUnavailable = data.waiting.status === "unavailable";

      const phone = mountBoard({ width: PHONE, locale, initialOverview: data });
      phone.push(makeSeg3BoardSnapshot());
      await screen.findByTestId("project-list");

      await phone.user.click(within(pageBar()).getByTestId("overview-open-button"));
      await screen.findByRole("region", { name: t(locale, "work_overview.waiting") });

      const entryTextOnOverview = readEntryCountText(within(pageBar()).getByTestId("overview-open-button"), locale);
      const { headingCount, jumpCount } = readWaitingBlockCount(locale);
      const expectedEntry = isUnavailable ? unavailableWord : expected;
      expect(entryTextOnOverview, `${locale} ${label}：入口与页面「等你定」块头一致`).toBe(headingCount);
      expect(jumpCount, `${locale} ${label}：顶上四个数与页面「等你定」块头一致`).toBe(headingCount);
      expect(headingCount, `${locale} ${label}：算法与页面 formatBlockCount 相同`).toBe(expected);
      expect(isUnavailable ? entryTextOnOverview.includes(expectedEntry) && entryTextOnOverview !== "0" : true, `${locale} ${label}：入口查不到时不写 0`).toBe(true);

      await phone.user.click(within(pageBar()).getByTestId("conversations-open-button"));
      await openAgentOnPhone(phone.user);
      const triggerText = screen.getByTestId("mobile-drawer-trigger").textContent.trim();
      expect(triggerText, `${locale} ${label}：对话页左上角三条杠与页面「等你定」一致`).toBe(expected);
      expect(isUnavailable ? triggerText.includes(expectedEntry) && triggerText !== "0" : true, `${locale} ${label}：三条杠查不到时不写 0`).toBe(true);

      await phone.user.click(screen.getByTestId("mobile-drawer-trigger"));
      const drawer = within(await screen.findByTestId("mobile-drawer-content"));
      expect(
        readEntryCountText(drawer.getByTestId("overview-open-button"), locale),
        `${locale} ${label}：抽屉里入口与页面一致`,
      ).toBe(expected);
      cleanup();
    }

    // 整个接口请求失败（HTTP 500）：页面写进度查不到，入口与三条杠都写查不到、不写 0。
    const broken = mountBoard({ width: PHONE, locale, initialStatus: 500, initialBody: { error: "INTERNAL_ERROR" } });
    broken.push(makeSeg3BoardSnapshot());
    await screen.findByTestId("project-list");
    await broken.user.click(within(pageBar()).getByTestId("overview-open-button"));
    await screen.findByText(t(locale, "work_overview.load_failed"));
    const brokenEntry = readEntryCountText(within(pageBar()).getByTestId("overview-open-button"), locale);
    expect(brokenEntry, `${locale} 接口 500：入口写查不到`).toContain(unavailableWord);
    expect(brokenEntry, `${locale} 接口 500：入口不写 0`).not.toBe("0");

    await broken.user.click(within(pageBar()).getByTestId("conversations-open-button"));
    await openAgentOnPhone(broken.user);
    const brokenTrigger = screen.getByTestId("mobile-drawer-trigger").textContent.trim();
    expect(brokenTrigger, `${locale} 接口 500：三条杠写查不到`).toContain(unavailableWord);
    expect(brokenTrigger, `${locale} 接口 500：三条杠不写 0`).not.toBe("0");
  },
);

it("埋错 1（去掉自动刷新）：收件箱变化、AI 开始/不再等你、AI 被移除都会自动重查；停在对话页也更新入口和三条杠件数", async () => {
  vi.useFakeTimers({ toFake: [...FAKE_TIMERS] });
  const board = mountBoard({
    width: PHONE,
    initialOverview: overview({ waiting: found([waiting("agent/m1:t2", { question: "旧问题" })]) }),
  });
  board.push(makeSeg3BoardSnapshot());
  await settle(100);
  expect(screen.queryByTestId("project-list")).not.toBeNull();

  fireEvent.click(within(pageBar()).getByTestId("overview-open-button"));
  await settle(100);
  expect(screen.queryByText("旧问题")).not.toBeNull();

  board.setOverviewData(overview({ waiting: found([waiting("agent/m1:t2", { question: "旧问题" }), waiting("report/r1", { question: "新上报的要你定" })]) }));
  board.push(makeInboxChanged(1));
  await settle(600);
  expect(screen.queryByText("新上报的要你定")).not.toBeNull();
  expect(readEntryCountText(within(pageBar()).getByTestId("overview-open-button"), "zh-CN")).toBe("2");

  board.setOverviewData(overview({ waiting: found([waiting("agent/m1:t1", { question: "AI 刚刚开始等你" })]) }));
  board.push(makeAgentUpserted(2, "waiting"));
  await settle(600);
  expect(screen.queryByText("AI 刚刚开始等你")).not.toBeNull();
  expect(readEntryCountText(within(pageBar()).getByTestId("overview-open-button"), "zh-CN")).toBe("1");

  board.setOverviewData(overview({ waiting: found([]) }));
  board.push(makeAgentUpserted(3, "working"));
  await settle(600);
  expect(readEntryCountText(within(pageBar()).getByTestId("overview-open-button"), "zh-CN")).toBe("0");

  board.setOverviewData(overview({ waiting: found([waiting("agent/m1:t2", { question: "将被移除的 AI" })]) }));
  board.push(makeAgentUpserted(4, "waiting"));
  await settle(600);
  expect(screen.queryByText("将被移除的 AI")).not.toBeNull();
  board.setOverviewData(overview({ waiting: found([]) }));
  board.push(makeAgentRemoved(5, "m1:t2"));
  await settle(600);
  expect(screen.queryByText("将被移除的 AI")).toBeNull();

  // 停在对话页收到 inbox_changed，三条杠与抽屉入口件数也会更新
  fireEvent.click(within(pageBar()).getByTestId("conversations-open-button"));
  await settle(100);
  const list = screen.getByTestId("project-list");
  const collapsed = within(list).getByTestId(`project-row-${PROJECT_ID}`).querySelector('[aria-expanded="false"]');
  if (collapsed instanceof HTMLElement) fireEvent.click(collapsed);
  fireEvent.click(within(list).getByTestId("agent-open-m1:t1"));
  await settle(100);
  expect(screen.queryByTestId("conversation-view")).not.toBeNull();
  board.setOverviewData(overview({ waiting: found([waiting("report/r2", { question: "对话页时上报" })]) }));
  board.push(makeInboxChanged(5));
  await settle(600);
  expect(screen.getByTestId("mobile-drawer-trigger").textContent.trim()).toBe("1");
});

it("守门：自动刷新期间旧内容留在屏幕上不闪回读取中，大单展开状态保留，且「重试」按钮不被禁用", async () => {
  const splitData = overview({
    waiting: lost(gap("inbox")),
    inProgress: found([
      {
        issue: SAMPLE_ISSUE,
        progress: null,
        childrenTotal: 2,
        children: [{ issue: issue(102, "子任务 A", PROJECT_ID), progress: { stage: "coding", since: NOW_ISO, precision: "exact" }, waitingFor: null }],
      },
    ]),
  });
  const board = mountBoard({ width: DESKTOP, initialOverview: splitData });
  board.push(makeSeg3BoardSnapshot());
  await screen.findByTestId("sidebar-project-list");
  await board.user.click(within(pageBar()).getByTestId("overview-open-button"));
  await board.user.click(await screen.findByRole("button", { name: "展开 #101 的小单" }));
  await screen.findByText(/子任务 A/u);

  const gate = board.holdNextOverview();
  board.push(makeInboxChanged(1));
  await gate.waitStarted;

  expect(document.body.textContent).not.toContain(t("zh-CN", "work_overview.loading"));
  expect(screen.getByText(/子任务 A/u)).toBeTruthy();
  const retryButton = screen.getByRole("button", { name: t("zh-CN", "work_overview.retry") });
  expect(retryButton.hasAttribute("disabled"), "自动刷新时不让重试按钮变灰").toBe(false);

  gate.release();
});

it("埋错 2（重连后不重查）：SSE 断线重连后自动重查并更新，期间保留旧内容", async () => {
  const board = mountBoard({
    width: DESKTOP,
    initialOverview: overview({ waiting: found([waiting("report/old", { question: "重连前的问题" })]) }),
  });
  board.push(makeSeg3BoardSnapshot());
  await screen.findByTestId("sidebar-project-list");
  await board.user.click(within(pageBar()).getByTestId("overview-open-button"));
  await screen.findByText("重连前的问题");

  const callsBefore = board.getOverviewCalls();
  const gate = board.holdNextOverview();
  board.setOverviewData(overview({ waiting: found([waiting("report/new", { question: "重连后的新问题" })]) }));
  await board.reconnect([makeSeg3BoardSnapshot()]);
  await gate.waitStarted;

  expect(screen.getByText("重连前的问题"), "重查完成前旧内容仍在").toBeTruthy();
  expect(document.body.textContent).not.toContain(t("zh-CN", "work_overview.loading"));

  gate.release();
  await screen.findByText("重连后的新问题");
  expect(board.getOverviewCalls()).toBeGreaterThan(callsBefore);
});

it("切回前台重查：页面从 hidden 变回 visible 自动重查一遍", async () => {
  const board = mountBoard({
    width: DESKTOP,
    initialOverview: overview({ waiting: found([waiting("report/before", { question: "切后台前" })]) }),
  });
  board.push(makeSeg3BoardSnapshot());
  await screen.findByTestId("sidebar-project-list");
  await board.user.click(within(pageBar()).getByTestId("overview-open-button"));
  await screen.findByText("切后台前");

  const callsBefore = board.getOverviewCalls();
  board.setOverviewData(overview({ waiting: found([waiting("report/after", { question: "切回前台后" })]) }));
  setDocumentVisibility("hidden");
  setDocumentVisibility("visible");

  await screen.findByText("切回前台后");
  expect(board.getOverviewCalls()).toBeGreaterThan(callsBefore);
});

it("埋错 3（去掉合并查询）：一秒内来 20 次变化，查询不超过 2 次，且最终拿到最新数据", async () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "Date"] });
  const board = mountBoard({
    width: DESKTOP,
    initialOverview: overview({ waiting: found([waiting("report/0", { question: "初始数据" })]) }),
  });
  board.push(makeSeg3BoardSnapshot());
  await act(async () => { await vi.advanceTimersByTimeAsync(100); });

  const callsBefore = board.getOverviewCalls();
  expect(callsBefore).toBeGreaterThanOrEqual(1);

  for (let i = 1; i <= 20; i += 1) {
    board.setOverviewData(overview({ waiting: found([waiting(`report/${String(i)}`, { question: `第 ${String(i)} 次变化` })]) }));
    board.push(makeInboxChanged(1));
    await act(async () => { await vi.advanceTimersByTimeAsync(50); });
  }
  await act(async () => { await vi.advanceTimersByTimeAsync(1_200); });

  const addedCalls = board.getOverviewCalls() - callsBefore;
  expect(addedCalls, "一秒内 20 次变化必须合并成 1～2 次查询").toBeGreaterThanOrEqual(1);
  expect(addedCalls, "一秒内 20 次变化查询不超过 2 次").toBeLessThanOrEqual(2);

  fireEvent.click(within(pageBar()).getByTestId("overview-open-button"));
  await act(async () => { await vi.advanceTimersByTimeAsync(100); });
  expect(document.body.textContent).toContain("第 20 次变化");
});

it("GitHub 没有推送：按默认 60 秒间隔重查，30 秒时不盲目重查", async () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "Date"] });
  const board = mountBoard({
    width: DESKTOP,
    initialOverview: overview({ waiting: found([waiting("report/init", { question: "首轮数据" })]) }),
  });
  board.push(makeSeg3BoardSnapshot());
  await act(async () => { await vi.advanceTimersByTimeAsync(100); });

  const callsBefore = board.getOverviewCalls();
  board.setOverviewData(overview({ waiting: found([waiting("review/repo:1111111111111111#95", { kind: "review", question: "GitHub 新标签单" })]) }));

  await act(async () => { await vi.advanceTimersByTimeAsync(DEFAULT_GITHUB_REFRESH_MS / 2); });
  expect(board.getOverviewCalls(), "未到间隔不应提前轮询").toBe(callsBefore);

  await act(async () => { await vi.advanceTimersByTimeAsync(DEFAULT_GITHUB_REFRESH_MS / 2 + 1_000); });
  expect(board.getOverviewCalls(), "到达间隔应自动重查一次").toBeGreaterThan(callsBefore);
  expect(readEntryCountText(within(pageBar()).getByTestId("overview-open-button"), "zh-CN")).toBe("1");
});

it("GitHub 重查照后台下发的间隔：配成 300 秒时，61 秒不查，过了 300 秒才查", async () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "Date"] });
  const board = mountBoard({ width: DESKTOP, initialOverview: { ...overview({}), githubRefreshSeconds: 300 } });
  board.push(makeSeg3BoardSnapshot());
  await act(async () => { await vi.advanceTimersByTimeAsync(1_000); });

  const callsBefore = board.getOverviewCalls();
  await act(async () => { await vi.advanceTimersByTimeAsync(DEFAULT_GITHUB_REFRESH_MS + 1_000); });
  expect(board.getOverviewCalls(), "配的间隔没到不该查").toBe(callsBefore);
  await act(async () => { await vi.advanceTimersByTimeAsync(240_000); });
  expect(board.getOverviewCalls(), "到了配的间隔要查").toBe(callsBefore + 1);
});

// ---- 打回的测试 ----

const FAKE_TIMERS = ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "Date"] as const;
const settle = async (ms: number): Promise<void> => { await act(async () => { await vi.advanceTimersByTimeAsync(ms); }); };

it.each<{ readonly trigger: string; readonly fire: () => Promise<void> }>([
  { trigger: "切回前台那一下没查到", fire: async () => { setDocumentVisibility("hidden"); setDocumentVisibility("visible"); await settle(1_000); } },
  { trigger: "到点重查没查到", fire: async () => { await settle(DEFAULT_GITHUB_REFRESH_MS + 1_000); } },
])("打回：手上已经有内容时（$trigger），照常显示原来的内容、件数和展开状态，不换成整页查不到", async ({ fire }) => {
  vi.useFakeTimers({ toFake: [...FAKE_TIMERS] });
  const data = overview({
    waiting: found([waiting("report/old", { question: "原来的问题" })]),
    inProgress: found([{
      issue: SAMPLE_ISSUE,
      progress: null,
      childrenTotal: 1,
      children: [{ issue: issue(102, "子任务 A", PROJECT_ID), progress: { stage: "coding", since: NOW_ISO, precision: "exact" }, waitingFor: null }],
    }]),
  });
  const board = mountBoard({ width: DESKTOP, initialOverview: data });
  board.push(makeSeg3BoardSnapshot());
  await settle(100);
  fireEvent.click(within(pageBar()).getByTestId("overview-open-button"));
  await settle(100);
  fireEvent.click(screen.getByRole("button", { name: "展开 #101 的小单" }));
  await settle(100);

  const callsBefore = board.getOverviewCalls();
  board.setOverviewResponse({ status: 503, body: { error: "UNAVAILABLE" } });
  await fire();
  expect(board.getOverviewCalls(), "确实重查过、而且没查到").toBeGreaterThan(callsBefore);

  expect.soft(screen.queryByText(t("zh-CN", "work_overview.load_failed")), "不换成整页查不到").toBeNull();
  expect.soft(screen.queryByText("原来的问题"), "原来的内容还在").not.toBeNull();
  expect.soft(screen.queryByText(/子任务 A/u), "展开的大单还展开着").not.toBeNull();
  expect.soft(readEntryCountText(within(pageBar()).getByTestId("overview-open-button"), "zh-CN"), "入口件数跟页面一致").toBe("1");
});

it.each<{ readonly name: string; readonly delayMs: number; readonly everyMs: number }>([
  { name: "变化比合并窗口来得密", delayMs: 0, everyMs: 200 },
  { name: "一次查询比变化间隔慢", delayMs: 1_000, everyMs: 600 },
])("打回：变化接连不断时页面照样跟着更新，不能等到变化停了才有（$name）", async ({ delayMs, everyMs }) => {
  vi.useFakeTimers({ toFake: [...FAKE_TIMERS] });
  const board = mountBoard({ width: DESKTOP, initialOverview: overview({ waiting: found([]) }) });
  board.push(makeSeg3BoardSnapshot());
  await settle(100);
  const callsBefore = board.getOverviewCalls();

  board.setOverviewDelay(delayMs);
  board.setOverviewData(overview({ waiting: found([waiting("report/busy", { question: "忙的时候报上来的" })]) }));
  for (let elapsed = 0; elapsed < 6_000; elapsed += 100) {
    if (elapsed % everyMs === 0) board.push(makeInboxChanged(1));
    await settle(100);
    board.answerDue();
    await settle(0);
  }

  expect(readEntryCountText(within(pageBar()).getByTestId("overview-open-button"), "zh-CN"), "变化还在来，件数已经跟上").toBe("1");
  expect(board.getOverviewCalls() - callsBefore, "仍然是合并着查，不是来一次查一次").toBeLessThanOrEqual(6_000 / 500);
});

it("打回：从总览点一张单出去，按工单页的「返回」回到总览", async () => {
  const ref = issue(95, "样子图等你看", PROJECT_ID);
  const board = mountBoard({
    width: PHONE,
    initialOverview: overview({ waiting: found([review(ref, 30)]) }),
  });
  board.push(makeSeg3BoardSnapshot());
  await screen.findByTestId("project-list");
  await board.user.click(within(pageBar()).getByTestId("overview-open-button"));
  await board.user.click(await screen.findByRole("button", { name: /样子图等你看/u }));
  await board.user.click(await screen.findByTestId("issue-detail-close"));

  expect(screen.queryByRole("region", { name: t("zh-CN", "work_overview.waiting") }), "返回后还在总览").not.toBeNull();
  expect(within(pageBar()).getByTestId("overview-open-button").getAttribute("aria-pressed")).toBe("true");
});

it("打回：项目上已经没有 AI 了（组解散后），点「最近完成」里的单照样打开那张单", async () => {
  const gone = issue(7, "解散那组做完的单", "repo:9999999999999999");
  const board = mountBoard({ width: DESKTOP, initialOverview: overview({ justMerged: found([merged(gone, 30)]) }) });
  board.push(makeSeg3BoardSnapshot());
  await screen.findByTestId("sidebar-project-list");
  await board.user.click(within(pageBar()).getByTestId("overview-open-button"));
  await board.user.click(await screen.findByRole("button", { name: /解散那组做完的单/u }));

  expect(await screen.findByTestId("issue-detail-view")).toBeTruthy();
});

it("打回：没有要你定的事时，三条杠和入口上的 0 不用「有人在等」的颜色", async () => {
  const board = mountBoard({ width: PHONE, initialOverview: overview({ waiting: found([]) }) });
  board.push(makeSeg3BoardSnapshot());
  await screen.findByTestId("project-list");
  const badge = await within(pageBar()).findByTestId("overview-waiting-badge");
  expect(badge.textContent).toBe("0");
  expect.soft(badge.classList.contains("bg-status-waiting-bg"), "底栏的 0").toBe(false);
  await openAgentOnPhone(board.user);
  const onTrigger = screen.getByTestId("mobile-drawer-waiting-count");
  expect.soft(onTrigger.classList.contains("bg-status-waiting-bg"), "三条杠上的 0").toBe(false);
});

it("打回：总览接口回来的东西不成样子时，看板照常用，件数和页面写查不到，不整页白掉", async () => {
  const board = mountBoard({ width: PHONE, initialBody: {} });
  board.push(makeSeg3BoardSnapshot());
  await screen.findByTestId("project-list");
  await board.user.click(within(pageBar()).getByTestId("overview-open-button"));
  await screen.findByText(t("zh-CN", "work_overview.load_failed"));
  expect(readEntryCountText(within(pageBar()).getByTestId("overview-open-button"), "zh-CN")).toBe(t("zh-CN", "quota.account_unavailable"));
});

it("打回：AI 已经在等你之后问题才登记上来（只来 questions_changed），总览跟着写出那句话", async () => {
  const row = (question: string | null) => overview({ waiting: found([waiting("agent/m1:t2", { question, agentName: "写取数的" })]) });
  const board = mountBoard({ width: DESKTOP, initialOverview: row(null) });
  board.push(makeSeg3BoardSnapshot());
  await screen.findByTestId("sidebar-project-list");
  await board.user.click(within(pageBar()).getByTestId("overview-open-button"));
  await screen.findByRole("region", { name: t("zh-CN", "work_overview.waiting") });

  board.setOverviewData(row("晚一步登记的问题"));
  board.push({ kind: "questions_changed", seq: 1, serverTime: NOW_ISO, pendingCount: 1, changeKind: "registered", questionId: "q:aaa111222333" });

  expect(await screen.findByText("晚一步登记的问题")).toBeTruthy();
});

it.each<{ readonly trigger: string; readonly fire: (board: MountedBoard) => Promise<void> }>([
  { trigger: "切回前台", fire: () => { setDocumentVisibility("hidden"); setDocumentVisibility("visible"); return Promise.resolve(); } },
  { trigger: "断线重连", fire: async (board) => { await board.reconnect([makeSeg3BoardSnapshot()]); } },
])("打回：上一个查询卡着没回来（手机切网常见）时，$trigger 照样重查一遍，不干等它", async ({ fire }) => {
  const board = mountBoard({
    width: DESKTOP,
    initialOverview: overview({ waiting: found([waiting("report/old", { question: "卡住之前的问题" })]) }),
  });
  board.push(makeSeg3BoardSnapshot());
  await screen.findByTestId("sidebar-project-list");
  await board.user.click(within(pageBar()).getByTestId("overview-open-button"));
  await screen.findByText("卡住之前的问题");

  const gate = board.holdNextOverview();
  board.push(makeInboxChanged(1));
  await gate.waitStarted;
  board.setOverviewData(overview({ waiting: found([waiting("report/new", { question: "回来以后的新问题" })]) }));
  await fire(board);

  expect(await screen.findByText("回来以后的新问题", undefined, { timeout: 3_000 })).toBeTruthy();
  gate.release();
});

it("打回：从总览点一张单再返回，工单页原来选的项目筛选还在", async () => {
  const ref = issue(95, "样子图等你看", PROJECT_ID);
  const board = mountBoard({ width: PHONE, initialOverview: overview({ waiting: found([review(ref, 30)]) }) });
  board.push(makeSeg3BoardSnapshot());
  await screen.findByTestId("project-list");
  await board.user.click(within(pageBar()).getByTestId("issues-open-button"));
  const filter = async (): Promise<HTMLSelectElement> => z.instanceof(HTMLSelectElement).parse(await screen.findByTestId("sidebar-project-filter"));
  const chosen = (await filter()).options[1]?.value ?? "";
  await board.user.selectOptions(await filter(), chosen);
  expect((await filter()).value, "先选上一个项目").toBe(chosen);

  await board.user.click(within(pageBar()).getByTestId("overview-open-button"));
  await board.user.click(await screen.findByRole("button", { name: /样子图等你看/u }));
  await board.user.click(await screen.findByTestId("issue-detail-close"));
  await board.user.click(within(pageBar()).getByTestId("issues-open-button"));

  expect((await filter()).value, "筛选没被清掉").toBe(chosen);
});

it("打回：一秒内 20 次变化分成几拨来（拨与拨隔得比静候时间长），查询也不超过 2 次", async () => {
  vi.useFakeTimers({ toFake: [...FAKE_TIMERS] });
  const board = mountBoard({ width: DESKTOP, initialOverview: overview({ waiting: found([]) }) });
  board.push(makeSeg3BoardSnapshot());
  await settle(100);
  const callsBefore = board.getOverviewCalls();

  // 0、280、560、840 毫秒各来 5 次，20 次都在一秒以内。
  for (let burst = 0; burst < 4; burst += 1) {
    for (let i = 0; i < 5; i += 1) board.push(makeInboxChanged(1));
    await settle(280);
  }
  await settle(2_000);

  const added = board.getOverviewCalls() - callsBefore;
  expect(added, "一秒内 20 次变化查询不超过 2 次").toBeLessThanOrEqual(2);
  expect(added, "变化过后确实查过").toBeGreaterThanOrEqual(1);
});

it("打回：件数查不到时，别的 AI 在等你，三条杠上的琥珀点照样在", async () => {
  const board = mountBoard({ width: PHONE, initialStatus: 500, initialBody: { error: "INTERNAL_ERROR" } });
  // 快照里 m1:t2 正在等批准；打开的是 m1:t1。
  board.push(makeSeg3BoardSnapshot());
  await openAgentOnPhone(board.user);
  await waitFor(() => {
    expect(screen.getByTestId("mobile-drawer-waiting-count").textContent).toBe(t("zh-CN", "quota.account_unavailable"));
  });

  expect(screen.queryByTestId("mobile-drawer-waiting-dot")).not.toBeNull();
});
