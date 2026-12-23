// #1457 验收预写：原话检查拦下后的提示，要写明误拦由交办人看过、由交办人带放行码，AI 不自己带。
// 推送和发 GitHub 两条路各测一遍；只盯意思，不锁整句话。原话是编的，对话、缓存都在临时目录里。
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import {
  resolveDefaultOwnerQuoteCacheDir,
  resolveDefaultOwnerQuoteExcludeFile,
  resolveDefaultOwnerQuoteRoots,
} from "@orca-board/leak-scan";
import { afterEach, beforeEach, expect, it } from "vitest";
import { runOutboundLeakAndQuoteChecks } from "../outbound-github/gh-exec.ts";
import {
  checkGitPushOwnerQuotes,
  collectGitPushQuoteFindings,
  formatOwnerQuoteGuardFailure,
  hasAnyGitAddedQuoteHit,
} from "./owner-quote-guard.ts";
import { buildGitPushPassScope, issueOwnerQuotePass, verifyOwnerQuotePass } from "./owner-quote-pass.ts";
import { scanWithOptionalPublicMainSession } from "./owner-quote-public-main.ts";

const QUOTE = "把月球仓库里的蓝色箱子按编号从小到大摆好，空箱子单独放到最左边那一排架子上，别跟红色的混着堆";
const SESSION_NAME = "sample-session";
const PASS_LINE_RE = /^ {2}ORCA_BOARD_OWNER_QUOTE_PASS=([A-Za-z0-9_-]{32})$/gmu;
const WRONG_CODE = "A".repeat(32);

let tempDir: string;

beforeEach(() => {
  tempDir = mkdtempSync(join(tmpdir(), "oq-pass-hint-"));
  const sessionFile = join(tempDir, ".claude", "projects", "-sample", `${SESSION_NAME}.jsonl`);
  mkdirSync(dirname(sessionFile), { recursive: true });
  writeFileSync(sessionFile, `${JSON.stringify({ type: "user", message: { role: "user", content: QUOTE } })}\n`, "utf8");
});

afterEach(() => {
  rmSync(tempDir, { recursive: true, force: true });
});

type Env = Readonly<Record<string, string | undefined>>;

/** 不给 PATH，检查找不到 git，就不会起子进程。 */
function guardEnv(passCode?: string): Env {
  return { HOME: tempDir, XDG_CACHE_HOME: join(tempDir, "cache"), ORCA_BOARD_OWNER_QUOTE_PASS: passCode };
}

/** 发 GitHub：走替身外发前的整段检查，只把 gitleaks 换成「没查到」。返回 null 就是放行。 */
function runGh(passCode?: string): Promise<string | null> {
  return runOutboundLeakAndQuoteChecks({
    summary: "gh issue comment",
    args: ["issue", "comment", "1", "--body", QUOTE],
    parts: [{ label: "--body", text: QUOTE }],
    cwd: tempDir,
    env: guardEnv(passCode),
    privateConfigPath: join(tempDir, "private.toml"),
    runGitleaksStdin: () => Promise.resolve({ kind: "clean" }),
  });
}

