import { redactTailscaleDomains } from "@orca-board/contract";

/** 日志和 AI 出口共用的清洗规则，以及套用时怎么保住颜色码（ADR 0032 第 3.7 节）。 */

export interface RemoteMachineSanitizerEntry {
  readonly machineCode: string;
  readonly name: string;
  readonly host: string;
  readonly target: string;
}

export interface SanitizerContext {
  readonly homeDir: string;
  readonly hostName: string;
  readonly extraSecrets?: readonly string[];
  readonly remoteMachines?: readonly RemoteMachineSanitizerEntry[];
}

const ANSI_CSI_PATTERN = new RegExp(`${String.fromCharCode(0x1b)}\\[[0-9;?]*[ -/]*[@-~]`, "gu");
const FORMAT_CHAR_PATTERN = /\p{Cf}/gu;

/** 颜色码写成转义文字，嵌着的 JSON 和日志里常见。跟真的颜色码一样拿开、放回。 */
const ESCAPED_CSI = String.raw`\\(?:u001[bB]|x1[bB]|033)\[[0-9;?]*[ -/]*[@-~]`;

/** 第二遍清洗时占住颜色码位置的字：不是文字，任何一条规则都不会越过它。 */
const MARK_HOLDER = "\uFFFF";
/** 第一组是紧贴在邮箱用户名前面的转义颜色码：它前后算两个词，免得把前面的词也洗掉。 */
const HIDDEN_PATTERN = new RegExp(
  `(${ESCAPED_CSI})(?=[A-Za-z0-9._%+-]+@)|${ANSI_CSI_PATTERN.source}|${ESCAPED_CSI}|${FORMAT_CHAR_PATTERN.source}|${MARK_HOLDER}`,
  "gu",
);

/** 一条清洗规则。`onlyIf` 不中就整条跳过，省得在长文字上白找。 */
export interface ScrubRule {
  readonly pattern: RegExp;
  readonly onlyIf?: RegExp;
  readonly replace: (match: RegExpExecArray) => string;
}

/** 嵌着的 JSON 里，换行写成 `\n` 两个字；后面紧跟的字照样算开头。 */
const AFTER_ESCAPE = String.raw`(?<=\\[nrt])`;
const WORD_START = String.raw`(?:(?<![A-Za-z0-9_])|${AFTER_ESCAPE})`;
const NAME_START = String.raw`(?:(?<![A-Za-z0-9_-])|${AFTER_ESCAPE})`;
const PATH_START = String.raw`(?:(?<![A-Za-z0-9._-])|${AFTER_ESCAPE})`;
/** 名字到这里为止。后面的点只有再接着字才算名字的一部分，句末的点不算。 */
const NAME_END = String.raw`(?!\.?[A-Za-z0-9_-])`;

/** 中文标点，末尾那段连 MARK_HOLDER 也算在内。写在 `[]` 里用。 */
const CJK_MARKS = String.raw`\u2014-\u2026\u3000-\u303F\uFF00-\uFFFF`;
/** 网址里不可能直接出现的字；逗号、括号、单引号可能是密码的一部分，不算。 */
const HARD_STOPS = String.raw`\s"<>\\\p{Script=Han}${CJK_MARKS}`;
/** 这几个本该编码，但有人会直接写进密码；参数值遇到就停，密码只在端口后面停。 */
const SOFT_STOPS = "{}|^`";
const URL_STOPS = `${HARD_STOPS}{}|\``;
const HOME_NAME = String.raw`[^/\s"'` + "`" + String.raw`,:;()\[\]{}<>|&\\${CJK_MARKS}]+`;

function redactToken(body: string, flags = "gu"): ScrubRule {
  return { pattern: new RegExp(WORD_START + body, flags), replace: () => "[redacted]" };
}

/** 正则的第一组是要留下的开头，如 `Bearer `、`?token=`。 */
function redactAfterHead(source: string, tail = ""): ScrubRule {
  return {
    pattern: new RegExp(source, "giu"),
    replace: (match) => `${match[1] ?? ""}[redacted]${tail}`,
  };
}

