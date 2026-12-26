// 真 git 不好造的几种情形（#1320），把 git 换成假命令来测：
// - 令牌不进命令行和报错（本机的 git 替身不放行 GIT_CONFIG_*，所以不能用真 git）；
// - 总被别人抢先时有次数上限，用完抛错；
// - git 起了子进程再卡住，到时限连子进程一起收掉（真 git 直连 git:// 时没有子进程，只杀外层也看不出来）；
//   按 Ctrl-C 时也一样；git 刚好在到点那一刻退出，不许因此崩掉；
// - git 的报错里带着网址，网址里的令牌要抹掉。
import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { writeExecutableScript } from "../../testing/fixtures/executable-script.ts";
import { readLowestRecord, writeLowestRecord } from "./lowest-record.ts";

const TOKEN = "sample-token-1320";
const ENCODED = Buffer.from(`x-access-token:${TOKEN}`, "utf8").toString("base64");

let dir: string;
const spawnedCommands: ChildProcess[] = [];
const spawnedPids: number[] = [];

function listenerCounts(): Record<"SIGINT" | "SIGTERM" | "SIGHUP", number> {
  return {
    SIGINT: process.listenerCount("SIGINT"),
    SIGTERM: process.listenerCount("SIGTERM"),
    SIGHUP: process.listenerCount("SIGHUP"),
  };
}

function killPid(pid: number): void {
  try {
    process.kill(pid, "SIGKILL");
  } catch (err: unknown) {
    if (err instanceof Error && "code" in err && err.code === "ESRCH") return;
    throw err;
  }
}

/** listing 是假 ls-remote 要跑的一行；推送一律失败。每次调用的参数和授权相关的环境各记一行。 */
async function useFakeGit(listing: string): Promise<void> {
  await writeExecutableScript(join(dir, "git"), [
    "#!/bin/sh",
    `echo "$*" >> '${dir}/args'`,
    `echo "$1 [$GIT_CONFIG_KEY_0] [$GIT_CONFIG_VALUE_0]" >> '${dir}/auth'`,
    'case "$1" in',
    `  ls-remote) ${listing} ;;`,
    "  push) echo 'remote: denied' >&2; exit 1 ;;",
    "  *) echo 1111111111111111111111111111111111111111 ;;",
    "esac",
    "",
  ].join("\n"));
  putFakeGitFirst();
}

function putFakeGitFirst(): void {
  vi.stubEnv("PATH", [dir, process.env["PATH"] ?? ""].join(delimiter));
}

/** 原地堵住事件循环等，等的时候本进程的定时器和子进程退出都不会被处理。 */
function blockUntil(what: string, isDone: () => boolean): void {
  const giveUpAt = performance.now() + 4_000;
  while (!isDone()) {
    if (performance.now() > giveUpAt) throw new Error(`一直没等到：${what}`);
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10);
  }
}

/** 等假 git 把进程号写进 name（写完会换行），返回它。 */
function waitForPid(name: string): number {
  const file = join(dir, name);
  blockUntil(name, () => existsSync(file) && readFileSync(file, "utf8").endsWith("\n"));
  const pid = Number(readFileSync(file, "utf8"));
  spawnedPids.push(pid);
  return pid;
}

/** 假 git 起一个睡着的子进程，把它的进程号写进 child-pid，然后一起卡住。 */
async function useStuckGit(): Promise<void> {
  await writeExecutableScript(join(dir, "git"), `#!/bin/sh\nsleep 30 &\necho $! > '${dir}/child-pid'\nwait\n`);
  putFakeGitFirst();
}

async function expectGone(pid: number): Promise<void> {
  await expect.poll(() => {
    try {
      return process.kill(pid, 0);
    } catch (err: unknown) {
      if (err instanceof Error && "code" in err && err.code === "ESRCH") return false;
      throw err;
    }
  }).toBe(false);
}

const linesOf = async (name: string): Promise<readonly string[]> =>
  (await readFile(join(dir, name), "utf8")).split("\n").filter((line) => line.length > 0);

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "orca-dup-push-"));
});

afterEach(async () => {
  for (const command of spawnedCommands.splice(0)) {
    if (command.exitCode === null && command.signalCode === null && command.pid !== undefined) {
      killPid(command.pid);
    }
  }
  const childPidFile = join(dir, "child-pid");
  if (existsSync(childPidFile)) {
    const childPid = Number(readFileSync(childPidFile, "utf8"));
    if (Number.isInteger(childPid) && childPid > 0) spawnedPids.push(childPid);
  }
  for (const pid of spawnedPids.splice(0)) killPid(pid);
  vi.useRealTimers();
  vi.unstubAllEnvs();
  await rm(dir, { recursive: true, force: true });
});

