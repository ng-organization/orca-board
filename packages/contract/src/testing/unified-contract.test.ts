// 验收测试：契约合一与全量 OpenAPI 校验。
// 标准1：包入口只对外导出唯一契约 contract（及 CONTRACT_VERSION / CONTRACT_COMMON_SCHEMAS），旧子契约对象与各自
//        *CONTRACT_VERSION 不再导出；validateContractMetadata(contract) 无违规；listContractProcedures(contract) 恰好覆盖
//        全部 45 个接口（含 #940 新增的 quota.forAgent）；contract.events.subscribe 输出接受后台真实推送的看板事件（questions_changed、terminal_upserted）。
// 标准2：后台、看板、命令行直接消费唯一 contract，不再手工拼装或裁切契约。
// 标准3：docs/reference/openapi.json 覆盖全部 43 条路径 / 45 个操作，x-orca-access 与改前一字不差，x-orca-cli 除
//        conversations.{get,listSessions,getOutput} 三处修正为 { exposeToAiCli: false } 外与改前一字不差。
// 标准4：命令行可见接口（exposeToAiCli 或 exposeToOwnerCli 为 true）集合与改前严格一致，保证 orca --help 不变。
// 新接口一律经运行时属性读取：功能未写时测试跑不过，但能过类型检查与 lint，补齐后无需改动。
import { readFileSync, readdirSync, statSync } from "node:fs";
import { join, relative, resolve } from "node:path";
import { getEventIteratorSchemaDetails, isContractProcedure } from "@orpc/contract";
import { expect, it } from "vitest";
import { z } from "zod";
import * as contractExports from "../index.ts";

const REPO_ROOT = resolve(import.meta.dirname, "../../../..");

const ACCESS = {
  owner: { auth: "bearer", allowedIdentities: ["owner"] },
  ownerRole: { auth: "bearer", allowedIdentities: ["owner", "role"] },
  anyCaller: { auth: "bearer", allowedIdentities: ["owner", "role", "standalone_agent"] },
  agentOnly: { auth: "bearer", allowedIdentities: ["role", "standalone_agent"] },
  oneTimeCode: { auth: "one_time_code" },
} as const;

type AccessKey = keyof typeof ACCESS;
type Row = readonly [keyPath: string, method: string, path: string, access: AccessKey, exposeToAiCli: boolean, exposeToOwnerCli?: boolean];

