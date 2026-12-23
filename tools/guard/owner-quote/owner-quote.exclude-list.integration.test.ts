// 本机排除清单：写了会话号、工作目录前缀的对话不收；清单坏了、读不了就报错退出，不当成没有清单。
import { chmodSync, mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { afterAll, beforeAll, expect, it } from "vitest";
import { cleanupGuardTempDirs } from "../../testing/real-program-guard/guard-workspace.ts";
import { createWorkspace, foundAmong, outputLeaks, runSub, update, type Workspace } from "./owner-quote-test-fixture.ts";
import { fakeQuote, writeAgyConversation, writeClaudeConversation, writeExcludeList } from "./owner-quote-role-test-fixture.ts";

const ROLE_PREFIX = "/tmp/role-worktrees";

/** 每份对话一句话，名字就是这句话的名字；「记录里的会话号跟文件名不同」那份两个号都能用来排除。 */
const CLAUDE = [
  { name: "主仓库会话", sessionId: "claude-main", cwd: "/tmp/main-repo" },
  { name: "主仓库另一个会话", sessionId: "claude-other", cwd: "/tmp/main-repo" },
  { name: "前缀下一层", sessionId: "claude-alpha", cwd: `${ROLE_PREFIX}/alpha` },
  { name: "前缀下两层", sessionId: "claude-beta", cwd: `${ROLE_PREFIX}/beta/sub` },
  { name: "会话号不同名", sessionId: "claude-file-name", recordSessionId: "claude-in-record", cwd: "/tmp/main-repo" },
] as const;
const AGY = [
  { name: "agy 会话", sessionId: "agy-main" },
  { name: "agy 另一个会话", sessionId: "agy-other" },
] as const;
const ALL = [...CLAUDE, ...AGY].map((c) => c.name);

let ws: Workspace;

beforeAll(async () => {
  ws = await createWorkspace();
  const turnsOf = (name: string): { text: string; at: number }[] => [{ text: fakeQuote(name), at: Date.now() - 3_600_000 }];
  for (const { name, ...spec } of CLAUDE) writeClaudeConversation(ws.claudeRoot, { ...spec, turns: turnsOf(name) });
  for (const { name, ...spec } of AGY) writeAgyConversation(ws.agyRoot, { ...spec, turns: turnsOf(name) });
});

afterAll(cleanupGuardTempDirs);

const LISTS: readonly { readonly label: string; readonly lines: readonly string[]; readonly hidden: readonly string[] }[] = [
  { label: "空文件", lines: [], hidden: [] },
  { label: "Claude Code 会话号", lines: ["session claude-main"], hidden: ["主仓库会话"] },
  { label: "agy 对话号", lines: ["session agy-main"], hidden: ["agy 会话"] },
  { label: "工作目录前缀", lines: [`cwd ${ROLE_PREFIX}`], hidden: ["前缀下一层", "前缀下两层"] },
  { label: "只在记录里的会话号", lines: ["session claude-in-record"], hidden: ["会话号不同名"] },
  { label: "只在文件名里的会话号", lines: ["session claude-file-name"], hidden: ["会话号不同名"] },
  { label: "会话号只写了一半", lines: ["session claude-mai"], hidden: [] },
  {
    label: "几种混写，夹空行和注释",
    lines: ["# 本机旧角色对话", "session claude-main", "", "  session agy-main  ", `cwd ${ROLE_PREFIX}/beta`],
    hidden: ["主仓库会话", "前缀下两层", "agy 会话"],
  },
];

it("清单不存在时每份对话都查得到；--exclude-file 指的文件不存在也一样，update 退出 0，两路输出都不带这个路径", async () => {
  expect(await foundAmong(ws, ALL, { cacheDir: join(ws.dir, "cache-none") })).toEqual(ALL);
  const missing = join(ws.dir, "never-written", "unique-secret-list.txt");
  const opts = { cacheDir: join(ws.dir, "cache-missing"), args: ["--exclude-file", missing] };
  const runs = [await runSub(ws, "update", "", opts), await runSub(ws, "check", "随便一句话", opts)];
  expect(runs.map((r) => [r.exitCode, r.stderr])).toEqual([[0, ""], [0, ""]]);
  expect(outputLeaks(runs, [], [missing, "unique-secret-list"])).toEqual([]);
  expect(await foundAmong(ws, ALL, opts)).toEqual(ALL);
});

it.each(LISTS)("清单写了「$label」：只有点到的对话查不到，放默认位置和用 --exclude-file 指都一样", async ({ label, lines, hidden }) => {
  const expected = ALL.filter((name) => !hidden.includes(name));
  const elsewhere = join(ws.dir, "elsewhere", `${label}.txt`);
  writeExcludeList(elsewhere, lines);
  expect(await foundAmong(ws, ALL, { cacheDir: join(ws.dir, `cache-explicit-${label}`), args: ["--exclude-file", elsewhere] })).toEqual(expected);

  const home = await createWorkspace();
  writeExcludeList(home.defaultExcludeFile, lines);
  const viaDefault: Workspace = { ...ws, env: home.env, cacheDir: join(home.dir, "cache") };
  expect(await foundAmong(viaDefault, ALL)).toEqual(expected);
});

it("已入库的对话后来加进清单，更新后不再命中；从清单里拿掉又查得到", async () => {
  const opts = { cacheDir: join(ws.dir, "cache-later"), args: ["--exclude-file", join(ws.dir, "later.txt")] };
  const steps = [];
  for (const lines of [[], ["session claude-main", "session agy-main"], [`cwd ${ROLE_PREFIX}`], []]) {
    writeExcludeList(join(ws.dir, "later.txt"), lines);
    await update(ws, opts);
    steps.push(await foundAmong(ws, ALL, opts));
  }
  expect(steps).toEqual([
    ALL,
    ALL.filter((name) => name !== "主仓库会话" && name !== "agy 会话"),
    ALL.filter((name) => !name.startsWith("前缀")),
    ALL,
  ]);
});

const SECRET_VALUE = `${ROLE_PREFIX}/gamma`;
const BAD_LISTS: readonly { readonly label: string; readonly plant: (file: string) => void; readonly stderr: string }[] = [
  { label: "不认识的关键字", plant: (f) => { writeExcludeList(f, ["session claude-main", `workdir ${SECRET_VALUE}`]); }, stderr: "exclude_list_invalid" },
  { label: "只有关键字没有值", plant: (f) => { writeExcludeList(f, [`cwd ${SECRET_VALUE}`, "session"]); }, stderr: "exclude_list_invalid" },
  { label: "不是 UTF-8", plant: (f) => { writeFileSync(f, Buffer.from([0x73, 0xff, 0xfe, 0x0a])); }, stderr: "exclude_list_invalid" },
  { label: "是个目录，读不了", plant: (f) => { mkdirSync(f); }, stderr: "exclude_list_unreadable (EISDIR)" },
  { label: "没有读权限", plant: (f) => { chmodSync(writeExcludeList(f, ["session claude-main"]), 0); }, stderr: "exclude_list_unreadable (EACCES)" },
];

it.each(BAD_LISTS)("清单$label：update、check 都退出 2，只报错误码，不带路径和清单内容", async ({ plant, stderr }) => {
  const fresh = await createWorkspace();
  mkdirSync(dirname(fresh.defaultExcludeFile), { recursive: true });
  plant(fresh.defaultExcludeFile);
  const runs = [await runSub(fresh, "update", ""), await runSub(fresh, "check", "随便一句话")];
  const failed = { exitCode: 2, stdout: "", stderr: `owner-quote: ${stderr}\n` };
  expect(runs).toEqual([failed, failed]);
});
