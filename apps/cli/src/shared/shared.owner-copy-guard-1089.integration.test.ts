// #1089 验收预写：serve-command.owner-copy-guard.e2e.test.ts 的偶发超时要从根上修，不靠放宽时限、不靠自动重跑，守卫一条不减。
// - 时限：单个子进程 9 秒、后台启动 12 秒、e2e 用例 20 秒都不调大，e2e 文件里不另写比 20 秒长的时限；
// - 重跑：e2e 文件不写 retry，全仓 vitest 配置的 retry 仍是 0；
// - 守卫：7 条用例按原标题都在、没被跳过；判「被拒」的标准没改松，5 条拒绝用例仍整份比对；
//   两道安全探测（先确认守门生效再碰交办人那份）照跑；起得来的两条仍查健康检查、安全带记录和标记。
// 只读源码文本、取一份导出的常量比对，不起进程（引用了起子进程的 e2e 辅助模块，按仓库规矩放在 integration）。
import { readFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { describe, expect, it } from "vitest";
import { z } from "zod";
import { REFUSED_BEFORE_ACTING } from "../shared/owner-copy-guard.e2e-helper.ts";

const HERE = dirname(fileURLToPath(import.meta.url));
const E2E_FILE = join(HERE, "..", "system-service", "serve-command.owner-copy-guard.e2e.test.ts");
const SANDBOX_HELPER = join(HERE, "..", "shared", "owner-copy-sandbox.e2e-helper.ts");
const GUARD_HELPER = join(HERE, "..", "shared", "owner-copy-guard.e2e-helper.ts");
const VITEST_CONFIG = join(HERE, "..", "..", "..", "..", "vitest.config.ts");

/** Limits on main before #1089: a fix may keep or tighten them, never raise them. */
const MAX_RUN_TIMEOUT_MS = 9_000;
const MAX_START_TIMEOUT_MS = 12_000;
const MAX_E2E_TEST_TIMEOUT_MS = 20_000;

interface RefusalCase {
  readonly title: string;
  /** The test also proves this run's lock and database were never opened. */
  readonly checksNothingOpened: boolean;
}

const REFUSAL_CASES: readonly RefusalCase[] = [
  { title: "#205 1a HOME 为空（退回系统账号家目录）：被拒，诊断日志只写到标准错误，没写进交办人的日志目录", checksNothingOpened: false },
  { title: "#205 1a ORCA_LOG_DIR 指进交办人的日志目录：被拒，诊断日志没写进那个目录，本次的锁和库都没开", checksNothingOpened: true },
  { title: "#205 1b `orca serve --port 47821`：被拒，后台没起来", checksNothingOpened: true },
  { title: "#205 1b ORCA_PORT=47821：后台被拒", checksNothingOpened: true },
  { title: "#205 1b 配置文件 [server] port = 47821：后台被拒", checksNothingOpened: true },
];
const HEALTH_TITLE = "#205 2 后台照常起来并应答健康检查";
const MARKER_TITLE = "#205 2 `orca serve` 起的后台进程环境里有标记";
const ALL_TITLES = [...REFUSAL_CASES.map((c) => c.title), HEALTH_TITLE, MARKER_TITLE];

function toMs(raw: string): number {
  return Number(raw.replaceAll("_", ""));
}

/** The numeric value of `const <name> = <n>;` in `source`; throws if the constant is gone. */
function constMs(source: string, name: string): number {
  const match = new RegExp(String.raw`\bconst ${name}\s*=\s*([\d_]+)\s*;`, "u").exec(source);
  if (match?.[1] === undefined) throw new Error(`const ${name} = <number>; not found`);
  return toMs(match[1]);
}

const VitestGuardConfigSchema = z.object({
  test: z.object({
    retry: z.number(),
    hookTimeout: z.number().optional(),
    projects: z.array(z.object({
      test: z.object({
        name: z.string(),
        testTimeout: z.number(),
        hookTimeout: z.number().optional(),
        retry: z.number().optional(),
      }),
    })),
  }),
});

async function loadVitestGuardConfig(): Promise<z.infer<typeof VitestGuardConfigSchema>> {
  const loaded: unknown = await import(pathToFileURL(VITEST_CONFIG).href);
  return VitestGuardConfigSchema.parse(Reflect.get(loaded ?? {}, "default"));
}

/** Every timeout written out in a test file: `testTimeout: n` / `timeout: n` / `hookTimeout: n`, or a trailing `}, n)` argument. */
function explicitTimeouts(source: string): number[] {
  const keyed = [...source.matchAll(/timeout\s*:\s*([\d_]+)/giu)];
  const trailing = [...source.matchAll(/\}\s*,\s*([\d_]+)\s*\)/gu)];
  return [...keyed, ...trailing].map((m) => toMs(m[1] ?? ""));
}

