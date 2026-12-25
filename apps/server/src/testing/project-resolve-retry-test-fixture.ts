import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, writeFileSync } from "node:fs";
import { delimiter, join } from "node:path";
import { parseJson } from "@orca-board/contract";
import { vi } from "vitest";
import { z } from "zod";
import { fakeHcExecWireResult, type FakeHcExecWireResult } from "../adapters/herdr-exec-test-fixture.ts";
import { API_PREFIX, type RunningServer } from "../index.ts";
import type { FakeOtherGroupCore } from "./project-other-group-core-test-fixture.ts";
import { OTHER_KIND, ownerHeaders, withOtherGroupEnv, type EnvOptions, type OtherGroupEnv } from "./project-other-group-test-fixture.ts";

// Shared setup for the #1064 tests (a backend restarted under heavy load sees git time out while it works out which
// project each AI belongs to). Built on the #434 environment (fake herdr-core, temporary root, backends on one ORCA_HOME):
// - `git` on PATH is a wrapper. For a broken folder, every `git -C <folder> ...` call (how the backend asks about a
//   local folder) never answers, so only the backend's own time limit ends it; every other call runs the real git.
//   Each start is logged (`hung` / `ran`), and a hung call stopped with SIGTERM logs `stopped`.
// - remote git (`machine.exec` of `git` on a connected machine) in a broken folder is answered by herdr-core as
//   timed out; otherwise herdr-core really runs it (the remote "disk" is a folder under the temporary root).
// - `/api/agents` is read as "where is each AI": `other`, `<kind>:<project name>`, listed outside every project, or missing.
// - the diagnostic log is read back from `<logDir>/diagnostic.jsonl*`, matched by meaning, not by event or field names.

const FAKE_GIT_SOURCE = String.raw`#!__NODE__
import { spawnSync } from "node:child_process";
import { appendFileSync, readFileSync } from "node:fs";
const args = process.argv.slice(2);
const folder = args[0] === "-C" ? (args[1] ?? "") : "";
const note = (event) => appendFileSync(__LOG__, JSON.stringify({ event, folder }) + "\n");
const broken = JSON.parse(readFileSync(__BROKEN__, "utf8"));
if (folder !== "" && (broken === "all" || broken.includes(folder))) {
  note("hung");
  process.on("SIGTERM", () => { note("stopped"); process.exit(143); });
  setTimeout(() => process.exit(1), 30000);
} else {
  note("ran");
  process.exit(spawnSync(__REAL_GIT__, args, { stdio: "inherit" }).status ?? 1);
}
`;

/** Folders whose git calls fail: every folder, or only these. */
type BrokenFolders = "all" | readonly string[];

interface LocalGitCalls {
  /** Calls that started while the folder was broken (they never answer). */
  readonly hung: number;
  /** Hung calls the backend stopped (SIGTERM, i.e. its time limit ran out). */
  readonly stopped: number;
  /** Calls that ran the real git. */
  readonly ran: number;
}

interface RemoteGitCalls {
  readonly timedOut: number;
  readonly ran: number;
}

export interface FlakyGit {
  breakLocal(folders: BrokenFolders): void;
  breakRemote(folders: BrokenFolders): void;
  /** Every git answers again, local and remote. */
  heal(): void;
  local(folder: string): LocalGitCalls;
  remote(folder: string): RemoteGitCalls;
}

const CallLineSchema = z.object({ event: z.enum(["hung", "stopped", "ran"]), folder: z.string() });

function isBroken(broken: BrokenFolders, folder: string): boolean {
  return broken === "all" || broken.includes(folder);
}

class FlakyGitImpl implements FlakyGit {
  readonly brokenFile: string;
  readonly callLog: string;
  private remoteBroken: BrokenFolders = [];
  private readonly remoteCalls = new Map<string, { timedOut: number; ran: number }>();

  constructor(root: string) {
    this.brokenFile = join(root, "flaky-git-broken.json");
    this.callLog = join(root, "flaky-git-calls.jsonl");
    this.heal();
  }

  breakLocal(folders: BrokenFolders): void {
    const tmp = `${this.brokenFile}.${String(process.pid)}.tmp`;
    writeFileSync(tmp, JSON.stringify(folders), "utf8");
    renameSync(tmp, this.brokenFile);
  }

  breakRemote(folders: BrokenFolders): void {
    this.remoteBroken = folders;
  }

  heal(): void {
    this.breakLocal([]);
    this.breakRemote([]);
  }

