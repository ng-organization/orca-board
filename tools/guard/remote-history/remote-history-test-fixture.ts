// 「推送检查以远端为准」验收共用的小夹具：造带假内容的旧历史、另一个本地裸仓库、问不到的远端。
// 密钥、私人词、原话全是编的；仓库都在测试临时目录里，网络只碰本机回环地址。
import { existsSync } from "node:fs";
import { mkdir, rm } from "node:fs/promises";
import { createServer, type RequestListener } from "node:http";
import { join } from "node:path";
import { buildFakeGitHubToken, spawnCommand, writeExecutableScript } from "../../testing/fixtures/guard-runner.ts";
import {
  CLEAN_LINES,
  N,
  PUBLIC_FILE,
  commitFiles,
  git,
  publicFileText,
  type GitTool,
} from "../owner-quote/owner-quote-public-main-test-fixture.ts";

export const ZERO_SHA = "0".repeat(40);

/** 旧历史里的一种不该流出去的内容。 */
export interface LeakKind {
  readonly label: string;
  readonly files: Readonly<Record<string, string>>;
  readonly message: string;
}

export const SECRET: LeakKind = {
  label: "密钥",
  files: { "old-secret.txt": `token=${buildFakeGitHubToken()}\n` },
  message: "旧提交一",
};
export const PRIVATE_WORD: LeakKind = {
  label: "私人词",
  files: { "old-word.txt": "部署到 fake-private-codename-xyz99\n" },
  message: "旧提交二",
};
export const QUOTE_IN_MESSAGE: LeakKind = {
  label: "原话（写在提交说明里）",
  files: { "old-note.md": `${CLEAN_LINES[0]}\n` },
  message: `旧提交三\n\n${N}`,
};
export const QUOTE_IN_FILE: LeakKind = {
  label: "原话（写在 main 的文件里）",
  files: { [PUBLIC_FILE]: publicFileText() },
  message: "旧提交四",
};

/** 每种内容各提交一次，返回提交号（顺序跟 kinds 一致）。 */
export async function commitLeaks(tool: GitTool, repoDir: string, kinds: readonly LeakKind[]): Promise<readonly string[]> {
  const shas: string[] = [];
  for (const kind of kinds) shas.push(await commitFiles(tool, repoDir, kind.files, kind.message));
  return shas;
}

export function commitClean(tool: GitTool, repoDir: string, fileName = "clean.md"): Promise<string> {
  return commitFiles(tool, repoDir, { [fileName]: `${CLEAN_LINES[1]}\n` }, "干净提交");
}

export async function createBareRepo(tool: GitTool, dir: string): Promise<string> {
  await mkdir(dir);
  await git(tool, dir, ["init", "--bare", "-q", "-b", "main"]);
  return dir;
}

/** 仓库里有没有这个提交对象。 */
export async function hasCommit(tool: GitTool, repoDir: string, sha: string): Promise<boolean> {
  const res = await spawnCommand({ bin: tool.realGitPath, args: ["cat-file", "-e", `${sha}^{commit}`], cwd: repoDir, env: tool.env });
  return res.code === 0;
}

type RunResult = Awaited<ReturnType<typeof spawnCommand>>;

/** 报错里没点到名的提交（空数组＝全点到了），用来确认是因为这些旧提交才拦的。 */
export function unnamedCommits(res: RunResult, shas: readonly string[]): readonly string[] {
  return shas.filter((sha) => !`${res.stderr}\n${res.stdout}`.includes(sha.slice(0, 7)));
}

/** 标准错误里有没有一行同时写着「问不到远端」和「全部历史」。 */
export function saysFullScan(res: RunResult): boolean {
  return res.stderr.split("\n").some((line) => line.includes("问不到远端") && line.includes("全部历史"));
}

// ---------- 问不到的远端 ----------

export interface UnaskableRemote {
  readonly url: string;
  /** 网址里的主机端口和假凭证，不许出现在输出里。 */
  readonly urlParts: readonly string[];
  readonly close: () => Promise<void>;
}

async function listenLocal(handler: RequestListener): Promise<{ readonly host: string; readonly close: () => Promise<void> }> {
  const server = createServer(handler);
  await new Promise<void>((done, fail) => {
    server.once("error", fail);
    server.listen(0, "127.0.0.1", done);
  });
  const address = server.address();
  if (address === null || typeof address === "string") throw new Error("本机 http 服务没拿到端口");
  return {
    host: `127.0.0.1:${String(address.port)}`,
    close: () =>
      new Promise<void>((done, fail) => {
        server.close((err) => { if (err === undefined) done(); else fail(err); });
        server.closeAllConnections();
      }),
  };
}

/** 一个刚关掉的本机端口；网址里带假凭证。 */
async function openRefusedRemote(): Promise<UnaskableRemote> {
  const { host, close } = await listenLocal((req, res) => { req.resume(); res.end(); });
  await close();
  const credential = ["fixture-user", "fixture-pass-1285"];
  return { url: `http://${credential.join(":")}@${host}/repo.git`, urlParts: [host, ...credential], close: () => Promise.resolve() };
}

/** 对什么请求都回 401 的本机服务。 */
async function openUnauthorizedRemote(): Promise<UnaskableRemote> {
  const { host, close } = await listenLocal((req, res) => {
    req.resume();
    res.writeHead(401, { "WWW-Authenticate": 'Basic realm="fixture"' });
    res.end();
  });
  return { url: `http://${host}/repo.git`, urlParts: [host], close };
}

export const UNASKABLE_REMOTES = [
  { label: "连不上", open: openRefusedRemote },
  { label: "要登录被拒（401）", open: openUnauthorizedRemote },
] as const;

export interface InputBoxProbe {
  readonly wasShown: () => boolean;
  readonly reset: () => Promise<void>;
}

/** 把仓库的 core.askPass 配成一个会留记号的脚本：git 一要弹输入框，记号就在。 */
export async function plantInputBox(tool: GitTool, repoDir: string, tempDir: string): Promise<InputBoxProbe> {
  const script = join(tempDir, "ask-pass");
  const marker = join(tempDir, "ask-pass-shown");
  await writeExecutableScript(script, `#!/usr/bin/env bash\n: > '${marker}'\necho fixture\n`);
  await git(tool, repoDir, ["config", "core.askPass", script]);
  return { wasShown: () => existsSync(marker), reset: () => rm(marker, { force: true }) };
}

/** 直接跑钩子以后，外面看得到的几件事。 */
export function hookOutcome(
  res: RunResult,
  remote: UnaskableRemote,
  inputBox: InputBoxProbe,
): { readonly allowed: boolean; readonly printedUrlParts: readonly string[]; readonly inputBoxShown: boolean } {
  return {
    allowed: res.code === 0,
    printedUrlParts: remote.urlParts.filter((part) => `${res.stderr}\n${res.stdout}`.includes(part)),
    inputBoxShown: inputBox.wasShown(),
  };
}
