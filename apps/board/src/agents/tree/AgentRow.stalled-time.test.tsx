// @vitest-environment happy-dom
import type { AgentSummary } from "@orca-board/contract";
import type { Locale } from "@orca-board/i18n";
import { cleanup } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import {
  SIDEBAR_DESKTOP_WIDTH, SIDEBAR_PHONE_WIDTH, countTextOccurrences, isoMinutesBeforeNow,
  makeSidebarAgentSummary, renderSidebarRowElement, visibleTextOf,
} from "../../testing/agents-tree/agent-row-render-test-fixture.tsx";

function makeAgent(idSuffix: string, overrides: Readonly<Record<string, unknown>>): AgentSummary {
  return makeSidebarAgentSummary(idSuffix, {
    name: "工人：核对构建缓存与依赖树",
    statusSince: isoMinutesBeforeNow(80),
    lastActivityAt: isoMinutesBeforeNow(59),
    activity: "正在比对两轮构建产物哈希与体积变化",
    ...overrides,
  });
}

function renderRowAtWidth(width: number, locale: Locale, agent: AgentSummary): string {
  return visibleTextOf(renderSidebarRowElement({ width, locale, agent }));
}

const VIEWPORT_CASES = [
  { viewName: "电脑左栏 1280px", width: SIDEBAR_DESKTOP_WIDTH },
  { viewName: "手机左栏 390px", width: SIDEBAR_PHONE_WIDTH },
] as const;

const NON_STALLED_CASES = [
  {
    label: "正常干活（7 分钟前）",
    expectedAgo: "7 分钟前",
    agent: makeAgent("t41", { status: "working", lastActivityAt: isoMinutesBeforeNow(7), anomaly: null }),
  },
  {
    label: "等你批准（4 分钟前）",
    expectedAgo: "4 分钟前",
    agent: makeAgent("t42", {
      status: "waiting",
      waitingKind: "approval",
      lastActivityAt: isoMinutesBeforeNow(4),
      waitingOn: { kind: "owner", since: isoMinutesBeforeNow(4) },
      anomaly: null,
    }),
  },
  {
    label: "卡在批准（12 分钟前）",
    expectedAgo: "12 分钟前",
    agent: makeAgent("t43", {
      status: "waiting",
      waitingKind: "approval",
      lastActivityAt: isoMinutesBeforeNow(12),
      waitingOn: { kind: "owner", since: isoMinutesBeforeNow(12) },
      anomaly: { kind: "approval_stuck", since: isoMinutesBeforeNow(12) },
    }),
  },
  {
    label: "已完成待接手（45 分钟前）",
    expectedAgo: "45 分钟前",
    agent: makeAgent("t44", {
      status: "idle",
      lastActivityAt: isoMinutesBeforeNow(45),
      anomaly: { kind: "done_idle", since: isoMinutesBeforeNow(45) },
    }),
  },
  {
    label: "等手下（35 分钟前）",
    expectedAgo: "35 分钟前",
    agent: makeAgent("t45", {
      roleLabel: "lead",
      name: "负责人：协调子任务",
      status: "working",
      lastActivityAt: isoMinutesBeforeNow(35),
      waitingOn: { kind: "children", count: 2, names: ["工人：甲", "工人：乙"], since: isoMinutesBeforeNow(35) },
      anomaly: null,
    }),
  },
  {
    label: "额度已满（9 分钟前）",
    expectedAgo: "9 分钟前",
    agent: makeAgent("t46", {
      status: "error",
      lastActivityAt: isoMinutesBeforeNow(9),
      anomaly: { kind: "quota_exhausted", since: isoMinutesBeforeNow(9) },
    }),
  },
] as const;

afterEach(cleanup);

describe("验收标准第 3 条（连同第 6 条埋错）：停住的那一行在中英文电脑与手机左栏只出现一个时间", () => {
  it.each(VIEWPORT_CASES)(
    "验收标准第 3、6 条（$viewName · 中文）：后台标了停住时只写「停住 59 分钟」，不再重复写「59 分钟前」；后台没标的页面自己不算，照旧写「59 分钟前」",
    ({ width }) => {
      const serverStalled = makeAgent("t31", {
        status: "working",
        lastActivityAt: isoMinutesBeforeNow(59),
        anomaly: { kind: "stalled", since: isoMinutesBeforeNow(59) },
      });
      const unmarked = makeAgent("t32", {
        status: "working",
        lastActivityAt: isoMinutesBeforeNow(59),
        anomaly: null,
      });

      const text = renderRowAtWidth(width, "zh-CN", serverStalled);
      expect(text).toContain("停住 59 分钟");
      expect(text).not.toContain("59 分钟前");
      expect(text).not.toMatch(/\d+\s*(?:分钟|小时|天)前/u);
      expect(countTextOccurrences(text, "59 分钟")).toBe(1);

      const unmarkedText = renderRowAtWidth(width, "zh-CN", unmarked);
      expect(unmarkedText).not.toContain("停住");
      expect(unmarkedText).toContain("59 分钟前");
      expect(countTextOccurrences(unmarkedText, "59 分钟")).toBe(1);
    },
  );

  it.each(VIEWPORT_CASES)(
    "验收标准第 3、6 条（$viewName · 英文）：停住时只写「Stalled 59m」，不重复写「59m ago」",
    ({ width }) => {
      const stalled = makeAgent("t33", {
        status: "working",
        lastActivityAt: isoMinutesBeforeNow(59),
        anomaly: { kind: "stalled", since: isoMinutesBeforeNow(59) },
      });
      const text = renderRowAtWidth(width, "en", stalled);
      expect(text).toContain("Stalled 59m");
      expect(text).not.toContain("59m ago");
      expect(text).not.toMatch(/\b\d+[mhd]\s+ago\b/u);
      expect(countTextOccurrences(text, "59m")).toBe(1);
    },
  );
});

describe("验收标准第 3 条：没停住的各状态在电脑与手机左栏照旧写「几分钟前」", () => {
  it.each(VIEWPORT_CASES)(
    "验收标准第 3 条（$viewName）：没停住的各状态（正常干活、等你、卡在批准、已完成待接手、等手下、额度已满）照旧写「几分钟前」",
    ({ width }) => {
      for (const item of NON_STALLED_CASES) {
        const text = renderRowAtWidth(width, "zh-CN", item.agent);
        expect(text, `${item.label} 应保留「${item.expectedAgo}」`).toContain(item.expectedAgo);
      }
    },
  );
});
