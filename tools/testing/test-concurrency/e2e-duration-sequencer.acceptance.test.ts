import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { parseJson } from "@orca-board/contract";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { BaseSequencer, type TestSpecification, type Vitest } from "vitest/node";
import { parse as parseYaml } from "yaml";
import { z } from "zod";
import E2eDurationSequencer, {
  DEFAULT_E2E_FILE_DURATION_MS,
  E2E_SHARD_DURATIONS_PATH,
  assignE2eShards,
  loadE2eShardDurations,
} from "./e2e-duration-sequencer.ts";
import {
  REPO_ROOT,
  assertExactPartition,
  collectRealE2eFiles,
  computeShardTotals,
  createRepoVitest,
  createTempDir,
  disposeTempDirs,
  listDocReadingE2eFiles,
  requireProjectSpecs,
  specKeys,
  toPosixRelative,
} from "./e2e-duration-test-fixture.ts";

const ciE2eShardsSchema = z.object({
  jobs: z.object({ "test-e2e": z.object({ strategy: z.object({ matrix: z.object({ shard: z.array(z.number().int().positive()).min(1) }) }) }) }),
});
const SHARD_COUNT = ciE2eShardsSchema.parse(
  parseYaml(readFileSync(join(REPO_ROOT, ".github/workflows/ci.yml"), "utf8")),
).jobs["test-e2e"].strategy.matrix.shard.length;
const SAMPLE_UNIT_FILES = [
  "tools/testing/test-concurrency/slow-tests.test.ts",
  "tools/testing/test-concurrency/test-concurrency-config.test.ts",
  "tools/testing/test-concurrency/test-concurrency-mutex.test.ts",
  "tools/testing/test-concurrency/test-concurrency-quota.test.ts",
  "packages/contract/src/api-definition/parse-json.test.ts",
  "packages/outbound-args/src/index.test.ts",
  "apps/server/src/index.test.ts",
  "apps/board/src/App.test.tsx",
] as const;
const SAMPLE_INTEGRATION_FILES = [
  "tools/testing/test-concurrency/slow-tests.acceptance.integration.test.ts",
  "tools/eslint-rules/test-rules/test-rules.guards.integration.test.ts",
  "tools/quality/lint/run-lint.integration.test.ts",
  "tools/testing/runner-isolation/test-runner-isolation.integration.test.ts",
  "apps/server/src/index.integration.test.ts",
  "packages/host-runtime/src/index.integration.test.ts",
] as const;

const durationsFileSchema = z.strictObject({
  runId: z.number().int().positive(),
  durationsMs: z.record(z.string(), z.number().nonnegative()),
});

let sharedVitest: Vitest;

beforeAll(async () => {
  sharedVitest = await createRepoVitest(1, SHARD_COUNT);
});

afterAll(async () => {
  await sharedVitest.close();
});

afterEach(() => {
  disposeTempDirs();
});

function writeDurationsJson(name: string, content: string): string {
  const dir = createTempDir("orca-e2e-durations-");
  const filePath = join(dir, name);
  writeFileSync(filePath, content, "utf8");
  return filePath;
}

async function runAllShardsWithSequencer(
  projectName: "unit" | "integration" | "e2e",
  relFiles: readonly string[],
  factory: "custom" | "base",
): Promise<string[][]> {
  const specs = requireProjectSpecs(sharedVitest, projectName, relFiles);
  const results: string[][] = [];
  for (let index = 1; index <= SHARD_COUNT; index += 1) {
    sharedVitest.config.shard = { index, count: SHARD_COUNT };
    const sequencer = factory === "custom" ? new E2eDurationSequencer(sharedVitest) : new BaseSequencer(sharedVitest);
    const selected = await sequencer.shard(specs);
    results.push(selected.map((spec) => toPosixRelative(spec.moduleId)));
  }
  return results;
}

function makeFakeItems(relPaths: readonly string[]): { moduleId: string }[] {
  return relPaths.map((rel) => ({ moduleId: join(REPO_ROOT, rel) }));
}

