// 真起 `node owner-quote.ts` 只测进程边界：参数、标准输入、退出码、两路输出，以及它写下的缓存。
// 规则本身在各份 *.integration.test.ts 里测（同一个入口，在测试进程里直接调）。
import { copyFileSync, mkdirSync, rmSync, truncateSync, writeFileSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { resolveNonShimGitBinary } from "@orca-board/leak-scan";
import { afterAll, beforeEach, expect, it } from "vitest";
import { cleanupGuardTempDirs } from "../../testing/real-program-guard/guard-workspace.ts";
import { N, Q, createPublicMainWorkspace, leaksIn, leaksInFiles, snapshotFiles, writtenFilesSince } from "./owner-quote-public-main-test-fixture.ts";
import { DAY_MS, ROLE_MARKER, fakeQuote, writeClaudeConversation, writeExcludeList } from "./owner-quote-role-test-fixture.ts";
import {
  OWNER,
  cacheLeaks,
  check,
  createWorkspace,
  outputLeaks,
  ownerMessagesOf,
  parseCheck,
  parseUpdate,
  probeOf,
  runProcess,
  runSub,
  update,
  type CliRun,
  type Workspace,
} from "./owner-quote-test-fixture.ts";

const run = runProcess;
let ws: Workspace;

beforeEach(async () => {
  ws = await createWorkspace();
});

afterAll(cleanupGuardTempDirs);

const writeListElsewhere = (lines: readonly string[]): string => writeExcludeList(join(ws.dir, "elsewhere", "my-exclude.txt"), lines);

it("update 冷建、热建退出 0，check 查到退出 1、查不到退出 0；各只输出一行 JSON，输出和缓存里没有原话和路径", async () => {
  const cold = await runSub(ws, "update", "", { run });
  const excludeFile = writeListElsewhere(["# 没有要排除的"]);
  const warm = await runSub(ws, "update", "", { run, args: ["--exclude-file", excludeFile] });
  const hit = await runSub(ws, "check", probeOf(OWNER.zhCard), { run });
  const miss = await runSub(ws, "check", "今天天气不错，我们去公园散步吧", { run });
  const runs = [cold, warm, hit, miss];
  expect(runs.map((r) => r.exitCode)).toEqual([0, 0, 1, 0]);
  expect([parseUpdate(cold).files, parseUpdate(warm)]).toEqual([2, { files: 2, bytesRead: 0 }]);
  expect(parseUpdate(cold).bytesRead).toBeGreaterThan(0);
  expect([parseCheck(hit), parseCheck(miss)]).toMatchObject([{ matched: true, mode: "prose" }, { matched: false, mode: null }]);
  const places = [ws.claudeRoot, ws.agyRoot, excludeFile];
  expect(cacheLeaks(ws.cacheDir, ownerMessagesOf(ws), places)).toEqual([]);
  expect(outputLeaks(runs, ownerMessagesOf(ws), [...places, ws.cacheDir])).toEqual([]);
});

it("--exclude-file、--days、--now 接得上，用上它们也不漏", async () => {
  const now = Date.now();
  const plant = (name: string, sessionId: string, ageMs: number, cwd = "/tmp/e2e-window", marker = ""): void => {
    writeClaudeConversation(ws.claudeRoot, { sessionId, cwd, turns: [{ text: `${marker}${fakeQuote(name)}`, at: now - ageMs }] });
  };
  plant("角色", "e2e-session-role", DAY_MS, "/tmp/e2e-role", `${ROLE_MARKER} fixer\n`);
  plant("按目录排除", "e2e-session-by-cwd", DAY_MS, "/tmp/e2e-old-roles/returns");
  plant("被排除", "e2e-session-excluded", DAY_MS);
  plant("15 天前", "e2e-session-old", 15 * DAY_MS);
  plant("13 天前", "e2e-session-recent", 13 * DAY_MS);
  const excludeFile = writeListElsewhere(["session e2e-session-excluded", "cwd /tmp/e2e-old-roles"]);
  const checkRun = (name: string, args: readonly string[]): Promise<CliRun> => runSub(ws, "check", probeOf(fakeQuote(name)), { run, args: ["--exclude-file", excludeFile, ...args] });
  const runs = [
    await checkRun("被排除", []),
    await checkRun("15 天前", ["--days", "30"]),
    await checkRun("13 天前", []),
    await checkRun("13 天前", ["--now", new Date(now + 2 * DAY_MS).toISOString()]),
  ];
  expect(runs.map((r) => parseCheck(r).matched)).toEqual([false, true, true, false]);
  const quotes = ["角色", "按目录排除", "被排除", "15 天前", "13 天前"].map(fakeQuote);
  const places = [excludeFile, "e2e-session-", "/tmp/e2e-", ws.claudeRoot, ws.agyRoot];
  expect([...cacheLeaks(ws.cacheDir, quotes, places), ...outputLeaks(runs, quotes, [...places, ws.cacheDir])]).toEqual([]);
});

it("--repo（相对路径）、--remote 接得上：公开过的放过，没公开的照拦；输出和写下的文件里没有原话、公开文字、文件名和仓库路径", async () => {
  const realGit = resolveNonShimGitBinary("git", process.env);
  const fixture = await createPublicMainWorkspace(ws, realGit);
  const pickyGit = join(ws.dir, "git-needs-env");
  writeFileSync(pickyGit, `#!/bin/sh\n[ "$GIT_CONFIG_GLOBAL" = /dev/null ] || exit 1\nexec '${realGit}' "$@"\n`, { mode: 0o755 });
  const target: Workspace = { ...fixture.ws, env: { ...fixture.ws.env, ORCA_BOARD_REAL_GIT: pickyGit } };
  const before = snapshotFiles(ws.dir);
  const args = ["--repo", relative(ws.dir, fixture.repoDir)];
  const runs = [
    await runSub(target, "check", Q, { run, args }),
    await runSub(target, "check", N, { run, args }),
    await runSub(target, "check", Q, { run, args: [...args, "--remote", "mirror"] }),
    await runSub(target, "check", Q, { run }),
  ];
  expect(runs.map((r) => parseCheck(r).matched)).toEqual([false, true, true, true]);
  const places = [fixture.repoDir, fixture.remoteDir, fixture.conversationFile, ws.dir, process.cwd()];
  const written = writtenFilesSince(ws.dir, before, ["remote.git"]);
  expect(written.length).toBeGreaterThan(0);
  expect(leaksInFiles(written, places)).toEqual([]);
  expect(runs.flatMap((r) => leaksIn(`${r.stdout}\n${r.stderr}`, places))).toEqual([]);
});

it("不认识的子命令、缓存目录建不起来、默认位置的清单写错都退出 2，不当成没查到；只报错误码", async () => {
  const blocker = join(ws.dir, "blocker");
  writeFileSync(blocker, "不是目录\n");
  const text = probeOf(OWNER.zhCard);
  const blocked = { run, cacheDir: join(blocker, "cache") };
  const runs = [await runSub(ws, "inspect", text, { run }), await runSub(ws, "update", "", blocked), await runSub(ws, "check", text, blocked)];
  writeExcludeList(ws.defaultExcludeFile, ["workdir /tmp/some-private-place"]);
  runs.push(await runSub(ws, "check", text, { run }));
  const reasons = ["unknown_subcommand", "cache_dir_unavailable (ENOTDIR)", "cache_dir_unavailable (ENOTDIR)", "exclude_list_invalid"];
  expect(runs).toEqual(reasons.map((reason) => ({ exitCode: 2, stdout: "", stderr: `owner-quote: ${reason}\n` })));
});

it("不带位置参数时读默认位置的对话、写默认位置的缓存；标准输入很长时末尾的原话也查得到；update 也认 --exclude-file，写错照样退出 2", async () => {
  const conversation = join(ws.dir, "home", ".claude", "projects", "-repo", "s1.jsonl");
  mkdirSync(dirname(conversation), { recursive: true });
  copyFileSync(ws.claudeFile, conversation);
  expect(parseCheck(await run(ws, ["check"], probeOf(OWNER.zhCard))).matched).toBe(true);
  expect(parseCheck(await run(ws, ["check"], `${" ".repeat(300_000)}${probeOf(OWNER.zhCard)}`)).matched, "标准输入分几块到").toBe(true);
  expect(cacheLeaks(join(ws.dir, "xdg-cache"), ownerMessagesOf(ws), [conversation])).toEqual([]);
  const badList = writeListElsewhere(["workdir /tmp/some-private-place"]);
  expect(await run(ws, ["update", "--exclude-file", badList], "")).toEqual({ exitCode: 2, stdout: "", stderr: "owner-quote: exclude_list_invalid\n" });
});

it("缓存被乱写后直接 check、被截断后先 update 再 check，都能重建，判得跟新建的一样", async () => {
  const db = join(ws.cacheDir, "owner-quote.sqlite");
  const text = probeOf(OWNER.zhMoney);
  const fresh = await check(ws, text);
  rmSync(`${db}-wal`, { force: true });
  writeFileSync(db, Buffer.alloc(4096, 0x5a));
  expect(await check(ws, text, { run })).toEqual(fresh);
  truncateSync(db, 5000);
  expect((await update(ws, { run })).files).toBe(2);
  expect(await check(ws, text, { run })).toEqual(fresh);
});
