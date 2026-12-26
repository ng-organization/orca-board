import { parseAlertNavigationUrl, parseJson, type AlertNavigationTarget } from "@orca-board/contract";
import type { Locator, Page } from "playwright-core";
import { expect, it } from "vitest";
import { z } from "zod";
import { holdsFor } from "../board-live-terminal-test-fixture.ts";
import type { AlertWindows, AskKind } from "./alert-question-landing-test-fixture.ts";
import {
  DESKTOP_1280,
  IPHONE,
  expectConversationOpenOn,
  focusTerminalInputOnPage,
  withReturnBoard,
  withUncommittedImeComposition,
  type ReturnAi,
  type ReturnAlertBackend,
  type ReturnBoardHandle,
  type ReturnSubSurface,
} from "./alert-return-to-conversation-test-fixture.ts";
import { waitPastReadPause } from "./approval-card-swap-double-tap-test-fixture.ts";
import { aiSays, ownerSays, press, type BoardDevice } from "./board-wide-layout-scrollbar-test-fixture.ts";

// 看板正开着某个 AI 的终端画面、旧会话或会话列表时，点它「等你回答」「等你批准」的手机提醒：
// 都退出当时的子界面，回到这个 AI 当前的对话，停在提醒说的那个问题上；
// 问题已经答过或找不到，切回当前对话最新处且页面不出报错；
// 正在终端画面里打了一半的字，不许因为切走而送给后台；电脑鼠标操作不退步。

const PROJECT_NAME = "社交内容工厂";
const FAST_WINDOWS: AlertWindows = { holdMs: 40, mergeMs: 50 };

const OLD_SESSION_SUMMARY = "**上周发布复盘已归档。**12 条链接都核完入表。";
const PROGRESS_LINE =
  "**第 1 批已核对。**后文按「先小红书、再抖音」的顺序发，README 里的发版步骤也照改；标题、封面、话题标签都对过一遍。";

const COPYWRITER: ReturnAi = {
  address: "t1",
  id: "m1:t1",
  name: "选题整理工人",
  conversation: [
    ownerSays(1, "把本周选题按平台分好。"),
    aiSays(2, "**已分好三组。**小红书 6 条、抖音 4 条、B 站 2 条。"),
  ],
};

const PUBLISHER: ReturnAi = {
  address: "t2",
  id: "m1:t2",
  name: "发布工人（竖屏与宽屏）",
  previousConversation: [
    ownerSays(1, "先把上周发布复盘整出来。"),
    aiSays(2, OLD_SESSION_SUMMARY),
  ],
  conversation: [
    ownerSays(1, "封面和文案都好了就发。"),
    ...[1, 2, 3, 4, 5, 6, 7, 8].map((batch) =>
      aiSays(1 + batch, PROGRESS_LINE.replace("1", String(batch)).repeat(2)),
    ),
  ],
};

const ASK_TITLE = "这批内容今晚发，还是等明早 9:00 再发？";
const ASK_PAYLOAD = {
  source: "hook",
  kind: "ask_user",
  askUser: {
    items: [{
      question: ASK_TITLE,
      multiSelect: false,
      allowFreeText: false,
      options: [{ label: "今晚就发" }, { label: "明早 9:00 发" }],
    }],
  },
};

const APPROVAL_COMMAND = "pnpm run publish:xiaohongshu -- --batch 本周选题";
const APPROVAL_PAYLOAD = {
  source: "hook",
  kind: "approval",
  approval: {
    toolName: "Bash",
    summary: "发布到小红书",
    command: APPROVAL_COMMAND,
    inputPreview: null,
    suggestions: [],
  },
};

const TONIGHT_ANSWER = {
  kind: "ask_user",
  answers: [{ question: ASK_TITLE, selectedLabels: ["今晚就发"] }],
};
const LATEST_REPLY = "**都发出去了。**小红书 6 条、抖音 4 条，链接已贴进表里。";

const SUB_SURFACES: readonly { readonly label: string; readonly surface: ReturnSubSurface }[] = [
  { label: "终端画面", surface: "terminal" },
  { label: "旧会话", surface: "old_session" },
  { label: "会话列表", surface: "session_list" },
];

