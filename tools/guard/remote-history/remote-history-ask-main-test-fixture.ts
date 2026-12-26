// 「拿全部跟踪分支没问出来，就只拿主干再问」验收共用的夹具：造会让 git 报错的跟踪分支、中途坏掉的本机 http 远端。
// 仓库都在测试临时目录里，网络只碰本机回环地址；提交、登录名、口令全是编的。
import { spawn, type ChildProcess } from "node:child_process";
import { writeFileSync } from "node:fs";
import { mkdir } from "node:fs/promises";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { dirname, join } from "node:path";
import { extractPrePushAddedTexts } from "@orca-board/leak-scan";
import { runRealGit, writeExecutableScript } from "../../testing/fixtures/guard-runner.ts";
import { git, type GitTool } from "../owner-quote/owner-quote-public-main-test-fixture.ts";
import { ZERO_SHA } from "./remote-history-test-fixture.ts";

/** 一个本地仓和它的 origin（本机裸仓库）。 */
export interface AskRepo {
  readonly tool: GitTool;
  readonly dir: string;
  readonly remote: string;
}

/** 关掉后台自动维护：它会在测试收尾时还在写仓库。 */
export async function stopBackgroundUpkeep(repo: AskRepo): Promise<void> {
  for (const cwd of [repo.dir, repo.remote]) {
    for (const key of ["maintenance.auto", "receive.autogc"]) await git(repo.tool, cwd, ["config", key, "false"]);
    await git(repo.tool, cwd, ["config", "gc.auto", "0"]);
  }
}

// ---------- 会触发 expected 'acknowledgments' 的跟踪分支 ----------

/** 造一个空改动的提交，不动工作目录和当前分支；时间排在 HEAD 之后，git 发提交时先发它。 */
function createDetachedCommit(repo: AskRepo, order: number, parents: readonly string[]): Promise<string> {
  const date = `${String(Math.floor(Date.now() / 1000) + 3600 + order)} +0000`;
  const who = { NAME: "Test", EMAIL: "test@example.invalid", DATE: date };
  const identity = Object.fromEntries(
    Object.entries(who).flatMap(([key, value]) => [[`GIT_AUTHOR_${key}`, value], [`GIT_COMMITTER_${key}`, value]]),
  );
  const args = ["commit-tree", "HEAD^{tree}", ...parents.flatMap((parent) => ["-p", parent]), "-m", `分支提交 ${String(order)}`];
  return runRealGit(repo.tool.realGitPath, repo.dir, args, { ...repo.tool.env, ...identity });
}

/** 一条跟远端没有一点共同历史的跟踪分支：远端早删了、本地还留着的那种。 */
async function plantOrphanTracking(repo: AskRepo): Promise<void> {
  await git(repo.tool, repo.dir, ["update-ref", "refs/remotes/origin/old-pages", await createDetachedCommit(repo, 0, [])]);
}

/** 主干加 16 条从主干长出来、都真在远端的分支：正好从 17 条起，git 第一批发不到主干。 */
async function plantManyTracking(repo: AskRepo): Promise<void> {
  const refspecs: string[] = [];
  for (let i = 0; i < 16; i += 1) {
    refspecs.push(`${await createDetachedCommit(repo, i, ["refs/remotes/origin/main"])}:refs/heads/b${String(i)}`);
  }
  await git(repo.tool, repo.dir, ["push", "-q", "origin", ...refspecs]);
}

export const TRIGGERS = [
  { label: "有一条孤儿跟踪分支", plant: plantOrphanTracking },
  { label: "17 条跟踪分支都真在远端", plant: plantManyTracking },
] as const;

/** 推 HEAD 到 origin 的新分支 topic 时，检查会查哪些提交（旧的在前）。 */
export async function listScannedCommits(repo: AskRepo, pushUrl: string): Promise<readonly string[]> {
  const localSha = await git(repo.tool, repo.dir, ["rev-parse", "HEAD"]);
  const added = await extractPrePushAddedTexts({
    updates: [{ localRef: "refs/heads/topic", localSha, remoteRef: "refs/heads/topic", remoteSha: ZERO_SHA }],
    remoteName: "origin",
    remoteUrl: pushUrl,
    gitBin: repo.tool.realGitPath,
    cwd: repo.dir,
    env: repo.tool.env,
  });
  if (!added.ok) throw new Error(added.message);
  return added.commits.map((commit) => commit.sha);
}

// ---------- 本机 http 远端 ----------

/** 坏法：断网（端口关掉）、没权限（一律 401）、一直不回话。 */
export type Breakage = "offline" | "unauthorized" | "silent";

export interface HttpRemote {
  /** 不带登录名的网址。 */
  readonly url: string;
  readonly withLogin: (login: string) => string;
  readonly close: () => Promise<void>;
}

interface HttpRemoteOptions {
  readonly breakage?: Breakage;
  /** start：一开始就坏；after-error：先用真 git 答到报出那句错为止，再坏。 */
  readonly when?: "start" | "after-error";
  /** 每卡住一个请求叫一次。 */
  readonly onSilent?: () => void;
}

