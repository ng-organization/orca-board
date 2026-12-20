// @vitest-environment happy-dom
import {
  AgentSummarySchema,
  ConversationTelemetrySchema,
  type AgentSummary,
  type ConversationTelemetry,
} from "@orca-board/contract";
import { enMessages, t, zhCnMessages, type Locale } from "@orca-board/i18n";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { MobileDrawerContext } from "../../agents/shell/MobileDrawerContext.tsx";
import { readTextFile } from "../../testing/style-checks/board-files-test-fixture.ts";
import { ConversationHeaderBar } from "./ConversationHeaderBar.tsx";

// #981 验收：对话页标题下的元信息行，在名字已以角色名加「：」开头时不再重复写角色（#696 列表行同类）。
// - 名字以当前语言或中文角色名加「：」开头：元信息行看得到的字里没有角色这一段，也不留多出来的「·」；读屏照样读得到角色。
// - 名字不带前缀、或前缀是别的角色：元信息行照常显示角色。
// - docs/ui-copy.md 核心词表收录全部团队角色与旁活角色（board.team_role_*）的中英对照，和两份词典一致。

const SEPARATOR = "·";

function makeAgent(name: string, roleLabel: string | null): AgentSummary {
  return AgentSummarySchema.parse({
    id: "m1:t1", terminalId: "m1:t1", machineCode: "m1", machineLabel: null, projectId: "repo:1111111111111111",
    name, roleLabel, groupLabel: null, parentTerminalId: null, provider: "claude_code", status: "working",
    waitingKind: null, statusSince: "2026-12-20T08:00:00.000Z", activity: null, turnSeq: 1,
  });
}

function makeTelemetry(): ConversationTelemetry {
  return ConversationTelemetrySchema.parse({
    modelId: "claude-opus-5-5", modelShortName: "Opus 5.5", modelFullName: "Claude Opus 5.5", effort: "xhigh",
    contextUsage: { usedTokens: 120_000, maxTokens: 1_000_000, usedPct: 12 },
  });
}

interface HeaderView {
  /** 元信息行看得到的字：读屏专用的 `.sr-only`、`[hidden]` 子元素去掉。 */
  readonly visibleMeta: string;
  /** 读屏读得到的字：元信息行全部文字（aria-hidden 的不算）、页头内 `.sr-only` 文字与 aria-label。 */
  readonly spoken: readonly string[];
}

function textWithout(root: Element, selector: string): string {
  const copy = root.cloneNode(true);
  if (!(copy instanceof Element)) return "";
  for (const node of copy.querySelectorAll(selector)) node.remove();
  return copy.textContent;
}

function renderHeader(locale: Locale, agent: AgentSummary, telemetry: ConversationTelemetry | null = null): HeaderView {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <QueryClientProvider client={queryClient}>
      <MobileDrawerContext value={null}>
        <ConversationHeaderBar
          locale={locale} agent={agent} telemetry={telemetry} manualTerminalMode={false}
          onToggleSessions={() => undefined} onToggleTerminalMode={() => undefined}
        />
      </MobileDrawerContext>
    </QueryClientProvider>,
  );
  const meta = screen.getByTestId("conversation-header-meta");
  const header = meta.closest("header");
  if (header === null) throw new Error("conversation header is missing");
  const ariaLabels = [header, ...header.querySelectorAll("[aria-label]")]
    .map((el) => el.getAttribute("aria-label") ?? "")
    .filter((label) => label.length > 0);
  const srOnlyTexts = [...header.querySelectorAll(".sr-only")].map((el) => el.textContent);
  return {
    visibleMeta: textWithout(meta, ".sr-only, [hidden]").trim(),
    spoken: [textWithout(meta, '[aria-hidden="true"]'), ...srOnlyTexts, ...ariaLabels],
  };
}

function roleWord(locale: Locale, role: "lead" | "worker" | "researcher" | "liaison"): string {
  switch (role) {
    case "lead": return t(locale, "board.team_role_lead");
    case "worker": return t(locale, "board.team_role_worker");
    case "researcher": return t(locale, "board.team_role_researcher");
    case "liaison": return t(locale, "board.team_role_liaison");
  }
}

