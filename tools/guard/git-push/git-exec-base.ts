// 每条 git 命令都要用到的那几样：问真 git、把命令交给真 git、判角色推送。
// 这里和它引的模块在不推送的命令上也会装载，别引只有推送用得上的东西（扫描、原话库、私有仓库判断，#1360）。
import { spawn } from "node:child_process";
import { parseGitAliasLookupOutput, sanitizeGitEnv, type GitAliasLookupFn } from "@orca-board/outbound-args";
import type { PrePushUpdate } from "../scan/types.ts";
import { formatRoleRefusal, readPushRole, refuseRoleCommand, refuseRoleUpdates } from "../role-push/role-push.ts";
import type { GitCommandPlan } from "./git-push-args.ts";
import { blockLocalOnlyCommand } from "./local-only-push.ts";

export function createGitAliasConfigLookup(
  realGit: string,
  cwd: string,
  env: Readonly<Record<string, string | undefined>>,
): GitAliasLookupFn {
  const cleanEnv = sanitizeGitEnv(env, "guard");
  return async ({ lookupArgs }) => {
    const res = await captureStdout(realGit, lookupArgs, cwd, cleanEnv);
    if (res.exitCode === 0) {
      const value = parseGitAliasLookupOutput(res.stdout);
      return value === null ? { kind: "not_found" } : { kind: "found", value };
    }
    if (res.exitCode === 1) return { kind: "not_found" };
    return { kind: "error", message: `git config 退出码 ${String(res.exitCode)}` };
  };
}

export function captureStdout(
  bin: string,
  args: readonly string[],
  cwd: string,
  env: Readonly<Record<string, string | undefined>>,
): Promise<{ readonly exitCode: number; readonly stdout: string }> {
  return new Promise((resolvePromise) => {
    const child = spawn(bin, args, { cwd, env, stdio: ["ignore", "pipe", "ignore"] });
    const chunks: Buffer[] = [];
    child.stdout.on("data", (c: Buffer) => chunks.push(c));
    child.on("error", () => {
      resolvePromise({ exitCode: 1, stdout: "" });
    });
    child.on("close", (code) => {
      resolvePromise({ exitCode: code ?? 1, stdout: Buffer.concat(chunks).toString("utf8") });
    });
  });
}

export function spawnInherited(
  bin: string,
  args: readonly string[],
  cwd: string,
  env: Readonly<Record<string, string | undefined>>,
  stdinBytes?: Buffer,
): Promise<number> {
  return new Promise((resolvePromise, rejectPromise) => {
    const child = spawn(bin, args, {
      cwd,
      env,
      stdio: [stdinBytes === undefined ? "inherit" : "pipe", "inherit", "inherit"],
    });
    child.on("error", rejectPromise);
    child.on("close", (code, signal) => {
      resolvePromise(signal !== null ? 128 : (code ?? 1));
    });
    if (stdinBytes !== undefined && child.stdin !== null) {
      child.stdin.on("error", () => {
        // 子进程提前退出时跳过 EPIPE，由 close 事件返回退出码
      });
      child.stdin.end(stdinBytes);
    }
  });
}

interface RolePushContext {
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly cwd: string;
  readonly writeStderr: (text: string) => void;
}

/** 判角色推送时用来问真 git，只读；比历史按提交本来的样子比。 */
function createRoleGitReader(realGit: string, ctx: RolePushContext): Parameters<typeof refuseRoleCommand>[2] {
  const env = { ...sanitizeGitEnv(ctx.env, "guard"), GIT_NO_REPLACE_OBJECTS: "1", GIT_GRAFT_FILE: "/dev/null" };
  return (gitArgs) => captureStdout(realGit, gitArgs, ctx.cwd, env);
}

/** 角色在推、命令又不许（或带了只许推本机记号却推向外面）：写明原因，返回 true。人在推且未带记号一律返回 false，也不起 git。 */
export async function blockRoleCommand(plan: GitCommandPlan, realGit: string, ctx: RolePushContext): Promise<boolean> {
  if (plan.kind === "push" && (await blockLocalOnlyCommand(plan, createRoleGitReader(realGit, ctx), ctx))) {
    return true;
  }
  const role = readPushRole(ctx.env);
  if (role === undefined || plan.kind === "passthrough" || plan.pushArgs === undefined) return false;
  const push = { globalArgs: plan.kind === "push" ? plan.globalArgs : [], pushArgs: plan.pushArgs };
  const refusal = await refuseRoleCommand(push, role, createRoleGitReader(realGit, ctx));
  if (refusal !== null) ctx.writeStderr(formatRoleRefusal(refusal, role));
  return refusal !== null;
}

/** 同上，判的是推送前钩子收到的、git 真要更新的分支。 */
export async function blockRoleUpdates(
  updates: readonly PrePushUpdate[],
  remote: string,
  realGit: string,
  ctx: RolePushContext,
): Promise<boolean> {
  const role = readPushRole(ctx.env);
  if (role === undefined) return false;
  const refusal = await refuseRoleUpdates(updates, remote, role, createRoleGitReader(realGit, ctx));
  if (refusal !== null) ctx.writeStderr(formatRoleRefusal(refusal, role));
  return refusal !== null;
}
