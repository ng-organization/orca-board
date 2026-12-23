import {
  applyExemptions, asList, calleeOf, hidesWords, HOLE_CLOSE, HOLE_OPEN, isFnNode, isTestSupportFile, lineOf, lineOfScriptText, numProp, parseProgram, prop, scriptTexts, strProp, unwrap, visit, type AstNode,
} from "./board-mobile-quote-ready-ast-test-fixture.ts";

// 「不自己打包看板、不自起浏览器、不自造假内核」的扫描（规矩和正反例见 shared-fixture-usage-guard.test.ts）。
// 打包、浏览器、假 hc 脚本三条管 apps/server/src 的每一个文件：违规写法藏进名字看不出是夹具的辅助里，也一样拦得住，不用顺着引入去找。
// 帧协议一条只管测试和测试辅助文件，业务代码本来就要用它。
// 每条先用关键字筛文件，筛中的才解析语法树。关键字只挑「语法树上报出来就一定写着」的字，所以不比语法树窄；
// 唯一的例外是把脚本开头的 #! 拆成两截再拼，不管。

export type SharedFixtureRule = "board-bundle" | "own-browser" | "fake-hc-script" | "herdr-protocol";
export interface SharedFixtureProblem { readonly file: string; readonly line: number; readonly rule: SharedFixtureRule | "stale-exemption"; readonly message: string }
export interface SharedFixtureExemption { readonly file: string; readonly rule: SharedFixtureRule; readonly reason: string; readonly lines?: number }
interface SourceFile { readonly file: string; readonly src: string }
interface ModuleUse { readonly name: string; readonly local: string; readonly node: AstNode }
interface Rule { readonly testSupportOnly: boolean; readonly message: string; mayMatch(src: string): boolean; linesIn(src: string, nodes: readonly AstNode[], body: readonly AstNode[]): readonly number[] }

const isValue = (n: AstNode, key: string): boolean => n[key] !== "type";
const sourceOf = (n: AstNode): string => strProp(prop(n, "source"), "value");
const memberName = (n: AstNode): string => strProp(prop(n, "property"), n["computed"] === true ? "value" : "name");
const nameOrValue = (n: AstNode | null): string => (n?.type === "Literal" ? strProp(n, "value") : strProp(n, "name"));

/** `{ a: b }` 这种解构里取了哪些名字。 */
function patternNames(id: AstNode | null): readonly ModuleUse[] {
  if (id?.type !== "ObjectPattern") return [];
  return asList(id["properties"]).map((p) => {
    const value = prop(p, "value");
    return { name: nameOrValue(prop(p, "key")), local: strProp(value?.type === "AssignmentPattern" ? prop(value, "left") : value, "name"), node: p };
  });
}

const destructured = (declarator: AstNode): readonly ModuleUse[] => patternNames(prop(declarator, "id"));

/** `export * from` 整包转手导出，算取用了全部。 */
const EVERYTHING = "*";

/** 从某个模块里取用了哪些导出：具名导入、转手导出、整包 / 默认 / 动态导入（含 .then 里取）、require 之后再取；只导入类型的不算。 */
function moduleUses(nodes: readonly AstNode[], isModule: (source: string) => boolean): readonly ModuleUse[] {
  const collector = new ModuleUseCollector(isModule);
  for (const n of nodes) collector.take(n);
  return collector.uses;
}

class ModuleUseCollector {
  readonly uses: ModuleUse[] = [];
  /** 存着整个模块的变量名。 */
  private readonly objects = new Set<string>();
  private readonly isModule: (source: string) => boolean;

  constructor(isModule: (source: string) => boolean) {
    this.isModule = isModule;
  }

  take(n: AstNode): void {
    if (n.type === "ImportDeclaration") this.takeImport(n);
    else if (n.type === "ExportNamedDeclaration" || n.type === "ExportAllDeclaration") this.takeReexport(n);
    else if (n.type === "VariableDeclarator" && this.isModuleObject(prop(n, "init"))) this.takeBinding(prop(n, "id"));
    else if (n.type === "MemberExpression" && this.isModuleObject(prop(n, "object"))) this.uses.push({ name: memberName(n), local: "", node: n });
    else if (n.type === "CallExpression" && calleeOf(n).name === "then" && this.isModuleObject(calleeOf(n).object)) this.takeBinding(prop(asList(n["arguments"])[0], "params"));
  }