/** 推送：放行码先交给真的推送检查认；没放行时，用真的原话库查一个提交说明，免得起 git。返回 null 就是放行。 */
async function runPush(passCode?: string): Promise<string | null> {
  const env = guardEnv(passCode);
  const sha = "a".repeat(40);
  const target = {
    remoteName: "origin",
    remoteUrl: "https://example.invalid/org/repo.git",
    updates: [{ localRef: "refs/heads/main", localSha: sha, remoteRef: "refs/heads/main", remoteSha: "0".repeat(40) }],
  };
  const checked = await checkGitPushOwnerQuotes({
    ...target,
    gitBin: join(tempDir, "no-such-git"),
    cwd: tempDir,
    gitEnv: env,
    guardEnv: env,
  });
  if (checked.kind === "bypassed") return null;

  const cacheDir = resolveDefaultOwnerQuoteCacheDir(env);
  const scope = buildGitPushPassScope(target);
  const subjects = {
    commits: [{ sha, shortSha: sha.slice(0, 8), message: QUOTE, addedPaths: [], files: [] }],
    refs: [],
    tags: [],
    blobs: [],
  };
  const findings = await scanWithOptionalPublicMainSession({
    roots: resolveDefaultOwnerQuoteRoots(env),
    cacheDir,
    excludeFile: resolveDefaultOwnerQuoteExcludeFile(env),
    hasQuoteHit: (check) => hasAnyGitAddedQuoteHit(subjects, check),
    openPublicMain: () => Promise.resolve(undefined),
    collectFindings: (check) => collectGitPushQuoteFindings(subjects, check),
  });
  expect(findings, "编的原话应该被查到").not.toHaveLength(0);
  return formatOwnerQuoteGuardFailure({
    summary: "git push",
    actionVerb: "推",
    outcome: {
      kind: "matched",
      findings,
      passCode: issueOwnerQuotePass({ cacheDir, scope }),
      invalidPassProvided: verifyOwnerQuotePass({ env, cacheDir, scope }) === "invalid",
    },
  });
}

const ROUTES = [
  { route: "推送", run: runPush },
  { route: "发 GitHub", run: runGh },
] as const;

async function blockedHint(run: (passCode?: string) => Promise<string | null>, passCode?: string): Promise<string> {
  const hint = await run(passCode);
  if (hint === null) throw new Error("编的原话应该被拦下，结果放行了");
  return hint;
}

function printedCodes(hint: string): readonly (string | undefined)[] {
  return [...hint.matchAll(PASS_LINE_RE)].map((match) => match[1]);
}

it.each(ROUTES)("$route：提示叫人先改写，误拦由交办人看过并带放行码，AI 不自己带", async ({ run }) => {
  const hint = await blockedHint(run);
  // 「交办人原话」说的是内容，不是叫交办人做事，先去掉再找。
  const sentences = hint.replaceAll(/交办人的?原话/gu, "原话").split(/[。；！\n]/u);
  const says = (pattern: RegExp): boolean => sentences.some((sentence) => pattern.test(sentence));

  expect(hint.search(/改写/u), "要叫人改写").toBeGreaterThanOrEqual(0);
  expect(hint.search(/误拦/u), "先说改写，再说误拦").toBeGreaterThan(hint.search(/改写/u));
  expect(says(/交办人.*(?:看|过目|确认|核对|同意|点头)/u), "误拦要请交办人看过").toBe(true);
  expect(
    sentences.some((s) => s.includes("放行码") && /(?:交办人|由他|由对方)(?:(?!你|AI).)*(?:带|附|设|填|加)/u.test(s)),
    "放行码由交办人带",
  ).toBe(true);
  expect(
    says(/(?:AI[^，]{0,8}(?:不|别|勿|禁止)|(?:不|别|勿|禁止)[^，]{0,6}AI)[^，]{0,8}(?:带|用|设|填|加|拿)/u),
    "AI 不要自己带",
  ).toBe(true);
  expect(hint).not.toContain("带上此放行码重试");
});

it.each(ROUTES)("$route：放行码那一行格式不变，带对的码放行，码不对提示已忽略", async ({ run }) => {
  const hint = await blockedHint(run);
  const codes = printedCodes(hint);
  expect(codes).toHaveLength(1);
  expect(hint).not.toContain("已忽略");

  const withWrongCode = await blockedHint(run, WRONG_CODE);
  expect(withWrongCode).toContain("已忽略");
  expect(printedCodes(withWrongCode)).toEqual(codes);

  expect(await run(codes[0]), "照提示里的码带上应放行").toBeNull();
});

it.each(ROUTES)("$route：提示里没有原话，也没有对话文件路径", async ({ run }) => {
  const hint = await blockedHint(run, WRONG_CODE);
  for (let i = 0; i + 6 <= QUOTE.length; i += 1) expect(hint).not.toContain(QUOTE.slice(i, i + 6));
  for (const pathPart of [tempDir, SESSION_NAME, ".jsonl", ".claude"]) expect(hint).not.toContain(pathPart);
});
