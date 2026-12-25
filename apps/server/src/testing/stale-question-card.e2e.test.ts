import type { Locator, Page } from "playwright-core";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { ResolvedBoardDist } from "../board-browser-test-fixture.ts";
import { pickAndSubmit } from "../board-observed-claude-ask-1058-page-test-fixture.ts";
import {
  PHONE, isAnswerPost, openConversation, press, readLayout, shownLines, withBoardPage, type BoardDevice,
} from "../board-observed-question-keys-page-test-fixture.ts";
import { resolveObservedBoardDist, withObservedBoard, type ObservedBoard } from "../board-observed-question-keys-test-fixture.ts";
import { waitPastDockCardSwapGuard } from "./dock-card-swap-guard-test-fixture.ts";
import { CHANGED_NOTICE, HandStartedClaude, askCall, bashCall, keepOldList, slowDownList, withCuttableNetwork, type ClaudeCall } from "./stale-question-card-test-fixture.ts";

// 看板上还是旧卡，手动起的 AI 已经停在另一道题上：在旧卡上作答一个键都不许按，看板说题换了并换成新卡，人看过再点才批。
// 真后台、真浏览器：手机 390×844 用手指轻触，电脑 1280×800 用鼠标。跟工人的约定写在夹具文件头。

/** 一道题在看板上怎么认、怎么答：`mark` 是只有这张卡上才有的字。 */
interface CardOnBoard {
  readonly call: ClaudeCall;
  readonly mark: string;
}

/** 前后两道题；`choose` 是人在卡上点的那几下，返回后台回的状态码；`taken` 是终端里该选中的那一项。 */
interface Scene {
  readonly dock: "approval-dock" | "ask-user-dock";
  readonly old: CardOnBoard;
  readonly fresh: CardOnBoard;
  readonly choose: (board: OpenBoard) => Promise<number>;
  readonly taken: { readonly index: number; readonly label: string; readonly freeText: boolean };
}

interface OpenBoard {
  readonly device: BoardDevice;
  readonly page: Page;
  readonly view: Locator;
  readonly dock: Locator;
}

const APPROVAL: Scene = {
  dock: "approval-dock",
  old: { mark: "pnpm run build", call: bashCall("toolu_build", "pnpm run build", "构建整个工作区（含看板前端），确认类型检查和打包都通过") },
  fresh: { mark: "pnpm run deploy", call: bashCall("toolu_deploy", "pnpm run deploy", "**发布到线上。**会推到生产环境并通知所有用户，回滚要重新走一遍发布流程") },
  choose: async ({ page, device, dock }) => {
    const answered = page.waitForResponse(isAnswerPost);
    await press(device, dock.getByRole("button", { name: /^(?:允许这一次|批准|允许)$/u }));
    return (await answered).status();
  },
  taken: { index: 0, label: "Yes", freeText: false },
};

const choice = (toolUseId: string, header: string, going: string): ClaudeCall => askCall(toolUseId, {
  intro: "下一步要你点头。", header, question: "可以继续吗？", options: [{ label: "先停下", description: "什么都不做" }, { label: "继续", description: going }],
});

const CHOICE: Scene = {
  dock: "ask-user-dock",
  old: { mark: "只清本机的构建缓存", call: choice("toolu_clean", "清理缓存", "只清本机的构建缓存") },
  fresh: { mark: "推到生产环境，所有用户马上看到", call: choice("toolu_publish", "发布上线", "推到生产环境，所有用户马上看到") },
  choose: ({ page, device, dock }) => pickAndSubmit(page, device, dock, ["继续"], "提交"),
  taken: { index: 1, label: "继续", freeText: false },
};

let boardDist: ResolvedBoardDist | null = null;

beforeAll(async () => {
  boardDist = await resolveObservedBoardDist();
});

afterAll(async () => {
  await boardDist?.cleanup();
});

const newClaude = (scene: Scene): HandStartedClaude => new HandStartedClaude({ address: "t2", name: "claude-release", pid: 150_901 }, scene.old.call);

const shows = ({ dock }: OpenBoard, card: CardOnBoard): Locator => dock.getByText(card.mark);

/** 打开这个 AI 的对话，等到旧的那张卡出来。 */
async function openOldCard(page: Page, device: BoardDevice, ai: HandStartedClaude, scene: Scene): Promise<OpenBoard> {
  const view = await openConversation(page, device, ai.agentId, ai.spec.name);
  const opened = { device, page, view, dock: view.getByTestId(scene.dock) };
  await shows(opened, scene.old).first().waitFor({ state: "visible" });
  return opened;
}

