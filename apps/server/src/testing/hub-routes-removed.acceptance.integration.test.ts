// #342 验收预写：第 2 条（接口）。#342 = 308-2 删中枢、快车道、合入门和中枢边界检查。
// 主干 9c576d1 上 owner-role-spawn-route 挂的旧中枢 roles.* 接口仍为已删除（照 packages/contract/src/hub/ 里 segment7Contract.roles 的定义抄下来写死）：
//   roles.list  GET  /roles
//   roles.spawn POST /roles/spawn
//   roles.stop  POST /roles/{roleInstanceId}/stop
// 做完后用交办人凭证请求这些路径，后台应回「没有这个接口」（404，code = NOT_FOUND，跟其它不存在的路径一样）。
// 原清单里的 quota.list（GET /quota）及 OpenAPI 禁令中的 /quota 路径与 "quota" 标签已依决定第 95 条② / ADR 0027（#738 / #806）作为独立额度接口重建，因此移出本文件的已删除接口清单与旧中枢 OpenAPI 禁令（#806 / #928，配合 #917）；其余旧中枢禁令与 HUB_SCHEMA_NAMES 全部原样保留。
// 另查 docs/reference/openapi.json：没有这些接口，也没有旧中枢专属的接口和定义（名字照主干 segment7Contract 抄下来写死）。
// 原清单里的 /work-groups* 路径、"work-groups" 标签与 WorkGroup* Schema 已按 ADR 0026（#746 / #791 / #805）重建为非中枢工作组契约与接口，因此移出禁令清单（#820）；旧中枢专属的 /work-groups/{id}/plan 与 /scope 路径仍保留在 HUB_PATH_RE 中禁止。
// 「重新生成」由 tools/testing/boundary-rules/hub-removal.acceptance.integration.test.ts 里第 2 条那项核对。
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { CONTRACT_VERSION, CONTRACT_VERSION_HEADER, parseJson } from "@orca-board/contract";
import { afterEach, expect, it } from "vitest";
import { z } from "zod";
import { API_PREFIX, startServer, type RunningServer } from "../index.ts";

const REPO_ROOT = resolve(import.meta.dirname, "../../../..");

const REMOVED_ROUTES = [
  { procedure: "roles.list", method: "GET", path: "/roles" },
  { procedure: "roles.spawn", method: "POST", path: "/roles/spawn" },
  { procedure: "roles.stop", method: "POST", path: "/roles/rol:acceptance342/stop" },
] as const;

// 主干 segment7Contract 的旧中枢专属路径前缀（中枢、角色、对接档案、合议审查；#805 非中枢 work-groups 路径按 ADR 0026 放行，仅保留旧中枢专属的 plan/scope 禁令，见 #820；/quota 路径与 "quota" 标签已依决定第 95 条② / ADR 0027 / #806 重建并移出旧中枢 OpenAPI 禁令，配合 #917，见 #928）。
const HUB_PATH_RE = /^\/(?:roles|role-questions|role-reports)(?:\/|$)|\/liaison(?:\/|$)|\/panel-review|^\/work-groups\/[^/]+\/(?:plan|scope)(?:\/|$)/u;
const HUB_TAGS = ["roles", "role-questions", "role-reports", "liaison", "panel-reviews"];
// 主干 SEGMENT7_COMMON_SCHEMAS 的旧中枢专属名字（WorkGroup* 5 项已按 ADR 0026 移出，见 #820）。
const HUB_SCHEMA_NAMES = [
  "HubAlert", "FrozenScope", "DecidePlanInput", "DecidePlanOutput", "RequestScopeChangeInput", "RequestScopeChangeOutput",
  "DecideScopeChangeInput", "DecideScopeChangeOutput", "RoleInstance", "ListRolesInput", "ListRolesOutput",
  "SpawnRoleInput", "SpawnRoleOutput", "StopRoleInput", "StopRoleOutput", "RoleQuestion", "ListRoleQuestionsInput",
  "ListRoleQuestionsOutput", "AskRoleQuestionInput", "AskRoleQuestionOutput", "AnswerRoleQuestionInput",
  "AnswerRoleQuestionOutput", "RoleReportRecord", "SubmitRoleReportInput", "SubmitRoleReportOutput",
  "ListRoleReportsInput", "ListRoleReportsOutput", "LiaisonNote", "ProjectDossier", "GetLiaisonDossierInput",
  "UpsertLiaisonNoteInput", "UpsertLiaisonNoteOutput", "DeleteLiaisonNoteInput", "DeleteLiaisonNoteOutput",
  "ProviderQuotaPool", "ListQuotaInput", "ListQuotaOutput", "PanelReview", "GetPanelReviewInput",
  "GetPanelReviewOutput", "DecidePanelDivergencesInput", "DecidePanelDivergencesOutput", "Segment7BoardEvent",
  "WakeRule", "WakeRuleTable",
];