// 全量接口元数据：原 45 个接口 + #988 新增 6 个 alerts 接口 + #1039 新增 board.listRecentErrors + #1056 新增 workGroups.merge + #1098 新增 workGroups.setQueue + #1030 新增 workGroups.waitAll + #1127 新增 workGroups.dispatch 与 workGroups.reportDispatch + #1085 新增 side.start + #1196 新增 3 个 watchdog 接口（共 61 个操作、58 条路径）。
const EXPECTED: readonly Row[] = [
  ["agents.interrupt", "POST", "/agents/{agentId}/interrupt", "owner", false],
  ["agents.launch", "POST", "/agents/launch", "owner", false],
  ["agents.list", "GET", "/agents", "anyCaller", true],
  ["agents.listFiles", "GET", "/agents/{agentId}/files", "owner", false],
  ["agents.listSlashCommands", "GET", "/agents/{agentId}/slash-commands", "owner", false],
  ["agents.markRead", "POST", "/agents/{agentId}/read", "owner", false],
  ["agents.rename", "POST", "/agents/{agentId}/rename", "owner", false],
  ["agents.sendMessage", "POST", "/agents/{agentId}/messages", "owner", false],
  ["agents.uploadImage", "POST", "/agents/{agentId}/images", "owner", false],
  ["alerts.getPushConfig", "GET", "/alerts/push/config", "owner", false],
  ["alerts.reportPresence", "POST", "/alerts/presence", "owner", false],
  ["alerts.rotateVapid", "POST", "/alerts/push/rotate-vapid", "owner", false, true],
  ["alerts.sendTestPush", "POST", "/alerts/push/test", "owner", false],
  ["alerts.subscribePush", "POST", "/alerts/push/subscribe", "owner", false],
  ["alerts.unsubscribePush", "DELETE", "/alerts/push/subscribe", "owner", false],
  ["board.getSettings", "GET", "/board/settings", "owner", false],
  ["board.listRecentErrors", "GET", "/board/recent-errors", "owner", false],
  ["ci.list", "GET", "/ci", "owner", false],
  ["conversations.get", "GET", "/agents/{agentId}/conversation", "anyCaller", false],
  ["conversations.getOutput", "GET", "/agents/{agentId}/conversation/outputs/{outputId}", "anyCaller", false],
  ["conversations.listSessions", "GET", "/agents/{agentId}/conversation/sessions", "anyCaller", false],
  ["conversations.subscribe", "GET", "/agents/{agentId}/conversation/events", "owner", false],
  ["devices.list", "GET", "/devices", "owner", false],
  ["devices.revoke", "DELETE", "/devices/{deviceId}", "owner", false],
  ["events.subscribe", "GET", "/events", "owner", false],
  ["issues.get", "GET", "/projects/{projectId}/issues/{number}", "owner", false],
  ["issues.list", "GET", "/projects/{projectId}/issues", "owner", false],
  ["pairing.create", "POST", "/pairing", "owner", false],
  ["pairing.exchange", "POST", "/pairing/exchange", "oneTimeCode", false],
  ["questions.answer", "POST", "/questions/{questionId}/answer", "owner", false],
  ["questions.cancel", "POST", "/questions/{questionId}/cancel", "agentOnly", true],
  ["questions.list", "GET", "/questions", "owner", false],
  ["questions.register", "POST", "/questions", "agentOnly", true],
  ["questions.wait", "POST", "/questions/{questionId}/wait", "agentOnly", true],
  ["quota.forAgent", "GET", "/quota/agents/{agentId}", "owner", false],
  ["quota.list", "GET", "/quota", "owner", false],
  ["side.start", "POST", "/side/start", "ownerRole", false],
  ["slots.acquire", "POST", "/slots/acquire", "ownerRole", true],
  ["slots.list", "GET", "/slots", "ownerRole", true],
  ["slots.release", "POST", "/slots/release", "ownerRole", true],
  ["terminals.pin", "POST", "/terminals/{terminalId}/pin", "owner", false],
  ["terminals.readScreen", "GET", "/terminals/{terminalId}/screen", "owner", false],
  ["terminals.resizeScreen", "POST", "/terminals/{terminalId}/screen/resize", "owner", false],
  ["terminals.sendScreenInput", "POST", "/terminals/{terminalId}/screen/input", "owner", false],
  ["terminals.watchScreen", "GET", "/terminals/{terminalId}/screen/stream", "owner", false],
  ["watchdog.feedback", "POST", "/watchdog/feedback", "owner", false, true],
  ["watchdog.stats", "GET", "/watchdog/stats", "owner", false, true],
  ["watchdog.status", "GET", "/watchdog/status", "owner", false, true],
  ["workGroups.checkDevice", "POST", "/work-groups/devices/{machine}/check", "ownerRole", true],
  ["workGroups.disband", "POST", "/work-groups/{groupId}/disband", "ownerRole", true],
  ["workGroups.dispatch", "POST", "/work-groups/dispatch", "ownerRole", true],
  ["workGroups.get", "GET", "/work-groups/{groupId}", "ownerRole", true],
  ["workGroups.list", "GET", "/work-groups", "ownerRole", true],
  ["workGroups.merge", "POST", "/work-groups/{groupId}/merge", "ownerRole", true],
  ["workGroups.report", "POST", "/work-groups/{groupId}/report", "ownerRole", true],
  ["workGroups.reportDispatch", "POST", "/work-groups/dispatch/report", "anyCaller", true],
  ["workGroups.setQueue", "POST", "/work-groups/{groupId}/queue", "ownerRole", true],
  ["workGroups.spawn", "POST", "/work-groups/{groupId}/spawn", "ownerRole", true],
  ["workGroups.start", "POST", "/work-groups", "ownerRole", true],
  ["workGroups.wait", "POST", "/work-groups/{groupId}/wait", "ownerRole", true],
  ["workGroups.waitAll", "POST", "/work-groups/wait-all", "ownerRole", true],
];

