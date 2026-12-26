import { mkdir } from "node:fs/promises";
import { createServer, Server as HttpServer, type IncomingMessage, type ServerResponse } from "node:http";
import { Server as HttpsServer } from "node:https";
import type { Server as NetServer } from "node:net";
import { delimiter, join } from "node:path";
import { writeFakeGitConfig } from "../../testing/fixtures/fake-git-home.ts";
import { runRealGit, spawnCommand, writeExecutableScript } from "../../testing/fixtures/guard-runner.ts";
import {
  createInstallerFixture,
  type InstallerFixture,
} from "../install-shims/install-shims-test-fixture.ts";
import { installShims } from "../install-shims/shim-installer.ts";
import type { GitPushFixture } from "./git-push-test-fixture.ts";

type Env = Readonly<Record<string, string | undefined>>;

/** 源码替身的夹具和装好的替身都满足这个形状，跑法和断言共用一份。 */
export type ShimTarget = Pick<
  GitPushFixture,
  "shimGit" | "localRepo" | "remoteRepo" | "realGitPath" | "baseEnv"
>;

export interface ShimRun {
  readonly code: number | null;
  readonly stdout: string;
  readonly stderr: string;
  /** 远端任何一个引用变了都算，不只看 main。 */
  readonly remoteChanged: boolean;
}

export function listRefs(target: ShimTarget, repo = target.remoteRepo): Promise<string> {
  return runRealGit(target.realGitPath, repo, ["for-each-ref"], target.baseEnv);
}

export async function runGitCommand(
  target: ShimTarget,
  args: readonly string[],
  options: {
    readonly bin?: string;
    readonly cwd?: string;
    readonly env?: Env;
    readonly stdin?: string;
  } = {},
): Promise<ShimRun> {
  const before = await listRefs(target);
  const res = await spawnCommand({
    bin: options.bin ?? target.shimGit,
    args,
    cwd: options.cwd ?? target.localRepo,
    env: { ...target.baseEnv, ...options.env },
    ...(options.stdin !== undefined ? { stdin: options.stdin } : {}),
  });
  return { ...res, remoteChanged: (await listRefs(target)) !== before };
}

/**
 * 列出「没拦好」的地方，空数组就是拦好了：退出码非 0、远端没变、
 * stderr 点明了每个 `mentions`，且没有回显 `hides` 里的原值。
 */
export function refusalProblems(
  run: ShimRun,
  mentions: readonly string[],
  hides: readonly string[] = [],
): readonly string[] {
  const output = `${run.stdout}\n${run.stderr}`;
  return [
    ...(run.code === 0 ? ["退出码是 0"] : []),
    ...(run.remoteChanged ? ["远端被改了"] : []),
    ...mentions.filter((text) => !run.stderr.includes(text)).map((text) => `没点明 ${text}：${run.stderr}`),
    ...hides.filter((text) => output.includes(text)).map(() => "回显了原值"),
  ];
}

/**
 * 顶替真 git 或 node 的脚本：打印收到的参数、环境变量和一行标准输入，退出码 7。
 * 守卫自己的探测（版本号、钩子路径）照常应付过去。
 */
export async function writeEchoProgram(path: string): Promise<void> {
  await writeExecutableScript(
    path,
    [
      "#!/usr/bin/env bash",
      'case "$*" in --version) echo "git version 2.50.0"; exit 0 ;; *--path-format=*) exit 1 ;; esac',
      "printf 'ARG:%s\\n' \"$@\"",
      "env",
      'IFS= read -r line; echo "STDIN:$line"; exit 7',
      "",
    ].join("\n"),
  );
}

/** 从 `writeEchoProgram` 的输出里取出它收到的参数。 */
export function echoedArgs(run: ShimRun): readonly string[] {
  return run.stdout.split("\n").flatMap((line) => (line.startsWith("ARG:") ? [line.slice(4)] : []));
}

export interface InstalledShimFixture extends ShimTarget {
  readonly installer: InstallerFixture;
  readonly homeDir: string;
  readonly ghShim: string;
}

/** 经 installShims 装出启动脚本和打包好的检查程序，家目录也是假的。 */
export async function createInstalledShimFixture(realGh?: string): Promise<InstalledShimFixture> {
  const installer = await createInstallerFixture();
  try {
    return await installInto(installer, realGh ?? installer.realGhPath);
  } catch (err: unknown) {
    await installer.cleanup();
    throw err;
  }
}

async function installInto(installer: InstallerFixture, realGh: string): Promise<InstalledShimFixture> {
  const homeDir = join(installer.tempDir, "installed-home");
  await mkdir(homeDir);
  await writeFakeGitConfig(
    homeDir,
    "[user]\n  name = Test\n  email = test@example.invalid\n",
  );
  const installed = await installShims({
    binDir: installer.binDir,
    installDir: installer.installDir,
    realGit: installer.realGitPath,
    realGh,
    gitleaksBin: installer.gitleaksPath,
    privateConfig: installer.privateConfigPath,
    env: { HOME: homeDir, PATH: installer.toolBinDir, GIT_CONFIG_NOSYSTEM: "1" },
  });
  return {
    installer,
    homeDir,
    ghShim: installed.ghShimPath,
    shimGit: installed.gitShimPath,
    localRepo: installer.localRepo,
    remoteRepo: installer.remoteRepo,
    realGitPath: installer.realGitPath,
    baseEnv: { HOME: homeDir, PATH: [installer.binDir, installer.toolBinDir].join(delimiter) },
  };
}

export async function listenOnLoopback(server: NetServer): Promise<number> {
  await new Promise<void>((done) => {
    server.listen(0, "127.0.0.1", () => {
      done();
    });
  });
  const address = server.address();
  if (address === null || typeof address === "string") {
    throw new Error("测试服务没拿到 TCP 端口");
  }
  return address.port;
}

export async function closeServer(server: NetServer): Promise<void> {
  if (server instanceof HttpServer || server instanceof HttpsServer) {
    server.closeAllConnections();
  }
  await new Promise<void>((done) => {
    server.close(() => {
      done();
    });
  });
}

/** 一律回 401 的远端：真 git 连上它就会去叫凭据助手。 */
export async function withUnauthorizedRemote(run: (url: string) => Promise<void>): Promise<void> {
  const server = createServer((req: IncomingMessage, res: ServerResponse) => {
    req.resume();
    res.writeHead(401, { "WWW-Authenticate": 'Basic realm="git"' });
    res.end();
  });
  const port = await listenOnLoopback(server);
  try {
    await run(`http://127.0.0.1:${String(port)}/repo.git`);
  } finally {
    await closeServer(server);
  }
}
