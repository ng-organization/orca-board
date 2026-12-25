import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CONTRACT_VERSION, CONTRACT_VERSION_HEADER, parseJson } from "@orca-board/contract";
import type { Locator, Page } from "playwright-core";
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import { z } from "zod";
import type { ResolvedBoardDist } from "../../board-browser-test-fixture.ts";
import { expectCardFitsPhone } from "../../board-observed-claude-ask-1058-page-test-fixture.ts";
import {
  PHONE,
  isAnswerPost,
  openConversation,
  press,
  readLayout,
  withBoardPage,
  type BoardDevice,
} from "../../board-observed-question-keys-page-test-fixture.ts";
import {
  listQuestions,
  resolveObservedBoardDist,
  withObservedBoard,
  type FakeAiSpec,
  type ObservedBoard,
  type SelectScreen,
} from "../../board-observed-question-keys-test-fixture.ts";
import { lineTerminalColumns } from "./approval-box-panel.ts";
import { claudeScreen, pickerStops } from "./questions.claude-terminal-test-fixture.ts";

const NAME = "claude-screen-approval";
const HOME_MARKER = "〈HOME〉";
const ZH_HOME_NOTE = "〈HOME〉 处的原文是你主目录的完整路径";
const ZH_CHEVRON_NOTE = "带 › 的是终端上的一行（长命令会占几行），其余是卡上折的";
const ZH_TOO_LONG_READONLY = "内容太长，看板读不全，请回终端批";
const TAIL_TOKEN = "rm -rf";

function selectScreenFrom(screen: string): SelectScreen {
  const lines = screen.split("\n");
  const stops = pickerStops(screen);
  const first = stops[0] ?? 0;
  const end = lines.findIndex((line, at) => at > (stops.at(-1) ?? 0) && line === "");
  const indent = /^ */u.exec((lines[first] ?? "").replace(/❯/u, " "))?.[0].slice(0, -2) ?? " ";
  const options = stops.map((at, index) => ({
    label: [
      (lines[at] ?? "").replace(/^ *[❯ ] \d+\. /u, ""),
      ...lines.slice(at + 1, stops[index + 1] ?? end),
    ].join("\n"),
  }));
  return {
    kind: "select",
    indent,
    cursor: 0,
    showCursor: true,
    above: lines.slice(0, first),
    options,
    below: lines.slice(end),
    after: "✻ Running… (esc to interrupt)",
    afterCancel: claudeScreen("list-idle"),
  };
}

function makeWideBashApprovalScreen(command: string): { readonly screen: string; readonly columns: number } {
  const transcriptCall = `● Bash(${command})`;
  const bodyRow = ` ${command}`;
  const contentRows = [
    transcriptCall,
    "  ⎿  Waiting…",
    " Bash command",
    " Clean stale build directories after archiving artifacts",
    bodyRow,
    " Do you want to proceed?",
    " ❯ 1. Yes",
    "   2. Yes, and switch to auto mode · auto mode handles these prompts for you",
    "   3. No",
    " tab to amend · ctrl+x r to report unwanted prompt · esc to cancel",
  ];
  const columns = Math.max(220, ...contentRows.map((row) => lineTerminalColumns(row)));
  const topRule = "─".repeat(columns);
  const dashed = "╌".repeat(columns);
  const screen = [
    transcriptCall,
    "  ⎿  Waiting…",
    "",
    topRule,
    " Bash command",
    " Clean stale build directories after archiving artifacts",
    "",
    dashed,
    bodyRow,
    dashed,
    "",
    " Do you want to proceed?",
    " ❯ 1. Yes",
    "   2. Yes, and switch to auto mode · auto mode handles these prompts for you",
    "   3. No",
    "",
    " tab to amend · ctrl+x r to report unwanted prompt · esc to cancel",
  ].join("\n");
  return { screen, columns };
}

function buildHalfDrawnWriteScreen(fullScreen: string): string {
  const lines = fullScreen.split("\n");
  const firstDash = lines.findIndex((row) => row.startsWith("╌".repeat(20)));
  if (firstDash < 0) throw new Error("完整画面缺少虚线行");
  return lines.slice(0, firstDash + 2).join("\n");
}

const BoxInspectionSchema = z.object({
  pageScrollWidth: z.number(),
  pageClientWidth: z.number(),
  hasOverflowingElement: z.boolean(),
  hasNonZeroScrollLeft: z.boolean(),
  tailVisibleWithoutHorizontalScroll: z.boolean(),
  commandRowVisualLines: z.number(),
  commandRowChevronCount: z.number(),
  homeBadgeCount: z.number(),
  separatorCount: z.number(),
  maxSeparatorHeight: z.number(),
  reconstructedText: z.string(),
});

