// #855 验收测试夹具：派角色的请求、角色凭证、投放出的文件与名额视图。真后台（startServer）+ 假 herdr-core，只经 HTTP 调用。
//
// 测试约定的接口形状（与 #805 接口同一套驼峰风格；交办人或本组 can_spawn_children 角色的凭证调用）：
// - POST /work-groups/{groupId}/spawn，请求体严格校验（未知字段一律 400，不收任何绕过开关）：
//     role         角色表里的角色 id（必填）
//     machine?     目标设备：herdr-core 设备名（如 box2）或 "m1"；省略时按角色表 machine → AI 程序 default_machine
//     name?        显示名 → 终端标签 orca.name
//     ticket?      工单号（整数）→ 标签 orca.ticket；省略时用本组工单号
//     prompt?      交给角色的任务正文
//     worktree?    { originUrl, repoPath, worktreePath, branch, baseRef? }：先在目标设备准备独立 worktree，终端在其中起
//     slotScopes?  额外要占的 orca-slots 名额作用域
//   成功 200：{ groupId, terminalId, address, machine, role, aiProgram, model, degradedToSameVendor, warning? }。
//   拒派：越权 403；主控机固定、预检 / 模型 / 厂商不过等其余 4xx，响应里带原因（失败项 id 与修法、模型编号、"m1"、vendor 等）。
// - POST /work-groups/devices/{machine}/check：200 { ok, machine, checks: [{ id, status, message, fix? }], message? }（不过时 ok=false）。
// - POST /work-groups/{groupId}/disband { force? }：返回多一项 worktrees: [{ machineCode, worktreePath, status }]。
// 投放约定：terminal.run 的 env.ORCA_TOKEN_FILE 指向凭证文件（RestrictedCredentialFileSchema，带 backendUrl）；
// env.PATH 第一段是投放目录，其中名为 orca 的文件就是单文件轻量命令；两者都经 file.write 写到目标设备。
import { posix } from "node:path";
import { LOCAL_MACHINE_CODE, ProjectIdSchema, RestrictedCredentialFileSchema, parseJson } from "@orca-board/contract";
import { expect } from "vitest";
import { z } from "zod";
import { api, type ApiResult } from "../device-pairing-test-fixture.ts";
import type { RunningServer } from "../index.ts";
import { PROJECT_ID, boot, createHarness, okJson, type Booted, type Harness } from "./work-groups-805-test-fixture.ts";
import { SpawnCore, type FileWriteRecord, type RunRecord } from "./work-groups-855-core-test-fixture.ts";
import { absolutePath } from "./work-groups-855-fs-test-fixture.ts";

export const REMOTE = "box2";
export const REMOTE_ID = "box2-core-id";
/** 主控机上负责人终端（#805 夹具里的 m1:t1）的 herdr 地址，派角色时作 caller。 */
export const LEAD_ADDRESS = "t1";
const GROUP_ISSUE = 123456;

export interface SpawnHarness extends Harness {
  readonly spawn: SpawnCore;
}

export async function createSpawnHarness(): Promise<SpawnHarness> {
  const h = await createHarness();
  return { ...h, spawn: new SpawnCore(h.core) };
}

export interface SpawnConfig {
  /** 追加到 [ai_programs.agy] 下的行（测试总会给 agy 配 model_check_command）。 */
  readonly agy?: string;
  /** 追加的 [roles.*] 段。 */
  readonly roles?: string;
}

export function bootSpawn(h: SpawnHarness, config: SpawnConfig = {}): Promise<Booted> {
  const defaultBindings = [
    "[[account_bindings]]",
    `machine_id = "${REMOTE_ID}"`,
    'account_alias = "agy-helium"',
    'adapter = "agy_swap"',
    'account_ref = "1"',
    "[[account_bindings]]",
    'machine_id = "hub-core-id"',
    'account_alias = "agy-helium"',
    'adapter = "agy_swap"',
    'account_ref = "1"',
  ].join("\n");
  const toml = [
    "[ai_programs.agy]",
    'model_check_command = ["agy", "models", "--plain"]',
    config.agy ?? "",
    config.roles ?? "",
    defaultBindings,
  ].join("\n");
  return boot(h, `${toml}\n`, h.spawn);
}

/** 派一个工人到远端 box2 的请求体（可覆盖任意字段）。 */
export function workerBody(overrides: Readonly<Record<string, unknown>> = {}): Record<string, unknown> {
  return { role: "worker", machine: REMOTE, name: "wk-855", ticket: 855, prompt: "Implement step 1 of issue 855.", ...overrides };
}

export function spawn(server: RunningServer, groupId: string, body: unknown, token: string = server.ownerToken): Promise<ApiResult> {
  return api(server, "POST", `/work-groups/${groupId}/spawn`, { token, body });
}

