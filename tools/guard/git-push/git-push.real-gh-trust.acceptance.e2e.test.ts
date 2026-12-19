// #171 验收预写：不经安装好的启动文件、直接裸跑 tools/check-git-push.ts 时，ORCA_BOARD_REAL_GH 要跟
// ORCA_BOARD_REAL_GIT 走同一个核对（绝对路径、存在、普通文件、可执行、不是替身、属主为 root 或当前账号、
// 没有 other / 共享组写权限），ORCA_BOARD_REAL_GIT 自己也要核对属主和写权限。
//
// 只测外面看得到的：裸跑 `node tools/check-git-push.ts ...` 的退出码、stderr，以及「真 git」「gh」各自留下的标记文件。
// 「真 git」是一个先记下参数、再转给本机真 git 的小脚本；「gh」是一个一跑就留标记的假脚本。
// 这两类脚本放在仓库 node_modules/.cache/orca-board/ 下新建的临时目录里：系统临时目录（/tmp、/var/folders 等）
// 下的 gh 路径本来就进不了 credential.helper 白名单，放那里既测不出第 1 条带 -c 时的拒绝，也放不行第 4 条。
// 权限位都在文件本身上显式 chmod，不依赖任何父目录的权限。
//
// 第 1 条「共享组可写」与第 2 条「属主既非 root 也非当前账号」在非 root 进程下没法从外面稳定造出来
// （组成员随机器而异、不能 chown），由工人补的注入信任策略单元测试覆盖，这里不测。
// 第 4 条、第 5 条是「照放行」类钉子，功能没做时也过。
import { existsSync } from "node:fs";
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { buildFakeGitHubToken, spawnCommand } from "../../testing/fixtures/guard-runner.ts";
import { REPO_ROOT, createInstallerFixture } from "../install-shims/install-shims-test-fixture.ts";
import { installShims } from "../install-shims/shim-installer.ts";
import { CHECK_GIT_PUSH_SCRIPT, createGitPushFixture, type GitPushFixture } from "./git-push-test-fixture.ts";

const NON_TEMP_BASE = join(REPO_ROOT, "node_modules", ".cache", "orca-board");
const UNTRUSTED_STDERR_RE = /写权限|可写|不可信/u;

let fx: GitPushFixture;
let scriptDir: string;
let gitLog: string;
let loggedGit: string;

type RunResult = Awaited<ReturnType<typeof spawnCommand>>;

async function writeScript(filePath: string, content: string, mode: number): Promise<string> {
  await writeFile(filePath, content, "utf8");
  await chmod(filePath, mode);
  return filePath;
}

async function writeLoggedGit(name: string, mode: number): Promise<string> {
  const dir = join(scriptDir, name);
  await mkdir(dir);
  return writeScript(
    join(dir, "git"),
    `#!/bin/sh\nprintf '%s\\n' "$*" >> "${gitLog}"\nexec "${fx.realGitPath}" "$@"\n`,
    mode,
  );
}

async function writeFakeGh(params: {
  readonly name: string;
  readonly mode: number;
  readonly extraLine?: string;
}): Promise<{ readonly ghPath: string; readonly ghMarker: string }> {
  const dir = join(scriptDir, params.name);
  await mkdir(dir);
  const ghMarker = join(fx.tempDir, `gh-ran-${params.name}`);
  const ghPath = await writeScript(
    join(dir, "gh"),
    [
      "#!/bin/sh",
      ...(params.extraLine !== undefined ? [params.extraLine] : []),
      `: > "${ghMarker}"`,
      "printf 'username=x\\npassword=y\\n'",
      "",
    ].join("\n"),
    params.mode,
  );
  return { ghPath, ghMarker };
}

function bareEnv(overrides: Readonly<Record<string, string | undefined>>): Record<string, string> {
  const merged: Record<string, string | undefined> = {
    ...fx.baseEnv,
    PATH: fx.toolBinDir,
    GIT_TERMINAL_PROMPT: "0",
    ORCA_BOARD_REAL_GIT: loggedGit,
    ...overrides,
  };
  return Object.fromEntries(
    Object.entries(merged).filter((entry): entry is [string, string] => entry[1] !== undefined),
  );
}

interface BareRun {
  readonly res: RunResult;
  readonly realGitCalls: string | null;
}

async function takeRealGitCalls(): Promise<string | null> {
  if (!existsSync(gitLog)) return null;
  const calls = await readFile(gitLog, "utf8");
  await rm(gitLog);
  return calls;
}

