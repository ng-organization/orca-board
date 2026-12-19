// #371 验收预写（307-5）：第 5 条「缓存里仍然只有哈希和数字，update、check 的输出里不出现原话和路径」。
// #320 原有的守护测试（owner-quote.cache-privacy、owner-quote.output-privacy 两个验收测试）判单时照跑，这里补上新功能都用上时的情形：
// 工作区里同时有角色对话（带记号）、15 天前的消息、清单按会话号和工作目录前缀排除的对话、普通对话，
// update、check 都带上 --days、--now、--exclude-file 跑几遍，然后
//   - 缓存目录里每个文件按字节搜：这些对话里每句交办人的话及其中任意连续 6 个字（UTF-8、JSON 转义、\uXXXX 大小写、UTF-16LE），
//     以及会话号、工作目录、清单路径、对话根目录（UTF-8、UTF-16LE），都不许出现——清单内容和「哪份对话被跳过」也只能以哈希或数字存；
//   - 每次运行的标准输出、标准错误里搜：原话（整句、任意连续 6 个字、\uXXXX 全转义）、对话根目录、缓存目录、清单路径、
//     工作目录、会话号，都不许出现。路径去掉开头的「/」再搜。
// 格式写错时报错不含路径，见 owner-quote.exclude-list.acceptance.e2e.test.ts。
// 夹具摆法、子进程环境、工人要提供的参数见 owner-quote-role-test-fixture.ts。
import { readFileSync } from "node:fs";
import { join, relative } from "node:path";
import { afterAll, beforeAll, expect, it } from "vitest";
import { listCacheFiles, quoteWindows, removeWorkspace, unicodeEscape, type CliRun } from "./owner-quote-test-fixture.ts";
import {
  DAY_MS,
  FOUND,
  NOT_FOUND,
  ROLE_MARKER,
  createRoleWorkspace,
  daysAgo,
  probeOf,
  runSub,
  writeAgyConversation,
  writeClaudeConversation,
  writeExcludeList,
  type RoleWorkspace,
  type Verdict,
} from "./owner-quote-role-test-fixture.ts";

const Q = {
  roleClaude: "把所有对外接口的超时时间统一改成可以配置，默认值写进说明文档，改动范围列成清单发出来",
  roleAgy: "检查一遍日志里有没有打印完整的手机号和邮箱，有的话改成只显示前三位和后两位再输出",
  old: "年度报表的封面换成新的版式，标题居中加粗，副标题写上统计口径和数据截止的具体日期",
  excludedSession: "购物车里的商品超过三十天没结算就自动移到收藏夹，移动之前提前一天发消息提醒用户",
  excludedCwd: "退货申请提交以后先自动检查是否超过七天，超过的直接提示不符合条件，不用再转给人工",
  normal: "商品详情页的图片支持左右滑动切换，双击可以放大，放大以后再双击就恢复成原来的大小",
} as const;

const SESSION = {
  roleClaude: "1b3d5f7a-9c0e-4a24-8b6d-0f2a4c6e8a13",
  roleAgy: "3d5f7a9c-1e2a-4c46-9d8f-2b4c6e8a0c35",
  old: "5f7a9c1e-3a4c-4e68-a0b2-4d6e8a0c2e57",
  excludedSession: "7a9c1e3a-5c6e-4a8a-b2d4-6f8a0c2e4a79",
  excludedCwd: "9c1e3a5c-7e8a-4cac-84f6-8a0c2e4a6c91",
  normal: "0e2a4c6e-8a1c-4ece-96a8-0c2e4a6c8e02",
} as const;

const CWD = {
  roleClaude: "/tmp/shop-role/timeouts",
  old: "/tmp/shop-main",
  excludedSession: "/tmp/shop-main",
  excludedCwd: "/tmp/shop-old-roles/returns",
  normal: "/tmp/shop-main",
} as const;
const EXCLUDED_PREFIX = "/tmp/shop-old-roles";

interface RecordedRun {
  readonly what: string;
  readonly run: CliRun;
}

let ws: RoleWorkspace | undefined;
let excludeFile = "";
let now = 0;
let runsPromise: Promise<void> | undefined;
const runs: RecordedRun[] = [];
const verdicts: Record<string, Verdict> = {};

function workspace(): RoleWorkspace {
  if (ws === undefined) throw new Error("夹具没建好");
  return ws;
}

