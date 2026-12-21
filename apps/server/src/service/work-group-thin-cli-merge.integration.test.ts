import { execFile } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
import { buildThinOrcaCliScript } from "./work-group-thin-cli.ts";

const GROUP = "wg-1056-abc123";
const cleanups: (() => void | Promise<void>)[] = [];

afterEach(async () => {
  while (cleanups.length > 0) await cleanups.pop()?.();
});

async function startWaitingStub(): Promise<string> {
  const server: Server = createServer((req, res) => {
    const okPath = req.method === "POST" && req.url === `/api/work-groups/${GROUP}/merge`;
    res.writeHead(okPath ? 200 : 404, { "content-type": "application/json" });
    res.end(JSON.stringify({
      groupId: GROUP,
      prNumber: 42,
      prUrl: "https://github.com/acme/widgets/pull/42",
      repoSlug: "acme/widgets",
      headCommit: "1f0e2d3c4b5a69788796a5b4c3d2e1f00a1b2c3d",
      method: "merge_queue",
      status: "waiting",
      enqueued: true,
      inboxSeq: null,
      failedChecks: [],
      summary: "PR #42 waiting",
    }));
  });
  await new Promise<void>((resolve) => { server.listen(0, "127.0.0.1", () => { resolve(); }); });
  cleanups.push(() => new Promise<void>((resolve) => { server.close(() => { resolve(); }); }));
  const addr = server.address();
  if (addr === null || typeof addr === "string") throw new Error("unexpected address");
  return `http://127.0.0.1:${String(addr.port)}/api`;
}

function runThin(apiUrl: string, args: readonly string[]): Promise<{ readonly code: number; readonly stdout: string }> {
  const dir = mkdtempSync(join(tmpdir(), "orca-thin-merge-"));
  cleanups.push(() => { rmSync(dir, { recursive: true, force: true }); });
  const script = join(dir, "orca");
  writeFileSync(script, buildThinOrcaCliScript(), { mode: 0o700 });
  const tokenFile = join(dir, "token.json");
  writeFileSync(tokenFile, JSON.stringify({ token: "tok", backendUrl: apiUrl }), { mode: 0o600 });
  const env = { PATH: "/usr/bin:/bin", HOME: dir, ORCA_TOKEN_FILE: tokenFile, ORCA_API_URL: apiUrl, ORCA_WORK_GROUP_ID: GROUP };
  return new Promise((done) => {
    execFile(process.execPath, [script, ...args], { env, timeout: 4_000 }, (err, stdout) => {
      done({ code: err === null ? 0 : typeof err.code === "number" ? err.code : 1, stdout });
    });
  });
}

it("thin-cli exits non-zero when waiting is returned without --no-wait, and exits 0 with --no-wait", async () => {
  const apiUrl = await startWaitingStub();
  const interrupted = await runThin(apiUrl, ["work-group", "merge", "--group-id", GROUP, "--pr", "42"]);
  expect(interrupted.code).not.toBe(0);
  expect(interrupted.stdout).toContain('"waiting"');

  const asyncMode = await runThin(apiUrl, ["work-group", "merge", "--group-id", GROUP, "--pr", "42", "--no-wait"]);
  expect(asyncMode.code).toBe(0);
  expect(asyncMode.stdout).toContain('"waiting"');
});
