// 验收测试：#805（#746 M1b-2）标准 1——工作组与名额共享契约：packages/contract/src/work-groups/ 定义、index.ts 导出，
// oRPC 接口遵循 defineProcedure / access / cli 元数据并同步进 docs/reference/openapi.json，目录内零 node:* 依赖。
// 新符号用命名空间反射读取：功能未写时测试跑不过但能过类型检查与 lint，补齐导出后无需改动。
import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import { join, resolve } from "node:path";
import { expect, it } from "vitest";
import { z } from "zod";
import * as contractNamespace from "../index.ts";

type UnknownRecord = Readonly<Record<string, unknown>>;

const REPO_ROOT = resolve(import.meta.dirname, "../../../..");
const WORK_GROUPS_DIR = resolve(import.meta.dirname, "../work-groups");
// #855（M1c-2）起新增 workGroups.checkDevice 与 workGroups.spawn；#1056 新增 workGroups.merge；#1098 新增 workGroups.setQueue；#1030 新增 workGroups.waitAll；#1127 新增 workGroups.dispatch 与 workGroups.reportDispatch，共 16 个接口。
const EXPECTED_ROUTES: readonly { readonly keyPath: string; readonly method: string; readonly path: string }[] = [
  { keyPath: "slots.acquire", method: "POST", path: "/slots/acquire" },
  { keyPath: "slots.list", method: "GET", path: "/slots" },
  { keyPath: "slots.release", method: "POST", path: "/slots/release" },
  { keyPath: "workGroups.checkDevice", method: "POST", path: "/work-groups/devices/{machine}/check" },
  { keyPath: "workGroups.disband", method: "POST", path: "/work-groups/{groupId}/disband" },
  { keyPath: "workGroups.dispatch", method: "POST", path: "/work-groups/dispatch" },
  { keyPath: "workGroups.get", method: "GET", path: "/work-groups/{groupId}" },
  { keyPath: "workGroups.list", method: "GET", path: "/work-groups" },
  { keyPath: "workGroups.merge", method: "POST", path: "/work-groups/{groupId}/merge" },
  { keyPath: "workGroups.report", method: "POST", path: "/work-groups/{groupId}/report" },
  { keyPath: "workGroups.reportDispatch", method: "POST", path: "/work-groups/dispatch/report" },
  { keyPath: "workGroups.setQueue", method: "POST", path: "/work-groups/{groupId}/queue" },
  { keyPath: "workGroups.spawn", method: "POST", path: "/work-groups/{groupId}/spawn" },
  { keyPath: "workGroups.start", method: "POST", path: "/work-groups" },
  { keyPath: "workGroups.wait", method: "POST", path: "/work-groups/{groupId}/wait" },
  { keyPath: "workGroups.waitAll", method: "POST", path: "/work-groups/wait-all" },
];
const PRE_EXISTING_SCHEMAS: ReadonlySet<string> = new Set([
  "AccountSlotSchema", "IssueWorkGroupAgentSchema", "IssueWorkGroupSchema", "OrcaWorkGroupLabelSchema",
  "WorkGroupIdSchema", "WorkGroupRoleIdSchema", "WorkGroupRoleIdentitySchema",
]);

function isRecord(value: unknown): value is UnknownRecord {
  return typeof value === "object" && value !== null;
}

function isContractRouter(value: unknown): value is contractNamespace.AnyContractRouter {
  return isRecord(value);
}

function readPath(value: unknown, keys: readonly string[]): unknown {
  return keys.reduce<unknown>((node, key) => (isRecord(node) ? node[key] : undefined), value);
}

/** 旧的大文件（baseContract）里，工作组与名额相关的接口（按 keyPath）；小文件里的接口在自己旁边测。 */
function workGroupProcedures(): ReadonlyMap<string, unknown> {
  const found = new Map<string, unknown>();
  for (const [name, value] of Object.entries(contractNamespace)) {
    if (name !== "baseContract" || !isContractRouter(value)) continue;
    for (const entry of contractNamespace.listContractProcedures(value)) {
      if (/^(?:workGroups|slots)\./u.test(entry.keyPath)) found.set(entry.keyPath, entry.procedure);
    }
  }
  return found;
}

function workGroupRouters(): readonly contractNamespace.AnyContractRouter[] {
  return Object.entries(contractNamespace)
    .filter(([name, value]) => /contract$/iu.test(name) && (readPath(value, ["workGroups"]) !== undefined || readPath(value, ["slots"]) !== undefined))
    .flatMap(([, value]) => (isContractRouter(value) ? [value] : []));
}

