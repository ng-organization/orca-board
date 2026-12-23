import { chmodSync, existsSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { isProcessAlive } from "../testing/host-process-inspection-test-fixture.ts";
import { writeFakeGh, type FakeGh } from "./github-cli-test-fixture.ts";
import { createGithubCliAdapter } from "./github-cli.ts";

const activeFakeGhs: FakeGh[] = [];

afterEach(() => {
  for (const gh of activeFakeGhs.splice(0)) gh.dispose();
});

function createFakeGh(behavior: Parameters<typeof writeFakeGh>[0]): FakeGh {
  const gh = writeFakeGh(behavior);
  activeFakeGhs.push(gh);
  return gh;
}

const REMOTE = "github.com/acme/widgets";

function writeCustomFakeGh(scriptBody: string): {
  readonly command: string;
  readonly pidFile: string;
} {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "orca-fake-gh-review-")));
  const command = join(root, "gh");
  const pidFile = join(root, "gh.pid");
  const source = [
    `#!${process.execPath}`,
    `const { renameSync, writeFileSync } = require("node:fs");`,
    `const temp = ${JSON.stringify(pidFile)} + "." + process.pid + ".tmp";`,
    `writeFileSync(temp, String(process.pid), "utf8");`,
    `renameSync(temp, ${JSON.stringify(pidFile)});`,
    scriptBody,
  ].join("\n");
  writeFileSync(command, source, { encoding: "utf8", mode: 0o755 });
  chmodSync(command, 0o755);
  return { command, pidFile };
}

function restoreEnvKey(key: string, prev: string | undefined): void {
  if (prev === undefined) {
    Reflect.deleteProperty(process.env, key);
  } else {
    process.env[key] = prev;
  }
}

describe("PR #535 review round 1: env, errors, allowlist, and path hygiene", () => {
  it("① pins GH_HOST=github.com and strips GH_REPO and GH_ENTERPRISE_TOKEN in child env", async () => {
    const prevHost = process.env["GH_HOST"];
    const prevRepo = process.env["GH_REPO"];
    const prevEnt = process.env["GH_ENTERPRISE_TOKEN"];
    process.env["GH_HOST"] = "ghe.example.invalid";
    process.env["GH_REPO"] = "wrong/repo";
    process.env["GH_ENTERPRISE_TOKEN"] = "ent-secret";
    try {
      const gh = writeCustomFakeGh(
        `process.stdout.write(JSON.stringify({ host: process.env.GH_HOST ?? null, repo: process.env.GH_REPO ?? null, ent: process.env.GH_ENTERPRISE_TOKEN ?? null }));`,
      );
      const adapter = createGithubCliAdapter({ ghCommand: gh.command, timeoutMs: 3_000, cacheTtlMs: 0 });
      const res = await adapter.readApi(REMOTE, "repos/{owner}/{repo}");
      expect(res).toEqual({ ok: true, data: { host: "github.com", repo: null, ent: null } });
    } finally {
      restoreEnvKey("GH_HOST", prevHost);
      restoreEnvKey("GH_REPO", prevRepo);
      restoreEnvKey("GH_ENTERPRISE_TOKEN", prevEnt);
    }
  });

  it("② classifies rate-limited HTTP 403 as failed instead of no_access", async () => {
    const gh = createFakeGh({
      exitCode: 1,
      stderr: "gh: API rate limit exceeded for user ID 1 (HTTP 403)\n",
    });
    const adapter = createGithubCliAdapter({ ghCommand: gh.command, timeoutMs: 3_000, cacheTtlMs: 0 });

    expect(await adapter.readApi(REMOTE, "repos/{owner}/{repo}/issues")).toEqual({
      ok: false,
      reason: "failed",
    });
    expect(await adapter.readJson(REMOTE, ["issue", "list", "--json", "number"])).toEqual({
      ok: false,
      reason: "failed",
    });
  });

  it("③ rejects unsafe readApi paths and ④ rejects non-allowlisted readJson subcommands without calling gh", async () => {
    const gh = createFakeGh({ stdout: "{}" });
    const adapter = createGithubCliAdapter({ ghCommand: gh.command, timeoutMs: 3_000, cacheTtlMs: 0 });

    for (const badPath of [
      "repos/{owner}/{repo}/../other/issues",
      "repos/{owner}/{repo}/%2e%2e/other/issues",
      "repos/{owner}/{repo}//issues",
      "https://evil.example/repos/{owner}/{repo}/issues",
      "repos/other/repo/issues",
    ]) {
      expect(await adapter.readApi(REMOTE, badPath)).toEqual({ ok: false, reason: "failed" });
    }
    for (const badArgs of [
      ["issue", "create", "--title", "x"],
      ["pr", "merge", "1"],
      ["workflow", "run", "ci.yml"],
      ["auth", "token"],
    ]) {
      expect(await adapter.readJson(REMOTE, badArgs)).toEqual({ ok: false, reason: "failed" });
    }
    expect(gh.calls()).toHaveLength(0);
  });
});