function parsePayloadLink(payloadText: string): AlertNavigationTarget | null {
  return parseAlertNavigationUrl(
    parseJson(payloadText, z.looseObject({ url: z.string() })).url,
    "https://board.example",
  );
}

function viewportHeightOf(device: BoardDevice): number {
  return device.context.viewport?.height ?? IPHONE.context.viewport.height;
}

async function expectWhollyOnScreen(device: BoardDevice, target: Locator, what: string): Promise<void> {
  const maxHeight = viewportHeightOf(device);
  await expect
    .poll(
      async () => {
        const box = (await target.count()) === 1 ? await target.boundingBox() : null;
        return box !== null && box.y >= 0 && box.y + box.height <= maxHeight;
      },
      { message: `${what}整块都在屏幕可视区内`, timeout: 5_000 },
    )
    .toBe(true);
}

async function expectSubSurfacesClosed(page: Page): Promise<void> {
  await expect
    .poll(
      async () => ({
        terminal: await page.getByTestId("terminal-screen-view").filter({ visible: true }).count(),
        sessions: await page.getByTestId("sessions-drawer").filter({ visible: true }).count(),
        oldSession: await page.getByTestId("back-to-current-session-button").filter({ visible: true }).count(),
      }),
      { message: "已退出终端画面、旧会话和会话列表", timeout: 5_000 },
    )
    .toEqual({ terminal: 0, sessions: 0, oldSession: 0 });
}

async function expectStoppedAtAlertedQuestion(
  page: Page,
  questionId: string,
  earlierId: string,
): Promise<Locator> {
  await expectSubSurfacesClosed(page);
  const view = await expectConversationOpenOn(page, PUBLISHER);
  const labels: Readonly<Record<string, string>> = {
    [questionId]: "提醒说的那个问题",
    [earlierId]: "更早问的另一个问题",
  };
  await expect
    .poll(
      async () => {
        const visibleCards: string[] = [];
        for (const [id, label] of Object.entries(labels)) {
          const selector = `[data-testid="ask-user-dock-${id}"], [data-testid="approval-dock-${id}"]`;
          if (await view.locator(selector).isVisible()) visibleCards.push(label);
        }
        return visibleCards;
      },
      { message: "回到当前对话并停在提醒说的那个问题卡片上", timeout: 5_000 },
    )
    .toEqual(["提醒说的那个问题"]);
  return view;
}

async function verifyAskLandingAndSelectOption(
  board: ReturnBoardHandle,
  questionId: string,
  earlierId: string,
): Promise<void> {
  const view = await expectStoppedAtAlertedQuestion(board.page, questionId, earlierId);
  await expectWhollyOnScreen(board.device, view.getByText(ASK_TITLE), "问题标题");
  const paintedAtMs = z.number().parse(
    await board.page.evaluate(
      "new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(() => done(performance.now()))))",
    ),
  );
  await waitPastReadPause(board.page, paintedAtMs, 600);
  await press(board.device, view.getByText("明早 9:00 发", { exact: true }));
  await expect
    .poll(() => view.getByRole("radio", { name: "明早 9:00 发" }).isChecked(), { message: "选中该选项" })
    .toBe(true);
  expect(board.pageErrors).toEqual([]);
}

async function verifyApprovalLandingOnScreen(
  board: ReturnBoardHandle,
  questionId: string,
  earlierId: string,
): Promise<void> {
  const view = await expectStoppedAtAlertedQuestion(board.page, questionId, earlierId);
  await expectWhollyOnScreen(board.device, view.getByTestId("question-command-text").getByText(APPROVAL_COMMAND), "要批准的命令");
  await expectWhollyOnScreen(board.device, view.getByTestId(`question-allow-once-${questionId}`), "「允许」按钮");
  expect(board.pageErrors).toEqual([]);
}

/**
 * 先为 `alerted` 推出一条真提醒，再把后台时钟往回拨 5 秒登记另一个更早的问题 `earlier`，随后把时钟拨回原处：
 * 这样后台按提问时间排出的列表里 `earlier` 在前、`alerted` 在后，看板若只挑最早的就会停错。
 */
