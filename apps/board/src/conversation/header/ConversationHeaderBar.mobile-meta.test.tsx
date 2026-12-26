// @vitest-environment happy-dom
import {
  AgentSummarySchema,
  ConversationTelemetrySchema,
  type AgentSummary,
  type ConversationTelemetry,
} from "@orca-board/contract";
import { t, type Locale } from "@orca-board/i18n";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { MobileDrawerContext } from "../../agents/shell/MobileDrawerContext.tsx";
import { ConversationHeaderBar } from "./ConversationHeaderBar.tsx";

// #1611 验收（组件单测）：对话页头第二行改字与本机/远端电脑名规则。
// - 本机（m1）不写电脑名；别的电脑（m2）才写登记名。
// - 「等手下（2 个）」「停住 1 小时 57 分钟」「额度已满」顶替状态词，不与状态词并排，且只写一处。
// - 界面上短了，读屏（aria-label / .sr-only）念的那句要完整；鼠标悬停（title）看得到全称。
// - 模型简称（Opus 5.6）和角色（工人 / Worker）照旧保留。

const NOW_MS = Date.parse("2026-12-25T12:00:00.000Z");
const MIN = 60_000;
const LOCAL_MACHINE = "studio-desk";
const REMOTE_MACHINE = "worker-box";
const CHILD_A = "审查：底栏搬家";
const CHILD_B = "验收：页头排版";

function makeAgent(overrides: Readonly<Record<string, unknown>> = {}): AgentSummary {
  return AgentSummarySchema.parse({
    id: "m1:t1",
    terminalId: "m1:t1",
    machineCode: "m1",
    machineLabel: LOCAL_MACHINE,
    projectId: "repo:1111111111111111",
    name: "alpha-worker",
    parentTerminalId: null,
    roleLabel: "worker",
    groupLabel: null,
    provider: "claude_code",
    status: "working",
    waitingKind: null,
    statusSince: new Date(NOW_MS - 180 * MIN).toISOString(),
    lastActivityAt: new Date(NOW_MS - 117 * MIN).toISOString(),
    waitingOn: null,
    anomaly: null,
    activity: "正在核对页头宽度",
    turnSeq: 1,
    ...overrides,
  });
}

function makeTelemetry(): ConversationTelemetry {
  return ConversationTelemetrySchema.parse({
    modelId: "claude-opus-5-6",
    modelShortName: "Opus 5.6",
    modelFullName: "Claude Opus 5.6",
    effort: null,
    contextUsage: { usedTokens: 90_000, maxTokens: 1_000_000, usedPct: 9 },
  });
}

function visibleText(root: Element): string {
  const copy = root.cloneNode(true);
  if (!(copy instanceof Element)) return "";
  for (const node of copy.querySelectorAll('.sr-only, [hidden], [aria-hidden="true"]')) {
    node.remove();
  }
  return copy.textContent.replace(/\s+/gu, " ").trim();
}

function collectAccessibleTexts(header: HTMLElement): readonly string[] {
  const ariaLabels = [header, ...header.querySelectorAll("[aria-label]")]
    .map((el) => el.getAttribute("aria-label") ?? "")
    .filter((s) => s.length > 0);
  const srOnly = [...header.querySelectorAll(".sr-only")]
    .map((el) => el.textContent.replace(/\s+/gu, " ").trim())
    .filter((s) => s.length > 0);
  return [...ariaLabels, ...srOnly];
}

function collectTitleTexts(header: HTMLElement): readonly string[] {
  return [...header.querySelectorAll("[title]")]
    .map((el) => el.getAttribute("title") ?? "")
    .filter((s) => s.length > 0);
}

function countOccurrences(haystack: string, needle: string): number {
  if (needle.length === 0) return 0;
  return haystack.split(needle).length - 1;
}

