import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import {
  chmodSync,
  closeSync,
  fchmodSync,
  mkdirSync,
  openSync,
  readFileSync,
  writeSync,
} from "node:fs";
import { join } from "node:path";
import {
  OwnerQuoteCacheError,
  OwnerQuoteTooRepetitiveError,
  compareCodeUnitOrder,
  getErrorCode,
  type OwnerQuoteLockHolder,
  type OwnerQuoteLockOperation,
  type OwnerQuoteLockProcess,
  type PrePushUpdate,
} from "@orca-board/leak-scan";

export const OWNER_QUOTE_PASS_ENV = "ORCA_BOARD_OWNER_QUOTE_PASS";

const PASS_SECRET_FILENAME = "pass-secret.key";
const PASS_SECRET_BYTES = 32;
const PASS_CODE_LENGTH = 32;
const PASS_CODE_RE = /^[A-Za-z0-9_-]{16,128}$/u;

const LOCK_OPERATION_LABELS: Readonly<Record<OwnerQuoteLockOperation, string>> = {
  update: "同步更新原话库",
  init: "初始化原话库",
  repair: "修复原话库索引",
  reset: "重置损坏原话库",
};

export interface OutboundPassTextPart {
  readonly label: string;
  readonly text: string;
}

export type PassCodeVerification = "missing" | "valid" | "invalid";

function readExistingPassSecret(cacheDir: string): Buffer | null {
  try {
    const buf = readFileSync(join(cacheDir, PASS_SECRET_FILENAME));
    return buf.byteLength >= PASS_SECRET_BYTES ? buf : null;
  } catch (err: unknown) {
    if (getErrorCode(err) === "ENOENT") return null;
    throw err;
  }
}

function ensurePassSecret(cacheDir: string): Buffer {
  const existing = readExistingPassSecret(cacheDir);
  if (existing !== null) return existing;

  const createdDir = mkdirSync(cacheDir, { recursive: true, mode: 0o700 });
  if (createdDir !== undefined) {
    chmodSync(cacheDir, 0o700);
  }
  const secretPath = join(cacheDir, PASS_SECRET_FILENAME);
  const generated = randomBytes(PASS_SECRET_BYTES);
  try {
    const fd = openSync(secretPath, "wx", 0o600);
    try {
      fchmodSync(fd, 0o600);
      writeSync(fd, generated);
    } finally {
      closeSync(fd);
    }
    return generated;
  } catch (err: unknown) {
    if (getErrorCode(err) === "EEXIST") {
      const concurrent = readExistingPassSecret(cacheDir);
      if (concurrent !== null) return concurrent;
    }
    throw err;
  }
}

function computePassCode(secret: Buffer, scope: string): string {
  return createHmac("sha256", secret)
    .update(scope, "utf8")
    .digest("base64url")
    .slice(0, PASS_CODE_LENGTH);
}

/**
 * 为本次 git push 生成确定性的范围绑定字符串（绑定远端与每条引用的新旧 SHA 与目标引用名）。
 */
export function buildGitPushPassScope(params: {
  readonly remoteName: string;
  readonly remoteUrl: string;
  readonly updates: readonly PrePushUpdate[];
}): string {
  const sortedUpdates = [...params.updates]
    .map((u) => [u.localRef, u.localSha, u.remoteRef, u.remoteSha] as const)
    .sort((a, b) => compareCodeUnitOrder(a.join("\0"), b.join("\0")));
  return JSON.stringify([
    "git-push-v1",
    params.remoteName,
    params.remoteUrl,
    sortedUpdates,
  ]);
}

/**
 * 为本次 gh 外发命令生成确定性的范围绑定字符串（绑定目标仓库/主机、本地分支/PR 上下文、命令参数、全部实际外发文本与工作目录）。
 */
export function buildGhOutboundPassScope(params: {
  readonly args: readonly string[];
  readonly parts: readonly OutboundPassTextPart[];
  readonly boundRepo?: string;
  readonly targetRepo?: string;
  readonly ghRepoEnv?: string;
  readonly ghHostEnv?: string;
  readonly localGitTarget?: string;
  readonly cwd: string;
}): string {
  return JSON.stringify([
    "gh-outbound-v2",
    params.boundRepo ?? "",
    params.targetRepo ?? "",
    params.ghRepoEnv?.trim() ?? "",
    params.ghHostEnv?.trim().toLowerCase() ?? "",
    params.localGitTarget ?? "",
    params.cwd,
    [...params.args],
    params.parts.map((p) => [p.label, p.text]),
  ]);
}

/**
 * 校验环境变量 ORCA_BOARD_OWNER_QUOTE_PASS 中提供的放行码是否匹配本次操作。
 */
export function verifyOwnerQuotePass(params: {
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly cacheDir: string;
  readonly scope: string;
}): PassCodeVerification {
  const raw = params.env[OWNER_QUOTE_PASS_ENV]?.trim();
  if (raw === undefined || raw.length === 0) return "missing";
  if (!PASS_CODE_RE.test(raw)) return "invalid";

  const secret = readExistingPassSecret(params.cacheDir);
  if (secret === null) return "invalid";

  const expected = computePassCode(secret, params.scope);
  const actualBuf = Buffer.from(raw, "utf8");
  const expectedBuf = Buffer.from(expected, "utf8");
  if (actualBuf.byteLength !== expectedBuf.byteLength) return "invalid";
  return timingSafeEqual(actualBuf, expectedBuf) ? "valid" : "invalid";
}

/**
 * 为本次被原话规则拦下的操作签发只认本次内容与目标的放行码（不含原话）。
 */
export function issueOwnerQuotePass(params: {
  readonly cacheDir: string;
  readonly scope: string;
}): string {
  const secret = ensurePassSecret(params.cacheDir);
  return computePassCode(secret, params.scope);
}

