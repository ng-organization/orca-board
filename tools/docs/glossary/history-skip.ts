import { execFile } from "node:child_process";
import { formatUnknownError, RepoRelativePathSchema } from "../../quality/check-shared.ts";
import { parseDecisionsDocument, type ParsedEntry } from "../decisions/decisions-parser.ts";
import { getGlossaryMatcher, type GlossaryCheckSource, type ParsedGlossary } from "./types.ts";

/**
 * 历史记录「别说」排除规则（#727）：
 * - `docs/decisions.md` 与 `docs/adr/*.md` 仍保留在扫描目标中并计入 `checkedFileCount`；
 * - 比较基准默认取 `git merge-base HEAD origin/main`，也可经 `--base <git 提交>` 显式指定（如 CI `push` 到 `main`）：
 *   1) `docs/decisions.md`：仅当基准中存在相同编号且 `rawNumber` 与 `contentWithoutAnnotation` 完全一致的旧条目行
 *      （含开头追加改写标注）才跳过「别说」检查（同号最多跳过一次）；篡改旧条目正文、前置伪造同号行、新条目与说明行照常检查。
 *   2) `docs/adr/*.md`：基准中已存在且未修改的历史行跳过「别说」检查；新增 ADR 文件与对旧 ADR 新增/修改的行照常检查。
 * - 省略 `--base` 时，若不在 git 仓库、缺少 `origin/main` 或基准无该文件，则退回不跳过任何行以保证安全。
 */

const DECISIONS_HISTORY_PATH = "docs/decisions.md";
const ADR_HISTORY_PREFIX = "docs/adr/";
const EMPTY_SKIP_LINES: ReadonlySet<number> = new Set<number>();
const MAX_LCS_CELLS = 4_000_000;
const HEX_OID_RE = /^[0-9a-f]{40,64}$/iu;
const ALL_ZERO_OID_RE = /^0{40,}$/u;
const PRESERVED_GIT_ENV_KEYS: ReadonlySet<string> = new Set([
  "GIT_CONFIG_GLOBAL",
  "GIT_CONFIG_NOSYSTEM",
  "GIT_CONFIG_SYSTEM",
  "GIT_EXEC_PATH",
]);
const UTF8_DECODER_FATAL = new TextDecoder("utf-8", { fatal: true });
const UTF8_DECODER_LENIENT = new TextDecoder("utf-8", { fatal: false });

type HistoricalTargetKind = "decisions" | "adr";

function classifyHistoricalTarget(filePath: string): HistoricalTargetKind | null {
  if (filePath === DECISIONS_HISTORY_PATH) return "decisions";
  if (filePath.startsWith(ADR_HISTORY_PREFIX) && filePath.endsWith(".md")) return "adr";
  return null;
}

function stripLeadingBom(content: string): string {
  return content.startsWith("\uFEFF") ? content.slice(1) : content;
}

function indexFirstEntryByNumber(entries: readonly ParsedEntry[]): ReadonlyMap<number, ParsedEntry> {
  const byNumber = new Map<number, ParsedEntry>();
  for (const entry of entries) {
    if (!byNumber.has(entry.number)) byNumber.set(entry.number, entry);
  }
  return byNumber;
}

