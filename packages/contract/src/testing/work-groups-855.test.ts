// 验收测试：#855（#746 M1c-2）标准 1——派角色与设备核对契约：workGroups.spawn、workGroups.checkDevice 注册进主契约
// 与 docs/reference/openapi.json，元数据照约定；worktree 登记带路径、解散可 force 并回 worktree 清理摘要；
// packages/contract/src/work-groups/ 零 node:* 依赖。
// 新接口的 Schema 一律经主契约路由的运行时属性读取：功能未写时测试跑不过，但能过类型检查与 lint，补齐后无需改动。
//
// 约定的请求体（与 #805 接口同一套驼峰风格；路径参数并入输入）：
// - spawn：{ groupId, role, machine?, name?, ticket?, prompt?, worktree?: { originUrl, repoPath, worktreePath, branch, baseRef? },
//   slotScopes? }，严格校验，不收任何绕过开关；返回里有 degradedToSameVendor 与可选 warning。
// - checkDevice：{ machine }；返回 { ok, machine, checks: [{ id, status, message, fix? }], message? }。
// - disband：{ groupId, force? }（缺省 false）；返回多一项 worktrees: [{ machineCode, worktreePath, status }]。
import { readFileSync, readdirSync, statSync } from "node:fs";
import { join, resolve } from "node:path";
import { expect, it } from "vitest";
import { z } from "zod";
import * as contractNamespace from "../index.ts";

type UnknownRecord = Readonly<Record<string, unknown>>;

const REPO_ROOT = resolve(import.meta.dirname, "../../../..");
const WORK_GROUPS_DIR = resolve(import.meta.dirname, "../work-groups");
const GROUP_ID = "wg-855-a1b2c3";
const NEW_ROUTES = [
  { keyPath: "workGroups.checkDevice", path: "/work-groups/devices/{machine}/check", roleScope: "bound_project" },
  { keyPath: "workGroups.spawn", path: "/work-groups/{groupId}/spawn", roleScope: "bound_work_group" },
] as const;
const WORKTREE = {
  originUrl: "https://example.com/org/repo.git", repoPath: "/srv/orca/repos/repo",
  worktreePath: "/srv/orca/worktrees/wg-855-a", branch: "feat/855-a", baseRef: "origin/main",
};
const FULL_SPAWN = {
  groupId: GROUP_ID, role: "worker", machine: "box2", name: "wk-855", ticket: 855,
  prompt: "Implement step 1 of issue 855.", worktree: WORKTREE, slotScopes: ["project:repo:0123456789abcdef"],
};
const BYPASS_FLAGS: readonly string[] = ["skipPreflight", "force", "skipModelCheck", "allowSameVendor", "parent", "bypassChecks"];

function isRecord(value: unknown): value is UnknownRecord {
  return typeof value === "object" && value !== null;
}

function isZodSchema(value: unknown): value is z.ZodType {
  return value instanceof z.ZodType;
}

function readPath(value: unknown, keys: readonly string[]): unknown {
  return keys.reduce<unknown>((node, key) => (isRecord(node) ? node[key] : undefined), value);
}

function mainProcedure(keyPath: string): unknown {
  return contractNamespace.listContractProcedures(contractNamespace.contract).find((entry) => entry.keyPath === keyPath)?.procedure;
}

function procedureSchema(keyPath: string, which: "inputSchema" | "outputSchema"): z.ZodType {
  const schema = readPath(mainProcedure(keyPath), ["~orpc", which]);
  if (!isZodSchema(schema)) throw new Error(`${keyPath} has no zod ${which} in the main contract`);
  return schema;
}

/** 输出 Schema 顶层字段名（经 JSON Schema 读，不绑 z.object / strictObject 的具体写法）。 */
function topLevelKeys(schema: z.ZodType): readonly string[] {
  const properties = readPath(z.toJSONSchema(schema, { io: "output", unrepresentable: "any" }), ["properties"]);
  return isRecord(properties) ? Object.keys(properties).sort() : [];
}

function listTsSources(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const full = join(dir, name);
    if (statSync(full).isDirectory()) return listTsSources(full);
    return /\.tsx?$/u.test(name) && !/\.test\.tsx?$/u.test(name) ? [full] : [];
  });
}

