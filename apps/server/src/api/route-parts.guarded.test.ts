// build(ctx) 拿到的 guarded 带着身份检查，serviceParts 是传进来的那份；处理函数没写完、build 抛错时报错写明文件；子文件夹里的小文件也收；
// 核对处理函数实现的是哪个接口，靠的是 oRPC 把契约里的 route、meta 原样带过去。
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CONTRACT_VERSION, defineProcedure, type AnyContractRouter } from "@orca-board/contract";
import { call, isProcedure, type AnyProcedure, type ImplementerInternalWithMiddlewares } from "@orpc/server";
import { expect, expectTypeOf, it, onTestFinished } from "vitest";
import { z } from "zod";
import { createNoopLogger } from "../adapters/logger.ts";
import { createSqliteStore } from "../adapters/sqlite-store.ts";
import { createAuthService } from "../service/auth-service.ts";
import type { ServicePartDeps } from "../service/service-parts.ts";
import type { RequestContext, ResolvedAuthContext } from "./orpc-shared.ts";
import { assembleRouter, loadRouteParts, type FoundRoutePart, type RoutePartServices } from "./route-parts.ts";

const PART_KEY = "work-groups/probe";
const PART_FILE = "probe.part.ts";
const contract = {
  probe: defineProcedure({
    method: "GET", path: "/probe", summary: "Probe", description: "Probe", tags: ["work_groups"],
    access: { auth: "bearer", allowedIdentities: ["owner"] }, cli: { exposeToAiCli: false },
  }).output(z.strictObject({ caller: z.string(), service: z.string() })),
};
const ImplementerSchema = z.custom<ImplementerInternalWithMiddlewares<typeof contract, RequestContext, RequestContext & ResolvedAuthContext>>();

function setup(build: FoundRoutePart["part"]["build"]) {
  const logger = createNoopLogger();
  const authService = createAuthService({ store: createSqliteStore({ dbFile: ":memory:", backupsDir: "" }), logger, credentialFileStore: null, ownerTokenOverride: null });
  const ctx = z.custom<RoutePartServices>().parse({ authService, logger, serviceParts: { greeter: "hello" } });
  const assemble = (): unknown => assembleRouter({
    base: {}, routeParts: [{ file: PART_FILE, part: { contractPart: PART_KEY, build } }],
    contractParts: { [PART_KEY]: { contract } satisfies { contract: AnyContractRouter } }, ctx,
  });
  return { authService, assemble };
}

function probeOf(router: unknown): AnyProcedure {
  const probe: unknown = Reflect.get(Object(router), "probe");
  if (!isProcedure(probe)) throw new Error("合出来的路由里没有 probe");
  return probe;
}

const requestContext = (token?: string): RequestContext => ({
  contractVersionHeader: CONTRACT_VERSION, authorizationHeader: token === undefined ? undefined : `Bearer ${token}`,
  lastEventIdHeader: undefined, signal: undefined,
});

it("guarded 的处理函数：没带凭证被拦下，带了就拿得到身份和小文件里的服务", async () => {
  const { authService, assemble } = setup(({ guarded, serviceParts }) => ({
    probe: ImplementerSchema.parse(guarded).probe.handler(({ context }) => ({
      caller: context.identity?.kind ?? "", service: String(Reflect.get(serviceParts, "greeter")),
    })),
  }));
  const probe = probeOf(assemble());

  await expect(call(probe, undefined, { context: requestContext() })).rejects.toMatchObject({ code: "UNAUTHORIZED", status: 401 });
  expect(await call(probe, undefined, { context: requestContext(authService.ensureOwnerToken()) })).toEqual({ caller: "owner", service: "hello" });
});

it.each<{ readonly name: string; readonly build: FoundRoutePart["part"]["build"]; readonly mentions: string }>([
  { name: "忘了接 .handler(...)", build: ({ guarded }) => ({ probe: ImplementerSchema.parse(guarded).probe }), mentions: `"probe"` },
  { name: "build 自己抛错", build: () => { throw new Error("build-boom"); }, mentions: "build-boom" },
])("$name：报错写明文件和原因", ({ build, mentions }) => {
  const { assemble } = setup(build);
  expect(assemble).toThrow(PART_FILE);
  expect(assemble).toThrow(mentions);
});

it("githubCli 只给服务小文件，路由小文件的类型里没有：处理函数该走服务", () => {
  expectTypeOf<ServicePartDeps>().toHaveProperty("githubCli");
  expectTypeOf<RoutePartServices>().not.toHaveProperty("githubCli");
  expect.assertions(0);
});

it("子文件夹里的路由小文件也收，按路径排序", async () => {
  const dir = mkdtempSync(join(tmpdir(), "orca-route-parts-deep-"));
  onTestFinished(() => { rmSync(dir, { recursive: true, force: true }); });
  mkdirSync(join(dir, "a/deep"), { recursive: true });
  const source = `export const part = { contractPart: "${PART_KEY}", build: () => ({}) };\n`;
  writeFileSync(join(dir, "b.part.ts"), source, "utf8");
  writeFileSync(join(dir, "a/deep/x.part.ts"), source, "utf8");

  expect((await loadRouteParts(dir)).map((found) => found.file)).toEqual(["a/deep/x.part.ts", "b.part.ts"]);
});

it("oRPC 把契约接口的 route 和 meta 对象原样带给处理函数，包一层 guarded.router(...) 也一样；升级后变了这里会红", () => {
  const { assemble } = setup(({ guarded }) => {
    const implementer = ImplementerSchema.parse(guarded);
    return implementer.router({ probe: implementer.probe.handler(() => ({ caller: "", service: "" })) });
  });
  const declared = contract.probe["~orpc"];
  const handler = probeOf(assemble())["~orpc"];

  expect(declared.route.path).toBe("/probe");
  expect(declared.meta.access).toBeDefined();
  expect(handler.route).toBe(declared.route);
  expect(handler.meta).toBe(declared.meta);
});
