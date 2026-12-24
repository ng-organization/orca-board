// 验收预写：第 60、61、64 条改成转述；「旧条目不能改」的检查加一个只认这三条、只认一份新正文的例外。
// 起点的旧条目运行时从 git 历史里读（BEFORE 是改字之前主干上的提交），新字从 docs/decisions.md 读、按整行摘要核；
// 两边的正文都不写进本文件。断言只比「第几条、哪条规则」和摘要，失败输出里不带正文。
import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterAll, beforeAll, expect, it } from "vitest";
import { checkDecisions } from "./decisions-format.ts";
import { parseDecisionsDocument } from "./decisions-parser.ts";

const REPO_ROOT = resolve(import.meta.dirname, "../../..");
const SCRIPT = join(REPO_ROOT, "tools/docs/decisions/check-decisions.ts");
const DECISIONS = "docs/decisions.md";
const BEFORE = "b16ccc9ff";
const TARGETS = [60, 61, 64] as const;
type Target = (typeof TARGETS)[number];
// 新正文整行（不含换行）的 sha256。
const NEW_DIGEST: Readonly<Record<Target, string>> = {
  60: "f22dc213cce8b0a4d4bc95c02982c4e24da1d820901a10ef542b4082f358e035",
  61: "af00bfeb9b94a52aceb988e171b74a0cd3954dd4dcbd4d8afd89b8f20a0601cc",
  64: "61c3f2ef176f86b0386fdf2b0bc4f4bea3d9a792f3f14cc7713ab1308d3c269d",
};
const HEAD_RE = /^(\d+\. (?:（[^）]*）)?)(.*)$/u;

const env: NodeJS.ProcessEnv = Object.fromEntries(
  Object.entries(process.env).filter(([key]) => !key.startsWith("GIT_")),
);
env["GIT_CONFIG_GLOBAL"] = "/dev/null";
env["GIT_CONFIG_NOSYSTEM"] = "1";

let before = "";
let work = "";

function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", args, { cwd, env, encoding: "utf8" });
}

beforeAll(async () => {
  before = git(REPO_ROOT, "show", `${BEFORE}:${DECISIONS}`);
  work = await mkdtemp(join(tmpdir(), "iso-decisions-reword."));
});

afterAll(async () => {
  if (work !== "") await rm(work, { recursive: true, force: true });
});

function lineOf(text: string, n: number): string {
  const line = text.split("\n").find((candidate) => candidate.startsWith(`${String(n)}. `));
  if (line === undefined) throw new Error(`夹具里找不到第 ${String(n)} 条`);
  return line;
}

function withLine(text: string, n: number, line: string): string {
  return text.split("\n").map((old) => (old.startsWith(`${String(n)}. `) ? line : old)).join("\n");
}

function headOf(line: string): string {
  return HEAD_RE.exec(line)?.[1] ?? "";
}

function bodyOf(line: string): string {
  return HEAD_RE.exec(line)?.[2] ?? "";
}

function sha256(text: string): string {
  return createHash("sha256").update(text, "utf8").digest("hex");
}

// 现在文件里第 n 条的整行；以后新条目给它追加的改写标注先换回改字时的样子。
function currentLine(n: Target): string {
  const real = readFileSync(join(REPO_ROOT, DECISIONS), "utf8");
  return `${headOf(lineOf(before, n))}${bodyOf(lineOf(real, n))}`;
}

function newLine(n: Target): string {
  const line = currentLine(n);
  if (sha256(line) !== NEW_DIGEST[n]) {
    throw new Error(`docs/decisions.md 第 ${String(n)} 条还不是定好的新正文`);
  }
  return line;
}

function reworded(targets: readonly Target[] = TARGETS): string {
  return targets.reduce((text, n) => withLine(text, n, newLine(n)), before);
}

function found(base: string, head: string): string[] {
  return checkDecisions({ base, head }).map((v) => `${String(v.entry)}:${String(v.rule)}`);
}

// 在整行的第 at 个字处删 remove 个字、插入 insert。
function splice(line: string, at: number, remove: number, insert: string): string {
  const chars = Array.from(line);
  chars.splice(at, remove, ...Array.from(insert));
  return chars.join("");
}

function otherChar(line: string, at: number): string {
  return Array.from(line)[at] === "甲" ? "乙" : "甲";
}

// 差一个字的几种改法：正文开头、中间、结尾各改一字，中间少一字，末尾多一字。
function oneCharOff(line: string): string[] {
  const length = Array.from(line).length;
  const first = length - Array.from(bodyOf(line)).length;
  const middle = Math.floor((first + length) / 2);
  return [
    ...[first, middle, length - 1].map((at) => splice(line, at, 1, otherChar(line, at))),
    splice(line, middle, 1, ""),
    splice(line, length, 0, "。"),
  ];
}

function fakeLine(n: number, source: string): string {
  return `${headOf(lineOf(source, n))}2026-12-08：验收夹具另写的一版正文。`;
}

it("做什么＋要求 4：docs/decisions.md 第 60、61、64 条整行摘要等于定好的新字", () => {
  expect(TARGETS.map((n) => [n, sha256(currentLine(n))])).toEqual(TARGETS.map((n) => [n, NEW_DIGEST[n]]));
});

