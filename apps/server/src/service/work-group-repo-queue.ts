export interface RepoQueueTarget {
  /** 执行命令的机器名（`execOnMachine` 用的那个）。 */
  readonly machine: string;
  readonly repoPath: string;
}

const tailByRepo = new Map<string, Promise<void>>();

const repoKey = (target: RepoQueueTarget): string => `${target.machine}\0${target.repoPath.trim().replace(/\/+$/u, "")}`;

/**
 * 同一台机器、同一个仓库的工作目录清理一个接一个做：两条 `git worktree remove` / `prune` 同时跑会互相踩失败。
 * 整个后台进程共用一条队（不跨进程）；前一个失败也放行后一个。
 * 能不能删要在 `task` 里现判，别用排队前的结果；`task` 里不要再为同一个仓库排队，会自己等自己。
 */
export function runInRepoQueue<T>(target: RepoQueueTarget, task: () => Promise<T>): Promise<T> {
  const key = repoKey(target);
  const run = (tailByRepo.get(key) ?? Promise.resolve()).then(task);
  const leave = (): void => {
    if (tailByRepo.get(key) === tail) tailByRepo.delete(key);
  };
  const tail = run.then(leave, leave);
  tailByRepo.set(key, tail);
  return run;
}
