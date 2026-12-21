// #1085 验收测试（#1011 子单 3）标准 1、3、4：POST /api/side/start 起第一层一次性旁活，不建工作组。
// 黑盒：真后台（startServer）+ 临时 ORCA_HOME + 假 herdr-core（#805 夹具外包 #855 派角色端口），只经 HTTP 调用，
// 只看响应体、terminal.run 收到的参数、共享文档有没有写；接口形状照 #1085 评论「接口与数据契约约定」第 2 节。
// 假设备上 agy 列出的模型同时有 google 与 anthropic 两家（#855 设备夹具默认），即「配置里存在多家可用厂商」。
// 第 2 条（CLI 串 orca side wait）在 apps/cli，第 3 条看板衔接在 apps/board，第 5 条（pnpm run check 全绿）判单时直接跑命令。
import { realpathSync } from "node:fs";
import { resolve, sep } from "node:path";
import { LOCAL_MACHINE_CODE, ProjectIdSchema } from "@orca-board/contract";
import { loadOrchestrationConfig } from "@orca-board/host-runtime";
import { afterEach, expect, it } from "vitest";
import { z } from "zod";
import { api, statusAndCode, type ApiResult } from "../device-pairing-test-fixture.ts";
import type { RunningServer } from "../index.ts";
import { toAddress } from "./work-groups-805-core-test-fixture.ts";
import { PROJECT_ID, okJson, runCleanups, startGroup } from "./work-groups-805-test-fixture.ts";
import { bootSpawn, createSpawnHarness, expectRefused, roleToken, type SpawnHarness } from "./work-groups-855-test-fixture.ts";

afterEach(runCleanups);

const SIDE_ROLES = ["researcher", "side_reviewer", "prototyper"] as const;
const REPO_ROOT = resolve(import.meta.dirname, "../../../..");
const SIDE_REVIEW_BODY = {
  role: "side_reviewer",
  purpose: "Blind review of the liaison draft for #1085",
  prompt: "Review the liaison draft independently, write the conclusion file, and end it with REVIEW-DONE.",
} as const;
/** 把 side_reviewer 覆盖成与对接（liaison，默认 claude_code / anthropic）同家、但换了个模型。 */
const SAME_VENDOR_SIDE_REVIEWER = [
  "[roles.side_reviewer]",
  "layer = 1",
  'display_name = "Side Reviewer"',
  'summary = "Side reviewer overridden onto the liaison vendor for the #1085 acceptance test."',
  'invocation = "cli"',
  'ai_program = "claude_code"',
  'model = "claude-sonnet-5-5"',
  "can_spawn_children = false",
  'must_differ_vendor_from = ["liaison"]',
  "escalate_questions_to_parent = false",
  'tool_policy = "read_only"',
  "",
].join("\n");
/** 说明是「不同家」冲突：报错里得提到厂商。 */
const NAMES_VENDOR_CONFLICT = /vendor|厂商|不同家/iu;

const SideStartOutputSchema = z.looseObject({
  sideId: z.string().min(1),
  role: z.string().min(1),
  terminalId: z.string().min(1),
  machine: z.string().min(1),
  aiProgram: z.string().min(1),
  model: z.string().min(1),
  vendor: z.string().min(1),
  outputFile: z.string().min(1),
  marker: z.string().min(1),
  degradedToSameVendor: z.boolean(),
  warning: z.string().optional(),
  labels: z.record(z.string(), z.string()),
});
type SideStartOutput = z.infer<typeof SideStartOutputSchema>;

function sideStart(server: RunningServer, body: unknown, token: string = server.ownerToken): Promise<ApiResult> {
  return api(server, "POST", "/side/start", { token, body });
}

function sideStartOk(res: ApiResult, label: string): SideStartOutput {
  return SideStartOutputSchema.parse(okJson(res, label));
}

/** 对接（第一层、常驻、不属于工作组）的角色凭证。 */
function liaisonToken(server: RunningServer): string {
  return server.authService.issueCredential({
    kind: "role", role: "liaison", machineCode: LOCAL_MACHINE_CODE, projectId: ProjectIdSchema.parse(PROJECT_ID),
    workGroupId: null, issueNumber: null,
  }).token;
}

/** 后台写过或留下的工作组花名册 / 收件箱文档名（owg-* / oin-*）。 */
function workGroupDocs(h: SpawnHarness): readonly string[] {
  const names = new Set([...h.core.docSets.map((rec) => rec.name), ...h.core.docs.keys()]);
  return [...names].filter((name) => /^(?:owg|oin)-/u.test(name));
}

