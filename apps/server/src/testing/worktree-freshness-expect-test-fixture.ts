// 「开工前工作目录必须在最新主干上」的验收断言：读后台的拒绝报错，查写没写清楚，并把报错里的命令原样跑一遍。
import { parseJson } from "@orca-board/contract";
import { expect } from "vitest";
import { z } from "zod";
import type { ApiResult } from "../device-pairing-test-fixture.ts";
import { BEHIND, type FreshnessRig, type FreshnessWorld } from "./worktree-freshness-test-fixture.ts";

const RefusalSchema = z.looseObject({
  code: z.string(), message: z.string(),
  data: z.looseObject({ params: z.looseObject({ field: z.string().optional() }) }),
});

interface RefusalText {
  /** 除命令以外的说明文字。 */
  readonly prose: string;
  /** 以 `git ` 开头、单独占一行的命令。 */
  readonly commands: readonly string[];
}

/** 被拦下：4xx、INVALID_INPUT、field 是 worktree，而且没有起终端。 */
function expectBlocked(rig: FreshnessRig, res: ApiResult, label: string): RefusalText {
  const blocked = res.status >= 400 && res.status < 500;
  expect(blocked, `${label}: must be blocked before launch, got HTTP ${String(res.status)}: ${res.text.slice(0, 300)}`).toBe(true);
  const refusal = parseJson(res.text, RefusalSchema);
  expect({ code: refusal.code, field: refusal.data.params.field }, `${label}: ${refusal.message}`).toEqual({ code: "INVALID_INPUT", field: "worktree" });
  expect(rig.h.spawn.runs, `${label}: no terminal may be started`).toEqual([]);
  const lines = refusal.message.split("\n");
  return { prose: lines.filter((line) => !line.startsWith("git ")).join("\n"), commands: lines.filter((line) => line.startsWith("git ")) };
}

export interface BehindExpectation {
  /** 说明里至少点名其中一个目录。 */
  readonly dirs: readonly string[];
  readonly defaultBranch?: string;
}

/** 因落后被拦：写明目录、behind、提交数、默认分支名，给出唯一一条命令；返回说明文字和命令。 */
export function expectBehind(rig: FreshnessRig, res: ApiResult, label: string, expected: BehindExpectation): { readonly prose: string; readonly command: string } {
  const { prose, commands } = expectBlocked(rig, res, label);
  expect(expected.dirs.some((dir) => prose.includes(dir)), `${label}: must name the directory: ${prose}`).toBe(true);
  const rest = expected.dirs.reduce((text, dir) => text.replaceAll(dir, "<dir>"), prose);
  expect(rest).toMatch(/\bbehind\b/iu);
  expect(rest, `${label}: must say how many commits`).toMatch(new RegExp(`\\b${String(BEHIND)}\\b`, "u"));
  expect(rest, `${label}: must name the default branch`).toMatch(new RegExp(`\\b${expected.defaultBranch ?? "main"}\\b`, "u"));
  expect(commands, `${label}: exactly one line must be the command: ${prose}`).toHaveLength(1);
  return { prose, command: commands[0] ?? "" };
}

export const COULD_NOT_VERIFY = /could not verify/iu;

/** 查不到被拦：不说成 behind；返回说明文字，由测试核对写了 could not verify。 */
export function unverifiedProse(rig: FreshnessRig, res: ApiResult, label: string): string {
  const { prose, commands } = expectBlocked(rig, res, label);
  expect([prose, ...commands].join("\n"), `${label}: an unknown state must not be reported as behind`).not.toMatch(/behind/iu);
  return prose;
}

/** 起成功的终端各自的 cwd（没指定时是 undefined）。 */
export function startedCwds(rig: FreshnessRig): readonly (string | undefined)[] {
  return rig.h.spawn.started().map((run) => run.params.cwd);
}

export function runSuggested(world: FreshnessWorld, command: string): void {
  const ran = world.runInShell(command);
  expect(ran.code, `suggested command failed: ${command}\n${ran.output}`).toBe(0);
}
