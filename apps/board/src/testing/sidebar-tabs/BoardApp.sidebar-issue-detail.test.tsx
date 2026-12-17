// @vitest-environment happy-dom
import { enMessages, zhCnMessages, type Locale } from "@orca-board/i18n";
import { cleanup, screen, waitFor, within } from "@testing-library/react";
import { afterEach, expect, it } from "vitest";
import { containerOf, isBefore, runLink, wordsOf } from "./sidebar-ci-test-fixture.tsx";
import {
  FakeIssueDetailApi,
  ISSUE_COMMENTS,
  ISSUE_PRS,
  LEAD_AGENT_ID,
  LEAD_AGENT_NAME,
  MARKDOWN_BODY,
  MARKDOWN_COMMENT_BODY,
  MARKDOWN_LINKS,
  TARGET_ISSUE,
  WORKER_AGENT_NAME,
  WORK_GROUP_NAME,
  buildIssueDetail,
  clickIssueRow,
  disjointSubtree,
  findCloseDetailButton,
  findDetailByIssueUrl,
  isVisibleOnPage,
  openIssuesWithDetailApi,
  visibleWorkspaceText,
  waitForDetail,
} from "./sidebar-issue-detail-test-fixture.tsx";
import { clickableOf, hasNumber, titleElement } from "./sidebar-issues-list-test-fixture.tsx";
import {
  ALPHA_ID,
  bottomEntryByTestId,
  conversationListShown,
  selectedTreeItem,
  setViewportWidth,
  textOf,
} from "./sidebar-issues-test-fixture.tsx";

// #555 验收标准 1–3（按 #648 U11 更新，组件测试，宽屏 1280px）：
// 1. 点主区工单列表一行在主区打开详情，显示标题、正文、留言、对应 PR、工作组及「在 GitHub 打开」链接；按钮和 Esc 都能关掉详情回到列表。
// 2. 正文和留言的 Markdown 显示成对应格式元素且 XSS 安全。
// 3. 在详情里点一个 AI，关闭工单主区并打开这个 AI 的对话，左栏树同步选中该 AI。

afterEach(() => {
  cleanup();
  Reflect.deleteProperty(globalThis, "bodyProbeRan");
  Reflect.deleteProperty(globalThis, "commentProbeRan");
  setViewportWidth(1024);
});

function expectExternalBlankLink(link: HTMLAnchorElement | null, expectedUrl: string): HTMLAnchorElement {
  expect(link, `应存在指向 ${expectedUrl} 的链接`).not.toBeNull();
  if (link === null) throw new Error(`missing link ${expectedUrl}`);
  expect(link.getAttribute("target"), `${expectedUrl} 在新标签页打开`).toBe("_blank");
  const relTokens = (link.getAttribute("rel") ?? "").split(/\s+/u);
  expect(relTokens, `${expectedUrl} 的 rel 含 noopener 与 noreferrer`).toEqual(
    expect.arrayContaining(["noopener", "noreferrer"]),
  );
  return link;
}

function assertCommentsInDetail(detail: HTMLElement): void {
  const authors = ISSUE_COMMENTS.map((c) => c.author);
  const timeMarkers: string[] = [];
  const boxes = ISSUE_COMMENTS.map((comment) => {
    const others = authors.filter((a) => a !== comment.author);
    const box = containerOf(detail, comment.author, others);
    expect(textOf(box), `留言含作者 ${comment.author}`).toContain(comment.author);
    expect(textOf(box), `留言含内容 ${comment.body}`).toContain(comment.body);
    const stripped = wordsOf(box).split(comment.author).join("").split(comment.body).join("").trim();
    const hasTimeTag = box.querySelector("time") !== null;
    expect(hasTimeTag || /\d/u.test(stripped), `留言（${comment.author}）显示了时间：${stripped}`).toBe(true);
    timeMarkers.push(stripped);
    return box;
  });
  if (boxes[0] !== undefined && boxes[1] !== undefined) {
    expect(isBefore(boxes[0], boxes[1]), "留言按顺序从上到下排列").toBe(true);
  }
  expect(new Set(timeMarkers).size, "两条不同时间的留言显示出各自的时间").toBe(2);
}

