import {
  applyExemptions, asList, calleeOf, childrenOf, HOLE_CLOSE, HOLE_OPEN, isFnNode, isTestSupportFile, lineOf, lineOfScriptText, parseProgram, scriptTexts, strProp, unwrap, type AstNode, type ScriptText,
} from "./board-mobile-quote-ready-ast-test-fixture.ts";

// 「假进程和测试之间传话的文件只整份替换」的扫描（规矩和正反例见 atomic-probe-file-guard.test.ts）。
// 先用关键字筛文件，筛中的才解析语法树；关键字只许比语法树上的判断宽，不许窄。

export interface ProbeFileProblem { readonly file: string; readonly line: number; readonly kind: "script-write" | "polled-file-write" | "stale-exemption"; readonly target: string; readonly message: string }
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

const FILE_CALL_RE = /(?:readFile|writeFile)(?:Sync)?\(/gu;
const FS_IMPORT_RE = /["'](?:node:)?fs(?:\/promises)?["']/gu;

/**
 * 可能有脚本正文在读写文件，三样占一样就解析：同一行前面有引号；前面的反引号是单数个，或者在插值里又开了一个（在模板里）；
 * 前后都有反引号，而且文件里提到 fs 不止一次（脚本自己也要引入 fs）。最后一样兜住反引号数错的，比如正则里单独写了一个。
 */
function mayHoldScript(src: string): boolean {
  const [open, close] = [src.indexOf("`"), src.lastIndexOf("`")];
  const importsFsTwice = [...src.matchAll(FS_IMPORT_RE)].length > 1;
  return [...src.matchAll(FILE_CALL_RE)].some(({ index }) => {
    if (/["'`]/u.test(src.slice(src.lastIndexOf("\n", index) + 1, index))) return true;
    if (open < 0 || index < open || index > close) return false;
    const before = src.slice(0, index).replace(/\\[\s\S]/gu, "");
    return importsFsTwice || before.split("`").length % 2 === 0 || /\$\{[^}`]*`[^`]*$/u.test(before);
  });
}

export const PROBE_FILE_EXEMPTIONS: readonly ProbeFileExemption[] = [
  { file: "adapters/bounded-command.integration.test.ts", target: "pidFile", reason: "the reader polls until the text is a positive pid, so an empty read only waits" },
  { file: "adapters/claude-slash-commands-probe.integration.test.ts", target: "childPidFile", reason: "read once, after the probe timed out and killed the writer" },
  { file: "adapters/claude-slash-commands-probe.integration.test.ts", target: "join(barrierDir, cwdTag)", reason: "only checked for existence, the content is never read" },
  { file: "adapters/github-cli-process.integration.test.ts", target: "pidFile", reason: "read once, after the command has ended" },
  { file: "adapters/github-merge-fake-gh-test-fixture.ts", target: "counter", reason: "only the fake gh reads it, and the adapter calls gh one at a time" },
  { file: "adapters/github-merge.integration.test.ts", target: "pidFile", reason: "read once, after the command timed out and was killed" },
  { file: "board-devices-page.qr-tailscale.e2e.test.ts", target: "portFile", reason: "the fake tailscale takes an empty file as no port yet, the same as a missing one" },
  { file: "board-header-quota-986-claude-test-fixture.ts", target: "join(configDir, \"sessions\", `${process.pid}.json`)", reason: "read by the backend, which skips a session file it cannot parse; the fake replies only after the write" },
  { file: "board-pairing-page-test-fixture.ts", target: "portFile", reason: "the fake tailscale takes an empty file as no port yet, and the test polls until the address shows up" },
  { file: "hc-dbus-isolation.acceptance.e2e.test.ts", target: "file", reason: "one reader polls until it is not empty, the other reads after the writer exited" },
  { file: "header-quota-ps-subtree-1171.integration.test.ts", target: "modeFile", reason: "written before the request that starts the fake pgrep, nothing polls it" },
  { file: "segment5.e2e.test.ts", target: "agyOut", reason: "the reader polls until the file is not empty" },
  { file: "segment5.e2e.test.ts", target: "out", reason: "the reader polls until the file is not empty" },
  { file: "segment5.integration.test.ts", target: "markerPath", reason: "only checked for existence, the content is never read" },
  { file: "service/conversation-tail.no-trunc-append.test.ts", target: "f1", reason: "sample source text for a scanner, nothing runs it" },
  { file: "service/conversation-tail.no-trunc-append.test.ts", target: "f2", reason: "sample source text for a scanner, nothing runs it" },
  { file: "service/quota-service.edge.integration.test.ts", target: "countFile", reason: "read only after the command that writes it has ended" },
  { file: "testing/work-groups-merge-1056-test-fixture.ts", target: "progressPath", reason: "only the fake gh reads it, and the adapter calls gh one at a time" },
];

export function scanProbeFileWrites(sources: readonly SourceFile[], exemptions: readonly ProbeFileExemption[]): readonly ProbeFileProblem[] {
  const governed = sources.filter(({ file }) => isTestSupportFile(file));
  const bodies = new Map(governed.filter(({ src }) => mayHoldScript(src)).map((s) => [s, parseProgram(s.file, s.src)]));
  const scripts = [...bodies].flatMap(([{ file, src }, body]) => scriptTexts(src, body).map((script) => ({ file, src, script })));
  const polled = new Set(scripts.flatMap(({ script }) => filesReadBy(script)));
  const mayWritePolled = new RegExp(`\\b(?:writeFile|appendFile|truncate|createWriteStream|copyFile|cp|rename|open)(?:Sync)?\\([^;]*?\\b(?:${[...polled].join("|").replaceAll("$", "\\$")})\\b`, "u");
  const problems = [
    ...scripts.flatMap(({ file, src, script }) => directScriptWrites(file, src, script)),
    ...(polled.size === 0 ? [] : governed.filter(({ src }) => mayWritePolled.test(src)).flatMap((s) => directPolledWrites(s, bodies.get(s) ?? parseProgram(s.file, s.src), polled))),
  ];
  const { kept, stale } = applyExemptions<ProbeFileProblem, ProbeFileExemption>(problems, exemptions, (item) => `${item.file} ${item.target}`);
  return [...kept, ...stale.map(({ file, target }) => ({ file, line: 1, kind: "stale-exemption" as const, target, message: `nothing writes ${target} in place any more: remove the exemption (the rule: ${FIX})` }))];
}
