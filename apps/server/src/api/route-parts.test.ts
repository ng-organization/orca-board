// 验收测试：路由小文件的加载、合并、查重和报错。加载用临时目录，其余全在内存里测。
// 待实现（同目录 route-parts.ts）的约定：
//   defineRoutePart({ contractPart, build }) 原样返回；build(ctx) 返回跟那份接口小文件同样分层的处理函数。
//   loadRouteParts(dir) 返回按路径排序的 [{ file, part }]。
//   assembleRouter({ base, routeParts, contractParts, ctx }) 返回合好的路由；登记有错就抛，报错写明接口和文件。
// 新模块一律运行时读取：功能没写时测试跑不过，但能过类型检查与 lint。
// 这里的 build 自己拿实现器，不用 ctx 里的；ctx 里有什么、身份和权限检查，由 server.route-parts.integration.test.ts 真起后台测。
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { defineProcedure, type ProcedureAccess } from "@orca-board/contract";
import { call, implement, isProcedure } from "@orpc/server";
import { afterEach, expect, it } from "vitest";
import { z } from "zod";
import { createNoopLogger } from "../adapters/logger.ts";

const ROUTE_PARTS_FILE = join(import.meta.dirname, "route-parts.ts");
const PROBE_KEY = "work-groups/probe";
const MEMO_KEY = "config/memos";
const PROBE_FILE = "probe.part.ts";
const MEMO_FILE = "memos.part.ts";

const cleanups: Array<() => void> = [];

afterEach(() => {
  while (cleanups.length > 0) cleanups.pop()?.();
});

async function callExport(name: string, ...args: readonly unknown[]): Promise<unknown> {
  const loaded: unknown = await import(ROUTE_PARTS_FILE);
  const fn: unknown = typeof loaded === "object" && loaded !== null ? Reflect.get(loaded, name) : undefined;
  if (typeof fn !== "function") throw new Error(`route-parts.ts 没有导出函数 ${name}`);
  const result: unknown = await Reflect.apply(fn, undefined, args);
  return result;
}

async function errorOf(run: Promise<unknown>): Promise<string> {
  return run.then(
    () => "<没有报错>",
    (err: unknown) => (err instanceof Error ? err.message : String(err)),
  );
}

function procedure(path: `/${string}`, access: ProcedureAccess = { auth: "bearer", allowedIdentities: ["owner"] }) {
  return defineProcedure({
    method: "GET", path, summary: path, description: path, tags: ["work_groups"], access, cli: { exposeToAiCli: false },
  }).output(z.strictObject({ from: z.string() }));
}

// 旧的大文件里有 workGroups.list；一份小文件往同一组里加两个接口，另一份新开一组。
// probe 只给主人用，extra 免凭证；两个的输入输出一样，处理函数挂错名字时类型检查拦不住，只能靠启动时核对。
const baseContract = { workGroups: { list: procedure("/work-groups") } };
const probeContract = {
  workGroups: { probe: procedure("/work-groups/probe"), extra: procedure("/work-groups/extra", { auth: "one_time_code" }) },
};
const memoContract = { memos: { list: procedure("/memos") } };
const CONTRACT_PARTS = { [PROBE_KEY]: { contract: probeContract }, [MEMO_KEY]: { contract: memoContract } };

const probe = implement(probeContract).workGroups.probe.handler(() => ({ from: "probe" }));
const extra = implement(probeContract).workGroups.extra.handler(() => ({ from: "extra" }));
const memos = implement(memoContract).memos.list.handler(() => ({ from: "memos" }));
const base = { workGroups: { list: implement(baseContract).workGroups.list.handler(() => ({ from: "base" })) } };

const LoadedSchema = z.array(z.object({ file: z.string(), part: z.object({ contractPart: z.string(), build: z.unknown() }) }));

interface FoundRoutePart {
  readonly file: string;
  readonly part: unknown;
}

function routePart(file: string, contractPart: string, handlers: unknown): FoundRoutePart {
  return { file, part: { contractPart, build: () => handlers } };
}

const PROBE_ROUTES = routePart(PROBE_FILE, PROBE_KEY, { workGroups: { probe, extra } });
const MEMO_ROUTES = routePart(MEMO_FILE, MEMO_KEY, { memos: { list: memos } });

function assemble(routeParts: readonly FoundRoutePart[], contractParts: unknown = CONTRACT_PARTS): Promise<unknown> {
  return callExport("assembleRouter", { base, routeParts, contractParts, ctx: { logger: createNoopLogger(), serviceParts: {} } });
}

/** 逐个调合好的路由里的处理函数：接口名 -> 它返回的 from。 */
async function answersOf(router: unknown, prefix = ""): Promise<Record<string, unknown>> {
  if (typeof router !== "object" || router === null) throw new Error("合出来的不是路由");
  const answers: Record<string, unknown> = {};
  for (const [name, node] of Object.entries(router)) {
    const keyPath = `${prefix}${name}`;
    Object.assign(answers, isProcedure(node) ? { [keyPath]: await call(node, undefined) } : await answersOf(node, `${keyPath}.`));
  }
  return answers;
}

