// @vitest-environment happy-dom
// #1613 手机提醒条只写图标加数字、整句留给读屏的预写验收测试（跑在 happy-dom）。
// 本文件覆盖：
// - 现在必红：屏幕上只有图标加数字（例如 3、1），看不到「个 AI 等你」这类整句；读屏仍能读到现成的整句（中英文）；
// - 守住的：点打开区、点关闭钮各自照旧做原来的事；单条长名字场景打开区照旧直达对话；关闭钮仍有读屏名字。
// 尺寸 44×44、热区不重叠、颜色与电脑宽度不换行见 apps/server/src/testing/board-page-alert-summary-compact.e2e.test.ts。
import { t, type Locale } from "@orca-board/i18n";
import { screen, waitFor, within } from "@testing-library/react";
import { expect, it } from "vitest";
import type { AgentSpec, ProjectSpec } from "./board-alerts-data-test-fixture.ts";
import { resetBoardBetweenTests } from "./board-alerts-render-test-fixture.tsx";
import {
  HAS_ERROR,
  NEEDS_ANSWER,
  NEEDS_APPROVAL,
  NEEDS_LOGIN,
  countPattern,
  expectNoSummarySoon,
  inViewedConversation,
  needsYou,
  partOf,
  theSummary,
  type SummaryDevice,
  type SummaryScene,
} from "./board-page-alert-summary-test-fixture.tsx";

// 用假名字，塞长标题与长项目名。
const LONG_PROJECT_A: ProjectSpec = {
  id: "local:m1:eeeeeeeeeeeeeeee",
  name: "超长项目名-多端同步与夜间回归验证平台-office-mac-studio",
};
const LONG_PROJECT_B: ProjectSpec = {
  id: "local:m1:ffffffffffffffff",
  name: "超长项目名-看板窄屏布局核对仓库-linux-ci-runner-alpha",
};
const VIEWED: AgentSpec = {
  id: "m1:t21",
  name: "对接助手-长对话标题用于验证顶部提醒条不遮挡正文",
  project: LONG_PROJECT_B,
  status: "working",
};
const WORKER_1: AgentSpec = {
  id: "m1:t22",
  name: "样式回归工人-超长标题-macbook-pro-office-remote-01",
  project: LONG_PROJECT_A,
  status: "working",
};
const WORKER_2: AgentSpec = {
  id: "m1:t23",
  name: "接口联调工人-超长标题-workstation-linux-runner-02",
  project: LONG_PROJECT_A,
  status: "idle",
};
const WORKER_3: AgentSpec = {
  id: "m1:t24",
  name: "手机回归工人-超长标题-test-host-long-machine-03",
  project: LONG_PROJECT_B,
  status: "working",
};
const WORKER_ERR: AgentSpec = {
  id: "m1:t25",
  name: "发布值守工人-超长标题-build-server-long-machine-04",
  project: LONG_PROJECT_B,
  status: "idle",
};
const SCENE: SummaryScene = {
  viewed: VIEWED,
  agents: [VIEWED, WORKER_1, WORKER_2, WORKER_3, WORKER_ERR],
};

resetBoardBetweenTests();

const LOCALES = ["zh-CN", "en"] as const satisfies readonly Locale[];
const DEVICES = ["iphone_standalone", "desktop"] as const satisfies readonly SummaryDevice[];

/** 判断节点是否属于屏幕阅读器专用隐藏区域（sr-only / aria-hidden），只用于 happy-dom 无法算真实绘制像素时的文本剥离。 */
function isExcludedFromVisibleCopy(node: Node, root: Element): boolean {
  let cursor: Element | null = node instanceof Element ? node : node.parentElement;
  while (cursor !== null && cursor !== root) {
    if (cursor.getAttribute("aria-hidden") === "true" || cursor.classList.contains("sr-only")) {
      return true;
    }
    cursor = cursor.parentElement;
  }
  return false;
}

