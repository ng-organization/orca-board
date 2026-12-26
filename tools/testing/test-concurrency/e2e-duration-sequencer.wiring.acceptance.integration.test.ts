import { execFile, spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { delimiter, join } from "node:path";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { afterEach, describe, expect, it } from "vitest";
import { BaseSequencer } from "vitest/node";
import { z } from "zod";
import { loadCi } from "../fixtures/ci-workflow-scenario.e2e-helper.ts";
import E2eDurationSequencer, {
  E2E_SHARD_DURATIONS_PATH,
  assignE2eShards,
  loadE2eShardDurations,
} from "./e2e-duration-sequencer.ts";
import {
  REPO_ROOT,
  assertExactPartition,
  collectRealE2eFiles,
  createTempDir,
  disposeTempDirs,
  listDocReadingE2eFiles,
  toPosixRelative,
} from "./e2e-duration-test-fixture.ts";

const VITEST_BIN = join(REPO_ROOT, "node_modules", ".bin", "vitest");
const UPDATE_SCRIPT = join(import.meta.dirname, "update-e2e-shard-durations.ts");
const SHARD_COUNT = z
  .object({ shard: z.array(z.number().int().positive()).min(1) })
  .parse(loadCi().jobs["test-e2e"]?.strategy?.matrix).shard.length;
const FILE_LIST_PREFIX = "[e2e] ";

const vitestConfigModuleSchema = z.object({
  default: z.object({
    test: z.object({
      sequence: z.object({
        sequencer: z.unknown(),
      }),
    }),
  }),
});

const execFileAsync = promisify(execFile);

afterEach(() => {
  disposeTempDirs();
});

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

function writeFakeGh(options: { readonly mode: "broken-log" | "http-404" }): string {
  const root = createTempDir("orca-e2e-fake-gh-");
  const binDir = join(root, "bin");
  mkdirSync(binDir, { recursive: true });
  writeFileSync(
    join(root, "jobs.json"),
    JSON.stringify({ jobs: [{ id: 101, name: "test-e2e (1)", conclusion: "success" }] }),
    "utf8",
  );
  if (options.mode === "broken-log") {
    writeFileSync(join(root, "log-101.txt"), " RUN  v5.1.1 /repo\n\nno summary line\n", "utf8");
  }
  const ghPath = join(binDir, "gh");
  const script = `#!/bin/sh
[ "$1" = "--version" ] && { echo "gh version 2.103.2 (test)"; exit 0; }
[ "$1" = "api" ] || { echo "fake gh only supports api" >&2; exit 2; }
path=""; allow=0
for arg in "$@"; do
  case "$arg" in
    --allow-escape-sequences) allow=1 ;;
    *repos/*) path="$arg" ;;
  esac
done
data='${root}'
case "$path" in
  *"actions/runs/"*"/jobs"*) cat "$data/jobs.json" ;;
  *"actions/jobs/"*"/logs")
    [ "$allow" = 1 ] || { echo "the response contains terminal escape sequences" >&2; exit 1; }
    id=\${path#*actions/jobs/}
    [ -f "$data/log-\${id%%/*}.txt" ] || { echo "gh: Not Found (HTTP 404)" >&2; exit 1; }
    cat "$data/log-\${id%%/*}.txt" ;;
  *) echo "unexpected gh path: $path" >&2; exit 2 ;;
esac
`;
  writeFileSync(ghPath, script, "utf8");
  chmodSync(ghPath, 0o755);
  return binDir;
}

describe("vitest.config.ts 与 Vitest 5.1.1 CLI 接线", () => {
  it("vitest.config.ts 根 test.sequence.sequencer 已接入 E2eDurationSequencer", async () => {
    const loaded: unknown = await import(pathToFileURL(join(REPO_ROOT, "vitest.config.ts")).href);
    const parsed = vitestConfigModuleSchema.parse(loaded);
    expect(parsed.default.test.sequence.sequencer).toBe(E2eDurationSequencer);
    expect(E2eDurationSequencer.prototype instanceof BaseSequencer).toBe(true);
  });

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

describe("update-e2e-shard-durations.ts CLI 行为", () => {
  it("--help 退出码为 0 并说明如何按 merge_group run ID 重新生成", () => {
    const result = spawnSync(process.execPath, [UPDATE_SCRIPT, "--help"], {
      cwd: REPO_ROOT,
      encoding: "utf8",
    });
    expect(result.status).toBe(0);
    expect(result.stdout).toContain("--run");
    expect(result.stdout).toContain("--out");
    expect(result.stdout).toMatch(/merge_group|run/iu);
  });

  it.each(["broken-log" as const, "http-404" as const])(
    "日志异常（%s）时退出码非 0、不覆写已有目标文件、不留半份文件",
    (mode) => {
      const targetDir = createTempDir("orca-e2e-out-");
      const targetPath = join(targetDir, "e2e-shard-durations.json");
      const sentinel = '{"runId":1,"durationsMs":{"keep.e2e.test.ts":123}}\n';
      writeFileSync(targetPath, sentinel, "utf8");
      const fakeGhBin = writeFakeGh({ mode });

      const result = spawnSync(process.execPath, [UPDATE_SCRIPT, "--run", "999999", "--out", targetPath], {
        cwd: REPO_ROOT,
        encoding: "utf8",
        env: { ...process.env, PATH: `${fakeGhBin}${delimiter}${process.env["PATH"] ?? ""}` },
      });

      expect(result.status).not.toBe(0);
      expect(readFileSync(targetPath, "utf8")).toBe(sentinel);
      expect(readdirSync(targetDir)).toEqual(["e2e-shard-durations.json"]);
    },
  );
});
