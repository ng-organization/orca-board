import { spawn } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { copyFile, cp, mkdir, mkdtemp, readdir, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve, sep } from "node:path";
import { afterAll, afterEach, beforeAll, expect, it } from "vitest";
import { checkFileName, parseFileKind } from "../../layout/naming-rules.ts";
import { checkDecisions } from "./decisions-format.ts";

const REPO_ROOT = resolve(import.meta.dirname, "../../..");
const WORK_PREFIX = join(tmpdir(), "orca-acceptance-218-");
const SCRIPT = "tools/docs/decisions/check-decisions.ts";
const DECISIONS = "docs/decisions.md";
const REAL = readFileSync(join(REPO_ROOT, DECISIONS), "utf8");
const ENTRY_RE = /^(\d+)\. /u;
const VIOLATION_LINE = /第 \d+ (?:条|行)（规则 [1-5]）/u;
const FIX = /改法：\S/u;
const workDirs: string[] = [];
let template = "";

interface RunResult {
  readonly code: number;
  readonly stdout: string;
  readonly output: string;
}

interface Sandbox {
  readonly repo: string;
  readonly env: NodeJS.ProcessEnv;
}

function run(command: string, args: readonly string[], cwd: string, env: NodeJS.ProcessEnv): Promise<RunResult> {
  return new Promise((resolveRun, rejectRun) => {
    const child = spawn(command, args, { cwd, env, stdio: ["ignore", "pipe", "pipe"] });
    const out: Buffer[] = [];
    const all: Buffer[] = [];
    child.stdout.on("data", (chunk: Buffer) => {
      out.push(chunk);
      all.push(chunk);
    });
    child.stderr.on("data", (chunk: Buffer) => all.push(chunk));
    child.on("error", rejectRun);
    child.on("close", (code) => {
      resolveRun({ code: code ?? 1, stdout: Buffer.concat(out).toString("utf8"), output: Buffer.concat(all).toString("utf8") });
    });
  });
}

beforeAll(async () => {
  template = await mkdtemp(WORK_PREFIX);
  const listed = await run("git", ["ls-files", "-z", "--cached", "--others", "--exclude-standard", "--", "tools"], REPO_ROOT, process.env);
  const files = listed.stdout
    .split("\0")
    .filter((rel) => rel.length > 0 && !rel.endsWith(".test.ts") && existsSync(join(REPO_ROOT, rel)));
  await Promise.all(
    files.map(async (rel) => {
      await mkdir(dirname(join(template, rel)), { recursive: true });
      await copyFile(join(REPO_ROOT, rel), join(template, rel));
    }),
  );
  await copyFile(join(REPO_ROOT, "package.json"), join(template, "package.json"));
});

afterAll(async () => {
  if (template.startsWith(WORK_PREFIX)) await rm(template, { recursive: true, force: true });
});

afterEach(async () => {
  for (const dir of workDirs.splice(0)) {
    if (dir.startsWith(WORK_PREFIX)) await rm(dir, { recursive: true, force: true });
  }
});

function isolatedEnv(work: string): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (!key.startsWith("GIT_")) env[key] = value;
  }
  env["GIT_CONFIG_GLOBAL"] = join(work, "empty-gitconfig");
  env["GIT_CONFIG_NOSYSTEM"] = "1";
  env["ORCA_HOME"] = join(work, "orca-home");
  return env;
}

async function git(sandbox: Sandbox, ...args: string[]): Promise<string> {
  const result = await run("git", args, sandbox.repo, sandbox.env);
  if (result.code !== 0) throw new Error(`夹具 git ${args.join(" ")} 失败：${result.output}`);
  return result.stdout.trim();
}

