// 预写测试没盖到的：查单子一直不回时按时收场、目录没权限读、记录坏了、查单子抛错、带控制字符的文件名。
import { chmod, mkdir, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { runScriptAudit, type ScriptAuditOptions, type ScriptAuditResult } from "../audit-scripts.ts";
import { scanScripts } from "./script-audit-scan.ts";
import { createAuditSandbox, day, linesAbout, markedScript, script, snapshot, type AuditSandbox } from "./script-audit.acceptance-test-fixture.ts";

const openControl = vi.hoisted((): { hook: ((path: string) => Error | undefined) | undefined } => ({
  hook: undefined,
}));

vi.mock("node:fs/promises", async (importOriginal) => {
  const actual: typeof import("node:fs/promises") = await importOriginal();
  const open: typeof actual.open = async (...args) => {
    const injected = openControl.hook?.(String(args[0]));
    if (injected !== undefined) throw injected;
    return actual.open(...args);
  };
  return { ...actual, open };
});

const IS_ROOT = typeof process.getuid === "function" && process.getuid() === 0;

let box: AuditSandbox;

beforeEach(async () => {
  box = await createAuditSandbox();
  await box.configure('directories = ["~/scripts"]');
  await box.write("scripts/tool.sh", markedScript(11, "echo 1"));
});

afterEach(async () => {
  openControl.hook = undefined;
  vi.useRealTimers();
  await chmod(join(box.homeDir, "scripts"), 0o700);
  await box.cleanup();
});

function audit(overrides: Partial<ScriptAuditOptions>): Promise<ScriptAuditResult> {
  return runScriptAudit({
    weekly: true,
    env: box.env,
    homeDir: box.homeDir,
    now: day(0),
    lookupIssue: () => Promise.resolve({ kind: "open", title: "没关的单" }),
    ...overrides,
  });
}

it("每周那次：查单子一直不回，到点收场、说明没查完，不写任何文件；下次照查", async () => {
  await audit({});
  const recorded = await snapshot(box.root);
  const stuck = await audit({ now: day(8), timeLimitMs: 50, lookupIssue: () => new Promise(() => undefined) });
  expect(stuck.exitCode).toBe(1);
  expect(stuck.output).toContain("没查完");
  expect(await snapshot(box.root)).toEqual(recorded);
  expect((await audit({ now: day(8) })).output).toContain("完整结果");
});

it("目录存在但没权限读：说清是哪个，退出码 1，好的目录照查（root 不受权限限制，照常查到）", async () => {
  await box.configure('directories = ["~/scripts", "~/bin"]');
  await box.write("bin/plain.sh", script("echo hi"));
  await chmod(join(box.homeDir, "scripts"), 0o000);
  const result = await audit({ weekly: false });
  expect(result.exitCode).toBe(IS_ROOT ? 0 : 1);
  expect(/scripts 读不了/u.test(result.output)).toBe(!IS_ROOT);
  expect(linesAbout(result.output, "bin/plain.sh")).toHaveLength(1);
});

it("目录读不了（软链接绕圈，root 也读不了）：手动跑退出码 1；每周那次不更新记录", async () => {
  await symlink(join(box.homeDir, "loop"), join(box.homeDir, "loop"));
  await box.configure('directories = ["~/loop", "~/scripts"]');
  const manual = await audit({ weekly: false });
  expect(manual.exitCode).toBe(1);
  expect(manual.output).toMatch(/loop 读不了/u);
  expect((await audit({})).output).toMatch(/loop 读不了/u);
  expect(await snapshot(box.stateDir)).toEqual([]);
});

it("记录文件坏了：写明没有上次记录，每周那次照查并换成好的", async () => {
  await audit({});
  const recordFile = join(box.stateDir, "script-audit-record.json");
  await writeFile(recordFile, "{ 坏了");
  expect((await audit({ now: day(1) })).output).toContain("没有上次记录");
  expect((await audit({ now: day(2) })).output).toBe("");
});

it("查单子抛错算没核到，不算整个盘点出错", async () => {
  const result = await audit({ weekly: false, lookupIssue: () => Promise.reject(new Error("gh 未登录\n第二行")) });
  expect(result.exitCode).toBe(0);
  expect(linesAbout(result.output, "scripts/tool.sh")).toEqual([expect.stringMatching(/#11 没核到.*gh 未登录.*第二行/u)]);
});

it("文件名里带换行，还是一个脚本一行", async () => {
  await box.write("scripts/two\nlines.sh", script("echo hi"));
  expect(linesAbout((await audit({ weekly: false })).output, "scripts/two?lines.sh")).toHaveLength(1);
});

it("最后一行没换行符也算一行：补上换行符算改过、行数没变", async () => {
  await writeFile(join(box.homeDir, "scripts/tool.sh"), markedScript(11, "echo 1").trimEnd());
  await audit({});
  await box.write("scripts/tool.sh", markedScript(11, "echo 1"));
  expect((await audit({ weekly: false, now: day(1) })).output).toContain("改过（行数没变）");
});

it("每周那次默认时限是 25 秒：差 1 毫秒未超时，满 25 秒按时收场", async () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  let settled = false;
  const pending = audit({ lookupIssue: () => new Promise(() => undefined) }).then((res) => {
    settled = true;
    return res;
  });
  await vi.advanceTimersByTimeAsync(24_999);
  expect(settled).toBe(false);
  await vi.advanceTimersByTimeAsync(1);
  const result = await pending;
  expect(result.exitCode).toBe(1);
  expect(result.timedOut).toBe(true);
  expect(result.output).toContain("超过 25 秒没查完");
});

it("上次检查时间在将来（时钟往回拨过）也算到期，立刻重查", async () => {
  await audit({ now: day(10) });
  const result = await audit({ now: day(0) });
  expect(result.exitCode).toBe(0);
  expect(result.output).toContain("完整结果");
});

it("记录里有未满 7 天的上次检查、但提过没配时，配好后下一次立刻查", async () => {
  await mkdir(box.stateDir, { recursive: true });
  const recordFile = join(box.stateDir, "script-audit-record.json");
  await writeFile(
    recordFile,
    JSON.stringify({
      version: 1,
      lastAudit: { at: day(0).toISOString(), scripts: {} },
      noticeAt: day(1).toISOString(),
    }),
  );
  const result = await audit({ now: day(2) });
  expect(result.exitCode).toBe(0);
  expect(result.output).toContain("完整结果");
});

it("扫描过程中文件消失（ENOENT）不算出错，其它读取错误照常记录", async () => {
  await box.write("scripts/gone.sh", script("echo gone"));
  await box.write("scripts/broken.sh", script("echo broken"));
  openControl.hook = (filePath) => {
    if (filePath.endsWith("gone.sh")) return Object.assign(new Error("gone"), { code: "ENOENT" });
    if (filePath.endsWith("broken.sh")) return Object.assign(new Error("io boom"), { code: "EIO" });
    return undefined;
  };
  const scan = await scanScripts(
    { directories: [join(box.homeDir, "scripts")], exclude: [] },
    new AbortController().signal,
  );
  expect(scan.errors).toHaveLength(1);
  expect(scan.errors[0]).toContain("broken.sh");
  expect(scan.errors[0]).not.toContain("gone.sh");
});
