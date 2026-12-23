// @vitest-environment happy-dom
import { AgentSummarySchema, type AgentSummary } from "@orca-board/contract";
import type { Locale } from "@orca-board/i18n";
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { setViewport } from "../../testing/board-alerts/board-alerts-render-test-fixture.tsx";
import { AgentRow } from "./AgentRow.tsx";

const NOW_MS = Date.parse("2026-12-23T12:00:00.000Z");
const MIN_MS = 60_000;
const DESKTOP_WIDTH = 1280;
const PHONE_WIDTH = 390;

const isoAgo = (minutes: number): string => new Date(NOW_MS - minutes * MIN_MS).toISOString();

function makeAgent(idSuffix: string, overrides: Readonly<Record<string, unknown>>): AgentSummary {
  const id = `m1:${idSuffix}`;
  return AgentSummarySchema.parse({
    id,
    terminalId: id,
    machineCode: "m1",
    machineLabel: null,
    projectId: "local:m1:aaaaaaaaaaaaaaaa",
    name: "工人：核对构建缓存与依赖树",
    provider: "claude_code",
    status: "working",
    waitingKind: null,
    statusSince: isoAgo(80),
    lastActivityAt: isoAgo(59),
    waitingOn: null,
    anomaly: null,
    activity: "正在比对两轮构建产物哈希与体积变化",
    turnSeq: 2,
    conversationSeq: 2,
    parentTerminalId: null,
    roleLabel: "worker.simple",
    groupLabel: null,
    ...overrides,
  });
}

function visibleRowText(row: HTMLElement): string {
  const clone = row.cloneNode(true);
  if (!(clone instanceof HTMLElement)) return "";
  for (const hidden of clone.querySelectorAll('.sr-only, [hidden], [aria-hidden="true"]')) {
    hidden.remove();
  }
  return clone.textContent.replace(/\s+/gu, " ").trim();
}

function countOccurrences(haystack: string, needle: string): number {
  if (needle.length === 0) return 0;
  return haystack.split(needle).length - 1;
}

function renderRowAtWidth(width: number, locale: Locale, agent: AgentSummary): string {
  cleanup();
  setViewport(width, 844);
  render(
    <ul role="tree">
      <AgentRow
        locale={locale}
        agent={agent}
        isSidebar
        referenceNowMs={NOW_MS}
        stallMinutes={20}
        isSelected={false}
        tabIndex={0}
        onSelectAgent={() => undefined}
        onMarkReadAgent={() => undefined}
      />
    </ul>,
  );
  return visibleRowText(screen.getByRole("treeitem"));
}

afterEach(cleanup);

describe("验收标准第 3 条（连同第 6 条埋错）：停住的那一行只出现一个时间，没停住的照旧写「几分钟前」", () => {
  it.each([
    { viewName: "电脑左栏 1280px", width: DESKTOP_WIDTH },
    { viewName: "手机左栏 390px", width: PHONE_WIDTH },
  ])(
    "验收标准第 3、6 条（$viewName · 中文）：后台已标停住或看板按门槛算出停住时，只写「停住 59 分钟」，不再重复写「59 分钟前」",
    ({ width }) => {
      const serverStalled = makeAgent("t31", {
        status: "working",
        lastActivityAt: isoAgo(59),
        anomaly: { kind: "stalled", since: isoAgo(59) },
      });
      const clientStalled = makeAgent("t32", {
        status: "working",
        lastActivityAt: isoAgo(59),
        anomaly: null,
      });

      for (const agent of [serverStalled, clientStalled]) {
        const text = renderRowAtWidth(width, "zh-CN", agent);
        expect(text).toContain("停住 59 分钟");
        expect(text).not.toContain("59 分钟前");
        expect(text).not.toMatch(/\d+\s*(?:分钟|小时|天)前/u);
        expect(countOccurrences(text, "59 分钟")).toBe(1);
      }
    },
  );

  it.each([
    { viewName: "电脑左栏 1280px", width: DESKTOP_WIDTH },
    { viewName: "手机左栏 390px", width: PHONE_WIDTH },
  ])(
    "验收标准第 3、6 条（$viewName · 英文）：停住时只写「Stalled 59m」，不重复写「59m ago」",
    ({ width }) => {
      const stalled = makeAgent("t33", {
        status: "working",
        lastActivityAt: isoAgo(59),
        anomaly: { kind: "stalled", since: isoAgo(59) },
      });
      const text = renderRowAtWidth(width, "en", stalled);
      expect(text).toContain("Stalled 59m");
      expect(text).not.toContain("59m ago");
      expect(text).not.toMatch(/\b\d+[mhd]\s+ago\b/u);
      expect(countOccurrences(text, "59m")).toBe(1);
    },
  );

  it.each([
    { viewName: "电脑左栏 1280px", width: DESKTOP_WIDTH },
    { viewName: "手机左栏 390px", width: PHONE_WIDTH },
  ])(
    "验收标准第 3 条（$viewName）：没停住的各状态（正常干活、等你、卡在批准、已完成待接手、等手下、额度已满）照旧写「几分钟前」",
    ({ width }) => {
      const nonStalledCases = [
        {
          label: "正常干活（7 分钟前）",
          expectedAgo: "7 分钟前",
          agent: makeAgent("t41", { status: "working", lastActivityAt: isoAgo(7), anomaly: null }),
        },
        {
          label: "等你批准（4 分钟前）",
          expectedAgo: "4 分钟前",
          agent: makeAgent("t42", {
            status: "waiting",
            waitingKind: "approval",
            lastActivityAt: isoAgo(4),
            waitingOn: { kind: "owner", since: isoAgo(4) },
            anomaly: null,
          }),
        },
        {
          label: "卡在批准（12 分钟前）",
          expectedAgo: "12 分钟前",
          agent: makeAgent("t43", {
            status: "waiting",
            waitingKind: "approval",
            lastActivityAt: isoAgo(12),
            waitingOn: { kind: "owner", since: isoAgo(12) },
            anomaly: { kind: "approval_stuck", since: isoAgo(12) },
          }),
        },
        {
          label: "已完成待接手（45 分钟前）",
          expectedAgo: "45 分钟前",
          agent: makeAgent("t44", {
            status: "idle",
            lastActivityAt: isoAgo(45),
            anomaly: { kind: "done_idle", since: isoAgo(45) },
          }),
        },
        {
          label: "等手下（35 分钟前）",
          expectedAgo: "35 分钟前",
          agent: makeAgent("t45", {
            roleLabel: "lead",
            name: "负责人：协调子任务",
            status: "working",
            lastActivityAt: isoAgo(35),
            waitingOn: { kind: "children", count: 2, names: ["工人：甲", "工人：乙"], since: isoAgo(35) },
            anomaly: null,
          }),
        },
        {
          label: "额度已满（9 分钟前）",
          expectedAgo: "9 分钟前",
          agent: makeAgent("t46", {
            status: "error",
            lastActivityAt: isoAgo(9),
            anomaly: { kind: "quota_exhausted", since: isoAgo(9) },
          }),
        },
      ] as const;

      for (const item of nonStalledCases) {
        const text = renderRowAtWidth(width, "zh-CN", item.agent);
        expect(text, `${item.label} 应保留「${item.expectedAgo}」`).toContain(item.expectedAgo);
      }
    },
  );
});
