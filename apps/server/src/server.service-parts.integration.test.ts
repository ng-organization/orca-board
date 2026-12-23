// 验收测试：后台服务写在自己的小文件（`<名字>.part.ts`）里，后台启动时自己找到、建好、启动，停下时关掉。
// 标准 1～5 各有对应的测试；标准 6 在 packages/host-runtime 的 load-part-modules.test.ts；
// 标准 7（一份小文件都没有时行为不变）由后台现有的 startServer 测试守，这里不另写。
//
// 小文件写在临时目录，用 startServer 的 servicePartsDir 指过去，不往仓库里写。每份小文件只是一层壳：
// 它的 create / start / close 转给本文件登记的 PartPlan，这样测试能记下先后、让某一步失败。
// 还没有的选项和返回项（servicePartsDir、serviceParts）经运行时传入和读取，功能未写时也能过类型检查与 lint。
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, beforeEach, expect, it } from "vitest";
import { createStubHerdrClient } from "./device-pairing-test-fixture.ts";
import { startServer, type RunningServer } from "./index.ts";
import { pickFreePort } from "./testing/project-other-group-board-test-fixture.ts";

const SERVICE_PARTS_MODULE_URL = pathToFileURL(join(import.meta.dirname, "service/service-parts.ts")).href;
const PLANS_KEY = "__orcaServicePartPlans";

interface PartPlan {
  readonly onCreate?: (deps: unknown) => void;
  readonly onStart?: () => void | Promise<void>;
  readonly onClose?: () => void | Promise<void>;
}

const cleanups: Array<() => void | Promise<void>> = [];
/** 按发生先后记下的事：`<小文件>:create`、`<小文件>:start`、`<小文件>:started`、`herdr:close` 等。 */
let events: string[] = [];

/** 让出几轮事件循环：后台要是没等这一步做完就往下走，先后就会乱，测试能看出来。 */
async function yieldTurns(): Promise<void> {
  for (let i = 0; i < 3; i += 1) await new Promise<void>((done) => { setImmediate(done); });
}

function buildService(file: string, plan: PartPlan, deps: unknown): unknown {
  events.push(`${file}:create`);
  plan.onCreate?.(deps);
  return {
    service: { file },
    start: async () => {
      events.push(`${file}:start`);
      await yieldTurns();
      await plan.onStart?.();
      events.push(`${file}:started`);
    },
    // 不写成 async：onClose 直接抛错时，这里也是直接抛，不是返回失败的 Promise。
    close: () => {
      events.push(`${file}:close`);
      return Promise.all([plan.onClose?.(), yieldTurns()]).then(() => { events.push(`${file}:closed`); });
    },
  };
}

function writePartsDir(rootDir: string, sources: Readonly<Record<string, string>>): string {
  const dir = join(rootDir, "parts");
  mkdirSync(dir, { recursive: true });
  for (const [file, source] of Object.entries(sources)) {
    mkdirSync(dirname(join(dir, file)), { recursive: true });
    writeFileSync(join(dir, file), source, "utf8");
  }
  return dir;
}

/** 一份照约定写的小文件；`plan` 决定它每一步做什么。 */
function partSource(file: string, name: string, plan: PartPlan = {}): string {
  const plans: unknown = Reflect.get(globalThis, PLANS_KEY);
  if (!(plans instanceof Map)) throw new Error("beforeEach 没有建好登记表");
  plans.set(file, (deps: unknown) => buildService(file, plan, deps));
  return [
    `import { defineServicePart } from ${JSON.stringify(SERVICE_PARTS_MODULE_URL)};`,
    `export const part = defineServicePart({`,
    `  name: ${JSON.stringify(name)},`,
    `  create: (deps) => globalThis[${JSON.stringify(PLANS_KEY)}].get(${JSON.stringify(file)})(deps),`,
    `});`,
    ``,
  ].join("\n");
}

function makeRootDir(): string {
  const rootDir = mkdtempSync(join(tmpdir(), "orca-service-parts-"));
  cleanups.push(() => { rmSync(rootDir, { recursive: true, force: true }); });
  return rootDir;
}

/**
 * 假的 tailscale：记下每次收到的参数，回「没在运行」。后台经 ORCA_TAILSCALE_BIN 拿到它；写明了路径，
 * 后台就不会再去 PATH 或 macOS 的 App 里找，碰不到这台机器上真的 Tailscale。
 */