const tempDirs: string[] = [];

afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function writeFakeHc(dir: string): string {
  const binPath = join(dir, "fake-hc");
  const script = [
    "#!/usr/bin/env node",
    'import { createInterface } from "node:readline";',
    "const rl = createInterface({ input: process.stdin });",
    "let subscribed = false;",
    "rl.on('line', (line) => {",
    "  if (!line.trim() || subscribed) return;",
    "  const { id, method } = JSON.parse(line);",
    "  if (method === 'events.subscribe') { subscribed = true; process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id, result: { seq: 1, terminals: [] } }) + '\\n'); }",
    "  else if (method === 'hello') process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id, result: { core: { id: 'local-core', name: 'local-host' } } }) + '\\n');",
    "  else if (method === 'terminal.list') process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id, result: { terminals: [], hidden_finished: 0, machines: [] } }) + '\\n');",
    "  else if (method === 'machine.list') process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id, result: { machines: [] } }) + '\\n');",
    "});",
  ].join("\n");
  writeFileSync(binPath, `${script}\n`, { encoding: "utf8", mode: 0o755 });
  chmodSync(binPath, 0o755);
  return binPath;
}

async function startIsolatedServer(): Promise<RunningServer> {
  const root = mkdtempSync(join(tmpdir(), "orca-342-routes-"));
  tempDirs.push(root);
  const env = {
    ORCA_HOME: join(root, "orca-home"),
    ORCA_PORT: "0",
    ORCA_HC_BIN: writeFakeHc(root),
    HC_SESSION: "orca-342-acceptance-isolated",
  };
  return startServer({ configOptions: { env } });
}

async function request(server: RunningServer, method: string, path: string): Promise<{ status: number; code: string | null }> {
  const res = await fetch(`${server.baseUrl}${API_PREFIX}${path}`, {
    method,
    headers: {
      [CONTRACT_VERSION_HEADER]: CONTRACT_VERSION,
      authorization: `Bearer ${server.ownerToken}`,
      ...(method === "POST" ? { "content-type": "application/json" } : {}),
    },
    ...(method === "POST" ? { body: JSON.stringify({}) } : {}),
  });
  const body = parseJson(await res.text(), z.unknown());
  const withCode = z.object({ code: z.string() }).safeParse(body);
  return { status: res.status, code: withCode.success ? withCode.data.code : null };
}

it("criterion 2: roles.* (owner-role-spawn-route on main) answer 'no such endpoint' (404 NOT_FOUND), with the owner's credential; quota.list (GET /quota) removed after rebuild per decision 95② and ADR 0027 (#738)", async () => {
  const server = await startIsolatedServer();
  try {
    const control = await request(server, "GET", "/agents");
    expect(control.status, "前提：同一个凭证请求现有接口应成功").toBe(200);
    const outcomes: Record<string, { status: number; code: string | null }> = {};
    for (const route of REMOVED_ROUTES) {
      outcomes[`${route.procedure} ${route.method} ${route.path}`] = await request(server, route.method, route.path);
    }
    expect(outcomes).toEqual(
      Object.fromEntries(REMOVED_ROUTES.map((route) => [`${route.procedure} ${route.method} ${route.path}`, { status: 404, code: "NOT_FOUND" }])),
    );
  } finally {
    await server.stop();
  }
});

const OpenApiSchema = z.object({
  paths: z.record(z.string(), z.record(z.string(), z.unknown())),
  components: z.object({ schemas: z.record(z.string(), z.unknown()).optional() }).optional(),
});
const OperationTagsSchema = z.object({ tags: z.array(z.string()).optional() });

it("criterion 2: docs/reference/openapi.json has none of these endpoints and no hub-only endpoints/definitions (work-groups removed per ADR 0026 #820; /quota path and quota tag removed per decision 95② / ADR 0027 / #806 for #917, #928; other hub bans and HUB_SCHEMA_NAMES kept as-is)", () => {
  const spec = parseJson(readFileSync(join(REPO_ROOT, "docs/reference/openapi.json"), "utf8"), OpenApiSchema);
  const paths = Object.keys(spec.paths);
  expect(paths.filter((path) => HUB_PATH_RE.test(path))).toEqual([]);
  const tags = Object.values(spec.paths).flatMap((ops) =>
    Object.values(ops).flatMap((op) => {
      const parsed = OperationTagsSchema.safeParse(op);
      return parsed.success ? (parsed.data.tags ?? []) : [];
    }),
  );
  expect(tags.filter((tag) => HUB_TAGS.includes(tag))).toEqual([]);
  const schemaNames = Object.keys(spec.components?.schemas ?? {});
  expect(schemaNames.filter((name) => HUB_SCHEMA_NAMES.includes(name) || /^Hub/u.test(name))).toEqual([]);
});