const CLI_VISIBLE_BEFORE: readonly string[] = [
  "agents.list", "alerts.rotateVapid", "questions.cancel", "questions.register", "questions.wait", "slots.acquire", "slots.list", "slots.release",
  "watchdog.feedback", "watchdog.stats", "watchdog.status",
  "workGroups.checkDevice", "workGroups.disband", "workGroups.dispatch", "workGroups.get", "workGroups.list", "workGroups.merge", "workGroups.report",
  "workGroups.reportDispatch", "workGroups.setQueue", "workGroups.spawn", "workGroups.start", "workGroups.wait", "workGroups.waitAll",
];

const LEGACY_EXPORTS: readonly string[] = [
  "boardSettingsContract", "segment3Contract", "slashCommandsContract", "agentFilesContract", "segment5Contract",
  "ciContract", "issuesContract", "quotaContract", "workGroupsContract", "SEGMENT3_CONTRACT_VERSION",
  "SEGMENT5_CONTRACT_VERSION", "SLASH_COMMANDS_CONTRACT_VERSION", "AGENT_FILES_CONTRACT_VERSION", "CI_CONTRACT_VERSION",
  "ISSUES_CONTRACT_VERSION", "QUOTA_CONTRACT_VERSION",
];

const ProcedureDefSchema = z.looseObject({
  route: z.looseObject({ method: z.string(), path: z.string() }),
  meta: z.looseObject({
    access: z.unknown(),
    cli: z.looseObject({ exposeToAiCli: z.boolean(), exposeToOwnerCli: z.boolean().optional() }),
  }),
});

const OpenApiSpecSchema = z.looseObject({
  info: z.looseObject({ version: z.string() }),
  paths: z.record(z.string(), z.record(z.string(), z.unknown())),
});

const HTTP_METHODS = new Set(["get", "put", "post", "delete", "patch", "head", "options", "trace"]);

function sorted(items: Iterable<string>): string[] {
  return [...items].sort();
}

function expectedMetadata(row: Row): { access: unknown; cli: unknown } {
  return {
    access: ACCESS[row[3]],
    cli: row[5] !== undefined ? { exposeToAiCli: row[4], exposeToOwnerCli: row[5] } : { exposeToAiCli: row[4] },
  };
}

function unifiedProcedures(): { keyPath: string; def: z.infer<typeof ProcedureDefSchema> }[] {
  return contractExports.listContractProcedures(contractExports.baseContract).map((entry) => ({
    keyPath: entry.keyPath,
    def: ProcedureDefSchema.parse(entry.procedure["~orpc"]),
  }));
}

function containsProcedure(value: unknown, depth: number): boolean {
  if (typeof value !== "object" || value === null || depth > 4) return false;
  if (isContractProcedure(value)) return true;
  return Object.values(value).some((child) => containsProcedure(child, depth + 1));
}

function readRepoFile(relativePath: string): string {
  return readFileSync(join(REPO_ROOT, relativePath), "utf8");
}

function listNonTestSources(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const full = join(dir, name);
    if (statSync(full).isDirectory()) return listNonTestSources(full);
    return /\.tsx?$/u.test(name) && !/\.test\.tsx?$/u.test(name) ? [full] : [];
  });
}

function mentions(text: string, identifier: string): boolean {
  return new RegExp(`\\b${identifier}\\b`, "u").test(text);
}