/** 旁活终端必须带的标签（`orca.name` 单独查非空）。 */
function expectSideLabels(labels: Readonly<Record<string, string>> | undefined, out: SideStartOutput, label: string): void {
  const got = labels ?? {};
  const keys = ["group", "orca.managed", "orca.side", "orca.role", "orca.provider", "orca.model", "orca.side.output"];
  expect({ label, labels: Object.fromEntries(keys.map((key) => [key, got[key] ?? null])) }).toEqual({
    label,
    labels: {
      group: "side", "orca.managed": "1", "orca.side": "1", "orca.role": out.role,
      "orca.provider": out.aiProgram, "orca.model": out.model, "orca.side.output": out.outputFile,
    },
  });
  expect(got["orca.name"] ?? "", `${label}: orca.name must carry a display name`).toMatch(/\S/u);
}

/** 默认结论文件落在本次临时数据目录（<stateDir>/side/<sideId>/report.md），不在仓库目录里。 */
function expectOutputInDataDir(h: SpawnHarness, out: SideStartOutput): void {
  const roots = [h.root, realpathSync(h.root)];
  const inDataDir = roots.some((root) => out.outputFile.startsWith(`${root}${sep}`));
  expect({ outputFile: out.outputFile, inDataDir }).toEqual({ outputFile: out.outputFile, inDataDir: true });
  expect({ outputFile: out.outputFile, inRepo: out.outputFile.startsWith(`${REPO_ROOT}${sep}`) })
    .toEqual({ outputFile: out.outputFile, inRepo: false });
  expect(out.outputFile).toContain(`${sep}side${sep}${out.sideId}${sep}`);
  expect(out.outputFile.endsWith(`${sep}report.md`), out.outputFile).toBe(true);
}

it("#1085 标准1：默认编排表含 researcher / side_reviewer / prototyper，三个都是第一层且不能起下级", async () => {
  const loaded = await loadOrchestrationConfig({ env: {} });
  const found = SIDE_ROLES.map((id) => {
    const role = loaded.roles.find((entry) => entry.id === id);
    return { id, layer: role?.layer ?? null, canSpawnChildren: role?.canSpawnChildren ?? null };
  });
  expect(found).toEqual(SIDE_ROLES.map((id) => ({ id, layer: 1, canSpawnChildren: false })));
});

it("#1085 标准1+3：对接起 side_reviewer 审自己写的东西，实际起的是另一家（google），经 terminal.run 起一个终端，不建 owg-*/oin-* 工作组文档", async () => {
  const h = await createSpawnHarness();
  const { server } = await bootSpawn(h);
  const out = sideStartOk(await sideStart(server, SIDE_REVIEW_BODY, liaisonToken(server)), "liaison side.start");

  expect(out).toMatchObject({
    role: "side_reviewer", aiProgram: "agy", model: "gemini-4-neon-high", vendor: "google",
    marker: "REVIEW-DONE", degradedToSameVendor: false,
  });
  expect(h.spawn.runs).toHaveLength(1);
  const run = h.spawn.started()[0];
  expect({ terminal: toAddress(out.terminalId) }).toEqual({ terminal: run?.address });
  expect(workGroupDocs(h)).toEqual([]);
});

it("#1085 标准3：side.start 返回的 labels 与真正传给 terminal.run 的标签都带 group=side、orca.side、orca.role 等，默认结论文件在临时数据目录", async () => {
  const h = await createSpawnHarness();
  const { server } = await bootSpawn(h);
  const out = sideStartOk(await sideStart(server, SIDE_REVIEW_BODY, liaisonToken(server)), "liaison side.start");

  expect(h.spawn.started()).toHaveLength(1);
  expectSideLabels(out.labels, out, "side.start response labels");
  expectSideLabels(h.spawn.started()[0]?.params.labels, out, "terminal.run labels");
  expectOutputInDataDir(h, out);
});

it("#1085 标准1：side_reviewer 被覆盖成与对接同家（anthropic）且另有 google 可用时，side.start 拒起并说明不同家冲突，不起终端", async () => {
  const h = await createSpawnHarness();
  const { server } = await bootSpawn(h, { roles: SAME_VENDOR_SIDE_REVIEWER });
  const res = await sideStart(server, SIDE_REVIEW_BODY, liaisonToken(server));

  expectRefused(res, "same-vendor side_reviewer", NAMES_VENDOR_CONFLICT);
  expect(h.spawn.runs).toEqual([]);
  expect(workGroupDocs(h)).toEqual([]);
});

it("#1085 标准4：普通第二层工人凭证调 side.start 返回 403 FORBIDDEN、不起终端；交办人凭证正常 200", async () => {
  const h = await createSpawnHarness();
  const { server } = await bootSpawn(h);
  const { groupId } = await startGroup(server);

  const denied = await sideStart(server, SIDE_REVIEW_BODY, roleToken(server, "worker", groupId));
  expect({ status: denied.status, text: denied.text.slice(0, 400) }).toMatchObject({ status: 403 });
  expect(statusAndCode(denied)).toEqual({ status: 403, code: "FORBIDDEN" });
  expect(h.spawn.runs).toEqual([]);

  const owner = sideStartOk(await sideStart(server, SIDE_REVIEW_BODY), "owner side.start");
  expect(owner.role).toBe("side_reviewer");
  expect(h.spawn.started()).toHaveLength(1);
});
