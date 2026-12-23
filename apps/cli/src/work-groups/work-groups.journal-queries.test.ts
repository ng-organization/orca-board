// orca journal 的三个查询：项目编号照原文填就行，不用写成 JSON；写错的照样拒绝。
import { contract } from "@orca-board/contract";
import { expect, it } from "vitest";
import { parseGeneratedCommandArgs } from "../api-definition/arg-input.ts";
import { generateCliCommands } from "../api-definition/generator.ts";

const QUERIES = [
  { keyPath: "journal.listByIssue", args: ["--issue", "101"], rest: { issue: 101 } },
  {
    keyPath: "journal.listByTime",
    args: ["--from", "2026-12-01T00:00:00.000Z", "--to", "2026-12-02T00:00:00.000Z"],
    rest: { from: "2026-12-01T00:00:00.000Z", to: "2026-12-02T00:00:00.000Z" },
  },
  { keyPath: "journal.listOpen", args: [], rest: {} },
] as const;

function parse(keyPath: string, args: readonly string[]) {
  const command = generateCliCommands(contract).find((found) => found.keyPath === keyPath);
  if (command === undefined) throw new Error(`没有命令 ${keyPath}`);
  return parseGeneratedCommandArgs(command, args);
}

it.each(QUERIES)("$keyPath：几种项目编号都照原文收，写错的拒绝", ({ keyPath, args, rest }) => {
  for (const projectId of ["repo:0123456789abcdef", "local:m1:0123456789abcdef", "other"]) {
    expect(parse(keyPath, [...args, "--project-id", projectId])).toEqual({ ok: true, help: false, input: { ...rest, projectId } });
  }
  expect(parse(keyPath, [...args, "--project-id", "/srv/repo"])).toMatchObject({ ok: false });
});
