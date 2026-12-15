import { expect, it } from "vitest";
import {
  extractClaudeConversationOwnerFromContent,
  extractClaudeOwnerMessageFromRecord,
  extractClaudeOwnerTextFromContent,
} from "./owner-message-rules.ts";

it("[AC-1] unwraps multiline <pasted_content> with id-bearing and plain closing tags in string content", () => {
  const withIdClose =
    '<pasted_content id="f0a6">First line\nSecond line</pasted_content id="f0a6">';
  const withPlainClose =
    '<pasted_content id="ab12">Alpha row\nBeta row</pasted_content>';
  const withPlainOpenClose =
    "<pasted_content>Solo row 1\nSolo row 2</pasted_content>";

  expect(extractClaudeConversationOwnerFromContent(withIdClose)).toEqual({
    text: "First line\nSecond line",
    isSlashCommand: false,
  });
  expect(extractClaudeOwnerTextFromContent(withIdClose)).toBe("First line\nSecond line");
  expect(
    extractClaudeOwnerMessageFromRecord({
      type: "user",
      message: { role: "user", content: withIdClose },
    }),
  ).toBe("First line\nSecond line");

  expect(extractClaudeConversationOwnerFromContent(withPlainClose)).toEqual({
    text: "Alpha row\nBeta row",
    isSlashCommand: false,
  });
  expect(extractClaudeOwnerTextFromContent(withPlainClose)).toBe("Alpha row\nBeta row");

  expect(extractClaudeConversationOwnerFromContent(withPlainOpenClose)).toEqual({
    text: "Solo row 1\nSolo row 2",
    isSlashCommand: false,
  });
});

it("[AC-1] preserves surrounding text, multiple pasted blocks, and inner angle-bracket tags", () => {
  const multiSegment = [
    "Please inspect both snippets:",
    '<pasted_content id="p1">Line 1 <title>Demo</title>\nLine 2 <span>ok</span></pasted_content id="p1">',
    "And compare with:",
    '<pasted_content id="p2">Block B line 1\nBlock B line 2</pasted_content>',
    "Thanks.",
  ].join("\n");
  const expected = [
    "Please inspect both snippets:",
    "Line 1 <title>Demo</title>\nLine 2 <span>ok</span>",
    "And compare with:",
    "Block B line 1\nBlock B line 2",
    "Thanks.",
  ].join("\n");

  const extracted = extractClaudeConversationOwnerFromContent(multiSegment);
  expect(extracted).toEqual({ text: expected, isSlashCommand: false });
  expect(extracted?.text).not.toContain("<pasted_content");
  expect(extracted?.text).not.toContain("</pasted_content");
  expect(extractClaudeOwnerTextFromContent(multiSegment)).toBe(expected);
});

it("[AC-1] unwraps <pasted_content> inside Claude user content arrays while keeping multiline text", () => {
  const arrayContent = [
    { type: "text", text: "Header note" },
    {
      type: "text",
      text: '<pasted_content id="arr1">Row one\nRow two <title>Spec</title></pasted_content id="arr1">',
    },
    { type: "text", text: '<pasted_content id="arr2">Row three</pasted_content>' },
  ];
  const expected = "Header note\nRow one\nRow two <title>Spec</title>\nRow three";

  expect(extractClaudeConversationOwnerFromContent(arrayContent)).toEqual({
    text: expected,
    isSlashCommand: false,
  });
  expect(extractClaudeOwnerTextFromContent(arrayContent)).toBe(expected);
});
