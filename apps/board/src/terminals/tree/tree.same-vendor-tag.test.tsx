// @vitest-environment happy-dom
import {
  AgentSummarySchema,
  PlainTerminalSummarySchema,
  type AgentSummary,
  type PlainTerminalSummary,
} from "@orca-board/contract";
import { t, type Locale } from "@orca-board/i18n";
import { cleanup, render, screen } from "@testing-library/react";
import { createElement } from "react";
import { afterEach, describe, expect, it } from "vitest";
import { AgentRow } from "../../agents/tree/AgentRow.tsx";
import { PROJECT_A } from "../../testing/agents-tree/team-tree-test-fixture.ts";
import { setViewport } from "../../testing/board-alerts/board-alerts-render-test-fixture.tsx";
import { PlainTerminalRow } from "./PlainTerminalsSection.tsx";
import { TerminalLabelTags } from "./TerminalTreeParts.tsx";

const NOW_MS = Date.parse("2026-12-21T12:00:00.000Z");
const DESKTOP_WIDTH = 1280;
const PHONE_WIDTH = 390;
const LOCALES: readonly Locale[] = ["zh-CN", "en"];

const SAME_VENDOR_TEXT: Readonly<Record<Locale, RegExp>> = {
  "zh-CN": /^同家审查$/u,
  en: /^same[- ]vendor review$/iu,
};

const SAME_VENDOR_MENTION: Readonly<Record<Locale, RegExp>> = {
  "zh-CN": /同家审查/u,
  en: /same[- ]vendor review/iu,
};

afterEach(() => {
  cleanup();
  globalThis.localStorage.clear();
});

function buildAgent(sameVendorReview: boolean | undefined, groupLabel: string | null = "wg-alpha"): AgentSummary {
  const base = AgentSummarySchema.parse({
    id: "m1:t9",
    terminalId: "m1:t9",
    machineCode: "m1",
    machineLabel: null,
    projectId: PROJECT_A,
    name: "review-worker-diff-long-handle",
    provider: "agy",
    status: "working",
    waitingKind: null,
    statusSince: new Date(NOW_MS - 120_000).toISOString(),
    lastActivityAt: new Date(NOW_MS - 60_000).toISOString(),
    waitingOn: null,
    anomaly: null,
    activity: "Checking patch",
    turnSeq: 1,
    conversationSeq: 1,
    parentTerminalId: null,
    roleLabel: "reviewer",
    groupLabel,
  });
  return sameVendorReview === undefined ? base : Object.assign(base, { sameVendorReview });
}

function buildPlainTerminal(
  sameVendorReview: boolean | undefined,
  groupLabel: string | null = "wg-alpha",
): PlainTerminalSummary {
  const base = PlainTerminalSummarySchema.parse({
    id: "m1:t10",
    machineCode: "m1",
    machineLabel: null,
    projectId: PROJECT_A,
    name: "review-shell-long-handle",
    parentTerminalId: null,
    roleLabel: "reviewer",
    groupLabel,
    title: "bash",
    command: "bash",
    startedAt: new Date(NOW_MS - 120_000).toISOString(),
  });
  return sameVendorReview === undefined ? base : Object.assign(base, { sameVendorReview });
}

function renderAgentTreeItem(width: number, locale: Locale, agent: AgentSummary, isSidebar = true): HTMLElement {
  setViewport(width, 844);
  render(
    <ul role="tree">
      <AgentRow
        locale={locale}
        agent={agent}
        isSidebar={isSidebar}
        suppressGroupLabel={isSidebar}
        referenceNowMs={NOW_MS}
        isSelected={false}
        tabIndex={0}
        onSelectAgent={() => undefined}
        onMarkReadAgent={() => undefined}
      />
    </ul>,
  );
  return screen.getByRole("treeitem");
}

function renderPlainTreeItem(width: number, locale: Locale, terminal: PlainTerminalSummary, isSidebar = true): HTMLElement {
  setViewport(width, 844);
  render(
    <ul role="tree">
      <PlainTerminalRow
        locale={locale}
        terminal={terminal}
        isSidebar={isSidebar}
        suppressGroupLabel={isSidebar}
        selected={false}
        tabIndex={0}
        onSelect={() => undefined}
      />
    </ul>,
  );
  return screen.getByRole("treeitem");
}

function findSameVendorTags(root: ParentNode, locale: Locale): readonly HTMLElement[] {
  const pattern = SAME_VENDOR_TEXT[locale];
  return Array.from(root.querySelectorAll("*")).filter(
    (el): el is HTMLElement =>
      el instanceof HTMLElement &&
      el.children.length === 0 &&
      pattern.test(el.textContent.trim()),
  );
}

function rowAccessibleBundle(row: HTMLElement): string {
  const describedBy = (row.getAttribute("aria-describedby") ?? "")
    .split(/\s+/u)
    .filter((id) => id.length > 0)
    .map((id) => document.getElementById(id)?.textContent ?? "");
  const ariaLabels = [row, ...Array.from(row.querySelectorAll("[aria-label]"))].map(
    (el) => el.getAttribute("aria-label") ?? "",
  );
  const titles = [row, ...Array.from(row.querySelectorAll("[title]"))].map((el) => el.getAttribute("title") ?? "");
  return [...ariaLabels, ...titles, ...describedBy].join("\n");
}

interface RowMatrixCase {
  readonly locale: Locale;
  readonly width: number;
  readonly kind: "agent" | "plain";
  readonly flag: boolean | undefined;
}

