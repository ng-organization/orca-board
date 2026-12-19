import { existsSync, readFileSync } from "node:fs";
import { dirname, relative, resolve } from "node:path";
import { describe, expect, it } from "vitest";

// #939 预写验收测试（母单 #888，7b/8 收官单）：剩余 22 个测试文件里的内联假 hc（#!/usr/bin/env node 脚本、
// 手写 hc-relay）与静态假 hc（writeStaticFakeHcConnectBin）一律切到共用 startFakeHerdrServer / writeFakeHcRelay。
// 纯静态读源码，不起子进程：先去掉注释（保留字符串字面量），再按正则判断。

const SRC = resolve(import.meta.dirname, "..");
const SHARED_SERVER = "testing/fake-herdr-server.ts";
const SHARED_PROTOCOL = "testing/fake-herdr-protocol.ts";
const SHARED_BASE_PREFIX = "testing/fake-herdr-";

type Baseline = readonly (readonly [file: string, lines: number])[];

/** 前 19 个纯假 hc 文件（A 组 3 个、B 组 11 个、C 组前 5 个），带迁移前（e64c27a5）的物理行数。 */
const PURE_FAKE_HC: Baseline = [
  ["adapters/herdr-client.exec-bytes.integration.test.ts", 70],
  ["adapters/herdr-client.integration.test.ts", 275],
  ["adapters/herdr-client.stop-scope.integration.test.ts", 251],
  ["board-composer-stop-queued.u7.e2e.test.ts", 323],
  ["board-conversation-question-card.narrow-head.e2e.test.ts", 173],
  ["board-dense-rows.e2e.test.ts", 204],
  ["board-queued-bubble.e2e.test.ts", 302],
  ["board-queued-messages-mobile.e2e.test.ts", 276],
  ["board-shell.review-fixes.e2e.test.ts", 260],
  ["board-sidebar-ci-tab.narrow-width.e2e.test.ts", 205],
  ["board-sidebar-issues-tab.narrow-width.e2e.test.ts", 196],
  ["board-status-words.e2e.test.ts", 302],
  ["board-terminal-viewport-resize.e2e.test.ts", 324],
  ["board-tree-narrow-width.e2e.test.ts", 302],
  ["graceful-restart.integration.test.ts", 220],
  ["segment3-review.integration.test.ts", 318],
  ["segment3.integration.test.ts", 261],
  ["server.integration.test.ts", 212],
  ["server.stop-inflight.integration.test.ts", 262],
];
const TAILSCALE_HOST = "tailscale-host.e2e.test.ts";
const SEG5_FIXTURE = "board-seg5-test-fixture.ts";
const RELEASE_LAYOUT = "server.health-build-id.release-layout.e2e.test.ts";
const TARGETS: Baseline = [...PURE_FAKE_HC, [TAILSCALE_HOST, 297], [SEG5_FIXTURE, 173], [RELEASE_LAYOUT, 189]];
const TARGET_FILES = TARGETS.map(([file]) => file);
/** 不得再含任何内联 node 脚本的 20 个文件：19 个纯假 hc 文件 + board-seg5-test-fixture.ts。 */
const SCRIPT_FREE_FILES = [...PURE_FAKE_HC.map(([file]) => file), SEG5_FIXTURE];

/** 迁移前目标文件已在用的测试辅助及其中 node 脚本个数：只许减不许增，防把假 hc 挪进去。 */
const KNOWN_HELPERS: ReadonlyMap<string, number> = new Map([
  ["adapters/herdr-hello-test-fixture.ts", 1],
  ["board-browser-test-fixture.ts", 0],
  ["board-composer-slash-picker-test-fixture.ts", 1],
  ["board-composer-test-fixture.ts", 1],
  ["board-conversation-u5-test-fixture.ts", 1],
  ["board-live-terminal-tap-test-fixture.ts", 0],
  ["board-live-terminal-test-fixture.ts", 1],
  ["board-shell-test-fixture.ts", 1],
  ["terminal-screen-stream-core-test-fixture.ts", 0],
  ["testing/host-process-inspection-test-fixture.ts", 0],
]);

