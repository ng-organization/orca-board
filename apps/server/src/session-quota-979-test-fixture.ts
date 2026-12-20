// #979 验收测试用的额度转存造数（#972 对话额度 3/4）：照 ADR 0029 第 2.1 节与 @orca-board/contract 的
// SessionSelfReportedQuotaRecord / SessionQuotaPidIndexRecord，手工把「按 sessionId 存的额度」与「by-pid 进程号索引」
// 放进 <stateDir>/claude-session-quota/（目录 0700、文件 0600），不依赖小单 2a（#978）的包装脚本。
// - 合法文件先过契约校验（validateSessionQuotaRecord / validateSessionQuotaPidIndex），造数写错直接抛错，免得测试因造数错而误判；
// - 篡改过的文件（塞进白名单外的字段）原样写，不校验；
// - 一律「同目录临时文件 + rename」原子写，测试中途改写时后台不会读到半截文件。
// 所有时间都按调用方给的 nowMs（后台的钟）往前后推。
import { mkdirSync, renameSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import {
  validateSessionQuotaPidIndex,
  validateSessionQuotaRecord,
  type SessionQuotaPidIndexRecord,
  type SessionSelfReportedQuotaRecord,
  type SessionSelfReportedQuotaWindow,
} from "@orca-board/contract";
import { CLAUDE_SESSION_QUOTA_BY_PID_DIR_NAME, CLAUDE_SESSION_QUOTA_DIR_NAME } from "@orca-board/host-runtime";

const MINUTE_MS = 60_000;

/** 一条窗口：已用百分比与「多少分钟后重置」（负数 = 已经过了重置时间）；或这条窗口没报。 */
type ReportWindow = { readonly usedPct: number; readonly resetInMinutes: number } | "not_reported";

export interface ReportSpec {
  /** 记录是多少分钟前收到的（可带小数）。 */
  readonly ageMinutes: number;
  readonly fiveHour: ReportWindow;
  readonly sevenDay: ReportWindow;
}

type JsonObject = Readonly<Record<string, unknown>>;

function toWindow(spec: ReportWindow, nowMs: number): SessionSelfReportedQuotaWindow {
  if (spec === "not_reported") return { status: "not_reported" };
  return { status: "measured", usedPct: spec.usedPct, resetsAt: new Date(nowMs + spec.resetInMinutes * MINUTE_MS).toISOString() };
}

/** 按契约格式拼一份额度记录（receivedAt = nowMs - ageMinutes）。 */
export function buildReport(sessionId: string, spec: ReportSpec, nowMs: number): SessionSelfReportedQuotaRecord {
  return {
    schemaVersion: 1, sessionId, receivedAt: new Date(nowMs - spec.ageMinutes * MINUTE_MS).toISOString(),
    fiveHour: toWindow(spec.fiveHour, nowMs), sevenDay: toWindow(spec.sevenDay, nowMs),
  };
}

function ensureDir(dir: string): string {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  return dir;
}

function writeAtomically(file: string, body: unknown): void {
  const tmp = join(dirname(file), `.${basename(file)}.${String(process.pid)}.tmp`);
  writeFileSync(tmp, `${JSON.stringify(body, null, 2)}\n`, { encoding: "utf8", mode: 0o600 });
  renameSync(tmp, file);
}

const quotaDir = (stateDir: string): string => ensureDir(join(stateDir, CLAUDE_SESSION_QUOTA_DIR_NAME));
const pidDir = (stateDir: string): string => ensureDir(join(quotaDir(stateDir), CLAUDE_SESSION_QUOTA_BY_PID_DIR_NAME));

/** 放一份合法的额度转存 `<stateDir>/claude-session-quota/<sessionId>.json`。 */
export function placeReport(stateDir: string, record: SessionSelfReportedQuotaRecord): void {
  if (validateSessionQuotaRecord(record) === null) throw new Error(`fixture wrote an invalid session quota record: ${JSON.stringify(record)}`);
  writeAtomically(join(quotaDir(stateDir), `${record.sessionId}.json`), record);
}

/** 放一份篡改过的额度转存：在合法记录上顶层加 top 里的字段、5 小时窗口里加 fiveHour 里的字段。 */
export function placeTamperedReport(
  stateDir: string, record: SessionSelfReportedQuotaRecord, extra: { readonly top?: JsonObject; readonly fiveHour?: JsonObject },
): void {
  const body = { ...record, ...extra.top, fiveHour: { ...record.fiveHour, ...extra.fiveHour } };
  writeAtomically(join(quotaDir(stateDir), `${record.sessionId}.json`), body);
}

/** 放一份 by-pid 索引 `<stateDir>/claude-session-quota/by-pid/<pid>.json`（procStartTicks 为 null，同 macOS）；给了 extra 就是篡改过的。 */
export function placePidIndex(stateDir: string, pid: number, sessionId: string, nowMs: number, extra?: JsonObject): void {
  const index: SessionQuotaPidIndexRecord = { schemaVersion: 1, pid, sessionId, updatedAt: new Date(nowMs).toISOString(), procStartTicks: null };
  if (extra === undefined && validateSessionQuotaPidIndex(index) === null) throw new Error(`fixture wrote an invalid pid index: ${JSON.stringify(index)}`);
  writeAtomically(join(pidDir(stateDir), `${String(pid)}.json`), { ...index, ...extra });
}