describe("真实仓库 e2e 清单与只改文档子集", () => {
  it(`全量真实 e2e 文件经 assignE2eShards 与 E2eDurationSequencer 分 ${String(SHARD_COUNT)} 片一份不差、一份不重`, async () => {
    const realFiles = collectRealE2eFiles();
    expect(realFiles.length).toBeGreaterThanOrEqual(SHARD_COUNT);
    const durations = loadE2eShardDurations(E2E_SHARD_DURATIONS_PATH);
    const assigned = assignE2eShards(makeFakeItems(realFiles), SHARD_COUNT, durations, REPO_ROOT).map((shard) =>
      shard.map((item) => toPosixRelative(item.moduleId)),
    );
    expect(assigned).toHaveLength(SHARD_COUNT);
    assertExactPartition(assigned.flat(), realFiles);

    const viaSequencer = await runAllShardsWithSequencer("e2e", realFiles, "custom");
    assertExactPartition(viaSequencer.flat(), realFiles);
    expect(viaSequencer).toEqual(assigned);
  });

  it(`只改文档 e2e 子集分 ${String(SHARD_COUNT)} 片一份不差、一份不重`, async () => {
    const allFiles = collectRealE2eFiles();
    const docFiles = listDocReadingE2eFiles();
    expect(docFiles.length).toBeGreaterThanOrEqual(SHARD_COUNT);
    expect(docFiles.length).toBeLessThan(allFiles.length);

    const durations = loadE2eShardDurations(E2E_SHARD_DURATIONS_PATH);
    const assigned = assignE2eShards(makeFakeItems(docFiles), SHARD_COUNT, durations, REPO_ROOT).map((shard) =>
      shard.map((item) => toPosixRelative(item.moduleId)),
    );
    assertExactPartition(assigned.flat(), docFiles);

    const viaSequencer = await runAllShardsWithSequencer("e2e", docFiles, "custom");
    assertExactPartition(viaSequencer.flat(), docFiles);
    expect(viaSequencer).toEqual(assigned);
  });
});

describe("unit 与 integration 行为不变且不重写 sort", () => {
  it("E2eDurationSequencer 不重写 BaseSequencer.sort", () => {
    expect(Object.hasOwn(E2eDurationSequencer.prototype, "sort")).toBe(false);
    expect(Object.getPrototypeOf(E2eDurationSequencer.prototype)).toBe(BaseSequencer.prototype);
  });

  it.each([
    { projectName: "unit" as const, files: SAMPLE_UNIT_FILES },
    { projectName: "integration" as const, files: SAMPLE_INTEGRATION_FILES },
  ])("$projectName 经 E2eDurationSequencer 分片与 BaseSequencer 完全一致", async ({ projectName, files }) => {
    const custom = await runAllShardsWithSequencer(projectName, files, "custom");
    const base = await runAllShardsWithSequencer(projectName, files, "base");
    expect(custom).toEqual(base);
    assertExactPartition(custom.flat(), files);
  });

  it("混合 project 输入时非 e2e 走 BaseSequencer、e2e 走按用时分片，且无漏无重", async () => {
    const e2eSubset = collectRealE2eFiles().slice(0, 12);
    const durations = loadE2eShardDurations(E2E_SHARD_DURATIONS_PATH);
    const expectedE2e = assignE2eShards(makeFakeItems(e2eSubset), SHARD_COUNT, durations, REPO_ROOT).map((shard) =>
      shard.map((item) => `e2e:${toPosixRelative(item.moduleId)}`),
    );
    const allCombined: string[] = [];

    const unitSpecs = requireProjectSpecs(sharedVitest, "unit", SAMPLE_UNIT_FILES);
    const integrationSpecs = requireProjectSpecs(sharedVitest, "integration", SAMPLE_INTEGRATION_FILES);
    const e2eSpecs = requireProjectSpecs(sharedVitest, "e2e", e2eSubset);
    const nonE2eSpecs: TestSpecification[] = [...unitSpecs, ...integrationSpecs];
    const mixedSpecs: TestSpecification[] = [...e2eSpecs, ...nonE2eSpecs];

    for (let index = 1; index <= SHARD_COUNT; index += 1) {
      sharedVitest.config.shard = { index, count: SHARD_COUNT };
      const customResult = specKeys(await new E2eDurationSequencer(sharedVitest).shard(mixedSpecs));
      const baseNonE2e = specKeys(await new BaseSequencer(sharedVitest).shard(nonE2eSpecs));
      const actualNonE2e = customResult.filter((key) => !key.startsWith("e2e:"));
      const actualE2e = customResult.filter((key) => key.startsWith("e2e:"));

      expect(actualNonE2e).toEqual(baseNonE2e);
      expect(actualE2e).toEqual(expectedE2e[index - 1]);
      allCombined.push(...customResult);
    }

    const expectedAll = [
      ...e2eSubset.map((rel) => `e2e:${rel}`),
      ...SAMPLE_UNIT_FILES.map((rel) => `unit:${rel}`),
      ...SAMPLE_INTEGRATION_FILES.map((rel) => `integration:${rel}`),
    ];
    assertExactPartition(allCombined, expectedAll);
  });
});

