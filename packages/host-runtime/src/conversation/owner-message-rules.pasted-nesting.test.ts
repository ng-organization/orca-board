import { performance } from "node:perf_hooks";
import { expect, it } from "vitest";
import { unwrapOutermostClaudePastedContent } from "./claude-pasted-content.ts";
import {
  extractClaudeConversationOwnerFromContent,
  extractClaudeOwnerTextFromContent,
  extractClaudeQueuedHumanText,
} from "./owner-message-rules.ts";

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

it("handles unclosed <pasted_content followed by long whitespace in linear time without backtracking", () => {
  const unclosedTrailingSpaces = `<pasted_content${" ".repeat(20_000)}`;
  const startMs = performance.now();
  const unwrapped = unwrapOutermostClaudePastedContent(unclosedTrailingSpaces);
  const elapsedMs = performance.now() - startMs;

  expect(unwrapped).toBe(unclosedTrailingSpaces);
  expect(elapsedMs).toBeLessThan(200);

  const unclosedWithTail = `${unclosedTrailingSpaces}tail`;
  expect(extractClaudeOwnerTextFromContent(unclosedWithTail)).toBe(
    unclosedWithTail,
  );
  expect(extractClaudeQueuedHumanText(unclosedWithTail)).toBe(unclosedWithTail);

  expect(
    extractClaudeOwnerTextFromContent(
      '<pasted_content   id="ab"   >Multi-space</pasted_content   id="ab"  >',
    ),
  ).toBe("Multi-space");
  expect(
    extractClaudeOwnerTextFromContent(
      "<pasted_content_extra>Keep custom tag</pasted_content_extra>",
    ),
  ).toBe("<pasted_content_extra>Keep custom tag</pasted_content_extra>");
});

it("preserves prose after an unclosed <pasted_content prefix without crossing subsequent < boundaries", () => {
  const unclosedBeforeValid =
    'Draft <pasted_content missing bracket\n<pasted_content id="ok1">Real paste</pasted_content id="ok1">';
  const expectedBeforeValid = "Draft <pasted_content missing bracket\nReal paste";

  expect(unwrapOutermostClaudePastedContent(unclosedBeforeValid)).toBe(
    expectedBeforeValid,
  );
  expect(extractClaudeOwnerTextFromContent(unclosedBeforeValid)).toBe(
    expectedBeforeValid,
  );
  expect(extractClaudeQueuedHumanText(unclosedBeforeValid)).toBe(
    expectedBeforeValid,
  );

  const unclosedWithHtmlAndValid =
    'Head <pasted_content attr="open <div>note</div> middle <pasted_content id="ok1">Real paste</pasted_content id="ok1">';
  expect(extractClaudeOwnerTextFromContent(unclosedWithHtmlAndValid)).toBe(
    'Head <pasted_content attr="open <div>note</div> middle Real paste',
  );

  const unclosedBeforeHtmlAndStrayClose =
    "Head <pasted_content unclosed <div>note</div> tail </pasted_content>";
  expect(
    extractClaudeOwnerTextFromContent(unclosedBeforeHtmlAndStrayClose),
  ).toBe(unclosedBeforeHtmlAndStrayClose);
});

it("scans repeated unclosed <pasted_content prefixes in linear time without quadratic rescanning", () => {
  const repeatedUnclosed = "<pasted_content ".repeat(5_000);
  const startMs = performance.now();
  const result = unwrapOutermostClaudePastedContent(repeatedUnclosed);
  const elapsedMs = performance.now() - startMs;

  expect(result).toBe(repeatedUnclosed);
  expect(elapsedMs).toBeLessThan(200);
  expect(extractClaudeOwnerTextFromContent(repeatedUnclosed)).toBe(
    repeatedUnclosed.trim(),
  );
  expect(extractClaudeQueuedHumanText(repeatedUnclosed)).toBe(
    repeatedUnclosed.trim(),
  );
});
