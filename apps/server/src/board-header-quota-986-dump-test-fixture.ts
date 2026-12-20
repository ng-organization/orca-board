// #986 验收测试夹具（#972 对话额度 4/4）：读包装脚本真写下的转存（<stateDir>/claude-session-quota/<sessionId>.json）与
// by-pid 索引（.../by-pid/<pid>.json），改写 by-pid 用来埋错；以及状态栏输出的逐字节对照视图与额度造数。
// 改写一律走「同目录临时文件 + rename」，后台不会读到半截文件。
import { createHash } from "node:crypto";
import { existsSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join, relative } from "node:path";
import { parseJson } from "@orca-board/contract";
import { CLAUDE_SESSION_QUOTA_BY_PID_DIR_NAME, CLAUDE_SESSION_QUOTA_DIR_NAME } from "@orca-board/host-runtime";
import { z } from "zod";
import type { RateLimits986, StatusRun986 } from "./board-header-quota-986-claude-test-fixture.ts";

const JsonObjectSchema = z.record(z.string(), z.unknown());
export type JsonObject986 = z.infer<typeof JsonObjectSchema>;

const quotaDirOf = (stateDir: string): string => join(stateDir, CLAUDE_SESSION_QUOTA_DIR_NAME);
export const recordFileOf = (stateDir: string, sessionId: string): string => join(quotaDirOf(stateDir), `${sessionId}.json`);
export const pidIndexFileOf = (stateDir: string, pid: number): string => join(quotaDirOf(stateDir), CLAUDE_SESSION_QUOTA_BY_PID_DIR_NAME, `${String(pid)}.json`);

export function readJsonObject(file: string): JsonObject986 {
  return parseJson(readFileSync(file, "utf8"), JsonObjectSchema);
}

/** 文件不在就是 null。 */
export function readJsonOrNull(file: string): JsonObject986 | null {
  return existsSync(file) ? readJsonObject(file) : null;
}

export function mtimeOf(file: string): number {
  return statSync(file).mtimeMs;
}

function writeAtomically(file: string, body: unknown): void {
  const tmp = join(file, "..", `.${String(process.pid)}.986.tmp`);
  writeFileSync(tmp, `${JSON.stringify(body)}\n`, { encoding: "utf8", mode: 0o600 });
  renameSync(tmp, file);
}

/** 埋错：把某进程号的 by-pid 索引原样挪到另一个进程号下（pid 字段也一并改成新进程号，整份仍合法）。 */
export function movePidIndex(stateDir: string, fromPid: number, toPid: number): void {
  const index = readJsonObject(pidIndexFileOf(stateDir, fromPid));
  writeAtomically(pidIndexFileOf(stateDir, toPid), { ...index, pid: toPid, updatedAt: new Date().toISOString() });
  rmSync(pidIndexFileOf(stateDir, fromPid));
}

/** 埋错：把某进程号的 by-pid 索引改成指向别的 sessionId（updatedAt 刷成现在，整份仍合法）。 */
export function repointPidIndex(stateDir: string, pid: number, sessionId: string): void {
  const index = readJsonObject(pidIndexFileOf(stateDir, pid));
  writeAtomically(pidIndexFileOf(stateDir, pid), { ...index, sessionId, updatedAt: new Date().toISOString() });
}

/** 转存目录下全部文件（相对路径 → 原文）。 */
export function readQuotaTree(stateDir: string): ReadonlyMap<string, string> {
  const root = quotaDirOf(stateDir);
  const out = new Map<string, string>();
  const walk = (dir: string): void => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const full = join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else out.set(relative(root, full), readFileSync(full, "utf8"));
    }
  };
  if (existsSync(root)) walk(root);
  return out;
}

/** 逐字节对照用：退出码、信号、stdout 长度 + SHA-256 + 原字节（latin1 保住每个字节）、stderr 原字节。 */
export function byteView(run: StatusRun986): JsonObject986 {
  return {
    code: run.code, signal: run.signal, stdoutBytes: run.stdout.length,
    stdoutSha256: createHash("sha256").update(run.stdout).digest("hex"),
    stdout: run.stdout.toString("latin1"), stderr: run.stderr.toString("latin1"),
  };
}

const HOUR_SEC = 3_600;
const DAY_SEC = 24 * HOUR_SEC;

/** 两个窗口的已用百分比；重置时间按现在往后推（5 小时窗口 2 小时 17 分后、7 天窗口 3 天后，取整秒）。 */
export function ratesOf(fivePct: number, sevenPct: number): RateLimits986 {
  const nowSec = Math.floor(Date.now() / 1_000);
  return { fivePct, fiveResetSec: nowSec + 2 * HOUR_SEC + 17 * 60, sevenPct, sevenResetSec: nowSec + 3 * DAY_SEC };
}

/** 照 ADR 0029 第 2.1 节应落盘的额度记录（receivedAt 由调用方比对）。 */
export function expectedRecord(sessionId: string, rates: RateLimits986, receivedAt: string): JsonObject986 {
  const resetIso = (sec: number): string => new Date(sec * 1_000).toISOString();
  return {
    schemaVersion: 1, sessionId, receivedAt,
    fiveHour: { status: "measured", usedPct: rates.fivePct, resetsAt: resetIso(rates.fiveResetSec) },
    sevenDay: { status: "measured", usedPct: rates.sevenPct, resetsAt: resetIso(rates.sevenResetSec) },
  };
}