async function pushAlertWithEarlierPendingQuestion(
  backend: ReturnAlertBackend,
  kind: AskKind,
  alerted: unknown,
  earlier: unknown,
): Promise<{ readonly payload: string; readonly questionId: string; readonly earlierId: string }> {
  const questionId = await backend.registerQuestion(PUBLISHER, alerted);
  await backend.block(PUBLISHER, kind);
  const payload = await backend.waitForAlert(1);
  backend.clock.advance(-5_000);
  const earlierId = await backend.registerQuestion(PUBLISHER, earlier);
  backend.clock.advance(5_000);
  expect(
    (await backend.listQuestions()).map((q) => q.id),
    "后台问题列表次序：更早的排在提醒说的那个前面",
  ).toEqual([earlierId, questionId]);
  expect(parsePayloadLink(payload)?.questionId, "真后台推出的提醒带着那个问题的问题号").toBe(questionId);
  return { payload, questionId, earlierId };
}

async function prepareAnsweredAlert(
  backend: ReturnAlertBackend,
): Promise<{ readonly payload: string; readonly questionId: string }> {
  const questionId = await backend.registerQuestion(PUBLISHER, ASK_PAYLOAD);
  await backend.block(PUBLISHER, "question");
  const payload = await backend.waitForAlert(1);
  expect(await backend.answer(questionId, TONIGHT_ANSWER), "问题已被交办人答掉").toEqual({ status: 200, code: "" });
  await backend.resume(PUBLISHER);
  backend.appendCurrentRecords(PUBLISHER, [ownerSays(20, "今晚就发。"), aiSays(21, LATEST_REPLY)]);
  return { payload, questionId };
}

async function isLatestReplyInScrollViewport(view: Locator): Promise<boolean> {
  const area = await view.getByTestId("conversation-scroll").boundingBox();
  const latest = view.getByText("链接已贴进表里");
  const box = (await latest.count()) === 1 ? await latest.boundingBox() : null;
  return area !== null && box !== null && box.y >= area.y && box.y + box.height <= area.y + area.height;
}

async function expectReturnedAtLatestWithoutError(board: ReturnBoardHandle): Promise<void> {
  const { page, pageErrors } = board;
  await expectSubSurfacesClosed(page);
  const view = await expectConversationOpenOn(page, PUBLISHER);
  await expect
    .poll(() => isLatestReplyInScrollViewport(view), {
      message: "切回当前对话最新处，最新那段话整块露在对话滚动区内",
      timeout: 5_000,
    })
    .toBe(true);
  expect(
    await view.locator('[data-testid^="ask-user-dock-"], [data-testid^="approval-dock-"]').count(),
    "没有待答问题卡片",
  ).toBe(0);
  expect(await page.getByRole("alert").filter({ visible: true }).allInnerTexts(), "页面上不出报错提示").toEqual([]);
  expect(pageErrors, "页面没有未捕获异常").toEqual([]);
}

function sceneOptions(device: BoardDevice = IPHONE) {
  return { projectName: PROJECT_NAME, ais: [COPYWRITER, PUBLISHER], windows: FAST_WINDOWS, device };
}

type RecordedInput = ReturnType<ReturnAlertBackend["inputSince"]>;

const BrowserTimelineEventSchema = z.object({
  atMs: z.number(),
  kind: z.string(),
  detail: z.string(),
});

const BrowserTimelineReadSchema = z.array(BrowserTimelineEventSchema);

interface TimelineEntry {
  readonly atMs: number;
  readonly relMs: number;
  readonly source: "browser" | "node";
  readonly kind: string;
  readonly detail: string;
}

const nowMs = (): number => performance.timeOrigin + performance.now();