function writeParts(sources: Readonly<Record<string, string>>): string {
  const dir = join(mkdtempSync(join(tmpdir(), "orca-route-parts-")), "api");
  cleanups.push(() => { rmSync(join(dir, ".."), { recursive: true, force: true }); });
  mkdirSync(dir);
  for (const [file, source] of Object.entries(sources)) writeFileSync(join(dir, file), source, "utf8");
  return dir;
}

it("第 1、5 条：小文件里的接口跟旧路由合成一份，同一组里旧的还在，各自调到各自的处理函数；一份小文件都没有时就是旧路由那些", async () => {
  expect(await answersOf(await assemble([MEMO_ROUTES, PROBE_ROUTES]))).toEqual({
    "workGroups.list": { from: "base" }, "workGroups.probe": { from: "probe" }, "workGroups.extra": { from: "extra" },
    "memos.list": { from: "memos" },
  });
  expect(Object.keys(base.workGroups), "传进去的旧路由没被改动").toEqual(["list"]);
  expect(await answersOf(await assemble([], {}))).toEqual({ "workGroups.list": { from: "base" } });
});

// 每行：毛病、登记的路由小文件、报错里必须写到的接口和文件。
const REJECTED: readonly { readonly name: string; readonly routeParts: readonly FoundRoutePart[]; readonly mentions: readonly string[] }[] = ([
  ["整份接口小文件都没有对应的路由小文件", [PROBE_ROUTES], ["memos.list", MEMO_KEY]],
  ["路由小文件漏写其中一个接口", [MEMO_ROUTES, routePart(PROBE_FILE, PROBE_KEY, { workGroups: { probe } })],
    ["workGroups.extra", PROBE_FILE]],
  ["处理函数在对应的接口小文件里没有", [MEMO_ROUTES, routePart(PROBE_FILE, PROBE_KEY, { workGroups: { probe, extra, unknown: extra } })],
    ["workGroups.unknown", PROBE_FILE]],
  ["实现了别的接口小文件里的接口", [MEMO_ROUTES, routePart(PROBE_FILE, PROBE_KEY, { workGroups: { probe, extra }, memos: { list: memos } })],
    ["memos.list", PROBE_FILE]],
  ["实现了旧路由已经有的接口", [MEMO_ROUTES, routePart(PROBE_FILE, PROBE_KEY, { workGroups: { probe, extra, list: extra } })],
    ["workGroups.list", PROBE_FILE]],
  ["两份路由小文件实现同一个接口", [MEMO_ROUTES, PROBE_ROUTES, routePart("second.part.ts", PROBE_KEY, { workGroups: { probe, extra } })],
    ["workGroups.probe", PROBE_FILE, "second.part.ts"]],
  ["同一份里两个处理函数互换了名字（只给主人用的跟免凭证的）", [MEMO_ROUTES, routePart(PROBE_FILE, PROBE_KEY, { workGroups: { probe: extra, extra: probe } })],
    ["workGroups.probe", "workGroups.extra", PROBE_FILE]],
  ["一个接口的处理函数挂到了两个名字上", [MEMO_ROUTES, routePart(PROBE_FILE, PROBE_KEY, { workGroups: { probe, extra: probe } })],
    ["workGroups.extra", PROBE_FILE]],
  ["写明的接口小文件不存在", [MEMO_ROUTES, PROBE_ROUTES, routePart("lost.part.ts", "work-groups/lost", {})],
    ["work-groups/lost", "lost.part.ts"]],
] as const).map(([name, routeParts, mentions]) => ({ name, routeParts, mentions }));

it.each(REJECTED)("第 3 条：$name，当场报错，写明接口和文件", async ({ routeParts, mentions }) => {
  const message = await errorOf(assemble(routeParts));
  expect(mentions.filter((text) => !message.includes(text)), message).toEqual([]);
});

it("第 1 条：loadRouteParts 按路径顺序收齐目录里的 *.part.ts，带上文件名和 defineRoutePart 给的那份；别的文件不收", async () => {
  const source = (key: string): string =>
    `import { defineRoutePart } from ${JSON.stringify(pathToFileURL(ROUTE_PARTS_FILE).href)};\n` +
    `export const part = defineRoutePart({ contractPart: "${key}", build: () => ({}) });\n`;
  const dir = writeParts({
    "b.part.ts": source(PROBE_KEY), "a.part.ts": source(MEMO_KEY),
    "a.part.test.ts": "throw new Error('测试文件不该被加载');\n", "plain.ts": "throw new Error('普通文件不该被加载');\n",
  });

  const found = LoadedSchema.parse(await callExport("loadRouteParts", dir));
  expect(found.map(({ file, part }) => [file, part.contractPart, typeof part.build])).toEqual([
    ["a.part.ts", MEMO_KEY, "function"], ["b.part.ts", PROBE_KEY, "function"],
  ]);
});

it.each([
  { name: "没导出 part", source: "export const notPart = {};\n" },
  { name: "part 没写 contractPart", source: "export const part = { build: () => ({}) };\n" },
  { name: "part 没写 build", source: `export const part = { contractPart: "${PROBE_KEY}" };\n` },
])("第 3 条（设计稿第 5 节）：$name，加载时当场报错，写明文件", async ({ source }) => {
  expect(await errorOf(callExport("loadRouteParts", writeParts({ "bad.part.ts": source })))).toContain("bad.part.ts");
});