/** 明确保留的例外：文件在，且原有的内联假脚本 / 握手异常夹具还在。 */
const KEPT_EXCEPTIONS: readonly (readonly [file: string, mustKeep: RegExp])[] = [
  ["board.e2e.test.ts", /#!\/usr\/bin\/env node/u],
  ["adapters/herdr-hello-test-fixture.ts", /\bexport function writeStaticFakeHcConnectBin\b/u],
  ["adapters/herdr-hello-test-fixture.test.ts", /\bbuildStaticFakeHcConnectSource\b/u],
  ["segment5.integration.test.ts", /canary-hc/u],
  ["segment5.e2e.test.ts", /#!\/usr\/bin\/env node/u],
];

/** node 脚本开头：#!/usr/bin/env node，以及 #!/usr/bin/env -S node、#!${process.execPath} 这类变体。 */
const NODE_SCRIPT_RE = /#![^\n"'`\\]*?(?:\bnode\b|execPath)/gu;
const STATIC_HC_RE = /\b(?:writeStaticFakeHcConnectBin|buildStaticFakeHcConnectSource)\b/u;
const HELPER_NAME_RE = /(?:^|[/.-])test-(?:fixture|helpers?|utils)\.tsx?$|\.(?:integration|e2e)-helper\.tsx?$|\.test\.tsx?$|^testing\//u;
const LITERAL_OR_COMMENT_RE = /("(?:\\.|[^"\\\n])*"|'(?:\\.|[^'\\\n])*'|`(?:\\[\s\S]|[^`\\])*`)|\/\*[\s\S]*?\*\/|\/\/[^\n]*/gu;
const RELATIVE_SPEC_RE = /\b(?:from|import)\s*\(?\s*["'](\.{1,2}\/[^"']+)["']/gu;
const NAMED_IMPORT_RE = /\bimport\s*\{([^}]*)\}\s*from\s*["'](\.{1,2}\/[^"']+)["']/gu;
const HC_TEMPLATE_MARKERS: readonly (readonly [what: string, pattern: RegExp])[] = [
  ["fakeHcScript 模板", /\bfakeHcScript\b/u],
  ['JSON-RPC 应答表 "terminal.list"', /["']terminal\.list["']/u],
  ['手写 JSON-RPC 回包 jsonrpc: "2.0"', /\bjsonrpc\s*:\s*["']2\.0["']/u],
  ["只认 hc connect 的子命令判断", /argv\[2\]\s*!==\s*["']connect["']/u],
];

/** 只认共用底座的真实导出：startFakeHerdrServer 从 fake-herdr-server.ts 来，writeFakeHcRelay 两处都认。 */
const SHARED_API: readonly (readonly [name: string, modules: readonly string[]])[] = [
  ["startFakeHerdrServer", [SHARED_SERVER]],
  ["writeFakeHcRelay", [SHARED_PROTOCOL, SHARED_SERVER]],
];

const sourceOf = (file: string): string => readFileSync(resolve(SRC, file), "utf8");

const codeOf = (file: string): string =>
  sourceOf(file).replace(LITERAL_OR_COMMENT_RE, (whole: string, literal: string | undefined) => literal ?? whole.replace(/[^\n]/gu, ""));

const nodeScriptCount = (code: string): number => [...code.matchAll(NODE_SCRIPT_RE)].length;

function physicalLines(file: string): number {
  const text = sourceOf(file);
  return text.split("\n").length - (text.endsWith("\n") ? 1 : 0);
}

const resolveFrom = (file: string, spec: string): string => relative(SRC, resolve(dirname(resolve(SRC, file)), spec));

const relativeDeps = (file: string): readonly string[] =>
  [...codeOf(file).matchAll(RELATIVE_SPEC_RE)].map((m) => resolveFrom(file, m[1] ?? ""));

/** file 里以值（非 type）方式从 modules 之一导入的 name，在本文件里的本地名（含 as 别名）。 */
function localBindings(file: string, code: string, name: string, modules: readonly string[]): readonly string[] {
  const locals: string[] = [];
  for (const m of code.matchAll(NAMED_IMPORT_RE)) {
    if (!modules.includes(resolveFrom(file, m[2] ?? ""))) continue;
    for (const spec of (m[1] ?? "").split(",")) {
      const [imported, local = imported] = spec.trim().split(/\s+as\s+/u);
      if (imported === name && local !== undefined) locals.push(local);
    }
  }
  return locals;
}

const isCalled = (code: string, local: string): boolean =>
  new RegExp(String.raw`(?<![\w$.])${local.replace(/\$/gu, "\\$")}\s*\(`, "u").test(code);

function usesSharedApi(file: string): boolean {
  const code = codeOf(file);
  return SHARED_API.some(([name, modules]) => localBindings(file, code, name, modules).some((local) => isCalled(code, local)));
}

const isSharedBase = (dep: string): boolean => dep.startsWith(SHARED_BASE_PREFIX);
const isReadableHelper = (dep: string): boolean => HELPER_NAME_RE.test(dep) && !isSharedBase(dep) && existsSync(resolve(SRC, dep));

/** 直接调用共用底座，或经一层本地辅助（如 FakeHerdrCore 所在夹具，该辅助自己直接调用底座）接入。 */
const reachesSharedApi = (file: string): boolean =>
  usesSharedApi(file) || relativeDeps(file).some((dep) => isReadableHelper(dep) && usesSharedApi(dep));

const isFreshHelper = (dep: string): boolean =>
  isReadableHelper(dep) && !KNOWN_HELPERS.has(dep) && !TARGET_FILES.includes(dep);

/** 目标文件的一个依赖是否藏了假 hc：已知辅助的 node 脚本不许增加，新接入的依赖不许有 node 脚本或静态假 hc。 */
function depProblem(dep: string): string | null {
  if (isSharedBase(dep) || TARGET_FILES.includes(dep) || !existsSync(resolve(SRC, dep))) return null;
  const code = codeOf(dep);
  const scripts = nodeScriptCount(code);
  const known = KNOWN_HELPERS.get(dep);
  if (known !== undefined) return scripts > known ? `node 脚本 ${String(scripts)} 个，迁移前只有 ${String(known)} 个` : null;
  if (scripts > 0) return `新接入的依赖里有 ${String(scripts)} 份内联 node 脚本`;
  return STATIC_HC_RE.test(code) ? "新接入的依赖调用静态假 hc" : null;
}

interface HelperScan {
  readonly fresh: readonly string[];
  readonly problems: readonly string[];
}

/** 从 22 个目标文件出发，沿相对导入找新接入的本地辅助（递归进新辅助，不进已知辅助与共用底座）。 */
function scanHelpers(): HelperScan {
  const fresh = new Set<string>();
  const problems = new Set<string>();
  const queue = [...TARGET_FILES];
  for (let file = queue.pop(); file !== undefined; file = queue.pop()) {
    for (const dep of relativeDeps(file)) {
      const problem = depProblem(dep);
      if (problem !== null) problems.add(`${file} → ${dep}：${problem}`);
      if (isFreshHelper(dep) && !fresh.has(dep)) {
        fresh.add(dep);
        queue.push(dep);
      }
    }
  }
  return { fresh: [...fresh].sort(), problems: [...problems] };
}

const hcTemplatesIn = (code: string): readonly string[] =>
  HC_TEMPLATE_MARKERS.filter(([, pattern]) => pattern.test(code)).map(([what]) => what);

describe("#939 清单与边界", () => {
  it("目标清单正好 22 个不重复的文件且都在，其中纯假 hc 文件 19 个", () => {
    expect(new Set(TARGET_FILES).size).toBe(22);
    expect(PURE_FAKE_HC).toHaveLength(19);
    expect(TARGET_FILES.filter((file) => !existsSync(resolve(SRC, file)))).toEqual([]);
  });

  it("清单不含受保护验收测试、编排禁区、接口合一禁区与被 flake 守卫保护的 board-seg5.e2e.test.ts", () => {
    const banned = /\.acceptance\.|work-groups|^api\/|^index\.ts$|^board-seg5\.e2e\.test\.ts$/u;
    expect(TARGET_FILES.filter((file) => banned.test(file))).toEqual([]);
  });

  it("共用底座在：fake-herdr-server.ts 导出 startFakeHerdrServer，fake-herdr-protocol.ts 导出 writeFakeHcRelay", () => {
    expect(codeOf(SHARED_SERVER)).toMatch(/\bexport async function startFakeHerdrServer\s*\(/u);
    expect(codeOf(SHARED_PROTOCOL)).toMatch(/\bexport function writeFakeHcRelay\s*\(/u);
  });
});

describe("AC1-1 前 19 个纯假 hc 文件与 board-seg5-test-fixture.ts 不再有内联 node 脚本", () => {
  it.each(SCRIPT_FREE_FILES)("%s 不含 #!/usr/bin/env node 脚本", (file) => {
    const scripts = nodeScriptCount(codeOf(file));
    expect(scripts, `${file} 仍有 ${String(scripts)} 份内联 node 脚本（假 hc / hc-relay）`).toBe(0);
  });
});

describe("AC1-2 tailscale-host.e2e.test.ts 只保留 1 份假 tailscale 脚本", () => {
  it("node 脚本恰好 1 份，且是 fakeTailscaleScript 假 tailscale（BackendState 应答）", () => {
    const code = codeOf(TAILSCALE_HOST);
    expect(nodeScriptCount(code), `${TAILSCALE_HOST} 的 node 脚本份数`).toBe(1);
    expect(code).toMatch(/\bfakeTailscaleScript\s*\(/u);
    expect(code).toMatch(/BackendState/u);
  });

  it("不再有内联 fakeHcScript / JSON-RPC 应答表等假 hc 模板", () => {
    expect(hcTemplatesIn(codeOf(TAILSCALE_HOST)), `${TAILSCALE_HOST} 仍有假 hc 模板`).toEqual([]);
  });
});

describe("AC1-3 静态假 hc writeStaticFakeHcConnectBin 不再被目标文件使用", () => {
  it.each(TARGET_FILES)("%s 不导入、不调用 writeStaticFakeHcConnectBin / buildStaticFakeHcConnectSource", (file) => {
    expect(STATIC_HC_RE.exec(codeOf(file))?.[0], `${file} 仍在用静态假 hc`).toBeUndefined();
  });

  it("server.health-build-id.release-layout.e2e.test.ts 原样保留 1 份假 tailscale 脚本", () => {
    const code = codeOf(RELEASE_LAYOUT);
    expect(nodeScriptCount(code), `${RELEASE_LAYOUT} 的 node 脚本份数`).toBe(1);
    expect(code).toMatch(/\bwriteFakeTailscale\s*\(/u);
    expect(code).toMatch(/\bORCA_TAILSCALE_BIN\s*:\s*writeFakeTailscale\s*\(/u);
  });
});

describe("AC1-4 全部 22 个目标文件接入共用 FakeHerdrServer", () => {
  it.each(TARGET_FILES)("%s 直接或经一层本地辅助调用 startFakeHerdrServer / writeFakeHcRelay", (file) => {
    expect(reachesSharedApi(file), `${file} 没有接入 ${SHARED_SERVER} / ${SHARED_PROTOCOL}`).toBe(true);
  });
});

describe("AC1-5 行数净减少，且不把假 hc 藏进本地辅助", () => {
  it("目标文件的依赖里没有新藏的内联 node 脚本或静态假 hc", () => {
    expect(scanHelpers().problems).toEqual([]);
  });

  it("22 个目标文件连同新接入的本地辅助，总物理行数比迁移前净减少", () => {
    const { fresh } = scanHelpers();
    const before = TARGETS.reduce((sum, [, lines]) => sum + lines, 0);
    const after = [...TARGET_FILES, ...fresh].reduce((sum, file) => sum + physicalLines(file), 0);
    const helpers = fresh.length > 0 ? fresh.join("、") : "无";
    expect(after, `迁移前 ${String(before)} 行，现在 ${String(after)} 行（新接入辅助：${helpers}）`).toBeLessThan(before);
  });
});

describe("AC1-6 明确保留的例外不被误删", () => {
  it.each(KEPT_EXCEPTIONS)("%s 仍在且保留原有夹具", (file, mustKeep) => {
    expect(existsSync(resolve(SRC, file)), `${file} 被删了`).toBe(true);
    expect(codeOf(file), `${file} 的保留内容被删了`).toMatch(mustKeep);
  });
});
