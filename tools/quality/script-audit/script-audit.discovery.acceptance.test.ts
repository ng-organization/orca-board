// #1208 验收预写：负责人留言二.1（本机配置）、二.2（哪些算脚本）、二.5 手动没配、二.6 手动出错。
import { symlink } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createAuditSandbox, linesAbout, script, type AuditSandbox } from "./script-audit.acceptance-test-fixture.ts";

const PLAIN = script("echo hi");

let box: AuditSandbox;

beforeEach(async () => {
  box = await createAuditSandbox();
});

afterEach(async () => {
  await box.cleanup();
});

function listed(paths: readonly string[], output: string): readonly string[] {
  return paths.filter((path) => linesAbout(output, path).length > 0);
}

describe("#1208 留言二.2：哪些算脚本", () => {
  beforeEach(() => box.configure('directories = ["~/scripts"]'));

  it("十二种扩展名，或第一行是 #! 的文件，子目录里的也找；别的不列", async () => {
    const scripts = ["sh", "bash", "zsh", "py", "ts", "mts", "cts", "js", "mjs", "cjs", "rb", "pl"].map((ext) => `scripts/by-ext/task.${ext}`);
    const shebang = ["scripts/tool", "scripts/deep/er/tool2"];
    const others = ["scripts/notes.md", "scripts/data.json", "scripts/view.tsx", "scripts/plain-text"];
    for (const path of scripts) await box.write(path, "echo hi\n");
    for (const path of shebang) await box.write(path, PLAIN);
    for (const path of others) await box.write(path, "第一行\n#!/usr/bin/env bash\n");
    const { output } = await box.run();
    expect(listed([...scripts, ...shebang, ...others], output)).toEqual([...scripts, ...shebang]);
  });

  it("跳过 node_modules、.git、__pycache__、.venv", async () => {
    const skipped = ["node_modules/a.js", ".git/hooks/pre-commit", "__pycache__/b.py", ".venv/bin/c.py", "sub/node_modules/d.js"].map((path) => `scripts/${path}`);
    for (const path of [...skipped, "scripts/kept.sh"]) await box.write(path, PLAIN);
    const { output } = await box.run();
    expect(listed([...skipped, "scripts/kept.sh"], output)).toEqual(["scripts/kept.sh"]);
  });

  it("嵌在里面的别的 git 仓库、工作目录跳过；配置里直接写的目录本身是仓库时照查", async () => {
    await box.write("scripts/.git/HEAD", "ref: refs/heads/main\n");
    await box.write("scripts/clone/.git/HEAD", "ref: refs/heads/main\n");
    await box.write("scripts/worktree/.git", "gitdir: /somewhere/else\n");
    const paths = ["scripts/own.sh", "scripts/clone/theirs.sh", "scripts/worktree/theirs2.sh"];
    for (const path of paths) await box.write(path, PLAIN);
    expect(listed(paths, (await box.run()).output)).toEqual(["scripts/own.sh"]);
  });

  it("不跟软链接：链到文件、链到目录都不列", async () => {
    await box.write("elsewhere/real.sh", PLAIN);
    await symlink(join(box.homeDir, "elsewhere/real.sh"), join(box.homeDir, "scripts/linked.sh"));
    await symlink(join(box.homeDir, "elsewhere"), join(box.homeDir, "scripts/linked-dir"));
    const { output } = await box.run();
    expect(listed(["linked.sh", "real.sh"], output)).toEqual([]);
  });
});

describe("#1208 留言二.1：本机配置", () => {
  it("可以写多个目录，~/ 和绝对路径都行；exclude 里的子目录不查", async () => {
    await box.configure(`directories = ["~/scripts", "${join(box.homeDir, "bin")}"]`, 'exclude = ["~/scripts/old"]');
    const paths = ["scripts/a.sh", "bin/b.sh", "scripts/old/c.sh"];
    for (const path of paths) await box.write(path, PLAIN);
    const result = await box.run();
    expect(result.exitCode).toBe(0);
    expect(listed(paths, result.output)).toEqual(["scripts/a.sh", "bin/b.sh"]);
  });

  it("没设 XDG_CONFIG_HOME 时读 ~/.config/orca-board/，不跟 ORCA_HOME", async () => {
    await box.write(".config/orca-board/script-audit.toml", 'directories = ["~/scripts"]\n');
    await box.write("orca-home/script-audit.toml", 'directories = ["~/bin"]\n');
    await box.write("scripts/a.sh", PLAIN);
    const env = { HOME: box.homeDir, ORCA_HOME: join(box.homeDir, "orca-home") };
    expect(linesAbout((await box.run({ env })).output, "scripts/a.sh")).toHaveLength(1);
    const xdg = { ...env, XDG_CONFIG_HOME: join(box.root, "xdg-config") };
    expect(linesAbout((await box.run({ env: xdg })).output, "scripts/a.sh")).toEqual([]);
  });

  it.each([
    { name: "必填项名拼错", lines: ['directorys = ["~/scripts"]'], hint: "directorys" },
    { name: "多出不认识的项", lines: ['directories = ["~/scripts"]', 'excludes = ["~/scripts/old"]'], hint: "excludes" },
    { name: "没写 directories", lines: ['exclude = ["~/scripts/old"]'], hint: "directories" },
    { name: "directories 是相对路径", lines: ['directories = ["scripts/relative"]'], hint: "directories" },
    { name: "exclude 是相对路径", lines: ['directories = ["~/scripts"]', 'exclude = ["old/relative"]'], hint: "exclude" },
    { name: "类型不对", lines: ["directories = [1]"], hint: "directories" },
    { name: "不是合法的 TOML", lines: ["directories = ["], hint: "script-audit.toml" },
  ])("#1208 留言二.1、二.6：$name —— 报错写清哪里错，手动跑退出码 1", async ({ lines, hint }) => {
    await box.configure(...lines);
    await box.write("scripts/a.sh", PLAIN);
    const result = await box.run();
    expect(result.exitCode).toBe(1);
    expect(result.output).toContain("script-audit.toml");
    expect(result.output).toContain(hint);
  });
});

it("#1208 怎么算成功第 3 条、留言二.5：没配目录时写明没配、没查，退出码 0", async () => {
  await box.write("scripts/a.sh", PLAIN);
  const result = await box.run();
  expect(result.exitCode).toBe(0);
  expect(result.output).toContain("没配");
  expect(result.output).toContain("没查");
  expect(result.output).not.toContain("scripts/a.sh");
});

it("配置文件里 directories 是空列表时，按没配处理并退出码 0", async () => {
  await box.configure("directories = []");
  await box.write("scripts/a.sh", PLAIN);
  const result = await box.run();
  expect(result.exitCode).toBe(0);
  expect(result.output).toContain("没配");
  expect(result.output).toContain("没查");
  expect(result.output).not.toContain("scripts/a.sh");
});

it("#1208 留言二.6：目录不存在、写的是文件时说清是哪个，退出码 1；好的目录照查", async () => {
  await box.configure('directories = ["~/missing-dir", "~/scripts", "~/just-a-file"]');
  await box.write("scripts/a.sh", PLAIN);
  await box.write("just-a-file", "不是目录\n");
  const result = await box.run();
  expect(result.exitCode).toBe(1);
  expect(result.output).toContain("missing-dir");
  expect(result.output).toContain("just-a-file");
  expect(linesAbout(result.output, "scripts/a.sh")).toEqual([expect.stringContaining("没有记号")]);
});
