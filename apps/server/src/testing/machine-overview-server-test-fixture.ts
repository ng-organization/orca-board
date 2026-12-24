// `GET /machine-overview` 的接口夹具：真起后台（startServer，临时 ORCA_HOME、端口 0），
// hc 用共享的假 herdr-core，外面换上测试给的电脑清单和探测结果；Tailscale、GitHub 都是假的，碰不到真机。
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { inspect } from "node:util";
import { MachineLoadSnapshotSchema, parseJson } from "@orca-board/contract";
import { ORCHESTRATION_OVERRIDE_FILE_NAME } from "@orca-board/host-runtime";
import { z } from "zod";
import { fakeHcExecResult } from "../adapters/herdr-exec-test-fixture.ts";
import type { HerdrClientPort, HerdrExecResult, HerdrMachineView, RemoteExecParams } from "../adapters/herdr-types.ts";
import { createNoopLogger, type ServerLogger } from "../adapters/logger.ts";
import { api, type ApiResult } from "../device-pairing-test-fixture.ts";
import { startServer, type RunningServer } from "../index.ts";
import { IDLE_HOST, runLoadProbe, type FakeLoadHost } from "./machine-load-probe-test-fixture.ts";
import { FakeWorkGroupCore } from "./work-groups-805-core-test-fixture.ts";

/** 不给字段就是空闲电脑；`hang` 一直不回，`timed_out` 是 hc 报超时，`exit` 非零退出，`reject` 调用本身出错。 */
type ProbeBehaviour = Partial<FakeLoadHost> | "hang" | "timed_out" | "exit" | "reject";

interface FakeMachine {
  /** hc 里的登记名，也是看板别处的显示名。只用占位名。 */
  readonly name: string;
  readonly probe?: ProbeBehaviour;
  readonly offline?: boolean;
}

const EntrySchema = z.strictObject({
  machineCode: z.string(),
  machineLabel: z.string().nullable(),
  isLocal: z.boolean(),
  load: MachineLoadSnapshotSchema,
  verdict: z.strictObject({ state: z.enum(["busy", "idle", "unknown"]), reasons: z.array(z.string()) }),
});
const ResponseSchema = z.strictObject({ machines: z.array(EntrySchema) });
type OverviewEntry = z.infer<typeof EntrySchema>;

interface OverviewRig {
  readonly server: RunningServer;
  /** 跑过负载探测的电脑登记名，按调用先后。 */
  readonly probed: string[];
  /** 后台记下的每一条日志（事件名加字段，没经过任何清洗）。 */
  readonly logLines: string[];
  /** 之后 hc 把电脑清单倒过来给。 */
  reverseListing(): void;
  /** 改本机编排覆写里的 `[limits]`，不重启后台。 */
  writeLimits(...lines: readonly string[]): void;
  get(token?: string): Promise<ApiResult>;
  /** 交办人调一次接口，按小单的接口样子解析（多字段、少字段都报错）。 */
  overview(): Promise<readonly OverviewEntry[]>;
}

const cleanups: (() => void | Promise<void>)[] = [];

export async function stopOverviews(): Promise<void> {
  while (cleanups.length > 0) await cleanups.pop()?.();
}

/** 按显示名取远端那一条；没有就报错。 */
export function entryOf(entries: readonly OverviewEntry[], name: string): OverviewEntry {
  const found = entries.find((entry) => entry.machineLabel === name);
  if (found === undefined) throw new Error(`overview has no ${name}; got ${entries.map((e) => e.machineLabel ?? e.machineCode).join(", ")}`);
  return found;
}

function probeResult(machine: FakeMachine, argv: readonly string[]): Promise<HerdrExecResult> {
  const probe = machine.probe ?? {};
  if (probe === "hang") return new Promise(() => undefined);
  if (probe === "timed_out") return Promise.resolve(fakeHcExecResult({ code: null, timedOut: true }));
  if (probe === "exit") return Promise.resolve(fakeHcExecResult({ code: 255, stderr: `${machine.name}: /home/someone/.ssh: denied\n` }));
  if (probe === "reject") return Promise.reject(new Error(`ssh: connect to ${machine.name}.invalid refused for someone@example.test`));
  return runLoadProbe(argv, { ...IDLE_HOST, ...probe });
}