function assertPullRequestsInDetail(detail: HTMLElement, locale: Locale): void {
  const readyLink = expectExternalBlankLink(runLink(detail, ISSUE_PRS.ready.url), ISSUE_PRS.ready.url);
  const draftLink = expectExternalBlankLink(runLink(detail, ISSUE_PRS.draft.url), ISSUE_PRS.draft.url);
  const readyRow = disjointSubtree(detail, readyLink, [draftLink]);
  const draftRow = disjointSubtree(detail, draftLink, [readyLink]);
  expect(readyRow.contains(draftLink), "非草稿 PR 与草稿 PR 各占一行，不混在同一行").toBe(false);
  expect(draftRow.contains(readyLink), "草稿 PR 与非草稿 PR 各占一行，不混在同一行").toBe(false);

  const readyWords = wordsOf(readyRow);
  const draftWords = wordsOf(draftRow);
  expect(hasNumber(readyWords, ISSUE_PRS.ready.number), `PR #${String(ISSUE_PRS.ready.number)} 显示编号`).toBe(true);
  expect(hasNumber(draftWords, ISSUE_PRS.draft.number), `PR #${String(ISSUE_PRS.draft.number)} 显示编号`).toBe(true);

  if (locale === "en") {
    expect(draftWords, "英文界面草稿 PR 有 Draft 标记").toMatch(/draft/iu);
    expect(readyWords, "英文界面普通 PR 不标 Draft").not.toMatch(/draft/iu);
  } else {
    const readyRest = readyWords.replaceAll(String(ISSUE_PRS.ready.number), "").trim();
    const draftRest = draftWords.replaceAll(String(ISSUE_PRS.draft.number), "").trim();
    expect(draftRest, "中文界面草稿 PR 比普通 PR 多出草稿标记文字").not.toBe(readyRest);
    expect(draftRest.length, "中文界面草稿 PR 标记非空").toBeGreaterThan(readyRest.length);
  }
}

function assertWorkGroupsInDetail(detail: HTMLElement, locale: Locale): void {
  const dict = locale === "en" ? enMessages : zhCnMessages;
  expect(textOf(detail), "详情显示正在做它的工作组名").toContain(WORK_GROUP_NAME);
  const leadEl = titleElement(detail, LEAD_AGENT_NAME);
  const workerEl = titleElement(detail, WORKER_AGENT_NAME);
  expect(leadEl, `详情显示组内 AI ${LEAD_AGENT_NAME}`).not.toBeNull();
  expect(workerEl, `详情显示组内 AI ${WORKER_AGENT_NAME}`).not.toBeNull();
  if (leadEl === null || workerEl === null) return;

  const leadRow = disjointSubtree(detail, leadEl, [workerEl]);
  const workerRow = disjointSubtree(detail, workerEl, [leadEl]);
  expect(wordsOf(leadRow), `${LEAD_AGENT_NAME} 显示状态「处理中」`).toContain(dict["board.status_working"]);
  expect(wordsOf(workerRow), `${WORKER_AGENT_NAME} 显示状态「完成」`).toContain(dict["board.status_idle"]);
}

it.each(["en", "zh-CN"] as const)(
  "#555 第 1 条（详情内容）：点列表里一行打开详情，显示标题、正文、留言（作者、时间、内容）、对应 PR（每行带编号、草稿有标记、新标签页打开）、工作组（组名和各 AI 的名字、状态）和「在 GitHub 打开」链接（%s）",
  async (locale: Locale) => {
    const { user, page, detailApi } = await openIssuesWithDetailApi(locale);
    await clickIssueRow(user, page, TARGET_ISSUE.title);
    await waitFor(() => {
      expect(detailApi.detailCalls, "点工单行后请求 issues.get").toEqual([{ projectId: ALPHA_ID, number: TARGET_ISSUE.number }]);
    });

    const detail = await waitForDetail(TARGET_ISSUE.url);
    expect(textOf(detail), "详情显示工单标题").toContain(TARGET_ISSUE.title);
    expect(textOf(detail), "详情显示工单正文").toContain(TARGET_ISSUE.body);

    assertCommentsInDetail(detail);
    assertPullRequestsInDetail(detail, locale);
    assertWorkGroupsInDetail(detail, locale);

    const ghIssueLink = expectExternalBlankLink(runLink(detail, TARGET_ISSUE.url), TARGET_ISSUE.url);
    expect(wordsOf(ghIssueLink), "「在 GitHub 打开」链接提到 GitHub").toMatch(/github/iu);
  },
);

