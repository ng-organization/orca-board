import { existsSync, readFileSync } from "node:fs";
import { dirname, relative, resolve } from "node:path";
import { describe, expect, it } from "vitest";

// #923 验收测试（母单 #888）：6 个独立 Fake*Core 假内核夹具必须复用共用底座 fake-herdr-server.ts，
// 不再各自建裸 TCP 服务器、手写 9 字节帧编解码或内联假 hc 中继脚本。纯静态读文件，不起子进程。

const SERVER_SRC = resolve(import.meta.dirname, "..");
const SHARED_SERVER = resolve(SERVER_SRC, "testing/fake-herdr-server.ts");
const ORCHESTRATION_NO_GO = "testing/work-groups-805-core-test-fixture.ts";

const MIGRATED_FIXTURES = [
  "board-seen-label-test-fixture.ts",
  "board-u12-core-test-fixture.ts",
  "terminal-screen-stream-core-test-fixture.ts",
  "testing/board-rename-core-test-fixture.ts",
  "testing/board-u10-project-cards-test-fixture.ts",
  "testing/project-other-group-core-test-fixture.ts",
] as const;

const FORBIDDEN: readonly { readonly what: string; readonly pattern: RegExp }[] = [
  { what: "自建裸 TCP 假内核 createServer(", pattern: /\bcreateServer\s*\(/u },
  { what: "内联假 hc 中继脚本 #!/usr/bin/env node", pattern: /#!\/usr\/bin\/env node/u },
  { what: "直接引入 HerdrFramedParser / encodeHerdrFrame", pattern: /\b(?:HerdrFramedParser|encodeHerdrFrame)\b/u },
  { what: "手写 9 字节帧头（类型位 4 / 长度位 5）", pattern: /\b(?:read|write)UInt(?:8|32LE)\([^()]*\b[45]\s*\)/u },
];

const abs = (fixture: string): string => resolve(SERVER_SRC, fixture);

/** 去掉块注释和整行注释，只看代码。 */
const codeOf = (file: string): string =>
  readFileSync(file, "utf8").replace(/\/\*[\s\S]*?\*\//gu, "").replace(/^\s*\/\/.*$/gmu, "");

function relativeImports(file: string): readonly string[] {
  const specifiers = [...codeOf(file).matchAll(/\b(?:from|import)\s*\(?\s*["'](\.{1,2}\/[^"']+)["']/gu)];
  return specifiers.map((m) => resolve(dirname(file), m[1] ?? ""));
}

const callsSharedServer = (file: string): boolean =>
  relativeImports(file).includes(SHARED_SERVER) && /\bstartFakeHerdrServer\s*\(/u.test(codeOf(file));

/** 直接复用底座，或经一个拆分辅助（该辅助自己直接调用 startFakeHerdrServer）复用。 */
function reachesSharedServer(file: string): boolean {
  if (callsSharedServer(file)) return true;
  return relativeImports(file).some((dep) => dep !== SHARED_SERVER && existsSync(dep) && callsSharedServer(dep));
}

describe("#923 AC1：6 个 Fake*Core 夹具切到共用 FakeHerdrServer", () => {
  it("迁移清单正好 6 个且都在，不含编排禁区 work-groups-805", () => {
    expect(MIGRATED_FIXTURES).toHaveLength(6);
    expect(MIGRATED_FIXTURES).not.toContain(ORCHESTRATION_NO_GO);
    expect(MIGRATED_FIXTURES.filter((f) => f.includes("work-group"))).toEqual([]);
    expect(existsSync(abs(ORCHESTRATION_NO_GO))).toBe(true);
    expect(existsSync(SHARED_SERVER)).toBe(true);
    expect(MIGRATED_FIXTURES.filter((f) => !existsSync(abs(f)))).toEqual([]);
  });

  it.each(MIGRATED_FIXTURES)("%s 复用 fake-herdr-server.ts 的 startFakeHerdrServer", (fixture) => {
    const shared = relative(SERVER_SRC, SHARED_SERVER);
    expect(reachesSharedServer(abs(fixture)), `${fixture} 没有直接或经拆分辅助调用 ${shared}`).toBe(true);
  });

  it.each(MIGRATED_FIXTURES)("%s 不再自建 TCP 假内核、帧编解码或假 hc 中继", (fixture) => {
    const code = codeOf(abs(fixture));
    expect(FORBIDDEN.filter(({ pattern }) => pattern.test(code)).map(({ what }) => what)).toEqual([]);
  });
});