  local(folder: string): LocalGitCalls {
    const counts = { hung: 0, stopped: 0, ran: 0 };
    if (!existsSync(this.callLog)) return counts;
    for (const line of readFileSync(this.callLog, "utf8").split("\n")) {
      if (line.trim() === "") continue;
      const call = parseJson(line, CallLineSchema);
      if (call.folder === folder) counts[call.event] += 1;
    }
    return counts;
  }

  remote(folder: string): RemoteGitCalls {
    return { ...(this.remoteCalls.get(folder) ?? { timedOut: 0, ran: 0 }) };
  }

  answerExec(argv: readonly string[], cwd: string | undefined): FakeHcExecWireResult | null {
    const program = argv[0] === "env" && argv[1] === "LC_ALL=C" ? argv[2] : argv[0];
    if (program !== "git") return null;
    const folder = cwd ?? "";
    const counts = this.remoteCalls.get(folder) ?? { timedOut: 0, ran: 0 };
    this.remoteCalls.set(folder, counts);
    if (isBroken(this.remoteBroken, folder)) {
      counts.timedOut += 1;
      return fakeHcExecWireResult({ code: null, timedOut: true, ms: 5_000 });
    }
    counts.ran += 1;
    return null;
  }
}

function installFlakyGit(root: string, core: FakeOtherGroupCore): FlakyGit {
  const realGit = execFileSync("/bin/sh", ["-c", "command -v git"], { encoding: "utf8" }).trim();
  const binDir = join(root, "flaky-git-bin");
  mkdirSync(binDir, { recursive: true });
  const git = new FlakyGitImpl(root);
  const source = FAKE_GIT_SOURCE.replaceAll("__NODE__", () => process.execPath)
    .replaceAll("__LOG__", () => JSON.stringify(git.callLog))
    .replaceAll("__BROKEN__", () => JSON.stringify(git.brokenFile))
    .replaceAll("__REAL_GIT__", () => JSON.stringify(realGit));
  const gitTarget = join(binDir, "git");
  const gitTmp = `${gitTarget}.${String(process.pid)}.tmp`;
  writeFileSync(gitTmp, source, { encoding: "utf8", mode: 0o755 });
  renameSync(gitTmp, gitTarget);
  vi.stubEnv("PATH", [binDir, process.env["PATH"] ?? ""].join(delimiter));
  core.interceptExec((argv, cwd) => git.answerExec(argv, cwd));
  return git;
}

export interface RetryEnv extends OtherGroupEnv {
  readonly git: FlakyGit;
}

/** The #434 environment plus the flaky git; the project cache stays at 5 minutes, so nothing is re-asked by expiry. */
export async function withRetryEnv(options: EnvOptions, body: (env: RetryEnv) => Promise<void>): Promise<void> {
  const configToml = `project_cache_ttl_ms = 300000\n${options.configToml ?? ""}`;
  await withOtherGroupEnv({ ...options, configToml }, async (env) => {
    const git = installFlakyGit(env.root, env.core);
    try {
      await body({ ...env, git });
    } finally {
      env.core.interceptExec(null);
      vi.unstubAllEnvs();
    }
  });
}

export const MISSING = "missing";
const OUTSIDE_PROJECTS = "listed outside every project";

const AgentsReadSchema = z.object({
  projects: z.array(z.object({
    kind: z.string(),
    name: z.string().nullable().optional(),
    agents: z.array(z.object({ id: z.string() })).optional(),
  })),
});

export interface AgentsSample {
  readonly places: Readonly<Record<string, string>>;
}

function placeOf(raw: string, read: z.infer<typeof AgentsReadSchema>, agentId: string): string {
  const holding = read.projects.filter((p) => (p.agents ?? []).some((a) => a.id === agentId));
  const [only] = holding;
  if (holding.length > 1) return `in ${String(holding.length)} projects`;
  if (only === undefined) return raw.includes(JSON.stringify(agentId)) ? OUTSIDE_PROJECTS : MISSING;
  return only.kind === OTHER_KIND ? OTHER_KIND : `${only.kind}:${only.name ?? "-"}`;
}

/** Reads `/api/agents` again and again and keeps every answer, so a test can say what was never seen. */
export class AgentsWatch {
  readonly samples: AgentsSample[] = [];
  private readonly server: RunningServer;
  private readonly ids: readonly string[];

