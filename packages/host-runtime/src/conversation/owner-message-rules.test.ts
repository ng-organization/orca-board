import { describe, expect, it } from "vitest";
import {
  extractAgyOwnerMessageFromStep,
  extractClaudeConversationOwnerFromContent,
  extractClaudeOwnerMessageFromRecord,
  extractClaudeOwnerTextFromContent,
  extractClaudeSkillLoadNameFromContent,
  getClaudeRecordContent,
  isAgyOwnerStep,
  isClaudeIgnoredMetaOrSidechain,
  isClaudeOwnerRecord,
  stripAgyUserWrappers,
} from "./owner-message-rules.ts";

describe("Claude Code owner-message rules", () => {
  it("classifies meta, sidechain, compact summary, and user records consistently", () => {
    expect(isClaudeIgnoredMetaOrSidechain({ type: "user", isMeta: true })).toBe(true);
    expect(isClaudeIgnoredMetaOrSidechain({ type: "user", isSidechain: true })).toBe(true);
    expect(isClaudeIgnoredMetaOrSidechain({ type: "user" })).toBe(false);

    expect(isClaudeOwnerRecord({ type: "user" })).toBe(true);
    expect(isClaudeOwnerRecord({ type: "assistant" })).toBe(false);
    expect(isClaudeOwnerRecord({ type: "user", isMeta: true })).toBe(false);
    expect(isClaudeOwnerRecord({ type: "user", isSidechain: true })).toBe(false);
    expect(isClaudeOwnerRecord({ type: "user", isCompactSummary: true })).toBe(false);
  });

  it("extracts owner text from string or array content, dropping wrappers, reminders, and tool results", () => {
    expect(
      extractClaudeOwnerTextFromContent(
        "<command-name>/clear</command-name>\n<command-message>clear</command-message>\n<command-args></command-args>",
      ),
    ).toBeNull();
    expect(
      extractClaudeOwnerTextFromContent("<local-command-stdout>output only</local-command-stdout>"),
    ).toBeNull();
    expect(
      extractClaudeOwnerTextFromContent("<system-reminder>system only</system-reminder>"),
    ).toBeNull();
    expect(
      extractClaudeOwnerTextFromContent("<system-reminder>\nignored\n</system-reminder>\n  keep this text  "),
    ).toBe("keep this text");

    expect(
      extractClaudeOwnerTextFromContent([
        { type: "tool_result", content: "ignored tool output" },
        { type: "image" },
        { type: "text", text: "<command-name>/model</command-name>" },
        { type: "text", text: "<system-reminder>ignored</system-reminder>first line" },
        { type: "text", text: "second line" },
      ]),
    ).toBe("first line\nsecond line");
  });

  it("resolves message.content with fallback to top-level content", () => {
    expect(
      getClaudeRecordContent({ type: "user", message: { content: "from message" }, content: "fallback" }),
    ).toBe("from message");
    expect(getClaudeRecordContent({ type: "user", content: "fallback" })).toBe("fallback");

    expect(
      extractClaudeOwnerMessageFromRecord({ type: "user", content: "  top-level prompt  " }),
    ).toBe("top-level prompt");
    expect(
      extractClaudeOwnerMessageFromRecord({
        type: "user",
        isCompactSummary: true,
        message: { content: "summary ignored" },
      }),
    ).toBeNull();
  });
});