function machineView(machine: FakeMachine): HerdrMachineView {
  return {
    name: machine.name, target: `someone@${machine.name}.invalid`, id: `${machine.name}-core-id`, host: `${machine.name}.invalid`,
    session: null, version: "0.1.23", state: machine.offline === true ? "unreachable" : "connected",
  };
}

function recordingLogger(lines: string[]): ServerLogger {
  const record = (event: string, fields?: unknown): void => { lines.push(`${event} ${inspect(fields, { depth: 8 })}`); };
  return { ...createNoopLogger(), operation: record, debug: record, info: record, warn: record, error: record };
}

export async function bootOverview(machines: readonly FakeMachine[]): Promise<OverviewRig> {
  const root = mkdtempSync(join(tmpdir(), "orca-machine-overview-"));
  cleanups.push(() => { rmSync(root, { recursive: true, force: true }); });
  const home = join(root, "home");
  const tailscale = join(root, "fake-tailscale");
  writeFileSync(tailscale, `#!/bin/sh\nprintf '%s\\n' '{"BackendState":"Stopped"}'\n`, "utf8");
  chmodSync(tailscale, 0o755);
  mkdirSync(join(home, "config"), { recursive: true });

  const probed: string[] = [];
  const logLines: string[] = [];
  let listing = machines.map(machineView);
  const core = new FakeWorkGroupCore(root);
  const execOnMachine = (params: RemoteExecParams): Promise<HerdrExecResult> => {
    const machine = machines.find((m) => m.name === params.machineName);
    if (machine === undefined || !params.argv.some((arg) => arg.includes("loadavg"))) return Promise.resolve(fakeHcExecResult());
    probed.push(machine.name);
    return probeResult(machine, params.argv);
  };
  const client: HerdrClientPort = {
    ...core.client,
    start: (handlers) => core.client.start({ ...handlers, onSnapshot: (snapshot) => handlers.onSnapshot({ ...snapshot, machines: listing }) }),
    listTerminals: async (all) => ({ ...(await core.client.listTerminals(all)), machines: listing }),
    listMachines: () => Promise.resolve(listing),
    execOnMachine,
  };
  const server = await startServer({
    configOptions: { env: { ORCA_HOME: home, ORCA_PORT: "0", ORCA_TAILSCALE_BIN: tailscale }, homeDir: home },
    boardDistDir: "", logger: recordingLogger(logLines), herdrClient: client, herdrDispatch: core.dispatch,
    sessionLocator: { locate: () => Promise.resolve({ kind: "empty" }) },
    projectResolver: { resolveProject: () => Promise.reject(new Error("no terminals here")), lookupRemoteRepo: () => Promise.resolve(null), clearCache: () => undefined },
    createGithubCliAdapter: () => ({
      readJson: () => Promise.resolve({ ok: false, reason: "failed" } as const),
      readApi: () => Promise.resolve({ ok: false, reason: "failed" } as const),
      dispose: () => undefined,
    }),
  });
  cleanups.push(async () => { await server.stop(); core.detach(); });

  const get = (token?: string): Promise<ApiResult> => api(server, "GET", "/machine-overview", token === undefined ? {} : { token });
  return {
    server, probed, logLines, get,
    reverseListing: () => { listing = [...listing].reverse(); },
    writeLimits: (...lines) => { writeFileSync(join(home, "config", ORCHESTRATION_OVERRIDE_FILE_NAME), ["[limits]", ...lines, ""].join("\n"), "utf8"); },
    overview: async () => {
      const result = await get(server.ownerToken);
      if (result.status !== 200) throw new Error(`GET /machine-overview expected 200, got ${String(result.status)}: ${result.text.slice(0, 400)}`);
      return parseJson(result.text, ResponseSchema).machines;
    },
  };
}
