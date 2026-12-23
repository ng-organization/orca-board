import {
  applyExemptions, asList, calleeOf, HOLE_OPEN, isFnNode, isTestSupportFile, lineOf, lineOfScriptText, numProp, parseProgram, prop, scriptTexts, strProp, unwrap, visit, type AstNode,
} from "./board-mobile-quote-ready-ast-test-fixture.ts";

// 「不自己打包看板、不自起浏览器、不自造假内核」的扫描（规矩和正反例见 shared-fixture-usage-guard.test.ts）。
// 打包、浏览器、假 hc 脚本三条管 apps/server/src 的每一个文件：违规写法藏进名字看不出是夹具的辅助里，也一样拦得住，不用顺着引入去找。
// 帧协议一条只管测试和测试辅助文件，业务代码本来就要用它。
// 每条先用关键字筛文件，筛中的才解析语法树；关键字只许比语法树上的判断宽，不许窄。

export type SharedFixtureRule = "board-bundle" | "own-browser" | "fake-hc-script" | "herdr-protocol";
export interface SharedFixtureProblem { readonly file: string; readonly line: number; readonly rule: SharedFixtureRule | "stale-exemption"; readonly message: string }
export interface SharedFixtureExemption { readonly file: string; readonly rule: SharedFixtureRule; readonly reason: string }
interface SourceFile { readonly file: string; readonly src: string }
interface ModuleUse { readonly name: string; readonly local: string; readonly node: AstNode }
interface Rule { readonly testSupportOnly: boolean; readonly message: string; mayMatch(src: string): boolean; linesIn(src: string, body: readonly AstNode[]): readonly number[] }

const isValue = (n: AstNode, key: string): boolean => n[key] !== "type";
const sourceOf = (n: AstNode): string => strProp(prop(n, "source"), "value");
const memberName = (n: AstNode): string => strProp(prop(n, "property"), n["computed"] === true ? "value" : "name");
const nameOrValue = (n: AstNode | null): string => (n?.type === "Literal" ? strProp(n, "value") : strProp(n, "name"));

/** `const { a: b } = init` 里取了哪些名字。 */
function destructured(declarator: AstNode): readonly ModuleUse[] {
  const id = prop(declarator, "id");
  if (id?.type !== "ObjectPattern") return [];
  return asList(id["properties"]).map((p) => {
    const value = prop(p, "value");
    return { name: nameOrValue(prop(p, "key")), local: strProp(value?.type === "AssignmentPattern" ? prop(value, "left") : value, "name"), node: p };
  });
}

/** 从某个模块里取用了哪些导出：具名导入、转手导出、整包 / 默认 / 动态导入、require 之后再取；只导入类型的不算。 */
function moduleUses(body: readonly AstNode[], isModule: (source: string) => boolean): readonly ModuleUse[] {
  const uses: ModuleUse[] = [];
  const objects = new Set<string>();
  const isModuleObject = (raw: AstNode | null): boolean => {
    const n = unwrap(raw);
    if (n?.type === "Identifier") return objects.has(strProp(n, "name"));
    if (n?.type === "ImportExpression") return isModule(sourceOf(n));
    if (n?.type === "MemberExpression") return memberName(n) === "default" && isModuleObject(prop(n, "object"));
    return n?.type === "CallExpression" && calleeOf(n).bare && calleeOf(n).name === "require" && isModule(strProp(asList(n["arguments"])[0], "value"));
  };
  const fromImport = (spec: AstNode): void => {
    const local = strProp(prop(spec, "local"), "name");
    if (spec.type !== "ImportSpecifier") objects.add(local);
    else if (isValue(spec, "importKind")) uses.push({ name: nameOrValue(prop(spec, "imported")), local, node: spec });
  };
  visit(body, (n) => {
    if (n.type === "ImportDeclaration" && isValue(n, "importKind") && isModule(sourceOf(n))) asList(n["specifiers"]).forEach(fromImport);
    if (n.type === "ExportNamedDeclaration" && isValue(n, "exportKind") && isModule(sourceOf(n))) {
      for (const spec of asList(n["specifiers"]).filter((s) => isValue(s, "exportKind"))) uses.push({ name: nameOrValue(prop(spec, "local")), local: "", node: spec });
    }
    if (n.type === "VariableDeclarator" && isModuleObject(prop(n, "init"))) {
      const id = prop(n, "id");
      if (id?.type === "Identifier") objects.add(strProp(id, "name"));
      uses.push(...destructured(n));
    }
    if (n.type === "MemberExpression" && isModuleObject(prop(n, "object"))) uses.push({ name: memberName(n), local: "", node: n });
  });
  return uses;
}

