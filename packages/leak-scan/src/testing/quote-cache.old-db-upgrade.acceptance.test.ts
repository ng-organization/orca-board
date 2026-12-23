// 验收：改之前的代码建好的原话库，换成新代码更新一次就对，不用人去删库。
// 夹具 quote-cache.old-db-upgrade.acceptance-fixture.sql 是主干 b4c3311a 的代码真建、真更新出来的库导成的 SQL 文本，
// 同名 .json 是它对应的对话文件、排除清单和各句原话，全是编的。两份都核对校验和，被改过就直接失败。
// 库里跟机器有关的只有四列：对话路径哈希、根目录哈希、设备号、文件编号。夹具里放的是占位值，
// 测试把对话写进临时目录以后按实际的值补上，所以在哪台机器、哪个临时目录都成立；修改时间由测试设成建库时的那个。
// 这里写到的表名、列名都是旧库当年的样子，不约束新库怎么存。
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, realpathSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { parseJson } from "@orca-board/contract";
import { afterEach, beforeEach, expect, it } from "vitest";
import { z } from "zod";
import {
  appendTranscript,
  countIndexed,
  countIndexedFromScratch,
  createTempQuoteWorkspace,
  ownerLine,
  transcriptPath,
  updateAndFindQuotes,
  writeTranscript,
  type TempQuoteWorkspace,
} from "./quote-transcripts-test-fixture.ts";

const OLD_DB_FILENAME = "owner-quote.sqlite";
const FIXTURE_SHA256 = {
  sql: "974d0a32c461b44d65ccdfb0aa387a3345ccedd449fe25861ff90774ba0ed2fc",
  json: "7abee23bfe48e23548ae6eb196171e9aa6c0272c41b839af9723e378df931c14",
} as const;
const FIXTURE_PATHS = {
  sql: join(import.meta.dirname, "quote-cache.old-db-upgrade.acceptance-fixture.sql"),
  json: join(import.meta.dirname, "quote-cache.old-db-upgrade.acceptance-fixture.json"),
} as const;
const OldConversationsSchema = z.object({
  excludeList: z.string(),
  quotes: z.record(z.string(), z.string()),
  files: z.array(
    z.object({
      fileId: z.number().int(),
      format: z.enum(["claude_code", "agy"]),
      sessionId: z.string(),
      mtimeStep: z.number().int(),
      content: z.string(),
    }),
  ),
});
type OldConversations = z.infer<typeof OldConversationsSchema>;

function readFixture(ext: keyof typeof FIXTURE_SHA256): string {
  const bytes = readFileSync(FIXTURE_PATHS[ext]);
  expect(createHash("sha256").update(bytes).digest("hex")).toBe(FIXTURE_SHA256[ext]);
  return bytes.toString("utf8");
}

function sha256(text: string): Buffer {
  return createHash("sha256").update(text).digest();
}

/** 写出对话文件、重放旧库，再把四列跟机器有关的值补成这次实际的。 */
function restoreOldCache(workspace: TempQuoteWorkspace): OldConversations {
  const old = parseJson(readFixture("json"), OldConversationsSchema);
  writeFileSync(workspace.excludeFile, old.excludeList);
  mkdirSync(workspace.cacheDir, { mode: 0o700 });
  const db = new DatabaseSync(join(workspace.cacheDir, OLD_DB_FILENAME));
  try {
    db.exec(readFixture("sql"));
    const bind = db.prepare(
      "UPDATE files SET path_hash = ?, root_hash = ?, dev = ?, ino = ? WHERE file_id = ? AND size = ? AND mtime_ns = ?",
    );
    for (const file of old.files) {
      const path = transcriptPath(workspace.root, file.format, file.sessionId);
      writeTranscript(path, file.content, file.mtimeStep);
      const st = statSync(path, { bigint: true });
      const bound = bind.run(
        sha256(realpathSync(path)),
        sha256(realpathSync(workspace.root)),
        st.dev,
        st.ino,
        file.fileId,
        st.size,
        st.mtimeNs,
      );
      expect(bound.changes).toBe(1);
    }
  } finally {
    db.close();
  }
  return old;
}

let workspace: TempQuoteWorkspace;
let old: OldConversations;

beforeEach(() => {
  workspace = createTempQuoteWorkspace();
  old = restoreOldCache(workspace);
});

afterEach(() => {
  workspace.remove();
});

function findAmong(names: readonly string[]): readonly string[] {
  const picked = Object.entries(old.quotes).filter(([name]) => names.includes(name));
  expect(picked).toHaveLength(names.length);
  return updateAndFindQuotes(workspace, Object.fromEntries(picked)).found;
}

it("旧规则多排除的对话，更新一次就查得到；该排除的照旧排除，原来查得到的还在", () => {
  expect(findAmong(["kept", "overExcludedSameStart", "overExcludedDashed", "excluded"])).toEqual([
    "kept",
    "overExcludedSameStart",
    "overExcludedDashed",
  ]);
});

it("改写过没重读的对话，更新一次就查得到新原话，旧原话不再算数", () => {
  expect(findAmong(["replacedClaude", "rewrittenClaude", "replacedAgy", "rewrittenAgy"])).toEqual([
    "rewrittenClaude",
    "rewrittenAgy",
  ]);
});

it("改写过没重读的对话，升级前末尾又加了内容，也查得到改写进去的和新加的", () => {
  const appended = "升级之前新加的原话：雨伞匠把修好的伞撑开挂在屋檐下试一夜漏不漏水";
  for (const file of old.files.filter((entry) => entry.sessionId === "rewritten")) {
    const path = transcriptPath(workspace.root, file.format, file.sessionId);
    appendTranscript(path, ownerLine(file.format, appended), file.mtimeStep + 1);
  }
  const { replacedClaude, rewrittenClaude, replacedAgy, rewrittenAgy } = old.quotes;
  const quotes = { replacedClaude, rewrittenClaude, replacedAgy, rewrittenAgy, appended };
  expect(updateAndFindQuotes(workspace, z.record(z.string(), z.string()).parse(quotes)).found).toEqual([
    "rewrittenClaude",
    "rewrittenAgy",
    "appended",
  ]);
});

it("旧规则漏排除的对话（清单写 cwd /tmp/c/、对话就在 /tmp/c），更新一次就不再算数", () => {
  expect(findAmong(["kept", "excludedByTrailingSlash"])).toEqual(["kept"]);
});

it("升级更新一次以后，库里跟从头建的一样多，不重不漏", () => {
  updateAndFindQuotes(workspace, {});
  expect(countIndexed(workspace)).toEqual(countIndexedFromScratch(workspace));
});

it("升级只补读一次：再更新一个字节不读，追加只读新增的字节", () => {
  const file = transcriptPath(workspace.root, "claude_code", "rewritten");
  const line = ownerLine("claude_code", "升级以后的原话：码头的吊车每次收工都要把吊钩升到最高再锁住转盘");
  updateAndFindQuotes(workspace, {});
  expect(updateAndFindQuotes(workspace, {})).toEqual({ bytesRead: 0, files: 7, found: [] });
  appendTranscript(file, line, 9);
  expect(updateAndFindQuotes(workspace, {}).bytesRead).toBe(Buffer.byteLength(line));
});
