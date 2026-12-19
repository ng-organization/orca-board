import {
  appendFileSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it } from "vitest";
import {
  OwnerQuoteCacheError,
  checkTextAgainstOwnerQuoteCache,
  createOwnerQuoteMatcher,
  discoverConversationFiles,
  mayContainOwnerMessageLine,
  resolveDefaultOwnerQuoteCacheDir,
  resolveDefaultOwnerQuoteRoots,
  updateOwnerQuoteCache,
} from "../index.ts";
import {
  bloomAddHash,
  bloomMayContainHash,
  computeTargetBloomBytes,
  createShingleHashSeed,
  generateShingleHashKey,
  hashShingleToInt64,
} from "../shared/shingle-hash.ts";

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

describe("mayContainOwnerMessageLine pre-filter", () => {
  it("skips non-user and pure tool_result lines while keeping mixed arrays and quoted strings", () => {
    const assistant = Buffer.from(
      JSON.stringify({ type: "assistant", message: { role: "assistant", content: "hello" } }),
    );
    const pureToolResult = Buffer.from(
      JSON.stringify({
        type: "user",
        message: {
          role: "user",
          content: [{ type: "tool_result", tool_use_id: "t1", content: "build output ok" }],
        },
      }),
    );
    const mixedToolAndText = Buffer.from(
      JSON.stringify({
        type: "user",
        message: {
          role: "user",
          content: [
            { type: "tool_result", tool_use_id: "t1", content: [{ type: "text", text: "ignored" }] },
            { type: "text", text: "老板补了一句说明" },
          ],
        },
      }),
    );
    const ownerMentionsToolResult = Buffer.from(
      JSON.stringify({
        type: "user",
        message: {
          role: "user",
          content: 'Please keep "content":[{"type":"tool_result" out of the index',
        },
      }),
    );

    expect(mayContainOwnerMessageLine("claude_code", assistant)).toBe(false);
    expect(mayContainOwnerMessageLine("claude_code", pureToolResult)).toBe(false);
    expect(mayContainOwnerMessageLine("claude_code", mixedToolAndText)).toBe(true);
    expect(mayContainOwnerMessageLine("claude_code", ownerMentionsToolResult)).toBe(true);

    expect(mayContainOwnerMessageLine("agy", Buffer.from('{"type":"PLANNER_RESPONSE","content":"hi"}'))).toBe(false);
    expect(mayContainOwnerMessageLine("agy", Buffer.from('{"type":"USER_INPUT","content":"hi"}'))).toBe(true);
  });

  it("skips non-enqueue queue-operation lines", () => {
    for (const operation of ["remove", "dequeue", "popAll"]) {
      const line = Buffer.from(JSON.stringify({ type: "queue-operation", operation, content: "dropped" }));
      expect(mayContainOwnerMessageLine("claude_code", line)).toBe(false);
    }
  });
});

describe("conversation discovery and default roots", () => {
  it("skips Claude subagents and discovers agy-swap slots under XDG_DATA_HOME", () => {
    const root = makeTempDir("oq-disc-");
    const home = join(root, "home");
    const xdgData = join(root, "xdg-data");
    const xdgCache = join(root, "xdg-cache");

    const topSession = join(home, ".claude", "projects", "-proj", "s1.jsonl");
    const subagentSession = join(
      home,
      ".claude",
      "projects",
      "-proj",
      "s1",
      "subagents",
      "agent-1.jsonl",
    );
    const agyDirect = join(
      home,
      ".gemini",
      "antigravity-cli",
      "brain",
      "c1",
      ".system_generated",
      "logs",
      "transcript.jsonl",
    );
    const agySwap = join(
      xdgData,
      "agy-swap",
      "sessions",
      "13",
      "antigravity-cli",
      "brain",
      "c2",
      ".system_generated",
      "logs",
      "transcript.jsonl",
    );
    for (const file of [topSession, subagentSession, agyDirect, agySwap]) {
      mkdirSync(dirname(file), { recursive: true });
      writeFileSync(file, "");
    }

    const env = { HOME: home, XDG_DATA_HOME: xdgData, XDG_CACHE_HOME: xdgCache };
    const defaultRoots = resolveDefaultOwnerQuoteRoots(env);
    expect(resolveDefaultOwnerQuoteCacheDir(env)).toBe(join(xdgCache, "orca-board", "owner-quote"));

    const found = discoverConversationFiles([...defaultRoots, ...defaultRoots]);
    expect(found.map((f) => f.path)).toEqual(
      [agyDirect, topSession, agySwap].map((file) => realpathSync(file)).sort(),
    );
  });
});

