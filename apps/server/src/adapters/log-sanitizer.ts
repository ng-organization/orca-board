import { homedir, hostname } from "node:os";
import { redactTailscaleDomains } from "@orca-board/contract";

export interface RemoteMachineSanitizerEntry {
  readonly machineCode: string;
  readonly name: string;
  readonly host: string;
  readonly target: string;
}

export interface SanitizerContext {
  readonly homeDir: string;
  readonly hostName: string;
  readonly extraSecrets?: readonly string[];
  readonly remoteMachines?: readonly RemoteMachineSanitizerEntry[];
}

const MAX_FIELD_STRING_LEN = 1024;
const MAX_OBJECT_DEPTH = 4;
export const ANSI_CSI_PATTERN = new RegExp(`${String.fromCharCode(0x1b)}\\[[0-9;?]*[ -/]*[@-~]`, "gu");
export const FORMAT_CHAR_PATTERN = /\p{Cf}/gu;

/**
 * Keys whose values must never enter logs under ADR 0013 (status descriptions,
 * raw herdr status msg/title, and credentials).
 */
const OMITTED_LOG_KEYS: ReadonlySet<string> = new Set([
  "activity",
  "msg",
  "title",
  "statusmsg",
  "status_msg",
  "statusmessage",
  "statustitle",
  "status_title",
  "authorization",
  "token",
  "bearertoken",
  "bearer_token",
  "code",
  "onetimecode",
  "one_time_code",
  "password",
  "secret",
  "apikey",
  "api_key",
  "cookie",
]);

/** 一条清洗规则。`onlyIf` 不中就整条跳过，省得在长文字上白找。 */
export interface ScrubRule {
  readonly pattern: RegExp;
  readonly onlyIf?: RegExp;
  readonly replace: (match: RegExpExecArray) => string;
}

const REDACTED_EMAIL = "[redacted-email]";

function redactAll(pattern: RegExp): ScrubRule {
  return { pattern, replace: () => "[redacted]" };
}

/** 正则的第一组是要留下的开头，如 `Bearer `、`?token=`。 */
function redactAfterHead(pattern: RegExp, tail = ""): ScrubRule {
  return { pattern, replace: (match) => `${match[1] ?? ""}[redacted]${tail}` };
}

const SECRET_RULES: readonly ScrubRule[] = [
  redactAfterHead(/\b(Bearer\s+)[A-Za-z0-9._~+/-]{8,}/giu),
  redactAll(/\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{20,}\b/gu),
  redactAll(/\bgithub_pat_[A-Za-z0-9_]{20,}\b/gu),
  redactAll(/\bsk-(?:proj-|ant-|live-|test-)?[A-Za-z0-9_-]{16,}\b/gu),
  redactAll(/\borca_[A-Za-z0-9._~+/-]{16,}\b/gu),
  // 从 `://` 找起，协议名用回看确认：从协议名找起的话，一长串字母会越找越慢。
  redactAfterHead(/(?<=[a-z][a-z0-9+.-]*)(:\/\/[^/\s:@]+:)[^/\s@]+@/giu, "@"),
  redactAfterHead(/([?&](?:token|key|sig|signature|secret|password|auth)=)[^&\s]+/giu),
];

