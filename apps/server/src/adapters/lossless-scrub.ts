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

/** 第二遍清洗时占住颜色码位置的字：不是文字，任何一条规则都不会越过它。 */
const MARK_HOLDER = "\uFFFF";
const HIDDEN_PATTERN = new RegExp(
  `${ANSI_CSI_PATTERN.source}|${FORMAT_CHAR_PATTERN.source}|${MARK_HOLDER}`,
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

/** 中文标点，末尾那段连 MARK_HOLDER 也算在内。写在 `[]` 里用。 */
const CJK_MARKS = String.raw`\u2014-\u2026\u3000-\u303F\uFF00-\uFFFF`;
/** 网址里不可能直接出现的字；逗号、括号、单引号可能是密码的一部分，不算。 */
const URL_STOPS = String.raw`\s"<>\\{}|` + "`" + String.raw`\p{Script=Han}${CJK_MARKS}`;
const HOME_NAME = String.raw`[^/\s"'` + "`" + String.raw`,:;()\[\]{}<>\\${CJK_MARKS}]+`;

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
  redactAfterHead(String.raw`(?<=[a-z][a-z0-9+.-]*)(:\/\/[^/\s:@]+:)[^/${URL_STOPS}]+@`, "@"),
  redactAfterHead(
    String.raw`([?&](?:token|key|sig|signature|secret|password|auth)=)[^&#${URL_STOPS}]+`,
  ),
];

const LINE_BREAK = String.raw`(?:\r?\n|\\r\\n|\\n)`;
/** PEM 正文每行 64 字以上；往上碰到比这短的，就是截断后剩的第一行。 */
const MIN_KEY_LINE_LENGTH = 40;