function writeFakeTailscale(rootDir: string): { readonly bin: string; readonly calls: () => string } {
  const bin = join(rootDir, "fake-tailscale");
  const callsFile = join(rootDir, "fake-tailscale-calls.log");
  writeFileSync(bin, `#!/bin/sh\nprintf '%s\\n' "$*" >> '${callsFile}'\nprintf '%s\\n' '{"BackendState":"Stopped"}'\n`, "utf8");
  chmodSync(bin, 0o755);
  return { bin, calls: () => (existsSync(callsFile) ? readFileSync(callsFile, "utf8") : "") };
}

async function bootServer(rootDir: string, servicePartsDir: string, port = 0): Promise<RunningServer> {
  const stub = createStubHerdrClient();
  const tailscale = writeFakeTailscale(rootDir);
  const env = { ORCA_HOME: join(rootDir, "home"), ORCA_PORT: String(port), ORCA_TAILSCALE_BIN: tailscale.bin };
  const options = {
    configOptions: { env, homeDir: rootDir },
    boardDistDir: "",
    servicePartsDir,
    herdrClient: {
      ...stub,
      start: async (handlers: Parameters<typeof stub.start>[0]) => {
        await stub.start(handlers);
        events.push("herdr:started");
      },
      close: () => {
        events.push("herdr:close");
        return stub.close();
      },
    },
    createGithubCliAdapter: () => ({
      readJson: () => Promise.resolve({ ok: false, reason: "failed" } as const),
      readApi: () => Promise.resolve({ ok: false, reason: "failed" } as const),
      dispose: () => { events.push("github:dispose"); },
    }),
  };
  const server = await startServer(options);
  cleanups.push(() => server.stop());
  await expect.poll(tailscale.calls, { message: "后台找的是假的 tailscale，不是这台机器上真的" }).toContain("status --json");
  return server;
}

/** 启动该失败；万一起来了由 afterEach 停掉。返回报错里写的话。 */
async function bootFailure(rootDir: string, servicePartsDir: string, port = 0): Promise<string> {
  const outcome = await bootServer(rootDir, servicePartsDir, port).then(
    () => "后台照样启动了，没有报错",
    (err: unknown) => (err instanceof Error ? err.message : String(err)),
  );
  return outcome;
}

/** `home` 下全部日志的原文。 */
function readLogs(rootDir: string): string {
  const home = join(rootDir, "home");
  if (!existsSync(home)) return "";
  return readdirSync(home, { recursive: true, encoding: "utf8" })
    .filter((file) => file.endsWith(".jsonl"))
    .map((file) => readFileSync(join(home, file), "utf8"))
    .join("");
}

function eventsOf(...steps: readonly string[]): string[] {
  return events.filter((event) => steps.some((step) => event.endsWith(`:${step}`)));
}

function servicePartOf(server: RunningServer, name: string): unknown {
  const parts: unknown = Reflect.get(server, "serviceParts");
  return typeof parts === "object" && parts !== null ? Reflect.get(parts, name) : undefined;
}

beforeEach(() => {
  events = [];
  Reflect.set(globalThis, PLANS_KEY, new Map<string, unknown>());
});

afterEach(async () => {
  while (cleanups.length > 0) await cleanups.pop()?.();
  Reflect.deleteProperty(globalThis, PLANS_KEY);
});

it("标准 1：加一份服务小文件，后台启动时它在看板服务之后、开始监听之前启动，按名字取得到，后台停下时被关掉一次", async () => {
  const rootDir = makeRootDir();
  let logsAtStart = "";
  const dir = writePartsDir(rootDir, {
    "demo.part.ts": partSource("demo.part.ts", "demoService", { onStart: () => { logsAtStart = readLogs(rootDir); } }),
    // start、close 都可以不写。
    "minimal.part.ts": [
      `import { defineServicePart } from ${JSON.stringify(SERVICE_PARTS_MODULE_URL)};`,
      `export const part = defineServicePart({ name: "minimalService", create: () => ({ service: { kind: "minimal" } }) });`,
      ``,
    ].join("\n"),
  });

  const server = await bootServer(rootDir, dir);

  expect(eventsOf("create", "started")).toHaveLength(3);
  expect(events.indexOf("demo.part.ts:create")).toBeLessThan(events.indexOf("demo.part.ts:start"));
  expect(events.indexOf("herdr:started")).toBeLessThan(events.indexOf("demo.part.ts:start"));
  expect(logsAtStart, "小文件的服务启动时后台还没开始监听").not.toContain("server_started");
  expect(readLogs(rootDir)).toContain("server_started");
  expect(servicePartOf(server, "demoService")).toEqual({ file: "demo.part.ts" });
  expect(servicePartOf(server, "minimalService")).toEqual({ kind: "minimal" });
  expect(eventsOf("close")).toEqual([]);

  await server.stop();
  await server.stop();

  expect(eventsOf("closed")).toEqual(["demo.part.ts:closed"]);
});

