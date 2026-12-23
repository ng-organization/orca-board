// 假远端设备执行一条 machine.exec：argv 直接执行、不经 shell（`~` 不展开）；唯一的例外是拼装分片用的
//   sh -c 'umask NNN && cat -- "$@" > "$0"' <目标文件> <分片>…
// 别的脚本一律退出码 2，stderr 写明「unsupported」，免得实现误以为成功；实现要换写法时在这里补。
// 重定向照真 shell：先按 umask 建出（或清空）目标文件，再跑 cat；目标打不开时 cat 不跑、退出码 1。
import { posix } from "node:path";
import {
  FsError, runRemoteArgv, type CmdContext, type CmdResult, type FakeRemoteFs,
} from "./work-group-quote-remote-fs-test-fixture.ts";

const ASSEMBLE_SCRIPT = /^umask (0?[0-7]{3}) && cat -- "\$@" > "\$0"$/u;

const shellFailure = (code: number, message: string): CmdResult => ({ code, stdout: Buffer.alloc(0), stderr: `sh: ${message}\n` });

function assembleFiles(fs: FakeRemoteFs, argv: readonly string[], ctx: CmdContext): CmdResult {
  const [, , script = "", target = "", ...parts] = argv;
  const umask = ASSEMBLE_SCRIPT.exec(script)?.[1];
  if (umask === undefined || target === "") return shellFailure(2, `unsupported script: ${script}`);
  const path = fs.resolve(target, ctx.cwd);
  const mode = 0o666 & ~Number.parseInt(umask, 8);
  try {
    fs.write(path, Buffer.alloc(0), mode, false);
  } catch (err: unknown) {
    if (err instanceof FsError) return shellFailure(1, err.message);
    throw err;
  }
  const result = runRemoteArgv(fs, ["cat", "--", ...parts], ctx);
  fs.write(path, result.stdout, mode, true);
  return { ...result, stdout: Buffer.alloc(0) };
}

export function runRemoteCommand(fs: FakeRemoteFs, argv: readonly string[], ctx: CmdContext): CmdResult {
  return posix.basename(argv[0] ?? "") === "sh" && argv[1] === "-c" ? assembleFiles(fs, argv, ctx) : runRemoteArgv(fs, argv, ctx);
}