/** 提取打开按钮上真正显示给眼睛看的文本（去掉读屏专用与纯装饰节点）。 */
function visibleButtonCopy(button: HTMLElement): string {
  const chunks: string[] = [];
  const walker = document.createTreeWalker(button, NodeFilter.SHOW_TEXT);
  for (let node = walker.nextNode(); node !== null; node = walker.nextNode()) {
    if (isExcludedFromVisibleCopy(node, button)) continue;
    const text = node.textContent ?? "";
    if (text.trim().length > 0) chunks.push(text.trim());
  }
  return chunks.join(" ");
}

/** 提取读屏能读到的名字：优先 aria-label，否则拼接未被 aria-hidden 屏蔽的全部文字（含 sr-only）。 */
function accessibleButtonName(button: HTMLElement): string {
  const label = button.getAttribute("aria-label")?.trim() ?? "";
  if (label.length > 0) return label;
  const chunks: string[] = [];
  const walker = document.createTreeWalker(button, NodeFilter.SHOW_TEXT);
  for (let node = walker.nextNode(); node !== null; node = walker.nextNode()) {
    let hidden = false;
    let cursor: Element | null = node.parentElement;
    while (cursor !== null && cursor !== button) {
      if (cursor.getAttribute("aria-hidden") === "true") {
        hidden = true;
        break;
      }
      cursor = cursor.parentElement;
    }
    if (!hidden && (node.textContent ?? "").trim().length > 0) {
      chunks.push((node.textContent ?? "").trim());
    }
  }
  return chunks.join(" ");
}

it.each(LOCALES)("必红（#1613，%s，3 个等你 + 1 个出错）：屏幕上只有图标加数字（3、1），看不到整句；读屏仍读到现成整句", async (locale) => {
  const board = await inViewedConversation("iphone_standalone", SCENE, locale);
  needsYou(board, WORKER_1, NEEDS_APPROVAL);
  needsYou(board, WORKER_2, NEEDS_ANSWER);
  needsYou(board, WORKER_3, NEEDS_LOGIN);
  needsYou(board, WORKER_ERR, HAS_ERROR);

  const summary = await theSummary(
    board,
    (copy) => countPattern(locale, 3).test(copy) && countPattern(locale, 1).test(copy),
    "出现包含 3 和 1 的摘要行",
  );
  const openBtn = partOf(summary, "page-alert-summary-open");
  const visible = visibleButtonCopy(openBtn);
  const srName = accessibleButtonName(openBtn);

  expect(visible, "屏幕上保留数字 3 和 1").toMatch(/3.*1/u);
  expect(visible, "屏幕上不出现等待状态整词").not.toContain(t(locale, "board.status_waiting"));
  expect(visible, "屏幕上不出现出错状态整词").not.toContain(t(locale, "board.status_error"));
  expect(visible, "屏幕上不出现中文或英文整句文字").not.toMatch(/[\p{Script=Han}A-Za-z]/u);

  expect(summary.querySelector(".status-dot--waiting"), "保留等你状态图标").not.toBeNull();
  expect(summary.querySelector(".status-dot--error"), "保留出错状态图标").not.toBeNull();

  expect(srName, "读屏包含 lead 整句前缀").toContain(t(locale, "board.page_alert_summary_lead", { count: 3 }).trim());
  expect(srName, "读屏包含等你状态词").toContain(t(locale, "board.status_waiting"));
  expect(srName, "读屏包含 more 分段").toContain(t(locale, "board.page_alert_summary_more", { count: 1 }).trim());
  expect(srName, "读屏包含出错状态词").toContain(t(locale, "board.status_error"));
});

