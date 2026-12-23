import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseJson } from "@orca-board/contract";
import { afterEach, expect, it } from "vitest";
import { z } from "zod";
import { createFileLogger, type ServerLogger } from "./logger.ts";

const EMAIL = "alice.zhang+ci@mail.example.com";
const EMAIL_LOCAL_PART = "alice.zhang";
const GIT_ADDRESS = "git@github.com:acme/widget.git";
const FILE_BYTES = 1024 * 1024;

const createdDirs: string[] = [];

afterEach(() => {
  for (const dir of createdDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

/** 真落盘再读回来：把日志目录里的每一份文件拼在一起。 */
function writeThenReadLogFiles(write: (logger: ServerLogger) => void): string {
  const logDir = mkdtempSync(join(tmpdir(), "orca-log-email-"));
  createdDirs.push(logDir);
  const logger = createFileLogger({
    logDir,
    maxDiagnosticFileBytes: FILE_BYTES,
    maxDiagnosticFiles: 2,
    maxOperationFileBytes: FILE_BYTES,
    maxOperationFiles: 2,
    maxUsageFileBytes: FILE_BYTES,
    maxUsageFiles: 2,
    ringBufferSize: 10,
    sanitizerContext: { homeDir: "/home/alice", hostName: "secret-workstation" },
  });
  write(logger);
  expect(logger.getDroppedCount()).toBe(0);
  return readdirSync(logDir)
    .map((name) => readFileSync(join(logDir, name), "utf8"))
    .join("");
}

type Fields = Readonly<Record<string, unknown>>;

const LOG_METHODS: readonly {
  readonly method: string;
  readonly write: (logger: ServerLogger, event: string, fields: Fields) => void;
}[] = [
  { method: "operation", write: (logger, event, fields) => { logger.operation(event, fields); } },
  { method: "info", write: (logger, event, fields) => { logger.info(event, fields); } },
  { method: "warn", write: (logger, event, fields) => { logger.warn(event, fields); } },
  { method: "error", write: (logger, event, fields) => { logger.error(event, fields); } },
  {
    method: "debug（先攒在内存里，出错时一起落盘）",
    write: (logger, event, fields) => {
      logger.debug(event, fields);
      logger.error("flush_ring");
    },
  },
];

function errorWithStack(message: string, stackTail: string, cause?: Error): Error {
  const err = cause === undefined ? new Error(message) : new Error(message, { cause });
  err.stack = `Error: 外层栈\n    at run (${stackTail})`;
  return err;
}

const ERROR_SPOTS: readonly { readonly spot: string; readonly build: (text: string) => Error }[] = [
  { spot: "message", build: (text) => errorWithStack(text, "worker.ts:1:1") },
  { spot: "stack", build: (text) => errorWithStack("起不来", text) },
  {
    spot: "cause 的 message",
    build: (text) => errorWithStack("起不来", "worker.ts:1:1", errorWithStack(text, "inner.ts:2:2")),
  },
  {
    spot: "cause 的 stack",
    build: (text) => errorWithStack("起不来", "worker.ts:1:1", errorWithStack("内层", text)),
  },
  {
    spot: "cause 的 cause",
    build: (text) =>
      errorWithStack("起不来", "worker.ts:1:1", errorWithStack("内层", "inner.ts:2:2", errorWithStack(text, text))),
  },
];

it.each(LOG_METHODS)("标准 1：$method 的日志字段里写进邮箱，落盘后找不到", ({ write }) => {
  const content = writeThenReadLogFiles((logger) => {
    write(logger, "account_checked", {
      detail: `开头 ${EMAIL} 结尾`,
      nested: { list: [`第一项 <${EMAIL}>`, { owner: EMAIL }] },
    });
  });
  expect(content).not.toContain(EMAIL_LOCAL_PART);
  expect(content).not.toContain("mail.example.com");
  expect(content).toContain("account_checked");
  expect(content).toMatch(/开头 .+ 结尾/u);
  expect(content).toContain("第一项 <");
});

it.each(LOG_METHODS)("标准 1：$method 的事件名里写进邮箱，落盘后找不到", ({ write }) => {
  const content = writeThenReadLogFiles((logger) => {
    write(logger, `login_failed ${EMAIL} retry_later`, { attempt: 7 });
  });
  expect(content).not.toContain(EMAIL_LOCAL_PART);
  expect(content).not.toContain("mail.example.com");
  expect(content).toMatch(/login_failed .+ retry_later/u);
});

it("标准 1：用量日志的指标名里写进邮箱，落盘后找不到", () => {
  const content = writeThenReadLogFiles((logger) => {
    logger.usage(`api_calls ${EMAIL} total`, { total: 3 });
  });
  expect(content).not.toContain(EMAIL_LOCAL_PART);
  expect(content).toMatch(/api_calls .+ total/u);
});

it.each(ERROR_SPOTS)("标准 1：异常的 $spot 里写进邮箱，落盘后找不到", ({ build }) => {
  const content = writeThenReadLogFiles((logger) => {
    logger.error("request_failed", { error: build(`前文 ${EMAIL} 后文`) });
  });
  expect(content).not.toContain(EMAIL_LOCAL_PART);
  expect(content).not.toContain("mail.example.com");
  expect(content).toMatch(/前文 .+ 后文/u);
});

it("标准 1：邮箱正好压在长文字的截断处，也不留半截", () => {
  const content = writeThenReadLogFiles((logger) => {
    logger.error("long_output", { detail: `${"x".repeat(465)} ${EMAIL} ${"y".repeat(1500)}` });
  });
  expect(content).toContain("long_output");
  expect(content).not.toContain(EMAIL_LOCAL_PART);
});

it("标准 1：git@ 地址在字段、事件名里原样留着", () => {
  const content = writeThenReadLogFiles((logger) => {
    logger.warn(`clone_failed ${GIT_ADDRESS} exit_128`, { remote: GIT_ADDRESS });
  });
  expect(content).toContain(`clone_failed ${GIT_ADDRESS} exit_128`);
  expect(content).toContain(`"remote":"${GIT_ADDRESS}"`);
});

it.each(ERROR_SPOTS)("标准 1：git@ 地址在异常的 $spot 里原样留着", ({ build }) => {
  const content = writeThenReadLogFiles((logger) => {
    logger.error("clone_failed", { error: build(`前文 ${GIT_ADDRESS} 后文`) });
  });
  expect(content).toContain(`前文 ${GIT_ADDRESS} 后文`);
});

it("标准 1：同一句里又有邮箱又有 git@ 地址，只洗掉邮箱", () => {
  const content = writeThenReadLogFiles((logger) => {
    logger.error("push_rejected", { detail: `${EMAIL} 推不上 ${GIT_ADDRESS}，找 ${EMAIL}` });
  });
  expect(content).not.toContain(EMAIL_LOCAL_PART);
  expect(content).toContain(`推不上 ${GIT_ADDRESS}，找 `);
});

const LogLineSchema = z.object({ fields: z.record(z.string(), z.unknown()) });

/** 只写一条，读回来解析出它的字段。 */
function writeThenReadFields(fields: Fields): Readonly<Record<string, unknown>> {
  const content = writeThenReadLogFiles((logger) => { logger.error("one_line", fields); });
  return parseJson(content, LogLineSchema).fields;
}

function valuesOf(value: unknown): unknown[] {
  if (typeof value !== "object" || value === null) throw new Error("这里应当是对象");
  return Object.values(value);
}

const SECRET_FIELD_NAMES = [
  { kind: "邮箱", name: `${EMAIL} 的额度`, secret: EMAIL_LOCAL_PART },
  { kind: "本机家目录", name: "/home/alice/repo", secret: "/home/alice" },
  { kind: "别的设备的家目录", name: "/Users/bob/work", secret: "bob" },
  { kind: "令牌", name: "orca_super_secret_token_999999", secret: "secret_token" },
] as const;

it.each(SECRET_FIELD_NAMES)("标准 1：日志的字段名里写进「$kind」，落盘后找不到，值照旧在", ({ name, secret }) => {
  const fields = writeThenReadFields({ [name]: "外层的值", nested: { [name]: "里层的值" } });
  expect(JSON.stringify(fields)).not.toContain(secret);
  expect(Object.values(fields)).toContain("外层的值");
  expect(valuesOf(fields["nested"])).toEqual(["里层的值"]);
});

it("标准 1：用量日志的计数名里写进邮箱，落盘后找不到，数字照旧在", () => {
  const content = writeThenReadLogFiles((logger) => {
    logger.usage("api_calls", { [EMAIL]: 41 });
  });
  expect(content).not.toContain(EMAIL_LOCAL_PART);
  expect(Object.values(parseJson(content, LogLineSchema).fields)).toEqual([41]);
});

it("标准 1：日志里两个字段名洗完撞成同一个，两份值都还在", () => {
  const pair = { "a.one@example.com": "甲", "b.two@example.com": "乙" };
  const { nested, ...top } = writeThenReadFields({ ...pair, nested: pair });
  for (const values of [Object.values(top), valuesOf(nested)]) {
    expect(values).toHaveLength(2);
    expect(values).toEqual(expect.arrayContaining(["甲", "乙"]));
  }
  expect(JSON.stringify({ top, nested })).not.toContain("example.com");
});

it("标准 1：日志里平常的字段名一字不改，里面有机器名也不换", () => {
  const fields = { "secret-workstation": 1, "git@github.com:acme/widget.git": 2, nested: { "secret-workstation": 3, exitCode: 4 } };
  expect(writeThenReadFields(fields)).toEqual(fields);
});

it("日志里的令牌换掉以后，Bearer 这个词还在，不多出数字，出现在哪个位置都换成同一个样子", () => {
  const bearer = "Bearer secret_token_1234567890";
  const token = "orca_super_secret_token_999999";
  const { detail } = writeThenReadFields({ detail: `${bearer}|${token}|中间隔着一些字|${token}|${bearer}` });
  expect(detail).not.toContain("secret_token");
  const parts = String(detail).split("|");
  expect(parts).toHaveLength(5);
  expect(parts[0]).toMatch(/^Bearer /u);
  expect(parts[2]).toBe("中间隔着一些字");
  expect(parts[3]).toBe(parts[1]);
  expect(parts[4]).toBe(parts[0]);
});