const SpawnOutputSchema = z.looseObject({ degradedToSameVendor: z.boolean(), warning: z.string().min(1).optional() });

export function spawnOk(res: ApiResult, label: string): z.infer<typeof SpawnOutputSchema> {
  return SpawnOutputSchema.parse(okJson(res, label));
}

/** 绑定在 `groupId` 组里的角色凭证（与后台给角色签的同一种身份）。 */
export function roleToken(server: RunningServer, role: string, groupId: string): string {
  return server.authService.issueCredential({
    kind: "role", role, machineCode: LOCAL_MACHINE_CODE, projectId: ProjectIdSchema.parse(PROJECT_ID),
    workGroupId: `${LOCAL_MACHINE_CODE}:${groupId}`, issueNumber: GROUP_ISSUE,
  }).token;
}

/** 拒派：4xx（不是 401 未登录、也不是 404 接口不存在），且响应里说明了原因。 */
export function expectRefused(res: ApiResult, label: string, reason: RegExp): void {
  const refused = res.status >= 400 && res.status < 500 && res.status !== 401 && res.status !== 404;
  expect(refused, `${label}: expected a 4xx refusal (not 401/404), got HTTP ${String(res.status)}: ${res.text.slice(0, 400)}`).toBe(true);
  expect(res.text, `${label}: the refusal must explain why`).toMatch(reason);
}

export function startedRun(h: SpawnHarness, index = 0): RunRecord & { readonly address: string } {
  const run = h.spawn.started()[index];
  if (run === undefined) throw new Error(`expected terminal.run #${String(index)} to succeed; runs: ${JSON.stringify(h.spawn.runs)}`);
  return run;
}

const StagedEnvSchema = z.looseObject({
  PATH: z.string().min(1), ORCA_API_URL: z.url(), ORCA_TOKEN_FILE: z.string().min(1),
  ORCA_WORK_GROUP_ID: z.string().min(1), ORCA_ROLE: z.string().min(1),
});

export interface StagedAssets {
  readonly machine: string;
  readonly dir: string;
  readonly env: z.infer<typeof StagedEnvSchema>;
  readonly credential: FileWriteRecord;
  readonly script: FileWriteRecord;
  readonly token: string;
  readonly backendUrl: string;
}

function findWrite(h: SpawnHarness, machine: string, path: string, what: string): FileWriteRecord {
  const target = absolutePath(path);
  const found = h.spawn.writes.filter((w) => w.machine === machine && w.path === target).at(-1);
  if (found !== undefined) return found;
  const seen = h.spawn.writes.map((w) => `${w.machine}:${w.path}`).join(", ");
  throw new Error(`${what} was not written with file.write on ${machine} at ${target}; file.write calls: [${seen}]`);
}

/** 从一次 terminal.run 的 env 找回投放出的凭证文件与轻量 orca 脚本。 */
export function stagedAssets(h: SpawnHarness, run: RunRecord): StagedAssets {
  const env = StagedEnvSchema.parse(run.params.env ?? {});
  const machine = run.params.on ?? LOCAL_MACHINE_CODE;
  const dir = absolutePath(env.PATH.split(":")[0] ?? "");
  const credential = findWrite(h, machine, env.ORCA_TOKEN_FILE, "ORCA_TOKEN_FILE");
  const script = findWrite(h, machine, posix.join(dir, "orca"), "lightweight orca script");
  const parsed = parseJson(credential.data.toString("utf8"), RestrictedCredentialFileSchema);
  if (parsed.backendUrl === undefined) throw new Error("staged credential file has no backendUrl");
  return { machine, dir, env, credential, script, token: parsed.token, backendUrl: parsed.backendUrl };
}

/** 用某个凭证调一个只读接口（GET /slots）的状态码：200 能用，401 已吊销。 */
export async function tokenStatus(server: RunningServer, token: string): Promise<number> {
  return (await api(server, "GET", "/slots", { token })).status;
}

const AllSlotsSchema = z.looseObject({
  slots: z.array(z.looseObject({ holders: z.array(z.looseObject({ holder: z.string() })), queue: z.array(z.looseObject({ holder: z.string() })) })),
});

/** orca-slots 里所有作用域的持有者与排队者（不绑作用域键名）。 */
export async function allSlotRefs(server: RunningServer): Promise<readonly string[]> {
  const listed = AllSlotsSchema.parse(okJson(await api(server, "GET", "/slots", { token: server.ownerToken }), "slots.list"));
  return listed.slots.flatMap((slot) => [...slot.holders, ...slot.queue].map((entry) => entry.holder));
}
