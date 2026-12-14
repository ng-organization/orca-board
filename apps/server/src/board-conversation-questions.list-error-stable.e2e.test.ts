import { expect, it } from "vitest";
import { z } from "zod";
import { listErrorNotice, reloadWithQuestionList } from "./board-conversation-question-card-test-fixture.ts";
import { MANUAL, openConversation, withQuestionsBoard, type BoardLocale } from "./board-conversation-questions-test-fixture.ts";

// #565 验收标准 2（没有新数据时「刷新」按钮不被重建）：题目列表拉不下来（GET /api/questions 一直回 500，
// 没有新数据）、对话页里的出错提示显示出来以后，提示显示后 2 秒内「刷新」/「Refresh」按钮始终是同一个
// DOM 元素：不被卸下，也不被别的元素换掉。zh-CN、en 各一遍。
// 2 秒里点一次「刷新」：它再拉一次、回的仍是 500，也算没有新数据。
// 只从外面看：出错提示按 data-testid="questions-error-banner"（只认对话页里的）找，按钮按它的文字找；
// 在页面里记下提示显示那一刻的按钮元素，之后 2 秒里每次 DOM 有变化、每一帧都核一遍，记下按钮被卸下、
// 被换成新元素的次数；一出现就提前收尾，不等满 2 秒。
const REFRESH: Readonly<Record<BoardLocale, string>> = { "zh-CN": "刷新", en: "Refresh" };
const WATCH_MS = 2_000;

const WatchSchema = z.object({
  watchedMs: z.number(),
  detached: z.number(),
  replaced: z.number(),
  events: z.array(z.string()),
});

// Runs in the page. Finds the refresh button inside the conversation page's error notice, clicks it once, then
// watches it for `watchMs`: on every DOM change and every animation frame, checks that the button the notice
// shows is still the very element found at the start and that it is still attached. Stops early at the first
// change.
const WATCH_SCRIPT = String.raw`async ({ label, watchMs }) => {
  const currentButton = () => {
    const view = document.querySelector('[data-testid="conversation-view"]');
    const notice = view === null ? null : view.querySelector('[data-testid="questions-error-banner"]');
    if (notice === null) return null;
    return Array.from(notice.querySelectorAll("button")).find((b) => b.textContent.trim() === label) ?? null;
  };
  const first = currentButton();
  if (first === null) throw new Error("no refresh button labelled " + label + " in the conversation page's error notice");
  const started = performance.now();
  let last = first;
  let detached = 0;
  let replaced = 0;
  const events = [];
  return await new Promise((resolve) => {
    let done = false;
    const check = (via) => {
      if (done) return;
      const at = Math.round(performance.now() - started);
      if (!first.isConnected && last === first) { detached += 1; events.push(at + "ms " + via + ": the first button left the page"); }
      const now = currentButton();
      if (now !== last) {
        if (now !== null && now !== first) { replaced += 1; events.push(at + "ms " + via + ": a new button element took its place"); }
        if (now === null) events.push(at + "ms " + via + ": no refresh button in the notice");
        last = now;
      }
      if (detached + replaced > 0 || performance.now() - started >= watchMs) finish();
    };
    const observer = new MutationObserver(() => { check("DOM change"); });
    const frame = () => { if (!done) { check("frame"); requestAnimationFrame(frame); } };
    const timer = setTimeout(() => { check("end"); finish(); }, watchMs);
    function finish() {
      if (done) return;
      done = true;
      observer.disconnect();
      clearTimeout(timer);
      resolve({ watchedMs: Math.round(performance.now() - started), detached, replaced, events });
    }
    observer.observe(document, { childList: true, subtree: true });
    requestAnimationFrame(frame);
    first.click();
  });
}`;

it.each(["zh-CN", "en"] as const)(
  "#565 验收标准 2（刷新按钮不被重建）：列表一直拉不下来、出错提示显示后 2 秒内（其间点一次「刷新」），对话页出错提示里的「刷新」按钮始终是同一个 DOM 元素（%s）",
  async (locale) => {
    await withQuestionsBoard(locale, () => Promise.resolve(), async ({ page }) => {
      await reloadWithQuestionList(page, "fail_500");
      await openConversation(page, MANUAL);
      await listErrorNotice(page).waitFor({ state: "visible" });

      const watched = WatchSchema.parse(await page.evaluate(
        `(${WATCH_SCRIPT})(${JSON.stringify({ label: REFRESH[locale], watchMs: WATCH_MS })})`,
      ));
      const events = watched.events.length > 0 ? watched.events.join("；") : "无";
      const summary = `被卸下 ${String(watched.detached)} 次、被换成新元素 ${String(watched.replaced)} 次（看了 ${String(watched.watchedMs)}ms）：${events}`;
      expect(watched.detached + watched.replaced, `出错提示显示后 ${String(WATCH_MS)}ms 内「${REFRESH[locale]}」按钮不被重建；${summary}`).toBe(0);
      expect(watched.watchedMs, `看满 ${String(WATCH_MS)}ms；${summary}`).toBeGreaterThanOrEqual(WATCH_MS - 20);
      expect(await listErrorNotice(page).isVisible(), "看完时出错提示还在（一直没有新数据）").toBe(true);
    });
  },
);