async function makeRepo(): Promise<Sandbox> {
  const work = await mkdtemp(WORK_PREFIX);
  workDirs.push(work);
  const repo = join(work, "repo");
  await cp(template, repo, { recursive: true });
  await symlink(join(REPO_ROOT, "node_modules"), join(repo, "node_modules"), "dir");
  await writeFile(join(work, "empty-gitconfig"), "");
  const sandbox: Sandbox = { repo, env: isolatedEnv(work) };
  await git(sandbox, "init", "-q", "-b", "main");
  await git(sandbox, "config", "user.name", "Acceptance Fixture");
  await git(sandbox, "config", "user.email", "fixture@example.invalid");
  await mkdir(join(repo, ".git", "info"), { recursive: true });
  await writeFile(join(repo, ".git", "info", "exclude"), "/tools/\n/node_modules\n/package.json\n");
  return sandbox;
}

async function writeDecisions(sandbox: Sandbox, text: string): Promise<void> {
  await mkdir(join(sandbox.repo, "docs"), { recursive: true });
  await writeFile(join(sandbox.repo, DECISIONS), text);
}

async function commit(sandbox: Sandbox, text: string | null, message: string): Promise<string> {
  if (text === null) await writeFile(join(sandbox.repo, "README.md"), "fixture\n");
  else await writeDecisions(sandbox, text);
  await git(sandbox, "add", "-A");
  await git(sandbox, "commit", "-q", "--allow-empty", "-m", message);
  return git(sandbox, "rev-parse", "HEAD");
}

function check(sandbox: Sandbox, ...args: string[]): Promise<RunResult> {
  return run(process.execPath, [SCRIPT, ...args], sandbox.repo, sandbox.env);
}

function violationLines(output: string): string[] {
  return output.split("\n").filter((line) => VIOLATION_LINE.test(line));
}

function reported(result: RunResult, fragment: string): string {
  if (result.code === 0) return `退出码是 0，应非 0；输出：\n${result.output}`;
  const hit = violationLines(result.output).some((line) => line.includes(fragment) && FIX.test(line));
  return hit ? "ok" : `应有一行写「${fragment}」并带改法；实际输出：\n${result.output}`;
}


const LAST = Math.max(...REAL.split("\n").flatMap((line) => {
  const match = ENTRY_RE.exec(line);
  return match === null ? [] : [Number(match[1])];
}));
const N1 = LAST + 1;

function tagged(n: number, tag: string, body = "验收夹具里新加的一条决定。"): string {
  return `${String(n)}. 2026-12-09［${tag}］：${body}`;
}

function editEntry(text: string, n: number, change: ((line: string) => string) | null): string {
  const lines = text.split("\n");
  const index = lines.findIndex((line) => line.startsWith(`${String(n)}. `));
  if (index < 0) throw new Error(`夹具里找不到第 ${String(n)} 条`);
  if (change === null) lines.splice(index, 1);
  else lines[index] = change(lines[index] ?? "");
  return lines.join("\n");
}

function changeOneChar(line: string): string {
  const at = line.length - 2;
  return `${line.slice(0, at)}${line[at] === "甲" ? "乙" : "甲"}${line.slice(at + 1)}`;
}

function append(text: string, ...lines: readonly string[]): string {
  return `${text}${lines.join("\n")}\n`;
}

function keepBelow(text: string, limit: number): string {
  return text.split("\n").filter((line) => Number(ENTRY_RE.exec(line)?.[1] ?? 0) < limit).join("\n");
}

const EDITED_3 = editEntry(REAL, 3, changeOneChar);


it("第 6 条：主干现在的文件，--base HEAD 自己跟自己比，退出码 0", async () => {
  const sandbox = await makeRepo();
  await commit(sandbox, REAL, "现在的文件");
  const result = await check(sandbox, "--base", "HEAD");
  expect(result.code, result.output).toBe(0);
});

it("第 6 条：以去掉第 66 条（及以后各条）的版本为基准、现在的文件为改动后，退出码 0", async () => {
  const sandbox = await makeRepo();
  const base = await commit(sandbox, keepBelow(REAL, 66), "基准：到第 65 条");
  await commit(sandbox, REAL, "现在的文件");
  const result = await check(sandbox, "--base", base);
  expect(result.code, result.output).toBe(0);
});


