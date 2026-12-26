import { spawn } from "node:child_process";
import { tmpdir } from "node:os";
import { parseJson } from "@orca-board/contract";
import { killChildProcessGroup } from "@orca-board/leak-scan";
import { parseGhRepoRef, type ParsedGhRepoRef } from "@orca-board/outbound-args";
import { z } from "zod";
import { formatUnknownError } from "../scan/types.ts";
import { resolvePinnedTrustedGhPaths } from "../git-push/shim-config.ts";

const GITHUB_HOST = "github.com";
export const DEFAULT_VISIBILITY_TIMEOUT_MS = 6_000;
const MAX_VISIBILITY_STDOUT_BYTES = 64 * 1024;

const SCP_REMOTE_RE = /^(?:[^@/\s]+@)?[^:/\s]+:[^/\s]+\/[^/\s]+$/iu;

const RepoVisibilityResponseSchema = z.object({
  visibility: z.enum(["PRIVATE", "PUBLIC", "INTERNAL"]),
  nameWithOwner: z.string().min(1),
  url: z.string().min(1),
});

interface GhVisibilityCommandResult {
  readonly ok: true;
  readonly stdout: string;
}

interface GhVisibilityCommandFailure {
  readonly ok: false;
  readonly reason: string;
}

export type GhVisibilityRunOutcome = GhVisibilityCommandResult | GhVisibilityCommandFailure;

export type GhVisibilityRunner = (params: {
  readonly ghBin: string;
  readonly args: readonly string[];
  readonly cwd: string;
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly timeoutMs: number;
}) => Promise<GhVisibilityRunOutcome>;

export type PrivateRepoCheckOutcome =
  | { readonly isPrivate: true; readonly repo: string }
  | { readonly isPrivate: false; readonly reason: string };

/**
 * 解析推送目标远端网址，仅接受显式指向 github.com 的 HTTPS、SSH 或 SCP 远端。
 * 拒绝裸 `owner/repo` 简写（避免把本地相对路径误当成 GitHub）、`http://`、
 * `file://`、本地路径以及非 github.com 主机或非默认端口。
 */