describe("PR #535 review round 1: cache isolation, dispose, and SIGKILL escalation", () => {
  it("⑤ isolates cached and concurrent single-flight data from caller mutations", async () => {
    const gh = createFakeGh({ stdout: JSON.stringify({ items: [{ number: 1, title: "orig" }] }) });
    const adapter = createGithubCliAdapter({ ghCommand: gh.command, timeoutMs: 3_000, cacheTtlMs: 10_000 });

    const [first, second] = await Promise.all([
      adapter.readApi(REMOTE, "repos/{owner}/{repo}/issues"),
      adapter.readApi(REMOTE, "repos/{owner}/{repo}/issues"),
    ]);
    expect(first.ok).toBe(true);
    expect(second.ok).toBe(true);
    const firstItems = first.ok && typeof first.data === "object" && first.data !== null && "items" in first.data && Array.isArray(first.data.items)
      ? first.data.items
      : [];
    firstItems.push({ number: 99, title: "mutated" });

    expect(second).toEqual({ ok: true, data: { items: [{ number: 1, title: "orig" }] } });
    const third = await adapter.readApi(REMOTE, "repos/{owner}/{repo}/issues");
    expect(third).toEqual({ ok: true, data: { items: [{ number: 1, title: "orig" }] } });
    expect(gh.calls()).toHaveLength(1);
  });

  it("⑦ dispose() terminates running gh processes and blocks subsequent reads", async () => {
    const gh = createFakeGh({ sleepMs: 60_000, stdout: "[]" });
    const adapter = createGithubCliAdapter({ ghCommand: gh.command, timeoutMs: 30_000, cacheTtlMs: 0 });

    const inflight = adapter.readJson(REMOTE, ["issue", "list", "--json", "number"]);
    await vi.waitFor(() => { expect(existsSync(gh.pidFile)).toBe(true); }, { timeout: 2_000 });
    const pid = Number(readFileSync(gh.pidFile, "utf8"));

    adapter.dispose();
    expect(await inflight).toEqual({ ok: false, reason: "failed" });
    await vi.waitFor(() => { expect(isProcessAlive(pid)).toBe(false); }, { timeout: 1_500 });

    expect(await adapter.readApi(REMOTE, "repos/{owner}/{repo}/issues")).toEqual({
      ok: false,
      reason: "failed",
    });
    expect(gh.calls()).toHaveLength(1);
  });

  it("⑦ escalates to SIGKILL when a timed-out gh process ignores SIGTERM", async () => {
    const gh = writeCustomFakeGh([
      `process.on("SIGTERM", () => {});`,
      `setTimeout(() => { process.stdout.write("[]"); }, 60_000);`,
    ].join("\n"));
    const adapter = createGithubCliAdapter({ ghCommand: gh.command, timeoutMs: 300, cacheTtlMs: 0 });

    const result = await adapter.readApi(REMOTE, "repos/{owner}/{repo}/issues");
    expect(result).toEqual({ ok: false, reason: "timeout" });
    expect(existsSync(gh.pidFile)).toBe(true);
    const pid = Number(readFileSync(gh.pidFile, "utf8"));
    await vi.waitFor(() => { expect(isProcessAlive(pid)).toBe(false); }, { timeout: 1_500 });
  });
});
