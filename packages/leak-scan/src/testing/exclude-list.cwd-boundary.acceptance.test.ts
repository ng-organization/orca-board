// 验收：排除清单的 cwd 规则按目录边界比，只排除那个目录自己和它下面的；session 规则不变。
// 目录名都是编的。先直接问清单认不认，再真的更新一次库、看对话里的原话查不查得到。
import { writeFileSync } from "node:fs";
import { afterEach, beforeEach, expect, it } from "vitest";
import { matchesExcludeList, parseOwnerQuoteExcludeListText } from "../index.ts";
import {
  createTempQuoteWorkspace,
  ownerLine,
  transcriptPath,
  updateAndFindQuotes,
  writeTranscript,
  type TempQuoteWorkspace,
} from "./quote-transcripts-test-fixture.ts";

let workspace: TempQuoteWorkspace;

beforeEach(() => {
  workspace = createTempQuoteWorkspace();
});

afterEach(() => {
  workspace.remove();
});

const CWD_CASES = [
  { rule: "/tmp/a", cwd: "/tmp/a", excluded: true },
  { rule: "/tmp/a", cwd: "/tmp/a/x", excluded: true },
  { rule: "/tmp/a", cwd: "/tmp/ab", excluded: false },
  { rule: "/tmp/a", cwd: "/tmp/a-b", excluded: false },
  { rule: "/tmp/a/", cwd: "/tmp/a", excluded: true },
  { rule: "/tmp/a/", cwd: "/tmp/a/x", excluded: true },
  { rule: "/tmp/a/", cwd: "/tmp/ab", excluded: false },
  { rule: "/tmp/a/", cwd: "/tmp/a-b", excluded: false },
  { rule: "/", cwd: "/", excluded: true },
  { rule: "/", cwd: "/tmp/a", excluded: true },
  { rule: "/", cwd: "/srv/demo/deep", excluded: true },
] as const;

it.each(CWD_CASES)("清单写 cwd $rule，对话在 $cwd：排除 = $excluded", ({ rule, cwd, excluded }) => {
  const list = parseOwnerQuoteExcludeListText(`cwd ${rule}\n`);
  expect(matchesExcludeList(list, { pathSessionId: "s1", cwd })).toBe(excluded);
});

const SESSION_CASES = [
  { pathSessionId: "demo-1", recordSessionId: null, excluded: true },
  { pathSessionId: "other", recordSessionId: "demo-1", excluded: true },
  { pathSessionId: "demo-12", recordSessionId: "demo-1/x", excluded: false },
] as const;

it.each(SESSION_CASES)(
  "清单写 session demo-1，文件名 $pathSessionId、记录里 $recordSessionId：排除 = $excluded",
  ({ pathSessionId, recordSessionId, excluded }) => {
    const list = parseOwnerQuoteExcludeListText("session demo-1\n");
    expect(matchesExcludeList(list, { pathSessionId, recordSessionId, cwd: "/tmp/a" })).toBe(excluded);
  },
);

const PLACES = {
  itself: { cwd: "/tmp/a", quote: "原话甲：渔村的晒网架子入秋以后要重新刷一遍桐油才经得起海风" },
  below: { cwd: "/tmp/a/x", quote: "原话乙：天文台的圆顶每个月初一擦一次轨道再试着转满整整一圈" },
  sameStart: { cwd: "/tmp/ab", quote: "原话丙：茶馆的说书先生改到周六下午开场免得跟庙会撞在一起" },
  dashed: { cwd: "/tmp/a-b", quote: "原话丁：养蜂人把蜂箱搬到向阳的坡上等油菜花谢了再搬回来" },
} as const;

it.each([
  { rule: "cwd /tmp/a", found: ["sameStart", "dashed"] },
  { rule: "cwd /tmp/a/", found: ["sameStart", "dashed"] },
  { rule: "cwd /", found: [] },
  { rule: "session below", found: ["itself", "sameStart", "dashed"] },
])("清单写 $rule，更新以后只查得到 $found", ({ rule, found }) => {
  writeFileSync(workspace.excludeFile, `${rule}\n`);
  for (const [sessionId, { cwd, quote }] of Object.entries(PLACES)) {
    writeTranscript(
      transcriptPath(workspace.root, "claude_code", sessionId),
      ownerLine("claude_code", quote, 600, { cwd, sessionId }),
    );
  }
  const quotes = Object.fromEntries(Object.entries(PLACES).map(([name, { quote }]) => [name, quote]));
  expect(updateAndFindQuotes(workspace, quotes).found).toEqual(found);
});