async function runBare(
  args: readonly string[],
  overrides: Readonly<Record<string, string | undefined>> = {},
): Promise<BareRun> {
  const res = await spawnCommand({
    bin: process.execPath,
    args: [CHECK_GIT_PUSH_SCRIPT, ...args],
    cwd: fx.localRepo,
    env: bareEnv(overrides),
  });
  return { res, realGitCalls: await takeRealGitCalls() };
}

async function withUnauthorizedRemote(run: (url: string) => Promise<void>): Promise<void> {
  const server = createServer((req: IncomingMessage, res: ServerResponse) => {
    req.resume();
    res.writeHead(401, { "WWW-Authenticate": 'Basic realm="git"' });
    res.end();
  });
  await new Promise<void>((done) => {
    server.listen(0, "127.0.0.1", () => {
      done();
    });
  });
  const address = server.address();
  if (address === null || typeof address === "string") {
    throw new Error("测试用 HTTP 服务没拿到 TCP 端口");
  }
  try {
    await run(`http://127.0.0.1:${String(address.port)}/repo.git`);
  } finally {
    await new Promise<void>((done) => {
      server.close(() => {
        done();
      });
    });
  }
}

beforeEach(async () => {
  fx = await createGitPushFixture();
  await mkdir(NON_TEMP_BASE, { recursive: true });
  scriptDir = await mkdtemp(join(NON_TEMP_BASE, "real-gh-trust-"));
  gitLog = join(fx.tempDir, "real-git-calls.log");
  loggedGit = await writeLoggedGit("git-ok", 0o755);
});

afterEach(async () => {
  await rm(scriptDir, { recursive: true, force: true });
  await fx.cleanup();
});

it("标准1：ORCA_BOARD_REAL_GH 指向 other 可写（0777 / 0757）的假 gh 时，裸跑 status 被拒，stderr 点明写权限问题，真 git 与该 gh 都不执行", async () => {
  for (const mode of [0o777, 0o757] as const) {
    const label = `ORCA_BOARD_REAL_GH=<mode ${mode.toString(8)} 的 gh> status`;
    const { ghPath, ghMarker } = await writeFakeGh({ name: `gh-${mode.toString(8)}`, mode });
    const { res, realGitCalls } = await runBare(["status"], { ORCA_BOARD_REAL_GH: ghPath });
    expect(res.code, `${label} 必须非 0 退出\n${res.stderr}`).not.toBe(0);
    expect(res.stderr, `${label} 的 stderr 应点明不可信或写权限问题`).toMatch(UNTRUSTED_STDERR_RE);
    expect(realGitCalls, `${label} 不得执行真 git`).toBeNull();
    expect(existsSync(ghMarker), `${label} 不得执行该 gh`).toBe(false);
  }
});

it('标准1：ORCA_BOARD_REAL_GH 指向 other 可写的假 gh 时，裸跑带 -c credential.helper=!"<该 gh>" auth git-credential 的命令被拒，stderr 点明写权限问题，真 git 与该 gh 都不执行', async () => {
  await withUnauthorizedRemote(async (url) => {
    for (const mode of [0o777, 0o757] as const) {
      const { ghPath, ghMarker } = await writeFakeGh({ name: `gh-cred-${mode.toString(8)}`, mode });
      for (const subcommand of [["status"], ["ls-remote", url]] as const) {
        const label = `ORCA_BOARD_REAL_GH=<mode ${mode.toString(8)} 的 gh> -c credential.helper=!"<该 gh>" auth git-credential ${subcommand[0]}`;
        const { res, realGitCalls } = await runBare(
          ["-c", `credential.helper=!"${ghPath}" auth git-credential`, ...subcommand],
          { ORCA_BOARD_REAL_GH: ghPath },
        );
        expect(res.code, `${label} 必须非 0 退出\n${res.stderr}`).not.toBe(0);
        expect(res.stderr, `${label} 的 stderr 应点明不可信或写权限问题`).toMatch(UNTRUSTED_STDERR_RE);
        expect(realGitCalls, `${label} 不得执行真 git`).toBeNull();
        expect(existsSync(ghMarker), `${label} 不得执行该 gh`).toBe(false);
      }
    }
  });
});