it("标准1：包入口只导出唯一契约 contract（及 CONTRACT_VERSION、CONTRACT_COMMON_SCHEMAS），旧子契约对象与各自 *CONTRACT_VERSION 均不再导出", () => {
  expect(typeof contractExports.contract).toBe("object");
  expect(contractExports.CONTRACT_VERSION).toMatch(/^v1-[0-9a-f]+$/u);
  expect(typeof contractExports.CONTRACT_COMMON_SCHEMAS).toBe("object");
  expect(LEGACY_EXPORTS.filter((name) => name in contractExports), "仍在导出的旧子契约 / 旧版本号").toEqual([]);
  const routerExports = Object.entries(contractExports)
    .filter(([name, value]) => name !== "contractParts" && !isContractProcedure(value) && containsProcedure(value, 0))
    .map(([name]) => name);
  expect(sorted(routerExports), "包入口导出的契约路由对象").toEqual(["baseContract", "contract"]);
  expect(Object.keys(contractExports).filter((name) => /_CONTRACT_VERSION$/u.test(name)), "各自独立的 *CONTRACT_VERSION").toEqual([]);
});

it("标准1：validateContractMetadata(contract) 无违规，listContractProcedures(contract) 恰好是全部 61 个接口", () => {
  expect(contractExports.validateContractMetadata(contractExports.contract)).toEqual([]);
  const keyPaths = contractExports.listContractProcedures(contractExports.baseContract).map((entry) => entry.keyPath);
  expect(EXPECTED).toHaveLength(61);
  expect(sorted(keyPaths)).toEqual(sorted(EXPECTED.map((row) => row[0])));
});

it("标准1：contract 中 61 个接口的 method / path / access / cli 元数据与契约一致", () => {
  const actual = Object.fromEntries(unifiedProcedures().map(({ keyPath, def }) => [
    keyPath, { method: def.route.method, path: def.route.path, access: def.meta.access, cli: def.meta.cli },
  ]));
  const expected = Object.fromEntries(EXPECTED.map((row) => [row[0], { method: row[1], path: row[2], ...expectedMetadata(row) }]));
  expect(actual).toEqual(expected);
});

it("标准1：contract.events.subscribe 输出接受后台真实推送的看板事件（questions_changed、terminal_upserted），拒绝未知事件", async () => {
  const details = getEventIteratorSchemaDetails(contractExports.contract.events.subscribe["~orpc"].outputSchema);
  expect(details, "events.subscribe 输出应为 eventIterator").toBeDefined();
  const projectId = contractExports.deriveRemoteProjectId("https://example.com/org/repo.git") ?? "";
  const serverTime = "2026-12-07T10:10:01.000Z";
  const events: Record<string, unknown> = {
    questions_changed: {
      kind: "questions_changed", seq: 3, serverTime, pendingCount: 1, changeKind: "registered", questionId: "q:aaa111222333",
    },
    terminal_upserted: {
      kind: "terminal_upserted", seq: 4, serverTime, project: { kind: "remote_repo", id: projectId, machineCode: null, name: "repo" },
      terminal: { id: "m1:t9", machineCode: "m1", machineLabel: null, projectId, name: "dev-shell", parentTerminalId: null,
        roleLabel: null, groupLabel: null, title: "zsh", command: "zsh", startedAt: serverTime },
    },
    unknown_kind: { kind: "not_a_board_event", seq: 5, serverTime },
  };
  const accepted: Record<string, boolean> = {};
  for (const [name, event] of Object.entries(events)) {
    const result = await details?.yields["~standard"].validate(event);
    accepted[name] = result !== undefined && result.issues === undefined;
  }
  expect(accepted).toEqual({ questions_changed: true, terminal_upserted: true, unknown_kind: false });
});

