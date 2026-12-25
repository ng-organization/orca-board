// @vitest-environment happy-dom
import {
  AgentSummarySchema,
  ListQuestionsOutputSchema,
  PlainTerminalSummarySchema,
  type AgentSummary,
  type PendingQuestion,
  type PlainTerminalSummary,
} from "@orca-board/contract";
import { t, type Locale } from "@orca-board/i18n";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { MobileDrawerContext } from "../../agents/shell/MobileDrawerContext.tsx";
import { AgentRow } from "../../agents/tree/AgentRow.tsx";
import { PlainTerminalRow } from "../../terminals/tree/PlainTerminalsSection.tsx";
import { listFilesByExtension, readTextFile } from "../../testing/style-checks/board-files-test-fixture.ts";
import { ComposerLockBanner, getComposerLockInfo } from "../composer/ComposerLockBanner.tsx";
import { ConversationHeaderBar } from "./ConversationHeaderBar.tsx";

// #1106 验收（看板端）：
// - AC-2 对话页头（`conversation-header-meta`）一律显示设备名：看板所在设备（m1）显示它的显示名，别的设备显示登记名；
//   设备名很长时状态（圆点 + 状态字）照样在。只查看得到的字，不管设备名排在哪一段、用什么元素。
// - AC-3 左栏照旧：m1 上的 AI 行、普通终端行不挂 `.machine-tag`，也看不到它的设备名；别的设备照旧挂（连不上时带离线样式和提示）。
// - AC-4 等登录锁住条：本机、别的设备都显示可读设备名；machineLabel 缺失（null）时兜底文字里没有 m1/m2 这类内部代号，也不说「本机」。
// - AC-5 静态守卫：apps/board/src 非测试源码里不把 machineCode 交给 t(...) 显示、不拿它给 machineLabel 兜底、不直接渲染到 JSX 里。
// - AC-6 埋错：去掉页头设备名 → AC-2 这几条红；锁住条兜底改回 machineCode → AC-4、AC-5 这几条红。

const LOCAL_NAME = "studio-desk";
const REMOTE_NAME = "worker-box";
const LONG_NAME = `studio-desk-${"long-device-name-".repeat(6)}end`;
const MACHINE_CODE_RE = /\bm[1-9]\d*\b/iu;
const LOCALES: readonly Locale[] = ["zh-CN", "en"];
const NOW_MS = Date.parse("2026-12-21T09:10:00.000Z");

function makeAgent(machineCode: string, machineLabel: string | null, overrides: Partial<AgentSummary> = {}): AgentSummary {
  return AgentSummarySchema.parse({
    id: `${machineCode}:t1`, terminalId: `${machineCode}:t1`, machineCode, machineLabel,
    projectId: "repo:1111111111111111", name: "desk-lead", parentTerminalId: null, roleLabel: null, groupLabel: null,
    provider: "claude_code", status: "working", waitingKind: null, statusSince: "2026-12-21T09:00:00.000Z",
    activity: null, turnSeq: 1, ...overrides,
  });
}

function makeTerminal(machineCode: string, machineLabel: string | null, overrides: Readonly<Record<string, unknown>> = {}): PlainTerminalSummary {
  return PlainTerminalSummarySchema.parse({
    id: `${machineCode}:t9`, machineCode, machineLabel, projectId: "repo:1111111111111111", name: "desk-shell",
    title: "desk-shell", command: "zsh", startedAt: "2026-12-21T09:00:00.000Z", parentTerminalId: null,
    roleLabel: null, groupLabel: null, ...overrides,
  });
}

function makeLoginQuestion(scope: "agent" | "machine", machineCode: string, machineLabel: string | null): PendingQuestion {
  const parsed = ListQuestionsOutputSchema.parse({
    serverTime: "2026-12-21T09:10:00.000Z", totalCount: 1, groups: [],
    questions: [{
      id: `q:login_${scope}_desk`, questionNumber: 1, source: "observed", answerableOnBoard: false, kind: "login",
      agentId: scope === "agent" ? `${machineCode}:t1` : null, agentName: scope === "agent" ? "desk-lead" : null,
      provider: scope === "agent" ? "claude_code" : null, machineCode, machineLabel,
      projectId: "repo:1111111111111111", projectName: "desk-repo", isWorkerRole: false,
      askedAt: "2026-12-21T09:00:00.000Z", login: { scope, reason: null },
    }],
  });
  const first = parsed.questions[0];
  if (first === undefined) throw new Error("missing login question");
  return first;
}

