import { execFile } from "node:child_process";
import { formatUnknownError, RepoRelativePathSchema } from "../../quality/check-shared.ts";
import { parseDecisionsDocument } from "../decisions/decisions-parser.ts";
import {
  getGlossaryMatcher,
  type GlossaryCheckSource,
  type ParsedGlossary,
} from "./types.ts";

/**
 * 历史记录「别说」排除规则（#727）：
 * - `docs/decisions.md` 与 `docs/adr/*.md` 仍保留在扫描目标中并计入 `checkedFileCount`；
 * - 比较基准默认取 `git merge-base HEAD origin/main`（与 `check-decisions.ts` 一致）：
 *   1) `docs/decisions.md`：基准中已存在的决定条目编号，在当前文件中对应编号的旧条目行（含开头追加改写标注）跳过「别说」检查；
 *      新增条目编号与非条目说明行照常检查。
 *   2) `docs/adr/*.md`：基准中已存在且未修改的历史行跳过「别说」检查；新增 ADR 文件与对旧 ADR 新增/修改的行照常检查。
 * - 若不在 git 仓库、缺少 `origin/main` 或基准中不存在该文件，则退回不跳过任何行以保证安全。
 */

const DECISIONS_HISTORY_PATH = "docs/decisions.md";
const ADR_HISTORY_PREFIX = "docs/adr/";
const EMPTY_SKIP_LINES: ReadonlySet<number> = new Set<number>();
const MAX_LCS_CELLS = 4_000_000;
const HEX_OID_RE = /^[0-9a-f]{40,64}$/iu;
const PRESERVED_GIT_ENV_KEYS: ReadonlySet<string> = new Set([
  "GIT_CONFIG_GLOBAL",
  "GIT_CONFIG_NOSYSTEM",
  "GIT_CONFIG_SYSTEM",
  "GIT_EXEC_PATH",
]);
const UTF8_DECODER_FATAL = new TextDecoder("utf-8", { fatal: true });

type HistoricalTargetKind = "decisions" | "adr";

function classifyHistoricalTarget(filePath: string): HistoricalTargetKind | null {
  if (filePath === DECISIONS_HISTORY_PATH) return "decisions";
  if (filePath.startsWith(ADR_HISTORY_PREFIX) && filePath.endsWith(".md")) return "adr";
  return null;
}

function stripLeadingBom(content: string): string {
  return content.startsWith("\uFEFF") ? content.slice(1) : content;
}

/**
 * 计算 `docs/decisions.md` 中应跳过「别说」检查的旧条目行号（1-based）。
 */
export function computeDecisionsHistoricalSkipLines(
  baseContent: string,
  headContent: string,
): ReadonlySet<number> {
  const baseDoc = parseDecisionsDocument(stripLeadingBom(baseContent));
  if (baseDoc.entries.length === 0) return EMPTY_SKIP_LINES;
  const baseNumbers = new Set(baseDoc.entries.map((entry) => entry.number));
  const headDoc = parseDecisionsDocument(stripLeadingBom(headContent));
  const matchedNumbers = new Set<number>();
  const skipLines = new Set<number>();
  for (const entry of headDoc.entries) {
    if (baseNumbers.has(entry.number) && !matchedNumbers.has(entry.number)) {
      matchedNumbers.add(entry.number);
      skipLines.add(entry.line);
    }
  }
  return skipLines;
}

function buildSuffixLcsTable(
  baseLines: readonly string[],
  headLines: readonly string[],
  offset: number,
  bLen: number,
  hLen: number,
): Int32Array {
  const stride = hLen + 1;
  const dp = new Int32Array((bLen + 1) * stride);
  for (let i = bLen - 1; i >= 0; i -= 1) {
    const baseLine = baseLines[offset + i];
    const rowOffset = i * stride;
    const nextRowOffset = (i + 1) * stride;
    for (let j = hLen - 1; j >= 0; j -= 1) {
      dp[rowOffset + j] =
        baseLine === headLines[offset + j]
          ? (dp[nextRowOffset + j + 1] ?? 0) + 1
          : Math.max(dp[nextRowOffset + j] ?? 0, dp[rowOffset + j + 1] ?? 0);
    }
  }
  return dp;
}

