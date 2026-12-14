import { join } from "node:path";
import { API_PREFIX, CONTRACT_VERSION, CONTRACT_VERSION_HEADER, parseJson } from "@orca-board/contract";
import { expect, vi } from "vitest";
import { z } from "zod";
import type { RunningServer } from "../index.ts";
import { findIssuesProcedure, rec, type ApiReply } from "./issues-api-answer-test-fixture.ts";
import { writeFakeGhBin, type FakeGhBin, type FakeGhData } from "./issues-api-gh-test-fixture.ts";
import type { CoreTerminalSpec } from "./project-other-group-core-test-fixture.ts";
import { makeFolder, makeRepo, withOtherGroupEnv, type EnvOptions, type OtherGroupEnv } from "./project-other-group-test-fixture.ts";

// Shared setup for the #533 tests (issues.list / issues.get, part of #426): a backend in this process on a fake
// herdr-core (the #434 fixture) whose `gh` is the fake one (issues-api-gh-test-fixture.ts), and calls to the two
// procedures with the method and path the contract declares.

const ORIGIN = "https://github.com/acme/widgets.git";
const OTHER_ORIGIN = "https://github.com/acme/gadgets.git";

// ───────── board: terminals and projects ─────────

export interface GroupMember {
  readonly address: string;
  readonly kind: "claude" | "shell";
  readonly group: string;
  readonly waiting?: boolean;
  /** Which repository the terminal works in: the GitHub repo under test (default), another GitHub repo, a local repo, or a loose folder. */
  readonly where?: "repo" | "other_repo" | "local_repo" | "loose";
  /** Remote herdr-core machine name when the terminal runs on another machine (default: local m1). */
  readonly machine?: string;
}

export interface IssuesEnv {
  readonly env: OtherGroupEnv;
  readonly server: RunningServer;
  readonly gh: FakeGhBin;
  /** Project ids as /api/agents reports them. */
  readonly projectIds: { readonly repo: string; readonly otherRepo: string; readonly localRepo: string; readonly other: string };
  /** Board id of the terminal at `address`. */
  readonly idOf: (address: string) => string;
}

const AgentsSchema = z.object({
  projects: z.array(z.object({
    kind: z.string(),
    id: z.string().nullable().optional(),
    agents: z.array(z.object({ id: z.string(), name: z.string(), status: z.string() })).optional(),
    terminals: z.array(z.object({ id: z.string(), name: z.string() })).optional(),
  })),
});

// ───────── 按实现对齐：只改这一节 ─────────
/**
 * Extra `config.toml` text that shortens the backend's gh timeout, used only by the timeout test (#533 第 6 条),
 * which must finish inside the e2e limit (20 s). Leave empty when the default gh timeout is already well under 15 s.
 */
export const SHORT_GH_TIMEOUT_TOML = "";
// ─────────────────────────────────────────

export interface IssuesEnvOptions {
  readonly members: readonly GroupMember[];
  readonly data: FakeGhData;
  readonly ghInstalled?: boolean;
  readonly configToml?: string;
  /** More startup options for the backend (e.g. the gh timeout the caller passes in, #553). */
  readonly startOptions?: EnvOptions["startOptions"];
}

function specOf(dirs: Record<NonNullable<GroupMember["where"]>, string>, member: GroupMember): CoreTerminalSpec {
  const address = member.machine !== undefined ? `${member.machine}/${member.address}` : member.address;
  const base = {
    address, name: `${member.kind}-${member.address}`, kind: member.kind,
    cwd: dirs[member.where ?? "repo"], parent: null, labels: { group: member.group },
  };
  return member.waiting === true ? { ...base, reportedState: "blocked" } : base;
}

type SeenItems = Map<string, { readonly id: string; readonly project: string; readonly kind: string }>;

/** Reads /api/agents until every terminal of `all` is listed and the four anchor AIs sit in the expected kinds of project. */
async function waitForBoard(server: RunningServer, all: readonly GroupMember[]): Promise<SeenItems> {
  const seen: SeenItems = new Map();
  await vi.waitFor(async () => {
    const res = await fetch(`${server.baseUrl}${API_PREFIX}/agents`, { headers: ownerHeaders(server) });
    const listed = parseJson(await res.text(), AgentsSchema);
    seen.clear();
    for (const p of listed.projects) {
      for (const item of [...(p.agents ?? []), ...(p.terminals ?? [])]) {
        seen.set(item.name, { id: item.id, project: p.id ?? p.kind, kind: p.kind });
      }
    }
    for (const m of all) expect(seen.has(`${m.kind}-${m.address}`), `terminal ${m.address} listed`).toBe(true);
    expect(seen.get("claude-t90")?.kind).toBe("remote_repo");
    expect(seen.get("claude-t91")?.kind).toBe("remote_repo");
    expect(seen.get("claude-t92")?.kind).toBe("local");
    expect(seen.get("claude-t93")?.kind).toBe("other");
  }, { timeout: 4_000, interval: 25 });
  return seen;
}

