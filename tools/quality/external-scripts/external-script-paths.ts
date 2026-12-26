import { posix } from "node:path";
import {
  CLAUDE_STATUSLINE_WRAPPER_BIN_NAME,
  GH_SHIM_BIN_NAME,
  GIT_SHIM_BIN_NAME,
  LAUNCHER_BIN_NAME,
  resolveShimsInstallDir,
  resolveXdgCacheHome,
  resolveXdgConfigHome,
  resolveXdgDataHome,
  resolveXdgStateHome,
} from "@orca-board/host-runtime";

/** 算脚本的扩展名；盘点本机脚本（scripts:audit）也用这一份。 */
export const SCRIPT_EXTENSIONS = [
  "sh", "bash", "zsh", "py", "ts", "mts", "cts", "js", "mjs", "cjs", "rb", "pl",
] as const;

export interface ExternalPathHit {
  /** 从 1 数，路径第一个字符所在的列。 */
  readonly column: number;
  readonly path: string;
}

/** 比对放行名单时，各种写法的家目录都先换成这个假的绝对路径。 */
const HOME_STAND_IN = "/~";
const STAND_IN_OPTIONS = { env: { HOME: HOME_STAND_IN } } as const;

/** 产品自己装进 ~/.local/bin/ 的命令名，精确匹配放行（其中 git/gh/orca-claude-statusline 仅放行 ~/ 与 $HOME/ 写法）。 */
export const ALLOWED_LOCAL_BIN_NAMES: ReadonlySet<string> = new Set([
  LAUNCHER_BIN_NAME,
  GIT_SHIM_BIN_NAME,
  GH_SHIM_BIN_NAME,
  CLAUDE_STATUSLINE_WRAPPER_BIN_NAME,
]);

/** 即使写成 /home/<账号>/ 或 /Users/<账号>/ 也放行的位置（#1208 原有口径）。 */
const ALLOWED_ABSOLUTE_HOME_LOCATIONS: readonly string[] = [
  `${resolveShimsInstallDir(STAND_IN_OPTIONS)}/`,
  `${HOME_STAND_IN}/.local/bin/${LAUNCHER_BIN_NAME}`,
];

/** 仅在 ~/、$HOME/、${HOME}/ 相对家目录写法下放行的位置；真实个人主目录绝对路径仍照拦。 */
const ALLOWED_HOME_VAR_LOCATIONS: readonly string[] = [
  GIT_SHIM_BIN_NAME,
  GH_SHIM_BIN_NAME,
  CLAUDE_STATUSLINE_WRAPPER_BIN_NAME,
].map((name) => `${HOME_STAND_IN}/.local/bin/${name}`);

const XDG_BASES: ReadonlyMap<string, string> = new Map([
  ["CACHE", resolveXdgCacheHome(STAND_IN_OPTIONS)],
  ["CONFIG", resolveXdgConfigHome(STAND_IN_OPTIONS)],
  ["DATA", resolveXdgDataHome(STAND_IN_OPTIONS)],
  ["STATE", resolveXdgStateHome(STAND_IN_OPTIONS)],
]);

/** 路径在这些字符前结束；花括号、尖括号、反斜杠要成组才算路径的一部分。 */
const PATH_END_CHARS = "\\s\"'`()|&;,:<>{}\\\\，。；：、！？（）「」『』【】《》“”‘’…";
const PATH_UNIT = `(?:\\$\\{\\{[^{}]*\\}\\}|\\{[^{}\\s]*\\}|<[^<>\\s]*>|\\\\.|[^${PATH_END_CHARS}])`;

/** "$HOME"/x.sh：引号可以在变量后面就收；写在别的字符串里时引号前还有反斜杠。 */
const VARIABLE_END = '(?:\\\\?")?/';

