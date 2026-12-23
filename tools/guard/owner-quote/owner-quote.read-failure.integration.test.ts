// 对话打得开、读到一半才出错（磁盘坏、网络盘断开）：退出 2，不当成没查到。换掉 readSync 来造，权限造不出这种。
import { appendFileSync } from "node:fs";
import { afterAll, beforeEach, expect, it, vi } from "vitest";
import { cleanupGuardTempDirs } from "../../testing/real-program-guard/guard-workspace.ts";
import { fakeQuote, writeExcludeList } from "./owner-quote-role-test-fixture.ts";
import { OWNER, check, claudeOwnerLine, createWorkspace, probeOf, runSub, type Workspace } from "./owner-quote-test-fixture.ts";

const disk = vi.hoisted(() => ({ broken: false }));

vi.mock("node:fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs")>();
  const readSync = (...args: Parameters<typeof actual.readSync>): number => {
    if (disk.broken) throw Object.assign(new Error("读 /tmp/unique-secret-path 时出错"), { code: "EIO" });
    return actual.readSync(...args);
  };
  return { ...actual, readSync };
});

let ws: Workspace;

beforeEach(async () => {
  disk.broken = false;
  const base = await createWorkspace();
  // 指定 git 位置：不指定的话，找真 git 也要读文件，会先在那里出错。
  ws = { ...base, env: { ...base.env, ORCA_BOARD_REAL_GIT: "git" } };
});

afterAll(cleanupGuardTempDirs);

const FAILED = { exitCode: 2, stdout: "", stderr: "owner-quote: transcript_unreadable (EIO)\n" };

it("头一次读对话时读到一半出错：update、check 都退出 2；好了以后照常查得到", async () => {
  disk.broken = true;
  expect([await runSub(ws, "check", probeOf(OWNER.zhCard)), await runSub(ws, "update", "")]).toEqual([FAILED, FAILED]);
  disk.broken = false;
  expect((await check(ws, probeOf(OWNER.zhCard))).matched).toBe(true);
});

it("已入库的对话，换了清单要重看开头时读出错：退出 2，不当成这份不存在", async () => {
  expect((await check(ws, probeOf(OWNER.zhCard))).matched).toBe(true);
  writeExcludeList(ws.defaultExcludeFile, ["cwd /tmp/somewhere-else"]);
  disk.broken = true;
  expect(await runSub(ws, "check", probeOf(OWNER.zhCard))).toEqual(FAILED);
});

it("已入库的对话追加了新话、接着读时出错：退出 2，不当成没变；好了以后新话查得到", async () => {
  expect((await check(ws, probeOf(OWNER.zhCard))).matched).toBe(true);
  appendFileSync(ws.claudeFile, claudeOwnerLine(fakeQuote("追加的")));
  disk.broken = true;
  expect(await runSub(ws, "check", probeOf(fakeQuote("追加的")))).toEqual(FAILED);
  disk.broken = false;
  expect((await check(ws, probeOf(fakeQuote("追加的")))).matched).toBe(true);
});
