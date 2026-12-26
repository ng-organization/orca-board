// 问远端「你已经有哪些提交」：验收测试没覆盖的几种情形。仓库都在临时目录里，网络只碰本机回环地址，登录名和口令是编的。
import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { extractPrePushAddedTexts, extractPrePushFiles, resolveNonShimGitBinary } from "@orca-board/leak-scan";
import { writeFakeGitConfigSync } from "../../testing/fixtures/fake-git-home.ts";

const ZERO_SHA = "0".repeat(40);
const LOGIN = ["fixture-user", "fixture-pass-1285"] as const;

let tempDir: string;
let oldRepo: string;
let localRepo: string;
let env: Readonly<Record<string, string | undefined>>;
let gitBin: string;
let server: Server | undefined;
const httpBackendChildren = new Set<ChildProcess>();

beforeEach(() => {
  tempDir = mkdtempSync(join(tmpdir(), "orca-remote-history-"));
  writeFakeGitConfigSync(tempDir);
  // 提交时间钉在同一秒：互为祖先的跟踪引用跨了秒，第一次问远端会没有答案、多问两次（#1714），红不红就看机器快慢。
  env = { PATH: process.env["PATH"], HOME: tempDir, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1", GIT_COMMITTER_DATE: "@1700000000 +0000" };
  gitBin = resolveNonShimGitBinary("git", env);
  oldRepo = createBare("old.git");
  localRepo = join(tempDir, "local");
  git(tempDir, ["init", "-q", "-b", "main", localRepo]);
  // 提交、推送会在后台自动起一次维护，它的锁文件会让「一个字节没动」的前后快照对不上。
  git(localRepo, ["config", "maintenance.auto", "false"]);
  git(localRepo, ["config", "gc.auto", "0"]);
  git(localRepo, ["remote", "add", "origin", oldRepo]);
  commit("first");
  git(localRepo, ["push", "-q", "origin", "main"]);
});

afterEach(async () => {
  vi.restoreAllMocks();
  for (const child of httpBackendChildren) child.kill("SIGKILL");
  httpBackendChildren.clear();
  const running = server;
  server = undefined;
  if (running !== undefined) {
    running.closeAllConnections();
    await new Promise((done) => running.close(done));
  }
  rmSync(tempDir, { recursive: true, force: true });
});

function git(cwd: string, args: readonly string[], input?: string): string {
  return execFileSync(gitBin, args, { cwd, env, encoding: "utf8", ...(input !== undefined ? { input } : {}) }).trim();
}

function createBare(name: string): string {
  const dir = join(tempDir, name);
  git(tempDir, ["init", "-q", "--bare", "-b", "main", dir]);
  return dir;
}

function commit(message: string): string {
  git(localRepo, ["-c", "user.name=T", "-c", "user.email=t@example.invalid", "commit", "-q", "--allow-empty", "-m", message]);
  return git(localRepo, ["rev-parse", "HEAD"]);
}

function writeScript(name: string, body: string): string {
  const file = join(tempDir, name);
  writeFileSync(file, `#!/usr/bin/env bash\n${body}\n`, { mode: 0o755 });
  return file;
}

interface CheckOutcome {
  /** 说明里给的原因；问到了就是空的。 */
  readonly reasons: readonly string[];
  /** 这次要查的提交。 */
  readonly scanned: readonly string[] | string;
}

/** 照钩子的顺序跑两处检查：先提文件（密钥、私人词），再提新增文字（原话）。 */
async function checkPush(
  pushUrl: string,
  options: { readonly cwd?: string; readonly remoteSha?: string } = {},
): Promise<CheckOutcome> {
  const cwd = options.cwd ?? localRepo;
  const update = {
    localRef: "refs/heads/topic",
    localSha: git(cwd, ["rev-parse", "HEAD"]),
    remoteRef: "refs/heads/topic",
    remoteSha: options.remoteSha ?? ZERO_SHA,
  };
  const push = { updates: [update], remoteName: "origin", remoteUrl: pushUrl, gitBin, cwd, env };
  const reasons: string[] = [];
  const files = await extractPrePushFiles({ ...push, onFullHistory: (reason) => reasons.push(reason) });
  if (!files.ok) return { reasons, scanned: files.message };
  const added = await extractPrePushAddedTexts(push);
  return { reasons, scanned: added.ok ? added.commits.map((c) => c.sha) : added.message };
}

/** 目录下每个文件的内容和修改时间，用来证明一个字节都没动。 */
function snapshot(root: string): readonly string[] {
  return readdirSync(root, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) => join(entry.parentPath, entry.name))
    .map((file) => `${relative(root, file)} ${String(statSync(file).mtimeMs)} ${createHash("sha256").update(readFileSync(file)).digest("hex")}`)
    .sort();
}

