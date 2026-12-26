import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { vi } from "vitest";
import { spawnCommand, writeExecutableScript } from "../../testing/fixtures/guard-runner.ts";

export const RECORD_REF = "refs/orca-board/lowest-test-dup";
const RECORD_FILE = "lowest-test-dup.json";
const RIVAL_REF = "refs/rival/pending";

export function stubFreshHome(home: string): void {
  vi.stubEnv("HOME", home);
  for (const key of ["CLAUDE_CONFIG_DIR", "XDG_CONFIG_HOME", "XDG_DATA_HOME", "XDG_CACHE_HOME"]) vi.stubEnv(key, undefined);
}

export interface GitRun {
  readonly code: number | null;
  readonly stdout: string;
  readonly stderr: string;
}

export function tryGit(cwd: string, args: readonly string[], stdin?: string): Promise<GitRun> {
  return spawnCommand({ bin: "git", args, cwd, env: process.env, ...(stdin === undefined ? {} : { stdin }) });
}

export async function git(cwd: string, args: readonly string[], stdin?: string): Promise<string> {
  const res = await tryGit(cwd, args, stdin);
  if (res.code !== 0) throw new Error(`git ${args.join(" ")} 失败（${String(res.code)}）：${res.stderr}`);
  return res.stdout.trim();
}

export interface RecordHub {
  readonly root: string;
  readonly hub: string;
  readonly work: string;
}

export async function createRecordHub(): Promise<RecordHub> {
  const root = await mkdtemp(join(tmpdir(), "orca-dup-record-"));
  const hub = join(root, "hub.git");
  const work = join(root, "work");
  await mkdir(join(root, "home"));
  stubFreshHome(join(root, "home"));
  await git(root, ["init", "-q", "--bare", "-b", "main", hub]);
  await git(root, ["init", "-q", "-b", "main", work]);
  await linkOrigin(work, hub);
  return { root, hub, work };
}

export async function linkOrigin(repo: string, hub: string): Promise<void> {
  await git(repo, ["remote", "add", "origin", hub]);
  await git(repo, ["config", "user.useConfigOnly", "true"]);
}

function importStream(ref: string, file: string, text: string): string {
  const size = String(Buffer.byteLength(text));
  return [
    "feature force",
    `commit ${ref}`,
    "committer Dup Record Test <dup-record@example.invalid> 1766400000 +0000",
    "data 4",
    "seed",
    `M 100644 inline ${file}`,
    `data ${size}`,
    text,
    "",
  ].join("\n");
}

export async function plantRecord(hub: string, text: string, file: string = RECORD_FILE): Promise<void> {
  await git(hub, ["fast-import"], importStream(RECORD_REF, file, text));
}

export const recordText = (percentage: number): string => `{"percentage":${String(percentage)}}\n`;

export async function recordOid(hub: string): Promise<string> {
  return git(hub, ["for-each-ref", "--format=%(objectname)", RECORD_REF]);
}

export async function recordOnHub(hub: string): Promise<string> {
  return git(hub, ["cat-file", "blob", `${RECORD_REF}:${RECORD_FILE}`]);
}

export async function interposeRivalWrite(target: RecordHub, rivalPercentage: number): Promise<void> {
  await git(target.hub, ["fast-import"], importStream(RIVAL_REF, RECORD_FILE, recordText(rivalPercentage)));
  const rivalOid = await git(target.hub, ["rev-parse", RIVAL_REF]);
  const script = join(target.root, "receive-pack-after-rival.sh");
  await writeExecutableScript(script, [
    "#!/bin/sh",
    `marker='${join(target.root, "rival-written")}'`,
    'if [ ! -e "$marker" ]; then',
    `  : > "$marker"`,
    `  git -C '${target.hub}' update-ref ${RECORD_REF} ${rivalOid} || exit 1`,
    "fi",
    'exec git-receive-pack "$@"',
    "",
  ].join("\n"));
  await git(target.work, ["config", "remote.origin.receivepack", script]);
}

export async function writeFileThreshold(repo: string, threshold: number): Promise<void> {
  const dir = join(repo, "tools", "quality");
  await mkdir(dir, { recursive: true });
  await writeFile(join(dir, "jscpd-tests.json"), `${JSON.stringify({ threshold })}\n`, "utf8");
}