const INSTALL_IME_TIMELINE_SCRIPT = `(() => {
  const events = [];
  const record = (kind, detail) => {
    events.push({ atMs: performance.timeOrigin + performance.now(), kind, detail });
  };
  const describeTarget = (el) => {
    if (!el) return "null";
    const tag = el.tagName ? el.tagName.toLowerCase() : String(el);
    const dataTestId = typeof el.getAttribute === "function" ? el.getAttribute("data-testid") : null;
    const id = el.id || null;
    const rawText = typeof el.textContent === "string" ? el.textContent.replace(/\\s+/gu, " ").trim() : "";
    const text = rawText.length > 40 ? rawText.slice(0, 40) : rawText;
    return JSON.stringify({ tag, dataTestId, id, text });
  };
  const inputSelector = '[data-testid="terminal-input-proxy"]';
  let removedRecorded = false;
  const inputEl = document.querySelector(inputSelector);
  let hadInput = inputEl !== null;
  const seenBlurEvents = new WeakSet();
  const seenCompositionEndEvents = new WeakSet();
  const seenMessages = new WeakSet();
  const isInputTarget = (target) =>
    (inputEl !== null && target === inputEl) ||
    (target && typeof target.closest === "function" && Boolean(target.closest(inputSelector)));
  const onBlur = (event) => {
    if (!event || seenBlurEvents.has(event) || !isInputTarget(event.target)) return;
    seenBlurEvents.add(event);
    record("input_blur", "relatedTarget=" + describeTarget(event.relatedTarget));
  };
  const onCompositionEnd = (event) => {
    if (!event || seenCompositionEndEvents.has(event) || !isInputTarget(event.target)) return;
    seenCompositionEndEvents.add(event);
    record("compositionend", "data=" + JSON.stringify(event.data ?? ""));
  };
  const onMessage = (event) => {
    if (!event || seenMessages.has(event)) return;
    seenMessages.add(event);
    const msg = event.data;
    const summary = msg && typeof msg === "object" && "type" in msg ? String(msg.type) : typeof msg;
    record("page_message", "data=" + JSON.stringify(summary));
  };
  const observer = new MutationObserver(() => {
    const exists = document.querySelector(inputSelector) !== null;
    if (exists) {
      hadInput = true;
      return;
    }
    if (hadInput && !removedRecorded) {
      removedRecorded = true;
      record("input_removed", "selector=" + inputSelector);
    }
  });
  const sw = navigator.serviceWorker;
  const originalDispatchEvent = sw && typeof sw.dispatchEvent === "function" ? sw.dispatchEvent : null;
  const wrappedDispatchEvent = originalDispatchEvent
    ? function (event) {
        if (event && event.type === "message") onMessage(event);
        return originalDispatchEvent.call(this, event);
      }
    : null;
  document.addEventListener("blur", onBlur, true);
  document.addEventListener("compositionend", onCompositionEnd, true);
  if (inputEl !== null) {
    inputEl.addEventListener("blur", onBlur);
    inputEl.addEventListener("compositionend", onCompositionEnd);
  }
  if (sw && wrappedDispatchEvent) sw.dispatchEvent = wrappedDispatchEvent;
  if (sw) sw.addEventListener("message", onMessage);
  observer.observe(document.documentElement, { childList: true, subtree: true });
  globalThis.__orca2068Timeline = {
    read: () => events.slice(),
    cleanup: () => {
      document.removeEventListener("blur", onBlur, true);
      document.removeEventListener("compositionend", onCompositionEnd, true);
      if (inputEl !== null) {
        inputEl.removeEventListener("blur", onBlur);
        inputEl.removeEventListener("compositionend", onCompositionEnd);
      }
      if (sw) {
        sw.removeEventListener("message", onMessage);
        if (wrappedDispatchEvent && sw.dispatchEvent === wrappedDispatchEvent && originalDispatchEvent) {
          sw.dispatchEvent = originalDispatchEvent;
        }
      }
      observer.disconnect();
    },
  };
  return hadInput;
})()`;

const READ_IME_TIMELINE_SCRIPT = "globalThis.__orca2068Timeline ? globalThis.__orca2068Timeline.read() : []";

const CLEANUP_IME_TIMELINE_SCRIPT = `(() => {
  const handle = globalThis.__orca2068Timeline;
  if (!handle) return [];
  const events = handle.read();
  handle.cleanup();
  delete globalThis.__orca2068Timeline;
  return events;
})()`;

function isInputEmpty(recorded: RecordedInput): boolean {
  return (
    recorded.attachBytes === "" &&
    recorded.inputRpcMethods.length === 0 &&
    recorded.inputPostPaths.length === 0
  );
}

