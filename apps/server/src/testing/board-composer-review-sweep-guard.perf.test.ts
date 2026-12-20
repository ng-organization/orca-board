import { readdirSync, readFileSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { afterEach, beforeEach, expect, it, vi, type RunnerTask, type RunnerTestCase } from "vitest";

// #945 验收测试：守卫 [AC-3] 扫描时每个源文件最多读盘一次；不靠把扫描挪出测试体、放宽超时、开重试或放松守卫规则过关。
// 做法：给 node:fs 读文件接口记账并按当前测试分桶，再在本文件里原样加载并运行守卫文件的全部用例。
interface ReadRecord { readonly phase: string; readonly path: string; }
const reads = vi.hoisted((): { phase: string; readonly log: ReadRecord[]; readonly note: (target: unknown) => void } => {
  const log: ReadRecord[] = [];
  const state = { phase: "", log, note: (target: unknown): void => { log.push({ phase: state.phase, path: typeof target === "string" ? target : String(target) }); } };
  return state;
});

vi.mock("node:fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs")>();
  const recordedReadFileSync = (...args: Parameters<typeof actual.readFileSync>): ReturnType<typeof actual.readFileSync> => { reads.note(args[0]); return actual.readFileSync(...args); };
  const recordedReadFile = async (...args: Parameters<typeof actual.promises.readFile>): ReturnType<typeof actual.promises.readFile> => { reads.note(args[0]); return actual.promises.readFile(...args); };
  const promises = { ...actual.promises, readFile: recordedReadFile };
  return { ...actual, readFileSync: recordedReadFileSync, promises, default: { ...actual, readFileSync: recordedReadFileSync, promises } };
});
vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs/promises")>();
  const recordedReadFile = async (...args: Parameters<typeof actual.readFile>): ReturnType<typeof actual.readFile> => { reads.note(args[0]); return actual.readFile(...args); };
  return { ...actual, readFile: recordedReadFile, default: { ...actual, readFile: recordedReadFile } };
});

beforeEach(({ task }) => { reads.phase = task.name; });
afterEach(() => { reads.phase = ""; });

const SERVER_SRC_DIR = resolve(import.meta.dirname, "..");
const GUARD_PATH = join(import.meta.dirname, "board-composer-review-sweep-guard.test.ts");
const AC3_TITLE = "[AC-3] apps/server/src 下全部 e2e 测试及辅助文件不得在单条测试里对 ≥30 个宽度逐次执行 setViewportSize + 点击/按键开关交互";
const SELF_CHECK_TITLE = "[AC-2][AC-3] 守卫自检：挡住高密度逐宽交互与超时/重试覆盖，同时放行开窗后批量测宽、缩减断点、分测试拆分等合理改法";
const OWN_PREFIX = "[#945]";

await import("./board-composer-review-sweep-guard.test.ts");

const readsIn = (phase: string): readonly string[] => reads.log.filter((r) => r.phase === phase).map((r) => r.path);
const testsIn = (t: RunnerTask): readonly RunnerTestCase[] => (t.type === "test" ? [t] : t.tasks.flatMap(testsIn));
const retryCount = (t: RunnerTestCase): number => (typeof t.retry === "number" ? t.retry : (t.retry?.count ?? 0));

it("[#945] [AC-3] 扫描期间每个源文件最多读盘一次，共享夹具不再按 e2e 文件逐个重复读取与分词", () => {
  const ac3 = readsIn(AC3_TITLE);
  const counts = new Map<string, number>();
  for (const p of ac3) counts.set(p, (counts.get(p) ?? 0) + 1);
  const repeated = [...counts].filter(([, n]) => n > 1).sort(([, a], [, b]) => b - a).map(([p, n]) => `${relative(SERVER_SRC_DIR, p)} ×${String(n)}`);
  expect(repeated.length, `[AC-3] 读盘 ${String(ac3.length)} 次、涉及 ${String(counts.size)} 个文件，其中 ${String(repeated.length)} 个被重复读取（前 10 个）：\n${repeated.slice(0, 10).join("\n")}\n`).toBe(0);
});

it("[#945] 守卫文件在加载与钩子阶段不读源码，扫描没有挪出测试体去绕开 3_000ms 单测超时", () => {
  expect(readsIn("").map((p) => relative(SERVER_SRC_DIR, p))).toEqual([]);
});

it("[#945] 读盘记账看得到守卫的读取：apps/server/src 下每个 e2e 测试都被守卫读到过", () => {
  const seen = new Set(reads.log.filter((r) => !r.phase.startsWith(OWN_PREFIX)).map((r) => resolve(r.path)));
  const e2e = readdirSync(SERVER_SRC_DIR, { recursive: true, encoding: "utf8" }).filter((p) => p.endsWith(".e2e.test.ts")).map((p) => join(SERVER_SRC_DIR, p));
  expect(e2e.length).toBeGreaterThan(0);
  expect(e2e.filter((p) => !seen.has(p)).map((p) => relative(SERVER_SRC_DIR, p))).toEqual([]);
});

it("[#945] [AC-3] 与守卫自检原样在跑：标题未改、未跳过或标 fails、沿用 3_000ms 默认超时、0 重试且本次通过", ({ task }) => {
  const all = testsIn(task.file);
  const summarize = (title: string): unknown => {
    const hits = all.filter((t) => t.name === title);
    return { title, count: hits.length, ...(hits[0] === undefined ? {} : { mode: hits[0].mode, fails: hits[0].fails === true, timeout: hits[0].timeout, retry: retryCount(hits[0]), repeats: hits[0].repeats ?? 0, state: hits[0].result?.state }) };
  };
  expect([AC3_TITLE, SELF_CHECK_TITLE].map(summarize)).toEqual([AC3_TITLE, SELF_CHECK_TITLE].map((title) => ({ title, count: 1, mode: "run", fails: false, timeout: 3_000, retry: 0, repeats: 0, state: "pass" })));
});

it("[#945] 守卫阈值仍是单条测试 ≥30 宽即拦", () => {
  const guardSrc = readFileSync(GUARD_PATH, "utf8");
  const localSrcs = [...guardSrc.matchAll(/\bfrom\s+["'](\.{1,2}\/[^"']+\.ts)["']/gu)].map((m) => readFileSync(resolve(dirname(GUARD_PATH), m[1] ?? ""), "utf8"));
  expect([guardSrc, ...localSrcs].join("\n")).toMatch(/\bMAX_HEAVY_WIDTHS\b\]?\s*=\s*[^;]*?\b30\b/u);
});
