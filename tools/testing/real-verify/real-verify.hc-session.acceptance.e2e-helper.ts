/**
 * Sandbox additions for the #223 acceptance tests of `pnpm run verify:real` (one herdr-core session per instance).
 *
 * Built on the #215 sandbox (temp HOME and XDG dirs, DBUS pointing nowhere, fake systemctl/launchctl/loginctl, seatbelt), plus:
 * - a fake `hc` (ORCA_HC_BIN, and first on PATH). Like the real herdr-core it creates `$XDG_STATE_HOME/herdr-core/$HC_SESSION/`
 *   (`$HOME/.local/state` when XDG_STATE_HOME is unset, `default` when HC_SESSION is unset or empty) and appends to a file in it
 *   on every call. It records each call's arguments with HC_SESSION, HC_SOCKET, HC_TERMINAL_SOCKET, XDG_STATE_HOME and
 *   XDG_RUNTIME_DIR, and appends `hc <args>` to the fake service managers' log, so one log holds the order of systemctl and hc.
 *   `connect` answers the requests `orca serve` starts with; `server stop` exits with a chosen code; it never reads stdin otherwise.
 * - PATH keeps no directory that holds a real `hc`, so no real herdr-core can be started;
 * - a second seatbelt (the #215 one, other trees) that refuses and records any fs access under the account's real
 *   `~/.local/state/herdr-core` and `/run/user/<uid>/herdr-core`;
 * - a probe preloaded into every node process that records its HC_SESSION, HC_SOCKET and HC_TERMINAL_SOCKET,
 *   i.e. the environment the entry hands to every process it starts.
 */
