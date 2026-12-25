// @vitest-environment happy-dom
import {
  GITHUB_UNAVAILABLE_REASONS,
  type ConversationEvent,
  type GithubUnavailableReason,
  type Segment3BoardEvent,
} from "@orca-board/contract";
import { enMessages, zhCnMessages, type Locale } from "@orca-board/i18n";
import { cleanup, render, screen, waitFor } from "@testing-library/react";
import { userEvent } from "@testing-library/user-event";
import { afterEach, expect, it, vi } from "vitest";
import type { EventStreamAdapter } from "../../agents/state/event-stream.ts";
import { BoardApp } from "../../BoardApp.tsx";
import type { ConversationStreamAdapter } from "../../conversation/session/conversation-stream.ts";
import { createBrowserCredentialStore } from "../../pairing/shell/auth.ts";
import { createBoardApiClient } from "../../shared/api/api-client.ts";
import { QueueStream, createFakeSeg3Fetch, createMemoryStorage } from "../conversation/board-conversation-test-fixture.ts";
import { deferred } from "./sidebar-ci-test-data.ts";
import { buttonsNamed, dictKeysFor, runLink, textNodesOf } from "./sidebar-ci-test-fixture.tsx";
import {
  BETA_OPEN_ISSUE,
  DETAIL_DATA_TEXTS,
  DETAIL_NOW_MS,
  FakeIssueDetailApi,
  ISSUE_COMMENTS,
  ISSUE_PRS,
  LEAD_AGENT_NAME,
  OTHER_ALPHA_ISSUE,
  TARGET_ISSUE,
  WORK_GROUP_NAME,
  buildIssueDetail,
  clickIssueRow,
  findCloseDetailButton,
  findDetailByIssueUrl,
  isBuiltInDetailTimestamp,
  isVisibleOnPage,
  makeDetailBoardSnapshot,
  openIssuesWithDetailApi,
  visibleWorkspaceRoot,
  visibleWorkspaceText,
  waitForDetail,
  wrapWithIssueApis,
  type FakeIssueDetailReply,
} from "./sidebar-issue-detail-test-fixture.tsx";
import { clickableOf, titleElement, waitForIssue } from "./sidebar-issues-list-test-fixture.tsx";
import {
  ALPHA_ID,
  BETA_ID,
  conversationListShown,
  issuesPage,
  setViewportWidth,
  textOf,
} from "./sidebar-issues-test-fixture.tsx";
import { openBoardPage } from "./open-board-page-test-fixture.ts";

// #555 验收标准 4–6（按 #648 U11 更新，组件测试）：
// 4. 读详情时显示「读取中」；读失败（GITHUB_UNAVAILABLE 各原因，以及 ISSUE_NOT_FOUND 专门的「工单不存在」文案）显示对应文案与「重试」。
// 5. 手机宽度（390px）下通过底部「工单」打开主区工单页（含左上汉堡菜单），详情能看、能点、能关；桌面宽度（1280px）下左栏对话列表保持可见，关掉详情回到工单列表可点开另一张工单（含跨项目）。
// 6. 中英文界面下详情里的固定文字只来自两份词典的同一批键，英文界面不出现中文。

afterEach(() => {
  cleanup();
  globalThis.sessionStorage.clear();
  setViewportWidth(1024);
});

const LOCAL_ORIGIN = `${["http", "://"].join("")}127.0.0.1:47130`;

function visibleDictTexts(locale: Locale): string[] {
  const root = visibleWorkspaceRoot();
  return textNodesOf(root)
    .filter((n) => n.parentElement !== null && isVisibleOnPage(n.parentElement) && n.parentElement.closest('[data-testid="conversation-view"]') === null)
    .map((n) => n.data.trim())
    .filter((t) => dictKeysFor(locale, t).length > 0);
}

