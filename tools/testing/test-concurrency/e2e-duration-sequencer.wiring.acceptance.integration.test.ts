import { spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { delimiter, join } from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { BaseSequencer } from "vitest/node";
import { z } from "zod";
import E2eDurationSequencer from "./e2e-duration-sequencer.ts";
import { REPO_ROOT, createTempDir, disposeTempDirs } from "./e2e-duration-test-fixture.ts";

const UPDATE_SCRIPT = join(import.meta.dirname, "update-e2e-shard-durations.ts");

const vitestConfigModuleSchema = z.object({
  default: z.object({
    test: z.object({
      sequence: z.object({
        sequencer: z.unknown(),
      }),
    }),
  }),
});

afterEach(() => {
  disposeTempDirs();
});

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
