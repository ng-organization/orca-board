// @vitest-environment happy-dom
// #1426 停住满一小时，页面要写得出「1 小时」以上，不停在 59 分钟。
import { expect, it } from "vitest";
import { formatRelativeActivity } from "../../shared/store/duration.ts";
import {
  SIDEBAR_DESKTOP_WIDTH, isoMinutesBeforeNow, makeSidebarAgentSummary, renderSidebarRowElement, visibleTextOf,
} from "../../testing/agents-tree/agent-row-render-test-fixture.tsx";
import { formatAnomalyLabel } from "./activity-waiting.ts";

const NOW_MS = Date.parse(isoMinutesBeforeNow(0));

it.each([
  { minutes: 59, zh: "停住 59 分钟", en: "Stalled 59m", ago: "59 分钟前" },
  { minutes: 61, zh: "停住 1 小时 1 分钟", en: "Stalled 1h 1m", ago: "1 小时前" },
  { minutes: 125, zh: "停住 2 小时 5 分钟", en: "Stalled 2h 5m", ago: "2 小时前" },
])("停住 $minutes 分钟：后台标了停住才写停住，没标的页面自己不算", ({ minutes, zh, en, ago }) => {
  const since = isoMinutesBeforeNow(minutes);
  const agent = makeSidebarAgentSummary("t1", { statusSince: isoMinutesBeforeNow(180), lastActivityAt: since });
  const stalled = { kind: "stalled", since } as const;
  const rowText = (locale: "zh-CN" | "en", sent: typeof agent): string =>
    visibleTextOf(renderSidebarRowElement({ width: SIDEBAR_DESKTOP_WIDTH, locale, agent: sent }));

  expect(formatAnomalyLabel("zh-CN", agent, stalled, NOW_MS)).toBe(zh);
  expect(formatAnomalyLabel("en", agent, stalled, NOW_MS)).toBe(en);
  expect(rowText("zh-CN", { ...agent, anomaly: stalled })).toContain(zh);
  expect(rowText("en", { ...agent, anomaly: stalled })).toContain(en);

  expect(rowText("zh-CN", agent)).not.toContain("停住");
  expect(rowText("zh-CN", agent)).toContain(ago);
  expect(rowText("en", agent)).not.toContain("Stalled");
  expect(formatRelativeActivity("zh-CN", since, NOW_MS)).toBe(ago);
});
