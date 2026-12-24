// #1771：真 CI 下单元、集成开满核数；本机和 e2e 不变。读的是仓库真正在用的 vitest.config.ts。
import { availableParallelism } from "node:os";
import { join } from "node:path";
import { loadConfigFromFile } from "vite";
import { afterEach, expect, it, vi } from "vitest";
import { z } from "zod";

const REPO_ROOT = join(import.meta.dirname, "../../..");
const CI_RUN_KEYS = ["GITHUB_RUN_ID", "GITLAB_CI", "BUILDKITE", "CIRCLECI", "TF_BUILD", "JENKINS_URL"];
const ConfigSchema = z.object({
  test: z.object({
    projects: z.array(z.object({
      test: z.object({
        name: z.string(),
        maxWorkers: z.number().optional(),
        sequence: z.object({ groupOrder: z.number() }).optional(),
      }),
    })),
  }),
});

afterEach(() => {
  vi.unstubAllEnvs();
});

async function loadSuites(runId: string) {
  for (const key of CI_RUN_KEYS) vi.stubEnv(key, "");
  vi.stubEnv("GITHUB_RUN_ID", runId);
  const loaded = await loadConfigFromFile({ command: "serve", mode: "test" }, join(REPO_ROOT, "vitest.config.ts"), REPO_ROOT, "silent");
  return ConfigSchema.parse(loaded?.config).test.projects.map(({ test }) => ({
    name: test.name,
    maxWorkers: test.maxWorkers,
    groupOrder: test.sequence?.groupOrder ?? 0,
  }));
}

it("真 CI 下单元、集成开满核数，e2e 不设；进程数不同的项目不同组（同组 vitest 会报错）", async () => {
  const cores = availableParallelism();
  expect(await loadSuites("42")).toEqual([
    { name: "unit", maxWorkers: cores, groupOrder: 1 },
    { name: "integration", maxWorkers: cores, groupOrder: 1 },
    { name: "e2e", maxWorkers: undefined, groupOrder: 0 },
  ]);
});

it("本机：三个项目都不另设进程数和分组", async () => {
  expect(await loadSuites("")).toEqual(
    ["unit", "integration", "e2e"].map((name) => ({ name, maxWorkers: undefined, groupOrder: 0 })),
  );
});