it("标准 1：建服务时拿得到配置、现取的编排配置、存储、日志、herdr-core 连接和原有的各个服务，跟后台自己用的是同一份", async () => {
  const rootDir = makeRootDir();
  let deps: unknown;
  const dir = writePartsDir(rootDir, {
    "demo.part.ts": partSource("demo.part.ts", "demoService", { onCreate: (given) => { deps = given; } }),
  });

  const server = await bootServer(rootDir, dir);

  if (typeof deps !== "object" || deps === null) throw new Error("create 没有拿到 deps");
  const sameAsServer = [
    "config", "store", "logger", "authService", "boardService", "conversationService", "agentActionService", "agentSlashCommandsService",
    "agentFilesService", "ownerSendService", "questionService", "workGroupService", "agentLaunchService", "issuesService", "quotaService",
  ];
  const different = sameAsServer.filter((key) => Reflect.get(Object(deps), key) !== Reflect.get(server, key));
  expect(different, "这些跟 RunningServer 上的不是同一份").toEqual([]);
  const typeOf = (owner: unknown, key: string): string => typeof Reflect.get(Object(owner), key);
  const { herdrClient, herdrDispatch, eventBus }: Record<string, unknown> = { ...deps };
  expect({
    listTerminals: typeOf(herdrClient, "listTerminals"), sendToTerminal: typeOf(herdrDispatch, "sendToTerminal"),
    eventBus: typeof eventBus, now: typeOf(deps, "now"), getOrchestration: typeOf(deps, "getOrchestration"),
  }).toEqual({ listTerminals: "function", sendToTerminal: "function", eventBus: "object", now: "function", getOrchestration: "function" });
  const getOrchestration: unknown = Reflect.get(deps, "getOrchestration");
  const orchestration: unknown = typeof getOrchestration === "function" ? await Reflect.apply(getOrchestration, undefined, []) : undefined;
  expect(orchestration).toHaveProperty("version");
  expect(orchestration).toHaveProperty("roles");
});

it("标准 2：几份按文件路径顺序一份接一份启动，关闭反过来，且都在原有的服务和存储关掉之前关完", async () => {
  const rootDir = makeRootDir();
  const stateAtClose: unknown[] = [];
  const running: { server?: RunningServer } = {};
  // 存储已经关了的话 listMachines 会抛错，这份就关不完，下面的先后也对不上。
  const onClose = (): void => { stateAtClose.push([running.server?.isShuttingDown(), Array.isArray(running.server?.store.listMachines())]); };
  // 服务名的先后故意跟路径相反。
  const dir = writePartsDir(rootDir, {
    "c/deep/x.part.ts": partSource("c/deep/x.part.ts", "service1", { onClose }),
    "b.part.ts": partSource("b.part.ts", "service2", { onClose }),
    "a/z.part.ts": partSource("a/z.part.ts", "service3", { onClose }),
    "a-b.part.ts": partSource("a-b.part.ts", "service4", { onClose }),
  });
  const inOrder = ["a-b.part.ts", "a/z.part.ts", "b.part.ts", "c/deep/x.part.ts"];

  const server = await bootServer(rootDir, dir);
  running.server = server;
  expect(eventsOf("start", "started").filter((event) => event !== "herdr:started"))
    .toEqual(inOrder.flatMap((file) => [`${file}:start`, `${file}:started`]));

  events = [];
  await server.stop();

  const partCloses = inOrder.toReversed().flatMap((file) => [`${file}:close`, `${file}:closed`]);
  expect(events.slice(0, partCloses.length)).toEqual(partCloses);
  expect(events.slice(partCloses.length).toSorted()).toEqual(["github:dispose", "herdr:close"]);
  expect(stateAtClose, "关小文件里的服务时：已不收新请求，存储还能用").toEqual(inOrder.map(() => [true, true]));
  expect(() => server.store.listMachines(), "停完以后存储已关").toThrow();
});