it.each(LOCALES)("必红（#1613，%s，3 个都是出错）：屏幕上只有图标加数字 3，看不到整句；读屏仍读到完整出错句", async (locale) => {
  const board = await inViewedConversation("iphone_standalone", SCENE, locale);
  needsYou(board, WORKER_1, HAS_ERROR);
  needsYou(board, WORKER_2, HAS_ERROR);
  needsYou(board, WORKER_ERR, HAS_ERROR);

  const summary = await theSummary(
    board,
    (copy) => countPattern(locale, 3).test(copy),
    "出现包含 3 的出错摘要行",
  );
  const openBtn = partOf(summary, "page-alert-summary-open");
  const visible = visibleButtonCopy(openBtn);
  const srName = accessibleButtonName(openBtn);

  expect(visible, "屏幕上只保留数字 3").toBe("3");
  expect(visible, "屏幕上不出现出错状态整词").not.toContain(t(locale, "board.status_error"));
  expect(summary.querySelector(".status-dot--error"), "保留出错状态图标").not.toBeNull();
  expect(summary.querySelector(".status-dot--waiting"), "没有等你 AI 时不出现等你图标").toBeNull();

  const expected = `${t(locale, "board.page_alert_summary_lead", { count: 3 })}${t(locale, "board.status_error")}`;
  expect(srName, "读屏念出现成出错整句").toContain(expected);
});

it.each(DEVICES)("守住（#1613，%s）：多条摘要点关闭钮照旧收起，关闭钮有词典读屏名", async (device) => {
  const board = await inViewedConversation(device, SCENE, "zh-CN");
  needsYou(board, WORKER_1, NEEDS_APPROVAL);
  needsYou(board, WORKER_ERR, HAS_ERROR);

  const summary = await theSummary(
    board,
    (copy) => copy.includes(t("zh-CN", "board.status_waiting")) && copy.includes(t("zh-CN", "board.status_error")),
    "出现多条提醒摘要",
  );
  const dismissBtn = partOf(summary, "page-alert-summary-dismiss");
  expect(dismissBtn.getAttribute("aria-label"), "关闭钮读屏名走词典").toBe(t("zh-CN", "board.page_alert_dismiss_aria"));

  await board.press(dismissBtn);
  await expectNoSummarySoon("点关闭钮后摘要立即收起");
});

it("守住（#1613，iphone_standalone）：多条摘要点打开区照旧拉出对话列表抽屉，不跳走当前对话", async () => {
  const board = await inViewedConversation("iphone_standalone", SCENE, "zh-CN");
  needsYou(board, WORKER_1, NEEDS_ANSWER);
  needsYou(board, WORKER_ERR, HAS_ERROR);

  const summary = await theSummary(
    board,
    (copy) => copy.includes(t("zh-CN", "board.status_waiting")) && copy.includes(t("zh-CN", "board.status_error")),
    "出现多条提醒摘要",
  );
  await board.press(partOf(summary, "page-alert-summary-open"));

  const drawer = await screen.findByRole("dialog");
  expect(await within(drawer).findByTestId("project-list"), "拉出左栏项目列表").toBeTruthy();
  expect(screen.getByTestId("conversation-view").textContent, "仍停在对接助手对话").toContain(VIEWED.name);
});

it("守住（#1613，desktop）：多条摘要点打开区照旧留在当前对话且左栏可见", async () => {
  const board = await inViewedConversation("desktop", SCENE, "zh-CN");
  needsYou(board, WORKER_1, NEEDS_ANSWER);
  needsYou(board, WORKER_ERR, HAS_ERROR);

  const summary = await theSummary(
    board,
    (copy) => copy.includes(t("zh-CN", "board.status_waiting")) && copy.includes(t("zh-CN", "board.status_error")),
    "出现多条提醒摘要",
  );
  await board.press(partOf(summary, "page-alert-summary-open"));

  expect(screen.getByTestId("conversation-view").textContent, "仍停在对接助手对话").toContain(VIEWED.name);
  expect(screen.getByTestId("sidebar-project-list"), "电脑左栏保持打开").toBeTruthy();
});

it("守住（#1613，iphone_standalone）：单个 AI 等你（长标题）时点打开区照旧直达它的对话", async () => {
  const board = await inViewedConversation("iphone_standalone", SCENE, "zh-CN");
  needsYou(board, WORKER_1, NEEDS_APPROVAL);

  const summary = await theSummary(
    board,
    (copy) => copy.includes(WORKER_1.name),
    "出现写着长标题工人的单条摘要",
  );
  await board.press(partOf(summary, "page-alert-summary-open"));

  await waitFor(() => {
    expect(screen.getByTestId("conversation-view").textContent, "直达长标题工人对话").toContain(WORKER_1.name);
  });
});