describe("assignE2eShards 容错与确定性", () => {
  it("忽略表里多出的已删文件，新文件按正有限默认估时参与 LPT 且不堆进第 1 片", () => {
    expect(Number.isFinite(DEFAULT_E2E_FILE_DURATION_MS)).toBe(true);
    expect(DEFAULT_E2E_FILE_DURATION_MS).toBeGreaterThan(0);

    const files = [
      "apps/a.e2e.test.ts",
      "apps/b.e2e.test.ts",
      "apps/c.e2e.test.ts",
      "apps/d.e2e.test.ts",
      "apps/e.e2e.test.ts",
      "apps/f.e2e.test.ts",
    ];
    const durations = {
      "apps/deleted-old.e2e.test.ts": 999_999,
      "apps/a.e2e.test.ts": DEFAULT_E2E_FILE_DURATION_MS * 10,
    };

    const shards = assignE2eShards(makeFakeItems(files), 3, durations, REPO_ROOT);
    expect(shards).toHaveLength(3);
    assertExactPartition(shards.flat().map((item) => toPosixRelative(item.moduleId)), files);
    const nonEmptyShards = shards.filter((shard) => shard.length > 0);
    expect(nonEmptyShards).toHaveLength(3);
    const shardOfA = shards.findIndex((shard) => shard.some((item) => toPosixRelative(item.moduleId) === "apps/a.e2e.test.ts"));
    expect(shards[shardOfA]).toHaveLength(1);
  });

  it("同批文件不同输入顺序产出完全一致的分片，同用时按相对 POSIX 路径码点序打破平局", () => {
    const ordered = [
      "apps/B.e2e.test.ts",
      "apps/a.e2e.test.ts",
      "apps/c.e2e.test.ts",
      "apps/d.e2e.test.ts",
      "apps/e.e2e.test.ts",
      "apps/f.e2e.test.ts",
    ];
    const reversed = [...ordered].reverse();
    const durations = {
      "apps/B.e2e.test.ts": 5_000,
      "apps/a.e2e.test.ts": 5_000,
      "apps/c.e2e.test.ts": 5_000,
      "apps/d.e2e.test.ts": 5_000,
      "apps/e.e2e.test.ts": 5_000,
      "apps/f.e2e.test.ts": 5_000,
    };

    const first = assignE2eShards(makeFakeItems(ordered), 3, durations, REPO_ROOT).map((shard) =>
      shard.map((item) => toPosixRelative(item.moduleId)),
    );
    const second = assignE2eShards(makeFakeItems(reversed), 3, durations, REPO_ROOT).map((shard) =>
      shard.map((item) => toPosixRelative(item.moduleId)),
    );
    expect(first).toEqual(second);
    expect(first).toEqual([
      ["apps/B.e2e.test.ts", "apps/d.e2e.test.ts"],
      ["apps/a.e2e.test.ts", "apps/e.e2e.test.ts"],
      ["apps/c.e2e.test.ts", "apps/f.e2e.test.ts"],
    ]);
  });

  it.each([0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY])("shardCount 为 %s 时抛错", (count) => {
    expect(() => assignE2eShards(makeFakeItems(["apps/a.e2e.test.ts"]), count, {}, REPO_ROOT)).toThrow();
  });
});

