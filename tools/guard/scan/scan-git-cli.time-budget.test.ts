import { readFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { expect, it } from "vitest";
import { DEFAULT_FULL_HISTORY_GITLEAKS_TIMEOUT_MS } from "./types.ts";

const SECRETS_WORKFLOW = join(resolve(import.meta.dirname, "../../.."), ".github/workflows/secrets.yml");
/**
 * gitleaks 开跑之前最慢要多久。2026-12-26 最近 50 遍里最慢的一遍（run 51899431530）整项 938 秒、
 * 扫描那步 917 秒，当时 gitleaks 的时限是 60 秒，所以装依赖、取内容、写临时文件至少占了 878 秒。
 */
const SLOWEST_BEFORE_GITLEAKS_MS = 878_000;
/** 同一天有几遍 gitleaks 自己跑满 60 秒还没扫完（run 51899907965、51903242504）。 */
const SLOWEST_GITLEAKS_MS = 60_000;

it("最慢的机器上，全历史扫描的时限也赶在整项被 GitHub 掐断之前到，报得出「没扫完」", async () => {
  const minutes = /^\s*timeout-minutes:\s*(\d+)\s*$/mu.exec(await readFile(SECRETS_WORKFLOW, "utf8"))?.[1];
  const jobTimeoutMs = Number(minutes) * 60_000;

  expect(DEFAULT_FULL_HISTORY_GITLEAKS_TIMEOUT_MS).toBeGreaterThanOrEqual(3 * SLOWEST_GITLEAKS_MS);
  expect(SLOWEST_BEFORE_GITLEAKS_MS + DEFAULT_FULL_HISTORY_GITLEAKS_TIMEOUT_MS).toBeLessThan(jobTimeoutMs);
});