function renderHeader(locale: Locale, agent: AgentSummary, telemetry: ConversationTelemetry | null = null) {
  cleanup();
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <QueryClientProvider client={queryClient}>
      <MobileDrawerContext value={null}>
        <ConversationHeaderBar
          locale={locale}
          agent={agent}
          telemetry={telemetry}
          referenceNowMs={NOW_MS}
          manualTerminalMode={false}
          onToggleSessions={() => undefined}
          onToggleTerminalMode={() => undefined}
        />
      </MobileDrawerContext>
    </QueryClientProvider>,
  );
  const meta = screen.getByTestId("conversation-header-meta");
  const header = meta.closest("header");
  if (header === null) throw new Error("conversation header is missing");
  const subtitleRow = meta.parentElement ?? meta;
  return {
    header,
    meta,
    visibleRow: visibleText(subtitleRow),
    accessible: collectAccessibleTexts(header),
    titles: collectTitleTexts(header),
  };
}

afterEach(cleanup);

describe("#1611 对话页头第二行：本机不写电脑名、远端写电脑名、保留角色和模型简称", () => {
  it.each(["zh-CN", "en"] as const)("%s：本机（m1）不写电脑名，保留角色与 Opus 5.6", (locale) => {
    const view = renderHeader(locale, makeAgent({ machineCode: "m1", machineLabel: LOCAL_MACHINE }), makeTelemetry());
    expect(view.visibleRow, `本机页头第二行：${view.visibleRow}`).not.toContain(LOCAL_MACHINE);
    expect(view.visibleRow).toContain(t(locale, "board.team_role_worker"));
    expect(view.visibleRow).toContain("Opus 5.6");
    expect(view.visibleRow).toContain(t(locale, "board.status_working"));
  });

  it.each(["zh-CN", "en"] as const)("%s：别的电脑（m2）照常写登记名", (locale) => {
    const view = renderHeader(locale, makeAgent({ id: "m2:t1", terminalId: "m2:t1", machineCode: "m2", machineLabel: REMOTE_MACHINE }), makeTelemetry());
    expect(view.visibleRow, `远端页头第二行：${view.visibleRow}`).toContain(REMOTE_MACHINE);
    expect(view.visibleRow).toContain(t(locale, "board.team_role_worker"));
    expect(view.visibleRow).toContain("Opus 5.6");
  });
});

