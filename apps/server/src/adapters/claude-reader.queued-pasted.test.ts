import { ConversationSessionIdSchema, OutputRefIdSchema } from "@orca-board/contract";
import { expect, it } from "vitest";
import { createClaudeConversationReader } from "./claude-reader.ts";
import type { ParseLineContext } from "./conversation-types.ts";

const SESSION_ID = ConversationSessionIdSchema.parse("sess-cl-qp-1");

function makeCtx(byteOffset = 0): ParseLineContext {
  let seq = 0;
  return {
    sessionId: SESSION_ID,
    byteOffset,
    filePath: "/tmp/fake/session.jsonl",
    fullFilePath: null,
    homeDir: "/home/dev",
    registerOutput() {
      seq += 1;
      return OutputRefIdSchema.parse(`out-${String(seq)}`);
    },
  };
}

it("[AC-1] unwraps <pasted_content> in Claude user string and array records", () => {
  const reader = createClaudeConversationReader();

  const stringLine = JSON.stringify({
    type: "user",
    timestamp: "2026-01-01T00:00:01.000Z",
    message: {
      role: "user",
      content:
        'Before\n<pasted_content id="f0a6">Line 1 <title>Doc</title>\nLine 2</pasted_content id="f0a6">\nAfter',
    },
  });
  const stringEffects = reader.parseLine(stringLine, makeCtx(10));
  expect(stringEffects).toHaveLength(1);
  expect(stringEffects[0]).toMatchObject({
    kind: "append",
    block: {
      kind: "owner_message",
      text: "Before\nLine 1 <title>Doc</title>\nLine 2\nAfter",
    },
  });

  const arrayLine = JSON.stringify({
    type: "user",
    timestamp: "2026-01-01T00:00:02.000Z",
    message: {
      role: "user",
      content: [
        { type: "text", text: '<pasted_content id="a1">Part A\nPart B</pasted_content>' },
        { type: "text", text: '<pasted_content id="a2">Part C</pasted_content id="a2">' },
      ],
    },
  });
  const arrayEffects = reader.parseLine(arrayLine, makeCtx(20));
  expect(arrayEffects).toHaveLength(1);
  expect(arrayEffects[0]).toMatchObject({
    kind: "append",
    block: {
      kind: "owner_message",
      text: "Part A\nPart B\nPart C",
    },
  });
});

function makeQueuedCommandAttachmentLine(params: {
  readonly prompt: string;
  readonly originKind: string;
  readonly commandMode: string;
  readonly isSidechain: boolean;
  readonly timestamp: string;
}): string {
  return JSON.stringify({
    type: "attachment",
    timestamp: params.timestamp,
    isSidechain: params.isSidechain,
    attachment: {
      type: "queued_command",
      prompt: params.prompt,
      origin: { kind: params.originKind },
      commandMode: params.commandMode,
      timestamp: params.timestamp,
    },
  });
}

it("[AC-2] parses human queued_command attachment into owner_message and ignores task-notification/sidechain", () => {
  const reader = createClaudeConversationReader();
  const humanQueuedLine = makeQueuedCommandAttachmentLine({
    prompt: 'Follow-up:\n<pasted_content id="q9">Step 1\nStep 2 <title>Check</title></pasted_content id="q9">',
    originKind: "human",
    commandMode: "prompt",
    isSidechain: false,
    timestamp: "2026-01-01T00:00:05.000Z",
  });
  const expectedText = "Follow-up:\nStep 1\nStep 2 <title>Check</title>";
  const humanEffects = reader.parseLine(humanQueuedLine, makeCtx(100));
  const appendedOwner = humanEffects.find(
    (eff) => eff.kind === "append" && eff.block.kind === "owner_message",
  );
  expect(appendedOwner).toMatchObject({
    kind: "append",
    block: { kind: "owner_message", text: expectedText },
  });
  expect(
    appendedOwner !== undefined &&
      appendedOwner.kind === "append" &&
      typeof appendedOwner.rawOwnerText === "string" &&
      appendedOwner.rawOwnerText.length > 0,
  ).toBe(true);

  const taskNotifLine = makeQueuedCommandAttachmentLine({
    prompt: "<task-notification><task-id>bg-1</task-id><status>completed</status></task-notification>",
    originKind: "task-notification",
    commandMode: "task-notification",
    isSidechain: false,
    timestamp: "2026-01-01T00:00:04.000Z",
  });
  const sidechainQueuedLine = makeQueuedCommandAttachmentLine({
    prompt: "Sidechain prompt",
    originKind: "human",
    commandMode: "prompt",
    isSidechain: true,
    timestamp: "2026-01-01T00:00:05.000Z",
  });
  const taskEffects = reader.parseLine(taskNotifLine, makeCtx(200));
  const sidechainEffects = reader.parseLine(sidechainQueuedLine, makeCtx(300));
  expect(taskEffects.some((eff) => eff.kind === "append" || eff.kind === "unreadable")).toBe(false);
  expect(sidechainEffects.some((eff) => eff.kind === "append" || eff.kind === "unreadable")).toBe(false);
});
