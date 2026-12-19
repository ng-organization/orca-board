import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { afterEach, expect, it } from "vitest";
import {
  checkTextAgainstOwnerQuoteCache,
  resolveDefaultOwnerQuoteRoots,
  updateOwnerQuoteCache,
} from "../index.ts";

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir !== undefined) rmSync(dir, { recursive: true, force: true });
  }
});

function writeClaudeQuote(rootDir: string, sessionName: string, quote: string): string {
  const filePath = join(rootDir, "projects", "-unit-repo", `${sessionName}.jsonl`);
  mkdirSync(dirname(filePath), { recursive: true });
  writeFileSync(
    filePath,
    `${JSON.stringify({ type: "user", message: { role: "user", content: quote } })}\n`,
    "utf8",
  );
  return filePath;
}

it("resolveDefaultOwnerQuoteRoots includes both <HOME>/.claude and CLAUDE_CONFIG_DIR while deduplicating aliases", () => {
  const work = makeTempDir("oq-roots-unit-");
  const home = join(work, "home");
  const alt = join(work, "claude-alt");
  const xdgData = join(work, "xdg-data");
  const homeClaude = join(home, ".claude");
  mkdirSync(homeClaude, { recursive: true });
  mkdirSync(alt, { recursive: true });

  const linkToHomeClaude = join(work, "claude-home-link");
  symlinkSync(homeClaude, linkToHomeClaude, "dir");

  const baseEnv = { HOME: home, XDG_DATA_HOME: xdgData };
  const withoutAlt = resolveDefaultOwnerQuoteRoots(baseEnv);
  expect(withoutAlt).toEqual([resolve(homeClaude), resolve(join(home, ".gemini", "antigravity-cli"))]);

  const withBlank = resolveDefaultOwnerQuoteRoots({ ...baseEnv, CLAUDE_CONFIG_DIR: "   " });
  expect(withBlank).toEqual(withoutAlt);

  const withDistinctAlt = resolveDefaultOwnerQuoteRoots({ ...baseEnv, CLAUDE_CONFIG_DIR: alt });
  expect(withDistinctAlt).toEqual([
    resolve(homeClaude),
    resolve(alt),
    resolve(join(home, ".gemini", "antigravity-cli")),
  ]);

  const canonicalClaude = realpathSync(homeClaude);
  for (const alias of [
    homeClaude,
    `${homeClaude}/`,
    join(home, "sub", "..", ".claude"),
    linkToHomeClaude,
  ]) {
    const deduped = resolveDefaultOwnerQuoteRoots({ ...baseEnv, CLAUDE_CONFIG_DIR: alias });
    const matching = deduped.filter((r) => {
      try {
        return realpathSync(r) === canonicalClaude;
      } catch (err: unknown) {
        if (err instanceof Error) return false;
        throw err;
      }
    });
    expect(matching).toHaveLength(1);
  }
});

it("preserves cached records across A -> B -> A switches while pruning files deleted from active roots", () => {
  const work = makeTempDir("oq-switch-unit-");
  const home = join(work, "home");
  const accA = join(work, "claude-acc-a");
  const accB = join(work, "claude-acc-b");
  const cacheDir = join(work, "cache");
  const baseEnv = { HOME: home, XDG_DATA_HOME: join(work, "xdg-data") };

  const quoteHome = "默认目录原话：所有发版变更清单在推送前都必须核对版本号与回滚步骤";
  const quoteA = "账号甲原话：导出报表里的敏感字段一律先在本地脱敏后再生成预览文件";
  const quoteADeleted = "账号甲临时原话：这份对话文件被物理删除以后下一次同步必须清理它的索引";
  const quoteB = "账号乙原话：归档任务每天凌晨两点执行并且保留最近十四天内的操作记录";

  writeClaudeQuote(join(home, ".claude"), "s-home", quoteHome);
  writeClaudeQuote(accA, "s-a1", quoteA);
  const fileADeleted = writeClaudeQuote(accA, "s-a2", quoteADeleted);
  const fileB = writeClaudeQuote(accB, "s-b1", quoteB);

  const rootsA = resolveDefaultOwnerQuoteRoots({ ...baseEnv, CLAUDE_CONFIG_DIR: accA });
  const rootsB = resolveDefaultOwnerQuoteRoots({ ...baseEnv, CLAUDE_CONFIG_DIR: accB });

  expect(updateOwnerQuoteCache({ roots: rootsA, cacheDir }).bytesRead).toBeGreaterThan(0);

  const expectedBSize = Buffer.byteLength(
    `${JSON.stringify({ type: "user", message: { role: "user", content: quoteB } })}\n`,
    "utf8",
  );
  expect(updateOwnerQuoteCache({ roots: rootsB, cacheDir }).bytesRead).toBe(expectedBSize);

  expect(updateOwnerQuoteCache({ roots: rootsA, cacheDir }).bytesRead).toBe(0);
  expect(checkTextAgainstOwnerQuoteCache({ roots: rootsA, cacheDir, text: quoteHome }).matched).toBe(true);
  expect(checkTextAgainstOwnerQuoteCache({ roots: rootsA, cacheDir, text: quoteA }).matched).toBe(true);
  expect(checkTextAgainstOwnerQuoteCache({ roots: rootsA, cacheDir, text: quoteB }).matched).toBe(true);

  rmSync(fileADeleted);
  updateOwnerQuoteCache({ roots: rootsA, cacheDir });
  expect(checkTextAgainstOwnerQuoteCache({ roots: rootsA, cacheDir, text: quoteADeleted }).matched).toBe(false);
  expect(fileB.length).toBeGreaterThan(0);
  expect(updateOwnerQuoteCache({ roots: rootsB, cacheDir }).bytesRead).toBe(0);
});