it("令牌只经环境变量交给推送那一步、只对 GitHub 的网址生效，命令行参数和报错里都没有；没人抢先却推不上去就不重试", async () => {
  vi.stubEnv("GITHUB_TOKEN", TOKEN);
  vi.stubEnv("GITHUB_SERVER_URL", "https://github.com");
  await useFakeGit(":");
  const failure: unknown = await writeLowestRecord({ cwd: dir, percentage: 3 }).catch((err: unknown) => err);

  expect(String(failure)).toContain("remote: denied");
  for (const text of [String(failure), await readFile(join(dir, "args"), "utf8")]) {
    expect(text).not.toContain(TOKEN);
    expect(text).not.toContain(ENCODED);
  }
  const authed = (await linesOf("auth")).filter((line) => !line.endsWith("[] []"));
  expect(authed).toEqual([`push [http.https://github.com/.extraheader] [AUTHORIZATION: basic ${ENCODED}]`]);
});

it("每次推之前都被别人换掉：试满 5 次就抛错，不会一直转", async () => {
  // 每问一次换一个提交号：拿已经记了几行参数当号码。
  await useFakeGit(`printf '%040d\\trefs/orca-board/lowest-test-dup\\n' "$(wc -l < '${dir}/args')"`);
  await expect(writeLowestRecord({ cwd: dir, percentage: 3 })).rejects.toThrow("remote: denied");
  const pushes = (await linesOf("args")).filter((line) => line.startsWith("push "));
  expect(pushes).toHaveLength(5);
  expect(pushes.filter((line) => !line.includes("--force-with-lease=refs/orca-board/lowest-test-dup:"))).toEqual([]);
});

it("读超时：git 自己起的子进程也收掉，不只杀外层", async () => {
  await useStuckGit();
  const before = listenerCounts();
  // 时钟是假的：等子进程真起来了才拨到时限，不靠机器快慢。
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
  const reading = readLowestRecord({ cwd: dir, timeoutMs: 60_000 });
  const childPid = waitForPid("child-pid");
  vi.advanceTimersByTime(60_000);
  vi.useRealTimers();
  expect(await reading).toMatchObject({ ok: false, kind: "timeout" });
  expect(listenerCounts()).toEqual(before);
  await expectGone(childPid);
});

it("正常退出后撤掉 SIGINT、SIGTERM、SIGHUP 监听", async () => {
  await writeExecutableScript(join(dir, "git"), "#!/bin/sh\nexit 0\n");
  putFakeGitFirst();
  const before = listenerCounts();

  const reading = await readLowestRecord({ cwd: dir, timeoutMs: 2_000 });

  expect(reading).toMatchObject({ ok: false, kind: "no-record" });
  expect(listenerCounts()).toEqual(before);
});

it("子进程异步触发 error 事件时撤掉 SIGINT、SIGTERM、SIGHUP 监听", async () => {
  const emptyBin = join(dir, "no-git");
  await mkdir(emptyBin);
  vi.stubEnv("PATH", emptyBin);
  const before = listenerCounts();

  const reading = await readLowestRecord({ cwd: dir, timeoutMs: 2_000 });

  expect(reading.ok).toBe(false);
  if (reading.ok) throw new Error("expected unreachable");
  expect(reading.kind).toBe("unreachable");
  expect(reading.reason).toContain("ENOENT");
  expect(listenerCounts()).toEqual(before);
});

// 只有 macOS 上挡得住：一组进程都退了、还没收尸时，那边给整组发信号报 EPERM；Linux 不报错，这条在那边总是绿的。
it("到点那一刻 git 刚好自己退了：照样当超时返回，不抛错", async () => {
  await writeExecutableScript(join(dir, "git"), `#!/bin/sh\necho $$ > '${dir}/git-pid'\n`);
  putFakeGitFirst();
  const reading = readLowestRecord({ cwd: dir, timeoutMs: 1 });
  const gitPid = String(waitForPid("git-pid"));
  blockUntil("git 退出", () => execFileSync("ps", ["-o", "stat=", "-p", gitPid], { encoding: "utf8" }).trim().startsWith("Z"));
  expect(await reading).toMatchObject({ ok: false, kind: "timeout" });
});

