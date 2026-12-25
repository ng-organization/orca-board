import { failureCode } from "../../../adapters/failure-code.ts";
import type { HerdrExecResult } from "../../../adapters/herdr-types.ts";

const ROLE_PUSH_PROBE_BRANCH = "orca-role-push-probe";
const ROLE_PUSH_GENERAL_HINT = "git push origin ";
const ROLE_PUSH_LEASE_HINT = `git push --force-with-lease origin ${ROLE_PUSH_PROBE_BRANCH}`;
const HEADS_REF_PREFIX = "refs/heads/";
const ORIGIN_REMOTE_REF_PREFIX = "refs/remotes/origin/";
const STATIC_TRUNK_BRANCHES: ReadonlySet<string> = new Set(["main", "master"]);

export interface WorkerRolePushPreparation {
  readonly rolePushGuard: boolean;
  readonly roleBranch: string;
}

interface PrepareWorkerRolePushInput {
  readonly run: (argv: readonly string[]) => Promise<HerdrExecResult>;
  readonly roleDirPath: string;
  readonly terminalPath: string;
  readonly cwd: string | undefined;
  readonly warn: (event: string, reason: string) => void;
}

type SafeExecOutcome =
  | { readonly ok: true; readonly result: HerdrExecResult }
  | { readonly ok: false; readonly reason: string };

async function safeExec(
  run: (argv: readonly string[]) => Promise<HerdrExecResult>,
  argv: readonly string[],
): Promise<SafeExecOutcome> {
  try {
    const result = await run(argv);
    if (result.timed_out) {
      return { ok: false, reason: "timed_out" };
    }
    if (result.truncated) {
      return { ok: false, reason: "truncated" };
    }
    return { ok: true, result };
  } catch (err: unknown) {
    return { ok: false, reason: failureCode(err) };
  }
}

async function probeRolePushGuard(
  input: Pick<PrepareWorkerRolePushInput, "run" | "roleDirPath" | "terminalPath" | "warn">,
): Promise<boolean> {
  const out = await safeExec(input.run, [
    "env",
    `PATH=${input.terminalPath}`,
    "ORCA_ROLE=worker",
    `ORCA_ROLE_BRANCH=${ROLE_PUSH_PROBE_BRANCH}`,
    "git",
    "-C",
    input.roleDirPath,
    "push",
    "--dry-run",
    "--force",
    "origin",
    "main",
  ]);
  if (!out.ok) {
    input.warn("work_group_role_push_probe_failed", out.reason);
    return false;
  }
  if (out.result.code !== 1) {
    return false;
  }
  const stderr = out.result.stderr.toString("utf8");
  return stderr.includes(ROLE_PUSH_GENERAL_HINT) && stderr.includes(ROLE_PUSH_LEASE_HINT);
}

/** 仅退出码 1 表示未设置 origin/HEAD；其余非 0 或空退出码均按读取失败处理。 */
async function readOriginTrunkBranch(
  input: Pick<PrepareWorkerRolePushInput, "run" | "warn">,
  dir: string,
): Promise<{ readonly ok: true; readonly branch: string | null } | { readonly ok: false }> {
  const out = await safeExec(input.run, [
    "git",
    "-C",
    dir,
    "symbolic-ref",
    "--quiet",
    "refs/remotes/origin/HEAD",
  ]);
  if (!out.ok) {
    input.warn("work_group_role_branch_read_failed", out.reason);
    return { ok: false };
  }
  if (out.result.code === 1) {
    return { ok: true, branch: null };
  }
  if (out.result.code !== 0) {
    return { ok: false };
  }
  const ref = out.result.stdout.toString("utf8").trim();
  if (!ref.startsWith(ORIGIN_REMOTE_REF_PREFIX)) {
    return { ok: true, branch: null };
  }
  const branch = ref.slice(ORIGIN_REMOTE_REF_PREFIX.length);
  return { ok: true, branch: branch.length > 0 ? branch : null };
}

async function resolveWorkerRoleBranch(
  input: Pick<PrepareWorkerRolePushInput, "run" | "cwd" | "warn">,
): Promise<string> {
  const dir = input.cwd?.trim();
  if (dir === undefined || dir.length === 0) {
    return "";
  }
  const headOut = await safeExec(input.run, ["git", "-C", dir, "symbolic-ref", "--quiet", "HEAD"]);
  if (!headOut.ok) {
    input.warn("work_group_role_branch_read_failed", headOut.reason);
    return "";
  }
  if (headOut.result.code !== 0) {
    return "";
  }
  const headRef = headOut.result.stdout.toString("utf8").trim();
  if (!headRef.startsWith(HEADS_REF_PREFIX)) {
    return "";
  }
  const branch = headRef.slice(HEADS_REF_PREFIX.length);
  if (branch.length === 0 || /\s/u.test(branch) || STATIC_TRUNK_BRANCHES.has(branch)) {
    return "";
  }
  const originTrunk = await readOriginTrunkBranch(input, dir);
  if (!originTrunk.ok || originTrunk.branch === branch) {
    return "";
  }
  return branch;
}

export async function prepareWorkerRolePush(
  input: PrepareWorkerRolePushInput,
): Promise<WorkerRolePushPreparation> {
  const [rolePushGuard, roleBranch] = await Promise.all([
    probeRolePushGuard(input),
    resolveWorkerRoleBranch(input),
  ]);
  return { rolePushGuard, roleBranch };
}
