import { existsSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative, resolve, sep } from "node:path";
import type { TestSpecification, Vitest } from "vitest/node";
import { createVitest } from "vitest/node";
import { expect } from "vitest";
import { isRecognizedDocReader } from "../runner-isolation/doc-reading-tests.ts";

export const REPO_ROOT = resolve(import.meta.dirname, "..", "..", "..");

const SKIPPED_DIRS: ReadonlySet<string> = new Set(["node_modules", ".git"]);
const E2E_PATTERNS: readonly { readonly root: string; readonly pattern: RegExp }[] = [
  { root: "apps", pattern: /\.e2e\.test\.tsx?$/u },
  { root: "packages", pattern: /\.e2e\.test\.tsx?$/u },
  { root: "tools", pattern: /\.e2e\.test\.ts$/u },
];

const tempDirs: string[] = [];

export function createTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

export function disposeTempDirs(): void {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir !== undefined) rmSync(dir, { recursive: true, force: true });
  }
}

export function toPosixRelative(filePath: string, rootDir: string = REPO_ROOT): string {
  const rel = relative(rootDir, resolve(rootDir, filePath));
  return rel.split(sep).join("/");
}

function walkFiles(dir: string): readonly string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) return SKIPPED_DIRS.has(entry.name) ? [] : walkFiles(full);
    return entry.isFile() ? [full] : [];
  });
}

export function collectRealE2eFiles(): string[] {
  const found: string[] = [];
  for (const { root, pattern } of E2E_PATTERNS) {
    const dir = join(REPO_ROOT, root);
    if (!existsSync(dir)) continue;
    for (const file of walkFiles(dir)) {
      if (pattern.test(file)) found.push(toPosixRelative(file));
    }
  }
  return found.sort();
}

export function listDocReadingE2eFiles(): string[] {
  return collectRealE2eFiles().filter((rel) => isRecognizedDocReader(join(REPO_ROOT, rel)));
}

export function assertExactPartition(actual: readonly string[], expected: readonly string[]): void {
  const seen = new Set<string>();
  const duplicates: string[] = [];
  for (const item of actual) {
    if (seen.has(item)) duplicates.push(item);
    seen.add(item);
  }
  expect(duplicates).toEqual([]);
  expect([...actual].sort()).toEqual([...expected].sort());
}

export function computeShardTotals(
  shards: readonly (readonly { moduleId: string }[])[],
  durationsMs: Readonly<Record<string, number>>,
  defaultMs: number,
  rootDir: string = REPO_ROOT,
): number[] {
  return shards.map((shard) =>
    shard.reduce((sum, item) => {
      const rel = toPosixRelative(item.moduleId, rootDir);
      const ms = Object.hasOwn(durationsMs, rel) ? (durationsMs[rel] ?? defaultMs) : defaultMs;
      return sum + ms;
    }, 0),
  );
}

export async function createRepoVitest(shardIndex: number, shardCount: number): Promise<Vitest> {
  return createVitest(
    {
      config: join(REPO_ROOT, "vitest.config.ts"),
      root: REPO_ROOT,
      watch: false,
      run: true,
      shard: `${String(shardIndex)}/${String(shardCount)}`,
    },
    {},
    {},
  );
}

export function requireProjectSpecs(
  vitest: Vitest,
  projectName: "unit" | "integration" | "e2e",
  relativePaths: readonly string[],
): TestSpecification[] {
  const project = vitest.projects.find((item) => item.name === projectName);
  if (project === undefined) throw new Error(`project ${projectName} not found in vitest config`);
  return relativePaths.map((rel) => project.createSpecification(join(REPO_ROOT, rel)));
}

export function specKeys(specs: readonly TestSpecification[]): string[] {
  return specs.map((spec) => `${spec.project.name}:${toPosixRelative(spec.moduleId)}`);
}