function isRunning(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err: unknown) {
    if (err instanceof Error && "code" in err && err.code === "ESRCH") return false;
    throw err;
  }
}

it("远端连上了却一直不回话：到时限就当问不到，连它拉起的子进程一起收掉", async () => {
  // 时限换成手动的：确认假 ssh 已经起来、正卡着，再让时限到，不看机器快慢。
  const limit = new AbortController();
  const timeout = vi.spyOn(AbortSignal, "timeout").mockReturnValue(limit.signal);
  const pidFile = join(tempDir, "ssh.pid");
  const hangingSsh = writeScript("hanging-ssh", `echo $$ > '${pidFile}.part'\nmv '${pidFile}.part' '${pidFile}'\nexec sleep 100000`);
  git(localRepo, ["config", "core.sshCommand", hangingSsh]);
  git(localRepo, ["config", "ssh.variant", "ssh"]);
  const head = git(localRepo, ["rev-parse", "HEAD"]);
  const url = "ssh://git.example.invalid/repo.git";
  git(localRepo, ["remote", "set-url", "origin", url]);
  const checked = checkPush(url);
  await vi.waitUntil(() => existsSync(pidFile), { timeout: 15_000 });
  limit.abort();
  expect(await checked).toEqual({ reasons: ["unaskable"], scanned: [head] });
  expect(timeout).toHaveBeenCalledWith(15_000);
  await vi.waitUntil(() => !isRunning(Number(readFileSync(pidFile, "utf8"))), { timeout: 15_000 });
});

it("问不到远端，但 git 这次报来了远端提交号：只扣掉它，别的都查", async () => {
  const reported = git(localRepo, ["rev-parse", "HEAD"]);
  const second = commit("second");
  git(localRepo, ["update-ref", "refs/remotes/origin/forged", second]);
  const third = commit("third");
  const url = join(tempDir, "missing.git");
  git(localRepo, ["remote", "set-url", "origin", url]);
  expect(await checkPush(url, { remoteSha: reported })).toEqual({ reasons: ["unaskable"], scanned: [second, third] });
});

/** 把请求转给 git http-backend；没带对登录名和口令就回 401。 */
function serveGitWithLogin(req: IncomingMessage, res: ServerResponse): void {
  const expected = `Basic ${Buffer.from(LOGIN.join(":")).toString("base64")}`;
  if (req.headers.authorization !== expected) {
    req.resume();
    res.writeHead(401, { "WWW-Authenticate": 'Basic realm="fixture"' }).end();
    return;
  }
  const url = new URL(req.url ?? "/", "http://127.0.0.1");
  const child = spawn(gitBin, ["http-backend"], {
    env: {
      ...env,
      GIT_PROJECT_ROOT: tempDir,
      GIT_HTTP_EXPORT_ALL: "1",
      PATH_INFO: url.pathname,
      QUERY_STRING: url.search.slice(1),
      REQUEST_METHOD: req.method,
      CONTENT_TYPE: req.headers["content-type"] ?? "",
      HTTP_CONTENT_ENCODING: req.headers["content-encoding"] ?? "",
      GIT_PROTOCOL: String(req.headers["git-protocol"] ?? ""),
      REMOTE_USER: LOGIN[0],
    },
    stdio: ["pipe", "pipe", "ignore"],
  });
  httpBackendChildren.add(child);
  req.pipe(child.stdin);
  const chunks: Buffer[] = [];
  child.stdout.on("data", (chunk: Buffer) => chunks.push(chunk));
  child.on("error", () => { httpBackendChildren.delete(child); });
  child.on("close", () => {
    httpBackendChildren.delete(child);
    const raw = Buffer.concat(chunks);
    const split = raw.indexOf("\r\n\r\n");
    for (const line of raw.subarray(0, split).toString("utf8").split("\r\n")) {
      const colon = line.indexOf(":");
      if (line.startsWith("Status:")) res.statusCode = Number.parseInt(line.slice(colon + 1), 10);
      else res.setHeader(line.slice(0, colon), line.slice(colon + 1).trim());
    }
    res.end(raw.subarray(split + 4));
  });
}

