import { LAUNCHER_BIN_NAME } from "@orca-board/host-runtime";
import { ALLOWED_LOCAL_BIN_NAMES, findExternalScriptPaths } from "./external-script-paths.ts";

/** 各平台与包管理器的默认目录，只允许写在 packages/host-runtime/src/paths/ 里。 */
const DEFAULT_PLATFORM_DIR_PREFIXES = [
  "/opt/homebrew",
  "/usr/local/Cellar",
  "/usr/local/bin",
  "/home/linuxbrew",
  "/nix/store",
  "/nix/var/nix/profiles/default/bin",
  "/run/current-system/sw/bin",
  "/etc/profiles/per-user",
  "/snap/bin",
  "/Applications",
] as const;

const PATHS_MODULE_RE = /^packages\/host-runtime\/src\/paths\//u;
const I18N_FILE_RE = /^packages\/i18n\//u;
const ADR_FILE_RE = /^docs\/adr\//u;
const SOURCE_CODE_EXT_RE = /\.(?:ts|tsx|mts|cts|js|jsx|mjs|cjs)$/u;
const TEST_FILE_EXT_RE = /\.test\.(?:ts|tsx|mts|cts|js|jsx|mjs|cjs)$/u;
const TEST_FIXTURE_OR_HELPER_RE =
  /(?:^|\/)[^/]+(?:-fixture|\.integration-helper|\.e2e-helper|\.acceptance-helper|-test-helper)\.ts$/u;
const SHELL_OR_HOOK_RE = /(?:^|\/)(?:[^/]+\.sh)$|^\.githooks\//u;
const TOML_FILE_RE = /\.toml$/u;

export const RULES_DEFINITION_FILE = "tools/quality/external-scripts/hardcoded-location-rules.ts";
export const LOCAL_BIN_ALLOWLIST_FILE = "tools/quality/external-scripts/external-script-paths.ts";
export const PYTHON3_RULES_FILES: ReadonlySet<string> = new Set([
  RULES_DEFINITION_FILE,
  "tools/quality/external-scripts/source-literal-scanner.ts",
]);

const MARKER_PLACEHOLDER = `\`${["STOP", "GAP"].join("")}(#工单号)\``;

const EXTERNAL_SCRIPT_HOW_TO_FIX =
  `别人的机器上没有它。请改用仓库里的命令或 \`orca\` 命令；真要过渡，在同一行写 ${MARKER_PLACEHOLDER}，指向没关的单（见 docs/external-scripts.md）`;

const LOCAL_BIN_HOW_TO_FIX =
  `请不要写死 ~/.local/bin/ 下的非 orca 程序，改用 PATH 查找或读配置；真要过渡，在同一行写 ${MARKER_PLACEHOLDER}（见 docs/external-scripts.md）`;

const DEFAULT_DIR_HOW_TO_FIX =
  `默认目录只许写在 packages/host-runtime/src/paths/ 路径模块里，请移到该模块并从那里引用；真要过渡，在同一行写 ${MARKER_PLACEHOLDER}（见 docs/external-scripts.md）`;

const BARE_PYTHON3_HOW_TO_FIX =
  `请不要直接写 python3，改用 node 或配置项；确需探测时把程序名和探测放在 packages/host-runtime/src/paths/ 并从那里引用，缺程序提示写进 packages/i18n/；真要过渡，在同一行写 ${MARKER_PLACEHOLDER}（见 docs/external-scripts.md）`;

type HardcodedLocationKind =
  | "external-script"
  | "local-bin"
  | "default-dir"
  | "bare-python3";

export interface HardcodedLocationHit {
  readonly line: number;
  readonly column: number;
  readonly raw: string;
  readonly kind: HardcodedLocationKind;
  readonly message: string;
}

const HIT_PRIORITY: Readonly<Record<HardcodedLocationKind, number>> = {
  "default-dir": 4,
  "local-bin": 3,
  "bare-python3": 2,
  "external-script": 1,
};