/** 名字带角色前缀时要核对的几件事；`rest` 是去掉角色和它后面的分隔符后应剩下的元信息行。 */
function roleHiddenFacts(view: HeaderView, role: string) {
  return {
    "元信息行看得到的字": view.visibleMeta,
    "看得到的字里没有角色": !view.visibleMeta.includes(role),
    "不以「·」开头": !view.visibleMeta.startsWith(SEPARATOR),
    "没有连续的「··」": !view.visibleMeta.includes(`${SEPARATOR}${SEPARATOR}`),
    "读屏照样读得到角色": view.spoken.some((text) => text.includes(role)),
  };
}

function roleHiddenExpected(rest: string): ReturnType<typeof roleHiddenFacts> {
  return {
    "元信息行看得到的字": rest,
    "看得到的字里没有角色": true,
    "不以「·」开头": true,
    "没有连续的「··」": true,
    "读屏照样读得到角色": true,
  };
}

afterEach(cleanup);

describe("#981 对话页元信息行：名字已带角色前缀时不再重复写角色", () => {
  it("中文界面，名字「负责人：首页项目卡」配 lead：元信息行只剩「Claude Code·处理中」，读屏仍读得到「负责人」", () => {
    const view = renderHeader("zh-CN", makeAgent("负责人：首页项目卡", "lead"));
    expect(screen.getByRole("heading", { level: 2 }).textContent).toBe("负责人：首页项目卡");
    expect(roleHiddenFacts(view, roleWord("zh-CN", "lead")), JSON.stringify(view.spoken)).toEqual(roleHiddenExpected("Claude Code·处理中"));
  });

  it("中文界面，带模型与思考强度时去掉角色也不留多余分隔符", () => {
    const view = renderHeader("zh-CN", makeAgent("负责人：首页项目卡", "lead"), makeTelemetry());
    expect(roleHiddenFacts(view, roleWord("zh-CN", "lead")), JSON.stringify(view.spoken)).toEqual(roleHiddenExpected("Claude Code·Opus 5.5·超高·处理中"));
  });

  it("英文界面，名字是中文角色前缀「负责人：首页项目卡」配 lead：也能认出并隐藏，读屏仍读得到 Lead", () => {
    const view = renderHeader("en", makeAgent("负责人：首页项目卡", "lead"));
    expect(roleHiddenFacts(view, roleWord("en", "lead")), JSON.stringify(view.spoken)).toEqual(roleHiddenExpected("Claude Code·Processing"));
  });

  it("英文界面，名字是英文角色前缀「Lead：Home cards」配 lead：隐藏角色，读屏仍读得到 Lead", () => {
    const view = renderHeader("en", makeAgent("Lead：Home cards", "lead"));
    expect(roleHiddenFacts(view, roleWord("en", "lead")), JSON.stringify(view.spoken)).toEqual(roleHiddenExpected("Claude Code·Processing"));
  });

  it("旁活角色「调研：竞品看板」配 researcher、带点的工人角色「工人：修复登录」配 worker.simple：中英文界面都能认出并隐藏", () => {
    for (const locale of ["zh-CN", "en"] as const) {
      const rest = locale === "zh-CN" ? "Claude Code·处理中" : "Claude Code·Processing";
      const researcher = renderHeader(locale, makeAgent("调研：竞品看板", "researcher"));
      expect(roleHiddenFacts(researcher, roleWord(locale, "researcher")), `${locale} 调研`).toEqual(roleHiddenExpected(rest));
      cleanup();
      const worker = renderHeader(locale, makeAgent("工人：修复登录", "worker.simple"));
      expect(roleHiddenFacts(worker, roleWord(locale, "worker")), `${locale} 工人`).toEqual(roleHiddenExpected(rest));
      cleanup();
    }
  });

  it("名字不带角色前缀（claude-liaison 配 liaison）：元信息行照常显示角色", () => {
    expect(renderHeader("zh-CN", makeAgent("claude-liaison", "liaison")).visibleMeta).toBe("对接·Claude Code·处理中");
    cleanup();
    expect(renderHeader("en", makeAgent("claude-liaison", "liaison")).visibleMeta).toBe("Liaison·Claude Code·Processing");
  });

  it("名字前缀属于另一个角色（「验收：首页项目卡」配 lead）：元信息行照常显示负责人 / Lead", () => {
    expect(renderHeader("zh-CN", makeAgent("验收：首页项目卡", "lead")).visibleMeta).toBe("负责人·Claude Code·处理中");
    cleanup();
    expect(renderHeader("en", makeAgent("验收：首页项目卡", "lead")).visibleMeta).toBe("Lead·Claude Code·Processing");
  });
});