function appendMiddleLcsMatches(
  baseLines: readonly string[],
  headLines: readonly string[],
  offset: number,
  bLen: number,
  hLen: number,
  skipLines: Set<number>,
): void {
  if (bLen <= 0 || hLen <= 0 || bLen * hLen > MAX_LCS_CELLS) return;
  const stride = hLen + 1;
  const dp = buildSuffixLcsTable(baseLines, headLines, offset, bLen, hLen);
  let i = 0;
  let j = 0;
  while (i < bLen && j < hLen) {
    if (baseLines[offset + i] === headLines[offset + j]) {
      skipLines.add(offset + j + 1);
      i += 1;
      j += 1;
    } else if ((dp[(i + 1) * stride + j] ?? 0) >= (dp[i * stride + j + 1] ?? 0)) {
      i += 1;
    } else {
      j += 1;
    }
  }
}

/**
 * 基于行级公共前后缀与 LCS 计算 `docs/adr/*.md` 中未改动的历史行号（1-based）。
 */
export function computeAdrHistoricalSkipLines(
  baseContent: string,
  headContent: string,
): ReadonlySet<number> {
  const baseLines = stripLeadingBom(baseContent).split(/\r?\n/u);
  const headLines = stripLeadingBom(headContent).split(/\r?\n/u);
  const skipLines = new Set<number>();

  let prefix = 0;
  while (
    prefix < baseLines.length &&
    prefix < headLines.length &&
    baseLines[prefix] === headLines[prefix]
  ) {
    skipLines.add(prefix + 1);
    prefix += 1;
  }

  let suffix = 0;
  while (
    baseLines.length - suffix > prefix &&
    headLines.length - suffix > prefix &&
    baseLines[baseLines.length - 1 - suffix] === headLines[headLines.length - 1 - suffix]
  ) {
    skipLines.add(headLines.length - suffix);
    suffix += 1;
  }

  appendMiddleLcsMatches(
    baseLines,
    headLines,
    prefix,
    baseLines.length - prefix - suffix,
    headLines.length - prefix - suffix,
    skipLines,
  );
  return skipLines;
}

type BaseReadAttempt =
  | { readonly ok: true; readonly text: string | null }
  | { readonly ok: false; readonly reason: string };

async function tryReadBaseFileText(
  filePath: string,
  readBaseFileText: (path: string) => Promise<string | null>,
): Promise<BaseReadAttempt> {
  try {
    return { ok: true, text: await readBaseFileText(filePath) };
  } catch (err: unknown) {
    return { ok: false, reason: formatUnknownError(err) };
  }
}

export async function resolveHistoricalSkipLines(params: {
  readonly filePath: string;
  readonly headContent: string;
  readonly glossary: ParsedGlossary;
  readonly source: GlossaryCheckSource;
}): Promise<ReadonlySet<number>> {
  const kind = classifyHistoricalTarget(params.filePath);
  if (kind === null || params.source.readBaseFileText === undefined) {
    return EMPTY_SKIP_LINES;
  }
  const matcher = getGlossaryMatcher(params.glossary);
  if (matcher.canPrefilterRawText && !matcher.mayContainAvoid(params.headContent, false)) {
    return EMPTY_SKIP_LINES;
  }
  const baseAttempt = await tryReadBaseFileText(params.filePath, params.source.readBaseFileText);
  if (!baseAttempt.ok || baseAttempt.text === null) {
    return EMPTY_SKIP_LINES;
  }
  return kind === "decisions"
    ? computeDecisionsHistoricalSkipLines(baseAttempt.text, params.headContent)
    : computeAdrHistoricalSkipLines(baseAttempt.text, params.headContent);
}

