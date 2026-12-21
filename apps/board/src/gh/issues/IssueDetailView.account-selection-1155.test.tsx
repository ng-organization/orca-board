// @vitest-environment happy-dom
// #1155 验收测试（标准 2 组件部分）：工单详情页工作组区展示成员挑号依据与组级最近挑号失败摘要。
// 真实内容：中文团队角色（审查）、语义账号短名、多种跳过原因（额度用完、5 小时快满、池子被限流、借用快清零）、
// 未来新增的未知原因码 future_custom_reason，以及 recentSelectionFailures。
// - 成员行默认就露出选中的短名，借用快清零的成员行带借用提示，别的成员行不带；
// - 挑号依据默认收起；鼠标点一下展开、能看到按原因的跳过说明与跳过样本，再点一下收起；
// - 手指轻触（触摸指针，不靠悬停）同样能展开 / 收起；
// - 已知原因码显示词典文案（中英两份词典各有一条），不裸露内部枚举；未知原因码有兜底、不崩；
// - 工作组区展示最近挑号失败摘要：角色（词典里的团队角色名）、时间、原因或跳过明细。
// 真浏览器里 390×844 手指轻触与横向溢出见 apps/server/src/testing/board-issue-account-selection-1155.e2e.test.ts。
import { GetIssueOutputSchema, ProjectGroupSchema, ProjectIdSchema, type ProjectGroup } from "@orca-board/contract";
import { enMessages, zhCnMessages, type Locale } from "@orca-board/i18n";
import { cleanup, render, screen, waitFor } from "@testing-library/react";
import { userEvent, type UserEvent } from "@testing-library/user-event";
import { afterEach, expect, it, vi } from "vitest";
import { createBoardApiClient } from "../../shared/api/api-client.ts";
import { agent } from "../../testing/sidebar-tabs/sidebar-issues-test-fixture.tsx";
import { formatIssueTimestamp } from "./issues-labels.ts";
import { IssueDetailView } from "./IssueDetailView.tsx";

afterEach(() => {
  cleanup();
});

const ALPHA_ID = ProjectIdSchema.parse("repo:aaaaaaaaaaaaaaaa");
const ISSUE_NUMBER = 111;
const GROUP_NAME = "wg-111-a1b2c3";
const REPO_BASE = `${["https", "://"].join("")}${["github", "com"].join(".")}/example-org/example-repo`;
const KNOWN_REASONS = ["quota_exhausted", "five_hour_quota_high", "pool_rate_limited"] as const;
const FUTURE_REASON = "future_custom_reason";
const FAILURE_AT = "2026-12-07T09:30:00.000Z";
const CODER_ALIAS = "worker-alpha";
const CHECKER_ALIAS = "lend-omega";
const CODER_SAMPLES = ["worker-beta", "worker-gamma", "worker-delta", "worker-epsilon", "worker-zeta"] as const;
const FAILURE_SAMPLES = ["reviewer-gamma", "reviewer-delta"] as const;

const CODER_SELECTION = {
  strategy: "quota_and_load", quotaDataStatus: "ok", selectedAlias: CODER_ALIAS, borrowedExpiring: false, totalCandidates: 6,
  skippedByReason: { quota_exhausted: 2, five_hour_quota_high: 1, pool_rate_limited: 1, [FUTURE_REASON]: 1 },
  skippedSample: [
    { accountAlias: "worker-beta", reason: "quota_exhausted" },
    { accountAlias: "worker-gamma", reason: "quota_exhausted", allReasons: ["quota_exhausted", "pool_rate_limited"] },
    { accountAlias: "worker-delta", reason: "five_hour_quota_high" },
    { accountAlias: "worker-epsilon", reason: "pool_rate_limited", liveLoad: 3 },
    { accountAlias: "worker-zeta", reason: FUTURE_REASON },
  ],
};

const CHECKER_SELECTION = {
  strategy: "quota_and_load", quotaDataStatus: "ok", selectedAlias: CHECKER_ALIAS, borrowedExpiring: true, totalCandidates: 3,
  skippedByReason: { quota_exhausted: 2 },
  skippedSample: [{ accountAlias: "reviewer-alpha", reason: "quota_exhausted" }, { accountAlias: "reviewer-beta", reason: "quota_exhausted" }],
};

const SELECTION_FAILURE = {
  role: "reviewer", at: FAILURE_AT, code: "NO_ACCOUNT_AVAILABLE",
  message: "No usable account for role \"reviewer\" (2 candidates; skipped: quota_exhausted=1, five_hour_quota_high=1).",
  accountSelection: {
    strategy: "quota_and_load", quotaDataStatus: "ok", selectedAlias: null, borrowedExpiring: false, totalCandidates: 2,
    skippedByReason: { quota_exhausted: 1, five_hour_quota_high: 1 },
    skippedSample: [{ accountAlias: "reviewer-gamma", reason: "quota_exhausted" }, { accountAlias: "reviewer-delta", reason: "five_hour_quota_high" }],
  },
};