/** 计算 `docs/decisions.md` 中应跳过「别说」检查的旧条目行号（1-based）。 */
export function computeDecisionsHistoricalSkipLines(
  baseContent: string,
  headContent: string,
): ReadonlySet<number> {
  const baseDoc = parseDecisionsDocument(stripLeadingBom(baseContent));
  if (baseDoc.entries.length === 0) return EMPTY_SKIP_LINES;
  const baseByNumber = indexFirstEntryByNumber(baseDoc.entries);
  const headDoc = parseDecisionsDocument(stripLeadingBom(headContent));
  const matchedNumbers = new Set<number>();
  const skipLines = new Set<number>();
  for (const entry of headDoc.entries) {
    const baseEntry = baseByNumber.get(entry.number);
    if (
      baseEntry !== undefined &&
      !matchedNumbers.has(entry.number) &&
      entry.rawNumber === baseEntry.rawNumber &&
      entry.contentWithoutAnnotation === baseEntry.contentWithoutAnnotation
    ) {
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

/** 基于行级公共前后缀与 LCS 计算 `docs/adr/*.md` 中未改动的历史行号（1-based）。 */
export function computeAdrHistoricalSkipLines(
  baseContent: string,
  headContent: string,
): ReadonlySet<number> {
  const baseLines = stripLeadingBom(baseContent).split(/\r?\n/u);
  const headLines = stripLeadingBom(headContent).split(/\r?\n/u);
  const skipLines = new Set<number>();

  let prefix = 0;
  while (prefix < baseLines.length && prefix < headLines.length && baseLines[prefix] === headLines[prefix]) {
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

async function tryReadBaseFileText(
  filePath: string,
  readBaseFileText: (path: string) => Promise<string | null>,
): Promise<{ readonly ok: true; readonly text: string | null } | { readonly ok: false; readonly reason: string }> {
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
  if (kind === null || params.source.readBaseFileText === undefined) return EMPTY_SKIP_LINES;
  const matcher = getGlossaryMatcher(params.glossary);
  if (matcher.canPrefilterRawText && !matcher.mayContainAvoid(params.headContent, false)) {
    return EMPTY_SKIP_LINES;
  }
  const baseAttempt = await tryReadBaseFileText(params.filePath, params.source.readBaseFileText);
  if (!baseAttempt.ok || baseAttempt.text === null) return EMPTY_SKIP_LINES;
  return kind === "decisions"
    ? computeDecisionsHistoricalSkipLines(baseAttempt.text, params.headContent)
    : computeAdrHistoricalSkipLines(baseAttempt.text, params.headContent);
}

function buildIsolatedGitEnv(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (!key.startsWith("GIT_") || PRESERVED_GIT_ENV_KEYS.has(key)) env[key] = value;
  }
  return env;
}

type GitCaptureOutcome =
  | { readonly ok: true; readonly stdout: Buffer }
  | { readonly ok: false; readonly detail: string };

function runGitCapture(cwd: string, args: readonly string[]): Promise<GitCaptureOutcome> {
  return new Promise((resolveRun) => {
    execFile(
      "git",
      args,
      { cwd, env: buildIsolatedGitEnv(), encoding: "buffer", maxBuffer: 64 * 1024 * 1024 },
      (error, stdout, stderr) => {
        if (error === null) {
          resolveRun({ ok: true, stdout });
          return;
        }
        const errText = UTF8_DECODER_LENIENT.decode(stderr).trim();
        resolveRun({ ok: false, detail: errText.length > 0 ? errText : error.message });
      },
    );
  });
}

async function runGitStdoutOrNull(cwd: string, args: readonly string[]): Promise<Buffer | null> {
  const outcome = await runGitCapture(cwd, args);
  return outcome.ok ? outcome.stdout : null;
}

function decodeUtf8(
  buffer: Buffer,
): { readonly ok: true; readonly text: string } | { readonly ok: false; readonly reason: "contains_nul" | "invalid_utf8" } {
  if (buffer.includes(0)) return { ok: false, reason: "contains_nul" };
  try {
    return { ok: true, text: UTF8_DECODER_FATAL.decode(buffer) };
  } catch {
    return { ok: false, reason: "invalid_utf8" };
  }
}

/** 校验并解析显式传入的 `--base <commit>`，非法或无法解析时直接抛错拒绝回退到 `merge-base`。 */
export async function resolveExplicitGlossaryBase(cwd: string, rawBase: string): Promise<string> {
  const candidate = rawBase.trim();
  if (candidate.length === 0) {
    throw new Error("参数 --base 不能为空，已拒绝回退到 merge-base；请传入有效的 git 提交。");
  }
  if (ALL_ZERO_OID_RE.test(candidate)) {
    throw new Error(`参数 --base 不能为全 0 提交哈希（${candidate}），已拒绝回退到 merge-base。`);
  }
  if (candidate.startsWith("-")) {
    throw new Error(`参数 --base 取值不合法（不能以 "-" 开头）："${candidate}"。`);
  }
  const verified = await runGitCapture(cwd, ["rev-parse", "--verify", "--quiet", `${candidate}^{commit}`]);
  if (!verified.ok) {
    throw new Error(`无法解析 --base 指定的提交 "${candidate}"（${verified.detail}），已拒绝回退到 merge-base。`);
  }
  const decodedOid = decodeUtf8(verified.stdout);
  const oid = decodedOid.ok ? decodedOid.text.trim() : "";
  if (!HEX_OID_RE.test(oid) || ALL_ZERO_OID_RE.test(oid)) {
    throw new Error(`解析 --base "${candidate}" 未返回有效提交哈希，已拒绝回退到 merge-base。`);
  }
  return oid;
}

function parseLsTreeBlobs(rawTree: string): ReadonlyMap<string, string> {
  const blobShaByPath = new Map<string, string>();
  for (const entry of rawTree.split("\0")) {
    if (entry.length === 0) continue;
    const tabIdx = entry.indexOf("\t");
    if (tabIdx <= 0) continue;
    const [, objType, objSha] = entry.slice(0, tabIdx).split(" ");
    const relPath = entry.slice(tabIdx + 1);
    if (objType === "blob" && objSha !== undefined && HEX_OID_RE.test(objSha) && relPath.length > 0) {
      blobShaByPath.set(relPath, objSha);
    }
  }
  return blobShaByPath;
}

async function resolveDefaultMergeBaseOid(cwd: string): Promise<string | null> {
  const mergeBaseBuf = await runGitStdoutOrNull(cwd, ["merge-base", "HEAD", "origin/main"]);
  if (mergeBaseBuf === null) return null;
  const oid = mergeBaseBuf.toString("utf8").trim();
  return HEX_OID_RE.test(oid) && !ALL_ZERO_OID_RE.test(oid) ? oid : null;
}

async function loadBaseBlobIndex(cwd: string, baseCommit?: string): Promise<ReadonlyMap<string, string> | null> {
  const resolvedOid =
    baseCommit !== undefined
      ? await resolveExplicitGlossaryBase(cwd, baseCommit)
      : await resolveDefaultMergeBaseOid(cwd);
  if (resolvedOid === null) return null;
  const treeBuf = await runGitStdoutOrNull(cwd, [
    "ls-tree", "-r", "-z", resolvedOid, "--", DECISIONS_HISTORY_PATH, ADR_HISTORY_PREFIX,
  ]);
  return treeBuf === null ? null : parseLsTreeBlobs(treeBuf.toString("utf8"));
}

/** 创建基于显式 `baseCommit` 或默认 `git merge-base HEAD origin/main` 的历史基准文本读取器。 */
export function createGitBaseFileReader(
  cwd: string,
  baseCommit?: string,
): (filePath: string) => Promise<string | null> {
  let blobIndexPromise: Promise<ReadonlyMap<string, string> | null> | null = null;
  const blobContentCache = new Map<string, Promise<string | null>>();

  return async (filePath: string): Promise<string | null> => {
    const safePath = RepoRelativePathSchema.parse(filePath);
    blobIndexPromise ??= loadBaseBlobIndex(cwd, baseCommit);
    const blobSha = (await blobIndexPromise)?.get(safePath);
    if (blobSha === undefined) return null;

    let cached = blobContentCache.get(blobSha);
    if (cached === undefined) {
      cached = runGitStdoutOrNull(cwd, ["cat-file", "blob", blobSha]).then((buf) => {
        if (buf === null) return null;
        const decoded = decodeUtf8(buf);
        return decoded.ok ? decoded.text : null;
      });
      blobContentCache.set(blobSha, cached);
    }
    return cached;
  };
}
