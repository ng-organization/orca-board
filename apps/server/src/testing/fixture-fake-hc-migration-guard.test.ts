import { existsSync, readFileSync } from "node:fs";
import { dirname, relative, resolve } from "node:path";
import { describe, expect, it } from "vitest";

// #935 验收测试（母单 #888，7a/8）：剩余 2 个 Fake*Core 夹具、3 个手写 hc-relay / hc-pipe 夹具、
// 17 个内联假 hc 夹具，一律改由共用底座 fake-herdr-server.ts 的 startFakeHerdrServer（或已迁到它的 FakeHerdrCore）
// 提供假内核与 hcBin / relay，不再手写 #!/usr/bin/env node 假脚本、不再 createServer( 自建假内核协议。
// 纯静态读文件：先去掉注释（保留字符串，假脚本正文就在字符串里），再按正则判断，不起子进程。

const SERVER_SRC = resolve(import.meta.dirname, "..");
const SHARED_SERVER = resolve(SERVER_SRC, "testing/fake-herdr-server.ts");
const SHARED_CORE = resolve(SERVER_SRC, "terminal-screen-stream-core-test-fixture.ts");
const SHARED_BASE_RE = /\/testing\/fake-herdr-[\w-]+\.ts$/u;
const HELLO_FIXTURE = resolve(SERVER_SRC, "adapters/herdr-hello-test-fixture.ts");

/** A：剩余 2 个手写 socket 假内核类（FakeU5Core / FakeU6Core）。 */
const FAKE_CORE_FIXTURES = ["board-conversation-u5-test-fixture.ts", "board-conversation-u6-test-fixture.ts"] as const;

/** B：手写 hc-relay / hc-pipe 连到已迁移 FakeHerdrCore 的夹具。 */
const RELAY_FIXTURES = [
  "board-live-terminal-test-fixture.ts",
  "board-terminal-input-test-fixture.ts",
  "terminal-screen-stream-test-fixture.ts",
] as const;

/** C：内联 #!/usr/bin/env node 假 hc 的夹具。 */
const INLINE_HC_FIXTURES = [
  "board-composer-review-test-fixture.ts",
  "board-composer-slash-picker-test-fixture.ts",
  "board-composer-test-fixture.ts",
  "board-conversation-questions-test-fixture.ts",
  "board-conversation-style-test-fixture.ts",
  "board-observed-question-keys-test-fixture.ts",
  "board-offline-notice-test-fixture.ts",
  "board-project-rows-test-fixture.ts",
  "board-row-styles-test-fixture.ts",
  "board-seg3-test-fixture.ts",
  "board-shell-test-fixture.ts",
  "board-status-dots-test-fixture.ts",
  "board-terminal-tree-test-fixture.ts",
  "board-tree-look-test-fixture.ts",
  "board-u18-test-fixture.ts",
  "conversation-slash-command-test-fixture.ts",
  "server-repo-identity-test-fixture.ts",
] as const;

const ALL_FIXTURES: readonly string[] = [...FAKE_CORE_FIXTURES, ...RELAY_FIXTURES, ...INLINE_HC_FIXTURES];

/** 迁移前 22 个夹具的物理行数合计（同 wc -l），AC1 要求净减少。 */
const BASELINE_TOTAL_LINES = 5836;

/** 明确不动、且自带假脚本的例外文件：本单不碰，假脚本必须原样留着。 */
const UNTOUCHED_SCRIPT_FILES = [
  "board.e2e.test.ts",
  "board-pairing-page-test-fixture.ts",
  "adapters/herdr-hello-test-fixture.ts",
] as const;

/** 禁区与受保护文件：清单里一个都不能有。 */
const NO_GO_RE = /(?:^|\/)work-groups?[-.]|^api\/|^index\.ts$|\.acceptance\.|\.e2e\.test\.ts$|board-pairing-page-|herdr-hello-/u;

