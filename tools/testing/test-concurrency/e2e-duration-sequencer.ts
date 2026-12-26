import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { join, relative, resolve, sep } from "node:path";
import { BaseSequencer, type TestSpecification } from "vitest/node";

const REPO_ROOT = resolve(import.meta.dirname, "..", "..", "..");
const runtimeRequire = createRequire(import.meta.url);

export const E2E_SHARD_DURATIONS_PATH = join(import.meta.dirname, "e2e-shard-durations.json");
export const DEFAULT_E2E_FILE_DURATION_MS = 16_000;

export interface E2eShardDurationsFile {
  runId: number;
  durationsMs: Record<string, number>;
}

const compareCodeUnitOrder = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isNonNegativeNumberMap(value: unknown): value is Record<string, number> {
  if (!isRecord(value)) {
    return false;
  }
  return Object.values(value).every((entry) => typeof entry === "number" && Number.isFinite(entry) && entry >= 0);
}

function isE2eShardDurationsFile(value: unknown): value is E2eShardDurationsFile {
  if (!isRecord(value)) {
    return false;
  }
  const keys = Object.keys(value);
  if (keys.length !== 2 || !Object.hasOwn(value, "runId") || !Object.hasOwn(value, "durationsMs")) {
    return false;
  }
  return (
    typeof value["runId"] === "number" &&
    Number.isInteger(value["runId"]) &&
    value["runId"] > 0 &&
    isNonNegativeNumberMap(value["durationsMs"])
  );
}

function isParseJson(value: unknown): value is (raw: string, schema: unknown) => unknown {
  return typeof value === "function";
}

function isUnknownSchemaFactory(value: unknown): value is () => unknown {
  return typeof value === "function";
}

function toPosixRelative(filePath: string, rootDir: string): string {
  return relative(rootDir, resolve(rootDir, filePath)).split(sep).join("/");
}

export function loadE2eShardDurations(filePath: string = E2E_SHARD_DURATIONS_PATH): Record<string, number> {
  const contractModule: unknown = runtimeRequire("@orca-board/contract");
  const zodModule: unknown = runtimeRequire("zod");
  if (!isRecord(contractModule) || !isParseJson(contractModule["parseJson"])) {
    throw new Error("无法从 @orca-board/contract 加载 parseJson");
  }
  if (!isRecord(zodModule) || !isRecord(zodModule["z"]) || !isUnknownSchemaFactory(zodModule["z"]["unknown"])) {
    throw new Error("无法从 zod 加载 z.unknown");
  }
  const parsed: unknown = contractModule["parseJson"](readFileSync(filePath, "utf8"), zodModule["z"]["unknown"]());
  if (!isE2eShardDurationsFile(parsed)) {
    throw new Error(`e2e 分片用时表结构非法：${filePath}`);
  }
  return parsed.durationsMs;
}

export function assignE2eShards<T extends { readonly moduleId: string }>(
  files: readonly T[],
  shardCount: number,
  durationsMs: Readonly<Record<string, number>>,
  rootDir: string = REPO_ROOT,
): T[][] {
  if (!Number.isInteger(shardCount) || shardCount <= 0) {
    throw new Error(`非法 shardCount：${String(shardCount)}（必须是正整数）`);
  }

  const weighted = files
    .map((file) => {
      const rel = toPosixRelative(file.moduleId, rootDir);
      const ms = Object.hasOwn(durationsMs, rel) ? (durationsMs[rel] ?? DEFAULT_E2E_FILE_DURATION_MS) : DEFAULT_E2E_FILE_DURATION_MS;
      return { file, rel, ms };
    })
    .toSorted((a, b) => (a.ms !== b.ms ? b.ms - a.ms : compareCodeUnitOrder(a.rel, b.rel)));

  const shards: T[][] = Array.from({ length: shardCount }, () => []);
  const totals: number[] = Array.from({ length: shardCount }, () => 0);

  for (const entry of weighted) {
    let targetIndex = 0;
    let minLoad = totals[0] ?? 0;
    for (let i = 1; i < shardCount; i += 1) {
      const load = totals[i] ?? 0;
      if (load < minLoad) {
        minLoad = load;
        targetIndex = i;
      }
    }
    shards[targetIndex]?.push(entry.file);
    totals[targetIndex] = minLoad + entry.ms;
  }

  return shards;
}

export default class E2eDurationSequencer extends BaseSequencer {
  override async shard(files: TestSpecification[]): Promise<TestSpecification[]> {
    const e2eFiles = files.filter((spec) => spec.project.name === "e2e");
    if (e2eFiles.length === 0) {
      return await super.shard(files);
    }

    const shardConfig = this.ctx.config.shard;
    if (shardConfig === undefined) {
      return await super.shard(files);
    }

    const durations = loadE2eShardDurations();
    const shards = assignE2eShards(e2eFiles, shardConfig.count, durations, this.ctx.config.root);
    const selectedE2e = shards[shardConfig.index - 1];
    if (selectedE2e === undefined) {
      throw new Error(`非法分片号：${String(shardConfig.index)}/${String(shardConfig.count)}`);
    }

    const otherFiles = files.filter((spec) => spec.project.name !== "e2e");
    if (otherFiles.length === 0) {
      return selectedE2e;
    }

    const selectedOther = await super.shard(otherFiles);
    return [...selectedE2e, ...selectedOther];
  }
}
