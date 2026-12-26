import {
  applyExemptions, asList, calleeOf, childrenOf, hidesWords, HOLE_CLOSE, HOLE_OPEN, isFnNode, isTestSupportFile, lineOf, lineOfScriptText, parseProgram, scriptTexts, strProp, unwrap, type AstNode, type ScriptText,
} from "./board-mobile-quote-ready-ast-test-fixture.ts";

// 「假进程和测试之间传话的文件只整份替换」的扫描（规矩和正反例见 atomic-probe-file-guard.test.ts）。
// 先用关键字筛文件，筛中的才解析语法树。关键字只挑「语法树上报出来就一定写着」的字，所以不比语法树窄；
// 唯一的例外是把关键字本身拆成两截再拼（"write" + "File"），不管。

export interface ProbeFileProblem { readonly file: string; readonly line: number; readonly kind: "script-write" | "polled-file-write" | "exec-file-write" | "stale-exemption"; readonly target: string; readonly message: string }
export interface ProbeFileExemption { readonly file: string; readonly target: string; readonly reason: string }
interface SourceFile { readonly file: string; readonly src: string }
interface ScriptCall { readonly index: number; readonly fn: string; readonly arg: string }

const FIX = "write a temporary file first, then renameSync it over the target, so a reader never sees it empty";
const SCRIPT_CALL_RE = /\b(readFile|writeFile|rename)(?:Sync)?\(/gu;
const NAMED_HOLE_RE = new RegExp(`^${HOLE_OPEN}([^${HOLE_CLOSE}]*)${HOLE_CLOSE}$`, "u");

const shownName = (arg: string): string => arg.replaceAll(HOLE_OPEN, "").replaceAll(HOLE_CLOSE, "");
const lastSegment = (name: string): string => /[\w$]+$/u.exec(name)?.[0] ?? "";

/** 从左括号后面取第一个参数的文字。 */
function firstArg(text: string, start: number): string {
  let depth = 0;
  for (let i = start; i < text.length; i += 1) {
    const ch = text.charAt(i);
    if (ch === HOLE_OPEN) i = text.indexOf(HOLE_CLOSE, i);
    else if (ch === "(" || ch === "[" || ch === "{") depth += 1;
    else if (depth === 0 && (ch === "," || ch === ")")) return text.slice(start, i).trim();
    else if (ch === ")" || ch === "]" || ch === "}") depth -= 1;
  }
  return text.slice(start).trim();
}

const scriptCalls = (text: string): readonly ScriptCall[] =>
  [...text.matchAll(SCRIPT_CALL_RE)].map((m) => ({ index: m.index, fn: m[1] ?? "", arg: firstArg(text, m.index + m[0].length) }));

/** 脚本里直接写目标文件的地方：写完之后，同一份脚本没有把刚写的那个文件改名换出去。 */
function directScriptWrites(file: string, src: string, script: ScriptText): readonly ProbeFileProblem[] {
  const calls = scriptCalls(script.text);
  const isRenamedAway = (write: ScriptCall): boolean => calls.some((c) => c.fn === "rename" && c.index > write.index && c.arg === write.arg);
  return calls.filter((c) => c.fn === "writeFile" && !isRenamedAway(c)).map((c) => {
    const target = shownName(c.arg);
    return { file, line: lineOfScriptText(src, script, c.index, "writeFile"), kind: "script-write", target, message: `this script writes ${target} in place: ${FIX}` };
  });
}

/** 脚本会读的注入文件，记名字的最后一段；先存成脚本里的常量再读的，找回注入时的名字。 */
function filesReadBy({ text }: ScriptText): readonly string[] {
  return scriptCalls(text).filter((c) => c.fn === "readFile").flatMap(({ arg }) => {
    const injected = NAMED_HOLE_RE.exec(arg) ?? (/^[\w$]+$/u.test(arg) ? new RegExp(`\\b(?:const|let|var)\\s+${arg.replaceAll("$", "\\$")}\\s*=\\s*${HOLE_OPEN}([^${HOLE_CLOSE}]*)${HOLE_CLOSE}`, "u").exec(text) : null);
    const name = lastSegment(injected?.[1] ?? "");
    return name === "" ? [] : [name];
  });
}

/** 写到哪个参数；不是写文件的调用返回 -1。 */
function writtenArg(name: string, args: readonly AstNode[]): number {
  if (/^(?:(?:write|append)File|truncate)(?:Sync)?$|^createWriteStream$/u.test(name)) return 0;
  if (/^(?:copyFile|cp|rename)(?:Sync)?$/u.test(name)) return 1;
  const flags = strProp(args[1], "value");
  return /^open(?:Sync)?$/u.test(name) && args[1] !== undefined && flags !== "r" ? 0 : -1;
}

/** 测试代码写有人轮询的文件，又不是把同一个函数里刚写好的临时文件改名换进去。 */
function directPolledWrites({ file, src }: SourceFile, body: readonly AstNode[], polled: ReadonlySet<string>): readonly ProbeFileProblem[] {
  const problems: ProbeFileProblem[] = [];
  const textOf = (n: AstNode | null | undefined): string => (n === null || n === undefined ? "" : src.slice(n.start, n.end));
  const check = (n: AstNode, written: Set<string>): void => {
    const args = asList(n["arguments"]);
    const { name } = calleeOf(n);
    const target = unwrap(args[writtenArg(name, args)]);
    if (target === null) return;
    const swapsFreshFile = name.startsWith("rename") && written.has(textOf(args[0]));
    if (name.startsWith("writeFile")) written.add(textOf(target));
    if ((target.type !== "Identifier" && target.type !== "MemberExpression") || !polled.has(lastSegment(textOf(target))) || swapsFreshFile) return;
    problems.push({ file, line: lineOf(src, n.start), kind: "polled-file-write", target: textOf(target), message: `a fake process reads ${textOf(target)} while this writes it in place: ${FIX}` });
  };
  const walk = (n: AstNode, written: Set<string>): void => {
    if (n.type === "CallExpression") check(n, written);
    const inner = isFnNode(n) ? new Set<string>() : written;
    childrenOf(n).forEach((c) => { walk(c, inner); });
  };
  const top = new Set<string>();
  body.forEach((n) => { walk(n, top); });
  return problems;
}

const EXEC_CALLEE_RE = /^(?:execFile|execFileSync|spawn|spawnSync|exec|execSync|fork)$/u;
const EXEC_WORD_RE = /\b(?:execFile|execFileSync|spawn|spawnSync|exec|execSync|fork)\b/u;

function isAstNode(value: unknown): value is AstNode {
  return typeof value === "object" && value !== null && "type" in value && "start" in value && "end" in value;
}

function nodeProp(node: AstNode, key: string): AstNode | null {
  const value = node[key];
  return isAstNode(value) ? value : null;
}

function isExecuteModeNumber(node: AstNode | undefined): boolean {
  const modeVal = node?.type === "Literal" ? node["value"] : undefined;
  return typeof modeVal === "number" && (modeVal & 0o111) !== 0;
}

function hasExecuteMode(options: AstNode | undefined): boolean {
  if (options?.type !== "ObjectExpression") return false;
  return asList(options["properties"]).some((prop) => {
    if (prop.type !== "Property") return false;
    const key = nodeProp(prop, "key");
    if (key === null) return false;
    const keyName = key.type === "Identifier" ? strProp(key, "name") : strProp(key, "value");
    if (keyName !== "mode") return false;
    return isExecuteModeNumber(nodeProp(prop, "value") ?? undefined);
  });
}

function startsWithShebang(content: AstNode | undefined): boolean {
  if (content === undefined) return false;
  if (content.type === "Literal") {
    return strProp(content, "value").startsWith("#!");
  }
  if (content.type === "TemplateLiteral") {
    const first = asList(content["quasis"]).at(0);
    if (first === undefined) return false;
    const value = first["value"];
    const raw = typeof value === "object" && value !== null && "raw" in value && typeof value.raw === "string" ? value.raw : "";
    return raw.startsWith("#!");
  }
  return false;
}

interface ExecWriteRecord {
  readonly node: AstNode;
  readonly target: string;
  readonly executable: boolean;
}

interface ExecRenameRecord {
  readonly source: string;
  readonly at: number;
}

interface ExecScopeState {
  readonly writes: ExecWriteRecord[];
  readonly renames: ExecRenameRecord[];
  readonly chmods: Set<string>;
  readonly execArgIds: Set<string>;
  readonly aliases: Map<string, Set<string>>;
  hasExec: boolean;
}

function collectPathExprs(
  node: AstNode | null | undefined,
  textOf: (n: AstNode | null | undefined) => string,
  out: Set<string>,
  allowTemplate: boolean,
): void {
  if (node === null || node === undefined) return;
  if (node.type === "TemplateLiteral") {
    if (!allowTemplate) return;
    for (const expr of asList(node["expressions"])) {
      collectPathExprs(expr, textOf, out, true);
    }
    return;
  }
  if (node.type === "Identifier" || node.type === "MemberExpression") {
    const expr = textOf(node);
    if (expr !== "") out.add(expr);
    return;
  }
  if (node.type === "CallExpression") {
    const expr = textOf(node);
    if (expr !== "") out.add(expr);
    for (const arg of asList(node["arguments"])) {
      collectPathExprs(arg, textOf, out, false);
    }
    return;
  }
  for (const child of childrenOf(node)) {
    collectPathExprs(child, textOf, out, allowTemplate);
  }
}

function recordAlias(
  node: AstNode,
  textOf: (n: AstNode | null | undefined) => string,
  aliases: Map<string, Set<string>>,
): void {
  if (node.type !== "VariableDeclarator") return;
  const id = nodeProp(node, "id");
  const init = nodeProp(node, "init");
  if (id?.type !== "Identifier" || init === null) return;
  const name = strProp(id, "name");
  if (name === "") return;
  const refs = aliases.get(name) ?? new Set<string>();
  collectPathExprs(init, textOf, refs, false);
  aliases.set(name, refs);
}

function expandExecArgExprs(initial: ReadonlySet<string>, aliases: ReadonlyMap<string, ReadonlySet<string>>): Set<string> {
  const expanded = new Set<string>(initial);
  const queue = [...initial];
  while (queue.length > 0) {
    const current = queue.pop();
    if (current === undefined) continue;
    const refs = aliases.get(current);
    if (refs === undefined) continue;
    for (const ref of refs) {
      if (!expanded.has(ref)) {
        expanded.add(ref);
        queue.push(ref);
      }
    }
  }
  return expanded;
}

function isRenamedAfter(renames: readonly ExecRenameRecord[], target: string, writeAt: number): boolean {
  return renames.some((r) => r.source === target && r.at > writeAt);
}

/** 写出来随后拿去执行的文件：原地写可执行文件或被执行调用引用的文件，又没有在同一作用域里写后 renameSync 换过去。 */
function directExecFileWrites({ file, src }: SourceFile, body: readonly AstNode[]): readonly ProbeFileProblem[] {
  const textOf = (n: AstNode | null | undefined): string => (n === null || n === undefined ? "" : src.slice(n.start, n.end));
  const problems: ProbeFileProblem[] = [];

  const collectCall = (n: AstNode, state: ExecScopeState): void => {
    const args = asList(n["arguments"]);
    const { name } = calleeOf(n);
    if (EXEC_CALLEE_RE.test(name)) {
      state.hasExec = true;
      collectPathExprs(args[0], textOf, state.execArgIds, true);
      collectPathExprs(args[1], textOf, state.execArgIds, false);
    }
    if (/^rename(?:Sync)?$/u.test(name)) {
      const source = textOf(args[0]);
      if (source !== "") state.renames.push({ source, at: n.start });
    }
    if (/^chmod(?:Sync)?$/u.test(name) && isExecuteModeNumber(args[1])) {
      const target = textOf(args[0]);
      if (target !== "") state.chmods.add(target);
    }
    if (!/^writeFile(?:Sync)?$/u.test(name)) return;
    const target = textOf(args[0]);
    if (target === "") return;
    state.writes.push({
      node: n,
      target,
      executable: hasExecuteMode(args[2]) || startsWithShebang(args[1]),
    });
  };

  const checkNode = (n: AstNode, state: ExecScopeState): void => {
    if (isFnNode(n)) {
      const inner = checkScope(childrenOf(n));
      if (inner.hasExec) {
        state.hasExec = true;
        for (const expr of inner.execArgIds) state.execArgIds.add(expr);
      }
      return;
    }
    if (n.type === "VariableDeclarator") recordAlias(n, textOf, state.aliases);
    if (n.type === "CallExpression") collectCall(n, state);
    for (const c of childrenOf(n)) checkNode(c, state);
  };

  const checkScope = (nodes: readonly AstNode[]): { readonly hasExec: boolean; readonly execArgIds: ReadonlySet<string> } => {
    const state: ExecScopeState = {
      writes: [],
      renames: [],
      chmods: new Set<string>(),
      execArgIds: new Set<string>(),
      aliases: new Map<string, Set<string>>(),
      hasExec: false,
    };
    for (const n of nodes) checkNode(n, state);
    if (!state.hasExec) return { hasExec: false, execArgIds: state.execArgIds };
    const reachedExecExprs = expandExecArgExprs(state.execArgIds, state.aliases);
    for (const write of state.writes) {
      if (isRenamedAfter(state.renames, write.target, write.node.start)) continue;
      if (!write.executable && !state.chmods.has(write.target) && !reachedExecExprs.has(write.target)) continue;
      problems.push({
        file,
        line: lineOf(src, write.node.start),
        kind: "exec-file-write",
        target: write.target,
        message: `this writes executable file ${write.target} in place before executing it: ${FIX}`,
      });
    }
    return { hasExec: true, execArgIds: reachedExecExprs };
  };

  checkScope(body);
  return problems;
}

const FILE_WORD_RE = /readFile|writeFile/u;
const CODE_TOKEN_RE = /"(?:\\[\s\S]|[^"\\\n])*"|'(?:\\[\s\S]|[^'\\\n])*'|\/\/[^\n]*|\/\*[\s\S]*?\*\/|[`{}/]/gu;
const TEMPLATE_TEXT_RE = /(?:[^\\`$]+|\\[\s\S]|\$(?!\{))*/uy;
const REGEX_LITERAL_RE = /\/(?:\\.|\[(?:\\.|[^\]\\\n])*\]|[^/\\\n[])+\//uy;
// 斜杠前面是这些时，可能是除号也可能是正则的开头。
const MAYBE_DIVISION_RE = /(?:[\w$)\]}"'`/]!?|\+\+|--)\s*$/u;