  constructor(server: RunningServer, ids: readonly string[]) {
    this.server = server;
    this.ids = ids;
  }

  async sample(): Promise<AgentsSample> {
    const res = await fetch(`${this.server.baseUrl}${API_PREFIX}/agents`, { headers: ownerHeaders(this.server) });
    const raw = await res.text();
    if (res.status !== 200) throw new Error(`/api/agents answered HTTP ${String(res.status)}: ${raw.slice(0, 300)}`);
    const read = parseJson(raw, AgentsReadSchema);
    const sample = { places: Object.fromEntries(this.ids.map((id) => [id, placeOf(raw, read, id)])) };
    this.samples.push(sample);
    return sample;
  }

  /** Samples until `check` stops throwing (each sample is kept); after `timeoutMs` the last failure is thrown. */
  until(check: (sample: AgentsSample) => void, timeoutMs: number): Promise<AgentsSample> {
    return vi.waitFor(async () => {
      const sample = await this.sample();
      check(sample);
      return sample;
    }, { timeout: timeoutMs, interval: 50 });
  }

  /** Every place `agentId` was seen in, in order, with repeats folded. */
  history(agentId: string): readonly string[] {
    const out: string[] = [];
    for (const sample of this.samples) {
      const place = sample.places[agentId] ?? MISSING;
      if (out.at(-1) !== place) out.push(place);
    }
    return out;
  }
}

export interface LogRecord {
  readonly level: string;
  readonly event: string;
  readonly fields: Readonly<Record<string, unknown>>;
  /** The whole line as written. */
  readonly line: string;
}

const LogLineSchema = z.object({
  level: z.string(),
  event: z.string(),
  fields: z.record(z.string(), z.unknown()).optional(),
});

/** Every record in the backend's diagnostic log files (`diagnostic.jsonl` and rotated copies). */
export function readDiagnosticLog(server: RunningServer): readonly LogRecord[] {
  const dir = server.config.paths.logDir;
  if (!existsSync(dir)) return [];
  const lines = readdirSync(dir)
    .filter((name) => name.startsWith("diagnostic.jsonl"))
    .flatMap((name) => readFileSync(join(dir, name), "utf8").split("\n"))
    .filter((line) => line.trim() !== "");
  return lines.map((line) => {
    const parsed = parseJson(line, LogLineSchema);
    return { level: parsed.level, event: parsed.event, fields: parsed.fields ?? {}, line };
  });
}

const REASON_KEY_RE = /reason|error|cause|failure/iu;
const DURATION_WORD_RE = /duration|elapsed|took|latency/iu;
const DURATION_MS_RE = /(?:^ms|_ms|Ms)$/u;
const ABOUT_GIT_RE = /git(?!hub)/iu;
const ABOUT_PROJECT_EVENT_RE = /project|resolv/iu;
const REMOTE_MACHINE_RE = /\b(?:box2|m2)\b/u;

function flattenEntries(value: unknown, depth: number): readonly (readonly [string, unknown])[] {
  if (depth > 3 || typeof value !== "object" || value === null || Array.isArray(value)) return [];
  return Object.entries(value).flatMap(([key, inner]) => [[key, inner] as const, ...flattenEntries(inner, depth + 1)]);
}

/** A record about a git / project-lookup failure that says why it failed and how long it took. */
export function isGitFailureRecord(record: LogRecord): boolean {
  const entries = flattenEntries(record.fields, 0);
  const hasReason = entries.some(([key, value]) => REASON_KEY_RE.test(key) && value !== null && value !== "");
  const hasDuration = entries.some(([key, value]) =>
    (DURATION_WORD_RE.test(key) || DURATION_MS_RE.test(key)) && typeof value === "number" && Number.isFinite(value) && value >= 0);
  const about = ABOUT_GIT_RE.test(record.line) || ABOUT_PROJECT_EVENT_RE.test(record.event);
  return about && hasReason && hasDuration;
}

/** Whether the record names the remote machine box2 (by name or by its code `m2`). */
export function namesRemoteMachine(record: LogRecord): boolean {
  return REMOTE_MACHINE_RE.test(record.line);
}

/** The absolute local paths of `paths` that appear in the record (also without macOS's `/private` prefix). */
export function leakedPaths(record: LogRecord, paths: readonly string[]): readonly string[] {
  const variants = paths.flatMap((path) => [path, path.replace(/^\/private(?=\/)/u, "")]);
  return [...new Set(variants)].filter((path) => record.line.includes(path));
}