const PREFIX_RE = new RegExp(
  [
    "(?<tilde>(?<![\\w.~/-])~/)",
    `(?<homeVar>\\$(?:HOME|\\{HOME\\})${VARIABLE_END})`,
    `\\$XDG_(?<xdgPlain>[A-Z]+)_HOME${VARIABLE_END}`,
    `\\$\\{XDG_(?<xdgBraced>[A-Z]+)_HOME(?::?-(?:[^{}]|\\{[^{}]*\\})*)?\\}${VARIABLE_END}`,
    "(?<cache>(?<![\\w./~}-])\\.cache/)",
    `(?<absolute>(?<![\\w./~$}-])/(?:home|Users)/(?!\\.+/)(?:[\\p{L}\\p{N}._@+$-]|\\{\\w+\\})+/(?=${PATH_UNIT}))`,
  ].join("|"),
  "gu",
);
const PATH_BODY_RE = new RegExp(`${PATH_UNIT}+`, "uy");
const SCRIPT_END_RE = new RegExp(
  `\\.(?:${SCRIPT_EXTENSIONS.join("|")})(?![A-Za-z0-9/]|[._-]*[A-Za-z0-9])`,
  "u",
);

function resolveBaseDir(groups: Readonly<Record<string, string | undefined>>): string {
  if (groups["cache"] !== undefined) return resolveXdgCacheHome(STAND_IN_OPTIONS);
  const xdgName = groups["xdgPlain"] ?? groups["xdgBraced"];
  if (xdgName === undefined) return HOME_STAND_IN;
  return XDG_BASES.get(xdgName) ?? `${HOME_STAND_IN}/XDG_${xdgName}_HOME`;
}

function matchesAnyLocation(normalized: string, locations: readonly string[]): boolean {
  return locations.some((location) =>
    location.endsWith("/") ? normalized.startsWith(location) : normalized === location,
  );
}

function isAllowed(baseDir: string, body: string, isAbsoluteHome: boolean): boolean {
  // {a,../b} 展开后会往外跳，按字面化 .. 化不对，不放行。
  if (/\{[^{}]*\.\.[^{}]*\}/u.test(body)) return false;
  const normalized = posix.normalize(`${baseDir}/${body}`);
  if (matchesAnyLocation(normalized, ALLOWED_ABSOLUTE_HOME_LOCATIONS)) return true;
  if (isAbsoluteHome) return false;
  return matchesAnyLocation(normalized, ALLOWED_HOME_VAR_LOCATIONS);
}

function readPathBody(line: string, start: number): string {
  PATH_BODY_RE.lastIndex = start;
  return PATH_BODY_RE.exec(line)?.[0] ?? "";
}

/** 违规的那一段；不算违规时返回 null。家目录的绝对路径不看扩展名，别的写法只认脚本扩展名。 */
function cutReportedBody(body: string, isAbsoluteHome: boolean): string | null {
  if (isAbsoluteHome) return body.replace(/\.+$/u, "");
  const end = SCRIPT_END_RE.exec(body);
  return end === null ? null : body.slice(0, end.index + end[0].length);
}

/** 找出一行里指向仓库外脚本的路径，和家目录的绝对路径；放行名单里的不算。 */
export function findExternalScriptPaths(line: string): readonly ExternalPathHit[] {
  const hits: ExternalPathHit[] = [];
  let resumeAt = 0;
  for (const match of line.matchAll(PREFIX_RE)) {
    if (match.index < resumeAt) continue;
    const groups = match.groups ?? {};
    const bodyStart = match.index + match[0].length;
    const isAbsoluteHome = groups["absolute"] !== undefined;
    const reported = cutReportedBody(readPathBody(line, bodyStart), isAbsoluteHome);
    if (reported === null) continue;
    resumeAt = bodyStart + reported.length;
    if (isAllowed(resolveBaseDir(groups), reported, isAbsoluteHome)) continue;
    hits.push({ column: match.index + 1, path: line.slice(match.index, resumeAt) });
  }
  return hits;
}