/** 路径里不能继续吞掉的分隔符，与 external-script-paths.ts 保持一致。 */
const PATH_END_CHARS = "\\s\"'`()|&;,:<>{}\\\\，。；：、！？（）「」『』【】《》“”‘’…";
const PATH_SEG_CHAR = `[^/${PATH_END_CHARS}]`;
const PATH_BODY = `[^${PATH_END_CHARS}]*`;

const DEFAULT_DIR_RE = new RegExp(
  `(?<![\\w./~$}-])(?:${DEFAULT_PLATFORM_DIR_PREFIXES.map((prefix) => prefix.replaceAll("/", "\\/")).join("|")})(?![A-Za-z0-9_-])(?:/${PATH_BODY})?`,
  "gu",
);

const VARIABLE_END = '(?:\\\\?")?/';
const LOCAL_BIN_HOME_PREFIX =
  `(?:(?<![\\w.~/-])~/|\\$(?:HOME|\\{HOME\\})${VARIABLE_END}|(?<absHome>(?<![\\w./~$}-])/(?:home|Users)/(?!\\.+/)(?:[\\p{L}\\p{N}._@+$-]|\\{\\w+\\})+/))`;

const LOCAL_BIN_TEXT_RE = new RegExp(
  `${LOCAL_BIN_HOME_PREFIX}\\.local/bin/(?<program>${PATH_SEG_CHAR}+)`,
  "gu",
);

/** 源码里额外拦变量拼接的 .local/bin/<程序>（如 `${homeDir}/.local/bin/x`、`.local/bin/${BIN}`）。 */
const LOCAL_BIN_SOURCE_RE = new RegExp(
  `(?:${LOCAL_BIN_HOME_PREFIX}|(?<![A-Za-z0-9_]))\\.local/bin/(?<program>${PATH_SEG_CHAR}+)`,
  "gu",
);

/** 非注释脚本/源码/配置里的 python3 单词（反向拦截：只放过明确是纯数据的写法）。 */
const BARE_PYTHON3_WORD_RE = /(?<![A-Za-z0-9_-])(?<cmd>python3)(?![A-Za-z0-9_-])/gu;

/** 粗筛文本：完全不含相关关键词的源码文件直接跳过 AST 解析。 */
export const SOURCE_PREFILTER_RE = new RegExp(
  [
    "\\.local",
    "python3",
    "~/",
    "\\$HOME",
    "\\$\\{HOME\\}",
    "\\$XDG_",
    "\\$\\{XDG_",
    "\\.cache/",
    "/home/",
    "/Users/",
    ...DEFAULT_PLATFORM_DIR_PREFIXES.map((prefix) => prefix.replaceAll("/", "\\/")),
  ].join("|"),
  "u",
);

export function isPathsModuleFile(file: string): boolean {
  return PATHS_MODULE_RE.test(file);
}

export function isI18nFile(file: string): boolean {
  return I18N_FILE_RE.test(file);
}

export function isPython3AllowedFile(file: string): boolean {
  return isPathsModuleFile(file) || isI18nFile(file) || PYTHON3_RULES_FILES.has(file);
}

export function isAdrFile(file: string): boolean {
  return ADR_FILE_RE.test(file);
}

export function isTestFixtureOrHelperFile(file: string): boolean {
  if (file.startsWith("packages/charters/") || file.startsWith("docs/")) return false;
  return TEST_FIXTURE_OR_HELPER_RE.test(file);
}

export function isSourceCodeFile(file: string): boolean {
  return SOURCE_CODE_EXT_RE.test(file);
}

export function isTestFile(file: string): boolean {
  return TEST_FILE_EXT_RE.test(file);
}

export function isShellOrHookFile(file: string): boolean {
  return SHELL_OR_HOOK_RE.test(file);
}

export function isTomlFile(file: string): boolean {
  return TOML_FILE_RE.test(file);
}