it("第 7 条：每个违规一行，写明第几条或第几行、哪条规则，带非空改法；有违规退出码非 0", async () => {
  const stray = "这一行夹在条目中间，不是条目。";
  const withStray = editEntry(EDITED_3, 20, (line) => `${line}\n${stray}`);
  const head = append(editEntry(withStray, 30, null), `${String(N1)}. 2026-12-09：没有标签的新条。`);
  const strayLine = head.split("\n").indexOf(stray) + 1;
  const sandbox = await makeRepo();
  await commit(sandbox, REAL, "基准");
  await writeDecisions(sandbox, head);
  const result = await check(sandbox, "--base", "HEAD");
  const expected = checkDecisions({ base: REAL, head });
  const printed = violationLines(result.output);
  expect(result.code, result.output).not.toBe(0);
  expect(printed.length, result.output).toBe(expected.length);
  expect(printed.filter((line) => !FIX.test(line)), "每行都要有非空的改法").toEqual([]);
  const wanted = [
    ...expected.map((v) => (v.entry === null ? `第 ${String(v.line)} 行（规则 ${String(v.rule)}）` : `第 ${String(v.entry)} 条（规则 ${String(v.rule)}）`)),
    "第 3 条（规则 4）",
    "第 30 条（规则 4）",
    `第 ${String(N1)} 条（规则 1）`,
    `第 ${String(strayLine)} 行（规则 1）`,
  ];
  expect(wanted.filter((where) => !printed.some((line) => line.includes(where))), result.output).toEqual([]);
});

it("第 7 条：没有违规时退出码为 0，不打违规行", async () => {
  const sandbox = await makeRepo();
  await commit(sandbox, REAL, "基准");
  await writeDecisions(sandbox, append(REAL, tagged(N1, "交办人打字｜不取代")));
  const result = await check(sandbox, "--base", "HEAD");
  expect(result.code, result.output).toBe(0);
  expect(violationLines(result.output)).toEqual([]);
});

it("第 7 条：删条的报错里有被删的编号和「恢复」", async () => {
  const sandbox = await makeRepo();
  await commit(sandbox, REAL, "基准");
  await writeDecisions(sandbox, editEntry(REAL, 30, null));
  const result = await check(sandbox, "--base", "HEAD");
  expect(reported(result, "第 30 条（规则 4）")).toBe("ok");
  const line = violationLines(result.output).find((l) => l.includes("第 30 条（规则 4）")) ?? "";
  expect(line).toContain("恢复");
});


it("第 8 条：--base <提交> 拿那个提交上的文件跟工作区比", async () => {
  const sandbox = await makeRepo();
  const a = await commit(sandbox, REAL, "A");
  const b = await commit(sandbox, EDITED_3, "B：改了第 3 条");
  await git(sandbox, "update-ref", "refs/remotes/origin/main", b);
  expect(reported(await check(sandbox, "--base", a), "第 3 条（规则 4）")).toBe("ok");
  expect((await check(sandbox, "--base", b)).code).toBe(0);
  await writeDecisions(sandbox, REAL);
  expect(reported(await check(sandbox, "--base", b), "第 3 条（规则 4）")).toBe("ok");
});

it("第 8 条：不给 --base 时用 merge-base HEAD origin/main", async () => {
  const sandbox = await makeRepo();
  const a = await commit(sandbox, REAL, "A");
  await git(sandbox, "update-ref", "refs/remotes/origin/main", a);
  await git(sandbox, "checkout", "-q", "-b", "feature");
  await commit(sandbox, EDITED_3, "分支：改了第 3 条");
  expect(reported(await check(sandbox), "第 3 条（规则 4）")).toBe("ok");
});