function buildIsolatedGitEnv(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (!key.startsWith("GIT_") || PRESERVED_GIT_ENV_KEYS.has(key)) {
      env[key] = value;
    }
  }
  return env;
}

function runGitStdoutOrNull(cwd: string, args: readonly string[]): Promise<Buffer | null> {
  return new Promise((resolveRun) => {
    execFile(
      "git",
      args,
      { cwd, env: buildIsolatedGitEnv(), encoding: "buffer", maxBuffer: 64 * 1024 * 1024 },
      (error, stdout) => {
        resolveRun(error === null ? stdout : null);
      },
    );
  });
}

function parseLsTreeBlobs(rawTree: string): ReadonlyMap<string, string> {
  const blobShaByPath = new Map<string, string>();
  for (const entry of rawTree.split("\0")) {
    if (entry.length === 0) continue;
    const tabIdx = entry.indexOf("\t");
    if (tabIdx <= 0) continue;
    const metaParts = entry.slice(0, tabIdx).split(" ");
    const objType = metaParts[1];
    const objSha = metaParts[2];
    const relPath = entry.slice(tabIdx + 1);
    if (objType === "blob" && objSha !== undefined && HEX_OID_RE.test(objSha) && relPath.length > 0) {
      blobShaByPath.set(relPath, objSha);
    }
  }
  return blobShaByPath;
}

async function loadMergeBaseBlobIndex(cwd: string): Promise<ReadonlyMap<string, string> | null> {
  const mergeBaseBuf = await runGitStdoutOrNull(cwd, ["merge-base", "HEAD", "origin/main"]);
  if (mergeBaseBuf === null) return null;
  const baseCommit = mergeBaseBuf.toString("utf8").trim();
  if (!HEX_OID_RE.test(baseCommit)) return null;
  const treeBuf = await runGitStdoutOrNull(cwd, ["ls-tree", "-r", "-z", baseCommit]);
  if (treeBuf === null) return null;
  return parseLsTreeBlobs(treeBuf.toString("utf8"));
}

function tryDecodeUtf8(
  buffer: Buffer,
): { readonly ok: true; readonly text: string } | { readonly ok: false; readonly reason: string } {
  try {
    return { ok: true, text: UTF8_DECODER_FATAL.decode(buffer) };
  } catch (err: unknown) {
    return { ok: false, reason: formatUnknownError(err) };
  }
}

function decodeUtf8OrNull(buffer: Buffer): string | null {
  if (buffer.includes(0)) return null;
  const decoded = tryDecodeUtf8(buffer);
  return decoded.ok ? decoded.text : null;
}

/**
 * 创建基于 `git merge-base HEAD origin/main` 的基准文本读取器；非 git 仓库或缺少 `origin/main` 时安全返回 `null`。
 */
export function createGitBaseFileReader(
  cwd: string,
): (filePath: string) => Promise<string | null> {
  let blobIndexPromise: Promise<ReadonlyMap<string, string> | null> | null = null;
  const blobContentCache = new Map<string, Promise<string | null>>();

  const getBlobIndex = (): Promise<ReadonlyMap<string, string> | null> => {
    blobIndexPromise ??= loadMergeBaseBlobIndex(cwd);
    return blobIndexPromise;
  };

  return async (filePath: string): Promise<string | null> => {
    const safePath = RepoRelativePathSchema.parse(filePath);
    const index = await getBlobIndex();
    const blobSha = index?.get(safePath);
    if (blobSha === undefined) return null;

    let cached = blobContentCache.get(blobSha);
    if (cached === undefined) {
      cached = runGitStdoutOrNull(cwd, ["cat-file", "blob", blobSha]).then((buf) =>
        buf === null ? null : decodeUtf8OrNull(buf),
      );
      blobContentCache.set(blobSha, cached);
    }
    return cached;
  };
}
