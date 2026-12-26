import { readFileSync } from "node:fs";
import { join, relative, resolve, sep } from "node:path";
import { parseJson } from "@orca-board/contract";
import { BaseSequencer, type TestSpecification } from "vitest/node";
import { z } from "zod";
import { compareCodeUnitOrder } from "../../quality/check-shared.ts";

const REPO_ROOT = resolve(import.meta.dirname, "..", "..", "..");

export const E2E_SHARD_DURATIONS_PATH = join(import.meta.dirname, "e2e-shard-durations.json");
export const DEFAULT_E2E_FILE_DURATION_MS = 16_000;

const e2eShardDurationsFileSchema = z.strictObject({
  runId: z.number().int().positive(),
  durationsMs: z.record(z.string(), z.number().nonnegative()),
});

export type E2eShardDurationsFile = z.infer<typeof e2eShardDurationsFileSchema>;

function toPosixRelative(filePath: string, rootDir: string): string {
  return relative(rootDir, resolve(rootDir, filePath)).split(sep).join("/");
}

export function loadE2eShardDurations(filePath: string = E2E_SHARD_DURATIONS_PATH): Record<string, number> {
  const parsed = parseJson(readFileSync(filePath, "utf8"), e2eShardDurationsFileSchema);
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