function makePayload(): Record<string, unknown> {
  return {
    number: ISSUE_NUMBER, title: "账号池挑号依据展示", url: `${REPO_BASE}/issues/${String(ISSUE_NUMBER)}`, labels: [],
    updatedAt: "2026-12-07T09:00:00.000Z", closedAt: null, pullRequests: [], body: "工单正文", comments: [],
    workGroups: [{
      name: GROUP_NAME,
      agents: [
        { id: "m1:t5", status: "working", accountSelection: CODER_SELECTION },
        { id: "m1:t6", status: "idle", accountSelection: CHECKER_SELECTION },
        { id: "m1:t7", status: "idle" },
      ],
      recentSelectionFailures: [SELECTION_FAILURE],
    }],
  };
}

function makeProjects(): ProjectGroup[] {
  const member = (id: string, name: string, roleLabel: string) => ({ ...agent(id, ALPHA_ID, name), roleLabel, groupLabel: GROUP_NAME });
  return [ProjectGroupSchema.parse({
    kind: "remote_repo", id: ALPHA_ID, machineCode: null, name: "alpha-remote", terminals: [],
    agents: [member("m1:t5", "alpha-coder", "worker"), member("m1:t6", "alpha-checker", "reviewer"), member("m1:t7", "alpha-helper", "verifier")],
  })];
}

// ───────── 按实现对齐：只改这一节 ─────────
/** 词典里某个原因码的文案键：照 QUOTA_UNAVAILABLE_REASON_I18N_KEYS 的显式映射写法，键名里带原因码。 */
function reasonLabelKeys(messages: Readonly<Record<string, unknown>>, code: string): string[] {
  return Object.keys(messages).filter((key) => key.includes(code));
}

/** 成员行里展开 / 收起挑号依据的控件：带 aria-expanded 的按钮、<summary>，或文字是「挑号依据」的按钮。 */
function selectionToggleIn(row: HTMLElement): HTMLElement {
  const byAria = row.querySelector<HTMLElement>("[aria-expanded]");
  if (byAria !== null) return byAria;
  const summary = row.querySelector<HTMLElement>("summary");
  if (summary !== null) return summary;
  const byText = Array.from(row.querySelectorAll<HTMLElement>("button")).find((btn) => /挑号依据|account selection|selection basis/iu.test(btn.textContent));
  if (byText !== undefined) return byText;
  throw new Error(`member row has no account-selection toggle; row text: ${row.textContent.slice(0, 300)}`);
}

/** 收起时内容不显示的几种写法：不渲染、hidden / aria-hidden / inert、display:none、Tailwind hidden、未展开的 <details>。 */
function isShown(el: Element | null): boolean {
  if (el === null || !el.isConnected) return false;
  for (let cur: Element | null = el; cur !== null; cur = cur.parentElement) {
    if (cur.hasAttribute("hidden") || cur.hasAttribute("inert") || cur.getAttribute("aria-hidden") === "true") return false;
    if (cur instanceof HTMLElement && (cur.style.display === "none" || cur.style.visibility === "hidden")) return false;
    if (cur.classList.contains("hidden") || cur.classList.contains("invisible")) return false;
    const parent: Element | null = cur.parentElement;
    if (parent?.tagName === "DETAILS" && !parent.hasAttribute("open") && cur.tagName !== "SUMMARY") return false;
  }
  return true;
}
// ─────────────────────────────────────────

function messageFragments(value: unknown): string[] {
  const texts = typeof value === "string" ? [value] : typeof value === "object" && value !== null ? Object.values(value).filter((v): v is string => typeof v === "string") : [];
  return texts.map((text) => text.split(/\{[^}]*\}/u).map((part) => part.trim()).sort((a, b) => b.length - a.length)[0] ?? "").filter((part) => part.length >= 2);
}

function reasonLabels(locale: Locale, code: string): string[] {
  const messages: Readonly<Record<string, unknown>> = locale === "en" ? enMessages : zhCnMessages;
  return reasonLabelKeys(messages, code).flatMap((key) => messageFragments(messages[key]));
}

function shownText(root: Element): string {
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
  const parts: string[] = [];
  for (let node = walker.nextNode(); node !== null; node = walker.nextNode()) {
    const text = (node.textContent ?? "").trim();
    if (text !== "" && isShown(node.parentElement)) parts.push(text);
  }
  return parts.join(" ");
}

