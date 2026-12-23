// 验收测试：在临时目录放一份后台和它用到的共用包的源码副本，只多放三份小文件（接口、服务、路由），别的文件一字不改；
// 真起这份后台，用 HTTP 调新旧接口对着比，再对副本跑一遍类型检查。仓库目录里不写任何 *.part.ts。
// 约定（待实现的 api/route-parts.ts 和 startServer 的 routePartsDir）：build(ctx) 的 ctx 里，
//   guarded 是这份接口小文件的实现器，已带身份和权限检查，用法同 orpc-router.ts 里的 guarded；
//   serviceParts 按名字取小文件里的服务，跟 RunningServer.serviceParts 一样；logger 是日志；
//   原有的服务用 ServicePartDeps 里的名字平铺着放（ciService、boardService 等）。
// 第 5 条（一份小文件都没有时行为不变）由后台现有的测试守，这里不另写。
//
// 类型检查只报跟小文件有关的那些文件的错。整份都查，在 GitHub 的机器上会撞准备步骤的时限；别的文件照样读进来推类型，
// 只是不逐份报，它们由仓库自己的 typecheck 查。名单由 CHECK_TYPES_SOURCE 从 TypeScript 建好的程序里列，三种都算：
// 小文件（*.part.ts）和接它们的模块（contract-part(s).ts、service-parts.ts、route-parts.ts）；直接引了这些的；自己调 implement( 实现契约的。
// 词典和数据库迁移的小文件跟路由无关，不在里面。
// 以后加的文件合上一种就自动进来，不用改这里；一种都不合又该查的，去改 CHECK_TYPES_SOURCE 里的 isRelated。
import { execFile } from "node:child_process";
import { chmodSync, existsSync, readFileSync } from "node:fs";
import { cp, mkdir, mkdtemp, readdir, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { CONTRACT_VERSION_HEADER, LOCAL_MACHINE_CODE, ProjectIdSchema, parseJson } from "@orca-board/contract";
import { afterAll, afterEach, beforeAll, expect, it } from "vitest";
import { z } from "zod";
import { createStubHerdrClient } from "./device-pairing-test-fixture.ts";
import { API_PREFIX, type RunningServer, type startServer } from "./index.ts";

const REPO_ROOT = resolve(import.meta.dirname, "../../..");
const TYPESCRIPT = join(REPO_ROOT, "node_modules/typescript/lib/typescript.js");
const PACKAGES = ["apps/server", "packages/charters", "packages/contract", "packages/host-runtime", "packages/i18n", "packages/leak-scan"];
const PART_KEY = "work-groups/route-probe";
const SERVICE_PART = "apps/server/src/service/route-probe.part.ts";
const ROUTE_PART = "apps/server/src/api/route-probe.part.ts";
/** 名单里少了哪一份，第 1 条就等于没查，必须红。 */
const MUST_BE_CHECKED = [
  "apps/server/src/api/orpc-router.ts", "apps/server/src/api/route-parts.ts", ROUTE_PART, SERVICE_PART, `packages/contract/src/${PART_KEY}.part.ts`,
];

const CONTRACT_PART_SOURCE = `import { z } from "zod";
import { defineContractPart } from "../api-definition/contract-part.ts";
import { defineProcedure } from "../api-definition/procedure.ts";
const shared = {
  method: "GET", summary: "Probe", description: "Probe", tags: ["work-groups"],
  access: { auth: "bearer", allowedIdentities: ["owner"] }, cli: { exposeToAiCli: false },
} as const;
export const part = defineContractPart({
  contract: {
    workGroups: {
      routeProbe: defineProcedure({ ...shared, path: "/work-groups/route-probe" })
        .output(z.strictObject({ greeting: z.string(), devices: z.number(), caller: z.string() })),
      routeProbeCi: defineProcedure({ ...shared, path: "/work-groups/route-probe/ci" })
        .input(z.strictObject({ projectId: z.string() })).output(z.strictObject({ projects: z.number() })),
    },
  },
});
declare module "../api-definition/contract-part.ts" {
  interface ContractPartRegistry { "${PART_KEY}": typeof part }
}
`;
const SERVICE_PART_SOURCE = `import { defineServicePart } from "./service-parts.ts";
interface RouteProbeService { greet(name: string): string }
declare module "./service-parts.ts" {
  interface ServicePartRegistry { readonly routeProbe: RouteProbeService }
}
export const part = defineServicePart({
  name: "routeProbe", create: () => ({ service: { greet: (name) => "hello " + name } }),
});
`;
// 第二个接口照旧路由 ci.list 的做法：认出原有服务抛的 CiProjectNotFoundError，回 INVALID_INPUT。
const ROUTE_PART_SOURCE = `import { CiProjectNotFoundError } from "../service/ci-service.ts";
import { buildOrpcError } from "./segment3-handlers.ts";
import { defineRoutePart } from "./route-parts.ts";
export const part = defineRoutePart({
  contractPart: "${PART_KEY}",
  build: ({ guarded, serviceParts, authService, ciService, logger }) => ({
    workGroups: {
      routeProbe: guarded.workGroups.routeProbe.handler(({ context }) => {
        logger.warn("route_probe_called");
        const greeting: string | undefined = serviceParts.routeProbe?.greet("part");
        return { greeting: greeting ?? "", devices: authService.listDevices(null).devices.length, caller: context.identity?.kind ?? "" };
      }),
      routeProbeCi: guarded.workGroups.routeProbeCi.handler(async ({ input }) => {
        try {
          return { projects: (await ciService.list(input)).projects.length };
        } catch (err: unknown) {
          if (err instanceof CiProjectNotFoundError) throw buildOrpcError("INVALID_INPUT", 400, { field: "projectId" }, false, "fix_input");
          throw err;
        }
      }),
    },
  }),
});
`;
// 三处写错，各在一行上：服务名没登记、处理函数返回的类型不对、接口小文件的键没登记。
const WRONG_ROUTES_SOURCE = `import { defineRoutePart } from "./route-parts.ts";
export const wrongUse = defineRoutePart({
  contractPart: "${PART_KEY}",
  build: ({ guarded, serviceParts }) => ({
    workGroups: {
      routeProbe: guarded.workGroups.routeProbe.handler(() => ({ greeting: String(serviceParts.notRegistered), devices: 0, caller: "" })),
      routeProbeCi: guarded.workGroups.routeProbeCi.handler(() => ({ projects: "one" })),
    },
  }),
});
export const wrongKey = defineRoutePart({ contractPart: "work-groups/not-registered", build: () => ({}) });
`;

// 在子进程里跑：建好整个程序，只对有关的文件取错。报错的写法跟 tsc --pretty false 一样。
const CHECK_TYPES_SOURCE = `import { basename, join, relative } from "node:path";
import ts from ${JSON.stringify(TYPESCRIPT)};
const root = import.meta.dirname;
const config = ts.getParsedCommandLineOfConfigFile(join(root, "tsconfig.json"), {}, {
  ...ts.sys, onUnRecoverableConfigFileDiagnostic: (found) => { throw new Error(ts.flattenDiagnosticMessageText(found.messageText, " ")); },
});
const program = ts.createProgram(config.fileNames, config.options);
const isPart = (name) => /(?:^(?:contract|service|route)-parts?|\\.part)\\.ts$/u.test(basename(name));
const isRelated = (file) => isPart(file.fileName) || /\\bimplement\\(/u.test(file.text)
  || ts.preProcessFile(file.text).importedFiles.some((imported) => isPart(imported.fileName));
const files = program.getSourceFiles().filter((file) => file.fileName.startsWith(root) && !file.fileName.includes("/node_modules/") && isRelated(file));
const found = [
  ...config.errors, ...program.getOptionsDiagnostics(),
  ...files.flatMap((file) => [...program.getSyntacticDiagnostics(file), ...program.getSemanticDiagnostics(file)]),
];
const host = { getCurrentDirectory: () => process.cwd(), getCanonicalFileName: (name) => name, getNewLine: () => "\\n" };
const errors = ts.sortAndDeduplicateDiagnostics(found).map((item) => ts.formatDiagnostic(item, host).split("\\n")[0]);
console.log(JSON.stringify({ files: files.map((file) => relative(root, file.fileName)), errors }));
`;
const TypeCheckSchema = z.object({ files: z.array(z.string()), errors: z.array(z.string()) });
type TypeCheck = z.infer<typeof TypeCheckSchema>;

type StartServer = typeof startServer;

const cleanups: Array<() => void | Promise<void>> = [];
let root = "";
let typeCheck: TypeCheck = { files: [], errors: ["类型检查还没跑"] };
let startCopiedServer: StartServer | undefined;
let contractVersion = "";

async function put(file: string, text: string): Promise<string> {
  await mkdir(dirname(join(root, file)), { recursive: true });
  await writeFile(join(root, file), text, "utf8");
  return join(root, file);
}

/** 源码副本：不带测试、夹具和仓库里已有的小文件；第三方依赖逐个链接到仓库装好的那份，自己的包指到副本。 */
async function copyPackage(dir: string): Promise<void> {
  const from = join(REPO_ROOT, dir);
  await cp(from, join(root, dir), {
    recursive: true,
    filter: (source) => !/\/node_modules$|\/testing$|\.test\.ts$|-test-fixture\.ts$|-helper\.ts$|\.part\.ts$/u.test(source.slice(REPO_ROOT.length)),
  });
  const modules = join(from, "node_modules");
  if (!existsSync(modules)) return;
  for (const name of await readdir(modules)) {
    if (name === "@orca-board" || name.startsWith(".")) continue;
    const names = name.startsWith("@") ? (await readdir(join(modules, name))).map((sub) => join(name, sub)) : [name];
    for (const dep of names) {
      await mkdir(dirname(join(root, dir, "node_modules", dep)), { recursive: true });
      await symlink(await realpath(join(modules, dep)), join(root, dir, "node_modules", dep));
    }
  }
}

function runTypeCheck(): Promise<TypeCheck> {
  return new Promise((done) => {
    execFile(process.execPath, [join(root, "check-types.mjs")], { maxBuffer: 64 * 1024 * 1024 }, (err, stdout, stderr) => {
      // 有类型错时也正常退出；退出码不是 0 就是没跑起来，当成一处错带回去，第 1 条会红。
      done(err === null ? parseJson(stdout, TypeCheckSchema) : { files: [], errors: [`类型检查没跑起来：${err.message}${stderr}`] });
    });
  });
}

function readExport(loaded: unknown, name: string): unknown {
  return typeof loaded === "object" && loaded !== null ? Reflect.get(loaded, name) : undefined;
}

beforeAll(async () => {
  root = await realpath(await mkdtemp(join(tmpdir(), "orca-route-parts-")));
  await Promise.all(PACKAGES.map(copyPackage));
  await mkdir(join(root, "node_modules/@orca-board"), { recursive: true });
  for (const dir of PACKAGES.slice(1)) await symlink(join(root, dir), join(root, "node_modules/@orca-board", dir.slice("packages/".length)));
  // 根上装的两样类型检查要用：@types，和 i18n 打包那份引的 vite 类型。
  for (const name of ["@types", "vite"]) await symlink(join(REPO_ROOT, "node_modules", name), join(root, "node_modules", name));
  await cp(join(REPO_ROOT, "tsconfig.base.json"), join(root, "tsconfig.base.json"));
  await put("tsconfig.json", JSON.stringify({
    extends: "./tsconfig.base.json", compilerOptions: { types: ["node"] },
    include: ["apps/server/src/api/*.ts", "apps/server/src/service/*.part.ts", "packages/contract/src/*/*.part.ts"],
  }));
  await put(`packages/contract/src/${PART_KEY}.part.ts`, CONTRACT_PART_SOURCE);
  await put(SERVICE_PART, SERVICE_PART_SOURCE);
  await put(ROUTE_PART, ROUTE_PART_SOURCE);
  await put("apps/server/src/api/wrong-routes.ts", WRONG_ROUTES_SOURCE);
  await put("check-types.mjs", CHECK_TYPES_SOURCE);
  const server: unknown = await import(join(root, "apps/server/src/index.ts"));
  const contract: unknown = await import(join(root, "packages/contract/src/index.ts"));
  startCopiedServer = z.custom<StartServer>((value) => typeof value === "function").parse(readExport(server, "startServer"));
  contractVersion = z.string().parse(readExport(contract, "CONTRACT_VERSION"));
});

// 单独一步：每个 beforeAll 各有自己的限时。
beforeAll(async () => {
  typeCheck = await runTypeCheck();
});

afterEach(async () => {
  while (cleanups.length > 0) await cleanups.pop()?.();
});

afterAll(async () => {
  await rm(root, { recursive: true, force: true });
});

/** 假的 tailscale，回「没在运行」：后台经 ORCA_TAILSCALE_BIN 拿到它，碰不到这台机器上真的 Tailscale。 */
async function writeFakeTailscale(home: string): Promise<{ readonly bin: string; readonly calls: () => string }> {
  const bin = join(home, "fake-tailscale");
  const callsFile = join(home, "fake-tailscale-calls.log");
  await writeFile(bin, `#!/bin/sh\nprintf '%s\\n' "$*" >> '${callsFile}'\nprintf '%s\\n' '{"BackendState":"Stopped"}'\n`, "utf8");
  chmodSync(bin, 0o755);
  return { bin, calls: () => (existsSync(callsFile) ? readFileSync(callsFile, "utf8") : "") };
}

async function makeHome(): Promise<string> {
  const home = await mkdtemp(join(root, "home-"));
  return home;
}

/** 起副本里的后台；不给 routePartsDir 就用它的正式目录。 */
async function bootServer(home: string, routePartsDir?: string): Promise<RunningServer> {
  if (startCopiedServer === undefined) throw new Error("副本里的后台没加载出来");
  const tailscale = await writeFakeTailscale(home);
  const options = {
    configOptions: { env: { ORCA_HOME: join(home, "data"), ORCA_PORT: "0", ORCA_TAILSCALE_BIN: tailscale.bin }, homeDir: home },
    boardDistDir: "",
    herdrClient: { ...createStubHerdrClient(), getDoc: () => Promise.resolve({ value: null, version: 0 }) },
    ...(routePartsDir !== undefined ? { routePartsDir } : {}),
  };
  const server = await startCopiedServer(options);
  cleanups.push(() => server.stop());
  await expect.poll(tailscale.calls, { message: "后台找的是假的 tailscale，不是这台机器上真的" }).toContain("status --json");
  return server;
}

const BodySchema = z.looseObject({ code: z.string().optional() });

interface ApiAnswer {
  readonly status: number;
  readonly body: z.infer<typeof BodySchema>;
}

async function get(server: RunningServer, path: string, headers: Readonly<Record<string, string>>): Promise<ApiAnswer> {
  const res = await fetch(`${server.baseUrl}${API_PREFIX}${path}`, { headers: { [CONTRACT_VERSION_HEADER]: contractVersion, ...headers } });
  return { status: res.status, body: parseJson(await res.text(), BodySchema) };
}

const bearer = (token: string): Readonly<Record<string, string>> => ({ authorization: `Bearer ${token}` });

it("第 1 条：只多放三份小文件，类型检查里 orpc-router.ts 和别的跟小文件有关的文件都没有错；没登记的服务名、返回类型不对、没登记的接口小文件（连带漏了处理函数）都报出来", () => {
  const { files, errors } = typeCheck;
  expect(files, `查了这些：${files.join("、")}；报错：${errors.join("\n")}`).toEqual(expect.arrayContaining(MUST_BE_CHECKED));
  const places = errors.map((line) => line.replace(/^(?:.*\/)?([^/(]+)\((\d+),\d+\): error (TS\d+):.*$/u, "$1:$2 $3"));
  expect(places, errors.join("\n")).toEqual([
    "wrong-routes.ts:6 TS2339", "wrong-routes.ts:7 TS2322", "wrong-routes.ts:11 TS2322", "wrong-routes.ts:11 TS2741",
  ]);
  expect(errors[0]).toContain("notRegistered");
});

it("第 1、4 条：小文件里的接口调得通，拿得到小文件的服务、原有的服务和日志；同一组的旧接口照旧；原有服务抛的错认得出，回的跟旧路由一样", async () => {
  const home = await makeHome();
  const server = await bootServer(home);
  const owner = bearer(server.ownerToken);

  expect(await get(server, "/work-groups/route-probe", owner)).toEqual({ status: 200, body: { greeting: "hello part", devices: 0, caller: "owner" } });
  expect(await get(server, "/work-groups", owner)).toMatchObject({ status: 200, body: { workGroups: [] } });

  const fromOldRoute = await get(server, "/ci?projectId=repo:0123456789abcdef", owner);
  expect(fromOldRoute).toMatchObject({ status: 400, body: { code: "INVALID_INPUT" } });
  expect(await get(server, "/work-groups/route-probe/ci?projectId=repo:0123456789abcdef", owner)).toEqual(fromOldRoute);

  await server.stop();
  const logs = (await readdir(join(home, "data"), { recursive: true })).filter((file) => file.endsWith(".jsonl"));
  expect(logs.map((file) => readFileSync(join(home, "data", file), "utf8")).join("")).toContain("route_probe_called");
});

it("第 2 条：没带凭证、凭证不对、身份不够、版本号不对时，小文件里的接口回的跟同样权限的旧接口一样", async () => {
  const server = await bootServer(await makeHome());
  const role = server.authService.issueCredential({
    kind: "role", role: "liaison", machineCode: LOCAL_MACHINE_CODE,
    projectId: ProjectIdSchema.parse("local:m1:0123456789abcdef"), workGroupId: null, issueNumber: null,
  });
  const agent = server.authService.issueCredential({ kind: "standalone_agent", machineCode: LOCAL_MACHINE_CODE, agentId: "m1:t1" });
  const callers: readonly (readonly [headers: Readonly<Record<string, string>>, status: number, code: string])[] = [
    [{}, 401, "UNAUTHORIZED"],
    [bearer("wrong-token"), 401, "UNAUTHORIZED"],
    [bearer(role.token), 403, "FORBIDDEN"],
    [bearer(agent.token), 403, "FORBIDDEN"],
    [{ ...bearer(server.ownerToken), [CONTRACT_VERSION_HEADER]: "outdated" }, 426, "CONTRACT_VERSION_MISMATCH"],
  ];

  for (const [headers, status, code] of callers) {
    const fromOldRoute = await get(server, "/board/settings", headers);
    expect(fromOldRoute).toMatchObject({ status, body: { code } });
    // 报错里只有接口名该不同，换成旧接口的名字以后逐字相同。
    const answer = JSON.stringify(await get(server, "/work-groups/route-probe", headers));
    expect(answer.replace("workGroups.routeProbe", "board.getSettings")).toBe(JSON.stringify(fromOldRoute));
  }
});

it("第 3 条：接口没有处理函数、或两份都实现它，后台启动就停，报错写明接口和文件；改好以后同一个目录能再起来", async () => {
  const home = await makeHome();
  // 小文件里的相对引用换成副本里的绝对路径，才能放到别的目录。
  const source = ROUTE_PART_SOURCE.replaceAll('from "../', `from "${join(root, "apps/server/src")}/`).replaceAll('from "./', `from "${join(root, "apps/server/src/api")}/`);
  await mkdir(join(root, "routes-none"));
  await put("routes-twice/first.part.ts", source);
  await put("routes-twice/second.part.ts", source);
  await put("routes-fixed/first.part.ts", source);
  const failure = (dir: string): Promise<string> => bootServer(home, join(root, dir)).then(
    () => "后台照样启动了，没有报错",
    (err: unknown) => (err instanceof Error ? err.message : String(err)),
  );

  const missing = await failure("routes-none");
  expect(missing).toContain("workGroups.routeProbe");
  expect(missing).toContain(PART_KEY);
  const twice = await failure("routes-twice");
  expect(twice).toContain("workGroups.routeProbe");
  expect(twice).toContain("first.part.ts");
  expect(twice).toContain("second.part.ts");

  const server = await bootServer(home, join(root, "routes-fixed"));
  expect((await get(server, "/work-groups/route-probe", bearer(server.ownerToken))).status).toBe(200);
});