describe("loadE2eShardDurations 严格校验", () => {
  it("允许用时为 0 的合法记录", () => {
    const filePath = writeDurationsJson(
      "valid.json",
      JSON.stringify({ runId: 42, durationsMs: { "apps/zero.e2e.test.ts": 0, "apps/one.e2e.test.ts": 1250 } }),
    );
    expect(loadE2eShardDurations(filePath)).toEqual({
      "apps/zero.e2e.test.ts": 0,
      "apps/one.e2e.test.ts": 1250,
    });
  });

  it("用时表文件缺失时抛错", () => {
    const missingPath = join(createTempDir("orca-e2e-missing-"), "does-not-exist.json");
    expect(() => loadE2eShardDurations(missingPath)).toThrow();
  });

  it.each([
    { label: "JSON 损坏", raw: "{not valid json" },
    { label: "顶层为数组", raw: "[]" },
    { label: "顶层为 null", raw: "null" },
    { label: "缺少 runId", raw: '{"durationsMs":{}}' },
    { label: "runId 为 0", raw: '{"runId":0,"durationsMs":{}}' },
    { label: "runId 为负数", raw: '{"runId":-5,"durationsMs":{}}' },
    { label: "runId 为小数", raw: '{"runId":1.5,"durationsMs":{}}' },
    { label: "runId 为字符串", raw: '{"runId":"100","durationsMs":{}}' },
    { label: "缺少 durationsMs", raw: '{"runId":1}' },
    { label: "durationsMs 为数组", raw: '{"runId":1,"durationsMs":[]}' },
    { label: "durationsMs 为 null", raw: '{"runId":1,"durationsMs":null}' },
    { label: "用时为负数", raw: '{"runId":1,"durationsMs":{"a.e2e.test.ts":-1}}' },
    { label: "用时为 Infinity(1e309)", raw: '{"runId":1,"durationsMs":{"a.e2e.test.ts":1e309}}' },
    { label: "用时为字符串", raw: '{"runId":1,"durationsMs":{"a.e2e.test.ts":"100"}}' },
    { label: "用时为 null", raw: '{"runId":1,"durationsMs":{"a.e2e.test.ts":null}}' },
    { label: "用时为布尔值", raw: '{"runId":1,"durationsMs":{"a.e2e.test.ts":true}}' },
  ])("$label 时抛错", ({ raw }) => {
    const filePath = writeDurationsJson("invalid.json", raw);
    expect(() => loadE2eShardDurations(filePath)).toThrow();
  });
});

describe("仓库初始耗时表均衡性与脱敏", () => {
  it("e2e-shard-durations.json 结构合法、无绝对路径或本机信息", () => {
    expect(existsSync(E2E_SHARD_DURATIONS_PATH)).toBe(true);
    const raw = readFileSync(E2E_SHARD_DURATIONS_PATH, "utf8");
    const parsed = parseJson(raw, durationsFileSchema);
    const keys = Object.keys(parsed.durationsMs);
    expect(keys.length).toBeGreaterThan(0);

    for (const key of keys) {
      expect(key.startsWith("/")).toBe(false);
      expect(key.includes("\\")).toBe(false);
      expect(/^[A-Za-z]:/u.test(key)).toBe(false);
      expect(key.split("/").includes("..")).toBe(false);
      expect(key).not.toMatch(/^(?:home|Users|root|tmp)\//u);
    }

    expect(raw).not.toMatch(/[\w.+-]+@[\w-]+(?:\.[\w-]+)+/u);
    expect(raw).not.toContain(REPO_ROOT);
    const home = homedir();
    expect(home.length >= 4 && raw.includes(home)).toBe(false);
  });

  it(`用初始耗时表对全量真实 e2e 文件分 ${String(SHARD_COUNT)} 片明显收敛且优于 BaseSequencer`, async () => {
    const realFiles = collectRealE2eFiles();
    const durations = loadE2eShardDurations(E2E_SHARD_DURATIONS_PATH);

    const lptShards = assignE2eShards(makeFakeItems(realFiles), SHARD_COUNT, durations, REPO_ROOT);
    const lptTotals = computeShardTotals(lptShards, durations, DEFAULT_E2E_FILE_DURATION_MS, REPO_ROOT);
    const lptMin = Math.min(...lptTotals);
    const lptMax = Math.max(...lptTotals);
    expect(lptMin).toBeGreaterThan(0);
    expect(lptMax / lptMin).toBeLessThanOrEqual(1.25);

    const baseShards = (await runAllShardsWithSequencer("e2e", realFiles, "base")).map(makeFakeItems);
    const baseTotals = computeShardTotals(baseShards, durations, DEFAULT_E2E_FILE_DURATION_MS, REPO_ROOT);
    const baseMin = Math.min(...baseTotals);
    const baseMax = Math.max(...baseTotals);
    expect(baseMin).toBeGreaterThan(0);
    expect(lptMax / lptMin).toBeLessThan(baseMax / baseMin);
  });
});