/** 另起一条读记录的命令；prelude 在它加载被测代码之前跑。返回它是被哪个信号结束的。 */
function startReadingCommand(prelude: string): {
  readonly kill: (signal?: NodeJS.Signals) => void;
  readonly exited: Promise<NodeJS.Signals | null>;
} {
  const moduleUrl = pathToFileURL(join(import.meta.dirname, "lowest-record.ts")).href;
  const read = `import(${JSON.stringify(moduleUrl)}).then((m) => m.readLowestRecord({ cwd: ".", timeoutMs: 60000 }))`;
  const command = spawn(process.execPath, ["-e", `${prelude}\n${read}`], { cwd: dir, stdio: "ignore" });
  spawnedCommands.push(command);
  const exited = new Promise<NodeJS.Signals | null>((resolveExit) => {
    command.on("exit", (...[, signal]) => { resolveExit(signal); });
  });
  return { kill: (signal = "SIGINT") => { command.kill(signal); }, exited };
}

it.each(["SIGINT", "SIGTERM", "SIGHUP"] as const)("收到 %s：命令照样被中断，git 那一组也一起收掉", async (signal) => {
  await useStuckGit();
  const command = startReadingCommand("");
  const childPid = waitForPid("child-pid");
  command.kill(signal);
  expect(await command.exited).toBe(signal);
  await expectGone(childPid);
});

// 从外面发信号撞不准「git 刚起来」那一下，所以让命令自己在 spawn 返回之前发：
// 等 git 的子进程真起来了，给自己发 SIGINT，再停一会儿让信号落地。
const INTERRUPT_INSIDE_SPAWN = `
const childProcess = require("node:child_process");
const { existsSync, readFileSync } = require("node:fs");
const pause = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
const realSpawn = childProcess.spawn;
childProcess.spawn = (...args) => {
  const child = realSpawn(...args);
  const giveUpAt = performance.now() + 4000;
  while (!(existsSync("child-pid") && readFileSync("child-pid", "utf8").endsWith("\\n"))) {
    if (performance.now() > giveUpAt) throw new Error("timeout waiting for child-pid");
    pause(10);
  }
  process.kill(process.pid, "SIGINT");
  pause(200);
  return child;
};
require("node:module").syncBuiltinESMExports();
`;

it("按 Ctrl-C 正赶上 git 刚起来：git 那一组照样收掉", async () => {
  await useStuckGit();
  const command = startReadingCommand(INTERRUPT_INSIDE_SPAWN);
  expect(await command.exited).toBe("SIGINT");
  await expectGone(waitForPid("child-pid"));
});

it("git 报错里的网址：@ 前那段抹掉，令牌不印出来，读和写都一样", async () => {
  const urls = `http://${TOKEN}@git.invalid/x.git https://me:${TOKEN}@git.invalid/x.git`;
  await useFakeGit(`echo "fatal: could not read Password for '${urls}'" >&2; exit 128`);
  const reading = await readLowestRecord({ cwd: dir });
  const failure: unknown = await writeLowestRecord({ cwd: dir, percentage: 3 }).catch((err: unknown) => err);
  for (const text of [JSON.stringify(reading), String(failure)]) {
    expect(text).toContain("could not read Password for 'http://git.invalid/x.git https://git.invalid/x.git'");
    expect(text).not.toContain(TOKEN);
  }
});

it("调用 git 时关掉所有密码提示环境变量，覆盖外部已有值", async () => {
  vi.stubEnv("GIT_TERMINAL_PROMPT", "1");
  vi.stubEnv("GIT_ASKPASS", "/bin/echo");
  vi.stubEnv("SSH_ASKPASS", "/bin/echo");
  vi.stubEnv("SSH_ASKPASS_REQUIRE", "force");
  vi.stubEnv("GCM_INTERACTIVE", "always");
  const dump = join(dir, "no-prompt-env");
  await writeExecutableScript(
    join(dir, "git"),
    [
      "#!/bin/sh",
      `printf 'GIT_TERMINAL_PROMPT=%s\\nGIT_ASKPASS=%s\\nSSH_ASKPASS=%s\\nSSH_ASKPASS_REQUIRE=%s\\nGCM_INTERACTIVE=%s\\n' "$GIT_TERMINAL_PROMPT" "$GIT_ASKPASS" "$SSH_ASKPASS" "$SSH_ASKPASS_REQUIRE" "$GCM_INTERACTIVE" > '${dump}'`,
      "exit 0",
      "",
    ].join("\n"),
  );
  putFakeGitFirst();
  await readLowestRecord({ cwd: dir });
  expect(await readFile(dump, "utf8")).toBe(
    "GIT_TERMINAL_PROMPT=0\nGIT_ASKPASS=\nSSH_ASKPASS=\nSSH_ASKPASS_REQUIRE=never\nGCM_INTERACTIVE=never\n",
  );
});
