// 验收测试：#805（#746 M1b-2）标准 5——question-caller-meta 改按已加载角色表的 escalateQuestionsToParent 判定（决定第 94 条②）。
// 黑盒：真后台读隔离数据目录 config/orchestration.toml，经 POST /questions 提问，看登记结果里的 isWorkerRole：
// 角色凭证（caller.role）与独立 AI 终端标签 orca.role 两条路都不再写死 "worker"。
import { LOCAL_MACHINE_CODE, ProjectIdSchema, parseJson } from "@orca-board/contract";
import { afterEach, expect, it, vi } from "vitest";
import { z } from "zod";
import { api } from "../device-pairing-test-fixture.ts";
import type { RunningServer } from "../index.ts";
import { PROJECT_ID, SETTLE, boot, createHarness, runCleanups, type Harness } from "./work-groups-805-test-fixture.ts";

afterEach(runCleanups);

function customRole(id: string, escalate: boolean, toolPolicy: string): string {
  return [
    `[roles.${id}]`, "layer = 2", `display_name = "${id}"`, `summary = "Custom ${id} role for #805."`,
    'invocation = "cli"', 'ai_program = "agy"', 'model = "gemini-helium-high"',
    `escalate_questions_to_parent = ${String(escalate)}`, `tool_policy = "${toolPolicy}"`, "",
  ].join("\n");
}

const CUSTOM_ROLES_TOML = `${customRole("builder", true, "worker")}\n${customRole("scout", false, "read_only")}`;
const WORKER_OFF_TOML = "[roles.worker]\nescalate_questions_to_parent = false\n";
const ASK_BODY = {
  source: "cli", kind: "ask_user",
  askUser: { items: [{ question: "Proceed?", multiSelect: false, allowFreeText: true, options: [{ label: "Yes" }] }] },
};
const RegisteredSchema = z.looseObject({ question: z.looseObject({ isWorkerRole: z.boolean() }) });

function roleToken(server: RunningServer, role: string): string {
  return server.authService.issueCredential({
    kind: "role", role, machineCode: LOCAL_MACHINE_CODE, projectId: ProjectIdSchema.parse(PROJECT_ID),
    workGroupId: "m1:wg-805-a1b2c3", issueNumber: 805,
  }).token;
}

function hookToken(server: RunningServer, agentId: string): string {
  return server.authService.issueCredential(
    { kind: "standalone_agent", machineCode: LOCAL_MACHINE_CODE, agentId }, 300,
    { origin: "restricted_hook", boundAgentId: agentId },
  ).token;
}

async function askedAsWorker(server: RunningServer, token: string): Promise<boolean> {
  const res = await api(server, "POST", "/questions", { token, body: ASK_BODY });
  expect(res.status, res.text).toBe(200);
  return parseJson(res.text, RegisteredSchema).question.isWorkerRole;
}

/** 主控机上开一个带 orca.role 标签的 AI 终端，等后台把它认成 AI。 */
async function labeledAgent(h: Harness, server: RunningServer, id: string, role: string): Promise<string> {
  await h.core.addTerminal(id, { "orca.role": role });
  await vi.waitFor(async () => {
    const listed = await api(server, "GET", "/agents", { token: server.ownerToken });
    expect(listed.text).toContain(`"${id}"`);
  }, SETTLE);
  return hookToken(server, id);
}

it("#805 标准5：角色凭证按角色表判定——默认 worker 仍上报，自定义 escalate_questions_to_parent = true 同样上报，= false 不按工人拦截", async () => {
  const h = await createHarness();
  const { server } = await boot(h, CUSTOM_ROLES_TOML);
  const seen = {
    worker: await askedAsWorker(server, roleToken(server, "worker")),
    builder: await askedAsWorker(server, roleToken(server, "builder")),
    scout: await askedAsWorker(server, roleToken(server, "scout")),
  };
  expect(seen).toEqual({ worker: true, builder: true, scout: false });
});

it("#805 标准5：独立 AI 终端标签 orca.role 按角色表判定——worker、自定义上报角色为真，自定义不上报角色为假", async () => {
  const h = await createHarness();
  const { server } = await boot(h, CUSTOM_ROLES_TOML);
  const seen = {
    worker: await askedAsWorker(server, await labeledAgent(h, server, "m1:t7", "worker")),
    builder: await askedAsWorker(server, await labeledAgent(h, server, "m1:t8", "builder")),
    scout: await askedAsWorker(server, await labeledAgent(h, server, "m1:t9", "scout")),
  };
  expect(seen).toEqual({ worker: true, builder: true, scout: false });
});

it("#805 标准5：本机把 worker 的 escalate_questions_to_parent 覆盖成 false 时，带 orca.role=worker 标签的终端不再按工人拦截", async () => {
  const h = await createHarness();
  const { server } = await boot(h, WORKER_OFF_TOML);
  expect(await askedAsWorker(server, await labeledAgent(h, server, "m1:t7", "worker"))).toBe(false);
});