export type OwnerQuoteGuardOutcome =
  | { readonly kind: "clean" }
  | { readonly kind: "bypassed" }
  | {
      readonly kind: "matched";
      readonly findings: readonly string[];
      readonly passCode: string;
      readonly invalidPassProvided: boolean;
    }
  | { readonly kind: "error"; readonly message: string };

/**
 * 将原话检查结果格式化为输出给用户的拦截信息（命中时附带只认本次内容与目标的放行码）。
 */
export function formatOwnerQuoteGuardFailure(params: {
  readonly summary: string;
  readonly actionVerb: "推" | "发";
  readonly outcome: OwnerQuoteGuardOutcome;
}): string | null {
  const { summary, actionVerb, outcome } = params;
  if (outcome.kind === "clean" || outcome.kind === "bypassed") return null;
  if (outcome.kind === "error") {
    return `已拦下 ${summary}：${outcome.message}`;
  }
  const lines = [
    `已拦下 ${summary}：检出 ${String(outcome.findings.length)} 处疑似交办人原话（不打印原话与对话文件路径），请改写后再${actionVerb}：`,
    ...outcome.findings,
  ];
  if (outcome.invalidPassProvided) {
    lines.push(`提示：环境变量 ${OWNER_QUOTE_PASS_ENV} 中的放行码与本次命令参数、内容或显式目标不匹配，已忽略。`);
  }
  lines.push(
    `如确认属误拦、本次确不含交办人原话，请交办人看过，由交办人保持原命令参数与待发内容不变、带着下面的放行码再${actionVerb}，AI 不要自己带：`,
    `  ${OWNER_QUOTE_PASS_ENV}=${outcome.passCode}`,
  );
  return lines.join("\n");
}

export function sanitizeOwnerQuoteCodeToken(raw: string | undefined): string | null {
  if (raw === undefined) return null;
  const cleaned = raw.replace(/[^A-Za-z0-9_]/gu, "");
  return cleaned.length > 0 ? cleaned.slice(0, 40) : null;
}

function isReportablePid(pid: number): boolean {
  return Number.isSafeInteger(pid) && pid > 0;
}

function describeLockProcess(lockProcess: OwnerQuoteLockProcess): string {
  return `pid=${String(lockProcess.pid)}，操作：${LOCK_OPERATION_LABELS[lockProcess.operation]}`;
}

function formatSqliteLockTimeout(
  detail: string,
  lockHolder: OwnerQuoteLockHolder | null,
  actionVerb: "推" | "发",
): string {
  if (lockHolder?.kind === "toolchain" && isReportablePid(lockHolder.pid)) {
    return `原话库正被本工具链进程占用（${describeLockProcess(lockHolder)}）、等待锁超时（${detail}），不能查就不${actionVerb}，请稍后重试。`;
  }
  const candidates =
    lockHolder?.kind === "unconfirmed"
      ? lockHolder.candidates.filter((candidate) => isReportablePid(candidate.pid))
      : [];
  if (candidates.length > 0) {
    const listed = candidates.map(describeLockProcess).join("；");
    return `原话库正被占用、等待锁超时（${detail}），占用者未确认：可能是刚拿到锁的本工具链进程（${listed}），也可能是未登记的外部或未知进程。不能查就不${actionVerb}，请稍后重试或检查占用原话库的进程。`;
  }
  return `原话库正被未登记的外部或未知进程占用、等待锁超时（${detail}），不能查就不${actionVerb}，请稍后重试或检查占用原话库的进程。`;
}

function formatCacheErrorDetail(
  code: OwnerQuoteCacheError["code"],
  detail: string | null,
  lockHolder: OwnerQuoteLockHolder | null,
  actionVerb: "推" | "发",
): string {
  const suffix = detail !== null ? `${code}:${detail}` : code;
  if (code === "transcript_unreadable") {
    return `对话文件或目录无法读取（${suffix}），不能查就不${actionVerb}；请检查对话目录权限。`;
  }
  if (code === "exclude_list_invalid") {
    return `本机原话排除清单格式有误（${code}），不能查就不${actionVerb}；请检查排除清单每行写法（session <会话号> 或 cwd <工作目录前缀>）。`;
  }
  if (code === "exclude_list_unreadable") {
    return `本机原话排除清单无法读取（${suffix}），不能查就不${actionVerb}；请检查排除清单文件权限。`;
  }
  if (detail === "SQLITE_BUSY" || detail === "SQLITE_LOCKED") {
    return formatSqliteLockTimeout(detail, lockHolder, actionVerb);
  }
  return `原话库不可用（${suffix}），不能查就不${actionVerb}；请检查缓存目录权限或运行预建命令修复。`;
}

/**
 * 将原话库异常格式化为不含对话文件路径、会话号和原话内容的中文错误说明。
 */
export function formatSafeOwnerQuoteError(err: unknown, actionVerb: "推" | "发"): string {
  if (err instanceof OwnerQuoteCacheError) {
    const detail = sanitizeOwnerQuoteCodeToken(err.fsCode ?? undefined);
    return formatCacheErrorDetail(err.code, detail, err.lockHolder, actionVerb);
  }
  if (err instanceof OwnerQuoteTooRepetitiveError) {
    return `${err.where ?? "外发内容"}：内容重复太多查不了，不能查就不${actionVerb}；请拆小再${actionVerb}。`;
  }
  const fsCode = sanitizeOwnerQuoteCodeToken(getErrorCode(err));
  const detail = fsCode !== null ? `io_error:${fsCode}` : "internal_error";
  return `原话检查失败（${detail}），不能查就不${actionVerb}。`;
}
