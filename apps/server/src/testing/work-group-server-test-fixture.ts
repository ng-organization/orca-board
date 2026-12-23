// 工作组测试共用夹具：在假 herdr-core 上起真后台（startServer），全部经 HTTP 接口调用。
//
// 每次起后台都用一个全新的隔离家目录（空 SQLite），编排配置写在它的 config/orchestration.toml（与 models.role 校验同一位置），
// 本机原话索引库也放在它下面，绝不碰本机真实缓存。
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseJson } from "@orca-board/contract";
import { loadOrchestrationConfig } from "@orca-board/host-runtime";
import { updateOwnerQuoteCache } from "@orca-board/leak-scan";
import { expect } from "vitest";
import { z } from "zod";
import type { SessionLocatorPort } from "../adapters/conversation-types.ts";
import { api, type ApiResult } from "../device-pairing-test-fixture.ts";
import { startServer, type RunningServer, type StartServerOptions } from "../index.ts";
import { FakeWorkGroupCore } from "./work-group-core-test-fixture.ts";

export const LEAD = "m1:t1";
export const SETTLE = { timeout: 3_000, interval: 20 } as const;
/** 给 agy 配上模型核对命令的那一段；要往 [ai_programs.agy] 里再加行，直接接在后面。 */
export const AGY_MODELS = '[ai_programs.agy]\nmodel_check_command = ["agy", "models", "--plain"]';

const EMPTY_SESSIONS: SessionLocatorPort = { locate: () => Promise.resolve({ kind: "empty" }) };
const cleanups: (() => void | Promise<void>)[] = [];
let homeCount = 0;

/** 放进 afterEach：按登记的反序收拾（停后台、删临时目录……）。 */
export async function runCleanups(): Promise<void> {
  while (cleanups.length > 0) await cleanups.pop()?.();
}

/** 登记一件收拾的事，由 runCleanups 反序执行。 */
export function onCleanup(cleanup: () => void | Promise<void>): void {
  cleanups.push(cleanup);
}

/** 一个用完就删的临时目录。 */
function tempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  onCleanup(() => { rmSync(dir, { recursive: true, force: true }); });
  return dir;
}

export interface Harness {
  readonly core: FakeWorkGroupCore;
  readonly root: string;
}

/** 一台新的假 herdr-core，主控机上已有负责人终端 m1:t1。 */
export async function createHarness(): Promise<Harness> {
  const root = tempDir("orca-wg-");
  const work = join(root, "work");
  mkdirSync(work);
  const core = new FakeWorkGroupCore(work);
  await core.addTerminal(LEAD);
  return { core, root };
}

export interface Booted {
  readonly server: RunningServer;
  /** 这次启动时 config/orchestration.toml 合并后的 LoadedOrchestrationConfig.version。 */
  readonly configVersion: string;
}

interface IsolatedHome {
  readonly home: string;
  readonly cacheHome: string;
  readonly overridePath: string;
}

/** 一个全新的隔离家目录；给了 `orchestrationToml` 就写成它的编排配置覆盖层。 */
export function createIsolatedHome(h: Harness, orchestrationToml?: string): IsolatedHome {
  homeCount += 1;
  const home = join(h.root, `home-${String(homeCount)}`);
  const overridePath = join(home, "config", "orchestration.toml");
  mkdirSync(join(home, "config"), { recursive: true });
  if (orchestrationToml !== undefined) writeFileSync(overridePath, orchestrationToml, "utf8");
  return { home, cacheHome: join(home, ".cache"), overridePath };
}

/** 起后台要用的 herdr 端口：假核心自己的，或在外面包了一层的。 */
type HerdrPorts = Pick<FakeWorkGroupCore, "client" | "dispatch">;
type ServerExtras = Omit<StartServerOptions, "configOptions" | "herdrClient" | "herdrDispatch">;

/** 在隔离家目录里起后台，登记好收拾；`env` 是额外的环境变量。 */
export async function startIsolatedServer(
  home: string, ports: HerdrPorts, env: Readonly<Record<string, string>> = {}, extra: ServerExtras = {},
): Promise<RunningServer> {
  const server = await startServer({
    sessionLocator: EMPTY_SESSIONS, boardDistDir: "", ...extra,
    configOptions: { env: { ORCA_HOME: home, ORCA_PORT: "0", ...env }, homeDir: home },
    herdrClient: ports.client, herdrDispatch: ports.dispatch,
  });
  onCleanup(() => server.stop());
  return server;
}

/**
 * 每次都用一个全新的数据目录（空 SQLite）起后台，状态只能从 herdr-core 重建。
 * `ports` 默认用 `h.core` 自己的端口；派角色的测试传入包了一层 terminal.run / file.write 的端口。
 * `extra` 是额外的 startServer 注入项（如假 GitHub 与项目解析）。
 */
export async function boot(
  h: Harness, orchestrationToml?: string, ports: HerdrPorts = h.core, extra: ServerExtras = {},
): Promise<Booted> {
  const { home, cacheHome, overridePath } = createIsolatedHome(h, orchestrationToml);
  updateOwnerQuoteCache({ cacheDir: join(cacheHome, "orca-board", "owner-quote"), roots: [] });
  const server = await startIsolatedServer(home, ports, {}, extra);
  const loaded = await loadOrchestrationConfig({ localOverridePath: overridePath });
  return { server, configVersion: loaded.version };
}

/** 一条 [[account_bindings]]（machineId 一律是 herdr-core 设备 id）。 */
export function binding(machineId: string, alias: string, adapter: string, accountRef?: string): string {
  return [
    "[[account_bindings]]", `machine_id = "${machineId}"`, `account_alias = "${alias}"`, `adapter = "${adapter}"`,
    ...(accountRef !== undefined ? [`account_ref = "${accountRef}"`] : []),
  ].join("\n");
}

export function call(server: RunningServer, method: "GET" | "POST", path: string, body?: unknown): Promise<ApiResult> {
  return api(server, method, path, { token: server.ownerToken, ...(body !== undefined ? { body } : {}) });
}

export function okJson(result: ApiResult, label: string): unknown {
  expect(result.status, `${label} answered HTTP ${String(result.status)}: ${result.text.slice(0, 400)}`).toBe(200);
  return parseJson(result.text, z.unknown());
}