function visibleText(root: Element): string {
  const copy = root.cloneNode(true);
  if (!(copy instanceof Element)) return "";
  for (const node of copy.querySelectorAll('.sr-only, [hidden], [aria-hidden="true"]')) node.remove();
  return copy.textContent.replace(/\s+/gu, " ").trim();
}

interface HeaderView {
  readonly meta: HTMLElement;
  /** Visible text of the whole header (title + meta line). */
  readonly headerText: string;
  readonly metaText: string;
}

function renderHeader(locale: Locale, agent: AgentSummary): HeaderView {
  cleanup();
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <QueryClientProvider client={queryClient}>
      <MobileDrawerContext value={null}>
        <ConversationHeaderBar
          locale={locale} agent={agent} manualTerminalMode={false}
          onToggleSessions={() => undefined} onToggleTerminalMode={() => undefined}
        />
      </MobileDrawerContext>
    </QueryClientProvider>,
  );
  const meta = screen.getByTestId("conversation-header-meta");
  const header = meta.closest("header");
  if (header === null) throw new Error("conversation header is missing");
  return { meta, headerText: visibleText(header), metaText: visibleText(meta) };
}

afterEach(cleanup);

describe("[AC-2] 对话页头只写别的电脑的设备名（#1611 / 决定第 165 条）", () => {
  it.each(LOCALES)("%s：看板所在设备（m1）上的 AI 页头不显示本机显示名，别的设备上的 AI 页头显示那台的登记名，都不露内部代号", (locale) => {
    const local = renderHeader(locale, makeAgent("m1", LOCAL_NAME));
    expect(local.metaText, `本机 AI 页头元信息行不写本机名：${local.metaText}`).not.toContain(LOCAL_NAME);
    expect(local.headerText, `本机 AI 页头不露内部代号：${local.headerText}`).not.toMatch(MACHINE_CODE_RE);
    expect(local.headerText, "页头不用「本机」指代运行 AI 的电脑").not.toContain("本机");
    const remote = renderHeader(locale, makeAgent("m2", REMOTE_NAME));
    expect(remote.metaText, `别的设备 AI 页头元信息行：${remote.metaText}`).toContain(REMOTE_NAME);
    expect(remote.headerText, `别的设备 AI 页头不露内部代号：${remote.headerText}`).not.toMatch(MACHINE_CODE_RE);
  });

  it.each(LOCALES)("%s：别的设备名很长时页头照样显示设备名开头，状态圆点和状态字照样在、和短名时一样", (locale) => {
    const statusOf = (view: HeaderView): string => {
      const group = view.meta.querySelector('[role="group"]');
      return group === null ? "(元信息行里没有状态)" : `${group.getAttribute("aria-label") ?? ""}|${visibleText(group)}|${String(group.querySelector("svg") !== null)}`;
    };
    const short = renderHeader(locale, makeAgent("m2", REMOTE_NAME));
    const shortStatus = statusOf(short);
    const long = renderHeader(locale, makeAgent("m2", LONG_NAME));
    expect(long.metaText, `长设备名页头元信息行：${long.metaText}`).toContain(LONG_NAME.slice(0, 16));
    expect(statusOf(long), "长设备名不挤掉状态（读屏名、状态字、圆点都在）").toBe(shortStatus);
    expect(shortStatus.endsWith("|true"), `状态圆点在：${shortStatus}`).toBe(true);
  });

  it.each(LOCALES)("%s：machineLabel 缺失（null）时页头不拿内部代号顶上", (locale) => {
    const view = renderHeader(locale, makeAgent("m1", null));
    expect(view.headerText, `页头：${view.headerText}`).not.toMatch(MACHINE_CODE_RE);
  });
});

function renderAgentRow(locale: Locale, agent: AgentSummary): HTMLElement {
  cleanup();
  render(
    <ul>
      <AgentRow
        locale={locale} agent={agent} isSidebar referenceNowMs={NOW_MS} isSelected={false}
        onSelectAgent={() => undefined} onMarkReadAgent={() => undefined}
      />
    </ul>,
  );
  return screen.getByTestId(`agent-row-${agent.id}`);
}

function renderTerminalRow(locale: Locale, terminal: PlainTerminalSummary): HTMLElement {
  cleanup();
  render(<ul><PlainTerminalRow locale={locale} terminal={terminal} isSidebar selected={false} onSelect={() => undefined} /></ul>);
  return screen.getByTestId(`plain-terminal-row-${terminal.id}`);
}

