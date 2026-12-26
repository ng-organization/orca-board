import { expect, it } from "vitest";
import {
  AgentSummarySchema,
  PlainTerminalSummarySchema,
  deriveRemoteProjectId,
} from "../index.ts";

const TS = "2026-12-06T12:00:00Z";
const PROJECT_ID = deriveRemoteProjectId("https://github.com/example-org/demo.git") ?? "";
const NEW_FIELDS = ["parentTerminalId", "roleLabel", "groupLabel"] as const;
const WITH_VALUES = { parentTerminalId: "m1:t1", roleLabel: "reviewer", groupLabel: "team-a" };
const ALL_NULL = { parentTerminalId: null, roleLabel: null, groupLabel: null };

const CASES = [
  {
    name: "AgentSummary",
    passes: (value: unknown): boolean => AgentSummarySchema.safeParse(value).success,
    base: {
      id: "m1:t3",
      terminalId: "m1:t3",
      machineCode: "m1",
      machineLabel: null,
      projectId: PROJECT_ID,
      name: "worker-1",
      provider: "claude_code",
      status: "working",
      waitingKind: null,
      statusSince: TS,
      activity: null,
      turnSeq: 2,
    },
  },
  {
    name: "PlainTerminalSummary",
    passes: (value: unknown): boolean => PlainTerminalSummarySchema.safeParse(value).success,
    base: {
      id: "m1:t2",
      machineCode: "m1",
      machineLabel: null,
      projectId: PROJECT_ID,
      name: "sh-1",
      title: "zsh",
      command: "zsh",
      startedAt: TS,
    },
  },
];

function withoutField(value: Record<string, unknown>, field: string): Record<string, unknown> {
  return Object.fromEntries(Object.entries(value).filter(([key]) => key !== field));
}

it.each(CASES)("#351 5 $name 带齐三个字段（有值或 null）能过校验，少了任何一个都校验不过", ({ passes, base }) => {
  expect(passes({ ...base, ...WITH_VALUES }), "三个字段都有值").toBe(true);
  expect(passes({ ...base, ...ALL_NULL }), "三个字段都为 null").toBe(true);
  expect(passes(base), "三个字段都没有").toBe(false);
  for (const field of NEW_FIELDS) {
    expect(passes(withoutField({ ...base, ...WITH_VALUES }, field)), `少了 ${field}`).toBe(false);
  }
});
