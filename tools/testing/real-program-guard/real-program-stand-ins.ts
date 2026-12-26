import { createHash, randomUUID } from "node:crypto";
import {
  chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, symlinkSync, writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { DEFAULT_TAILSCALE_BIN } from "@orca-board/host-runtime";

const REAL_PROGRAM_ERROR_CODE = "ERR_ORCA_REAL_PROGRAM_BLOCKED";
const TOUCHED_FILE = "touched";
const MESSAGE_FILE = "message.txt";
const SCRIPT_MODE = 0o755;
const QUIET_SCRIPT = "#!/nonexistent/orca-test-tailscale-not-installed\n";
const NOT_FOUND_SCRIPT = "#!/bin/sh\necho 'tailscale: not found (test stand-in)' >&2\nexit 127\n";
const PERSISTENT_VERSION = createHash("sha256").update(QUIET_SCRIPT).update(NOT_FOUND_SCRIPT).digest("hex").slice(0, 12);

export interface StandIns {
  readonly quietDir: string;
  readonly quietBin: string;
  readonly notFoundDir: string;
  readonly recorderDir: string;
  readonly recorderBin: string;
  readonly recorderCalls: string;
  readonly missingAppBin: string;
  readonly touchScript: string;
  readonly touchesDir: string;
  readonly violationsDir: string;
}

function standInsAt(root: string, persistentRoot: string): StandIns {
  const quietDir = join(persistentRoot, "quiet");
  const recorderDir = join(root, "recorder");
  return {
    quietDir,
    quietBin: join(quietDir, DEFAULT_TAILSCALE_BIN),
    notFoundDir: join(persistentRoot, "not-found"),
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
  chmodSync(file, SCRIPT_MODE);
}

function isIntact(file: string, content: string): boolean {
  const stat = lstatSync(file, { throwIfNoEntry: false });
  return stat?.isFile() === true && (stat.mode & 0o777) === SCRIPT_MODE && readFileSync(file, "utf8") === content;
}

function ensurePersistentScript(dir: string, content: string): void {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const file = join(dir, DEFAULT_TAILSCALE_BIN);
  if (isIntact(file, content)) return;
  const draft = join(dir, `.draft-${randomUUID()}`);
  writeFileSync(draft, content, "utf8");
  chmodSync(draft, SCRIPT_MODE);
  renameSync(draft, file);
}

function shellQuote(raw: string): string {
  return `'${raw.replaceAll("'", `'\\''`)}'`;
}

export function createStandIns(runDir: string, persistentDir: string): StandIns {
  const at = standInsAt(mkdtempSync(join(runDir, "real-programs-")), join(persistentDir, `tailscale-${PERSISTENT_VERSION}`));
  ensurePersistentScript(at.quietDir, QUIET_SCRIPT);
  ensurePersistentScript(at.notFoundDir, NOT_FOUND_SCRIPT);
  for (const dir of [at.recorderDir, at.touchesDir, at.violationsDir]) {
    mkdirSync(dir, { mode: 0o700 });
  }
  writeScript(at.recorderBin, [
    "#!/bin/sh",
    `printf 'ORCA_HOME=%s cwd=%s args=%s\\n' "$ORCA_HOME" "$PWD" "$*" >> ${shellQuote(at.recorderCalls)}`,
    "exit 1",
  ]);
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
