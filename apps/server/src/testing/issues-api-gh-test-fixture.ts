import { accessSync, chmodSync, constants, existsSync, mkdirSync, readFileSync, symlinkSync, renameSync, writeFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { delimiter, join } from "node:path";
import { parseJson } from "@orca-board/contract";
import { z } from "zod";

// A fake `gh` for the #533 tests (issues.list / issues.get, part of #426), put first on the backend's PATH. It answers
// `issue list`, `issue view`, `pr list`, `pr view` and REST `api` reads from one JSON file the test writes, prints
// only the `--json` fields asked for (like real gh), and logs every call (argv + pid) so tests can count them.

const REPO_SLUG = "acme/widgets";
const DAY_MS = 24 * 60 * 60 * 1_000;

interface FakeComment {
  readonly author: string;
  readonly createdAt: string;
  readonly body: string;
}

export interface FakeIssue {
  readonly number: number;
  readonly title: string;
  readonly state: "OPEN" | "CLOSED";
  readonly labels: readonly string[];
  readonly updatedAt: string;
  readonly closedAt: string | null;
  readonly body: string;
  readonly comments: readonly FakeComment[];
}

export interface FakePr {
  readonly number: number;
  readonly state: "OPEN" | "CLOSED" | "MERGED";
  readonly isDraft: boolean;
  /** Issue numbers (in the same repository) the PR says it closes. */
  readonly closes: readonly number[];
}

export type FakeGhMode = "ok" | "not_logged_in" | "no_access" | "timeout";

export interface FakeGhData {
  readonly mode: FakeGhMode;
  /** Mode "ok" only: gh waits this long before it answers (a slow but working gh, #553). */
  readonly delayMs?: number;
  readonly issues: readonly FakeIssue[];
  readonly prs: readonly FakePr[];
}

export function isoDaysAgo(days: number, nowMs = Date.now()): string {
  return new Date(nowMs - days * DAY_MS).toISOString().replace(/\.\d{3}Z$/u, "Z");
}

export function issueUrl(n: number): string {
  return `https://github.com/${REPO_SLUG}/issues/${String(n)}`;
}

export function prUrl(n: number): string {
  return `https://github.com/${REPO_SLUG}/pull/${String(n)}`;
}

export function openIssue(number: number, extra: Partial<FakeIssue> = {}): FakeIssue {
  return {
    number, title: `Issue title ${String(number)}`, state: "OPEN", labels: [], updatedAt: isoDaysAgo(1),
    closedAt: null, body: `Body of issue ${String(number)}`, comments: [], ...extra,
  };
}

export function closedIssue(number: number, closedDaysAgo: number, extra: Partial<FakeIssue> = {}): FakeIssue {
  const closedAt = isoDaysAgo(closedDaysAgo);
  return openIssue(number, { state: "CLOSED", closedAt, updatedAt: closedAt, ...extra });
}

const FAKE_GH_SOURCE = String.raw`
const { appendFileSync, readFileSync } = require("node:fs");
const { join } = require("node:path");
const dir = __dirname;
const argv = process.argv.slice(2);
appendFileSync(join(dir, "calls.jsonl"), JSON.stringify({ argv, pid: process.pid }) + "\n", "utf8");
const data = JSON.parse(readFileSync(join(dir, "data.json"), "utf8"));
const SLUG = data.slug;
const out = (value) => { process.stdout.write(JSON.stringify(value)); process.exitCode = 0; };
const fail = (code, stderr, stdout) => { if (stdout) process.stdout.write(stdout); process.stderr.write(stderr); process.exitCode = code; };
if (data.mode === "timeout") { setTimeout(() => {}, 600000); return; }
if (typeof data.delayMs === "number" && data.delayMs > 0) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, data.delayMs);
if (data.mode === "not_logged_in") {
  fail(4, "To get started with GitHub CLI, please run:  gh auth login\nAlternatively, populate the GH_TOKEN environment variable with a GitHub API authentication token.\n");
  return;
}
if (data.mode === "no_access") {
  fail(1, "GraphQL: Could not resolve to a Repository with the name '" + SLUG + "'. (repository)\n");
  return;
}
const flag = (name) => {
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === name) return argv[i + 1];
    if (argv[i].startsWith(name + "=")) return argv[i].slice(name.length + 1);
  }
  return undefined;
};
const positional = () => {
  const rest = argv.slice(2);
  for (let i = 0; i < rest.length; i += 1) {
    if (rest[i].startsWith("-")) { if (!rest[i].includes("=")) i += 1; continue; }
    return rest[i];
  }
  return undefined;
};
const issueUrl = (n) => "https://github.com/" + SLUG + "/issues/" + n;
const prUrl = (n) => "https://github.com/" + SLUG + "/pull/" + n;
const [owner, repo] = SLUG.split("/");
const ghIssue = (i) => ({
  number: i.number, title: i.title, url: issueUrl(i.number), state: i.state, stateReason: i.state === "CLOSED" ? "COMPLETED" : "",
  labels: i.labels.map((name, k) => ({ id: "LA_" + k, name, description: "", color: "ededed" })),
  updatedAt: i.updatedAt, createdAt: "2026-01-01T00:00:00Z", closedAt: i.closedAt, closed: i.state === "CLOSED",
  body: i.body, author: { login: "reporter", name: "", is_bot: false }, assignees: [], milestone: null,
  comments: i.comments.map((c, k) => ({ id: "IC_" + i.number + "_" + k, author: { login: c.author }, authorAssociation: "MEMBER", body: c.body, createdAt: c.createdAt, includesCreatedEdit: false, isMinimized: false, minimizedReason: "", reactionGroups: [], url: issueUrl(i.number) + "#issuecomment-" + k, viewerDidAuthor: false })),
});
const ghPr = (p) => ({
  number: p.number, title: "PR " + p.number, url: prUrl(p.number), state: p.state, isDraft: p.isDraft,
  headRefName: "feat/" + p.number, baseRefName: "main", updatedAt: "2026-01-02T00:00:00Z", createdAt: "2026-01-01T00:00:00Z",
  closingIssuesReferences: p.closes.map((n) => ({ id: "I_" + n, number: n, url: issueUrl(n), repository: { id: "R_1", name: repo, owner: { id: "O_1", login: owner } } })),
});
const pick = (obj) => {
  const fields = flag("--json");
  if (fields === undefined) return obj;
  const outObj = {};
  for (const f of fields.split(",")) if (f in obj) outObj[f] = obj[f];
  return outObj;
};
const byState = (items, wanted, isPr) => {
  const s = (wanted || "open").toLowerCase();
  if (s === "all") return items;
  if (s === "open") return items.filter((x) => x.state === "OPEN");
  if (s === "merged") return items.filter((x) => x.state === "MERGED");
  return items.filter((x) => (isPr ? x.state !== "OPEN" : x.state === "CLOSED"));
};
const bySearch = (items) => {
  const q = flag("--search") || "";
  const m = /closed:(>=?)(\d{4}-\d{2}-\d{2}\S*)/u.exec(q);
  let rest = items;
  if (m) {
    const t = Date.parse(m[2]);
    rest = rest.filter((x) => x.closedAt !== null && (m[1] === ">=" ? Date.parse(x.closedAt) >= t : Date.parse(x.closedAt) > t));
  }
  if (/\bis:open\b/u.test(q)) rest = rest.filter((x) => x.state === "OPEN");
  if (/\bis:closed\b/u.test(q)) rest = rest.filter((x) => x.state !== "OPEN");
  return rest;
};
const limit = (items) => items.slice(0, Number(flag("--limit") || flag("-L") || 30));
const cmd = argv[0] + " " + argv[1];
if (cmd === "issue list") { out(limit(bySearch(byState(data.issues, flag("--state") || flag("-s"), false))).map(ghIssue).map(pick)); return; }
if (cmd === "pr list") { out(limit(bySearch(byState(data.prs, flag("--state") || flag("-s"), true))).map(ghPr).map(pick)); return; }
if (cmd === "issue view" || cmd === "pr view") {
  const n = Number(String(positional() || "").replace(/^#/u, "").split("/").pop());
  const list = cmd === "issue view" ? data.issues : data.prs;
  const found = list.find((x) => x.number === n);
  if (!found) { fail(1, "GraphQL: Could not resolve to an issue or pull request with the number of " + n + ". (repository.issue)\n"); return; }
  out(pick(cmd === "issue view" ? ghIssue(found) : ghPr(found)));
  return;
}
if (argv[0] === "api") {
  const raw = argv.filter((a, i) => i > 0 && !a.startsWith("-") && !["GET", "get"].includes(a) && argv[i - 1] !== "--method" && argv[i - 1] !== "-X").pop() || "";
  const [path, query = ""] = raw.replace(/^\/+/u, "").split("?");
  const params = new URLSearchParams(query);
  const base = "repos/" + SLUG;
  const restIssue = (i) => ({ number: i.number, title: i.title, html_url: issueUrl(i.number), state: i.state.toLowerCase(), labels: i.labels.map((name) => ({ name })), updated_at: i.updatedAt, closed_at: i.closedAt, body: i.body, user: { login: "reporter" }, comments: i.comments.length });
  const restPr = (p) => ({ number: p.number, html_url: prUrl(p.number), state: p.state === "OPEN" ? "open" : "closed", draft: p.isDraft, merged_at: p.state === "MERGED" ? "2026-01-03T00:00:00Z" : null, body: p.closes.map((n) => "Closes #" + n).join("\n") });
  let m;
  if (path === base + "/issues") {
    const st = params.get("state") || "open";
    const since = params.get("since");
    let items = st === "all" ? data.issues : data.issues.filter((i) => i.state === (st === "open" ? "OPEN" : "CLOSED"));
    if (since) items = items.filter((i) => Date.parse(i.updatedAt) >= Date.parse(since));
    out(items.map(restIssue)); return;
  }
  if ((m = new RegExp("^" + base + "/issues/(\\d+)$", "u").exec(path))) {
    const i = data.issues.find((x) => x.number === Number(m[1]));
    if (!i) { fail(1, "gh: Not Found (HTTP 404)\n", '{"message":"Not Found","status":"404"}'); return; }
    out(restIssue(i)); return;
  }
  if ((m = new RegExp("^" + base + "/issues/(\\d+)/comments$", "u").exec(path))) {
    const i = data.issues.find((x) => x.number === Number(m[1]));
    if (!i) { fail(1, "gh: Not Found (HTTP 404)\n", '{"message":"Not Found","status":"404"}'); return; }
    out(i.comments.map((c, k) => ({ id: k, user: { login: c.author }, created_at: c.createdAt, body: c.body }))); return;
  }
  if (path === base + "/pulls") {
    const st = params.get("state") || "open";
    out(data.prs.filter((p) => st === "all" || (st === "open" ? p.state === "OPEN" : p.state !== "OPEN")).map(restPr)); return;
  }
  fail(1, "gh: Not Found (HTTP 404)\n", '{"message":"Not Found","status":"404"}');
  return;
}
fail(1, "unknown command for fake gh: " + argv.join(" ") + "\n");
`;

interface GhCall {
  readonly argv: readonly string[];
  readonly pid: number;
}

const GhCallSchema = z.object({ argv: z.array(z.string()), pid: z.number() });

export interface FakeGhBin {
  /** Folder put first on PATH; holds `gh` unless the test is "gh not installed". */
  readonly binDir: string;
  /** PATH for the backend: `binDir`, then the original PATH without any folder that has a real `gh`. */
  readonly path: string;
  setData(data: FakeGhData): void;
  calls(): GhCall[];
}

function isExecutable(file: string): boolean {
  try {
    accessSync(file, constants.X_OK);
    return true;
  } catch (err: unknown) {
    if (err instanceof Error && "code" in err && (err.code === "ENOENT" || err.code === "EACCES" || err.code === "ENOTDIR")) return false;
    throw err;
  }
}

/** Writes the fake gh (or, with `installed: false`, nothing named gh) and the PATH that uses it. */
export function writeFakeGhBin(root: string, options: { readonly installed: boolean }): FakeGhBin {
  const binDir = join(root, "fake-gh-bin");
  mkdirSync(binDir, { recursive: true });
  const original = (process.env["PATH"] ?? "").split(delimiter).filter((dir) => dir.length > 0);
  const realGit = execFileSync("sh", ["-c", "command -v git"], { encoding: "utf8" }).trim();
  // Folders holding a real gh are dropped; git must stay reachable for the project lookup.
  if (realGit.length > 0 && !existsSync(join(binDir, "git"))) symlinkSync(realGit, join(binDir, "git"));
  if (options.installed) {
    const ghPath = join(binDir, "gh");
    const ghTmp = `${ghPath}.${String(process.pid)}.tmp`;
    writeFileSync(ghTmp, `#!${process.execPath}\n${FAKE_GH_SOURCE}`, { encoding: "utf8", mode: 0o755 });
    chmodSync(ghTmp, 0o755);
    renameSync(ghTmp, ghPath);
  }
  const path = [binDir, ...original.filter((dir) => !isExecutable(join(dir, "gh")))].join(delimiter);
  const logFile = join(binDir, "calls.jsonl");
  return {
    binDir,
    path,
    setData: (data) => {
      writeFileSync(join(binDir, "data.json"), JSON.stringify({ ...data, slug: REPO_SLUG }), "utf8");
    },
    calls: () =>
      existsSync(logFile)
        ? readFileSync(logFile, "utf8").split("\n").filter((l) => l.length > 0).map((l) => parseJson(l, GhCallSchema))
        : [],
  };
}
