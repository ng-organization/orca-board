// 验收测试：在临时目录放一份契约包副本，加一份接口小文件、不改任何别的文件，看 Node 直接跑、Vitest、
// 看板打包、防泄露替身打包、看板类型检查五处认不认。仓库目录里不写任何 *.part.ts。
// 打包用仓库自己的 vite 配置，入口换成只打印接口清单的几行；打出来的东西再用 Node 跑一遍看结果。
// 没进主干的文件（part-modules.ts、part-placement.ts 等）按仓库里的正式路径运行时读取，取不到就红。
import { execFile } from "node:child_process";
import { cp, mkdir, mkdtemp, readdir, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, relative, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { z } from "zod";
import { parseJson } from "./parse-json.ts";
import { readRecordProperty } from "./procedure.ts";

const REPO_ROOT = resolve(import.meta.dirname, "../../../..");
const TSC = join(REPO_ROOT, "node_modules/typescript/bin/tsc");
const CONTRACT_SRC = "packages/contract/src";
const PART_KEY = "work-groups/part-probe";

// 同一批文件名，每份登记一个接口 batch.f<序号>；收不收由文件名和所在文件夹定。
const ACCEPTED = [
  "agents/e2e-helper.part.ts", "agents/test-fixture.part.ts", "api-definition/probe-errors.part.ts", "config/contest.part.ts", "work-groups/plain.part.ts",
];
const LEFT_OUT = [
  "agents/probe-test-fixture.part.ts", "agents/probe.e2e-helper.part.ts", "agents/probe.integration-helper.part.ts",
  "agents/probe.test.part.ts", "coverage/probe.part.ts", "dist/probe.part.ts", "testing/probe.part.ts",
];
const BATCH = [...ACCEPTED, ...LEFT_OUT].sort();
const batchKeyPath = (file: string): string => `batch.f${String(BATCH.indexOf(file))}`;

const PROBE_PART = `import { z } from "zod";
import { defineContractPart } from "../api-definition/contract-part.ts";
import { defineProcedure } from "../api-definition/procedure.ts";
export const part = defineContractPart({
  contract: {
    workGroups: {
      partProbe: defineProcedure({
        method: "POST", path: "/work-groups/part-probe", summary: "Probe", description: "Probe", tags: ["work-groups"],
        access: { auth: "bearer", allowedIdentities: ["owner"] }, cli: { exposeToAiCli: false },
      }).input(z.strictObject({ limit: z.number().int() })).output(z.strictObject({ probe: z.literal(7) })),
    },
  },
  commonSchemas: { PartProbe: { schema: z.strictObject({ fromPart: z.literal(7) }) } },
  values: { PART_PROBE_LIMIT: 7 },
});
`;
const registration = (key: string): string =>
  `declare module "../api-definition/contract-part.ts" {\n  interface ContractPartRegistry { "${key}": typeof part }\n}\n`;

function batchPart(file: string): string {
  return PROBE_PART.replace("workGroups:", "batch:").replace("partProbe:", `f${String(BATCH.indexOf(file))}:`)
    .replace("/work-groups/part-probe", `/batch/${String(BATCH.indexOf(file))}`)
    .replace(/ {2}commonSchemas: .*\n/u, "");
}

// 四处跑的是同一段：把包入口给出的接口清单打印出来。
const PRINT_CONTRACT = `import * as c from "@orca-board/contract";
const list = (router) => router === undefined ? [] : c.listContractProcedures(router).map((entry) => entry.keyPath);
console.log(JSON.stringify({
  keyPaths: list(c.contract), baseKeyPaths: list(c["baseContract"]), version: c.CONTRACT_VERSION,
  schemas: Object.keys(c.CONTRACT_COMMON_SCHEMAS), partValues: Object.fromEntries(Object.entries(c["contractParts"] ?? {}).map(([key, part]) => [key, part.values])),
}));
`;
const BUILD_BOARD = `import { build } from "vite";
const result = await build({ root: "apps/board", logLevel: "silent", build: { write: false, minify: false, rolldownOptions: { input: "print-contract.js" } } });
const chunks = [result].flat().flatMap((item) => item.output).filter((item) => item.type === "chunk");
console.log(JSON.stringify(chunks.map((chunk) => ({ fileName: chunk.fileName, isEntry: chunk.isEntry, code: chunk.code, moduleIds: chunk.moduleIds }))));
`;
const BUILD_SHIMS = `import { bundleShimSnapshotToDir } from ${JSON.stringify(pathToFileURL(join(REPO_ROOT, "tools/guard/install-shims/shim-snapshot-bundle.ts")).href)};
await bundleShimSnapshotToDir({ sourceRoot: process.cwd(), stagingDir: process.argv[2], bashBin: "/bin/bash", sourceCommit: null, nodeVersion: process.version, lockReadonly: false });
`;
const SHIM_ENTRIES = ["tools/check-git-push.ts", "tools/check-outbound-github.ts", "tools/guard/owner-quote/owner-quote.ts"];

const BOARD_CALLS_PART = `import type { ContractInputs, ContractOutputs } from "@orca-board/contract";
import type { BoardContractClient } from "./api-client.ts";
export const input: ContractInputs["workGroups"]["partProbe"] = { limit: 1 };
export async function callPart(client: BoardContractClient): Promise<7> {
  return (await client.workGroups.partProbe(input)).probe;
}
export function callOld(client: BoardContractClient): Promise<ContractOutputs["workGroups"]["list"]> {
  return client.workGroups.list();
}
`;
const BOARD_CALLS_WRONG = `import type { BoardContractClient } from "./api-client.ts";
export const unregistered = (client: BoardContractClient): unknown => client.workGroups.notRegistered();
export const wrongInput = (client: BoardContractClient): unknown => client.workGroups.partProbe({ limit: "one" });
`;

const ListingSchema = z.object({
  keyPaths: z.array(z.string()),
  baseKeyPaths: z.array(z.string()),
  version: z.string(),
  schemas: z.array(z.string()),
  partValues: z.record(z.string(), z.unknown()),
});
type Listing = z.infer<typeof ListingSchema>;
const ChunksSchema = z.array(z.object({
  fileName: z.string(), isEntry: z.boolean(), code: z.string(), moduleIds: z.array(z.string()),
}));

type RunResult = Readonly<{ code: number; stdout: string; stderr: string }>;

function runNode(cwd: string, args: readonly string[]): Promise<RunResult> {
  return new Promise((done) => {
    execFile(process.execPath, [...args], { cwd, maxBuffer: 64 * 1024 * 1024 }, (err, stdout, stderr) => {
      done({ code: err === null ? 0 : 1, stdout, stderr });
    });
  });
}

async function runListing(cwd: string, file: string): Promise<Listing> {
  const result = await runNode(cwd, [file]);
  if (result.code !== 0) throw new Error(`${file} 跑不起来：${result.stderr}`);
  return parseJson(result.stdout, ListingSchema);
}

async function put(root: string, files: Readonly<Record<string, string>>): Promise<void> {
  for (const [file, text] of Object.entries(files)) {
    await mkdir(dirname(join(root, file)), { recursive: true });
    await writeFile(join(root, file), text, "utf8");
  }
}

/** 契约包副本：不带测试，也不带仓库里已有的小文件，第三方依赖链接到仓库装好的那份。 */
async function copyContractPackage(root: string): Promise<void> {
  const from = join(REPO_ROOT, "packages/contract");
  await cp(join(from, "src"), join(root, CONTRACT_SRC), {
    recursive: true,
    filter: (source) => !/\.test\.ts$|\.part\.ts$/u.test(source),
  });
  await cp(join(from, "package.json"), join(root, "packages/contract/package.json"));
  await symlink(await realpath(join(from, "node_modules")), join(root, "packages/contract/node_modules"));
  await cp(join(REPO_ROOT, "tsconfig.base.json"), join(root, "tsconfig.base.json"));
  await mkdir(join(root, "node_modules/@orca-board"), { recursive: true });
  await symlink(join(root, "packages/contract"), join(root, "node_modules/@orca-board/contract"));
  // 看板没有自己声明 zod，跟仓库里一样从根上取。
  await symlink(await realpath(join(REPO_ROOT, "node_modules/zod")), join(root, "node_modules/zod"));
}

/** 看板只带打包和类型检查要用的几份；依赖逐个链接，契约包指到副本。 */
async function copyBoardSlice(root: string): Promise<void> {
  const files = ["package.json", "tsconfig.json", "vite.config.ts", "src/shared/tokens.css", "src/shared/api/api-client.ts", "src/shared/shell/host-reachability.ts"];
  for (const file of files) await cp(join(REPO_ROOT, "apps/board", file), join(root, "apps/board", file));
  const from = join(REPO_ROOT, "apps/board/node_modules");
  const to = join(root, "apps/board/node_modules");
  await mkdir(join(to, "@orca-board"), { recursive: true });
  for (const name of await readdir(from)) {
    if (name !== "@orca-board" && !name.startsWith(".")) await symlink(await realpath(join(from, name)), join(to, name));
  }
  await symlink(join(root, "packages/contract"), join(to, "@orca-board/contract"));
}

async function buildBoardListing(root: string): Promise<{ listing: Listing; chunks: z.infer<typeof ChunksSchema> }> {
  const built = await runNode(root, ["apps/board/build-probe.js"]);
  if (built.code !== 0) throw new Error(`看板打包失败：${built.stderr}`);
  const chunks = parseJson(built.stdout, ChunksSchema);
  await put(join(root, "out-board"), { "package.json": `{"type":"module"}`, ...Object.fromEntries(chunks.map((c) => [c.fileName, c.code])) });
  const entry = chunks.find((chunk) => chunk.isEntry)?.fileName ?? "<没有入口>";
  return { listing: await runListing(root, `out-board/${entry}`), chunks };
}

async function buildShimListing(root: string): Promise<Listing> {
  const built = await runNode(root, ["build-shims.ts", join(root, "out-shims")]);
  if (built.code !== 0) throw new Error(`替身打包失败：${built.stderr}`);
  return runListing(root, "out-shims/check-git-push.mjs");
}

async function importListing(root: string): Promise<Listing> {
  const loaded: unknown = await import(join(root, CONTRACT_SRC, "index.ts"));
  const list = readRecordProperty(loaded, "listContractProcedures");
  if (typeof list !== "function") throw new Error("副本没导出 listContractProcedures");
  const keyPathsOf = (name: string): unknown => {
    const router = readRecordProperty(loaded, name);
    if (router === undefined) return [];
    return z.array(z.object({ keyPath: z.string() })).parse(Reflect.apply(list, undefined, [router])).map((e) => e.keyPath);
  };
  return ListingSchema.parse({
    keyPaths: keyPathsOf("contract"),
    baseKeyPaths: keyPathsOf("baseContract"),
    version: readRecordProperty(loaded, "CONTRACT_VERSION"),
    schemas: Object.keys(z.record(z.string(), z.unknown()).parse(readRecordProperty(loaded, "CONTRACT_COMMON_SCHEMAS"))),
    partValues: z.record(z.string(), z.object({ values: z.unknown() }).transform((part) => part.values)).parse(readRecordProperty(loaded, "contractParts") ?? {}),
  });
}

let root = "";
const workspace = (name: string): string => join(root, name);

beforeAll(async () => {
  root = await realpath(await mkdtemp(join(tmpdir(), "orca-contract-parts-")));
  const main = workspace("main");
  await copyContractPackage(main);
  await copyBoardSlice(main);
  await put(main, {
    "package.json": `{"type":"module"}`,
    "print-contract.js": PRINT_CONTRACT,
    "apps/board/print-contract.js": PRINT_CONTRACT,
    "apps/board/build-probe.js": BUILD_BOARD,
    "apps/board/src/shared/api/calls-part.ts": BOARD_CALLS_PART,
    "apps/board/src/shared/api/calls-wrong.ts": BOARD_CALLS_WRONG,
    "build-shims.ts": BUILD_SHIMS,
    "tools/git-push-hooks/pre-push": "#!/usr/bin/env bash\n",
    ...Object.fromEntries(SHIM_ENTRIES.map((file) => [file, PRINT_CONTRACT])),
    [`${CONTRACT_SRC}/${PART_KEY}.part.ts`]: PROBE_PART + registration(PART_KEY),
    ...Object.fromEntries(BATCH.map((file) => [`${CONTRACT_SRC}/${file}`, batchPart(file)])),
  });
});

afterAll(async () => {
  await rm(root, { recursive: true, force: true });
});

describe("加一份小文件，不改任何别的文件", () => {
  const listings = new Map<string, Listing>();
  let boardChunks: z.infer<typeof ChunksSchema> = [];

  beforeAll(async () => {
    const main = workspace("main");
    const [node, vitest, board, shims] = await Promise.all([
      runListing(main, "print-contract.js"), importListing(main), buildBoardListing(main), buildShimListing(main),
    ]);
    boardChunks = board.chunks;
    for (const [name, listing] of Object.entries({ "Node 直接跑": node, Vitest: vitest, 看板打包: board.listing, 替身打包: shims })) {
      listings.set(name, listing);
    }
  });

  it.each(["Node 直接跑", "Vitest", "看板打包", "替身打包"])(
    "第 1、3、9 条：%s 有小文件里的接口、公共结构，每份小文件的键都是「功能/名字」、values 取得到，原来的接口都在，发版包不带的文件一份不收，版本号四处相同",
    (place) => {
      const listing = listings.get(place);
      const fromParts = ["workGroups.partProbe", ...ACCEPTED.map(batchKeyPath)];
      expect(listing?.baseKeyPaths).toContain("workGroups.start");
      expect(listing?.keyPaths.toSorted()).toEqual([...(listing?.baseKeyPaths ?? []), ...fromParts].sort());
      expect(listing?.schemas).toEqual(expect.arrayContaining(["PartProbe", "OwnerIdentity"]));
      expect(listing?.partValues).toEqual(Object.fromEntries([`${PART_KEY}.part.ts`, ...ACCEPTED].map((file) => [file.replace(/\.part\.ts$/u, ""), { PART_PROBE_LIMIT: 7 }])));
      expect(listing?.version).toBe(listings.get("Node 直接跑")?.version);
    },
  );

  it("第 6 条：看板打包产物里有小文件的接口，没有 node:fs，也没有顶替它的空模块", () => {
    expect(boardChunks.some((chunk) => chunk.code.includes("/work-groups/part-probe"))).toBe(true);
    expect(boardChunks.flatMap((chunk) => chunk.moduleIds).filter((id) => /node:|vite-browser-external/u.test(id))).toEqual([]);
    expect(boardChunks.filter((chunk) => /node:fs|vite-browser-external/u.test(chunk.code)).map((c) => c.fileName)).toEqual([]);
  });
});

describe("看板类型检查", () => {
  let output = "";

  beforeAll(async () => {
    output = (await runNode(workspace("main"), [TSC, "-p", "apps/board/tsconfig.json", "--pretty", "false"])).stdout;
  });

  it("第 1 条：看板客户端能带类型地调小文件里的接口，旧接口照旧；没登记的名字、传错的入参各报一处类型错，别处没有错", () => {
    const errors = output.split("\n").filter((line) => line.includes("error TS"));
    expect(errors.map((line) => line.replace(/^.*\/([^/]+)\((\d+),.*$/u, "$1:$2"))).toEqual(["calls-wrong.ts:2", "calls-wrong.ts:3"]);
    expect(errors[0]).toContain("notRegistered");
  });
});

/**
 * 登记表的检查：每份小文件都要在 ContractPartRegistry 里登记，键等于「功能/名字」、类型是它自己的 part。
 * 返回没登记对的文件；登记表本身读不到时，原样带回类型检查的报错。只往 workDir 里写东西。
 */
async function findUnregisteredParts(contractSrc: string, workDir: string): Promise<string[]> {
  const found = (await readdir(contractSrc, { recursive: true })).filter((file) => /^(?!testing\/)[^/]+\/[^/]+\.part\.ts$/u.test(file)).sort();
  const from = relative(workDir, contractSrc);
  const registry = `import type { ContractPartRegistry } from "${from}/api-definition/contract-part.ts";\n`;
  await put(workDir, {
    "package.json": `{"type":"module"}`,
    // 直接用整仓的 tsconfig.json（带 Node 的类型）；临时目录里没有 node_modules，要指明去仓库里找类型。
    "tsconfig.json": JSON.stringify({ extends: join(REPO_ROOT, "tsconfig.json"), compilerOptions: { typeRoots: [join(REPO_ROOT, "node_modules/@types")] }, include: ["*.ts"] }),
    "registry.ts": `${registry}export type Keys = keyof ContractPartRegistry;\n`,
    ...Object.fromEntries(found.map((file, index) => [`part-${String(index)}.ts`, `${registry}import type { part } from "${from}/${file}";
export const own = (registered: ContractPartRegistry["${file.replace(/\.part\.ts$/u, "")}"]): typeof part => registered;\n`])),
  });
  const { stdout } = await runNode(workDir, [TSC, "-p", "tsconfig.json", "--pretty", "false"]);
  const problems = stdout.split("\n").filter((line) => line.includes("error TS"))
    .map((line) => found[Number(/^part-(\d+)\.ts\(/u.exec(line)?.[1] ?? "-1")] ?? line);
  return [...new Set(problems)];
}

describe("登记表里的键", () => {
  it("第 5 条：键跟文件路径对不上的、没写类型登记的，逐份报出文件；登记对的不报，引了工作组数据结构（间接用到 URL）的也不报", async () => {
    const sample = workspace("registry");
    await copyContractPackage(sample);
    await put(join(sample, CONTRACT_SRC), {
      [`${PART_KEY}.part.ts`]: PROBE_PART + registration(PART_KEY),
      "work-groups/uses-roster.part.ts": `import { WorkGroupRosterDocSchema } from "./work-group-schemas.ts";\n${PROBE_PART.replace("z.strictObject({ fromPart: z.literal(7) })", "WorkGroupRosterDocSchema")}${registration("work-groups/uses-roster")}`,
      "agents/misnamed.part.ts": PROBE_PART + registration("agents/another-name"),
      "config/unregistered.part.ts": PROBE_PART,
    });
    expect(await findUnregisteredParts(join(sample, CONTRACT_SRC), workspace("registry-check")))
      .toEqual(["agents/misnamed.part.ts", "config/unregistered.part.ts"]);
  });

  it("第 5 条：仓库里现有的小文件都登记对了", async () => {
    expect(await findUnregisteredParts(join(REPO_ROOT, CONTRACT_SRC), workspace("repo-check"))).toEqual([]);
  });
});

async function loadFunction(file: string, name: string): Promise<(...args: readonly unknown[]) => unknown> {
  const loaded: unknown = await import(join(REPO_ROOT, file));
  const fn = readRecordProperty(loaded, name);
  if (typeof fn !== "function") throw new Error(`${file} 没有导出函数 ${name}`);
  return (...args) => {
    const result: unknown = Reflect.apply(fn, undefined, args);
    return result;
  };
}

const LoadedSchema = z.array(z.object({ file: z.string(), module: z.object({ part: z.unknown() }) }));

// 每个判法拿到同一个文件夹（里面就是 BATCH 那批文件），返回它认为该收的。
const JUDGES: Readonly<Record<string, (dir: string) => Promise<readonly string[]>>> = {
  "契约包 part-modules.node.ts": async (dir) => {
    const load = await loadFunction(`${CONTRACT_SRC}/api-definition/part-modules.node.ts`, "loadContractPartModules");
    return LoadedSchema.parse(load(dir)).map((entry) => entry.file);
  },
  "packages/host-runtime/src/files/part-modules.ts": async (dir) => {
    const load = await loadFunction("packages/host-runtime/src/files/part-modules.ts", "loadPartModules");
    return LoadedSchema.parse(await load(dir)).map((entry) => entry.file);
  },
  "tools/release/packaging/staging.ts": async () => {
    const isExcluded = await loadFunction("tools/release/packaging/staging.ts", "isExcludedFromReleaseCopy");
    return BATCH.filter((file) => isExcluded(`src/${file}`) === false);
  },
  "tools/testing/boundary-rules/part-placement.ts": async () => {
    const check = await loadFunction("tools/testing/boundary-rules/part-placement.ts", "checkPartPlacement");
    const misplaced = z.array(z.object({ path: z.string() })).parse(check(BATCH.map((file) => `${CONTRACT_SRC}/${file}`)));
    return BATCH.filter((file) => !misplaced.some(({ path }) => path === `${CONTRACT_SRC}/${file}`));
  },
};

describe("认小文件的筛选", () => {
  it.each(Object.keys(JUDGES))("第 9 条：%s 对同一批文件名的结论：该收的收，发版包不带的不收，按路径排序", async (judge) => {
    const dir = workspace(`batch-${String(Object.keys(JUDGES).indexOf(judge))}`);
    await put(dir, { "package.json": `{"type":"module"}`, ...Object.fromEntries(BATCH.map((file) => [file, "export const part = {};\n"])) });
    expect(await JUDGES[judge]?.(dir)).toEqual(ACCEPTED);
  });

  it("第 9 条：契约包只收功能文件夹下面一层，放在 src 根上和放深一层的都不收", async () => {
    const dir = workspace("depth");
    const part = "export const part = {};\n";
    await put(dir, { "package.json": `{"type":"module"}`, "root.part.ts": part, "agents/one.part.ts": part, "agents/deep/two.part.ts": part });
    expect(await JUDGES["契约包 part-modules.node.ts"]?.(dir)).toEqual(["agents/one.part.ts"]);
  });
});