export function parseGitHubRemoteRepo(remoteUrl: string): ParsedGhRepoRef | null {
  const trimmed = remoteUrl.trim();
  if (trimmed.length === 0 || /[\s\0?#]/u.test(trimmed)) return null;
  const isExplicitRemote =
    trimmed.startsWith("https://") ||
    trimmed.startsWith("ssh://") ||
    SCP_REMOTE_RE.test(trimmed);
  if (!isExplicitRemote) return null;
  const parsed = parseGhRepoRef(trimmed);
  if (parsed === null || parsed.host !== GITHUB_HOST) return null;
  return parsed;
}

/**
 * 严格校验 `gh repo view <host>/<owner>/<repo> --json visibility,nameWithOwner,url` 的输出：
 * 只有合法 JSON、含预期字段、`nameWithOwner` 与 `url`（含主机）均指向同一目标仓库且
 * `visibility === "PRIVATE"` 时才返回私有；其余一律按不可判断（fail-closed）处理。
 */
export function isVerifiedPrivateRepoResponse(
  stdout: string,
  target: ParsedGhRepoRef,
): PrivateRepoCheckOutcome {
  let data: z.infer<typeof RepoVisibilityResponseSchema>;
  try {
    data = parseJson(stdout, RepoVisibilityResponseSchema);
  } catch (err: unknown) {
    return { isPrivate: false, reason: `gh 输出校验失败（${formatUnknownError(err)}）` };
  }
  const expectedSlug = `${target.owner}/${target.repo}`;
  if (data.nameWithOwner.toLowerCase() !== expectedSlug) {
    return { isPrivate: false, reason: "gh 返回的仓库名与推送目标不一致" };
  }
  const returnedUrlRef = parseGhRepoRef(data.url);
  if (returnedUrlRef === null || returnedUrlRef.canonical !== target.canonical) {
    return { isPrivate: false, reason: "gh 返回的仓库地址或主机与推送目标不一致" };
  }
  if (data.visibility !== "PRIVATE") {
    return { isPrivate: false, reason: `仓库可见性为 ${data.visibility}` };
  }
  return { isPrivate: true, repo: target.canonical };
}



export function runGhVisibilityCommand(params: {
  readonly ghBin: string;
  readonly args: readonly string[];
  readonly cwd: string;
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly timeoutMs: number;
}): Promise<GhVisibilityRunOutcome> {
  return new Promise((resolvePromise) => {
    const child = spawn(params.ghBin, params.args, {
      cwd: params.cwd,
      env: params.env,
      detached: process.platform !== "win32",
      stdio: ["ignore", "pipe", "ignore"],
    });
    const chunks: Buffer[] = [];
    let totalBytes = 0;
    let settled = false;
    const finish = (outcome: GhVisibilityRunOutcome): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolvePromise(outcome);
    };
    const formatKillFailure = (killRes: { readonly scope: "child" | "group"; readonly reason: string }): string =>
      killRes.scope === "child"
        ? `无法收掉子进程（${killRes.reason}）`
        : `无法收掉进程组（${killRes.reason}）`;
    const timer = setTimeout(() => {
      const killRes = killChildProcessGroup(child.pid, () => { child.kill("SIGKILL"); });
      const baseReason = `查询仓库可见性超时（${String(params.timeoutMs)}ms）`;
      finish({ ok: false, reason: killRes.ok ? baseReason : `${baseReason}；${formatKillFailure(killRes)}` });
    }, params.timeoutMs);

    child.stdout.on("data", (chunk: Buffer) => {
      if (settled) return;
      totalBytes += chunk.length;
      if (totalBytes > MAX_VISIBILITY_STDOUT_BYTES) {
        const killRes = killChildProcessGroup(child.pid, () => { child.kill("SIGKILL"); });
        const baseReason = "gh 输出超过大小上限";
        finish({ ok: false, reason: killRes.ok ? baseReason : `${baseReason}；${formatKillFailure(killRes)}` });
        return;
      }
      chunks.push(chunk);
    });
    child.on("error", (err: unknown) => {
      finish({ ok: false, reason: `无法运行 gh 校验仓库可见性：${formatUnknownError(err)}` });
    });
    child.on("close", (code) => {
      if (code !== 0) {
        finish({ ok: false, reason: `gh 退出码 ${String(code ?? "null")}` });
        return;
      }
      finish({ ok: true, stdout: Buffer.concat(chunks).toString("utf8") });
    });
  });
}

function buildVisibilityGhEnv(
  gitEnv: Readonly<Record<string, string | undefined>>,
): Record<string, string | undefined> {
  return {
    ...gitEnv,
    GH_HOST: GITHUB_HOST,
    GH_PROMPT_DISABLED: "1",
    GH_NO_UPDATE_NOTIFIER: "1",
    GIT_TERMINAL_PROMPT: "0",
    NO_COLOR: "1",
    LC_ALL: "C",
  };
}

/**
 * 判断推送目标是否为已确认私有的 GitHub 仓库（照决定第 106 条）。
 * 只认经核对可信的 `ORCA_BOARD_REAL_GH`，绝不回退读取 `PATH` 里的 `gh`。
 * 任何查不清的情况一律返回 `{ isPrivate: false }`，让调用方照旧跑私人词检查。
 */
export async function checkPrivateGitHubPushTarget(params: {
  readonly remoteUrl: string;
  readonly guardEnv: Readonly<Record<string, string | undefined>>;
  readonly gitEnv: Readonly<Record<string, string | undefined>>;
  readonly selfGhScriptPaths: readonly string[];
  readonly timeoutMs?: number;
  readonly runGh?: GhVisibilityRunner;
}): Promise<PrivateRepoCheckOutcome> {
  const target = parseGitHubRemoteRepo(params.remoteUrl);
  if (target === null) {
    return { isPrivate: false, reason: "推送目标不是受支持的 github.com 远端" };
  }
  const ghRes = await resolvePinnedTrustedGhPaths(params.guardEnv, {
    selfPaths: params.selfGhScriptPaths,
  });
  if (!ghRes.ok) {
    return { isPrivate: false, reason: ghRes.reason };
  }
  const ghBin = ghRes.paths[0];
  if (ghBin === undefined) {
    return { isPrivate: false, reason: "未设置可信的 ORCA_BOARD_REAL_GH" };
  }

  const runGh = params.runGh ?? runGhVisibilityCommand;
  const cmdRes = await runGh({
    ghBin,
    args: [
      "repo",
      "view",
      `${target.host}/${target.owner}/${target.repo}`,
      "--json",
      "visibility,nameWithOwner,url",
    ],
    cwd: tmpdir(),
    env: buildVisibilityGhEnv(params.gitEnv),
    timeoutMs: params.timeoutMs ?? DEFAULT_VISIBILITY_TIMEOUT_MS,
  });
  if (!cmdRes.ok) {
    return { isPrivate: false, reason: cmdRes.reason };
  }
  return isVerifiedPrivateRepoResponse(cmdRes.stdout, target);
}
