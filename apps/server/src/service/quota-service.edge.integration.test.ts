import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createNoopLogger } from "../adapters/logger.ts";
import { createQuotaService } from "./quota-service.ts";

const tempDirs: string[] = [];

function createCountingCommand(): { readonly argv: readonly string[]; readonly count: () => number } {
  const dir = mkdtempSync(join(tmpdir(), "orca-quota-svc-edge-"));
  tempDirs.push(dir);
  const countFile = join(dir, "count.txt");
  const scriptPath = join(dir, "cmd.mjs");
  writeFileSync(
    scriptPath,
    `
import { existsSync, readFileSync, writeFileSync } from "node:fs";
const countFile = ${JSON.stringify(countFile)};
const current = existsSync(countFile) ? Number.parseInt(readFileSync(countFile, "utf8"), 10) : 0;
writeFileSync(countFile, String(current + 1));
process.stdout.write(JSON.stringify({ accounts: [] }));
`,
    "utf8",
  );
  return {
    argv: [process.execPath, scriptPath],
    count: () => {
      if (!existsSync(countFile)) return 0;
      return Number.parseInt(readFileSync(countFile, "utf8"), 10);
    },
  };
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("quotaService edge cases", () => {
  it("does not spawn new subprocesses when listQuota is called after dispose", async () => {
    const command = createCountingCommand();
    const service = createQuotaService({
      commands: { claude_code: command.argv },
      quotaConfig: {
        cache_ttl_seconds: 180,
        min_refresh_interval_seconds: 30,
        timeout_seconds: 5,
        session_self_reported_stale_seconds: 900,
      },
      accountsConfig: {},
      logger: createNoopLogger(),
    });

    service.dispose();
    const output = await service.listQuota({ refresh: true });
    expect(command.count()).toBe(0);
    expect(output.providers.find((g) => g.provider === "claude_code")?.status).toBe("unavailable");
  });

  it("refreshes instead of serving expired cache when refresh=true and cooldown exceeds TTL", async () => {
    const command = createCountingCommand();
    let nowMs = Date.parse("2026-12-18T12:00:00.000Z");
    const service = createQuotaService({
      commands: { claude_code: command.argv },
      quotaConfig: {
        cache_ttl_seconds: 10,
        min_refresh_interval_seconds: 30,
        timeout_seconds: 5,
        session_self_reported_stale_seconds: 900,
      },
      accountsConfig: {},
      logger: createNoopLogger(),
      now: () => new Date(nowMs),
    });

    await service.listQuota();
    expect(command.count()).toBe(1);

    // Within both TTL (10s) and cooldown (30s): reuse cache.
    nowMs += 5_000;
    await service.listQuota({ refresh: true });
    expect(command.count()).toBe(1);

    // Past TTL (10s) but still inside cooldown (30s): must not serve staler data than a normal request.
    nowMs += 6_000;
    await service.listQuota({ refresh: true });
    expect(command.count()).toBe(2);

    service.dispose();
  });
});
