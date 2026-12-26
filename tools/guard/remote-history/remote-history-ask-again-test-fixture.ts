// 「没问出来再问一次」两份测试共用的夹具：一个本地仓、一个本机裸仓库当远端，还有照念一段话的假 ssh。
// 仓库都在临时目录里，不连网；提交、密钥、主机名全是编的。
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { extractPrePushAddedTexts, extractPrePushFiles, resolveNonShimGitBinary } from "@orca-board/leak-scan";
import { writeFakeGitConfigSync } from "../../testing/fixtures/fake-git-home.ts";
import { formatFullHistoryNotice } from "../scan/virtual-scan.ts";
import { ZERO_SHA } from "./remote-history-test-fixture.ts";

export const HOST = "git.zq7host.invalid";

interface Outcome {
  readonly scanned: readonly string[] | string;
  readonly reasons: readonly string[];
  readonly notice: string;
}

export class AskAgainRepos {
  readonly tempDir = mkdtempSync(join(tmpdir(), "orca-ask-again-"));
  readonly remote = join(this.tempDir, "remote.git");
  readonly local = join(this.tempDir, "local");
  private readonly trace = join(this.tempDir, "trace");
  private readonly env = { PATH: process.env["PATH"], HOME: this.tempDir, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" };
  private readonly gitBin = resolveNonShimGitBinary("git", this.env);

  constructor() {
    writeFakeGitConfigSync(this.tempDir);
  }

  cleanup(): void {
    rmSync(this.tempDir, { recursive: true, force: true });
  }

  git(cwd: string, args: readonly string[]): string {
    return execFileSync(this.gitBin, args, { cwd, env: this.env, encoding: "utf8" }).trim();
  }

  commit(message: string, parents: readonly string[] = ["HEAD"]): string {
    const identity = ["-c", "user.name=T", "-c", "user.email=t@example.invalid"];
    return this.git(this.local, [...identity, "commit-tree", "HEAD^{tree}", ...parents.flatMap((parent) => ["-p", parent]), "-m", message]);
  }

  /** 远端主干叫 trunk，有一个提交；本地在它上面多一个没推过的提交。返回那个新提交。 */
  setUp(trunk: string): string {
    this.git(this.tempDir, ["init", "-q", "--bare", "-b", trunk, this.remote]);
    this.git(this.tempDir, ["init", "-q", "-b", trunk, this.local]);
    for (const [key, value] of [["maintenance.auto", "false"], ["gc.auto", "0"]] as const) this.git(this.local, ["config", key, value]);
    this.git(this.local, ["remote", "add", "origin", this.remote]);
    this.git(this.local, ["-c", "user.name=T", "-c", "user.email=t@example.invalid", "commit", "-q", "--allow-empty", "-m", "first"]);
    this.git(this.local, ["push", "-q", "origin", trunk]);
    const fresh = this.commit("fresh");
    this.git(this.local, ["update-ref", "HEAD", fresh]);
    return fresh;
  }

  /** 一条远端没有、也没有共同历史的跟踪分支：拿全部去问就会报错。 */
  plantOrphan(): void {
    this.git(this.local, ["update-ref", "refs/remotes/origin/old-pages", this.commit("orphan", [])]);
  }

  async checkPush(url: string = this.remote): Promise<Outcome> {
    const localSha = this.git(this.local, ["rev-parse", "HEAD"]);
    const reasons: string[] = [];
    let notice = "";
    const push = {
      updates: [{ localRef: "refs/heads/topic", localSha, remoteRef: "refs/heads/topic", remoteSha: ZERO_SHA }],
      remoteName: "origin",
      remoteUrl: url,
      gitBin: this.gitBin,
      cwd: this.local,
      env: { ...this.env, GIT_TRACE2_EVENT: this.trace },
    };
    const files = await extractPrePushFiles({
      ...push,
      onFullHistory: (reason, cause) => {
        reasons.push(reason);
        notice += formatFullHistoryNotice(reason, cause);
      },
    });
    if (!files.ok) throw new Error(files.message);
    const added = await extractPrePushAddedTexts(push);
    return { scanned: added.ok ? added.commits.map((item) => item.sha) : added.message, reasons, notice };
  }

  /** git 真的去问了远端几次：negotiate 是问提交，list 是列分支。 */
  countAsks(): { readonly negotiate: number; readonly list: number } {
    const starts = readFileSync(this.trace, "utf8").split("\n").filter((line) => line.includes('"event":"start"'));
    return {
      negotiate: starts.filter((line) => line.includes('"--negotiate-only"')).length,
      list: starts.filter((line) => line.includes('"ls-remote"') && !line.includes('"--get-url"')).length,
    };
  }

  /** 换成假 ssh：照念 said 就失败退出。git 自己会在后面接一句「fatal: Could not read from remote repository.」。 */
  speakOverSsh(url: string, said: string): void {
    const text = join(this.tempDir, "said");
    const ssh = join(this.tempDir, "ssh");
    writeFileSync(text, said);
    writeFileSync(ssh, `#!/usr/bin/env bash\ncat '${text}' >&2\necho x >> '${text}.asked'\nexit 255\n`, { mode: 0o755 });
    for (const [key, value] of [["core.sshCommand", ssh], ["ssh.variant", "ssh"], ["remote.origin.url", url]] as const) {
      this.git(this.local, ["config", key, value]);
    }
  }
}