const ROW_MATRIX: readonly RowMatrixCase[] = LOCALES.flatMap((locale) =>
  [DESKTOP_WIDTH, PHONE_WIDTH].flatMap((width) =>
    (["agent", "plain"] as const).flatMap((kind) =>
      [true, false, undefined].map((flag) => ({ locale, width, kind, flag })),
    ),
  ),
);

describe("不变量：任何语言、电脑与手机宽度、AI 与普通终端行，当且仅当 sameVendorReview 为 true 时画出同家审查小标并写入读屏与悬停说明", () => {
  it.each(ROW_MATRIX)(
    "locale=$locale width=$width kind=$kind sameVendorReview=$flag",
    ({ locale, width, kind, flag }) => {
      const row =
        kind === "agent"
          ? renderAgentTreeItem(width, locale, buildAgent(flag))
          : renderPlainTreeItem(width, locale, buildPlainTerminal(flag));
      const tags = findSameVendorTags(row, locale);
      const expectedCount = flag === true ? 1 : 0;
      expect(tags.length, row.outerHTML).toBe(expectedCount);
      expect(SAME_VENDOR_MENTION[locale].test(rowAccessibleBundle(row)), rowAccessibleBundle(row)).toBe(flag === true);
    },
  );
});

describe("小标样式、悬停说明、读屏文字与组名标互不混淆", () => {
  it("前端收到带 sameVendorReview 的快照摘要时，契约解析不丢掉该布尔标记", () => {
    const parsedAgent = AgentSummarySchema.parse(Object.assign(buildAgent(undefined), { sameVendorReview: true }));
    const parsedPlain = PlainTerminalSummarySchema.parse(
      Object.assign(buildPlainTerminal(undefined), { sameVendorReview: true }),
    );
    expect(Reflect.get(parsedAgent, "sameVendorReview")).toBe(true);
    expect(Reflect.get(parsedPlain, "sameVendorReview")).toBe(true);
  });

  it.each(LOCALES)(
    "TerminalLabelTags（%s）：带同家审查标记时渲染与组名标同款的 terminal-label-tag terminal-label-tag--group，不加角色色或虚线离线类，且带 title 与 aria-label",
    (locale) => {
      const propsWithMark = Object.assign(
        { locale, roleLabel: null, groupLabel: null },
        { sameVendorReview: true },
      );
      const { container } = render(createElement(TerminalLabelTags, propsWithMark));
      const tags = findSameVendorTags(container, locale);
      expect(tags).toHaveLength(1);
      const tag = tags[0];
      if (tag === undefined) throw new Error("missing same-vendor tag");
      expect(tag.classList.contains("terminal-label-tag")).toBe(true);
      expect(tag.classList.contains("terminal-label-tag--group")).toBe(true);
      expect(tag.classList.contains("terminal-label-tag--role")).toBe(false);
      expect(tag.classList.contains("machine-tag--offline")).toBe(false);
      expect(tag.className.includes("dashed")).toBe(false);
      expect(SAME_VENDOR_MENTION[locale].test(tag.getAttribute("title") ?? "")).toBe(true);
      expect(SAME_VENDOR_MENTION[locale].test(tag.getAttribute("aria-label") ?? "")).toBe(true);
    },
  );

  it.each(LOCALES)(
    "左栏桌面行（%s）：组名标照旧隐藏时，同家审查小标仍然显示，且角色标、悬停提示与打开按钮读屏文字都在",
    (locale) => {
      const row = renderAgentTreeItem(DESKTOP_WIDTH, locale, buildAgent(true, "wg-hidden-group"), true);
      const tags = findSameVendorTags(row, locale);
      expect(tags).toHaveLength(1);
      const tag = tags[0];
      if (tag === undefined) throw new Error("missing desktop same-vendor tag");
      expect(tag.classList.contains("terminal-label-tag")).toBe(true);
      expect(tag.classList.contains("terminal-label-tag--group")).toBe(true);
      expect(row.textContent.includes("wg-hidden-group")).toBe(false);
      expect(row.textContent.includes(t(locale, "board.team_role_reviewer"))).toBe(true);

      const openButton = row.querySelector("button.agent-row");
      expect(openButton !== null).toBe(true);
      expect(SAME_VENDOR_MENTION[locale].test(openButton?.getAttribute("title") ?? "")).toBe(true);
      expect(SAME_VENDOR_MENTION[locale].test(openButton?.getAttribute("aria-label") ?? "")).toBe(true);
    },
  );

  it.each(LOCALES)(
    "手机宽度（%s，390px < 768px）：带标记的 AI 行照样渲染同家审查小标并带悬停与读屏文字，组名标仍不出现",
    (locale) => {
      const row = renderAgentTreeItem(PHONE_WIDTH, locale, buildAgent(true, "wg-phone-group"), true);
      const tags = findSameVendorTags(row, locale);
      expect(tags).toHaveLength(1);
      const tag = tags[0];
      if (tag === undefined) throw new Error("missing phone same-vendor tag");
      expect(tag.classList.contains("terminal-label-tag")).toBe(true);
      expect(tag.classList.contains("terminal-label-tag--group")).toBe(true);
      expect(SAME_VENDOR_MENTION[locale].test(tag.getAttribute("title") ?? "")).toBe(true);
      expect(row.textContent.includes("wg-phone-group")).toBe(false);
      expect(SAME_VENDOR_MENTION[locale].test(rowAccessibleBundle(row))).toBe(true);
    },
  );
});