const nodesMatching = (body: readonly AstNode[], matches: (n: AstNode) => boolean): readonly AstNode[] => {
  const out: AstNode[] = [];
  visit(body, (n) => { if (matches(n)) out.push(n); });
  return out;
};
const linesOf = (src: string, found: readonly AstNode[]): readonly number[] => found.map((n) => lineOf(src, n.start));

const BUNDLERS: ReadonlySet<string> = new Set(["build", "createBuilder"]);
const bundleLines = (src: string, body: readonly AstNode[]): readonly number[] =>
  linesOf(src, moduleUses(body, (source) => source === "vite").filter((u) => BUNDLERS.has(u.name)).map((u) => u.node));

const ENGINES: ReadonlySet<string> = new Set(["chromium", "firefox", "webkit"]);
const LAUNCH_RE = /^launch/u;
const BROWSER_NAME_RE = /rowser$/u;

function launchNodes(body: readonly AstNode[]): readonly AstNode[] {
  const locals = new Set(moduleUses(body, (source) => /playwright/u.test(source)).filter((u) => ENGINES.has(u.name)).map((u) => u.local));
  const isEngine = (raw: AstNode | null | undefined): boolean => {
    const n = unwrap(raw);
    return n?.type === "MemberExpression" ? ENGINES.has(memberName(n)) : n?.type === "Identifier" && locals.has(strProp(n, "name"));
  };
  return nodesMatching(body, (n) => {
    if (n.type === "MemberExpression") return LAUNCH_RE.test(memberName(n)) && isEngine(prop(n, "object"));
    if (n.type === "VariableDeclarator") return isEngine(prop(n, "init")) && destructured(n).some((u) => LAUNCH_RE.test(u.name));
    const [target, method] = n.type === "CallExpression" ? asList(n["arguments"]) : [];
    return isEngine(target) && LAUNCH_RE.test(strProp(method, "value"));
  });
}

/** 存进变量的浏览器后来有没有关：`x = …Browser()` 之后出现 x.close；改名引入取浏览器的函数的一律解析。 */
function mayCloseHeldBrowser(src: string): boolean {
  if (/getSharedBoardBrowser\s+as\b/u.test(src)) return true;
  const held = src.split("rowser(").slice(0, -1).flatMap((before) => /([\w$]+)\s*(?::[^=;\n]*)?=[^=;\n]*$/u.exec(before.slice(before.lastIndexOf("\n") + 1))?.[1] ?? []);
  return held.some((name) => new RegExp(`(?<![\\w$])${name.replaceAll("$", "\\$")}[\\s)!?]*\\.\\s*close\\b`, "u").test(src));
}

function browserCloseNodes(body: readonly AstNode[]): readonly AstNode[] {
  const getters = new Set(moduleUses(body, (source) => source.startsWith(".")).filter((u) => u.name === "getSharedBoardBrowser").map((u) => u.local));
  const held = new Set<string>();
  const isGetterCall = (n: AstNode | null): boolean => n?.type === "CallExpression" && (BROWSER_NAME_RE.test(calleeOf(n).name) || getters.has(calleeOf(n).name));
  const isBrowser = (raw: AstNode | null): boolean => {
    const n = unwrap(raw);
    if (n?.type === "Identifier") return BROWSER_NAME_RE.test(strProp(n, "name")) || held.has(strProp(n, "name"));
    return n?.type === "MemberExpression" ? BROWSER_NAME_RE.test(memberName(n)) : isGetterCall(n);
  };
  return nodesMatching(body, (n) => {
    if (n.type === "VariableDeclarator" && isGetterCall(unwrap(prop(n, "init")))) held.add(strProp(prop(n, "id"), "name"));
    if (n.type === "AssignmentExpression" && isGetterCall(unwrap(prop(n, "right")))) held.add(strProp(prop(n, "left"), "name"));
    return n.type === "MemberExpression" && memberName(n) === "close" && isBrowser(prop(n, "object"));
  });
}