function buildSortedTimeline(
  startAtMs: number,
  nodeEvents: readonly Omit<TimelineEntry, "relMs" | "source">[],
  browserEvents: readonly z.infer<typeof BrowserTimelineEventSchema>[],
  recorded: RecordedInput,
): readonly TimelineEntry[] {
  const entries: TimelineEntry[] = [];
  for (const evt of nodeEvents) {
    entries.push({ atMs: evt.atMs, relMs: evt.atMs - startAtMs, source: "node", kind: evt.kind, detail: evt.detail });
  }
  for (const evt of browserEvents) {
    entries.push({ atMs: evt.atMs, relMs: evt.atMs - startAtMs, source: "browser", kind: evt.kind, detail: evt.detail });
  }
  if (recorded.firstAttachByteAtMs !== null) {
    entries.push({
      atMs: recorded.firstAttachByteAtMs,
      relMs: recorded.firstAttachByteAtMs - startAtMs,
      source: "node",
      kind: "backend_first_attach_byte",
      detail: `hex=${recorded.attachHex}`,
    });
  }
  if (recorded.firstInputPostAtMs !== null) {
    entries.push({
      atMs: recorded.firstInputPostAtMs,
      relMs: recorded.firstInputPostAtMs - startAtMs,
      source: "node",
      kind: "backend_first_input_post",
      detail: `paths=${JSON.stringify(recorded.inputPostPaths)} bodyBytes=${JSON.stringify(recorded.inputPostBodyBytes)}`,
    });
  }
  if (recorded.firstInputRpcAtMs !== null) {
    entries.push({
      atMs: recorded.firstInputRpcAtMs,
      relMs: recorded.firstInputRpcAtMs - startAtMs,
      source: "node",
      kind: "backend_first_input_rpc",
      detail: `methods=${JSON.stringify(recorded.inputRpcMethods)}`,
    });
  }
  entries.sort((a, b) => a.atMs - b.atMs);
  return entries;
}

function formatRecordedDiagnostic(
  recorded: RecordedInput,
  timeline: readonly TimelineEntry[],
): string {
  return JSON.stringify({
    attachHex: recorded.attachHex,
    attachText: recorded.attachBytes,
    inputRpcMethods: recorded.inputRpcMethods,
    inputPostPaths: recorded.inputPostPaths,
    inputPostBodyBytes: recorded.inputPostBodyBytes,
    timeline,
  });
}

it.each(SUB_SURFACES)(
  "手机 390×844 触屏（等你回答，正开着$label）：点提醒后回到当前对话、停在那个问题上，手指能选",
  async ({ surface }) => {
    await withReturnBoard(sceneOptions(IPHONE), async (board, backend) => {
      await board.openConversation(PUBLISHER);
      await board.openSurface(PUBLISHER, surface);
      const { payload, questionId, earlierId } = await pushAlertWithEarlierPendingQuestion(
        backend,
        "question",
        ASK_PAYLOAD,
        APPROVAL_PAYLOAD,
      );

      await board.tapWhileOpen(payload);

      await verifyAskLandingAndSelectOption(board, questionId, earlierId);
      expect(board.pageErrors).toEqual([]);
    });
  },
);

it.each(SUB_SURFACES)(
  "手机 390×844 触屏（等你批准，正开着$label）：点提醒后回到当前对话、停在要批准的那个问题上",
  async ({ surface }) => {
    await withReturnBoard(sceneOptions(IPHONE), async (board, backend) => {
      await board.openConversation(PUBLISHER);
      await board.openSurface(PUBLISHER, surface);
      const { payload, questionId, earlierId } = await pushAlertWithEarlierPendingQuestion(
        backend,
        "permission",
        APPROVAL_PAYLOAD,
        ASK_PAYLOAD,
      );

      await board.tapWhileOpen(payload);

      await verifyApprovalLandingOnScreen(board, questionId, earlierId);
      expect(board.pageErrors).toEqual([]);
    });
  },
);