describe("conversation discovery symlink canonicalization", () => {
  it("canonicalizes and deduplicates transcripts discovered through a symlinked root", () => {
    const work = makeTempDir("oq-disc-symlink-");
    const realRoot = join(work, "real");
    const linkRoot = join(work, "link");
    const sessionFile = join(realRoot, "projects", "-proj", "s1.jsonl");
    mkdirSync(dirname(sessionFile), { recursive: true });
    writeFileSync(sessionFile, "");
    symlinkSync(realRoot, linkRoot, "dir");

    const found = discoverConversationFiles([linkRoot, realRoot]);
    expect(found.map((f) => f.path)).toEqual([realpathSync(sessionFile)]);
  });
});

describe("owner-quote incremental cache edge cases", () => {
  it("detects in-place same-inode rewrite with larger content, file deletion, partial lines, and unstripped code quotes", () => {
    const dir = makeTempDir("oq-cache-");
    const claudeRoot = join(dir, "claude");
    const cacheDir = join(dir, "cache");
    const sessionFile = join(claudeRoot, "projects", "-repo", "s1.jsonl");
    mkdirSync(dirname(sessionFile), { recursive: true });

    const codeQuote = [
      "const refreshIntervalSeconds = 45;",
      "export function refreshQueueNow(trigger: string) {",
      "  const queue = createRefreshQueue(refreshIntervalSeconds, trigger);",
      "  return scheduleRefresh(queue, 'manual', true);",
      "}",
    ].join("\n");
    const firstQuote = "所有对外发布的变更说明都必须先经过自动扫描工具逐行核对后再推送出去";
    const rewrittenQuote = "审批通过之后的发布包必须附带完整校验清单并且由负责人确认版本号后再上传";
    const line1 = `${JSON.stringify({ type: "user", message: { role: "user", content: firstQuote } })}\n`;
    const line2 = `${JSON.stringify({ type: "user", message: { role: "user", content: `\`\`\`ts\n${codeQuote}\n\`\`\`` } })}\n`;
    // Write line1 + partial (no newline) of line2
    const splitPoint = Math.floor(line2.length / 2);
    writeFileSync(sessionFile, line1 + line2.slice(0, splitPoint));

    const cold = updateOwnerQuoteCache({ roots: [claudeRoot], cacheDir });
    expect(cold.files).toBe(1);
    expect(cold.bytesRead).toBe(Buffer.byteLength(line1, "utf8"));

    // Finish line2
    appendFileSync(sessionFile, line2.slice(splitPoint));
    const afterComplete = checkTextAgainstOwnerQuoteCache({
      roots: [claudeRoot],
      cacheDir,
      text: `\`\`\`ts\n${codeQuote}\n\`\`\``,
    });
    const ref = createOwnerQuoteMatcher();
    ref.addOwnerMessage(firstQuote);
    ref.addOwnerMessage(`\`\`\`ts\n${codeQuote}\n\`\`\``);
    const refRes = ref.inspect(`\`\`\`ts\n${codeQuote}\n\`\`\``);
    expect(afterComplete.matched).toBe(true);
    expect(afterComplete.mode).toBe(refRes.mode);
    expect(afterComplete.scoreUnits).toBe(refRes.unstrippedScoreUnits);

    // Same-inode in-place overwrite with larger content: head hash mismatch triggers full re-read and drops old quote
    const filler = JSON.stringify({ type: "assistant", message: { role: "assistant", content: "ok".repeat(400) } });
    const rewritten = `${JSON.stringify({ type: "user", message: { role: "user", content: rewrittenQuote } })}\n${filler}\n`;
    writeFileSync(sessionFile, rewritten);
    const afterRewrite = updateOwnerQuoteCache({ roots: [claudeRoot], cacheDir });
    expect(afterRewrite.bytesRead).toBe(Buffer.byteLength(rewritten, "utf8"));
    expect(checkTextAgainstOwnerQuoteCache({ roots: [claudeRoot], cacheDir, text: rewrittenQuote }).matched).toBe(true);
    expect(checkTextAgainstOwnerQuoteCache({ roots: [claudeRoot], cacheDir, text: firstQuote }).matched).toBe(false);

    // File deletion prunes stale postings
    rmSync(sessionFile);
    const afterDelete = updateOwnerQuoteCache({ roots: [claudeRoot], cacheDir });
    expect(afterDelete.files).toBe(0);
    expect(checkTextAgainstOwnerQuoteCache({ roots: [claudeRoot], cacheDir, text: rewrittenQuote }).matched).toBe(false);
  });
});

