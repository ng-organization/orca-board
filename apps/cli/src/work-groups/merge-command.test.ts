import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
import { createDefaultCliDeps, runOrcaCli } from "../index.ts";
import { CLI_EXIT_CODES } from "../shared/exit-codes.ts";

const GROUP = "wg-1056-abc123";
const OWNER_TOKEN = "owner_token_0123456789abcdef0123456789abcdef";
const HEAD = "1f0e2d3c4b5a69788796a5b4c3d2e1f00a1b2c3d";
const MERGE_PATH = `/api/work-groups/${GROUP}/merge`;

const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => {
  while (cleanups.length > 0) await cleanups.pop()?.();
});

async function runMergeCli(argv: readonly string[], status: "waiting" | "merged") {
  const dir = await mkdtemp(join(tmpdir(), "orca-merge-cmd-"));
  cleanups.push(() => rm(dir, { recursive: true, force: true }));
  await mkdir(join(dir, "config"), { recursive: true });
  await mkdir(join(dir, "home"), { recursive: true });
  await writeFile(join(dir, "config", "owner-credential.json"), `${JSON.stringify({ token: OWNER_TOKEN })}\n`, { mode: 0o600 });
  const stdout: string[] = [];
  const stderr: string[] = [];
  const fetchImpl = (request: Request): Promise<Response> => {
    const { pathname } = new URL(request.url);
    const body = request.method === "POST" && pathname === MERGE_PATH
      ? {
          groupId: GROUP, prNumber: 42, prUrl: "https://github.com/acme/widgets/pull/42",
          repoSlug: "acme/widgets", headCommit: HEAD, method: "merge_queue",
          status, enqueued: true, inboxSeq: null, failedChecks: [], summary: `PR #42 ${status}`,
        }
      : { code: "NOT_FOUND" };
    return Promise.resolve(new Response(JSON.stringify(body), {
      status: request.method === "POST" && pathname === MERGE_PATH ? 200 : 404,
      headers: { "content-type": "application/json" },
    }));
  };
  const code = await runOrcaCli(argv, createDefaultCliDeps({
    env: { ORCA_HOME: dir, HC_SESSION: "orca-merge-cmd-unit" },
    homeDir: join(dir, "home"),
    realHomeDir: join(dir, "home"),
    fetchImpl,
    writeStdout: (t) => { stdout.push(t); },
    writeStderr: (t) => { stderr.push(t); },
  }));
  return { code, stdout: stdout.join(""), stderr: stderr.join("") };
}

it("exits non-zero when wait is true (or defaulted) and backend returns interrupted waiting status", async () => {
  for (const form of [["work-groups", "merge"], ["work-group", "merge"]] as const) {
    const defaulted = await runMergeCli([...form, "--input-json", JSON.stringify({ groupId: GROUP, pr: 42 })], "waiting");
    expect(defaulted.code).toBe(CLI_EXIT_CODES.ERROR);
    expect(defaulted.stdout).toContain('"waiting"');

    const explicitWait = await runMergeCli([...form, "--input-json", JSON.stringify({ groupId: GROUP, pr: 42, wait: true })], "waiting");
    expect(explicitWait.code).toBe(CLI_EXIT_CODES.ERROR);
    expect(explicitWait.stdout).toContain('"waiting"');
  }
});

it("exits 0 only when wait: false returns waiting or when status is merged", async () => {
  const noWait = await runMergeCli(["work-group", "merge", "--input-json", JSON.stringify({ groupId: GROUP, pr: 42, wait: false })], "waiting");
  expect(noWait.code).toBe(CLI_EXIT_CODES.OK);
  const merged = await runMergeCli(["work-group", "merge", "--input-json", JSON.stringify({ groupId: GROUP, pr: 42, wait: true })], "merged");
  expect(merged.code).toBe(CLI_EXIT_CODES.OK);
});