describe("#1611 对话页头第二行：等手下、停住、额度已满顶替状态词，且读屏与悬停完整", () => {
  it.each(["zh-CN", "en"] as const)("%s：等手下（2 个）顶替状态词、不列手下名字，读屏与悬停保留完整名字", (locale) => {
    const shortText = t(locale, "board.waiting_children", { count: 2 });
    const fullNamed = t(locale, "board.waiting_children_named", {
      count: 2,
      names: [CHILD_A, CHILD_B].join(t(locale, "board.waiting_children_sep")),
    });
    const statusWord = t(locale, "board.status_working");
    const agent = makeAgent({
      status: "working",
      waitingOn: { kind: "children", count: 2, names: [CHILD_A, CHILD_B], since: new Date(NOW_MS - 12 * MIN).toISOString() },
    });
    const view = renderHeader(locale, agent, makeTelemetry());

    expect(view.visibleRow, `可见字：${view.visibleRow}`).toContain(shortText);
    expect(view.visibleRow, `不并排写状态词：${view.visibleRow}`).not.toContain(statusWord);
    expect(view.visibleRow, `不把手下名字放进可见字：${view.visibleRow}`).not.toContain(CHILD_A);
    expect(view.visibleRow, `不把手下名字放进可见字：${view.visibleRow}`).not.toContain(CHILD_B);
    expect(countOccurrences(view.visibleRow, shortText), "等手下（2 个）只写一处").toBe(1);

    expect(
      view.accessible.some((s) => s.includes(fullNamed)),
      `读屏（aria-label / .sr-only）应包含完整手下名「${fullNamed}」，实测：${JSON.stringify(view.accessible)}`,
    ).toBe(true);
    expect(
      view.titles.some((s) => s.includes(fullNamed)),
      `悬停（title）应包含完整手下名「${fullNamed}」，实测：${JSON.stringify(view.titles)}`,
    ).toBe(true);
  });

  it.each(["zh-CN", "en"] as const)("%s：停住 1 小时 57 分钟顶替状态词且只写一处，读屏与悬停完整", (locale) => {
    const stalledDuration = locale === "zh-CN" ? "1 小时 57 分钟" : "1h 57m";
    const stalledText = t(locale, "board.anomaly_stalled", { duration: stalledDuration });
    const statusWord = t(locale, "board.status_working");
    const stalledSince = new Date(NOW_MS - (60 + 57) * MIN).toISOString();
    const agent = makeAgent({
      status: "working",
      lastActivityAt: stalledSince,
      anomaly: { kind: "stalled", since: stalledSince },
    });
    const view = renderHeader(locale, agent, makeTelemetry());

    expect(view.visibleRow, `可见字：${view.visibleRow}`).toContain(stalledText);
    expect(view.visibleRow, `不并排写状态词：${view.visibleRow}`).not.toContain(statusWord);
    expect(countOccurrences(view.visibleRow, stalledText), "停住时长只写一处").toBe(1);

    expect(
      view.accessible.some((s) => s.includes(stalledText)),
      `读屏应包含「${stalledText}」，实测：${JSON.stringify(view.accessible)}`,
    ).toBe(true);
    expect(
      view.titles.some((s) => s.includes(stalledText)),
      `悬停应包含「${stalledText}」，实测：${JSON.stringify(view.titles)}`,
    ).toBe(true);
  });

  it.each(["zh-CN", "en"] as const)("%s：额度已满顶替「出错」状态词且只写一处，读屏与悬停完整", (locale) => {
    const quotaText = t(locale, "board.anomaly_quota_exhausted");
    const errorWord = t(locale, "board.status_error");
    const agent = makeAgent({
      status: "error",
      anomaly: { kind: "quota_exhausted", since: new Date(NOW_MS - 5 * MIN).toISOString() },
    });
    const view = renderHeader(locale, agent, makeTelemetry());

    expect(view.visibleRow, `可见字：${view.visibleRow}`).toContain(quotaText);
    expect(view.visibleRow, `不并排写出错：${view.visibleRow}`).not.toContain(errorWord);
    expect(countOccurrences(view.visibleRow, quotaText), "额度已满只写一处").toBe(1);

    expect(
      view.accessible.some((s) => s.includes(quotaText)),
      `读屏应包含「${quotaText}」，实测：${JSON.stringify(view.accessible)}`,
    ).toBe(true);
    expect(
      view.titles.some((s) => s.includes(quotaText)),
      `悬停应包含「${quotaText}」，实测：${JSON.stringify(view.titles)}`,
    ).toBe(true);
  });
});

describe("#1611 打回：顶替状态词不能把「出错」从读屏和悬停里弄丢", () => {
  it.each(["zh-CN", "en"] as const)("%s：出错的负责人手下还在跑，可见字写等手下，读屏与悬停仍说得出出错", (locale) => {
    const errorWord = t(locale, "board.status_error");
    const view = renderHeader(locale, makeAgent({
      status: "error",
      waitingOn: { kind: "children", count: 1, names: [CHILD_A], since: new Date(NOW_MS - 12 * MIN).toISOString() },
    }), makeTelemetry());

    expect(view.visibleRow).toContain(t(locale, "board.waiting_children", { count: 1 }));
    expect(view.accessible.some((s) => s.includes(errorWord)), `读屏：${JSON.stringify(view.accessible)}`).toBe(true);
    expect(view.titles.some((s) => s.includes(errorWord)), `悬停：${JSON.stringify(view.titles)}`).toBe(true);
  });
});