const SECRET_RULES: readonly ScrubRule[] = [
  redactAfterHead(String.raw`${WORD_START}(Bearer\s+)[A-Za-z0-9._~+/-]{8,}`),
  redactToken(String.raw`(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{20,}\b`),
  redactToken(String.raw`github_pat_[A-Za-z0-9_]{20,}\b`),
  redactToken(String.raw`sk-(?:proj-|ant-|live-|test-)?[A-Za-z0-9_-]{16,}\b`),
  redactToken(String.raw`orca_[A-Za-z0-9._~+/-]{16,}\b`),
  // 从 `://` 找起，协议名用回看确认：从协议名找起的话，一长串字母会越找越慢。
  redactAfterHead(String.raw`(?<=[a-z][a-z0-9+.-]*)(:\/\/[^/\s:@]+:)(?!\d+[${SOFT_STOPS}])[^/${HARD_STOPS}]+@`, "@"),
  redactAfterHead(
    String.raw`([?&](?:token|key|sig|signature|secret|password|auth)=)[^&#${URL_STOPS}]+`,
  ),
];

/** 换行，连同 JSON 嵌一层、两层以后写成的 `\n`、`\\n`。 */
const LINE_BREAK = String.raw`(?:\r?\n|(?:\\{1,2}r)?\\{1,2}n)`;
/** 正文每行 64 字以上；往上碰到比这短的，就是截断后剩的第一行。 */
const MIN_KEY_LINE_LENGTH = 40;
/** 前面贴着字的第一行，如 `stderr: MIIE…`，至少这么长才算正文：短的多半是普通的词。 */
const MIN_GLUED_LENGTH = 16;
/** 正文上面的说明行，后面隔一个空行才算；限行数、限每行长度，免得在一长串说明行上反复重找。 */
const KEY_HEADERS = String.raw`(?:(?:Version|Comment|Hash|Charset|MessageID|Proc-Type|DEK-Info): [^\r\n\\]{0,512}${LINE_BREAK}){1,8}[ \t]*${LINE_BREAK}`;

/** 只剩后半段的私钥：洗掉 END 和它上面连着的正文。没有 END 的整串原样放回，不重新找。 */
const KEY_TAIL_RULE: ScrubRule = {
  pattern: new RegExp(
    String.raw`(?:^|(?<=\n|\\[nrt])|(?<![A-Za-z0-9+/=\\])(?=[A-Za-z0-9+/=]))(${KEY_HEADERS})?((?:[ \t]*[A-Za-z0-9+/=]+[ \t]*${LINE_BREAK})+)([ \t]*-----END [A-Z0-9 ]*PRIVATE KEY(?: BLOCK)?-----)?`,
    "gu",
  ),
  onlyIf: /-----END [A-Z0-9 ]*PRIVATE KEY/u,
  replace: ({ 0: run, 1: headers, 2: body = "", 3: end, index, input }) => {
    if (end === undefined) return run;
    if (headers !== undefined) return "[redacted-private-key]";
    const lines = body.match(new RegExp(String.raw`[^\r\n\\]+${LINE_BREAK}`, "gu")) ?? [];
    const lengthOf = (at: number): number => (lines[at] ?? "").trim().split(/[\s\\]/u, 1)[0]?.length ?? 0;
    const isGlued = index > 0 && !/(?:\n|\\[nrt])$/u.test(input.slice(Math.max(0, index - 2), index));
    let first = lines.length - 1;
    // PGP 在正文后面另有一行 `=` 开头的校验码，再往上一行才是正文的末行。
    if (first > 0 && /^\s*=[A-Za-z0-9+/]{4}(?![A-Za-z0-9+/=])/u.test(lines[first] ?? "")) first -= 1;
    while (first > 0) {
      first -= 1;
      if (lengthOf(first) < MIN_KEY_LINE_LENGTH) break;
    }
    if (first === 0 && isGlued && lengthOf(0) < MIN_GLUED_LENGTH) first = 1;
    return `${lines.slice(0, first).join("")}[redacted-private-key]`;
  },
};