describe("[AC-3] 左栏照旧只标别的设备", () => {
  it.each(LOCALES)("%s：m1 上的 AI 行和普通终端行不挂设备标签、看不到本机显示名；别的设备上的照旧挂登记名", (locale) => {
    for (const row of [renderAgentRow(locale, makeAgent("m1", LOCAL_NAME)), renderTerminalRow(locale, makeTerminal("m1", LOCAL_NAME))]) {
      expect(row.querySelectorAll(".machine-tag").length, `m1 行不挂 .machine-tag：${row.outerHTML.slice(0, 400)}`).toBe(0);
      expect(visibleText(row), "m1 行看不到本机显示名").not.toContain(LOCAL_NAME);
    }
    for (const row of [renderAgentRow(locale, makeAgent("m2", REMOTE_NAME)), renderTerminalRow(locale, makeTerminal("m2", REMOTE_NAME))]) {
      const tags = [...row.querySelectorAll(".machine-tag")].map((el) => visibleText(el));
      expect(tags, "别的设备的行照旧挂 .machine-tag 显示登记名").toEqual([REMOTE_NAME]);
    }
  });

  it.each(LOCALES)("%s：别的设备连不上时，AI 行和普通终端行的设备标签保留离线样式和连不上提示", (locale) => {
    const offline = [
      renderAgentRow(locale, makeAgent("m2", REMOTE_NAME, { machineReachable: false })),
      renderTerminalRow(locale, makeTerminal("m2", REMOTE_NAME, { machineReachable: false })),
    ];
    for (const row of offline) {
      expect(row.querySelectorAll(".machine-tag.machine-tag--offline").length, "离线样式").toBe(1);
      expect(visibleText(row), "连不上提示").toContain(t(locale, "board.machine_unreachable"));
    }
  });
});

function lockText(locale: Locale, agent: AgentSummary, question: PendingQuestion | null): string {
  cleanup();
  const info = getComposerLockInfo(locale, agent, false, false, question);
  if (info === null) throw new Error("expected a lock banner");
  render(<ComposerLockBanner locale={locale} lockInfo={info} onBackToCurrentSession={() => undefined} onOpenTerminalFallback={() => undefined} />);
  return visibleText(screen.getByTestId("composer-lock-banner"));
}

const LOGIN_WAITING: Partial<AgentSummary> = { status: "waiting", waitingKind: "login" };
const LOCAL_WORDS_EN = /\b(?:this|local) (?:computer|machine|device)\b/iu;

describe("[AC-4] 等登录锁住条统一用显示名", () => {
  it.each(LOCALES)("%s：本机和别的设备都显示可读设备名", (locale) => {
    const local = makeAgent("m1", LOCAL_NAME, LOGIN_WAITING);
    expect(lockText(locale, local, null)).toContain(LOCAL_NAME);
    expect(lockText(locale, local, makeLoginQuestion("agent", "m1", LOCAL_NAME))).toContain(LOCAL_NAME);
    expect(lockText(locale, local, makeLoginQuestion("machine", "m1", LOCAL_NAME))).toContain(LOCAL_NAME);
    const remote = makeAgent("m2", REMOTE_NAME, LOGIN_WAITING);
    expect(lockText(locale, remote, makeLoginQuestion("agent", "m2", REMOTE_NAME))).toContain(REMOTE_NAME);
    expect(lockText(locale, remote, makeLoginQuestion("machine", "m2", REMOTE_NAME))).toContain(REMOTE_NAME);
  });

  it.each(LOCALES)("%s：machineLabel 缺失（null）时兜底文字不出现 m1/m2 这类内部代号，也不说「本机」", (locale) => {
    const cases: readonly [string, AgentSummary, PendingQuestion | null][] = [
      ["本机 AI 等登录、没有登录问题", makeAgent("m1", null, LOGIN_WAITING), null],
      ["本机 AI 级登录问题", makeAgent("m1", null, LOGIN_WAITING), makeLoginQuestion("agent", "m1", null)],
      ["本机整机登录问题", makeAgent("m1", null, LOGIN_WAITING), makeLoginQuestion("machine", "m1", null)],
      ["别的设备 AI 级登录问题", makeAgent("m2", null, LOGIN_WAITING), makeLoginQuestion("agent", "m2", null)],
      ["别的设备整机登录问题", makeAgent("m2", null, LOGIN_WAITING), makeLoginQuestion("machine", "m2", null)],
    ];
    for (const [label, agent, question] of cases) {
      const text = lockText(locale, agent, question);
      expect(text, `${label}：${text}`).not.toMatch(MACHINE_CODE_RE);
      expect(text, `${label} 不用「本机」：${text}`).not.toContain("本机");
      expect(text, `${label} 不用 this/local computer：${text}`).not.toMatch(LOCAL_WORDS_EN);
      expect(text.length, `${label} 仍有提示文字`).toBeGreaterThan(0);
    }
  });
});