const INSPECT_BOX_JS = String.raw`(({ testId, tailToken, dashedLen }) => {
  const card = document.querySelector('[data-testid="' + testId + '"]');
  const commandBox = card ? card.querySelector('[data-testid="question-command-text"]') : null;
  if (!card || !commandBox) throw new Error("missing approval dock or command box");

  const allInCard = [card, ...card.querySelectorAll("*")];
  const hasOverflowingElement = allInCard.some((el) => el.scrollWidth > el.clientWidth + 1);
  const hasNonZeroScrollLeft = allInCard.some((el) => el.scrollLeft !== 0);

  let rowContainer = commandBox;
  while (rowContainer.children.length === 1) {
    rowContainer = rowContainer.firstElementChild;
  }
  const children = [...rowContainer.children];
  const dashed = "╌".repeat(dashedLen);
  let separatorCount = 0;
  let maxSeparatorHeight = 0;
  let commandRowEl = null;

  const restoredLines = children.map((child) => {
    const isSep =
      child.tagName === "HR" ||
      child.getAttribute("role") === "separator" ||
      ((child.textContent || "").length === 0 && child.children.length === 0);
    if (isSep) {
      separatorCount += 1;
      maxSeparatorHeight = Math.max(maxSeparatorHeight, child.getBoundingClientRect().height);
      return dashed;
    }
    const text = child.textContent || "";
    if (text.includes(tailToken)) commandRowEl = child;
    return text.startsWith("›") ? text.slice(1) : text;
  });

  let tailVisibleWithoutHorizontalScroll = false;
  let commandRowVisualLines = 0;
  let commandRowChevronCount = 0;

  if (commandRowEl) {
    const rowRect = commandRowEl.getBoundingClientRect();
    const lineHeight = Number.parseFloat(getComputedStyle(commandRowEl).lineHeight) || 18;
    commandRowVisualLines = rowRect.height / lineHeight;
    const rowText = commandRowEl.textContent || "";
    commandRowChevronCount = [...rowText].filter((ch) => ch === "›").length;

    const walker = document.createTreeWalker(commandRowEl, NodeFilter.SHOW_TEXT);
    let hitNode = null;
    let hitOffset = -1;
    while (walker.nextNode()) {
      const val = walker.currentNode.nodeValue || "";
      const idx = val.lastIndexOf(tailToken);
      if (idx >= 0) {
        hitNode = walker.currentNode;
        hitOffset = idx;
      }
    }
    if (hitNode && hitOffset >= 0) {
      const range = document.createRange();
      range.setStart(hitNode, hitOffset);
      range.setEnd(hitNode, hitOffset + tailToken.length);
      const tailRect = range.getBoundingClientRect();
      const cardRect = card.getBoundingClientRect();
      tailVisibleWithoutHorizontalScroll =
        tailRect.width > 0 &&
        tailRect.height > 0 &&
        tailRect.left >= cardRect.left - 1 &&
        tailRect.right <= cardRect.right + 1 &&
        tailRect.right <= document.documentElement.clientWidth + 1;
    }
  }

  const homeBadgeCount = [...commandBox.querySelectorAll("*")].filter(
    (el) => el.children.length === 0 && el.textContent === "〈HOME〉" && el.className.trim().length > 0,
  ).length;

  return {
    pageScrollWidth: document.documentElement.scrollWidth,
    pageClientWidth: document.documentElement.clientWidth,
    hasOverflowingElement,
    hasNonZeroScrollLeft,
    tailVisibleWithoutHorizontalScroll,
    commandRowVisualLines,
    commandRowChevronCount,
    homeBadgeCount,
    separatorCount,
    maxSeparatorHeight,
    reconstructedText: restoredLines.join("\n"),
  };
})`;

async function inspectScreenApprovalCard(page: Page, cardTestId: string, dashedLen: number) {
  const argJson = JSON.stringify({ testId: cardTestId, tailToken: TAIL_TOKEN, dashedLen });
  const raw: unknown = await page.evaluate(`(${INSPECT_BOX_JS})(${argJson})`);
  return BoxInspectionSchema.parse(raw);
}

async function waitForListedApproval(board: ObservedBoard, answerable: boolean) {
  return vi.waitFor(
    async () => {
      const hit = (await listQuestions(board.server, board.boardToken)).find((q) => q.agentId === "m1:t1");
      if (hit?.kind !== "approval" || hit.answerableOnBoard !== answerable) {
        throw new Error(`approval state mismatch: ${JSON.stringify(hit ?? null)}`);
      }
      return hit;
    },
    { timeout: 5_000, interval: 100 },
  );
}