function findDetailRetryButton(locale: Locale): HTMLElement {
  const retryPattern = locale === "en" ? /retry|try again/iu : new RegExp(zhCnMessages["board.ci_retry"], "u");
  const candidates = buttonsNamed(visibleWorkspaceRoot(), retryPattern).filter(
    (btn) => isVisibleOnPage(btn) && btn.closest('[data-testid="conversation-view"]') === null,
  );
  const first = candidates[0];
  if (first === undefined) {
    throw new Error(`no visible Retry button in issue detail workspace; text: ${visibleWorkspaceText().slice(0, 350)}`);
  }
  return first;
}

it("#555 第 4 条（读取中）：点工单行后详情接口未返回时显示词典里的「读取中」，返回后显示详情且不再显示读取中", async () => {
  const detailApi = new FakeIssueDetailApi();
  const pending = deferred<FakeIssueDetailReply>();
  detailApi.replyDetail = () => pending.promise;

  const { user, page } = await openIssuesWithDetailApi("en", detailApi);
  await waitForIssue(page, TARGET_ISSUE.title);
  await waitFor(() => {
    expect(visibleWorkspaceText(), "列表读完后当前没有读取中文案").not.toMatch(/loading/iu);
  });

  await clickIssueRow(user, page, TARGET_ISSUE.title);
  await waitFor(() => {
    const loadingTexts = visibleDictTexts("en").filter((t) => /loading/iu.test(t));
    expect(loadingTexts, "详情接口未返回时显示词典里的「读取中」").not.toEqual([]);
  });

  pending.resolve(buildIssueDetail());
  await waitForDetail(TARGET_ISSUE.url);
  await waitFor(() => {
    expect(visibleWorkspaceText(), "详情返回后不再显示读取中").not.toMatch(/loading/iu);
  });
});

it.each(GITHUB_UNAVAILABLE_REASONS.map((reason) => [reason]))(
  "#555 第 4 条（GITHUB_UNAVAILABLE）：读详情失败（%s）时显示词典里对应的话和「重试」按钮",
  async (reason: GithubUnavailableReason) => {
    const detailApi = new FakeIssueDetailApi();
    detailApi.replyDetail = () => ({ githubError: reason });

    const { user, page } = await openIssuesWithDetailApi("en", detailApi);
    await waitForIssue(page, TARGET_ISSUE.title);
    await clickIssueRow(user, page, TARGET_ISSUE.title);

    await waitFor(() => {
      expect(visibleWorkspaceText(), `详情失败显示 ${reason} 对应的词典文案`).toContain(enMessages[`errors.github.${reason}`]);
    });
    expect(findDetailRetryButton("en"), "详情失败时有可点的「重试」按钮").toBeTruthy();
  },
);

it("#555 第 4 条（GITHUB_UNAVAILABLE 重试）：读详情超时失败后点「重试」重新请求，成功后显示详情且错误消失", async () => {
  const detailApi = new FakeIssueDetailApi();
  let failing = true;
  detailApi.replyDetail = () => (failing ? { githubError: "timeout" } : buildIssueDetail());

  const { user, page } = await openIssuesWithDetailApi("en", detailApi);
  await waitForIssue(page, TARGET_ISSUE.title);
  await clickIssueRow(user, page, TARGET_ISSUE.title);

  await waitFor(() => {
    expect(visibleWorkspaceText(), "超时失败显示词典 timeout 文案").toContain(enMessages["errors.github.timeout"]);
  });
  const before = detailApi.detailCallsFor(ALPHA_ID, TARGET_ISSUE.number);
  failing = false;
  await user.click(findDetailRetryButton("en"));

  await waitFor(() => {
    expect(detailApi.detailCallsFor(ALPHA_ID, TARGET_ISSUE.number), "点「重试」后重新请求 issues.get").toBeGreaterThan(before);
  });
  await waitForDetail(TARGET_ISSUE.url);
  expect(visibleWorkspaceText(), "重试成功后错误文案消失").not.toContain(enMessages["errors.github.timeout"]);
});

