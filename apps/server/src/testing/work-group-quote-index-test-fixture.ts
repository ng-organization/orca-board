// 工作组测试共用夹具：本机原话索引库，以及读快照里有哪些表。
// 按 packages/leak-scan/src/conversation/quote-cache-schema.ts 的表结构（meta / files / docs / postings）直接用 node:sqlite 建。
import { randomBytes } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";

const QUOTE_INDEX_SQL = [
  "CREATE TABLE meta (key TEXT PRIMARY KEY, value BLOB NOT NULL) WITHOUT ROWID;",
  "CREATE TABLE files (file_id INTEGER PRIMARY KEY AUTOINCREMENT, path_hash BLOB NOT NULL UNIQUE,",
  "  root_hash BLOB NOT NULL, exclude_hash BLOB NOT NULL, format INTEGER NOT NULL,",
  "  dev INTEGER NOT NULL, ino INTEGER NOT NULL, size INTEGER NOT NULL, mtime_ns INTEGER NOT NULL, offset INTEGER NOT NULL,",
  "  head_len INTEGER NOT NULL, head_hash BLOB NOT NULL, role_state INTEGER NOT NULL DEFAULT 0, excluded INTEGER NOT NULL DEFAULT 0);",
  "CREATE TABLE docs (doc_id INTEGER PRIMARY KEY AUTOINCREMENT, file_id INTEGER NOT NULL, at_ms INTEGER NOT NULL, has_ts INTEGER NOT NULL DEFAULT 0);",
  "CREATE INDEX idx_docs_file_id ON docs (file_id);",
  "CREATE TABLE postings (hash INTEGER NOT NULL, pass INTEGER NOT NULL, doc_id INTEGER NOT NULL, pos INTEGER NOT NULL,",
  "  PRIMARY KEY (hash, pass, doc_id, pos)) WITHOUT ROWID;",
].join("\n");

/** 极小合法本机原话索引库：一条 files（带 dev / ino / path_hash，导出的纯哈希快照里必须剥掉）、一条 docs、一条 postings。 */
export function writeQuoteIndex(cacheHome: string): void {
  const dir = join(cacheHome, "orca-board", "owner-quote");
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const db = new DatabaseSync(join(dir, "owner-quote.sqlite"));
  try {
    db.exec(QUOTE_INDEX_SQL);
    const meta = db.prepare("INSERT INTO meta (key, value) VALUES (?, ?)");
    const excludeHash = randomBytes(32);
    meta.run("schema_version", Buffer.from("6", "utf8"));
    meta.run("hash_key", randomBytes(16));
    meta.run("posting_count", Buffer.from("1", "utf8"));
    meta.run("exclude_hash", Buffer.from(excludeHash.toString("hex"), "utf8"));
    meta.run("write_gen", Buffer.from("0", "utf8"));
    db.prepare(
      "INSERT INTO files (path_hash, root_hash, exclude_hash, format, dev, ino, size, mtime_ns, offset, head_len, head_hash) VALUES (?, ?, ?, 1, 7, 42, 10, 1, 10, 4, ?)",
    ).run(randomBytes(32), randomBytes(32), excludeHash, randomBytes(32));
    db.prepare("INSERT INTO docs (file_id, at_ms, has_ts) VALUES (1, 1766000000000, 1)").run();
    db.prepare("INSERT INTO postings (hash, pass, doc_id, pos) VALUES (?, 0, 1, 0)").run(1234567890123n);
  } finally {
    db.close();
  }
}

/** 一份 SQLite 文件里的全部用户表名（排序后）。字节先落到本机临时文件再只读打开。 */
export function sqliteTables(data: Buffer): readonly string[] {
  const dir = mkdtempSync(join(tmpdir(), "orca-wg-snapshot-"));
  const file = join(dir, "snapshot.sqlite");
  writeFileSync(file, data, { mode: 0o600 });
  const db = new DatabaseSync(file, { readOnly: true });
  try {
    return db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all()
      .map((row) => row["name"]).filter((name): name is string => typeof name === "string" && !name.startsWith("sqlite_")).sort();
  } finally {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  }
}