it("#555 第 1 条（关掉详情）：点关闭按钮或按 Esc 都能关掉详情回到列表", async () => {
  const { user, page } = await openIssuesWithDetailApi("en");
  await clickIssueRow(user, page, TARGET_ISSUE.title);
  const firstDetail = await waitForDetail(TARGET_ISSUE.url);
  expect(visibleWorkspaceText(), "打开后显示正文").toContain(TARGET_ISSUE.body);

  await user.click(findCloseDetailButton(firstDetail));
  await waitFor(() => {
    expect(findDetailByIssueUrl(TARGET_ISSUE.url), "点关闭按钮后详情消失").toBeNull();
    expect(visibleWorkspaceText(), "点关闭按钮后正文不再显示").not.toContain(TARGET_ISSUE.body);
  });
  expect(isVisibleOnPage(titleElement(document.body, TARGET_ISSUE.title)), "关掉详情后回到工单列表").toBe(true);

  await clickIssueRow(user, document.body, TARGET_ISSUE.title);
  await waitForDetail(TARGET_ISSUE.url);
  await user.keyboard("{Escape}");
  await waitFor(() => {
    expect(findDetailByIssueUrl(TARGET_ISSUE.url), "按 Esc 后详情消失").toBeNull();
    expect(visibleWorkspaceText(), "按 Esc 后正文不再显示").not.toContain(TARGET_ISSUE.body);
  });
  expect(isVisibleOnPage(titleElement(document.body, TARGET_ISSUE.title)), "按 Esc 关掉详情后工单列表仍可见").toBe(true);
});

function assertMarkdownStructures(detail: HTMLElement): void {
  const headings = Array.from(detail.querySelectorAll("h1, h2, h3, h4, h5, h6")).map(textOf);
  expect(headings, "正文和留言的 Markdown 标题渲染为标题元素").toEqual(
    expect.arrayContaining(["Detail Heading Sample", "Comment Subheading"]),
  );

  const listItems = Array.from(detail.querySelectorAll("ul li, ol li")).map(textOf);
  expect(listItems, "正文和留言的 Markdown 列表渲染为 li 元素").toEqual(
    expect.arrayContaining(["First bullet entry", "Second bullet entry", "Comment item one"]),
  );

  const boldTexts = Array.from(detail.querySelectorAll("strong, b")).map(textOf);
  expect(boldTexts, "正文和留言的粗体渲染为 strong/b 元素").toEqual(
    expect.arrayContaining(["bold phrase", "strong remark"]),
  );

  const inlineCodes = Array.from(detail.querySelectorAll("code"))
    .filter((code) => code.closest("pre") === null)
    .map(textOf);
  expect(inlineCodes, "正文和留言的行内代码渲染为非 pre 内的 code 元素").toEqual(
    expect.arrayContaining(["inlineToken", "commentCode"]),
  );
  const blockCodes = Array.from(detail.querySelectorAll("pre code")).map(textOf);
  expect(blockCodes.some((c) => c.includes("const sampleBlock = 42;")), "代码块渲染为 pre > code").toBe(true);

  const tableHeaders = Array.from(detail.querySelectorAll("table th")).map(textOf);
  const tableCells = Array.from(detail.querySelectorAll("table td")).map(textOf);
  expect(tableHeaders, "GFM 表格表头渲染为 table th").toEqual(expect.arrayContaining(["Stage", "Outcome"]));
  expect(tableCells, "GFM 表格单元格渲染为 table td").toEqual(expect.arrayContaining(["Build", "Green"]));
}