/** Source of the `it(<title>, ...)` call, up to its closing `  });` line; empty if no such test. */
function itBody(source: string, title: string): string {
  const start = source.indexOf(`it(${JSON.stringify(title)}`);
  if (start < 0) return "";
  const end = source.indexOf("\n  });", start);
  return end < 0 ? source.slice(start) : source.slice(start, end);
}

function read(path: string): Promise<string> {
  return readFile(path, "utf8");
}

describe("#1089 修偶发超时不放宽时限、不开自动重跑", () => {
  it("#1089 单个子进程 9 秒、后台启动 12 秒、e2e 用例 20 秒都没调大，e2e 文件里没另写更长的时限", async () => {
    const [sandboxHelper, guardHelper, config, e2e] = await Promise.all([read(SANDBOX_HELPER), read(GUARD_HELPER), loadVitestGuardConfig(), read(E2E_FILE)]);
    expect(constMs(sandboxHelper, "RUN_TIMEOUT_MS")).toBeLessThanOrEqual(MAX_RUN_TIMEOUT_MS);
    expect(constMs(guardHelper, "START_TIMEOUT_MS")).toBeLessThanOrEqual(MAX_START_TIMEOUT_MS);
    const e2eProject = config.test.projects.find((project) => project.test.name === "e2e");
    if (e2eProject === undefined) throw new Error("e2e project not found in vitest.config.ts");
    expect(e2eProject.test.testTimeout).toBeLessThanOrEqual(MAX_E2E_TEST_TIMEOUT_MS);
    const hookTimeouts = [
      config.test.hookTimeout,
      ...config.test.projects.map((project) => project.test.hookTimeout),
    ].filter((ms) => ms !== undefined);
    expect(hookTimeouts.filter((ms) => ms > MAX_E2E_TEST_TIMEOUT_MS)).toEqual([]);
    expect(explicitTimeouts(e2e).filter((ms) => ms > MAX_E2E_TEST_TIMEOUT_MS)).toEqual([]);
  });

  it("#1089 e2e 文件不写 retry，全仓 vitest 配置的 retry 仍全是 0", async () => {
    const [config, e2e] = await Promise.all([loadVitestGuardConfig(), read(E2E_FILE)]);
    expect(e2e).not.toMatch(/\bretry\b/iu);
    const retries = [
      config.test.retry,
      ...config.test.projects.map((project) => project.test.retry).filter((n) => n !== undefined),
    ];
    expect(retries.length).toBeGreaterThan(0);
    expect(retries.filter((n) => n !== 0)).toEqual([]);
  });
});

describe("#1089 serve-command.owner-copy-guard.e2e.test.ts 的守卫一条不减", () => {
  it("#1089 7 条用例按原标题都在，没有被跳过、改成允许失败或只跑一部分", async () => {
    const e2e = await read(E2E_FILE);
    expect(ALL_TITLES.filter((title) => !e2e.includes(`it(${JSON.stringify(title)}`))).toEqual([]);
    expect(e2e).not.toMatch(/\b(?:it|test|describe)\.(?:skip|todo|only|fails|skipIf|runIf)\b/u);
    expect(e2e).not.toMatch(/\bskip\s*\(/u);
  });

  it("#1089 判「被拒」的标准没改松，5 条拒绝用例仍整份比对，两道安全探测照跑", async () => {
    const e2e = await read(E2E_FILE);
    expect(REFUSED_BEFORE_ACTING).toEqual({
      timedOut: false,
      exitedNonZero: true,
      namesWhatCollided: true,
      pointsToVerifyReal: true,
      saysHowToFix: true,
      seatbeltLoaded: true,
      ownerCopyAccesses: [],
      serviceManagerCalls: [],
    });
    const notComparedWhole = REFUSAL_CASES.filter((c) => {
      const body = itBody(e2e, c.title);
      return !body.includes("refusalVerdict(") || !body.includes(").toEqual(REFUSED_BEFORE_ACTING)");
    });
    expect(notComparedWhole.map((c) => c.title)).toEqual([]);
    const lostNothingOpened = REFUSAL_CASES.filter((c) => c.checksNothingOpened && !itBody(e2e, c.title).includes("expectNothingOpenedIn("));
    expect(lostNothingOpened.map((c) => c.title)).toEqual([]);
    expect(e2e).toMatch(/\brequireBackendGuard\(\)/u);
    expect(e2e).toMatch(/\brequireCliGuard\(\)/u);
  });

  it("#1089 起得来的两条仍查健康检查、安全带没记下越界，以及 orca serve 起的后台环境里有标记", async () => {
    const e2e = await read(E2E_FILE);
    const health = itBody(e2e, HEALTH_TITLE);
    expect(["startBackend(", "/health", "toBe(200)", ".violations).toEqual([])"].filter((s) => !health.includes(s))).toEqual([]);
    expect(itBody(e2e, MARKER_TITLE)).toContain('.marker).toBe("1")');
  });
});
