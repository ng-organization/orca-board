// #575 验收预写的夹具（#428-1 后台：设备配对）。
// 真起后台（startServer，临时 ORCA_HOME、端口 0、进程内假 herdr-core），用 HTTP 调
// `pairing.create`（POST /api/pairing）、`pairing.exchange`（POST /api/pairing/exchange）。
// 时间一律用可控时钟（startServer 的 `now`）：180 秒有效期、每秒 1 次的限速都按这个钟算，测试拨钟，不真等。
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  CONTRACT_VERSION,
  CONTRACT_VERSION_HEADER,
  CreatePairingOutputSchema,
  ExchangePairingOutputSchema,
  LOCAL_MACHINE_CODE,
  ProjectIdSchema,
  parseJson,
  type CreatePairingOutput,
  type ExchangePairingOutput,
} from "@orca-board/contract";
import { z } from "zod";
import { fakeHcExecResult } from "./adapters/herdr-exec-test-fixture.ts";
import type { HerdrClientPort } from "./adapters/herdr-types.ts";
import { API_PREFIX, startServer, type RunningServer } from "./index.ts";

const START_MS = Date.parse("2026-12-14T09:00:00.000Z");
export const PAIRING_TTL_MS = 180_000;
/** 两次换码之间拨过去的时间：比限速的 1 秒多一点。 */
export const EXCHANGE_GAP_MS = 1_100;
export const CROCKFORD_8 = /^[0-9A-HJKMNP-TV-Z]{8}$/u;
export const INVALID_CODE = { status: 401, code: "INVALID_ONE_TIME_CODE" } as const;

const ErrorBodySchema = z.looseObject({ code: z.string().optional() });

export interface TestClock {
  readonly now: () => Date;
  readonly advance: (ms: number) => void;
  /** 从起始时刻往后 `ms` 毫秒的 ISO 时间。 */
  readonly offsetIso: (ms: number) => string;
}

export function createClock(): TestClock {
  let current = START_MS;
  return {
    now: () => new Date(current),
    advance: (ms) => {
      current += ms;
    },
    offsetIso: (ms) => new Date(START_MS + ms).toISOString(),
  };
}

const cleanups: Array<() => void | Promise<void>> = [];

/** 放进测试文件的 afterEach：停后台、删临时目录。 */
export async function runPairingCleanups(): Promise<void> {
  while (cleanups.length > 0) await cleanups.pop()?.();
}

export function createStubHerdrClient(): HerdrClientPort {
  return {
    start: async (handlers) => {
      await handlers.onSnapshot({ source: "initial", seq: 1, terminals: [], machines: [] });
    },
    listTerminals: () => Promise.resolve({ terminals: [], hidden_finished: 0, machines: [] }),
    listMachines: () => Promise.resolve([]),
    execOnMachine: () => Promise.resolve(fakeHcExecResult()),
    isConnected: () => true,
    close: () => Promise.resolve(),
  };
}

export async function bootServer(clock: TestClock): Promise<RunningServer> {
  const dir = mkdtempSync(join(tmpdir(), "orca-pairing-575-"));
  cleanups.push(() => {
    rmSync(dir, { recursive: true, force: true });
  });
  const server = await startServer({
    configOptions: { env: { ORCA_HOME: dir, ORCA_PORT: "0" }, homeDir: dir },
    herdrClient: createStubHerdrClient(),
    boardDistDir: "",
    now: clock.now,
  });
  cleanups.push(() => server.stop());
  return server;
}

export interface ApiResult {
  readonly status: number;
  readonly text: string;
}

export async function api(
  server: RunningServer,
  method: "GET" | "POST",
  path: string,
  options: { readonly token?: string; readonly body?: unknown } = {},
): Promise<ApiResult> {
  const headers: Record<string, string> = { [CONTRACT_VERSION_HEADER]: CONTRACT_VERSION };
  if (options.token !== undefined) headers["authorization"] = `Bearer ${options.token}`;
  if (options.body !== undefined) headers["content-type"] = "application/json";
  const res = await fetch(`${server.baseUrl}${API_PREFIX}${path}`, {
    method,
    headers,
    ...(options.body !== undefined ? { body: JSON.stringify(options.body) } : {}),
  });
  return { status: res.status, text: await res.text() };
}