/** 从头到尾分一遍词，只为找出字符串和模板的正文。 */
class TextFinder {
  private readonly src: string;
  private at = 0;
  private depth = 0;
  private readonly outer: number[] = [];

  constructor(src: string) {
    this.src = src;
  }

  /** 下一段正文；分完了返回 null，分不清时返回 "unsure"。 */
  next(): { readonly text: string } | "unsure" | null {
    for (;;) {
      CODE_TOKEN_RE.lastIndex = this.at;
      const m = CODE_TOKEN_RE.exec(this.src);
      if (m === null) return null;
      const token = m[0];
      this.at = m.index + token.length;
      if (token === "`" || (token === "}" && this.closesHole())) return { text: this.templateText() };
      if (token.startsWith('"') || token.startsWith("'")) return { text: token };
      if (token === "{") this.depth += 1;
      if (token === "/" && !this.skipSlash(m.index)) return "unsure";
    }
  }

  /** 右花括号：收掉的是模板的插值，还是普通的一对括号。 */
  private closesHole(): boolean {
    const isHole = this.depth === 0 && this.outer.length > 0;
    this.depth = isHole ? (this.outer.pop() ?? 0) : this.depth - 1;
    return isHole;
  }

  /** 读一段模板正文，停在下一个插值里面或模板结束之后。 */
  private templateText(): string {
    TEMPLATE_TEXT_RE.lastIndex = this.at;
    const text = TEMPLATE_TEXT_RE.exec(this.src)?.[0] ?? "";
    this.at += text.length + 1;
    if (this.src.charAt(this.at - 1) === "$") {
      this.at += 1;
      this.outer.push(this.depth);
      this.depth = 0;
    }
    return text;
  }

