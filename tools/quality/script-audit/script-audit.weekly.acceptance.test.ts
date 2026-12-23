// #1208 验收预写：负责人留言二.4 的 --weekly、二.5、二.6，和「怎么算成功」第 4 条里「第 6 天不跑，满 7 天跑」。
import { stat } from "node:fs/promises";
import { basename, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createAuditSandbox, day, linesAbout, markedScript, script, snapshot, type AuditResult, type AuditSandbox } from "./script-audit.acceptance-test-fixture.ts";

const MINUTE_MS = 60_000;
const CONFIG = 'directories = ["~/scripts"]';

let box: AuditSandbox;

beforeEach(async () => {
  box = await createAuditSandbox();
  await box.write("scripts/plain.sh", script("echo hi"));
});

afterEach(async () => {
  await box.cleanup();
});

function weekly(now: Date): Promise<AuditResult> {
  return box.run({ weekly: true, now });
}

/** 「各类几个」：没有记号 3、没有记号：3 个、3 个没有记号都认。 */
function countOf(reason: string, count: number): RegExp {
  return new RegExp(`${reason}\\D{0,4}${String(count)}(?!\\d)|(?<!\\d)${String(count)}\\s*个\\D{0,6}${reason}`, "u");
}

describe("#1208 怎么算成功第 4 条、留言二.4：满 7 天才查（埋错：去掉 7 天判断）", () => {
  beforeEach(() => box.configure(CONFIG));

  it("第 6 天、差 1 毫秒满 7 天都不查也不出声，不动记录；满 7 天就查", async () => {
    await box.write("scripts/marked.sh", markedScript(11));
    expect((await weekly(day(0))).output).not.toBe("");
    const recorded = await snapshot(box.stateDir);
    const queries = box.queriedIssues.length;
    for (const now of [day(6), day(7, -1)]) {
      expect(await weekly(now)).toEqual({ exitCode: 0, output: "" });
    }
    expect(box.queriedIssues).toHaveLength(queries);
    expect(await snapshot(box.stateDir)).toEqual(recorded);
    expect((await weekly(day(7))).output).toContain("没有记号");
  });

  it("查完重新计 7 天；中间手动跑不影响", async () => {
    await weekly(day(0));
    await box.run({ now: day(3) });
    expect((await weekly(day(8))).output).not.toBe("");
    expect((await weekly(day(14))).output).toBe("");
    expect((await weekly(day(15))).output).not.toBe("");
  });

  it("查完更新记录：下一周只跟这一周比", async () => {
    await box.write("scripts/tool.sh", markedScript(11, "echo 1"));
    await weekly(day(0));
    await box.write("scripts/tool.sh", markedScript(11, "echo 1", "echo 2"));
    expect((await weekly(day(7))).output).toMatch(countOf("改过", 1));
    expect(linesAbout((await box.run({ now: day(8) })).output, "scripts/tool.sh")).toEqual([]);
  });
});

