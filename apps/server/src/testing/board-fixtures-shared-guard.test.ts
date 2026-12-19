import { existsSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { expect, it } from "vitest";

// #921 验收测试（AC1）：工单列出的 23 个看板夹具不再自建打包、不再自起浏览器，
// 一律改用 board-browser-test-fixture.ts 的预打包产物解析（resolvePrebuiltBoardDist）
// 与 Worker 级共享浏览器（withBoardBrowserContext / getSharedBoardBrowser），且不关共享浏览器。
// 纯静态读文件检查：先去掉注释（保留字符串），再按正则判断。
const SERVER_SRC_DIR = resolve(import.meta.dirname, "..");
const SHARED_FIXTURE_RE = /(?:^|\/)board-browser-test-fixture(?:\.ts|\.js)?$/u;

interface FixtureSpec {
  readonly file: string;
  /** 迁移前自建看板产物（viteBuild），迁移后必须改用 resolvePrebuiltBoardDist。 */
  readonly dist: boolean;
  /** 迁移前自起浏览器（chromium.launch），迁移后必须改用共享浏览器接口。 */
  readonly browser: boolean;
}

const both = (file: string): FixtureSpec => ({ file, dist: true, browser: true });

const FIXTURES: readonly FixtureSpec[] = [
  both("board-composer-slash-picker-test-fixture.ts"),
  both("board-composer-test-fixture.ts"),
  both("board-conversation-questions-test-fixture.ts"),
  both("board-conversation-style-test-fixture.ts"),
  both("board-conversation-u5-test-fixture.ts"),
  both("board-conversation-u6-test-fixture.ts"),
  both("board-live-terminal-test-fixture.ts"),
  { file: "board-observed-question-keys-page-test-fixture.ts", dist: false, browser: true },
  { file: "board-observed-question-keys-test-fixture.ts", dist: true, browser: false },
  both("board-pairing-page-test-fixture.ts"),
  both("board-project-rows-test-fixture.ts"),
  both("board-pwa-shell-test-fixture.ts"),
  both("board-quota-test-fixture.ts"),
  both("board-row-styles-test-fixture.ts"),
  both("board-shell-test-fixture.ts"),
  both("board-status-dots-test-fixture.ts"),
  both("board-swipe-open-drawer-test-fixture.ts"),
  both("board-terminal-input-test-fixture.ts"),
  both("board-terminal-tree-test-fixture.ts"),
  both("board-tree-look-test-fixture.ts"),
  both("board-u12-test-fixture.ts"),
  { file: "conversation-slash-command-test-fixture.ts", dist: true, browser: false },
  both("testing/project-other-group-board-test-fixture.ts"),
];

const CODE_OR_COMMENT_RE = /("(?:\\[\s\S]|[^"\\\n])*"|'(?:\\[\s\S]|[^'\\\n])*'|`(?:\\[\s\S]|[^`\\])*`)|\/\/[^\n]*|\/\*[\s\S]*?\*\//gu;
const IMPORT_RE = /import\s+(?:type\s+)?\{([^}]*)\}\s*from\s*["']([^"']+)["']/gu;
const VITE_IMPORT_RE = /\bfrom\s*["']vite["']|\bimport\s*\(\s*["']vite["']\s*\)|\brequire\s*\(\s*["']vite["']\s*\)/u;
const BUILD_CALL_RE = /(?<![\w$])(?:viteBuild|build)\s*\(/u;
const LAUNCH_RE = /\bchromium\s*\.\s*launch\w*\s*\(/u;
const NAMED_BROWSER_CLOSE_RE = /(?<![\w$])\w*browser\s*\??\.\s*close\s*\(/iu;
const CLOSE_TAIL = String.raw`\s*\??\.\s*close\s*\(`;

const stripComments = (src: string): string =>
  src.replace(CODE_OR_COMMENT_RE, (whole: string, str: string | undefined) => str ?? whole.replace(/[^\n]/gu, " "));

const escapeRe = (text: string): string => text.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");

/** 从 board-browser-test-fixture.ts 以值（非 type-only）导入的名字 → 本地名。 */
function sharedImports(code: string): ReadonlyMap<string, string> {
  const names = new Map<string, string>();
  for (const m of code.matchAll(IMPORT_RE)) {
    if (!SHARED_FIXTURE_RE.test(m[2] ?? "") || m[0].startsWith("import type")) continue;
    for (const raw of (m[1] ?? "").split(",")) {
      const spec = raw.trim();
      if (spec.length === 0 || spec.startsWith("type ")) continue;
      const [imported = "", local = imported] = spec.split(/\s+as\s+/u).map((s) => s.trim());
      names.set(imported, local);
    }
  }
  return names;
}

const callsShared = (code: string, imports: ReadonlyMap<string, string>, name: string): boolean => {
  const local = imports.get(name);
  return local !== undefined && new RegExp(`(?<![\\w$.])${escapeRe(local)}\\s*(?:<[^>]*>)?\\s*\\(`, "u").test(code);
};

/** 关浏览器实例的写法：名字以 browser 结尾的变量、共享浏览器（含别名）的返回值、context.browser()。 */
function sharedBrowserCloses(code: string, imports: ReadonlyMap<string, string>): readonly string[] {
  const getter = escapeRe(imports.get("getSharedBoardBrowser") ?? "getSharedBoardBrowser");
  const holders = [...code.matchAll(new RegExp(String.raw`(\w+)\s*=\s*(?:await\s+)?${getter}\s*\(`, "gu"))]
    .map((m) => escapeRe(m[1] ?? ""));
  const patterns = [
    NAMED_BROWSER_CLOSE_RE,
    new RegExp(String.raw`(?:${getter}\s*\(\s*\)\s*\)|\.browser\s*\(\s*\))${CLOSE_TAIL}`, "u"),
    ...holders.map((name) => new RegExp(String.raw`(?<![\w$.])${name}${CLOSE_TAIL}`, "u")),
  ];
  return patterns.flatMap((re) => re.exec(code)?.[0] ?? []);
}

function readFixture(file: string): string {
  const path = join(SERVER_SRC_DIR, file);
  expect(existsSync(path), `工单 #921 清单里的夹具不存在：${file}`).toBe(true);
  return stripComments(readFileSync(path, "utf8"));
}

it("清单正好 23 个夹具且不重复，AST 夹具不在清单内", () => {
  const files = FIXTURES.map((f) => f.file);
  expect(new Set(files).size).toBe(23);
  expect(files).not.toContain("testing/board-mobile-quote-ready-ast-test-fixture.ts");
});

it.each(FIXTURES)("AC1-1 $file 不再从 vite 导入、不再调用 build/viteBuild 打包", ({ file }) => {
  const code = readFixture(file);
  expect(VITE_IMPORT_RE.exec(code)?.[0], `${file} 仍导入 vite`).toBeUndefined();
  expect(BUILD_CALL_RE.exec(code)?.[0], `${file} 仍调用打包函数`).toBeUndefined();
});

it.each(FIXTURES)("AC1-2 $file 不再直接调用 chromium.launch(", ({ file }) => {
  expect(LAUNCH_RE.exec(readFixture(file))?.[0], `${file} 仍自起浏览器`).toBeUndefined();
});

it.each(FIXTURES.filter((f) => f.dist))("AC1-3a $file 改用 resolvePrebuiltBoardDist 取看板产物", ({ file }) => {
  const code = readFixture(file);
  const imports = sharedImports(code);
  expect(imports.has("resolvePrebuiltBoardDist"), `${file} 未从 board-browser-test-fixture.ts 导入 resolvePrebuiltBoardDist`).toBe(true);
  expect(callsShared(code, imports, "resolvePrebuiltBoardDist"), `${file} 未调用 resolvePrebuiltBoardDist`).toBe(true);
});

it.each(FIXTURES.filter((f) => f.browser))("AC1-3b $file 改用共享浏览器接口", ({ file }) => {
  const code = readFixture(file);
  const imports = sharedImports(code);
  const used = ["withBoardBrowserContext", "getSharedBoardBrowser"].filter((name) => callsShared(code, imports, name));
  expect(used, `${file} 未从 board-browser-test-fixture.ts 导入并调用 withBoardBrowserContext / getSharedBoardBrowser`).not.toEqual([]);
});

it.each(FIXTURES)("AC1-3c $file 不对共享浏览器实例调 close()", ({ file }) => {
  const code = readFixture(file);
  expect(sharedBrowserCloses(code, sharedImports(code)), `${file} 关闭了浏览器实例（共享 Browser 绝不能 close）`).toEqual([]);
});