import { access, chmod, cp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { userInfo } from "node:os";
import { delimiter, dirname, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { parseJson } from "@orca-board/contract";
import { REAL_VERIFY_BOARD_DIST_SUBDIR } from "@orca-board/host-runtime";
import { z } from "zod";
import { makeTreeWritable } from "../fixtures/writable-tree-cleanup.ts";
import { buildBoardUnlessFresh } from "./real-verify-board-build.ts";
import { createSandbox, recordMark, recordsSince, type Sandbox } from "./real-verify.acceptance.e2e-helper.ts";
import { seatbeltPreload } from "./real-verify.seatbelt.acceptance.e2e-helper.ts";

const HC_ENV_KEYS = ["HC_SESSION", "HC_SOCKET", "HC_TERMINAL_SOCKET", "XDG_STATE_HOME", "XDG_RUNTIME_DIR"] as const;
const PROBE_ENV_KEYS = ["HC_SESSION", "HC_SOCKET", "HC_TERMINAL_SOCKET"] as const;
/** What the plan allows a session name to be made of. */
export const SESSION_NAME_RE = /^[a-z0-9-]+$/u;
const PRINTED_SESSION_RE = /(?<![\w-])session=(\S+)/gu;
const ENTRY_ARGV1_RE = /real-verify\.ts$/u;

const nullableString = z.string().nullable();
const HcCallSchema = z.object({
  args: z.array(z.string()),
  HC_SESSION: nullableString,
  HC_SOCKET: nullableString,
  HC_TERMINAL_SOCKET: nullableString,
  XDG_STATE_HOME: nullableString,
  XDG_RUNTIME_DIR: nullableString,
});
export type HcCall = z.infer<typeof HcCallSchema>;
const ProbeSchema = z.object({
  argv1: nullableString,
  HC_SESSION: nullableString,
  HC_SOCKET: nullableString,
  HC_TERMINAL_SOCKET: nullableString,
});
export type ProcessProbe = z.infer<typeof ProbeSchema>;

export type OuterEnv = Readonly<Record<string, string | undefined>>;

export interface HcSandbox {
  /** The #215 sandbox with this sandbox's env (use it with runEntry / startEntry). */
  readonly sb: Sandbox;
  readonly fakeHc: string;
  readonly hcLog: string;
  readonly probeLog: string;
  readonly guardLog: string;
  /** Seatbelt records written by the sandbox's own self-test (skipped when looking for violations). */
  readonly seatbeltMark: number;
}

function isErrno(err: unknown, ...codes: readonly string[]): boolean {
  return err instanceof Error && "code" in err && typeof err.code === "string" && codes.includes(err.code);
}

/** Non-empty lines of `file`; none while it does not exist. */
async function readLines(file: string): Promise<string[]> {
  const text = await readFile(file, "utf8").catch((err: unknown) => {
    if (isErrno(err, "ENOENT")) return "";
    throw err;
  });
  return text.split("\n").filter((line) => line !== "");
}

function fakeHcSource(log: string, order: string, stopExit: number): string {
  return `#!${process.execPath}
import { appendFileSync, mkdirSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
const CFG = ${JSON.stringify({ log, order, stopExit, keys: HC_ENV_KEYS })};
const args = process.argv.slice(2);
appendFileSync(CFG.log, JSON.stringify({ args, ...Object.fromEntries(CFG.keys.map((k) => [k, process.env[k] ?? null])) }) + "\\n");
appendFileSync(CFG.order, ["hc", ...args].join(" ") + "\\n");
const stateHome = process.env.XDG_STATE_HOME || join(homedir(), ".local", "state");
const sessionDir = join(stateHome, "herdr-core", process.env.HC_SESSION || "default");
mkdirSync(sessionDir, { recursive: true });
appendFileSync(join(sessionDir, "core.log"), "fake hc " + args.join(" ") + "\\n");
const RESULTS = { "events.subscribe": { seq: 1, terminals: [] }, "terminal.list": { terminals: [], hidden_finished: 0, machines: [] }, "machine.list": { machines: [] } };
if (args[0] === "connect") {
  createInterface({ input: process.stdin }).on("line", (line) => {
    if (line.trim() === "") return;
    const msg = JSON.parse(line);
    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: RESULTS[msg.method] ?? {} }) + "\\n");
  });
} else if (args[0] === "server" && args[1] === "stop" && CFG.stopExit !== 0) {
  process.stderr.write("fake hc: server stop failed\\n");
  process.exit(CFG.stopExit);
} else {
  process.stdout.write(args[1] === "stop" ? '{"stopped":true}\\n' : "{}\\n");
}
`;
}

function probeSource(log: string): string {
  return [
    'import { appendFileSync } from "node:fs";',
    `const keys = ${JSON.stringify(PROBE_ENV_KEYS)};`,
    `appendFileSync(${JSON.stringify(log)}, JSON.stringify({ argv1: process.argv[1] ?? null, ...Object.fromEntries(keys.map((k) => [k, process.env[k] ?? null])) }) + "\\n");`,
    "",
  ].join("\n");
}

/** (Re)writes the fake hc; `stopExit` is the exit code of `hc server stop`. */
export async function writeFakeHc(h: HcSandbox, stopExit = 0): Promise<void> {
  await writeFile(h.fakeHc, fakeHcSource(h.hcLog, h.sb.managerLog, stopExit), { encoding: "utf8", mode: 0o755 });
  await chmod(h.fakeHc, 0o755);
}

/** Takes the fake hc away (from ORCA_HC_BIN and from PATH). */
export async function removeFakeHc(h: HcSandbox): Promise<void> {
  await rm(h.fakeHc, { force: true });
}

/** True unless `dir/hc` is known not to exist (an unreadable dir counts as holding one). */
async function holdsHc(dir: string): Promise<boolean> {
  try {
    await access(join(dir, "hc"));
    return true;
  } catch (err: unknown) {
    return !isErrno(err, "ENOENT", "ENOTDIR");
  }
}

async function pathWithoutRealHc(fakebin: string): Promise<string> {
  const candidates = [dirname(process.execPath), ...(process.env["PATH"] ?? "/usr/bin:/bin").split(delimiter)];
  const kept: string[] = [fakebin];
  for (const dir of candidates) {
    if (dir.length === 0 || kept.includes(dir)) continue;
    if (!(await holdsHc(dir))) kept.push(dir);
  }
  return kept.join(delimiter);
}

function realHerdrCoreDirs(): string[] {
  const dirs = [join(userInfo().homedir, ".local", "state", "herdr-core")];
  if (typeof process.getuid === "function") dirs.push(join("/run", "user", String(process.getuid()), "herdr-core"));
  return dirs;
}

async function buildEnv(base: Sandbox, h: Omit<HcSandbox, "sb" | "seatbeltMark">, outer: OuterEnv | ((root: string) => OuterEnv)): Promise<Record<string, string>> {
  const guard = join(base.root, "hc-guard.mjs");
  const probe = join(base.root, "hc-probe.mjs");
  await writeFile(guard, seatbeltPreload({ record: h.guardLog, ports: [], trees: realHerdrCoreDirs(), prefixes: [] }), "utf8");
  await writeFile(probe, probeSource(h.probeLog), "utf8");
  const env: Record<string, string> = {
    ...base.env,
    PATH: await pathWithoutRealHc(dirname(h.fakeHc)),
    ORCA_HC_BIN: h.fakeHc,
    NODE_OPTIONS: `${base.env["NODE_OPTIONS"] ?? ""} --import=${pathToFileURL(guard).href} --import=${pathToFileURL(probe).href}`.trim(),
  };
  Reflect.deleteProperty(env, "HC_SESSION");
  for (const [key, value] of Object.entries(typeof outer === "function" ? outer(base.root) : outer)) {
    if (value === undefined) Reflect.deleteProperty(env, key);
    else env[key] = value;
  }
  return env;
}

/**
 * #215 sandbox + fake hc + real-herdr-core guard + env probe. HC_SESSION is unset unless `outer` sets it;
 * every key in `outer` (or in what it returns for the sandbox root) is set, or when undefined removed,
 * in the environment the entry is started with.
 */
export async function createHcSandbox(outer: OuterEnv | ((root: string) => OuterEnv) = {}): Promise<HcSandbox> {
  const base = await createSandbox();
  try {
    const parts = {
      fakeHc: join(base.root, "fakebin", "hc"),
      hcLog: join(base.root, "hc-calls.log"),
      probeLog: join(base.root, "hc-probe.log"),
      guardLog: join(base.root, "hc-guard.log"),
    };
    const h: HcSandbox = { ...parts, sb: { ...base, env: await buildEnv(base, parts, outer) }, seatbeltMark: await recordMark(base) };
    await writeFakeHc(h);
    return h;
  } catch (err: unknown) {
    await base.cleanup();
    throw err;
  }
}

/** Every call the fake hc received so far, in order. */
export async function hcCalls(h: HcSandbox): Promise<HcCall[]> {
  return (await readLines(h.hcLog)).map((line) => parseJson(line, HcCallSchema));
}

/** Number of probe records so far (use as a mark before a run). */
export async function probeMark(h: HcSandbox): Promise<number> {
  return (await readLines(h.probeLog)).length;
}

/**
 * For one run between two marks: records of the node processes that started after the entry (`real-verify.ts`),
 * i.e. the processes the entry started and their children. null when the entry never loaded.
 */
export async function processesAfterEntry(h: HcSandbox, from: number, to: number): Promise<ProcessProbe[] | null> {
  const probes = (await readLines(h.probeLog)).slice(from, to).map((line) => parseJson(line, ProbeSchema));
  const entryAt = probes.findIndex((p) => ENTRY_ARGV1_RE.test(p.argv1 ?? ""));
  return entryAt < 0 ? null : probes.slice(entryAt + 1);
}

export interface Untouched {
  /** What the #215 seatbelt refused since the sandbox was ready (owner's copy, real verify cache, real unit files, 47821). */
  readonly seatbelt: readonly string[];
  /** What the second seatbelt refused under the account's real herdr-core state and runtime dirs. */
  readonly realHerdrCore: readonly string[];
}

export async function untouched(h: HcSandbox): Promise<Untouched> {
  return {
    seatbelt: (await recordsSince(h.sb, h.seatbeltMark)).violations,
    realHerdrCore: (await readLines(h.guardLog)).filter((line) => !line.startsWith("load ")),
  };
}

/** The distinct values printed as `session=<value>`. */
export function printedSessions(text: string): string[] {
  return [...new Set([...text.matchAll(PRINTED_SESSION_RE)].map((m) => m[1] ?? ""))];
}

/** True when one line of `text` contains every needle. */
export function hasLineWithAll(text: string, needles: readonly string[]): boolean {
  return text.split("\n").some((line) => needles.every((needle) => line.includes(needle)));
}

/** The value of `key` in a systemd environment (`KEY=value` or `KEY="value"` lines), or null. */
export function envValue(environment: string, key: string): string | null {
  const line = environment.split("\n").map((l) => l.trim()).find((l) => l.startsWith(`${key}=`) || l.startsWith(`"${key}=`));
  if (line === undefined) return null;
  return line.replace(/^"/u, "").slice(key.length + 1).replace(/^"(.*)"$/u, "$1");
}

export async function plant(dir: string, files: Readonly<Record<string, string>>): Promise<void> {
  for (const [rel, text] of Object.entries(files)) {
    await mkdir(resolve(dir, rel, ".."), { recursive: true });
    await writeFile(join(dir, rel), text, "utf8");
  }
}

/** The content of each of `files` under `dir` now (null when missing), to compare with what was planted. */
export async function contentsNow(dir: string, files: Readonly<Record<string, string>>): Promise<Record<string, string | null>> {
  const out: Record<string, string | null> = {};
  for (const rel of Object.keys(files)) {
    try {
      out[rel] = await readFile(join(dir, rel), "utf8");
    } catch (err: unknown) {
      if (!isErrno(err, "ENOENT")) throw err;
      out[rel] = null;
    }
  }
  return out;
}

/**
 * Puts the e2e run's prebuilt board into the instance's dist dir with a matching fingerprint, so the entry skips its
 * own front-end build. For cases that assert nothing about the build.
 */
export async function seedPrebuiltBoard(h: HcSandbox, instance: string): Promise<void> {
  const prebuilt = process.env["ORCA_TEST_PREBUILT_BOARD_DIST"];
  if (prebuilt === undefined) throw new Error("ORCA_TEST_PREBUILT_BOARD_DIST is not set (e2e global setup)");
  const boardDistDir = join(h.sb.verifyRoot, instance, REAL_VERIFY_BOARD_DIST_SUBDIR);
  const built = await buildBoardUnlessFresh({
    repoRoot: resolve(import.meta.dirname, "../../.."),
    boardDistDir,
    build: async () => {
      await cp(prebuilt, boardDistDir, { recursive: true });
      // 预打包目录是只读的：补回写权限，入口才能写指纹、--clean 才删得掉。
      await makeTreeWritable(boardDistDir);
    },
  });
  if (!built) throw new Error(`${boardDistDir} already held a fresh board`);
}