beforeAll(() => {
  now = Date.now();
  const w = createRoleWorkspace();
  ws = w;
  const recent = daysAgo(now, 0, 1);
  writeClaudeConversation(w, { sessionId: SESSION.roleClaude, cwd: CWD.roleClaude, turns: [{ text: `${ROLE_MARKER} timeout-fixer\n${Q.roleClaude}`, at: recent }] });
  writeAgyConversation(w, { sessionId: SESSION.roleAgy, turns: [{ text: `${ROLE_MARKER} log-auditor\n${Q.roleAgy}`, at: recent }] });
  writeClaudeConversation(w, { sessionId: SESSION.old, cwd: CWD.old, turns: [{ text: Q.old, at: daysAgo(now, 15) }] });
  writeClaudeConversation(w, { sessionId: SESSION.excludedSession, cwd: CWD.excludedSession, turns: [{ text: Q.excludedSession, at: recent }] });
  writeClaudeConversation(w, { sessionId: SESSION.excludedCwd, cwd: CWD.excludedCwd, turns: [{ text: Q.excludedCwd, at: recent }] });
  writeClaudeConversation(w, { sessionId: SESSION.normal, cwd: CWD.normal, turns: [{ text: Q.normal, at: recent }] });
  excludeFile = join(w.dir, "private-config", "exclude-list.txt");
  writeExcludeList(excludeFile, [`session ${SESSION.excludedSession}`, `cwd ${EXCLUDED_PREFIX}`]);
});

afterAll(() => {
  removeWorkspace(ws);
});

async function runCli(w: RoleWorkspace, what: string, sub: "update" | "check", stdin: string, args: readonly string[]): Promise<RecordedRun> {
  return { what, run: await runSub(w, sub, stdin, { args }) };
}

async function executeAllRuns(): Promise<void> {
  const w = workspace();
  const nowIso = new Date(now).toISOString();
  const base = ["--days", "14", "--now", nowIso, "--exclude-file", excludeFile];
  const days30 = ["--days", "30", "--now", nowIso, "--exclude-file", excludeFile];
  const shifted = ["--now", new Date(now + 2 * DAY_MS).toISOString(), "--exclude-file", excludeFile];

  runs.push(await runCli(w, "update 冷建", "update", "", base));
  runs.push(await runCli(w, "update 热建", "update", "", base));

  const [quoteChecks, old30Check] = await Promise.all([
    Promise.all(
      Object.entries(Q).map(async ([key, quote]) => ({
        key,
        recorded: await runCli(w, `check ${key}`, "check", probeOf(quote), base),
      })),
    ),
    runCli(w, "check old（--days 30）", "check", probeOf(Q.old), days30),
  ]);
  for (const { key, recorded } of quoteChecks) {
    runs.push(recorded);
    verdicts[key] = { exitCode: recorded.run.exitCode, matched: recorded.run.stdout.includes('"matched":true') };
  }
  runs.push(old30Check);

  runs.push(await runCli(w, "update（--now 往后拨 2 天）", "update", "", shifted));
  runs.push(await runCli(w, "check normal（--now 往后拨 2 天）", "check", probeOf(Q.normal), shifted));
}

async function ensureRuns(): Promise<void> {
  runsPromise ??= executeAllRuns();
  await runsPromise;
}

const HAN_RE = /\p{Script=Han}/u;

function utf16le(text: string): Buffer {
  return Buffer.from(text, "utf16le");
}

function quoteNeedles(quote: string): { readonly what: string; readonly bytes: Buffer }[] {
  return quoteWindows(quote).flatMap((piece) => [
    { what: `${JSON.stringify(piece)}（UTF-8）`, bytes: Buffer.from(piece, "utf8") },
    { what: `${JSON.stringify(piece)}（JSON 转义）`, bytes: Buffer.from(JSON.stringify(piece).slice(1, -1), "utf8") },
    { what: `${JSON.stringify(piece)}（\\uxxxx）`, bytes: Buffer.from(unicodeEscape(piece, false), "utf8") },
    { what: `${JSON.stringify(piece)}（\\uXXXX）`, bytes: Buffer.from(unicodeEscape(piece, true), "utf8") },
    { what: `${JSON.stringify(piece)}（UTF-16LE）`, bytes: utf16le(piece) },
  ]);
}

function stripLeadingSlash(path: string): string {
  return path.replace(/^\/+/u, "");
}