async function startLoginServer(): Promise<string> {
  const started = createServer(serveGitWithLogin);
  server = started;
  await new Promise<void>((done) => { started.listen(0, "127.0.0.1", done); });
  const address = started.address();
  if (address === null || typeof address === "string") throw new Error("本机 http 服务没拿到端口");
  return `http://127.0.0.1:${String(address.port)}/old.git`;
}

it("要登录的私有仓：仓库配置了 credential.helper 就问得到，没配就问不到", async () => {
  const url = await startLoginServer();
  const head = git(localRepo, ["rev-parse", "HEAD"]);
  const helper = writeScript("login", `[ "$1" = get ] && printf 'username=${LOGIN[0]}\\npassword=${LOGIN[1]}\\n'\nexit 0`);
  const other = join(tempDir, "no-helper");
  git(tempDir, ["clone", "-q", oldRepo, other]);
  for (const cwd of [other, localRepo]) git(cwd, ["remote", "set-url", "origin", url]);
  git(localRepo, ["config", "credential.helper", helper]);
  expect({ withoutHelper: await checkPush(url, { cwd: other }), withHelper: await checkPush(url) }).toEqual({
    withoutHelper: { reasons: ["unaskable"], scanned: [head] },
    withHelper: { reasons: [], scanned: [] },
  });
});

it("推送网址去问时会被 insteadOf 再改写到旧仓：不拿旧仓的回答当数，查全部历史", async () => {
  const newRepo = createBare("new.git");
  // 推送先看 pushInsteadOf，所以真推到新仓；去问（fetch）只看 insteadOf，会问到旧仓。
  git(localRepo, ["config", `url.${newRepo}.pushInsteadOf`, newRepo]);
  git(localRepo, ["config", `url.${oldRepo}.insteadOf`, newRepo]);
  git(localRepo, ["remote", "set-url", "origin", newRepo]);
  expect(git(localRepo, ["remote", "get-url", "--push", "origin"])).toBe(newRepo);
  const head = git(localRepo, ["rev-parse", "HEAD"]);

  expect(await checkPush(newRepo)).toEqual({ reasons: ["unaskable"], scanned: [head] });
});

it("几百个跟踪引用、两处都要答案：远端只被问一次，只查新提交，本地仓库一个字节没动", async () => {
  const published: string[] = [];
  for (let i = 0; i < 5; i += 1) published.push(commit(`published ${String(i)}`));
  git(localRepo, ["push", "-q", "origin", "main"]);
  let refs = "";
  for (let i = 0; i < 600; i += 1) refs += `create refs/remotes/origin/b${String(i)} ${published[i % 5] ?? ""}\n`;
  git(localRepo, ["update-ref", "--stdin"], refs);

  const askLog = join(tempDir, "asked");
  const ssh = writeScript("logging-ssh", `command="\${!#}"\necho x >> '${askLog}'\neval "exec '${gitBin}' \${command#git-}"`);
  const url = `ssh://git.example.invalid${oldRepo}`;
  git(localRepo, ["config", "core.sshCommand", ssh]);
  git(localRepo, ["config", "ssh.variant", "ssh"]);
  git(localRepo, ["remote", "set-url", "origin", url]);
  const fresh = commit("fresh");

  const before = snapshot(join(localRepo, ".git"));
  const outcome = await checkPush(url);
  expect({
    outcome,
    asked: readFileSync(askLog, "utf8").trim().split("\n").length,
    unchanged: snapshot(join(localRepo, ".git")),
  }).toEqual({ outcome: { reasons: [], scanned: [fresh] }, asked: 1, unchanged: before });
});