const TAILSCALE_RULE: ScrubRule = {
  // 先切出一串串域名样的字，只把到最后一个 `.ts.net` 为止的那截交给公用函数：
  // 整段长文字直接交过去，它的正则会从每个字重新找起。
  pattern: /[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*\.?/gu,
  onlyIf: /\.ts\.net/iu,
  replace: ([run]) => {
    const suffixAt = run.toLowerCase().lastIndexOf(".ts.net");
    if (suffixAt < 0) return run;
    const domainEnd = suffixAt + ".ts.net.".length;
    return redactTailscaleDomains(run.slice(0, domainEnd)) + run.slice(domainEnd);
  },
};

/** `18.x`、`v4.1`、`1.0-rc.1`、`4.1.2.patch` 这类：@ 后面是版本号，不是域名。 */
const VERSION_PATTERN = /^v?\d+\.(?:\d+\.\d+|(?:\d+\.)?x$|\d+(?:-|$))/u;
const EMAIL_DOMAIN = String.raw`([A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)+)`;

/**
 * 邮箱的字符范围跟 contract 的 `replaceEmailLikeSubstrings` 一致；那个函数不能放过
 * `git@主机` 和带版本号的包名，所以这里另写。每串字不管是不是邮箱都一口吞掉，
 * 不会从中间重新找起，长文字上用时跟长度成正比。
 */
function redactEmail(match: RegExpExecArray): string {
  const [run, domain] = match;
  if (domain === undefined) return run;
  const isEscaped = match.input[match.index - 1] === "\\" && /^[nrt]/u.test(run);
  const address = run.slice(isEscaped ? 1 : 0).replace(/^[._%+-]+/u, "");
  if (/^(?:git)?(?:@|%40)/u.test(address) || VERSION_PATTERN.test(domain)) return run;
  const head = run.slice(0, run.length - address.length);
  return `${head}[redacted-email]`;
}

const EMAIL_RULES: readonly ScrubRule[] = [
  { pattern: new RegExp(`[A-Za-z0-9._%+-]+(?:@${EMAIL_DOMAIN})?`, "gu"), onlyIf: /@/u, replace: redactEmail },
  {
    // 网址编码的写法。别的 `%3D` 这类单独吞掉，免得把 `3D` 当成用户名的开头。
    pattern: new RegExp(`(?:[A-Za-z0-9._+-]|%2[Bb])+(?:%40${EMAIL_DOMAIN})?|%[0-9A-Fa-f]{2}`, "gu"),
    onlyIf: /%40/u,
    replace: redactEmail,
  },
];

function redactHome(source: string, replacement = "~"): ScrubRule {
  return { pattern: new RegExp(source, "gu"), replace: () => replacement };
}

const GENERIC_HOME_RULES: readonly ScrubRule[] = [
  redactHome(String.raw`file:\/\/\/(?:home|Users)\/${HOME_NAME}`, "file://~"),
  redactHome(String.raw`${PATH_START}\/(?:home|Users)\/${HOME_NAME}`),
  redactHome(String.raw`[A-Za-z]:\\{1,2}[Uu][Ss][Ee][Rr][Ss]\\{1,2}${HOME_NAME}`),
  // 前面不能是反斜杠：`App\\Users\\a.ts` 里的第二个反斜杠不是开头。
  redactHome(String.raw`(?:(?<![A-Za-z0-9._\\-])|${AFTER_ESCAPE})\\{1,2}(?:home|Users)\\{1,2}${HOME_NAME}`),
  // 网址编码的写法；前面可以紧跟别的编码，如 `%3D`。
  redactHome(
    String.raw`(?:${PATH_START}|(?<=%[0-9A-Fa-f]{2}))%2[Ff](?:home|Users)%2[Ff](?:[A-Za-z0-9._~+-]|%[89A-Fa-f][0-9A-Fa-f])+`,
  ),
  // 对话目录名：路径里的斜杠换成了横线。
  redactHome(String.raw`${PATH_START}-(?:home|Users)-[A-Za-z0-9_]+`),
];

function escapeRegExp(literal: string): string {
  return literal.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
}

function literalRule(target: string, replacement: string): ScrubRule {
  return { pattern: new RegExp(escapeRegExp(target), "gu"), replace: () => replacement };
}

function buildHomeRules(homeDir: string): ScrubRule[] {
  const normalized = homeDir.replace(/[\\/]+$/u, "");
  if (normalized.length <= 1) return [...GENERIC_HOME_RULES];
  // 名字更长的是别人的家目录，留给后面的通用规则整个洗。
  const literal = (path: string): string => escapeRegExp(path) + NAME_END;
  const rules = [
    redactHome(literal(`file://${normalized}`), "file://~"),
    redactHome(literal(normalized)),
    redactHome(literal(normalized.replaceAll("/", "\\"))),
    { pattern: new RegExp(literal(encodeURIComponent(normalized)), "giu"), replace: () => "~" },
  ];
  // `/root` 这种只有一级的不含人名，换成 `-root` 又太常见，不洗。
  if (normalized.lastIndexOf("/") > 0) {
    const dashed = normalized.replace(/[^A-Za-z0-9]/gu, "-");
    rules.push(redactHome(`${PATH_START}${dashed}(?![A-Za-z0-9])`));
  }
  return [...rules, ...GENERIC_HOME_RULES];
}

function buildNameRules(rawToken: string, replacement: string, minLength = 4): ScrubRule[] {
  const trimmed = rawToken.trim();
  if (trimmed.length < minLength) return [];
  if (/^(?:localhost|127\.0\.0\.1)$/iu.test(trimmed)) return [];
  const pattern = new RegExp(`${NAME_START}${escapeRegExp(trimmed)}(?![A-Za-z0-9_-])`, "giu");
  return [{ pattern, replace: () => replacement }];
}

function extractHostFromTarget(target: string): string | null {
  const stripped = target.trim().replace(/^[a-z][a-z0-9+.-]*:\/\//iu, "");
  const atIdx = stripped.lastIndexOf("@");
  if (atIdx < 0) return null;
  const hostPart = stripped.slice(atIdx + 1).split("/")[0] ?? "";
  const withoutPort = hostPart.startsWith("[") ? hostPart : (hostPart.split(":")[0] ?? "");
  const trimmed = withoutPort.trim();
  return trimmed.length > 0 ? trimmed : null;
}

function buildShortAddressRules(rawName: string, replacement: string): ScrubRule[] {
  const trimmed = rawName.trim();
  if (trimmed.length === 0 || trimmed.length >= 3) return [];
  const pattern = new RegExp(
    `(?:(?<![A-Za-z0-9_./-])|${AFTER_ESCAPE})${escapeRegExp(trimmed)}(?=/t[0-9A-Za-z._:-]+)`,
    "gu",
  );
  return [{ pattern, replace: () => replacement }];
}

function buildLocalHostRules(hostName: string): ScrubRule[] {
  const trimmed = hostName.trim();
  const rules = buildNameRules(hostName, "m1");
  if (!trimmed.toLowerCase().endsWith(".local")) return rules;
  return [...rules, ...buildNameRules(trimmed.slice(0, -".local".length), "m1")];
}

/**
 * 登记的 `用户名@主机` 整个换成机器代号。要赶在邮箱、域名、机器名规则前面：等它们先换掉
 * 主机那截，用户名就单独剩下来了。前后多一个字都不算登记的地址，留给邮箱规则洗。
 */
function buildSshTargetRules(remotes: readonly RemoteMachineSanitizerEntry[]): ScrubRule[] {
  return remotes
    .map(({ target, machineCode }) => ({ target: target.trim(), machineCode }))
    .filter(({ target }) => target.includes("@"))
    .sort((a, b) => b.target.length - a.target.length)
    .map(({ target, machineCode }) => ({
      pattern: new RegExp(
        String.raw`(?:(?<![A-Za-z0-9._%+-])|${AFTER_ESCAPE})${escapeRegExp(target)}${NAME_END}((?::\d+)?)(\/(?:home|Users)\/${HOME_NAME})?`,
        "giu",
      ),
      // 紧跟在后面的家目录一起洗：换成代号以后，家目录规则会把它当成普通路径。
      replace: ([, port = "", home]) => `${machineCode}${port}${home === undefined ? "" : "~"}`,
    }));
}

function buildMachineNameRules(context: SanitizerContext): ScrubRule[] {
  const remotes = context.remoteMachines ?? [];
  const pairs = remotes.flatMap((entry) =>
    [entry.target, entry.host, entry.name, extractHostFromTarget(entry.target) ?? ""]
      .map((candidate) => ({ literal: candidate.trim(), code: entry.machineCode })),
  );
  pairs.sort((a, b) => b.literal.length - a.literal.length);
  return [
    ...buildLocalHostRules(context.hostName),
    ...remotes.flatMap((entry) => buildShortAddressRules(entry.name, entry.machineCode)),
    ...pairs.flatMap((pair) => buildNameRules(pair.literal, pair.code, 3)),
  ];
}

/**
 * 日志和 AI 出口共用的无损清洗规则：只换敏感片段，不截断、不丢字。
 * `keepMachineNames` 给字段名和编号字段用，机器名不换，其余照洗。
 */
export function buildLosslessRules(
  context: SanitizerContext,
  options?: { readonly keepMachineNames?: boolean },
): readonly ScrubRule[] {
  const keepMachineNames = options?.keepMachineNames === true;
  return [
    KEY_TAIL_RULE,
    ...SECRET_RULES,
    ...(context.extraSecrets ?? [])
      .filter((secret) => secret.length >= 8)
      .map((secret) => literalRule(secret, "[redacted]")),
    ...(keepMachineNames ? [] : buildSshTargetRules(context.remoteMachines ?? [])),
    ...EMAIL_RULES,
    TAILSCALE_RULE,
    ...buildHomeRules(context.homeDir),
    ...(keepMachineNames ? [] : buildMachineNameRules(context)),
  ];
}

export function stripAnsiAndFormatChars(raw: string): string {
  return raw.replace(ANSI_CSI_PATTERN, "").replace(FORMAT_CHAR_PATTERN, "");
}

/** 看不见的字（颜色码、连接符）和它在可见文字里的位置。 */
interface HiddenMark {
  readonly at: number;
  readonly text: string;
}

interface MarkedText {
  readonly visible: string;
  readonly marks: readonly HiddenMark[];
}

/** `hidden` 按先后列出拿开的每一段，包括留了 MARK_HOLDER 在 `visible` 里占位的。 */
function splitHiddenMarks(raw: string): MarkedText & { readonly hidden: readonly string[] } {
  const marks: HiddenMark[] = [];
  const hidden: string[] = [];
  let visible = "";
  let cursor = 0;
  for (const match of raw.matchAll(HIDDEN_PATTERN)) {
    visible += raw.slice(cursor, match.index);
    hidden.push(match[0]);
    if (match[1] === undefined) marks.push({ at: visible.length, text: MARK_HOLDER });
    else visible += MARK_HOLDER;
    cursor = match.index + match[0].length;
  }
  return { visible: visible + raw.slice(cursor), marks, hidden };
}

function joinHiddenMarks({ visible, marks }: MarkedText): string {
  let out = "";
  let cursor = 0;
  for (const mark of marks) {
    out += visible.slice(cursor, mark.at) + mark.text;
    cursor = mark.at;
  }
  return out + visible.slice(cursor);
}

function countSharedPrefix(left: string, right: string): number {
  const limit = Math.min(left.length, right.length);
  let count = 0;
  while (count < limit && left[count] === right[count]) count += 1;
  return count;
}

/** 换掉命中的片段，并把看不见的字挪到新位置；落在片段里面的，排到替换文字后面。 */
function applyRule(input: MarkedText, rule: ScrubRule): MarkedText {
  const { visible, marks } = input;
  if (rule.onlyIf?.test(visible) === false) return input;
  const moved: HiddenMark[] = [];
  let out = "";
  let cursor = 0;
  const moveMarks = (until: number, place: (at: number) => number): void => {
    for (let mark = marks[moved.length]; mark !== undefined && mark.at <= until; mark = marks[moved.length]) {
      moved.push({ at: place(mark.at), text: mark.text });
    }
  };
  for (const match of visible.matchAll(rule.pattern)) {
    const replacement = rule.replace(match);
    if (replacement === match[0]) continue;
    // 开头没变的字（如 `Bearer `）不算片段，里面的颜色码留在原处。
    const keptHead = countSharedPrefix(match[0], replacement);
    const from = match.index + keptHead;
    const to = match.index + match[0].length;
    out += visible.slice(cursor, from);
    const shift = out.length - from;
    moveMarks(from, (at) => at + shift);
    out += replacement.slice(keptHead);
    const end = out.length;
    moveMarks(to, () => end);
    cursor = to;
  }
  if (cursor === 0) return input;
  const shift = out.length - cursor;
  moveMarks(visible.length, (at) => at + shift);
  return { visible: out + visible.slice(cursor), marks: moved };
}

/**
 * 按规则洗一段文字，除了换掉的片段一字不差，颜色码和连接符也留着。洗两遍：先拿开颜色码
 * 整段洗，夹着颜色码的令牌才认得全；再把颜色码的位置当成断开处洗一遍，`OK` 加颜色码加令牌
 * 这种贴在一起的才认得出。顺序不能反，先分段会留下半截令牌。
 */
export function scrubLossless(raw: string, rules: readonly ScrubRule[]): string {
  const { visible, marks, hidden } = splitHiddenMarks(raw);
  const whole = rules.reduce(applyRule, { visible, marks });
  if (hidden.length === 0) return whole.visible;
  const washed = rules.reduce(applyRule, { visible: joinHiddenMarks(whole), marks: [] }).visible;
  let next = 0;
  return washed.replaceAll(MARK_HOLDER, () => hidden[next++] ?? "");
}