function renderDetail(locale: Locale): void {
  const apiBundle = createBoardApiClient({
    baseUrl: "http://127.0.0.1:47130",
    getToken: () => "tok-owner",
    fetch: () => Promise.resolve(new Response(JSON.stringify(makePayload()), { status: 200, headers: { "content-type": "application/json" } })),
  });
  render(
    <IssueDetailView
      locale={locale} apiBundle={apiBundle} target={{ projectId: ALPHA_ID, number: ISSUE_NUMBER }} projects={makeProjects()}
      onClose={vi.fn()} onOpenAgent={vi.fn()} onUnauthorized={vi.fn()} onVersionMismatch={vi.fn()}
    />,
  );
}

async function workGroupsSection(locale: Locale): Promise<HTMLElement> {
  const heading = await screen.findByRole("heading", { name: (locale === "en" ? enMessages : zhCnMessages)["board.issues_detail_work_groups_heading"] });
  const section = heading.closest("section");
  if (section === null) throw new Error("work groups heading is not inside a section");
  return section;
}

/** 成员行：露出选中短名的那一行（短名所在元素最近的 li）。 */
async function memberRowShowing(section: HTMLElement, alias: string): Promise<HTMLElement> {
  return waitFor(() => {
    const walker = document.createTreeWalker(section, NodeFilter.SHOW_TEXT);
    for (let node = walker.nextNode(); node !== null; node = walker.nextNode()) {
      const host = node.parentElement;
      if (host === null || !(node.textContent ?? "").includes(alias) || !isShown(host)) continue;
      const row = host.closest("li");
      if (row !== null) return row;
    }
    throw new Error(`no member row shows selected alias ${alias}; section text: ${shownText(section).slice(0, 400)}`);
  });
}

/** 成员行加上它的挑号依据面板（面板若经 aria-controls 放在行外，也一并算进来）。 */
function memberScopes(row: HTMLElement): HTMLElement[] {
  const controls = selectionToggleIn(row).getAttribute("aria-controls");
  const panel = controls !== null && controls !== "" ? document.getElementById(controls) : null;
  return panel !== null && !row.contains(panel) ? [row, panel] : [row];
}

function memberText(row: HTMLElement): string {
  return memberScopes(row).map(shownText).join(" ");
}

function expectCollapsed(row: HTMLElement, label: string): void {
  const text = memberText(row);
  for (const alias of CODER_SAMPLES) expect(text.includes(alias), `${label}：收起时不应露出跳过样本 ${alias}`).toBe(false);
  const expanded = selectionToggleIn(row).getAttribute("aria-expanded");
  if (expanded !== null) expect(expanded, `${label}：aria-expanded`).toBe("false");
}

async function expectExpanded(row: HTMLElement, locale: Locale, label: string): Promise<void> {
  await waitFor(() => {
    const text = memberText(row);
    for (const alias of CODER_SAMPLES) expect(text.includes(alias), `${label}：展开后应看到跳过样本 ${alias}；text=${text.slice(0, 400)}`).toBe(true);
  });
  const text = memberText(row);
  for (const code of KNOWN_REASONS) {
    const labels = reasonLabels(locale, code);
    expect(labels.length, `packages/i18n（${locale}）缺少原因码 ${code} 的文案`).toBeGreaterThan(0);
    expect(labels.some((fragment) => text.includes(fragment)), `${label}：应显示 ${code} 的词典文案（候选：${labels.join(" / ")}）；text=${text.slice(0, 400)}`).toBe(true);
    expect(text.includes(code), `${label}：不应裸露内部原因码 ${code}`).toBe(false);
  }
  const expanded = selectionToggleIn(row).getAttribute("aria-expanded");
  if (expanded !== null) expect(expanded, `${label}：aria-expanded`).toBe("true");
}

async function tapWithFinger(user: UserEvent, target: Element): Promise<void> {
  await user.pointer({ keys: "[TouchA]", target });
}

function failureSummaryText(section: HTMLElement, memberRows: readonly HTMLElement[]): string {
  const excluded = memberRows.flatMap(memberScopes);
  const walker = document.createTreeWalker(section, NodeFilter.SHOW_TEXT);
  const parts: string[] = [];
  for (let node = walker.nextNode(); node !== null; node = walker.nextNode()) {
    const host = node.parentElement;
    const text = (node.textContent ?? "").trim();
    if (host === null || text === "" || !isShown(host) || excluded.some((scope) => scope.contains(host))) continue;
    parts.push(text);
  }
  return parts.join(" ");
}

