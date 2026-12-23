// 新旧两版检查程序共用一份库时要守住的事：清单摘要两边算出来一样，旧库只补一次，之后谁也不改没变的行。
// 旧版写的行跟新版差在 head_hash、head_len：测试先用新代码建库，再把这两列改回旧版会写的样子。
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, expect, it } from "vitest";
import { emptyOwnerQuoteExcludeList, parseOwnerQuoteExcludeListText } from "../index.ts";
import {
  appendTranscript,
  countIndexed,
  countIndexedFromScratch,
  createTempQuoteWorkspace,
  ownerLine,
  replyLine,
  transcriptPath,
  updateAndFindQuotes,
  writeTranscript,
  type TempQuoteWorkspace,
} from "./quote-transcripts-test-fixture.ts";

// 改之前的代码算出来的值。改了它，旧版和新版会互相把对方的行全部改写一遍，推送变慢甚至报忙。
const DIGESTS = [
  { text: "", digest: "643d5437104296e21d906ecb15b2c96ad278f20cfc4af53b12bb6069bd853726" },
  { text: "session demo-1\nsession demo-2\n", digest: "1f7d57f0e2b0e5679029ee942ab6494b8a94a3b7b1943f83686bc1705c2c260e" },
  { text: "cwd /tmp/a\n", digest: "00ad644dac1ac43611f402888032313b562738c65ef1eedfc55368a249607942" },
  { text: "session demo-1\ncwd /tmp/a\ncwd /tmp/c/\n", digest: "ec702f657684d11a535774e8238f5574f93ef96ef39839c6e394fefde0e68c69" },
] as const;

it.each(DIGESTS)("清单 $text 的摘要跟旧版算出来的一样", ({ text, digest }) => {
  expect(parseOwnerQuoteExcludeListText(text).digestHex).toBe(digest);
});

it("空清单的摘要跟旧版算出来的一样", () => {
  expect(emptyOwnerQuoteExcludeList().digestHex).toBe(DIGESTS[0].digest);
});

const PLACES = {
  itself: { cwd: "/tmp/a", quote: "原话甲：渔村的晒网架子入秋以后要重新刷一遍桐油才经得起海风" },
  sameStart: { cwd: "/tmp/ab", quote: "原话乙：茶馆的说书先生改到周六下午开场免得跟庙会撞在一起" },
  slashed: { cwd: "/tmp/c", quote: "原话丙：养蜂人把蜂箱搬到向阳的坡上等油菜花谢了再搬回来" },
  kept: { cwd: "/srv/demo", quote: "原话丁：天文台的圆顶每个月初一擦一次轨道再试着转满整整一圈" },
} as const;
const QUOTES = Object.fromEntries(Object.entries(PLACES).map(([name, { quote }]) => [name, quote]));

let workspace: TempQuoteWorkspace;

beforeEach(() => {
  workspace = createTempQuoteWorkspace();
  for (const [sessionId, { cwd, quote }] of Object.entries(PLACES)) {
    const line = ownerLine("claude_code", quote, 600, { cwd, sessionId });
    writeTranscript(transcriptPath(workspace.root, "claude_code", sessionId), line + replyLine("claude_code", 9_000));
    writeTranscript(transcriptPath(workspace.root, "claude_code", `${sessionId}-short`), line);
  }
});

afterEach(() => {
  workspace.remove();
});

function withDb<T>(use: (db: DatabaseSync) => T): T {
  const db = new DatabaseSync(join(workspace.cacheDir, "owner-quote.sqlite"));
  try {
    return use(db);
  } finally {
    db.close();
  }
}

/** 所有对话行，加上每次写库都会加一的 write_gen：碰过任何一行都看得出来。 */
function dumpRows(): unknown {
  return withDb((db) => {
    const files = db.prepare("SELECT * FROM files ORDER BY file_id");
    files.setReadBigInts(true);
    return [files.all(), db.prepare("SELECT value FROM meta WHERE key = 'write_gen'").get()];
  });
}

function update(list: string): ReturnType<typeof updateAndFindQuotes> {
  writeFileSync(workspace.excludeFile, list);
  return updateAndFindQuotes(workspace, QUOTES);
}

/** 旧版按字符串开头比，`cwd /tmp/a` 会排除 /tmp/ab，`cwd /tmp/c/` 排除不了 /tmp/c。 */
const OLD_VERDICT = "cwd /tmp/a\ncwd /tmp/ab\n";

/** 旧版换清单时只改摘要，别的列原样留着。 */
function switchListLikeOldVersion(list: string): void {
  const { digestHex } = parseOwnerQuoteExcludeListText(list);
  withDb((db) => {
    db.prepare("UPDATE files SET exclude_hash = ?").run(Buffer.from(digestHex, "hex"));
    db.prepare("UPDATE meta SET value = ? WHERE key = 'exclude_hash'").run(Buffer.from(digestHex));
  });
}

function rewriteRowsLikeOldVersion(): void {
  withDb((db) => {
    db.exec("UPDATE files SET head_hash = x'' WHERE excluded = 1");
    db.exec("UPDATE files SET head_hash = substr(head_hash, 1, 32), head_len = min(head_len, 4096) WHERE excluded = 0");
  });
}

const LISTS = [
  { list: "cwd /tmp/a\n", found: ["sameStart", "slashed", "kept"] },
  { list: "cwd /tmp/a\ncwd /tmp/c/\n", found: ["sameStart", "kept"] },
] as const;
const ORIGINS = [
  { origin: "旧版建的库", rows: rewriteRowsLikeOldVersion },
  { origin: "新版建的库被旧版换过清单", rows: () => undefined },
] as const;

it.each(LISTS.flatMap((list) => ORIGINS.map((origin) => ({ ...list, ...origin }))))(
  "$origin，清单 $list：更新一次就对，再更新一行不改、一个字节不读",
  ({ list, found, rows }) => {
    expect(update(OLD_VERDICT).found).toEqual(["slashed", "kept"]);
    switchListLikeOldVersion(list);
    rows();

    expect(update(list).found).toEqual(found);
    expect(countIndexed(workspace)).toEqual(countIndexedFromScratch(workspace));

    const settled = dumpRows();
    expect(update(list)).toEqual({ bytesRead: 0, files: 8, found });
    expect(dumpRows()).toEqual(settled);
  },
);

it("清单带末尾斜杠时，末尾加内容照旧只读新增的字节", () => {
  const { list, found } = LISTS[1];
  update(list);
  const line = ownerLine("claude_code", "末尾加的原话：码头的吊车每次收工都要把吊钩升到最高再锁住转盘");
  appendTranscript(transcriptPath(workspace.root, "claude_code", "kept"), line, 1);
  expect(update(list)).toEqual({ bytesRead: Buffer.byteLength(line), files: 8, found });
});