describe("Claude Code queued owner-message rules", () => {
  const queuedAttachment = {
    type: "attachment",
    attachment: {
      type: "queued_command",
      origin: { kind: "human" },
      commandMode: "prompt",
      prompt: "queued attachment text",
    },
  };
  const queuedEnqueue = {
    type: "queue-operation",
    operation: "enqueue",
    content: "queued enqueue text",
  };

  it("extracts valid queued records while keeping isClaudeOwnerRecord user-only", () => {
    expect(isClaudeOwnerRecord(queuedAttachment)).toBe(false);
    expect(isClaudeOwnerRecord(queuedEnqueue)).toBe(false);
    expect(extractClaudeOwnerMessageFromRecord(queuedAttachment)).toBe("queued attachment text");
    expect(extractClaudeOwnerMessageFromRecord(queuedEnqueue)).toBe("queued enqueue text");
    expect(
      extractClaudeOwnerMessageFromRecord({
        ...queuedAttachment,
        attachment: { ...queuedAttachment.attachment, type: " queued_command " },
      }),
    ).toBe("queued attachment text");
    expect(
      extractClaudeOwnerMessageFromRecord({ ...queuedEnqueue, operation: " enqueue " }),
    ).toBe("queued enqueue text");
  });

  it("ignores non-human, task-notification, meta, sidechain, and non-enqueue queued records", () => {
    expect(
      extractClaudeOwnerMessageFromRecord({
        type: "attachment",
        attachment: { type: "queued_command", prompt: "no origin" },
      }),
    ).toBeNull();
    expect(
      extractClaudeOwnerMessageFromRecord({
        type: "attachment",
        attachment: { ...queuedAttachment.attachment, commandMode: "task-notification" },
      }),
    ).toBeNull();
    expect(
      extractClaudeOwnerMessageFromRecord({ ...queuedAttachment, isMeta: true }),
    ).toBeNull();
    expect(
      extractClaudeOwnerMessageFromRecord({ ...queuedEnqueue, operation: "remove" }),
    ).toBeNull();
    expect(
      extractClaudeOwnerMessageFromRecord({ ...queuedEnqueue, isSidechain: true }),
    ).toBeNull();
  });
});

describe("Claude Code slash-command and skill-load rules", () => {
  it("extracts slash commands for conversation display while leak-scan owner text still drops them", () => {
    const grilling = "<command-message>grilling</command-message>\n<command-name>/grilling</command-name>";
    const grillingArgs = `${grilling}\n<command-args>a b</command-args>`;
    const builtinClear = "<command-name>/clear</command-name>\n            <command-message>clear</command-message>\n            <command-args></command-args>";
    const splitArray = [
      { type: "text", text: "<command-name>/grilling</command-name>" },
      { type: "text", text: "<command-args>x y</command-args>" },
    ];

    expect(extractClaudeOwnerTextFromContent(grilling)).toBeNull();
    expect(extractClaudeOwnerTextFromContent(grillingArgs)).toBeNull();
    expect(extractClaudeOwnerTextFromContent(builtinClear)).toBeNull();
    expect(extractClaudeOwnerTextFromContent(splitArray)).toBeNull();

    expect(extractClaudeConversationOwnerFromContent(grilling)).toEqual({ text: "/grilling", isSlashCommand: true });
    expect(extractClaudeConversationOwnerFromContent(grillingArgs)).toEqual({ text: "/grilling a b", isSlashCommand: true });
    expect(extractClaudeConversationOwnerFromContent(builtinClear)).toEqual({ text: "/clear", isSlashCommand: true });
    expect(extractClaudeConversationOwnerFromContent(splitArray)).toEqual({ text: "/grilling x y", isSlashCommand: true });

    expect(extractClaudeConversationOwnerFromContent("<local-command-stderr>err</local-command-stderr>")).toBeNull();
    expect(extractClaudeConversationOwnerFromContent("<command-message>only</command-message>")).toBeNull();
    expect(extractClaudeConversationOwnerFromContent("Please explain <command-name>/clear</command-name>")).toEqual({
      text: "Please explain <command-name>/clear</command-name>",
      isSlashCommand: false,
    });
  });

  it("scans long consecutive command blocks without exponential backtracking", () => {
    for (const count of [24, 60, 200]) {
      const text = `${"<command-name>/x</command-name> ".repeat(count)}trailing`;
      const startedMs = performance.now();
      expect(extractClaudeOwnerTextFromContent(text)).toBe(text);
      expect(extractClaudeConversationOwnerFromContent(text)).toEqual({ text, isSlashCommand: false });
      expect(performance.now() - startedMs).toBeLessThan(100);
    }
    expect(
      extractClaudeOwnerTextFromContent("<LOCAL-COMMAND-STDOUT>a <local-command-stdout>b</local-command-stdout> c</LOCAL-COMMAND-STDOUT>"),
    ).toBeNull();
    expect(
      extractClaudeOwnerTextFromContent("<command-name>/a</command-name>\n<local-command-stdout>ok</local-command-stdout>"),
    ).toBeNull();
    expect(extractClaudeOwnerTextFromContent("<command-name>/a</command-name>")).toBeNull();
    expect(extractClaudeOwnerTextFromContent("  \n\t  ")).toBeNull();
  });

  it("extracts only the skill name from Claude skill-load meta content", () => {
    expect(
      extractClaudeSkillLoadNameFromContent("Base directory for this skill: /home/example/.claude/skills/grilling\n\n# grilling\nbody"),
    ).toBe("grilling");
    expect(
      extractClaudeSkillLoadNameFromContent([{ type: "text", text: "Base directory for this skill: C:\\Users\\dev\\.claude\\skills\\plan-review\\\n\nbody" }]),
    ).toBe("plan-review");
    expect(extractClaudeSkillLoadNameFromContent("Caveat: generated by local command")).toBeNull();
    expect(extractClaudeSkillLoadNameFromContent("Base directory for this skill:   ")).toBeNull();
    expect(extractClaudeSkillLoadNameFromContent("Base directory for this skill: /home/example/..")).toBeNull();
  });
});

