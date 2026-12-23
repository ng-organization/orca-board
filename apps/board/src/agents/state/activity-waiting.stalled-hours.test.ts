// #1426 停住满一小时，页面要写得出「1 小时」以上，不停在 59 分钟。
import { AgentSummarySchema } from "@orca-board/contract";
import { expect, it } from "vitest";
import { formatRelativeActivity } from "../../shared/store/duration.ts";
import { formatAnomalyLabel, resolveEffectiveAnomaly } from "./activity-waiting.ts";

const NOW_MS = Date.parse("2026-12-21T12:00:00.000Z");
const MIN = 60_000;

it.each([
  { minutes: 59, zh: "停住 59 分钟", en: "Stalled 59m", ago: "59 分钟前" },
  { minutes: 61, zh: "停住 1 小时 1 分钟", en: "Stalled 1h 1m", ago: "1 小时前" },
  { minutes: 125, zh: "停住 2 小时 5 分钟", en: "Stalled 2h 5m", ago: "2 小时前" },
])("停住 $minutes 分钟：后台标没标停住，写出来都一样", ({ minutes, zh, en, ago }) => {
  const since = new Date(NOW_MS - minutes * MIN).toISOString();
  const agent = AgentSummarySchema.parse({
    id: "m1:t1", terminalId: "m1:t1", machineCode: "m1", machineLabel: null, projectId: "repo:1111111111111111",
    name: "agent-a", parentTerminalId: null, roleLabel: null, groupLabel: null, provider: "claude_code",
    status: "working", waitingKind: null, statusSince: new Date(NOW_MS - 180 * MIN).toISOString(),
    lastActivityAt: since, waitingOn: null, anomaly: null, activity: null, turnSeq: 1,
  });
  const stalled = { kind: "stalled", since } as const;
  for (const sent of [agent, { ...agent, anomaly: stalled }]) {
    expect(resolveEffectiveAnomaly(sent, NOW_MS, 20)).toEqual(stalled);
    expect(formatAnomalyLabel("zh-CN", sent, stalled, NOW_MS)).toBe(zh);
    expect(formatAnomalyLabel("en", sent, stalled, NOW_MS)).toBe(en);
  }
  expect(formatRelativeActivity("zh-CN", since, NOW_MS)).toBe(ago);
});