function isCommentBoundary(line: string, index: number): boolean {
  if (index === 0) return true;
  const prev = line[index - 1];
  return prev !== undefined && /[\s;&|]/u.test(prev);
}

function stripTrailingHashComment(line: string, preserveShebang = false): string {
  let quote: "'" | '"' | null = null;
  let escaped = false;
  const startIndex = preserveShebang && line.startsWith("#!") ? 2 : 0;
  for (let i = startIndex; i < line.length; i += 1) {
    const ch = line[i];
    if (escaped) {
      escaped = false;
    } else if (ch === "\\" && quote !== "'") {
      escaped = true;
    } else if (quote !== null) {
      if (ch === quote) quote = null;
    } else if (ch === "'" || ch === '"') {
      quote = ch;
    } else if (ch === "#" && isCommentBoundary(line, i)) {
      return line.slice(0, i);
    }
  }
  return line;
}

function isAllowedLocalBinProgram(rawProgram: string, isAbsoluteHome: boolean): boolean {
  const cleaned = rawProgram.replace(/\.+$/u, "");
  // 真实个人主目录绝对路径只放行 orca（#1208 原有口径），git/gh/orca-claude-statusline 交由 external-script 规则拦下。
  if (isAbsoluteHome) return cleaned === LAUNCHER_BIN_NAME;
  return ALLOWED_LOCAL_BIN_NAMES.has(cleaned);
}

function trimTrailingDots(raw: string): string {
  return raw.replace(/\.+$/u, "");
}

function findDefaultDirRanges(
  line: string,
): readonly { readonly start: number; readonly end: number; readonly raw: string }[] {
  const ranges: { start: number; end: number; raw: string }[] = [];
  for (const match of line.matchAll(DEFAULT_DIR_RE)) {
    const raw = trimTrailingDots(match[0]);
    if (raw.length === 0) continue;
    ranges.push({ start: match.index, end: match.index + raw.length, raw });
  }
  return ranges;
}

function createLocalBinHit(line: number, column: number, raw: string): HardcodedLocationHit {
  return {
    line,
    column,
    raw,
    kind: "local-bin",
    message: `写死了非放行程序位置 "${raw}"：${LOCAL_BIN_HOW_TO_FIX}`,
  };
}

/** 为分参拼接（如 `join(homeDir, ".local", "bin", "tool")`）构造违规记录。 */
export function createJoinedLocalBinHit(line: number, column: number, program: string): HardcodedLocationHit {
  return createLocalBinHit(line, column, `.local/bin/${program}`);
}

function findLocalBinHits(
  line: string,
  lineNumber: number,
  colOffset: number,
  allowRelativeLocalBin: boolean,
): readonly HardcodedLocationHit[] {
  const hits: HardcodedLocationHit[] = [];
  const pattern = allowRelativeLocalBin ? LOCAL_BIN_SOURCE_RE : LOCAL_BIN_TEXT_RE;
  for (const match of line.matchAll(pattern)) {
    const program = match.groups?.["program"] ?? "";
    const isAbsoluteHome = match.groups?.["absHome"] !== undefined;
    const cleaned = trimTrailingDots(program);
    if (isAllowedLocalBinProgram(cleaned, isAbsoluteHome)) continue;
    // 绝对主目录 + 仅相对放行名单里的名字，交给 findExternalScriptPaths 报个人主目录违规，不重复。
    if (isAbsoluteHome && ALLOWED_LOCAL_BIN_NAMES.has(cleaned)) continue;
    const raw = trimTrailingDots(match[0]);
    hits.push(createLocalBinHit(lineNumber, colOffset + match.index + 1, raw));
  }
  return hits;
}

function findBarePython3Matches(
  text: string,
  pattern: RegExp,
  lineNumber: number,
  colOffset: number,
): readonly HardcodedLocationHit[] {
  const hits: HardcodedLocationHit[] = [];
  for (const match of text.matchAll(pattern)) {
    const cmd = match.groups?.["cmd"];
    if (cmd === undefined) continue;
    const offsetInMatch = match[0].lastIndexOf(cmd);
    if (offsetInMatch < 0) continue;
    hits.push(createBarePython3Hit(lineNumber, colOffset + match.index + offsetInMatch + 1));
  }
  return hits;
}

