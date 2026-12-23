import type { SlashCommand } from "@orca-board/contract";
import { expect, it } from "vitest";
import {
  buildSlashOptionIds,
  extractSlashQuery,
  filterSlashCommands,
  formatSelectedSlashCommand,
  indexSlashCommands,
} from "./slash-command-match.ts";

const cmd = (
  name: string,
  description: string,
  aliases: readonly string[] = [],
  builtin = false,
): SlashCommand => ({
  name,
  description,
  argumentHint: null,
  aliases: [...aliases],
  builtin,
});

it("extractSlashQuery only triggers when text starts with / and has no whitespace", () => {
  expect(extractSlashQuery("/")).toBe("");
  expect(extractSlashQuery("/gri")).toBe("gri");
  expect(extractSlashQuery("/superpowers:brain")).toBe("superpowers:brain");
  expect(extractSlashQuery("")).toBeNull();
  expect(extractSlashQuery("hello /gri")).toBeNull();
  expect(extractSlashQuery(" /gri")).toBeNull();
  expect(extractSlashQuery("/gri ")).toBeNull();
  expect(extractSlashQuery("/gri arg")).toBeNull();
  expect(extractSlashQuery("/gri\narg")).toBeNull();
});

it("ranks exact match first, then prefix, token prefix (: - _), aliases, and description words last", () => {
  const list = [
    cmd("audit", "Reviewer checklist before merging"),
    cmd("superpowers:brainstorming", "Explore an idea before building it"),
    cmd("review-pr", "Open a pull request page"),
    cmd("code-review", "Look over changes since a fixed point"),
    cmd("fix_review", "Address review comments"),
    cmd("compact", "Clear history", ["rev", "shrink"], true),
    cmd("grilling", "Grill the user about a plan"),
    cmd("review", "Walk through a pull request with notes"),
  ];
  const indexed = indexSlashCommands(list);

  expect(filterSlashCommands(indexed, "").map((c) => c.name)).toEqual(
    list.map((c) => c.name),
  );
  expect(filterSlashCommands(indexed, "review").map((c) => c.name)).toEqual([
    "review",
    "review-pr",
    "code-review",
    "fix_review",
    "audit",
  ]);
  expect(filterSlashCommands(indexed, "REV").map((c) => c.name)).toEqual([
    "compact",
    "review-pr",
    "review",
    "code-review",
    "fix_review",
    "audit",
  ]);
  expect(filterSlashCommands(indexed, "brain").map((c) => c.name)).toEqual([
    "superpowers:brainstorming",
  ]);
  expect(filterSlashCommands(indexed, "GRI").map((c) => c.name)).toEqual([
    "grilling",
  ]);
  expect(filterSlashCommands(indexed, "zzzq")).toEqual([]);
});

it("formats picked slash command with leading slash and single trailing space", () => {
  expect(formatSelectedSlashCommand("grilling")).toBe("/grilling ");
  expect(formatSelectedSlashCommand("superpowers:brainstorming")).toBe(
    "/superpowers:brainstorming ",
  );
});

it("filters 500 commands quickly without lag", () => {
  const many: SlashCommand[] = [];
  for (let i = 0; i < 500; i += 1) {
    const n = String(i + 1).padStart(3, "0");
    many.push(cmd(`plugin:skill-${n}`, `Run fixture workflow number ${n}`));
  }
  const indexed = indexSlashCommands(many);
  const started = performance.now();
  let lastCount = 0;
  for (const q of ["", "s", "sk", "ski", "skill", "skill-4", "skill-42", "workflow"]) {
    lastCount = filterSlashCommands(indexed, q).length;
  }
  const elapsedMs = performance.now() - started;
  expect(lastCount).toBe(500);
  expect(elapsedMs).toBeLessThan(100);
});

it("builds stable, unique, valid HTML option ids from command names", () => {
  const ids = buildSlashOptionIds("lb", [
    cmd("grilling", "Grill"),
    cmd("superpowers:brainstorming", "Explore"),
    cmd("grilling", "Duplicate"),
  ]);
  expect(ids).toEqual([
    "lb-cmd-grilling",
    "lb-cmd-superpowers_x3a_brainstorming",
    "lb-cmd-grilling-1",
  ]);
  expect(new Set(ids).size).toBe(ids.length);
  for (const id of ids) {
    expect(id).toMatch(/^[A-Za-z0-9_-]+$/u);
  }
});

it("prunes 40-segment repeated-token commands without exponential backtracking", () => {
  const repeatedName = Array.from({ length: 40 }, () => "a").join("-");
  const indexed = indexSlashCommands([cmd(repeatedName, " pathological repeated segments ")]);
  const started = performance.now();
  const mismatch = filterSlashCommands(indexed, `${"a".repeat(20)}b`);
  const tooLong = filterSlashCommands(indexed, "a".repeat(41));
  const matched = filterSlashCommands(indexed, "a".repeat(20));
  const elapsedMs = performance.now() - started;

  expect(mismatch).toEqual([]);
  expect(tooLong).toEqual([]);
  expect(matched.map((c) => c.name)).toEqual([repeatedName]);
  expect(elapsedMs).toBeLessThan(50);
});