// ───────── docs/ui-copy.md 核心词表 ─────────
const UI_COPY_URL = new URL("../../../../../docs/ui-copy.md", `file://${import.meta.dirname}/`);
const ROLE_KEY_PREFIX = "board.team_role_";

function roleEntries(dictionary: Readonly<Record<string, unknown>>): ReadonlyMap<string, string> {
  return new Map(Object.entries(dictionary).flatMap(([key, value]) =>
    key.startsWith(ROLE_KEY_PREFIX) && typeof value === "string" ? [[key, value] as const] : []));
}

function coreGlossarySection(doc: string): string {
  const start = /^##\s+核心词表\s*$/mu.exec(doc);
  if (start === null) throw new Error("docs/ui-copy.md 里没有「## 核心词表」");
  const rest = doc.slice(start.index + start[0].length);
  const next = /^##\s/mu.exec(rest);
  return next === null ? rest : rest.slice(0, next.index);
}

const splitCells = (line: string): readonly string[] => line.trim().replace(/^\|/u, "").replace(/\|$/u, "").split("|");
const isSeparatorRow = (line: string): boolean => /^\s*\|(?:\s*:?-{3,}:?\s*\|)+\s*$/u.test(line);

interface GlossaryPair { readonly zh: string; readonly en: string }

/** 核心词表里每一行的「中文」列与「英文」列（列按表头里含「中文」「英文」的那一格找）。 */
function glossaryPairs(section: string): readonly GlossaryPair[] {
  const lines = section.split(/\r?\n/u);
  const pairs: GlossaryPair[] = [];
  let columns: { readonly zh: number; readonly en: number } | null = null;
  lines.forEach((line, index) => {
    if (!line.trim().startsWith("|")) { columns = null; return; }
    const cells = splitCells(line);
    if (isSeparatorRow(lines[index + 1] ?? "")) {
      columns = { zh: cells.findIndex((cell) => cell.includes("中文")), en: cells.findIndex((cell) => cell.includes("英文")) };
      return;
    }
    if (isSeparatorRow(line) || columns === null || columns.zh < 0 || columns.en < 0) return;
    pairs.push({ zh: cells[columns.zh] ?? "", en: cells[columns.en] ?? "" });
  });
  return pairs;
}

const escapeRegExp = (text: string): string => text.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
/** 中文词前后不能紧贴别的汉字（「审查」不算进「独立审查」），英文词前后不能紧贴字母。 */
const zhWord = (word: string): RegExp => new RegExp(`(?<!\\p{Script=Han})${escapeRegExp(word)}(?!\\p{Script=Han})`, "u");
const enWord = (word: string): RegExp => new RegExp(`(?<![A-Za-z])${escapeRegExp(word)}(?![A-Za-z])`, "u");

it("#981 docs/ui-copy.md 核心词表收录全部 9 个团队角色与旁活角色的中英对照，和 packages/i18n 两份词典一致", () => {
  const zhRoles = roleEntries(zhCnMessages);
  const enRoles = roleEntries(enMessages);
  expect([...zhRoles.keys()].sort(), "两份词典的 board.team_role_* 词条一致").toEqual([...enRoles.keys()].sort());
  expect(zhRoles.size, "词典里共有 9 个团队角色与旁活角色").toBe(9);

  const pairs = glossaryPairs(coreGlossarySection(readTextFile(UI_COPY_URL)));
  const missing = [...zhRoles].flatMap(([key, zh]) => {
    const en = enRoles.get(key) ?? "";
    const found = pairs.some((pair) => zhWord(zh).test(pair.zh) && enWord(en).test(pair.en));
    return found ? [] : [`${key}：${zh} / ${en}`];
  });
  expect(missing, "核心词表同一行的中文列与英文列缺这些角色的对照").toEqual([]);
});