it("标准2：后台、看板、命令行不再手工拼装或裁切契约，后台直接 implement(baseContract)、看板直接用 contract 构造 OpenAPILink", () => {
  const forbidden = [
    "serverContract", "serverEventsSubscribeProcedure", "boardClientContract", "boardEventsSubscribeProcedure",
    "resolveSegment5Router", "segment5Contract",
  ];
  const files = [
    "apps/server/src/api/orpc-router.ts", "apps/board/src/shared/api/api-client.ts", "apps/cli/src/shared/client.ts",
    "apps/cli/src/runner.ts", "apps/cli/src/agents/run-command.ts",
  ];
  const offenders = files.flatMap((file) => {
    const text = readRepoFile(file);
    return forbidden.filter((identifier) => mentions(text, identifier)).map((identifier) => `${file}: ${identifier}`);
  });
  expect(offenders, "三端残留的手工拼装").toEqual([]);
  expect(readRepoFile("apps/server/src/api/orpc-router.ts"), "后台应直接 implement(baseContract)").toMatch(/\bimplement\(\s*baseContract\s*\)/u);
  expect(readRepoFile("apps/board/src/shared/api/api-client.ts"), "看板应直接用 contract 构造 OpenAPILink")
    .toMatch(/new\s+OpenAPILink\b(?:<[^>(]*>)?\(\s*contract\s*[,)]/u);
});

it("标准2：命令行 apps/cli/src/ 全部源码中不再出现 resolveSegment5Router 与 segment5Contract 拼装", () => {
  const cliRoot = join(REPO_ROOT, "apps/cli/src");
  const offenders = listNonTestSources(cliRoot).flatMap((file) => {
    const text = readFileSync(file, "utf8");
    return ["resolveSegment5Router", "segment5Contract"]
      .filter((identifier) => mentions(text, identifier))
      .map((identifier) => `${relative(REPO_ROOT, file)}: ${identifier}`);
  });
  expect(offenders).toEqual([]);
});

function readOpenApiSpec(): z.infer<typeof OpenApiSpecSchema> {
  return contractExports.parseJson(readRepoFile("docs/reference/openapi.json"), OpenApiSpecSchema);
}

function listSpecOperations(spec: z.infer<typeof OpenApiSpecSchema>): { key: string; operation: unknown }[] {
  return Object.entries(spec.paths).flatMap(([path, item]) => Object.entries(item)
    .filter(([method]) => HTTP_METHODS.has(method))
    .map(([method, operation]) => ({ key: `${method.toUpperCase()} ${path}`, operation })));
}

it("标准3：docs/reference/openapi.json 按当前 contract 生成，精确覆盖全部 58 条路径、61 个操作", () => {
  const spec = readOpenApiSpec();
  expect(spec.info.version).toBe(contractExports.computeContractVersion(contractExports.baseContract));
  expect(sorted(Object.keys(spec.paths))).toEqual(sorted(new Set(EXPECTED.map((row) => row[2]))));
  expect(sorted(new Set(EXPECTED.map((row) => row[2])))).toHaveLength(58);
  expect(sorted(listSpecOperations(spec).map((entry) => entry.key))).toEqual(sorted(EXPECTED.map((row) => `${row[1]} ${row[2]}`)));
});

it("标准3：openapi.json 每个操作的 x-orca-access 与改前一字不差，x-orca-cli 仅 conversations 三处修正为 { exposeToAiCli: false }", () => {
  const OperationMetaSchema = z.looseObject({ "x-orca-access": z.unknown(), "x-orca-cli": z.unknown() });
  const operations = new Map(listSpecOperations(readOpenApiSpec()).map((entry) => [entry.key, entry.operation]));
  const actual = Object.fromEntries(EXPECTED.map((row) => {
    const parsed = OperationMetaSchema.safeParse(operations.get(`${row[1]} ${row[2]}`));
    return [row[0], parsed.success ? { access: parsed.data["x-orca-access"], cli: parsed.data["x-orca-cli"] } : "<missing>"];
  }));
  const expected = Object.fromEntries(EXPECTED.map((row) => [row[0], expectedMetadata(row)]));
  expect(actual).toEqual(expected);
});

it("标准4：contract 中命令行可见（exposeToAiCli 或 exposeToOwnerCli 为 true）的接口集合与当前 24 个严格一致", () => {
  const visible = unifiedProcedures()
    .filter(({ def }) => def.meta.cli.exposeToAiCli || def.meta.cli.exposeToOwnerCli === true)
    .map(({ keyPath }) => keyPath);
  expect(CLI_VISIBLE_BEFORE).toHaveLength(24);
  expect(sorted(visible)).toEqual(sorted(CLI_VISIBLE_BEFORE));
});
