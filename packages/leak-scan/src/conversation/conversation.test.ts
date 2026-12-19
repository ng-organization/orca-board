import { appendFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { parseJson } from "@orca-board/contract";
import { extractClaudeOwnerMessageFromRecord } from "@orca-board/host-runtime";
import { afterEach, expect, it } from "vitest";
import { z } from "zod";
import {
  OwnerQuoteCacheError,
  buildShingleKey,
  checkTextAgainstOwnerQuoteCache,
  loadOwnerQuoteExcludeList,
  mayContainOwnerMessageLine,
  parseOwnerQuoteExcludeListText,
  resolveDefaultOwnerQuoteExcludeFile,
  tokenizeMixedUnits,
  updateOwnerQuoteCache,
} from "../index.ts";
import { createShingleHashSeed, hashShingleToInt64 } from "../shared/shingle-hash.ts";

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir !== undefined) rmSync(dir, { recursive: true, force: true });
  }
});

function plantV1Cache(cacheDir: string): void {
  mkdirSync(cacheDir, { recursive: true, mode: 0o700 });
  const v1Db = new DatabaseSync(join(cacheDir, "owner-quote.sqlite"));
  try {
    v1Db.exec(`
      CREATE TABLE meta (key TEXT PRIMARY KEY, value BLOB NOT NULL) WITHOUT ROWID;
      INSERT INTO meta (key, value) VALUES ('schema_version', X'31');
      INSERT INTO meta (key, value) VALUES ('hash_key', X'000102030405060708090a0b0c0d0e0f');
      INSERT INTO meta (key, value) VALUES ('posting_count', X'30');
      CREATE TABLE files (file_id INTEGER PRIMARY KEY AUTOINCREMENT, path_hash BLOB NOT NULL UNIQUE, format INTEGER NOT NULL, dev INTEGER NOT NULL, ino INTEGER NOT NULL, size INTEGER NOT NULL, mtime_ns INTEGER NOT NULL, offset INTEGER NOT NULL, head_len INTEGER NOT NULL, head_hash BLOB NOT NULL);
      CREATE TABLE docs (doc_id INTEGER PRIMARY KEY AUTOINCREMENT, file_id INTEGER NOT NULL);
      CREATE TABLE postings (hash INTEGER NOT NULL, pass INTEGER NOT NULL, doc_id INTEGER NOT NULL, pos INTEGER NOT NULL, PRIMARY KEY (hash, pass, doc_id, pos)) WITHOUT ROWID;
    `);
  } finally {
    v1Db.close();
  }
}

it("parses session/cwd rules, ignores comments/blank lines, and rejects invalid lines without leaks", () => {
  const parsed = parseOwnerQuoteExcludeListText("\uFEFF# comment\n\n  session  abc-123  \ncwd /tmp/work space \n");
  expect([...parsed.sessions]).toEqual(["abc-123"]);
  expect(parsed.cwdPrefixes).toEqual(["/tmp/work space"]);

  for (const bad of ["workdir /tmp/a", "session", "cwd   ", "session:abc"]) {
    expect(() => parseOwnerQuoteExcludeListText(bad)).toThrow(OwnerQuoteCacheError);
  }

  const dir = makeTempDir("oq-ex-");
  expect(loadOwnerQuoteExcludeList(join(dir, "missing.txt")).cwdPrefixes).toEqual([]);
  expect(resolveDefaultOwnerQuoteExcludeFile({ HOME: dir, XDG_CONFIG_HOME: "relative" })).toBe(
    join(dir, ".config", "orca-board", "owner-quote-exclude.txt"),
  );
  expect(resolveDefaultOwnerQuoteExcludeFile({ HOME: dir, XDG_CONFIG_HOME: join(dir, "cfg") })).toBe(
    join(dir, "cfg", "orca-board", "owner-quote-exclude.txt"),
  );
});