it.each(["en", "zh-CN"] as const)(
  "#555 第 4 条（ISSUE_NOT_FOUND 与重试）：读详情遇到 ISSUE_NOT_FOUND 时显示词典里自己的「工单不存在」文案（不能显示成「未找到 AI」），并能点「重试」重读（%s）",
  async (locale: Locale) => {
    const detailApi = new FakeIssueDetailApi();
    let missing = true;
    detailApi.replyDetail = () => (missing ? { error: "ISSUE_NOT_FOUND" } : buildIssueDetail());

    const { user, page } = await openIssuesWithDetailApi(locale, detailApi);
    await waitForIssue(page, TARGET_ISSUE.title);
    await clickIssueRow(user, page, TARGET_ISSUE.title);

    const agentNotFoundMsg = (locale === "en" ? enMessages : zhCnMessages)["errors.message.agent_not_found"];
    await waitFor(() => {
      const shown = visibleDictTexts(locale);
      expect(visibleWorkspaceText(), "不能兜底显示成「未找到指定的 AI」").not.toContain(agentNotFoundMsg);
      const matching = locale === "en"
        ? shown.filter((t) => /issue/iu.test(t) && /not found|does not exist|doesn't exist|no longer exists|missing/iu.test(t) && !/\bagent\b|\bAI\b/iu.test(t))
        : shown.filter((t) => /工单/u.test(t) && /未找到|找不到|不存在/u.test(t) && !/AI/iu.test(t));
      expect(matching, `显示词典里专门表达「工单不存在」的句子（已见词典句子：${shown.join(" | ")}）`).not.toEqual([]);
    });

    const before = detailApi.detailCallsFor(ALPHA_ID, TARGET_ISSUE.number);
    missing = false;
    await user.click(findDetailRetryButton(locale));
    await waitFor(() => {
      expect(detailApi.detailCallsFor(ALPHA_ID, TARGET_ISSUE.number), "点「重试」重新请求 issues.get").toBeGreaterThan(before);
    });
    const detail = await waitForDetail(TARGET_ISSUE.url);
    expect(textOf(detail), "重试成功后显示工单正文").toContain(TARGET_ISSUE.body);
  },
);

async function openNarrowIssues(locale: Locale, detailApi: FakeIssueDetailApi = new FakeIssueDetailApi()) {
  setViewportWidth(390);
  const user = userEvent.setup();
  const credentialStore = createBrowserCredentialStore(createMemoryStorage());
  credentialStore.write("tok-owner");
  const boardStream = new QueueStream<Segment3BoardEvent>();
  const convStream = new QueueStream<ConversationEvent>();
  const wrap = wrapWithIssueApis(detailApi);
  const apiBundle = createBoardApiClient({
    baseUrl: LOCAL_ORIGIN,
    getToken: () => credentialStore.read(),
    fetch: wrap(createFakeSeg3Fetch({ sendAttempts: 0, interruptCalls: 0, markReadCalls: 0, uploadedImages: 0 }, convStream)),
  });
  const eventAdapter: EventStreamAdapter = { subscribeEvents: (...args) => Promise.resolve(boardStream.toIterable(args[1].signal)) };
  const convAdapter: ConversationStreamAdapter = { subscribeConversation: (...args) => Promise.resolve(convStream.toIterable(args[1].signal)) };
  render(
    <BoardApp
      apiBundle={apiBundle} eventStreamAdapter={eventAdapter} conversationStreamAdapter={convAdapter}
      credentialStore={credentialStore} initialLocale={locale} onReload={vi.fn()}
      now={() => DETAIL_NOW_MS}
      locationHistory={{ location: { pathname: "/", search: "", hash: "" }, history: { replaceState: () => undefined } }}
    />,
  );
  boardStream.push(makeDetailBoardSnapshot());
  await screen.findByTestId("project-list");
  await openBoardPage((el) => user.click(el), "issues");
  const page = await waitFor(() => {
    expect(screen.queryByTestId("mobile-drawer-trigger"), "390px 工单主区顶部没有左上汉堡按钮").toBeNull();
    expect(screen.queryByTestId("sidebar-bottom-entries"), "390px 工单主区底下有底栏").not.toBeNull();
    const found = issuesPage(document.body);
    if (found === null) throw new Error("narrow view has no sidebar-issues-page");
    return found;
  });
  return { user, page };
}

it("#555 第 5 条（手机宽度 390px，happy-dom 能判的部分）：详情能看、能点、能关，且没有写死超过 390px 的宽度", async () => {
  const { user, page } = await openNarrowIssues("en");
  await waitForIssue(page, TARGET_ISSUE.title);
  await clickIssueRow(user, page, TARGET_ISSUE.title);

  const detail = await waitForDetail(TARGET_ISSUE.url);
  expect(textOf(detail), "390px 下能看到标题").toContain(TARGET_ISSUE.title);
  expect(textOf(detail), "390px 下能看到正文").toContain(TARGET_ISSUE.body);
  expect(textOf(detail), "390px 下能看到留言").toContain(ISSUE_COMMENTS[0]?.body ?? "");
  expect(textOf(detail), "390px 下能看到工作组").toContain(WORK_GROUP_NAME);

  expect(runLink(detail, ISSUE_PRS.ready.url), "390px 下 PR 链接可点").not.toBeNull();
  expect(runLink(detail, TARGET_ISSUE.url), "390px 下「在 GitHub 打开」链接可点").not.toBeNull();
  const aiEl = titleElement(detail, LEAD_AGENT_NAME);
  expect(aiEl === null ? null : clickableOf(aiEl), "390px 下工作组 AI 可点").not.toBeNull();

  const wideInline = Array.from(document.body.querySelectorAll<HTMLElement>("*")).filter((el) => {
    const style = el.getAttribute("style") ?? "";
    return Array.from(style.matchAll(/(?:^|;)\s*(?:min-)?width\s*:\s*(\d+(?:\.\d+)?)px/gu)).some((m) => Number(m[1]) > 390);
  });
  expect(wideInline.map((el) => el.outerHTML.slice(0, 120)), "390px 下页面与详情没有写死超过 390px 的内联宽度或最小宽度").toEqual([]);

  const closeBtn = findCloseDetailButton(detail);
  await user.click(closeBtn);
  await waitFor(() => {
    expect(findDetailByIssueUrl(TARGET_ISSUE.url), "390px 下点关闭后详情关掉").toBeNull();
    expect(isVisibleOnPage(titleElement(document.body, TARGET_ISSUE.title)), "390px 下关掉详情后回到工单列表").toBe(true);
  });
});

it("#555 第 5 条（桌面宽度 1280px，按 #648 U11 更新）：主区打开详情时左栏始终保留对话列表，关掉详情回到主区工单列表即可切换同项目与跨项目工单详情", async () => {
  const { user, sidebar, page, detailApi } = await openIssuesWithDetailApi("en");
  await waitForIssue(page, TARGET_ISSUE.title);
  await waitForIssue(page, BETA_OPEN_ISSUE.title);

  await clickIssueRow(user, page, TARGET_ISSUE.title);
  const firstDetail = await waitForDetail(TARGET_ISSUE.url);
  expect(textOf(firstDetail), "先打开 #111 详情").toContain(TARGET_ISSUE.body);
  expect(conversationListShown(sidebar), "桌面宽度打开主区工单详情时左栏对话列表始终可见").toBe(true);

  await user.click(findCloseDetailButton(firstDetail));
  await waitFor(() => {
    expect(findDetailByIssueUrl(TARGET_ISSUE.url)).toBeNull();
    expect(isVisibleOnPage(titleElement(page, OTHER_ALPHA_ISSUE.title))).toBe(true);
    expect(isVisibleOnPage(titleElement(page, BETA_OPEN_ISSUE.title))).toBe(true);
  });

  await clickIssueRow(user, page, OTHER_ALPHA_ISSUE.title);
  await waitFor(() => {
    expect(detailApi.detailCallsFor(ALPHA_ID, OTHER_ALPHA_ISSUE.number), "点同项目另一行请求 #101 详情").toBe(1);
  });
  const secondDetail = await waitForDetail(OTHER_ALPHA_ISSUE.url);
  expect(textOf(secondDetail), "切换到 #101 的正文").toContain(OTHER_ALPHA_ISSUE.body);
  expect(findDetailByIssueUrl(TARGET_ISSUE.url), "不再显示 #111 的 GitHub 详情链接").toBeNull();

  await user.click(findCloseDetailButton(secondDetail));
  await waitFor(() => {
    expect(isVisibleOnPage(titleElement(page, BETA_OPEN_ISSUE.title))).toBe(true);
  });

  await clickIssueRow(user, page, BETA_OPEN_ISSUE.title);
  await waitFor(() => {
    expect(detailApi.detailCallsFor(BETA_ID, BETA_OPEN_ISSUE.number), "点另一项目工单行请求乙项目 #221 详情").toBe(1);
  });
  const betaDetail = await waitForDetail(BETA_OPEN_ISSUE.url);
  expect(textOf(betaDetail), "切换到乙项目 #221 的正文").toContain(BETA_OPEN_ISSUE.body);
  expect(findDetailByIssueUrl(OTHER_ALPHA_ISSUE.url), "切换后不再显示 #101 的详情").toBeNull();
});

interface DetailFixedTexts {
  readonly offenders: string[];
  readonly keys: Set<string>;
  readonly han: string[];
}

async function readDetailFixedTexts(locale: Locale): Promise<DetailFixedTexts> {
  const { user, page } = await openIssuesWithDetailApi(locale);
  await waitForIssue(page, TARGET_ISSUE.title);
  await clickIssueRow(user, page, TARGET_ISSUE.title);
  const detail = await waitForDetail(TARGET_ISSUE.url);

  const attrs = Array.from(detail.querySelectorAll<HTMLElement>("[aria-label], [title], [placeholder]"))
    .flatMap((el) => [el.getAttribute("aria-label"), el.getAttribute("title"), el.getAttribute("placeholder")])
    .filter((v): v is string => v !== null);
  const all = [...textNodesOf(detail).map((n) => n.data), ...attrs]
    .map((s) => s.trim())
    .filter((s) => s !== "");

  const keys = new Set<string>();
  const offenders: string[] = [];
  for (const text of all) {
    const rest = DETAIL_DATA_TEXTS.reduce((acc, item) => acc.split(item).join(""), text);
    if (!/\p{L}/u.test(rest)) continue;
    if (isBuiltInDetailTimestamp(locale, text)) continue;
    const withoutCount = [
      text.replace(/[\s(（[·:：,，、-]*\d+[)）\]]?\s*$/u, ""),
      text.replace(/^\s*\d+[\s·:：,，、-]*/u, ""),
    ];
    const matched = [text, ...withoutCount].flatMap((candidate) => dictKeysFor(locale, candidate));
    for (const key of matched) keys.add(key);
    if (matched.length === 0) offenders.push(text);
  }
  const result: DetailFixedTexts = {
    offenders,
    keys,
    han: all.filter((s) => /\p{Script=Han}/u.test(s)),
  };
  cleanup();
  return result;
}

it("#555 第 6 条：中英文界面下工单详情的固定文字（含标题栏、草稿标记、AI 状态、按钮与链接、读屏标签）都来自两份词典的同一批键，英文界面不出现中文", async () => {
  const zh = await readDetailFixedTexts("zh-CN");
  const en = await readDetailFixedTexts("en");
  expect(zh.offenders, "中文界面详情内每段固定文字都是中文词典某个键的值").toEqual([]);
  expect(en.offenders, "英文界面详情内每段固定文字都是英文词典某个键的值").toEqual([]);
  expect(en.han, "英文界面详情不出现中文字符").toEqual([]);
  const shared = [...en.keys].filter((key) => zh.keys.has(key));
  expect(shared.length, "中英文详情固定文字共用同一批词典键（至少覆盖在 GitHub 打开、关闭、草稿标记、AI 状态等）").toBeGreaterThanOrEqual(4);
});
