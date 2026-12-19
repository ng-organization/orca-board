import { execFileSync } from "node:child_process";
import { DatabaseSync } from "node:sqlite";
import { expect, vi } from "vitest";
import type { GithubReadResult } from "./adapters/github-cli-rules.ts";
import type { RunningServer, StartServerOptions } from "./index.ts";
import { callIssues } from "./testing/issues-api-test-fixture.ts";
import { describeGroups, groupOf, readAgents, type SeenAgents } from "./testing/project-other-group-test-fixture.ts";

// Shared setup for the "repository moved to a new remote" tests: which aliases are under test, how a project's
// remote is read back through the issues API (the board asks GitHub about `lookupRemoteRepo(project.id)`), how
// an `origin` is switched, and how stored AI records are made to look like ones written before the move.

/** One mapping "old remote -> new remote" and the repository URLs used with it. */
export interface AliasCase {
  readonly label: string;
  /** Extra `config.toml` text; empty when only the bundled defaults are in force. */
  readonly configToml: string;
  readonly oldUrl: string;
  /** The same old remote written another way (SSH vs HTTPS, other letter case). */
  readonly oldUrlAlt: string;
  /** The repository name the old remote gave the project (last URL segment). */
  readonly oldName: string;
  readonly newUrl: string;
  /** What `lookupRemoteRepo` must answer: the normalized new remote. */
  readonly canonical: string;
}

const CUSTOM_ALIASES_TOML = [
  "[projects.remote_aliases]",
  '"https://github.com/legacy-fixture-org/widget-tool" = "ssh://git@github.com/acme-fixture-labs/widget-tool-next.git"',
].join("\n");

export const ALIAS_CASES: readonly AliasCase[] = [
  {
    label: "bundled default ng-technology-llc -> ng-organization",
    configToml: "",
    oldUrl: "https://github.com/ng-technology-llc/orca-board.git",
    oldUrlAlt: "git@github.com:ng-technology-llc/orca-board.git",
    oldName: "orca-board",
    newUrl: "git@github.com:ng-organization/orca-board.git",
    canonical: "github.com/ng-organization/orca-board",
  },
  {
    label: "user config.toml alias",
    configToml: CUSTOM_ALIASES_TOML,
    oldUrl: "git@github.com:legacy-fixture-org/widget-tool.git",
    oldUrlAlt: "https://github.com/Legacy-Fixture-Org/widget-tool",
    oldName: "widget-tool",
    newUrl: "https://github.com/acme-fixture-labs/widget-tool-next.git",
    canonical: "github.com/acme-fixture-labs/widget-tool-next",
  },
];

type GithubAdapterFactory = NonNullable<StartServerOptions["createGithubCliAdapter"]>;

/** A stand-in for the backend's GitHub reader that records which remote every read was for. */
export interface GithubProbe {
  readonly remotes: string[];
  readonly factory: GithubAdapterFactory;
}

const EMPTY_LIST: GithubReadResult = { ok: true, data: [] };

export function githubProbe(): GithubProbe {
  const remotes: string[] = [];
  const factory: GithubAdapterFactory = () => ({
    readJson: (remote) => {
      remotes.push(remote);
      return Promise.resolve(EMPTY_LIST);
    },
    readApi: (remote) => {
      remotes.push(remote);
      return Promise.resolve(EMPTY_LIST);
    },
    dispose: () => undefined,
  });
  return { remotes, factory };
}

/** Lists the issues of `projectId` over HTTP and returns the distinct remotes the backend asked GitHub about. */
export async function remotesLookedUp(server: RunningServer, probe: GithubProbe, projectId: string): Promise<{
  readonly remotes: readonly string[];
  readonly reply: string;
}> {
  probe.remotes.length = 0;
  const reply = await callIssues(server, "list", { projectId });
  return { remotes: [...new Set(probe.remotes)], reply: `HTTP ${String(reply.status)} ${reply.text.slice(0, 300)}` };
}

const SETTLE = { timeout: 2_500, interval: 25 } as const;

/** Reads `/api/agents` until every one of `memberIds` sits in exactly one group of kind `kind`. */
export async function settledGroups(
  server: RunningServer,
  memberIds: readonly string[],
  kind = "remote_repo",
): Promise<SeenAgents> {
  return vi.waitFor(async () => {
    const seen = await readAgents(server);
    const where = describeGroups(seen).join(" ");
    for (const id of memberIds) {
      const group = groupOf(seen, id);
      expect(typeof group === "string" ? group : group.kind, `${id}: ${where}`).toBe(kind);
    }
    return seen;
  }, SETTLE);
}

/** The project id of the single group holding `memberId`. */
export function projectIdOf(seen: SeenAgents, memberId: string): string {
  const group = groupOf(seen, memberId);
  if (typeof group === "string") throw new Error(group);
  return group.id;
}

/** `git remote set-url origin <url>` in `repo`. */
export function setOrigin(repo: string, url: string): void {
  execFileSync("git", ["-C", repo, "remote", "set-url", "origin", url], { stdio: "ignore" });
}

/** With the backend stopped: points the stored AI records of `agentIds` at the remote project `projectId`. */
export function pointRecordsAt(dbFile: string, agentIds: readonly string[], projectId: string, projectName: string): void {
  const db = new DatabaseSync(dbFile);
  try {
    const update = db.prepare(
      "UPDATE agent_records SET last_project_id = ?, last_project_kind = 'remote_repo', last_project_name = ? WHERE agent_id = ?",
    );
    for (const agentId of agentIds) {
      const changed = Number(update.run(projectId, projectName, agentId).changes);
      if (changed !== 1) throw new Error(`no stored AI record for ${agentId}`);
    }
  } finally {
    db.close();
  }
}
