import { homedir, hostname } from "node:os";
import {
  buildLosslessRules,
  scrubLossless,
  stripAnsiAndFormatChars,
  type SanitizerContext,
  type ScrubRule,
} from "./lossless-scrub.ts";

export { stripAnsiAndFormatChars } from "./lossless-scrub.ts";
export type { RemoteMachineSanitizerEntry, SanitizerContext } from "./lossless-scrub.ts";

const MAX_FIELD_STRING_LEN = 1024;
const MAX_OBJECT_DEPTH = 4;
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

/** 洗干净并去掉颜色码。私钥整段换掉，不像出口那样按片段换。 */
function scrubLogText(raw: string, rules: readonly ScrubRule[]): string {
  const visible = stripAnsiAndFormatChars(raw);
  if (
    (visible.includes("-----BEGIN ") && visible.includes(" PRIVATE KEY-----")) ||
    /-{5}BEGIN PGP PRIVATE KEY BLOCK-{5}/u.test(visible)
  ) {
    return "[redacted-private-key]";
  }
  return stripAnsiAndFormatChars(scrubLossless(raw, rules));
}

function sanitizeText(raw: string, rules: readonly ScrubRule[]): string {
  const out = scrubLogText(raw, rules);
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
