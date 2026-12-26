import { execFile } from "node:child_process";
import { join } from "node:path";
import { promisify } from "node:util";
import { describe, expect, it } from "vitest";
import { z } from "zod";
import { loadCi } from "../fixtures/ci-workflow-scenario.e2e-helper.ts";
import {
  E2E_SHARD_DURATIONS_PATH,
  assignE2eShards,
  loadE2eShardDurations,
} from "./e2e-duration-sequencer.ts";
import {
  REPO_ROOT,
  assertExactPartition,
  collectRealE2eFiles,
  listDocReadingE2eFiles,
  toPosixRelative,
} from "./e2e-duration-test-fixture.ts";

const VITEST_BIN = join(REPO_ROOT, "node_modules", ".bin", "vitest");
const SHARD_COUNT = z
  .object({ shard: z.array(z.number().int().positive()).min(1) })
  .parse(loadCi().jobs["test-e2e"]?.strategy?.matrix).shard.length;
const FILE_LIST_PREFIX = "[e2e] ";

const execFileAsync = promisify(execFile);

async function listE2eFilesViaCli(extraArgs: readonly string[]): Promise<string[]> {
  const { stdout } = await execFileAsync(
    VITEST_BIN,
    ["list", "--project", "e2e", "--filesOnly", ...extraArgs],
    {
      cwd: REPO_ROOT,
      encoding: "utf8",
    },
  );
  return stdout
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line.length > 0)
    .map((line) => {
      expect(line.startsWith(FILE_LIST_PREFIX)).toBe(true);
      return line.slice(FILE_LIST_PREFIX.length);
    });
}

function listAllShardsViaCli(extraArgs: readonly string[]): Promise<string[][]> {
  const tasks: Promise<string[]>[] = [];
  for (let index = 1; index <= SHARD_COUNT; index += 1) {
    tasks.push(listE2eFilesViaCli([`--shard=${String(index)}/${String(SHARD_COUNT)}`, ...extraArgs]));
  }
  return Promise.all(tasks);
}

describe("vitest.config.ts 与 Vitest 5.1.1 CLI 分片接线", () => {
  it(`真实 vitest list --project e2e --shard=1..${String(SHARD_COUNT)} 与无分片全量一致且遵循按用时分片`, async () => {
    const [allViaCli, actualShards] = await Promise.all([
      listE2eFilesViaCli([]),
      listAllShardsViaCli([]),
    ]);
    const realFiles = collectRealE2eFiles();
    assertExactPartition(allViaCli, realFiles);

    const durations = loadE2eShardDurations(E2E_SHARD_DURATIONS_PATH);
    const expectedShards = assignE2eShards(
      realFiles.map((rel) => ({ moduleId: join(REPO_ROOT, rel) })),
      SHARD_COUNT,
      durations,
      REPO_ROOT,
    ).map((shard) => shard.map((item) => toPosixRelative(item.moduleId)));

    assertExactPartition(actualShards.flat(), allViaCli);
    expect(actualShards).toEqual(expectedShards);
  });

  it(`真实 vitest list 只改文档子集 --shard=1..${String(SHARD_COUNT)} 并集与子集一份不差、一份不重`, async () => {
    const docFiles = listDocReadingE2eFiles();
    expect(docFiles.length).toBeGreaterThanOrEqual(SHARD_COUNT);
    const actualShards = await listAllShardsViaCli(docFiles);
    expect(actualShards).toHaveLength(SHARD_COUNT);
    assertExactPartition(actualShards.flat(), docFiles);
  });
});