it("成功 1「别的行没动」：改字前就有的条目里，现在正文不同的只有第 60、61、64 条", () => {
  const real = readFileSync(join(REPO_ROOT, DECISIONS), "utf8");
  const now = new Map(parseDecisionsDocument(real).entries.map((e) => [e.number, e.contentWithoutAnnotation]));
  const changed = parseDecisionsDocument(before)
    .entries.filter((e) => now.get(e.number) !== e.contentWithoutAnnotation)
    .map((e) => e.number);
  expect(changed).toEqual([...TARGETS]);
});

it("成功 1「检查绿」＋要求 3：三条一起从旧字改到新字，没有违规", () => {
  expect(found(before, reworded())).toEqual([]);
});

it.each(TARGETS)("成功 2「三条里只对两条也放行要红」：单独把第 %i 条从旧字改到新字也放行", (n) => {
  expect(found(before, reworded([n]))).toEqual([]);
});

it.each(TARGETS)("要求 1＋成功 2「新字差一个字」：第 %i 条差一个字照拦，另两条照样放行", (n) => {
  const variants = oneCharOff(newLine(n));
  const results = variants.map((line) => found(before, withLine(reworded(), n, line)));
  expect(results).toEqual(variants.map(() => [`${String(n)}:4`]));
});

it.each(TARGETS)("要求 2：第 %i 条改成别的写法照拦", (n) => {
  expect(found(before, withLine(reworded(), n, fakeLine(n, before)))).toEqual([`${String(n)}:4`]);
});

it("要求 1：新正文只认对应的那一条——60 和 61 对调、或把 60 的新正文放到第 62 条，都拦", () => {
  const swapped = withLine(
    withLine(reworded(), 60, `${headOf(newLine(60))}${bodyOf(newLine(61))}`),
    61,
    `${headOf(newLine(61))}${bodyOf(newLine(60))}`,
  );
  expect(found(before, swapped)).toEqual(["60:4", "61:4"]);
  const elsewhere = withLine(reworded(), 62, `${headOf(lineOf(before, 62))}${bodyOf(newLine(60))}`);
  expect(found(before, elsewhere)).toEqual(["62:4"]);
});

it.each([3, 59, 62, 63, 65])(
  "要求 2＋成功 2「借例外改别的旧条目」「拿掉旧条目不能改」：改字的同时动第 %i 条一个字，照拦",
  (n) => {
    const line = lineOf(before, n);
    const at = Array.from(line).length - 2;
    const head = withLine(reworded(), n, splice(line, at, 1, otherChar(line, at)));
    expect(found(before, head)).toEqual([`${String(n)}:4`]);
  },
);

it.each(TARGETS)("要求 3：改成新字以后第 %i 条再动仍拦，换回旧字也拦", (n) => {
  const base = reworded();
  const heads = [...oneCharOff(newLine(n)), fakeLine(n, base), lineOf(before, n)].map((line) => withLine(base, n, line));
  expect(found(base, base)).toEqual([]);
  expect(heads.map((head) => found(base, head))).toEqual(heads.map(() => [`${String(n)}:4`]));
});

it("要求 3「例外一直留着」：改成新字以后，新条目照常能取代第 61 条并给它追加改写标注", () => {
  const base = reworded();
  const next = Math.max(...parseDecisionsDocument(base).entries.map((e) => e.number)) + 1;
  const line = newLine(61);
  const annotated = `61. （已被第 ${String(next)} 条改写）${bodyOf(line)}`;
  const added = `${String(next)}. 2026-12-24［交办人打字｜取代第 61 条］：验收夹具里新加的一条决定。`;
  expect(found(base, `${withLine(base, 61, annotated).trimEnd()}\n${added}\n`)).toEqual([]);
});

// 跑一次检查命令；只带回退出码和报了哪几条，不带正文。
function check(repo: string): { readonly ok: boolean; readonly where: readonly string[] } {
  const result = spawnSync(process.execPath, [SCRIPT, "--base", "HEAD"], { cwd: repo, env, encoding: "utf8" });
  const where = [...`${result.stdout}${result.stderr}`.matchAll(/第 (\d+) 条（规则 (\d)）/gu)].map(
    (match) => `${match[1] ?? ""}:${match[2] ?? ""}`,
  );
  return { ok: result.status === 0, where };
}

async function commit(repo: string, text: string): Promise<void> {
  await writeFile(join(repo, DECISIONS), text);
  git(repo, "add", "-A");
  git(repo, "commit", "-q", "-m", "夹具");
}

it("成功 1、2（跑检查命令）：旧字到新字退出码 0；差一个字、改成新字后换回旧字，退出码非 0 并指出那一条", async () => {
  const repo = join(work, "repo");
  await mkdir(join(repo, "docs"), { recursive: true });
  git(repo, "init", "-q", "-b", "main");
  git(repo, "config", "user.name", "Acceptance Fixture");
  git(repo, "config", "user.email", "fixture@example.invalid");
  await commit(repo, before);
  const next = reworded();
  await writeFile(join(repo, DECISIONS), next);
  expect(check(repo)).toEqual({ ok: true, where: [] });
  await writeFile(join(repo, DECISIONS), withLine(next, 61, splice(newLine(61), Array.from(newLine(61)).length, 0, "。")));
  expect(check(repo)).toEqual({ ok: false, where: ["61:4"] });
  await commit(repo, next);
  await writeFile(join(repo, DECISIONS), withLine(next, 64, lineOf(before, 64)));
  expect(check(repo)).toEqual({ ok: false, where: ["64:4"] });
});