interface CodeHit {
  readonly file: string;
  readonly line: number;
  readonly rule: string;
}

const FALLBACK_RE = /(?:\?\?|\|\|)\s*(?:[\w$]+(?:!?\??\.[\w$]+)*!?\??\.)?machineCode\b/gu;
const JSX_CHILD_RE = /(?<![=\w$])\{\s*(?:[\w$]+(?:!?\??\.[\w$]+)*!?\??\.)?machineCode\s*\}/gu;
const T_CALL_RE = /(?<![\w$.])t\(/gu;

function lineAt(src: string, index: number): number {
  return src.slice(0, index).split("\n").length;
}

/** End index (exclusive) of the parenthesised call starting at `open` (the index of "("); strings are skipped. */
function callEnd(src: string, open: number): number {
  let depth = 0;
  for (let i = open; i < src.length; i += 1) {
    const ch = src[i];
    if (ch === '"' || ch === "'" || ch === "`") {
      const close = src.indexOf(ch, i + 1);
      i = close < 0 ? src.length : close;
    } else if (ch === "(") depth += 1;
    else if (ch === ")") {
      depth -= 1;
      if (depth === 0) return i + 1;
    }
  }
  return src.length;
}

function scanMachineCodeDisplay(file: string, src: string): readonly CodeHit[] {
  const hits: CodeHit[] = [];
  for (const m of src.matchAll(FALLBACK_RE)) {
    const before = src.slice(Math.max(0, m.index - 240), m.index);
    const stmt = before.slice(Math.max(before.lastIndexOf(";"), before.lastIndexOf("{"), before.lastIndexOf("=>")) + 1);
    if (stmt.includes("machineLabel")) hits.push({ file, line: lineAt(src, m.index), rule: "machineLabel 用 machineCode 兜底" });
  }
  for (const m of src.matchAll(T_CALL_RE)) {
    const open = m.index + m[0].length - 1;
    if (/\bmachineCode\b/u.test(src.slice(open, callEnd(src, open)))) hits.push({ file, line: lineAt(src, m.index), rule: "machineCode 交给 t(...) 显示" });
  }
  for (const m of src.matchAll(JSX_CHILD_RE)) hits.push({ file, line: lineAt(src, m.index), rule: "machineCode 直接渲染进 JSX" });
  return hits;
}

const BOARD_SRC_URL = new URL("../../", `file://${import.meta.dirname}/`);
const NON_SOURCE_RE = /(?:\.test\.tsx?$|-test-fixture\.tsx?$|(?:^|\/)testing\/)/u;

describe("[AC-5] 静态守卫：界面文字不出现内部设备代号", () => {
  it("守卫自检：挡住 machineCode 兜底、交给 t(...)、直接进 JSX，放过比较、过滤和取代号的写法", () => {
    const bad = [
      'const a = t(locale, "k", { machine: q.machineLabel ?? q.machineCode });',
      "const b = agent.machineLabel || agent.machineCode;",
      'const c = t(locale, "k", { machine: agent.machineCode });',
      "const d = <span>{agent?.machineCode}</span>;",
    ].join("\n");
    expect(scanMachineCodeDisplay("bad.tsx", bad).map((h) => `${String(h.line)}:${h.rule}`)).toEqual([
      "1:machineLabel 用 machineCode 兜底", "2:machineLabel 用 machineCode 兜底",
      "1:machineCode 交给 t(...) 显示", "3:machineCode 交给 t(...) 显示", "4:machineCode 直接渲染进 JSX",
    ]);
    const good = [
      'const isLocal = agent.machineCode === "m1";',
      "const mine = questions.filter((q) => q.machineCode === machineCode);",
      "const code = viewProps.agent?.machineCode ?? extractMachineCode(viewProps.agentId);",
      "const el = <li data-machine={agent.machineCode}>{t(locale, \"board.machine_label\", { label })}</li>;",
    ].join("\n");
    expect(scanMachineCodeDisplay("good.tsx", good)).toEqual([]);
  });

  it("apps/board/src 非测试源码里没有把 machineCode 当界面文字或 machineLabel 兜底的写法", () => {
    const files = [...listFilesByExtension(BOARD_SRC_URL, ".ts"), ...listFilesByExtension(BOARD_SRC_URL, ".tsx")]
      .filter((f) => !NON_SOURCE_RE.test(f.relativePath));
    expect(files.length, "应扫到看板源码").toBeGreaterThan(50);
    const hits = files.flatMap((f) => scanMachineCodeDisplay(f.relativePath, readTextFile(f.url)));
    expect(hits.map((h) => `${h.file}:${String(h.line)} ${h.rule}`)).toEqual([]);
  });
});
