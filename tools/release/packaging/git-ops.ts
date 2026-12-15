import { execFile, spawn, type ChildProcess } from "node:child_process";
import { mkdir } from "node:fs/promises";
import type { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { promisify } from "node:util";
import { GitCommitShaSchema } from "@orca-board/contract";

const execFileAsync = promisify(execFile);

function waitForProcessSuccess(
  proc: ChildProcess,
  stderr: Readable,
  label: string,
): Promise<void> {
  const chunks: Buffer[] = [];
  stderr.on("data", (chunk: Buffer | string) => {
    chunks.push(typeof chunk === "string" ? Buffer.from(chunk, "utf8") : chunk);
  });
  return new Promise<void>((resolvePromise, rejectPromise) => {
    proc.once("error", rejectPromise);
    proc.once("close", (code, signal) => {
      if (code === 0) {
        resolvePromise();
        return;
      }
      const detail = Buffer.concat(chunks).toString("utf8").trim();
      const status = code !== null ? `code=${String(code)}` : `signal=${String(signal)}`;
      rejectPromise(
        new Error(`${label} 执行失败（${status}）${detail.length > 0 ? `：${detail}` : ""}`),
      );
    });
  });
}

export async function streamGitArchiveToDirectory(
  repoRoot: string,
  commitSha: string,
  destDir: string,
): Promise<void> {
  const validSha = GitCommitShaSchema.parse(commitSha);
  await mkdir(destDir, { recursive: true });
  const gitProc = spawn("git", ["archive", "--format=tar", validSha], {
    cwd: repoRoot,
    stdio: ["ignore", "pipe", "pipe"],
  });
  const tarProc = spawn("tar", ["-xf", "-", "-C", destDir], {
    stdio: ["pipe", "ignore", "pipe"],
  });
  await Promise.all([
    waitForProcessSuccess(gitProc, gitProc.stderr, `git archive ${validSha}`),
    waitForProcessSuccess(tarProc, tarProc.stderr, "tar -xf"),
    pipeline(gitProc.stdout, tarProc.stdin),
  ]);
}

export async function resolveGitCommitSha(
  cwd: string,
  refSpec: string,
): Promise<string> {
  const { stdout } = await execFileAsync(
    "git",
    ["rev-parse", "--verify", `${refSpec}^{commit}`],
    { cwd },
  );
  return GitCommitShaSchema.parse(stdout.trim());
}

export async function readGitFileAtCommit(
  cwd: string,
  commitSha: string,
  repoRelPath: string,
): Promise<string | null> {
  const validSha = GitCommitShaSchema.parse(commitSha);
  try {
    const { stdout } = await execFileAsync(
      "git",
      ["show", `${validSha}:${repoRelPath}`],
      { cwd, maxBuffer: 4 * 1024 * 1024 },
    );
    return stdout;
  } catch (err: unknown) {
    if (err instanceof Error) {
      return null;
    }
    throw err;
  }
}

export async function verifyCommitOnMainBranch(params: {
  readonly cwd: string;
  readonly commitSha: string;
  readonly mainRef?: string;
}): Promise<
  | { readonly ok: true; readonly mainRef: string }
  | { readonly ok: false; readonly reason: string }
> {
  const validSha = GitCommitShaSchema.parse(params.commitSha);
  const candidates =
    params.mainRef !== undefined
      ? [params.mainRef]
      : ["refs/remotes/origin/main", "refs/heads/main"];

  let resolvedMainRef: string | null = null;
  for (const candidate of candidates) {
    try {
      await execFileAsync("git", ["rev-parse", "--verify", candidate], {
        cwd: params.cwd,
      });
      resolvedMainRef = candidate;
      break;
    } catch (err: unknown) {
      if (!(err instanceof Error)) throw err;
    }
  }
  if (resolvedMainRef === null) {
    return {
      ok: false,
      reason: `未找到主干引用（尝试过：${candidates.join("、")}），请使用 fetch-depth: 0 检出主干。`,
    };
  }
  try {
    await execFileAsync(
      "git",
      ["merge-base", "--is-ancestor", validSha, resolvedMainRef],
      { cwd: params.cwd },
    );
    return { ok: true, mainRef: resolvedMainRef };
  } catch (err: unknown) {
    if (err instanceof Error) {
      return {
        ok: false,
        reason: `提交 ${validSha} 不在主干 ${resolvedMainRef} 历史中（拒绝悬空提交或非主干分支上的标签）。`,
      };
    }
    throw err;
  }
}