describe("owner-quote SQLite error classification", () => {
  it("classifies SQLite write errors as cache_io_error rather than transcript_unreadable", () => {
    const dir = makeTempDir("oq-readonly-db-");
    const claudeRoot = join(dir, "claude");
    const cacheDir = join(dir, "cache");
    const sessionFile = join(claudeRoot, "projects", "-repo", "s1.jsonl");
    mkdirSync(dirname(sessionFile), { recursive: true });
    const quote1 = "所有对外发布的变更说明都必须先经过自动扫描工具逐行核对后再推送出去";
    const quote2 = "审批通过之后的发布包必须附带完整校验清单并且由负责人确认版本号后再上传";
    writeFileSync(sessionFile, `${JSON.stringify({ type: "user", message: { role: "user", content: quote1 } })}\n`);
    updateOwnerQuoteCache({ roots: [claudeRoot], cacheDir });

    const dbPath = join(cacheDir, "owner-quote.sqlite");
    // Inject a SQLite write failure inside processSingleFileLocked while transcript stays readable
    const rawDb = new DatabaseSync(dbPath);
    try {
      rawDb.exec(
        "CREATE TRIGGER fail_postings_insert BEFORE INSERT ON postings BEGIN SELECT RAISE(ABORT, 'simulated sqlite full'); END;",
      );
    } finally {
      rawDb.close();
    }
    appendFileSync(sessionFile, `${JSON.stringify({ type: "user", message: { role: "user", content: quote2 } })}\n`);
    let caught: unknown;
    try {
      updateOwnerQuoteCache({ roots: [claudeRoot], cacheDir });
    } catch (err: unknown) {
      caught = err;
    }

    expect(caught).toBeInstanceOf(OwnerQuoteCacheError);
    if (!(caught instanceof OwnerQuoteCacheError)) {
      throw new Error("Expected OwnerQuoteCacheError");
    }
    expect(caught.code).toBe("cache_io_error");
    expect(caught.message).not.toContain(dir);
  });
});

describe("keyed shingle hash and bloom filter", () => {
  it("produces key-dependent 64-bit hashes and zero false negatives in bloom filter", () => {
    const seedA = createShingleHashSeed(generateShingleHashKey());
    const seedB = createShingleHashSeed(generateShingleHashKey());
    const hA1 = hashShingleToInt64("a\u001fb\u001fc\u001fd\u001fe\u001ff", seedA);
    const hA2 = hashShingleToInt64("a\u001fb\u001fc\u001fd\u001fe\u001ff", seedA);
    const hB = hashShingleToInt64("a\u001fb\u001fc\u001fd\u001fe\u001ff", seedB);
    expect(hA1).toBe(hA2);
    expect(hA1).not.toBe(hB);

    expect(computeTargetBloomBytes(500)).toBe(0);
    const bloomBytes = computeTargetBloomBytes(25_000);
    expect(bloomBytes).toBeGreaterThanOrEqual(65_536);
    const bloom = new Uint8Array(bloomBytes);
    const hashes: bigint[] = [];
    for (let i = 0; i < 200; i += 1) {
      const h = hashShingleToInt64(`tok\u001f${String(i)}`, seedA);
      hashes.push(h);
      bloomAddHash(bloom, h);
    }
    expect(hashes.every((h) => bloomMayContainHash(bloom, h))).toBe(true);
  });
});