/** 失败返回的状态码和错误码，拿来跟 `{ status, code }` 比。 */
export function statusAndCode(result: ApiResult): { readonly status: number; readonly code: string } {
  return { status: result.status, code: parseJson(result.text, ErrorBodySchema).code ?? `<no code> ${result.text}` };
}

function requireOk(result: ApiResult, what: string): string {
  if (result.status !== 200) throw new Error(`${what} expected 200, got ${String(result.status)}: ${result.text}`);
  return result.text;
}

export function createPairing(server: RunningServer, token: string | undefined): Promise<ApiResult> {
  return api(server, "POST", "/pairing", { ...(token !== undefined ? { token } : {}), body: {} });
}

export async function createPairingOk(server: RunningServer, token: string = server.ownerToken): Promise<CreatePairingOutput> {
  return parseJson(requireOk(await createPairing(server, token), "pairing.create"), CreatePairingOutputSchema);
}

export type ExchangeBody =
  | { readonly kind: "one_time_code"; readonly code: string }
  | { readonly kind: "short_code"; readonly shortCode: string };

export function byCode(code: string): ExchangeBody {
  return { kind: "one_time_code", code };
}

export function byShortCode(shortCode: string): ExchangeBody {
  return { kind: "short_code", shortCode };
}

/** 不带凭证调 `pairing.exchange`；不拨钟（连着调就是「一秒内多次」）。 */
export function exchangeNow(server: RunningServer, body: ExchangeBody): Promise<ApiResult> {
  return api(server, "POST", "/pairing/exchange", { body });
}

/** 先把钟拨过限速窗口，再换码，免得被每秒 1 次的限速挡住。 */
export function exchangeAfterGap(server: RunningServer, clock: TestClock, body: ExchangeBody): Promise<ApiResult> {
  clock.advance(EXCHANGE_GAP_MS);
  return exchangeNow(server, body);
}

export async function exchangeOk(server: RunningServer, clock: TestClock, body: ExchangeBody): Promise<ExchangePairingOutput> {
  return parseJson(requireOk(await exchangeAfterGap(server, clock, body), "pairing.exchange"), ExchangePairingOutputSchema);
}

/** 格式对、但不是当前这次配对的短码。 */
export function otherShortCode(shortCode: string): string {
  const last = shortCode.slice(-1);
  return `${shortCode.slice(0, -1)}${last === "Z" ? "Y" : "Z"}`;
}

/** 格式对、但从没发过的一次性码。 */
export function otherOneTimeCode(seed: number): string {
  return `wrongguess${String(seed).padStart(6, "0")}xxxxxxxxxxxxxxxx`;
}

export function issueRoleToken(server: RunningServer): string {
  return server.authService.issueCredential({
    kind: "role", role: "liaison", machineCode: LOCAL_MACHINE_CODE,
    projectId: ProjectIdSchema.parse("local:m1:0123456789abcdef"), workGroupId: null, issueNumber: null,
  }).token;
}

export function issueHookToken(server: RunningServer): string {
  return server.authService.issueCredential(
    { kind: "standalone_agent", machineCode: LOCAL_MACHINE_CODE, agentId: "m1:t1" }, 300,
    { origin: "restricted_hook", boundAgentId: "m1:t1" },
  ).token;
}

/** 库文件连同 WAL 等旁文件的全部字节。 */
export function readDatabaseBytes(server: RunningServer): Buffer {
  const files = ["", "-wal", "-journal", "-shm"].map((suffix) => `${server.config.paths.dbFile}${suffix}`);
  return Buffer.concat(files.filter((file) => existsSync(file)).map((file) => readFileSync(file)));
}