it("resets v1 cache cleanly on first open, keeps exact-14-day boundary inclusive, and re-indexes un-excluded files", () => {
  const dir = makeTempDir("oq-v1-up-");
  const claudeRoot = join(dir, "claude");
  const cacheDir = join(dir, "cache");
  const excludeFile = join(dir, "exclude.txt");
  const nowMs = Date.parse("2026-12-10T00:00:00.000Z");
  const exact14DaysAgo = new Date(nowMs - 14 * 86_400_000).toISOString();
  const over14DaysAgo = new Date(nowMs - 14 * 86_400_000 - 1).toISOString();
  const quoteExact = "正好十四天前的这条需求说明依然在窗口之内，应该还可以正常命中";
  const quoteOver = "超过十四天零一毫秒的这条需求说明已经超出窗口范围，不应该再被命中";

  const s1 = join(claudeRoot, "projects", "-repo", "sess-1.jsonl");
  mkdirSync(dirname(s1), { recursive: true });
  writeFileSync(
    s1,
    [
      JSON.stringify({ type: "user", isMeta: true, sessionId: "sess-1", cwd: "/repo/a", message: { role: "user", content: "meta" } }),
      JSON.stringify({ type: "user", sessionId: "sess-1", cwd: "/repo/a", timestamp: exact14DaysAgo, message: { role: "user", content: quoteExact } }),
      JSON.stringify({ type: "user", sessionId: "sess-1", cwd: "/repo/a", timestamp: over14DaysAgo, message: { role: "user", content: quoteOver } }),
    ].join("\n") + "\n",
  );

  plantV1Cache(cacheDir);
  expect(checkTextAgainstOwnerQuoteCache({ roots: [claudeRoot], cacheDir, nowMs, text: quoteExact }).matched).toBe(true);
  expect(checkTextAgainstOwnerQuoteCache({ roots: [claudeRoot], cacheDir, nowMs, text: quoteOver }).matched).toBe(false);

  writeFileSync(excludeFile, "session sess-1\n");
  updateOwnerQuoteCache({ roots: [claudeRoot], cacheDir, excludeFile });
  expect(checkTextAgainstOwnerQuoteCache({ roots: [claudeRoot], cacheDir, excludeFile, nowMs, text: quoteExact }).matched).toBe(false);

  writeFileSync(excludeFile, "");
  updateOwnerQuoteCache({ roots: [claudeRoot], cacheDir, excludeFile });
  expect(checkTextAgainstOwnerQuoteCache({ roots: [claudeRoot], cacheDir, excludeFile, nowMs, text: quoteExact }).matched).toBe(true);
});

it("skips a conversation whose first real owner message arrives later with [orca-board:role]", () => {
  const dir = makeTempDir("oq-delayed-role-");
  const claudeRoot = join(dir, "claude");
  const cacheDir = join(dir, "cache");
  const sessionFile = join(claudeRoot, "projects", "-repo", "sess-role.jsonl");
  mkdirSync(dirname(sessionFile), { recursive: true });
  writeFileSync(
    sessionFile,
    `${JSON.stringify({ type: "user", isMeta: true, message: { role: "user", content: "meta only" } })}\n`,
  );
  updateOwnerQuoteCache({ roots: [claudeRoot], cacheDir });

  const roleQuote = "这条是延迟写入的角色任务说明，因为是第一条真实交办人消息且带记号，必须整份跳过";
  appendFileSync(
    sessionFile,
    `${JSON.stringify({ type: "user", message: { role: "user", content: `  [orca-board:role] worker\n${roleQuote}` } })}\n`,
  );
  updateOwnerQuoteCache({ roots: [claudeRoot], cacheDir });
  expect(checkTextAgainstOwnerQuoteCache({ roots: [claudeRoot], cacheDir, text: roleQuote }).matched).toBe(false);
});