  /** 跳过除号或整个正则；分不清是哪个、又会影响后面怎么分的，返回 false。 */
  private skipSlash(index: number): boolean {
    const lineEnd = this.src.indexOf("\n", index);
    if (!/["'`{}/]/u.test(this.src.slice(index + 1, lineEnd < 0 ? undefined : lineEnd))) return true;
    if (MAYBE_DIVISION_RE.test(this.src.slice(Math.max(0, index - 80), index))) return false;
    REGEX_LITERAL_RE.lastIndex = index;
    const literal = REGEX_LITERAL_RE.exec(this.src)?.[0];
    this.at = index + (literal?.length ?? 0);
    return literal !== undefined;
  }
}

/** 有没有哪段字符串或模板的正文提到读写文件；分不清的当作有。 */
function mayHoldScript(src: string): boolean {
  if (!FILE_WORD_RE.test(src)) return false;
  const finder = new TextFinder(src);
  for (let found = finder.next(); found !== null; found = finder.next()) {
    if (found === "unsure" || FILE_WORD_RE.test(found.text)) return true;
  }
  return false;
}

/** 可能写了有人轮询的文件：同时写着某个写文件的函数名和那个文件的名字。 */
function mayWriteAny(names: ReadonlySet<string>): (src: string) => boolean {
  const nameRe = new RegExp(`(?<![\\w$])(?:${[...names].join("|").replaceAll("$", "\\$")})(?![\\w$])`, "u");
  return (src) => WRITE_WORD_RE.test(src) && nameRe.test(src);
}
const WRITE_WORD_RE = /\b(?:writeFile|appendFile|truncate|createWriteStream|copyFile|cp|rename|open)(?:Sync)?\b/u;

export const PROBE_FILE_EXEMPTIONS: readonly ProbeFileExemption[] = [
  { file: "adapters/bounded-command.integration.test.ts", target: "pidFile", reason: "the reader polls until the text is a positive pid, so an empty read only waits" },
  { file: "adapters/claude-slash-commands-probe.integration.test.ts", target: "childPidFile", reason: "read once, after the probe timed out and killed the writer" },
  { file: "adapters/claude-slash-commands-probe.integration.test.ts", target: "join(barrierDir, cwdTag)", reason: "only checked for existence, the content is never read" },
  { file: "adapters/github-merge-fake-gh-test-fixture.ts", target: "counter", reason: "only the fake gh reads it, and the adapter calls gh one at a time" },
  { file: "adapters/github-merge.integration.test.ts", target: "pidFile", reason: "read once, after the command timed out and was killed" },
  { file: "board-devices-page.qr-tailscale.e2e.test.ts", target: "portFile", reason: "the fake tailscale takes an empty file as no port yet, the same as a missing one" },
  { file: "board-pairing-page-test-fixture.ts", target: "portFile", reason: "the fake tailscale takes an empty file as no port yet, and the test polls until the address shows up" },
  { file: "hc-dbus-isolation.acceptance.e2e.test.ts", target: "file", reason: "one reader polls until it is not empty, the other reads after the writer exited" },
  { file: "hc-dbus-isolation.acceptance.e2e.test.ts", target: "script", reason: "written once inside a fresh mkdtemp directory before spawning node" },
  { file: "segment5.e2e.test.ts", target: "agyOut", reason: "the reader polls until the file is not empty" },
  { file: "segment5.e2e.test.ts", target: "out", reason: "the reader polls until the file is not empty" },
  { file: "segment5.integration.test.ts", target: "markerPath", reason: "only checked for existence, the content is never read" },
  { file: "service/conversation-tail.no-trunc-append.test.ts", target: "f1", reason: "sample source text for a scanner, nothing runs it" },
  { file: "service/conversation-tail.no-trunc-append.test.ts", target: "f2", reason: "sample source text for a scanner, nothing runs it" },
  { file: "service/quota-service.edge.integration.test.ts", target: "countFile", reason: "read only after the command that writes it has ended" },
];

export function scanProbeFileWrites(sources: readonly SourceFile[], exemptions: readonly ProbeFileExemption[]): readonly ProbeFileProblem[] {
  const governed = sources.filter(({ file }) => isTestSupportFile(file));
  const bodies = new Map(governed.filter(({ src }) => hidesWords(src) || mayHoldScript(src)).map((s) => [s, parseProgram(s.file, s.src)]));
  const scripts = [...bodies].flatMap(([{ file, src }, body]) => scriptTexts(src, body, { inlineAll: false }).map((script) => ({ file, src, script })));
  const polled = new Set(scripts.flatMap(({ script }) => filesReadBy(script)));
  const mayWritePolled = mayWriteAny(polled);
  const mayWriteExec = (src: string): boolean => /\bwriteFile(?:Sync)?\b/u.test(src) && EXEC_WORD_RE.test(src);
  const problems = [
    ...scripts.flatMap(({ file, src, script }) => directScriptWrites(file, src, script)),
    ...(polled.size === 0 ? [] : governed.filter(({ src }) => hidesWords(src) || mayWritePolled(src)).flatMap((s) => directPolledWrites(s, bodies.get(s) ?? parseProgram(s.file, s.src), polled))),
    ...governed.filter(({ src }) => hidesWords(src) || mayWriteExec(src)).flatMap((s) => directExecFileWrites(s, bodies.get(s) ?? parseProgram(s.file, s.src))),
  ];
  const { kept, stale } = applyExemptions<ProbeFileProblem, ProbeFileExemption>(problems, exemptions, (item) => `${item.file} ${item.target}`);
  return [...kept, ...stale.map(({ file, target }) => ({ file, line: 1, kind: "stale-exemption" as const, target, message: `nothing writes ${target} in place any more: remove the exemption (the rule: ${FIX})` }))];
}