it("第 8 条：不给 --base 时比的是分叉点，不是 origin/main 的最新提交，也不是上一次提交", async () => {
  const sandbox = await makeRepo();
  const a = await commit(sandbox, REAL, "A");
  await commit(sandbox, append(REAL, tagged(N1, "交办人打字｜不取代", "主干上后来加的一条。")), "主干加一条");
  await git(sandbox, "update-ref", "refs/remotes/origin/main", "HEAD");
  await git(sandbox, "checkout", "-q", "-b", "feature", a);
  await commit(sandbox, append(REAL, tagged(N1, "交办人打字｜不取代", "分支上先写的一条。")), "分支加一条");
  await commit(sandbox, append(REAL, tagged(N1, "交办人打字｜不取代", "分支上改过的一条。")), "分支改自己的新条");
  const result = await check(sandbox);
  expect(result.code, result.output).toBe(0);
});

it.each([
  { situation: "没有 origin/main", setup: (): Promise<void> => Promise.resolve() },
  {
    situation: "origin/main 跟本分支没有共同祖先",
    setup: async (sandbox: Sandbox): Promise<void> => {
      const lone = await git(sandbox, "commit-tree", await git(sandbox, "mktree"), "-m", "另一段历史");
      await git(sandbox, "update-ref", "refs/remotes/origin/main", lone);
    },
  },
])("第 8 条：不给 --base 又找不到 merge-base（$situation）时失败，报错写怎么给 --base", async ({ setup }) => {
  const sandbox = await makeRepo();
  await commit(sandbox, REAL, "A");
  await setup(sandbox);
  const result = await check(sandbox);
  expect(result.code, result.output).not.toBe(0);
  expect(result.output).toContain("--base");
});

it.each([
  { label: "空值", value: "" },
  { label: "40 个 0", value: "0".repeat(40) },
  { label: "不存在的提交", value: "1234567890abcdef1234567890abcdef12345678" },
  { label: "解析不了的名字", value: "no-such-ref" },
])("第 8 条：--base 给「$label」时失败、退出码非 0，不退回 merge-base", async ({ value }) => {
  const sandbox = await makeRepo();
  const a = await commit(sandbox, REAL, "A");
  await git(sandbox, "update-ref", "refs/remotes/origin/main", a);
  expect((await check(sandbox)).code, "对照：不给 --base 走 merge-base 本来能过").toBe(0);
  const result = await check(sandbox, "--base", value);
  expect(result.code, result.output).not.toBe(0);
});

it("第 8 条：基准上没有这个文件时规则 4 不报", async () => {
  const sandbox = await makeRepo();
  const empty = await commit(sandbox, null, "还没有决定清单");
  const withFile = await commit(sandbox, REAL, "加上决定清单");
  await writeDecisions(sandbox, EDITED_3);
  const result = await check(sandbox, "--base", empty);
  expect(result.code, result.output).toBe(0);
  expect(result.output).not.toContain("（规则 4）");
  expect(reported(await check(sandbox, "--base", withFile), "第 3 条（规则 4）")).toBe("ok");
});


it("第 11 条：新文件都在 tools/docs/，名字小写连字符、不带禁用词，测试紧挨被测文件", async () => {
  const listed = await readdir(join(REPO_ROOT, "tools"), { recursive: true });
  const related = listed.map((rel) => `tools/${rel.split(sep).join("/")}`).filter((path) => basename(path).includes("decisions"));
  expect(related).toEqual(expect.arrayContaining(["tools/docs/decisions/decisions-format.ts", "tools/docs/decisions/check-decisions.ts"]));
  expect(related.filter((path) => !path.startsWith("tools/docs/"))).toEqual([]);
  expect(related.flatMap((path) => checkFileName(path, "tools").violations)).toEqual([]);
  const orphanTests = related.filter((path) => {
    const kind = parseFileKind(basename(path));
    return kind.isTest && !existsSync(join(REPO_ROOT, dirname(path), `${kind.subject}.ts`));
  });
  expect(orphanTests).toEqual([]);
});