const TAILSCALE_RULE: ScrubRule = {
  // 先切出一串串域名样的字，只把到最后一个 `.ts.net` 为止的那截交给公用函数：
  // 整段长文字直接交过去，它的正则会从每个字重新找起。
  pattern: /[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*\.?/gu,
  onlyIf: /\.ts\.net/iu,
  replace: ([run]) => {
    const suffixAt = run.toLowerCase().lastIndexOf(".ts.net");
    if (suffixAt < 0) return run;
    const domainEnd = suffixAt + ".ts.net.".length;
    return redactTailscaleDomains(run.slice(0, domainEnd)) + run.slice(domainEnd);
  },
};

/** `4.1.2`、`v4.1`、`4.1.2-beta.1`、`4.1.2.patch` 这类：@ 后面是版本号，不是域名。 */
const VERSION_PATTERN = /^v?\d+\.\d+(?:\.\d+|$)/u;

/**
 * 邮箱的字符范围跟 contract 的 `replaceEmailLikeSubstrings` 一致；那个函数不能放过
 * `git@主机` 和带版本号的包名，所以这里另写。每串字不管是不是邮箱都一口吞掉，
 * 不会从中间重新找起，长文字上用时跟长度成正比。
 */
function buildEmailRule(keptAddresses: readonly string[]): ScrubRule {
  return {
    pattern: /[A-Za-z0-9._%+-]+(?:@([A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)+))?/gu,
    onlyIf: /@/u,
    replace: ([run, domain]) => {
      if (domain === undefined) return run;
      const address = run.replace(/^[._%+-]+/u, "");
      if (address.startsWith("@") || address.startsWith("git@")) return run;
      if (VERSION_PATTERN.test(domain)) return run;
      const lower = address.toLowerCase();
      if (keptAddresses.some((kept) => kept.includes(lower))) return run;
      return run.slice(0, run.length - address.length) + REDACTED_EMAIL;
    },
  };
}

const GENERIC_HOME_RULES: readonly ScrubRule[] = [
  { pattern: /file:\/\/\/(?:home|Users)\/[^/\s"'`]+/gu, replace: () => "file://~" },
  { pattern: /(?<![A-Za-z0-9._-])\/(?:home|Users)\/[^/\s"'`]+/gu, replace: () => "~" },
  { pattern: /[A-Za-z]:\\Users\\[^\\\s"'`]+/giu, replace: () => "~" },
];

function escapeRegExp(literal: string): string {
  return literal.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
}

function literalRule(target: string, replacement: string): ScrubRule {
  return { pattern: new RegExp(escapeRegExp(target), "gu"), replace: () => replacement };
}

function buildHomeRules(homeDir: string): ScrubRule[] {
  const normalized = homeDir.replace(/[\\/]+$/u, "");
  if (normalized.length <= 1) return [...GENERIC_HOME_RULES];
  const rules = [literalRule(`file://${normalized}`, "file://~"), literalRule(normalized, "~")];
  const backslashVariant = normalized.replaceAll("/", "\\");
  if (backslashVariant !== normalized) rules.push(literalRule(backslashVariant, "~"));
  return [...rules, ...GENERIC_HOME_RULES];
}

function buildTokenWordRules(rawToken: string, replacement: string, minLength = 4): ScrubRule[] {
  const trimmed = rawToken.trim();
  if (trimmed.length < minLength) return [];
  const lower = trimmed.toLowerCase();
  if (lower === "localhost" || lower === "127.0.0.1") return [];
  const pattern = new RegExp(
    `(?<![A-Za-z0-9_-])${escapeRegExp(trimmed)}(?![A-Za-z0-9_-])`,
    "giu",
  );
  return [{ pattern, replace: () => replacement }];
}

function extractHostFromTarget(target: string): string | null {
  const stripped = target.trim().replace(/^[a-z][a-z0-9+.-]*:\/\//iu, "");
  const atIdx = stripped.lastIndexOf("@");
  if (atIdx < 0) return null;
  const hostPart = stripped.slice(atIdx + 1).split("/")[0] ?? "";
  const withoutPort = hostPart.startsWith("[")
    ? hostPart
    : (hostPart.split(":")[0] ?? "");
  const trimmed = withoutPort.trim();
  return trimmed.length > 0 ? trimmed : null;
}

function buildShortAddressRules(rawName: string, replacement: string): ScrubRule[] {
  const trimmed = rawName.trim();
  if (trimmed.length === 0 || trimmed.length >= 3) return [];
  const pattern = new RegExp(
    `(?<![A-Za-z0-9_./-])${escapeRegExp(trimmed)}(?=/t[0-9A-Za-z._:-]+)`,
    "gu",
  );
  return [{ pattern, replace: () => replacement }];
}

function buildLocalHostRules(hostName: string): ScrubRule[] {
  const trimmed = hostName.trim();
  const rules = buildTokenWordRules(hostName, "m1");
  if (!trimmed.toLowerCase().endsWith(".local")) return rules;
  return [...rules, ...buildTokenWordRules(trimmed.slice(0, -".local".length), "m1")];
}

function buildMachineNameRules(context: SanitizerContext): ScrubRule[] {
  const remotes = context.remoteMachines ?? [];
  const pairs = remotes.flatMap((entry) =>
    [entry.target, entry.host, entry.name, extractHostFromTarget(entry.target) ?? ""]
      .map((candidate) => ({ literal: candidate.trim(), code: entry.machineCode })),
  );
  pairs.sort((a, b) => b.literal.length - a.literal.length);
  return [
    ...buildLocalHostRules(context.hostName),
    ...remotes.flatMap((entry) => buildShortAddressRules(entry.name, entry.machineCode)),
    ...pairs.flatMap((pair) => buildTokenWordRules(pair.literal, pair.code, 3)),
  ];
}

/**
 * 日志和 AI 出口共用的无损清洗规则：只换敏感片段，不截断、不丢字。
 * `keepMachineNames` 给字段名和编号字段用，机器名不换，其余照洗。
 */
export function buildLosslessRules(
  context: SanitizerContext,
  options?: { readonly keepMachineNames?: boolean },
): readonly ScrubRule[] {
  const keepMachineNames = options?.keepMachineNames === true;
  // 登记过的 ssh 地址长得像邮箱，留给后面的机器名规则换成机器代号。
  const sshTargets = keepMachineNames
    ? []
    : (context.remoteMachines ?? []).map((entry) => entry.target.toLowerCase());
  return [
    ...SECRET_RULES,
    ...(context.extraSecrets ?? [])
      .filter((secret) => secret.length >= 8)
      .map((secret) => literalRule(secret, "[redacted]")),
    buildEmailRule(sshTargets),
    TAILSCALE_RULE,
    ...buildHomeRules(context.homeDir),
    ...(keepMachineNames ? [] : buildMachineNameRules(context)),
  ];
}

/** 依次套用规则，只换命中的片段。 */
function applyRules(raw: string, rules: readonly ScrubRule[]): string {
  let text = raw;
  for (const { pattern, onlyIf, replace } of rules) {
    if (onlyIf?.test(text) === false) continue;
    let out = "";
    let cursor = 0;
    for (const match of text.matchAll(pattern)) {
      out += text.slice(cursor, match.index) + replace(match);
      cursor = match.index + match[0].length;
    }
    text = out + text.slice(cursor);
  }
  return text;
}

/**
 * 逐个字段换名和换值。两个名字洗完撞上时，后来的加序号，两份值都留着；
 * 没被洗过的名字优先保住原样。
 */
export function mapFields(
  source: object,
  washName: (name: string) => string,
  washField: (name: string, value: unknown) => unknown,
): Record<string, unknown> {
  const entries: [string, unknown][] = Object.entries(source);
  const fields = entries.map(([name, value]) => ({ name, washed: washName(name), value }));
  const taken = new Set(fields.filter(({ name, washed }) => name === washed).map(({ name }) => name));
  const lastIndexOf = new Map<string, number>();
  const pickName = (washed: string): string => {
    let index = lastIndexOf.get(washed) ?? 1;
    let candidate = index === 1 ? washed : `${washed} (${String(index)})`;
    while (taken.has(candidate)) {
      index += 1;
      candidate = `${washed} (${String(index)})`;
    }
    lastIndexOf.set(washed, index);
    taken.add(candidate);
    return candidate;
  };
  return Object.fromEntries(
    fields.map(({ name, washed, value }) => [
      name === washed ? name : pickName(washed),
      washField(name, value),
    ]),
  );
}

export function stripAnsiAndFormatChars(raw: string): string {
  return raw.replace(ANSI_CSI_PATTERN, "").replace(FORMAT_CHAR_PATTERN, "");
}

/** 一次写日志用到的规则，按上下文建好，整条记录共用。 */
interface LogRules {
  readonly text: readonly ScrubRule[];
  readonly name: readonly ScrubRule[];
}

function buildLogRules(context: SanitizerContext): LogRules {
  return {
    text: buildLosslessRules(context),
    name: buildLosslessRules(context, { keepMachineNames: true }),
  };
}

function scrubLogText(text: string, rules: readonly ScrubRule[]): string {
  if (text.includes("-----BEGIN ") && text.includes(" PRIVATE KEY-----")) {
    return "[redacted-private-key]";
  }
  return applyRules(text, rules);
}

function sanitizeText(raw: string, rules: readonly ScrubRule[]): string {
  const out = scrubLogText(stripAnsiAndFormatChars(raw), rules);
  if (out.length > MAX_FIELD_STRING_LEN) {
    return `${out.slice(0, 480)} ...[truncated]... ${out.slice(-480)}`;
  }
  return out;
}

export function sanitizeLogString(raw: string, context: SanitizerContext): string {
  return sanitizeText(raw, buildLosslessRules(context));
}

function sanitizeErrorObject(err: Error, rules: LogRules, depth: number): Record<string, unknown> {
  const out: Record<string, unknown> = {
    name: sanitizeText(err.name, rules.text),
    message: sanitizeText(err.message, rules.text),
  };
  if ("code" in err && (typeof err.code === "string" || typeof err.code === "number")) {
    out["code"] =
      typeof err.code === "string" ? sanitizeText(err.code, rules.text) : err.code;
  }
  if (err.stack !== undefined) {
    out["stack"] = sanitizeText(err.stack, rules.text);
  }
  if (depth < 2 && err.cause instanceof Error) {
    out["cause"] = sanitizeErrorObject(err.cause, rules, depth + 1);
  }
  return out;
}

function sanitizeRecord(source: object, rules: LogRules, depth: number): Record<string, unknown> {
  return mapFields(
    source,
    (name) => scrubLogText(name, rules.name),
    (name, value) =>
      OMITTED_LOG_KEYS.has(name.toLowerCase()) ? "[omitted]" : sanitizeValue(value, rules, depth),
  );
}

function sanitizeValue(value: unknown, rules: LogRules, depth: number): unknown {
  if (value === null || value === undefined) return value;
  if (typeof value === "string") return sanitizeText(value, rules.text);
  if (typeof value === "number" || typeof value === "boolean") return value;
  if (value instanceof Error) return sanitizeErrorObject(value, rules, depth);
  if (depth >= MAX_OBJECT_DEPTH) return "[max-depth]";
  if (Array.isArray(value)) {
    return value.slice(0, 50).map((item) => sanitizeValue(item, rules, depth + 1));
  }
  if (typeof value === "object") return sanitizeRecord(value, rules, depth + 1);
  return "[unsupported]";
}

export function createDefaultSanitizerContext(
  overrides?: Partial<SanitizerContext>,
): SanitizerContext {
  return {
    homeDir: overrides?.homeDir ?? homedir(),
    hostName: overrides?.hostName ?? hostname(),
    ...(overrides?.extraSecrets !== undefined ? { extraSecrets: overrides.extraSecrets } : {}),
    ...(overrides?.remoteMachines !== undefined ? { remoteMachines: overrides.remoteMachines } : {}),
  };
}

export function sanitizeLogFields(
  fields: Readonly<Record<string, unknown>>,
  context: SanitizerContext,
): Record<string, unknown> {
  return sanitizeRecord(fields, buildLogRules(context), 0);
}