// 占位写法也算（#!__NODE__，写盘时才换成真路径）。
const NODE_SHEBANG_RE = new RegExp(`#!(?:[^\\n${HOLE_OPEN}]*node|${HOLE_OPEN}process\\.execPath)`, "iu");
const HC_REPLY_RE = /\bjsonrpc\b|\b(?:terminal|machine)\.list\b|\bevents\.subscribe\b/u;
const STATIC_HC_BUILDER = "buildStaticFakeHcConnectSource";
const isHcBody = (text: string): boolean => HC_REPLY_RE.test(text) || (/\bstdin\.pipe\(/u.test(text) && /\.pipe\(\s*process\.stdout\b/u.test(text));

const fakeHcLines = (src: string, body: readonly AstNode[]): readonly number[] => [
  ...linesOf(src, moduleUses(body, (source) => source.startsWith(".")).filter((u) => u.name === STATIC_HC_BUILDER).map((u) => u.node)),
  ...scriptTexts(src, body).flatMap((script) => {
    const at = NODE_SHEBANG_RE.exec(script.text)?.index ?? -1;
    return at >= 0 && isHcBody(script.text) ? [lineOfScriptText(src, script, at, "#!")] : [];
  }),
];

const FRAME_CODECS: ReadonlySet<string> = new Set(["HerdrFramedParser", "encodeHerdrFrame"]);
// 9 字节帧头：通道号 4 字节、类型 1 字节（位置 4）、长度 4 字节（位置 5）。
const HEADER_FIELDS: ReadonlyMap<string, number> = new Map([["readUInt8", 4], ["writeUInt8", 4], ["readUInt32LE", 5], ["writeUInt32LE", 5]]);

function protocolLines(src: string, body: readonly AstNode[]): readonly number[] {
  const tcpServers = moduleUses(body, (source) => source === "node:net" || source === "net").filter((u) => u.name === "createServer");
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
    ...moduleUses(body, (source) => source.startsWith(".")).filter((u) => FRAME_CODECS.has(u.name)).map((u) => u.node),
    ...nodesMatching(body, (n) => n.type === "CallExpression" && (handlesConnections(n) || (HEADER_FIELDS.has(calleeOf(n).name) && numProp(asList(n["arguments"]).at(-1)) === HEADER_FIELDS.get(calleeOf(n).name)))),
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
    mayMatch: (src) => (/playwright/u.test(src) && /\blaunch/u.test(src)) || /rowser\b[\s()!?]*\.\s*close\b/u.test(src) || mayCloseHeldBrowser(src),
    linesIn: (src, body) => linesOf(src, [...launchNodes(body), ...browserCloseNodes(body)]),
  },
  "fake-hc-script": {
    testSupportOnly: false,
    message: "do not write a fake hc / hc-relay script inline: use startFakeHerdrServer (or writeFakeHcRelay) from testing/fake-herdr-server.ts",
    mayMatch: (src) => src.includes(STATIC_HC_BUILDER) || (src.includes("#!") && (HC_REPLY_RE.test(src) || src.includes("stdin.pipe("))),
    linesIn: fakeHcLines,
  },
  "herdr-protocol": {
    testSupportOnly: true,
    message: "do not run your own TCP fake core or hand-write herdr frames: use startFakeHerdrServer from testing/fake-herdr-server.ts",
    mayMatch: (src) => /HerdrFramedParser|encodeHerdrFrame|UInt(?:8|32LE)\(/u.test(src) || (/["'](?:node:)?net["']/u.test(src) && src.includes("createServer")),
    linesIn: protocolLines,
  },
};
const RULE_NAMES = ["board-bundle", "own-browser", "fake-hc-script", "herdr-protocol"] as const;

export const SHARED_FIXTURE_EXEMPTIONS: readonly SharedFixtureExemption[] = [
  { file: "board-browser-shared-test-fixture.ts", rule: "board-bundle", reason: "builds the prebuilt board that every other test reuses" },
  { file: "board-seg5.e2e.test.ts", rule: "board-bundle", reason: "kept standalone by #922: builds its own production bundle in beforeAll" },
  { file: "board-tailwind-theme.e2e.test.ts", rule: "board-bundle", reason: "builds with its own options: the build output is what it checks" },
  { file: "board.e2e.test.ts", rule: "board-bundle", reason: "kept standalone by #922: covers the whole path from its own build to the page" },
  { file: "board-browser-shared-test-fixture.ts", rule: "own-browser", reason: "owns the shared browser: the only place that closes it" },
  { file: "board-browser-test-fixture.ts", rule: "own-browser", reason: "launches the shared browser that every other test reuses" },
  { file: "board-seg5.e2e.test.ts", rule: "own-browser", reason: "kept standalone by #922: launches and closes a browser of its own" },
  { file: "board.e2e.test.ts", rule: "own-browser", reason: "kept standalone by #922: launches and closes a browser of its own and times both" },
  { file: "testing/board-browser-shared.e2e.test.ts", rule: "own-browser", reason: "closes the shared browser on purpose to check that the next visit relaunches it" },
  { file: "adapters/herdr-hello-test-fixture.test.ts", rule: "fake-hc-script", reason: "unit test of the static fake hc builder itself" },
  { file: "adapters/sqlite/sqlite-migration-list.hub-removal-startup.acceptance.e2e.test.ts", rule: "fake-hc-script", reason: "protected acceptance test: boots a separate backend process on a minimal hc of its own" },
  { file: "agent-slash-commands-fakes-test-fixture.ts", rule: "fake-hc-script", reason: "its machine.exec really runs the program with the given folder, stdin and timeout" },
  { file: "board.e2e.test.ts", rule: "fake-hc-script", reason: "its fake hc dumps HC_SESSION and its pid so the test can check isolation and kill it" },
  { file: "hc-dbus-isolation.acceptance.e2e.test.ts", rule: "fake-hc-script", reason: "protected acceptance test: its fake hc reports the environment it was started with" },
  { file: "segment5.e2e.test.ts", rule: "fake-hc-script", reason: "its fake hc reports the environment it was started with and relays pushed events" },
  { file: "testing/fake-herdr-protocol.ts", rule: "fake-hc-script", reason: "part of the shared fake core: writes its relay" },
  { file: "testing/fake-herdr-relay.ts", rule: "fake-hc-script", reason: "part of the shared fake core: source of its relay script" },
  { file: "testing/hub-routes-removed.acceptance.integration.test.ts", rule: "fake-hc-script", reason: "protected acceptance test: boots a backend on a minimal hc of its own" },
  { file: "adapters/herdr-client.integration.test.ts", rule: "herdr-protocol", reason: "TCP proxy in front of the shared fake core: cuts or injects into the first subscriber" },
  { file: "adapters/herdr-framed-client.readonly.test.ts", rule: "herdr-protocol", reason: "unit test of the framed client: checks the exact frames it writes" },
  { file: "adapters/herdr-framed-client.test.ts", rule: "herdr-protocol", reason: "unit test of the framed client: feeds it good and broken frames" },
  { file: "adapters/herdr-framed-protocol.test.ts", rule: "herdr-protocol", reason: "unit test of the frame codec itself" },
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
  const rules = RULE_NAMES.filter((name) => (!RULES[name].testSupportOnly || isTestSupportFile(file)) && RULES[name].mayMatch(src));
  if (rules.length === 0) return [];
  const body = parseProgram(file, src);
  return rules.flatMap((rule) => [...new Set(RULES[rule].linesIn(src, body))].map((line) => ({ file, line, rule, message: RULES[rule].message })));
}

export function scanSharedFixtureUsage(sources: readonly SourceFile[], exemptions: readonly SharedFixtureExemption[]): readonly SharedFixtureProblem[] {
  const { kept, stale } = applyExemptions<SharedFixtureProblem, SharedFixtureExemption>(sources.flatMap(scanFile), exemptions, (item) => `${item.file} ${item.rule}`);
  return [...kept, ...stale.map(({ file, rule }) => ({ file, line: 1, rule: "stale-exemption" as const, message: `nothing in this file breaks ${rule} any more: remove the exemption` }))];
}