it("标准 3：其中一份启动失败，已启动的关掉、后面的不启动，报错写明是哪份文件，锁和端口都放开", async () => {
  const rootDir = makeRootDir();
  const port = await pickFreePort();
  let broken = true;
  const dir = writePartsDir(rootDir, {
    "a.part.ts": partSource("a.part.ts", "serviceA"),
    "nested/b.part.ts": partSource("nested/b.part.ts", "serviceB", {
      onStart: () => { if (broken) throw new Error("start-boom"); },
    }),
    "z.part.ts": partSource("z.part.ts", "serviceZ"),
  });

  expect(await bootFailure(rootDir, dir, port)).toContain("nested/b.part.ts");

  expect(events).toContain("a.part.ts:closed");
  expect(events).not.toContain("z.part.ts:start");
  expect(events.indexOf("a.part.ts:closed")).toBeLessThan(events.indexOf("herdr:close"));

  // 同一个目录、同一个端口马上能再起来，说明锁、端口、存储都放开了。
  broken = false;
  expect((await bootServer(rootDir, dir, port)).port).toBe(port);
});

it("标准 3：其中一份建服务时就失败，同样报错写明是哪份文件，锁放开", async () => {
  const rootDir = makeRootDir();
  let broken = true;
  const dir = writePartsDir(rootDir, {
    "a.part.ts": partSource("a.part.ts", "serviceA"),
    "nested/b.part.ts": partSource("nested/b.part.ts", "serviceB", {
      onCreate: () => { if (broken) throw new Error("create-boom"); },
    }),
  });

  expect(await bootFailure(rootDir, dir)).toContain("nested/b.part.ts");
  expect(eventsOf("start")).toEqual([]);

  broken = false;
  await bootServer(rootDir, dir);
  expect(events).toContain("nested/b.part.ts:started");
});

it("标准 4：有的关闭失败（直接抛错或返回失败），别的小文件和原有服务照样关完，锁放开，错误都进日志", async () => {
  const rootDir = makeRootDir();
  const dir = writePartsDir(rootDir, {
    "a.part.ts": partSource("a.part.ts", "serviceA"),
    "b.part.ts": partSource("b.part.ts", "serviceB", { onClose: () => Promise.reject(new Error("close-reject-boom")) }),
    "c.part.ts": partSource("c.part.ts", "serviceC", { onClose: () => { throw new Error("close-throw-boom"); } }),
    "d.part.ts": partSource("d.part.ts", "serviceD"),
  });
  const server = await bootServer(rootDir, dir);

  await server.stop();

  expect(eventsOf("close", "closed", "dispose")).toEqual([
    "d.part.ts:close", "d.part.ts:closed", "c.part.ts:close", "b.part.ts:close", "a.part.ts:close", "a.part.ts:closed",
    ...events.filter((event) => event === "herdr:close" || event === "github:dispose"),
  ]);
  expect(events).toEqual(expect.arrayContaining(["herdr:close", "github:dispose"]));
  const logs = readLogs(rootDir);
  expect(logs).toContain("close-reject-boom");
  expect(logs).toContain("close-throw-boom");
  expect(existsSync(server.config.paths.lockFile), "锁文件已放开").toBe(false);
});

it.each<{ readonly label: string; readonly source: string }>([
  { label: "没导出 part", source: `export const notPart = {};\n` },
  { label: "part 不是对象", source: `export const part = "demoService";\n` },
  { label: "part 没写服务名", source: `export const part = { create: () => ({ service: {} }) };\n` },
  { label: "part 没写 create", source: `export const part = { name: "demoService" };\n` },
])("标准 5：$label，启动就停，报错写明文件，别的小文件不启动", async ({ source }) => {
  const rootDir = makeRootDir();
  const dir = writePartsDir(rootDir, {
    "a.part.ts": partSource("a.part.ts", "serviceA"),
    "nested/bad.part.ts": source,
  });

  expect(await bootFailure(rootDir, dir)).toContain("nested/bad.part.ts");

  expect(eventsOf("start")).toEqual([]);
  rmSync(join(dir, "nested/bad.part.ts"));
  await bootServer(rootDir, dir);
  expect(events).toContain("a.part.ts:started");
});

it("标准 5：两份用了同一个服务名，启动就停，报错写明两份文件和重复的名字", async () => {
  const rootDir = makeRootDir();
  const dir = writePartsDir(rootDir, {
    "first.part.ts": partSource("first.part.ts", "sameService"),
    "nested/second.part.ts": partSource("nested/second.part.ts", "sameService"),
  });

  const message = await bootFailure(rootDir, dir);

  expect(message).toContain("first.part.ts");
  expect(message).toContain("nested/second.part.ts");
  expect(message).toContain("sameService");
  expect(eventsOf("start")).toEqual([]);
});