  private isModuleObject(raw: AstNode | null): boolean {
    const n = unwrap(raw);
    if (n?.type === "Identifier") return this.objects.has(strProp(n, "name"));
    if (n?.type === "ImportExpression") return this.isModule(sourceOf(n));
    if (n?.type === "MemberExpression") return memberName(n) === "default" && this.isModuleObject(prop(n, "object"));
    return n?.type === "CallExpression" && calleeOf(n).bare && calleeOf(n).name === "require" && this.isModule(strProp(asList(n["arguments"])[0], "value"));
  }

  private takeImport(n: AstNode): void {
    if (!isValue(n, "importKind") || !this.isModule(sourceOf(n))) return;
    for (const spec of asList(n["specifiers"])) {
      const local = strProp(prop(spec, "local"), "name");
      if (spec.type !== "ImportSpecifier") this.objects.add(local);
      else if (isValue(spec, "importKind")) this.uses.push({ name: nameOrValue(prop(spec, "imported")), local, node: spec });
    }
  }

  private takeReexport(n: AstNode): void {
    if (!isValue(n, "exportKind") || !this.isModule(sourceOf(n))) return;
    if (n.type === "ExportAllDeclaration") this.uses.push({ name: EVERYTHING, local: "", node: n });
    for (const spec of asList(n["specifiers"])) if (isValue(spec, "exportKind")) this.uses.push({ name: nameOrValue(prop(spec, "local")), local: "", node: spec });
  }

  private takeBinding(id: AstNode | null): void {
    if (id?.type === "Identifier") this.objects.add(strProp(id, "name"));
    this.uses.push(...patternNames(id));
  }
}

const linesOf = (src: string, found: readonly AstNode[]): readonly number[] => found.map((n) => lineOf(src, n.start));

const BUNDLERS: ReadonlySet<string> = new Set(["build", "createBuilder", EVERYTHING]);
const bundleLines = (src: string, nodes: readonly AstNode[]): readonly number[] =>
  linesOf(src, moduleUses(nodes, (source) => source === "vite").filter((u) => BUNDLERS.has(u.name)).map((u) => u.node));

const ENGINES: ReadonlySet<string> = new Set(["chromium", "firefox", "webkit"]);
const LAUNCH_RE = /^launch/u;
const BROWSER_NAME_RE = /rowser$/u;

/**
 * 自起浏览器：按 chromium / firefox / webkit 这几个名字认，不管从哪引入；改了名的跟着改名走。
 * 把它们转手导出也算，不然别的文件引过去换个名字就看不出来了。
 */
function launchNodes(nodes: readonly AstNode[]): readonly AstNode[] {
  const locals = new Set<string>(ENGINES);
  const isEngine = (raw: AstNode | null | undefined): boolean => {
    const n = unwrap(raw);
    return n?.type === "MemberExpression" ? ENGINES.has(memberName(n)) : n?.type === "Identifier" && locals.has(strProp(n, "name"));
  };
  const takesEngine = (declarator: AstNode): boolean => isEngine(prop(declarator, "init")) || destructured(declarator).some((u) => ENGINES.has(u.name));
  for (const u of moduleUses(nodes, () => true)) if (ENGINES.has(u.name) && u.local !== "") locals.add(u.local);
  for (const n of nodes) {
    if (n.type !== "VariableDeclarator") continue;
    if (isEngine(prop(n, "init"))) locals.add(strProp(prop(n, "id"), "name"));
    for (const u of destructured(n)) if (ENGINES.has(u.name)) locals.add(u.local);
  }
  const handsOn = (n: AstNode): boolean => {
    if (n.type === "ExportAllDeclaration") return isValue(n, "exportKind") && /playwright/u.test(sourceOf(n));
    if (n.type === "ExportDefaultDeclaration") return isEngine(prop(n, "declaration"));
    if (n.type !== "ExportNamedDeclaration" || !isValue(n, "exportKind")) return false;
    const names = prop(n, "source") === null ? locals : ENGINES;
    return asList(n["specifiers"]).some((spec) => isValue(spec, "exportKind") && names.has(nameOrValue(prop(spec, "local")))) || asList(prop(n, "declaration")?.["declarations"]).some(takesEngine);
  };
  return nodes.filter((n) => {
    if (n.type === "MemberExpression") return LAUNCH_RE.test(memberName(n)) && isEngine(prop(n, "object"));
    if (n.type === "VariableDeclarator") return isEngine(prop(n, "init")) && destructured(n).some((u) => LAUNCH_RE.test(u.name));
    const [target, method] = n.type === "CallExpression" ? asList(n["arguments"]) : [];
    return handsOn(n) || (isEngine(target) && LAUNCH_RE.test(strProp(method, "value")));
  });
}