function listTsFiles(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const full = join(dir, name);
    if (statSync(full).isDirectory()) return listTsFiles(full);
    return /\.tsx?$/u.test(name) ? [full] : [];
  });
}

it("#805 标准1：@orca-board/contract 导出工作组与名额全部接口（#1056 + #1098 + #1030 + #1127 起 16 个），方法与路径照约定", () => {
  const procedures = workGroupProcedures();
  const routes = [...procedures.entries()]
    .map(([keyPath, procedure]) => ({ keyPath, ...z.looseObject({ method: z.string(), path: z.string() }).parse(readPath(procedure, ["~orpc", "route"])) }))
    .map(({ keyPath, method, path }) => ({ keyPath, method, path }))
    .sort((a, b) => a.keyPath.localeCompare(b.keyPath));
  expect(routes).toEqual(EXPECTED_ROUTES);
});

it("#805 标准1：工作组与名额接口都走 defineProcedure 元数据——bearer 鉴权、交办人可调、带 cli 元数据，validateContractMetadata 无违规", () => {
  const routers = workGroupRouters();
  expect(routers.length, "应导出含 workGroups / slots 的契约路由").toBeGreaterThan(0);
  for (const router of routers) expect(contractNamespace.validateContractMetadata(router)).toEqual([]);
  const procedures = workGroupProcedures();
  expect([...procedures.keys()].sort()).toEqual(EXPECTED_ROUTES.map((r) => r.keyPath));
  for (const [keyPath, procedure] of procedures) {
    const meta = readPath(procedure, ["~orpc", "meta"]);
    expect(readPath(meta, ["access", "auth"]), keyPath).toBe("bearer");
    expect(readPath(meta, ["access", "allowedIdentities"]), keyPath).toEqual(expect.arrayContaining(["owner"]));
    expect(typeof readPath(meta, ["cli", "exposeToAiCli"]), keyPath).toBe("boolean");
  }
});

it("#805 标准1：index.ts 导出新的工作组与名额 Schema", () => {
  const schemaNames = Object.entries(contractNamespace)
    .filter(([name, value]) => name.endsWith("Schema") && value instanceof z.ZodType && !PRE_EXISTING_SCHEMAS.has(name))
    .map(([name]) => name);
  expect(schemaNames.filter((name) => /Slot/u.test(name)), "名额 Schema").not.toEqual([]);
  expect(schemaNames.filter((name) => /WorkGroup/u.test(name)), "工作组 Schema").not.toEqual([]);
});

it("#805 标准1：docs/reference/openapi.json 已同步全部工作组与名额接口", () => {
  const spec = contractNamespace.parseJson(readFileSync(join(REPO_ROOT, "docs/reference/openapi.json"), "utf8"), z.unknown());
  const missing = EXPECTED_ROUTES.filter((route) => readPath(spec, ["paths", route.path, route.method.toLowerCase()]) === undefined)
    .map((route) => `${route.method} ${route.path}`);
  expect(missing).toEqual([]);
});

it("#805 标准1：契约定义放在 packages/contract/src/work-groups/，且该目录零 node:* 依赖", () => {
  expect(existsSync(WORK_GROUPS_DIR), "packages/contract/src/work-groups/ 应存在").toBe(true);
  const sources = existsSync(WORK_GROUPS_DIR) ? listTsFiles(WORK_GROUPS_DIR).filter((file) => !/\.test\.tsx?$/u.test(file)) : [];
  expect(sources.length).toBeGreaterThan(0);
  const offenders = sources.filter((file) => /(?:from\s+|import\s*\(\s*|require\s*\(\s*)["']node:/u.test(readFileSync(file, "utf8")));
  expect(offenders).toEqual([]);
});

it("旧花名册缺失可选字段并含未知 fallback 跳过原因码时仍可读取", () => {
  const parsed = contractNamespace.WorkGroupMemberRecordSchema.safeParse({
    terminalId: "m1:t1",
    address: "m1:t1",
    role: "worker",
    deliveredReportSeq: 0,
    fallbackSelection: {
      selected: null,
      skipped: [{ candidate: "alt", reason: "future_unknown_skip_reason" }],
    },
  });
  expect(parsed.success).toBe(true);
});

