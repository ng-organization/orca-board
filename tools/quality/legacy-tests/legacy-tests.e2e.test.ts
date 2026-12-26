// 验收预写：真 git 仓库里的基准比较、重新生成清单的脚本、整仓不误伤（目标第 1、3、4 条）。
// 约定见同目录 legacy-tests.layout-check.test.ts 开头。脚本按当前工作目录（cwd）生成，只认 git 跟踪的文件；
// 直接跑 tools/quality/legacy-tests/baseline-legacy-tests.ts，不经过根 package.json 的 baseline:legacy-tests。
import { execFile } from "node:child_process";
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { delimiter, dirname, join, resolve } from "node:path";
import { promisify } from "node:util";
import { parseJson } from "@orca-board/contract";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { z } from "zod";
import { checkLayout, createDefaultSource, formatViolationReport } from "../../layout/check-layout.ts";
import { compareCodeUnitOrder, formatUnknownError, listGitTrackedFiles } from "../check-shared.ts";
import { createMergeBaseFileReader } from "./merge-base-file.ts";

const execFileAsync = promisify(execFile);
const REPO_ROOT = resolve(import.meta.dirname, "../../..");
const LIST_DIR = "docs/reference/legacy-tests";
const NUMBERED_LIST = `${LIST_DIR}/numbered-test-files.json`;
const SOURCE_READ_LIST = `${LIST_DIR}/source-text-read-files.json`;
const BASELINE_SCRIPT = join(REPO_ROOT, "tools/quality/legacy-tests/baseline-legacy-tests.ts");
const SERVER = "apps/server/src/service/work-groups";
const EMPTY_TEST = "export {};\n";

let repo = "";

beforeEach(async () => {
  repo = await mkdtemp(join(tmpdir(), "orca-legacy-tests-"));
  await git("init", "-q", "-b", "main");
  await git("config", "user.name", "Test");
  await git("config", "user.email", "test@example.invalid");
});

afterEach(async () => {
  await rm(repo, { recursive: true, force: true });
});

async function git(...args: readonly string[]): Promise<string> {
  return (await execFileAsync("git", [...args], { cwd: repo })).stdout.trim();
}

function toListText(paths: readonly string[]): string {
  return `${JSON.stringify([...paths].sort(compareCodeUnitOrder), null, 2)}\n`;
}

async function writeAndCommit(files: Readonly<Record<string, string>>): Promise<string> {
  for (const [path, text] of Object.entries(files)) {
    await mkdir(dirname(join(repo, path)), { recursive: true });
    await writeFile(join(repo, path), text);
  }
  await git("add", "-A");
  await git("commit", "-q", "-m", "sample");
  return git("rev-parse", "HEAD");
}

/** 只留跟清单或 work-groups 样本有关的违规行；小样本缺别的包，那些违规不管。整个检查抛错也算一行。 */
async function relevantLines(): Promise<readonly string[]> {
  const report = await checkLayout(createDefaultSource(repo)).then(
    (result) => formatViolationReport(result.violations),
    (err: unknown) => `检查抛错：${formatUnknownError(err)}`,
  );
  return report.split("\n").filter((line) => /legacy-tests|work-groups|merge-base|origin\/main|检查抛错/u.test(line));
}

it("第 1 条：清单跟 merge-base 上的那份比，不跟 origin/main 最新那份比；比不了时不能当通过", async () => {
  const [kept, dropped, added] = ["foo-1001", "foo-1002", "foo-1300"].map((name) => `${SERVER}/${name}.test.ts`);
  if (kept === undefined || dropped === undefined || added === undefined) throw new Error("样本路径不全");
  const fork = await writeAndCommit({
    [kept]: EMPTY_TEST,
    [dropped]: EMPTY_TEST,
    [NUMBERED_LIST]: toListText([kept, dropped]),
    [SOURCE_READ_LIST]: toListText([]),
  });
  await git("rm", "-q", dropped);
  const mainTip = await writeAndCommit({ [NUMBERED_LIST]: toListText([kept]) });
  await git("update-ref", "refs/remotes/origin/main", mainTip);

  await git("checkout", "-q", "-b", "feature", fork);
  expect(await relevantLines(), "主干后来删短了清单，还没跟上的分支不该变红").toEqual([]);

  await writeAndCommit({ [added]: EMPTY_TEST, [NUMBERED_LIST]: toListText([kept, dropped, added]) });
  const grown = await relevantLines();
  expect(grown.join("\n")).toContain(added);
  expect(grown.join("\n")).not.toContain(dropped);

  await git("update-ref", "-d", "refs/remotes/origin/main");
  expect((await relevantLines()).join("\n"), "找不到 origin/main 时要报出来").toMatch(/origin\/main|merge-base/u);
});

