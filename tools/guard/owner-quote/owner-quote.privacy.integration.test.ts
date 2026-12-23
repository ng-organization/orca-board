// 缓存只存哈希和数字，两路输出只有判定：搜不到原话、路径、会话号、工作目录、清单内容（各种编码都搜）。
import { basename, join } from "node:path";
import { afterAll, expect, it } from "vitest";
import { cleanupGuardTempDirs } from "../../testing/real-program-guard/guard-workspace.ts";
import {
  NEGATIVES,
  POSITIVES,
  cacheLeaks,
  createWorkspace,
  foundAmong,
  outputLeaks,
  ownerMessagesOf,
  parseCheck,
  quoteWindows,
  runInProcess,
  runSub,
  searchFiles,
  type CliRun,
  type CliRunner,
} from "./owner-quote-test-fixture.ts";
import { DAY_MS, ROLE_MARKER, fakeQuote, writeAgyConversation, writeClaudeConversation, writeExcludeList } from "./owner-quote-role-test-fixture.ts";

afterAll(cleanupGuardTempDirs);

it("角色对话、hc 外壳、过期消息、清单排除的对话都有时，建库、更新、查过以后缓存和两路输出都不漏", async () => {
  const ws = await createWorkspace();
  const now = Date.now();
  const at = now - 3_600_000;
  const names = ["角色 Claude", "角色 agy", "壳里", "壳外", "过期", "按会话号排除", "按目录排除", "普通"];
  const q = fakeQuote;
  const claude = [
    { sessionId: "1b3d5f7a-9c0e-4a24-8b6d-0f2a4c6e8a13", cwd: "/tmp/shop-role/timeouts", text: `${ROLE_MARKER} fixer\n${q("角色 Claude")}`, at },
    { sessionId: "2e5a8b31-4da6-4f92-87e3-0b1f6d8c4a25", cwd: "/tmp/shop-hc", text: `<hc from="t3 lead">${q("壳里")}</hc>\n${q("壳外")}`, at },
    { sessionId: "5f7a9c1e-3a4c-4e68-a0b2-4d6e8a0c2e57", cwd: "/tmp/shop-main", text: q("过期"), at: now - 15 * DAY_MS },
    { sessionId: "7a9c1e3a-5c6e-4a8a-b2d4-6f8a0c2e4a79", cwd: "/tmp/shop-main", text: q("按会话号排除"), at },
    { sessionId: "9c1e3a5c-7e8a-4cac-84f6-8a0c2e4a6c91", cwd: "/tmp/shop-old-roles/returns", text: q("按目录排除"), at },
    { sessionId: "0e2a4c6e-8a1c-4ece-96a8-0c2e4a6c8e02", cwd: "/tmp/shop-main", text: q("普通"), at },
  ];
  const files = claude.map(({ text, at: when, ...spec }) => writeClaudeConversation(ws.claudeRoot, { ...spec, turns: [{ text, at: when }] }).file);
  const agySession = "3d5f7a9c-1e2a-4c46-9d8f-2b4c6e8a0c35";
  files.push(writeAgyConversation(ws.agyRoot, { sessionId: agySession, turns: [{ text: `${ROLE_MARKER} auditor\n${q("角色 agy")}`, at }] }).file);
  const excludeFile = join(ws.dir, "private-config", "exclude-list.txt");
  const excludedPrefix = "/tmp/shop-old-roles";
  writeExcludeList(excludeFile, ["session 7a9c1e3a-5c6e-4a8a-b2d4-6f8a0c2e4a79", `cwd ${excludedPrefix}`]);

  const runs: CliRun[] = [];
  const run: CliRunner = async (...args) => {
    const result = await runInProcess(...args);
    runs.push(result);
    return result;
  };
  const args = ["--now", new Date(now).toISOString(), "--exclude-file", excludeFile];
  await runSub(ws, "update", "", { run, args });
  await runSub(ws, "update", "", { run, args });
  expect(await foundAmong(ws, names, { run, args })).toEqual(["壳外", "普通"]);
  expect(await foundAmong(ws, ["过期"], { run, args: [...args, "--days", "30"] })).toEqual(["过期"]);
  const samples = [...POSITIVES, ...NEGATIVES];
  for (const { text } of samples) await runSub(ws, "check", text, { run, args });
  expect(runs.slice(-samples.length).map((r) => parseCheck(r).matched)).toEqual(samples.map((s) => POSITIVES.includes(s)));

  const quotes = [...ownerMessagesOf(ws), ...names.map(q)];
  const places = [
    ...claude.flatMap((c) => [c.sessionId, c.cwd]),
    ...[ws.claudeFile, ws.agyFile].map((f) => basename(f, ".jsonl")).filter((name) => name !== "transcript"),
    ...files,
    agySession,
    excludedPrefix,
    excludeFile,
    ws.claudeRoot,
    ws.agyRoot,
    ws.cacheDir,
    ws.dir,
  ];
  expect(cacheLeaks(ws.cacheDir, quotes, places)).toEqual([]);
  expect(outputLeaks(runs, quotes, places)).toEqual([]);
});

it("搜法自检：原话按哪种写法放进文件都搜得出，只有哈希的搜不出", () => {
  const quote = "看板上每张卡片都要标出最后一次改动的时间";
  const escaped = (upper: boolean): string =>
    Array.from(quote, (c) => {
      const hex = c.charCodeAt(0).toString(16);
      return `\\u${upper ? hex.toUpperCase() : hex}`;
    }).join("");
  const planted: Readonly<Record<string, Buffer>> = {
    原样: Buffer.from(`{"m":"${quote}"}`),
    "转义 小写": Buffer.from(escaped(false)),
    "转义 大写": Buffer.from(escaped(true)),
    "UTF-16LE": Buffer.from(quote, "utf16le"),
    "UTF-16BE": Buffer.from(quote, "utf16le").swap16(),
    百分号: Buffer.from(encodeURIComponent(quote)),
    百分号小写: Buffer.from(encodeURIComponent(quote).toLowerCase()),
    切词串起来: Buffer.from(JSON.stringify({ [Array.from(quote).join("\u001f")]: [0] })),
    只剩六个字: Buffer.from(`xx${quote.slice(3, 9)}yy`),
    只有哈希: Buffer.from("9f86d081884c7d659a2feaa0c55ad015a3bf4f1b2b0b822cd15d6c15b0f00a08"),
  };
  const files = Object.entries(planted).map(([name, bytes]) => ({ name, bytes }));
  const hits = new Set(searchFiles(files, quoteWindows(quote)).map((line) => line.slice(0, line.indexOf("："))));
  expect([...hits]).toEqual(Object.keys(planted).filter((name) => name !== "只有哈希"));
  const path = Buffer.from("x tmp/some/where y", "utf16le");
  expect(searchFiles([{ name: "路径", bytes: path }], [], ["/tmp/some/where"])).toContain("路径：tmp/some/where（UTF-16LE）");
});