const ListedCommandResponseSchema = z.object({
  questions: z.array(
    z.object({
      id: z.string(),
      approval: z.object({ command: z.string().nullable() }).optional(),
    }),
  ),
});

async function fetchShownCommandText(board: ObservedBoard, questionId: string): Promise<string> {
  const res = await fetch(`${board.server.baseUrl}/api/questions`, {
    headers: {
      authorization: `Bearer ${board.boardToken}`,
      [CONTRACT_VERSION_HEADER]: CONTRACT_VERSION,
    },
  });
  const parsed = parseJson(await res.text(), ListedCommandResponseSchema);
  return parsed.questions.find((q) => q.id === questionId)?.approval?.command ?? "";
}

async function tapAllowAndVerifyYes(page: Page, device: BoardDevice, card: Locator, board: ObservedBoard): Promise<void> {
  const answered = page.waitForResponse(isAnswerPost);
  await press(device, card.getByRole("button", { name: "允许这一次", exact: true }));
  expect((await answered).status()).toBeLessThan(300);
  expect(board.core.outcome("t1")).toEqual({ index: 0, label: "Yes", freeText: false });
  expect(board.core.strayKeys("t1")).toEqual([]);
}

let boardDist: ResolvedBoardDist | null = null;

beforeAll(async () => {
  boardDist = await resolveObservedBoardDist();
});

afterAll(async () => {
  await boardDist?.cleanup();
});

async function withFakeHomeDir(run: (fakeHome: string) => Promise<void>): Promise<void> {
  const tempRoot = mkdtempSync(join(tmpdir(), "orca-e2e-approval-home-"));
  const fakeHome = join(tempRoot, "account-home");
  mkdirSync(fakeHome, { recursive: true });
  try {
    await run(fakeHome);
  } finally {
    rmSync(tempRoot, { recursive: true, force: true });
  }
}

async function withLoadedBashApprovalCard(
  device: BoardDevice,
  pid: number,
  command: string,
  verify: (ctx: {
    readonly page: Page;
    readonly card: Locator;
    readonly cardTestId: string;
    readonly backendShown: string;
    readonly board: ObservedBoard;
    readonly columns: number;
  }) => Promise<void>,
  options?: { readonly homeDir?: string },
): Promise<void> {
  const { screen, columns } = makeWideBashApprovalScreen(command);
  const ai: FakeAiSpec = {
    address: "t1",
    name: NAME,
    pid,
    status: { state: "blocked", kind: "permission", app: "claude-code", msg: `approve Bash: ${command}` },
    conversation: [],
    screen: selectScreenFrom(screen),
  };
  await withObservedBoard(
    [ai],
    boardDist?.distDir ?? "",
    async (board) => {
      const listed = await waitForListedApproval(board, true);
      const backendShown = await fetchShownCommandText(board, listed.id);
      await withBoardPage(board.server, device, async (page) => {
        const view = await openConversation(page, device, "m1:t1", NAME);
        const cardTestId = `approval-dock-${listed.id}`;
        const card = view.getByTestId(cardTestId);
        await card.getByText(ZH_CHEVRON_NOTE, { exact: true }).waitFor({ state: "visible" });
        await verify({ page, card, cardTestId, backendShown, board, columns });
      });
    },
    options,
  );
}

it("390 宽手机：行尾是 rm -rf 且含主目录的长命令不横滑即可看到行尾，整页 scrollWidth <= clientWidth，折行不重画 ›，还原一字不差", async () => {
  await withFakeHomeDir(async (fakeHome) => {
    const command = `tar -czf "${fakeHome}/demo-cache/release-bundle-2026-12-24-check.tar.gz" ./apps/board/dist ./apps/server/dist ./packages/contract/dist && ${TAIL_TOKEN}`;
    await withLoadedBashApprovalCard(
      "phone",
      181_801,
      command,
      async ({ page, card, cardTestId, backendShown, board, columns }) => {
        expect(backendShown).toContain(HOME_MARKER);
        expect(backendShown).not.toContain(fakeHome);
        await card.getByText(ZH_HOME_NOTE, { exact: true }).waitFor({ state: "visible" });
        await expectCardFitsPhone(page, card);
        const layout = await readLayout(card);
        expect(layout.clientWidth).toBeLessThanOrEqual(PHONE.width);
        expect(layout.scrollWidth).toBeLessThanOrEqual(layout.clientWidth);

        const inspected = await inspectScreenApprovalCard(page, cardTestId, columns);
        expect(inspected.pageScrollWidth).toBeLessThanOrEqual(inspected.pageClientWidth);
        expect(inspected.hasOverflowingElement).toBe(false);
        expect(inspected.hasNonZeroScrollLeft).toBe(false);
        expect(inspected.tailVisibleWithoutHorizontalScroll).toBe(true);
        expect(inspected.commandRowVisualLines).toBeGreaterThan(2.5);
        expect(inspected.commandRowChevronCount).toBe(1);
        expect(inspected.homeBadgeCount).toBe(1);
        expect(inspected.separatorCount).toBe(2);
        expect(inspected.maxSeparatorHeight).toBeLessThan(16);
        expect(inspected.reconstructedText).toBe(backendShown);
        expect(await page.locator("body").innerText()).not.toContain(fakeHome);

        await tapAllowAndVerifyYes(page, "phone", card, board);
      },
      { homeDir: fakeHome },
    );
  });
});