const EXPORT_ALL_RE = /\bexport(?:\s|\/\*[\s\S]*?\*\/|\/\/[^\n]*)*\*/u;
const mayLaunch = (src: string): boolean => /chromium|firefox|webkit/u.test(src) || (src.includes("playwright") && EXPORT_ALL_RE.test(src));

/** 哪些变量直接存了取浏览器的函数的返回值；写法认不准的返回 null。 */
function heldBrowserNames(src: string): ReadonlySet<string> | null {
  if (/getSharedBoardBrowser(?!\s*[(),;.}]|[\w$])/u.test(src)) return null;
  const held = new Set<string>();
  for (const { index } of src.matchAll(/rowser(?![\w$])\s*[(<?!/)\]"']/gu)) {
    const before = src.slice(Math.max(0, index - 300), index);
    const start = before.length - (/(?:[\w$]+[!?]*\s*\.\s*|\bawait\s*|[\s(])*[\w$]*$/u.exec(before)?.[0].length ?? 0);
    const lead = before.slice(0, start);
    if ((start === 0 && index > 300) || /[.)\]/"'`]$|[^=]>$/u.test(lead)) return null;
    if (!lead.endsWith("=")) continue;
    const name = /([\w$]+)\s*!?\s*(?::[^=;{}()]*)?=$/u.exec(lead)?.[1];
    if (name === undefined) return null;
    held.add(name);
  }
  return held;
}

/**
 * 可能关了浏览器：逐个看 close 前面是什么。认得出是「某个名字.close」的，名字以 rowser 结尾、或存过浏览器才算；
 * 不是取成员的不算；其余认不出的（括号、方括号、注释后面）一律算。
 */
function mayCloseBrowser(src: string): boolean {
  if (!src.includes("rowser")) return false;
  const owners = new Set<string>();
  for (const { index } of src.matchAll(/(?<![\w$])close(?![\w$])/gu)) {
    const before = src.slice(Math.max(0, index - 200), index);
    const owner = /([\w$]+)[!?]*\s*\.\s*$/u.exec(before)?.[1];
    if (owner !== undefined) owners.add(owner);
    else if (/(?:[./]|\[\s*["'])\s*$/u.test(before)) return true;
  }
  if (owners.size === 0) return false;
  const held = heldBrowserNames(src);
  return held === null || [...owners].some((name) => BROWSER_NAME_RE.test(name) || held.has(name));
}

function browserCloseNodes(nodes: readonly AstNode[]): readonly AstNode[] {
  const getters = new Set(moduleUses(nodes, (source) => source.startsWith(".")).filter((u) => u.name === "getSharedBoardBrowser").map((u) => u.local));
  const held = new Set<string>();
  const isGetterCall = (n: AstNode | null): boolean => n?.type === "CallExpression" && (BROWSER_NAME_RE.test(calleeOf(n).name) || getters.has(calleeOf(n).name));
  const isBrowser = (raw: AstNode | null): boolean => {
    const n = unwrap(raw);
    if (n?.type === "Identifier") return BROWSER_NAME_RE.test(strProp(n, "name")) || held.has(strProp(n, "name"));
    return n?.type === "MemberExpression" ? BROWSER_NAME_RE.test(memberName(n)) : isGetterCall(n);
  };
  return nodes.filter((n) => {
    if (n.type === "VariableDeclarator" && isGetterCall(unwrap(prop(n, "init")))) held.add(strProp(prop(n, "id"), "name"));
    if (n.type === "AssignmentExpression" && isGetterCall(unwrap(prop(n, "right")))) held.add(strProp(prop(n, "left"), "name"));
    return n.type === "MemberExpression" && memberName(n) === "close" && isBrowser(prop(n, "object"));
  });
}

// 占位写法也算（#!__NODE__，写盘时才换成真路径）。
const NODE_SHEBANG_RE = new RegExp(`#!(?:[^\\n${HOLE_OPEN}]*node|${HOLE_OPEN}process\\.execPath)`, "iu");
const HC_REPLY_RE = /\bjsonrpc\b|\b(?:terminal|machine)\.list\b|\bevents\.subscribe\b/u;
const STATIC_HC_BUILDER = "buildStaticFakeHcConnectSource";
// 独占一行又解不开的插值（函数返回、别的文件引入、对象成员、参数传入）：看不到正文是什么，当作假 hc。
const HIDDEN_BODY_RE = new RegExp(`(?:^|\\n)[ \\t]*${HOLE_OPEN}[^${HOLE_CLOSE}]*${HOLE_CLOSE}[ \\t]*;?[ \\t]*(?:\\n|$)`, "u");
const isHcBody = (text: string): boolean => HC_REPLY_RE.test(text) || HIDDEN_BODY_RE.test(text) || (/\bstdin\.pipe\(/u.test(text) && /\.pipe\(\s*process\.stdout\b/u.test(text));

const fakeHcLines = (src: string, nodes: readonly AstNode[], body: readonly AstNode[]): readonly number[] => [
  ...linesOf(src, moduleUses(nodes, (source) => source.startsWith(".")).filter((u) => u.name === STATIC_HC_BUILDER).map((u) => u.node)),
  ...scriptTexts(src, body, { inlineAll: true }).flatMap((script) => {
    const at = NODE_SHEBANG_RE.exec(script.text)?.index ?? -1;
    return at >= 0 && isHcBody(script.text) ? [lineOfScriptText(src, script, at, "#!")] : [];
  }),
];

const FRAME_CODECS: ReadonlySet<string> = new Set(["HerdrFramedParser", "encodeHerdrFrame"]);
// 9 字节帧头：通道号 4 字节、类型 1 字节（位置 4）、长度 4 字节（位置 5）。
const HEADER_FIELDS: ReadonlyMap<string, number> = new Map([["readUInt8", 4], ["writeUInt8", 4], ["readUInt32LE", 5], ["writeUInt32LE", 5]]);

function protocolLines(src: string, nodes: readonly AstNode[]): readonly number[] {
  const tcpServers = moduleUses(nodes, (source) => source === "node:net" || source === "net").filter((u) => u.name === "createServer");
  const locals = new Set(tcpServers.map((u) => u.local));
  const members = new Set(tcpServers.map((u) => u.node));
  const handlesConnections = (n: AstNode): boolean => {
    const { name, bare } = calleeOf(n);
    const args = asList(n["arguments"]);
    const callee = prop(n, "callee");
    if (bare ? locals.has(name) : callee !== null && members.has(callee)) return args.some((a) => isFnNode(a) || a.type === "Identifier");
    return tcpServers.length > 0 && /^(?:on|once|addListener)$/u.test(name) && strProp(args[0], "value") === "connection";
  };
  return linesOf(src, [
    ...moduleUses(nodes, (source) => source.startsWith(".")).filter((u) => FRAME_CODECS.has(u.name)).map((u) => u.node),
    ...nodes.filter((n) => n.type === "CallExpression" && (handlesConnections(n) || (HEADER_FIELDS.has(calleeOf(n).name) && numProp(asList(n["arguments"]).at(-1)) === HEADER_FIELDS.get(calleeOf(n).name)))),
  ]);
}

const RULES: Readonly<Record<SharedFixtureRule, Rule>> = {
  "board-bundle": {
    testSupportOnly: false,
    message: "do not bundle the board with vite here: call resolvePrebuiltBoardDist from board-browser-test-fixture.ts",
    mayMatch: (src) => /["']vite["']/u.test(src),
    linesIn: bundleLines,
  },
  "own-browser": {
    testSupportOnly: false,
    message: "do not launch a browser or close the shared one: use withBoardBrowserContext from board-browser-test-fixture.ts and close only your own context",
    mayMatch: (src) => mayLaunch(src) || mayCloseBrowser(src),
    linesIn: (src, nodes) => linesOf(src, [...launchNodes(nodes), ...browserCloseNodes(nodes)]),
  },
  "fake-hc-script": {
    testSupportOnly: false,
    message: "do not write a fake hc / hc-relay script inline: use startFakeHerdrServer (or writeFakeHcRelay) from testing/fake-herdr-server.ts",
    mayMatch: (src) => src.includes(STATIC_HC_BUILDER) || src.includes("#!"),
    linesIn: fakeHcLines,
  },
  "herdr-protocol": {
    testSupportOnly: true,
    message: "do not run your own TCP fake core or hand-write herdr frames: use startFakeHerdrServer from testing/fake-herdr-server.ts",
    mayMatch: (src) => /HerdrFramedParser|encodeHerdrFrame|UInt(?:8|32LE)/u.test(src) || (/["'](?:node:)?net["']/u.test(src) && src.includes("createServer")),
    linesIn: protocolLines,
  },
};
const RULE_NAMES = ["board-bundle", "own-browser", "fake-hc-script", "herdr-protocol"] as const;

export const SHARED_FIXTURE_EXEMPTIONS: readonly SharedFixtureExemption[] = [
  { file: "board-browser-shared-test-fixture.ts", rule: "board-bundle", reason: "builds the prebuilt board that every other test reuses" },
  { file: "board-seg5.e2e.test.ts", rule: "board-bundle", reason: "kept standalone by #922: builds its own production bundle in beforeAll" },
  { file: "board-tailwind-theme.e2e.test.ts", rule: "board-bundle", reason: "builds with its own options: the build output is what it checks" },
  { file: "board.e2e.test.ts", rule: "board-bundle", reason: "kept standalone by #922: covers the whole path from its own build to the page" },
  { file: "testing/board-askpass-card-page-test-fixture.ts", rule: "board-bundle", lines: 1, reason: "builds a page holding only the askpass card: the board does not mount that card yet" },
  { file: "testing/board-bottom-bar-test-fixture.ts", rule: "board-bundle", lines: 1, reason: "builds a page with all bottom bar buttons wired: the board passes no handler for the overview and roles buttons yet" },
  { file: "board-browser-shared-test-fixture.ts", rule: "own-browser", reason: "owns the shared browser: the only place that closes it" },
  { file: "board-browser-test-fixture.ts", rule: "own-browser", reason: "launches the shared browser that every other test reuses" },
  { file: "board-seg5.e2e.test.ts", rule: "own-browser", reason: "kept standalone by #922: launches and closes a browser of its own" },
  { file: "board.e2e.test.ts", rule: "own-browser", reason: "kept standalone by #922: launches and closes a browser of its own and times both" },
  { file: "board-browser-shared-test-fixture.tracked.test.ts", rule: "own-browser", lines: 1, reason: "closes a fake browser through the tracking wrapper to stage a disconnect in mid-test; no real browser is involved" },
  { file: "testing/board-browser-shared.e2e.test.ts", rule: "own-browser", reason: "closes the shared browser on purpose to check that the next visit relaunches it" },
  { file: "adapters/github-cli.review.integration.test.ts", rule: "fake-hc-script", reason: "a fake gh, not hc: each test passes its body in as a parameter" },
  { file: "adapters/herdr-hello-test-fixture.test.ts", rule: "fake-hc-script", reason: "unit test of the static fake hc builder itself" },
  { file: "adapters/herdr-hello-test-fixture.ts", rule: "fake-hc-script", reason: "the static fake hc builder itself" },
  { file: "adapters/sqlite/sqlite-migration-list.hub-removal-startup.acceptance.e2e.test.ts", rule: "fake-hc-script", reason: "protected acceptance test: boots a separate backend process on a minimal hc of its own" },
  { file: "agent-slash-commands-fakes-test-fixture.ts", rule: "fake-hc-script", reason: "its machine.exec really runs the program with the given folder, stdin and timeout" },
  { file: "board.e2e.test.ts", rule: "fake-hc-script", reason: "its fake hc dumps HC_SESSION and its pid so the test can check isolation and kill it" },
  { file: "hc-dbus-isolation.acceptance.e2e.test.ts", rule: "fake-hc-script", reason: "protected acceptance test: its fake hc reports the environment it was started with" },
  { file: "segment5.e2e.test.ts", rule: "fake-hc-script", reason: "its fake hc reports the environment it was started with and relays pushed events" },
  { file: "service/work-group-thin-cli.ts", rule: "fake-hc-script", reason: "product code, not a fake hc: builds the orca CLI installed on other machines from sections in other files" },
  { file: "testing/fake-herdr-protocol.ts", rule: "fake-hc-script", reason: "part of the shared fake core: writes its relay" },
  { file: "testing/fake-herdr-relay.ts", rule: "fake-hc-script", reason: "part of the shared fake core: source of its relay script" },
  { file: "adapters/herdr-client.integration.test.ts", rule: "herdr-protocol", reason: "TCP proxy in front of the shared fake core: cuts or injects into the first subscriber" },
  { file: "adapters/herdr-framed-client.readonly.test.ts", rule: "herdr-protocol", reason: "unit test of the framed client: checks the exact frames it writes" },
  { file: "adapters/herdr-framed-client.test.ts", rule: "herdr-protocol", reason: "unit test of the framed client: feeds it good and broken frames" },
  { file: "adapters/herdr-framed-protocol.test.ts", rule: "herdr-protocol", reason: "unit test of the frame codec itself" },
  { file: "adapters/herdr-raw-errors.acceptance.test.ts", rule: "herdr-protocol", lines: 1, reason: "unit test feeds the framed client a control frame with an unreadable body, which needs the frame encoder" },
  { file: "board-live-terminal-tap-test-fixture.ts", rule: "herdr-protocol", reason: "TCP proxies around the shared fake core: record frames and cut connections" },
  { file: "board-live-terminal.e2e.test.ts", rule: "herdr-protocol", reason: "hand-made frames check that the recorder in front of the fake core sees each kind" },
  { file: "board-pwa-shell-test-fixture.ts", rule: "herdr-protocol", reason: "plain TCP link between browser and backend that can be cut; no herdr traffic" },
  { file: "board-terminal-input.e2e.test.ts", rule: "herdr-protocol", reason: "self-check of the input recorder: sends it split frames directly" },
  { file: "board-terminal-tree-framed-events.e2e.test.ts", rule: "herdr-protocol", reason: "speaks frames to the fake hc as a client to check the channel of each event" },
  { file: "board-terminal-viewport-resize.e2e.test.ts", rule: "herdr-protocol", reason: "self-check of the frame recorder: sends it each kind of frame directly" },
  { file: "real-herdr-desktop-viewer-test-fixture.test.ts", rule: "herdr-protocol", reason: "unit test of the desktop viewer: feeds it good and broken frames" },
  { file: "real-herdr-desktop-viewer-test-fixture.ts", rule: "herdr-protocol", reason: "framed client that acts as a second viewer of a real herdr-core" },
  { file: "segment5.e2e.test.ts", rule: "herdr-protocol", reason: "event relay that pushes notifications into its own fake hc processes" },
  { file: "terminal-input-recorder-test-fixture.ts", rule: "herdr-protocol", reason: "TCP proxy in front of the shared fake core: records the bytes typed into each terminal" },
  { file: "terminal-screen-stream.resize.integration.test.ts", rule: "herdr-protocol", reason: "self-check of the fake core: attaches to it as a raw framed client" },
  { file: "testing/fake-herdr-attach.ts", rule: "herdr-protocol", reason: "part of the shared fake core: attach channels" },
  { file: "testing/fake-herdr-protocol.ts", rule: "herdr-protocol", reason: "part of the shared fake core: framing" },
  { file: "testing/fake-herdr-server-contract-test-fixture.ts", rule: "herdr-protocol", reason: "contract tests of the shared fake core: talk to it as a raw framed client" },
  { file: "testing/fake-herdr-server.ts", rule: "herdr-protocol", reason: "the shared fake core itself" },
];

function scanFile({ file, src }: SourceFile): readonly SharedFixtureProblem[] {
  const hidden = hidesWords(src);
  const rules = RULE_NAMES.filter((name) => (!RULES[name].testSupportOnly || isTestSupportFile(file)) && (hidden || RULES[name].mayMatch(src)));
  if (rules.length === 0) return [];
  const body = parseProgram(file, src);
  const nodes: AstNode[] = [];
  visit(body, (n) => { nodes.push(n); });
  return rules.flatMap((rule) => [...new Set(RULES[rule].linesIn(src, nodes, body))].map((line) => ({ file, line, rule, message: RULES[rule].message })));
}

/** 例外写了 lines 的，数的是报出来的行（打包和帧编解码按引入那行算，不按调用次数）；超过就整条作废，全部照报。 */
export function scanSharedFixtureUsage(sources: readonly SourceFile[], exemptions: readonly SharedFixtureExemption[]): readonly SharedFixtureProblem[] {
  const problems = sources.flatMap(scanFile);
  const keyOf = (item: SharedFixtureProblem | SharedFixtureExemption): string => `${item.file} ${item.rule}`;
  const holds = exemptions.filter((e) => e.lines === undefined || problems.filter((p) => keyOf(p) === keyOf(e)).length <= e.lines);
  const { kept, stale } = applyExemptions<SharedFixtureProblem, SharedFixtureExemption>(problems, holds, keyOf);
  return [...kept, ...stale.map(({ file, rule }) => ({ file, line: 1, rule: "stale-exemption" as const, message: `nothing in this file breaks ${rule} any more: remove the exemption` }))];
}