/** 把一个请求交给真的 git http-backend，返回它的原始输出。 */
function runHttpBackend(repo: AskRepo, req: IncomingMessage, children: Set<ChildProcess>): Promise<Buffer> {
  const url = new URL(req.url ?? "/", "http://127.0.0.1");
  const child = spawn(repo.tool.realGitPath, ["http-backend"], {
    env: {
      ...repo.tool.env,
      GIT_PROJECT_ROOT: dirname(repo.remote),
      GIT_HTTP_EXPORT_ALL: "1",
      PATH_INFO: url.pathname,
      QUERY_STRING: url.search.slice(1),
      REQUEST_METHOD: req.method,
      CONTENT_TYPE: req.headers["content-type"],
      HTTP_CONTENT_ENCODING: req.headers["content-encoding"]?.toString(),
      GIT_PROTOCOL: req.headers["git-protocol"]?.toString(),
    },
    stdio: ["pipe", "pipe", "ignore"],
  });
  children.add(child);
  req.pipe(child.stdin);
  return new Promise((done, fail) => {
    const chunks: Buffer[] = [];
    child.stdout.on("data", (chunk: Buffer) => chunks.push(chunk));
    child.on("error", (err) => {
      children.delete(child);
      fail(err);
    });
    child.on("close", () => {
      children.delete(child);
      done(Buffer.concat(chunks));
    });
  });
}

function sendCgiOutput(res: ServerResponse, raw: Buffer): void {
  const headEnd = raw.indexOf("\r\n\r\n");
  const headers = raw.toString("latin1", 0, headEnd).split("\r\n").map((line) => line.split(/:\s*/u, 2));
  const status = headers.find(([name]) => name === "Status")?.[1];
  res.statusCode = status === undefined ? 200 : Number.parseInt(status, 10);
  for (const [name, value] of headers) if (name !== undefined && value !== undefined && name !== "Status") res.setHeader(name, value);
  res.end(raw.subarray(headEnd + 4));
}

/** 用真的 git http-backend 开 repo.remote 的 http 网址；给了 breakage 就照 when 坏掉，坏了不再好。 */
export async function openHttpRemote(repo: AskRepo, options: HttpRemoteOptions = {}): Promise<HttpRemote> {
  const { breakage, when = "start", onSilent } = options;
  const children = new Set<ChildProcess>();
  let broken = breakage !== undefined && when === "start";
  const serve = async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    if (broken) {
      req.resume();
      if (breakage === "silent") onSilent?.();
      else res.writeHead(401, { "WWW-Authenticate": 'Basic realm="fixture"' }).end();
      return;
    }
    const raw = await runHttpBackend(repo, req, children);
    // 远端没认提交就直接回 packfile，git 收到这个才报那句错；从下一个请求起就坏。
    if (breakage !== undefined && raw.includes("packfile\n")) {
      broken = true;
      res.setHeader("Connection", "close");
      if (breakage === "offline") server.close();
    }
    sendCgiOutput(res, raw);
  };
  const server = createServer((req, res) => {
    serve(req, res).catch((err: unknown) => { res.destroy(err instanceof Error ? err : new Error(String(err))); });
  });
  await new Promise<void>((done) => { server.listen(0, "127.0.0.1", done); });
  const address = server.address();
  if (address === null || typeof address === "string") throw new Error("本机 http 服务没拿到端口");
  const rest = `127.0.0.1:${String(address.port)}/${repo.remote.slice(dirname(repo.remote).length + 1)}`;
  const close = async (): Promise<void> => {
    for (const child of children) child.kill("SIGKILL");
    children.clear();
    if (server.listening) await new Promise<void>((done) => { server.close(() => { done(); }); server.closeAllConnections(); });
    else server.closeAllConnections();
  };
  if (broken && breakage === "offline") await close();
  return { url: `http://${rest}`, withLogin: (login) => `http://${login}@${rest}`, close };
}

// ---------- 手动的时限 ----------

export interface ManualTimeLimit {
  /** 拿来当 ORCA_BOARD_NODE_BIN：钩子进程里 AbortSignal.timeout 给的时限只听 expire 的。 */
  readonly nodeBin: string;
  /** 让钩子里已经开始算的时限立刻到；之后才开始算的照真的走。 */
  readonly expire: () => void;
}

/** 钩子是另一个进程，测试没法替它的时钟：预先载入一小段脚本，看到记号文件变了就让时限到。 */
export async function createManualTimeLimit(tempDir: string): Promise<ManualTimeLimit> {
  const dir = join(tempDir, "time-limit");
  await mkdir(dir);
  const mark = join(dir, "expired");
  const preload = join(dir, "preload.mjs");
  writeFileSync(mark, "0");
  writeFileSync(
    preload,
    `import { readFileSync } from "node:fs";
let running = [];
let seen = "0";
AbortSignal.timeout = () => { const c = new AbortController(); running.push(c); return c.signal; };
setInterval(() => {
  const now = readFileSync(${JSON.stringify(mark)}, "utf8");
  if (now === seen || now === "") return;
  seen = now;
  for (const c of running) c.abort(new DOMException("The operation was aborted due to timeout", "TimeoutError"));
  running = [];
}, 20).unref();
`,
  );
  const nodeBin = join(dir, "node");
  await writeExecutableScript(nodeBin, `#!/usr/bin/env bash\nexec '${process.execPath}' --import '${preload}' "$@"\n`);
  let count = 0;
  return { nodeBin, expire: () => { count += 1; writeFileSync(mark, String(count)); } };
}
