import { expect, it } from "vitest";
import {
  MAX_TERMINAL_SCREEN_INPUT_BYTES,
  SendTerminalScreenInputSchema,
  SendTerminalScreenOutputSchema,
  segment3Contract,
  validateContractMetadata,
} from "../index.ts";

it("defines terminals.sendScreenInput as an owner-only non-CLI POST procedure with device credential and stream errors", () => {
  const proc = segment3Contract.terminals.sendScreenInput;
  const def = proc["~orpc"];

  expect(def.route.method).toBe("POST");
  expect(def.route.path).toBe("/terminals/{terminalId}/screen/input");
  expect(def.meta).toEqual({
    access: { auth: "bearer", allowedIdentities: ["owner"] },
    cli: { exposeToAiCli: false },
  });
  expect(Object.keys(def.errorMap)).toEqual(
    expect.arrayContaining([
      "BOARD_DEVICE_CREDENTIAL_REQUIRED",
      "TERMINAL_NOT_FOUND",
      "MACHINE_UNREACHABLE",
    ]),
  );
  expect(
    validateContractMetadata(segment3Contract).filter(
      (v) => v.procedure === "terminals.sendScreenInput",
    ),
  ).toEqual([]);
});

it("enforces non-empty input, streamId, terminalId, and UTF-8 byte upper bound on SendTerminalScreenInputSchema", () => {
  expect(
    SendTerminalScreenInputSchema.safeParse({
      terminalId: "m1:t1",
      streamId: "stream-1",
      data: "ls -la\r",
    }).success,
  ).toBe(true);
  expect(
    SendTerminalScreenInputSchema.safeParse({
      terminalId: "m1:t1",
      streamId: "stream-1",
      data: "\x1b[A\x03中文，English。",
    }).success,
  ).toBe(true);

  expect(
    SendTerminalScreenInputSchema.safeParse({
      terminalId: "m1:t1",
      streamId: "stream-1",
      data: "",
    }).success,
  ).toBe(false);
  expect(
    SendTerminalScreenInputSchema.safeParse({
      terminalId: "m1:t1",
      streamId: "",
      data: "a",
    }).success,
  ).toBe(false);
  expect(
    SendTerminalScreenInputSchema.safeParse({
      terminalId: "m1:t1",
      streamId: "stream-1",
      data: "a".repeat(MAX_TERMINAL_SCREEN_INPUT_BYTES + 1),
    }).success,
  ).toBe(false);
  expect(
    SendTerminalScreenInputSchema.safeParse({
      terminalId: "m1:t1",
      streamId: "stream-1",
      data: "中".repeat(Math.floor(MAX_TERMINAL_SCREEN_INPUT_BYTES / 3) + 1),
    }).success,
  ).toBe(false);
  expect(
    SendTerminalScreenInputSchema.safeParse({
      terminalId: "m1:t1",
      streamId: "stream-1",
      data: "a",
      extra: true,
    }).success,
  ).toBe(false);

  expect(SendTerminalScreenOutputSchema.safeParse({ bytes: 0 }).success).toBe(true);
  expect(SendTerminalScreenOutputSchema.safeParse({ bytes: 12 }).success).toBe(true);
  expect(SendTerminalScreenOutputSchema.safeParse({ bytes: -1 }).success).toBe(false);
  expect(SendTerminalScreenOutputSchema.safeParse({ bytes: 1, extra: 1 }).success).toBe(false);
});