function timeTexts(locale: Locale, iso: string): string[] {
  const ms = Date.parse(iso);
  const widths: readonly (Intl.DateTimeFormatOptions["dateStyle"])[] = [undefined, "full", "long", "medium", "short"];
  const out = new Set<string>([String(formatIssueTimestamp(locale, iso))]);
  for (const dateStyle of widths) {
    for (const timeStyle of widths) {
      if (dateStyle === undefined && timeStyle === undefined) continue;
      out.add(new Intl.DateTimeFormat(locale, { ...(dateStyle !== undefined ? { dateStyle } : {}), ...(timeStyle !== undefined ? { timeStyle } : {}) }).format(ms));
    }
  }
  return [...out];
}

async function expectFailureSummary(user: UserEvent, section: HTMLElement, memberRows: readonly HTMLElement[], locale: Locale): Promise<void> {
  const messages = locale === "en" ? enMessages : zhCnMessages;
  const roleLabel = messages["board.team_role_reviewer"];
  if (!failureSummaryText(section, memberRows).includes(roleLabel)) {
    for (const toggle of section.querySelectorAll<HTMLElement>('[aria-expanded="false"], details:not([open]) > summary')) {
      if (!memberRows.some((row) => row.contains(toggle))) await user.click(toggle);
    }
  }
  const text = await waitFor(() => {
    const current = failureSummaryText(section, memberRows);
    expect(current.includes(roleLabel), `最近挑号失败摘要应显示角色「${roleLabel}」；text=${current.slice(0, 400)}`).toBe(true);
    return current;
  });
  const hasTimeElement = Array.from(section.querySelectorAll("time")).some((el) => el.getAttribute("datetime") === FAILURE_AT && isShown(el));
  expect(hasTimeElement || timeTexts(locale, FAILURE_AT).some((formatted) => text.includes(formatted)), `最近挑号失败摘要应显示时间；text=${text.slice(0, 400)}`).toBe(true);
  const details = [...reasonLabels(locale, "quota_exhausted"), ...reasonLabels(locale, "five_hour_quota_high"), ...reasonLabels(locale, "no_account_available"), ...FAILURE_SAMPLES];
  expect(details.some((fragment) => text.includes(fragment)), `最近挑号失败摘要应显示原因或跳过明细；text=${text.slice(0, 400)}`).toBe(true);
}

it("#1155 标准 2 测试数据本身符合工单详情契约", () => {
  const parsed = GetIssueOutputSchema.safeParse(makePayload());
  expect(parsed.success, JSON.stringify(parsed.error?.issues ?? [])).toBe(true);
});

it("#1155 标准 2 电脑端鼠标：成员行露出短名与借用提示，点开挑号依据看到跳过原因与样本，再点收起；组里有最近挑号失败摘要", async () => {
  const user = userEvent.setup();
  renderDetail("zh-CN");
  const section = await workGroupsSection("zh-CN");
  const coderRow = await memberRowShowing(section, CODER_ALIAS);
  const checkerRow = await memberRowShowing(section, CHECKER_ALIAS);
  expect(coderRow === checkerRow, "两个成员各占一行").toBe(false);
  expect(/借/u.test(memberText(checkerRow)), `借用快清零的成员行应带借用提示；text=${memberText(checkerRow)}`).toBe(true);
  expect(/借/u.test(memberText(coderRow)), `未借号的成员行不应带借用提示；text=${memberText(coderRow)}`).toBe(false);

  expectCollapsed(coderRow, "默认");
  await user.click(selectionToggleIn(coderRow));
  await expectExpanded(coderRow, "zh-CN", "鼠标点开");
  expect(memberText(coderRow).includes("worker-zeta"), "未知原因码的样本照常列出（兜底不崩）").toBe(true);
  await user.click(selectionToggleIn(coderRow));
  await waitFor(() => { expectCollapsed(coderRow, "鼠标再点"); });

  await expectFailureSummary(user, section, [coderRow, checkerRow], "zh-CN");
});

it("#1155 标准 2 手指触控：轻触展开 / 收起挑号依据（触摸指针，不靠悬停），英文词典文案同样到位", async () => {
  const user = userEvent.setup();
  renderDetail("en");
  const section = await workGroupsSection("en");
  const coderRow = await memberRowShowing(section, CODER_ALIAS);
  const checkerRow = await memberRowShowing(section, CHECKER_ALIAS);
  expect(/borrow/iu.test(memberText(checkerRow)), `borrowed-expiring member row should carry a borrow hint; text=${memberText(checkerRow)}`).toBe(true);

  expectCollapsed(coderRow, "default (en)");
  await tapWithFinger(user, selectionToggleIn(coderRow));
  await expectExpanded(coderRow, "en", "finger tap open");
  await tapWithFinger(user, selectionToggleIn(coderRow));
  await waitFor(() => { expectCollapsed(coderRow, "finger tap close"); });

  await expectFailureSummary(user, section, [coderRow, checkerRow], "en");
});
