// 每次运行一个目录：替身、自带核对用的假「真的」、违规记录都在里面。
//
// quiet/      让产品代码判成「没装」的替身：解释器不存在的脚本，执行那一步系统就回 ENOENT，连进程都不起。
// not-found/  紧跟在 quiet 后面。按名字找程序的 shell 和 execvp 碰到 ENOENT 会接着往后找，
//             没有它就会一路找到真的；它能跑起来，照「命令不存在」退 127。
// recorder/   自带核对：运行开始时放的留记录的假程序，当「真的」用，收尾时记录必须是空的。
// touches/    自己拼的 PATH 里带着真的目录时，插在那个目录前面的替身，一条测试一个；被叫到就留下 touched。
// violations/ 测试进程里当场拦下的，一次一个文件，内容就是报错。
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DEFAULT_TAILSCALE_BIN } from "@orca-board/host-runtime";

const REAL_PROGRAM_ERROR_CODE = "ERR_ORCA_REAL_PROGRAM_BLOCKED";
const TOUCHED_FILE = "touched";
const MESSAGE_FILE = "message.txt";

export interface StandIns {
  readonly quietDir: string;
  readonly quietBin: string;
  readonly notFoundDir: string;
  readonly recorderDir: string;
  readonly recorderBin: string;
  readonly recorderCalls: string;
  /** 不存在的路径，给 ORCA_TAILSCALE_APP_BIN 用。 */
  readonly missingAppBin: string;
  readonly touchScript: string;
  readonly touchesDir: string;
  readonly violationsDir: string;
}

function standInsAt(root: string): StandIns {
  const quietDir = join(root, "quiet");
  const recorderDir = join(root, "recorder");
  return {
    quietDir,
    quietBin: join(quietDir, DEFAULT_TAILSCALE_BIN),
    notFoundDir: join(root, "not-found"),
    recorderDir,
    recorderBin: join(recorderDir, DEFAULT_TAILSCALE_BIN),
    recorderCalls: join(recorderDir, "calls.log"),
    missingAppBin: join(root, "no-such-app", DEFAULT_TAILSCALE_BIN),
    touchScript: join(root, "touch.sh"),
    touchesDir: join(root, "touches"),
    violationsDir: join(root, "violations"),
  };
}

function writeScript(file: string, lines: readonly string[]): void {
  writeFileSync(file, `${lines.join("\n")}\n`, "utf8");
  chmodSync(file, 0o755);
}

function shellQuote(raw: string): string {
  return `'${raw.replaceAll("'", `'\\''`)}'`;
}

export function createStandIns(parentDir: string): StandIns {
  const at = standInsAt(mkdtempSync(join(parentDir, "real-programs-")));
  for (const dir of [at.quietDir, at.notFoundDir, at.recorderDir, at.touchesDir, at.violationsDir]) {
    mkdirSync(dir, { mode: 0o700 });
  }
  writeScript(at.quietBin, ["#!/nonexistent/orca-test-tailscale-not-installed"]);
  writeScript(join(at.notFoundDir, DEFAULT_TAILSCALE_BIN), ["#!/bin/sh", "echo 'tailscale: not found (test stand-in)' >&2", "exit 127"]);
  writeScript(at.recorderBin, [
    "#!/bin/sh",
    `printf 'ORCA_HOME=%s cwd=%s args=%s\\n' "$ORCA_HOME" "$PWD" "$*" >> ${shellQuote(at.recorderCalls)}`,
    "exit 1",
  ]);
  // 只用 shell 自带的命令：调用方的 PATH 里可能什么都没有。
  writeScript(at.touchScript, [
    "#!/bin/sh",
    'dir=${0%/*}',
    `: > "$dir/${TOUCHED_FILE}"`,
    `while IFS= read -r line; do printf '%s\\n' "$line" >&2; done < "$dir/${MESSAGE_FILE}"`,
    "exit 127",
  ]);
  return at;
}

let sequence = 0;
function nextName(): string {
  sequence += 1;
  return `${String(process.pid)}-${String(sequence)}`;
}

/** 放一个被叫到就留下记录的替身，回它所在的目录。 */
export function createTouchDir(standIns: StandIns, message: string): string {
  const dir = join(standIns.touchesDir, nextName());
  mkdirSync(dir, { mode: 0o700 });
  writeFileSync(join(dir, MESSAGE_FILE), `${message}\n`, "utf8");
  symlinkSync(standIns.touchScript, join(dir, DEFAULT_TAILSCALE_BIN));
  return dir;
}

export function wasTouched(touchDir: string): boolean {
  return existsSync(join(touchDir, TOUCHED_FILE));
}

export function writeViolation(standIns: StandIns, message: string): void {
  writeFileSync(join(standIns.violationsDir, `${nextName()}.txt`), message, "utf8");
}

export function blockedError(messages: readonly string[]): Error {
  return Object.assign(new Error([...new Set(messages)].join("\n")), { code: REAL_PROGRAM_ERROR_CODE });
}

/** 收尾再核一遍。全部同步读完：隔离那一步的收尾会同时开始删运行目录。 */
export function assertNoRealProgramTouches(standIns: StandIns): void {
  const messages = readdirSync(standIns.violationsDir).sort()
    .map((name) => readFileSync(join(standIns.violationsDir, name), "utf8"));
  for (const name of readdirSync(standIns.touchesDir).sort()) {
    const dir = join(standIns.touchesDir, name);
    if (wasTouched(dir)) messages.push(readFileSync(join(dir, MESSAGE_FILE), "utf8").trim());
  }
  if (existsSync(standIns.recorderCalls)) {
    messages.push(
      `Something in this run executed the recording program that stands for the real tailscale (${standIns.recorderBin}). `
      + "The guard in tools/testing/real-program-guard/ let it through; on a computer with Tailscale the real one would have run. Recorded calls:\n"
      + readFileSync(standIns.recorderCalls, "utf8").trim(),
    );
  }
  if (messages.length > 0) throw blockedError(messages);
}