export function findBarePython3InShellLine(
  line: string,
  lineNumber: number,
  colOffset: number,
  preserveShebang = false,
): readonly HardcodedLocationHit[] {
  const codePart = stripTrailingHashComment(line, preserveShebang);
  if (codePart.trim().length === 0) return [];
  return findBarePython3Matches(codePart, BARE_PYTHON3_WORD_RE, lineNumber, colOffset);
}

function createBarePython3Hit(line: number, column: number): HardcodedLocationHit {
  return {
    line,
    column,
    raw: "python3",
    kind: "bare-python3",
    message: `裸调外部程序 "python3"：${BARE_PYTHON3_HOW_TO_FIX}`,
  };
}

export function deduplicateHits(hits: readonly HardcodedLocationHit[]): readonly HardcodedLocationHit[] {
  const byPos = new Map<string, HardcodedLocationHit>();
  for (const hit of hits) {
    const key = `${String(hit.line)}:${String(hit.column)}`;
    const prev = byPos.get(key);
    if (prev === undefined || HIT_PRIORITY[hit.kind] > HIT_PRIORITY[prev.kind]) {
      byPos.set(key, hit);
    }
  }
  return [...byPos.values()].sort((a, b) => (a.line !== b.line ? a.line - b.line : a.column - b.column));
}

export interface ScanLineOptions {
  readonly allowDefaultDirs: boolean;
  readonly allowLocalBin?: boolean;
  readonly allowRelativeLocalBin?: boolean;
  readonly checkBarePython3: boolean;
  readonly preserveShebang?: boolean;
  readonly stripHashCommentForPython3?: boolean;
  readonly colOffset?: number;
}

/** 扫描单行文本（或源码字面量切出的一行）里的写死路径、默认目录与裸调 python3。 */
export function scanLineForHardcodedLocations(
  line: string,
  lineNumber: number,
  options: ScanLineOptions,
): readonly HardcodedLocationHit[] {
  const colOffset = options.colOffset ?? 0;
  const hits: HardcodedLocationHit[] = [];

  const defaultDirRanges = findDefaultDirRanges(line);
  if (!options.allowDefaultDirs) {
    for (const range of defaultDirRanges) {
      hits.push({
        line: lineNumber,
        column: colOffset + range.start + 1,
        raw: range.raw,
        kind: "default-dir",
        message: `在路径模块外写死了平台或包管理器默认目录 "${range.raw}"：${DEFAULT_DIR_HOW_TO_FIX}`,
      });
    }
  }

  if (options.allowLocalBin !== true) {
    for (const hit of findLocalBinHits(line, lineNumber, colOffset, options.allowRelativeLocalBin === true)) {
      hits.push(hit);
    }
  }

  for (const pathHit of findExternalScriptPaths(line)) {
    const startIdx = pathHit.column - 1;
    const insideDefaultDir = defaultDirRanges.some((range) => startIdx >= range.start && startIdx < range.end);
    if (insideDefaultDir) continue;
    hits.push({
      line: lineNumber,
      column: colOffset + pathHit.column,
      raw: pathHit.path,
      kind: "external-script",
      message: `指向仓库外的路径 "${pathHit.path}"：${EXTERNAL_SCRIPT_HOW_TO_FIX}`,
    });
  }

  if (options.checkBarePython3) {
    if (options.stripHashCommentForPython3 === false) {
      hits.push(...findBarePython3Matches(line, BARE_PYTHON3_WORD_RE, lineNumber, colOffset));
    } else {
      hits.push(
        ...findBarePython3InShellLine(line, lineNumber, colOffset, options.preserveShebang === true),
      );
    }
  }

  return deduplicateHits(hits);
}