it.each(SUB_SURFACES)(
  "手机 390×844 触屏（问题已经答过，正开着$label）：点旧提醒后切回当前对话最新处，页面上不出报错",
  async ({ surface }) => {
    await withReturnBoard(sceneOptions(IPHONE), async (board, backend) => {
      await board.openConversation(PUBLISHER);
      const { payload, questionId } = await prepareAnsweredAlert(backend);
      expect(await backend.answer(questionId, TONIGHT_ANSWER), "后台确认该问题已答过").toEqual({
        status: 409,
        code: "QUESTION_ALREADY_RESOLVED",
      });
      await board.openSurface(PUBLISHER, surface);

      await board.tapWhileOpen(payload);

      await expectReturnedAtLatestWithoutError(board);
    });
  },
);

it("手机 390×844 触屏（问题已找不到，正开着终端画面）：后台已不记得那个问题时点旧提醒，切回当前对话最新处且不出报错", async () => {
  await withReturnBoard(sceneOptions(IPHONE), async (board, backend) => {
    await board.openConversation(PUBLISHER);
    const { payload, questionId } = await prepareAnsweredAlert(backend);
    backend.clock.advance(10 * 60_000);
    await backend.listQuestions();
    expect(await backend.answer(questionId, TONIGHT_ANSWER), "后台已找不到该问题").toEqual({
      status: 404,
      code: "QUESTION_NOT_FOUND",
    });
    await board.openSurface(PUBLISHER, "terminal");

    await board.tapWhileOpen(payload);

    await expectReturnedAtLatestWithoutError(board);
  });
});

async function verifyUncommittedImeDoesNotLeakOnAlertTap(
  options: ReturnType<typeof sceneOptions> & {
    readonly onBrowserPost?: (
      record: { readonly receivedAtMs: number; readonly path: string },
      deliver: () => void,
    ) => void;
  },
  afterTap?: () => void,
): Promise<readonly string[]> {
  let finalPageErrors: readonly string[] = [];
  await withReturnBoard(options, async (board, backend) => {
    await board.openConversation(PUBLISHER);
    await board.openSurface(PUBLISHER, "terminal");
    await focusTerminalInputOnPage(IPHONE, board.page);

    await board.page.keyboard.type("ok");
    await expect
      .poll(() => backend.attachTextOf(PUBLISHER), { message: "确认终端附着输入通道已连通", timeout: 3_000 })
      .toBe("ok");

    const baseline = backend.markInput(PUBLISHER);
    const { payload, questionId, earlierId } = await pushAlertWithEarlierPendingQuestion(
      backend,
      "question",
      ASK_PAYLOAD,
      APPROVAL_PAYLOAD,
    );

    const startAtMs = nowMs();
    const nodeEvents: Omit<TimelineEntry, "relMs" | "source">[] = [
      { atMs: startAtMs, kind: "ime_composition_start", detail: "draft=\"nihao\"" },
    ];
    const readBrowserEvents = async (): Promise<readonly z.infer<typeof BrowserTimelineEventSchema>[]> => {
      if (board.page.isClosed()) return [];
      return BrowserTimelineReadSchema.parse(await board.page.evaluate(READ_IME_TIMELINE_SCRIPT));
    };
    const formatFailure = async (): Promise<string> => {
      const browserEvents = await readBrowserEvents();
      const latestInput = backend.inputSince(baseline);
      const timeline = buildSortedTimeline(startAtMs, nodeEvents, browserEvents, latestInput);
      return formatRecordedDiagnostic(latestInput, timeline);
    };

    await board.page.evaluate(INSTALL_IME_TIMELINE_SCRIPT);
    try {
      await withUncommittedImeComposition(board.page, "nihao", async () => {
        const beforeTapOk = await holdsFor(() => backend.inputSince(baseline).attachBytes === "", 200);
        const beforeTapDiagnostic = beforeTapOk ? "" : await formatFailure();
        expect(
          beforeTapOk,
          `选字上屏前不往后台送拼音；实际收到: ${beforeTapDiagnostic}`,
        ).toBe(true);

        nodeEvents.push({ atMs: nowMs(), kind: "tap_while_open_start", detail: "payload" });
        await board.tapWhileOpen(payload);
        nodeEvents.push({ atMs: nowMs(), kind: "tap_while_open_done", detail: "payload" });
        afterTap?.();

        const view = await expectStoppedAtAlertedQuestion(board.page, questionId, earlierId);
        await expectWhollyOnScreen(IPHONE, view.getByText(ASK_TITLE), "问题标题");
        const holdsOk = await holdsFor(() => isInputEmpty(backend.inputSince(baseline)), 800);
        const holdsDiagnostic = holdsOk ? "" : await formatFailure();
        expect(
          holdsOk,
          `因切回对话卸载终端画面时，打了一半的字没有送给后台；实际收到: ${holdsDiagnostic}`,
        ).toBe(true);
      });
      const afterComposition = backend.inputSince(baseline);
      const afterDiagnostic = isInputEmpty(afterComposition) ? "" : await formatFailure();
      expect(
        {
          attachBytes: afterComposition.attachBytes,
          inputRpcMethods: afterComposition.inputRpcMethods,
          inputPostPaths: afterComposition.inputPostPaths,
        },
        `离开终端画面后后台收到的输入: ${afterDiagnostic}`,
      ).toEqual({
        attachBytes: "",
        inputRpcMethods: [],
        inputPostPaths: [],
      });
      finalPageErrors = board.pageErrors;
    } finally {
      if (!board.page.isClosed()) {
        await board.page.evaluate(CLEANUP_IME_TIMELINE_SCRIPT);
      }
    }
  });
  return finalPageErrors;
}

