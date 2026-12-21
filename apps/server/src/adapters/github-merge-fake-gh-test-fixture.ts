import { chmodSync, existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseJson } from "@orca-board/contract";
import { z } from "zod";

export const MERGE_REMOTE = "github.com/acme/widgets";
export const MERGE_REPO_SLUG = "acme/widgets";
export const MERGE_PR = 42;
export const MERGE_PR_URL = `https://github.com/${MERGE_REPO_SLUG}/pull/${String(MERGE_PR)}`;
export const HEAD_SHA = "1f0e2d3c4b5a69788796a5b4c3d2e1f00a1b2c3d";
export const STALE_SHA = "9a8b7c6d5e4f30211203f4e5d6c7b8a99f8e7d6c";

export interface ScriptedReply {
  readonly stdout?: string;
  readonly stderr?: string;
  readonly exitCode?: number;
}

/**
 * Replies per gh subcommand. Each list is consumed in call order and its last
 * entry repeats. `merge` defaults to a successful exit; any other unlisted call
 * (including `gh pr checks` without `checks`) fails loudly.
 */
export interface ScriptedGhPlan {
  readonly graphql: readonly ScriptedReply[];
  readonly merge?: readonly ScriptedReply[];
  readonly checks?: readonly ScriptedReply[];
}

export interface ScriptedGh {
  readonly command: string;
  graphqlCalls(): readonly (readonly string[])[];
  mergeCalls(): readonly (readonly string[])[];
}

const ArgvSchema = z.array(z.string());
const scriptedRoots: string[] = [];

export function cleanupScriptedGh(): void {
  for (const root of scriptedRoots.splice(0)) rmSync(root, { recursive: true, force: true });
}

function scriptSource(plan: ScriptedGhPlan, logFile: string, counterPrefix: string): string {
  return [
    `#!${process.execPath}`,
    `const fs = require("node:fs");`,
    `const argv = process.argv.slice(2);`,
    `fs.appendFileSync(${JSON.stringify(logFile)}, JSON.stringify(argv) + "\\n", "utf8");`,
    `const plan = ${JSON.stringify(plan)};`,
    `const kind = argv[0] === "api" && argv.includes("graphql") ? "graphql"`,
    `  : argv[0] === "pr" && (argv[1] === "merge" || argv[1] === "checks") ? argv[1] : "other";`,
    `const fallback = kind === "merge" ? [{ exitCode: 0 }]`,
    `  : [{ exitCode: 1, stderr: "fake gh: unexpected call: " + argv.join(" ") + "\\n" }];`,
    `const replies = plan[kind] ?? fallback;`,
    `const counter = ${JSON.stringify(counterPrefix)} + kind;`,
    `const seen = fs.existsSync(counter) ? Number(fs.readFileSync(counter, "utf8")) : 0;`,
    `fs.writeFileSync(counter, String(seen + 1), "utf8");`,
    `const reply = replies[Math.min(seen, replies.length - 1)];`,
    `if (reply.stdout) process.stdout.write(reply.stdout);`,
    `if (reply.stderr) process.stderr.write(reply.stderr);`,
    `process.exitCode = reply.exitCode ?? 0;`,
  ].join("\n");
}

/** Writes an executable fake `gh` that answers from `plan` and logs every argv to a JSONL file. */
export function writeScriptedGh(plan: ScriptedGhPlan): ScriptedGh {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "orca-merge-gh-")));
  scriptedRoots.push(root);
  const command = join(root, "gh");
  const logFile = join(root, "argv.jsonl");
  writeFileSync(command, scriptSource(plan, logFile, join(root, "seen-")), { encoding: "utf8", mode: 0o755 });
  chmodSync(command, 0o755);
  const calls = (): readonly (readonly string[])[] =>
    existsSync(logFile)
      ? readFileSync(logFile, "utf8")
          .split("\n")
          .filter((line) => line.length > 0)
          .map((line) => parseJson(line, ArgvSchema))
      : [];
  return {
    command,
    graphqlCalls: () => calls().filter((argv) => argv[0] === "api" && argv.includes("graphql")),
    mergeCalls: () => calls().filter((argv) => argv[0] === "pr" && argv[1] === "merge"),
  };
}

export type RollupNode =
  | {
      readonly __typename: "CheckRun";
      readonly name: string;
      readonly status: string;
      readonly conclusion: string | null;
      readonly detailsUrl: string | null;
    }
  | {
      readonly __typename: "StatusContext";
      readonly context: string;
      readonly state: string;
      readonly targetUrl: string | null;
    };

export function checkRun(name: string, conclusion: string | null): RollupNode {
  return {
    __typename: "CheckRun",
    name,
    status: conclusion === null ? "IN_PROGRESS" : "COMPLETED",
    conclusion,
    detailsUrl: `https://github.com/${MERGE_REPO_SLUG}/actions/runs/7001/job/${name}`,
  };
}

export function statusContext(context: string, state: string, targetUrl: string | null): RollupNode {
  return { __typename: "StatusContext", context, state, targetUrl };
}

export interface PrStateFixture {
  readonly state?: "OPEN" | "MERGED" | "CLOSED";
  readonly headRefOid?: string;
  readonly requiresMergeQueue?: boolean;
  readonly autoMergeAllowed?: boolean;
  readonly isInMergeQueue?: boolean;
  readonly autoMergeEnabled?: boolean;
  /** `statusCheckRollup.state`; `null` drops the rollup entirely. */
  readonly rollupState: string | null;
  readonly checks?: readonly RollupNode[];
}

/** A successful `gh api graphql` reply using GitHub's own field names (no aliases). */
export function graphqlReply(fixture: PrStateFixture): ScriptedReply {
  const headRefOid = fixture.headRefOid ?? HEAD_SHA;
  const queue =
    fixture.requiresMergeQueue === true
      ? { id: "MQ_kwDOAcmeWidgets", url: `https://github.com/${MERGE_REPO_SLUG}/queue/main` }
      : null;
  const rollup =
    fixture.rollupState === null
      ? null
      : { state: fixture.rollupState, contexts: { nodes: fixture.checks ?? [] } };
  const inQueue = fixture.isInMergeQueue === true;
  const pullRequest = {
    number: MERGE_PR,
    url: MERGE_PR_URL,
    state: fixture.state ?? "OPEN",
    headRefOid,
    baseRefName: "main",
    baseRef: { name: "main", branchProtectionRule: queue === null ? null : { requiresMergeQueue: true } },
    isInMergeQueue: inQueue,
    mergeQueueEntry: inQueue ? { state: "QUEUED", position: 1 } : null,
    autoMergeRequest:
      fixture.autoMergeEnabled === true ? { enabledAt: "2026-12-20T08:00:00Z", mergeMethod: "SQUASH" } : null,
    mergeQueue: queue,
    statusCheckRollup: rollup,
    commits: { nodes: [{ commit: { oid: headRefOid, statusCheckRollup: rollup } }] },
  };
  const repository = {
    allowRebaseMerge: true,
    allowSquashMerge: true,
    allowMergeCommit: true,
    autoMergeAllowed: fixture.autoMergeAllowed ?? true,
    mergeQueue: queue,
    pullRequest,
  };
  return { exitCode: 0, stdout: JSON.stringify({ data: { repository } }) };
}