it("#855 标准1：主契约注册 workGroups.spawn 与 workGroups.checkDevice（都是 POST、路径照约定），契约目录仍零 node:* 依赖", () => {
  const routes = NEW_ROUTES.map((route) => {
    const declared = z.looseObject({ method: z.string(), path: z.string() }).safeParse(readPath(mainProcedure(route.keyPath), ["~orpc", "route"]));
    return { keyPath: route.keyPath, route: declared.success ? `${declared.data.method} ${declared.data.path}` : "<missing>" };
  });
  expect(routes).toEqual(NEW_ROUTES.map((route) => ({ keyPath: route.keyPath, route: `POST ${route.path}` })));
  const sources = listTsSources(WORK_GROUPS_DIR);
  expect(sources.length).toBeGreaterThan(0);
  const offenders = sources.filter((file) => /(?:from\s+|import\s*\(\s*|require\s*\(\s*)["']node:/u.test(readFileSync(file, "utf8")));
  expect(offenders, "packages/contract/src/work-groups/ 不得引入 node:*").toEqual([]);
});

it("#855 标准1：两个新接口走 bearer、交办人与角色可调；spawn 限本组、checkDevice 限本项目；带 cli 元数据，主契约元数据无违规", () => {
  expect(contractNamespace.validateContractMetadata(contractNamespace.contract)).toEqual([]);
  const metas = NEW_ROUTES.map((route) => {
    const meta = readPath(mainProcedure(route.keyPath), ["~orpc", "meta"]);
    return {
      keyPath: route.keyPath,
      auth: readPath(meta, ["access", "auth"]),
      identities: readPath(meta, ["access", "allowedIdentities"]),
      scope: readPath(meta, ["scope"]),
      cli: typeof readPath(meta, ["cli", "exposeToAiCli"]),
    };
  });
  expect(metas).toEqual(NEW_ROUTES.map((route) => ({
    keyPath: route.keyPath, auth: "bearer", identities: ["owner", "role"],
    scope: { owner: "all", role: route.roleScope }, cli: "boolean",
  })));
});

it("#855 标准1：docs/reference/openapi.json 已同步两个新接口的 POST", () => {
  const spec = contractNamespace.parseJson(readFileSync(join(REPO_ROOT, "docs/reference/openapi.json"), "utf8"), z.unknown());
  const missing = NEW_ROUTES.filter((route) => readPath(spec, ["paths", route.path, "post"]) === undefined).map((route) => route.path);
  expect(missing).toEqual([]);
});

it("#855 标准1：spawn 请求体严格——收约定字段，任何绕过预检 / 模型 / 厂商核对或指定 parent 的开关都拒", () => {
  const input = procedureSchema("workGroups.spawn", "inputSchema");
  expect(input.safeParse(FULL_SPAWN).success, "完整请求体应通过").toBe(true);
  expect(input.safeParse({ groupId: GROUP_ID, role: "worker" }).success, "只给 role 也应通过").toBe(true);
  const accepted = BYPASS_FLAGS.filter((flag) => input.safeParse({ ...FULL_SPAWN, [flag]: true }).success);
  expect(accepted, "这些未知字段 / 绕过开关不该被接受").toEqual([]);
  expect(input.safeParse({ ...FULL_SPAWN, worktree: { ...WORKTREE, force: true } }).success, "worktree 也严格校验").toBe(false);
  expect(input.safeParse({ ...FULL_SPAWN, ticket: "855" }).success, "ticket 是整数工单号").toBe(false);
});

it("#855 标准1：spawn 返回带 degradedToSameVendor 与 warning；checkDevice 收 { machine }、返回 ok 与逐项 checks", () => {
  expect(topLevelKeys(procedureSchema("workGroups.spawn", "outputSchema"))).toEqual(expect.arrayContaining(["degradedToSameVendor", "warning"]));
  const checkInput = procedureSchema("workGroups.checkDevice", "inputSchema");
  expect(checkInput.safeParse({ machine: "box2" }).success).toBe(true);
  expect(checkInput.safeParse({ machine: "box2", skipChecks: true }).success, "设备核对也不收绕过开关").toBe(false);
  expect(topLevelKeys(procedureSchema("workGroups.checkDevice", "outputSchema"))).toEqual(expect.arrayContaining(["checks", "machine", "ok"]));
});

it("#855 标准1：WorkGroupWorktreeRecordSchema 增加可选 repoPath / worktreePath，旧登记照样有效", () => {
  const schema = contractNamespace.WorkGroupWorktreeRecordSchema;
  expect(schema.safeParse({ machineCode: "m2", branch: "feat/855-a" }).success).toBe(true);
  const withPaths = { machineCode: "m2", branch: "feat/855-a", repoPath: WORKTREE.repoPath, worktreePath: WORKTREE.worktreePath };
  expect(schema.safeParse(withPaths).success, "带 repoPath / worktreePath 的登记应通过").toBe(true);
  expect(schema.safeParse({ ...withPaths, repoPath: "" }).success, "路径不能为空串").toBe(false);
});

it("#855 标准1：DisbandWorkGroupInputSchema 增加可选 force（缺省 false）；DisbandWorkGroupOutputSchema 带 worktrees 清理摘要", () => {
  const input = contractNamespace.DisbandWorkGroupInputSchema;
  const defaulted = z.looseObject({ force: z.boolean().optional() }).parse(input.parse({ groupId: GROUP_ID }));
  expect(defaulted.force ?? false).toBe(false);
  expect(z.looseObject({ force: z.boolean() }).parse(input.parse({ groupId: GROUP_ID, force: true })).force).toBe(true);
  expect(input.safeParse({ groupId: GROUP_ID, force: "yes" }).success).toBe(false);
  const output = contractNamespace.DisbandWorkGroupOutputSchema;
  const base = { groupId: GROUP_ID, disbanded: true, stoppedMembers: ["m2:t5"], releasedHolders: [] };
  const summary = ["removed", "dirty_preserved", "already_absent"].map((status) => ({ machineCode: "m2", worktreePath: WORKTREE.worktreePath, status }));
  expect(output.safeParse({ ...base, worktrees: summary }).success, "清理摘要的三种结果都应通过").toBe(true);
  expect(output.safeParse({ ...base, worktrees: [{ ...summary[0], status: "deleted" }] }).success, "status 只认 #819 的三种").toBe(false);
});
