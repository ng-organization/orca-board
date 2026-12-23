import { SECRET_LOCATIONS } from "@orca-board/host-runtime";

type SecretLocation = (typeof SECRET_LOCATIONS)[number];

/** 接在前缀后面的字；Claude 比对不分大小写，只列小写。`-` 放最后，不然会被当成范围。 */
const NAME_CHARS = "0123456789_abcdefghijklmnopqrstuvwxyz.~-";

/**
 * 上面没列的字：空格、`@`、括号这类符号和所有非英文字，只跳过不会出现在文件名里的 `/`。
 * 单独接在字表前面，不并进 `NAME_CHARS`：从那里去掉要留的字，碰上符号会把范围拆坏。
 */
const OTHER_CHAR_RANGES = "\u0001-,:-@[-^`{-}\u007f-\uffff";

function anywhere(namePattern: string): string {
  return `Read(//**/${namePattern})`;
}

/**
 * 盖住所有以 `prefix` 开头的文件名，只留下 `except`。
 * Claude 的禁止项开不了例外，`[!…]` 实测又是反的，只能正着列：顺着要留的名字一个字一个字走，
 * 每到一步，挡住「到这里就结束」的名字，再挡住「下一个字走岔了」的名字。
 */
function prefixPatterns(prefix: string, except: readonly string[]): readonly string[] {
  const kept = except.map((name) => name.toLowerCase()).filter((name) => name.startsWith(prefix.toLowerCase()));
  if (kept.length === 0) return [`${prefix}*`];
  const tails = kept.map((name) => name.slice(prefix.length));
  const steps = new Set(tails.flatMap((tail) => [...Array(tail.length + 1).keys()].map((end) => tail.slice(0, end))));
  return [...steps].flatMap((step) => {
    const onward = new Set(tails.filter((tail) => tail.startsWith(step)).map((tail) => tail.charAt(step.length)));
    const astray = NAME_CHARS.replaceAll(/./gu, (char) => (onward.has(char) ? "" : char));
    const strayed = `${prefix}${step}[${OTHER_CHAR_RANGES}${astray}]*`;
    return tails.includes(step) ? [strayed] : [`${prefix}${step}`, strayed];
  });
}

function denyRulesFor(location: SecretLocation): readonly string[] {
  switch (location.kind) {
    case "home_file":
      return [`Read(~/${location.path})`];
    case "home_dir":
      return [`Read(~/${location.path}/**)`];
    case "file_name":
      return location.match === "exact"
        ? [anywhere(location.name)]
        : prefixPatterns(location.name, location.except).map(anywhere);
  }
}

/**
 * 把密钥位置转成 Claude 的禁止项（#1449）。只用实测真挡得住的三种：主目录下的目录、主目录下的文件、`//` 开头的任何目录；
 * 别的写法（相对路径、单斜杠、`Grep(…)`、`Glob(…)`）Claude 不报错，但出了工作目录就挡不住。
 */
export function claudeReadDenyRules(locations: readonly SecretLocation[]): readonly string[] {
  return locations.flatMap(denyRulesFor);
}

export const CLAUDE_SECRET_READ_DENY: readonly string[] = claudeReadDenyRules(SECRET_LOCATIONS);
