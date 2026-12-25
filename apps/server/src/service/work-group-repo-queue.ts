import { failureCode } from "../adapters/failure-code.ts";
import type { HerdrClientPort } from "../adapters/herdr-types.ts";
import { buildExecParams, hasUnsafeText } from "./work-group-worktree-helpers.ts";

const REALPATH_TIMEOUT_SECONDS = 15;

export interface RepoQueueTarget {
  /** 执行命令的机器名（`execOnMachine` 用的那个）。 */
  readonly machine: string;
  readonly repoPath: string;
}

const tailByRepo = new Map<string, Promise<void>>();

const literalRepoKey = (machine: string, repoPath: string): string =>
  `${machine}\0${repoPath.trim().replace(/\/+$/u, "")}`;

async function readRealRepoPath(
  client: Pick<HerdrClientPort, "execOnMachine">,
  machine: string,
  repoPath: string,
): Promise<{ readonly ok: true; readonly path: string } | { readonly ok: false; readonly reason: string }> {
  try {
    const res = await client.execOnMachine(
      buildExecParams(machine, ["realpath", "--", repoPath], REALPATH_TIMEOUT_SECONDS),
    );
    const resolved = !res.timed_out && res.code === 0 ? res.stdout.toString("utf8").trim() : "";
    return resolved.length > 0 ? { ok: true, path: resolved } : { ok: false, reason: "realpath_failed" };
  } catch (err: unknown) {
    return { ok: false, reason: failureCode(err) };
  }
}

async function resolveQueueRepoKey(
  target: RepoQueueTarget,
  client: Pick<HerdrClientPort, "execOnMachine"> | undefined,
): Promise<string> {
  const trimmed = target.repoPath.trim().replace(/\/+$/u, "");
  if (client === undefined || hasUnsafeText(trimmed)) {
    return literalRepoKey(target.machine, trimmed);
  }
  const real = await readRealRepoPath(client, target.machine, trimmed);
  return literalRepoKey(target.machine, real.ok ? real.path : trimmed);
}

/**
 * 同一台机器、同一个仓库的工作目录清理一个接一个做：两条 `git worktree remove` / `prune` 同时跑会互相踩失败。
 * 传了 `client` 时先在仓库所在机器上解析真实路径再分队；解析失败时回退字面路径，不丢操作。
 * 整个后台进程共用一条队（不跨进程）；前一个失败也放行后一个。
 * 能不能删要在 `task` 里现判，别用排队前的结果；`task` 里不要再为同一个仓库排队，会自己等自己。
 */
export function runInRepoQueue<T>(
  target: RepoQueueTarget,
  task: () => Promise<T>,
  client?: Pick<HerdrClientPort, "execOnMachine">,
): Promise<T> {
  return resolveQueueRepoKey(target, client).then((key) => {
    const run = (tailByRepo.get(key) ?? Promise.resolve()).then(task);
    const leave = (): void => {
      if (tailByRepo.get(key) === tail) tailByRepo.delete(key);
    };
    const tail = run.then(leave, leave);
    tailByRepo.set(key, tail);
    return run;
  });
}
