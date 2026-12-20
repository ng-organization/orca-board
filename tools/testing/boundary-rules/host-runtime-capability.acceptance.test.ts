// #188 验收预写：第 4 条。host-runtime 不起进程、不联网、不连数据库靠 check:deps 的 host-runtime 能力规则；
// 这里核对它确实在规则管辖内且不在任何一条的白名单里，并且包只露一个入口。
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { parseJson } from "@orca-board/contract";
import { expect, it } from "vitest";
import { z } from "zod";
import {
  HOST_RUNTIME_CAPABILITY_RULE,
  HOST_RUNTIME_SUBPROCESS_ALLOWLIST,
  HOST_RUNTIME_SUBPROCESS_RULE,
} from "../../layout/depcruise-rules.ts";

const REPO_ROOT = resolve(import.meta.dirname, "../../..");
const HOST_RUNTIME_DIR = join(REPO_ROOT, "packages/host-runtime");

function hostRuntimeSourcePaths(): string[] {
  const srcDir = join(HOST_RUNTIME_DIR, "src");
  return existsSync(srcDir)
    ? readdirSync(srcDir, { recursive: true, encoding: "utf8" })
        .filter((rel) => /\.tsx?$/u.test(rel) && !/\.test\.tsx?$/u.test(rel))
        .map((rel) => `packages/host-runtime/src/${rel}`)
    : [];
}

const RuleFromSchema = z.object({ path: z.string(), pathNot: z.string().optional() });

it("criterion 4: host-runtime source is governed by the no-subprocess / no-network / no-database rules and is on none of their allowlists", () => {
  const files = hostRuntimeSourcePaths();
  expect(files.length).toBeGreaterThan(0);
  const from = RuleFromSchema.parse(HOST_RUNTIME_CAPABILITY_RULE.from);
  const governed = new RegExp(from.path, "u");
  const allowlist = from.pathNot !== undefined ? new RegExp(from.pathNot, "u") : null;
  const ruleName = HOST_RUNTIME_CAPABILITY_RULE.name ?? "host-runtime-no-subprocess-network-db";
  const exempted = files
    .filter((file) => !governed.test(file) || (allowlist !== null && allowlist.test(file)))
    .map((file) => `${ruleName}: ${file}`);
  expect(exempted).toEqual([]);
});

it('criterion 4: host-runtime exposes a single entry ("exports" has only ".")', () => {
  const pkgFile = join(HOST_RUNTIME_DIR, "package.json");
  expect(existsSync(pkgFile)).toBe(true);
  const pkg = parseJson(readFileSync(pkgFile, "utf8"), z.object({ name: z.string(), exports: z.record(z.string(), z.unknown()) }));
  expect(pkg.name).toBe("@orca-board/host-runtime");
  expect(Object.keys(pkg.exports)).toEqual(["."]);
});

it("criterion 4: host-runtime subprocess rule exempts only bridge.ts and bridge-quota-dump.ts", () => {
  const expected = [
    "packages/host-runtime/src/claude-statusline/bridge-quota-dump.ts",
    "packages/host-runtime/src/claude-statusline/bridge.ts",
  ];
  expect([...HOST_RUNTIME_SUBPROCESS_ALLOWLIST].sort()).toEqual(expected);
  const files = hostRuntimeSourcePaths();
  const from = RuleFromSchema.parse(HOST_RUNTIME_SUBPROCESS_RULE.from);
  const governed = new RegExp(from.path, "u");
  const allowlist = from.pathNot !== undefined ? new RegExp(from.pathNot, "u") : null;
  const exempted = files
    .filter((file) => !governed.test(file) || (allowlist !== null && allowlist.test(file)))
    .sort();
  expect(exempted).toEqual(expected);
  const depcruiseConfig = readFileSync(join(REPO_ROOT, ".dependency-cruiser.mjs"), "utf8");
  expect(depcruiseConfig).toContain("...HOST_RUNTIME_CAPABILITY_RULES,");
  expect(depcruiseConfig).not.toContain("host-runtime-no-subprocess-except-statusline-bridge");
});