/** 只剩后半段的私钥：洗掉 END 和它上面连着的正文。没有 END 的整串原样放回，不重新找。 */
const KEY_TAIL_RULE: ScrubRule = {
  pattern: new RegExp(
    String.raw`(?:^|(?<=\n|\\n))((?:[ \t]*[A-Za-z0-9+/=]+[ \t]*${LINE_BREAK})+)([ \t]*-----END [A-Z0-9 ]*PRIVATE KEY(?: BLOCK)?-----)?`,
    "gu",
  ),
  onlyIf: /-----END [A-Z0-9 ]*PRIVATE KEY/u,
  replace: ([run, body = "", end]) => {
    if (end === undefined) return run;
    const lines = body.match(new RegExp(String.raw`[^\r\n\\]+${LINE_BREAK}`, "gu")) ?? [];
    let first = lines.length - 1;
    while (first > 0) {
      first -= 1;
      if ((lines[first] ?? "").trim().length < MIN_KEY_LINE_LENGTH) break;
    }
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
function buildEmailRules(sshTargets: readonly string[]): ScrubRule[] {
  const targets = sshTargets.flatMap((target) =>
    buildNameRules(target, "", 3).map(({ pattern }) => ({
      text: target.trim().toLowerCase(),
      pattern: new RegExp(pattern.source, "iuy"),
    })),
  );
  // 只放过登记过、后面的机器名规则真能整个换掉的地址；差一个字都照洗。
  const isSshTarget = (input: string, start: number, address: string): boolean =>
    targets.some(({ text, pattern }) => {
      const offset = text.indexOf(address.toLowerCase());
      if (offset < 0 || offset > start) return false;
      pattern.lastIndex = start - offset;
      return pattern.test(input);
    });
  const replace = (match: RegExpExecArray): string => {
    const [run, domain] = match;
    if (domain === undefined) return run;
    const isEscaped = match.input[match.index - 1] === "\\" && /^[nrt]/u.test(run);
    const address = run.slice(isEscaped ? 1 : 0).replace(/^[._%+-]+/u, "");
    if (/^(?:git)?(?:@|%40)/u.test(address) || VERSION_PATTERN.test(domain)) return run;
    const head = run.slice(0, run.length - address.length);
    if (isSshTarget(match.input, match.index + head.length, address)) return run;
    return `${head}[redacted-email]`;
  };
  return [
    { pattern: new RegExp(`[A-Za-z0-9._%+-]+(?:@${EMAIL_DOMAIN})?`, "gu"), onlyIf: /@/u, replace },
    {
      // 网址编码的写法。别的 `%3D` 这类单独吞掉，免得把 `3D` 当成用户名的开头。
      pattern: new RegExp(`(?:[A-Za-z0-9._+-]|%2[Bb])+(?:%40${EMAIL_DOMAIN})?|%[0-9A-Fa-f]{2}`, "gu"),
      onlyIf: /%40/u,
      replace,
    },
  ];
}

function redactHome(source: string, replacement = "~"): ScrubRule {
  return { pattern: new RegExp(source, "gu"), replace: () => replacement };
}

const GENERIC_HOME_RULES: readonly ScrubRule[] = [
  redactHome(String.raw`file:\/\/\/(?:home|Users)\/${HOME_NAME}`, "file://~"),
  redactHome(String.raw`${PATH_START}\/(?:home|Users)\/${HOME_NAME}`),
  redactHome(String.raw`[A-Za-z]:\\{1,2}[Uu][Ss][Ee][Rr][Ss]\\{1,2}${HOME_NAME}`),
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
  const rules = [literalRule(`file://${normalized}`, "file://~"), literalRule(normalized, "~")];
  const backslashVariant = normalized.replaceAll("/", "\\");
  if (backslashVariant !== normalized) rules.push(literalRule(backslashVariant, "~"));
  const encoded = escapeRegExp(encodeURIComponent(normalized));
  rules.push({ pattern: new RegExp(encoded, "giu"), replace: () => "~" });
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
  const lower = trimmed.toLowerCase();
  if (lower === "localhost" || lower === "127.0.0.1") return [];
  const pattern = new RegExp(`${NAME_START}${escapeRegExp(trimmed)}(?![A-Za-z0-9_-])`, "giu");
  return [{ pattern, replace: () => replacement }];
}

function extractHostFromTarget(target: string): string | null {
  const stripped = target.trim().replace(/^[a-z][a-z0-9+.-]*:\/\//iu, "");
  const atIdx = stripped.lastIndexOf("@");
  if (atIdx < 0) return null;
  const hostPart = stripped.slice(atIdx + 1).split("/")[0] ?? "";
  const withoutPort = hostPart.startsWith("[")
    ? hostPart
    : (hostPart.split(":")[0] ?? "");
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
  const sshTargets = keepMachineNames ? [] : (context.remoteMachines ?? []).map(({ target }) => target);
  return [
    KEY_TAIL_RULE,
    ...SECRET_RULES,
    ...(context.extraSecrets ?? [])
      .filter((secret) => secret.length >= 8)
      .map((secret) => literalRule(secret, "[redacted]")),
    ...buildEmailRules(sshTargets),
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

function splitHiddenMarks(raw: string): MarkedText {
  const marks: HiddenMark[] = [];
  let visible = "";
  let cursor = 0;
  for (const match of raw.matchAll(HIDDEN_PATTERN)) {
    visible += raw.slice(cursor, match.index);
    marks.push({ at: visible.length, text: match[0] });
    cursor = match.index + match[0].length;
  }
  return { visible: visible + raw.slice(cursor), marks };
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
  const whole = rules.reduce(applyRule, splitHiddenMarks(raw));
  if (whole.marks.length === 0) return whole.visible;
  const held = joinHiddenMarks({
    visible: whole.visible,
    marks: whole.marks.map(({ at }) => ({ at, text: MARK_HOLDER })),
  });
  const washed = rules.reduce(applyRule, { visible: held, marks: [] }).visible;
  let next = 0;
  return washed.replaceAll(MARK_HOLDER, () => whole.marks[next++]?.text ?? "");
}