const SHEBANG_RE = /#!\/usr\/bin\/env node/u;
const FORBIDDEN: readonly { readonly what: string; readonly pattern: RegExp }[] = [
  { what: "内联假 hc / hc-relay / hc-pipe 脚本 #!/usr/bin/env node", pattern: SHEBANG_RE },
  { what: "自建假内核 createServer(", pattern: /\bcreateServer\s*\(/u },
  { what: "从 node:net 导入 createServer", pattern: /\bimport\s*\{[^}]*\bcreateServer\b[^}]*\}\s*from\s*["'](?:node:)?net["']/u },
  { what: "直接引入 HerdrFramedParser / encodeHerdrFrame", pattern: /\b(?:HerdrFramedParser|encodeHerdrFrame)\b/u },
  { what: "手写 9 字节帧头（类型位 4 / 长度位 5）", pattern: /\b(?:read|write)UInt(?:8|32LE)\([^()]*\b[45]\s*\)/u },
];

/** 握手异常夹具里手写假 hc 的生成器：改用它们不算切到共用底座。 */
const HELLO_SCRIPT_WRITERS: ReadonlySet<string> = new Set(["writeStaticFakeHcConnectBin", "buildStaticFakeHcConnectSource"]);
const SHARED_RELAY_WRITERS: ReadonlySet<string> = new Set(["writeFakeHcRelay", "copyFakeHcRelay"]);
const MEMBER_RELAY_RE = /\.\s*(?:hcBin\b|(?:write|copy)?[Rr]elay\w*\s*\()/u;

const CODE_OR_COMMENT_RE = /("(?:\\[\s\S]|[^"\\\n])*"|'(?:\\[\s\S]|[^'\\\n])*'|`(?:\\[\s\S]|[^`\\])*`)|\/\/[^\n]*|\/\*[\s\S]*?\*\//gu;
const NAMED_IMPORT_RE = /\bimport\s+(?:type\s+)?\{([^}]*)\}\s*from\s*["'](\.{1,2}\/[^"']+)["']/gu;
const RELATIVE_SPEC_RE = /\b(?:from|import)\s*\(?\s*["'](\.{1,2}\/[^"']+)["']/gu;

const abs = (file: string): string => resolve(SERVER_SRC, file);

/** 去掉注释、保留字符串（假脚本正文就在字符串里）。 */
const codeOf = (file: string): string =>
  readFileSync(file, "utf8").replace(CODE_OR_COMMENT_RE, (whole: string, str: string | undefined) => str ?? whole.replace(/[^\n]/gu, " "));

const physicalLines = (file: string): number => (readFileSync(file, "utf8").match(/\n/gu) ?? []).length;

const relativeImports = (file: string): readonly string[] =>
  [...codeOf(file).matchAll(RELATIVE_SPEC_RE)].map((m) => resolve(dirname(file), m[1] ?? ""));

/** 以值（非 type-only）从某个相对路径导入的名字：解析后的路径 → 本地名列表。 */
function valueImports(file: string): ReadonlyMap<string, readonly string[]> {
  const byPath = new Map<string, string[]>();
  for (const m of codeOf(file).matchAll(NAMED_IMPORT_RE)) {
    if (m[0].includes("import type")) continue;
    const names = (m[1] ?? "").split(",").map((s) => s.trim()).filter((s) => s.length > 0 && !s.startsWith("type "));
    const target = resolve(dirname(file), m[2] ?? "");
    byPath.set(target, [...(byPath.get(target) ?? []), ...names]);
  }
  return byPath;
}

const importedNames = (spec: readonly string[]): readonly string[] => spec.map((s) => s.split(/\s+as\s+/u)[0]?.trim() ?? "");

const callsSharedServer = (file: string): boolean =>
  relativeImports(file).includes(SHARED_SERVER) && /\bstartFakeHerdrServer\s*\(/u.test(codeOf(file));

/** 直接调用 startFakeHerdrServer，或经一个辅助（FakeHerdrCore 或拆出的夹具，它自己直接调用）复用。 */
function reachesSharedServer(file: string): boolean {
  if (callsSharedServer(file)) return true;
  return relativeImports(file).some((dep) => dep !== SHARED_SERVER && existsSync(dep) && callsSharedServer(dep));
}

/** relay / hcBin 取自共用底座：FakeHerdrCore / handle 的 hcBin、writeRelay*() / relayIn() 一类方法，或底座导出的 relay 写入函数。 */
function usesSharedRelay(file: string): boolean {
  const code = codeOf(file);
  if (MEMBER_RELAY_RE.test(code)) return true;
  const shared = [...valueImports(file)].filter(([path]) => SHARED_BASE_RE.test(path)).flatMap(([, names]) => names);
  return importedNames(shared).some((name) => SHARED_RELAY_WRITERS.has(name)
    && new RegExp(`(?<![\\w$.])${name}\\s*\\(`, "u").test(code));
}

/** 直接引入的本地辅助里（共用底座与握手异常夹具除外）仍藏着假脚本：把内联假 hc 挪个地方不算迁移。 */
function helpersWithScript(file: string): readonly string[] {
  return relativeImports(file)
    .filter((dep) => !SHARED_BASE_RE.test(dep) && dep !== HELLO_FIXTURE && existsSync(dep))
    .filter((dep) => SHEBANG_RE.test(codeOf(dep)))
    .map((dep) => relative(SERVER_SRC, dep));
}

const helloScriptWriters = (file: string): readonly string[] =>
  importedNames(valueImports(file).get(HELLO_FIXTURE) ?? []).filter((n) => HELLO_SCRIPT_WRITERS.has(n));

const forbiddenIn = (file: string): readonly string[] => {
  const code = codeOf(abs(file));
  return FORBIDDEN.filter(({ pattern }) => pattern.test(code)).map(({ what }) => what);
};

describe("#935 清单与边界", () => {
  it("清单正好 22 个（A 2 + B 3 + C 17）且都在、不重复，不含禁区与受保护文件", () => {
    expect([FAKE_CORE_FIXTURES.length, RELAY_FIXTURES.length, INLINE_HC_FIXTURES.length]).toEqual([2, 3, 17]);
    expect(new Set(ALL_FIXTURES).size).toBe(22);
    expect(ALL_FIXTURES.filter((f) => !existsSync(abs(f)))).toEqual([]);
    expect(ALL_FIXTURES.filter((f) => NO_GO_RE.test(f))).toEqual([]);
    expect(existsSync(SHARED_SERVER)).toBe(true);
  });

  it.each(UNTOUCHED_SCRIPT_FILES)("AC4 例外文件 %s 不在清单内，自带的假脚本原样保留", (file) => {
    expect(ALL_FIXTURES).not.toContain(file);
    expect(existsSync(abs(file)), `${file} 不见了`).toBe(true);
    expect(SHEBANG_RE.test(codeOf(abs(file))), `${file} 是本单不动的例外，假脚本不该被改掉`).toBe(true);
  });

  it("AC1 共用 FakeHerdrCore 仍直接调用 startFakeHerdrServer，且不含假脚本", () => {
    expect(callsSharedServer(SHARED_CORE)).toBe(true);
    expect(SHEBANG_RE.test(codeOf(SHARED_CORE))).toBe(false);
  });

  it(`AC1 22 个夹具总行数净减少（迁移前 ${String(BASELINE_TOTAL_LINES)} 行）`, () => {
    const total = ALL_FIXTURES.reduce((sum, f) => sum + physicalLines(abs(f)), 0);
    expect(total, `22 个夹具合计 ${String(total)} 行，没有比迁移前少`).toBeLessThan(BASELINE_TOTAL_LINES);
  });
});

describe("#935 AC1：22 个夹具不再手写假 hc 与假内核协议", () => {
  it.each(ALL_FIXTURES)("%s 不含内联假脚本、createServer( 假内核或手写帧协议", (file) => {
    const hits = forbiddenIn(file);
    expect(hits, `${file} 仍手写假内核：${hits.join("；")}`).toEqual([]);
  });

  it.each(ALL_FIXTURES)("%s 直接引入的本地辅助里也没有挪过去的假脚本", (file) => {
    const helpers = helpersWithScript(abs(file));
    const writers = helloScriptWriters(abs(file));
    expect(helpers, `${file} 引入的辅助里仍有 #!/usr/bin/env node：${helpers.join("、")}`).toEqual([]);
    expect(writers, `${file} 改用了握手异常夹具的手写假 hc 生成器：${writers.join("、")}`).toEqual([]);
  });

  it.each(ALL_FIXTURES)("%s 经 fake-herdr-server.ts 的 startFakeHerdrServer 取假内核", (file) => {
    const shared = relative(SERVER_SRC, SHARED_SERVER);
    expect(reachesSharedServer(abs(file)), `${file} 没有直接或经一个辅助调用 ${shared}`).toBe(true);
  });
});

describe("#935 AC1：分组专项", () => {
  it.each(FAKE_CORE_FIXTURES)("A %s 的 Fake*Core 不再从 node:net 起服务，改由 startFakeHerdrServer 提供", (file) => {
    const code = codeOf(abs(file));
    expect(/\bfrom\s*["'](?:node:)?net["']/u.test(code) && /\bcreateServer\b/u.test(code), `${file} 仍从 node:net 拿 createServer`).toBe(false);
    expect(reachesSharedServer(abs(file)), `${file} 没有调用 startFakeHerdrServer`).toBe(true);
  });

  it.each(RELAY_FIXTURES)("B %s 的 relay / hcBin 取自 FakeHerdrCore 或共用底座", (file) => {
    expect(SHEBANG_RE.test(codeOf(abs(file))), `${file} 仍手写 hc-relay / hc-pipe`).toBe(false);
    expect(usesSharedRelay(abs(file)), `${file} 没有用 hcBin / writeRelay*() / relayIn() / writeFakeHcRelay / copyFakeHcRelay`).toBe(true);
  });

  it.each(INLINE_HC_FIXTURES)("C %s 不再内联假 hc，改由共用底座提供假内核", (file) => {
    expect(SHEBANG_RE.test(codeOf(abs(file))), `${file} 仍内联假 hc`).toBe(false);
    expect(reachesSharedServer(abs(file)), `${file} 没有直接或经一个辅助调用 startFakeHerdrServer`).toBe(true);
  });
});