it("手机 390×844 触屏（终端画面里打了一半的字）：输入法正在拼字尚未上屏时点提醒切走，回到对话停在那个问题上且后台收不到任何输入", async () => {
  expect(await verifyUncommittedImeDoesNotLeakOnAlertTap(sceneOptions(IPHONE))).toEqual([]);
});

it("手机 390×844 触屏（回归 #2095）：浏览器 request 事件晚于 markInput 到达时，离开前打的 ok 不会被算成离开时送出的输入", async () => {
  const heldDeliveries: Array<{ readonly path: string; readonly deliver: () => void }> = [];
  const deliveredAfterMark: string[] = [];
  const pageErrors = await verifyUncommittedImeDoesNotLeakOnAlertTap(
    {
      ...sceneOptions(IPHONE),
      onBrowserPost: (record, deliver) => {
        heldDeliveries.push({
          path: record.path,
          deliver: () => {
            deliveredAfterMark.push(record.path);
            deliver();
          },
        });
      },
    },
    () => {
      for (const item of heldDeliveries.splice(0)) item.deliver();
    },
  );
  expect(
    deliveredAfterMark.some((path) => /\/screen\/input$/u.test(path)),
    "被扣住的浏览器 /screen/input 请求事件确在 markInput 之后才投递",
  ).toBe(true);
  expect(pageErrors).toEqual([]);
});

it("电脑 1280×800 鼠标：开着同一个 AI 的终端画面时收到「等你批准」提醒，切回当前对话停在要批准的那个问题上", async () => {
  await withReturnBoard(sceneOptions(DESKTOP_1280), async (board, backend) => {
    await board.openConversation(PUBLISHER);
    await board.openSurface(PUBLISHER, "terminal");
    const { payload, questionId, earlierId } = await pushAlertWithEarlierPendingQuestion(
      backend,
      "permission",
      APPROVAL_PAYLOAD,
      ASK_PAYLOAD,
    );

    await board.tapWhileOpen(payload);

    await verifyApprovalLandingOnScreen(board, questionId, earlierId);
    expect(board.pageErrors).toEqual([]);
  });
});

it("电脑 1280×800 鼠标（不退步）：正看着别的 AI 时收到「等你回答」提醒，左栏和右边对话区都切过去并停在那个问题上，鼠标能选", async () => {
  await withReturnBoard(sceneOptions(DESKTOP_1280), async (board, backend) => {
    await board.openConversation(COPYWRITER);
    const { payload, questionId, earlierId } = await pushAlertWithEarlierPendingQuestion(
      backend,
      "question",
      ASK_PAYLOAD,
      APPROVAL_PAYLOAD,
    );

    await board.tapWhileOpen(payload);

    await verifyAskLandingAndSelectOption(board, questionId, earlierId);
    await expect
      .poll(() =>
        board.page
          .getByTestId("sidebar-project-list")
          .getByTestId(`agent-row-${PUBLISHER.id}`)
          .getAttribute("aria-selected"),
      )
      .toBe("true");
  });
});