it("#555 第 2 条：正文和留言的 Markdown 显示成格式（标题、列表、粗体、行内代码与代码块、链接、表格），不露原始星号井号，链接新标签页打开，不执行 HTML 和脚本（XSS 安全）", async () => {
  const detailApi = new FakeIssueDetailApi();
  detailApi.replyDetail = () =>
    buildIssueDetail({
      body: MARKDOWN_BODY,
      comments: [{ author: "octo-reviewer", createdAt: "2026-12-05T18:55:00.000Z", body: MARKDOWN_COMMENT_BODY }],
    });

  const { user, page } = await openIssuesWithDetailApi("en", detailApi);
  await clickIssueRow(user, page, TARGET_ISSUE.title);
  const detail = await waitForDetail(TARGET_ISSUE.url);

  assertMarkdownStructures(detail);

  const fullText = textOf(detail);
  expect(fullText, "不露原始井号标题语法").not.toMatch(/#{2,3}\s+(?:Detail Heading Sample|Comment Subheading)/u);
  expect(fullText, "不露原始双星号粗体语法").not.toContain("**bold phrase**");
  expect(fullText, "留言不露原始双星号粗体语法").not.toContain("**strong remark**");
  expect(fullText, "不露代码块围栏反引号").not.toContain("```");

  const bodyLink = runLink(detail, MARKDOWN_LINKS.bodyRef);
  const commentLink = runLink(detail, MARKDOWN_LINKS.commentRef);
  expect(bodyLink?.getAttribute("target"), "正文里的 Markdown 链接在新标签页打开").toBe("_blank");
  expect(commentLink?.getAttribute("target"), "留言里的 Markdown 链接在新标签页打开").toBe("_blank");

  expect(detail.querySelector("script"), "不生成 script 元素").toBeNull();
  expect(detail.querySelector("[onerror]"), "不生成带 onerror 属性的元素").toBeNull();
  expect(Reflect.get(globalThis, "bodyProbeRan"), "正文内嵌脚本和事件未执行").toBeUndefined();
  expect(Reflect.get(globalThis, "commentProbeRan"), "留言内嵌脚本和事件未执行").toBeUndefined();
});

it("#555 第 3 条（按 #648 U11 更新）：在详情里点一个 AI，关闭主区工单页并打开这个 AI 的对话，左栏树同步选中", async () => {
  const { user, sidebar, page } = await openIssuesWithDetailApi("en");
  const issuesBtn = bottomEntryByTestId(sidebar, "issues-open-button");
  expect(issuesBtn.getAttribute("aria-pressed"), "当前底部「工单」入口处于按下态").toBe("true");
  expect(screen.queryByTestId("conversation-view"), "当前主区显示工单页而非对话页").toBeNull();

  await clickIssueRow(user, page, TARGET_ISSUE.title);
  const detail = await waitForDetail(TARGET_ISSUE.url);
  const leadNode = titleElement(detail, LEAD_AGENT_NAME);
  expect(leadNode, `详情中能找到 AI ${LEAD_AGENT_NAME}`).not.toBeNull();
  const leadTrigger = leadNode === null ? null : clickableOf(leadNode);
  expect(leadTrigger, `详情里的 AI ${LEAD_AGENT_NAME} 是可点击元素`).not.toBeNull();
  if (leadTrigger === null) return;

  await user.click(leadTrigger);

  await waitFor(() => {
    expect(issuesBtn.getAttribute("aria-pressed"), "点 AI 后底部「工单」入口取消按下态").toBe("false");
    expect(conversationListShown(sidebar), "左栏显示对话列表").toBe(true);
    expect(selectedTreeItem(sidebar), `左栏对话树选中 ${LEAD_AGENT_ID}`).toBe(LEAD_AGENT_ID);
  });

  const convView = await screen.findByTestId("conversation-view");
  const convHeading = within(convView).getByRole("heading", { level: 2 });
  expect(textOf(convHeading), `右侧对话页标题显示 ${LEAD_AGENT_NAME}`).toContain(LEAD_AGENT_NAME);
  await waitFor(() => {
    expect(textOf(convView), `加载出 ${LEAD_AGENT_NAME} 的对话内容`).toContain("All done!");
  });
});
