// 验收夹具：预写测试核对里「共享夹具兼容扩展」比较逻辑的样例与取用。
//
// 约定的接口（工人照此实现）：
//   文件 apps/server/src/service/pretests-fixture-compat.ts，纯函数，不依赖后台其他模块，导出
//     checkFixtureCompat(input: { path: string; before: string; after: string }): { ok: true } | { ok: false; reason: string }
//   - path 只用来认扩展名（.ts / .tsx 的语法不同），也可写进 reason；
//   - before 是预写提交里的全文，after 是待判提交里的全文；
//   - reason 用英文，写明是哪个符号、哪类改动；
//   - 只有「纯新增、向后兼容」放行，其余一律不放行，任何一边解析不了也不放行（不抛错）。
//
// SAMPLE 照仓库里真实夹具的写法拼成：带默认值的 overrides、条件展开、Partial 参数、解构参数、假核心子类、文件级清理钩子。
import { existsSync } from "node:fs";
import { z } from "zod";

export const SAMPLE_PATH = "apps/server/src/testing/fake-gh-test-fixture.ts";

export const SAMPLE = `// Shared fixture: scripted gh replies and board rows.
import { rmSync } from "node:fs";
import { afterEach, expect, vi } from "vitest";
import type { HerdrStatus, HerdrTerminal } from "../adapters/herdr-types.ts";
import { FakeCore } from "./fake-core-test-fixture.ts";

const MIN = 60_000;
export const NOW = Date.parse("2026-12-17T08:00:00.000Z");
export const PHONE = { width: 390, height: 844 } as const;
const roots: string[] = [];

/** One scripted gh reply. */
export interface FakeGhBehavior {
  readonly stdout?: string;
  readonly exitCode?: number;
  readonly mode: "ok" | "fail";
}

export type BootOptions = { readonly locale: string; readonly retries?: number };

export interface ApiReply {
  readonly status: number;
  readonly traceId?: string;
  readonly body: () => Promise<string>;
}

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function working(msg: string): HerdrStatus {
  return { state: "working", app: "claude-code", msg };
}

export function terminal(id: string, overrides: Partial<HerdrTerminal> = {}): HerdrTerminal {
  const status = working("Reading files");
  return { id, name: \`worker \${id}\`, status, status_ms: NOW - 3 * MIN, ...overrides };
}

export function ghReply(behavior: FakeGhBehavior, calls: string[] = []): Record<string, unknown> {
  calls.push(behavior.mode);
  const code = behavior.exitCode ?? 0;
  return {
    code,
    ...(behavior.stdout !== undefined ? { stdout: behavior.stdout } : {}),
  };
}

export async function expectRefused(res: ApiReply, label: string): Promise<void> {
  expect(res.status, label).toBe(409);
  await expect(res.body()).resolves.toContain("pretests_unchanged");
}

export function renderRow({ name, pinned = false }: { readonly name: string; readonly pinned?: boolean }): string {
  const mark = pinned ? "[pinned] " : "";
  return \`\${mark}\${name}
  end of row\`;
}

export function rowProps({ id, compact = false }: { readonly id: string; readonly compact?: boolean }): Record<string, unknown> {
  return { id, compact };
}

export class SceneCore extends FakeCore {
  readonly seen: string[] = [];
  open(id: string): void {
    this.seen.push(id);
  }
}

export const fakeClock = vi.fn(() => NOW);
`;

/** 一处改动：把样例里恰好出现一次的 from 换成 to。 */
export type Edit = readonly [from: string, to: string];

export function applyEdits(source: string, edits: readonly Edit[]): string {
  return edits.reduce((text, [from, to]) => {
    const parts = text.split(from);
    if (parts.length !== 2) throw new Error(`edit anchor must occur exactly once, found ${String(parts.length - 1)}: ${from}`);
    return parts.join(to);
  }, source);
}

export interface FixtureCompatInput {
  readonly path: string;
  readonly before: string;
  readonly after: string;
}

const ResultSchema = z.discriminatedUnion("ok", [
  z.object({ ok: z.literal(true) }),
  z.object({ ok: z.literal(false), reason: z.string().min(1) }),
]);
type FixtureCompatResult = z.infer<typeof ResultSchema>;

/** 按名字现取被测函数：实现还没写时报清楚缺什么，而不是让静态检查找不到模块。 */
export async function loadCheckFixtureCompat(): Promise<(input: FixtureCompatInput) => FixtureCompatResult> {
  const url = new URL("./pretests-fixture-compat.ts", import.meta.url);
  if (!existsSync(url)) throw new Error("not implemented yet: apps/server/src/service/pretests-fixture-compat.ts (checkFixtureCompat)");
  const mod: unknown = await import(url.href);
  const fn: unknown = typeof mod === "object" && mod !== null ? Reflect.get(mod, "checkFixtureCompat") : undefined;
  if (typeof fn !== "function") throw new Error("checkFixtureCompat is not exported from pretests-fixture-compat.ts");
  return (input) => ResultSchema.parse(Reflect.apply(fn, undefined, [input]));
}