it("电脑宽度且不含 〈HOME〉 的长命令：照样折行看到行尾 rm -rf，不显示主目录说明，还原一字不差", async () => {
  const fillers = [...Array(16).keys()].map((idx) => `./dist/chunk-${String(idx + 1).padStart(2, "0")}.js`).join(" ");
  const command = `echo ${fillers} && ${TAIL_TOKEN}`;
  await withLoadedBashApprovalCard("desktop", 181_802, command, async ({ page, card, cardTestId, backendShown, board, columns }) => {
    expect(await card.getByText(ZH_HOME_NOTE).count()).toBe(0);

    const inspected = await inspectScreenApprovalCard(page, cardTestId, columns);
    expect(inspected.pageScrollWidth).toBeLessThanOrEqual(inspected.pageClientWidth);
    expect(inspected.hasOverflowingElement).toBe(false);
    expect(inspected.tailVisibleWithoutHorizontalScroll).toBe(true);
    expect(inspected.commandRowChevronCount).toBe(1);
    expect(inspected.homeBadgeCount).toBe(0);
    expect(inspected.reconstructedText).toBe(backendShown);

    await tapAllowAndVerifyYes(page, "desktop", card, board);
  });
});

it("390 宽手机：起初框没画完显示只读提示，画面随后补齐（上方还留着拒绝过的命令）后不用刷新自动变成能按", async () => {
  const targetPath = "/var/tmp/orca-e2e-note.txt";
  const recordedWriteScreen = claudeScreen("approval-write-after-denied")
    .replace("⏺ Write(note.txt)", `⏺ Write(${targetPath})`)
    .replace("\n Create file\n note.txt\n", `\n Create file\n ${targetPath}\n`);
  const halfDrawn = buildHalfDrawnWriteScreen(recordedWriteScreen);
  const blockedStatus = {
    state: "blocked" as const,
    kind: "permission",
    app: "claude-code",
    msg: `approve Write: ${targetPath}`,
  };
  const ai: FakeAiSpec = {
    address: "t1",
    name: NAME,
    pid: 181_803,
    status: { state: "working", app: "claude-code", msg: "Running" },
    statusMs: Date.parse("2026-12-18T08:02:00.000Z"),
    conversation: [],
    screen: { kind: "text", text: "✻ Running… (esc to interrupt)" },
  };

  await withObservedBoard([ai], boardDist?.distDir ?? "", async (board) => {
    await withBoardPage(board.server, "phone", async (page) => {
      const view = await openConversation(page, "phone", "m1:t1", NAME);

      const blockedMs = Date.parse("2026-12-18T08:03:00.000Z");
      board.core.setScreen("t1", { kind: "text", text: halfDrawn });
      board.herdr.patchTerminal("t1", { status: blockedStatus, reported: true, statusMs: blockedMs });
      board.herdr.emitEvent({
        type: "status",
        terminal: "t1",
        data: { status: blockedStatus, reported: true, status_ms: blockedMs },
      });

      await view.getByText(ZH_TOO_LONG_READONLY, { exact: true }).waitFor({ state: "visible" });

      board.core.setScreen("t1", selectScreenFrom(recordedWriteScreen));

      const allowButton = view.getByRole("button", { name: "允许这一次", exact: true });
      await allowButton.waitFor({ state: "visible" });
      const activeCard = view.locator('[data-testid^="approval-dock-"][data-answerable="true"]');
      expect(await activeCard.count()).toBe(1);
      await expectCardFitsPhone(page, activeCard);
      await tapAllowAndVerifyYes(page, "phone", activeCard, board);
      expect(board.core.outcome("t1")).toEqual({ index: 0, label: "Yes", freeText: false });
    });
  });
});