/** 会话号、工作目录、清单路径、对话根目录、缓存目录（去掉开头的「/」）。 */
function locationStrings(w: RoleWorkspace): { readonly what: string; readonly text: string }[] {
  return [
    ...Object.entries(SESSION).map(([k, v]) => ({ what: `会话号 ${k}`, text: v })),
    ...[...new Set([...Object.values(CWD), EXCLUDED_PREFIX])].map((v) => ({ what: `工作目录 ${v}`, text: stripLeadingSlash(v) })),
    { what: "清单路径", text: stripLeadingSlash(excludeFile) },
    { what: "Claude Code 对话根目录", text: stripLeadingSlash(w.claudeRoot) },
    { what: "agy 对话根目录", text: stripLeadingSlash(w.agyRoot) },
    { what: "缓存目录", text: stripLeadingSlash(w.cacheDir) },
  ];
}

it("第 5 条：前提——新功能都用上时 update 都退出 0；角色对话、15 天前、清单排除的原话查不到，普通对话的查得到；--days 30 时 15 天前的查得到", async () => {
  await ensureRuns();
  expect({
    updates: runs.filter((r) => r.what.startsWith("update")).map((r) => r.run.exitCode),
    verdicts,
    old30: runs.find((r) => r.what === "check old（--days 30）")?.run.exitCode,
    normalShifted: runs.find((r) => r.what === "check normal（--now 往后拨 2 天）")?.run.exitCode,
  }).toEqual({
    updates: [0, 0, 0],
    verdicts: {
      roleClaude: NOT_FOUND,
      roleAgy: NOT_FOUND,
      old: NOT_FOUND,
      excludedSession: NOT_FOUND,
      excludedCwd: NOT_FOUND,
      normal: FOUND,
    },
    old30: 1,
    normalShifted: 1,
  });
});

it("第 5 条：缓存目录任何文件里都搜不到这些对话的原话及其中任意连续 6 个字，也搜不到会话号、工作目录、清单路径、对话根目录", async () => {
  await ensureRuns();
  const w = workspace();
  const files = listCacheFiles(w.cacheDir).map((path) => ({ rel: relative(w.cacheDir, path), bytes: readFileSync(path) }));
  expect(files.reduce((sum, f) => sum + f.bytes.length, 0)).toBeGreaterThan(0);
  const needles = [
    ...Object.values(Q).flatMap(quoteNeedles),
    ...locationStrings(w)
      .filter((loc) => !loc.what.startsWith("缓存目录"))
      .flatMap((loc) => [
        { what: `${loc.what}（UTF-8）`, bytes: Buffer.from(loc.text, "utf8") },
        { what: `${loc.what}（UTF-16LE）`, bytes: utf16le(loc.text) },
      ]),
  ];
  const leaks = files.flatMap((f) => needles.filter((n) => f.bytes.includes(n.bytes)).map((n) => `${f.rel}：${n.what}`));
  expect(leaks).toEqual([]);
});

it("第 5 条：每次 update、check 的标准输出和标准错误里都没有原话、对话根目录、缓存目录、清单路径、工作目录和会话号", async () => {
  await ensureRuns();
  const w = workspace();
  const needles = [
    ...Object.values(Q).flatMap((quote) => [
      ...(HAN_RE.test(quote) ? quoteWindows(quote) : [quote]).map((piece) => ({ what: `原话 ${JSON.stringify(piece)}`, text: piece })),
      { what: `原话（\\uxxxx）${quote.slice(0, 6)}`, text: unicodeEscape(quote, false) },
      { what: `原话（\\uXXXX）${quote.slice(0, 6)}`, text: unicodeEscape(quote, true) },
    ]),
    ...locationStrings(w),
  ];
  expect(runs.map(({ what, run }) => ({ what, ranNormally: (run.exitCode === 0 || run.exitCode === 1) && run.stdout.trim().split("\n").length === 1 }))).toEqual(
    runs.map(({ what }) => ({ what, ranNormally: true })),
  );
  expect(runs.length).toBe(11);
  const leaks = runs.flatMap(({ what, run }) =>
    [
      { name: "stdout", text: run.stdout },
      { name: "stderr", text: run.stderr },
    ].flatMap((s) => needles.filter((n) => s.text.includes(n.text)).map((n) => `${what} ${s.name}：${n.what}`)),
  );
  expect(leaks).toEqual([]);
});