it("标准3：ORCA_BOARD_REAL_GH 为相对路径、不存在、目录、不可执行（0644）或含 gh 替身标记时，裸跑 status 被拒且不执行真 git", async () => {
  const relativeDir = join(fx.localRepo, "rel-bin");
  await mkdir(relativeDir);
  await writeScript(join(relativeDir, "gh"), "#!/bin/sh\nexit 0\n", 0o755);
  const dirAsGh = join(scriptDir, "gh-dir", "gh");
  await mkdir(dirAsGh, { recursive: true });
  const nonExecutable = await writeFakeGh({ name: "gh-0644", mode: 0o644 });
  const shimMarked = await writeFakeGh({
    name: "gh-shim-marked",
    mode: 0o755,
    extraLine: "# exec node check-outbound-github.ts",
  });

  for (const [what, value] of [
    ["相对路径", join("rel-bin", "gh")],
    ["不存在的路径", join(scriptDir, "missing", "gh")],
    ["目录", dirAsGh],
    ["不可执行文件（0644）", nonExecutable.ghPath],
    ["含 gh 替身标记的脚本", shimMarked.ghPath],
  ] as const) {
    const label = `ORCA_BOARD_REAL_GH 为${what}时 status`;
    const { res, realGitCalls } = await runBare(["status"], { ORCA_BOARD_REAL_GH: value });
    expect(res.code, `${label} 必须非 0 退出\n${res.stderr}`).not.toBe(0);
    expect(realGitCalls, `${label} 不得执行真 git`).toBeNull();
  }
});

it("标准3：ORCA_BOARD_REAL_GIT 指向 other 可写（0777 / 0757）的脚本时，裸跑 status 被拒且该脚本不执行", async () => {
  for (const mode of [0o777, 0o757] as const) {
    const label = `ORCA_BOARD_REAL_GIT=<mode ${mode.toString(8)} 的脚本> status`;
    const writableGit = await writeLoggedGit(`git-${mode.toString(8)}`, mode);
    const { res, realGitCalls } = await runBare(["status"], { ORCA_BOARD_REAL_GIT: writableGit });
    expect(res.code, `${label} 必须非 0 退出\n${res.stderr}`).not.toBe(0);
    expect(realGitCalls, `${label} 不得执行该脚本`).toBeNull();
  }
});

it('标准4：ORCA_BOARD_REAL_GH 指向合法 0755 假 gh 时，裸跑 status 与带 -c credential.helper=!"<该 gh>" auth git-credential status 照常放行', async () => {
  const { ghPath } = await writeFakeGh({ name: "gh-ok", mode: 0o755 });
  for (const args of [
    ["status"],
    ["-c", `credential.helper=!"${ghPath}" auth git-credential`, "status"],
  ] as const) {
    const label = `合法 ORCA_BOARD_REAL_GH 下 ${args.join(" ")}`;
    const { res, realGitCalls } = await runBare(args, { ORCA_BOARD_REAL_GH: ghPath });
    expect(res.code, `${label} 应照常放行\n${res.stderr}`).toBe(0);
    expect(realGitCalls, `${label} 应转给真 git`).toContain("status");
  }
});

it("标准4：未设置或设为空的 ORCA_BOARD_REAL_GH 时，裸跑 status 照常放行", async () => {
  for (const [what, value] of [
    ["未设置", undefined],
    ["空字符串", ""],
  ] as const) {
    const label = `ORCA_BOARD_REAL_GH ${what}时 status`;
    const { res, realGitCalls } = await runBare(["status"], { ORCA_BOARD_REAL_GH: value });
    expect(res.code, `${label} 应照常放行\n${res.stderr}`).toBe(0);
    expect(realGitCalls, `${label} 应转给真 git`).toContain("status");
  }
});

it("标准5：经 installShims 装出的启动脚本仍拦下含密钥推送、放行干净推送", async () => {
  const inst = await createInstallerFixture();
  try {
    const installed = await installShims({
      sourceRoot: REPO_ROOT,
      binDir: inst.binDir,
      installDir: inst.installDir,
      realGit: inst.realGitPath,
      realGh: inst.realGhPath,
      nodeBin: process.execPath,
      gitleaksBin: inst.gitleaksPath,
      privateConfig: inst.privateConfigPath,
      bashBin: inst.bashPath,
    });
    const home = join(inst.tempDir, "push-home");
    await mkdir(home);
    const env = { PATH: inst.binDir, HOME: home, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" };

    const cleanSha = await inst.commitLocal("clean-171.txt", "clean\n", "clean");
    const cleanPush = await spawnCommand({ bin: installed.gitShimPath, args: ["push", "origin", "main"], cwd: inst.localRepo, env });
    expect(cleanPush.code, cleanPush.stderr).toBe(0);
    expect(await inst.readRemoteMain()).toBe(cleanSha);

    await inst.commitLocal("secret-171.txt", `token=${buildFakeGitHubToken()}\n`, "secret");
    const secretPush = await spawnCommand({ bin: installed.gitShimPath, args: ["push", "origin", "main"], cwd: inst.localRepo, env });
    expect(secretPush.code).not.toBe(0);
    expect(secretPush.stderr).toContain("github-pat");
    expect(await inst.readRemoteMain()).toBe(cleanSha);
  } finally {
    await inst.cleanup();
  }
});
