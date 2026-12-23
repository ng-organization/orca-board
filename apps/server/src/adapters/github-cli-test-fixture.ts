import { chmodSync, existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, isAbsolute, join } from "node:path";
import { parseJson } from "@orca-board/contract";
import { z } from "zod";

const FAKE_GH_DIR_PREFIX = "orca-fake-gh-";

export interface FakeGhBehavior {
  readonly stdout?: string;
  readonly stderr?: string;
  readonly exitCode?: number;
  /** Keep running this long before answering (used to trigger the adapter timeout). */
  readonly sleepMs?: number;
}

const FakeGhCallSchema = z.object({ argv: z.array(z.string()), ghRepoEnv: z.string().nullable() });
export type FakeGhCall = z.infer<typeof FakeGhCallSchema>;

export interface FakeGh {
  readonly root: string;
  readonly command: string;
  readonly pidFile: string;
  calls(): FakeGhCall[];
  dispose(): void;
  [Symbol.dispose](): void;
}

/**
 * Writes an executable fake `gh` that records each invocation (argv + GH_REPO)
 * to a JSONL log, writes its own pid, then prints the configured output and exits.
 */
export function writeFakeGh(behavior: FakeGhBehavior): FakeGh {
  const root = realpathSync(mkdtempSync(join(tmpdir(), FAKE_GH_DIR_PREFIX)));
  const command = join(root, "gh");
  const logFile = join(root, "calls.jsonl");
  const pidFile = join(root, "gh.pid");
  const source = [
    `#!${process.execPath}`,
    `const { appendFileSync, renameSync, writeFileSync } = require("node:fs");`,
    `const temp = ${JSON.stringify(pidFile)} + "." + process.pid + ".tmp";`,
    `writeFileSync(temp, String(process.pid), "utf8");`,
    `renameSync(temp, ${JSON.stringify(pidFile)});`,
    `appendFileSync(${JSON.stringify(logFile)}, JSON.stringify({ argv: process.argv.slice(2), ghRepoEnv: process.env.GH_REPO ?? null }) + "\\n", "utf8");`,
    `const behavior = ${JSON.stringify(behavior)};`,
    `const finish = () => {`,
    `  if (behavior.stdout) process.stdout.write(behavior.stdout);`,
    `  if (behavior.stderr) process.stderr.write(behavior.stderr);`,
    `  process.exitCode = behavior.exitCode ?? 0;`,
    `};`,
    `if (behavior.sleepMs) { setTimeout(finish, behavior.sleepMs); } else { finish(); }`,
  ].join("\n");
  writeFileSync(command, source, { encoding: "utf8", mode: 0o755 });
  chmodSync(command, 0o755);
  const dispose = (): void => {
    if (!isAbsolute(root) || !basename(root).startsWith(FAKE_GH_DIR_PREFIX)) {
      return;
    }
    rmSync(root, { recursive: true, force: true });
  };
  return {
    root,
    command,
    pidFile,
    calls: () =>
      existsSync(logFile)
        ? readFileSync(logFile, "utf8")
            .split("\n")
            .filter((line) => line.length > 0)
            .map((line) => parseJson(line, FakeGhCallSchema))
        : [],
    dispose,
    [Symbol.dispose]: dispose,
  };
}

/** Real gh 2.x output when no credential is configured (exit code 4 = "authentication required", see `gh help exit-codes`). */
export const GH_NOT_LOGGED_IN: FakeGhBehavior = {
  exitCode: 4,
  stderr:
    "To get started with GitHub CLI, please run:  gh auth login\nAlternatively, populate the GH_TOKEN environment variable with a GitHub API authentication token.\n",
};

/** Real `gh api repos/<missing>/<repo>` output. */
export const GH_API_NOT_FOUND: FakeGhBehavior = {
  exitCode: 1,
  stdout: `{"message":"Not Found","documentation_url":"https://docs.github.com/rest/repos/repos#get-a-repository","status":"404"}`,
  stderr: "gh: Not Found (HTTP 404)\n",
};

/** Real `gh api` output for a token without access. */
export const GH_API_FORBIDDEN: FakeGhBehavior = {
  exitCode: 1,
  stdout: `{"message":"Resource not accessible by integration","documentation_url":"https://docs.github.com/rest","status":"403"}`,
  stderr: "gh: Resource not accessible by integration (HTTP 403)\n",
};

/** Real `gh issue list --repo <missing>/<repo>` output. */
export const GH_REPO_NOT_RESOLVED: FakeGhBehavior = {
  exitCode: 1,
  stderr: "GraphQL: Could not resolve to a Repository with the name 'acme/widgets'. (repository)\n",
};
