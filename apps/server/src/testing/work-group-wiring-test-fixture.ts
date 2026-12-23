// 工作组测试共用夹具：在 WiringCore 端口上起真后台（startServer），全部经 HTTP 调用；派角色的请求见 work-group-spawn-test-fixture.ts。
//
// 本机原话索引库放在 resolveDefaultOwnerQuoteCacheDir 的默认位置 $XDG_CACHE_HOME/orca-board/owner-quote/owner-quote.sqlite。
// XDG_CACHE_HOME 定为 <隔离家目录>/.cache，同时写进 configOptions.env 与 process.env（HOME 也指向隔离家目录）：
// 不管后台从哪份环境变量或 homeDir 解析，都落到这份库，绝不碰本机真实缓存。quoteIndex: false 时不建库（模拟本机原话索引缺失）。
import { expect, vi } from "vitest";
import type { ApiResult } from "../device-pairing-test-fixture.ts";
import type { RunningServer } from "../index.ts";
import { allSlotRefs } from "./work-group-api-test-fixture.ts";
import { writeQuoteIndex } from "./work-group-quote-index-test-fixture.ts";
import {
  createHarness, createIsolatedHome, onCleanup, startIsolatedServer, type Harness,
} from "./work-group-server-test-fixture.ts";
import { WiringCore } from "./work-group-wiring-core-test-fixture.ts";

export interface WiringHarness extends Harness {
  readonly wiring: WiringCore;
}

export async function createWiringHarness(): Promise<WiringHarness> {
  const h = await createHarness();
  return { ...h, wiring: new WiringCore(h.core) };
}

export interface WiringBoot {
  readonly toml: string;
  readonly quoteIndex?: boolean;
}

export async function bootWiring(h: WiringHarness, opts: WiringBoot): Promise<RunningServer> {
  const { home, cacheHome } = createIsolatedHome(h, `${opts.toml}\n`);
  if (opts.quoteIndex !== false) writeQuoteIndex(cacheHome);
  vi.stubEnv("HOME", home);
  vi.stubEnv("XDG_CACHE_HOME", cacheHome);
  onCleanup(() => { vi.unstubAllEnvs(); });
  return startIsolatedServer(home, h.wiring, { XDG_CACHE_HOME: cacheHome });
}

/** 拒派：不是 2xx，也不是 401 未登录 / 404 接口不存在，且响应里说明了原因。 */
export function expectRejected(res: ApiResult, label: string, ...reasons: readonly RegExp[]): void {
  const rejected = res.status >= 400 && res.status !== 401 && res.status !== 404;
  expect(rejected, `${label}: expected a refusal (not 2xx/401/404), got HTTP ${String(res.status)}: ${res.text.slice(0, 400)}`).toBe(true);
  for (const reason of reasons) expect(res.text, `${label}: the refusal must explain why`).toMatch(reason);
}

export interface Leftovers {
  readonly sideEffects: readonly string[];
  readonly slots: readonly string[];
}

/** 拒派后不该留下的东西：起角色前的副作用（角色终端、投放、投放目录 / worktree）与 orca-slots 里的持有者 / 排队者。 */
export async function leftovers(h: WiringHarness, server: RunningServer): Promise<Leftovers> {
  return { sideEffects: h.wiring.sideEffects(), slots: await allSlotRefs(server) };
}

export const NOTHING_LEFT: Leftovers = { sideEffects: [], slots: [] };
