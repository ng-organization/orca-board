// @vitest-environment happy-dom
import { GITHUB_UNAVAILABLE_REASONS, type GithubUnavailableReason } from "@orca-board/contract";
import { enMessages, type Locale } from "@orca-board/i18n";
import { cleanup, waitFor } from "@testing-library/react";
import { afterEach, expect, it } from "vitest";
import { deferred } from "./sidebar-ci-test-data.ts";
import { buttonsNamed, dictKeysFor, textNodesOf } from "./sidebar-ci-test-fixture.tsx";
import {
  ALPHA_FRESH,
  ALPHA_GROUPS,
  BETA_GROUPS,
  FakeIssuesApi,
  alphaAfterRefresh,
  issuesOf,
  openIssues,
  titleElement,
  waitForGroups,
  waitForIssue,
  type FakeIssuesReply,
} from "./sidebar-issues-list-test-fixture.tsx";
import {
  ALPHA,
  ALPHA_ID,
  BETA,
  BETA_ID,
  OPEN_AGENT,
  chooseFilter,
  detailStage,
  issuesPage,
  setViewportWidth,
  textOf,
} from "./sidebar-issues-test-fixture.tsx";
import { openBoardPage } from "../board-shell/open-board-page-test-fixture.ts";

// #554 验收标准 3–5（按 #648 U11 更新，组件测试，宽屏 1280px）：主区工单页的读取中、出错重试、切走再切回重读、刷新、只列了一部分。

afterEach(() => {
  cleanup();
  setViewportWidth(1024);
});

const ALPHA_FIRST = ALPHA_GROUPS.waiting_on_owner[0]?.title ?? "";
const BETA_FIRST = BETA_GROUPS.in_progress[0]?.title ?? "";

function dictTexts(page: HTMLElement, locale: Locale): string[] {
  return textNodesOf(page).map((n) => n.data.trim()).filter((t) => dictKeysFor(locale, t).length > 0);
}

function retryButton(page: HTMLElement): HTMLElement {
  const retry = buttonsNamed(page, /retry|try again/iu)[0];
  if (retry === undefined) throw new Error(`no Retry button on the issues page; page text: ${textOf(page).slice(0, 400)}`);
  return retry;
}

it("#554 第 3 条（读取中）：接口没回时显示词典里的「读取中」，回了以后显示列表、不再显示读取中", async () => {
  const api = new FakeIssuesApi();
  const pending = deferred<FakeIssuesReply>();
  const normal = api.reply;
  api.reply = (projectId, call) => (projectId === ALPHA_ID ? pending.promise : normal(projectId, call));
  const { page } = await openIssues("en", api);
  await waitFor(() => { expect(dictTexts(page, "en").filter((t) => /loading/iu.test(t)), "接口没回时显示词典里的「读取中」").not.toEqual([]); });
  pending.resolve({ groups: ALPHA_GROUPS, truncated: false });
  await waitForIssue(page, ALPHA_FIRST);
  await waitFor(() => { expect(textOf(page), "回了以后不再显示读取中").not.toMatch(/loading/iu); });
});

it.each(GITHUB_UNAVAILABLE_REASONS.map((reason) => [reason]))("#554 第 3 条（出错）：「全部项目」时甲读失败（%s），甲那段显示词典里对应的话和「重试」，乙照常显示", async (reason: GithubUnavailableReason) => {
  const api = new FakeIssuesApi();
  const normal = api.reply;
  api.reply = (projectId, call) => (projectId === ALPHA_ID ? { error: reason } : normal(projectId, call));
  const { page } = await openIssues("en", api);
  await waitForIssue(page, BETA_FIRST);
  await waitFor(() => { expect(textOf(page), `甲出错：显示词典里 ${reason} 的话`).toContain(enMessages[`errors.github.${reason}`]); });
  for (const issue of issuesOf(BETA_GROUPS)) expect(titleElement(page, issue.title), `乙的 #${String(issue.number)} 照常显示`).not.toBeNull();
  for (const issue of issuesOf(ALPHA_GROUPS)) expect(titleElement(page, issue.title), `甲出错时不显示甲的 #${String(issue.number)}`).toBeNull();
  retryButton(page);
});

it("#554 第 3 条（重试）：选了甲、甲读失败（timeout），点「重试」重新请求，成功后显示列表、出错的话消失", async () => {
  const api = new FakeIssuesApi();
  const normal = api.reply;
  let failing = true;
  api.reply = (projectId, call) => (projectId === ALPHA_ID && failing ? { error: "timeout" } : normal(projectId, call));
  const { user, page } = await openIssues("en", api);
  await chooseFilter(user, page, ALPHA);
  await waitFor(() => { expect(textOf(page), "甲出错：显示词典里 timeout 的话").toContain(enMessages["errors.github.timeout"]); });
  const before = api.callsFor(ALPHA_ID);
  failing = false;
  await user.click(retryButton(page));
  await waitFor(() => { expect(api.callsFor(ALPHA_ID), "点「重试」重新请求甲").toBeGreaterThan(before); });
  await waitForIssue(page, ALPHA_FIRST);
  await waitForGroups(page, 1);
  expect(textOf(page), "重试成功后出错的话消失").not.toContain(enMessages["errors.github.timeout"]);
});

