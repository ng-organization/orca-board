import type { Page, Request } from "playwright-core";
import { expect, it } from "vitest";
import { boxOf } from "./board-shell-test-fixture.ts";
import { listErrorNotice, reloadWithQuestionList } from "./board-conversation-question-card-test-fixture.ts";
import {
  MANUAL,
  MANUAL_QUESTION_ID,
  openConversation,
  withQuestionsBoard,
  type BoardLocale,
} from "./board-conversation-questions-test-fixture.ts";

// #432 验收标准 6（列表出错的提示）：题目列表拉不下来（GET /api/questions 回 500）时，打开等你的 AI
// （agy-manual，在等批准，它的题是回终端答）的对话，问题区（对话页里、发话框上方）显示出错提示，
// 文字跟现在集中答页列表出错时显示的相同（开工前在集中答页上实测：同样回 500 时显示下面这句，按钮「刷新」/ Refresh）；
// 点「刷新」会再请求一次列表；列表恢复后再点「刷新」，提示消失、它的题出现。
// 出错提示按 data-testid="questions-error-banner" 找（集中答页现在用的同一个），只认对话页里的。
const EXPECTED: Readonly<Record<BoardLocale, { readonly message: string; readonly refresh: string }>> = {
  "zh-CN": { message: "内部发生未预期错误。", refresh: "刷新" },
  en: { message: "An unexpected internal error occurred.", refresh: "Refresh" },
};

interface QuestionListTracker {
  readonly requests: readonly Request[];
  readonly waitForSettled: () => Promise<void>;
}

function isListRequest(request: Request): boolean {
  return request.method() === "GET" && new URL(request.url()).pathname === "/api/questions";
}

async function flushPageTasks(page: Page): Promise<void> {
  await page.evaluate(
    () =>
      new Promise<void>((resolve) => {
        const channel = new MessageChannel();
        channel.port1.onmessage = (): void => {
          resolve();
        };
        channel.port2.postMessage(null);
      }),
  );
  await page.evaluate(() => undefined);
}

function trackQuestionListRequests(page: Page): QuestionListTracker {
  const requests: Request[] = [];
  const inFlight = new Map<Request, Promise<void>>();
  const resolvers = new Map<Request, () => void>();
  const finish = (request: Request): void => {
    const resolve = resolvers.get(request);
    if (resolve === undefined) return;
    resolvers.delete(request);
    inFlight.delete(request);
    resolve();
  };
  page.on("request", (request) => {
    if (!isListRequest(request)) return;
    requests.push(request);
    inFlight.set(
      request,
      new Promise<void>((resolve) => {
        resolvers.set(request, resolve);
      }),
    );
  });
  page.on("requestfinished", finish);
  page.on("requestfailed", finish);
  return {
    requests,
    waitForSettled: async (): Promise<void> => {
      await flushPageTasks(page);
      while (inFlight.size > 0) {
        await Promise.all([...inFlight.values()]);
        await flushPageTasks(page);
      }
    },
  };
}

it.each(["zh-CN", "en"] as const)(
  "#432 验收标准 6（列表出错的提示）：列表拉不下来时，等你的 AI 的对话里问题区显示跟集中答页相同的出错提示，点「刷新」再拉一次列表（%s）",
  async (locale) => {
    await withQuestionsBoard(locale, () => Promise.resolve(), async ({ page }) => {
      const listTracker = trackQuestionListRequests(page);
      await reloadWithQuestionList(page, "fail_500");
      const view = await openConversation(page, MANUAL);

      const notice = listErrorNotice(page);
      await notice.waitFor({ state: "visible" });
      const { message, refresh } = EXPECTED[locale];
      expect(await notice.getByText(message, { exact: true }).isVisible(), `出错提示的文字是「${message}」`).toBe(true);
      const refreshButton = notice.getByRole("button", { name: refresh, exact: true });
      expect(await refreshButton.isVisible(), `出错提示里有「${refresh}」按钮`).toBe(true);

      const noticeBox = await boxOf(notice);
      const composerBox = await boxOf(page.getByTestId("message-composer"));
      expect(noticeBox.bottom, "出错提示在发话框上方（问题区的位置）").toBeLessThanOrEqual(composerBox.top + 1);

      await listTracker.waitForSettled();
      const before = listTracker.requests.length;
      const refetchResponse = page.waitForResponse((response) => isListRequest(response.request()));
      await refreshButton.click();
      const firstRefreshResponse = await refetchResponse;
      expect(firstRefreshResponse.status(), "第一次点「刷新」仍由故障路由返回 500").toBe(500);
      expect(await firstRefreshResponse.finished(), "第一次点「刷新」的 500 响应已完成接收").toBeNull();
      await listTracker.waitForSettled();
      expect(listTracker.requests.length, "点「刷新」后又请求了一次题目列表").toBeGreaterThan(before);
      expect(await notice.isVisible(), "第一次点「刷新」收完 500 后出错提示仍在").toBe(true);

      await page.unrouteAll({ behavior: "wait" });
      await refreshButton.click();
      await view.getByTestId(`question-card-${MANUAL_QUESTION_ID}`).waitFor({ state: "visible" });
      await notice.waitFor({ state: "hidden" });
    });
  },
);
