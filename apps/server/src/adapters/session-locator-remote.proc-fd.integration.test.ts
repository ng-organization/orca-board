// 验收：另一台电脑（Linux）上读不了 /proc/<进程号>/fd 时，不说成「没说过话」。
// 真的用 python3 跑定位脚本；脚本前面垫一段，把 /proc 换成临时目录里摆好的假目录，指定的进程目录读的时候报没权限。
import { execFile } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MachineCodeSchema } from "@orca-board/contract";
import { afterEach, expect, it } from "vitest";
import type { SessionLocateResult } from "./conversation-types.ts";
import { fakeHcExecResult } from "./herdr-exec-test-fixture.ts";
import type { HerdrClientPort, HerdrExecResult } from "./herdr-types.ts";
import { PerMachineSerialQueue } from "./remote-file-slice-reader.ts";
import { locateRemoteSession } from "./session-locator-remote.ts";

const WRAPPER_PID = 701;
const AGY_PID = 702;
const SESSION = "conv-remote-proc";

const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });

function fakeProcPrelude(root: string, unreadablePids: readonly number[]): string {
  const denied = unreadablePids.map((pid) => `/proc/${String(pid)}/fd`);
  return [
    "import builtins,os",
    `_root=${JSON.stringify(root)}`,
    `_denied=${JSON.stringify(denied)}`,
    "def _at(p): return _root+p if isinstance(p,str) and (p==\"/proc\" or p.startswith(\"/proc/\")) else p",
    "def _read(orig):",
    " def run(p=\".\",*a,**k):",
    "  if isinstance(p,str) and p.rstrip(\"/\") in _denied: raise PermissionError(13,\"Permission denied\",p)",
    "  return orig(_at(p),*a,**k)",
    " return run",
    "for _n in (\"listdir\",\"scandir\"): setattr(os,_n,_read(getattr(os,_n)))",
    "os.access=lambda p,m,orig=os.access,**k: False if p in _denied else orig(_at(p),m,**k)",
    "os.readlink=lambda p,orig=os.readlink,**k: orig(_at(p),**k)",
    "for _n in (\"isdir\",\"isfile\",\"exists\"): setattr(os.path,_n,(lambda orig: lambda p: orig(_at(p)))(getattr(os.path,_n)))",
    "builtins.open=lambda p,*a,_orig=builtins.open,**k: _orig(_at(p),*a,**k)",
    "",
  ].join("\n");
}

/** 包装进程 701 下面是 agy 702；openLock 表示 702 开着这段会话的锁文件。 */
function makeRemoteRoot(openLock: boolean): string {
  const root = mkdtempSync(join(tmpdir(), "orca-remote-proc-"));
  roots.push(root);
  for (const [pid, ppid, comm] of [[WRAPPER_PID, 1, "agy-swap"], [AGY_PID, WRAPPER_PID, "agy"]] as const) {
    const dir = join(root, "proc", String(pid));
    mkdirSync(join(dir, "fd"), { recursive: true });
    writeFileSync(join(dir, "stat"), `${String(pid)} (${comm}) S ${String(ppid)} ${"0 ".repeat(17)}4242 0 0\n`, "utf8");
    writeFileSync(join(dir, "cmdline"), `${comm}\0`, "utf8");
    symlinkSync("/dev/null", join(dir, "fd", "0"));
  }
  const logs = join(root, "agy-data", "brain", SESSION, ".system_generated", "logs");
  mkdirSync(logs, { recursive: true });
  writeFileSync(join(logs, "transcript.jsonl"), "{}\n", "utf8");
  if (openLock) symlinkSync(join(root, "agy-data", "presence", `${SESSION}.lock`), join(root, "proc", String(AGY_PID), "fd", "9"));
  return root;
}

/** 主目录指到这份测试自己的临时目录：不给的话，python 会从系统账号查到真的主目录。 */
function runPython(homeDir: string, argv: readonly string[]): Promise<HerdrExecResult> {
  return new Promise((resolve, reject) => {
    execFile("python3", [...argv], { env: { PATH: "/usr/bin:/bin", HOME: homeDir } }, (err, stdout, stderr) => {
      if (err !== null) { reject(new Error(`remote locate script failed: ${stderr}`)); return; }
      resolve(fakeHcExecResult({ stdout }));
    });
  });
}

function locateAgy(root: string, unreadablePids: readonly number[]): Promise<SessionLocateResult> {
  const unused = (): never => { throw new Error("herdr-core call not used by the remote /proc tests"); };
  const herdrClient: HerdrClientPort = {
    start: unused, listTerminals: unused, listMachines: unused, isConnected: () => true, close: () => Promise.resolve(),
    execOnMachine: ({ argv: [, flag, script, ...args] }) => runPython(root, [flag ?? "", `${fakeProcPrelude(root, unreadablePids)}${script ?? ""}`, ...args]),
  };
  return locateRemoteSession({
    herdrClient, remoteQueue: new PerMachineSerialQueue(), timeoutSeconds: 5,
    target: {
      provider: "agy", machineCode: MachineCodeSchema.parse("m2"), hcMachineName: "box-b", machineConnected: true,
      rootPid: WRAPPER_PID, foregroundPid: AGY_PID, cwd: "/workspace/demo",
    },
  });
}

it("[远端] agy 进程的 /proc/<进程号>/fd 读不了：没查到 remote_lsof_failed，不说成没说过话", async () => {
  expect(await locateAgy(makeRemoteRoot(true), [WRAPPER_PID, AGY_PID])).toMatchObject({ kind: "temporarily_unavailable", scope: "remote", reason: "remote_lsof_failed" });
});

it("[远端] 只有 agy 那个进程读不了、外层进程读得了：同样是没查到 remote_lsof_failed", async () => {
  expect(await locateAgy(makeRemoteRoot(true), [AGY_PID])).toMatchObject({ kind: "temporarily_unavailable", reason: "remote_lsof_failed" });
});

it("[照旧][远端] 外层进程读不了、agy 那个读得了：照样找到会话", async () => {
  expect(await locateAgy(makeRemoteRoot(true), [WRAPPER_PID])).toMatchObject({ kind: "located", session: { sessionId: SESSION, fileExists: true } });
});

it("[照旧][远端] 都读得了、确实没开锁文件：不算读不到进程", async () => {
  expect(await locateAgy(makeRemoteRoot(false), [])).toMatchObject({ kind: "empty" });
});