describe("agy owner-message rules", () => {
  it("recognizes USER_INPUT steps and strips wrappers", () => {
    expect(isAgyOwnerStep({ type: "USER_INPUT" })).toBe(true);
    expect(isAgyOwnerStep({ type: "PLANNER_RESPONSE" })).toBe(false);
    expect(
      stripAgyUserWrappers("<USER_REQUEST>\n  hello owner  \n</USER_REQUEST>\n<ADDITIONAL_METADATA>meta</ADDITIONAL_METADATA>"),
    ).toBe("hello owner");
    expect(
      stripAgyUserWrappers(
        "<EPHEMERAL_MESSAGE>temp</EPHEMERAL_MESSAGE>\n<USER_SETTINGS_CHANGE>cfg</USER_SETTINGS_CHANGE><SYSTEM_MESSAGE>sys</SYSTEM_MESSAGE>actual prompt",
      ),
    ).toBe("actual prompt");
    expect(stripAgyUserWrappers("<ADDITIONAL_METADATA>meta only</ADDITIONAL_METADATA>")).toBe("");
    expect(extractAgyOwnerMessageFromStep({ type: "USER_INPUT", content: "<USER_REQUEST>ship the fix</USER_REQUEST>" })).toBe("ship the fix");
    expect(extractAgyOwnerMessageFromStep({ type: "USER_INPUT", content: "<ADDITIONAL_METADATA>meta only</ADDITIONAL_METADATA>" })).toBeNull();
    expect(extractAgyOwnerMessageFromStep({ type: "PLANNER_RESPONSE", content: "assistant text" })).toBeNull();
  });

  it("strips truncated unclosed system tags and unclosed USER_REQUEST headers without leaking metadata", () => {
    expect(
      stripAgyUserWrappers(
        "actual prompt\n<ADDITIONAL_METADATA>\n/compact-handoff is a [Slash Command]:\n/home/example/.agents/skills/compact-handoff/SKILL.md\nSKILL_BODY_TRUNCATED",
      ),
    ).toBe("actual prompt");
    expect(
      extractAgyOwnerMessageFromStep({
        type: "USER_INPUT",
        content: "<ADDITIONAL_METADATA>\n/home/example/.agents/skills/x/SKILL.md\nTRUNCATED_NO_CLOSE",
      }),
    ).toBeNull();
    expect(
      stripAgyUserWrappers("<SYSTEM_MESSAGE>sys</SYSTEM_MESSAGE>\n<USER_REQUEST>\n  long owner prompt truncated mid-stream"),
    ).toBe("long owner prompt truncated mid-stream");
    expect(extractAgyOwnerMessageFromStep({ type: "USER_INPUT", content: "<USER_REQUEST>\n   " })).toBeNull();
  });
});
