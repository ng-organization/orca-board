import { describe, expect, it } from "vitest";
import {
  extractClaudeConversationOwnerFromContent,
  extractClaudeOwnerTextFromContent,
  extractClaudeQueuedHumanText,
} from "./owner-message-rules.ts";

describe("Claude <pasted_content> nested and unclosed boundary rules", () => {
  it("strips only the outermost <pasted_content> pair and preserves nested <pasted_content> examples intact", () => {
    const nestedDiffId = [
      "Review snippet:",
      '<pasted_content id="outer1">Outer head',
      '<pasted_content id="inner1">Inner example line</pasted_content id="inner1">',
      "Outer tail</pasted_content id=" + '"outer1">',
      "Done.",
    ].join("\n");
    const expectedDiffId = [
      "Review snippet:",
      "Outer head",
      '<pasted_content id="inner1">Inner example line</pasted_content id="inner1">',
      "Outer tail",
      "Done.",
    ].join("\n");

    expect(extractClaudeConversationOwnerFromContent(nestedDiffId)).toEqual({
      text: expectedDiffId,
      isSlashCommand: false,
    });
    expect(extractClaudeOwnerTextFromContent(nestedDiffId)).toBe(expectedDiffId);
    expect(extractClaudeQueuedHumanText(nestedDiffId)).toBe(expectedDiffId);

    const nestedSameId =
      '<pasted_content id="dup">A <pasted_content id="dup">B</pasted_content id="dup"> C</pasted_content id="dup">';
    expect(extractClaudeOwnerTextFromContent(nestedSameId)).toBe(
      'A <pasted_content id="dup">B</pasted_content id="dup"> C',
    );

    const nestedPlain =
      "<pasted_content>Outer <pasted_content>Inner</pasted_content> End</pasted_content>";
    expect(extractClaudeOwnerTextFromContent(nestedPlain)).toBe(
      "Outer <pasted_content>Inner</pasted_content> End",
    );
  });

  it("preserves inner unbalanced tag prose inside an id-matched outer <pasted_content> block", () => {
    const docWithInlineTags =
      '<pasted_content id="doc9">Fix <pasted_content> regex and stray </pasted_content> handling</pasted_content id="doc9">';
    expect(extractClaudeOwnerTextFromContent(docWithInlineTags)).toBe(
      "Fix <pasted_content> regex and stray </pasted_content> handling",
    );
  });

  it("leaves unclosed or mismatched-id <pasted_content> tags untouched while unwrapping subsequent valid blocks", () => {
    const unclosedOnly = 'Broken <pasted_content id="u1">still literal text';
    expect(extractClaudeOwnerTextFromContent(unclosedOnly)).toBe(unclosedOnly);

    const mismatchedIds = '<pasted_content id="a1">body</pasted_content id="b2">';
    expect(extractClaudeOwnerTextFromContent(mismatchedIds)).toBe(mismatchedIds);

    const unclosedThenValid =
      'Mention <pasted_content> inline and then\n<pasted_content id="ok1">Real paste</pasted_content id="ok1">';
    expect(extractClaudeOwnerTextFromContent(unclosedThenValid)).toBe(
      "Mention <pasted_content> inline and then\nReal paste",
    );
  });
});