/**
 * Runs `body` with a backend whose board holds `members` (plus one plain AI in each kind of project, so every
 * project exists) and whose `gh` is the fake one. Waits until every terminal is listed in its project.
 */
export async function withIssuesEnv(options: IssuesEnvOptions, body: (ctx: IssuesEnv) => Promise<void>): Promise<void> {
  const anchors: GroupMember[] = [
    { address: "t90", kind: "claude", group: "", where: "repo" },
    { address: "t91", kind: "claude", group: "", where: "other_repo" },
    { address: "t92", kind: "claude", group: "", where: "local_repo" },
    { address: "t93", kind: "claude", group: "", where: "loose" },
  ];
  const all = [...anchors, ...options.members];
  const machines: Record<string, "connected"> = {};
  for (const m of all) if (m.machine !== undefined) machines[m.machine] = "connected";
  let gh: FakeGhBin | null = null;
  await withOtherGroupEnv({
    machines,
    ...(options.configToml !== undefined ? { configToml: options.configToml } : {}),
    ...(options.startOptions !== undefined ? { startOptions: options.startOptions } : {}),
    layout: (root) => {
      const dirs = {
        repo: makeRepo(join(root, "work", "widgets"), ORIGIN),
        other_repo: makeRepo(join(root, "work", "gadgets"), OTHER_ORIGIN),
        local_repo: makeRepo(join(root, "work", "local-only"), null),
        loose: makeFolder(join(root, "loose", "plain")),
      };
      return all.map((m) => {
        const spec = specOf(dirs, m);
        return m.group === "" ? { ...spec, labels: {} } : spec;
      });
    },
  }, async (env) => {
    gh = writeFakeGhBin(env.root, { installed: options.ghInstalled ?? true });
    gh.setData(options.data);
    vi.stubEnv("PATH", gh.path);
    try {
      const server = await env.boot();
      const seen = await waitForBoard(server, all);
      const projectOf = (name: string): string => seen.get(name)?.project ?? "";
      const fakeGh = gh;
      await body({
        env, server, gh: fakeGh,
        projectIds: {
          repo: projectOf("claude-t90"), otherRepo: projectOf("claude-t91"),
          localRepo: projectOf("claude-t92"), other: projectOf("claude-t93"),
        },
        idOf: (address) => {
          const found = seen.get(`claude-${address}`) ?? seen.get(`shell-${address}`);
          if (found === undefined) throw new Error(`no board item for ${address}`);
          return found.id;
        },
      });
    } finally {
      vi.unstubAllEnvs();
    }
  });
}

// ───────── calling issues.list / issues.get ─────────

function ownerHeaders(server: RunningServer): Record<string, string> {
  return { [CONTRACT_VERSION_HEADER]: CONTRACT_VERSION, authorization: `Bearer ${server.ownerToken}` };
}

/** The reply body as JSON, or a note saying it was not JSON (e.g. an HTML error page). */
function parseReply(text: string): unknown {
  try {
    return parseJson(text, z.unknown());
  } catch (err: unknown) {
    if (err instanceof SyntaxError) return { notJson: err.message };
    throw err;
  }
}

/** Calls `issues.<name>` over HTTP with the method and path the contract declares; `token` null = no credential. */
export async function callIssues(
  server: RunningServer,
  name: "list" | "get",
  input: Readonly<Record<string, string | number>>,
  token: string | null = server.ownerToken,
): Promise<ApiReply> {
  const route = rec(rec(findIssuesProcedure(name)["~orpc"])["route"]);
  const method = typeof route["method"] === "string" ? route["method"] : "POST";
  let path = typeof route["path"] === "string" ? route["path"] : `/issues/${name}`;
  const rest: Record<string, string | number> = {};
  for (const [key, value] of Object.entries(input)) {
    const slot = `{${key}}`;
    if (path.includes(slot)) path = path.replace(slot, encodeURIComponent(String(value)));
    else rest[key] = value;
  }
  const headers: Record<string, string> = { [CONTRACT_VERSION_HEADER]: CONTRACT_VERSION };
  if (token !== null) headers["authorization"] = `Bearer ${token}`;
  let url = `${server.baseUrl}${API_PREFIX}${path}`;
  const init: RequestInit = { method, headers };
  if (method === "GET" || method === "DELETE") {
    const qs = new URLSearchParams(Object.entries(rest).map(([k, v]) => [k, String(v)])).toString();
    if (qs.length > 0) url += `?${qs}`;
  } else {
    headers["content-type"] = "application/json";
    init.body = JSON.stringify(rest);
  }
  const res = await fetch(url, init);
  const text = await res.text();
  return { status: res.status, text, json: parseReply(text) };
}