it("#554 第 4 条（切到工单页、换项目，按 #648 U11 更新）：切到工单页时读；切回对话再切回工单页重新读；换项目时读新项目，列表跟着换", async () => {
  const api = new FakeIssuesApi();
  const { user, sidebar, page } = await openIssues("en", api);
  await waitForIssue(page, ALPHA_FIRST);
  expect(api.callsFor(ALPHA_ID), "切到工单页时读了甲").toBeGreaterThanOrEqual(1);
  expect(api.callsFor(BETA_ID), "切到工单页时读了乙").toBeGreaterThanOrEqual(1);

  const beforeSwitch = api.callsFor(ALPHA_ID);
  const agentRow = sidebar.querySelector<HTMLElement>(`[data-testid="agent-open-${OPEN_AGENT}"]`);
  if (agentRow === null) throw new Error(`missing agent-open-${OPEN_AGENT}`);
  await user.click(agentRow);
  await openBoardPage((el) => user.click(el), "issues");
  await waitFor(() => { expect(api.callsFor(ALPHA_ID), "切走再切回工单页后重新读").toBeGreaterThan(beforeSwitch); });

  const back = await waitFor(() => {
    const stage = detailStage();
    const found = stage === null ? null : issuesPage(stage);
    if (found === null) throw new Error("no issues page after switching back");
    return found;
  });
  const betaBefore = api.callsFor(BETA_ID);
  await chooseFilter(user, back, BETA);
  await waitFor(() => { expect(api.callsFor(BETA_ID), "换到乙时重新读乙").toBeGreaterThan(betaBefore); });
  await waitForIssue(back, BETA_FIRST);
  await waitFor(() => { expect(titleElement(back, ALPHA_FIRST), "换到乙后不显示甲的工单").toBeNull(); });

  const alphaBefore = api.callsFor(ALPHA_ID);
  await chooseFilter(user, back, ALPHA);
  await waitFor(() => { expect(api.callsFor(ALPHA_ID), "换回甲时重新读甲").toBeGreaterThan(alphaBefore); });
  await waitForIssue(back, ALPHA_FIRST);
  await waitFor(() => { expect(titleElement(back, BETA_FIRST), "换回甲后不显示乙的工单").toBeNull(); });
});

it("#554 第 4 条（刷新）：页面上有「刷新」按钮，点了重新读，新工单出来", async () => {
  const api = new FakeIssuesApi();
  const { user, page } = await openIssues("en", api);
  await chooseFilter(user, page, ALPHA);
  await waitForIssue(page, ALPHA_FIRST);
  const refresh = buttonsNamed(page, /refresh|reload/iu)[0];
  if (refresh === undefined) throw new Error(`no Refresh button on the issues page; page text: ${textOf(page).slice(0, 400)}`);
  const before = api.callsFor(ALPHA_ID);
  const normal = api.reply;
  api.reply = (projectId, call) => (projectId === ALPHA_ID ? alphaAfterRefresh() : normal(projectId, call));
  await user.click(refresh);
  await waitFor(() => { expect(api.callsFor(ALPHA_ID), "点「刷新」重新请求").toBeGreaterThan(before); });
  await waitForIssue(page, ALPHA_FRESH.title);
});

async function dictTextsWith(locale: Locale, truncated: boolean): Promise<string[]> {
  const api = new FakeIssuesApi();
  const normal = api.reply;
  api.reply = (projectId, call) => (projectId === ALPHA_ID ? { groups: ALPHA_GROUPS, truncated } : normal(projectId, call));
  const { user, page } = await openIssues(locale, api);
  await chooseFilter(user, page, ALPHA);
  await waitForIssue(page, ALPHA_FIRST);
  await waitForGroups(page, 1);
  const texts = dictTexts(page, locale);
  cleanup();
  return texts;
}

it.each(["en", "zh-CN"] as const)("#554 第 5 条：接口返回 truncated: true 时，页上多一句词典里的话（说明只列了前一部分）；false 时没有（%s）", async (locale: Locale) => {
  const plain = await dictTextsWith(locale, false);
  const cut = await dictTextsWith(locale, true);
  const extra = cut.filter((t) => !plain.includes(t));
  expect(extra, "truncated: true 时多出词典里的一句话").not.toEqual([]);
});