it("第 1、3 条：重新生成清单按当前目录算、去掉过时的行、重复跑两次一字不差，首次引入时目录检查放行", async () => {
  const readSource = (file: string): string =>
    `import { readFileSync } from "node:fs";\nimport { join } from "node:path";\nexport const text = readFileSync(join(import.meta.dirname, "${file}"), "utf8");\n`;
  const readTemp = [
    'import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";',
    'import { tmpdir } from "node:os";',
    'import { join } from "node:path";',
    'const dir = mkdtempSync(join(tmpdir(), "sample-"));',
    'writeFileSync(join(dir, "made.ts"), "export {};");',
    'export const text = readFileSync(join(dir, "made.ts"), "utf8");',
    "",
  ].join("\n");
  const numbered = [`${SERVER}/foo-1001.test.ts`, `${SERVER}/foo-1001-test-fixture.ts`, `${SERVER}/Zoo-r2.test.ts`, "tools/quality/lint/foo.1002.test.ts"];
  const readers = [`${SERVER}/foo.scan.test.ts`, `${SERVER}/foo-scan-test-fixture.ts`, `${SERVER}/foo-1001.test.ts`];
  await git("commit", "-q", "--allow-empty", "-m", "base without lists");
  await git("update-ref", "refs/remotes/origin/main", "HEAD");
  await writeAndCommit({
    ...Object.fromEntries(numbered.map((path) => [path, EMPTY_TEST])),
    ...Object.fromEntries(readers.map((path) => [path, readSource("foo.ts")])),
    [`${SERVER}/foo.ts`]: readSource("foo.ts"),
    [`${SERVER}/foo.queue.test.ts`]: readSource("foo.json"),
    [`${SERVER}/foo.temp-dir.test.ts`]: readTemp,
    "tools/quality/lint/foo.meta.test.ts": readSource("foo.ts"),
    [NUMBERED_LIST]: toListText([`${SERVER}/gone-1000.test.ts`]),
    [SOURCE_READ_LIST]: toListText([`${SERVER}/foo.queue.test.ts`]),
  });
  const generate = async (): Promise<readonly string[]> => {
    await execFileAsync(process.execPath, [BASELINE_SCRIPT], { cwd: repo });
    return Promise.all([NUMBERED_LIST, SOURCE_READ_LIST].map((path) => readFile(join(repo, path), "utf8")));
  };
  const first = await generate();
  expect(first).toEqual([toListText(numbered), toListText(readers)]);
  expect(await generate()).toEqual(first);

  await writeAndCommit({});
  expect(await relevantLines()).toEqual([]);
});

it("第 1、4 条：拿整个仓库的真实文件列表跑目录检查没有误伤，带单号的存量一个不漏都在清单里", async () => {
  const listed = parseJson(await readFile(join(REPO_ROOT, NUMBERED_LIST), "utf8"), z.array(z.string()));
  const isNumberedTestOrAid = (path: string): boolean => {
    const name = path.slice(path.lastIndexOf("/") + 1);
    return /(?:\.test|fixture|helper)[^.]*\.tsx?$/u.test(name) && name.split(/[-.]/u).some((part) => /^(?:\d{3,5}|r\d+)$/u.test(part));
  };
  const tracked = await listGitTrackedFiles(REPO_ROOT);
  expect(tracked.filter(isNumberedTestOrAid).filter((path) => !listed.includes(path))).toEqual([]);
  const result = await checkLayout(createDefaultSource(REPO_ROOT));
  expect(formatViolationReport(result.violations)).toBe("");
});

it("刚 git init、没有任何提交的仓库读基准文件返回 null，不抛错", async () => {
  expect(await createMergeBaseFileReader(repo)(NUMBERED_LIST)).toBeNull();
});

it("同一个 merge-base 读取器连续读多份文件时，分叉点只算一次", async () => {
  const countFile = join(repo, "calls");
  const fakeGit = join(repo, "git");
  await writeFile(
    fakeGit,
    [
      "#!/bin/sh",
      'if [ "$1" = "merge-base" ]; then',
      `  echo call >> '${countFile}'`,
      "  echo 1111111111111111111111111111111111111111",
      "  exit 0",
      "fi",
      'if [ "$1" = "cat-file" ]; then',
      "  echo '[]'",
      "  exit 0",
      "fi",
      "exit 1",
      "",
    ].join("\n"),
  );
  await chmod(fakeGit, 0o755);
  vi.stubEnv("PATH", [repo, process.env["PATH"] ?? ""].join(delimiter));
  try {
    const readBase = createMergeBaseFileReader(repo);
    expect(await readBase(NUMBERED_LIST)).toBe("[]\n");
    expect(await readBase(SOURCE_READ_LIST)).toBe("[]\n");
    expect((await readFile(countFile, "utf8")).trim().split("\n")).toHaveLength(1);
  } finally {
    vi.unstubAllEnvs();
  }
});