describe("#1208 留言二.4：每周那次的输出、记录和结果", () => {
  beforeEach(() => box.configure(CONFIG));

  it("屏幕只说各类几个、完整结果在哪，不逐个列；完整结果存在状态目录里", async () => {
    for (const name of ["two", "three"]) await box.write(`scripts/${name}.sh`, script("echo hi"));
    await box.write("scripts/closed.sh", markedScript(12));
    const { output, exitCode } = await box.run({ weekly: true, issues: { 12: { kind: "closed", title: "关了" } } });
    expect(exitCode).toBe(0);
    expect(output).toMatch(countOf("没有记号", 3));
    expect(output).toMatch(countOf("已关闭", 1));
    const paths = ["plain", "two", "three", "closed"].map((name) => `scripts/${name}.sh`);
    expect(paths.filter((path) => output.includes(path))).toEqual([]);

    const full = (await snapshot(box.stateDir)).filter((file) => output.includes(basename(file.path)));
    expect(full).toHaveLength(1);
    const text = full[0]?.content ?? "";
    expect(linesAbout(text, "scripts/plain.sh")).toEqual([expect.stringContaining("没有记号")]);
    expect(linesAbout(text, "scripts/closed.sh")).toEqual([expect.stringContaining("#12 已关闭")]);
  });

  it("只写状态目录，文件权限只给自己；更新时换新文件（原子写入），不留半成品", async () => {
    await weekly(day(0));
    const first = await snapshot(box.stateDir);
    expect(first.length).toBeGreaterThan(0);
    expect(first.filter((file) => (file.mode & 0o077) !== 0)).toEqual([]);

    await box.write("scripts/later.sh", script("echo hi"));
    const others = async (): Promise<readonly string[]> =>
      (await snapshot(box.root)).map((file) => file.path).filter((path) => !path.startsWith("xdg-state/orca-board/"));
    const before = await others();
    await weekly(day(7));
    const second = await snapshot(box.stateDir);
    expect(await others()).toEqual(before);
    expect(second.filter((file) => (file.mode & 0o077) !== 0)).toEqual([]);
    const rewrittenInPlace = second.filter((file) => {
      const old = first.find((entry) => entry.path === file.path);
      return old !== undefined && old.content !== file.content && old.inode === file.inode;
    });
    expect(rewrittenInPlace).toEqual([]);
    expect(second.filter((file) => /\.(?:tmp|partial)|tmp-/u.test(file.path))).toEqual([]);
  });

  it("没设 XDG_STATE_HOME 时记录放 ~/.local/state/orca-board/，不跟 ORCA_HOME", async () => {
    const orcaHome = join(box.root, "orca-home");
    await box.write(".config/orca-board/script-audit.toml", `${CONFIG}\n`);
    const env = { HOME: box.homeDir, ORCA_HOME: orcaHome };
    await box.run({ weekly: true, env });
    expect(await snapshot(join(box.homeDir, ".local/state/orca-board"))).not.toEqual([]);
    await expect(stat(orcaHome)).rejects.toThrow("ENOENT");
    expect((await box.run({ weekly: true, env, now: day(6) })).output).toBe("");
  });
});

describe("#1208 留言二.5：每周那次没配目录", () => {
  it("提一次没配、没查，满 7 天才再提", async () => {
    const first = await weekly(day(0));
    expect(first.exitCode).toBe(0);
    expect(first.output).toContain("没配");
    expect(first.output).toContain("没查");
    expect(await weekly(day(6))).toEqual({ exitCode: 0, output: "" });
    expect((await weekly(day(7))).output).toContain("没配");
  });

  it("提过以后配好了，下一次就查，不用再等 7 天；查完照常 7 天一次", async () => {
    await weekly(day(0));
    await box.configure(CONFIG);
    expect((await weekly(day(1))).output).toContain("没有记号");
    expect((await weekly(day(2))).output).toBe("");
    expect((await weekly(day(8))).output).toContain("没有记号");
  });
});

describe("#1208 留言二.6：每周那次出错不更新记录", () => {
  it.each([
    { name: "配置坏了", broken: "directories = [", hint: "script-audit.toml" },
    { name: "有一个目录不存在", broken: 'directories = ["~/scripts", "~/missing-dir"]', hint: "missing-dir" },
  ])("$name：写清哪里错；改好后马上就查，仍跟出错前的记录比", async ({ broken, hint }) => {
    await box.configure(CONFIG);
    await box.write("scripts/tool.sh", markedScript(11, "echo 1"));
    await weekly(day(0));
    await box.write("scripts/tool.sh", markedScript(11, "echo 1", "echo 2"));
    await box.configure(broken);
    expect((await weekly(day(8))).output).toContain(hint);
    await box.configure(CONFIG);
    expect((await weekly(day(8, MINUTE_MS))).output).toMatch(countOf("改过", 1));
  });
});
