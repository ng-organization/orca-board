import { expect, it } from "vitest";
import { AgentSummarySchema } from "../agents/schemas.ts";
import { validateContractMetadata } from "../api-definition/procedure-validate.ts";
import {
  PinTerminalInputSchema,
  PinTerminalOutputSchema,
  pinTerminalProcedure,
} from "./pin.ts";
import { PlainTerminalSummarySchema } from "./terminals.ts";

const SAMPLE_TS = "2026-12-14T10:20:30.456Z";

it("validates pinTerminalProcedure contract metadata", () => {
  expect(
    validateContractMetadata({
      terminals: { pin: pinTerminalProcedure },
    }),
  ).toEqual([]);
});

it("validates PinTerminalInputSchema and PinTerminalOutputSchema strictly", () => {
  expect(
    PinTerminalInputSchema.safeParse({ terminalId: "m1:t1", pinned: true }).success,
  ).toBe(true);
  expect(
    PinTerminalInputSchema.safeParse({ terminalId: "m1:t2", pinned: false }).success,
  ).toBe(true);
  expect(
    PinTerminalInputSchema.safeParse({ terminalId: "m1:t1", pinned: "true" }).success,
  ).toBe(false);
  expect(
    PinTerminalInputSchema.safeParse({ terminalId: "m1:t1", pinned: true, extra: 1 }).success,
  ).toBe(false);

  expect(
    PinTerminalOutputSchema.safeParse({ terminalId: "m1:t1", pinnedAt: SAMPLE_TS }).success,
  ).toBe(true);
  expect(
    PinTerminalOutputSchema.safeParse({ terminalId: "m1:t1", pinnedAt: null }).success,
  ).toBe(true);
  expect(
    PinTerminalOutputSchema.safeParse({ terminalId: "m1:t1" }).success,
  ).toBe(false);
});

it("accepts optional pinnedAt ISO timestamp on AgentSummary and PlainTerminalSummary and rejects null", () => {
  const baseAgent = {
    id: "m1:t1",
    terminalId: "m1:t1",
    machineCode: "m1",
    machineLabel: null,
    projectId: "other",
    name: "agent-one",
    parentTerminalId: null,
    roleLabel: null,
    groupLabel: null,
    provider: "claude_code",
    status: "idle",
    waitingKind: null,
    statusSince: SAMPLE_TS,
    activity: null,
    turnSeq: 1,
  };
  expect(AgentSummarySchema.safeParse(baseAgent).success).toBe(true);
  expect(AgentSummarySchema.safeParse({ ...baseAgent, pinnedAt: SAMPLE_TS }).success).toBe(true);
  expect(AgentSummarySchema.safeParse({ ...baseAgent, pinnedAt: null }).success).toBe(false);

  const basePlain = {
    id: "m1:t2",
    machineCode: "m1",
    machineLabel: null,
    projectId: "other",
    name: "zsh",
    parentTerminalId: null,
    roleLabel: null,
    groupLabel: null,
    title: "zsh",
    command: "zsh",
    startedAt: SAMPLE_TS,
  };
  expect(PlainTerminalSummarySchema.safeParse(basePlain).success).toBe(true);
  expect(PlainTerminalSummarySchema.safeParse({ ...basePlain, pinnedAt: SAMPLE_TS }).success).toBe(true);
  expect(PlainTerminalSummarySchema.safeParse({ ...basePlain, pinnedAt: null }).success).toBe(false);
});