/** 在旧卡上作答：一个键都没按，看板说题换了、换成新卡；看过新卡再点。返回终端最后选中了什么。 */
async function expectOldCardRefused(board: ObservedBoard, ai: HandStartedClaude, scene: Scene, old: OpenBoard, afterPress: () => Promise<void>): Promise<unknown> {
  const before = new Set(await shownLines(old.view));
  expect(await shows(old, scene.old).first().isVisible(), "前提：点下去之前，这块看板上还是旧卡").toBe(true);
  const mark = board.core.calls().length;
  const status = await scene.choose(old);
  await afterPress();
  expect(
    { keys: ai.keysSince(board, mark).keyCalls, taken: board.core.outcome("t2") },
    `人看到的是「${scene.old.mark}」，终端停在「${scene.fresh.mark}」：一个键都不许按`,
  ).toEqual({ keys: [], taken: null });
  expect(status, "后台没有收下这次作答").toBeGreaterThanOrEqual(400);

  await shows(old, scene.fresh).first().waitFor({ state: "visible" });
  const swappedAtMs = await old.page.evaluate(() => performance.now());
  expect(await shows(old, scene.old).count(), "旧卡已经换掉").toBe(0);
  const notice = await vi.waitFor(async () => {
    const added = (await shownLines(old.view)).filter((line) => !before.has(line));
    const hit = added.find((line) => CHANGED_NOTICE.test(line));
    if (hit === undefined) throw new Error(`看板没写题已经换了，新出现的字：${JSON.stringify(added)}`);
    return hit;
  }, { timeout: 2_000, interval: 50 });
  if (old.device === "phone") {
    const layout = await readLayout(old.view.getByText(notice, { exact: true }).first());
    expect(layout.scrollWidth, "390 宽下不横向溢出").toBeLessThanOrEqual(layout.clientWidth + 1);
    expect(layout.box.right, "提示没有伸出屏幕").toBeLessThanOrEqual(PHONE.width + 1);
  }

  await waitPastDockCardSwapGuard(old.page, swappedAtMs);
  expect(await scene.choose(old), "看过新卡再点，后台收下").toBeLessThan(300);
  return board.core.outcome("t2");
}

/** `old` 这块还没刷新，`fresh` 这块已经拉到新题。返回终端最后选中了什么。 */
async function runTwoBoards(scene: Scene, old: BoardDevice, fresh: BoardDevice): Promise<unknown> {
  let taken: unknown = null;
  const ai = newClaude(scene);
  await withObservedBoard([ai.spec], boardDist?.distDir ?? "", (board) => withBoardPage(board.server, old, (oldPage) => withBoardPage(board.server, fresh, async (freshPage) => {
    const [oldBoard, freshBoard] = await Promise.all([openOldCard(oldPage, old, ai, scene), openOldCard(freshPage, fresh, ai, scene)]);
    const link = await keepOldList(oldPage, board);
    ai.moveOn(board, scene.fresh.call);
    await shows(freshBoard, scene.fresh).first().waitFor({ state: "visible" });
    await vi.waitFor(() => { if (link.oldListsServed() === 0) throw new Error("the board that lags behind has not pulled yet"); }, { timeout: 3_000, interval: 20 });
    taken = await expectOldCardRefused(board, ai, scene, oldBoard, () => Promise.resolve());
  })));
  return taken;
}

const TWO_BOARDS = [{ old: "phone", fresh: "desktop" }, { old: "desktop", fresh: "phone" }] as const;

it.each(TWO_BOARDS)("第 1 条：两块看板都是 build 的卡，$fresh 已经刷出 deploy，$old 还没刷新：点旧卡的「允许」一个键都不按，写明题换了并换成新卡，再点才批 deploy", async ({ old, fresh }) => {
  expect(await runTwoBoards(APPROVAL, old, fresh), "看过新卡再点，批下去的是新的那条").toEqual(APPROVAL.taken);
});

it.each(["phone", "desktop"] as const)("第 2 条：%s 断了线，AI 走到 deploy；醒来连上、新题还在路上时点旧卡的「允许」：一个键都不按，写明题换了并换成新卡，再点才批 deploy", async (device) => {
  const ai = newClaude(APPROVAL);
  await withObservedBoard([ai.spec], boardDist?.distDir ?? "", (board) => withCuttableNetwork(board, (network) => withBoardPage(network.server, device, async (page) => {
    const opened = await openOldCard(page, device, ai, APPROVAL);
    network.cutEvents();
    ai.moveOn(board, APPROVAL.fresh.call);
    await vi.waitFor(() => { if (network.heldEventRequests() === 0) throw new Error("the board has not noticed that it is cut off"); }, { timeout: 5_000, interval: 20 });
    const list = await slowDownList(page);
    network.restoreEvents();
    await vi.waitFor(() => { if (!list.answeredByBackend()) throw new Error("the board has not pulled the questions after waking up"); }, { timeout: 5_000, interval: 20 });
    expect(await expectOldCardRefused(board, ai, APPROVAL, opened, list.deliver), "看过新卡再点，批下去的是新的那条").toEqual(APPROVAL.taken);
  })));
});

// 选择题排在 #1402 后面做完，单独一组，不挡前面的批准卡。
describe("第 5 条：选择题", () => {
  it.each(TWO_BOARDS)("第 1 条再来一遍：题面和选项字都一样、说的是另一件事，$old 还没刷新：在旧卡上点「继续」提交一个键都不按，写明题换了并换成新卡，再点才按", async ({ old, fresh }) => {
    expect(await runTwoBoards(CHOICE, old, fresh), "看过新卡再点，选中的是新卡上点的那一项").toEqual(CHOICE.taken);
  });
});