it("resets v3 cache automatically so previously indexed <hc> wrapper text stops matching", () => {
  const dir = makeTempDir("oq-v3-reset-");
  const claudeRoot = join(dir, "claude");
  const cacheDir = join(dir, "cache");
  const relayedQuote = "这条是从旧版本原话库里误收进来的协调通道转发内容，升级版本后必须自动清空";
  const typedQuote = "这条是交办人自己打在对话里的需求说明，重建缓存以后应该照常命中";

  const sessionFile = join(claudeRoot, "projects", "-repo", "sess-v3.jsonl");
  mkdirSync(dirname(sessionFile), { recursive: true });
  writeFileSync(
    sessionFile,
    [
      JSON.stringify({ type: "user", message: { role: "user", content: `<hc from="t3 lead">${relayedQuote}</hc>` } }),
      JSON.stringify({ type: "user", message: { role: "user", content: typedQuote } }),
    ].join("\n") + "\n",
  );

  updateOwnerQuoteCache({ roots: [claudeRoot], cacheDir });

  // Simulate an existing schema_version=3 database that still holds postings for the <hc> sentence.
  const db = new DatabaseSync(join(cacheDir, "owner-quote.sqlite"));
  try {
    const keyRow = db.prepare("SELECT value FROM meta WHERE key = 'hash_key'").get();
    const fileRow = db.prepare("SELECT file_id FROM files LIMIT 1").get();
    const keyVal = keyRow?.["value"];
    const fileId = fileRow?.["file_id"];
    if (!(keyVal instanceof Uint8Array) || (typeof fileId !== "number" && typeof fileId !== "bigint")) {
      throw new Error("unexpected test db state");
    }
    const seed = createShingleHashSeed(Buffer.from(keyVal));
    const docId = db.prepare("INSERT INTO docs (file_id, at_ms, has_ts) VALUES (?, ?, 0)").run(fileId, Date.now()).lastInsertRowid;
    const tokens = tokenizeMixedUnits(relayedQuote);
    const insertPosting = db.prepare("INSERT OR IGNORE INTO postings (hash, pass, doc_id, pos) VALUES (?, 0, ?, ?)");
    for (let pos = 0; pos <= tokens.length - 6; pos += 1) {
      insertPosting.run(hashShingleToInt64(buildShingleKey(tokens, pos, 6), seed), docId, pos);
    }
    db.prepare("DELETE FROM meta WHERE key IN ('bloom', 'bloom_sha256')").run();
    db.prepare("UPDATE meta SET value = X'33' WHERE key = 'schema_version'").run();
  } finally {
    db.close();
  }

  expect(checkTextAgainstOwnerQuoteCache({ roots: [claudeRoot], cacheDir, text: relayedQuote }).matched).toBe(false);
  expect(checkTextAgainstOwnerQuoteCache({ roots: [claudeRoot], cacheDir, text: typedQuote }).matched).toBe(true);
});

const QueuedRecordFixtureSchema = z.object({
  type: z.string(),
  operation: z.unknown().optional(),
  content: z.unknown().optional(),
  attachment: z.record(z.string(), z.unknown()).optional(),
});

it("keeps mayContainOwnerMessageLine lossless for every accepted queued record format", () => {
  const dir = makeTempDir("oq-queued-lossless-");
  const claudeRoot = join(dir, "claude");
  const cacheDir = join(dir, "cache");
  const ts = "2026-12-10T09:00:00.000Z";
  const nowMs = Date.parse("2026-12-10T12:00:00.000Z");
  const quotes = [
    "紧凑入队格式里的这条交办要求应当被预过滤放行并命中原话库",
    "冒号两侧带空格写法的入队记录里的这条要求也应当命中原话库",
    "操作字段前后带空白字符的入队记录同样应当被预过滤放行并命中",
    "紧凑排队附件格式里的这条补充说明应当被预过滤放行并命中原话库",
    "冒号两侧带空格写法的排队附件记录里的这条说明也应当命中原话库",
    "附件类型前后带空白字符的排队记录同样应当被预过滤放行并命中",
  ] as const;
  const lines = [
    JSON.stringify({ type: "queue-operation", operation: "enqueue", timestamp: ts, content: quotes[0] }),
    `{"type" : "queue-operation", "operation" : "enqueue", "timestamp" : "${ts}", "content" : ${JSON.stringify(quotes[1])}}`,
    JSON.stringify({ type: "queue-operation", operation: " enqueue ", timestamp: ts, content: quotes[2] }),
    JSON.stringify({ type: "attachment", timestamp: ts, attachment: { type: "queued_command", origin: { kind: "human" }, prompt: quotes[3] } }),
    `{"type" : "attachment", "timestamp" : "${ts}", "attachment" : {"type" : "queued_command", "origin" : {"kind" : "human"}, "prompt" : ${JSON.stringify(quotes[4])}}}`,
    JSON.stringify({ type: "attachment", timestamp: ts, attachment: { type: " queued_command ", origin: { kind: "human" }, prompt: quotes[5] } }),
  ];

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i] ?? "";
    expect(extractClaudeOwnerMessageFromRecord(parseJson(line, QueuedRecordFixtureSchema))).toBe(quotes[i]);
    expect(mayContainOwnerMessageLine("claude_code", Buffer.from(line, "utf8"))).toBe(true);
  }

  const sessionFile = join(claudeRoot, "projects", "-demo-repo", "sess-lossless.jsonl");
  mkdirSync(dirname(sessionFile), { recursive: true });
  writeFileSync(sessionFile, lines.map((line) => `${line}\n`).join(""), "utf8");
  updateOwnerQuoteCache({ roots: [claudeRoot], cacheDir });
  for (const quote of quotes) {
    expect(checkTextAgainstOwnerQuoteCache({ roots: [claudeRoot], cacheDir, nowMs, text: quote }).matched).toBe(true);
  }
});
