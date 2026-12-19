import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, expect, it } from "vitest";
import {
  checkTextAgainstOwnerQuoteCache,
  updateOwnerQuoteCache,
} from "../index.ts";
import { hashShingleToInt64 } from "../shared/shingle-hash.ts";
import { CACHE_DB_FILENAME, syncQuoteBloomOffLock } from "./quote-cache-db.ts";
import { PASS_BOTH, QuoteCacheStore } from "./quote-cache-store.ts";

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

function writeClaudeTranscript(
  claudeRoot: string,
  name: string,
  quotes: readonly string[],
): string {
  const filePath = join(claudeRoot, "projects", "-bloom-repo", `${name}.jsonl`);
  mkdirSync(dirname(filePath), { recursive: true });
  const lines = quotes.map(
    (quote) => `${JSON.stringify({ type: "user", message: { role: "user", content: quote } })}\n`,
  );
  writeFileSync(filePath, lines.join(""));
  return filePath;
}

function asUint8Array(value: unknown): Uint8Array {
  if (!(value instanceof Uint8Array)) {
    throw new Error("Expected Uint8Array blob from meta table");
  }
  return value;
}

function buildBulkQuotes(count: number, tag: string): readonly string[] {
  const out: string[] = [];
  for (let i = 0; i < count; i += 1) {
    out.push(
      [
        `第${String(i)}条${tag}记录：每次合并前都要核对全部检查结果并且确认缓存内容里绝不出现任何明文片段`,
        `alpha${String(i)} beta${String(i)} gamma${String(i)} delta${String(i)}`,
        `epsilon${String(i)} zeta${String(i)} eta${String(i)} theta${String(i)}`,
        `iota${String(i)} kappa${String(i)} lambda${String(i)} mu${String(i)}`,
      ].join(" "),
    );
  }
  return out;
}

it("findings 3, 4 & 7: >20,000 postings builds checksummed Bloom in WAL mode and repairs corrupted Bloom", () => {
  const dir = makeTempDir("oq-rev4-");
  const claudeRoot = join(dir, "claude");
  const cacheDir = join(dir, "cache");
  const quotes = buildBulkQuotes(450, "布隆");
  const targetQuote = quotes[220] ?? "";
  writeClaudeTranscript(claudeRoot, "bulk", quotes);
  updateOwnerQuoteCache({ roots: [claudeRoot], cacheDir });

  const dbPath = join(cacheDir, CACHE_DB_FILENAME);
  const inspectDb = new DatabaseSync(dbPath);
  try {
    const modeRow = inspectDb.prepare("PRAGMA journal_mode").get();
    expect(String(modeRow?.["journal_mode"]).toLowerCase()).toBe("wal");
    const bloomBytes = asUint8Array(
      inspectDb.prepare("SELECT value FROM meta WHERE key = 'bloom'").get()?.["value"],
    );
    const shaBytes = asUint8Array(
      inspectDb.prepare("SELECT value FROM meta WHERE key = 'bloom_sha256'").get()?.["value"],
    );
    expect(bloomBytes.byteLength).toBeGreaterThanOrEqual(65_536);
    expect(Buffer.from(shaBytes).equals(createHash("sha256").update(bloomBytes).digest())).toBe(
      true,
    );
    inspectDb
      .prepare("UPDATE meta SET value = ? WHERE key = 'bloom'")
      .run(Buffer.alloc(bloomBytes.byteLength, 0));
  } finally {
    inspectDb.close();
  }

  expect(
    checkTextAgainstOwnerQuoteCache({
      roots: [claudeRoot],
      cacheDir,
      text: `复述一下：${targetQuote}`,
    }).matched,
  ).toBe(true);
  expect(
    checkTextAgainstOwnerQuoteCache({
      roots: [claudeRoot],
      cacheDir,
      text: "这是一段完全无关的普通句子，用来验证布隆过滤器工作时不会误拦。",
    }).matched,
  ).toBe(false);

  const verifyDb = new DatabaseSync(dbPath);
  try {
    const repairedBloom = asUint8Array(
      verifyDb.prepare("SELECT value FROM meta WHERE key = 'bloom'").get()?.["value"],
    );
    const repairedSha = asUint8Array(
      verifyDb.prepare("SELECT value FROM meta WHERE key = 'bloom_sha256'").get()?.["value"],
    );
    expect(
      Buffer.from(repairedSha).equals(createHash("sha256").update(repairedBloom).digest()),
    ).toBe(true);
  } finally {
    verifyDb.close();
  }
});

it("retries off-lock Bloom CAS build when a concurrent writer advances write_gen mid-build", () => {
  const dir = makeTempDir("oq-bloom-cas-retry-");
  const claudeRoot = join(dir, "claude");
  const cacheDir = join(dir, "cache");
  const bulkQuotes = buildBulkQuotes(450, "布隆竞争");
  const seedTarget = bulkQuotes[100] ?? "";
  writeClaudeTranscript(claudeRoot, "bulk", bulkQuotes);
  updateOwnerQuoteCache({ roots: [claudeRoot], cacheDir });

  const dbPath = join(cacheDir, CACHE_DB_FILENAME);
  const setupDb = new DatabaseSync(dbPath);
  try {
    setupDb.exec("DELETE FROM meta WHERE key IN ('bloom', 'bloom_sha256');");
  } finally {
    setupDb.close();
  }

  let concurrentHash = 0n;
  const attemptsSeen: number[] = [];
  const syncDb = new DatabaseSync(dbPath);
  try {
    const state = syncQuoteBloomOffLock(syncDb, dbPath, "update", (attempt) => {
      attemptsSeen.push(attempt);
      if (attempt !== 0) return;
      const peer = QuoteCacheStore.open(cacheDir, { busyTimeoutMs: 5_000 });
      try {
        peer.beginWrite();
        const docId = peer.createDoc(1);
        concurrentHash = hashShingleToInt64("cas\u001fnew\u001fshingle\u001fa\u001fb\u001fc", peer.seed);
        peer.insertPosting(concurrentHash, PASS_BOTH, docId, 0);
        peer.commitWrite({ deferBloomResize: true });
      } finally {
        peer.close();
      }
    });
    const rebuiltBloom = state?.bloom;
    if (!(rebuiltBloom instanceof Uint8Array)) throw new Error("Expected rebuilt Bloom");
    const shaVal = syncDb.prepare("SELECT value FROM meta WHERE key = 'bloom_sha256'").get()?.["value"];
    if (!(shaVal instanceof Uint8Array)) throw new Error("Expected persisted Bloom SHA-256");
    expect(Buffer.from(shaVal).equals(createHash("sha256").update(rebuiltBloom).digest())).toBe(
      true,
    );
  } finally {
    syncDb.close();
  }

  expect(attemptsSeen).toEqual([0, 1]);
  const reader = QuoteCacheStore.open(cacheDir, { busyTimeoutMs: 5_000 });
  try {
    expect(reader.queryPostings(concurrentHash, "prose").length).toBe(1);
  } finally {
    reader.close();
  }
  expect(
    checkTextAgainstOwnerQuoteCache({ roots: [claudeRoot], cacheDir, text: seedTarget }).matched,
  ).toBe(true);
});
